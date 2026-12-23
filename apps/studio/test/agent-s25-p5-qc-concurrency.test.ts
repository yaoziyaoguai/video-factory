import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import {
  emptyReferences,
  insertMessage,
  insertQueuedRequest,
  nextQueueSeq,
  nextSeq,
} from "../src/server/agent/conversation-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import {
  enqueueDeliveryQcOnRunTerminal,
  evaluateContinuationBaseFreshness,
  findDeliveryQcContinuationForRun,
  recheckContinuationsAfterRequestTerminal,
  type ContinuationDelegationPayload,
  type ContinuationRow,
} from "../src/server/agent/director/continuation.js";
import { syncShotEvidenceReceipt } from "../src/server/agent/director/work-memory.js";
import { parseFinishingQcReceipt, type FinishingQcReceipt } from "../src/server/agent/finishing-qc.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { mixedRenderCatalogEntry } from "../src/server/agent/media-config.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL } from "../src/server/agent/offline.js";
import type { DeliveryQcDefect, DeliveryQcIdentityReviewTarget, DeliveryQcReport } from "../src/server/agent/qc/delivery-qc.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import type { MediaContent, OperationSpec, RevisionRef } from "../src/shared/agent/generated/contracts.js";

let syntheticRunSeq = 0;

const FAUX_MODEL_ENTRY = {
  binding: {
    providerId: FAUX_PROVIDER,
    modelId: FAUX_TEXT_MODEL,
    connectionId: "offline-p5",
    configurationRevisionId: "p5-b1-cfg",
  },
  name: "Faux P5 Model",
  kind: "text" as const,
  features: ["chat", "tools"],
  availability: "configured" as const,
  verificationNote: "offline-p5",
  isDefault: true,
};

async function createOfflineRuntime(dir: string, clock: () => string): Promise<AgentRuntime> {
  return createAgentRuntime({
    dataDir: path.join(dir, "data"),
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [FAUX_MODEL_ENTRY],
    defaultModelId: FAUX_TEXT_MODEL,
    clock,
    media: {
      autoStart: false,
      factory: (db, blobs) => ({
        port: new LocalRenderPort(db, blobs, clock, { workRoot: path.join(dir, "work") }),
        catalog: () => ({ "render:mixed_concat": mixedRenderCatalogEntry() }),
        models: () => [],
      }),
    },
  });
}

function createSourceTurn(
  runtime: AgentRuntime,
  owner: string,
  convId: string,
  text: string,
  now: string,
  state: "running" | "queued" | "completed" = "running",
): { requestId: string; messageId: string } {
  const requestId = newAgentId("req");
  const messageId = newAgentId("msg");
  insertMessage(runtime.database, now, {
    id: messageId,
    ownerId: owner,
    conversationId: convId,
    requestId,
    role: "user",
    kind: "chat",
    state: "completed",
    text,
    references: emptyReferences(),
    target: null,
    mediaOutboundPolicy: "allow_bound_model",
    createdSeq: nextSeq(runtime.database, "messages", convId),
  });
  insertQueuedRequest(runtime.database, now, {
    id: requestId,
    ownerId: owner,
    conversationId: convId,
    commandId: newAgentId("cmd"),
    messageId,
    text,
    target: null,
    skillId: null,
    modelId: FAUX_TEXT_MODEL,
    mediaOutboundPolicy: "allow_bound_model",
    queueSeq: nextQueueSeq(runtime.database, convId),
  });
  runtime.database.prepare(
    "UPDATE requests SET state = ?, execution_epoch = 1, model_binding_json = ?, updated_at = ? WHERE id = ?",
  ).run(state, JSON.stringify(FAUX_MODEL_ENTRY.binding), now, requestId);
  return { requestId, messageId };
}

function buildDeliveryQcReport(params: {
  runId: string;
  checkedAt: string;
  actionableDefects?: DeliveryQcDefect[];
  identityReviewTargets?: DeliveryQcIdentityReviewTarget[];
  suggestedInspectTimesMs?: number[];
}): DeliveryQcReport {
  const actionable = params.actionableDefects ?? [];
  const sig = actionable
    .filter(d => d.code !== "subject_identity_review")
    .map(d => `${d.code}:${d.startMs}-${d.endMs}`)
    .sort()
    .join("|");
  return {
    version: 1,
    checkedAt: params.checkedAt,
    runId: params.runId,
    durationMs: 4000,
    defects: actionable,
    actionableDefects: actionable,
    blockedDefects: [],
    defectSignature: sig,
    unverifiedChecks: [],
    verificationBoundary: {
      decodedLocally: true,
      framesSentToModel: false,
      inspectedFrameTimesMs: [],
      audioAuditedByModel: false,
      lipSyncCertified: false,
      canClaimFullyVerified: false,
      note: "本机真实解码核验摘要。",
    },
    suggestedInspectTimesMs: params.suggestedInspectTimesMs ?? [],
    ...(params.identityReviewTargets?.length ? { identityReviewTargets: params.identityReviewTargets } : {}),
    summary: actionable.length > 0 ? `检出 ${actionable.length} 项待核缺陷` : "本机解码复校通过",
  };
}

