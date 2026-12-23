import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { AgentService, type AgentServiceOptions } from "../src/server/agent/agent-service.js";
import { buildFrameApp } from "../src/server/agent/app.js";
import { createAgentRuntime } from "../src/server/agent/assembly.js";
import { getRequestRow } from "../src/server/agent/conversation-store.js";
import { openAgentDatabase } from "../src/server/agent/db.js";
import { EventHub } from "../src/server/agent/event-log.js";
import { connectedTextModels, initializeProviderConnections } from "../src/server/agent/provider-connections.js";
import { defaultTextBindingOf, initializeTextModelSettings, textRegistrationOf } from "../src/server/agent/text-model-settings.js";
import { findNativeTextModel, openaiChatCatalog, resolveThinkingLevel } from "../src/server/agent/text-model.js";
import { listActiveTextRoutes, readRequestFailoverPlan, selectNextFailoverCandidate } from "../src/server/agent/text-failover.js";
import type { ConnectionModel, MessageInput, ModelBinding, ProviderConnection } from "../src/shared/agent/generated/contracts.js";
import { offlineServiceOptions } from "./helpers/agent-service-options.js";

const clock = () => "2026-12-15T01:00:00.000Z";
const owner = "local-owner";
const text = (id: string, modelId: string, name: string, isDefault = false): ConnectionModel => ({
  id, modelId, name, isDefault, enabled: true, kind: "text", features: [], contextWindowTokens: 128000, maxOutputTokens: 4096,
});
const sol = text("sol", "gpt-6.1-sol", "主力", true);
const luna = text("luna", "gpt-6-luna", "夜间助手");
const carbon = text("carbon", "gemini-4-carbon", "Gemini 4 Carbon");
const neon = text("neon", "gemini-4-neon", "Gemini 4 Neon");
const flash = "gemini-2.5-flash";
const openAI = (models: ConnectionModel[]): ProviderConnection => ({
  id: "provider-openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", protocol: "openai",
  enabled: true, credentialConfigured: true, apiKey: randomUUID(), models,
});
const google = (models: ConnectionModel[]): ProviderConnection => ({
  ...openAI(models), id: "provider-gemini", name: "Gemini", protocol: "openai-chat-completions",
  baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
});
const message = (body: string, commandId: string = randomUUID()): MessageInput => ({
  commandId, text: body, mode: "new", target: null, skillId: null, proposalRef: null, steerRequestId: null,
});

function fixture(t: TestContext, models = [sol, luna]) {
  const dir = mkdtempSync(path.join(tmpdir(), "chat-model-"));
  const db = openAgentDatabase(dir);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  initializeTextModelSettings(db, clock);
  initializeProviderConnections(db, [], clock);
  const kicks: string[] = [];
  const lookups: string[] = [];
  const directory = {
    ids: ["gpt-6-luna", "gpt-6-astra"], status: 200, hasMore: false, wait: Promise.resolve(), expectedKey: null as string | null,
  };
  const options: AgentServiceOptions = {
    ...offlineServiceOptions({ db, hub: new EventHub(), clock }),
    registry: { kick: (id: string) => { kicks.push(id); } } as AgentServiceOptions["registry"],
    providerConnections: true, textModels: () => connectedTextModels(db), defaultTextBinding: () => defaultTextBindingOf(db),
    chatDirectoryFetch: async (url, init) => {
      assert.equal(db.inTransaction, false);
      assert.equal(init?.redirect, "error");
      const headers = new Headers(init?.headers);
      assert.ok(headers.has(String(url).startsWith("https://api.anthropic.com/") ? "x-api-key" : "authorization"));
      if (directory.expectedKey) assert.ok(headers.get("authorization") === "Bearer " + directory.expectedKey);
      lookups.push(String(url));
      await directory.wait;
      return Response.json({ data: directory.ids.map(id => ({ id })), has_more: directory.hasMore }, { status: directory.status });
    },
  };
  const service = new AgentService(options);
  const save = (connection: ProviderConnection) => service.saveProviderConnection(owner, {
    commandId: randomUUID(), expectedRevision: service.readProviderConnections().revision, connection,
  });
  save(openAI(models));
  save(google([carbon]));
  const create = (user = owner) => service.createConversation(user, { commandId: randomUUID(), title: "测试会话" }).conversation.id;
  const id = create();
  const send = async (body: string, conversationId = id, commandId?: string) => {
    const { receipt } = await service.sendMessage(owner, conversationId, message(body, commandId));
    return getRequestRow(db, owner, receipt.requestId)!;
  };
  const count = () => db.prepare("SELECT count(*) FROM requests").pluck().get();
  return { service, db, id, send, create, save, count, kicks, lookups, directory, options };
}

test("当条按 ID、展示名、唯一简写选型，持续选择仅限当前对话，旧队列和默认不变", async t => {
  const f = fixture(t);
  const other = f.create();
  const first = await f.send("先写标题");
  assert.equal(first.model_id, sol.modelId);
  assert.equal((await f.send("用 Gemini 4 Carbon 帮我写视频脚本")).model_id, carbon.modelId);
  assert.equal((await f.send("这次用 Luna 写分镜")).model_id, luna.modelId);
  assert.equal((await f.send("请用夜间助手帮我润色")).model_id, luna.modelId);
  assert.equal((await f.send("继续")).model_id, sol.modelId);
  assert.equal((await f.send("后面用 gpt-6-luna，先写开场")).model_id, luna.modelId);
  assert.equal((await f.send("本次使用 Carbon 写旁白")).model_id, carbon.modelId);
  assert.equal((await f.send("继续写")).model_id, luna.modelId);
  assert.equal((await f.send("继续写", other)).model_id, sol.modelId);
  assert.equal((await f.send("恢复默认，重写结尾")).model_id, sol.modelId);
  assert.equal((await f.send("继续")).model_id, sol.modelId);
  assert.deepEqual(getRequestRow(f.db, owner, first.id), first);
  assert.equal(defaultTextBindingOf(f.db)?.modelId, sol.modelId);
  assert.equal(f.lookups.length, 0);
  assert.throws(() => f.service.sendMessage("other", f.id, message("切换到 Luna")), { code: "NOT_FOUND" });
});

test("S26 RC2 型号随 ID 改名后，显式点名新旧 ID 不混用", async t => {
  const entry = { ...luna, name: luna.modelId, isDefault: true };
  const f = fixture(t, [entry]);
  assert.equal((await f.send("这次用 gpt-6-luna 写个故事")).model_id, luna.modelId);
  f.save(openAI([{ ...entry, modelId: sol.modelId, name: sol.modelId }]));
  f.directory.ids = [];
  await assert.rejects(f.send("这次用 gpt-6-luna 写个故事"), /未列出该文本型号/);
  assert.equal(f.count(), 1);
  assert.equal((await f.send("这次用 gpt-6.1-sol 写个故事")).model_id, sol.modelId);
  f.directory.ids = [luna.modelId];
  assert.equal((await f.send("这次用 gpt-6-luna 写个故事")).model_id, luna.modelId);
});

