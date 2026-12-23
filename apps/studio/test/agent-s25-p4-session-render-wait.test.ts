import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall, Type } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { AgentService } from "../src/server/agent/agent-service.js";
import { getRequestRow } from "../src/server/agent/conversation-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import { EditService } from "../src/server/agent/edit-service.js";
import { EventHub } from "../src/server/agent/event-log.js";
import {
  ConversationRunnerRegistry,
  DEFAULT_LOCAL_RENDER_WAIT_MS,
} from "../src/server/agent/executor.js";
import { MediaRetention } from "../src/server/agent/media-retention.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL, OFFLINE_QUOTE_CATALOG } from "../src/server/agent/offline.js";
import { buildAgentSystemPrompt, PiRuntimeHost } from "../src/server/agent/pi-runtime.js";
import { buildAgentTools, BusinessTools, type ActiveRequestContext } from "../src/server/agent/pi-tools.js";
import { prepareEditVideoArguments, prepareRenderProjectArguments } from "../src/server/agent/render-project-args.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { ProductionService } from "../src/server/agent/production-service.js";
import { SkillPackages } from "../src/server/agent/skill-packages.js";
import { newAgentId } from "../src/server/agent/util.js";
import type { MessageInput } from "../src/shared/agent/generated/contracts.js";

const OWNER_ID = "local-owner";
const BASE_NOW = "2026-12-23T12:00:00.000Z";
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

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

function seedLocalRunningRun(
  db: AgentDatabase,
  params: {
    ownerId: string;
    conversationId: string;
    workId: string;
    requestId: string;
    runId: string;
    now: string;
    leaseOwner?: string | null;
    leaseUntil?: string | null;
  },
): void {
  const snapshotId = newAgentId("snp");
  const spec = {
    type: "local_creation",
    workId: params.workId,
    title: "本地 1080p 成片",
    scope: "测试慢速本地渲染",
    purpose: "draft",
    inputSources: [],
    reviewInputs: [],
    operations: [],
    finalOutput: { operationId: "op-1", outputSlot: "final" },
    requestSource: { requestId: params.requestId, messageId: "msg-placeholder" },
  };
  db.prepare(
    "INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)",
  ).run(snapshotId, JSON.stringify(spec), `dig-${params.runId}`, params.now);
  const seq = (db.prepare(
    "SELECT COALESCE(MAX(created_seq), 0) + 1 FROM production_runs WHERE conversation_id = ?",
  ).pluck().get(params.conversationId) as number);
  db.prepare(
    `INSERT INTO production_runs(
      id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,source_request_id,title,
      frozen_target_json,state,lease_owner,lease_until,execution_epoch,created_seq,created_at,updated_at
    ) VALUES(?,?,?,?,?,NULL,?,?,NULL,'running',?,?,1,?,?,?)`,
  ).run(
    params.runId,
    params.ownerId,
    params.conversationId,
    params.workId,
    snapshotId,
    params.requestId,
    "本地 1080p 成片",
    params.leaseOwner ?? "worker-1",
    params.leaseUntil ?? "2099-01-01T00:00:00.000Z",
    seq,
    params.now,
    params.now,
  );
}

