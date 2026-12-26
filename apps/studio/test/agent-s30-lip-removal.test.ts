import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall, validateToolArguments, type JsonObject, type Tool } from "@earendil-works/pi-ai";
import { getArtifactRow, insertRevision, rowToProposal } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { readRunContinuityDetail } from "../src/server/agent/director/run-continuity.js";
import { probeSingleFrontalFaceGeometry } from "../src/server/agent/director/shot-selection.js";
import { AgentError, AgentToolError } from "../src/server/agent/errors.js";
import { resolveFaceProbePythonPath, resolveFaceProbeScriptPath } from "../src/server/agent/face-probe.js";
import {
  isUnverifiedRecoveryQcReceipt,
  parseFinishingQcReceipt,
  readVerifiedFinishingQcSidecar,
  serializeUnverifiedRecoveryQcReceipt,
  writeFinishingQcSidecar,
} from "../src/server/agent/finishing-qc.js";
import { mixedRenderCatalogEntry } from "../src/server/agent/media-config.js";
import { probeRenderInputs, probeVideoFile } from "../src/server/agent/media-probe.js";
import { planMixedCut } from "../src/server/agent/mixed-cut-planner.js";
import { assembleOfflineAgent, type OfflineAgentAssembly } from "../src/server/agent/offline.js";
import { buildAgentTools, type BusinessTools } from "../src/server/agent/pi-tools.js";
import {
  attemptOutput,
  attemptsFor,
  resolveRunFinalOutput,
  runRow,
  snapshotFor,
} from "../src/server/agent/production-store.js";
import {
  evaluateDeliveryQcFrameVerification,
  type DeliveryQcConstraints,
  type DeliveryQcDefect,
  type DeliveryQcReport,
} from "../src/server/agent/qc/delivery-qc.js";
import { frozenEdit, remixIntent } from "../src/server/agent/remix.js";
import {
  inspectOrStripLegacyLipSync,
  LIP_SYNC_REMOVED_MESSAGE,
  normalizeMixedConcatOperation,
  normalizeRenderProjectInput,
  prepareEditVideoArguments,
  preparePlanMixedCutArguments,
  preparePrepareProductionArguments,
  prepareRenderProjectArguments,
} from "../src/server/agent/render-project-args.js";
import { resolveCanonicalRenderOperation } from "../src/server/agent/run-output-locator.js";
import { patchEdit, recutEdit } from "../src/server/agent/source-edit.js";
import { validatorFor } from "../src/server/agent/validate.js";
import type {
  LocalRenderOperation,
  RemixCommand,
  RenderParameters,
  ToolRenderProject,
} from "../src/shared/agent/generated/contracts.js";
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const runExec = promisify(execFile);

function makeRev(index: number) {
  const hex = `${index.toString(16).padStart(4, "0")}`.padEnd(64, "a").slice(0, 64);
  return {
    kind: "artifact_revision" as const,
    artifactId: `art_s30_${index}`,
    revisionId: `rev_s30_${index}`,
    digest: hex,
  };
}

function makeBaseRenderProjectInput(lipSyncValue: unknown, purpose: "draft" | "production" = "draft") {
  const vidRef = makeRev(1);
  const narRef = makeRev(2);
  const params: Record<string, unknown> = {
    format: "mp4",
    width: 1280,
    height: 720,
    fps: 24,
    assembly: "mixed_concat",
    segments: [
      { kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 0 },
      { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 2000, originalGain: 0 },
    ],
    segmentIds: ["seg_1", "seg_2"],
    narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
  };
  if (lipSyncValue !== "__OMIT__") {
    params.lipSync = lipSyncValue;
  }
  return {
    workId: "work_s30_1",
    title: "S30 口型移除校验",
    scope: "本地混剪",
    purpose,
    inputSources: [vidRef, narRef],
    reviewInputs: [],
    operations: [
      {
        operationId: "op_s30_1",
        outputSlot: "video",
        inputs: [vidRef, narRef],
        parameters: params,
        target: finalVideoTarget(),
      },
    ],
  };
}