test("S26 RC3 目录补填后只登记新部署 ID，旧 ID 无法点名新部署", async t => {
  const f = fixture(t);
  f.save({
    ...openAI([text("added-deployment", "deploy-beta", "deploy-beta")]),
    id: "provider-deployments", protocol: "openai-chat-completions", baseUrl: "https://deployments.example.test/v1",
  });
  assert.equal((await f.send("这次用 deploy-alpha 写个故事")).model_id, sol.modelId);
  assert.equal((await f.send("这次用 deploy-beta 写个故事")).model_id, "deploy-beta");
  await assert.rejects(f.send("这次用模型 deploy-alpha 写个故事"), /未找到匹配的可用文本模型/);
  assert.equal(f.lookups.length, 0);
});

test("S26 RC5 旧空连接继承规范地址的默认型号可授权切换，异址及异协议的投影仍被拒绝", async t => {
  const f = fixture(t);
  const official = "https://ark.cn-beijing.volces.com/api/v3";
  const legacyAddress = official + "//";
  const connection: ProviderConnection = {
    ...openAI([]), id: "legacy-empty-ark", name: "旧空方舟连接", protocol: "ark", baseUrl: official,
  };
  f.save(connection);
  const setAddress = f.db.prepare("UPDATE provider_connections SET configuration_json=json_set(configuration_json,'$.baseUrl',?) WHERE id=?");
  setAddress.run(legacyAddress, connection.id);
  const model = text("first-ark", "doubao-seed-2-1-pro-260915", "方舟文本", true);
  f.save({ ...connection, baseUrl: legacyAddress, models: [model] });

  const stored = f.service.readProviderConnections().connections.find(item => item.id === connection.id)!;
  const binding = defaultTextBindingOf(f.db)!;
  assert.equal(stored.baseUrl, legacyAddress);
  assert.equal(stored.models[0]!.baseUrl, null, "型号继续继承连接地址");
  assert.equal(textRegistrationOf(f.db, binding)?.baseUrl, official);
  const request = await f.send("写个故事");
  const plan = readRequestFailoverPlan(f.db, request.id)!;
  assert.equal(plan.failoverEligible, true, plan.ineligibleReason ?? undefined);
  const defaultRoute = plan.authorizedRoutes.find(route => route.entryId === model.id)!;
  assert.deepEqual(defaultRoute.binding, binding);
  const fallback = selectNextFailoverCandidate(f.db, {
    ownerId: owner, conversationId: f.id, now: clock(), authorizedRoutes: plan.authorizedRoutes,
    attemptedDomains: new Set([defaultRoute.domainIdentity]),
  });
  assert.ok(fallback);
  assert.notEqual(fallback.domainIdentity, defaultRoute.domainIdentity);

  for (const differentAddress of [official + "/other//", "https://ark-gateway.example.test/api/v3//"]) {
    setAddress.run(differentAddress, connection.id);
    assert.ok(!listActiveTextRoutes(f.db).some(route => route.entryId === model.id));
  }
  setAddress.run(legacyAddress, connection.id);
  f.db.prepare("UPDATE provider_connections SET configuration_json=json_set(configuration_json,'$.protocol','anthropic-messages') WHERE id=?")
    .run(connection.id);
  assert.ok(!listActiveTextRoutes(f.db).some(route => route.entryId === model.id));
  assert.deepEqual(defaultTextBindingOf(f.db), binding);

  f.save({ ...connection, baseUrl: legacyAddress, models: [{ ...model, maxOutputTokens: 8192 }] });
  assert.notEqual(defaultTextBindingOf(f.db)?.configurationRevisionId, binding.configurationRevisionId);
  assert.equal(textRegistrationOf(f.db, binding)?.baseUrl, official);
  assert.equal(selectNextFailoverCandidate(f.db, {
    ownerId: owner, conversationId: f.id, now: clock(), authorizedRoutes: [defaultRoute],
    attemptedDomains: new Set(),
  }), null, "当前地址相同也不能复用已换版本的候选快照");
  assert.equal(f.lookups.length, 0);
});

test("可省略型号中间的版本号，同名不同版本提示候选，不忽略显式版本", async t => {
  const astra = text("astra", "gpt-6-astra", "GPT 6 Astra", true);
  const f = fixture(t, [astra]);
  f.save(google([carbon, neon]));
  assert.equal((await f.send("后面用 Gemini Carbon")).state, "completed");
  assert.equal((await f.send("继续")).model_id, carbon.modelId);
  assert.equal((await f.send("这次用 Gemini Neon 写分镜")).model_id, neon.modelId);
  f.save(google([carbon, neon, text("other", "gemini-4.1-carbon", "Gemini 4.1 Carbon")]));
  await assert.rejects(f.send("后面用 Gemini Carbon"), /多个.*gemini-4-carbon.*gemini-4\.1-carbon/);
  await assert.rejects(f.send("用 Gemini 5 Carbon 写标题"), { code: "CAPABILITY_UNAVAILABLE" });
  assert.equal((await f.send("接着写")).model_id, carbon.modelId);
  assert.equal(defaultTextBindingOf(f.db)?.modelId, astra.modelId);
  assert.equal(f.lookups.length, 0);
});

test("纯切换和恢复在本地完成，重放不再次切换，命令冲突和旧页面不写入", async t => {
  const f = fixture(t);
  const input = message("切换到 Gemini 4 Carbon");
  const original = await f.service.sendMessage(owner, f.id, input);
  assert.equal(original.receipt.state, "completed");
  assert.equal(f.kicks.length, 0);
  const results = f.db.prepare("SELECT role,state,text FROM messages WHERE request_id=? ORDER BY created_seq").all(original.receipt.requestId) as
    { role: string; state: string; text: string }[];
  assert.deepEqual(results.map(row => [row.role, row.state]), [["user", "completed"], ["assistant", "completed"]]);
  assert.match(results[1]!.text, /gemini-4-carbon/);
  assert.equal((await f.send("下一步")).model_id, carbon.modelId);
  const reset = await f.send("恢复默认");
  assert.equal(reset.state, "completed");
  assert.equal(f.kicks.length, 1);
  const replay = await f.service.sendMessage(owner, f.id, input, true);
  assert.deepEqual(replay.receipt, { ...original.receipt, replayed: true });
  assert.throws(() => f.service.sendMessage(owner, f.id, { ...input, text: "后面用 Luna" }), { code: "IDEMPOTENCY_CONFLICT" });
  assert.throws(() => f.service.sendMessage(owner, f.id, message("后面用 Luna"), true), { code: "STALE_REVISION" });
  assert.equal(f.count(), 3);
  assert.equal((await f.send("接着来")).model_id, sol.modelId);
});

