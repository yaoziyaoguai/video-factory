import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { openAgentDatabase } from "../src/server/agent/db.js";
import { emptyReferences, insertMessage, insertQueuedRequest } from "../src/server/agent/conversation-store.js";
import { AgentError } from "../src/server/agent/errors.js";
import { importMaterial, openCandidatePreview, persistSearchBatch } from "../src/server/agent/material-store.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { downloadWithinBounds, StockUnavailableError, type HttpFetch } from "../src/server/agent/stock-http.js";
import {
  downloadVideoWithRange,
  getActiveRangeConnectionCount,
  parseStrictContentRange,
  ProcessRangeLimiter,
  resolveRangeIdentity,
  type StockRangeTuning,
} from "../src/server/agent/stock-range-download.js";
import { STOCK_PROVIDERS, StockClient } from "../src/server/agent/stock-providers.js";
import { systemClock } from "../src/server/agent/util.js";

const execFileAsync = promisify(execFile);

function sha256(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

/** 用真实 ffmpeg 合成最小合法 MP4 并追加含可验证伪随机载荷的 free box 至目标字节数，确保 ffprobe 与摘要检验真实有效。 */
async function makeSizedDeterministicMp4(dir: string, targetBytes: number): Promise<Buffer> {
  const baseFile = path.join(dir, "base.mp4");
  await execFileAsync("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", "color=c=navy:s=320x180:r=24:d=1",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
    baseFile,
  ]);
  const base = await readFile(baseFile);
  assert.ok(targetBytes > base.byteLength + 16, "targetBytes 须大于基础 MP4 长度");
  const out = Buffer.alloc(targetBytes);
  base.copy(out, 0);
  const freeSize = targetBytes - base.byteLength;
  out.writeUInt32BE(freeSize, base.byteLength);
  out.write("free", base.byteLength + 4, "ascii");
  // 用确定性非重复字节填充 free box，确保任意位置的头尾重叠与偏移错位都能被逐字节检出。
  let x = 0x9e3779b9;
  for (let i = base.byteLength + 8; i < targetBytes; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

/** 构造用于 importMaterial 端到端测试的最小 SQLite 会话、运行中请求与单个素材候选。 */
function seedRunningImportFixture(
  db: ReturnType<typeof openAgentDatabase>,
  input: {
    provider: "pixabay" | "pexels" | "incompetech";
    kind: "video" | "image" | "audio";
    downloadUrl: string;
    previewUrl?: string | null;
  },
) {
  const ownerId = "owner-range";
  const conversationId = "conv-range";
  const requestId = "req-range";
  const messageId = "msg-range";
  const now = "2026-12-20T09:00:00.000Z";
  db.prepare(
    "INSERT INTO conversations(id,owner_id,title,created_seq,pi_session_id,created_at,updated_at) VALUES(?,?,?,1,'pi-sess-range',?,?)",
  ).run(conversationId, ownerId, "Range下载测试", now, now);
  insertMessage(db, now, {
    id: messageId,
    conversationId,
    ownerId,
    requestId,
    role: "user",
    kind: "chat",
    state: "running",
    text: "采用素材",
    target: null,
    references: emptyReferences(),
    createdSeq: 1,
  });
  insertQueuedRequest(db, now, {
    id: requestId,
    conversationId,
    ownerId,
    commandId: "cmd-1",
    text: "采用素材",
    target: null,
    skillId: null,
    modelId: null,
    queueSeq: 1,
    messageId,
  });
  db.prepare("UPDATE requests SET state='running', execution_epoch=1 WHERE id=?").run(requestId);

  const candidateId = "cand-range-1";
  const { batch } = persistSearchBatch(
    db,
    () => now,
    { ownerId, conversationId, requestId },
    { query: { query: "ocean", kind: input.kind, limit: 1, provider: input.provider }, toolCallId: "tc-1", workId: null },
    [{
      candidateId,
      downloadUrl: input.downloadUrl,
      candidate: {
        candidateId,
        provider: input.provider,
        providerAssetId: "83880",
        kind: input.kind,
        title: "测试素材",
        sourceUrl: "https://pixabay.com/videos/id-83880/",
        creatorName: "TestAuthor",
        creatorUrl: null,
        previewUrl: input.previewUrl ?? null,
        width: input.kind === "audio" ? null : 320,
        height: input.kind === "audio" ? null : 180,
        durationMs: input.kind === "image" ? null : 1000,
        licenseUrl: "https://pixabay.com/service/license-summary/",
      },
    }],
  );
  return { ownerId, conversationId, requestId, batchId: batch.batchId, candidateId };
}

function parseClientRange(header: string | null, total: number): { start: number; end: number } | null {
  if (!header) return null;
  const m = /^bytes=(\d+)-(\d*)$/i.exec(header.trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] === "" ? total - 1 : Math.min(total - 1, Number(m[2]));
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= total || end < start) return null;
  return { start, end };
}

/** 构造内存受控 Range fetch，支持固定每片延时、乱序到达、漂移注入与取消监听。 */
function makeMockRangeFetch(
  data: Uint8Array,
  options: {
    headers?: Record<string, string>;
    delayForRange?: (start: number, end: number, reqIndex: number) => number;
    sliceSize?: number;
    onRequest?: (info: { url: string; range: string | null; ifRange: string | null; index: number; signal?: AbortSignal | null }) => Response | void;
    mutateResponse?: (info: { index: number; start: number; end: number; slice: Uint8Array }) => {
      status?: number;
      headers?: Record<string, string>;
      body?: Uint8Array | ReadableStream<Uint8Array>;
    } | void;
  } = {},
) {
  let reqCount = 0;
  let active = 0;
  let peakActive = 0;
  const requests: Array<{ url: string; range: string | null; ifRange: string | null }> = [];
  const abortedSignals: AbortSignal[] = [];

  const fetchImpl: HttpFetch = async (url, init) => {
    const index = ++reqCount;
    const hdrs = new Headers(init?.headers);
    const rangeHeader = hdrs.get("range");
    const ifRange = hdrs.get("if-range");
    requests.push({ url, range: rangeHeader, ifRange });
    const sig = init?.signal ?? null;
    if (sig?.aborted) throw sig.reason ?? new DOMException("Aborted", "AbortError");
    sig?.addEventListener("abort", () => abortedSignals.push(sig), { once: true });

    const override = options.onRequest?.({ url, range: rangeHeader, ifRange, index, signal: sig });
    if (override) return override;

    const total = data.byteLength;
    const baseHeaders = options.headers ?? {};

    if (!rangeHeader) {
      active++;
      peakActive = Math.max(peakActive, active);
      const stream = new ReadableStream<Uint8Array>({
        async start(ctrl) {
          try {
            const step = options.sliceSize ?? 32 * 1024;
            for (let off = 0; off < total; off += step) {
              if (sig?.aborted) { ctrl.error(sig.reason ?? new DOMException("Aborted", "AbortError")); return; }
              ctrl.enqueue(data.subarray(off, Math.min(total, off + step)));
            }
            ctrl.close();
          } finally { active--; }
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-length": String(total), ...baseHeaders },
      });
    }

    const parsed = parseClientRange(rangeHeader, total);
    if (!parsed) {
      return new Response(null, { status: 416, headers: { "content-range": `bytes */${total}` } });
    }
    const { start, end } = parsed;
    const slice = Uint8Array.from(data.subarray(start, end + 1));
    const mutated = options.mutateResponse?.({ index, start, end, slice });
    if (mutated) {
      const respHeaders = mutated.headers ?? {
        "content-range": `bytes ${start}-${end}/${total}`,
        "content-length": String(slice.byteLength),
        ...baseHeaders,
      };
      return new Response((mutated.body ?? slice) as BodyInit, {
        status: mutated.status ?? 206,
        headers: respHeaders,
      });
    }

    active++;
    peakActive = Math.max(peakActive, active);
    const waitMs = options.delayForRange?.(start, end, index) ?? 0;
    const step = options.sliceSize ?? 16 * 1024;
    const stream = new ReadableStream<Uint8Array>({
      async start(ctrl) {
        try {
          if (waitMs > 0) await delay(waitMs, undefined, { signal: sig ?? undefined });
          for (let off = 0; off < slice.byteLength; off += step) {
            if (sig?.aborted) { ctrl.error(sig.reason ?? new DOMException("Aborted", "AbortError")); return; }
            ctrl.enqueue(slice.subarray(off, Math.min(slice.byteLength, off + step)));
          }
          ctrl.close();
        } catch (err) {
          ctrl.error(err);
        } finally {
          active--;
        }
      },
    });
    return new Response(stream, {
      status: 206,
      headers: {
        "content-range": `bytes ${start}-${end}/${total}`,
        "content-length": String(slice.byteLength),
        ...baseHeaders,
      },
    });
  };

  return {
    fetchImpl,
    requests,
    abortedSignals,
    get peakActive() { return peakActive; },
    get reqCount() { return reqCount; },
  };
}

test("本地固定限速实测：无 ETag 但 Pixabay 固定版本路径 + public 长缓存并发 Range 明显提速、真实摘要完全一致、进度严格单调按序且代理分发器生效", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-stock-range-speed-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const totalBytes = 3 * 1024 * 1024; // 3 MiB 真实合法 MP4
  const videoBytes = await makeSizedDeterministicMp4(dir, totalBytes);
  const expectedDigest = sha256(videoBytes);

  // 本地真实 HTTP 服务器：每连接固定限速 512 KiB/s（每 25ms 发 12.8 KiB），模拟北京 Pixabay 无 ETag + public 长缓存 + 206
  const bytesPerTick = 16 * 1024;
  const tickMs = 30; // ~533 KiB/s 单连接（3 MiB 单流约 5.6s，4 并发约 2.1s）
  let serverActive = 0;
  let serverPeakActive = 0;
  let serverRangeRequests = 0;
  const server = http.createServer((req, res) => {
    const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : null;
    const commonHeaders: Record<string, string> = {
      "content-type": "video/mp4",
      "accept-ranges": "bytes",
      "cache-control": "public, max-age=31536000",
    };
    let start = 0;
    let end = totalBytes - 1;
    let status = 200;
    if (rangeHeader) {
      serverRangeRequests++;
      const parsed = parseClientRange(rangeHeader, totalBytes);
      if (!parsed) {
        res.writeHead(416, { "content-range": `bytes */${totalBytes}` });
        res.end();
        return;
      }
      start = parsed.start;
      end = parsed.end;
      status = 206;
      commonHeaders["content-range"] = `bytes ${start}-${end}/${totalBytes}`;
    }
    commonHeaders["content-length"] = String(end - start + 1);
    res.writeHead(status, commonHeaders);

    serverActive++;
    serverPeakActive = Math.max(serverPeakActive, serverActive);
    let cursor = start;
    let closed = false;
    const finish = () => {
      if (closed) return;
      closed = true;
      serverActive--;
    };
    res.on("close", finish);
    req.on("close", finish);

    const pump = () => {
      if (closed) return;
      const nextEnd = Math.min(end + 1, cursor + bytesPerTick);
      const ok = res.write(videoBytes.subarray(cursor, nextEnd));
      cursor = nextEnd;
      if (cursor > end) {
        res.end();
        finish();
        return;
      }
      const schedule = () => {
        if (!closed) setTimeout(pump, tickMs);
      };
      if (ok) schedule();
      else res.once("drain", schedule);
    };
    setTimeout(pump, tickMs);
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const port = addr.port;

  // 通过 getGlobalDispatcher() 代理映射到本机服务器，同时核验 undici 代理分发器完整生效
  const previousDispatcher = getGlobalDispatcher();
  const localAgent = new Agent({ connections: 16 });
  let dispatchedOrigins = 0;
  const mappedDispatcher = localAgent.compose(dispatch => (opts, handler) => {
    const originHost = new URL(String(opts.origin)).host;
    assert.equal(originHost, "cdn.pixabay.com");
    dispatchedOrigins++;
    return dispatch({ ...opts, origin: `http://127.0.0.1:${port}` }, handler);
  });
  setGlobalDispatcher(mappedDispatcher);
  t.after(async () => {
    setGlobalDispatcher(previousDispatcher);
    await localAgent.close();
  });

  const videoUrl = "https://cdn.pixabay.com/video/2021/08/04/83880-585600454_large.mp4";
  const pixabayAdapter = STOCK_PROVIDERS.pixabay;

  // 1) 对照组：旧单流下载（accelerateRange=false）
  const singleChunks: Buffer[] = [];
  const t0Single = performance.now();
  await downloadWithinBounds({
    url: videoUrl,
    rules: { mediaHosts: pixabayAdapter.mediaHosts, isImmutableMediaPath: pixabayAdapter.isImmutableMediaPath },
    maxBytes: 10 * 1024 * 1024,
    fetchImpl: fetch,
    accelerateRange: false,
  }, async stream => {
    for await (const chunk of stream) singleChunks.push(Buffer.from(chunk));
  });
  const singleMs = performance.now() - t0Single;
  const singleBuf = Buffer.concat(singleChunks);
  assert.equal(singleBuf.byteLength, totalBytes);
  assert.equal(sha256(singleBuf), expectedDigest);
  assert.equal(serverPeakActive, 1, "单流对照并发必须为 1");
  assert.equal(serverRangeRequests, 0, "单流对照不得发 Range");

  // 2) 实验组：通过真实 importMaterial（默认生产参数 + onProgress + ffprobe + ProductionBlobs）采用视频
  serverPeakActive = 0;
  serverRangeRequests = 0;
  const db = openAgentDatabase(path.join(dir, "db-main"));
  t.after(() => db.close());
  const blobs = new ProductionBlobs(db, dir, systemClock);
  const fixture = seedRunningImportFixture(db, { provider: "pixabay", kind: "video", downloadUrl: videoUrl });
  const stockClient = new StockClient({ pixabay: { enabled: true, apiKey: "test-key" } }, fetch);
  const progressEvents: Array<{ received: number; total: number | undefined }> = [];

  const t0Accel = performance.now();
  const imported = await importMaterial(
    db,
    systemClock,
    blobs,
    path.join(dir, "work"),
    stockClient,
    { ownerId: fixture.ownerId, conversationId: fixture.conversationId, requestId: fixture.requestId },
    { executionEpoch: 1 },
    fixture.candidateId,
    undefined,
    undefined,
    (receivedBytes, total) => {
      progressEvents.push({ received: receivedBytes, total });
    },
  );
  const accelMs = performance.now() - t0Accel;
  t.diagnostic(JSON.stringify({ totalBytes, singleMs: Math.round(singleMs), accelMs: Math.round(accelMs), serverPeakActive, serverRangeRequests, progressCount: progressEvents.length }));

  const storedBytes = await readFile(blobs.filePath(imported.digest));
  assert.equal(storedBytes.byteLength, totalBytes);
  assert.equal(sha256(storedBytes), expectedDigest, "并发 Range 拼接后的完整文件摘要必须与原片逐字节一致");
  assert.equal(imported.mimeType, "video/mp4");
  assert.deepEqual(imported.dimensions, { width: 320, height: 180 });
  assert.ok(serverPeakActive >= 2 && serverPeakActive <= 4, `慢速大视频并发度应落入 2..4，实际=${serverPeakActive}`);
  assert.ok(serverRangeRequests >= 3, "应发出多片 Range 请求");
  assert.ok(accelMs < singleMs * 0.7, `并发 Range 应显著快于单流（single=${Math.round(singleMs)}ms, accel=${Math.round(accelMs)}ms）`);
  assert.ok(dispatchedOrigins > 1, "应经由全局 undici 分发器发出请求");
  assert.equal(getActiveRangeConnectionCount(), 0, "完成后进程级并发配额必须归零");

  // 进度回调严格按序单调递增、不重复计、不超总量、尾值等于真实总长
  assert.ok(progressEvents.length >= 2);
  let prev = 0;
  for (const ev of progressEvents) {
    assert.ok(ev.received > prev, `进度必须严格单调递增：prev=${prev}, cur=${ev.received}`);
    assert.equal(ev.total, totalBytes);
    assert.ok(ev.received <= totalBytes);
    prev = ev.received;
  }
  assert.equal(progressEvents.at(-1)!.received, totalBytes);
});

test("稳定标识判定、快链路单续传不碎切、200/未知总量进度、以及预览/图片/音频保持单流", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-stock-range-rules-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const pixabayRules = { mediaHosts: STOCK_PROVIDERS.pixabay.mediaHosts, isImmutableMediaPath: STOCK_PROVIDERS.pixabay.isImmutableMediaPath };
  const pexelsRules = { mediaHosts: STOCK_PROVIDERS.pexels.mediaHosts };

  // 1) resolveRangeIdentity 单元测试：强 ETag / Last-Modified / 仅已知适配器显式版本路径+public长缓存；绝不凭通用日期/UUID猜稳定
  assert.deepEqual(
    resolveRangeIdentity("https://videos.pexels.com/a.mp4", { etag: '"v1-abc"', lastModified: null, cacheControl: null }, pexelsRules),
    { kind: "etag", etag: '"v1-abc"' },
  );
  assert.equal(
    resolveRangeIdentity("https://videos.pexels.com/a.mp4", { etag: 'W/"weak"', lastModified: "Wed, 21 Oct 2025 07:28:00 GMT", cacheControl: "public, max-age=31536000" }, pixabayRules),
    null,
    "弱 ETag 必须保守拒绝并发",
  );
  assert.deepEqual(
    resolveRangeIdentity("https://videos.pexels.com/a.mp4", { etag: null, lastModified: "Wed, 21 Oct 2025 07:28:00 GMT", cacheControl: "public, max-age=300" }, pexelsRules),
    { kind: "last-modified", lastModified: "Wed, 21 Oct 2025 07:28:00 GMT" },
  );
  assert.equal(
    resolveRangeIdentity("https://videos.pexels.com/a.mp4", { etag: null, lastModified: "Wed, 21 Oct 2025 07:28:00 GMT", cacheControl: "no-store" }, pexelsRules),
    null,
    "no-store 不得并发",
  );
  assert.deepEqual(
    resolveRangeIdentity("https://cdn.pixabay.com/video/2021/08/04/83880-585600454_large.mp4", { etag: null, lastModified: null, cacheControl: "public, max-age=31536000" }, pixabayRules),
    { kind: "immutable-path", resolvedUrl: "https://cdn.pixabay.com/video/2021/08/04/83880-585600454_large.mp4" },
  );
  // 未声明 isImmutableMediaPath 的来源即使有日期+数字或 UUID + public 长缓存也不得猜测并发
  assert.equal(
    resolveRangeIdentity("https://videos.pexels.com/video/2021/08/04/83880-585600454_large.mp4", { etag: null, lastModified: null, cacheControl: "public, max-age=31536000" }, pexelsRules),
    null,
  );
  assert.equal(
    resolveRangeIdentity("https://videos.pexels.com/550e8400-e29b-41d4-a716-446655440000.mp4", { etag: null, lastModified: null, cacheControl: "public, max-age=31536000, immutable" }, pexelsRules),
    null,
  );
  // 重复歧义校验头绝不降格成缺失去匹配下一档规则
  assert.equal(
    resolveRangeIdentity("https://cdn.pixabay.com/video/2021/08/04/83880-585600454_large.mp4", { etag: "ambiguous", lastModified: "Wed, 21 Oct 2025 07:28:00 GMT", cacheControl: "public, max-age=31536000" }, pixabayRules),
    null,
    "歧义 ETag 不得降格成缺失并滑向 Last-Modified/固定路径",
  );
  assert.equal(
    resolveRangeIdentity("https://cdn.pixabay.com/video/2021/08/04/83880-585600454_large.mp4", { etag: null, lastModified: "ambiguous", cacheControl: "public, max-age=31536000" }, pixabayRules),
    null,
    "歧义 Last-Modified 不得降格成缺失并滑向固定路径",
  );
  // Pixabay 带查询串、private、短缓存或非版本化路径一律保守拒绝
  for (const [url, cc] of [
    ["https://cdn.pixabay.com/video/2021/08/04/83880-585600454_large.mp4?token=1", "public, max-age=31536000"],
    ["https://cdn.pixabay.com/video/2021/08/04/83880-585600454_large.mp4", "private, max-age=31536000"],
    ["https://cdn.pixabay.com/video/2021/08/04/83880-585600454_large.mp4", "public, max-age=300"],
    ["https://cdn.pixabay.com/video/latest.mp4", "public, max-age=31536000"],
  ] as const) {
    assert.equal(resolveRangeIdentity(url, { etag: null, lastModified: null, cacheControl: cc }, pixabayRules), null, `应保守拒绝：${url} (${cc})`);
  }

  // 2) 运行时无稳定标识：首块 206 探测发现无标识 -> 零写入前销毁探测并回退 1 次原子单流 GET
  const payload = Buffer.alloc(128 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff;
  const unstableMock = makeMockRangeFetch(payload, { headers: { "cache-control": "no-cache" } });
  const gotUnstable: Buffer[] = [];
  await downloadVideoWithRange({
    url: "https://videos.pexels.com/dynamic-clip.mp4",
    rules: pexelsRules,
    maxBytes: 1024 * 1024,
    fetchImpl: unstableMock.fetchImpl,
    tuning: { firstChunkBytes: 16 * 1024, minAccelTotalBytes: 32 * 1024, fastSingleStreamBytesPerSec: 100 * 1024 * 1024, chunkBytes: 16 * 1024 },
  }, async s => { for await (const c of s) gotUnstable.push(Buffer.from(c)); });
  assert.equal(sha256(Buffer.concat(gotUnstable)), sha256(payload));
  assert.equal(unstableMock.requests.length, 2, "应为 1 次首块探测 + 1 次原子单流 GET");
  assert.ok(unstableMock.requests[0]!.range?.startsWith("bytes=0-"));
  assert.equal(unstableMock.requests[1]!.range, null, "回退请求不得带 Range");

  // 3) 快链路（首块速率高于阈值）：仅 2 次请求（首块 + 单连接流式续传剩余全量），不切成串行小请求
  const fastMock = makeMockRangeFetch(payload, { headers: { etag: '"fast-v1"' } });
  const gotFast: Buffer[] = [];
  await downloadVideoWithRange({
    url: "https://videos.pexels.com/fast-clip.mp4",
    rules: pexelsRules,
    maxBytes: 1024 * 1024,
    fetchImpl: fastMock.fetchImpl,
    tuning: { firstChunkBytes: 16 * 1024, minAccelTotalBytes: 32 * 1024, fastSingleStreamBytesPerSec: 1, chunkBytes: 16 * 1024, overlapBytes: 128 },
  }, async s => { for await (const c of s) gotFast.push(Buffer.from(c)); });
  assert.equal(sha256(Buffer.concat(gotFast)), sha256(payload));
  assert.equal(fastMock.requests.length, 2, "快链路应单连接续传剩余全部字节，绝不切成多段串行小请求");
  assert.equal(fastMock.requests[1]!.ifRange, '"fast-v1"');
  assert.equal(fastMock.requests[1]!.range, `bytes=${16 * 1024 - 128}-${payload.length - 1}`);

  // 4) 服务端忽略 Range 返回 200 且无 Content-Length（总量未知）：1 次请求完成，进度仅报 received 不猜总量
  const unknownTotalProgress: Array<{ args: number; received: number; total: number | undefined }> = [];
  let unknownCalls = 0;
  const chunked200Fetch: HttpFetch = async () => {
    unknownCalls++;
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(payload.subarray(0, 40_000));
        ctrl.enqueue(payload.subarray(40_000));
        ctrl.close();
      },
    });
    return new Response(stream, { status: 200 });
  };
  const got200: Buffer[] = [];
  await downloadWithinBounds({
    url: "https://videos.pexels.com/chunked.mp4",
    rules: pexelsRules,
    maxBytes: 1024 * 1024,
    fetchImpl: chunked200Fetch,
    accelerateRange: true,
    onProgress(...args) {
      unknownTotalProgress.push({ args: args.length, received: args[0], total: args[1] });
    },
  }, async s => { for await (const c of s) got200.push(Buffer.from(c)); });
  assert.equal(unknownCalls, 1);
  assert.equal(sha256(Buffer.concat(got200)), sha256(payload));
  assert.deepEqual(unknownTotalProgress, [
    { args: 1, received: 40_000, total: undefined },
    { args: 1, received: payload.length, total: undefined },
  ]);

  // 5) 预览 openCandidatePreview 与图片采用绝不开启 Range 加速（零 Range 头）
  const previewVideo = await makeSizedDeterministicMp4(dir, 96 * 1024);
  const db = openAgentDatabase(path.join(dir, "db-preview"));
  t.after(() => db.close());
  const fixture = seedRunningImportFixture(db, {
    provider: "pixabay",
    kind: "video",
    downloadUrl: "https://cdn.pixabay.com/video/2021/08/04/83880-585600454_large.mp4",
  });
  const previewRanges: Array<string | null> = [];
  const previewFetch: typeof fetch = (async (_url, init) => {
    previewRanges.push(new Headers(init?.headers).get("range"));
    return new Response(new Uint8Array(previewVideo), { status: 200, headers: { "content-length": String(previewVideo.byteLength) } });
  }) as typeof fetch;
  const preview = await openCandidatePreview(db, fixture.ownerId, fixture.batchId, fixture.candidateId, new AbortController().signal, previewFetch);
  assert.equal(preview.mimeType, "video/mp4");
  for await (const _chunk of preview.stream) { /* drain */ }
  assert.deepEqual(previewRanges, [null], "视频预览必须保持原单流，不得发送 Range 头");

  // 图片采用不发送 Range 头，且正常上报进度
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const imgDb = openAgentDatabase(path.join(dir, "db-img"));
  t.after(() => imgDb.close());
  const imgFix = seedRunningImportFixture(imgDb, {
    provider: "pixabay",
    kind: "image",
    downloadUrl: "https://cdn.pixabay.com/photo/2021/08/04/img.png",
  });
  const imgRanges: Array<string | null> = [];
  const imgProgress: Array<[number, number | undefined]> = [];
  const imgClient = new StockClient({ pixabay: { enabled: true, apiKey: "k" } }, async (_url, init) => {
    imgRanges.push(new Headers(init?.headers).get("range"));
    return new Response(pngBytes, { status: 200, headers: { "content-length": String(pngBytes.byteLength) } });
  });
  await importMaterial(
    imgDb, systemClock, new ProductionBlobs(imgDb, dir, systemClock), path.join(dir, "img-work"),
    imgClient, { ownerId: imgFix.ownerId, conversationId: imgFix.conversationId, requestId: imgFix.requestId },
    { executionEpoch: 1 }, imgFix.candidateId, undefined, undefined,
    (r, total) => imgProgress.push([r, total]),
  );
  assert.deepEqual(imgRanges, [null], "图片采用不得发送 Range");
  assert.deepEqual(imgProgress.at(-1), [pngBytes.byteLength, pngBytes.byteLength]);
});