function seedLocalRenderRun(
  runtime: AgentRuntime,
  params: {
    owner: string;
    convId: string;
    workId: string;
    sourceRequestId: string;
    sourceMessageId: string;
    runId: string;
    title: string;
    now: string;
    runState?: "succeeded" | "running" | "queued";
    remixOfRunId?: string | null;
    artifactId?: string;
    actionableDefects?: DeliveryQcDefect[];
    identityReviewTargets?: DeliveryQcIdentityReviewTarget[];
    suggestedInspectTimesMs?: number[];
    payloadTag: string;
  },
): {
  runRow: import("../src/server/agent/production-store.js").RunRow;
  outputRef: RevisionRef;
  artifactId: string;
  revisionId: string;
  blobDigest: string;
  attemptId: string;
} {
  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const runState = params.runState ?? "succeeded";
  const blobBytes = Buffer.from(`synthetic-mp4:${params.payloadTag}:${params.runId}`);
  const blob = blobs.persist(params.owner, params.convId, blobBytes, "video/mp4", 4000);

  const artifactId = params.artifactId ?? newAgentId("art");
  if (!getArtifactRow(db, params.owner, artifactId)) {
    db.prepare(
      `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'video', ?, NULL, 0, ?, ?, ?)`,
    ).run(artifactId, params.convId, params.owner, params.title, params.workId, nextSeq(db, "artifacts", params.convId), params.now, params.now);
  }
  const artRow = getArtifactRow(db, params.owner, artifactId)!;
  const mediaContent: MediaContent = {
    format: "media",
    blobId: blob.id,
    mimeType: "video/mp4",
    durationMs: 4000,
  };

  const opId = `op-${params.runId}`;
  const opSpec: OperationSpec = {
    operationId: opId,
    outputSlot: "video",
    kind: "render",
    model: null,
    inputs: [],
    maxCreateAttempts: 1,
    quotePerAttempt: { currency: "CNY", amountMinor: 0 },
    priceKind: "bounded",
    parameters: {
      assembly: "mixed_concat",
      format: "mp4",
      width: 1280,
      height: 720,
      fps: 24,
      segmentIds: ["seg-1"],
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 1 }],
    },
  };
  const snapSpec = {
    type: "local_creation" as const,
    workId: params.workId,
    title: params.title,
    requestSource: { requestId: params.sourceRequestId, messageId: params.sourceMessageId },
    scope: "自动质检闭环测试成片",
    purpose: "draft" as const,
    autoQc: true,
    inputSources: [],
    reviewInputs: [],
    operations: [opSpec],
    finalOutput: { operationId: opId, outputSlot: "video" },
    maxSpend: { currency: "CNY" as const, amountMinor: 0 },
  };
  const snapId = `snap-${params.runId}`;
  db.prepare("INSERT INTO production_snapshots(id, spec_json, digest, created_at) VALUES (?, ?, ?, ?)")
    .run(snapId, canonicalJson(snapSpec), digestOf(snapSpec), params.now);

  db.prepare(
    `INSERT INTO production_runs(
       id, owner_id, conversation_id, work_id, snapshot_id, proposal_id, title, state,
       revision, created_seq, created_at, updated_at, source_request_id, remix_of_run_id
     ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 1, ?, ?, ?, ?, ?)`,
  ).run(
    params.runId,
    params.owner,
    params.convId,
    params.workId,
    snapId,
    params.title,
    runState,
    ++syntheticRunSeq,
    params.now,
    params.now,
    params.sourceRequestId,
    params.remixOfRunId ?? null,
  );

  let revisionId = "";
  const attemptId = `att-${params.runId}`;
  if (runState === "succeeded") {
    const rev = insertRevision(
      db,
      params.now,
      artRow,
      artRow.head_revision_id,
      { title: params.title, kind: "video", content: mediaContent },
      params.runId,
      "production_output",
    );
    revisionId = rev.id;
    db.prepare("INSERT OR IGNORE INTO revision_blob_links(revision_id, blob_id) VALUES (?, ?)").run(rev.id, blob.id);

    db.prepare(
      `INSERT INTO production_operations(run_id, id, spec_json, state, output_blob_id, output_revision_id)
       VALUES (?, ?, ?, 'succeeded', ?, ?)`,
    ).run(params.runId, opId, canonicalJson(opSpec), blob.id, rev.id);
    db.prepare(
      `INSERT INTO production_attempts(id, run_id, operation_id, ordinal, request_identity, phase, state, reserve_minor)
       VALUES (?, ?, ?, 1, ?, 'observed', 'succeeded', 0)`,
    ).run(attemptId, params.runId, opId, `req-${attemptId}`);

    const qcReceipt: FinishingQcReceipt = {
      kind: "finishing_qc",
      ok: true,
      checkedAt: params.now,
      width: 1280,
      height: 720,
      fps: 24,
      durationMs: 4000,
      hasAudio: true,
      faststart: true,
      blackCount: 0,
      silentRatio: 0,
      warningCodes: [],
      blockingCodes: [],
      warnings: [],
      deliveryQc: buildDeliveryQcReport({
        runId: params.runId,
        checkedAt: params.now,
        ...(params.actionableDefects ? { actionableDefects: params.actionableDefects } : {}),
        ...(params.identityReviewTargets ? { identityReviewTargets: params.identityReviewTargets } : {}),
        ...(params.suggestedInspectTimesMs ? { suggestedInspectTimesMs: params.suggestedInspectTimesMs } : {}),
      }),
    };
    db.prepare(
      `INSERT INTO production_attempt_outputs(attempt_id, provider_task_id, blob_id, digest, exit_code, exit_kind, detail, created_at, updated_at)
       VALUES (?, NULL, ?, ?, 0, 'completed', ?, ?, ?)`,
    ).run(attemptId, blob.id, blob.digest, JSON.stringify(qcReceipt), params.now, params.now);
  } else {
    db.prepare(
      `INSERT INTO production_operations(run_id, id, spec_json, state)
       VALUES (?, ?, ?, ?)`,
    ).run(params.runId, opId, canonicalJson(opSpec), runState === "running" ? "running" : "pending");
  }

  const runRow = db.prepare("SELECT * FROM production_runs WHERE id = ?")
    .get(params.runId) as import("../src/server/agent/production-store.js").RunRow;
  return {
    runRow,
    outputRef: { artifactId, revisionId },
    artifactId,
    revisionId,
    blobDigest: blob.digest,
    attemptId,
  };
}

