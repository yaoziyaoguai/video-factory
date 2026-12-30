import type { EditCommand, EditJob, EditJobs, UploadSessionState } from "../../shared/agent/generated/contracts.js";
import type { ProviderConnectionProbe, ProviderConnectionSettings, RemoveProviderConnection, RemoveProviderConnectionReceipt, SaveProviderConnection, SaveProviderConnectionReceipt, AvailableProviderModels, TextModelCapability, TextModelIdentity } from "../../shared/agent/generated/contracts.js";
import { getAuthGeneration, notifyAuthenticationLoss, takeInitialBootstrap } from "../auth-api.js";
import { hashBlobSha256 } from "./sha256.js";
import { DRAFT_SEND_HEADER, DRAFT_SEND_VERSION } from "../../shared/agent/draft-send-protocol.js";
import {
  coalesceSettingsRead,
  hasFreeServiceSecret,
  hasProviderConnectionSecret,
  invalidateSettingsPrefix,
  invalidateSettingsResources,
  type CoalescedReadOptions,
} from "./settings-reads.js";
import type {
  ArtifactDraft, ArtifactHead, ArtifactRevision, Bootstrap, Conversation, ConversationPage, FeedbackInput, FeedbackReceipt,
  Message, MessageInput, MessagePage, Proposal, RequestReceipt, Snapshot, Target, ContextStatus, RequestProgress,
  Error as ContractError, BusinessEvent, TextDelta, ArtifactPage, ProposalPage, Run, RunPage, AdmissionReceipt, AcceptProposal, RebindProposal, CancelReceipt, CancelRun,
  LibraryVideo, LibraryVideoPage, LibraryAsset, LibraryAssetPage, LibraryAssetMediaKind, LibraryAssetSourceCategory, LibraryAssetRef, LibraryAssetVersion,
  Work, MaterialBatch, ReviewApprovalHistoryPage, WorkPage,
  UserProfile, SaveUserProfile, SaveUserProfileReceipt, StorageUsage, CleanupStorage, StorageCleanupReceipt,
  PexelsSettings, NewsNowSettings, KeyedMaterialSettings, KeylessMaterialSettings, EdgeTtsSettings, FreeServiceSettingsDirectory,
  SavePexelsSettings, SaveNewsNowSettings, SaveKeylessServiceSettings, SaveEdgeTtsSettings, SaveFreeServiceSettingsReceipt,
  SkillPackagesView, InstallSkillPackage, RemoveSkillPackage, UploadForm, UploadReceipt,
  CreateSubtitleTrack, SaveSubtitleRevision, SubtitleReceipt, RemixTimeline, RemixCommand, LocalCreationReceipt,
  StudioAccounts, CreateStudioAccount, UpdateStudioAccount, SaveBudgetPolicy, BudgetPolicies, BudgetPolicy, BudgetSummary,
  DomesticVideoPlatform, SocialPublishChannel, SocialPublishModality, SocialPublishMode, SocialPublishPlatformCopy, SocialPublishDraft,
  SocialPublishAudioReleaseConfig, SocialPublishMusicMetadata, PodcastShowView, SavePodcastShowInput,
  SocialPublishDispatchTargetStatus, SocialPublishDispatchTarget, SocialPublishDispatch,
  SocialPublishView, SaveSocialPublishDraftInput, CreateSocialPublishDispatchInput, UpdateSocialPublishReceiptInput,
  WechatMpConnectionView, SaveWechatMpConnectionInput, DeleteWechatMpConnectionInput,
} from "../../shared/agent/generated/contracts.js";

// /api/agent/v1 的浏览器客户端：类型全部来自生成契约，不手写第二份 DTO。
// 变更请求带工作台安全头；错误按契约 Error 形状归一。SSE 用原生 EventSource（GET 无需头）。

export type AgentErrorPayload = ContractError & { status: number };

// 免费服务标识与读写形状：合同层没有单一枚举，按各 settings 的 serviceId 判别。
export type FreeServiceId = FreeServiceSettings["serviceId"];
export type FreeServiceSettings = PexelsSettings | KeyedMaterialSettings | KeylessMaterialSettings | NewsNowSettings | EdgeTtsSettings;
export type SaveFreeServiceSettingsInput = SavePexelsSettings | SaveKeylessServiceSettings | SaveNewsNowSettings | SaveEdgeTtsSettings;

export class AgentApiError extends Error {
  constructor(readonly payload: AgentErrorPayload) {
    super(payload.message);
    this.name = "AgentApiError";
  }
}

