import { StreamedVideoJson } from "./video-image-inputs.js";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import type { ExecutionObservation, OperationSpec } from "../../shared/agent/generated/contracts.js";
import type { AgentDatabase } from "./db.js";
import type { ProductionBlobs } from "./production-blobs.js";
import { attemptOutput, completedUsage, recordAttemptOutput, runRow } from "./production-store.js";
import { InvalidVideoFile, probeVideoFile, type VideoFileFacts } from "./media-probe.js";
import { AgentError } from "./errors.js";
import { openPinnedPublicDispatcher, type HostResolver } from "./network-policy.js";
import { digestOf, type AgentClock } from "./util.js";

// 供应商媒体端口共用的一次性收尾件：受控 HTTP、确定性下载与观测/收据工厂。
// 各端口自带协议 wire 与冻结参数校验；这里不做供应商分支，也不引入端口基类。

export class ProviderHttpError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export interface ProviderHttpOptions {
  fetchImpl?: typeof fetch | undefined;
  requestTimeoutMs?: number | undefined;
}

const CREDENTIAL_REDACTED = "[已隐去凭据]";
const MAX_PROVIDER_ERROR_CHARS = 160;
// 供应商拒绝文案可能回显请求里的凭据：Bearer 串、带凭据名的赋值（保留固定词表里的凭据名，只隐去值）、sk- 开头的 Key 形状。
const CREDENTIAL_PATTERNS: [RegExp, string][] = [
  [/\b(bearer|basic)\s+[A-Za-z0-9\-._~+/=]{6,}/gi, `$1 ${CREDENTIAL_REDACTED}`],
  [/\b(api[_-]?key|access[_-]?key|secret|token|authorization|password)(["']?\s*[:=]\s*["']?)[^\s"';,}&]{4,}/gi, `$1$2${CREDENTIAL_REDACTED}`],
  [/\bsk-[A-Za-z0-9*_\-]{4,}/g, CREDENTIAL_REDACTED],
];

interface ProviderErrorBody {
  error?: { code?: unknown; message?: unknown } | null;
  code?: unknown;
  message?: unknown;
  base_resp?: { status_code?: unknown; status_msg?: unknown } | null;
}

/**
 * 供应商错误体的受控摘要：只读白名单里的错误码与说明，其余正文可能回显请求内容，不进观测。
 * 返回 `（错误码：说明）` 后缀（压成单行、至多 160 字），隐去本次 Key 与疑似凭据片段；没有可用字段返回空串。
 */
export function extractSafeProviderError(parsed: unknown, apiKey: string): string {
  const body = (typeof parsed === "object" && parsed !== null ? parsed : {}) as ProviderErrorBody;
  // 数值型的码（如 base_resp.status_code）同样算可读说明。
  const read = (value: unknown): string => typeof value === "string" || typeof value === "number" ? String(value) : "";
  const baseRespCode = read(body.base_resp?.status_code);
  const parts = [
    read(body.error?.code), read(body.code), baseRespCode ? `base_resp ${baseRespCode}` : "",
    read(body.error?.message), read(body.message), read(body.base_resp?.status_msg),
  ];
  const redacted = CREDENTIAL_PATTERNS.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement),
      [...new Set(parts.filter(Boolean))].join("：").replaceAll(apiKey, CREDENTIAL_REDACTED))
    .replace(/[\p{Cc}\s]+/gu, " ").trim();
  if (!redacted) return "";
  return `（${redacted.length > MAX_PROVIDER_ERROR_CHARS ? `${redacted.slice(0, MAX_PROVIDER_ERROR_CHARS - 1)}…` : redacted}）`;
}