function readStoredLocalQc(runtime: AgentRuntime, rootAttemptId: string): ContinuationRow | undefined {
  const row = runtime.database.prepare("SELECT detail FROM production_attempt_outputs WHERE attempt_id = ?")
    .get(rootAttemptId) as { detail: string | null } | undefined;
  const receipt = parseFinishingQcReceipt(row?.detail);
  return receipt?.localQcContinuation as ContinuationRow | undefined;
}

function countQcNoticesAndRequests(runtime: AgentRuntime, convId: string, sourceRequestId: string): {
  notices: Array<{ id: string; request_id: string | null; state: string }>;
  extraRequests: Array<{ id: string; state: string; command_id: string }>;
} {
  const notices = runtime.database.prepare(
    "SELECT id, request_id, state FROM messages WHERE conversation_id = ? AND role = 'system_notice' ORDER BY created_seq ASC",
  ).all(convId) as Array<{ id: string; request_id: string | null; state: string }>;
  const extraRequests = runtime.database.prepare(
    "SELECT id, state, command_id FROM requests WHERE conversation_id = ? AND id <> ? ORDER BY queue_seq ASC",
  ).all(convId, sourceRequestId) as Array<{ id: string; state: string; command_id: string }>;
  return { notices, extraRequests };
}

test("场景 1：同回合活跃期连续推进 v1->v2->v3->v4(remix v3) 零抢跑刷屏，主回合终结后 v1/v2 安全撤销、v4 干净收敛且 0 孤儿请求", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-s25-p5-b1-s1-"));
  let tick = Date.parse("2026-12-23T10:00:00.000Z");
  const clock = () => { tick += 1000; return new Date(tick).toISOString(); };
  const owner = "alice";
  const runtime = await createOfflineRuntime(dir, clock);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const conv = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "长回合同步修片" }).conversation;
  const work = createWork(runtime.database, clock(), { ownerId: owner, conversationId: conv.id }, "春季宣传短片");
  const source = createSourceTurn(runtime, owner, conv.id, "请帮我剪一版完整短片，做完直接交付。", clock(), "running");

  const jumpCutDefect = (startMs: number): DeliveryQcDefect => ({
    code: "jump_cut",
    severity: "blocking",
    confidence: "high",
    fixability: "free_patch",
    startMs,
    endMs: startMs + 400,
    shotIndex: 1,
    segmentId: "seg-1",
    message: `在 ${(startMs / 1000).toFixed(1)}s 处存在跳剪`,
    evidence: "jump_cut_detected",
  });

  // v1 -> v2 -> v3 -> v4 (v4 为 v3 的 edit_video patch 补丁)，全程 sourceRequest.state === 'running'
  const v1 = seedLocalRenderRun(runtime, {
    owner, convId: conv.id, workId: work.id,
    sourceRequestId: source.requestId, sourceMessageId: source.messageId,
    runId: "run-v1", title: "春季宣传短片", now: clock(),
    actionableDefects: [jumpCutDefect(800)], payloadTag: "v1",
  });
  const out1 = enqueueDeliveryQcOnRunTerminal(runtime.database, clock(), v1.runRow, [v1.outputRef]);
  assert.equal(out1.enqueued, null, "主回合 running 期间 v1 严禁抢跑入队");

  // 额外核验：即使 v2 处于 running 且未覆写 v1 的独立 artifact head，同源新运行也立即取代 v1 的旧本地 QC 锚点
  const v2Running = seedLocalRenderRun(runtime, {
    owner, convId: conv.id, workId: work.id,
    sourceRequestId: source.requestId, sourceMessageId: source.messageId,
    runId: "run-v2-pending", title: "春季宣传短片", now: clock(),
    runState: "running", payloadTag: "v2-pending",
  });
  const v1Stored = readStoredLocalQc(runtime, v1.attemptId)!;
  assert.equal(v1Stored.state, "waiting_for_run");
  const v1FreshAgainstRunningV2 = evaluateContinuationBaseFreshness(runtime.database, v1Stored);
  assert.equal(v1FreshAgainstRunningV2.fresh, false, "同源请求后续新运行（即使尚在 running 且不同 artifact）必须判为取代旧本地 QC");
  if (!v1FreshAgainstRunningV2.fresh) {
    assert.equal(v1FreshAgainstRunningV2.code, "STALE_REVISION");
    assert.equal(v1FreshAgainstRunningV2.cancelReason, "superseded_by_new_instruction");
  }
  // 将占位 running 运行置为 cancelled 以便继续演进 v2 -> v3 -> v4
  runtime.database.prepare("UPDATE production_runs SET state = 'cancelled' WHERE id = ?").run(v2Running.runRow.id);

  const v2 = seedLocalRenderRun(runtime, {
    owner, convId: conv.id, workId: work.id,
    sourceRequestId: source.requestId, sourceMessageId: source.messageId,
    runId: "run-v2", title: "春季宣传短片", now: clock(),
    artifactId: v1.artifactId, actionableDefects: [jumpCutDefect(1200)], payloadTag: "v2",
  });
  const out2 = enqueueDeliveryQcOnRunTerminal(runtime.database, clock(), v2.runRow, [v2.outputRef]);
  assert.equal(out2.enqueued, null, "主回合 running 期间 v2 严禁抢跑入队");

  const v3 = seedLocalRenderRun(runtime, {
    owner, convId: conv.id, workId: work.id,
    sourceRequestId: source.requestId, sourceMessageId: source.messageId,
    runId: "run-v3", title: "春季宣传短片", now: clock(),
    artifactId: v1.artifactId, actionableDefects: [jumpCutDefect(1600)], payloadTag: "v3",
  });
  const out3 = enqueueDeliveryQcOnRunTerminal(runtime.database, clock(), v3.runRow, [v3.outputRef]);
  assert.equal(out3.enqueued, null, "主回合 running 期间 v3 严禁抢跑入队");

  const v4 = seedLocalRenderRun(runtime, {
    owner, convId: conv.id, workId: work.id,
    sourceRequestId: source.requestId, sourceMessageId: source.messageId,
    runId: "run-v4", title: "春季宣传短片", now: clock(),
    remixOfRunId: v3.runRow.id, artifactId: v1.artifactId,
    actionableDefects: [], payloadTag: "v4-clean",
  });
  const out4 = enqueueDeliveryQcOnRunTerminal(runtime.database, clock(), v4.runRow, [v4.outputRef]);
  assert.equal(out4.enqueued, null, "主回合 running 期间 v4 严禁抢跑入队");

  // 整个 v1..v4 推进期间：0 条 system_notice QC 排队消息、0 条额外 requests 入队
  const duringMainTurn = countQcNoticesAndRequests(runtime, conv.id, source.requestId);
  assert.equal(duringMainTurn.notices.length, 0, "主回合活跃期间必须 0 条 QC system_notice");
  assert.equal(duringMainTurn.extraRequests.length, 0, "主回合活跃期间必须 0 条额外 QC requests");
  const v3ChainBeforeTerminal = readStoredLocalQc(runtime, v3.attemptId)!;
  assert.equal(v3ChainBeforeTerminal.state, "waiting_for_run");
  assert.equal(v3ChainBeforeTerminal.delivery_run_id, v4.runRow.id, "v4 必须归并到 v3 根记录并推进 delivery_run_id");

  // 主回合结束 -> 触发 recheckContinuationsAfterRequestTerminal
  runtime.database.prepare("UPDATE requests SET state = 'completed', updated_at = ? WHERE id = ?")
    .run(clock(), source.requestId);
  const kicked = recheckContinuationsAfterRequestTerminal(runtime.database, clock(), conv.id, owner, source.requestId);
  assert.equal(kicked, false, "终版 v4 零可操作缺陷时不应额外唤醒排队请求");

  // v1、v2 旧本地 QC 被干净撤销；v4 所在链干净收敛为 completed；全程 0 刷屏消息、0 孤儿排队请求
  const v1Final = readStoredLocalQc(runtime, v1.attemptId)!;
  const v2Final = readStoredLocalQc(runtime, v2.attemptId)!;
  const v4ChainFinal = readStoredLocalQc(runtime, v3.attemptId)!;
  assert.equal(v1Final.state, "cancelled");
  assert.equal(v1Final.cancel_reason, "superseded_by_new_instruction");
  assert.equal(v2Final.state, "cancelled");
  assert.equal(v2Final.cancel_reason, "superseded_by_new_instruction");
  assert.equal(v4ChainFinal.state, "completed");
  assert.equal(v4ChainFinal.delivery_run_id, v4.runRow.id);
  const v4Del = JSON.parse(v4ChainFinal.delegation_json) as ContinuationDelegationPayload;
  assert.equal(v4Del.deliveryQc?.status, "verified_local_clean");
  assert.ok(v4Del.deliveryQc?.checkedRunIds.includes(v4.runRow.id));

  const afterTerminal = countQcNoticesAndRequests(runtime, conv.id, source.requestId);
  assert.equal(afterTerminal.notices.length, 0, "干净收敛后不应产生任何刷屏 system_notice");
  assert.equal(afterTerminal.extraRequests.length, 0, "干净收敛后应保持 0 条孤儿请求");
});

