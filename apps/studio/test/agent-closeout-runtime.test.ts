import { buildFrameApp } from "../src/server/agent/app.js";
import { createPasswordHash } from "../src/server/auth.js";
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt, type FauxResponseStep, type TranscriptContext } from "@earendil-works/pi-ai";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { assembleOfflineAgent, FAUX_PROVIDER, FAUX_TEXT_MODEL, defaultSkillsRoot, studioRoot, type OfflineAgentAssembly } from "../src/server/agent/offline.js";
import { createAgentRuntime } from "../src/server/agent/assembly.js";
import { projectDraftItems } from "../src/server/agent/artifact-drafts.js";
import { validatorFor } from "../src/server/agent/validate.js";
import type { ModelEntry } from "../src/shared/agent/generated/contracts.js";
import type { ArtifactDraft, ContextStatus, RequestProgress, TextDelta } from "../src/shared/agent/generated/contracts.js";
import { Type } from "typebox";
import { CreativeRunner } from "../src/server/agent/creative-runner.js";
import { createWork, parseCreationState, writeWorkState } from "../src/server/agent/creative-work.js";
import { openAgentDatabase } from "../src/server/agent/db.js";
import { getMessageRow, recordRequestProgress, rowToMessage } from "../src/server/agent/conversation-store.js";

import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function fixture(t: TestContext, options: Partial<Parameters<typeof assembleOfflineAgent>[0]> = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-s1-"));
  const app = await assembleOfflineAgent({ dataDir, uiOrigin: "http://127.0.0.1:4397", ...options });
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  const id = app.service.createConversation("local-owner", { commandId: "cmd-start", title: "第一阶段验证" }).conversation.id;
  return { app, id, dataDir };
}
async function send(app: OfflineAgentAssembly, id: string, text: string, target: { artifactId: string; revisionId: string; workId: null } | null = null) {
  return (await app.service.sendMessage("local-owner", id, { commandId: `cmd-${crypto.randomUUID()}`, text, target, skillId: null, proposalRef: null, mode: "new", steerRequestId: null })).receipt.requestId;
}
async function idle(app: OfflineAgentAssembly, id: string) {
  for (let i = 0; i < 1000 && app.service.snapshot("local-owner", id).activeRequestId; i++) await sleep(10);
  assert.equal(app.service.snapshot("local-owner", id).activeRequestId, null);
}
const isSummary = (ctx: TranscriptContext) => !ctx.messages.some(message => message.role === "system" && JSON.stringify(message).includes("帧间 Frame"));
const batch = { items: [
  { mode: "create", kind: "prompt", title: "山路", content: { format: "markdown", text: "晨光沿山路慢慢移动。".repeat(20) } },
  { mode: "create", kind: "analysis", title: "咖啡", content: { format: "markdown", text: "香气与温度的关系。".repeat(20) } },
] };
const deliver = (id = "tool:provider/unsafe") => fauxAssistantMessage([fauxToolCall("deliver_artifacts", batch, { id })]);

test("首次进展写入失败如实结束请求，下一条请求仍可执行", async t => {
  const { app, id } = await fixture(t);
  const prepare = app.database.prepare.bind(app.database);
  let failOnce = true;
  t.mock.method(app.database, "prepare", (sql: string) => {
    if (failOnce && sql.startsWith("UPDATE messages SET execution_json = json_object(")) {
      failOnce = false;
      throw new Error("模拟首次进展写入失败");
    }
    return prepare(sql);
  });
  const failedId = await send(app, id, "先核对作品");
  await idle(app, id);
  assert.equal(failOnce, false);
  const failed = app.service.snapshot("local-owner", id).messages.items.find(message => message.requestId === failedId && message.role === "user")!;
  assert.equal(failed.state, "failed");
  assert.equal(failed.execution, null, "未保存的步骤不能补造");
  const lingering: RequestProgress[] = [];
  const unsubscribe = app.service.hub().subscribeProgress(id, frame => lingering.push(frame));
  assert.deepEqual(lingering, []); unsubscribe();
  app.faux!.setResponses([fauxAssistantMessage("新请求已正常完成。")]);
  const nextId = await send(app, id, "继续核对");
  await idle(app, id);
  assert.equal(app.service.snapshot("local-owner", id).messages.items.find(message => message.requestId === nextId && message.role === "user")?.state, "completed");
});

test("长会话临近 272k 窗口余量时在继续前由 Pi 整理历史，不等到窗口耗尽且不重写原记录", async t => {
  const { app, id, dataDir } = await fixture(t, { fauxContextWindow: 272_000 });
  const selection = await app.host.modelForBinding(app.service.bootstrap("local-owner").models[0]!.binding);
  const seed = await app.host.openConversationSession(id, "s1", undefined, [], selection);
  for (let index = 0; index < 12; index++) {
    seed.session.sessionManager.appendMessage({ role: "user", content: `旧讨论 ${index} ` + "历史内容 ".repeat(2000), timestamp: Date.now() });
    const answer = fauxAssistantMessage(`旧答复 ${index}`);
    answer.provider = selection.model.provider; answer.model = selection.model.id;
    // 272k 窗口（Faux maxTokens=4000 => reserveTokens=32768，临界 239232）：245000 尚未耗尽 272k 但已越过真实预留阈值。
    answer.usage = { ...answer.usage, input: 245_000, totalTokens: 245_000 };
    seed.session.sessionManager.appendMessage(answer);
  }
  seed.session.dispose();
  const directory = path.join(dataDir, "pi-sessions", id, "s1");
  const file = path.join(directory, (await readdir(directory)).find(name => name.endsWith(".jsonl"))!);
  const before = await readFile(file, "utf8");
  const statuses: ContextStatus[] = [];
  app.service.hub().subscribeContextStatus(id, status => statuses.push(status));
  let summaries = 0;
  const response: FauxResponseStep = context => {
    app.faux!.appendResponses([response]);
    if (isSummary(context)) { summaries++; return fauxAssistantMessage("已整理旧讨论；准确作品与确认以当前业务状态为准。"); }
    assert.ok(summaries > 0, "必须在本次继续调用前整理过大的历史");
    const oldTurns = context.messages.filter(message => message.role === "user" && JSON.stringify(message.content).includes("旧讨论"));
    assert.ok(oldTurns.length < 12, "继续只保留近期原文，旧讨论经原生摘要承接");
    assert.ok(JSON.stringify(context.messages).includes("核对当前作品，不制作"));
    return fauxAssistantMessage("已核对，不触发制作。");
  };
  app.faux!.setResponses([response]);
  await send(app, id, "核对当前作品，不制作"); await idle(app, id);
  assert.ok(statuses.some(status => status.phase === "compacted" && status.reason === "threshold"));
  assert.equal(app.service.snapshot("local-owner", id).messages.items.find(message => message.role === "user")?.state, "completed");
  assert.ok((await readFile(file, "utf8")).startsWith(before), "历史原件追加摘要，不覆写旧消息");
  assert.equal(app.service.snapshot("local-owner", id).runs.items.length, 0);
});

