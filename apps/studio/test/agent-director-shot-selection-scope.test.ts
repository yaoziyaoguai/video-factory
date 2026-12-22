import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import type {
  InputRef,
  MediaContent,
  MixedConcatSegments,
  SpeechBoundary,
} from "../src/shared/agent/generated/contracts.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { getArtifactRow, insertRevision, MIXED_CATALOG_KEY } from "../src/server/agent/artifact-store.js";
import type { AgentRuntime } from "../src/server/agent/assembly.js";
import {
  emptyReferences,
  insertMessage,
  insertQueuedRequest,
  nextQueueSeq,
  nextSeq,
} from "../src/server/agent/conversation-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { AgentToolError } from "../src/server/agent/errors.js";
import { mixedRenderCatalogEntry } from "../src/server/agent/media-config.js";
import { buildAgentTools, BusinessTools } from "../src/server/agent/pi-tools.js";
import {
  resolveTurnMediaOutboundGate,
  runLocalMediaReview,
  type ReviewMediaInput,
  type ReviewMediaResult,
} from "../src/server/agent/director/media-review.js";
import {
  auditMixedCutSelection,
  clearShotSelectionMemoryCaches,
  inspectShotCandidates,
  presentLowResContinuationMedia,
  recordVisualReadReceipt,
  resolveContinuationVisualAuth,
  resolveWorkSelectionBaseline,
  validateShotDecisions,
} from "../src/server/agent/director/shot-selection.js";
import {
  readWorkDirectorMemoryRow,
  readWorkDirectorView,
  upsertWorkDirectorMemory,
} from "../src/server/agent/director/work-memory.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const runExec = promisify(execFile);
type RevisionMediaRef = Extract<InputRef, { kind: "artifact_revision" }>;

async function makePng(outFile: string, color: string): Promise<Buffer> {
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=${color}:s=320x180:d=0.1`,
    "-frames:v", "1", outFile,
  ]);
  return readFile(outFile);
}

async function makeVideo(outFile: string, color: string, durationSec: number, withAudio = true): Promise<Buffer> {
  const args = [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=${color}:s=320x180:r=24:d=${durationSec}`,
    ...(withAudio ? ["-f", "lavfi", "-i", `sine=frequency=440:duration=${durationSec}`] : []),
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast",
    ...(withAudio ? ["-c:a", "aac", "-shortest"] : ["-an"]),
    outFile,
  ];
  await runExec("ffmpeg", args);
  return readFile(outFile);
}

function createRunningTurn(
  runtime: AgentRuntime,
  ownerId: string,
  conversationId: string,
  text: string,
  now: string,
  mediaOutboundPolicy: "allow_bound_model" | "local_only" = "allow_bound_model",
): { ctx: RequestContext; messageId: string } {
  const db = runtime.database;
  const messageId = newAgentId("msg");
  const requestId = newAgentId("req");
  insertMessage(db, now, {
    id: messageId,
    ownerId,
    conversationId,
    requestId,
    role: "user",
    kind: "chat",
    state: "completed",
    text,
    references: emptyReferences(),
    target: null,
    createdSeq: nextSeq(db, "messages", conversationId),
  });
  insertQueuedRequest(db, now, {
    id: requestId,
    ownerId,
    conversationId,
    commandId: newAgentId("cmd"),
    messageId,
    text,
    target: null,
    skillId: null,
    modelId: null,
    queueSeq: nextQueueSeq(db, conversationId),
    mediaOutboundPolicy,
  });
  db.prepare("UPDATE requests SET state='running', execution_epoch=1 WHERE id=?").run(requestId);
  return {
    messageId,
    ctx: {
      actorId: ownerId,
      conversationId,
      requestId,
      executionEpoch: 1,
      actionSourceMessageId: messageId,
      target: null,
      toolCallId: newAgentId("tc"),
    } as unknown as RequestContext,
  };
}

function seedMedia(
  runtime: AgentRuntime,
  ownerId: string,
  conversationId: string,
  workId: string,
  title: string,
  bytes: Buffer,
  mimeType: "video/mp4" | "image/png",
  durationMs: number | null,
  now: string,
  options: { dubText?: string; dubBoundaries?: SpeechBoundary[] } = {},
): { artifactId: string; revisionId: string; blobId: string; digest: string; blobDigest: string; ref: RevisionMediaRef } {
  const blobs = runtime.production!.blobs;
  const blob = blobs.persist(ownerId, conversationId, bytes, mimeType, durationMs);
  const kind = mimeType.startsWith("image/") ? "image" : "video";
  const artifactId = newAgentId("art");
  runtime.database.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?)`,
  ).run(artifactId, conversationId, ownerId, title, kind, workId, nextSeq(runtime.database, "artifacts", conversationId), now, now);
  const artifact = getArtifactRow(runtime.database, ownerId, artifactId)!;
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
  const rev = insertRevision(runtime.database, now, artifact, null, { title, kind, content }, null, "user_upload");
  runtime.database.prepare("INSERT OR IGNORE INTO revision_blob_links(revision_id, blob_id) VALUES (?, ?)").run(rev.id, blob.id);
  return {
    artifactId,
    revisionId: rev.id,
    blobId: blob.id,
    digest: rev.digest,
    blobDigest: blob.digest,
    ref: { kind: "artifact_revision", artifactId, revisionId: rev.id, digest: rev.digest },
  };
}

function seedScriptRevisions(
  runtime: AgentRuntime,
  ownerId: string,
  conversationId: string,
  workId: string,
  oldText: string,
  currentText: string,
  now: () => string,
): void {
  const artifactId = newAgentId("art");
  const t1 = now();
  runtime.database.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES (?, ?, ?, '口播脚本', 'script', ?, NULL, 0, ?, ?, ?)`,
  ).run(artifactId, conversationId, ownerId, workId, nextSeq(runtime.database, "artifacts", conversationId), t1, t1);
  const art = getArtifactRow(runtime.database, ownerId, artifactId)!;
  const oldRev = insertRevision(
    runtime.database,
    t1,
    art,
    null,
    { title: "口播脚本", kind: "script", content: { format: "markdown", text: oldText } },
    null,
    "delivered",
  );
  const t2 = now();
  const art2 = getArtifactRow(runtime.database, ownerId, artifactId)!;
  insertRevision(
    runtime.database,
    t2,
    art2,
    oldRev.id,
    { title: "口播脚本", kind: "script", content: { format: "markdown", text: currentText } },
    null,
    "delivered",
  );
}

function makeWords(clauses: string[], startMs: number, stepMs = 300): SpeechBoundary[] {
  let cursor = startMs;
  return clauses.map(text => {
    const w = { text, offsetMs: cursor, durationMs: stepMs - 40 };
    cursor += stepMs;
    return w;
  });
}

test("Phase2-1. 异窗交换、同窗双向、跨标签改判、单纯重看不算、用途隔离、33+ 压缩与重启、移窗/空引用/锁点", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-n1-p2-win-"));
  let tick = 0;
  const now = () => new Date(Date.parse("2026-04-03T00:00:00.000Z") + (++tick) * 1000).toISOString();
  let runtime: AgentRuntime | null = await buildLocalRuntime(dir);
  t.after(async () => {
    clearShotSelectionMemoryCaches();
    await runtime?.close();
    await rm(dir, { recursive: true, force: true });
  });

  const owner = "u-p2-win";
  const convId = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "分窗与改判" }).conversation.id;
  const work = createWork(runtime.database, now(), { ownerId: owner, conversationId: convId }, "分窗作品");
  const authText = "请看画面和参考图核对人物服装，选对人的镜头混剪成片，别选错人。";
  const turn = createRunningTurn(runtime, owner, convId, authText, now());
  const blobs = runtime.production!.blobs;

  const refPng = await makePng(path.join(dir, "ref1.png"), "0x1d4ed8");
  seedMedia(runtime, owner, convId, work.id, "参考图1", refPng, "image/png", null, now());
  const clipA = seedMedia(runtime, owner, convId, work.id, "素材A", Buffer.from("video-clip-a-6s"), "video/mp4", 6000, now());
  const clipSingle = seedMedia(runtime, owner, convId, work.id, "素材单点", Buffer.from("video-clip-single-6s"), "video/mp4", 6000, now());

  const rcptA = recordVisualReadReceipt(runtime.database, blobs, now(), turn.ctx, {
    workId: work.id,
    artifactId: clipA.artifactId,
    revisionId: clipA.revisionId,
    revisionNumber: 1,
    blobId: clipA.blobId,
    blobDigest: clipA.blobDigest,
    mediaKind: "video",
    sampledFrames: [
      { timeMs: 1000, role: "head", reason: "前窗帧", frameDigest: "fd_a_1000", width: 320, height: 180, bytes: 800 },
      { timeMs: 4500, role: "tail", reason: "后窗帧", frameDigest: "fd_a_4500", width: 320, height: 180, bytes: 800 },
    ],
    authorizedRangesMs: null,
    durationMs: 6000,
    hasAudio: false,
    usage: "shot_selection",
  });

  const saveDecision = (
    item: Parameters<typeof validateShotDecisions>[5][number],
    mode: "merge" | "replace" = "merge",
  ) => {
    const validated = validateShotDecisions(
      runtime!.database,
      runtime!.production!.blobs,
      now(),
      { ownerId: owner, conversationId: convId },
      work.id,
      [item],
    );
    upsertWorkDirectorMemory(
      runtime!.database,
      now(),
      { ownerId: owner, conversationId: convId },
      { workId: work.id, mode, shotDecisions: validated },
      turn.messageId,
    );
  };

  const auditWin = (
    clip: typeof clipA,
    startMs: number,
    durationMs: number,
    extra: {
      lockCut?: boolean;
      userText?: string;
      shotSelections?: NonNullable<Parameters<typeof auditMixedCutSelection>[4]>["shotSelections"];
    } = {},
  ) =>
    auditMixedCutSelection(
      runtime!.database,
      runtime!.production!.blobs,
      turn.ctx,
      {
        workId: work.id,
        inputs: [clip.ref],
        segments: [{
          kind: "video",
          inputSlot: 0,
          startMs,
          durationMs,
          originalGain: 1,
          ...(extra.lockCut ? { lockCut: true } : {}),
        }],
      },
      {
        userText: extra.userText ?? authText,
        ...(extra.shotSelections ? { shotSelections: extra.shotSelections } : {}),
      },
    );

  // 1) 异窗独立：[0, 3000) 淘汰，[3000, 6000) 选用 —— 后窗 selected 绝不可清掉前窗 rejected！
  saveDecision({
    shotLabel: "前窗",
    receiptId: rcptA.receiptId,
    artifactId: clipA.artifactId,
    revisionId: clipA.revisionId,
    blobId: clipA.blobId,
    digest: clipA.blobDigest,
    checkedTimesMs: [1000],
    startMs: 0,
    endMs: 3000,
    verdict: "rejected",
    issues: ["wrong_person"],
    rationale: "前窗 [0,3000) 人物错人淘汰",
  });
  saveDecision({
    shotLabel: "后窗",
    receiptId: rcptA.receiptId,
    artifactId: clipA.artifactId,
    revisionId: clipA.revisionId,
    blobId: clipA.blobId,
    digest: clipA.blobDigest,
    checkedTimesMs: [4500],
    startMs: 3000,
    endMs: 6000,
    verdict: "selected",
    rationale: "后窗 [3000,6000) 人物合格选用",
  });

  const aFrontRejected = auditWin(clipA, 0, 3000);
  assert.equal(aFrontRejected.status, "blocked", "后窗 selected 不得覆盖前窗 [0,3000) 的淘汰");
  assert.ok(aFrontRejected.blockingIssues.some(b => b.code === "rejected_clip"));

  const aOverlapRejected = auditWin(clipA, 1500, 3000);
  assert.equal(aOverlapRejected.status, "blocked", "与淘汰窗 [0,3000) 重叠的偏移窗 [1500,4500) 必须被淘汰拦截");
  assert.ok(aOverlapRejected.blockingIssues.some(b => b.code === "rejected_clip"));

  const aBackSelected = auditWin(clipA, 3000, 3000);
  assert.equal(aBackSelected.status, "verified", "后窗 [3000,6000) 与前窗不重叠且已核真帧，应放行");

  // 锁点放行不误拦
  const aFrontLocked = auditWin(clipA, 0, 3000, { lockCut: true });
  assert.equal(aFrontLocked.blockingIssues.length, 0, "用户显式锁点 lockCut 不得误拦");

  // 2) 异窗交换：将 [0,3000) 显式改判 selected，将 [3000,6000) 显式改判 rejected
  saveDecision({
    shotLabel: "前窗改判",
    receiptId: rcptA.receiptId,
    artifactId: clipA.artifactId,
    revisionId: clipA.revisionId,
    blobId: clipA.blobId,
    digest: clipA.blobDigest,
    checkedTimesMs: [1000],
    startMs: 0,
    endMs: 3000,
    verdict: "selected",
    rationale: "同窗 [0,3000) 跨标签改判选用",
  });
  saveDecision({
    shotLabel: "后窗淘汰",
    receiptId: rcptA.receiptId,
    artifactId: clipA.artifactId,
    revisionId: clipA.revisionId,
    blobId: clipA.blobId,
    digest: clipA.blobDigest,
    checkedTimesMs: [4500],
    startMs: 3000,
    endMs: 6000,
    verdict: "rejected",
    issues: ["wrong_wardrobe"],
    rationale: "同窗 [3000,6000) 改判淘汰",
  });
  assert.equal(auditWin(clipA, 0, 3000).status, "verified", "异窗交换后 [0,3000) 应放行");
  const aBackSwapped = auditWin(clipA, 3000, 3000);
  assert.equal(aBackSwapped.status, "blocked", "异窗交换后 [3000,6000) 应拦截");
  assert.ok(aBackSwapped.blockingIssues.some(b => b.code === "rejected_clip"));

  // 3) 单纯重看不算改判 + 不同用途 cutaway 不得改变 shot_selection 淘汰 + 同窗跨标签双向改判
  recordVisualReadReceipt(runtime.database, blobs, now(), turn.ctx, {
    workId: work.id,
    artifactId: clipA.artifactId,
    revisionId: clipA.revisionId,
    revisionNumber: 1,
    blobId: clipA.blobId,
    blobDigest: clipA.blobDigest,
    mediaKind: "video",
    sampledFrames: [
      { timeMs: 4500, role: "explicit", reason: "单纯重看后窗", frameDigest: "fd_a_4500_r2", width: 320, height: 180, bytes: 800 },
    ],
    authorizedRangesMs: null,
    durationMs: 6000,
    hasAudio: false,
    usage: "shot_selection",
  });
  assert.equal(auditWin(clipA, 3000, 3000).status, "blocked", "单纯重看绝不能取消 [3000,6000) 的淘汰");

  saveDecision({
    shotLabel: "后窗遮剪用途",
    receiptId: rcptA.receiptId,
    artifactId: clipA.artifactId,
    revisionId: clipA.revisionId,
    blobId: clipA.blobId,
    digest: clipA.blobDigest,
    checkedTimesMs: [4500],
    startMs: 3000,
    endMs: 6000,
    usage: "cutaway",
    verdict: "selected",
    rationale: "仅作为 cutaway 空镜用途选用",
  });
  assert.equal(auditWin(clipA, 3000, 3000).status, "blocked", "不同用途 cutaway 的 selected 不得覆盖 shot_selection 的淘汰");

  // 同窗同用途跨标签改判 selected -> 放行；再跨标签改判 rejected -> 重拦（同窗双向）
  saveDecision({
    shotLabel: "后窗跨标签采用",
    receiptId: rcptA.receiptId,
    artifactId: clipA.artifactId,
    revisionId: clipA.revisionId,
    blobId: clipA.blobId,
    digest: clipA.blobDigest,
    checkedTimesMs: [4500],
    startMs: 3000,
    endMs: 6000,
    usage: "shot_selection",
    verdict: "selected",
    rationale: "同窗同用途跨标签显式改判采用",
  });
  assert.equal(auditWin(clipA, 3000, 3000).status, "verified", "同范围跨标签改判 selected 应放行");

  saveDecision({
    shotLabel: "后窗再次淘汰",
    receiptId: rcptA.receiptId,
    artifactId: clipA.artifactId,
    revisionId: clipA.revisionId,
    blobId: clipA.blobId,
    digest: clipA.blobDigest,
    checkedTimesMs: [4500],
    startMs: 3000,
    endMs: 6000,
    usage: "shot_selection",
    verdict: "rejected",
    issues: ["visual_defect"],
    rationale: "同窗同用途双向改判再次淘汰",
  });
  assert.equal(auditWin(clipA, 3000, 3000).status, "blocked", "同范围双向再次改判 rejected 应重新拦截");

  // replace 模式不得抹去未被同范围覆盖的既有 rejected
  saveDecision({
    shotLabel: "前窗保持",
    receiptId: rcptA.receiptId,
    artifactId: clipA.artifactId,
    revisionId: clipA.revisionId,
    blobId: clipA.blobId,
    digest: clipA.blobDigest,
    checkedTimesMs: [1000],
    startMs: 0,
    endMs: 3000,
    usage: "shot_selection",
    verdict: "selected",
    rationale: "replace 仅更新前窗",
  }, "replace");
  assert.equal(auditWin(clipA, 3000, 3000).status, "blocked", "replace 模式不得抹去其他窗口的既有淘汰");

  // 4) 移窗重核 & 空引用
  recordVisualReadReceipt(runtime.database, blobs, now(), turn.ctx, {
    workId: work.id,
    artifactId: clipSingle.artifactId,
    revisionId: clipSingle.revisionId,
    revisionNumber: 1,
    blobId: clipSingle.blobId,
    blobDigest: clipSingle.blobDigest,
    mediaKind: "video",
    sampledFrames: [
      { timeMs: 1000, role: "explicit", reason: "仅看前窗", frameDigest: "fd_single_1000", width: 320, height: 180, bytes: 800 },
    ],
    authorizedRangesMs: null,
    durationMs: 6000,
    hasAudio: false,
  });
  assert.equal(auditWin(clipSingle, 0, 2000).status, "verified", "已核 1000ms 覆盖 [0,2000)");
  const movedWindow = auditWin(clipSingle, 3000, 2000);
  assert.equal(movedWindow.status, "blocked", "移窗到 [3000,5000) 无可核帧必须重核拦截");
  assert.ok(movedWindow.blockingIssues.some(b => b.code === "unverified_visual"));

  const emptyCiteAuth = auditWin(clipSingle, 3000, 2000, { shotSelections: [{ segmentIndex: 0 }] });
  assert.equal(emptyCiteAuth.status, "blocked", "空引用缺证据必须拦截");
  const localOnlyTurn = createRunningTurn(runtime, owner, convId, "请直接拼接导出成片", now(), "local_only");
  const emptyCiteUnauth = auditMixedCutSelection(
    runtime.database,
    blobs,
    localOnlyTurn.ctx,
    {
      workId: work.id,
      inputs: [clipSingle.ref],
      segments: [{ kind: "video", inputSlot: 0, startMs: 3000, durationMs: 2000, originalGain: 1 }],
    },
    { userText: "请直接拼接导出成片", shotSelections: [{ segmentIndex: 0 }] },
  );
  // 恢复会话默认策略，避免后续用例受 local_only 污染
  runtime.database.prepare("UPDATE conversations SET media_outbound_policy = 'allow_bound_model' WHERE id = ?").run(convId);
  assert.equal(emptyCiteUnauth.status, "needs_review", "无视觉授权空引用绝不能标为 verified");

  // 5) 33+ 条决定 + 主动上下文压缩 + 清缓存重启仍保留最早淘汰
  for (let i = 0; i < 35; i++) {
    const c = seedMedia(runtime, owner, convId, work.id, `多窗素材${i}`, Buffer.from(`extra-35-${i}`), "video/mp4", 3000, now());
    const rcpt = recordVisualReadReceipt(runtime.database, blobs, now(), turn.ctx, {
      workId: work.id,
      artifactId: c.artifactId,
      revisionId: c.revisionId,
      revisionNumber: 1,
      blobId: c.blobId,
      blobDigest: c.blobDigest,
      mediaKind: "video",
      sampledFrames: [{ timeMs: 500, role: "head", reason: "实测", frameDigest: `fd_e_${i}`, width: 320, height: 180, bytes: 600 }],
      authorizedRangesMs: null,
      durationMs: 3000,
      hasAudio: false,
    });
    saveDecision({
      shotLabel: `镜位E${i}`,
      receiptId: rcpt.receiptId,
      artifactId: c.artifactId,
      revisionId: c.revisionId,
      blobId: c.blobId,
      digest: c.blobDigest,
      checkedTimesMs: [500],
      verdict: "selected",
      rationale: `第 ${i} 条选用`,
    });
  }
  const compressed = readWorkDirectorView(runtime.database, owner, convId, work.id, [], { proactiveMemoryBudgetChars: 1600 });
  assert.ok(compressed.historySummary.memoryOmitted, "35+ 条决定在受限预算下应按需压缩");

  clearShotSelectionMemoryCaches();
  await rm(path.join(path.dirname(blobs.transferRoot), "director-shot-cache"), { recursive: true, force: true });
  await runtime.close();
  runtime = await buildLocalRuntime(dir);
  const afterRestartRow = readWorkDirectorMemoryRow(runtime.database, owner, convId, work.id);
  assert.ok((afterRestartRow?.memory.shotDecisions?.length ?? 0) >= 35, "重启后 35+ 条持久决定不可截断");
  assert.equal(auditWin(clipA, 3000, 3000).status, "blocked", "35+ 压缩与重启后早期淘汰窗口仍生效");
});

