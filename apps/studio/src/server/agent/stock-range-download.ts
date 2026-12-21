import {
  createProgressReporter,
  discardMediaBody,
  downloadSingleStream,
  isIdentityEncoding,
  openMediaResponse,
  parseStrictContentLength,
  StockUnavailableError,
  streamSingleResponse,
  type HttpFetch,
  type MaybeAmbiguousHeader,
  type OpenedMediaResponse,
  type StockDownloadProgress,
  type StockDownloadRules,
  type StockDownloadSink,
} from "./stock-http.js";

// 免费视频采用时的条件小并发 Range 加速模块（全部 HTTP/重定向/代理复用 stock-http）：
// 1) 首块 384 KiB 探测速率与 200/206/416/Content-Range/编码/稳定性；
// 2) 无强验证器（ETag/Last-Modified）时，仅接受适配器显式声明的版本化固定路径 + public 长缓存，同目标不变且每片头尾重叠比对；
// 3) 快链路或小视频单连接流式续传剩余字节，慢大视频用最多 4 片小 Buffer 限宽窗口顺序 await、按序交付与回压；
// 4) 仅做可中止的真正无字节停滞保护（不设整片总时限），异常或外部停止立即取消全部兄弟请求并释放全局配额。

const DEFAULT_FIRST_CHUNK_BYTES = 384 * 1024;
const DEFAULT_OVERLAP_BYTES = 1024;
const DEFAULT_MIN_ACCEL_TOTAL_BYTES = 2 * 1024 * 1024;
const DEFAULT_FAST_SINGLE_STREAM_BPS = 4 * 1024 * 1024;
const DEFAULT_SMALL_CHUNK_BYTES = 512 * 1024;
const DEFAULT_LARGE_CHUNK_BYTES = 1024 * 1024;
const LARGE_VIDEO_THRESHOLD_BYTES = 32 * 1024 * 1024;
const DEFAULT_PER_DOWNLOAD_CONCURRENCY = 4;
const DEFAULT_PROCESS_MAX_CONCURRENCY = 8;
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const MIN_PUBLIC_MAX_AGE_SECONDS = 7 * 86_400;
const MIN_IMMUTABLE_MAX_AGE_SECONDS = 86_400;
const TRANSIENT_CHUNK_ERROR_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "ECONNABORTED",
  "EAI_AGAIN",
  "ERR_STREAM_PREMATURE_CLOSE",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
]);

function isTransientChunkNetworkError(error: unknown): boolean {
  if (error instanceof StockUnavailableError) return false;
  let cur: unknown = error;
  for (let depth = 0; depth < 4 && cur !== null && cur !== undefined; depth++) {
    if (typeof cur !== "object") break;
    const record = cur as { name?: unknown; code?: unknown; cause?: unknown };
    if (record.name === "AbortError") return false;
    if (typeof record.code === "string" && TRANSIENT_CHUNK_ERROR_CODES.has(record.code)) return true;
    cur = record.cause;
  }
  return false;
}

export interface ParsedContentRange {
  start: number;
  end: number;
  total: number;
}

export type RangeIdentity =
  | { kind: "etag"; etag: string }
  | { kind: "last-modified"; lastModified: string }
  | { kind: "immutable-path"; resolvedUrl: string };

export interface StockRangeTuning {
  firstChunkBytes?: number | undefined;
  overlapBytes?: number | undefined;
  minAccelTotalBytes?: number | undefined;
  fastSingleStreamBytesPerSec?: number | undefined;
  chunkBytes?: number | undefined;
  perDownloadConcurrency?: number | undefined;
  idleTimeoutMs?: number | undefined;
  processLimiter?: ProcessRangeLimiter | undefined;
}

export interface VideoRangeDownloadInput {
  url: string;
  rules: StockDownloadRules;
  maxBytes: number;
  fetchImpl: HttpFetch;
  signal?: AbortSignal | undefined;
  onProgress?: StockDownloadProgress | undefined;
  tuning?: StockRangeTuning | undefined;
}

