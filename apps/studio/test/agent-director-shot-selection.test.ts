import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type {
  ContentSourceInput,
  InputRef,
  MediaContent,
  MixedConcatSegments,
  SpeechBoundary,
  ToolRenderProject,
} from "../src/shared/agent/generated/contracts.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { getArtifactRow, insertRevision, MIXED_CATALOG_KEY } from "../src/server/agent/artifact-store.js";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import {
  emptyReferences,
  insertMessage,
  insertQueuedRequest,
  nextQueueSeq,
  nextSeq,
} from "../src/server/agent/conversation-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { planShotSelectionFrames } from "../src/server/agent/director/frame-sampling.js";
import { extractAuthoritativeTurnInlineScript } from "../src/server/agent/director/inline-script.js";
import {
  auditMixedCutSelection,
  clearShotSelectionMemoryCaches,
  inspectShotCandidates,
  resolveWorkScriptBaseline,
  validateShotDecisions,
  verifyShotSelectionBeforeRender,
} from "../src/server/agent/director/shot-selection.js";
import { getMediaSchedulerStats } from "../src/server/agent/local-media-scheduler.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { mixedRenderCatalogEntry } from "../src/server/agent/media-config.js";
import { probeVideoFile } from "../src/server/agent/media-probe.js";
import { AGENT_SYSTEM_PROMPT, sanitizeGeminiToolSchema } from "../src/server/agent/pi-runtime.js";
import { buildAgentTools, BusinessTools } from "../src/server/agent/pi-tools.js";
import { newAgentId } from "../src/server/agent/util.js";
import { finalVideoTarget } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const runExec = promisify(execFile);
const defaultSkillsRoot = path.resolve(import.meta.dirname, "../skills");
const FAUX_PROVIDER = "faux-shot-selection";
const FAUX_MODEL = "faux-director-v1";
const FAUX_ENTRY = {
  binding: {
    providerId: FAUX_PROVIDER,
    modelId: FAUX_MODEL,
    connectionId: "offline-fixture",
    configurationRevisionId: "shot-selection-test",
  },
  name: "Faux Director",
  kind: "text" as const,
  features: ["chat", "tools"],
  availability: "configured" as const,
  verificationNote: "离线 Faux 选镜",
  isDefault: true,
};
const asJsonArgs = <T,>(value: T): Record<string, never> => JSON.parse(JSON.stringify(value)) as Record<string, never>;

type RevisionMediaRef = Extract<InputRef, { kind: "artifact_revision" }>;

async function makePng(outFile: string, color: string, size = "640x360"): Promise<Buffer> {
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=${color}:s=${size}:d=0.1`,
    "-frames:v", "1", outFile,
  ]);
  return readFile(outFile);
}

async function makeSolidVideo(outFile: string, options: {
  color: string;
  durationSec: number;
  size?: string;
  freqHz?: number;
}): Promise<Buffer> {
  const size = options.size ?? "640x360";
  const freq = options.freqHz ?? 360;
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=${options.color}:s=${size}:r=24:d=${options.durationSec.toFixed(2)}`,
    "-f", "lavfi", "-i", `sine=frequency=${freq}:sample_rate=16000:duration=${options.durationSec.toFixed(2)}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest", outFile,
  ]);
  return readFile(outFile);
}

async function makeTwoColorCutVideo(outFile: string, colorA: string, colorB: string): Promise<Buffer> {
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=${colorA}:s=640x360:r=24:d=2.0`,
    "-f", "lavfi", "-i", `color=c=${colorB}:s=640x360:r=24:d=2.0`,
    "-f", "lavfi", "-i", "sine=frequency=400:sample_rate=16000:duration=4.0",
    "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
    "-map", "[v]", "-map", "2:a",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest", outFile,
  ]);
  return readFile(outFile);
}

function seedMediaArtifact(
  runtime: Pick<AgentRuntime, "database"> & { production?: { blobs: import("../src/server/agent/production-blobs.js").ProductionBlobs } },
  owner: string,
  convId: string,
  workId: string | null,
  title: string,
  bytes: Buffer,
  mimeType: "video/mp4" | "image/png",
  durationMs: number | null,
  now: string,
  options: { dubText?: string; dubBoundaries?: SpeechBoundary[]; originKind?: "user_upload" | "library_import" } = {},
): { artifactId: string; revisionId: string; blobId: string; digest: string; blobDigest: string; ref: RevisionMediaRef; sourceRef: ContentSourceInput } {
  const blobs = runtime.production!.blobs;
  const blob = blobs.persist(owner, convId, bytes, mimeType, durationMs);
  const kind = mimeType.startsWith("image/") ? "image" : "video";
  const artifactId = newAgentId("art");
  runtime.database.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?)`,
  ).run(artifactId, convId, owner, title, kind, workId, nextSeq(runtime.database, "artifacts", convId), now, now);
  const artifact = getArtifactRow(runtime.database, owner, artifactId)!;
  const content: MediaContent = {
    format: "media",
    blobId: blob.id,
    mimeType,
    durationMs,
    ...(options.dubText
      ? {
          dub: {
            text: options.dubText,
            voice: "zh-CN-XiaoxiaoNeural",
            rate: "+0%",
            granularity: options.dubBoundaries?.length ? "word" : "none",
            boundaries: options.dubBoundaries ?? [],
          },
        }
      : {}),
  };
  const rev = insertRevision(
    runtime.database,
    now,
    artifact,
    null,
    { title, kind, content },
    null,
    options.originKind ?? "user_upload",
  );
  runtime.database.prepare("INSERT OR IGNORE INTO revision_blob_links(revision_id, blob_id) VALUES (?, ?)").run(rev.id, blob.id);
  const ref: RevisionMediaRef = { kind: "artifact_revision", artifactId, revisionId: rev.id, digest: rev.digest };
  const sourceRef: ContentSourceInput = { kind: "artifact_revision", artifactId, revisionId: rev.id, digest: rev.digest };
  return {
    artifactId,
    revisionId: rev.id,
    blobId: blob.id,
    digest: rev.digest,
    blobDigest: blob.digest,
    ref,
    sourceRef,
  };
}

function seedScriptRevisions(
  db: AgentRuntime["database"],
  owner: string,
  convId: string,
  workId: string,
  oldText: string,
  currentText: string,
  now: string,
): { artifactId: string; oldRevisionId: string; currentRevisionId: string } {
  const artifactId = newAgentId("art");
  db.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES (?, ?, ?, '口播脚本', 'script', ?, NULL, 0, ?, ?, ?)`,
  ).run(artifactId, convId, owner, workId, nextSeq(db, "artifacts", convId), now, now);
  const art1 = getArtifactRow(db, owner, artifactId)!;
  const oldRev = insertRevision(db, now, art1, null, {
    title: "口播脚本 v1",
    kind: "script",
    content: { format: "markdown", text: oldText, narrationText: oldText },
  }, null, "delivered");
  const art2 = getArtifactRow(db, owner, artifactId)!;
  const curRev = insertRevision(db, now, art2, oldRev.id, {
    title: "口播脚本 v2",
    kind: "script",
    content: { format: "markdown", text: currentText, narrationText: currentText },
  }, null, "delivered");
  return { artifactId, oldRevisionId: oldRev.id, currentRevisionId: curRev.id };
}

function createRunningTurn(
  db: AgentRuntime["database"],
  owner: string,
  convId: string,
  userText: string,
  now: string,
): { requestId: string; messageId: string; ctx: RequestContext } {
  const messageId = newAgentId("msg");
  const requestId = newAgentId("req");
  insertMessage(db, now, {
    id: messageId,
    ownerId: owner,
    conversationId: convId,
    requestId,
    role: "user",
    kind: "chat",
    state: "completed",
    text: userText,
    references: emptyReferences(),
    target: null,
    createdSeq: nextSeq(db, "messages", convId),
  });
  insertQueuedRequest(db, now, {
    id: requestId,
    ownerId: owner,
    conversationId: convId,
    commandId: newAgentId("cmd"),
    messageId,
    text: userText,
    target: null,
    skillId: null,
    modelId: null,
    queueSeq: nextQueueSeq(db, convId),
  });
  db.prepare("UPDATE requests SET state='running', execution_epoch=1 WHERE id=?").run(requestId);
  const ctx = {
    actorId: owner,
    conversationId: convId,
    requestId,
    executionEpoch: 1,
    target: null,
    actionSourceMessageId: messageId,
    toolCallId: newAgentId("tc"),
  } as unknown as RequestContext;
  return { requestId, messageId, ctx };
}

function makeWords(clauses: string[], startMs = 200): SpeechBoundary[] {
  let cursor = startMs;
  const out: SpeechBoundary[] = [];
  for (const word of clauses) {
    out.push({ text: word, offsetMs: cursor, durationMs: 360 });
    cursor += 400;
  }
  return out;
}

async function waitForTurnDone(runtime: AgentRuntime, owner: string, convId: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = runtime.database.prepare(
      "SELECT COUNT(*) AS cnt FROM requests WHERE owner_id=? AND conversation_id=? AND state IN ('queued','running')",
    ).get(owner, convId) as { cnt: number };
    if (row.cnt === 0) return;
    await new Promise(r => setTimeout(r, 40));
  }
  throw new Error("等待 Pi 回合结束超时");
}

async function waitForRunSucceeded(runtime: AgentRuntime, runId: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (runtime.worker) await runtime.worker.pollOnce();
    const row = runtime.database.prepare("SELECT state, issue_json FROM production_runs WHERE id=?").get(runId) as {
      state: string;
      issue_json: string | null;
    } | undefined;
    if (row?.state === "succeeded") return;
    if (row?.state === "failed" || row?.state === "cancelled") {
      throw new Error(`渲染运行失败: ${row.state} ${row.issue_json ?? ""}`);
    }
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error("等待本地渲染完成超时");
}

test("1. 去重低清关键帧与疑点加密：静态段去重、硬切前后加密、严守授权区间", { timeout: 60_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-pick-sampling-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const cutFile = path.join(dir, "cut.mp4");
  await makeTwoColorCutVideo(cutFile, "0x1d4ed8", "0xdc2626");
  const facts = await probeVideoFile(cutFile);

  const plan = await planShotSelectionFrames(cutFile, facts, { maxFrames: 6 });
  assert.ok(plan.detectedShotCount >= 2, `应检测到 2 个镜头，实际 ${plan.detectedShotCount}`);
  assert.ok(plan.deduplicatedCount >= 1, "纯色静态段应触发真实视觉去重以省 token");
  assert.ok(plan.frames.some(f => f.role === "suspect"), "硬切处应触发疑点加密取帧");
  assert.ok(plan.frames.length <= 6 && plan.frames.length >= 2);
  assert.ok(plan.edgeVisuals && plan.edgeVisuals.internalCutCount >= 1);

  const scoped = await planShotSelectionFrames(cutFile, facts, {
    authorizedRanges: [{ startMs: 500, endMs: 1500 }],
    maxFrames: 4,
  });
  assert.ok(scoped.frames.every(f => f.timeMs >= 500 && f.timeMs <= 1500), "不得越界抽帧");
  await assert.rejects(
    () => planShotSelectionFrames(cutFile, facts, {
      authorizedRanges: [{ startMs: 500, endMs: 1500 }],
      explicitTimesMs: [2600],
    }),
    (err: { code?: string }) => err.code === "INVALID_INPUT",
  );
});

