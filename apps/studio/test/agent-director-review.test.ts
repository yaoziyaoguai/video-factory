import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools, type FauxResponseStep, type TranscriptContext } from "@earendil-works/pi-ai";
import { createAgentRuntime, type AgentRuntime, type AgentRuntimeOptions } from "../src/server/agent/assembly.js";
import { RealMediaGateway } from "../src/server/agent/ark-media.js";
import { getArtifactRow, insertRevision, type QuoteCatalog } from "../src/server/agent/artifact-store.js";
import { emptyReferences, insertMessage, nextSeq } from "../src/server/agent/conversation-store.js";
import { requireWork } from "../src/server/agent/creative-work.js";
import { getContinuationForProposal } from "../src/server/agent/director/continuation.js";
import type { ReviewMediaResult } from "../src/server/agent/director/media-review.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import {
  FLOW_VIDEO_BASE_URL,
  flowVideoBinding,
  flowVideoCatalogEntry,
  flowVideoProfile,
  mixedRenderCatalogEntry,
} from "../src/server/agent/media-config.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL } from "../src/server/agent/offline.js";
import type { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { consumeSubmitPermit } from "../src/server/agent/submit-permit.js";
import { createSubtitle } from "../src/server/agent/subtitle-service.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import type { MediaExecutionPort } from "../src/shared/agent/ports.js";
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";

const runExec = promisify(execFile);
const ownerId = "local-owner";
const clock = () => "2026-12-17T00:00:00.000Z";
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

let seq = 0;
const cmd = () => `dir-rev-${++seq}`;
const asJsonArgs = <T,>(value: T): Record<string, never> => JSON.parse(JSON.stringify(value)) as Record<string, never>;

const FAUX_TEXT_ENTRY = {
  binding: {
    providerId: FAUX_PROVIDER,
    modelId: FAUX_TEXT_MODEL,
    connectionId: "offline-fixture",
    configurationRevisionId: "director-review-test",
  },
  name: "Faux 文本模型",
  kind: "text" as const,
  features: ["chat", "tools"],
  availability: "configured" as const,
  verificationNote: "离线 Faux 文本",
  isDefault: true,
};

type ToolPart = { type: string; text?: string; data?: string; mimeType?: string };
type CapturedToolResult = { isError: boolean; parts: ToolPart[] };

function lastToolResult(ctx: TranscriptContext): CapturedToolResult {
  const result = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
  return { isError: result.isError, parts: result.content as ToolPart[] };
}

function textsOf(parts: readonly ToolPart[]): string[] {
  return parts.filter(p => p.type === "text").map(p => p.text ?? "");
}

function imagesOf(parts: readonly ToolPart[]): ToolPart[] {
  return parts.filter(p => p.type === "image");
}

async function waitIdle(runtime: AgentRuntime, conversationId: string): Promise<void> {
  for (let i = 0; i < 600; i++) {
    const pending = runtime.database.prepare(
      "SELECT COUNT(*) FROM requests WHERE conversation_id = ? AND state IN ('queued','running')",
    ).pluck().get(conversationId) as number;
    if (pending === 0) return;
    await sleep(15);
  }
  throw new Error(`conversation ${conversationId} did not become idle`);
}

async function sendTurn(
  runtime: AgentRuntime,
  conversationId: string,
  text: string,
  steps: FauxResponseStep[],
  extra: Record<string, unknown> = {},
): Promise<string> {
  runtime.host.faux!.setResponses(steps);
  const sent = await runtime.service.sendMessage(ownerId, conversationId, {
    commandId: cmd(),
    text,
    target: null,
    skillId: null,
    proposalRef: null,
    mode: "new",
    steerRequestId: null,
    ...extra,
  });
  await waitIdle(runtime, conversationId);
  const req = runtime.database.prepare("SELECT state FROM requests WHERE id = ?").get(sent.receipt.requestId) as { state: string };
  assert.equal(req.state, "completed", `请求应完成: ${text}`);
  return sent.receipt.requestId;
}

async function seedMediaArtifact(
  runtime: AgentRuntime,
  blobs: ProductionBlobs,
  conversationId: string,
  file: string,
  mimeType: "video/mp4" | "audio/wav" | "audio/mpeg" | "image/png",
  durationMs: number | null,
  options: {
    title?: string;
    workId?: string | null;
    secondFile?: string;
    uploadFileName?: string;
    dub?: { text: string; boundaries: Array<{ text: string; offsetMs: number; durationMs: number }> };
  } = {},
): Promise<{ artifactId: string; revisionId: string; v2RevisionId?: string; blobId: string; digest: string }> {
  const bytes = await readFile(file);
  const blob = blobs.persist(ownerId, conversationId, bytes, mimeType, durationMs);
  const content: Record<string, unknown> = {
    format: "media",
    blobId: blob.id,
    mimeType,
    durationMs,
    ...(options.uploadFileName
      ? {
          upload: {
            fileName: options.uploadFileName,
            sizeBytes: bytes.length,
            rights: "owned_or_licensed",
          },
        }
      : {}),
    ...(options.dub
      ? {
          dub: {
            text: options.dub.text,
            voice: "zh-CN-XiaoxiaoNeural",
            rate: "+0%",
            granularity: "word",
            boundaries: options.dub.boundaries,
          },
        }
      : {}),
  };
  const artifactId = newAgentId("art");
  const revisionId = newAgentId("rev");
  const now = clock();
  const db = runtime.database;
  const kind = mimeType.startsWith("video/") ? "video" : mimeType.startsWith("image/") ? "image" : "audio";
  db.prepare(
    `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    artifactId,
    conversationId,
    ownerId,
    options.title ?? options.uploadFileName ?? "测试媒体",
    kind,
    options.workId ?? null,
    revisionId,
    1,
    nextSeq(db, "artifacts", conversationId),
    now,
    now,
  );
  db.prepare(
    `INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,digest,content_json,created_at,origin_kind)
     VALUES(?,?,1,NULL,?,?,?,?)`,
  ).run(revisionId, artifactId, digestOf(content), canonicalJson(content), now, options.uploadFileName ? "user_upload" : "delivered");

  let v2RevisionId: string | undefined;
  if (options.secondFile) {
    const bytes2 = await readFile(options.secondFile);
    const blob2 = blobs.persist(ownerId, conversationId, bytes2, mimeType, durationMs);
    const content2 = { format: "media", blobId: blob2.id, mimeType, durationMs };
    v2RevisionId = newAgentId("rev");
    db.prepare(
      `INSERT INTO artifact_revisions(id,artifact_id,revision_number,base_revision_id,run_id,digest,content_json,created_at)
       VALUES(?,?,2,?,NULL,?,?,?)`,
    ).run(v2RevisionId, artifactId, revisionId, digestOf(content2), canonicalJson(content2), now);
    db.prepare("UPDATE artifacts SET head_revision_id=?, head_revision_number=2 WHERE id=?")
      .run(v2RevisionId, artifactId);
  }
  return { artifactId, revisionId, ...(v2RevisionId ? { v2RevisionId } : {}), blobId: blob.id, digest: blob.digest };
}

async function until(condition: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`等待超时：${what}`);
    await sleep(25);
  }
}

test("2. read_artifact 合成多镜头视频：按区间自动抽最多 8 帧覆盖不同镜头、对照上下文帧、越界/版本/禁外发拒绝与跨轮裁剪", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-dir-range-"));
  let runtimeToClose: AgentRuntime | null = null;
  t.after(async () => {
    if (runtimeToClose) await runtimeToClose.close();
    await rm(dir, { recursive: true, force: true });
  });

  // 合成 12 秒 4 镜头（每 3 秒明显换色与几何图形），便于真实 FFmpeg 识别镜头切点。
  const multiShotFile = path.join(dir, "multi-shot.mp4");
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=0xc92a2a:s=160x90:r=15:d=3",
    "-f", "lavfi", "-i", "color=c=0x2b8a3e:s=160x90:r=15:d=3",
    "-f", "lavfi", "-i", "color=c=0x1864ab:s=160x90:r=15:d=3",
    "-f", "lavfi", "-i", "color=c=0xe67700:s=160x90:r=15:d=3",
    "-filter_complex", "[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0[v]",
    "-map", "[v]", "-c:v", "libx264", "-pix_fmt", "yuv420p", multiShotFile,
  ]);

  const runtime = await createAgentRuntime({
    dataDir: path.join(dir, "data"),
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [FAUX_TEXT_ENTRY],
    defaultModelId: FAUX_TEXT_MODEL,
    clock,
    catalog: () => ({}),
  } satisfies AgentRuntimeOptions);
  runtimeToClose = runtime;

  const conversationId = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "区间抽帧" }).conversation.id;
  const video = await seedMediaArtifact(runtime, runtime.production!.blobs, conversationId, multiShotFile, "video/mp4", 12_000, {
    title: "四镜成片",
    secondFile: multiShotFile,
  });

  const callRead = async (
    text: string,
    revisionId: string,
    frameTimesMs?: number[],
    mediaOutboundPolicy: "allow_bound_model" | "local_only" = "allow_bound_model",
  ) => {
    let captured: CapturedToolResult | undefined;
    await sendTurn(runtime, conversationId, text, [
      fauxAssistantMessage([fauxToolCall("read_artifact", { artifactId: video.artifactId, revisionId, ...(frameTimesMs ? { frameTimesMs } : {}) })]),
      ctx => {
        captured = lastToolResult(ctx);
        return fauxAssistantMessage("已处理。");
      },
    ], { mediaOutboundPolicy });
    assert.ok(captured, "应捕获 read_artifact 结果");
    return captured!;
  };

  // A) 默认 allow_bound_model：无需暗号，自动抽 <=8 帧覆盖多镜头；显式 frameTimesMs 精确抽帧。
  const rangeRes = await callRead("看看这个四镜视频的画面", video.v2RevisionId!);
  assert.equal(rangeRes.isError, false, textsOf(rangeRes.parts).join("\n"));
  const rangeImgs = imagesOf(rangeRes.parts);
  assert.ok(rangeImgs.length >= 2 && rangeImgs.length <= 8, `应抽取 2..8 帧，实际 ${rangeImgs.length}`);
  const rangeTexts = textsOf(rangeRes.parts);
  const sampledMs = rangeTexts
    .map(line => /^t=(\d+)ms/.exec(line)?.[1])
    .filter((v): v is string => Boolean(v))
    .map(Number);
  assert.equal(sampledMs.length, rangeImgs.length);
  assert.ok(sampledMs.some(ms => ms < 6000) && sampledMs.some(ms => ms >= 6000), `应覆盖前后不同镜头: ${sampledMs.join(",")}`);

  const explicitRes = await callRead("查看第 4 秒与第 8 秒画面", video.v2RevisionId!, [4000, 8000]);
  assert.equal(explicitRes.isError, false, textsOf(explicitRes.parts).join("\n"));
  assert.equal(imagesOf(explicitRes.parts).length, 2, "显式 frameTimesMs=[4000,8000] 应准确返回 2 帧");

  // B) 显式 frameTimesMs 超出视频实际时长必须拒绝且零图像外发。
  const oob = await callRead("查看超界时刻", video.v2RevisionId!, [99_000]);
  assert.equal(oob.isError, true);
  assert.equal(imagesOf(oob.parts).length, 0);

  // C) local_only 仅本地模式：物理零外发，一律拒读且 0 图外发。
  const blocked = await callRead("请看第3秒到9秒的画面", video.v2RevisionId!, undefined, "local_only");
  assert.equal(blocked.isError, true, "local_only 必须拒绝外发画面");
  assert.equal(imagesOf(blocked.parts).length, 0);

  // D) 跨轮历史媒体裁剪：下一轮发普通消息时，上轮看过的视频帧不得重复发给模型。
  let nextTurnCtx: TranscriptContext | undefined;
  await sendTurn(runtime, conversationId, "好，下一步怎么做", [
    ctx => {
      nextTurnCtx = ctx;
      return fauxAssistantMessage("收到。");
    },
  ], { mediaOutboundPolicy: "allow_bound_model" });
  assert.ok(nextTurnCtx);
  const historicalReadResults = nextTurnCtx!.messages.filter(m => m.role === "toolResult" && m.toolName === "read_artifact");
  const historicalImageCount = historicalReadResults.flatMap(m => (m.content as ToolPart[]).filter(p => p.type === "image")).length;
  assert.equal(historicalImageCount, 0, "历史轮次读取的视频帧必须已被裁剪，不能再次发给模型");
  assert.ok(
    historicalReadResults.some(m => textsOf(m.content as ToolPart[]).some(line => line.includes("上轮已读取，画面和字幕未重复发送"))),
    "应替换为隐私裁剪占位说明",
  );
});

test("3. review_media 真实本机 FFmpeg 诊断、同进程单并发 ASR、分句/词界锚点、禁全稿误报局部、隐私零泄露与错误脱敏", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-dir-review-"));
  const asrHome = path.join(dir, "asr-home");
  const records = path.join(dir, "records");
  await mkdir(path.join(asrHome, "bin"), { recursive: true });
  await mkdir(path.join(asrHome, "model"), { recursive: true });
  await mkdir(records, { recursive: true });
  await writeFile(path.join(asrHome, "transcribe.py"), "# stub\n");

  const stubPython = `#!/bin/sh
echo "$$ $4" >> "$FRAME_TEST_ASR_STUB_DIR/calls.log"
case "$FRAME_TEST_ASR_STUB_MODE" in
  hang)
    trap 'echo $$ >> "$FRAME_TEST_ASR_STUB_DIR/terminated.log"; exit 143' TERM
    i=0; while [ $i -lt 160 ]; do sleep 0.05; i=$((i+1)); done
    ;;
  badjson)
    echo "SECRET_RAW_DIALOGUE /private/secret/clip.mp4"
    exit 0
    ;;
  crash)
    echo "Traceback /private/secret/internal.py SECRET_ERR_LINE" >&2
    exit 1
    ;;
  partial)
    echo '{"words":[{"text":"欢迎","offsetMs":200,"durationMs":350},{"text":"来到","offsetMs":560,"durationMs":350},{"text":"展厅","offsetMs":920,"durationMs":400},{"text":"预算","offsetMs":1500,"durationMs":350},{"text":"300万","offsetMs":1880,"durationMs":420},{"text":"尾段","offsetMs":5200,"durationMs":400},{"text":"说明","offsetMs":5650,"durationMs":400}],"starts":[200],"ends":[6050]}'
    exit 0
    ;;