test("Phase2-2. 同标签不能替异版消警、改参考（无->有 / 有->换 / 有->无）与合法补镜消警", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-n1-p2-warn-"));
  let tick = 0;
  const now = () => new Date(Date.parse("2026-04-04T00:00:00.000Z") + (++tick) * 1000).toISOString();
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    clearShotSelectionMemoryCaches();
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const owner = "u-p2-warn";
  const convId = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "消警与改参考" }).conversation.id;
  const work = createWork(runtime.database, now(), { ownerId: owner, conversationId: convId }, "消警作品");
  const authText = "请看画面和参考图核对人物服装，选对人的镜头混剪成片，别选错人。";
  const turn = createRunningTurn(runtime, owner, convId, authText, now());
  const blobs = runtime.production!.blobs;

  const clipV1 = seedMedia(runtime, owner, convId, work.id, "镜V1", Buffer.from("clip-v1-body"), "video/mp4", 4000, now());
  const clipV2 = seedMedia(runtime, owner, convId, work.id, "镜V2", Buffer.from("clip-v2-body"), "video/mp4", 4000, now());
  const clipOk = seedMedia(runtime, owner, convId, work.id, "镜OK", Buffer.from("clip-ok-body"), "video/mp4", 4000, now());

  // 1) 无参考图时录收据与 selected -> 新增参考图 R1 后旧收据必须过期！
  const rcptNoRef = recordVisualReadReceipt(runtime.database, blobs, now(), turn.ctx, {
    workId: work.id,
    artifactId: clipV1.artifactId,
    revisionId: clipV1.revisionId,
    revisionNumber: 1,
    blobId: clipV1.blobId,
    blobDigest: clipV1.blobDigest,
    mediaKind: "video",
    sampledFrames: [{ timeMs: 1000, role: "head", reason: "无参考图帧", frameDigest: "fd_noref_1000", width: 320, height: 180, bytes: 700 }],
    authorizedRangesMs: null,
    durationMs: 4000,
    hasAudio: false,
  });
  const decNoRef = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
    shotLabel: "开场镜",
    receiptId: rcptNoRef.receiptId,
    artifactId: clipV1.artifactId,
    revisionId: clipV1.revisionId,
    blobId: clipV1.blobId,
    digest: clipV1.blobDigest,
    checkedTimesMs: [1000],
    verdict: "selected",
    rationale: "无参考图时暂选 V1",
  }]);
  upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, shotDecisions: decNoRef }, turn.messageId);

  // 新增参考图 R1（无 -> 有）：旧无参考图收据必须过期
  const ref1Png = await makePng(path.join(dir, "ref-r1.png"), "0x2563eb");
  const ref1 = seedMedia(runtime, owner, convId, work.id, "参考图R1", ref1Png, "image/png", null, now());
  const auditAfterAddRef = auditMixedCutSelection(
    runtime.database,
    blobs,
    turn.ctx,
    { workId: work.id, inputs: [clipV1.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 }] },
    { userText: authText },
  );
  assert.equal(auditAfterAddRef.status, "blocked", "从无参考图新增参考图 R1 后，旧收据必须过期拦截");
  assert.ok(auditAfterAddRef.blockingIssues.some(b => b.code === "stale_receipt"));

  // 2) 在 R1 下给同标签 "开场镜" 标 needs_replenishment（缺镜），且给 clipOk 核帧放行主流程。
  //    此前无参考图时的 "开场镜" selected（异版）绝不能把 R1 下的 needs_replenishment 告警消掉！
  const rcptV1R1 = recordVisualReadReceipt(runtime.database, blobs, now(), turn.ctx, {
    workId: work.id,
    artifactId: clipV1.artifactId,
    revisionId: clipV1.revisionId,
    revisionNumber: 1,
    blobId: clipV1.blobId,
    blobDigest: clipV1.blobDigest,
    mediaKind: "video",
    sampledFrames: [{ timeMs: 1000, role: "head", reason: "R1下核验V1", frameDigest: "fd_v1_r1_1000", width: 320, height: 180, bytes: 700 }],
    authorizedRangesMs: null,
    durationMs: 4000,
    hasAudio: false,
  });
  const rcptOkR1 = recordVisualReadReceipt(runtime.database, blobs, now(), turn.ctx, {
    workId: work.id,
    artifactId: clipOk.artifactId,
    revisionId: clipOk.revisionId,
    revisionNumber: 1,
    blobId: clipOk.blobId,
    blobDigest: clipOk.blobDigest,
    mediaKind: "video",
    sampledFrames: [{ timeMs: 1000, role: "head", reason: "R1下核验OK", frameDigest: "fd_ok_r1_1000", width: 320, height: 180, bytes: 700 }],
    authorizedRangesMs: null,
    durationMs: 4000,
    hasAudio: false,
  });

  const decGapR1 = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
    shotLabel: "开场镜",
    receiptId: rcptV1R1.receiptId,
    artifactId: clipV1.artifactId,
    revisionId: clipV1.revisionId,
    blobId: clipV1.blobId,
    digest: clipV1.blobDigest,
    checkedTimesMs: [1000],
    verdict: "needs_replenishment",
    issues: ["missing_shot"],
    rationale: "R1 新参考下缺少合格开场镜需补镜",
  }]);
  upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, shotDecisions: decGapR1 }, turn.messageId);

  const auditGapStillAlive = auditMixedCutSelection(
    runtime.database,
    blobs,
    turn.ctx,
    { workId: work.id, inputs: [clipOk.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 }] },
    { userText: authText },
  );
  assert.ok(
    auditGapStillAlive.warnings.some(w => w.code === "unresolved_replenishment_gap" && w.message.includes("开场镜")),
    "历史异版（无参考图版）的同标签 selected 绝不能替当前 R1 版本的 needs_replenishment 消警",
  );

  // 3) 在同一 R1 基线下先对 "中景镜" selected，后因复审改标 needs_replenishment -> 早先 selected 不能消警！
  const decMidSel = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
    shotLabel: "中景镜",
    receiptId: rcptOkR1.receiptId,
    artifactId: clipOk.artifactId,
    revisionId: clipOk.revisionId,
    blobId: clipOk.blobId,
    digest: clipOk.blobDigest,
    checkedTimesMs: [1000],
    verdict: "selected",
    rationale: "初选 OK 作中景",
  }]);
  upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, shotDecisions: decMidSel }, turn.messageId);

  const decMidGap = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
    shotLabel: "中景镜",
    receiptId: rcptV1R1.receiptId,
    artifactId: clipV1.artifactId,
    revisionId: clipV1.revisionId,
    blobId: clipV1.blobId,
    digest: clipV1.blobDigest,
    checkedTimesMs: [1000],
    verdict: "needs_replenishment",
    issues: ["missing_shot"],
    rationale: "复审认为中景仍缺合规特写需补镜",
  }]);
  upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, shotDecisions: decMidGap }, turn.messageId);

  const auditMidGap = auditMixedCutSelection(
    runtime.database,
    blobs,
    turn.ctx,
    { workId: work.id, inputs: [clipOk.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 }] },
    { userText: authText },
  );
  assert.ok(
    auditMidGap.warnings.some(w => w.code === "unresolved_replenishment_gap" && w.message.includes("中景镜")),
    "早于 needs_replenishment 的同标签旧 selected 不得消警",
  );

  // 4) 同 R1 基线下补拍新素材 clipV2 实测并写更新时间的 selected -> 合法消警！
  const rcptV2R1 = recordVisualReadReceipt(runtime.database, blobs, now(), turn.ctx, {
    workId: work.id,
    artifactId: clipV2.artifactId,
    revisionId: clipV2.revisionId,
    revisionNumber: 1,
    blobId: clipV2.blobId,
    blobDigest: clipV2.blobDigest,
    mediaKind: "video",
    sampledFrames: [{ timeMs: 1000, role: "head", reason: "补镜V2核验", frameDigest: "fd_v2_r1_1000", width: 320, height: 180, bytes: 700 }],
    authorizedRangesMs: null,
    durationMs: 4000,
    hasAudio: false,
  });
  const decResolved = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [
    {
      shotLabel: "开场镜",
      receiptId: rcptV2R1.receiptId,
      artifactId: clipV2.artifactId,
      revisionId: clipV2.revisionId,
      blobId: clipV2.blobId,
      digest: clipV2.blobDigest,
      checkedTimesMs: [1000],
      verdict: "selected",
      rationale: "R1 基线下补拍 V2 合格选用，解决开场镜缺口",
    },
    {
      shotLabel: "中景镜",
      receiptId: rcptV2R1.receiptId,
      artifactId: clipV2.artifactId,
      revisionId: clipV2.revisionId,
      blobId: clipV2.blobId,
      digest: clipV2.blobDigest,
      checkedTimesMs: [1000],
      verdict: "selected",
      rationale: "R1 基线下补拍 V2 合格选用，解决中景镜缺口",
    },
  ]);
  upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, shotDecisions: decResolved }, turn.messageId);

  const auditResolved = auditMixedCutSelection(
    runtime.database,
    blobs,
    turn.ctx,
    { workId: work.id, inputs: [clipV2.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 }] },
    { userText: authText },
  );
  assert.equal(auditResolved.status, "verified", "同基线补镜实测 selected 后应合法消警");
  assert.equal(auditResolved.warnings.filter(w => w.code === "unresolved_replenishment_gap").length, 0);

  // 5) 有参考图 R1 -> 移除参考图（回到无参考图）：R1 收据也必须判定参考范围变更而过期！
  runtime.database.prepare("UPDATE artifacts SET work_id = NULL WHERE id = ?").run(ref1.artifactId);
  const auditAfterDropRef = auditMixedCutSelection(
    runtime.database,
    blobs,
    turn.ctx,
    { workId: work.id, inputs: [clipV2.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 }] },
    { userText: authText },
  );
  assert.equal(auditAfterDropRef.status, "blocked", "从有参考图 R1 变为无参考图后，R1 下收据必须过期");
  assert.ok(auditAfterDropRef.blockingIssues.some(b => b.code === "stale_receipt"));
});