test("乱序完成按序交付、端到端回压限窗、进程级并发上限、外部停止即刻取消兄弟连接与真正无进展停滞保护", async () => {
  const data = Buffer.alloc(128 * 1024);
  for (let i = 0; i < data.length; i++) data[i] = (i * 17 + 13) & 0xff;
  const rules = { mediaHosts: new Set(["cdn.example.test"]) };
  const url = "https://cdn.example.test/clip.mp4";

  // 1) 乱序到达（后片比前片更早返回）-> 按序交付、摘要精确一致、进度绝不超前或重复计重叠
  const outOfOrderMock = makeMockRangeFetch(data, {
    headers: { etag: '"ooo-1"' },
    delayForRange: (_start, _end, idx) => (idx === 1 ? 10 : idx === 2 ? 90 : idx === 3 ? 30 : 5),
  });
  const oooChunks: Buffer[] = [];
  const oooProgress: number[] = [];
  await downloadVideoWithRange({
    url,
    rules,
    maxBytes: 1024 * 1024,
    fetchImpl: outOfOrderMock.fetchImpl,
    onProgress: r => oooProgress.push(r),
    tuning: {
      firstChunkBytes: 16 * 1024,
      overlapBytes: 256,
      minAccelTotalBytes: 32 * 1024,
      fastSingleStreamBytesPerSec: 100 * 1024 * 1024,
      chunkBytes: 16 * 1024,
      perDownloadConcurrency: 4,
    },
  }, async stream => {
    for await (const chunk of stream) oooChunks.push(Buffer.from(chunk));
  });
  assert.equal(sha256(Buffer.concat(oooChunks)), sha256(data));
  assert.equal(oooProgress.at(-1), data.length);
  for (let i = 1; i < oooProgress.length; i++) assert.ok(oooProgress[i]! > oooProgress[i - 1]!);

  // 2) 回压限窗：sink 在消费完第 2 块（首块后第一片）前暂停，不得提前调度超出并发窗口的后续分片
  const bpMock = makeMockRangeFetch(data, { headers: { etag: '"bp-1"' } });
  let releaseSink!: () => void;
  const sinkPaused = new Promise<void>(r => { releaseSink = r; });
  let seenChunk2 = 0;
  let reqCountWhilePaused = 0;
  const bpRun = downloadVideoWithRange({
    url,
    rules,
    maxBytes: 1024 * 1024,
    fetchImpl: bpMock.fetchImpl,
    tuning: {
      firstChunkBytes: 16 * 1024,
      overlapBytes: 128,
      minAccelTotalBytes: 32 * 1024,
      fastSingleStreamBytesPerSec: 100 * 1024 * 1024,
      chunkBytes: 16 * 1024,
      perDownloadConcurrency: 2,
    },
  }, async stream => {
    let bytes = 0;
    for await (const chunk of stream) {
      bytes += chunk.byteLength;
      if (bytes > 16 * 1024 && seenChunk2 === 0) {
        seenChunk2 = bytes;
        await delay(40);
        reqCountWhilePaused = bpMock.reqCount;
        await sinkPaused;
      }
    }
  });
  while (seenChunk2 === 0) await delay(5);
  await delay(60);
  // 首块(1) + 窗口内 2 片(2,3) = 最多 3 个请求，绝不能一口气发出全部 8 个分片
  assert.ok(reqCountWhilePaused <= 3, `回压暂停期间请求数应受并发窗口限制，实际=${reqCountWhilePaused}`);
  releaseSink();
  await bpRun;
  assert.equal(bpMock.reqCount, 8);

  // 3) 进程级并发上限：3 个并发下载共用 maxConcurrent=4 的进程限流器 -> 总同时在途连接绝不超 4
  const sharedLimiter = new ProcessRangeLimiter(4);
  let globalActive = 0;
  let globalPeak = 0;
  const cappedFetch: HttpFetch = async (_u, init) => {
    const parsed = parseClientRange(new Headers(init?.headers).get("range"), data.length)!;
    const slice = data.subarray(parsed.start, parsed.end + 1);
    globalActive++;
    globalPeak = Math.max(globalPeak, globalActive);
    const body = new ReadableStream<Uint8Array>({
      async start(ctrl) {
        try {
          await delay(25, undefined, { signal: init?.signal ?? undefined });
          ctrl.enqueue(slice);
          ctrl.close();
        } catch (err) { ctrl.error(err); }
        finally { globalActive--; }
      },
    });
    return new Response(body, {
      status: 206,
      headers: {
        "content-range": `bytes ${parsed.start}-${parsed.end}/${data.length}`,
        "content-length": String(slice.byteLength),
        etag: '"cap-1"',
      },
    });
  };
  const capTuning: StockRangeTuning = {
    firstChunkBytes: 16 * 1024,
    overlapBytes: 128,
    minAccelTotalBytes: 32 * 1024,
    fastSingleStreamBytesPerSec: 100 * 1024 * 1024,
    chunkBytes: 16 * 1024,
    perDownloadConcurrency: 4,
    processLimiter: sharedLimiter,
  };
  const results = await Promise.all([1, 2, 3].map(async () => {
    const out: Buffer[] = [];
    await downloadVideoWithRange({ url, rules, maxBytes: 1024 * 1024, fetchImpl: cappedFetch, tuning: capTuning }, async s => {
      for await (const c of s) out.push(Buffer.from(c));
    });
    return sha256(Buffer.concat(out));
  }));
  assert.deepEqual(results, [sha256(data), sha256(data), sha256(data)]);
  assert.ok(globalPeak <= 4, `进程级并发上限 4 不得被突破，实际峰值=${globalPeak}`);
  assert.equal(sharedLimiter.activeCount, 0);

  // 4) 外部停止立即取消全部兄弟连接并归还配额
  const abortLimiter = new ProcessRangeLimiter(8);
  const external = new AbortController();
  const siblingSignals: AbortSignal[] = [];
  let siblingsStarted = 0;
  const abortFetch: HttpFetch = async (_u, init) => {
    const parsed = parseClientRange(new Headers(init?.headers).get("range"), data.length)!;
    if (parsed.start === 0) {
      const slice = data.subarray(0, parsed.end + 1);
      return new Response(slice, {
        status: 206,
        headers: { "content-range": `bytes 0-${parsed.end}/${data.length}`, "content-length": String(slice.byteLength), etag: '"ab-1"' },
      });
    }
    siblingSignals.push(init!.signal!);
    siblingsStarted++;
    return new Response(new ReadableStream<Uint8Array>({
      start(ctrl) {
        init?.signal?.addEventListener("abort", () => ctrl.error(init.signal!.reason), { once: true });
      },
    }), {
      status: 206,
      headers: { "content-range": `bytes ${parsed.start}-${parsed.end}/${data.length}`, "content-length": String(parsed.end - parsed.start + 1), etag: '"ab-1"' },
    });
  };
  const abortPromise = downloadVideoWithRange({
    url, rules, maxBytes: 1024 * 1024, fetchImpl: abortFetch, signal: external.signal,
    tuning: { firstChunkBytes: 16 * 1024, overlapBytes: 128, minAccelTotalBytes: 32 * 1024, fastSingleStreamBytesPerSec: 100 * 1024 * 1024, chunkBytes: 16 * 1024, perDownloadConcurrency: 4, processLimiter: abortLimiter },
  }, async s => { for await (const _c of s) { /* consume */ } });
  while (siblingsStarted < 4) await delay(5);
  external.abort(new DOMException("user stopped", "AbortError"));
  await assert.rejects(abortPromise, { name: "AbortError" });
  assert.equal(siblingSignals.length, 4);
  assert.ok(siblingSignals.every(s => s.aborted), "外部停止必须立即取消全部兄弟分片连接");
  assert.equal(abortLimiter.activeCount, 0);

  // 5) 可中止的真正无进展停滞保护（不设整片总时限）：
  // 5a) 真正停滞（持续无字节超 idleTimeoutMs）-> 取消兄弟并报错
  const stallLimiter = new ProcessRangeLimiter(8);
  const stallSiblings: AbortSignal[] = [];
  const stallFetch: HttpFetch = async (_u, init) => {
    const parsed = parseClientRange(new Headers(init?.headers).get("range"), data.length)!;
    if (parsed.start === 0) {
      const slice = data.subarray(0, parsed.end + 1);
      return new Response(slice, { status: 206, headers: { "content-range": `bytes 0-${parsed.end}/${data.length}`, etag: '"st-1"' } });
    }
    stallSiblings.push(init!.signal!);
    return new Response(new ReadableStream<Uint8Array>({
      start(ctrl) { init?.signal?.addEventListener("abort", () => ctrl.error(init.signal!.reason), { once: true }); },
    }), { status: 206, headers: { "content-range": `bytes ${parsed.start}-${parsed.end}/${data.length}`, etag: '"st-1"' } });
  };
  await assert.rejects(
    downloadVideoWithRange({
      url, rules, maxBytes: 1024 * 1024, fetchImpl: stallFetch,
      tuning: { firstChunkBytes: 16 * 1024, overlapBytes: 128, minAccelTotalBytes: 32 * 1024, fastSingleStreamBytesPerSec: 100 * 1024 * 1024, chunkBytes: 16 * 1024, perDownloadConcurrency: 3, idleTimeoutMs: 120, processLimiter: stallLimiter },
    }, async s => { for await (const _c of s) { /* consume */ } }),
    err => err instanceof StockUnavailableError && /长时间无数据返回/.test(err.message),
  );
  assert.ok(stallSiblings.every(s => s.aborted), "停滞失败必须同步取消所有兄弟连接");
  assert.equal(stallLimiter.activeCount, 0);

  // 5b) 慢但持续有字节推进（总时长 350ms > 3× idleTimeoutMs=100ms）-> 绝不误杀，完整成功
  const trickleFetch: HttpFetch = async (_u, init) => {
    const parsed = parseClientRange(new Headers(init?.headers).get("range"), data.length)!;
    const slice = data.subarray(parsed.start, parsed.end + 1);
    const body = new ReadableStream<Uint8Array>({
      async start(ctrl) {
        const pieceSize = 4096;
        for (let off = 0; off < slice.byteLength; off += pieceSize) {
          await delay(25, undefined, { signal: init?.signal ?? undefined });
          ctrl.enqueue(slice.subarray(off, Math.min(slice.byteLength, off + pieceSize)));
        }
        ctrl.close();
      },
    });
    return new Response(body, { status: 206, headers: { "content-range": `bytes ${parsed.start}-${parsed.end}/${data.length}`, "content-length": String(slice.byteLength), etag: '"trickle-1"' } });
  };
  const trickleOut: Buffer[] = [];
  await downloadVideoWithRange({
    url, rules, maxBytes: 1024 * 1024, fetchImpl: trickleFetch,
    tuning: { firstChunkBytes: 16 * 1024, overlapBytes: 128, minAccelTotalBytes: 32 * 1024, fastSingleStreamBytesPerSec: 100 * 1024 * 1024, chunkBytes: 32 * 1024, perDownloadConcurrency: 2, idleTimeoutMs: 100 },
  }, async s => { for await (const c of s) trickleOut.push(Buffer.from(c)); });
  assert.equal(sha256(Buffer.concat(trickleOut)), sha256(data));
});