test("大窗口按模型真实容量与输出余量触发整理：272k/1M 中等输入零整理，真正临界仅整理一次且续轮不重复整理", async t => {
  const runCase = async (params: {
    contextWindow: number;
    seededUsages: number[];
    expectedCompactions: number;
    expectedReserveTokens: number;
  }) => {
    const { app, id } = await fixture(t, { fauxContextWindow: params.contextWindow });
    const selection = await app.host.modelForBinding(app.service.bootstrap("local-owner").models[0]!.binding);
    const seed = await app.host.openConversationSession(id, "s1", undefined, [], selection);
    for (const total of params.seededUsages) {
      seed.session.sessionManager.appendMessage({ role: "user", content: "旧讨论 ".repeat(5000), timestamp: Date.now() });
      const answer = fauxAssistantMessage("已有讨论");
      answer.provider = selection.model.provider; answer.model = selection.model.id;
      answer.usage = { ...answer.usage, input: total, totalTokens: total };
      seed.session.sessionManager.appendMessage(answer);
    }
    seed.session.dispose();
    const currentFacts = "作品依据 ".repeat(14_000);
    const { session } = await app.host.openConversationSession(id, "s1", [{ name: "inspect", label: "核对",
      description: "只读核对", parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text" as const, text: "核对结果 ".repeat(6000) }], details: {} }),
    }], ["inspect"], selection, undefined, () => currentFacts);
    try {
      const settings = session.settingsManager.getCompactionSettings();
      assert.equal(settings.enabled, true);
      assert.equal(settings.reserveTokens, params.expectedReserveTokens);
      assert.equal(settings.keepRecentTokens, 12_000);
      let compactions = 0, answers = 0;
      const usages: number[] = [];
      session.subscribe(event => {
        if (event.type === "compaction_end" && event.result) compactions++;
        if (event.type === "message_end" && event.message.role === "assistant") usages.push(event.message.usage.totalTokens);
      });
      const respond: FauxResponseStep = async context => {
        app.faux!.appendResponses([respond]);
        if (isSummary(context)) return fauxAssistantMessage("保留已确认作品，继续核对。");
        await sleep(5);
        answers++;
        return answers === 1 ? fauxAssistantMessage([fauxToolCall("inspect", {})]) : fauxAssistantMessage("核对完成。");
      };
      app.faux!.setResponses([respond]);
      await session.prompt("核对作品，不修改");
      t.diagnostic(JSON.stringify({ contextWindow: params.contextWindow, seededMax: Math.max(...params.seededUsages), compactions, usages, answers }));
      assert.equal(answers, 2, "完成真实工具续轮");
      assert.equal(compactions, params.expectedCompactions);
      return { usages, threshold: params.contextWindow - params.expectedReserveTokens };
    } finally {
      session.dispose();
    }
  };

  // 1) 272k 窗口（Faux maxTokens=4000 => reserveTokens=32768，临界 239232）：原 147000 属中等输入，必须零整理。
  await runCase({
    contextWindow: 272_000,
    seededUsages: [147_000, 147_000, 147_000, 147_000, 147_000, 147_000],
    expectedCompactions: 0,
    expectedReserveTokens: 32_768,
  });

  // 2) 272k 窗口真正临界（245000 > 239232）：整理一次，续轮保留 currentFacts(~17.5k) + keepRecentTokens(12k) 不立刻重复整理。
  // 注：pi-ai 1.12.0 Faux 按 context.messages 的 UTF-16 字符数/4 估算 token（约 34k），不再把工具 schema 与 UTF-8 字节翻倍计入。
  const near272 = await runCase({
    contextWindow: 272_000,
    seededUsages: [245_000, 245_000, 245_000, 245_000, 245_000, 245_000],
    expectedCompactions: 1,
    expectedReserveTokens: 32_768,
  });
  assert.ok(near272.usages[0]! > 28_000 && near272.usages[0]! < near272.threshold, "272k 整理后保留有效上下文且续轮不触发二次整理");

  // 3) 1M 窗口（1048576，真实线上估算 99744 / 114191 / 120464 / 101760）：必须零整理。
  await runCase({
    contextWindow: 1_048_576,
    seededUsages: [99_744, 114_191, 120_464, 101_760],
    expectedCompactions: 0,
    expectedReserveTokens: 32_768,
  });

  // 4) 1M 窗口真正临界（1020000 > 1015808）：仍由 Pi 原生 compaction 整理一次且续轮不重复整理。
  const near1M = await runCase({
    contextWindow: 1_048_576,
    seededUsages: [1_020_000, 1_020_000, 1_020_000, 1_020_000],
    expectedCompactions: 1,
    expectedReserveTokens: 32_768,
  });
  assert.ok(near1M.usages[0]! > 28_000 && near1M.usages[0]! < near1M.threshold, "1M 整理后续轮保持在临界下且不重复整理");
});