test("Phase2-3. 无交集 ASR 不退整轨对白、静音旧声与可见口型分开、只转写不描述成看帧", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-n1-p2-audio-"));
  let tick = 0;
  const now = () => new Date(Date.parse("2026-04-05T00:00:00.000Z") + (++tick) * 1000).toISOString();
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    clearShotSelectionMemoryCaches();
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const owner = "u-p2-audio";
  const convId = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "静音与只转写" }).conversation.id;
  const work = createWork(runtime.database, now(), { ownerId: owner, conversationId: convId }, "音画分离作品");
  const blobs = runtime.production!.blobs;

  seedScriptRevisions(
    runtime,
    owner,
    convId,
    work.id,
    "今天去老城海鲜大排档吃爆炒龙虾，顺便逛夜市的旧台词。",
    "欢迎来到山顶森林茶舍，感受清晨云海和手焙乌龙茶。",
    now,
  );

  // 制作一段真实 6 秒带音轨视频：前 2.2 秒有历史旧稿词界，后段 [3500, 5800) 完全无语音词界（与 ASR 无交集）
  const videoBytes = await makeVideo(path.join(dir, "partial-old.mp4"), "0x1e40af", 6, true);
  const partialOldClip = seedMedia(
    runtime,
    owner,
    convId,
    work.id,
    "前旧后静素材",
    videoBytes,
    "video/mp4",
    6000,
    now(),
    {
      dubText: "今天去老城海鲜大排档吃爆炒龙虾，顺便逛夜市的旧台词。",
      dubBoundaries: makeWords(["今天", "老城", "海鲜", "大排档", "爆炒龙虾", "逛夜市", "旧台词"], 200, 280),
    },
  );
  const newAudioClip = seedMedia(
    runtime,
    owner,
    convId,
    work.id,
    "现行新稿素材",
    await makeVideo(path.join(dir, "new-audio.mp4"), "0x15803d", 6, true),
    "video/mp4",
    6000,
    now(),
    {
      dubText: "欢迎来到山顶森林茶舍，感受清晨云海和手焙乌龙茶。",
      dubBoundaries: makeWords(["欢迎来到", "山顶", "森林茶舍", "清晨云海", "手焙乌龙茶"], 200, 350),
    },
  );

  // A) 只授权转写、禁止看画面 -> 只看过转写绝不可描述成看帧！
  const transcriptOnlyText = "请只查口播转写核对台词，不要查看画面帧。";
  const transcriptTurn = createRunningTurn(runtime, owner, convId, transcriptOnlyText, now());
  const transcriptInspect = await inspectShotCandidates(
    runtime.database,
    blobs,
    now(),
    transcriptTurn.ctx,
    { workId: work.id, candidates: [partialOldClip.ref], includeVisualFrames: false, includeDialogue: true },
    { userText: transcriptOnlyText },
  );
  assert.equal(transcriptInspect.result.transcriptAuthorized, true);
  assert.equal(transcriptInspect.blocks.some(b => b.type === "image"), false, "只转写模式绝不可外发任何图像帧");
  assert.equal(transcriptInspect.result.candidates[0]!.visualSent, false);
  assert.equal(transcriptInspect.result.candidates[0]!.transcriptExposed, true);
  assert.equal(
    transcriptInspect.result.evidenceBasis,
    "transcript_and_media_signals_only",
    "只看过转写时 evidenceBasis 不得描述为 visual_keyframes",
  );
  assert.doesNotMatch(
    transcriptInspect.result.replenishmentGuidance.note,
    /取帧收据|低清关键帧|真实关键帧/,
    "只看过转写时 replenishmentGuidance.note 不得描述为已取帧/看帧",
  );
  assert.doesNotMatch(
    transcriptInspect.result.verificationBoundary.note,
    /真实解码低清关键帧|取帧收据/,
    "只看过转写时 verificationBoundary.note 不得描述为基于低清关键帧",
  );

  const transcriptReceiptId = transcriptInspect.result.candidates[0]!.receiptId;
  // 只转写收据不得宣称 visual_defect，也不得冒充看帧通过 shotSelections
  assert.throws(
    () => validateShotDecisions(
      runtime.database,
      blobs,
      now(),
      { ownerId: owner, conversationId: convId },
      work.id,
      [{
        shotLabel: "伪视觉缺陷",
        receiptId: transcriptReceiptId,
        artifactId: partialOldClip.artifactId,
        revisionId: partialOldClip.revisionId,
        blobId: partialOldClip.blobId,
        digest: partialOldClip.blobDigest,
        checkedTimesMs: [],
        verdict: "rejected",
        issues: ["visual_defect"],
        rationale: "试图拿只转写收据声称画面缺陷",
      }],
    ),
    (err: { code?: string }) => err.code === "INVALID_INPUT",
    "只转写收据未发帧，必须拒绝 visual_defect 视觉宣称",
  );
  assert.throws(
    () => auditMixedCutSelection(
      runtime.database,
      blobs,
      transcriptTurn.ctx,
      {
        workId: work.id,
        inputs: [partialOldClip.ref],
        segments: [{ kind: "video", inputSlot: 0, startMs: 3500, durationMs: 2000, originalGain: 1 }],
      },
      {
        userText: transcriptOnlyText,
        shotSelections: [{ segmentIndex: 0, receiptId: transcriptReceiptId }],
      },
    ),
    (err: { code?: string }) => err.code === "INVALID_INPUT",
    "shotSelections 引用只转写收据冒充看帧必须抛错",
  );
  const transcriptOnlyAudit = auditMixedCutSelection(
    runtime.database,
    blobs,
    transcriptTurn.ctx,
    {
      workId: work.id,
      inputs: [partialOldClip.ref],
      segments: [{ kind: "video", inputSlot: 0, startMs: 3500, durationMs: 2000, originalGain: 1 }],
    },
    { userText: transcriptOnlyText },
  );
  assert.notEqual(transcriptOnlyAudit.status, "verified", "只看过转写绝不能判为视觉 verified");
  assert.deepEqual(transcriptOnlyAudit.verifiedSegmentIndices, []);

  // B) 授权看帧后，验证无交集 ASR 不退整轨对白 & 静音旧声与可见口型分开
  const fullAuthText = "请看画面并核对口播台词，选对人的镜头混剪成片，别选旧台词。";
  const fullTurn = createRunningTurn(runtime, owner, convId, fullAuthText, now());
  const fullInspect = await inspectShotCandidates(
    runtime.database,
    blobs,
    now(),
    fullTurn.ctx,
    { workId: work.id, candidates: [partialOldClip.ref, newAudioClip.ref], maxFramesPerCandidate: 6 },
    { userText: fullAuthText },
  );
  assert.equal(fullInspect.result.evidenceBasis, "visual_keyframes_and_media_signals_only");
  // 确保 [0, 2500) 和 [3500, 5500) 都有实发帧
  recordVisualReadReceipt(runtime.database, blobs, now(), fullTurn.ctx, {
    workId: work.id,
    artifactId: partialOldClip.artifactId,
    revisionId: partialOldClip.revisionId,
    revisionNumber: 1,
    blobId: partialOldClip.blobId,
    blobDigest: partialOldClip.blobDigest,
    mediaKind: "video",
    sampledFrames: [
      { timeMs: 1000, role: "explicit", reason: "前段帧", frameDigest: "fd_po_1000", width: 320, height: 180, bytes: 700 },
      { timeMs: 4500, role: "explicit", reason: "后段静音帧", frameDigest: "fd_po_4500", width: 320, height: 180, bytes: 700 },
    ],
    authorizedRangesMs: null,
    durationMs: 6000,
    hasAudio: true,
  });

  // B1) 有交集的旧台词选窗 [0, 2500) 且保留原声 -> 必须拦截 stale_script_dialogue
  const overlapOldAudio = auditMixedCutSelection(
    runtime.database,
    blobs,
    fullTurn.ctx,
    {
      workId: work.id,
      inputs: [partialOldClip.ref],
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2500, originalGain: 1 }],
    },
    { userText: fullAuthText },
  );
  assert.equal(overlapOldAudio.status, "blocked", "选窗 [0,2500) 含旧台词且播原声必须拦截");
  assert.ok(overlapOldAudio.blockingIssues.some(b => b.code === "stale_script_dialogue"));

  // B2) 无交集选窗 [3500, 5500)（ASR 词界全在 2200ms 之前）且保留原声 -> 不得退回整轨对白，必须通过！
  const disjointAsrWindow = auditMixedCutSelection(
    runtime.database,
    blobs,
    fullTurn.ctx,
    {
      workId: work.id,
      inputs: [partialOldClip.ref],
      segments: [{ kind: "video", inputSlot: 0, startMs: 3500, durationMs: 2000, originalGain: 1 }],
    },
    { userText: fullAuthText },
  );
  assert.equal(disjointAsrWindow.status, "verified", "选窗 [3500,5500) 与 ASR 词界无交集，绝不可退回整轨旧台词误拦");
  assert.equal(disjointAsrWindow.blockingIssues.length, 0);

  // B3) 静音旧声 [0, 2500)（originalGain: 0）：旧声已静音不得报 stale_script_dialogue 阻塞，但须单独发出可见口型风险警告！
  const mutedOldWindow = auditMixedCutSelection(
    runtime.database,
    blobs,
    fullTurn.ctx,
    {
      workId: work.id,
      inputs: [partialOldClip.ref],
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2500, originalGain: 0 }],
    },
    { userText: fullAuthText },
  );
  assert.equal(mutedOldWindow.blockingIssues.length, 0, "原声静音 (originalGain=0) 时旧声不播出，不得按 stale_script_dialogue 阻塞");
  assert.ok(
    mutedOldWindow.warnings.some(w => w.code === "muted_source_lip_check"),
    "静音原带旧台词的画面源窗必须将静音旧声与可见口型分开，发出可见口型核对 warning",
  );

  // B4) 换画保声（主音轨为新稿音频，pictureSource 为带旧口播的画面 [0, 2500)）：不按旧声阻断，但提示可见口型核对
  const swappedVisualSegs: MixedConcatSegments = [{
    kind: "video",
    inputSlot: 0,
    startMs: 0,
    durationMs: 2500,
    originalGain: 1,
    pictureSource: { inputSlot: 1, startMs: 0 },
  }];
  const swappedVisualAudit = auditMixedCutSelection(
    runtime.database,
    blobs,
    fullTurn.ctx,
    { workId: work.id, inputs: [newAudioClip.ref, partialOldClip.ref], segments: swappedVisualSegs },
    { userText: fullAuthText },
  );
  assert.equal(swappedVisualAudit.blockingIssues.length, 0, "换画保声使用新稿音轨，画面源旧声未播出，不按旧声阻塞");
  assert.ok(
    swappedVisualAudit.warnings.some(w => w.code === "muted_source_lip_check"),
    "换画保声时画面源窗原带口播也须单独提醒可见口型核对",
  );

  // C) 仅查前 2 秒口播转写（不看画面）：收据仅持久化实际披露时段 [200,1910)（不存原文），
  //    复用该收据给 3500–5500ms 标 stale_dialogue rejected 或无帧 selected 均必拒；真实覆盖的 0–2000ms 仍可纯对白否决并改判！
  const first2sTranscriptText = "请只查前 2 秒口播转写核对台词，不要查看画面帧。";
  const first2sTurn = createRunningTurn(runtime, owner, convId, first2sTranscriptText, now());
  const first2sInspect = await inspectShotCandidates(
    runtime.database,
    blobs,
    now(),
    first2sTurn.ctx,
    { workId: work.id, candidates: [newAudioClip.ref], includeVisualFrames: false, includeDialogue: true },
    { userText: first2sTranscriptText },
  );
  const first2sCand = first2sInspect.result.candidates[0]!;
  assert.equal(first2sCand.visualSent, false);
  assert.equal(first2sCand.transcriptExposed, true);
  assert.equal(first2sCand.dialogueEvidence.status, "verified_match");
  const storedFirst2sRow = readWorkDirectorMemoryRow(runtime.database, owner, convId, work.id);
  const storedFirst2sRcpt = storedFirst2sRow?.memory.evidenceReceipts?.find(r => r.receiptId === first2sCand.receiptId);
  assert.deepEqual(
    storedFirst2sRcpt?.transcriptRangesMs,
    [{ startMs: 200, endMs: 1910 }],
    "收据必须按实际披露分段持久化 transcriptRangesMs（[200,1910)）",
  );
  const persistedRcptJson = JSON.stringify(storedFirst2sRcpt);
  assert.doesNotMatch(persistedRcptJson, /山顶|森林茶舍|手焙乌龙茶/, "持久化收据绝不得保存任何对白原文");

  // 清内存缓存与磁盘缓存后冷重读 SQLite，行为与热缓存严格一致
  clearShotSelectionMemoryCaches();
  await rm(path.join(path.dirname(blobs.transferRoot), "director-shot-cache"), { recursive: true, force: true });
  for (const verdict of ["rejected", "selected"] as const) {
    assert.throws(
      () => validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
        shotLabel: `前2s收据跨判后段_${verdict}`,
        receiptId: first2sCand.receiptId,
        artifactId: newAudioClip.artifactId,
        revisionId: newAudioClip.revisionId,
        blobId: newAudioClip.blobId,
        digest: newAudioClip.blobDigest,
        checkedTimesMs: [],
        startMs: 3500,
        endMs: 5500,
        verdict,
        ...(verdict === "rejected" ? { issues: ["stale_dialogue" as const] } : {}),
        rationale: "仅披露200-1910ms不得对3500-5500ms做纯对白决定",
      }]),
      (err: { code?: string }) => err.code === "INVALID_INPUT",
      `仅披露 200–1910ms 时对 3500–5500ms 标 ${verdict} 必须拒绝`,
    );
  }
  const head2sRej = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
    shotLabel: "前2s纯对白淘汰",
    receiptId: first2sCand.receiptId,
    artifactId: newAudioClip.artifactId,
    revisionId: newAudioClip.revisionId,
    blobId: newAudioClip.blobId,
    digest: newAudioClip.blobDigest,
    checkedTimesMs: [],
    startMs: 0,
    endMs: 2000,
    verdict: "rejected",
    issues: ["stale_dialogue"],
    rationale: "前2秒真实覆盖纯对白淘汰",
  }]);
  upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, shotDecisions: head2sRej }, first2sTurn.messageId);
  const first2sLocalAuditTurn = createRunningTurn(runtime, owner, convId, first2sTranscriptText, now(), "local_only");
  assert.equal(
    auditMixedCutSelection(
      runtime.database,
      blobs,
      first2sLocalAuditTurn.ctx,
      { workId: work.id, inputs: [newAudioClip.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 }] },
      { userText: first2sTranscriptText },
    ).status,
    "blocked",
    "真实覆盖的 0–2000ms 纯对白淘汰应拦截 0–2000ms",
  );
  assert.equal(
    auditMixedCutSelection(
      runtime.database,
      blobs,
      first2sLocalAuditTurn.ctx,
      { workId: work.id, inputs: [newAudioClip.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 3500, durationMs: 2000, originalGain: 1 }] },
      { userText: first2sTranscriptText },
    ).blockingIssues.length,
    0,
    "0–2000ms 纯对白淘汰不得拦截 3500–5500ms",
  );
  runtime.database.prepare("UPDATE conversations SET media_outbound_policy = 'allow_bound_model' WHERE id = ?").run(convId);
  const head2sSel = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
    shotLabel: "前2s纯对白改判",
    receiptId: first2sCand.receiptId,
    artifactId: newAudioClip.artifactId,
    revisionId: newAudioClip.revisionId,
    blobId: newAudioClip.blobId,
    digest: newAudioClip.blobDigest,
    checkedTimesMs: [],
    startMs: 0,
    endMs: 2000,
    verdict: "selected",
    rationale: "前2秒真实覆盖对白复核改判通过",
  }]);
  upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, shotDecisions: head2sSel }, first2sTurn.messageId);
  assert.equal(
    auditMixedCutSelection(
      runtime.database,
      blobs,
      first2sTurn.ctx,
      { workId: work.id, inputs: [newAudioClip.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 }] },
      { userText: first2sTranscriptText },
    ).blockingIssues.length,
    0,
    "前2秒真实覆盖纯对白淘汰允许同收据合法改判解除",
  );

  // D) 阶段 1B 端到端真视频 + 计数 ASR 桩：验证 review_media 与 inspect_shot_candidates 统一经由 media-outbound-gateway 强制 local_only、排队 local_only steer 与未确认 library_import
  const rawAsrClip = seedMedia(
    runtime,
    owner,
    convId,
    work.id,
    "无内嵌词界测试片",
    await makeVideo(path.join(dir, "raw-asr-clip.mp4"), "0x0284c7", 3, true),
    "video/mp4",
    3000,
    now(),
  );
  const unconfirmedLibClip = seedMedia(
    runtime,
    owner,
    convId,
    work.id,
    "跨会话引入未勾选片段",
    await makeVideo(path.join(dir, "raw-asr-lib-import.mp4"), "0x0ea5e9", 3, true),
    "video/mp4",
    3000,
    now(),
  );
  runtime.database.prepare("UPDATE artifact_revisions SET origin_kind = 'library_import' WHERE id = ?").run(unconfirmedLibClip.revisionId);
  let e2eAsrCalls = 0;
  const e2eStubTranscribe = async () => {
    e2eAsrCalls += 1;
    return {
      words: makeWords(["实测", "口播", "台词"], 200, 400),
      starts: [200],
      ends: [1400],
      uncertainMs: [],
    };
  };
  const e2eTools = new BusinessTools(
    runtime.database,
    now,
    () => ({ [MIXED_CATALOG_KEY]: mixedRenderCatalogEntry() }),
    undefined,
    blobs,
    undefined,
    runtime.production,
    undefined,
    false,
    undefined,
    undefined,
    e2eStubTranscribe,
  );
  const openE2eSteerTurn = (params: {
    firstText: string;
    firstPolicy?: "allow_bound_model" | "local_only";
    steerText?: string;
    steerPolicy?: "allow_bound_model" | "local_only";
    queuedText?: string;
    queuedPolicy?: "allow_bound_model" | "local_only";
  }) => {
    const reqId = newAgentId("req");
    const m1Id = newAgentId("msg");
    const t1 = now();
    insertMessage(runtime.database, t1, {
      id: m1Id,
      ownerId: owner,
      conversationId: convId,
      requestId: reqId,
      role: "user",
      kind: "chat",
      state: "completed",
      text: params.firstText,
      references: emptyReferences(),
      target: null,
      mediaOutboundPolicy: params.firstPolicy ?? "allow_bound_model",
      createdSeq: nextSeq(runtime.database, "messages", convId),
    });
    runtime.database.prepare("UPDATE messages SET review_context_json = ? WHERE id = ?").run(JSON.stringify({ workId: work.id }), m1Id);
    insertQueuedRequest(runtime.database, t1, {
      id: reqId,
      ownerId: owner,
      conversationId: convId,
      commandId: newAgentId("cmd"),
      messageId: m1Id,
      text: params.firstText,
      target: null,
      skillId: null,
      modelId: null,
      mediaOutboundPolicy: params.firstPolicy ?? "allow_bound_model",
      queueSeq: nextQueueSeq(runtime.database, convId),
    });
    runtime.database.prepare("UPDATE requests SET state = 'running', execution_epoch = 1 WHERE id = ?").run(reqId);
    let activeMsgId = m1Id;
    if (params.steerText !== undefined) {
      const m2Id = newAgentId("msg");
      insertMessage(runtime.database, now(), {
        id: m2Id,
        ownerId: owner,
        conversationId: convId,
        requestId: reqId,
        role: "user",
        kind: "chat",
        state: "completed",
        text: params.steerText,
        references: emptyReferences(),
        target: null,
        mediaOutboundPolicy: params.steerPolicy ?? "allow_bound_model",
        createdSeq: nextSeq(runtime.database, "messages", convId),
      });
      runtime.database.prepare("UPDATE messages SET review_context_json = ? WHERE id = ?").run(JSON.stringify({ workId: work.id }), m2Id);
      activeMsgId = m2Id;
    }
    if (params.queuedText !== undefined) {
      const qId = newAgentId("msg");
      insertMessage(runtime.database, now(), {
        id: qId,
        ownerId: owner,
        conversationId: convId,
        requestId: reqId,
        role: "user",
        kind: "chat",
        state: "queued",
        text: params.queuedText,
        references: emptyReferences(),
        target: null,
        mediaOutboundPolicy: params.queuedPolicy ?? "allow_bound_model",
        createdSeq: nextSeq(runtime.database, "messages", convId),
      });
      runtime.database.prepare("UPDATE messages SET review_context_json = ? WHERE id = ?").run(JSON.stringify({ workId: work.id }), qId);
    }
    const ctx = {
      actorId: owner,
      conversationId: convId,
      requestId: reqId,
      executionEpoch: 1,
      target: null,
      activatedWorkId: work.id,
      actionSourceMessageId: activeMsgId,
      toolCallId: newAgentId("tc"),
    } as unknown as RequestContext;
    return { reqId, activeMsgId, ctx };
  };

  // D1) local_only 请求：在途试图通过 steer 放宽为 allow_bound_model 被直接拒绝；且 review_media 与 inspect_shot_candidates 均 0 图 0 ASR
  assert.throws(
    () => openE2eSteerTurn({
      firstText: "先检查一下这段素材。",
      firstPolicy: "local_only",
      steerText: "请看画面选镜并核对口播台词。",
      steerPolicy: "allow_bound_model",
    }),
    /不能在途放宽/,
  );
  const revPriorBan = openE2eSteerTurn({
    firstText: "请看画面选镜并核对口播台词。",
    firstPolicy: "local_only",
  });
  const asr0 = e2eAsrCalls;
  const revPriorBanRes = await e2eTools.reviewMedia(revPriorBan.ctx, {
    artifactId: rawAsrClip.artifactId,
    revisionId: rawAsrClip.revisionId,
    workId: work.id,
    includeAsr: true,
  });
  assert.equal(revPriorBanRes.result.speech.status, "not_authorized");
  assert.equal(revPriorBanRes.result.speech.segments, undefined);
  assert.equal(revPriorBanRes.result.verificationBoundary.transcriptExposed, false);
  assert.equal(revPriorBanRes.result.candidateAnchors.filter(a => a.kind === "existing_candidate").length, 0);
  assert.equal(e2eAsrCalls, asr0, "local_only 下 review_media 绝不能启动 ASR");

  // D2) 未消费排队 steer 收紧为 local_only -> 0 ASR、0 图、无转写
  const revQueuedBan = openE2eSteerTurn({
    firstText: "请看画面选镜并核对口播台词。",
    firstPolicy: "allow_bound_model",
    queuedText: "改成仅本机处理。",
    queuedPolicy: "local_only",
  });
  const revQueuedBanRes = await e2eTools.reviewMedia(revQueuedBan.ctx, {
    artifactId: rawAsrClip.artifactId,
    revisionId: rawAsrClip.revisionId,
    workId: work.id,
    includeAsr: true,
  });
  assert.equal(revQueuedBanRes.result.speech.status, "not_authorized");
  assert.equal(revQueuedBanRes.result.verificationBoundary.transcriptExposed, false);
  assert.equal(e2eAsrCalls, asr0, "未消费 local_only steer 下 review_media 绝不能启动 ASR");

  // D3) 默认 allow_bound_model 下对本作品非 library_import 素材：review_media 与 inspect_shot_candidates 均直接放行
  const allowTurn = openE2eSteerTurn({
    firstText: "把这段片子整理一下。",
    firstPolicy: "allow_bound_model",
  });
  const revAllowRes = await e2eTools.reviewMedia(allowTurn.ctx, {
    artifactId: rawAsrClip.artifactId,
    revisionId: rawAsrClip.revisionId,
    workId: work.id,
    includeAsr: true,
  });
  assert.equal(revAllowRes.result.speech.status, "transcribed");
  assert.equal(e2eAsrCalls, asr0 + 1);

  // D4) inspect_shot_candidates：local_only / queued local_only -> 0 图 0 ASR；allow_bound_model 本作品素材 -> 有图且允许对白；未确认 library_import -> 0 图 0 ASR
  const inspPriorBan = await e2eTools.inspectShotCandidates(revPriorBan.ctx, {
    workId: work.id,
    candidates: [rawAsrClip.ref],
    includeVisualFrames: true,
    includeDialogue: true,
    forceRefresh: true,
  });
  assert.equal(inspPriorBan.result.visualAuthorized, false);
  assert.equal(inspPriorBan.result.transcriptAuthorized, false);
  assert.equal(inspPriorBan.blocks.filter(b => b.type === "image").length, 0);
  assert.equal(inspPriorBan.result.candidates[0]!.dialogueEvidence.status, "not_authorized");

  const inspQueuedBan = await e2eTools.inspectShotCandidates(revQueuedBan.ctx, {
    workId: work.id,
    candidates: [rawAsrClip.ref],
    includeVisualFrames: true,
    includeDialogue: true,
    forceRefresh: true,
  });
  assert.equal(inspQueuedBan.result.visualAuthorized, false);
  assert.equal(inspQueuedBan.result.transcriptAuthorized, false);
  assert.equal(inspQueuedBan.blocks.filter(b => b.type === "image").length, 0);

  const inspUnconfirmedLib = await e2eTools.inspectShotCandidates(allowTurn.ctx, {
    workId: work.id,
    candidates: [unconfirmedLibClip.ref],
    includeVisualFrames: true,
    includeDialogue: true,
    forceRefresh: true,
  });
  assert.equal(inspUnconfirmedLib.blocks.filter(b => b.type === "image").length, 0, "未经 UI 勾选的 library_import 绝不外发画面帧");
  assert.equal(inspUnconfirmedLib.result.candidates[0]!.dialogueEvidence.status, "not_authorized");
  assert.equal(e2eAsrCalls, asr0 + 1, "未经 UI 勾选的 library_import 绝不启动 ASR");

  const inspAllowed = await e2eTools.inspectShotCandidates(allowTurn.ctx, {
    workId: work.id,
    candidates: [rawAsrClip.ref],
    includeVisualFrames: true,
    includeDialogue: true,
    forceRefresh: true,
  });
  assert.equal(inspAllowed.result.visualAuthorized, true);
  assert.equal(inspAllowed.result.transcriptAuthorized, true);
  assert.ok(inspAllowed.blocks.filter(b => b.type === "image").length >= 1, "allow_bound_model 下本作品素材直接允许看帧");
  assert.equal(e2eAsrCalls, asr0 + 2);
});