test("协议/漂移/安全异常全覆盖（416、200漂移、Content-Range、总长超限、编码、短读、重叠失配、不可信重定向）且失败后清理无部分文件落库", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-stock-range-errors-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  assert.equal(parseStrictContentRange("bytes 0-99/*"), null);
  assert.equal(parseStrictContentRange("bytes 50-10/100"), null);
  assert.equal(parseStrictContentRange("bytes 0-100/100"), null);
  assert.deepEqual(parseStrictContentRange("bytes 0-99/100"), { start: 0, end: 99, total: 100 });

  const data = Buffer.alloc(64 * 1024);
  for (let i = 0; i < data.length; i++) data[i] = (i * 29 + 5) & 0xff;
  const pixabayUrl = "https://cdn.pixabay.com/video/2021/08/04/83880-585600454_large.mp4";
  const pixabayRules = { mediaHosts: STOCK_PROVIDERS.pixabay.mediaHosts, isImmutableMediaPath: STOCK_PROVIDERS.pixabay.isImmutableMediaPath };
  const baseTuning: StockRangeTuning = {
    firstChunkBytes: 16 * 1024,
    overlapBytes: 256,
    minAccelTotalBytes: 32 * 1024,
    fastSingleStreamBytesPerSec: 100 * 1024 * 1024,
    chunkBytes: 16 * 1024,
    perDownloadConcurrency: 3,
  };

  const cases: Array<{ label: string; fetchImpl: HttpFetch; maxBytes?: number; expectMsg: RegExp }> = [
    {
      label: "首块 416",
      fetchImpl: async () => new Response(null, { status: 416, headers: { "content-range": "bytes */0" } }),
      expectMsg: /HTTP 416/,
    },
    {
      label: "次片 416",
      fetchImpl: makeMockRangeFetch(data, {
        headers: { etag: '"e1"' },
        mutateResponse: ({ index }) => index === 2 ? { status: 416, headers: { "content-range": `bytes */${data.length}` }, body: new Uint8Array(0) } : undefined,
      }).fetchImpl,
      expectMsg: /HTTP 416/,
    },
    {
      label: "次片返回 200（If-Range 触发内容变更）",
      fetchImpl: makeMockRangeFetch(data, {
        headers: { etag: '"e1"' },
        mutateResponse: ({ index }) => index === 2 ? { status: 200, headers: { "content-length": String(data.length) }, body: data } : undefined,
      }).fetchImpl,
      expectMsg: /发生变化/,
    },
    {
      label: "首块 Content-Range 非法（未知总长 *）",
      fetchImpl: async () => new Response(data.subarray(0, 16 * 1024), { status: 206, headers: { "content-range": `bytes 0-${16 * 1024 - 1}/*` } }),
      expectMsg: /Content-Range/,
    },
    {
      label: "206 总长超 maxBytes 上限",
      maxBytes: 32 * 1024,
      fetchImpl: makeMockRangeFetch(data, { headers: { etag: '"e1"' } }).fetchImpl,
      expectMsg: /超过大小上限/,
    },
    {
      label: "206 Content-Length 与 Content-Range 不一致",
      fetchImpl: async () => new Response(data.subarray(0, 16 * 1024), {
        status: 206,
        headers: { "content-range": `bytes 0-${16 * 1024 - 1}/${data.length}`, "content-length": "999" },
      }),
      expectMsg: /不一致/,
    },
    {
      label: "206 返回非 identity Content-Encoding",
      fetchImpl: async () => new Response(data.subarray(0, 16 * 1024), {
        status: 206,
        headers: { "content-range": `bytes 0-${16 * 1024 - 1}/${data.length}`, "content-encoding": "gzip" },
      }),
      expectMsg: /内容编码/,
    },
    {
      label: "次片短读（早于预期 EOF）",
      fetchImpl: makeMockRangeFetch(data, {
        headers: { etag: '"e1"' },
        mutateResponse: ({ index, start, end, slice }) => index === 2
          ? { status: 206, headers: { "content-range": `bytes ${start}-${end}/${data.length}`, "content-length": String(slice.byteLength), etag: '"e1"' }, body: slice.subarray(0, slice.byteLength - 50) }
          : undefined,
      }).fetchImpl,
      expectMsg: /不完整/,
    },
    {
      label: "次片 ETag 漂移",
      fetchImpl: makeMockRangeFetch(data, {
        headers: { etag: '"e1"' },
        mutateResponse: ({ index, start, end, slice }) => index === 2
          ? { status: 206, headers: { "content-range": `bytes ${start}-${end}/${data.length}`, "content-length": String(slice.byteLength), etag: '"e2-changed"' }, body: slice }
          : undefined,
      }).fetchImpl,
      expectMsg: /ETag/,
    },
    {
      label: "次片缺失初始 ETag（不得静默放行）",
      fetchImpl: makeMockRangeFetch(data, {
        headers: { etag: '"e1"' },
        mutateResponse: ({ index, start, end, slice }) => index === 2
          ? { status: 206, headers: { "content-range": `bytes ${start}-${end}/${data.length}`, "content-length": String(slice.byteLength) }, body: slice }
          : undefined,
      }).fetchImpl,
      expectMsg: /ETag/,
    },
    {
      label: "同 ETag 次片重定向到不同批准域 URL",
      fetchImpl: makeMockRangeFetch(data, {
        headers: { etag: '"e1"' },
        onRequest: ({ index, url }) => index === 2 && url === pixabayUrl
          ? new Response(null, { status: 302, headers: { location: "https://cdn.pixabay.com/video/2021/08/05/11111-222222222_large.mp4" } })
          : undefined,
      }).fetchImpl,
      expectMsg: /不同目标地址/,
    },
    {
      label: "次片 Last-Modified 漂移",
      fetchImpl: makeMockRangeFetch(data, {
        headers: { "last-modified": "Wed, 21 Oct 2025 07:28:00 GMT" },
        mutateResponse: ({ index, start, end, slice }) => index === 2
          ? { status: 206, headers: { "content-range": `bytes ${start}-${end}/${data.length}`, "content-length": String(slice.byteLength), "last-modified": "Thu, 22 Oct 2025 07:28:00 GMT" }, body: slice }
          : undefined,
      }).fetchImpl,
      expectMsg: /修改时间/,
    },
    {
      label: "次片缺失初始 Last-Modified",
      fetchImpl: makeMockRangeFetch(data, {
        headers: { "last-modified": "Wed, 21 Oct 2025 07:28:00 GMT" },
        mutateResponse: ({ index, start, end, slice }) => index === 2
          ? { status: 206, headers: { "content-range": `bytes ${start}-${end}/${data.length}`, "content-length": String(slice.byteLength) }, body: slice }
          : undefined,
      }).fetchImpl,
      expectMsg: /修改时间/,
    },
    {
      label: "同 Last-Modified 次片重定向到不同批准域 URL",
      fetchImpl: makeMockRangeFetch(data, {
        headers: { "last-modified": "Wed, 21 Oct 2025 07:28:00 GMT" },
        onRequest: ({ index, url }) => index === 2 && url === pixabayUrl
          ? new Response(null, { status: 302, headers: { location: "https://cdn.pixabay.com/video/2021/08/05/11111-222222222_large.mp4" } })
          : undefined,
      }).fetchImpl,
      expectMsg: /不同目标地址/,
    },
    {
      label: "无 ETag 固定路径次片丢失 Cache-Control",
      fetchImpl: makeMockRangeFetch(data, {
        headers: { "cache-control": "public, max-age=31536000" },
        mutateResponse: ({ index, start, end, slice }) => index === 2
          ? { status: 206, headers: { "content-range": `bytes ${start}-${end}/${data.length}`, "content-length": String(slice.byteLength) }, body: slice }
          : undefined,
      }).fetchImpl,
      expectMsg: /长缓存/,
    },
    {
      label: "无验证器退单流时普通 GET 收到截断 206（绝不写成截断文件）",
      fetchImpl: async (_url, init) => {
        const range = new Headers(init?.headers).get("range");
        const end = range ? 16 * 1024 - 1 : 32 * 1024 - 1;
        return new Response(data.subarray(0, end + 1), {
          status: 206,
          headers: { "content-range": `bytes 0-${end}/${data.length}`, "content-length": String(end + 1) },
        });
      },
      expectMsg: /HTTP 206/,
    },
    {
      label: "无验证器退单流时普通 GET 收到携带 Content-Range 的伪部分 200",
      fetchImpl: async (_url, init) => {
        const range = new Headers(init?.headers).get("range");
        if (range) {
          return new Response(data.subarray(0, 16 * 1024), {
            status: 206,
            headers: { "content-range": `bytes 0-${16 * 1024 - 1}/${data.length}`, "content-length": String(16 * 1024) },
          });
        }
        return new Response(data.subarray(0, 32 * 1024), {
          status: 200,
          headers: { "content-range": `bytes 0-${32 * 1024 - 1}/${data.length}`, "content-length": String(32 * 1024) },
        });
      },
      expectMsg: /分段范围头/,
    },
    {
      label: "无 ETag 固定路径头尾重叠篡改 1 字节",
      fetchImpl: makeMockRangeFetch(data, {
        headers: { "cache-control": "public, max-age=31536000" },
        mutateResponse: ({ index, start, end, slice }) => {
          if (index !== 2) return undefined;
          const bad = Uint8Array.from(slice);
          bad[10] = bad[10]! ^ 0xff;
          return { status: 206, headers: { "content-range": `bytes ${start}-${end}/${data.length}`, "content-length": String(bad.byteLength), "cache-control": "public, max-age=31536000" }, body: bad };
        },
      }).fetchImpl,
      expectMsg: /内容不一致/,
    },
    {
      label: "无 ETag 固定路径次片重定向到不同目标 URL",
      fetchImpl: makeMockRangeFetch(data, {
        headers: { "cache-control": "public, max-age=31536000" },
        onRequest: ({ index, url }) => {
          if (index === 2 && url === pixabayUrl) {
            return new Response(null, { status: 302, headers: { location: "https://cdn.pixabay.com/video/2021/08/04/99999-585600454_large.mp4" } });
          }
          return undefined;
        },
      }).fetchImpl,
      expectMsg: /不同目标地址/,
    },
    {
      label: "次片重定向到不可信外域",
      fetchImpl: makeMockRangeFetch(data, {
        headers: { etag: '"e1"' },
        onRequest: ({ index }) => index === 2
          ? new Response(null, { status: 302, headers: { location: "https://evil.invalid/hijack.mp4" } })
          : undefined,
      }).fetchImpl,
      expectMsg: /允许的媒体域名/,
    },
    {
      label: "单流 200 短读",
      fetchImpl: async () => new Response(data.subarray(0, 1000), { status: 200, headers: { "content-length": "4096" } }),
      expectMsg: /不完整/,
    },
  ];

  for (const item of cases) {
    await assert.rejects(
      downloadVideoWithRange({
        url: pixabayUrl,
        rules: pixabayRules,
        maxBytes: item.maxBytes ?? 1024 * 1024,
        fetchImpl: item.fetchImpl,
        tuning: baseTuning,
      }, async s => { for await (const _c of s) { /* consume */ } }),
      err => err instanceof StockUnavailableError && item.expectMsg.test(err.message),
      `${item.label} 必须保守拒绝`,
    );
  }
  assert.equal(getActiveRangeConnectionCount(), 0);

  // 端到端 importMaterial 失败清理验证：次片重叠篡改 -> 抛 TEMPORARILY_UNAVAILABLE，清理临时目录，无 blob/来源落库，进度绝不假 100%
  const db = openAgentDatabase(path.join(dir, "db-fail"));
  t.after(() => db.close());
  const blobs = new ProductionBlobs(db, dir, systemClock);
  const workRoot = path.join(dir, "fail-work");
  const fix = seedRunningImportFixture(db, { provider: "pixabay", kind: "video", downloadUrl: pixabayUrl });
  const bigVideo = Buffer.alloc(2 * 1024 * 1024 + 64 * 1024);
  for (let i = 0; i < bigVideo.length; i++) bigVideo[i] = (i * 13 + 3) & 0xff;
  const badImportMock = makeMockRangeFetch(bigVideo, {
    headers: { "cache-control": "public, max-age=31536000" },
    delayForRange: (_s, _e, idx) => (idx === 1 ? 150 : 5), // 首块 384 KiB / 150ms ≈ 2.5 MiB/s < 4 MiB/s 触发并发
    mutateResponse: ({ index, start, end, slice }) => {
      if (index !== 2) return undefined;
      const corrupted = Uint8Array.from(slice);
      corrupted[0] = corrupted[0]! ^ 0xff;
      return { status: 206, headers: { "content-range": `bytes ${start}-${end}/${bigVideo.length}`, "content-length": String(corrupted.byteLength), "cache-control": "public, max-age=31536000" }, body: corrupted };
    },
  });
  const failProgress: Array<[number, number | undefined]> = [];
  const client = new StockClient({ pixabay: { enabled: true, apiKey: "k" } }, badImportMock.fetchImpl);
  await assert.rejects(
    importMaterial(
      db, systemClock, blobs, workRoot, client,
      { ownerId: fix.ownerId, conversationId: fix.conversationId, requestId: fix.requestId },
      { executionEpoch: 1 }, fix.candidateId, undefined, undefined,
      (r, total) => failProgress.push([r, total]),
    ),
    err => err instanceof AgentError && err.code === "TEMPORARILY_UNAVAILABLE" && /内容不一致/.test(err.message),
  );
  assert.deepEqual(await readdir(workRoot), [], "失败后临时下载目录必须彻底清理");
  assert.equal(db.prepare("SELECT COUNT(*) FROM production_blobs").pluck().get(), 0, "失败后绝无部分文件落入 production_blobs");
  assert.equal(db.prepare("SELECT COUNT(*) FROM material_blob_sources").pluck().get(), 0);
  assert.equal(db.prepare("SELECT imported_blob_id FROM material_candidates WHERE id=?").pluck().get(fix.candidateId), null);
  assert.ok(failProgress.length >= 1 && failProgress.at(-1)![0] < bigVideo.length, "失败路径进度绝不得假报 100%");
  assert.equal(getActiveRangeConnectionCount(), 0);
});