test("1. 普通首轮 AGENT_SYSTEM_PROMPT 统一待审字幕直出、授权 lipSync/dataCards、1280px 细部复核与禁 bash sleep 规则", () => {
  for (const hasCreativeRunner of [true, false]) {
    const prompt = buildAgentSystemPrompt(hasCreativeRunner, "normal");
    assert.equal(
      prompt.includes("一律经 create_subtitles 校对认可后绑定"),
      false,
      "必须消除旧阻塞句，与 continuation 口径完全一致",
    );
    assert.match(prompt, /先调 create_subtitles 生成时间码字幕草稿，再直接绑定 parameters\.subtitles/);
    assert.match(prompt, /绝不调 confirm_review 伪造认可/);
    assert.match(prompt, /lipSync:\s*\{\s*enabled:\s*true,\s*speakerName,\s*identityReference:\s*\{\s*artifactId,\s*revisionId\s*\}\s*\}/);
    assert.match(prompt, /originalGain:\s*0/);
    assert.match(prompt, /copy_if_compatible/);
    assert.match(prompt, /dataCards/);
    assert.match(prompt, /512px/);
    assert.match(prompt, /1280px/);
    assert.match(prompt, /read_artifact/);
    assert.match(prompt, /image_patch/);
    assert.match(prompt, /trackRegion:true/);
    assert.match(prompt, /等待本轮本地渲染进展直接调用 read_run（宿主自动事件等待），严禁调用 bash sleep 空等轮询/);
    if (hasCreativeRunner) {
      assert.match(prompt, /阅读技能参考文件用原生 read/);
    } else {
      assert.match(prompt, /阅读技能参考文件用 read_skill_file/);
    }
  }
});

test("2. pi-runtime beforeToolCall 统一信任注册业务工具自带 prepareArguments，同时严拦未规范化未知键与类型强转", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "s25-p4-c1-prep-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const skillPackages = new SkillPackages(dir, defaultSkillsRoot);
  await skillPackages.initialize();
  const host = new PiRuntimeHost({
    dataDir: dir,
    skillsRoot: defaultSkillsRoot,
    skillPackages,
    faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] },
  });
  await host.init();
  t.after(() => host.dispose());

  const executedArgs: Array<{ tool: string; args: unknown }> = [];
  const normalizeDemoEditArgs = (raw: unknown): unknown => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
    const rec = { ...(raw as Record<string, unknown>) };
    if (typeof rec.mode === "string") {
      rec.action = rec.mode;
      delete rec.mode;
    }
    return rec;
  };

  const preparedBusinessTool: ToolDefinition = {
    name: "custom_prepared_tool",
    label: "受控规范化工具",
    description: "带 prepareArguments 的注册业务工具",
    parameters: Type.Object({
      action: Type.String(),
      count: Type.Number(),
    }, { additionalProperties: false }),
    prepareArguments: normalizeDemoEditArgs,
    async execute(_id, params) {
      executedArgs.push({ tool: "custom_prepared_tool", args: params });
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, params }) }], details: { ok: true } };
    },
  };

  const strictPlainTool: ToolDefinition = {
    name: "custom_strict_tool",
    label: "无 prepareArguments 严格工具",
    description: "未挂载 prepareArguments 的普通业务工具",
    parameters: Type.Object({
      count: Type.Number(),
    }, { additionalProperties: false }),
    async execute(_id, params) {
      executedArgs.push({ tool: "custom_strict_tool", args: params });
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, params }) }], details: { ok: true } };
    },
  };

  const binding = {
    providerId: FAUX_PROVIDER,
    modelId: FAUX_TEXT_MODEL,
    connectionId: "offline",
    configurationRevisionId: "p4-c1",
  };
  const selection = await host.modelForBinding(binding);
  const tools = [preparedBusinessTool, strictPlainTool];
  const handle = await host.openConversationSession(
    "conv-prep",
    "s1",
    tools,
    tools.map(item => item.name),
    selection,
  );
  t.after(() => { handle.session.dispose(); });

  const toolResults = new Map<string, { toolName: string; isError: boolean; text: string }>();
  handle.session.subscribe(event => {
    if (event.type === "tool_execution_end") {
      const result = event.result as { content?: Array<{ type?: string; text?: string }> } | undefined;
      const text = result?.content?.filter(b => b.type === "text").map(b => b.text ?? "").join("\n") ?? "";
      toolResults.set(event.toolCallId, { toolName: event.toolName, isError: Boolean(event.isError), text });
    }
  });

  // 1) 注册业务工具使用 prepareArguments 将合法别名 mode -> action 规范化 -> 放行执行
  // 2) 同工具传字符串 "7" 给 number（Ajv 隐式类型强转）-> beforeToolCall 严格拦截（block: true）
  // 3) 同工具传未在 prepareArguments 处理的多余未知键 extraField -> Ajv 剥离导致与 expectedArgs 不等 -> 严格拦截
  // 4) 未挂载 prepareArguments 的业务工具传字符串 "3" 给 number -> 严格拦截
  host.faux!.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall("custom_prepared_tool", { mode: "patch", count: 2 }, { id: "tc-ok" }),
      fauxToolCall("custom_prepared_tool", { mode: "patch", count: "7" }, { id: "tc-coerce" }),
      fauxToolCall("custom_prepared_tool", { mode: "patch", count: 3, extraField: "unplanned" }, { id: "tc-extra" }),
      fauxToolCall("custom_strict_tool", { count: "3" }, { id: "tc-plain-coerce" }),
    ]),
    () => fauxAssistantMessage("测试完成。"),
  ]);

  await handle.session.prompt("执行工具参数严格比对测试");

  assert.equal(executedArgs.length, 1, "只有经白名单 prepareArguments 合法规范化且无隐式强转/未知键的调用允许执行");
  assert.deepEqual(executedArgs[0], { tool: "custom_prepared_tool", args: { action: "patch", count: 2 } });

  assert.equal(toolResults.size, 4);
  assert.equal(toolResults.get("tc-ok")?.isError, false);
  assert.equal(toolResults.get("tc-coerce")?.isError, true);
  assert.match(toolResults.get("tc-coerce")!.text, /不符合严格类型合同|Validation failed/);
  assert.equal(toolResults.get("tc-extra")?.isError, true);
  assert.match(toolResults.get("tc-extra")!.text, /不符合严格类型合同|Validation failed/);
  assert.equal(toolResults.get("tc-plain-coerce")?.isError, true);
  assert.match(toolResults.get("tc-plain-coerce")!.text, /不符合严格类型合同|Validation failed/);
});