test("Phase2b-1. validateShotDecisions 源窗时刻/假ID/空时刻selected 与视觉否决、补镜改判边界", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-n1-p2b-val-"));
  let tick = 0;
  const now = () => new Date(Date.parse("2026-04-07T00:00:00.000Z") + (++tick) * 1000).toISOString();
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    clearShotSelectionMemoryCaches();
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const owner = "u-p2b-val";
  const convId = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "2b校验反证" }).conversation.id;
  const work = createWork(runtime.database, now(), { ownerId: owner, conversationId: convId }, "2b校验作品");
  const blobs = runtime.production!.blobs;
  const authText = "请看画面和参考图核对人物服装，并核对口播台词，选对人的镜头混剪成片，别选错人。";
  const turn = createRunningTurn(runtime, owner, convId, authText, now());

  const refPng = await makePng(path.join(dir, "ref2b.png"), "0x1d4ed8");
  seedMedia(runtime, owner, convId, work.id, "参考图2b", refPng, "image/png", null, now());
  const clipLong = seedMedia(runtime, owner, convId, work.id, "20秒镜头", Buffer.from("video-20s-clip"), "video/mp4", 20_000, now());
  const rawBlob = blobs.persist(owner, convId, Buffer.from("raw-blob-clip-body"), "video/mp4", 10_000);

  // 1) 真实发帧覆盖 1500ms（1-3秒内）和 15000ms（15秒，在 1-3 秒外）
  const rcptLong = recordVisualReadReceipt(runtime.database, blobs, now(), turn.ctx, {
    workId: work.id,
    artifactId: clipLong.artifactId,
    revisionId: clipLong.revisionId,
    revisionNumber: 1,
    blobId: clipLong.blobId,
    blobDigest: clipLong.blobDigest,
    mediaKind: "video",
    sampledFrames: [
      { timeMs: 1500, role: "head", reason: "窗内帧", frameDigest: "fd_long_1500", width: 320, height: 180, bytes: 700, sentAt: now() },
      { timeMs: 15000, role: "tail", reason: "窗外15秒帧", frameDigest: "fd_long_15000", width: 320, height: 180, bytes: 700, sentAt: now() },
    ],
    authorizedRangesMs: null,
    durationMs: 20_000,
    hasAudio: true,
  });

  // 裸 blob 收据（无 artifactId / revisionId）
  const rcptRawBlob = recordVisualReadReceipt(runtime.database, blobs, now(), turn.ctx, {
    workId: work.id,
    artifactId: "",
    revisionId: "",
    revisionNumber: 0,
    blobId: rawBlob.id,
    blobDigest: rawBlob.digest,
    mediaKind: "video",
    sampledFrames: [
      { timeMs: 1500, role: "head", reason: "裸blob帧", frameDigest: "fd_raw_1500", width: 320, height: 180, bytes: 700, sentAt: now() },
    ],
    authorizedRangesMs: null,
    durationMs: 10_000,
    hasAudio: false,
  });

  // 先对 [1000, 3000) 落库真实的视觉淘汰 + 补镜缺口
  const initRej = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [
    {
      shotLabel: "主镜A",
      receiptId: rcptLong.receiptId,
      artifactId: clipLong.artifactId,
      revisionId: clipLong.revisionId,
      blobId: clipLong.blobId,
      digest: clipLong.blobDigest,
      checkedTimesMs: [1500],
      startMs: 1000,
      endMs: 3000,
      verdict: "rejected",
      issues: ["wrong_person"],
      rationale: "1-3秒实测错人视觉淘汰",
    },
    {
      shotLabel: "缺口位",
      receiptId: rcptLong.receiptId,
      artifactId: clipLong.artifactId,
      revisionId: clipLong.revisionId,
      blobId: clipLong.blobId,
      digest: clipLong.blobDigest,
      checkedTimesMs: [1500],
      verdict: "needs_replenishment",
      issues: ["missing_shot"],
      rationale: "需补合规主镜",
    },
  ]);
  assert.equal(initRej[0]?.visualVerified, true, "1-3秒带窗内真实帧 1500ms 的视觉淘汰正例应通过并标记 visualVerified=true");
  upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, shotDecisions: initRej }, turn.messageId);

  // 反证 1a：声明 1-3 秒 [1000, 3000) 但只核 15 秒 (15000ms) -> 必抛 INVALID_INPUT，不得清除视觉淘汰！
  assert.throws(
    () => validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
      shotLabel: "主镜A改判",
      receiptId: rcptLong.receiptId,
      artifactId: clipLong.artifactId,
      revisionId: clipLong.revisionId,
      blobId: clipLong.blobId,
      digest: clipLong.blobDigest,
      checkedTimesMs: [15000],
      startMs: 1000,
      endMs: 3000,
      verdict: "selected",
      rationale: "仅核了15秒却声称选中1-3秒",
    }]),
    (err: { code?: string }) => err.code === "INVALID_INPUT",
    "声明 1-3 秒但 checkedTimesMs 仅含 15 秒（窗外）必须被拒绝",
  );

  // 反证 1b：假 blobId / 假 artifactId / 对裸 blob 收据伪造 revisionId -> 必抛 INVALID_INPUT！
  assert.throws(
    () => validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
      shotLabel: "假blob",
      receiptId: rcptLong.receiptId,
      artifactId: clipLong.artifactId,
      revisionId: clipLong.revisionId,
      blobId: "blob_fake_mismatch",
      digest: clipLong.blobDigest,
      checkedTimesMs: [1500],
      startMs: 1000,
      endMs: 3000,
      verdict: "selected",
      rationale: "传假 blobId",
    }]),
    (err: { code?: string }) => err.code === "INVALID_INPUT",
    "与收据不匹配的假 blobId 必须被拒绝",
  );
  assert.throws(
    () => validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
      shotLabel: "假art",
      receiptId: rcptLong.receiptId,
      artifactId: "art_fake_mismatch",
      revisionId: clipLong.revisionId,
      blobId: clipLong.blobId,
      digest: clipLong.blobDigest,
      checkedTimesMs: [1500],
      startMs: 1000,
      endMs: 3000,
      verdict: "selected",
      rationale: "传假 artifactId",
    }]),
    (err: { code?: string }) => err.code === "INVALID_INPUT",
    "与收据不匹配的假 artifactId 必须被拒绝",
  );
  assert.throws(
    () => validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
      shotLabel: "裸blob伪造rev",
      receiptId: rcptRawBlob.receiptId,
      revisionId: "rev_fake_for_raw_blob",
      blobId: rawBlob.id,
      digest: rawBlob.digest,
      checkedTimesMs: [1500],
      verdict: "selected",
      rationale: "对裸 blob 收据硬塞假 revisionId",
    }]),
    (err: { code?: string }) => err.code === "INVALID_INPUT",
    "收据无 revisionId 时传入假 revisionId 必须被拒绝",
  );

  // 反证 1c：空时刻 checkedTimesMs: [] 的 selected 绝不可清除视觉淘汰或补镜缺口！
  assert.throws(
    () => validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
      shotLabel: "主镜A空时刻",
      receiptId: rcptLong.receiptId,
      artifactId: clipLong.artifactId,
      revisionId: clipLong.revisionId,
      blobId: clipLong.blobId,
      digest: clipLong.blobDigest,
      checkedTimesMs: [],
      startMs: 1000,
      endMs: 3000,
      verdict: "selected",
      rationale: "试图以空时刻 selected 清除视觉淘汰",
    }]),
    (err: { code?: string }) => err.code === "INVALID_INPUT",
    "空时刻 selected 不得通过 validateShotDecisions 清除视觉淘汰",
  );

  // 反证 1c-2：声称人物/服装/动作/画面等视觉缺陷时，空时刻或窗外时刻均必拒；不扩大到无画面需求的纯对白、缺镜/待核。
  for (const visIssue of ["wrong_person", "wrong_wardrobe", "motion_discontinuity", "visual_defect"] as const) {
    for (const badTimes of [[], [1500]] as const) {
      assert.throws(
        () => validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
          shotLabel: `7-9s无帧视觉否决_${visIssue}`,
          receiptId: rcptLong.receiptId,
          artifactId: clipLong.artifactId,
          revisionId: clipLong.revisionId,
          blobId: clipLong.blobId,
          digest: clipLong.blobDigest,
          checkedTimesMs: [...badTimes],
          startMs: 7000,
          endMs: 9000,
          verdict: "rejected",
          issues: [visIssue],
          rationale: "收据仅含1500/15000ms，不得凭空或窗外帧否决7-9s视觉缺陷",
        }]),
        (err: { code?: string }) => err.code === "INVALID_INPUT",
        `7-9s 声称 ${visIssue} 且 checkedTimesMs=${JSON.stringify(badTimes)} 必须被拒绝`,
      );
    }
  }
  // 无披露对白证据的 rcptLong 标 7-9s 纯对白淘汰必拒；不扩大到缺镜/待核
  assert.throws(
    () => validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
      shotLabel: "7-9s无对白纯对白淘汰",
      receiptId: rcptLong.receiptId,
      artifactId: clipLong.artifactId,
      revisionId: clipLong.revisionId,
      blobId: clipLong.blobId,
      digest: clipLong.blobDigest,
      checkedTimesMs: [],
      startMs: 7000,
      endMs: 9000,
      verdict: "rejected",
      issues: ["stale_dialogue"],
      rationale: "收据未披露对白不得落纯对白淘汰",
    }]),
    (err: { code?: string }) => err.code === "INVALID_INPUT",
    "无披露对白证据的收据标 7-9s stale_dialogue rejected 必须拒绝",
  );
  const nonVisualAllowed = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [
    {
      shotLabel: "7-9s缺镜",
      receiptId: rcptLong.receiptId,
      artifactId: clipLong.artifactId,
      revisionId: clipLong.revisionId,
      blobId: clipLong.blobId,
      digest: clipLong.blobDigest,
      checkedTimesMs: [],
      startMs: 7000,
      endMs: 9000,
      verdict: "needs_replenishment",
      issues: ["missing_shot"],
      rationale: "缺镜无需画面时刻",
    },
    {
      shotLabel: "7-9s待核",
      receiptId: rcptLong.receiptId,
      artifactId: clipLong.artifactId,
      revisionId: clipLong.revisionId,
      blobId: clipLong.blobId,
      digest: clipLong.blobDigest,
      checkedTimesMs: [],
      startMs: 7000,
      endMs: 9000,
      verdict: "unverifiable",
      issues: ["unverifiable"],
      rationale: "待核无需画面时刻",
    },
  ]);
  assert.equal(nonVisualAllowed.length, 2);
  assert.equal(nonVisualAllowed[0]?.visualVerified, false);

  // 反证 1d：仅转写收据（显式覆盖 1–3s 与 14–16s 阳性夹具 + 缺 transcriptRangesMs 的历史未知旧数据负例）
  //          写空时刻 selected 也绝不可抹掉已有视觉否决或消除补镜缺口！
  const transcriptOnlyReceiptId = "rcpt_transcript_only_2b";
  const legacyUnknownTranscriptReceiptId = "rcpt_transcript_legacy_unknown_2b";
  const curRow = readWorkDirectorMemoryRow(runtime.database, owner, convId, work.id)!;
  const curRefs = curRow.memory.evidenceReceipts?.find(r => r.receiptId === rcptLong.receiptId)?.referenceDigests ?? [];
  const curScript = curRow.memory.evidenceReceipts?.find(r => r.receiptId === rcptLong.receiptId)?.scriptDigest ?? null;
  runtime.database.prepare(
    `UPDATE director_work_memory SET memory_json = ? WHERE work_id = ? AND owner_id = ? AND conversation_id = ?`,
  ).run(
    JSON.stringify({
      ...curRow.memory,
      evidenceReceipts: [
        ...(curRow.memory.evidenceReceipts ?? []),
        {
          receiptId: transcriptOnlyReceiptId,
          artifactId: clipLong.artifactId,
          revisionId: clipLong.revisionId,
          blobId: clipLong.blobId,
          blobDigest: clipLong.blobDigest,
          mediaKind: "video",
          sampledTimesMs: [],
          frameDigests: [],
          frames: [],
          visualAuthMode: "none",
          visualSentToModel: false,
          transcriptExposed: true,
          transcriptRangesMs: [{ startMs: 1000, endMs: 3000 }, { startMs: 14000, endMs: 16000 }],
          dialogueStatus: "verified_match",
          referenceDigests: curRefs,
          scriptDigest: curScript,
          inspectedAt: now(),
        },
        {
          receiptId: legacyUnknownTranscriptReceiptId,
          artifactId: clipLong.artifactId,
          revisionId: clipLong.revisionId,
          blobId: clipLong.blobId,
          blobDigest: clipLong.blobDigest,
          mediaKind: "video",
          sampledTimesMs: [],
          frameDigests: [],
          frames: [],
          visualAuthMode: "none",
          visualSentToModel: false,
          transcriptExposed: true,
          dialogueStatus: "verified_match",
          referenceDigests: curRefs,
          scriptDigest: curScript,
          inspectedAt: now(),
        },
      ],
    }),
    work.id,
    owner,
    convId,
  );
  // 历史未知对白范围旧收据（无 transcriptRangesMs）不得用于新的纯对白淘汰或选定
  assert.throws(
    () => validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
      shotLabel: "历史未知范围纯对白淘汰",
      receiptId: legacyUnknownTranscriptReceiptId,
      artifactId: clipLong.artifactId,
      revisionId: clipLong.revisionId,
      blobId: clipLong.blobId,
      digest: clipLong.blobDigest,
      checkedTimesMs: [],
      startMs: 14000,
      endMs: 16000,
      verdict: "rejected",
      issues: ["stale_dialogue"],
      rationale: "历史未知对白范围不得支撑新纯对白淘汰",
    }]),
    (err: { code?: string }) => err.code === "INVALID_INPUT",
    "缺 transcriptRangesMs 的历史未知对白收据不得用于纯对白淘汰",
  );
  assert.throws(
    () => validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
      shotLabel: "主镜A仅文字改判",
      receiptId: transcriptOnlyReceiptId,
      artifactId: clipLong.artifactId,
      revisionId: clipLong.revisionId,
      blobId: clipLong.blobId,
      digest: clipLong.blobDigest,
      checkedTimesMs: [],
      startMs: 1000,
      endMs: 3000,
      verdict: "selected",
      rationale: "试图仅靠转写文字覆盖已有视觉否决",
    }]),
    (err: { code?: string }) => err.code === "INVALID_INPUT",
    "仅转写/文字判断绝不可抹掉已有视觉否决",
  );

  // 防绕过底线：即使库中历史存在非视觉空时刻 selected 排在视觉淘汰与补镜之后，auditMixedCutSelection 仍须守住视觉否决与补镜告警！
  const rowWithNonVis = readWorkDirectorMemoryRow(runtime.database, owner, convId, work.id)!;
  runtime.database.prepare(
    `UPDATE director_work_memory SET memory_json = ? WHERE work_id = ? AND owner_id = ? AND conversation_id = ?`,
  ).run(
    JSON.stringify({
      ...rowWithNonVis.memory,
      shotDecisions: [
        ...(rowWithNonVis.memory.shotDecisions ?? []),
        {
          shotLabel: "历史空时刻选定",
          receiptId: transcriptOnlyReceiptId,
          artifactId: clipLong.artifactId,
          revisionId: clipLong.revisionId,
          blobId: clipLong.blobId,
          digest: clipLong.blobDigest,
          checkedTimesMs: [],
          startMs: 1000,
          endMs: 3000,
          verdict: "selected",
          rationale: "历史非视觉空时刻 selected",
          visualVerified: false,
          scriptDigest: curScript,
          referenceDigests: curRefs,
          decidedAt: now(),
        },
        {
          shotLabel: "缺口位",
          receiptId: transcriptOnlyReceiptId,
          artifactId: clipLong.artifactId,
          revisionId: clipLong.revisionId,
          blobId: clipLong.blobId,
          digest: clipLong.blobDigest,
          checkedTimesMs: [],
          verdict: "selected",
          rationale: "历史非视觉空时刻试图消警",
          visualVerified: false,
          scriptDigest: curScript,
          referenceDigests: curRefs,
          decidedAt: now(),
        },
      ],
    }),
    work.id,
    owner,
    convId,
  );
  const auditStillRejected = auditMixedCutSelection(
    runtime.database,
    blobs,
    turn.ctx,
    { workId: work.id, inputs: [clipLong.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 1000, durationMs: 2000, originalGain: 1 }] },
    { userText: authText },
  );
  assert.equal(auditStillRejected.status, "blocked", "历史非视觉空时刻 selected 绝不可抹掉已有视觉否决");
  assert.ok(auditStillRejected.blockingIssues.some(b => b.code === "rejected_clip"));

  // 审查另一干净窗 [14000, 16000) 时，缺口位的非视觉空时刻 selected 也绝不可消掉补镜告警！
  const auditGapStillOn = auditMixedCutSelection(
    runtime.database,
    blobs,
    turn.ctx,
    { workId: work.id, inputs: [clipLong.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 14000, durationMs: 2000, originalGain: 1 }] },
    { userText: authText },
  );
  assert.ok(
    auditGapStillOn.warnings.some(w => w.code === "unresolved_replenishment_gap" && w.message.includes("缺口位")),
    "非视觉空时刻 selected 绝不可消除需要补镜的视觉缺口告警",
  );

  // 正面同窗双向真改判：拿窗内真帧 [1500] 显式改判 selected -> 放行；再拿 [1500] 改判 rejected -> 重拦！
  const realSelect = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
    shotLabel: "主镜A真改判",
    receiptId: rcptLong.receiptId,
    artifactId: clipLong.artifactId,
    revisionId: clipLong.revisionId,
    blobId: clipLong.blobId,
    digest: clipLong.blobDigest,
    checkedTimesMs: [1500],
    startMs: 1000,
    endMs: 3000,
    verdict: "selected",
    rationale: "实测1500ms帧确认可用，同窗真改判",
  }]);
  upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, shotDecisions: realSelect }, turn.messageId);
  const auditAfterRealSelect = auditMixedCutSelection(
    runtime.database,
    blobs,
    turn.ctx,
    { workId: work.id, inputs: [clipLong.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 1000, durationMs: 2000, originalGain: 1 }] },
    { userText: authText },
  );
  assert.equal(auditAfterRealSelect.blockingIssues.length, 0, "同窗实发真帧 [1500] 真改判应解除淘汰");

  const realRejectAgain = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
    shotLabel: "主镜A再淘汰",
    receiptId: rcptLong.receiptId,
    artifactId: clipLong.artifactId,
    revisionId: clipLong.revisionId,
    blobId: clipLong.blobId,
    digest: clipLong.blobDigest,
    checkedTimesMs: [1500],
    startMs: 1000,
    endMs: 3000,
    verdict: "rejected",
    issues: ["wrong_wardrobe"],
    rationale: "复审1500ms帧服装不符再次淘汰",
  }]);
  upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, shotDecisions: realRejectAgain }, turn.messageId);
  const auditAfterRealRejectAgain = auditMixedCutSelection(
    runtime.database,
    blobs,
    turn.ctx,
    { workId: work.id, inputs: [clipLong.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 1000, durationMs: 2000, originalGain: 1 }] },
    { userText: authText },
  );
  assert.equal(auditAfterRealRejectAgain.status, "blocked", "同窗双向真改判再次淘汰必须重新拦截");

  // 仅重看不算改判：再次记录同窗真帧收据，不写新决定 -> 仍拦截
  recordVisualReadReceipt(runtime.database, blobs, now(), turn.ctx, {
    workId: work.id,
    artifactId: clipLong.artifactId,
    revisionId: clipLong.revisionId,
    revisionNumber: 1,
    blobId: clipLong.blobId,
    blobDigest: clipLong.blobDigest,
    mediaKind: "video",
    sampledFrames: [
      { timeMs: 1500, role: "explicit", reason: "仅重看", frameDigest: "fd_long_1500_r2", width: 320, height: 180, bytes: 700, sentAt: now() },
    ],
    authorizedRangesMs: null,
    durationMs: 20_000,
    hasAudio: true,
  });
  assert.equal(
    auditMixedCutSelection(
      runtime.database,
      blobs,
      turn.ctx,
      { workId: work.id, inputs: [clipLong.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 1000, durationMs: 2000, originalGain: 1 }] },
      { userText: authText },
    ).status,
    "blocked",
    "仅重看不得解除同窗视觉淘汰",
  );

  // 正面文字判断边界：纯对白淘汰（无视觉否决、visualVerified=false）在另一独立窗 [14000, 16000) 允许经合规对白转写收据改判！
  const textOnlyReject = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
    shotLabel: "纯对白窗",
    receiptId: transcriptOnlyReceiptId,
    artifactId: clipLong.artifactId,
    revisionId: clipLong.revisionId,
    blobId: clipLong.blobId,
    digest: clipLong.blobDigest,
    checkedTimesMs: [],
    startMs: 14000,
    endMs: 16000,
    verdict: "rejected",
    issues: ["stale_dialogue"],
    rationale: "初判对白存疑（纯文字淘汰，无视觉否决）",
  }]);
  upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, shotDecisions: textOnlyReject }, turn.messageId);
  assert.equal(
    auditMixedCutSelection(
      runtime.database,
      blobs,
      turn.ctx,
      { workId: work.id, inputs: [clipLong.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 14000, durationMs: 2000, originalGain: 1 }] },
      { userText: authText },
    ).status,
    "blocked",
    "纯对白淘汰同样生效",
  );
  const textOnlyOverride = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
    shotLabel: "纯对白窗改判",
    receiptId: transcriptOnlyReceiptId,
    artifactId: clipLong.artifactId,
    revisionId: clipLong.revisionId,
    blobId: clipLong.blobId,
    digest: clipLong.blobDigest,
    checkedTimesMs: [],
    startMs: 14000,
    endMs: 16000,
    verdict: "selected",
    rationale: "复核对白词界匹配现行脚本，改判通过",
  }]);
  upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, shotDecisions: textOnlyOverride }, turn.messageId);
  assert.equal(
    auditMixedCutSelection(
      runtime.database,
      blobs,
      turn.ctx,
      { workId: work.id, inputs: [clipLong.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 14000, durationMs: 2000, originalGain: 1 }] },
      { userText: authText },
    ).blockingIssues.length,
    0,
    "纯文字对白淘汰（无视觉否决）允许经合规对白匹配收据改判",
  );
});

