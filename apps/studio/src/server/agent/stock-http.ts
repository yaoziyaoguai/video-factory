import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { getGlobalDispatcher, interceptors, request } from "undici";
import { downloadVideoWithRange } from "./stock-range-download.js";
// 免费素材来源的共享传输纪律：API Key 只发各自固定 API 入口（重定向即拒），
// 媒体下载只走各来源的固定域名（含逐跳重定向复核）、声明长度预检与流式字节上限。
// 响应在这里一次性解析为受控类型；之后只传 typed 数据。

export type HttpFetch = (input: string, init?: RequestInit) => Promise<Response>;

const API_TIMEOUT_MS = 15_000;
const CATALOG_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;

/** 免费素材来源暂时不可用（限流、网络、响应不可识别）；由工具层映射为对应错误码。 */
export class StockUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StockUnavailableError";
  }
}

/** 来源不支持请求的素材类型；属于输入错误而非暂时故障。 */
export class StockKindUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StockKindUnsupportedError";
  }
}

function asUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch { return null; }
}

function asPositiveInt(value: unknown, max = 100_000): number | null {
  // 部分来源（Archive 的宽高、Wikimedia 的文件字节数）把整数表达为数字字符串，边界一并接受。
  const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= max ? parsed : null;
}

/** 秒数：数字或小数字符串（Coverr 时长、Archive length 都是字符串）。 */
function asPositiveSeconds(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function asText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text.length > 0 && text.length <= max ? text : null;
}

/** 供应商元数据里混入的 HTML（如 Commons 的 Artist 字段）剥成纯文本。 */
function asHtmlText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const stripped = value
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/&nbsp;/g, " ");
  return asText(stripped, max);
}

export const stockValueHelpers = { asUrl, asPositiveInt, asPositiveSeconds, asText, asHtmlText };

/** 固定 API 入口的 JSON GET：不跟随重定向（Key 不能发往其它地址）、429 单列限流语义。 */
interface ApiGet {
  url: string; label: string; headers?: Record<string, string> | undefined; fetchImpl: HttpFetch; signal?: AbortSignal | undefined;
}
export type ApiJsonResult = { status: 200; payload: unknown; etag: string | null; modified: string | null } | { status: 304 };

export async function fetchApiJson(input: ApiGet): Promise<unknown> {
  const response = await fetchApiJsonWithMetadata(input);
  if (response.status === 304) throw new StockUnavailableError(`${input.label} 未返回目录内容。`);
  return response.payload;
}

export async function fetchApiJsonWithMetadata(input: ApiGet & { timeoutMs?: typeof CATALOG_TIMEOUT_MS | undefined }): Promise<ApiJsonResult> {
  const timeout = AbortSignal.timeout(input.timeoutMs === CATALOG_TIMEOUT_MS ? CATALOG_TIMEOUT_MS : API_TIMEOUT_MS);
  try {
    const response = await input.fetchImpl(input.url, {
      ...(input.headers ? { headers: input.headers } : {}),
      signal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
      redirect: "manual",
    });
    // 凭据只发固定 API 入口；入口出现重定向时不带 Key 跟随，直接拒绝。
    if (response.status === 304) return { status: 304 };
    if (response.status >= 300 && response.status < 400) {
      throw new StockUnavailableError(`${input.label} API 入口出现重定向，本次不跟随。`);
    }
    if (response.status === 429) throw new StockUnavailableError(`${input.label} 暂时限流，请稍后重试。`);
    if (!response.ok) throw new StockUnavailableError(`${input.label} 请求失败（HTTP ${response.status}）。`);
    return { status: 200, payload: await response.json() as unknown, etag: response.headers.get("etag"), modified: response.headers.get("last-modified") };
  } catch (error) {
    if (error instanceof StockUnavailableError) throw error;
    if (input.signal?.aborted) throw error;
    throw new StockUnavailableError(`${input.label} 暂时不可用，请稍后重试。`);
  }
}

export interface StockDownloadRules {
  /** 默认按固定域名集合逐跳校验；Internet Archive 这类官方节点下载另给判定函数。 */
  mediaHosts?: ReadonlySet<string> | undefined;
  isAllowedHost?: ((host: string) => boolean) | undefined;
  /** 仅由已知媒体源显式声明版本化不可变固定路径（配合 public 长缓存与头尾重叠比对），绝不对未知路径猜测。 */
  isImmutableMediaPath?: ((url: URL) => boolean) | undefined;
}

/** 仅上报已核验按序交付字节；总量未知时省略 totalBytes，绝不猜总量、不重复计、不泄露 URL。 */
export type StockDownloadProgress = (receivedBytes: number, totalBytes?: number) => void;

export interface StockDownloadOptions {
  /** 仅对采用视频开启首块探测与条件小并发 Range 加速；预览、图片、音频默认保持单流。 */
  accelerateRange?: boolean | undefined;
  onProgress?: StockDownloadProgress | undefined;
}

/** 受控下载：域名逐跳复核（含每次重定向）、content-length 预检、流式字节上限、回调式落盘。 */
export type StockDownloadSink = (chunks: AsyncIterable<Uint8Array>) => Promise<void>;

