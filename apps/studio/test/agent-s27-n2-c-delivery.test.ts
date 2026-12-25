import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { buildLocalRuntime } from "./helpers/native-render.js";
import { getArtifactRow, insertRevision, selectArtifactHeadRevision } from "../src/server/agent/artifact-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { emptyReferences, insertMessage, insertQueuedRequest } from "../src/server/agent/conversation-store.js";
import {
  assertContinuationToolAllowed, enqueueDeliveryQcOnRunTerminal, findDeliveryQcContinuationForRun, recordDeliveryDecision,
  finishContinuationTurn, recordLocalDeliveryPatch, recordReceivedDeliveryFrames, startContinuationTurn,
  readDeliveryReview, recheckContinuationsAfterRequestTerminal, reconcileDirectorContinuations, type ContinuationDelegationPayload,
} from "../src/server/agent/director/continuation.js";
import { resolveRunFinalOutput, runRow } from "../src/server/agent/production-store.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";

async function setup(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-delivery-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });
  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const now = "2026-10-28T00:00:00.000Z";
  const ownerId = "owner";
  const conversationId = runtime.service.createConversation(ownerId, { commandId: "create", title: "审片" }).conversation.id;
  const scope = { ownerId, conversationId };
  const workId = createWork(db, now, scope, "短片").id;
  const requestId = newAgentId("req"), messageId = newAgentId("msg"), artifactId = newAgentId("art");
  const text = "请帮我剪一版完整短片，核对画面后直接交付。";
  insertMessage(db, now, { ...scope, id: messageId, requestId, text, role: "user", kind: "chat", state: "completed",
    target: null, references: emptyReferences(), createdSeq: 1, mediaOutboundPolicy: "allow_bound_model" });
  insertQueuedRequest(db, now, { ...scope, id: requestId, messageId, text, commandId: "cut", target: null, skillId: null,
    queueSeq: 1, modelId: "offline", mediaOutboundPolicy: "allow_bound_model" });
  db.prepare("UPDATE requests SET state='running', model_binding_json='{}' WHERE id=?").run(requestId);
  db.prepare(`INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_number, created_seq, created_at, updated_at)
    VALUES (?,?,?,'短片','video',?,0,1,?,?)`).run(artifactId, conversationId, ownerId, workId, now, now);

  function admit(n: number, autoQc = true) {
    const id = `run-${n}`, attempt = `attempt-${n}`, op = { operationId: "cut", outputSlot: "video", kind: "render", inputs: [], parameters: { assembly: "ordered_concat" } };
    const snapshot = { type: "local_creation", workId, requestSource: { requestId, messageId }, autoQc,
      operations: [op], inputSources: [], finalOutput: { operationId: op.operationId, outputSlot: op.outputSlot } };
    db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
      .run(id, canonicalJson(snapshot), digestOf(snapshot), now);
    db.prepare(`INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,title,state,revision,
      created_seq,created_at,updated_at,source_request_id,remix_of_run_id) VALUES(?,?,?,?,?,'短片','succeeded',1,?,?,?,?,?)`)
      .run(id, ownerId, conversationId, workId, id, n, now, now, requestId, n > 1 ? `run-${n-1}` : null);
    return { id, attempt, op };
  }
  function render(n: number, autoQc = true, missing = false) {
    const { id, attempt, op } = admit(n, autoQc);
    const blob = blobs.persist(ownerId, conversationId, Buffer.from(id), "video/mp4", 4000);
    const art = getArtifactRow(db, ownerId, artifactId)!;
    const ref = { artifactId, revisionId: insertRevision(db, now, art, art.head_revision_id, {
      title: "短片", kind: "video", content: { format: "media", mimeType: "video/mp4", blobId: blob.id, durationMs: 4000 },
    }, null, "production_output", null, id).id };
    db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES(?,'cut',?,'succeeded',?,?)")
      .run(id, canonicalJson(op), blob.id, ref.revisionId);
    db.prepare(`INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor)
      VALUES(?,?,'cut',1,?,'observed','succeeded',0)`).run(attempt, id, attempt);
    const receipt = { kind: "finishing_qc", ok: true, faststart: true, durationMs: 4000, blockingCodes: [], warningCodes: [], warnings: [],
      deliveryQc: { runId: id, checkedAt: now, durationMs: 4000, actionableDefects: [], blockedDefects: [], unverifiedChecks: [] } };
    db.prepare(`INSERT INTO production_attempt_outputs(attempt_id,blob_id,digest,exit_code,exit_kind,detail,created_at,updated_at)
      VALUES(?,?,?,0,'completed',?,?,?)`).run(attempt, blob.id, blob.digest, missing ? null : canonicalJson(receipt), now, now);
    const terminal = () => enqueueDeliveryQcOnRunTerminal(db, now, runRow(db, id), [ref]);
    return { ...ref, terminal, id };
  }
  return { db, now, requestId, admit, render, scope, blobs, head: () => getArtifactRow(db, ownerId, artifactId)!.head_revision_id };
}

