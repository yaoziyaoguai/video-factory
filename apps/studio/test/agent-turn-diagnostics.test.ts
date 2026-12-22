import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { assembleOfflineAgent } from "../src/server/agent/offline.js";
import type { FastifyInstance } from "fastify";
import { buildFrameApp } from "../src/server/agent/app.js";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import type { AgentDatabase } from "../src/server/agent/db.js";
import type { TransientRetryPolicy } from "../src/server/agent/executor.js";
import { defaultTextBindingOf, initializeTextModelSettings, textModelsView, textRegistrationOf } from "../src/server/agent/text-model-settings.js";
import { formatTurnDiagnostic, NativeTurnTiming, parseClientFirstDisplayTiming, readTurnDiagnosticRecord, turnDiagnostics, type ClientFirstDisplayTiming, type TurnDiagnostic, type TurnDiagnosticEvent } from "../src/server/agent/turn-diagnostics.js";
import type { AgentClock } from "../src/server/agent/util.js";
import type { ConnectionModel, ProviderConnection, ThinkingLevel } from "../src/shared/agent/generated/contracts.js";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type SseEvent = readonly [type: string, data: Record<string, unknown>];

const sseFrame = ([type, data]: SseEvent): string =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

function textEvents(
  chunks: readonly string[],
  options: {
    id?: string;
    thinking?: string;
    usage?: { input_tokens: number; output_tokens: number };
  } = {},
): SseEvent[] {
  const id = options.id ?? "resp_diag";
  const fullText = chunks.join("");
  const events: SseEvent[] = [["response.created", { response: { id } }]];
  let outIndex = 0;
  if (options.thinking) {
    events.push(
      ["response.output_item.added", { output_index: outIndex, item: { type: "reasoning", id: "rs_diag", summary: [] } }],
      ["response.reasoning_summary_part.added", { output_index: outIndex, summary_index: 0, part: { type: "summary_text", text: "" } }],
      ["response.reasoning_summary_text.delta", { output_index: outIndex, summary_index: 0, delta: options.thinking }],
      ["response.reasoning_summary_part.done", { output_index: outIndex, summary_index: 0, part: { type: "summary_text", text: options.thinking } }],
      ["response.output_item.done", { output_index: outIndex, item: { type: "reasoning", id: "rs_diag", summary: [{ type: "summary_text", text: options.thinking }] } }],
    );
    outIndex += 1;
  }
  events.push(["response.output_item.added", { output_index: outIndex, item: { type: "message", role: "assistant", content: [] } }]);
  for (const chunk of chunks) {
    events.push(["response.output_text.delta", { output_index: outIndex, content_index: 0, delta: chunk }]);
  }
  events.push(
    ["response.output_item.done", { output_index: outIndex, item: { type: "message", role: "assistant", content: [{ type: "output_text", text: fullText, annotations: [] }] } }],
    ["response.completed", { response: { id, status: "completed", usage: options.usage ?? { input_tokens: 120, output_tokens: 32 } } }],
  );
  return events;
}

function functionCallEvents(
  callId: string,
  name: string,
  args: Record<string, unknown>,
  usage = { input_tokens: 140, output_tokens: 18 },
): SseEvent[] {
  return [
    ["response.created", { response: { id: `resp_${callId}` } }],
    ["response.output_item.added", { output_index: 0, item: { type: "function_call", id: `fc_${callId}`, call_id: callId, name, arguments: "" } }],
    ["response.output_item.done", { output_index: 0, item: { type: "function_call", id: `fc_${callId}`, call_id: callId, name, arguments: JSON.stringify(args) } }],
    ["response.completed", { response: { id: `resp_${callId}`, status: "completed", usage } }],
  ];
}

function malformedCallEvents(id = "resp_malformed"): SseEvent[] {
  return [
    ["response.created", { response: { id } }],
    ["response.failed", {
      response: {
        id,
        status: "failed",
        error: { code: "MALFORMED_FUNCTION_CALL", message: "Provider stopped with: MALFORMED_FUNCTION_CALL" },
      },
    }],
  ];
}

type UpstreamHandler = (ctx: {
  ordinal: number;
  body: Record<string, unknown>;
  response: http.ServerResponse;
}) => void | Promise<void>;

