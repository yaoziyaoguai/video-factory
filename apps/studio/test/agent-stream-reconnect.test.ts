import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildFrameApp } from "../src/server/agent/app.js";
import { createAgentRuntime } from "../src/server/agent/assembly.js";
import type { AgentDatabase } from "../src/server/agent/db.js";
import { splitUtf16Safe, type EventHub } from "../src/server/agent/event-log.js";
import { encodeEventCursor } from "../src/server/agent/paging.js";
import { defaultTextBindingOf, initializeTextModelSettings, textModelsView, textRegistrationOf } from "../src/server/agent/text-model-settings.js";
import { validatorFor } from "../src/server/agent/validate.js";
import type { ConnectionModel, ProviderConnection, TextDelta } from "../src/shared/agent/generated/contracts.js";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const validateTextDelta = validatorFor("TextDelta");

function hasNoLoneSurrogates(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

type SseEvent = readonly [type: string, data: Record<string, unknown>];
const sseFrame = ([type, data]: SseEvent): string =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

async function reservePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

interface ParsedSseClient {
  deltas: TextDelta[];
  businessEvents: Array<Record<string, unknown>>;
  progressEvents: Array<Record<string, unknown>>;
  applyClientR6Text: () => string;
  close: () => void;
}

// 真实 HTTP 长连接 SSE 订阅器，内置与 AgentWorkbench.tsx 完全一致的 R6 序号守卫还原文本。
async function openLiveSseClient(baseUrl: string, conversationId: string, cursor: string, pauseFirstWrite = false): Promise<ParsedSseClient> {
  const controller = new AbortController();
  const response = await fetch(
    `${baseUrl}/api/agent/v1/conversations/${encodeURIComponent(conversationId)}/events?cursor=${encodeURIComponent(cursor)}${pauseFirstWrite ? "&backpressure=1" : ""}`,
    { signal: controller.signal },
  );
  assert.equal(response.status, 200);
  const deltas: TextDelta[] = [];
  const businessEvents: Array<Record<string, unknown>> = [];
  const progressEvents: Array<Record<string, unknown>> = [];

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary: number;
        while ((boundary = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          let eventType = "message";
          const dataLines: string[] = [];
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) eventType = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length === 0) continue;
          const payload = JSON.parse(dataLines.join("\n")) as unknown;
          if (eventType === "text.delta") {
            const verdict = validateTextDelta(payload);
            assert.equal(verdict.ok, true, `TextDelta 契约校验未通过: ${!verdict.ok ? verdict.message : ""}`);
            deltas.push(payload as TextDelta);
          } else if (eventType === "business") {
            businessEvents.push(payload as Record<string, unknown>);
          } else if (eventType === "request.progress") {
            progressEvents.push(payload as Record<string, unknown>);
          }
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    }
  })();

  return {
    deltas,
    businessEvents,
    progressEvents,
    applyClientR6Text: () => {
      let lastDelta = -1;
      let deltaRequest = "";
      let text = "";
      for (const delta of deltas) {
        if (delta.requestId !== deltaRequest) {
          deltaRequest = delta.requestId;
          lastDelta = -1;
          text = "";
        }
        if (lastDelta < 0 && delta.sequence > 0 && !delta.replace) continue;
        if (delta.sequence <= lastDelta) continue;
        lastDelta = delta.sequence;
        text = (delta.replace ? "" : text) + delta.text;
      }
      return text;
    },
    close: () => controller.abort(),
  };
}

let cmdSeq = 0;
const nextCmd = () => `reconnect-cmd-${++cmdSeq}`;