export type MaybeAmbiguousHeader = string | null | "ambiguous";

export interface OpenedMediaResponse {
  status: number;
  resolvedUrl: string;
  contentLength: string | null;
  contentRange: string | null;
  contentEncoding: string | null;
  etag: MaybeAmbiguousHeader;
  lastModified: MaybeAmbiguousHeader;
  cacheControl: string | null;
  body: Readable | null;
}

export interface ProgressReporter {
  report(deliveredBytes: number, totalBytes?: number): void;
  complete(finalDeliveredBytes: number, totalBytes?: number): void;
}

const DEFAULT_PROGRESS_THROTTLE_MS = 250;

export function discardMediaBody(body: Readable | null | undefined): void {
  if (!body) return;
  body.on("error", () => {});
  if (!body.destroyed) body.destroy();
}

/** 严格解析 Content-Length：仅接受纯非负安全整数，拒绝空串、负数、多值或非法后缀。 */
export function parseStrictContentLength(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function isIdentityEncoding(raw: string | null): boolean {
  if (raw === null) return true;
  const normalized = raw.trim().toLowerCase();
  return normalized === "" || normalized === "identity";
}

/**
 * 按序进度节流器：首块立报、过程按时间窗节流（避免 512 MiB 向 Pi 推送数万次更新）、
 * 总量已知时把最终 100% 留到 EOF 核验后的 complete() 发出，总量未知时绝不猜总量。
 */
export function createProgressReporter(
  onProgress?: StockDownloadProgress,
  throttleMs = DEFAULT_PROGRESS_THROTTLE_MS,
): ProgressReporter {
  if (!onProgress) {
    return { report() {}, complete() {} };
  }
  let lastReported = 0;
  let lastAt = 0;
  const emit = (bytes: number, totalBytes?: number) => {
    if (bytes <= lastReported) return;
    lastReported = bytes;
    lastAt = performance.now();
    if (totalBytes !== undefined) onProgress(bytes, totalBytes);
    else onProgress(bytes);
  };
  return {
    report(deliveredBytes: number, totalBytes?: number) {
      if (deliveredBytes <= lastReported) return;
      if (totalBytes !== undefined && deliveredBytes >= totalBytes) return;
      if (lastReported === 0 || performance.now() - lastAt >= throttleMs) {
        emit(deliveredBytes, totalBytes);
      }
    },
    complete(finalDeliveredBytes: number, totalBytes?: number) {
      if (finalDeliveredBytes > lastReported) {
        emit(finalDeliveredBytes, totalBytes);
      }
    },
  };
}

function singleHeader(headers: Record<string, string | string[] | undefined>, name: string): string | null | "ambiguous" {
  const raw = headers[name];
  if (raw === undefined) return null;
  if (typeof raw === "string") return raw;
  if (raw.length === 0) return null;
  return raw.length === 1 ? raw[0]! : "ambiguous";
}

function mergedCacheControl(headers: Record<string, string | string[] | undefined>): string | null {
  const raw = headers["cache-control"];
  if (raw === undefined) return null;
  return Array.isArray(raw) ? raw.join(", ") : raw;
}

/** 统一打开受控媒体 HTTP 响应：每跳重定向严格复核 https 与允许域名，沿用全局代理分发器。 */
export async function openMediaResponse(input: {
  url: string;
  rules: StockDownloadRules;
  fetchImpl: HttpFetch;
  signal?: AbortSignal | undefined;
  headers?: Record<string, string> | undefined;
  decompress?: boolean | undefined;
}): Promise<OpenedMediaResponse> {
  const allowed = (host: string): boolean => input.rules.isAllowedHost ? input.rules.isAllowedHost(host)
    : (input.rules.mediaHosts?.has(host) ?? false);
  let current = input.url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const target = new URL(current);
    if (target.protocol !== "https:" || !allowed(target.host)) {
      throw new StockUnavailableError("素材下载地址不在该来源允许的媒体域名内。");
    }
    const reqHeaders: Record<string, string> = { "accept-encoding": "identity", ...(input.headers ?? {}) };
    let location: string | null;
    let res: OpenedMediaResponse;
    if (input.fetchImpl !== fetch) {
      const response = await input.fetchImpl(current, {
        headers: reqHeaders,
        ...(input.signal ? { signal: input.signal } : {}),
        redirect: "manual",
      });
      location = response.headers.get("location");
      res = {
        status: response.status,
        resolvedUrl: current,
        contentLength: response.headers.get("content-length"),
        contentRange: response.headers.get("content-range"),
        contentEncoding: response.headers.get("content-encoding"),
        etag: response.headers.get("etag"),
        lastModified: response.headers.get("last-modified"),
        cacheControl: response.headers.get("cache-control"),
        body: response.body ? Readable.fromWeb(response.body as import("node:stream/web").ReadableStream) : null,
      };
    } else {
      // 直接消费 HTTP 接收缓冲区，避免 Fetch 在数百 MiB 下载中转换 Web Stream 时重复分配字节。
      const dispatcher = input.decompress
        ? getGlobalDispatcher().compose(interceptors.decompress())
        : getGlobalDispatcher();
      const response = await request(current, {
        method: "GET",
        signal: input.signal ?? null,
        headers: reqHeaders,
        dispatcher,
      });
      const lengthHeader = singleHeader(response.headers, "content-length");
      const rangeHeader = singleHeader(response.headers, "content-range");
      const encodingHeader = singleHeader(response.headers, "content-encoding");
      const locationHeader = singleHeader(response.headers, "location");
      const etagHeader = singleHeader(response.headers, "etag");
      const modifiedHeader = singleHeader(response.headers, "last-modified");
      if (lengthHeader === "ambiguous" || rangeHeader === "ambiguous" || encodingHeader === "ambiguous" || locationHeader === "ambiguous") {
        discardMediaBody(response.body);
        throw new StockUnavailableError("素材响应头存在冲突，已中止下载。");
      }
      location = locationHeader;
      res = {
        status: response.statusCode,
        resolvedUrl: current,
        contentLength: lengthHeader,
        contentRange: rangeHeader,
        contentEncoding: encodingHeader,
        // 重复歧义校验头原样透传为 "ambiguous"，绝不降格成 null 放过校验。
        etag: etagHeader,
        lastModified: modifiedHeader,
        cacheControl: mergedCacheControl(response.headers),
        body: response.body,
      };
    }
    if (res.status >= 300 && res.status < 400) {
      discardMediaBody(res.body);
      if (typeof location !== "string" || location.trim().length === 0) {
        throw new StockUnavailableError("素材重定向缺少目标地址。");
      }
      current = new URL(location, current).toString();
      continue;
    }
    return res;
  }
  throw new StockUnavailableError("素材下载重定向次数过多。");
}

