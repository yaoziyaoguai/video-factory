import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall, validateToolArguments, type JsonObject } from "@earendil-works/pi-ai";
import { assembleOfflineAgent, type OfflineAgentAssembly } from "../src/server/agent/offline.js";
import type { Message, MessageInput, OperationRequest, ProductionIntent, Snapshot } from "../src/shared/agent/generated/contracts.js";
import { validatorFor } from "../src/server/agent/validate.js";
import { inlineSchema } from "../src/server/agent/pi-tools.js";

test("Pi 原生工具入口执行 canonical 正反例，业务层不重复解析同一结构", async () => {
  const examples: { name: string; schema: string; valid: boolean; value: JsonObject }[] = JSON.parse(
    await readFile(new URL("../../../contracts/agent/v1/examples.json", import.meta.url), "utf8"),
  );
  const toolSchemas = new Set(["ToolReadArtifact", "ToolReadProposal", "ToolReadRun", "ToolListProduction", "ToolSearchMaterials", "ToolReadTrends", "ToolImportMaterial", "ToolDelivery", "ToolPrepareProposal", "ToolEditVideo", "ToolRenderProject"]);
  for (const example of examples.filter(item => toolSchemas.has(item.schema))) {
    const validate = () => validateToolArguments(
      { name: example.schema, description: "工具契约边界", parameters: inlineSchema(example.schema) },
      { type: "toolCall", id: "contract-check", name: example.schema, arguments: example.value },
    );
    if (example.valid) assert.doesNotThrow(validate, example.name);
    else assert.throws(validate, /Validation failed/, example.name);
  }
});

const origin = "http://127.0.0.1:4398";
const input = (text: string, extra: Partial<MessageInput> = {}): MessageInput => ({
  commandId: `cmd-${crypto.randomUUID()}`, text, target: null, skillId: null, proposalRef: null,
  mode: "new", steerRequestId: null, ...extra,
});
const deliver = (title: string) => fauxAssistantMessage([fauxToolCall("deliver_artifacts", {
  items: [{ mode: "create", title, kind: "prompt", content: { format: "markdown", text: title } }],
})]);
async function waitFor(check: () => boolean, ms = 5000) {
  const until = Date.now() + ms;
  while (!check()) { assert.ok(Date.now() < until, "condition timed out"); await new Promise(r => setTimeout(r, 10)); }
}
function latch() {
  let release!: () => void;
  const ready = new Promise<void>(r => { release = r; });
  return { ready, release };
}
async function fixture(t: TestContext, options: Record<string, unknown> = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-audit-"));
  const a = await assembleOfflineAgent({ dataDir, uiOrigin: origin, ...options });
  t.after(async () => { await a.close(); await rm(dataDir, { recursive: true, force: true }); });
  return a;
}
function create(a: OfflineAgentAssembly, title: string) {
  return a.service.createConversation("local-owner", { commandId: `cmd-${crypto.randomUUID()}`, title }).conversation.id;
}
const snap = (a: OfflineAgentAssembly, id: string) => a.service.snapshot("local-owner", id);
async function done(a: OfflineAgentAssembly, id: string) {
  await waitFor(() => !a.database.prepare("SELECT id FROM requests WHERE conversation_id=? AND state IN ('queued','running')").get(id));
}

test("Pi 严格合同：SDK 自动转换数字或删除可选 null 后，不得执行业务工具", async t => {
  const a = await fixture(t); const id = create(a, "strict tool boundary");
  let blocked = 0;
  for (const malformed of [
    { name: "deliver_artifacts", args: { items: [{ mode: "create", title: 42, kind: "prompt", content: { format: "markdown", text: "test" } }] } },
    { name: "read_trends", args: { limit: 5, sourceIds: null } },
  ]) {
    a.faux!.setResponses([fauxAssistantMessage([fauxToolCall(malformed.name, malformed.args)]), context => {
      const result = context.messages.filter(message => message.role === "toolResult").at(-1);
      assert.equal(result?.role === "toolResult" && result.isError, true);
      assert.match(JSON.stringify(result), /不能隐式转换或删除字段/);
      blocked++;
      return fauxAssistantMessage("请改正输入类型。");
    }]);
    await a.service.sendMessage("local-owner", id, input("提交严格类型测试")); await done(a, id);
    assert.equal(snap(a, id).artifacts.items.length, 0, "错误输入不得被转换后写入产物");
  }
  assert.equal(blocked, 2);
  a.faux!.setResponses([deliver("有效产物"), fauxAssistantMessage("done")]);
  await a.service.sendMessage("local-owner", id, input("提交正常产物")); await done(a, id);
  assert.deepEqual(snap(a, id).artifacts.items.map(item => item.title), ["有效产物"]);
});

test("A-12 simultaneous tool calls retain their own conversation context", async t => {
  const a = await fixture(t);
  const first = create(a, "first"), second = create(a, "second");
  const gateA = latch(), gateB = latch();
  let enteredA = false, enteredB = false;
  a.faux!.setResponses([
    async () => { enteredA = true; await gateA.ready; return deliver("output A"); },
    async () => { enteredB = true; await gateB.ready; return deliver("output B"); },
    fauxAssistantMessage("A done"), fauxAssistantMessage("B done"),
  ]);
  try {
    await a.service.sendMessage("local-owner", first, input("produce A"));
    await waitFor(() => enteredA);
    await a.service.sendMessage("local-owner", second, input("produce B"));
    await waitFor(() => enteredB);
    gateA.release(); await done(a, first);
    gateB.release(); await done(a, second);
    assert.deepEqual(snap(a, first).artifacts.items.map(x => x.title), ["output A"]);
    assert.deepEqual(snap(a, second).artifacts.items.map(x => x.title), ["output B"]);
  } finally { gateA.release(); gateB.release(); }
});

test("A-30 explicit skillId expands the installed Pi Skill for this request", async t => {
  const a = await fixture(t); const id = create(a, "skill");
  let userContent = "";
  a.faux!.setResponses([context => {
    assert.match(JSON.stringify(context.messages.filter(message => message.role === "system")), /<available_skills>/);
    userContent = JSON.stringify(context.messages.filter(x => x.role === "user"));
    return fauxAssistantMessage("done");
  }]);
  await a.service.sendMessage("local-owner", id, input("请给三个方向", { skillId: "travel-prompt-kit" }));
  await done(a, id);
  assert.match(userContent, /<skill name=|<skill>/);
  assert.match(userContent, /travel-prompt-kit/);
});

test("审计 F4：指定 Skill 加载期间停止，不再进入 Pi prompt；下一条请求正常", async t => {
  const a = await fixture(t); const id = create(a, "stop skill load");
  const gate = latch(), entered = latch(); let calls = 0;
  const list = a.host.listSkills.bind(a.host);
  a.host.listSkills = async () => { entered.release(); await gate.ready; return list(); };
  a.faux!.setResponses([() => { calls++; return fauxAssistantMessage("只应属于后续请求"); }]);
  try {
    const sent = await a.service.sendMessage("local-owner", id, input("指定 Skill", { skillId: "travel-prompt-kit" }));
    await entered.ready;
    a.service.stopRequest("local-owner", sent.receipt.requestId!, { commandId: "stop-during-skill" });
    gate.release(); await done(a, id);
    assert.equal(calls, 0, "停止后的请求不得重新调用模型");
    assert.equal((a.database.prepare("SELECT state FROM requests WHERE id=?").get(sent.receipt.requestId) as { state: string }).state, "stopped");
    await a.service.sendMessage("local-owner", id, input("换个话题")); await done(a, id);
    assert.equal(calls, 1);
  } finally { gate.release(); a.host.listSkills = list; }
});

test("A-28 committed delivery already has a durable message reference before Pi gets its result", async t => {
  let atCommit: unknown;
  const a = await fixture(t, { crashPoint: (point: string) => {
    if (point === "after-deliver-commit") atCommit = snap(a, id).messages.items.find(x => x.role === "assistant")?.references;
  } });
  const id = create(a, "receipt");
  a.faux!.setResponses([deliver("a"), fauxAssistantMessage("done")]);
  await a.service.sendMessage("local-owner", id, input("produce")); await done(a, id);
  assert.ok(atCommit && (atCommit as { artifacts: unknown[] }).artifacts.length === 1);
});

