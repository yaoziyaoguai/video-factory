import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  fauxAssistantMessage,
  fauxToolCall,
  getCurrentTools,
  getSystemMessageText,
  validateToolArguments,
  type FauxResponseStep,
  type Tool,
} from "@earendil-works/pi-ai";
import {
  getArtifactRow,
  getRevisionRow,
  insertRevision,
} from "../src/server/agent/artifact-store.js";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import {
  emptyReferences,
  insertMessage,
  insertQueuedRequest,
  nextQueueSeq,
  nextSeq,
} from "../src/server/agent/conversation-store.js";
import {
  createWork,
  parseCreationState,
  writeWorkState,
  type WorkRow,
} from "../src/server/agent/creative-work.js";
import {
  assertContinuationToolAllowed,
  enqueueDeliveryQcOnRunTerminal,
  finishContinuationTurn,
  type ContinuationDelegationPayload,
  type ContinuationRow,
} from "../src/server/agent/director/continuation.js";
import { AgentError, AgentToolError } from "../src/server/agent/errors.js";
import type { FinishingQcReceipt } from "../src/server/agent/finishing-qc.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { mixedRenderCatalogEntry } from "../src/server/agent/media-config.js";
import {
  DEFAULT_PROACTIVE_CONTEXT_WINDOW,
  proactiveMemoryBudgetChars,
} from "../src/server/agent/director/work-memory.js";
import { assembleOfflineAgent, defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL } from "../src/server/agent/offline.js";
import { buildAgentSystemPrompt, DEFAULT_RUNTIME_CONTEXT_WINDOW } from "../src/server/agent/pi-runtime.js";
import { buildAgentTools, BusinessTools } from "../src/server/agent/pi-tools.js";
import type { DeliveryQcDefect, DeliveryQcReport } from "../src/server/agent/qc/delivery-qc.js";
import { prepareEditVideoArguments } from "../src/server/agent/render-project-args.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import type { MediaContent, OperationSpec } from "../src/shared/agent/generated/contracts.js";

const FAUX_MODEL_ENTRY = {
  binding: {
    providerId: FAUX_PROVIDER,
    modelId: FAUX_TEXT_MODEL,
    connectionId: "offline-p6-s2",
    configurationRevisionId: "p6-s2-cfg",
  },
  name: "Faux P6 Model",
  kind: "text" as const,
  features: ["chat", "tools"],
  availability: "configured" as const,
  verificationNote: "offline-p6-s2",
  isDefault: true,
};

let runSeq = 0;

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

function makeRequestContext(
  runtime: AgentRuntime,
  owner: string,
  convId: string,
  text: string,
  now: string,
  opts: {
    reqId?: string;
    msgId?: string;
    state?: "running" | "completed";
    targetJson?: string | null;
    stopRequested?: number;
    mediaOutboundPolicy?: "allow_bound_model" | "local_only";
    reuseExistingMessageId?: string;
    commandId?: string;
  } = {},
): RequestContext {
  const reqId = opts.reqId ?? newAgentId("req");
  const msgId = opts.reuseExistingMessageId ?? opts.msgId ?? newAgentId("msg");
  if (!opts.reuseExistingMessageId) {
    insertMessage(runtime.database, now, {
      id: msgId,
      conversationId: convId,
      ownerId: owner,
      requestId: reqId,
      role: "user",
      kind: "chat",
      state: opts.state ?? "running",
      text,
      target: null,
      references: emptyReferences(),
      createdSeq: nextSeq(runtime.database, "messages", convId),
    });
    if (opts.targetJson !== undefined) {
      runtime.database.prepare("UPDATE messages SET target_json = ? WHERE id = ?").run(opts.targetJson, msgId);
    }
  }
  insertQueuedRequest(runtime.database, now, {
    id: reqId,
    conversationId: convId,
    ownerId: owner,
    commandId: opts.commandId ?? `cmd-${reqId}`,
    text,
    target: null,
    skillId: null,
    modelId: FAUX_TEXT_MODEL,
    queueSeq: nextQueueSeq(runtime.database, convId),
    messageId: msgId,
    ...(opts.mediaOutboundPolicy ? { mediaOutboundPolicy: opts.mediaOutboundPolicy } : {}),
  });
  runtime.database.prepare("UPDATE requests SET model_binding_json = ? WHERE id = ?")
    .run(JSON.stringify(FAUX_MODEL_ENTRY.binding), reqId);
  if (opts.targetJson !== undefined) {
    runtime.database.prepare("UPDATE requests SET target_json = ? WHERE id = ?").run(opts.targetJson, reqId);
  }
  runtime.database.prepare(
    "UPDATE requests SET state = ?, execution_epoch = 1, stop_requested = ? WHERE id = ?",
  ).run(opts.state ?? "running", opts.stopRequested ?? 0, reqId);

  return {
    actorId: owner,
    conversationId: convId,
    requestId: reqId,
    executionEpoch: 1,
    target: null,
    toolCallId: `tc-${reqId}`,
    actionSourceMessageId: msgId,
  } as unknown as RequestContext;
}

function buildDeliveryQcReport(params: {
  runId: string;
  checkedAt: string;
  actionableDefects?: DeliveryQcDefect[];
  suggestedInspectTimesMs?: number[];
}): DeliveryQcReport {
  const actionableDefects = params.actionableDefects ?? [];
  const sig = actionableDefects
    .filter(d => d.code !== "subject_identity_review")
    .map(d => `${d.code}:${d.startMs}-${d.endMs}`)
    .sort()
    .join("|");
  return {
    version: 1,
    runId: params.runId,
    checkedAt: params.checkedAt,
    durationMs: 4000,
    defects: actionableDefects,
    actionableDefects,
    blockedDefects: [],
    defectSignature: sig,
    unverifiedChecks: [{ item: "audio_phoneme_audit", reason: "模型未核听实际音频" }],
    verificationBoundary: {
      decodedLocally: true,
      framesSentToModel: false,
      inspectedFrameTimesMs: [],
      audioAuditedByModel: false,
      lipSyncCertified: false,
      canClaimFullyVerified: false,
      note: "本机真实解码核验摘要。",
    },
    suggestedInspectTimesMs: params.suggestedInspectTimesMs ?? [1000, 2500],
    summary: actionableDefects.length > 0 ? actionableDefects.map(d => d.message).join("；") : "解码核验通过",
  };
}