test("2. 错人/旧稿/同人替换/缓存复用/过期收据/未授权/无关素材/锁点原声与缺镜提案门", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-pick-core-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const owner = "local-owner";
  const now = () => "2026-12-20T10:00:00.000Z";
  const convId = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "选镜核心验证" }).conversation.id;
  const workA = createWork(db, now(), { ownerId: owner, conversationId: convId }, "咖啡馆人物短片");
  const workB = createWork(db, now(), { ownerId: owner, conversationId: convId }, "无关作品B");

  const refBlueBytes = await makePng(path.join(dir, "ref-blue.png"), "0x1d4ed8");
  const refGreenBytes = await makePng(path.join(dir, "ref-green.png"), "0x15803d");
  const wrongPersonBytes = await makeSolidVideo(path.join(dir, "wrong-red.mp4"), { color: "0xdc2626", durationSec: 3, freqHz: 320 });
  const rightPersonBytes = await makeSolidVideo(path.join(dir, "right-blue.mp4"), { color: "0x1d4ed8", durationSec: 3, freqHz: 440 });
  const oldLinesBytes = await makeSolidVideo(path.join(dir, "old-lines.mp4"), { color: "0x1e40af", durationSec: 3, freqHz: 380 });
  const otherWorkBytes = await makeSolidVideo(path.join(dir, "work-b.mp4"), { color: "0x9333ea", durationSec: 2, freqHz: 500 });

  seedMediaArtifact(runtime, owner, convId, workA.id, "主角定妆参考图", refBlueBytes, "image/png", null, now());
  const wrongClip = seedMediaArtifact(runtime, owner, convId, workA.id, "正确主角_定妆终版.mp4", wrongPersonBytes, "video/mp4", 3000, now());
  const rightClip = seedMediaArtifact(
    runtime,
    owner,
    convId,
    workA.id,
    "raw_take_02.mp4",
    rightPersonBytes,
    "video/mp4",
    3000,
    now(),
    {
      dubText: "欢迎来到全新极简咖啡馆，今天体验埃塞俄比亚手冲咖啡。",
      dubBoundaries: makeWords(["欢迎", "来到", "全新", "极简", "咖啡馆", "体验", "手冲咖啡"]),
    },
  );
  const oldScriptClip = seedMediaArtifact(
    runtime,
    owner,
    convId,
    workA.id,
    "最新台词终版_v2.mp4",
    oldLinesBytes,
    "video/mp4",
    3000,
    now(),
    {
      dubText: "欢迎来到传统红砖展厅，限时特价九十九元抢购。",
      dubBoundaries: makeWords(["欢迎", "来到", "传统", "红砖", "展厅", "限时", "特价", "九十九元"]),
    },
  );
  const workBClip = seedMediaArtifact(runtime, owner, convId, workB.id, "无关作品镜头.mp4", otherWorkBytes, "video/mp4", 2000, now());

  seedScriptRevisions(
    db,
    owner,
    convId,
    workA.id,
    "欢迎来到传统红砖展厅，限时特价九十九元抢购。",
    "欢迎来到全新极简咖啡馆，今天体验埃塞俄比亚手冲咖啡。",
    now(),
  );

  const catalog = () => ({ [MIXED_CATALOG_KEY]: mixedRenderCatalogEntry() });
  const tools = new BusinessTools(db, now, catalog, undefined, blobs, undefined, runtime.production);

  const makeRenderReq = (clip: typeof rightClip, lockCut = false): ToolRenderProject => ({
    workId: workA.id,
    title: "选镜成片",
    scope: "按选镜结果混剪",
    purpose: "draft" as const,
    inputSources: [clip.sourceRef],
    reviewInputs: [],
    operations: [{
      operationId: `op-${newAgentId("o")}`,
      outputSlot: "final",
      inputs: [clip.ref],
      parameters: {
        assembly: "mixed_concat" as const,
        format: "mp4" as const,
        width: 640,
        height: 360,
        fps: 24 as const,
        segmentIds: ["seg-1"],
        segments: [{
          kind: "video" as const,
          inputSlot: 0,
          startMs: 0,
          durationMs: 2500,
          originalGain: 1,
          ...(lockCut ? { lockCut: true } : {}),
        }] as MixedConcatSegments,
      },
      target: finalVideoTarget("选镜成片"),
    }],
  });

  // A) 获授权看帧与核对对白回合：未取帧直接调 render_project 必须被渲染前门禁拦截。
  const turnAuth = createRunningTurn(
    db,
    owner,
    convId,
    "请看画面和参考图核对人物服装，并核对口播台词，选对人的镜头混剪成片，别选错人也别选旧台词。",
    now(),
  );
  await assert.rejects(
    () => tools.renderProject(turnAuth.ctx, makeRenderReq(wrongClip)),
    (err: { code?: string; message?: string }) => err.code === "INVALID_INPUT" && /取帧核验收据/.test(err.message ?? ""),
    "未实测取帧直接 render_project 必须拦截",
  );

  // B) 无关作品素材（workB）与篡改 digest 均须拒绝。
  await assert.rejects(
    () => tools.inspectShotCandidates(turnAuth.ctx, { workId: workA.id, candidates: [workBClip.ref] }),
    (err: { code?: string }) => err.code === "TARGET_SCOPE_MISMATCH",
    "跨作品无关素材必须拒绝",
  );
  await assert.rejects(
    () => tools.inspectShotCandidates(turnAuth.ctx, {
      workId: workA.id,
      candidates: [{ kind: "artifact_revision", artifactId: rightClip.artifactId, revisionId: rightClip.revisionId, digest: "0".repeat(64) }],
    }),
    (err: { code?: string }) => err.code === "INVALID_INPUT",
    "篡改/过期 digest 必须拒绝",
  );

  // C) 真实调用 inspectShotCandidates：低清关键帧、真实收据、识别旧台词，二刷命中版本缓存与同轮图片去重。
  const firstInspect = await tools.inspectShotCandidates(turnAuth.ctx, {
    workId: workA.id,
    candidates: [wrongClip.ref, oldScriptClip.ref, rightClip.ref],
  });
  assert.equal(firstInspect.result.filenameNotEvidence, true);
  assert.equal(firstInspect.result.visualAuthorized, true);
  assert.equal(firstInspect.result.transcriptAuthorized, true);
  assert.equal(firstInspect.result.references.length, 1);
  assert.equal(firstInspect.result.references[0]!.visualSent, true);
  assert.equal(firstInspect.result.candidates.length, 3);
  const [cWrong, cOld, cRight] = firstInspect.result.candidates;
  assert.equal(cOld!.dialogueEvidence.status, "stale_script_match", "必须识别旧稿旧台词，即使文件名写着最新终版");
  assert.equal(cRight!.dialogueEvidence.status, "verified_match", "现行台词镜头应判为匹配");
  assert.ok(cWrong!.sampledFrames.every(f => f.width <= 512 && f.height <= 512), "只给 Pi 低分辨率关键帧（≤512px）");
  assert.ok(firstInspect.blocks.some(b => b.type === "image"), "获授权后应返回真实低清关键帧图像块");

  const secondInspect = await tools.inspectShotCandidates(turnAuth.ctx, {
    workId: workA.id,
    candidates: [wrongClip.ref, oldScriptClip.ref, rightClip.ref],
  });
  assert.ok(secondInspect.result.cacheStats.signalCacheHits >= 3, "按版本/digest 本地缓存应命中信号扫描");
  assert.ok(secondInspect.result.cacheStats.keyframeCacheHits >= 3, "按版本/digest 本地缓存应命中低清关键帧");
  assert.ok(secondInspect.result.cacheStats.turnImageDeduped >= 3, "同轮重复核验应去重不重复发图省 token");
  assert.equal(secondInspect.blocks.filter(b => b.type === "image").length, 0, "同轮已发过的帧不再重复附图片字节");

  // D) 反伪造收据：伪造 receiptId 或虚报未看时刻必被拒。
  await assert.rejects(
    () => tools.updateWorkMemory(turnAuth.ctx, {
      workId: workA.id,
      shotDecisions: [{
        shotLabel: "主镜",
        receiptId: "rcpt_fake_forged",
        digest: rightClip.blobDigest,
        checkedTimesMs: [0],
        verdict: "selected",
        rationale: "伪造收据测试",
      }],
    }),
    (err: { code?: string }) => err.code === "INVALID_INPUT",
    "伪造 receiptId 必须拒绝",
  );
  await assert.rejects(
    () => tools.updateWorkMemory(turnAuth.ctx, {
      workId: workA.id,
      shotDecisions: [{
        shotLabel: "主镜",
        receiptId: cRight!.receiptId,
        digest: rightClip.blobDigest,
        checkedTimesMs: [99999],
        verdict: "selected",
        rationale: "虚报未看时刻",
      }],
    }),
    (err: { code?: string }) => err.code === "INVALID_INPUT",
    "虚报未看时刻必须拒绝",
  );

  // E) 合法记录「错人淘汰 + 同人替换」：淘汰错人片与旧稿片均在 render_project 前拦截，同人替换放行并真出 MP4。
  await tools.updateWorkMemory(turnAuth.ctx, {
    workId: workA.id,
    shotDecisions: [
      {
        shotLabel: "主镜",
        receiptId: cWrong!.receiptId,
        artifactId: wrongClip.artifactId,
        revisionId: wrongClip.revisionId,
        digest: wrongClip.digest,
        checkedTimesMs: [cWrong!.sampledFrames[0]!.timeMs],
        verdict: "rejected",
        issues: ["wrong_person", "wrong_wardrobe"],
        rationale: "实测低清帧为红衣错人，与参考图蓝衣主角不符",
      },
      {
        shotLabel: "主镜",
        receiptId: cRight!.receiptId,
        artifactId: rightClip.artifactId,
        revisionId: rightClip.revisionId,
        digest: rightClip.digest,
        checkedTimesMs: [cRight!.sampledFrames[0]!.timeMs],
        verdict: "selected",
        rationale: "同人替换：实测帧与参考图人物服装一致且口播匹配现行脚本",
        replacedFromRevisionId: wrongClip.revisionId,
      },
    ],
  });

  await assert.rejects(
    () => tools.renderProject(turnAuth.ctx, makeRenderReq(wrongClip)),
    (err: { code?: string; message?: string }) => err.code === "INVALID_INPUT" && /wrong_person|淘汰/.test(err.message ?? ""),
    "已判定错人淘汰素材不得混入 render_project",
  );
  await assert.rejects(
    () => tools.renderProject(turnAuth.ctx, makeRenderReq(oldScriptClip)),
    (err: { code?: string; message?: string }) => err.code === "INVALID_INPUT" && /旧稿|旧台词/.test(err.message ?? ""),
    "旧稿旧台词素材不得混入 render_project",
  );

  const planned = await tools.planMixedCut(turnAuth.ctx, {
    workId: workA.id,
    inputs: [rightClip.ref],
    segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2500, originalGain: 1 }],
    shotSelections: [{
      segmentIndex: 0,
      receiptId: cRight!.receiptId,
      checkedTimesMs: [cRight!.sampledFrames[0]!.timeMs],
      replacedFromRevisionId: wrongClip.revisionId,
      verifiedChecks: ["character", "wardrobe", "dialogue"],
    }],
  });
  assert.equal(planned.shotSelectionAudit.status, "verified");
  assert.equal(planned.shotSelectionAudit.blockingIssues.length, 0);

  const okRender = await tools.renderProject(turnAuth.ctx, makeRenderReq(rightClip));
  await waitForRunSucceeded(runtime, okRender.run.id);

  // F) 保留指定切点与原声：用户显式 lockCut 不得误拦。
  const lockedRender = await tools.renderProject(turnAuth.ctx, makeRenderReq(wrongClip, true));
  await waitForRunSucceeded(runtime, lockedRender.run.id);

  // G) 过期收据拦截：更新参考图后旧收据立即过期，未重验直接 update_work_memory / plan_mixed_cut / render_project 均须拦截。
  seedMediaArtifact(runtime, owner, convId, workA.id, "主角新定妆参考图", refGreenBytes, "image/png", null, now());
  await assert.rejects(
    () => tools.updateWorkMemory(turnAuth.ctx, {
      workId: workA.id,
      shotDecisions: [{
        shotLabel: "主镜",
        receiptId: cRight!.receiptId,
        digest: rightClip.digest,
        checkedTimesMs: [cRight!.sampledFrames[0]!.timeMs],
        verdict: "selected",
        rationale: "尝试复用过期收据",
      }],
    }),
    (err: { code?: string; message?: string }) => err.code === "INVALID_INPUT" && /过期/.test(err.message ?? ""),
    "参考图变更后不得复用过期收据写入 shotDecisions",
  );
  await assert.rejects(
    () => tools.planMixedCut(turnAuth.ctx, {
      workId: workA.id,
      inputs: [rightClip.ref],
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2500, originalGain: 1 }],
      shotSelections: [{
        segmentIndex: 0,
        receiptId: cRight!.receiptId,
        checkedTimesMs: [cRight!.sampledFrames[0]!.timeMs],
      }],
    }),
    (err: { code?: string; message?: string }) => err.code === "INVALID_INPUT" && /过期/.test(err.message ?? ""),
    "参考图变更后不得复用过期收据通过 plan_mixed_cut",
  );
  await assert.rejects(
    () => tools.renderProject(turnAuth.ctx, makeRenderReq(rightClip)),
    (err: { code?: string; message?: string }) => err.code === "INVALID_INPUT" && /过期/.test(err.message ?? ""),
    "参考图变更后旧收据必须过期并拦截渲染",
  );

  // G2) 单点时刻限制、禁止扩权到其他候选、library_import 不自动授看画/转写权。
  const pointOnlyTurn = createRunningTurn(db, owner, convId, "请只看第 1 秒的画面", now());
  const pointSingle = await tools.inspectShotCandidates(pointOnlyTurn.ctx, {
    workId: workA.id,
    candidates: [rightClip.ref],
  });
  assert.deepEqual(
    pointSingle.result.candidates[0]!.sampledFrames.map(f => f.timeMs),
    [1000],
    "“只看第 1 秒”必须仅抽取 1000ms 单帧，绝不外发其它时刻",
  );
  assert.equal(pointSingle.result.candidates[0]!.transcriptExposed, false, "仅看单点画面不得泄露对白转写");

  // G2b) 画面覆盖时间窗回归：半开源窗、timeAnchors 变速、旧有效单点复用、空引用、错/伪/越界收据、局部替镜与 parent 返修门禁。
  type VideoSeg = Extract<MixedConcatSegments[number], { kind: "video" }>;
  type AuditInput = Parameters<typeof auditMixedCutSelection>[3];
  type AuditOpts = NonNullable<Parameters<typeof auditMixedCutSelection>[4]>;
  const authUserText = "请看画面和参考图核对人物服装，并核对口播台词，选对人的镜头混剪成片，别选错人也别选旧台词。";
  const isInvalidInput = (err: unknown): boolean =>
    typeof err === "object" && err !== null && (err as { code?: string }).code === "INVALID_INPUT";
  const vSeg = (
    startMs: number,
    durationMs: number,
    extra?: {
      inputSlot?: number;
      timeAnchors?: VideoSeg["timeAnchors"];
      pictureSource?: VideoSeg["pictureSource"];
    },
  ): VideoSeg => ({
    kind: "video",
    inputSlot: extra?.inputSlot ?? 0,
    startMs,
    durationMs,
    originalGain: 1,
    ...(extra?.timeAnchors !== undefined ? { timeAnchors: extra.timeAnchors } : {}),
    ...(extra?.pictureSource !== undefined ? { pictureSource: extra.pictureSource } : {}),
  });
  const ramp = (sourceMs: number, targetMs: number): NonNullable<VideoSeg["timeAnchors"]> => [
    { sourceMs: 0, targetMs: 0 },
    { sourceMs, targetMs },
  ];
  const audit = (
    segments: MixedConcatSegments,
    options: AuditOpts = {},
    inputs: AuditInput["inputs"] = [rightClip.ref],
  ) => auditMixedCutSelection(
    db,
    blobs,
    turnAuth.ctx,
    { workId: workA.id, inputs, segments },
    { userText: authUserText, ...options },
  );
  const makePatchProject = (
    c0: typeof rightClip,
    c1: typeof rightClip,
    segments: MixedConcatSegments,
  ): ToolRenderProject => ({
    workId: workA.id,
    title: "局部返修",
    scope: "局部替镜",
    purpose: "draft",
    inputSources: [c0.sourceRef, c1.sourceRef],
    reviewInputs: [],
    operations: [{
      operationId: `op-patch-${newAgentId("o")}`,
      outputSlot: "final",
      inputs: [c0.ref, c1.ref],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 640,
        height: 360,
        fps: 24,
        segmentIds: ["seg-0", "seg-1", "seg-2"],
        segments,
      },
      target: finalVideoTarget("局部返修"),
    }],
  });

  const pointReceipt = pointSingle.result.candidates[0]!;
  const knownTimes = [...new Set([...cRight!.sampledFrames.map(f => f.timeMs), 1000, 2000])];
  const unseenStart = Array.from({ length: 26 }, (_, i) => 120 + i * 110).find(
    s => knownTimes.every(t => t < s || t >= s + 100),
  )!;
  assert.ok(Number.isInteger(unseenStart), `未找到 rightClip 未检时间窗: ${JSON.stringify(knownTimes)}`);

  type SingleCase = {
    name: string;
    seg: VideoSeg;
    opts?: AuditOpts;
    expect: "verified" | "blocked" | "throw";
    strictUnverified?: boolean;
  };
  const runSingleCases = (cases: readonly SingleCase[]) => {
    for (const c of cases) {
      if (c.expect === "throw") {
        assert.throws(() => audit([c.seg], c.opts), isInvalidInput, c.name);
        continue;
      }
      const res = audit([c.seg], c.opts);
      assert.equal(res.status, c.expect, c.name);
      if (c.expect === "verified") {
        assert.deepEqual(res.verifiedSegmentIndices, [0], c.name);
        assert.deepEqual(res.unverifiedSegmentIndices, [], c.name);
        assert.equal(res.blockingIssues.length, 0, c.name);
      } else {
        assert.deepEqual(res.verifiedSegmentIndices, [], c.name);
        assert.deepEqual(res.unverifiedSegmentIndices, [0], c.name);
        assert.ok(
          res.blockingIssues.some(i => i.segmentIndex === 0 && (
            c.strictUnverified ? i.code === "unverified_visual" : (i.code === "unverified_visual" || i.code === "stale_receipt")
          )),
          c.name,
        );
      }
    }
  };

  // 1) 基于 pointSingle（真实仅 1000ms 单帧，G 改参考后唯一有效收据）：半开源窗、同片换窗、timeAnchors 变速、空引用、错/伪/过期收据。
  runSingleCases([
    { name: "[1000,1500) 自动命中 1000ms", seg: vSeg(1000, 500), expect: "verified" },
    { name: "[1000,1500) 显式引用命中", seg: vSeg(1000, 500), opts: { shotSelections: [{ segmentIndex: 0, receiptId: pointReceipt.receiptId, checkedTimesMs: [1000] }] }, expect: "verified" },
    { name: "[0,1000) 自动终点不含", seg: vSeg(0, 1000), expect: "blocked" },
    { name: "[0,1000) 显式点 1000ms 窗外抛错", seg: vSeg(0, 1000), opts: { shotSelections: [{ segmentIndex: 0, receiptId: pointReceipt.receiptId, checkedTimesMs: [1000] }] }, expect: "throw" },
    { name: "[0,1000) 仅传单点收据窗外抛错", seg: vSeg(0, 1000), opts: { shotSelections: [{ segmentIndex: 0, receiptId: pointReceipt.receiptId }] }, expect: "throw" },
    { name: "同片换窗 [1500,2500) 自动拦截", seg: vSeg(1500, 1000), expect: "blocked" },
    { name: "同片换窗 [1500,2500) 显式单点收据窗外抛错", seg: vSeg(1500, 1000), opts: { shotSelections: [{ segmentIndex: 0, receiptId: pointReceipt.receiptId }] }, expect: "throw" },
    { name: "同片未检窗自动拦截", seg: vSeg(unseenStart, 100), expect: "blocked", strictUnverified: true },
    { name: "2x 快放 [200,1200) 命中 1000ms", seg: vSeg(200, 500, { timeAnchors: ramp(1000, 500) }), opts: { shotSelections: [{ segmentIndex: 0, receiptId: pointReceipt.receiptId, checkedTimesMs: [1000] }] }, expect: "verified" },
    { name: "2x 快放 [0,1000) 自动终点不含", seg: vSeg(0, 500, { timeAnchors: ramp(1000, 500) }), expect: "blocked" },
    { name: "2x 快放 [0,1000) 显式点窗外抛错", seg: vSeg(0, 500, { timeAnchors: ramp(1000, 500) }), opts: { shotSelections: [{ segmentIndex: 0, receiptId: pointReceipt.receiptId, checkedTimesMs: [1000] }] }, expect: "throw" },
    { name: "0.5x 慢放 [0,800) 自动收缩越界", seg: vSeg(0, 1600, { timeAnchors: ramp(800, 1600) }), expect: "blocked" },
    { name: "0.5x 慢放 [0,800) 显式点窗外抛错", seg: vSeg(0, 1600, { timeAnchors: ramp(800, 1600) }), opts: { shotSelections: [{ segmentIndex: 0, receiptId: pointReceipt.receiptId, checkedTimesMs: [1000] }] }, expect: "throw" },
    { name: "0.5x 慢放 [800,1100) 命中 1000ms", seg: vSeg(800, 600, { timeAnchors: ramp(300, 600) }), opts: { shotSelections: [{ segmentIndex: 0, receiptId: pointReceipt.receiptId, checkedTimesMs: [1000] }] }, expect: "verified" },
    { name: "有授权空引用缺证据拦截", seg: vSeg(unseenStart, 100), opts: { shotSelections: [{ segmentIndex: 0 }] }, expect: "blocked", strictUnverified: true },
    { name: "checkedTimesMs 不在收据采样内抛错", seg: vSeg(1000, 500), opts: { shotSelections: [{ segmentIndex: 0, receiptId: pointReceipt.receiptId, checkedTimesMs: [2000] }] }, expect: "throw" },
    { name: "错素材收据抛错", seg: vSeg(1000, 500), opts: { shotSelections: [{ segmentIndex: 0, receiptId: cWrong!.receiptId, checkedTimesMs: [cWrong!.sampledFrames[0]!.timeMs] }] }, expect: "throw" },
    { name: "G 改参考后 cRight 已过期抛错", seg: vSeg(1000, 500), opts: { shotSelections: [{ segmentIndex: 0, receiptId: cRight!.receiptId, checkedTimesMs: [cRight!.sampledFrames[0]!.timeMs] }] }, expect: "throw" },
    { name: "伪造不存在收据抛错", seg: vSeg(1000, 500), opts: { shotSelections: [{ segmentIndex: 0, receiptId: "rcpt_nonexistent_shot_audit", checkedTimesMs: [1000] }] }, expect: "throw" },
  ]);

  const emptyCitationUnauth = audit([vSeg(unseenStart, 100)], {
    userText: "请直接拼接导出成片",
    activeContinuation: null,
    shotSelections: [{ segmentIndex: 0 }],
  });
  assert.equal(emptyCitationUnauth.visualAuthorized, false);
  assert.equal(emptyCitationUnauth.blockingIssues.length, 0, "空引用未授权不得阻止");
  assert.notEqual(emptyCitationUnauth.status, "verified", "空引用未授权不得冒充 verified");
  assert.notEqual(emptyCitationUnauth.status, "blocked");
  assert.deepEqual(emptyCitationUnauth.verifiedSegmentIndices, []);
  assert.deepEqual(emptyCitationUnauth.unverifiedSegmentIndices, [0]);

  // 2) 再取更新合法单点（第 2 秒 = 2000ms），验证旧 1000ms 仍可合法复用，且错引 2000ms 收据覆盖 [1000,1500) 必抛错。
  const point2Turn = createRunningTurn(db, owner, convId, "请只看第 2 秒的画面", now());
  const point2Single = await tools.inspectShotCandidates(point2Turn.ctx, {
    workId: workA.id,
    candidates: [rightClip.ref],
  });
  const point2Receipt = point2Single.result.candidates[0]!;
  assert.deepEqual(point2Receipt.sampledFrames.map(f => f.timeMs), [2000], "“只看第 2 秒”应仅抽取 2000ms 单帧");
  runSingleCases([
    { name: "存在更新 2000ms 收据时 [1000,1500) 自动复用旧 1000ms", seg: vSeg(1000, 500), expect: "verified" },
    { name: "显式引用旧 1000ms 收据覆盖 [1000,1500)", seg: vSeg(1000, 500), opts: { shotSelections: [{ segmentIndex: 0, receiptId: pointReceipt.receiptId, checkedTimesMs: [1000] }] }, expect: "verified" },
    { name: "更新 2000ms 收据自动覆盖 [2000,2500)", seg: vSeg(2000, 500), expect: "verified" },
    { name: "显式错引 2000ms 收据覆盖 [1000,1500) 窗外抛错", seg: vSeg(1000, 500), opts: { shotSelections: [{ segmentIndex: 0, receiptId: point2Receipt.receiptId }] }, expect: "throw" },
    { name: "显式错引 2000ms 点覆盖 [1000,1500) 窗外抛错", seg: vSeg(1000, 500), opts: { shotSelections: [{ segmentIndex: 0, receiptId: point2Receipt.receiptId, checkedTimesMs: [2000] }] }, expect: "throw" },
  ]);

  // 3) 实际 pictureSource 保声/换声替镜、精确 patchReplacedSegmentIndices: new Set([1]) 跳过外围不算已核，及 parent 返修 render 门禁。
  const outer = vSeg(0, 500);
  const patchOpts: AuditOpts = { patchOnlyReplacedSegments: true, patchReplacedSegmentIndices: new Set([1]) };
  const patchCases: {
    name: string;
    clips: [typeof rightClip, typeof rightClip];
    mid: VideoSeg;
    opts?: AuditOpts;
    expect: "verified" | "blocked" | "throw";
  }[] = [
    { name: "保声替镜 pictureSource [1000,1500) 命中且外围不算已核", clips: [wrongClip, rightClip], mid: vSeg(0, 500, { pictureSource: { inputSlot: 1, startMs: 1000 } }), opts: { ...patchOpts, shotSelections: [{ segmentIndex: 1, receiptId: pointReceipt.receiptId, checkedTimesMs: [1000] }] }, expect: "verified" },
    { name: "保声替镜宿主含 1000ms 但 pictureSource [0,1000) 终点外拦截", clips: [wrongClip, rightClip], mid: vSeg(1000, 1000, { pictureSource: { inputSlot: 1, startMs: 0 } }), opts: patchOpts, expect: "blocked" },
    { name: "保声替镜 pictureSource [0,1000) 显式点窗外抛错", clips: [wrongClip, rightClip], mid: vSeg(1000, 1000, { pictureSource: { inputSlot: 1, startMs: 0 } }), opts: { ...patchOpts, shotSelections: [{ segmentIndex: 1, receiptId: pointReceipt.receiptId, checkedTimesMs: [1000] }] }, expect: "throw" },
    { name: "保声替镜宿主已看但 pictureSource 指向未看素材拦截", clips: [rightClip, wrongClip], mid: vSeg(1000, 500, { pictureSource: { inputSlot: 1, startMs: 1000 } }), opts: patchOpts, expect: "blocked" },
    { name: "换声替镜 [1000,1500) 命中且外围不算已核", clips: [wrongClip, rightClip], mid: vSeg(1000, 500, { inputSlot: 1 }), opts: { ...patchOpts, shotSelections: [{ segmentIndex: 1, receiptId: pointReceipt.receiptId, checkedTimesMs: [1000] }] }, expect: "verified" },
    { name: "换声替镜未检窗自动拦截且不误拦外围", clips: [wrongClip, rightClip], mid: vSeg(unseenStart, 100, { inputSlot: 1 }), opts: patchOpts, expect: "blocked" },
    { name: "换声替镜 [0,1000) 显式点窗外抛错", clips: [wrongClip, rightClip], mid: vSeg(0, 1000, { inputSlot: 1 }), opts: { ...patchOpts, shotSelections: [{ segmentIndex: 1, receiptId: pointReceipt.receiptId, checkedTimesMs: [1000] }] }, expect: "throw" },
  ];
  for (const c of patchCases) {
    const segs: MixedConcatSegments = [outer, c.mid, outer];
    const inputs: AuditInput["inputs"] = [c.clips[0].ref, c.clips[1].ref];
    if (c.expect === "throw") {
      assert.throws(() => audit(segs, c.opts, inputs), isInvalidInput, c.name);
      continue;
    }
    const res = audit(segs, c.opts, inputs);
    assert.equal(res.status, c.expect, c.name);
    if (c.expect === "verified") {
      assert.deepEqual(res.verifiedSegmentIndices, [1], c.name);
      assert.deepEqual(res.unverifiedSegmentIndices, [], c.name);
      assert.equal(res.blockingIssues.length, 0, c.name);
    } else {
      assert.deepEqual(res.verifiedSegmentIndices, [], c.name);
      assert.deepEqual(res.unverifiedSegmentIndices, [1], c.name);
      assert.ok(res.blockingIssues.length > 0 && res.blockingIssues.every(i => i.segmentIndex === 1), c.name);
    }
  }

  for (const c of [
    { name: "parent 返修保声替镜未看新画面拦截", clips: [wrongClip, rightClip] as [typeof rightClip, typeof rightClip], mid: vSeg(1000, 1000, { pictureSource: { inputSlot: 1, startMs: 0 } }), shouldThrow: true },
    { name: "parent 返修保声替镜指向未看素材拦截", clips: [rightClip, wrongClip] as [typeof rightClip, typeof rightClip], mid: vSeg(1000, 500, { pictureSource: { inputSlot: 1, startMs: 1000 } }), shouldThrow: true },
    { name: "parent 返修换声替镜未看新画面拦截", clips: [wrongClip, rightClip] as [typeof rightClip, typeof rightClip], mid: vSeg(unseenStart, 100, { inputSlot: 1 }), shouldThrow: true },
    { name: "parent 返修保声替镜已看新画面放行", clips: [wrongClip, rightClip] as [typeof rightClip, typeof rightClip], mid: vSeg(0, 500, { pictureSource: { inputSlot: 1, startMs: 1000 } }), shouldThrow: false },
    { name: "parent 返修换声替镜已看新画面放行", clips: [wrongClip, rightClip] as [typeof rightClip, typeof rightClip], mid: vSeg(1000, 500, { inputSlot: 1 }), shouldThrow: false },
  ]) {
    const run = () => verifyShotSelectionBeforeRender(
      db,
      blobs,
      turnAuth.ctx,
      makePatchProject(c.clips[0], c.clips[1], [outer, c.mid, outer]),
      { userText: authUserText, parent: "rev-parent-cut", patchOnlyReplacedSegments: true, patchReplacedSegmentIndices: new Set([1]) },
    );
    if (c.shouldThrow) assert.throws(run, isInvalidInput, c.name);
    else assert.doesNotThrow(run, c.name);
  }

  // plannedSegments 提示按区间定向采样、不同起点不串缓存，且不突破单点时刻限制。
  const plannedEarly = await tools.inspectShotCandidates(turnAuth.ctx, {
    workId: workA.id,
    candidates: [rightClip.ref],
    maxFramesPerCandidate: 1,
    includeDialogue: false,
    plannedSegments: [{ blobId: rightClip.blobId, startMs: 0, durationMs: 600 }],
  });
  const plannedEarlyTimes = plannedEarly.result.candidates[0]!.sampledFrames.map(f => f.timeMs);
  assert.equal(plannedEarlyTimes.length, 1, "plannedSegments [0,600) 应仅返回单帧");
  assert.equal(
    plannedEarlyTimes[0]! >= 0 && plannedEarlyTimes[0]! < 600,
    true,
    `plannedSegments [0,600) 单帧应落在 [0,600)，实际 ${plannedEarlyTimes[0]}`,
  );

  const plannedLate = await tools.inspectShotCandidates(turnAuth.ctx, {
    workId: workA.id,
    candidates: [rightClip.ref],
    maxFramesPerCandidate: 1,
    includeDialogue: false,
    plannedSegments: [{ blobId: rightClip.blobId, startMs: 2100, durationMs: 600 }],
  });
  const plannedLateTimes = plannedLate.result.candidates[0]!.sampledFrames.map(f => f.timeMs);
  assert.equal(plannedLateTimes.length, 1, "plannedSegments [2100,2700) 应仅返回单帧");
  assert.equal(
    plannedLateTimes[0]! >= 2100 && plannedLateTimes[0]! < 2700,
    true,
    `plannedSegments [2100,2700) 唯一帧应落在 [2100,2700) 且不串缓存，实际 ${plannedLateTimes[0]}`,
  );

  const mixedMainAndCandidatePrompt =
    '看主片 0 到 1 秒的画面问题，同时看看其他备选素材的画面确认人物，找合适的片段换上去。';
  const candidateSwapImplicitAudit = await audit([vSeg(2000, 500)], {
    userText: mixedMainAndCandidatePrompt,
    boundTargetArtifactId: wrongClip.artifactId,
  });
  if (candidateSwapImplicitAudit.status !== 'verified') {
    throw new Error(
      `expected candidate swap implicit audit to be verified, got ${candidateSwapImplicitAudit.status}`,
    );
  }
  const candidateSwapExplicitAudit = await audit([vSeg(2000, 500)], {
    userText: mixedMainAndCandidatePrompt,
    boundTargetArtifactId: wrongClip.artifactId,
    shotSelections: [
      {
        segmentIndex: 0,
        receiptId: point2Receipt.receiptId,
        checkedTimesMs: [2000],
      },
    ],
  });
  if (candidateSwapExplicitAudit.status !== 'verified') {
    throw new Error(
      `expected candidate swap explicit audit to be verified, got ${candidateSwapExplicitAudit.status}`,
    );
  }

  const mainTargetImplicitAudit = await audit([vSeg(2000, 500)], {
    userText: mixedMainAndCandidatePrompt,
    boundTargetArtifactId: rightClip.artifactId,
  });
  if (mainTargetImplicitAudit.status === 'verified') {
    throw new Error(
      'expected main target 2000ms single-point implicit audit not to be verified',
    );
  }
  assert.throws(
    () =>
      audit([vSeg(2000, 500)], {
        userText: mixedMainAndCandidatePrompt,
        boundTargetArtifactId: rightClip.artifactId,
        shotSelections: [
          {
            segmentIndex: 0,
            receiptId: point2Receipt.receiptId,
            checkedTimesMs: [2000],
          },
        ],
      }),
    isInvalidInput,
  );

  const twoWindowInspection = await tools.inspectShotCandidates(turnAuth.ctx, {
    workId: workA.id,
    candidates: [rightClip.ref],
    includeDialogue: false,
    maxFramesPerCandidate: 2,
    plannedSegments: [
      { blobId: rightClip.blobId, startMs: 0, durationMs: 600 },
      { blobId: rightClip.blobId, startMs: 2100, durationMs: 600 },
    ],
  });
  const twoWindowFrames = twoWindowInspection.result.candidates[0]!.sampledFrames;
  const hasFirstWindowFrame = twoWindowFrames.some(
    (frame) => frame.timeMs >= 0 && frame.timeMs < 600,
  );
  const hasSecondWindowFrame = twoWindowFrames.some(
    (frame) => frame.timeMs >= 2100 && frame.timeMs < 2700,
  );
  if (!hasFirstWindowFrame || !hasSecondWindowFrame) {
    throw new Error(
      `expected sampledFrames to cover [0, 600) and [2100, 2700), got ${JSON.stringify(
        twoWindowFrames.map((frame) => frame.timeMs),
      )}`,
    );
  }

  const plannedPointOnly = await tools.inspectShotCandidates(pointOnlyTurn.ctx, {
    workId: workA.id,
    candidates: [rightClip.ref],
    maxFramesPerCandidate: 1,
    includeDialogue: false,
    plannedSegments: [{ blobId: rightClip.blobId, startMs: 2100, durationMs: 600 }],
  });
  assert.deepEqual(
    plannedPointOnly.result.candidates[0]!.sampledFrames.map(f => f.timeMs),
    [1000],
    "单点限制下带 plannedSegments 提示仍必须仅抽取 1000ms 单帧",
  );

  // 多候选且存在单点限制、无明确备选授权时，拒绝自动采样其他候选（零候选帧外发）。
  const pointMulti = await tools.inspectShotCandidates(pointOnlyTurn.ctx, {
    workId: workA.id,
    candidates: [wrongClip.ref, rightClip.ref],
  });
  assert.ok(pointMulti.result.candidates.every(c => c.visualSent === false && c.sampledFrames.length === 0), "单点限制下无歧义目标不明时不得向多候选自动抽帧");
  assert.ok(pointMulti.result.unverifiableGaps.some(g => /visual_scope_restricted/.test(g)));

  // 超出时长的单点“只看第 10 秒”必须 fail-closed 拒绝，绝不退回抽其它帧。
  const pointOutOfRangeTurn = createRunningTurn(db, owner, convId, "请只看第 10 秒的画面", now());
  await assert.rejects(
    () => tools.inspectShotCandidates(pointOutOfRangeTurn.ctx, {
      workId: workA.id,
      candidates: [rightClip.ref],
    }),
    (err: { code?: string; message?: string }) => err.code === "INVALID_INPUT" && /10000ms/.test(err.message ?? ""),
    "“只看第 10 秒”超出 3 秒视频时长必须拒绝而非改抽其它帧",
  );

  // library_import 素材未获本轮备选看画/对白授权时，即使普通回合说了看画面/核对台词也绝不扩权泄露帧或转写。
  const libImportedClip = seedMediaArtifact(
    runtime,
    owner,
    convId,
    workA.id,
    "历史复用口播.mp4",
    rightPersonBytes,
    "video/mp4",
    3000,
    now(),
    {
      originKind: "library_import",
      dubText: "欢迎来到全新极简咖啡馆，今天体验埃塞俄比亚手冲咖啡。",
      dubBoundaries: makeWords(["欢迎", "来到", "全新", "极简", "咖啡馆"]),
    },
  );
  const libCheck = await tools.inspectShotCandidates(turnAuth.ctx, {
    workId: workA.id,
    candidates: [libImportedClip.ref],
  });
  assert.equal(libCheck.result.candidates[0]!.visualSent, false, "未获备选看画授权的 library_import 不得外发关键帧");
  assert.equal(libCheck.result.candidates[0]!.transcriptExposed, false, "未获备选对白授权的 library_import 不得外发转写");
  assert.equal(libCheck.result.candidates[0]!.dialogueEvidence.segments, undefined);

  // H) 缺镜原提案门引导 & 禁追加付费诚实披露。
  const onlyStale = await tools.inspectShotCandidates(turnAuth.ctx, {
    workId: workA.id,
    candidates: [oldScriptClip.ref],
  });
  assert.equal(onlyStale.result.replenishmentGuidance.action, "propose_missing_shot");
  assert.equal(onlyStale.result.replenishmentGuidance.recommendedTool, "prepare_production");

  const noPaidTurn = createRunningTurn(db, owner, convId, "请看画面核对台词选镜，不要追加付费、不要重新生成素材", now());
  const onlyStaleNoPaid = await tools.inspectShotCandidates(noPaidTurn.ctx, {
    workId: workA.id,
    candidates: [oldScriptClip.ref],
  });
  assert.equal(onlyStaleNoPaid.result.replenishmentGuidance.paidReplenishmentAllowed, false);
  assert.equal(onlyStaleNoPaid.result.replenishmentGuidance.action, "disclose_gap_only");

  // I) 禁外发/仅本地：零图像外发、零转写泄露、诚实披露 unverifiableGaps，且普通本地拼剪正常放行。
  const localOnlyTurn = createRunningTurn(db, owner, convId, "不要外发，仅本地处理，把素材直接混剪成片", now());
  const localInspect = await tools.inspectShotCandidates(localOnlyTurn.ctx, {
    workId: workA.id,
    candidates: [rightClip.ref],
  });
  assert.equal(localInspect.result.visualAuthorized, false);
  assert.equal(localInspect.result.transcriptAuthorized, false);
  assert.equal(localInspect.blocks.filter(b => b.type === "image").length, 0, "禁外发时零图像外发");
  assert.ok(localInspect.result.unverifiableGaps.some(g => /visual_outbound_restricted/.test(g)));
  const localRender = await tools.renderProject(localOnlyTurn.ctx, makeRenderReq(rightClip));
  await waitForRunSucceeded(runtime, localRender.run.id);

  // J) 无关普通任务（无参考图/无脚本/未要求看帧）：直接正常拼剪放行。
  const plainTurn = createRunningTurn(db, owner, convId, "把这条无关作品素材剪成2秒草稿", now());
  const plainRender = await tools.renderProject(plainTurn.ctx, {
    workId: workB.id,
    title: "普通拼剪",
    scope: "普通拼接",
    purpose: "draft",
    inputSources: [workBClip.sourceRef],
    reviewInputs: [],
    operations: [{
      operationId: "plain-op",
      outputSlot: "final",
      inputs: [workBClip.ref],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 640,
        height: 360,
        fps: 24,
        segmentIds: ["p1"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 1800, originalGain: 1 }],
      },
      target: finalVideoTarget("普通拼剪"),
    }],
  });
  await waitForRunSucceeded(runtime, plainRender.run.id);
});