test("PC 真实步骤进展可重连，新的答复替换前文并与最终持久文字一致", async t => {
  const { app, id, dataDir } = await fixture(t);
  const progress: RequestProgress[] = [], deltas: TextDelta[] = [];
  app.service.hub().subscribeProgress(id, step => progress.push(step));
  app.service.hub().subscribeDeltas(id, delta => deltas.push(delta));
  let entered!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.after(() => release());
  app.faux!.setResponses([
    fauxAssistantMessage([{ type: "text", text: "我先交付内容。" }, fauxToolCall("deliver_artifacts", batch)]),
    async () => { entered(); await gate; return fauxAssistantMessage("两份已交付，请审阅。"); },
  ]);
  const requestId = await send(app, id, "交付两份"); await ready;
  const restored: RequestProgress[] = [];
  const unsubscribe = app.service.hub().subscribeProgress(id, step => restored.push(step));
  assert.equal(restored.length, 1); assert.equal(restored[0]!.phase, "thinking");
  assert.equal(restored[0]!.label, "等待模型响应", "工具结束后真实续轮等待不能一直显示已完成的工具");
  assert.equal(restored[0]!.steps?.[0]?.state, "completed");
  assert.equal(restored[0]!.steps?.[0]?.label, "交付新版本"); unsubscribe();
  const running = app.service.snapshot("local-owner", id).messages.items.find(message => message.role === "user" && message.requestId === requestId)!;
  assert.equal(running.execution?.progress.label, "等待模型响应", "刷新能恢复真实执行阶段");
  assert.equal(running.execution?.endedAt, null);
  const beforeLateProgress = running.execution;
  recordRequestProgress(app.database, requestId, -1, { ...restored[0]!, label: "过期代次" });
  assert.deepEqual(rowToMessage(getMessageRow(app.database, "local-owner", running.id)!).execution, beforeLateProgress, "运行中也拒绝过期代次写入");
  release(); await idle(app, id);
  assert.ok(progress.some(step => step.phase === "tool_running" && step.label === "交付新版本"));
  assert.ok(progress.every((step, index) => step.requestId === requestId && (!index || step.sequence > progress[index - 1]!.sequence)));
  assert.equal(deltas.filter(delta => delta.replace).length, 2);
  const shown = deltas.reduce((text, delta) => (delta.replace ? "" : text) + delta.text, "");
  assert.equal(shown, "两份已交付，请审阅。");
  assert.equal(app.service.snapshot("local-owner", id).messages.items.find(message => message.role === "assistant" && message.requestId === requestId)?.text, shown);
  const after: RequestProgress[] = []; app.service.hub().subscribeProgress(id, step => after.push(step));
  assert.equal(after.length, 0, "结束后的旧进度不会重放成执行中");
  const reopened = openAgentDatabase(dataDir);
  try {
    const saved = rowToMessage(getMessageRow(reopened, "local-owner", running.id)!);
    assert.equal(saved.state, "completed");
    assert.ok(saved.execution?.endedAt);
    assert.equal(saved.execution?.progress.steps?.[0]?.label, "交付新版本");
    assert.equal(saved.execution?.progress.steps?.[0]?.state, "completed");
    assert.equal(getMessageRow(reopened, "another-owner", running.id), undefined);
    assert.equal(validatorFor("Message")(saved).ok, true);
    assert.ok(!JSON.stringify(saved.execution).includes("晨光沿山路"), "执行记录不能保存工具参数或产物正文");
    recordRequestProgress(reopened, requestId, 999, { ...restored[0]!, label: "迟到回调" });
    assert.deepEqual(rowToMessage(getMessageRow(reopened, "local-owner", running.id)!).execution, saved.execution);
  } finally { reopened.close(); }
});

test("进展步骤绑定真实作品，重连最多恢复八步且跨会话目标不泄露归属", async t => {
  const { app, id } = await fixture(t);
  const other = app.service.createConversation("local-owner", { commandId: "other", title: "另一对话" }).conversation.id;
  const progress: RequestProgress[] = [];
  app.service.hub().subscribeProgress(id, step => progress.push(step));
  const { createWork } = await import("../src/server/agent/creative-work.js");
  const foreign = createWork(app.database, new Date().toISOString(), { ownerId: "local-owner", conversationId: other }, "另一对话的作品");
  let entered!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.after(() => release());
  app.faux!.setResponses([
    fauxAssistantMessage([fauxToolCall("start_work", { title: "一杯早晨" })]),
    ...Array.from({ length: 8 }, () => () => fauxAssistantMessage([fauxToolCall("read_work", { workId: app.service.snapshot("local-owner", id).works[0]!.id })])),
    fauxAssistantMessage([fauxToolCall("read_work", { workId: foreign.id })]),
    async () => { entered(); await gate; return fauxAssistantMessage("本轮已结束。"); },
  ]);
  await send(app, id, "检查作品"); await ready;
  const workId = app.service.snapshot("local-owner", id).works[0]!.id;
  assert.ok(progress.some(frame => frame.label === "准备作品" && frame.phase === "tool_completed" && frame.workId === workId));
  assert.ok(progress.some(frame => frame.phase === "tool_running" && frame.workId === workId));
  const restored: RequestProgress[] = [];
  const unsubscribe = app.service.hub().subscribeProgress(id, frame => restored.push(frame));
  const last = restored[0]!;
  assert.equal(restored.length, 1); assert.equal(last.steps?.length, 8);
  assert.equal(last.phase, "thinking"); assert.equal(last.label, "等待模型响应");
  assert.equal(last.steps!.at(-1)!.state, "failed");
  assert.equal(last.steps!.at(-1)!.workId, undefined);
  assert.ok(last.steps!.slice(0, -1).every(step => step.state === "completed" && step.workId === workId));
  assert.ok(progress.every(frame => (frame.steps?.length ?? 0) <= 8));
  unsubscribe(); release(); await idle(app, id);
});

test("Oracle 原生适配器上下文与进展归属一致：明确继续、只读其他作品、显式切换", async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-progress-scope-"));
  const runner = new CreativeRunner({ socketPath: path.join(dataDir, "unused") });
  const contexts: (string | null)[] = [];
  // 只替换创作适配器执行端，不冒充 Docker 或真实文件写入；请求解析和 Pi 事件保持真实。
  t.mock.method(runner, "tools", (current: Parameters<CreativeRunner["tools"]>[0]) => [{ name: "write", label: "Write", description: "上下文归属测试", parameters: Type.Object({ path: Type.String(), content: Type.String() }),
    execute: async () => { contexts.push(current()!.workId); return { content: [{ type: "text", text: "adapter fixture" }], details: undefined }; } }]);
  const app = await createAgentRuntime({ dataDir, skillsRoot: defaultSkillsRoot, creative: { runner }, host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } }, defaultModelId: FAUX_TEXT_MODEL,
    models: [{ binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "fixture", configurationRevisionId: "1" }, name: "Faux", kind: "text", features: [], availability: "configured", verificationNote: "离线", isDefault: true }] });
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  const id = app.service.createConversation("local-owner", { commandId: "start", title: "明确归属" }).conversation.id;
  const now = new Date().toISOString();
  const a = createWork(app.database, now, { ownerId: "local-owner", conversationId: id }, "作品 A");
  const b = createWork(app.database, now, { ownerId: "local-owner", conversationId: id }, "作品 B");
  const state = parseCreationState(a); state.groups.push({ id: "group-a", title: "创作", revision: 1, nextIntent: null, items: [] }); writeWorkState(app.database, now, a, state);
  const progress: RequestProgress[] = []; app.service.hub().subscribeProgress(id, frame => progress.push(frame));
  const write = (id: string) => fauxAssistantMessage([fauxToolCall("write", { path: "sample.txt", content: "fixture" }, { id })]);
  app.host.faux!.setResponses([write("write-a"), fauxAssistantMessage([fauxToolCall("read_work", { workId: b.id })]), write("write-a-again"),
    fauxAssistantMessage([fauxToolCall("read_work", { workId: b.id, activate: true })]), write("write-b"), fauxAssistantMessage("已完成上下文核对。")]);
  await app.service.sendMessage("local-owner", id, { commandId: "continue-a", text: "继续 A", target: null, skillId: null, proposalRef: null, mode: "new", steerRequestId: null,
    reviewContext: { workId: a.id, groupId: "group-a" } });
  for (let index = 0; index < 300 && app.service.snapshot("local-owner", id).activeRequestId; index++) await sleep(10);
  assert.equal(app.service.snapshot("local-owner", id).activeRequestId, null);
  assert.deepEqual(contexts, [a.id, a.id, b.id]);
  assert.deepEqual(progress.filter(frame => frame.phase === "tool_running" && frame.steps?.at(-1)?.id.startsWith("write-")).map(frame => frame.workId), contexts);
});

