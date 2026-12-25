import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { getArtifactRow, insertRevision, type RenderFileProbe } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { recordReviewConfirmation, requireWork } from "../src/server/agent/creative-work.js";
import {
  enqueueDeliveryQcOnRunTerminal,
  findDeliveryQcContinuationForRun,
  finishContinuationTurn,
} from "../src/server/agent/director/continuation.js";
import { readRunContinuityDetail } from "../src/server/agent/director/run-continuity.js";
import { buildInstructionFacts } from "../src/server/agent/instruction-facts.js";
import { probeRenderInputs, probeVideoFile } from "../src/server/agent/media-probe.js";
import { recordAttemptOutput, resolveRunFinalOutput, runRow, runSegments } from "../src/server/agent/production-store.js";
import {
  resolveRenderNarrationOriginalGain,
  verifyRenderScopeAndMediaRefs,
} from "../src/server/agent/render-precheck.js";
import {
  extractTimelineForRunRevision,
  extractTimelineSegmentsFromRenderOp,
  resolveDeliveryQcConstraints,
  validateEditMutationLocks,
  type DeliveryQcLockConstraints,
  type DeliveryQcReport,
} from "../src/server/agent/qc/delivery-qc.js";
import { resolveContinuationQcFrameAuth } from "../src/server/agent/director/continuation.js";
import {
  findMatchingSucceededAttempt,
  resolveCanonicalRenderOperation,
} from "../src/server/agent/run-output-locator.js";
import { frozenEdit } from "../src/server/agent/remix.js";
import { patchEdit } from "../src/server/agent/source-edit.js";
import { registerSubtitle } from "../src/server/agent/subtitle-service.js";
import { canonicalJson, digestOf } from "../src/server/agent/util.js";
import type {
  CreationBinding,
  LocalCreationSpec,
  LocalRenderOperation,
  MarkdownSection,
  MediaContent,
  RenderParameters,
  RevisionRef,
  ToolEditVideo,
  ToolRenderProject,
} from "../src/shared/agent/generated/contracts.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const runExec = promisify(execFile);

const OWNER = "local-owner";
const NOW = "2026-12-22T10:00:00.000Z";
const VIDEO_CANVAS = { format: "mp4" as const, width: 640, height: 360, fps: 24 as const };

type Runtime = Awaited<ReturnType<typeof buildLocalRuntime>>;
type Scope = { ownerId: string; conversationId: string; workId: string };
type SeededAsset = RevisionRef & {
  blobId: string;
  digest: string;
  ref: { kind: "artifact_revision"; artifactId: string; revisionId: string; digest: string };
};

let runSeqCounter = 1;

function makeLocalRenderOp(
  operationId: string,
  outputSlot: string,
  inputs: LocalRenderOperation["inputs"],
  parameters: RenderParameters,
  itemId = operationId,
): LocalRenderOperation {
  return {
    operationId,
    kind: "render",
    model: null,
    outputSlot,
    inputs,
    parameters,
    target: { groupId: "g-main", itemId, baseRevisionId: null },
  };
}

function seedMedia(
  runtime: Runtime,
  scope: Scope,
  id: string,
  mimeType: "video/mp4" | "audio/wav" | "image/png",
  durationMs: number | null,
  payload = id,
): SeededAsset {
  const db = runtime.database;
  const blob = runtime.production!.blobs.persist(scope.ownerId, scope.conversationId, Buffer.from(payload), mimeType, durationMs);
  const kind = mimeType.startsWith("video/") ? "video" : mimeType.startsWith("audio/") ? "audio" : "image";
  db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,work_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)")
    .run(id, scope.conversationId, scope.ownerId, scope.workId, id, kind, nextSeq(db, "artifacts", scope.conversationId), NOW, NOW);
  const content: MediaContent = { format: "media", blobId: blob.id, mimeType, durationMs };
  const rev = insertRevision(db, NOW, getArtifactRow(db, scope.ownerId, id)!, null, { title: id, kind, content }, null, "user_upload");
  return { artifactId: id, revisionId: rev.id, blobId: blob.id, digest: rev.digest, ref: { kind: "artifact_revision", artifactId: id, revisionId: rev.id, digest: rev.digest } };
}

function seedPlan(runtime: Runtime, scope: Scope, id: string, sectionIds: readonly [string, ...string[]]) {
  const db = runtime.database;
  db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,work_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)")
    .run(id, scope.conversationId, scope.ownerId, scope.workId, "测试方案", "script", nextSeq(db, "artifacts", scope.conversationId), NOW, NOW);
  const sections: [MarkdownSection, ...MarkdownSection[]] = [
    { id: sectionIds[0], title: `片段 ${sectionIds[0]}`, text: `内容 ${sectionIds[0]}` },
    ...sectionIds.slice(1).map(s => ({ id: s, title: `片段 ${s}`, text: `内容 ${s}` })),
  ];
  const rev = insertRevision(db, NOW, getArtifactRow(db, scope.ownerId, id)!, null, {
    title: "测试方案",
    kind: "script",
    content: { format: "markdown", text: sectionIds.map(s => `## ${s}`).join("\n"), sections },
  }, null, "delivered");
  return { artifactId: id, revisionId: rev.id, digest: rev.digest };
}

function makeBinding(workId: string, itemId: string, groupId = "g-main"): CreationBinding {
  return { workId, groupId, itemId, inputSources: [], reviewInputs: [], purpose: "draft" };
}

function seedManualRun(
  runtime: Runtime,
  scope: Scope,
  requestId: string,
  runId: string,
  spec: LocalCreationSpec,
  ops: Array<{
    spec: LocalRenderOperation;
    state?: "succeeded" | "failed" | "running" | "pending" | "cancelled";
    outputBlob?: { id: string; digest: string; mimeType: "video/mp4" | "audio/wav" | "image/png"; durationMs: number | null };
    outputArtifactId?: string;
    itemId?: string;
    attempts: Array<{
      id: string;
      ordinal: number;
      state: "succeeded" | "failed" | "unknown" | "running";
      receipt?: { blobId?: string; digest?: string; exitKind?: "completed" | "failed" | "terminated"; detail?: string };
    }>;
  }>,
) {
  const db = runtime.database;
  const specJson = canonicalJson(spec);
  const snapId = `snap-${runId}`;
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)").run(snapId, specJson, digestOf(specJson), NOW);
  db.prepare(
    `INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,source_request_id,title,state,revision,created_seq,execution_epoch,created_at,updated_at)
     VALUES(?,?,?,?,?,NULL,?,?,?,1,?,1,?,?)`,
  ).run(runId, scope.ownerId, scope.conversationId, scope.workId, snapId, requestId, spec.title, "succeeded", runSeqCounter++, NOW, NOW);

  const byOp = new Map<string, RevisionRef>();
  const ordered: RevisionRef[] = [];
  for (const op of ops) {
    let outRevId: string | null = null;
    if (op.outputBlob && op.outputArtifactId) {
      if (!getArtifactRow(db, scope.ownerId, op.outputArtifactId)) {
        const kind = op.outputBlob.mimeType.startsWith("video/") ? "video" : "audio";
        db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,work_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)")
          .run(op.outputArtifactId, scope.conversationId, scope.ownerId, scope.workId, op.outputArtifactId, kind, nextSeq(db, "artifacts", scope.conversationId), NOW, NOW);
      }
      const art = getArtifactRow(db, scope.ownerId, op.outputArtifactId)!;
      const rev = insertRevision(
        db, NOW, art, null,
        { title: op.outputArtifactId, kind: art.kind, content: { format: "media", blobId: op.outputBlob.id, mimeType: op.outputBlob.mimeType, durationMs: op.outputBlob.durationMs } },
        requestId, "production_output", makeBinding(scope.workId, op.itemId ?? op.spec.operationId), runId,
      );
      outRevId = rev.id;
      const ref = { artifactId: op.outputArtifactId, revisionId: rev.id };
      byOp.set(op.spec.operationId, ref);
      ordered.push(ref);
    }
    db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id,output_revision_id) VALUES(?,?,?,?,?,?)")
      .run(runId, op.spec.operationId, canonicalJson(op.spec), op.state ?? "succeeded", op.outputBlob?.id ?? null, outRevId);
    for (const att of op.attempts) {
      db.prepare("INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor,billed_minor,billing_final,billing_conflict) VALUES(?,?,?,?,?,'observed',?,0,0,1,0)")
        .run(att.id, runId, op.spec.operationId, att.ordinal, `${runId}:${op.spec.operationId}:${att.ordinal}`, att.state);
      if (att.receipt) recordAttemptOutput(db, NOW, att.id, att.receipt);
    }
  }
  return { byOp, ordered };
}

function makeQcReport(runId: string, durationMs: number, withBlackFrame = false): DeliveryQcReport {
  const defects: DeliveryQcReport["defects"] = withBlackFrame
    ? [{ code: "black_frame", severity: "blocking", confidence: "high", fixability: "free_patch", startMs: 1600, endMs: 2400, message: "第 2 镜黑闪", evidence: "black_frame:1600-2400" }]
    : [];
  return {
    version: 1,
    runId,
    checkedAt: NOW,
    durationMs,
    defects,
    actionableDefects: defects,
    blockedDefects: [],
    defectSignature: withBlackFrame ? "black_frame:1" : "",
    unverifiedChecks: [],
    verificationBoundary: {
      decodedLocally: true,
      framesSentToModel: false,
      inspectedFrameTimesMs: [],
      audioAuditedByModel: false,
      lipSyncCertified: false,
      canClaimFullyVerified: false,
      note: "仅本机解码核验",
    },
    suggestedInspectTimesMs: [],
    summary: withBlackFrame ? "检出黑闪" : "通过",
  };
}

function makeQcDetail(runId: string, width: number, height: number, durationMs: number, warnings: string[], withBlackFrame = false) {
  return JSON.stringify({
    kind: "finishing_qc", ok: true, checkedAt: NOW, width, height, fps: 24, durationMs,
    hasAudio: true, faststart: true, blackCount: withBlackFrame ? 1 : 0, silentRatio: 0,
    warningCodes: warnings.length ? ["w"] : [], blockingCodes: [], warnings,
    deliveryQc: makeQcReport(runId, durationMs, withBlackFrame),
  });
}

async function setupEnv(t: test.TestContext, tag: string) {
  const dir = await mkdtemp(path.join(tmpdir(), `frame-s25-n1-${tag}-`));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });
  const db = runtime.database;
  const conversationId = runtime.service.createConversation(OWNER, { commandId: `conv-${tag}`, title: tag }).conversation.id;
  const { workId } = seedConfirmedWork(db, NOW, { ownerId: OWNER, conversationId });
  const req = db.prepare("SELECT id AS requestId, message_id AS messageId FROM requests WHERE conversation_id=?").get(conversationId) as { requestId: string; messageId: string };
  return { runtime, db, scope: { ownerId: OWNER, conversationId, workId }, req };
}

test("阶段1反例1：finalOutput 精准定位匹配操作、成功 attempt、revision 与收据，去掉首/末位置猜测", async t => {
  const { runtime, db, scope, req } = await setupEnv(t, "final");
  const delegationText = "请自动精剪成完整成片并交付。";
  db.prepare("UPDATE messages SET text=?, instruction_facts_json=? WHERE id=?").run(
    delegationText,
    canonicalJson(buildInstructionFacts(delegationText)),
    req.messageId,
  );
  db.prepare("UPDATE requests SET model_binding_json=? WHERE id=?").run(canonicalJson({ providerId: "faux", modelId: "faux-1" }), req.requestId);

  const clip1 = seedMedia(runtime, scope, "art-v1", "video/mp4", 5000, "v1");
  const clip2 = seedMedia(runtime, scope, "art-v2", "video/mp4", 5000, "v2");
  const [bPrep, bStale, bFinal, bTail] = ["prep", "stale", "final", "tail"].map(k =>
    runtime.production!.blobs.persist(OWNER, scope.conversationId, Buffer.from(`mp4-${k}`), "video/mp4", k === "tail" ? 1000 : 3000),
  );

  const opPrep = makeLocalRenderOp("op-prep", "prep_video", [clip1.ref, clip2.ref], {
    ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["intro", "closing"],
    segments: [{ kind: "video", inputSlot: 0, startMs: 2000, durationMs: 1500, originalGain: 1 }, { kind: "video", inputSlot: 1, startMs: 1000, durationMs: 1500, originalGain: 1 }],
  });
  const opFinal = makeLocalRenderOp("op-final", "final_video", [{ kind: "operation_output", producerOperationId: "op-prep", outputSlot: "prep_video" }], {
    ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["wrapped"],
    segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }],
  }, "i-final");
  const opTail = makeLocalRenderOp("op-tail", "aux_preview", [clip1.ref], {
    format: "mp4", width: 320, height: 180, fps: 24, assembly: "mixed_concat", segmentIds: ["aux"],
    segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 1000, originalGain: 1 }],
  });
  const spec: LocalCreationSpec = {
    type: "local_creation", workId: scope.workId, title: "三步多操作测试", scope: "定位", purpose: "draft",
    inputSources: [clip1.ref, clip2.ref], reviewInputs: [], operations: [opPrep, opFinal, opTail],
    finalOutput: { operationId: "op-final", outputSlot: "final_video" },
    requestSource: { requestId: req.requestId, messageId: req.messageId },
  };

  const { byOp, ordered } = seedManualRun(runtime, scope, req.requestId, "run-multi-1", spec, [
    { spec: opPrep, outputBlob: { id: bPrep!.id, digest: bPrep!.digest, mimeType: "video/mp4", durationMs: 3000 }, outputArtifactId: "art-out-prep",
      attempts: [{ id: "att-prep-1", ordinal: 1, state: "succeeded", receipt: { blobId: bPrep!.id, digest: bPrep!.digest, exitKind: "completed", detail: makeQcDetail("run-multi-1", 640, 360, 3000, []) } }] },
    { spec: opFinal, outputBlob: { id: bFinal!.id, digest: bFinal!.digest, mimeType: "video/mp4", durationMs: 3000 }, outputArtifactId: "art-out-final", itemId: "i-final",
      attempts: [
        { id: "att-final-1", ordinal: 1, state: "succeeded", receipt: { blobId: bFinal!.id, digest: bFinal!.digest, exitKind: "completed", detail: makeQcDetail("run-multi-1", 640, 360, 3000, ["真收据警告"], true) } },
        { id: "att-final-2-stale", ordinal: 2, state: "failed", receipt: { blobId: bStale!.id, digest: bStale!.digest, exitKind: "failed", detail: makeQcDetail("run-multi-1", 1920, 1080, 9999, ["过期假警告"]) } },
      ] },
    { spec: opTail, outputBlob: { id: bTail!.id, digest: bTail!.digest, mimeType: "video/mp4", durationMs: 1000 }, outputArtifactId: "art-out-tail",
      attempts: [{ id: "att-tail-1", ordinal: 1, state: "succeeded", receipt: { blobId: bTail!.id, digest: bTail!.digest, exitKind: "completed", detail: makeQcDetail("run-multi-1", 320, 180, 1000, []) } }] },
  ]);

  const revPrep = byOp.get("op-prep")!;
  const revFinal = byOp.get("op-final")!;
  assert.equal(ordered[0]!.revisionId, revPrep.revisionId, "outputRevisions[0] 不是 finalOutput");

  const located = resolveRunFinalOutput(db, runRow(db, "run-multi-1"));
  assert.equal(located.opRow?.id, "op-final", "必须精准定位 finalOutput(op-final)");
  assert.equal(located.attempt?.id, "att-final-1", "必须匹配真实成功 attempt，不误选失败 attempt");
  assert.equal(located.receiptVerified, true);
  assert.equal(located.outputRevision?.artifactId, revFinal.artifactId);
  assert.equal(located.outputRevision?.revisionId, revFinal.revisionId);

  const detail = readRunContinuityDetail(db, runtime.production!.blobs, OWNER, "run-multi-1");
  const finalOut = detail.operationOutputs.find(o => o.operationId === "op-final")!;
  assert.equal(finalOut.width, 640);
  assert.equal(finalOut.height, 360);
  assert.deepEqual(finalOut.qcWarnings, ["真收据警告"]);
});