for (const verdict of ["recommend", "reject"] as const) {
  test(`主会话父子选版 ${verdict}，缺少双方证据拒绝，回滚、重入和恢复不重复交付`, async t => {
    const { db, now, requestId, render, scope, blobs, head } = await setup(t);
    const parent = render(1);
    assert.equal(parent.terminal().suppressCompletion, true);
    const child = render(2);
    assert.equal(child.terminal().suppressCompletion, true);
    assert.equal(readDeliveryReview(db, child.id)?.parentRevisionId, parent.revisionId);
    assert.equal(parent.terminal().suppressCompletion, true, "迟到的父版事件不得覆盖新版");
    assert.equal(findDeliveryQcContinuationForRun(db, child.id)?.delivery_run_id, child.id);
    const [chosen, other] = verdict === "recommend" ? [parent, child] : [child, parent];
    const input = { artifactId: chosen.artifactId, revisionId: chosen.revisionId, comparedRevisionId: other.revisionId,
      verdict, reason: "对照画面后主体动作不连贯", unresolved: ["未听审"] };
    const select = db.transaction((received: string[], rollback = false) => {
      const decision = recordDeliveryDecision(db, now, requestId, input, received);
      if (decision?.verdict === "recommend") selectArtifactHeadRevision(db, blobs, now, scope, input);
      if (rollback) throw new Error("rollback");
      return decision;
    });
    const both = [parent.revisionId, child.revisionId];
    assert.throws(() => recordDeliveryDecision(db, now, requestId, {
      ...child, verdict: "recommend", reason: "选新版",
    }, both), /comparedRevisionId/);
    assert.throws(() => select([parent.revisionId]), /接收证据/);
    if (verdict === "recommend") {
      recordReceivedDeliveryFrames(db, now, requestId, child.revisionId, [2000, 3100]);
      recordReceivedDeliveryFrames(db, now, requestId, parent.revisionId, [2000]);
    }
    assert.throws(() => select(both, true), /rollback/);
    assert.equal(head(), child.revisionId);
    const result = select(both);
    assert.equal(result?.revisionId, verdict === "reject" ? null : parent.revisionId);
    assert.equal(head(), chosen.revisionId);
    assert.throws(() => select(both));
    db.prepare("UPDATE requests SET state='completed' WHERE id=?").run(requestId);
    assert.equal(recheckContinuationsAfterRequestTerminal(db, now, scope.conversationId, scope.ownerId, requestId), false);
    assert.equal(child.terminal().suppressCompletion, true);
    assert.deepEqual(reconcileDirectorContinuations(db, () => now), []);
    const row = findDeliveryQcContinuationForRun(db, child.id)!;
    assert.equal(row.state, "completed");
    const qc = (JSON.parse(row.delegation_json) as ContinuationDelegationPayload).deliveryQc!;
    assert.deepEqual(qc.decision, result);
    assert.deepEqual(readDeliveryReview(db, child.id)?.decision, result);
    assert.equal(qc.latestReport?.runId, chosen.id);
    if (verdict === "recommend") {
      assert.deepEqual(qc.receivedRevisionByRun, { [parent.id]: parent.revisionId, [child.id]: child.revisionId });
      assert.deepEqual(qc.inspectedFrameTimesByRun, { [parent.id]: [2000], [child.id]: [2000, 3100] });
      assert.equal(qc.latestReport?.verificationBoundary.framesSentToModel, true);
      assert.deepEqual(qc.latestReport?.verificationBoundary.inspectedFrameTimesMs, [2000]);
    } else {
      assert.equal(qc.receivedRevisionByRun, undefined, "选版参数不能替代精确帧回执");
    }
    assert.equal(db.prepare("SELECT COUNT(*) FROM messages WHERE role='system_notice'").pluck().get(), 1);
    assert.equal(db.prepare("SELECT COUNT(*) FROM artifact_revisions WHERE artifact_id=?").pluck().get(parent.artifactId), 2);
  });
}

test("缺失收据不补写成功，手动模式不强制选版", async t => {
  const { db, now, requestId, render } = await setup(t);
  const cut = render(1, true, true);
  assert.match(cut.terminal().deliveryNotice ?? "", /缺少终剪收据/);
  assert.equal(db.prepare("SELECT detail FROM production_attempt_outputs").pluck().get(), null);
  const manual = await setup(t);
  const draft = manual.render(1, false);
  assert.deepEqual(draft.terminal(), { enqueued: null });
  assert.equal(recordDeliveryDecision(manual.db, now, manual.requestId, draft), null);
  assert.throws(() => recordDeliveryDecision(manual.db, now, manual.requestId, { ...draft, verdict: "reject" }));
  assert.throws(() => recordDeliveryDecision(db, now, requestId, { ...cut, verdict: "recommend", reason: "检查" }));
});