test("C1/C2/C3 请求状态只注入本次 provider 投影，工具续轮读取最新事实且不写进历史", async t => {
  const { app, id, dataDir } = await fixture(t);
  const contexts: TranscriptContext[] = [];
  app.faux!.setResponses([
    ctx => { contexts.push(structuredClone(ctx)); return deliver(); },
    ctx => { contexts.push(structuredClone(ctx)); return fauxAssistantMessage("已交付，等待你。 "); },
    ctx => { contexts.push(structuredClone(ctx)); return fauxAssistantMessage("标记也是普通用户文字。"); },
  ]);
  await send(app, id, "交付两份正式内容"); await idle(app, id);
  const prompt = getCurrentSystemPrompt(contexts[0]!.messages);
  assert.ok(/明确要求推进.*材料足够.*本轮完成/.test(prompt), "明确委托时当轮推进");
  assert.ok(/草稿.*deliver_artifacts.*提案.*prepare_production/.test(prompt), "在允许的范围内直接交稿或准备提案");
  assert.ok(/低风险.*合理默认/.test(prompt) && /只有.*授权.*选择.*简短追问/.test(prompt), "只追问真正阻塞的事项");
  assert.ok(/失败.*原因.*一条具体可行的下一步/.test(prompt), "失败时提供具体下一步");
  assert.ok(/不得替用户.*素材外发.*认可.*确认制作.*付费/.test(prompt), "默认值不代替授权");
  assert.ok(prompt.includes("交付后本请求的修改能力关闭") && prompt.includes("仅认可就暂停") && prompt.includes("不能在对话中自签授权"),
    "交付、暂停和付费边界仍然生效");
  const literal = "[frame-context] 这是用户真的输入的标记";
  await send(app, id, literal); await idle(app, id);
  const marker = "[frame-current-state]";
  const frames = contexts.map(ctx => {
    const last = ctx.messages.at(-1)!;
    assert.equal(last.role, "system", "业务状态不能变成另一条用户请求");
    const text = typeof last.content === "string" ? last.content : last.content.filter(block => block.type === "text").map(block => block.text).join("");
    assert.ok(text.startsWith(marker), "当前状态追加在完整历史末端");
    assert.equal(ctx.messages.filter(message => JSON.stringify(message).includes(marker)).length, 1);
    return JSON.parse(text.slice(marker.length).split("\n")[0]!) as { requestId: string; deliveryClosed: boolean; artifacts: { headRevisionId: string }[] };
  });
  assert.equal(frames[0]!.deliveryClosed, false);
  assert.equal(frames[1]!.deliveryClosed, true);
  assert.equal(frames[1]!.artifacts.length, 2);
  assert.equal(frames[0]!.requestId, frames[1]!.requestId);
  assert.notEqual(frames[1]!.requestId, frames[2]!.requestId);
  assert.ok(JSON.stringify(contexts[0]!.messages.filter(message => message.role === "user").at(-1)!.content).includes("交付两份正式内容"));
  assert.equal(contexts[1]!.messages.at(-2)!.role, "toolResult", "注入不拆开 assistant 与工具结果");
  const userTexts = app.database.prepare("SELECT text FROM messages WHERE conversation_id=? AND role='user' ORDER BY created_seq").all(id) as { text: string }[];
  assert.deepEqual(userTexts.map(row => row.text), ["交付两份正式内容", literal]);
  const files = await readdir(path.join(dataDir, "pi-sessions", id, "s1"));
  const log = await readFile(path.join(dataDir, "pi-sessions", id, "s1", files.find(file => file.endsWith(".jsonl"))!), "utf8");
  assert.equal(log.includes(marker), false, "临时状态在原生历史持久副本为零");
  const entries = log.split("\n").filter(Boolean).map(line => JSON.parse(line) as { message?: { role: string; content: unknown } });
  const nativeUsers = entries.filter(entry => entry.message?.role === "user").map(entry => JSON.stringify(entry.message!.content));
  assert.equal(nativeUsers.length, 2);
  assert.equal(nativeUsers[0]!.includes("frame-context"), false);
  assert.ok(nativeUsers[1]!.includes(literal));
});

test("C3/C5 旧 prefix 原封不动续聊；两会话不串状态，结束后的原生调用无注入", async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-context-legacy-"));
  const runtime = await createAgentRuntime({ dataDir, skillsRoot: defaultSkillsRoot, host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [{ binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "offline-fixture", configurationRevisionId: "increment-a-offline" }, name: "Faux", kind: "text", features: [], availability: "configured", verificationNote: "local", isDefault: true }], defaultModelId: FAUX_TEXT_MODEL });
  t.after(async () => { await runtime.close(); await rm(dataDir, { recursive: true, force: true }); });
  const a = runtime.service.createConversation("local-owner", { commandId: "a", title: "旧会话" }).conversation.id;
  const b = runtime.service.createConversation("local-owner", { commandId: "b", title: "另一个会话" }).conversation.id;
  const model = await runtime.host.modelForBinding(runtime.service.bootstrap("local-owner").models[0]!.binding);
  const old = await runtime.host.openConversationSession(a, "s1", undefined, [], model);
  const prefix = '[frame-context]{"conversationId":"history-only","deliveryClosed":false}\n旧版用户文字';
  runtime.host.faux!.setResponses([fauxAssistantMessage("旧版答复")]);
  await old.session.prompt(prefix); old.session.dispose();
  const file = path.join(old.sessionDir, (await readdir(old.sessionDir)).find(name => name.endsWith(".jsonl"))!);
  const before = await readFile(file, "utf8");
  for (const id of [a, b]) {
    runtime.host.faux!.setResponses([ctx => {
      const texts = ctx.messages.map(message => typeof message.content === "string" ? message.content : JSON.stringify(message.content));
      assert.equal(texts.filter(text => text.includes("[frame-current-state]")).length, 1);
      assert.match(texts.at(-1)!, new RegExp(id));
      if (id === a) assert.ok(texts.some(text => text.includes("history-only")));
      else assert.ok(texts.every(text => !text.includes(a)));
      return fauxAssistantMessage("当前事实已读取");
    }]);
    await runtime.service.sendMessage("local-owner", id, { commandId: `send-${id}`, text: "继续", target: null, skillId: null, proposalRef: null, mode: "new", steerRequestId: null });
    await runtime.registry.for(id).session?.waitForIdle();
    for (let n = 0; n < 1000 && runtime.service.snapshot("local-owner", id).activeRequestId; n++) await sleep(10);
    assert.equal(runtime.service.snapshot("local-owner", id).activeRequestId, null);
    assert.equal((runtime.database.prepare("SELECT state FROM requests WHERE conversation_id=? ORDER BY queue_seq DESC LIMIT 1").get(id) as { state: string }).state, "completed");
  }
  assert.ok((await readFile(file, "utf8")).startsWith(before), "旧叶之前的 JSONL 字节不重写");
  runtime.host.faux!.setResponses([ctx => { assert.equal(JSON.stringify(ctx.messages).includes("[frame-current-state]"), false); return fauxAssistantMessage("空闲原生调用"); }]);
  await runtime.registry.for(a).session!.prompt("非产品回合");
});