/** 受控 JSON 请求：非 2xx 抛 ProviderHttpError（HTTP 状态 + 受控错误摘要，见 extractSafeProviderError）；非对象响应抛错。 */
export async function providerRequestJson(method: "POST" | "GET", url: URL, apiKey: string, body: unknown,
  options: ProviderHttpOptions & { headers?: Record<string, string>; signal?: AbortSignal | undefined } = {}): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.requestTimeoutMs ?? 30_000);
  try {
    const response = await (options.fetchImpl ?? fetch)(url, {
      method, redirect: "error", signal: options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(options.headers ?? {}),
      },
      ...(body instanceof StreamedVideoJson ? { body: body.stream(), duplex: "half" } : body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    let parsed: unknown;
    try { parsed = text ? JSON.parse(text) : {}; } catch { /* 非 JSON 响应按状态处理 */ }
    if (!response.ok) throw new ProviderHttpError(`HTTP ${response.status}${extractSafeProviderError(parsed, apiKey)}`, response.status);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("供应商响应不是对象。");
    return parsed as Record<string, unknown>;
  } finally {
    clearTimeout(timer);
  }
}

export class NonCompliantOutput extends Error {}

/**
 * 请求确定没有送达供应商（发出前停止、连接未建立、缺凭据），或被同步拒绝且没有建立任务：费用确定为 0，
 * 当场签发 0 元权威结算，不进待对账队列、不占预算。证据是这条观测本身，随观测一并登记进 ledger_observations。
 * 生成指令已发出之后的失败/取消不得套用：实际费用未知，保持待对账。
 */
export function withZeroCostBilling(observation: ExecutionObservation): ExecutionObservation {
  return { ...observation, billing: {
    kind: "authoritative", billingFactId: `zero-${observation.attemptId}`, sourceRevision: "1",
    netAmount: { currency: "CNY", amountMinor: 0 }, final: true, evidenceId: observation.observationId,
  } };
}

export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;

export interface DownloadOptions {
  downloadTimeoutMs?: number | undefined;
  maxDownloadBytes?: number | undefined;
  /** 跳转目标的解析器；缺省用系统解析。 */
  resolveHost?: HostResolver | undefined;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_DOWNLOAD_REDIRECTS = 5;

/**
 * 确定性下载：先写 .part 再原子改名；带超时与字节上限，超限判非合规（完整事实，不是网络失败）。
 * 成片下载不带凭据，对象存储/CDN 常以 302 换到签名地址：手工逐跳跟随，每个跳转目标先过安全边界（有效的 HTTP(S) 地址、解析结果不在内网），不附加任何请求头。
 */
export async function downloadToFile(fetchImpl: typeof fetch, url: URL, attemptDir: string, finalFile: string, options: DownloadOptions = {}): Promise<void> {
  await mkdir(attemptDir, { recursive: true, mode: 0o700 });
  const temporary = path.join(attemptDir, "download.part");
  const controller = new AbortController();
  const limit = options.maxDownloadBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
  let received = 0;
  const pinnedClosers: (() => Promise<void>)[] = [];
  const timer = setTimeout(() => controller.abort(), options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS);
  try {
    const fetchPinned = async (targetUrl: URL): Promise<Response> => {
      const pinned = await openPinnedPublicDispatcher(targetUrl, fetchImpl, { resolveHost: options.resolveHost });
      pinnedClosers.push(pinned.close);
      const init = {
        signal: controller.signal,
        redirect: "manual" as const,
        ...(pinned.dispatcher ? { dispatcher: pinned.dispatcher } : {}),
      };
      return fetchImpl(targetUrl, init);
    };
    let current = url;
    // 首跳与每次 3xx 跳转统一过安全边界并固定已核验 IP，防止被控或自定义供应商直接返回内网/云元数据地址或 DNS 重绑定。
    let response = await fetchPinned(current);
    for (let hop = 0; REDIRECT_STATUSES.has(response.status); hop += 1) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (location === null || hop === MAX_DOWNLOAD_REDIRECTS) throw new Error(`下载失败：HTTP ${response.status}`);
      // 只跟随有效的 HTTP(S) 地址，且解析结果不在内网；这是重试也不会变的明确拒绝，由收尾方落 failed 终态。
      const target = URL.parse(location, current);
      if (!target || (target.protocol !== "http:" && target.protocol !== "https:")) {
        throw new AgentError("FORBIDDEN", "下载跳转地址不是有效的 HTTP(S) 地址，已拒绝跟随。");
      }
      current = target;
      response = await fetchPinned(current);
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(`下载失败：HTTP ${response.status}`);
    }
    const declared = Number(response.headers.get("content-length") ?? Number.NaN);
    if (Number.isSafeInteger(declared) && declared > limit) {
      await response.body.cancel();
      throw new NonCompliantOutput(`文件超过大小上限（${declared} 字节）`);
    }
    const capped = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream);
    capped.on("data", (chunk: Buffer) => {
      received += chunk.length;
      if (received > limit) controller.abort();
    });
    await pipeline(capped, createWriteStream(temporary, { mode: 0o600, flush: true }));
    await rename(temporary, finalFile);
  } catch (error) {
    if (received > limit) throw new NonCompliantOutput("文件超过下载大小上限。");
    throw error;
  } finally {
    clearTimeout(timer);
    await Promise.allSettled(pinnedClosers.map(close => close()));
    await rm(temporary, { force: true });
  }
}