test("3. DEFAULT_LOCAL_RENDER_WAIT_MS=90_000：慢速渲染(>4500ms)单次复查事件直出终态，steer/stop/lease_lost 均 <300ms 立即唤醒", { timeout: 45_000 }, async t => {
  assert.equal(DEFAULT_LOCAL_RENDER_WAIT_MS, 90_000);

  const root = await mkdtemp(path.join(tmpdir(), "s25-p4-c1-wait-"));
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

  // 注入受控包装以精确记录每次复查 read_run 的实际阻塞时长与唤醒节点
  let onSecondReadRunEnter: (() => void) | null = null;
  let readRunCallsInTurn = 0;
  let lastSecondReadRunDurationMs = 0;
  let currentConvId = "";
  let currentWorkId = "";
  let activeRunId = "";

  const toolFactory = (holder: { current: ActiveRequestContext | null }): ToolDefinition[] => {
    const built = buildAgentTools(holder, businessTools, { blobs }, {
      root: defaultSkillsRoot,
      directories: () => skillPackages.resources().skills.map(s => s.baseDir),
    });
    return built.map(tool => {
      if (tool.name !== "read_run") return tool;
      return {
        ...tool,
        execute: async (id, params, sig, onUpd, ctx) => {
          readRunCallsInTurn += 1;
          const callNo = readRunCallsInTurn;
          if (callNo === 1 && holder.current) {
            // 在首读前把模拟本轮受理的本地渲染落库为 running（source_request_id = 当前 requestId）
            seedLocalRunningRun(db, {
              ownerId: OWNER_ID,
              conversationId: currentConvId,
              workId: currentWorkId,
              requestId: holder.current.requestId,
              runId: activeRunId,
              now: BASE_NOW,
            });
          }
          const startedAt = performance.now();
          if (callNo === 2 && onSecondReadRunEnter) {
            const notify = onSecondReadRunEnter;
            onSecondReadRunEnter = null;
            // 留极短片刻让 read_run 进入 waitForLocalRenderRunChange 订阅 hub 后再触发中断
            setTimeout(notify, 40);
          }
          try {
            return await tool.execute(id, params, sig, onUpd, ctx);
          } finally {
            if (callNo === 2) {
              lastSecondReadRunDurationMs = Math.round(performance.now() - startedAt);
            }
          }
        },
      } satisfies ToolDefinition;
    });
  };

  const registry = new ConversationRunnerRegistry({
    db, clock, hub, host, blobs, productionAvailable: true, toolFactory,
  });
  const models = [{
    binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "offline", configurationRevisionId: "p4-c1-wait" },
    name: "Faux", kind: "text" as const, features: ["chat", "tools"] as const, availability: "configured" as const, verificationNote: "t", isDefault: true,
  }];
  const service = new AgentService({
    providerConnections: false, importedSettings: [], retention, db, clock, hub, host, blobs, registry, edits,
    catalog: () => OFFLINE_QUOTE_CATALOG, models: models as never, defaultTextBinding: () => models[0]!.binding,
    skills: () => skillPackages.summaries(), skillPackages, displayName: "测试", production,
  });
  service.recover();
  t.after(async () => { await edits.close(); await service.close(); host.dispose(); if (db.open) db.close(); });

  // (3a) 慢速本地渲染在 4500ms（> 旧 4000ms 超时上限）完成：单次复查 read_run 直接通过 EventHub 唤醒拿到 succeeded 终态
  const convSlow = service.createConversation(OWNER_ID, { commandId: "cmd-slow-c", title: "慢渲染事件直出" }).conversation;
  const workSlow = createWork(db, BASE_NOW, { ownerId: OWNER_ID, conversationId: convSlow.id }, "1分钟产品片");
  currentConvId = convSlow.id;
  currentWorkId = workSlow.id;
  activeRunId = "run-slow-4500";
  readRunCallsInTurn = 0;
  lastSecondReadRunDurationMs = 0;
  let observedSecondReadState = "";

  onSecondReadRunEnter = () => {
    setTimeout(() => {
      if (!db.open) return;
      db.prepare("UPDATE production_runs SET state = 'succeeded', revision = revision + 1, updated_at = ? WHERE id = ?")
        .run("2026-12-23T12:00:05.000Z", activeRunId);
      hub.notifyCommitted(convSlow.id);
    }, 4_400);
  };

  host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("read_run", { runId: activeRunId })]),
    () => fauxAssistantMessage([fauxToolCall("read_run", { runId: activeRunId })]),
    ctx => {
      const lastTool = ctx.messages
        .filter((m): m is Extract<typeof m, { role: "toolResult" }> => m.role === "toolResult" && m.toolName === "read_run")
        .at(-1)!;
      const text = lastTool.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map(b => b.text).join("");
      observedSecondReadState = (JSON.parse(text) as { state?: string }).state ?? "";
      return fauxAssistantMessage("单次复查已通过事件等待拿到 succeeded 终态，无需 bash sleep。");
    },
  ]);

  const rSlow = await service.sendMessage(OWNER_ID, convSlow.id, chatInput("等待慢速本地渲染完成"));
  await waitIdle(db, convSlow.id, 15_000);
  assert.equal(getRequestRow(db, OWNER_ID, rSlow.receipt.requestId)?.state, "completed");
  assert.equal(readRunCallsInTurn, 2, "仅需首读 + 单次事件等待复查即可拿到终态");
  assert.equal(observedSecondReadState, "succeeded", "慢渲染在 4.5s 完成时必须由事件等待直接唤醒并返回 succeeded");
  assert.ok(
    lastSecondReadRunDurationMs >= 4_100 && lastSecondReadRunDurationMs < 7_000,
    `第二次 read_run 应跨过旧 4s 限制并在完成瞬间唤醒，实测=${lastSecondReadRunDurationMs}ms`,
  );

  // (3b) 长等待期间收到 steer 插话 -> < 300ms 立即唤醒且消费插话
  const convSteer = service.createConversation(OWNER_ID, { commandId: "cmd-steer-c", title: "steer即时唤醒" }).conversation;
  const workSteer = createWork(db, BASE_NOW, { ownerId: OWNER_ID, conversationId: convSteer.id }, "插话测试作品");
  currentConvId = convSteer.id;
  currentWorkId = workSteer.id;
  activeRunId = "run-wait-steer";
  readRunCallsInTurn = 0;
  lastSecondReadRunDurationMs = 0;
  let steerReqId = "";
  let sawSteer = false;

  onSecondReadRunEnter = () => {
    void service.sendMessage(OWNER_ID, convSteer.id, {
      commandId: "cmd-steer-now",
      text: "先别等了，先汇报当前状态",
      mode: "steer",
      steerRequestId: steerReqId,
      target: null,
      skillId: null,
      proposalRef: null,
    });
  };

  host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("read_run", { runId: activeRunId })]),
    () => fauxAssistantMessage([fauxToolCall("read_run", { runId: activeRunId })]),
    ctx => {
      sawSteer = JSON.stringify(ctx.messages).includes("先别等了，先汇报当前状态");
      return fauxAssistantMessage("收到插话，已立刻停止等待并汇报当前仍在渲染。");
    },
  ]);

  const rSteer = await service.sendMessage(OWNER_ID, convSteer.id, chatInput("等待本地渲染"));
  steerReqId = rSteer.receipt.requestId;
  await waitIdle(db, convSteer.id);
  assert.equal(getRequestRow(db, OWNER_ID, rSteer.receipt.requestId)?.state, "completed");
  assert.equal(sawSteer, true, "steer 唤醒后 Pi 必须收到用户插话");
  assert.ok(lastSecondReadRunDurationMs < 300, `steer 必须在 <300ms 内打断 90s 等待，实测=${lastSecondReadRunDurationMs}ms`);

  // (3c) 长等待期间调用 stopRequest -> < 300ms 立即打断并进入 stopped
  const convStop = service.createConversation(OWNER_ID, { commandId: "cmd-stop-c", title: "stop即时打断" }).conversation;
  const workStop = createWork(db, BASE_NOW, { ownerId: OWNER_ID, conversationId: convStop.id }, "停止测试作品");
  currentConvId = convStop.id;
  currentWorkId = workStop.id;
  activeRunId = "run-wait-stop";
  readRunCallsInTurn = 0;
  lastSecondReadRunDurationMs = 0;
  let stopReqId = "";

  onSecondReadRunEnter = () => {
    service.stopRequest(OWNER_ID, stopReqId, { commandId: "cmd-stop-now" });
  };

  host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("read_run", { runId: activeRunId })]),
    () => fauxAssistantMessage([fauxToolCall("read_run", { runId: activeRunId })]),
    () => fauxAssistantMessage("不应在 stop 后继续生成"),
  ]);

  const rStop = await service.sendMessage(OWNER_ID, convStop.id, chatInput("等待本地渲染直到停止"));
  stopReqId = rStop.receipt.requestId;
  await waitIdle(db, convStop.id);
  assert.equal(getRequestRow(db, OWNER_ID, rStop.receipt.requestId)?.state, "stopped");
  assert.ok(lastSecondReadRunDurationMs < 300, `stopRequest 必须在 <300ms 内打断 90s 等待，实测=${lastSecondReadRunDurationMs}ms`);

  // (3d) 长等待期间运行租约丢失（execution_epoch / lease_owner 变更）-> < 300ms 立即唤醒返回当前态
  const convLease = service.createConversation(OWNER_ID, { commandId: "cmd-lease-c", title: "lease丢失即时唤醒" }).conversation;
  const workLease = createWork(db, BASE_NOW, { ownerId: OWNER_ID, conversationId: convLease.id }, "租约测试作品");
  currentConvId = convLease.id;
  currentWorkId = workLease.id;
  activeRunId = "run-wait-lease";
  readRunCallsInTurn = 0;
  lastSecondReadRunDurationMs = 0;

  onSecondReadRunEnter = () => {
    db.prepare("UPDATE production_runs SET lease_owner = 'worker-other', execution_epoch = execution_epoch + 1 WHERE id = ?")
      .run(activeRunId);
    hub.notifyCommitted(convLease.id);
  };

  host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("read_run", { runId: activeRunId })]),
    () => fauxAssistantMessage([fauxToolCall("read_run", { runId: activeRunId })]),
    () => fauxAssistantMessage("检测到运行租约变更，已立即唤醒。"),
  ]);

  const rLease = await service.sendMessage(OWNER_ID, convLease.id, chatInput("等待本地渲染并检测租约"));
  await waitIdle(db, convLease.id);
  assert.equal(getRequestRow(db, OWNER_ID, rLease.receipt.requestId)?.state, "completed");
  assert.ok(lastSecondReadRunDurationMs < 300, `lease_lost 必须在 <300ms 内打断 90s 等待，实测=${lastSecondReadRunDurationMs}ms`);
});

