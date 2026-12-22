import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { InputRef, MediaContent } from "../src/shared/agent/generated/contracts.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import type { AgentRuntime } from "../src/server/agent/assembly.js";
import {
  emptyReferences,
  insertMessage,
  insertQueuedRequest,
  nextQueueSeq,
  nextSeq,
} from "../src/server/agent/conversation-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import {
  buildDecisionScopeKey,
  hasVerifiablePersistedVisualEvidence,
  hasVerifiableTranscriptEvidenceForWindow,
  isFrameTimeWithinReceiptAuth,
  isReceiptEligibleForShotSelection,
  isTimeInDeclaredDecisionWindow,
  isTimeInVisualAuthBounds,
  mergeShotDecisions,
  replaceShotDecisions,
  resolveActiveDecisionByScope,
  resolveDecisionUsageFromReceipt,
  resolveEffectiveVisualAuthMode,
  sourceWindowsOverlap,
  type ShotDecisionRecordLike,
} from "../src/server/agent/director/shot-evidence-scope.js";
import {
  auditMixedCutSelection,
  clearShotSelectionMemoryCaches,
  recordVisualReadReceipt,
  validateShotDecisions,
} from "../src/server/agent/director/shot-selection.js";
import {
  readWorkDirectorMemoryRow,
  readWorkDirectorView,
  syncShotEvidenceReceipt,
  upsertWorkDirectorMemory,
  type DirectorShotEvidenceReceiptSummary,
} from "../src/server/agent/director/work-memory.js";
import { newAgentId } from "../src/server/agent/util.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

type RevisionMediaRef = Extract<InputRef, { kind: "artifact_revision" }>;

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