async function requestJson<T>(method: string, url: string, body?: unknown, cache?: RequestCache, signal?: AbortSignal, headers?: Record<string, string>): Promise<T> {
  const requestGeneration = getAuthGeneration();
  const response = await fetch(url, {
    method,
    ...(cache ? { cache } : {}),
    ...(signal ? { signal } : {}),
    // GET/HEAD 不需要也不带安全头；变更必须可识别来源。
    headers: {
      ...headers,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(method === "GET" || method === "HEAD" ? {} : { "x-video-factory-request": "studio" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }).catch(error => {
    if (signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) throw abortError();
    throw new Error("连接暂不可用，请检查服务后重试。");
  });
  notifyAuthenticationLoss(url, response.status, requestGeneration);
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  const text = await response.text();
  let decoded: unknown = null;
  let parsed: Record<string, unknown> | null = null;
  let parsedJson = !text;
  if (text && (!contentType || contentType.includes("json") || contentType.startsWith("text/plain"))) {
    try {
      decoded = JSON.parse(text);
      parsed = decoded && typeof decoded === "object" ? decoded as Record<string, unknown> : null;
      parsedJson = true;
    } catch {
      parsedJson = false;
    }
  }
  if (!response.ok) {
    throw new AgentApiError({
      code: typeof parsed?.code === "string" ? parsed.code as ContractError["code"] : "TEMPORARILY_UNAVAILABLE",
      message: typeof parsed?.message === "string" ? parsed.message : `请求失败（HTTP ${response.status}）`,
      requestId: typeof parsed?.requestId === "string" ? parsed.requestId : "",
      retryAction: typeof parsed?.retryAction === "string" ? parsed.retryAction as ContractError["retryAction"] : "wait",
      currentRevisionId: typeof parsed?.currentRevisionId === "string" ? parsed.currentRevisionId : null,
      status: response.status,
    });
  }
  if (!parsedJson) {
    throw new AgentApiError({
      code: "TEMPORARILY_UNAVAILABLE",
      message: `请求失败（HTTP ${response.status}）`,
      requestId: "",
      retryAction: "wait",
      currentRevisionId: null,
      status: response.status,
    });
  }
  return decoded as T;
}

function newCommandId(): string {
  const random = Math.random().toString(36).slice(2, 10);
  return `cmd-${Date.now().toString(36)}-${random}`;
}

export type UploadProgressStage =
  | "preparing"
  | "sending"
  | "awaiting_receipt"
  | "reconciling"
  | "retrying"
  | "verifying"
  | "stored";

export interface UploadProgressMetrics {
  loadedBytes: number;
  totalBytes: number;
  bytesPerSecond: number | null;
  resumedBytes?: number;
  uploadId?: string;
  stage?: UploadProgressStage;
  /** 仅按服务端已知唯一分片累计的已确认字节，绝不用在途暂估冒充已存储。 */
  confirmedBytes?: number;
  /** 当前在途发送但尚未收到服务端 200 确认的暂估字节。 */
  inFlightBytes?: number;
  confirmedChunks?: number;
  totalChunks?: number;
  /** 1-based 分片序号及重试次数，仅 stage === "retrying" 时存在。 */
  retryingChunk?: number;
  retryAttempt?: number;
}

export const UPLOAD_PAUSE_ABORT_REASON = Symbol.for("frame.upload.pause_abort");

function isUploadPauseAbort(signal: AbortSignal): boolean {
  return signal.reason === UPLOAD_PAUSE_ABORT_REASON;
}

function cancelUploadSession(conversationId: string, uploadId: string): void {
  const url = `/api/agent/v1/conversations/${encodeURIComponent(conversationId)}/upload-sessions/${encodeURIComponent(uploadId)}`;
  void fetch(url, {
    method: "DELETE",
    headers: { "x-video-factory-request": "studio" },
    keepalive: true,
  }).catch(() => undefined);
}

export const CHUNK_UPLOAD_THRESHOLD_BYTES = 4 * 1024 * 1024;
const CHUNK_SIZE_BYTES = 4 * 1024 * 1024;
const CHUNK_SIZE_MODERATE_BYTES = 2 * 1024 * 1024;
const CHUNK_SIZE_SLOW_BYTES = 1 * 1024 * 1024;
const CHUNK_CONCURRENCY = 3;
const CHUNK_MAX_ATTEMPTS = 3;
const RECONCILE_SETTLE_MS = 1_500;
const SEND_STALL_MIN_MS = 20_000;
const SEND_STALL_MAX_MS = 60_000;
const RECEIPT_WAIT_MIN_MS = 15_000;
const RECEIPT_WAIT_MAX_MS = 180_000;
const RECEIPT_WAIT_MARGIN_MS = 15_000;
const WEAK_UPLINK_FLOOR_BPS = 64 * 1024;
const SINGLE_UPLOAD_STALL_TIMEOUT_MS = 60_000;
const PROGRESS_EMIT_INTERVAL_MS = 120;
const NETWORK_TELEMETRY_TTL_MS = 120_000;
const SLOW_UPLINK_BPS = 160 * 1024;
const MODERATE_UPLINK_BPS = 400 * 1024;
const FAST_RAMP_UPLINK_BPS = 1024 * 1024;
const fileDigests = new WeakMap<File, string>();
const retryAfterByError = new WeakMap<object, number>();

export interface UploadNetworkProfile {
  recentBps: number | null;
  recentBpsAt: number;
  receiptWaitSamplesMs: number[];
  congestedUntilMs: number;
}

const uploadNetworkProfile: UploadNetworkProfile = {
  recentBps: null,
  recentBpsAt: 0,
  receiptWaitSamplesMs: [],
  congestedUntilMs: 0,
};

export function resetUploadNetworkProfile(): void {
  uploadNetworkProfile.recentBps = null;
  uploadNetworkProfile.recentBpsAt = 0;
  uploadNetworkProfile.receiptWaitSamplesMs.length = 0;
  uploadNetworkProfile.congestedUntilMs = 0;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function isUploadBackgrounded(): boolean {
  if (typeof document === "undefined") return false;
  if (document.visibilityState === "hidden") return true;
  if (typeof document.querySelector === "function") {
    return Boolean(document.querySelector(".agent-chat-workspace[hidden]"));
  }
  return false;
}

function readEffectiveNetworkType(): string | undefined {
  if (typeof navigator === "undefined") return undefined;
  const nav = navigator as Navigator & { connection?: { effectiveType?: string } };
  return nav.connection?.effectiveType;
}

function freshRecentBps(profile: UploadNetworkProfile, now: number): number | null {
  if (profile.recentBps === null || profile.recentBps <= 0) return null;
  if (now - profile.recentBpsAt > NETWORK_TELEMETRY_TTL_MS) return null;
  return profile.recentBps;
}

export function chooseUploadChunkPlan(
  fileSize: number,
  options: {
    recentBps?: number | null;
    congested?: boolean;
    backgrounded?: boolean;
    effectiveType?: string | undefined;
  } = {},
): { chunkSize: number; initialConcurrency: number } {
  const effectiveType = options.effectiveType ?? readEffectiveNetworkType();
  const bps = options.recentBps ?? null;
  const congested = Boolean(options.congested);
  const backgrounded = options.backgrounded ?? isUploadBackgrounded();
  let chunkSize: number;
  let initialConcurrency: number;
  if (effectiveType === "slow-2g" || effectiveType === "2g") {
    chunkSize = CHUNK_SIZE_SLOW_BYTES;
    initialConcurrency = 1;
  } else if (bps === null || bps <= 0) {
    // 未测得真实端到端 HTTP 回执吞吐前保守起步（1 MiB × 1），避免弱网把多片大块同时压入本地代理/TCP 缓冲。
    chunkSize = CHUNK_SIZE_SLOW_BYTES;
    initialConcurrency = 1;
  } else if (bps < SLOW_UPLINK_BPS) {
    chunkSize = CHUNK_SIZE_SLOW_BYTES;
    initialConcurrency = 1;
  } else if (effectiveType === "3g" || congested || bps < MODERATE_UPLINK_BPS) {
    chunkSize = CHUNK_SIZE_MODERATE_BYTES;
    initialConcurrency = 2;
  } else {
    chunkSize = CHUNK_SIZE_BYTES;
    initialConcurrency = CHUNK_CONCURRENCY;
  }
  if (backgrounded) initialConcurrency = 1;
  return { chunkSize: Math.min(chunkSize, Math.max(1, fileSize)), initialConcurrency };
}

export function computeUploadTimeouts(
  chunkBytes: number,
  options: {
    recentBps?: number | null;
    activeConcurrency?: number;
    receiptWaitSamplesMs?: readonly number[];
  } = {},
): { sendStallTimeoutMs: number; receiptTimeoutMs: number } {
  const concurrency = Math.max(1, Math.round(options.activeConcurrency ?? 1));
  const confirmedBps = options.recentBps !== undefined && options.recentBps !== null && options.recentBps > 0
    ? options.recentBps
    : null;
  // 仅依据已确认的端到端 HTTP 回执吞吐收紧计时；未知网络按弱网下限（64 KiB/s）覆盖真实物理线速，不被本地 XHR 缓冲进度误导。
  const effectiveFloorBps = confirmedBps !== null
    ? Math.max(32 * 1024, confirmedBps * 0.65)
    : WEAK_UPLINK_FLOOR_BPS;

  const bufferFlushMs = ((Math.min(chunkBytes, 512 * 1024) * concurrency) / effectiveFloorBps) * 1000;
  const sendStallTimeoutMs = clamp(
    Math.round(SEND_STALL_MIN_MS + bufferFlushMs * 1.5),
    SEND_STALL_MIN_MS,
    SEND_STALL_MAX_MS,
  );

  const physicsReceiptMs = ((chunkBytes * concurrency) / effectiveFloorBps) * 1000 + RECEIPT_WAIT_MARGIN_MS;
  const samples = options.receiptWaitSamplesMs ?? [];
  let sampleReceiptMs = 0;
  if (samples.length > 0) {
    const sorted = [...samples].sort((a, b) => a - b);
    const p90 = sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * 0.9))]!;
    sampleReceiptMs = p90 * 3 + 10_000;
  }
  const receiptTimeoutMs = clamp(
    Math.round(Math.max(physicsReceiptMs, sampleReceiptMs)),
    RECEIPT_WAIT_MIN_MS,
    RECEIPT_WAIT_MAX_MS,
  );
  return { sendStallTimeoutMs, receiptTimeoutMs };
}

function recordUploadTelemetryBps(bps: number, now = performance.now()): void {
  if (!Number.isFinite(bps) || bps <= 0) return;
  const prev = freshRecentBps(uploadNetworkProfile, now);
  uploadNetworkProfile.recentBps = prev === null ? bps : prev * 0.65 + bps * 0.35;
  uploadNetworkProfile.recentBpsAt = now;
}

function recordReceiptLatency(ms: number): void {
  if (!Number.isFinite(ms) || ms < 0) return;
  uploadNetworkProfile.receiptWaitSamplesMs.push(ms);
  if (uploadNetworkProfile.receiptWaitSamplesMs.length > 12) {
    uploadNetworkProfile.receiptWaitSamplesMs.shift();
  }
}

// 文件摘要按 File 对象缓存（仅存 64 字节 hex 摘要，绝不缓存文件字节）：上传本身与刷新恢复核对共用同一计算结果。
async function hashFile(
  file: File,
  signal?: AbortSignal,
  onProgress?: (hashedBytes: number, totalBytes: number) => void,
): Promise<string> {
  const cached = fileDigests.get(file);
  if (cached !== undefined) {
    onProgress?.(file.size, file.size);
    return cached;
  }
  const digest = await hashBlobSha256(file, signal, undefined, onProgress).catch(error => {
    if (signal?.aborted) throw abortError();
    throw error;
  });
  fileDigests.set(file, digest);
  return digest;
}

export function computeConfirmedSessionBytes(
  session: Pick<UploadSessionState, "chunkSize" | "totalChunks" | "uploadedChunks">,
  totalBytes: number,
): number {
  const seen = new Set<number>();
  let sum = 0;
  for (const index of session.uploadedChunks) {
    if (!Number.isInteger(index) || index < 0 || index >= session.totalChunks || seen.has(index)) continue;
    seen.add(index);
    const size = index === session.totalChunks - 1
      ? Math.max(0, totalBytes - index * session.chunkSize)
      : session.chunkSize;
    sum += size;
  }
  return Math.min(totalBytes, sum);
}

/** 查询已有分片会话状态（复用原 commandId 与摘要，返回服务端已确认分片或已完成回执）。 */
function queryUploadSession(
  conversationId: string,
  input: {
    commandId: string;
    expectedRevision: number;
    rights: UploadForm["rights"];
    fileName: string;
    mimeType: string;
    sizeBytes: number;
    digest: string;
    chunkSize?: number;
  },
  signal?: AbortSignal,
): Promise<UploadSessionState> {
  const base = `/api/agent/v1/conversations/${encodeURIComponent(conversationId)}/upload-sessions`;
  const chunkSize = input.chunkSize ?? chooseUploadChunkPlan(input.sizeBytes).chunkSize;
  return requestJson<UploadSessionState>("POST", base, {
    commandId: input.commandId,
    expectedRevision: input.expectedRevision,
    rights: input.rights,
    fileName: input.fileName,
    mimeType: input.mimeType,
    sizeBytes: input.sizeBytes,
    chunkSize,
    digest: input.digest,
  }, "no-store", signal).then(state => validateSessionState(state, input.sizeBytes));
}

function readUploadReceipt(conversationId: string, commandId: string, digest: string, signal?: AbortSignal): Promise<UploadReceipt> {
  return requestJson<UploadReceipt>(
    "GET",
    `/api/agent/v1/conversations/${encodeURIComponent(conversationId)}/uploads/${encodeURIComponent(commandId)}?digest=${encodeURIComponent(digest)}`,
    undefined,
    "no-store",
    signal,
  );
}

class UploadSpeedMeter {
  private readonly samples: Array<{ at: number; bytes: number }> = [];
  private baseBytes: number;

  constructor(initialBytes = 0) {
    this.baseBytes = initialBytes;
  }

  sample(totalLoadedBytes: number, now = performance.now()): number | null {
    const freshBytes = Math.max(0, totalLoadedBytes - this.baseBytes);
    this.samples.push({ at: now, bytes: freshBytes });
    const cutoff = now - 4000;
    while (this.samples.length > 2 && this.samples[0]!.at < cutoff) {
      this.samples.shift();
    }
    const oldest = this.samples[0]!;
    const elapsedMs = now - oldest.at;
    if (elapsedMs < 400 || freshBytes <= oldest.bytes) return null;
    return ((freshBytes - oldest.bytes) * 1000) / elapsedMs;
  }
}

function abortError(): DOMException {
  return new DOMException("已取消上传", "AbortError");
}

function parseRetryAfterMs(raw: string | null | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    return clamp(Number(trimmed) * 1000, 500, 15_000);
  }
  const at = Date.parse(trimmed);
  if (Number.isFinite(at)) {
    return clamp(at - Date.now(), 500, 15_000);
  }
  return undefined;
}

type ChunkErrorOutcome = "send_stalled" | "receipt_timeout" | "network_error" | "bad_response";

class ChunkUploadError extends Error {
  constructor(
    readonly outcome: ChunkErrorOutcome,
    message: string,
    readonly outcomeUnknown: boolean,
  ) {
    super(message);
    this.name = "ChunkUploadError";
  }
}

function waitRetryDelay(ms: number, signal: AbortSignal): Promise<void> {
  const requestGeneration = getAuthGeneration();
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(abortError()); return; }
    const hasWindowEvents = typeof window !== "undefined" && typeof window.addEventListener === "function";
    const cleanup = () => {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (hasWindowEvents) window.removeEventListener("online", onOnline);
    };
    const timer = window.setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onOnline = () => {
      cleanup();
      resolve();
    };
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (hasWindowEvents) window.addEventListener("online", onOnline, { once: true });
  });
}

function isRetryableUploadError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "AbortError") return false;
  if (error instanceof AgentApiError) {
    const status = error.payload.status;
    return status === 408 || status === 429 || status >= 500;
  }
  return true;
}

function isUnknownOutcomeError(error: unknown): boolean {
  if (error instanceof ChunkUploadError) return error.outcomeUnknown;
  if (error instanceof AgentApiError) {
    const status = error.payload.status;
    return status === 408 || status >= 500;
  }
  return true;
}

