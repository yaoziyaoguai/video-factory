import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall, type Context, type Message } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { AgentService } from "../src/server/agent/agent-service.js";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { getRequestRow, nextSeq } from "../src/server/agent/conversation-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import { EditService } from "../src/server/agent/edit-service.js";
import { EventHub } from "../src/server/agent/event-log.js";
import { ConversationRunnerRegistry } from "../src/server/agent/executor.js";
import { MediaRetention } from "../src/server/agent/media-retention.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL, OFFLINE_QUOTE_CATALOG } from "../src/server/agent/offline.js";
import {
  collectLiveContextVisualKeys,
  MAX_PRIOR_VISUAL_IMAGES_IN_TURN,
  MAX_PRIOR_VISUAL_TOOL_RESULTS_IN_TURN,
  PiRuntimeHost,
  visualImageBlockDigest,
} from "../src/server/agent/pi-runtime.js";
import { buildAgentTools, BusinessTools, type ActiveRequestContext } from "../src/server/agent/pi-tools.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { ProductionService } from "../src/server/agent/production-service.js";
import { SkillPackages } from "../src/server/agent/skill-packages.js";
import { newAgentId } from "../src/server/agent/util.js";
import type { TurnDiagnostic } from "../src/server/agent/turn-diagnostics.js";
import type { MessageInput } from "../src/shared/agent/generated/contracts.js";

const OWNER_ID = "local-owner";
const BASE_NOW = "2026-12-23T17:00:00.000Z";
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// 合法 1x1 透明 PNG（无客户案例信息）
const PNG_1X1_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function chatInput(text: string, overrides: Partial<MessageInput> = {}): MessageInput {
  return {
    commandId: newAgentId("cmd"),
    text,
    mode: "new",
    target: null,
    skillId: null,
    proposalRef: null,
    steerRequestId: null,
    ...overrides,
  };
}

async function waitIdle(db: AgentDatabase, conversationId: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const busy = db.prepare(
      "SELECT COUNT(*) FROM requests WHERE conversation_id = ? AND state IN ('queued','running')",
    ).pluck().get(conversationId) as number;
    if (busy === 0) return;
    await sleep(15);
  }
  throw new Error(`conversation ${conversationId} did not become idle`);
}

function readTurnDiagnostic(db: AgentDatabase, requestId: string): TurnDiagnostic {
  const raw = db.prepare("SELECT server_json FROM turn_diagnostics WHERE request_id = ?").pluck().get(requestId) as string | undefined;
  assert.ok(raw, `预期存在 turn_diagnostics 记录: ${requestId}`);
  return JSON.parse(raw) as TurnDiagnostic;
}

function seedSucceededLocalRenderRun(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  params: {
    ownerId: string;
    conversationId: string;
    workId: string;
    requestId: string;
    runId: string;
    now: string;
  },
): { artifactId: string; revisionId: string } {
  const blob = blobs.persist(
    params.ownerId,
    params.conversationId,
    Buffer.from("fake-mp4-output-bytes"),
    "video/mp4",
    6000,
  );
  const artId = newAgentId("art");
  db.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)",
  ).run(artId, params.conversationId, params.ownerId, "测试成片草稿", "video", params.workId, nextSeq(db, "artifacts", params.conversationId), params.now, params.now);
  const rev = insertRevision(
    db,
    params.now,
    getArtifactRow(db, params.ownerId, artId)!,
    null,
    {
      title: "测试成片草稿",
      kind: "video",
      content: {
        format: "media",
        blobId: blob.id,
        mimeType: "video/mp4",
        durationMs: 6000,
      },
    },
    params.requestId,
    "production_output",
    null,
    params.runId,
  );
  const snapshotId = newAgentId("snp");
  const spec = {
    type: "local_creation",
    workId: params.workId,
    title: "测试成片草稿",
    scope: "本地混剪出片",
    purpose: "production",
    inputSources: [],
    reviewInputs: [],
    operations: [],
    finalOutput: { operationId: "op-final", outputSlot: "final" },
    requestSource: { requestId: params.requestId, messageId: "msg-src" },
  };
  db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
    .run(snapshotId, JSON.stringify(spec), `dig-${params.runId}`, params.now);
  const runSeq = db.prepare(
    "SELECT COALESCE(MAX(created_seq), 0) + 1 FROM production_runs WHERE conversation_id = ?",
  ).pluck().get(params.conversationId) as number;
  db.prepare(
    `INSERT INTO production_runs(
      id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,source_request_id,title,
      frozen_target_json,state,lease_owner,lease_until,execution_epoch,created_seq,created_at,updated_at
    ) VALUES(?,?,?,?,?,NULL,?,?,NULL,'succeeded',NULL,NULL,1,?,?,?)`,
  ).run(
    params.runId,
    params.ownerId,
    params.conversationId,
    params.workId,
    snapshotId,
    params.requestId,
    "测试成片草稿",
    runSeq,
    params.now,
    params.now,
  );
  db.prepare(
    `INSERT INTO production_operations(
      run_id,id,spec_json,state,output_blob_id,output_revision_id
    ) VALUES(?,'op-final','{"operationId":"op-final","kind":"render","outputSlot":"final"}','succeeded',?,?)`,
  ).run(params.runId, blob.id, rev.id);
  return { artifactId: artId, revisionId: rev.id };
}