test("停用、同名、指定不存在的版本都如实拒绝；换连接版本只影响未来消息", async t => {
  const f = fixture(t);
  const old = await f.send("后面用 Luna，写摘要");
  f.save(openAI([sol, luna]));
  const updated = await f.send("下一步");
  assert.notEqual(old.model_binding_json, updated.model_binding_json);
  assert.equal(updated.model_id, luna.modelId);
  assert.ok(textRegistrationOf(f.db, JSON.parse(old.model_binding_json!)));
  f.save(openAI([sol, { ...luna, enabled: false }]));
  await assert.rejects(f.send("继续"), /停用/);
  await assert.rejects(f.send("这次用 gpt-6-luna 帮我写"), /停用/);
  await assert.rejects(f.send("后面用夜间助手"), /停用/);
  await assert.rejects(f.send("用 GPT-6.1-Sol-Plus 帮我写"), /gpt-6.1-sol/);
  await assert.rejects(f.send("切换到不存在的模型"), /文本模型/);
  assert.equal(f.lookups.length, 0);
  assert.equal(f.count(), 2);
  await f.send("恢复默认");
  f.save(openAI([sol, luna, text("luna-old", "gpt-5.6-luna", "旧版 Luna")]));
  await assert.rejects(f.send("后面用 Luna"), /多个.*gpt-.*luna.*gpt-.*luna/);
  assert.equal((await f.send("继续")).model_id, sol.modelId);
});

test("询问、否定、引文、创作素材和媒体点名交给原聊天处理，持续偏好不变", async t => {
  const f = fixture(t);
  const other = f.create();
  await f.send("后面用 Gemini 4 Carbon");
  await f.send("后面用 Gemini 4 Carbon", other);
  const cases = [
    "能用 Luna 帮我写吗？", "用 Luna 和 Sol 有什么区别？", "用 Luna 可以吗", "这次不用 Luna", "不要切换到 Luna",
    "“后面用 Luna”", "请翻译这句：切换到 Luna", "写一段对话：\n后面用 Luna", "用 Luna 作为故事主角",
    "用中文写文案", "用第一人称讲故事", "用 gpt-image-2 生图", "用 Veo 生成视频", "用 Luna 帮我做一个视频",
    "这次用 Luna 配音", "用 Luna 生成一张图", "用 Luna 生成语音", "请用 Flow 制作短片", "用 Luna 生成背景音乐",
    "用 Luna 当主角写个故事", "用 Luna 做标题写一段话", "用视频模型 Veo 做片头", "用 Luna 生成一张猫的图",
    "用 Luna 给这段视频配音", "用 Luna 配一段旁白", "用 Luna 或 Sol 都可以", "切换到 Luna？",
  ];
  for (const [i, body] of cases.entries()) {
    const row = await f.send(body, i % 2 ? f.id : other);
    assert.equal(row.model_id, carbon.modelId, body);
    assert.equal(row.text, body);
  }
  assert.equal((await f.send("继续")).model_id, carbon.modelId);
  assert.equal((await f.send("继续", other)).model_id, carbon.modelId);
  assert.equal(f.lookups.length, 0);
});

test("带任务的选型询问或否定不切换，明确委托回答的问题仍按点名执行", async t => {
  const f = fixture(t);
  await f.send("后面用 Gemini 4 Carbon");
  for (const body of [
    "后面用 Luna 写标题会不会更好？", "后面用 Luna 写脚本？先别换",
    "后面用 Luna 给我写标题？", "后面用 Luna 帮我写脚本会不会更好",
    "后面用 Luna 给我写标题，先别换", "后面用 Luna 帮我写脚本，暂时不要切换模型",
    "后面用 Luna 写《春天》的标题可以吗？", "后面用 Luna 帮我写 16:9 的脚本会不会更好？",
  ]) {
    assert.equal((await f.send(body)).model_id, carbon.modelId, body);
  }
  assert.equal((await f.send("继续")).model_id, carbon.modelId);
  for (const body of [
    "用 Luna 帮我回答：北京有哪些景点？", "用 Luna 回答：北京有海吗？", "用 Luna 帮我回答北京有哪些景点？",
    "用 Luna 写一句“你好吗？”", "用 Luna 写标题，不要换行",
  ]) {
    assert.equal((await f.send(body)).model_id, luna.modelId, body);
  }
  assert.equal((await f.send("继续")).model_id, carbon.modelId);
});

test("跨行的选型否定或反问保留当条和后续模型，引文和委托正文仍按点名执行", async t => {
  const f = fixture(t);
  await f.send("后面用 Gemini 4 Carbon");
  for (const body of [
    "后面用 Luna 写脚本\n先别换",
    "后面用 Luna 写脚本\n先别换…",
    "后面用 Luna 写 16:9 的脚本。\r\n暂时不要切换模型！",
    "后面用 Luna 写脚本\n会不会更好？",
  ]) {
    const current = await f.send(body);
    const next = await f.send("继续");
    assert.deepEqual([current.model_id, next.model_id], [carbon.modelId, carbon.modelId], body);
    assert.equal(current.text, body);
  }
  for (const body of [
    "用 Luna 写脚本\n“先别换，会不会更好？”",
    "用 Luna 写脚本：\n先别换，等我回来！",
    "用 Luna 帮我回答\n北京有海吗？",
    "用 Luna 写标题\n不要换行。",
  ]) {
    assert.equal((await f.send(body)).model_id, luna.modelId, body);
  }
  assert.equal((await f.send("继续")).model_id, carbon.modelId);
  assert.equal((await f.send("后面用 Luna 写脚本\n‘先别换’")).model_id, luna.modelId);
  assert.equal((await f.send("继续")).model_id, luna.modelId);
});

test("普通英文素材、格式、创作工具或媒体技能不触发选型，询问和否定不改偏好", async t => {
  const f = fixture(t, [sol]);
  const cases = [
    "用 H3 制作", "用 BGM 衬托画面", "用 MP4 输出", "用 Colab 生成一段 5 秒镜头",
    "用 LUT 调色", "请用 Final Cut Pro 剪辑", "用 MOV 导出", "用 A1 做转场", "用 16:9 构图",
    "用 Luna 生成一段 5 秒镜头", "后面用 Gemini Carbon 可以吗？", "不用 Gemini Carbon",
    "用 gemini-2.5-flash 合适吗？", "后面用 GPT-6-Luna 吗？", "不要用 GPT-6-Luna",
    "后面用 Gemini Carbon 写标题可以吗？", "换成 MP4 输出", "改用 LUT 调色",
  ];
  for (const body of cases) {
    const row = await f.send(body);
    assert.equal(row.model_id, sol.modelId, body);
    assert.equal(row.text, body);
  }
  assert.equal((await f.send("继续")).model_id, sol.modelId);
  assert.equal(f.lookups.length, 0);
});