async function apiJson(method: string, baseUrl: string, urlPath: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      ...(method === "GET" ? {} : { origin: baseUrl, "x-video-factory-request": "studio" }),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function withReconnectApp(
  upstreamHandler: (ordinal: number, reqBody: Record<string, unknown>, res: http.ServerResponse) => void | Promise<void>,
  run: (ctx: {
    app: FastifyInstance;
    baseUrl: string;
    db: AgentDatabase;
    hub: EventHub;
  }) => Promise<void>,
): Promise<void> {
  const sockets = new Set<net.Socket>();
  let calls = 0;
  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      const parsed = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {};
      calls += 1;
      void Promise.resolve(upstreamHandler(calls, parsed, res));
    });
  });
  upstream.on("connection", s => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  const directory = await mkdtemp(path.join(tmpdir(), "frame-stream-reconnect-"));
  const port = await reservePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const runtime = await createAgentRuntime({
    providerConnections: true,
    importedSettings: [],
    dataDir: directory,
    skillsRoot: path.resolve(import.meta.dirname, "../skills"),
    host: {},
    models: [],
    defaultModelId: "unconfigured",
    transientRetry: { maxRetries: 2, delaysMs: [180, 260] },
    text: {
      factory: async (db: AgentDatabase) => {
        initializeTextModelSettings(db, () => new Date().toISOString());
        return {
          models: () => textModelsView(db),
          defaultBinding: () => defaultTextBindingOf(db),
          resolve: binding => {
            const reg = textRegistrationOf(db, binding);
            return reg ? { ...reg, baseUrl: upstreamUrl } : reg;
          },
        };
      },
    },
  });

  const app = buildFrameApp({
    agent: {
      service: runtime.service,
      resolveOwner: () => "local-owner",
      uiOrigin: baseUrl,
      localOwnerOnly: true,
    },
  });
  app.addHook("onRequest", async (request, reply) => {
    if (!request.url.includes("backpressure=1")) return;
    let firstDeltaBlocked = false;
    const rawWrite = reply.raw.write.bind(reply.raw);
    (reply.raw as unknown as { write: (...args: unknown[]) => boolean }).write = (...args: unknown[]) => {
      const ok = rawWrite(...(args as Parameters<typeof rawWrite>));
      if (!firstDeltaBlocked && String(args[0]).startsWith("event: text.delta")) {
        firstDeltaBlocked = true;
        setTimeout(() => reply.raw.emit("drain"), 15);
        return false;
      }
      return ok;
    };
  });
  app.addHook("onClose", runtime.close);
  await app.listen({ port, host: "127.0.0.1" });

  const model: ConnectionModel = {
    id: "m-rec",
    kind: "text",
    name: "流式恢复模型",
    modelId: "gpt-5.4",
    features: [],
    contextWindowTokens: 272_000,
    maxOutputTokens: 32_768,
    enabled: true,
    isDefault: true,
    thinkingLevel: "medium",
  };
  const connection: ProviderConnection = {
    id: "conn-rec",
    name: "OpenAI Reconnect",
    protocol: "openai",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-local-reconnect",
    credentialConfigured: true,
    enabled: true,
    models: [model],
  };
  const saved = await apiJson("POST", baseUrl, "/api/agent/v1/settings/model-connections", {
    commandId: nextCmd(),
    expectedRevision: 0,
    connection,
  });
  assert.equal(saved.status, 200);

  try {
    await run({ app, baseUrl, db: runtime.database, hub: runtime.service.hub() });
  } finally {
    await app.close();
    for (const s of sockets) s.destroy();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(20);
  }
  throw new Error("等待断言条件超时");
}