test("A-31 all snapshot initial pages share its event watermark", async t => {
  const a = await fixture(t); const id = create(a, "watermarks");
  a.faux!.setResponses([deliver("one"), fauxAssistantMessage("done")]);
  await a.service.sendMessage("local-owner", id, input("produce")); await done(a, id);
  const snapshot = snap(a, id);
  for (const page of [snapshot.messages, snapshot.artifacts, snapshot.proposals, snapshot.runs]) assert.equal(page.watermark, snapshot.eventCursor);
});

test("A-23 malformed JSON returns the v1 INVALID_INPUT error", async t => {
  const a = await fixture(t);
  const response = await a.app.inject({ method: "POST", url: "/api/agent/v1/conversations", headers: {
    origin, "content-type": "application/json", "x-video-factory-request": "studio",
  }, payload: '{"title":' });
  assert.equal(response.statusCode, 400); assert.equal(response.json().code, "INVALID_INPUT");
});

test("A-17 terminal request replays the same batch with a new toolCallId", async t => {
  const a = await fixture(t), id = create(a, "replay");
  a.faux!.setResponses([deliver("one"), fauxAssistantMessage("done")]);
  const { receipt } = await a.service.sendMessage("local-owner", id, input("produce")); await done(a, id);
  const { BusinessTools } = await import("../src/server/agent/pi-tools.js");
  const { OFFLINE_QUOTE_CATALOG } = await import("../src/server/agent/offline.js");
  const row = a.database.prepare("SELECT * FROM tool_invocations WHERE request_id=? AND tool_name='deliver_artifacts'").get(receipt.requestId) as { args_json: string };
  const request = a.database.prepare("SELECT execution_epoch FROM requests WHERE id=?").get(receipt.requestId) as { execution_epoch: number };
  const context = { actorId: "local-owner", conversationId: id, requestId: receipt.requestId, executionEpoch: request.execution_epoch, target: null, toolCallId: "call-new" };
  const tools = new BusinessTools(a.database, () => new Date().toISOString(), () => OFFLINE_QUOTE_CATALOG);
  const result = await tools.deliverArtifacts(context as never, JSON.parse(row.args_json));
  assert.equal(result.replayed, true);
  assert.equal(snap(a, id).artifacts.items.length, 1);
  await assert.rejects(tools.deliverArtifacts({ ...context, toolCallId: "call-different" } as never, { items: [{ mode: "create", title: "other", kind: "prompt", content: { format: "markdown", text: "different" } }] }), (e: any) => e.code === "DELIVERY_CLOSED");
});

test("A-19 one bad reference rejects the entire batch without consuming delivery", async t => {
  const a = await fixture(t), id = create(a, "atomic");
  const good = { mode: "create", title: "valid", kind: "prompt", content: { format: "markdown", text: "valid" } };
  a.faux!.setResponses([
    fauxAssistantMessage([fauxToolCall("deliver_artifacts", { items: [good, { mode: "revise", artifactId: "missing-artifact", baseRevisionId: "missing-revision", content: { format: "markdown", text: "bad" } }, { ...good, title: "also valid" }] })]),
    () => { assert.equal(snap(a, id).artifacts.items.length, 0); assert.equal((a.database.prepare("SELECT COUNT(*) AS n FROM request_deliveries").get() as { n: number }).n, 0); return deliver("retry valid"); },
    fauxAssistantMessage("done"),
  ]);
  await a.service.sendMessage("local-owner", id, input("produce")); await done(a, id);
  assert.deepEqual(snap(a, id).artifacts.items.map(item => item.title), ["retry valid"]);
});

test("A-24 普通装配工具白名单随合同同步；Skill 读取不再有间接业务工具", async t => {
  const { buildAgentTools, BusinessTools } = await import("../src/server/agent/pi-tools.js");
  const a = await fixture(t);
  const definitions = buildAgentTools({ current: null }, new BusinessTools(a.database, () => new Date().toISOString(), () => ({})));
  // Skill 参考文件读取已收敛到隔离创作环境的原生 read（/skills）；普通装配只保留业务工具白名单。
  assert.deepEqual(definitions.map(tool => tool.name).sort(), [
    "capture_video_frame", "confirm_review", "create_subtitles", "deliver_artifacts", "dub_free", "edit_video", "import_library_asset", "import_material", "list_library_assets", "list_production", "prepare_production",
    "publish_project", "read_artifact", "read_material_batch", "read_proposal", "read_run",
    "read_trends", "read_work", "record_work_feedback", "render_project", "review_media", "search_materials", "start_work", "update_work_memory",
  ]);
});

test("A-16 timeout ends the turn and the next queued request still completes", async t => {
  const a = await fixture(t, { limits: { turnMs: 100, maxToolCalls: 32 }, fauxTokensPerSecond: 100 });
  const id = create(a, "timeout");
  a.faux!.setResponses([fauxAssistantMessage("long response that must be interrupted ".repeat(10)), fauxAssistantMessage("")]);
  const slow = await a.service.sendMessage("local-owner", id, input("slow"));
  const next = await a.service.sendMessage("local-owner", id, input("next"));
  await done(a, id);
  const messages = snap(a, id).messages.items;
  assert.match(messages.find(message => message.role === "system_notice" && message.requestId === slow.receipt.requestId)?.text ?? "", /时间上限/);
  const limited = messages.find(message => message.id === slow.receipt.messageId)!;
  const later = messages.find(message => message.id === next.receipt.messageId)!;
  assert.equal(limited.state, "completed");
  assert.equal(limited.execution?.completionReason, "timeout");
  assert.ok(limited.execution?.endedAt);
  assert.equal(later.state, "completed");
  assert.equal(later.execution?.completionReason, "finished");
  assert.deepEqual(later.execution?.progress.steps, []);
  assert.equal((a.database.prepare("SELECT state FROM requests WHERE conversation_id=? ORDER BY queue_seq DESC LIMIT 1").get(id) as { state: string }).state, "completed");

  const reread = await a.app.inject({ method: "GET", url: `/api/agent/v1/messages/${limited.id}` });
  assert.equal(reread.statusCode, 200);
  assert.deepEqual(validatorFor("Message")(reread.json()), { ok: true });
  assert.deepEqual(reread.json<Message>().execution, limited.execution);
  const refreshed = await a.app.inject({ method: "GET", url: `/api/agent/v1/conversations/${id}/snapshot` });
  assert.equal(refreshed.statusCode, 200);
  assert.deepEqual(refreshed.json<Snapshot>().messages.items.find(message => message.id === limited.id)?.execution, limited.execution);
});

test("A-16 explicit maxToolCalls still stops the 33rd tool; no retry or automatic next turn", async t => {
  const a = await fixture(t, { limits: { turnMs: 60_000, maxToolCalls: 32 } }), id = create(a, "tool limit");
  a.faux!.setResponses([fauxAssistantMessage(Array.from({ length: 33 }, (_, i) => fauxToolCall("list_production", { kind: "proposals" }, { id: `call-${i}` })))]);
  const { receipt } = await a.service.sendMessage("local-owner", id, input("many tools")); await done(a, id);
  const handle = await a.host.openConversationSession(id, "s1", undefined, [], await a.host.modelForBinding(a.service.bootstrap("local-owner").models[0]!.binding));
  try {
    const results = handle.session.messages.filter(message => message.role === "toolResult" && !message.isError);
    assert.equal(results.length, 32);
    assert.match(snap(a, id).messages.items.filter(message => message.role === "system_notice").map(message => message.text).join(" "), /工具调用上限/);
    const limited = a.service.readMessage("local-owner", receipt.messageId);
    assert.equal(limited.state, "completed");
    assert.equal(limited.execution?.completionReason, "tool_limit");
    assert.equal((a.database.prepare("SELECT COUNT(*) AS n FROM requests WHERE conversation_id=?").get(id) as { n: number }).n, 1);
  } finally { handle.session.dispose(); }
});