/** 单流落盘：仅接受完整 HTTP 200（拒收 206 及携带 Content-Range 的伪部分 200），校验上限、短读/超读并节流上报按序进度。 */
export async function streamSingleResponse(
  res: OpenedMediaResponse,
  input: { maxBytes: number; signal?: AbortSignal | undefined; onProgress?: StockDownloadProgress | undefined },
  sink: StockDownloadSink,
): Promise<void> {
  const stream = res.body;
  if (res.status !== 200 || !stream) {
    throw new StockUnavailableError(`素材下载失败（HTTP ${res.status}）。`);
  }
  if (res.contentRange !== null) {
    throw new StockUnavailableError("素材单流响应包含分段范围头，已中止下载。");
  }
  const identityEncoding = isIdentityEncoding(res.contentEncoding);
  let knownTotal: number | undefined;
  if (res.contentLength !== null) {
    const parsedLength = parseStrictContentLength(res.contentLength);
    if (parsedLength === null) throw new StockUnavailableError("素材响应长度无效。");
    if (identityEncoding) {
      if (parsedLength > input.maxBytes) throw new StockUnavailableError("素材文件超过大小上限。");
      knownTotal = parsedLength;
    }
  }
  const progress = createProgressReporter(input.onProgress);
  let received = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      received += chunk.byteLength;
      if (received > input.maxBytes) {
        done(new StockUnavailableError("素材文件超过大小上限。"));
        return;
      }
      if (knownTotal !== undefined && received > knownTotal) {
        done(new StockUnavailableError("素材响应字节数超出声明总长。"));
        return;
      }
      progress.report(received, knownTotal);
      done(null, chunk);
    },
    flush(done) {
      if (knownTotal !== undefined && received !== knownTotal) {
        done(new StockUnavailableError("素材下载不完整，请稍后重试。"));
        return;
      }
      done();
    },
  });
  await pipeline(stream, limit, sink, { signal: input.signal });
  progress.complete(received, knownTotal);
}

export async function downloadSingleStream(input: {
  url: string;
  rules: StockDownloadRules;
  maxBytes: number;
  fetchImpl: HttpFetch;
  signal?: AbortSignal | undefined;
  onProgress?: StockDownloadProgress | undefined;
}, sink: StockDownloadSink): Promise<void> {
  try {
    const res = await openMediaResponse({
      url: input.url,
      rules: input.rules,
      fetchImpl: input.fetchImpl,
      signal: input.signal,
      decompress: true,
    });
    try {
      await streamSingleResponse(res, input, sink);
    } finally {
      discardMediaBody(res.body);
    }
  } catch (error) {
    if (error instanceof StockUnavailableError) throw error;
    if (input.signal?.aborted) throw error;
    throw new StockUnavailableError("素材下载暂时不可用，请稍后重试。");
  }
}

export async function downloadWithinBounds(input: {
  url: string;
  rules: StockDownloadRules;
  maxBytes: number;
  fetchImpl: HttpFetch;
  signal?: AbortSignal | undefined;
  accelerateRange?: boolean | undefined;
  onProgress?: StockDownloadProgress | undefined;
}, sink: StockDownloadSink): Promise<void> {
  if (input.accelerateRange) {
    return downloadVideoWithRange(input, sink);
  }
  return downloadSingleStream(input, sink);
}