async function startControllableUpstream(handler: UpstreamHandler): Promise<{
  baseUrl: string;
  calls: Array<Record<string, unknown>>;
  close: () => Promise<void>;
}> {
  const calls: Array<Record<string, unknown>> = [];
  const sockets = new Set<net.Socket>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      const parsed = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {};
      calls.push(parsed);
      void Promise.resolve(handler({ ordinal: calls.length, body: parsed, response: res })).catch(error => {
        if (!res.headersSent) res.writeHead(500);
        if (!res.writableEnded) res.end(String(error));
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
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise<void>(resolve => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}

async function reservePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

interface DiagTestWorld {
  baseUrl: string;
  db: AgentDatabase;
  runtime: AgentRuntime;
  logs: string[];
  setActiveOwner: (ownerId: string) => void;
}

async function withDiagnosticApp(
  options: {
    upstreamUrl: string;
    clock?: AgentClock;
    transientRetry?: TransientRetryPolicy;
    enableDiagnosticLog?: boolean;
  },
  run: (world: DiagTestWorld) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-turn-diag-"));
  const port = await reservePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const logs: string[] = [];
  const clock = options.clock ?? (() => new Date().toISOString());
  let currentOwner = "owner-alpha";

  const runtime = await createAgentRuntime({
    providerConnections: true,
    importedSettings: [],
    dataDir: directory,
    skillsRoot: path.resolve(import.meta.dirname, "../skills"),
    host: {},
    models: [],
    defaultModelId: "unconfigured",
    clock,
    ...(options.transientRetry ? { transientRetry: options.transientRetry } : {}),
    ...(options.enableDiagnosticLog !== false ? { diagnosticLog: line => logs.push(line) } : {}),
    text: {
      factory: async (db: AgentDatabase) => {
        initializeTextModelSettings(db, clock);
        return {
          models: () => textModelsView(db),
          defaultBinding: () => defaultTextBindingOf(db),
          resolve: binding => {
            const registration = textRegistrationOf(db, binding);
            return registration ? { ...registration, baseUrl: options.upstreamUrl } : registration;
          },
        };
      },
    },
  });

  const app: FastifyInstance = buildFrameApp({
    agent: {
      service: runtime.service,
      resolveOwner: () => currentOwner,
      uiOrigin: baseUrl,
      localOwnerOnly: true,
    },
  });
  app.addHook("onClose", runtime.close);
  await app.listen({ port, host: "127.0.0.1" });
  try {
    await run({
      baseUrl,
      db: runtime.database,
      runtime,
      logs,
      setActiveOwner: next => { currentOwner = next; },
    });
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
}

let cmdSeq = 0;
const nextCmd = () => `diag-cmd-${++cmdSeq}`;

async function apiJson(
  method: string,
  baseUrl: string,
  urlPath: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {
    ...(method === "GET" || method === "HEAD" ? {} : { origin: baseUrl, "x-video-factory-request": "studio" }),
    ...(body !== undefined ? { "content-type": "application/json" } : {}),
    ...(extraHeaders ?? {}),
  };
  const response = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function configureTextModel(
  baseUrl: string,
  options: {
    connectionId?: string;
    modelId?: string;
    thinkingLevel?: ThinkingLevel;
    apiKey?: string;
    contextWindowTokens?: number;
    maxOutputTokens?: number;
    expectedRevision?: number;
  } = {},
): Promise<string> {
  const contextWindowTokens = options.contextWindowTokens ?? 272_000;
  const maxOutputTokens = options.maxOutputTokens ?? Math.min(16_384, Math.floor(contextWindowTokens / 4));
  const model: ConnectionModel = {
    id: "m-diag",
    kind: "text",
    name: "诊断测试模型",
    modelId: options.modelId ?? "gpt-5.4",
    features: [],
    contextWindowTokens,
    maxOutputTokens,
    enabled: true,
    isDefault: true,
    thinkingLevel: options.thinkingLevel ?? "high",
  };
  const connection: ProviderConnection = {
    id: options.connectionId ?? "conn-openai-diag",
    name: "OpenAI Diag",
    protocol: "openai",
    baseUrl: "https://api.openai.com/v1",
    apiKey: options.apiKey ?? "sk-test-local-only",
    credentialConfigured: true,
    enabled: true,
    models: [model],
  };
  const saved = await apiJson("POST", baseUrl, "/api/agent/v1/settings/model-connections", {
    commandId: nextCmd(),
    expectedRevision: options.expectedRevision ?? 0,
    connection,
  });
  assert.equal(saved.status, 200, `保存模型连接失败: ${JSON.stringify(saved.body)}`);
  const directory = await apiJson("GET", baseUrl, "/api/agent/v1/settings/model-connections");
  const activeConn = (directory.body.connections as Array<{ id: string; enabled: boolean; models: Array<{ kind: string; isDefault: boolean }> }>)
    .find(item => item.enabled && item.models.some(m => m.kind === "text" && m.isDefault))!;
  return activeConn.id;
}

async function waitForTerminalRequest(db: AgentDatabase, requestId: string, timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = db.prepare("SELECT state FROM requests WHERE id = ?").get(requestId) as { state: string } | undefined;
    if (row && row.state !== "queued" && row.state !== "running") return row.state;
    await sleep(20);
  }
  throw new Error(`请求 ${requestId} 超时未进入终态`);
}

describe("慢回复定位与端到端计时诊断 (Task 1 本地可控 HTTP 上游验收)", () => {
  it("(a) T1-1 慢首字（Slow TTFT）：准确区分本地准备快与上游首字慢，完整保留冻结模型与推理档位", async () => {
    let delayMs = 0;
    const upstream = await startControllableUpstream(async ({ response }) => {
      if (delayMs > 0) await sleep(delayMs);
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      response.end(textEvents(["慢首字", "已完成定位。"], { usage: { input_tokens: 512, output_tokens: 24 } }).map(sseFrame).join(""));
    });

    try {
      await withDiagnosticApp({ upstreamUrl: upstream.baseUrl }, async world => {
        await configureTextModel(world.baseUrl, {
          modelId: "gpt-5.4",
          thinkingLevel: "high",
        });
        const frozenBinding = defaultTextBindingOf(world.db)!;
        const conv = await apiJson("POST", world.baseUrl, "/api/agent/v1/conversations", { commandId: nextCmd(), title: "慢首字验收" });
        assert.equal(conv.status, 201);

        // 先执行一次 0ms 预热回合，完成进程内 pi-ai openai-responses.lazy 动态模块首次加载
        const warmup = await apiJson("POST", world.baseUrl, `/api/agent/v1/conversations/${conv.body.id}/messages`, {
          commandId: nextCmd(),
          text: "预热连接",
          target: null,
          skillId: null,
          proposalRef: null,
          mode: "new",
          steerRequestId: null,
        });
        assert.equal(await waitForTerminalRequest(world.db, warmup.body.requestId), "completed");

        delayMs = 370;
        const sent = await apiJson("POST", world.baseUrl, `/api/agent/v1/conversations/${conv.body.id}/messages`, {
          commandId: nextCmd(),
          text: "测试慢首字定位",
          target: null,
          skillId: null,
          proposalRef: null,
          mode: "new",
          steerRequestId: null,
        });
        assert.equal(sent.status, 202);
        const requestId: string = sent.body.requestId;

        const finalState = await waitForTerminalRequest(world.db, requestId);
        assert.equal(finalState, "completed");

        const res = await apiJson("GET", world.baseUrl, `/api/agent/v1/requests/${requestId}/diagnostics`);
        assert.equal(res.status, 200);
        const diag = res.body.diagnostic as TurnDiagnostic;
        const readable = res.body.readable as string;

        assert.equal(diag.requestId, requestId);
        assert.equal(diag.conversationId, conv.body.id);
        assert.equal(diag.outcome, "completed");
        assert.equal(diag.failureCategory, null);
        assert.deepEqual(diag.model, {
          providerId: frozenBinding.providerId,
          connectionId: frozenBinding.connectionId,
          modelId: "gpt-5.4",
          api: "openai-responses",
          thinkingLevel: "high",
        });

        assert.ok(diag.queueMs < 50, `queueMs 应 < 50ms，实际 ${diag.queueMs}ms`);
        assert.ok(diag.prepareMs !== null && diag.prepareMs < 80, `prepareMs 应很短，实际 ${diag.prepareMs}ms`);
        assert.equal(diag.upstreamCalls.length, 1);
        const call = diag.upstreamCalls[0]!;
        assert.equal(call.purpose, "assistant");
        assert.equal(call.attempt, 1);
        assert.equal(call.responseStatus, 200);
        assert.ok(call.startOffsetMs < 50, `before_provider_request 应早于 370ms 延迟记录发起时刻，实际 +${call.startOffsetMs}ms`);
        assert.ok(call.streamStartOffsetMs !== null && call.streamStartOffsetMs >= 350, `响应头到达应在延迟之后，实际 +${call.streamStartOffsetMs}ms`);
        assert.ok(call.firstTextOffsetMs !== null && call.firstTextOffsetMs >= 350, `首字应在延迟之后，实际 +${call.firstTextOffsetMs}ms`);
        assert.deepEqual(call.tokens, { input: 512, output: 24, cacheRead: 0, cacheWrite: 0 });

        assert.ok(diag.firstTextOffsetMs !== null && diag.firstTextOffsetMs >= 350);
        assert.equal(diag.serverTtftMs, diag.queueMs + diag.prepareMs! + diag.firstTextOffsetMs!);
        assert.ok(diag.serverTtftMs! >= 350);
        assert.equal(diag.summary.deltaCount, 2);
        assert.equal(diag.summary.outputChars, "慢首字已完成定位。".length);
        assert.match(readable, /^\[frame\.turn\.diagnostic\] /);
        assert.ok(world.logs.some(line => line.includes(`req=${requestId}`) && line.includes(`model=${frozenBinding.connectionId}/gpt-5.4(api=openai-responses,thinking=high)`)));
      });
    } finally {
      await upstream.close();
    }
  });

  it("(b) T1-2 工具续轮与上下文整理：多轮上游调用与工具耗时单调不重叠，准确区分 assistant 与 compaction", async () => {
    let phase: "tool_turn" | "compaction_seed" = "tool_turn";
    let toolTurnCalls = 0;
    const upstream = await startControllableUpstream(async ({ body, response }) => {
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      if (phase === "tool_turn") {
        toolTurnCalls += 1;
        if (toolTurnCalls === 1) {
          await sleep(30);
          response.end(functionCallEvents("call_t1_2", "start_work", { title: "工具续轮诊断作品" }).map(sseFrame).join(""));
          return;
        }
        await sleep(30);
        response.end(textEvents(["已建立作品，", "可以继续推进脚本。"], { usage: { input_tokens: 340, output_tokens: 19 } }).map(sseFrame).join(""));
        return;
      }
      // 小窗口压缩阶段：回报接近 2048 上限的 usage 且回复超过 keepRecentTokens(512) 估算阈值，触发 Pi 原生自动整理
      const isSummaryPrompt = JSON.stringify(body).includes("<conversation>");
      const text = isSummaryPrompt ? "历史上下文摘要。" : "占位回复，用于把更早的回合推出上下文保留窗口。".repeat(90);
      response.end(textEvents([text], { usage: { input_tokens: 1_900, output_tokens: 120 } }).map(sseFrame).join(""));
    });

    try {
      await withDiagnosticApp({ upstreamUrl: upstream.baseUrl }, async world => {
        await configureTextModel(world.baseUrl, { thinkingLevel: "medium" });
        const conv = await apiJson("POST", world.baseUrl, "/api/agent/v1/conversations", { commandId: nextCmd(), title: "工具续轮" });
        const sent = await apiJson("POST", world.baseUrl, `/api/agent/v1/conversations/${conv.body.id}/messages`, {
          commandId: nextCmd(),
          text: "正式开始做一条视频，命名为工具续轮诊断作品",
          target: null,
          skillId: null,
          proposalRef: null,
          mode: "new",
          steerRequestId: null,
        });
        assert.equal(sent.status, 202);
        const reqId: string = sent.body.requestId;
        assert.equal(await waitForTerminalRequest(world.db, reqId), "completed");

        const res = await apiJson("GET", world.baseUrl, `/api/agent/v1/requests/${reqId}/diagnostics`);
        assert.equal(res.status, 200);
        const diag = res.body.diagnostic as TurnDiagnostic;
        assert.equal(diag.upstreamCalls.length, 2);
        assert.equal(diag.tools.length, 1);

        const [call1, call2] = diag.upstreamCalls as [ TurnDiagnostic["upstreamCalls"][number], TurnDiagnostic["upstreamCalls"][number] ];
        const tool1 = diag.tools[0]!;
        assert.equal(call1.purpose, "assistant");
        assert.equal(call1.stopReason, "toolUse");
        assert.equal(call1.firstTextOffsetMs, null);
        assert.equal(tool1.label, "准备作品");
        assert.equal(tool1.failed, false);
        assert.equal(call2.purpose, "assistant");
        assert.equal(call2.stopReason, "stop");
        assert.ok(call2.firstTextOffsetMs !== null);

        // 时间轴单调不重叠：call1.end <= tool.start <= tool.end <= call2.start
        assert.ok(call1.startOffsetMs <= call1.endOffsetMs);
        assert.ok(call1.endOffsetMs <= tool1.startOffsetMs, `call1.end(${call1.endOffsetMs}) <= tool.start(${tool1.startOffsetMs})`);
        assert.ok(tool1.startOffsetMs <= tool1.endOffsetMs);
        assert.ok(tool1.endOffsetMs <= call2.startOffsetMs, `tool.end(${tool1.endOffsetMs}) <= call2.start(${call2.startOffsetMs})`);
        assert.ok(call2.startOffsetMs <= call2.endOffsetMs);

        // 验证小窗口触发 compaction 时 upstreamCalls 准确标记 purpose="compaction"
        phase = "compaction_seed";
        const currentConn = await apiJson("GET", world.baseUrl, "/api/agent/v1/settings/model-connections");
        const activeTextConn = (currentConn.body.connections as Array<{ id: string; enabled: boolean; models: Array<{ kind: string; isDefault: boolean }> }>)
          .find(item => item.enabled && item.models.some(m => m.kind === "text" && m.isDefault))!;
        await configureTextModel(world.baseUrl, {
          connectionId: activeTextConn.id,
          contextWindowTokens: 2_048,
          maxOutputTokens: 256,
          thinkingLevel: "medium",
          expectedRevision: currentConn.body.revision,
        });
        const compactConv = await apiJson("POST", world.baseUrl, "/api/agent/v1/conversations", { commandId: nextCmd(), title: "整理区分" });
        const compactReqs: string[] = [];
        for (let round = 1; round <= 4; round += 1) {
          const r = await apiJson("POST", world.baseUrl, `/api/agent/v1/conversations/${compactConv.body.id}/messages`, {
            commandId: nextCmd(),
            text: `第 ${round} 轮对话推进压缩`,
            target: null,
            skillId: null,
            proposalRef: null,
            mode: "new",
            steerRequestId: null,
          });
          compactReqs.push(r.body.requestId);
          assert.equal(await waitForTerminalRequest(world.db, r.body.requestId), "completed");
        }
        const compactDiags = await Promise.all(
          compactReqs.map(id => apiJson("GET", world.baseUrl, `/api/agent/v1/requests/${id}/diagnostics`)),
        );
        const sawCompactionCall = compactDiags.some(item =>
          (item.body.diagnostic as TurnDiagnostic).upstreamCalls.some(c => c.purpose === "compaction"),
        );
        assert.ok(sawCompactionCall, "触发自动上下文整理时 upstreamCalls 应记录 purpose='compaction'");
      });
    } finally {
      await upstream.close();
    }
  });

  it("(c) T1-3 瞬时 503 重试与工具后 MALFORMED_FUNCTION_CALL 续跑：独立记录失败/成功调用与退避耗时并输出真实可读诊断", async () => {
    let scenario: "pre_output_503" | "mid_turn_malformed" = "pre_output_503";
    let stepCalls = 0;
    const upstream = await startControllableUpstream(async ({ response }) => {
      stepCalls += 1;
      if (scenario === "pre_output_503") {
        if (stepCalls === 1) {
          response.writeHead(503, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { message: "503 UNAVAILABLE: upstream temporarily overloaded" } }));
          return;
        }
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
        response.end(textEvents(["503 退避重试后成功回复。"]).map(sseFrame).join(""));
        return;
      }

      // mid_turn_malformed: #1 start_work -> #2 MALFORMED_FUNCTION_CALL -> 退避续跑 -> #3 正常流式完成
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      if (stepCalls === 1) {
        await sleep(25);
        response.end(functionCallEvents("call_mfc", "start_work", { title: "中段续跑作品" }, { input_tokens: 410, output_tokens: 28 }).map(sseFrame).join(""));
        return;
      }
      if (stepCalls === 2) {
        await sleep(20);
        response.end(malformedCallEvents("resp_mfc_err").map(sseFrame).join(""));
        return;
      }
      await sleep(25);
      response.end(textEvents(["作品已建立，", "中段异常已无缝续跑完成。"], { usage: { input_tokens: 520, output_tokens: 46 } }).map(sseFrame).join(""));
    });

    try {
      await withDiagnosticApp(
        {
          upstreamUrl: upstream.baseUrl,
          transientRetry: { maxRetries: 2, delaysMs: [70, 140] },
        },
        async world => {
          await configureTextModel(world.baseUrl, {
            connectionId: "conn-retry-diag",
            modelId: "gpt-5.4",
            thinkingLevel: "medium",
          });
          const conv = await apiJson("POST", world.baseUrl, "/api/agent/v1/conversations", { commandId: nextCmd(), title: "重试与续跑诊断" });

          // 1) 首轮零输出 503 自动退避重试
          const sent1 = await apiJson("POST", world.baseUrl, `/api/agent/v1/conversations/${conv.body.id}/messages`, {
            commandId: nextCmd(),
            text: "测试首包 503 重试",
            target: null,
            skillId: null,
            proposalRef: null,
            mode: "new",
            steerRequestId: null,
          });
          const req1: string = sent1.body.requestId;
          assert.equal(await waitForTerminalRequest(world.db, req1), "completed");

          const diag1 = (await apiJson("GET", world.baseUrl, `/api/agent/v1/requests/${req1}/diagnostics`)).body.diagnostic as TurnDiagnostic;
          assert.equal(diag1.outcome, "completed");
          assert.equal(diag1.failureCategory, null);
          assert.equal(diag1.upstreamCalls.length, 2);
          assert.equal(diag1.upstreamCalls[0]!.attempt, 1);
          assert.equal(diag1.upstreamCalls[0]!.stopReason, "error");
          assert.equal(diag1.upstreamCalls[0]!.failureCategory, "upstream_unavailable");
          assert.equal(diag1.upstreamCalls[0]!.tokens, null);
          assert.equal(diag1.upstreamCalls[1]!.attempt, 2);
          assert.equal(diag1.upstreamCalls[1]!.responseStatus, 200);
          assert.equal(diag1.upstreamCalls[1]!.stopReason, "stop");
          assert.equal(diag1.upstreamCalls[1]!.failureCategory, null);

          assert.equal(diag1.retries.length, 1);
          assert.equal(diag1.retries[0]!.kind, "pre_output_retry");
          assert.equal(diag1.retries[0]!.attempt, 1);
          assert.equal(diag1.retries[0]!.maxAttempts, 2);
          assert.equal(diag1.retries[0]!.failureCategory, "upstream_unavailable");
          assert.equal(diag1.retries[0]!.plannedDelayMs, 70);
          assert.ok(diag1.retries[0]!.actualBackoffMs >= 55, `actualBackoffMs 应反映真实等待，实际 ${diag1.retries[0]!.actualBackoffMs}ms`);
          assert.equal(diag1.retries[0]!.completed, true);

          // 核对 P2-3：无工具调用的 attempt=2 成功结束后若同回合因 steer 紧跟新一次 assistant 请求，attempt 必须归位为 1
          const unitTiming = new NativeTurnTiming(0, () => "2026-12-10T00:00:00.000Z", () => "upstream_unavailable");
          unitTiming.startPrompt(0);
          unitTiming.onProviderRequest();
          unitTiming.closeOpenUpstreamOnThrow("503 UNAVAILABLE", false);
          const pending = unitTiming.beginRetry({
            kind: "pre_output_retry",
            attempt: 1,
            maxAttempts: 2,
            failureCategory: "upstream_unavailable",
            plannedDelayMs: 50,
          });
          unitTiming.endRetry(pending, true);
          unitTiming.onProviderRequest();
          unitTiming.observe({
            type: "message_end",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "无工具回复" }],
              stopReason: "stop",
              usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            },
          } as any);
          // 模拟无工具步骤后 steer 触发同回合下一次上游调用
          unitTiming.onProviderRequest();
          unitTiming.observe({
            type: "message_end",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "steer 续轮回复" }],
              stopReason: "stop",
              usage: { input: 15, output: 6, cacheRead: 0, cacheWrite: 0, totalTokens: 21, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            },
          } as any);
          assert.deepEqual(unitTiming.upstreamCalls.map(c => c.attempt), [1, 2, 1]);

          // 2) 工具后 MALFORMED_FUNCTION_CALL 自动续跑
          scenario = "mid_turn_malformed";
          stepCalls = 0;
          const sent2 = await apiJson("POST", world.baseUrl, `/api/agent/v1/conversations/${conv.body.id}/messages`, {
            commandId: nextCmd(),
            text: "开始创建中段续跑作品",
            target: null,
            skillId: null,
            proposalRef: null,
            mode: "new",
            steerRequestId: null,
          });
          const req2: string = sent2.body.requestId;
          assert.equal(await waitForTerminalRequest(world.db, req2), "completed");

          const clientPayload: ClientFirstDisplayTiming = {
            source: "submitted",
            clientTtftMs: 318,
            submitToAckMs: 9,
            ackToFirstDeltaMs: 221,
            streamOpenToFirstDeltaMs: 215,
            deltaToPaintMs: 88,
            firstBatchChars: 6,
          };
          const recorded = await apiJson("POST", world.baseUrl, `/api/agent/v1/requests/${req2}/client-timing`, clientPayload);
          assert.equal(recorded.status, 200);

          const fullRes2 = await apiJson("GET", world.baseUrl, `/api/agent/v1/requests/${req2}/diagnostics`);
          assert.equal(fullRes2.status, 200);
          const diag2 = fullRes2.body.diagnostic as TurnDiagnostic;
          const readable2 = fullRes2.body.readable as string;

          assert.equal(diag2.upstreamCalls.length, 3);
          assert.deepEqual(diag2.upstreamCalls.map(c => [c.attempt, c.stopReason, c.failureCategory]), [
            [1, "toolUse", null],
            [1, "error", "malformed_tool_call"],
            [2, "stop", null],
          ]);
          assert.equal(diag2.tools.length, 1);
          assert.equal(diag2.tools[0]!.label, "准备作品");
          assert.equal(diag2.retries.length, 1);
          assert.equal(diag2.retries[0]!.kind, "mid_turn_continue");
          assert.equal(diag2.retries[0]!.failureCategory, "malformed_tool_call");
          assert.equal(diag2.retries[0]!.plannedDelayMs, 70);
          assert.ok(diag2.retries[0]!.actualBackoffMs >= 55);
          assert.deepEqual(diag2.client, clientPayload);

          const latestLogged = world.logs.filter(line => line.includes(`req=${req2}`)).at(-1);
          assert.equal(latestLogged, `${readable2} record=client_update`);
          // 打印一条真实由本地可控上游测试生成的 [frame.turn.diagnostic] 可读诊断示例
          console.info(readable2);
        },
      );
    } finally {
      await upstream.close();
    }
  });

  it("(d) T1-4 时钟偏斜隔离与 client-timing 先/后到达乱序合并及幂等边界", async t => {
    let releaseFirstTurn: (() => void) | null = null;
    let firstTurnStreamingStarted = false;
    let callIndex = 0;
    const upstream = await startControllableUpstream(async ({ response }) => {
      callIndex += 1;
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      const events = textEvents(["首帧立即到达，", "等待客户端先上报计时。"]);
      if (callIndex === 1) {
        // 先发出首段文本帧，挂起流结尾，模拟浏览器在 finalizeTurn 之前先完成首字渲染并上报 client-timing
        response.write(events.slice(0, 3).map(sseFrame).join(""));
        firstTurnStreamingStarted = true;
        await new Promise<void>(resolve => { releaseFirstTurn = resolve; });
        response.end(events.slice(3).map(sseFrame).join(""));
        return;
      }
      response.end(events.map(sseFrame).join(""));
    });

    // 注入与本机墙钟偏斜 +8 小时（且测试负跳变 clamp >= 0）的受控服务端假时钟
    let baseWallMs = Date.parse("2026-12-11T06:00:00.000Z");
    let stepOffsets = [0, 12, 20, 45, 90, 120, 200, 195, 210, 260]; // 含 200 -> 195 的 -5ms 轻微回拨验证 queueMs clamp >= 0
    let clockReads = 0;
    const skewedClock: AgentClock = () => {
      const offset = stepOffsets[Math.min(clockReads, stepOffsets.length - 1)] ?? (260 + clockReads);
      clockReads += 1;
      return new Date(baseWallMs + offset).toISOString();
    };

    const published: TurnDiagnostic[] = [];
    const onDiag = (ev: unknown) => published.push(ev as TurnDiagnostic);
    turnDiagnostics.subscribe(onDiag);
    t.after(() => turnDiagnostics.unsubscribe(onDiag));

    try {
      await withDiagnosticApp({ upstreamUrl: upstream.baseUrl, clock: skewedClock }, async world => {
        await configureTextModel(world.baseUrl);
        const conv = await apiJson("POST", world.baseUrl, "/api/agent/v1/conversations", { commandId: nextCmd(), title: "时钟隔离与乱序汇合" });

        // 场景 1：client-timing 先于 finalizeTurn 到达
        const sent1 = await apiJson("POST", world.baseUrl, `/api/agent/v1/conversations/${conv.body.id}/messages`, {
          commandId: nextCmd(),
          text: "先到 client-timing",
          target: null,
          skillId: null,
          proposalRef: null,
          mode: "new",
          steerRequestId: null,
        });
        const req1: string = sent1.body.requestId;
        for (let i = 0; i < 200 && !firstTurnStreamingStarted; i += 1) await sleep(15);
        assert.ok(firstTurnStreamingStarted, "首轮流式响应应已开始");

        const earlyClientTiming: ClientFirstDisplayTiming = {
          source: "submitted",
          clientTtftMs: 112,
          submitToAckMs: 7,
          ackToFirstDeltaMs: 19,
          streamOpenToFirstDeltaMs: 16,
          deltaToPaintMs: 86,
          firstBatchChars: 7,
        };
        const earlyPost = await apiJson("POST", world.baseUrl, `/api/agent/v1/requests/${req1}/client-timing`, earlyClientTiming);
        assert.equal(earlyPost.status, 200);
        assert.deepEqual(earlyPost.body, { recorded: true });

        releaseFirstTurn!();
        assert.equal(await waitForTerminalRequest(world.db, req1), "completed");

        const diagRes1 = await apiJson("GET", world.baseUrl, `/api/agent/v1/requests/${req1}/diagnostics`);
        assert.equal(diagRes1.status, 200);
        const diag1 = diagRes1.body.diagnostic as TurnDiagnostic;
        assert.deepEqual(diag1.client, earlyClientTiming);
        assert.ok(diag1.acceptedAt.startsWith("2026-12-11T06:00:"), "绝对时间戳必须统一来自服务端注入 clock()");
        assert.ok(diag1.promptStartedAt?.startsWith("2026-12-11T06:00:"), "promptStartedAt 不得使用裸 new Date()");
        assert.ok(diag1.serverFirstTextAt?.startsWith("2026-12-11T06:00:"), "serverFirstTextAt 不得使用裸 new Date()");
        assert.ok(diag1.turnElapsedMs! < 5_000 && diag1.totalServerMs < 5_000, "单调钟耗时绝不受 +8h 墙钟偏斜污染");
        assert.deepEqual(published.find(d => d.requestId === req1)?.client, earlyClientTiming, "finalizeTurn 发布时已合并先到的 client-timing");

        // 场景 2：finalizeTurn 先完成，重连标签页 client-timing 后到达 + 重复上报幂等不覆盖 + 非法字段拒绝
        baseWallMs = Date.parse("2026-12-10T08:55:00.000Z"); // 模拟 -5 分钟反向偏斜
        stepOffsets = [100, 90, 95, 100, 105]; // claimedAt 早于 acceptedAt 10ms，验证 queueMs clamp >= 0
        clockReads = 0;

        const sent2 = await apiJson("POST", world.baseUrl, `/api/agent/v1/conversations/${conv.body.id}/messages`, {
          commandId: nextCmd(),
          text: "后到重连 client-timing",
          target: null,
          skillId: null,
          proposalRef: null,
          mode: "new",
          steerRequestId: null,
        });
        const req2: string = sent2.body.requestId;
        assert.equal(await waitForTerminalRequest(world.db, req2), "completed");

        const beforeClient = (await apiJson("GET", world.baseUrl, `/api/agent/v1/requests/${req2}/diagnostics`)).body.diagnostic as TurnDiagnostic;
        assert.equal(beforeClient.queueMs, 0, "服务端墙钟回拨时 queueMs 必须 clamp >= 0");
        assert.equal(beforeClient.client, null);

        // 重连场景若带非 null clientTtftMs 必须 400 拒绝
        const badReconnect = await apiJson("POST", world.baseUrl, `/api/agent/v1/requests/${req2}/client-timing`, {
          source: "reconnected",
          clientTtftMs: 120,
          submitToAckMs: null,
          ackToFirstDeltaMs: null,
          streamOpenToFirstDeltaMs: 25,
          deltaToPaintMs: 82,
          firstBatchChars: 7,
        });
        assert.equal(badReconnect.status, 400);

        const logsBeforeLate = world.logs.filter(l => l.includes(`req=${req2}`)).length;
        const validReconnect: ClientFirstDisplayTiming = {
          source: "reconnected",
          clientTtftMs: null,
          submitToAckMs: null,
          ackToFirstDeltaMs: null,
          streamOpenToFirstDeltaMs: 25,
          deltaToPaintMs: 82,
          firstBatchChars: 7,
        };
        const latePost1 = await apiJson("POST", world.baseUrl, `/api/agent/v1/requests/${req2}/client-timing`, validReconnect);
        assert.equal(latePost1.status, 200);
        assert.equal(world.logs.filter(l => l.includes(`req=${req2}`)).length, logsBeforeLate + 1, "首次补齐 client-timing 补打一条完整诊断摘要");

        // 第二次重复上报不同数值：幂等返回 200，绝不覆盖首次观测，也不再刷日志
        const latePost2 = await apiJson("POST", world.baseUrl, `/api/agent/v1/requests/${req2}/client-timing`, {
          ...validReconnect,
          deltaToPaintMs: 999,
        });
        assert.equal(latePost2.status, 200);
        assert.equal(world.logs.filter(l => l.includes(`req=${req2}`)).length, logsBeforeLate + 1);
        const afterClient = (await apiJson("GET", world.baseUrl, `/api/agent/v1/requests/${req2}/diagnostics`)).body.diagnostic as TurnDiagnostic;
        assert.deepEqual(afterClient.client, validReconnect);
      });
    } finally {
      await upstream.close();
    }
  });

  it("(e) T1-5 脱敏哨兵零泄露与跨用户 404 隔离：提示词、steer、回复/思考、工具参数、密钥与上游报错原文绝不入库或入日志", async () => {
    const SENTINELS = {
      apiKey: "sk-diag-secret-sentinel-K8821",
      prompt: "PROMPT_PRIVATE_SENTINEL_U9912",
      steer: "STEER_PRIVATE_SENTINEL_S7711",
      thinking: "THINKING_PRIVATE_SENTINEL_T3310",
      reply: "REPLY_PRIVATE_SENTINEL_R4420",
      toolArg: "TOOL_ARG_PRIVATE_SENTINEL_W5530",
      upstreamErr: "UPSTREAM_RAW_ERR_SENTINEL_E6640",
    } as const;

    let turnCall = 0;
    let call1Entered = false;
    let releaseCall1: (() => void) | null = null;
    const upstream = await startControllableUpstream(async ({ response }) => {
      turnCall += 1;
      if (turnCall === 1) {
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
        const evs = functionCallEvents("call_sec", "start_work", { title: SENTINELS.toolArg });
        response.write(sseFrame(evs[0]!));
        call1Entered = true;
        await new Promise<void>(resolve => { releaseCall1 = resolve; });
        response.end(evs.slice(1).map(sseFrame).join(""));
        return;
      }
      if (turnCall === 2) {
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
        response.end(textEvents([SENTINELS.reply], { thinking: SENTINELS.thinking }).map(sseFrame).join(""));
        return;
      }
      // 第二轮请求直接返回带密钥与私密报错文本的 401
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({
        error: {
          message: `401 UNAUTHENTICATED: invalid key ${SENTINELS.apiKey} detail=${SENTINELS.upstreamErr}`,
        },
      }));
    });

    const warnings: string[] = [];
    const onWarning = (w: Error) => warnings.push(w.message);
    process.on("warning", onWarning);

    try {
      await withDiagnosticApp({ upstreamUrl: upstream.baseUrl }, async world => {
        await configureTextModel(world.baseUrl, { apiKey: SENTINELS.apiKey });
        const conv = await apiJson("POST", world.baseUrl, "/api/agent/v1/conversations", { commandId: nextCmd(), title: "脱敏与权限边界" });

        // 回合 1：含私密提示词、流式期间注入的 steer 文本、工具参数、思考内容与回复正文
        const sent1 = await apiJson("POST", world.baseUrl, `/api/agent/v1/conversations/${conv.body.id}/messages`, {
          commandId: nextCmd(),
          text: `请处理 ${SENTINELS.prompt}`,
          target: null,
          skillId: null,
          proposalRef: null,
          mode: "new",
          steerRequestId: null,
        });
        const req1: string = sent1.body.requestId;
        for (let i = 0; i < 200 && !call1Entered; i += 1) await sleep(15);
        assert.ok(call1Entered);
        const steered = await apiJson("POST", world.baseUrl, `/api/agent/v1/conversations/${conv.body.id}/messages`, {
          commandId: nextCmd(),
          text: `补充指令 ${SENTINELS.steer}`,
          target: null,
          skillId: null,
          proposalRef: null,
          mode: "steer",
          steerRequestId: req1,
        });
        assert.equal(steered.status, 202);
        releaseCall1!();
        assert.equal(await waitForTerminalRequest(world.db, req1), "completed");

        // 回合 2：含私密提示词与带密钥的上游 401 原始错误正文
        const sent2 = await apiJson("POST", world.baseUrl, `/api/agent/v1/conversations/${conv.body.id}/messages`, {
          commandId: nextCmd(),
          text: `再次测试 ${SENTINELS.prompt}`,
          target: null,
          skillId: null,
          proposalRef: null,
          mode: "new",
          steerRequestId: null,
        });
        const req2: string = sent2.body.requestId;
        assert.equal(await waitForTerminalRequest(world.db, req2), "failed");

        const res1 = await apiJson("GET", world.baseUrl, `/api/agent/v1/requests/${req1}/diagnostics`);
        const res2 = await apiJson("GET", world.baseUrl, `/api/agent/v1/requests/${req2}/diagnostics`);
        assert.equal(res1.status, 200);
        assert.equal(res2.status, 200);
        assert.equal((res2.body.diagnostic as TurnDiagnostic).failureCategory, "auth_failed");

        const dbRows = world.db.prepare("SELECT * FROM turn_diagnostics").all();
        const combinedEvidence = JSON.stringify({
          dbRows,
          res1: res1.body,
          res2: res2.body,
          logs: world.logs,
          warnings,
        });

        for (const [name, sentinel] of Object.entries(SENTINELS)) {
          assert.equal(
            combinedEvidence.includes(sentinel),
            false,
            `敏感哨兵 [${name}=${sentinel}] 严禁出现在 turn_diagnostics、/diagnostics、日志或告警中`,
          );
        }

        // 跨用户访问必须一律返回 404 NOT_FOUND，不泄露 requestId 是否存在
        world.setActiveOwner("owner-intruder");
        const crossGet = await apiJson("GET", world.baseUrl, `/api/agent/v1/requests/${req1}/diagnostics`);
        assert.equal(crossGet.status, 404);
        assert.equal(crossGet.body.code, "NOT_FOUND");

        const crossPost = await apiJson("POST", world.baseUrl, `/api/agent/v1/requests/${req1}/client-timing`, {
          source: "reconnected",
          clientTtftMs: null,
          submitToAckMs: null,
          ackToFirstDeltaMs: null,
          streamOpenToFirstDeltaMs: 12,
          deltaToPaintMs: 80,
          firstBatchChars: 4,
        });
        assert.equal(crossPost.status, 404);
        assert.equal(crossPost.body.code, "NOT_FOUND");
      });
    } finally {
      process.off("warning", onWarning);
      await upstream.close();
    }
  });
});