test("1. 同回合多步视觉上下文有界折叠：保留用户图、最新一批工具图与近8条/<=16张预算，折叠更早图像且保文字与 JSONL 原件", async t => {
  assert.equal(MAX_PRIOR_VISUAL_TOOL_RESULTS_IN_TURN, 8);
  assert.equal(MAX_PRIOR_VISUAL_IMAGES_IN_TURN, 16);

  const root = await mkdtemp(path.join(tmpdir(), "s25-p5-c2-ctx-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const skillPackages = new SkillPackages(root, defaultSkillsRoot);
  await skillPackages.initialize();
  const host = new PiRuntimeHost({
    dataDir: root,
    skillsRoot: defaultSkillsRoot,
    skillPackages,
    faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] },
  });
  await host.init();

  const makeVisualResult = (tag: string, imageCount: number) => {
    const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
      { type: "text", text: `证据摘要:${tag} 时码=00:01-00:05 评分=0.92 收据=${tag}` },
    ];
    const visualEvidence: Array<{ k: string; d: string }> = [];
    for (let i = 0; i < imageCount; i++) {
      content.push({
        type: "text",
        text: "[Image: original 1280x720, displayed at 512x288. Multiply coordinates by 2.5 to map to original image.]",
      });
      const imageBlock = {
        type: "image" as const,
        data: PNG_1X1_B64,
        mimeType: "image/png",
      };
      content.push(imageBlock);
      visualEvidence.push({
        k: `ev:${tag}:${i}`,
        d: visualImageBlockDigest(imageBlock),
      });
    }
    content.push({ type: "text", text: `结尾转写:${tag}` });
    return { content, details: { tag, visualEvidence, visualForceRefresh: false } };
  };

  const visualReadTool: ToolDefinition = {
    name: "read_artifact",
    label: "读取视觉素材",
    description: "测试读取带图工具",
    parameters: Type.Object({ tag: Type.String(), count: Type.Number() }, { additionalProperties: false }),
    async execute(_id, params) {
      const { tag, count } = params as { tag: string; count: number };
      return makeVisualResult(tag, count);
    },
  };
  const visualInspectTool: ToolDefinition = {
    name: "inspect_shot_candidates",
    label: "选镜核查",
    description: "测试选镜带图工具",
    parameters: Type.Object({ tag: Type.String(), count: Type.Number() }, { additionalProperties: false }),
    async execute(_id, params) {
      const { tag, count } = params as { tag: string; count: number };
      return makeVisualResult(tag, count);
    },
  };

  const binding = {
    providerId: FAUX_PROVIDER,
    modelId: FAUX_TEXT_MODEL,
    connectionId: "offline",
    configurationRevisionId: "p5-c2-ctx",
  };
  const selection = await host.modelForBinding(binding);

  // 1a) 验证条数上限（8 条前序，前序 11 条每条 1 张）+ 第 12 步最新批次并行 2 条（各 2 张）全保 + 用户图全保 + 更早 3 条折叠保文字 + JSONL 原件未篡改
  const tools = [visualReadTool, visualInspectTool];
  const handle = await host.openConversationSession(
    "conv-ctx-count",
    "s1",
    tools,
    tools.map(item => item.name),
    selection,
  );
  t.after(() => { handle.session.dispose(); });

  let capturedBeforeReviewMessages: Message[] = [];
  let capturedAfterReviewMessages: Message[] = [];
  let liveKeysObservedBeforeReview: Set<string> | undefined;
  const priorSteps: Array<{ tool: "inspect_shot_candidates" | "read_artifact"; tag: string; id: string }> = [
    { tool: "inspect_shot_candidates", tag: "step1", id: "tc-1" },
    { tool: "read_artifact", tag: "step2", id: "tc-2" },
    { tool: "inspect_shot_candidates", tag: "step3", id: "tc-3" },
    { tool: "read_artifact", tag: "step4", id: "tc-4" },
    { tool: "inspect_shot_candidates", tag: "step5", id: "tc-5" },
    { tool: "read_artifact", tag: "step6", id: "tc-6" },
    { tool: "inspect_shot_candidates", tag: "step7", id: "tc-7" },
    { tool: "read_artifact", tag: "step8", id: "tc-8" },
    { tool: "inspect_shot_candidates", tag: "step9", id: "tc-9" },
    { tool: "read_artifact", tag: "step10", id: "tc-10" },
    { tool: "inspect_shot_candidates", tag: "step11", id: "tc-11" },
  ];
  host.faux!.setResponses([
    ...priorSteps.map(step => () => fauxAssistantMessage([
      fauxToolCall(step.tool, { tag: step.tag, count: 1 }, { id: step.id }),
    ])),
    // 第 12 步：并行发出 2 条最新工具结果（每条 2 张图），在最后一条 assistant 之后必须 100% 全部原样保留
    () => fauxAssistantMessage([
      fauxToolCall("read_artifact", { tag: "step12a", count: 2 }, { id: "tc-12a" }),
      fauxToolCall("inspect_shot_candidates", { tag: "step12b", count: 2 }, { id: "tc-12b" }),
    ]),
    // 第 13 步：核查投影窗口折叠效果与 collectLiveContextVisualKeys，随后主动再次调用 read_artifact 复看被折叠的 step1
    (ctx: Context) => {
      capturedBeforeReviewMessages = ctx.messages;
      liveKeysObservedBeforeReview = collectLiveContextVisualKeys(
        handle.session.sessionManager.buildSessionProjection().messages,
      );
      return fauxAssistantMessage([
        fauxToolCall("read_artifact", { tag: "step1", count: 1 }, { id: "tc-recheck-step1" }),
      ]);
    },
    // 第 14 步：确认复看已被折叠的 step1 时可真实重新拿到 image 块（防复看死锁）
    (ctx: Context) => {
      capturedAfterReviewMessages = ctx.messages;
      return fauxAssistantMessage("多步看图核验与复看闭环完成。");
    },
  ]);

  await handle.session.prompt("请连续核验全部素材画面", {
    images: [{ type: "image", data: PNG_1X1_B64, mimeType: "image/png" }],
  });

  assert.ok(capturedBeforeReviewMessages.length > 0, "必须捕获到第 13 步送往模型的投影消息");
  const userMsg = capturedBeforeReviewMessages.find(m => m.role === "user");
  assert.ok(userMsg && Array.isArray(userMsg.content), "用户首条消息必须存在");
  assert.equal(
    userMsg.content.filter(b => b.type === "image").length,
    1,
    "用户消息自带附件图像绝不可折叠",
  );

  const toolResults = capturedBeforeReviewMessages.filter(
    (m): m is Extract<Message, { role: "toolResult" }> => m.role === "toolResult",
  );
  assert.equal(toolResults.length, 13, "应包含 11 条前序 + 2 条最新批次共 13 条 toolResult");

  // step1、step2、step3 超出最近 8 条前序窗口 -> 必须折叠 image 块，但 100% 保留文字并移除尺寸行
  for (const [idx, expected] of [
    [0, { tag: "step1", toolName: "inspect_shot_candidates" }],
    [1, { tag: "step2", toolName: "read_artifact" }],
    [2, { tag: "step3", toolName: "inspect_shot_candidates" }],
  ] as const) {
    const tr = toolResults[idx]!;
    const images = tr.content.filter(b => b.type === "image");
    const texts = tr.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map(b => b.text);
    assert.equal(images.length, 0, `${expected.tag} 的图像块必须已折叠`);
    assert.ok(texts.some(line => line.includes(`证据摘要:${expected.tag}`)), `${expected.tag} 必须完整保留开头文字记录`);
    assert.ok(texts.some(line => line.includes(`结尾转写:${expected.tag}`)), `${expected.tag} 必须完整保留结尾文字记录`);
    assert.equal(
      texts.some(line => line.startsWith("[Image: original ")),
      false,
      `${expected.tag} 紧贴被折叠图像的纯尺寸行必须已移除`,
    );
    const foldNotices = texts.filter(line =>
      line === `[本回合前序步骤曾提取画面（tool=${expected.toolName}），图像字节已从当前请求上下文折叠以降低延迟；文字记录与作品记忆完整保留，如需复看可再次调用 ${expected.toolName}]`,
    );
    assert.equal(foldNotices.length, 1, `${expected.tag} 每条 toolResult 必须且仅插入 1 条折叠说明`);
  }

  // step4..step11 落在最近 8 条前序窗口（共 8 张 <= 16 张）-> 必须保留原始图像
  for (let idx = 3; idx <= 10; idx++) {
    const tr = toolResults[idx]!;
    assert.equal(tr.content.filter(b => b.type === "image").length, 1, `近期前序第 ${idx + 1} 条 toolResult 应保留 1 张图像`);
  }

  // step12a、step12b 位于最后一条 assistant 之后 -> 最新一批全部图像 100% 保留
  for (const idx of [11, 12]) {
    const tr = toolResults[idx]!;
    assert.equal(tr.content.filter(b => b.type === "image").length, 2, `最新批次第 ${idx + 1} 条 toolResult 应保留全部 2 张图像`);
  }

  // P5-C2-FIX3 闭环断言：collectLiveContextVisualKeys 必须排除滑出窗口的 step1/step2/step3，保留 step4..step11 与 step12a/step12b，
  // 且第 13 步再次调用 read_artifact 复看 step1 时（与早期同 evidenceKey），第 14 步必须真实收到 1 张图像块而不被幽灵去重！
  const liveKeys: Set<string> | undefined = liveKeysObservedBeforeReview;
  assert.ok(liveKeys !== undefined, "必须在第 13 步核验 collectLiveContextVisualKeys");
  for (const foldedTag of ["step1", "step2", "step3"]) {
    assert.equal(
      liveKeys.has(`ev:${foldedTag}:0`),
      false,
      `被折叠的早期 ${foldedTag} 不得继续停留在 collectLiveContextVisualKeys 中`,
    );
  }
  for (const liveTag of ["step4", "step5", "step6", "step7", "step8", "step9", "step10", "step11", "step12a", "step12b"]) {
    assert.equal(
      liveKeys.has(`ev:${liveTag}:0`),
      true,
      `仍在活跃窗口或最新批次中的 ${liveTag} 应继续保留在 collectLiveContextVisualKeys 中`,
    );
  }
  const afterReviewToolResults = capturedAfterReviewMessages.filter(
    (m): m is Extract<Message, { role: "toolResult" }> => m.role === "toolResult",
  );
  assert.equal(afterReviewToolResults.length, 14);
  const recheckStep1Result = afterReviewToolResults[13]!;
  assert.equal(
    recheckStep1Result.content.filter(b => b.type === "image").length,
    1,
    "再次调用 read_artifact 复看已折叠的早期帧 step1 时必须真实重新送达全部 1 张 image 块，绝不触发复看死锁",
  );

  // 验证持久化 JSONL 文件中的原始图像未被篡改
  const sessionFile = handle.session.sessionManager.getSessionFile();
  assert.ok(sessionFile, "真实会话应落盘 JSONL 文件");
  const jsonl = await readFile(sessionFile, "utf8");
  const persistedToolResultLines = jsonl
    .split("\n")
    .filter(Boolean)
    .map(line => JSON.parse(line) as { type?: string; message?: { role?: string; content?: Array<{ type?: string; text?: string }> } })
    .filter(entry => entry.type === "message" && entry.message?.role === "toolResult");
  assert.equal(persistedToolResultLines.length, 14);
  const expectedImageCounts = [...Array(11).fill(1), 2, 2, 1];
  persistedToolResultLines.forEach((entry, idx) => {
    const persistedImages = (entry.message?.content ?? []).filter(b => b.type === "image");
    assert.equal(
      persistedImages.length,
      expectedImageCounts[idx],
      `持久 JSONL 中第 ${idx + 1} 条 toolResult 原始 ${expectedImageCounts[idx]} 张图像不得被篡改`,
    );
  });

  // 1b) 验证前序累计 16 张图像预算上限：前序 3 条分别为 10 张、6 张、6 张 -> 从后往前只能保留最近 2 条（12 张），第 3 条（+10=22>16）被折叠
  const handleBudget = await host.openConversationSession(
    "conv-ctx-budget",
    "s1",
    tools,
    tools.map(item => item.name),
    selection,
  );
  t.after(() => { handleBudget.session.dispose(); });

  let capturedBudgetMessages: Message[] = [];
  host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("read_artifact", { tag: "b1-10img", count: 10 }, { id: "tb-1" })]),
    () => fauxAssistantMessage([fauxToolCall("read_artifact", { tag: "b2-6img", count: 6 }, { id: "tb-2" })]),
    () => fauxAssistantMessage([fauxToolCall("read_artifact", { tag: "b3-6img", count: 6 }, { id: "tb-3" })]),
    // 最新批次自身含 8 张图（不占用前序 16 张预算，100% 保留）
    () => fauxAssistantMessage([fauxToolCall("inspect_shot_candidates", { tag: "b4-latest8", count: 8 }, { id: "tb-4" })]),
    (ctx: Context) => {
      capturedBudgetMessages = ctx.messages;
      return fauxAssistantMessage("预算验证完成。");
    },
  ]);

  await handleBudget.session.prompt("测试前序图像张数预算上限");
  const budgetResults = capturedBudgetMessages.filter(
    (m): m is Extract<Message, { role: "toolResult" }> => m.role === "toolResult",
  );
  assert.equal(budgetResults.length, 4);
  assert.equal(budgetResults[0]!.content.filter(b => b.type === "image").length, 0, "第 1 条(10张)加入后会超 16 张上限，必须折叠");
  assert.equal(budgetResults[1]!.content.filter(b => b.type === "image").length, 6, "第 2 条(6张)在 16 张预算内，应保留");
  assert.equal(budgetResults[2]!.content.filter(b => b.type === "image").length, 6, "第 3 条(6张)在 16 张预算内，应保留");
  assert.equal(budgetResults[3]!.content.filter(b => b.type === "image").length, 8, "最新批次(8张)位于最后一条 assistant 之后，100% 保留");
});