test("1. 全入口/全形态 lipSync 明确抛 CAPABILITY_UNAVAILABLE（Pi 工具带错误码前缀、HTTP/目录层 AgentError）并对 false/{enabled:false}/null 安全剥离", async (t: TestContext) => {
  const mockBusiness = {
    canUseMixedCutPlanner: () => true,
    canUseShotSelection: () => false,
  } as unknown as BusinessTools;
  Object.setPrototypeOf(mockBusiness, (await import("../src/server/agent/pi-tools.js")).BusinessTools.prototype);
  const tools = buildAgentTools({ current: null }, mockBusiness);
  const renderTool = tools.find(tool => tool.name === "render_project");
  const planTool = tools.find(tool => tool.name === "plan_mixed_cut");
  const prepTool = tools.find(tool => tool.name === "prepare_production");
  const editTool = tools.find(tool => tool.name === "edit_video");
  assert.ok(renderTool && planTool && prepTool && editTool, "应注册 render_project / plan_mixed_cut / prepare_production / edit_video");
  assert.equal(renderTool.prepareArguments, prepareRenderProjectArguments);
  assert.equal(planTool.prepareArguments, preparePlanMixedCutArguments);
  assert.equal(prepTool.prepareArguments, preparePrepareProductionArguments);

  const assertToolLipSyncRejected = (fn: () => unknown) => {
    assert.throws(fn, (err: unknown) => {
      assert.ok(err instanceof AgentToolError, `期望抛出 AgentToolError，实际: ${String(err)}`);
      assert.equal(err.code, "CAPABILITY_UNAVAILABLE");
      assert.equal(err.message, `CAPABILITY_UNAVAILABLE: ${LIP_SYNC_REMOVED_MESSAGE}`);
      assert.match(err.message, /^CAPABILITY_UNAVAILABLE: Frame 已移除本地后期改口型能力/);
      assert.match(err.message, /先与用户确认并定稿台词/);
      assert.match(err.message, /Google Flow/);
      assert.match(err.message, /保留原片干净人脸并用空镜衔接/);
      return true;
    });
  };

  // 1a) render_project：覆盖启用/非法 lipSync 的全部位置与任意 assembly（含缺省 assembly、ordered_concat、timed_narrated_concat、顶层 target.parameters.lipSync 等）
  const rejectedInputs: unknown[] = [
    true,
    { enabled: true },
    { enabled: true, speakerName: "主讲人", segmentIndices: [0] },
    { enabled: true, identityReference: { artifactId: "art_ref", revisionId: "rev_ref" } },
    {},
    "auto",
    1,
    [0],
  ];
  for (const purpose of ["draft", "production"] as const) {
    for (const badLip of rejectedInputs) {
      const payload = makeBaseRenderProjectInput(badLip, purpose);
      assertToolLipSyncRejected(() => normalizeRenderProjectInput(payload));
      assertToolLipSyncRejected(() => renderTool.prepareArguments!(payload));
    }
  }
  for (const altShape of [
    { ...makeBaseRenderProjectInput("__OMIT__"), lipSync: { enabled: true } },
    { ...makeBaseRenderProjectInput("__OMIT__"), parameters: { lipSync: true } },
    { ...makeBaseRenderProjectInput("__OMIT__"), target: { parameters: { lipSync: { enabled: true } } } },
    {
      ...makeBaseRenderProjectInput("__OMIT__"),
      operations: [{ ...makeBaseRenderProjectInput("__OMIT__").operations[0]!, lipSync: true }],
    },
    {
      ...makeBaseRenderProjectInput("__OMIT__"),
      operations: [{
        ...makeBaseRenderProjectInput("__OMIT__").operations[0]!,
        parameters: { format: "mp4", assembly: "ordered_concat", lipSync: { enabled: true } },
      }],
    },
    {
      ...makeBaseRenderProjectInput("__OMIT__"),
      operations: [{
        ...makeBaseRenderProjectInput("__OMIT__").operations[0]!,
        parameters: { format: "mp4", lipSync: { enabled: true } },
      }],
    },
  ]) {
    assertToolLipSyncRejected(() => renderTool.prepareArguments!(altShape));
  }

  // 1b) plan_mixed_cut / prepare_production / edit_video 工具入参与直接调用均统一拦截启用态、静默剥离禁用态且无 lipSync 时保原引用
  for (const [toolDef, sampleBase] of [
    [planTool, { workId: "w_1", inputs: [makeRev(1)], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 1000 }] }],
    [prepTool, { spec: makeBaseRenderProjectInput("__OMIT__", "production") }],
    [editTool, { action: "read", jobId: "job_1" }],
  ] as const) {
    assert.equal(toolDef.prepareArguments!(sampleBase), sampleBase, `${toolDef.name} 无 lipSync 时必须保持原引用不变`);
    assertToolLipSyncRejected(() => toolDef.prepareArguments!({ ...sampleBase, lipSync: { enabled: true } }));
    assertToolLipSyncRejected(() => toolDef.prepareArguments!({ ...sampleBase, parameters: { lipSync: "true" } }));
    for (const disabled of [false, null, { enabled: false }]) {
      const stripped = toolDef.prepareArguments!({ ...sampleBase, lipSync: disabled }) as Record<string, unknown>;
      assert.equal("lipSync" in stripped, false);
    }
  }
  assertToolLipSyncRejected(() =>
    prepTool.prepareArguments!({ spec: makeBaseRenderProjectInput({ enabled: true }, "production") }),
  );
  await assert.rejects(
    () =>
      planMixedCut(
        {} as Parameters<typeof planMixedCut>[0],
        {} as Parameters<typeof planMixedCut>[1],
        { ownerId: "o", conversationId: "c" },
        {
          workId: "w_1",
          inputs: [makeRev(1)],
          segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 1000 }],
          lipSync: { enabled: true },
        } as unknown as Parameters<typeof planMixedCut>[3],
      ),
    (err: unknown) => err instanceof AgentToolError && err.code === "CAPABILITY_UNAVAILABLE",
  );

  // 1c) mixedRenderCatalogEntry().validate 拦截滚动发布前未过期提案中残留的启用态 lipSync（允许 disabled）
  const catalogEntry = mixedRenderCatalogEntry();
  const baseCatalogOp = {
    operationId: "op_cat",
    kind: "render" as const,
    model: null,
    outputSlot: "video",
    inputs: [makeRev(1)],
    parameters: {
      format: "mp4" as const,
      width: 1280,
      height: 720,
      fps: 24 as const,
      assembly: "mixed_concat" as const,
      segmentIds: ["s1"],
      segments: [{ kind: "video" as const, inputSlot: 0, startMs: 0, durationMs: 1000 }],
    },
  };
  assert.throws(
    () =>
      catalogEntry.validate!(
        { ...baseCatalogOp, parameters: { ...baseCatalogOp.parameters, lipSync: { enabled: true } } } as unknown as Parameters<NonNullable<typeof catalogEntry.validate>>[0],
        [],
      ),
    (err: unknown) =>
      err instanceof AgentError
      && err.code === "CAPABILITY_UNAVAILABLE"
      && err.message === LIP_SYNC_REMOVED_MESSAGE,
  );
  assert.doesNotThrow(() =>
    catalogEntry.validate!(
      { ...baseCatalogOp, parameters: { ...baseCatalogOp.parameters, lipSync: false } } as unknown as Parameters<NonNullable<typeof catalogEntry.validate>>[0],
      [],
    ),
  );

  // 1d) lipSync: false / { enabled: false } / null -> 静默剥离并通过 ToolRenderProject Schema 与 Pi validateToolArguments
  for (const purpose of ["draft", "production"] as const) {
    for (const disabledLip of [false, null, { enabled: false }, { enabled: false, speakerName: "旧字段" }]) {
      const raw = makeBaseRenderProjectInput(disabledLip, purpose);
      const opNorm = normalizeMixedConcatOperation(raw.operations[0]);
      assert.equal(opNorm.changed, true);
      assert.equal("lipSync" in ((opNorm.value as { parameters: Record<string, unknown> }).parameters), false);

      const normalized = normalizeRenderProjectInput(raw) as ToolRenderProject;
      const outParams = normalized.operations[0]!.parameters as unknown as Record<string, unknown>;
      assert.equal("lipSync" in outParams, false, "剥离后不应残留 lipSync 键");
      assert.deepEqual(validatorFor("ToolRenderProject")(normalized), { ok: true });

      const validatedByPi = validateToolArguments(
        { name: renderTool.name, description: renderTool.description, parameters: renderTool.parameters } as Tool,
        { type: "toolCall", id: "tc_s30", name: renderTool.name, arguments: normalized as unknown as Record<string, never> },
      ) as ToolRenderProject;
      assert.equal("lipSync" in (validatedByPi.operations[0]!.parameters as unknown as Record<string, unknown>), false);
    }
  }

  // 1e) 所有写入入参契约（RenderInputParameters / ToolRenderProject / ToolPrepareProposal / PrepareProposal）均严拒 lipSync
  const rawWithLipFalse = makeBaseRenderProjectInput(false, "draft");
  assert.equal(validatorFor("ToolRenderProject")(rawWithLipFalse).ok, false);
  assert.equal(validatorFor("RenderInputParameters")(rawWithLipFalse.operations[0]!.parameters).ok, false);
  assert.equal(validatorFor("ToolPrepareProposal")({ spec: makeBaseRenderProjectInput(false, "production") }).ok, false);
  assert.equal(validatorFor("PrepareProposal")({ commandId: "cmd_p", spec: makeBaseRenderProjectInput(false, "production") }).ok, false);

  // 1f) Pi executor 端到端实证：prepareArguments 抛 AgentToolError("CAPABILITY_UNAVAILABLE", ...) 时：
  //     (i) toolResult 原文保留 "CAPABILITY_UNAVAILABLE: " 前缀；
  //     (ii) 连续 3 次同因重试触发 SAME_CAUSE_RETRY_LIMIT（tool_loop）熔断，第 4 步模型调用绝不执行；
  //     (iii) 不同参数的预执行拒绝同样计入 maxToolCalls（tool_limit），绝不绕过调用上限。
  const waitDone = async (a: OfflineAgentAssembly, convId: string) => {
    const until = Date.now() + 8000;
    while (a.database.prepare("SELECT id FROM requests WHERE conversation_id=? AND state IN ('queued','running')").get(convId)) {
      assert.ok(Date.now() < until, "offline request timed out");
      await new Promise(r => setTimeout(r, 15));
    }
  };
  const dataDirLoop = await mkdtemp(path.join(tmpdir(), "s30-exec-loop-"));
  const assemblyLoop = await assembleOfflineAgent({ dataDir: dataDirLoop, uiOrigin: "http://127.0.0.1:4398" });
  t.after(async () => {
    await assemblyLoop.close();
    await rm(dataDirLoop, { recursive: true, force: true });
  });

  // 同步验证 HTTP service.prepareProposal 对启用态 lipSync 返回 AgentError("CAPABILITY_UNAVAILABLE")
  const httpConvId = assemblyLoop.service.createConversation("local-owner", { commandId: "cmd-http-s30", title: "HTTP lipSync 拦截" }).conversation.id;
  await assert.rejects(
    () =>
      assemblyLoop.service.prepareProposal("local-owner", httpConvId, {
        commandId: "cmd-http-prep-lip",
        spec: makeBaseRenderProjectInput({ enabled: true }, "production") as unknown as Parameters<typeof assemblyLoop.service.prepareProposal>[2]["spec"],
      }),
    (err: unknown) =>
      err instanceof AgentError
      && err.code === "CAPABILITY_UNAVAILABLE"
      && err.message === LIP_SYNC_REMOVED_MESSAGE,
  );

  const loopConvId = assemblyLoop.service.createConversation("local-owner", { commandId: "cmd-loop-s30", title: "三次同因熔断" }).conversation.id;
  let fourthStepInvoked = false;
  const badRenderArgs = makeBaseRenderProjectInput({ enabled: true, speakerName: "固执重试" }, "draft") as unknown as JsonObject;
  assemblyLoop.faux!.setResponses([
    fauxAssistantMessage([fauxToolCall("render_project", badRenderArgs, { id: "lip-call-1" })]),
    fauxAssistantMessage([fauxToolCall("render_project", badRenderArgs, { id: "lip-call-2" })]),
    fauxAssistantMessage([fauxToolCall("render_project", badRenderArgs, { id: "lip-call-3" })]),
    () => {
      fourthStepInvoked = true;
      return fauxAssistantMessage([fauxToolCall("render_project", badRenderArgs, { id: "lip-call-4" })]);
    },
  ]);
  const sentLoop = await assemblyLoop.service.sendMessage("local-owner", loopConvId, {
    commandId: "cmd-send-loop",
    text: "渲染草稿",
    target: null,
    skillId: null,
    proposalRef: null,
    mode: "new",
    steerRequestId: null,
  });
  await waitDone(assemblyLoop, loopConvId);
  assert.equal(fourthStepInvoked, false, "第 3 次 CAPABILITY_UNAVAILABLE 同因失败后必须立即熔断，不得进入第 4 步");
  assert.equal(assemblyLoop.service.readMessage("local-owner", sentLoop.receipt.messageId).state, "failed");
  const loopDiag = JSON.parse(
    (assemblyLoop.database.prepare("SELECT server_json FROM turn_diagnostics WHERE request_id=?").get(sentLoop.receipt.requestId) as { server_json: string }).server_json,
  ) as { failureCategory: string; abortReason: string };
  assert.equal(loopDiag.abortReason, "tool_loop");
  assert.equal(loopDiag.failureCategory, "tool_loop");
  const loopSession = await assemblyLoop.host.openConversationSession(
    loopConvId,
    "s1",
    undefined,
    [],
    await assemblyLoop.host.modelForBinding(assemblyLoop.service.bootstrap("local-owner").models[0]!.binding),
  );
  try {
    const errResults = loopSession.session.messages.filter(
      (m): m is Extract<(typeof loopSession.session.messages)[number], { role: "toolResult" }> =>
        m.role === "toolResult" && m.isError,
    );
    assert.equal(errResults.length, 3);
    for (const res of errResults) {
      const txt = res.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map(b => b.text).join("\n");
      assert.match(txt, /^CAPABILITY_UNAVAILABLE: Frame 已移除本地后期改口型能力/);
    }
  } finally {
    loopSession.session.dispose();
  }

  // 验证 maxToolCalls 对不同入参的预执行拒绝同样生效
  const dataDirLimit = await mkdtemp(path.join(tmpdir(), "s30-exec-limit-"));
  const assemblyLimit = await assembleOfflineAgent({
    dataDir: dataDirLimit,
    uiOrigin: "http://127.0.0.1:4398",
    limits: { turnMs: 60_000, maxToolCalls: 2 },
  });
  t.after(async () => {
    await assemblyLimit.close();
    await rm(dataDirLimit, { recursive: true, force: true });
  });
  const limitConvId = assemblyLimit.service.createConversation("local-owner", { commandId: "cmd-limit-s30", title: "maxToolCalls 守卫" }).conversation.id;
  assemblyLimit.faux!.setResponses([
    fauxAssistantMessage([fauxToolCall("render_project", makeBaseRenderProjectInput(true) as unknown as JsonObject, { id: "lim-1" })]),
    fauxAssistantMessage([fauxToolCall("edit_video", { action: "read", jobId: "j1", lipSync: "auto" }, { id: "lim-2" })]),
    fauxAssistantMessage([fauxToolCall("prepare_production", { spec: makeBaseRenderProjectInput(1, "production") } as unknown as JsonObject, { id: "lim-3" })]),
  ]);
  const sentLimit = await assemblyLimit.service.sendMessage("local-owner", limitConvId, {
    commandId: "cmd-send-limit",
    text: "测试上限",
    target: null,
    skillId: null,
    proposalRef: null,
    mode: "new",
    steerRequestId: null,
  });
  await waitDone(assemblyLimit, limitConvId);
  assert.equal(assemblyLimit.service.readMessage("local-owner", sentLimit.receipt.messageId).execution?.completionReason, "tool_limit");
});