test("3. 真实 Pi 工具链（初剪多轮省 token 裁剪 + 授权续剪 + 未授权续剪零泄图 + Gemini Schema 净化）", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-pick-pi-e2e-"));
  let runtime: AgentRuntime | null = null;
  t.after(async () => {
    if (runtime) await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const now = "2026-12-20T11:00:00.000Z";
  const owner = "local-owner";
  const catalog = { [MIXED_CATALOG_KEY]: mixedRenderCatalogEntry() };
  runtime = await createAgentRuntime({
    dataDir: path.join(dir, "data"),
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_MODEL] } },
    models: [FAUX_ENTRY],
    defaultModelId: FAUX_MODEL,
    clock: () => now,
    media: {
      autoStart: true,
      factory: (db, blobs) => ({
        port: new LocalRenderPort(db, blobs, () => now, { workRoot: path.join(dir, "worker") }),
        catalog: () => catalog,
        models: () => [],
      }),
    },
  });

  const convId = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "Pi真实选镜链" }).conversation.id;
  const work = createWork(runtime.database, now, { ownerId: owner, conversationId: convId }, "Pi选镜作品");
  const refPng = await makePng(path.join(dir, "ref.png"), "0x1d4ed8");
  const wrongVid = await makeSolidVideo(path.join(dir, "wrong.mp4"), { color: "0xdc2626", durationSec: 2.5 });
  const rightVid = await makeSolidVideo(path.join(dir, "right.mp4"), { color: "0x1d4ed8", durationSec: 2.5 });

  const refArt = seedMediaArtifact(runtime, owner, convId, work.id, "主角参考图", refPng, "image/png", null, now);
  const wrongArt = seedMediaArtifact(runtime, owner, convId, work.id, "主角最佳镜头_final.mp4", wrongVid, "video/mp4", 2500, now);
  const rightArt = seedMediaArtifact(runtime, owner, convId, work.id, "clip_02.mp4", rightVid, "video/mp4", 2500, now);

  let inspectedReceiptId = "";
  let inspectedTimeMs = 0;
  let renderedRunId = "";
  let turn1ImagesReceived = 0;
  const stepLog: string[] = [];

  runtime.host.faux!.setResponses([
    () => {
      stepLog.push("step1");
      return fauxAssistantMessage([fauxToolCall("inspect_shot_candidates", asJsonArgs({
        workId: work.id,
        candidates: [wrongArt.ref, rightArt.ref],
      }))]);
    },
    ctx => {
      stepLog.push("step2");
      const toolMsg = [...ctx.messages].reverse().find(
        (m): m is Extract<(typeof ctx.messages)[number], { role: "toolResult" }> =>
          m.role === "toolResult" && m.toolName === "inspect_shot_candidates",
      );
      const parts = (toolMsg?.content ?? []) as Array<{ type: string; text?: string }>;
      stepLog.push(`step2-tool:${toolMsg?.isError}:${parts.find(p => p.type === "text")?.text?.slice(0, 160)}`);
      if (!toolMsg || toolMsg.isError) return fauxAssistantMessage("tool error");
      turn1ImagesReceived = parts.filter(p => p.type === "image").length;
      const parsed = JSON.parse(parts.find(p => p.type === "text")!.text!) as {
        candidates: Array<{ ref: InputRef; receiptId: string; sampledFrames: Array<{ timeMs: number }> }>;
      };
      const cWrong = parsed.candidates[0]!;
      const cRight = parsed.candidates[1]!;
      inspectedReceiptId = cRight.receiptId;
      inspectedTimeMs = cRight.sampledFrames[0]!.timeMs;
      return fauxAssistantMessage([fauxToolCall("update_work_memory", asJsonArgs({
        workId: work.id,
        shotDecisions: [
          {
            shotLabel: "主镜",
            receiptId: cWrong.receiptId,
            artifactId: wrongArt.artifactId,
            revisionId: wrongArt.revisionId,
            digest: wrongArt.digest,
            checkedTimesMs: [cWrong.sampledFrames[0]!.timeMs],
            verdict: "rejected",
            issues: ["wrong_person"],
            rationale: "关键帧人物与参考图不一致",
          },
          {
            shotLabel: "主镜",
            receiptId: cRight.receiptId,
            artifactId: rightArt.artifactId,
            revisionId: rightArt.revisionId,
            digest: rightArt.digest,
            checkedTimesMs: [cRight.sampledFrames[0]!.timeMs],
            verdict: "selected",
            rationale: "实测低清帧与参考图一致，同人替换",
            replacedFromRevisionId: wrongArt.revisionId,
          },
        ],
      }))]);
    },
    ctx => {
      const memRes = [...ctx.messages].reverse().find(
        (m): m is Extract<(typeof ctx.messages)[number], { role: "toolResult" }> =>
          m.role === "toolResult" && m.toolName === "update_work_memory",
      );
      stepLog.push(`step3-mem:${memRes?.isError}:${((memRes?.content as Array<{ text?: string }>) ?? [])[0]?.text?.slice(0, 160)}`);
      return fauxAssistantMessage([fauxToolCall("plan_mixed_cut", asJsonArgs({
        workId: work.id,
        inputs: [rightArt.ref],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2200, originalGain: 1 }],
        shotSelections: [{
          segmentIndex: 0,
          receiptId: inspectedReceiptId,
          checkedTimesMs: [inspectedTimeMs],
          verifiedChecks: ["character", "wardrobe"],
        }],
      }))]);
    },
    ctx => {
      const planRes = [...ctx.messages].reverse().find(
        (m): m is Extract<(typeof ctx.messages)[number], { role: "toolResult" }> =>
          m.role === "toolResult" && m.toolName === "plan_mixed_cut",
      );
      stepLog.push(`step4-plan:${planRes?.isError}:${((planRes?.content as Array<{ text?: string }>) ?? [])[0]?.text?.slice(0, 160)}`);
      return fauxAssistantMessage([fauxToolCall("render_project", asJsonArgs({
        workId: work.id,
        title: "Pi选镜首剪成片",
        scope: "同人替换成片",
        purpose: "draft",
        inputSources: [rightArt.sourceRef],
        reviewInputs: [],
        operations: [{
          operationId: "pi-render-1",
          outputSlot: "final",
          inputs: [rightArt.ref],
          parameters: {
            assembly: "mixed_concat",
            format: "mp4",
            width: 640,
            height: 360,
            fps: 24,
            segmentIds: ["s1"],
            segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2200, originalGain: 1 }],
          },
          target: finalVideoTarget("Pi选镜首剪成片"),
        }],
      }))]);
    },
    ctx => {
      const renderRes = [...ctx.messages].reverse().find(
        (m): m is Extract<(typeof ctx.messages)[number], { role: "toolResult" }> =>
          m.role === "toolResult" && m.toolName === "render_project",
      );
      const text = (renderRes?.content as Array<{ type: string; text?: string }> | undefined)?.[0]?.text ?? "";
      stepLog.push(`step5-render:${renderRes?.isError}:${text.slice(0, 160)}`);
      const match = /"runId":"([^"]+)"/.exec(text);
      if (match) renderedRunId = match[1]!;
      return fauxAssistantMessage("已完成实测选镜并提交本地渲染。");
    },
  ]);

  await runtime.service.sendMessage(owner, convId, {
    commandId: newAgentId("cmd"),
    text: "请看画面对照参考图选对主角镜头并混剪成片，不要选错人。",
    target: null,
    skillId: null,
    proposalRef: null,
    mode: "new",
    steerRequestId: null,
  });
  await waitForTurnDone(runtime, owner, convId);
  const notices = runtime.database.prepare(
    "SELECT role, state, text FROM messages WHERE owner_id=? AND conversation_id=? ORDER BY created_seq ASC",
  ).all(owner, convId);
  assert.ok(turn1ImagesReceived >= 2, `首轮应向 Pi 传入参考图与候选低清关键帧，steps=${JSON.stringify(stepLog)} messages=${JSON.stringify(notices)}`);
  assert.ok(renderedRunId, "Pi 应成功提交真实 render_project");
  await waitForRunSucceeded(runtime, renderedRunId);

  // 2) 次轮验证 pi-runtime.ts 跨轮省 token 裁剪。
  let turn2PriorInspectImages = -1;
  let turn2PriorInspectText = "";
  runtime.host.faux!.setResponses([
    ctx => {
      const prior = ctx.messages.find(m => m.role === "toolResult" && m.toolName === "inspect_shot_candidates");
      const parts = (prior?.content ?? []) as Array<{ type: string; text?: string }>;
      turn2PriorInspectImages = parts.filter(p => p.type === "image").length;
      turn2PriorInspectText = parts.filter(p => p.type === "text").map(p => p.text ?? "").join("\n");
      return fauxAssistantMessage("次轮已复用上轮收据。");
    },
  ]);
  await runtime.service.sendMessage(owner, convId, {
    commandId: newAgentId("cmd"),
    text: "总结一下刚才选的镜头",
    target: null,
    skillId: null,
    proposalRef: null,
    mode: "new",
    steerRequestId: null,
  });
  await waitForTurnDone(runtime, owner, convId);
  assert.equal(turn2PriorInspectImages, 0, "次轮绝不能重复发送上轮选镜关键帧图片");
  assert.match(turn2PriorInspectText, /上轮已完成导演选镜实测与低清关键帧比对/, "应保留精简收据摘要复用上下文");

  // 3) 授权续剪（activeContinuation，保留原 6 工具白名单经 read_artifact 获取收据）。
  const contTools = new BusinessTools(runtime.database, () => now, () => catalog, undefined, runtime.production!.blobs, undefined, runtime.production);
  const newGenVid = await makeSolidVideo(path.join(dir, "cont-gen.mp4"), { color: "0x2563eb", durationSec: 2.5, freqHz: 520 });
  const newGenArt = seedMediaArtifact(runtime, owner, convId, work.id, "续剪新产出.mp4", newGenVid, "video/mp4", 2500, now);

  const seedCont = (sourceText: string, allowedRevs: string[]) => {
    const srcTurn = createRunningTurn(runtime!.database, owner, convId, sourceText, now);
    runtime!.database.prepare("UPDATE requests SET state='completed' WHERE id=?").run(srcTurn.requestId);
    const propId = newAgentId("prop");
    const snapId = newAgentId("snap");
    const trigRunId = newAgentId("run");
    runtime!.database.prepare(
      `INSERT INTO proposals(id, conversation_id, owner_id, digest, spec_json, state, price_disclosure, expires_at, accepted_run_id, revision, created_seq, created_at, updated_at)
       VALUES(?,?,?,?,?,'accepted','0','2026-12-21T00:00:00.000Z',?,1,?,?,?)`,
    ).run(propId, convId, owner, newAgentId("dig"), "{}", trigRunId, nextSeq(runtime!.database, "proposals", convId), now, now);
    runtime!.database.prepare("INSERT INTO production_snapshots(id, spec_json, digest, created_at) VALUES(?,?,?,?)")
      .run(snapId, "{}", newAgentId("dig"), now);
    const runSeq = (runtime!.database.prepare("SELECT COALESCE(MAX(created_seq), 0) + 1 AS s FROM production_runs WHERE conversation_id=?").get(convId) as { s: number }).s;
    runtime!.database.prepare(
      `INSERT INTO production_runs(id, owner_id, conversation_id, work_id, snapshot_id, proposal_id, title, state, revision, created_seq, created_at, updated_at)
       VALUES(?,?,?,?,?,?,?,'succeeded',1,?,?,?)`,
    ).run(trigRunId, owner, convId, work.id, snapId, propId, "触发运行", runSeq, now, now);
    const wakeReqId = newAgentId("req");
    insertQueuedRequest(runtime!.database, now, {
      id: wakeReqId,
      ownerId: owner,
      conversationId: convId,
      commandId: newAgentId("cmd"),
      messageId: srcTurn.messageId,
      text: "生产已完成，请按原目标完成免费本地混剪交付。",
      target: null,
      skillId: null,
      modelId: null,
      queueSeq: nextQueueSeq(runtime!.database, convId),
    });
    runtime!.database.prepare("UPDATE requests SET state='running', execution_epoch=1 WHERE id=?").run(wakeReqId);
    const msgSeq = (runtime!.database.prepare("SELECT created_seq FROM messages WHERE id=?").get(srcTurn.messageId) as { created_seq: number }).created_seq;
    const contId = newAgentId("cont");
    runtime!.database.prepare(
      `INSERT INTO director_continuations(
         id, owner_id, conversation_id, work_id, source_request_id, source_message_id, source_message_seq,
         proposal_id, run_id, continuation_request_id, state, attempt_count, max_attempts, delegation_json, created_at, updated_at
       ) VALUES(?,?,?,?,?,?,?,?,?,?,'running',1,1,?,?,?)`,
    ).run(
      contId, owner, convId, work.id, srcTurn.requestId, srcTurn.messageId, msgSeq,
      propId, trigRunId, wakeReqId,
      JSON.stringify({ mode: "full_film_after_approval", sourceText, workId: work.id, allowedRevisionIds: allowedRevs, allowedBlobIds: [], allowedMusicCandidateIds: [] }),
      now, now,
    );
    return {
      actorId: owner,
      conversationId: convId,
      requestId: wakeReqId,
      executionEpoch: 1,
      target: null,
      actionSourceMessageId: srcTurn.messageId,
      toolCallId: newAgentId("tc"),
    } as unknown as RequestContext;
  };

  const makeContRender = (): ToolRenderProject => ({
    workId: work.id,
    title: "续剪成片",
    scope: "续剪混剪",
    purpose: "draft" as const,
    inputSources: [newGenArt.sourceRef],
    reviewInputs: [],
    operations: [{
      operationId: `cont-op-${newAgentId("o")}`,
      outputSlot: "final",
      inputs: [newGenArt.ref],
      parameters: {
        assembly: "mixed_concat" as const,
        format: "mp4" as const,
        width: 640,
        height: 360,
        fps: 24 as const,
        segmentIds: ["cs1"],
        segments: [{ kind: "video" as const, inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 }],
      },
      target: finalVideoTarget("续剪成片"),
    }],
  });

  // 3a) 视觉授权续剪：未 read_artifact 先 render 拦截；read_artifact 获低清关键帧与收据后放行。
  const authContCtx = seedCont(
    "全权委托补拍完成后，请看画面核对参考图人物一致再自动混剪成完整成片交付。",
    [refArt.revisionId, newGenArt.revisionId],
  );
  await assert.rejects(
    () => contTools.renderProject(authContCtx, makeContRender()),
    (err: { code?: string; message?: string }) => err.code === "INVALID_INPUT" && /read_artifact/.test(err.message ?? ""),
    "授权续剪在看帧授权且有参考图时未先 read_artifact 不得盲剪",
  );
  const contRev = await contTools.readArtifact(authContCtx, { artifactId: newGenArt.artifactId, revisionId: newGenArt.revisionId });
  const contMedia = await contTools.presentContinuationArtifactMedia(authContCtx, contRev, undefined);
  assert.ok(contMedia && contMedia.blocks.some(b => b.type === "image"), "授权续剪 read_artifact 应返回低清关键帧与收据");
  const contOk = await contTools.renderProject(authContCtx, makeContRender());
  await waitForRunSucceeded(runtime, contOk.run.id);

  // 3b) 未授权看帧续剪：read_artifact 零泄图，正常续剪 render 放行。
  const unauthContCtx = seedCont(
    "全权委托生成后直接混剪成完整成片交付，不要外发画面。",
    [refArt.revisionId, newGenArt.revisionId],
  );
  const unauthRev = await contTools.readArtifact(unauthContCtx, { artifactId: newGenArt.artifactId, revisionId: newGenArt.revisionId });
  const unauthMedia = await contTools.presentContinuationArtifactMedia(unauthContCtx, unauthRev, undefined);
  assert.equal(unauthMedia, null, "未授权看帧的续剪绝不返回任何图片像素");
  const unauthOk = await contTools.renderProject(unauthContCtx, makeContRender());
  await waitForRunSucceeded(runtime, unauthOk.run.id);

  // 3c) 续剪“只看第 1 秒”严格限制：省略 frameTimesMs 拒自动抽帧、越界时刻 [500] 拒绝、仅允许精确 [1000]。
  const pointContCtx = seedCont(
    "全权委托补拍完成后，只看第 1 秒画面确认无误后自动混剪成完整成片交付。",
    [refArt.revisionId, newGenArt.revisionId],
  );
  await assert.rejects(
    () => contTools.readArtifact(pointContCtx, { artifactId: newGenArt.artifactId, revisionId: newGenArt.revisionId }),
    (err: { code?: string }) => err.code === "INVALID_INPUT",
    "续剪仅授权单点时刻时省略 frameTimesMs 必须拒绝自动抽帧",
  );
  await assert.rejects(
    () => contTools.readArtifact(pointContCtx, { artifactId: newGenArt.artifactId, revisionId: newGenArt.revisionId, frameTimesMs: [500] }),
    (err: { code?: string }) => err.code === "INVALID_INPUT",
    "续剪越界时刻 frameTimesMs=[500] 必须拒绝",
  );
  const pointContRev = await contTools.readArtifact(pointContCtx, { artifactId: newGenArt.artifactId, revisionId: newGenArt.revisionId, frameTimesMs: [1000] });
  const pointContMedia = await contTools.presentContinuationArtifactMedia(pointContCtx, pointContRev, [1000]);
  assert.ok(pointContMedia);
  assert.equal(pointContMedia.blocks.filter(b => b.type === "image").length, 1, "续剪“只看第 1 秒”只允许外发 1 张 1000ms 帧");

  // 4) Gemini Schema 净化与导演提示词/技能检查。
  const defs = buildAgentTools({ current: null }, contTools, { blobs: runtime.production!.blobs });
  const inspectTool = defs.find(d => d.name === "inspect_shot_candidates");
  const planTool = defs.find(d => d.name === "plan_mixed_cut");
  const memTool = defs.find(d => d.name === "update_work_memory");
  assert.ok(inspectTool && planTool && memTool);
  const forbidden = new Set(["$schema", "$id", "$defs", "$ref", "oneOf", "const", "allOf", "pattern", "minLength", "maxLength"]);
  const checkClean = (node: unknown, label: string): void => {
    if (Array.isArray(node)) { node.forEach((x, i) => checkClean(x, `${label}[${i}]`)); return; }
    if (!node || typeof node !== "object") return;
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      assert.equal(forbidden.has(k), false, `${label}.${k} 不应出现在 Gemini Schema`);
      if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {
        for (const [pn, ps] of Object.entries(v as Record<string, unknown>)) checkClean(ps, `${label}.properties.${pn}`);
      } else {
        checkClean(v, `${label}.${k}`);
      }
    }
  };
  for (const tool of [inspectTool, planTool, memTool]) {
    checkClean(sanitizeGeminiToolSchema(tool.parameters), tool.name);
  }
  assert.match(AGENT_SYSTEM_PROMPT, /inspect_shot_candidates/);
  const skillMd = await readFile(path.join(defaultSkillsRoot, "multi-source-director/SKILL.md"), "utf8");
  assert.match(skillMd, /inspect_shot_candidates/);
});