export function validateHttpUrl(value: unknown): URL {
  if (value instanceof URL) {
    if (value.protocol !== "https:" && value.protocol !== "http:") {
      throw new NonCompliantOutput("供应商返回的下载地址不是合法的 HTTP(S) URL");
    }
    return value;
  }
  let url: URL | null = null;
  if (typeof value === "string") {
    try { url = new URL(value); } catch { url = null; }
  }
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
    throw new NonCompliantOutput("供应商返回的下载地址不是合法的 HTTP(S) URL");
  }
  return url;
}

/**
 * 观测与收据工厂：同一 attempt 的确定性观测使用稳定 observationId 与提交时间，
 * stable/unstable unknown 的区别只在是否允许产生新事实。nonCompliant 落 failed 收据。
 */
export class PortObservations {
  constructor(private readonly db: AgentDatabase, private readonly clock: AgentClock, readonly scopeKey: string) {}

  now(): string { return this.clock(); }

  deterministic(attemptId: string, state: "failed" | "cancelled", providerTaskId: string | null, message: string): ExecutionObservation {
    return {
      observationId: `obs-${digestOf({ attemptId, scope: this.scopeKey, state, message }).slice(0, 24)}`,
      attemptId, state, providerTaskId, blob: null, observedAt: this.stableTime(attemptId), message, billing: null,
    };
  }

  deterministicSucceeded(attemptId: string, providerTaskId: string | null, blobId: string, digest: string,
    mimeType: "video/mp4" | "video/webm" | "audio/mpeg" | "audio/wav" = "video/mp4",
    message = mimeType.startsWith("audio/") ? "供应商音频已解码并核对通过。" : "供应商视频已下载并核对通过。"): ExecutionObservation {
    return {
      observationId: `obs-${digestOf({ attemptId, scope: this.scopeKey, state: "succeeded", blobId }).slice(0, 24)}`,
      attemptId, state: "succeeded", providerTaskId, blob: { id: blobId, digest, mimeType },
      observedAt: this.stableTime(attemptId), message, billing: null, ...completedUsage(this.db,attemptId),
    };
  }

  // 稳定未知：同一 attempt 每次查询得到同一条观测，不生成新事实。
  stableUnknown(attemptId: string, message: string, providerTaskId: string | null = null): ExecutionObservation {
    return {
      observationId: `obs-${digestOf({ attemptId, scope: `${this.scopeKey}-unknown`, message }).slice(0, 24)}`,
      attemptId, state: "unknown", providerTaskId, blob: null, observedAt: this.stableTime(attemptId), message, billing: null,
    };
  }

  unstableUnknown(attemptId: string, providerTaskId: string | null, message: string): ExecutionObservation {
    return {
      observationId: `obs-${digestOf({ attemptId, scope: `${this.scopeKey}-transient`, at: this.clock(), message }).slice(0, 24)}`,
      attemptId, state: "unknown", providerTaskId, blob: null, observedAt: this.clock(), message, billing: null,
    };
  }

  // 完整文件已取得且确定不合规：failed 终态、保留 task ID 与原因、费用独立待核，不再获取同一无效文件。
  nonCompliant(attemptId: string, providerTaskId: string | null, reason: string): ExecutionObservation {
    return this.failedOutput(attemptId, providerTaskId, `已完整取得的输出不满足冻结参数：${reason}`);
  }