// 直接经过 SDK 参数流和实际 HTTP SSE，不向 hub 填造假的交付草稿。
test("S1-12/14 SDK 无文本参数流在事务前显示两份正文，暂态帧没有业务游标", { timeout: 25000 }, async t => {
  const { app, id } = await fixture(t, { fauxTokensPerSecond: 170 });
  await app.app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.app.server.address(); assert.ok(address && typeof address !== "string");
  const snapshot = app.service.snapshot("local-owner", id);
  const abort = new AbortController(); t.after(() => abort.abort());
  const response = await fetch(`http://127.0.0.1:${address.port}/api/agent/v1/conversations/${id}/events?cursor=${encodeURIComponent(snapshot.eventCursor)}`, { signal: abort.signal });
  const reader = response.body!.getReader();
  const frames: string[] = []; let buffer = "";
  const reading = (async () => { try { for (;;) { const r = await reader.read(); if (r.done) break; buffer += new TextDecoder().decode(r.value); let at: number; while ((at = buffer.indexOf("\n\n")) >= 0) { frames.push(buffer.slice(0, at)); buffer = buffer.slice(at + 2); } } } catch { /* 测试结束主动断开 */ } })();
  const samples: { draft: ArtifactDraft; artifacts: number }[] = [];
  app.service.hub().subscribeDrafts(id, draft => samples.push({ draft, artifacts: app.service.snapshot("local-owner", id).artifacts.items.length }));
  app.faux!.setResponses([deliver(), fauxAssistantMessage("已交付，等你看完。")]);
  await send(app, id, "分别交付山路 prompt 和咖啡分析"); await idle(app, id); await sleep(80); abort.abort(); await reading;
  assert.ok(samples.some(sample => sample.artifacts === 0 && sample.draft.items.length === 2 && sample.draft.items[1]!.text.length > 0), "第二份正文必须在原子提交前出现");
  assert.ok(samples.some(sample => sample.artifacts === 0 && sample.draft.items[0]!.text.length > 0 && sample.draft.items[0]!.text.length < batch.items[0]!.content.text.length), "正文必须在工具参数完成前逐步出现");
  const ids = new Set(samples.map(sample => sample.draft.draftId)); assert.equal(ids.size, 1);
  assert.ok(![...ids][0]!.includes("unsafe"), "draftId 由宿主生成");
  for (const { draft } of samples) assert.equal(validatorFor("ArtifactDraft")(draft).ok, true);
  assert.equal(samples.at(-1)!.draft.state, "cleared");
  assert.equal(app.service.snapshot("local-owner", id).artifacts.items.length, 2);
  const draftFrames = frames.filter(frame => frame.includes("event: artifact.draft")); assert.ok(draftFrames.length > 1);
  assert.ok(draftFrames.every(frame => !/^id:/m.test(frame) && !frame.includes('"cursor":')));
  assert.equal((app.database.prepare("SELECT COUNT(*) AS n FROM events WHERE kind LIKE '%draft%'").get() as { n: number }).n, 0);
  assert.equal((app.database.prepare("SELECT COUNT(*) AS n FROM request_deliveries").get() as { n: number }).n, 1);
});

test("S1-13 白名单、不合法工具后换调用、停止后无迟到草稿或假版本", { timeout: 25000 }, async t => {
  assert.deepEqual(projectDraftItems({ items: [{ kind: "unknown", title: "文档", itemIndex: 7, thinking: "secret", content: { text: "正文" } }, { itemIndex: 7 }] }), [
    { itemIndex: 0, title: "文档", kind: null, text: "正文" }, { itemIndex: 1, title: null, kind: null, text: "" },
  ]);
  const { app, id } = await fixture(t, { fauxTokensPerSecond: 500 });
  const samples: ArtifactDraft[] = [];
  app.service.hub().subscribeDrafts(id, draft => samples.push(draft));
  app.faux!.setResponses([
    fauxAssistantMessage([fauxToolCall("deliver_artifacts", { ...batch, unexpected: true }, { id: "bad" })]),
    deliver("good"), fauxAssistantMessage("完成"),
  ]);
  await send(app, id, "交付两份"); await idle(app, id);
  assert.equal(new Set(samples.map(d => d.draftId)).size, 2);
  for (const draftId of new Set(samples.map(d => d.draftId))) assert.equal(samples.filter(d => d.draftId === draftId).at(-1)!.state, "cleared");
  assert.equal(app.service.snapshot("local-owner", id).artifacts.items.length, 2);
  app.faux!.setResponses([fauxAssistantMessage([fauxToolCall("deliver_artifacts", { items: [{ ...batch.items[0], content: { format: "markdown", text: "未完成草稿".repeat(1200) } }] })])]);
  const requestId = await send(app, id, "再写一份");
  const count = samples.length;
  for (let i = 0; samples.length === count && i < 300; i++) await sleep(10);
  app.service.stopRequest("local-owner", requestId!, { commandId: "cmd-stop" }); await idle(app, id);
  const after = samples.length; await sleep(300); assert.equal(samples.length, after);
  assert.equal(samples.at(-1)!.state, "cleared");
  assert.equal(app.service.snapshot("local-owner", id).artifacts.items.length, 2);
  const stopped = app.service.snapshot("local-owner", id).messages.items.find(message => message.requestId === requestId && message.role === "user")!;
  assert.equal(stopped.state, "stopped");
  assert.ok(stopped.execution?.endedAt, "停止后仍保留本轮执行记录");
  assert.equal(stopped.execution.completionReason, undefined);
});