test("Phase2b-2. replace 保留 needs_replenishment、跨标签改判后 replace 不复活旧否决、merge unverifiable 不洗白、禁借他镜切点改 lockCut", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-n1-p2b-mem-"));
  let tick = 0;
  const now = () => new Date(Date.parse("2026-04-08T00:00:00.000Z") + (++tick) * 1000).toISOString();
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    clearShotSelectionMemoryCaches();
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const owner = "u-p2b-mem";
  const convId = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "2b记忆反证" }).conversation.id;
  const work = createWork(runtime.database, now(), { ownerId: owner, conversationId: convId }, "2b记忆作品");
  const blobs = runtime.production!.blobs;
  // 注意：用户消息明确锁定了第 1 镜 2-6 秒！模型绝不可借此对任意镜头设或解除 lockCut！
  const lockedOtherShotText = "第 1 镜锁定 0:02-0:06，请看画面核对人物服装并选镜混剪成片，别选错人。";
  const turn = createRunningTurn(runtime, owner, convId, lockedOtherShotText, now());

  const clip1 = seedMedia(runtime, owner, convId, work.id, "镜头1", Buffer.from("mem-2b-clip1"), "video/mp4", 8000, now());
  const clip2 = seedMedia(runtime, owner, convId, work.id, "镜头2", Buffer.from("mem-2b-clip2"), "video/mp4", 8000, now());
  const clip3 = seedMedia(runtime, owner, convId, work.id, "镜头3", Buffer.from("mem-2b-clip3"), "video/mp4", 8000, now());

  const mkRcpt = (clip: typeof clip1, tag: string) => recordVisualReadReceipt(runtime.database, blobs, now(), turn.ctx, {
    workId: work.id,
    artifactId: clip.artifactId,
    revisionId: clip.revisionId,
    revisionNumber: 1,
    blobId: clip.blobId,
    blobDigest: clip.blobDigest,
    mediaKind: "video",
    sampledFrames: [
      { timeMs: 1000, role: "head", reason: tag, frameDigest: `fd_${tag}_1000`, width: 320, height: 180, bytes: 600, sentAt: now() },
      { timeMs: 4000, role: "mid", reason: tag, frameDigest: `fd_${tag}_4000`, width: 320, height: 180, bytes: 600, sentAt: now() },
    ],
    authorizedRangesMs: null,
    durationMs: 8000,
    hasAudio: false,
  });
  const r1 = mkRcpt(clip1, "c1");
  const r2 = mkRcpt(clip2, "c2");
  const r3 = mkRcpt(clip3, "c3");

  const writeDec = (
    items: Parameters<typeof validateShotDecisions>[5],
    mode: "merge" | "replace" = "merge",
  ) => {
    const validated = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, items);
    return upsertWorkDirectorMemory(
      runtime.database,
      now(),
      { ownerId: owner, conversationId: convId },
      { workId: work.id, mode, shotDecisions: validated },
      turn.messageId,
    );
  };

  // 1) 写入：clip1 先被 "标签A" rejected，再由 "标签B" 跨标签真改判 selected；clip2 标 needs_replenishment；clip3 标 rejected。
  writeDec([{
    shotLabel: "标签A",
    receiptId: r1.receiptId,
    artifactId: clip1.artifactId,
    revisionId: clip1.revisionId,
    blobId: clip1.blobId,
    digest: clip1.blobDigest,
    checkedTimesMs: [1000],
    startMs: 0,
    endMs: 3000,
    verdict: "rejected",
    issues: ["wrong_person"],
    rationale: "初看错人淘汰",
  }]);
  writeDec([{
    shotLabel: "标签B",
    receiptId: r1.receiptId,
    artifactId: clip1.artifactId,
    revisionId: clip1.revisionId,
    blobId: clip1.blobId,
    digest: clip1.blobDigest,
    checkedTimesMs: [1000],
    startMs: 0,
    endMs: 3000,
    verdict: "selected",
    rationale: "跨标签同窗真改判采用",
  }]);
  writeDec([{
    shotLabel: "补镜位2",
    receiptId: r2.receiptId,
    artifactId: clip2.artifactId,
    revisionId: clip2.revisionId,
    blobId: clip2.blobId,
    digest: clip2.blobDigest,
    checkedTimesMs: [1000],
    verdict: "needs_replenishment",
    issues: ["missing_shot"],
    rationale: "需要补拍镜头2",
  }]);
  writeDec([{
    shotLabel: "淘汰位3",
    receiptId: r3.receiptId,
    artifactId: clip3.artifactId,
    revisionId: clip3.revisionId,
    blobId: clip3.blobId,
    digest: clip3.blobDigest,
    checkedTimesMs: [1000],
    verdict: "rejected",
    issues: ["wrong_wardrobe"],
    rationale: "服装不符淘汰",
  }]);

  // 2) 执行 replace（只写 clip1 的另一个窗口 [3000, 6000)）：
  //    - 必须保留 clip2 的 needs_replenishment（不丢失补镜缺口）！
  //    - 必须保留 clip3 的 rejected！
  //    - 绝不能复活 clip1 [0, 3000) 已被跨标签真改判推翻的旧 rejected！
  writeDec([{
    shotLabel: "后段窗",
    receiptId: r1.receiptId,
    artifactId: clip1.artifactId,
    revisionId: clip1.revisionId,
    blobId: clip1.blobId,
    digest: clip1.blobDigest,
    checkedTimesMs: [4000],
    startMs: 3000,
    endMs: 6000,
    verdict: "selected",
    rationale: "replace 仅更新后段窗",
  }], "replace");

  const auditClip1AfterReplace = auditMixedCutSelection(
    runtime.database,
    blobs,
    turn.ctx,
    { workId: work.id, inputs: [clip1.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }] },
    { userText: "请看画面核对人物服装并选镜混剪成片" },
  );
  assert.equal(
    auditClip1AfterReplace.blockingIssues.length,
    0,
    "跨标签改判 selected 后执行 replace 绝不可复活已被推翻的旧 rejected",
  );
  assert.ok(
    auditClip1AfterReplace.warnings.some(w => w.code === "unresolved_replenishment_gap" && w.message.includes("补镜位2")),
    "replace 必须保留未解决的 needs_replenishment 补镜缺口",
  );

  const auditClip3AfterReplace = auditMixedCutSelection(
    runtime.database,
    blobs,
    turn.ctx,
    { workId: work.id, inputs: [clip3.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }] },
    { userText: "请看画面核对人物服装并选镜混剪成片" },
  );
  assert.equal(auditClip3AfterReplace.status, "blocked", "replace 仍应保留未改判的 rejected");

  // 3) merge 同标签同域的 unverifiable 绝不可静默洗掉 rejected 或 needs_replenishment！
  writeDec([
    {
      shotLabel: "淘汰位3",
      receiptId: r3.receiptId,
      artifactId: clip3.artifactId,
      revisionId: clip3.revisionId,
      blobId: clip3.blobId,
      digest: clip3.blobDigest,
      checkedTimesMs: [1000],
      verdict: "unverifiable",
      rationale: "同标签同域写入 unverifiable 不得洗白淘汰",
    },
    {
      shotLabel: "补镜位2",
      receiptId: r2.receiptId,
      artifactId: clip2.artifactId,
      revisionId: clip2.revisionId,
      blobId: clip2.blobId,
      digest: clip2.blobDigest,
      checkedTimesMs: [1000],
      verdict: "unverifiable",
      rationale: "同标签同域写入 unverifiable 不得洗白补镜缺口",
    },
  ], "merge");

  const auditClip3AfterUnverifiable = auditMixedCutSelection(
    runtime.database,
    blobs,
    turn.ctx,
    { workId: work.id, inputs: [clip3.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }] },
    { userText: "请看画面核对人物服装并选镜混剪成片" },
  );
  assert.equal(auditClip3AfterUnverifiable.status, "blocked", "merge 同标签同域 unverifiable 绝不可洗掉既有 rejected");
  assert.ok(auditClip3AfterUnverifiable.blockingIssues.some(b => b.code === "rejected_clip"));

  const auditGapAfterUnverifiable = auditMixedCutSelection(
    runtime.database,
    blobs,
    turn.ctx,
    { workId: work.id, inputs: [clip1.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }] },
    { userText: "请看画面核对人物服装并选镜混剪成片" },
  );
  assert.ok(
    auditGapAfterUnverifiable.warnings.some(w => w.code === "unresolved_replenishment_gap" && w.message.includes("补镜位2")),
    "merge 同标签同域 unverifiable 绝不可洗掉既有 needs_replenishment",
  );

  // 4) 禁止因用户另一镜有切点（第 1 镜锁定 0:02-0:06）就允许模型经 shotDecisions 对任意镜新增或解除 lockCut！
  assert.throws(
    () => upsertWorkDirectorMemory(
      runtime.database,
      now(),
      { ownerId: owner, conversationId: convId },
      {
        workId: work.id,
        shotDecisions: [{
          shotLabel: "第2镜私锁",
          receiptId: r2.receiptId,
          artifactId: clip2.artifactId,
          revisionId: clip2.revisionId,
          blobId: clip2.blobId,
          digest: clip2.blobDigest,
          checkedTimesMs: [1000],
          verdict: "selected",
          rationale: "借第1镜有切点试图私锁第2镜",
          lockCut: true,
        }],
      },
      turn.messageId,
    ),
    (err: { code?: string }) => err.code === "AUTHORIZATION_REQUIRED",
    "用户另一镜有切点时，模型仍不得经 shotDecisions 擅自新增任意 lockCut",
  );

  // 库中既有锁点也绝不可借用户另一镜有切点经 shotDecisions 解除（lockCut: false）！
  const memBeforeUnlock = readWorkDirectorMemoryRow(runtime.database, owner, convId, work.id)!;
  runtime.database.prepare(
    `UPDATE director_work_memory SET memory_json = ? WHERE work_id = ? AND owner_id = ? AND conversation_id = ?`,
  ).run(
    JSON.stringify({
      ...memBeforeUnlock.memory,
      shotDecisions: [
        ...(memBeforeUnlock.memory.shotDecisions ?? []),
        {
          shotLabel: "历史已锁镜",
          receiptId: r2.receiptId,
          artifactId: clip2.artifactId,
          revisionId: clip2.revisionId,
          blobId: clip2.blobId,
          digest: clip2.blobDigest,
          checkedTimesMs: [1000],
          startMs: 0,
          endMs: 3000,
          verdict: "selected",
          rationale: "历史已锁切点",
          lockCut: true,
          visualVerified: true,
          decidedAt: now(),
        },
      ],
    }),
    work.id,
    owner,
    convId,
  );
  assert.throws(
    () => upsertWorkDirectorMemory(
      runtime.database,
      now(),
      { ownerId: owner, conversationId: convId },
      {
        workId: work.id,
        shotDecisions: [{
          shotLabel: "历史已锁镜",
          receiptId: r2.receiptId,
          artifactId: clip2.artifactId,
          revisionId: clip2.revisionId,
          blobId: clip2.blobId,
          digest: clip2.blobDigest,
          checkedTimesMs: [1000],
          startMs: 0,
          endMs: 3000,
          verdict: "selected",
          rationale: "借另一镜有切点试图解除已有锁点",
          lockCut: false,
        }],
      },
      turn.messageId,
    ),
    (err: { code?: string }) => err.code === "AUTHORIZATION_REQUIRED",
    "用户另一镜有切点时，模型仍不得经 shotDecisions 解除已有 lockCut",
  );
});