async function toolFirstTurn(t: TestContext, answer: string) {
  const origin = "http://127.0.0.1";
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-tool-first-diag-"));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const runtime = await assembleOfflineAgent({
    dataDir, uiOrigin: origin,
    fauxResponses: [
      fauxAssistantMessage([fauxToolCall("deliver_artifacts", { items: [
        { mode: "create", title: "镜头", kind: "prompt", content: { format: "markdown", text: "晨光。" } },
      ] })]),
      async () => { await gate; return fauxAssistantMessage(answer ? answer : []); },
    ],
  });
  t.after(async () => { release(); await runtime.close(); await rm(dataDir, { recursive: true, force: true }); });
  const { service, app } = runtime;
  const owner = "local-owner";
  const id = service.createConversation(owner, { commandId: nextCmd(), title: "工具先产出" }).conversation.id;
  const { receipt } = await service.sendMessage(owner, id, { commandId: nextCmd(), text: "整理镜头", mode: "new",
    target: null, proposalRef: null, skillId: null, steerRequestId: null });
  const requestId = receipt.requestId;
  const messageId = `msg-${requestId.slice(4)}`;
  const events: TurnDiagnosticEvent[] = [];
  const observe = (item: unknown) => {
    const update = item as TurnDiagnosticEvent;
    if (update.requestId === requestId) events.push(update);
  };
  turnDiagnostics.subscribe(observe);
  t.after(() => turnDiagnostics.unsubscribe(observe));
  await t.waitFor(() => {
    const message = service.readMessage(owner, messageId);
    assert.equal(message.state, "running");
    assert.equal(message.text, "已保存本次成果。");
    assert.equal(message.references.artifacts.length, 1);
  });
  const post = async (sample: ClientFirstDisplayTiming) => {
    const response = await app.inject({ method: "POST", url: `/api/agent/v1/requests/${requestId}/client-timing`,
      headers: { origin, "x-video-factory-request": "studio" }, payload: sample });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { recorded: true });
  };
  const read = async () => {
    const response = await app.inject({ url: `/api/agent/v1/requests/${requestId}/diagnostics` });
    assert.equal(response.statusCode, 200);
    return response.json<{ diagnostic: TurnDiagnostic }>().diagnostic;
  };
  const finish = async () => {
    release();
    assert.equal(await waitForTerminalRequest(runtime.database, requestId), "completed");
  };
  return { events, post, read, finish };
}