test("阶段1反例2：A有intro和closing、B用operation_output(A)全长同速包装，追溯真源窗+锁1改closing/镜2/1700-2700ms，且runSegments保留只读非递归显示", async t => {
  const { runtime, db, scope, req } = await setupEnv(t, "wrap");
  const clip1 = seedMedia(runtime, scope, "art-clip-1", "video/mp4", 6000, "v1");
  const clip2 = seedMedia(runtime, scope, "art-clip-2", "video/mp4", 6000, "v2");
  const voice = seedMedia(runtime, scope, "art-voice", "audio/wav", 3000, "nar");
  const bgm = seedMedia(runtime, scope, "art-bgm", "audio/wav", 5000, "bgm");
  const patchImg = seedMedia(runtime, scope, "art-logo", "image/png", null, "png");
  const work = requireWork(db, OWNER, scope.conversationId, scope.workId);
  const sub = registerSubtitle(db, NOW, { ownerId: OWNER, conversationId: scope.conversationId }, work, { artifactId: voice.artifactId, revisionId: voice.revisionId }, {
    format: "subtitles", source: { artifactId: voice.artifactId, revisionId: voice.revisionId }, alignment: "local_asr", stylePreset: "clean_bottom",
    cues: [{ id: "c1", startMs: 0, endMs: 1500, text: "第一句开场" }, { id: "c2", startMs: 1500, endMs: 3000, text: "第二句收尾" }],
  }, null);
  const plan = seedPlan(runtime, scope, "art-plan", ["wrapped"]);
  const blobA = runtime.production!.blobs.persist(OWNER, scope.conversationId, Buffer.from("mp4-A"), "video/mp4", 3000);
  const blobB = runtime.production!.blobs.persist(OWNER, scope.conversationId, Buffer.from("mp4-B"), "video/mp4", 3000);

  const opA = makeLocalRenderOp("cut-base", "cut_video", [clip1.ref, clip2.ref, voice.ref], {
    ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["intro", "closing"],
    segments: [
      { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 1500, originalGain: 0.7 },
      { kind: "video", inputSlot: 1, startMs: 1000, durationMs: 1500, originalGain: 0.9 },
    ],
    narration: { inputSlot: 2, timelineStartMs: 0, gain: 1 },
    subtitles: { track: sub.artifact, mode: "soft" },
  }, "i-base");
  const opB = makeLocalRenderOp("final-wrap", "final_video", [{ kind: "operation_output", producerOperationId: "cut-base", outputSlot: "cut_video" }, bgm.ref, patchImg.ref], {
    ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["wrapped"],
    segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }],
    music: { inputSlot: 1, sourceStartMs: 0, sourceDurationMs: 3000, timelineStartMs: 0, playDurationMs: 3000, gain: 0.25, repeat: false, fadeInMs: 0, fadeOutMs: 0, duckUnderNarration: false },
    audioMix: { duckDepthDb: 8 },
    audioProtection: "reencode",
    dataCards: [{ id: "card-1", startMs: 200, endMs: 1200, label: "指标", value: "99", unit: "%" }],
    visualPatches: [
      { id: "vp-logo", kind: "image_patch", inputSlot: 2, startMs: 0, endMs: 3000, keyframes: [{ timeMs: 0, x: 0.8, y: 0.05, width: 0.15, height: 0.15 }] },
      { id: "vp-tag", kind: "text_patch", text: "水印", startMs: 1000, endMs: 2800, keyframes: [{ timeMs: 1000, x: 0.1, y: 0.8, width: 0.3, height: 0.1 }] },
    ],
  }, "i-final");
  const spec: LocalCreationSpec = {
    type: "local_creation", workId: scope.workId, title: "包装成片", scope: "全长同速包装", purpose: "draft",
    inputSources: [clip1.ref, clip2.ref, voice.ref, bgm.ref, patchImg.ref],
    reviewInputs: [{ groupId: "g-plan", itemId: "i-plan", confirmationId: "cnf-plan-1", source: { kind: "artifact_revision", artifactId: plan.artifactId, revisionId: plan.revisionId, digest: plan.digest } }],
    operations: [opA, opB],
    finalOutput: { operationId: "final-wrap", outputSlot: "final_video" },
    requestSource: { requestId: req.requestId, messageId: req.messageId },
  };
  const { byOp } = seedManualRun(runtime, scope, req.requestId, "run-wrap-1", spec, [
    { spec: opA, outputBlob: { id: blobA.id, digest: blobA.digest, mimeType: "video/mp4", durationMs: 3000 }, outputArtifactId: "art-out-a", itemId: "i-base", attempts: [{ id: "att-a-1", ordinal: 1, state: "succeeded", receipt: { blobId: blobA.id, digest: blobA.digest, exitKind: "completed" } }] },
    { spec: opB, outputBlob: { id: blobB.id, digest: blobB.digest, mimeType: "video/mp4", durationMs: 3000 }, outputArtifactId: "art-out-b", itemId: "i-final", attempts: [{ id: "att-b-1", ordinal: 1, state: "succeeded", receipt: { blobId: blobB.id, digest: blobB.digest, exitKind: "completed" } }] },
  ]);
  const revB = byOp.get("final-wrap")!;

  const timeline = extractTimelineForRunRevision(db, "run-wrap-1", revB.revisionId, { ownerId: OWNER, conversationId: scope.conversationId });
  assert.equal(timeline.segments.length, 2, "必须沿全长同速包装追溯到 A 的 2 个源镜");
  assert.deepEqual(timeline.segments.map(s => [s.segmentId, s.timelineStartMs, s.timelineEndMs, s.sourceStartMs, s.sourceEndMs]), [
    ["intro", 0, 1500, 2000, 3500],
    ["closing", 1500, 3000, 1000, 2500],
  ]);
  assert.ok(timeline.subtitles && timeline.narration && timeline.music && timeline.dataCards?.length === 1);

  const lock1: DeliveryQcLockConstraints = {
    lockedShotIndices: [1], lockedRangesMs: [], lockedSegmentIds: ["intro"],
    lockedSourceCuts: [{ shotIndex: 1, sourceStartMs: 2000, sourceEndMs: 3500, reason: "锁第 1 镜真实源窗" }],
  };
  const dummySrc = { artifactId: clip2.artifactId, revisionId: clip2.revisionId };
  assert.equal(validateEditMutationLocks({ editInput: { pictureReplacements: [{ segmentId: "intro", source: dummySrc }] }, constraints: lock1, timelineSegments: timeline.segments, requireBaseLockedSourceCutsMatch: true }).ok, false, "锁 1 拦 intro");
  assert.equal(validateEditMutationLocks({ editInput: { pictureReplacements: [{ segmentId: "closing", source: dummySrc }] }, constraints: lock1, timelineSegments: timeline.segments, requireBaseLockedSourceCutsMatch: true }).ok, true, "锁 1 放行 closing");
  assert.equal(validateEditMutationLocks({ editInput: { pictureReplacements: [{ shotIndex: 2, source: dummySrc }] }, constraints: lock1, timelineSegments: timeline.segments, requireBaseLockedSourceCutsMatch: true }).ok, true, "锁 1 放行镜 2");
  assert.equal(validateEditMutationLocks({ editInput: { pictureReplacements: [{ startMs: 1700, endMs: 2700, source: dummySrc }] }, constraints: lock1, timelineSegments: timeline.segments, requireBaseLockedSourceCutsMatch: true }).ok, true, "锁 1 放行 1700-2700ms");

  const frozen = frozenEdit(db, runtime.production!.blobs, OWNER, "run-wrap-1", revB.revisionId);
  assert.ok(frozen, "全长同速包装须展开为可编辑时间线");
  assert.equal(frozen.view.base.revisionId, revB.revisionId);
  assert.deepEqual(frozen.view.segments.map(s => [s.id, s.startMs, s.durationMs]), [["intro", 2000, 1500], ["closing", 1000, 1500]]);
  assert.equal(frozen.narration?.gain, 1);
  assert.equal(frozen.music?.gain, 0.25);
  assert.ok(frozen.parameters.subtitles && frozen.dataCards?.length === 1 && frozen.visualPatches?.length === 2);
  assert.equal(frozen.audioMix?.duckDepthDb, 8);
  assert.equal(frozen.audioProtection, "reencode");

  const continuity = readRunContinuityDetail(db, runtime.production!.blobs, OWNER, "run-wrap-1");
  assert.equal(continuity.editableTimeline.available, true);
  if (continuity.editableTimeline.available) {
    assert.deepEqual(continuity.editableTimeline.shots.map(s => [s.segmentId, s.sourceStartMs, s.source.artifactId]), [
      ["intro", 2000, clip1.artifactId],
      ["closing", 1000, clip2.artifactId],
    ]);
    assert.equal(continuity.editableTimeline.narration?.source.artifactId, voice.artifactId);
    assert.equal(continuity.editableTimeline.music?.source.artifactId, bgm.artifactId);
    assert.equal(continuity.editableTimeline.visualPatches?.[0]?.source?.artifactId, patchImg.artifactId);
  }

  const readonlySegments = runSegments(db, runRow(db, "run-wrap-1"));
  assert.equal(readonlySegments.length, 1, "runSegments 必须保留只读非递归显示");
  assert.equal(readonlySegments[0]!.segmentId, "wrapped");
  assert.equal(readonlySegments[0]!.media?.blobId, blobA.id);
});

test("阶段1反例3：timed_narrated_concat 自定义 segmentIds 与旧版无 segmentIds 默认 ID 兼容", async t => {
  const { runtime, db, scope } = await setupEnv(t, "timed");
  const clip1 = seedMedia(runtime, scope, "art-t1", "video/mp4", 5000);
  const clip2 = seedMedia(runtime, scope, "art-t2", "video/mp4", 5000);
  const voice = seedMedia(runtime, scope, "art-tv", "audio/wav", 3000);

  const opCustom = makeLocalRenderOp("timed-custom", "video", [clip1.ref, clip2.ref, voice.ref], {
    ...VIDEO_CANVAS, assembly: "timed_narrated_concat", segmentIds: ["intro", "closing"], narrationInputSlot: 2,
    segments: [{ kind: "video", inputSlot: 0, startMs: 1200, durationMs: 1500 }, { kind: "video", inputSlot: 1, startMs: 800, durationMs: 1500 }],
  });
  const customTl = extractTimelineSegmentsFromRenderOp(db, opCustom);
  assert.deepEqual(customTl.segments.map(s => s.segmentId), ["intro", "closing"], "timed_narrated_concat 必须保留自定义 segmentIds");
  assert.deepEqual(customTl.segments.map(s => [s.sourceStartMs, s.sourceEndMs]), [[1200, 2700], [800, 2300]]);

  const opLegacy = makeLocalRenderOp("timed-legacy", "video", [clip1.ref, clip2.ref, voice.ref], {
    ...VIDEO_CANVAS, assembly: "timed_narrated_concat", narrationInputSlot: 2,
    segments: [{ kind: "video", inputSlot: 0, startMs: 500, durationMs: 1500 }, { kind: "video", inputSlot: 1, startMs: 200, durationMs: 1500 }],
  });
  const legacyTl = extractTimelineSegmentsFromRenderOp(db, opLegacy);
  assert.deepEqual(legacyTl.segments.map(s => s.segmentId), ["cut-1", "cut-2"], "旧版无 segmentIds 默认主 ID 对齐为 cut-1/cut-2");

  const dummySrc = { artifactId: clip2.artifactId, revisionId: clip2.revisionId };
  const legacyLock: DeliveryQcLockConstraints = { lockedShotIndices: [], lockedRangesMs: [], lockedSegmentIds: ["seg-1"] };
  assert.equal(validateEditMutationLocks({ editInput: { pictureReplacements: [{ segmentId: "cut-1", source: dummySrc }] }, constraints: legacyLock, timelineSegments: legacyTl.segments }).ok, false, "历史锁 seg-1 拦 cut-1");
  assert.equal(validateEditMutationLocks({ editInput: { pictureReplacements: [{ segmentId: "cut-2", source: dummySrc }] }, constraints: legacyLock, timelineSegments: legacyTl.segments }).ok, true, "历史锁 seg-1 放行 cut-2");
  assert.equal(validateEditMutationLocks({ editInput: { pictureReplacements: [{ segmentId: "seg-2", source: dummySrc }] }, constraints: legacyLock, timelineSegments: legacyTl.segments }).ok, true, "历史锁 seg-1 放行历史默认 seg-2");
});