test("主会话选版前停手，后续终态和重启不再唤醒", async t => {
  const { db, now, requestId, render, scope } = await setup(t);
  const cut = render(1);
  assert.equal(cut.terminal().suppressCompletion, true);
  db.prepare("UPDATE requests SET stop_requested=1 WHERE id=?").run(requestId);
  assert.throws(() => recordDeliveryDecision(db, now, requestId, { ...cut, verdict: "recommend", reason: "核对" }), /停止/);
  db.prepare("UPDATE requests SET state='stopped' WHERE id=?").run(requestId);
  assert.equal(recheckContinuationsAfterRequestTerminal(db, now, scope.conversationId, scope.ownerId, requestId), false);
  assert.deepEqual(reconcileDirectorContinuations(db, () => now), []);
  assert.equal(readDeliveryReview(db, cut.id)?.state, "cancelled");
  assert.equal(db.prepare("SELECT COUNT(*) FROM messages WHERE role='system_notice'").pluck().get(), 0);
});

test("已受理同轮局改跨主请求结束和重启，失败仅唤醒一次并可按保留版重试或选版", async t => {
  const { db, now, requestId, render, admit, scope, head } = await setup(t);
  const parent = render(1);
  parent.terminal();
  const child = admit(2);
  db.prepare("UPDATE production_runs SET state='queued' WHERE id=?").run(child.id);
  db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state) VALUES(?,'cut',?,'pending')")
    .run(child.id, canonicalJson(child.op));
  recordLocalDeliveryPatch(db, now, requestId, parent.id, child.id);
  assert.throws(() => recordDeliveryDecision(db, now, requestId, { ...parent, reason: "选原版" }, [parent.revisionId]), /仍在进行/);
  db.prepare("UPDATE requests SET state='completed' WHERE id=?").run(requestId);
  assert.equal(recheckContinuationsAfterRequestTerminal(db, now, scope.conversationId, scope.ownerId, requestId), false);
  assert.deepEqual(reconcileDirectorContinuations(db, () => now), []);
  assert.equal(findDeliveryQcContinuationForRun(db, child.id)?.state, "waiting_for_run");
  db.prepare("UPDATE production_runs SET state='failed' WHERE id=?").run(child.id);
  db.prepare("UPDATE production_operations SET state='failed' WHERE run_id=?").run(child.id);
  const fail = () => enqueueDeliveryQcOnRunTerminal(db, now, runRow(db, child.id), []);
  const next = fail().enqueued!.requestId;
  assert.equal(fail().enqueued, null);
  db.prepare("UPDATE requests SET state='running' WHERE id=?").run(next);
  const active = startContinuationTurn(db, now, next)!;
  assert.equal(active.delivery_run_id, parent.id);
  assertContinuationToolAllowed(db, next, "edit_video", {
    editAction: "patch", patchRunId: parent.id, patchBaseRevisionId: parent.revisionId,
  });
  const pick = { ...parent, reason: "保留原版", verdict: "recommend" as const };
  assert.throws(() => recordDeliveryDecision(db, now, next, pick), /接收证据/);
  assert.equal(recordDeliveryDecision(db, now, next, pick, [parent.revisionId])?.revisionId, parent.revisionId);
  assert.equal(head(), parent.revisionId);
});

test("实际接收按授权与当前修订合并，阻断或无图不能推荐，迟到帧不能重开决定", async t => {
  const { db, now, requestId, render } = await setup(t);
  const cut = render(1);
  cut.terminal();
  const read = () => (JSON.parse(findDeliveryQcContinuationForRun(db, cut.id)!.delegation_json) as ContinuationDelegationPayload).deliveryQc!;
  const receive = (time: number) => recordReceivedDeliveryFrames(db, now, requestId, cut.revisionId, [time]);
  const input = { ...cut, verdict: "recommend" as const, reason: "画面连贯" };
  assert.throws(() => recordDeliveryDecision(db, now, requestId, input), /接收证据/);
  db.prepare("UPDATE requests SET media_outbound_policy='local_only' WHERE id=?").run(requestId);
  receive(2000);
  assert.equal(read().inspectedFrameTimesByRun?.[cut.id], undefined);
  assert.throws(() => recordDeliveryDecision(db, now, requestId, input, [cut.revisionId]), /接收证据/);
  db.prepare("UPDATE requests SET media_outbound_policy='allow_bound_model' WHERE id=?").run(requestId);
  for (const t of [2500, 1500, 1500, -1, 4000]) receive(t);
  assert.deepEqual(read().inspectedFrameTimesByRun?.[cut.id], [1500, 2500]);
  const defect = { code: "black_frame", severity: "blocking", message: "局部黑屏", startMs: 1000, endMs: 1792 };
  db.prepare(`UPDATE production_attempt_outputs SET detail=json_set(detail,
    '$.deliveryQc.actionableDefects', json(?))`).run(JSON.stringify([defect]));
  assert.throws(() => recordDeliveryDecision(db, now, requestId, input, [cut.revisionId]), /阻断/);
  db.prepare(`UPDATE production_attempt_outputs SET detail=json_set(detail,'$.ok',json('false'))`).run();
  assert.throws(() => recordDeliveryDecision(db, now, requestId, input, [cut.revisionId]), /阻断/);
  const result = recordDeliveryDecision(db, now, requestId, { ...cut, verdict: "reject", reason: "问题未解决" }, [cut.revisionId]);
  assert.ok(result?.unresolved.includes(defect.message));
  receive(3500);
  assert.deepEqual(read().decision, result);
  assert.deepEqual(read().latestReport?.verificationBoundary?.inspectedFrameTimesMs, [1500, 2500]);
  assert.deepEqual(read().inspectedFrameTimesByRun?.[cut.id], [1500, 2500]);
});