function seedDummyVideoArtifact(
  runtime: AgentRuntime,
  ownerId: string,
  conversationId: string,
  workId: string,
  title: string,
  payloadSeed: string,
  now: string,
): { artifactId: string; revisionId: string; blobId: string; digest: string; blobDigest: string; ref: RevisionMediaRef } {
  const blobs = runtime.production!.blobs;
  const bytes = Buffer.from(`dummy-video-${payloadSeed}`, "utf8");
  const blob = blobs.persist(ownerId, conversationId, bytes, "video/mp4", 6000);
  const artifactId = newAgentId("art");
  runtime.database.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'video', ?, NULL, 0, ?, ?, ?)`,
  ).run(artifactId, conversationId, ownerId, title, workId, nextSeq(runtime.database, "artifacts", conversationId), now, now);
  const artifact = getArtifactRow(runtime.database, ownerId, artifactId)!;
  const content: MediaContent = {
    format: "media",
    blobId: blob.id,
    mimeType: "video/mp4",
    durationMs: 6000,
  };
  const rev = insertRevision(
    runtime.database,
    now,
    artifact,
    null,
    { title, kind: "video", content },
    null,
    "user_upload",
  );
  runtime.database.prepare("INSERT OR IGNORE INTO revision_blob_links(revision_id, blob_id) VALUES (?, ?)").run(rev.id, blob.id);
  return {
    artifactId,
    revisionId: rev.id,
    blobId: blob.id,
    digest: rev.digest,
    blobDigest: blob.digest,
    ref: {
      kind: "artifact_revision",
      artifactId,
      revisionId: rev.id,
      digest: rev.digest,
    },
  };
}

test("Phase1-1. syncShotEvidenceReceipt 时点与摘要严格成对保留、超 16 帧不截断、差异变更不误去重", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-n1-p1-pair-"));
  let tick = 0;
  const now = () => new Date(Date.parse("2026-04-01T00:00:00.000Z") + (++tick) * 1000).toISOString();
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    clearShotSelectionMemoryCaches();
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const owner = "u-pair";
  const convId = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "成对测试" }).conversation.id;
  const work = createWork(runtime.database, now(), { ownerId: owner, conversationId: convId }, "成对作品");
  const scope = { ownerId: owner, conversationId: convId, workId: work.id };

  // 核心反例：[2000, 1000] 与 ["at2000", "at1000"] 必须保持一一配对，严禁仅排序时间造成错配。
  const res1 = syncShotEvidenceReceipt(runtime.database, now(), scope, {
    receiptId: "rcpt_pair_unordered",
    artifactId: "a-1",
    revisionId: "v-1",
    blobId: "b-1",
    blobDigest: "digest-1",
    mediaKind: "video",
    sampledTimesMs: [2000, 1000],
    frameDigests: ["at2000", "at1000"],
    visualSentToModel: true,
    transcriptExposed: false,
    dialogueStatus: "skipped",
    referenceDigests: [],
    scriptDigest: null,
    inspectedAt: now(),
  });
  assert.equal(res1.updated, true);

  const row1 = readWorkDirectorMemoryRow(runtime.database, owner, convId, work.id);
  const stored1 = row1?.memory.evidenceReceipts?.find(r => r.receiptId === "rcpt_pair_unordered");
  assert.ok(stored1, "应落库收据");
  assert.deepEqual(stored1.sampledTimesMs, [1000, 2000], "时间应规范升序");
  assert.deepEqual(
    stored1.frameDigests,
    ["at1000", "at2000"],
    "frameDigests 必须随 sampledTimesMs 严格成对重排，不能错配为 [at2000, at1000]",
  );

  // 同 receiptId 仅更新 frameDigests 时不得被错误去重跳过。
  const res1Update = syncShotEvidenceReceipt(runtime.database, now(), scope, {
    receiptId: "rcpt_pair_unordered",
    artifactId: "a-1",
    revisionId: "v-1",
    blobId: "b-1",
    blobDigest: "digest-1",
    mediaKind: "video",
    sampledTimesMs: [2000, 1000],
    frameDigests: ["at2000_v2", "at1000_v2"],
    visualSentToModel: true,
    transcriptExposed: false,
    dialogueStatus: "skipped",
    referenceDigests: [],
    scriptDigest: null,
    inspectedAt: now(),
  });
  assert.equal(res1Update.updated, true, "frameDigests 变化必须更新而非静默去重");
  const stored1After = readWorkDirectorMemoryRow(runtime.database, owner, convId, work.id)
    ?.memory.evidenceReceipts?.find(r => r.receiptId === "rcpt_pair_unordered");
  assert.deepEqual(stored1After?.frameDigests, ["at1000_v2", "at2000_v2"]);

  // 20 帧乱序输入：绝不截断为 16 帧，且全部成对。
  const times20 = Array.from({ length: 20 }, (_, i) => (20 - i) * 250);
  const digests20 = times20.map(ms => `at${ms}`);
  syncShotEvidenceReceipt(runtime.database, now(), scope, {
    receiptId: "rcpt_pair_20frames",
    artifactId: "a-2",
    revisionId: "v-2",
    blobId: "b-2",
    blobDigest: "digest-2",
    mediaKind: "video",
    sampledTimesMs: times20,
    frameDigests: digests20,
    visualSentToModel: true,
    transcriptExposed: false,
    dialogueStatus: "skipped",
    referenceDigests: [],
    scriptDigest: null,
    inspectedAt: now(),
  });
  const stored20 = readWorkDirectorMemoryRow(runtime.database, owner, convId, work.id)
    ?.memory.evidenceReceipts?.find(r => r.receiptId === "rcpt_pair_20frames");
  assert.equal(stored20?.sampledTimesMs.length, 20, "20 帧不得被截断到 16 帧");
  assert.equal(stored20?.frameDigests.length, 20, "20 帧摘要不得被截断到 16 帧");
  for (let i = 0; i < 20; i++) {
    assert.equal(stored20!.frameDigests[i], `at${stored20!.sampledTimesMs[i]}`, `第 ${i} 帧时点与摘要必须成对`);
  }
});

test("Phase1-2. 65+ 存取清缓存冷启动、不跨授权、旧摘要不假装真帧、淘汰不丢失、锁点保护与隔离 SQLite 新旧快照取证", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-n1-p1-cold65-"));
  const beforeDir = await mkdtemp(path.join(tmpdir(), "frame-n1-p1-before-"));
  let tick = 0;
  const now = () => new Date(Date.parse("2026-04-02T00:00:00.000Z") + (++tick) * 1000).toISOString();
  let runtime: AgentRuntime | null = await buildLocalRuntime(dir);
  t.after(async () => {
    clearShotSelectionMemoryCaches();
    await runtime?.close();
    await rm(dir, { recursive: true, force: true });
    await rm(beforeDir, { recursive: true, force: true });
  });

  const owner = "u-cold65";
  const convId = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "冷启动65+测试" }).conversation.id;
  const work = createWork(runtime.database, now(), { ownerId: owner, conversationId: convId }, "65+作品");
  const authText = "请看画面核对人物服装，选对人的镜头混剪成片，别选错人。";
  const turn = createRunningTurn(runtime, owner, convId, authText, now());
  const blobs = runtime.production!.blobs;

  // 造 66 条视频素材（突破 32 与 64 截断阈值）
  const clips = Array.from({ length: 66 }, (_, idx) =>
    seedDummyVideoArtifact(runtime!, owner, convId, work.id, `镜头${idx + 1}`, `seed-${idx + 1}`, now()),
  );
  const legacyClip = seedDummyVideoArtifact(runtime, owner, convId, work.id, "历史旧摘要镜头", "legacy-only", now());
  const legacyRejectedClip = seedDummyVideoArtifact(runtime, owner, convId, work.id, "历史旧淘汰镜头", "legacy-rej", now());

  // 1) 先写入旧版格式历史记录（模拟旧版程序写出的仅含旧摘要与历史淘汰记录）
  const legacySummary: DirectorShotEvidenceReceiptSummary = {
    receiptId: "rcpt_legacy_summary_only",
    artifactId: legacyClip.artifactId,
    revisionId: legacyClip.revisionId,
    blobId: legacyClip.blobId,
    blobDigest: legacyClip.blobDigest,
    mediaKind: "video",
    sampledTimesMs: [1000],
    frameDigests: ["legacy_digest_1000"],
    visualSentToModel: true,
    transcriptExposed: false,
    dialogueStatus: "skipped",
    referenceDigests: [],
    scriptDigest: null,
    inspectedAt: now(),
  };
  const legacyRejectedSummary: DirectorShotEvidenceReceiptSummary = {
    receiptId: "rcpt_legacy_rejected_summary",
    artifactId: legacyRejectedClip.artifactId,
    revisionId: legacyRejectedClip.revisionId,
    blobId: legacyRejectedClip.blobId,
    blobDigest: legacyRejectedClip.blobDigest,
    mediaKind: "video",
    sampledTimesMs: [1000],
    frameDigests: ["legacy_rej_1000"],
    visualSentToModel: true,
    transcriptExposed: false,
    dialogueStatus: "skipped",
    referenceDigests: [],
    scriptDigest: null,
    inspectedAt: now(),
  };
  runtime.database.prepare(
    `INSERT INTO director_work_memory(work_id, owner_id, conversation_id, revision, memory_json, updated_at)
     VALUES (?, ?, ?, 1, ?, ?)`,
  ).run(
    work.id,
    owner,
    convId,
    JSON.stringify({
      characters: [],
      dialogues: [],
      shots: [],
      constraints: [],
      referenceSamples: [],
      shotDecisions: [{
        shotLabel: "历史淘汰镜",
        receiptId: legacyRejectedSummary.receiptId,
        artifactId: legacyRejectedClip.artifactId,
        revisionId: legacyRejectedClip.revisionId,
        blobId: legacyRejectedClip.blobId,
        digest: legacyRejectedClip.blobDigest,
        checkedTimesMs: [1000],
        verdict: "rejected",
        issues: ["wrong_person"],
        rationale: "历史旧版实测错人淘汰",
        decidedAt: now(),
      }],
      evidenceReceipts: [legacySummary, legacyRejectedSummary],
    }),
    now(),
  );
  // 留存变更前隔离 SQLite 快照副本（先 checkpoint WAL 保证独立文件自包含）
  runtime.database.pragma("wal_checkpoint(TRUNCATE)");
  const dbFilePath = (runtime.database.prepare("PRAGMA database_list").get() as { file: string }).file;
  const beforeDbPath = path.join(beforeDir, path.basename(dbFilePath));
  await copyFile(dbFilePath, beforeDbPath);

  // 2) 连续写入 66 条真实取帧收据（第 0 条带严格受限授权区间 [0, 1500)，其余全片授权），并写入 65 条决定（第 1 条为淘汰）
  const receipt0 = recordVisualReadReceipt(runtime.database, blobs, now(), turn.ctx, {
    workId: work.id,
    artifactId: clips[0]!.artifactId,
    revisionId: clips[0]!.revisionId,
    revisionNumber: 1,
    blobId: clips[0]!.blobId,
    blobDigest: clips[0]!.blobDigest,
    mediaKind: "video",
    sampledFrames: [
      { timeMs: 1000, role: "explicit", reason: "授权区间内实发帧", frameDigest: "fd_clip0_1000", width: 512, height: 288, bytes: 1200 },
    ],
    authorizedRangesMs: [{ startMs: 0, endMs: 1500 }],
    durationMs: 6000,
    hasAudio: false,
  });

  const receiptIds: string[] = [receipt0.receiptId];
  for (let idx = 1; idx < clips.length; idx++) {
    const clip = clips[idx]!;
    const r = recordVisualReadReceipt(runtime.database, blobs, now(), turn.ctx, {
      workId: work.id,
      artifactId: clip.artifactId,
      revisionId: clip.revisionId,
      revisionNumber: 1,
      blobId: clip.blobId,
      blobDigest: clip.blobDigest,
      mediaKind: "video",
      sampledFrames: [
        { timeMs: 2500, role: "mid", reason: "乱序帧B", frameDigest: `fd_clip${idx}_2500`, width: 512, height: 288, bytes: 1200 },
        { timeMs: 500, role: "head", reason: "乱序帧A", frameDigest: `fd_clip${idx}_500`, width: 512, height: 288, bytes: 1200 },
      ],
      authorizedRangesMs: null,
      durationMs: 6000,
      hasAudio: false,
    });
    receiptIds.push(r.receiptId);
  }

  for (let idx = 1; idx < clips.length; idx++) {
    const clip = clips[idx]!;
    const validated = validateShotDecisions(
      runtime.database,
      blobs,
      now(),
      { ownerId: owner, conversationId: convId },
      work.id,
      [{
        shotLabel: `镜位${idx + 1}`,
        receiptId: receiptIds[idx]!,
        artifactId: clip.artifactId,
        revisionId: clip.revisionId,
        blobId: clip.blobId,
        digest: clip.blobDigest,
        checkedTimesMs: [500, 2500],
        verdict: idx === 1 ? "rejected" : "selected",
        ...(idx === 1 ? { issues: ["wrong_person" as const] } : {}),
        rationale: idx === 1 ? "第2条素材错人淘汰" : `第${idx + 1}条合格选用`,
      }],
    );
    upsertWorkDirectorMemory(
      runtime.database,
      now(),
      { ownerId: owner, conversationId: convId },
      { workId: work.id, shotDecisions: validated },
      turn.messageId,
    );
  }

  // 3) 彻底清空进程内热缓存 + 删除磁盘缓存目录 + 关闭并重新打开同一个目录的 SQLite（真冷启动）
  clearShotSelectionMemoryCaches();
  const diskCacheDir = path.join(path.dirname(blobs.transferRoot), "director-shot-cache");
  await rm(diskCacheDir, { recursive: true, force: true });
  await runtime.close();
  runtime = await buildLocalRuntime(dir);
  const coldBlobs = runtime.production!.blobs;

  // 4) 核对 SQLite 中全部 68 条收据（2 旧 + 66 新）和 66 条决定（1 历史淘汰 + 65 新）零截断丢失
  const coldRow = readWorkDirectorMemoryRow(runtime.database, owner, convId, work.id);
  assert.ok(coldRow, "冷启动应读回作品记忆");
  assert.equal(coldRow.memory.evidenceReceipts?.length, 68, "66+ 条持久收据不得被 32/64 截断");
  assert.equal(coldRow.memory.shotDecisions?.length, 66, "65+ 条持久决定不得被 32 截断");

  // 5) 核对第 0 条（最早写入、已超过 32 和 64 淘汰线的受限收据）在 SQLite 中完整保留真实发送时间、摘要与授权区间
  const coldR0 = coldRow.memory.evidenceReceipts?.find(r => r.receiptId === receipt0.receiptId);
  assert.ok(coldR0, "第 1 条收据在 66 条写入清缓存后不得丢失");
  assert.equal(coldR0.visualAuthMode, "ranges", "受限区间授权模式必须持久化到 SQLite");
  assert.deepEqual(coldR0.authorizedRangesMs, [{ startMs: 0, endMs: 1500 }], "授权区间必须精确持久化");
  assert.ok(coldR0.frames && coldR0.frames.length === 1 && coldR0.frames[0]!.sentAt, "真实发送帧必须持久化时间、摘要与 sentAt");
  assert.equal(coldR0.frames[0]!.timeMs, 1000);
  assert.equal(coldR0.frames[0]!.frameDigest, "fd_clip0_1000");

  // 核对第 1 条乱序收据成对持久化且含 sentAt
  const coldR1 = coldRow.memory.evidenceReceipts?.find(r => r.receiptId === receiptIds[1]);
  assert.deepEqual(coldR1?.sampledTimesMs, [500, 2500]);
  assert.deepEqual(coldR1?.frameDigests, ["fd_clip1_500", "fd_clip1_2500"]);
  assert.ok(coldR1?.frames?.every(f => Boolean(f.sentAt)), "每帧真实发送时间必须落库");

  // 6) 冷启动审查第 0 条：在授权区间 [0, 1500) 内通过；越出收据自身授权窗 [1500, 3000) 或 local_only 策略下必须拦截
  const auditClip0InAuth = auditMixedCutSelection(
    runtime.database,
    coldBlobs,
    turn.ctx,
    {
      workId: work.id,
      inputs: [clips[0]!.ref],
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 1500, originalGain: 1 }],
    },
    { userText: authText },
  );
  assert.equal(auditClip0InAuth.status, "verified", "第 1 条受限收据在授权窗 [0,1500) 冷启动应有效通过");

  const auditOutOfWindow = auditMixedCutSelection(
    runtime.database,
    coldBlobs,
    turn.ctx,
    {
      workId: work.id,
      inputs: [clips[0]!.ref],
      segments: [{ kind: "video", inputSlot: 0, startMs: 1500, durationMs: 1500, originalGain: 1 }],
    },
    { userText: authText },
  );
  assert.equal(auditOutOfWindow.status, "blocked", "越出第 1 条收据自身授权窗 [0,1500) 的 [1500,3000) 片段不得放行");
  assert.ok(auditOutOfWindow.blockingIssues.some(b => b.code === "unverified_visual"));

  const turnLocalOnly = createRunningTurn(runtime, owner, convId, "请选镜混剪", now(), "local_only");
  const auditLocalOnly = auditMixedCutSelection(
    runtime.database,
    coldBlobs,
    turnLocalOnly.ctx,
    {
      workId: work.id,
      inputs: [clips[0]!.ref],
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 1500, originalGain: 1 }],
    },
    { userText: "请选镜混剪" },
  );
  assert.equal(auditLocalOnly.visualAuthorized, false, "local_only 策略下 visualAuthorized 必须为 false");
  assert.equal(auditLocalOnly.transcriptAuthorized, false, "local_only 策略下 transcriptAuthorized 必须为 false");
  assert.ok(auditLocalOnly.unverifiableGaps.some(g => g.includes("local_only")), "local_only 必须显式披露未执行视觉帧核验");

  // 7) 冷启动淘汰不丢失：第 2 条（位于最前、远超 32 条）的 rejected 淘汰必须仍然拦截！
  const auditClip1Rejected = auditMixedCutSelection(
    runtime.database,
    coldBlobs,
    turn.ctx,
    {
      workId: work.id,
      inputs: [clips[1]!.ref],
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }],
    },
    { userText: authText },
  );
  assert.equal(auditClip1Rejected.status, "blocked", "第 2 条淘汰决定在 65+ 条新记录及冷启动后绝不能丢失");
  assert.ok(auditClip1Rejected.blockingIssues.some(b => b.code === "rejected_clip"));

  // 8) 旧摘要不可假装真帧 + 绝不补造已发送标志 + 历史旧淘汰继续生效！
  const coldLegacy = coldRow.memory.evidenceReceipts?.find(r => r.receiptId === legacySummary.receiptId);
  assert.ok(coldLegacy, "旧摘要本身应保留在历史数据中");
  assert.equal(coldLegacy.frames, undefined, "读取旧摘要绝不能补造 frames / sentAt");
  assert.equal(coldLegacy.visualAuthMode, undefined, "读取旧摘要绝不能补造 visualAuthMode");

  const auditLegacyAsFrame = auditMixedCutSelection(
    runtime.database,
    coldBlobs,
    turn.ctx,
    {
      workId: work.id,
      inputs: [legacyClip.ref],
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 }],
    },
    { userText: authText },
  );
  assert.equal(auditLegacyAsFrame.status, "blocked", "无 sentAt/授权信息的旧摘要绝不可假装真帧通过审核");
  assert.ok(auditLegacyAsFrame.blockingIssues.some(b => b.code === "unverified_visual"));

  assert.throws(
    () => validateShotDecisions(
      runtime!.database,
      coldBlobs,
      now(),
      { ownerId: owner, conversationId: convId },
      work.id,
      [{
        shotLabel: "试图拿旧摘要充真帧",
        receiptId: legacySummary.receiptId,
        artifactId: legacyClip.artifactId,
        revisionId: legacyClip.revisionId,
        blobId: legacyClip.blobId,
        digest: legacyClip.blobDigest,
        checkedTimesMs: [1000],
        verdict: "selected",
        rationale: "试图把旧摘要当真帧",
      }],
    ),
    (err: { code?: string }) => err.code === "INVALID_INPUT",
    "旧摘要缺少每帧真实发送与授权证据，不能作为真帧落库 selected",
  );

  // 历史旧淘汰即使对应的是旧摘要，淘汰依然继续生效！
  const auditLegacyRejected = auditMixedCutSelection(
    runtime.database,
    coldBlobs,
    turn.ctx,
    {
      workId: work.id,
      inputs: [legacyRejectedClip.ref],
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 }],
    },
    { userText: authText },
  );
  assert.equal(auditLegacyRejected.status, "blocked");
  assert.ok(
    auditLegacyRejected.blockingIssues.some(b => b.code === "rejected_clip"),
    "旧摘要对应素材的历史淘汰记录必须继续生效",
  );

  // 9) Pi 主动上下文仍按需精简，不影响 SQLite 完整持久事实
  const projectedView = readWorkDirectorView(runtime.database, owner, convId, work.id, [], {
    proactiveMemoryBudgetChars: 2000,
  });
  assert.ok(projectedView.historySummary.memoryOmitted, "超预算时 Pi 主动投影应按需精简并标注省略");
  assert.equal(projectedView.historySummary.memoryOmitted?.omittedSections.evidenceReceipts, 68);
  const fullView = readWorkDirectorView(runtime.database, owner, convId, work.id);
  assert.equal(fullView.memory.evidenceReceipts?.length, 68, "read_work 全量读取必须保留全部 68 条");
  assert.equal(fullView.memory.shotDecisions?.length, 66, "read_work 全量读取必须保留全部 66 条");

  // 10) Pi 不能经 update_work_memory.shotDecisions 擅自设置 lockCut
  assert.throws(
    () => upsertWorkDirectorMemory(
      runtime!.database,
      now(),
      { ownerId: owner, conversationId: convId },
      {
        workId: work.id,
        shotDecisions: [{
          shotLabel: "试图私锁",
          receiptId: receiptIds[2]!,
          artifactId: clips[2]!.artifactId,
          revisionId: clips[2]!.revisionId,
          blobId: clips[2]!.blobId,
          digest: clips[2]!.blobDigest,
          checkedTimesMs: [500],
          verdict: "selected",
          rationale: "模型试图自行开启 lockCut",
          lockCut: true,
        }],
      },
      turn.messageId,
    ),
    (err: { code?: string }) => err.code === "AUTHORIZATION_REQUIRED",
    "无用户显式锁点授权时，模型经 shotDecisions 擅自设 lockCut 必须被拒绝",
  );

  // 11) 核验变更前隔离快照（beforeDir）能被新代码安全只读打开且不补造旧摘要字段；
  //     同时把新版库快照（afterDir）留作独立副本并实测模拟旧读者(32条截断+剥离新字段)的裁剪风险。
  runtime.database.pragma("wal_checkpoint(TRUNCATE)");
  const afterDir = await mkdtemp(path.join(tmpdir(), "frame-n1-p1-after-"));
  try {
    const afterDbPath = path.join(afterDir, path.basename(dbFilePath));
    await copyFile(dbFilePath, afterDbPath);

    const beforeRuntime = await buildLocalRuntime(beforeDir);
    try {
      const beforeRow = readWorkDirectorMemoryRow(beforeRuntime.database, owner, convId, work.id);
      assert.equal(beforeRow?.memory.evidenceReceipts?.length, 2, "变更前快照应含 2 条历史旧摘要");
      assert.equal(beforeRow?.memory.shotDecisions?.length, 1, "变更前快照应含 1 条历史旧淘汰");
      assert.equal(beforeRow?.memory.evidenceReceipts?.[0]?.frames, undefined, "旧快照只读不补造 frames");
      assert.equal(beforeRow?.memory.evidenceReceipts?.[0]?.visualAuthMode, undefined, "旧快照只读不补造 visualAuthMode");
    } finally {
      await beforeRuntime.close();
    }

    const afterRuntime = await buildLocalRuntime(afterDir);
    try {
      const afterRow = readWorkDirectorMemoryRow(afterRuntime.database, owner, convId, work.id);
      assert.equal(afterRow?.memory.evidenceReceipts?.length, 68, "变更后独立快照应完整保留全部 68 条收据");
      assert.equal(afterRow?.memory.shotDecisions?.length, 66, "变更后独立快照应完整保留全部 66 条决定");
      assert.ok(afterRow?.memory.evidenceReceipts?.some(r => r.receiptId === receipt0.receiptId), "变更后快照应保留最早受限收据");
      assert.ok(afterRow?.memory.shotDecisions?.some(d => d.verdict === "rejected"), "变更后快照应保留早期淘汰记录");
    } finally {
      await afterRuntime.close();
    }
  } finally {
    await rm(afterDir, { recursive: true, force: true });
  }
});

test("Phase1-3. 半真半缺帧不凭整份标志补 sentAt，且热缓存/旧授权绝不放宽", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-n1-p1-partial-"));
  let tick = 0;
  const now = () => new Date(Date.parse("2026-04-06T00:00:00.000Z") + (++tick) * 1000).toISOString();
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    clearShotSelectionMemoryCaches();
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const owner = "u-partial";
  const convId = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "半真半缺测试" }).conversation.id;
  const work = createWork(runtime.database, now(), { ownerId: owner, conversationId: convId }, "半真半缺作品");
  const authText = "请看画面和参考图核对人物服装，选对人的镜头混剪成片，别选错人。";
  const turn = createRunningTurn(runtime, owner, convId, authText, now());
  const blobs = runtime.production!.blobs;
  const clip = seedDummyVideoArtifact(runtime, owner, convId, work.id, "半真半缺镜头", "partial-frame", now());

  // 场景 A：直接调用 syncShotEvidenceReceipt 写入半真半缺收据（1000ms 有真实 sentAt，4000ms 仅取样无 sentAt），
  //        验证 SQLite 与审查绝不补造 4000ms 的 sentAt，且不因同收据 visualSentToModel=true 放行 4000ms 窗！
  syncShotEvidenceReceipt(runtime.database, now(), { ownerId: owner, conversationId: convId, workId: work.id }, {
    receiptId: "rcpt_half_sent",
    artifactId: clip.artifactId,
    revisionId: clip.revisionId,
    blobId: clip.blobId,
    blobDigest: clip.blobDigest,
    mediaKind: "video",
    sampledTimesMs: [1000, 4000],
    frameDigests: ["fd_1000_real", "fd_4000_unsent"],
    frames: [
      { timeMs: 1000, frameDigest: "fd_1000_real", sentAt: now() },
      { timeMs: 4000, frameDigest: "fd_4000_unsent" },
    ],
    visualAuthMode: "full",
    visualSentToModel: true,
    transcriptExposed: false,
    dialogueStatus: "skipped",
    referenceDigests: [],
    scriptDigest: null,
    inspectedAt: now(),
  });

  const storedHalf = readWorkDirectorMemoryRow(runtime.database, owner, convId, work.id)
    ?.memory.evidenceReceipts?.find(r => r.receiptId === "rcpt_half_sent");
  assert.ok(storedHalf?.frames?.[0]?.sentAt, "真实发送的 1000ms 帧应保留 sentAt");
  assert.equal(storedHalf?.frames?.[1]?.sentAt, undefined, "未发送的 4000ms 帧绝不可补造 sentAt");

  // 1000ms 实发窗可通过；4000ms 未发帧窗必须拦截，且不可经 shotSelections/validateShotDecisions 声明看过 4000ms！
  const auditRealHalf = auditMixedCutSelection(
    runtime.database,
    blobs,
    turn.ctx,
    { workId: work.id, inputs: [clip.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 }] },
    { userText: authText },
  );
  assert.equal(auditRealHalf.status, "verified", "真实发送的 1000ms 帧所在窗应通过");

  const auditUnsentHalf = auditMixedCutSelection(
    runtime.database,
    blobs,
    turn.ctx,
    { workId: work.id, inputs: [clip.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 3000, durationMs: 2000, originalGain: 1 }] },
    { userText: authText },
  );
  assert.equal(auditUnsentHalf.status, "blocked", "未发送的 4000ms 帧绝不可凭整份 visualSentToModel 冒充已看");

  assert.throws(
    () => validateShotDecisions(
      runtime.database,
      blobs,
      now(),
      { ownerId: owner, conversationId: convId },
      work.id,
      [{
        shotLabel: "试图申明未发帧",
        receiptId: "rcpt_half_sent",
        artifactId: clip.artifactId,
        revisionId: clip.revisionId,
        blobId: clip.blobId,
        digest: clip.blobDigest,
        checkedTimesMs: [4000],
        verdict: "selected",
        rationale: "试图把未发送的 4000ms 当成看过",
      }],
    ),
    (err: { code?: string }) => err.code === "INVALID_INPUT",
    "半真半缺收据中缺 sentAt 的 4000ms 不得通过 validateShotDecisions",
  );

  // 场景 B：经 recordVisualReadReceipt 传入一帧带 sentAt、一帧不带 sentAt（显式 sent:false / 仅取样未发），
  //        热缓存仍命中时（不清缓存）saveWorkReceipt 绝不可凭整份 visualSentToModel 替第 2 帧补 sentAt！
  const clipHot = seedDummyVideoArtifact(runtime, owner, convId, work.id, "热缓存半真半缺镜头", "hot-partial", now());
  const hotReceipt = recordVisualReadReceipt(runtime.database, blobs, now(), turn.ctx, {
    workId: work.id,
    artifactId: clipHot.artifactId,
    revisionId: clipHot.revisionId,
    revisionNumber: 1,
    blobId: clipHot.blobId,
    blobDigest: clipHot.blobDigest,
    mediaKind: "video",
    sampledFrames: [
      { timeMs: 1000, role: "explicit", reason: "已发", frameDigest: "fd_hot_1000", width: 320, height: 180, bytes: 500, sentAt: now() },
      { timeMs: 4000, role: "sampled_only", reason: "仅本地取样未放入返回", frameDigest: "fd_hot_4000", width: 320, height: 180, bytes: 500 },
    ],
    authorizedRangesMs: [{ startMs: 0, endMs: 2000 }],
    durationMs: 6000,
    hasAudio: false,
  });
  const storedHot = readWorkDirectorMemoryRow(runtime.database, owner, convId, work.id)
    ?.memory.evidenceReceipts?.find(r => r.receiptId === hotReceipt.receiptId);
  assert.ok(storedHot?.frames?.find(f => f.timeMs === 1000)?.sentAt, "显式带 sentAt 的帧保留 sentAt");
  assert.equal(
    storedHot?.frames?.find(f => f.timeMs === 4000)?.sentAt,
    undefined,
    "saveWorkReceipt 绝不可按整份 visualSentToModel 为缺 sentAt 的未发帧补造时间",
  );
  // 热缓存命中下审查 4000ms（既无 sentAt 又超出旧授权区间 [0,2000)）绝不放宽！
  const auditHotUnsent = auditMixedCutSelection(
    runtime.database,
    blobs,
    turn.ctx,
    { workId: work.id, inputs: [clipHot.ref], segments: [{ kind: "video", inputSlot: 0, startMs: 3000, durationMs: 2000, originalGain: 1 }] },
    { userText: authText },
  );
  assert.equal(auditHotUnsent.status, "blocked", "热缓存命中时对缺 sentAt 且越旧授权区间的帧绝不放宽");
});

test("Phase2c-1. 单给 endMs 正规化 [0,end)（含入库重读）与 resolveActiveDecisionByScope 视觉否决保底", async (t: TestContext) => {
  const keyZeroToEnd = buildDecisionScopeKey({ digest: "d1", startMs: 0, endMs: 3000 });

  await t.test("① 单给 endMs:3000 窗口正规化 [0,end) 与 SQLite 入库/重读", async () => {
    const timeCases: Array<{ win: { startMs?: number; endMs?: number }; timeMs: number; expected: boolean }> = [
      { win: { endMs: 3000 }, timeMs: 0, expected: true },
      { win: { endMs: 3000 }, timeMs: 2999, expected: true },
      { win: { endMs: 3000 }, timeMs: 3000, expected: false },
      { win: { endMs: 3000 }, timeMs: 15000, expected: false },
      { win: { startMs: 3000 }, timeMs: 2999, expected: false },
      { win: { startMs: 3000 }, timeMs: 3000, expected: true },
      { win: { startMs: 3000 }, timeMs: 15000, expected: true },
      { win: {}, timeMs: 15000, expected: true },
    ];
    for (const c of timeCases) {
      assert.equal(
        isTimeInDeclaredDecisionWindow(c.timeMs, c.win),
        c.expected,
        `window=${JSON.stringify(c.win)} time=${c.timeMs}`,
      );
    }

    const overlapCases: Array<{ win: { startMs?: number; endMs?: number }; range: { startMs: number; endMs: number }; expected: boolean }> = [
      { win: { endMs: 3000 }, range: { startMs: 10000, endMs: 12000 }, expected: false },
      { win: { endMs: 3000 }, range: { startMs: 3000, endMs: 5000 }, expected: false },
      { win: { endMs: 3000 }, range: { startMs: 2000, endMs: 5000 }, expected: true },
      { win: { startMs: 3000 }, range: { startMs: 0, endMs: 3000 }, expected: false },
      { win: { startMs: 3000 }, range: { startMs: 0, endMs: 3001 }, expected: true },
      { win: {}, range: { startMs: 10000, endMs: 12000 }, expected: true },
    ];
    for (const c of overlapCases) {
      assert.equal(
        sourceWindowsOverlap(c.win, c.range),
        c.expected,
        `overlap window=${JSON.stringify(c.win)} range=${JSON.stringify(c.range)}`,
      );
    }

    const keyEndOnly = buildDecisionScopeKey({ digest: "d1", endMs: 3000 });
    const keyFull = buildDecisionScopeKey({ digest: "d1" });
    const keyStartOnly = buildDecisionScopeKey({ digest: "d1", startMs: 3000 });
    assert.equal(keyEndOnly, keyZeroToEnd, "单给 endMs:3000 必须与 [0,3000) 同域");
    assert.notEqual(keyEndOnly, keyFull, "单给 endMs:3000 绝不能等于全片");
    assert.notEqual(keyStartOnly, keyFull, "仅给 startMs:3000 不得等于全片");

    const dir = await mkdtemp(path.join(tmpdir(), "frame-n1-p2c-win-"));
    let tick = 0;
    const now = () => new Date(Date.parse("2026-04-09T00:00:00.000Z") + (++tick) * 1000).toISOString();
    const runtime = await buildLocalRuntime(dir);
    try {
      const owner = "u-p2c-win";
      const convId = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "2c窗口正规化" }).conversation.id;
      const work = createWork(runtime.database, now(), { ownerId: owner, conversationId: convId }, "2c窗口作品");
      const turn = createRunningTurn(runtime, owner, convId, "请看画面选镜", now());

      runtime.database.prepare(
        `INSERT INTO director_work_memory(work_id, owner_id, conversation_id, revision, memory_json, updated_at) VALUES (?, ?, ?, 1, ?, ?)`,
      ).run(
        work.id,
        owner,
        convId,
        JSON.stringify({
          characters: [], dialogues: [], shots: [], constraints: [], referenceSamples: [],
          shotDecisions: [{
            shotLabel: "历史仅end",
            receiptId: "rcpt_legacy_end",
            digest: "d-legacy",
            checkedTimesMs: [1000],
            endMs: 3000,
            verdict: "rejected",
            issues: ["wrong_person"],
            rationale: "历史单endMs",
            decidedAt: now(),
          }],
        }),
        now(),
      );
      const rereadLegacy = readWorkDirectorMemoryRow(runtime.database, owner, convId, work.id)?.memory.shotDecisions?.[0];
      assert.equal(rereadLegacy?.startMs, 0, "重读单 endMs 记录必须正规化为 startMs: 0");
      assert.equal(rereadLegacy?.endMs, 3000);

      upsertWorkDirectorMemory(
        runtime.database,
        now(),
        { ownerId: owner, conversationId: convId },
        {
          workId: work.id,
          shotDecisions: [
            { shotLabel: "入库仅end", receiptId: "rcpt_in_end", digest: "d-in", checkedTimesMs: [1000], endMs: 3000, verdict: "rejected", issues: ["wrong_person"], rationale: "仅end" },
            { shotLabel: "入库仅start", receiptId: "rcpt_in_start", digest: "d-in2", checkedTimesMs: [5500], startMs: 5000, verdict: "rejected", issues: ["wrong_person"], rationale: "仅start" },
          ],
        },
        turn.messageId,
      );
      const stored = readWorkDirectorMemoryRow(runtime.database, owner, convId, work.id)?.memory.shotDecisions ?? [];
      const storedEnd = stored.find(d => d.shotLabel === "入库仅end");
      const storedStart = stored.find(d => d.shotLabel === "入库仅start");
      assert.equal(storedEnd?.startMs, 0, "入库单 endMs 必须正规化为 startMs: 0");
      assert.equal(storedEnd?.endMs, 3000);
      assert.equal(storedStart?.startMs, 5000, "入库仅 startMs 保持兼容");
      assert.equal(storedStart?.endMs, undefined);
    } finally {
      clearShotSelectionMemoryCaches();
      await runtime.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  await t.test("② resolveActiveDecisionByScope 已有视觉否决不被无帧对白否决+无帧选定抹去", () => {
    const baseScope = { digest: "d1", startMs: 0, endMs: 3000, usage: "shot_selection" as const };
    const visRej = { ...baseScope, verdict: "rejected" as const, issues: ["wrong_person"], checkedTimesMs: [1500], visualVerified: true, decidedAt: "2026-04-01T00:00:01Z" };
    const txtRej = { ...baseScope, verdict: "rejected" as const, issues: ["stale_dialogue"], checkedTimesMs: [], visualVerified: false, decidedAt: "2026-04-01T00:00:02Z" };
    const txtSel = { ...baseScope, verdict: "selected" as const, checkedTimesMs: [], visualVerified: false, decidedAt: "2026-04-01T00:00:03Z" };
    const visSel = { ...baseScope, verdict: "selected" as const, checkedTimesMs: [1500], visualVerified: true, decidedAt: "2026-04-01T00:00:04Z" };

    const activeStillVisRej = resolveActiveDecisionByScope([visRej, txtRej, txtSel]).activeByScope.get(keyZeroToEnd)?.decision;
    assert.equal(activeStillVisRej?.verdict, "rejected", "视觉否决后经无帧对白否决与无帧转写选定，不得丢失未解除的视觉否决");
    assert.deepEqual(activeStillVisRej?.issues, ["wrong_person"]);

    const activeAfterVisSel = resolveActiveDecisionByScope([visRej, txtRej, txtSel, visSel]).activeByScope.get(keyZeroToEnd)?.decision;
    assert.equal(activeAfterVisSel?.verdict, "selected", "同窗真帧改判应解除视觉否决");

    const activePureText = resolveActiveDecisionByScope([txtRej, txtSel]).activeByScope.get(keyZeroToEnd)?.decision;
    assert.equal(activePureText?.verdict, "selected", "无视觉否决时纯对白淘汰允许合规无帧改判");

    // 补镜 needs_replenishment 与异窗真帧改判均不得抹掉原窗视觉否决；merge/replace 共用同一有效判定
    const gapRec: ShotDecisionRecordLike = { ...baseScope, shotLabel: "镜A", verdict: "needs_replenishment", issues: ["missing_shot"], checkedTimesMs: [1500], visualVerified: true, decidedAt: "2026-04-01T00:00:02.500Z" };
    const otherWinSel: ShotDecisionRecordLike = { digest: "d1", startMs: 5000, endMs: 8000, usage: "shot_selection", shotLabel: "镜A", verdict: "selected", checkedTimesMs: [6000], visualVerified: true, decidedAt: "2026-04-01T00:00:03.500Z" };
    const visRejLbl: ShotDecisionRecordLike = { ...visRej, shotLabel: "镜A" };
    const txtRejLbl: ShotDecisionRecordLike = { ...txtRej, shotLabel: "镜A" };
    const txtSelLbl: ShotDecisionRecordLike = { ...txtSel, shotLabel: "镜B" };
    const mergedAfterGapAndOtherWin = mergeShotDecisions([visRejLbl], [txtRejLbl, gapRec, txtSelLbl, otherWinSel]);
    assert.equal(
      resolveActiveDecisionByScope(mergedAfterGapAndOtherWin).activeByScope.get(keyZeroToEnd)?.decision.verdict,
      "rejected",
      "merge: 补镜、无帧对白否决、无帧选定与异窗真帧改判均不得抹掉原窗视觉否决",
    );
    const replacedAfterGapAndOtherWin = replaceShotDecisions([visRejLbl], [txtRejLbl, gapRec, txtSelLbl, otherWinSel]);
    assert.equal(
      resolveActiveDecisionByScope(replacedAfterGapAndOtherWin).activeByScope.get(keyZeroToEnd)?.decision.verdict,
      "rejected",
      "replace: 补镜、无帧对白否决、无帧选定与异窗真帧改判均不得抹掉原窗视觉否决",
    );

    // 同时间戳跨标签 ABA 双向回归（batch / 同批 merge / 分步 separate merge / replace 全部一致，不因旧槽序反转）
    const tieTs = "2026-04-01T00:05:00.000Z";
    const mkTie = (shotLabel: string, verdict: "selected" | "rejected") => ({
      ...baseScope,
      shotLabel,
      verdict,
      ...(verdict === "rejected" ? { issues: ["wrong_person"] } : {}),
      checkedTimesMs: [1500],
      visualVerified: true,
      decidedAt: tieTs,
    });
    const tieDirections: Array<{ name: string; seq: [ReturnType<typeof mkTie>, ReturnType<typeof mkTie>, ReturnType<typeof mkTie>]; expected: "selected" | "rejected" }> = [
      {
        name: "selected→rejected→selected ABA",
        seq: [mkTie("A", "selected"), mkTie("B", "rejected"), mkTie("A", "selected")],
        expected: "selected",
      },
      {
        name: "rejected→selected→rejected ABA",
        seq: [mkTie("A", "rejected"), mkTie("B", "selected"), mkTie("A", "rejected")],
        expected: "rejected",
      },
    ];
    for (const dirCase of tieDirections) {
      const [s1, s2, s3] = dirCase.seq;
      assert.equal(resolveActiveDecisionByScope([s1, s2, s3]).activeByScope.get(keyZeroToEnd)?.decision.verdict, dirCase.expected, `batch ${dirCase.name}`);
      const batchMerged = mergeShotDecisions([], [s1, s2, s3]);
      assert.equal(resolveActiveDecisionByScope(batchMerged).activeByScope.get(keyZeroToEnd)?.decision.verdict, dirCase.expected, `merge ${dirCase.name}`);
      const sepMerged = mergeShotDecisions(mergeShotDecisions(mergeShotDecisions([], [s1]), [s2]), [s3]);
      assert.equal(resolveActiveDecisionByScope(sepMerged).activeByScope.get(keyZeroToEnd)?.decision.verdict, dirCase.expected, `separate merge ${dirCase.name}`);
      const batchReplaced = replaceShotDecisions([], [s1, s2, s3]);
      assert.equal(resolveActiveDecisionByScope(batchReplaced).activeByScope.get(keyZeroToEnd)?.decision.verdict, dirCase.expected, `replace ${dirCase.name}`);
      const sepReplaced = replaceShotDecisions(replaceShotDecisions(replaceShotDecisions([], [s1]), [s2]), [s3]);
      assert.equal(resolveActiveDecisionByScope(sepReplaced).activeByScope.get(keyZeroToEnd)?.decision.verdict, dirCase.expected, `separate replace ${dirCase.name}`);
    }

    // 跨标签真帧解除后，再写纯对白否决不得让已解除的旧视觉否决复活
    const chainAfterVisUnlock = mergeShotDecisions(
      mergeShotDecisions([visRejLbl], [{ ...visSel, shotLabel: "镜B", decidedAt: "2026-04-01T00:00:02Z" }]),
      [{ ...txtRej, shotLabel: "镜B", decidedAt: "2026-04-01T00:00:03Z" }],
    );
    const activeAfterUnlockThenTxtRej = resolveActiveDecisionByScope([
      ...chainAfterVisUnlock,
      { ...txtSel, shotLabel: "镜C", decidedAt: "2026-04-01T00:00:04Z" },
    ]).activeByScope.get(keyZeroToEnd)?.decision;
    assert.equal(activeAfterUnlockThenTxtRej?.verdict, "selected", "跨标签真帧解除后的纯对白否决允许合规改判，不得复活已推翻的旧视觉否决");

    // ③ 纯函数收据用途派生与资格核验
    assert.equal(isReceiptEligibleForShotSelection("shot_selection"), true);
    assert.equal(isReceiptEligibleForShotSelection("visual_read"), true);
    assert.equal(isReceiptEligibleForShotSelection("reference"), false);
    assert.equal(isReceiptEligibleForShotSelection("qc_review"), false);
    assert.equal(isReceiptEligibleForShotSelection("cutaway"), false);
    assert.deepEqual(resolveDecisionUsageFromReceipt(undefined, "shot_selection"), { ok: true, usage: "shot_selection" });
    assert.deepEqual(resolveDecisionUsageFromReceipt(undefined, "visual_read"), { ok: true, usage: "shot_selection" });
    assert.deepEqual(resolveDecisionUsageFromReceipt(undefined, "cutaway"), { ok: true, usage: "cutaway" });
    assert.equal(resolveDecisionUsageFromReceipt(undefined, "reference").ok, false);
    assert.equal(resolveDecisionUsageFromReceipt("shot_selection", "qc_review").ok, false);
    assert.deepEqual(resolveDecisionUsageFromReceipt("qc_review", "qc_review"), { ok: true, usage: "qc_review" });

    // ④ 纯函数局部对白时段交集边界（半开区间、空数组、历史缺失、未授权）
    const trPartial = { transcriptExposed: true, dialogueStatus: "verified_match", transcriptRangesMs: [{ startMs: 200, endMs: 1910 }] };
    assert.equal(hasVerifiableTranscriptEvidenceForWindow(trPartial, { startMs: 3500, endMs: 5500 }), false, "无交集 [3500,5500) 必为 false");
    assert.equal(hasVerifiableTranscriptEvidenceForWindow(trPartial, { startMs: 0, endMs: 200 }), false, "半开右边界 [0,200) 不重叠 必为 false");
    assert.equal(hasVerifiableTranscriptEvidenceForWindow(trPartial, { startMs: 1910 }), false, "仅 startMs:1910 半开不重叠 必为 false");
    assert.equal(hasVerifiableTranscriptEvidenceForWindow(trPartial, { startMs: 0, endMs: 2000 }), true, "[0,2000) 与 [200,1910) 重叠 必为 true");
    assert.equal(hasVerifiableTranscriptEvidenceForWindow(trPartial, { endMs: 2000 }), true, "单 endMs:2000 归 [0,2000) 重叠 必为 true");
    assert.equal(hasVerifiableTranscriptEvidenceForWindow(trPartial, { startMs: 1500 }), true, "仅 startMs:1500 重叠 必为 true");
    assert.equal(hasVerifiableTranscriptEvidenceForWindow({ transcriptExposed: true, dialogueStatus: "verified_match", transcriptRangesMs: [] }, { startMs: 0, endMs: 2000 }), false, "空对白范围必为 false");
    assert.equal(hasVerifiableTranscriptEvidenceForWindow({ transcriptExposed: true, dialogueStatus: "verified_match" }, { startMs: 0, endMs: 2000 }), false, "历史缺 transcriptRangesMs 必为 false");
    assert.equal(hasVerifiableTranscriptEvidenceForWindow({ transcriptExposed: false, dialogueStatus: "verified_match", transcriptRangesMs: [{ startMs: 200, endMs: 1910 }] }, { startMs: 0, endMs: 2000 }), false, "未披露对白必为 false");
    assert.equal(hasVerifiableTranscriptEvidenceForWindow({ transcriptExposed: true, dialogueStatus: "not_authorized", transcriptRangesMs: [{ startMs: 200, endMs: 1910 }] }, { startMs: 0, endMs: 2000 }), false, "not_authorized 必为 false");

    // ⑤ 查看授权轴（端点可看、超 1ms 必拒、点+范围并存、仅点/空受限不膨胀 full）与剪辑源窗半开轴分离
    assert.equal(isTimeInVisualAuthBounds(1000, { authorizedRangesMs: [{ startMs: 1000, endMs: 2000 }] }), true, "查看授权 [1000,2000] 含左端 1000ms");
    assert.equal(isTimeInVisualAuthBounds(2000, { authorizedRangesMs: [{ startMs: 1000, endMs: 2000 }] }), true, "查看授权 [1000,2000] 保留用户显式右端 2000ms");
    assert.equal(isTimeInVisualAuthBounds(999, { authorizedRangesMs: [{ startMs: 1000, endMs: 2000 }] }), false, "查看授权 [1000,2000] 左越 1ms 必拒");
    assert.equal(isTimeInVisualAuthBounds(2001, { authorizedRangesMs: [{ startMs: 1000, endMs: 2000 }] }), false, "查看授权 [1000,2000] 右越 1ms 必拒");
    assert.equal(isTimeInDeclaredDecisionWindow(2000, { startMs: 1000, endMs: 2000 }), false, "剪辑/判定源窗 [1000,2000) 始终严格半开，2000ms 帧不得计入");
    assert.equal(isTimeInVisualAuthBounds(5000, { authorizedRangesMs: [{ startMs: 1000, endMs: 2000 }], authorizedTimesMs: [5000] }), true, "点+范围并存命中范围外独立点 5000ms");
    assert.equal(resolveEffectiveVisualAuthMode(true, { visualAuthMode: "full", authorizedRangesMs: null, authorizedTimesMs: [1500] }), "points", "仅点授权绝不膨胀为 full");
    assert.equal(resolveEffectiveVisualAuthMode(true, { visualAuthMode: "full", authorizedRangesMs: [], authorizedTimesMs: null }), "ranges", "显式空范围绝不膨胀为 full");
    assert.equal(resolveEffectiveVisualAuthMode(true, { authorizedRangesMs: [{ startMs: 1000, endMs: 2000 }], authorizedTimesMs: [5000] }), "ranges", "点+范围并存归为 ranges");
    assert.equal(isFrameTimeWithinReceiptAuth(4500, { visualAuthMode: "full", authorizedRangesMs: null, authorizedTimesMs: [1500] }), false, "带点列表的 full 收据绝不放行未授权点");
    assert.equal(isFrameTimeWithinReceiptAuth(1500, { visualAuthMode: "full", authorizedRangesMs: [], authorizedTimesMs: null }), false, "带空受限数组的 full 收据绝不膨胀为全片");
    assert.equal(isFrameTimeWithinReceiptAuth(2000, { visualAuthMode: "ranges", authorizedRangesMs: [{ startMs: 1000, endMs: 2000 }] }), true, "收据持久查看授权与读取前校验共用端点契约");
    assert.equal(isFrameTimeWithinReceiptAuth(2001, { visualAuthMode: "ranges", authorizedRangesMs: [{ startMs: 1000, endMs: 2000 }] }), false, "收据持久查看授权超 1ms 必拒");
    assert.equal(isFrameTimeWithinReceiptAuth(5000, { visualAuthMode: "ranges", authorizedRangesMs: [{ startMs: 1000, endMs: 2000 }], authorizedTimesMs: [5000] }), true, "ranges+points 并存验帧放行独立精确点");
    assert.equal(
      hasVerifiablePersistedVisualEvidence({
        visualSentToModel: true,
        visualAuthMode: "ranges",
        authorizedRangesMs: [{ startMs: 1000, endMs: 2000 }],
        frames: [{ timeMs: 2001, frameDigest: "fd_out", sentAt: "2026-04-09T00:00:00.000Z" }],
      }),
      false,
      "仅含超 1ms 越界帧的 ranges 收据不得视为可核视觉证据",
    );
  });

  await t.test("③ syncShotEvidenceReceipt 持久化 transcriptRangesMs（不含原文、变更不误去重、历史旧摘要不补造）", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-n1-p2c-tr-"));
    let tick = 0;
    const now = () => new Date(Date.parse("2026-04-09T02:00:00.000Z") + (++tick) * 1000).toISOString();
    const runtime = await buildLocalRuntime(dir);
    try {
      const owner = "u-p2c-tr";
      const convId = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "2c对白时段持久" }).conversation.id;
      const work = createWork(runtime.database, now(), { ownerId: owner, conversationId: convId }, "2c对白时段作品");
      const baseSummary = {
        receiptId: "rcpt_tr_persist",
        artifactId: "art_tr",
        revisionId: "rev_tr",
        blobId: "blob_tr",
        blobDigest: "digest_tr",
        mediaKind: "video" as const,
        sampledTimesMs: [] as number[],
        frameDigests: [] as string[],
        frames: [],
        visualAuthMode: "none" as const,
        usage: "shot_selection" as const,
        visualSentToModel: false,
        transcriptExposed: true,
        transcriptRangesMs: [{ startMs: 200, endMs: 1910 }],
        dialogueStatus: "verified_match" as const,
        referenceDigests: [] as string[],
        scriptDigest: null,
        inspectedAt: now(),
      };
      const r1 = syncShotEvidenceReceipt(runtime.database, now(), { ownerId: owner, conversationId: convId, workId: work.id }, baseSummary);
      assert.equal(r1.updated, true);
      const r1Dup = syncShotEvidenceReceipt(runtime.database, now(), { ownerId: owner, conversationId: convId, workId: work.id }, baseSummary);
      assert.equal(r1Dup.deduplicated, true, "相同 transcriptRangesMs 幂等去重");
      const r2 = syncShotEvidenceReceipt(runtime.database, now(), { ownerId: owner, conversationId: convId, workId: work.id }, {
        ...baseSummary,
        transcriptRangesMs: [{ startMs: 200, endMs: 1910 }, { startMs: 3500, endMs: 4200 }],
      });
      assert.equal(r2.updated, true, "transcriptRangesMs 变更不得误去重");

      // 历史旧摘要（缺 transcriptRangesMs）落库与重读均不凭空补造
      const { transcriptRangesMs: _omitRanges, ...legacySummaryBase } = baseSummary;
      syncShotEvidenceReceipt(runtime.database, now(), { ownerId: owner, conversationId: convId, workId: work.id }, {
        ...legacySummaryBase,
        receiptId: "rcpt_tr_legacy",
      });
      const stored = readWorkDirectorMemoryRow(runtime.database, owner, convId, work.id)?.memory.evidenceReceipts ?? [];
      assert.deepEqual(
        stored.find(r => r.receiptId === "rcpt_tr_persist")?.transcriptRangesMs,
        [{ startMs: 200, endMs: 1910 }, { startMs: 3500, endMs: 4200 }],
      );
      assert.equal(stored.find(r => r.receiptId === "rcpt_tr_legacy")?.transcriptRangesMs, undefined, "历史旧摘要绝不凭空补造 transcriptRangesMs");
    } finally {
      clearShotSelectionMemoryCaches();
      await runtime.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