test("创作短指令按原文入队并保留会话偏好，明确点名或已知系列的未知型号仍拒绝", async t => {
  const f = fixture(t);
  await f.send("切换到 Luna");
  for (const body of [
    "换成 16:9", "改为 9:16", "改为 MP4", "换成 H3", "换成 Colab", "换成 4K",
    "切换到 1080p", "换成 BGM", "改为 24fps", "换成 Edge", "换成 MOV",
  ]) {
    const row = await f.send(body);
    assert.equal(row.state, "queued", body);
    assert.equal(row.text, body);
    assert.equal(row.model_id, luna.modelId, body);
  }
  await assert.rejects(f.send("换成某某模型"), { code: "CAPABILITY_UNAVAILABLE" });
  await assert.rejects(f.send("改为 Gemini 99 Carbon"), { code: "CAPABILITY_UNAVAILABLE" });
  await assert.rejects(f.send("换成 gpt-unverified"), { code: "CAPABILITY_UNAVAILABLE" });
  assert.equal((await f.send("继续")).model_id, luna.modelId);
  assert.equal(f.lookups.length, 0);
});

test("未登记型号沿官方账号目录取得精确能力与可执行版本，未新增全局条目，重放不再查询", async t => {
  const f = fixture(t, [sol]);
  const before = f.service.readProviderConnections();
  const input = message("后面用 Luna 写故事");
  const { receipt } = await f.service.sendMessage(owner, f.id, input);
  const row = getRequestRow(f.db, owner, receipt.requestId)!;
  assert.equal(row.model_id, luna.modelId);
  const binding = JSON.parse(row.model_binding_json!) as ModelBinding;
  const registration = textRegistrationOf(f.db, binding)!;
  const known = openaiChatCatalog().get(luna.modelId)!;
  assert.equal(registration.protocol, "openai-responses");
  assert.equal(registration.baseUrl, "https://api.openai.com/v1");
  assert.equal(registration.modelId, luna.modelId);
  assert.equal(registration.contextWindowTokens, known.contextWindow);
  assert.equal(registration.maxOutputTokens, known.maxTokens);
  assert.equal(registration.thinkingLevel, resolveThinkingLevel(known, "default"));
  assert.ok(registration.apiKey && !JSON.stringify({ binding, receipt }).includes(registration.apiKey));
  assert.deepEqual(f.service.readProviderConnections(), before);
  assert.deepEqual(connectedTextModels(f.db).map(m => m.binding.modelId).sort(), [carbon.modelId, sol.modelId]);
  await f.send("恢复默认");
  assert.equal((await f.service.sendMessage(owner, f.id, input)).receipt.replayed, true);
  assert.equal((await f.send("继续")).model_id, sol.modelId);
  assert.deepEqual(f.lookups, ["https://api.openai.com/v1/models"]);
  const again = await f.send("这次用 GPT-6-Luna 写分镜");
  assert.equal(again.model_binding_json, row.model_binding_json);
  f.save(openAI([sol]));
  const rotated = await f.send("后面用 GPT-6-Luna 写分镜");
  assert.notEqual(rotated.model_binding_json, row.model_binding_json);
  f.directory.ids = [];
  assert.equal((await f.send("继续")).model_binding_json, rotated.model_binding_json);
  f.save(openAI([sol]));
  await assert.rejects(f.send("继续"), /账号目录/);
  assert.ok(textRegistrationOf(f.db, binding));
});

test("未登记的官方 Gemini 按当条选择，沿原兼容协议冻结精确能力，不改默认或其他会话", async t => {
  const f = fixture(t);
  f.directory.ids = [flash];
  const before = f.service.readProviderConnections();
  const row = await f.send("用 gemini-2.5-flash 写标题");
  assert.equal(row.model_id, flash);
  const registration = textRegistrationOf(f.db, JSON.parse(row.model_binding_json!))!;
  assert.equal(registration.protocol, "openai-completions");
  assert.equal(registration.baseUrl, google([]).baseUrl);
  const native = findNativeTextModel(registration.protocol, registration.modelId, registration.baseUrl)!;
  assert.equal(native.api, "google-generative-ai");
  assert.equal(registration.contextWindowTokens, native.contextWindow);
  assert.equal(registration.maxOutputTokens, native.maxTokens);
  assert.equal(registration.thinkingLevel, resolveThinkingLevel(native, "default"));
  assert.equal((await f.send("继续")).model_id, sol.modelId);
  await f.send("后面用 Gemini 2.5 Flash");
  assert.equal((await f.send("继续")).model_binding_json, row.model_binding_json);
  assert.equal((await f.send("继续", f.create())).model_id, sol.modelId);
  assert.deepEqual(f.service.readProviderConnections(), before);
  assert.deepEqual(f.lookups, Array(2).fill(google([]).baseUrl + "/models"));
});

test("未登记型号须有唯一已启用官方入口和精确能力，禁探网关、停用项与未知型号", async t => {
  const f = fixture(t);
  const select = () => f.send("切换到 " + flash);
  f.directory.ids = [flash];
  f.save({ ...google([]), baseUrl: "https://gateway.invalid/v1" });
  await assert.rejects(select(), /官方连接/);
  f.save({ ...google([]), baseUrl: "https://generativelanguage.googleapis.com:8443/v1beta/openai" });
  await assert.rejects(select(), /官方连接/);
  f.save({ ...google([]), enabled: false });
  await assert.rejects(select(), /官方连接/);
  f.save(google([{ ...text("flash", flash, "Flash"), enabled: false }]));
  await assert.rejects(select(), /停用/);
  f.save(google([]));
  await assert.rejects(f.send("切换到 gemini-99-unverified"), { code: "CAPABILITY_UNAVAILABLE" });
  f.save({ ...google([]), id: "google-other" });
  await assert.rejects(select(), /多个/);
  assert.deepEqual(f.lookups, []);
  f.save({ ...google([]), id: "google-other", enabled: false });
  f.directory.ids = [carbon.modelId];
  await assert.rejects(select(), /账号目录/);
  f.db.prepare("INSERT INTO studio_users(id,username,role,password_hash) VALUES(?,?,'creator','fixture')").run(owner, owner);
  await assert.rejects(select(), { code: "FORBIDDEN" });
  assert.deepEqual(f.lookups, [google([]).baseUrl + "/models"]);
  assert.equal(f.count(), 0);
});

