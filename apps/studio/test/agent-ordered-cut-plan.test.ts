import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  fauxAssistantMessage,
  fauxToolCall,
  getCurrentTools,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { createAgentRuntime } from "../src/server/agent/assembly.js";
import {
  emptyReferences,
  insertMessage,
  nextSeq,
} from "../src/server/agent/conversation-store.js";
import type { AgentDatabase } from "../src/server/agent/db.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { probeVideoFile } from "../src/server/agent/media-probe.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL } from "../src/server/agent/offline.js";
import {
  assessOrderedCutConfirmation,
  assessOrderedCutPlanRoute,
  buildPersistedOrderedCutPlan,
  EXECUTE_ORDERED_CUT_PLAN_TOOL_NAME,
  extractSourceOrderClauses,
  formatOrderedCutDeliveryReply,
  formatOrderedCutPlanReply,
  isOrderedCutConfirmCandidateMessage,
  isOrderedCutPlanCandidateMessage,
  MAX_ORDERED_CUT_CLIPS,
  orderedCutSourceKey,
  parsePersistedOrderedCutPlan,
  resolveOrderedCutDomain,
  SAVE_ORDERED_CUT_PLAN_PARAMETERS,
  SAVE_ORDERED_CUT_PLAN_TOOL_NAME,
  type PersistedOrderedCutPlan,
  type ToolSaveOrderedCutPlan,
} from "../src/server/agent/ordered-cut-plan-domain.js";
import { BusinessTools } from "../src/server/agent/pi-tools.js";
import { snapshotFor, type RunRow } from "../src/server/agent/production-store.js";
import { newAgentId } from "../src/server/agent/util.js";
import type { MediaContent, MessageInput, RevisionRef } from "../src/shared/agent/generated/contracts.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { LOCAL_CATALOG } from "./helpers/native-render.js";

const runExec = promisify(execFile);
const OWNER = "owner-ocp";
const T0 = "2026-12-21T10:00:00.000Z";
const NEXT_DAY = "2026-12-22T12:00:00.000Z";

const LIVE_TURN1_PROMPT =
  "把刚上传的两段无声方块短片拼成 6 秒，冷色在前，暖色在后，各保留原速完整 3 秒，直接硬切。可以让当前模型看这两段的关键帧。先给我看剪辑方案，写清每段方块的颜色和运动方向，等我确认再剪。只用现有素材，最后交付无声 MP4，不加字幕、配乐或新素材。";

const LIVE_TURN2_PROMPT =
  "按这个方案继续剪，冷色在前，暖色在后。每段按原速完整保留 3 秒，中间直接硬切。现在用本地剪辑和渲染交付一条 6 秒的无声 MP4。不要加字幕、音乐或新素材。";

const FAUX_TEXT_ENTRY = {
  binding: {
    providerId: FAUX_PROVIDER,
    modelId: FAUX_TEXT_MODEL,
    connectionId: "offline-fixture",
    configurationRevisionId: "ocp-test-v1",
  },
  name: "Faux 文本模型",
  kind: "text" as const,
  features: ["chat", "tools"],
  availability: "configured" as const,
  verificationNote: "离线 Faux 文本",
  isDefault: true,
};

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function waitIdle(db: AgentDatabase, conversationId: string): Promise<void> {
  for (let i = 0; i < 800; i++) {
    const pending = db.prepare(
      "SELECT COUNT(*) FROM requests WHERE conversation_id = ? AND state IN ('queued','running')",
    ).pluck().get(conversationId) as number;
    if (pending === 0) return;
    await sleep(15);
  }
  throw new Error(`conversation ${conversationId} did not become idle`);
}

async function waitRunsTerminal(db: AgentDatabase, conversationId: string): Promise<RunRow[]> {
  for (let i = 0; i < 1200; i++) {
    const rows = db.prepare(
      "SELECT * FROM production_runs WHERE conversation_id = ? ORDER BY created_seq ASC",
    ).all(conversationId) as RunRow[];
    if (rows.length > 0 && rows.every(r => r.state === "succeeded" || r.state === "failed" || r.state === "cancelled")) {
      return rows;
    }
    await sleep(25);
  }
  throw new Error(`production runs in ${conversationId} did not finish`);
}

async function makeSilentColorBoxMp4(
  filePath: string,
  bgColor: string,
  boxColor: string,
  direction: "lr" | "rl",
  durationSec = 3,
): Promise<Buffer> {
  const xExpr = direction === "lr" ? "t*80" : "240-t*80";
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi",
    "-i", `color=c=${bgColor}:s=320x180:d=${durationSec}:r=15`,
    "-vf", `drawbox=x='${xExpr}':y=60:w=60:h=60:color=${boxColor}:t=fill`,
    "-an",
    "-c:v", "libx264", "-preset", "ultrafast",
    "-pix_fmt", "yuv420p",
    "-movflags", "+faststart",
    filePath,
  ]);
  return readFile(filePath);
}

/** 从输出 MP4 指定时刻（秒）读取左上角背景点 (10,10) 的真实 RGB 均值，物理验证镜头先后顺序。 */
async function sampleTopLeftRgb(videoPath: string, timeSec: number): Promise<{ r: number; g: number; b: number }> {
  const { stdout } = await runExec("ffmpeg", [
    "-nostdin", "-v", "error",
    "-ss", String(timeSec),
    "-i", videoPath,
    "-frames:v", "1",
    "-vf", "crop=4:4:8:8",
    "-f", "rawvideo",
    "-pix_fmt", "rgb24",
    "pipe:1",
  ], { encoding: "buffer" as never });
  const buf = stdout as unknown as Buffer;
  assert.ok(buf.length >= 48, `应读取到 4x4 rgb24 像素，实际 ${buf.length} 字节`);
  let r = 0, g = 0, b = 0;
  const count = Math.floor(buf.length / 3);
  for (let i = 0; i < count; i++) {
    r += buf[i * 3]!;
    g += buf[i * 3 + 1]!;
    b += buf[i * 3 + 2]!;
  }
  return { r: r / count, g: g / count, b: b / count };
}