test("2. 生产历史会话向后兼容：带历史 parameters.lipSync 与 finishing_qc.lipSync 回执的旧版本可正常读取、续改与重渲染，且新参数不再携带 lipSync", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s30-legacy-compat-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const { service, database: db } = runtime;
  const production = runtime.production!;
  const ownerId = "local-owner";
  const now = "2026-12-26T09:00:00.000Z";
  const conversationId = service.createConversation(ownerId, { commandId: "s30-compat", title: "历史口型会话兼容" }).conversation.id;
  const scope = { ownerId, conversationId };
  const { workId } = seedConfirmedWork(db, now, scope);
  const request = db.prepare("SELECT id AS requestId, message_id AS messageId FROM requests WHERE conversation_id=?")
    .get(conversationId) as { requestId: string; messageId: string };

  const clipA = path.join(dir, "clip-a.mp4");
  const clipB = path.join(dir, "clip-b.mp4");
  const voiceWav = path.join(dir, "voice.wav");
  await runExec("ffmpeg", [
    "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=640x360:rate=24:duration=3,format=yuv420p",
    "-c:v", "libx264", clipA,
  ]);
  await runExec("ffmpeg", [
    "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=640x360:rate=24:duration=3,format=yuv420p,hflip",
    "-c:v", "libx264", clipB,
  ]);
  await runExec("ffmpeg", [
    "-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1.2",
    voiceWav,
  ]);

  const seedMedia = async (id: string, file: string, kind: "video" | "audio", mimeType: "video/mp4" | "audio/wav", durationMs: number) => {
    const blob = await production.blobs.persistFromFileAsync(ownerId, conversationId, file, mimeType, durationMs);
    db.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,work_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
    ).run(id, conversationId, ownerId, workId, id, kind, nextSeq(db, "artifacts", conversationId), now, now);
    const rev = insertRevision(
      db, now, getArtifactRow(db, ownerId, id)!, null,
      { title: id, kind, content: { format: "media", blobId: blob.id, mimeType, durationMs } },
      null, "user_upload",
    );
    return { kind: "artifact_revision" as const, artifactId: id, revisionId: rev.id, digest: rev.digest };
  };

  const vidA = await seedMedia("hist-vid-a", clipA, "video", "video/mp4", 3000);
  const vidB = await seedMedia("hist-vid-b", clipB, "video", "video/mp4", 3000);
  const voice = await seedMedia("hist-voice", voiceWav, "audio", "audio/wav", 1200);

  const initialParams: Extract<RenderParameters, { assembly: "mixed_concat" }> = {
    format: "mp4",
    assembly: "mixed_concat",
    width: 640,
    height: 360,
    fps: 24,
    segmentIds: ["intro", "outro"],
    segments: [
      { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1000, originalGain: 0 },
      { kind: "video", inputSlot: 0, startMs: 1000, durationMs: 1000, originalGain: 0 },
    ],
    narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
  };
  const initialIntent: ToolRenderProject = {
    workId,
    title: "R6 历史口播成片",
    scope: "初剪",
    purpose: "draft",
    inputSources: [vidA, voice],
    reviewInputs: [],
    operations: [{
      operationId: "op_hist",
      outputSlot: "video",
      inputs: [vidA, voice],
      parameters: initialParams,
      target: finalVideoTarget(),
    }],
  };

  const initialProbes = await probeRenderInputs(db, production.blobs, scope, initialIntent);
  const { run: histRun } = production.admitLocalRender(ownerId, conversationId, request, initialIntent, initialProbes);
  for (let i = 0; i < 10 && service.getRun(ownerId, histRun.id).state !== "succeeded"; i++) {
    await runtime.worker!.pollOnce();
  }
  assert.equal(service.getRun(ownerId, histRun.id).state, "succeeded");

  const histRow = runRow(db, histRun.id);
  const histFinal = resolveRunFinalOutput(db, histRow);
  assert.ok(histFinal.receiptVerified && histFinal.outputRevision && histFinal.outputBlobDigest);
  const histBaseRevId = histFinal.outputRevision.revisionId;
  const histAtt = attemptsFor(db, histRun.id)[0]!;
  const origOut = attemptOutput(db, histAtt.id)!;

  // 2a) 直接模拟线上 R4–R7 SQLite 历史数据：向 snapshot/operation spec_json 写入 parameters.lipSync，
  //     并向 attempt_outputs.detail 写入含 lipSync 分段回执与 kind="lip" effectVerification 的历史 finishing_qc JSON。
  const legacyLipParam = {
    enabled: true,
    speakerName: "历史主讲人",
    segmentIndices: [0] as [number, ...number[]],
    identityReference: { artifactId: "art_old_ref", revisionId: "rev_old_ref" },
  };
  const snapSpec = snapshotFor(db, histRow).spec;
  const legacyOp = structuredClone(snapSpec.operations[0]!) as LocalRenderOperation & {
    parameters: Record<string, unknown>;
  };
  legacyOp.parameters.lipSync = legacyLipParam;
  const legacySnapSpec = { ...snapSpec, operations: [legacyOp] };
  const legacySnapId = `${histRow.snapshot_id}-legacy-lip`;
  const legacySnapJson = JSON.stringify(legacySnapSpec);
  const legacySnapDigest = createHash("sha256").update(legacySnapJson).digest("hex");
  db.prepare("INSERT INTO production_snapshots(id, spec_json, digest, created_at) VALUES(?, ?, ?, ?)")
    .run(legacySnapId, legacySnapJson, legacySnapDigest, now);
  db.prepare("UPDATE production_runs SET snapshot_id = ? WHERE id = ?")
    .run(legacySnapId, histRun.id);
  db.prepare("UPDATE production_operations SET spec_json = ? WHERE run_id = ? AND id = ?")
    .run(JSON.stringify(legacyOp), histRun.id, legacyOp.operationId);

  const parsedOrigQc = parseFinishingQcReceipt(origOut.detail)!;
  const legacyQcJson = JSON.stringify({
    ...parsedOrigQc,
    lipSync: {
      authorized: true,
      authMode: "turn",
      sourceMessageCount: 1,
      identityConstraint: "reference_image",
      segments: [
        {
          segmentIndex: 0,
          status: "applied",
          startMs: 0,
          endMs: 1000,
          activeFrames: 24,
          protectedFrames: 0,
          mouthRoi: { x: 240, y: 150, width: 80, height: 48 },
        },
      ],
    },
    effectVerification: {
      totalFrames: parsedOrigQc.frameCount ?? 48,
      checkedFrames: parsedOrigQc.frameCount ?? 48,
      unexpected: [],
      semantic: "unverified",
      effects: [
        {
          kind: "lip",
          index: 0,
          requested: [0, 24],
          generated: [[0, 24]],
          composited: [[0, 24]],
          decoded: [[0, 24]],
          fallback: [],
          unverified: [],
        },
      ],
    },
  });
  db.prepare("UPDATE production_attempt_outputs SET detail = ? WHERE attempt_id = ?")
    .run(legacyQcJson, histAtt.id);

  // [P1-3] 验证只读持久化/响应契约（StoredExecutionSnapshot / LocalCreationSpec / Proposal / Snapshot）
  // 100% 兼容历史 R4–R7 已冻结的 parameters.lipSync，无需篡改历史 spec_json 与 digest
  const loadedLegacySnap = snapshotFor(db, runRow(db, histRun.id));
  assert.deepEqual(validatorFor("StoredExecutionSnapshot")(loadedLegacySnap.spec), { ok: true });
  assert.deepEqual(validatorFor("LocalCreationSpec")(loadedLegacySnap.spec), { ok: true });

  const legacyProposalSpec = {
    type: "paid_production" as const,
    workId,
    title: "R5 历史含口型提案",
    scope: "初剪",
    purpose: "draft" as const,
    requestSource: loadedLegacySnap.spec.requestSource,
    inputSources: [vidA, voice],
    reviewInputs: [],
    operations: [{
      operationId: "op_hist_prop",
      kind: "render" as const,
      model: null,
      outputSlot: "video",
      inputs: [vidA, voice],
      maxCreateAttempts: 1 as const,
      quotePerAttempt: { currency: "CNY" as const, amountMinor: 0 as const },
      priceKind: "bounded" as const,
      parameters: {
        ...initialParams,
        lipSync: legacyLipParam,
      },
    }],
    finalOutput: { operationId: "op_hist_prop", outputSlot: "video" },
    maxSpend: { currency: "CNY" as const, amountMinor: 0 },
  };
  const legacyPropSpecJson = JSON.stringify(legacyProposalSpec);
  const legacyPropDigest = createHash("sha256").update(legacyPropSpecJson).digest("hex");
  const legacyPropId = "prp_s30_legacy_r5";
  db.prepare(
    `INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,accepted_run_id,revision,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,?,'ready','免费本地测试','2026-12-27T09:00:00.000Z',NULL,1,?,?,?)`,
  ).run(legacyPropId, conversationId, ownerId, legacyPropDigest, legacyPropSpecJson, nextSeq(db, "proposals", conversationId), now, now);
  const histProposalRow = db.prepare("SELECT * FROM proposals WHERE id = ?").get(legacyPropId) as Parameters<typeof rowToProposal>[0];
  const legacyProposalObj = rowToProposal(histProposalRow, db, { "render:mixed_concat": mixedRenderCatalogEntry() }, now);
  assert.deepEqual(validatorFor("Proposal")(legacyProposalObj), { ok: true });
  assert.equal(
    legacyProposalObj.acceptanceBlocker?.code,
    "CAPABILITY_UNAVAILABLE",
    `滚动升级前残留 ready 提案若含启用态 lipSync 必须被 acceptanceBlocker 拦为 CAPABILITY_UNAVAILABLE，实际: ${JSON.stringify(legacyProposalObj.acceptanceBlocker)}`,
  );
  assert.deepEqual(validatorFor("Snapshot")(service.snapshot(ownerId, conversationId)), { ok: true });

  // [P1-3] 验证历史 DeliveryQcReport 中残留 actionableDefects: [{ code: "lip_sync_visual_review" }] 不会被误判为未解决客观缺陷
  const legacyQcConstraints: DeliveryQcConstraints = {
    visualFramesAllowed: true,
    explicitVisualReviewRequested: true,
    transcriptAllowed: true,
    outboundRestricted: false,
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
    reason: "历史兼容校验",
  };
  const legacyDefect = {
    code: "lip_sync_visual_review",
    severity: "info",
    confidence: "medium",
    fixability: "manual_decision",
    startMs: 0,
    endMs: 1000,
    message: "历史口型视觉复核提醒",
    evidence: "legacy_lip_sync_review",
  } as unknown as DeliveryQcDefect;
  const legacyDeliveryReport: DeliveryQcReport = {
    version: 1,
    checkedAt: now,
    runId: histRun.id,
    durationMs: 2000,
    defects: [legacyDefect],
    actionableDefects: [legacyDefect],
    blockedDefects: [],
    defectSignature: "",
    suggestedInspectTimesMs: [500],
    unverifiedChecks: [],
    verificationBoundary: {
      decodedLocally: true,
      framesSentToModel: true,
      inspectedFrameTimesMs: [500],
      audioAuditedByModel: false,
      lipSyncCertified: false,
      canClaimFullyVerified: false,
      note: "legacy",
    },
    summary: "历史成片复核",
  };
  const legacyFrameEval = evaluateDeliveryQcFrameVerification({
    report: legacyDeliveryReport,
    currentRunId: histRun.id,
    visualInspectedRunIds: [histRun.id],
    inspectedFrameTimesMs: [500],
    constraints: legacyQcConstraints,
  });
  assert.equal(legacyFrameEval.verified, true, `历史 lip_sync_visual_review 不得被判为 unresolved_defects: ${JSON.stringify(legacyFrameEval)}`);

  // 验证 finishing-qc 只读宽容解析：历史 lipSync + effectVerification(kind="lip") + sidecar + 历史 unverifiedEvidence:["lip_sync"] 均不报错
  const reparsedLegacyQc = parseFinishingQcReceipt(legacyQcJson);
  assert.ok(reparsedLegacyQc && reparsedLegacyQc.ok === true);
  assert.equal(reparsedLegacyQc.lipSync?.authorized, true);
  assert.equal(reparsedLegacyQc.effectVerification?.effects[0]?.kind, "lip");

  const sidecarDir = path.join(dir, "legacy-sidecar");
  await mkdir(sidecarDir, { recursive: true });
  await writeFinishingQcSidecar(sidecarDir, {
    attemptId: histAtt.id,
    outputDigest: histFinal.outputBlobDigest,
    detail: legacyQcJson,
  });
  const verifiedSidecar = await readVerifiedFinishingQcSidecar(sidecarDir, {
    attemptId: histAtt.id,
    outputDigest: histFinal.outputBlobDigest,
  });
  assert.equal(verifiedSidecar.status, "verified");

  const legacyRecoveryJson = JSON.stringify({
    ...parsedOrigQc,
    ok: false,
    recoveryEvidence: {
      status: "unverified_missing_sidecar",
      reason: "历史恢复收据",
      basicSignalsRemeasured: true,
      unverifiedEvidence: ["finishing_qc", "lip_sync", "music"],
    },
  });
  const parsedLegacyRecovery = parseFinishingQcReceipt(legacyRecoveryJson);
  assert.ok(parsedLegacyRecovery && isUnverifiedRecoveryQcReceipt(parsedLegacyRecovery));
  assert.deepEqual(parsedLegacyRecovery.recoveryEvidence?.unverifiedEvidence, ["finishing_qc", "lip_sync", "music"]);

  // 新生成的恢复收据不再产生 "lip_sync" 待核项
  const clipFacts = await probeVideoFile(clipA);
  const freshRecovery = parseFinishingQcReceipt(
    serializeUnverifiedRecoveryQcReceipt(clipFacts, now, "新恢复测试"),
  );
  assert.ok(freshRecovery);
  assert.deepEqual(freshRecovery.recoveryEvidence?.unverifiedEvidence, ["finishing_qc", "music"]);

  // 2b) run-output-locator 扁平化与解包主动剥离旧 lipSync（单层 + 包装层）
  const wrapperOp: LocalRenderOperation = {
    ...legacyOp,
    operationId: "op_wrap",
    inputs: [{ kind: "operation_output", producerOperationId: legacyOp.operationId, outputSlot: "video" }],
    parameters: {
      format: "mp4",
      assembly: "mixed_concat",
      width: 640,
      height: 360,
      fps: 24,
      segmentIds: ["wrap_all"],
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 1 }],
    },
  };
  for (const mode of ["trace_source", "flatten_edit"] as const) {
    for (const targetOp of [legacyOp, wrapperOp]) {
      const resolved = resolveCanonicalRenderOperation({
        targetOp,
        allOperations: [legacyOp, wrapperOp],
        mode,
      });
      assert.equal(resolved.kind, "resolved");
      assert.equal("lipSync" in (resolved.parameters as unknown as Record<string, unknown>), false);
    }
  }

  // 2c) readRunContinuityDetail / frozenEdit / remix / patchEdit / recutEdit 正常续改，新快照不再携带 lipSync
  const continuity = readRunContinuityDetail(db, production.blobs, ownerId, histRun.id).editableTimeline;
  assert.equal(continuity.available, true);
  if (continuity.available) {
    assert.equal("lipSync" in continuity, false);
  }

  const frozen = frozenEdit(db, production.blobs, ownerId, histRun.id, histBaseRevId);
  assert.ok(frozen);
  assert.equal("lipSync" in (frozen.parameters as unknown as Record<string, unknown>), false);

  const remixCmd: RemixCommand = {
    commandId: "cmd-s30-remix",
    expectedRevision: frozen.view.revision,
    baseRevisionId: histBaseRevId,
    segments: frozen.view.segments.map(({ id, startMs, durationMs }) => ({
      id,
      startMs,
      durationMs,
    })) as RemixCommand["segments"],
    narrationGain: 0.85,
  };
  const derivedRemix = remixIntent(frozen, remixCmd);
  assert.equal("lipSync" in (derivedRemix.operations[0]!.parameters as unknown as Record<string, unknown>), false);
  assert.deepEqual(validatorFor("ToolRenderProject")(derivedRemix), { ok: true });

  const derivedPatch = patchEdit(db, production.blobs, scope, {
    action: "patch",
    runId: histRun.id,
    baseRevisionId: histBaseRevId,
    pictureReplacements: [{
      segmentId: "outro",
      preserveOriginalAudio: false,
      replacementGain: 0,
      source: { artifactId: vidB.artifactId, revisionId: vidB.revisionId },
    }],
  });
  assert.equal("lipSync" in (derivedPatch.operations[0]!.parameters as unknown as Record<string, unknown>), false);
  assert.deepEqual(validatorFor("ToolRenderProject")(derivedPatch), { ok: true });

  const derivedRecut = recutEdit(db, production.blobs, scope, {
    action: "recut",
    runId: histRun.id,
    baseRevisionId: histBaseRevId,
    keep: [{ startMs: 0, endMs: 1500 }],
  });
  assert.equal("lipSync" in (derivedRecut.operations[0]!.parameters as unknown as Record<string, unknown>), false);
  assert.deepEqual(validatorFor("ToolRenderProject")(derivedRecut), { ok: true });

  // 2d) 即使历史 finishing_qc 存在 lipSync.authorized=true 且快照已无 lipSync（旧阻断分支），仍可正常读取并通过 service.remix 重渲染干净成片
  const strippedLegacyOp = structuredClone(snapSpec.operations[0]!);
  db.prepare("UPDATE production_runs SET snapshot_id = ? WHERE id = ?")
    .run(histRow.snapshot_id, histRun.id);
  db.prepare("UPDATE production_operations SET spec_json = ? WHERE run_id = ? AND id = ?")
    .run(JSON.stringify(strippedLegacyOp), histRun.id, strippedLegacyOp.operationId);

  const continuityNoBlock = readRunContinuityDetail(db, production.blobs, ownerId, histRun.id).editableTimeline;
  assert.equal(continuityNoBlock.available, true, "有历史口型回执但快照无 lipSync 时不得再报阻断");

  const remixReceipt = await service.remix(ownerId, histRun.id, remixCmd);
  for (let i = 0; i < 10 && service.getRun(ownerId, remixReceipt.run.id).state !== "succeeded"; i++) {
    await runtime.worker!.pollOnce();
  }
  assert.equal(service.getRun(ownerId, remixReceipt.run.id).state, "succeeded");
  const newSnap = snapshotFor(db, runRow(db, remixReceipt.run.id));
  assert.equal(validatorFor("LocalCreationSpec")(newSnap.spec).ok, true);
  assert.equal("lipSync" in (newSnap.spec.operations[0]!.parameters as unknown as Record<string, unknown>), false);
  const newAtt = attemptsFor(db, remixReceipt.run.id)[0]!;
  const newQc = parseFinishingQcReceipt(attemptOutput(db, newAtt.id)?.detail);
  assert.ok(newQc && newQc.ok === true);
  assert.equal(newQc.lipSync, undefined, "新渲染不得再产生 lipSync 回执");
});