function validateSessionState(session: unknown, totalBytes: number): UploadSessionState {
  if (!session || typeof session !== "object") {
    throw new AgentApiError({
      code: "TEMPORARILY_UNAVAILABLE",
      message: "上传会话响应格式异常，请稍后重试。",
      requestId: "",
      retryAction: "wait",
      currentRevisionId: null,
      status: 502,
    });
  }
  const candidate = session as Partial<UploadSessionState>;
  const validLayout =
    typeof candidate.uploadId === "string" &&
    candidate.uploadId.length > 0 &&
    typeof candidate.chunkSize === "number" &&
    Number.isSafeInteger(candidate.chunkSize) &&
    candidate.chunkSize > 0 &&
    typeof candidate.totalChunks === "number" &&
    Number.isSafeInteger(candidate.totalChunks) &&
    candidate.totalChunks > 0 &&
    candidate.totalChunks === Math.ceil(totalBytes / candidate.chunkSize) &&
    Array.isArray(candidate.uploadedChunks);
  if (!validLayout) {
    throw new AgentApiError({
      code: "TEMPORARILY_UNAVAILABLE",
      message: "上传会话分片信息异常，请稍后重试。",
      requestId: "",
      retryAction: "wait",
      currentRevisionId: null,
      status: 502,
    });
  }
  return candidate as UploadSessionState;
}

function uploadSingleFile(
  conversationId: string,
  input: Omit<UploadForm, "file"> & { file: File },
  signal: AbortSignal,
  onProgress: (fraction: number, metrics?: UploadProgressMetrics) => void,
): Promise<UploadReceipt> {
  const url = `/api/agent/v1/conversations/${encodeURIComponent(conversationId)}/uploads`;
  const form = new FormData();
  form.append("commandId", input.commandId);
  form.append("expectedRevision", String(input.expectedRevision));
  form.append("rights", input.rights);
  form.append("file", input.file);
  const meter = new UploadSpeedMeter(0);
  const totalBytes = input.file.size;
  const startedAt = performance.now();
  const requestGeneration = getAuthGeneration();
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const xhr = new XMLHttpRequest();
    let stalled = false;
    let lastLoaded = 0;
    let lastEmitAt = 0;
    let stallTimer: number | undefined;
    const clearStall = () => {
      if (stallTimer !== undefined) { window.clearTimeout(stallTimer); stallTimer = undefined; }
    };
    const armStall = () => {
      clearStall();
      stallTimer = window.setTimeout(() => {
        stalled = true;
        xhr.abort();
      }, SINGLE_UPLOAD_STALL_TIMEOUT_MS);
    };
    const abort = () => { clearStall(); xhr.abort(); };
    signal.addEventListener("abort", abort, { once: true });
    xhr.onloadend = () => {
      clearStall();
      signal.removeEventListener("abort", abort);
      xhr.onload = xhr.onerror = xhr.onabort = xhr.onloadend = null;
      if (xhr.upload) { xhr.upload.onprogress = null; xhr.upload.onload = null; }
    };
    xhr.upload.onprogress = event => {
      if (event.loaded > lastLoaded) {
        lastLoaded = event.loaded;
        armStall();
      }
      if (!event.lengthComputable || event.total <= 0) return;
      const now = performance.now();
      const fraction = Math.min(0.999, event.loaded / event.total);
      if (lastEmitAt === 0 || now - lastEmitAt >= PROGRESS_EMIT_INTERVAL_MS) {
        lastEmitAt = now;
        const scaledLoaded = totalBytes > 0 ? Math.min(totalBytes, Math.round(fraction * totalBytes)) : event.loaded;
        const bps = meter.sample(scaledLoaded, now);
        onProgress(fraction, { loadedBytes: scaledLoaded, totalBytes: totalBytes || event.total, bytesPerSecond: bps, stage: "sending" });
      }
    };
    // 正文全部送出后进入服务端 FFmpeg 探测与抽帧，解除传输停滞计时器，避免误杀慢速解码。
    xhr.upload.onload = () => {
      clearStall();
      onProgress(1, { loadedBytes: totalBytes, totalBytes, bytesPerSecond: null, stage: "verifying" });
    };
    xhr.onerror = () => reject(new Error("上传连接中断，可重试这份素材。"));
    xhr.onabort = () => {
      if (stalled && !signal.aborted) reject(new Error("上传连接长时间无进展，请检查网络或代理设置后重试。"));
      else reject(abortError());
    };
    xhr.onload = () => {
      notifyAuthenticationLoss(url, xhr.status, requestGeneration);
      if (xhr.status === 201 && xhr.response && typeof xhr.response === "object") {
        const elapsedMs = performance.now() - startedAt;
        if (totalBytes > 0 && elapsedMs >= 10) {
          recordUploadTelemetryBps((totalBytes * 1000) / elapsedMs);
        }
        resolve(xhr.response as UploadReceipt);
      } else if (xhr.status === 201) {
        reject(new AgentApiError({
          code: "TEMPORARILY_UNAVAILABLE",
          message: "上传响应格式异常，请重试这份素材。",
          requestId: "",
          retryAction: "wait",
          currentRevisionId: null,
          status: 502,
        }));
      } else if (xhr.response?.message) {
        reject(new AgentApiError({ ...xhr.response, status: xhr.status }));
      } else {
        reject(new AgentApiError({
          code: xhr.status === 401 ? "UNAUTHENTICATED" : xhr.status === 403 ? "FORBIDDEN" : xhr.status === 409 ? "IDEMPOTENCY_CONFLICT" : xhr.status >= 400 && xhr.status < 500 ? "INVALID_INPUT" : "TEMPORARILY_UNAVAILABLE",
          message: `素材上传失败（HTTP ${xhr.status}）。`,
          requestId: "",
          retryAction: xhr.status === 401 ? "reauthenticate" : xhr.status >= 500 || xhr.status === 429 || xhr.status === 408 ? "wait" : "none",
          currentRevisionId: null,
          status: xhr.status,
        }));
      }
    };
    xhr.open("POST", url);
    xhr.responseType = "json";
    xhr.setRequestHeader("x-video-factory-request", "studio");
    armStall();
    xhr.send(form);
  });
}

function uploadChunkBlob(
  url: string,
  expectedUploadId: string,
  expectedChunkIndex: number,
  chunk: Blob,
  signal: AbortSignal,
  timeouts: { sendStallTimeoutMs: number; receiptTimeoutMs: number },
  callbacks: {
    onLoaded: (loaded: number, deltaBytes: number) => void;
    onStage: (stage: "sending" | "awaiting_receipt") => void;
    onReceiptTiming?: (receiptWaitMs: number) => void;
  },
): Promise<void> {
  const requestGeneration = getAuthGeneration();
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(abortError()); return; }
    const xhr = new XMLHttpRequest();
    let abortPhase: "send_stalled" | "receipt_timeout" | null = null;
    let uploadCompleted = false;
    let uploadCompletedAt = 0;
    let lastLoaded = 0;
    let phaseTimer: number | undefined;
    const clearPhaseTimer = () => {
      if (phaseTimer !== undefined) { window.clearTimeout(phaseTimer); phaseTimer = undefined; }
    };
    const armSendStall = () => {
      clearPhaseTimer();
      phaseTimer = window.setTimeout(() => {
        abortPhase = "send_stalled";
        xhr.abort();
      }, timeouts.sendStallTimeoutMs);
    };
    const armReceiptWait = () => {
      clearPhaseTimer();
      phaseTimer = window.setTimeout(() => {
        abortPhase = "receipt_timeout";
        xhr.abort();
      }, timeouts.receiptTimeoutMs);
    };
    const abort = () => { clearPhaseTimer(); xhr.abort(); };
    signal.addEventListener("abort", abort, { once: true });
    xhr.onloadend = () => {
      clearPhaseTimer();
      signal.removeEventListener("abort", abort);
      xhr.onload = xhr.onerror = xhr.onabort = xhr.ontimeout = xhr.onloadend = null;
      if (xhr.upload) { xhr.upload.onprogress = null; xhr.upload.onload = null; }
    };
    xhr.upload.onprogress = event => {
      if (event.loaded > lastLoaded) {
        const clampedLoaded = Math.min(chunk.size, event.loaded);
        const delta = Math.max(0, clampedLoaded - lastLoaded);
        lastLoaded = clampedLoaded;
        if (!uploadCompleted) armSendStall();
        callbacks.onLoaded(clampedLoaded, delta);
      }
    };
    // 分片正文发送完毕后，切入独立的「等待接收确认」有界阶段，不再复用发送停滞计时器。
    xhr.upload.onload = () => {
      uploadCompleted = true;
      uploadCompletedAt = performance.now();
      const delta = Math.max(0, chunk.size - lastLoaded);
      lastLoaded = chunk.size;
      if (delta > 0) callbacks.onLoaded(chunk.size, delta);
      callbacks.onStage("awaiting_receipt");
      armReceiptWait();
    };
    xhr.onerror = () => {
      // 只要 xhr.send() 已发出，未收到 upload.onprogress 也不代表服务端未落盘（例如代理/中断场景），一律按结果未知先合并核对。
      reject(new ChunkUploadError("network_error", "分片连接中断，正在核对服务端已存分片。", true));
    };
    xhr.ontimeout = () => {
      reject(new ChunkUploadError("receipt_timeout", "分片等待服务端确认超时，正在核对已存分片。", true));
    };
    xhr.onabort = () => {
      if (abortPhase === "receipt_timeout" && !signal.aborted) {
        reject(new ChunkUploadError("receipt_timeout", "分片已发送但等待服务端确认超时，正在核对已存分片。", true));
      } else if (abortPhase === "send_stalled" && !signal.aborted) {
        reject(new ChunkUploadError("send_stalled", "分片发送长时间无进展，正在核对并重试。", true));
      } else {
        reject(abortError());
      }
    };
    xhr.onload = () => {
      notifyAuthenticationLoss(url, xhr.status, requestGeneration);
      if (xhr.status === 200 || xhr.status === 201) {
        const body = xhr.response;
        const validReceipt =
          body !== null &&
          typeof body === "object" &&
          (body as Record<string, unknown>).uploadId === expectedUploadId &&
          (body as Record<string, unknown>).sizeBytes === chunk.size &&
          ((body as Record<string, unknown>).chunkIndex === undefined ||
            (body as Record<string, unknown>).chunkIndex === expectedChunkIndex);
        if (!validReceipt) {
          reject(new ChunkUploadError("bad_response", "分片响应内容异常，正在核对服务端状态。", true));
          return;
        }
        if (uploadCompletedAt > 0) {
          callbacks.onReceiptTiming?.(Math.max(0, performance.now() - uploadCompletedAt));
        }
        resolve();
        return;
      }
      const retryAfterMs = xhr.status === 429
        ? parseRetryAfterMs(typeof xhr.getResponseHeader === "function" ? xhr.getResponseHeader("retry-after") : null)
        : undefined;
      const err = xhr.response?.message
        ? new AgentApiError({ ...xhr.response, status: xhr.status })
        : new AgentApiError({
            code: xhr.status === 401 ? "UNAUTHENTICATED" : xhr.status === 403 ? "FORBIDDEN" : xhr.status === 409 ? "IDEMPOTENCY_CONFLICT" : xhr.status === 429 ? "QUEUE_FULL" : xhr.status >= 400 && xhr.status < 500 ? "INVALID_INPUT" : "TEMPORARILY_UNAVAILABLE",
            message: `分片上传失败（HTTP ${xhr.status}）。`,
            requestId: "",
            retryAction: xhr.status === 401 ? "reauthenticate" : xhr.status === 408 || xhr.status === 429 || xhr.status >= 500 ? "wait" : "none",
            currentRevisionId: null,
            status: xhr.status,
          });
      if (retryAfterMs !== undefined) retryAfterByError.set(err, retryAfterMs);
      reject(err);
    };
    xhr.open("PUT", url);
    xhr.responseType = "json";
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.setRequestHeader("x-video-factory-request", "studio");
    callbacks.onStage("sending");
    armSendStall();
    try {
      xhr.send(chunk);
    } catch {
      clearPhaseTimer();
      signal.removeEventListener("abort", abort);
      reject(new ChunkUploadError("network_error", "分片发送异常，正在核对服务端已存分片。", true));
    }
  });
}