describe("流式回复中途重连与切回恢复 (Task 2 服务端验收)", () => {
  it("T2-1 & T2-2 首次中途打开、断线重连恢复、空增量不吞 replace、跨会话不串文与终态清空", async () => {
    let releaseConvA!: () => void;
    const convAGate = new Promise<void>(resolve => { releaseConvA = resolve; });
    let convAPart1Sent = false;

    await withReconnectApp(
      async (_ordinal, _body, res) => {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
        // 先发一段空增量验证不会提前消费段首 replace=true，再发前半段可见文字并挂起
        const startEvents: SseEvent[] = [
          ["response.created", { response: { id: "resp_t2_1" } }],
          ["response.output_item.added", { output_index: 0, item: { type: "message", role: "assistant", content: [] } }],
          ["response.output_text.delta", { output_index: 0, content_index: 0, delta: "" }],
          ["response.output_text.delta", { output_index: 0, content_index: 0, delta: "前半段镜头设计：" }],
          ["response.output_text.delta", { output_index: 0, content_index: 0, delta: "远景切特写；" }],
        ];
        res.write(startEvents.map(sseFrame).join(""));
        convAPart1Sent = true;
        await convAGate;
        const finishText = "前半段镜头设计：远景切特写；后半段衔接环境音效与旁白。";
        const restEvents: SseEvent[] = [
          ["response.output_text.delta", { output_index: 0, content_index: 0, delta: "后半段衔接" }],
          ["response.output_text.delta", { output_index: 0, content_index: 0, delta: "环境音效与旁白。" }],
          ["response.output_item.done", { output_index: 0, item: { type: "message", role: "assistant", content: [{ type: "output_text", text: finishText, annotations: [] }] } }],
          ["response.completed", { response: { id: "resp_t2_1", status: "completed", usage: { input_tokens: 80, output_tokens: 30 } } }],
        ];
        res.end(restEvents.map(sseFrame).join(""));
      },
      async ({ baseUrl, db, hub }) => {
        const convA = (await apiJson("POST", baseUrl, "/api/agent/v1/conversations", { commandId: nextCmd(), title: "会话A" })).body.id as string;
        const convB = (await apiJson("POST", baseUrl, "/api/agent/v1/conversations", { commandId: nextCmd(), title: "会话B" })).body.id as string;

        const snapA0 = (await apiJson("GET", baseUrl, `/api/agent/v1/conversations/${convA}/snapshot`)).body;
        const snapB0 = (await apiJson("GET", baseUrl, `/api/agent/v1/conversations/${convB}/snapshot`)).body;

        // 客户端 1 在流开始前就保持在线
        const onlineClient = await openLiveSseClient(baseUrl, convA, snapA0.eventCursor);
        const sent = await apiJson("POST", baseUrl, `/api/agent/v1/conversations/${convA}/messages`, {
          commandId: nextCmd(),
          text: "请给出分镜设计",
          target: null,
          skillId: null,
          proposalRef: null,
          mode: "new",
          steerRequestId: null,
        });
        assert.equal(sent.status, 202);
        const requestId = sent.body.requestId as string;

        await waitUntil(() => convAPart1Sent && onlineClient.applyClientR6Text() === "前半段镜头设计：远景切特写；");
        // 首帧真实可见字符必须携带 replace=true（未被前置空串 "" 吞掉）
        assert.equal(onlineClient.deltas[0]?.replace, true);
        assert.equal(onlineClient.deltas[0]?.sequence, 0);

        // 客户端 2 在流式生成中途才首次打开会话 A（模拟断线重连或切走再切回）
        const midSnapA = (await apiJson("GET", baseUrl, `/api/agent/v1/conversations/${convA}/snapshot`)).body;
        assert.equal(midSnapA.activeRequestId, requestId);
        const reconnectedClient = await openLiveSseClient(baseUrl, convA, midSnapA.eventCursor);

        // 客户端 3 打开空闲的会话 B：绝不串入会话 A 的流式文本
        const otherConvClient = await openLiveSseClient(baseUrl, convB, snapB0.eventCursor);

        await waitUntil(() => reconnectedClient.applyClientR6Text() === "前半段镜头设计：远景切特写；");
        assert.equal(reconnectedClient.deltas[0]?.replace, true, "重连回放首帧必须携带 replace=true 以通过 R6 守卫");
        assert.equal(reconnectedClient.deltas[0]?.sequence, 1, "单帧回放序号对齐当前 lastSequence");
        assert.equal(otherConvClient.deltas.length, 0, "跨会话订阅不得收到其他会话的活跃段");

        // 放行上游继续流式输出后半段
        releaseConvA();

        const expectedFull = "前半段镜头设计：远景切特写；后半段衔接环境音效与旁白。";
        await waitUntil(() => {
          const row = db.prepare("SELECT state FROM requests WHERE id = ?").get(requestId) as { state: string } | undefined;
          return row?.state === "completed";
        });
        await waitUntil(() => reconnectedClient.applyClientR6Text() === expectedFull);
        assert.equal(onlineClient.applyClientR6Text(), expectedFull);
        assert.equal(otherConvClient.deltas.length, 0);

        onlineClient.close();
        reconnectedClient.close();
        otherConvClient.close();

        // 回合落库终态后（finalizeTurn 已 clearDeltas），新连接不得再收到任何残留流式帧
        const afterSnap = (await apiJson("GET", baseUrl, `/api/agent/v1/conversations/${convA}/snapshot`)).body;
        assert.equal(afterSnap.activeRequestId, null);
        const lateSubscriberDeltas: TextDelta[] = [];
        const unsub = hub.subscribeDeltas(convA, d => lateSubscriberDeltas.push(d));
        unsub();
        assert.equal(lateSubscriberDeltas.length, 0, "终态提交后 activeSegments 必须已清空");
      },
    );
  });

  it("T2-3 工具调用期间、中段 MALFORMED_FUNCTION_CALL 退避期间与新段（replace: true）重连恢复", async () => {
    let releaseAfterMalformed!: () => void;
    const afterMalformedGate = new Promise<void>(resolve => { releaseAfterMalformed = resolve; });
    let releaseSeg2Rest!: () => void;
    const seg2RestGate = new Promise<void>(resolve => { releaseSeg2Rest = resolve; });
    let malformedReturned = false;
    let seg2Part1Sent = false;

    await withReconnectApp(
      async (ordinal, _body, res) => {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
        if (ordinal === 1) {
          // 第 1 段先输出过渡说明，再发起 start_work 工具调用
          const events: SseEvent[] = [
            ["response.created", { response: { id: "resp_seg1" } }],
            ["response.output_item.added", { output_index: 0, item: { type: "message", role: "assistant", content: [] } }],
            ["response.output_text.delta", { output_index: 0, content_index: 0, delta: "第一段：正在为您建立作品目录…" }],
            ["response.output_item.done", { output_index: 0, item: { type: "message", role: "assistant", content: [{ type: "output_text", text: "第一段：正在为您建立作品目录…", annotations: [] }] } }],
            ["response.output_item.added", { output_index: 1, item: { type: "function_call", id: "fc_s1", call_id: "call_s1", name: "start_work", arguments: "" } }],
            ["response.output_item.done", { output_index: 1, item: { type: "function_call", id: "fc_s1", call_id: "call_s1", name: "start_work", arguments: JSON.stringify({ title: "分段重连作品" }) } }],
            ["response.completed", { response: { id: "resp_seg1", status: "completed", usage: { input_tokens: 90, output_tokens: 25 } } }],
          ];
          res.end(events.map(sseFrame).join(""));
          return;
        }
        if (ordinal === 2) {
          // 工具成功后命中 MALFORMED_FUNCTION_CALL，触发 180ms 中段续跑退避窗口
          const failEvents: SseEvent[] = [
            ["response.created", { response: { id: "resp_seg_err" } }],
            ["response.failed", { response: { id: "resp_seg_err", status: "failed", error: { code: "MALFORMED_FUNCTION_CALL", message: "Provider stopped with: MALFORMED_FUNCTION_CALL" } } }],
          ];
          res.end(failEvents.map(sseFrame).join(""));
          malformedReturned = true;
          return;
        }
        // 第 3 次调用：等待测试在退避/续跑前验证完第 1 段保留，再输出第 2 段新内容（replace: true）
        await afterMalformedGate;
        const seg2Start: SseEvent[] = [
          ["response.created", { response: { id: "resp_seg2" } }],
          ["response.output_item.added", { output_index: 0, item: { type: "message", role: "assistant", content: [] } }],
          ["response.output_text.delta", { output_index: 0, content_index: 0, delta: "第二段正式答复：作品已建立，" }],
        ];
        res.write(seg2Start.map(sseFrame).join(""));
        seg2Part1Sent = true;
        await seg2RestGate;
        const seg2Full = "第二段正式答复：作品已建立，请审阅大纲。";
        const seg2End: SseEvent[] = [
          ["response.output_text.delta", { output_index: 0, content_index: 0, delta: "请审阅大纲。" }],
          ["response.output_item.done", { output_index: 0, item: { type: "message", role: "assistant", content: [{ type: "output_text", text: seg2Full, annotations: [] }] } }],
          ["response.completed", { response: { id: "resp_seg2", status: "completed", usage: { input_tokens: 130, output_tokens: 22 } } }],
        ];
        res.end(seg2End.map(sseFrame).join(""));
      },
      async ({ baseUrl, db }) => {
        const convId = (await apiJson("POST", baseUrl, "/api/agent/v1/conversations", { commandId: nextCmd(), title: "分段与续跑重连" })).body.id as string;
        const snap0 = (await apiJson("GET", baseUrl, `/api/agent/v1/conversations/${convId}/snapshot`)).body;
        const initialClient = await openLiveSseClient(baseUrl, convId, snap0.eventCursor);

        const sent = await apiJson("POST", baseUrl, `/api/agent/v1/conversations/${convId}/messages`, {
          commandId: nextCmd(),
          text: "正式开始分段重连作品",
          target: null,
          skillId: null,
          proposalRef: null,
          mode: "new",
          steerRequestId: null,
        });
        const requestId = sent.body.requestId as string;

        // 1) 工具执行后进入 MALFORMED_FUNCTION_CALL 中段退避期间重连：仍应恢复显示第 1 段已输出文本
        await waitUntil(() => malformedReturned);
        const midBackoffSnap = (await apiJson("GET", baseUrl, `/api/agent/v1/conversations/${convId}/snapshot`)).body;
        const midBackoffClient = await openLiveSseClient(baseUrl, convId, midBackoffSnap.eventCursor);
        await waitUntil(() => midBackoffClient.applyClientR6Text() === "第一段：正在为您建立作品目录…");

        // 2) 放行第 2 段输出前半部分：在线客户端与退避期重连客户端都应收到 replace=true 原子切换为第 2 段
        releaseAfterMalformed();
        await waitUntil(() => seg2Part1Sent && midBackoffClient.applyClientR6Text() === "第二段正式答复：作品已建立，");
        assert.equal(initialClient.applyClientR6Text(), "第二段正式答复：作品已建立，");

        // 3) 在第 2 段流式中途再次新开重连客户端：必须只恢复第 2 段内容，绝不混入第 1 段旧文本
        const seg2Snap = (await apiJson("GET", baseUrl, `/api/agent/v1/conversations/${convId}/snapshot`)).body;
        const seg2ReconnectClient = await openLiveSseClient(baseUrl, convId, seg2Snap.eventCursor);
        await waitUntil(() => seg2ReconnectClient.applyClientR6Text() === "第二段正式答复：作品已建立，");
        assert.equal(seg2ReconnectClient.applyClientR6Text().includes("第一段"), false);

        // 4) 放行第 2 段剩余增量直至完成
        releaseSeg2Rest();
        const expectedSeg2 = "第二段正式答复：作品已建立，请审阅大纲。";
        await waitUntil(() => {
          const row = db.prepare("SELECT state FROM requests WHERE id = ?").get(requestId) as { state: string } | undefined;
          return row?.state === "completed";
        });
        await waitUntil(() => seg2ReconnectClient.applyClientR6Text() === expectedSeg2);
        assert.equal(midBackoffClient.applyClientR6Text(), expectedSeg2);
        assert.equal(initialClient.applyClientR6Text(), expectedSeg2);

        initialClient.close();
        midBackoffClient.close();
        seg2ReconnectClient.close();
      },
    );
  });

  it("T2-4 >20,000 字含 Emoji 代理对长段分片回放、TextDelta Schema 校验与暂停 15ms 后续读", async () => {
    // 构造精确跨越 15,999..16,000 UTF-16 码元边界的 >22,000 码元长文本（含高低代理对 🚀🎬✨）
    const prefix15999 = "帧".repeat(15_999);
    const boundaryEmoji = "🚀🎬✨"; // 2 + 2 + 1 = 5 UTF-16 码元，首字符 🚀 高代理在 index 15999、低代理在 16000
    const middle = "长镜头叙事细节与光影调度说明。".repeat(450); // 6,300 码元
    const longPart1 = prefix15999 + boundaryEmoji + middle; // > 22,300 码元（单次大 delta 入口拆帧 + 重连分帧回放双重覆盖）
    const tailPart = "【尾段实时追加：🌅收束全片】";

    // 先对 splitUtf16Safe 做代理对边界代数不变量校验
    const directSplit = splitUtf16Safe(longPart1, 16_000);
    assert.equal(directSplit.length, 2);
    assert.equal(directSplit[0]!.length, 15_999, "15999 处高代理不得与 16000 处低代理被切开");
    assert.ok(directSplit[1]!.startsWith("🚀🎬✨"));
    assert.ok(directSplit.every(c => c.length <= 16_000 && hasNoLoneSurrogates(c)));
    assert.equal(directSplit.join(""), longPart1);

    let releaseTail!: () => void;
    const tailGate = new Promise<void>(resolve => { releaseTail = resolve; });
    let longPartSent = false;

    await withReconnectApp(
      async (_ordinal, _body, res) => {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
        // 单次发出 >22,000 码元的原始 delta，验证 executor.ts 入口自动拆帧 <= 16,000
        const startEvents: SseEvent[] = [
          ["response.created", { response: { id: "resp_long" } }],
          ["response.output_item.added", { output_index: 0, item: { type: "message", role: "assistant", content: [] } }],
          ["response.output_text.delta", { output_index: 0, content_index: 0, delta: longPart1 }],
        ];
        res.write(startEvents.map(sseFrame).join(""));
        longPartSent = true;
        await tailGate;
        const full = longPart1 + tailPart;
        const endEvents: SseEvent[] = [
          ["response.output_text.delta", { output_index: 0, content_index: 0, delta: tailPart }],
          ["response.output_item.done", { output_index: 0, item: { type: "message", role: "assistant", content: [{ type: "output_text", text: full, annotations: [] }] } }],
          ["response.completed", { response: { id: "resp_long", status: "completed", usage: { input_tokens: 100, output_tokens: 6000 } } }],
        ];
        res.end(endEvents.map(sseFrame).join(""));
      },
      async ({ baseUrl, db }) => {
        const convId = (await apiJson("POST", baseUrl, "/api/agent/v1/conversations", { commandId: nextCmd(), title: "超长段与背压回归" })).body.id as string;
        const snap0 = (await apiJson("GET", baseUrl, `/api/agent/v1/conversations/${convId}/snapshot`)).body;
        const onlineClient = await openLiveSseClient(baseUrl, convId, snap0.eventCursor);

        const sent = await apiJson("POST", baseUrl, `/api/agent/v1/conversations/${convId}/messages`, {
          commandId: nextCmd(),
          text: "生成超长分镜说明",
          target: null,
          skillId: null,
          proposalRef: null,
          mode: "new",
          steerRequestId: null,
        });
        const requestId = sent.body.requestId as string;

        await waitUntil(() => longPartSent && onlineClient.applyClientR6Text() === longPart1);
        assert.equal(onlineClient.deltas.length, 2, "executor.ts 应将 >16,000 单次原始增量拆成 2 帧合法 TextDelta");

        // 1) 正常重连客户端：同步收到 2 帧 <= 16,000 的回放帧（均通过 openLiveSseClient 内部的 TextDelta Schema 校验），且首帧 replace=true
        const midSnap = (await apiJson("GET", baseUrl, `/api/agent/v1/conversations/${convId}/snapshot`)).body;
        const reconnected = await openLiveSseClient(baseUrl, convId, midSnap.eventCursor);
        await waitUntil(() => reconnected.applyClientR6Text() === longPart1);
        assert.equal(reconnected.deltas.length, 2);
        assert.equal(reconnected.deltas[0]!.replace, true);
        assert.equal(reconnected.deltas[0]!.sequence, 0);
        assert.equal(reconnected.deltas[1]!.replace, undefined);
        assert.equal(reconnected.deltas[1]!.sequence, 1);
        assert.equal(hasNoLoneSurrogates(reconnected.deltas[0]!.text), true);
        assert.equal(hasNoLoneSurrogates(reconnected.deltas[1]!.text), true);

        // 旧游标同时有业务补读和最新进度；首帧已接受，drain 后只应收到剩余分片。
        const paused = await openLiveSseClient(baseUrl, convId, encodeEventCursor(convId, 0), true);
        await waitUntil(() => paused.applyClientR6Text() === longPart1 && paused.businessEvents.length > 0);
        assert.deepEqual(paused.deltas.map(delta => delta.text), directSplit);
        assert.ok(paused.progressEvents.length > 0);

        // 3) 放行尾段实时帧，验证重连客户端 sequence=2 无缝续接完整 >22,300 码元正文
        releaseTail();
        const expectedFull = longPart1 + tailPart;
        await waitUntil(() => {
          const row = db.prepare("SELECT state FROM requests WHERE id = ?").get(requestId) as { state: string } | undefined;
          return row?.state === "completed";
        });
        await waitUntil(() => reconnected.applyClientR6Text() === expectedFull);
        assert.equal(reconnected.deltas[2]?.sequence, 2);
        await waitUntil(() => paused.applyClientR6Text() === expectedFull);
        assert.equal(onlineClient.applyClientR6Text(), expectedFull);
        paused.close();

        onlineClient.close();
        reconnected.close();
      },
    );
  });
});