test("其他已适配的官方连接只查询命中的目录，遵循各自协议", async t => {
  const f = fixture(t);
  const id = "claude-opus-4-6";
  f.save({ ...openAI([]), id: "anthropic", name: "Anthropic", protocol: "anthropic-messages", baseUrl: "https://api.anthropic.com" });
  f.save({ ...openAI([]), id: "deepseek", name: "DeepSeek", protocol: "openai-chat-completions", baseUrl: "https://api.deepseek.com" });
  f.directory.ids = [id, "deepseek-v4-pro"];
  const claude = await f.send("用 claude-opus-4-6 写总结");
  assert.equal(claude.model_id, id);
  assert.equal(textRegistrationOf(f.db, JSON.parse(claude.model_binding_json!))!.protocol, "anthropic-messages");
  assert.equal((await f.send("用 deepseek-v4-pro 写开场")).model_id, "deepseek-v4-pro");
  assert.deepEqual(f.lookups, ["https://api.anthropic.com/v1/models", "https://api.deepseek.com/models"]);
});

test("账号权限未核实、简写不唯一、网关、停用及成员权限均不得绕过或回退", async t => {
  const f = fixture(t, [sol]);
  f.directory.hasMore = true;
  await assert.rejects(f.send("这次用 Luna 写旁白"), /未能核实/);
  f.directory.hasMore = false;
  f.directory.ids.push("gpt-5.6-luna");
  await assert.rejects(f.send("用 Luna 帮我写"), /多个/);
  f.directory.ids = [];
  await assert.rejects(f.send("切换到 gpt-6-astra"), /账号目录/);
  f.directory.status = 403;
  await assert.rejects(f.send("切换到 gpt-6-astra"), /未能核实.*403/);
  const checked = f.lookups.length;
  for (const change of [{ enabled: false }, { baseUrl: "https://gateway.invalid/v1" }, { baseUrl: "https://api.openai.com/v1/other" }]) {
    f.save({ ...openAI([]), ...change });
    await assert.rejects(f.send("切换到 gpt-6-astra"), /官方连接/);
  }
  f.save(openAI([sol]));
  f.db.prepare("INSERT INTO studio_users(id,username,role,password_hash) VALUES(?,?,'creator','fixture')").run(owner, owner);
  await assert.rejects(f.send("切换到 gpt-6-astra"), { code: "FORBIDDEN" });
  assert.equal(f.lookups.length, checked);
  assert.equal(f.count(), 0);
  assert.equal((await f.send("这次用 Carbon 写文案")).model_id, carbon.modelId);
});

test("没有默认或只登记了不同后缀的型号时，精确 ID 不得被替换；本地选择跨服务重建保留", async t => {
  const f = fixture(t, [text("mini", "gpt-5.4-mini", "Mini")]);
  f.directory.ids = ["gpt-5.4"];
  assert.equal(defaultTextBindingOf(f.db), null);
  assert.equal((await f.send("切换到 GPT-5.4")).state, "completed");
  const restarted = new AgentService(f.options);
  const next = await restarted.sendMessage(owner, f.id, message("写第一版"));
  assert.equal(getRequestRow(f.db, owner, next.receipt.requestId)?.model_id, "gpt-5.4");
  assert.equal((await f.send("本次用 Mini 写第二版")).model_id, "gpt-5.4-mini");
  assert.equal((await f.send("恢复默认")).state, "completed");
  await assert.rejects(f.send("继续"), /尚未配置/);
});

test("按需选择连用五轮仅查一次，文本修订或换 Key 后复核并刷新，会话不保存凭据", async t => {
  const f = fixture(t, [sol]);
  const switched = await f.send("换成 GPT-6-Luna");
  const reply = f.db.prepare("SELECT text FROM messages WHERE request_id=? AND role='assistant'").pluck().get(switched.id);
  assert.match(String(reply), /账号目录.*未核验额度/);
  const versions = () => f.db.prepare("SELECT count(*) FROM text_model_versions").pluck().get();
  const before = versions();
  const first = await f.send("继续");
  assert.equal(first.model_id, luna.modelId);
  for (let n = 1; n < 5; n++) assert.equal((await f.send("继续")).model_binding_json, first.model_binding_json);
  assert.equal(f.lookups.length, 1);
  assert.equal(versions(), before);
  const initial = textRegistrationOf(f.db, JSON.parse(first.model_binding_json!))!;
  const choice = () => f.db.prepare("SELECT text_model_choice_json FROM conversations WHERE id=?").pluck().get(f.id) as string;
  assert.ok(!choice().includes(initial.apiKey));
  f.db.prepare("UPDATE text_model_settings SET revision=revision+1 WHERE id=1").run();
  assert.equal((await f.send("继续")).model_binding_json, first.model_binding_json);
  assert.equal((await f.send("继续")).model_binding_json, first.model_binding_json);
  assert.equal(f.lookups.length, 2);
  const rotated = openAI([sol]);
  f.save(rotated);
  f.directory.expectedKey = rotated.apiKey;
  const next = await f.send("继续");
  assert.notEqual(next.model_binding_json, first.model_binding_json);
  assert.ok(textRegistrationOf(f.db, JSON.parse(next.model_binding_json!))!.apiKey === rotated.apiKey);
  assert.ok(!choice().includes(rotated.apiKey!));
  assert.equal((await f.send("继续")).model_binding_json, next.model_binding_json);
  assert.equal(f.lookups.length, 3);
  f.save({ ...rotated, enabled: false });
  await assert.rejects(f.send("继续"), /官方连接/);
  f.save(rotated);
  f.directory.ids = [];
  await assert.rejects(f.send("继续"), /账号目录/);
  assert.equal(f.lookups.length, 4);
  assert.ok(textRegistrationOf(f.db, JSON.parse(first.model_binding_json!))!.apiKey === initial.apiKey);
});

test("复用前复核管理员权限和连接身份，删除后不借同地址另一账号执行", async t => {
  const f = fixture(t);
  f.directory.ids = [flash];
  await f.send("后面用 " + flash);
  f.db.prepare("INSERT INTO studio_users(id,username,role,password_hash) VALUES(?,?,'creator','fixture')").run(owner, owner);
  await assert.rejects(f.send("继续"), { code: "FORBIDDEN" });
  assert.equal(f.lookups.length, 1);
  f.db.prepare("UPDATE studio_users SET role='admin' WHERE id=?").run(owner);
  assert.equal((await f.send("继续")).model_id, flash);
  assert.equal((await f.send("继续")).model_id, flash);
  assert.equal(f.lookups.length, 2);
  f.db.prepare("UPDATE studio_users SET disabled_at=? WHERE id=?").run(clock(), owner);
  await assert.rejects(f.send("继续"), { code: "FORBIDDEN" });
  f.db.prepare("UPDATE studio_users SET disabled_at=NULL,session_version=session_version+1 WHERE id=?").run(owner);
  assert.equal((await f.send("继续")).model_id, flash);
  assert.equal(f.lookups.length, 3);
  f.db.prepare("DELETE FROM provider_connections WHERE id=?").run(google([]).id);
  await assert.rejects(f.send("继续"), /官方连接/);
  f.save({ ...google([]), id: "google-other" });
  await assert.rejects(f.send("继续"), /官方连接/);
  assert.equal(f.lookups.length, 3);
});