test("3. probeSingleFrontalFaceGeometry 调用 scripts/frame-face-probe.py 正常返回单帧构图与参考图特征", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s30-face-probe-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 校验默认路径指向 scripts/frame-face-probe.py，且旧 scripts/frame-lip-sync.py 已彻底移除
  const resolvedScript = resolveFaceProbeScriptPath();
  assert.equal(path.basename(resolvedScript), "frame-face-probe.py");
  assert.equal(existsSync(resolvedScript), true, `应存在 ${resolvedScript}`);
  assert.equal(
    existsSync(path.join(path.dirname(resolvedScript), "frame-lip-sync.py")),
    false,
    "scripts/frame-lip-sync.py 必须已删除",
  );
  assert.equal(
    existsSync(path.join(path.dirname(resolvedScript), "frame-face-models", "face_detection_yunet_2023mar.onnx")),
    true,
    "scripts/frame-face-models/face_detection_yunet_2023mar.onnx 必须存在",
  );

  // 通过轻量 Python 引导包装器调用真实的 scripts/frame-face-probe.py（不传 scriptPath，走默认 resolveFaceProbeScriptPath），
  // 在本机缺少 onnxruntime/av 的最小环境下仅为 YuNet/采样提供内存帧桩，其余全部走 frame-face-probe.py 真实几何/上半脸 NCC/48x48 胸牌计算与 CLI JSON 输出。
  const realPython = resolveFaceProbePythonPath();
  const runnerPy = path.join(dir, "run-real-face-probe.py");
  const targetPath = path.join(dir, "speaker.mp4");
  const refPath = path.join(dir, "reference.png");
  await writeFile(targetPath, "placeholder-video");
  await writeFile(refPath, "placeholder-ref");

  await writeFile(
    runnerPy,
    `#!/usr/bin/env python3
import importlib.util, sys
from pathlib import Path
import numpy as np

script_path = sys.argv[1]
argv = sys.argv[2:]
spec = importlib.util.spec_from_file_location("real_frame_face_probe", script_path)
mod = importlib.util.module_from_spec(spec)
sys.modules["real_frame_face_probe"] = mod
spec.loader.exec_module(mod)

W, H = 960, 720
fx, fy, fiod = 480.0, 120.0, 60.0
yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
img = np.zeros((H, W, 3), dtype=np.float32)
img[..., 0] = 64.0 + 16.0 * np.sin(xx / 40.0)
img[..., 1] = 78.0 + 12.0 * np.cos(yy / 36.0)
img[..., 2] = 98.0
img[int(fy + fiod * 2.0):, :] = np.array([226.0, 220.0, 212.0], dtype=np.float32)
by0, by1 = int(fy + 5.2 * fiod), int(fy + 7.5 * fiod)
bx0, bx1 = int(fx - 0.55 * fiod), int(fx + 0.55 * fiod)
img[by0:by1, bx0:bx1] = np.array([58.0, 128.0, 196.0], dtype=np.float32)
face_r = np.hypot((xx - fx) / (fiod * 1.15), (yy - (fy + fiod * 0.45)) / (fiod * 1.48))
img[face_r <= 1.0] = np.array([210.0, 174.0, 152.0], dtype=np.float32)
for ex in (fx - 0.5 * fiod, fx + 0.5 * fiod):
    eye_r = np.hypot((xx - ex) / (fiod * 0.15), (yy - fy) / (fiod * 0.10))
    img[eye_r <= 1.0] = np.array([36.0, 32.0, 30.0], dtype=np.float32)
frame_u8 = np.clip(np.round(img), 0, 255).astype(np.uint8)

class _StubYuNet:
    def __init__(self, *a, **kw):
        model_p, exp_sha = mod.resolve_default_yunet_path()
        assert model_p and mod.verify_sha256(model_p, exp_sha), "YuNet SHA-256 verification failed"
        self.active = True
        self.status_note = "active"
        self.model_sha256 = exp_sha

    def detect(self, rgb, score_threshold=None):
        return [mod.FaceDetection(
            box=(fx - fiod * 1.1, fy - fiod * 0.8, fiod * 2.2, fiod * 2.6),
            left_eye=(fx - 0.5 * fiod, fy),
            right_eye=(fx + 0.5 * fiod, fy),
            nose_tip=(fx, fy + 0.55 * fiod),
            mouth_left=(fx - 0.42 * fiod, fy + 1.06 * fiod),
            mouth_right=(fx + 0.42 * fiod, fy + 1.06 * fiod),
            iod=fiod,
            roll_deg=0.0,
            yaw_ratio=0.04,
            score=0.97,
        )]

mod.YuNetOnnxDetector = _StubYuNet
mod.sample_video_frames_at_ms = lambda p, ts, **kw: [frame_u8]
mod.load_reference_rgb_frame = lambda p: frame_u8
raise SystemExit(mod.main(argv))
`,
    "utf8",
  );
  await chmod(runnerPy, 0o755);

  const prevPy = process.env.FRAME_FACE_PYTHON;
  t.after(() => {
    if (prevPy === undefined) delete process.env.FRAME_FACE_PYTHON;
    else process.env.FRAME_FACE_PYTHON = prevPy;
  });

  const probed = await probeSingleFrontalFaceGeometry({
    filePath: targetPath,
    timeMs: 800,
    width: 960,
    height: 720,
    referenceImagePath: refPath,
    pythonPath: runnerPy,
  });
  assert.ok(probed, "probeSingleFrontalFaceGeometry 应返回有效单帧构图与参考形象特征");
  assert.equal(probed.iod, 60);
  assert.equal(probed.mouthY, 183.6);
  assert.equal(probed.frameWidth, 960);
  assert.equal(probed.frameHeight, 720);
  assert.equal(probed.eyeMidX, 480);
  assert.equal(probed.eyeMidY, 120);
  assert.equal(probed.chestBadgeBottomRatio, Number(Math.min(1, (120 + 7.4 * 60) / 720).toFixed(4)));
  assert.equal(probed.refMatchChecked, true);
  assert.ok((probed.refUpperFaceNcc ?? 0) > 0.95, `预期高上半脸结构相似度，实测: ${probed.refUpperFaceNcc}`);
  assert.ok((probed.refUpperFaceChromaDist ?? 99) < 1.0);
  assert.ok((probed.refChestNcc ?? 0) > 0.95);
  assert.ok((probed.refChestChromaL1 ?? 99) < 1.0);
  assert.ok((probed.refBadgeZoneNcc ?? 0) > 0.95);
  assert.ok((probed.refBadgeZoneChromaL1 ?? 99) < 1.0);
  assert.equal(probed.refBadgeZoneVisibleRatio, 1);

  // [P2-1] 校验 FRAME_ASR_HOME（bin/python 与 bin/python3）、FRAME_FACE_PYTHON / FRAME_FACE_SCRIPT 空串穿透与失效路径安全回退
  const fakeAsrHomePy = path.join(dir, "asr-home-py");
  const fakeAsrHomePy3 = path.join(dir, "asr-home-py3");
  const fakeFacePy = path.join(dir, "custom-face-python");
  const fakeFaceScript = path.join(dir, "custom-face-probe.py");
  await mkdir(path.join(fakeAsrHomePy, "bin"), { recursive: true });
  await mkdir(path.join(fakeAsrHomePy3, "bin"), { recursive: true });
  await writeFile(path.join(fakeAsrHomePy, "bin", "python"), "#!/bin/sh\n");
  await writeFile(path.join(fakeAsrHomePy3, "bin", "python3"), "#!/bin/sh\n");
  await writeFile(fakeFacePy, "#!/bin/sh\n");
  await writeFile(fakeFaceScript, "# custom probe\n");

  assert.equal(
    resolveFaceProbePythonPath(undefined, { FRAME_ASR_HOME: fakeAsrHomePy }),
    path.join(fakeAsrHomePy, "bin", "python"),
  );
  assert.equal(
    resolveFaceProbePythonPath(undefined, { FRAME_ASR_HOME: fakeAsrHomePy3 }),
    path.join(fakeAsrHomePy3, "bin", "python3"),
  );
  assert.equal(
    resolveFaceProbePythonPath(undefined, { FRAME_FACE_PYTHON: "   ", FRAME_ASR_HOME: fakeAsrHomePy }),
    path.join(fakeAsrHomePy, "bin", "python"),
    "空串/空白 FRAME_FACE_PYTHON 必须穿透至 FRAME_ASR_HOME",
  );
  assert.equal(
    resolveFaceProbePythonPath(undefined, { FRAME_FACE_PYTHON: path.join(dir, "missing-py"), FRAME_ASR_HOME: fakeAsrHomePy }),
    path.join(fakeAsrHomePy, "bin", "python"),
    "不存在的 FRAME_FACE_PYTHON 必须安全回退至 FRAME_ASR_HOME",
  );
  assert.equal(
    resolveFaceProbePythonPath(undefined, { FRAME_FACE_PYTHON: fakeFacePy, FRAME_ASR_HOME: fakeAsrHomePy }),
    fakeFacePy,
  );
  assert.equal(
    resolveFaceProbePythonPath(undefined, { FRAME_FACE_PYTHON: "", FRAME_ASR_HOME: path.join(dir, "missing-asr") }),
    "python3",
  );
  assert.equal(
    resolveFaceProbeScriptPath(undefined, { FRAME_FACE_SCRIPT: "   " }),
    resolvedScript,
  );
  assert.equal(
    resolveFaceProbeScriptPath(undefined, { FRAME_FACE_SCRIPT: path.join(dir, "missing-probe.py") }),
    resolvedScript,
    "不存在的 FRAME_FACE_SCRIPT 必须安全回退至随仓 scripts/frame-face-probe.py",
  );
  assert.equal(
    resolveFaceProbeScriptPath(undefined, { FRAME_FACE_SCRIPT: fakeFaceScript }),
    fakeFaceScript,
  );

  // 同时验证直接以本机 python3 执行真实 scripts/frame-face-probe.py 零崩溃（即使缺 onnxruntime 也优雅降级返回 null）
  const directRes = await probeSingleFrontalFaceGeometry({
    filePath: targetPath,
    timeMs: 500,
    width: 960,
    height: 720,
    pythonPath: realPython,
    scriptPath: resolvedScript,
  });
  assert.equal(directRes === null || typeof directRes.iod === "number", true);
});