async function uploadChunkedFile(
  conversationId: string,
  input: Omit<UploadForm, "file"> & { file: File },
  signal: AbortSignal,
  onProgress: (fraction: number, metrics?: UploadProgressMetrics) => void,
): Promise<UploadReceipt> {
  if (signal.aborted) throw abortError();
  const digest = await hashFile(input.file, signal);
  if (signal.aborted) throw abortError();
  const totalBytes = input.file.size;
  const now = performance.now();
  const plan = chooseUploadChunkPlan(totalBytes, {
    recentBps: freshRecentBps(uploadNetworkProfile, now),
    congested: now < uploadNetworkProfile.congestedUntilMs,
    backgrounded: isUploadBackgrounded(),
  });
  const base = `/api/agent/v1/conversations/${encodeURIComponent(conversationId)}/upload-sessions`;
  const initPayload = (chunkSize: number) => ({
    commandId: input.commandId,
    expectedRevision: input.expectedRevision,
    rights: input.rights,
    fileName: input.file.name,
    mimeType: input.file.type || "application/octet-stream",
    sizeBytes: totalBytes,
    chunkSize,
    digest,
  });
  const session = validateSessionState(
    await requestJson<UploadSessionState>("POST", base, initPayload(plan.chunkSize), undefined, signal),
    totalBytes,
  );
  if (session.completedReceipt) {
    if (signal.aborted) throw abortError();
    // 已由服务端回执确认入库：不传 uploadId，避免给 job 绑定已清理的分片会话。
    onProgress(1, {
      loadedBytes: totalBytes,
      totalBytes,
      bytesPerSecond: null,
      resumedBytes: totalBytes,
    });
    return session.completedReceipt;
  }
  const sessionUrl = `${base}/${encodeURIComponent(session.uploadId)}`;
  // 仅明确的用户取消才向服务端发送 DELETE 清盘；组件卸载/传输暂停/resume 替换控制器仅中止本地传输，保留服务端可续传断点。
  const shouldDeleteOnAbort = () => !isUploadPauseAbort(signal);
  if (signal.aborted) {
    if (shouldDeleteOnAbort()) cancelUploadSession(conversationId, session.uploadId);
    throw abortError();
  }
  const cleanupOnAbort = () => {
    if (shouldDeleteOnAbort()) cancelUploadSession(conversationId, session.uploadId);
  };
  signal.addEventListener("abort", cleanupOnAbort, { once: true });

  // 已创建会话严格沿用服务端返回的分片几何，绝不在中途改变分片大小。
  let activeChunkSize = session.chunkSize;
  let activeTotalChunks = session.totalChunks;
  const chunkSizeOf = (index: number) =>
    index === activeTotalChunks - 1 ? totalBytes - index * activeChunkSize : activeChunkSize;

  const confirmedChunks = new Set<number>();
  let resumedBytes = 0;
  for (const index of session.uploadedChunks) {
    if (Number.isInteger(index) && index >= 0 && index < activeTotalChunks && !confirmedChunks.has(index)) {
      confirmedChunks.add(index);
      resumedBytes += chunkSizeOf(index);
    }
  }

  const inFlight = new Map<number, { loaded: number; stage: "sending" | "awaiting_receipt" }>();
  const pendingQueue: number[] = [];
  for (let index = 0; index < activeTotalChunks; index++) {
    if (!confirmedChunks.has(index)) pendingQueue.push(index);
  }
  const attemptsByChunk = new Array<number>(activeTotalChunks).fill(0);

  // 仅统计已获服务端 HTTP 200 回执的真实端到端吞吐，绝不用本地 XHR/代理缓冲速率覆盖上行测速。
  let activeTransferStartAt: number | null = null;
  let accumulatedTransferMs = 0;
  let sessionConfirmedFreshBytes = 0;
  let lastEmitAt = 0;
  let reconcilePromise: Promise<void> | null = null;
  let reconciling = false;
  let retryingInfo: { chunk: number; attempt: number } | null = null;

  const currentConfirmedBps = (t: number): number | null => {
    if (sessionConfirmedFreshBytes <= 0) return null;
    const activeMs = accumulatedTransferMs + (activeTransferStartAt !== null ? Math.max(0, t - activeTransferStartAt) : 0);
    if (activeMs < 10) return null;
    return (sessionConfirmedFreshBytes * 1000) / activeMs;
  };
  const computeConfirmedBytes = (): number => {
    let sum = 0;
    for (const index of confirmedChunks) sum += chunkSizeOf(index);
    return Math.min(totalBytes, sum);
  };
  const computeInFlightBytes = (): number => {
    let sum = 0;
    for (const [index, entry] of inFlight.entries()) {
      if (!confirmedChunks.has(index)) sum += entry.loaded;
    }
    return Math.min(Math.max(0, totalBytes - computeConfirmedBytes()), sum);
  };
  const currentStage = (): UploadProgressStage => {
    if (reconciling) return "reconciling";
    if (retryingInfo !== null) return "retrying";
    if (inFlight.size > 0 && [...inFlight.values()].every(entry => entry.stage === "awaiting_receipt")) {
      return "awaiting_receipt";
    }
    return "sending";
  };

  const emitProgress = (force = false) => {
    if (signal.aborted) return;
    const t = performance.now();
    if (!force && lastEmitAt > 0 && t - lastEmitAt < PROGRESS_EMIT_INTERVAL_MS) return;
    lastEmitAt = t;
    const confirmedBytes = computeConfirmedBytes();
    const inFlightBytes = computeInFlightBytes();
    const bps = currentConfirmedBps(t);
    const stage = currentStage();
    const fraction = totalBytes > 0 ? Math.min(0.999, confirmedBytes / totalBytes) : 0;
    onProgress(fraction, {
      loadedBytes: confirmedBytes,
      totalBytes,
      bytesPerSecond: bps,
      uploadId: session.uploadId,
      stage,
      confirmedBytes,
      inFlightBytes,
      confirmedChunks: confirmedChunks.size,
      totalChunks: activeTotalChunks,
      ...(retryingInfo ? { retryingChunk: retryingInfo.chunk, retryAttempt: retryingInfo.attempt } : {}),
      ...(resumedBytes > 0 ? { resumedBytes } : {}),
    });
  };
  emitProgress(true);

  // 某个分片遭遇不可重试错误（如 401/403/400/404/409）或命中已完成回执时，立即终止同批其余在途任务与退避。
  const batchController = new AbortController();
  const propagateAbort = () => {
    batchController.abort();
    wake();
  };
  signal.addEventListener("abort", propagateAbort, { once: true });

  let targetConcurrency = plan.initialConcurrency;
  let consecutiveCleanChunks = 0;
  let fatalError: unknown = null;
  let shortcutReceipt: UploadReceipt | null = null;
  let dirty = false;
  let wakeResolve: (() => void) | null = null;
  const wake = () => {
    dirty = true;
    const fn = wakeResolve;
    wakeResolve = null;
    fn?.();
  };
  const waitForEvent = () => {
    if (dirty) { dirty = false; return Promise.resolve(); }
    return new Promise<void>(resolve => { wakeResolve = () => { dirty = false; resolve(); }; });
  };

  const settleListeners = new Set<() => void>();
  const notifyInFlightChanged = () => {
    if (inFlight.size === 0) {
      for (const fn of [...settleListeners]) fn();
    }
  };
  const waitForInFlightSettle = (ms: number, waitSignal: AbortSignal): Promise<void> => {
    if (inFlight.size === 0 || waitSignal.aborted) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const done = () => {
        window.clearTimeout(timer);
        settleListeners.delete(done);
        waitSignal.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        window.clearTimeout(timer);
        settleListeners.delete(done);
        reject(abortError());
      };
      const timer = window.setTimeout(done, ms);
      settleListeners.add(done);
      waitSignal.addEventListener("abort", onAbort, { once: true });
    });
  };

  // 监听标签隐藏或工作台切至设置/其他页面，主动降低并发为 1，切回后按干净分片逐步恢复。
  let visibilityCleanup: (() => void) | undefined;
  let workspaceObserver: MutationObserver | undefined;
  if (typeof document !== "undefined") {
    const onPressureChange = () => wake();
    if (typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", onPressureChange);
      visibilityCleanup = () => document.removeEventListener("visibilitychange", onPressureChange);
    }
    if (typeof MutationObserver !== "undefined" && typeof document.querySelector === "function") {
      const chatWorkspace = document.querySelector(".agent-chat-workspace");
      if (chatWorkspace) {
        workspaceObserver = new MutationObserver(onPressureChange);
        workspaceObserver.observe(chatWorkspace, { attributes: true, attributeFilter: ["hidden"] });
      }
    }
  }

  const awaitingReconcile = new Map<number, unknown>();
  const activePromises = new Set<Promise<void>>();
  let pendingTimers = 0;
  let reconcileRetryCount = 0;

  const scheduleDelayedRetry = (index: number, delayMs: number) => {
    pendingTimers += 1;
    let p!: Promise<void>;
    p = waitRetryDelay(delayMs, batchController.signal)
      .then(() => {
        if (signal.aborted || batchController.signal.aborted || fatalError || shortcutReceipt) return;
        if (!confirmedChunks.has(index) && !inFlight.has(index) && !pendingQueue.includes(index)) {
          pendingQueue.unshift(index);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        pendingTimers -= 1;
        activePromises.delete(p);
        wake();
      });
    activePromises.add(p);
  };

  const startCoalescedReconcile = () => {
    if (reconcilePromise || signal.aborted || fatalError || shortcutReceipt) return;
    reconciling = true;
    reconcilePromise = (async () => {
      // 1. 停止派发新分片，并给已在途分片一个有界收敛窗口。
      emitProgress(true);
      if (inFlight.size > 0) {
        await waitForInFlightSettle(RECONCILE_SETTLE_MS, batchController.signal);
      }
      if (signal.aborted) throw abortError();
      if (fatalError || shortcutReceipt) return;

      // 捕获本轮核对前已进入待核对队列的分片；核对期间新失败的分片留给下一轮。
      const snapshotAwaiting = new Map(awaitingReconcile);
      awaitingReconcile.clear();

      // 2. 复用原始 commandId/摘要/文件描述/权限/expectedRevision 发起单次服务端状态核对。
      let reconciled: UploadSessionState;
      try {
        reconciled = validateSessionState(
          await requestJson<UploadSessionState>("POST", base, initPayload(activeChunkSize), undefined, batchController.signal),
          totalBytes,
        );
      } catch (err) {
        if (signal.aborted) throw abortError();
        if (shortcutReceipt) return;
        if (!isRetryableUploadError(err) || reconcileRetryCount + 1 >= CHUNK_MAX_ATTEMPTS) {
          fatalError ??= err;
          batchController.abort();
          return;
        }
        reconcileRetryCount += 1;
        // 核对本身遇到短暂断连：退避（联网立即唤醒）后重新放回待核对集合。
        for (const [idx, priorErr] of snapshotAwaiting.entries()) {
          if (!awaitingReconcile.has(idx)) awaitingReconcile.set(idx, priorErr);
        }
        await waitRetryDelay(reconcileRetryCount === 1 ? 1000 : 2500, batchController.signal);
        return;
      }

      // 用户在核对在途期间取消：严禁复活任务。
      if (signal.aborted) throw abortError();
      reconcileRetryCount = 0;

      if (reconciled.completedReceipt) {
        shortcutReceipt = reconciled.completedReceipt;
        batchController.abort();
        return;
      }

      if (reconciled.chunkSize !== activeChunkSize || reconciled.totalChunks !== activeTotalChunks) {
        activeChunkSize = reconciled.chunkSize;
        activeTotalChunks = reconciled.totalChunks;
        confirmedChunks.clear();
        pendingQueue.length = 0;
        attemptsByChunk.length = activeTotalChunks;
        attemptsByChunk.fill(0);
      }

      for (const idx of reconciled.uploadedChunks) {
        if (Number.isInteger(idx) && idx >= 0 && idx < activeTotalChunks) {
          confirmedChunks.add(idx);
        }
      }
      for (let i = pendingQueue.length - 1; i >= 0; i--) {
        if (confirmedChunks.has(pendingQueue[i]!)) pendingQueue.splice(i, 1);
      }

      // 3. 只补传服务端明确缺失的分片；服务端已存在的分片直接跳过（0 重复字节）。
      const missingFromBatch: number[] = [];
      for (const [idx, err] of snapshotAwaiting.entries()) {
        if (confirmedChunks.has(idx) || inFlight.has(idx)) continue;
        if ((attemptsByChunk[idx] ?? 0) >= CHUNK_MAX_ATTEMPTS) {
          fatalError ??= err;
          batchController.abort();
          return;
        }
        missingFromBatch.push(idx);
      }
      for (let idx = 0; idx < activeTotalChunks; idx++) {
        if (
          !confirmedChunks.has(idx) &&
          !inFlight.has(idx) &&
          !awaitingReconcile.has(idx) &&
          !missingFromBatch.includes(idx) &&
          !pendingQueue.includes(idx)
        ) {
          pendingQueue.push(idx);
        }
      }
      if (missingFromBatch.length > 0) {
        missingFromBatch.sort((a, b) => a - b);
        const firstMissing = missingFromBatch[0]!;
        reconciling = false;
        retryingInfo = { chunk: firstMissing + 1, attempt: (attemptsByChunk[firstMissing] ?? 0) + 1 };
        emitProgress(true);
        const maxAttempts = Math.max(...missingFromBatch.map(idx => attemptsByChunk[idx] ?? 1));
        await waitRetryDelay(maxAttempts <= 1 ? 1000 : 2500, batchController.signal);
        if (signal.aborted || fatalError || shortcutReceipt) return;
        for (const idx of missingFromBatch.reverse()) {
          if (!confirmedChunks.has(idx) && !inFlight.has(idx) && !pendingQueue.includes(idx)) {
            pendingQueue.unshift(idx);
          }
        }
      } else {
        retryingInfo = null;
      }
    })().catch(error => {
      if (signal.aborted) {
        fatalError ??= abortError();
      } else if (!shortcutReceipt) {
        fatalError ??= error;
        batchController.abort();
      }
    }).finally(() => {
      reconciling = false;
      reconcilePromise = null;
      emitProgress(true);
      wake();
    });
  };

  const launchChunk = (index: number, plannedConcurrency: number) => {
    attemptsByChunk[index] = (attemptsByChunk[index] ?? 0) + 1;
    const start = index * activeChunkSize;
    const end = Math.min(totalBytes, start + activeChunkSize);
    const blob = input.file.slice(start, end);
    const url = `${sessionUrl}/chunks/${index}`;
    const tNow = performance.now();
    if (inFlight.size === 0 && activeTransferStartAt === null) {
      activeTransferStartAt = tNow;
    }
    const timeouts = computeUploadTimeouts(blob.size, {
      recentBps: freshRecentBps(uploadNetworkProfile, tNow),
      activeConcurrency: Math.max(1, plannedConcurrency),
      receiptWaitSamplesMs: uploadNetworkProfile.receiptWaitSamplesMs,
    });
    inFlight.set(index, { loaded: 0, stage: "sending" });
    let p!: Promise<void>;
    p = (async () => {
      try {
        await uploadChunkBlob(url, session.uploadId, index, blob, batchController.signal, timeouts, {
          onLoaded: loaded => {
            const entry = inFlight.get(index);
            if (entry) entry.loaded = loaded;
            emitProgress(false);
          },
          onStage: stage => {
            const entry = inFlight.get(index);
            if (entry) entry.stage = stage;
            emitProgress(stage === "awaiting_receipt");
          },
          onReceiptTiming: receiptWaitMs => {
            recordReceiptLatency(receiptWaitMs);
          },
        });
        const tDone = performance.now();
        inFlight.delete(index);
        if (inFlight.size === 0 && activeTransferStartAt !== null) {
          accumulatedTransferMs += Math.max(0, tDone - activeTransferStartAt);
          activeTransferStartAt = null;
        }
        confirmedChunks.add(index);
        sessionConfirmedFreshBytes += blob.size;
        const confirmedBps = currentConfirmedBps(tDone);
        if (confirmedBps !== null) {
          recordUploadTelemetryBps(confirmedBps, tDone);
        } else {
          const chunkElapsedMs = tDone - tNow;
          if (chunkElapsedMs >= 10) {
            recordUploadTelemetryBps((blob.size * 1000) / chunkElapsedMs, tDone);
          }
        }
        if (retryingInfo?.chunk === index + 1) retryingInfo = null;
        const measuredBps = freshRecentBps(uploadNetworkProfile, tDone);
        const maxConcurrencyForLink =
          measuredBps === null ? 1
          : measuredBps < SLOW_UPLINK_BPS ? 1
          : measuredBps < MODERATE_UPLINK_BPS ? 2
          : CHUNK_CONCURRENCY;
        if (!isUploadBackgrounded()) {
          consecutiveCleanChunks += 1;
          if (targetConcurrency > maxConcurrencyForLink) {
            targetConcurrency = maxConcurrencyForLink;
            consecutiveCleanChunks = 0;
          } else if (targetConcurrency < maxConcurrencyForLink) {
            const neededClean = measuredBps !== null && measuredBps >= FAST_RAMP_UPLINK_BPS ? 1 : 2;
            if (consecutiveCleanChunks >= neededClean) {
              uploadNetworkProfile.congestedUntilMs = 0;
              targetConcurrency += 1;
              consecutiveCleanChunks = 0;
            }
          } else if (consecutiveCleanChunks >= 2) {
            uploadNetworkProfile.congestedUntilMs = 0;
          }
        }
        emitProgress(true);
      } catch (error) {
        inFlight.delete(index);
        if (inFlight.size === 0 && activeTransferStartAt !== null) {
          accumulatedTransferMs += Math.max(0, performance.now() - activeTransferStartAt);
          activeTransferStartAt = null;
        }
        if (signal.aborted) {
          fatalError ??= abortError();
          batchController.abort();
          return;
        }
        if (shortcutReceipt) return;
        // 兄弟 worker 触发 batchController.abort() 后，不得用本地 AbortError 覆盖首个真实致命错误。
        if (batchController.signal.aborted && fatalError) return;
        if (!isRetryableUploadError(error)) {
          fatalError ??= error;
          batchController.abort();
          return;
        }
        const isRateLimited = error instanceof AgentApiError && error.payload.status === 429;
        targetConcurrency = isRateLimited ? 1 : Math.max(1, targetConcurrency - 1);
        consecutiveCleanChunks = 0;
        uploadNetworkProfile.congestedUntilMs = performance.now() + 30_000;

        if (isUnknownOutcomeError(error)) {
          awaitingReconcile.set(index, error);
          emitProgress(true);
          return;
        }
        if ((attemptsByChunk[index] ?? 0) >= CHUNK_MAX_ATTEMPTS) {
          fatalError ??= error;
          batchController.abort();
          return;
        }
        const retryAfterMs = (error && typeof error === "object" ? retryAfterByError.get(error) : undefined);
        const delayMs = retryAfterMs ?? ((attemptsByChunk[index] ?? 1) === 1 ? 1000 : 2500);
        retryingInfo = { chunk: index + 1, attempt: (attemptsByChunk[index] ?? 1) + 1 };
        emitProgress(true);
        scheduleDelayedRetry(index, delayMs);
      } finally {
        notifyInFlightChanged();
      }
    })().finally(() => {
      activePromises.delete(p);
      wake();
    });
    activePromises.add(p);
  };

  try {
    while (!fatalError && !shortcutReceipt && !signal.aborted) {
      if (confirmedChunks.size >= activeTotalChunks) break;
      if (awaitingReconcile.size > 0 && !reconcilePromise) {
        startCoalescedReconcile();
      }
      if (!reconcilePromise) {
        const allowed = isUploadBackgrounded() ? 1 : targetConcurrency;
        const plannedConcurrency = Math.min(allowed, inFlight.size + pendingQueue.length);
        while (
          inFlight.size < allowed &&
          pendingQueue.length > 0 &&
          !reconcilePromise &&
          !fatalError &&
          !shortcutReceipt &&
          !signal.aborted
        ) {
          const nextIndex = pendingQueue.shift()!;
          if (confirmedChunks.has(nextIndex) || inFlight.has(nextIndex)) continue;
          launchChunk(nextIndex, plannedConcurrency);
        }
      }
      if (fatalError || shortcutReceipt || signal.aborted || confirmedChunks.size >= activeTotalChunks) break;
      if (inFlight.size === 0 && !reconcilePromise && pendingTimers === 0 && pendingQueue.length === 0 && awaitingReconcile.size === 0) {
        break;
      }
      await waitForEvent();
    }

    if (activePromises.size > 0) await Promise.allSettled([...activePromises]);
    if (reconcilePromise) await Promise.allSettled([reconcilePromise]);

    if (signal.aborted) throw abortError();
    if (shortcutReceipt) {
      onProgress(1, {
        loadedBytes: totalBytes,
        totalBytes,
        bytesPerSecond: null,
        resumedBytes: totalBytes,
        confirmedBytes: totalBytes,
        inFlightBytes: 0,
        confirmedChunks: activeTotalChunks,
        totalChunks: activeTotalChunks,
        stage: "stored",
      });
      return shortcutReceipt;
    }
    if (fatalError) throw fatalError;
    if (confirmedChunks.size < activeTotalChunks) {
      throw new Error("仍有分片未完成确认，请重试上传。");
    }

    signal.throwIfAborted();
    onProgress(1, {
      loadedBytes: totalBytes,
      totalBytes,
      bytesPerSecond: null,
      uploadId: session.uploadId,
      stage: "verifying",
      confirmedBytes: totalBytes,
      inFlightBytes: 0,
      confirmedChunks: activeTotalChunks,
      totalChunks: activeTotalChunks,
    });
    const complete = async () => {
      const receipt = await requestJson<UploadReceipt | null>("POST", `${sessionUrl}/complete`, {
        commandId: input.commandId, expectedRevision: input.expectedRevision, digest,
      }, undefined, signal);
      if (receipt === null || typeof receipt !== "object") throw new Error("未收到上传回执，请重试。");
      return receipt;
    };
    try {
      return await complete();
    } catch (error) {
      // 连接中断或成功响应被截断时，事务可能已提交。只补发一次相同的 JSON，不重传分片。
      const unreadableSuccess = error instanceof AgentApiError && error.payload.status >= 200 && error.payload.status < 300;
      if (signal.aborted || (!unreadableSuccess && !isRetryableUploadError(error))) throw error;
      return await complete();
    }
  } finally {
    visibilityCleanup?.();
    workspaceObserver?.disconnect();
    signal.removeEventListener("abort", propagateAbort);
    signal.removeEventListener("abort", cleanupOnAbort);
  }
}

