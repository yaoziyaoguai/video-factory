import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Type } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { openAgentDatabase } from "../src/server/agent/db.js";
import {
  directoryChatModels,
  findNativeTextModel,
  findVolcengineArkModel,
  resolveThinkingLevel,
  thinkingCapabilityOf,
  volcengineArkOfficialBaseUrl,
} from "../src/server/agent/text-model.js";
import {
  defaultTextBindingOf,
  initializeTextModelSettings,
  textRegistrationOf,
} from "../src/server/agent/text-model-settings.js";
import { initializeArkVideoSettings } from "../src/server/agent/ark-video-settings.js";
import {
  connectedTextModels,
  initializeProviderConnections,
  readProviderConnections,
  saveProviderConnection,
} from "../src/server/agent/provider-connections.js";
import { readProviderDirectory } from "../src/server/agent/provider-directory.js";
import { PiRuntimeHost } from "../src/server/agent/pi-runtime.js";
import type { ModelBinding, ProviderConnection } from "../src/shared/agent/generated/contracts.js";

const ARK_BASE = "https://ark.cn-beijing.volces.com/api/v3";
const DOUBAO_ID = "doubao-seed-2-1-pro-260915";
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=";

function openAiSseResponse(chunks: unknown[]): Response {
  const body = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

test("服务端 B-1：精确官方豆包视觉与思考能力映射；未知型号/非官方禁猜、不编造价格、不扩权账号目录", async () => {
  // 1) 官方端点精确解析
  assert.equal(volcengineArkOfficialBaseUrl(ARK_BASE), ARK_BASE);
  assert.equal(volcengineArkOfficialBaseUrl(`${ARK_BASE}/`), ARK_BASE);
  assert.equal(volcengineArkOfficialBaseUrl("http://ark.cn-beijing.volces.com/api/v3"), null);
  assert.equal(volcengineArkOfficialBaseUrl("https://proxy.example.test/api/v3"), null);
  assert.equal(volcengineArkOfficialBaseUrl("https://ark.cn-beijing.volces.com/api/v3/bots"), null);
  assert.equal(volcengineArkOfficialBaseUrl("https://ark.cn-beijing.volces.com/api/v3?k=1"), null);

  // 2) 精确官方 + openai-completions + doubao-seed-2-1-pro-260915
  const known = findNativeTextModel("openai-completions", DOUBAO_ID, ARK_BASE);
  assert.ok(known);
  assert.equal(known.api, "openai-completions");
  assert.equal(known.baseUrl, ARK_BASE);
  assert.deepEqual(known.input, ["text", "image"]);
  assert.equal(known.reasoning, true);
  assert.deepEqual(known.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, "不得编造价格");
  const arkModel = findVolcengineArkModel(DOUBAO_ID, ARK_BASE);
  assert.ok(arkModel);
  assert.equal(arkModel.compat?.thinkingFormat, "deepseek");
  assert.equal(arkModel.compat?.maxTokensField, "max_tokens");
  assert.equal(arkModel.compat?.supportsStore, false);
  assert.equal(arkModel.compat?.supportsDeveloperRole, false);
  assert.equal(arkModel.compat?.supportsReasoningEffort, true);

  // 思考默认开，同时允许 off 与用户显式指定档位不降
  const cap = thinkingCapabilityOf(known);
  assert.deepEqual(cap, { levels: ["off", "minimal", "low", "medium", "high"], defaultLevel: "medium" });
  assert.equal(resolveThinkingLevel(known, "default"), "medium");
  assert.equal(resolveThinkingLevel(known, "off"), "off");
  assert.equal(resolveThinkingLevel(known, "minimal"), "minimal");
  assert.equal(resolveThinkingLevel(known, "low"), "low");
  assert.equal(resolveThinkingLevel(known, "high"), "high");

  // 3) 未知型号、非官方地址、非匹配协议一律返回 null
  for (const unknownId of [
    "doubao-seed-2-1-lite-260915",
    "doubao-seed-2-0-pro-260215",
    "doubao-seedance-2-5-260628",
    "ep-20260915-custom",
  ]) {
    assert.equal(findVolcengineArkModel(unknownId, ARK_BASE), null, unknownId);
    assert.equal(findNativeTextModel("openai-completions", unknownId, ARK_BASE), null, unknownId);
  }
  assert.equal(findNativeTextModel("openai-completions", DOUBAO_ID, "https://proxy.example.test/api/v3"), null);
  assert.equal(findNativeTextModel("openai-responses", DOUBAO_ID, ARK_BASE), null);
  assert.equal(findNativeTextModel("anthropic-messages", DOUBAO_ID, ARK_BASE), null);
  assert.equal(findNativeTextModel(null, DOUBAO_ID, ARK_BASE), null);

  // 4) 避免扩权账号目录：不进 directoryChatModels；账号 /models 未返回时不注入
  assert.equal(directoryChatModels.some(item => item.modelId === DOUBAO_ID), false);
  const dirConnection: ProviderConnection = {
    id: "conn-ark-dir",
    name: "火山方舟",
    protocol: "openai-chat-completions",
    baseUrl: ARK_BASE,
    apiKey: "ark-test-key",
    credentialConfigured: true,
    enabled: true,
    models: [],
  };
  const listed = await readProviderDirectory(
    dirConnection,
    (async () => Response.json({ data: [{ id: "some-unlisted-model" }] })) as typeof fetch,
    async () => [{ address: "1.1.1.1", family: 4 }],
  );
  assert.equal(listed.models.some(m => m.id === DOUBAO_ID), false, "账号目录未返回该型号时不得注入");
  assert.deepEqual(listed.models[0]?.kinds, [], "未知型号不得猜测为 text");
});

test("服务端 B-2：连接保存与投影（默认开、显式 off 保持 off、用户指定 high 不降、重启不变）", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "frame-ark-doubao-conn-"));
  const clock = () => "2026-12-21T13:20:00.000Z";
  try {
    const db = openAgentDatabase(dir);
    try {
      initializeTextModelSettings(db, clock);
      initializeArkVideoSettings(db, { clock });
      initializeProviderConnections(db, [], clock);

      const saveWithLevel = (thinkingLevel: "default" | "off" | "high", cmdId: string) => {
        const current = readProviderConnections(db);
        const connection: ProviderConnection = {
          id: "provider-ark-text",
          name: "火山方舟文本",
          protocol: "openai-chat-completions",
          baseUrl: ARK_BASE,
          apiKey: "ark-synthetic-key",
          credentialConfigured: true,
          enabled: true,
          models: [
            {
              id: "m-doubao",
              kind: "text",
              name: "Doubao Seed 2.1 Pro",
              modelId: DOUBAO_ID,
              features: [],
              contextWindowTokens: 256_000,
              maxOutputTokens: 32_768,
              enabled: true,
              isDefault: true,
              thinkingLevel,
            },
          ],
        };
        saveProviderConnection(db, clock, "owner", {
          commandId: cmdId,
          expectedRevision: current.revision,
          connection,
        });
      };

      // default -> medium（默认开）
      saveWithLevel("default", "cmd-def");
      const defView = readProviderConnections(db);
      assert.deepEqual(
        defView.modelStatuses.find(s => s.modelEntryId === "m-doubao")?.thinking,
        { levels: ["off", "minimal", "low", "medium", "high"], defaultLevel: "medium" },
      );
      assert.equal(textRegistrationOf(db, defaultTextBindingOf(db)!)?.thinkingLevel, "medium");

      // off -> off（可关）
      saveWithLevel("off", "cmd-off");
      assert.equal(textRegistrationOf(db, defaultTextBindingOf(db)!)?.thinkingLevel, "off");

      // high -> high（用户指定档位不降）
      saveWithLevel("high", "cmd-high");
      assert.equal(textRegistrationOf(db, defaultTextBindingOf(db)!)?.thinkingLevel, "high");

      // 模拟重启投影：保持 high 与已配置目录
      initializeProviderConnections(db, [], clock);
      assert.equal(textRegistrationOf(db, defaultTextBindingOf(db)!)?.thinkingLevel, "high");
      assert.equal(connectedTextModels(db).length, 1);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("服务端 B-3：PiRuntimeHost 实际出站 payload 与图像验证（历史 off 兑现 thinking.type=disabled 且不吞帧；default/high 正确发送 enabled 与档位）", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "frame-ark-doubao-pi-"));
  const skillsRoot = path.join(dir, "skills");
  mkdirSync(skillsRoot, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  let mode: "off_with_tool_image" | "medium" | "high" = "off_with_tool_image";
  let callInScenario = 0;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>;
    requests.push({ url, body });
    callInScenario += 1;

    if (mode === "off_with_tool_image" && callInScenario === 1) {
      return openAiSseResponse([
        {
          id: "cmpl-1",
          object: "chat.completion.chunk",
          created: 1766323000,
          model: DOUBAO_ID,
          choices: [{
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [{
                index: 0,
                id: "call_frame_1",
                type: "function",
                function: { name: "inspect_frame", arguments: "{\"slot\":0}" },
              }],
            },
            finish_reason: null,
          }],
        },
        {
          id: "cmpl-1",
          object: "chat.completion.chunk",
          created: 1766323000,
          model: DOUBAO_ID,
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          usage: { prompt_tokens: 50, completion_tokens: 15, total_tokens: 65 },
        },
      ]);
    }

    return openAiSseResponse([
      {
        id: `cmpl-${requests.length}`,
        object: "chat.completion.chunk",
        created: 1766323001,
        model: DOUBAO_ID,
        choices: [{ index: 0, delta: { role: "assistant", content: "已看到蓝色方块从左向右移动。" }, finish_reason: null }],
      },
      {
        id: `cmpl-${requests.length}`,
        object: "chat.completion.chunk",
        created: 1766323001,
        model: DOUBAO_ID,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 90, completion_tokens: 20, total_tokens: 110 },
      },
    ]);
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const regFor = (providerId: string, thinkingLevel: "off" | "medium" | "high") => ({
    providerId,
    protocol: "openai-completions" as const,
    baseUrl: ARK_BASE,
    modelId: DOUBAO_ID,
    apiKey: "ark-synthetic-e2e",
    contextWindowTokens: 256_000,
    maxOutputTokens: 32_768,
    thinkingLevel,
  });

  const bindings: Record<string, ReturnType<typeof regFor>> = {
    "conn-legacy-off": regFor("conn-legacy-off", "off"),
    "conn-default-med": regFor("conn-default-med", "medium"),
    "conn-explicit-high": regFor("conn-explicit-high", "high"),
  };

  const host = new PiRuntimeHost({
    dataDir: dir,
    skillsRoot,
    textVersions: requested => bindings[requested.providerId] ?? null,
  });
  await host.init();

  const inspectTool: ToolDefinition = {
    name: "inspect_frame",
    label: "Inspect Frame",
    description: "返回关键帧",
    parameters: Type.Object({ slot: Type.Number() }),
    execute: async () => ({
      content: [
        { type: "text", text: "冷色方块关键帧" },
        { type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 },
      ],
      details: {},
    }),
  };

  // 场景 1：历史冻结 off 绑定 -> 兑现 thinking.type=disabled，且工具返回帧不被吞、真实以 image_url 出站
  const offBinding: ModelBinding = {
    providerId: "conn-legacy-off",
    connectionId: "conn-legacy-off",
    modelId: DOUBAO_ID,
    configurationRevisionId: "cfg-off-1",
  };
  const offSel = await host.modelForBinding(offBinding);
  assert.equal(offSel.thinkingLevel, "off", "历史有效 off 绑定必须保持 off 兑现");
  assert.deepEqual(offSel.model.input, ["text", "image"]);

  const offHandle = await host.openConversationSession("conv-ark-off", "s1", [inspectTool], ["inspect_frame"], offSel);
  t.after(() => offHandle.session.dispose());
  await offHandle.session.prompt("看关键帧颜色");

  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.url, `${ARK_BASE}/chat/completions`);
  assert.deepEqual(requests[0]!.body.thinking, { type: "disabled" });
  assert.equal(requests[0]!.body.reasoning_effort, undefined);
  assert.equal(requests[0]!.body.store, undefined);
  assert.equal(requests[0]!.body.max_completion_tokens, undefined);
  assert.equal(typeof requests[0]!.body.max_tokens, "number");

  // Call #2 必须真实发送 image_url 且仍维持 thinking.type=disabled
  assert.deepEqual(requests[1]!.body.thinking, { type: "disabled" });
  const secondMessages = requests[1]!.body.messages as Array<{ role: string; content: unknown }>;
  const imageMsg = secondMessages.find(
    m => m.role === "user" && Array.isArray(m.content)
      && m.content.some(p => (p as { type?: string }).type === "image_url"),
  );
  assert.ok(imageMsg, "豆包工具回传图像不得被吞，必须序列化为 image_url");
  const imgPart = (imageMsg.content as Array<{ type?: string; image_url?: { url?: string } }>).find(p => p.type === "image_url");
  assert.equal(imgPart?.image_url?.url, `data:image/png;base64,${TINY_PNG_BASE64}`);

  // 场景 2：默认开（medium）-> thinking.type=enabled + reasoning_effort=medium
  mode = "medium";
  callInScenario = 0;
  const medBinding: ModelBinding = {
    providerId: "conn-default-med",
    connectionId: "conn-default-med",
    modelId: DOUBAO_ID,
    configurationRevisionId: "cfg-med-1",
  };
  const medSel = await host.modelForBinding(medBinding);
  assert.equal(medSel.thinkingLevel, "medium");
  const medHandle = await host.openConversationSession("conv-ark-med", "s1", [], [], medSel);
  t.after(() => medHandle.session.dispose());
  await medHandle.session.prompt("描述一下");
  assert.deepEqual(requests[2]!.body.thinking, { type: "enabled" });
  assert.equal(requests[2]!.body.reasoning_effort, "medium");

  // 场景 3：用户指定 high -> 档位不降，出站 thinking.type=enabled + reasoning_effort=high
  mode = "high";
  callInScenario = 0;
  const highBinding: ModelBinding = {
    providerId: "conn-explicit-high",
    connectionId: "conn-explicit-high",
    modelId: DOUBAO_ID,
    configurationRevisionId: "cfg-high-1",
  };
  const highSel = await host.modelForBinding(highBinding);
  assert.equal(highSel.thinkingLevel, "high");
  const highHandle = await host.openConversationSession("conv-ark-high", "s1", [], [], highSel);
  t.after(() => highHandle.session.dispose());
  await highHandle.session.prompt("深度分析");
  assert.deepEqual(requests[3]!.body.thinking, { type: "enabled" });
  assert.equal(requests[3]!.body.reasoning_effort, "high");
});