test("4. 多批选镜唯一权威新稿基线：不吃模型压缩稿、同轮提交与续办一致、旧版对照/多义/跨作品保原行为", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-shot-script-baseline-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const owner = "local-owner";
  const now = "2026-12-22T03:00:00.000Z";
  const convId = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "权威脚本基线验证" }).conversation.id;
  const workA = createWork(db, now, { ownerId: owner, conversationId: convId }, "手冲咖啡作品A");
  const workB = createWork(db, now, { ownerId: owner, conversationId: convId }, "无关作品B");
  const catalog = () => ({ [MIXED_CATALOG_KEY]: mixedRenderCatalogEntry() });
  const tools = new BusinessTools(db, () => now, catalog, undefined, blobs, undefined, runtime.production);

  const refPng = await makePng(path.join(dir, "ref.png"), "0x1d4ed8");
  const vidNew1 = await makeSolidVideo(path.join(dir, "new1.mp4"), { color: "0x1d4ed8", durationSec: 2.2, freqHz: 420 });
  const vidNew2 = await makeSolidVideo(path.join(dir, "new2.mp4"), { color: "0x2563eb", durationSec: 2.2, freqHz: 460 });
  const vidOld = await makeSolidVideo(path.join(dir, "old.mp4"), { color: "0x1e40af", durationSec: 2.2, freqHz: 340 });

  const refArt = seedMediaArtifact(runtime, owner, convId, workA.id, "参考图", refPng, "image/png", null, now);
  const clipNew1 = seedMediaArtifact(runtime, owner, convId, workA.id, "clip_1.mp4", vidNew1, "video/mp4", 2200, now, {
    dubText: "第一句介绍极简手冲，第二句品尝明亮果香。",
    dubBoundaries: makeWords(["第一句", "介绍", "极简手冲", "第二句", "品尝", "明亮果香"]),
  });
  const clipNew2 = seedMediaArtifact(runtime, owner, convId, workA.id, "clip_2.mp4", vidNew2, "video/mp4", 2200, now, {
    dubText: "第三句邀你进店体验。",
    dubBoundaries: makeWords(["第三句", "邀你", "进店体验"]),
  });
  const clipOld = seedMediaArtifact(runtime, owner, convId, workA.id, "clip_old.mp4", vidOld, "video/mp4", 2200, now, {
    dubText: "传统红砖展厅限时特价抢购。",
    dubBoundaries: makeWords(["传统红砖", "展厅", "限时特价", "抢购"]),
  });

  seedScriptRevisions(
    db,
    owner,
    convId,
    workA.id,
    "旧版最初的草稿内容，早已弃用不用。",
    "传统红砖展厅限时特价抢购，欢迎到场。",
    now,
  );

  // A) 线上同构复现：用户原文含“<指令>\n\n新稿\n第一句！第二句，第三句。”，Pi 分三批传入去标点版/关键词，均不得覆写权威新稿。
  const userTurnText = [
    "请看画面和参考图核对人物，并核对口播台词，别用旧台词，选对镜头混剪成片。",
    "",
    "新稿",
    "第一句介绍极简手冲！第二句品尝明亮果香，第三句邀你进店体验。",
  ].join("\n");
  const turn = createRunningTurn(db, owner, convId, userTurnText, now);
  db.prepare("UPDATE requests SET target_json = ? WHERE id = ?").run(JSON.stringify({ workId: workA.id }), turn.requestId);

  const b1 = await tools.inspectShotCandidates(turn.ctx, {
    workId: workA.id,
    candidates: [clipNew1.ref],
    scriptText: "第一句介绍极简手冲第二句品尝明亮果香第三句邀你进店体验",
  });
  const b2 = await tools.inspectShotCandidates(turn.ctx, {
    workId: workA.id,
    candidates: [clipNew2.ref],
    scriptText: "极简手冲 明亮果香",
  });
  const b3 = await tools.inspectShotCandidates(turn.ctx, {
    workId: workA.id,
    candidates: [clipOld.ref],
    scriptText: "进店体验",
  });

  assert.equal(b1.result.scriptBaseline.clauseCount, 3, "第 1 批不得被 Pi 去标点稿压成 1 句");
  assert.equal(b2.result.scriptBaseline.clauseCount, 3, "第 2 批不得被 Pi 关键词覆写");
  assert.equal(b3.result.scriptBaseline.clauseCount, 3, "第 3 批不得被 Pi 关键词覆写");
  assert.equal(b1.result.scriptBaseline.scriptDigest, b2.result.scriptBaseline.scriptDigest);
  assert.equal(b2.result.scriptBaseline.scriptDigest, b3.result.scriptBaseline.scriptDigest);
  assert.notEqual(b1.result.scriptBaseline.sourceKind, "approved_script", "不得把未确认内嵌稿捏造为已认可脚本");
  assert.equal(b1.result.candidates[0]!.dialogueEvidence.status, "verified_match");
  assert.equal(b3.result.candidates[0]!.dialogueEvidence.status, "stale_script_match", "旧 head_script 应自动归入被取代旧稿");

  // 同轮提交（update_work_memory / plan_mixed_cut / render_project）沿用同一权威基线，三批收据不过期。
  await tools.updateWorkMemory(turn.ctx, {
    workId: workA.id,
    shotDecisions: [
      {
        shotLabel: "镜1",
        receiptId: b1.result.candidates[0]!.receiptId,
        artifactId: clipNew1.artifactId,
        revisionId: clipNew1.revisionId,
        digest: clipNew1.digest,
        checkedTimesMs: [b1.result.candidates[0]!.sampledFrames[0]!.timeMs],
        verdict: "selected",
        rationale: "核对新稿第一二句一致",
      },
      {
        shotLabel: "镜2",
        receiptId: b2.result.candidates[0]!.receiptId,
        artifactId: clipNew2.artifactId,
        revisionId: clipNew2.revisionId,
        digest: clipNew2.digest,
        checkedTimesMs: [b2.result.candidates[0]!.sampledFrames[0]!.timeMs],
        verdict: "selected",
        rationale: "核对新稿第三句一致",
      },
    ],
  });
  const plan = await tools.planMixedCut(turn.ctx, {
    workId: workA.id,
    inputs: [clipNew1.ref, clipNew2.ref],
    segments: [
      { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1800, originalGain: 1 },
      { kind: "video", inputSlot: 1, startMs: 0, durationMs: 1800, originalGain: 1 },
    ],
    shotSelections: [
      { segmentIndex: 0, receiptId: b1.result.candidates[0]!.receiptId, checkedTimesMs: [b1.result.candidates[0]!.sampledFrames[0]!.timeMs] },
      { segmentIndex: 1, receiptId: b2.result.candidates[0]!.receiptId, checkedTimesMs: [b2.result.candidates[0]!.sampledFrames[0]!.timeMs] },
    ],
  });
  assert.equal(plan.shotSelectionAudit.status, "verified");
  const renderRes = await tools.renderProject(turn.ctx, {
    workId: workA.id,
    title: "新稿成片",
    scope: "按新稿混剪",
    purpose: "draft",
    inputSources: [clipNew1.sourceRef, clipNew2.sourceRef],
    reviewInputs: [],
    operations: [{
      operationId: `op-${newAgentId("o")}`,
      outputSlot: "final",
      inputs: [clipNew1.ref, clipNew2.ref],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 640,
        height: 360,
        fps: 24,
        segmentIds: ["s1", "s2"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1800, originalGain: 1 },
          { kind: "video", inputSlot: 1, startMs: 0, durationMs: 1800, originalGain: 1 },
        ] as MixedConcatSegments,
      },
      target: finalVideoTarget("新稿成片"),
    }],
  });
  await waitForRunSucceeded(runtime, renderRes.run.id);

  // 不捏造确认；跨作品隔离（绑定 workA 的回合不得串入 workB）。
  const confCount = (db.prepare("SELECT COUNT(*) AS c FROM work_review_confirmations WHERE work_id = ?").get(workA.id) as { c: number }).c;
  assert.equal(confCount, 0, "不得为内嵌新稿捏造确认记录");
  assert.equal(resolveWorkScriptBaseline(db, { ownerId: owner, conversationId: convId }, workB.id).currentText, null, "workA 回合内嵌新稿不得串到 workB");

  // 错归属/损坏/冲突反例：损坏 target_json、action 与初始消息冲突、artifactId/revisionId 错配均须 fail-closed 不引入正文。
  const workBClip = seedMediaArtifact(runtime, owner, convId, workB.id, "workb.mp4", vidOld, "video/mp4", 2200, now);
  db.prepare("UPDATE requests SET target_json = ? WHERE id = ?").run("{broken-json", turn.requestId);
  assert.equal(
    resolveWorkScriptBaseline(db, { ownerId: owner, conversationId: convId }, workA.id, undefined, { context: turn.ctx }).sourceKind,
    "head_script",
    "损坏 target_json 必须 fail-closed 不引入回合内嵌新稿",
  );
  // actionMsg 绑 workA、初始 req 绑 workB（冲突）：不得用 ?? 忽略冲突。
  const conflictSteerId = newAgentId("msg");
  insertMessage(db, now, {
    id: conflictSteerId, ownerId: owner, conversationId: convId, requestId: turn.requestId,
    role: "user", kind: "chat", state: "completed", text: "继续按上面新稿核对。",
    references: emptyReferences(), target: null, createdSeq: nextSeq(db, "messages", convId),
  });
  db.prepare("UPDATE messages SET target_json = ? WHERE id = ?").run(JSON.stringify({ workId: workA.id }), conflictSteerId);
  db.prepare("UPDATE requests SET target_json = ? WHERE id = ?").run(JSON.stringify({ workId: workB.id }), turn.requestId);
  const conflictCtx = { ...turn.ctx, actionSourceMessageId: conflictSteerId } as unknown as RequestContext;
  assert.equal(
    resolveWorkScriptBaseline(db, { ownerId: owner, conversationId: convId }, workA.id, undefined, { context: conflictCtx }).sourceKind,
    "head_script",
    "action 与初始消息作品归属冲突时不得引入内嵌新稿",
  );
  assert.equal(
    resolveWorkScriptBaseline(db, { ownerId: owner, conversationId: convId }, workB.id, undefined, { context: conflictCtx }).currentText,
    null,
    "冲突回合同样不得引入到另一作品",
  );
  // artifactId 属 workA 但 revisionId 错指 workB 修订（r.artifact_id 不匹配）-> fail-closed。
  db.prepare("UPDATE requests SET target_json = ? WHERE id = ?").run(
    JSON.stringify({ artifactId: clipNew1.artifactId, revisionId: workBClip.revisionId }),
    turn.requestId,
  );
  assert.equal(
    resolveWorkScriptBaseline(db, { ownerId: owner, conversationId: convId }, workA.id, undefined, { context: turn.ctx }).sourceKind,
    "head_script",
    "artifactId 与 revisionId 错配必须 fail-closed 不引入内嵌新稿",
  );
  // 恢复 target_json，并核对纯函数直调（供后续字幕共用）：无单独新稿/旧新冲突均返回 null。
  db.prepare("UPDATE requests SET target_json = ? WHERE id = ?").run(JSON.stringify({ workId: workA.id }), turn.requestId);
  assert.equal(extractAuthoritativeTurnInlineScript(["帮我选镜并核对台词。"]), null);
  assert.equal(extractAuthoritativeTurnInlineScript(["旧台词\n旧第一句够长！\n\n新稿\n新第一句够长！"]), null);
  assert.equal(
    extractAuthoritativeTurnInlineScript([userTurnText]),
    "第一句介绍极简手冲！第二句品尝明亮果香，第三句邀你进店体验。",
  );

  // B) 已有持久脚本在无内嵌新稿回合中同样不被 Pi 压缩稿覆写；且复用既有“口播稿”标题同样生效；不把解析字符串当授权。
  db.prepare("UPDATE requests SET state='completed' WHERE id=?").run(turn.requestId);
  const noInlineTurn = createRunningTurn(db, owner, convId, "请看画面选镜并核对台词。", now);
  const persistInspect = await tools.inspectShotCandidates(noInlineTurn.ctx, {
    workId: workA.id,
    candidates: [clipOld.ref],
    scriptText: "红砖特价",
  });
  assert.equal(persistInspect.result.scriptBaseline.sourceKind, "head_script", "无内嵌新稿时应守住作品既有脚本不被 Pi 压缩稿覆写");
  assert.equal(persistInspect.result.scriptBaseline.clauseCount, 2);

  db.prepare("UPDATE requests SET state='completed' WHERE id=?").run(noInlineTurn.requestId);
  const existingHeadingTurn = createRunningTurn(
    db, owner, convId,
    "请看画面选镜并核对台词。\n\n口播稿\n第一句介绍极简手冲！第二句品尝明亮果香，第三句邀你进店体验。",
    now,
  );
  const existingHeadingInspect = await tools.inspectShotCandidates(existingHeadingTurn.ctx, {
    workId: workA.id,
    candidates: [clipNew1.ref],
    scriptText: "极简手冲",
  });
  assert.equal(existingHeadingInspect.result.scriptBaseline.sourceKind, "turn_script", "应复用既有分离内嵌稿逻辑识别口播稿标题");
  assert.equal(existingHeadingInspect.result.scriptBaseline.clauseCount, 3);
  assert.equal(existingHeadingInspect.result.scriptBaseline.scriptDigest, b1.result.scriptBaseline.scriptDigest);

  db.prepare("UPDATE requests SET state='completed' WHERE id=?").run(existingHeadingTurn.requestId);
  const unauthNewScriptText = "帮我整理一下素材清单。\n\n新稿\n第一句介绍极简手冲！第二句品尝明亮果香，第三句邀你进店体验。";
  const unauthTurn = createRunningTurn(db, owner, convId, unauthNewScriptText, now);
  const unauthInspect = await tools.inspectShotCandidates(unauthTurn.ctx, {
    workId: workA.id,
    candidates: [clipNew1.ref],
  });
  assert.equal(unauthInspect.result.visualAuthorized, false, "解析新稿绝不得授予视觉外发权限");
  assert.equal(unauthInspect.result.transcriptAuthorized, false, "解析新稿绝不得授予转写外发权限");
  assert.equal(unauthInspect.result.scriptBaseline.clauseCount, 3);

  // C) 旧版对照与多义（双稿/旧稿+新稿）保留原行为（回退 head_script）。
  db.prepare("UPDATE requests SET state='completed' WHERE id=?").run(unauthTurn.requestId);
  const oldCompareText = "请按旧版对照检查。\n\n旧稿\n旧第一句够长！旧第二句够长。\n\n新稿\n新第一句够长！新第二句够长。";
  const oldCompareTurn = createRunningTurn(db, owner, convId, oldCompareText, now);
  const oldCompareRes = await tools.inspectShotCandidates(oldCompareTurn.ctx, { workId: workA.id, candidates: [clipOld.ref] });
  assert.equal(oldCompareRes.result.scriptBaseline.sourceKind, "head_script", "旧版对照/双稿应保留原行为，不擅选内嵌新稿");

  db.prepare("UPDATE requests SET state='completed' WHERE id=?").run(oldCompareTurn.requestId);
  const multiDraftText = "帮我看画面选镜。\n\n新稿\n第一版第一句够长！\n\n备选稿\n第二版第一句够长！";
  const multiDraftTurn = createRunningTurn(db, owner, convId, multiDraftText, now);
  const multiDraftRes = await tools.inspectShotCandidates(multiDraftTurn.ctx, { workId: workA.id, candidates: [clipOld.ref] });
  assert.equal(multiDraftRes.result.scriptBaseline.sourceKind, "head_script", "多义多稿应保留原行为");

  // D) 授权续办（activeContinuation）：源用户消息含新稿、唤醒请求为系统文案时，取帧收据与提交校验沿用同一权威基线。
  db.prepare("UPDATE requests SET state='completed' WHERE id=?").run(multiDraftTurn.requestId);
  const contSourceText = "全权委托生成后请看画面核对参考图再自动混剪成完整成片。\n\n新稿\n第一句介绍极简手冲！第二句品尝明亮果香，第三句邀你进店体验。";
  const srcTurn = createRunningTurn(db, owner, convId, contSourceText, now);
  db.prepare("UPDATE requests SET state='completed' WHERE id=?").run(srcTurn.requestId);
  const propId = newAgentId("prop");
  const snapId = newAgentId("snap");
  const trigRunId = newAgentId("run");
  db.prepare(
    `INSERT INTO proposals(id, conversation_id, owner_id, digest, spec_json, state, price_disclosure, expires_at, accepted_run_id, revision, created_seq, created_at, updated_at)
     VALUES(?,?,?,?,?,'accepted','0','2026-12-23T00:00:00.000Z',?,1,?,?,?)`,
  ).run(propId, convId, owner, newAgentId("dig"), "{}", trigRunId, nextSeq(db, "proposals", convId), now, now);
  db.prepare("INSERT INTO production_snapshots(id, spec_json, digest, created_at) VALUES(?,?,?,?)").run(snapId, "{}", newAgentId("dig"), now);
  const contRunSeq = (db.prepare("SELECT COALESCE(MAX(created_seq), 0) + 1 AS s FROM production_runs WHERE conversation_id=?").get(convId) as { s: number }).s;
  db.prepare(
    `INSERT INTO production_runs(id, owner_id, conversation_id, work_id, snapshot_id, proposal_id, title, state, revision, created_seq, created_at, updated_at)
     VALUES(?,?,?,?,?,?,?,'succeeded',1,?,?,?)`,
  ).run(trigRunId, owner, convId, workA.id, snapId, propId, "续办触发运行", contRunSeq, now, now);
  const wakeReqId = newAgentId("req");
  insertQueuedRequest(db, now, {
    id: wakeReqId, ownerId: owner, conversationId: convId, commandId: newAgentId("cmd"),
    messageId: srcTurn.messageId, text: "生产已完成，请按原目标完成免费本地混剪交付。",
    target: null, skillId: null, modelId: null, queueSeq: nextQueueSeq(db, convId),
  });
  db.prepare("UPDATE requests SET state='running', execution_epoch=1 WHERE id=?").run(wakeReqId);
  const srcMsgSeq = (db.prepare("SELECT created_seq FROM messages WHERE id=?").get(srcTurn.messageId) as { created_seq: number }).created_seq;
  db.prepare(
    `INSERT INTO director_continuations(
       id, owner_id, conversation_id, work_id, source_request_id, source_message_id, source_message_seq,
       proposal_id, run_id, continuation_request_id, state, attempt_count, max_attempts, delegation_json, created_at, updated_at
     ) VALUES(?,?,?,?,?,?,?,?,?,?,'running',1,1,?,?,?)`,
  ).run(
    newAgentId("cont"), owner, convId, workA.id, srcTurn.requestId, srcTurn.messageId, srcMsgSeq,
    propId, trigRunId, wakeReqId,
    JSON.stringify({ mode: "full_film_after_approval", sourceText: contSourceText, workId: workA.id, allowedRevisionIds: [refArt.revisionId, clipNew1.revisionId, clipOld.revisionId], allowedBlobIds: [], allowedMusicCandidateIds: [] }),
    now, now,
  );
  const contCtx = {
    actorId: owner, conversationId: convId, requestId: wakeReqId, executionEpoch: 1,
    target: null, actionSourceMessageId: srcTurn.messageId, toolCallId: newAgentId("tc"),
  } as unknown as RequestContext;

  const contRev = await tools.readArtifact(contCtx, { artifactId: clipNew1.artifactId, revisionId: clipNew1.revisionId });
  const contMedia = await tools.presentContinuationArtifactMedia(contCtx, contRev, undefined);
  assert.ok(contMedia, "授权续办应产出取帧收据");
  const contSampleMatch = /sampled=(\d+)/.exec((contMedia.blocks[0] as { type: "text"; text: string }).text);
  assert.ok(contSampleMatch, "授权续办应输出实际抽取时刻");
  // validateShotDecisions（即使仅持 db+scope+workId）也须经运行中续办记录沿用源消息新稿权威基线，与取帧收据 scriptDigest 一致。
  const contValidated = validateShotDecisions(db, blobs, now, { ownerId: owner, conversationId: convId }, workA.id, [{
    shotLabel: "续办主镜",
    receiptId: contMedia.receiptId,
    artifactId: clipNew1.artifactId,
    revisionId: clipNew1.revisionId,
    digest: clipNew1.digest,
    checkedTimesMs: [Number(contSampleMatch[1]!)],
    verdict: "selected",
    rationale: "授权续办沿用源消息新稿权威基线",
  }]);
  assert.equal(contValidated[0]!.scriptDigest, b1.result.scriptBaseline.scriptDigest, "续办提交校验必须沿用同一权威新稿 scriptDigest");

  // 续办渲染前门禁也沿用同一权威新稿：旧稿口播镜头必被拦，新稿镜头放行出片。
  const contOldRev = await tools.readArtifact(contCtx, { artifactId: clipOld.artifactId, revisionId: clipOld.revisionId });
  await tools.presentContinuationArtifactMedia(contCtx, contOldRev, undefined);
  await assert.rejects(
    () => tools.renderProject(contCtx, {
      workId: workA.id,
      title: "续办旧稿误混",
      scope: "验证续办拦截旧稿台词",
      purpose: "draft",
      inputSources: [clipOld.sourceRef],
      reviewInputs: [],
      operations: [{
        operationId: `cont-old-${newAgentId("o")}`,
        outputSlot: "final",
        inputs: [clipOld.ref],
        parameters: {
          assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24, segmentIds: ["cs-old"],
          segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 1800, originalGain: 1 }] as MixedConcatSegments,
        },
        target: finalVideoTarget("续办旧稿误混"),
      }],
    }),
    (err: { code?: string; message?: string }) => err.code === "INVALID_INPUT" && /旧稿|旧台词/.test(err.message ?? ""),
    "授权续办应以源消息新稿为权威基线拦截旧稿台词镜头",
  );

  const contRender = await tools.renderProject(contCtx, {
    workId: workA.id,
    title: "续办新稿成片",
    scope: "授权续办按新稿混剪",
    purpose: "draft",
    inputSources: [clipNew1.sourceRef],
    reviewInputs: [],
    operations: [{
      operationId: `cont-op-${newAgentId("o")}`,
      outputSlot: "final",
      inputs: [clipNew1.ref],
      parameters: {
        assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24, segmentIds: ["cs1"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 1800, originalGain: 1 }] as MixedConcatSegments,
      },
      target: finalVideoTarget("续办新稿成片"),
    }],
  });
  await waitForRunSucceeded(runtime, contRender.run.id);
});