  // 成片下载被安全边界明确拒绝（跳转目标落在内网，或不是有效的 HTTP(S) 地址）：重试不会改变结果，
  // 同样 failed 终态并保留 task ID 与原因；费用独立待核。
  blockedDownload(attemptId: string, providerTaskId: string | null, reason: string): ExecutionObservation {
    return this.failedOutput(attemptId, providerTaskId, `成片下载被安全边界拒绝：${reason}`);
  }

  private failedOutput(attemptId: string, providerTaskId: string | null, message: string): ExecutionObservation {
    this.db.transaction(() => recordAttemptOutput(this.db, this.clock(), attemptId,
      { ...(providerTaskId ? { providerTaskId } : {}), exitKind: "failed", detail: message }))();
    return this.deterministic(attemptId, "failed", providerTaskId, message);
  }

  stableTime(attemptId: string): string {
    const row = this.db.prepare("SELECT r.created_at AS at FROM production_runs r JOIN production_attempts a ON a.run_id=r.id WHERE a.id=?")
      .get(attemptId) as { at: string } | undefined;
    return row?.at ?? this.clock();
  }
}

// 崩溃恢复要能接管尚未记收据的完整成品。只有终态或成品收据允许删除整个尝试目录。
async function releaseSettledAttempt(db: AgentDatabase, directory: string, attemptId: string): Promise<void> {
  const receipt = attemptOutput(db, attemptId);
  if (receipt?.blob_id || receipt?.exit_kind) await rm(directory, { recursive: true, force: true });
}

// 供应商 JSON 以 hex/base64 返回完整字符串；按编码单元分块解码，不再复制一整份媒体 Buffer。
export function* decodedMediaChunks(encoded: string, encoding: "hex" | "base64"): Generator<Buffer> {
  const step = 64 * 1024;
  for (let offset = 0; offset < encoded.length; offset += step) yield Buffer.from(encoded.slice(offset, offset + step), encoding);
}

export async function withAttemptFiles<T>(db: AgentDatabase, workRoot: string, attemptId: string, action: () => Promise<T>): Promise<T> {
  try { return await action(); }
  finally { await releaseSettledAttempt(db, path.join(workRoot, attemptId), attemptId); }
}