/** 进程级 Range 并发限流器：严格限制进程内并发 Range 连接数，中止时即刻移出等待队列不漏配额。 */
export class ProcessRangeLimiter {
  private active = 0;
  private readonly waiters: Array<{ grant: () => void; signal: AbortSignal; onAbort: () => void }> = [];

  constructor(private readonly maxConcurrent: number) {}

  get activeCount(): number {
    return this.active;
  }

  async acquire(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    if (this.active < this.maxConcurrent) {
      this.active++;
      return this.makeRelease();
    }
    return await new Promise<() => void>((resolve, reject) => {
      const entry = {
        grant: () => {
          signal.removeEventListener("abort", entry.onAbort);
          this.active++;
          resolve(this.makeRelease());
        },
        signal,
        onAbort: () => {
          const idx = this.waiters.indexOf(entry);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(abortErrorOf(signal));
        },
      };
      signal.addEventListener("abort", entry.onAbort, { once: true });
      this.waiters.push(entry);
    });
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      while (this.waiters.length > 0) {
        const next = this.waiters.shift()!;
        if (next.signal.aborted) continue;
        next.grant();
        return;
      }
    };
  }
}

const PROCESS_RANGE_LIMITER = new ProcessRangeLimiter(DEFAULT_PROCESS_MAX_CONCURRENCY);

export function getActiveRangeConnectionCount(): number {
  return PROCESS_RANGE_LIMITER.activeCount;
}

function abortErrorOf(signal: AbortSignal): unknown {
  return signal.reason !== undefined ? signal.reason : new DOMException("The operation was aborted.", "AbortError");
}

/** 严格解析 HTTP 206 Content-Range：`bytes start-end/total`，拒绝未知总长 `*` 或非法区间。 */
export function parseStrictContentRange(raw: string | null): ParsedContentRange | null {
  if (raw === null) return null;
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(raw.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total)) return null;
  if (start < 0 || end < start || total <= 0 || end >= total) return null;
  return { start, end, total };
}

export function isPublicLongCache(raw: string | null): boolean {
  if (!raw) return false;
  let hasPublic = false;
  let hasImmutable = false;
  let maxAge: number | null = null;
  for (const part of raw.split(",")) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    if (token === "private" || token === "no-store" || token === "no-cache" || token === "must-revalidate") return false;
    if (token === "public") { hasPublic = true; continue; }
    if (token === "immutable") { hasImmutable = true; continue; }
    const match = /^max-age=(\d+)$/.exec(token);
    if (match) {
      const parsed = Number(match[1]);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) return false;
      maxAge = maxAge === null ? parsed : Math.min(maxAge, parsed);
    }
  }
  if (!hasPublic) return false;
  if (hasImmutable) return maxAge === null || maxAge >= MIN_IMMUTABLE_MAX_AGE_SECONDS;
  return maxAge !== null && maxAge >= MIN_PUBLIC_MAX_AGE_SECONDS;
}

/**
 * 判定响应是否具备可安全分段并发的稳定标识：
 * 1) 强 ETag（显式弱 ETag W/ 一律保守拒绝并发）；
 * 2) 有效 Last-Modified（且未声明 no-store）；
 * 3) 无强验证器时，仅当适配器显式确认版本化固定路径且响应声明 public 长缓存才允许并发，绝不靠通用路径特征猜测。
 */
export function resolveRangeIdentity(
  resolvedUrl: string,
  headers: { etag: MaybeAmbiguousHeader; lastModified: MaybeAmbiguousHeader; cacheControl: string | null },
  rules: StockDownloadRules,
): RangeIdentity | null {
  // 任何重复歧义校验头直接拒绝并发，绝不降格成缺失去匹配下一档规则。
  if (headers.etag === "ambiguous" || headers.lastModified === "ambiguous") return null;
  const etag = headers.etag?.trim() ?? "";
  if (etag.length > 0) {
    if (/^w\//i.test(etag)) return null;
    return /^"[^"\r\n]+"$/.test(etag) ? { kind: "etag", etag } : null;
  }
  const cacheLower = headers.cacheControl?.toLowerCase() ?? "";
  const lastModified = headers.lastModified?.trim() ?? "";
  if (lastModified.length > 0) {
    if (cacheLower.includes("no-store") || !Number.isFinite(Date.parse(lastModified))) return null;
    return { kind: "last-modified", lastModified };
  }
  if (rules.isImmutableMediaPath && isPublicLongCache(headers.cacheControl)) {
    let parsed: URL;
    try { parsed = new URL(resolvedUrl); } catch { return null; }
    if (parsed.protocol === "https:" && rules.isImmutableMediaPath(parsed)) {
      return { kind: "immutable-path", resolvedUrl };
    }
  }
  return null;
}