const recoveredSample: ClientFirstDisplayTiming = {
  source: "reconnected", clientTtftMs: null, submitToAckMs: null, ackToFirstDeltaMs: null,
  streamOpenToFirstDeltaMs: 10, deltaToPaintMs: 20, firstBatchChars: 8,
};
const submittedSample: ClientFirstDisplayTiming = {
  source: "submitted", clientTtftMs: 100, submitToAckMs: 120, ackToFirstDeltaMs: null,
  streamOpenToFirstDeltaMs: null, deltaToPaintMs: 20, firstBatchChars: 8,
};
const uploadSample = { ...submittedSample, clientTtftMs: 940, attachmentWaitMs: 840 };

it("首字诊断接纳旧负载，仅本页发送记录有界的附件等待", () => {
  assert.deepEqual(parseClientFirstDisplayTiming(submittedSample), submittedSample);
  assert.deepEqual(parseClientFirstDisplayTiming(recoveredSample), recoveredSample);
  assert.deepEqual(parseClientFirstDisplayTiming(uploadSample), uploadSample);
  for (const attachmentWaitMs of [-1, 3_600_001, 1.5, "840", null, uploadSample.clientTtftMs + 1]) {
    assert.throws(() => parseClientFirstDisplayTiming({ ...uploadSample, attachmentWaitMs }), /attachmentWaitMs/);
  }
  assert.throws(() => parseClientFirstDisplayTiming({ ...recoveredSample, attachmentWaitMs: 0 }), /attachmentWaitMs/);
  assert.throws(() => parseClientFirstDisplayTiming({ ...uploadSample, fileName: "附件.mov" }), /未知字段/);
});

