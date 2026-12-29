import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { openAgentDatabase } from "../src/server/agent/db.js";
import {
  findGoogleGeminiModel,
  findNativeTextModel,
  googleGeminiNativeBaseUrl,
  resolveThinkingLevel,
  thinkingCapabilityOf,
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
import {
  PiRuntimeHost,
  PiVisualDelivery,
  onVisualDelivery,
  patchGoogleProviderPayload,
  receivedVisualRevisionIds,
  sanitizeGeminiToolSchema,
} from "../src/server/agent/pi-runtime.js";
import { BusinessTools, buildAgentTools, inlineSchema } from "../src/server/agent/pi-tools.js";
import type { ModelBinding, ProviderConnection } from "../src/shared/agent/generated/contracts.js";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=";

function sseResponse(chunks: unknown[]): Response {
  const body = chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("");
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

test("Google Gemini 官方端点解析与原生能力映射：支持 /v1beta/openai 透明升级，不误伤第三方网关与非对话模型", () => {
  assert.equal(
    googleGeminiNativeBaseUrl("https://generativelanguage.googleapis.com/v1beta/openai"),
    "https://generativelanguage.googleapis.com/v1beta",
  );
  assert.equal(
    googleGeminiNativeBaseUrl("https://generativelanguage.googleapis.com/v1beta/openai/"),
    "https://generativelanguage.googleapis.com/v1beta",
  );
  assert.equal(
    googleGeminiNativeBaseUrl("https://generativelanguage.googleapis.com/v1/openai"),
    "https://generativelanguage.googleapis.com/v1",
  );
  assert.equal(googleGeminiNativeBaseUrl("http://generativelanguage.googleapis.com/v1beta/openai"), null);
  assert.equal(googleGeminiNativeBaseUrl("https://proxy.example.test/v1beta/openai"), null);

  // 未收录在锁定目录的新 Gemini 4 型号（如 gemini-4-neon / gemini-4-carbon）透明升级为原生协议
  const neon = findNativeTextModel(
    "openai-completions",
    "gemini-4-neon",
    "https://generativelanguage.googleapis.com/v1beta/openai",
  );
  assert.ok(neon);
  assert.equal(neon.api, "google-generative-ai");
  assert.equal(neon.baseUrl, "https://generativelanguage.googleapis.com/v1beta");
  assert.deepEqual(neon.input, ["text", "image"]);
  assert.equal(neon.reasoning, true);
  assert.equal(neon.maxTokens, 65_536);
  const cap = thinkingCapabilityOf(neon);
  assert.deepEqual(cap, { levels: ["low", "medium", "high", "xhigh"], defaultLevel: "medium" });
  assert.equal(resolveThinkingLevel(neon, "default"), "medium");

  // Pi 目录中已收录的精确 Gemini 型号保留原目录事实并归一化 baseUrl
  const argon = findGoogleGeminiModel("gemini-4-argon", "https://generativelanguage.googleapis.com/v1beta/openai");
  assert.ok(argon);
  assert.equal(argon.api, "google-generative-ai");
  assert.equal(argon.baseUrl, "https://generativelanguage.googleapis.com/v1beta");
  assert.equal(argon.maxTokens, 65_536);

  // 非文本对话后缀（TTS / Image / Embedding / Native Audio / Live）不误判为文本对话型号
  assert.equal(findGoogleGeminiModel("gemini-2.5-flash-preview-tts", "https://generativelanguage.googleapis.com/v1beta/openai"), null);
  assert.equal(findGoogleGeminiModel("gemini-2.5-flash-image-preview", "https://generativelanguage.googleapis.com/v1beta/openai"), null);
  assert.equal(findGoogleGeminiModel("gemini-2.5-flash-native-audio-dialog", "https://generativelanguage.googleapis.com/v1beta/openai"), null);
  assert.equal(findGoogleGeminiModel("gemini-2.0-flash-live-001", "https://generativelanguage.googleapis.com/v1beta/openai"), null);

  // 第三方兼容网关不升级，保持原 openai-completions 路径
  assert.equal(
    findNativeTextModel("openai-completions", "gemini-4-neon", "https://gateway.example.test/v1"),
    null,
  );
});

test("Gemini 兼容连接保存与重启投影：保留默认文本模型并解析为 medium 推理档位", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "frame-gemini-conn-"));
  const clock = () => "2026-12-08T15:00:00.000Z";
  try {
    const db = openAgentDatabase(dir);
    try {
      initializeTextModelSettings(db, clock);
      initializeArkVideoSettings(db, { clock });
      initializeProviderConnections(db, [], clock);

      const connection: ProviderConnection = {
        id: "provider-gemini",
        name: "Gemini",
        protocol: "openai-chat-completions",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        apiKey: "AIza-synthetic-test-key",
        credentialConfigured: true,
        enabled: true,
        models: [
          {
            id: "model-carbon",
            kind: "text",
            name: "Gemini 4 Carbon",
            modelId: "gemini-4-carbon",
            features: [],
            contextWindowTokens: 1_048_576,
            maxOutputTokens: 32_768,
            enabled: true,
            isDefault: false,
            thinkingLevel: "default",
          },
          {
            id: "model-neon",
            kind: "text",
            name: "gemini 4 neon",
            modelId: "gemini-4-neon",
            features: [],
            contextWindowTokens: 1_048_576,
            maxOutputTokens: 32_768,
            enabled: true,
            isDefault: true,
            thinkingLevel: "default",
          },
        ],
      };

      saveProviderConnection(db, clock, "owner", {
        commandId: "cmd-save-gemini",
        expectedRevision: readProviderConnections(db).revision,
        connection,
      });

      const view = readProviderConnections(db);
      const neonStatus = view.modelStatuses.find(item => item.modelEntryId === "model-neon");
      assert.equal(neonStatus?.unavailableReason, null);
      assert.deepEqual(neonStatus?.thinking, { levels: ["low", "medium", "high", "xhigh"], defaultLevel: "medium" });

      const defaultBinding = defaultTextBindingOf(db);
      assert.equal(defaultBinding?.modelId, "gemini-4-neon");
      assert.equal(textRegistrationOf(db, defaultBinding!)?.thinkingLevel, "medium");
      assert.equal(connectedTextModels(db).length, 2);

      // 模拟服务重启后执行启动投影：默认文本模型与可用状态保持不变
      initializeProviderConnections(db, [], clock);
      assert.equal(defaultTextBindingOf(db)?.modelId, "gemini-4-neon");
      assert.equal(connectedTextModels(db).length, 2);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PiRuntimeHost 端到端回归：旧 openai-completions 冻结绑定透明升级为原生 Gemini，保留并行 thoughtSignature 与多模态工具帧", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "frame-gemini-pi-"));
  const skillsRoot = path.join(dir, "skills");
  mkdirSync(skillsRoot, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const realSig = "c2lnLXJlYWwtY3J5cHRvLXRva2VuLTEyMzQ1Njc4OTA=";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const rawBody = typeof init?.body === "string" ? init.body : "{}";
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    requests.push({ url, body: parsed });

    if (requests.length === 1) {
      // Call #1: 返回思考块 + 两条并行 functionCall（按 Google 规范仅首条携带 thoughtSignature）
      return sseResponse([
        {
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  { thought: true, text: "先查看视频帧再核对尺寸" },
                  {
                    functionCall: { id: "fc-inspect-1", name: "inspect_frame", args: { index: 1 } },
                    thoughtSignature: realSig,
                  },
                  {
                    functionCall: { id: "fc-inspect-2", name: "inspect_frame", args: { index: 2 } },
                  },
                ],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 30, thoughtsTokenCount: 20, totalTokenCount: 170 },
        },
      ]);
    }

    // Call #2: 工具结果回传后给出最终答复
    return sseResponse([
      {
        candidates: [
          {
            content: {
              role: "model",
              parts: [{ text: "已定位右下角 NotebookLM 水印并完成处理。" }],
            },
            finishReason: "STOP",
          },
        ],
        usageMetadata: { promptTokenCount: 260, candidatesTokenCount: 24, totalTokenCount: 284 },
      },
    ]);
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const binding: ModelBinding = {
    providerId: "conn-legacy-gemini",
    connectionId: "conn-legacy-gemini",
    modelId: "gemini-4-neon",
    configurationRevisionId: "cfg-legacy-1",
  };
  const host = new PiRuntimeHost({
    dataDir: dir,
    skillsRoot,
    textVersions: requested =>
      requested.providerId === binding.providerId
        ? {
            providerId: binding.providerId,
            protocol: "openai-completions",
            baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
            modelId: "gemini-4-neon",
            apiKey: "AIza-synthetic-e2e",
            contextWindowTokens: 1_048_576,
            maxOutputTokens: 32_768,
            // 模拟升级前冻结在 DB 中的旧 thinkingLevel="off"
            thinkingLevel: "off",
          }
        : null,
  });
  await host.init();

  const selection = await host.modelForBinding(binding);
  assert.equal(selection.model.api, "google-generative-ai");
  assert.equal(selection.model.baseUrl, "https://generativelanguage.googleapis.com/v1beta");
  assert.ok(selection.model.input.includes("image"));
  assert.equal(selection.thinkingLevel, "medium");

  const inspectTool: ToolDefinition = {
    name: "inspect_frame",
    label: "Inspect Frame",
    description: "返回视频采样帧",
    parameters: Type.Object({ index: Type.Number() }),
    execute: async (_id, params) => ({
      content: [
        { type: "text", text: `帧 #${(params as { index: number }).index}` },
        { type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 },
      ],
      details: {},
    }),
  };

  const handle = await host.openConversationSession(
    "conv-gemini-fresh",
    "s1",
    [inspectTool],
    ["inspect_frame"],
    selection,
  );
  t.after(() => handle.session.dispose());

  await handle.session.prompt("检查视频里的 NotebookLM 水印");

  assert.equal(requests.length, 2);
  assert.equal(
    requests[0]!.url,
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
  );
  const firstGenConfig = requests[0]!.body.generationConfig as { thinkingConfig?: { includeThoughts?: boolean; thinkingLevel?: string } };
  assert.equal(firstGenConfig.thinkingConfig?.includeThoughts, true);
  assert.equal(firstGenConfig.thinkingConfig?.thinkingLevel, "MEDIUM");

  // Call #2 必须原样回传首条真实 thoughtSignature，不得给第二条并行 functionCall 伪造哨兵，且须携带多模态图像帧
  const secondContents = requests[1]!.body.contents as Array<{
    role: string;
    parts: Array<{
      functionCall?: { name: string };
      thoughtSignature?: string;
      functionResponse?: { name: string; parts?: Array<{ inlineData?: { mimeType: string; data: string } }> };
    }>;
  }>;
  const modelTurn = secondContents.find(item => item.role === "model");
  assert.ok(modelTurn);
  const fcParts = modelTurn.parts.filter(part => Boolean(part.functionCall));
  assert.equal(fcParts.length, 2);
  assert.equal(fcParts[0]!.thoughtSignature, realSig);
  assert.equal(fcParts[1]!.thoughtSignature, undefined, "同回合已有真实签名时不得给并行第二条伪造哨兵");

  const userToolTurn = secondContents.find(
    item => item.role === "user" && item.parts.some(part => Boolean(part.functionResponse)),
  );
  assert.ok(userToolTurn);
  const frParts = userToolTurn.parts.filter(part => Boolean(part.functionResponse));
  assert.equal(frParts.length, 2);
  assert.equal(frParts[0]!.functionResponse?.parts?.[0]?.inlineData?.mimeType, "image/png");
  assert.equal(frParts[0]!.functionResponse?.parts?.[0]?.inlineData?.data, TINY_PNG_BASE64);
});

