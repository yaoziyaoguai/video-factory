import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import { getRequestRow } from "../src/server/agent/conversation-store.js";
import { classifyProviderFailure } from "../src/server/agent/executor.js";
import { connectedTextModels } from "../src/server/agent/provider-connections.js";
import { defaultTextBindingOf, initializeTextModelSettings, textRegistrationOf } from "../src/server/agent/text-model-settings.js";
import {
  activeCooldownForRoute,
  assessDbConversationOutboundRisk,
  assessLivePiBranchOutboundRisk,
  listActiveTextRoutes,
  readRequestFailoverPlan,
  recordRequestFailoverSwitch,
  recordRouteCooldown,
} from "../src/server/agent/text-failover.js";
import { formatTurnDiagnostic, NativeTurnTiming, readTurnDiagnosticRecord } from "../src/server/agent/turn-diagnostics.js";
import type { ConnectionModel, MessageInput, ModelBinding, ProviderConnection } from "../src/shared/agent/generated/contracts.js";

const DEFAULT_SKILLS_ROOT = path.resolve(import.meta.dirname, "../skills");

type MockHandler = (ctx: {
  ordinal: number;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
  res: http.ServerResponse;
}) => void | Promise<void>;

interface FakeUpstream {
  name: string;
  baseUrl: string;
  calls: Array<{ ordinal: number; url: string; body: Record<string, unknown> }>;
  errors: unknown[];
  setHandler: (next: MockHandler) => void;
  close: () => Promise<void>;
}

async function startFakeUpstream(name: string, initial: MockHandler): Promise<FakeUpstream> {
  let handler = initial;
  const calls: Array<{ ordinal: number; url: string; body: Record<string, unknown> }> = [];
  const errors: unknown[] = [];
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      void Promise.resolve().then(async () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const ordinal = calls.length + 1;
        calls.push({ ordinal, url: req.url ?? "/", body });
        await handler({ ordinal, url: req.url ?? "/", headers: req.headers, body, res });
      }).catch(err => {
        errors.push(err);
        if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain", connection: "close" });
        if (!res.writableEnded) res.end(err instanceof Error ? err.message : String(err));
      });
    });
  });
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    name,
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    errors,
    setHandler: next => { handler = next; },
    close: () => new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections?.();
      for (const socket of sockets) socket.destroy();
    }),
  };
}

function writeResponsesTextSse(res: http.ServerResponse, text: string, id = "resp_ok"): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const frames: Array<[string, Record<string, unknown>]> = [
    ["response.created", { response: { id } }],
    ["response.output_item.added", { output_index: 0, item: { type: "message", role: "assistant", content: [] } }],
    ["response.output_text.delta", { output_index: 0, content_index: 0, delta: text }],
    ["response.output_item.done", { output_index: 0, item: { type: "message", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] } }],
    ["response.completed", { response: { id, status: "completed", usage: { input_tokens: 80, output_tokens: 20 } } }],
  ];
  for (const [type, data] of frames) {
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  }
  res.end();
}

function writeChatCompletionsTextSse(res: http.ServerResponse, model: string, text: string): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const id = `chatcmpl_${randomUUID().slice(0, 8)}`;
  const chunks = [
    { id, object: "chat.completion.chunk", created: 1700000000, model, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
    { id, object: "chat.completion.chunk", created: 1700000000, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 60, completion_tokens: 18, total_tokens: 78 } },
  ];
  for (const chunk of chunks) {
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }
  res.write("data: [DONE]\n\n");
  res.end();
}

function writeChatCompletionsToolCallSse(
  res: http.ServerResponse,
  model: string,
  calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const id = `chatcmpl_${randomUUID().slice(0, 8)}`;
  const toolCalls = calls.map((call, index) => ({
    index,
    id: call.id,
    type: "function",
    function: { name: call.name, arguments: JSON.stringify(call.args) },
  }));
  const chunks = [
    { id, object: "chat.completion.chunk", created: 1700000000, model, choices: [{ index: 0, delta: { role: "assistant", content: null, tool_calls: toolCalls }, finish_reason: null }] },
    { id, object: "chat.completion.chunk", created: 1700000000, model, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 75, completion_tokens: 24, total_tokens: 99 } },
  ];
  for (const chunk of chunks) {
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }
  res.write("data: [DONE]\n\n");
  res.end();
}