function seedUploadedVideo(
  db: AgentDatabase,
  blobs: { persist: (ownerId: string, convId: string, bytes: Buffer, mimeType: string, durationMs: number | null) => { id: string; digest: string; size_bytes: number } },
  ownerId: string,
  convId: string,
  fileName: string,
  bytes: Buffer,
  durationMs: number,
  now: string,
): {
  artifactId: string;
  revisionId: string;
  blobId: string;
  digest: string;
  uploadRef: RevisionRef;
} {
  const blob = blobs.persist(ownerId, convId, bytes, "video/mp4", durationMs);
  const artifactId = newAgentId("art");
  db.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'video', NULL, NULL, 0, ?, ?, ?)`,
  ).run(artifactId, convId, ownerId, fileName, nextSeq(db, "artifacts", convId), now, now);
  const artifact = getArtifactRow(db, ownerId, artifactId)!;
  const content: MediaContent = {
    format: "media",
    mimeType: "video/mp4",
    blobId: blob.id,
    durationMs,
    upload: {
      fileName,
      sizeBytes: blob.size_bytes,
      rights: "owned_or_licensed",
      hasAudio: false,
      width: 320,
      height: 180,
    },
  };
  const rev = insertRevision(db, now, artifact, null, { title: fileName, kind: "video", content }, null, "user_upload");
  db.prepare("INSERT OR IGNORE INTO revision_blob_links(revision_id, blob_id) VALUES (?, ?)").run(rev.id, blob.id);
  return {
    artifactId,
    revisionId: rev.id,
    blobId: blob.id,
    digest: rev.digest,
    uploadRef: { artifactId, revisionId: rev.id } as RevisionRef,
  };
}

function chatInput(text: string, extra: Partial<MessageInput> = {}): MessageInput {
  return {
    commandId: `cmd-${randomUUID().slice(0, 8)}`,
    text,
    target: null,
    skillId: null,
    proposalRef: null,
    mode: "new",
    steerRequestId: null,
    ...extra,
  };
}

function makeFixturePlan(
  sourceText = LIVE_TURN1_PROMPT,
  inputOverrides: Partial<ToolSaveOrderedCutPlan> = {},
): PersistedOrderedCutPlan {
  const uploads = [
    {
      tag: "clip_1",
      uploadIndex: 0,
      artifactId: "art_warm",
      revisionId: "rev_warm",
      digest: "1".repeat(64),
      blobId: "blob_warm",
      durationMs: 3000,
      mimeType: "video/mp4" as const,
    },
    {
      tag: "clip_2",
      uploadIndex: 1,
      artifactId: "art_cold",
      revisionId: "rev_cold",
      digest: "2".repeat(64),
      blobId: "blob_cold",
      durationMs: 3000,
      mimeType: "video/mp4" as const,
    },
  ];
  const inspected = new Map([
    [orderedCutSourceKey("art_warm", "rev_warm"), { tag: "clip_1", artifactId: "art_warm", revisionId: "rev_warm", digest: "1".repeat(64), frameCount: 4 }],
    [orderedCutSourceKey("art_cold", "rev_cold"), { tag: "clip_2", artifactId: "art_cold", revisionId: "rev_cold", digest: "2".repeat(64), frameCount: 4 }],
  ]);
  // 故意用“蓝底/红底”不含“冷/暖”二字的描述，验证次轮按原方案绑定顺序比对不依赖中文字符重叠打分
  return buildPersistedOrderedCutPlan({
    ownerId: OWNER,
    conversationId: "conv_fixture",
    sourceRequestId: "req_1",
    sourceMessageId: "msg_1",
    sourceMessageSeq: 1,
    sourceMessageText: sourceText,
    maxArtifactSeqAtPlan: 2,
    maxRunSeqAtPlan: 0,
    uploads,
    inspectedSources: inspected,
    input: {
      title: "双方块顺序硬切",
      clips: [
        { tag: "clip_2", description: "深蓝底青色方块从左向右移动" },
        { tag: "clip_1", description: "棕红底黄色方块从右向左移动" },
      ],
      ...inputOverrides,
    },
    nowIso: T0,
  });
}

test("同轮回卷证据保留回归：看完两片后 503/畸形/429/流断开续接直接 save 成功且原两次看帧不重读、跨轮与中途 steer 不扩权", { timeout: 90_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-ocp-rewind-"));
  const workRoot = path.join(dir, "media-work");
  const runtime = await createAgentRuntime({
    dataDir: dir,
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [FAUX_TEXT_ENTRY],
    defaultModelId: FAUX_TEXT_MODEL,
    transientRetry: { maxRetries: 4, delaysMs: [5, 5, 5, 5] },
    clock: () => T0,
    media: {
      autoStart: false,
      factory: (db, blobs) => ({
        port: new LocalRenderPort(db, blobs, () => T0, { workRoot }),
        catalog: LOCAL_CATALOG,
        models: () => [],
      }),
    },
  });
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const warmBytes = await makeSilentColorBoxMp4(path.join(dir, "warm-rewind.mp4"), "#b91c1c", "#facc15", "rl", 3);
  const coldBytes = await makeSilentColorBoxMp4(path.join(dir, "cold-rewind.mp4"), "#1d4ed8", "#38bdf8", "lr", 3);

  // 局部计数与中途 steer 挂起闸门：仅作用于本独立用例，结束后立即恢复原型。
  let readArtifactCalls = 0;
  let steerGateAtCall: number | null = null;
  let markSteerGateEntered: (() => void) | null = null;
  let steerGateReleasePromise: Promise<void> | null = null;
  const origReadArtifact = BusinessTools.prototype.readArtifact;
  BusinessTools.prototype.readArtifact = async function patchedReadArtifact(...args) {
    readArtifactCalls += 1;
    if (steerGateAtCall !== null && readArtifactCalls === steerGateAtCall) {
      markSteerGateEntered?.();
      if (steerGateReleasePromise) await steerGateReleasePromise;
    }
    return origReadArtifact.apply(this, args);
  };
  t.after(() => {
    BusinessTools.prototype.readArtifact = origReadArtifact;
  });

  const countLiveReadResults = (ctx: TranscriptContext): number =>
    ctx.messages.filter(m => m.role === "toolResult" && m.toolName === "read_artifact" && !m.isError).length;

  const lastToolResultInCurrentTurn = (ctx: TranscriptContext) => {
    let lastUserIdx = -1;
    for (let i = ctx.messages.length - 1; i >= 0; i--) {
      if (ctx.messages[i]?.role === "user") {
        lastUserIdx = i;
        break;
      }
    }
    for (let i = ctx.messages.length - 1; i > lastUserIdx; i--) {
      const msg = ctx.messages[i];
      if (msg?.role === "toolResult") return msg;
    }
    return undefined;
  };

  // 1) 同轮看完两片后连续遇 503 -> MALFORMED_FUNCTION_CALL -> 429 -> 流断开：
  //    复用 Pi 失败回卷与同轮策略重申，必须保留两片已看帧证据并直接 save 成功，原两次看帧绝不重读。
  const convRewind = runtime.service.createConversation(OWNER, { commandId: newAgentId("cmd"), title: "同轮503回卷保留" }).conversation.id;
  const warm = seedUploadedVideo(db, blobs, OWNER, convRewind, "b.mp4", warmBytes, 3000, T0);
  const cold = seedUploadedVideo(db, blobs, OWNER, convRewind, "a.mp4", coldBytes, 3000, T0);
  let turn1ModelCalls = 0;
  const turn1PostRewindTools: string[][] = [];
  const turn1PostRewindReadCounts: number[] = [];
  runtime.host.faux!.setResponses([
    () => {
      turn1ModelCalls += 1;
      return fauxAssistantMessage([
        fauxToolCall("read_artifact", { artifactId: warm.artifactId, revisionId: warm.revisionId, frameTimesMs: [500, 2000] }),
        fauxToolCall("read_artifact", { artifactId: cold.artifactId, revisionId: cold.revisionId, frameTimesMs: [500, 2000] }),
      ]);
    },
    () => {
      turn1ModelCalls += 1;
      return fauxAssistantMessage("", { stopReason: "error", errorMessage: "HTTP 503 Service Unavailable" });
    },
    (ctx: TranscriptContext) => {
      turn1ModelCalls += 1;
      turn1PostRewindTools.push(getCurrentTools(ctx.messages).map(x => x.name).sort());
      turn1PostRewindReadCounts.push(countLiveReadResults(ctx));
      return fauxAssistantMessage("", { stopReason: "error", errorMessage: "MALFORMED_FUNCTION_CALL" });
    },
    (ctx: TranscriptContext) => {
      turn1ModelCalls += 1;
      turn1PostRewindTools.push(getCurrentTools(ctx.messages).map(x => x.name).sort());
      turn1PostRewindReadCounts.push(countLiveReadResults(ctx));
      return fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 Too Many Requests" });
    },
    (ctx: TranscriptContext) => {
      turn1ModelCalls += 1;
      turn1PostRewindTools.push(getCurrentTools(ctx.messages).map(x => x.name).sort());
      turn1PostRewindReadCounts.push(countLiveReadResults(ctx));
      return fauxAssistantMessage("", { stopReason: "error", errorMessage: "socket hang up" });
    },
    (ctx: TranscriptContext) => {
      turn1ModelCalls += 1;
      turn1PostRewindTools.push(getCurrentTools(ctx.messages).map(x => x.name).sort());
      turn1PostRewindReadCounts.push(countLiveReadResults(ctx));
      // 不重读任何 read_artifact，直接提交 save_ordered_cut_plan
      return fauxAssistantMessage([
        fauxToolCall(SAVE_ORDERED_CUT_PLAN_TOOL_NAME, {
          title: "回卷续接有序硬切",
          clips: [
            { tag: "clip_2", description: "深蓝底青色方块从左向右移动" },
            { tag: "clip_1", description: "棕红底黄色方块从右向左移动" },
          ],
        }),
      ]);
    },
  ]);

  const sentTurn1 = await runtime.service.sendMessage(
    OWNER,
    convRewind,
    chatInput(LIVE_TURN1_PROMPT, { uploads: [warm.uploadRef, cold.uploadRef] }),
  );
  await waitIdle(db, convRewind);

  assert.equal(readArtifactCalls, 2, "看完两片遇 503/畸形/429/流断开回卷后续接 save，原两次 read_artifact 不得重读");
  assert.equal(turn1ModelCalls, 6, "四次瞬时失败自动续接后直接 save 并快收尾，不得多跑重读或二次回复轮次");
  for (const tools of turn1PostRewindTools) {
    assert.deepEqual(tools, ["read_artifact", SAVE_ORDERED_CUT_PLAN_TOOL_NAME].sort(), "每次同轮回卷后工具集必须保持 ordered_cut_plan 窄白名单");
  }
  assert.deepEqual(turn1PostRewindReadCounts, [2, 2, 2, 2], "每次同轮回卷后原两次 read_artifact toolResult 均须留在分支上下文");

  const turn1Req = db.prepare("SELECT state FROM requests WHERE id = ?").get(sentTurn1.receipt.requestId) as { state: string };
  assert.equal(turn1Req.state, "completed");
  const turn1PlanRow = db.prepare(
    `SELECT result_json FROM tool_invocations
     WHERE request_id = ? AND tool_name = ? AND state = 'committed'`,
  ).get(sentTurn1.receipt.requestId, SAVE_ORDERED_CUT_PLAN_TOOL_NAME) as { result_json: string } | undefined;
  assert.ok(turn1PlanRow, "回卷续接后 save_ordered_cut_plan 必须一次提交成功");
  const turn1Plan = JSON.parse(turn1PlanRow.result_json) as PersistedOrderedCutPlan;
  assert.deepEqual(turn1Plan.clips.map(c => c.revisionId), [cold.revisionId, warm.revisionId]);
  assert.ok(turn1Plan.clips.every(c => c.inspectedFrameCount >= 2));

  const turn1DiagRow = db.prepare("SELECT server_json FROM turn_diagnostics WHERE request_id = ?").get(sentTurn1.receipt.requestId) as { server_json: string };
  const turn1Diag = JSON.parse(turn1DiagRow.server_json) as { retries: Array<{ kind: string; failureCategory: string }> };
  assert.deepEqual(
    turn1Diag.retries.map(r => [r.kind, r.failureCategory]),
    [
      ["mid_turn_continue", "upstream_unavailable"],
      ["mid_turn_continue", "malformed_tool_call"],
      ["mid_turn_continue", "rate_limited"],
      ["mid_turn_continue", "network_interrupted"],
    ],
  );
  assert.equal(db.prepare("SELECT COUNT(*) FROM production_runs WHERE conversation_id = ?").pluck().get(convRewind), 0);

  // 2) 跨轮不扩权：同会话新回合再次上传同一批两片，盲调 save 必须被拒；即使新轮再遇 503 回卷仍绝不能借用上一轮旧帧。
  readArtifactCalls = 0;
  let crossTurnTools: string[] = [];
  let crossTurnFirstError = false;
  let crossTurnFirstErrorText = "";
  let crossTurnAfterRewindError = false;
  let crossTurnAfterRewindErrorText = "";
  runtime.host.faux!.setResponses([
    (ctx: TranscriptContext) => {
      crossTurnTools = getCurrentTools(ctx.messages).map(x => x.name).sort();
      return fauxAssistantMessage([
        fauxToolCall(SAVE_ORDERED_CUT_PLAN_TOOL_NAME, {
          title: "跨轮偷渡旧帧",
          clips: [
            { tag: "clip_2", description: "深蓝底青色方块从左向右移动" },
            { tag: "clip_1", description: "棕红底黄色方块从右向左移动" },
          ],
        }),
      ]);
    },
    (ctx: TranscriptContext) => {
      const last = lastToolResultInCurrentTurn(ctx);
      crossTurnFirstError = last?.role === "toolResult" && last.toolName === SAVE_ORDERED_CUT_PLAN_TOOL_NAME && last.isError === true;
      crossTurnFirstErrorText = last?.role === "toolResult" ? JSON.stringify(last.content) : "";
      return fauxAssistantMessage("", { stopReason: "error", errorMessage: "HTTP 503 Service Unavailable" });
    },
    () => fauxAssistantMessage([
      fauxToolCall(SAVE_ORDERED_CUT_PLAN_TOOL_NAME, {
        title: "跨轮503后再次偷渡旧帧",
        clips: [
          { tag: "clip_2", description: "深蓝底青色方块从左向右移动" },
          { tag: "clip_1", description: "棕红底黄色方块从右向左移动" },
        ],
      }),
    ]),
    (ctx: TranscriptContext) => {
      const last = lastToolResultInCurrentTurn(ctx);
      crossTurnAfterRewindError = last?.role === "toolResult" && last.toolName === SAVE_ORDERED_CUT_PLAN_TOOL_NAME && last.isError === true;
      crossTurnAfterRewindErrorText = last?.role === "toolResult" ? JSON.stringify(last.content) : "";
      return fauxAssistantMessage("新回合未重新看帧，已拒绝保存旧方案。");
    },
  ]);

  const sentTurn2 = await runtime.service.sendMessage(
    OWNER,
    convRewind,
    chatInput(LIVE_TURN1_PROMPT, { uploads: [warm.uploadRef, cold.uploadRef] }),
  );
  await waitIdle(db, convRewind);

  assert.equal(readArtifactCalls, 0);
  assert.deepEqual(crossTurnTools, ["read_artifact", SAVE_ORDERED_CUT_PLAN_TOOL_NAME].sort(), "相同上传跨轮应正常进入 ordered_cut_plan 域");
  assert.equal(crossTurnFirstError, true, "新回合未调用 read_artifact 时直接 save 必须被拒，不得借用上轮旧帧");
  assert.match(crossTurnFirstErrorText, /read_artifact|关键帧/, "拒盲保存原因必须是缺少本轮看帧证据");
  assert.equal(crossTurnAfterRewindError, true, "新回合触发 503 回卷后仍不得借用上轮分支中的旧帧");
  assert.match(crossTurnAfterRewindErrorText, /read_artifact|关键帧/, "新轮回卷后拒盲保存原因仍须是缺少本轮看帧证据");
  assert.equal(
    db.prepare("SELECT COUNT(*) FROM tool_invocations WHERE request_id = ? AND tool_name = ? AND state = 'committed'")
      .pluck().get(sentTurn2.receipt.requestId, SAVE_ORDERED_CUT_PLAN_TOOL_NAME),
    0,
  );

  // 3) 换范围（修订变更）+ pre-output 503 回卷不借用旧帧：仅看新修订 coldV2、不看旧 warm 时直接 save 必须被拒。
  const coldArt = getArtifactRow(db, OWNER, cold.artifactId)!;
  const coldV2 = insertRevision(
    db,
    T0,
    coldArt,
    cold.revisionId,
    {
      title: "a-v2.mp4",
      kind: "video",
      content: {
        format: "media",
        mimeType: "video/mp4",
        blobId: cold.blobId,
        durationMs: 3000,
        upload: { fileName: "a-v2.mp4", sizeBytes: coldBytes.length, rights: "owned_or_licensed", hasAudio: false, width: 320, height: 180 },
      },
    },
    null,
    "user_upload",
  );
  db.prepare("INSERT OR IGNORE INTO revision_blob_links(revision_id, blob_id) VALUES (?, ?)").run(coldV2.id, cold.blobId);
  const coldV2Ref = { artifactId: cold.artifactId, revisionId: coldV2.id };
  let changedScopeSaveRejected = false;
  let changedScopeSaveErrorText = "";
  readArtifactCalls = 0;
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "HTTP 503 Service Unavailable" }),
    () => fauxAssistantMessage([
      fauxToolCall("read_artifact", { artifactId: cold.artifactId, revisionId: coldV2.id, frameTimesMs: [500, 2000] }),
    ]),
    () => fauxAssistantMessage([
      fauxToolCall(SAVE_ORDERED_CUT_PLAN_TOOL_NAME, {
        title: "换范围借旧warm帧",
        clips: [
          { tag: "clip_2", description: "新版蓝底青方块右移" },
          { tag: "clip_1", description: "未重看的旧红底黄方块左移" },
        ],
      }),
    ]),
    (ctx: TranscriptContext) => {
      const last = lastToolResultInCurrentTurn(ctx);
      changedScopeSaveRejected = last?.role === "toolResult" && last.toolName === SAVE_ORDERED_CUT_PLAN_TOOL_NAME && last.isError === true;
      changedScopeSaveErrorText = last?.role === "toolResult" ? JSON.stringify(last.content) : "";
      return fauxAssistantMessage("未重看全部新范围素材，已拒绝保存。");
    },
  ]);

  const sentTurn3 = await runtime.service.sendMessage(
    OWNER,
    convRewind,
    chatInput(LIVE_TURN1_PROMPT, { uploads: [warm.uploadRef, coldV2Ref] }),
  );
  await waitIdle(db, convRewind);
  assert.equal(readArtifactCalls, 1);
  assert.equal(changedScopeSaveRejected, true, "换范围且 pre-output 回卷后不得借用旧轮 warm 帧通过 save 校验");
  assert.match(changedScopeSaveErrorText, /clip_1|read_artifact|关键帧/, "换范围未重看 clip_1 时必须明确因缺少看帧证据拒绝");
  assert.equal(
    db.prepare("SELECT COUNT(*) FROM tool_invocations WHERE request_id = ? AND tool_name = ? AND state = 'committed'")
      .pluck().get(sentTurn3.receipt.requestId, SAVE_ORDERED_CUT_PLAN_TOOL_NAME),
    0,
  );

  // 4) 同轮看完两片后中途 steer 不扩权：立刻清空 ordered_cut_plan 域状态、恢复普通工具并拦截越权 save。
  const convSteer = runtime.service.createConversation(OWNER, { commandId: newAgentId("cmd"), title: "同轮看帧后steer不扩权" }).conversation.id;
  const steerWarm = seedUploadedVideo(db, blobs, OWNER, convSteer, "b.mp4", warmBytes, 3000, T0);
  const steerCold = seedUploadedVideo(db, blobs, OWNER, convSteer, "a.mp4", coldBytes, 3000, T0);
  readArtifactCalls = 0;
  let releaseSteerGate!: () => void;
  steerGateReleasePromise = new Promise<void>(resolve => { releaseSteerGate = resolve; });
  const steerGateEntered = new Promise<void>(resolve => { markSteerGateEntered = resolve; });
  steerGateAtCall = 3;

  let toolsAfterSteer: string[] = [];
  let steerSaveBlocked = false;
  runtime.host.faux!.setResponses([
    // 先把两片都完整看完，确认已写入 orderedCutInspectedSources 与分支
    () => fauxAssistantMessage([
      fauxToolCall("read_artifact", { artifactId: steerWarm.artifactId, revisionId: steerWarm.revisionId, frameTimesMs: [500, 2000] }),
      fauxToolCall("read_artifact", { artifactId: steerCold.artifactId, revisionId: steerCold.revisionId, frameTimesMs: [500, 2000] }),
    ]),
    // 第 3 次 read_artifact 进入挂起闸门，在真实流式运行中受理 steer
    () => fauxAssistantMessage([
      fauxToolCall("read_artifact", { artifactId: steerWarm.artifactId, revisionId: steerWarm.revisionId, frameTimesMs: [1000] }),
    ]),
    // steer 被 Pi 接收后，模型故意越权尝试调用 save_ordered_cut_plan
    (ctx: TranscriptContext) => {
      toolsAfterSteer = getCurrentTools(ctx.messages).map(x => x.name);
      return fauxAssistantMessage([
        fauxToolCall(SAVE_ORDERED_CUT_PLAN_TOOL_NAME, {
          title: "steer后越权保存",
          clips: [
            { tag: "clip_2", description: "蓝底青方块右移" },
            { tag: "clip_1", description: "红底黄方块左移" },
          ],
        }),
      ]);
    },
    (ctx: TranscriptContext) => {
      const last = lastToolResultInCurrentTurn(ctx);
      steerSaveBlocked = last?.role === "toolResult" && last.toolName === SAVE_ORDERED_CUT_PLAN_TOOL_NAME && last.isError === true;
      return fauxAssistantMessage("收到插话，已改去查热榜，未保存剪辑方案。");
    },
  ]);

  const sentSteerBase = await runtime.service.sendMessage(
    OWNER,
    convSteer,
    chatInput(LIVE_TURN1_PROMPT, { uploads: [steerWarm.uploadRef, steerCold.uploadRef] }),
  );
  await steerGateEntered;
  const sentSteer = await runtime.service.sendMessage(
    OWNER,
    convSteer,
    chatInput("先别按顺序拼了，帮我查一下热榜。", {
      mode: "steer",
      steerRequestId: sentSteerBase.receipt.requestId,
    }),
  );
  assert.equal(sentSteer.receipt.requestId, sentSteerBase.receipt.requestId, "steer 必须在流式回合中真实生效");
  releaseSteerGate();
  await waitIdle(db, convSteer);

  assert.ok(toolsAfterSteer.includes("read_trends"), "中途 steer 后必须立即恢复普通工具集");
  assert.equal(toolsAfterSteer.includes(SAVE_ORDERED_CUT_PLAN_TOOL_NAME), false, "中途 steer 后必须立刻撤回 save_ordered_cut_plan");
  assert.equal(steerSaveBlocked, true, "中途 steer 后即使强行发起 save_ordered_cut_plan 也必须被拒绝，绝不沿用旧帧扩权");
  assert.equal(
    db.prepare(
      `SELECT COUNT(*) FROM tool_invocations ti JOIN requests r ON r.id = ti.request_id
       WHERE r.conversation_id = ? AND ti.tool_name = ? AND ti.state = 'committed'`,
    ).pluck().get(convSteer, SAVE_ORDERED_CUT_PLAN_TOOL_NAME),
    0,
  );
  assert.equal(db.prepare("SELECT COUNT(*) FROM production_runs WHERE conversation_id = ?").pluck().get(convSteer), 0);
});

test("单元测试 1：首轮路由与窄肯定确认白名单（覆盖真实原句、普通确认、去冷暖词描述与全量主控对抗反例）", () => {
  // 1) 首轮路由：原句与无关题材（航拍远近景）均命中，且片段上限对齐 24
  assert.equal(MAX_ORDERED_CUT_CLIPS, 24);
  assert.equal(assessOrderedCutPlanRoute(LIVE_TURN1_PROMPT, [{ durationMs: 3000 }, { durationMs: 3000 }]), true);
  const aerialPrompt =
    "把刚上传的两段无声航拍素材拼成 8 秒，远景在前，近景在后，每段原速完整保留 4 秒，直接硬切。允许当前模型查看这两段的关键帧。先给我看剪辑方案，说明每段景别，等我确认后再剪。只用现有素材，最后交付无声 MP4，不加字幕、配乐或新素材。";
  assert.equal(assessOrderedCutPlanRoute(aerialPrompt, [{ durationMs: 4000 }, { durationMs: 4000 }]), true);
  assert.deepEqual(extractSourceOrderClauses(LIVE_TURN1_PROMPT), ["冷色在前", "暖色在后"]);
  assert.deepEqual(extractSourceOrderClauses(aerialPrompt), ["远景在前", "近景在后"]);

  // 首轮反例：单段、未要求先确认、未授权看帧、时间点限制、要加字幕/配乐/保原声、裁时长、只看不剪
  assert.equal(assessOrderedCutPlanRoute(LIVE_TURN1_PROMPT, [{ durationMs: 3000 }]), false);
  assert.equal(
    assessOrderedCutPlanRoute("把刚上传的两段无声短片拼成 6 秒，原速完整保留 3 秒，直接硬切。可以让当前模型看这两段的关键帧。现在直接出片。", [{ durationMs: 3000 }, { durationMs: 3000 }]),
    false,
  );
  assert.equal(
    assessOrderedCutPlanRoute("把刚上传的两段无声短片拼成 6 秒，各保留原速完整 3 秒，直接硬切。不要让模型看关键帧。先给方案等确认再剪。", [{ durationMs: 3000 }, { durationMs: 3000 }]),
    false,
  );
  assert.equal(
    assessOrderedCutPlanRoute("把刚上传的两段无声短片拼成 6 秒，各保留原速完整 3 秒，直接硬切。可以让当前模型只看第 1.5 秒的关键帧。先给方案等我确认再剪。", [{ durationMs: 3000 }, { durationMs: 3000 }]),
    false,
  );
  assert.equal(
    assessOrderedCutPlanRoute("把刚上传的两段短片拼成 6 秒，保留原声，各保留原速完整 3 秒，直接硬切。可以让当前模型看这两段的关键帧。先给方案等我确认再剪。", [{ durationMs: 3000 }, { durationMs: 3000 }]),
    false,
  );
  assert.equal(
    assessOrderedCutPlanRoute("把刚上传的两段无声短片裁成 4 秒，各保留 2 秒，直接硬切。可以让当前模型看这两段的关键帧。先给方案等我确认再剪。", [{ durationMs: 3000 }, { durationMs: 3000 }]),
    false,
  );

  // 2) 次轮确认正例：描述不含“冷/暖”二字时，真实原句与常见简短肯定确认均通过
  const plan = makeFixturePlan(LIVE_TURN1_PROMPT);
  for (const okText of [
    LIVE_TURN2_PROMPT,
    "按这个方案剪。",
    "按这个方案继续剪。",
    "按这个方案继续剪",
    "确认，按这个方案剪。",
    "好的，按这个方案继续剪吧。",
    "确认这个方案。",
    "可以，就这样剪。",
    "按这个方案剪，clip_2 在前，clip_1 在后。",
    "Confirm, cut and deliver as planned.",
  ]) {
    const res = assessOrderedCutConfirmation(okText, plan);
    assert.equal(res.ok, true, `正例应放行：${okText}，实际：${JSON.stringify(res)}`);
  }

  // 3) 主控对抗反例 + 否定/改序/改时长/剔除/多义/提问必须全部拦截
  for (const badText of [
    "按这个方案剪，不过先等等。",
    "按这个方案剪，先放暖色的，再放冷色。",
    "按这个方案剪，先把暖色挪到开头。",
    "按这个方案剪，不过第二条不要了",
    "按这个方案继续剪，时长调整成5.5秒",
    "按这个方案剪，除了最后一秒",
    "按这个方案继续剪，暖色在前，冷色在后。",
    "按这个方案剪，clip_1 在前，clip_2 在后。",
    "按这个方案剪，顺便把画面调亮一点。",
    "按这个方案剪，顺便加上字幕和音乐。",
    "按这个方案继续剪，保留原声。",
    "按这个方案继续剪吗？",
    "不给剪，不要按这个方案。",
    "别按这个方案剪，算了。",
    "好的",
  ]) {
    const res = assessOrderedCutConfirmation(badText, plan);
    assert.equal(res.ok, false, `反例绝不可放行：${badText}`);
  }
});

test("单元测试 2：方案文案不叠加 summary、视觉描述与单次确认及旧结构兼容", () => {
  const basePlan = makeFixturePlan(LIVE_TURN1_PROMPT);
  const redundantSummary = "冷色在前、暖色在后，两段各原速完整保留 3 秒，共 6 秒直接硬切无声 MP4";
  const planWithSummary = makeFixturePlan(LIVE_TURN1_PROMPT, { summary: redundantSummary });

  assert.equal(planWithSummary.summary, redundantSummary, "持久化对象应保留可选 summary 以兼容旧协议");
  assert.equal(planWithSummary.planDigest, basePlan.planDigest, "summary 不应影响既有方案摘要绑定");

  const replyClean = formatOrderedCutPlanReply(basePlan);
  assert.equal(
    formatOrderedCutPlanReply(planWithSummary),
    replyClean,
    "宿主不得在技术总述后再次叠加括号 summary 复述",
  );
  assert.deepEqual(replyClean.split("\n"), [
    "剪辑方案（尚未开始剪辑或渲染）：",
    "1. 0–3 秒 · 深蓝底青色方块从左向右移动",
    "2. 3–6 秒 · 棕红底黄色方块从右向左移动",
    "共 6 秒，原速完整保留、直接硬切、无声 MP4，仅用现有素材，不加字幕、配乐或新素材。",
    "确认按这个方案剪吗？",
  ]);
  assert.equal((replyClean.match(/确认/gu) ?? []).length, 1, "首轮方案仅询问一次确认");
  assert.equal((replyClean.match(/？/gu) ?? []).length, 1, "首轮方案仅含一个确认问句");

  // 旧方案结构（含 summary 与历史括号/段号描述）解析、摘要校验、确认绑定兼容且不做易错文本裁切
  const legacyPlan = makeFixturePlan(LIVE_TURN1_PROMPT, {
    summary: redundantSummary,
    clips: [
      { tag: "clip_2", description: "第1段（0–3秒，冷色）：深蓝底青色方块从左向右移动，原速完整保留3秒。" },
      { tag: "clip_1", description: "第2段（3–6秒，暖色）：棕红底黄色方块从右向左移动，原速完整保留3秒。" },
    ],
  });
  const parsedLegacy = parsePersistedOrderedCutPlan(JSON.stringify(legacyPlan));
  assert.deepEqual(parsedLegacy, legacyPlan, "旧方案 JSON 必须原样解析并通过摘要校验");
  assert.equal(assessOrderedCutConfirmation(LIVE_TURN2_PROMPT, parsedLegacy).ok, true, "旧方案仍能通过次轮确认绑定");
  const legacyReply = formatOrderedCutPlanReply(parsedLegacy);
  assert.ok(legacyReply.includes(legacyPlan.clips[0]!.description), "不得对旧描述做易错文本裁切");
  assert.ok(!legacyReply.includes(`（${redundantSummary}）`), "旧方案展示同样不再叠加括号 summary");

  // 次轮交付文案不二次索要确认
  const deliveryDone = formatOrderedCutDeliveryReply(basePlan, {
    runId: "run-1",
    workId: "work-1",
    title: basePlan.title,
    state: "succeeded",
    purpose: "draft",
    issueCode: null,
    finalOutput: {
      artifactId: "art-out",
      revisionId: "rev-out",
      title: basePlan.title,
      kind: "video",
      revisionNumber: 1,
      durationMs: 6000,
    },
  });
  for (const text of [formatOrderedCutDeliveryReply(basePlan, null), deliveryDone]) {
    assert.ok(!/确认按这个方案|确认吗|请确认|？|\?|clip_\d+|ocp-/u.test(text), `交付回复不得二次确认或泄露内部标识：${text}`);
  }

  // Schema 保持原有公共协议边界，且 summary / description 提示非空、不按具体案例硬编码
  const schema = SAVE_ORDERED_CUT_PLAN_PARAMETERS as unknown as {
    additionalProperties: boolean;
    required: string[];
    properties: {
      summary: { type: string; description?: string };
      clips: { items: { properties: { description: { type: string; description?: string } } } };
    };
  };
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ["clips"]);
  assert.equal(schema.properties.summary.type, "string");
  assert.ok(schema.properties.summary.description && !/方块|冷色|暖色/u.test(schema.properties.summary.description));
  assert.ok(
    schema.properties.clips.items.properties.description.description
      && !/方块|冷色|暖色/u.test(schema.properties.clips.items.properties.description.description),
  );
});

test("端到端真实 FFmpeg 验收：逆序上传 [暖,冷] → 实看关键帧+拒盲保存 → 0 渲染出方案 → 隔天确认直剪 → 像素实证 [冷在前,暖在后] 无声 6s MP4、无二次确认且拒重跑", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-ocp-e2e-"));
  let currentTime = T0;
  const workRoot = path.join(dir, "media-work");
  const runtime = await createAgentRuntime({
    dataDir: dir,
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [FAUX_TEXT_ENTRY],
    defaultModelId: FAUX_TEXT_MODEL,
    clock: () => currentTime,
    media: {
      autoStart: true,
      factory: (db, blobs) => ({
        port: new LocalRenderPort(db, blobs, () => currentTime, { workRoot }),
        catalog: LOCAL_CATALOG,
        models: () => [],
      }),
    },
  });
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const convId = runtime.service.createConversation(OWNER, { commandId: newAgentId("cmd"), title: "顺序硬切 E2E" }).conversation.id;

  // 真实 FFmpeg 生成两段无声短片，按逆序 [b(暖橙右向左), a(冷蓝左向右)] 上传，且 work_id=NULL
  const warmBytes = await makeSilentColorBoxMp4(path.join(dir, "clip-b-warm.mp4"), "#b91c1c", "#facc15", "rl", 3);
  const coldBytes = await makeSilentColorBoxMp4(path.join(dir, "clip-a-cold.mp4"), "#1d4ed8", "#38bdf8", "lr", 3);
  const unrelatedBytes = await makeSilentColorBoxMp4(path.join(dir, "unrelated.mp4"), "#15803d", "#4ade80", "lr", 3);

  const warm = seedUploadedVideo(db, blobs, OWNER, convId, "b.mp4", warmBytes, 3000, T0);
  const cold = seedUploadedVideo(db, blobs, OWNER, convId, "a.mp4", coldBytes, 3000, T0);
  const unrelated = seedUploadedVideo(db, blobs, OWNER, convId, "unrelated.mp4", unrelatedBytes, 3000, T0);

  const turn1Contexts: Array<{ tools: string[]; messages: TranscriptContext["messages"] }> = [];
  let savedPlanId = "";
  let turn1Step = 0;

  runtime.host.faux!.setResponses([
    // Step 1: 尝试先盲保存（未看任何关键帧），必须被服务端拦截
    (ctx: TranscriptContext) => {
      turn1Step += 1;
      turn1Contexts.push({ tools: getCurrentTools(ctx.messages).map(x => x.name), messages: ctx.messages });
      return fauxAssistantMessage([
        fauxToolCall(SAVE_ORDERED_CUT_PLAN_TOOL_NAME, {
          title: "盲猜方案",
          clips: [
            { tag: "clip_2", description: "猜测第一段" },
            { tag: "clip_1", description: "猜测第二段" },
          ],
        }),
      ]);
    },
    // Step 2: 同时尝试越权读取无关历史视频（应被私密门禁拒）并实看 clip_1 与 clip_2 的关键帧
    (ctx: TranscriptContext) => {
      turn1Step += 1;
      turn1Contexts.push({ tools: getCurrentTools(ctx.messages).map(x => x.name), messages: ctx.messages });
      return fauxAssistantMessage([
        fauxToolCall("read_artifact", { artifactId: unrelated.artifactId, revisionId: unrelated.revisionId, frameTimesMs: [500, 1500] }),
        fauxToolCall("read_artifact", { artifactId: warm.artifactId, revisionId: warm.revisionId, frameTimesMs: [300, 1000, 2000, 2700] }),
        fauxToolCall("read_artifact", { artifactId: cold.artifactId, revisionId: cold.revisionId, frameTimesMs: [300, 1000, 2000, 2700] }),
      ]);
    },
    // Step 3: 核验 read_artifact 返回了真实图像块与 sourceTag，然后按 [clip_2(冷), clip_1(暖)] 保存方案（描述故意不含“冷暖”）
    (ctx: TranscriptContext) => {
      turn1Step += 1;
      turn1Contexts.push({ tools: getCurrentTools(ctx.messages).map(x => x.name), messages: ctx.messages });
      const toolResults = ctx.messages.filter(m => m.role === "toolResult");
      const textDump = JSON.stringify(toolResults);
      assert.ok(textDump.includes("[sourceTag=clip_1"), "clip_1 关键帧结果必须带 sourceTag=clip_1");
      assert.ok(textDump.includes("[sourceTag=clip_2"), "clip_2 关键帧结果必须带 sourceTag=clip_2");
      const imageBlocks = toolResults.flatMap(m => Array.isArray(m.content) ? m.content.filter(b => b.type === "image") : []);
      assert.ok(imageBlocks.length >= 6, `应实际向模型送入两段关键帧图像块，实际 ${imageBlocks.length}`);
      return fauxAssistantMessage([
        fauxToolCall(SAVE_ORDERED_CUT_PLAN_TOOL_NAME, {
          title: "双方块顺序硬切",
          summary: "冷色在前、暖色在后，两段各原速完整保留 3 秒，共 6 秒直接硬切无声 MP4",
          clips: [
            { tag: "clip_2", description: "深蓝底青色方块从左向右移动" },
            { tag: "clip_1", description: "棕红底黄色方块从右向左移动" },
          ],
        }),
      ]);
    },
  ]);

  // 发送 Turn 1（携带逆序上传 [warm, cold]）
  await runtime.service.sendMessage(OWNER, convId, chatInput(LIVE_TURN1_PROMPT, {
    uploads: [warm.uploadRef, cold.uploadRef],
  }));
  await waitIdle(db, convId);

  assert.equal(turn1Step, 3, "save_ordered_cut_plan 成功后应通过快路径直接收尾，无需第 4 次模型往返");
  assert.deepEqual(
    turn1Contexts[0]!.tools.sort(),
    ["read_artifact", SAVE_ORDERED_CUT_PLAN_TOOL_NAME].sort(),
    "首轮受限域必须仅暴露 read_artifact 与 save_ordered_cut_plan，绝不暴露 render_project/start_work",
  );

  // 未确认前：0 作品、0 渲染运行
  assert.equal(db.prepare("SELECT COUNT(*) FROM works WHERE conversation_id = ?").pluck().get(convId), 0, "未确认前绝不建作品");
  assert.equal(db.prepare("SELECT COUNT(*) FROM production_runs WHERE conversation_id = ?").pluck().get(convId), 0, "未确认前必须 0 渲染");

  // 检查首轮展示给用户的方案严格按持久化序列生成、简洁清晰且不暴露内部 clip_N 标签
  const turn1Reply = db.prepare(
    "SELECT text FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY created_seq DESC LIMIT 1",
  ).pluck().get(convId) as string;
  assert.ok(!/clip_\d+|第\s*1\s*段/u.test(turn1Reply), `面向用户的方案不得暴露内部 clip_N 标签或重复“1. 第1段”：${turn1Reply}`);
  assert.ok(!turn1Reply.includes("（冷色在前"), `技术总述后不得再次叠加重复的括号 summary：${turn1Reply}`);
  assert.equal((turn1Reply.match(/确认/gu) ?? []).length, 1, `首轮方案只应询问一次确认：${turn1Reply}`);
  assert.ok(turn1Reply.includes("1. 0–3 秒 · 深蓝底青色方块从左向右移动"), `第 1 段顺序与格式不对：${turn1Reply}`);
  assert.ok(turn1Reply.includes("2. 3–6 秒 · 棕红底黄色方块从右向左移动"), `第 2 段顺序与格式不对：${turn1Reply}`);
  assert.ok(turn1Reply.includes("共 6 秒") && turn1Reply.includes("无声 MP4") && turn1Reply.includes("直接硬切"));
  assert.ok(turn1Reply.includes("尚未开始剪辑或渲染"));

  // 提取已持久化在 tool_invocations.result_json 的 planId
  const savedRow = db.prepare(
    "SELECT result_json FROM tool_invocations WHERE owner_id = ? AND tool_name = ? AND state = 'committed' ORDER BY rowid DESC LIMIT 1",
  ).get(OWNER, SAVE_ORDERED_CUT_PLAN_TOOL_NAME) as { result_json: string };
  savedPlanId = (JSON.parse(savedRow.result_json) as PersistedOrderedCutPlan).planId;
  assert.ok(savedPlanId.startsWith("ocp-"));

  // —— 推进时间到隔天（26 小时后，验证无 30 分钟 TTL 误判过期）并发送真实 Turn 2 确认 ——
  currentTime = NEXT_DAY;
  let turn2Tools: string[] = [];
  let turn2HadPriorImages = false;
  let turn2PreservedTagNotice = false;
  let turn2Calls = 0;

  runtime.host.faux!.setResponses([
    (ctx: TranscriptContext) => {
      turn2Calls += 1;
      turn2Tools = getCurrentTools(ctx.messages).map(x => x.name);
      // 检查跨轮上下文：绝不重新发送首轮关键帧图像块，仅保留最小非媒体身份
      for (const m of ctx.messages) {
        if (m.role === "toolResult" && Array.isArray(m.content)) {
          if (m.content.some(b => b.type === "image")) turn2HadPriorImages = true;
          const t = m.content.filter(b => b.type === "text").map(b => b.text).join("\n");
          if (t.includes("sourceTag=clip_1") || t.includes("sourceTag=clip_2")) turn2PreservedTagNotice = true;
        }
      }
      return fauxAssistantMessage([
        fauxToolCall(EXECUTE_ORDERED_CUT_PLAN_TOOL_NAME, { planId: savedPlanId }),
      ]);
    },
  ]);

  await runtime.service.sendMessage(OWNER, convId, chatInput(LIVE_TURN2_PROMPT));
  await waitIdle(db, convId);

  assert.equal(turn2Calls, 1, "次轮确认后直剪应一次工具调用后直接快路径收尾，无额外确认往返");
  assert.deepEqual(turn2Tools, [EXECUTE_ORDERED_CUT_PLAN_TOOL_NAME], "次轮确认直剪必须仅开放 execute_ordered_cut_plan");
  assert.equal(turn2HadPriorImages, false, "跨轮严禁重新发送视频关键帧图像块");
  assert.equal(turn2PreservedTagNotice, true, "跨轮去帧后应仅保留最小非媒体身份（sourceTag/artifactId/revisionId）");

  const runs = await waitRunsTerminal(db, convId);
  assert.equal(runs.length, 1, "确认后只应产生 1 条本地渲染运行");
  const run = runs[0]!;
  assert.equal(run.state, "succeeded", `真实 FFmpeg 本地 ordered_concat 应成功，实际 issue=${run.issue_json}`);

  const snap = snapshotFor(db, run);
  assert.equal(snap.kind, "local");
  assert.equal(snap.spec.purpose, "draft", "严禁冒充 production 正式认可");
  assert.deepEqual(snap.spec.reviewInputs, []);
  const op = snap.spec.operations[0]!;
  assert.equal(op.outputSlot, "final_video");
  assert.equal(op.parameters.assembly, "ordered_concat");
  assert.equal(op.parameters.audioMode, "none");
  assert.deepEqual(
    op.inputs.map(inp => inp.kind === "artifact_revision" ? inp.revisionId : null),
    [cold.revisionId, warm.revisionId],
    "服务端编译输入顺序必须严格为 [冷色 a, 暖色 b]（与上传逆序 [b, a] 相反）",
  );

  // 真实 FFmpeg 成片物理验收：无音轨、总长约 6 秒、前半蓝（B>R）、后半红（R>B）
  const outOp = db.prepare("SELECT output_blob_id FROM production_operations WHERE run_id = ?").get(run.id) as { output_blob_id: string };
  assert.ok(outOp.output_blob_id);
  const outBlob = blobs.get(OWNER, outOp.output_blob_id);
  const outFile = blobs.filePath(outBlob.digest);
  const probed = await probeVideoFile(outFile);
  assert.equal(probed.hasAudio, false, "交付成片必须无音轨");
  assert.ok(Math.abs(probed.videoDurationMs - 6000) <= 250, `总时长应约 6000ms，实际 ${probed.videoDurationMs}ms`);

  const firstHalfRgb = await sampleTopLeftRgb(outFile, 1.0);
  const secondHalfRgb = await sampleTopLeftRgb(outFile, 4.5);
  assert.ok(
    firstHalfRgb.b > firstHalfRgb.r + 60,
    `前半段（t=1.0s）必须是冷色蓝底，实际 RGB=${JSON.stringify(firstHalfRgb)}`,
  );
  assert.ok(
    secondHalfRgb.r > secondHalfRgb.b + 60,
    `后半段（t=4.5s）必须是暖色红底，实际 RGB=${JSON.stringify(secondHalfRgb)}`,
  );

  // 确认回复简短不复述整篇方案、不暴露内部标识、不再次索要确认
  const turn2Reply = db.prepare(
    "SELECT text FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY created_seq DESC LIMIT 1",
  ).pluck().get(convId) as string;
  assert.ok(!/clip_\d+|ocp_|请确认是否|等我确认|需要你确认/u.test(turn2Reply), `交付答复应简洁、无内部标识且不再索要确认：${turn2Reply}`);
  assert.ok(turn2Reply.length <= 120, `交付短句不应重复整篇方案：${turn2Reply}`);

  // 确认最终单独结果：严格 1 作品、1 渲染单、1 条带真实 runId 的执行回执、0 条拆分子作品回执、1 条已提交工具回执
  const works = db.prepare("SELECT id FROM works WHERE conversation_id = ?").all(convId) as Array<{ id: string }>;
  assert.equal(works.length, 1, "确认后只应创建 1 件作品");
  assert.equal(run.work_id, works[0]!.id, "渲染运行必须关联唯一新建作品");
  const execReceipts = db.prepare(
    "SELECT receipt_json FROM command_receipts WHERE owner_id = ? AND operation = 'orderedCutPlanExec' AND target_id = ? AND command_id = ?",
  ).all(OWNER, savedPlanId, savedPlanId) as Array<{ receipt_json: string }>;
  assert.equal(execReceipts.length, 1, "应恰好存在 1 条顺序硬切执行回执");
  const execReceipt = JSON.parse(execReceipts[0]!.receipt_json) as { planId?: string; workId?: string; runId?: string | null };
  assert.equal(execReceipt.planId, savedPlanId);
  assert.equal(execReceipt.workId, works[0]!.id);
  assert.equal(execReceipt.runId, run.id, "正式执行回执必须直接落盘真实 runId，绝非 null 占位");
  assert.equal(
    db.prepare("SELECT COUNT(*) FROM command_receipts WHERE owner_id = ? AND operation = 'orderedCutPlanWork'").pluck().get(OWNER),
    0,
    "原子建作品落单后不得残留独立的 orderedCutPlanWork 占位回执",
  );
  const execInvocations = db.prepare(
    "SELECT state, result_json FROM tool_invocations WHERE owner_id = ? AND tool_name = ?",
  ).all(OWNER, EXECUTE_ORDERED_CUT_PLAN_TOOL_NAME) as Array<{ state: string; result_json: string | null }>;
  assert.equal(execInvocations.length, 1);
  assert.equal(execInvocations[0]!.state, "committed");
  const execInvResult = JSON.parse(execInvocations[0]!.result_json!) as { planId: string; workId: string; runId: string };
  assert.equal(execInvResult.planId, savedPlanId);
  assert.equal(execInvResult.workId, works[0]!.id);
  assert.equal(execInvResult.runId, run.id);

  // Turn 3 重复执行同一方案：必须拦截且零渲染工具，不能静默绕回普通工具重复剪辑
  let turn3Tools: string[] = ["sentinel"];
  runtime.host.faux!.setResponses([
    (ctx: TranscriptContext) => {
      turn3Tools = getCurrentTools(ctx.messages).map(x => x.name);
      return fauxAssistantMessage("该方案已完成剪辑交付，不会重复渲染。");
    },
  ]);
  await runtime.service.sendMessage(OWNER, convId, chatInput("按这个方案继续剪。"));
  await waitIdle(db, convId);
  assert.deepEqual(turn3Tools, [], "已执行方案再次确认必须以零工具收口，严禁静默绕回普通工具重剪");
  assert.equal(db.prepare("SELECT COUNT(*) FROM works WHERE conversation_id = ?").pluck().get(convId), 1);
  assert.equal(db.prepare("SELECT COUNT(*) FROM production_runs WHERE conversation_id = ?").pluck().get(convId), 1);
});

test("安全与边界回归：仅明确引用旧方案或纯拒剪受限阻断、成片/撤回/未执行后独立新要求回 normal、跨会话隔离、普通对话与无方案零忙查询", { timeout: 90_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-ocp-guards-"));
  const workRoot = path.join(dir, "media-work");
  const runtime = await createAgentRuntime({
    dataDir: dir,
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [FAUX_TEXT_ENTRY],
    defaultModelId: FAUX_TEXT_MODEL,
    clock: () => T0,
    media: {
      autoStart: true,
      factory: (db, blobs) => ({
        port: new LocalRenderPort(db, blobs, () => T0, { workRoot }),
        catalog: LOCAL_CATALOG,
        models: () => [],
      }),
    },
  });
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const warmBytes = await makeSilentColorBoxMp4(path.join(dir, "w.mp4"), "#b91c1c", "#facc15", "rl", 3);
  const coldBytes = await makeSilentColorBoxMp4(path.join(dir, "c.mp4"), "#1d4ed8", "#38bdf8", "lr", 3);

  const createPlannedConversation = async (ownerId: string, title: string) => {
    const convId = runtime.service.createConversation(ownerId, { commandId: newAgentId("cmd"), title }).conversation.id;
    const warm = seedUploadedVideo(db, blobs, ownerId, convId, "b.mp4", warmBytes, 3000, T0);
    const cold = seedUploadedVideo(db, blobs, ownerId, convId, "a.mp4", coldBytes, 3000, T0);
    runtime.host.faux!.setResponses([
      () => fauxAssistantMessage([
        fauxToolCall("read_artifact", { artifactId: warm.artifactId, revisionId: warm.revisionId, frameTimesMs: [500, 2000] }),
        fauxToolCall("read_artifact", { artifactId: cold.artifactId, revisionId: cold.revisionId, frameTimesMs: [500, 2000] }),
      ]),
      () => fauxAssistantMessage([
        fauxToolCall(SAVE_ORDERED_CUT_PLAN_TOOL_NAME, {
          title: "测试硬切",
          clips: [
            { tag: "clip_2", description: "蓝底青方块右移" },
            { tag: "clip_1", description: "红底黄方块左移" },
          ],
        }),
      ]),
    ]);
    await runtime.service.sendMessage(ownerId, convId, chatInput(LIVE_TURN1_PROMPT, { uploads: [warm.uploadRef, cold.uploadRef] }));
    await waitIdle(db, convId);
    const row = db.prepare(
      `SELECT ti.result_json FROM tool_invocations ti JOIN requests r ON r.id = ti.request_id
       WHERE ti.owner_id = ? AND r.conversation_id = ? AND ti.tool_name = ? AND ti.state = 'committed'
       ORDER BY ti.rowid DESC LIMIT 1`,
    ).get(ownerId, convId, SAVE_ORDERED_CUT_PLAN_TOOL_NAME) as { result_json: string };
    return { convId, warm, cold, plan: JSON.parse(row.result_json) as PersistedOrderedCutPlan };
  };

  // 1) 明确引用旧方案的改序/暂停/否定/冲突附言以及纯拒剪均留在受限域零工具收口，绝不静默绕回普通工具错剪或误放行
  const cConflict = await createPlannedConversation(OWNER, "改序与否定拦截");
  for (const blockedPrompt of [
    "按这个方案剪，先放暖色的，再放冷色。",
    "按这个方案剪，不过先等等。",
    "不给剪，不要按这个方案。",
    "按这个方案继续剪，时长调整成5.5秒",
    "按这个方案剪，顺便加上字幕和音乐。",
    "别剪了",
    "不要渲染",
  ]) {
    let seenTools: string[] = ["sentinel"];
    runtime.host.faux!.setResponses([
      (ctx: TranscriptContext) => {
        seenTools = getCurrentTools(ctx.messages).map(x => x.name);
        return fauxAssistantMessage("已拦截，未启动剪辑。");
      },
    ]);
    await runtime.service.sendMessage(OWNER, cConflict.convId, chatInput(blockedPrompt));
    await waitIdle(db, cConflict.convId);
    assert.deepEqual(seenTools, [], `「${blockedPrompt}」必须零工具收口，严禁绕回普通工具错剪或误放行纯拒剪`);
  }
  assert.equal(db.prepare("SELECT COUNT(*) FROM production_runs WHERE conversation_id = ?").pluck().get(cConflict.convId), 0);

  // 2) 中间撤回（纯拒剪零工具拦截）后：再次确认旧方案仍被阻断，但未引用旧方案的新指令回到 normal
  const cWithdraw = await createPlannedConversation(OWNER, "撤回失效");
  let withdrawTools: string[] = ["sentinel"];
  runtime.host.faux!.setResponses([
    (ctx: TranscriptContext) => {
      withdrawTools = getCurrentTools(ctx.messages).map(x => x.name);
      return fauxAssistantMessage("好的，先不剪了。");
    },
  ]);
  await runtime.service.sendMessage(OWNER, cWithdraw.convId, chatInput("算了，先别剪了。"));
  await waitIdle(db, cWithdraw.convId);
  assert.deepEqual(withdrawTools, [], "纯拒剪撤回本身必须零工具收口，不能误放行");

  let afterWithdrawTools: string[] = ["sentinel"];
  runtime.host.faux!.setResponses([
    (ctx: TranscriptContext) => {
      afterWithdrawTools = getCurrentTools(ctx.messages).map(x => x.name);
      return fauxAssistantMessage("原方案已因撤回失效，请重新确认。");
    },
  ]);
  await runtime.service.sendMessage(OWNER, cWithdraw.convId, chatInput("按这个方案剪。"));
  await waitIdle(db, cWithdraw.convId);
  assert.deepEqual(afterWithdrawTools, [], "撤回后的原方案不可再次直接执行");

  let afterWithdrawNewCmdTools: string[] = [];
  runtime.host.faux!.setResponses([
    (ctx: TranscriptContext) => {
      afterWithdrawNewCmdTools = getCurrentTools(ctx.messages).map(x => x.name);
      return fauxAssistantMessage("好的，按新要求处理。");
    },
  ]);
  await runtime.service.sendMessage(OWNER, cWithdraw.convId, chatInput("把片头改一下重新剪"));
  await waitIdle(db, cWithdraw.convId);
  assert.ok(afterWithdrawNewCmdTools.includes("read_trends"), "撤回后发未引用旧方案的新剪辑指令应回到 normal");
  assert.equal(afterWithdrawNewCmdTools.includes(EXECUTE_ORDERED_CUT_PLAN_TOOL_NAME), false);
  assert.equal(db.prepare("SELECT COUNT(*) FROM production_runs WHERE conversation_id = ?").pluck().get(cWithdraw.convId), 0);

  // 3) 修订/digest 变更导致方案失效：明确引用旧方案被零工具拦截，未引用的全新要求回到 normal
  const cStale = await createPlannedConversation(OWNER, "修订失效");
  const coldArt = getArtifactRow(db, OWNER, cStale.cold.artifactId)!;
  insertRevision(
    db,
    T0,
    coldArt,
    cStale.cold.revisionId,
    { title: "a-v2.mp4", kind: "video", content: { format: "media", mimeType: "video/mp4", blobId: cStale.cold.blobId, durationMs: 3000 } },
    null,
    "user_upload",
  );
  let staleTools: string[] = ["sentinel"];
  runtime.host.faux!.setResponses([
    (ctx: TranscriptContext) => {
      staleTools = getCurrentTools(ctx.messages).map(x => x.name);
      return fauxAssistantMessage("来源修订已变，原方案已失效。");
    },
  ]);
  await runtime.service.sendMessage(OWNER, cStale.convId, chatInput("按这个方案剪。"));
  await waitIdle(db, cStale.convId);
  assert.deepEqual(staleTools, [], "来源修订变化后明确引用旧方案必须零工具拦截");

  let staleNewReqTools: string[] = [];
  runtime.host.faux!.setResponses([
    (ctx: TranscriptContext) => {
      staleNewReqTools = getCurrentTools(ctx.messages).map(x => x.name);
      return fauxAssistantMessage("好的，按新素材与新要求重新安排。");
    },
  ]);
  await runtime.service.sendMessage(OWNER, cStale.convId, chatInput("重新剪一条 4 秒带字幕的新版本"));
  await waitIdle(db, cStale.convId);
  assert.ok(staleNewReqTools.includes("read_trends"), "修订变化后未引用旧方案的新要求应回到 normal");
  assert.equal(staleNewReqTools.includes(EXECUTE_ORDERED_CUT_PLAN_TOOL_NAME), false);
  assert.equal(db.prepare("SELECT COUNT(*) FROM production_runs WHERE conversation_id = ?").pluck().get(cStale.convId), 0);

  // 4) 保留用户的其他问题：同一会话里转向无关新请求（如查热榜/写脚本）时正常回到普通工具
  const cOther = await createPlannedConversation(OWNER, "保留其他问题");
  let otherTools: string[] = [];
  runtime.host.faux!.setResponses([
    (ctx: TranscriptContext) => {
      otherTools = getCurrentTools(ctx.messages).map(x => x.name);
      return fauxAssistantMessage("好的，先帮你查一下热榜。");
    },
  ]);
  await runtime.service.sendMessage(OWNER, cOther.convId, chatInput("先不管剪辑，帮我查一下热榜。"));
  await waitIdle(db, cOther.convId);
  assert.ok(otherTools.includes("read_trends"), "转向其他问题时应保留正常工具能力");
  assert.equal(otherTools.includes(EXECUTE_ORDERED_CUT_PLAN_TOOL_NAME), false);

  // 4b) 未执行方案会话下，未引用旧方案的独立新剪辑/裁切/调序指令与全新要求回 normal，不锁死；之后再确认旧方案仍被阻断
  const cUnexecNew = await createPlannedConversation(OWNER, "未执行独立新指令");
  for (const independentPrompt of [
    "把顺序倒过来，暖色在前冷色在后，每段裁成 2 秒直接剪",
    "给我重新做一条 4 秒带转场和配乐的短视频",
  ]) {
    let seenTools: string[] = [];
    runtime.host.faux!.setResponses([
      (ctx: TranscriptContext) => {
        seenTools = getCurrentTools(ctx.messages).map(x => x.name);
        return fauxAssistantMessage("收到，按你的新要求处理。");
      },
    ]);
    await runtime.service.sendMessage(OWNER, cUnexecNew.convId, chatInput(independentPrompt));
    await waitIdle(db, cUnexecNew.convId);
    assert.ok(seenTools.includes("read_trends"), `未引用旧方案的「${independentPrompt}」应回到 normal 走既有门禁`);
    assert.equal(seenTools.includes(EXECUTE_ORDERED_CUT_PLAN_TOOL_NAME), false);
  }
  let staleConfirmAfterNewTools: string[] = ["sentinel"];
  runtime.host.faux!.setResponses([
    (ctx: TranscriptContext) => {
      staleConfirmAfterNewTools = getCurrentTools(ctx.messages).map(x => x.name);
      return fauxAssistantMessage("原方案已因中途新剪辑要求失效，未启动渲染。");
    },
  ]);
  await runtime.service.sendMessage(OWNER, cUnexecNew.convId, chatInput("按这个方案剪。"));
  await waitIdle(db, cUnexecNew.convId);
  assert.deepEqual(staleConfirmAfterNewTools, [], "中途下达改序/裁切新指令后再重复旧确认必须零工具阻断");
  assert.equal(db.prepare("SELECT COUNT(*) FROM production_runs WHERE conversation_id = ?").pluck().get(cUnexecNew.convId), 0);

  // 4c) 成片完成后不锁死对话：「完成后把片头改一下重新剪」与全新要求回 normal；重复旧确认继续零工具阻断、绝不重复渲染
  const cCompleted = await createPlannedConversation(OWNER, "成片后继续对话");
  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall(EXECUTE_ORDERED_CUT_PLAN_TOOL_NAME, { planId: cCompleted.plan.planId }),
    ]),
  ]);
  await runtime.service.sendMessage(OWNER, cCompleted.convId, chatInput(LIVE_TURN2_PROMPT));
  await waitIdle(db, cCompleted.convId);
  const completedRuns = await waitRunsTerminal(db, cCompleted.convId);
  assert.equal(completedRuns.length, 1);
  assert.equal(completedRuns[0]!.state, "succeeded");

  for (const postCompletePrompt of [
    "完成后把片头改一下重新剪",
    "把顺序倒过来，暖色在前冷色在后，每段裁成 2 秒直接剪",
    "给我重新剪一条节奏更快带字幕的新成片",
  ]) {
    let seenTools: string[] = [];
    runtime.host.faux!.setResponses([
      (ctx: TranscriptContext) => {
        seenTools = getCurrentTools(ctx.messages).map(x => x.name);
        return fauxAssistantMessage("好的，按你的新修改要求进入正常剪辑流程。");
      },
    ]);
    await runtime.service.sendMessage(OWNER, cCompleted.convId, chatInput(postCompletePrompt));
    await waitIdle(db, cCompleted.convId);
    assert.ok(seenTools.includes("read_trends"), `成片后未引用旧方案的「${postCompletePrompt}」必须回 normal，绝不锁死对话`);
    assert.equal(seenTools.includes(EXECUTE_ORDERED_CUT_PLAN_TOOL_NAME), false);
  }
  for (const repeatOldConfirm of ["按这个方案继续剪。", "确认这个方案。"]) {
    let seenTools: string[] = ["sentinel"];
    runtime.host.faux!.setResponses([
      (ctx: TranscriptContext) => {
        seenTools = getCurrentTools(ctx.messages).map(x => x.name);
        return fauxAssistantMessage("该旧方案已完成交付，不会重复渲染。");
      },
    ]);
    await runtime.service.sendMessage(OWNER, cCompleted.convId, chatInput(repeatOldConfirm));
    await waitIdle(db, cCompleted.convId);
    assert.deepEqual(seenTools, [], `成片后重复旧确认「${repeatOldConfirm}」必须继续零工具阻断，绝不重复渲染`);
  }
  assert.equal(db.prepare("SELECT COUNT(*) FROM production_runs WHERE conversation_id = ?").pluck().get(cCompleted.convId), 1);

  // 5) 跨会话与跨账号隔离：用会话 A 的 planId 在会话 B / 账号 B 调用 executeOrderedCutPlan 必须 NOT_FOUND
  const convB = runtime.service.createConversation(OWNER, { commandId: newAgentId("cmd"), title: "会话B" }).conversation.id;
  const msgBId = newAgentId("msg");
  const reqBId = newAgentId("req");
  insertMessage(db, T0, {
    id: msgBId, ownerId: OWNER, conversationId: convB, requestId: reqBId,
    role: "user", kind: "chat", state: "completed", text: "按这个方案剪。",
    references: emptyReferences(), target: null, createdSeq: nextSeq(db, "messages", convB),
  });
  db.prepare(
    `INSERT INTO requests(id, conversation_id, owner_id, command_id, message_id, text, mode, queue_seq, state, execution_epoch, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'new', 1, 'running', 1, ?, ?)`,
  ).run(reqBId, convB, OWNER, newAgentId("cmd"), msgBId, "按这个方案剪。", T0, T0);
  const bt = new BusinessTools(db, () => T0, LOCAL_CATALOG, undefined, blobs, undefined, runtime.production!);
  await assert.rejects(
    () => bt.executeOrderedCutPlan({
      actorId: OWNER, conversationId: convB, requestId: reqBId,
      actionSourceMessageId: msgBId, executionEpoch: 1, toolCallId: "tc-cross", target: null,
    } as unknown as RequestContext, { planId: cOther.plan.planId }),
    (err: { code?: string }) => err.code === "NOT_FOUND",
    "跨会话调用 executeOrderedCutPlan 必须拒绝 NOT_FOUND",
  );

  // 6) 普通对话零额外数据库查询 + 无方案零忙查询（Proxy 绕过 stmt WeakMap 缓存以精确记录所有 SQL）
  const normalConv = runtime.service.createConversation(OWNER, { commandId: newAgentId("cmd"), title: "普通对话" }).conversation.id;
  const normalMsg = {
    role: "user" as const,
    kind: "chat" as const,
    text: "你好，帮我总结一下短视频开头的三个技巧。",
    target_json: null,
    feedback_json: null,
    review_context_json: null,
    review_confirmation_json: null,
    uploads_json: null,
    library_selections_json: null,
    references_json: JSON.stringify(emptyReferences()),
    instruction_facts_json: null,
  };
  assert.equal(isOrderedCutPlanCandidateMessage(normalMsg), false);
  assert.equal(isOrderedCutConfirmCandidateMessage(normalMsg), false);
  const origPrepare = db.prepare.bind(db);
  let dbCalls = 0;
  db.prepare = ((...args: Parameters<typeof db.prepare>) => {
    dbCalls += 1;
    return origPrepare(...args);
  }) as typeof db.prepare;
  try {
    const resolved = resolveOrderedCutDomain(db, "req-normal", "msg-normal", normalMsg);
    assert.equal(resolved, null);
    assert.equal(dbCalls, 0, "普通对话进入 resolveOrderedCutDomain 必须严格 0 次额外数据库查询");
  } finally {
    db.prepare = origPrepare;
  }

  const busyTableRe = /\b(?:director_continuations|production_runs|proposals|edit_jobs)\b/i;
  const traceResolveSql = (
    requestId: string,
    messageId: string,
    initialMsg?: Parameters<typeof resolveOrderedCutDomain>[3],
  ) => {
    const sqls: string[] = [];
    // 新建 Proxy 实例避免命中 stmt(db, sql) WeakMap 缓存，确保每条实际查询都被记录。
    const trackedDb = new Proxy(db, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            sqls.push(sql);
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const resolved = resolveOrderedCutDomain(trackedDb, requestId, messageId, initialMsg);
    return { resolved, sqls };
  };

  const seedRunningTurn = (conversationId: string, text: string) => {
    const msgId = newAgentId("msg");
    const reqId = newAgentId("req");
    const queueSeq = db.prepare(
      "SELECT COALESCE(MAX(queue_seq), 0) + 1 FROM requests WHERE conversation_id = ?",
    ).pluck().get(conversationId) as number;
    insertMessage(db, T0, {
      id: msgId, ownerId: OWNER, conversationId, requestId: reqId,
      role: "user", kind: "chat", state: "completed", text,
      references: emptyReferences(), target: null, createdSeq: nextSeq(db, "messages", conversationId),
    });
    db.prepare(
      `INSERT INTO requests(id, conversation_id, owner_id, command_id, message_id, text, mode, queue_seq, state, execution_epoch, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'new', ?, 'running', 1, ?, ?)`,
    ).run(reqId, conversationId, OWNER, newAgentId("cmd"), msgId, text, queueSeq, T0, T0);
    const row = db.prepare("SELECT * FROM messages WHERE id = ?").get(msgId) as Parameters<typeof isOrderedCutConfirmCandidateMessage>[0];
    return { reqId, msgId, row };
  };

  // 6a) 无方案会话里未引用旧方案的新剪辑/改片头/调序指令：冻结 instruction_facts 下仍严格 0 次 DB 查询
  for (const freePrompt of [
    "完成后把片头改一下重新剪",
    "把顺序倒过来，暖色在前冷色在后，每段裁成 2 秒直接剪",
  ]) {
    const turn = seedRunningTurn(normalConv, freePrompt);
    assert.equal(isOrderedCutConfirmCandidateMessage(turn.row), false, `「${freePrompt}」不应命中旧方案候选预筛`);
    const traced = traceResolveSql(turn.reqId, turn.msgId, turn.row);
    assert.equal(traced.resolved, null);
    assert.equal(traced.sqls.length, 0, `未引用旧方案的「${freePrompt}」必须 0 次 DB 查询`);
  }

  // 6b) 无方案会话里即使命中候选预筛（如“按这个方案剪。”或“别剪了”）：先轻查方案存在再直接返回，严格 0 次忙态表查询
  for (const refPrompt of ["按这个方案剪。", "别剪了"]) {
    const turn = seedRunningTurn(normalConv, refPrompt);
    assert.equal(isOrderedCutConfirmCandidateMessage(turn.row), true, `「${refPrompt}」应进入轻查存在路径`);
    const withInitial = traceResolveSql(turn.reqId, turn.msgId, turn.row);
    assert.equal(withInitial.resolved, null);
    assert.ok(withInitial.sqls.some(sql => sql.includes("tool_invocations")), "无方案时应先轻查 tool_invocations 存在性");
    assert.deepEqual(
      withInitial.sqls.filter(sql => busyTableRe.test(sql)),
      [],
      `无方案会话中「${refPrompt}」严禁查询 4 张忙态表，实际 SQL=${JSON.stringify(withInitial.sqls)}`,
    );
    // 不传 initialMessage 直接调用同样零忙态表查询
    const withoutInitial = traceResolveSql(turn.reqId, turn.msgId);
    assert.equal(withoutInitial.resolved, null);
    assert.deepEqual(
      withoutInitial.sqls.filter(sql => busyTableRe.test(sql)),
      [],
      `无 initialMessage 时无方案会话「${refPrompt}」同样严禁查询 4 张忙态表`,
    );
  }

  // 6c) 反证：确认 tracedDb 对真正存在方案的会话确实捕获到了忙态表查询，排除测试假绿
  const plannedTurn = seedRunningTurn(cConflict.convId, "按这个方案剪。");
  const plannedTrace = traceResolveSql(plannedTurn.reqId, plannedTurn.msgId, plannedTurn.row);
  assert.ok(plannedTrace.resolved !== null);
  assert.ok(
    plannedTrace.sqls.some(sql => busyTableRe.test(sql)),
    "有方案会话命中确认候选时应经由忙态检查，确认 SQL 追踪有效",
  );
});

test("原子落单故障注入回归：受理前失败与写入后异常完整回滚不留残数据/幽灵回执，恢复重试单件成功且可回放不重复", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-ocp-atomic-"));
  let currentTime = T0;
  const workRoot = path.join(dir, "media-work");
  const runtime = await createAgentRuntime({
    dataDir: dir,
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [FAUX_TEXT_ENTRY],
    defaultModelId: FAUX_TEXT_MODEL,
    clock: () => currentTime,
    media: {
      autoStart: true,
      factory: (db, blobs) => ({
        port: new LocalRenderPort(db, blobs, () => currentTime, { workRoot }),
        catalog: LOCAL_CATALOG,
        models: () => [],
      }),
    },
  });
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const production = runtime.production!;
  const convId = runtime.service.createConversation(OWNER, { commandId: newAgentId("cmd"), title: "原子落单故障注入" }).conversation.id;

  const warmBytes = await makeSilentColorBoxMp4(path.join(dir, "clip-warm.mp4"), "#b91c1c", "#facc15", "rl", 3);
  const coldBytes = await makeSilentColorBoxMp4(path.join(dir, "clip-cold.mp4"), "#1d4ed8", "#38bdf8", "lr", 3);
  const warm = seedUploadedVideo(db, blobs, OWNER, convId, "b.mp4", warmBytes, 3000, T0);
  const cold = seedUploadedVideo(db, blobs, OWNER, convId, "a.mp4", coldBytes, 3000, T0);

  runtime.host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("read_artifact", { artifactId: warm.artifactId, revisionId: warm.revisionId, frameTimesMs: [500, 1500] }),
      fauxToolCall("read_artifact", { artifactId: cold.artifactId, revisionId: cold.revisionId, frameTimesMs: [500, 1500] }),
    ]),
    () => fauxAssistantMessage([
      fauxToolCall(SAVE_ORDERED_CUT_PLAN_TOOL_NAME, {
        title: "原子落单顺序硬切",
        clips: [
          { tag: "clip_2", description: "深蓝底青色方块从左向右移动" },
          { tag: "clip_1", description: "棕红底黄色方块从右向左移动" },
        ],
      }),
    ]),
  ]);

  await runtime.service.sendMessage(OWNER, convId, chatInput(LIVE_TURN1_PROMPT, {
    uploads: [warm.uploadRef, cold.uploadRef],
  }));
  await waitIdle(db, convId);

  const savedRow = db.prepare(
    "SELECT result_json FROM tool_invocations WHERE owner_id = ? AND tool_name = ? AND state = 'committed' ORDER BY rowid DESC LIMIT 1",
  ).get(OWNER, SAVE_ORDERED_CUT_PLAN_TOOL_NAME) as { result_json: string };
  const planId = (JSON.parse(savedRow.result_json) as PersistedOrderedCutPlan).planId;

  // 构造次轮已确认 running 请求，直接驱动 BusinessTools.executeOrderedCutPlan 做精确故障注入
  currentTime = NEXT_DAY;
  const confirmMsgId = newAgentId("msg");
  const confirmReqId = newAgentId("req");
  const nextQSeq = Number(
    db.prepare("SELECT COALESCE(MAX(queue_seq), 0) + 1 FROM requests WHERE conversation_id = ?").pluck().get(convId),
  );
  insertMessage(db, currentTime, {
    id: confirmMsgId,
    ownerId: OWNER,
    conversationId: convId,
    requestId: confirmReqId,
    role: "user",
    kind: "chat",
    state: "completed",
    text: LIVE_TURN2_PROMPT,
    target: null,
    createdSeq: nextSeq(db, "messages", convId),
    references: emptyReferences(),
  });
  db.prepare(
    `INSERT INTO requests(id, conversation_id, owner_id, command_id, message_id, text, mode, queue_seq, state, execution_epoch, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'new', ?, 'running', 1, ?, ?)`,
  ).run(confirmReqId, convId, OWNER, newAgentId("cmd"), confirmMsgId, LIVE_TURN2_PROMPT, nextQSeq, currentTime, currentTime);

  const bt = new BusinessTools(db, () => currentTime, LOCAL_CATALOG, undefined, blobs, undefined, production);
  const makeCtx = (toolCallId: string) => ({
    actorId: OWNER,
    conversationId: convId,
    requestId: confirmReqId,
    actionSourceMessageId: confirmMsgId,
    executionEpoch: 1,
    toolCallId,
    target: null,
  }) as unknown as RequestContext;

  let workEmitCount = 0;
  const onWork = () => { workEmitCount += 1; };
  production.on("work", onWork);
  t.after(() => { production.off("work", onWork); });

  const origFilePath = blobs.filePath.bind(blobs);
  let sawTxDuringAsyncProbe = false;
  blobs.filePath = ((digest: string) => {
    if (db.inTransaction) sawTxDuringAsyncProbe = true;
    return origFilePath(digest);
  }) as typeof blobs.filePath;
  t.after(() => { blobs.filePath = origFilePath; });

  const assertZeroResiduals = (stage: string) => {
    assert.equal(db.inTransaction, false, `${stage}：结束后不得残留未关闭事务`);
    assert.equal(db.prepare("SELECT COUNT(*) FROM works WHERE conversation_id = ?").pluck().get(convId), 0, `${stage}：不得残留空作品`);
    assert.equal(db.prepare("SELECT COUNT(*) FROM production_runs WHERE conversation_id = ?").pluck().get(convId), 0, `${stage}：不得残留渲染运行`);
    assert.equal(db.prepare("SELECT COUNT(*) FROM production_snapshots").pluck().get(), 0, `${stage}：不得残留渲染快照`);
    assert.equal(db.prepare("SELECT COUNT(*) FROM production_operations").pluck().get(), 0, `${stage}：不得残留渲染操作`);
    assert.equal(db.prepare("SELECT COUNT(*) FROM production_input_locks").pluck().get(), 0, `${stage}：不得残留输入锁`);
    assert.equal(
      db.prepare("SELECT COUNT(*) FROM command_receipts WHERE owner_id = ? AND operation IN ('orderedCutPlanExec', 'orderedCutPlanWork')").pluck().get(OWNER),
      0,
      `${stage}：不得残留幽灵执行或作品回执`,
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) FROM tool_invocations WHERE owner_id = ? AND tool_name = ?").pluck().get(OWNER, EXECUTE_ORDERED_CUT_PLAN_TOOL_NAME),
      0,
      `${stage}：不得残留未提交或幽灵工具调用记录`,
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) FROM events WHERE conversation_id = ? AND kind IN ('work.changed', 'run.changed')").pluck().get(convId),
      0,
      `${stage}：不得残留作品/运行事件`,
    );
    assert.equal(workEmitCount, 0, `${stage}：事务未提交绝不能触发 work 通知`);
  };

  // 1a) 受理前异步 probe 失败（AbortSignal 中止）：不留任何残数据
  const aborted = new AbortController();
  aborted.abort(new Error("pre-admit-probe-aborted"));
  await assert.rejects(
    () => bt.executeOrderedCutPlan(makeCtx("tc-exec-atomic"), { planId }, aborted.signal),
  );
  assertZeroResiduals("受理前异步 probe 失败");

  // 1b) 事务内建作品之后、admitLocalRenderInTransaction 门禁拒单（会话归档触发 requireActiveConversation）：createWork 随事务整体回滚
  db.prepare("UPDATE conversations SET archived_at = ? WHERE id = ?").run(currentTime, convId);
  try {
    await assert.rejects(
      () => bt.executeOrderedCutPlan(makeCtx("tc-exec-atomic"), { planId }),
      (err: { code?: string }) => err.code === "NOT_FOUND",
    );
  } finally {
    db.prepare("UPDATE conversations SET archived_at = NULL WHERE id = ?").run(convId);
  }
  assertZeroResiduals("事务内受理拒单回滚 createWork");

  // 2a) 写入后异常（works + production_runs + snapshots + operations + locks + orderedCutPlanExec 真实 runId 回执均已写入，触发器在写回执后抛错）
  db.exec(`
    CREATE TEMP TRIGGER inject_fail_after_ordered_cut_receipt
    AFTER INSERT ON command_receipts
    WHEN NEW.operation = 'orderedCutPlanExec'
    BEGIN
      SELECT RAISE(ABORT, 'injected_fault_after_exec_receipt');
    END;
  `);
  try {
    await assert.rejects(
      () => bt.executeOrderedCutPlan(makeCtx("tc-exec-atomic"), { planId }),
      /injected_fault_after_exec_receipt/,
    );
  } finally {
    db.exec("DROP TRIGGER IF EXISTS temp.inject_fail_after_ordered_cut_receipt");
  }
  assertZeroResiduals("写入正式执行回执后异常回滚");

  // 2b) 事务末段全部写入后异常（含 tool_invocations state='committed' 提交写之后抛错）：整笔事务全回滚，不留幽灵 ALREADY_EXECUTED
  db.exec(`
    CREATE TEMP TRIGGER inject_fail_after_ordered_cut_invocation_commit
    AFTER UPDATE OF state ON tool_invocations
    WHEN NEW.tool_name = 'execute_ordered_cut_plan' AND NEW.state = 'committed'
    BEGIN
      SELECT RAISE(ABORT, 'injected_fault_after_invocation_commit');
    END;
  `);
  try {
    await assert.rejects(
      () => bt.executeOrderedCutPlan(makeCtx("tc-exec-atomic"), { planId }),
      /injected_fault_after_invocation_commit/,
    );
  } finally {
    db.exec("DROP TRIGGER IF EXISTS temp.inject_fail_after_ordered_cut_invocation_commit");
  }
  assertZeroResiduals("写入工具幂等提交后异常回滚");

  assert.equal(sawTxDuringAsyncProbe, false, "异步 probe 期间严禁跨 await 持有 SQLite 事务");

  // 3) 故障消除后沿用原 toolCallId 重试：原子成功落单、真实 FFmpeg 交付，且仅此一份最终单独结果
  const first = await bt.executeOrderedCutPlan(makeCtx("tc-exec-atomic"), { planId });
  assert.equal(first.replayed, false);
  assert.equal(first.planId, planId);
  assert.ok(first.workId.startsWith("work-"));
  assert.ok(first.runId.startsWith("run-"));
  assert.equal(first.runId, first.receipt.run.id);
  assert.deepEqual(first.orderedTags, ["clip_2", "clip_1"]);
  assert.equal(workEmitCount, 1, "原子事务成功提交后应恰好触发 1 次 work 通知");

  const runs = await waitRunsTerminal(db, convId);
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.id, first.runId);
  assert.equal(runs[0]!.work_id, first.workId);
  assert.equal(runs[0]!.state, "succeeded", `恢复重试后的真实 FFmpeg 渲染应成功，实际 issue=${runs[0]!.issue_json}`);

  const execReceiptRow = db.prepare(
    "SELECT receipt_json FROM command_receipts WHERE owner_id = ? AND operation = 'orderedCutPlanExec' AND target_id = ? AND command_id = ?",
  ).get(OWNER, planId, planId) as { receipt_json: string } | undefined;
  assert.ok(execReceiptRow, "成功后必须存在正式执行回执");
  const parsedReceipt = JSON.parse(execReceiptRow.receipt_json) as { planId: string; workId: string; runId: string };
  assert.equal(parsedReceipt.planId, planId);
  assert.equal(parsedReceipt.workId, first.workId);
  assert.equal(parsedReceipt.runId, first.runId);

  // 4a) 同 toolCallId + 同参数可回放，不重复建作品、不重复落单、不重复发 work 通知
  const replayed = await bt.executeOrderedCutPlan(makeCtx("tc-exec-atomic"), { planId });
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.planId, first.planId);
  assert.equal(replayed.workId, first.workId);
  assert.equal(replayed.runId, first.runId);
  assert.equal(workEmitCount, 1);

  // 4b) 同 toolCallId + 异参数报幂等冲突
  await assert.rejects(
    () => bt.executeOrderedCutPlan(makeCtx("tc-exec-atomic"), { planId: `${planId}-other` }),
    (err: { code?: string }) => err.code === "IDEMPOTENCY_CONFLICT",
  );

  // 4c) 新 toolCallId 重复执行同一方案：被 ALREADY_EXECUTED 拦截且零新增作品/运行
  await assert.rejects(
    () => bt.executeOrderedCutPlan(makeCtx("tc-exec-duplicate"), { planId }),
    (err: { code?: string }) => err.code === "AUTHORIZATION_REQUIRED",
  );

  // 最终单独结果核验
  assert.equal(db.prepare("SELECT COUNT(*) FROM works WHERE conversation_id = ?").pluck().get(convId), 1);
  assert.equal(db.prepare("SELECT COUNT(*) FROM production_runs WHERE conversation_id = ?").pluck().get(convId), 1);
  assert.equal(
    db.prepare("SELECT COUNT(*) FROM command_receipts WHERE owner_id = ? AND operation = 'orderedCutPlanExec'").pluck().get(OWNER),
    1,
  );
  assert.equal(
    db.prepare("SELECT COUNT(*) FROM command_receipts WHERE owner_id = ? AND operation = 'orderedCutPlanWork'").pluck().get(OWNER),
    0,
  );
  assert.equal(
    db.prepare("SELECT COUNT(*) FROM tool_invocations WHERE owner_id = ? AND tool_name = ? AND state = 'committed'").pluck().get(OWNER, EXECUTE_ORDERED_CUT_PLAN_TOOL_NAME),
    1,
  );
  assert.equal(workEmitCount, 1);
});
