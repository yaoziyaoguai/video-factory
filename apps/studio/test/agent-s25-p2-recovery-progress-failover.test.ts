import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  fauxAssistantMessage,
  fauxToolCall,
  isRetryableAssistantError,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { AgentService } from "../src/server/agent/agent-service.js";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { getRequestRow, nextSeq } from "../src/server/agent/conversation-store.js";
import { createWork, parseCreationState, recordWorkReviewConfirmation, requireWork, setReviewItemDraft } from "../src/server/agent/creative-work.js";
import { openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import { EditService } from "../src/server/agent/edit-service.js";
import { AgentToolError } from "../src/server/agent/errors.js";
import { EventHub } from "../src/server/agent/event-log.js";
import {
  classifyProviderFailure,
  ConversationRunnerRegistry,
  extractSubstantiveBusinessProgress,
} from "../src/server/agent/executor.js";
import { FauxMediaPort } from "../src/server/agent/faux-media.js";
import { MediaRetention } from "../src/server/agent/media-retention.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL, OFFLINE_QUOTE_CATALOG, studioRoot } from "../src/server/agent/offline.js";
import { PiRuntimeHost } from "../src/server/agent/pi-runtime.js";
import { buildAgentTools, BusinessTools, type ActiveRequestContext } from "../src/server/agent/pi-tools.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { ProductionService } from "../src/server/agent/production-service.js";
import { ProductionWorker } from "../src/server/agent/production-worker.js";
import { connectedTextModels } from "../src/server/agent/provider-connections.js";
import { SkillPackages } from "../src/server/agent/skill-packages.js";
import { createSubtitle, editSubtitles } from "../src/server/agent/subtitle-service.js";
import { assessDbConversationOutboundRisk, readRequestFailoverPlan } from "../src/server/agent/text-failover.js";
import { defaultTextBindingOf, initializeTextModelSettings, textRegistrationOf } from "../src/server/agent/text-model-settings.js";
import { newAgentId } from "../src/server/agent/util.js";
import type {
  ConnectionModel,
  MessageInput,
  ModelBinding,
  ProviderConnection,
  SpeechBoundary,
  SubtitleCues,
  ToolRenderProject,
} from "../src/shared/agent/generated/contracts.js";

const execFileAsync = promisify(execFile);
const OWNER_ID = "local-owner";
const BASE_NOW = "2026-12-23T04:00:00.000Z";
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type MockHandler = (ctx: {
  ordinal: number;
  url: string;
  body: Record<string, unknown>;
  res: http.ServerResponse;
}) => void | Promise<void>;

interface FakeUpstream {
  name: string;
  baseUrl: string;
  calls: Array<{ ordinal: number; url: string; body: Record<string, unknown> }>;
  setHandler: (next: MockHandler) => void;
  close: () => Promise<void>;
}

async function startFakeUpstream(name: string, initial: MockHandler): Promise<FakeUpstream> {
  let handler = initial;
  const calls: Array<{ ordinal: number; url: string; body: Record<string, unknown> }> = [];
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
        await handler({ ordinal, url: req.url ?? "/", body, res });
      }).catch(err => {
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
    setHandler: next => { handler = next; },
    close: () => new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections?.();
      for (const socket of sockets) socket.destroy();
    }),
  };
}

function writeChatSseText(res: http.ServerResponse, model: string, text: string): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const id = `chatcmpl_${randomUUID().slice(0, 8)}`;
  res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1700000000, model, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1700000000, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 } })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

function writeChatSseToolCall(
  res: http.ServerResponse,
  model: string,
  calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const id = `chatcmpl_${randomUUID().slice(0, 8)}`;
  const toolCalls = calls.map((c, index) => ({
    index,
    id: c.id,
    type: "function",
    function: { name: c.name, arguments: JSON.stringify(c.args) },
  }));
  res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1700000000, model, choices: [{ index: 0, delta: { role: "assistant", tool_calls: toolCalls }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1700000000, model, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 } })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

function writeChatSsePartialTextThenDrop(res: http.ServerResponse, model: string, partialText: string): void {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const id = `chatcmpl_${randomUUID().slice(0, 8)}`;
  res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1700000000, model, choices: [{ index: 0, delta: { role: "assistant", content: partialText }, finish_reason: null }] })}\n\n`);
  setTimeout(() => {
    res.socket?.destroy();
  }, 25);
}

function makeTextModel(id: string, name: string, modelId: string, isDefault = false): ConnectionModel {
  return {
    id,
    name,
    modelId,
    kind: "text",
    features: [],
    enabled: true,
    isDefault,
    contextWindowTokens: 128_000,
    maxOutputTokens: 4_096,
  };
}

function makeConn(id: string, name: string, baseUrl: string, models: ConnectionModel[]): ProviderConnection {
  return {
    id,
    name,
    protocol: "openai-chat-completions",
    baseUrl,
    credentialConfigured: true,
    apiKey: `sk-${id}-secret-value`,
    enabled: true,
    models,
  };
}

function chatInput(text: string, overrides: Partial<MessageInput> = {}): MessageInput {
  return {
    commandId: `cmd-${randomUUID().slice(0, 8)}`,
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

function assistantTextForRequest(db: AgentDatabase, requestId: string): string {
  const row = db.prepare(
    "SELECT text FROM messages WHERE request_id = ? AND role = 'assistant' ORDER BY created_seq DESC LIMIT 1",
  ).get(requestId) as { text: string } | undefined;
  return row?.text ?? "";
}

function writeChatSseZeroOutputDrop(res: http.ServerResponse): void {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  res.flushHeaders();
  setTimeout(() => {
    res.socket?.destroy();
  }, 15);
}

async function openRoutedRuntime(
  t: TestContext,
  prefix: string,
  routeMap: Map<string, string>,
  connections: ProviderConnection[],
  transientRetry = { maxRetries: 2, delaysMs: [10, 15] },
): Promise<AgentRuntime> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let tick = Date.parse(BASE_NOW);
  const clock = () => {
    tick += 1000;
    return new Date(tick).toISOString();
  };
  const runtime = await createAgentRuntime({
    dataDir: dir,
    skillsRoot: defaultSkillsRoot,
    providerConnections: true,
    importedSettings: [],
    host: {},
    models: [],
    defaultModelId: "unconfigured",
    clock,
    transientRetry,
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
            if (!localUrl) throw new Error(`测试禁止访问未映射的线上地址: ${reg.baseUrl}`);
            return { ...reg, baseUrl: localUrl };
          },
        };
      },
    },
  });
  t.after(async () => { await runtime.close(); });
  for (const connection of connections) {
    runtime.service.saveProviderConnection(OWNER_ID, {
      commandId: `cmd-save-${connection.id}-${randomUUID().slice(0, 6)}`,
      expectedRevision: runtime.service.readProviderConnections().revision,
      connection,
    });
  }
  return runtime;
}

async function openDualProviderRuntime(
  t: TestContext,
  primary: FakeUpstream,
  backup: FakeUpstream,
  transientRetry = { maxRetries: 2, delaysMs: [10, 15] },
): Promise<AgentRuntime> {
  const primaryUrl = "https://primary.p2b.example.test/v1";
  const backupUrl = "https://backup.p2b.example.test/v1";
  const routeMap = new Map<string, string>([
    [primaryUrl, primary.baseUrl],
    [backupUrl, backup.baseUrl],
  ]);
  return openRoutedRuntime(
    t,
    "s25-p2b-dual-",
    routeMap,
    [
      makeConn("conn-primary", "Primary Provider", primaryUrl, [makeTextModel("mdl-primary", "Primary", "gpt-primary", true)]),
      makeConn("conn-backup", "Backup Provider", backupUrl, [makeTextModel("mdl-backup", "Backup", "gpt-backup", false)]),
    ],
    transientRetry,
  );
}

function makeSilentWav(durationMs: number, sampleRate = 16_000): Buffer {
  const numSamples = Math.max(1, Math.round((durationMs / 1000) * sampleRate));
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

async function makeSyntheticMp4(filePath: string, durationSec = 4): Promise<Buffer> {
  await execFileAsync("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", `color=c=0x1c7ed6:s=320x180:d=${durationSec}:r=24`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
    filePath,
  ]);
  return readFile(filePath);
}

async function setupStubAsr(t: TestContext, root: string): Promise<{ durationMs: number }> {
  const asrHome = path.join(root, "asr-home");
  const words: SpeechBoundary[] = [
    { text: "第一句", offsetMs: 100, durationMs: 400 },
    { text: "第二句。", offsetMs: 600, durationMs: 500 },
  ];
  const timing = { words, starts: [100], ends: [1100], durationMs: 2500 };
  await mkdir(path.join(asrHome, "bin"), { recursive: true });
  await mkdir(path.join(asrHome, "model"), { recursive: true });
  await writeFile(path.join(asrHome, "transcribe.py"), "# stub\n");
  await writeFile(path.join(asrHome, "timing.json"), JSON.stringify(timing));
  await writeFile(path.join(asrHome, "bin", "python"), `#!/bin/sh\ncat "${path.join(asrHome, "timing.json")}"\n`, { mode: 0o755 });
  const saved = process.env.FRAME_ASR_HOME;
  process.env.FRAME_ASR_HOME = asrHome;
  t.after(() => {
    if (saved === undefined) delete process.env.FRAME_ASR_HOME;
    else process.env.FRAME_ASR_HOME = saved;
  });
  return { durationMs: 2500 };
}