test("PiRuntimeHost 历史迁移回归：续接旧 openai-completions 无签名工具历史时仅对历史首条补 skip_thought_signature_validator", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "frame-gemini-legacy-"));
  const skillsRoot = path.join(dir, "skills");
  mkdirSync(skillsRoot, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 预置一条与线上故障完全同构的 Pi JSONL：旧 openai-completions 产生的无签名 functionCall + toolResult
  const sessionDir = path.join(dir, "pi-sessions", "conv-legacy-resume", "s1");
  const workspaceDir = path.join(dir, "workspaces", "conv-legacy-resume");
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });
  const legacyEntries = [
    { type: "session", version: 3, id: "sess-legacy", timestamp: "2026-12-08T14:41:24.885Z", cwd: workspaceDir },
    {
      type: "message",
      id: "m1",
      parentId: null,
      timestamp: "2026-12-08T14:41:25.000Z",
      message: { role: "user", content: [{ type: "text", text: "去掉 NotebookLM 水印" }], timestamp: 1796740885000 },
    },
    {
      type: "message",
      id: "m2",
      parentId: "m1",
      timestamp: "2026-12-08T14:41:28.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "call_legacy_1", name: "ping_tool", arguments: { step: 1 } },
          { type: "toolCall", id: "call_legacy_2", name: "ping_tool", arguments: { step: 2 } },
        ],
        api: "openai-completions",
        provider: "conn-old-compat",
        model: "gemini-4-neon",
        usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "toolUse",
        timestamp: 1796740888000,
      },
    },
    {
      type: "message",
      id: "m3",
      parentId: "m2",
      timestamp: "2026-12-08T14:41:29.000Z",
      message: {
        role: "toolResult",
        toolCallId: "call_legacy_1",
        toolName: "ping_tool",
        content: [{ type: "text", text: "ok-1" }],
        isError: false,
        timestamp: 1796740889000,
      },
    },
    {
      type: "message",
      id: "m4",
      parentId: "m3",
      timestamp: "2026-12-08T14:41:29.500Z",
      message: {
        role: "toolResult",
        toolCallId: "call_legacy_2",
        toolName: "ping_tool",
        content: [{ type: "text", text: "ok-2" }],
        isError: false,
        timestamp: 1796740889500,
      },
    },
  ];
  writeFileSync(
    path.join(sessionDir, "2026-12-08T14-41-24-885Z_legacy.jsonl"),
    legacyEntries.map(entry => JSON.stringify(entry)).join("\n") + "\n",
    "utf8",
  );

  const capturedPayloads: Array<Record<string, unknown>> = [];
  const freshRealSig = "bmV3LXJlYWwtZ2VtaW5pLXNpZ25hdHVyZS0xMjM0NTY=";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    capturedPayloads.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>);
    if (capturedPayloads.length === 1) {
      return sseResponse([
        {
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  {
                    functionCall: { id: "fc-new-1", name: "ping_tool", args: { step: 3 } },
                    thoughtSignature: freshRealSig,
                  },
                ],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 15, totalTokenCount: 215 },
        },
      ]);
    }
    return sseResponse([
      {
        candidates: [
          {
            content: { role: "model", parts: [{ text: "续接成功。" }] },
            finishReason: "STOP",
          },
        ],
        usageMetadata: { promptTokenCount: 240, candidatesTokenCount: 12, totalTokenCount: 252 },
      },
    ]);
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const binding: ModelBinding = {
    providerId: "conn-new-gemini",
    connectionId: "conn-new-gemini",
    modelId: "gemini-4-neon",
    configurationRevisionId: "cfg-new-1",
  };
  const host = new PiRuntimeHost({
    dataDir: dir,
    skillsRoot,
    textVersions: () => ({
      providerId: binding.providerId,
      protocol: "openai-completions",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      modelId: "gemini-4-neon",
      apiKey: "AIza-synthetic-resume",
      contextWindowTokens: 1_048_576,
      maxOutputTokens: 32_768,
      thinkingLevel: "medium",
    }),
  });
  await host.init();
  const selection = await host.modelForBinding(binding);

  const pingTool: ToolDefinition = {
    name: "ping_tool",
    label: "Ping",
    description: "测试工具",
    parameters: Type.Object({ step: Type.Number() }),
    execute: async (_id, params) => ({
      content: [{ type: "text", text: `pong-${(params as { step: number }).step}` }],
      details: {},
    }),
  };

  const handle = await host.openConversationSession(
    "conv-legacy-resume",
    "s1",
    [pingTool],
    ["ping_tool"],
    selection,
  );
  t.after(() => handle.session.dispose());

  await handle.session.prompt("继续重试");

  assert.equal(capturedPayloads.length, 2);

  // Call #1：历史无签名 model 回合仅首条 functionCall 补官方哨兵值
  const firstContents = capturedPayloads[0]!.contents as Array<{
    role: string;
    parts: Array<{ functionCall?: { name: string }; thoughtSignature?: string }>;
  }>;
  const legacyModelTurn = firstContents.find(item => item.role === "model");
  assert.ok(legacyModelTurn);
  assert.equal(legacyModelTurn.parts[0]!.thoughtSignature, "skip_thought_signature_validator");
  assert.equal(legacyModelTurn.parts[1]!.thoughtSignature, undefined);

  // Call #2：历史回合保持哨兵值，而本轮原生返回的新 functionCall 完整保留真实加密签名
  const secondContents = capturedPayloads[1]!.contents as Array<{
    role: string;
    parts: Array<{ functionCall?: { name: string }; thoughtSignature?: string }>;
  }>;
  const modelTurns = secondContents.filter(item => item.role === "model");
  assert.equal(modelTurns.length, 2);
  assert.equal(modelTurns[0]!.parts[0]!.thoughtSignature, "skip_thought_signature_validator");
  assert.equal(modelTurns[1]!.parts[0]!.thoughtSignature, freshRealSig);
});