test("A-16 生产默认无正常回合 32 次工具硬上限：超过 32 次真实工具调用自然完成", async t => {
  const a = await fixture(t), id = create(a, "unlimited default tools");
  a.faux!.setResponses([
    fauxAssistantMessage(Array.from({ length: 18 }, (_, i) => fauxToolCall("list_production", { kind: "proposals" }, { id: `step1-${i}` }))),
    fauxAssistantMessage(Array.from({ length: 18 }, (_, i) => fauxToolCall("list_production", { kind: "runs" }, { id: `step2-${i}` }))),
    fauxAssistantMessage("36 次工具调用已全部完成。"),
  ]);
  const { receipt } = await a.service.sendMessage("local-owner", id, input("多步正常执行超过 32 次工具"));
  await done(a, id);
  const handle = await a.host.openConversationSession(id, "s1", undefined, [], await a.host.modelForBinding(a.service.bootstrap("local-owner").models[0]!.binding));
  try {
    const results = handle.session.messages.filter(message => message.role === "toolResult" && !message.isError);
    assert.equal(results.length, 36);
    const completed = a.service.readMessage("local-owner", receipt.messageId);
    assert.equal(completed.state, "completed");
    assert.equal(completed.execution?.completionReason, "finished");
    const items = snap(a, id).messages.items;
    const reply = items.find(message => message.role === "assistant" && message.requestId === receipt.requestId);
    assert.equal(reply?.text, "36 次工具调用已全部完成。");
    assert.equal(items.filter(message => message.role === "system_notice").length, 0);
  } finally { handle.session.dispose(); }
});

test("A-16 同因无进展重试保护：3次同因中止并给具体安全恢复提示；纯读同态不清零、写入/新状态/异参/异因可继续", async t => {
  const { classifyToolFailureCause, stripNonSubstantiveToolArgs, noticeFor } = await import("../src/server/agent/executor.js");
  const { AgentToolError } = await import("../src/server/agent/errors.js");

  // 1) 忽略 commandId/callId 等非实质键，且区分同一错误码下的不同业务失败原因（指纹不回显敏感原文）
  assert.deepEqual(
    stripNonSubstantiveToolArgs({ proposalId: "prp-1", commandId: "cmd-a", callId: "call-1", nested: { toolCallId: "tc-9", workId: "wrk-1" } }),
    { proposalId: "prp-1", nested: { workId: "wrk-1" } },
  );
  const causeA = classifyToolFailureCause("render_project", new AgentToolError("INVALID_INPUT", "这一版字幕尚未认可，secret=sk-loop-1"));
  const causeASameWithNewCmd = classifyToolFailureCause("render_project", new AgentToolError("INVALID_INPUT", "这一版字幕尚未认可，secret=sk-loop-1"));
  const causeBDifferentReason = classifyToolFailureCause("render_project", new AgentToolError("INVALID_INPUT", "输出时长超出单镜限制"));
  assert.ok(causeA && causeASameWithNewCmd && causeBDifferentReason);
  assert.equal(causeA.causeHash, causeASameWithNewCmd.causeHash);
  assert.notEqual(causeA.causeHash, causeBDifferentReason.causeHash);
  const safeMsg = noticeFor("failed", "tool_loop", undefined, undefined, null, causeA.context)!;
  assert.match(safeMsg, /提交视频渲染/);
  assert.match(safeMsg, /字幕修订尚未认可/);
  assert.match(safeMsg, /校对并认可/);
  assert.doesNotMatch(safeMsg, /sk-loop-1/);

  const a = await fixture(t), id = create(a, "tool failure loop guard");
  // 2) 不同实质参数失败不误杀
  a.faux!.setResponses([
    fauxAssistantMessage(Array.from({ length: 5 }, (_, i) => fauxToolCall("read_proposal", { proposalId: `prp-miss-${i}` }, { id: `diff-${i}` }))),
    fauxAssistantMessage("已核对完 5 个提案 ID，均不存在。"),
  ]);
  const varied = await a.service.sendMessage("local-owner", id, input("核对不同提案"));
  await done(a, id);
  assert.equal(a.service.readMessage("local-owner", varied.receipt.messageId).execution?.completionReason, "finished");

  // 3) 写入类进展（start_work）会清零旧失败计数：2 次失败 + 真实写入进展 + 2 次失败仍正常完成
  a.faux!.setResponses([
    fauxAssistantMessage([
      fauxToolCall("read_proposal", { proposalId: "prp-after-write" }, { id: "wr-1" }),
      fauxToolCall("read_proposal", { proposalId: "prp-after-write" }, { id: "wr-2" }),
      fauxToolCall("start_work", { title: "新建作品推进状态" }, { id: "wr-progress" }),
      fauxToolCall("read_proposal", { proposalId: "prp-after-write" }, { id: "wr-3" }),
      fauxToolCall("read_proposal", { proposalId: "prp-after-write" }, { id: "wr-4" }),
    ]),
    fauxAssistantMessage("已新建作品并核对完毕。"),
  ]);
  const writeProg = await a.service.sendMessage("local-owner", id, input("写入进展重置测试"));
  await done(a, id);
  assert.equal(a.service.readMessage("local-owner", writeProg.receipt.messageId).execution?.completionReason, "finished");

  // 4) 纯读观测到真实新状态变化会清零失败计数：先读 read_work → 失败2次 → 外部状态推进（revision/title 变化）再读到新状态 → 再失败2次仍完成
  const existingWorkId = (a.database.prepare("SELECT id FROM works WHERE conversation_id=? LIMIT 1").pluck().get(id) as string);
  a.faux!.setResponses([
    fauxAssistantMessage([
      fauxToolCall("read_work", { workId: existingWorkId }, { id: "obs-0" }),
      fauxToolCall("read_proposal", { proposalId: "prp-obs" }, { id: "obs-f1" }),
      fauxToolCall("read_proposal", { proposalId: "prp-obs" }, { id: "obs-f2" }),
    ]),
    () => {
      // 模拟外部推进作品版本，使下一次 read_work 纯读真实观测到新状态
      a.database.prepare("UPDATE works SET revision = revision + 1, title = '推进后的作品状态' WHERE id = ?").run(existingWorkId);
      return fauxAssistantMessage([
        fauxToolCall("read_work", { workId: existingWorkId }, { id: "obs-1" }),
        fauxToolCall("read_proposal", { proposalId: "prp-obs" }, { id: "obs-f3" }),
        fauxToolCall("read_proposal", { proposalId: "prp-obs" }, { id: "obs-f4" }),
      ]);
    },
    fauxAssistantMessage("读到新进展后已完成检查。"),
  ]);
  const readProg = await a.service.sendMessage("local-owner", id, input("读到新状态重置测试"));
  await done(a, id);
  assert.equal(a.service.readMessage("local-owner", readProg.receipt.messageId).execution?.completionReason, "finished");

  // 5) 反复读到相同状态的纯读（list_production）不能清零失败计数：第 3 次同因失败即中止并报具体安全原因与恢复指引
  a.faux!.setResponses([
    fauxAssistantMessage([
      fauxToolCall("read_proposal", { proposalId: "prp-stuck-secret-99" }, { id: "loop-1" }),
      fauxToolCall("list_production", { kind: "proposals" }, { id: "noop-read-1" }),
      fauxToolCall("read_proposal", { proposalId: "prp-stuck-secret-99" }, { id: "loop-2" }),
      fauxToolCall("list_production", { kind: "proposals" }, { id: "noop-read-2" }),
      fauxToolCall("read_proposal", { proposalId: "prp-stuck-secret-99" }, { id: "loop-3" }),
      fauxToolCall("read_proposal", { proposalId: "prp-stuck-secret-99" }, { id: "loop-4" }),
    ]),
    fauxAssistantMessage("不应再执行"),
  ]);
  const stuck = await a.service.sendMessage("local-owner", id, input("重复同因穿插无效纯读"));
  await done(a, id);
  const failed = a.service.readMessage("local-owner", stuck.receipt.messageId);
  assert.equal(failed.state, "failed");
  assert.equal(failed.execution?.completionReason, undefined);
  const notice = snap(a, id).messages.items.find(message => message.role === "system_notice" && message.requestId === stuck.receipt.requestId);
  assert.match(notice?.text ?? "", /核对制作提案/);
  assert.match(notice?.text ?? "", /不存在或已归档/);
  assert.match(notice?.text ?? "", /刷新查看/);
  assert.doesNotMatch(notice?.text ?? "", /prp-stuck-secret-99/);
  const diagRow = a.database.prepare("SELECT server_json FROM turn_diagnostics WHERE request_id=?").get(stuck.receipt.requestId) as { server_json: string };
  const diag = JSON.parse(diagRow.server_json) as { failureCategory: string; abortReason: string };
  assert.equal(diag.abortReason, "tool_loop");
  assert.equal(diag.failureCategory, "tool_loop");

  // 6) 首次不同参数纯读（list_production proposals -> runs）不可清理既有确定性工具失败计数，第 3 次同因失败仍中止
  a.faux!.setResponses([
    fauxAssistantMessage([
      fauxToolCall("read_proposal", { proposalId: "prp-fresh-read-cant-clear" }, { id: "fr-1" }),
      fauxToolCall("list_production", { kind: "proposals" }, { id: "fr-read-1" }),
      fauxToolCall("read_proposal", { proposalId: "prp-fresh-read-cant-clear" }, { id: "fr-2" }),
      fauxToolCall("list_production", { kind: "runs" }, { id: "fr-read-2" }),
      fauxToolCall("read_proposal", { proposalId: "prp-fresh-read-cant-clear" }, { id: "fr-3" }),
    ]),
    fauxAssistantMessage("不应再执行"),
  ]);
  const freshReadLoop = await a.service.sendMessage("local-owner", id, input("首次异参纯读不清零同因失败"));
  await done(a, id);
  assert.equal(a.service.readMessage("local-owner", freshReadLoop.receipt.messageId).state, "failed");
  const freshDiag = JSON.parse(
    (a.database.prepare("SELECT server_json FROM turn_diagnostics WHERE request_id=?").get(freshReadLoop.receipt.requestId) as { server_json: string }).server_json,
  ) as { failureCategory: string; abortReason: string };
  assert.equal(freshDiag.abortReason, "tool_loop");
  assert.equal(freshDiag.failureCategory, "tool_loop");
});