// —— 1. 错误分类、Pi isRetryableAssistantError 复用、单一宿主恢复与 stop_requested / unknown 护栏 ——

test("1. 错误分类与单一宿主恢复：settings.retry.enabled=false、复用 Pi isRetryableAssistantError、429配额vs限流/402/503/断流/stop_requested/unknown", { timeout: 30_000 }, async t => {
  // (1a) 校验 classifyProviderFailure 严格遵循结构化优先 + 复用 Pi SDK isRetryableAssistantError
  const piRetryProbe = (errorMessage: string): AssistantMessage => ({
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider: "test",
    model: "test",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "error",
    errorMessage,
    timestamp: 0,
  });

  // Pi SDK 原生判定与宿主分类完全对齐：瞬断/拥塞为可重试，配额/账单耗尽为不可重试
  assert.equal(isRetryableAssistantError(piRetryProbe("stream ended before message_stop")), true);
  assert.equal(isRetryableAssistantError(piRetryProbe("servers are currently busy")), true);
  assert.equal(isRetryableAssistantError(piRetryProbe("insufficient_quota")), false);

  assert.equal(classifyProviderFailure("stream ended before message_stop")?.category, "network_interrupted");
  assert.equal(classifyProviderFailure("stream disconnected before completion")?.category, "network_interrupted");
  assert.equal(classifyProviderFailure("ECONNRESET")?.category, "network_interrupted");
  assert.equal(classifyProviderFailure("servers are currently busy")?.category, "upstream_unavailable");
  assert.equal(classifyProviderFailure("The service is temporarily unavailable")?.category, "upstream_unavailable");
  assert.equal(classifyProviderFailure("insufficient_quota", 429)?.category, "quota_exceeded");
  assert.equal(classifyProviderFailure("Too many requests, slow down", 429)?.category, "rate_limited");
  const balance402 = classifyProviderFailure("Payment required", 402);
  assert.equal(balance402?.category, "quota_exceeded");
  assert.equal(balance402?.balanceExhausted, true);
  assert.equal(classifyProviderFailure("Service unavailable", 503)?.category, "upstream_unavailable");

  // (1b) 实装 Pi 1.4.0 AgentSession + 本地 HTTP 模拟供应商：验证 SDK retry=false（零叠开）、503 退避重试、429 限流退避、429 配额不盲重、stop_requested 立即止停
  let primaryMode: "503_then_ok" | "rate429_then_ok" | "quota429_fail" | "drop_then_ok" | "slow_for_stop" = "503_then_ok";
  let modeCall = 0;
  let slowReqStarted!: () => void;
  let slowReqReady = new Promise<void>(r => { slowReqStarted = r; });

  const primary = await startFakeUpstream("primary", ({ res }) => {
    modeCall += 1;
    if (primaryMode === "503_then_ok") {
      if (modeCall === 1) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "The service is temporarily unavailable" } }));
        return;
      }
      writeChatSseText(res, "gpt-primary", "503恢复成功");
      return;
    }
    if (primaryMode === "rate429_then_ok") {
      if (modeCall === 1) {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Rate limit reached, retry soon" } }));
        return;
      }
      writeChatSseText(res, "gpt-primary", "限流429恢复成功");
      return;
    }
    if (primaryMode === "quota429_fail") {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "You exceeded your current quota, check billing (insufficient_quota)" } }));
      return;
    }
    if (primaryMode === "drop_then_ok") {
      if (modeCall === 1) {
        // 零输出即异常断流（SSE 建连后未发任何内容即断开 -> 触发 Pi isRetryableAssistantError）
        writeChatSseZeroOutputDrop(res);
        return;
      }
      writeChatSseText(res, "gpt-primary", "断流恢复成功");
      return;
    }
    if (primaryMode === "slow_for_stop") {
      slowReqStarted();
      setTimeout(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "late 503 after stop" } }));
        }
      }, 250);
    }
  });
  t.after(() => primary.close());

  // 单供应商配置验证单一宿主恢复（无备选商）
  const singleUrl = "https://single.p2b.example.test/v1";
  const runtime = await openRoutedRuntime(
    t,
    "s25-p2b-single-",
    new Map([[singleUrl, primary.baseUrl]]),
    [makeConn("conn-only", "Only Provider", singleUrl, [makeTextModel("mdl-only", "Only", "gpt-primary", true)])],
    { maxRetries: 2, delaysMs: [10, 15] },
  );

  const conv = runtime.service.createConversation(OWNER_ID, { commandId: "cmd-c1", title: "单一宿主恢复" }).conversation;

  // 1) 503 瞬态 -> 宿主重试 1 次成功（总计 2 次上游调用，证明 SDK 未叠开重试）
  primaryMode = "503_then_ok";
  modeCall = 0;
  const r503 = await runtime.service.sendMessage(OWNER_ID, conv.id, chatInput("测试503恢复"));
  await waitIdle(runtime.database, conv.id);
  assert.equal(modeCall, 2, "503 仅应由宿主重试 1 次即恢复（总 2 次，零 SDK 叠加）");
  assert.equal(assistantTextForRequest(runtime.database, r503.receipt.requestId), "503恢复成功");
  // 核实装入会话的 Pi SettingsManager 严守 retry.enabled === false
  const runnerSession = runtime.registry.for(conv.id).session!;
  assert.equal(runnerSession.settingsManager.getRetrySettings().enabled, false, "Pi SDK 必须严守 settings.retry.enabled = false");

  // 2) 临时限流 429 -> 宿主重试 1 次成功
  primaryMode = "rate429_then_ok";
  modeCall = 0;
  const r429 = await runtime.service.sendMessage(OWNER_ID, conv.id, chatInput("测试临时限流429"));
  await waitIdle(runtime.database, conv.id);
  assert.equal(modeCall, 2, "临时限流 429 应按宿主退避恢复");
  assert.equal(assistantTextForRequest(runtime.database, r429.receipt.requestId), "限流429恢复成功");

  // 3) 异常断流（SSE 零输出断流） -> 宿主按 Pi isRetryableAssistantError 恢复成功
  primaryMode = "drop_then_ok";
  modeCall = 0;
  const rDrop = await runtime.service.sendMessage(OWNER_ID, conv.id, chatInput("测试异常断流恢复"));
  await waitIdle(runtime.database, conv.id);
  assert.equal(modeCall, 2, "零输出断流应由宿主退避重试 1 次恢复");
  assert.equal(assistantTextForRequest(runtime.database, rDrop.receipt.requestId), "断流恢复成功");

  // 4) 配额耗尽 429（无备选商） -> 确定性 quota_exceeded，绝不盲目重试（仅 1 次请求！）
  primaryMode = "quota429_fail";
  modeCall = 0;
  const qRes = await runtime.service.sendMessage(OWNER_ID, conv.id, chatInput("测试配额耗尽429不盲重"));
  await waitIdle(runtime.database, conv.id);
  assert.equal(modeCall, 1, "配额耗尽 429 属于确定性限额错误，无备选商时绝不得重试");
  assert.equal(getRequestRow(runtime.database, OWNER_ID, qRes.receipt.requestId)?.state, "failed");

  // 5) 用户主动 stop_requested -> 立即停止且绝不重试（总计 1 次请求，终态 stopped）
  primaryMode = "slow_for_stop";
  modeCall = 0;
  slowReqReady = new Promise<void>(r => { slowReqStarted = r; });
  const stopRes = await runtime.service.sendMessage(OWNER_ID, conv.id, chatInput("测试停止不重试"));
  await slowReqReady;
  runtime.service.stopRequest(OWNER_ID, stopRes.receipt.requestId, { commandId: "cmd-stop-1" });
  await waitIdle(runtime.database, conv.id);
  assert.equal(modeCall, 1, "用户主动停止后绝不发起任何重试");
  assert.equal(getRequestRow(runtime.database, OWNER_ID, stopRes.receipt.requestId)?.state, "stopped");

  // 6) unknown 生产运行状态：read_run 返回 state='unknown' 绝不计为终态产出，也不触发重复重投
  const unknownEval = extractSubstantiveBusinessProgress(
    "read_run",
    { runId: "run-unk-1" },
    { content: [{ type: "text", text: JSON.stringify({ id: "run-unk-1", state: "unknown", elapsedMs: 9000, outputRevisions: [] }) }] },
  );
  assert.equal(unknownEval.kind, "read_snapshot");
  assert.equal(unknownEval.isTerminalOrOutputRead, false, "unknown 状态绝不得视作终态或新进展");
  assert.deepEqual(unknownEval.evidenceTokens, []);
});