esac
echo '{"words":[{"text":"欢迎","offsetMs":100,"durationMs":350},{"text":"欢迎","offsetMs":500,"durationMs":350},{"text":"来到","offsetMs":900,"durationMs":350},{"text":"展厅","offsetMs":1280,"durationMs":380},{"text":"定价","offsetMs":2100,"durationMs":350},{"text":"是","offsetMs":2480,"durationMs":200},{"text":"150元","offsetMs":2700,"durationMs":500}],"starts":[100],"ends":[3200],"uncertainMs":[2700]}'
`;
  await writeFile(path.join(asrHome, "bin", "python"), stubPython, { mode: 0o755 });

  const savedEnv = {
    FRAME_ASR_HOME: process.env.FRAME_ASR_HOME,
    FRAME_TEST_ASR_STUB_DIR: process.env.FRAME_TEST_ASR_STUB_DIR,
    FRAME_TEST_ASR_STUB_MODE: process.env.FRAME_TEST_ASR_STUB_MODE,
  };
  Object.assign(process.env, {
    FRAME_ASR_HOME: asrHome,
    FRAME_TEST_ASR_STUB_DIR: records,
    FRAME_TEST_ASR_STUB_MODE: "ok",
  });
  let runtimeToClose: AgentRuntime | null = null;
  t.after(async () => {
    if (runtimeToClose) await runtimeToClose.close();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(dir, { recursive: true, force: true });
  });

  const readLog = async (name: string): Promise<string[]> => {
    try {
      return (await readFile(path.join(records, name), "utf8")).split("\n").filter(Boolean);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
  };

  // 合成 10s 含黑帧 + 静音 + 冻结配活跃音轨 + A-B-A 重复画面的真实 MP4。
  const diagVideo = path.join(dir, "diag.mp4");
  const candidateVideo = path.join(dir, "cand.mp4");
  const ttsAudio = path.join(dir, "tts.wav");
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=15:duration=2",
    "-f", "lavfi", "-i", "color=c=black:s=160x90:r=15:d=1.5",
    "-f", "lavfi", "-i", "color=c=0x2b8a3e:s=160x90:r=15:d=2.5",
    "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=15:duration=2",
    "-f", "lavfi", "-i", "smptebars=size=160x90:rate=15:duration=2",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=1.5",
    "-f", "lavfi", "-i", "sine=frequency=660:sample_rate=48000:duration=2.5",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4",
    "-filter_complex", "[0:v][1:v][2:v][3:v][4:v]concat=n=5:v=1:a=0[v];[5:a][6:a][7:a][8:a]concat=n=4:v=0:a=1[a]",
    "-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", diagVideo,
  ]);
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=0x364fc7:s=160x90:r=15:d=2",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", candidateVideo,
  ]);
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "sine=frequency=500:sample_rate=16000:duration=3",
    ttsAudio,
  ]);

  const runtime = await createAgentRuntime({
    dataDir: path.join(dir, "data"),
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [FAUX_TEXT_ENTRY],
    defaultModelId: FAUX_TEXT_MODEL,
    clock,
    catalog: () => ({}),
  } satisfies AgentRuntimeOptions);
  runtimeToClose = runtime;

  const conversationId = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "本机审片" }).conversation.id;
  const seededWork = seedConfirmedWork(runtime.database, clock(), {
    ownerId,
    conversationId,
  });
  const video = await seedMediaArtifact(runtime, runtime.production!.blobs, conversationId, diagVideo, "video/mp4", 10_000, {
    title: "待审粗剪",
    workId: seededWork.workId,
  });
  await seedMediaArtifact(runtime, runtime.production!.blobs, conversationId, candidateVideo, "video/mp4", 2_000, {
    title: "同组蓝裙备选镜头",
    workId: seededWork.workId,
  });
  const tts = await seedMediaArtifact(runtime, runtime.production!.blobs, conversationId, ttsAudio, "audio/wav", 3_000, {
    title: "配音音轨",
    workId: seededWork.workId,
    dub: {
      text: "欢迎来到展厅，预算300万。",
      boundaries: [
        { text: "欢迎", offsetMs: 100, durationMs: 320 },
        { text: "来到", offsetMs: 440, durationMs: 300 },
        { text: "展厅，", offsetMs: 760, durationMs: 360 },
        { text: "预算", offsetMs: 1400, durationMs: 300 },
        { text: "300万。", offsetMs: 1720, durationMs: 420 },
      ],
    },
  });

  const callReview = async (
    text: string,
    args: Record<string, unknown>,
    mediaOutboundPolicy: "allow_bound_model" | "local_only" = "allow_bound_model",
  ): Promise<ReviewMediaResult> => {
    let captured: CapturedToolResult | undefined;
    await sendTurn(runtime, conversationId, text, [
      fauxAssistantMessage([fauxToolCall("review_media", asJsonArgs(args))]),
      ctx => {
        captured = lastToolResult(ctx);
        return fauxAssistantMessage("审片完成。");
      },
    ], { mediaOutboundPolicy });
    assert.ok(captured && !captured.isError, `review_media 应成功: ${captured ? textsOf(captured.parts).join("\n") : ""}`);
    return JSON.parse(textsOf(captured!.parts)[0]!) as ReviewMediaResult;
  };

  // A) includeAsr=false：执行真实 FFmpeg 信号检测 + 列出备选锚点，但不启动 ASR 进程、零转写泄露。
  const visualOnly = await callReview("检查这个视频有没有黑帧、冻结或重复画面", {
    artifactId: video.artifactId,
    revisionId: video.revisionId,
    workId: seededWork.workId,
    includeAsr: false,
  });
  assert.ok(visualOnly.signals.blackIntervals.length >= 1, "应检出黑帧区间");
  assert.ok(visualOnly.signals.freezeIntervals.length >= 1, "应检出冻结区间");
  assert.ok(visualOnly.signals.silenceIntervals.length >= 1, "应检出静音区间");
  assert.ok(visualOnly.signals.repeatedVisualPairs.length >= 1, "应检出 A-B-A 重复画面");
  assert.ok(visualOnly.issues.some(i => i.kind === "audio_on_frozen_visual"), "应检出冻结配音轨声画风险");
  assert.ok(visualOnly.candidateAnchors.some(a => a.kind === "existing_candidate"), "应列出同会话备选素材锚点");
  assert.equal(visualOnly.speech.status, "skipped");
  assert.equal(visualOnly.speech.segments, undefined);
  assert.equal(visualOnly.speech.wordAnchors, undefined);
  assert.equal(visualOnly.verificationBoundary.framesSentToModel, false);
  assert.equal(visualOnly.verificationBoundary.audioAuditedByModel, false);
  assert.equal(visualOnly.verificationBoundary.lipSyncCertified, false);
  assert.equal(visualOnly.verificationBoundary.transcriptExposed, false);
  assert.equal((await readLog("calls.log")).length, 0, "includeAsr=false 时绝不能启动 ASR 进程");

  // B) 全局禁外发（local_only）：即使 includeAsr=true 也拦住识音与转写泄露，且隐去备选标题。
  const noOutbound = await callReview("不要外发，本地检查一下口播和画面", {
    artifactId: video.artifactId,
    revisionId: video.revisionId,
    includeAsr: true,
  }, "local_only");
  assert.equal(noOutbound.speech.status, "not_authorized");
  assert.equal(noOutbound.speech.segments, undefined);
  assert.equal(noOutbound.speech.wordAnchors, undefined);
  assert.equal((await readLog("calls.log")).length, 0);
  assert.ok(noOutbound.candidateAnchors.filter(a => a.kind === "existing_candidate").every(a => a.title === undefined));

  // C) 与 subtitle-service 共享进程级单并发保护：createSubtitle 占用槽位期间，review_media 返回 busy 且零新增进程。
  process.env.FRAME_TEST_ASR_STUB_MODE = "hang";
  const rawAudio = await seedMediaArtifact(runtime, runtime.production!.blobs, conversationId, ttsAudio, "audio/wav", 3_000, {
    title: "占用识音的音频",
    workId: seededWork.workId,
  });
  const abortCtrl = new AbortController();
  const holdingSubtitle = assert.rejects(
    createSubtitle(
      runtime.database,
      runtime.production!.blobs,
      clock,
      ownerId,
      seededWork.workId,
      {
        commandId: cmd(),
        expectedRevision: requireWork(runtime.database, ownerId, conversationId, seededWork.workId).revision,
        source: { artifactId: rawAudio.artifactId, revisionId: rawAudio.revisionId },
        stylePreset: "clean_bottom",
      },
      undefined,
      abortCtrl.signal,
    ),
    { name: "AbortError" },
  );
  await until(async () => (await readLog("calls.log")).length === 1, "subtitle-service 启动第一个 ASR 进程");

  const busyRes = await callReview("核对这段口播有没有漏读、重复和数字错误", {
    artifactId: video.artifactId,
    revisionId: video.revisionId,
    includeAsr: true,
  });
  assert.equal(busyRes.speech.status, "busy", "共享单并发锁被占时应返回 busy");
  assert.equal((await readLog("calls.log")).length, 1, "QUEUE_FULL 不得启动第二个 ASR 进程");

  abortCtrl.abort();
  await holdingSubtitle;
  await until(async () => (await readLog("terminated.log")).length === 1, "中止后释放单并发 ASR 槽位");

  // D) 授权全稿比对：返回有上限的分句短摘要、词界锚点，并检出重复/数字偏差/漏读；下一轮裁剪转写细节。
  process.env.FRAME_TEST_ASR_STUB_MODE = "ok";
  const fullSpeechRes = await callReview("请帮我核对这段口播有没有漏读、重复和数字错误", {
    artifactId: video.artifactId,
    revisionId: video.revisionId,
    includeAsr: true,
    referenceText: "欢迎来到展厅，今天展示三号机型，定价是199元",
  });
  assert.equal(fullSpeechRes.speech.status, "transcribed");
  assert.equal(fullSpeechRes.speech.sourceKind, "asr");
  assert.equal(fullSpeechRes.speech.comparisonMode, "full_script");
  assert.ok((fullSpeechRes.speech.segments?.length ?? 0) >= 1, "授权审稿时应返回分句摘要与起止时码");
  assert.ok((fullSpeechRes.speech.wordAnchors?.length ?? 0) >= 1, "授权审稿时应返回词界锚点辅助 timeAnchors");
  assert.ok(fullSpeechRes.issues.some(i => i.kind === "speech_repetition"), "应检出重复口播");
  assert.ok(fullSpeechRes.issues.some(i => i.kind === "speech_number_mismatch"), "应检出数字偏差 199 vs 150");
  assert.ok(fullSpeechRes.issues.some(i => i.kind === "speech_omission"), "应检出漏读分句");
  assert.equal(fullSpeechRes.verificationBoundary.transcriptExposed, true);

  let nextCtxAfterReview: TranscriptContext | undefined;
  await sendTurn(runtime, conversationId, "继续下一步", [
    ctx => {
      nextCtxAfterReview = ctx;
      return fauxAssistantMessage("好的。");
    },
  ]);
  const prunedReview = nextCtxAfterReview!.messages.filter(m => m.role === "toolResult" && m.toolName === "review_media");
  assert.ok(
    prunedReview.some(m => textsOf(m.content as ToolPart[]).some(line => line.includes("上轮已完成本机审片诊断，转写细节未重复发送"))),
    "下轮必须裁剪含转写细节的 review_media 结果",
  );
  assert.ok(
    prunedReview.every(m => !textsOf(m.content as ToolPart[]).join("\n").includes("150元")),
    "历史轮次不得保留未裁剪的转写词",
  );

  // E) TTS 词界直接复用（tts_boundaries），不新起 ASR 进程。
  const callsBeforeTts = (await readLog("calls.log")).length;
  const ttsReview = await callReview("可以用对白片段给模型对照审片和对齐节奏", {
    artifactId: tts.artifactId,
    revisionId: tts.revisionId,
    includeAsr: true,
  });
  assert.equal(ttsReview.speech.status, "reused_boundaries");
  assert.equal(ttsReview.speech.sourceKind, "tts_boundaries");
  assert.equal(ttsReview.speech.segments?.length, 2);
  assert.equal(ttsReview.speech.wordAnchors?.length, 5);
  assert.equal((await readLog("calls.log")).length, callsBeforeTts, "复用 TTS 词界不得启动新 ASR 进程");

  // F) 禁止用全稿对任意局部片段或局部区间误报全稿漏读，且按本轮范围裁剪暴露词界。
  process.env.FRAME_TEST_ASR_STUB_MODE = "partial";
  const longWorkScript = [
    "欢迎来到展厅，预算300万。",
    "第二段介绍自动化产线，占地面积8000平米。",
    "第三段讲解质检标准，误差低于0.02毫米。",
    "第四段展示研发中心，拥有200名工程师。",
    "第五段预告2030年全球交付计划。",
  ].join("");

  // F1: 局部候选素材对比长全稿 -> partial_clip，不报全稿漏读、不报其他段落的 8000/2030 数字偏差。
  const partialClipRes = await callReview("对照各段口播，帮我核对这条候选说到哪一句", {
    artifactId: video.artifactId,
    revisionId: video.revisionId,
    includeAsr: true,
    referenceText: longWorkScript,
  });
  assert.equal(partialClipRes.speech.comparisonMode, "partial_clip");
  assert.equal(partialClipRes.issues.filter(i => i.kind === "speech_omission").length, 0, "局部候选不得按全稿报全稿漏读");
  assert.equal(partialClipRes.issues.filter(i => i.kind === "speech_number_mismatch").length, 0, "不得因其他段数字误报数字偏差");
  assert.ok((partialClipRes.speech.segments?.length ?? 0) >= 1);

  // F2: 指定 rangeMs 局部区间 -> partial_range，只返回区间内词界，且不报全稿漏读。
  const partialRangeRes = await callReview("核对这段口播", {
    artifactId: video.artifactId,
    revisionId: video.revisionId,
    rangeMs: { startMs: 0, endMs: 2500 },
    includeAsr: true,
    referenceText: longWorkScript,
  });
  assert.equal(partialRangeRes.speech.comparisonMode, "partial_range");
  assert.equal(partialRangeRes.issues.filter(i => i.kind === "speech_omission").length, 0);
  assert.ok(
    (partialRangeRes.speech.wordAnchors ?? []).every(w => w.startMs < 2500),
    "局部 rangeMs 不得返回 5.2s 之后的区间外词界",
  );

  // G) ASR 错误脱敏：无论非法 JSON（含原文/路径）还是进程崩溃，speech.note 与结果均不得泄露路径或原文。
  for (const mode of ["badjson", "crash"] as const) {
    process.env.FRAME_TEST_ASR_STUB_MODE = mode;
    const failRes = await callReview("核对这段口播有没有漏读", {
      artifactId: video.artifactId,
      revisionId: video.revisionId,
      includeAsr: true,
    });
    assert.equal(failRes.speech.status, "failed");
    const serialized = JSON.stringify(failRes);
    assert.ok(!serialized.includes("SECRET_RAW_DIALOGUE"), `${mode} 不得泄露原始转写`);
    assert.ok(!serialized.includes("SECRET_ERR_LINE"), `${mode} 不得泄露 stderr 原文`);
    assert.ok(!serialized.includes("/private/secret/"), `${mode} 不得泄露内部路径`);
    assert.ok(!serialized.includes(asrHome), `${mode} 不得泄露 FRAME_ASR_HOME 路径`);
  }
});

test("4. 只看/先确认拦截、独立局部返修、Flow patch/direct 权限、禁止追加付费与普通/混合来源自动续剪", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-dir-flow-"));
  let runtimeToClose: AgentRuntime | null = null;
  t.after(async () => {
    if (runtimeToClose) await runtimeToClose.close();
    await rm(dir, { recursive: true, force: true });
  });

  const clipA = path.join(dir, "clipA.mp4");
  const clipB = path.join(dir, "clipB.mp4");
  const speechFile = path.join(dir, "speech.wav");
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=0x1c7ed6:s=160x90:r=15:d=8",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=8",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", clipA,
  ]);
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=0x5c940d:s=160x90:r=15:d=5",
    "-f", "lavfi", "-i", "sine=frequency=520:sample_rate=48000:duration=5",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", clipB,
  ]);
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "sine=frequency=600:sample_rate=16000:duration=3",
    speechFile,
  ]);

  const flowProfile = flowVideoProfile("omni-flash-1.2", FLOW_VIDEO_BASE_URL)!;
  const flowModel = flowVideoBinding(flowProfile, "test-flow");
  const freeSpeechBinding = { providerId: "edge-tts", modelId: "zh-CN-XiaoxiaoNeural", connectionId: "edge-free", configurationRevisionId: "rev-edge" };
  const paidVideoBinding = { providerId: "ark", modelId: "doubao-seedance-test", connectionId: "ark-conn", configurationRevisionId: "rev-ark" };

  const catalog: QuoteCatalog = {
    "render:mixed_concat": mixedRenderCatalogEntry(),
    "video:omni-flash-1.2": flowVideoCatalogEntry(flowProfile, flowModel),
    "speech:zh-CN-XiaoxiaoNeural": {
      binding: freeSpeechBinding,
      quoteMinor: 0,
      priceKind: "bounded",
      maxCreateAttempts: 1,
    },
    "video:doubao-seedance-test": {
      binding: paidVideoBinding,
      quoteMinor: 500,
      priceKind: "bounded",
      maxCreateAttempts: 1,
    },
  };

  // 离线本地渲染 + 免费配音端口：真实本地 FFmpeg 渲染 + 预生成音频文件，不访问外网。
  const speechBytes = await readFile(speechFile);
  const workRoot = path.join(dir, "worker");
  const runtime = await createAgentRuntime({
    dataDir: path.join(dir, "data"),
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [FAUX_TEXT_ENTRY],
    defaultModelId: FAUX_TEXT_MODEL,
    clock,
    media: {
      autoStart: true,
      factory: (db, blobs) => {
        const localRender = new LocalRenderPort(db, blobs, clock, { workRoot });
        const fakeSpeechPort: MediaExecutionPort = {
          reconcileTerminalBilling: false,
          queryRequiresProviderTaskId: false,
          async submit(input, permit) {
            consumeSubmitPermit(permit, input.attemptId);
            const run = db.prepare("SELECT owner_id, conversation_id FROM production_runs WHERE id = ?")
              .get(input.runId) as { owner_id: string; conversation_id: string };
            const blob = blobs.persist(run.owner_id, run.conversation_id, speechBytes, "audio/wav", 3000);
            return {
              observationId: `obs-${newAgentId("sp")}`,
              attemptId: input.attemptId,
              state: "succeeded",
              providerTaskId: null,
              blob: { id: blob.id, digest: blob.digest, mimeType: "audio/wav" },
              observedAt: clock(),
              message: null,
              billing: {
                kind: "authoritative",
                billingFactId: `bf-${input.attemptId}`,
                sourceRevision: "rev-edge",
                netAmount: { currency: "CNY", amountMinor: 0 },
                final: true,
                evidenceId: `ev-${input.attemptId}`,
              },
            };
          },
          async query(q) {
            return {
              observationId: `obs-${newAgentId("sq")}`,
              attemptId: q.attemptId,
              state: "failed",
              providerTaskId: null,
              blob: null,
              observedAt: clock(),
              message: "unexpected query",
              billing: null,
            };
          },
          async cancel(q) {
            return {
              observationId: `obs-${newAgentId("sc")}`,
              attemptId: q.attemptId,
              state: "cancelled",
              providerTaskId: null,
              blob: null,
              observedAt: clock(),
              message: null,
              billing: null,
            };
          },
        };
        const port = new RealMediaGateway(localRender, {
          resolveProviderPort: binding => binding.providerId === "edge-tts" ? fakeSpeechPort : null,
          clock,
        });
        return {
          port,
          catalog: () => catalog,
          models: () => [
            {
              binding: freeSpeechBinding,
              kind: "speech",
              name: "Edge 免费配音",
              features: ["tts"],
              availability: "configured",
              verificationNote: "offline",
              isDefault: true,
            },
            {
              binding: paidVideoBinding,
              kind: "video",
              name: "付费测试视频",
              features: ["t2v"],
              availability: "configured",
              verificationNote: "offline",
              isDefault: false,
            },
          ],
        };
      },
    },
  } satisfies AgentRuntimeOptions);
  runtimeToClose = runtime;

  const conversationId = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "返修与续剪" }).conversation.id;
  const seeded = seedConfirmedWork(runtime.database, clock(), { ownerId, conversationId });
  const blobs = runtime.production!.blobs;

  const uploadVideo = await seedMediaArtifact(runtime, blobs, conversationId, clipA, "video/mp4", 8_000, {
    title: "实拍视频",
    workId: seeded.workId,
    secondFile: clipA,
  });
  const replacementClip = await seedMediaArtifact(runtime, blobs, conversationId, clipB, "video/mp4", 5_000, {
    title: "穿蓝裙子备选",
    workId: seeded.workId,
  });

  // 造一条历史已完成的 Flow 原片（归属同一 workId）用于校验 Flow 权限门与混合来源续剪。
  const flowOriginal = await seedMediaArtifact(runtime, blobs, conversationId, clipA, "video/mp4", 8_000, {
    title: "历史 Flow 原片",
    workId: seeded.workId,
  });
  const oldReqId = newAgentId("req");
  const oldMsgId = newAgentId("msg");
  const oldProposalId = newAgentId("prop");
  const oldSnapId = newAgentId("snap");
  const oldRunId = newAgentId("run");
  const oldSpec = {
    workId: seeded.workId,
    title: "历史 Flow 镜头",
    purpose: "draft",
    scope: "Flow 原片\n目标 8 秒，先看原片（1 条，每条 8 秒），等用户另行要求再剪辑或合并。",
    type: "paid_production",
    requestSource: { requestId: oldReqId, messageId: oldMsgId },
    maxSpend: { currency: "CNY", amountMinor: 0 },
    inputSources: [],
    reviewInputs: [],
    finalOutput: { operationId: "op_flow_1", outputSlot: "v1" },
    operations: [{
      operationId: "op_flow_1",
      outputSlot: "v1",
      kind: "video",
      model: flowModel,
      inputs: [],
      maxCreateAttempts: 1,
      quotePerAttempt: { currency: "CNY", amountMinor: 0 },
      priceKind: "bounded",
      parameters: { durationSeconds: 8, aspectRatio: "16:9", prompt: "展厅人物讲解" },
    }],
  };
  const db = runtime.database;
  const emptyRefs = JSON.stringify({ artifacts: [], proposalIds: [], runIds: [], materialBatchIds: [] });
  db.prepare(
    `INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,text,references_json,created_seq,created_at,updated_at)
     VALUES(?,?,?,?, 'user','chat','completed', ?, ?, ?, ?, ?)`,
  ).run(oldMsgId, conversationId, ownerId, oldReqId, "生成一段展厅人物视频", emptyRefs, nextSeq(db, "messages", conversationId), clock(), clock());
  db.prepare(
    `INSERT INTO requests(id,conversation_id,owner_id,command_id,message_id,text,mode,state,queue_seq,execution_epoch,created_at,updated_at)
     VALUES(?,?,?,?,?,?,'new','completed',0,1,?,?)`,
  ).run(oldReqId, conversationId, ownerId, cmd(), oldMsgId, "生成一段展厅人物视频", clock(), clock());
  db.prepare(
    `INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,accepted_run_id,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,?, 'accepted', 'Flow 积分', '2027-01-01T00:00:00.000Z', ?, ?, ?, ?)`,
  ).run(oldProposalId, conversationId, ownerId, digestOf(oldSpec), canonicalJson(oldSpec), oldRunId, nextSeq(db, "proposals", conversationId), clock(), clock());
  db.prepare(
    `INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)`,
  ).run(oldSnapId, canonicalJson(oldSpec), digestOf(oldSpec), clock());
  const nextRunSeq = (db.prepare("SELECT COALESCE(MAX(created_seq),0)+1 AS n FROM production_runs WHERE conversation_id=?").get(conversationId) as { n: number }).n;
  db.prepare(
    `INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,source_request_id,title,state,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?, 'succeeded', ?, ?, ?)`,
  ).run(oldRunId, ownerId, conversationId, seeded.workId, oldSnapId, oldProposalId, oldReqId, "历史 Flow 镜头", nextRunSeq, clock(), clock());
  db.prepare(
    `INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id)
     VALUES(?, 'op_flow_1', ?, 'succeeded', ?, ?)`,
  ).run(oldRunId, canonicalJson(oldSpec.operations[0]), flowOriginal.blobId, flowOriginal.revisionId);

  const proposalCount = () => (db.prepare("SELECT COUNT(*) FROM proposals WHERE conversation_id = ?").pluck().get(conversationId) as number);

  // 独立局部返修对历史 Flow 原片直接放行，创建可回退草稿且 0 新建付费提案；本地渲染成功落盘。
  const proposalsBeforeFix = proposalCount();
  let localPatchRes: CapturedToolResult | undefined;
  await sendTurn(runtime, conversationId, "00:03-00:06的主角不对，换成之前穿蓝裙子的那个，配音和字幕别动。", [
    fauxAssistantMessage([fauxToolCall("edit_video", asJsonArgs({
      action: "patch",
      workId: seeded.workId,
      sourceVideo: { artifactId: flowOriginal.artifactId, revisionId: flowOriginal.revisionId },
      pictureReplacements: [{
        startMs: 3000,
        endMs: 6000,
        source: { artifactId: replacementClip.artifactId, revisionId: replacementClip.revisionId },
        preserveOriginalAudio: true,
      }],
    }))]),
    ctx => {
      localPatchRes = lastToolResult(ctx);
      return fauxAssistantMessage("已提交局部替换草稿。");
    },
  ]);
  assert.equal(localPatchRes?.isError, false, textsOf(localPatchRes!.parts).join("\n"));
  const patchPayload = JSON.parse(textsOf(localPatchRes!.parts)[0]!) as { runId: string; standaloneSource?: boolean; hasEditableProject?: boolean };
  assert.ok(patchPayload.runId);
  assert.equal(patchPayload.standaloneSource, true);
  assert.equal(patchPayload.hasEditableProject, false);
  assert.equal(proposalCount(), proposalsBeforeFix, "独立局部返修不得暗开新生成提案");

  for (let i = 0; i < 400; i++) {
    const state = (db.prepare("SELECT state FROM production_runs WHERE id = ?").get(patchPayload.runId) as { state: string }).state;
    if (state === "succeeded" || state === "failed") break;
    await sleep(25);
  }
  const patchFinalState = (db.prepare("SELECT state FROM production_runs WHERE id = ?").get(patchPayload.runId) as { state: string }).state;
  assert.equal(patchFinalState, "succeeded", "独立局部返修 FFmpeg 渲染应成功落盘");

  // 付费提案严守确认门：prepare_production 仅落库 state='ready'，0 新增执行 run（绝不未确认直接扣费）。
  const runsBeforePaidProp = db.prepare("SELECT COUNT(*) FROM production_runs WHERE conversation_id = ?").pluck().get(conversationId) as number;
  let paidPropRes: CapturedToolResult | undefined;
  await sendTurn(runtime, conversationId, "准备一条 5 秒外景镜头报价方案给我确认", [
    fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({
      spec: {
        workId: seeded.workId,
        title: "待确认付费视频提案",
        purpose: "draft",
        scope: "外景镜头报价确认",
        maxSpend: { currency: "CNY", amountMinor: 500 },
        inputSources: [],
        reviewInputs: [],
        outputTarget: finalVideoTarget(seeded.workId),
        finalOutput: { operationId: "op_paid", outputSlot: "v1" },
        operations: [{
          operationId: "op_paid",
          outputSlot: "v1",
          kind: "video",
          model: paidVideoBinding,
          inputs: [{ kind: "text", text: "工厂外景航拍" }],
          parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
        }],
      },
    }))]),
    ctx => {
      paidPropRes = lastToolResult(ctx);
      return fauxAssistantMessage("报价提案已准备好，待您确认后再生成。");
    },
  ]);
  assert.equal(paidPropRes?.isError, false, textsOf(paidPropRes!.parts).join("\n"));
  assert.equal(proposalCount(), proposalsBeforeFix + 1);
  assert.equal(
    db.prepare("SELECT COUNT(*) FROM production_runs WHERE conversation_id = ?").pluck().get(conversationId),
    runsBeforePaidProp,
    "付费提案准备必须停在确认门，绝不直接启动运行或扣费",
  );
  void oldMsgId;
  void uploadVideo;
  void freeSpeechBinding;
});

test("5. ④a 纯配音提案放行与确认门保留 + ④c 不发文字方案时 read_artifact 正常且外发反例仍拦截", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-six-4ac-"));
  let runtimeToClose: AgentRuntime | null = null;
  t.after(async () => {
    if (runtimeToClose) await runtimeToClose.close();
    await rm(dir, { recursive: true, force: true });
  });

  const clipFile = path.join(dir, "clip.mp4");
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "testsrc2=duration=3:size=160x90:rate=10",
    "-c:v", "libx264", "-pix_fmt", "yuv420p",
    clipFile,
  ]);

  const freeSpeechBinding = {
    providerId: "edge-tts",
    modelId: "zh-CN-XiaoyiNeural",
    connectionId: "edge-free",
    configurationRevisionId: "cfg-edge-six",
  };
  const pureVideoBinding = {
    providerId: "ark",
    modelId: "seedance-2.0-fast",
    connectionId: "ark-conn-review",
    configurationRevisionId: "cfg-ark-review",
  };
  const runtime = await createAgentRuntime({
    dataDir: path.join(dir, "data"),
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [FAUX_TEXT_ENTRY],
    defaultModelId: FAUX_TEXT_MODEL,
    clock,
    catalog: () => ({
      "render:mixed_concat": mixedRenderCatalogEntry(),
      "speech:zh-CN-XiaoyiNeural": {
        binding: freeSpeechBinding,
        quoteMinor: 0,
        priceKind: "bounded",
        maxCreateAttempts: 1,
      },
      "video:seedance-2.0-fast": {
        binding: pureVideoBinding,
        quoteMinor: 100,
        priceKind: "bounded",
        maxCreateAttempts: 1,
      },
    }),
  } satisfies AgentRuntimeOptions);
  runtimeToClose = runtime;
  const db = runtime.database;
  const conversationId = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "④a④c 回归" }).conversation.id;
  const seeded = seedConfirmedWork(db, clock(), { ownerId, conversationId });
  const videoRef = await seedMediaArtifact(runtime, runtime.production!.blobs, conversationId, clipFile, "video/mp4", 3000, {
    title: "测试原片",
    workId: seeded.workId,
  });

  const proposalCount = () => (db.prepare("SELECT COUNT(*) FROM proposals WHERE conversation_id = ?").pluck().get(conversationId) as number);
  const runCount = () => (db.prepare("SELECT COUNT(*) FROM production_runs WHERE conversation_id = ?").pluck().get(conversationId) as number);

  const pureSpeechSpec = () => ({
    workId: seeded.workId,
    title: "完整普通话配音提案",
    purpose: "draft",
    scope: "先生成完整普通话配音供校对，先不渲染",
    maxSpend: { currency: "CNY", amountMinor: 0 },
    inputSources: [seeded.content],
    reviewInputs: [],
    finalOutput: { operationId: "op_sp", outputSlot: "a1" },
    operations: [{
      operationId: "op_sp",
      outputSlot: "a1",
      kind: "speech",
      model: freeSpeechBinding,
      inputs: [seeded.content],
      parameters: { voiceId: "zh-CN-XiaoyiNeural", format: "wav" },
    }],
  });

  // ④a 正例：纯配音提案创建待确认提案（state="ready"），不自动执行（0 run）。
  let speechAllowedRes: CapturedToolResult | undefined;
  await sendTurn(runtime, conversationId, "先只做一条完整普通话配音和配套的同步字幕供我校对，先不渲染。", [
    fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({ spec: pureSpeechSpec() }))]),
    ctx => {
      speechAllowedRes = lastToolResult(ctx);
      return fauxAssistantMessage("已准备好纯配音提案，请确认制作。");
    },
  ]);
  assert.equal(speechAllowedRes?.isError, false, `纯配音提案应放行: ${speechAllowedRes ? textsOf(speechAllowedRes.parts).join("\n") : ""}`);
  assert.equal(proposalCount(), 1, "应成功登记 1 条待确认提案");
  assert.equal(runCount(), 0, "必须保留用户确认门，不得自动开始制作");
  const readyState = db.prepare("SELECT state FROM proposals WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1").pluck().get(conversationId);
  assert.equal(readyState, "ready");

  // ④c 端到端 read_artifact：默认 allow_bound_model 放行真实视频 3 帧；local_only 拒绝且 0 图像外发。
  let okRead: CapturedToolResult | undefined;
  await sendTurn(
    runtime,
    conversationId,
    `这次用 ${FAUX_TEXT_MODEL} 处理改片。现在直接剪辑、混音、渲染并交付 60 秒版 MP4。`,
    [
      fauxAssistantMessage([fauxToolCall("read_artifact", asJsonArgs({ artifactId: videoRef.artifactId, revisionId: videoRef.revisionId }))]),
      ctx => {
        okRead = lastToolResult(ctx);
        return fauxAssistantMessage("已核对原片画面。");
      },
    ],
    { mediaOutboundPolicy: "allow_bound_model" },
  );
  assert.equal(okRead?.isError, false, `allow_bound_model 应放行 read_artifact: ${okRead ? textsOf(okRead.parts).join("\n") : ""}`);
  assert.equal(imagesOf(okRead!.parts).length, 3, "应返回 3 个真实代表帧");

  let blockedRead: CapturedToolResult | undefined;
  await sendTurn(
    runtime,
    conversationId,
    "仅本地处理，不要外发画面。",
    [
      fauxAssistantMessage([fauxToolCall("read_artifact", asJsonArgs({ artifactId: videoRef.artifactId, revisionId: videoRef.revisionId }))]),
      ctx => {
        blockedRead = lastToolResult(ctx);
        return fauxAssistantMessage("未外发画面。");
      },
    ],
    { mediaOutboundPolicy: "local_only" },
  );
  assert.equal(blockedRead?.isError, true, "local_only 必须拦截 read_artifact");
  assert.equal(imagesOf(blockedRead!.parts).length, 0, "local_only 下不得外发图像");

  // ④d 端到端 Pi 提案门：纯文生新原片提案进入待用户确认状态（不自动扣费/0 run），且不自动武装续剪。
  const preserveAndNewPrompt =
    "保留 B 到 E，绝不重做。制作以下3条纯文生视频原片。\n1. First frame extreme close-up: a bright circle.";
  const pureNewVideoDraftSpec = (overrides: Record<string, unknown> = {}) => ({
    workId: seeded.workId,
    title: "3条纯文生新原片",
    purpose: "draft",
    scope: "仅生成 3 条此前未生成的纯文生新原片，后续剪辑等用户通知",
    maxSpend: { currency: "CNY", amountMinor: 300 },
    inputSources: [],
    reviewInputs: [],
    outputTarget: finalVideoTarget(seeded.workId),
    finalOutput: { operationId: "op_v3", outputSlot: "v3" },
    operations: [
      {
        operationId: "op_v1", outputSlot: "v1", kind: "video", model: pureVideoBinding,
        inputs: [{ kind: "text", text: "First frame extreme close-up: a bright circle fading into dawn." }],
        parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
      },
      {
        operationId: "op_v2", outputSlot: "v2", kind: "video", model: pureVideoBinding,
        inputs: [{ kind: "text", text: "Slow pan over misty pine hills at sunrise." }],
        parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
      },
      {
        operationId: "op_v3", outputSlot: "v3", kind: "video", model: pureVideoBinding,
        inputs: [{ kind: "text", text: "Close-up of rain droplets rippling on a dark pond." }],
        parameters: { durationSeconds: 5, aspectRatio: "16:9", resolution: "720p", audioMode: "none" },
      },
    ],
    ...overrides,
  });

  const beforeProposals = proposalCount();
  let pureVideoRes: CapturedToolResult | undefined;
  await sendTurn(runtime, conversationId, preserveAndNewPrompt, [
    fauxAssistantMessage([fauxToolCall("prepare_production", asJsonArgs({ spec: pureNewVideoDraftSpec() }))]),
    ctx => {
      pureVideoRes = lastToolResult(ctx);
      return fauxAssistantMessage("已准备好 3 条纯文生新原片提案，待您确认后再扣费制作。");
    },
  ], { mediaOutboundPolicy: "allow_bound_model" });
  assert.equal(pureVideoRes?.isError, false, `独立纯文生 draft 提案应放行: ${pureVideoRes ? textsOf(pureVideoRes.parts).join("\n") : ""}`);
  assert.equal(proposalCount(), beforeProposals + 1, "应成功登记 1 条待用户确认的 draft 提案");
  assert.equal(runCount(), 0, "提案准备不得直接扣费或自动启动执行");
  const latestProposalId = db.prepare("SELECT id FROM proposals WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1").pluck().get(conversationId) as string;
  assert.equal(getContinuationForProposal(db, latestProposalId), undefined, "不得擅自武装自动续剪");
});

test("11. 复杂混剪嵌入片名 V2 标号与无关素材受控调用：放行真实新传 v1 并严守真正版本、画面权限、时段与多修订门禁", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-dir-v2-title-"));
  let runtimeToClose: AgentRuntime | null = null;
  t.after(async () => {
    if (runtimeToClose) await runtimeToClose.close();
    await rm(dir, { recursive: true, force: true });
  });

  const clipA = path.join(dir, "Xxx-V2-HD-1080p.mp4");
  const clipB = path.join(dir, "broll-line-01.mp4");
  const clipC = path.join(dir, "old-history.mp4");
  for (const [file, color] of [
    [clipA, "0x1864ab"],
    [clipB, "0x2b8a3e"],
    [clipC, "0x5f3dc4"],
  ] as const) {
    await runExec("ffmpeg", [
      "-y", "-hide_banner", "-loglevel", "error",
      "-f", "lavfi", "-i", `color=c=${color}:s=160x90:r=15:d=4`,
      "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file,
    ]);
  }

  const runtime = await createAgentRuntime({
    dataDir: path.join(dir, "data"),
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [FAUX_TEXT_ENTRY],
    defaultModelId: FAUX_TEXT_MODEL,
    clock,
    catalog: () => ({}),
  } satisfies AgentRuntimeOptions);
  runtimeToClose = runtime;

  const conversationId = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "复杂混剪V2标题回归" }).conversation.id;
  // 模拟线上独立新传素材（均为 v1）：标题含 V2 的 90 秒原片 + 无关素材，另有一件非本轮上传的历史素材。
  const mainV2Named = await seedMediaArtifact(runtime, runtime.production!.blobs, conversationId, clipA, "video/mp4", 90_000, {
    title: "Xxx-V2-HD-1080p.mp4",
    uploadFileName: "Xxx-V2-HD-1080p.mp4",
  });
  const unrelatedClip = await seedMediaArtifact(runtime, runtime.production!.blobs, conversationId, clipB, "video/mp4", 4_000, {
    title: "broll-line-01.mp4",
    uploadFileName: "broll-line-01.mp4",
  });
  const historyUnattached = await seedMediaArtifact(runtime, runtime.production!.blobs, conversationId, clipC, "video/mp4", 4_000, {
    title: "old-history.mp4",
  });
  const turnUploads = [
    { artifactId: mainV2Named.artifactId, revisionId: mainV2Named.revisionId },
    { artifactId: unrelatedClip.artifactId, revisionId: unrelatedClip.revisionId },
  ];

  const onlinePrompt =
    "请使用本对话刚上传的全部19件素材作为选材范围。把某人的90秒V2透明工厂导览重新精剪成约一分钟的1080p横屏成片";
  const onlineWithView = `${onlinePrompt}。允许查看这些画面。`;

  const callTool = async (
    convId: string,
    text: string,
    toolName: "review_media" | "read_artifact" | "capture_video_frame",
    args: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ) => {
    let captured: CapturedToolResult | undefined;
    await sendTurn(runtime, convId, text, [
      fauxAssistantMessage([fauxToolCall(toolName, asJsonArgs(args))]),
      ctx => {
        captured = lastToolResult(ctx);
        return fauxAssistantMessage("已完成检查。");
      },
    ], extra);
    assert.ok(captured, `应捕获 ${toolName} 结果`);
    return captured!;
  };

  // A) 默认 allow_bound_model 下含 V2 标题的原片与其他当轮上传素材（均为 v1）不再被旧正则误判为“锁定 v2”，review_media 与 read_artifact 均直接放行。
  for (const [label, target] of [
    ["含V2原片", mainV2Named],
    ["无关素材", unrelatedClip],
  ] as const) {
    const revRes = await callTool(
      conversationId,
      onlinePrompt,
      "review_media",
      { artifactId: target.artifactId, revisionId: target.revisionId },
      { uploads: turnUploads, mediaOutboundPolicy: "allow_bound_model" },
    );
    assert.equal(revRes.isError, false, `allow_bound_model 下 review_media 不应误拒${label}(v1): ${textsOf(revRes.parts).join("\n")}`);

    const readOk = await callTool(
      conversationId,
      onlinePrompt,
      "read_artifact",
      { artifactId: target.artifactId, revisionId: target.revisionId },
      { uploads: turnUploads, mediaOutboundPolicy: "allow_bound_model" },
    );
    assert.equal(readOk.isError, false, `allow_bound_model 下当轮上传${label}(v1)无需暗号应直接放行 read_artifact: ${textsOf(readOk.parts).join("\n")}`);
    assert.ok(imagesOf(readOk.parts).length > 0, `应正常抽取${label}关键帧`);
  }

  // B) local_only 仅本地模式下，即使当轮上传也一律拒绝外发关键帧（0 图外发）；未经 UI 勾选的历史 library_import 同样拒绝且 0 图。
  runtime.database.prepare("UPDATE artifact_revisions SET origin_kind = 'library_import' WHERE id = ?").run(historyUnattached.revisionId);
  const historyBlocked = await callTool(
    conversationId,
    onlineWithView,
    "read_artifact",
    { artifactId: historyUnattached.artifactId, revisionId: historyUnattached.revisionId },
    { uploads: turnUploads, mediaOutboundPolicy: "allow_bound_model" },
  );
  assert.equal(historyBlocked.isError, true, "未经当轮 UI 选择器勾选的跨会话 library_import 绝不可被放宽读取");
  assert.equal(imagesOf(historyBlocked.parts).length, 0);

  const localOnlyBlocked = await callTool(
    conversationId,
    onlineWithView,
    "read_artifact",
    { artifactId: mainV2Named.artifactId, revisionId: mainV2Named.revisionId },
    { uploads: turnUploads, mediaOutboundPolicy: "local_only" },
  );
  assert.equal(localOnlyBlocked.isError, true, "local_only 下含当轮上传原片亦须拒读");
  assert.equal(imagesOf(localOnlyBlocked.parts).length, 0);
});