for (const serverFirst of [true, false]) {
  it(`双标签恢复样本提升且同级幂等 · ${serverFirst ? "服务端先完成" : "浏览器先上报"}`, async t => {
    const turn = await toolFirstTurn(t, "已保存本次成果。");
    if (serverFirst) await turn.finish();
    await turn.post(recoveredSample);
    await turn.post({ ...recoveredSample, deltaToPaintMs: 900 });
    if (serverFirst) assert.deepEqual((await turn.read()).client, recoveredSample);
    await turn.post(uploadSample);
    if (!serverFirst) await turn.finish();
    await turn.post({ ...submittedSample, clientTtftMs: 999 });
    await turn.post(recoveredSample);
    const diagnostic = await turn.read();
    assert.deepEqual(diagnostic.client, uploadSample);
    assert.match(formatTurnDiagnostic(diagnostic), /attachment_wait=840ms/);
    assert.ok(diagnostic.serverFirstTextAt);
    assert.deepEqual(turn.events.map(event => [event.record, event.client]), serverFirst
      ? [["finalized", null], ["client_update", recoveredSample], ["client_update", uploadSample]]
      : [["finalized", uploadSample]]);
  });
}

it("仅有真实工具交付的终态排除业务占位，早到和晚到的计时都不会产生首字样本", async t => {
  const turn = await toolFirstTurn(t, "");
  await turn.post(submittedSample);
  await turn.finish();
  await turn.post(submittedSample);
  const diagnostic = await turn.read();
  assert.equal(diagnostic.serverFirstTextAt, null);
  assert.equal(diagnostic.client, null);
  assert.equal(diagnostic.summary.toolCallCount, 1);
  assert.deepEqual(turn.events.map(event => [event.record, event.client]), [["finalized", null]]);
});