export async function sweepAttemptFiles(db: AgentDatabase, workRoot: string): Promise<void> {
  let entries;
  try { entries = await readdir(workRoot, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const directory = path.join(workRoot, entry.name);
    const state = db.prepare("SELECT state FROM production_attempts WHERE id=?").pluck().get(entry.name);
    if (["succeeded", "failed", "cancelled"].includes(String(state)) ||
      (state === undefined && (await stat(directory)).mtimeMs < Date.now() - 86400_000)) {
      await rm(directory, { recursive: true, force: true });
    } else await releaseSettledAttempt(db, directory, entry.name);
  }
}

export interface SettleVideoParams {
  usage?:import("../../shared/agent/generated/contracts.js").ProviderUsage;
  db: AgentDatabase;
  blobs: ProductionBlobs;
  observations: PortObservations;
  attemptId: string;
  runId: string;
  operationId: string;
  providerTaskId: string | null;
  /** 确定性成品位置；与 attemptDir 配合恢复已下载文件。 */
  attemptDir: string;
  finalFile: string;
  /** 供应商刚返回的下载地址（支持直接传入原始值，在收尾边界按 NonCompliantOutput 校验）；恢复已有文件时不传。 */
  download?: { url: unknown; fetchImpl: typeof fetch } & DownloadOptions;
  /** 冻结参数校验：返回不合规原因（完整文件已取得，判 failed），null 表示通过。 */
  validate: (facts: VideoFileFacts, op: Extract<OperationSpec, { kind: "video" }>) => string | null;
  /** 下载/探测暂时失败时保留任务与文件的 running 文案。 */
  retryMessage: string;
}

/** 供应商视频成片的共同收尾：下载到确定性位置、probe、按冻结参数校验、发布 blob 并记录收据。 */
export async function settleDownloadedVideo(params: SettleVideoParams): Promise<ExecutionObservation> {
  const { db, blobs, observations } = params;
  try {
    if (params.download) {
      const validatedUrl = validateHttpUrl(params.download.url);
      await downloadToFile(params.download.fetchImpl, validatedUrl, params.attemptDir, params.finalFile, params.download);
    }
    const facts = await probeVideoFile(params.finalFile);
    const row = db.prepare("SELECT spec_json FROM production_operations WHERE run_id=? AND id=?")
      .get(params.runId, params.operationId) as { spec_json: string };
    const op = JSON.parse(row.spec_json) as Extract<OperationSpec, { kind: "video" }>;
    const reason = params.validate(facts, op);
    if (reason) return observations.nonCompliant(params.attemptId, params.providerTaskId, reason);
    const run = runRow(db, params.runId);
    const blob = await blobs.persistFromFileAsync(run.owner_id, run.conversation_id, params.finalFile, "video/mp4", facts.durationMs);
    const usage={...params.usage,mediaDurationMs:facts.durationMs,width:facts.width,height:facts.height,resolution:op.parameters.resolution};
    db.transaction(() => recordAttemptOutput(db, observations.now(), params.attemptId,
      { ...(params.providerTaskId ? { providerTaskId: params.providerTaskId } : {}), blobId: blob.id, digest: blob.digest,usage }))();
    return observations.deterministicSucceeded(params.attemptId, params.providerTaskId, blob.id, blob.digest);
  } catch (error) {
    if (error instanceof InvalidVideoFile || error instanceof NonCompliantOutput) {
      return observations.nonCompliant(params.attemptId, params.providerTaskId, error.message);
    }
    if (error instanceof AgentError && error.code === "FORBIDDEN") {
      return observations.blockedDownload(params.attemptId, params.providerTaskId, error.message);
    }
    // 网络或探测工具暂不可用：保留任务与完整文件；已有文件不会重新下载。
    return {
      observationId: `obs-${digestOf({ attemptId: params.attemptId, scope: `${observations.scopeKey}-download-retry`, at: observations.now() }).slice(0, 24)}`,
      attemptId: params.attemptId, state: "running", providerTaskId: params.providerTaskId, blob: null,
      observedAt: observations.now(),
      message: params.retryMessage,
      billing: null,
    };
  } finally { await releaseSettledAttempt(db, params.attemptDir, params.attemptId); }
}

/** 时长容差：帧周期内视为与冻结秒数一致。 */
export function durationMismatch(facts: VideoFileFacts, expectedSeconds: number): string | null {
  const expectedMs = expectedSeconds * 1000;
  const frameMs = Math.ceil(1000 / (facts.frameRate ?? 24));
  return Math.abs(facts.videoDurationMs - expectedMs) > frameMs
    ? `输出时长 ${facts.videoDurationMs} ms 与冻结秒数 ${expectedMs} ms 不符（容差 ${frameMs} ms）` : null;
}

/** 冻结画幅：允许宽高各 maxRounding 像素的取整误差（默认 1 像素），不把明确的 1:1 当作 16:9。 */
export function aspectRatioMismatch(facts: VideoFileFacts, aspectRatio: Extract<OperationSpec, { kind: "video" }>["parameters"]["aspectRatio"],
  maxRounding = 1): string | null {
  const [widthRatio, heightRatio] = aspectRatio.split(":").map(Number) as [number, number];
  return Math.abs(facts.width * heightRatio - facts.height * widthRatio) > maxRounding * (widthRatio + heightRatio)
    ? `输出画幅 ${facts.width}x${facts.height} 与冻结比例 ${aspectRatio} 不符` : null;
}

/** 原声开关校验：native 必须有音轨，none 必须无声。 */
export function audioModeMismatch(facts: VideoFileFacts, audioMode: "none" | "native"): string | null {
  if (audioMode === "native" && !facts.hasAudio) return "输出无声音轨，与原生音画要求不符";
  if (audioMode === "none" && facts.hasAudio) return "输出含声音轨，与冻结的无声要求不符";
  return null;
}