function writeJsonError(res: http.ServerResponse, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function textModel(id: string, modelId: string, name: string, options: Partial<ConnectionModel> = {}): ConnectionModel {
  return {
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
  };
}

function providerConn(
  id: string,
  name: string,
  protocol: ProviderConnection["protocol"],
  baseUrl: string,
  models: ConnectionModel[],
  options: Partial<ProviderConnection> = {},
): ProviderConnection {
  return {
    id,
    name,
    protocol,
    baseUrl,
    enabled: true,
    credentialConfigured: true,
    apiKey: `sk-test-${id}-${randomUUID().slice(0, 8)}`,
    models,
    ...options,
  };
}

function chatMessage(text: string, extra: Partial<MessageInput> = {}): MessageInput {
  return {
    commandId: randomUUID(),
    text,
    mode: "new",
    target: null,
    skillId: null,
    proposalRef: null,
    steerRequestId: null,
    ...extra,
  };
}

async function waitTerminal(runtime: AgentRuntime, ownerId: string, requestId: string, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = getRequestRow(runtime.database, ownerId, requestId);
    if (row && row.state !== "queued" && row.state !== "running") return row;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error(`request ${requestId} timed out waiting for terminal state`);
}

function noticesFor(runtime: AgentRuntime, requestId: string): string[] {
  return (runtime.database.prepare(
    "SELECT text FROM messages WHERE request_id = ? AND role = 'system_notice' ORDER BY created_seq ASC",
  ).all(requestId) as Array<{ text: string }>).map(row => row.text);
}

function assistantTextFor(runtime: AgentRuntime, requestId: string): string {
  const row = runtime.database.prepare(
    "SELECT text FROM messages WHERE request_id = ? AND role = 'assistant' ORDER BY created_seq DESC LIMIT 1",
  ).get(requestId) as { text: string } | undefined;
  return row?.text ?? "";
}

async function createFailoverWorld(
  t: TestContext,
  routeMap: Map<string, string>,
  options: { transientRetry?: { maxRetries: number; delaysMs: number[] }; startIso?: string } = {},
) {
  const dir = mkdtempSync(path.join(tmpdir(), "frame-s23b-"));
  let nowMs = Date.parse(options.startIso ?? "2026-12-21T10:00:00.000Z");
  const clock = () => new Date(nowMs).toISOString();
  const advanceMs = (deltaMs: number) => { nowMs += deltaMs; };
  const logs: string[] = [];

  const runtime = await createAgentRuntime({
    dataDir: dir,
    skillsRoot: DEFAULT_SKILLS_ROOT,
    providerConnections: true,
    importedSettings: [],
    host: {},
    models: [],
    defaultModelId: "unconfigured",
    clock,
    transientRetry: options.transientRetry ?? { maxRetries: 2, delaysMs: [15, 25] },
    diagnosticLog: line => logs.push(line),
    text: {
      factory: db => {
        initializeTextModelSettings(db, clock);
        return {
          models: () => connectedTextModels(db),
          defaultBinding: () => defaultTextBindingOf(db),
          resolve: (binding: ModelBinding) => {
            const reg = textRegistrationOf(db, binding);
            if (!reg) return null;
            const localUrl = routeMap.get(reg.baseUrl);
            if (!localUrl) {
              throw new Error(`测试禁止访问未映射的线上地址: ${reg.baseUrl}`);
            }
            return { ...reg, baseUrl: localUrl };
          },
        };
      },
    },
  });

  t.after(async () => {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const save = (connection: ProviderConnection) =>
    runtime.service.saveProviderConnection("local-owner", {
      commandId: randomUUID(),
      expectedRevision: runtime.service.readProviderConnections().revision,
      connection,
    });

  return { runtime, clock, advanceMs, logs, save, dir };
}

test("1. 真实 Pi 本地伪 HTTP：A(429)→B(402 跳过整家)→C(200) 一次恢复、每步实际模型与最终模型诊断准确、纯文字与认可纯文稿续分镜粘性留 C", { timeout: 30_000 }, async t => {
  const modelA = "gpt-5.2";
  const modelB1 = "deepseek-chat";
  const modelB2 = "deepseek-reasoner";
  const modelC = "qwen-max-backup";

  const upA = await startFakeUpstream("A", ({ res }) => {
    writeJsonError(res, 429, { error: { message: "Rate limit exceeded", type: "rate_limit_error" } });
  });
  const upB = await startFakeUpstream("B", ({ res }) => {
    writeJsonError(res, 402, { error: { message: "Insufficient balance for account", type: "insufficient_balance" } });
  });
  let cMode: "draft" | "storyboard" = "draft";
  let cDraftStep = 0;
  const upC = await startFakeUpstream("C", ({ body, res }) => {
    const messages = Array.isArray(body.messages) ? body.messages as Array<{ role?: string; content?: unknown }> : [];
    const hasToolResult = messages.some(m => m.role === "tool");
    if (cMode === "draft") {
      cDraftStep += 1;
      if (!hasToolResult && cDraftStep === 1) {
        writeChatCompletionsToolCallSse(res, modelC, [{
          id: "call_start_work_1",
          name: "start_work",
          args: { title: "冬日咖啡宣传短片" },
        }]);
        return;
      }
      if (cDraftStep === 2) {
        // 从上一条 start_work tool result 里取出真实 work.id 交付纯文字脚本审阅组。
        const lastTool = [...messages].reverse().find(m => m.role === "tool");
        const contentText = typeof lastTool?.content === "string"
          ? lastTool.content
          : Array.isArray(lastTool?.content)
            ? lastTool.content.map(part => (part as { text?: string }).text ?? "").join("")
            : "";
        const parsed = contentText ? JSON.parse(contentText) as { id?: string; work?: { id?: string } } : {};
        const workId = parsed.id ?? parsed.work?.id;
        assert.ok(workId, `start_work 应返回有效 workId，实际返回: ${contentText}`);
        writeChatCompletionsToolCallSse(res, modelC, [{
          id: "call_deliver_script_1",
          name: "deliver_artifacts",
          args: {
            items: [{
              mode: "create",
              kind: "script",
              title: "口播脚本初稿",
              content: { format: "markdown", text: "# 口播脚本\n第一句：一杯热拿铁唤醒清晨。" },
            }],
            reviewGroups: [{
              workId,
              group: { mode: "create", key: "script", title: "脚本审阅", nextIntent: "写分镜" },
              items: [{
                item: { mode: "create", key: "script-1", label: "口播脚本初稿", role: "content", required: true },
                itemIndex: 0,
                inputSources: [],
                reviewInputs: [],
                purpose: "draft",
              }],
            }],
          },
        }]);
        return;
      }
      writeChatCompletionsTextSse(res, modelC, "已为你起草并交付《口播脚本初稿》，确认后我可以继续拆解分镜。");
      return;
    }
    writeChatCompletionsTextSse(res, modelC, "分镜表：镜1 特写热拿铁拉花（3秒）；镜2 主播微笑开场口播（5秒）。");
  });
  t.after(async () => {
    await Promise.all([upA.close(), upB.close(), upC.close()]);
  });

  const routeMap = new Map<string, string>([
    ["https://api.openai.com/v1", upA.baseUrl],
    ["https://api.deepseek.com/v1", upB.baseUrl],
    ["https://provider-c.example.test/v1", upC.baseUrl],
  ]);
  const world = await createFailoverWorld(t, routeMap);
  const owner = "local-owner";

  world.save(providerConn("provider-a", "OpenAI 主力", "openai", "https://api.openai.com/v1", [
    textModel("m-a", modelA, "主力模型", { isDefault: true }),
  ]));
  world.save(providerConn("provider-b", "DeepSeek 备选", "openai-chat-completions", "https://api.deepseek.com/v1", [
    textModel("m-b1", modelB1, "DeepSeek 主模"),
    textModel("m-b2", modelB2, "DeepSeek 同家次模"),
  ]));
  world.save(providerConn("provider-c", "通义兜底", "openai-chat-completions", "https://provider-c.example.test/v1", [
    textModel("m-c", modelC, "通义备选"),
  ]));

  const convId = world.runtime.service.createConversation(owner, {
    commandId: randomUUID(),
    title: "S23 B 主流程",
  }).conversation.id;

  // Turn 1：默认对话，A 429(立刻换，不等3次) -> B1 402(跳过 B 整家，不试 B2) -> C 成功并交付纯文字脚本草稿
  const sent1 = await world.runtime.service.sendMessage(owner, convId, chatMessage("帮我写一版冬日咖啡口播脚本并交付草稿"));
  const req1 = await waitTerminal(world.runtime, owner, sent1.receipt.requestId);
  assert.equal(req1.state, "completed");
  assert.equal(req1.model_id, modelC, "最终请求绑定应与实际成功线路 C 一致");
  assert.equal(upA.calls.length, 1, "明确 429 应立即换异域，不等 3 次重试");
  assert.equal(upB.calls.length, 1, "明确 402 余额不足应跳过 B 整家，不尝试同家 B2");
  assert.equal(upC.calls.length, 3, "C 完成 start_work -> deliver_artifacts -> 最终答复");
  assert.match(assistantTextFor(world.runtime, req1.id), /口播脚本初稿/);

  // 默认模型与对话偏好绝不修改
  assert.equal(defaultTextBindingOf(world.runtime.database)?.modelId, modelA);
  const convChoice = world.runtime.database.prepare("SELECT text_model_choice_json FROM conversations WHERE id = ?").pluck().get(convId);
  assert.equal(convChoice, null);

  // 用户可见脱敏系统通知明示实际线路与切换原因，不泄密/URL/内部ID
  const notices1 = noticesFor(world.runtime, req1.id);
  assert.equal(notices1.length, 1);
  assert.match(notices1[0]!, /请求速率限制 HTTP 429/);
  assert.match(notices1[0]!, /供应商 API 余额不足/);
  assert.match(notices1[0]!, new RegExp(`「${modelC}」`));
  assert.match(notices1[0]!, /默认模型与对话偏好未改变/);
  assert.doesNotMatch(notices1[0]!, /sk-test-|https?:\/\/|cfg-|conn-|provider-/);

  // 诊断准确记录 per-call 实际模型与最终模型、安全计时与切换证据
  const diag1 = readTurnDiagnosticRecord(world.runtime.database, req1.id)!;
  assert.ok(diag1);
  assert.equal(diag1.outcome, "completed");
  assert.equal(diag1.model?.modelId, modelC, "顶层 model 必须为最终实际模型 C");
  assert.equal(diag1.upstreamCalls.length, 5);
  assert.deepEqual(
    diag1.upstreamCalls.map(c => c.model?.modelId),
    [modelA, modelB1, modelC, modelC, modelC],
    "per-call model 必须逐次记录真实线路",
  );
  // Pi SDK 1.4.0 中 OpenAI 适配器（@earendil-works/pi-ai dist/api/openai-responses.js:149-154 与
  // openai-completions.js:197-202）在非 2xx HTTP 响应时会先于 options.onResponse 抛出 APIError，
  // 因此 pi-coding-agent sdk.js:232-274 / pi-runtime.ts:386-388 的 after_provider_response 仅对 2xx 触发；
  // 严禁伪造 responseStatus，此处完整断言 SDK 实际可提供的逐次模型、stopReason、分类、耗时、token 与回调状态。
  assert.deepEqual(
    diag1.upstreamCalls.slice(0, 3).map(c => ({
      modelId: c.model?.modelId,
      stopReason: c.stopReason,
      failureCategory: c.failureCategory,
      responseStatus: c.responseStatus,
    })),
    [
      { modelId: modelA, stopReason: "error", failureCategory: "rate_limited", responseStatus: null },
      { modelId: modelB1, stopReason: "error", failureCategory: "quota_exceeded", responseStatus: null },
      { modelId: modelC, stopReason: "toolUse", failureCategory: null, responseStatus: 200 },
    ],
  );
  assert.ok(diag1.upstreamCalls.every(c => c.durationMs >= 0 && c.endOffsetMs >= c.startOffsetMs));
  assert.ok(diag1.upstreamCalls[4]?.tokens && diag1.upstreamCalls[4].tokens.input > 0 && diag1.upstreamCalls[4].tokens.output > 0);
  assert.equal(diag1.routeSwitches?.length, 2);
  assert.deepEqual(
    diag1.routeSwitches?.map(sw => [sw.kind, sw.reason, sw.fromModel?.modelId, sw.toModel.modelId, sw.responseStatus]),
    [
      ["provider_failover", "rate_limited", modelA, modelB1, null],
      ["provider_failover", "balance_exhausted", modelB1, modelC, null],
    ],
  );
  assert.ok(diag1.routeSwitches!.every(sw => sw.switchDurationMs >= 0 && sw.offsetMs >= 0));
  const formatted1 = formatTurnDiagnostic(diag1);
  assert.match(formatted1, /route_switches=2/);
  assert.doesNotMatch(formatted1, /sk-test-|冬日咖啡|热拿铁/);

  // Turn 2：认可该纯文字脚本并继续写分镜（approve_and_continue）-> 必须沿用同一成功线路 C，绝不退回 429 的 A 或 402 的 B！
  cMode = "storyboard";
  const snapshot1 = world.runtime.service.snapshot(owner, convId);
  const work = snapshot1.works[0]!;
  assert.ok(work, "Turn 1 应已创建作品");
  const scriptGroup = work.reviewGroups[0]!;
  assert.ok(scriptGroup, "Turn 1 应已交付脚本审阅组");
  const scriptItem = scriptGroup.items[0]!;
  assert.equal(scriptItem.draft?.kind, "artifact_revision");

  const sent2 = await world.runtime.service.sendMessage(owner, convId, chatMessage("认可脚本，继续写分镜", {
    reviewConfirmation: {
      workId: work.id,
      groupId: scriptGroup.id,
      action: "approve_and_continue",
      items: [{ itemId: scriptItem.id, source: scriptItem.draft! }],
    },
  }));
  const req2 = await waitTerminal(world.runtime, owner, sent2.receipt.requestId);
  assert.equal(req2.state, "completed");
  assert.equal(req2.model_id, modelC, "认可纯文字稿继续分镜必须留在已验证成功的 C");
  assert.equal(upA.calls.length, 1, "Turn 2 应直接规避冷却中的 A，零次再打 429 线路");
  assert.equal(upB.calls.length, 1, "Turn 2 应直接规避冷却中的 B，零次再打 402 线路");
  assert.equal(upC.calls.length, 4, "Turn 2 应直接命中 C");
  assert.match(assistantTextFor(world.runtime, req2.id), /分镜表/);
  const notices2 = noticesFor(world.runtime, req2.id);
  assert.equal(notices2.length, 1);
  assert.match(notices2[0]!, /短期冷却/);
  assert.match(notices2[0]!, new RegExp(`「${modelC}」`));
  const diag2 = readTurnDiagnosticRecord(world.runtime.database, req2.id)!;
  assert.equal(diag2.model?.modelId, modelC);
  assert.equal(diag2.upstreamCalls.length, 1);
  assert.equal(diag2.upstreamCalls[0]?.model?.modelId, modelC);
  assert.equal(diag2.routeSwitches?.[0]?.kind, "cooldown_avoidance");

  // Turn 3：再做一次纯认可（仅 approve，不调用文本模型）+ 普通续聊，验证纯认可不破坏粘性、仍留在 C
  const approveOnly = await world.runtime.service.sendMessage(owner, convId, chatMessage("仅确认认可", {
    reviewConfirmation: {
      workId: work.id,
      groupId: scriptGroup.id,
      action: "approve",
      items: [{ itemId: scriptItem.id, source: scriptItem.draft! }],
    },
  }));
  assert.equal(approveOnly.receipt.state, "completed");
  const sent3 = await world.runtime.service.sendMessage(owner, convId, chatMessage("按认可的脚本把第二镜语气改轻松一点", {
    reviewContext: {
      workId: work.id,
      groupId: scriptGroup.id,
      intent: "continue",
      itemId: scriptItem.id,
      source: scriptItem.draft!,
    },
  }));
  const req3 = await waitTerminal(world.runtime, owner, sent3.receipt.requestId);
  assert.equal(req3.state, "completed");
  assert.equal(req3.model_id, modelC);
  assert.equal(upA.calls.length, 1);
  assert.equal(upC.calls.length, 5);
  assert.deepEqual([...upA.errors, ...upB.errors, ...upC.errors], [], "mock handler 不应发生隐藏异常");
});

test("2. 冷却隔离与恢复：按用户隔离、换 Key 立即恢复、到期恢复、显式成功恢复；无关编辑不误清冷却", { timeout: 30_000 }, async t => {
  const modelA = "gpt-5.2";
  const modelB = "deepseek-chat";
  let aHealthy = false;

  const upA = await startFakeUpstream("A", ({ res }) => {
    if (!aHealthy) {
      writeJsonError(res, 402, { error: { message: "No credits remaining", type: "insufficient_balance" } });
      return;
    }
    writeResponsesTextSse(res, "来自恢复后的 A 的答复");
  });
  const upB = await startFakeUpstream("B", ({ res }) => {
    writeChatCompletionsTextSse(res, modelB, "来自备选 B 的答复");
  });
  t.after(async () => {
    await Promise.all([upA.close(), upB.close()]);
  });

  const routeMap = new Map<string, string>([
    ["https://api.openai.com/v1", upA.baseUrl],
    ["https://api.deepseek.com/v1", upB.baseUrl],
  ]);
  const world = await createFailoverWorld(t, routeMap);
  const user1 = "local-owner";
  const user2 = "user-second";

  const connAInitial = providerConn("provider-a", "OpenAI", "openai", "https://api.openai.com/v1", [
    textModel("m-a", modelA, "主力 A", { isDefault: true }),
  ]);
  world.save(connAInitial);
  world.save(providerConn("provider-b", "DeepSeek", "openai-chat-completions", "https://api.deepseek.com/v1", [
    textModel("m-b", modelB, "备选 B"),
  ]));

  const conv1 = world.runtime.service.createConversation(user1, { commandId: randomUUID(), title: "用户1" }).conversation.id;
  const conv2 = world.runtime.service.createConversation(user2, { commandId: randomUUID(), title: "用户2" }).conversation.id;

  // User1 首次命中 A 402 -> 自动切到 B，A 进入 User1 的 402 域冷却
  const r1 = await waitTerminal(world.runtime, user1, (await world.runtime.service.sendMessage(user1, conv1, chatMessage("写三条标题"))).receipt.requestId);
  assert.equal(r1.state, "completed");
  assert.equal(r1.model_id, modelB);
  assert.equal(upA.calls.length, 1);
  assert.equal(upB.calls.length, 1);

  // 无关编辑（只改显示名，不换 Key）不得误清 A 的冷却
  world.save({
    ...connAInitial,
    apiKey: null,
    models: [textModel("m-a", modelA, "主力 A 改名", { isDefault: true })],
  });
  const r1b = await waitTerminal(world.runtime, user1, (await world.runtime.service.sendMessage(user1, conv1, chatMessage("再来两条"))).receipt.requestId);
  assert.equal(r1b.model_id, modelB, "未换 Key 时 A 仍应保持冷却，不回打 A");
  assert.equal(upA.calls.length, 1);

  // 用户隔离：User2 不受 User1 的冷却影响，直接打默认 A（即使此时 A 已恢复）
  aHealthy = true;
  const rUser2 = await waitTerminal(world.runtime, user2, (await world.runtime.service.sendMessage(user2, conv2, chatMessage("用户2提问"))).receipt.requestId);
  assert.equal(rUser2.model_id, modelA, "不同用户的冷却必须互相隔离");
  assert.equal(upA.calls.length, 2);

  // User1 自身仍受自己的冷却保护，此时仍走 B
  const r1c = await waitTerminal(world.runtime, user1, (await world.runtime.service.sendMessage(user1, conv1, chatMessage("用户1再问"))).receipt.requestId);
  assert.equal(r1c.model_id, modelB);
  assert.equal(upA.calls.length, 2);

  // 恢复方式 1：换 Key 立即恢复（远早于 10 分钟 TTL 到期）
  world.save({
    ...connAInitial,
    apiKey: `sk-rotated-${randomUUID().slice(0, 8)}`,
    models: [textModel("m-a", modelA, "主力 A 改名", { isDefault: true })],
  });
  const rAfterRotate = await waitTerminal(world.runtime, user1, (await world.runtime.service.sendMessage(user1, conv1, chatMessage("换key后测试"))).receipt.requestId);
  assert.equal(rAfterRotate.model_id, modelA, "换 Key 后应立即解除冷却并回到默认 A");
  assert.equal(upA.calls.length, 3);

  // 恢复方式 2：再次触发 A 429 冷却，通过显式单次点名 A 成功立即解除冷却
  aHealthy = false;
  upA.setHandler(({ res }) => {
    if (!aHealthy) {
      writeJsonError(res, 429, { error: { message: "Rate limit exceeded" } });
      return;
    }
    writeResponsesTextSse(res, "A 显式恢复成功");
  });
  const rRate = await waitTerminal(world.runtime, user1, (await world.runtime.service.sendMessage(user1, conv1, chatMessage("再触发一次限流"))).receipt.requestId);
  assert.equal(rRate.model_id, modelB);
  aHealthy = true;
  const rExplicitOk = await waitTerminal(world.runtime, user1, (await world.runtime.service.sendMessage(user1, conv1, chatMessage(`这次用 ${modelA} 写一句测试`))).receipt.requestId);
  assert.equal(rExplicitOk.model_id, modelA, "显式点名 A 应绕过冷却并成功");
  const rAfterSuccess = await waitTerminal(world.runtime, user1, (await world.runtime.service.sendMessage(user1, conv1, chatMessage("继续默认对话"))).receipt.requestId);
  assert.equal(rAfterSuccess.model_id, modelA, "A 成功后应立即清除冷却回到默认 A");

  // 恢复方式 3：再次触发 A 429 冷却，推进时钟超过 60 秒 TTL 到期恢复
  aHealthy = false;
  const rRate2 = await waitTerminal(world.runtime, user1, (await world.runtime.service.sendMessage(user1, conv1, chatMessage("触发到期冷却"))).receipt.requestId);
  assert.equal(rRate2.model_id, modelB);
  aHealthy = true;
  world.advanceMs(65_000);
  const rAfterExpiry = await waitTerminal(world.runtime, user1, (await world.runtime.service.sendMessage(user1, conv1, chatMessage("冷却到期后再发"))).receipt.requestId);
  assert.equal(rAfterExpiry.model_id, modelA, "冷却到期后应自动恢复默认 A");
  assert.deepEqual([...upA.errors, ...upB.errors], [], "mock handler 不应发生隐藏异常");
});

test("3. 全部失败不回环与失败建议同源、quota 429 立即切、使用前复核拒绝事后停用/新增路线", { timeout: 30_000 }, async t => {
  const modelA = "gpt-5.2";
  const modelB = "deepseek-chat";
  const modelC = "qwen-backup";
  const modelD = "added-after-accept";

  let releaseA: (() => void) | null = null;
  let blockAOnce = false;
  const upA = await startFakeUpstream("A", async ({ res }) => {
    if (blockAOnce) {
      blockAOnce = false;
      await new Promise<void>(resolve => { releaseA = resolve; });
    }
    writeJsonError(res, 429, { error: { message: "You exceeded your current quota, limit: 0", type: "insufficient_quota" } });
  });
  const upB = await startFakeUpstream("B", ({ res }) => {
    writeJsonError(res, 402, { error: { message: "Insufficient balance" } });
  });
  let cFails = true;
  const upC = await startFakeUpstream("C", ({ res }) => {
    if (cFails) {
      writeJsonError(res, 429, { error: { message: "Rate limit exceeded" } });
      return;
    }
    writeChatCompletionsTextSse(res, modelC, "C 复核通过成功答复");
  });
  const upD = await startFakeUpstream("D", ({ res }) => {
    writeChatCompletionsTextSse(res, modelD, "不应使用受理后新增的 D");
  });
  t.after(async () => {
    await Promise.all([upA.close(), upB.close(), upC.close(), upD.close()]);
  });

  const routeMap = new Map<string, string>([
    ["https://api.openai.com/v1", upA.baseUrl],
    ["https://api.deepseek.com/v1", upB.baseUrl],
    ["https://provider-c.example.test/v1", upC.baseUrl],
    ["https://provider-d.example.test/v1", upD.baseUrl],
  ]);
  const world = await createFailoverWorld(t, routeMap);
  const owner = "local-owner";

  const connA = providerConn("provider-a", "OpenAI", "openai", "https://api.openai.com/v1", [
    textModel("m-a", modelA, "主力 A", { isDefault: true }),
  ]);
  const connB = providerConn("provider-b", "DeepSeek", "openai-chat-completions", "https://api.deepseek.com/v1", [
    textModel("m-b", modelB, "备选 B"),
  ]);
  const connC = providerConn("provider-c", "通义", "openai-chat-completions", "https://provider-c.example.test/v1", [
    textModel("m-c", modelC, "备选 C"),
  ]);
  world.save(connA);
  world.save(connB);
  world.save(connC);

  const conv1 = world.runtime.service.createConversation(owner, { commandId: randomUUID(), title: "全灭不回环" }).conversation.id;

  // 3A) A(quota 429 立即) -> B(402 立即) -> C(429)，三家全灭：无重复域、不回环、失败通知明确说明已尝试自动切换且不推荐任何已失败/冷却线路
  const rAllFail = await waitTerminal(world.runtime, owner, (await world.runtime.service.sendMessage(owner, conv1, chatMessage("全灭测试"))).receipt.requestId);
  assert.equal(rAllFail.state, "failed");
  assert.equal(upA.calls.length, 1, "quota 429 立即切，不重试");
  assert.equal(upB.calls.length, 1, "402 立即切，不重试");
  assert.ok(upC.calls.length >= 1);
  const failNotices = noticesFor(world.runtime, rAllFail.id);
  assert.equal(failNotices.length, 1);
  assert.match(failNotices[0]!, /已自动尝试其他可用异域文本线路均未成功/);
  assert.doesNotMatch(failNotices[0]!, new RegExp(`${modelA}|${modelB}|${modelC}`), "失败建议不得绕回任何已失败或冷却中的线路");

  // 3B) 冷却到期后测试“使用前复核”：请求受理时池中有 [A, B, C]；在 A 执行期间停用 B 并新增 D -> 仅允许切到原授权且仍有效的 C，绝不调用停用的 B 或事后新增的 D
  world.advanceMs(700_000);
  cFails = false;
  blockAOnce = true;
  const conv2 = world.runtime.service.createConversation(owner, { commandId: randomUUID(), title: "使用前复核" }).conversation.id;
  const sentReverify = await world.runtime.service.sendMessage(owner, conv2, chatMessage("复核测试"));
  // 等待 A 收到请求后，再动态停用 B 并新增 D
  for (let i = 0; i < 200 && !releaseA; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(releaseA, "A 应已收到请求");
  world.save({ ...connB, apiKey: null, enabled: false });
  world.save(providerConn("provider-d", "事后新增", "openai-chat-completions", "https://provider-d.example.test/v1", [
    textModel("m-d", modelD, "事后新增模型"),
  ]));
  const bCallsBefore = upB.calls.length;
  releaseA!();

  const rReverify = await waitTerminal(world.runtime, owner, sentReverify.receipt.requestId);
  assert.equal(rReverify.state, "completed");
  assert.equal(rReverify.model_id, modelC);
  assert.equal(upB.calls.length, bCallsBefore, "事后停用的 B 在使用前复核中必须被跳过");
  assert.equal(upD.calls.length, 0, "受理后新增的 D 不在原授权池内，不得越权调用");
  assert.deepEqual([...upA.errors, ...upB.errors, ...upC.errors, ...upD.errors], [], "mock handler 不应发生隐藏异常");
});

test("4. 显式点名（含点默认同名）、同域无备选保留单供应商瞬态恢复、已有输出/工具/停止/上传/Skill/Pi历史风险均不越权切换", { timeout: 30_000 }, async t => {
  const modelA = "gpt-5.2";
  const modelA2 = "gpt-5.1";
  const modelB = "deepseek-chat";

  let aHandler: MockHandler = ({ res }) => {
    writeJsonError(res, 402, { error: { message: "Insufficient balance" } });
  };
  const upA = await startFakeUpstream("A", ctx => aHandler(ctx));
  const upB = await startFakeUpstream("B", ({ res }) => {
    writeChatCompletionsTextSse(res, modelB, "备选 B 回复");
  });
  t.after(async () => {
    await Promise.all([upA.close(), upB.close()]);
  });

  const routeMap = new Map<string, string>([
    ["https://api.openai.com/v1", upA.baseUrl],
    ["https://api.deepseek.com/v1", upB.baseUrl],
  ]);
  const world = await createFailoverWorld(t, routeMap, { transientRetry: { maxRetries: 2, delaysMs: [10, 15] } });
  const owner = "local-owner";

  // 4A) 同域双连接（api.openai.com 与 api.openai.com:443），无其他域：429 保留单供应商瞬态恢复，不切同域次模
  const connA1 = providerConn("provider-a1", "OpenAI主", "openai", "https://api.openai.com/v1", [
    textModel("m-a1", modelA, "主力 A", { isDefault: true }),
  ]);
  const connA2 = providerConn("provider-a2", "OpenAI同域", "openai-chat-completions", "https://api.openai.com:443/v1", [
    textModel("m-a2", modelA2, "同域次模"),
  ]);
  world.save(connA1);
  world.save(connA2);
  let singleAttempt = 0;
  aHandler = ({ res }) => {
    singleAttempt += 1;
    if (singleAttempt <= 2) {
      writeJsonError(res, 429, { error: { message: "Rate limit exceeded" } });
      return;
    }
    writeResponsesTextSse(res, "单供应商瞬态重试后成功");
  };
  const convSingle = world.runtime.service.createConversation(owner, { commandId: randomUUID(), title: "同域瞬态恢复" }).conversation.id;
  const rSingle = await waitTerminal(world.runtime, owner, (await world.runtime.service.sendMessage(owner, convSingle, chatMessage("单供应商限流恢复"))).receipt.requestId);
  assert.equal(rSingle.state, "completed");
  assert.equal(rSingle.model_id, modelA, "无异域备选时应保留单供应商瞬态恢复，不暗切同域次模");
  assert.equal(singleAttempt, 3);

  // 现在启用异域 B，验证所有禁止自动跨供应商切换的边界条件！
  world.save(providerConn("provider-b", "DeepSeek", "openai-chat-completions", "https://api.deepseek.com/v1", [
    textModel("m-b", modelB, "备选 B"),
  ]));

  // 4B) 显式单次/持续点名默认同名型号：绝不偷换到 B
  aHandler = ({ res }) => writeJsonError(res, 402, { error: { message: "Insufficient balance" } });
  const convExplicit = world.runtime.service.createConversation(owner, { commandId: randomUUID(), title: "显式点默认同名" }).conversation.id;
  const rExpOnce = await waitTerminal(world.runtime, owner, (await world.runtime.service.sendMessage(owner, convExplicit, chatMessage(`这次用 ${modelA} 写一句开场`))).receipt.requestId);
  assert.equal(rExpOnce.state, "failed");
  assert.equal(rExpOnce.model_id, modelA);
  assert.equal(upB.calls.length, 0, "显式单次点名默认同名型号绝不得自动切换");
  assert.equal(readRequestFailoverPlan(world.runtime.database, rExpOnce.id)?.selectionMode, "explicit");

  await world.runtime.service.sendMessage(owner, convExplicit, chatMessage(`后面用 ${modelA}`));
  const rExpPersist = await waitTerminal(world.runtime, owner, (await world.runtime.service.sendMessage(owner, convExplicit, chatMessage("按持续选择继续"))).receipt.requestId);
  assert.equal(rExpPersist.state, "failed");
  assert.equal(upB.calls.length, 0, "显式持续点名默认同名型号绝不得自动切换");

  // 4C) 已有可见文本输出后中途报错：绝不重发到 B
  world.advanceMs(700_000);
  aHandler = ({ res }) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_partial" } })}\n\n`);
    res.write(`event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "message", role: "assistant", content: [] } })}\n\n`);
    res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "已经输出的前半句" })}\n\n`);
    res.write(`event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: { id: "resp_partial", status: "failed", error: { code: "rate_limit_exceeded", message: "429 rate limit mid stream" } } })}\n\n`);
    res.end();
  };
  const convPartial = world.runtime.service.createConversation(owner, { commandId: randomUUID(), title: "已有输出不重发" }).conversation.id;
  const rPartial = await waitTerminal(world.runtime, owner, (await world.runtime.service.sendMessage(owner, convPartial, chatMessage("输出一半失败"))).receipt.requestId);
  assert.equal(rPartial.state, "failed");
  assert.equal(upB.calls.length, 0, "已有流式输出后绝不得自动切到 B 重发");

  // 4D) 已调用工具产生副作用后第二轮遇 402：绝不切到 B 重发
  world.advanceMs(700_000);
  let toolTurnCall = 0;
  aHandler = ({ res }) => {
    toolTurnCall += 1;
    if (toolTurnCall === 1) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const frames: Array<[string, Record<string, unknown>]> = [
        ["response.created", { response: { id: "resp_tool_1" } }],
        ["response.output_item.added", { output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "fc_1", name: "start_work", arguments: "" } }],
        ["response.output_item.done", { output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "fc_1", name: "start_work", arguments: JSON.stringify({ title: "工具副作用测试" }) } }],
        ["response.completed", { response: { id: "resp_tool_1", status: "completed", usage: { input_tokens: 40, output_tokens: 15 } } }],
      ];
      for (const [type, data] of frames) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      res.end();
      return;
    }
    writeJsonError(res, 402, { error: { message: "Insufficient balance" } });
  };
  const convTool = world.runtime.service.createConversation(owner, { commandId: randomUUID(), title: "已有工具不重发" }).conversation.id;
  const rTool = await waitTerminal(world.runtime, owner, (await world.runtime.service.sendMessage(owner, convTool, chatMessage("先建个作品再答复"))).receipt.requestId);
  assert.equal(rTool.state, "failed");
  assert.equal(upB.calls.length, 0, "已执行工具产生副作用后，后续 402 绝不得切换供应商重发");
  assert.equal(world.runtime.service.snapshot(owner, convTool).works.length, 1, "工具只执行一次");

  // 4E) 用户中途停止：绝不切到 B 发请求
  world.advanceMs(700_000);
  const stopGate: { release: (() => void) | null } = { release: null };
  aHandler = async ({ res }) => {
    await new Promise<void>(resolve => { stopGate.release = resolve; });
    if (!res.writableEnded) {
      writeJsonError(res, 429, { error: { message: "Rate limit exceeded" } });
    }
  };
  const convStop = world.runtime.service.createConversation(owner, { commandId: randomUUID(), title: "中途停止不外发" }).conversation.id;
  const sentStop = await world.runtime.service.sendMessage(owner, convStop, chatMessage("准备中途停止"));
  try {
    for (let i = 0; i < 200 && !stopGate.release; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(stopGate.release);
    world.runtime.service.stopRequest(owner, sentStop.receipt.requestId, { commandId: randomUUID() });
  } finally {
    stopGate.release?.();
  }
  const rStop = await waitTerminal(world.runtime, owner, sentStop.receipt.requestId);
  assert.equal(rStop.state, "stopped");
  assert.equal(upB.calls.length, 0, "用户停止后绝不得继续向备选供应商外发");

  // 4F) 指定 Skill 与 含媒体/私密产物的会话：受理期与执行期均不得越权切换
  world.advanceMs(700_000);
  aHandler = ({ res }) => writeJsonError(res, 402, { error: { message: "Insufficient balance" } });
  const skills = world.runtime.service.bootstrap(owner).skills;
  if (skills.length > 0) {
    const convSkill = world.runtime.service.createConversation(owner, { commandId: randomUUID(), title: "Skill不越权" }).conversation.id;
    const rSkill = await waitTerminal(world.runtime, owner, (await world.runtime.service.sendMessage(owner, convSkill, chatMessage("按技能起草", { skillId: skills[0]!.id }))).receipt.requestId);
    assert.equal(rSkill.state, "failed");
    assert.equal(upB.calls.length, 0, "携带 Skill 的请求不得自动跨供应商切换");
  }

  // 含上传/媒体产物历史的会话：即使本轮是纯文字追问，也不得越权切到 B
  const convMedia = world.runtime.service.createConversation(owner, { commandId: randomUUID(), title: "媒体历史不越权" }).conversation.id;
  const now = world.clock();
  world.runtime.database.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES('art-video-1', ?, ?, '私有原片', 'video', NULL, 'rev-video-1', 1, 1, ?, ?)`,
  ).run(convMedia, owner, now, now);
  world.runtime.database.prepare(
    `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, request_id, run_id, digest, content_json, created_at)
     VALUES('rev-video-1', 'art-video-1', 1, NULL, NULL, NULL, 'dig-1', '{"format":"media","blobId":"blob-1","mimeType":"video/mp4"}', ?)`,
  ).run(now);
  const rMediaHist = await waitTerminal(world.runtime, owner, (await world.runtime.service.sendMessage(owner, convMedia, chatMessage("总结刚才的原片"))).receipt.requestId);
  assert.equal(rMediaHist.state, "failed");
  assert.equal(upB.calls.length, 0, "存在私有媒体历史的会话不得自动跨供应商切换");
  assert.deepEqual([...upA.errors, ...upB.errors], [], "mock handler 不应发生隐藏异常");
});