/** 单次 HTTP 请求的无进展停滞看门狗：收到任意字节即刷新，绝不限制整片下载时长；父信号取消时同步终止。 */
function createIdleWatchdog(parentSignal: AbortSignal, idleTimeoutMs: number) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const onParentAbort = () => {
    clear();
    if (!controller.signal.aborted) controller.abort(abortErrorOf(parentSignal));
  };
  const clear = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const bump = () => {
    clear();
    if (controller.signal.aborted) return;
    timer = setTimeout(() => {
      timer = null;
      if (!controller.signal.aborted) {
        controller.abort(new StockUnavailableError("素材下载长时间无数据返回，已中止本次下载。"));
      }
    }, idleTimeoutMs);
  };
  if (parentSignal.aborted) {
    controller.abort(abortErrorOf(parentSignal));
  } else {
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
    bump();
  }
  return {
    signal: controller.signal,
    bump,
    /** 仅撤除停滞计时器，仍保留父信号向底层请求的取消传递（用于 200 单流原地接管）。 */
    disarm: clear,
    dispose: () => {
      clear();
      parentSignal.removeEventListener("abort", onParentAbort);
    },
  };
}

/** 校验后续 206 分片响应头、目标 URL 一致性与必需验证器，发现缺失、冲突或漂移立刻拒绝。 */
function validateChunkResponse(
  res: OpenedMediaResponse,
  expected: { resolvedUrl: string; requestStart: number; logicalEnd: number; totalBytes: number; identity: RangeIdentity },
): number {
  if (res.status === 200) throw new StockUnavailableError("素材内容在分段下载期间发生变化，已中止本次下载。");
  if (res.status !== 206 || !res.body) throw new StockUnavailableError(`素材分段下载失败（HTTP ${res.status}）。`);
  if (!isIdentityEncoding(res.contentEncoding)) throw new StockUnavailableError("素材分段响应包含不支持的内容编码，已中止下载。");
  // 所有标识模式均要求每片落到与首块完全相同的最终目标地址，防止同 ETag 跳转到不同批准域文件。
  if (res.resolvedUrl !== expected.resolvedUrl) {
    throw new StockUnavailableError("素材分段重定向到不同目标地址，已中止本次下载。");
  }
  if (res.etag === "ambiguous" || res.lastModified === "ambiguous") {
    throw new StockUnavailableError("素材分段响应校验头存在冲突，已中止本次下载。");
  }
  const range = parseStrictContentRange(res.contentRange);
  if (!range || range.total !== expected.totalBytes || range.start !== expected.requestStart || range.end !== expected.logicalEnd) {
    throw new StockUnavailableError("素材分段范围或总长发生漂移，已中止本次下载。");
  }
  const expectedWireBytes = expected.logicalEnd - expected.requestStart + 1;
  if (res.contentLength !== null && parseStrictContentLength(res.contentLength) !== expectedWireBytes) {
    throw new StockUnavailableError("素材分段响应长度与 Content-Range 不一致。");
  }
  if (expected.identity.kind === "etag") {
    if (res.etag === null || res.etag.trim() !== expected.identity.etag) {
      throw new StockUnavailableError("素材分段缺少或变更了 ETag，已中止本次下载。");
    }
  } else if (expected.identity.kind === "last-modified") {
    if (res.lastModified === null || res.lastModified.trim() !== expected.identity.lastModified) {
      throw new StockUnavailableError("素材分段缺少或变更了修改时间，已中止本次下载。");
    }
    if (res.etag !== null && /^w\//i.test(res.etag.trim())) {
      throw new StockUnavailableError("素材分段返回弱标识，已中止本次下载。");
    }
  } else {
    if (res.etag !== null && /^w\//i.test(res.etag.trim())) {
      throw new StockUnavailableError("素材分段返回弱标识，已中止本次下载。");
    }
    if (!isPublicLongCache(res.cacheControl)) {
      throw new StockUnavailableError("素材分段缺少或不再满足 public 长缓存条件，已中止本次下载。");
    }
  }
  return expectedWireBytes;
}