it("逐次上游记录可见文本最大空窗，忽略空白且不跨工具轮", t => {
  let at = 0;
  t.mock.method(performance, "now", () => at);
  const timing = new NativeTurnTiming(0, () => "2026-12-12T00:00:00.000Z", () => null);
  timing.startPrompt(0);
  const emit = (event: unknown) => timing.observe(event as Parameters<NativeTurnTiming["observe"]>[0]);
  for (const chunks of [[[10," "],[50,"甲"],[60,"乙"],[1560,"丙"]], [[4000,"丁"]]] as const) {
    timing.onProviderRequest();
    emit({ type:"message_start", message:{role:"assistant"} });
    for (const [offset, delta] of chunks) {
      at = offset;
      emit({ type:"message_update", assistantMessageEvent:{type:"text_delta", delta} });
    }
    emit({ type:"message_end", message:{role:"assistant", stopReason:"stop", content:[], usage:{input:0,output:0,cacheRead:0,cacheWrite:0}} });
  }
  assert.deepEqual(timing.upstreamCalls.map(c => [c.firstTextOffsetMs, c.textChunks, c.lastTextOffsetMs, c.longestGapMs, c.gapBeforeChunk]),
    [[50,3,1560,1500,3],[4000,1,4000,null,null]]);
});

it("真实 HTTP 上游：HTTP 200 SSE 欠费帧与 HTTP 402 均归入 quota_exceeded，零重试且诊断与通知脱敏", async () => {
  let callIndex = 0;
  const secretUrl = "https://vendor.example.invalid/billing?token=sk-leak-402";
  const upstream = await startControllableUpstream(({ response }) => {
    callIndex += 1;
    if (callIndex === 1) {
      // 场景 A：HTTP 200 SSE 中返回 stopReason=error 欠费帧（还原真实案例）
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      const events: SseEvent[] = [
        ["response.created", { response: { id: "resp_no_credits" } }],
        ["response.failed", {
          response: {
            id: "resp_no_credits",
            status: "failed",
            error: {
              code: "insufficient_credits",
              message: `You have no credits remaining. Add credits to continue using the API at ${secretUrl}`,
            },
          },
        }],
      ];
      response.end(events.map(sseFrame).join(""));
      return;
    }
    // 场景 B：HTTP 402 搭配简短未知正文，依赖真实 HTTP 响应状态码透传识别
    response.writeHead(402, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: `billing blocked ${secretUrl}` } }));
  });

  try {
    await withDiagnosticApp({ upstreamUrl: upstream.baseUrl, transientRetry: { maxRetries: 2, delaysMs: [10, 10] } }, async world => {
      await configureTextModel(world.baseUrl, { apiKey: "sk-diag-402-key" });
      const conv = await apiJson("POST", world.baseUrl, "/api/agent/v1/conversations", { commandId: nextCmd(), title: "欠费诊断验证" });
      const convId: string = conv.body.id;

      for (const [idx, expectedStatus] of [[1, 200], [2, 402]] as const) {
        const sent = await apiJson("POST", world.baseUrl, `/api/agent/v1/conversations/${convId}/messages`, {
          commandId: nextCmd(),
          text: `第 ${idx} 次触发欠费`,
          target: null,
          skillId: null,
          proposalRef: null,
          mode: "new",
          steerRequestId: null,
        });
        assert.equal(sent.status, 202);
        const reqId: string = sent.body.requestId;
        assert.equal(await waitForTerminalRequest(world.db, reqId), "failed");

        const diagRes = await apiJson("GET", world.baseUrl, `/api/agent/v1/requests/${reqId}/diagnostics`);
        assert.equal(diagRes.status, 200);
        const diag = diagRes.body.diagnostic as TurnDiagnostic;
        assert.equal(diag.failureCategory, "quota_exceeded");
        assert.equal(diag.summary.retryCount, 0);
        assert.equal(diag.upstreamCalls.length, 1);
        if (expectedStatus === 200) {
          assert.equal(diag.upstreamCalls[0]!.responseStatus, 200);
        }
        assert.equal(diag.upstreamCalls[0]!.failureCategory, "quota_exceeded");

        const snapshotRes = await apiJson("GET", world.baseUrl, `/api/agent/v1/conversations/${convId}/snapshot`);
        const items = (snapshotRes.body.messages as { items: Array<{ role: string; text: string; requestId?: string | null }> }).items;
        const notice = items.find(item => item.role === "system_notice" && item.requestId === reqId)?.text ?? "";
        assert.match(notice, /当前供应商 API 余额不足/);
        assert.match(notice, /供应商/);
        assert.match(notice, /余额不足/);
        assert.doesNotMatch(notice, /vendor\.example\.invalid|sk-leak-402|sk-diag-402-key|请稍后重试/);
      }
      assert.equal(upstream.calls.length, 2, "两次欠费均不得自动重试");
      assert.ok(world.logs.every(line => !line.includes("sk-leak-402") && !line.includes("vendor.example.invalid")));
    });
  } finally {
    await upstream.close();
  }

  // 直接验证 NativeTurnTiming 将 responseStatus=402 透传给分类器（即使正文无 "402" 或欠费词）
  const { classifyProviderFailure } = await import("../src/server/agent/executor.js");
  const timing = new NativeTurnTiming(0, () => "2026-12-17T08:00:00.000Z", (raw, status) => classifyProviderFailure(raw, status)?.category ?? null);
  timing.startPrompt(0);
  timing.onProviderRequest();
  timing.onProviderResponse(402);
  timing.closeOpenUpstreamOnThrow("Request failed", false);
  const diag402 = timing.buildDiagnostic({
    requestId: "req-402",
    conversationId: "cnv-402",
    messageId: "msg-402",
    epoch: 1,
    acceptedAt: "2026-12-17T08:00:00.000Z",
    claimedAt: "2026-12-17T08:00:00.000Z",
    finalizedAt: "2026-12-17T08:00:01.000Z",
    finalizedPerfMs: 1000,
    turnElapsedMs: 1000,
    outcome: "failed",
    abortReason: null,
    finalRawError: "Request failed",
    finalStopReason: "error",
  });
  assert.equal(diag402.upstreamCalls[0]!.responseStatus, 402);
  assert.equal(diag402.upstreamCalls[0]!.failureCategory, "quota_exceeded");
  assert.equal(diag402.failureCategory, "quota_exceeded");
});