test("5. Pi 有效分支与将投影消息风险检查：放行 deliver_text_draft 纯文稿，拦截图片/私密工具/custom_message/未知投影", { timeout: 15_000 }, () => {
  const makeSession = (branch: unknown[], projectedMessages?: unknown[]): AgentSession => ({
    sessionManager: {
      getBranch: () => branch,
      ...(projectedMessages !== undefined ? { buildSessionProjection: () => ({ messages: projectedMessages }) } : {}),
    },
    agent: { state: { messages: projectedMessages ?? [] } },
  } as unknown as AgentSession);

  // 5A) 纯文字 + deliver_text_draft 交稿历史：允许继续沿用同一成功线路
  const pureTextDraftBranch = [
    { type: "message", message: { role: "user", content: "写一版 30 秒脚本" } },
    {
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "整理结构" },
          { type: "toolCall", id: "tc-1", name: "deliver_text_draft", arguments: { title: "脚本初稿" } },
        ],
      },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "tc-1",
        toolName: "deliver_text_draft",
        content: [{ type: "text", text: '{"ok":true,"artifactId":"art-1"}' }],
      },
    },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "脚本已交付。" }] } },
  ];
  assert.equal(
    assessLivePiBranchOutboundRisk(makeSession(pureTextDraftBranch, pureTextDraftBranch.map(e => e.message))),
    null,
    "deliver_text_draft 纯文字交稿历史必须放行",
  );

  // 5B) 拦截图片块、私密审片工具、媒体 read_artifact、Skill、custom_message（续剪）与无法判断的投影
  const riskyCases: Array<[string, AgentSession]> = [
    ["用户消息含图片块", makeSession([
      { type: "message", message: { role: "user", content: [{ type: "text", text: "看图" }, { type: "image", data: "abc", mimeType: "image/png" }] } },
    ])],
    ["toolResult 含 privateEditMedia", makeSession([
      { type: "message", message: { role: "toolResult", toolName: "read_artifact", details: { privateEditMedia: true }, content: [{ type: "text", text: "已看范围：0-3s" }] } },
    ])],
    ["调用 review_media", makeSession([
      { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tc-2", name: "review_media", arguments: {} }] } },
    ])],
    ["历史携带 /skill:", makeSession([
      { type: "message", message: { role: "user", content: "/skill:flow-video 做一段镜头" } },
    ])],
    ["续剪 custom_message", makeSession([
      { type: "custom_message", customType: "frame_continuation", content: "自动续剪" },
    ])],
    ["投影含 custom 消息", makeSession([], [
      { role: "custom", content: "内联自定义消息" },
    ])],
    ["无前序核验消息的 compaction", makeSession([
      { type: "compaction", summary: "未知来源摘要" },
    ])],
  ];
  for (const [label, session] of riskyCases) {
    assert.notEqual(assessLivePiBranchOutboundRisk(session), null, `${label} 必须被拦截`);
  }
});