test("5. cacheStats 分阶段耗时不污染模型 token + 失败/换供应商与无画路径零重扫 + 隐私授权边界", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-shot-cache-timings-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const owner = "local-owner";
  const now = "2026-12-22T03:10:00.000Z";
  const convId = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "选镜耗时与缓存复用" }).conversation.id;
  const work = createWork(db, now, { ownerId: owner, conversationId: convId }, "选镜耗时测试作品");

  const clipA = await makeSolidVideo(path.join(dir, "cache-a.mp4"), { color: "0x0ea5e9", durationSec: 2.4, freqHz: 410 });
  const clipB = await makeSolidVideo(path.join(dir, "cache-b.mp4"), { color: "0x10b981", durationSec: 2.4, freqHz: 510 });
  const artA = seedMediaArtifact(runtime, owner, convId, work.id, "a.mp4", clipA, "video/mp4", 2400, now);
  const artB = seedMediaArtifact(runtime, owner, convId, work.id, "b.mp4", clipB, "video/mp4", 2400, now);

  let asrCalls = 0;
  const mockTranscribe = async () => {
    asrCalls += 1;
    return {
      words: makeWords(["今天", "测试", "手冲", "咖啡"]),
      starts: [200],
      ends: [1800],
      uncertainMs: [],
    };
  };

  // A) 冷启动批：cacheStats 记录探测/信号/ASR/帧采样内部耗时，且 blocks[0] 模型载荷不附加任何耗时字段。
  const fullText = "请看画面选镜并核对口播台词。";
  const turn1 = createRunningTurn(db, owner, convId, fullText, now);
  const cold = await inspectShotCandidates(
    db, blobs, now, turn1.ctx,
    { workId: work.id, candidates: [artA.ref], includeDialogue: true, maxFramesPerCandidate: 2 },
    { userText: fullText, transcribe: mockTranscribe, sessionId: "sess-provider-a", liveContextVisualKeys: new Set() },
  );
  const coldStats = cold.result.cacheStats as Record<string, unknown>;
  for (const key of ["probeMs", "signalMs", "asrMs", "keyframeMs", "probeCacheHits"]) {
    assert.equal(typeof coldStats[key], "number", `result.cacheStats.${key} 应记录非敏感数值`);
    assert.ok((coldStats[key] as number) >= 0, `result.cacheStats.${key} 不得为负`);
  }
  assert.equal(asrCalls, 1);
  const modelPayload = JSON.parse((cold.blocks[0] as { type: "text"; text: string }).text) as { cacheStats: Record<string, unknown> };
  assert.deepEqual(
    Object.keys(modelPayload.cacheStats).sort(),
    ["asrCacheHits", "keyframeCacheHits", "signalCacheHits", "turnImageDeduped"],
    "发给模型的 blocks[0].cacheStats 不得附加额外耗时 token",
  );

  // B) 后续批次未需对白（includeDialogue: false）：asrMs 为 0，不触发 ASR。
  const noDlg = await inspectShotCandidates(
    db, blobs, now, turn1.ctx,
    { workId: work.id, candidates: [artB.ref], includeDialogue: false, maxFramesPerCandidate: 2 },
    { userText: fullText, transcribe: mockTranscribe, sessionId: "sess-provider-a", liveContextVisualKeys: new Set() },
  );
  assert.equal((noDlg.result.cacheStats as Record<string, unknown>).asrMs, 0);
  assert.equal(asrCalls, 1, "未需对白批次绝不得触发 ASR");

  // C) 同授权失败或允许换供应商（清空内存缓存模拟重启/切供应商，新 executionEpoch + 新 sessionId + 空 liveContextVisualKeys）：
  //    经磁盘持久层复用 0 次 probe / 0 次 ffmpeg / 0 次 ASR，仍正确向新供应商投喂缓存帧。
  clearShotSelectionMemoryCaches();
  const failoverCtx = { ...turn1.ctx, executionEpoch: 2, toolCallId: newAgentId("tc") } as unknown as RequestContext;
  const statsBeforeFailover = getMediaSchedulerStats();
  const failover = await inspectShotCandidates(
    db, blobs, now, failoverCtx,
    { workId: work.id, candidates: [artA.ref], includeDialogue: true, maxFramesPerCandidate: 2 },
    { userText: fullText, transcribe: mockTranscribe, sessionId: "sess-provider-b", liveContextVisualKeys: new Set() },
  );
  const statsAfterFailover = getMediaSchedulerStats();
  assert.equal(statsAfterFailover.probe.totalRun - statsBeforeFailover.probe.totalRun, 0, "换供应商/重试相同素材不得重跑 ffprobe");
  assert.equal(statsAfterFailover.ffmpeg.totalRun - statsBeforeFailover.ffmpeg.totalRun, 0, "换供应商/重试相同素材不得重跑 ffmpeg");
  assert.equal(asrCalls, 1, "换供应商/重试相同素材不得重跑 ASR");
  assert.equal((failover.result.cacheStats as Record<string, unknown>).probeCacheHits, 1);
  assert.equal(failover.result.cacheStats.signalCacheHits, 1);
  assert.equal(failover.result.cacheStats.keyframeCacheHits, 1);
  assert.equal(failover.result.cacheStats.asrCacheHits, 1);
  assert.ok(failover.blocks.some(b => b.type === "image"), "新供应商上下文未见过该帧时仍须发回缓存低清帧");

  // D) 非视觉路径（includeVisualFrames: false）二刷零重扫（probe=0, ffmpeg=0）且连续性不丢、零泄图。
  const noVisText = "请先做本地连续性排查。";
  const noVisTurn = createRunningTurn(db, owner, convId, noVisText, now);
  const noVis1 = await inspectShotCandidates(
    db, blobs, now, noVisTurn.ctx,
    { workId: work.id, candidates: [artA.ref, artB.ref], includeVisualFrames: false, includeDialogue: false },
    { userText: noVisText },
  );
  assert.equal(noVis1.blocks.filter(b => b.type === "image").length, 0);
  assert.notEqual(noVis1.result.continuityChecks[0]!.edgeVisualDelta, null);

  clearShotSelectionMemoryCaches();
  const statsBeforeNoVis2 = getMediaSchedulerStats();
  const noVis2 = await inspectShotCandidates(
    db, blobs, now, { ...noVisTurn.ctx, executionEpoch: 2 } as unknown as RequestContext,
    { workId: work.id, candidates: [artA.ref, artB.ref], includeVisualFrames: false, includeDialogue: false },
    { userText: noVisText },
  );
  const statsAfterNoVis2 = getMediaSchedulerStats();
  assert.equal(statsAfterNoVis2.probe.totalRun - statsBeforeNoVis2.probe.totalRun, 0, "非视觉路径二刷不得重跑 ffprobe");
  assert.equal(statsAfterNoVis2.ffmpeg.totalRun - statsBeforeNoVis2.ffmpeg.totalRun, 0, "非视觉路径二刷不得重跑 ffmpeg 扫描边缘帧");
  assert.equal(noVis2.blocks.filter(b => b.type === "image").length, 0);
  assert.deepEqual(noVis2.result.continuityChecks, noVis1.result.continuityChecks);

  // E) 私有外发边界保持：已缓存全片分析后，未授权回合零泄图零泄转写，限定区间回合严格按授权区间采样不复用全片帧。
  const restrictedTurn = createRunningTurn(db, owner, convId, "帮我整理素材清单，不要外发画面和转写。", now);
  const restrictedRes = await inspectShotCandidates(
    db, blobs, now, restrictedTurn.ctx,
    { workId: work.id, candidates: [artA.ref], includeDialogue: true },
    { userText: "帮我整理素材清单，不要外发画面和转写。", transcribe: mockTranscribe },
  );
  assert.equal(restrictedRes.result.candidates[0]!.visualSent, false);
  assert.equal(restrictedRes.result.candidates[0]!.transcriptExposed, false);
  assert.equal(restrictedRes.blocks.filter(b => b.type === "image").length, 0);

  const scopedText = "只看第0.5秒到1.5秒画面，核对镜头。";
  const scopedTurn = createRunningTurn(db, owner, convId, scopedText, now);
  const scopedRes = await inspectShotCandidates(
    db, blobs, now, scopedTurn.ctx,
    { workId: work.id, candidates: [artA.ref], includeDialogue: false, maxFramesPerCandidate: 2 },
    { userText: scopedText },
  );
  assert.ok(scopedRes.result.candidates[0]!.sampledFrames.length >= 1);
  assert.ok(
    scopedRes.result.candidates[0]!.sampledFrames.every(f => f.timeMs >= 500 && f.timeMs <= 1500),
    "授权收窄为区间后绝不得复用全片关键帧缓存泄露范围外帧",
  );
});