// —— 2. 跨供应商切换（Failover）隐私与副作用红线核验 ——

test("2. 跨供应商隐私与副作用红线：纯聊天 402/503 安全切商；local_only / 点名模型 / 上传附件 / continuation / 已输出部分文本或副作用 100% 拒绝切商", { timeout: 30_000 }, async t => {
  let primaryStatus: 402 | 503 | "partial_drop" = 402;
  const primary = await startFakeUpstream("primary-privacy", ({ res }) => {
    if (primaryStatus === "partial_drop") {
      writeChatSsePartialTextThenDrop(res, "gpt-primary", "先输出了一半文字");
      return;
    }
    res.writeHead(primaryStatus, { "content-type": "application/json" });
    res.end(JSON.stringify({
      error: { message: primaryStatus === 402 ? "Insufficient balance / payment required" : "503 Service temporarily unavailable" },
    }));
  });
  const backup = await startFakeUpstream("backup-privacy", ({ res }) => {
    writeChatSseText(res, "gpt-backup", "备选供应商安全接管答复");
  });
  t.after(async () => { await Promise.all([primary.close(), backup.close()]); });

  const runtime = await openDualProviderRuntime(t, primary, backup, { maxRetries: 1, delaysMs: [5] });

  // (2a) 正例：无附件纯文本聊天遇 402 安全切商成功；另开新会话测 503 耗尽后安全切商成功
  const convSafe402 = runtime.service.createConversation(OWNER_ID, { commandId: "cmd-f-safe402", title: "安全402切商" }).conversation;
  primaryStatus = 402;
  const r402 = await runtime.service.sendMessage(OWNER_ID, convSafe402.id, chatInput("请给我三个短视频选题方向"));
  await waitIdle(runtime.database, convSafe402.id);
  assert.equal(backup.calls.length, 1, "纯文本安全聊天遇 402 应自动切换到备选供应商");
  assert.equal(runtime.service.snapshot(OWNER_ID, convSafe402.id).messages.items.filter(m => m.role === "assistant").at(-1)?.text, "备选供应商安全接管答复");
  assert.equal(readRequestFailoverPlan(runtime.database, r402.receipt.requestId)?.failoverEvents.length, 1);

  // 清除冷却再测 503 耗尽后切商
  runtime.database.prepare("DELETE FROM text_route_cooldowns").run();
  const convSafe503 = runtime.service.createConversation(OWNER_ID, { commandId: "cmd-f-safe503", title: "安全503切商" }).conversation;
  const backupBefore503 = backup.calls.length;
  primaryStatus = 503;
  await runtime.service.sendMessage(OWNER_ID, convSafe503.id, chatInput("再给三个纯文字标题"));
  await waitIdle(runtime.database, convSafe503.id);
  assert.equal(backup.calls.length, backupBefore503 + 1, "纯文本安全聊天连续 503 耗尽后应安全切商恢复");

  // (2b) 反例 1：media_outbound_policy === 'local_only'（会话级 + 请求级）100% 拒绝切商（Backup 0 调用）
  runtime.database.prepare("DELETE FROM text_route_cooldowns").run();
  const convLocalOnly = runtime.service.createConversation(OWNER_ID, { commandId: "cmd-f-local", title: "local_only禁切商" }).conversation;
  runtime.database.prepare("UPDATE conversations SET media_outbound_policy = 'local_only' WHERE id = ?").run(convLocalOnly.id);
  assert.equal(
    assessDbConversationOutboundRisk(runtime.database, OWNER_ID, convLocalOnly.id),
    "media_outbound_local_only",
    "local_only 必须直接命中外发隐私风险拒绝切商",
  );
  const backupBeforeLocal = backup.calls.length;
  primaryStatus = 402;
  const rLocal = await runtime.service.sendMessage(OWNER_ID, convLocalOnly.id, chatInput("仅本地隐私模式下纯文字对话"));
  await waitIdle(runtime.database, convLocalOnly.id);
  assert.equal(backup.calls.length, backupBeforeLocal, "local_only 严禁向异域备选供应商发送任何请求");
  assert.equal(getRequestRow(runtime.database, OWNER_ID, rLocal.receipt.requestId)?.state, "failed");

  // (2c) 反例 2：用户点名指定模型（selectionMode === 'explicit'）100% 拒绝切商
  runtime.database.prepare("DELETE FROM text_route_cooldowns").run();
  const convExplicit = runtime.service.createConversation(OWNER_ID, { commandId: "cmd-f-exp", title: "点名模型禁切商" }).conversation;
  const backupBeforeExp = backup.calls.length;
  primaryStatus = 402;
  const rExp = await runtime.service.sendMessage(OWNER_ID, convExplicit.id, chatInput("请用 gpt-primary 帮我写两句开场白"));
  await waitIdle(runtime.database, convExplicit.id);
  assert.equal(backup.calls.length, backupBeforeExp, "点名指定模型严禁私自切到其他供应商");
  assert.equal(getRequestRow(runtime.database, OWNER_ID, rExp.receipt.requestId)?.state, "failed");

  // (2d) 反例 3：当前请求携带上传附件（uploads）100% 拒绝切商
  runtime.database.prepare("DELETE FROM text_route_cooldowns").run();
  const convUpload = runtime.service.createConversation(OWNER_ID, { commandId: "cmd-f-up", title: "上传附件禁切商" }).conversation;
  const wavFile = path.join(tmpdir(), `s25-p2b-up-${randomUUID().slice(0, 6)}.wav`);
  await writeFile(wavFile, makeSilentWav(1500));
  t.after(() => rm(wavFile, { force: true }));
  const blob = await runtime.production!.blobs.persistFromFileAsync(OWNER_ID, convUpload.id, wavFile, "audio/wav", 1500);
  const upArtId = newAgentId("art");
  runtime.database.prepare(
    "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,0,?,?,?)",
  ).run(upArtId, convUpload.id, OWNER_ID, "private.wav", "audio", nextSeq(runtime.database, "artifacts", convUpload.id), BASE_NOW, BASE_NOW);
  const upRev = insertRevision(runtime.database, BASE_NOW, getArtifactRow(runtime.database, OWNER_ID, upArtId)!, null, {
    title: "private.wav", kind: "audio",
    content: { format: "media", blobId: blob.id, mimeType: "audio/wav", durationMs: 1500, upload: { fileName: "private.wav", sizeBytes: blob.size_bytes, rights: "owned_or_licensed", hasAudio: true } },
  }, null, "user_upload");
  const backupBeforeUp = backup.calls.length;
  primaryStatus = 402;
  const rUp = await runtime.service.sendMessage(OWNER_ID, convUpload.id, chatInput("分析我上传的音频", {
    uploads: [{ artifactId: upArtId, revisionId: upRev.id }],
  }));
  await waitIdle(runtime.database, convUpload.id);
  assert.equal(backup.calls.length, backupBeforeUp, "含上传附件请求严禁跨供应商切换");
  assert.equal(getRequestRow(runtime.database, OWNER_ID, rUp.receipt.requestId)?.state, "failed");

  // (2e) 反例 4：已输出部分流式文本后中途断流 -> 100% 拒绝切商（绝不重发半截答复到另一家）
  runtime.database.prepare("DELETE FROM text_route_cooldowns").run();
  const convPartial = runtime.service.createConversation(OWNER_ID, { commandId: "cmd-f-part", title: "半截文本禁切商" }).conversation;
  const backupBeforePart = backup.calls.length;
  primaryStatus = "partial_drop";
  const rPart = await runtime.service.sendMessage(OWNER_ID, convPartial.id, chatInput("写一段产品简介"));
  await waitIdle(runtime.database, convPartial.id);
  assert.equal(backup.calls.length, backupBeforePart, "已产生部分流式输出后严禁跨供应商切换");
  assert.equal(getRequestRow(runtime.database, OWNER_ID, rPart.receipt.requestId)?.state, "failed");
  assert.match(runtime.service.snapshot(OWNER_ID, convPartial.id).messages.items.filter(m => m.role === "assistant").at(-1)?.text ?? "", /先输出了一半文字/);

  // (2f) 反例 5：存在 director_continuations（后台续剪/QC 域）的会话严禁切商
  runtime.database.prepare("DELETE FROM text_route_cooldowns").run();
  const convCont = runtime.service.createConversation(OWNER_ID, { commandId: "cmd-f-cont", title: "续剪域禁切商" }).conversation;
  const wCont = createWork(runtime.database, BASE_NOW, { ownerId: OWNER_ID, conversationId: convCont.id }, "续剪作品");
  const contMsgId = newAgentId("msg");
  const contReqId = newAgentId("req");
  const contPropId = newAgentId("prp");
  const contMsgSeq = nextSeq(runtime.database, "messages", convCont.id);
  runtime.database.prepare(
    `INSERT INTO messages(id,conversation_id,owner_id,role,kind,state,text,created_seq,created_at,updated_at,references_json)
     VALUES(?,?,?,'user','chat','completed','触发续剪源消息',?,?,?,'{"proposalIds":[],"artifacts":[]}')`,
  ).run(contMsgId, convCont.id, OWNER_ID, contMsgSeq, BASE_NOW, BASE_NOW);
  runtime.database.prepare(
    `INSERT INTO requests(id,conversation_id,owner_id,command_id,message_id,text,mode,state,queue_seq,execution_epoch,created_at,updated_at)
     VALUES(?,?,?,'cmd-cont-seed-1',?,?,'new','completed',1,1,?,?)`,
  ).run(contReqId, convCont.id, OWNER_ID, contMsgId, "触发续剪源消息", BASE_NOW, BASE_NOW);
  runtime.database.prepare(
    `INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,created_seq,created_at,updated_at)
     VALUES(?,?,?,'dig-cont-1','{}','ready','免费','2026-12-24T00:00:00.000Z',1,?,?)`,
  ).run(contPropId, convCont.id, OWNER_ID, BASE_NOW, BASE_NOW);
  runtime.database.prepare(
    `INSERT INTO director_continuations(id,owner_id,conversation_id,work_id,proposal_id,run_id,source_request_id,source_message_id,source_message_seq,state,delegation_json,attempt_count,created_at,updated_at)
     VALUES('cont-priv-1',?,?,?,?,NULL,?,?,?,'waiting_for_run','{}',0,?,?)`,
  ).run(OWNER_ID, convCont.id, wCont.id, contPropId, contReqId, contMsgId, contMsgSeq, BASE_NOW, BASE_NOW);
  assert.equal(
    assessDbConversationOutboundRisk(runtime.database, OWNER_ID, convCont.id),
    "history_db_media_or_production_entities",
    "存在自动续剪/QC 实体的会话必须拒绝跨商切换",
  );
  const backupBeforeCont = backup.calls.length;
  primaryStatus = 402;
  const rCont = await runtime.service.sendMessage(OWNER_ID, convCont.id, chatInput("继续检查这条成片"));
  await waitIdle(runtime.database, convCont.id);
  assert.equal(backup.calls.length, backupBeforeCont, "后台续剪/QC 会话严禁跨供应商切换");
  assert.equal(getRequestRow(runtime.database, OWNER_ID, rCont.receipt.requestId)?.state, "failed");
});