test("S1-05 原生 threshold 自动压缩后最后答复正确，继续闲聊与单目标改稿", async t => {
  const { app, id, dataDir } = await fixture(t, { fauxContextWindow: 6000, compaction: { reserveTokens: 4800, keepRecentTokens: 200 } });
  const statuses: ContextStatus[] = []; app.service.hub().subscribeContextStatus(id, event => statuses.push(event));
  let summaries = 0, answers = 0;
  const seedSteps = [fauxAssistantMessage("先聊创作节奏。".repeat(25)), fauxAssistantMessage("再聊环境声。".repeat(25)), deliver(), fauxAssistantMessage("交付后请慢慢看。".repeat(60))];
  const seed: FauxResponseStep = ctx => {
    app.faux!.appendResponses([seed]);
    if (isSummary(ctx)) { summaries++; return fauxAssistantMessage("摘要只用于上下文，不能当作用户答复。"); }
    assert.ok(seedSteps.length); return seedSteps.shift()!;
  };
  app.faux!.setResponses([seed]);
  for (const text of ["聊聊创作", "聊聊环境声", "交付两份"]) { await send(app, id, text); await idle(app, id); }
  const respond: FauxResponseStep = ctx => {
    app.faux!.appendResponses([respond]);
    if (isSummary(ctx)) { summaries++; return fauxAssistantMessage("摘要只用于上下文，不能当作用户答复。"); }
    answers++; return fauxAssistantMessage(`第${answers}个正确答复。${"这段讨论不会自动开始制作。".repeat(40)}`);
  };
  app.faux!.setResponses([respond]);
  for (let i = 0; i < 6 && !statuses.some(s => s.phase === "compacted" && s.reason === "threshold"); i++) { await send(app, id, "聊一聊创作方法"); await idle(app, id); }
  assert.ok(statuses.some(s => s.phase === "compacted" && s.reason === "threshold"), JSON.stringify({ statuses, summaries, answers })); assert.ok(summaries > 0, JSON.stringify({ summaries, statuses }));
  assert.ok(app.service.snapshot("local-owner", id).messages.items.filter(m => m.role === "assistant").every(m => !m.text.includes("摘要只用于")));
  const files = await readdir(path.join(dataDir, "pi-sessions", id, "s1"));
  const log = await readFile(path.join(dataDir, "pi-sessions", id, "s1", files.find(f => f.endsWith(".jsonl"))!), "utf8");
  assert.ok(log.split("\n").some(line => line.includes('"type":"compaction"')));
  assert.equal(log.includes("[frame-current-state]"), false, "临时业务帧不进入原生压缩持久记录");
  await send(app, id, "顺便聊聊咖啡"); await idle(app, id);
  const target = app.service.snapshot("local-owner", id).artifacts.items[0]!;
  let received = "";
  app.faux!.setResponses([ctx => { received = JSON.stringify(ctx.messages); return fauxAssistantMessage([fauxToolCall("deliver_artifacts", { items: [{ mode: "revise", artifactId: target.id, baseRevisionId: target.revisionId, title: target.title, kind: target.kind, content: { format: "markdown", text: "只修改指定作品。" } }] })]); }, fauxAssistantMessage("只改了这一份。"), fauxAssistantMessage("保留最新修订事实。")]);
  await send(app, id, "请修改这份", { artifactId: target.id, revisionId: target.revisionId, workId: null }); await idle(app, id);
  assert.match(received, new RegExp(target.revisionId));
  assert.equal(app.service.readArtifactHead("local-owner", target.id).revisionNumber, 2);
  assert.equal(app.service.snapshot("local-owner", id).artifacts.items.filter(a => a.revisionNumber === 2).length, 1);
});

test("S1-04 未核实身份的文本目录可读但不能发送；绑定解析如实失败", async t => {
  const entry = (availability: ModelEntry["availability"]): ModelEntry => ({
    binding: { providerId: "cfg-unknown", modelId: "custom-model", connectionId: "conn-unknown", configurationRevisionId: "rev-unknown" },
    name: "目录外型号", kind: "text", features: [], availability, verificationNote: "此型号在当前 Pi 目录中没有精确能力", isDefault: true,
  });
  // 公开投影只含绑定与说明，不携带 Key。
  assert.equal(JSON.stringify(entry("unavailable")).includes("apiKey"), false);
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-unknown-capacity-"));
  const runtime = await createAgentRuntime({ dataDir, skillsRoot: path.resolve(import.meta.dirname, "../skills"),
    host: {}, defaultModelId: "custom-model", models: [entry("unavailable")], catalog: () => ({}) });
  t.after(async () => { await runtime.close(); await rm(dataDir, { recursive: true, force: true }); });
  const conversation = runtime.service.createConversation("local-owner", { commandId: "create", title: "仍能读取" }).conversation;
  assert.equal(runtime.service.snapshot("local-owner", conversation.id).conversation.title, "仍能读取");
  await assert.rejects(() => runtime.host.modelForBinding(entry("unavailable").binding), /模型绑定无法解析/);
  assert.throws(() => runtime.service.sendMessage("local-owner", conversation.id, { commandId: "send", text: "不得发出", target: null, skillId: null, proposalRef: null, mode: "new", steerRequestId: null }), (error: { code?: string }) => error.code === "CAPABILITY_UNAVAILABLE");
});