test("未登记型号转为停用条目后不沿用会话版本，恢复默认仍可继续", async t => {
  const f = fixture(t, [sol]);
  await f.send("后面用 GPT-6-Luna");
  f.save({ ...openAI([sol, { ...luna, enabled: false }]), apiKey: null });
  await assert.rejects(f.send("继续"), /停用/);
  await f.send("恢复默认");
  assert.equal((await f.send("继续")).model_id, sol.modelId);
  assert.equal(f.lookups.length, 1);
});

test("目录在途换 Key 拒绝过期结果；并发同命令只有一条消息、一次入队", async t => {
  const f = fixture(t, [sol]);
  let release!: () => void;
  f.directory.wait = new Promise<void>(resolve => { release = resolve; });
  const pending = f.send("后面用 gpt-6-astra 写摘要");
  f.save(openAI([sol]));
  release();
  await assert.rejects(pending, { code: "STALE_REVISION" });
  assert.equal(f.count(), 0);
  assert.equal((await f.send("继续")).model_id, sol.modelId);
  const input = message("后面用 gpt-6-astra 写摘要");
  const both = await Promise.all([f.service.sendMessage(owner, f.id, input), f.service.sendMessage(owner, f.id, input)]);
  assert.equal(both[0].receipt.requestId, both[1].receipt.requestId);
  assert.equal(both.filter(item => item.receipt.replayed).length, 1);
  assert.equal(f.kicks.length, 2);
  assert.equal(f.count(), 2);
});

test("排队失败回滚持续选择和按需版本，重试使用同一原命令", async t => {
  const f = fixture(t, [sol]);
  for (let i = 0; i < 20; i++) await f.send("继续");
  const versions = () => f.db.prepare("SELECT count(*) FROM text_model_versions").pluck().get();
  const before = versions();
  const input = message("后面用 gpt-6-astra 写摘要");
  await assert.rejects(async () => f.service.sendMessage(owner, f.id, input), { code: "QUEUE_FULL" });
  assert.equal(f.lookups.length, 0);
  await assert.rejects(f.send("后面用 Luna，写一条"), { code: "QUEUE_FULL" });
  await assert.rejects(f.send("后面用 Carbon，写一条"), { code: "QUEUE_FULL" });
  assert.equal(versions(), before);
  assert.equal(f.count(), 20);
  f.db.prepare("UPDATE requests SET state='stopped' WHERE queue_seq<=2").run();
  assert.equal((await f.send("继续")).model_id, sol.modelId);
  assert.equal((await f.service.sendMessage(owner, f.id, input)).receipt.replayed, false);
});

test("HTTP 注入到 Pi 序列化：未登记型号遇到 503 后仍用原版本，纯切换不向模型发送请求", { timeout: 30000 }, async t => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "chat-model-pi-"));
  const calls: string[] = [];
  let release!: () => void;
  const firstAttempt = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(url, init);
    assert.equal(request.url, "https://api.openai.com/v1/responses");
    calls.push((await request.json() as { model: string }).model);
    if (calls.length === 1) {
      await firstAttempt;
      return Response.json({ error: { message: "503 unavailable" } }, { status: 503 });
    }
    const events = [
      { type: "response.created", response: { id: "resp_local" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "message", role: "assistant", content: [] } },
      { type: "response.output_text.delta", output_index: 0, delta: "完成" },
      { type: "response.output_item.done", output_index: 0, item: { type: "message", role: "assistant", content: [{ type: "output_text", text: "完成" }] } },
      { type: "response.completed", response: { id: "resp_local", status: "completed", usage: { input_tokens: 32, output_tokens: 2 } } },
    ];
    return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } });
  });
  let checks = 0;
  const runtime = await createAgentRuntime({
    providerConnections: true, dataDir, skillsRoot: path.resolve(import.meta.dirname, "../skills"), host: {},
    models: [], defaultModelId: "unconfigured", transientRetry: { maxRetries: 1, delaysMs: [5] },
    text: {
      factory: db => {
        initializeTextModelSettings(db, clock);
        return { models: () => connectedTextModels(db), defaultBinding: () => defaultTextBindingOf(db), resolve: b => textRegistrationOf(db, b) };
      },
      directoryFetch: async () => { checks++; return Response.json({ data: [{ id: "gpt-6-astra" }] }); },
    },
  });
  const origin = "http://localhost:5173";
  const app = buildFrameApp({ agent: { service: runtime.service, resolveOwner: () => owner, uiOrigin: origin, localOwnerOnly: true } });
  t.after(async () => { release(); await app.close(); await runtime.close(); rmSync(dataDir, { recursive: true, force: true }); });
  runtime.service.saveProviderConnection(owner, { commandId: randomUUID(), expectedRevision: 0, connection: openAI([sol, luna]) });
  const id = runtime.service.createConversation(owner, { commandId: randomUUID(), title: "冻结模型" }).conversation.id;
  const send = async (body: string) => {
    const response = await app.inject({ method: "POST", url: `/api/agent/v1/conversations/${id}/messages`,
      headers: { origin, "x-video-factory-request": "studio" }, payload: message(body) });
    assert.equal(response.statusCode, 202);
    return response.json<{ state: string }>().state;
  };
  assert.equal(await send("这次用 gpt-6-astra 写片头"), "queued");
  const wait = async (done: () => boolean) => {
    for (let n = 0; n < 1000 && !done(); n++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(done());
  };
  await wait(() => calls.length > 0);
  assert.equal(await send("切换到 Luna"), "completed");
  await send("写片尾");
  assert.equal(await send("恢复默认"), "completed");
  await send("写字幕");
  release();
  await wait(() => !runtime.database.prepare("SELECT 1 FROM requests WHERE state IN ('queued','running')").get());
  assert.equal(checks, 1);
  assert.deepEqual(calls, ["gpt-6-astra", "gpt-6-astra", luna.modelId, sol.modelId]);
  assert.equal(runtime.database.prepare("SELECT count(*) FROM requests WHERE state='completed'").pluck().get(), 5);
});