test("真实 HTTP 重复歧义校验头拦截、高分块速率进度节流（保留首尾与未知总量）及 200 单流中止透传", async t => {
  const data = Buffer.alloc(64 * 1024);
  for (let i = 0; i < data.length; i++) data[i] = (i * 19 + 11) & 0xff;
  const pixabayUrl = "https://cdn.pixabay.com/video/2021/08/04/83880-585600454_large.mp4";
  const pixabayRules = { mediaHosts: STOCK_PROVIDERS.pixabay.mediaHosts, isImmutableMediaPath: STOCK_PROVIDERS.pixabay.isImmutableMediaPath };

  // 1) 真实 HTTP 服务端返回重复 ETag 头：首块重复 ETag 不得降格成缺失走固定路径并发，次片重复 ETag 必须直接拒绝
  let mode: "dup-etag-probe" | "dup-etag-chunk2" | "dup-lm-chunk2" = "dup-etag-probe";
  let probeHits = 0;
  const dupServer = http.createServer((req, res) => {
    const parsed = parseClientRange(typeof req.headers.range === "string" ? req.headers.range : null, data.length);
    if (!parsed) {
      res.writeHead(200, { "content-length": String(data.length) });
      res.end(data);
      return;
    }
    probeHits++;
    const slice = data.subarray(parsed.start, parsed.end + 1);
    res.statusCode = 206;
    res.setHeader("content-range", `bytes ${parsed.start}-${parsed.end}/${data.length}`);
    res.setHeader("content-length", String(slice.byteLength));
    res.setHeader("cache-control", "public, max-age=31536000");
    if (mode === "dup-etag-probe") {
      res.setHeader("etag", ['"a"', '"b"']);
    } else if (mode === "dup-etag-chunk2") {
      res.setHeader("etag", parsed.start === 0 ? '"a"' : ['"a"', '"b"']);
    } else {
      res.setHeader("last-modified", parsed.start === 0
        ? "Wed, 21 Oct 2025 07:28:00 GMT"
        : ["Wed, 21 Oct 2025 07:28:00 GMT", "Thu, 22 Oct 2025 07:28:00 GMT"]);
    }
    res.end(slice);
  });
  await new Promise<void>(resolve => dupServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => dupServer.close(() => resolve())));
  const addr = dupServer.address();
  assert.ok(addr && typeof addr === "object");

  const previous = getGlobalDispatcher();
  const agent = new Agent({ connections: 8 });
  setGlobalDispatcher(agent.compose(dispatch => (opts, handler) => dispatch({ ...opts, origin: `http://127.0.0.1:${addr.port}` }, handler)));
  t.after(async () => {
    setGlobalDispatcher(previous);
    await agent.close();
  });

  const tuning: StockRangeTuning = {
    firstChunkBytes: 16 * 1024,
    overlapBytes: 128,
    minAccelTotalBytes: 32 * 1024,
    fastSingleStreamBytesPerSec: 100 * 1024 * 1024,
    chunkBytes: 16 * 1024,
    perDownloadConcurrency: 3,
  };

  // 1a) 首块重复 ETag -> 绝不滑向 Pixabay 固定路径并发，而是回退原子单流 200
  mode = "dup-etag-probe";
  probeHits = 0;
  const gotFallback: Buffer[] = [];
  await downloadVideoWithRange({ url: pixabayUrl, rules: pixabayRules, maxBytes: 1024 * 1024, fetchImpl: fetch, tuning }, async s => {
    for await (const c of s) gotFallback.push(Buffer.from(c));
  });
  assert.equal(sha256(Buffer.concat(gotFallback)), sha256(data));
  assert.equal(probeHits, 1, "首块歧义 ETag 必须回退原子单流，绝不继续发并发 Range");

  // 1b) 次片重复 ETag -> 直接拒绝
  mode = "dup-etag-chunk2";
  await assert.rejects(
    downloadVideoWithRange({ url: pixabayUrl, rules: pixabayRules, maxBytes: 1024 * 1024, fetchImpl: fetch, tuning }, async s => {
      for await (const _c of s) { /* consume */ }
    }),
    err => err instanceof StockUnavailableError && /校验头存在冲突/.test(err.message),
  );

  // 1c) 次片重复 Last-Modified -> 直接拒绝
  mode = "dup-lm-chunk2";
  await assert.rejects(
    downloadVideoWithRange({ url: pixabayUrl, rules: pixabayRules, maxBytes: 1024 * 1024, fetchImpl: fetch, tuning }, async s => {
      for await (const _c of s) { /* consume */ }
    }),
    err => err instanceof StockUnavailableError && /校验头存在冲突/.test(err.message),
  );

  // 2) 高分块速率（500 个 8 KiB 小块）进度有效节流，保留首尾且总量未知不猜总长
  const chunkCount = 500;
  const pieceBytes = 8 * 1024;
  const totalStreamBytes = chunkCount * pieceBytes;
  const makeManyChunksFetch = (withLength: boolean): HttpFetch => async () => {
    const piece = Buffer.alloc(pieceBytes, 0x2a);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        if (sent >= chunkCount) { ctrl.close(); return; }
        sent++;
        ctrl.enqueue(piece);
      },
    });
    return new Response(body, { status: 200, ...(withLength ? { headers: { "content-length": String(totalStreamBytes) } } : {}) });
  };

  const knownEvents: Array<[number, number | undefined]> = [];
  await downloadWithinBounds({
    url: pixabayUrl, rules: pixabayRules, maxBytes: 10 * 1024 * 1024, fetchImpl: makeManyChunksFetch(true),
    accelerateRange: true,
    onProgress(r, total) { knownEvents.push([r, total]); },
  }, async s => { for await (const _c of s) { /* drain */ } });
  assert.ok(knownEvents.length >= 2 && knownEvents.length <= 20, `500 个高速小块应明显节流，实际推送次数=${knownEvents.length}`);
  assert.deepEqual(knownEvents[0], [pieceBytes, totalStreamBytes], "应立即上报首块进度");
  assert.deepEqual(knownEvents.at(-1), [totalStreamBytes, totalStreamBytes], "完成后必须精准上报尾值");

  const unknownEvents: Array<{ argc: number; received: number; total: number | undefined }> = [];
  await downloadWithinBounds({
    url: pixabayUrl, rules: pixabayRules, maxBytes: 10 * 1024 * 1024, fetchImpl: makeManyChunksFetch(false),
    accelerateRange: true,
    onProgress(...args) { unknownEvents.push({ argc: args.length, received: args[0], total: args[1] }); },
  }, async s => { for await (const _c of s) { /* drain */ } });
  assert.ok(unknownEvents.length >= 2 && unknownEvents.length <= 20, `未知总量高速小块也应节流，实际=${unknownEvents.length}`);
  assert.ok(unknownEvents.every(ev => ev.argc === 1 && ev.total === undefined), "无 Content-Length 时绝不捏造总长");
  assert.equal(unknownEvents[0]!.received, pieceBytes);
  assert.equal(unknownEvents.at(-1)!.received, totalStreamBytes);

  // 3) 200 单流原地接管期间外部停止必须透传到底层请求信号
  const abort200 = new AbortController();
  let underlyingSignal: AbortSignal | null = null;
  let firstChunkSeen!: () => void;
  const sawFirst = new Promise<void>(r => { firstChunkSeen = r; });
  const hanging200Fetch: HttpFetch = async (_u, init) => {
    underlyingSignal = init?.signal ?? null;
    const body = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(Buffer.alloc(4096, 1));
        init?.signal?.addEventListener("abort", () => ctrl.error(init.signal!.reason), { once: true });
      },
    });
    return new Response(body, { status: 200, headers: { "content-length": String(1024 * 1024) } });
  };
  const p200 = downloadWithinBounds({
    url: pixabayUrl, rules: pixabayRules, maxBytes: 10 * 1024 * 1024, fetchImpl: hanging200Fetch,
    accelerateRange: true, signal: abort200.signal,
  }, async s => {
    for await (const _c of s) firstChunkSeen();
  });
  await sawFirst;
  abort200.abort(new DOMException("stop 200", "AbortError"));
  await assert.rejects(p200, { name: "AbortError" });
  assert.equal((underlyingSignal as AbortSignal | null)?.aborted, true, "200 原地单流期间外部停止必须断开底层请求信号");
  assert.equal(getActiveRangeConnectionCount(), 0);
});