test("6. 回调状态码逐次进入 routeSwitches 不延用旧状态，且损坏 JSON 均 fail-closed 不触发误切", { timeout: 30_000 }, async t => {
  // 6A) 真实 Pi 本地伪 HTTP：A 返回 HTTP 200 SSE 欠费帧（触发 onProviderResponse(200)）->
  //     B 返回非 2xx HTTP 429（OpenAI SDK 不触发 onProviderResponse）-> C 返回 HTTP 200 成功。
  //     验证 routeSwitches[0].responseStatus === 200，且 routeSwitches[1].responseStatus === null（绝不延用 200）。
  const modelA = "gpt-5.2";
  const modelB = "deepseek-chat";
  const modelC = "qwen-max-backup";
  const upA = await startFakeUpstream("A-200-sse-balance", ({ res }) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_bal_200" } })}\n\n`);
    res.write(`event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: { id: "resp_bal_200", status: "failed", error: { code: "insufficient_balance", message: "You have no credits remaining." } } })}\n\n`);
    res.end();
  });
  const upB = await startFakeUpstream("B-429-no-hook", ({ res }) => {
    writeJsonError(res, 429, { error: { message: "Rate limit exceeded", type: "rate_limit_error" } });
  });
  const upC = await startFakeUpstream("C-200-ok", ({ res }) => {
    writeChatCompletionsTextSse(res, modelC, "已切到 C 完成答复");
  });
  t.after(async () => {
    await Promise.all([upA.close(), upB.close(), upC.close()]);
  });

  const routeMap = new Map<string, string>([
    ["https://api.openai.com/v1", upA.baseUrl],
    ["https://api.deepseek.com/v1", upB.baseUrl],
    ["https://provider-c.example.test/v1", upC.baseUrl],
  ]);
  const world = await createFailoverWorld(t, routeMap);
  const owner = "local-owner";
  world.save(providerConn("provider-a", "OpenAI", "openai", "https://api.openai.com/v1", [
    textModel("m-a", modelA, "主力 A", { isDefault: true }),
  ]));
  world.save(providerConn("provider-b", "DeepSeek", "openai-chat-completions", "https://api.deepseek.com/v1", [
    textModel("m-b", modelB, "备选 B"),
  ]));
  world.save(providerConn("provider-c", "通义", "openai-chat-completions", "https://provider-c.example.test/v1", [
    textModel("m-c", modelC, "备选 C"),
  ]));

  const convId = world.runtime.service.createConversation(owner, { commandId: randomUUID(), title: "状态码不延用" }).conversation.id;
  const req = await waitTerminal(world.runtime, owner, (await world.runtime.service.sendMessage(owner, convId, chatMessage("检查200欠费切429再切200"))).receipt.requestId);
  assert.equal(req.state, "completed");
  assert.equal(req.model_id, modelC);

  const diag = readTurnDiagnosticRecord(world.runtime.database, req.id)!;
  assert.deepEqual(
    diag.upstreamCalls.map(c => [c.model?.modelId, c.responseStatus, c.failureCategory]),
    [
      [modelA, 200, "quota_exceeded"],
      [modelB, null, "rate_limited"],
      [modelC, 200, null],
    ],
    "A 的 HTTP 200 回调状态绝不得延用到未触发 onResponse 的 B",
  );
  assert.deepEqual(
    diag.routeSwitches?.map(sw => [sw.reason, sw.fromModel?.modelId, sw.toModel.modelId, sw.responseStatus]),
    [
      ["balance_exhausted", modelA, modelB, 200],
      ["rate_limited", modelB, modelC, null],
    ],
  );
  assert.deepEqual([...upA.errors, ...upB.errors, ...upC.errors], []);

  // 6B) NativeTurnTiming 直接验证：当传输层触发 onProviderResponse(429 / 402) 时逐次进入 routeSwitches，
  //     且切换后若下一调用未触发 onProviderResponse 则 lastResponseStatus 立即归 null，绝不延用旧状态。
  const mA = { providerId: "cfg-a", connectionId: "conn-a", modelId: modelA, api: "openai-responses", thinkingLevel: "off" as const };
  const mB = { providerId: "cfg-b", connectionId: "conn-b", modelId: modelB, api: "openai-completions", thinkingLevel: "off" as const };
  const mC = { providerId: "cfg-c", connectionId: "conn-c", modelId: modelC, api: "openai-completions", thinkingLevel: "off" as const };
  const timing = new NativeTurnTiming(0, world.clock, (raw, st) => classifyProviderFailure(raw, st)?.category ?? null);
  timing.setModel(mA);
  timing.startPrompt(0);
  timing.onProviderRequest();
  timing.onProviderResponse(429);
  timing.closeOpenUpstreamOnThrow("Rate limit", false);
  assert.equal(timing.lastResponseStatus, 429);
  timing.recordRouteSwitch({ kind: "provider_failover", reason: "rate_limited", fromModel: mA, toModel: mB, responseStatus: timing.lastResponseStatus, switchDurationMs: 2 });
  assert.equal(timing.lastResponseStatus, null, "recordRouteSwitch 后必须清空旧状态码");

  timing.setModel(mB);
  timing.onProviderRequest();
  timing.onProviderResponse(402);
  timing.closeOpenUpstreamOnThrow("Payment required", false);
  assert.equal(timing.lastResponseStatus, 402);
  timing.recordRouteSwitch({ kind: "provider_failover", reason: "balance_exhausted", fromModel: mB, toModel: mC, responseStatus: timing.lastResponseStatus, switchDurationMs: 3 });
  assert.equal(timing.lastResponseStatus, null, "第二次切换后同样必须清空旧状态码");

  // 模拟切换后第 3 次调用在 onProviderRequest 前直接异常：lastResponseStatus 仍须保持 null（不延用 402）
  timing.setModel(mC);
  timing.closeOpenUpstreamOnThrow("setup failed", false);
  assert.equal(timing.lastResponseStatus, null);
  const built = timing.buildDiagnostic({
    requestId: "req-unit-status",
    conversationId: convId,
    messageId: "msg-unit-status",
    epoch: 1,
    acceptedAt: world.clock(),
    claimedAt: world.clock(),
    finalizedAt: world.clock(),
    finalizedPerfMs: 10,
    turnElapsedMs: 10,
    outcome: "failed",
    abortReason: null,
    finalRawError: "setup failed",
    finalStopReason: "error",
  });
  assert.deepEqual(built.routeSwitches?.map(sw => [sw.reason, sw.responseStatus]), [
    ["rate_limited", 429],
    ["balance_exhausted", 402],
  ]);

  // 6C) 损坏 JSON fail-closed 审计：绝不吞掉损坏 JSON 导致放行或错误切换。
  const db = world.runtime.database;
  const routes = listActiveTextRoutes(db);
  const routeA = routes.find(r => r.modelId === modelA)!;
  const routeB = routes.find(r => r.modelId === modelB)!;

  // (1) 损坏 text_route_cooldowns.domain_revisions_json -> 仍保守保持冷却生效（fail-closed）
  recordRouteCooldown(db, {
    ownerId: owner,
    now: world.clock(),
    domainIdentity: routeA.domainIdentity,
    configurationRevisionId: routeA.configurationRevisionId,
    reason: "balance_exhausted",
    activeRoutes: routes,
  });
  db.prepare("UPDATE text_route_cooldowns SET domain_revisions_json = '{corrupt' WHERE owner_id = ? AND domain_identity = ?")
    .run(owner, routeA.domainIdentity);
  assert.notEqual(
    activeCooldownForRoute(db, owner, routeA, routes, world.clock()),
    null,
    "损坏的域冷却 JSON 必须 fail-closed 维持冷却，绝不放行",
  );

  // (2) 损坏 request_text_failover.authorized_routes_json -> readRequestFailoverPlan 返回 null（禁止切换）
  const origPlanRow = db.prepare("SELECT authorized_routes_json, failover_events_json FROM request_text_failover WHERE request_id = ?")
    .get(req.id) as { authorized_routes_json: string; failover_events_json: string };
  db.prepare("UPDATE request_text_failover SET authorized_routes_json = '{corrupt' WHERE request_id = ?").run(req.id);
  assert.equal(readRequestFailoverPlan(db, req.id), null, "损坏的 authorized_routes_json 必须返回 null 禁止切换");
  db.prepare("UPDATE request_text_failover SET authorized_routes_json = ? WHERE request_id = ?")
    .run(origPlanRow.authorized_routes_json, req.id);

  // (3) 损坏 request_text_failover.failover_events_json -> recordRequestFailoverSwitch 拒绝切换且不改 requests 绑定或覆盖审计
  const beforeReqBinding = db.prepare("SELECT model_binding_json FROM requests WHERE id = ?").pluck().get(req.id);
  db.prepare("UPDATE requests SET state = 'running', execution_epoch = 99 WHERE id = ?").run(req.id);
  db.prepare("UPDATE request_text_failover SET failover_events_json = '{corrupt' WHERE request_id = ?").run(req.id);
  const switchedCorrupt = recordRequestFailoverSwitch(db, world.clock(), {
    requestId: req.id,
    epoch: 99,
    ownerId: owner,
    candidate: routeB,
    nextBinding: routeB.binding,
    event: {
      kind: "provider_failover",
      fromBinding: routeA.binding,
      toBinding: routeB.binding,
      fromDomain: routeA.domainIdentity,
      toDomain: routeB.domainIdentity,
      reason: "rate_limited",
      responseStatus: 429,
      at: world.clock(),
    },
  });
  assert.equal(switchedCorrupt, false, "损坏的 failover_events_json 必须拒绝切换");
  assert.equal(db.prepare("SELECT model_binding_json FROM requests WHERE id = ?").pluck().get(req.id), beforeReqBinding);
  assert.equal(db.prepare("SELECT failover_events_json FROM request_text_failover WHERE request_id = ?").pluck().get(req.id), "{corrupt");

  // (4) 损坏 messages.references_json -> assessDbConversationOutboundRisk 保守拦截（不抛错、不放行）
  const convCorruptMsg = world.runtime.service.createConversation(owner, { commandId: randomUUID(), title: "损坏消息JSON" }).conversation.id;
  db.prepare(
    `INSERT INTO messages(id, conversation_id, owner_id, request_id, role, kind, state, revision, text, target_json, references_json, created_seq, created_at, updated_at)
     VALUES('msg-corrupt-ref', ?, ?, NULL, 'user', 'chat', 'completed', 1, '纯文字', NULL, '{corrupt', 1, ?, ?)`,
  ).run(convCorruptMsg, owner, world.clock(), world.clock());
  assert.notEqual(
    assessDbConversationOutboundRisk(db, owner, convCorruptMsg),
    null,
    "损坏的 references_json 必须 fail-closed 阻断切换",
  );
});