function uploadFile(
  conversationId: string,
  input: Omit<UploadForm, "file"> & { file: File },
  signal: AbortSignal,
  onProgress: (fraction: number, metrics?: UploadProgressMetrics) => void,
): Promise<UploadReceipt> {
  if (input.file.size > CHUNK_UPLOAD_THRESHOLD_BYTES) {
    return uploadChunkedFile(conversationId, input, signal, onProgress);
  }
  return uploadSingleFile(conversationId, input, signal, onProgress);
}

// 多处预览共用同一条在途读取；成功内容仍由工作台按准确修订保存，失败后可重新请求。
const revisionReads = new Map<string, Promise<ArtifactRevision>>();
function readRevision(artifactId: string, revisionId: string): Promise<ArtifactRevision> {
  const key = `${getAuthGeneration()}:${artifactId}:${revisionId}`;
  const existing = revisionReads.get(key);
  if (existing) return existing;
  const pending = requestJson<ArtifactRevision>("GET", `/api/agent/v1/artifacts/${encodeURIComponent(artifactId)}/revisions/${encodeURIComponent(revisionId)}`)
    .finally(() => { revisionReads.delete(key); });
  revisionReads.set(key, pending);
  return pending;
}

// 启动与切换路径的在途读去重：避免 StrictMode 双副作用或快速重挂发出重复 GET，结清后立即释放。
const bootstrapReads = new Map<string, Promise<Bootstrap>>();
function readBootstrap(): Promise<Bootstrap> {
  const initial = takeInitialBootstrap();
  if (initial) return Promise.resolve(initial);
  const key = `${getAuthGeneration()}:current`;
  const existing = bootstrapReads.get(key);
  if (existing) return existing;
  const pending = requestJson<Bootstrap>("GET", "/api/agent/v1/bootstrap")
    .finally(() => { bootstrapReads.delete(key); });
  bootstrapReads.set(key, pending);
  return pending;
}