test("Google Gemini 工具 Schema 净化与 VALIDATED 降级：全量 19 个业务工具零禁用关键字且不误伤纯严格工具", () => {
  const toolDefs = [
    "ToolReadArtifact", "ToolDelivery", "ToolPrepareProposal", "ToolPublishProject", "ToolRenderProject", "ToolEditVideo",
    "ToolReadProposal", "ToolReadRun", "ToolListProduction", "ToolSearchMaterials", "ToolReadMaterialBatch",
    "ToolReadTrends", "ToolImportMaterial", "ToolDubFree", "ToolCreateSubtitles", "ToolStartWork",
    "ToolReadWork", "ToolConfirmReview", "ToolRecordWorkFeedback",
  ];
  const forbiddenKeys = new Set([
    "$schema", "$id", "$defs", "$ref", "definitions", "allOf", "if", "then", "else", "not",
    "oneOf", "const", "dependentRequired", "dependentSchemas", "dependencies", "pattern", "format",
    "minLength", "maxLength",
  ]);

  const assertClean = (node: unknown, pathLabel: string): void => {
    if (Array.isArray(node)) {
      node.forEach((item, idx) => assertClean(item, `${pathLabel}[${idx}]`));
      return;
    }
    if (!node || typeof node !== "object") return;
    const rec = node as Record<string, unknown>;
    for (const [key, val] of Object.entries(rec)) {
      assert.equal(forbiddenKeys.has(key), false, `${pathLabel}.${key} 不应出现在 Gemini 工具 Schema 中`);
      if (key === "properties" && val && typeof val === "object" && !Array.isArray(val)) {
        for (const [propName, propSchema] of Object.entries(val as Record<string, unknown>)) {
          assertClean(propSchema, `${pathLabel}.properties.${propName}`);
        }
        continue;
      }
      assertClean(val, `${pathLabel}.${key}`);
    }
    if (Array.isArray(rec.enum) && rec.enum.length > 0) {
      assert.ok(typeof rec.type === "string", `${pathLabel} 的 enum 必须显式携带 type`);
    }
  };

  for (const name of toolDefs) {
    const sanitized = sanitizeGeminiToolSchema(inlineSchema(name));
    assertClean(sanitized, name);
  }

  // ToolEditVideo 净化后必须保留 patch 双来源互斥 anyOf 与换画三选一定位 anyOf，零布尔属性 Schema
  const editSanitized = sanitizeGeminiToolSchema(inlineSchema("ToolEditVideo")) as {
    anyOf?: Array<{ properties?: Record<string, unknown>; required?: string[] }>;
  };
  assert.ok(Array.isArray(editSanitized.anyOf), "ToolEditVideo 净化后必须保留顶层 anyOf");
  const patchBranches = editSanitized.anyOf!.filter(b =>
    (b.properties?.action as { enum?: unknown[] } | undefined)?.enum?.[0] === "patch",
  );
  assert.equal(patchBranches.length, 2, "ToolEditVideo.patch 净化后应保留运行底稿与独立视频两个互斥分支");
  const runPatchBranch = patchBranches.find(b => b.required?.includes("runId") && b.required?.includes("baseRevisionId"));
  const standalonePatchBranch = patchBranches.find(b => b.required?.includes("workId") && b.required?.includes("sourceVideo"));
  assert.ok(runPatchBranch && !("workId" in (runPatchBranch.properties ?? {})) && !("sourceVideo" in (runPatchBranch.properties ?? {})));
  assert.ok(standalonePatchBranch && !("runId" in (standalonePatchBranch.properties ?? {})) && !("baseRevisionId" in (standalonePatchBranch.properties ?? {})));
  const runRepItems = (runPatchBranch.properties?.pictureReplacements as { items?: { anyOf?: Array<{ required?: string[]; properties?: Record<string, unknown> }> } })?.items;
  assert.equal(runRepItems?.anyOf?.length, 3, "运行底稿 pictureReplacements 净化后应保留 shotIndex / segmentId / startMs+endMs 三选一 anyOf");
  const standaloneRepItems = (standalonePatchBranch.properties?.pictureReplacements as { items?: { required?: string[]; properties?: Record<string, unknown> } })?.items;
  assert.ok(standaloneRepItems, "独立视频 pictureReplacements 净化后应保留 items 定位结构");
  assert.ok(standaloneRepItems.required?.includes("startMs") && standaloneRepItems.required?.includes("endMs"));
  assert.ok(!("shotIndex" in (standaloneRepItems.properties ?? {})) && !("segmentId" in (standaloneRepItems.properties ?? {})));

  // ToolDelivery 的 content.format 字段名绝不能被当作 JSON Schema format 关键字误删
  const deliverySanitized = JSON.stringify(sanitizeGeminiToolSchema(inlineSchema("ToolDelivery")));
  assert.match(deliverySanitized, /"format":\{"type":"string","enum":\["markdown"\]\}/);

  // ToolPrepareProposal 的 #/$defs/InputRef 必须被展开保留且字段 format 完整保留
  const proposalSanitized = JSON.stringify(sanitizeGeminiToolSchema(inlineSchema("ToolPrepareProposal")));
  assert.match(proposalSanitized, /"artifact_revision"/);
  assert.match(proposalSanitized, /"operation_output"/);
  assert.match(proposalSanitized, /"format":\{"enum":\["mp3","wav"\],"type":"string"\}/);
  assert.match(proposalSanitized, /"format":\{"type":"string","enum":\["mp4"\]\}/);

  // 含复杂对象联合工具（ToolDelivery）时，将 Pi 误抬升的全局 VALIDATED 降回 AUTO
  const mixedPayload = patchGoogleProviderPayload({
    contents: [],
    config: {
      toolConfig: { functionCallingConfig: { mode: "VALIDATED" } },
      tools: [{
        functionDeclarations: [
          { name: "bash", parametersJsonSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false } },
          { name: "deliver_artifacts", parametersJsonSchema: inlineSchema("ToolDelivery") },
        ],
      }],
    },
  });
  assert.ok(mixedPayload);
  const mixedConfig = mixedPayload.config as { toolConfig?: { functionCallingConfig?: { mode?: string } }; tools?: Array<{ functionDeclarations?: Array<{ name: string; parametersJsonSchema: unknown }> }> };
  assert.equal(mixedConfig.toolConfig?.functionCallingConfig?.mode, "AUTO");
  assertClean(mixedConfig.tools?.[0]?.functionDeclarations?.[1]?.parametersJsonSchema, "deliver_artifacts");

  // 仅含简单严格工具（无结构化对象联合）时，VALIDATED 保持原样；显式 ANY 也保持原样
  const simplePayload = patchGoogleProviderPayload({
    contents: [],
    config: {
      toolConfig: { functionCallingConfig: { mode: "VALIDATED" } },
      tools: [{
        functionDeclarations: [
          { name: "bash", parametersJsonSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false } },
        ],
      }],
    },
  });
  assert.equal((simplePayload?.config as { toolConfig?: { functionCallingConfig?: { mode?: string } } })?.toolConfig?.functionCallingConfig?.mode, "VALIDATED");

  const forcedAnyPayload = patchGoogleProviderPayload({
    contents: [],
    config: {
      toolConfig: { functionCallingConfig: { mode: "ANY" } },
      tools: [{
        functionDeclarations: [
          { name: "deliver_artifacts", parametersJsonSchema: inlineSchema("ToolDelivery") },
        ],
      }],
    },
  });
  assert.equal((forcedAnyPayload?.config as { toolConfig?: { functionCallingConfig?: { mode?: string } } })?.toolConfig?.functionCallingConfig?.mode, "ANY");
});

