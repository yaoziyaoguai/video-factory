import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { AgentService, type AgentServiceOptions } from "../src/server/agent/agent-service.js";
import { createAgentRuntime } from "../src/server/agent/assembly.js";
import {
  isSafeRecommendedModelId,
  recommendCrossProviderTextModel,
  recommendRateLimitFallbackTextModel,
} from "../src/server/agent/chat-model-selection.js";
import { getRequestRow } from "../src/server/agent/conversation-store.js";
import { openAgentDatabase } from "../src/server/agent/db.js";
import { EventHub } from "../src/server/agent/event-log.js";
import {
  ConversationRunner,
  classifyProviderFailure,
  formatBalanceExhaustedNotice,
  formatRateLimitedRecoveryNotice,
  noticeFor,
} from "../src/server/agent/executor.js";
import type { PiRuntimeHost } from "../src/server/agent/pi-runtime.js";
import { NativeTurnTiming } from "../src/server/agent/turn-diagnostics.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL } from "../src/server/agent/offline.js";
import { connectedTextModels, initializeProviderConnections } from "../src/server/agent/provider-connections.js";
import { defaultTextBindingOf, initializeTextModelSettings, textRegistrationOf } from "../src/server/agent/text-model-settings.js";
import { canonicalJson } from "../src/server/agent/util.js";
import type { ConnectionModel, MessageInput, ModelBinding, ProviderConnection } from "../src/shared/agent/generated/contracts.js";
import { offlineServiceOptions } from "./helpers/agent-service-options.js";

const clock = () => "2026-12-17T09:00:00.000Z";
const owner = "creator-user";

const textModel = (
  id: string,
  modelId: string,
  name: string,
  options: Partial<ConnectionModel> = {},
): ConnectionModel => ({
  id,
  modelId,
  name,
  kind: "text",
  features: [],
  contextWindowTokens: 128000,
  maxOutputTokens: 4096,
  enabled: true,
  isDefault: false,
  ...options,
});

const conn = (
  id: string,
  name: string,
  protocol: ProviderConnection["protocol"],
  baseUrl: string,
  models: ConnectionModel[],
  options: Partial<ProviderConnection> = {},
): ProviderConnection => ({
  id,
  name,
  protocol,
  baseUrl,
  enabled: true,
  credentialConfigured: true,
  apiKey: `key-${randomUUID()}`,
  models,
  ...options,
});

const msg = (text: string, commandId: string = randomUUID()): MessageInput => ({
  commandId,
  text,
  mode: "new",
  target: null,
  skillId: null,
  proposalRef: null,
  steerRequestId: null,
});