function appendTail(prev: Uint8Array, chunk: Uint8Array, capacity: number): Uint8Array {
  if (chunk.byteLength === 0) return prev;
  if (chunk.byteLength >= capacity) return Uint8Array.from(chunk.subarray(chunk.byteLength - capacity));
  const keepPrev = Math.min(prev.byteLength, capacity - chunk.byteLength);
  const out = new Uint8Array(keepPrev + chunk.byteLength);
  out.set(prev.subarray(prev.byteLength - keepPrev), 0);
  out.set(chunk, keepPrev);
  return out;
}

function rangeHeadersFor(requestStart: number, logicalEnd: number, identity: RangeIdentity): Record<string, string> {
  return {
    range: `bytes=${requestStart}-${logicalEnd}`,
    ...(identity.kind === "etag" ? { "if-range": identity.etag }
      : identity.kind === "last-modified" ? { "if-range": identity.lastModified } : {}),
  };
}

interface ChunkPlan {
  logicalStart: number;
  logicalEnd: number;
  overlap: number;
  requestStart: number;
}

function buildChunkPlans(startOffset: number, totalBytes: number, chunkBytes: number, overlapBytes: number): ChunkPlan[] {
  const plans: ChunkPlan[] = [];
  let cursor = startOffset;
  while (cursor < totalBytes) {
    const logicalEnd = Math.min(totalBytes - 1, cursor + chunkBytes - 1);
    const overlap = Math.min(overlapBytes, cursor);
    plans.push({ logicalStart: cursor, logicalEnd, overlap, requestStart: cursor - overlap });
    cursor = logicalEnd + 1;
  }
  return plans;
}