test("B1 慢下载单块瞬断仅在强 ETag + 明确瞬态网络错误 + 未交付 sink 时按原范围恢复一次，绝不重试校验/非强 ETag/取消错误且无进度重计", async () => {
  const data = Buffer.alloc(64 * 1024);
  for (let i = 0; i < data.length; i++) data[i] = (i * 29 + 7) & 0xff;
  const pixabayUrl = "https://cdn.pixabay.com/video/2021/08/04/83880-585600454_large.mp4";
  const pixabayRules = { mediaHosts: STOCK_PROVIDERS.pixabay.mediaHosts, isImmutableMediaPath: STOCK_PROVIDERS.pixabay.isImmutableMediaPath };
  const strongEtag = '"strong-etag-b1"';
  const baseTuning: StockRangeTuning = {
    firstChunkBytes: 16 * 1024,
    overlapBytes: 128,
    minAccelTotalBytes: 32 * 1024,
    fastSingleStreamBytesPerSec: 100 * 1024 * 1024,
    chunkBytes: 16 * 1024,
    perDownloadConcurrency: 3,
    idleTimeoutMs: 120,
  };

  const makeTransientErr = (code: string, wrapped = false) => {
    const inner = Object.assign(new Error(`socket error ${code}`), { code });
    return wrapped ? new TypeError("fetch failed", { cause: inner }) : inner;
  };

  // 1) 强 ETag 下第 2 块（bytes=16256-32767）在响应体读到一半时遭遇 ECONNRESET -> 仅按完全相同 Range + If-Range 单次恢复，字节与进度无重计
  {
    const chunk2Hits: Array<{ range: string | null; ifRange: string | null }> = [];
    const baseMock = makeMockRangeFetch(data, { headers: { etag: strongEtag } });
    const fetchImpl: HttpFetch = async (url, init) => {
      const headers = new Headers(init?.headers);
      const range = headers.get("range");
      const ifRange = headers.get("if-range");
      if (range === "bytes=16256-32767") {
        chunk2Hits.push({ range, ifRange });
        if (chunk2Hits.length === 1) {
          const slice = data.subarray(16256, 32768);
          let sentHalf = false;
          const body = new ReadableStream<Uint8Array>({
            pull(ctrl) {
              if (!sentHalf) {
                sentHalf = true;
                ctrl.enqueue(slice.subarray(0, 4096));
                return;
              }
              ctrl.error(makeTransientErr("ECONNRESET"));
            },
          });
          return new Response(body, {
            status: 206,
            headers: {
              "content-range": `bytes 16256-32767/${data.length}`,
              "content-length": String(slice.byteLength),
              etag: strongEtag,
            },
          });
        }
      }
      return baseMock.fetchImpl(url, init);
    };

    const out: Buffer[] = [];
    const progressEvents: Array<[number, number | undefined]> = [];
    const limiter = new ProcessRangeLimiter(4);
    await downloadVideoWithRange(
      {
        url: pixabayUrl,
        rules: pixabayRules,
        maxBytes: 1024 * 1024,
        fetchImpl,
        tuning: { ...baseTuning, processLimiter: limiter },
        onProgress: (r, total) => progressEvents.push([r, total]),
      },
      async stream => { for await (const c of stream) out.push(Buffer.from(c)); },
    );

    assert.equal(chunk2Hits.length, 2, "第 2 块半途 ECONNRESET 应严格恢复一次");
    assert.deepEqual(chunk2Hits[0], { range: "bytes=16256-32767", ifRange: strongEtag });
    assert.deepEqual(chunk2Hits[1], { range: "bytes=16256-32767", ifRange: strongEtag });
    assert.equal(sha256(Buffer.concat(out)), sha256(data), "恢复后整片 SHA-256 必须逐字节一致");
    assert.equal(progressEvents.at(-1)?.[0], data.length);
    for (let i = 1; i < progressEvents.length; i++) {
      assert.ok(progressEvents[i]![0] > progressEvents[i - 1]![0], "单块恢复不得导致进度回退或重复计字节");
    }
    assert.equal(limiter.activeCount, 0);
  }

  // 2) 强 ETag 下同一块连续两次瞬断（fetch 包装 ECONNRESET）-> 最多只重试 1 次（总请求 2 次），随后立即 failAll 并释放配额
  {
    let chunk2Attempts = 0;
    const baseMock = makeMockRangeFetch(data, { headers: { etag: strongEtag } });
    const fetchImpl: HttpFetch = async (url, init) => {
      if (new Headers(init?.headers).get("range") === "bytes=16256-32767") {
        chunk2Attempts++;
        throw makeTransientErr("ECONNRESET", true);
      }
      return baseMock.fetchImpl(url, init);
    };
    const limiter = new ProcessRangeLimiter(4);
    await assert.rejects(
      downloadVideoWithRange(
        { url: pixabayUrl, rules: pixabayRules, maxBytes: 1024 * 1024, fetchImpl, tuning: { ...baseTuning, processLimiter: limiter } },
        async stream => { for await (const _c of stream) { /* drain */ } },
      ),
      err => err instanceof StockUnavailableError,
    );
    assert.equal(chunk2Attempts, 2, "同块连续瞬断最多只允许 1 次恢复（共 2 次请求）");
    assert.equal(limiter.activeCount, 0);
  }

  // 3) 负例：非强 ETag（Last-Modified / 固定路径）遇 ECONNRESET、以及强 ETag 遇校验/HTTP/短读/停滞错误均严格 0 重试
  const noRetryCases: Array<{
    label: string;
    headers: Record<string, string>;
    failChunk2: (slice: Uint8Array, signal?: AbortSignal | null) => Promise<Response> | Response;
  }> = [
    {
      label: "Last-Modified 标识遇 ECONNRESET",
      headers: { "last-modified": "Wed, 21 Oct 2025 07:28:00 GMT" },
      failChunk2: () => { throw makeTransientErr("ECONNRESET", true); },
    },
    {
      label: "无 ETag 固定版本路径遇 ECONNRESET",
      headers: { "cache-control": "public, max-age=31536000" },
      failChunk2: () => { throw makeTransientErr("ECONNRESET", true); },
    },
    {
      label: "强 ETag 遇 HTTP 500",
      headers: { etag: strongEtag },
      failChunk2: () => new Response(null, { status: 500 }),
    },
    {
      label: "强 ETag 遇次片 ETag 漂移",
      headers: { etag: strongEtag },
      failChunk2: slice => new Response(Buffer.from(slice), {
        status: 206,
        headers: { "content-range": `bytes 16256-32767/${data.length}`, "content-length": String(slice.byteLength), etag: '"drifted-etag"' },
      }),
    },
    {
      label: "强 ETag 遇干净 EOF 短读",
      headers: { etag: strongEtag },
      failChunk2: slice => new Response(Buffer.from(slice.subarray(0, 1024)), {
        status: 206,
        headers: { "content-range": `bytes 16256-32767/${data.length}`, "content-length": String(slice.byteLength), etag: strongEtag },
      }),
    },
    {
      label: "强 ETag 遇真正无进展停滞超时",
      headers: { etag: strongEtag },
      failChunk2: (slice, signal) => new Response(
        new ReadableStream<Uint8Array>({
          start(ctrl) {
            signal?.addEventListener("abort", () => ctrl.error(signal.reason), { once: true });
          },
        }),
        {
          status: 206,
          headers: { "content-range": `bytes 16256-32767/${data.length}`, "content-length": String(slice.byteLength), etag: strongEtag },
        },
      ),
    },
  ];

  for (const item of noRetryCases) {
    let chunk2Attempts = 0;
    const baseMock = makeMockRangeFetch(data, { headers: item.headers });
    const fetchImpl: HttpFetch = async (url, init) => {
      if (new Headers(init?.headers).get("range") === "bytes=16256-32767") {
        chunk2Attempts++;
        return await item.failChunk2(data.subarray(16256, 32768), init?.signal);
      }
      return baseMock.fetchImpl(url, init);
    };
    const limiter = new ProcessRangeLimiter(4);
    await assert.rejects(
      downloadVideoWithRange(
        { url: pixabayUrl, rules: pixabayRules, maxBytes: 1024 * 1024, fetchImpl, tuning: { ...baseTuning, processLimiter: limiter } },
        async stream => { for await (const _c of stream) { /* drain */ } },
      ),
      err => err instanceof StockUnavailableError,
      `${item.label} 必须拒绝`,
    );
    assert.equal(chunk2Attempts, 1, `${item.label} 绝不允许重试`);
    assert.equal(limiter.activeCount, 0);
  }

  // 4) 外部 AbortSignal 在瞬断前已触发 -> 立刻传播取消且绝不重试
  {
    const ext = new AbortController();
    let chunk2Attempts = 0;
    const baseMock = makeMockRangeFetch(data, { headers: { etag: strongEtag } });
    const fetchImpl: HttpFetch = async (url, init) => {
      if (new Headers(init?.headers).get("range") === "bytes=16256-32767") {
        chunk2Attempts++;
        ext.abort(new DOMException("external cancel", "AbortError"));
        throw makeTransientErr("ECONNRESET", true);
      }
      return baseMock.fetchImpl(url, init);
    };
    const limiter = new ProcessRangeLimiter(4);
    await assert.rejects(
      downloadVideoWithRange(
        { url: pixabayUrl, rules: pixabayRules, maxBytes: 1024 * 1024, fetchImpl, signal: ext.signal, tuning: { ...baseTuning, processLimiter: limiter } },
        async stream => { for await (const _c of stream) { /* drain */ } },
      ),
      { name: "AbortError" },
    );
    assert.equal(chunk2Attempts, 1, "外部取消后绝不得触发单块恢复重试");
    assert.equal(limiter.activeCount, 0);
  }

  assert.equal(getActiveRangeConnectionCount(), 0);
});