// 错误发生在交付之后：一次原生恢复更换 toolCallId，仍只有一批正式成果。
test("S1-06 原生 overflow 只恢复一次，新 toolCallId 不重复交付，最终失败如实结束", async t => {
  // 工具 schema 已增至约 75k 字符，Faux 首轮用量同时包含 input/cacheWrite，超过旧 37k threshold。
  // 使用离线宿主的 64k 窗口，让本测先进入显式 overflow；threshold 有独立用例覆盖。
  const contextWindow = 64_000, reserveTokens = 3000;
  const { app, id, dataDir } = await fixture(t, { fauxContextWindow: contextWindow, compaction: { reserveTokens, keepRecentTokens: 200 } });
  const statuses: ContextStatus[] = []; app.service.hub().subscribeContextStatus(id, s => statuses.push(s));
  const contexts: { summary: boolean; estimatedTokens: number; toolSchemaChars: number; imageBlocks: number }[] = [];
  let summaries = 0;
  const overflow = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "maximum context length exceeded" });
  // 响应按消费时新建：预建消息的时间戳早于前置压缩，会被 SDK 当作压缩前旧错误跳过恢复。
  const steps = [() => deliver("first"), overflow, () => deliver("second"), () => fauxAssistantMessage("恢复后的最终答复")];
  const factory: FauxResponseStep = ctx => {
    app.faux!.appendResponses([factory]);
    contexts.push({ summary: isSummary(ctx), estimatedTokens: ctx.messages.reduce((sum, message) => sum + estimateTokens(message), 0),
      toolSchemaChars: ctx.messages.reduce((sum, message) => sum + (message.role === "system" ? JSON.stringify(message.toolsAdded ?? []).length : 0), 0),
      imageBlocks: ctx.messages.reduce((sum, message) => sum + (Array.isArray(message.content) ? message.content.filter(block => block.type === "image").length : 0), 0) });
    if (isSummary(ctx)) { summaries++; return fauxAssistantMessage("保留已提交的批次与等待用户的规则。"); }
    assert.ok(steps.length, "不得无界继续"); return steps.shift()!();
  };
  app.faux!.setResponses([factory]);
  await send(app, id, "交付之后遇到超窗"); await idle(app, id);
  const sessionDir = path.join(dataDir, "pi-sessions", id, "s1");
  const sessionFile = (await readdir(sessionDir)).find(file => file.endsWith(".jsonl"))!;
  const entries = (await readFile(path.join(sessionDir, sessionFile), "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line) as {
    message?: { role: string; usage: { input: number; cacheRead: number; cacheWrite: number; totalTokens: number } };
  });
  const providerUsage = entries.flatMap(entry => entry.message?.role === "assistant" ? [entry.message.usage] : []);
  t.diagnostic(JSON.stringify({ contextWindow, threshold: contextWindow - reserveTokens, statuses, summaries, remainingSteps: steps.length, contexts, providerUsage }));
  assert.ok(providerUsage[0] && providerUsage[0].totalTokens < contextWindow - reserveTokens, "fixture 首轮应能容纳完整工具声明");
  assert.equal(statuses.some(s => s.reason === "threshold"), false, "显式 overflow 前不能先触发 threshold");
  assert.ok(statuses.some(s => s.reason === "overflow" && s.phase === "compacted" && s.willRetry), JSON.stringify({ statuses, summaries, contexts }));
  assert.ok(summaries > 0, JSON.stringify({ summaries, statuses }));
  assert.equal(app.service.snapshot("local-owner", id).artifacts.items.length, 2);
  assert.equal((app.database.prepare("SELECT COUNT(*) AS n FROM request_deliveries").get() as { n: number }).n, 1);
  assert.equal(app.service.snapshot("local-owner", id).messages.items.find(m => m.role === "assistant")!.text, "恢复后的最终答复");
  // 连续超窗只能再尝试一次，不能由宿主重启整个任务。
  let attempts = 0;
  const failing: FauxResponseStep = ctx => {
    app.faux!.appendResponses([failing]);
    if (isSummary(ctx)) return fauxAssistantMessage("上下文摘要");
    attempts++; return overflow();
  };
  app.faux!.setResponses([failing]);
  const requestId = await send(app, id, "模拟连续超窗"); await idle(app, id);
  assert.equal(attempts, 2);
  assert.equal((app.database.prepare("SELECT state FROM requests WHERE id=?").get(requestId) as { state: string }).state, "failed");
  assert.ok(app.service.snapshot("local-owner", id).messages.items.find(message => message.role === "user" && message.requestId === requestId)?.execution?.endedAt);
  assert.ok(statuses.some(s => s.requestId === requestId && s.phase === "failed" && s.willRetry === false));
});

test("S1-06 threshold 摘要失败保留成功答复与成果，停止摘要不启动新请求", async t => {
  const { app, id } = await fixture(t, { fauxContextWindow: 6000, compaction: { reserveTokens: 4800, keepRecentTokens: 200 } });
  const statuses: ContextStatus[] = []; app.service.hub().subscribeContextStatus(id, s => statuses.push(s));
  let normal = 0;
  const failing: FauxResponseStep = ctx => {
    app.faux!.appendResponses([failing]);
    if (isSummary(ctx)) return fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid summary input" });
    return normal++ === 0 ? deliver() : fauxAssistantMessage("已交付两份，等待你看。".repeat(60));
  };
  app.faux!.setResponses([failing]);
  await send(app, id, "交付后整理失败"); await idle(app, id);
  assert.ok(statuses.some(s => s.phase === "failed"));
  const snapshot = app.service.snapshot("local-owner", id);
  assert.equal(snapshot.artifacts.items.length, 2);
  assert.match(snapshot.messages.items.find(m => m.role === "assistant")!.text, /已交付两份/);
  assert.ok(snapshot.messages.items.some(m => m.role === "system_notice" && m.text.includes("上下文整理未完成")));
  let summaryStarted!: () => void;
  const started = new Promise<void>(resolve => { summaryStarted = resolve; });
  const stopping: FauxResponseStep = async (ctx, options) => {
    app.faux!.appendResponses([stopping]);
    if (!isSummary(ctx)) return fauxAssistantMessage("继续讨论".repeat(100));
    summaryStarted();
    await new Promise<void>((_, reject) => options!.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    return fauxAssistantMessage("unreachable");
  };
  app.faux!.setResponses([stopping]);
  const requestId = await send(app, id, "继续讨论"); await started;
  app.service.stopRequest("local-owner", requestId!, { commandId: "stop-summary" }); await idle(app, id);
  assert.ok(statuses.some(s => s.requestId === requestId && s.phase === "cancelled"));
  assert.equal((app.database.prepare("SELECT state FROM requests WHERE id=?").get(requestId) as { state: string }).state, "stopped");
});

test("上一条修改意见按作品和事项读取，支持空态和旧消息", async t => {
  const { app, id } = await fixture(t);
  const ownerId = "local-owner", scope = { ownerId, conversationId: id };
  const a = seedConfirmedWork(app.database, new Date().toISOString(), scope, "轨道之上");
  const b = seedConfirmedWork(app.database, new Date().toISOString(), scope, "一杯早晨");
  const endpoint = (work: typeof a) => `/api/agent/v1/works/${work.workId}/groups/${work.groupId}/items/${work.itemId}/latest-feedback`;
  const note = (work: typeof a, text: string) => {
    assert.equal(work.content.kind, "artifact_revision");
    return app.service.addFeedback(ownerId, id, { commandId: `cmd-${crypto.randomUUID()}`, text,
      target: { workId: work.workId, artifactId: work.content.artifactId, revisionId: work.content.revisionId } }).receipt.messageId;
  };
  assert.equal((await app.app.inject({ url: endpoint(a) })).json().message, null);
  note(a, "先改片头");
  const lastA = note(a, "保留画面，降低配乐");
  for (let i = 0; i < 55; i++) note(b, `给咖啡短片的意见 ${i}`);
  assert.equal(app.service.snapshot(ownerId, id).messages.items.some(message => message.id === lastA), false);
  const response = await app.app.inject({ url: endpoint(a) });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().message.id, lastA);
  assert.throws(() => app.service.latestReviewFeedback("other-owner", a.workId, a.groupId, a.itemId));
  assert.equal((await app.app.inject({ url: endpoint(a).replace(a.itemId, b.itemId) })).statusCode, 404);
});