test("A-16 Pi 执行前 schema 校验同因3次中止：去 Received arguments/私密内容、修正/异参异因/进展/新输入重置、普通工具不双计且按请求隔离", async t => {
  const { classifyPreExecutionValidationFailure, noticeFor } = await import("../src/server/agent/executor.js");

  // 1) 纯函数边界：仅匹配明确的 Validation failed for tool "..."，剥离 Received arguments 与私密字段，忽略瞬时/SIG/非校验错误
  const val1 = classifyPreExecutionValidationFailure("read_proposal", {
    content: [{
      type: "text",
      text: 'Validation failed for tool "read_proposal":\n  - proposalId: must be string\n\nReceived arguments:\n{\n  "proposalId": { "apiKey": "sk-val-unit-secret-111" },\n  "commandId": "cmd-val-a"\n}',
    }],
  });
  const val2 = classifyPreExecutionValidationFailure("read_proposal", {
    content: [{
      type: "text",
      text: 'Validation failed for tool "read_proposal":\n  - proposalId: must be string\n\nReceived arguments:\n{\n  "proposalId": { "apiKey": "sk-val-unit-secret-222" },\n  "commandId": "cmd-val-b"\n}',
    }],
  });
  const valDifferentReason = classifyPreExecutionValidationFailure("read_proposal", {
    content: [{
      type: "text",
      text: 'Validation failed for tool "read_proposal":\n  - proposalId: must have required property \'proposalId\'\n\nReceived arguments:\n{}',
    }],
  });
  assert.ok(val1 && val2 && valDifferentReason);
  assert.equal(val1.code, "INVALID_INPUT");
  assert.equal(val1.causeHash, val2.causeHash);
  assert.notEqual(val1.causeHash, valDifferentReason.causeHash);
  const valNotice = noticeFor("failed", "tool_loop", undefined, undefined, null, val1.context)!;
  assert.match(valNotice, /核对制作提案/);
  assert.match(valNotice, /调用参数不符合当前工具校验要求/);
  assert.doesNotMatch(valNotice, /sk-val-unit-secret|Received arguments|cmd-val-/);

  for (const ignored of [
    'Validation failed for tool "other_tool":\n  - proposalId: must be string',
    'Validation failed for tool "read_proposal":\n\nReceived arguments:\n{}',
    'Tool read_proposal not found',
    'Operation aborted',
    'SIGKILL',
    'Service unavailable: validation failed upstream',
    'Invalid arguments for tool "read_proposal": Unexpected end of JSON input',
    '工具参数不符合严格类型合同，不能隐式转换或删除字段。请按声明重新提供。',
  ]) {
    assert.equal(
      classifyPreExecutionValidationFailure("read_proposal", { content: [{ type: "text", text: ignored }] }),
      null,
      `不应误计入非 Pi schema 校验错误: ${ignored}`,
    );
  }

  const a = await fixture(t);

  // 2) 真实 Pi schema 校验连续 3 次同因失败中止（跨不同动态 commandId），第 4 次不执行且无私密信息外泄
  const idAbort = create(a, "pi validation loop abort");
  const secretPayload = { token: "sk-live-validation-secret-999" };
  let fourthCalled = false;
  a.faux!.setResponses([
    fauxAssistantMessage([fauxToolCall("read_proposal", { proposalId: secretPayload, commandId: "cmd-pv-1" }, { id: "pv-1" })]),
    fauxAssistantMessage([fauxToolCall("read_proposal", { proposalId: secretPayload, commandId: "cmd-pv-2" }, { id: "pv-2" })]),
    fauxAssistantMessage([fauxToolCall("read_proposal", { proposalId: secretPayload, commandId: "cmd-pv-3" }, { id: "pv-3" })]),
    () => {
      fourthCalled = true;
      return fauxAssistantMessage([fauxToolCall("read_proposal", { proposalId: secretPayload, commandId: "cmd-pv-4" }, { id: "pv-4" })]);
    },
  ]);
  const abortedTurn = await a.service.sendMessage("local-owner", idAbort, input("触发真实 Pi 校验三次中止"));
  await done(a, idAbort);
  assert.equal(fourthCalled, false, "第 3 次校验失败中止后不得继续发起第 4 步模型调用");
  assert.equal(a.service.readMessage("local-owner", abortedTurn.receipt.messageId).state, "failed");
  const abortDiag = JSON.parse(
    (a.database.prepare("SELECT server_json FROM turn_diagnostics WHERE request_id=?").get(abortedTurn.receipt.requestId) as { server_json: string }).server_json,
  ) as { failureCategory: string; abortReason: string };
  assert.equal(abortDiag.abortReason, "tool_loop");
  assert.equal(abortDiag.failureCategory, "tool_loop");
  const abortNotice = snap(a, idAbort).messages.items.find(
    message => message.role === "system_notice" && message.requestId === abortedTurn.receipt.requestId,
  );
  assert.match(abortNotice?.text ?? "", /核对制作提案/);
  assert.match(abortNotice?.text ?? "", /调用参数不符合当前工具校验要求/);
  assert.doesNotMatch(abortNotice?.text ?? "", /sk-live-validation-secret-999|Received arguments|cmd-pv-/);
  const abortSession = await a.host.openConversationSession(idAbort, "s1", undefined, [], await a.host.modelForBinding(a.service.bootstrap("local-owner").models[0]!.binding));
  try {
    const valResults = abortSession.session.messages.filter(
      (message): message is Extract<(typeof abortSession.session.messages)[number], { role: "toolResult" }> =>
        message.role === "toolResult" && message.isError,
    );
    assert.equal(valResults.length, 3);
    for (const item of valResults) {
      const text = item.content.filter((block): block is { type: "text"; text: string } => block.type === "text").map(block => block.text).join("\n");
      assert.match(text, /^Validation failed for tool "read_proposal":/);
    }
  } finally { abortSession.session.dispose(); }

  // 3) 校验失败 2 次后修正为合法参数 → 正常完成；且不同实质参数/不同校验原因不会误中止
  const idRecover = create(a, "pi validation recover and varied");
  a.faux!.setResponses([
    fauxAssistantMessage([fauxToolCall("list_production", { kind: "bad-recover" }, { id: "rec-1" })]),
    fauxAssistantMessage([fauxToolCall("list_production", { kind: "bad-recover" }, { id: "rec-2" })]),
    fauxAssistantMessage([fauxToolCall("list_production", { kind: "proposals" }, { id: "rec-ok" })]),
    fauxAssistantMessage("修正参数后已成功读取提案列表。"),
  ]);
  const recovered = await a.service.sendMessage("local-owner", idRecover, input("两次校验失败后修正成功"));
  await done(a, idRecover);
  assert.equal(a.service.readMessage("local-owner", recovered.receipt.messageId).execution?.completionReason, "finished");

  a.faux!.setResponses([
    fauxAssistantMessage([
      fauxToolCall("list_production", {}, { id: "var-missing" }),
      fauxToolCall("list_production", { kind: "bad-enum-a" }, { id: "var-enum-a" }),
      fauxToolCall("list_production", { kind: "bad-enum-b" }, { id: "var-enum-b" }),
      fauxToolCall("list_production", { kind: { wrong: "type" } }, { id: "var-type" }),
      fauxToolCall("list_production", { kind: "bad-enum-c" }, { id: "var-enum-c" }),
    ]),
    fauxAssistantMessage("不同参数与校验原因均未误中止。"),
  ]);
  const variedVal = await a.service.sendMessage("local-owner", idRecover, input("不同校验参数与原因不误杀"));
  await done(a, idRecover);
  assert.equal(a.service.readMessage("local-owner", variedVal.receipt.messageId).execution?.completionReason, "finished");

  // 4) 普通进入 wrapper 的工具错误不双计：2 次失败可完成，3 次相同失败才在恰好第 3 次中止
  const idNoDouble = create(a, "no double count for wrapper tool error");
  a.faux!.setResponses([
    fauxAssistantMessage([
      fauxToolCall("read_proposal", { proposalId: "prp-no-double-2" }, { id: "nd-1" }),
      fauxToolCall("read_proposal", { proposalId: "prp-no-double-2" }, { id: "nd-2" }),
      fauxToolCall("start_work", { title: "   " }, { id: "nd-inv-1" }),
      fauxToolCall("start_work", { title: "   " }, { id: "nd-inv-2" }),
    ]),
    fauxAssistantMessage("两次普通工具失败未被双计，正常完成。"),
  ]);
  const twoWrapperFails = await a.service.sendMessage("local-owner", idNoDouble, input("验证普通工具失败不双计-2次"));
  await done(a, idNoDouble);
  assert.equal(a.service.readMessage("local-owner", twoWrapperFails.receipt.messageId).execution?.completionReason, "finished");

  let thirdWrapperCalled = false, fourthWrapperCalled = false;
  a.faux!.setResponses([
    fauxAssistantMessage([fauxToolCall("read_proposal", { proposalId: "prp-no-double-3" }, { id: "nd3-1" })]),
    fauxAssistantMessage([fauxToolCall("read_proposal", { proposalId: "prp-no-double-3" }, { id: "nd3-2" })]),
    () => {
      thirdWrapperCalled = true;
      return fauxAssistantMessage([fauxToolCall("read_proposal", { proposalId: "prp-no-double-3" }, { id: "nd3-3" })]);
    },
    () => {
      fourthWrapperCalled = true;
      return fauxAssistantMessage([fauxToolCall("read_proposal", { proposalId: "prp-no-double-3" }, { id: "nd3-4" })]);
    },
  ]);
  const threeWrapperFails = await a.service.sendMessage("local-owner", idNoDouble, input("验证普通工具失败恰好第3次中止"));
  await done(a, idNoDouble);
  assert.equal(thirdWrapperCalled, true, "前两次进入 wrapper 的普通工具错误不得因双计提前中止");
  assert.equal(fourthWrapperCalled, false, "恰好第 3 次同因失败后不得继续发起第 4 步");
  assert.equal(a.service.readMessage("local-owner", threeWrapperFails.receipt.messageId).state, "failed");
  const noDoubleSession = await a.host.openConversationSession(idNoDouble, "s1", undefined, [], await a.host.modelForBinding(a.service.bootstrap("local-owner").models[0]!.binding));
  try {
    const nd3Results = noDoubleSession.session.messages.filter(
      message => message.role === "toolResult" && message.toolCallId.startsWith("nd3-"),
    );
    assert.equal(nd3Results.length, 3, "进入 wrapper 的普通工具错误应在恰好第 3 次（而非第 2 次）中止");
  } finally { noDoubleSession.session.dispose(); }

  // 5) 真实进展（写入进展与纯读新状态）重置校验计数，同态纯读不清零，且按 request 隔离（跨请求不累计）
  const idReset = create(a, "pi validation progress and request isolation");
  a.faux!.setResponses([
    fauxAssistantMessage([
      fauxToolCall("list_production", { kind: "bad-progress-reset" }, { id: "pr-1" }),
      fauxToolCall("list_production", { kind: "bad-progress-reset" }, { id: "pr-2" }),
    ]),
    fauxAssistantMessage([fauxToolCall("start_work", { title: "写入重置校验计数作品" }, { id: "pr-write" })]),
    fauxAssistantMessage([
      fauxToolCall("list_production", { kind: "bad-progress-reset" }, { id: "pr-3" }),
      fauxToolCall("list_production", { kind: "bad-progress-reset" }, { id: "pr-4" }),
    ]),
    fauxAssistantMessage("真实写入进展已重置校验失败计数。"),
  ]);
  const writeReset = await a.service.sendMessage("local-owner", idReset, input("写入进展重置 Pi 校验计数"));
  await done(a, idReset);
  assert.equal(a.service.readMessage("local-owner", writeReset.receipt.messageId).execution?.completionReason, "finished");

  // 纯读观测到真实状态变化也重置校验计数
  const resetWorkId = a.database.prepare("SELECT id FROM works WHERE conversation_id=? LIMIT 1").pluck().get(idReset) as string;
  a.faux!.setResponses([
    fauxAssistantMessage([
      fauxToolCall("read_work", { workId: resetWorkId }, { id: "pr-obs-0" }),
      fauxToolCall("list_production", { kind: "bad-read-reset" }, { id: "pr-obs-1" }),
      fauxToolCall("list_production", { kind: "bad-read-reset" }, { id: "pr-obs-2" }),
    ]),
    () => {
      a.database.prepare("UPDATE works SET revision = revision + 1, title = '推进后重置校验作品' WHERE id = ?").run(resetWorkId);
      return fauxAssistantMessage([
        fauxToolCall("read_work", { workId: resetWorkId }, { id: "pr-obs-read" }),
      ]);
    },
    fauxAssistantMessage([
      fauxToolCall("list_production", { kind: "bad-read-reset" }, { id: "pr-obs-3" }),
      fauxToolCall("list_production", { kind: "bad-read-reset" }, { id: "pr-obs-4" }),
    ]),
    fauxAssistantMessage("纯读观测新状态后已重置校验计数。"),
  ]);
  const readReset = await a.service.sendMessage("local-owner", idReset, input("纯读新状态重置 Pi 校验计数"));
  await done(a, idReset);
  assert.equal(a.service.readMessage("local-owner", readReset.receipt.messageId).execution?.completionReason, "finished");

  // 同会话下一个新请求再次出现 2 次相同校验失败：跨 request 独立计数不串用
  a.faux!.setResponses([
    fauxAssistantMessage([
      fauxToolCall("list_production", { kind: "bad-read-reset" }, { id: "iso-1" }),
      fauxToolCall("list_production", { kind: "bad-read-reset" }, { id: "iso-2" }),
    ]),
    fauxAssistantMessage("新请求独立计数正常完成。"),
  ]);
  const nextReq = await a.service.sendMessage("local-owner", idReset, input("验证按 request 隔离校验计数"));
  await done(a, idReset);
  assert.equal(a.service.readMessage("local-owner", nextReq.receipt.messageId).execution?.completionReason, "finished");

  // 6) 同一请求内收到新用户输入（steer）重置 schema 校验失败计数
  const idSteer = create(a, "pi validation steer reset");
  const enteredStep2 = latch(), steerQueued = latch();
  let sawSteer = false;
  a.faux!.setResponses([
    fauxAssistantMessage([
      fauxToolCall("list_production", { kind: "bad-steer-reset" }, { id: "sr-v1" }),
      fauxToolCall("list_production", { kind: "bad-steer-reset" }, { id: "sr-v2" }),
    ]),
    async () => {
      enteredStep2.release();
      await steerQueued.ready;
      return fauxAssistantMessage("等待补充指引。");
    },
    ctx => {
      sawSteer = ctx.messages.some(message => message.role === "user" && JSON.stringify(message).includes("补充新要求重置校验"));
      return fauxAssistantMessage([
        fauxToolCall("list_production", { kind: "bad-steer-reset" }, { id: "sr-v3" }),
        fauxToolCall("list_production", { kind: "bad-steer-reset" }, { id: "sr-v4" }),
      ]);
    },
    fauxAssistantMessage("新用户输入后校验失败计数已重置并完成。"),
  ]);
  try {
    const steered = await a.service.sendMessage("local-owner", idSteer, input("初始校验失败两次后接收 steer"));
    await enteredStep2.ready;
    await a.service.sendMessage("local-owner", idSteer, input("补充新要求重置校验", { mode: "steer", steerRequestId: steered.receipt.requestId }));
    steerQueued.release();
    await done(a, idSteer);
    assert.equal(sawSteer, true, "steer 消息应在同一请求内被 Pi 消费");
    assert.equal(a.service.readMessage("local-owner", steered.receipt.messageId).execution?.completionReason, "finished");
  } finally {
    steerQueued.release();
  }
});