test("阶段1反例4：非等长、偏移、变速、多段混装、异源盖画、双轨冲突、缺来源与无效 segmentIds 歧义一律拒绝", async t => {
  const { runtime, db, scope, req } = await setupEnv(t, "ambig");
  const clip1 = seedMedia(runtime, scope, "art-a1", "video/mp4", 5000);
  const clip2 = seedMedia(runtime, scope, "art-a2", "video/mp4", 5000);
  const bgm1 = seedMedia(runtime, scope, "art-m1", "audio/wav", 5000);
  const bgm2 = seedMedia(runtime, scope, "art-m2", "audio/wav", 5000);
  const wrapRef = { kind: "operation_output" as const, producerOperationId: "cut-base", outputSlot: "cut_video" };
  const musicCfg = (inputSlot: number) => ({ inputSlot, sourceStartMs: 0, sourceDurationMs: 3000, timelineStartMs: 0, playDurationMs: 3000, gain: 0.2, repeat: false, fadeInMs: 0, fadeOutMs: 0, duckUnderNarration: false });
  const baseA = (withMusic = false): LocalRenderOperation => makeLocalRenderOp(
    "cut-base", "cut_video", withMusic ? [clip1.ref, clip2.ref, bgm1.ref] : [clip1.ref, clip2.ref],
    {
      ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["intro", "closing"],
      segments: [{ kind: "video", inputSlot: 0, startMs: 2000, durationMs: 1500, originalGain: 1 }, { kind: "video", inputSlot: 1, startMs: 1000, durationMs: 1500, originalGain: 1 }],
      ...(withMusic ? { music: musicCfg(2) } : {}),
    },
  );
  const wrapB = (inputs: LocalRenderOperation["inputs"], parameters: RenderParameters): LocalRenderOperation =>
    makeLocalRenderOp("final-wrap", "final_video", inputs, parameters);

  const cases: Array<{ name: string; opA: LocalRenderOperation | null; opB: LocalRenderOperation }> = [
    { name: "裁短非等长", opA: baseA(), opB: wrapB([wrapRef], { ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["wrapped"], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2500, originalGain: 1 }] }) },
    { name: "偏移包装", opA: baseA(), opB: wrapB([wrapRef], { ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["wrapped"], segments: [{ kind: "video", inputSlot: 0, startMs: 200, durationMs: 3000, originalGain: 1 }] }) },
    { name: "变速包装", opA: baseA(), opB: wrapB([wrapRef], { ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["wrapped"], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1, timeAnchors: [{ sourceMs: 0, targetMs: 0 }, { sourceMs: 1200, targetMs: 1800 }, { sourceMs: 3000, targetMs: 3000 }] }] }) },
    { name: "多段混装", opA: baseA(), opB: wrapB([wrapRef, clip2.ref], { ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["w1", "w2"], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }, { kind: "video", inputSlot: 1, startMs: 0, durationMs: 1000, originalGain: 1 }] }) },
    { name: "异源pictureSource盖画", opA: baseA(), opB: wrapB([wrapRef, clip2.ref], { ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["wrapped"], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1, pictureSource: { inputSlot: 1, startMs: 0 } }] }) },
    { name: "双配乐冲突", opA: baseA(true), opB: wrapB([wrapRef, bgm2.ref], { ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["wrapped"], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }], music: musicCfg(1) }) },
    { name: "缺来源上游", opA: null, opB: wrapB([{ kind: "operation_output", producerOperationId: "missing-op", outputSlot: "cut_video" }], { ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["wrapped"], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }] }) },
    { name: "重复segmentIds", opA: null, opB: wrapB([clip1.ref, clip2.ref], { ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["dup", "dup"], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 1500, originalGain: 1 }, { kind: "video", inputSlot: 1, startMs: 0, durationMs: 1500, originalGain: 1 }] }) },
  ];

  for (const [idx, c] of cases.entries()) {
    const runId = `run-ambig-${idx}`;
    const blobA = runtime.production!.blobs.persist(OWNER, scope.conversationId, Buffer.from(`a-${idx}`), "video/mp4", 3000);
    const blobB = runtime.production!.blobs.persist(OWNER, scope.conversationId, Buffer.from(`b-${idx}`), "video/mp4", 3000);
    const operations: [LocalRenderOperation, ...LocalRenderOperation[]] = c.opA ? [c.opA, c.opB] : [c.opB];
    const spec: LocalCreationSpec = {
      type: "local_creation", workId: scope.workId, title: c.name, scope: c.name, purpose: "draft",
      inputSources: [clip1.ref, clip2.ref], reviewInputs: [], operations,
      finalOutput: { operationId: "final-wrap", outputSlot: "final_video" },
      requestSource: { requestId: req.requestId, messageId: req.messageId },
    };
    const { byOp } = seedManualRun(runtime, scope, req.requestId, runId, spec, [
      ...(c.opA ? [{ spec: c.opA, outputBlob: { id: blobA.id, digest: blobA.digest, mimeType: "video/mp4" as const, durationMs: 3000 }, outputArtifactId: `art-aa-${idx}`, attempts: [{ id: `att-aa-${idx}`, ordinal: 1, state: "succeeded" as const, receipt: { blobId: blobA.id, digest: blobA.digest, exitKind: "completed" as const } }] }] : []),
      { spec: c.opB, outputBlob: { id: blobB.id, digest: blobB.digest, mimeType: "video/mp4", durationMs: 3000 }, outputArtifactId: `art-ab-${idx}`, attempts: [{ id: `att-ab-${idx}`, ordinal: 1, state: "succeeded", receipt: { blobId: blobB.id, digest: blobB.digest, exitKind: "completed" } }] },
    ]);
    const revB = byOp.get("final-wrap")!;
    assert.equal(frozenEdit(db, runtime.production!.blobs, OWNER, runId, revB.revisionId), null, `歧义【${c.name}】frozenEdit 须返回 null`);
    const tl = extractTimelineForRunRevision(db, runId, revB.revisionId, { ownerId: OWNER, conversationId: scope.conversationId });
    assert.equal(tl.segments.length, 0, `歧义【${c.name}】extractTimelineForRunRevision 须返回空`);
    assert.equal(
      validateEditMutationLocks({
        editInput: { pictureReplacements: [{ startMs: 1700, endMs: 2700, source: { artifactId: clip2.artifactId, revisionId: clip2.revisionId } }] },
        constraints: { lockedShotIndices: [1], lockedRangesMs: [], lockedSegmentIds: [] },
        timelineSegments: tl.segments,
      }).ok,
      false,
      `歧义【${c.name}】有锁点时须 fail-closed`,
    );
  }
});

test("阶段1反例5：多条成功 attempt 缺唯一证据不猜末条；单条缺 blob 佐证不授 verified、不触发自动局改", async t => {
  const { runtime, db, scope, req } = await setupEnv(t, "noevidence");
  const delegationText = "请自动精剪成完整成片并交付。";
  db.prepare("UPDATE messages SET text=?, instruction_facts_json=? WHERE id=?").run(delegationText, canonicalJson(buildInstructionFacts(delegationText)), req.messageId);
  db.prepare("UPDATE requests SET model_binding_json=? WHERE id=?").run(canonicalJson({ providerId: "faux", modelId: "faux-1" }), req.requestId);
  const clip1 = seedMedia(runtime, scope, "art-ne-1", "video/mp4", 4000, "ne1");
  const blobOut = runtime.production!.blobs.persist(OWNER, scope.conversationId, Buffer.from("mp4-ne-out"), "video/mp4", 2000);
  const op = makeLocalRenderOp("op-main", "final_video", [clip1.ref], {
    ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["s1"],
    segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 }],
  });
  const makeSpec = (title: string): LocalCreationSpec => ({
    type: "local_creation", workId: scope.workId, title, scope: title, purpose: "draft",
    inputSources: [clip1.ref], reviewInputs: [], operations: [op],
    finalOutput: { operationId: "op-main", outputSlot: "final_video" },
    requestSource: { requestId: req.requestId, messageId: req.messageId },
  });

  // 5a) 多条成功 attempt 均无 blob_id 证据 -> 不猜最后一条，resolveRunFinalOutput.attempt 必须为 null
  seedManualRun(runtime, scope, req.requestId, "run-multi-att-ambig", makeSpec("多成功无证据"), [
    {
      spec: op, outputBlob: { id: blobOut.id, digest: blobOut.digest, mimeType: "video/mp4", durationMs: 2000 }, outputArtifactId: "art-ne-out-1",
      attempts: [
        { id: "att-ne-1", ordinal: 1, state: "succeeded", receipt: { exitKind: "completed", detail: makeQcDetail("run-multi-att-ambig", 640, 360, 2000, []) } },
        { id: "att-ne-2", ordinal: 2, state: "succeeded", receipt: { exitKind: "completed", detail: makeQcDetail("run-multi-att-ambig", 640, 360, 2000, [], true) } },
      ],
    },
  ]);
  const resMulti = resolveRunFinalOutput(db, runRow(db, "run-multi-att-ambig"));
  assert.equal(resMulti.attempt, null, "多条成功 attempt 缺少 blob_id 唯一证据时绝不可猜最后一条");
  assert.equal(resMulti.receiptVerified, false);

  // 5b) 唯一成功 attempt 但收据缺少 blob_id 佐证 -> 允许只读识别但不授 verified、不触发自动局改
  seedManualRun(runtime, scope, req.requestId, "run-single-unverified", makeSpec("单条缺blob佐证"), [
    {
      spec: op, outputBlob: { id: blobOut.id, digest: blobOut.digest, mimeType: "video/mp4", durationMs: 2000 }, outputArtifactId: "art-ne-out-2",
      attempts: [
        { id: "att-ne-single", ordinal: 1, state: "succeeded", receipt: { exitKind: "completed", detail: makeQcDetail("run-single-unverified", 640, 360, 2000, [], true) } },
      ],
    },
  ]);
  const resSingle = resolveRunFinalOutput(db, runRow(db, "run-single-unverified"));
  assert.equal(resSingle.attempt?.id, "att-ne-single");
  assert.equal(resSingle.receiptVerified, false);

  // 5c) 多条成功 attempt 即使 blob/digest/detail 全部相同也拒核准（防止后续写入 localQcContinuation 失联）
  const dupDetail = makeQcDetail("run-dup-exact", 640, 360, 2000, []);
  const dupMatch = findMatchingSucceededAttempt({
    runId: "run-dup-exact",
    operationId: "op-main",
    operationState: "succeeded",
    outputBlobId: blobOut.id,
    outputBlobDigest: blobOut.digest,
    attempts: [
      { id: "a1", run_id: "run-dup-exact", operation_id: "op-main", ordinal: 1, state: "succeeded" },
      { id: "a2", run_id: "run-dup-exact", operation_id: "op-main", ordinal: 2, state: "succeeded" },
    ],
    readAttemptOutput: id => ({ attempt_id: id, blob_id: blobOut.id, digest: blobOut.digest, exit_kind: "completed", detail: dupDetail }),
  });
  assert.equal(dupMatch.attempt, null, "多条精确匹配成功 attempt 即使 detail 相同也不可取 [0] 核准");
  assert.equal(dupMatch.receiptVerified, false);

  // 5d) 缺实际输出 digest 时绝不授 verified，仅唯一无冲突兼容只读
  const missingDigestMatch = findMatchingSucceededAttempt({
    runId: "run-nodigest",
    operationId: "op-main",
    operationState: "succeeded",
    outputBlobId: blobOut.id,
    outputBlobDigest: null,
    attempts: [{ id: "a1", run_id: "run-nodigest", operation_id: "op-main", ordinal: 1, state: "succeeded" }],
    readAttemptOutput: id => ({ attempt_id: id, blob_id: blobOut.id, digest: blobOut.digest, exit_kind: "completed", detail: dupDetail }),
  });
  assert.equal(missingDigestMatch.attempt?.id, "a1", "唯一非冲突旧单可只读识别");
  assert.equal(missingDigestMatch.receiptVerified, false, "缺实际输出 digest 绝不可授 verified");
  assert.equal(resolveCanonicalRenderOperation({ targetOp: op }).kind, "resolved");
});

async function sampleCenterRgb(file: string, seconds: number): Promise<[number, number, number]> {
  const { stdout } = await runExec(
    "ffmpeg",
    ["-v", "error", "-ss", seconds.toFixed(3), "-i", file, "-frames:v", "1", "-vf", "crop=iw/2:ih/2:iw/4:ih/4,scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
    { encoding: "buffer" },
  );
  assert.equal(stdout.length, 3);
  return [stdout[0]!, stdout[1]!, stdout[2]!];
}

async function hasSubtitleStream(file: string): Promise<boolean> {
  const { stdout } = await runExec("ffprobe", ["-v", "error", "-select_streams", "s", "-show_entries", "stream=codec_type", "-of", "csv=p=0", file]);
  return stdout.trim().includes("subtitle");
}

async function countSubtitleStreams(file: string): Promise<number> {
  const { stdout } = await runExec("ffprobe", ["-v", "error", "-select_streams", "s", "-show_entries", "stream=index", "-of", "csv=p=0", file]);
  return stdout.trim() ? stdout.trim().split("\n").length : 0;
}

/** 抽取软字幕流正文（验证软字幕流非空且保留真实文案）。 */
async function extractSoftSubtitleText(file: string): Promise<string> {
  const { stdout } = await runExec("ffmpeg", ["-v", "error", "-i", file, "-map", "0:s:0", "-f", "srt", "-"]);
  return stdout;
}

/** 测量指定时间段内单声道 PCM 的 RMS 电平与若干目标频点（Hz）单边正弦峰幅（2|X|/N），用于未改片段真实音轨前后对照。 */
async function measureAudioSignature(
  file: string,
  startSec: number,
  durationSec: number,
  freqs: readonly number[],
): Promise<{ rms: number; mags: Record<number, number> }> {
  const sampleRate = 48000;
  const { stdout } = await runExec(
    "ffmpeg",
    ["-v", "error", "-ss", startSec.toFixed(3), "-t", durationSec.toFixed(3), "-i", file, "-map", "0:a:0", "-ac", "1", "-ar", String(sampleRate), "-f", "s16le", "-"],
    { encoding: "buffer" },
  );
  const n = Math.floor(stdout.length / 2);
  assert.ok(n > 1000, "音频样本不足");
  let sumSq = 0;
  const samples = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const s = stdout.readInt16LE(i * 2) / 32768;
    samples[i] = s;
    sumSq += s * s;
  }
  const mags: Record<number, number> = {};
  for (const targetHz of freqs) {
    const w = (2 * Math.PI * targetHz) / sampleRate;
    const coeff = 2 * Math.cos(w);
    let sPrev = 0;
    let sPrev2 = 0;
    for (let i = 0; i < n; i++) {
      const s = samples[i]! + coeff * sPrev - sPrev2;
      sPrev2 = sPrev;
      sPrev = s;
    }
    const power = sPrev2 * sPrev2 + sPrev * sPrev - coeff * sPrev * sPrev2;
    // 实正弦 A·sin(2πft) 的单边 DFT 幅值 |X|/N = A/2，乘 2 校准为真实峰幅 A = 2|X|/N。
    mags[targetHz] = (2 * Math.sqrt(Math.max(0, power))) / n;
  }
  return { rms: Math.sqrt(sumSq / n), mags };
}

test("阶段4音频单位标定自检：2|X|/N 还原已知幅度正弦峰幅，静音为零且缺轨明确拒绝", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-s25-n1-tone-cal-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const freqs = [220, 300, 310, 400] as const;

  // 1) 已知峰幅 0.25 的 400Hz 纯正弦（理论峰幅 0.25，RMS = 0.25 / sqrt(2) ≈ 0.17678）
  const knownAmpFile = path.join(dir, "sine-025.wav");
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", "aevalsrc=0.25*sin(2*PI*400*t):s=48000:d=1.5",
    "-ac", "1", knownAmpFile,
  ]);
  const sigKnown = await measureAudioSignature(knownAmpFile, 0.2, 1.0, freqs);
  assert.ok(Math.abs(sigKnown.mags[400]! - 0.25) < 0.002, `2|X|/N 应还原 0.25 峰幅，实测 ${sigKnown.mags[400]}`);
  assert.ok(Math.abs(sigKnown.rms - 0.25 / Math.SQRT2) < 0.002, `RMS 应为 0.1768，实测 ${sigKnown.rms}`);
  assert.ok(sigKnown.mags[220]! < 0.001 && sigKnown.mags[300]! < 0.001 && sigKnown.mags[310]! < 0.001, "非目标频点旁瓣应接近 0");

  // 2) ffmpeg 默认 sine 源（峰幅 0.125 = -18 dBFS，RMS ≈ 0.08839）
  const defaultSineFile = path.join(dir, "sine-default.wav");
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", "sine=frequency=300:sample_rate=48000:duration=1.5",
    "-ac", "1", defaultSineFile,
  ]);
  const sigDefault = await measureAudioSignature(defaultSineFile, 0.2, 1.0, freqs);
  assert.ok(Math.abs(sigDefault.mags[300]! - 0.125) < 0.002, `默认 sine 峰幅应为 0.125，实测 ${sigDefault.mags[300]}`);
  assert.ok(Math.abs(sigDefault.rms - 0.125 / Math.SQRT2) < 0.002, `默认 sine RMS 应为 0.0884，实测 ${sigDefault.rms}`);

  // 3) 纯静音文件：RMS 与各频点峰幅均应为 0
  const silentFile = path.join(dir, "silence.wav");
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono",
    "-t", "1.5", silentFile,
  ]);
  const sigSilent = await measureAudioSignature(silentFile, 0.2, 1.0, freqs);
  assert.equal(sigSilent.rms, 0, "静音 RMS 必须为 0");
  for (const hz of freqs) {
    assert.equal(sigSilent.mags[hz], 0, `静音 ${hz}Hz 峰幅必须为 0`);
  }

  // 4) 无音轨视频（缺轨）：不得静默返回 0，必须明确抛错拒绝
  const noAudioVideo = path.join(dir, "no-audio.mp4");
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", "color=c=black:s=160x90:r=24:d=1.5",
    "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", noAudioVideo,
  ]);
  await assert.rejects(
    () => measureAudioSignature(noAudioVideo, 0.2, 1.0, freqs),
    "缺轨文件必须明确失败，不得静默通过",
  );
});