test("视频封面返回 JPEG、按不可变媒体重验证且权限先于缓存", async t => {
  const { app, id } = await fixture(t, { media: { autoStart: false } });
  const bytes = await readFile(path.join(studioRoot, "src/client/agent/preview/assets/coffee-preview.mp4"));
  const blobs = app.production!.blobs;
  const video = blobs.persist("local-owner", id, bytes, "video/mp4", 6000);
  const endpoint = (blobId: string) => `/api/agent/v1/blobs/${blobId}/poster`;
  const [first, concurrent] = await Promise.all([1, 2].map(() => app.app.inject({ url: endpoint(video.id) })));
  assert.equal(first!.statusCode, 200);
  assert.equal(first!.headers["content-type"], "image/jpeg");
  assert.equal(first!.rawPayload.readUInt16BE(0), 0xffd8);
  assert.deepEqual(first!.rawPayload, concurrent!.rawPayload);
  assert.equal(first!.headers["cache-control"], "private, max-age=86400, immutable");
  const headers = { "if-none-match": String(first!.headers.etag) };
  assert.equal((await app.app.inject({ url: endpoint(video.id), headers })).statusCode, 304);
  const other = app.service.createConversation("other-owner", { commandId: "other-start", title: "独立测试会话" }).conversation;
  const sameBytes = blobs.persist("other-owner", other.id, bytes, "video/mp4", 6000);
  assert.equal((await app.app.inject({ url: endpoint(sameBytes.id), headers })).statusCode, 404);
});

test("ISS-03 受控媒体支持私有强缓存、鉴权条件请求、单段 Range 和显式下载", async t => {
  const { app, id } = await fixture(t, { media: { autoStart: false } });
  const data = Buffer.from("0123456789");
  const blobs = app.production!.blobs;
  const other = app.service.createConversation("other-owner", { commandId: "foreign", title: "其他作品" }).conversation.id;
  for (const mime of ["video/mp4","video/webm","audio/mpeg","audio/wav","image/png","image/jpeg","image/webp"]) {
    const content = Buffer.concat([data, Buffer.from(mime)]);
    const blob = blobs.persist("local-owner", id, content, mime, null);
    const url = "/api/agent/v1/blobs/" + blob.id + "/content";
    const full = await app.app.inject({ url });
    assert.equal(full.statusCode, 200);
    assert.deepEqual(full.rawPayload, content);
    assert.match(String(full.headers["content-disposition"]), /^inline/);
    assert.equal(full.headers.etag, '"' + blob.digest + '"');
    assert.equal(full.headers["cache-control"], "private, max-age=60, must-revalidate");
    assert.equal(full.headers.vary, "Cookie");
    const conditional = await app.app.inject({ url, headers: { "if-none-match": "W/" + full.headers.etag } });
    assert.equal(conditional.statusCode, 304);
    assert.equal(conditional.rawPayload.length, 0);
    const partial = await app.app.inject({ url, headers: { range: "bytes=2-4", "if-range": String(full.headers.etag) } });
    assert.equal(partial.statusCode, 206); assert.equal(partial.body, "234");
    assert.equal(partial.headers["content-range"], "bytes 2-4/" + content.length);
    assert.equal((await app.app.inject({ url, headers: { range: "bytes=-2" } })).body, mime.slice(-2));
    assert.equal((await app.app.inject({ url, headers: { range: "bytes=2-", "if-range": '"another"' } })).statusCode, 200);
    assert.equal((await app.app.inject({ url: url + "?download=1" })).headers["content-disposition"], "attachment");
    const invalid = await app.app.inject({ url, headers: { range: "bytes=999999-" } });
    assert.equal(invalid.statusCode, 416);
    // RFC 9110：未知单位或多段 Range 回退完整 200，而非 416。
    const unknownUnit = await app.app.inject({ url, headers: { range: "items=0-3" } });
    assert.equal(unknownUnit.statusCode, 200);
    assert.deepEqual(unknownUnit.rawPayload, content);
    const multipartRange = await app.app.inject({ url, headers: { range: "bytes=0-1, 3-4" } });
    assert.equal(multipartRange.statusCode, 200);
    assert.deepEqual(multipartRange.rawPayload, content);
    const foreign = blobs.persist("other-owner", other, content, mime, null);
    const denied = await app.app.inject({ url: "/api/agent/v1/blobs/" + foreign.id + "/content", headers: { "if-none-match": String(full.headers.etag) } });
    assert.equal(denied.statusCode, 404);
    for (const response of [full, partial, conditional, invalid, denied]) {
      assert.equal(response.headers["x-content-type-options"], "nosniff");
      assert.equal(response.headers["content-security-policy"], "default-src 'none'; sandbox");
    }
  }
});

test("ISS-10 登录与登出校验页面源和请求头，拒绝时保存现有会话与限流额度", async t => {
  const runtime = await fixture(t);
  const origin = "https://frame.example";
  const app = buildFrameApp({ agent: { service: runtime.app.service, resolveOwner: () => undefined, uiOrigin: origin }, auth: {
    username: "owner", passwordHash: createPasswordHash("fixture-password", Buffer.from("fixture-salt")),
    sessionSecret: "fixture-only-session-secret-at-least-32-characters", secureCookie: true, loginAttemptLimit: 1,
  } });
  t.after(() => app.close());
  const valid = { host: "frame.example", origin, "x-video-factory-request": "studio" };
  const post = (route: string, headers: Record<string, string>) => app.inject({ method: "POST", url: "/api/auth/" + route,
    headers, payload: route === "login" ? { username: "owner", password: "fixture-password" } : {} });
  const denied = [{ host: valid.host, origin }, { host: valid.host, "x-video-factory-request": "studio" },
    { ...valid, origin: "https://other.example" }, { ...valid, host: "other.example" }];
  for (const headers of denied) {
    const response = await post("login", headers);
    assert.equal(response.statusCode, 403); assert.equal(response.json().code, "FORBIDDEN");
  }
  const ok = await post("login", valid);
  assert.equal(ok.statusCode, 200);
  const cookie = ok.cookies.map(entry => entry.name + "=" + entry.value).join("; ");
  for (const headers of denied) {
    const response = await post("logout", { ...headers, cookie });
    assert.equal(response.statusCode, 403); assert.equal(response.json().code, "FORBIDDEN");
    assert.equal((await app.inject({ url: "/api/auth/session", headers: { cookie } })).json().authenticated, true);
  }
  assert.equal((await post("logout", { ...valid, cookie })).statusCode, 204);
  assert.equal((await app.inject({ url: "/api/auth/session", headers: { cookie } })).json().authenticated, false);
});