test("2. 首步零进展超时与中途 Connection error 不重试（保 M7 契约），回合中途零输出 Request timed out 自动回卷重试成功且工具不重跑", { timeout: 30_000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), "s25-p5-c2-retry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const db = openAgentDatabase(root);
  const clock = () => BASE_NOW;
  const hub = new EventHub();
  const blobs = new ProductionBlobs(db, root, clock);
  const retention = new MediaRetention(db, blobs, clock, 30);
  const production = new ProductionService(db, clock, hub, () => OFFLINE_QUOTE_CATALOG, blobs, undefined, true);
  const skillPackages = new SkillPackages(root, defaultSkillsRoot);
  await skillPackages.initialize();
  const host = new PiRuntimeHost({
    dataDir: root,
    skillsRoot: defaultSkillsRoot,
    skillPackages,
    faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] },
  });
  await host.init();
  const edits = new EditService(db, clock, hub, production, undefined, host.judgeEdit.bind(host));
  const businessTools = new BusinessTools(
    db, clock, () => OFFLINE_QUOTE_CATALOG, undefined, blobs, undefined, production, undefined, false, undefined, edits,
  );

  let demoToolRuns = 0;
  const toolFactory = (holder: { current: ActiveRequestContext | null }): ToolDefinition[] => {
    const built = buildAgentTools(holder, businessTools, { blobs }, {
      root: defaultSkillsRoot,
      directories: () => skillPackages.resources().skills.map(s => s.baseDir),
    });
    return built.map(tool => {
      if (tool.name !== "list_production") return tool;
      return {
        ...tool,
        parameters: Type.Object({ tag: Type.Optional(Type.String()) }, { additionalProperties: false }),
        async execute(_id, params) {
          demoToolRuns += 1;
          return {
            content: [{ type: "text", text: JSON.stringify({ ok: true, tag: (params as { tag?: string }).tag ?? "", run: demoToolRuns }) }],
            details: { ok: true, run: demoToolRuns },
          };
        },
      };
    });
  };

  const registry = new ConversationRunnerRegistry({
    db,
    clock,
    hub,
    host,
    blobs,
    productionAvailable: true,
    toolFactory,
    transientRetry: { maxRetries: 3, delaysMs: [10, 10, 10] },
  });
  const models = [{
    binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "offline", configurationRevisionId: "p5-c2-retry" },
    name: "Faux", kind: "text" as const, features: ["chat", "tools"] as const, availability: "configured" as const, verificationNote: "t", isDefault: true,
  }];
  const service = new AgentService({
    providerConnections: false, importedSettings: [], retention, db, clock, hub, host, blobs, registry, edits,
    catalog: () => OFFLINE_QUOTE_CATALOG, models: models as never, defaultTextBinding: () => models[0]!.binding,
    skills: () => skillPackages.summaries(), skillPackages, displayName: "测试", production,
  });
  service.recover();
  t.after(async () => { await edits.close(); await service.close(); host.dispose(); if (db.open) db.close(); });

  // 2a) 首步无工具进展（currentToolCount === 0）遇到 "Request timed out." -> 0 重试，立即 failed 且通知精确一致
  const convFirstStep = service.createConversation(OWNER_ID, { commandId: "cmd-first-to", title: "首步超时不重试" }).conversation;
  let firstStepCalls = 0;
  host.faux!.setResponses([
    () => { firstStepCalls += 1; return fauxAssistantMessage("", { stopReason: "error", errorMessage: "Request timed out." }); },
    () => { firstStepCalls += 1; return fauxAssistantMessage("不应被首步重试调用"); },
  ]);
  const rFirst = await service.sendMessage(OWNER_ID, convFirstStep.id, chatInput("首步即超时"));
  await waitIdle(db, convFirstStep.id);
  assert.equal(firstStepCalls, 1, "首步无工具进展超时必须 0 重试");
  assert.equal(getRequestRow(db, OWNER_ID, rFirst.receipt.requestId)?.state, "failed");
  const firstNotice = service.snapshot(OWNER_ID, convFirstStep.id).messages.items.filter(m => m.role === "system_notice").at(-1)?.text;
  assert.equal(firstNotice, "文本模型请求超时，消息已保留；请稍后重试，或检查网络与代理。");
  assert.equal(readTurnDiagnostic(db, rFirst.receipt.requestId).retries.length, 0);

  // 2b) 第 1 步执行工具成功，第 2 步零输出 "Request timed out." -> 回卷重试 1 次后成功完成，工具只跑 1 次
  const convMidTimeout = service.createConversation(OWNER_ID, { commandId: "cmd-mid-to", title: "中途超时自动继续" }).conversation;
  demoToolRuns = 0;
  host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("list_production", { tag: "t1" }, { id: "tc-probe-1" })]),
    () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "Request timed out." }),
    () => fauxAssistantMessage("重试后顺利完成最终总结。"),
  ]);
  const rMidTimeout = await service.sendMessage(OWNER_ID, convMidTimeout.id, chatInput("中途超时恢复"));
  await waitIdle(db, convMidTimeout.id);
  assert.equal(demoToolRuns, 1, "中途回卷重试绝不能重跑已提交工具");
  assert.equal(getRequestRow(db, OWNER_ID, rMidTimeout.receipt.requestId)?.state, "completed");
  const midTimeoutReply = service.snapshot(OWNER_ID, convMidTimeout.id).messages.items.filter(m => m.role === "assistant").at(-1)?.text;
  assert.equal(midTimeoutReply, "重试后顺利完成最终总结。");
  const midTimeoutDiag = readTurnDiagnostic(db, rMidTimeout.receipt.requestId);
  assert.equal(midTimeoutDiag.retries.length, 1);
  assert.equal(midTimeoutDiag.retries[0]?.kind, "mid_turn_continue");
  assert.equal(midTimeoutDiag.retries[0]?.failureCategory, "request_timeout");
  assert.equal(midTimeoutDiag.retries[0]?.completed, true);

  // 2c) 第 1 步执行工具成功，第 2 步返回 "Connection error." -> 保持 M7 原契约 0 重试、精确失败提示
  const convMidConn = service.createConversation(OWNER_ID, { commandId: "cmd-mid-conn", title: "中途断连保 M7 契约" }).conversation;
  demoToolRuns = 0;
  let midConnModelCalls = 0;
  host.faux!.setResponses([
    () => { midConnModelCalls += 1; return fauxAssistantMessage([fauxToolCall("list_production", { tag: "t2" }, { id: "tc-probe-2" })]); },
    () => { midConnModelCalls += 1; return fauxAssistantMessage("", { stopReason: "error", errorMessage: "Connection error." }); },
    () => { midConnModelCalls += 1; return fauxAssistantMessage("不应触发 Connection error 中途重试"); },
  ]);
  const rMidConn = await service.sendMessage(OWNER_ID, convMidConn.id, chatInput("中途断连保持立即失败"));
  await waitIdle(db, convMidConn.id);
  assert.equal(demoToolRuns, 1);
  assert.equal(midConnModelCalls, 2, "Connection error 必须保持 M7 原有 0 重试契约");
  assert.equal(getRequestRow(db, OWNER_ID, rMidConn.receipt.requestId)?.state, "failed");
  const midConnDiag = readTurnDiagnostic(db, rMidConn.receipt.requestId);
  assert.equal(midConnDiag.retries.length, 0);
  const midConnNotice = service.snapshot(OWNER_ID, convMidConn.id).messages.items.filter(m => m.role === "system_notice").at(-1)?.text;
  assert.equal(midConnNotice, "暂时无法连接文本模型，消息已保留；请稍后重试。");
});