function setupDb(t: TestContext, options: { encrypted?: boolean } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "provider-notice-"));
  const prevSecret = process.env.FRAME_CREDENTIAL_SECRET;
  if (options.encrypted) {
    process.env.FRAME_CREDENTIAL_SECRET = randomBytes(32).toString("base64");
  }
  const db = openAgentDatabase(dir);
  t.after(() => {
    db.close();
    if (options.encrypted) {
      if (prevSecret === undefined) delete process.env.FRAME_CREDENTIAL_SECRET;
      else process.env.FRAME_CREDENTIAL_SECRET = prevSecret;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  let tick = 0;
  const stepClock = () => `2026-12-17T09:00:${String(++tick).padStart(2, "0")}.000Z`;
  initializeTextModelSettings(db, stepClock);
  initializeProviderConnections(db, [], stepClock);
  // 写入非管理员 creator 账号，验证全程无需管理员权限即可完成推导。
  db.prepare(
    `INSERT INTO studio_users(id,username,role,password_hash,session_version)
     VALUES(?,?,'creator','hash',1)`,
  ).run(owner, "creator");

  const serviceOptions: AgentServiceOptions = {
    ...offlineServiceOptions({ db, hub: new EventHub(), clock: stepClock }),
    registry: { kick: () => {} } as unknown as AgentServiceOptions["registry"],
    providerConnections: true,
    textModels: () => connectedTextModels(db),
    defaultTextBinding: () => defaultTextBindingOf(db),
  };
  const service = new AgentService(serviceOptions);
  const save = (connection: ProviderConnection) =>
    service.saveProviderConnection("admin-owner", {
      commandId: randomUUID(),
      expectedRevision: service.readProviderConnections().revision,
      connection,
    });
  const convId = service.createConversation(owner, { commandId: randomUUID(), title: "测试会话" }).conversation.id;
  const send = async (text: string) => {
    const { receipt } = await service.sendMessage(owner, convId, msg(text));
    return getRequestRow(db, owner, receipt.requestId)!;
  };
  return { dir, db, service, save, convId, send, stepClock };
}

test("1. MODEL_ID 白名单：仅放行安全 ASCII 型号，剔除疑似密钥、配置 ID、域名、非 ASCII 与超长字符", () => {
  for (const ok of [
    "gpt-6.1-sol",
    "gemini-4-carbon",
    "claude-sonnet-4-6",
    "deepseek-chat",
    "MiniMax-M2.7",
    "qwen3.5_plus",
    "m" + "a".repeat(79),
  ]) {
    assert.equal(isSafeRecommendedModelId(ok), true, `合法型号应通过白名单: ${ok}`);
  }
  for (const bad of [
    "",
    "-leading-dash",
    ".leading-dot",
    "trailing-dot.",
    "a".repeat(81),
    "google/gemini-2.5-pro",
    "model:latest",
    "model with space",
    "模型一号",
    "sk-proj-abc1234567890",
    "AIzaSyD1234567890abcdefghij",
    "AKIAIOSFODNN7EXAMPLE",
    "ghp_1234567890abcdef",
    "bearer-token-value",
    "my_secret_model",
    "my_api_key_v1",
    "cfg-1234567890abcdef",
    "conn-1234567890abcdef",
    "provider-openai",
    "enc-v1-ciphertext",
    "api.openai.com",
    "relay.example.test",
    "0123456789abcdef0123456789abcdef",
  ]) {
    assert.equal(isSafeRecommendedModelId(bad), false, `非法或敏感型号必须拦截: ${bad}`);
  }
});

test("2. 冻结绑定与默认切换、异域首选默认与稳定顺序、同域多连接排除与密文库零读 secret", async t => {
  const f = setupDb(t, { encrypted: true });
  const sol = textModel("sol", "gpt-6.1-sol", "主力", { isDefault: true });
  const luna = textModel("luna", "gpt-6-luna", "备用同域");
  const deepseek = textModel("ds", "deepseek-chat", "DeepSeek");
  const carbon = textModel("carbon", "gemini-4-carbon", "Gemini Carbon");
  const neon = textModel("neon", "gemini-4-neon", "Gemini Neon");

  // 初始 OpenAI 为默认，同时有 DeepSeek（较早创建）和 Gemini（较晚创建）
  f.save(conn("provider-openai", "OpenAI", "openai", "https://api.openai.com/v1", [sol]));
  f.save(conn("provider-openai-compat", "OpenAI 兼容", "openai-chat-completions", "https://api.openai.com/v1", [luna]));
  f.save(conn("provider-deepseek", "DeepSeek", "openai-chat-completions", "https://api.deepseek.com/v1", [deepseek]));
  f.save(conn("provider-gemini", "Gemini", "openai-chat-completions", "https://generativelanguage.googleapis.com/v1beta/openai", [carbon, neon]));

  // 请求 R1 冻结在 OpenAI（sol）
  const reqOpenai = await f.send("写一段开场白");
  const openaiBinding = JSON.parse(reqOpenai.model_binding_json!) as ModelBinding;
  assert.equal(openaiBinding.modelId, "gpt-6.1-sol");

  // 2A) 当前默认在失败域（OpenAI）-> 跳过同域两条 OpenAI 连接（sol & luna），按稳定投影顺序推荐首个异域（deepseek-chat）
  assert.equal(recommendCrossProviderTextModel(f.db, openaiBinding), "deepseek-chat");

  // 2B) 管理员事后把默认切换到另一域（Gemini Carbon）-> R1 仍按冻结的 OpenAI 判定失败域，并首选异域当前默认（gemini-4-carbon）
  f.save(conn("provider-openai", "OpenAI", "openai", "https://api.openai.com/v1", [{ ...sol, isDefault: false }]));
  f.save(conn("provider-gemini", "Gemini", "openai-chat-completions", "https://generativelanguage.googleapis.com/v1beta/openai", [{ ...carbon, isDefault: true }, neon]));
  assert.equal(recommendCrossProviderTextModel(f.db, openaiBinding), "gemini-4-carbon");

  // 2C) 验证密文库绝不触发 frame_open 读密文：如果把 frame_open 覆盖成抛错，推导仍须完全正常返回推荐。
  f.db.function("frame_open", { directOnly: true }, () => {
    throw new Error("FORBIDDEN_SECRET_READ");
  });
  assert.equal(recommendCrossProviderTextModel(f.db, openaiBinding), "gemini-4-carbon");

  // 2D) 验证 notice 文本格式：仅在无冒号主句后追加独立尾句「可改用「MODEL_ID」。」，不含 URL/配置 ID/别名/凭据
  const notice = formatBalanceExhaustedNotice(f.db, reqOpenai.model_binding_json);
  assert.match(notice, /当前供应商 API 余额不足/);
  assert.ok(notice.endsWith("。可改用「gemini-4-carbon」。"), notice);
  assert.equal(notice.includes(":"), false, "固定余额不足通知及尾句不得引入冒号");
  assert.equal(notice.includes("："), false, "固定余额不足通知及尾句不得引入中文冒号");
  assert.equal(notice.includes("https://"), false);
  assert.equal(notice.includes("cfg-"), false);
  assert.equal(notice.includes("conn-"), false);
  assert.equal(notice.includes("Gemini Carbon"), false);
  assert.equal(notice.includes("provider-"), false);

  // 2E) 请求 R2 冻结在 Gemini（carbon），而默认也在 Gemini -> 应推荐其他真实 HTTP 域（OpenAI 或 DeepSeek，不推荐同域 neon）
  const reqGemini = await f.send("写第二段");
  const geminiBinding = JSON.parse(reqGemini.model_binding_json!) as ModelBinding;
  assert.equal(geminiBinding.modelId, "gemini-4-carbon");
  assert.equal(recommendCrossProviderTextModel(f.db, geminiBinding), "gpt-6.1-sol");
});

test("3. 同域多连接（含端口与模型级 baseUrl 覆盖）、禁用/假凭据/未投影、同型号歧义与无法确认旧冻结均无推荐", async t => {
  const f = setupDb(t);
  const sol = textModel("sol", "gpt-6.1-sol", "主力", { isDefault: true });
  const luna = textModel("luna", "gpt-6-luna", "同域二号");
  const portSame = textModel("sol-443", "gpt-6-astra", "同域443");

  // 3A) 同域多连接（默认 443 与显式 :443 归一到同一 host:api.openai.com）：无其他域 → 无推荐
  f.save(conn("p-oa-1", "OpenAI-1", "openai", "https://api.openai.com/v1", [sol]));
  f.save(conn("p-oa-2", "OpenAI-2", "openai-chat-completions", "https://api.openai.com:443/v1", [luna, portSame]));
  const reqOa = await f.send("试试同域多连接");
  const oaBinding = JSON.parse(reqOa.model_binding_json!) as ModelBinding;
  assert.equal(recommendCrossProviderTextModel(f.db, oaBinding), null);

  // 3B) 停用连接、停用型号、空凭据/假 credentialConfigured、未投影记录、非文本协议 → 均不可被推荐
  f.save(conn("p-disabled-conn", "停用商", "openai-chat-completions", "https://disabled.example.test/v1", [
    textModel("m-dis-c", "disabled-conn-model", "停用连接模型"),
  ], { enabled: false }));
  f.save(conn("p-disabled-model", "停用型号商", "openai-chat-completions", "https://disabled-m.example.test/v1", [
    textModel("m-dis-m", "disabled-model", "停用型号", { enabled: false }),
  ]));
  f.save(conn("p-no-key", "无Key商", "openai-chat-completions", "https://nokey.example.test/v1", [
    textModel("m-nokey", "no-key-model", "无Key模型"),
  ], { apiKey: null, credentialConfigured: false }));
  // 直接写库模拟“假凭据”：credentialConfigured=true 但 apiKey="" / "   " 或 text_model_versions.api_key=NULL
  f.db.prepare("INSERT INTO provider_connections(id,configuration_json) VALUES(?,?)").run(
    "p-fake-cred",
    canonicalJson({
      id: "p-fake-cred",
      name: "假凭据商",
      protocol: "openai-chat-completions",
      baseUrl: "https://fake-cred.example.test/v1",
      enabled: true,
      credentialConfigured: true,
      apiKey: "   ",
      models: [textModel("m-fake", "fake-cred-model", "假凭据模型")],
    }),
  );
  // 已存在 text_model_entries 但 version 的 api_key 为 NULL
  const nullKeyBinding: ModelBinding = {
    providerId: "cfg-nullkey0000000000000000",
    modelId: "null-version-key",
    connectionId: "conn-nullkey",
    configurationRevisionId: "cfg-nullkey0000000000000000",
  };
  f.db.prepare("INSERT INTO provider_connections(id,configuration_json) VALUES(?,?)").run(
    "p-null-vkey",
    canonicalJson({
      id: "p-null-vkey",
      name: "空版本Key",
      protocol: "openai-chat-completions",
      baseUrl: "https://null-vkey.example.test/v1",
      enabled: true,
      credentialConfigured: true,
      apiKey: "non-empty-conn-key",
      models: [textModel("m-null-vkey", "null-version-key", "空版本Key模型")],
    }),
  );
  f.db.prepare(
    "INSERT INTO text_model_versions(configuration_revision_id,binding_json,configuration_json,api_key,created_at,binding_format) VALUES(?,?,?,NULL,?,2)",
  ).run(
    nullKeyBinding.configurationRevisionId,
    canonicalJson(nullKeyBinding),
    canonicalJson({
      protocol: "openai-completions",
      baseUrl: "https://null-vkey.example.test/v1",
      modelId: "null-version-key",
      contextWindowTokens: 128000,
      maxOutputTokens: 4096,
      thinkingLevel: "off",
    }),
    clock(),
  );
  f.db.prepare(
    "INSERT INTO text_model_entries(id,name,features_json,current_configuration_revision_id,created_at) VALUES(?,?,?,?,?)",
  ).run("m-null-vkey", "空版本Key模型", "[]", nullKeyBinding.configurationRevisionId, clock());
  assert.equal(recommendCrossProviderTextModel(f.db, oaBinding), null, "停用/假凭据/空版本Key/未投影不得被推荐");
  // 清理手工注入的“连接有非空 key 但版本 api_key=NULL”测试行，避免后续 f.save 触发全表重投影将其转为有效模型干扰 3C 歧义断言。
  f.db.prepare("DELETE FROM text_model_entries WHERE id=?").run("m-null-vkey");
  f.db.prepare("DELETE FROM text_model_versions WHERE configuration_revision_id=?").run(nullKeyBinding.configurationRevisionId);
  f.db.prepare("DELETE FROM provider_connections WHERE id=?").run("p-null-vkey");

  // 3C) 同型号歧义：两家异域都激活同名型号 shared-chat -> 不可推荐；另有一家带非白名单 ID（含斜杠或 sk-）也不可推荐
  f.save(conn("p-amb-1", "异域A", "openai-chat-completions", "https://amb1.example.test/v1", [
    textModel("m-amb-1", "shared-chat", "共享一"),
    textModel("m-slash", "google/gemini-2.5-pro", "带斜杠型号"),
    textModel("m-secret", "sk-live-abc123456", "疑似密钥型号"),
  ]));
  f.save(conn("p-amb-2", "异域B", "openai-chat-completions", "https://amb2.example.test/v1", [
    textModel("m-amb-2", "shared-chat", "共享二"),
  ]));
  assert.equal(recommendCrossProviderTextModel(f.db, oaBinding), null, "同名歧义与非白名单型号均不得推荐");

  // 3D) 另一家异域型号与已存在媒体型号撞名 -> 避免 chatModelIntent 拒切，不得推荐
  f.save(conn("p-media-collide", "异域媒体撞名", "ark", "https://collide.example.test/v1", [
    textModel("m-col-text", "veo-3.1", "撞名文本"),
    { id: "m-col-vid", kind: "video", modelId: "veo-3.1", name: "Veo 视频", features: [], contextWindowTokens: null, maxOutputTokens: null, enabled: true, isDefault: false },
  ]));
  assert.equal(recommendCrossProviderTextModel(f.db, oaBinding), null);

  // 3E) 新增一个唯一、合法的异域型号（model.baseUrl 覆盖到异域）-> 精确命中推荐；但若旧冻结绑定无法确认则仍返回 null
  f.save(conn("p-override", "异域覆盖", "openai-chat-completions", "https://api.openai.com/v1", [
    textModel("m-ovr", "deepseek-v3.2", "异域单模型", { baseUrl: "https://api.deepseek.com/v1" }),
  ]));
  assert.equal(recommendCrossProviderTextModel(f.db, oaBinding), "deepseek-v3.2");

  // 无法确认旧冻结：不存在的 configurationRevisionId、篡改的 binding、离线 faux 绑定、坏 JSON 均不推荐且不抛错
  assert.equal(recommendCrossProviderTextModel(f.db, { ...oaBinding, configurationRevisionId: "cfg-missing-old-rev" }), null);
  assert.equal(recommendCrossProviderTextModel(f.db, { ...oaBinding, connectionId: "conn-tampered" }), null);
  assert.equal(recommendCrossProviderTextModel(f.db, {
    providerId: FAUX_PROVIDER,
    modelId: FAUX_TEXT_MODEL,
    connectionId: "offline-fixture",
    configurationRevisionId: "increment-a-offline",
  }), null);
  assert.equal(
    formatBalanceExhaustedNotice(f.db, "{corrupt-json"),
    formatBalanceExhaustedNotice(f.db, null),
    "坏冻结 JSON 必须降级回固定报错，绝不抛错影响请求清理",
  );
});

test("4. executor 端到端集成：换默认后旧冻结请求 402 余额不足追加异域推荐并可直接切换，非余额失败绝不追加，损坏绑定不影响请求收尾", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "provider-notice-e2e-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const runtime = await createAgentRuntime({
    dataDir: dir,
    skillsRoot: defaultSkillsRoot,
    providerConnections: true,
    text: {
      factory: db => {
        initializeTextModelSettings(db, clock);
        return {
          models: () => connectedTextModels(db),
          defaultBinding: () => defaultTextBindingOf(db),
          resolve: binding => textRegistrationOf(db, binding),
        };
      },
    },
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [],
    defaultModelId: FAUX_TEXT_MODEL,
    clock,
  });
  t.after(() => runtime.close());

  const save = (connection: ProviderConnection) =>
    runtime.service.saveProviderConnection("admin-owner", {
      commandId: randomUUID(),
      expectedRevision: runtime.service.readProviderConnections().revision,
      connection,
    });

  const sol = textModel("sol", "gpt-6.1-sol", "OpenAI 主力", { isDefault: true });
  const ds = textModel("ds", "deepseek-chat", "DeepSeek 备选");
  const carbon = textModel("carbon", "gemini-4-carbon", "Gemini 主力");
  save(conn("provider-openai", "OpenAI", "openai", "https://api.openai.com/v1", [sol]));
  save(conn("provider-deepseek", "DeepSeek", "openai-chat-completions", "https://api.deepseek.com/v1", [ds]));
  save(conn("provider-gemini", "Gemini", "openai-chat-completions", "https://generativelanguage.googleapis.com/v1beta/openai", [carbon]));

  const convId = runtime.service.createConversation("local-owner", { commandId: randomUUID(), title: "E2E 余额通知" }).conversation.id;

  // 辅助：用真实 ConversationRunner 与轻量 fake host 驱动一次失败回合，精准控制上游错误正文与状态码。
  const runFailingTurn = async (
    requestText: string,
    failure: { errorMessage: string; status: number; throwDirect?: boolean },
    options?: { beforeRun?: (requestId: string) => void },
  ) => {
    const hub = new EventHub();
    const openSession: PiRuntimeHost["openConversationSession"] = async (
      _cid, _sid, _tools, _names, _sel, _rec, _ctx, _creative, hooks,
    ) => {
      let listener: ((event: unknown) => void) | null = null;
      return {
        session: {
          model: { id: "m", provider: "p" },
          thinkingLevel: "off",
          isStreaming: false,
          isCompacting: false,
          agent: { state: { isStreaming: false }, continue: async () => {} },
          sessionManager: { getLeafId: () => null, getBranch: () => [], getEntry: () => null },
          getActiveToolNames: () => [],
          setActiveToolsByName: () => {},
          subscribe: (fn: (event: unknown) => void) => { listener = fn; },
          prompt: async () => {
            hooks?.onProviderRequest?.();
            hooks?.onProviderResponse?.(failure.status);
            if (failure.throwDirect) {
              throw new Error(failure.errorMessage);
            }
            listener?.({
              type: "message_end",
              message: {
                role: "assistant",
                content: [],
                stopReason: "error",
                errorMessage: failure.errorMessage,
              },
            });
          },
          abort: async () => {},
          clearQueue: () => {},
          dispose: () => {},
        },
      } as unknown as Awaited<ReturnType<PiRuntimeHost["openConversationSession"]>>;
    };
    const fakeHost: PiRuntimeHost = {
      modelForBinding: async (binding: ModelBinding) => ({
        model: { id: binding.modelId, provider: binding.providerId, api: "openai-responses" },
        thinkingLevel: "off",
      }),
      applySessionModel: async () => {},
      listSkills: async () => [],
      openConversationSession: openSession,
    } as unknown as PiRuntimeHost;
    const runner = new ConversationRunner(
      convId,
      {
        db: runtime.database,
        clock,
        hub,
        transientRetry: { maxRetries: 0, delaysMs: [0] },
        toolFactory: () => [],
        host: fakeHost,
      },
      { current: null },
    );

    // 临时替换 registry.kick 防止 runtime 后台自动抢跑，由本 runner 确定性执行。
    const origKick = runtime.registry.kick.bind(runtime.registry);
    runtime.registry.kick = () => {};
    let requestId: string;
    try {
      const sent = await runtime.service.sendMessage("local-owner", convId, msg(requestText));
      requestId = sent.receipt.requestId;
    } finally {
      runtime.registry.kick = origKick;
    }
    options?.beforeRun?.(requestId);
    runner.kick();
    // 等待 runner loop 自然收尾并 dispose
    for (let i = 0; i < 200 && runner.busy; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await runner.dispose();
    const req = getRequestRow(runtime.database, "local-owner", requestId)!;
    const noticeRow = runtime.database.prepare(
      "SELECT text FROM messages WHERE request_id=? AND role='system_notice' ORDER BY created_seq DESC LIMIT 1",
    ).get(requestId) as { text: string } | undefined;
    return { requestId, req, noticeText: noticeRow?.text ?? null };
  };

  // 4A) 请求冻结 OpenAI，随后管理员把默认切到 Gemini -> 402 余额不足通知应精确追加「可改用「gemini-4-carbon」。」
  const bal = await runFailingTurn(
    "请帮我起草三版开场文案",
    { errorMessage: "402 Payment Required: insufficient balance", status: 402 },
    {
      beforeRun: () => {
        save(conn("provider-openai", "OpenAI", "openai", "https://api.openai.com/v1", [{ ...sol, isDefault: false }]));
        save(conn("provider-gemini", "Gemini", "openai-chat-completions", "https://generativelanguage.googleapis.com/v1beta/openai", [{ ...carbon, isDefault: true }]));
      },
    },
  );
  assert.equal(bal.req.state, "failed");
  assert.ok(bal.noticeText?.endsWith("。可改用「gemini-4-carbon」。"), `应追加异域默认型号推荐: ${bal.noticeText}`);

  // 前端预填「切换到 gemini-4-carbon」发回后端，必须唯一切换成功
  const switched = await runtime.service.sendMessage("local-owner", convId, msg("切换到 gemini-4-carbon"));
  assert.equal(switched.receipt.state, "completed");

  // 4B) 孤立 402 / 免费层当日额度 / 上下文超长 / 鉴权失败（含主控实证 4 个反例）：绝不误报余额不足，也绝不追加换家推荐句
  const counterExamples: Array<{
    prompt: string;
    errorMessage: string;
    status: number;
    expectedNotice: RegExp;
    throwDirect?: boolean;
  }> = [
    {
      prompt: "测试 429 含 402 秒反例",
      errorMessage: "Rate limit 429. Requests available in 402 seconds",
      status: 429,
      expectedNotice: /速率限制 HTTP 429/,
    },
    {
      prompt: "测试免费层日额度反例",
      errorMessage: "free tier model allowance: 额度已用完，请明天再试",
      status: 429,
      expectedNotice: /配额耗尽或仍处于免费层 HTTP 429/,
    },
    {
      prompt: "测试上下文含 402 tokens 反例",
      errorMessage: "This is a context length error. Please reduce by 402 tokens",
      status: 400,
      expectedNotice: /会话上下文超出文本模型上限/,
    },
    {
      prompt: "测试鉴权含 request 402 反例",
      errorMessage: "Invalid API key (request 402)",
      status: 401,
      expectedNotice: /鉴权未通过 HTTP 401\/403/,
      throwDirect: true,
    },
  ];
  for (const item of counterExamples) {
    const res = await runFailingTurn(item.prompt, {
      errorMessage: item.errorMessage,
      status: item.status,
      ...(item.throwDirect ? { throwDirect: true } : {}),
    });
    assert.equal(res.req.state, "failed", item.prompt);
    assert.match(res.noticeText ?? "", item.expectedNotice, `${item.prompt}: ${res.noticeText}`);
    assert.doesNotMatch(res.noticeText ?? "", /余额不足|可改用「/, `${item.prompt} 不得误报余额不足或推荐换家`);
  }

  // 4C) 请求冻结绑定被破坏（无法确认旧冻结）+ 402 直抛异常：维持原固定脱敏报错无推荐，且请求仍干净落 failed 收尾
  const corrupt = await runFailingTurn(
    "测试坏绑定降级",
    { errorMessage: "insufficient credits", status: 402, throwDirect: true },
    {
      beforeRun: requestId => {
        // 仅在执行前保持能解析模型，改为把 text_model_versions 中该条记录改成不匹配绑定，模拟旧冻结无法核对。
        const row = getRequestRow(runtime.database, "local-owner", requestId)!;
        const binding = JSON.parse(row.model_binding_json!) as ModelBinding;
        runtime.database.prepare("UPDATE text_model_versions SET binding_json='{}' WHERE configuration_revision_id=?")
          .run(binding.configurationRevisionId);
      },
    },
  );
  assert.equal(corrupt.req.state, "failed");
  assert.match(corrupt.noticeText ?? "", /当前供应商 API 余额不足/);
  assert.doesNotMatch(corrupt.noticeText ?? "", /可改用「/);
});