test("7. 流内半截工具参数/草稿（deliver_artifacts 与 deliver_text_draft）中途异常：即便无完整 toolCall 也禁止跨供应商重发", { timeout: 30_000 }, async t => {
  const modelA = "gpt-5.2";
  const modelB = "deepseek-chat";
  let partialToolName: "deliver_artifacts" | "deliver_text_draft" = "deliver_artifacts";

  const upA = await startFakeUpstream("A-partial-toolcall", ({ res }) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const partialArgs = partialToolName === "deliver_artifacts"
      ? '{"items":[{"mode":"create","kind":"script","title":"半截脚本","content":{"format":"markdown","text":"第一段已流出的草稿正文'
      : '{"kind":"script","title":"半截纯文稿","text":"第一段已流出的草稿正文';
    res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_partial_tc" } })}\n\n`);
    res.write(`event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_partial", call_id: "fc_partial", name: partialToolName, arguments: "" } })}\n\n`);
    res.write(`event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 0, delta: partialArgs })}\n\n`);
    res.write(`event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: { id: "resp_partial_tc", status: "failed", error: { code: "insufficient_balance", message: "You have no credits remaining." } } })}\n\n`);
    res.end();
  });
  const upB = await startFakeUpstream("B-never-called", ({ res }) => {
    writeChatCompletionsTextSse(res, modelB, "绝不应跨供应商重发到 B");
  });
  t.after(async () => {
    await Promise.all([upA.close(), upB.close()]);
  });

  const routeMap = new Map<string, string>([
    ["https://api.openai.com/v1", upA.baseUrl],
    ["https://api.deepseek.com/v1", upB.baseUrl],
  ]);
  const world = await createFailoverWorld(t, routeMap);
  const owner = "local-owner";
  world.save(providerConn("provider-a", "OpenAI", "openai", "https://api.openai.com/v1", [
    textModel("m-a", modelA, "主力 A", { isDefault: true }),
  ]));
  world.save(providerConn("provider-b", "DeepSeek", "openai-chat-completions", "https://api.deepseek.com/v1", [
    textModel("m-b", modelB, "备选 B"),
  ]));

  // 7A) deliver_artifacts 半截工具参数（触发 toolcall_start/delta + ArtifactDraftStream 流出草稿）后中途失败：禁止切到 B
  const conv1 = world.runtime.service.createConversation(owner, { commandId: randomUUID(), title: "半截deliver_artifacts" }).conversation.id;
  const r1 = await waitTerminal(world.runtime, owner, (await world.runtime.service.sendMessage(owner, conv1, chatMessage("写脚本并交付草稿"))).receipt.requestId);
  assert.equal(r1.state, "failed");
  assert.equal(r1.model_id, modelA);
  assert.equal(upB.calls.length, 0, "deliver_artifacts 半截工具参数已流出后，绝不得跨供应商重发到 B");

  // 7B) 冷却到期后验证 deliver_text_draft 半截工具参数中途失败：同样禁止切到 B
  world.advanceMs(700_000);
  partialToolName = "deliver_text_draft";
  const conv2 = world.runtime.service.createConversation(owner, { commandId: randomUUID(), title: "半截deliver_text_draft" }).conversation.id;
  const r2 = await waitTerminal(world.runtime, owner, (await world.runtime.service.sendMessage(owner, conv2, chatMessage("写纯文稿并交付草稿"))).receipt.requestId);
  assert.equal(r2.state, "failed");
  assert.equal(r2.model_id, modelA);
  assert.equal(upB.calls.length, 0, "deliver_text_draft 半截工具参数已流出后，绝不得跨供应商重发到 B");
  assert.deepEqual([...upA.errors, ...upB.errors], []);
});