test("场景 2：主回合在含可操作跳剪缺陷的 v1 完成后未自行修复即结束 -> 先延后零抢跑，结束后精准恢复入队 1 条 delivery_qc", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-s25-p5-b1-s2-"));
  let tick = Date.parse("2026-12-23T10:10:00.000Z");
  const clock = () => { tick += 1000; return new Date(tick).toISOString(); };
  const owner = "alice";
  const runtime = await createOfflineRuntime(dir, clock);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const conv = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "延后恢复质检" }).conversation;
  const work = createWork(runtime.database, clock(), { ownerId: owner, conversationId: conv.id }, "产品开箱短片");
  const source = createSourceTurn(runtime, owner, conv.id, "帮我把素材剪成 4 秒样片。", clock(), "running");

  const v1 = seedLocalRenderRun(runtime, {
    owner, convId: conv.id, workId: work.id,
    sourceRequestId: source.requestId, sourceMessageId: source.messageId,
    runId: "run-s2-v1", title: "产品开箱短片", now: clock(),
    actionableDefects: [{
      code: "jump_cut",
      severity: "blocking",
      confidence: "high",
      fixability: "free_patch",
      startMs: 1200,
      endMs: 1600,
      shotIndex: 1,
      segmentId: "seg-1",
      message: "1.2s 处存在明显跳剪",
      evidence: "jump_cut_s2",
    }],
    payloadTag: "s2-v1",
  });

  // 1) 主回合仍 running -> 必须延后为 waiting_for_run，0 抢跑消息与请求
  const deferredOutcome = enqueueDeliveryQcOnRunTerminal(runtime.database, clock(), v1.runRow, [v1.outputRef]);
  assert.equal(deferredOutcome.enqueued, null);
  const storedDeferred = readStoredLocalQc(runtime, v1.attemptId)!;
  assert.equal(storedDeferred.state, "waiting_for_run");
  assert.equal(storedDeferred.delivery_run_id, v1.runRow.id);
  const storedDeferredDel = JSON.parse(storedDeferred.delegation_json) as ContinuationDelegationPayload;
  assert.equal(storedDeferredDel.deliveryQc?.checkedRunIds.includes(v1.runRow.id), false, "延后期间绝不可提前标记 checkedRunIds");

  const whileRunning = countQcNoticesAndRequests(runtime, conv.id, source.requestId);
  assert.equal(whileRunning.notices.length, 0);
  assert.equal(whileRunning.extraRequests.length, 0);

  // 2) 主回合结束（未产生新运行）-> recheckContinuationsAfterRequestTerminal 立即精准入队 1 条 delivery_qc
  runtime.database.prepare("UPDATE requests SET state = 'completed', updated_at = ? WHERE id = ?")
    .run(clock(), source.requestId);
  const resumed = recheckContinuationsAfterRequestTerminal(runtime.database, clock(), conv.id, owner, source.requestId);
  assert.equal(resumed, true, "主回合结束后存在可操作缺陷的延后 QC 必须精准恢复入队");

  const afterResume = countQcNoticesAndRequests(runtime, conv.id, source.requestId);
  assert.equal(afterResume.extraRequests.length, 1, "应精准入队 1 条 delivery_qc 请求");
  assert.equal(afterResume.extraRequests[0]!.state, "queued");
  assert.equal(afterResume.notices.length, 1, "应精准写入 1 条 system_notice");
  assert.equal(afterResume.notices[0]!.state, "queued");
  assert.equal(afterResume.notices[0]!.request_id, afterResume.extraRequests[0]!.id);

  // 再次重复调用 recheck 保持幂等（不重复入队）
  const repeated = recheckContinuationsAfterRequestTerminal(runtime.database, clock(), conv.id, owner, source.requestId);
  assert.equal(repeated, false);
  assert.equal(countQcNoticesAndRequests(runtime, conv.id, source.requestId).extraRequests.length, 1);
});