const conversationFirstPageReads = new Map<string, Promise<ConversationPage>>();
function listConversations(cursor?: string): Promise<ConversationPage> {
  if (cursor) {
    return requestJson<ConversationPage>("GET", `/api/agent/v1/conversations?cursor=${encodeURIComponent(cursor)}`);
  }
  const key = `${getAuthGeneration()}:first`;
  const existing = conversationFirstPageReads.get(key);
  if (existing) return existing;
  const pending = requestJson<ConversationPage>("GET", "/api/agent/v1/conversations")
    .finally(() => { conversationFirstPageReads.delete(key); });
  conversationFirstPageReads.set(key, pending);
  return pending;
}

const snapshotReads = new Map<string, Promise<Snapshot>>();
function readSnapshot(conversationId: string): Promise<Snapshot> {
  const key = `${getAuthGeneration()}:${conversationId}`;
  const existing = snapshotReads.get(key);
  if (existing) return existing;
  const pending = requestJson<Snapshot>("GET", `/api/agent/v1/conversations/${encodeURIComponent(conversationId)}/snapshot`)
    .finally(() => { snapshotReads.delete(key); });
  snapshotReads.set(key, pending);
  return pending;
}

function readUserProfile(options?: CoalescedReadOptions): Promise<UserProfile> {
  return coalesceSettingsRead("profile", () => requestJson<UserProfile>("GET", "/api/agent/v1/profile"), options);
}

function readStorageUsage(options?: CoalescedReadOptions): Promise<StorageUsage> {
  return coalesceSettingsRead("storage", () => requestJson<StorageUsage>("GET", "/api/agent/v1/storage"), options);
}

function readBudgetSummary(conversationId: string | null, options?: CoalescedReadOptions): Promise<BudgetSummary> {
  const key = `budget:${conversationId ?? "__global__"}` as const;
  return coalesceSettingsRead(
    key,
    () => requestJson<BudgetSummary>(
      "GET",
      "/api/agent/v1/profile/budget" + (conversationId === null ? "" : "?conversationId=" + encodeURIComponent(conversationId)),
      undefined,
      "no-store",
    ),
    options,
  );
}