test("8. setModel 生效后抛错且回滚也失败必显式中止不外发；await 期间停用/换Key 最终核验拦截并回滚；日志脱敏", { timeout: 30_000 }, async t => {
  const modelA = "gpt-5.2";
  const modelB = "deepseek-chat";
  const modelC = "sk-suspicious-slug-999"; // 故意用非白名单疑似密钥格式，验证日志绝不泄原值

  const upA = await startFakeUpstream("A-fail-429", ({ res }) => {
    writeJsonError(res, 429, { error: { message: "Rate limit exceeded" } });
  });
  const upB = await startFakeUpstream("B-never-sent", ({ res }) => {
    writeChatCompletionsTextSse(res, modelB, "绝不应向已失活或未落库的 B 外发");
  });
  const upC = await startFakeUpstream("C-ok", ({ res }) => {
    writeChatCompletionsTextSse(res, modelC, "已安全改用 C 完成答复");
  });
  t.after(async () => {
    await Promise.all([upA.close(), upB.close(), upC.close()]);
  });

  const routeMap = new Map<string, string>([
    ["https://api.openai.com/v1", upA.baseUrl],
    ["https://api.deepseek.com/v1", upB.baseUrl],
    ["https://provider-c.example.test/v1", upC.baseUrl],
  ]);
  const world = await createFailoverWorld(t, routeMap);
  const owner = "local-owner";

  const connA = providerConn("provider-a", "OpenAI", "openai", "https://api.openai.com/v1", [
    textModel("m-a", modelA, "主力 A", { isDefault: true }),
  ]);
  const connB = providerConn("provider-b", "DeepSeek", "openai-chat-completions", "https://api.deepseek.com/v1", [
    textModel("m-b", modelB, "备选 B"),
  ]);
  const connC = providerConn("provider-c", "通义", "openai-chat-completions", "https://provider-c.example.test/v1", [
    textModel("m-c", modelC, "备选 C"),
  ]);
  world.save(connA);
  world.save(connB);
  world.save(connC);

  const origApply = world.runtime.host.applySessionModel.bind(world.runtime.host);
  const warnings: string[] = [];
  const onWarning = (w: Error) => { warnings.push(w.message); };
  process.on("warning", onWarning);
  t.after(() => { process.off("warning", onWarning); });

  // 8A) 模拟冷却规避期间：applySessionModel(B) 内部 setModel 已把 session.model 改为 B 后再抛错，
  //     且回滚 applySessionModel(A) 也抛错 -> 必须显式失败退出、绝不按错模型 B 或 A 外发 prompt，并标记失效脏会话。
  const routes = listActiveTextRoutes(world.runtime.database);
  const routeA = routes.find(r => r.modelId === modelA)!;
  recordRouteCooldown(world.runtime.database, {
    ownerId: owner,
    now: world.clock(),
    domainIdentity: routeA.domainIdentity,
    configurationRevisionId: routeA.configurationRevisionId,
    reason: "rate_limited",
    activeRoutes: routes,
  });

  let rollbackAttempts = 0;
  let injectedFailureActive = true;
  world.runtime.host.applySessionModel = async (session, sel) => {
    if (injectedFailureActive) {
      if (sel.model.id === modelB) {
        // 真实执行 setModel 让 session.model 先变更到 B，再模拟后续 setThinkingLevel/overrides 抛错。
        await session.setModel(sel.model, { persist: false });
        assert.equal(session.model?.id, modelB, "应已模拟 setModel 生效到错误模型 B");
        throw new Error("simulated post-setModel failure");
      }
      if (sel.model.id === modelA) {
        rollbackAttempts += 1;
        throw new Error("simulated rollback applySessionModel failure");
      }
    }
    return origApply(session, sel);
  };

  const convRollbackFail = world.runtime.service.createConversation(owner, { commandId: randomUUID(), title: "回滚失败绝不外发" }).conversation.id;
  const rRollbackFail = await waitTerminal(
    world.runtime,
    owner,
    (await world.runtime.service.sendMessage(owner, convRollbackFail, chatMessage("触发切换后回滚失败"))).receipt.requestId,
  );
  assert.equal(rRollbackFail.state, "failed");
  assert.equal(rRollbackFail.model_id, modelA, "未落库切换不得改写请求冻结模型");
  assert.equal(rollbackAttempts, 1, "必须尝试恢复原冻结模型 A");
  assert.equal(upA.calls.length, 0, "回滚失败必须立即中止，绝不得发往 A");
  assert.equal(upB.calls.length, 0, "回滚失败必须立即中止，绝不得按已变更的错模型 B 外发");
  assert.equal(upC.calls.length, 0, "回滚失败必须立即中止，绝不得继续外发");
  assert.match(noticesFor(world.runtime, rRollbackFail.id)[0] ?? "", /未能恢复原冻结线路/);

  // 8B) 恢复 applySessionModel 并在同请求故障切换的 await applySessionModel(B) 期间并发停用 B / 换 Key ->
  //     落库事务最后核验拒绝 B、安全回滚原冻结模型 A，随后跳过 B 改走有效 C；并验证非白名单 modelC 日志已脱敏。
  injectedFailureActive = false;
  world.advanceMs(700_000); // 清除 A 冷却，进入同请求 A(429) -> 尝试 B（await 期间停用 B） -> 改用 C
  let disabledBDuringAwait = false;
  let rollbackOnPersistReject = 0;
  world.runtime.host.applySessionModel = async (session, sel) => {
    await origApply(session, sel);
    if (!disabledBDuringAwait && sel.model.id === modelB) {
      disabledBDuringAwait = true;
      // 模拟 await 期间管理员将 B 停用（或换 Key 导致有效版本失效）。
      world.save({ ...connB, apiKey: null, enabled: false });
    } else if (disabledBDuringAwait && sel.model.id === modelA) {
      rollbackOnPersistReject += 1;
    }
  };

  const convMidRace = world.runtime.service.createConversation(owner, { commandId: randomUUID(), title: "await期间停用B" }).conversation.id;
  const rMidRace = await waitTerminal(
    world.runtime,
    owner,
    (await world.runtime.service.sendMessage(owner, convMidRace, chatMessage("测试 await 期间候选停用"))).receipt.requestId,
  );
  world.runtime.host.applySessionModel = origApply;

  assert.equal(rMidRace.state, "completed");
  assert.equal(rMidRace.model_id, modelC, "停用 B 被落库前核验拦截并回滚后，应安全改用 C 完成");
  assert.equal(disabledBDuringAwait, true);
  assert.equal(rollbackOnPersistReject, 1, "落库前核验拒绝 B 后必须回滚原冻结模型 A");
  assert.equal(upA.calls.length, 1);
  assert.equal(upB.calls.length, 0, "await 期间被停用的 B 绝不得收到任何上游 prompt 请求");
  assert.equal(upC.calls.length, 1);
  const cMessages = Array.isArray(upC.calls[0]?.body.messages)
    ? (upC.calls[0]!.body.messages as Array<{ role?: string }>)
    : [];
  assert.equal(
    cMessages.filter(msg => msg.role === "user").length,
    1,
    "停用 B 回滚并继续切换 C 后，发往 C 的上下文中不得重复出现用户消息",
  );
  assert.ok(
    warnings.every(msg => !msg.includes(modelC)),
    `日志必须复用脱敏函数，不得泄露非白名单 modelId: ${warnings.join(" | ")}`,
  );
  assert.ok(
    warnings.some(msg => msg.includes("跨供应商自动恢复") && msg.includes("备选文本模型")),
    "非白名单 modelId 切换日志应脱敏输出为「备选文本模型」",
  );

  // 8C) 落库事务 recordRequestFailoverSwitch 直接抛错（而非返回 false）：
  //     必须恢复原冻结模型 A、标记会话失效并传播错误中止本回合，绝不按未落库候选 C 外发。
  world.advanceMs(700_000);
  let rollbackOnPersistThrow = 0;
  let switchedToCBeforeThrow = false;
  world.runtime.host.applySessionModel = async (session, sel) => {
    await origApply(session, sel);
    if (!switchedToCBeforeThrow && sel.model.id === modelC) {
      switchedToCBeforeThrow = true;
    } else if (switchedToCBeforeThrow && sel.model.id === modelA) {
      rollbackOnPersistThrow += 1;
    }
  };
  world.runtime.database.exec(`
    CREATE TEMP TRIGGER fail_request_text_failover_update
    BEFORE UPDATE ON request_text_failover
    BEGIN
      SELECT RAISE(ABORT, 'simulated_persist_throw');
    END;
  `);
  let rPersistThrow;
  try {
    const convPersistThrow = world.runtime.service.createConversation(owner, { commandId: randomUUID(), title: "落库抛错回滚并中止" }).conversation.id;
    rPersistThrow = await waitTerminal(
      world.runtime,
      owner,
      (await world.runtime.service.sendMessage(owner, convPersistThrow, chatMessage("触发落库抛错"))).receipt.requestId,
    );
  } finally {
    world.runtime.host.applySessionModel = origApply;
    world.runtime.database.exec("DROP TRIGGER IF EXISTS temp.fail_request_text_failover_update;");
  }
  assert.equal(rPersistThrow.state, "failed", "落库抛错必须传播失败，不得吞异常");
  assert.equal(rPersistThrow.model_id, modelA, "落库抛错事务回滚后，请求冻结模型必须保持原模型 A");
  assert.equal(switchedToCBeforeThrow, true);
  assert.equal(rollbackOnPersistThrow, 1, "落库直接抛错后必须恢复原冻结模型 A");
  assert.equal(upA.calls.length, 2);
  assert.equal(upB.calls.length, 0);
  assert.equal(upC.calls.length, 1, "落库直接抛错后绝不得按未落库候选 C 外发");
  assert.ok(
    warnings.every(msg => !msg.includes(modelC)),
    `落库抛错场景日志亦不得泄露非白名单 modelId: ${warnings.join(" | ")}`,
  );
  assert.deepEqual([...upA.errors, ...upB.errors, ...upC.errors], []);
});

