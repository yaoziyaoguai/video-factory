import type { ProviderConnectionProbe, ProviderConnectionSettings, SaveProviderConnection, SaveProviderConnectionReceipt, AvailableProviderModels } from "../../shared/agent/generated/contracts.js";
import { notifyAuthenticationLoss, takeInitialBootstrap } from "../auth-api.js";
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

async function requestJson<T>(method: string, url: string, body?: unknown, cache?: RequestCache): Promise<T> {
  const response = await fetch(url, {
    method,
    ...(cache ? { cache } : {}),
    // GET/HEAD 不需要也不带安全头；变更必须可识别来源。
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(method === "GET" || method === "HEAD" ? {} : { "x-video-factory-request": "studio" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }).catch(() => { throw new Error("连接暂不可用，请检查服务后重试。"); });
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

function uploadFile(conversationId: string, input: Omit<UploadForm, "file"> & { file: File },
  signal: AbortSignal, onProgress: (fraction: number) => void): Promise<UploadReceipt> {
  const url = `/api/agent/v1/conversations/${encodeURIComponent(conversationId)}/uploads`;
  const form = new FormData();
  form.append("commandId", input.commandId);
  form.append("expectedRevision", String(input.expectedRevision));
  form.append("rights", input.rights);
  form.append("file", input.file);
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    signal.addEventListener("abort", abort, { once: true });
    xhr.onloadend = () => signal.removeEventListener("abort", abort);
    xhr.upload.onprogress = event => { if (event.lengthComputable && event.total > 0) onProgress(event.loaded / event.total); };
    xhr.upload.onload = () => onProgress(1);
    xhr.onerror = () => reject(new Error("上传连接中断，可重试这份素材。"));
    xhr.onabort = () => reject(new DOMException("已取消上传", "AbortError"));
    xhr.onload = () => {
      notifyAuthenticationLoss(url, xhr.status);
      if (xhr.status === 201) resolve(xhr.response as UploadReceipt);
      else if (xhr.response?.message) reject(new AgentApiError({ ...xhr.response, status: xhr.status }));
      else reject(new Error(`素材上传失败（HTTP ${xhr.status}）。`));
    };
    xhr.open("POST", url);
    xhr.responseType = "json";
    xhr.setRequestHeader("x-video-factory-request", "studio");
    xhr.send(form);
  });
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

  createConversation: (title: string) =>
    requestJson<Conversation>("POST", "/api/agent/v1/conversations", { commandId: newCommandId(), title }),

  renameConversation: (conversationId: string, title: string, expectedRevision: number) =>
    requestJson<Conversation>("PATCH", `/api/agent/v1/conversations/${encodeURIComponent(conversationId)}`, {
      commandId: newCommandId(), title, expectedRevision,
    }),

  archiveConversation: (conversationId: string) =>
    requestJson<{ id: string; archivedAt: string }>("POST", `/api/agent/v1/conversations/${encodeURIComponent(conversationId)}/archive`, {}),

  readConversation: (id: string) => requestJson<Conversation>("GET", `/api/agent/v1/conversations/${encodeURIComponent(id)}`),
  snapshot: readSnapshot,

  sendMessages: (conversationId: string, input: MessageInput) =>
    requestJson<RequestReceipt>("POST", `/api/agent/v1/conversations/${encodeURIComponent(conversationId)}/messages`, input),

  stopRequest: (requestId: string) =>
    requestJson<RequestReceipt>("POST", `/api/agent/v1/requests/${encodeURIComponent(requestId)}/stop`, { commandId: newCommandId() }),

  addFeedback: (conversationId: string, input: FeedbackInput) =>
    requestJson<FeedbackReceipt>("POST", `/api/agent/v1/conversations/${encodeURIComponent(conversationId)}/feedback`, input),

  readRevision,

  readMessage: (id: string) => requestJson<Message>("GET", `/api/agent/v1/messages/${encodeURIComponent(id)}`),
  readArtifactHead: (id: string) => requestJson<ArtifactHead>("GET", `/api/agent/v1/artifacts/${encodeURIComponent(id)}`),
  readProposal: (id: string) => requestJson<Proposal>("GET", `/api/agent/v1/proposals/${encodeURIComponent(id)}`),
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
    onBusiness: (event: BusinessEvent) => void;
    onDelta: (delta: TextDelta) => void;
    onReset: () => void;
    /** 暂态交付草稿；不持久，断流即失。 */
    onDraft?: (draft: ArtifactDraft) => void;
    /** 暂态上下文压缩状态；不持久，断流即失。 */
    onContextStatus?: (status: ContextStatus) => void;
    onProgress?: (progress: RequestProgress) => void;
  },
): EventSubscription {
  const url = `/api/agent/v1/conversations/${encodeURIComponent(conversationId)}/events?cursor=${encodeURIComponent(cursor)}`;
  const source = new EventSource(url);
  source.addEventListener("business", event => handlers.onBusiness(JSON.parse((event as MessageEvent).data as string) as BusinessEvent));
  source.addEventListener("text.delta", event => handlers.onDelta(JSON.parse((event as MessageEvent).data as string) as TextDelta));
  if (handlers.onDraft) source.addEventListener("artifact.draft", event => handlers.onDraft!(JSON.parse((event as MessageEvent).data as string) as ArtifactDraft));
  if (handlers.onContextStatus) source.addEventListener("context.status", event => handlers.onContextStatus!(JSON.parse((event as MessageEvent).data as string) as ContextStatus));
  if (handlers.onProgress) source.addEventListener("request.progress", event => handlers.onProgress!(JSON.parse((event as MessageEvent).data as string) as RequestProgress));
  let closed = false;
  const close = () => { closed = true; window.removeEventListener("offline", reset); source.close(); };
  const reset = () => { if (!closed) { close(); handlers.onReset(); } };
  source.addEventListener("reset_required", reset);
  source.onerror = reset;
  // 浏览器离线时现有 SSE 不一定立即报错，主动结束它才能及时呈现失联状态。
  window.addEventListener("offline", reset);
  if (!navigator.onLine) queueMicrotask(reset);
  return { close };
}

export type { ArtifactHead, ArtifactRevision, Bootstrap, Conversation, Message, Proposal, Snapshot, Target, UserProfile, SaveUserProfile, PexelsSettings, NewsNowSettings, KeyedMaterialSettings, KeylessMaterialSettings, EdgeTtsSettings, SavePexelsSettings, SaveNewsNowSettings, SaveKeylessServiceSettings, SaveEdgeTtsSettings, SaveFreeServiceSettingsReceipt, Work, MaterialBatch, LibraryVideo };