// —— 3. 真实业务进展 vs 虚假进展反例 + 跨步重试重置漏洞修复核验 ——

test("3. 真实业务版本进展计量：轮询 elapsedMs 变化 / 重复相同 edit_video(suggest) / update_work_memory 无关备注均不清零失败与重试计数；真实新版本与新帧收据正常推进", { timeout: 30_000 }, async t => {
  // (3a) 纯函数核验：剥离瞬态噪声与文案变短
  const poll1 = extractSubstantiveBusinessProgress(
    "read_run",
    { runId: "run-1" },
    { content: [{ type: "text", text: JSON.stringify({ id: "run-1", state: "running", elapsedMs: 1200, updatedAt: "2026-12-23T04:00:01Z", receiptId: "rcpt-1", outputRevisions: [] }) }] },
  );
  const poll2 = extractSubstantiveBusinessProgress(
    "read_run",
    { runId: "run-1" },
    { content: [{ type: "text", text: JSON.stringify({ id: "run-1", state: "running", elapsedMs: 8800, updatedAt: "2026-12-23T04:00:09Z", receiptId: "rcpt-2", outputRevisions: [] }) }] },
  );
  const pollDone = extractSubstantiveBusinessProgress(
    "read_run",
    { runId: "run-1" },
    { content: [{ type: "text", text: JSON.stringify({ id: "run-1", state: "succeeded", elapsedMs: 12000, outputRevisions: [{ artifactId: "art-1", revisionId: "rev-1" }] }) }] },
  );
  assert.equal(poll1.fingerprint, poll2.fingerprint, "仅 elapsedMs/updatedAt/receiptId 变化时实质业务状态指纹必须一致");
  assert.notEqual(poll2.fingerprint, pollDone.fingerprint, "运行终态跃迁并产出新修订时指纹必须变化");

  const sugLong = extractSubstantiveBusinessProgress(
    "edit_video",
    { action: "suggest", workId: "w1" },
    { content: [{ type: "text", text: JSON.stringify({ workId: "w1", order: ["c1", "c2"], summary: "一段很长的详细说明方案，包含很多修饰词。" }) }] },
  );
  const sugShort = extractSubstantiveBusinessProgress(
    "edit_video",
    { action: "suggest", workId: "w1" },
    { content: [{ type: "text", text: JSON.stringify({ workId: "w1", order: ["c1", "c2"], summary: "简短说明" }) }] },
  );
  assert.equal(sugLong.kind, "none", "edit_video(suggest) 未提交真实新修订，不计为实质业务进展");
  assert.equal(sugLong.substantiveWrite, false);
  assert.equal(sugLong.fingerprint, sugShort.fingerprint, "重复相同实质方案仅全文变短时指纹必须相同，不得冒充进展");

  const memNotes = extractSubstantiveBusinessProgress(
    "update_work_memory",
    { workId: "w1", constraints: ["随手改个备注"] },
    { content: [{ type: "text", text: JSON.stringify({ ok: true, workId: "w1" }) }] },
  );
  assert.equal(memNotes.kind, "none", "update_work_memory 仅更新备注/约束（无新 shotDecisions 证据）绝不计实质进展");

  const memShotDecision = extractSubstantiveBusinessProgress(
    "update_work_memory",
    { workId: "w1", shotDecisions: [{ artifactId: "a1", revisionId: "r1", digest: "d1", verdict: "selected", lockCut: true }] },
    { content: [{ type: "text", text: JSON.stringify({ ok: true, workId: "w1" }) }] },
  );
  assert.equal(memShotDecision.kind, "write_mutation");
  assert.equal(memShotDecision.substantiveWrite, true, "update_work_memory 写入实质 shotDecisions 锁点/选镜证据应计为有效进展");

  // (3b) 实装 AgentSession + ConversationRunner E2E：验证虚假进展绝不清零同因失败计数（3 次准确 tool_loop 止损），真实新修订/新帧收据正常清零并完成
  const root = await mkdtemp(path.join(tmpdir(), "s25-p2b-progress-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const db = openAgentDatabase(root);
  let tick = Date.parse(BASE_NOW);
  const clock = () => { tick += 1000; return new Date(tick).toISOString(); };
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

  let pollTick = 0;
  let fakeRevSeq = 0;
  let allowRenderSuccess = false;
  const customToolFactory = (_holder: { current: ActiveRequestContext | null }): ToolDefinition[] => [
    {
      name: "render_project",
      label: "提交渲染",
      description: "测试渲染工具",
      parameters: Type.Object({ workId: Type.String(), tag: Type.Optional(Type.String()) }),
      async execute(_id, raw) {
        const args = raw as { workId: string };
        if (!allowRenderSuccess) {
          throw new AgentToolError("INVALID_INPUT", "缺少已核验字幕修订，无法提交渲染。");
        }
        const runId = `run-ok-${++fakeRevSeq}`;
        return { content: [{ type: "text", text: JSON.stringify({ runId, workId: args.workId }) }], details: { runId, workId: args.workId } };
      },
    },
    {
      name: "read_run",
      label: "检查制作进展",
      description: "测试轮询工具",
      parameters: Type.Object({ runId: Type.String() }),
      async execute(_id, raw) {
        pollTick += 1;
        const args = raw as { runId: string };
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              id: args.runId,
              state: "running",
              elapsedMs: pollTick * 3500,
              updatedAt: clock(),
              receiptId: `rcpt-poll-${pollTick}`,
              note: `已等待 ${pollTick * 3} 秒`,
              outputRevisions: [],
            }),
          }],
          details: undefined,
        };
      },
    },
    {
      name: "edit_video",
      label: "剪辑建议",
      description: "测试重复建议",
      parameters: Type.Object({ action: Type.String(), workId: Type.String(), summary: Type.Optional(Type.String()) }),
      async execute(_id, raw) {
        const args = raw as { action: string; workId: string; summary?: string };
        return {
          content: [{ type: "text", text: JSON.stringify({ action: args.action, workId: args.workId, order: ["seg-1", "seg-2"], summary: args.summary ?? "长文案" }) }],
          details: undefined,
        };
      },
    },
    {
      name: "update_work_memory",
      label: "更新作品记忆",
      description: "测试无关备注",
      parameters: Type.Object({ workId: Type.String(), constraints: Type.Optional(Type.Array(Type.String())) }),
      async execute(_id, raw) {
        const args = raw as { workId: string };
        return { content: [{ type: "text", text: JSON.stringify({ ok: true, workId: args.workId }) }], details: undefined };
      },
    },
    {
      name: "deliver_artifacts",
      label: "交付新版本",
      description: "产出真实新修订",
      parameters: Type.Object({ workId: Type.String(), title: Type.String() }),
      async execute(_id, raw) {
        const args = raw as { workId: string; title: string };
        const revisionId = `rev-real-${++fakeRevSeq}`;
        return {
          content: [{ type: "text", text: JSON.stringify({ workId: args.workId, revisions: [{ artifactId: "art-script-1", revisionId }] }) }],
          details: { workId: args.workId, revisions: [{ artifactId: "art-script-1", revisionId }] },
        };
      },
    },
    {
      name: "read_artifact",
      label: "查看作品内容",
      description: "返回真实抽帧证据",
      parameters: Type.Object({ artifactId: Type.String(), revisionId: Type.String(), frameTimesMs: Type.Optional(Type.Array(Type.Number())) }),
      async execute(_id, raw) {
        const args = raw as { artifactId: string; revisionId: string };
        return {
          content: [
            { type: "text", text: JSON.stringify({ artifactId: args.artifactId, revisionId: args.revisionId, format: "media" }) },
            { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
          ],
          details: { artifactId: args.artifactId, revisionId: args.revisionId },
        };
      },
    },
  ];

  const registry = new ConversationRunnerRegistry({
    db, clock, hub, host, blobs, productionAvailable: true, toolFactory: customToolFactory,
    transientRetry: { maxRetries: 1, delaysMs: [5] },
  });
  const models = [{
    binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "offline", configurationRevisionId: "p2b-prog" },
    name: "Faux", kind: "text" as const, features: ["chat", "tools"] as const, availability: "configured" as const, verificationNote: "t", isDefault: true,
  }];
  const service = new AgentService({
    providerConnections: false, importedSettings: [], retention, db, clock, hub, host, blobs, registry, edits,
    catalog: () => OFFLINE_QUOTE_CATALOG, models: models as never, defaultTextBinding: () => models[0]!.binding,
    skills: () => skillPackages.summaries(), skillPackages, displayName: "测试", production,
  });
  service.recover();
  t.after(async () => { await edits.close(); await service.close(); if (db.open) db.close(); });

  // 反例场景：穿插轮询 read_run（仅 elapsedMs 变大）+ 重复相同 edit_video(suggest) 变短 + update_work_memory 无关备注，
  // 绝不能清零 render_project 的同因失败计数 -> 第 3 次 render_project 失败立刻 tool_loop 止损！
  const convLoop = service.createConversation(OWNER_ID, { commandId: "cmd-loop-c", title: "虚假进展不洗白" }).conversation;
  let stepsExecuted = 0;
  host.faux!.setResponses([
    () => { stepsExecuted += 1; return fauxAssistantMessage([fauxToolCall("render_project", { workId: "w-loop" })]); },
    () => { stepsExecuted += 1; return fauxAssistantMessage([fauxToolCall("read_run", { runId: "run-poll" }), fauxToolCall("update_work_memory", { workId: "w-loop", constraints: ["备注1"] })]); },
    () => { stepsExecuted += 1; return fauxAssistantMessage([fauxToolCall("render_project", { workId: "w-loop" })]); },
    () => {
      stepsExecuted += 1;
      return fauxAssistantMessage([
        fauxToolCall("read_run", { runId: "run-poll" }),
        fauxToolCall("edit_video", { action: "suggest", workId: "w-loop", summary: "很长很长的重复说明方案" }),
        fauxToolCall("edit_video", { action: "suggest", workId: "w-loop", summary: "变短了" }),
        fauxToolCall("update_work_memory", { workId: "w-loop", constraints: ["备注2"] }),
      ]);
    },
    () => { stepsExecuted += 1; return fauxAssistantMessage([fauxToolCall("render_project", { workId: "w-loop" })]); },
    () => { stepsExecuted += 1; return fauxAssistantMessage("不应走到第 6 步"); },
  ]);
  const rLoop = await service.sendMessage(OWNER_ID, convLoop.id, chatInput("测试虚假进展不洗白失败计数"));
  await waitIdle(db, convLoop.id);
  assert.equal(getRequestRow(db, OWNER_ID, rLoop.receipt.requestId)?.state, "failed", "虚假进展穿插后第 3 次同因失败必须 tool_loop 中止");
  assert.equal(stepsExecuted, 5, "第 3 次 render_project 失败时即刻中止，不得继续到第 6 步");
  const loopNotice = service.snapshot(OWNER_ID, convLoop.id).messages.items.filter(m => m.role === "system_notice").at(-1)?.text ?? "";
  assert.match(loopNotice, /连续多次因同一原因/);

  // 跨步网络重试重置漏洞反例：调过失败工具后遇到连续网络瞬断，绝不能因 toolCallCount 增长重置 stepRetryCount（maxRetries=1 耗尽即收口）
  const convNetStall = service.createConversation(OWNER_ID, { commandId: "cmd-net-stall", title: "跨步重试不因失败工具重置" }).conversation;
  let netCalls = 0;
  host.faux!.setResponses([
    () => { netCalls += 1; return fauxAssistantMessage([fauxToolCall("render_project", { workId: "w-net" })]); },
    () => { netCalls += 1; return fauxAssistantMessage("", { stopReason: "error", errorMessage: "stream ended before message_stop" }); },
    // maxRetries=1：仅允许 1 次 continue() 重试；若再次断流必须立刻失败收口，绝不无限重置！
    () => { netCalls += 1; return fauxAssistantMessage("", { stopReason: "error", errorMessage: "stream ended before message_stop" }); },
    () => { netCalls += 1; return fauxAssistantMessage("不应再无限重试"); },
  ]);
  const rNet = await service.sendMessage(OWNER_ID, convNetStall.id, chatInput("测试跨步无进展网络断流上限"));
  await waitIdle(db, convNetStall.id);
  assert.equal(netCalls, 3, "失败工具不推进 recoveryProgressSeq，stepRetryCount 在 maxRetries=1 后准确停在第 3 次调用");
  assert.equal(getRequestRow(db, OWNER_ID, rNet.receipt.requestId)?.state, "failed");

  // 正例场景：先失败 2 次 -> 产生真实新修订 deliver_artifacts（或真实看帧 read_artifact）-> 失败计数清零 -> 再遇 2 次失败后成功，绝不误杀！
  const convReal = service.createConversation(OWNER_ID, { commandId: "cmd-real-prog", title: "真实进展正常重置" }).conversation;
  host.faux!.setResponses([
    () => fauxAssistantMessage([fauxToolCall("render_project", { workId: "w-real" })]),
    () => fauxAssistantMessage([fauxToolCall("render_project", { workId: "w-real" })]),
    // 真实新修订产出 -> 推进 recoveryProgressSeq 并清零 w-real 失败计数
    () => fauxAssistantMessage([fauxToolCall("deliver_artifacts", { workId: "w-real", title: "新脚本v2" })]),
    () => fauxAssistantMessage([fauxToolCall("render_project", { workId: "w-real" })]),
    () => fauxAssistantMessage([fauxToolCall("render_project", { workId: "w-real" })]),
    // 真实视觉看帧新证据 -> 再次推进并清零失败计数，随后允许成功
    () => {
      allowRenderSuccess = true;
      return fauxAssistantMessage([fauxToolCall("read_artifact", { artifactId: "art-v1", revisionId: "rev-v1", frameTimesMs: [1000] })]);
    },
    () => fauxAssistantMessage([fauxToolCall("render_project", { workId: "w-real" })]),
    () => fauxAssistantMessage("经历真实新版本与新看帧证据后成功完成渲染。"),
  ]);
  const rReal = await service.sendMessage(OWNER_ID, convReal.id, chatInput("测试真实业务进展重置计数"));
  await waitIdle(db, convReal.id);
  assert.equal(getRequestRow(db, OWNER_ID, rReal.receipt.requestId)?.state, "completed", "真实新修订与新看帧证据应正常清零同因失败计数");
  assert.match(service.snapshot(OWNER_ID, convReal.id).messages.items.filter(m => m.role === "assistant").at(-1)?.text ?? "", /成功完成渲染/);
});