export async function downloadVideoWithRange(input: VideoRangeDownloadInput, sink: StockDownloadSink): Promise<void> {
  const tuning = input.tuning;
  const firstChunkBytes = Math.max(1024, tuning?.firstChunkBytes ?? DEFAULT_FIRST_CHUNK_BYTES);
  const overlapBytes = Math.max(1, tuning?.overlapBytes ?? DEFAULT_OVERLAP_BYTES);
  const minAccelTotalBytes = Math.max(firstChunkBytes + 1, tuning?.minAccelTotalBytes ?? DEFAULT_MIN_ACCEL_TOTAL_BYTES);
  const fastSingleStreamBps = Math.max(1, tuning?.fastSingleStreamBytesPerSec ?? DEFAULT_FAST_SINGLE_STREAM_BPS);
  const perDownloadConcurrency = Math.max(1, Math.min(4, tuning?.perDownloadConcurrency ?? DEFAULT_PER_DOWNLOAD_CONCURRENCY));
  const idleTimeoutMs = Math.max(50, tuning?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS);
  const limiter = tuning?.processLimiter ?? PROCESS_RANGE_LIMITER;

  const controller = new AbortController();
  let primaryError: unknown = null;
  const failAll = (error: unknown) => {
    if (primaryError === null) primaryError = error;
    if (!controller.signal.aborted) controller.abort(error);
  };
  const onExternalAbort = () => failAll(abortErrorOf(input.signal!));
  if (input.signal) {
    if (input.signal.aborted) throw abortErrorOf(input.signal);
    input.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  let probeRelease: (() => void) | null = null;
  let probeBody: OpenedMediaResponse["body"] = null;
  let probeWatchdog: ReturnType<typeof createIdleWatchdog> | null = null;
  const releaseProbe = () => {
    probeWatchdog?.dispose();
    probeWatchdog = null;
    discardMediaBody(probeBody);
    probeBody = null;
    if (probeRelease) {
      const fn = probeRelease;
      probeRelease = null;
      fn();
    }
  };

  try {
    const requestedFirstEnd = Math.min(input.maxBytes - 1, firstChunkBytes - 1);
    if (requestedFirstEnd < 0) throw new StockUnavailableError("素材文件超过大小上限。");

    probeRelease = await limiter.acquire(controller.signal);
    probeWatchdog = createIdleWatchdog(controller.signal, idleTimeoutMs);
    const probeStartMs = performance.now();
    const probeRes = await openMediaResponse({
      url: input.url,
      rules: input.rules,
      fetchImpl: input.fetchImpl,
      signal: probeWatchdog.signal,
      headers: { range: `bytes=0-${requestedFirstEnd}` },
      decompress: false,
    });
    probeBody = probeRes.body;

    // 情况 1：服务端不支持 Range，直接返回 200 -> 无压缩时原地流式落盘；带压缩编码时退回 stock-http 单流复用既有解压管线。
    if (probeRes.status === 200) {
      if (!isIdentityEncoding(probeRes.contentEncoding)) {
        releaseProbe();
        await downloadSingleStream({ ...input, url: probeRes.resolvedUrl }, sink);
        return;
      }
      // 仅释放并发配额并撤除停滞计时器，保留父取消信号连接以便单流 200 期间外部停止仍可立刻断开底层套接字。
      const release = probeRelease;
      probeRelease = null;
      release?.();
      probeWatchdog.disarm();
      try {
        await streamSingleResponse(probeRes, input, sink);
      } finally {
        releaseProbe();
      }
      return;
    }

    // 情况 2：非 206（含 416 或其他错误）一律明确拒绝。
    if (probeRes.status !== 206 || !probeRes.body) {
      throw new StockUnavailableError(`素材下载失败（HTTP ${probeRes.status}）。`);
    }
    if (!isIdentityEncoding(probeRes.contentEncoding)) {
      throw new StockUnavailableError("素材分段响应包含不支持的内容编码，已中止下载。");
    }
    const probeRange = parseStrictContentRange(probeRes.contentRange);
    if (!probeRange || probeRange.start !== 0 || probeRange.end > requestedFirstEnd) {
      throw new StockUnavailableError("素材分段响应缺少有效的 Content-Range。");
    }
    if (probeRange.total > input.maxBytes) {
      throw new StockUnavailableError("素材文件超过大小上限。");
    }
    const firstExpectedBytes = probeRange.end - probeRange.start + 1;
    if (probeRes.contentLength !== null && parseStrictContentLength(probeRes.contentLength) !== firstExpectedBytes) {
      throw new StockUnavailableError("素材分段响应长度与 Content-Range 不一致。");
    }

    const totalBytes = probeRange.total;
    const isCompleteInProbe = probeRange.end + 1 === totalBytes;
    const identity = isCompleteInProbe
      ? null
      : resolveRangeIdentity(probeRes.resolvedUrl, {
          etag: probeRes.etag,
          lastModified: probeRes.lastModified,
          cacheControl: probeRes.cacheControl,
        }, input.rules);

    // 无稳定标识且尚有剩余字节：零字节写入前立即关闭探测并回退原子单流 GET，绝不跨请求盲拼。
    if (!isCompleteInProbe && identity === null) {
      releaseProbe();
      await downloadSingleStream({ ...input, url: probeRes.resolvedUrl }, sink);
      return;
    }

    const progress = createProgressReporter(input.onProgress);
    const inFlightPromises = new Set<Promise<unknown>>();

    /** 读取单个小分片到有界 Buffer，完成后立即释放全局配额与连接；仅强 ETag 遇到明确瞬态网络中断且未交付 sink 时按原范围最多恢复 1 次，其余错误即刻取消所有兄弟连接。 */
    const fetchChunkBuffer = (plan: ChunkPlan, chunkIdentity: RangeIdentity): Promise<Buffer> => {
      const p = (async (): Promise<Buffer> => {
        for (let attempt = 0; attempt < 2; attempt++) {
          let release: (() => void) | null = null;
          let watchdog: ReturnType<typeof createIdleWatchdog> | null = null;
          let res: OpenedMediaResponse | null = null;
          try {
            release = await limiter.acquire(controller.signal);
            watchdog = createIdleWatchdog(controller.signal, idleTimeoutMs);
            res = await openMediaResponse({
              url: probeRes.resolvedUrl,
              rules: input.rules,
              fetchImpl: input.fetchImpl,
              signal: watchdog.signal,
              headers: rangeHeadersFor(plan.requestStart, plan.logicalEnd, chunkIdentity),
              decompress: false,
            });
            const expectedWireBytes = validateChunkResponse(res, {
              resolvedUrl: probeRes.resolvedUrl,
              requestStart: plan.requestStart,
              logicalEnd: plan.logicalEnd,
              totalBytes,
              identity: chunkIdentity,
            });
            const out = Buffer.allocUnsafe(expectedWireBytes);
            let offset = 0;
            for await (const raw of res.body!) {
              watchdog.bump();
              const piece = raw instanceof Uint8Array ? raw : Buffer.from(raw as string);
              if (offset + piece.byteLength > expectedWireBytes) {
                throw new StockUnavailableError("素材分段返回字节超出声明范围。");
              }
              out.set(piece, offset);
              offset += piece.byteLength;
            }
            if (watchdog.signal.aborted && !controller.signal.aborted) {
              throw abortErrorOf(watchdog.signal);
            }
            if (controller.signal.aborted) {
              throw primaryError ?? abortErrorOf(controller.signal);
            }
            if (offset !== expectedWireBytes) {
              throw new StockUnavailableError("素材分段下载不完整，请稍后重试。");
            }
            return out;
          } catch (error) {
            const watchdogAborted = Boolean(watchdog?.signal.aborted && !controller.signal.aborted);
            const cause = watchdogAborted ? abortErrorOf(watchdog!.signal) : error;
            const canRetryOnce = attempt === 0
              && chunkIdentity.kind === "etag"
              && !watchdogAborted
              && !controller.signal.aborted
              && !input.signal?.aborted
              && isTransientChunkNetworkError(cause);
            if (canRetryOnce) continue;
            const normalized = cause instanceof StockUnavailableError || input.signal?.aborted
              ? cause
              : new StockUnavailableError("素材分段下载暂时不可用，请稍后重试。");
            failAll(normalized);
            throw normalized;
          } finally {
            watchdog?.dispose();
            discardMediaBody(res?.body);
            release?.();
          }
        }
        throw new StockUnavailableError("素材分段下载暂时不可用，请稍后重试。");
      })();
      // 落幕后移出在途集合，并避免兄弟分片早于顺序 await 报错时触发未处理拒绝告警；真实异常经 primaryError 与顺序 await 完整抛出。
      const cleanup = () => { inFlightPromises.delete(p); };
      inFlightPromises.add(p);
      p.then(cleanup, cleanup);
      return p;
    };

    let streamCompleted = false;
    const stream = (async function* (): AsyncGenerator<Uint8Array> {
      let delivered = 0;
      let prevTail: Uint8Array = new Uint8Array(0);

      // 阶段 1：实时流式交付首块 206，记录尾部重叠字节与首块实测速率。
      try {
        let firstRead = 0;
        for await (const raw of probeRes.body!) {
          probeWatchdog?.bump();
          const piece = raw instanceof Uint8Array ? raw : Buffer.from(raw as string);
          firstRead += piece.byteLength;
          if (firstRead > firstExpectedBytes) {
            throw new StockUnavailableError("素材首块字节超出声明范围。");
          }
          delivered += piece.byteLength;
          prevTail = appendTail(prevTail, piece, overlapBytes);
          progress.report(delivered, totalBytes);
          yield piece;
        }
        if (probeWatchdog?.signal.aborted && !controller.signal.aborted) {
          throw abortErrorOf(probeWatchdog.signal);
        }
        if (controller.signal.aborted) throw primaryError ?? abortErrorOf(controller.signal);
        if (firstRead !== firstExpectedBytes) {
          throw new StockUnavailableError("素材首块下载不完整，请稍后重试。");
        }
      } catch (error) {
        if (probeWatchdog?.signal.aborted && !controller.signal.aborted) {
          throw abortErrorOf(probeWatchdog.signal);
        }
        throw error;
      } finally {
        releaseProbe();
      }

      if (isCompleteInProbe) {
        if (delivered !== totalBytes) throw new StockUnavailableError("素材下载不完整，请稍后重试。");
        streamCompleted = true;
        return;
      }

      const probeElapsedMs = Math.max(1, performance.now() - probeStartMs);
      const probeBytesPerSec = (firstExpectedBytes * 1000) / probeElapsedMs;
      const shouldAccelerate = totalBytes >= minAccelTotalBytes && probeBytesPerSec < fastSingleStreamBps;
      const serverCappedFirst = firstExpectedBytes < requestedFirstEnd + 1;

      // 阶段 2A：快链路或小视频（且服务端未收窄单块长度）-> 单连接流式续传剩余全量，不切成串行小请求、不整片缓冲。
      if (!shouldAccelerate && !serverCappedFirst) {
        const overlap = Math.min(overlapBytes, delivered);
        const requestStart = delivered - overlap;
        const logicalEnd = totalBytes - 1;
        const expectedOverlap = prevTail.subarray(prevTail.byteLength - overlap);
        const overlapAcc = Buffer.allocUnsafe(overlap);
        let overlapFilled = 0;
        let contRelease: (() => void) | null = null;
        let contWatchdog: ReturnType<typeof createIdleWatchdog> | null = null;
        let contRes: OpenedMediaResponse | null = null;
        try {
          contRelease = await limiter.acquire(controller.signal);
          contWatchdog = createIdleWatchdog(controller.signal, idleTimeoutMs);
          contRes = await openMediaResponse({
            url: probeRes.resolvedUrl,
            rules: input.rules,
            fetchImpl: input.fetchImpl,
            signal: contWatchdog.signal,
            headers: rangeHeadersFor(requestStart, logicalEnd, identity!),
            decompress: false,
          });
          const expectedWireBytes = validateChunkResponse(contRes, {
            resolvedUrl: probeRes.resolvedUrl,
            requestStart,
            logicalEnd,
            totalBytes,
            identity: identity!,
          });
          let wireRead = 0;
          for await (const raw of contRes.body!) {
            contWatchdog.bump();
            let view = raw instanceof Uint8Array ? raw : Buffer.from(raw as string);
            wireRead += view.byteLength;
            if (wireRead > expectedWireBytes) {
              throw new StockUnavailableError("素材分段返回字节超出声明范围。");
            }
            if (overlapFilled < overlap) {
              const take = Math.min(overlap - overlapFilled, view.byteLength);
              overlapAcc.set(view.subarray(0, take), overlapFilled);
              overlapFilled += take;
              view = view.subarray(take);
              if (overlapFilled === overlap && Buffer.compare(overlapAcc, expectedOverlap) !== 0) {
                throw new StockUnavailableError("素材下载过程中检测到内容不一致，已中止本次下载。");
              }
            }
            if (view.byteLength > 0) {
              delivered += view.byteLength;
              progress.report(delivered, totalBytes);
              yield view;
            }
          }
          if (contWatchdog.signal.aborted && !controller.signal.aborted) {
            throw abortErrorOf(contWatchdog.signal);
          }
          if (controller.signal.aborted) throw primaryError ?? abortErrorOf(controller.signal);
          if (wireRead !== expectedWireBytes || overlapFilled !== overlap || delivered !== totalBytes) {
            throw new StockUnavailableError("素材下载不完整，请稍后重试。");
          }
          streamCompleted = true;
        } catch (error) {
          if (contWatchdog?.signal.aborted && !controller.signal.aborted) {
            throw abortErrorOf(contWatchdog.signal);
          }
          throw error;
        } finally {
          contWatchdog?.dispose();
          discardMediaBody(contRes?.body);
          contRelease?.();
        }
        return;
      }

      // 阶段 2B：慢大视频（或服务端限宽单块）-> 限宽窗口最多持有 4 个小分片 Buffer，顺序 await、校验重叠、回压交付。
      const effectiveConcurrency = shouldAccelerate ? perDownloadConcurrency : 1;
      const defaultChunkSize = totalBytes >= LARGE_VIDEO_THRESHOLD_BYTES
        ? DEFAULT_LARGE_CHUNK_BYTES
        : DEFAULT_SMALL_CHUNK_BYTES;
      const chunkBytes = Math.max(
        overlapBytes + 1,
        Math.min(
          tuning?.chunkBytes ?? defaultChunkSize,
          serverCappedFirst ? firstExpectedBytes : Number.MAX_SAFE_INTEGER,
        ),
      );
      const plans = buildChunkPlans(delivered, totalBytes, chunkBytes, overlapBytes);
      const window = new Map<number, Promise<Buffer>>();
      let nextSchedule = 0;

      const fillWindow = (deliverIndex: number) => {
        while (nextSchedule < plans.length && nextSchedule < deliverIndex + effectiveConcurrency) {
          window.set(nextSchedule, fetchChunkBuffer(plans[nextSchedule]!, identity!));
          nextSchedule++;
        }
      };

      for (let i = 0; i < plans.length; i++) {
        fillWindow(i);
        const plan = plans[i]!;
        const buf = await window.get(i)!;
        window.delete(i);
        if (controller.signal.aborted) throw primaryError ?? abortErrorOf(controller.signal);

        const expectedOverlap = prevTail.subarray(prevTail.byteLength - plan.overlap);
        const actualOverlap = buf.subarray(0, plan.overlap);
        if (Buffer.compare(actualOverlap, expectedOverlap) !== 0) {
          const drift = new StockUnavailableError("素材下载过程中检测到内容不一致，已中止本次下载。");
          failAll(drift);
          throw drift;
        }
        const payload = buf.subarray(plan.overlap);
        const expectedPayload = plan.logicalEnd - plan.logicalStart + 1;
        if (payload.byteLength !== expectedPayload) {
          const incomplete = new StockUnavailableError("素材分段下载不完整，请稍后重试。");
          failAll(incomplete);
          throw incomplete;
        }
        delivered += payload.byteLength;
        prevTail = appendTail(prevTail, payload, overlapBytes);
        progress.report(delivered, totalBytes);
        // 先等待下游 sink 消费（回压），再在下一轮推进窗口并发拉取新分片。
        yield payload;
      }
      if (delivered !== totalBytes) {
        throw new StockUnavailableError("素材下载不完整，请稍后重试。");
      }
      streamCompleted = true;
    })();

    try {
      await sink(stream);
      if (streamCompleted) progress.complete(totalBytes, totalBytes);
    } catch (error) {
      failAll(error);
      throw error;
    } finally {
      releaseProbe();
      if (inFlightPromises.size > 0) {
        if (!controller.signal.aborted) controller.abort();
        await Promise.allSettled([...inFlightPromises]);
      }
    }
  } catch (error) {
    const probeStallError = probeWatchdog?.signal.aborted && !controller.signal.aborted
      ? abortErrorOf(probeWatchdog.signal)
      : null;
    releaseProbe();
    if (input.signal?.aborted) throw abortErrorOf(input.signal);
    const cause = primaryError ?? probeStallError ?? error;
    if (cause instanceof StockUnavailableError) throw cause;
    throw new StockUnavailableError("素材下载暂时不可用，请稍后重试。");
  } finally {
    input.signal?.removeEventListener("abort", onExternalAbort);
  }
}
