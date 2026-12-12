import type { EditCommand, EditJob, EditJobs, UploadSessionState } from "../../shared/agent/generated/contracts.js";
import type { ProviderConnectionProbe, ProviderConnectionSettings, SaveProviderConnection, SaveProviderConnectionReceipt, AvailableProviderModels } from "../../shared/agent/generated/contracts.js";
import { notifyAuthenticationLoss, takeInitialBootstrap } from "../auth-api.js";
import { hashBlobSha256 } from "./sha256.js";
import { DRAFT_SEND_HEADER, DRAFT_SEND_VERSION } from "../../shared/agent/draft-send-protocol.js";
import type {
  ArtifactDraft, ArtifactHead, ArtifactRevision, Bootstrap, Conversation, ConversationPage, FeedbackInput, FeedbackReceipt,
  Message, MessageInput, MessagePage, Proposal, RequestReceipt, Snapshot, Target, ContextStatus, RequestProgress,
  Error as ContractError, BusinessEvent, TextDelta, ArtifactPage, ProposalPage, Run, RunPage, AdmissionReceipt, AcceptProposal, RebindProposal, CancelReceipt, CancelRun,
  LibraryVideo, LibraryVideoPage,
  Work, MaterialBatch, ReviewApprovalHistoryPage, WorkPage,
  UserProfile, SaveUserProfile, SaveUserProfileReceipt, StorageUsage, CleanupStorage, StorageCleanupReceipt,
  PexelsSettings, NewsNowSettings, KeyedMaterialSettings, KeylessMaterialSettings, EdgeTtsSettings, FreeServiceSettingsDirectory,
  SavePexelsSettings, SaveNewsNowSettings, SaveKeylessServiceSettings, SaveEdgeTtsSettings, SaveFreeServiceSettingsReceipt,
  SkillPackagesView, InstallSkillPackage, RemoveSkillPackage, UploadForm, UploadReceipt,
  CreateSubtitleTrack, SaveSubtitleRevision, SubtitleReceipt, RemixTimeline, RemixCommand, LocalCreationReceipt,
  StudioAccounts, CreateStudioAccount, UpdateStudioAccount, SaveBudgetPolicy, BudgetPolicies, BudgetPolicy, BudgetSummary,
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
  notifyAuthenticationLoss(url, response.status);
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

export interface UploadProgressMetrics {
  loadedBytes: number;
  totalBytes: number;
  bytesPerSecond: number | null;
  resumedBytes?: number;
  uploadId?: string;
}

function cancelUploadSession(conversationId: string, uploadId: string): void {
  const url = `/api/agent/v1/conversations/${encodeURIComponent(conversationId)}/upload-sessions/${encodeURIComponent(uploadId)}`;
  void fetch(url, {
    method: "DELETE",
    headers: { "x-video-factory-request": "studio" },
    keepalive: true,
  }).catch(() => undefined);
}

const CHUNK_UPLOAD_THRESHOLD_BYTES = 4 * 1024 * 1024;
const CHUNK_SIZE_BYTES = 4 * 1024 * 1024;
const CHUNK_CONCURRENCY = 3;
const CHUNK_MAX_ATTEMPTS = 3;
const fileDigests = new WeakMap<File, string>();

// 文件摘要按 File 对象缓存：上传本身与刷新恢复核对共用同一计算结果。
async function hashFile(file: File, signal?: AbortSignal): Promise<string> {
  const cached = fileDigests.get(file);
  if (cached !== undefined) return cached;
  const digest = await hashBlobSha256(file, signal).catch(error => {
    if (signal?.aborted) throw abortError();
    throw error;
  });
  fileDigests.set(file, digest);
  return digest;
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
const UPLOAD_STALL_TIMEOUT_MS = 45_000;
const SINGLE_UPLOAD_STALL_TIMEOUT_MS = 60_000;
const PROGRESS_EMIT_INTERVAL_MS = 120;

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

function waitRetryDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(abortError()); return; }
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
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
    xhr.onloadend = () => { clearStall(); signal.removeEventListener("abort", abort); };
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
        onProgress(fraction, { loadedBytes: scaledLoaded, totalBytes: totalBytes || event.total, bytesPerSecond: meter.sample(scaledLoaded, now) });
      }
    };
    // 正文全部送出后进入服务端 FFmpeg 探测与抽帧，解除传输停滞计时器，避免误杀慢速解码。
    xhr.upload.onload = () => {
      clearStall();
      onProgress(1, { loadedBytes: totalBytes, totalBytes, bytesPerSecond: null });
    };
    xhr.onerror = () => reject(new Error("上传连接中断，可重试这份素材。"));
    xhr.onabort = () => {
      if (stalled && !signal.aborted) reject(new Error("上传连接长时间无进展，请检查网络或代理设置后重试。"));
      else reject(abortError());
    };
    xhr.onload = () => {
      notifyAuthenticationLoss(url, xhr.status);
      if (xhr.status === 201) resolve(xhr.response as UploadReceipt);
      else if (xhr.response?.message) reject(new AgentApiError({ ...xhr.response, status: xhr.status }));
      else reject(new Error(`素材上传失败（HTTP ${xhr.status}）。`));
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
  chunk: Blob,
  signal: AbortSignal,
  onLoaded: (loaded: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(abortError()); return; }
    const xhr = new XMLHttpRequest();
    let stalled = false;
    let lastLoaded = 0;
    let stallTimer: number | undefined;
    const clearStall = () => {
      if (stallTimer !== undefined) { window.clearTimeout(stallTimer); stallTimer = undefined; }
    };
    const armStall = () => {
      clearStall();
      stallTimer = window.setTimeout(() => {
        stalled = true;
        xhr.abort();
      }, UPLOAD_STALL_TIMEOUT_MS);
    };
    const abort = () => { clearStall(); xhr.abort(); };
    signal.addEventListener("abort", abort, { once: true });
    xhr.onloadend = () => { clearStall(); signal.removeEventListener("abort", abort); };
    xhr.upload.onprogress = event => {
      if (event.loaded > lastLoaded) {
        lastLoaded = event.loaded;
        armStall();
        onLoaded(Math.min(chunk.size, event.loaded));
      }
    };
    xhr.upload.onload = () => {
      armStall();
      onLoaded(chunk.size);
    };
    xhr.onerror = () => reject(new Error("分片连接中断，正在重试。"));
    xhr.onabort = () => {
      if (stalled && !signal.aborted) reject(new Error("分片上传长时间无进展，请检查网络或代理设置后重试。"));
      else reject(abortError());
    };
    xhr.onload = () => {
      notifyAuthenticationLoss(url, xhr.status);
      if (xhr.status === 200 || xhr.status === 201) {
        resolve();
        return;
      }
      if (xhr.response?.message) {
        reject(new AgentApiError({ ...xhr.response, status: xhr.status }));
      } else {
        reject(new AgentApiError({
          code: "TEMPORARILY_UNAVAILABLE",
          message: `分片上传失败（HTTP ${xhr.status}）。`,
          requestId: "",
          retryAction: "wait",
          currentRevisionId: null,
          status: xhr.status,
        }));
      }
    };
    xhr.open("PUT", url);
    xhr.responseType = "json";
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.setRequestHeader("x-video-factory-request", "studio");
    armStall();
    xhr.send(chunk);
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
  const base = `/api/agent/v1/conversations/${encodeURIComponent(conversationId)}/upload-sessions`;
  const session = await requestJson<UploadSessionState>("POST", base, {
    commandId: input.commandId,
    expectedRevision: input.expectedRevision,
    rights: input.rights,
    fileName: input.file.name,
    mimeType: input.file.type || "application/octet-stream",
    sizeBytes: input.file.size,
    chunkSize: CHUNK_SIZE_BYTES,
    digest,
  }, undefined, signal);
  const totalBytes = input.file.size;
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
  // 若 init 在途时用户恰好取消，拿到 uploadId 后立即通知服务端清盘再抛出中止。
  if (signal.aborted) {
    cancelUploadSession(conversationId, session.uploadId);
    throw abortError();
  }
  const cleanupOnAbort = () => cancelUploadSession(conversationId, session.uploadId);
  signal.addEventListener("abort", cleanupOnAbort, { once: true });

  const doneSet = new Set(session.uploadedChunks);
  const chunkLoaded = new Array<number>(session.totalChunks).fill(0);
  const chunkSizeOf = (index: number) =>
    index === session.totalChunks - 1 ? totalBytes - index * session.chunkSize : session.chunkSize;
  let resumedBytes = 0;
  for (const index of doneSet) {
    if (index >= 0 && index < session.totalChunks) {
      const len = chunkSizeOf(index);
      chunkLoaded[index] = len;
      resumedBytes += len;
    }
  }
  const meter = new UploadSpeedMeter(resumedBytes);
  let lastEmitAt = 0;
  const emitProgress = (force = false) => {
    const now = performance.now();
    if (!force && lastEmitAt > 0 && now - lastEmitAt < PROGRESS_EMIT_INTERVAL_MS) return;
    lastEmitAt = now;
    let loadedBytes = 0;
    for (let i = 0; i < chunkLoaded.length; i++) loadedBytes += chunkLoaded[i]!;
    loadedBytes = Math.min(totalBytes, loadedBytes);
    const fraction = totalBytes > 0 ? Math.min(0.999, loadedBytes / totalBytes) : 0;
    onProgress(fraction, {
      loadedBytes,
      totalBytes,
      bytesPerSecond: meter.sample(loadedBytes, now),
      uploadId: session.uploadId,
      ...(resumedBytes > 0 ? { resumedBytes } : {}),
    });
  };
  emitProgress(true);

  const pendingIndices: number[] = [];
  for (let index = 0; index < session.totalChunks; index++) {
    if (!doneSet.has(index)) pendingIndices.push(index);
  }

  // 某个分片遭遇不可重试错误（如 401/403/400）时尽快终止同批其余并发分片。
  const batchController = new AbortController();
  const propagateAbort = () => batchController.abort();
  signal.addEventListener("abort", propagateAbort, { once: true });

  let cursor = 0;
  let fatalError: unknown = null;
  const worker = async () => {
    while (cursor < pendingIndices.length) {
      if (batchController.signal.aborted || fatalError) return;
      const index = pendingIndices[cursor++]!;
      const start = index * session.chunkSize;
      const end = Math.min(totalBytes, start + session.chunkSize);
      const blob = input.file.slice(start, end);
      const url = `${sessionUrl}/chunks/${index}`;
      let attempt = 0;
      for (;;) {
        attempt += 1;
        chunkLoaded[index] = 0;
        try {
          await uploadChunkBlob(url, blob, batchController.signal, loaded => {
            chunkLoaded[index] = loaded;
            emitProgress(false);
          });
          chunkLoaded[index] = blob.size;
          emitProgress(true);
          break;
        } catch (error) {
          chunkLoaded[index] = 0;
          if (signal.aborted) throw abortError();
          // 兄弟 worker 触发 batchController.abort() 后，不得用本地 AbortError 覆盖首个真实致命错误。
          if (batchController.signal.aborted && fatalError) throw fatalError;
          if (attempt >= CHUNK_MAX_ATTEMPTS || !isRetryableUploadError(error)) {
            fatalError ??= error;
            batchController.abort();
            throw fatalError;
          }
          emitProgress(true);
          await waitRetryDelay(attempt === 1 ? 1000 : 2500, batchController.signal);
        }
      }
    }
  };

  try {
    const workerCount = Math.min(CHUNK_CONCURRENCY, pendingIndices.length);
    if (workerCount > 0) {
      const results = await Promise.allSettled(Array.from({ length: workerCount }, () => worker()));
      if (fatalError) throw fatalError;
      const rejected = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
      if (rejected) throw rejected.reason;
    }
    signal.throwIfAborted();
    onProgress(1, { loadedBytes: totalBytes, totalBytes, bytesPerSecond: null, uploadId: session.uploadId });
    const complete = async () => {
      const receipt = await requestJson<UploadReceipt | null>("POST", `${sessionUrl}/complete`, {
        commandId: input.commandId, expectedRevision: input.expectedRevision, digest,
      }, undefined, signal);
      if (receipt === null) throw new Error("未收到上传回执，请重试。");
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
  const key = `${artifactId}:${revisionId}`;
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
  const existing = bootstrapReads.get("current");
  if (existing) return existing;
  const pending = requestJson<Bootstrap>("GET", "/api/agent/v1/bootstrap")
    .finally(() => { bootstrapReads.delete("current"); });
  bootstrapReads.set("current", pending);
  return pending;
}

const conversationFirstPageReads = new Map<string, Promise<ConversationPage>>();
function listConversations(cursor?: string): Promise<ConversationPage> {
  if (cursor) {
    return requestJson<ConversationPage>("GET", `/api/agent/v1/conversations?cursor=${encodeURIComponent(cursor)}`);
  }
  const existing = conversationFirstPageReads.get("first");
  if (existing) return existing;
  const pending = requestJson<ConversationPage>("GET", "/api/agent/v1/conversations")
    .finally(() => { conversationFirstPageReads.delete("first"); });
  conversationFirstPageReads.set("first", pending);
  return pending;
}

const snapshotReads = new Map<string, Promise<Snapshot>>();
function readSnapshot(conversationId: string): Promise<Snapshot> {
  const existing = snapshotReads.get(conversationId);
  if (existing) return existing;
  const pending = requestJson<Snapshot>("GET", `/api/agent/v1/conversations/${encodeURIComponent(conversationId)}/snapshot`)
    .finally(() => { snapshotReads.delete(conversationId); });
  snapshotReads.set(conversationId, pending);
  return pending;
}

const profileReads = new Map<string, Promise<UserProfile>>();
function readUserProfile(): Promise<UserProfile> {
  const existing = profileReads.get("current");
  if (existing) return existing;
  const pending = requestJson<UserProfile>("GET", "/api/agent/v1/profile")
    .finally(() => { profileReads.delete("current"); });
  profileReads.set("current", pending);
  return pending;
}

const storageReads = new Map<string, Promise<StorageUsage>>();
function readStorageUsage(): Promise<StorageUsage> {
  const existing = storageReads.get("current");
  if (existing) return existing;
  const pending = requestJson<StorageUsage>("GET", "/api/agent/v1/storage")
    .finally(() => { storageReads.delete("current"); });
  storageReads.set("current", pending);
  return pending;
}

const budgetReads = new Map<string, Promise<BudgetSummary>>();
function readBudgetSummary(conversationId: string | null): Promise<BudgetSummary> {
  const key = conversationId ?? "__global__";
  const existing = budgetReads.get(key);
  if (existing) return existing;
  const pending = requestJson<BudgetSummary>(
    "GET",
    "/api/agent/v1/profile/budget" + (conversationId === null ? "" : "?conversationId=" + encodeURIComponent(conversationId)),
    undefined,
    "no-store",
  ).finally(() => { budgetReads.delete(key); });
  budgetReads.set(key, pending);
  return pending;
}

export const agentApi = {
  newCommandId,
  uploadFile,
  hashFile,
  readUploadReceipt,
  cancelUploadSession,
  createSubtitleTrack: (workId: string, input: CreateSubtitleTrack) =>
    requestJson<SubtitleReceipt>("POST", `/api/agent/v1/works/${encodeURIComponent(workId)}/subtitle-tracks`, input),
  saveSubtitleRevision: (artifactId: string, input: SaveSubtitleRevision) =>
    requestJson<SubtitleReceipt>("POST", `/api/agent/v1/artifacts/${encodeURIComponent(artifactId)}/subtitle-revisions`, input),
  remixTimeline: (runId: string, revisionId: string) =>
    requestJson<RemixTimeline>("GET", `/api/agent/v1/runs/${encodeURIComponent(runId)}/remix-timeline?revisionId=${encodeURIComponent(revisionId)}`, undefined, "no-store"),
  remixRun: (runId: string, input: RemixCommand) =>
    requestJson<LocalCreationReceipt>("POST", `/api/agent/v1/runs/${encodeURIComponent(runId)}/remix-proposals`, input),
  studioAccounts: () => requestJson<StudioAccounts>("GET", "/api/agent/v1/settings/accounts", undefined, "no-store"),
  createStudioAccount: (input: CreateStudioAccount) => requestJson<StudioAccounts>("POST", "/api/agent/v1/settings/accounts", input),
  updateStudioAccount: (username: string, input: UpdateStudioAccount) =>
    requestJson<StudioAccounts>("PATCH", "/api/agent/v1/settings/accounts/" + encodeURIComponent(username), input),
  budgetPolicies: () => requestJson<BudgetPolicies>("GET", "/api/agent/v1/settings/budgets", undefined, "no-store"),
  saveBudgetPolicy: (input: SaveBudgetPolicy) => requestJson<BudgetPolicy>("POST", "/api/agent/v1/settings/budgets", input),
  readBudgetSummary,
  readProviderConnections: () => requestJson<ProviderConnectionSettings>("GET", "/api/agent/v1/settings/model-connections"),
  saveProviderConnection: (input: SaveProviderConnection) => requestJson<SaveProviderConnectionReceipt>("POST", "/api/agent/v1/settings/model-connections", input),
  probeProviderConnection: (id: string) => requestJson<ProviderConnectionProbe>("GET", `/api/agent/v1/settings/model-connections/${encodeURIComponent(id)}/probe`),
  listAvailableProviderModels: (id: string) => requestJson<AvailableProviderModels>("GET", `/api/agent/v1/settings/model-connections/${encodeURIComponent(id)}/models`),

  bootstrap: readBootstrap,

  readSkillPackages: () => requestJson<SkillPackagesView>("GET", "/api/agent/v1/settings/skills", undefined, "no-store"),
  installSkillPackage: (input: InstallSkillPackage) => requestJson<SkillPackagesView>("POST", "/api/agent/v1/settings/skills/install", input, "no-store"),
  removeSkillPackage: (input: RemoveSkillPackage) => requestJson<SkillPackagesView>("POST", "/api/agent/v1/settings/skills/remove", input, "no-store"),

  readFreeServiceSettingsDirectory: () =>
    requestJson<FreeServiceSettingsDirectory>("GET", "/api/agent/v1/settings/services"),

  readFreeServiceSettings: (serviceId: FreeServiceId) =>
    requestJson<FreeServiceSettings>("GET", `/api/agent/v1/settings/services/${serviceId}`),

  saveFreeServiceSettings: (serviceId: FreeServiceId, input: SaveFreeServiceSettingsInput) =>
    requestJson<SaveFreeServiceSettingsReceipt>("PATCH", `/api/agent/v1/settings/services/${serviceId}`, input),

  storageUsage: readStorageUsage,
  cleanupStorage: (input: CleanupStorage) => requestJson<StorageCleanupReceipt>("POST", "/api/agent/v1/storage/cleanup", input),

  readUserProfile,

  saveUserProfile: (input: SaveUserProfile) =>
    requestJson<SaveUserProfileReceipt>("PATCH", "/api/agent/v1/profile", input),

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

  listLibraryVideos: (cursor?: string) =>
    requestJson<LibraryVideoPage>("GET", `/api/agent/v1/library/videos${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`),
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

// 快照成功后才重建 SSE；失败退避，网络恢复或回到页面时立即再试。
export function recoverSnapshot(read: () => Promise<boolean>, onExhausted: () => void): () => void {
  let stopped = false, reading = false, attempts = 0;
  let timer: number | undefined;
  const stop = () => {
    stopped = true;
    window.clearTimeout(timer);
    window.removeEventListener("online", resume);
    document.removeEventListener("visibilitychange", visible);
  };
  const retry = async () => {
    if (stopped || reading) return;
    reading = true;
    const success = await read();
    reading = false;
    if (stopped) return;
    if (success) { stop(); return; }
    attempts++;
    if (attempts >= 6) { onExhausted(); return; }
    timer = window.setTimeout(() => void retry(), Math.min(1000 * 2 ** (attempts - 1), 15000));
  };
  const resume = () => { if (!stopped) { attempts = 0; window.clearTimeout(timer); void retry(); } };
  const visible = () => { if (document.visibilityState === "visible") resume(); };
  window.addEventListener("online", resume);
  document.addEventListener("visibilitychange", visible);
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

export type { ArtifactHead, ArtifactRevision, Bootstrap, Conversation, Message, Proposal, Snapshot, Target, UserProfile, SaveUserProfile, PexelsSettings, NewsNowSettings, KeyedMaterialSettings, KeylessMaterialSettings, EdgeTtsSettings, SavePexelsSettings, SaveNewsNowSettings, SaveKeylessServiceSettings, SaveEdgeTtsSettings, SaveFreeServiceSettingsReceipt, Work, MaterialBatch, LibraryVideo };
