import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import { getArtifactRow, insertRevision, MIXED_CATALOG_KEY } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import {
  getContinuationForRun,
  type ContinuationDelegationPayload,
} from "../src/server/agent/director/continuation.js";
import { newAgentId } from "../src/server/agent/util.js";
import {
  inspectFinalCut,
  mergeDeliveryQcIntoReceipt,
  parseFinishingQcReceipt,
  serializeFinishingQcReceipt,
} from "../src/server/agent/finishing-qc.js";
import {
  enrichFinishingQcReceiptJson,
  resolveRealUserLipAuthorization,
  type PersistedLipSyncAudit,
} from "../src/server/agent/lip-contract.js";
import type { EffectVerification } from "../src/server/agent/qc/effect-verification.js";
import { mixedRenderCatalogEntry } from "../src/server/agent/media-config.js";
import { probeVideoFile } from "../src/server/agent/media-probe.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL } from "../src/server/agent/offline.js";
import type { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { attemptOutput, attemptsFor, recordAttemptOutput, runRow } from "../src/server/agent/production-store.js";
import {
  evaluateDeliveryQcFrameVerification,
  inspectDecodedFinalCut,
  MAX_QC_INSPECT_FRAMES,
  planDeliveryQcInspectTimes,
  resolveDeliveryQcConstraints,
  type DeliveryQcReport,
  type DeliveryQcSpeechWord,
} from "../src/server/agent/qc/delivery-qc.js";
import {
  readAuthorizedQcArtifactFrames,
} from "../src/server/agent/qc/frame-inspection.js";
import type { ExecutionObservation, MediaContent } from "../src/shared/agent/generated/contracts.js";
import type { MediaExecutionPort } from "../src/shared/agent/ports.js";
import { finalVideoTarget } from "./helpers/creative-work-fixture.js";

const exec = promisify(execFile);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const asJsonArgs = <T,>(value: T): Record<string, never> => JSON.parse(JSON.stringify(value)) as Record<string, never>;
const ownerId = "local-owner";

let seq = 0;
const cmd = () => `cmd-lip-qc-${++seq}`;
const msgInput = (text: string) => ({
  commandId: cmd(),
  text,
  target: null,
  skillId: null,
  proposalRef: null,
  mode: "new" as const,
  steerRequestId: null,
});

function parseFrameState(ctx: TranscriptContext): Record<string, unknown> | null {
  for (let i = ctx.messages.length - 1; i >= 0; i--) {
    const msg = ctx.messages[i]!;
    if (msg.role !== "system") continue;
    const text = typeof msg.content === "string"
      ? msg.content
      : msg.content.map(b => (b.type === "text" ? b.text : "")).join("");
    const marker = "[frame-current-state]";
    const pos = text.indexOf(marker);
    if (pos === -1) continue;
    const rest = text.slice(pos + marker.length);
    const nl = rest.indexOf("\n");
    return JSON.parse(nl === -1 ? rest : rest.slice(0, nl)) as Record<string, unknown>;
  }
  return null;
}

function seedMediaArtifact(
  runtime: AgentRuntime,
  convId: string,
  workId: string | null,
  title: string,
  bytes: Buffer,
  mimeType: "video/mp4" | "audio/mpeg",
  durationMs: number | null,
  now: string,
  extra?: Partial<MediaContent>,
  originKind: "user_upload" | "tool_auxiliary" = "user_upload",
): { artifactId: string; revisionId: string; blobId: string; digest: string } {
  const blobs = runtime.production!.blobs;
  const blob = blobs.persist(ownerId, convId, bytes, mimeType, durationMs);
  const kind = mimeType.startsWith("audio/") ? "audio" : "video";
  const artifactId = newAgentId("art");
  runtime.database.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?)`,
  ).run(artifactId, convId, ownerId, title, kind, workId, nextSeq(runtime.database, "artifacts", convId), now, now);
  const artifact = getArtifactRow(runtime.database, ownerId, artifactId)!;
  const content: MediaContent = { format: "media", blobId: blob.id, mimeType, durationMs, ...extra };
  const rev = insertRevision(runtime.database, now, artifact, null, { title, kind, content }, null, originKind);
  runtime.database.prepare("INSERT OR IGNORE INTO revision_blob_links(revision_id, blob_id) VALUES (?, ?)").run(rev.id, blob.id);
  return { artifactId, revisionId: rev.id, blobId: blob.id, digest: rev.digest };
}

async function createDubSpeechMp3(outPath: string): Promise<Buffer> {
  const audioExpr =
    "0.35*sin(2*PI*440*t)*(between(t\\,0.4\\,1.8)+between(t\\,3.2\\,4.8))";
  await exec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `aevalsrc=${audioExpr}|${audioExpr}:s=48000:d=6`,
    "-c:a", "libmp3lame", "-b:a", "128k",
    outPath,
  ]);
  return readFile(outPath);
}

async function waitIdle(runtime: AgentRuntime, conversationId: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const busy = runtime.database.prepare(
      "SELECT COUNT(*) FROM requests WHERE conversation_id = ? AND state IN ('queued','running')",
    ).pluck().get(conversationId) as number;
    if (busy === 0) return;
    await sleep(25);
  }
  throw new Error(`timed out waiting for conversation ${conversationId} to go idle`);
}

/**
 * 合成真实 6 秒测试成片：
 * - 发声段 0.4–1.8s 与 3.2–4.8s 含可听 440Hz 人声占位信号；
 * - 停顿段 1.8–3.2s 与 4.8–6.0s 静音；
 * - talking=true 时，画面中心下脸嘴部带在发声段真实张合跳变、停顿段闭合；
 * - talking=false 时，背景保持真实纹理但嘴部带在发声段完全静止（模拟假 applied / 静态嘴部失败）。
 */
async function createMouthTestMp4(outPath: string, talking: boolean, scale = 1): Promise<void> {
  const w = 320 * scale;
  const h = 180 * scale;
  // 背景用真实纹理帧（保持全画面真实纹理与稳定背景），再在中心下脸区域叠加受控嘴部动作。
  const baseBg = "geq=r='mod(X*3+Y*2,200)+30':g='mod(X*2+Y*5,180)+35':b='mod(X+Y*3,190)+30'";
  const mouthFilter = talking
    ? [
        // 发声段 1 (0.4-1.8s) 与发声段 2 (3.2-4.8s) 嘴部交替张开（高低交替，真实存在发声内动态与发声/停顿差）
        `drawbox=x=${120 * scale}:y=${82 * scale}:w=${80 * scale}:h=${34 * scale}:color=#1a0a0a:t=fill:enable='(between(t,0.4,1.8)+between(t,3.2,4.8))*gt(sin(2*PI*4*t),0)'`,
        `drawbox=x=${126 * scale}:y=${88 * scale}:w=${68 * scale}:h=${20 * scale}:color=#401212:t=fill:enable='(between(t,0.4,1.8)+between(t,3.2,4.8))*lte(sin(2*PI*4*t),0)'`,
        // 停顿段闭合细线
        `drawbox=x=${128 * scale}:y=${96 * scale}:w=${64 * scale}:h=${4 * scale}:color=#9a5a5a:t=fill:enable='not(between(t,0.4,1.8)+between(t,3.2,4.8))'`,
      ].join(",")
    : `drawbox=x=${128 * scale}:y=${96 * scale}:w=${64 * scale}:h=${4 * scale}:color=#9a5a5a:t=fill`;

  const audioExpr =
    "0.35*sin(2*PI*440*t)*(between(t\\,0.4\\,1.8)+between(t\\,3.2\\,4.8))";

  await exec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=0x808080:s=${w}x${h}:r=24:d=6`,
    "-f", "lavfi", "-i", `aevalsrc=${audioExpr}|${audioExpr}:s=48000:d=6`,
    "-vf", `${baseBg},${mouthFilter}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2",
    "-movflags", "+faststart",
    outPath,
  ]);
}

const CENTER_MOUTH_ROI = { x: 116, y: 78, width: 88, height: 42 };
const CENTER_MOUTH_ROI_640 = { x: 232, y: 156, width: 176, height: 84 };
const OFFCENTER_MOUTH_ROI = { x: 18, y: 40, width: 64, height: 40 };

/**
 * 合成偏心人物（嘴部在左侧 x=18, y=40, 64x40）+ 画面中央与底部字幕区持续闪烁干扰的 4 秒成片：
 * - 发声段 0.4–1.8s 有声，停顿段 1.8–3.2s 静音；
 * - talking=true 时仅偏心嘴部随发声张合；
 * - talking=false 时偏心嘴部完全静止，但画面中央和底部字幕区剧烈闪烁（验证绝不会把中央/字幕活动误当嘴部运动）。
 */