test("阶段2端到端实测：A有intro和closing+B全长同速包装，锁1后两次真实patch（closing与1700-2700ms）验证真实成片源窗、叠层、字幕配乐、锁点与历史", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-s25-n1-e2e-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });
  const { service, database: db } = runtime;
  const production = runtime.production!;
  const conversationId = service.createConversation(OWNER, { commandId: "conv-e2e", title: "两次局改实测" }).conversation.id;
  const { workId } = seedConfirmedWork(db, NOW, { ownerId: OWNER, conversationId });
  const req = db.prepare("SELECT id AS requestId, message_id AS messageId FROM requests WHERE conversation_id=?").get(conversationId) as { requestId: string; messageId: string };
  const scope = { ownerId: OWNER, conversationId };

  // 生成两段式色块视频：用不同时间窗颜色直接证实成片真正源入出点！
  // v1: 0-2s 蓝, 2-4s 纯红 (原声300Hz) -> 取 2000-3500ms 应为纯红
  // v2: 0-1s 灰, 1-3s 纯绿 (原声500Hz) -> 取 1000-2500ms 应为纯绿
  // v3(补丁1): 0-0.5s 黑, 0.5-2.5s 纯蓝 -> 取 500-2000ms 应为纯蓝
  // v4(补丁2): 0-0.4s 黑, 0.4-2.0s 纯黄 -> 取 400-1400ms 应为纯黄
  const makeTwoPartVideo = async (name: string, c1: string, d1: number, c2: string, d2: number, freq: number) => {
    const out = path.join(dir, name);
    await runExec("ffmpeg", [
      "-nostdin", "-y", "-v", "error",
      "-f", "lavfi", "-i", `color=c=${c1}:s=640x360:r=24:d=${d1}`,
      "-f", "lavfi", "-i", `color=c=${c2}:s=640x360:r=24:d=${d2}`,
      "-f", "lavfi", "-i", `sine=frequency=${freq}:sample_rate=48000:duration=${d1 + d2}`,
      "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
      "-map", "[v]", "-map", "2:a",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", out,
    ]);
    const facts = await probeVideoFile(out);
    const blob = await production.blobs.persistFromFileAsync(OWNER, conversationId, out, "video/mp4", facts.durationMs);
    const id = `art-${name.replace(/\W+/g, "-")}`;
    db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,work_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)")
      .run(id, conversationId, OWNER, workId, id, "video", nextSeq(db, "artifacts", conversationId), NOW, NOW);
    const rev = insertRevision(db, NOW, getArtifactRow(db, OWNER, id)!, null, {
      title: id, kind: "video", content: { format: "media", blobId: blob.id, mimeType: "video/mp4", durationMs: facts.durationMs },
    }, null, "user_upload");
    return { artifactId: id, revisionId: rev.id, blobId: blob.id, digest: rev.digest, ref: { kind: "artifact_revision" as const, artifactId: id, revisionId: rev.id, digest: rev.digest } };
  };
  const makeWav = async (name: string, freq: number, durSec: number) => {
    const out = path.join(dir, name);
    await runExec("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", `sine=frequency=${freq}:sample_rate=48000:duration=${durSec}`, "-ac", "1", out]);
    const blob = await production.blobs.persistFromFileAsync(OWNER, conversationId, out, "audio/wav", Math.round(durSec * 1000));
    const id = `art-${name.replace(/\W+/g, "-")}`;
    db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,work_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)")
      .run(id, conversationId, OWNER, workId, id, "audio", nextSeq(db, "artifacts", conversationId), NOW, NOW);
    const rev = insertRevision(db, NOW, getArtifactRow(db, OWNER, id)!, null, {
      title: id, kind: "audio", content: { format: "media", blobId: blob.id, mimeType: "audio/wav", durationMs: Math.round(durSec * 1000) },
    }, null, "user_upload");
    return { artifactId: id, revisionId: rev.id, blobId: blob.id, digest: rev.digest, ref: { kind: "artifact_revision" as const, artifactId: id, revisionId: rev.id, digest: rev.digest } };
  };
  const makePng = async (name: string) => {
    const out = path.join(dir, name);
    await runExec("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=white:s=64x64:d=0.1", "-frames:v", "1", out]);
    const blob = await production.blobs.persistFromFileAsync(OWNER, conversationId, out, "image/png", null);
    const id = `art-${name.replace(/\W+/g, "-")}`;
    db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,work_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)")
      .run(id, conversationId, OWNER, workId, id, "image", nextSeq(db, "artifacts", conversationId), NOW, NOW);
    const rev = insertRevision(db, NOW, getArtifactRow(db, OWNER, id)!, null, {
      title: id, kind: "image", content: { format: "media", blobId: blob.id, mimeType: "image/png", durationMs: null },
    }, null, "user_upload");
    return { artifactId: id, revisionId: rev.id, blobId: blob.id, digest: rev.digest, ref: { kind: "artifact_revision" as const, artifactId: id, revisionId: rev.id, digest: rev.digest } };
  };

  const v1 = await makeTwoPartVideo("v1.mp4", "0x0000cc", 2, "0xee1111", 2.5, 300);
  const v2 = await makeTwoPartVideo("v2.mp4", "0x666666", 1, "0x11dd11", 2.5, 500);
  const v3 = await makeTwoPartVideo("v3.mp4", "0x111111", 0.5, "0x1144ee", 2.5, 700);
  const v4 = await makeTwoPartVideo("v4.mp4", "0x111111", 0.4, "0xeeee11", 2.0, 900);
  const voice = await makeWav("voice.wav", 400, 3.0);
  const bgm = await makeWav("bgm.wav", 220, 4.0);
  const logo = await makePng("logo.png");

  const work = requireWork(db, OWNER, conversationId, workId);
  const subReceipt = registerSubtitle(db, NOW, scope, work, { artifactId: voice.artifactId, revisionId: voice.revisionId }, {
    format: "subtitles", source: { artifactId: voice.artifactId, revisionId: voice.revisionId }, alignment: "local_asr", stylePreset: "clean_bottom",
    cues: [{ id: "c1", startMs: 0, endMs: 1400, text: "开场第一镜" }, { id: "c2", startMs: 1500, endMs: 2900, text: "结尾第二镜" }],
  }, null);
  const subRev = service.readRevision(OWNER, subReceipt.artifact.artifactId, subReceipt.artifact.revisionId);
  const subBinding = subRev.creationBinding!;
  recordReviewConfirmation(db, NOW, scope, {
    workId, groupId: subBinding.groupId, action: "approve",
    items: [{ itemId: subBinding.itemId, source: { kind: "artifact_revision", artifactId: subRev.artifactId, revisionId: subRev.revisionId, digest: subRev.digest } }],
  }, { kind: "pi_tool", sourceId: "approve-e2e-sub" });

  const submit = async (intent: ToolRenderProject, parentRunId?: string) => {
    const probes = await probeRenderInputs(db, production.blobs, scope, intent);
    const receipt = production.admitLocalRender(OWNER, conversationId, req, intent, probes, parentRunId);
    for (let i = 0; i < 20 && service.getRun(OWNER, receipt.run.id).state !== "succeeded"; i++) {
      await runtime.worker!.pollOnce();
    }
    const done = service.getRun(OWNER, receipt.run.id);
    assert.equal(done.state, "succeeded", JSON.stringify(done.issue));
    const finalRes = resolveRunFinalOutput(db, runRow(db, done.id));
    assert.ok(finalRes.ok && finalRes.succeeded && finalRes.outputRevision && finalRes.receiptVerified, "必须按 finalOutput 精准拿到终产修订与实测收据");
    const rev = service.readRevision(OWNER, finalRes.outputRevision.artifactId, finalRes.outputRevision.revisionId);
    assert.equal(rev.content.format, "media");
    return {
      runId: done.id,
      artifactId: finalRes.outputRevision.artifactId,
      revisionId: finalRes.outputRevision.revisionId,
      revisionNumber: rev.revisionNumber,
      file: service.readBlob(OWNER, (rev.content as MediaContent).blobId).path,
    };
  };

  // 1) 基版 v1：A（intro 2000-3500 + closing 1000-2500 + 旁白 + 软字幕）+ B（operation_output(A) 全长同速包装 + 配乐 + 字卡 + 角标贴片）
  const baseIntent: ToolRenderProject = {
    workId, title: "包装两步实测", scope: "基版两步链式", purpose: "draft",
    inputSources: [v1.ref, v2.ref, voice.ref, bgm.ref, logo.ref],
    reviewInputs: [],
    operations: [
      {
        operationId: "cut-base", outputSlot: "cut_video", inputs: [v1.ref, v2.ref, voice.ref],
        parameters: {
          ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["intro", "closing"],
          segments: [
            { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 1500, originalGain: 0.35 },
            { kind: "video", inputSlot: 1, startMs: 1000, durationMs: 1500, originalGain: 0.35 },
          ],
          narration: { inputSlot: 2, timelineStartMs: 0, gain: 0.35 },
          subtitles: { track: subReceipt.artifact, mode: "soft" },
        },
        target: { group: { mode: "create", key: "g-e2e", title: "成片组", nextIntent: null }, item: { mode: "create", key: "i-base", label: "底稿", role: "video", required: false } },
      },
      {
        operationId: "final-wrap", outputSlot: "final_video",
        inputs: [{ kind: "operation_output", producerOperationId: "cut-base", outputSlot: "cut_video" }, bgm.ref, logo.ref],
        parameters: {
          ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["wrapped"],
          segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }],
          music: { inputSlot: 1, sourceStartMs: 0, sourceDurationMs: 3000, timelineStartMs: 0, playDurationMs: 3000, gain: 0.2, repeat: false, fadeInMs: 0, fadeOutMs: 0, duckUnderNarration: false },
          dataCards: [{ id: "card-1", startMs: 200, endMs: 1200, label: "速度", value: "10", unit: "km/h" }],
          visualPatches: [{ id: "vp-logo", kind: "image_patch", inputSlot: 2, startMs: 0, endMs: 3000, keyframes: [{ timeMs: 0, x: 0.85, y: 0.02, width: 0.12, height: 0.12 }] }],
        },
        target: { group: { mode: "create", key: "g-e2e", title: "成片组", nextIntent: null }, item: { mode: "create", key: "i-final", label: "终剪成片", role: "video", required: true } },
      },
    ],
  };
  const revV1 = await submit(baseIntent);
  // 真实成片像素证实：0.75s 纯红（证明源入出点 2000-3500ms 而非 0ms），2.25s 纯绿
  const rgbV1Shot1 = await sampleCenterRgb(revV1.file, 0.75);
  const rgbV1Shot2 = await sampleCenterRgb(revV1.file, 2.25);
  assert.ok(rgbV1Shot1[0] > 180 && rgbV1Shot1[1] < 60 && rgbV1Shot1[2] < 60, `v1 镜1应为纯红(源2000-3500ms)，实测 ${rgbV1Shot1}`);
  assert.ok(rgbV1Shot2[1] > 160 && rgbV1Shot2[0] < 60 && rgbV1Shot2[2] < 60, `v1 镜2应为纯绿(源1000-2500ms)，实测 ${rgbV1Shot2}`);
  assert.equal(await hasSubtitleStream(revV1.file), true, "v1 软字幕流须存在");
  assert.equal(await countSubtitleStreams(revV1.file), 1, "v1 仅保留单一软字幕流");
  const v1Srt = await extractSoftSubtitleText(revV1.file);
  assert.match(v1Srt, /开场第一镜/, "v1 软字幕正文须包含开场文案");
  assert.match(v1Srt, /结尾第二镜/, "v1 软字幕正文须包含结尾文案");
  const factsV1 = await probeVideoFile(revV1.file);
  assert.equal(factsV1.hasAudio, true, "v1 须保留真实音轨");
  assert.ok(Math.abs((factsV1.durationMs ?? 0) - 3000) <= 150, `v1 成片时长应约 3000ms，实测 ${factsV1.durationMs}`);

  // 锁 1（镜 1 / intro / 真实源窗 2000-3500ms）
  const lock1: DeliveryQcLockConstraints = {
    lockedShotIndices: [1], lockedRangesMs: [], lockedSegmentIds: ["intro"],
    lockedSourceCuts: [{ shotIndex: 1, sourceStartMs: 2000, sourceEndMs: 3500, reason: "锁第 1 镜真实源窗" }],
  };
  const tlV1 = extractTimelineForRunRevision(db, revV1.runId, revV1.revisionId, scope);
  assert.deepEqual(tlV1.segments.map(s => [s.segmentId, s.sourceStartMs, s.sourceEndMs]), [["intro", 2000, 3500], ["closing", 1000, 2500]]);

  // 2) 第 1 次局改（v1 -> v2）：锁 1 拦 intro，放行按 segmentId="closing" 换画保原声为 v3@500ms（纯蓝）
  assert.equal(validateEditMutationLocks({ editInput: { pictureReplacements: [{ segmentId: "intro", source: v3.ref }] }, constraints: lock1, timelineSegments: tlV1.segments, requireBaseLockedSourceCutsMatch: true }).ok, false);
  const patch1Input: Extract<ToolEditVideo, { action: "patch" }> = {
    action: "patch", runId: revV1.runId, baseRevisionId: revV1.revisionId,
    pictureReplacements: [{ segmentId: "closing", source: { artifactId: v3.artifactId, revisionId: v3.revisionId }, sourceStartMs: 500, preserveOriginalAudio: true }],
  };
  assert.equal(validateEditMutationLocks({ editInput: patch1Input as unknown as Record<string, unknown>, constraints: lock1, timelineSegments: tlV1.segments, requireBaseLockedSourceCutsMatch: true }).ok, true);
  const patch1Intent = patchEdit(db, production.blobs, scope, patch1Input);
  const revV2 = await submit(patch1Intent, revV1.runId);
  assert.equal(revV2.artifactId, revV1.artifactId, "v2 须沿用同一终剪事项并保留 v1 历史");
  assert.equal(revV2.revisionNumber, 2);

  // 校验 v2 时间线、叠层声画、字幕配乐、锁点与真实像素
  const tlV2 = extractTimelineForRunRevision(db, revV2.runId, revV2.revisionId, scope);
  assert.deepEqual(tlV2.segments.map(s => [s.segmentId, s.sourceStartMs, s.sourceEndMs]), [["intro", 2000, 3500], ["closing", 500, 2000]]);
  assert.ok(tlV2.subtitles && tlV2.narration && tlV2.music && tlV2.dataCards?.length === 1, "v2 须完整保留字幕、旁白、配乐与字卡");
  const contV2 = readRunContinuityDetail(db, production.blobs, OWNER, revV2.runId);
  assert.equal(contV2.editableTimeline.available, true);
  if (contV2.editableTimeline.available) {
    assert.equal(contV2.editableTimeline.visualPatches?.length, 1, "v2 须保留 image_patch 贴片");
    assert.equal(contV2.editableTimeline.shots[1]!.source.artifactId, v2.artifactId, "v2 镜2须保留原声源 v2");
    assert.equal(contV2.editableTimeline.shots[1]!.pictureSource?.source.artifactId, v3.artifactId, "v2 镜2画面须切到 v3");
  }
  const rgbV2Shot1 = await sampleCenterRgb(revV2.file, 0.75);
  const rgbV2Shot2 = await sampleCenterRgb(revV2.file, 2.25);
  assert.ok(rgbV2Shot1[0] > 180 && rgbV2Shot1[1] < 60 && rgbV2Shot1[2] < 60, `v2 镜1锁点须保持纯红，实测 ${rgbV2Shot1}`);
  assert.ok(rgbV2Shot2[2] > 160 && rgbV2Shot2[0] < 60, `v2 镜2应为纯蓝(v3@500ms)，实测 ${rgbV2Shot2}`);
  assert.equal(await hasSubtitleStream(revV2.file), true, "v2 软字幕流须保留");
  assert.equal(await countSubtitleStreams(revV2.file), 1, "v2 仅保留单一软字幕流");
  const v2Srt = await extractSoftSubtitleText(revV2.file);
  assert.match(v2Srt, /开场第一镜/, "v2 软字幕正文须保留开场文案");
  assert.match(v2Srt, /结尾第二镜/, "v2 软字幕正文须保留结尾文案");
  assert.equal((await probeVideoFile(revV2.file)).hasAudio, true, "v2 须保留真实音轨");

  // 3) 第 2 次局改（v2 -> v3）：锁 1 仍拦镜 1，放行按成片时间 1700–2700ms 局部换画保原声为 v4@400ms（纯黄）
  assert.equal(validateEditMutationLocks({ editInput: { pictureReplacements: [{ shotIndex: 1, source: v4.ref }] }, constraints: lock1, timelineSegments: tlV2.segments, requireBaseLockedSourceCutsMatch: true }).ok, false);
  const patch2Input: Extract<ToolEditVideo, { action: "patch" }> = {
    action: "patch", runId: revV2.runId, baseRevisionId: revV2.revisionId,
    pictureReplacements: [{ startMs: 1700, endMs: 2700, source: { artifactId: v4.artifactId, revisionId: v4.revisionId }, sourceStartMs: 400, preserveOriginalAudio: true }],
  };
  assert.equal(validateEditMutationLocks({ editInput: patch2Input as unknown as Record<string, unknown>, constraints: lock1, timelineSegments: tlV2.segments, requireBaseLockedSourceCutsMatch: true }).ok, true);
  const patch2Intent = patchEdit(db, production.blobs, scope, patch2Input);
  const revV3 = await submit(patch2Intent, revV2.runId);
  assert.equal(revV3.artifactId, revV1.artifactId);
  assert.equal(revV3.revisionNumber, 3);

  // 校验 v3 真实成片时间线、叠层、字幕配乐、锁点（仍锁第 1 镜 intro 2000-3500ms）与四处像素实测
  const tlV3 = extractTimelineForRunRevision(db, revV3.runId, revV3.revisionId, scope);
  assert.equal(tlV3.segments.length, 4, "v3 应为 intro + 镜2拆分3段");
  assert.deepEqual([tlV3.segments[0]!.segmentId, tlV3.segments[0]!.sourceStartMs, tlV3.segments[0]!.sourceEndMs], ["intro", 2000, 3500]);
  assert.equal(validateEditMutationLocks({ editInput: { pictureReplacements: [{ segmentId: "intro", source: v4.ref }] }, constraints: lock1, timelineSegments: tlV3.segments, requireBaseLockedSourceCutsMatch: true }).ok, false, "两次局改后锁 1 仍须生效");
  assert.ok(tlV3.subtitles && tlV3.narration && tlV3.music && tlV3.dataCards?.length === 1, "v3 须继续保留字幕、旁白、配乐与字卡");
  const contV3 = readRunContinuityDetail(db, production.blobs, OWNER, revV3.runId);
  assert.equal(contV3.editableTimeline.available, true);
  if (contV3.editableTimeline.available) {
    assert.equal(contV3.editableTimeline.visualPatches?.length, 1, "v3 须继续保留 image_patch 贴片");
    assert.equal(contV3.editableTimeline.shots[1]!.source.artifactId, v2.artifactId);
    assert.equal(contV3.editableTimeline.shots[2]!.source.artifactId, v2.artifactId);
    assert.equal(contV3.editableTimeline.shots[2]!.pictureSource?.source.artifactId, v4.artifactId);
    assert.equal(contV3.editableTimeline.shots[3]!.pictureSource?.source.artifactId, v3.artifactId);
  }
  const rgbV3S1 = await sampleCenterRgb(revV3.file, 0.75);   // intro: 纯红
  const rgbV3S2a = await sampleCenterRgb(revV3.file, 1.60);  // 1500-1700: 保留 patch1 纯蓝
  const rgbV3S2b = await sampleCenterRgb(revV3.file, 2.20);  // 1700-2700: patch2 纯黄
  const rgbV3S2c = await sampleCenterRgb(revV3.file, 2.85);  // 2700-3000: 保留 patch1 纯蓝
  assert.ok(rgbV3S1[0] > 180 && rgbV3S1[1] < 60 && rgbV3S1[2] < 60, `v3 0.75s 须纯红，实测 ${rgbV3S1}`);
  assert.ok(rgbV3S2a[2] > 160 && rgbV3S2a[0] < 60, `v3 1.60s 须保留第一次局改纯蓝，实测 ${rgbV3S2a}`);
  assert.ok(rgbV3S2b[0] > 170 && rgbV3S2b[1] > 170 && rgbV3S2b[2] < 60, `v3 2.20s 须为第二次局改纯黄，实测 ${rgbV3S2b}`);
  assert.ok(rgbV3S2c[2] > 160 && rgbV3S2c[0] < 60, `v3 2.85s 须保留第一次局改纯蓝，实测 ${rgbV3S2c}`);
  assert.equal(await hasSubtitleStream(revV3.file), true, "v3 软字幕流须保留");
  assert.equal(await countSubtitleStreams(revV3.file), 1, "v3 仅保留单一软字幕流，不重复叠加");
  const v3Srt = await extractSoftSubtitleText(revV3.file);
  assert.match(v3Srt, /开场第一镜/, "v3 软字幕正文须保留开场文案，不可空流");
  assert.match(v3Srt, /结尾第二镜/, "v3 软字幕正文须保留结尾文案，不可空流");
  assert.equal((await probeVideoFile(revV3.file)).hasAudio, true, "v3 须保留真实音轨");
  // 未改第 1 镜（0.2–1.2s）真实音轨 v1 / v2 / v3 自验与前后对照：原声(300Hz)、旁白(400Hz)、配乐(220Hz)与 RMS 电平保持一致
  const audioFreqs = [220, 300, 310, 400] as const;
  const sigV1 = await measureAudioSignature(revV1.file, 0.2, 1.0, audioFreqs);
  const sigV2 = await measureAudioSignature(revV2.file, 0.2, 1.0, audioFreqs);
  const sigV3 = await measureAudioSignature(revV3.file, 0.2, 1.0, audioFreqs);
  const assertShot1AudioPresent = (label: string, cur: typeof sigV1) => {
    assert.ok(cur.mags[400]! > cur.mags[310]! * 5 && cur.mags[400]! > 0.02, `${label} 须保留 400Hz 旁白`);
    assert.ok(cur.mags[220]! > cur.mags[310]! * 5 && cur.mags[220]! > 0.01, `${label} 须保留 220Hz 配乐`);
    assert.ok(cur.mags[300]! > cur.mags[310]! * 5 && cur.mags[300]! > 0.02, `${label} 须保留 300Hz 镜1原声`);
  };
  const assertAudioConsistent = (label: string, cur: typeof sigV1, base: typeof sigV1) => {
    assertShot1AudioPresent(label, cur);
    const relRmsDiff = Math.abs(cur.rms - base.rms) / base.rms;
    const relBgmDiff = Math.abs(cur.mags[220]! - base.mags[220]!) / base.mags[220]!;
    const relVoiceDiff = Math.abs(cur.mags[400]! - base.mags[400]!) / base.mags[400]!;
    const relOrigDiff = Math.abs(cur.mags[300]! - base.mags[300]!) / base.mags[300]!;
    assert.ok(relRmsDiff < 0.08, `${label} 未改镜1 RMS 偏差过大（${relRmsDiff.toFixed(4)}）`);
    assert.ok(relBgmDiff < 0.08, `${label} 未改镜1 配乐220Hz电平偏差过大（${relBgmDiff.toFixed(4)}，防止扁平后意外闪避）`);
    assert.ok(relVoiceDiff < 0.08, `${label} 未改镜1 旁白400Hz电平偏差过大（${relVoiceDiff.toFixed(4)}）`);
    assert.ok(relOrigDiff < 0.08, `${label} 未改镜1 原声300Hz电平偏差过大（${relOrigDiff.toFixed(4)}）`);
  };
  assertShot1AudioPresent("v1", sigV1);
  assertAudioConsistent("v2", sigV2, sigV1);
  assertAudioConsistent("v3", sigV3, sigV1);

  // 第 2 镜换画保原声历史音轨实测（1.75–2.65s 覆盖 patch1 与 patch2 换画区）：
  // 须持续保留 v2 历史原声(500Hz)、旁白(400Hz)与配乐(220Hz)，绝不泄漏换画源 v3(700Hz) / v4(900Hz) 音频。
  const shot2Freqs = [220, 400, 500, 510, 700, 900] as const;
  const sigV1Shot2 = await measureAudioSignature(revV1.file, 1.75, 0.9, shot2Freqs);
  const sigV2Shot2 = await measureAudioSignature(revV2.file, 1.75, 0.9, shot2Freqs);
  const sigV3Shot2 = await measureAudioSignature(revV3.file, 1.75, 0.9, shot2Freqs);
  const assertShot2HistoryAudio = (label: string, cur: typeof sigV1Shot2, base: typeof sigV1Shot2) => {
    assert.ok(cur.mags[500]! > cur.mags[510]! * 5 && cur.mags[500]! > 0.02, `${label} 镜2换画保原声须保留历史原声 500Hz`);
    assert.ok(cur.mags[400]! > cur.mags[510]! * 5 && cur.mags[400]! > 0.02, `${label} 镜2须保留 400Hz 旁白`);
    assert.ok(cur.mags[220]! > cur.mags[510]! * 5 && cur.mags[220]! > 0.01, `${label} 镜2须保留 220Hz 配乐`);
    assert.ok(cur.mags[700]! < 0.003, `${label} 镜2不得泄漏补丁视频 v3(700Hz) 原声，实测 ${cur.mags[700]}`);
    assert.ok(cur.mags[900]! < 0.003, `${label} 镜2不得泄漏补丁视频 v4(900Hz) 原声，实测 ${cur.mags[900]}`);
    assert.ok(Math.abs(cur.rms - base.rms) / base.rms < 0.08, `${label} 镜2历史音轨 RMS 偏差过大`);
    assert.ok(Math.abs(cur.mags[500]! - base.mags[500]!) / base.mags[500]! < 0.08, `${label} 镜2历史原声500Hz电平偏差过大`);
    assert.ok(Math.abs(cur.mags[400]! - base.mags[400]!) / base.mags[400]! < 0.08, `${label} 镜2旁白400Hz电平偏差过大`);
    assert.ok(Math.abs(cur.mags[220]! - base.mags[220]!) / base.mags[220]! < 0.08, `${label} 镜2配乐220Hz电平偏差过大`);
  };
  assertShot2HistoryAudio("v1", sigV1Shot2, sigV1Shot2);
  assertShot2HistoryAudio("v2", sigV2Shot2, sigV1Shot2);
  assertShot2HistoryAudio("v3", sigV3Shot2, sigV1Shot2);

  // 历史修订 v1/v2/v3 均完整保留可读，且历史修订 v1 实际成片文件与软字幕正文/历史音轨未被后续局改覆盖破坏
  const histV1 = service.readRevision(OWNER, revV1.artifactId, revV1.revisionId);
  const histV2 = service.readRevision(OWNER, revV2.artifactId, revV2.revisionId);
  const histV3 = service.readRevision(OWNER, revV3.artifactId, revV3.revisionId);
  assert.equal(histV1.revisionNumber, 1);
  assert.equal(histV2.revisionNumber, 2);
  assert.equal(histV3.revisionNumber, 3);
  const histV1File = service.readBlob(OWNER, (histV1.content as MediaContent).blobId).path;
  assert.match(await extractSoftSubtitleText(histV1File), /开场第一镜/, "历史修订 v1 软字幕正文须完好可读");
  const histV1Sig = await measureAudioSignature(histV1File, 0.2, 1.0, audioFreqs);
  assertAudioConsistent("history-v1", histV1Sig, sigV1);

  // 4) 软字幕防默加边界：
  // 4a) 裁短非等长包装（2500ms != 3000ms）绝不可默加 A 的软字幕
  const trimmedWrapIntent: ToolRenderProject = {
    workId, title: "裁短不透传软字幕", scope: "裁短验证", purpose: "draft",
    inputSources: [v1.ref, v2.ref, voice.ref],
    reviewInputs: [],
    operations: [
      {
        operationId: "cut-trim-base", outputSlot: "cut_video", inputs: [v1.ref, v2.ref, voice.ref],
        parameters: {
          ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["intro", "closing"],
          segments: [{ kind: "video", inputSlot: 0, startMs: 2000, durationMs: 1500, originalGain: 0.7 }, { kind: "video", inputSlot: 1, startMs: 1000, durationMs: 1500, originalGain: 0.9 }],
          narration: { inputSlot: 2, timelineStartMs: 0, gain: 1 },
          subtitles: { track: subReceipt.artifact, mode: "soft" },
        },
        target: { group: { mode: "create", key: "g-trim", title: "裁短组", nextIntent: null }, item: { mode: "create", key: "i-trim-base", label: "底稿", role: "video", required: false } },
      },
      {
        operationId: "final-trim-wrap", outputSlot: "final_video",
        inputs: [{ kind: "operation_output", producerOperationId: "cut-trim-base", outputSlot: "cut_video" }],
        parameters: {
          ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["trimmed"],
          segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2500, originalGain: 1 }],
        },
        target: { group: { mode: "create", key: "g-trim", title: "裁短组", nextIntent: null }, item: { mode: "create", key: "i-trim-final", label: "裁短成片", role: "video", required: true } },
      },
    ],
  };
  const revTrimmed = await submit(trimmedWrapIntent);
  assert.equal(await hasSubtitleStream(revTrimmed.file), false, "非等长裁切包装绝不可默加上游软字幕");

  // 4b) 用户显式删字幕（subtitles: null）绝不可默加
  const removeSubIntent = patchEdit(db, production.blobs, scope, {
    action: "patch", runId: revV3.runId, baseRevisionId: revV3.revisionId, subtitles: null,
  });
  const revNoSub = await submit(removeSubIntent, revV3.runId);
  assert.equal(await hasSubtitleStream(revNoSub.file), false, "用户显式删字幕后绝不可默加软字幕");

  // 4c) 下游指定新软字幕轨时，只封装新轨且不叠两条字幕流
  const freshWork = requireWork(db, OWNER, conversationId, workId);
  const sub2Receipt = registerSubtitle(db, NOW, scope, freshWork, { artifactId: v1.artifactId, revisionId: v1.revisionId }, {
    format: "subtitles", source: { artifactId: v1.artifactId, revisionId: v1.revisionId }, alignment: "local_asr", stylePreset: "clean_bottom",
    cues: [{ id: "n1", startMs: 2100, endMs: 3200, text: "新版指定字幕" }],
  }, null);
  const sub2Rev = service.readRevision(OWNER, sub2Receipt.artifact.artifactId, sub2Receipt.artifact.revisionId);
  const sub2Binding = sub2Rev.creationBinding!;
  recordReviewConfirmation(db, NOW, scope, {
    workId, groupId: sub2Binding.groupId, action: "approve",
    items: [{ itemId: sub2Binding.itemId, source: { kind: "artifact_revision", artifactId: sub2Rev.artifactId, revisionId: sub2Rev.revisionId, digest: sub2Rev.digest } }],
  }, { kind: "pi_tool", sourceId: "approve-e2e-sub2" });
  const replaceSubIntent = patchEdit(db, production.blobs, scope, {
    action: "patch", runId: revNoSub.runId, baseRevisionId: revNoSub.revisionId,
    subtitles: { track: sub2Receipt.artifact, mode: "soft" },
  });
  const revNewSub = await submit(replaceSubIntent, revNoSub.runId);
  assert.equal(await countSubtitleStreams(revNewSub.file), 1, "指定新字幕轨时仅保留单一新轨");
  const newSubSrt = await extractSoftSubtitleText(revNewSub.file);
  assert.match(newSubSrt, /新版指定字幕/, "指定新软字幕轨须写入新轨正文");
  assert.doesNotMatch(newSubSrt, /开场第一镜|结尾第二镜/, "指定新软字幕轨不得混入旧轨正文");
});