test("换供应商优先异厂明确型号，纯切换零外发，带任务或素材拒绝自动跨厂，歧义列出异厂选项", async t => {
  const f = fixture(t);
  // 当前默认在 OpenAI（sol、luna），异厂 Gemini 只有唯一型号 carbon：纯切换本地生效且零外发。
  const switched = await f.send("换供应商");
  assert.equal(switched.state, "completed");
  assert.equal(f.kicks.length, 0);
  const reply = f.db.prepare("SELECT text FROM messages WHERE request_id=? AND role='assistant'").pluck().get(switched.id) as string;
  assert.match(reply, /Gemini/);
  assert.match(reply, /gemini-4-carbon/);
  assert.match(reply, /未发送任何消息或素材/);
  assert.equal((await f.send("继续")).model_id, carbon.modelId);
  assert.equal(f.kicks.length, 1);

  // 当前在 Gemini（carbon），异厂 OpenAI 有 2 个型号（sol、luna）：纯歧义抛出具体异厂型号选项且不切模型。
  await assert.rejects(f.send("不是，换provider"), err => {
    assert.equal((err as { code?: string }).code, "INVALID_INPUT");
    const msg = (err as Error).message;
    assert.match(msg, /gpt-6\.1-sol/);
    assert.match(msg, /gpt-6-luna/);
    assert.doesNotMatch(msg, /gemini-4-carbon/);
    return true;
  });
  assert.equal((await f.send("继续")).model_id, carbon.modelId);

  // 切回默认 OpenAI 后，带任务或带附件的泛指“换供应商”绝不自动跨厂发送。
  await f.send("恢复默认");
  const kicksBefore = f.kicks.length;
  await assert.rejects(f.send("换供应商，帮我继续写脚本"), err => {
    assert.equal((err as { code?: string }).code, "INVALID_INPUT");
    assert.match((err as Error).message, /不会自动跨供应商发送/);
    assert.match((err as Error).message, /gemini-4-carbon/);
    return true;
  });
  await assert.rejects(f.send("不是 换provider 一家供应商某个模型没钱了 就是这家供应商没钱了"), err => {
    assert.equal((err as { code?: string }).code, "INVALID_INPUT");
    assert.match((err as Error).message, /不会自动跨供应商发送/);
    assert.match((err as Error).message, /gemini-4-carbon/);
    return true;
  });
  await assert.rejects(
    async () => await f.service.sendMessage(owner, f.id, {
      ...message("换供应商"),
      uploads: [{ artifactId: "art-1", revisionId: "rev-1" }],
    }),
    (err: unknown) => {
      assert.equal((err as { code?: string }).code, "INVALID_INPUT");
      assert.match((err as Error).message, /不会自动跨供应商发送/);
      return true;
    },
  );
  assert.equal(f.kicks.length, kicksBefore);
  assert.equal((await f.send("继续")).model_id, sol.modelId);

  // 停用异厂 Gemini 后，仅剩同厂 OpenAI（即使有 2 个型号）：明确拒绝，不暗切同厂另一型号。
  f.save({ ...google([carbon]), enabled: false });
  await assert.rejects(f.send("换一家供应商"), { code: "CAPABILITY_UNAVAILABLE" });
  assert.equal((await f.send("继续")).model_id, sol.modelId);
});

test("按供应商名称或别名切换支持唯一选中、多型号歧义提示、尊重同厂点名与恢复默认，不误伤询问否定与媒体任务", async t => {
  const claude = text("claude", "claude-sonnet-4-6", "Claude Sonnet");
  const anthropic: ProviderConnection = {
    id: "provider-anthropic",
    name: "备用主力",
    baseUrl: "https://api.anthropic.com",
    protocol: "anthropic-messages",
    enabled: true,
    credentialConfigured: true,
    apiKey: randomUUID(),
    models: [claude],
  };
  const f = fixture(t);
  f.save(anthropic);

  // 按官方域名别名（Google）唯一命中 Gemini 连接
  assert.equal((await f.send("切换到 Google")).state, "completed");
  assert.equal((await f.send("继续")).model_id, carbon.modelId);

  // 按自定义连接名与协议别名（Anthropic / 备用主力）切换，且带任务显式点名放行
  assert.equal((await f.send("换供应商到备用主力")).state, "completed");
  assert.equal((await f.send("继续")).model_id, claude.modelId);
  assert.equal((await f.send("换供应商到 Google，帮我写标题")).model_id, carbon.modelId);
  assert.equal((await f.send("继续")).model_id, carbon.modelId);

  // 多型号供应商点名给出该供应商下的具体型号选项
  await assert.rejects(f.send("切换到 OpenAI"), err => {
    assert.equal((err as { code?: string }).code, "INVALID_INPUT");
    assert.match((err as Error).message, /gpt-6\.1-sol/);
    assert.match((err as Error).message, /gpt-6-luna/);
    return true;
  });

  // 尊重用户明确点名同厂模型、单型号同厂供应商以及“恢复默认”
  f.save(openAI([sol]));
  assert.equal((await f.send("切换到 OpenAI")).state, "completed");
  assert.equal((await f.send("继续")).model_id, sol.modelId);
  assert.equal((await f.send("换供应商到 OpenAI")).state, "completed");
  assert.equal((await f.send("恢复默认")).state, "completed");
  assert.equal((await f.send("继续")).model_id, sol.modelId);

  // 明确点名不存在的供应商拒绝
  await assert.rejects(f.send("换供应商到不存在的厂商"), { code: "CAPABILITY_UNAVAILABLE" });

  // 询问、否定、引文、网页搜索与媒体任务一律走原聊天，不改偏好
  await f.send("切换到 Google");
  for (const body of [
    "要不要换供应商？",
    "可以换供应商吗",
    "不要换供应商",
    "先别换provider",
    "换供应商和换模型有什么区别？",
    "“换供应商”",
    "请翻译这句：换供应商",
    "用 Google 搜一下最新新闻",
    "用 OpenAI 生成一张图",
    "用 OpenAI 帮我配音",
    "切换到 OpenAI 可以吗？",
    "不要切换到 OpenAI",
    "换供应商，先别换",
  ]) {
    const row = await f.send(body);
    assert.equal(row.model_id, carbon.modelId, body);
    assert.equal(row.text, body);
  }
  assert.equal((await f.send("继续")).model_id, carbon.modelId);
});