function seedCutVersion(
  runtime: AgentRuntime,
  params: {
    owner: string;
    convId: string;
    workId: string;
    sourceRequestId: string;
    sourceMessageId: string;
    artifactId: string;
    runId: string;
    title: string;
    now: string;
    runState?: "succeeded" | "failed";
    remixOfRunId?: string | null;
    actionableDefects?: DeliveryQcDefect[];
    withQcReceipt?: boolean;
    bindDraftToWork?: boolean;
    payloadTag: string;
  },
): { revisionId: string; revisionNumber: number; blobId: string; digest: string; attemptId: string } {
  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const runState = params.runState ?? "succeeded";
  const blob = blobs.persist(
    params.owner,
    params.convId,
    Buffer.from(`synthetic-video:${params.payloadTag}:${params.runId}`),
    "video/mp4",
    4000,
  );

  if (!getArtifactRow(db, params.owner, params.artifactId)) {
    db.prepare(
      `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'video', ?, NULL, 0, ?, ?, ?)`,
    ).run(params.artifactId, params.convId, params.owner, params.title, params.workId, nextSeq(db, "artifacts", params.convId), params.now, params.now);
  }
  const artRow = getArtifactRow(db, params.owner, params.artifactId)!;
  const content: MediaContent = {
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
    scope: "P6 版本择优测试",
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
    ++runSeq,
    params.now,
    params.now,
    params.sourceRequestId,
    params.remixOfRunId ?? null,
  );

  const rev = insertRevision(
    db,
    params.now,
    artRow,
    artRow.head_revision_id,
    { title: params.title, kind: "video", content },
    null,
    "production_output",
    null,
    params.runId,
  );

  const attemptId = `att-${params.runId}`;
  db.prepare(
    `INSERT INTO production_operations(run_id, id, spec_json, state, output_blob_id, output_revision_id)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(params.runId, opId, canonicalJson(opSpec), runState === "succeeded" ? "succeeded" : "failed", blob.id, rev.id);
  db.prepare(
    `INSERT INTO production_attempts(id, run_id, operation_id, ordinal, request_identity, phase, state, reserve_minor)
     VALUES (?, ?, ?, 1, ?, 'observed', ?, 0)`,
  ).run(attemptId, params.runId, opId, `req-${attemptId}`, runState === "succeeded" ? "succeeded" : "failed");

  if (runState === "succeeded" && params.withQcReceipt !== false) {
    const receipt: FinishingQcReceipt = {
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
      }),
    };
    db.prepare(
      `INSERT INTO production_attempt_outputs(attempt_id, provider_task_id, blob_id, digest, exit_code, exit_kind, detail, created_at, updated_at)
       VALUES (?, NULL, ?, ?, 0, 'completed', ?, ?, ?)`,
    ).run(attemptId, blob.id, blob.digest, JSON.stringify(receipt), params.now, params.now);
  }

  if (params.bindDraftToWork !== false) {
    const workRow = db.prepare("SELECT * FROM works WHERE id = ?").get(params.workId) as WorkRow;
    const state = parseCreationState(workRow);
    const source = { kind: "artifact_revision" as const, artifactId: params.artifactId, revisionId: rev.id, digest: rev.digest };
    let group = state.groups.find(g => g.id === "grp-video-main");
    if (!group) {
      group = {
        id: "grp-video-main",
        title: "成片草稿",
        revision: 1,
        nextIntent: null,
        items: [{
          id: "item-video-main",
          label: "横屏精剪版",
          role: "video",
          required: true,
          draft: source,
          approved: null,
          confirmationId: null,
          approvedAt: null,
        }],
      };
      state.groups.push(group);
    } else {
      group.items[0]!.draft = source;
      group.revision += 1;
    }
    writeWorkState(db, params.now, workRow, state);
  }

  return {
    revisionId: rev.id,
    revisionNumber: rev.revision_number,
    blobId: blob.id,
    digest: rev.digest,
    attemptId,
  };
}

describe("S25-P6-S2-A1: 契约、insertRevision 唯一索引修复与 select_revision 零重渲版本择优", () => {
  test("契约 Schema 与 prepareEditVideoArguments 透传：支持 ToolReadArtifact.viewMode 与 ToolEditVideo.select_revision", () => {
    const defs = buildAgentTools({ current: null }, Object.create(BusinessTools.prototype) as BusinessTools);
    const readTool = defs.find(d => d.name === "read_artifact")!;
    const editTool = defs.find(d => d.name === "edit_video")!;

    const validRead = validateToolArguments(
      { name: readTool.name, description: readTool.description, parameters: readTool.parameters } as Tool,
      { type: "toolCall", id: "tc-r", name: readTool.name, arguments: { artifactId: "art_1", revisionId: "rev_1", viewMode: "storyboard" } },
    ) as { viewMode?: string };
    assert.equal(validRead.viewMode, "storyboard");
    assert.throws(() =>
      validateToolArguments(
        { name: readTool.name, description: readTool.description, parameters: readTool.parameters } as Tool,
        { type: "toolCall", id: "tc-r-bad", name: readTool.name, arguments: { artifactId: "art_1", revisionId: "rev_1", viewMode: "invalid" } },
      ),
    );

    const selectRaw = {
      action: "select_revision",
      workId: "work_1",
      artifactId: "art_1",
      revisionId: "rev_3",
      reason: "v4 补丁裁丢人物胸牌，选回综合质量更优的 v3",
    };
    assert.equal(prepareEditVideoArguments(selectRaw), selectRaw, "select_revision 参数应原样透传不被改写");
    const validSelect = validateToolArguments(
      { name: editTool.name, description: editTool.description, parameters: editTool.parameters } as Tool,
      { type: "toolCall", id: "tc-s", name: editTool.name, arguments: selectRaw },
    ) as { action: string; revisionId: string };
    assert.equal(validSelect.action, "select_revision");
    assert.equal(validSelect.revisionId, "rev_3");
  });

  test("正例 1：v1->v2->v3->v4 后 select_revision(v3) 切回头指针与草稿、全量保留历史修订，且后续 insertRevision 递增为 v5 不炸唯一索引", async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-s25-p6-sel-1-"));
    let tick = Date.parse("2026-12-23T11:00:00.000Z");
    const clock = () => { tick += 1000; return new Date(tick).toISOString(); };
    const runtime = await createOfflineRuntime(dir, clock);
    t.after(async () => {
      await runtime.close();
      await rm(dir, { recursive: true, force: true });
    });

    const owner = "owner-p6-1";
    const convId = runtime.service.createConversation(owner, { commandId: "cmd-conv-1", title: "版本择优" }).conversation.id;
    const work = createWork(runtime.database, clock(), { ownerId: owner, conversationId: convId }, "星辰智造产品片");
    const ctx = makeRequestContext(runtime, owner, convId, "请把综合质量更优的 v3 设为当前成片版本。", clock());

    const artId = "art-cut-main";
    const v1 = seedCutVersion(runtime, { owner, convId, workId: work.id, sourceRequestId: ctx.requestId, sourceMessageId: ctx.actionSourceMessageId, artifactId: artId, runId: "run-v1", title: "成片", now: clock(), payloadTag: "v1" });
    const v2 = seedCutVersion(runtime, { owner, convId, workId: work.id, sourceRequestId: ctx.requestId, sourceMessageId: ctx.actionSourceMessageId, artifactId: artId, runId: "run-v2", title: "成片", now: clock(), remixOfRunId: "run-v1", payloadTag: "v2" });
    const v3 = seedCutVersion(runtime, { owner, convId, workId: work.id, sourceRequestId: ctx.requestId, sourceMessageId: ctx.actionSourceMessageId, artifactId: artId, runId: "run-v3", title: "成片", now: clock(), remixOfRunId: "run-v2", payloadTag: "v3" });
    const v4 = seedCutVersion(runtime, { owner, convId, workId: work.id, sourceRequestId: ctx.requestId, sourceMessageId: ctx.actionSourceMessageId, artifactId: artId, runId: "run-v4", title: "成片", now: clock(), remixOfRunId: "run-v3", payloadTag: "v4" });
    assert.equal(v4.revisionNumber, 4);

    const beforeEventSeq = (runtime.database.prepare("SELECT COALESCE(MAX(seq), 0) FROM events WHERE conversation_id = ?").pluck().get(convId) as number);
    const workRevBefore = (runtime.database.prepare("SELECT revision FROM works WHERE id = ?").pluck().get(work.id) as number);

    const tools = new BusinessTools(
      runtime.database,
      clock,
      () => ({ "render:mixed_concat": mixedRenderCatalogEntry() }),
      undefined,
      runtime.production!.blobs,
      undefined,
      runtime.production,
    );

    const res = await tools.editVideo(ctx, {
      action: "select_revision",
      workId: work.id,
      artifactId: artId,
      revisionId: v3.revisionId,
      reason: "v4 补丁画面裁切过多，选回综合质量更优的 v3",
    }) as {
      action: string;
      artifactId: string;
      selectedRevisionId: string;
      selectedRevisionNumber: number;
      previousRevisionId: string | null;
      runId: string | null;
      workId: string | null;
      preservedRevisionIds: string[];
    };

    assert.equal(res.action, "select_revision");
    assert.equal(res.selectedRevisionId, v3.revisionId);
    assert.equal(res.selectedRevisionNumber, 3);
    assert.equal(res.previousRevisionId, v4.revisionId);
    assert.equal(res.runId, "run-v3");
    assert.equal(res.workId, work.id);
    assert.deepEqual(res.preservedRevisionIds, [v1.revisionId, v2.revisionId, v3.revisionId, v4.revisionId]);

    // 1) artifacts 头指针已原子切回 v3
    const headArt = getArtifactRow(runtime.database, owner, artId)!;
    assert.equal(headArt.head_revision_id, v3.revisionId);
    assert.equal(headArt.head_revision_number, 3);

    // 2) works 未认可草稿指针同步切回 v3，且发射了 work.changed 与 artifact.delivered(quiet) 事件
    const workAfter = runtime.database.prepare("SELECT * FROM works WHERE id = ?").get(work.id) as WorkRow;
    assert.equal(workAfter.revision, workRevBefore + 1);
    const stateAfter = parseCreationState(workAfter);
    const draftRef = stateAfter.groups[0]!.items[0]!.draft;
    assert.equal(draftRef?.kind, "artifact_revision");
    assert.equal(draftRef.revisionId, v3.revisionId);

    const emittedEvents = runtime.database.prepare(
      "SELECT kind, entity_id, entity_version, notification FROM events WHERE conversation_id = ? AND seq > ? ORDER BY seq ASC",
    ).all(convId, beforeEventSeq) as Array<{ kind: string; entity_id: string; entity_version: number; notification: string }>;
    assert.ok(emittedEvents.some(e => e.kind === "work.changed" && e.entity_id === work.id && e.entity_version === workAfter.revision));
    assert.ok(emittedEvents.some(e => e.kind === "artifact.delivered" && e.entity_id === artId && e.entity_version === 3 && e.notification === "quiet"));

    // 3) v1..v4 共 4 条 artifact_revisions 与物理 blob 100% 完好可读取
    const revCount = runtime.database.prepare("SELECT COUNT(*) FROM artifact_revisions WHERE artifact_id = ?").pluck().get(artId) as number;
    assert.equal(revCount, 4);
    for (const v of [v1, v2, v3, v4]) {
      assert.ok(getRevisionRow(runtime.database, artId, v.revisionId));
      const blobRow = runtime.production!.blobs.get(owner, v.blobId);
      assert.equal(blobRow.id, v.blobId);
    }

    // 4) 选回 v3 后再次 insertRevision 生成新版 -> 自然递增为 v5，绝不触发 UNIQUE(artifact_id, revision_number) 报错！
    const blobV5 = runtime.production!.blobs.persist(owner, convId, Buffer.from("synthetic-video:v5"), "video/mp4", 4000);
    const v5 = insertRevision(
      runtime.database,
      clock(),
      getArtifactRow(runtime.database, owner, artId)!,
      v3.revisionId,
      { title: "成片", kind: "video", content: { format: "media", blobId: blobV5.id, mimeType: "video/mp4", durationMs: 4000 } },
      null,
      "production_output",
      null,
      null,
    );
    assert.equal(v5.revision_number, 5, "从 v4 选回 v3 后再写入新版必须自然递增为 v5");
    assert.equal(
      runtime.database.prepare("SELECT COUNT(*) FROM artifact_revisions WHERE artifact_id = ?").pluck().get(artId),
      5,
    );
  });

  test("正例 2：delivery_qc 放行父成片 v3 对比、拦截无关原片 rawOut、select_revision 原子同步 latestReport 且 finishContinuationTurn 正常 verified_with_frames 收尾", async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-s25-p6-sel-2-"));
    let tick = Date.parse("2026-12-23T12:00:00.000Z");
    const clock = () => { tick += 1000; return new Date(tick).toISOString(); };
    const runtime = await createOfflineRuntime(dir, clock);
    t.after(async () => {
      await runtime.close();
      await rm(dir, { recursive: true, force: true });
    });

    const owner = "owner-p6-2";
    const convId = runtime.service.createConversation(owner, { commandId: "cmd-conv-2", title: "QC 退步回退" }).conversation.id;
    const work = createWork(runtime.database, clock(), { ownerId: owner, conversationId: convId }, "星辰智造精剪");
    const srcCtx = makeRequestContext(runtime, owner, convId, "请剪好这条短片并看画面核对无误后直接交付。", clock(), { state: "completed" });
    const srcMsgSeq = runtime.database.prepare("SELECT created_seq FROM messages WHERE id = ?").pluck().get(srcCtx.actionSourceMessageId) as number;

    // 无关上游原片 rawOut（不同 artifactId，不在 allowedRevisionIds 中）
    const rawBlob = runtime.production!.blobs.persist(owner, convId, Buffer.from("raw-clip-unrelated"), "video/mp4", 4000);
    runtime.database.prepare(
      `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
       VALUES ('art-raw-unrelated', ?, ?, '上游无关原片', 'video', ?, NULL, 0, ?, ?, ?)`,
    ).run(convId, owner, work.id, nextSeq(runtime.database, "artifacts", convId), clock(), clock());
    const rawRev = insertRevision(
      runtime.database,
      clock(),
      getArtifactRow(runtime.database, owner, "art-raw-unrelated")!,
      null,
      { title: "上游无关原片", kind: "video", content: { format: "media", blobId: rawBlob.id, mimeType: "video/mp4", durationMs: 4000 } },
      null,
      "user_upload",
    );

    // 同一交付成片构件 art-cut-qc：前置 v1/v2 后，v3（实测无缺陷且已核验真帧）经 remix_of_run_id 补丁生成 v4（出现构图退步）
    const artId = "art-cut-qc";
    seedCutVersion(runtime, {
      owner, convId, workId: work.id, sourceRequestId: srcCtx.requestId, sourceMessageId: srcCtx.actionSourceMessageId,
      artifactId: artId, runId: "run-qc-v1", title: "精剪成片", now: clock(), actionableDefects: [], payloadTag: "qc-v1",
    });
    seedCutVersion(runtime, {
      owner, convId, workId: work.id, sourceRequestId: srcCtx.requestId, sourceMessageId: srcCtx.actionSourceMessageId,
      artifactId: artId, runId: "run-qc-v2", title: "精剪成片", now: clock(), remixOfRunId: "run-qc-v1", actionableDefects: [], payloadTag: "qc-v2",
    });
    const v3 = seedCutVersion(runtime, {
      owner, convId, workId: work.id, sourceRequestId: srcCtx.requestId, sourceMessageId: srcCtx.actionSourceMessageId,
      artifactId: artId, runId: "run-qc-v3", title: "精剪成片", now: clock(), remixOfRunId: "run-qc-v2", actionableDefects: [], payloadTag: "qc-v3",
    });
    const v4 = seedCutVersion(runtime, {
      owner, convId, workId: work.id, sourceRequestId: srcCtx.requestId, sourceMessageId: srcCtx.actionSourceMessageId,
      artifactId: artId, runId: "run-qc-v4", title: "精剪成片", now: clock(), remixOfRunId: "run-qc-v3",
      actionableDefects: [{
        code: "jump_cut",
        severity: "warning",
        confidence: "medium",
        fixability: "free_patch",
        startMs: 1200,
        endMs: 1800,
        shotIndex: 1,
        segmentId: "seg-1",
        message: "局部构图裁切导致切点跳变",
        evidence: "jump_cut_detected",
      }],
      payloadTag: "qc-v4",
    });
    assert.equal(v3.revisionNumber, 3);
    assert.equal(v4.revisionNumber, 4);

    // 建立活跃 delivery_qc 接续（当前指向 v4，runHistory 含 v3 与 v4，且 v3 已完成真帧核验）
    const contId = "cont-qc-p6-v4";
    const propId = "prop-qc-p6-v4";
    const propNow = clock();
    runtime.database.prepare(
      `INSERT INTO proposals(id, conversation_id, owner_id, digest, spec_json, state, price_disclosure, expires_at, accepted_run_id, revision, created_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, '{}', 'accepted', '0', ?, 'run-qc-v3', 1, ?, ?, ?)`,
    ).run(propId, convId, owner, digestOf({ propId }), propNow, nextSeq(runtime.database, "proposals", convId), propNow, propNow);
    const contCtx = makeRequestContext(runtime, owner, convId, "交付前复查", clock(), {
      reqId: "req-qc-turn-v4",
      reuseExistingMessageId: srcCtx.actionSourceMessageId,
      commandId: `cont-qc:${contId}:run-qc-v4`,
    });
    const v4Report = buildDeliveryQcReport({
      runId: "run-qc-v4",
      checkedAt: clock(),
      actionableDefects: [{
        code: "jump_cut",
        severity: "warning",
        confidence: "medium",
        fixability: "free_patch",
        startMs: 1200,
        endMs: 1800,
        shotIndex: 1,
        segmentId: "seg-1",
        message: "局部构图裁切导致切点跳变",
        evidence: "jump_cut_detected",
      }],
    });
    const delegation: ContinuationDelegationPayload = {
      originalText: "请剪好这条短片并看画面核对无误后直接交付。",
      targetDurationSeconds: null,
      proposalTitle: "精剪成片",
      proposalPurpose: "draft",
      sources: [],
      allowedRevisionIds: [],
      allowedBlobIds: [],
      localQcRootRunId: "run-qc-v3",
      deliveryQc: {
        active: true,
        phase: "reviewing",
        mode: "fix_defects",
        round: 1,
        currentRunId: "run-qc-v4",
        currentArtifactId: artId,
        currentRevisionId: v4.revisionId,
        currentRevisionNumber: 4,
        latestReport: v4Report,
        checkedRunIds: ["run-qc-v3", "run-qc-v4"],
        seenDefectSignatures: ["jump_cut:1200"],
        lastUsableVersion: null,
        attemptedPatchFingerprints: [],
        visualInspectedRunIds: ["run-qc-v3"],
        inspectedFrameTimesByRun: { "run-qc-v3": [1000, 2500] },
        receivedRevisionByRun: { "run-qc-v3": v3.revisionId },
        lastPatchedDefectRanges: [{ startMs: 1200, endMs: 1800 }],
        runHistory: [
          {
            runId: "run-qc-v3",
            artifactId: artId,
            revisionId: v3.revisionId,
            revisionNumber: 3,
            defectSignature: "",
            actionableCount: 0,
            blockingCount: 0,
            usable: true,
            checkedAt: clock(),
          },
          {
            runId: "run-qc-v4",
            artifactId: artId,
            revisionId: v4.revisionId,
            revisionNumber: 4,
            defectSignature: "jump_cut:1200",
            actionableCount: 1,
            blockingCount: 0,
            usable: true,
            checkedAt: clock(),
          },
        ],
      },
    };
    const contNow = clock();
    runtime.database.prepare(
      `INSERT INTO director_continuations(
         id, owner_id, conversation_id, work_id, source_request_id, source_message_id, source_message_seq,
         proposal_id, run_id, authorization_action_id, continuation_request_id, delivery_run_id,
         state, attempt_count, max_attempts, delegation_json, cancel_reason, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'run-qc-v3', NULL, ?, 'run-qc-v4', 'running', 1, 2, ?, NULL, ?, ?)`,
    ).run(contId, owner, convId, work.id, srcCtx.requestId, srcCtx.actionSourceMessageId, srcMsgSeq, propId, contCtx.requestId, canonicalJson(delegation), contNow, contNow);

    // 1) delivery_qc 放行同构件父成片 read_artifact(v3) 供改前/改后对比，同时严拦不同构件的无关原片 rawOut
    assert.doesNotThrow(() =>
      assertContinuationToolAllowed(runtime.database, contCtx.requestId, "read_artifact", {
        artifactId: artId,
        revisionId: v3.revisionId,
      }),
    );
    assert.throws(
      () => assertContinuationToolAllowed(runtime.database, contCtx.requestId, "read_artifact", {
        artifactId: "art-raw-unrelated",
        revisionId: rawRev.id,
      }),
      (err: unknown) => err instanceof AgentToolError && err.code === "AUTHORIZATION_REQUIRED",
      "不同 artifactId 的上游无关原片必须继续被拦截",
    );

    // 2) 调用 edit_video(action="select_revision", artifactId, revisionId: v3) 原子回退头指针与 deliveryQc 状态
    const tools = new BusinessTools(
      runtime.database,
      clock,
      () => ({ "render:mixed_concat": mixedRenderCatalogEntry() }),
      undefined,
      runtime.production!.blobs,
      undefined,
      runtime.production,
    );
    await tools.editVideo(contCtx, {
      action: "select_revision",
      artifactId: artId,
      revisionId: v3.revisionId,
      reason: "v4 裁切主体关键标识导致整体退步，恢复综合质量更优的 v3",
    });

    const syncedCont = runtime.database.prepare("SELECT * FROM director_continuations WHERE id = ?").get(contId) as ContinuationRow;
    const syncedDel = JSON.parse(syncedCont.delegation_json) as ContinuationDelegationPayload;
    assert.equal(syncedCont.delivery_run_id, "run-qc-v3");
    assert.equal(syncedDel.deliveryQc?.currentRunId, "run-qc-v3");
    assert.equal(syncedDel.deliveryQc?.currentRevisionId, v3.revisionId);
    assert.equal(syncedDel.deliveryQc?.currentRevisionNumber, 3);
    assert.equal(syncedDel.deliveryQc?.latestReport?.runId, "run-qc-v3", "latestReport 必须原子同步回 v3 的实测报告");
    assert.deepEqual(syncedDel.deliveryQc?.visualInspectedRunIds, ["run-qc-v3"], "保留 v3 既有真实看帧记录");
    assert.equal(getArtifactRow(runtime.database, owner, artId)?.head_revision_id, v3.revisionId);

    // 3) finishContinuationTurn 正常验收通过并完成 completed 收尾（零 missing_qc_report 报错！）
    finishContinuationTurn(runtime.database, clock(), contCtx.requestId, "completed");
    const finishedCont = runtime.database.prepare("SELECT * FROM director_continuations WHERE id = ?").get(contId) as ContinuationRow;
    const finishedDel = JSON.parse(finishedCont.delegation_json) as ContinuationDelegationPayload;
    assert.equal(finishedCont.state, "completed");
    assert.equal(finishedDel.deliveryQc?.phase, "done");
    assert.equal(finishedDel.deliveryQc?.status, "verified_with_frames");
    assert.equal(finishedDel.deliveryQc?.stopReason, undefined, `不应出现 missing_qc_report 等停止原因: ${finishedDel.deliveryQc?.stopReason}`);

    // 4) 附带核实 enqueueDeliveryQcOnRunTerminal 在存在父修订时自动在提示词注入 parentRevisionId 与 select_revision 指引
    const convPrompt = runtime.service.createConversation(owner, { commandId: "cmd-conv-prompt", title: "父修订提示" }).conversation.id;
    const workPrompt = createWork(runtime.database, clock(), { ownerId: owner, conversationId: convPrompt }, "父修订对比作品");
    const promptSrc = makeRequestContext(runtime, owner, convPrompt, "请剪辑并看画面核对无误后直接交付。", clock(), { state: "completed" });
    const pV1 = seedCutVersion(runtime, {
      owner, convId: convPrompt, workId: workPrompt.id, sourceRequestId: promptSrc.requestId, sourceMessageId: promptSrc.actionSourceMessageId,
      artifactId: "art-prompt-cut", runId: "run-p-v1", title: "父修订测试成片", now: clock(),
      actionableDefects: [{
        code: "jump_cut", severity: "warning", confidence: "medium", fixability: "free_patch",
        startMs: 500, endMs: 900, shotIndex: 1, segmentId: "seg-1", message: "首版跳剪告警", evidence: "jump_cut_detected",
      }],
      payloadTag: "p-v1",
    });
    const runPV1 = runtime.database.prepare("SELECT * FROM production_runs WHERE id = 'run-p-v1'").get() as import("../src/server/agent/production-store.js").RunRow;
    enqueueDeliveryQcOnRunTerminal(runtime.database, clock(), runPV1, [{ artifactId: "art-prompt-cut", revisionId: pV1.revisionId }]);
    const pV2 = seedCutVersion(runtime, {
      owner, convId: convPrompt, workId: workPrompt.id, sourceRequestId: promptSrc.requestId, sourceMessageId: promptSrc.actionSourceMessageId,
      artifactId: "art-prompt-cut", runId: "run-p-v2", title: "父修订测试成片", now: clock(), remixOfRunId: "run-p-v1",
      actionableDefects: [],
      payloadTag: "p-v2",
    });
    const runPV2 = runtime.database.prepare("SELECT * FROM production_runs WHERE id = 'run-p-v2'").get() as import("../src/server/agent/production-store.js").RunRow;
    const enq2 = enqueueDeliveryQcOnRunTerminal(runtime.database, clock(), runPV2, [{ artifactId: "art-prompt-cut", revisionId: pV2.revisionId }]);
    assert.ok(enq2.enqueued, "补丁版应排入最终有权帧复查回合");
    const qcReqText = runtime.database.prepare("SELECT text FROM requests WHERE id = ?").pluck().get(enq2.enqueued!.requestId) as string;
    assert.ok(qcReqText.includes(pV1.revisionId), "复查提示应附带同构件父成片 parentRevisionId");
    assert.ok(qcReqText.includes('viewMode="storyboard"'), "复查提示应引导故事板通览");
    assert.ok(qcReqText.includes('action="select_revision"'), "复查提示应引导整体退步时择优恢复父修订");
  });

  test("反例全拦截：已认可锁定、pendingPatchRunId 互斥、缺实测 QC 报告原子回滚、跨作品/跨构件/失败运行/非视频及受限回合拦截", async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-s25-p6-sel-neg-"));
    let tick = Date.parse("2026-12-23T13:00:00.000Z");
    const clock = () => { tick += 1000; return new Date(tick).toISOString(); };
    const runtime = await createOfflineRuntime(dir, clock);
    t.after(async () => {
      await runtime.close();
      await rm(dir, { recursive: true, force: true });
    });

    const owner = "owner-p6-neg";
    const convId = runtime.service.createConversation(owner, { commandId: "cmd-conv-neg", title: "反例拦截" }).conversation.id;
    const workA = createWork(runtime.database, clock(), { ownerId: owner, conversationId: convId }, "作品甲");
    const workB = createWork(runtime.database, clock(), { ownerId: owner, conversationId: convId }, "作品乙");
    const ctx = makeRequestContext(runtime, owner, convId, "请切换成片修订。", clock());

    const artId = "art-neg-cut";
    const v3 = seedCutVersion(runtime, { owner, convId, workId: workA.id, sourceRequestId: ctx.requestId, sourceMessageId: ctx.actionSourceMessageId, artifactId: artId, runId: "run-neg-v3", title: "甲成片", now: clock(), payloadTag: "neg-v3" });
    const v4 = seedCutVersion(runtime, { owner, convId, workId: workA.id, sourceRequestId: ctx.requestId, sourceMessageId: ctx.actionSourceMessageId, artifactId: artId, runId: "run-neg-v4", title: "甲成片", now: clock(), remixOfRunId: "run-neg-v3", payloadTag: "neg-v4" });
    const vFail = seedCutVersion(runtime, { owner, convId, workId: workA.id, sourceRequestId: ctx.requestId, sourceMessageId: ctx.actionSourceMessageId, artifactId: artId, runId: "run-neg-fail", title: "甲成片", now: clock(), runState: "failed", bindDraftToWork: false, payloadTag: "neg-fail" });
    // 将头指针恢复为 v4 以便验证后续不变性
    runtime.database.prepare("UPDATE artifacts SET head_revision_id = ?, head_revision_number = 2 WHERE id = ?").run(v4.revisionId, artId);

    const tools = new BusinessTools(
      runtime.database,
      clock,
      () => ({ "render:mixed_concat": mixedRenderCatalogEntry() }),
      undefined,
      runtime.production!.blobs,
      undefined,
      runtime.production,
    );

    // 1) 跨作品调用 -> TARGET_SCOPE_MISMATCH
    await assert.rejects(
      () => tools.editVideo(ctx, { action: "select_revision", workId: workB.id, artifactId: artId, revisionId: v3.revisionId }),
      (err: unknown) => err instanceof AgentError && err.code === "TARGET_SCOPE_MISMATCH",
    );

    // 2) 指向失败运行的修订 -> INVALID_INPUT
    await assert.rejects(
      () => tools.editVideo(ctx, { action: "select_revision", workId: workA.id, artifactId: artId, revisionId: vFail.revisionId }),
      (err: unknown) => err instanceof AgentError && err.code === "INVALID_INPUT",
    );

    // 3) 非视频构件（script）-> INVALID_INPUT
    runtime.database.prepare(
      `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
       VALUES ('art-script-1', ?, ?, '脚本文稿', 'script', ?, NULL, 0, ?, ?, ?)`,
    ).run(convId, owner, workA.id, nextSeq(runtime.database, "artifacts", convId), clock(), clock());
    const scriptRev = insertRevision(
      runtime.database,
      clock(),
      getArtifactRow(runtime.database, owner, "art-script-1")!,
      null,
      { title: "脚本文稿", kind: "script", content: { format: "markdown", text: "测试脚本" } },
      null,
      "delivered",
    );
    await assert.rejects(
      () => tools.editVideo(ctx, { action: "select_revision", workId: workA.id, artifactId: "art-script-1", revisionId: scriptRev.id }),
      (err: unknown) => err instanceof AgentError && err.code === "INVALID_INPUT",
    );

    // 4) 普通回合对非视频调用 viewMode="storyboard" -> INVALID_INPUT
    await assert.rejects(
      () => tools.readArtifact(ctx, { artifactId: "art-script-1", revisionId: scriptRev.id, viewMode: "storyboard" }),
      (err: unknown) => err instanceof AgentToolError && err.code === "INVALID_INPUT",
    );

    // 5) local_only 隐私模式下 presentStoryboardArtifactMedia 不外发任何图像块（0 image blocks）
    const localOnlyCtx = makeRequestContext(runtime, owner, convId, "请只本地处理", clock(), { mediaOutboundPolicy: "local_only" });
    const sbLocal = await tools.presentStoryboardArtifactMedia(
      localOnlyCtx,
      {
        artifactId: artId,
        revisionId: v4.revisionId,
        revisionNumber: 2,
        baseRevisionId: v3.revisionId,
        requestId: null,
        runId: "run-neg-v4",
        digest: v4.digest,
        content: { format: "media", blobId: v4.blobId, mimeType: "video/mp4", durationMs: 4000 },
        createdAt: clock(),
      },
      { isContinuation: false },
    );
    assert.equal(sbLocal.sentImages, false);
    assert.equal(sbLocal.blocks.some(b => b.type === "image"), false);

    // 6) 普通回合授权事实受限/禁止修改（触发 assertTurnAllowsLocalEdit -> AUTHORIZATION_REQUIRED）
    const blockedCtx = makeRequestContext(runtime, owner, convId, "只看画面先别改", clock(), { targetJson: "{corrupt" });
    await assert.rejects(
      () => tools.editVideo(blockedCtx, { action: "select_revision", workId: workA.id, artifactId: artId, revisionId: v3.revisionId }),
      (err: unknown) => err instanceof AgentToolError && err.code === "AUTHORIZATION_REQUIRED",
    );

    // 7) delivery_qc：在途 pendingPatchRunId -> RUN_BUSY；跨构件 -> TARGET_SCOPE_MISMATCH；缺实测 QC 报告 -> 整体回滚头指针不变
    const qcConv = runtime.service.createConversation(owner, { commandId: "cmd-conv-qc-neg", title: "QC 反例" }).conversation.id;
    const qcWork = createWork(runtime.database, clock(), { ownerId: owner, conversationId: qcConv }, "QC 反例作品");
    const qcSrc = makeRequestContext(runtime, owner, qcConv, "请自动质检交付。", clock(), { state: "completed" });
    const qcSrcSeq = runtime.database.prepare("SELECT created_seq FROM messages WHERE id = ?").pluck().get(qcSrc.actionSourceMessageId) as number;
    const qcVNoReceipt = seedCutVersion(runtime, {
      owner, convId: qcConv, workId: qcWork.id, sourceRequestId: qcSrc.requestId, sourceMessageId: qcSrc.actionSourceMessageId,
      artifactId: "art-qc-neg", runId: "run-qc-noreceipt", title: "无收据旧版", now: clock(), withQcReceipt: false, payloadTag: "qc-noreceipt",
    });
    const qcVCur = seedCutVersion(runtime, {
      owner, convId: qcConv, workId: qcWork.id, sourceRequestId: qcSrc.requestId, sourceMessageId: qcSrc.actionSourceMessageId,
      artifactId: "art-qc-neg", runId: "run-qc-cur", title: "当前版", now: clock(), remixOfRunId: "run-qc-noreceipt", payloadTag: "qc-cur",
    });
    const qcPropId = "prop-qc-neg-p6";
    const qcPropNow = clock();
    runtime.database.prepare(
      `INSERT INTO proposals(id, conversation_id, owner_id, digest, spec_json, state, price_disclosure, expires_at, accepted_run_id, revision, created_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, '{}', 'accepted', '0', ?, 'run-qc-noreceipt', 1, ?, ?, ?)`,
    ).run(qcPropId, qcConv, owner, digestOf({ qcPropId }), qcPropNow, nextSeq(runtime.database, "proposals", qcConv), qcPropNow, qcPropNow);
    const qcCtx = makeRequestContext(runtime, owner, qcConv, "QC 复查", clock(), {
      reqId: "req-qc-neg-turn",
      reuseExistingMessageId: qcSrc.actionSourceMessageId,
      commandId: "cont-qc:cont-qc-neg-p6:run-qc-cur",
    });
    const makeQcDelegation = (pendingPatchRunId: string | null): ContinuationDelegationPayload => ({
      originalText: "请自动质检交付。",
      targetDurationSeconds: null,
      proposalTitle: "QC 反例作品",
      proposalPurpose: "draft",
      sources: [],
      allowedRevisionIds: [],
      allowedBlobIds: [],
      localQcRootRunId: "run-qc-noreceipt",
      deliveryQc: {
        active: true,
        phase: "reviewing",
        mode: "fix_defects",
        round: 1,
        currentRunId: "run-qc-cur",
        currentArtifactId: "art-qc-neg",
        currentRevisionId: qcVCur.revisionId,
        currentRevisionNumber: 2,
        pendingPatchRunId,
        latestReport: buildDeliveryQcReport({ runId: "run-qc-cur", checkedAt: clock() }),
        checkedRunIds: ["run-qc-noreceipt", "run-qc-cur"],
        seenDefectSignatures: [],
        lastUsableVersion: null,
        attemptedPatchFingerprints: [],
        runHistory: [],
      },
    });
    const qcNow = clock();
    runtime.database.prepare(
      `INSERT INTO director_continuations(
         id, owner_id, conversation_id, work_id, source_request_id, source_message_id, source_message_seq,
         proposal_id, run_id, authorization_action_id, continuation_request_id, delivery_run_id,
         state, attempt_count, max_attempts, delegation_json, cancel_reason, created_at, updated_at
       ) VALUES ('cont-qc-neg-p6', ?, ?, ?, ?, ?, ?, ?, 'run-qc-noreceipt', NULL, ?, 'run-qc-cur', 'running', 1, 2, ?, NULL, ?, ?)`,
    ).run(owner, qcConv, qcWork.id, qcSrc.requestId, qcSrc.actionSourceMessageId, qcSrcSeq, qcPropId, qcCtx.requestId, canonicalJson(makeQcDelegation("run-in-flight-patch")), qcNow, qcNow);

    // 7a) pendingPatchRunId 非空 -> RUN_BUSY
    await assert.rejects(
      () => tools.editVideo(qcCtx, { action: "select_revision", artifactId: "art-qc-neg", revisionId: qcVNoReceipt.revisionId }),
      (err: unknown) => err instanceof AgentToolError && err.code === "RUN_BUSY",
    );

    // 7b) 清空 pendingPatchRunId 后：跨构件 -> TARGET_SCOPE_MISMATCH
    runtime.database.prepare("UPDATE director_continuations SET delegation_json = ? WHERE id = 'cont-qc-neg-p6'")
      .run(canonicalJson(makeQcDelegation(null)));
    await assert.rejects(
      () => tools.editVideo(qcCtx, { action: "select_revision", artifactId: "art-other", revisionId: qcVNoReceipt.revisionId }),
      (err: unknown) => err instanceof AgentToolError && err.code === "TARGET_SCOPE_MISMATCH",
    );

    // 7c) 目标历史运行缺有效实测 QC 报告 -> 抛 INVALID_INPUT 且事务完整回滚（artifacts.head_revision_id 仍保持 qcVCur！）
    await assert.rejects(
      () => tools.editVideo(qcCtx, { action: "select_revision", artifactId: "art-qc-neg", revisionId: qcVNoReceipt.revisionId }),
      (err: unknown) => err instanceof AgentToolError && err.code === "INVALID_INPUT",
    );
    assert.equal(
      getArtifactRow(runtime.database, owner, "art-qc-neg")?.head_revision_id,
      qcVCur.revisionId,
      "syncDeliveryQcSelectedRevision 失败时必须原子回滚 artifacts.head_revision_id",
    );

    // 8) 用户正式认可锁定 v4 后调用 select_revision(v3) -> AUTHORIZATION_REQUIRED 且头指针保持 v4
    const v4Subject = { kind: "artifact_revision", artifactId: artId, revisionId: v4.revisionId, digest: v4.digest };
    runtime.database.prepare(
      `INSERT INTO work_review_confirmations(id, owner_id, conversation_id, subject_scope, work_id, group_id, item_id, action, subject_json, source_kind, source_id, created_at)
       VALUES ('conf-lock-v4', ?, ?, 'work_item', ?, 'grp-video-main', 'item-video-main', 'approve', ?, 'user_message', ?, ?)`,
    ).run(owner, convId, workA.id, canonicalJson(v4Subject), ctx.actionSourceMessageId, clock());
    await assert.rejects(
      () => tools.editVideo(ctx, { action: "select_revision", workId: workA.id, artifactId: artId, revisionId: v3.revisionId }),
      (err: unknown) => err instanceof AgentError && err.code === "AUTHORIZATION_REQUIRED",
    );
    assert.equal(getArtifactRow(runtime.database, owner, artId)?.head_revision_id, v4.revisionId, "已认可版本绝不可被回退");
  });

  test("S25-P6-HF1/HF2 256k 默认上下文窗口基线与显式 64k 小窗口冷启动预算门禁（coldUsage < 47600）", async (t: TestContext) => {
    // 1) 校验 256k 默认基线常量与自动压缩阈值（256_000 - 32_768 = 223_232）
    assert.equal(DEFAULT_RUNTIME_CONTEXT_WINDOW, 256_000);
    assert.equal(DEFAULT_PROACTIVE_CONTEXT_WINDOW, 256_000);
    assert.equal(proactiveMemoryBudgetChars(), 32_000);
    assert.equal(proactiveMemoryBudgetChars(64_000), 8_000);

    const defaultRoot = await mkdtemp(path.join(tmpdir(), "frame-s25-p6-hf2-default-"));
    const defaultApp = await assembleOfflineAgent({ dataDir: defaultRoot, uiOrigin: "http://127.0.0.1:4318", fauxTokensPerSecond: 0 });
    t.after(async () => {
      await defaultApp.close();
      await rm(defaultRoot, { recursive: true, force: true });
    });
    const owner = "local-owner";
    const defaultConvId = defaultApp.service.createConversation(owner, { commandId: "p6-hf2-default-256k", title: "256k 默认基线校验" }).conversation.id;
    const defaultSelection = await defaultApp.host.modelForBinding(defaultApp.service.bootstrap(owner).models[0]!.binding);
    assert.equal(defaultSelection.model.contextWindow, 256_000, "默认离线宿主模型上下文窗口应为 256_000");
    const defaultHandle = await defaultApp.host.openConversationSession(defaultConvId, "s1", undefined, [], defaultSelection);
    try {
      const defaultCompaction = defaultHandle.session.settingsManager.getCompactionSettings();
      assert.equal(defaultCompaction.enabled, true);
      assert.equal(defaultCompaction.reserveTokens, 32_768);
      assert.equal(defaultCompaction.keepRecentTokens, 12_000);
      assert.equal(defaultSelection.model.contextWindow - defaultCompaction.reserveTokens, 223_232, "默认 256k 自动压缩阈值应为 223_232");
    } finally {
      defaultHandle.session.dispose();
    }

    // 2) 即便显式指定 64k 小窗口（fauxContextWindow: 64_000），HF1 去重后的全量业务工具集 + normal 系统提示词 + 20 作品/50 产物/10 参考图首轮 coldUsage 仍严格 < 47_600 < 48_000
    const root = await mkdtemp(path.join(tmpdir(), "frame-s25-p6-hf1-budget-"));
    const app = await assembleOfflineAgent({
      dataDir: root,
      uiOrigin: "http://127.0.0.1:4318",
      fauxTokensPerSecond: 0,
      fauxContextWindow: 64_000,
    });
    t.after(async () => {
      await app.close();
      await rm(root, { recursive: true, force: true });
    });

    const convId = app.service.createConversation(owner, { commandId: "p6-hf1-budget", title: "冷启动预算守卫" }).conversation.id;
    const db = app.database;
    const now = new Date().toISOString();
    const works = Array.from({ length: 20 }, (_, i) =>
      createWork(db, now, { ownerId: owner, conversationId: convId }, `短片 ${i}`),
    );
    const selection = await app.host.modelForBinding(app.service.bootstrap(owner).models[0]!.binding);
    assert.equal(selection.model.contextWindow, 64_000, "显式 fauxContextWindow: 64_000 应准确生效");
    const seed = await app.host.openConversationSession(convId, "s1", undefined, [], selection);
    const smallCompaction = seed.session.settingsManager.getCompactionSettings();
    assert.equal(smallCompaction.reserveTokens, 16_000);
    assert.equal(selection.model.contextWindow - smallCompaction.reserveTokens, 48_000);
    execFileSync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=480x270:rate=10",
      "-frames:v", "10", "-threads", "1", path.join(root, "story-%02d.jpg"),
    ]);
    const images = await Promise.all(
      Array.from({ length: 10 }, async (_, i) => ({
        type: "image" as const,
        mimeType: "image/jpeg",
        data: (await readFile(path.join(root, `story-${String(i + 1).padStart(2, "0")}.jpg`))).toString("base64"),
      })),
    );
    seed.session.sessionManager.appendMessage({ role: "user", content: images, timestamp: Date.now() });
    const prior = fauxAssistantMessage("已收到十张不同的参考图。");
    prior.provider = selection.model.provider;
    prior.model = selection.model.id;
    seed.session.sessionManager.appendMessage(prior);
    seed.session.dispose();

    const putArt = db.prepare(
      "INSERT INTO artifacts(id,owner_id,conversation_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,'分镜稿','script',?,?,1,?,?,?)",
    );
    const putRev = db.prepare(
      "INSERT INTO artifact_revisions(id,artifact_id,revision_number,digest,content_json,created_at) VALUES(?,?,1,?,'{\"format\":\"markdown\",\"text\":\"分镜\"}',?)",
    );
    db.transaction(() => {
      for (let i = 0; i < 50; i++) {
        putArt.run(`hf1-art-${i}`, owner, convId, works[i % 20]!.id, `hf1-rev-${i}`, i + 1, now, now);
        putRev.run(`hf1-rev-${i}`, `hf1-art-${i}`, `hf1-digest-${i}`, now);
      }
    })();

    const normalPrompt = buildAgentSystemPrompt(false, "normal");
    let observedToolCount = 0;
    let observedPromptMatched = false;
    let coldUsage: number | undefined;
    const responses: FauxResponseStep[] = [
      context => {
        const firstSystem = context.messages.find(m => m.role === "system");
        assert.ok(firstSystem && firstSystem.role === "system");
        observedPromptMatched = getSystemMessageText(firstSystem).includes(normalPrompt);
        observedToolCount = getCurrentTools(context.messages).length;
        const projectedImages = context.messages.flatMap(m =>
          Array.isArray(m.content) ? m.content.filter(b => b.type === "image") : [],
        );
        assert.equal(projectedImages.length, 10, "首轮应完整投影 10 张参考图");
        return fauxAssistantMessage(fauxToolCall("read_work", { workId: works[0]!.id }, { id: "hf1-read-0" }));
      },
      context => {
        const previous = context.messages.find(m => m.role === "assistant" && m.usage.totalTokens > 0);
        assert.ok(previous && previous.role === "assistant", "应能观测到首轮 coldUsage");
        coldUsage = previous.usage.totalTokens;
        return fauxAssistantMessage("已完成冷启动预算核验。");
      },
    ];
    app.faux!.setResponses(responses);

    const reply = await app.service.sendMessage(owner, convId, {
      commandId: "p6-hf1-budget-turn",
      text: "读取首件作品核验冷启动预算",
      target: null,
      skillId: null,
      proposalRef: null,
      mode: "new",
      steerRequestId: null,
    });
    const stateStmt = db.prepare("SELECT state FROM requests WHERE id = ?").pluck();
    const started = performance.now();
    while (["queued", "running"].includes(stateStmt.get(reply.receipt.requestId) as string)) {
      assert.ok(performance.now() - started < 30_000, "冷启动预算核验未在 30s 内到达终态");
      await delay(10);
    }
    assert.equal(stateStmt.get(reply.receipt.requestId), "completed");
    assert.equal(observedPromptMatched, true, "首轮 system prompt 必须包含完整 normal 系统提示词");
    assert.ok(observedToolCount >= 26, `首轮应装配全量业务工具集，实际 ${observedToolCount}`);
    assert.ok(
      typeof coldUsage === "number" && coldUsage > 0 && coldUsage < 47_600 && coldUsage < 48_000,
      `显式 64k 小窗口冷启动首轮 coldUsage 必须严格 < 47600（低于 48000 自动压缩线至少 400 tokens 余量），实际 ${coldUsage}`,
    );
    t.diagnostic(JSON.stringify({
      defaultWindow: defaultSelection.model.contextWindow,
      defaultCompactionThreshold: 223_232,
      explicit64kWindow: selection.model.contextWindow,
      observedToolCount,
      normalPromptChars: normalPrompt.length,
      coldUsage,
      headroomBelow48k: 48_000 - coldUsage,
    }));
  });
});