test("5. classifyProviderFailure 与 turn-diagnostics 严格收紧：孤立 402、免费层/当日额度、上下文、鉴权不误判为余额不足，真实欠费仍识别", () => {
  // 主控实证 4 个反例（同时覆盖带真实 HTTP 状态码与缺失状态码两种调用口径）
  const falsePositives: Array<[string, number | undefined, string, RegExp]> = [
    ["Rate limit 429. Requests available in 402 seconds", 429, "rate_limited", /速率限制/],
    ["Rate limit 429. Requests available in 402 seconds", undefined, "rate_limited", /速率限制/],
    ["free tier model allowance: 额度已用完，请明天再试", 429, "quota_exceeded", /免费层/],
    ["free tier model allowance: 额度已用完，请明天再试", undefined, "quota_exceeded", /免费层/],
    ["今日免费额度已用完，请明天再试", 429, "quota_exceeded", /免费层/],
    ["daily quota exceeded, try again tomorrow", 429, "quota_exceeded", /免费层/],
    ["This is a context length error. Please reduce by 402 tokens", 400, "context_too_long", /会话上下文超出文本模型上限/],
    ["This is a context length error. Please reduce by 402 tokens", undefined, "context_too_long", /会话上下文超出文本模型上限/],
    ["Invalid API key (request 402)", 401, "auth_failed", /鉴权未通过/],
    ["Invalid API key (request 402)", undefined, "auth_failed", /鉴权未通过/],
    ["400 bad request: prompt exceeded by 402 characters", 400, "bad_request", /拒绝了当前请求参数/],
  ];
  for (const [errText, status, expectedCategory, expectedNotice] of falsePositives) {
    const classified = classifyProviderFailure(errText, status);
    assert.equal(classified?.category, expectedCategory, `err=${errText} status=${String(status)}`);
    assert.equal(classified?.balanceExhausted, undefined, `反例不得标 balanceExhausted: ${errText}`);
    const notice = noticeFor("failed", null, errText, "error", status) ?? "";
    assert.match(notice, expectedNotice, `err=${errText} status=${String(status)} notice=${notice}`);
    assert.doesNotMatch(notice, /当前供应商 API 余额不足|余额不足|可改用「/, `反例不得出现余额不足或推荐句: ${notice}`);
  }

  // URL 内夹带 402 / payment-required 绝不可触发欠费分类
  for (const urlOnlyError of [
    "Upstream failure, see https://vendor.example.invalid/billing?status=402&code=402",
    "Upstream failure, see https://vendor.example.invalid/docs/payment-required",
    "billing blocked https://vendor.example.invalid/billing?token=sk-leak-402",
  ]) {
    assert.equal(classifyProviderFailure(urlOnlyError, undefined), null, `仅 URL 含 402/关键词不得误判: ${urlOnlyError}`);
    assert.equal(classifyProviderFailure(urlOnlyError, 200), null, `HTTP 200 且仅 URL 含 402 不得误判: ${urlOnlyError}`);
  }

  // 真实余额不足/欠费正例（含 HTTP 200 SDK 文案、HTTP 402、pi-ai "<provider> API error (402):"、OpenAI SDK 开头 402、Anthropic HTTP 400 低余额）
  const trueBalances: Array<[string | undefined, number | undefined]> = [
    ["You have no credits remaining.", 200],
    ["You have no credits remaining.", undefined],
    ["Request failed", 402],
    [undefined, 402],
    ["402 Payment Required", undefined],
    ["402 billing blocked", undefined],
    ['402: {"message":"billing blocked"}', undefined],
    ['OpenAI API error (402): {"message":"billing blocked https://vendor.example.invalid/billing?token=sk-leak-402"}', undefined],
    ['cfg-abcd1234 API error (402): 402 status code (no body)', undefined],
    ["HTTP 402", undefined],
    ['400 {"type":"error","error":{"message":"Your credit balance is too low to access the Anthropic API."}}', 400],
    ["账户欠费，当前余额不足，请充值后重试", 200],
  ];
  for (const [errText, status] of trueBalances) {
    const classified = classifyProviderFailure(errText, status);
    assert.equal(classified?.category, "quota_exceeded", `正例应归 quota_exceeded: ${String(errText)} status=${String(status)}`);
    assert.equal(classified?.balanceExhausted, true, `正例应标 balanceExhausted=true: ${String(errText)}`);
    assert.match(classified?.notice ?? "", /当前供应商 API 余额不足/);
  }

  // 验证多步回合内上一轮 200 状态不残留到下一轮非 2xx（onResponse 未触发）或 setup 报错
  {
    const multi = new NativeTurnTiming(0, clock, (raw, st) => classifyProviderFailure(raw, st)?.category ?? null);
    multi.startPrompt(0);
    // Step 1：正常 HTTP 200 调用并收尾
    multi.onProviderRequest();
    multi.onProviderResponse(200);
    multi.observe({ type: "message_start", message: { role: "assistant" } } as never);
    multi.observe({
      type: "message_end",
      message: { role: "assistant", stopReason: "toolUse", content: [], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
    } as never);
    // Step 2：SDK 非 2xx（HTTP 402）抛错，未触发 onProviderResponse；不可残留上一轮 200，且开头 SDK 错误头识别为 quota_exceeded
    multi.onProviderRequest();
    const err402 = 'cfg-step2 API error (402): {"message":"billing blocked"}';
    multi.observe({
      type: "message_end",
      message: { role: "assistant", stopReason: "error", errorMessage: err402, content: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    } as never);
    assert.equal(multi.lastResponseStatus, null);
    const diag = multi.buildDiagnostic({
      requestId: "req-multi-402",
      conversationId: "conv-diag",
      messageId: "msg-diag",
      epoch: 1,
      acceptedAt: clock(),
      claimedAt: clock(),
      finalizedAt: clock(),
      finalizedPerfMs: 20,
      turnElapsedMs: 20,
      outcome: "failed",
      abortReason: null,
      finalRawError: err402,
      finalStopReason: "error",
    });
    assert.equal(diag.upstreamCalls[0]?.responseStatus, 200);
    assert.equal(diag.upstreamCalls[1]?.responseStatus, null);
    assert.equal(diag.upstreamCalls[1]?.failureCategory, "quota_exceeded");
    assert.equal(diag.failureCategory, "quota_exceeded");

    // Step 2 setup 阶段未触发 onProviderRequest 就收到 message_end 报错：同样绝不残留上一轮 200
    const setupFail = new NativeTurnTiming(0, clock, (raw, st) => classifyProviderFailure(raw, st)?.category ?? null);
    setupFail.startPrompt(0);
    setupFail.onProviderRequest();
    setupFail.onProviderResponse(200);
    setupFail.observe({ type: "message_start", message: { role: "assistant" } } as never);
    setupFail.observe({
      type: "message_end",
      message: { role: "assistant", stopReason: "toolUse", content: [], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
    } as never);
    setupFail.observe({
      type: "message_end",
      message: { role: "assistant", stopReason: "error", errorMessage: err402, content: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    } as never);
    assert.equal(setupFail.lastResponseStatus, null);
    assert.equal(setupFail.upstreamCalls[1]?.responseStatus, null);
    assert.equal(setupFail.upstreamCalls[1]?.failureCategory, "quota_exceeded");
  }

  // 验证 NativeTurnTiming 透传 HTTP 状态码到分类器，4 个反例诊断分类完全准确
  for (const [errText, status, expectedCategory] of [
    ["Rate limit 429. Requests available in 402 seconds", 429, "rate_limited"],
    ["free tier model allowance: 额度已用完，请明天再试", 429, "quota_exceeded"],
    ["This is a context length error. Please reduce by 402 tokens", 400, "context_too_long"],
    ["Invalid API key (request 402)", 401, "auth_failed"],
    ["You have no credits remaining.", 200, "quota_exceeded"],
  ] as const) {
    const timing = new NativeTurnTiming(0, clock, (raw, st) => classifyProviderFailure(raw, st)?.category ?? null);
    timing.startPrompt(0);
    timing.onProviderRequest();
    timing.onProviderResponse(status);
    timing.closeOpenUpstreamOnThrow(errText, false);
    const diag = timing.buildDiagnostic({
      requestId: `req-${status}`,
      conversationId: "conv-diag",
      messageId: "msg-diag",
      epoch: 1,
      acceptedAt: clock(),
      claimedAt: clock(),
      finalizedAt: clock(),
      finalizedPerfMs: 10,
      turnElapsedMs: 10,
      outcome: "failed",
      abortReason: null,
      finalRawError: errText,
      finalStopReason: "error",
    });
    assert.equal(diag.upstreamCalls[0]?.responseStatus, status);
    assert.equal(diag.upstreamCalls[0]?.failureCategory, expectedCategory, `diagnostic upstream err=${errText}`);
    assert.equal(diag.failureCategory, expectedCategory, `diagnostic turn err=${errText}`);
  }
});

test("6. ⑤ 429 与余额不足分流恢复：余额不足严格排同域全型号，429 独立给备选且不静默跨厂、不泄密、不污染默认", async t => {
  const { db, service, save } = setupDb(t);
  const defaultBinding = () => defaultTextBindingOf(db);
  const sol = textModel("openai-sol", "gpt-6.1-sol", "GPT 6.1 Sol", { isDefault: true });
  const luna = textModel("openai-luna", "gpt-6-luna", "GPT 6 Luna");
  const carbon = textModel("gemini-carbon", "gemini-4-carbon", "Gemini 4 Carbon");

  // 仅配置同一服务域（api.openai.com）两个不同型号：
  // - 余额不足（402）必须严格排除同域所有型号（返回 null，不推荐 gpt-6-luna）；
  // - HTTP 429（速率限制 / 免费层限额）允许推荐同域另一可用型号 gpt-6-luna，并追加独立尾句「备选模型「gpt-6-luna」。」。
  save(conn("provider-openai", "OpenAI", "openai", "https://api.openai.com/v1", [sol, luna]));
  const solBinding = defaultBinding()!;
  const solBindingJson = JSON.stringify(solBinding);

  assert.equal(recommendCrossProviderTextModel(db, solBinding), null, "余额不足必须排除同域另一型号");
  assert.equal(recommendRateLimitFallbackTextModel(db, solBinding), "gpt-6-luna", "单厂 429 可退选同域另一型号");
  const rateBase = noticeFor("failed", null, "Rate limit 429", "error", 429)!;
  const quota429Base = noticeFor("failed", null, "free tier model allowance: 额度已用完，请明天再试", "error", 429)!;
  const rateSingle = formatRateLimitedRecoveryNotice(db, solBindingJson, rateBase);
  const quotaSingle = formatRateLimitedRecoveryNotice(db, solBindingJson, quota429Base);
  assert.ok(rateSingle.endsWith("。备选模型「gpt-6-luna」。"), rateSingle);
  assert.ok(quotaSingle.endsWith("。备选模型「gpt-6-luna」。"), quotaSingle);
  assert.doesNotMatch(rateSingle, /余额不足|可改用「|sk-test-|api\.openai\.com/);

  // 增加异域供应商（Gemini）后：
  // - 余额不足与 429 均优先推荐异域模型 gemini-4-carbon，但尾句语义严格区分（「可改用「...」。」vs「备选模型「...」。」）；
  // - 全局默认条目始终保持 openai-sol 未被污染。
  save(conn("provider-gemini", "Gemini", "openai-chat-completions", "https://generativelanguage.googleapis.com/v1beta/openai", [carbon]));
  assert.equal(recommendCrossProviderTextModel(db, solBinding), "gemini-4-carbon");
  assert.equal(recommendRateLimitFallbackTextModel(db, solBinding), "gemini-4-carbon");
  assert.ok(formatBalanceExhaustedNotice(db, solBindingJson).endsWith("。可改用「gemini-4-carbon」。"));
  assert.ok(formatRateLimitedRecoveryNotice(db, solBindingJson, rateBase).endsWith("。备选模型「gemini-4-carbon」。"));
  assert.equal(defaultBinding()?.modelId, "gpt-6.1-sol", "生成恢复推荐绝不能修改全局默认模型");

  // 端到端核实：429 失败绝不静默跨供应商；只有经正常聊天入口明确发出「切换到 gemini-4-carbon」后才切换本会话，且默认池不变。
  const convId = service.createConversation(owner, { commandId: randomUUID(), title: "429 明确换模" }).conversation.id;
  const beforeSwitch = await service.sendMessage(owner, convId, msg("继续处理任务"));
  assert.equal(getRequestRow(db, owner, beforeSwitch.receipt.requestId)?.model_id, "gpt-6.1-sol");
  const explicitSwitch = await service.sendMessage(owner, convId, msg("切换到 gemini-4-carbon"));
  assert.equal(explicitSwitch.receipt.state, "completed");
  const afterSwitch = await service.sendMessage(owner, convId, msg("继续处理任务"));
  assert.equal(getRequestRow(db, owner, afterSwitch.receipt.requestId)?.model_id, "gemini-4-carbon");
  assert.equal(defaultBinding()?.modelId, "gpt-6.1-sol", "会话明确换模不得污染全局默认模型");
});

test("7. 扩展错误分类（安全拦截/407/422/524）与 Connection error 脱敏原因提示", () => {
  for (const [raw, status, expected] of [
    ["Candidate stopped with IMAGE_SAFETY", 200, "content_filtered"],
    ["Finish reason RECITATION blocked response", 200, "content_filtered"],
    ["The model refused to complete the request", 200, "content_filtered"],
    ["Proxy Authentication Required", 407, "auth_failed"],
    ["Unprocessable Entity: invalid schema", 422, "bad_request"],
    ["A Timeout Occurred", 524, "upstream_unavailable"],
  ] as const) {
    const classified = classifyProviderFailure(raw, status);
    assert.equal(classified?.category, expected, `raw=${raw} status=${status}`);
  }

  // 裸 "Connection error." 保持原固定文案不变，兼容既有契约；带 ECONNREFUSED/TLS/DNS 原因时附加脱敏提示且不泄露地址/端口。
  assert.equal(
    noticeFor("failed", null, "Connection error.", "error", null),
    "暂时无法连接文本模型，消息已保留；请稍后重试。",
  );
  const proxyNotice = noticeFor("failed", null, "Connection error.: connect ECONNREFUSED 127.0.0.1:7890", "error", null)!;
  assert.match(proxyNotice, /上游或本地代理连接被拒绝/);
  assert.doesNotMatch(proxyNotice, /127\.0\.0\.1|7890/);
  const tlsNotice = noticeFor("failed", null, "Connection error.: self-signed certificate in certificate chain", "error", null)!;
  assert.match(tlsNotice, /TLS 证书握手失败/);
});