test("有实测阻断的成片只披露问题，收据错配时仍按证据不足停止", async t => {
  for (const matched of [true, false]) {
    const { db, now, requestId, render } = await setup(t);
    const cut = render(1);
    db.prepare("UPDATE requests SET state='completed' WHERE id=?").run(requestId);
    db.prepare(`UPDATE production_attempt_outputs SET detail=json_set(detail,
      '$.ok',json('false'),'$.deliveryQc.defectSignature','cut',
      '$.deliveryQc.actionableDefects',json(?))`).run(JSON.stringify([{
      code: "jump_cut", severity: "blocking", confidence: "high", startMs: 800, endMs: 900, message: "切点跳变",
    }]));
    const qcId = cut.terminal().enqueued!.requestId;
    db.prepare("UPDATE requests SET state='running' WHERE id=?").run(qcId);
    assert.ok(startContinuationTurn(db, now, qcId));
    assert.equal(resolveRunFinalOutput(db, runRow(db, cut.id)).receiptVerified, true);
    if (!matched) {
      db.prepare("UPDATE production_attempt_outputs SET detail=json_set(detail,'$.deliveryQc.runId','other')").run();
    }
    db.prepare("UPDATE requests SET state='completed' WHERE id=?").run(qcId);
    finishContinuationTurn(db, now, qcId, "completed");
    const row = findDeliveryQcContinuationForRun(db, cut.id, true)!;
    const qc = (JSON.parse(row.delegation_json) as ContinuationDelegationPayload).deliveryQc!;
    assert.equal(qc.status, "delivered_with_disclosures");
    assert.equal(qc.stopReason, matched ? "unresolved_defects" : "receipt_evidence_unverified");
    assert.equal(qc.decision, undefined);
  }
});

test("历史收图按各版时长和实际链路核验，只更新对应修订的时码", async t => {
  const { db, now, requestId, render } = await setup(t);
  const parent = render(1);
  db.prepare(`UPDATE production_attempt_outputs SET detail=json_set(detail,
    '$.deliveryQc.durationMs',2500,'$.durationMs',2500) WHERE attempt_id='attempt-1'`).run();
  parent.terminal();
  const child = render(2);
  child.terminal();
  const read = () => {
    const row = findDeliveryQcContinuationForRun(db, child.id, true)!;
    return (JSON.parse(row.delegation_json) as ContinuationDelegationPayload).deliveryQc!;
  };
  const receive = (...times: number[]) => recordReceivedDeliveryFrames(db, now, requestId, parent.revisionId, times);
  const current = read().latestReport;
  const setReportRun = db.prepare(`UPDATE production_attempt_outputs SET detail=json_set(detail,
    '$.deliveryQc.runId', ?) WHERE attempt_id='attempt-1'`);
  setReportRun.run(child.id);
  receive(400);
  setReportRun.run(parent.id);
  db.prepare("UPDATE requests SET media_outbound_policy='local_only' WHERE id=?").run(requestId);
  receive(500);
  db.prepare("UPDATE requests SET media_outbound_policy='allow_bound_model' WHERE id=?").run(requestId);
  receive(2000, 2500, 3200);
  receive(1000, 2000);
  assert.deepEqual(read().inspectedFrameTimesByRun, { [parent.id]: [1000, 2000] });
  assert.deepEqual(read().latestReport, current);
  recordReceivedDeliveryFrames(db, now, requestId, child.revisionId, [3200]);
  receive(1500);
  assert.deepEqual(read().inspectedFrameTimesByRun, { [parent.id]: [1000, 1500, 2000], [child.id]: [3200] });
  assert.deepEqual(read().latestReport?.verificationBoundary.inspectedFrameTimesMs, [3200]);
});