test("4. 真实跨模块合流：buildAgentTools(edit_video/render_project) + PiRuntimeHost beforeToolCall 放行合法规范化并拦截未知键与类型强转", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "s25-p4-c2-merge-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = openAgentDatabase(dir);
  t.after(() => { if (db.open) db.close(); });
  const clock = () => BASE_NOW;
  const hub = new EventHub();
  const blobs = new ProductionBlobs(db, dir, clock);
  const production = new ProductionService(db, clock, hub, () => OFFLINE_QUOTE_CATALOG, blobs, undefined, true);
  const skillPackages = new SkillPackages(dir, defaultSkillsRoot);
  await skillPackages.initialize();
  const host = new PiRuntimeHost({
    dataDir: dir,
    skillsRoot: defaultSkillsRoot,
    skillPackages,
    faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] },
  });
  await host.init();
  t.after(() => host.dispose());
  const edits = new EditService(db, clock, hub, production, undefined, host.judgeEdit.bind(host));
  t.after(async () => { await edits.close(); });

  const businessTools = new BusinessTools(
    db, clock, () => OFFLINE_QUOTE_CATALOG, undefined, blobs, undefined, production, undefined, false, undefined, edits,
  );
  const receivedEditInputs: unknown[] = [];
  businessTools.editVideo = async (_ctx, input) => {
    receivedEditInputs.push(input);
    return { runId: "run_patched_ok", workId: "work_x" } as never;
  };

  const holder: { current: ActiveRequestContext | null } = {
    current: {
      actorId: OWNER_ID,
      conversationId: "conv-p4-c2",
      requestId: "req-p4-c2",
      executionEpoch: 1,
      target: null,
      actionSourceMessageId: "msg-p4-c2",
    },
  };
  const builtTools = buildAgentTools(holder, businessTools, { blobs }, {
    root: defaultSkillsRoot,
    directories: () => skillPackages.resources().skills.map(s => s.baseDir),
  });
  const editVideoTool = builtTools.find(item => item.name === "edit_video");
  const renderProjectTool = builtTools.find(item => item.name === "render_project");
  assert.ok(editVideoTool, "buildAgentTools 必须注册真实 edit_video");
  assert.ok(renderProjectTool, "buildAgentTools 必须注册真实 render_project");
  assert.equal(editVideoTool.prepareArguments, prepareEditVideoArguments, "真实 edit_video 必须挂载 prepareEditVideoArguments");
  assert.equal(renderProjectTool.prepareArguments, prepareRenderProjectArguments, "真实 render_project 必须挂载 prepareRenderProjectArguments");

  const binding = {
    providerId: FAUX_PROVIDER,
    modelId: FAUX_TEXT_MODEL,
    connectionId: "offline",
    configurationRevisionId: "p4-c2",
  };
  const selection = await host.modelForBinding(binding);
  const handle = await host.openConversationSession(
    "conv-p4-c2",
    "s1",
    builtTools,
    builtTools.map(item => item.name),
    selection,
  );
  t.after(() => { handle.session.dispose(); });

  const toolResults = new Map<string, { toolName: string; isError: boolean; text: string }>();
  handle.session.subscribe(event => {
    if (event.type === "tool_execution_end") {
      const result = event.result as { content?: Array<{ type?: string; text?: string }> } | undefined;
      const text = result?.content?.filter(b => b.type === "text").map(b => b.text ?? "").join("\n") ?? "";
      toolResults.set(event.toolCallId, { toolName: event.toolName, isError: Boolean(event.isError), text });
    }
  });

  host.faux!.setResponses([
    () => fauxAssistantMessage([
      // 1) 正例：含可信白名单规范化的 kind/digest -> 经 prepareEditVideoArguments 归一后通过 beforeToolCall 并进入 tools.editVideo
      fauxToolCall("edit_video", {
        action: "patch",
        runId: "run_x",
        baseRevisionId: "rev_base",
        pictureReplacements: [{
          shotIndex: 1,
          source: {
            kind: "artifact_revision",
            artifactId: "art_src",
            revisionId: "rev_src",
            digest: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
          },
        }],
      }, { id: "tc-edit-ok" }),
      // 2) 反例 A：含未声明多余未知键 unknownKey -> 在 beforeToolCall / Schema 层被拦截，绝不进入 tools.editVideo
      fauxToolCall("edit_video", {
        action: "patch",
        runId: "run_x",
        baseRevisionId: "rev_base",
        pictureReplacements: [{
          shotIndex: 1,
          source: {
            kind: "artifact_revision",
            artifactId: "art_src",
            revisionId: "rev_src",
            unknownKey: 1,
          },
        }],
      }, { id: "tc-edit-unknown" }),
      // 3) 反例 B：shotIndex 传字符串 "1"（Ajv 类型强转）-> 被拦截且绝不进入 tools.editVideo
      fauxToolCall("edit_video", {
        action: "patch",
        runId: "run_x",
        baseRevisionId: "rev_base",
        pictureReplacements: [{
          shotIndex: "1",
          source: {
            kind: "artifact_revision",
            artifactId: "art_src",
            revisionId: "rev_src",
          },
        }],
      }, { id: "tc-edit-coerce" }),
    ]),
    () => fauxAssistantMessage("跨模块合流测试完成。"),
  ]);

  await handle.session.prompt("执行真实 edit_video 跨模块参数合流测试");

  assert.equal(receivedEditInputs.length, 1, "仅合法规范化调用允许进入 tools.editVideo，反例绝不得穿透");
  assert.deepEqual(receivedEditInputs[0], {
    action: "patch",
    runId: "run_x",
    baseRevisionId: "rev_base",
    pictureReplacements: [{
      shotIndex: 1,
      source: {
        artifactId: "art_src",
        revisionId: "rev_src",
      },
    }],
  });

  const okRes = toolResults.get("tc-edit-ok");
  assert.equal(okRes?.isError, false, `合法调用不应报严格类型合同错误，实际: ${okRes?.text}`);
  assert.equal(okRes?.text.includes("工具参数不符合严格类型合同"), false);

  const unknownRes = toolResults.get("tc-edit-unknown");
  assert.equal(unknownRes?.isError, true, "含多余未知键 unknownKey 必须被拦截");
  assert.match(unknownRes?.text ?? "", /不符合严格类型合同|Validation failed|additionalProperties/);

  const coerceRes = toolResults.get("tc-edit-coerce");
  assert.equal(coerceRes?.isError, true, "shotIndex 传字符串强转必须被拦截");
  assert.match(coerceRes?.text ?? "", /不符合严格类型合同|Validation failed|number|integer/);
});