test("场景 3：多跳 remix_of_run_id (v1->v2->v3) 归并、覆盖/取消 queued 请求原子止损与 director_work_memory.evidenceReceipts 已核验帧复用", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-s25-p5-b1-s3-"));
  let tick = Date.parse("2026-12-23T10:20:00.000Z");
  const clock = () => { tick += 1000; return new Date(tick).toISOString(); };
  const owner = "alice";
  const runtime = await createOfflineRuntime(dir, clock);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  // === 3a) 多跳 remix_of_run_id (v1 -> v2 -> v3) 归并 + 覆盖/终态原子止损旧 queued 请求 ===
  const convA = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "多跳局改与止损" }).conversation;
  const workA = createWork(runtime.database, clock(), { ownerId: owner, conversationId: convA.id }, "多跳局改样片");
  const srcA = createSourceTurn(runtime, owner, convA.id, "帮我剪出样片并自动修复技术缺陷。", clock(), "completed");

  const v1 = seedLocalRenderRun(runtime, {
    owner, convId: convA.id, workId: workA.id,
    sourceRequestId: srcA.requestId, sourceMessageId: srcA.messageId,
    runId: "run-hop-v1", title: "多跳局改样片", now: clock(),
    actionableDefects: [{
      code: "jump_cut",
      severity: "blocking",
      confidence: "high",
      fixability: "free_patch",
      startMs: 500,
      endMs: 900,
      message: "v1 跳剪缺陷",
      evidence: "hop-v1-jump",
    }],
    payloadTag: "hop-v1",
  });
  const enq1 = enqueueDeliveryQcOnRunTerminal(runtime.database, clock(), v1.runRow, [v1.outputRef]);
  assert.ok(enq1.enqueued, "v1 检出缺陷应入队首轮 QC 请求 reqQc1");
  const reqQc1Id = enq1.enqueued.requestId;

  // 第 2 跳 v2 (remix_of_run_id = v1) 检出新缺陷并覆盖入队 reqQc2 -> 旧 queued reqQc1 及其消息必须原子置 stopped
  const v2 = seedLocalRenderRun(runtime, {
    owner, convId: convA.id, workId: workA.id,
    sourceRequestId: srcA.requestId, sourceMessageId: srcA.messageId,
    runId: "run-hop-v2", title: "多跳局改样片", now: clock(),
    remixOfRunId: v1.runRow.id, artifactId: v1.artifactId,
    actionableDefects: [{
      code: "flash_tail",
      severity: "blocking",
      confidence: "high",
      fixability: "free_patch",
      startMs: 3600,
      endMs: 4000,
      message: "v2 尾闪缺陷",
      evidence: "hop-v2-flash",
    }],
    payloadTag: "hop-v2",
  });
  const contForV2 = findDeliveryQcContinuationForRun(runtime.database, v2.runRow.id);
  assert.ok(contForV2 && contForV2.id === `lqc_${v1.runRow.id}`, "第 2 跳 v2 必须命中根记录 lqc_v1");
  const enq2 = enqueueDeliveryQcOnRunTerminal(runtime.database, clock(), v2.runRow, [v2.outputRef]);
  assert.ok(enq2.enqueued, "v2 检出新缺陷应入队 reqQc2");
  const reqQc2Id = enq2.enqueued.requestId;
  assert.notEqual(reqQc2Id, reqQc1Id);

  const reqQc1Row = runtime.database.prepare("SELECT state FROM requests WHERE id = ?").get(reqQc1Id) as { state: string };
  const msgQc1Row = runtime.database.prepare("SELECT state FROM messages WHERE request_id = ?").get(reqQc1Id) as { state: string };
  assert.equal(reqQc1Row.state, "stopped", "被新 QC 请求覆盖的旧 queued 请求必须原子置 stopped");
  assert.equal(msgQc1Row.state, "stopped", "被覆盖旧 queued 请求对应的 system_notice 消息必须原子置 stopped");

  // 第 3 跳 v3 (remix_of_run_id = v2)：此时 existingLocal.delivery_run_id 已更新为 v2、rootRun 为 v1，均不等于 v3
  const v3 = seedLocalRenderRun(runtime, {
    owner, convId: convA.id, workId: workA.id,
    sourceRequestId: srcA.requestId, sourceMessageId: srcA.messageId,
    runId: "run-hop-v3", title: "多跳局改样片", now: clock(),
    remixOfRunId: v2.runRow.id, artifactId: v1.artifactId,
    actionableDefects: [], payloadTag: "hop-v3-clean",
  });
  const contForV3 = findDeliveryQcContinuationForRun(runtime.database, v3.runRow.id);
  assert.ok(contForV3 && contForV3.id === `lqc_${v1.runRow.id}`, "第 3 跳 v3 必须仍归并命中同一根记录 lqc_v1");

  // 在 director_work_memory 写入 v3 已看帧（避免 v3 在 reverify_clean 再次入队抽帧），验证 v3 直接完成并把遗留 queued reqQc2 原子置 stopped
  syncShotEvidenceReceipt(runtime.database, clock(), { ownerId: owner, conversationId: convA.id, workId: workA.id }, {
    receiptId: "rcpt-v3-verified",
    artifactId: v3.artifactId,
    revisionId: v3.revisionId,
    blobId: "blob-v3",
    blobDigest: v3.blobDigest,
    mediaKind: "video",
    sampledTimesMs: [600, 2000, 3800],
    frameDigests: ["fd-600", "fd-2000", "fd-3800"],
    frames: [
      { timeMs: 600, frameDigest: "fd-600", sentAt: clock() },
      { timeMs: 2000, frameDigest: "fd-2000", sentAt: clock() },
      { timeMs: 3800, frameDigest: "fd-3800", sentAt: clock() },
    ],
    visualAuthMode: "full",
    visualSentToModel: true,
    transcriptExposed: false,
    dialogueStatus: "skipped",
    referenceDigests: [],
    scriptDigest: null,
    inspectedAt: clock(),
  });
  const out3 = enqueueDeliveryQcOnRunTerminal(runtime.database, clock(), v3.runRow, [v3.outputRef]);
  assert.equal(out3.enqueued, null, `v3 已有实发帧核验且 0 缺陷，应直接完成不额外入队; stored=${JSON.stringify(readStoredLocalQc(runtime, v1.attemptId))}`);

  const reqQc2Row = runtime.database.prepare("SELECT state FROM requests WHERE id = ?").get(reqQc2Id) as { state: string };
  const msgQc2Row = runtime.database.prepare("SELECT state FROM messages WHERE request_id = ?").get(reqQc2Id) as { state: string };
  assert.equal(reqQc2Row.state, "stopped", "接续进入 completed 终态时遗留 queued reqQc2 必须原子置 stopped");
  assert.equal(msgQc2Row.state, "stopped", "接续进入 completed 终态时遗留 queued msgQc2 必须原子置 stopped");

  const finalHopCont = readStoredLocalQc(runtime, v1.attemptId)!;
  assert.equal(finalHopCont.state, "completed");
  assert.equal(finalHopCont.delivery_run_id, v3.runRow.id);
  const remainingQueuedA = runtime.database.prepare(
    "SELECT COUNT(*) FROM requests WHERE conversation_id = ? AND state = 'queued'",
  ).pluck().get(convA.id) as number;
  assert.equal(remainingQueuedA, 0, "多跳链收敛后对话 A 不得残留任何 queued 孤儿请求");

  // === 3b) 整行取消时（同源更新运行取代）cancelContinuationRowAndNotify 原子止损旧 queued 请求 ===
  const convCancel = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "取消止损验证" }).conversation;
  const workCancel = createWork(runtime.database, clock(), { ownerId: owner, conversationId: convCancel.id }, "取消止损样片");
  const srcCancel = createSourceTurn(runtime, owner, convCancel.id, "剪一版样片。", clock(), "completed");
  const vc1 = seedLocalRenderRun(runtime, {
    owner, convId: convCancel.id, workId: workCancel.id,
    sourceRequestId: srcCancel.requestId, sourceMessageId: srcCancel.messageId,
    runId: "run-cancel-v1", title: "取消止损样片", now: clock(),
    actionableDefects: [{
      code: "jump_cut", severity: "blocking", confidence: "high", fixability: "free_patch",
      startMs: 1000, endMs: 1400, message: "跳剪", evidence: "cancel-jump",
    }],
    payloadTag: "cancel-v1",
  });
  const enqCancel = enqueueDeliveryQcOnRunTerminal(runtime.database, clock(), vc1.runRow, [vc1.outputRef]);
  assert.ok(enqCancel.enqueued);
  const queuedCancelReqId = enqCancel.enqueued.requestId;
  // 同作品出现更新的渲染运行 -> recheck 触发 cancelContinuationRowAndNotify
  seedLocalRenderRun(runtime, {
    owner, convId: convCancel.id, workId: workCancel.id,
    sourceRequestId: srcCancel.requestId, sourceMessageId: srcCancel.messageId,
    runId: "run-cancel-v2", title: "取消止损样片", now: clock(),
    runState: "running", payloadTag: "cancel-v2",
  });
  recheckContinuationsAfterRequestTerminal(runtime.database, clock(), convCancel.id, owner, srcCancel.requestId);
  const stoppedCancelReq = runtime.database.prepare("SELECT state FROM requests WHERE id = ?").get(queuedCancelReqId) as { state: string };
  const stoppedCancelMsg = runtime.database.prepare("SELECT state FROM messages WHERE request_id = ?").get(queuedCancelReqId) as { state: string };
  assert.equal(stoppedCancelReq.state, "stopped", "取消接续行时对应 queued 请求必须原子置 stopped");
  assert.equal(stoppedCancelMsg.state, "stopped", "取消接续行时对应 queued system_notice 必须原子置 stopped");

  // === 3c) director_work_memory.evidenceReceipts 生产真源已核验帧复用：主回合已看缺口帧则恢复复核直接通过；缺 sentAt/未看帧则精准入队 1 次 ===
  const convFrame = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "已核验帧复用" }).conversation;
  const workFrame = createWork(runtime.database, clock(), { ownerId: owner, conversationId: convFrame.id }, "人物主体核验样片");
  const srcFrame = createSourceTurn(runtime, owner, convFrame.id, "帮我剪成片并检查画面人物一致。", clock(), "running");

  const visualReviewDefect: DeliveryQcDefect = {
    code: "subject_identity_review",
    severity: "warning",
    confidence: "medium",
    fixability: "visual_review_needed",
    startMs: 1000,
    endMs: 2000,
    shotIndex: 1,
    segmentId: "seg-1",
    message: "需抽取 1.5s 代表帧复核主体一致性",
    evidence: "identity_review_needed",
  };
  const identityTargets: DeliveryQcIdentityReviewTarget[] = [{
    shotIndex: 1,
    segmentId: "seg-1",
    startMs: 1000,
    endMs: 2000,
    representativeTimeMs: 1500,
  }];

  const vf1 = seedLocalRenderRun(runtime, {
    owner, convId: convFrame.id, workId: workFrame.id,
    sourceRequestId: srcFrame.requestId, sourceMessageId: srcFrame.messageId,
    runId: "run-frame-reuse-v1", title: "人物主体核验样片", now: clock(),
    actionableDefects: [visualReviewDefect],
    identityReviewTargets: identityTargets,
    suggestedInspectTimesMs: [1500],
    payloadTag: "frame-reuse-v1",
  });

  // 主回合活跃期先延后
  assert.equal(enqueueDeliveryQcOnRunTerminal(runtime.database, clock(), vf1.runRow, [vf1.outputRef]).enqueued, null);

  // 主回合结束前通过生产真源 syncShotEvidenceReceipt 写入该修订 1500ms 的真实外发核验帧收据
  syncShotEvidenceReceipt(runtime.database, clock(), { ownerId: owner, conversationId: convFrame.id, workId: workFrame.id }, {
    receiptId: "rcpt-frame-reuse-v1",
    artifactId: vf1.artifactId,
    revisionId: vf1.revisionId,
    blobId: "blob-frame-reuse-v1",
    blobDigest: vf1.blobDigest,
    mediaKind: "video",
    sampledTimesMs: [1500],
    frameDigests: ["fd-1500-verified"],
    frames: [
      { timeMs: 1500, frameDigest: "fd-1500-verified", sentAt: clock() },
    ],
    visualAuthMode: "full",
    visualSentToModel: true,
    transcriptExposed: false,
    dialogueStatus: "skipped",
    referenceDigests: [],
    scriptDigest: null,
    inspectedAt: clock(),
  });

  // 主回合结束 -> 恢复复核合并 director_work_memory.evidenceReceipts 后直接达成 verified_with_frames，零重复抽帧入队！
  runtime.database.prepare("UPDATE requests SET state = 'completed', updated_at = ? WHERE id = ?")
    .run(clock(), srcFrame.requestId);
  const frameResumed = recheckContinuationsAfterRequestTerminal(runtime.database, clock(), convFrame.id, owner, srcFrame.requestId);
  assert.equal(frameResumed, false, "主回合已核验必需帧时恢复复核不得再入队重复抽帧回合");
  const vf1Stored = readStoredLocalQc(runtime, vf1.attemptId)!;
  assert.equal(vf1Stored.state, "completed");
  const vf1Del = JSON.parse(vf1Stored.delegation_json) as ContinuationDelegationPayload;
  assert.equal(vf1Del.deliveryQc?.status, "verified_with_frames");
  assert.deepEqual(vf1Del.deliveryQc?.inspectedFrameTimesByRun?.[vf1.runRow.id], [1500]);
  assert.ok(vf1Del.deliveryQc?.visualInspectedRunIds?.includes(vf1.runRow.id));
  assert.equal(countQcNoticesAndRequests(runtime, convFrame.id, srcFrame.requestId).extraRequests.length, 0);

  // 对照：仅有缺少 sentAt 的旧/未实发帧记录时绝不视为已核验，恢复复核仍精准入队 1 次抽帧复核
  const convUninspected = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "未看帧对照" }).conversation;
  const workUninspected = createWork(runtime.database, clock(), { ownerId: owner, conversationId: convUninspected.id }, "未看帧对照样片");
  const srcUninspected = createSourceTurn(runtime, owner, convUninspected.id, "帮我剪成片并检查画面人物一致。", clock(), "running");
  const vu1 = seedLocalRenderRun(runtime, {
    owner, convId: convUninspected.id, workId: workUninspected.id,
    sourceRequestId: srcUninspected.requestId, sourceMessageId: srcUninspected.messageId,
    runId: "run-frame-miss-v1", title: "未看帧对照样片", now: clock(),
    actionableDefects: [visualReviewDefect],
    identityReviewTargets: identityTargets,
    suggestedInspectTimesMs: [1500],
    payloadTag: "frame-miss-v1",
  });
  assert.equal(enqueueDeliveryQcOnRunTerminal(runtime.database, clock(), vu1.runRow, [vu1.outputRef]).enqueued, null);
  syncShotEvidenceReceipt(runtime.database, clock(), { ownerId: owner, conversationId: convUninspected.id, workId: workUninspected.id }, {
    receiptId: "rcpt-frame-unsent-v1",
    artifactId: vu1.artifactId,
    revisionId: vu1.revisionId,
    blobId: "blob-frame-miss-v1",
    blobDigest: vu1.blobDigest,
    mediaKind: "video",
    sampledTimesMs: [1500],
    frameDigests: ["fd-1500-unsent"],
    frames: [
      { timeMs: 1500, frameDigest: "fd-1500-unsent" },
    ],
    visualAuthMode: "full",
    visualSentToModel: true,
    transcriptExposed: false,
    dialogueStatus: "skipped",
    referenceDigests: [],
    scriptDigest: null,
    inspectedAt: clock(),
  });
  runtime.database.prepare("UPDATE requests SET state = 'completed', updated_at = ? WHERE id = ?")
    .run(clock(), srcUninspected.requestId);
  const uninspectedResumed = recheckContinuationsAfterRequestTerminal(runtime.database, clock(), convUninspected.id, owner, srcUninspected.requestId);
  assert.equal(uninspectedResumed, true, "缺少真实 sentAt 或未核验所需缺口帧时，恢复复核仍应精准入队 1 次抽帧 QC");
  assert.equal(countQcNoticesAndRequests(runtime, convUninspected.id, srcUninspected.requestId).extraRequests.length, 1);
});