test("3. 本回合已有已验 succeeded 本地渲染成片，但末步重试耗尽仍超时失败：终态 failed 且通知保留原超时文案并追加成片就绪披露", { timeout: 30_000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), "s25-p5-c2-render-notice-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const db = openAgentDatabase(root);
  const clock = () => BASE_NOW;
  const hub = new EventHub();
  const blobs = new ProductionBlobs(db, root, clock);
  const retention = new MediaRetention(db, blobs, clock, 30);
  const production = new ProductionService(db, clock, hub, () => OFFLINE_QUOTE_CATALOG, blobs, undefined, true);
  const skillPackages = new SkillPackages(root, defaultSkillsRoot);
  await skillPackages.initialize();
  const host = new PiRuntimeHost({
    dataDir: root,
    skillsRoot: defaultSkillsRoot,
    skillPackages,
    faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] },
  });
  await host.init();
  const edits = new EditService(db, clock, hub, production, undefined, host.judgeEdit.bind(host));
  const businessTools = new BusinessTools(
    db, clock, () => OFFLINE_QUOTE_CATALOG, undefined, blobs, undefined, production, undefined, false, undefined, edits,
  );

  let activeWorkId = "";
  const seededRunId = newAgentId("run");
  const toolFactory = (holder: { current: ActiveRequestContext | null }): ToolDefinition[] => {
    const built = buildAgentTools(holder, businessTools, { blobs }, {
      root: defaultSkillsRoot,
      directories: () => skillPackages.resources().skills.map(s => s.baseDir),
    });
    return built.map(tool => {
      if (tool.name === "render_project") {
        const { prepareArguments: _ignoredPrepareArguments, ...restTool } = tool;
        return {
          ...restTool,
          parameters: Type.Object({ workId: Type.String() }, { additionalProperties: false }),
          async execute() {
            const active = holder.current!;
            const output = seedSucceededLocalRenderRun(db, blobs, {
              ownerId: active.actorId,
              conversationId: active.conversationId,
              workId: activeWorkId,
              requestId: active.requestId,
              runId: seededRunId,
              now: BASE_NOW,
            });
            return {
              content: [{ type: "text", text: JSON.stringify({ runId: seededRunId, state: "succeeded", ...output }) }],
              details: { runId: seededRunId, state: "succeeded", ...output },
            };
          },
        };
      }
      if (tool.name === "list_production") {
        return {
          ...tool,
          parameters: Type.Object({ ok: Type.Optional(Type.Boolean()) }, { additionalProperties: false }),
          async execute() {
            return { content: [{ type: "text", text: "{\"checked\":true}" }], details: { checked: true } };
          },
        };
      }
      return tool;
    });
  };

  const registry = new ConversationRunnerRegistry({
    db,
    clock,
    hub,
    host,
    blobs,
    productionAvailable: true,
    toolFactory,
    transientRetry: { maxRetries: 4, delaysMs: [10, 10, 10, 10] },
  });
  const models = [{
    binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "offline", configurationRevisionId: "p5-c2-render" },
    name: "Faux", kind: "text" as const, features: ["chat", "tools"] as const, availability: "configured" as const, verificationNote: "t", isDefault: true,
  }];
  const service = new AgentService({
    providerConnections: false, importedSettings: [], retention, db, clock, hub, host, blobs, registry, edits,
    catalog: () => OFFLINE_QUOTE_CATALOG, models: models as never, defaultTextBinding: () => models[0]!.binding,
    skills: () => skillPackages.summaries(), skillPackages, displayName: "测试", production,
  });
  service.recover();
  t.after(async () => { await edits.close(); await service.close(); host.dispose(); if (db.open) db.close(); });

  const conv = service.createConversation(OWNER_ID, { commandId: "cmd-render-fail", title: "已成片末步超时披露" }).conversation;
  activeWorkId = createWork(db, BASE_NOW, { ownerId: OWNER_ID, conversationId: conv.id }, "成片披露作品").id;

  let modelCalls = 0;
  host.faux!.setResponses([
    // 第 1 步：render_project 与另一只读工具同批调用 -> 落库已验 succeeded 成片并继续进入第 2 步总结
    () => {
      modelCalls += 1;
      return fauxAssistantMessage([
        fauxToolCall("render_project", { workId: activeWorkId }, { id: "tc-render-1" }),
        fauxToolCall("list_production", { ok: true }, { id: "tc-check-1" }),
      ]);
    },
    // 第 2 步：首次 + 2 次有界重试（maxStepRetries=min(2,4)=2）均返回 Request timed out. -> 耗尽失败
    () => { modelCalls += 1; return fauxAssistantMessage("", { stopReason: "error", errorMessage: "Request timed out." }); },
    () => { modelCalls += 1; return fauxAssistantMessage("", { stopReason: "error", errorMessage: "Request timed out." }); },
    () => { modelCalls += 1; return fauxAssistantMessage("", { stopReason: "error", errorMessage: "Request timed out." }); },
    () => { modelCalls += 1; return fauxAssistantMessage("不应超过 2 次中途超时重试"); },
  ]);

  const sent = await service.sendMessage(OWNER_ID, conv.id, chatInput("渲染完整成片并总结"));
  await waitIdle(db, conv.id);

  assert.equal(modelCalls, 4, "1 次首步工具 + 1 次末步初试 + 2 次有界超时重试 = 4 次模型调用");
  assert.equal(getRequestRow(db, OWNER_ID, sent.receipt.requestId)?.state, "failed");
  const diag = readTurnDiagnostic(db, sent.receipt.requestId);
  assert.equal(diag.retries.length, 2, "midTurnTransportCategory 重试上限必须封顶为 2 次");
  assert.ok(diag.retries.every(r => r.failureCategory === "request_timeout" && r.kind === "mid_turn_continue"));

  const notice = service.snapshot(OWNER_ID, conv.id).messages.items.filter(m => m.role === "system_notice").at(-1)?.text;
  assert.equal(
    notice,
    "文本模型请求超时，消息已保留；请稍后重试，或检查网络与代理。本回合已生成的成片已在作品卡保存就绪，可直接预览或下载，无需重新发起整片渲染。",
  );
});

