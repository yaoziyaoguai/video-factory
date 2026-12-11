import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import { Duplex, duplexPair, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import Fastify from "fastify";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { assembleOfflineAgent } from "../src/server/agent/offline.js";
import type { ArtifactDraft, ContextStatus, TextDelta } from "../src/shared/agent/generated/contracts.js";
import { openAgentDatabase } from "../src/server/agent/db.js";
import { AgentService } from "../src/server/agent/agent-service.js";
import { EventHub } from "../src/server/agent/event-log.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { offlineServiceOptions } from "./helpers/agent-service-options.js";
import { buildFrameApp } from "../src/server/agent/app.js";
import { encodeEventCursor } from "../src/server/agent/paging.js";
import { agentRoutes } from "../src/server/agent/routes.js";

// R6 慢连接拼错进行中回复 + R7 重连事件流重复读取作品状态 的路由级验收。
// 手法沿用审计取证（output/audits/…/evidence/local-probes.mjs）：hook raw.write 让首帧
// delta 真实写入后返回 false（模拟套接字高水位），hook db.prepare / service.snapshot 计数。
// 修复后的正确行为：
//  - R6：暂态帧写不进时立即收流（连接结束，不再静默丢帧后继续送“甲丙”式残缺文本）；
//  - R7：SSE 握手只做归属核对，不再全量组装快照（0 次快照、0 次逐作品定稿查询）。
test("R6/R7：慢读时暂态增量写不进即收流；SSE 握手不再重复组装快照", async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-stream-fix-"));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const db = openAgentDatabase(directory);
  t.after(() => db.close());
  const hub = new EventHub();
  let moment = "2026-11-01T01:00:00.000Z";
  const service = new AgentService(offlineServiceOptions({ db, clock: () => moment, hub }));
  const owner = "local-owner";

  const conversation = service.createConversation(owner, { commandId: "cmd-stream", title: "慢读核对" }).conversation;
  const id = conversation.id;
  db.transaction(() => {
    for (let index = 1; index <= 51; index += 1) createWork(db, moment, { conversationId: id, ownerId: owner }, `测试作品 ${index}`);
  })();

  let finalizeQueries = 0;
  let snapCalls = 0;
  const prepare = db.prepare.bind(db);
  (db as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => {
    if (sql.includes("SELECT item_id, subject_json") && sql.includes("action = 'finalize_video'")) finalizeQueries += 1;
    return prepare(sql);
  };
  const snapshot = service.snapshot.bind(service);
  (service as unknown as { snapshot: (...args: unknown[]) => unknown }).snapshot = (...args: unknown[]) => {
    snapCalls += 1;
    return (snapshot as (...rest: unknown[]) => unknown)(...args);
  };

  const fresh = service.snapshot(owner, id);
  assert.equal(fresh.works.length, 50, "对照：快照仍只给最新 50 件（作品分页由 R8 另行处理）");
  const finalizeAfterSnapshot = finalizeQueries;

  let raw: { write: (...args: unknown[]) => boolean; end: () => void } | undefined;
  let blockFirstDelta = true;
  let announceSubscribed: (() => void) | undefined;
  const subscribed = new Promise<void>(resolve => { announceSubscribed = resolve; });
  const subscribeDeltas = hub.subscribeDeltas.bind(hub);
  (hub as unknown as { subscribeDeltas: typeof hub.subscribeDeltas }).subscribeDeltas = (...args: Parameters<typeof hub.subscribeDeltas>) => {
    const unsubscribe = subscribeDeltas(...args);
    announceSubscribed?.();
    return unsubscribe;
  };

  const app = buildFrameApp({ agent: { service, resolveOwner: () => owner, uiOrigin: "http://127.0.0.1" } });
  t.after(async () => { await app.close(); });
  app.addHook("onRequest", async (request, reply) => {
    if (!request.url.includes("/events?")) return;
    raw = reply.raw as unknown as { write: (...args: unknown[]) => boolean; end: () => void };
    const write = reply.raw.write.bind(reply.raw);
    (reply.raw as unknown as { write: (...args: unknown[]) => boolean }).write = (...args: unknown[]) => {
      const result = write(...(args as Parameters<typeof write>));
      // 首帧 delta 真实写入后谎报高水位：模拟慢客户端把套接字缓冲写满。
      if (blockFirstDelta && String(args[0]).startsWith("event: text.delta")) { blockFirstDelta = false; return false; }
      return result;
    };
  });

  // 归属核对仍生效：不存在的会话（游标属主正确）握手直接 404。
  const missing = await app.inject({ url: `/api/agent/v1/conversations/cnv-missing/events?cursor=${encodeURIComponent(encodeEventCursor("cnv-missing", 0))}` });
  assert.equal(missing.statusCode, 404, "归属/存在性核对仍拒绝未知会话");

  const baselineSnapshots = snapCalls;
  const subscription = app.inject({ url: `/api/agent/v1/conversations/${id}/events?cursor=${encodeURIComponent(fresh.eventCursor)}` });
  await Promise.race([subscribed, new Promise((_, reject) => setTimeout(() => reject(new Error("SSE 订阅未建立")), 3_000))]);

  // R7：握手只做归属核对——没有第二次完整快照，也没有逐作品定稿查询。
  assert.equal(snapCalls - baselineSnapshots, 0, "SSE 握手不再全量组装快照");
  assert.equal(finalizeQueries - finalizeAfterSnapshot, 0, "SSE 握手不再逐作品查询定稿信息");

  const emit = (sequence: number, text: string) =>
    hub.emitDelta(id, { requestId: "offline-stream", messageId: "msg-offline-stream", sequence, text });
  emit(0, "甲");
  emit(1, "乙");
  emit(2, "丙");
  const result = await subscription;
  const frames = [...result.body.matchAll(/event: text\.delta\ndata: ([^\n]+)/g)].map(match => JSON.parse(match[1] as string) as { text: string; sequence: number });
  // R6：首帧真实写入后遇高水位 → 立即收流。连接正常结束（客户端将重连取新快照），
  // 后续帧不再进入这条流；绝不允许“甲丙”式静默丢帧后继续拼接。
  assert.equal(frames.map(frame => frame.text).join(""), "甲");
  assert.equal(result.statusCode, 200);
});

async function startReplayTurn() {
  const directory = await mkdtemp(path.join(tmpdir(), "frame-http-replay-"));
  let releaseModel!: () => void;
  const gate = new Promise<void>(resolve => { releaseModel = resolve; });
  let signalStarted!: () => void;
  const started = new Promise<void>(resolve => { signalStarted = resolve; });
  const owner = "local-owner";
  const runtime = await assembleOfflineAgent({
    dataDir: directory, uiOrigin: "http://127.0.0.1",
    fauxResponses: [async () => { signalStarted(); await gate; return fauxAssistantMessage("正式答复"); }],
  });
  const { app, service } = runtime;
  const id = service.createConversation(owner, { commandId: "cmd-start", title: "分段回放" }).conversation.id;
  const receipt = (await service.sendMessage(owner, id, {
    commandId: "cmd-turn", text: "回复", mode: "new", target: null, proposalRef: null, skillId: null, steerRequestId: null,
  })).receipt;
  const messageId = `msg-${receipt.requestId.slice(4)}`;
  const emit = (sequence: number, text: string, replace = false) =>
    service.hub().emitDelta(id, { requestId: receipt.requestId, messageId, sequence, text, replace });
  const close = async () => {
    releaseModel();
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  };
  return { app, service, owner, id, receipt, messageId, emit, started, releaseModel, close };
}

test("回放续片须由客户端声明，单个源序号仍可分片并续接实时帧", { timeout: 10_000 }, async t => {
  const { app, service, owner, id, emit, started, close } = await startReplayTurn();
  t.after(close);
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  await started;
  const prefix = `${"甲".repeat(1023)}🧪\n${"乙".repeat(12000)}末尾`;
  emit(0, prefix, true);
  const url = `${origin}/api/agent/v1/conversations/${id}/events?cursor=${encodeURIComponent(service.snapshot(owner, id).eventCursor)}`;
  const open = (url: string) => {
    let wire = "";
    const request = http.get(url, res => {
      assert.equal(res.statusCode, 200);
      res.setEncoding("utf8").on("data", part => { wire += part; });
    });
    t.after(() => request.destroy());
    return () => [...wire.matchAll(/event: text\.delta\ndata: ([^\n]+)\n\n/g)].map(match => JSON.parse(match[1]!) as TextDelta);
  };
  const legacy = open(url);
  const capable = open(`${url}&deltaReplay=continuation`);
  await t.waitFor(() => assert.equal(capable().map(frame => frame.text).join(""), prefix));
  await t.waitFor(() => assert.equal(legacy()[0]?.text, prefix));
  assert.equal(legacy().length, 1);
  assert.equal(legacy()[0]!.continuation, undefined);
  assert.equal(capable()[0]!.text.length, 1023, "首片在 emoji 前结束");
  assert.equal(capable()[0]!.replace, true);
  assert.ok(capable().slice(1).every(frame => frame.sequence === 0 && frame.continuation && !frame.replace));
  assert.ok(capable()[1]!.text.startsWith("🧪\n"));

  emit(1, "实时尾帧");
  for (const frames of [legacy, capable]) {
    await t.waitFor(() => assert.equal(frames().at(-1)?.text, "实时尾帧"));
    assert.equal(frames().at(-1)?.sequence, 1);
    assert.equal(frames().at(-1)?.continuation, undefined);
    assert.equal(frames().map(frame => frame.text).join(""), prefix + "实时尾帧");
  }
});

for (const scenario of ["普通读者", "暂停后追加", "暂停后换段", "暂停中空换段", "暂停中工具草稿", "草稿排空前正文继续追加", "暂停中上下文整理", "暂停中回合完成", "等待中关闭"] as const) {
  test(`HTTP 回放五万中文码元 · ${scenario}`, { timeout: 10_000 }, async t => {
    const { app, service, owner, id, receipt, messageId, emit, started, releaseModel, close } = await startReplayTurn();
    // 使用 Node 的 HTTP 客户端、解析器及 ServerResponse。进程内字节流可确定性地暂停读取。
    const paused = scenario !== "普通读者";
    const [client, server] = duplexPair({ highWaterMark: paused ? 32_768 : 262_144 });
    Object.defineProperty(server, "remoteAddress", { value: "127.0.0.1" });
    let response!: http.ServerResponse;
    let draftBlocked = false;
    app.addHook("onRequest", async (_req, reply) => {
      response = reply.raw;
      if (paused) response.cork();
      if (scenario !== "草稿排空前正文继续追加") return;
      const write = response.write.bind(response);
      response.write = ((...args: Parameters<typeof response.write>) => {
        if (!draftBlocked && String(args[0]).startsWith("event: artifact.draft")) {
          response.cork();
          draftBlocked = true;
        }
        return write(...args);
      }) as typeof response.write;
    });
    t.after(async () => {
      client.destroy();
      server.destroy();
      await close();
    });
    await app.ready();
    await started;
    const pieces = ["甲".repeat(16_000), "乙".repeat(16_000), "丙".repeat(16_000), "丁".repeat(2_000)];
    pieces.forEach((piece, index) => emit(index, piece, index === 0));
    app.server.emit("connection", server);
    let wire = "";
    let eof = false;
    const request = http.get({
      path: `/api/agent/v1/conversations/${id}/events?cursor=${encodeURIComponent(encodeEventCursor(id, 0))}`,
      createConnection: () => client,
    }, res => {
      assert.equal(res.statusCode, 200);
      res.setEncoding("utf8").on("data", part => { wire += part; });
      if (scenario === "暂停后追加") {
        res.pause();
        setTimeout(() => res.resume(), 15);
      }
      res.once("end", () => { eof = true; });
    });
    // 客户端主动断开的一例在响应头尚在 cork 缓冲中时关闭。
    if (scenario === "等待中关闭") request.on("error", err => assert.equal((err as NodeJS.ErrnoException).code, "ECONNRESET"));
    const draft = (draftId: string, sequence: number, text: string, state: ArtifactDraft["state"] = "streaming") =>
      service.hub().emitDraft(id, { requestId: receipt.requestId, messageId, draftId, sequence, state,
        items: state === "cleared" ? [] : [{ itemIndex: 0, kind: "script", title: null, text }] });
    if (paused) {
      await t.waitFor(() => assert.equal(response?.writableNeedDrain, true), { interval: 2 });
      await delay(30);
      if (scenario === "等待中关闭") {
        assert.ok(response.listenerCount("drain") > 0);
        const closed = new Promise<void>(resolve => response.once("close", resolve));
        response.destroy();
        request.destroy();
        await closed;
        assert.equal(response.listenerCount("drain"), 0);
        return;
      }
      if (scenario === "暂停后追加") { emit(4, "戊"); emit(5, "己"); }
      if (scenario === "暂停后换段") { emit(4, "新段", true); emit(5, "末字"); }
      if (scenario === "暂停中空换段") emit(4, "", true);
      if (scenario === "暂停中工具草稿" || scenario === "暂停中回合完成") {
        draft("script", 0, "初稿");
        draft("prompt", 1, "另一个工具草稿");
        draft("script", 2, "最新稿");
        draft("script", 0, "迟到初稿");
        draft("cleared", 3, "已撤草稿");
        draft("cleared", 4, "", "cleared");
        draft("cleared", 3, "迟到撤稿");
      }
      if (scenario === "草稿排空前正文继续追加") draft("large-script", 0, "稿".repeat(32_000));
      if (scenario === "暂停中上下文整理" || scenario === "暂停中回合完成") {
        const status = (sequence: number, phase: ContextStatus["phase"], willRetry: ContextStatus["willRetry"]) =>
          service.hub().emitContextStatus(id, { requestId: receipt.requestId, sequence, phase, reason: "overflow", willRetry });
        status(0, "compacting", null);
        status(1, "compacted", true);
        status(0, "compacting", null);
      }
      assert.equal(response.writableEnded, false, "回放背压期间的暂态帧不能关流");
      if (scenario === "暂停中回合完成") {
        releaseModel();
        await t.waitFor(() => assert.equal(service.readMessage(owner, receipt.messageId).state, "completed"));
        assert.equal(service.readMessage(owner, messageId).text, "正式答复");
      }
      response.uncork();
      if (scenario === "草稿排空前正文继续追加") {
        await t.waitFor(() => assert.ok(draftBlocked && response.writableNeedDrain));
        emit(4, "戊");
        draft("large-script", 1, "", "cleared");
        response.uncork();
      }
    }
    const deltas = () => [...wire.matchAll(/event: text\.delta\ndata: ([^\n]+)\n\n/g)].map(m => JSON.parse(m[1]!) as TextDelta);
    // 首轮业务补读在回放交接后送达。终态用同一个持久事件游标交付。
    await t.waitFor(() => {
      assert.ok(wire.includes("event: business\n"));
      if (scenario === "暂停中回合完成") assert.match(wire, new RegExp(`"entityId":"${messageId}"`));
    });
    const frames = deltas();
    const expected = scenario === "暂停后换段" ? [pieces[0], "新段末字"]
      : scenario === "暂停中空换段" ? [pieces[0], ""]
      : scenario === "暂停中回合完成" ? [pieces[0]]
      : scenario === "暂停后追加" ? [...pieces, "戊己"]
      : scenario === "草稿排空前正文继续追加" ? [...pieces, "戊"] : pieces;
    assert.deepEqual(frames.map(frame => frame.text), expected);
    assert.equal(frames[0]!.replace, true);
    if (scenario === "暂停后换段" || scenario === "暂停中空换段") assert.equal(frames[1]!.replace, true);
    assert.ok(wire.includes("event: request.progress\n"));
    const drafts = [...wire.matchAll(/event: artifact\.draft\ndata: ([^\n]+)/g)].map(match => JSON.parse(match[1]!) as ArtifactDraft);
    assert.deepEqual(drafts.map(frame => [frame.draftId, frame.sequence, frame.items[0]?.text.length]), scenario === "暂停中工具草稿"
      ? [["script", 2, 3], ["prompt", 1, 7]] : scenario === "草稿排空前正文继续追加"
      ? [["large-script", 0, 32_000], ["large-script", 1, undefined]] : []);
    const statuses = [...wire.matchAll(/event: context\.status\ndata: ([^\n]+)/g)].map(match => JSON.parse(match[1]!) as ContextStatus);
    assert.deepEqual(statuses.map(frame => [frame.sequence, frame.phase]), scenario === "暂停中上下文整理" ? [[1, "compacted"]] : []);
    assert.equal(eof, false);
    if (scenario !== "暂停中回合完成") {
      emit(6, "实时尾字");
      await t.waitFor(() => assert.equal(deltas().at(-1)?.text, "实时尾字"));
      assert.ok(deltas().every((frame, i, all) => !i || frame.sequence > all[i - 1]!.sequence));
    }
  });
}

test("Node HTTP · 回放在 6.9 秒和 13.8 秒继续排空，跨过 15 秒心跳并续接实时帧", { timeout: 10_000 }, async t => {
  const { app, service, owner, id, emit, started, close } = await startReplayTurn();
  const [client, socket] = duplexPair({ highWaterMark: 32_768 });
  Object.defineProperty(socket, "remoteAddress", { value: "127.0.0.1" });
  let raw!: http.ServerResponse;
  let paceReplay = true;
  let drains = 0;
  app.addHook("onRequest", async (_req, reply) => {
    raw = reply.raw;
    socket.cork();
    raw.on("drain", () => {
      drains++;
      if (paceReplay) socket.cork();
    });
  });
  await app.ready();
  await started;
  const parts = Array.from({ length: 20 }, (_, i) => String.fromCharCode(0x4e00 + i).repeat(5_000));
  parts.forEach((part, i) => emit(i, part, i === 0));
  const cursor = service.snapshot(owner, id).eventCursor;
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setInterval"] });
  const tick = (ms: number) => { now += ms; t.mock.timers.tick(ms); };
  app.server.emit("connection", socket);
  let wire = "";
  let ended = false;
  const request = http.get({
    path: `/api/agent/v1/conversations/${id}/events?cursor=${encodeURIComponent(cursor)}`,
    createConnection: () => client,
  }, response => {
    response.setEncoding("utf8").on("data", part => { wire += part; });
    response.once("end", () => { ended = true; });
  });
  t.after(async () => {
    request.destroy();
    socket.destroy();
    await close();
  });
  const text = () => [...wire.matchAll(/event: text\.delta\ndata: ([^\n]+)\n\n/g)]
    .map(match => (JSON.parse(match[1]!) as TextDelta).text).join("");
  await t.waitFor(() => assert.ok(raw?.writableNeedDrain));
  let delivered = 0;
  for (let step = 1; step <= 2; step++) {
    tick(6_900);
    socket.uncork();
    await t.waitFor(() => {
      assert.equal(drains, step);
      assert.ok(socket.writableCorked && raw.writableNeedDrain);
      assert.ok(wire.length > delivered);
    });
    delivered = wire.length;
  }
  assert.ok(text().length < 100_000);
  tick(1_200);
  assert.equal(raw.writableEnded || raw.destroyed, false);
  assert.doesNotMatch(wire, /^: heartbeat/m);
  paceReplay = false;
  socket.uncork();
  await t.waitFor(() => assert.equal(text(), parts.join("")));
  assert.equal(ended, false);
  emit(20, "实时尾字");
  await t.waitFor(() => assert.equal(text(), parts.join("") + "实时尾字"));
  tick(15_000);
  await t.waitFor(() => assert.match(wire, /^: heartbeat/m));
});

for (const stopped of [false, true]) {
  test(`Node HTTP · 无 drain 时${stopped ? "完全停读会释放回放和传输" : "持续读字节可跨过心跳并续接实时帧"}`, { timeout: 10_000 }, async t => {
    const { app, service, owner, id, emit, started, close } = await startReplayTurn();
    const [client, peer] = duplexPair({ highWaterMark: 8_192 });
    let pending: { bytes: Buffer; done: () => void } | undefined;
    const transport = new Writable({
      highWaterMark: 4_096,
      write(bytes: Buffer, _encoding, done) { pending = { bytes, done }; },
    });
    const socket = Duplex.from({ readable: peer, writable: transport });
    Object.defineProperty(socket, "remoteAddress", { value: "127.0.0.1" });
    const deliver = async (budget: number): Promise<number> => {
      let delivered = 0;
      while (pending && delivered < budget) {
        const size = Math.min(pending.bytes.length, budget - delivered);
        peer.write(pending.bytes.subarray(0, size));
        delivered += size;
        if (size === pending.bytes.length) {
          const { done } = pending;
          pending = undefined;
          done();
        } else {
          pending.bytes = pending.bytes.subarray(size);
        }
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      return delivered;
    };

    const hub = service.hub();
    let unsubscriptions = 0;
    const track = <Args extends unknown[]>(subscribe: (...args: Args) => () => void) => (...args: Args) => {
      const unsubscribe = subscribe(...args);
      return () => { unsubscribe(); unsubscriptions++; };
    };
    t.mock.method(hub, "subscribe", track(hub.subscribe.bind(hub)));
    t.mock.method(hub, "subscribeDeltas", track(hub.subscribeDeltas.bind(hub)));
    t.mock.method(hub, "subscribeDrafts", track(hub.subscribeDrafts.bind(hub)));
    t.mock.method(hub, "subscribeContextStatus", track(hub.subscribeContextStatus.bind(hub)));
    t.mock.method(hub, "subscribeProgress", track(hub.subscribeProgress.bind(hub)));
    let raw!: http.ServerResponse;
    let drains = 0;
    let writes = 0;
    app.addHook("onRequest", async (_req, reply) => {
      raw = reply.raw;
      raw.on("drain", () => { drains++; });
      const write = raw.write.bind(raw);
      raw.write = ((...args: Parameters<typeof raw.write>) => { writes++; return write(...args); }) as typeof raw.write;
    });
    await app.ready();
    await started;
    const parts = Array.from({ length: 20 }, (_, i) => `🧪${i}\n`.padEnd(5_000, String.fromCharCode(0x4e00 + i)));
    parts.forEach((part, i) => emit(i, part, i === 0));
    const cursor = service.snapshot(owner, id).eventCursor;
    let now = 0;
    t.mock.method(performance, "now", () => now);
    t.mock.timers.enable({ apis: ["setInterval"] });
    const advance = () => { now += 1_000; t.mock.timers.tick(1_000); };
    app.server.emit("connection", socket);
    let wire = "";
    let ended = false;
    let responseError: Error | undefined;
    const request = http.get({
      path: `/api/agent/v1/conversations/${id}/events?cursor=${encodeURIComponent(cursor)}`,
      createConnection: () => client,
    }, response => {
      assert.equal(response.statusCode, 200);
      response.setEncoding("utf8").on("data", part => { wire += part; });
      response.once("end", () => { ended = true; });
      response.once("error", error => { responseError = error; });
    });
    request.on("error", error => { responseError = error; });
    t.after(async () => {
      request.destroy();
      socket.destroy();
      transport.destroy();
      await close();
    });
    await t.waitFor(() => assert.ok(raw?.writableNeedDrain && pending));

    if (stopped) {
      while (now < 6_000) advance();
      assert.equal(await deliver(8_000), 8_000);
      const completeLate = pending!.done;
      while (now < 20_000) advance();
      assert.equal(raw.writableEnded || raw.destroyed, false, "距最后一次进展还不到 15 秒");
      while (now < 25_000) advance();
      await t.waitFor(() => assert.ok(raw.destroyed && socket.destroyed, "停读后底层传输必须关闭"));
      assert.equal(unsubscriptions, 5);
      assert.equal(raw.listenerCount("drain"), 1, "只保留测试监听器");
      const writesAtClose = writes;
      const wireAtClose = wire;
      completeLate();
      emit(20, "晚到增量");
      hub.notifyCommitted(id);
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(writes, writesAtClose);
      assert.equal(wire, wireAtClose);
      return;
    }

    // 只交付部分物理写入，让客户端一直收字节，但 15 秒内底层队列从未整批排空。
    for (let second = 0; second < 15; second++) {
      assert.equal(await deliver(4_000), 4_000);
      advance();
    }
    assert.equal(drains, 0);
    assert.ok(Buffer.byteLength(wire) > 50_000);
    assert.equal(raw.writableEnded || raw.destroyed, false, "无 drain 但有字节到达时不能结束回放");
    assert.doesNotMatch(wire, /^: heartbeat/m);
    const deltas = () => [...wire.matchAll(/event: text\.delta\ndata: ([^\n]+)\n\n/g)].map(match => JSON.parse(match[1]!) as TextDelta);
    const expected = parts.join("");
    await deliver(350_000);
    await t.waitFor(() => assert.equal(deltas().map(frame => frame.text).join(""), expected));
    assert.deepEqual(deltas().map(frame => frame.sequence), [13, 14, 15, 16, 17, 18, 19]);
    assert.deepEqual(deltas().filter(frame => frame.replace).map(frame => frame.sequence), [13]);
    emit(20, "实时尾字");
    await t.waitFor(() => assert.ok(pending));
    await deliver(4_000);
    await t.waitFor(() => assert.equal(deltas().at(-1)?.text, "实时尾字"));
    assert.equal(deltas().map(frame => frame.text).join(""), expected + "实时尾字");
    assert.equal(raw.writableEnded || raw.destroyed || ended, false);
    assert.equal(unsubscriptions, 0);
    assert.equal(responseError, undefined);
  });
}

for (const authorization of ["到期", "吊销"] as const) {
  test(`Node HTTP · 回放背压中授权${authorization}，关闭传输并清理待发状态`, { timeout: 10_000 }, async t => {
    const { service, owner, id, receipt, messageId, emit, started, close } = await startReplayTurn();
    const app = Fastify();
    const expiresAt = authorization === "到期" ? 15_000 : 60_000;
    let now = 10_000;
    let revoked = false;
    app.register(agentRoutes, { prefix: "/api/agent/v1", service, resolveOwner: () => revoked ? null : owner, uiOrigin: "http://127.0.0.1",
      sessionAuthorization: { expiresAtMs: () => expiresAt, nowMs: () => now } });
    let raw!: http.ServerResponse;
    app.addHook("onRequest", async (_request, reply) => { raw = reply.raw; raw.cork(); });
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    await started;
    emit(0, "甲".repeat(50_000), true);
    const cursor = service.snapshot(owner, id).eventCursor;
    t.mock.timers.enable({ apis: ["setInterval"] });
    let wire = "";
    let transportError: NodeJS.ErrnoException | undefined;
    const recordError = (error: NodeJS.ErrnoException) => { transportError = error; };
    const request = http.get(`${origin}/api/agent/v1/conversations/${id}/events?cursor=${encodeURIComponent(cursor)}`, response => {
      response.setEncoding("utf8").on("data", part => { wire += part; });
      response.on("error", recordError);
    });
    request.on("error", recordError);
    t.after(async () => {
      request.destroy();
      await app.close();
      await close();
    });
    await t.waitFor(() => assert.ok(raw?.writableNeedDrain));
    const socket = raw.socket!;
    service.hub().emitDraft(id, { requestId: receipt.requestId, messageId, draftId: "expires", sequence: 0, state: "streaming", items: [] });
    assert.equal(raw.writableEnded || raw.destroyed, false);
    revoked = authorization === "吊销";
    now += 5_000;
    t.mock.timers.tick(5_000);
    await t.waitFor(() => assert.ok(raw.destroyed && socket.destroyed && transportError?.code === "ECONNRESET"));
    assert.equal(raw.listenerCount("drain"), 0);
    assert.doesNotMatch(wire, /event: artifact\.draft/);
  });
}

for (const layer of ["ServerResponse", "socket"] as const) {
  test(`Node HTTP · ${layer}.uncork 后首轮与重连都回放十万字并续接实时帧`, { timeout: 10_000 }, async t => {
    const { app, service, owner, id, messageId, emit, started, releaseModel, close } = await startReplayTurn();
    t.after(close);
    let raw!: http.ServerResponse;
    app.addHook("onRequest", async (_req, reply) => {
      raw = reply.raw;
      (layer === "ServerResponse" ? raw : raw.socket!).cork();
    });
    await app.ready();
    await started;
    const parts = Array.from({ length: 20 }, (_, i) => String.fromCharCode(0x4e00 + i).repeat(5_000));
    const expected = parts.join("");
    parts.forEach((part, i) => emit(i, part, i === 0));
    const cursor = service.snapshot(owner, id).eventCursor;

    for (const visit of ["首轮", "重连"]) {
      // 底层可一次接受整批字节，HTTP 分块缓冲仍有自己的高水位。
      const [client, peer] = duplexPair({ highWaterMark: 512 * 1024 });
      const socket = Duplex.from({ readable: peer, writable: peer });
      Object.defineProperty(socket, "remoteAddress", { value: "127.0.0.1" });
      app.server.emit("connection", socket);
      let wire = "";
      let ended = false;
      const request = http.get({
        path: `/api/agent/v1/conversations/${id}/events?cursor=${encodeURIComponent(cursor)}`,
        createConnection: () => client,
      }, res => {
        assert.equal(res.statusCode, 200);
        res.setEncoding("utf8").on("data", part => { wire += part; });
        res.once("end", () => { ended = true; });
      });
      const deltas = () => [...wire.matchAll(/event: text\.delta\ndata: ([^\n]+)\n\n/g)].map(m => JSON.parse(m[1]!) as TextDelta);
      try {
        await t.waitFor(() => assert.ok(raw?.socket === socket && raw.writableNeedDrain));
        const buffered = raw.writableLength;
        assert.ok(buffered > 0 && buffered < Buffer.byteLength(expected));
        await delay(30);
        assert.equal(raw.writableLength, buffered);
        assert.equal(socket.writableNeedDrain, layer === "socket");
        (layer === "ServerResponse" ? raw : socket).uncork();
        if (layer === "ServerResponse") {
          assert.equal(raw.writableLength, 0);
          assert.equal(socket.writableLength, 0);
          assert.equal(socket.writableNeedDrain, false);
          if (visit === "重连") {
            // HTTP 缓冲已经排空，随后底层被 cork。即使写回调已完成也要等底层恢复。
            socket.cork();
            await t.waitFor(() => assert.ok(wire.includes("event: text.delta\n")));
            assert.ok(raw.writableNeedDrain && !socket.writableNeedDrain);
            const received = wire;
            service.hub().notifyCommitted(id);
            assert.equal(socket.writableLength, 0, "底层仍被 cork 时不能提交回放续块");
            assert.equal(wire, received);
            socket.uncork();
            service.hub().notifyCommitted(id);
          }
        }
        await t.waitFor(() => assert.equal(deltas().reduce((sum, delta) => sum + delta.text.length, 0), expected.length, visit),
          { timeout: 1_200 });
        assert.equal(deltas().map(delta => delta.text).join(""), expected);
        assert.deepEqual(deltas().map(delta => delta.sequence), [13, 14, 15, 16, 17, 18, 19]);
        assert.ok(deltas()[0]!.replace);
        if (visit === "重连") {
          emit(20, "实时尾字");
          await t.waitFor(() => assert.equal(deltas().at(-1)?.text, "实时尾字"));
          releaseModel();
          await t.waitFor(() => assert.ok(wire.includes(`"entityId":"${messageId}"`)));
          const message = service.readMessage(owner, messageId);
          assert.equal(message.state, "completed");
          assert.equal(message.text, "正式答复");
        }
        assert.equal(ended, false);
      } finally {
        request.destroy();
        socket.destroy();
      }
    }
  });
}