test("Phase2c-2. 单endMs全链路、同异标签merge/replace防无帧抹视觉否决、收据派生限制usage(参考/QC禁越权,read_artifact兼容)", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-n1-p2c-e2e-"));
  let tick = 0;
  const now = () => new Date(Date.parse("2026-04-09T01:00:00.000Z") + (++tick) * 1000).toISOString();
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    clearShotSelectionMemoryCaches();
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const owner = "u-p2c-e2e";
  const convId = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "2c端到端返修" }).conversation.id;
  const work = createWork(runtime.database, now(), { ownerId: owner, conversationId: convId }, "2c端到端作品");
  const blobs = runtime.production!.blobs;
  const authText = "请看画面和参考图核对人物服装，并核对口播台词，选对人的镜头混剪成片，别选错人。";
  const turn = createRunningTurn(runtime, owner, convId, authText, now());

  const clipWin = seedMedia(runtime, owner, convId, work.id, "单end窗镜头", Buffer.from("p2c-win-clip"), "video/mp4", 20_000, now());
  const clipUsage = seedMedia(runtime, owner, convId, work.id, "用途隔离镜头", Buffer.from("p2c-usage-clip"), "video/mp4", 10_000, now());
  const clipQcOnly = seedMedia(runtime, owner, convId, work.id, "仅QC镜头", Buffer.from("p2c-qconly-clip"), "video/mp4", 10_000, now());

  const mkRcpt = (
    clip: typeof clipWin,
    times: number[],
    tag: string,
    usage?: "shot_selection" | "visual_read" | "cutaway" | "reference" | "replenishment" | "qc_review" | "general",
  ) => recordVisualReadReceipt(runtime.database, blobs, now(), turn.ctx, {
    workId: work.id,
    artifactId: clip.artifactId,
    revisionId: clip.revisionId,
    revisionNumber: 1,
    blobId: clip.blobId,
    blobDigest: clip.blobDigest,
    mediaKind: "video",
    sampledFrames: times.map(timeMs => ({
      timeMs, role: "explicit", reason: `${tag}@${timeMs}`, frameDigest: `fd_${tag}_${timeMs}`, width: 320, height: 180, bytes: 600, sentAt: now(),
    })),
    authorizedRangesMs: null,
    durationMs: 20_000,
    hasAudio: true,
    ...(usage ? { usage } : {}),
  });

  const appendTranscriptOnlyReceipt = (
    clip: typeof clipWin,
    receiptId: string,
    transcriptRangesMs: Array<{ startMs: number; endMs: number }> = [{ startMs: 0, endMs: 3000 }],
  ) => {
    const row = readWorkDirectorMemoryRow(runtime.database, owner, convId, work.id)!;
    runtime.database.prepare(
      `UPDATE director_work_memory SET memory_json = ? WHERE work_id = ? AND owner_id = ? AND conversation_id = ?`,
    ).run(
      JSON.stringify({
        ...row.memory,
        evidenceReceipts: [
          ...(row.memory.evidenceReceipts ?? []),
          {
            receiptId,
            artifactId: clip.artifactId,
            revisionId: clip.revisionId,
            blobId: clip.blobId,
            blobDigest: clip.blobDigest,
            mediaKind: "video",
            sampledTimesMs: [],
            frameDigests: [],
            frames: [],
            visualAuthMode: "none",
            visualSentToModel: false,
            transcriptExposed: true,
            transcriptRangesMs,
            dialogueStatus: "verified_match",
            usage: "shot_selection",
            referenceDigests: [],
            scriptDigest: null,
            inspectedAt: now(),
          },
        ],
      }),
      work.id,
      owner,
      convId,
    );
  };

  const auditClip = (clip: typeof clipWin, startMs: number, durationMs: number) => auditMixedCutSelection(
    runtime.database,
    blobs,
    turn.ctx,
    { workId: work.id, inputs: [clip.ref], segments: [{ kind: "video", inputSlot: 0, startMs, durationMs, originalGain: 1 }] },
    { userText: authText },
  );

  // ① 单给 endMs:3000：校验/入库/重读/审查半开 [0,3000)（15000ms 与 3000ms 均在窗外；[10s,12s) 不受 [0,3s) 淘汰影响）
  await t.test("① 单给 endMs:3000 全链路半开 [0,3000) 与仅 startMs 兼容", () => {
    const rWin = mkRcpt(clipWin, [1500, 3000, 11000, 15000], "win", "shot_selection");
    for (const outTime of [3000, 15000]) {
      assert.throws(
        () => validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
          shotLabel: "单end越界",
          receiptId: rWin.receiptId,
          artifactId: clipWin.artifactId,
          revisionId: clipWin.revisionId,
          blobId: clipWin.blobId,
          digest: clipWin.blobDigest,
          checkedTimesMs: [outTime],
          endMs: 3000,
          verdict: "selected",
          rationale: "单endMs窗外时刻",
        }]),
        (err: { code?: string }) => err.code === "INVALID_INPUT",
        `单给 endMs:3000 时 t=${outTime}ms 必须被判为窗外`,
      );
    }
    const endOnlyRej = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
      shotLabel: "单end淘汰",
      receiptId: rWin.receiptId,
      artifactId: clipWin.artifactId,
      revisionId: clipWin.revisionId,
      blobId: clipWin.blobId,
      digest: clipWin.blobDigest,
      checkedTimesMs: [1500],
      endMs: 3000,
      verdict: "rejected",
      issues: ["wrong_person"],
      rationale: "前3秒错人",
    }]);
    assert.equal(endOnlyRej[0]?.startMs, 0, "validateShotDecisions 单给 endMs 必须正规化 startMs=0");
    assert.equal(endOnlyRej[0]?.endMs, 3000);
    assert.equal(endOnlyRej[0]?.visualVerified, true);
    // 声称视觉缺陷（7-9s 错人）时，空时刻与窗外 1500ms 均必拒；无画面需求的纯对白/缺镜/待核仍放行
    for (const badTimes of [[], [1500]] as const) {
      assert.throws(
        () => validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
          shotLabel: "7-9s无帧错人",
          receiptId: rWin.receiptId,
          artifactId: clipWin.artifactId,
          revisionId: clipWin.revisionId,
          blobId: clipWin.blobId,
          digest: clipWin.blobDigest,
          checkedTimesMs: [...badTimes],
          startMs: 7000,
          endMs: 9000,
          verdict: "rejected",
          issues: ["wrong_person"],
          rationale: "收据无7-9s帧不得以空时刻或窗外帧落视觉淘汰",
        }]),
        (err: { code?: string }) => err.code === "INVALID_INPUT",
        `7-9s wrong_person checkedTimesMs=${JSON.stringify(badTimes)} 必拒`,
      );
    }
    // 无披露对白证据的 rWin 标 7-9s 纯对白淘汰必拒；不扩大到缺镜/待核
    assert.throws(
      () => validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [
        { shotLabel: "7-9s无对白纯对白", receiptId: rWin.receiptId, artifactId: clipWin.artifactId, revisionId: clipWin.revisionId, blobId: clipWin.blobId, digest: clipWin.blobDigest, checkedTimesMs: [], startMs: 7000, endMs: 9000, verdict: "rejected", issues: ["stale_dialogue"], rationale: "无披露对白不可落纯对白淘汰" },
      ]),
      (err: { code?: string }) => err.code === "INVALID_INPUT",
      "无披露对白证据的视觉收据不得标 7-9s 无帧纯对白淘汰",
    );
    const nonVisWin = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [
      { shotLabel: "7-9s缺镜", receiptId: rWin.receiptId, artifactId: clipWin.artifactId, revisionId: clipWin.revisionId, blobId: clipWin.blobId, digest: clipWin.blobDigest, checkedTimesMs: [], startMs: 7000, endMs: 9000, verdict: "needs_replenishment", issues: ["missing_shot"], rationale: "缺镜" },
      { shotLabel: "7-9s待核", receiptId: rWin.receiptId, artifactId: clipWin.artifactId, revisionId: clipWin.revisionId, blobId: clipWin.blobId, digest: clipWin.blobDigest, checkedTimesMs: [], startMs: 7000, endMs: 9000, verdict: "unverifiable", issues: ["unverifiable"], rationale: "待核" },
    ]);
    assert.equal(nonVisWin.length, 2);
    assert.equal(nonVisWin[0]?.visualVerified, false);
    upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, shotDecisions: endOnlyRej }, turn.messageId);
    assert.equal(auditClip(clipWin, 0, 3000).status, "blocked", "[0,3000) 应被单endMs淘汰拦截");
    assert.equal(auditClip(clipWin, 10000, 2000).status, "verified", "单endMs:3000 绝不能当作全片淘汰拦截 [10s,12s)");

    // 兼容仅 startMs:14000（[14s, +∞)）：拦截 [14s,16s) 不拦截 [10s,12s)
    const startOnlyRej = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
      shotLabel: "单start淘汰",
      receiptId: rWin.receiptId,
      artifactId: clipWin.artifactId,
      revisionId: clipWin.revisionId,
      blobId: clipWin.blobId,
      digest: clipWin.blobDigest,
      checkedTimesMs: [15000],
      startMs: 14000,
      verdict: "rejected",
      issues: ["wrong_person"],
      rationale: "14秒后错人",
    }]);
    assert.equal(startOnlyRej[0]?.startMs, 14000);
    assert.equal(startOnlyRej[0]?.endMs, undefined);
    upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, shotDecisions: startOnlyRej }, turn.messageId);
    assert.equal(auditClip(clipWin, 14000, 2000).status, "blocked", "仅 startMs:14000 应拦截 [14s,16s)");
    assert.equal(auditClip(clipWin, 10000, 2000).status, "verified", "仅 startMs:14000 不得拦截 [10s,12s)");
  });

  // ② 同/异标签 × merge/replace 重读：视觉错人 rejected -> 仅对白 stale_dialogue rejected 无帧 -> 仅转写 selected 无帧 -> 真帧改判
  await t.test("② 同异标签 merge/replace 重读防无帧判断抹去视觉否决与真帧改判", () => {
    const matrix: Array<{ labelMode: "same" | "diff"; writeMode: "merge" | "replace" }> = [
      { labelMode: "same", writeMode: "merge" },
      { labelMode: "diff", writeMode: "merge" },
      { labelMode: "same", writeMode: "replace" },
      { labelMode: "diff", writeMode: "replace" },
    ];
    for (const { labelMode, writeMode } of matrix) {
      const tag = `${labelMode}_${writeMode}`;
      const clip = seedMedia(runtime, owner, convId, work.id, `链_${tag}`, Buffer.from(`p2c-chain-${tag}`), "video/mp4", 10_000, now());
      const rVis = mkRcpt(clip, [1500, 6000], tag, "shot_selection");
      const rTxtId = `rcpt_txt_${tag}`;
      appendTranscriptOnlyReceipt(clip, rTxtId);

      const lbl1 = `镜_${tag}`;
      const lbl2 = labelMode === "same" ? lbl1 : `镜_${tag}_对白`;
      const lbl3 = labelMode === "same" ? lbl1 : `镜_${tag}_改判`;

      const dVisRej = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
        shotLabel: lbl1, receiptId: rVis.receiptId, artifactId: clip.artifactId, revisionId: clip.revisionId, blobId: clip.blobId,
        digest: clip.blobDigest, checkedTimesMs: [1500], endMs: 3000, verdict: "rejected", issues: ["wrong_person"], rationale: "视觉错人",
      }]);
      upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, mode: "merge", shotDecisions: dVisRej }, turn.messageId);

      const dTxtRej = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
        shotLabel: lbl2, receiptId: rTxtId, artifactId: clip.artifactId, revisionId: clip.revisionId, blobId: clip.blobId,
        digest: clip.blobDigest, checkedTimesMs: [], startMs: 0, endMs: 3000, verdict: "rejected", issues: ["stale_dialogue"], rationale: "仅对白旧稿",
      }]);
      upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, mode: writeMode, shotDecisions: dTxtRej }, turn.messageId);

      // 补镜与异窗真帧选定同样不得抹掉 [0,3000) 视觉否决（补镜挂在 lbl3，便于末尾同窗真帧改判一并验证解缺口且不污染后续子测试）
      const dGapAndOtherWin = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [
        {
          shotLabel: lbl3, receiptId: rVis.receiptId, artifactId: clip.artifactId, revisionId: clip.revisionId, blobId: clip.blobId,
          digest: clip.blobDigest, checkedTimesMs: [1500], startMs: 0, endMs: 3000, verdict: "needs_replenishment", issues: ["missing_shot"], rationale: "需补镜",
        },
        {
          shotLabel: lbl3, receiptId: rVis.receiptId, artifactId: clip.artifactId, revisionId: clip.revisionId, blobId: clip.blobId,
          digest: clip.blobDigest, checkedTimesMs: [6000], startMs: 5000, endMs: 8000, verdict: "selected", rationale: "异窗真帧选用",
        },
      ]);
      upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, mode: writeMode, shotDecisions: dGapAndOtherWin }, turn.messageId);

      // 紧接重读并尝试仅转写无帧 selected：validateShotDecisions 必拒；即便绕过直写 upsertWorkDirectorMemory，审查仍须保持视觉否决！
      assert.throws(
        () => validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
          shotLabel: lbl3, receiptId: rTxtId, artifactId: clip.artifactId, revisionId: clip.revisionId, blobId: clip.blobId,
          digest: clip.blobDigest, checkedTimesMs: [], startMs: 0, endMs: 3000, verdict: "selected", rationale: "仅转写无帧试图清视觉否决",
        }]),
        (err: { code?: string }) => err.code === "INVALID_INPUT",
        `${tag}: 仅对白 rejected 后仍不得允许无帧 selected 抹掉视觉否决`,
      );
      upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, {
        workId: work.id,
        mode: writeMode,
        shotDecisions: [{
          shotLabel: lbl3, receiptId: rTxtId, artifactId: clip.artifactId, revisionId: clip.revisionId, blobId: clip.blobId,
          digest: clip.blobDigest, checkedTimesMs: [], startMs: 0, endMs: 3000, verdict: "selected", visualVerified: false, rationale: "直写无帧selected",
        }],
      }, turn.messageId);
      // 再触发一次普通 merge（如追加约束）并清内存缓存模拟跨轮重读合库，不得误抹保留的视觉否决
      upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, mode: "merge", constraints: [`chk_${tag}`] }, turn.messageId);
      clearShotSelectionMemoryCaches();
      assert.equal(auditClip(clip, 0, 3000).status, "blocked", `${tag}: 重读与审查后已有视觉否决绝不能被无帧判断/补镜/异窗改判抹去`);
      assert.equal(auditClip(clip, 5000, 3000).blockingIssues.length, 0, `${tag}: 异窗 [5000,8000) 应独立放行`);

      // 真帧同窗改判 selected -> 解除；之后再做无关 replace 也不复活旧否决
      const dVisSel = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
        shotLabel: lbl3, receiptId: rVis.receiptId, artifactId: clip.artifactId, revisionId: clip.revisionId, blobId: clip.blobId,
        digest: clip.blobDigest, checkedTimesMs: [1500], startMs: 0, endMs: 3000, verdict: "selected", rationale: "真帧改判可用",
      }]);
      upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, mode: writeMode, shotDecisions: dVisSel }, turn.messageId);
      assert.equal(auditClip(clip, 0, 3000).blockingIssues.length, 0, `${tag}: 同窗真帧改判应合法解除视觉否决`);
      upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, mode: "replace", constraints: [`after_${tag}`] }, turn.messageId);
      assert.equal(auditClip(clip, 0, 3000).blockingIssues.length, 0, `${tag}: 真帧改判后再 replace 不得复活旧否决`);
    }

    // 同时间戳跨标签 ABA 双向端到端回归（同批 merge / 分步 merge / replace 落库清缓存重读 + 审查全一致）
    const tieSameNow = now();
    const tieModes = [
      { kind: "batch_merge" as const },
      { kind: "sep_merge" as const },
      { kind: "batch_replace" as const },
      { kind: "sep_replace" as const },
    ];
    for (const expected of ["selected", "rejected"] as const) {
      for (const { kind } of tieModes) {
        const tieTag = `tie_${expected}_${kind}`;
        const clip = seedMedia(runtime, owner, convId, work.id, `同戳_${tieTag}`, Buffer.from(`p2c-${tieTag}`), "video/mp4", 10_000, now());
        const rVis = mkRcpt(clip, [1500], tieTag, "shot_selection");
        const mkDec = (shotLabel: string, verdict: "selected" | "rejected") => ({
          shotLabel,
          receiptId: rVis.receiptId,
          artifactId: clip.artifactId,
          revisionId: clip.revisionId,
          blobId: clip.blobId,
          digest: clip.blobDigest,
          checkedTimesMs: [1500],
          startMs: 0,
          endMs: 3000,
          verdict,
          ...(verdict === "rejected" ? { issues: ["wrong_person" as const] } : {}),
          rationale: `${tieTag}:${shotLabel}:${verdict}`,
        });
        const rawSeq = expected === "selected"
          ? [mkDec("标签A", "selected"), mkDec("标签B", "rejected"), mkDec("标签A", "selected")]
          : [mkDec("标签A", "rejected"), mkDec("标签B", "selected"), mkDec("标签A", "rejected")];
        const validatedSeq = validateShotDecisions(runtime.database, blobs, tieSameNow, { ownerId: owner, conversationId: convId }, work.id, rawSeq);
        const mode: "merge" | "replace" = kind.endsWith("replace") ? "replace" : "merge";
        if (kind.startsWith("batch_")) {
          upsertWorkDirectorMemory(runtime.database, tieSameNow, { ownerId: owner, conversationId: convId }, { workId: work.id, mode, shotDecisions: validatedSeq }, turn.messageId);
        } else {
          for (const one of validatedSeq) {
            upsertWorkDirectorMemory(runtime.database, tieSameNow, { ownerId: owner, conversationId: convId }, { workId: work.id, mode, shotDecisions: [one] }, turn.messageId);
          }
        }
        clearShotSelectionMemoryCaches();
        const auditRes = auditClip(clip, 0, 3000);
        if (expected === "rejected") {
          assert.equal(auditRes.status, "blocked", `${tieTag}: 同时间戳 ABA 终态为 rejected 时审查必须拦截`);
        } else {
          assert.equal(auditRes.blockingIssues.length, 0, `${tieTag}: 同时间戳 ABA 终态为 selected 时审查必须放行`);
        }
      }
    }
  });

  // ③ 收据派生/限制 usage：参考/QC/cutaway 不可自报越权清选镜，保留获准 read_artifact (visual_read) 真帧选镜兼容
  await t.test("③ validateShotDecisions 收据派生/限制 usage（参考/QC禁越权, read_artifact 真帧兼容）", () => {
    const rSel = mkRcpt(clipUsage, [1500], "u_sel", "shot_selection");
    const rRef = mkRcpt(clipUsage, [1500], "u_ref", "reference");
    const rQc = mkRcpt(clipUsage, [1500], "u_qc", "qc_review");
    const rCut = mkRcpt(clipUsage, [1500], "u_cut", "cutaway");
    const rReadArt = mkRcpt(clipUsage, [1500], "u_read"); // 默认 visual_read（模拟获准 read_artifact 真帧）
    const rQcOnly = mkRcpt(clipQcOnly, [1500], "only_qc", "qc_review");

    const initUsageBlock = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [
      {
        shotLabel: "用途主镜", receiptId: rSel.receiptId, artifactId: clipUsage.artifactId, revisionId: clipUsage.revisionId, blobId: clipUsage.blobId,
        digest: clipUsage.blobDigest, checkedTimesMs: [1500], startMs: 0, endMs: 3000, verdict: "rejected", issues: ["wrong_person"], rationale: "选镜视觉淘汰",
      },
      {
        shotLabel: "用途缺口", receiptId: rSel.receiptId, artifactId: clipUsage.artifactId, revisionId: clipUsage.revisionId, blobId: clipUsage.blobId,
        digest: clipUsage.blobDigest, checkedTimesMs: [1500], verdict: "needs_replenishment", issues: ["missing_shot"], rationale: "需补主镜",
      },
    ]);
    assert.equal(initUsageBlock[0]?.usage, "shot_selection");
    upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, shotDecisions: initUsageBlock }, turn.messageId);

    const forbiddenUsageCases: Array<{ receiptId: string; usage?: "shot_selection" | "cutaway" | "reference" | "qc_review"; note: string }> = [
      { receiptId: rRef.receiptId, note: "reference收据缺省usage不可当选镜" },
      { receiptId: rRef.receiptId, usage: "shot_selection", note: "reference收据自报shot_selection必拒" },
      { receiptId: rQc.receiptId, note: "qc_review收据缺省usage不可当选镜" },
      { receiptId: rQc.receiptId, usage: "shot_selection", note: "qc_review收据自报shot_selection必拒" },
      { receiptId: rCut.receiptId, usage: "shot_selection", note: "cutaway收据自报shot_selection越权必拒" },
      { receiptId: rSel.receiptId, usage: "qc_review", note: "shot_selection收据冒充qc_review必拒" },
    ];
    for (const fc of forbiddenUsageCases) {
      assert.throws(
        () => validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
          shotLabel: "越权改判", receiptId: fc.receiptId, artifactId: clipUsage.artifactId, revisionId: clipUsage.revisionId, blobId: clipUsage.blobId,
          digest: clipUsage.blobDigest, checkedTimesMs: [1500], startMs: 0, endMs: 3000, verdict: "selected", rationale: fc.note,
          ...(fc.usage ? { usage: fc.usage } : {}),
        }]),
        (err: { code?: string }) => err.code === "INVALID_INPUT",
        fc.note,
      );
    }

    // cutaway 缺省 usage 必须从收据派生为 cutaway，qc_review/reference 显式同用途写入也绝不可清 shot_selection 淘汰或补镜缺口
    const derivedNonSel = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [
      {
        shotLabel: "用途缺口", receiptId: rCut.receiptId, artifactId: clipUsage.artifactId, revisionId: clipUsage.revisionId, blobId: clipUsage.blobId,
        digest: clipUsage.blobDigest, checkedTimesMs: [1500], startMs: 0, endMs: 3000, verdict: "selected", rationale: "cutaway收据缺省派生",
      },
      {
        shotLabel: "用途缺口", receiptId: rQc.receiptId, artifactId: clipUsage.artifactId, revisionId: clipUsage.revisionId, blobId: clipUsage.blobId,
        digest: clipUsage.blobDigest, checkedTimesMs: [1500], startMs: 0, endMs: 3000, usage: "qc_review", verdict: "selected", rationale: "QC自身结论",
      },
    ]);
    assert.equal(derivedNonSel[0]?.usage, "cutaway", "cutaway 收据缺省必须派生 cutaway 而非 shot_selection");
    assert.equal(derivedNonSel[1]?.usage, "qc_review");
    upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, shotDecisions: derivedNonSel }, turn.messageId);
    assert.equal(auditClip(clipUsage, 0, 3000).status, "blocked", "cutaway/QC 决定绝不可清除 shot_selection 视觉淘汰");

    // 绕过 validateShotDecisions 直写 upsertWorkDirectorMemory 也绝不可凭 qc_review/reference 收据伪造 shot_selection
    assert.throws(
      () => upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, {
        workId: work.id,
        shotDecisions: [{
          shotLabel: "直写越权QC", receiptId: rQc.receiptId, artifactId: clipUsage.artifactId, revisionId: clipUsage.revisionId, blobId: clipUsage.blobId,
          digest: clipUsage.blobDigest, checkedTimesMs: [1500], startMs: 0, endMs: 3000, usage: "shot_selection", verdict: "selected", visualVerified: true, rationale: "直写伪造用途",
        }],
      }, turn.messageId),
      (err: { code?: string }) => err.code === "INVALID_INPUT",
      "upsertWorkDirectorMemory 也必须拒绝 qc_review 收据伪造 shot_selection",
    );

    // 仅持 qc_review / reference 收据的镜头在选镜审查与 shotSelections 引用中也不得冒充已视觉核验选镜
    const clipRefOnly = seedMedia(runtime, owner, convId, work.id, "仅参考镜头", Buffer.from("p2c-refonly-clip"), "video/mp4", 10_000, now());
    const rRefOnly = mkRcpt(clipRefOnly, [1500], "only_ref", "reference");
    assert.equal(auditClip(clipQcOnly, 0, 3000).status, "blocked", "仅有 qc_review 收据不得视作已视觉核验选镜");
    assert.equal(auditClip(clipRefOnly, 0, 3000).status, "blocked", "仅有 reference 收据不得视作已视觉核验选镜");
    for (const [badClip, badRcpt, label] of [[clipQcOnly, rQcOnly, "qc_review"], [clipRefOnly, rRefOnly, "reference"]] as const) {
      assert.throws(
        () => auditMixedCutSelection(
          runtime.database,
          blobs,
          turn.ctx,
          { workId: work.id, inputs: [badClip.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }] },
          { userText: authText, shotSelections: [{ segmentIndex: 0, receiptId: badRcpt.receiptId, checkedTimesMs: [1500] }] },
        ),
        (err: { code?: string }) => err.code === "INVALID_INPUT",
        `shotSelections 引用 ${label} 收据必须拒绝`,
      );
    }

    // 保留获准 read_artifact (visual_read) 真帧选镜兼容：可合法改判 shot_selection 淘汰与补镜缺口，但不可冒充 qc_review / reference，且读作品参考图自动归 reference
    for (const badUsage of ["qc_review", "reference"] as const) {
      assert.throws(
        () => validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
          shotLabel: "read_artifact禁冒充", receiptId: rReadArt.receiptId, artifactId: clipUsage.artifactId, revisionId: clipUsage.revisionId, blobId: clipUsage.blobId,
          digest: clipUsage.blobDigest, checkedTimesMs: [1500], startMs: 0, endMs: 3000, usage: badUsage, verdict: "selected", rationale: `read_artifact禁冒充${badUsage}`,
        }]),
        (err: { code?: string }) => err.code === "INVALID_INPUT",
        `获准 read_artifact (visual_read) 收据不得冒充 ${badUsage}`,
      );
    }
    const readArtOverride = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
      shotLabel: "用途缺口", receiptId: rReadArt.receiptId, artifactId: clipUsage.artifactId, revisionId: clipUsage.revisionId, blobId: clipUsage.blobId,
      digest: clipUsage.blobDigest, checkedTimesMs: [1500], startMs: 0, endMs: 3000, verdict: "selected", rationale: "获准read_artifact真帧改判",
    }]);
    assert.equal(readArtOverride[0]?.usage, "shot_selection", "获准 read_artifact 真帧缺省应兼容派生为 shot_selection");
    upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, shotDecisions: readArtOverride }, turn.messageId);
    const auditAfterReadArt = auditClip(clipUsage, 0, 3000);
    assert.equal(auditAfterReadArt.status, "verified", "获准 read_artifact 真帧改判应放行");
    assert.equal(
      auditAfterReadArt.warnings.some(w => w.code === "unresolved_replenishment_gap" && w.message.includes("用途缺口")),
      false,
      "获准 read_artifact 真帧选镜应能解决同标签补镜缺口",
    );
    // 经 read_artifact 显式 shotSelections 引用也应兼容放行
    const auditReadArtCite = auditMixedCutSelection(
      runtime.database,
      blobs,
      turn.ctx,
      { workId: work.id, inputs: [clipUsage.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }] },
      { userText: authText, shotSelections: [{ segmentIndex: 0, receiptId: rReadArt.receiptId, checkedTimesMs: [1500] }] },
    );
    assert.equal(auditReadArtCite.status, "verified", "shotSelections 引用获准 read_artifact 真帧收据应兼容放行");

    // 经 read_artifact（缺省 usage）读取作品参考图时，recordVisualReadReceipt 必须按真实范围归为 reference 而非 visual_read
    const refImg = seedMedia(runtime, owner, convId, work.id, "主角参考图", Buffer.from("p2c-ref-img"), "image/png", null, now());
    const rReadRefImg = recordVisualReadReceipt(runtime.database, blobs, now(), turn.ctx, {
      workId: work.id,
      artifactId: refImg.artifactId,
      revisionId: refImg.revisionId,
      revisionNumber: 1,
      blobId: refImg.blobId,
      blobDigest: refImg.blobDigest,
      mediaKind: "image",
      sampledFrames: [{ timeMs: 0, role: "reference", reason: "read_artifact 看图", frameDigest: "fd_ref_img_0", width: 320, height: 180, bytes: 400, sentAt: now() }],
      authorizedRangesMs: null,
      durationMs: null,
      hasAudio: false,
    });
    assert.equal(rReadRefImg.usage, "reference", "read_artifact 读取当前作品参考图时必须归为 reference");
    assert.throws(
      () => validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
        shotLabel: "参考图冒充选镜", receiptId: rReadRefImg.receiptId, artifactId: refImg.artifactId, revisionId: refImg.revisionId, blobId: refImg.blobId,
        digest: refImg.blobDigest, checkedTimesMs: [0], verdict: "selected", rationale: "试图用read_artifact看参考图收据缺省当选镜",
      }]),
      (err: { code?: string }) => err.code === "INVALID_INPUT",
      "read_artifact 读取作品参考图后缺省 usage 绝不可当选镜",
    );
  });

  // ④ 纯对白决定绑定实发文本时段：无交集/空/历史未知禁纯对白否决与洗白，真实覆盖可改判，冷热一致不存原文
  await t.test("④ 纯对白局部时段绑定：无交集/空/历史未知必拒，真实覆盖可改判且不伤有实帧/缺镜/待核", () => {
    const clipTr = seedMedia(runtime, owner, convId, work.id, "局部转写镜头", Buffer.from("p2c-local-tr-clip"), "video/mp4", 6000, now());
    const curRow = readWorkDirectorMemoryRow(runtime.database, owner, convId, work.id)!;
    const curRefDigests = curRow.memory.evidenceReceipts?.at(-1)?.referenceDigests ?? [];
    const curScriptDigest = curRow.memory.evidenceReceipts?.at(-1)?.scriptDigest ?? null;

    // 写入 4 种对白收据：真实局部 [200,1910)、真实覆盖 [3500,5500)、空范围 []、历史未知（缺 transcriptRangesMs）
    const rcptPartial = "rcpt_tr_partial_200_1910";
    const rcptTail = "rcpt_tr_tail_3500_5500";
    const rcptEmpty = "rcpt_tr_empty_ranges";
    const rcptLegacyUnknown = "rcpt_tr_legacy_unknown";
    const rcptQcTr = "rcpt_tr_qc_only";
    const baseRcpt = {
      artifactId: clipTr.artifactId,
      revisionId: clipTr.revisionId,
      blobId: clipTr.blobId,
      blobDigest: clipTr.blobDigest,
      mediaKind: "video" as const,
      sampledTimesMs: [] as number[],
      frameDigests: [] as string[],
      frames: [],
      visualAuthMode: "none" as const,
      visualSentToModel: false,
      transcriptExposed: true,
      dialogueStatus: "verified_match" as const,
      usage: "shot_selection" as const,
      referenceDigests: curRefDigests,
      scriptDigest: curScriptDigest,
      inspectedAt: now(),
    };
    runtime.database.prepare(
      `UPDATE director_work_memory SET memory_json = ? WHERE work_id = ? AND owner_id = ? AND conversation_id = ?`,
    ).run(
      JSON.stringify({
        ...curRow.memory,
        evidenceReceipts: [
          ...(curRow.memory.evidenceReceipts ?? []),
          { ...baseRcpt, receiptId: rcptPartial, transcriptRangesMs: [{ startMs: 200, endMs: 1910 }] },
          { ...baseRcpt, receiptId: rcptTail, transcriptRangesMs: [{ startMs: 3500, endMs: 5500 }] },
          { ...baseRcpt, receiptId: rcptEmpty, transcriptRangesMs: [] },
          { ...baseRcpt, receiptId: rcptLegacyUnknown },
          { ...baseRcpt, receiptId: rcptQcTr, usage: "qc_review", transcriptRangesMs: [{ startMs: 0, endMs: 2000 }] },
        ],
      }),
      work.id,
      owner,
      convId,
    );
    clearShotSelectionMemoryCaches();

    // 1) 无交集（仅披露 200–1910ms，却给 3500–5500ms 标 stale_dialogue rejected 或无帧 selected）必拒
    for (const verdict of ["rejected", "selected"] as const) {
      assert.throws(
        () => validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
          shotLabel: `无交集_${verdict}`,
          receiptId: rcptPartial,
          artifactId: clipTr.artifactId,
          revisionId: clipTr.revisionId,
          blobId: clipTr.blobId,
          digest: clipTr.blobDigest,
          checkedTimesMs: [],
          startMs: 3500,
          endMs: 5500,
          verdict,
          ...(verdict === "rejected" ? { issues: ["stale_dialogue" as const] } : {}),
          rationale: "试图拿 200-1910ms 转写决定 3500-5500ms",
        }]),
        (err: { code?: string }) => err.code === "INVALID_INPUT",
        `无交集收据(200-1910ms)对 3500-5500ms 标 ${verdict} 必须拒绝`,
      );
    }

    // 2) 空范围与历史未知范围收据均不可做纯对白否决或无帧选定
    for (const [badRcptId, label] of [[rcptEmpty, "空范围"], [rcptLegacyUnknown, "历史未知范围"]] as const) {
      for (const verdict of ["rejected", "selected"] as const) {
        assert.throws(
          () => validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
            shotLabel: `${label}_${verdict}`,
            receiptId: badRcptId,
            artifactId: clipTr.artifactId,
            revisionId: clipTr.revisionId,
            blobId: clipTr.blobId,
            digest: clipTr.blobDigest,
            checkedTimesMs: [],
            startMs: 0,
            endMs: 2000,
            verdict,
            ...(verdict === "rejected" ? { issues: ["stale_dialogue" as const] } : {}),
            rationale: `${label}收据不得支撑局部纯对白判断`,
          }]),
          (err: { code?: string }) => err.code === "INVALID_INPUT",
          `${label}收据标 ${verdict} 必须拒绝`,
        );
      }
    }

    // 3) 真实覆盖 [3500, 5500) 先落纯对白淘汰 -> 无交集/历史未知收据绝不能洗掉该淘汰；同覆窗真收据可改判解除
    const tailRej = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
      shotLabel: "后段纯对白淘汰",
      receiptId: rcptTail,
      artifactId: clipTr.artifactId,
      revisionId: clipTr.revisionId,
      blobId: clipTr.blobId,
      digest: clipTr.blobDigest,
      checkedTimesMs: [],
      startMs: 3500,
      endMs: 5500,
      verdict: "rejected",
      issues: ["stale_dialogue"],
      rationale: "后段真实覆盖纯对白淘汰",
    }]);
    upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, shotDecisions: tailRej }, turn.messageId);
    assert.equal(
      auditMixedCutSelection(
        runtime.database,
        blobs,
        turn.ctx,
        { workId: work.id, inputs: [clipTr.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 3500, durationMs: 2000, originalGain: 1 }] },
        { userText: "请只查口播转写核对台词，不要查看画面帧。" },
      ).status,
      "blocked",
      "真实覆盖的纯对白淘汰应拦截 [3500,5500)",
    );
    // 直写 upsertWorkDirectorMemory 企图用无交集/历史未知收据无帧 selected 洗白也必拒
    for (const badRcptId of [rcptPartial, rcptLegacyUnknown]) {
      assert.throws(
        () => upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, {
          workId: work.id,
          shotDecisions: [{
            shotLabel: "直写洗白",
            receiptId: badRcptId,
            artifactId: clipTr.artifactId,
            revisionId: clipTr.revisionId,
            blobId: clipTr.blobId,
            digest: clipTr.blobDigest,
            checkedTimesMs: [],
            startMs: 3500,
            endMs: 5500,
            verdict: "selected",
            visualVerified: false,
            rationale: "直写试图洗白后段淘汰",
          }],
        }, turn.messageId),
        (err: { code?: string }) => err.code === "INVALID_INPUT",
        `直写 upsertWorkDirectorMemory 也不得凭 ${badRcptId} 洗白 [3500,5500) 纯对白淘汰`,
      );
    }
    // 同覆盖收据 rcptTail 合法改判解除
    const tailOverride = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
      shotLabel: "后段纯对白改判",
      receiptId: rcptTail,
      artifactId: clipTr.artifactId,
      revisionId: clipTr.revisionId,
      blobId: clipTr.blobId,
      digest: clipTr.blobDigest,
      checkedTimesMs: [],
      startMs: 3500,
      endMs: 5500,
      verdict: "selected",
      rationale: "真实覆盖后段对白复核通过",
    }]);
    upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, shotDecisions: tailOverride }, turn.messageId);
    const localAuditTurn = createRunningTurn(runtime, owner, convId, "请只查口播转写核对台词，不要查看画面帧。", now(), "local_only");
    assert.equal(
      auditMixedCutSelection(
        runtime.database,
        blobs,
        localAuditTurn.ctx,
        { workId: work.id, inputs: [clipTr.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 3500, durationMs: 2000, originalGain: 1 }] },
        { userText: "请只查口播转写核对台词，不要查看画面帧。" },
      ).blockingIssues.length,
      0,
      "真实覆盖的纯对白仍可合法改判解除",
    );

    // 4) 真实覆盖 [0, 2000)（与 [200, 1910) 有交集）冷重读后仍可纯对白否决与改判，且 qc_review 用途对白收据仍不可越权
    assert.throws(
      () => validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
        shotLabel: "QC对白越权",
        receiptId: rcptQcTr,
        artifactId: clipTr.artifactId,
        revisionId: clipTr.revisionId,
        blobId: clipTr.blobId,
        digest: clipTr.blobDigest,
        checkedTimesMs: [],
        startMs: 0,
        endMs: 2000,
        verdict: "rejected",
        issues: ["stale_dialogue"],
        rationale: "QC收据不得缺省当选镜纯对白淘汰",
      }]),
      (err: { code?: string }) => err.code === "INVALID_INPUT",
      "qc_review 用途的对白收据不可越权当 shot_selection",
    );
    clearShotSelectionMemoryCaches();
    const headRej = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
      shotLabel: "前2秒纯对白淘汰",
      receiptId: rcptPartial,
      artifactId: clipTr.artifactId,
      revisionId: clipTr.revisionId,
      blobId: clipTr.blobId,
      digest: clipTr.blobDigest,
      checkedTimesMs: [],
      startMs: 0,
      endMs: 2000,
      verdict: "rejected",
      issues: ["stale_dialogue"],
      rationale: "前2秒真实覆盖纯对白淘汰",
    }]);
    upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, shotDecisions: headRej }, turn.messageId);
    assert.equal(
      auditMixedCutSelection(
        runtime.database,
        blobs,
        turn.ctx,
        { workId: work.id, inputs: [clipTr.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 }] },
        { userText: "请只查口播转写核对台词，不要查看画面帧。" },
      ).status,
      "blocked",
      "前2秒真实覆盖纯对白淘汰生效",
    );
    const headOverride = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [{
      shotLabel: "前2秒纯对白改判",
      receiptId: rcptPartial,
      artifactId: clipTr.artifactId,
      revisionId: clipTr.revisionId,
      blobId: clipTr.blobId,
      digest: clipTr.blobDigest,
      checkedTimesMs: [],
      startMs: 0,
      endMs: 2000,
      verdict: "selected",
      rationale: "前2秒真实覆盖改判通过",
    }]);
    upsertWorkDirectorMemory(runtime.database, now(), { ownerId: owner, conversationId: convId }, { workId: work.id, shotDecisions: headOverride }, turn.messageId);
    assert.equal(
      auditMixedCutSelection(
        runtime.database,
        blobs,
        localAuditTurn.ctx,
        { workId: work.id, inputs: [clipTr.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 }] },
        { userText: "请只查口播转写核对台词，不要查看画面帧。" },
      ).blockingIssues.length,
      0,
      "前2秒真实覆盖纯对白可合法改判解除",
    );
    runtime.database.prepare("UPDATE conversations SET media_outbound_policy = 'allow_bound_model' WHERE id = ?").run(convId);

    // 5) 缺镜与待核不扩大受限（即便引用空范围/历史未知收据仍可诚实标注）
    const nonBlockers = validateShotDecisions(runtime.database, blobs, now(), { ownerId: owner, conversationId: convId }, work.id, [
      { shotLabel: "空对白缺镜", receiptId: rcptEmpty, artifactId: clipTr.artifactId, revisionId: clipTr.revisionId, blobId: clipTr.blobId, digest: clipTr.blobDigest, checkedTimesMs: [], startMs: 3500, endMs: 5500, verdict: "needs_replenishment", issues: ["missing_shot"], rationale: "缺镜" },
      { shotLabel: "历史对白待核", receiptId: rcptLegacyUnknown, artifactId: clipTr.artifactId, revisionId: clipTr.revisionId, blobId: clipTr.blobId, digest: clipTr.blobDigest, checkedTimesMs: [], startMs: 3500, endMs: 5500, verdict: "unverifiable", issues: ["unverifiable"], rationale: "待核" },
    ]);
    assert.equal(nonBlockers.length, 2);
  });

  // ⑧ B14：区分普通 library_import 图片与真实参考图身份（不污染 N1 参考基线与收据时效，同时保留真参考/显式/角色记忆/授权续剪参考）
  await t.test("⑧ B14 普通 library_import 图片不升格为参考图污染收据，真实工作参考与显式/角色记忆/授权续剪参考均保留", () => {
    const TINY_PNG_A = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const TINY_PNG_B = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    );
    const scope = { ownerId: owner, conversationId: convId };
    const authText = "请看画面核对镜头后混剪。";

    // A) 未指定导入 vs 真实参考对照：
    //    1) 无参考基线下先 recordVisualReadReceipt + selected -> verified
    const libWork = createWork(runtime.database, now(), scope, "B14导入隔离作品");
    const libClip = seedMedia(runtime, owner, convId, libWork.id, "主视频", Buffer.from("b14-lib-clip"), "video/mp4", 4000, now());
    const turn = createRunningTurn(runtime, owner, convId, authText, now());
    const rcpt = recordVisualReadReceipt(runtime.database, blobs, now(), turn.ctx, {
      workId: libWork.id,
      artifactId: libClip.artifactId,
      revisionId: libClip.revisionId,
      revisionNumber: 1,
      blobId: libClip.blobId,
      blobDigest: libClip.blobDigest,
      mediaKind: "video",
      sampledFrames: [{ timeMs: 1000, role: "head", reason: "初审真帧", frameDigest: "fd_b14_1000", width: 320, height: 180, bytes: 512 }],
      authorizedRangesMs: null,
      durationMs: 4000,
      hasAudio: false,
    });
    const selDec = validateShotDecisions(runtime.database, blobs, now(), scope, libWork.id, [{
      shotLabel: "镜头1",
      receiptId: rcpt.receiptId,
      artifactId: libClip.artifactId,
      revisionId: libClip.revisionId,
      blobId: libClip.blobId,
      digest: libClip.blobDigest,
      checkedTimesMs: [1000],
      verdict: "selected",
      rationale: "初审通过",
    }]);
    upsertWorkDirectorMemory(runtime.database, now(), scope, { workId: libWork.id, shotDecisions: selDec }, turn.messageId);

    const auditBaseline = auditMixedCutSelection(
      runtime.database,
      blobs,
      turn.ctx,
      { workId: libWork.id, inputs: [libClip.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 }] },
      { userText: authText },
    );
    assert.equal(auditBaseline.status, "verified");
    assert.deepEqual(auditBaseline.verifiedSegmentIndices, [0]);
    assert.equal(resolveWorkSelectionBaseline(runtime.database, blobs, scope, libWork.id).references.length, 0);

    //    2) 导入普通贴纸/背景图（origin_kind='library_import'，未当参考图）-> 不改 baseline.references，原收据保持 verified 不报 stale_receipt
    const stickerLib = seedMedia(runtime, owner, convId, libWork.id, "背景贴纸", TINY_PNG_A, "image/png", null, now());
    runtime.database.prepare("UPDATE artifact_revisions SET origin_kind = 'library_import' WHERE id = ?").run(stickerLib.revisionId);
    const baselineAfterSticker = resolveWorkSelectionBaseline(runtime.database, blobs, scope, libWork.id);
    assert.equal(baselineAfterSticker.references.length, 0, "普通 library_import 图片绝不得自动升格进 baseline.references");
    const auditAfterSticker = auditMixedCutSelection(
      runtime.database,
      blobs,
      turn.ctx,
      { workId: libWork.id, inputs: [libClip.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 }] },
      { userText: authText },
    );
    assert.equal(auditAfterSticker.status, "verified", "导入普通 library_import 贴纸后原收据不得误报 stale_receipt");
    assert.equal(auditAfterSticker.blockingIssues.length, 0);
    assert.deepEqual(auditAfterSticker.verifiedSegmentIndices, [0]);

    //    3) 单视频直剪仅挂一张普通 library_import 图、无角色参考/脚本 -> baseline.references 为空，不误触发选镜硬门禁
    const plainWork = createWork(runtime.database, now(), scope, "B14普通直剪作品");
    const plainClip = seedMedia(runtime, owner, convId, plainWork.id, "单视频", Buffer.from("b14-plain-clip"), "video/mp4", 4000, now());
    const plainLibImg = seedMedia(runtime, owner, convId, plainWork.id, "历史贴纸", TINY_PNG_A, "image/png", null, now());
    runtime.database.prepare("UPDATE artifact_revisions SET origin_kind = 'library_import' WHERE id = ?").run(plainLibImg.revisionId);
    assert.equal(resolveWorkSelectionBaseline(runtime.database, blobs, scope, plainWork.id).references.length, 0);
    const plainAudit = auditMixedCutSelection(
      runtime.database,
      blobs,
      turn.ctx,
      { workId: plainWork.id, inputs: [plainClip.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 }] },
      { userText: "看看画面后直接拼剪" },
    );
    assert.equal(plainAudit.blockingIssues.length, 0, "仅挂普通 library_import 图的单视频直剪不得误触发选镜硬门禁");

    // B) 显式 referenceInputs、已授权续剪允许清单、角色记忆均完整保留 library_import 参考身份（不误删也不扩大）
    const explicitBaseline = resolveWorkSelectionBaseline(runtime.database, blobs, scope, libWork.id, {
      explicitReferences: [stickerLib.ref],
    });
    assert.deepEqual(
      explicitBaseline.references.map(r => r.revisionId),
      [stickerLib.revisionId],
      "显式传入 referenceInputs 的 library_import 图片必须保留为参考图",
    );

    const contForRef: Parameters<typeof resolveContinuationVisualAuth>[2] = {
      id: newAgentId("cont"),
      owner_id: owner,
      conversation_id: convId,
      work_id: libWork.id,
      proposal_id: newAgentId("prop"),
      run_id: null,
      authorization_action_id: null,
      source_request_id: turn.ctx.requestId,
      source_message_id: turn.messageId,
      source_message_seq: 1,
      continuation_request_id: turn.ctx.requestId,
      delivery_run_id: null,
      state: "running",
      attempt_count: 1,
      max_attempts: 1,
      cancel_reason: null,
      delegation_json: JSON.stringify({
        workId: libWork.id,
        allowedRevisionIds: [stickerLib.revisionId],
        allowedBlobIds: [],
      }),
      created_at: now(),
      updated_at: now(),
    };
    const contBaseline = resolveWorkSelectionBaseline(runtime.database, blobs, scope, libWork.id, {
      activeContinuation: contForRef,
    });
    assert.deepEqual(
      contBaseline.references.map(r => r.revisionId),
      [stickerLib.revisionId],
      "已授权续剪允许清单中的 library_import 图片必须保留为参考图",
    );

    upsertWorkDirectorMemory(
      runtime.database,
      now(),
      scope,
      {
        workId: libWork.id,
        characters: [{
          name: "主角",
          wardrobe: "蓝外套",
          referenceArtifactId: stickerLib.artifactId,
          referenceRevisionId: stickerLib.revisionId,
        }],
      },
      turn.messageId,
    );
    const memRefBaseline = resolveWorkSelectionBaseline(runtime.database, blobs, scope, libWork.id);
    assert.deepEqual(
      memRefBaseline.references.map(r => r.revisionId),
      [stickerLib.revisionId],
      "登记在角色记忆中的 library_import 图片必须保留为参考图",
    );
    const auditAfterMemRef = auditMixedCutSelection(
      runtime.database,
      blobs,
      turn.ctx,
      { workId: libWork.id, inputs: [libClip.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 }] },
      { userText: authText },
    );
    assert.equal(auditAfterMemRef.status, "blocked");
    assert.ok(auditAfterMemRef.blockingIssues.some(b => b.code === "stale_receipt"), "登记为角色真参考后旧无参考收据必须过期");

    // C) 同等条件对照：真实工作参考图（origin_kind='user_upload'）变更仍使旧收据报 stale_receipt
    const uploadWork = createWork(runtime.database, now(), scope, "B14真实参考作品");
    const uploadClip = seedMedia(runtime, owner, convId, uploadWork.id, "对照主视频", Buffer.from("b14-upload-clip"), "video/mp4", 4000, now());
    const uploadRcpt = recordVisualReadReceipt(runtime.database, blobs, now(), turn.ctx, {
      workId: uploadWork.id,
      artifactId: uploadClip.artifactId,
      revisionId: uploadClip.revisionId,
      revisionNumber: 1,
      blobId: uploadClip.blobId,
      blobDigest: uploadClip.blobDigest,
      mediaKind: "video",
      sampledFrames: [{ timeMs: 1000, role: "head", reason: "对照真帧", frameDigest: "fd_b14_up_1000", width: 320, height: 180, bytes: 512 }],
      authorizedRangesMs: null,
      durationMs: 4000,
      hasAudio: false,
    });
    const uploadSel = validateShotDecisions(runtime.database, blobs, now(), scope, uploadWork.id, [{
      shotLabel: "对照镜头1",
      receiptId: uploadRcpt.receiptId,
      artifactId: uploadClip.artifactId,
      revisionId: uploadClip.revisionId,
      blobId: uploadClip.blobId,
      digest: uploadClip.blobDigest,
      checkedTimesMs: [1000],
      verdict: "selected",
      rationale: "对照初审通过",
    }]);
    upsertWorkDirectorMemory(runtime.database, now(), scope, { workId: uploadWork.id, shotDecisions: uploadSel }, turn.messageId);
    const uploadLibNoise = seedMedia(runtime, owner, convId, uploadWork.id, "未指定贴纸", TINY_PNG_A, "image/png", null, now());
    runtime.database.prepare("UPDATE artifact_revisions SET origin_kind = 'library_import' WHERE id = ?").run(uploadLibNoise.revisionId);
    assert.equal(
      auditMixedCutSelection(
        runtime.database,
        blobs,
        turn.ctx,
        { workId: uploadWork.id, inputs: [uploadClip.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 }] },
        { userText: authText },
      ).status,
      "verified",
      "未指定 library_import 不改变参考基线",
    );
    const realUploadRef = seedMedia(runtime, owner, convId, uploadWork.id, "真参考图", TINY_PNG_B, "image/png", null, now());
    const uploadRefBaseline = resolveWorkSelectionBaseline(runtime.database, blobs, scope, uploadWork.id);
    assert.deepEqual(
      uploadRefBaseline.references.map(r => r.revisionId),
      [realUploadRef.revisionId],
      "仅真实工作参考图进入 baseline.references，不含同作品未指定 library_import",
    );
    const auditAfterRealRef = auditMixedCutSelection(
      runtime.database,
      blobs,
      turn.ctx,
      { workId: uploadWork.id, inputs: [uploadClip.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 }] },
      { userText: authText },
    );
    assert.equal(auditAfterRealRef.status, "blocked", "新增真实工作参考图仍必须使旧无参考收据过期");
    assert.ok(auditAfterRealRef.blockingIssues.some(b => b.code === "stale_receipt"));
  });
});