test("4. 孤儿系统接续请求纵深守卫（qc_cont: / cont-qc: / cont:）：无 director_continuations 行时立即静默 stopped，0 模型调用，不刷停止提示", { timeout: 30_000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), "s25-p5-c2-orphan-cont-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const db = openAgentDatabase(root);
  const clock = () => BASE_NOW;
  const hub = new EventHub();
  const blobs = new ProductionBlobs(db, root, clock);
  const retention = new MediaRetention(db, blobs, clock, 30);
  const production = new ProductionService(db, clock, hub, () => OFFLINE_QUOTE_CATALOG, blobs, undefined, true);
  const skillPackages = new SkillPackages(root, defaultSkillsRoot);
  await skillPackages.initialize();
  const host = new PiRuntimeHost({
    dataDir: root,
    skillsRoot: defaultSkillsRoot,
    skillPackages,
    faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] },
  });
  await host.init();
  const edits = new EditService(db, clock, hub, production, undefined, host.judgeEdit.bind(host));
  const businessTools = new BusinessTools(
    db, clock, () => OFFLINE_QUOTE_CATALOG, undefined, blobs, undefined, production, undefined, false, undefined, edits,
  );
  const toolFactory = (holder: { current: ActiveRequestContext | null }): ToolDefinition[] =>
    buildAgentTools(holder, businessTools, { blobs }, {
      root: defaultSkillsRoot,
      directories: () => skillPackages.resources().skills.map(s => s.baseDir),
    });

  const registry = new ConversationRunnerRegistry({
    db, clock, hub, host, blobs, productionAvailable: true, toolFactory,
  });
  const models = [{
    binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "offline", configurationRevisionId: "p5-c2-orphan" },
    name: "Faux", kind: "text" as const, features: ["chat", "tools"] as const, availability: "configured" as const, verificationNote: "t", isDefault: true,
  }];
  const service = new AgentService({
    providerConnections: false, importedSettings: [], retention, db, clock, hub, host, blobs, registry, edits,
    catalog: () => OFFLINE_QUOTE_CATALOG, models: models as never, defaultTextBinding: () => models[0]!.binding,
    skills: () => skillPackages.summaries(), skillPackages, displayName: "测试", production,
  });
  service.recover();
  t.after(async () => { await edits.close(); await service.close(); host.dispose(); if (db.open) db.close(); });

  const conv = service.createConversation(OWNER_ID, { commandId: "cmd-orphan-conv", title: "孤儿接续守卫" }).conversation;
  let modelCalls = 0;
  host.faux!.setResponses([
    () => { modelCalls += 1; return fauxAssistantMessage("绝不可被孤儿接续触发"); },
  ]);

  const bindingJson = JSON.stringify({
    providerId: FAUX_PROVIDER,
    modelId: FAUX_TEXT_MODEL,
    connectionId: "offline",
    configurationRevisionId: "orphan-test",
  });

  const orphanCommands = ["qc_cont:orphan-1", "cont-qc:orphan-2", "cont:orphan-3"];
  const insertedRequestIds: string[] = [];

  for (const commandId of orphanCommands) {
    const reqId = newAgentId("req");
    const msgId = newAgentId("msg");
    insertedRequestIds.push(reqId);
    const msgSeq = nextSeq(db, "messages", conv.id);
    const queueSeq = db.prepare(
      "SELECT COALESCE(MAX(queue_seq), 0) + 1 FROM requests WHERE conversation_id = ?",
    ).pluck().get(conv.id) as number;

    db.prepare(
      `INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,text,target_json,references_json,created_seq,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,NULL,'{}',?,?,?)`,
    ).run(
      msgId,
      conv.id,
      OWNER_ID,
      reqId,
      "user",
      "chat",
      "queued",
      "[frame-system-continuation] 自动接续内部触发消息",
      msgSeq,
      BASE_NOW,
      BASE_NOW,
    );
    db.prepare(
      `INSERT INTO requests(
        id,conversation_id,owner_id,command_id,text,target_json,skill_id,model_id,mode,queue_seq,
        state,execution_epoch,stop_requested,delivery_closed,message_id,model_binding_json,created_at,updated_at
      ) VALUES(?,?,?,?,?,NULL,NULL,NULL,'new',?,'queued',NULL,0,0,?,?,?,?)`,
    ).run(
      reqId,
      conv.id,
      OWNER_ID,
      commandId,
      "[frame-system-continuation] 自动接续内部触发消息",
      queueSeq,
      msgId,
      bindingJson,
      BASE_NOW,
      BASE_NOW,
    );
  }

  registry.kick(conv.id);
  await waitIdle(db, conv.id);

  assert.equal(modelCalls, 0, "孤儿系统接续请求绝不可落入普通域调用模型");
  for (const reqId of insertedRequestIds) {
    assert.equal(getRequestRow(db, OWNER_ID, reqId)?.state, "stopped", `孤儿接续 ${reqId} 必须立即以 stopped 终止`);
  }
  const notices = service.snapshot(OWNER_ID, conv.id).messages.items.filter(m => m.role === "system_notice");
  assert.equal(notices.length, 0, "孤儿系统接续静默终止时不得刷出“本回合已停止”系统提示");
});