export const agentApi = {
  newCommandId,
  uploadFile,
  hashFile,
  readUploadReceipt,
  queryUploadSession,
  cancelUploadSession,
  createSubtitleTrack: (workId: string, input: CreateSubtitleTrack) =>
    requestJson<SubtitleReceipt>("POST", `/api/agent/v1/works/${encodeURIComponent(workId)}/subtitle-tracks`, input),
  saveSubtitleRevision: (artifactId: string, input: SaveSubtitleRevision) =>
    requestJson<SubtitleReceipt>("POST", `/api/agent/v1/artifacts/${encodeURIComponent(artifactId)}/subtitle-revisions`, input),
  remixTimeline: (runId: string, revisionId: string) =>
    requestJson<RemixTimeline>("GET", `/api/agent/v1/runs/${encodeURIComponent(runId)}/remix-timeline?revisionId=${encodeURIComponent(revisionId)}`, undefined, "no-store"),
  remixRun: (runId: string, input: RemixCommand) =>
    requestJson<LocalCreationReceipt>("POST", `/api/agent/v1/runs/${encodeURIComponent(runId)}/remix-proposals`, input),
  studioAccounts: (options?: CoalescedReadOptions) =>
    coalesceSettingsRead("team-accounts", () => requestJson<StudioAccounts>("GET", "/api/agent/v1/settings/accounts", undefined, "no-store"), options),
  createStudioAccount: (input: CreateStudioAccount) => {
    invalidateSettingsResources("team-accounts");
    return requestJson<StudioAccounts>("POST", "/api/agent/v1/settings/accounts", input)
      .finally(() => invalidateSettingsResources("team-accounts"));
  },
  updateStudioAccount: (username: string, input: UpdateStudioAccount) => {
    invalidateSettingsResources("team-accounts");
    return requestJson<StudioAccounts>("PATCH", "/api/agent/v1/settings/accounts/" + encodeURIComponent(username), input)
      .finally(() => invalidateSettingsResources("team-accounts"));
  },
  budgetPolicies: (options?: CoalescedReadOptions) =>
    coalesceSettingsRead("team-budgets", () => requestJson<BudgetPolicies>("GET", "/api/agent/v1/settings/budgets", undefined, "no-store"), options),
  saveBudgetPolicy: (input: SaveBudgetPolicy) => {
    invalidateSettingsResources("team-budgets");
    invalidateSettingsPrefix("budget:");
    return requestJson<BudgetPolicy>("POST", "/api/agent/v1/settings/budgets", input)
      .finally(() => { invalidateSettingsResources("team-budgets"); invalidateSettingsPrefix("budget:"); });
  },
  readBudgetSummary,
  readProviderConnections: (options?: CoalescedReadOptions) =>
    coalesceSettingsRead(
      "model-connections",
      () => requestJson<ProviderConnectionSettings>("GET", "/api/agent/v1/settings/model-connections"),
      { ...options, containsSecret: hasProviderConnectionSecret },
    ),
  readTextModelCapability: (identity: TextModelIdentity) =>
    requestJson<TextModelCapability>("GET", `/api/agent/v1/settings/model-connections/text-capability?${new URLSearchParams({ protocol: identity.protocol, baseUrl: identity.baseUrl, modelId: identity.modelId })}`, undefined, "no-store"),
  saveProviderConnection: (input: SaveProviderConnection) => {
    invalidateSettingsResources("model-connections");
    return requestJson<SaveProviderConnectionReceipt>("POST", "/api/agent/v1/settings/model-connections", input)
      .finally(() => invalidateSettingsResources("model-connections"));
  },
  removeProviderConnection: (input: RemoveProviderConnection) => {
    invalidateSettingsResources("model-connections");
    return requestJson<RemoveProviderConnectionReceipt>("POST", "/api/agent/v1/settings/model-connections/remove", input)
      .finally(() => invalidateSettingsResources("model-connections"));
  },
  probeProviderConnection: (id: string) => requestJson<ProviderConnectionProbe>("GET", `/api/agent/v1/settings/model-connections/${encodeURIComponent(id)}/probe`),
  listAvailableProviderModels: (id: string) => requestJson<AvailableProviderModels>("GET", `/api/agent/v1/settings/model-connections/${encodeURIComponent(id)}/models`),

  bootstrap: readBootstrap,

  readSkillPackages: (options?: CoalescedReadOptions) =>
    coalesceSettingsRead("skills", () => requestJson<SkillPackagesView>("GET", "/api/agent/v1/settings/skills", undefined, "no-store"), options),
  installSkillPackage: (input: InstallSkillPackage) => {
    invalidateSettingsResources("skills");
    return requestJson<SkillPackagesView>("POST", "/api/agent/v1/settings/skills/install", input, "no-store")
      .finally(() => invalidateSettingsResources("skills"));
  },
  removeSkillPackage: (input: RemoveSkillPackage) => {
    invalidateSettingsResources("skills");
    return requestJson<SkillPackagesView>("POST", "/api/agent/v1/settings/skills/remove", input, "no-store")
      .finally(() => invalidateSettingsResources("skills"));
  },

  readFreeServiceSettingsDirectory: (options?: CoalescedReadOptions) =>
    coalesceSettingsRead(
      "services-directory",
      () => requestJson<FreeServiceSettingsDirectory>("GET", "/api/agent/v1/settings/services"),
      { ...options, containsSecret: hasFreeServiceSecret },
    ),

  readFreeServiceSettings: (serviceId: FreeServiceId, options?: CoalescedReadOptions) =>
    coalesceSettingsRead(
      `service:${serviceId}`,
      () => requestJson<FreeServiceSettings>("GET", `/api/agent/v1/settings/services/${serviceId}`),
      { ...options, containsSecret: hasFreeServiceSecret },
    ),

  saveFreeServiceSettings: (serviceId: FreeServiceId, input: SaveFreeServiceSettingsInput) => {
    const affected = serviceId === "edge-tts"
      ? (["services-directory", `service:${serviceId}`, "model-connections"] as const)
      : (["services-directory", `service:${serviceId}`] as const);
    invalidateSettingsResources(...affected);
    return requestJson<SaveFreeServiceSettingsReceipt>("PATCH", `/api/agent/v1/settings/services/${serviceId}`, input)
      .finally(() => invalidateSettingsResources(...affected));
  },

  storageUsage: readStorageUsage,
  cleanupStorage: (input: CleanupStorage) => {
    invalidateSettingsResources("storage");
    return requestJson<StorageCleanupReceipt>("POST", "/api/agent/v1/storage/cleanup", input)
      .finally(() => invalidateSettingsResources("storage"));
  },

  readUserProfile,

  saveUserProfile: (input: SaveUserProfile) => {
    invalidateSettingsResources("profile");
    return requestJson<SaveUserProfileReceipt>("PATCH", "/api/agent/v1/profile", input)
      .finally(() => invalidateSettingsResources("profile"));
  },

  listConversations,

  createConversation: (title: string, commandId = newCommandId()) =>
    requestJson<Conversation>("POST", "/api/agent/v1/conversations", { commandId, title }),

  renameConversation: (conversationId: string, title: string, expectedRevision: number) =>
    requestJson<Conversation>("PATCH", `/api/agent/v1/conversations/${encodeURIComponent(conversationId)}`, {
      commandId: newCommandId(), title, expectedRevision,
    }),

  archiveConversation: (conversationId: string) =>
    requestJson<{ id: string; archivedAt: string }>("POST", `/api/agent/v1/conversations/${encodeURIComponent(conversationId)}/archive`, {}),

  readConversation: (id: string, signal?: AbortSignal) =>
    requestJson<Conversation>("GET", `/api/agent/v1/conversations/${encodeURIComponent(id)}`, undefined, "no-store", signal),
  snapshot: readSnapshot,

  sendMessages: (conversationId: string, input: MessageInput) =>
    requestJson<RequestReceipt>("POST", `/api/agent/v1/conversations/${encodeURIComponent(conversationId)}/messages`, input,
      undefined, undefined, { [DRAFT_SEND_HEADER]: DRAFT_SEND_VERSION }),

  readMessageCommandReceipt: (conversationId: string, commandId: string, signal?: AbortSignal) =>
    requestJson<RequestReceipt>(
      "GET",
      `/api/agent/v1/conversations/${encodeURIComponent(conversationId)}/messages/commands/${encodeURIComponent(commandId)}`,
      undefined,
      "no-store",
      signal,
    ),

  stopRequest: (requestId: string) =>
    requestJson<RequestReceipt>("POST", `/api/agent/v1/requests/${encodeURIComponent(requestId)}/stop`, { commandId: newCommandId() }),

  addFeedback: (conversationId: string, input: FeedbackInput) =>
    requestJson<FeedbackReceipt>("POST", `/api/agent/v1/conversations/${encodeURIComponent(conversationId)}/feedback`, input),

  readRevision,

  readMessage: (id: string) => requestJson<Message>("GET", `/api/agent/v1/messages/${encodeURIComponent(id)}`),
  readArtifactHead: (id: string) => requestJson<ArtifactHead>("GET", `/api/agent/v1/artifacts/${encodeURIComponent(id)}`),
  readProposal: (id: string) => requestJson<Proposal>("GET", `/api/agent/v1/proposals/${encodeURIComponent(id)}`),
  listEdits: (conversation: string, signal: AbortSignal) => requestJson<EditJobs>("GET", `/api/agent/v1/conversations/${encodeURIComponent(conversation)}/edits`, undefined, "no-store", signal),
  readEdit: (conversation: string, id: string, revision: number) => requestJson<EditJob>("GET", `/api/agent/v1/conversations/${encodeURIComponent(conversation)}/edits/${encodeURIComponent(id)}?revision=${revision}`),
  changeEdit: (conversation: string, id: string, input: EditCommand) => requestJson<EditJob>("POST", `/api/agent/v1/conversations/${encodeURIComponent(conversation)}/edits/${encodeURIComponent(id)}`, input),
  readRun: (id: string) => requestJson<Run>("GET", `/api/agent/v1/runs/${encodeURIComponent(id)}`),
  readWork: (id: string) => requestJson<Work>("GET", `/api/agent/v1/works/${encodeURIComponent(id)}`),
  latestReviewFeedback: (workId: string, groupId: string, itemId: string) => requestJson<{ message: Message | null }>("GET", `/api/agent/v1/works/${encodeURIComponent(workId)}/groups/${encodeURIComponent(groupId)}/items/${encodeURIComponent(itemId)}/latest-feedback`),
  reviewApprovalHistory: (workId: string, groupId: string, itemId: string, cursor?: string) => requestJson<ReviewApprovalHistoryPage>("GET", `/api/agent/v1/works/${encodeURIComponent(workId)}/groups/${encodeURIComponent(groupId)}/items/${encodeURIComponent(itemId)}/approvals${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`),
  readMaterialBatch: (id: string) => requestJson<MaterialBatch>("GET", `/api/agent/v1/material-batches/${encodeURIComponent(id)}`),
  acceptProposal: (id: string, input: AcceptProposal) => requestJson<AdmissionReceipt>("POST", `/api/agent/v1/proposals/${encodeURIComponent(id)}/acceptances`, input),
  rebindProposal: (id: string, input: RebindProposal) => requestJson<Proposal>("POST", `/api/agent/v1/proposals/${encodeURIComponent(id)}/rebind`, input),
  cancelRun: (id: string, input: CancelRun) => requestJson<CancelReceipt>("POST", `/api/agent/v1/runs/${encodeURIComponent(id)}/cancellations`, input),
  loadMoreRuns: (id: string, cursor: string) => requestJson<RunPage>("GET", `/api/agent/v1/conversations/${encodeURIComponent(id)}/runs?cursor=${encodeURIComponent(cursor)}`),
  loadMoreWorks: (id: string, cursor: string) => requestJson<WorkPage>("GET", `/api/agent/v1/conversations/${encodeURIComponent(id)}/works?cursor=${encodeURIComponent(cursor)}`),
  loadMoreArtifacts: (id: string, cursor: string) => requestJson<ArtifactPage>("GET", `/api/agent/v1/conversations/${encodeURIComponent(id)}/artifacts?cursor=${encodeURIComponent(cursor)}`),
  loadMoreProposals: (id: string, cursor: string) => requestJson<ProposalPage>("GET", `/api/agent/v1/conversations/${encodeURIComponent(id)}/proposals?cursor=${encodeURIComponent(cursor)}`),
  loadMoreMessages: (conversationId: string, cursor: string) =>
    requestJson<MessagePage>("GET", `/api/agent/v1/conversations/${encodeURIComponent(conversationId)}/messages?cursor=${encodeURIComponent(cursor)}`),
  // 定位窗口首页：锚点及其之前最近一页；nextCursor 仍向前翻更早消息。
  anchorMessages: (conversationId: string, anchorMessageId: string) =>
    requestJson<MessagePage>("GET", `/api/agent/v1/conversations/${encodeURIComponent(conversationId)}/messages?anchorMessageId=${encodeURIComponent(anchorMessageId)}`),

  listLibraryVideos: (cursor?: string, options?: CoalescedReadOptions) =>
    cursor
      ? requestJson<LibraryVideoPage>("GET", `/api/agent/v1/library/videos?cursor=${encodeURIComponent(cursor)}`)
      : coalesceSettingsRead("library-first", () => requestJson<LibraryVideoPage>("GET", "/api/agent/v1/library/videos"), options),

  listLibraryAssets: (
    params: { q?: string; kind?: LibraryAssetMediaKind; source?: LibraryAssetSourceCategory; includeLocalDrafts?: boolean; cursor?: string; limit?: number } = {},
    signal?: AbortSignal,
  ) => {
    const query = new URLSearchParams();
    if (params.q?.trim()) query.set("q", params.q.trim());
    if (params.kind) query.set("kind", params.kind);
    if (params.source) query.set("source", params.source);
    if (params.includeLocalDrafts) query.set("includeLocalDrafts", "true");
    if (params.cursor) query.set("cursor", params.cursor);
    if (params.limit !== undefined) query.set("limit", String(params.limit));
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return requestJson<LibraryAssetPage>("GET", `/api/agent/v1/library/assets${suffix}`, undefined, "no-store", signal);
  },

  getSocialPublishView: (
    artifactId: string,
    revisionId: string,
    signal?: AbortSignal,
    modality?: SocialPublishModality,
  ): Promise<SocialPublishView> =>
    requestJson<SocialPublishView>(
      "GET",
      `/api/agent/v1/artifacts/${encodeURIComponent(artifactId)}/revisions/${encodeURIComponent(revisionId)}/social-publish${
        modality ? `?modality=${encodeURIComponent(modality)}` : ""
      }`,
      undefined,
      "no-store",
      signal,
    ),

  saveSocialPublishDraft: (artifactId: string, revisionId: string, input: SaveSocialPublishDraftInput): Promise<SocialPublishView> =>
    requestJson<SocialPublishView>(
      "POST",
      `/api/agent/v1/artifacts/${encodeURIComponent(artifactId)}/revisions/${encodeURIComponent(revisionId)}/social-publish/draft`,
      input,
    ),

  createSocialPublishDispatch: (artifactId: string, revisionId: string, input: CreateSocialPublishDispatchInput): Promise<SocialPublishDispatch> =>
    requestJson<SocialPublishDispatch>(
      "POST",
      `/api/agent/v1/artifacts/${encodeURIComponent(artifactId)}/revisions/${encodeURIComponent(revisionId)}/social-publish/dispatches`,
      input,
    ),

  recordSocialPublishReceipt: (dispatchId: string, input: UpdateSocialPublishReceiptInput): Promise<SocialPublishDispatch> =>
    requestJson<SocialPublishDispatch>(
      "POST",
      `/api/agent/v1/social-publish/dispatches/${encodeURIComponent(dispatchId)}/receipts`,
      input,
    ),

  getWechatMpConnection: (signal?: AbortSignal): Promise<WechatMpConnectionView> =>
    requestJson<WechatMpConnectionView>(
      "GET",
      "/api/agent/v1/social-publish/connections/wechat-mp",
      undefined,
      "no-store",
      signal,
    ),

  saveWechatMpConnection: (input: SaveWechatMpConnectionInput): Promise<WechatMpConnectionView> =>
    requestJson<WechatMpConnectionView>(
      "PUT",
      "/api/agent/v1/social-publish/connections/wechat-mp",
      input,
    ),

  deleteWechatMpConnection: (input: DeleteWechatMpConnectionInput): Promise<WechatMpConnectionView> =>
    requestJson<WechatMpConnectionView>(
      "DELETE",
      "/api/agent/v1/social-publish/connections/wechat-mp",
      input,
    ),

  getPodcastShow: (signal?: AbortSignal): Promise<PodcastShowView> =>
    requestJson<PodcastShowView>(
      "GET",
      "/api/agent/v1/podcasts/show",
      undefined,
      "no-store",
      signal,
    ),

  savePodcastShow: (input: SavePodcastShowInput): Promise<PodcastShowView> =>
    requestJson<PodcastShowView>(
      "PUT",
      "/api/agent/v1/podcasts/show",
      input,
    ),
};