test("泛指换供应商按真实 HTTP 服务域区分：同 host 多连接不充当另一家，同兼容协议异域视为不同家，显式点名仍放行", async t => {
  const deepseekModel = text("ds-chat", "deepseek-chat", "DeepSeek Chat");
  const relayModel = text("relay-m", "claude-relay-1", "中转文本");
  const openaiCompatSameHost: ProviderConnection = {
    id: "provider-openai-compat",
    name: "OpenAI 兼容通道",
    baseUrl: "https://api.openai.com/v1",
    protocol: "openai-chat-completions",
    enabled: true,
    credentialConfigured: true,
    apiKey: randomUUID(),
    models: [luna],
  };
  const deepseek: ProviderConnection = {
    id: "provider-deepseek",
    name: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    protocol: "openai-chat-completions",
    enabled: true,
    credentialConfigured: true,
    apiKey: randomUUID(),
    models: [deepseekModel],
  };
  const thirdPartyAnthropicProtocol: ProviderConnection = {
    id: "provider-relay",
    name: "中转站",
    baseUrl: "https://relay.example.test/v1",
    protocol: "anthropic-messages",
    enabled: true,
    credentialConfigured: true,
    apiKey: randomUUID(),
    models: [relayModel],
  };

  // 1) 同官方服务同 host（api.openai.com）两条不同协议连接：泛指“换供应商”不能把同 host 另一条连接当成异厂
  const f = fixture(t, [sol]);
  f.save(openaiCompatSameHost);
  // 停用 Gemini 后仅剩两条同指 api.openai.com 的连接：泛指换供应商必须拒绝
  f.save({ ...google([carbon]), enabled: false });
  await assert.rejects(f.send("换供应商"), { code: "CAPABILITY_UNAVAILABLE" });
  // 显式点名同 host 另一条连接/型号仍正常放行（不增加正常限制）
  assert.equal((await f.send("切换到 OpenAI 兼容通道")).state, "completed");
  assert.equal((await f.send("继续")).model_id, luna.modelId);
  await f.send("恢复默认");

  // 启用 Gemini 后（异域 generativelanguage.googleapis.com），泛指“换供应商”直接跳过同 host 的两条 OpenAI 连接选中 Gemini
  f.save(google([carbon]));
  assert.equal((await f.send("换供应商")).state, "completed");
  assert.equal((await f.send("继续")).model_id, carbon.modelId);

  // 2) 同兼容协议（openai-chat-completions）但 HTTP 服务域不同（Gemini vs DeepSeek）：必须视为不同供应商
  f.save({ ...openAI([sol]), enabled: false });
  f.save({ ...openaiCompatSameHost, enabled: false });
  f.save(deepseek);
  // 当前在 Gemini（generativelanguage.googleapis.com），DeepSeek（api.deepseek.com）是唯一异域供应商 → 泛指换供应商切到 DeepSeek
  assert.equal((await f.send("换供应商")).state, "completed");
  assert.equal((await f.send("继续")).model_id, deepseekModel.modelId);

  // 3) 兼容 anthropic-messages 协议但异域（relay.example.test）不盲认官方 Anthropic，按自定义连接名与异域换供应商正常生效
  f.save(thirdPartyAnthropicProtocol);
  await assert.rejects(f.send("换供应商到 Anthropic"), { code: "CAPABILITY_UNAVAILABLE" });
  assert.equal((await f.send("切换到中转站")).state, "completed");
  assert.equal((await f.send("继续")).model_id, relayModel.modelId);
});

test("④b 媒体渠道与积分表达不误触多文本模型切换，真实换模与组合指令均按预期生效", async t => {
  const neon = text("neon", "gemini-4-neon", "Gemini 4 Neon");
  const f = fixture(t);
  // Google 连接下同时启用两个文本模型（复现线上多文本模型误报现场）。
  f.save(google([carbon, neon]));

  // 1) 媒体渠道名、品牌+媒体产品名、会员积分补原片：一律交原聊天模型，绝不触发“该供应商下匹配到多个文本模型”。
  for (const mediaPrompt of [
    "请用 Google Flow 会员积分补一个独立的开场口播原片",
    "切换到 Google Flow，帮我补一个独立的开场口播原片",
    "把渠道换成 Google Flow，补一个原片",
    "用 Google Flow Music 做一段背景音乐",
    "用 Google Veo 3 生成 15 秒开场视频",
    "用 Google Colab LTX-2.5 生成 5 秒镜头",
    "请用 Google 会员积分补一个独立的开场口播原片",
    "用 OpenAI Sora 2 生成开场镜头",
    "用 OpenAI 生成一张封面图",
    "用 Luna 帮我做一个视频",
  ]) {
    const row = await f.send(mediaPrompt);
    assert.equal(row.model_id, sol.modelId, `媒体渠道指令不得触发文本换模: ${mediaPrompt}`);
    assert.equal(row.text, mediaPrompt);
  }

  // 2) 真实点名多型号供应商仍如实给出歧义选项；点名具体型号正常切换。
  await assert.rejects(f.send("切换到 Google"), err => {
    assert.equal((err as { code?: string }).code, "INVALID_INPUT");
    assert.match((err as Error).message, /gemini-4-carbon/);
    assert.match((err as Error).message, /gemini-4-neon/);
    return true;
  });
  assert.equal((await f.send("切换到 gemini-4-neon")).state, "completed");
  assert.equal((await f.send("继续")).model_id, neon.modelId);

  // 3) 组合指令（明确换聊天模型 + 后续媒体创作/Flow 任务）：准确切换聊天模型并携完整任务入队。
  const comboConv = f.create();
  const comboFlow = await f.send("切换到 gemini-4-carbon，请用 Google Flow 会员积分补一个独立的开场口播原片", comboConv);
  assert.equal(comboFlow.model_id, carbon.modelId);
  assert.equal(comboFlow.text, "切换到 gemini-4-carbon，请用 Google Flow 会员积分补一个独立的开场口播原片");
  assert.equal((await f.send("继续", comboConv)).model_id, carbon.modelId);

  const comboVideo = await f.send("切换到 gemini-4-neon，帮我生成一条15秒开场视频", comboConv);
  assert.equal(comboVideo.model_id, neon.modelId);
  const comboSpeech = await f.send("换成 Carbon，帮我做一条配音并生成字幕", comboConv);
  assert.equal(comboSpeech.model_id, carbon.modelId);
  const comboOnceEdit = await f.send(
    "这次用 gemini-4-neon 处理改片。现在直接剪辑、混音、渲染并交付 60 秒版 MP4。以前面最后一版 90 秒的导览为基线，旧版保留。附件是已听过、确认使用的新版完整配音（59.856秒）和同一人物的全新开场 Flow 原片。你可以查看本项目所需的原片画面、台词和字幕。前4秒用新开场挥手口播，再切展厅。请直接执行到成片，不用再发文字方案。",
    comboConv,
  );
  assert.equal(comboOnceEdit.model_id, neon.modelId);
  assert.equal((await f.send("继续", comboConv)).model_id, carbon.modelId);
  const comboExplicit = await f.send("把文本模型切到 gemini-4-neon，生成一张封面图", comboConv);
  assert.equal(comboExplicit.model_id, neon.modelId);

  // 4) 单文本模型供应商 + 组合媒体任务：准确按供应商唯一文本模型执行。
  f.save(google([carbon]));
  await f.send("恢复默认", comboConv);
  assert.equal((await f.send("继续", comboConv)).model_id, sol.modelId);
  const comboProvider = await f.send("切换到 Google，请用 Google Flow 会员积分补一个独立的开场口播原片", comboConv);
  assert.equal(comboProvider.model_id, carbon.modelId);
  assert.equal((await f.send("继续", comboConv)).model_id, carbon.modelId);
});