test("A-16 跨步瞬时恢复上限仅约束无进展期间：有真实进展超过旧累计门槛可完成且无重复写入，同态重复读与失败交织仍有界", async t => {
  // maxRetries=1 => 无进展跨步恢复兜底上限为 maxRetries + 3 = 4
  const a = await fixture(t, { transientRetry: { maxRetries: 1, delaysMs: [5] } });
  const transientErr = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "Service unavailable" });
  const readRetryCount = (requestId: string) => (
    JSON.parse(
      (a.database.prepare("SELECT server_json FROM turn_diagnostics WHERE request_id=?").get(requestId) as { server_json: string }).server_json,
    ) as { summary: { retryCount: number } }
  ).summary.retryCount;

  // 1) 正例：实质写入 + 首次不同素材纯读 + 纯读观测到状态变化，每次推进后均遇瞬时 503（累计 6 次恢复 > 旧门槛 4），无重复写入并顺利完成
  const idProgress = create(a, "stalled recovery reset on real progress");
  const listWorks = () => a.database.prepare("SELECT id, title FROM works WHERE conversation_id=? ORDER BY rowid ASC").all(idProgress) as Array<{ id: string; title: string }>;
  a.faux!.setResponses([
    fauxAssistantMessage([fauxToolCall("start_work", { title: "长链作品-1" }, { id: "lc-w1" })]),
    transientErr(),
    fauxAssistantMessage([fauxToolCall("start_work", { title: "长链作品-2" }, { id: "lc-w2" })]),
    transientErr(),
    fauxAssistantMessage([fauxToolCall("start_work", { title: "长链作品-3" }, { id: "lc-w3" })]),
    transientErr(),
    () => fauxAssistantMessage([fauxToolCall("read_work", { workId: listWorks()[0]!.id }, { id: "lc-r1" })]),
    transientErr(),
    () => fauxAssistantMessage([fauxToolCall("read_work", { workId: listWorks()[1]!.id }, { id: "lc-r2" })]),
    transientErr(),
    () => {
      const firstId = listWorks()[0]!.id;
      a.database.prepare("UPDATE works SET revision = revision + 1, title = '长链作品-1-更新' WHERE id = ?").run(firstId);
      return fauxAssistantMessage([fauxToolCall("read_work", { workId: firstId }, { id: "lc-r1-mut" })]);
    },
    transientErr(),
    fauxAssistantMessage("长链多步进展后全部恢复完成。"),
  ]);
  const progressed = await a.service.sendMessage("local-owner", idProgress, input("长链多步真实进展瞬时恢复"));
  await done(a, idProgress);
  const doneMsg = a.service.readMessage("local-owner", progressed.receipt.messageId);
  assert.equal(doneMsg.state, "completed");
  assert.equal(doneMsg.execution?.completionReason, "finished");
  assert.equal(readRetryCount(progressed.receipt.requestId), 6);
  // 校验回卷仅撤回尾随失败步，绝未重复执行已提交写入
  assert.deepEqual(listWorks().map(item => item.title), ["长链作品-1-更新", "长链作品-2", "长链作品-3"]);

  // 2) 反例：同态重复纯读穿插瞬时 503 不重置跨步预算，达 4 次无进展兜底即停止
  const idSameRead = create(a, "stalled recovery bounded on same-state read");
  a.faux!.setResponses([
    fauxAssistantMessage([fauxToolCall("list_production", { kind: "proposals" }, { id: "sr-0" })]),
    transientErr(),
    fauxAssistantMessage([fauxToolCall("list_production", { kind: "proposals" }, { id: "sr-1" })]),
    transientErr(),
    fauxAssistantMessage([fauxToolCall("list_production", { kind: "proposals" }, { id: "sr-2" })]),
    transientErr(),
    fauxAssistantMessage([fauxToolCall("list_production", { kind: "proposals" }, { id: "sr-3" })]),
    transientErr(),
    fauxAssistantMessage([fauxToolCall("list_production", { kind: "proposals" }, { id: "sr-4" })]),
    transientErr(),
    fauxAssistantMessage("不应在无进展超限后继续完成"),
  ]);
  const stalledSameRead = await a.service.sendMessage("local-owner", idSameRead, input("同态重复读交织瞬时失败"));
  await done(a, idSameRead);
  assert.equal(a.service.readMessage("local-owner", stalledSameRead.receipt.messageId).state, "failed");
  assert.equal(readRetryCount(stalledSameRead.receipt.requestId), 4);

  // 3) 反例：工具调用持续失败（异参不触发 3 次同因）穿插瞬时 503 不重置跨步预算，达 4 次无进展兜底即停止
  const idFailedTool = create(a, "stalled recovery bounded on tool failures");
  a.faux!.setResponses([
    fauxAssistantMessage([fauxToolCall("read_proposal", { proposalId: "prp-stalled-1" }, { id: "sf-1" })]),
    transientErr(),
    fauxAssistantMessage([fauxToolCall("read_proposal", { proposalId: "prp-stalled-2" }, { id: "sf-2" })]),
    transientErr(),
    fauxAssistantMessage([fauxToolCall("read_proposal", { proposalId: "prp-stalled-3" }, { id: "sf-3" })]),
    transientErr(),
    fauxAssistantMessage([fauxToolCall("read_proposal", { proposalId: "prp-stalled-4" }, { id: "sf-4" })]),
    transientErr(),
    fauxAssistantMessage([fauxToolCall("read_proposal", { proposalId: "prp-stalled-5" }, { id: "sf-5" })]),
    transientErr(),
    fauxAssistantMessage("不应在失败交织超限后继续完成"),
  ]);
  const stalledFail = await a.service.sendMessage("local-owner", idFailedTool, input("工具失败交织瞬时失败"));
  await done(a, idFailedTool);
  assert.equal(a.service.readMessage("local-owner", stalledFail.receipt.messageId).state, "failed");
  assert.equal(readRetryCount(stalledFail.receipt.requestId), 4);
});