test("9. 纯文字 text_draft 首轮在 429 异域切换与零输出重试回卷后仍仅保留 deliver_text_draft 并正式交付（含无历史与有历史普通回合）", { timeout: 30_000 }, async t => {
  const modelA = "gpt-5.2";
  const modelB = "deepseek-chat";
  const onlineTurn1Prompt =
    "我想做一条关于雨天骑车的小短片。先写两句口播，放到作品里让我审稿。等我认可并继续后，再按这版脚本给我两个分镜，给完分镜就停。这次只做文字，不生成画面、声音或视频。";
  const expectedNarration =
    "雨滴砸在车把上，整条街只剩下轮胎切开积水的声音。别急着躲雨，踩稳这一程，风里都是清醒的味道。";
  const deliverDraftArgs = {
    newWorkTitle: "雨天骑车小短片",
    items: [{
      title: "口播脚本",
      kind: "script",
      text: "1. 雨滴砸在车把上，整条街只剩下轮胎切开积水的声音。\n2. 别急着躲雨，踩稳这一程，风里都是清醒的味道。",
      narrationText: expectedNarration,
    }],
    reviewGroups: [{
      group: { key: "grp_script", title: "口播审稿", nextIntent: "按这版脚本写两个文字分镜" },
      items: [{ itemIndex: 0, key: "item_script", label: "口播脚本", role: "content", required: true, purpose: "draft" }],
    }],
  };
  const declaredToolNamesOf = (body: Record<string, unknown>): string[] =>
    (Array.isArray(body.tools) ? body.tools : []).map(tool => {
      const rec = tool as { name?: unknown; function?: { name?: unknown } };
      return typeof rec.function?.name === "string"
        ? rec.function.name
        : typeof rec.name === "string"
          ? rec.name
          : "";
    });

  let aHandler: MockHandler = ({ res }) => {
    writeJsonError(res, 429, { error: { message: "Rate limit exceeded", type: "rate_limit_error" } });
  };
  let bHandler: MockHandler = ({ res }) => {
    writeChatCompletionsToolCallSse(res, modelB, [{
      id: `call_deliver_${randomUUID().slice(0, 8)}`,
      name: "deliver_text_draft",
      args: deliverDraftArgs,
    }]);
  };
  const upA = await startFakeUpstream("A-text-draft", ctx => aHandler(ctx));
  const upB = await startFakeUpstream("B-text-draft", ctx => bHandler(ctx));
  t.after(async () => {
    await Promise.all([upA.close(), upB.close()]);
  });

  const routeMap = new Map<string, string>([
    ["https://provider-a.example.test/v1", upA.baseUrl],
    ["https://api.deepseek.com/v1", upB.baseUrl],
  ]);
  const world = await createFailoverWorld(t, routeMap, { transientRetry: { maxRetries: 2, delaysMs: [10, 15] } });
  const owner = "local-owner";
  world.save(providerConn("provider-a", "主力文本", "openai-chat-completions", "https://provider-a.example.test/v1", [
    textModel("m-a", modelA, "主力 A", { isDefault: true }),
  ]));
  world.save(providerConn("provider-b", "DeepSeek 备选", "openai-chat-completions", "https://api.deepseek.com/v1", [
    textModel("m-b", modelB, "备选 B"),
  ]));

  const assertDeliveredScriptWork = (convId: string, requestId: string) => {
    const snap = world.runtime.service.snapshot(owner, convId);
    assert.equal(snap.works.length, 1, "应原子创建 1 个纯文字作品");
    const work = snap.works[0]!;
    assert.equal(work.title, "雨天骑车小短片");
    assert.equal(work.reviewGroups.length, 1);
    const item = work.reviewGroups[0]!.items[0]!;
    assert.equal(item.approved, null, "交付草稿不得自动认可");
    assert.equal(item.draft?.kind, "artifact_revision");
    const rev = world.runtime.service.readRevision(owner, item.draft.artifactId, item.draft.revisionId);
    assert.equal(rev.content.format, "markdown");
    if (rev.content.format === "markdown") {
      assert.equal(rev.content.narrationText, expectedNarration, "正式交付的逐字口播不得丢稿");
    }
    assert.match(assistantTextFor(world.runtime, requestId), /雨天骑车小短片.*口播脚本.*v1/);
  };

  // 9A) 无历史首轮 text_draft：A 触发 429 -> 回卷并自动切到 B -> B 必须仅收到 deliver_text_draft 且 1 轮完成正式交付
  const convFreshFailover = world.runtime.service.createConversation(owner, { commandId: randomUUID(), title: "无历史429切换" }).conversation.id;
  const rFreshFailover = await waitTerminal(
    world.runtime,
    owner,
    (await world.runtime.service.sendMessage(owner, convFreshFailover, chatMessage(onlineTurn1Prompt))).receipt.requestId,
  );
  assert.equal(rFreshFailover.state, "completed");
  assert.equal(rFreshFailover.model_id, modelB);
  assert.equal(upA.calls.length, 1);
  assert.equal(upB.calls.length, 1, "deliver_text_draft 确定性快收尾后不应发二次模型往返");
  assert.deepEqual(declaredToolNamesOf(upA.calls[0]!.body), ["deliver_text_draft"]);
  assert.deepEqual(
    declaredToolNamesOf(upB.calls[0]!.body),
    ["deliver_text_draft"],
    "无历史首轮 429 回卷切到 B 后仍须仅保留 deliver_text_draft，绝不可退回普通全量工具集",
  );
  assertDeliveredScriptWork(convFreshFailover, rFreshFailover.id);
  assert.match(noticesFor(world.runtime, rFreshFailover.id)[0] ?? "", new RegExp(`「${modelB}」`));

  // 9B) 有历史无风险普通文本回合（历史 system 含普通工具集）-> 次轮 text_draft 触发 A 429 切 B：仍仅保留 deliver_text_draft 并正式交付
  world.advanceMs(700_000);
  const convWithNormalHistory = world.runtime.service.createConversation(owner, { commandId: randomUUID(), title: "有历史普通回合429切换" }).conversation.id;
  const aCallsBefore9B = upA.calls.length;
  const bCallsBefore9B = upB.calls.length;
  aHandler = ({ ordinal, res }) => {
    if (ordinal === aCallsBefore9B + 1) {
      writeChatCompletionsTextSse(res, modelA, "好的，雨天骑车确实很有氛围感。");
      return;
    }
    writeJsonError(res, 429, { error: { message: "Rate limit exceeded", type: "rate_limit_error" } });
  };
  const rNormalHistory = await waitTerminal(
    world.runtime,
    owner,
    (await world.runtime.service.sendMessage(owner, convWithNormalHistory, chatMessage("你好，先随便聊聊雨天氛围，暂时不用建作品。"))).receipt.requestId,
  );
  assert.equal(rNormalHistory.state, "completed");
  const normalTurnTools = declaredToolNamesOf(upA.calls[aCallsBefore9B]!.body);
  assert.ok(normalTurnTools.includes("start_work") && normalTurnTools.includes("deliver_artifacts"), "历史普通回合应声明普通工具集");
  assert.equal(normalTurnTools.includes("deliver_text_draft"), false, "历史普通回合不得暴露窄交付工具");

  const rHistoryFailover = await waitTerminal(
    world.runtime,
    owner,
    (await world.runtime.service.sendMessage(owner, convWithNormalHistory, chatMessage(onlineTurn1Prompt))).receipt.requestId,
  );
  assert.equal(rHistoryFailover.state, "completed");
  assert.equal(rHistoryFailover.model_id, modelB);
  assert.equal(upA.calls.length, aCallsBefore9B + 2);
  assert.equal(upB.calls.length, bCallsBefore9B + 1);
  assert.deepEqual(declaredToolNamesOf(upA.calls[aCallsBefore9B + 1]!.body), ["deliver_text_draft"]);
  assert.deepEqual(
    declaredToolNamesOf(upB.calls[bCallsBefore9B]!.body),
    ["deliver_text_draft"],
    "有历史普通工具回合时 429 回卷切到 B 后也必须仅保留 deliver_text_draft",
  );
  assertDeliveredScriptWork(convWithNormalHistory, rHistoryFailover.id);

  // 9C) 零输出瞬时重试（A 首跳 HTTP 503 触发 pre_output_retry 回卷 -> A 重试 200）：无历史首轮重试后同样仅保留 deliver_text_draft 并正式交付
  world.advanceMs(700_000);
  const convFreshRetry = world.runtime.service.createConversation(owner, { commandId: randomUUID(), title: "无历史零输出重试" }).conversation.id;
  const aCallsBefore9C = upA.calls.length;
  const bCallsBefore9C = upB.calls.length;
  aHandler = ({ ordinal, res }) => {
    if (ordinal === aCallsBefore9C + 1) {
      writeJsonError(res, 503, { error: { message: "Service temporarily unavailable" } });
      return;
    }
    writeChatCompletionsToolCallSse(res, modelA, [{
      id: `call_retry_deliver_${randomUUID().slice(0, 8)}`,
      name: "deliver_text_draft",
      args: deliverDraftArgs,
    }]);
  };
  const rFreshRetry = await waitTerminal(
    world.runtime,
    owner,
    (await world.runtime.service.sendMessage(owner, convFreshRetry, chatMessage(onlineTurn1Prompt))).receipt.requestId,
  );
  assert.equal(rFreshRetry.state, "completed");
  assert.equal(rFreshRetry.model_id, modelA);
  assert.equal(upA.calls.length, aCallsBefore9C + 2, "503 首次零输出应在原线路回卷重试一次并完成交付");
  assert.equal(upB.calls.length, bCallsBefore9C, "未耗尽 5xx 同线路瞬态重试前不应切到 B");
  assert.deepEqual(declaredToolNamesOf(upA.calls[aCallsBefore9C]!.body), ["deliver_text_draft"]);
  assert.deepEqual(
    declaredToolNamesOf(upA.calls[aCallsBefore9C + 1]!.body),
    ["deliver_text_draft"],
    "无历史首轮零输出回卷重试后仍须仅保留 deliver_text_draft，绝不可退回普通全量工具集",
  );
  assertDeliveredScriptWork(convFreshRetry, rFreshRetry.id);
  assert.deepEqual([...upA.errors, ...upB.errors], [], "mock handler 不应发生隐藏异常");
});