export function messageInput(text: string, target: Target | null): MessageInput {
  return {
    commandId: newCommandId(), text, target,
    skillId: null, proposalRef: null, mode: "new", steerRequestId: null,
  };
}

export function feedbackInput(target: Target, text: string): FeedbackInput {
  return { commandId: newCommandId(), target, text };
}

// —— SSE —— 业务事件 / 暂态增量 / 缺口重置。断流后重新取快照和游标；
// 重复投递靠客户端按 id+版本合并吸收。

export type { BusinessEvent, TextDelta, ArtifactDraft, ContextStatus, RequestProgress };

export interface EventSubscription {
  close(): void;
}

const FAST_RECOVERY_ATTEMPTS = 6;
const SLOW_RECOVERY_INTERVAL_MS = 30_000;

// 快照成功后才重建 SSE；先 6 次指数退避，耗尽后仅在页面可见且在线时每 30 秒持续慢试，
// 切后台或离线自动暂停慢试，网络恢复或回到前台时立即再试（不再因固定总次数彻底放弃）。
export function recoverSnapshot(read: () => Promise<boolean>, onExhausted: () => void): () => void {
  let stopped = false, reading = false, attempts = 0;
  let timer: number | undefined;
  const clearTimer = () => {
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timer = undefined;
    }
  };
  const canSlowRetry = () => document.visibilityState === "visible" && navigator.onLine !== false;
  const schedule = (delayMs: number, slow: boolean) => {
    clearTimer();
    if (stopped || (slow && !canSlowRetry())) return;
    timer = window.setTimeout(() => {
      timer = undefined;
      if (stopped || (slow && !canSlowRetry())) return;
      void retry();
    }, delayMs);
  };
  const stop = () => {
    stopped = true;
    clearTimer();
    window.removeEventListener("online", resume);
    window.removeEventListener("offline", onOffline);
    document.removeEventListener("visibilitychange", onVisibility);
  };
  const retry = async () => {
    if (stopped || reading) return;
    reading = true;
    let success = false;
    try {
      success = await read();
    } finally {
      reading = false;
    }
    if (stopped) return;
    if (success) { stop(); return; }
    attempts++;
    if (attempts >= FAST_RECOVERY_ATTEMPTS) {
      onExhausted();
      schedule(SLOW_RECOVERY_INTERVAL_MS, true);
      return;
    }
    schedule(Math.min(1000 * 2 ** (attempts - 1), 15000), false);
  };
  const resume = () => {
    if (stopped) return;
    attempts = 0;
    clearTimer();
    void retry();
  };
  const onOffline = () => {
    if (attempts >= FAST_RECOVERY_ATTEMPTS) clearTimer();
  };
  const onVisibility = () => {
    if (document.visibilityState === "visible") {
      if (navigator.onLine !== false) resume();
    } else if (attempts >= FAST_RECOVERY_ATTEMPTS) {
      clearTimer();
    }
  };
  window.addEventListener("online", resume);
  window.addEventListener("offline", onOffline);
  document.addEventListener("visibilitychange", onVisibility);
  void retry();
  return stop;
}

export function subscribeEvents(
  conversationId: string,
  cursor: string,
  handlers: {
    onOpen?: () => void;
    onBusiness: (event: BusinessEvent) => void;
    onDelta: (delta: TextDelta) => void;
    onReset: (reason: "cursor" | "transport" | "offline") => void;
    /** 暂态交付草稿；不持久，断流即失。 */
    onDraft?: (draft: ArtifactDraft) => void;
    /** 暂态上下文压缩状态；不持久，断流即失。 */
    onContextStatus?: (status: ContextStatus) => void;
    onProgress?: (progress: RequestProgress) => void;
  },
): EventSubscription {
  const url = `/api/agent/v1/conversations/${encodeURIComponent(conversationId)}/events?cursor=${encodeURIComponent(cursor)}&deltaReplay=continuation`;
  const source = new EventSource(url);
  if (handlers.onOpen) source.addEventListener("open", handlers.onOpen);
  source.addEventListener("business", event => handlers.onBusiness(JSON.parse((event as MessageEvent).data as string) as BusinessEvent));
  source.addEventListener("text.delta", event => handlers.onDelta(JSON.parse((event as MessageEvent).data as string) as TextDelta));
  if (handlers.onDraft) source.addEventListener("artifact.draft", event => handlers.onDraft!(JSON.parse((event as MessageEvent).data as string) as ArtifactDraft));
  if (handlers.onContextStatus) source.addEventListener("context.status", event => handlers.onContextStatus!(JSON.parse((event as MessageEvent).data as string) as ContextStatus));
  if (handlers.onProgress) source.addEventListener("request.progress", event => handlers.onProgress!(JSON.parse((event as MessageEvent).data as string) as RequestProgress));
  let closed = false;
  const close = () => { closed = true; window.removeEventListener("offline", offline); source.close(); };
  const reset = (reason: "cursor" | "transport" | "offline") => { if (!closed) { close(); handlers.onReset(reason); } };
  const offline = () => reset("offline");
  source.addEventListener("reset_required", () => reset("cursor"));
  source.onerror = () => reset(navigator.onLine ? "transport" : "offline");
  // 浏览器离线时现有 SSE 不一定立即报错，主动结束它才能及时呈现失联状态。
  window.addEventListener("offline", offline);
  if (!navigator.onLine) queueMicrotask(offline);
  return { close };
}

export type { ArtifactHead, ArtifactRevision, Bootstrap, Conversation, Message, Proposal, Snapshot, Target, UserProfile, SaveUserProfile, PexelsSettings, NewsNowSettings, KeyedMaterialSettings, KeylessMaterialSettings, EdgeTtsSettings, SavePexelsSettings, SaveNewsNowSettings, SaveKeylessServiceSettings, SaveEdgeTtsSettings, SaveFreeServiceSettingsReceipt, Work, MaterialBatch, LibraryVideo, LibraryAsset, LibraryAssetMediaKind, LibraryAssetSourceCategory, LibraryAssetRef, LibraryAssetVersion, DomesticVideoPlatform, SocialPublishChannel, SocialPublishModality, SocialPublishMode, SocialPublishPlatformCopy, SocialPublishAudioReleaseConfig, SocialPublishMusicMetadata, PodcastShowView, SavePodcastShowInput, SocialPublishDraft, SocialPublishDispatchTargetStatus, SocialPublishDispatchTarget, SocialPublishDispatch, SocialPublishView, SaveSocialPublishDraftInput, CreateSocialPublishDispatchInput, UpdateSocialPublishReceiptInput, WechatMpConnectionView, SaveWechatMpConnectionInput, DeleteWechatMpConnectionInput };