// —— 4. 同轮「待审字幕 -> 绑定渲染初剪成片」+ 混批失败 + 中途 steer 插话 + 低层 continue() 恢复不串轮 ——

test("4. 同轮待审字幕直连初剪成片 + 混批失败/中途 steer 清空 fastFinish + 低层 continue() 断流恢复不重跑已提交工具", { timeout: 45_000 }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), "s25-p2b-chain-steer-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { durationMs } = await setupStubAsr(t, root);
  const mp4Path = path.join(root, "bg.mp4");
  await makeSyntheticMp4(mp4Path, 4);

  // (4a) 使用真实本地 HTTP 模拟供应商验证：工具执行后下一模型步发生零输出 ECONNRESET，
  // 宿主仅回卷末尾失败 assistant 节点并调用 session.agent.continue() 恢复完成，绝不重跑已提交工具、不串轮！
  let httpStep = 0;
  const upstream = await startFakeUpstream("continue-recovery", ({ res }) => {
    httpStep += 1;
    if (httpStep === 1) {
      writeChatSseToolCall(res, "gpt-primary", [{ id: "call_start_1", name: "start_work", args: { title: "断流不重跑作品" } }]);
      return;
    }
    if (httpStep === 2) {
      // 工具已执行并产生真实 workId 后，下一模型步建立 SSE 零输出即断流（触发 Pi isRetryableAssistantError + continue()）
      writeChatSseZeroOutputDrop(res);
      return;
    }
    writeChatSseText(res, "gpt-primary", "已通过 continue() 无缝恢复，且未重复创建作品。");
  });
  t.after(() => upstream.close());

  const contUrl = "https://cont.p2b.example.test/v1";
  const runtimeHttp = await openRoutedRuntime(
    t,
    "s25-p2b-cont-http-",
    new Map([[contUrl, upstream.baseUrl]]),
    [makeConn("conn-cont", "Cont Provider", contUrl, [makeTextModel("mdl-cont", "Cont", "gpt-primary", true)])],
    { maxRetries: 2, delaysMs: [10, 15] },
  );

  const convCont = runtimeHttp.service.createConversation(OWNER_ID, { commandId: "cmd-cont-c", title: "低层continue不串轮" }).conversation;
  const rCont = await runtimeHttp.service.sendMessage(OWNER_ID, convCont.id, chatInput("帮我新建一个作品"));
  await waitIdle(runtimeHttp.database, convCont.id);
  assert.equal(getRequestRow(runtimeHttp.database, OWNER_ID, rCont.receipt.requestId)?.state, "completed");
  assert.equal(httpStep, 3, "应经历：第1步调工具 -> 第2步断流 -> continue() 第3步恢复");
  const createdWorks = runtimeHttp.database.prepare("SELECT id, title FROM works WHERE conversation_id = ?").all(convCont.id) as Array<{ id: string; title: string }>;
  assert.equal(createdWorks.length, 1, "低层 continue() 恢复绝不得重跑已提交的 start_work 工具");
  assert.match(runtimeHttp.service.snapshot(OWNER_ID, convCont.id).messages.items.filter(m => m.role === "assistant").at(-1)?.text ?? "", /未重复创建作品/);

  // (4b) 同轮「create_subtitles -> render_project(draft)」+ 混批失败 + 中途 steer 插话不误停
  const db = openAgentDatabase(root);
  let tick = Date.parse(BASE_NOW);
  const clock = () => { tick += 1000; return new Date(tick).toISOString(); };
  const hub = new EventHub();
  const blobs = new ProductionBlobs(db, root, clock);
  const port = new FauxMediaPort(root, db, blobs, clock, { fixtureRoot: path.join(studioRoot, "fixtures/agent") });
  const retention = new MediaRetention(db, blobs, clock, 30);
  const production = new ProductionService(db, clock, hub, () => OFFLINE_QUOTE_CATALOG, blobs, undefined, true);
  const worker = new ProductionWorker(db, clock, hub, blobs, port, {});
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
  const businessTools = new BusinessTools(db, clock, () => OFFLINE_QUOTE_CATALOG, undefined, blobs, undefined, production, undefined, false, undefined, edits);

  let holdRenderStart!: () => void;
  let releaseRender!: () => void;
  let holdNextRender = false;
  let failNextMemory = false;

  const toolFactory = (holder: { current: ActiveRequestContext | null }): ToolDefinition[] => {
    const built = buildAgentTools(holder, businessTools, { blobs }, {
      root: defaultSkillsRoot,
      directories: () => skillPackages.resources().skills.map(s => s.baseDir),
    });
    return built.map(tool => {
      if (tool.name === "render_project") {
        return {
          ...tool,
          execute: async (id, params, sig, onUpd, ctx) => {
            if (holdNextRender) {
              holdNextRender = false;
              holdRenderStart();
              await new Promise<void>(r => { releaseRender = r; });
            }
            return tool.execute(id, params, sig, onUpd, ctx);
          },
        } satisfies ToolDefinition;
      }
      if (tool.name === "update_work_memory") {
        return {
          ...tool,
          execute: async (id, params, sig, onUpd, ctx) => {
            if (failNextMemory) {
              failNextMemory = false;
              throw new Error("simulated batch memory failure");
            }
            return tool.execute(id, params, sig, onUpd, ctx);
          },
        } satisfies ToolDefinition;
      }
      return tool;
    });
  };

  const registry = new ConversationRunnerRegistry({ db, clock, hub, host, blobs, productionAvailable: true, toolFactory });
  const models = [{
    binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "offline", configurationRevisionId: "p2b-chain" },
    name: "Faux", kind: "text" as const, features: ["chat", "tools"] as const, availability: "configured" as const, verificationNote: "t", isDefault: true,
  }];
  const service = new AgentService({
    providerConnections: false, importedSettings: [], retention, db, clock, hub, host, blobs, registry, edits,
    catalog: () => OFFLINE_QUOTE_CATALOG, models: models as never, defaultTextBinding: () => models[0]!.binding,
    skills: () => skillPackages.summaries(), skillPackages, displayName: "测试", production,
  });
  service.recover();
  t.after(async () => { await edits.close(); await worker.close(); await service.close(); if (db.open) db.close(); });

  const seedAudioAndVideo = async (convId: string) => {
    const wavPath = path.join(root, `aud-${randomUUID().slice(0, 6)}.wav`);
    await writeFile(wavPath, makeSilentWav(durationMs));
    const audioBlob = await blobs.persistFromFileAsync(OWNER_ID, convId, wavPath, "audio/wav", durationMs);
    const artId = newAgentId("art");
    db.prepare(
      "INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,NULL,0,?,?,?)",
    ).run(artId, convId, OWNER_ID, "voice.wav", "audio", nextSeq(db, "artifacts", convId), BASE_NOW, BASE_NOW);
    const rev = insertRevision(db, BASE_NOW, getArtifactRow(db, OWNER_ID, artId)!, null, {
      title: "voice.wav", kind: "audio",
      content: { format: "media", blobId: audioBlob.id, mimeType: "audio/wav", durationMs, upload: { fileName: "voice.wav", sizeBytes: audioBlob.size_bytes, rights: "owned_or_licensed", hasAudio: true } },
    }, null, "user_upload");
    const vidBlob = await blobs.persistFromFileAsync(OWNER_ID, convId, mp4Path, "video/mp4", 4000);
    return {
      audio: { artifactId: artId, revisionId: rev.id, digest: rev.digest },
      videoBlob: { id: vidBlob.id, digest: vidBlob.digest },
    };
  };

  // (4b-1) 同轮：create_subtitles(待审草稿) -> render_project(draft 绑定待审字幕) -> 自然回复
  const convSameTurn = service.createConversation(OWNER_ID, { commandId: "cmd-st-c", title: "同轮待审字幕直出初剪" }).conversation;
  const workSame = createWork(db, BASE_NOW, { ownerId: OWNER_ID, conversationId: convSameTurn.id }, "同轮初剪作品");
  const mediaSame = await seedAudioAndVideo(convSameTurn.id);
  let sameTurnSteps = 0;
  host.faux!.setResponses([
    () => {
      sameTurnSteps += 1;
      return fauxAssistantMessage([
        fauxToolCall("create_subtitles", {
          workId: workSame.id,
          source: { artifactId: mediaSame.audio.artifactId, revisionId: mediaSame.audio.revisionId },
          stylePreset: "clean_bottom",
        }),
      ]);
    },
    ctx => {
      sameTurnSteps += 1;
      const subRes = ctx.messages
        .filter((m): m is Extract<typeof m, { role: "toolResult" }> => m.role === "toolResult" && m.toolName === "create_subtitles")
        .at(-1)!;
      assert.equal(subRes.isError, false);
      const txt = subRes.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map(b => b.text).join("");
      const parsed = JSON.parse(txt.slice(txt.indexOf("{"))) as { artifact: { artifactId: string; revisionId: string } };
      assert.ok(parsed.artifact.revisionId, "create_subtitles 应返回有效待审字幕修订");
      const audioRef = { kind: "artifact_revision" as const, ...mediaSame.audio };
      // create_subtitles 不再强制 terminate: true 抢停后，Pi 可在同轮直接衔接 render_project(draft)
      // 渲染初剪成片草稿，且保留未认可字幕的草稿状态（0 伪造审批记录）。
      const renderArgs: ToolRenderProject = {
        workId: workSame.id,
        title: "初剪成片草稿",
        scope: "同轮生成待审字幕后直出初剪草稿",
        purpose: "draft",
        inputSources: [audioRef],
        reviewInputs: [],
        operations: [{
          operationId: "mix",
          outputSlot: "final",
          inputs: [{ kind: "blob", blobId: mediaSame.videoBlob.id, digest: mediaSame.videoBlob.digest }, audioRef],
          parameters: {
            assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
            segmentIds: ["s1"],
            segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs, originalGain: 0 }],
            narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
          },
          target: {
            group: { mode: "create", key: "final-video", title: "成片", nextIntent: null },
            item: { mode: "create", key: "video", label: "初剪成片草稿", role: "video", required: true },
          },
        }],
      };
      return fauxAssistantMessage([fauxToolCall("render_project", renderArgs as never)]);
    },
    ctx => {
      sameTurnSteps += 1;
      const renRes = ctx.messages
        .filter((m): m is Extract<typeof m, { role: "toolResult" }> => m.role === "toolResult" && m.toolName === "render_project")
        .at(-1)!;
      assert.equal(renRes.isError, false);
      return fauxAssistantMessage("已在同一回合生成待审字幕草稿并提交初剪草稿渲染。");
    },
  ]);
  await service.sendMessage(OWNER_ID, convSameTurn.id, chatInput("直接生成字幕并渲染一版初剪草稿", {
    uploads: [{ artifactId: mediaSame.audio.artifactId, revisionId: mediaSame.audio.revisionId }],
  }));
  await waitIdle(db, convSameTurn.id);
  assert.equal(sameTurnSteps, 3, "create_subtitles 不抢停，同轮无缝直连 render_project(draft) 并自然回复");
  assert.equal(
    db.prepare("SELECT COUNT(*) FROM work_review_confirmations WHERE work_id = ?").pluck().get(workSame.id),
    0,
    "同轮直出初剪草稿绝不得伪造字幕审批记录",
  );

  // (4b-2) 混批失败 & 中途 steer 插话均清空 fastFinishCandidate 让 Pi 正常续轮
  const seedApprovedForProd = async (convId: string, title: string) => {
    const media = await seedAudioAndVideo(convId);
    const work = createWork(db, BASE_NOW, { ownerId: OWNER_ID, conversationId: convId }, title);
    const subV1 = await createSubtitle(db, blobs, () => BASE_NOW, OWNER_ID, work.id, {
      commandId: `cmd-s1-${randomUUID().slice(0, 6)}`, expectedRevision: work.revision,
      source: { artifactId: media.audio.artifactId, revisionId: media.audio.revisionId }, stylePreset: "clean_bottom",
    });
    const subV1Rev = service.readRevision(OWNER_ID, subV1.artifact.artifactId, subV1.artifact.revisionId);
    assert.equal(subV1Rev.content.format, "subtitles");
    const subV2 = editSubtitles(db, () => BASE_NOW, getArtifactRow(db, OWNER_ID, subV1.artifact.artifactId)!, {
      commandId: `cmd-s2-${randomUUID().slice(0, 6)}`, expectedRevision: 1, baseRevisionId: subV1.artifact.revisionId,
      stylePreset: "clean_bottom", cues: subV1Rev.content.cues as SubtitleCues,
    });
    const subDig = (db.prepare("SELECT digest FROM artifact_revisions WHERE id = ?").get(subV2.artifact.revisionId) as { digest: string }).digest;
    const wAfter = requireWork(db, OWNER_ID, convId, work.id);
    const grp = parseCreationState(wAfter).groups[0]!;
    const item = grp.items[0]!;
    const subSource = { kind: "artifact_revision" as const, artifactId: subV2.artifact.artifactId, revisionId: subV2.artifact.revisionId, digest: subDig };
    setReviewItemDraft(db, BASE_NOW, wAfter, { groupId: grp.id, itemId: item.id }, subSource);
    recordWorkReviewConfirmation(db, BASE_NOW, { ownerId: OWNER_ID, conversationId: convId }, {
      workId: work.id, groupId: grp.id, action: "approve", items: [{ itemId: item.id, source: subSource }],
    }, { kind: "user_message", messageId: `msg-appr-${randomUUID().slice(0, 6)}` });
    const confId = parseCreationState(requireWork(db, OWNER_ID, convId, work.id)).groups[0]!.items[0]!.confirmationId!;
    const audioRef = { kind: "artifact_revision" as const, ...media.audio };
    const prodArgs: ToolRenderProject = {
      workId: work.id, title: `${title}正式成片`, scope: "正式交付", purpose: "production",
      inputSources: [audioRef, subSource],
      reviewInputs: [{ groupId: grp.id, itemId: item.id, source: subSource, confirmationId: confId }],
      operations: [{
        operationId: "mix", outputSlot: "final",
        inputs: [{ kind: "blob", blobId: media.videoBlob.id, digest: media.videoBlob.digest }, audioRef],
        parameters: {
          assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
          segmentIds: ["s1"], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs, originalGain: 0 }],
          narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
          subtitles: { track: { artifactId: subV2.artifact.artifactId, revisionId: subV2.artifact.revisionId }, mode: "burn_in" },
        },
        target: { group: { mode: "create", key: "final-video", title: "成片", nextIntent: null }, item: { mode: "create", key: "video", label: title, role: "video", required: true } },
      }],
    };
    return { workId: work.id, prodArgs };
  };

  // 混批报错不误停
  const convMixFail = service.createConversation(OWNER_ID, { commandId: "cmd-mf-c", title: "混批失败不误停" }).conversation;
  const seededFail = await seedApprovedForProd(convMixFail.id, "混批报错");
  failNextMemory = true;
  let mixFailCalls = 0;
  host.faux!.setResponses([
    () => {
      mixFailCalls += 1;
      return fauxAssistantMessage([
        fauxToolCall("render_project", seededFail.prodArgs as never),
        fauxToolCall("update_work_memory", { workId: seededFail.workId, constraints: ["触发报错"] }),
      ]);
    },
    () => {
      mixFailCalls += 1;
      return fauxAssistantMessage("渲染已提交，但混批记忆更新失败，已由模型接管说明。");
    },
  ]);
  await service.sendMessage(OWNER_ID, convMixFail.id, chatInput("请正式渲染并更新记忆"));
  await waitIdle(db, convMixFail.id);
  assert.equal(mixFailCalls, 2, "混批中任一工具失败必须清空 fastFinishCandidate 让 Pi 续轮处理错误");

  // 中途 steer 插话清空 fastFinishCandidate 并让 Pi 消费插话续轮
  const convSteer = service.createConversation(OWNER_ID, { commandId: "cmd-st2-c", title: "steer清空快收尾" }).conversation;
  const seededSteer = await seedApprovedForProd(convSteer.id, "插话不误停");
  const renderStarted = new Promise<void>(r => { holdRenderStart = r; });
  holdNextRender = true;
  let steerCalls = 0;
  let sawSteerText = false;
  host.faux!.setResponses([
    () => {
      steerCalls += 1;
      return fauxAssistantMessage([fauxToolCall("render_project", seededSteer.prodArgs as never)]);
    },
    ctx => {
      steerCalls += 1;
      sawSteerText = JSON.stringify(ctx.messages).includes("顺便把片尾备注改成周三发布");
      return fauxAssistantMessage("收到插话，已记下周三发布备注并保留已提交的渲染任务。");
    },
  ]);
  const rSteer = await service.sendMessage(OWNER_ID, convSteer.id, chatInput("按已认可字幕提交正式渲染"));
  await renderStarted;
  await service.sendMessage(OWNER_ID, convSteer.id, {
    commandId: "cmd-steer-mid",
    text: "顺便把片尾备注改成周三发布",
    mode: "steer",
    steerRequestId: rSteer.receipt.requestId,
    target: null,
    skillId: null,
    proposalRef: null,
  });
  releaseRender();
  await waitIdle(db, convSteer.id);
  assert.equal(steerCalls, 2, "中途 steer 插话必须清空 fastFinishCandidate 绝不抢停吞掉插话");
  assert.equal(sawSteerText, true, "Pi 续轮必须真实消费用户中途 steer 插话内容");

  // (4c) 上下文自动压缩（compaction_end）后前后回合不串轮且后续请求正常完成
  const compactRoot = await mkdtemp(path.join(tmpdir(), "s25-p2b-compact-"));
  t.after(() => rm(compactRoot, { recursive: true, force: true }));
  const compactDb = openAgentDatabase(compactRoot);
  let compactTick = Date.parse(BASE_NOW);
  const compactClock = () => { compactTick += 1000; return new Date(compactTick).toISOString(); };
  const compactHub = new EventHub();
  const compactBlobs = new ProductionBlobs(compactDb, compactRoot, compactClock);
  const compactRetention = new MediaRetention(compactDb, compactBlobs, compactClock, 30);
  const compactProduction = new ProductionService(compactDb, compactClock, compactHub, () => OFFLINE_QUOTE_CATALOG, compactBlobs, undefined, true);
  const compactSkills = new SkillPackages(compactRoot, defaultSkillsRoot);
  await compactSkills.initialize();
  const compactHost = new PiRuntimeHost({
    dataDir: compactRoot,
    skillsRoot: defaultSkillsRoot,
    skillPackages: compactSkills,
    faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] },
    fauxContextWindow: 6_000,
    compaction: { reserveTokens: 4_800, keepRecentTokens: 200 },
  });
  await compactHost.init();
  const compactEdits = new EditService(compactDb, compactClock, compactHub, compactProduction, undefined, compactHost.judgeEdit.bind(compactHost));
  const compactRegistry = new ConversationRunnerRegistry({
    db: compactDb, clock: compactClock, hub: compactHub, host: compactHost, blobs: compactBlobs, productionAvailable: true,
    toolFactory: () => [],
  });
  const compactModels = [{
    binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "offline", configurationRevisionId: "p2b-compact" },
    name: "Faux", kind: "text" as const, features: ["chat", "tools"] as const, availability: "configured" as const, verificationNote: "t", isDefault: true,
  }];
  const compactService = new AgentService({
    providerConnections: false, importedSettings: [], retention: compactRetention, db: compactDb, clock: compactClock, hub: compactHub,
    host: compactHost, blobs: compactBlobs, registry: compactRegistry, edits: compactEdits, catalog: () => OFFLINE_QUOTE_CATALOG,
    models: compactModels as never, defaultTextBinding: () => compactModels[0]!.binding, skills: () => compactSkills.summaries(),
    skillPackages: compactSkills, displayName: "测试", production: compactProduction,
  });
  compactService.recover();
  t.after(async () => { await compactEdits.close(); await compactService.close(); if (compactDb.open) compactDb.close(); });

  const convCompact = compactService.createConversation(OWNER_ID, { commandId: "cmd-compact-c", title: "上下文压缩不串轮" }).conversation;
  const compactPhases: string[] = [];
  let compactSummaryCalls = 0;
  let compactAnswerIdx = 0;
  compactHub.subscribeContextStatus(convCompact.id, ev => {
    compactPhases.push(`${ev.phase}:${ev.reason ?? ""}`);
  });
  const compactStep = (ctx: { systemPrompt?: string; messages: Array<{ role: string; content?: unknown }> }) => {
    compactHost.faux!.appendResponses([compactStep]);
    const isSummaryCall = !ctx.messages.some(m => m.role === "system" && JSON.stringify(m).includes("帧间 Frame"))
      && !(ctx.systemPrompt ?? "").includes("帧间 Frame");
    if (isSummaryCall) {
      compactSummaryCalls += 1;
      return fauxAssistantMessage("摘要仅供内部上下文压缩，严禁透出给用户。");
    }
    compactAnswerIdx += 1;
    return fauxAssistantMessage(`第${compactAnswerIdx}轮真实答复。${"这段讨论保持本轮独立不串轮。".repeat(45)}`);
  };
  compactHost.faux!.setResponses([compactStep]);
  for (let i = 0; i < 6 && !compactPhases.includes("compacted:threshold"); i++) {
    await compactService.sendMessage(OWNER_ID, convCompact.id, chatInput(`第 ${i + 1} 轮：讨论脚本与镜头节奏`));
    await waitIdle(compactDb, convCompact.id);
  }
  const compactSession = compactRegistry.for(convCompact.id).session!;
  const hasCompactionEntry = compactSession.sessionManager.getEntries().some(e => e.type === "compaction");
  assert.equal(hasCompactionEntry, true, `超阈后 Pi 应真实触发并持久化 compaction 记录，实测 phases=${JSON.stringify(compactPhases)}`);
  assert.ok(compactSummaryCalls > 0, "应真实执行至少一次 Pi 压缩摘要调用");
  const rAfterCompact = await compactService.sendMessage(OWNER_ID, convCompact.id, chatInput("压缩后的独立新回合：确认回复不串轮"));
  await waitIdle(compactDb, convCompact.id);
  assert.equal(getRequestRow(compactDb, OWNER_ID, rAfterCompact.receipt.requestId)?.state, "completed");
  const allCompactAssistants = compactService.snapshot(OWNER_ID, convCompact.id).messages.items.filter(m => m.role === "assistant");
  assert.ok(allCompactAssistants.every(m => !m.text.includes("摘要仅供内部上下文压缩")), "压缩摘要绝不得污染为对外助手消息");
  assert.match(assistantTextForRequest(compactDb, rAfterCompact.receipt.requestId), /真实答复/);
});