test("阶段4反例：区分只读追溯(trace_source)与可证明等价扁平重编(flatten_edit)，拦截跨画幅/叠层镜像顺序/混音闪避不等价包装", async t => {
  const { runtime, db, scope, req } = await setupEnv(t, "equiv");
  const clip1 = seedMedia(runtime, scope, "art-e1", "video/mp4", 6000, "e1");
  const clip2 = seedMedia(runtime, scope, "art-e2", "video/mp4", 6000, "e2");
  const voice = seedMedia(runtime, scope, "art-ev", "audio/wav", 3000, "ev");
  const bgm = seedMedia(runtime, scope, "art-em", "audio/wav", 5000, "em");
  const logo = seedMedia(runtime, scope, "art-el", "image/png", null, "el");
  const work = requireWork(db, OWNER, scope.conversationId, scope.workId);
  const sub = registerSubtitle(db, NOW, { ownerId: OWNER, conversationId: scope.conversationId }, work, { artifactId: voice.artifactId, revisionId: voice.revisionId }, {
    format: "subtitles", source: { artifactId: voice.artifactId, revisionId: voice.revisionId }, alignment: "local_asr", stylePreset: "clean_bottom",
    cues: [{ id: "e1", startMs: 0, endMs: 1400, text: "第一镜" }, { id: "e2", startMs: 1500, endMs: 2900, text: "第二镜" }],
  }, null);
  const wrapRef = { kind: "operation_output" as const, producerOperationId: "cut-base", outputSlot: "cut_video" };

  const nonFlattenableCases: Array<{ name: string; opA: LocalRenderOperation; opB: LocalRenderOperation }> = [
    {
      name: "跨画幅转竖包装（A 640x360 cover_crop → B 360x640 contain_pad）",
      opA: makeLocalRenderOp("cut-base", "cut_video", [clip1.ref, clip2.ref], {
        format: "mp4", width: 640, height: 360, fps: 24, fitMode: "cover_crop", assembly: "mixed_concat",
        segmentIds: ["intro", "closing"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 1500, originalGain: 1 },
          { kind: "video", inputSlot: 1, startMs: 1000, durationMs: 1500, originalGain: 1 },
        ],
      }),
      opB: makeLocalRenderOp("final-wrap", "final_video", [wrapRef], {
        format: "mp4", width: 360, height: 640, fps: 24, fitMode: "contain_pad", assembly: "mixed_concat",
        segmentIds: ["wrapped"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }],
      }),
    },
    {
      name: "混音闪避不等价（A 独立配音，B 无旁白却设 music.duckUnderNarration=true）",
      opA: makeLocalRenderOp("cut-base", "cut_video", [clip1.ref, clip2.ref, voice.ref], {
        ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["intro", "closing"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 1500, originalGain: 0.5 },
          { kind: "video", inputSlot: 1, startMs: 1000, durationMs: 1500, originalGain: 0.5 },
        ],
        narration: { inputSlot: 2, timelineStartMs: 0, gain: 0.8 },
      }),
      opB: makeLocalRenderOp("final-wrap", "final_video", [wrapRef, bgm.ref], {
        ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["wrapped"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }],
        music: { inputSlot: 1, sourceStartMs: 0, sourceDurationMs: 3000, timelineStartMs: 0, playDurationMs: 3000, gain: 0.25, repeat: false, fadeInMs: 0, fadeOutMs: 0, duckUnderNarration: true },
      }),
    },
    {
      name: "非线性混音顺序不等价（B 启用 dialogue_first 含 dialogueEnhance/targetLufs/crossfade）",
      opA: makeLocalRenderOp("cut-base", "cut_video", [clip1.ref, clip2.ref, voice.ref], {
        ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["intro", "closing"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 1500, originalGain: 0.5 },
          { kind: "video", inputSlot: 1, startMs: 1000, durationMs: 1500, originalGain: 0.5 },
        ],
        narration: { inputSlot: 2, timelineStartMs: 0, gain: 0.8 },
      }),
      opB: makeLocalRenderOp("final-wrap", "final_video", [wrapRef, bgm.ref], {
        ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["wrapped"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }],
        music: { inputSlot: 1, sourceStartMs: 0, sourceDurationMs: 3000, timelineStartMs: 0, playDurationMs: 3000, gain: 0.2, repeat: false, fadeInMs: 0, fadeOutMs: 0, duckUnderNarration: false },
        audioMix: { preset: "dialogue_first" },
      }),
    },
    {
      name: "贴片+镜像顺序不等价（A 有 visualPatches，B 对整帧 flipHorizontal=true）",
      opA: makeLocalRenderOp("cut-base", "cut_video", [clip1.ref, clip2.ref, logo.ref], {
        ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["intro", "closing"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 1500, originalGain: 1 },
          { kind: "video", inputSlot: 1, startMs: 1000, durationMs: 1500, originalGain: 1 },
        ],
        visualPatches: [{ id: "vp-a", kind: "image_patch", inputSlot: 2, startMs: 0, endMs: 3000, keyframes: [{ timeMs: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.2 }] }],
      }),
      opB: makeLocalRenderOp("final-wrap", "final_video", [wrapRef], {
        ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["wrapped"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1, flipHorizontal: true }],
      }),
    },
    {
      name: "叠层层级顺序反转（A 有 burn_in 硬字幕，B 叠加 visualPatches/dataCards）",
      opA: makeLocalRenderOp("cut-base", "cut_video", [clip1.ref, clip2.ref, voice.ref], {
        ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["intro", "closing"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 1500, originalGain: 0.5 },
          { kind: "video", inputSlot: 1, startMs: 1000, durationMs: 1500, originalGain: 0.5 },
        ],
        narration: { inputSlot: 2, timelineStartMs: 0, gain: 0.8 },
        subtitles: { track: sub.artifact, mode: "burn_in" },
      }),
      opB: makeLocalRenderOp("final-wrap", "final_video", [wrapRef, logo.ref], {
        ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["wrapped"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }],
        visualPatches: [{ id: "vp-b", kind: "image_patch", inputSlot: 1, startMs: 0, endMs: 3000, keyframes: [{ timeMs: 0, x: 0.7, y: 0.7, width: 0.2, height: 0.2 }] }],
      }),
    },
    {
      name: "字卡与贴片层级顺序反转（A 有 dataCards，B 有 visualPatches）",
      opA: makeLocalRenderOp("cut-base", "cut_video", [clip1.ref, clip2.ref], {
        ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["intro", "closing"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 1500, originalGain: 1 },
          { kind: "video", inputSlot: 1, startMs: 1000, durationMs: 1500, originalGain: 1 },
        ],
        dataCards: [{ id: "card-a", startMs: 0, endMs: 1500, label: "A", value: "1", unit: "" }],
      }),
      opB: makeLocalRenderOp("final-wrap", "final_video", [wrapRef, logo.ref], {
        ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["wrapped"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }],
        visualPatches: [{ id: "vp-b2", kind: "image_patch", inputSlot: 1, startMs: 0, endMs: 3000, keyframes: [{ timeMs: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.2 }] }],
      }),
    },
    {
      name: "镜像与构图裁剪顺序反转（A 有 flipHorizontal，B 施加 framing）",
      opA: makeLocalRenderOp("cut-base", "cut_video", [clip1.ref, clip2.ref], {
        ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["intro", "closing"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 1500, originalGain: 1, flipHorizontal: true },
          { kind: "video", inputSlot: 1, startMs: 1000, durationMs: 1500, originalGain: 1 },
        ],
      }),
      opB: makeLocalRenderOp("final-wrap", "final_video", [wrapRef], {
        ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["wrapped"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1, framing: "tight_left" }],
      }),
    },
    {
      name: "上下游均有数据字卡（单步合并自动避让布局重排不等价）",
      opA: makeLocalRenderOp("cut-base", "cut_video", [clip1.ref, clip2.ref], {
        ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["intro", "closing"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 1500, originalGain: 1 },
          { kind: "video", inputSlot: 1, startMs: 1000, durationMs: 1500, originalGain: 1 },
        ],
        dataCards: [{ id: "card-up", startMs: 0, endMs: 1500, label: "上", value: "1", unit: "" }],
      }),
      opB: makeLocalRenderOp("final-wrap", "final_video", [wrapRef], {
        ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["wrapped"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }],
        dataCards: [{ id: "card-down", startMs: 200, endMs: 1800, label: "下", value: "2", unit: "" }],
      }),
    },
    {
      name: "上游贴片叠加下游局部跟踪贴片（trackRegion 跟踪输入源不等价）",
      opA: makeLocalRenderOp("cut-base", "cut_video", [clip1.ref, clip2.ref, logo.ref], {
        ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["intro", "closing"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 1500, originalGain: 1 },
          { kind: "video", inputSlot: 1, startMs: 1000, durationMs: 1500, originalGain: 1 },
        ],
        visualPatches: [{ id: "vp-up", kind: "image_patch", inputSlot: 2, startMs: 0, endMs: 3000, keyframes: [{ timeMs: 0, x: 0.1, y: 0.1, width: 0.2, height: 0.2 }] }],
      }),
      opB: makeLocalRenderOp("final-wrap", "final_video", [wrapRef, logo.ref], {
        ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["wrapped"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }],
        visualPatches: [{ id: "vp-track", kind: "image_patch", inputSlot: 1, trackRegion: true, startMs: 0, endMs: 2000, keyframes: [{ timeMs: 0, x: 0.5, y: 0.5, width: 0.2, height: 0.2 }] }],
      }),
    },
    {
      name: "闪避参数跨层串味（A 有配乐闪避用默认参数，B 仅传不同 duckDepthDb）",
      opA: makeLocalRenderOp("cut-base", "cut_video", [clip1.ref, clip2.ref, voice.ref, bgm.ref], {
        ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["intro", "closing"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 1500, originalGain: 0.5 },
          { kind: "video", inputSlot: 1, startMs: 1000, durationMs: 1500, originalGain: 0.5 },
        ],
        narration: { inputSlot: 2, timelineStartMs: 0, gain: 0.8 },
        music: { inputSlot: 3, sourceStartMs: 0, sourceDurationMs: 3000, timelineStartMs: 0, playDurationMs: 3000, gain: 0.25, repeat: false, fadeInMs: 0, fadeOutMs: 0, duckUnderNarration: true },
      }),
      opB: makeLocalRenderOp("final-wrap", "final_video", [wrapRef], {
        ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["wrapped"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }],
        audioMix: { duckDepthDb: 16 },
      }),
    },
    {
      name: "下游对白增强作用于上游原声+旁白多轨混音（非线性压缩顺序不等价）",
      opA: makeLocalRenderOp("cut-base", "cut_video", [clip1.ref, clip2.ref, voice.ref], {
        ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["intro", "closing"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 1500, originalGain: 0.5 },
          { kind: "video", inputSlot: 1, startMs: 1000, durationMs: 1500, originalGain: 0.5 },
        ],
        narration: { inputSlot: 2, timelineStartMs: 0, gain: 0.8 },
      }),
      opB: makeLocalRenderOp("final-wrap", "final_video", [wrapRef], {
        ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["wrapped"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }],
        audioMix: { dialogueEnhance: true },
      }),
    },
  ];

  for (const [idx, c] of nonFlattenableCases.entries()) {
    const runId = `run-equiv-${idx}`;
    const blobA = runtime.production!.blobs.persist(OWNER, scope.conversationId, Buffer.from(`ea-${idx}`), "video/mp4", 3000);
    const blobB = runtime.production!.blobs.persist(OWNER, scope.conversationId, Buffer.from(`eb-${idx}`), "video/mp4", 3000);
    const spec: LocalCreationSpec = {
      type: "local_creation", workId: scope.workId, title: c.name, scope: c.name, purpose: "draft",
      inputSources: [clip1.ref, clip2.ref, voice.ref, bgm.ref, logo.ref], reviewInputs: [], operations: [c.opA, c.opB],
      finalOutput: { operationId: "final-wrap", outputSlot: "final_video" },
      requestSource: { requestId: req.requestId, messageId: req.messageId },
    };
    const { byOp } = seedManualRun(runtime, scope, req.requestId, runId, spec, [
      { spec: c.opA, outputBlob: { id: blobA.id, digest: blobA.digest, mimeType: "video/mp4", durationMs: 3000 }, outputArtifactId: `art-ea-${idx}`, attempts: [{ id: `att-ea-${idx}`, ordinal: 1, state: "succeeded", receipt: { blobId: blobA.id, digest: blobA.digest, exitKind: "completed" } }] },
      { spec: c.opB, outputBlob: { id: blobB.id, digest: blobB.digest, mimeType: "video/mp4", durationMs: 3000 }, outputArtifactId: `art-eb-${idx}`, attempts: [{ id: `att-eb-${idx}`, ordinal: 1, state: "succeeded", receipt: { blobId: blobB.id, digest: blobB.digest, exitKind: "completed" } }] },
    ]);
    const revB = byOp.get("final-wrap")!;

    // 1) trace_source（QC 定位与锁点校验）：时间恒等仍必须准确追溯到 intro/closing 与真实源窗！
    const tl = extractTimelineForRunRevision(db, runId, revB.revisionId, { ownerId: OWNER, conversationId: scope.conversationId });
    assert.deepEqual(
      tl.segments.map(s => [s.segmentId, s.timelineStartMs, s.timelineEndMs, s.sourceStartMs, s.sourceEndMs]),
      [["intro", 0, 1500, 2000, 3500], ["closing", 1500, 3000, 1000, 2500]],
      `【${c.name}】只读追溯(trace_source)仍须准确识别源镜与真实源入出点以保护锁点`,
    );

    // 2) flatten_edit（frozenEdit 与 readRunContinuityDetail）：无法证明像素/音频物理等价，必须拒绝扁平重编！
    assert.equal(
      frozenEdit(db, runtime.production!.blobs, OWNER, runId, revB.revisionId),
      null,
      `【${c.name}】不可证明物理等价，frozenEdit 必须返回 null 拒绝扁平重编`,
    );
    const continuity = readRunContinuityDetail(db, runtime.production!.blobs, OWNER, runId);
    assert.equal(continuity.editableTimeline.available, false, `【${c.name}】readRunContinuityDetail.editableTimeline 须标记不可扁平修改`);
  }

  // 3) 普通物理等价包装不退化：同画幅不同 fitMode、上游 cutCrossfadeMs 无下游覆盖、双层静态贴片顺序叠加均应允许扁平重编
  const plan = seedPlan(runtime, scope, "art-equiv-plan", ["wrapped"]);
  const flattenableCases: Array<{
    name: string;
    opA: LocalRenderOperation;
    opB: LocalRenderOperation;
    verify: (frozen: NonNullable<ReturnType<typeof frozenEdit>>) => void;
  }> = [
    {
      name: "同画幅不同 fitMode 包装保留上游 fitMode",
      opA: makeLocalRenderOp("cut-base", "cut_video", [clip1.ref, clip2.ref], {
        ...VIDEO_CANVAS, fitMode: "cover_crop", assembly: "mixed_concat", segmentIds: ["intro", "closing"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 1500, originalGain: 1 },
          { kind: "video", inputSlot: 1, startMs: 1000, durationMs: 1500, originalGain: 1 },
        ],
      }),
      opB: makeLocalRenderOp("final-wrap", "final_video", [wrapRef], {
        ...VIDEO_CANVAS, fitMode: "contain_pad", assembly: "mixed_concat", segmentIds: ["wrapped"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }],
      }),
      verify: frozen => {
        assert.equal(frozen.parameters.fitMode, "cover_crop", "同画幅扁平须保留上游 fitMode 不篡改源裁切");
      },
    },
    {
      name: "上游多段 cutCrossfadeMs + 下游无 audioMix 单段包装不误杀",
      opA: makeLocalRenderOp("cut-base", "cut_video", [clip1.ref, clip2.ref], {
        ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["intro", "closing"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 1500, originalGain: 0.8 },
          { kind: "video", inputSlot: 1, startMs: 1000, durationMs: 1500, originalGain: 0.8 },
        ],
        audioMix: { cutCrossfadeMs: 15 },
      }),
      opB: makeLocalRenderOp("final-wrap", "final_video", [wrapRef], {
        ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["wrapped"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }],
      }),
      verify: frozen => {
        assert.equal(frozen.audioMix?.cutCrossfadeMs, 15, "上游 cutCrossfadeMs 须无损保留");
      },
    },
    {
      name: "上下游静态贴片按序叠加等价放行",
      opA: makeLocalRenderOp("cut-base", "cut_video", [clip1.ref, clip2.ref, logo.ref], {
        ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["intro", "closing"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 1500, originalGain: 1 },
          { kind: "video", inputSlot: 1, startMs: 1000, durationMs: 1500, originalGain: 1 },
        ],
        visualPatches: [{ id: "vp-a", kind: "image_patch", inputSlot: 2, startMs: 0, endMs: 3000, keyframes: [{ timeMs: 0, x: 0.05, y: 0.05, width: 0.15, height: 0.15 }] }],
      }),
      opB: makeLocalRenderOp("final-wrap", "final_video", [wrapRef], {
        ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["wrapped"],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }],
        visualPatches: [{ id: "vp-b", kind: "text_patch", text: "角标", startMs: 500, endMs: 2500, keyframes: [{ timeMs: 500, x: 0.7, y: 0.05, width: 0.2, height: 0.1 }] }],
      }),
      verify: frozen => {
        assert.deepEqual(frozen.visualPatches?.map(p => p.id), ["vp-a", "vp-b"], "静态贴片须按上下游绘制顺序合并");
      },
    },
  ];

  for (const [idx, c] of flattenableCases.entries()) {
    const runId = `run-equiv-ok-${idx}`;
    const blobA = runtime.production!.blobs.persist(OWNER, scope.conversationId, Buffer.from(`eoka-${idx}`), "video/mp4", 3000);
    const blobB = runtime.production!.blobs.persist(OWNER, scope.conversationId, Buffer.from(`eokb-${idx}`), "video/mp4", 3000);
    const spec: LocalCreationSpec = {
      type: "local_creation", workId: scope.workId, title: c.name, scope: c.name, purpose: "draft",
      inputSources: [clip1.ref, clip2.ref, logo.ref],
      reviewInputs: [{ groupId: "g-plan", itemId: "i-plan", confirmationId: `cnf-eok-${idx}`, source: { kind: "artifact_revision", artifactId: plan.artifactId, revisionId: plan.revisionId, digest: plan.digest } }],
      operations: [c.opA, c.opB],
      finalOutput: { operationId: "final-wrap", outputSlot: "final_video" },
      requestSource: { requestId: req.requestId, messageId: req.messageId },
    };
    const { byOp } = seedManualRun(runtime, scope, req.requestId, runId, spec, [
      { spec: c.opA, outputBlob: { id: blobA.id, digest: blobA.digest, mimeType: "video/mp4", durationMs: 3000 }, outputArtifactId: `art-eoka-${idx}`, attempts: [{ id: `att-eoka-${idx}`, ordinal: 1, state: "succeeded", receipt: { blobId: blobA.id, digest: blobA.digest, exitKind: "completed" } }] },
      { spec: c.opB, outputBlob: { id: blobB.id, digest: blobB.digest, mimeType: "video/mp4", durationMs: 3000 }, outputArtifactId: `art-eokb-${idx}`, attempts: [{ id: `att-eokb-${idx}`, ordinal: 1, state: "succeeded", receipt: { blobId: blobB.id, digest: blobB.digest, exitKind: "completed" } }] },
    ]);
    const revB = byOp.get("final-wrap")!;
    const frozen = frozenEdit(db, runtime.production!.blobs, OWNER, runId, revB.revisionId);
    assert.ok(frozen, `普通等价【${c.name}】不得退化拒绝扁平重编`);
    c.verify(frozen);
    const continuity = readRunContinuityDetail(db, runtime.production!.blobs, OWNER, runId);
    assert.equal(continuity.editableTimeline.available, true, `普通等价【${c.name}】editableTimeline 须保持可用`);
    const readonlySegs = runSegments(db, runRow(db, runId));
    assert.equal(readonlySegs.length, 1, `普通等价【${c.name}】runSegments 须保持只读非递归显示`);
    assert.equal(readonlySegs[0]!.segmentId, "wrapped");
  }
});