test("新会话首轮必须同时展示建作品、封存工程与渲染能力，且保留作品参数", () => {
  const declarations = [
    { name: "start_work", parametersJsonSchema: inlineSchema("ToolStartWork") },
    { name: "publish_project", parametersJsonSchema: inlineSchema("ToolPublishProject") },
    { name: "render_project", parametersJsonSchema: inlineSchema("ToolRenderProject") },
  ];
  const payload = { contents: [{ role: "user", parts: [{ text: "直接用代码做一段开场动画" }] }],
    config: { tools: [{ functionDeclarations: declarations }] } };
  const patched = patchGoogleProviderPayload(payload);
  const tools = (patched?.config as typeof payload.config).tools[0]!.functionDeclarations;
  assert.deepEqual(tools.map(tool => tool.name), ["start_work", "publish_project", "render_project"]);
  for (const tool of tools.slice(1)) assert.match(JSON.stringify(tool.parametersJsonSchema), /"workId"/);
  assert.equal(declarations.length, 3);
});

test("工具 Schema 跨轮局部 $defs 去重：严格无环、零悬空/孤立定义且 Ajv 严格约束与 Gemini 净化不变", () => {
  const fakeTools = Object.create(BusinessTools.prototype) as BusinessTools;
  fakeTools.canUseMixedCutPlanner = () => true;
  fakeTools.canUseShotSelection = () => true;
  const defs = buildAgentTools({ current: null }, fakeTools, { blobs: {} as never });

  // 1) 校验每个工具的 $defs 图严格无环、所有 $ref 均存在且无孤立 $defs，且 Gemini 净化后无残留 $ref/$defs
  const verifyAcyclicDefs = (schema: Record<string, unknown>, toolName: string) => {
    const localDefs = (schema.$defs && typeof schema.$defs === "object" && !Array.isArray(schema.$defs)
      ? schema.$defs
      : {}) as Record<string, unknown>;
    const reachable = new Set<string>();
    let hasNestedDefRef = false;
    const walk = (node: unknown, stack: readonly string[]) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) { node.forEach(item => walk(item, stack)); return; }
      const rec = node as Record<string, unknown>;
      if (typeof rec.$ref === "string") {
        const m = /^#\/\$defs\/([A-Za-z0-9_]+)$/.exec(rec.$ref);
        assert.ok(m, `${toolName} 出现非法 $ref: ${rec.$ref}`);
        const target = m[1]!;
        assert.equal(stack.includes(target), false, `${toolName} $defs 出现循环引用: ${[...stack, target].join(" -> ")}`);
        assert.ok(Object.hasOwn(localDefs, target), `${toolName} 存在悬空 $ref: ${target}`);
        if (stack.length > 0) hasNestedDefRef = true;
        const firstVisit = !reachable.has(target);
        reachable.add(target);
        if (firstVisit) walk(localDefs[target], [...stack, target]);
        return;
      }
      for (const [k, v] of Object.entries(rec)) {
        if (k === "$defs" && stack.length === 0) continue;
        walk(v, stack);
      }
    };
    walk(schema, []);
    assert.deepEqual(
      [...reachable].sort(),
      Object.keys(localDefs).sort(),
      `${toolName} 不应存在未被引用的孤立 $defs`,
    );
    const sanitized = JSON.stringify(sanitizeGeminiToolSchema(schema));
    assert.equal(sanitized.includes("\"$ref\""), false, `${toolName} Gemini 净化后不应残留 $ref`);
    assert.equal(sanitized.includes("\"$defs\""), false, `${toolName} Gemini 净化后不应残留 $defs`);
    return { defCount: Object.keys(localDefs).length, hasNestedDefRef };
  };

  const stats = new Map<string, { defCount: number; hasNestedDefRef: boolean }>();
  for (const def of defs) {
    stats.set(def.name, verifyAcyclicDefs(def.parameters as Record<string, unknown>, def.name));
  }
  // 跨轮去重生效：复合手写与契约工具均抽出跨层无环 $defs（外层联合引用内层标量）
  for (const name of ["prepare_production", "render_project", "edit_video", "plan_mixed_cut", "inspect_shot_candidates"]) {
    const info = stats.get(name)!;
    assert.ok(info.defCount >= 2, `${name} 应提取局部 $defs`);
    assert.equal(info.hasNestedDefRef, true, `${name} 应完成跨轮内层 $defs 引用且保持无环`);
  }

  // ToolDelivery 保留 MarkdownContent 内联，不抽入 $defs
  const deliveryDef = defs.find(d => d.name === "deliver_artifacts")!;
  const deliveryDefsJson = JSON.stringify((deliveryDef.parameters as Record<string, unknown>).$defs ?? {});
  assert.equal(deliveryDefsJson.includes("\"const\":\"markdown\""), false, "deliver_artifacts 的 MarkdownContent 必须保持内联");

  // 2) 真实 Ajv（validateToolArguments）严格约束回归：合法参数通过，越界/多余字段/坏类型必拒
  const byName = (name: string) => defs.find(d => d.name === name)!;
  const inspectTool = byName("inspect_shot_candidates");
  const validInspect = validateToolArguments(inspectTool as never, {
    type: "toolCall",
    id: "tc-1",
    name: inspectTool.name,
    arguments: {
      workId: "work-1",
      candidates: [{ kind: "artifact_revision", artifactId: "a1", revisionId: "r1", digest: "dig1" }],
      candidateOffset: 0,
      candidateLimit: 6,
    },
  });
  assert.equal((validInspect as { workId: string }).workId, "work-1");
  assert.throws(() => validateToolArguments(inspectTool as never, {
    type: "toolCall",
    id: "tc-2",
    name: inspectTool.name,
    arguments: { workId: "work-1", candidateLimit: 99 },
  }), "超出 candidateLimit 上限必须被 Ajv 拒绝");
  assert.throws(() => validateToolArguments(inspectTool as never, {
    type: "toolCall",
    id: "tc-3",
    name: inspectTool.name,
    arguments: { workId: "work-1", unexpectedField: true },
  }), "additionalProperties:false 多余字段必须被 Ajv 拒绝");
  assert.throws(() => validateToolArguments(inspectTool as never, {
    type: "toolCall",
    id: "tc-4",
    name: inspectTool.name,
    arguments: { workId: "" },
  }), "空 workId（minLength:1）必须被 Ajv 拒绝");

  const planTool = byName("plan_mixed_cut");
  const validPlan = validateToolArguments(planTool as never, {
    type: "toolCall",
    id: "tc-5",
    name: planTool.name,
    arguments: {
      workId: "work-1",
      inputs: [{ kind: "blob", blobId: "b1", digest: "d1" }],
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000 }],
    },
  });
  assert.equal((validPlan as { workId: string }).workId, "work-1");
  assert.throws(() => validateToolArguments(planTool as never, {
    type: "toolCall",
    id: "tc-6",
    name: planTool.name,
    arguments: {
      workId: "work-1",
      inputs: [{ kind: "blob", blobId: "b1", digest: "d1" }],
      segments: [{ kind: "video", inputSlot: 99, startMs: 0, durationMs: 2000 }],
    },
  }), "inputSlot 越界（maximum:23）必须被 Ajv 拒绝");

  const validDelivery = validateToolArguments(deliveryDef as never, {
    type: "toolCall",
    id: "tc-7",
    name: deliveryDef.name,
    arguments: {
      items: [{ mode: "create", title: "脚本", kind: "script", content: { format: "markdown", text: "正文" } }],
    },
  });
  assert.equal(((validDelivery as { items: Array<{ title: string }> }).items)[0]!.title, "脚本");
  assert.throws(() => validateToolArguments(deliveryDef as never, {
    type: "toolCall",
    id: "tc-8",
    name: deliveryDef.name,
    arguments: { items: [{ mode: "create", title: "", kind: "script", content: { format: "markdown", text: "正文" } }] },
  }), "deliver_artifacts 空标题必须被 Ajv 拒绝");
});