it("B1 区分上游响应钩子延迟、首个内容事件(toolcall/thinking/text)与文本首字，无信号留空，覆盖工具先行、断流与重试", async t => {
  // 1) 真实 HTTP 上游：场景 A 工具先行 + 思考先于正文；场景 B 首包 200 后无内容断流触发前置重试
  let callIndex = 0;
  const upstream = await startControllableUpstream(async ({ response }) => {
    callIndex += 1;
    if (callIndex === 1) {
      // 工具先行：延迟 80ms 发 HTTP 200 响应头，再延迟 60ms 发 toolcall，无可见正文
      await sleep(80);
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      response.flushHeaders();
      await sleep(60);
      for (const ev of functionCallEvents("call_b1_1", "start_work", { title: "B1测试作品" })) {
        response.write(sseFrame(ev));
      }
      response.end();
      return;
    }
    if (callIndex === 2) {
      // 工具后第二轮：延迟 50ms 发响应头，立即发 thinking，再延迟 120ms 才发可见正文
      await sleep(50);
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      response.flushHeaders();
      response.write(sseFrame(["response.created", { response: { id: "resp_b1_2" } }]));
      response.write(sseFrame(["response.output_item.added", { output_index: 0, item: { type: "reasoning", id: "rs_b1", summary: [] } }]));
      response.write(sseFrame(["response.reasoning_summary_part.added", { output_index: 0, summary_index: 0, part: { type: "summary_text", text: "" } }]));
      response.write(sseFrame(["response.reasoning_summary_text.delta", { output_index: 0, summary_index: 0, delta: "先梳理结论" }]));
      response.write(sseFrame(["response.reasoning_summary_part.done", { output_index: 0, summary_index: 0, part: { type: "summary_text", text: "先梳理结论" } }]));
      response.write(sseFrame(["response.output_item.done", { output_index: 0, item: { type: "reasoning", id: "rs_b1", summary: [{ type: "summary_text", text: "先梳理结论" }] } }]));
      await sleep(120);
      response.write(sseFrame(["response.output_item.added", { output_index: 1, item: { type: "message", role: "assistant", content: [] } }]));
      response.write(sseFrame(["response.output_text.delta", { output_index: 1, content_index: 0, delta: "已完成准备工作。" }]));
      response.write(sseFrame(["response.output_item.done", { output_index: 1, item: { type: "message", role: "assistant", content: [{ type: "output_text", text: "已完成准备工作。", annotations: [] }] } }]));
      response.write(sseFrame(["response.completed", { response: { id: "resp_b1_2", status: "completed", usage: { input_tokens: 180, output_tokens: 24 } } }]));
      response.end();
      return;
    }
    if (callIndex === 3 || callIndex === 4) {
      // 场景 B（首次尝试 + 1 次自动前置重试）：返回 HTTP 200 并建流后未输出任何真实内容即断流
      await sleep(60);
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      response.flushHeaders();
      response.write(sseFrame(["response.created", { response: { id: `resp_b1_drop_${callIndex}` } }]));
      await sleep(30);
      response.destroy();
      return;
    }
    if (callIndex === 5) {
      // 场景 C 第 1 次尝试：瞬时 HTTP 503 触发前置重试
      await sleep(45);
      response.writeHead(503, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "503 UNAVAILABLE: temporary overload" } }));
      return;
    }
    // 场景 C 第 2 次尝试（重试成功）：延迟 40ms 返回 HTTP 200 并输出正文
    await sleep(40);
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    response.flushHeaders();
    for (const ev of textEvents(["重试后首字到达"], { id: "resp_b1_retry_ok" })) {
      response.write(sseFrame(ev));
    }
    response.end();
  });

  try {
    await withDiagnosticApp({ upstreamUrl: upstream.baseUrl, transientRetry: { maxRetries: 1, delaysMs: [20] } }, async world => {
      await configureTextModel(world.baseUrl);
      const conv = await apiJson("POST", world.baseUrl, "/api/agent/v1/conversations", { commandId: nextCmd(), title: "B1首响与首字区分" });
      const convId: string = conv.body.id;

      // 场景 A：工具先行 + 思考先于正文
      const sentA = await apiJson("POST", world.baseUrl, `/api/agent/v1/conversations/${convId}/messages`, {
        commandId: nextCmd(),
        text: "请先建作品再汇报",
        target: null,
        skillId: null,
        proposalRef: null,
        mode: "new",
        steerRequestId: null,
      });
      assert.equal(sentA.status, 202);
      assert.equal(await waitForTerminalRequest(world.db, sentA.body.requestId), "completed");
      const diagA = (await apiJson("GET", world.baseUrl, `/api/agent/v1/requests/${sentA.body.requestId}/diagnostics`)).body.diagnostic as TurnDiagnostic;
      assert.equal(diagA.upstreamCalls.length, 2);

      const [toolCall, replyCall] = diagA.upstreamCalls as [TurnDiagnostic["upstreamCalls"][number], TurnDiagnostic["upstreamCalls"][number]];
      assert.equal(toolCall.responseStatus, 200);
      assert.ok(toolCall.responseOffsetMs !== null && toolCall.responseOffsetMs >= toolCall.startOffsetMs);
      assert.ok(toolCall.responseLatencyMs !== null && toolCall.responseLatencyMs >= 50, `toolCall responseLatencyMs=${toolCall.responseLatencyMs}`);
      assert.equal(toolCall.firstContentKind, "toolcall");
      assert.ok(toolCall.firstContentOffsetMs !== null && toolCall.firstContentOffsetMs >= toolCall.responseOffsetMs!);
      assert.equal(toolCall.firstTextOffsetMs, null, "工具先行轮没有可见用户正文，firstTextOffsetMs 必须留空");

      assert.equal(replyCall.responseStatus, 200);
      assert.ok(replyCall.responseOffsetMs !== null && replyCall.responseLatencyMs !== null && replyCall.responseLatencyMs >= 30);
      assert.equal(replyCall.firstContentKind, "thinking");
      assert.ok(replyCall.firstContentOffsetMs !== null);
      assert.ok(replyCall.firstTextOffsetMs !== null && replyCall.firstTextOffsetMs - replyCall.firstContentOffsetMs! >= 80,
        `思考应明显早于可见文本首字：content=+${replyCall.firstContentOffsetMs}ms text=+${replyCall.firstTextOffsetMs}ms`);
      assert.equal(diagA.firstTextOffsetMs, replyCall.firstTextOffsetMs);

      const formattedA = formatTurnDiagnostic(diagA);
      assert.match(formattedA, /resp=\+\d+ms\(\d+ms\)/);
      assert.match(formattedA, /1st_content=toolcall@\+\d+ms/);
      assert.match(formattedA, /1st_content=thinking@\+\d+ms/);

      // 场景 B：HTTP 200 建流后无内容断流 -> 触发 1 次 pre_output_retry，两次均记录实际响应延迟，内容与首字严格留空
      const sentB = await apiJson("POST", world.baseUrl, `/api/agent/v1/conversations/${convId}/messages`, {
        commandId: nextCmd(),
        text: "测试无内容断流诊断",
        target: null,
        skillId: null,
        proposalRef: null,
        mode: "new",
        steerRequestId: null,
      });
      assert.equal(sentB.status, 202);
      assert.equal(await waitForTerminalRequest(world.db, sentB.body.requestId), "failed");
      const diagB = (await apiJson("GET", world.baseUrl, `/api/agent/v1/requests/${sentB.body.requestId}/diagnostics`)).body.diagnostic as TurnDiagnostic;
      assert.equal(diagB.summary.retryCount, 1);
      assert.equal(diagB.upstreamCalls.length, 2);
      for (const droppedCall of diagB.upstreamCalls) {
        assert.equal(droppedCall.responseStatus, 200);
        assert.ok(droppedCall.responseOffsetMs !== null && droppedCall.responseLatencyMs !== null && droppedCall.responseLatencyMs >= 35);
        assert.equal(droppedCall.firstContentOffsetMs, null, "无内容断流不得虚报首次内容事件");
        assert.equal(droppedCall.firstContentKind, null);
        assert.equal(droppedCall.firstTextOffsetMs, null);
      }

      // 场景 C：首包 503 -> pre_output_retry 重试成功，两次调用各自独立记录延迟与内容信号
      const sentC = await apiJson("POST", world.baseUrl, `/api/agent/v1/conversations/${convId}/messages`, {
        commandId: nextCmd(),
        text: "测试503重试诊断",
        target: null,
        skillId: null,
        proposalRef: null,
        mode: "new",
        steerRequestId: null,
      });
      assert.equal(sentC.status, 202);
      assert.equal(await waitForTerminalRequest(world.db, sentC.body.requestId), "completed");
      const diagC = (await apiJson("GET", world.baseUrl, `/api/agent/v1/requests/${sentC.body.requestId}/diagnostics`)).body.diagnostic as TurnDiagnostic;
      assert.equal(diagC.summary.retryCount, 1);
      assert.equal(diagC.upstreamCalls.length, 2);
      const [failAttempt, retryOkCall] = diagC.upstreamCalls as [TurnDiagnostic["upstreamCalls"][number], TurnDiagnostic["upstreamCalls"][number]];
      assert.equal(failAttempt.attempt, 1);
      assert.equal(failAttempt.failureCategory, "upstream_unavailable");
      assert.equal(failAttempt.firstContentOffsetMs, null);
      assert.equal(failAttempt.firstContentKind, null);
      assert.equal(failAttempt.firstTextOffsetMs, null);

      assert.equal(retryOkCall.attempt, 2);
      assert.equal(retryOkCall.responseStatus, 200);
      assert.ok(retryOkCall.responseOffsetMs !== null && retryOkCall.responseLatencyMs !== null && retryOkCall.responseLatencyMs >= 20);
      assert.equal(retryOkCall.firstContentKind, "text");
      assert.equal(retryOkCall.firstContentOffsetMs, retryOkCall.firstTextOffsetMs);

      // 3) 兼容历史已落库 server_json（缺少新增字段）与显式 0ms 边界：不输出 undefinedms，且严格保留 0
      const legacyPayload = {
        ...diagA,
        upstreamCalls: diagA.upstreamCalls.map(call => {
          const legacyCall = { ...call } as Record<string, unknown>;
          delete legacyCall.responseOffsetMs;
          delete legacyCall.responseLatencyMs;
          delete legacyCall.firstContentOffsetMs;
          delete legacyCall.firstContentKind;
          return legacyCall;
        }),
      };
      world.db.prepare("UPDATE turn_diagnostics SET server_json = ? WHERE request_id = ?")
        .run(JSON.stringify(legacyPayload), sentA.body.requestId);
      const legacyRead = readTurnDiagnosticRecord(world.db, sentA.body.requestId);
      assert.ok(legacyRead);
      assert.equal(legacyRead.upstreamCalls[0]!.responseOffsetMs, null);
      assert.equal(legacyRead.upstreamCalls[0]!.responseLatencyMs, null);
      assert.equal(legacyRead.upstreamCalls[0]!.firstContentOffsetMs, null);
      assert.equal(legacyRead.upstreamCalls[0]!.firstContentKind, null);
      const formattedLegacy = formatTurnDiagnostic(legacyRead);
      assert.doesNotMatch(formattedLegacy, /undefined/);
      assert.doesNotMatch(formattedLegacy, /resp=/);
      assert.doesNotMatch(formattedLegacy, /1st_content=/);
      assert.doesNotMatch(formatTurnDiagnostic(legacyPayload as unknown as TurnDiagnostic), /undefined/);

      const zeroPayload = {
        ...diagC,
        firstTextOffsetMs: 0,
        serverTtftMs: 0,
        upstreamCalls: [{
          ...retryOkCall,
          responseOffsetMs: 0,
          responseLatencyMs: 0,
          firstContentOffsetMs: 0,
          firstContentKind: "text" as const,
          firstTextOffsetMs: 0,
        }],
      };
      world.db.prepare("UPDATE turn_diagnostics SET server_json = ? WHERE request_id = ?")
        .run(JSON.stringify(zeroPayload), sentC.body.requestId);
      const zeroRead = readTurnDiagnosticRecord(world.db, sentC.body.requestId);
      assert.ok(zeroRead);
      assert.equal(zeroRead.upstreamCalls[0]!.responseOffsetMs, 0);
      assert.equal(zeroRead.upstreamCalls[0]!.responseLatencyMs, 0);
      assert.equal(zeroRead.upstreamCalls[0]!.firstContentOffsetMs, 0);
      assert.equal(zeroRead.upstreamCalls[0]!.firstContentKind, "text");
      const formattedZero = formatTurnDiagnostic(zeroRead);
      assert.match(formattedZero, /resp=\+0ms\(0ms\)/);
      assert.match(formattedZero, /1st_content=text@\+0ms/);
      assert.match(formattedZero, /1st_text=\+0ms/);
    });
  } finally {
    await upstream.close();
  }

  // 2) 无响应钩子与仅空白 delta：相关时间字段必须严格留空，绝不猜测或跨次污染
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const timing = new NativeTurnTiming(0, () => "2026-12-21T00:00:00.000Z", () => null);
  timing.startPrompt(0);
  const emit = (ev: unknown) => timing.observe(ev as Parameters<NativeTurnTiming["observe"]>[0]);

  now = 10;
  timing.onProviderRequest();
  now = 60;
  timing.closeOpenUpstreamOnThrow("Connection error.", false);

  now = 100;
  timing.onProviderRequest();
  now = 145;
  timing.onProviderResponse(200);
  now = 155;
  emit({ type: "message_start", message: { role: "assistant" } });
  now = 165;
  emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "   \n" } });
  now = 210;
  emit({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "stream closed", content: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } });

  assert.equal(timing.upstreamCalls.length, 2);
  assert.deepEqual(
    [timing.upstreamCalls[0]!.responseStatus, timing.upstreamCalls[0]!.responseOffsetMs, timing.upstreamCalls[0]!.responseLatencyMs, timing.upstreamCalls[0]!.firstContentOffsetMs, timing.upstreamCalls[0]!.firstContentKind, timing.upstreamCalls[0]!.firstTextOffsetMs],
    [null, null, null, null, null, null],
  );
  assert.deepEqual(
    [timing.upstreamCalls[1]!.responseStatus, timing.upstreamCalls[1]!.responseOffsetMs, timing.upstreamCalls[1]!.responseLatencyMs, timing.upstreamCalls[1]!.firstContentOffsetMs, timing.upstreamCalls[1]!.firstContentKind, timing.upstreamCalls[1]!.firstTextOffsetMs],
    [200, 145, 45, null, null, null],
  );
});