async function createOffCenterMouthTestMp4(outPath: string, talking: boolean): Promise<void> {
  const baseBg = "geq=r='mod(X*3+Y*2,180)+40':g='mod(X*2+Y*5,170)+40':b='mod(X+Y*3,180)+40'";
  // 中央干扰块与底部字幕区持续高频闪烁
  const distractors = [
    "drawbox=x=120:y=65:w=80:h=50:color=#f0f020:t=fill:enable='gt(sin(2*PI*5*t),0)'",
    "drawbox=x=120:y=65:w=80:h=50:color=#2030e0:t=fill:enable='lte(sin(2*PI*5*t),0)'",
    "drawbox=x=40:y=145:w=240:h=24:color=#ffffff:t=fill:enable='gt(sin(2*PI*3*t),0)'",
    "drawbox=x=40:y=145:w=240:h=24:color=#101010:t=fill:enable='lte(sin(2*PI*3*t),0)'",
  ].join(",");
  const offCenterMouth = talking
    ? [
        "drawbox=x=24:y=46:w=52:h=26:color=#1a0a0a:t=fill:enable='between(t,0.4,1.8)*gt(sin(2*PI*4*t),0)'",
        "drawbox=x=28:y=52:w=44:h=16:color=#481616:t=fill:enable='between(t,0.4,1.8)*lte(sin(2*PI*4*t),0)'",
        "drawbox=x=28:y=58:w=44:h=4:color=#9a5a5a:t=fill:enable='not(between(t,0.4,1.8))'",
      ].join(",")
    : "drawbox=x=28:y=58:w=44:h=4:color=#9a5a5a:t=fill";

  const audioExpr = "0.35*sin(2*PI*440*t)*between(t\\,0.4\\,1.8)";
  await exec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", "color=c=0x808080:s=320x180:r=24:d=4",
    "-f", "lavfi", "-i", `aevalsrc=${audioExpr}|${audioExpr}:s=48000:d=4`,
    "-vf", `${baseBg},${distractors},${offCenterMouth}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2",
    "-movflags", "+faststart",
    outPath,
  ]);
}

const SAMPLE_WORDS: DeliveryQcSpeechWord[] = [
  { text: "欢迎", startMs: 400, endMs: 900 },
  { text: "收看", startMs: 950, endMs: 1400 },
  { text: "节目", startMs: 1450, endMs: 1800 },
  // 1800-3200ms 清晰停顿
  { text: "第二", startMs: 3200, endMs: 3800 },
  { text: "部分", startMs: 3850, endMs: 4350 },
  { text: "开始", startMs: 4400, endMs: 4800 },
  // 4800-6000ms 尾停顿
];

// 渲染桩独立提供技术证据；生成回执本身不能证明成片已核。
function fullCoverage(totalFrames: number, ...spans: [number, number, number][]): EffectVerification {
  return {
    totalFrames, checkedFrames: totalFrames, unexpected: [], semantic: "unverified",
    effects: spans.map(([index, start, end]) => ({
      kind: "lip", index, requested: [start, end], generated: [[start, end]], composited: [[start, end]],
      decoded: [[start, end]], fallback: [], unverified: [],
    })),
  };
}

function makeLipAudit(segments: PersistedLipSyncAudit["segments"], authorized = true): PersistedLipSyncAudit {
  return {
    authorized,
    authMode: "continuation",
    sourceMessageCount: 1,
    identityConstraint: "single_slot",
    segments,
  };
}

async function openLipQcRuntime(
  dataDir: string,
  clock: () => string,
  customRenderPort?: (blobs: ProductionBlobs) => MediaExecutionPort,
): Promise<{ runtime: AgentRuntime; blobs: ProductionBlobs }> {
  let capturedBlobs: ProductionBlobs | null = null;
  const noopPort: MediaExecutionPort = {
    async submit(input): Promise<ExecutionObservation> {
      return {
        observationId: `obs-${input.attemptId}`,
        attemptId: input.attemptId,
        state: "failed",
        providerTaskId: null,
        blob: null,
        observedAt: clock(),
        message: "noop",
        billing: null,
      };
    },
    async query(q): Promise<ExecutionObservation> {
      return {
        observationId: `obs-q-${q.attemptId}`,
        attemptId: q.attemptId,
        state: "failed",
        providerTaskId: null,
        blob: null,
        observedAt: clock(),
        message: "noop",
        billing: null,
      };
    },
    async cancel(q): Promise<ExecutionObservation> {
      return {
        observationId: `obs-c-${q.attemptId}`,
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
  const runtime = await createAgentRuntime({
    dataDir,
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [{
      binding: {
        providerId: FAUX_PROVIDER,
        modelId: FAUX_TEXT_MODEL,
        connectionId: "offline-fixture",
        configurationRevisionId: "qc-lip-test",
      },
      name: "Faux Text",
      kind: "text",
      features: ["chat", "tools"],
      availability: "configured",
      verificationNote: "fixture",
      isDefault: true,
    }],
    defaultModelId: FAUX_TEXT_MODEL,
    clock,
    media: {
      autoStart: false,
      factory: (_db, blobs) => {
        capturedBlobs = blobs;
        const port: MediaExecutionPort = customRenderPort ? customRenderPort(blobs) : noopPort;
        return {
          port,
          catalog: () => ({ [MIXED_CATALOG_KEY]: mixedRenderCatalogEntry() }),
          models: () => [],
        };
      },
    },
  });
  return { runtime, blobs: capturedBlobs! };
}

// —— 1. 直接复用 lip-contract 唯一授权判定 + 禁外发/锁点优先 + 保留原有 QC 视觉读取权限 ——

test("resolveDeliveryQcConstraints 直接消费结构化 media_outbound_policy、结构化锁点与 lipSync 授权，严守禁外发/锁点边界", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "delivery-qc-lip-auth-"));
  let nowMs = Date.parse("2026-12-20T14:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  const { runtime } = await openLipQcRuntime(dir, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });
  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "口型与外发结构化门禁" }).conversation;
  const scope = { ownerId, conversationId: conv.id, workId: "work-auth" };

  // 1) 默认 allow_bound_model 允许看画面与核对转写；未配置结构化 lipSync 时不靠文本猜测授权口型
  const qcDefault = resolveDeliveryQcConstraints(runtime.database, scope, "按新配音修正主角口型");
  assert.equal(qcDefault.visualFramesAllowed, true);
  assert.equal(qcDefault.outboundRestricted, false);
  assert.equal(qcDefault.explicitLipSyncRequested, false, "不再从自由文本正则猜口型授权");

  // 2) 结构化锁点（explicitLocks）严格透传
  const qcLocked = resolveDeliveryQcConstraints(runtime.database, scope, "普通指令", {
    explicitLocks: { lockedShotIndices: [1] },
  });
  assert.deepEqual(qcLocked.lockedShotIndices, [1]);
  assert.equal(qcLocked.visualFramesAllowed, true);

  // 3) 切换为 local_only：禁外发严格优先，visualFramesAllowed=false、transcriptAllowed=false、outboundRestricted=true
  runtime.database.prepare("UPDATE conversations SET media_outbound_policy = 'local_only' WHERE id = ?").run(conv.id);
  const qcLocalOnly = resolveDeliveryQcConstraints(runtime.database, scope, "交付前查看画面并核查口型");
  assert.equal(qcLocalOnly.outboundRestricted, true);
  assert.equal(qcLocalOnly.visualFramesAllowed, false);
  assert.equal(qcLocalOnly.transcriptAllowed, false);

  // 4) 验证结构化 lipSync 授权由 resolveRealUserLipAuthorization 绑定真实快照与源请求决定
  runtime.database.prepare("UPDATE conversations SET media_outbound_policy = 'allow_bound_model' WHERE id = ?").run(conv.id);
  const reqId = newAgentId("req");
  const msgId = newAgentId("msg");
  runtime.database.prepare(
    `INSERT INTO requests(id,conversation_id,owner_id,command_id,text,mode,queue_seq,message_id,state,execution_epoch,created_at,updated_at)
     VALUES(?,?,?,?,'执行真口型','new',1,?,'completed',1,?,?)`,
  ).run(reqId, conv.id, ownerId, cmd(), msgId, clock(), clock());
  runtime.database.prepare(
    `INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,revision,text,references_json,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,'user','chat','completed',1,'执行真口型','{"artifacts":[],"proposals":[],"runs":[]}',1,?,?)`,
  ).run(msgId, conv.id, ownerId, reqId, clock(), clock());
  const snapOn = newAgentId("snp");
  const snapOff = newAgentId("snp");
  runtime.database.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
    .run(snapOn, JSON.stringify({ finalOutput: { operationId: "cut", outputSlot: "final" }, operations: [{ kind: "render", operationId: "cut", outputSlot: "final", parameters: { assembly: "mixed_concat", lipSync: { enabled: true } } }] }), "d-on", clock());
  runtime.database.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
    .run(snapOff, JSON.stringify({ finalOutput: { operationId: "cut", outputSlot: "final" }, operations: [{ kind: "render", operationId: "cut", outputSlot: "final", parameters: { assembly: "mixed_concat" } }] }), "d-off", clock());
  assert.equal(
    resolveRealUserLipAuthorization(runtime.database, { owner_id: ownerId, conversation_id: conv.id, source_request_id: reqId, snapshot_id: snapOn }).authorized,
    true,
  );
  assert.equal(
    resolveRealUserLipAuthorization(runtime.database, { owner_id: ownerId, conversation_id: conv.id, source_request_id: reqId, snapshot_id: snapOff }).authorized,
    false,
  );
});

// —— 2. 真实口型回执缺失/回退/缺覆盖/本机静态嘴部检测 + 词界代表时点抽样（绝不轻信元数据） ——

test("真实口型回执缺失、回退、缺片段覆盖与静态嘴部均阻断假通过，且按词界选少量发声/停顿相邻代表时点", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "delivery-qc-lip-decode-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const talkingPath = path.join(dir, "talking.mp4");
  const frozenPath = path.join(dir, "frozen-mouth.mp4");
  await Promise.all([
    createMouthTestMp4(talkingPath, true),
    createMouthTestMp4(frozenPath, false),
  ]);
  const talkingFacts = await probeVideoFile(talkingPath);
  const frozenFacts = await probeVideoFile(frozenPath);

  const twoShotTimeline = [
    { shotIndex: 1, segmentId: "seg-1", kind: "video" as const, timelineStartMs: 0, timelineEndMs: 3000, durationMs: 3000, inputSlot: 0, sourceStartMs: 0, originalGain: 0, sourceHasAudio: true },
    { shotIndex: 2, segmentId: "seg-2", kind: "video" as const, timelineStartMs: 3000, timelineEndMs: 6000, durationMs: 3000, inputSlot: 1, sourceStartMs: 0, originalGain: 0, sourceHasAudio: true },
  ];
  const baseLipVisualConstraints = {
    visualFramesAllowed: true,
    transcriptAllowed: false,
    outboundRestricted: false,
    explicitVisualReviewRequested: true,
    explicitLipSyncRequested: true,
    ambiguousVisualTime: false,
    allowedFrameTimesMs: [],
    allowedFrameRangesMs: [],
    forbidsLocalCheck: false,
    watchOnly: false,
    confirmFirst: false,
    preserveOriginalAudio: false,
    lockedShotIndices: [],
    lockedRangesMs: [],
    lockedSegmentIds: [],
    reason: "测试授权查看画面与真口型",
  };

  // (a) 未启用/缺少 finishing_qc.lipSync 回执 -> blocking lip_sync_risk，禁止假通过
  const missingReport = await inspectDecodedFinalCut({
    filePath: talkingPath,
    runId: "run-missing-lip",
    facts: talkingFacts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments: twoShotTimeline,
    speechWords: SAMPLE_WORDS,
    constraints: baseLipVisualConstraints,
  });
  assert.equal(missingReport.lipSyncAudit?.status, "missing_or_unenabled");
  assert.equal(missingReport.lipSyncAudit?.canVerifyWithFrames, false);
  assert.equal(missingReport.verificationBoundary.lipSyncCertified, false);
  assert.ok(missingReport.actionableDefects.some(d => d.code === "lip_sync_risk" && d.evidence === "lip_sync_receipt_missing"));

  // (b) 通过真实 enrichFinishingQcReceiptJson 落盘含 fallback_original + partial_fallback 回执，再由 parseFinishingQcReceipt 读回核验
  const baseTech = await inspectFinalCut(talkingPath, {
    width: 320, height: 180, fps: 24, expectedDurationMs: 6000, expectAudio: true, expectAudibleAudio: true,
  });
  const fallbackAudit = makeLipAudit([
    { segmentIndex: 0, status: "fallback_original", startMs: 0, endMs: 3000, activeFrames: 0, protectedFrames: 72, reasonCode: "MULTI_FACE_DETECTED", multiFaceFrames: 24 },
    { segmentIndex: 1, status: "partial_fallback", startMs: 3000, endMs: 6000, activeFrames: 40, protectedFrames: 32, reasonCode: "OCCLUDED_MOUTH", occludedFrames: 18 },
  ]);
  const enrichedJson = enrichFinishingQcReceiptJson(serializeFinishingQcReceipt(baseTech), ["段 0 回退原画面"], fallbackAudit);
  const parsedReceipt = parseFinishingQcReceipt(enrichedJson)!;
  assert.equal(parsedReceipt.lipSync?.segments.length, 2, "parseFinishingQcReceipt 必须保留持久化 finishing_qc.lipSync");

  const fallbackReport = await inspectDecodedFinalCut({
    filePath: talkingPath,
    runId: "run-fallback-lip",
    facts: talkingFacts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments: twoShotTimeline,
    speechWords: SAMPLE_WORDS,
    lipSync: parsedReceipt.lipSync,
    constraints: baseLipVisualConstraints,
  });
  assert.equal(fallbackReport.lipSyncAudit?.status, "fallback_or_partial");
  assert.equal(fallbackReport.lipSyncAudit?.canVerifyWithFrames, false);
  assert.equal(fallbackReport.lipSyncAudit?.fallbackRanges.length, 2);
  assert.ok(fallbackReport.actionableDefects.some(d => d.code === "lip_sync_risk" && d.evidence.includes("fallback_original")));
  assert.ok(fallbackReport.actionableDefects.some(d => d.code === "lip_sync_risk" && d.evidence.includes("partial_fallback")));
  // 合并回 finishing_qc 回执后必须保留原 lipSync 且因阻断缺陷降级 ok=false
  const mergedFallback = parseFinishingQcReceipt(mergeDeliveryQcIntoReceipt(parsedReceipt, fallbackReport))!;
  assert.equal(mergedFallback.ok, false);
  assert.equal(mergedFallback.lipSync?.segments.length, 2);

  // (c) 缺片段覆盖：两段均发声但回执仅覆盖第 1 镜 0–3s -> 定位第 2 镜 3–6s 缺覆盖
  const gapReport = await inspectDecodedFinalCut({
    filePath: talkingPath,
    runId: "run-gap-lip",
    facts: talkingFacts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments: twoShotTimeline,
    speechWords: SAMPLE_WORDS,
    lipSync: makeLipAudit([
      { segmentIndex: 0, status: "applied", startMs: 0, endMs: 3000, activeFrames: 72, protectedFrames: 0, meanSeamL1: 6.2, meanOpenVoicedPx: 7.5, meanOpenSilentPx: 1.2, mouthRoi: CENTER_MOUTH_ROI },
    ]),
    constraints: baseLipVisualConstraints,
  });
  assert.equal(gapReport.lipSyncAudit?.status, "coverage_gap");
  assert.equal(gapReport.lipSyncAudit?.canVerifyWithFrames, false);
  assert.ok(gapReport.actionableDefects.some(d => d.code === "lip_sync_risk" && d.evidence.includes("lip_sync_segment_uncovered") && d.shotIndex === 2));

  // (d) 第 1 镜被用户锁定时不误报第 1 镜缺覆盖，仅审第 2 镜
  const lockedShot1Report = await inspectDecodedFinalCut({
    filePath: talkingPath,
    runId: "run-locked-shot1",
    facts: talkingFacts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments: twoShotTimeline,
    speechWords: SAMPLE_WORDS,
    effectVerification: fullCoverage(144, [1, 72, 144]),
    lipSync: makeLipAudit([
      { segmentIndex: 1, status: "applied", startMs: 3000, endMs: 6000, activeFrames: 72, protectedFrames: 0, meanSeamL1: 5.8, meanOpenVoicedPx: 7.2, meanOpenSilentPx: 1.1, mouthRoi: CENTER_MOUTH_ROI },
    ]),
    constraints: { ...baseLipVisualConstraints, lockedShotIndices: [1] },
  });
  assert.equal(lockedShot1Report.lipSyncAudit?.status, "ready_for_visual_review");
  assert.equal(lockedShot1Report.lipSyncAudit?.canVerifyWithFrames, true);
  assert.equal(lockedShot1Report.lipSyncAudit?.targets.length, 1);
  assert.equal(lockedShot1Report.lipSyncAudit?.targets[0]!.segmentIndex, 1);

  // (e) 不能靠元数据自称：frozenMouthMp4 实际嘴部静态，即使回执声称 applied + 高张合度 + 合法 mouthRoi，本机解码必须抓出静态嘴部缺陷
  const fakeAppliedReport = await inspectDecodedFinalCut({
    filePath: frozenPath,
    runId: "run-fake-applied",
    facts: frozenFacts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments: twoShotTimeline,
    speechWords: SAMPLE_WORDS,
    lipSync: makeLipAudit([
      { segmentIndex: 0, status: "applied", startMs: 0, endMs: 3000, activeFrames: 72, protectedFrames: 0, meanSeamL1: 4.0, meanOpenVoicedPx: 8.0, meanOpenSilentPx: 1.0, mouthRoi: CENTER_MOUTH_ROI },
      { segmentIndex: 1, status: "applied", startMs: 3000, endMs: 6000, activeFrames: 72, protectedFrames: 0, meanSeamL1: 4.0, meanOpenVoicedPx: 8.0, meanOpenSilentPx: 1.0, mouthRoi: CENTER_MOUTH_ROI },
    ]),
    constraints: baseLipVisualConstraints,
  });
  assert.equal(fakeAppliedReport.lipSyncAudit?.status, "local_mouth_defect");
  assert.equal(fakeAppliedReport.lipSyncAudit?.canVerifyWithFrames, false);
  assert.ok(fakeAppliedReport.actionableDefects.some(d => d.code === "lip_sync_risk" && d.evidence.includes("decoded_mouth_static_during_speech")));

  // (f) 真实发声动画 talkingMp4 + 全覆盖 applied 回执 + 合法 mouthRoi -> 选出少量发声/相邻停顿代表时点且待有权真帧核验
  const cleanLipReport = await inspectDecodedFinalCut({
    filePath: talkingPath,
    runId: "run-clean-lip",
    facts: talkingFacts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments: twoShotTimeline,
    speechWords: SAMPLE_WORDS,
    effectVerification: fullCoverage(144, [0, 0, 72], [1, 72, 144]),
    lipSync: makeLipAudit([
      { segmentIndex: 0, status: "applied", startMs: 0, endMs: 3000, activeFrames: 72, protectedFrames: 0, meanSeamL1: 5.5, meanOpenVoicedPx: 7.4, meanOpenSilentPx: 1.1, mouthRoi: CENTER_MOUTH_ROI },
      { segmentIndex: 1, status: "applied", startMs: 3000, endMs: 6000, activeFrames: 72, protectedFrames: 0, meanSeamL1: 5.8, meanOpenVoicedPx: 7.1, meanOpenSilentPx: 1.0, mouthRoi: CENTER_MOUTH_ROI },
    ]),
    constraints: baseLipVisualConstraints,
  });
  assert.equal(cleanLipReport.lipSyncAudit?.status, "ready_for_visual_review");
  assert.equal(cleanLipReport.lipSyncAudit?.canVerifyWithFrames, true);
  assert.equal(cleanLipReport.lipSyncAudit?.targets.length, 2);
  assert.ok(cleanLipReport.suggestedInspectTimesMs.length >= 4 && cleanLipReport.suggestedInspectTimesMs.length <= MAX_QC_INSPECT_FRAMES);
  assert.ok(cleanLipReport.actionableDefects.some(d => d.code === "lip_sync_visual_review"));
  assert.equal(cleanLipReport.verificationBoundary.lipSyncCertified, false);
  assert.ok(cleanLipReport.unverifiedChecks.some(u => u.item === "audio_phoneme_audit"));

  // (g) 帧核验门禁：绝不因仅看 1 张无关帧、缺停顿帧、缺第 2 段或存在回退缺陷就标 verified
  const onlyUnrelated = evaluateDeliveryQcFrameVerification({
    report: cleanLipReport,
    currentRunId: "run-clean-lip",
    visualInspectedRunIds: ["run-clean-lip"],
    inspectedFrameTimesMs: [50],
    constraints: baseLipVisualConstraints,
  });
  assert.equal(onlyUnrelated.verified, false);
  assert.equal(onlyUnrelated.reason, "lip_sync_frame_coverage_incomplete");

  const seg0VoicedOnly = evaluateDeliveryQcFrameVerification({
    report: cleanLipReport,
    currentRunId: "run-clean-lip",
    visualInspectedRunIds: ["run-clean-lip"],
    inspectedFrameTimesMs: [cleanLipReport.lipSyncAudit!.targets[0]!.voicedTimeMs!],
    constraints: baseLipVisualConstraints,
  });
  assert.equal(seg0VoicedOnly.verified, false);
  assert.equal(seg0VoicedOnly.reason, "lip_sync_frame_coverage_incomplete");

  const missingSeg1 = evaluateDeliveryQcFrameVerification({
    report: cleanLipReport,
    currentRunId: "run-clean-lip",
    visualInspectedRunIds: ["run-clean-lip"],
    inspectedFrameTimesMs: [
      cleanLipReport.lipSyncAudit!.targets[0]!.voicedTimeMs!,
      cleanLipReport.lipSyncAudit!.targets[0]!.silentTimeMs!,
    ],
    constraints: baseLipVisualConstraints,
  });
  assert.equal(missingSeg1.verified, false);
  assert.deepEqual(missingSeg1.missingSegments, [1]);

  // 即使看全了建议帧，回退报告与静态嘴部报告依然绝不得通过
  const fallbackWithAllFrames = evaluateDeliveryQcFrameVerification({
    report: fallbackReport,
    currentRunId: "run-fallback-lip",
    visualInspectedRunIds: ["run-fallback-lip"],
    inspectedFrameTimesMs: cleanLipReport.suggestedInspectTimesMs,
    constraints: baseLipVisualConstraints,
  });
  assert.equal(fallbackWithAllFrames.verified, false);
  assert.equal(fallbackWithAllFrames.reason, "unresolved_defects");

  // 仅当回执与本机解码均无缺陷且真实抽取帧覆盖全部代表段的发声+相邻停顿时，方可通过帧核验
  const allTargetsCovered = evaluateDeliveryQcFrameVerification({
    report: cleanLipReport,
    currentRunId: "run-clean-lip",
    visualInspectedRunIds: ["run-clean-lip"],
    inspectedFrameTimesMs: cleanLipReport.suggestedInspectTimesMs,
    constraints: baseLipVisualConstraints,
  });
  assert.equal(allTargetsCovered.verified, true);
});

// —— 3. 端到端 ProductionWorker 接入 finishing_qc.lipSync + 嘴部特写真帧 + continuation 防假 verified_with_frames ——

test("端到端真实链路：ProductionWorker 接入 finishing_qc.lipSync 回执，回退/无关单帧拒标 verified_with_frames，完整发声停顿真帧+嘴部特写通过且不承诺音素认证", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "delivery-qc-lip-e2e-"));
  let nowMs = Date.parse("2026-12-20T15:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };

  const talkingPath = path.join(dir, "e2e-talking.mp4");
  const dubMp3Path = path.join(dir, "e2e-dub.mp3");
  const [, dubAudioBytes] = await Promise.all([
    createMouthTestMp4(talkingPath, true, 2),
    createDubSpeechMp3(dubMp3Path),
  ]);
  const talkingBytes = await readFile(talkingPath);
  const talkingTech = await inspectFinalCut(talkingPath, {
    width: 640, height: 360, fps: 24, expectedDurationMs: 6000, expectAudio: true, expectAudibleAudio: true,
  });
  const baseTechJson = JSON.stringify({
    ...JSON.parse(serializeFinishingQcReceipt(talkingTech)),
    effectVerification: fullCoverage(144, [0, 0, 72], [1, 72, 144]),
  });

  // 可控本地渲染桩：向 production_attempt_outputs.detail 写入带或不带真实 finishing_qc.lipSync 的回执。
  let nextLipAudit: PersistedLipSyncAudit | null = null;
  const runScenario = async (opts: {
    userPrompt: string;
    lipAudit: PersistedLipSyncAudit | null;
    inspectMode: "unrelated_one_frame" | "full_representative_frames" | "none";
    localOnly?: boolean;
  }) => {
    const subDir = await mkdtemp(path.join(dir, "case-"));
    nextLipAudit = opts.lipAudit;
    let runtimeRef: AgentRuntime | null = null;

    const { runtime } = await openLipQcRuntime(subDir, clock, liveBlobs => ({
      async submit(input): Promise<ExecutionObservation> {
        return {
          observationId: `obs-sub-${input.attemptId}`,
          attemptId: input.attemptId,
          state: "running",
          providerTaskId: `local-lip-${input.attemptId}`,
          blob: null,
          observedAt: clock(),
          message: null,
          billing: null,
        };
      },
      async query(query): Promise<ExecutionObservation> {
        const rt = runtimeRef!;
        const r = runRow(rt.database, query.runId);
        const stored = liveBlobs.persist(r.owner_id, r.conversation_id, talkingBytes, "video/mp4", 6000);
        const detail = nextLipAudit
          ? enrichFinishingQcReceiptJson(baseTechJson, [], nextLipAudit)
          : baseTechJson;
        recordAttemptOutput(rt.database, clock(), query.attemptId, {
          blobId: stored.id,
          digest: stored.digest,
          exitKind: "completed",
          detail,
        });
        return {
          observationId: `obs-ok-${query.attemptId}`,
          attemptId: query.attemptId,
          state: "succeeded",
          providerTaskId: `local-lip-${query.attemptId}`,
          blob: { id: stored.id, digest: stored.digest, mimeType: "video/mp4" },
          observedAt: clock(),
          message: null,
          billing: null,
        };
      },
      async cancel(query): Promise<ExecutionObservation> {
        return {
          observationId: `obs-can-${query.attemptId}`,
          attemptId: query.attemptId,
          state: "cancelled",
          providerTaskId: null,
          blob: null,
          observedAt: clock(),
          message: null,
          billing: null,
        };
      },
    }));
    runtimeRef = runtime;
    t.after(async () => { await runtime.close(); });

    const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "端到端口型QC" }).conversation;
    if (opts.localOnly) {
      runtime.database.prepare("UPDATE conversations SET media_outbound_policy = 'local_only' WHERE id = ?").run(conv.id);
    }

    // 建作品与输入修订（使用真实 FFmpeg 音视频与 seedMediaArtifact，绝不用假音频占位）
    let workId = "";
    runtime.host.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall("start_work", { title: "口型回看作品" })]),
      (ctx: TranscriptContext) => {
        workId = (parseFrameState(ctx)!.works as { id: string }[])[0]!.id;
        return fauxAssistantMessage("作品已建。");
      },
    ]);
    await runtime.service.sendMessage(ownerId, conv.id, msgInput("创建作品"));
    await waitIdle(runtime, conv.id);

    const ts = clock();
    const srcVideo = seedMediaArtifact(runtime, conv.id, workId, "源视频", talkingBytes, "video/mp4", 6000, ts);
    const dubAudio = seedMediaArtifact(runtime, conv.id, workId, "新配音", dubAudioBytes, "audio/mpeg", 6000, ts, {
      dub: {
        text: "欢迎收看节目，第二部分开始",
        voice: "zh-CN-XiaoxiaoNeural",
        rate: "+0%",
        granularity: "word",
        boundaries: SAMPLE_WORDS.map(w => ({ text: w.text ?? "", offsetMs: w.startMs, durationMs: w.endMs - w.startMs })),
      },
    }, "tool_auxiliary");

    // 真实发送用户完整自动成片+真口型委托，由 Pi 调用 render_project(mixed_concat) 触发本地混合渲染
    let renderRunId = "";
    let firstRenderToolError = "";
    runtime.host.faux!.setResponses([
      () => fauxAssistantMessage([fauxToolCall("render_project", asJsonArgs({
        workId,
        title: "口型成片渲染",
        scope: "按新配音合成两段口型成片",
        purpose: "draft",
        autoQc: true,
        inputSources: [
          { kind: "artifact_revision", artifactId: srcVideo.artifactId, revisionId: srcVideo.revisionId, digest: srcVideo.digest },
          { kind: "artifact_revision", artifactId: dubAudio.artifactId, revisionId: dubAudio.revisionId, digest: dubAudio.digest },
        ],
        reviewInputs: [],
        operations: [{
          operationId: "render-lip",
          outputSlot: "final",
          target: finalVideoTarget(),
          inputs: [
            { kind: "artifact_revision", artifactId: srcVideo.artifactId, revisionId: srcVideo.revisionId, digest: srcVideo.digest },
            { kind: "artifact_revision", artifactId: dubAudio.artifactId, revisionId: dubAudio.revisionId, digest: dubAudio.digest },
          ],
          parameters: {
            format: "mp4",
            width: 640,
            height: 360,
            fps: 24,
            assembly: "mixed_concat",
            segments: [
              { kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 0 },
              { kind: "video", inputSlot: 0, startMs: 3000, durationMs: 3000, originalGain: 0 },
            ],
            segmentIds: ["seg-1", "seg-2"],
            narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
            lipSync: { enabled: true },
          },
        }],
      }))]),
      (ctx: TranscriptContext) => {
        const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
        const txt = res.content.map(b => (b.type === "text" ? b.text : "")).join("");
        if (res.isError) {
          firstRenderToolError = txt;
          return fauxAssistantMessage("渲染工具返回错误。");
        }
        const jsonStart = txt.indexOf("{");
        const parsed = JSON.parse(jsonStart >= 0 ? txt.slice(jsonStart) : txt) as { runId?: string };
        renderRunId = parsed.runId ?? "";
        return fauxAssistantMessage("已提交带新配音的成片渲染。");
      },
    ]);
    await runtime.service.sendMessage(ownerId, conv.id, msgInput(opts.userPrompt));
    await waitIdle(runtime, conv.id);
    assert.equal(firstRenderToolError, "", `render_project 首个 toolResult 错误: ${firstRenderToolError}`);
    if (!renderRunId) {
      const dbRun = runtime.database.prepare(
        "SELECT id FROM production_runs WHERE conversation_id = ? ORDER BY created_seq DESC LIMIT 1",
      ).pluck().get(conv.id) as string | undefined;
      renderRunId = dbRun ?? "";
    }
    assert.ok(renderRunId, "本地混剪渲染 runId 必须生成");

    // 预先挂好 QC 复查回合响应（若被唤醒）
    let observedMouthCrops = 0;
    let observedFrameTimes: number[] = [];
    runtime.host.faux!.setResponses([
      (ctx: TranscriptContext) => {
        const st = parseFrameState(ctx) as {
          activeContinuation?: {
            deliveryQc?: {
              currentArtifactId: string;
              currentRevisionId: string;
              latestReport?: { suggestedInspectTimesMs?: number[] };
            };
          };
        } | null;
        const qc = st?.activeContinuation?.deliveryQc;
        if (!qc || opts.inspectMode === "none") {
          return fauxAssistantMessage("已记录口型回执并如实披露。");
        }
        const times = opts.inspectMode === "unrelated_one_frame"
          ? [50]
          : (qc.latestReport?.suggestedInspectTimesMs ?? [1100, 2400, 4000, 5300]);
        return fauxAssistantMessage([
          fauxToolCall("read_artifact", {
            artifactId: qc.currentArtifactId,
            revisionId: qc.currentRevisionId,
            frameTimesMs: times,
          }),
        ]);
      },
      (ctx: TranscriptContext) => {
        const res = ctx.messages.filter(m => m.role === "toolResult").at(-1)!;
        const texts = res.content.filter(b => b.type === "text").map(b => b.text).join("\n");
        assert.equal(res.isError, false, `read_artifact 失败: ${texts}`);
        observedMouthCrops = (texts.match(/嘴部局部放大/g) ?? []).length;
        const tMatches = [...texts.matchAll(/t=(\d+)ms \[/g)].map(m => Number(m[1]));
        observedFrameTimes = [...new Set(tMatches)];
        return fauxAssistantMessage("已完成复核并如实披露（未做音素认证）。");
      },
    ]);

    // 执行 worker poll：submit -> query + enrichDeliveryQcBeforeObserve -> observe + enqueueDeliveryQcOnRunTerminal
    await runtime.worker!.pollOnce();
    await runtime.worker!.pollOnce();
    await waitIdle(runtime, conv.id);

    const att = attemptsFor(runtime.database, renderRunId).at(-1)!;
    const receipt = parseFinishingQcReceipt(attemptOutput(runtime.database, att.id)?.detail)!;
    const cont = getContinuationForRun(runtime.database, renderRunId);
    const localQcCont = (receipt.localQcContinuation as { delegation_json?: string } | undefined)?.delegation_json
      ? (JSON.parse((receipt.localQcContinuation as { delegation_json: string }).delegation_json) as ContinuationDelegationPayload).deliveryQc
      : cont
        ? (JSON.parse(cont.delegation_json) as ContinuationDelegationPayload).deliveryQc
        : undefined;
    const notices = runtime.database.prepare(
      "SELECT text FROM messages WHERE conversation_id = ? AND role = 'system_notice' ORDER BY created_seq ASC",
    ).all(conv.id) as { text: string }[];

    return { receipt, qc: localQcCont, observedMouthCrops, observedFrameTimes, notices };
  };

  const fullAppliedAudit = makeLipAudit([
    { segmentIndex: 0, status: "applied", startMs: 0, endMs: 3000, activeFrames: 72, protectedFrames: 0, meanSeamL1: 5.5, meanOpenVoicedPx: 7.4, meanOpenSilentPx: 1.1, mouthRoi: CENTER_MOUTH_ROI_640 },
    { segmentIndex: 1, status: "applied", startMs: 3000, endMs: 6000, activeFrames: 72, protectedFrames: 0, meanSeamL1: 5.8, meanOpenVoicedPx: 7.1, meanOpenSilentPx: 1.0, mouthRoi: CENTER_MOUTH_ROI_640 },
  ]);
  const fallbackAudit = makeLipAudit([
    { segmentIndex: 0, status: "fallback_original", startMs: 0, endMs: 3000, activeFrames: 0, protectedFrames: 72, reasonCode: "NO_FACE" },
    { segmentIndex: 1, status: "applied", startMs: 3000, endMs: 6000, activeFrames: 72, protectedFrames: 0, meanSeamL1: 5.8, meanOpenVoicedPx: 7.1, meanOpenSilentPx: 1.0, mouthRoi: CENTER_MOUTH_ROI_640 },
  ]);

  // 场景 A：明确委托真口型 + 实际回执含回退，即使本版看 1 张无关帧也不得标 verified_with_frames
  const caseFallback = await runScenario({
    userPrompt: "全权委托你剪成完整成片，按新配音修正主角口型，交付前自己回看并核查口型",
    lipAudit: fallbackAudit,
    inspectMode: "unrelated_one_frame",
  });
  assert.equal(caseFallback.receipt.ok, false, "回退阻断必须同步降级 finishing_qc.ok=false");
  assert.equal(caseFallback.receipt.deliveryQc?.lipSyncAudit?.status, "fallback_or_partial");
  assert.notEqual(caseFallback.qc?.status, "verified_with_frames", "回退时即使看了无关一帧也绝不可标 verified_with_frames");
  assert.equal(caseFallback.qc?.status, "delivered_with_disclosures");

  // 场景 B：明确委托真口型 + 干净 applied 回执，但模型本版只看 1 张无关帧 -> 拒标 verified_with_frames
  const caseOneUnrelated = await runScenario({
    userPrompt: "全权委托你剪成完整成片，按新配音修正主角口型，交付前自己回看并核查口型",
    lipAudit: fullAppliedAudit,
    inspectMode: "unrelated_one_frame",
  });
  assert.equal(caseOneUnrelated.receipt.deliveryQc?.lipSyncAudit?.status, "ready_for_visual_review");
  assert.notEqual(caseOneUnrelated.qc?.status, "verified_with_frames", "仅看无关一帧不得标 verified_with_frames");
  assert.equal(caseOneUnrelated.qc?.status, "delivered_with_disclosures");
  assert.equal(caseOneUnrelated.qc?.stopReason, "lip_sync_frame_coverage_incomplete");

  // 场景 C：明确委托真口型 + 干净 applied 回执 + 看齐发声/停顿代表真帧与嘴部特写 -> verified_with_frames 且不承诺音素认证
  const caseFullVerified = await runScenario({
    userPrompt: "全权委托你剪成完整成片，按新配音修正主角口型，交付前自己回看并核查口型",
    lipAudit: fullAppliedAudit,
    inspectMode: "full_representative_frames",
  });
  assert.equal(caseFullVerified.qc?.status, "verified_with_frames", "完整核验代表发声/停顿真帧与嘴部特写后方可标 verified_with_frames");
  assert.ok(caseFullVerified.observedMouthCrops >= 4, "获授权口型复核必须提供真实成片嘴部局部放大特写");
  assert.equal(caseFullVerified.receipt.deliveryQc?.verificationBoundary.lipSyncCertified, false, "绝不可承诺音素/唇音认证");
  assert.equal(caseFullVerified.receipt.deliveryQc?.verificationBoundary.audioAuditedByModel, false);

  // 场景 D：明确委托真口型 + 禁外发（结构化 local_only） -> 零像素外发，不得标 verified_with_frames 或 verified_local_clean，如实披露
  const caseOutboundRestricted = await runScenario({
    userPrompt: "全权委托你剪成完整成片，按新配音修正主角口型，仅本地处理不要外发画面",
    lipAudit: fullAppliedAudit,
    inspectMode: "full_representative_frames",
    localOnly: true,
  });
  assert.equal(caseOutboundRestricted.observedMouthCrops, 0, "禁外发时绝不得外发任何画面帧或嘴部特写");
  assert.equal(caseOutboundRestricted.receipt.deliveryQc?.lipSyncAudit?.status, "local_only_no_visual_auth");
  assert.equal(caseOutboundRestricted.qc?.status, "delivered_with_disclosures", "禁外发不得标 verified_with_frames 或 verified_local_clean");
  assert.ok(
    caseOutboundRestricted.notices.some(n => n.text.includes("未做音素认证") || n.text.includes("禁外发")),
    "禁外发必须向用户明确披露未送审视觉帧且未做音素认证",
  );
});

// —— 4. 独立核验 readAuthorizedQcArtifactFrames 嘴部特写与禁外发硬边界 ——

test("readAuthorizedQcArtifactFrames 仅在获授权且存在口型目标时附带嘴部特写，禁外发时零像素返回", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "delivery-qc-mouth-crop-"));
  let nowMs = Date.parse("2026-12-20T16:00:00.000Z");
  const clock = () => { nowMs += 1000; return new Date(nowMs).toISOString(); };
  const { runtime, blobs } = await openLipQcRuntime(dir, clock);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const talkingPath = path.join(dir, "crop-talking.mp4");
  await createMouthTestMp4(talkingPath, true);
  const bytes = await readFile(talkingPath);
  const conv = runtime.service.createConversation(ownerId, { commandId: cmd(), title: "嘴部特写守卫" }).conversation;
  const blob = blobs.persist(ownerId, conv.id, bytes, "video/mp4", 6000);
  const ts = clock();
  const artId = "art-crop-test";
  const revId = "rev-crop-test";
  const contentJson = JSON.stringify({ format: "media", blobId: blob.id, mimeType: "video/mp4", durationMs: 6000 });
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,?,1,1,?,?)",
  ).run(artId, conv.id, ownerId, "成片", "video", revId, ts, ts);
  runtime.database.prepare(
    "INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,origin_kind,digest,content_json,creation_binding_json,created_at) VALUES(?,?,1,NULL,'tool_auxiliary',?,?,NULL,?)",
  ).run(revId, artId, createHash("sha256").update(contentJson).digest("hex"), contentJson, ts);
  runtime.database.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES(?,?)").run(revId, blob.id);

  const sampleTargets = [{
    segmentIndex: 0,
    startMs: 0,
    endMs: 3000,
    status: "applied" as const,
    mouthRoi: CENTER_MOUTH_ROI,
    voicedTimeMs: 1100,
    silentTimeMs: 2400,
    voicedWindows: [{ startMs: 400, endMs: 1800 }],
    silentWindows: [{ startMs: 1800, endMs: 3200 }],
    requiresSilentFrame: true,
  }];

  const allowedRes = await readAuthorizedQcArtifactFrames({
    db: runtime.database,
    blobs,
    ownerId,
    conversationId: conv.id,
    artifactId: artId,
    revisionId: revId,
    frameTimesMs: [1100, 2400],
    lipSyncTargets: sampleTargets,
    constraints: {
      visualFramesAllowed: true,
      transcriptAllowed: false,
      outboundRestricted: false,
      explicitVisualReviewRequested: true,
      explicitLipSyncRequested: true,
      ambiguousVisualTime: false,
      allowedFrameTimesMs: [],
      allowedFrameRangesMs: [],
      forbidsLocalCheck: false,
      watchOnly: false,
      confirmFirst: false,
      preserveOriginalAudio: false,
      lockedShotIndices: [],
      lockedRangesMs: [],
      lockedSegmentIds: [],
      reason: "测试授权",
    },
  });
  assert.equal(allowedRes.framesSent, true);
  assert.deepEqual(allowedRes.inspectedTimesMs, [1100, 2400]);
  assert.equal(allowedRes.mouthCropsSent, 2);
  assert.deepEqual(allowedRes.preparedFrameTimesMs, [1100, null, 2400, null]);
  const allowedText = allowedRes.content.filter(b => b.type === "text").map(b => b.text).join("\n");
  assert.ok(allowedText.includes("口型核查·发声帧/seg#0"));
  assert.ok(allowedText.includes("口型核查·相邻停顿帧/seg#0"));
  assert.ok(allowedText.includes("嘴部局部放大"));

  const blockedRes = await readAuthorizedQcArtifactFrames({
    db: runtime.database,
    blobs,
    ownerId,
    conversationId: conv.id,
    artifactId: artId,
    revisionId: revId,
    frameTimesMs: [1100, 2400],
    lipSyncTargets: sampleTargets,
    constraints: {
      visualFramesAllowed: false,
      transcriptAllowed: false,
      outboundRestricted: true,
      explicitVisualReviewRequested: true,
      explicitLipSyncRequested: true,
      ambiguousVisualTime: false,
      allowedFrameTimesMs: [],
      allowedFrameRangesMs: [],
      forbidsLocalCheck: false,
      watchOnly: false,
      confirmFirst: false,
      preserveOriginalAudio: false,
      lockedShotIndices: [],
      lockedRangesMs: [],
      lockedSegmentIds: [],
      reason: "禁外发",
    },
  });
  assert.equal(blockedRes.framesSent, false);
  assert.deepEqual(blockedRes.inspectedTimesMs, []);
  assert.equal(blockedRes.content.filter(b => b.type === "image").length, 0);

  // 普通无口型调用（不传 lipSyncTargets）：严格保持每时刻 1 张图，不附带嘴部特写
  const plainRes = await readAuthorizedQcArtifactFrames({
    db: runtime.database,
    blobs,
    ownerId,
    conversationId: conv.id,
    artifactId: artId,
    revisionId: revId,
    frameTimesMs: [1100, 2400],
    constraints: {
      visualFramesAllowed: true,
      transcriptAllowed: false,
      outboundRestricted: false,
      explicitVisualReviewRequested: true,
      ambiguousVisualTime: false,
      allowedFrameTimesMs: [],
      allowedFrameRangesMs: [],
      forbidsLocalCheck: false,
      watchOnly: false,
      confirmFirst: false,
      preserveOriginalAudio: false,
      lockedShotIndices: [],
      lockedRangesMs: [],
      lockedSegmentIds: [],
      reason: "普通无口型查看",
    },
  });
  assert.equal(plainRes.framesSent, true);
  assert.equal(plainRes.content.filter(b => b.type === "image").length, 2);
  assert.equal(plainRes.mouthCropsSent, undefined);

  // 无 mouthRoi 时严禁回退中央框或假装裁出嘴部特写
  const noRoiRes = await readAuthorizedQcArtifactFrames({
    db: runtime.database,
    blobs,
    ownerId,
    conversationId: conv.id,
    artifactId: artId,
    revisionId: revId,
    frameTimesMs: [1100, 2400],
    lipSyncTargets: [{
      segmentIndex: 0,
      startMs: 0,
      endMs: 3000,
      status: "applied",
      mouthRoiMissing: true,
      voicedTimeMs: 1100,
      silentTimeMs: 2400,
      voicedWindows: [{ startMs: 400, endMs: 1800 }],
      silentWindows: [{ startMs: 1800, endMs: 3200 }],
      requiresSilentFrame: true,
    }],
    constraints: {
      visualFramesAllowed: true,
      transcriptAllowed: false,
      outboundRestricted: false,
      explicitVisualReviewRequested: true,
      explicitLipSyncRequested: true,
      ambiguousVisualTime: false,
      allowedFrameTimesMs: [],
      allowedFrameRangesMs: [],
      forbidsLocalCheck: false,
      watchOnly: false,
      confirmFirst: false,
      preserveOriginalAudio: false,
      lockedShotIndices: [],
      lockedRangesMs: [],
      lockedSegmentIds: [],
      reason: "测试缺 mouthRoi 不假装看过嘴",
    },
  });
  assert.equal(noRoiRes.framesSent, true);
  assert.equal(noRoiRes.mouthCropsSent, 0, "无 mouthRoi 绝不可回退中央框假裁嘴部特写");
  assert.equal(noRoiRes.content.filter(b => b.type === "image").length, 2, "仅返回全帧，不含假嘴部特写");
  const noRoiText = noRoiRes.content.filter(b => b.type === "text").map(b => b.text).join("\n");
  assert.ok(noRoiText.includes("缺少合法 mouthRoi"), "必须明确标注缺少合法 mouthRoi 且未裁嘴部特写");
});

// —— 5. 短测：偏心人物按实际 mouthRoi 精准取样（抗中央/字幕闪烁干扰）与缺框/越界框拒标已核 ——

test("偏心人物按真实 mouthRoi 取样不受中央与底部字幕干扰，无区域或越界 mouthRoi 严禁假装看过嘴", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "delivery-qc-offcenter-roi-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const offTalkingPath = path.join(dir, "offcenter-talking.mp4");
  const offStaticPath = path.join(dir, "offcenter-static.mp4");
  await Promise.all([
    createOffCenterMouthTestMp4(offTalkingPath, true),
    createOffCenterMouthTestMp4(offStaticPath, false),
  ]);
  const [talkFacts, staticFacts] = await Promise.all([
    probeVideoFile(offTalkingPath),
    probeVideoFile(offStaticPath),
  ]);

  const singleShot = [
    { shotIndex: 1, segmentId: "seg-1", kind: "video" as const, timelineStartMs: 0, timelineEndMs: 4000, durationMs: 4000, inputSlot: 0, sourceStartMs: 0, originalGain: 0, sourceHasAudio: true },
  ];
  const words: DeliveryQcSpeechWord[] = [
    { text: "偏心", startMs: 400, endMs: 1050 },
    { text: "说话", startMs: 1100, endMs: 1800 },
  ];
  const constraints = {
    visualFramesAllowed: true,
    transcriptAllowed: false,
    outboundRestricted: false,
    explicitVisualReviewRequested: true,
    explicitLipSyncRequested: true,
    ambiguousVisualTime: false,
    allowedFrameTimesMs: [],
    allowedFrameRangesMs: [],
    forbidsLocalCheck: false,
    watchOnly: false,
    confirmFirst: false,
    preserveOriginalAudio: false,
    lockedShotIndices: [],
    lockedRangesMs: [],
    lockedSegmentIds: [],
    reason: "偏心人物嘴部核验",
  };

  // (1) 偏心人物真实张合：按左侧 mouthRoi 解码通过并准备视觉复核
  const offTalkReport = await inspectDecodedFinalCut({
    filePath: offTalkingPath,
    runId: "run-off-talk",
    facts: talkFacts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments: singleShot,
    speechWords: words,
    effectVerification: fullCoverage(96, [0, 0, 96]),
    lipSync: makeLipAudit([
      { segmentIndex: 0, status: "applied", startMs: 0, endMs: 4000, activeFrames: 96, protectedFrames: 0, meanSeamL1: 5.0, meanOpenVoicedPx: 7.0, meanOpenSilentPx: 1.0, mouthRoi: OFFCENTER_MOUTH_ROI },
    ]),
    constraints,
  });
  assert.equal(offTalkReport.lipSyncAudit?.status, "ready_for_visual_review");
  assert.equal(offTalkReport.lipSyncAudit?.canVerifyWithFrames, true);
  assert.deepEqual(offTalkReport.lipSyncAudit?.targets[0]?.mouthRoi, OFFCENTER_MOUTH_ROI);
  assert.ok((offTalkReport.lipSyncAudit?.targets[0]?.localMouthVoicedVsSilentMad ?? 0) >= 2, "偏心嘴部真帧发声/停顿差值必须来自左侧嘴部");

  // (2) 偏心人物嘴部静止，同时中央和底部字幕剧烈闪烁：按左侧 mouthRoi 解码必须精准抓出静态嘴部（绝不被中央/字幕闪烁骗过）
  const offStaticReport = await inspectDecodedFinalCut({
    filePath: offStaticPath,
    runId: "run-off-static",
    facts: staticFacts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments: singleShot,
    speechWords: words,
    lipSync: makeLipAudit([
      { segmentIndex: 0, status: "applied", startMs: 0, endMs: 4000, activeFrames: 48, protectedFrames: 0, meanSeamL1: 5.0, meanOpenVoicedPx: 7.0, meanOpenSilentPx: 1.0, mouthRoi: OFFCENTER_MOUTH_ROI },
    ]),
    constraints,
  });
  assert.equal(offStaticReport.lipSyncAudit?.status, "local_mouth_defect");
  assert.equal(offStaticReport.lipSyncAudit?.canVerifyWithFrames, false);
  assert.ok(
    offStaticReport.actionableDefects.some(d => d.code === "lip_sync_risk" && d.evidence.includes("decoded_mouth_static_during_speech")),
    "偏心静态嘴部绝不可被画面中央或字幕闪烁误判为嘴部在动",
  );

  // (3) 无 mouthRoi（缺框）：严禁假装看过嘴，不得标可帧验证
  const noRoiReport = await inspectDecodedFinalCut({
    filePath: offTalkingPath,
    runId: "run-no-roi",
    facts: talkFacts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments: singleShot,
    speechWords: words,
    lipSync: makeLipAudit([
      { segmentIndex: 0, status: "applied", startMs: 0, endMs: 4000, activeFrames: 48, protectedFrames: 0, meanSeamL1: 5.0, meanOpenVoicedPx: 7.0, meanOpenSilentPx: 1.0 },
    ]),
    constraints,
  });
  assert.equal(noRoiReport.lipSyncAudit?.status, "mouth_roi_missing");
  assert.equal(noRoiReport.lipSyncAudit?.canVerifyWithFrames, false);
  assert.equal(noRoiReport.lipSyncAudit?.targets[0]?.mouthRoiMissing, true);
  assert.equal(noRoiReport.lipSyncAudit?.targets[0]?.localMouthVoicedVsSilentMad, null);
  assert.ok(noRoiReport.actionableDefects.some(d => d.code === "lip_sync_risk" && d.evidence.includes("lip_sync_mouth_roi_missing")));
  const noRoiEval = evaluateDeliveryQcFrameVerification({
    report: noRoiReport,
    currentRunId: "run-no-roi",
    visualInspectedRunIds: ["run-no-roi"],
    inspectedFrameTimesMs: noRoiReport.suggestedInspectTimesMs,
    constraints,
  });
  assert.equal(noRoiEval.verified, false, "缺 mouthRoi 即使抽取建议时刻全帧也绝不得标 verified");

  // (4) 越界 mouthRoi（超出 320x180）：合法性校验必须拒绝并标记 lip_sync_mouth_roi_invalid
  const invalidRoiReport = await inspectDecodedFinalCut({
    filePath: offTalkingPath,
    runId: "run-invalid-roi",
    facts: talkFacts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments: singleShot,
    speechWords: words,
    lipSync: makeLipAudit([
      { segmentIndex: 0, status: "applied", startMs: 0, endMs: 4000, activeFrames: 48, protectedFrames: 0, mouthRoi: { x: 280, y: 150, width: 80, height: 60 } },
    ]),
    constraints,
  });
  assert.equal(invalidRoiReport.lipSyncAudit?.status, "mouth_roi_missing");
  assert.equal(invalidRoiReport.lipSyncAudit?.canVerifyWithFrames, false);
  assert.ok(invalidRoiReport.actionableDefects.some(d => d.code === "lip_sync_risk" && d.evidence.includes("lip_sync_mouth_roi_invalid")));
});

test("W3 组合反例：口型发声/停顿对通过后绝不提前 return 绕过上次返修区与跨镜身份复查，超 6 帧上限分批补采且不宣称口型已认证", () => {
  const constraints = {
    visualFramesAllowed: true,
    transcriptAllowed: false,
    outboundRestricted: false,
    explicitVisualReviewRequested: true,
    explicitLipSyncRequested: true,
    ambiguousVisualTime: false,
    allowedFrameTimesMs: [],
    allowedFrameRangesMs: [],
    forbidsLocalCheck: false,
    watchOnly: false,
    confirmFirst: false,
    preserveOriginalAudio: false,
    lockedShotIndices: [],
    lockedRangesMs: [],
    lockedSegmentIds: [],
    reason: "test",
  };

  const makeLipReport = (runId: string, segCount: 2 | 3, durationMs: number): DeliveryQcReport => {
    const targets = Array.from({ length: segCount }, (_, i) => ({
      segmentIndex: i,
      startMs: i * 3000,
      endMs: (i + 1) * 3000,
      status: "applied" as const,
      mouthRoi: CENTER_MOUTH_ROI,
      voicedTimeMs: i * 3000 + 1100,
      silentTimeMs: i * 3000 + 2400,
      voicedWindows: [{ startMs: i * 3000 + 400, endMs: i * 3000 + 1800 }],
      silentWindows: [{ startMs: i * 3000 + 1900, endMs: i * 3000 + 2900 }],
      requiresSilentFrame: true,
    }));
    const lastShotStart = segCount * 3000;
    return {
      version: 1,
      checkedAt: "2026-12-21T10:00:00.000Z",
      runId,
      durationMs,
      defects: [{
        code: "lip_sync_visual_review",
        severity: "warning",
        confidence: "low",
        fixability: "visual_review_needed",
        startMs: 0,
        endMs: durationMs,
        message: "需核查口型代表帧",
        evidence: "authorized_lip_sync_visual_review",
      }],
      actionableDefects: [{
        code: "lip_sync_visual_review",
        severity: "warning",
        confidence: "low",
        fixability: "visual_review_needed",
        startMs: 0,
        endMs: durationMs,
        message: "需核查口型代表帧",
        evidence: "authorized_lip_sync_visual_review",
      }],
      blockedDefects: [],
      defectSignature: "",
      unverifiedChecks: [{ item: "audio_phoneme_audit", reason: "未听审音频，未做音素认证" }],
      verificationBoundary: {
        decodedLocally: true, framesSentToModel: false, inspectedFrameTimesMs: [],
        audioAuditedByModel: false, lipSyncCertified: false, canClaimFullyVerified: false, note: "不承诺口型认证",
      },
      suggestedInspectTimesMs: targets.flatMap(t => [t.voicedTimeMs, t.silentTimeMs]).slice(0, MAX_QC_INSPECT_FRAMES),
      identityReviewTargets: [
        { shotIndex: 1, segmentId: "seg-1", startMs: 0, endMs: 3000, representativeTimeMs: 1500 },
        { shotIndex: 2, segmentId: "seg-2", startMs: 3000, endMs: 6000, representativeTimeMs: 4500 },
        { shotIndex: segCount + 1, segmentId: `seg-${segCount + 1}`, startMs: lastShotStart, endMs: durationMs, representativeTimeMs: Math.round((lastShotStart + durationMs) / 2), isLast: true },
      ],
      lipSyncAudit: {
        active: true,
        explicitlyRequested: true,
        receiptPresent: true,
        receiptAuthorized: true,
        status: "ready_for_visual_review",
        canVerifyWithFrames: true,
        totalSegments: segCount,
        appliedSegments: segCount,
        fallbackRanges: [],
        uncoveredRanges: [],
        targets,
        disclosureNote: "未做音素认证",
      },
      summary: "待口型与跨镜复核",
    };
  };

  // (1) 口型 2 段发声+停顿全覆盖，但漏掉第 3 镜上次返修区 [7000,9000] -> 严禁提前 return verified=true
  const report3Shot = makeLipReport("run-combo-3shot", 2, 9000);
  const missPatched = evaluateDeliveryQcFrameVerification({
    report: report3Shot,
    currentRunId: "run-combo-3shot",
    visualInspectedRunIds: ["run-combo-3shot"],
    inspectedFrameTimesMs: [1100, 2400, 4000, 5300],
    constraints,
    priorPatchedDefectRanges: [{ startMs: 7000, endMs: 9000 }],
  });
  assert.equal(missPatched.verified, false, "口型通过不得提前 return 绕过上次返修区");
  assert.equal(missPatched.reason, "patched_defect_frame_coverage_incomplete");
  assert.deepEqual(missPatched.suggestedMissingTimesMs, [8000]);

  // (2) 无上次返修区，但漏掉第 3 镜无对白镜的身份代表点 [6000,9000] -> 同样不得提前 return
  const missIdentity = evaluateDeliveryQcFrameVerification({
    report: report3Shot,
    currentRunId: "run-combo-3shot",
    visualInspectedRunIds: ["run-combo-3shot"],
    inspectedFrameTimesMs: [1100, 2400, 4000, 5300],
    constraints,
  });
  assert.equal(missIdentity.verified, false, "口型通过不得提前 return 绕过跨镜身份代表点");
  assert.equal(missIdentity.reason, "identity_frame_coverage_incomplete");
  assert.deepEqual(missIdentity.missingIdentityShots, [3]);
  assert.deepEqual(missIdentity.suggestedMissingTimesMs, [7500]);

  // (3) 补齐第 3 镜真帧 [8000] 后三者共同满足 -> verified=true，且绝不宣称口型已认证
  const allJointOk = evaluateDeliveryQcFrameVerification({
    report: report3Shot,
    currentRunId: "run-combo-3shot",
    visualInspectedRunIds: ["run-combo-3shot"],
    inspectedFrameTimesMs: [1100, 2400, 4000, 5300, 8000],
    constraints,
    priorPatchedDefectRanges: [{ startMs: 7000, endMs: 9000 }],
  });
  assert.equal(allJointOk.verified, true, "口型发声/停顿对 + 上次返修区 + 跨镜身份共同满足后方可通过");
  assert.equal(report3Shot.verificationBoundary.lipSyncCertified, false, "绝不可宣称口型已认证");

  // (4) 超 6 帧总缺口（3 段口型 6 帧 + 第 4 镜返修 1 帧 = 7 帧）：首批严守 6 帧上限，补采仅建议第 7 帧
  const report7Need = makeLipReport("run-combo-7need", 3, 12_000);
  const firstBatch = planDeliveryQcInspectTimes({
    report: report7Need,
    constraints,
    priorPatchedDefectRanges: [{ startMs: 9500, endMs: 11_500 }],
  });
  assert.equal(firstBatch.recommendedTimesMs.length, MAX_QC_INSPECT_FRAMES, "单次建议严守 6 帧上限不盲加");
  assert.equal(firstBatch.uncoveredAfterBudget, true, "超 6 帧缺口须如实标 uncoveredAfterBudget");
  const secondBatch = planDeliveryQcInspectTimes({
    report: report7Need,
    constraints,
    priorPatchedDefectRanges: [{ startMs: 9500, endMs: 11_500 }],
    alreadyInspectedTimesMs: firstBatch.recommendedTimesMs,
  });
  assert.deepEqual(secondBatch.recommendedTimesMs, [10_500], "补采规划仅给出尚未覆盖的第 7 帧");
  assert.equal(secondBatch.uncoveredAfterBudget, false);
});