test("A-16 provider failure remains failed without a completion reason", async t => {
  const a = await fixture(t), id = create(a, "provider failure");
  a.faux!.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "Service unavailable" })]);
  const { receipt } = await a.service.sendMessage("local-owner", id, input("模型失败"));
  await done(a, id);
  const failed = a.service.readMessage("local-owner", receipt.messageId);
  assert.equal(failed.state, "failed");
  assert.ok(failed.execution?.endedAt);
  assert.equal(failed.execution.completionReason, undefined);
});

test("A-25 busy/readonly SQLite has no successful receipt or event fallback", async t => {
  const Database = (await import("better-sqlite3")).default;
  const a = await fixture(t);
  const file = a.database.name;
  const blocker = new Database(file); t.after(() => blocker.close());
  a.database.pragma("busy_timeout=20"); blocker.exec("BEGIN IMMEDIATE");
  const payload = { commandId: "cmd-busy", title: "busy" };
  const headers = { origin, "content-type": "application/json", "x-video-factory-request": "studio" };
  let result = await a.app.inject({ method: "POST", url: "/api/agent/v1/conversations", headers, payload });
  assert.equal(result.statusCode, 503); assert.equal(result.json().code, "TEMPORARILY_UNAVAILABLE");
  blocker.exec("ROLLBACK");
  a.database.pragma("query_only=ON");
  result = await a.app.inject({ method: "POST", url: "/api/agent/v1/conversations", headers, payload });
  assert.equal(result.statusCode, 503);
  a.database.pragma("query_only=OFF");
  assert.equal((a.database.prepare("SELECT COUNT(*) AS n FROM command_receipts").get() as { n: number }).n, 0);
  assert.equal((a.database.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n, 0);
  result = await a.app.inject({ method: "POST", url: "/api/agent/v1/conversations", headers, payload });
  assert.equal(result.statusCode, 201);
});

test("A-06/30 stored feedback enters the next bound prompt, compact does not replace business revisions", async t => {
  // 压缩已启用 SDK 默认保留值；本用例注入小保留窗口让这个短会话可被压缩。
  const a = await fixture(t, { compaction: { reserveTokens: 1024, keepRecentTokens: 512 } }), id = create(a, "feedback context");
  a.faux!.setResponses([deliver("original"), fauxAssistantMessage("Earlier discussion of the creative goal. ".repeat(200))]);
  await a.service.sendMessage("local-owner", id, input("produce")); await done(a, id);
  const art = snap(a, id).artifacts.items[0]!;
  const target = { artifactId: art.id, revisionId: art.revisionId, workId: null };
  a.service.addFeedback("local-owner", id, { commandId: "cmd-feedback", target, text: "unique-feedback-no-voice" });
  let received = "";
  a.faux!.setResponses([ctx => { received = JSON.stringify(ctx.messages.at(-1)); return fauxAssistantMessage("discussed"); }]);
  await a.service.sendMessage("local-owner", id, input("请讨论刚才的意见", { target })); await done(a, id);
  assert.match(received, /unique-feedback-no-voice/);
  const original = a.service.readRevision("local-owner", art.id, art.revisionId);
  const handle = await a.host.openConversationSession(id, "s1", undefined, [], await a.host.modelForBinding(a.service.bootstrap("local-owner").models[0]!.binding));
  try {
    a.faux!.setResponses([fauxAssistantMessage("Summary of prior conversation; business artifact identifiers retained in database.")]);
    const compacted = await handle.session.compact("Preserve goals and artifact IDs.");
    assert.ok(compacted.summary.length > 0);
    assert.deepEqual(a.service.readRevision("local-owner", art.id, art.revisionId), original);
  } finally { handle.session.dispose(); }
});

test("A-09/22/37 proposals validate graph/full model binding; expiry can be prepared again; references stay in their conversation", async t => {
  let now = Date.now();
  const a = await fixture(t, { clock: () => new Date(now).toISOString() }), id = create(a, "proposal");
  a.faux!.setResponses([deliver("source"), fauxAssistantMessage("done")]);
  await a.service.sendMessage("local-owner", id, input("source")); await done(a, id);
  const head = snap(a, id).artifacts.items[0]!;
  const revision = a.service.readRevision("local-owner", head.id, head.revisionId);
  const { OFFLINE_QUOTE_CATALOG } = await import("../src/server/agent/offline.js");
  const voiceOperation: Extract<OperationRequest, { kind: "speech" }> = { operationId: "voice", outputSlot: "audio", inputs: [{ kind: "artifact_revision" as const, artifactId: head.id, revisionId: head.revisionId, digest: revision.digest }], maxCreateAttempts: 2, kind: "speech", model: OFFLINE_QUOTE_CATALOG["speech:faux-speech"].binding, parameters: { voiceId: "voice", format: "mp3" } };
  const spec: ProductionIntent = { workId: null, title: "voice", purpose: "production", scope: "独立配音提案", reviewInputs: [],
    inputSources: [{ kind: "artifact_revision" as const, artifactId: head.id, revisionId: head.revisionId, digest: revision.digest }],
    operations: [voiceOperation],
    finalOutput: { operationId: "voice", outputSlot: "audio" }, maxSpend: { currency: "CNY" as const, amountMinor: 500 } };
  const prepare = async (value = spec) => (await a.service.prepareProposal("local-owner", id, { commandId: `cmd-${crypto.randomUUID()}`, spec: value })).proposal;
  const initial = await prepare(); assert.equal(initial.spec.operations[0]!.maxCreateAttempts, 2);
  now += 31 * 60000; a.service.sweepProposals();
  assert.equal(a.service.readProposal("local-owner", initial.id).state, "expired");
  const renewed = await prepare(); assert.notEqual(initial.id, renewed.id); assert.equal(renewed.state, "ready");
  await assert.rejects(() => prepare({ ...spec, finalOutput: { operationId: "missing", outputSlot: "audio" } }));
  await assert.rejects(() => prepare({ ...spec, operations: [{ ...voiceOperation, kind: "speech", parameters: { voiceId: "voice", format: "mp3" }, model: { ...OFFLINE_QUOTE_CATALOG["speech:faux-speech"].binding, connectionId: "unrelated" } }] }));
  await assert.rejects(() => prepare({ ...spec, operations: [{ ...voiceOperation, inputs: [{ kind: "artifact_revision", artifactId: head.id, revisionId: head.revisionId, digest: "0".repeat(64) }] }] }));
  const other = create(a, "other");
  assert.throws(() => a.service.sendMessage("local-owner", other, input("discuss", { proposalRef: { proposalId: renewed.id, digest: renewed.digest } })), (error: any) => error.code === "NOT_FOUND");
  let received = "";
  a.faux!.setResponses([ctx => { received = JSON.stringify(ctx.messages.at(-1)); return fauxAssistantMessage("discussion only"); }]);
  await a.service.sendMessage("local-owner", id, input("只讨论这个提案，不开始", { proposalRef: { proposalId: renewed.id, digest: renewed.digest } })); await done(a, id);
  assert.match(received, new RegExp(renewed.id)); assert.match(received, /referencedProposals/);
});

test("A-23/38 Studio cookie and live SSE auth loss use the real entry guards", async t => {
  const { buildFrameApp } = await import("../src/server/agent/app.js");
  const { StudioAuthenticator, createPasswordHash } = await import("../src/server/auth.js");
  const { validatorFor } = await import("../src/server/agent/validate.js");
  const a = await fixture(t); let now = Date.now();
  for (const method of ["GET", "POST"] as const) {
    const remote = await a.app.inject({ method, url: method === "GET" ? "/api/agent/v1/bootstrap" : "/api/agent/v1/conversations",
      remoteAddress: "203.0.113.10", headers: { origin, "content-type": "application/json", "x-video-factory-request": "studio" },
      ...(method === "POST" ? { payload: { commandId: "cmd-remote", title: "must not create" } } : {}) });
    assert.equal(remote.statusCode, 403, "无认证本地模式拒绝非环回来源");
    assert.equal(validatorFor("Error")(remote.json()).ok, true);
  }
  const auth = { username: "cookie-owner", passwordHash: createPasswordHash("test-only", Buffer.from("frame-audit-test-salt")), sessionSecret: "frame-audit-test-session-secret-32-characters", secureCookie: false, sessionTtlSeconds: 1, now: () => now };
  const cookie = new StudioAuthenticator(auth).createSessionCookie();
  const app = buildFrameApp({ auth,
    agent: { service: a.service, resolveOwner: () => "must-not-bypass-cookie", uiOrigin: origin } });
  t.after(() => app.close());
  const headers = { cookie, origin, "content-type": "application/json", "x-video-factory-request": "studio" };
  for (const sentCookie of [undefined, "vf_session=forged"]) {
    const response = await app.inject({ method: "GET", url: "/api/agent/v1/bootstrap", headers: sentCookie ? { cookie: sentCookie } : {} });
    assert.equal(response.statusCode, 401); assert.equal(validatorFor("Error")(response.json()).ok, true);
  }
  const bootstrap = await app.inject({ method: "GET", url: "/api/agent/v1/bootstrap", headers });
  assert.equal(bootstrap.json().ownerId, "cookie-owner");
  assert.equal((await app.inject({ method: "GET", url: "/api/providers", headers })).statusCode, 404, "Pi 入口不注册旧业务 API");
  assert.equal((await app.inject({ method: "GET", url: "/api/health" })).json().runtime, "pi");
  const created = await app.inject({ method: "POST", url: "/api/agent/v1/conversations", headers, payload: { commandId: "cmd-cookie", title: "cookie" } });
  assert.equal(created.statusCode, 201);
  const id = created.json().id;
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  const cursor = a.service.snapshot("cookie-owner", id).eventCursor;
  const stream = await fetch(`http://127.0.0.1:${address.port}/api/agent/v1/conversations/${id}/events?cursor=${encodeURIComponent(cursor)}`, { headers: { cookie } });
  assert.equal(stream.status, 200); assert.match(stream.headers.get("content-type")!, /event-stream/);
  const reader = stream.body!.getReader(); await reader.read();
  now += 1100; a.service.hub().notifyCommitted(id);
  assert.equal((await reader.read()).done, true);
  const expired = await app.inject({ method: "GET", url: "/api/agent/v1/bootstrap", headers }); assert.equal(expired.statusCode, 401);
});

test("A-14 steer losing its streaming window returns 409 without a message, receipt or next-turn input", async t => {
  const a = await fixture(t, { fauxTokensPerSecond: 100 }), id = create(a, "steer race");
  const open = a.host.openConversationSession.bind(a.host);
  let session: Awaited<ReturnType<typeof open>>["session"] | undefined;
  t.mock.method(a.host, "openConversationSession", async (...args: Parameters<typeof open>) => {
    const handle = await open(...args); session = handle.session; return handle;
  });
  a.faux!.setResponses([fauxAssistantMessage("A long answer for the stream race. ".repeat(8))]);
  const { receipt } = await a.service.sendMessage("local-owner", id, input("initial"));
  await waitFor(() => Boolean(session?.isStreaming));
  const originalSteer = session!.steer.bind(session!);
  t.mock.method(session!, "steer", async (text: string) => { await session!.abort(); return originalSteer(text); });
  const steer = input("must-not-leak", { mode: "steer", steerRequestId: receipt.requestId });
  const sendSteer = () => a.app.inject({ method: "POST", url: `/api/agent/v1/conversations/${id}/messages`,
    headers: { origin, "x-video-factory-request": "studio" }, payload: steer });
  const rejected = await sendSteer();
  assert.equal(rejected.statusCode, 409);
  assert.equal(rejected.json().code, "REQUEST_NOT_RUNNING");
  await done(a, id);
  const messages = snap(a, id).messages.items;
  assert.equal(messages.some(message => message.text === "must-not-leak"), false);
  assert.equal(a.database.prepare("SELECT COUNT(*) FROM command_receipts WHERE command_id=?").pluck().get(steer.commandId), 0);
  const cursor = snap(a, id).eventCursor;
  assert.equal((await sendSteer()).statusCode, 409);
  assert.deepEqual(snap(a, id).messages.items, messages);
  assert.equal(snap(a, id).eventCursor, cursor);
  let nextContext = "";
  a.faux!.setResponses([ctx => { nextContext = JSON.stringify(ctx.messages); return fauxAssistantMessage("next"); }]);
  await a.service.sendMessage("local-owner", id, input("new topic")); await done(a, id);
  assert.doesNotMatch(nextContext, /must-not-leak/);
});

test("A-29 missing safe Pi checkpoint fails honestly without regenerating committed output", async t => {
  const a = await fixture(t), id = create(a, "checkpoint");
  a.database.prepare("UPDATE conversations SET pi_needs_recovery=1, pi_checkpoint_json=NULL WHERE id=?").run(id);
  let calls = 0;
  a.faux!.setResponses([() => { calls++; return deliver("must not happen"); }]);
  await a.service.sendMessage("local-owner", id, input("continue")); await done(a, id);
  assert.equal(calls, 0); assert.equal(snap(a, id).artifacts.items.length, 0);
  assert.ok(snap(a, id).messages.items.some(message => message.role === "user" && message.state === "failed"));
});

test("A-08 unconfigured production assembly never substitutes Faux or accepts a request", async t => {
  const { createAgentRuntime } = await import("../src/server/agent/assembly.js");
  const { defaultSkillsRoot } = await import("../src/server/agent/offline.js");
  const directory = await mkdtemp(path.join(tmpdir(), "frame-no-model-"));
  const runtime = await createAgentRuntime({ dataDir: directory, skillsRoot: defaultSkillsRoot, host: {}, models: [], defaultModelId: "unconfigured", catalog: () => ({}) });
  t.after(async () => { await runtime.close(); await rm(directory, { recursive: true, force: true }); });
  const id = runtime.service.createConversation("owner", { commandId: "cmd-no-model", title: "discussion" }).conversation.id;
  assert.equal(runtime.host.faux, null);
  assert.deepEqual(runtime.service.bootstrap("owner").models, []);
  assert.throws(() => runtime.service.sendMessage("owner", id, input("hi")), (error: any) => error.code === "CAPABILITY_UNAVAILABLE");
  assert.equal((runtime.database.prepare("SELECT COUNT(*) AS n FROM requests").get() as { n: number }).n, 0);
});

test("K4 退役供应商与旧审计的配置入口不能从现行入口复活", async t => {
  const a = await fixture(t);
  const headers = { origin, "content-type": "application/json", "x-video-factory-request": "studio" };
  // 旧工作台的供应商/模型/配音/本地能力/设置写入口已随旧服务链删除；现行入口对它们只能 404，
  // 不存在兜底恢复或旧目录默认。GET/写方法都核，防止只删了读路由。
  const legacyRoutes = ["/api/providers", "/api/models", "/api/voices", "/api/settings",
    "/api/local-capabilities", "/api/background-music", "/api/reference-videos"];
  for (const url of legacyRoutes) {
    for (const method of ["GET", "POST", "PATCH"] as const) {
      const response = await a.app.inject({ method, url, headers, ...(method === "GET" ? {} : { payload: {} }) });
      assert.equal(response.statusCode, 404, `${method} ${url} 不应存在`);
    }
  }
  // 正对照：现行统一配置面仍可读（文本连接与导入配置；Ark 视频设置由真实装配的专项测试覆盖，
  // 离线装配不含媒体工厂，这里不断言它）。
  for (const url of ["/api/agent/v1/settings/model-connections", "/api/agent/v1/settings/imported"]) {
    const response = await a.app.inject({ method: "GET", url, headers });
    assert.equal(response.statusCode, 200, `${url} 应保持可读`);
  }
});

test("导入配置读取视图不回传明文 Key：HTTP 响应恒为 null，启动建连不受影响", async t => {
  const a = await fixture(t, { importedSettings: [
    { id: "legacy-pixabay", kind: "material", name: "Pixabay", endpoint: "https://pixabay.com/api/", modelId: null,
      apiKey: "synthetic-imported-legacy-key", details: [] },
  ] });
  const response = await a.app.inject({ method: "GET", url: "/api/agent/v1/settings/imported", headers: { origin } });
  assert.equal(response.statusCode, 200);
  const entries = response.json() as { apiKey: string | null }[];
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.apiKey, null, "读取视图的 apiKey 恒为 null");
  assert.ok(!response.body.includes("synthetic-imported-legacy-key"), "响应体不得包含明文 Key");
});