test("阶段5追溯对齐：patchEdit 第6参隐式增益段索引在全长包装按ID/序号/时码一致，显式0与隐式/显式不合并、standalone一致", async t => {
  const { runtime, db, scope, req } = await setupEnv(t, "implicit-gain");
  const clip1 = seedMedia(runtime, scope, "art-ig-1", "video/mp4", 6000, "ig1");
  const clip2 = seedMedia(runtime, scope, "art-ig-2", "video/mp4", 6000, "ig2");
  const repClip = seedMedia(runtime, scope, "art-ig-rep", "video/mp4", 6000, "igrep");
  const voice = seedMedia(runtime, scope, "art-ig-voice", "audio/wav", 3000, "igvoice");
  const img = seedMedia(runtime, scope, "art-ig-img", "image/png", null, "igimg");
  const blobA = runtime.production!.blobs.persist(OWNER, scope.conversationId, Buffer.from("ig-a"), "video/mp4", 3000);
  const blobB = runtime.production!.blobs.persist(OWNER, scope.conversationId, Buffer.from("ig-b"), "video/mp4", 3000);
  const blobC = runtime.production!.blobs.persist(OWNER, scope.conversationId, Buffer.from("ig-c"), "video/mp4", 3000);

  // 1) 三层全长同速包装：A(intro 0-1500, closing 1500-3000) -> B(wrap1) -> C(wrap2)
  const opA = makeLocalRenderOp("cut-base", "cut_video", [clip1.ref, clip2.ref, voice.ref], {
    ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["intro", "closing"],
    segments: [
      { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 1500, originalGain: 1 },
      { kind: "video", inputSlot: 1, startMs: 1000, durationMs: 1500, originalGain: 1 },
    ],
    narration: { inputSlot: 2, timelineStartMs: 0, gain: 1 },
  }, "i-ig-a");
  const opB = makeLocalRenderOp("wrap-mid", "mid_video", [{ kind: "operation_output", producerOperationId: "cut-base", outputSlot: "cut_video" }], {
    ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["wrapped-1"],
    segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }],
  }, "i-ig-b");
  const opC = makeLocalRenderOp("wrap-final", "final_video", [{ kind: "operation_output", producerOperationId: "wrap-mid", outputSlot: "mid_video" }], {
    ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["wrapped-2"],
    segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }],
  }, "i-ig-c");
  const specWrap: LocalCreationSpec = {
    type: "local_creation", workId: scope.workId, title: "三层全长包装隐式增益", scope: "隐式增益", purpose: "draft",
    inputSources: [clip1.ref, clip2.ref, voice.ref], reviewInputs: [], operations: [opA, opB, opC],
    finalOutput: { operationId: "wrap-final", outputSlot: "final_video" },
    requestSource: { requestId: req.requestId, messageId: req.messageId },
  };
  const { byOp } = seedManualRun(runtime, scope, req.requestId, "run-ig-wrap", specWrap, [
    { spec: opA, outputBlob: { id: blobA.id, digest: blobA.digest, mimeType: "video/mp4", durationMs: 3000 }, outputArtifactId: "art-ig-out-a", itemId: "i-ig-a", attempts: [{ id: "att-ig-a", ordinal: 1, state: "succeeded", receipt: { blobId: blobA.id, digest: blobA.digest, exitKind: "completed" } }] },
    { spec: opB, outputBlob: { id: blobB.id, digest: blobB.digest, mimeType: "video/mp4", durationMs: 3000 }, outputArtifactId: "art-ig-out-b", itemId: "i-ig-b", attempts: [{ id: "att-ig-b", ordinal: 1, state: "succeeded", receipt: { blobId: blobB.id, digest: blobB.digest, exitKind: "completed" } }] },
    { spec: opC, outputBlob: { id: blobC.id, digest: blobC.digest, mimeType: "video/mp4", durationMs: 3000 }, outputArtifactId: "art-ig-out-c", itemId: "i-ig-c", attempts: [{ id: "att-ig-c", ordinal: 1, state: "succeeded", receipt: { blobId: blobC.id, digest: blobC.digest, exitKind: "completed" } }] },
  ]);
  const revWrap = byOp.get("wrap-final")!;
  const repRef = { artifactId: repClip.artifactId, revisionId: repClip.revisionId };
  const editScope = { ownerId: OWNER, conversationId: scope.conversationId };

  const runWrapPatch = (inputPatch: Omit<Extract<ToolEditVideo, { action: "patch"; runId: string }>, "action" | "runId" | "baseRevisionId">) => {
    const replaced = new Set<number>();
    const implicit = new Set<number>([99]); // 带脏初值，验证入口清理
    const intent = patchEdit(
      db,
      runtime.production!.blobs,
      editScope,
      { action: "patch", runId: "run-ig-wrap", baseRevisionId: revWrap.revisionId, ...inputPatch },
      replaced,
      implicit,
    );
    const params = intent.operations[0]!.parameters;
    assert.equal(params.assembly, "mixed_concat");
    return { intent, segments: params.segments, replaced: [...replaced].sort((a, b) => a - b), implicit: [...implicit].sort((a, b) => a - b), implicitSet: implicit };
  };

  // 1a) 全长多层包装按 segmentId("closing") / shotIndex(2) / 时码(1500-3000ms) 三种寻址结果完全一致，且锁第1镜仍受保护
  const bySegId = runWrapPatch({ pictureReplacements: [{ segmentId: "closing", source: repRef, preserveOriginalAudio: false }] });
  const byShotIdx = runWrapPatch({ pictureReplacements: [{ shotIndex: 2, source: repRef, preserveOriginalAudio: false }] });
  const byRange = runWrapPatch({ pictureReplacements: [{ startMs: 1500, endMs: 3000, source: repRef, preserveOriginalAudio: false }] });
  assert.deepEqual(bySegId.implicit, [1], "按 segmentId='closing' 须精准标出隐式增益段 [1]");
  assert.deepEqual(byShotIdx.implicit, [1], "按 shotIndex=2 须与 segmentId 一致标出 [1]");
  assert.deepEqual(byRange.implicit, [1], "按 1500-3000ms 时码须与 ID/序号一致标出 [1]");
  assert.deepEqual(bySegId.replaced, [1], "第 5 参 patchReplacedSegmentIndices 保持原语义");
  assert.deepEqual(byShotIdx.replaced, [1]);
  assert.deepEqual(byRange.replaced, [1]);
  const wrapTl = extractTimelineForRunRevision(db, "run-ig-wrap", revWrap.revisionId, editScope);
  const lock1: DeliveryQcLockConstraints = {
    lockedShotIndices: [1], lockedRangesMs: [], lockedSegmentIds: ["intro"],
    lockedSourceCuts: [{ shotIndex: 1, sourceStartMs: 2000, sourceEndMs: 3500, reason: "锁第 1 镜" }],
  };
  assert.equal(validateEditMutationLocks({ editInput: { pictureReplacements: [{ segmentId: "intro", source: repRef, preserveOriginalAudio: false }] }, constraints: lock1, timelineSegments: wrapTl.segments, requireBaseLockedSourceCutsMatch: true }).ok, false, "锁第 1 镜仍拦截 intro");
  assert.equal(validateEditMutationLocks({ editInput: { pictureReplacements: [{ segmentId: "closing", source: repRef, preserveOriginalAudio: false }] }, constraints: lock1, timelineSegments: wrapTl.segments, requireBaseLockedSourceCutsMatch: true }).ok, true, "锁第 1 镜放行 closing");

  // 1b) 局部拆分（1700-2700ms）：段序为 [intro, closing前段, 替段(index=2), closing尾段]
  const splitPartial = runWrapPatch({ pictureReplacements: [{ startMs: 1700, endMs: 2700, source: repRef, preserveOriginalAudio: false }] });
  assert.equal(splitPartial.segments.length, 4);
  assert.deepEqual(splitPartial.replaced, [2]);
  assert.deepEqual(splitPartial.implicit, [2]);

  // 1c) preserveOriginalAudio=true（或默认省略）与图片替换绝不标记为隐式增益；静帧原段 preserveOriginalAudio=true 静音 0 亦不标记
  const keepAudio = runWrapPatch({ pictureReplacements: [{ segmentId: "closing", source: repRef, preserveOriginalAudio: true }] });
  assert.deepEqual(keepAudio.replaced, [1]);
  assert.deepEqual(keepAudio.implicit, [], "preserveOriginalAudio=true 不得标为隐式增益");
  const imgRep = runWrapPatch({ pictureReplacements: [{ segmentId: "closing", source: { artifactId: img.artifactId, revisionId: img.revisionId }, preserveOriginalAudio: false }] });
  assert.deepEqual(imgRep.implicit, [], "静帧图片替换不得标为隐式增益");

  const opWithImg = makeLocalRenderOp("cut-img", "final_video", [clip1.ref, img.ref], {
    ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["v-intro", "still-outro"],
    segments: [
      { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1500, originalGain: 1 },
      { kind: "image", inputSlot: 1, durationMs: 1500 },
    ],
  }, "i-ig-imgbase");
  const specImgBase: LocalCreationSpec = {
    type: "local_creation", workId: scope.workId, title: "含静帧原段", scope: "静帧保原声静音", purpose: "draft",
    inputSources: [clip1.ref, img.ref], reviewInputs: [], operations: [opWithImg],
    finalOutput: { operationId: "cut-img", outputSlot: "final_video" },
    requestSource: { requestId: req.requestId, messageId: req.messageId },
  };
  const { byOp: imgBaseByOp } = seedManualRun(runtime, scope, req.requestId, "run-ig-imgbase", specImgBase, [
    { spec: opWithImg, outputBlob: { id: blobA.id, digest: blobA.digest, mimeType: "video/mp4", durationMs: 3000 }, outputArtifactId: "art-ig-imgbase", itemId: "i-ig-imgbase", attempts: [{ id: "att-ig-imgbase", ordinal: 1, state: "succeeded", receipt: { blobId: blobA.id, digest: blobA.digest, exitKind: "completed" } }] },
  ]);
  const revImgBase = imgBaseByOp.get("cut-img")!;
  const stillKeepImp = new Set<number>();
  const stillKeepIntent = patchEdit(
    db,
    runtime.production!.blobs,
    editScope,
    { action: "patch", runId: "run-ig-imgbase", baseRevisionId: revImgBase.revisionId, pictureReplacements: [{ segmentId: "still-outro", source: repRef, preserveOriginalAudio: true }] },
    new Set<number>(),
    stillKeepImp,
  );
  const stillKeepParams = stillKeepIntent.operations[0]!.parameters;
  assert.equal(stillKeepParams.assembly, "mixed_concat");
  assert.equal(stillKeepParams.segments[1]!.kind === "video" ? stillKeepParams.segments[1]!.originalGain : null, 0, "静帧原段 preserveOriginalAudio=true 须静音 0");
  assert.deepEqual([...stillKeepImp], [], "静帧原段保原声静音不得标为隐式放音");

  // 1d) 显式 replacementGain（含 0 与非零）一律不标入隐式增益，且不改变显式增益语义
  const expRepZero = runWrapPatch({ pictureReplacements: [{ segmentId: "closing", source: repRef, preserveOriginalAudio: false, replacementGain: 0 }] });
  assert.deepEqual(expRepZero.implicit, [], "replacementGain=0 属显式增益，不得标为隐式");
  assert.equal(expRepZero.segments[1]!.kind === "video" ? expRepZero.segments[1]!.originalGain : null, 0, "显式 replacementGain=0 数值不变");

  const expRepHalf = runWrapPatch({ pictureReplacements: [{ segmentId: "closing", source: repRef, preserveOriginalAudio: false, replacementGain: 0.6 }] });
  assert.deepEqual(expRepHalf.implicit, [], "replacementGain=0.6 属显式非零增益，不得标为隐式");
  assert.equal(expRepHalf.segments[1]!.kind === "video" ? expRepHalf.segments[1]!.originalGain : null, 0.6);

  const expRepOne = runWrapPatch({ pictureReplacements: [{ segmentId: "closing", source: repRef, preserveOriginalAudio: false, replacementGain: 1 }] });
  assert.deepEqual(expRepOne.implicit, [], "replacementGain=1 属显式增益，不得标为隐式");
  assert.equal(expRepOne.segments[1]!.kind === "video" ? expRepOne.segments[1]!.originalGain : null, 1);

  // 1e) reviewB #4 核心回归：传入全局 originalGain=0 或旧镜 segmentGains（含 0 与非零）且替镜 preserveOriginalAudio=false 省略 replacementGain 时，
  // 替镜物理段实际采用隐式默认增益 1，必须无条件记入 patchImplicitGainSegmentIndices，绝不可绕过未审有声替换素材的配音增益门禁！
  const wholeZeroImplicit = runWrapPatch({ originalGain: 0, pictureReplacements: [{ segmentId: "closing", source: repRef, preserveOriginalAudio: false }] });
  assert.equal(wholeZeroImplicit.segments[0]!.kind === "video" ? wholeZeroImplicit.segments[0]!.originalGain : null, 0, "未替段保留显式 originalGain=0");
  assert.equal(wholeZeroImplicit.segments[1]!.kind === "video" ? wholeZeroImplicit.segments[1]!.originalGain : null, 1, "替镜实际采用隐式默认增益 1");
  assert.deepEqual(wholeZeroImplicit.implicit, [1], "全局 originalGain=0 时省略 replacementGain 的新替段仍须标为隐式 [1]");

  const segGainZeroById = runWrapPatch({
    segmentGains: [{ segmentId: "closing", gain: 0 }],
    pictureReplacements: [{ segmentId: "closing", source: repRef, preserveOriginalAudio: false }],
  });
  assert.equal(segGainZeroById.segments[1]!.kind === "video" ? segGainZeroById.segments[1]!.originalGain : null, 1);
  assert.deepEqual(segGainZeroById.implicit, [1], "旧镜 segmentGains(gain=0) 按 ID 指定时省略 replacementGain 的新替段仍须标为隐式 [1]");

  const segGainZeroByShot = runWrapPatch({
    segmentGains: [{ shotIndex: 2, gain: 0 }],
    pictureReplacements: [{ shotIndex: 2, source: repRef, preserveOriginalAudio: false }],
  });
  assert.equal(segGainZeroByShot.segments[1]!.kind === "video" ? segGainZeroByShot.segments[1]!.originalGain : null, 1);
  assert.deepEqual(segGainZeroByShot.implicit, [1], "旧镜 segmentGains(gain=0) 按镜号指定时省略 replacementGain 的新替段仍须标为隐式 [1]");

  // 旧镜局部替换（1700-2700ms）+ 该镜 segmentGains=0.4：未替前后段保留 0.4（显式），新替中段为默认 1 且标为隐式 [2]
  const partialSegGain = runWrapPatch({
    segmentGains: [{ shotIndex: 2, gain: 0.4 }],
    pictureReplacements: [{ startMs: 1700, endMs: 2700, source: repRef, preserveOriginalAudio: false }],
  });
  assert.equal(partialSegGain.segments.length, 4);
  assert.equal(partialSegGain.segments[1]!.kind === "video" ? partialSegGain.segments[1]!.originalGain : null, 0.4, "旧镜未替前段保留 segmentGains=0.4");
  assert.equal(partialSegGain.segments[2]!.kind === "video" ? partialSegGain.segments[2]!.originalGain : null, 1, "旧镜新替中段采用默认增益 1");
  assert.equal(partialSegGain.segments[3]!.kind === "video" ? partialSegGain.segments[3]!.originalGain : null, 0.4, "旧镜未替尾段保留 segmentGains=0.4");
  assert.deepEqual(partialSegGain.implicit, [2], "仅新替中段 [2] 标为隐式增益");

  // 仅给镜 1 设 segmentGains(0) 不影响镜 2 新替段的隐式标记，且保留镜 1 显式 0 语义
  const otherSegGain = runWrapPatch({
    segmentGains: [{ segmentId: "intro", gain: 0 }],
    pictureReplacements: [{ segmentId: "closing", source: repRef, preserveOriginalAudio: false }],
  });
  assert.deepEqual(otherSegGain.implicit, [1], "其他镜 segmentGains 不影响本镜隐式增益标记");
  assert.equal(otherSegGain.segments[0]!.kind === "video" ? otherSegGain.segments[0]!.originalGain : null, 0, "镜 1 显式 segmentGains=0 语义不变");

  // 2) 不把隐式和显式合并（即使同源连续且 originalGain 均为 1）：
  // 2a) 跨镜连续替换（1000-2500ms）+ 旧镜 2 有 segmentGains=0：两子段均为省略 replacementGain 的隐式默认 1，合并为单段 [1] 且标为隐式，同时镜 2 尾段保留显式 0
  const crossWithSegGain = runWrapPatch({
    segmentGains: [{ shotIndex: 2, gain: 0 }],
    pictureReplacements: [{ startMs: 1000, endMs: 2500, source: repRef, sourceStartMs: 0, preserveOriginalAudio: false }],
  });
  assert.equal(crossWithSegGain.segments.length, 3, "跨镜连续同源双隐式替镜应合并为单段并与 standalone 一致");
  assert.equal(crossWithSegGain.segments[1]!.kind === "video" ? crossWithSegGain.segments[1]!.originalGain : null, 1);
  assert.equal(crossWithSegGain.segments[2]!.kind === "video" ? crossWithSegGain.segments[2]!.originalGain : null, 0, "镜 2 尾段保留显式 segmentGains=0");
  assert.deepEqual(crossWithSegGain.replaced, [1]);
  assert.deepEqual(crossWithSegGain.implicit, [1]);

  // 2b) 同镜两侧均无 segmentGains 的跨镜连续隐式替换：双隐式同源连续合并为 1 段，重映射下标为 [1]
  const crossMergeImplicit = runWrapPatch({
    pictureReplacements: [{ startMs: 1000, endMs: 2500, source: repRef, sourceStartMs: 0, preserveOriginalAudio: false }],
  });
  assert.equal(crossMergeImplicit.segments.length, 3, "同为隐式且同源连续的子段应合并为单段");
  assert.deepEqual(crossMergeImplicit.replaced, [1]);
  assert.deepEqual(crossMergeImplicit.implicit, [1]);

  // 2c) 相邻双替换同源连续（0-1000 隐式省略 replacementGain，1000-2000 显式 replacementGain=1）：绝不合并
  const adjImplicitExplicit = runWrapPatch({
    pictureReplacements: [
      { startMs: 0, endMs: 1000, source: repRef, sourceStartMs: 0, preserveOriginalAudio: false },
      { startMs: 1000, endMs: 2000, source: repRef, sourceStartMs: 1000, preserveOriginalAudio: false, replacementGain: 1 },
    ],
  });
  assert.equal(adjImplicitExplicit.segments.length, 3, "隐式替换段与紧邻显式 replacementGain=1 同源连续段绝不可合并");
  assert.deepEqual(adjImplicitExplicit.replaced, [0, 1]);
  assert.deepEqual(adjImplicitExplicit.implicit, [0], "仅隐式段 [0] 标入隐式集合，显式段 [1] 不标入");

  // 2d) 原保留段与紧邻同源连续隐式新替段（不传第 5 参）：绝不合并，仅新替段标入隐式集合
  const implicitNoFifth = new Set<number>();
  const intentNoFifth = patchEdit(
    db,
    runtime.production!.blobs,
    editScope,
    {
      action: "patch",
      runId: "run-ig-wrap",
      baseRevisionId: revWrap.revisionId,
      pictureReplacements: [{ startMs: 1000, endMs: 1500, source: { artifactId: clip1.artifactId, revisionId: clip1.revisionId }, sourceStartMs: 3000, preserveOriginalAudio: false }],
    },
    undefined,
    implicitNoFifth,
  );
  const segsNoFifth = intentNoFifth.operations[0]!.parameters;
  assert.equal(segsNoFifth.assembly, "mixed_concat");
  assert.equal(segsNoFifth.segments.length, 3, "不传第 5 参时原保留段与同源连续隐式新替段亦绝不可合并");
  assert.deepEqual([...implicitNoFifth], [1]);

  // 3) timed_narrated_concat（无 segmentIds 旧版）-> mixed_concat 包装按 legacy seg-2 / cut-2 / shotIndex=2 / 时码一致
  const opTimed = makeLocalRenderOp("timed-base", "timed_video", [clip1.ref, clip2.ref, voice.ref], {
    ...VIDEO_CANVAS, assembly: "timed_narrated_concat", narrationInputSlot: 2,
    segments: [
      { kind: "video", inputSlot: 0, startMs: 1000, durationMs: 1500 },
      { kind: "video", inputSlot: 1, startMs: 500, durationMs: 1500 },
    ],
  }, "i-ig-ta");
  const opTimedWrap = makeLocalRenderOp("timed-wrap", "final_video", [{ kind: "operation_output", producerOperationId: "timed-base", outputSlot: "timed_video" }], {
    ...VIDEO_CANVAS, assembly: "mixed_concat", segmentIds: ["wrapped-t"],
    segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }],
  }, "i-ig-tb");
  const specTimedWrap: LocalCreationSpec = {
    type: "local_creation", workId: scope.workId, title: "timed包装隐式增益", scope: "timed包装", purpose: "draft",
    inputSources: [clip1.ref, clip2.ref, voice.ref], reviewInputs: [], operations: [opTimed, opTimedWrap],
    finalOutput: { operationId: "timed-wrap", outputSlot: "final_video" },
    requestSource: { requestId: req.requestId, messageId: req.messageId },
  };
  const { byOp: timedByOp } = seedManualRun(runtime, scope, req.requestId, "run-ig-timed-wrap", specTimedWrap, [
    { spec: opTimed, outputBlob: { id: blobA.id, digest: blobA.digest, mimeType: "video/mp4", durationMs: 3000 }, outputArtifactId: "art-ig-ta", itemId: "i-ig-ta", attempts: [{ id: "att-ig-ta", ordinal: 1, state: "succeeded", receipt: { blobId: blobA.id, digest: blobA.digest, exitKind: "completed" } }] },
    { spec: opTimedWrap, outputBlob: { id: blobB.id, digest: blobB.digest, mimeType: "video/mp4", durationMs: 3000 }, outputArtifactId: "art-ig-tb", itemId: "i-ig-tb", attempts: [{ id: "att-ig-tb", ordinal: 1, state: "succeeded", receipt: { blobId: blobB.id, digest: blobB.digest, exitKind: "completed" } }] },
  ]);
  const revTimedWrap = timedByOp.get("timed-wrap")!;
  for (const selector of [{ segmentId: "cut-2" }, { segmentId: "seg-2" }, { shotIndex: 2 }, { startMs: 1500, endMs: 3000 }] as const) {
    const imp = new Set<number>();
    patchEdit(
      db,
      runtime.production!.blobs,
      editScope,
      { action: "patch", runId: "run-ig-timed-wrap", baseRevisionId: revTimedWrap.revisionId, pictureReplacements: [{ ...selector, source: repRef, preserveOriginalAudio: false }] },
      new Set<number>(),
      imp,
    );
    assert.deepEqual([...imp], [1], `timed_narrated_concat 包装按 ${JSON.stringify(selector)} 须一致标出 [1]`);
  }

  // 4) standalone（workId + sourceVideo）与组装合并/拆分、显式 0/非零、保原声、隐式/显式不合并口径完全一致
  const runStandalone = (inputPatch: Omit<Extract<ToolEditVideo, { action: "patch"; sourceVideo: RevisionRef }>, "action" | "workId" | "sourceVideo">, passFifth = true) => {
    // 故意带入含 0 和 77 的旧索引，验证 out 参数 Set 复用不会污染第 0 段
    const replaced = passFifth ? new Set<number>([0, 77]) : undefined;
    const implicit = new Set<number>([0, 77]);
    const intent = patchEdit(
      db,
      runtime.production!.blobs,
      editScope,
      { action: "patch", workId: scope.workId, sourceVideo: { artifactId: clip1.artifactId, revisionId: clip1.revisionId }, ...inputPatch },
      replaced,
      implicit,
    );
    const params = intent.operations[0]!.parameters;
    assert.equal(params.assembly, "mixed_concat");
    return { segments: params.segments, replaced: replaced ? [...replaced].sort((a, b) => a - b) : null, implicit: [...implicit].sort((a, b) => a - b) };
  };

  const stImplicit = runStandalone({ pictureReplacements: [{ startMs: 1000, endMs: 2500, source: repRef, preserveOriginalAudio: false }] });
  assert.equal(stImplicit.segments.length, 3);
  assert.deepEqual(stImplicit.replaced, [1]);
  assert.deepEqual(stImplicit.implicit, [1], "standalone 局部替换须与组装一致标出 [1]");

  const stKeep = runStandalone({ originalGain: 0, pictureReplacements: [{ startMs: 1000, endMs: 2500, source: repRef, preserveOriginalAudio: true }] });
  assert.deepEqual(stKeep.implicit, [], "standalone preserveOriginalAudio=true 不得标为隐式");
  assert.equal(stKeep.segments[1]!.kind === "video" ? stKeep.segments[1]!.originalGain : null, 0, "standalone 保原声继承 originalGain=0");

  const stRepZero = runStandalone({ originalGain: 0, pictureReplacements: [{ startMs: 1000, endMs: 2500, source: repRef, preserveOriginalAudio: false, replacementGain: 0 }] });
  assert.deepEqual(stRepZero.implicit, [], "standalone replacementGain=0 不得标为隐式");
  assert.equal(stRepZero.segments[1]!.kind === "video" ? stRepZero.segments[1]!.originalGain : null, 0);

  const stRepHalf = runStandalone({ originalGain: 0, pictureReplacements: [{ startMs: 1000, endMs: 2500, source: repRef, preserveOriginalAudio: false, replacementGain: 0.6 }] });
  assert.deepEqual(stRepHalf.implicit, [], "standalone replacementGain=0.6 属显式非零，不得标为隐式");
  assert.equal(stRepHalf.segments[0]!.kind === "video" ? stRepHalf.segments[0]!.originalGain : null, 0);
  assert.equal(stRepHalf.segments[1]!.kind === "video" ? stRepHalf.segments[1]!.originalGain : null, 0.6);

  const stWholeZero = runStandalone({ originalGain: 0, pictureReplacements: [{ startMs: 1000, endMs: 2500, source: repRef, preserveOriginalAudio: false }] });
  assert.equal(stWholeZero.segments[0]!.kind === "video" ? stWholeZero.segments[0]!.originalGain : null, 0, "standalone 未替段保留显式 originalGain=0");
  assert.equal(stWholeZero.segments[1]!.kind === "video" ? stWholeZero.segments[1]!.originalGain : null, 1, "standalone 替镜实际采用隐式默认增益 1");
  assert.equal(stWholeZero.segments[2]!.kind === "video" ? stWholeZero.segments[2]!.originalGain : null, 0, "standalone 尾段保留显式 originalGain=0");
  assert.deepEqual(stWholeZero.implicit, [1], "standalone 全局 originalGain=0 时省略 replacementGain 的新替段仍须标为隐式 [1]");

  const stAdjMix = runStandalone({
    pictureReplacements: [
      { startMs: 0, endMs: 1000, source: repRef, sourceStartMs: 0, preserveOriginalAudio: false },
      { startMs: 1000, endMs: 2000, source: repRef, sourceStartMs: 1000, preserveOriginalAudio: false, replacementGain: 1 },
    ],
  });
  assert.equal(stAdjMix.segments.length, 3, "standalone 相邻同源连续隐式段与显式 replacementGain=1 段绝不可合并");
  assert.deepEqual(stAdjMix.implicit, [0]);

  const stSameSrcNoFifth = runStandalone({
    pictureReplacements: [{ startMs: 1000, endMs: 2000, source: { artifactId: clip1.artifactId, revisionId: clip1.revisionId }, sourceStartMs: 1000, preserveOriginalAudio: false }],
  }, false);
  assert.equal(stSameSrcNoFifth.segments.length, 3, "standalone 同源连续原保留段与隐式新替段（即使不传第 5 参）绝不可合并");
  assert.deepEqual(stSameSrcNoFifth.implicit, [1]);
});