test("原生 Gemini 首包流事件确认视觉帧回执与 200 状态，且首试 503 重试 200 不丢待确认帧", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "frame-gemini-visual-receipt-"));
  const skillsRoot = path.join(dir, "skills");
  mkdirSync(skillsRoot, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let callCount = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    callCount += 1;
    if (callCount === 1) {
      return sseResponse([
        {
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ functionCall: { id: "fc-vis-1", name: "read_artifact", args: { time: 1500 } } }],
              },
              finishReason: "STOP",
            },
          ],
        },
      ]);
    }
    // 原生 Gemini SDK 在 HTTP 200 SSE 下不回调 onResponse/onStreamEvent，靠首个助手流事件补齐 200 确认。
    return sseResponse([
      {
        candidates: [
          {
            content: { role: "model", parts: [{ text: "已确认视频第 1.5 秒画面。" }] },
            finishReason: "STOP",
          },
        ],
      },
    ]);
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const binding: ModelBinding = {
    providerId: "conn-gemini-vis",
    connectionId: "conn-gemini-vis",
    modelId: "gemini-4-neon",
    configurationRevisionId: "cfg-gemini-vis-1",
  };
  const host = new PiRuntimeHost({
    dataDir: dir,
    skillsRoot,
    textVersions: requested =>
      requested.providerId === binding.providerId
        ? {
            providerId: binding.providerId,
            protocol: "openai-completions",
            baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
            modelId: "gemini-4-neon",
            apiKey: "AIza-synthetic-visual-receipt",
            contextWindowTokens: 1_048_576,
            maxOutputTokens: 8_192,
            thinkingLevel: "off",
          }
        : null,
  });
  await host.init();

  const VALID_PNG_BASE64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const confirmedTimes: number[] = [];
  const providerResponses: number[] = [];
  const readTool: ToolDefinition = {
    name: "read_artifact",
    label: "Read Artifact",
    description: "返回待确认采样帧",
    parameters: Type.Object({ time: Type.Integer() }),
    execute: async (toolCallId, params, _signal, _update, ctx) => {
      onVisualDelivery(ctx.sessionManager, "req-vis-gemini", toolCallId, frames => {
        for (const frame of frames) if (frame.timeMs != null) confirmedTimes.push(frame.timeMs);
      });
      return {
        content: [
          { type: "text", text: "采样帧已就绪" },
          { type: "image", mimeType: "image/png", data: VALID_PNG_BASE64 },
        ],
        details: {
          visualRequestId: "req-vis-gemini",
          revisionId: "rev-vis-1",
          preparedFrameTimesMs: [(params as { time: number }).time],
        },
      };
    },
  };

  const selection = await host.modelForBinding(binding);
  const { session } = await host.openConversationSession(
    "conv-gemini-vis",
    "s1",
    [readTool],
    ["read_artifact"],
    selection,
    undefined,
    undefined,
    undefined,
    {
      onProviderResponse: status => providerResponses.push(status),
    },
  );
  t.after(() => session.dispose());

  await session.prompt("检查 1.5 秒处的画面");

  assert.deepEqual(confirmedTimes, [1500], "原生 Gemini HTTP 200 SSE 须通过助手流事件确认视觉帧回执");
  assert.deepEqual(receivedVisualRevisionIds(session.sessionManager, "req-vis-gemini"), ["rev-vis-1"]);
  assert.deepEqual(providerResponses, [200, 200], "两次原生 Gemini 200 流应各补记一次 200 状态且无重复");

  // 单元回归：afterResponse(503) 不清空 pending，重试收到 200 后 finish(true) 仍能完整确认视觉回执。
  const visuals = new PiVisualDelivery();
  const retryConfirmed: number[] = [];
  visuals.confirmations.set("tc-retry-1", frames => {
    for (const frame of frames) if (frame.timeMs != null) retryConfirmed.push(frame.timeMs);
  });
  visuals.project([
    { role: "assistant", content: [] },
    {
      role: "toolResult",
      toolName: "read_artifact",
      toolCallId: "tc-retry-1",
      isError: false,
      details: { visualRequestId: "req-retry-503", revisionId: "rev-retry-1", preparedFrameTimesMs: [1500] },
      content: [{ type: "image", mimeType: "image/png", data: VALID_PNG_BASE64 }],
    },
  ]);
  visuals.beforeRequest({
    contents: [
      {
        role: "user",
        parts: [{ functionResponse: { parts: [{ inlineData: { mimeType: "image/png", data: VALID_PNG_BASE64 } }] } }],
      },
    ],
  });
  visuals.afterResponse(503);
  assert.deepEqual(visuals.revisions("req-retry-503"), [], "503 不得提前确认");
  visuals.afterResponse(200);
  visuals.finish(true);
  assert.deepEqual(retryConfirmed, [1500], "503 后重试 200 仍应保留 pending 并完成回调确认");
  assert.deepEqual(visuals.revisions("req-retry-503"), ["rev-retry-1"]);
});
