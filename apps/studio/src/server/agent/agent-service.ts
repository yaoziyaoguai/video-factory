import { revisionFileName } from "../../shared/agent/download-name.js";
import { frozenArchive } from "./export-bundle.js";
import { exportTimeline } from "./edit-timeline.js";
import { StudioAccountsStore } from "./studio-accounts.js";
import {createSubtitle,editSubtitles,validateSubtitleCommand} from "./subtitle-service.js";
import {subtitleText} from "./subtitle-track.js";
import {frozenEdit,frozenSubtitleCues,readTimeline,remixIntent} from "./remix.js";
import { inspectOrStripLegacyLipSync } from "./render-project-args.js";
import type {CreateSubtitleTrack,SaveSubtitleRevision,RemixCommand,LocalCreationReceipt} from "../../shared/agent/generated/contracts.js";
import { hasFlowSourceVideo, videoImageSlots } from "./video-image-inputs.js";
import type { Readable } from "node:stream";
import type { Multipart } from "@fastify/multipart";
import type { ProductionBlobs } from "./production-blobs.js";
import {
  cancelUploadSession,
  completeUploadSession,
  initUploadSession,
  readUploadReceipt,
  resolveUploads,
  uploadConversationMedia,
  uploadSessionChunk,
} from "./conversation-uploads.js";
import type { MediaRetention } from "./media-retention.js";
import {
  readProviderConnections, readLocalTextModelCapability, saveProviderConnection, removeProviderConnection, listAvailableProviderModels, probeProviderConnection,
  currentMediaBindings, invalidateRemovedMediaBindings, clearSpeechProviderDefault,
} from "./provider-connections.js";
import type {
  AcceptProposal, RebindProposal, ArtifactHead, ArtifactRevision, Bootstrap, CancelRun, Conversation, ConversationPage,
  ContentSource, CreateConversation, FeedbackInput, FeedbackReceipt, LibraryAssetPage, LibrarySelection, LibraryVideo, LibraryVideoPage, Message,
  MessageInput, MessagePage, MessageReferences, ModelBinding, Proposal, ProposalPage, RenameConversation,
  RequestReceipt, ReviewContext, RevisionRef, RunPage, Snapshot, StopRequest, Target,
  PrepareProposal, ProposalRef, SaveUserProfile, SaveUserProfileReceipt, UserProfile, Work, MaterialBatch, WorkPage,
  FreeServiceSettings, FreeServiceSettingsDirectory, SaveFreeServiceSettingsReceipt, ImportedSettings, ProductionSpec,
  CreationBinding, ReviewApprovalHistoryPage, ReviewApprovalHistoryItem,
} from "../../shared/agent/generated/contracts.js";
import { stmt, type AgentDatabase } from "./db.js";
import { AgentError } from "./errors.js";
import { type EventHub, insertEvent, maxEventSeq, readEventsAfter, toBusinessEventPayload } from "./event-log.js";
import { decodeEventCursor, decodeListCursor, decodePhasedPos, encodeEventCursor, encodeListCursor, encodePhasedPos } from "./paging.js";
import { validatorFor } from "./validate.js";
import { canonicalJson, newAgentId, type AgentClock } from "./util.js";
import {
  activeRequestId, archiveConversationRow, checkCommandReceipt, emptyReferences, getConversation, getMessageRow, getRequestRow,
  insertConversation, insertMessage, insertQueuedRequest, listConversations, listMessageRows, listMessageRowsThrough,
  lookupCommandReceipt, markStopRequested, maxConversationSeq, maxMessageSeq, nextQueueSeq, nextSeq, pendingRequestCount, pendingReviewRequest,
  nameUntitledConversation, renameConversationRow, requestReceipt, requireActiveConversation, requireConversation, rowToConversation, rowToMessage,
  saveAssistantMessage, stopQueuedRequest, storeCommandReceipt, storeSupersededCommand, touchConversation, type RequestRow,
} from "./conversation-store.js";
import { selectChatModel, type AccountCheck, type PendingAccountCheck } from "./chat-model-selection.js";
import {
  invalidateCooldownsForChangedConnections,
  saveRequestFailoverPlan,
  snapshotTextRevisionsByConnection,
} from "./text-failover.js";
import {
  acceptanceBlockerFor, feedbackNote, getArtifactRow, getProposalRow, getRevisionRow, insertRevision, listArtifactRows, listProposalRows,
  maxArtifactSeq, maxProposalSeq, projectProposal, rowToArtifactHead, rowToArtifactRevision, rowToProposal, productionAudioFacts,
  bindReviewedVideoImages, applyPrepareProposal, applyRebindProposal, assertRebindPreconditions, requirePaidProduction, sweepExpiredProposals, invalidateLegacyNarrationProposals, hasProductionLock, NARRATED_CATALOG_KEY, RENDER_CATALOG_KEY, TIMED_NARRATED_CATALOG_KEY,
  type QuoteCatalog, type RenderFileProbe,
} from "./artifact-store.js";
import { probeRenderInputs } from "./media-probe.js";
import { quoteFlowOperations, reboundFlowVideoParameters, type FlowBrowserClient } from "./flow-browser-media.js";
import {
  batchWorkProjections, getWorkRow, isSourceBoundContinueContext, listWorkPageRows, listWorkRows, parseCreationState,
  recordReviewConfirmation, requireWork, verifyBoundContinueSource,
  withStandaloneApproval, withStandaloneApprovals, workInFlight, workProjection,
} from "./creative-work.js";
import { adoptPreview } from "./preview-adoption.js";
import { openCandidatePreview, listMaterialBatches, readMaterialBatch as readMaterialBatchRow } from "./material-store.js";
import { listLibraryAssets as queryLibraryAssets, verifyLibraryAssetSelection, type LibraryAssetQueryOptions } from "./library-assets.js";
import { ConversationRunnerRegistry, recoverInterruptedRequests } from "./executor.js";
import { batchReadProposalAutoEditDetails } from "./director/continuation.js";
import {
  formatTurnDiagnostic,
  parseClientFirstDisplayTiming,
  publishTurnDiagnostic,
  readTurnDiagnosticRecord,
  saveClientTurnTiming,
} from "./turn-diagnostics.js";
import type { PiRuntimeHost } from "./pi-runtime.js";
import type { SkillPackages } from "./skill-packages.js";
import type { CrashPointHook } from "./pi-tools.js";
import { type ProductionService, syncConversationTitleForFirstWorkIfNeeded } from "./production-service.js";
import { readUserProfile, saveUserProfile as saveUserProfileRow } from "./text-model-settings.js";
import {
  freeServiceIdOf, readFreeServiceSettings, readFreeServiceSettingsDirectory, saveKeyedServiceSettings, saveKeylessServiceSettings,
  saveNewsNowServiceSettings, saveEdgeTtsServiceSettings,
} from "./free-service-settings.js";
import type {
  CleanupStorage,
  FrameHealth,
  PodcastShowView,
  SaveEdgeTtsSettings,
  SaveKeylessServiceSettings,
  SaveNewsNowSettings,
  SavePexelsSettings,
  SocialPublishDispatch,
  SocialPublishModality,
  SocialPublishTicketDispatchResponse,
  SocialPublishView,
  WechatMpConnectionView,
} from "../../shared/agent/generated/contracts.js";
import {
  getPodcastShowView as readPodcastShow,
  renderPublicPodcastFeedXml as buildPublicPodcastFeedXml,
  resolvePublicPodcastEpisodeAudio as readPublicPodcastEpisodeAudio,
  resolvePublicPodcastEpisodeCover as readPublicPodcastEpisodeCover,
  resolvePublicPodcastShowCover as readPublicPodcastShowCover,
  savePodcastShow as upsertPodcastShow,
  type RenderedPodcastFeedXml,
  type ResolvedPodcastMediaStream,
} from "./podcast-rss.js";
import {
  createSocialPublishDispatch as createSocialDispatch,
  downloadArticleDocument as exportArticleDocument,
  downloadImageSetZip as exportImageSetZip,
  getSocialPublishView as readSocialView,
  readSocialPublishTicketDispatch as readSocialTicketDispatch,
  readSocialPublishTicketPoster as readSocialTicketPoster,
  recordSocialPublishReceipt as writeSocialReceipt,
  recordSocialPublishTicketReceipt as writeSocialTicketReceipt,
  resolveSocialPublishTicketAsset as resolveSocialTicketAsset,
  resolveSocialPublishTicketVideo as resolveSocialTicketVideo,
  saveSocialPublishDraft as writeSocialDraft,
  sweepExpiredSocialPublishTickets,
  type DownloadedArticleDocument,
  type ResolvedTicketVideo,
} from "./social-publish.js";
import {
  deleteWechatMpConnection as removeWechatConnection,
  getWechatMpConnectionView as readWechatConnection,
  saveWechatMpConnection as upsertWechatConnection,
} from "./wechat-mp-client.js";
import { batchToRuns, runRow, runSegments, type RunRow } from "./production-store.js";
import { getScopedRunRow } from "./production-index.js";
import { retainedVideoMaterials } from "./library-materials.js";

// 面向 HTTP 的策略门面：契约校验、幂等、限额、确认短语、归属检查都在这里；
// 命令回执先于队列限额检查；任何 409/429/503 都不落业务状态。

const QUEUE_LIMIT = 20;
type SendResult = { status: 202; receipt: RequestReceipt };
const PAGE_SIZE = 50;
const CONFIRMATION_PHRASES = ["开始制作", "按这份开始", "确认制作"] as const;
const HUB_TITLE_SYNC_STATE = Symbol("frame.agent.hubTitleSyncState");

type TitleSyncWrappedHub = EventHub & {
  [HUB_TITLE_SYNC_STATE]?: {
    sync: (conversationId: string) => void;
  };
};

// 精确确认解析：NFKC → 去首尾空白 → 至多剥一个结尾句号/小数点 → 与白名单全等比较。
export function isExactConfirmation(text: string): boolean {
  const normalized = text.normalize("NFKC").trim().replace(/[。.]$/, "");
  return (CONFIRMATION_PHRASES as readonly string[]).includes(normalized);
}

export interface AgentServiceOptions {
  edits?: import("./edit-service.js").EditService;
  blobs?: ProductionBlobs;
  importedSettings?: ImportedSettings;
  providerConnections?: boolean;
  db: AgentDatabase;
  clock: AgentClock;
  hub: EventHub;
  host: PiRuntimeHost;
  registry: ConversationRunnerRegistry;
  /** 当前执行目录：每次读取时调用（与受理/prepare 同一事实源）。 */
  catalog: () => QuoteCatalog;
  /** 隔离/离线装配的静态目录（Faux 文本条目等）。 */
  models: Bootstrap["models"];
  /** 新消息接收事务冻结的默认文本绑定；null 表示尚未配置可用文本模型。 */
  defaultTextBinding: () => ModelBinding | null;
  /** 动态文本目录条目；提供时 Bootstrap 使用它替代静态文本条目。 */
  textModels?: () => Bootstrap["models"];
  /** 离线测试替换账号目录传输，不改变地址和协议。 */
  chatDirectoryFetch?: typeof fetch;
  /** 当前媒体目录条目；Bootstrap 合并静态与动态部分。 */
  mediaModels?: () => Bootstrap["models"];
  /** 可选北京云端 Flow 浏览器 UDS 实时核价客户端。 */
  flowClient?: FlowBrowserClient;
  retention?: MediaRetention;
  stockFetch?: typeof fetch;
  wechatFetch?: typeof fetch;
  egressIpHint?: string | null;
  publicOrigin?: string;
  refreshMediaModels?: () => void;
  runnerReachable?: () => Promise<boolean>;
  skills: () => Bootstrap["skills"];
  skillPackages?: SkillPackages;
  displayName: string;
  diagnosticLog?: ((line: string) => void) | undefined;
  crashPoint?: CrashPointHook | undefined;
  production?: ProductionService;
}

export class AgentService {
  readonly accounts:StudioAccountsStore;
  private sweepTimer: NodeJS.Timeout | null = null;
  private readonly crashPoint: CrashPointHook;

  constructor(private readonly options: AgentServiceOptions) {
    this.accounts=new StudioAccountsStore(options.db,options.clock);
    this.crashPoint = options.crashPoint ?? (() => {});
    // start_work 等工具提交新作品后，在广播 SSE 事件前按需同步更新默认/文件名占位会话标题，
    // 确保前端在同一次事件推送中实时收到 conversation.changed；通过符号幂等标记避免重复叠套包装，
    // 并隔离同步异常防止中断主推送链。
    const wrappedHub = options.hub as TitleSyncWrappedHub;
    const syncHook = (conversationId: string) => {
      syncConversationTitleForFirstWorkIfNeeded(this.options.db, this.options.clock, conversationId);
    };
    if (wrappedHub[HUB_TITLE_SYNC_STATE]) {
      wrappedHub[HUB_TITLE_SYNC_STATE].sync = syncHook;
    } else {
      const state = { sync: syncHook };
      wrappedHub[HUB_TITLE_SYNC_STATE] = state;
      const ownDescriptor = Object.getOwnPropertyDescriptor(options.hub, "notifyCommitted");
      const ownNotifyCommitted = typeof ownDescriptor?.value === "function"
        ? (ownDescriptor.value as (conversationId: string) => void).bind(options.hub)
        : null;
      options.hub.notifyCommitted = (conversationId: string) => {
        try {
          state.sync(conversationId);
        } catch (error) {
          console.warn("[agent-service] syncConversationTitleForFirstWorkIfNeeded failed:", error);
        }
        if (ownNotifyCommitted) {
          ownNotifyCommitted(conversationId);
          return;
        }
        // 动态委派给当前原型方法，避免实例自有属性遮蔽 EventHub.prototype.notifyCommitted 的运行时钩子与测试间谍。
        const proto = Object.getPrototypeOf(options.hub) as { notifyCommitted?: (id: string) => void } | null;
        proto?.notifyCommitted?.call(options.hub, conversationId);
      };
    }
  }

  async health(): Promise<FrameHealth> {
    const db = this.options.db;
    let database: FrameHealth["readiness"]["database"] = "unavailable";
    if (db.open) {
      const timeout = db.pragma("busy_timeout", { simple: true }) as number;
      db.pragma("busy_timeout=0");
      try {
        // 只检验能否取得写锁，事务内没有 SQL 写操作。
        db.transaction(() => {}).immediate();
        database = "ready";
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!code?.startsWith("SQLITE_")) throw error;
        if (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED")) database = "busy";
      } finally { db.pragma(`busy_timeout=${timeout}`); }
    }
    const creativeRunner = this.options.runnerReachable ? (await this.options.runnerReachable() ? "ready" : "unavailable") : "not_configured";
    return { status: database === "ready" && creativeRunner !== "unavailable" ? "ok" : "degraded",
      liveness: "ok", product: "frame", runtime: "pi", readiness: { database, creativeRunner },
      ...(process.env.RELEASE_SHA ? { release: process.env.RELEASE_SHA } : {}) };
  }

  // —— Bootstrap ——

  bootstrap(ownerId: string): Bootstrap {
    return { ownerId, displayName: readUserProfile(this.options.db, ownerId, this.options.displayName).displayName,
      models: [...(this.options.textModels?.() ?? this.options.models), ...(this.options.mediaModels?.() ?? [])],
      skills: this.options.skills() };
  }

  // —— 应用专属原生 Skill 包 ——

  async readSkillPackages() {
    const packages = this.options.skillPackages;
    if (!packages) throw new AgentError("CAPABILITY_UNAVAILABLE", "当前入口没有 Skill 包管理能力。");
    if (packages.available || packages.mutation || packages.refreshing) return packages.read();
    packages.refreshing = true;
    try {
      // 管理后目录不可读时，GET 可以重试回读；正常列表读取沿当前已发布目录，不触碰运行中会话。
      await packages.reloadConfiguration();
      const view = await packages.refresh();
      await this.options.registry.reloadIdleSkills();
      return view;
    } catch (error) {
      packages.invalidate();
      this.options.registry.invalidateIdleSessions();
      throw error;
    } finally { packages.refreshing = false; }
  }

  async installSkillPackage(input: import("../../shared/agent/generated/contracts.js").InstallSkillPackage) {
    const verdict = validatorFor("InstallSkillPackage")(input);
    if (!verdict.ok) throw new AgentError("INVALID_INPUT", verdict.message);
    return this.mutateSkillPackage("install", input.source);
  }

  async removeSkillPackage(input: import("../../shared/agent/generated/contracts.js").RemoveSkillPackage) {
    const verdict = validatorFor("RemoveSkillPackage")(input);
    if (!verdict.ok) throw new AgentError("INVALID_INPUT", verdict.message);
    return this.mutateSkillPackage("remove", input.packageId);
  }

  private async mutateSkillPackage(action: "install" | "remove", value: string) {
    const packages = this.options.skillPackages;
    if (!packages) throw new AgentError("CAPABILITY_UNAVAILABLE", "当前入口没有 Skill 包管理能力。");
    if (packages.mutation || packages.refreshing || stmt(this.options.db, "SELECT 1 FROM requests WHERE state IN ('queued','running') LIMIT 1").get()) {
      throw new AgentError("RUN_BUSY", "当前对话还在处理，完成后再操作 Skill。", { retryAction: "wait" });
    }
    const source = action === "install" ? value : packages.configuredPackage(value)?.source ?? value;
    packages.mutation = { action, source };
    let failure: unknown;
    try {
      if (action === "install") await packages.install(value);
      else await packages.remove(value);
    } catch (error) { failure = error; }
    try {
      // 安装/删除可能已改变文件：即便前一步失败也回读已持久配置和实际目录，不假称回滚。
      await packages.reloadConfiguration();
      await packages.refresh();
      await this.options.registry.reloadIdleSkills();
    } catch (error) {
      packages.invalidate();
      this.options.registry.invalidateIdleSessions();
      failure = error;
    } finally { packages.mutation = null; }
    if (failure) {
      if (failure instanceof AgentError) throw failure;
      throw new AgentError("TEMPORARILY_UNAVAILABLE", "Skill 操作或目录刷新失败，请读取当前列表核对；未自动重试或回滚。", { retryAction: "reload" });
    }
    return packages.read();
  }

  // —— 统一供应商连接 ——

  readProviderConnections() {
    if (!this.options.providerConnections) throw new AgentError("CAPABILITY_UNAVAILABLE", "当前入口未启用供应商连接设置。");
    // 对外读取不回传明文 Key：apiKey 恒为 null，是否就绪由 credentialConfigured 表达（flow-browser 为本机 UDS 绑定状态）；
    // 保存时 null 表示保留已存 Key。内部执行路径仍直接读库取真实凭据。
    const db = this.options.db;
    const view = db.transaction(() => readProviderConnections(db, true))();
    return {
      ...view,
      connections: view.connections.map(connection => ({
        ...connection,
        apiKey: null,
        credentialConfigured: connection.protocol === "flow-browser" ? connection.credentialConfigured : connection.apiKey != null,
      })),
    };
  }

  readTextModelCapability(input: unknown) {
    if (!this.options.providerConnections) throw new AgentError("CAPABILITY_UNAVAILABLE", "当前入口未启用供应商连接设置。");
    return readLocalTextModelCapability(input);
  }

  saveProviderConnection(ownerId: string, input: unknown) {
    if (!this.options.providerConnections) throw new AgentError("CAPABILITY_UNAVAILABLE", "当前入口未启用供应商连接设置。");
    const beforeTextRevisions = snapshotTextRevisionsByConnection(this.options.db);
    const result = saveProviderConnection(this.options.db, this.options.clock, ownerId, input);
    if (!result.receipt.replayed) {
      invalidateCooldownsForChangedConnections(this.options.db, beforeTextRevisions);
    }
    this.options.refreshMediaModels?.();
    for (const id of result.changedConversations) this.options.hub.notifyCommitted(id);
    return result.receipt;
  }

  removeProviderConnection(ownerId: string, input: unknown) {
    if (!this.options.providerConnections) throw new AgentError("CAPABILITY_UNAVAILABLE", "当前入口未启用供应商连接设置。");
    const beforeTextRevisions = snapshotTextRevisionsByConnection(this.options.db);
    const result = removeProviderConnection(this.options.db, this.options.clock, ownerId, input);
    if (!result.receipt.replayed) {
      invalidateCooldownsForChangedConnections(this.options.db, beforeTextRevisions);
    }
    this.options.refreshMediaModels?.();
    for (const id of result.changedConversations) this.options.hub.notifyCommitted(id);
    return result.receipt;
  }

  listAvailableProviderModels(connectionId: string) {
    if (!this.options.providerConnections) throw new AgentError("CAPABILITY_UNAVAILABLE", "当前入口未启用供应商连接设置。");
    return listAvailableProviderModels(this.options.db, connectionId);
  }

  probeProviderConnection(connectionId: string) {
    if (!this.options.providerConnections) throw new AgentError("CAPABILITY_UNAVAILABLE", "当前入口未启用供应商连接设置。");
    return probeProviderConnection(this.options.db, connectionId);
  }

  readImportedSettings(ownerId: string): ImportedSettings {
    void ownerId;
    // 导入文件里的旧 Key 只在启动建连时使用；读取视图与模型/素材设置同口径，不回传明文。
    return (this.options.importedSettings ?? []).map(entry => ({ ...entry, apiKey: null }));
  }

  // —— 免费服务设置（素材来源与 NewsNow；与业务库同库，直接读写当前配置） ——

  readFreeServiceSettingsRow(ownerId: string, serviceId: string): FreeServiceSettings {
    void ownerId;
    return readFreeServiceSettings(this.options.db, freeServiceIdOf(serviceId));
  }

  readFreeServiceSettingsDirectory(ownerId: string): FreeServiceSettingsDirectory {
    void ownerId;
    return readFreeServiceSettingsDirectory(this.options.db);
  }

  saveFreeServiceSettings(ownerId: string, serviceId: string, input: unknown): SaveFreeServiceSettingsReceipt {
    const id = freeServiceIdOf(serviceId);
    if (id === "newsnow") return saveNewsNowServiceSettings(this.options.db, this.options.clock, ownerId, input as SaveNewsNowSettings);
    if (id === "edge-tts") {
      const before = currentMediaBindings(this.options.db);
      const { receipt, changed } = this.options.db.transaction(() => {
        const saved = saveEdgeTtsServiceSettings(this.options.db, this.options.clock, ownerId, input as SaveEdgeTtsSettings);
        if (saved.replayed) return { receipt: saved, changed: [] as string[] };
        if (saved.settings.serviceId === "edge-tts" && saved.settings.enabled && saved.settings.isDefault === true) {
          clearSpeechProviderDefault(this.options.db, this.options.clock());
        }
        const invalidated = invalidateRemovedMediaBindings(this.options.db, this.options.clock(), before);
        return { receipt: saved, changed: invalidated };
      })();
      if (!receipt.replayed) {
        this.options.refreshMediaModels?.();
        for (const convId of changed) this.options.hub.notifyCommitted(convId);
      }
      return receipt;
    }
    if (id === "pexels" || id === "pixabay" || id === "unsplash" || id === "coverr") {
      return saveKeyedServiceSettings(this.options.db, this.options.clock, ownerId, id, input as SavePexelsSettings);
    }
    return saveKeylessServiceSettings(this.options.db, this.options.clock, ownerId, id, input as SaveKeylessServiceSettings);
  }

  storageUsage(ownerId: string) {
    if (!this.options.retention) throw new AgentError("CAPABILITY_UNAVAILABLE", "当前入口没有媒体存储。");
    return this.options.retention.usage(ownerId);
  }

  cleanupStorage(ownerId: string, input: CleanupStorage) {
    const verdict = validatorFor("CleanupStorage")(input);
    if (!verdict.ok) throw new AgentError("INVALID_INPUT", verdict.message);
    if (!this.options.retention) throw new AgentError("CAPABILITY_UNAVAILABLE", "当前入口没有媒体存储。");
    return this.options.retention.sweepUnpinnedDraftBlobs(ownerId, input);
  }

  // —— 用户资料 ——

  readUserProfileRow(ownerId: string): UserProfile {
    return readUserProfile(this.options.db, ownerId, this.options.displayName);
  }

  saveUserProfile(ownerId: string, input: SaveUserProfile): SaveUserProfileReceipt {
    return saveUserProfileRow(this.options.db, this.options.clock, ownerId, input);
  }

  // —— 会话 ——

  createConversation(ownerId: string, input: CreateConversation): { conversation: Conversation; replayed: boolean } {
    const verdict = validatorFor("CreateConversation")(input);
    if (!verdict.ok) throw new AgentError("INVALID_INPUT", verdict.message);
    const result = this.options.db.transaction(() => {
      const replay = checkCommandReceipt<Conversation>(this.options.db, {
        ownerId, operation: "createConversation", targetId: "new", commandId: input.commandId,
      }, input);
      if (replay.kind === "replay") return { conversation: replay.receipt, replayed: true };
      const id = newAgentId("cnv");
      const now = this.options.clock();
      insertConversation(this.options.db, now, {
        id, ownerId, title: input.title,
        createdSeq: maxConversationSeq(this.options.db, ownerId) + 1,
        piSessionId: "s1",
      });
      const conversation = rowToConversation(getConversation(this.options.db, ownerId, id)!);
      storeCommandReceipt(this.options.db, now, {
        ownerId, operation: "createConversation", targetId: "new", commandId: input.commandId,
      }, input, conversation);
      return { conversation, replayed: false };
    })();
    return result;
  }

  listConversations(ownerId: string, cursor: string | undefined, limit: number | undefined): ConversationPage {
    const pageSize = boundedPageSize(limit);
    const beforeSeq = cursor === undefined ? undefined : decodeListCursor(cursor, ownerId, "conversations").p;
    const fetched = listConversations(this.options.db, ownerId, pageSize + 1, beforeSeq);
    const rows = fetched.slice(0, pageSize);
    const watermark = cursor === undefined ? maxConversationSeq(this.options.db, ownerId) : decodeListCursor(cursor, ownerId, "conversations").w;
    return {
      items: rows.map(rowToConversation),
      nextCursor: pageCursor(fetched, pageSize, { v: 1, c: ownerId, k: "conversations", w: watermark }),
      watermark: encodeListCursor({ v: 1, c: ownerId, k: "conversations", p: 0, w: watermark }),
    };
  }

  renameConversation(ownerId: string, conversationId: string, input: RenameConversation): Conversation {
    const verdict = validatorFor("RenameConversation")(input);
    if (!verdict.ok) throw new AgentError("INVALID_INPUT", verdict.message);
    const { conversation, replayed } = this.options.db.transaction(() => {
      const replay = checkCommandReceipt<Conversation>(this.options.db, {
        ownerId, operation: "renameConversation", targetId: conversationId, commandId: input.commandId,
      }, input);
      if (replay.kind === "replay") return { conversation: replay.receipt, replayed: true };
      const updated = rowToConversation(renameConversationRow(this.options.db, this.options.clock(), ownerId, conversationId, input.title, input.expectedRevision));
      storeCommandReceipt(this.options.db, this.options.clock(), {
        ownerId, operation: "renameConversation", targetId: conversationId, commandId: input.commandId,
      }, input, updated);
      return { conversation: updated, replayed: false };
    })();
    if (!replayed) this.options.hub.notifyCommitted(conversationId);
    return conversation;
  }

  archiveConversation(ownerId: string, conversationId: string): { id: string; archivedAt: string } {
    const result = this.options.db.transaction(() => {
      const archived = archiveConversationRow(this.options.db, this.options.clock(), ownerId, conversationId);
      return { id: archived.id, archivedAt: archived.archived_at! };
    })();
    this.options.registry.evictIfIdle(conversationId);
    return result;
  }

  // —— 快照与列表 ——

  readConversation(ownerId: string, conversationId: string): Conversation {
    return rowToConversation(requireConversation(this.options.db, ownerId, conversationId));
  }

  snapshot(ownerId: string, conversationId: string): Snapshot {
    return this.options.db.transaction(() => {
      const conversation = rowToConversation(requireConversation(this.options.db, ownerId, conversationId));
      const watermarkSeq = maxEventSeq(this.options.db, conversationId);
      const messages = this.messagePage(ownerId, conversationId, undefined, PAGE_SIZE, watermarkSeq);
      const artifacts = this.artifactPage(ownerId, conversationId, undefined, PAGE_SIZE, watermarkSeq);
      const proposals = this.proposalPage(ownerId, conversationId, undefined, PAGE_SIZE, watermarkSeq);
      // 作品首页与翻页共用 workPage：快照返回最新 50 件 + worksNextCursor，更早的按需续拉，
      // 而不是把 50 当作总数——长会话里最早的作品（搜索目标）仍可达。
      const works = this.workPage(conversationId, undefined, 50, watermarkSeq);
      return {
        conversation,
        eventCursor: encodeEventCursor(conversationId, watermarkSeq),
        messages, artifacts, proposals,
        runs: this.runPage(conversationId, undefined, PAGE_SIZE, watermarkSeq),
        activeRequestId: activeRequestId(this.options.db, conversationId),
        works: works.items,
        worksNextCursor: works.nextCursor,
        materialBatches: listMaterialBatches(this.options.db, conversationId, 100),
      };
    })();
  }

  // 批次详情与 Pi read_material_batch 共用同一只读内核；预览方法名保持向后兼容，支持视频与已适配音频候选。
  previewMaterialVideo(ownerId: string, batchId: string, candidateId: string, signal: AbortSignal) {
    return openCandidatePreview(this.options.db, ownerId, batchId, candidateId, signal, this.options.stockFetch);
  }

  readMaterialBatch(ownerId: string, batchId: string): MaterialBatch {
    const batch = readMaterialBatchRow(this.options.db, ownerId, batchId);
    if (!batch) throw new AgentError("NOT_FOUND", "没有找到这个素材批次。");
    return batch;
  }

  readWork(ownerId: string, workId: string): Work {
    const row = getWorkRow(this.options.db, ownerId, workId);
    if (!row) throw new AgentError("NOT_FOUND", "没有找到这条视频创作。");
    return workProjection(this.options.db, row);
  }

  latestReviewFeedback(ownerId: string, workId: string, groupId: string, itemId: string) {
    const work = getWorkRow(this.options.db, ownerId, workId);
    const item = work && parseCreationState(work).groups.find(group => group.id === groupId)?.items.find(entry => entry.id === itemId);
    if (!work || !item) throw new AgentError("NOT_FOUND", "没有找到这个审阅事项。");
    const sources = [item.draft, item.approved].filter(source => source !== null);
    // 意见可能早已翻出聊天窗口。按原始绑定查整条历史；旧修订没有绑定时用该事项的稿件或聊天来源。
    const latest = stmt(this.options.db, `SELECT m.id FROM messages m
      LEFT JOIN artifact_revisions r ON r.id = json_extract(m.target_json, '$.revisionId')
      WHERE m.conversation_id = ? AND m.owner_id = ? AND m.feedback_json IS NOT NULL
        AND COALESCE(json_extract(m.feedback_json, '$.workId'), json_extract(m.target_json, '$.workId'), json_extract(r.creation_binding_json, '$.workId')) = ?
        AND (CASE WHEN r.creation_binding_json IS NOT NULL THEN
          json_extract(r.creation_binding_json, '$.groupId') = ? AND json_extract(r.creation_binding_json, '$.itemId') = ?
          ELSE EXISTS (SELECT 1 FROM json_each(?) s WHERE
            json_extract(s.value, '$.artifactId') = json_extract(m.target_json, '$.artifactId')
            OR json_extract(s.value, '$.messageId') = json_extract(m.feedback_json, '$.contentSource.messageId')) END)
      ORDER BY m.created_seq DESC LIMIT 1`).get(work.conversation_id, ownerId, workId, groupId, itemId, JSON.stringify(sources)) as { id: string } | undefined;
    return latest ? this.readMessage(ownerId, latest.id) : null;
  }

  listReviewApprovalHistory(ownerId: string, workId: string, groupId: string, itemId: string, cursor?: string): ReviewApprovalHistoryPage {
    const row = getWorkRow(this.options.db, ownerId, workId);
    if (!row || !parseCreationState(row).groups.some(group => group.id === groupId && group.items.some(item => item.id === itemId))) {
      throw new AgentError("NOT_FOUND", "没有找到这个审阅事项。");
    }
    const scope = `${workId}:${groupId}:${itemId}`;
    const page = cursor === undefined ? null : decodeListCursor(cursor, scope, "review_approvals");
    const filter = "owner_id = ? AND subject_scope = 'work_item' AND work_id = ? AND group_id = ? AND item_id = ?";
    const args = [ownerId, workId, groupId, itemId];
    const watermark = page?.w ?? (stmt(this.options.db, `SELECT COALESCE(MAX(rowid),0) AS seq FROM work_review_confirmations WHERE ${filter}`).get(...args) as { seq: number }).seq;
    const rows = stmt(this.options.db, `SELECT rowid AS seq, id, subject_json, action, created_at,
      (SELECT revision_number FROM artifact_revisions WHERE id = json_extract(subject_json, '$.revisionId')
        AND artifact_id = json_extract(subject_json, '$.artifactId')) AS revision_number FROM work_review_confirmations
      WHERE ${filter} AND rowid <= ? AND rowid < ? ORDER BY rowid DESC LIMIT 21`).all(...args, watermark, page?.p ?? watermark + 1) as {
        seq: number; id: string; subject_json: string; action: ReviewApprovalHistoryItem["action"]; created_at: string; revision_number: number | null;
      }[];
    const visible = rows.slice(0, 20);
    return { items: visible.map(entry => ({ confirmationId: entry.id, source: JSON.parse(entry.subject_json) as ContentSource, action: entry.action, approvedAt: entry.created_at, revisionNumber: entry.revision_number })),
      nextCursor: rows.length > 20 ? encodeListCursor({ v: 1, c: scope, k: "review_approvals", p: visible.at(-1)!.seq, w: watermark }) : null };
  }

  listMessages(ownerId: string, conversationId: string, cursor: string | undefined, limit: number | undefined, anchorMessageId?: string): MessagePage {
    requireConversation(this.options.db, ownerId, conversationId);
    if (anchorMessageId !== undefined) {
      // 定位窗口与翻页游标互斥；锚点必须属于本次 owner/会话，不能借窗口读其他会话历史。
      if (cursor !== undefined) throw new AgentError("INVALID_INPUT", "定位消息与分页游标互斥，请只传一种。");
      if (!anchorMessageId) throw new AgentError("INVALID_INPUT", "定位消息不能为空。");
      return this.anchorMessagePage(ownerId, conversationId, anchorMessageId, boundedPageSize(limit));
    }
    return this.messagePage(ownerId, conversationId, cursor, boundedPageSize(limit));
  }

  listArtifacts(ownerId: string, conversationId: string, cursor: string | undefined, limit: number | undefined) {
    requireConversation(this.options.db, ownerId, conversationId);
    return this.artifactPage(ownerId, conversationId, cursor, boundedPageSize(limit));
  }

  listProposals(ownerId: string, conversationId: string, cursor: string | undefined, limit: number | undefined): ProposalPage {
    requireConversation(this.options.db, ownerId, conversationId);
    return this.proposalPage(ownerId, conversationId, cursor, boundedPageSize(limit));
  }

  listRuns(ownerId: string, conversationId: string, cursor: string | undefined, limit: number | undefined): RunPage {
    requireConversation(this.options.db, ownerId, conversationId);
    return this.runPage(conversationId, cursor, boundedPageSize(limit));
  }

  listWorks(ownerId: string, conversationId: string, cursor: string | undefined, limit: number | undefined): WorkPage {
    requireConversation(this.options.db, ownerId, conversationId);
    return this.workPage(conversationId, cursor, boundedPageSize(limit));
  }

  private messagePage(ownerId: string, conversationId: string, cursor: string | undefined, pageSize: number, preloadedWatermark?: number): MessagePage {
    void ownerId;
    const decoded = cursor === undefined ? undefined : decodeListCursor(cursor, conversationId, "messages");
    const fetched = listMessageRows(this.options.db, conversationId, pageSize + 1, decoded?.p);
    const rows = fetched.slice(0, pageSize);
    const watermark = decoded !== undefined ? decoded.w : (preloadedWatermark ?? maxEventSeq(this.options.db, conversationId));
    return {
      items: rows.map(rowToMessage),
      nextCursor: pageCursor(fetched, pageSize, { v: 1, c: conversationId, k: "messages", w: watermark }),
      watermark: encodeEventCursor(conversationId, watermark),
    };
  }

  // 定位窗口首页：锚点及其之前最近一页；watermark 取当前事件序号，后续事件按窗口规则合并。
  private anchorMessagePage(ownerId: string, conversationId: string, anchorMessageId: string, pageSize: number): MessagePage {
    const anchor = getMessageRow(this.options.db, ownerId, anchorMessageId);
    if (!anchor || anchor.conversation_id !== conversationId) throw new AgentError("NOT_FOUND", "定位的消息不在这份对话里。");
    const fetched = listMessageRowsThrough(this.options.db, conversationId, anchor.created_seq, pageSize + 1);
    const rows = fetched.slice(0, pageSize);
    const watermark = maxEventSeq(this.options.db, conversationId);
    return {
      items: rows.map(rowToMessage),
      nextCursor: pageCursor(fetched, pageSize, { v: 1, c: conversationId, k: "messages", w: watermark }),
      watermark: encodeEventCursor(conversationId, watermark),
    };
  }

  // 作品库（§6）：从已有 finalize_video 认可与不可变修订/binding 只读投影，按视频修订去重，
  // 首次定稿时间倒序 + revisionId 稳定排序；重复定稿不把旧作品顶到最前。
  // 新表行都晚于旧表行（迁移时新表为空），流序为新表在前；游标把阶段编进 p（src*2^32+pos）。
  listLibraryVideos(ownerId: string, cursor: string | undefined, limit: number | undefined): LibraryVideoPage {
    const pageSize = boundedPageSize(limit);
    const before = cursor === undefined ? null : decodePhasedPos(decodeListCursor(cursor, ownerId, "library").p);
    const newPos = before === null ? null : before.phase === 0 ? before.rowId : 0;
    const legacyPos = before?.phase === 1 ? before.rowId : null;
    const db = this.options.db;
    const fetched = stmt(db, `
      SELECT * FROM (
        SELECT 0 AS src, rowid AS pos, conversation_id, work_id, subject_json, source_id, created_at
        FROM work_review_confirmations
        WHERE owner_id = ? AND subject_scope = 'work_item' AND action = 'finalize_video'
          AND NOT EXISTS (SELECT 1 FROM work_stage_confirmations s WHERE s.owner_id = work_review_confirmations.owner_id
            AND s.action = 'finalize_video'
            AND json_extract(s.subject_json, '$.revisionId') = json_extract(work_review_confirmations.subject_json, '$.revisionId'))
          AND rowid = (SELECT MIN(f2.rowid) FROM work_review_confirmations f2
                       WHERE f2.owner_id = work_review_confirmations.owner_id AND f2.action = 'finalize_video'
                         AND json_extract(f2.subject_json, '$.revisionId') = json_extract(work_review_confirmations.subject_json, '$.revisionId'))
          AND (? IS NULL OR rowid < ?)
        UNION ALL
        SELECT 1 AS src, rowid AS pos, conversation_id, work_id, subject_json, source_id, created_at
        FROM work_stage_confirmations
        WHERE owner_id = ? AND action = 'finalize_video'
          AND rowid = (SELECT MIN(f2.rowid) FROM work_stage_confirmations f2
                       WHERE f2.owner_id = work_stage_confirmations.owner_id AND f2.action = 'finalize_video'
                         AND json_extract(f2.subject_json, '$.revisionId') = json_extract(work_stage_confirmations.subject_json, '$.revisionId'))
          AND (? IS NULL OR rowid < ?)
      )
      ORDER BY src ASC, pos DESC
      LIMIT ?`).all(ownerId, newPos, newPos, ownerId, legacyPos, legacyPos, pageSize + 1) as LibraryConfirmationRow[];
    const seen = new Set<string>();
    const items: LibraryVideo[] = [];
    for (const row of fetched.slice(0, pageSize)) {
      const revisionId = (JSON.parse(row.subject_json) as { revisionId?: string }).revisionId;
      if (revisionId) {
        if (seen.has(revisionId)) continue;
        seen.add(revisionId);
      }
      const entry = this.libraryVideoEntry(ownerId, row);
      if (entry) items.push(entry);
    }
    return {
      items,
      nextCursor: fetched.length > pageSize
        ? encodeListCursor({ v: 1, c: ownerId, k: "library", p: encodePhasedPos(fetched[pageSize - 1]!.src, fetched[pageSize - 1]!.pos), w: 0 })
        : null,
    };
  }

  listLibraryAssets(ownerId: string, query: LibraryAssetQueryOptions = {}): LibraryAssetPage {
    const blobs = this.options.blobs ?? this.options.production?.blobs;
    return queryLibraryAssets(this.options.db, blobs, ownerId, query);
  }

  // 单条作品事实：视频修订 → 所属运行 → 提案的 plan binding → 当时 content binding，全部读不可变行；
  // 任一环节缺失就置 null（历史无准确来源标记未记录），不拿当前 head 补齐。产出位置定位到
  // 运行首次终态时插入的 system_notice（references 带同一 run 与该视频修订），没有就 null。
  private libraryVideoEntry(ownerId: string, row: LibraryConfirmationRow): LibraryVideo | null {
    const db = this.options.db;
    const subject = JSON.parse(row.subject_json) as ContentSource;
    if (subject.kind !== "artifact_revision") return null;
    const artifact = getArtifactRow(db, ownerId, subject.artifactId);
    const revision = getRevisionRow(db, subject.artifactId, subject.revisionId);
    if (!artifact || !revision || artifact.kind !== "video") return null;
    let plan: RevisionRef | null = null;
    let content: ContentSource | null = null;
    let originMessageId: string | null = null;
    let narrationText: string | null = null;
    let audioSummary: LibraryVideo["audioSummary"];
    const retained = retainedVideoMaterials(db, ownerId, subject);
    const producer = retained.producer;
    if (producer) {
      const run = stmt(db, "SELECT id, proposal_id FROM production_runs WHERE id = ? AND owner_id = ?")
        .get(producer.runId, ownerId) as { id: string; proposal_id: string | null } | undefined;
      if (run) {
        const audio = productionAudioFacts(db, { ...producer.spec,
          finalOutput: { operationId: producer.operationId, outputSlot: producer.outputSlot } }, producer.runOrder);
        narrationText = audio.narrationText;
        audioSummary = audio.audioSummary;
        const proposal = run.proposal_id ? getProposalRow(db, ownerId, run.proposal_id) : undefined;
        const planSource = proposal?.plan_source_json ? JSON.parse(proposal.plan_source_json) as { artifactId?: string; revisionId?: string } : null;
        if (planSource?.artifactId && planSource?.revisionId) {
          const planRevision = getRevisionRow(db, planSource.artifactId, planSource.revisionId);
          if (planRevision) {
            plan = { artifactId: planSource.artifactId, revisionId: planSource.revisionId };
            const binding = planRevision.creation_binding_json ? JSON.parse(planRevision.creation_binding_json) as { source?: ContentSource } : null;
            if (binding?.source) content = binding.source;
          }
        }
        originMessageId = (stmt(db, `
          SELECT m.id FROM messages m
          WHERE m.owner_id = ? AND m.conversation_id = ? AND m.role = 'system_notice'
            AND EXISTS (SELECT 1 FROM json_each(m.references_json, '$.runIds') je WHERE je.value = ?)
            AND EXISTS (SELECT 1 FROM json_each(m.references_json, '$.artifacts') ja
                        WHERE json_extract(ja.value, '$.revisionId') = ?)
          ORDER BY m.created_seq DESC LIMIT 1`).get(ownerId, row.conversation_id, run.id, subject.revisionId) as { id: string } | undefined)?.id ?? null;
      }
    }
    // 新组模型来源（§4.3）：定稿当时的冻结绑定记录工程、素材与认可来源；
    // 旧阶段绑定未记录这些来源，如实标 not_recorded，不从当前 head 补齐。
    const parsedBinding = revision.creation_binding_json ? JSON.parse(revision.creation_binding_json) as CreationBinding : null;
    const modernBinding = parsedBinding && Array.isArray(parsedBinding.inputSources) ? parsedBinding : null;
    // 准确输出的实际消费集合与选材授权共用；原始blob保留run/操作/输入位置，不造修订。
    const media = rowToArtifactRevision(revision).content;
    const materials = retained.materials.map(item => {
      const source = item.source;
      const row = "kind" in source ? undefined : getRevisionRow(db, source.artifactId, source.revisionId);
      const content = row && rowToArtifactRevision(row).content;
      const durationMs = "kind" in source
        ? (stmt(db, "SELECT duration_ms FROM production_blobs WHERE id=? AND owner_id=?").get(source.blobId, ownerId) as {duration_ms: number | null} | undefined)?.duration_ms
        : content?.format === "media" ? content.durationMs : null;
      return durationMs == null ? item : { ...item, durationMs };
    });
    if (modernBinding?.adoptedFrom) originMessageId = row.source_id;
    // §11.7 来源3：多工程合成的定稿沿来源链展开全部封存工程的文件清单，每行 project 指明所属
    // 工程，同名 relativePath 不会指到另一个工程；最终主工程（projectRevision）分组在前，
    // 纯拼接合成没有主工程时 project 为 null 而清单非空。读取只沿既有记录去重，不补当前 head。
    const projectFiles: LibraryVideo["projectFiles"] = [];
    if (retained.projects.length) {
      const seenProjects = new Set<string>();
      for (const projectRef of retained.projects) {
        if (!projectRef || seenProjects.has(projectRef.revisionId)) continue;
        seenProjects.add(projectRef.revisionId);
        const projectRevision = getRevisionRow(db, projectRef.artifactId, projectRef.revisionId);
        const content = projectRevision ? JSON.parse(projectRevision.content_json) as { format?: string; files?: { relativePath: string; blobId: string }[] } : null;
        if (content?.format !== "project") continue;
        for (const file of content.files ?? []) {
          const blob = stmt(db, "SELECT mime_type, size_bytes FROM production_blobs WHERE id=? AND owner_id=?")
            .get(file.blobId, ownerId) as { mime_type: string; size_bytes: number } | undefined;
          if (blob) projectFiles.push({ project: { artifactId: projectRef.artifactId, revisionId: projectRef.revisionId },
            relativePath: file.relativePath, mimeType: blob.mime_type, blobId: file.blobId, sizeBytes: blob.size_bytes });
        }
      }
    }
    return {
      video: { artifactId: subject.artifactId, revisionId: subject.revisionId },
      ...(media.format === "media" && media.durationMs != null ? { durationMs: media.durationMs } : {}),
      workId: row.work_id, conversationId: row.conversation_id, title: artifact.title,
      finalizedAt: row.created_at, plan, content, originMessageId, narrationText, ...(audioSummary ? { audioSummary } : {}),
      project: modernBinding?.projectRevision ?? null,
      projectFiles,
      materials,
      reviewSources: modernBinding?.reviewInputs ?? [],
      provenanceStatus: modernBinding ? "recorded" : "not_recorded",
    };
  }

  private artifactPage(ownerId: string, conversationId: string, cursor: string | undefined, pageSize: number, preloadedWatermark?: number) {
    void ownerId;
    const decoded = cursor === undefined ? undefined : decodeListCursor(cursor, conversationId, "artifacts");
    const fetched = listArtifactRows(this.options.db, conversationId, pageSize + 1, decoded?.p);
    const rows = fetched.slice(0, pageSize);
    const watermark = decoded !== undefined ? decoded.w : (preloadedWatermark ?? maxEventSeq(this.options.db, conversationId));
    return {
      items: withStandaloneApprovals(this.options.db, rows.map(rowToArtifactHead)),
      nextCursor: pageCursor(fetched, pageSize, { v: 1, c: conversationId, k: "artifacts", w: watermark }),
      watermark: encodeEventCursor(conversationId, watermark),
    };
  }

  private proposalPage(ownerId: string, conversationId: string, cursor: string | undefined, pageSize: number, preloadedWatermark?: number): ProposalPage {
    void ownerId;
    const decoded = cursor === undefined ? undefined : decodeListCursor(cursor, conversationId, "proposals");
    const fetched = listProposalRows(this.options.db, conversationId, pageSize + 1, decoded?.p);
    const rows = fetched.slice(0, pageSize);
    const watermark = decoded !== undefined ? decoded.w : (preloadedWatermark ?? maxEventSeq(this.options.db, conversationId));
    const catalog = rows.length ? this.options.catalog() : undefined;
    const now = rows.length ? this.options.clock() : undefined;
    const parsed = rows.map(row => ({ row, spec: JSON.parse(row.spec_json) as ProductionSpec }));
    const audioRunIds: string[] = [];
    for (const { row, spec } of parsed) {
      const finalOp = spec.operations.find(op => op.operationId === spec.finalOutput.operationId);
      if (finalOp?.kind === "render" && finalOp.parameters.assembly === "mixed_concat" && row.accepted_run_id) {
        audioRunIds.push(row.accepted_run_id);
      }
    }
    const runOrderById = new Map<string, number>();
    if (audioRunIds.length > 0) {
      for (const entry of stmt(this.options.db, "SELECT id, rowid AS ordinal FROM production_runs WHERE id IN (SELECT value FROM json_each(?))")
        .all(JSON.stringify([...new Set(audioRunIds)])) as { id: string; ordinal: number }[]) {
        runOrderById.set(entry.id, entry.ordinal);
      }
    }
    const autoEditByProposalId = batchReadProposalAutoEditDetails(
      this.options.db,
      parsed.map(({ row }) => ({ id: row.id, state: row.state })),
    );
    const items = parsed.map(({ row, spec }) => {
      const finalOp = spec.operations.find(op => op.operationId === spec.finalOutput.operationId);
      let audioSummary: Proposal["audioSummary"];
      if (finalOp?.kind === "render" && finalOp.parameters.assembly === "mixed_concat") {
        let runOrder = Number.MAX_SAFE_INTEGER;
        if (row.accepted_run_id) {
          const ordinal = runOrderById.get(row.accepted_run_id);
          if (ordinal === undefined) throw new Error(`Missing production_run ${row.accepted_run_id} for proposal ${row.id}`);
          runOrder = ordinal;
        }
        audioSummary = productionAudioFacts(this.options.db, spec, runOrder).audioSummary;
      }
      const blocker = catalog && row.state === "ready"
        ? acceptanceBlockerFor(this.options.db, row.owner_id, row, catalog, now)
        : null;
      return projectProposal(row, spec, audioSummary, blocker, autoEditByProposalId.get(row.id));
    });
    return {
      items,
      nextCursor: pageCursor(fetched, pageSize, { v: 1, c: conversationId, k: "proposals", w: watermark }),
      watermark: encodeEventCursor(conversationId, watermark),
    };
  }

  private runPage(conversationId: string, cursor: string | undefined, limit: number, preloadedWatermark?: number): RunPage {
    const decoded = cursor === undefined ? undefined : decodeListCursor(cursor, conversationId, "runs");
    const before = decoded?.p;
    const rows = (before === undefined
      ? stmt(this.options.db, "SELECT rowid AS _rowid, * FROM production_runs WHERE conversation_id=? ORDER BY created_seq DESC LIMIT ?").all(conversationId, limit + 1)
      : stmt(this.options.db, "SELECT rowid AS _rowid, * FROM production_runs WHERE conversation_id=? AND created_seq<? ORDER BY created_seq DESC LIMIT ?").all(conversationId, before, limit + 1)) as (RunRow & { _rowid: number })[];
    const watermark = decoded !== undefined ? decoded.w : (preloadedWatermark ?? maxEventSeq(this.options.db, conversationId));
    return {
      items: batchToRuns(this.options.db, rows.slice(0, limit)),
      nextCursor: pageCursor(rows, limit, { v: 1, c: conversationId, k: "runs", w: watermark }),
      watermark: encodeEventCursor(conversationId, watermark),
    };
  }

  // works 页位置是插入序 rowid（表没有 created_seq），游标单独构造；watermark 语义与其他集合一致。
  private workPage(conversationId: string, cursor: string | undefined, limit: number, preloadedWatermark?: number): WorkPage {
    const decoded = cursor === undefined ? undefined : decodeListCursor(cursor, conversationId, "works");
    const watermark = decoded !== undefined ? decoded.w : (preloadedWatermark ?? maxEventSeq(this.options.db, conversationId));
    const { rows, nextBeforeRowid } = listWorkPageRows(this.options.db, conversationId, limit, decoded?.p);
    return {
      items: batchWorkProjections(this.options.db, rows),
      nextCursor: nextBeforeRowid === null ? null : encodeListCursor({ v: 1, c: conversationId, k: "works", p: nextBeforeRowid, w: watermark }),
      watermark: encodeEventCursor(conversationId, watermark),
    };
  }

  // —— 发送 / 停止 ——

  sendMessage(ownerId: string, conversationId: string, input: MessageInput, replayOnly = false): Promise<SendResult> | SendResult {
    const result = this.receiveMessage(ownerId, conversationId, input, replayOnly);
    if (!("lookup" in result)) return result;
    // 目录 I/O 期间不持有 SQLite 事务。重新进入完整接收门，包括回执、归属、限额和当前连接检查。
    return result.lookup().then(checked => {
      const next = this.receiveMessage(ownerId, conversationId, input, replayOnly, checked);
      if ("lookup" in next) throw new AgentError("STALE_REVISION", "型号选择已变化，请重新发送。");
      return next;
    });
  }

  private refreshRequestReceiptState(ownerId: string, receipt: RequestReceipt): RequestReceipt {
    // 已有回执仅用于定位 requestId，返回状态始终以当前 requests 实态为准，不回放过期的 queued 快照。
    const live = getRequestRow(this.options.db, ownerId, receipt.requestId);
    return { ...receipt, state: live?.state ?? receipt.state, replayed: true };
  }

  private shouldRefreshReplayState(input: MessageInput): boolean {
    if (input.reviewContext?.intent === "continue") return true;
    const confirmation = input.reviewConfirmation;
    return Boolean(confirmation && !("kind" in confirmation) && confirmation.action === "approve_and_continue");
  }

  private messageReplay(ownerId: string, conversationId: string, input: MessageInput): RequestReceipt | null {
    const replay = checkCommandReceipt<RequestReceipt>(this.options.db, {
      ownerId, operation: "sendMessage", targetId: conversationId, commandId: input.commandId,
    }, input);
    if (replay.kind !== "replay") return null;
    // 普通消息与非继续场景幂等重放保留原受理快照（仅标 replayed: true），符合崩溃恢复重放契约；
    // 继续制作请求重放核实当前 requests 实态，避免把已结束请求回放为过时的 queued。
    return this.shouldRefreshReplayState(input)
      ? this.refreshRequestReceiptState(ownerId, replay.receipt)
      : { ...replay.receipt, replayed: true };
  }

  // 只读核对某条 sendMessage 命令是否已受理及当前最新状态；严格按账号、会话、操作与命令 ID 隔离，绝不创建请求或写入回执。
  readMessageCommandReceipt(ownerId: string, conversationId: string, commandId: string): RequestReceipt {
    requireActiveConversation(this.options.db, ownerId, conversationId);
    if (!validatorFor("Id")(commandId).ok) throw new AgentError("INVALID_INPUT", "命令 ID 格式无效。");
    const found = lookupCommandReceipt<RequestReceipt>(this.options.db, {
      ownerId, operation: "sendMessage", targetId: conversationId, commandId,
    });
    if (found.kind !== "accepted") throw new AgentError("NOT_FOUND", "尚未查到该命令的受理记录。");
    return this.refreshRequestReceiptState(ownerId, found.receipt);
  }

  private receiveMessage(ownerId: string, conversationId: string, input: MessageInput, replayOnly: boolean, checked?: AccountCheck):
    Promise<SendResult> | SendResult | PendingAccountCheck {
    const verdict = validatorFor("MessageInput")(input);
    if (!verdict.ok) throw new AgentError("INVALID_INPUT", verdict.message);
    requireActiveConversation(this.options.db, ownerId, conversationId);

    const replay = this.messageReplay(ownerId, conversationId, input);
    if (replay) return { status: 202, receipt: replay };
    if (replayOnly) throw new AgentError("STALE_REVISION", "工作台已更新。请刷新页面后继续，草稿仍然保留。", { retryAction: "reload" });

    // 消息明确指向的组审阅上下文（C2/F05）：与确认/提案/目标的互斥已由 MessageInput 契约
    // 在上方校验一次；普通组上下文不要求修订；明确继续必须绑定准确 itemId/source（旧版无来源新请求仅允许上方合法重放，绝不无条件派发模型）。
    if (input.reviewContext) {
      if (input.reviewContext.supersedesCommandId && input.reviewContext.supersedesCommandId === input.commandId) {
        throw new AgentError("INVALID_INPUT", "取代的旧命令 ID 不能与当前命令相同。");
      }
      if (input.reviewContext.intent === "continue") {
        if (!isSourceBoundContinueContext(input.reviewContext)) {
          throw new AgentError("STALE_REVISION", "该继续请求缺少准确版本来源（旧版页面或旧缓存），不能直接发起制作；请刷新页面核对当前版本后再继续。", {
            retryAction: "reload",
          });
        }
        verifyBoundContinueSource(this.options.db, { ownerId, conversationId }, input.reviewContext);
      } else {
        const work = requireWork(this.options.db, ownerId, conversationId, input.reviewContext.workId);
        if (!parseCreationState(work).groups.some(group => group.id === input.reviewContext!.groupId)) {
          throw new AgentError("INVALID_INPUT", "消息指向的审阅组不存在。");
        }
      }
    }

    // 组审阅认可来自按钮的真实动作，先于普通发送；纯认可不需要文本模型，也不受技能刷新影响。
    if (input.reviewConfirmation) return this.sendReviewConfirmation(ownerId, conversationId, input, checked);

    if (this.options.skillPackages?.mutation || this.options.skillPackages?.refreshing) throw new AgentError("RUN_BUSY", "正在管理或读取 Skill，请完成后再发送；输入内容已保留。", { retryAction: "wait" });

    if (input.proposalRef) {
      const referenced = this.visibleProposal(ownerId, input.proposalRef);
      if (referenced.conversationId !== conversationId) throw new AgentError("NOT_FOUND", "当前会话中没有这个提案。");
      if (isExactConfirmation(input.text)) {
        if (!this.options.production) throw new AgentError("CAPABILITY_UNAVAILABLE", "制作能力尚未接入，暂不能受理确认；提案保留，可以先继续讨论。");
        return { status: 202, receipt: this.options.production.acceptMessage(ownerId, conversationId, input) };
      }
    }

    if (input.mode === "steer") {
      return this.sendSteer(ownerId, conversationId, input);
    }
    return this.sendNew(ownerId, conversationId, input, checked);
  }

  // 组审阅认可（按钮）：认可在接收事务里直接记录，不进 Pi；只有“认可并继续”排一次现有队列请求，
  // 让助手基于认可后的事实继续后续组工作。失败整体回滚，不留半份认可或队列。
  private sendReviewConfirmation(ownerId: string, conversationId: string, input: MessageInput, checked?: AccountCheck): SendResult | PendingAccountCheck {
    const confirmation = input.reviewConfirmation!;
    const queues = confirmation.action === "approve_and_continue";
    if (queues && (this.options.skillPackages?.mutation || this.options.skillPackages?.refreshing)) {
      throw new AgentError("RUN_BUSY", "正在管理或读取 Skill，请完成后再发送；输入内容已保留。", { retryAction: "wait" });
    }
    if (queues) this.options.skillPackages?.resources();
    const receipt = this.options.db.transaction(() => {
      requireActiveConversation(this.options.db, ownerId, conversationId);
      const replay = this.messageReplay(ownerId, conversationId, input);
      if (replay) return replay;
      if (queues && !("kind" in confirmation)) {
        const pending = pendingReviewRequest(this.options.db, ownerId, conversationId, confirmation.workId, confirmation.groupId);
        if (pending) {
          const original = getMessageRow(this.options.db, ownerId, pending.message_id)!;
          if (canonicalJson(JSON.parse(original.review_confirmation_json ?? "null")) !== canonicalJson(confirmation)) {
            throw new AgentError("RUN_BUSY", "这一组已经在继续处理。新稿可以先单独认可，等待当前请求完成后再继续。", { retryAction: "wait", requestId: pending.id });
          }
          const result = requestReceipt(pending, true);
          storeCommandReceipt(this.options.db, this.options.clock(), { ownerId, operation: "sendMessage", targetId: conversationId, commandId: input.commandId }, input, result);
          return result;
        }
      }
      if (queues && pendingRequestCount(this.options.db, conversationId) >= QUEUE_LIMIT) {
        throw new AgentError("QUEUE_FULL", "本会话待处理消息已达上限，请等待当前回合完成。");
      }
      if (queues && input.skillId && !this.options.skills().some(skill => skill.id === input.skillId)) {
        throw new AgentError("INVALID_INPUT", "未安装这个技能。");
      }
      // 文本模型只在排 Pi 请求时需要；纯认可即使没有可用文本模型也能完成。
      const selected = queues ? selectChatModel(this.options, ownerId, conversationId, input, checked) : null;
      if (selected && "lookup" in selected) return selected;
      const binding = selected?.binding ?? null;
      if (queues && !binding) throw new AgentError("CAPABILITY_UNAVAILABLE", "尚未配置可用的文本模型，暂不能继续后续工作；认可未写入。");
      const now = this.options.clock(), requestId = newAgentId("req"), messageId = newAgentId("msg");
      const references: MessageReferences = {
        ...emptyReferences(),
        artifacts: "kind" in confirmation
          ? [confirmation.kind === "standalone_artifact"
            ? { artifactId: confirmation.artifactId, revisionId: confirmation.revisionId } : confirmation.source]
          : confirmation.items.flatMap(item => item.source.kind === "artifact_revision"
            ? [{ artifactId: item.source.artifactId, revisionId: item.source.revisionId }] : []),
      };
      insertMessage(this.options.db, now, {
        id: messageId, conversationId, ownerId, requestId, role: "user", kind: "chat",
        state: queues ? "queued" : "completed", text: input.text,
        target: null,
        createdSeq: nextSeq(this.options.db, "messages", conversationId), references,
        reviewConfirmation: confirmation,
      });
      insertQueuedRequest(this.options.db, now, {
        id: requestId, conversationId, ownerId, commandId: input.commandId, text: input.text,
        target: null, skillId: queues ? input.skillId : null, modelId: binding?.modelId ?? null,
        queueSeq: nextQueueSeq(this.options.db, conversationId), messageId,
        ...(input.mediaOutboundPolicy !== undefined ? { mediaOutboundPolicy: input.mediaOutboundPolicy } : {}),
      });
      if (binding) {
        stmt(this.options.db, "UPDATE requests SET model_binding_json=? WHERE id=?").run(canonicalJson(binding), requestId);
        if (selected?.routing) {
          saveRequestFailoverPlan(this.options.db, now, {
            requestId, ownerId, conversationId, binding, routing: selected.routing,
          });
        }
      } else stmt(this.options.db, "UPDATE requests SET state='completed', delivery_closed=1 WHERE id=?").run(requestId);
      const scope = { ownerId, conversationId }, origin = { kind: "user_message" as const, messageId };
      if ("kind" in confirmation) {
        if (confirmation.kind === "adopt_preview") adoptPreview(this.options.db, now, scope, confirmation, origin);
        else recordReviewConfirmation(this.options.db, now, scope, confirmation, origin);
      } else recordReviewConfirmation(this.options.db, now, scope, confirmation, origin);
      const row = getRequestRow(this.options.db, ownerId, requestId)!;
      const result = requestReceipt(row, false);
      storeCommandReceipt(this.options.db, now, {
        ownerId, operation: "sendMessage", targetId: conversationId, commandId: input.commandId,
      }, input, result);
      touchConversation(this.options.db, now, conversationId);
      return result;
    }).immediate();
    if ("lookup" in receipt) return receipt;
    if (receipt.replayed) return { status: 202, receipt };
    this.options.hub.notifyCommitted(conversationId);
    if (queues) this.options.registry.kick(conversationId);
    return { status: 202, receipt };
  }

  private sendNew(ownerId: string, conversationId: string, input: MessageInput, checked?: AccountCheck): SendResult | PendingAccountCheck {
    this.options.skillPackages?.resources();
    // G4-2：作品库选材的入口验证在事务外完成（对冻结工程修订与 blob 行的读取，publishProject 同模式）。
    const libraryPlan = input.librarySelections?.length ? this.planLibrarySelections(ownerId, input.librarySelections) : null;
    const receipt = this.options.db.transaction(() => {
      const conversation = requireActiveConversation(this.options.db, ownerId, conversationId);
      const replay = this.messageReplay(ownerId, conversationId, input);
      if (replay) return replay;
      if (input.reviewContext?.intent === "continue") {
        const supersedesId = input.reviewContext.supersedesCommandId;
        if (supersedesId) {
          if (supersedesId === input.commandId) {
            throw new AgentError("INVALID_INPUT", "取代的旧命令 ID 不能与当前命令相同。");
          }
          const prior = lookupCommandReceipt<RequestReceipt>(this.options.db, {
            ownerId, operation: "sendMessage", targetId: conversationId, commandId: supersedesId,
          });
          if (prior.kind === "accepted") {
            // 防止竞态双受理：在客户端只读核对之后、本次提交之前旧继续命令刚好到达并受理。
            throw new AgentError("RUN_BUSY", "上次继续请求已经受理，未重复发起新版继续；请先查看上次进度。", {
              retryAction: "wait",
              requestId: prior.receipt.requestId,
            });
          }
        }
        if (!isSourceBoundContinueContext(input.reviewContext)) {
          throw new AgentError("STALE_REVISION", "该继续请求缺少准确版本来源（旧版页面或旧缓存），不能直接发起制作；请刷新页面核对当前版本后再继续。", {
            retryAction: "reload",
          });
        }
        const bound = verifyBoundContinueSource(this.options.db, { ownerId, conversationId }, input.reviewContext);
        const pending = pendingReviewRequest(this.options.db, ownerId, conversationId, bound.workId, bound.groupId);
        if (pending) {
          const original = getMessageRow(this.options.db, ownerId, pending.message_id);
          const originalContext = original?.review_context_json ? JSON.parse(original.review_context_json) as ReviewContext : null;
          const sameSourceContinue = Boolean(
            original
            && !original.review_confirmation_json
            && isSourceBoundContinueContext(originalContext)
            && originalContext.workId === bound.workId
            && originalContext.groupId === bound.groupId
            && originalContext.itemId === bound.itemId
            && canonicalJson(originalContext.source) === canonicalJson(input.reviewContext.source),
          );
          if (!sameSourceContinue) {
            // 异版或不同动作在途时绝不合并，也不保存指向旧请求的新命令回执。
            throw new AgentError("RUN_BUSY", "这一组已有另一项或另一版继续请求正在处理，请先查看当前进度，待完成后再按新版继续。", {
              retryAction: "wait",
              requestId: pending.id,
            });
          }
          const result = requestReceipt(pending, true);
          const now = this.options.clock();
          storeCommandReceipt(this.options.db, now, { ownerId, operation: "sendMessage", targetId: conversationId, commandId: input.commandId }, input, result);
          if (supersedesId) {
            storeSupersededCommand(this.options.db, now, {
              ownerId, operation: "sendMessage", targetId: conversationId, commandId: supersedesId,
            }, { supersededByCommandId: input.commandId, supersededByRequestId: pending.id });
          }
          return result;
        }
      }
      if (input.target) this.requireTarget(ownerId, conversationId, input.target);
      if (input.skillId && !this.options.skills().some(skill => skill.id === input.skillId)) {
        throw new AgentError("INVALID_INPUT", "未安装这个技能。");
      }
      const selected = selectChatModel(this.options, ownerId, conversationId, input, checked);
      const local = "lookup" in selected ? selected.local : selected.reply !== null;
      if (!local && pendingRequestCount(this.options.db, conversationId) >= QUEUE_LIMIT) {
        throw new AgentError("QUEUE_FULL", "本会话待处理消息已达上限，请等待当前回合完成。");
      }
      if ("lookup" in selected) return selected;
      const { binding, reply } = selected;
      if (!binding && !reply) throw new AgentError("CAPABILITY_UNAVAILABLE", "尚未配置可用的文本模型，请先配置后发送。");
      const references: MessageReferences = input.proposalRef
        ? { ...emptyReferences(), proposalIds: [input.proposalRef.proposalId] }
        : emptyReferences();
      const now = this.options.clock();
      const requestId = newAgentId("req");
      const messageId = newAgentId("msg");
      // 物化只读原修订/工程清单建立当前会话新副本，不写原会话 artifact head（§6）。
      const uploads = input.uploads?.length ? resolveUploads(this.options.db, ownerId, conversationId, input.uploads) : [];
      if ((input.librarySelections?.length ?? 0) + uploads.length > 24) throw new AgentError("INVALID_INPUT", "每条消息最多携带 24 份素材。");
      references.artifacts.push(...uploads.map(upload => upload.source));
      if (libraryPlan) references.artifacts.push(...this.materializeLibrarySelections(ownerId, conversationId, now, requestId, libraryPlan));
      if (isSourceBoundContinueContext(input.reviewContext) && input.reviewContext.source.kind === "artifact_revision") {
        const ref = { artifactId: input.reviewContext.source.artifactId, revisionId: input.reviewContext.source.revisionId };
        if (!references.artifacts.some(item => item.artifactId === ref.artifactId && item.revisionId === ref.revisionId)) {
          references.artifacts.push(ref);
        }
      }
      insertMessage(this.options.db, now, {
        id: messageId, conversationId, ownerId, requestId,
        role: "user", kind: "chat", state: reply ? "completed" : "queued", text: input.text, target: input.target,
        createdSeq: nextSeq(this.options.db, "messages", conversationId), references,
        ...(uploads.length ? { uploads } : {}),
        ...(input.librarySelections?.length ? { librarySelections: input.librarySelections } : {}),
        reviewContext: input.reviewContext ?? null,
      });
      insertQueuedRequest(this.options.db, now, {
        id: requestId, conversationId, ownerId, commandId: input.commandId, text: input.text,
        target: input.target, skillId: input.skillId, modelId: binding?.modelId ?? null,
        queueSeq: nextQueueSeq(this.options.db, conversationId),
        messageId,
        ...(input.mediaOutboundPolicy !== undefined ? { mediaOutboundPolicy: input.mediaOutboundPolicy } : {}),
      });
      if (binding) {
        stmt(this.options.db, "UPDATE requests SET model_binding_json=? WHERE id=?").run(canonicalJson(binding), requestId);
        if (selected.routing) {
          saveRequestFailoverPlan(this.options.db, now, {
            requestId, ownerId, conversationId, binding, routing: selected.routing,
          });
        }
      } else stmt(this.options.db, "UPDATE requests SET state='completed', delivery_closed=1 WHERE id=?").run(requestId);
      const row = getRequestRow(this.options.db, ownerId, requestId)!;
      if (reply) saveAssistantMessage(this.options.db, now, row, reply, "completed");
      const receipt = requestReceipt(row, false);
      storeCommandReceipt(this.options.db, now, {
        ownerId, operation: "sendMessage", targetId: conversationId, commandId: input.commandId,
      }, input, receipt);
      if (input.reviewContext?.supersedesCommandId) {
        // 与本次受理同事务封死迟到的旧继续命令，即使后续换回原状态或新请求已完成也绝不再受理旧命令。
        storeSupersededCommand(this.options.db, now, {
          ownerId, operation: "sendMessage", targetId: conversationId, commandId: input.reviewContext.supersedesCommandId,
        }, { supersededByCommandId: input.commandId, supersededByRequestId: requestId });
      }
      if (conversation.title === "新的会话" && nameUntitledConversation(this.options.db, ownerId, conversationId, input.text)) {
        // 首条文字和上传一样，必须让已订阅的页面看到新标题，不能依赖快照恰好后到。
        stmt(this.options.db, "UPDATE conversations SET revision=revision+1, updated_at=? WHERE id=?").run(now, conversationId);
        insertEvent(this.options.db, now, { ownerId, conversationId, kind: "conversation.changed", entityId: conversationId,
          entityVersion: conversation.revision + 1 });
      } else {
        touchConversation(this.options.db, now, conversationId);
      }
      return receipt;
    }).immediate();
    if ("lookup" in receipt) return receipt;
    if (receipt.replayed) return { status: 202, receipt };
    // 发送事务已提交、响应尚未返回——F7 发送重放窗口。
    this.crashPoint("after-send-commit");
    this.options.hub.notifyCommitted(conversationId);
    if (receipt.state === "queued") this.options.registry.kick(conversationId);
    return { status: 202, receipt };
  }

  // G4-2 入口验证：所选视频必须是本 owner 名下真实 finalize_video 认可的准确修订，
  // 所选素材/工程文件必须落在该定稿当时冻结的留存清单（modernBinding）里。
  // 只授权本次明确引用进入当前对话；同 owner 其他会话不因此默认可读。
  private planLibrarySelections(ownerId: string, selections: readonly LibrarySelection[]): { kind: string; title: string; content: ArtifactRevision["content"] }[] {
    const db = this.options.db;
    const blobs = this.options.blobs ?? this.options.production?.blobs;
    const items: { kind: string; title: string; content: ArtifactRevision["content"] }[] = [];
    for (const selection of selections) {
      if ("kind" in selection) {
        items.push(verifyLibraryAssetSelection(db, blobs, ownerId, selection.ref));
        continue;
      }
      const videoArtifact = getArtifactRow(db, ownerId, selection.sourceVideo.artifactId);
      if (!videoArtifact) throw new AgentError("NOT_FOUND", "没有找到这件作品库视频。");
      const confirmed = stmt(db, `
        SELECT 1 AS ok FROM (
          SELECT subject_json FROM work_review_confirmations WHERE owner_id=? AND action='finalize_video'
          UNION ALL
          SELECT subject_json FROM work_stage_confirmations WHERE owner_id=? AND action='finalize_video'
        ) WHERE json_extract(subject_json,'$.revisionId')=? AND json_extract(subject_json,'$.artifactId')=?`)
        .get(ownerId, ownerId, selection.sourceVideo.revisionId, selection.sourceVideo.artifactId);
      if (!confirmed) throw new AgentError("INVALID_INPUT", "所选视频还没有定稿入库，不能作为作品库来源。");
      const videoRevision = getRevisionRow(db, selection.sourceVideo.artifactId, selection.sourceVideo.revisionId);
      if (!videoRevision || videoArtifact.kind !== "video") {
        throw new AgentError("INVALID_INPUT", "作品库来源不是有效的视频修订。");
      }
      if (selection.source.kind === "finalized_video") {
        const { content, archivedAt } = this.readRevision(ownerId, videoArtifact.id, videoRevision.id);
        const blobs = this.options.production?.blobs;
        if (archivedAt || content.format !== "media" || !content.mimeType.startsWith("video/") || !blobs) {
          throw new AgentError("INVALID_INPUT", "这版定稿视频当前不可用。");
        }
        const blob = blobs.get(ownerId, content.blobId);
        blobs.verify(blob);
        if (blob.mime_type !== content.mimeType) throw new AgentError("INVALID_INPUT", "定稿与视频文件不一致。");
        items.push({ kind: "video", title: `${videoArtifact.title}（定稿 v${videoRevision.revision_number}）`,
          content: { format: "media", blobId: blob.id, mimeType: content.mimeType, durationMs: content.durationMs,
            ...(content.sources ? { sources: content.sources } : {}) } });
        continue;
      }
      const retained = retainedVideoMaterials(db, ownerId, selection.sourceVideo);
      const picked = selection.source;
      if (picked.kind === "artifact_revision") {
        const source = retained.materials.map(item => item.source).find(item => !("kind" in item)
          && item.artifactId === picked.artifactId && item.revisionId === picked.revisionId);
        if (!source || "kind" in source) throw new AgentError("INVALID_INPUT", "所选素材不在定稿当时的留存清单里。");
        const artifact = getArtifactRow(db, ownerId, source.artifactId);
        const revision = getRevisionRow(db, source.artifactId, source.revisionId);
        if (!artifact || !revision) throw new AgentError("INVALID_INPUT", "所选素材修订已不存在。");
        items.push({ kind: artifact.kind, title: `${artifact.title}（作品库引用）`, content: JSON.parse(revision.content_json) });
      } else if (picked.kind === "run_input") {
        const material = retained.materials.find(item => "kind" in item.source && item.source.kind === "run_input"
          && item.source.runId === picked.runId && item.source.operationId === picked.operationId
          && item.source.inputIndex === picked.inputIndex && item.source.blobId === picked.blobId);
        if (!material) throw new AgentError("INVALID_INPUT", "所选原始素材不在这版成片实际采用的输入里。");
        if (!this.options.production) throw new AgentError("CAPABILITY_UNAVAILABLE", "制作服务未装配，暂时无法引用原始素材。");
        const blob = this.options.production.blobs.get(ownerId, picked.blobId);
        if (blob.mime_type !== "video/mp4" && blob.mime_type !== "video/webm" && blob.mime_type !== "video/quicktime" && blob.mime_type !== "image/png"
          && blob.mime_type !== "image/jpeg" && blob.mime_type !== "audio/mpeg" && blob.mime_type !== "audio/wav") {
          throw new AgentError("INVALID_INPUT", "所选原始素材不是可复用媒体。");
        }
        items.push({ kind: material.kind, title: `${material.label}（作品库引用）`, content: {
          format: "media", blobId: blob.id, mimeType: blob.mime_type, durationMs: blob.duration_ms,
          ...(material.provenance.length ? { sources: material.provenance } : {}),
        } });
      } else {
        // §11.7 来源3：多工程合成的定稿允许引用来源链上任一封存工程；同名 relativePath 按所选工程区分。
        const project = retained.projects.find(ref => ref.artifactId === picked.project.artifactId && ref.revisionId === picked.project.revisionId);
        if (!project) {
          throw new AgentError("INVALID_INPUT", "所选文件不在定稿封存工程里。");
        }
        const revision = getRevisionRow(db, project.artifactId, project.revisionId);
        const content = revision ? JSON.parse(revision.content_json) as { format?: string; files?: { relativePath: string; blobId: string }[] } : null;
        const file = content?.format === "project" ? content.files?.find(item => item.relativePath === picked.relativePath) : undefined;
        if (!file) throw new AgentError("INVALID_INPUT", "所选文件不在定稿封存工程清单里。");
        const blob = stmt(db, "SELECT digest, mime_type, duration_ms FROM production_blobs WHERE id=? AND owner_id=?")
          .get(file.blobId, ownerId) as { digest: string; mime_type: string; duration_ms: number | null } | undefined;
        if (!blob) throw new AgentError("INVALID_INPUT", "所选工程文件已不存在。");
        if (blob.mime_type === "video/mp4" || blob.mime_type === "video/webm" || blob.mime_type === "video/quicktime" || blob.mime_type === "image/png"
          || blob.mime_type === "image/jpeg" || blob.mime_type === "audio/mpeg" || blob.mime_type === "audio/wav") {
          // 媒体工程文件只共享 blob、不复制字节；物化修订自动登记 revision_blob_links。
          items.push({ kind: blob.mime_type.split("/")[0]!, title: `${picked.relativePath}（作品库引用）`,
            content: { format: "media", blobId: file.blobId, mimeType: blob.mime_type, durationMs: blob.duration_ms } });
        } else {
          // §11.7 来源5：其余工程文件一律保留原字节共享 blob、原相对路径与登记 MIME 的文件卡，
          // 不再默认 utf8 转文稿；字体、模型、压缩包等二进制由 read_artifact/客户端如实呈现或下载。
          items.push({ kind: "file", title: `${picked.relativePath}（作品库引用）`,
            content: { format: "file", blobId: file.blobId, mimeType: blob.mime_type, path: picked.relativePath } });
        }
      }
    }
    return items;
  }

  // G4-2 物化：把已验证的选材在当前会话建立新 artifact 修订（原素材只读引用或新副本派生），
  // 返回填入消息 references 的准确修订引用；不修改原会话任何 artifact head。
  private materializeLibrarySelections(
    ownerId: string, conversationId: string, now: string, requestId: string,
    plan: readonly { kind: string; title: string; content: ArtifactRevision["content"] }[],
  ): MessageReferences["artifacts"] {
    const refs: MessageReferences["artifacts"] = [];
    for (const item of plan) {
      const artifactId = newAgentId("art");
      stmt(this.options.db,
        `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, NULL, 0, ?, ?, ?)`,
      ).run(artifactId, conversationId, ownerId, item.title, item.kind,
        nextSeq(this.options.db, "artifacts", conversationId), now, now);
      const revision = insertRevision(this.options.db, now, getArtifactRow(this.options.db, ownerId, artifactId)!, null,
        { title: item.title, kind: item.kind, content: item.content }, requestId, "library_import");
      insertEvent(this.options.db, now, { ownerId, conversationId, kind: "artifact.delivered", entityId: artifactId,
        entityVersion: revision.revision_number, notification: "new_output" });
      refs.push({ artifactId, revisionId: revision.id });
    }
    return refs;
  }

  private async sendSteer(ownerId: string, conversationId: string, input: MessageInput): Promise<{ status: 202; receipt: RequestReceipt }> {
    const requestId = input.steerRequestId!;
    const key = { ownerId, operation: "sendMessage", targetId: conversationId, commandId: input.commandId };
    const checkReplay = (): RequestReceipt | null => this.messageReplay(ownerId, conversationId, input);
    const requireRunning = () => {
      requireActiveConversation(this.options.db, ownerId, conversationId);
      const row = getRequestRow(this.options.db, ownerId, requestId);
      if (!row || row.conversation_id !== conversationId) throw new AgentError("NOT_FOUND", "没有找到这个请求。");
      if (row.state !== "running" || row.stop_requested) throw new AgentError("REQUEST_NOT_RUNNING", "请求已结束，steer 必须绑定正在运行的回合。");
      if (input.target && (!row.target_json || !sameTarget(JSON.parse(row.target_json) as Target, input.target))) {
        throw new AgentError("TARGET_SCOPE_MISMATCH", "steer 不能改变请求绑定的目标。");
      }
      return row;
    };
    try {
      requireRunning();
    } catch (error) {
      if (error instanceof AgentError && error.code === "REQUEST_NOT_RUNNING") {
        const replayed = checkReplay();
        if (replayed) return { status: 202, receipt: replayed };
      }
      throw error;
    }

    const runner = this.options.registry.for(conversationId);
    let receipt: RequestReceipt | undefined;
    const applied = await runner.steerActive(requestId, input.commandId, input.text, () => {
      receipt = this.options.db.transaction(() => {
        const request = requireRunning();
        const now = this.options.clock();
        const messageId = newAgentId("msg");
        insertMessage(this.options.db, now, {
          id: messageId, conversationId, ownerId, requestId,
          role: "user", kind: "chat", state: "running", text: input.text, target: input.target,
          createdSeq: nextSeq(this.options.db, "messages", conversationId), references: emptyReferences(),
          reviewContext: input.reviewContext ?? null,
          ...(input.mediaOutboundPolicy !== undefined ? { mediaOutboundPolicy: input.mediaOutboundPolicy } : {}),
        });
        const refreshed = getRequestRow(this.options.db, ownerId, requestId) ?? request;
        const result = { ...requestReceipt(refreshed, false), messageId };
        storeCommandReceipt(this.options.db, now, key, input, result);
        return result;
      }).immediate();
      return receipt.messageId;
    }, () => {
      const replayed = checkReplay();
      if (!replayed) return false;
      receipt = replayed;
      return true;
    });
    if (applied !== "applied" || !receipt) {
      const replayed = checkReplay();
      if (replayed) return { status: 202, receipt: replayed };
      throw new AgentError("REQUEST_NOT_RUNNING", "请求刚好已结束，干预未生效，请作为新消息发送。");
    }
    this.options.hub.notifyCommitted(conversationId);
    return { status: 202, receipt };
  }

  stopRequest(ownerId: string, requestId: string, input: StopRequest): RequestReceipt {
    const verdict = validatorFor("StopRequest")(input);
    if (!verdict.ok) throw new AgentError("INVALID_INPUT", verdict.message);
    const receipt = this.options.db.transaction(() => {
      const replay = checkCommandReceipt<RequestReceipt>(this.options.db, {
        ownerId, operation: "stopRequest", targetId: requestId, commandId: input.commandId,
      }, input);
      if (replay.kind === "replay") return replay.receipt;
      const row = stmt(this.options.db, "SELECT * FROM requests WHERE id = ? AND owner_id = ?")
        .get(requestId, ownerId) as RequestRow | undefined;
      if (!row) throw new AgentError("NOT_FOUND", "没有找到这个请求。");
      if (row.state !== "queued" && row.state !== "running") {
        throw new AgentError("REQUEST_NOT_RUNNING", "请求已结束，无需停止。");
      }
      const now = this.options.clock();
      markStopRequested(this.options.db, now, requestId);
      if (row.state === "queued") {
        stopQueuedRequest(this.options.db, now, row);
      }
      const fresh = getRequestRow(this.options.db, ownerId, requestId)!;
      const receipt = requestReceipt({ ...fresh, state: "stopped" }, false);
      storeCommandReceipt(this.options.db, now, {
        ownerId, operation: "stopRequest", targetId: requestId, commandId: input.commandId,
      }, input, receipt);
      return receipt;
    })();
    const row = getRequestRow(this.options.db, ownerId, requestId);
    if (row?.state === "running") this.options.registry.for(row.conversation_id).stopIfRunning(requestId);
    if (row) {
      this.options.hub.notifyCommitted(row.conversation_id);
      if (pendingRequestCount(this.options.db, row.conversation_id) > 0) {
        this.options.registry.kick(row.conversation_id);
      }
    }
    return receipt;
  }

  // —— 读取 ——

  readMessage(ownerId: string, messageId: string): Message {
    const row = getMessageRow(this.options.db, ownerId, messageId);
    if (!row) throw new AgentError("NOT_FOUND", "没有找到这条消息。");
    return rowToMessage(row);
  }

  readArtifactHead(ownerId: string, artifactId: string): ArtifactHead {
    const row = getArtifactRow(this.options.db, ownerId, artifactId);
    if (!row || !row.head_revision_id) throw new AgentError("NOT_FOUND", "没有找到这个产物。");
    return withStandaloneApproval(this.options.db, rowToArtifactHead(row));
  }

  readRevision(ownerId: string, artifactId: string, revisionId: string): ArtifactRevision {
    const artifact = getArtifactRow(this.options.db, ownerId, artifactId);
    const revision = artifact ? getRevisionRow(this.options.db, artifactId, revisionId) : undefined;
    if (!artifact || !revision) throw new AgentError("NOT_FOUND", "没有找到这个产物修订。");
    const view = rowToArtifactRevision(revision);
    const ids = view.content.format === "project" ? view.content.files.map(file => file.blobId)
      : view.content.format === "image_set" ? view.content.items.map(item => item.blobId)
      : (view.content.format === "markdown" || view.content.format === "subtitles") ? [] : [view.content.blobId];
    if (ids.length) {
      const archived = stmt(this.options.db, "SELECT max(purged_at) FROM production_blobs WHERE owner_id=? AND id IN (SELECT value FROM json_each(?))")
        .pluck().get(ownerId, JSON.stringify(ids)) as string | null;
      if (archived) view.archivedAt = archived;
    }
    return view;
  }

  // —— 反馈 ——

  addFeedback(ownerId: string, conversationId: string, input: FeedbackInput): { status: 201; receipt: FeedbackReceipt; replayed: boolean } {
    const verdict = validatorFor("FeedbackInput")(input);
    if (!verdict.ok) throw new AgentError("INVALID_INPUT", verdict.message);
    let replayed = false;
    const receipt = this.options.db.transaction(() => {
      requireActiveConversation(this.options.db, ownerId, conversationId);
      const replay = checkCommandReceipt<FeedbackReceipt>(this.options.db, {
        ownerId, operation: "addFeedback", targetId: input.target.artifactId, commandId: input.commandId,
      }, input);
      if (replay.kind === "replay") {
        replayed = true;
        return replay.receipt;
      }
      this.requireTarget(ownerId, conversationId, input.target);
      const now = this.options.clock();
      const messageId = newAgentId("msg");
      // 制作在途时对该事项的意见都属于下一版（与 record_work_feedback 同一判定）；受理依据不拦改稿，
      // 只影响意见归属；无事项关联的散件再看输入锁。
      const note = input.target.workId !== null && workInFlight(this.options.db, input.target.workId)
        || hasProductionLock(this.options.db, input.target.artifactId)
        ? feedbackNote("next_version") : feedbackNote();
      insertMessage(this.options.db, now, {
        id: messageId, conversationId, ownerId, requestId: null,
        role: "user", kind: "feedback", state: "completed", text: input.text, target: input.target,
        createdSeq: nextSeq(this.options.db, "messages", conversationId),
        references: { ...emptyReferences(), artifacts: [{ artifactId: input.target.artifactId, revisionId: input.target.revisionId }] },
        feedback: note,
      });
      const receipt: FeedbackReceipt = {
        target: input.target, workId: null, contentSource: null,
        applied: note.applied, disposition: note.disposition,
        replayed: false, messageId, messageRevision: 1,
      };
      storeCommandReceipt(this.options.db, now, {
        ownerId, operation: "addFeedback", targetId: input.target.artifactId, commandId: input.commandId,
      }, input, receipt);
      return receipt;
    })();
    this.options.hub.notifyCommitted(conversationId);
    return { status: 201, receipt, replayed };
  }

  // —— 提案 ——

  async prepareProposal(ownerId: string, conversationId: string, input: PrepareProposal): Promise<{ status: 201; proposal: Proposal; replayed: boolean }> {
    input = inspectOrStripLegacyLipSync(input, { throwAs: "service" }).value as PrepareProposal;
    const verdict = validatorFor("PrepareProposal")(input);
    if (!verdict.ok) throw new AgentError("INVALID_INPUT", verdict.message);
    requireActiveConversation(this.options.db, ownerId, conversationId);
    const key = { ownerId, operation: "prepareProposal", targetId: conversationId, commandId: input.commandId };
    const prior = checkCommandReceipt<Proposal>(this.options.db, key, input);
    if (prior.kind === "replay") return { status: 201, proposal: prior.receipt, replayed: true };
    requirePaidProduction(input.spec);
    const intent = bindReviewedVideoImages(this.options.db,{ownerId,conversationId},input.spec);
    // 付费前探测：真实 render 目录（任一 assembly 分支）要求已有输入文件可读（事务外执行）。
    let probes: Map<string, RenderFileProbe> | undefined;
    if (intent.operations.some(op => op.kind === "video" && (videoImageSlots(op.parameters).length > 0 || hasFlowSourceVideo(op.parameters))) || this.options.catalog()[RENDER_CATALOG_KEY]?.probeRenderInputs || this.options.catalog()[NARRATED_CATALOG_KEY]?.probeRenderInputs
      || this.options.catalog()[TIMED_NARRATED_CATALOG_KEY]?.probeRenderInputs || this.options.catalog()["render:mixed_concat"]?.probeRenderInputs) {
      if (!this.options.production) throw new AgentError("CAPABILITY_UNAVAILABLE", "本地渲染能力未正确装配，不能准备这份提案。");
      probes = await probeRenderInputs(this.options.db, this.options.production.blobs, { ownerId, conversationId }, intent);
    }
    const flowQuotes = await quoteFlowOperations(this.options.db, { ownerId, conversationId }, intent, this.options.flowClient, this.options.clock, probes);
    const result = this.options.db.transaction(() => {
      const replay = checkCommandReceipt<Proposal>(this.options.db, key, input);
      if (replay.kind === "replay") return { proposal: replay.receipt, replayed: true };
      requireActiveConversation(this.options.db, ownerId, conversationId);
      // HTTP 没有在途 Pi 请求：按纯命令记法预生成一对真实闭合的请求与系统通知作为
      // requestSource 事实（requests.message_id 非空，与 Pi 路径同形），不排队、不进文本模型。
      const now = this.options.clock(), requestId = newAgentId("req"), messageId = newAgentId("msg");
      const { proposal } = applyPrepareProposal(this.options.db, now, {
        ownerId, conversationId,
      }, intent, this.options.catalog(), { requestId, messageId }, probes, input.replacesProposal, undefined, flowQuotes);
      insertMessage(this.options.db, now, {
        id: messageId, conversationId, ownerId, requestId,
        role: "system_notice", kind: "notice", state: "completed",
        text: `已通过接口准备提案“${input.spec.title}”。`,
        target: null, createdSeq: nextSeq(this.options.db, "messages", conversationId),
        references: { ...emptyReferences(), proposalIds: [proposal.id] },
      });
      insertQueuedRequest(this.options.db, now, {
        id: requestId, conversationId, ownerId, commandId: input.commandId, text: "",
        target: null, skillId: null, modelId: null,
        queueSeq: nextQueueSeq(this.options.db, conversationId), messageId,
      });
      stmt(this.options.db, "UPDATE requests SET state='completed', delivery_closed=1 WHERE id=?").run(requestId);
      const payload = rowToProposal(proposal, this.options.db, this.options.catalog(), now);
      storeCommandReceipt(this.options.db, now, key, input, payload);
      touchConversation(this.options.db, now, conversationId);
      return { proposal: payload, replayed: false };
    })();
    this.options.hub.notifyCommitted(conversationId);
    return { status: 201, ...result };
  }

  readProposal(ownerId: string, proposalId: string): Proposal {
    const row = getProposalRow(this.options.db, ownerId, proposalId);
    if (!row) throw new AgentError("NOT_FOUND", "没有找到这个提案。");
    return rowToProposal(row, this.options.db, this.options.catalog(), this.options.clock());
  }

  async rebindProposal(ownerId: string, proposalId: string, input: RebindProposal): Promise<{ proposal: Proposal; replayed: boolean }> {
    const verdict = validatorFor("RebindProposal")(input);
    if (!verdict.ok) throw new AgentError("INVALID_INPUT", verdict.message);
    const existing = getProposalRow(this.options.db, ownerId, proposalId);
    if (!existing) throw new AgentError("NOT_FOUND", "没有找到这个提案。");
    requireActiveConversation(this.options.db, ownerId, existing.conversation_id);
    const key = { ownerId, operation: "rebindProposal", targetId: proposalId, commandId: input.commandId };
    const prior = checkCommandReceipt<Proposal>(this.options.db, key, input);
    if (prior.kind === "replay") return { proposal: prior.receipt, replayed: true };

    if (existing.digest !== input.expectedDigest) {
      throw new AgentError("PROPOSAL_STALE", "提案内容或摘要已更新，请基于最新报价再调整。");
    }
    const catalog = this.options.catalog();
    const nowBeforeQuote = this.options.clock();
    // 事务外前置校验提案状态、过期时间与重复/无效 operationId，避免无效换绑白打真实 Flow UDS。
    const { previous: spec, changeByOpId: rebindChangeByOp } = assertRebindPreconditions(
      this.options.db,
      nowBeforeQuote,
      { ownerId, conversationId: existing.conversation_id },
      existing,
      input.changes,
      catalog,
    );
    let probes: Map<string, RenderFileProbe> | undefined;
    if (
      spec.operations.some(op => op.kind === "video" && (videoImageSlots(op.parameters).length > 0 || hasFlowSourceVideo(op.parameters)))
      || catalog[RENDER_CATALOG_KEY]?.probeRenderInputs
      || catalog[NARRATED_CATALOG_KEY]?.probeRenderInputs
      || catalog[TIMED_NARRATED_CATALOG_KEY]?.probeRenderInputs
      || catalog["render:mixed_concat"]?.probeRenderInputs
    ) {
      const blobs = this.options.production?.blobs ?? this.options.blobs;
      if (blobs) {
        probes = await probeRenderInputs(this.options.db, blobs, { ownerId, conversationId: existing.conversation_id }, spec);
      }
    }
    // 事务外向 Flow UDS 侧车为本次改选为 flow-browser 的操作、以及保留但旧报价已过期的 Flow 操作一并重核实时网页报价。
    const flowOpsToQuote = spec.operations.flatMap(op => {
      if (op.kind !== "video" && op.kind !== "music") return [];
      const change = rebindChangeByOp.get(op.operationId);
      if (change) {
        if (change.model.providerId !== "flow-browser") return [];
        return [op.kind === "video"
          ? { ...op, model: change.model, parameters: reboundFlowVideoParameters(op.model.providerId, op.parameters, change.model) }
          : { ...op, model: change.model }];
      }
      if (op.model.providerId === "flow-browser") {
        const quote = op.externalQuote;
        if (!quote || (quote.expiresAt && quote.expiresAt <= nowBeforeQuote)) return [op];
      }
      return [];
    });
    const flowQuotes = await quoteFlowOperations(
      this.options.db, { ownerId, conversationId: existing.conversation_id },
      { inputSources: spec.inputSources, operations: flowOpsToQuote }, this.options.flowClient, this.options.clock, probes,
    );

    const result = this.options.db.transaction(() => {
      const replay = checkCommandReceipt<Proposal>(this.options.db, key, input);
      if (replay.kind === "replay") return { proposal: replay.receipt, replayed: true };
      const fresh = getProposalRow(this.options.db, ownerId, proposalId);
      if (!fresh) throw new AgentError("NOT_FOUND", "没有找到这个提案。");
      requireActiveConversation(this.options.db, ownerId, fresh.conversation_id);
      if (fresh.digest !== input.expectedDigest) {
        throw new AgentError("PROPOSAL_STALE", "提案内容或摘要已更新，请基于最新报价再调整。");
      }
      const now = this.options.clock();
      const updated = applyRebindProposal(
        this.options.db,
        now,
        { ownerId, conversationId: fresh.conversation_id },
        fresh,
        input.changes,
        this.options.catalog(),
        probes,
        flowQuotes,
      );
      const payload = rowToProposal(updated, this.options.db, this.options.catalog(), now);
      storeCommandReceipt(this.options.db, now, key, input, payload);
      touchConversation(this.options.db, now, fresh.conversation_id);
      return { proposal: payload, replayed: false };
    }).immediate();

    this.options.hub.notifyCommitted(existing.conversation_id);
    return result;
  }

  acceptProposal(ownerId: string, proposalId: string, input: AcceptProposal) {
    const verdict = validatorFor("AcceptProposal")(input);
    if (!verdict.ok) throw new AgentError("INVALID_INPUT", verdict.message);
    if (!getProposalRow(this.options.db, ownerId, proposalId)) {
      throw new AgentError("NOT_FOUND", "没有找到这个提案。");
    }
    if (this.options.production) return this.options.production.accept(ownerId, proposalId, input);
    throw new AgentError("CAPABILITY_UNAVAILABLE", "制作能力尚未接入，暂不能受理这份提案。");
  }

  frozenArchive(owner:string,artifactId:string,revisionId:string,run?:string){
    return frozenArchive(this.options.db,this.mediaService().blobs,owner,{artifactId,revisionId},run);
  }
  editingArchive(owner:string,runId:string,format:string,revisionId?:string){
    return exportTimeline(this.options.db,this.mediaService().blobs,owner,runId,format,revisionId);
  }
  private mediaService() {
    if(!this.options.production) throw new AgentError("CAPABILITY_UNAVAILABLE","媒体制作服务未装配。");
    return this.options.production;
  }

  async createSubtitles(ownerId:string,workId:string,input:CreateSubtitleTrack,signal?:AbortSignal){
    const {db,clock,hub}=this.options;
    const work=getWorkRow(db,ownerId,workId);
    if(work){
      const sourceArtifact=getArtifactRow(db,ownerId,input.source.artifactId);
      if(sourceArtifact && sourceArtifact.conversation_id===work.conversation_id && sourceArtifact.work_id!==null && sourceArtifact.work_id!==workId){
        throw new AgentError("TARGET_SCOPE_MISMATCH","源媒体归属于其他作品，不能跨作品生成或挂载字幕。");
      }
    }
    const receipt=await createSubtitle(db,this.mediaService().blobs,clock,ownerId,workId,input,undefined,signal);
    hub.notifyCommitted(getWorkRow(db,ownerId,workId)!.conversation_id);
    return receipt;
  }

  saveSubtitleRevision(ownerId:string,artifactId:string,input:SaveSubtitleRevision){
    const artifact=getArtifactRow(this.options.db,ownerId,artifactId);
    if(!artifact) throw new AgentError("NOT_FOUND","没有找到字幕稿。");
    const receipt=editSubtitles(this.options.db,this.options.clock,artifact,input);
    this.options.hub.notifyCommitted(artifact.conversation_id);
    return receipt;
  }

  downloadDisposition(ownerId: string, revisionId: string | undefined, format: string): string {
    const fallback = "attachment; filename=frame-" + format;
    if (!revisionId) return fallback;
    const row = stmt(this.options.db, `SELECT coalesce(w.title, a.title) title, r.revision_number revisionNumber, r.id revisionId
      FROM artifact_revisions r JOIN artifacts a ON a.id=r.artifact_id LEFT JOIN works w ON w.id=a.work_id
      WHERE a.owner_id=? AND r.id=?`).get(ownerId, revisionId) as {title:string; revisionNumber:number; revisionId:string} | undefined;
    if (!row) return fallback;
    const fileName = format === "lrc"
      ? revisionFileName(row.title, row, "srt").replace(/\.srt$/u, ".lrc")
      : revisionFileName(row.title, row, format);
    const name = encodeURIComponent(fileName).replace(/['()*]/gu, c => "%" + c.charCodeAt(0).toString(16));
    return fallback + "; filename*=UTF-8''" + name;
  }

  downloadSubtitles(ownerId:string,artifactId:string,revisionId:string,format:string){
    if(format!=="srt" && format!=="vtt" && format!=="lrc") throw new AgentError("INVALID_INPUT","请选择 SRT、WebVTT 或 LRC。");
    const {db}=this.options, revision=this.readRevision(ownerId,artifactId,revisionId);
    if(revision.content.format==="subtitles") return subtitleText(revision.content.cues,format);
    const row=getRevisionRow(db,artifactId,revisionId)!;
    if(revision.content.format!=="media" || !revision.content.subtitles) throw new AgentError("NOT_FOUND","这一版没有字幕轨。");
    if (row.run_id) {
      try {
        return subtitleText(frozenSubtitleCues(db,this.mediaService().blobs,ownerId,row.run_id,revisionId),format);
      } catch (error) {
        if (!revision.content.mimeType.startsWith("audio/")) throw error;
      }
    }
    const trackRef = revision.content.subtitles.track;
    const trackRev = this.readRevision(ownerId, trackRef.artifactId, trackRef.revisionId);
    if (trackRev.content.format !== "subtitles") throw new AgentError("NOT_FOUND", "这一版没有字幕轨。");
    return subtitleText(trackRev.content.cues, format);
  }

  get edits() {
    if (!this.options.edits) throw new AgentError("CAPABILITY_UNAVAILABLE", "当前入口未接入剪辑分析。");
    return this.options.edits;
  }

  remixTimeline(ownerId:string,runId:string,revisionId:string){return readTimeline(this.options.db,this.mediaService().blobs,ownerId,runId,revisionId);}

  async remix(ownerId:string,runId:string,input:RemixCommand){
    validateSubtitleCommand("RemixCommand",input);
    const {db,clock}=this.options,production=this.mediaService();
    const key={ownerId,operation:"remixProposal",targetId:runId,commandId:input.commandId};
    const prior=checkCommandReceipt<LocalCreationReceipt>(db,key,input);
    if(prior.kind==="replay") return prior.receipt;
    const edit=frozenEdit(db,production.blobs,ownerId,runId,input.baseRevisionId);
    if(!edit) throw new AgentError("INVALID_INPUT","这版成片无法微调时间线。");
    const intent=remixIntent(edit,input), conversationId=edit.scope.conversationId;
    requireActiveConversation(db,ownerId,conversationId);
    const probes=await probeRenderInputs(db,production.blobs,edit.scope,intent);
    let created=false;
    const receipt=db.transaction(()=>{
      const replay=checkCommandReceipt<LocalCreationReceipt>(db,key,input);
      if(replay.kind==="replay") return replay.receipt;
      requireActiveConversation(db,ownerId,conversationId);
      if(runRow(db,runId).revision!==input.expectedRevision) throw new AgentError("STALE_REVISION","原制作已变化。");
      const now=clock(),requestId=newAgentId("req"),messageId=newAgentId("msg");
      insertMessage(db,now,{id:messageId,conversationId,ownerId,requestId,role:"system_notice",kind:"notice",state:"completed",text:"已提交本地时间线微调。",target:null,createdSeq:nextSeq(db,"messages",conversationId),references:emptyReferences()});
      insertQueuedRequest(db,now,{id:requestId,conversationId,ownerId,commandId:input.commandId,text:"",target:null,skillId:null,modelId:null,queueSeq:nextQueueSeq(db,conversationId),messageId});
      stmt(db, "UPDATE requests SET state='completed',delivery_closed=1 WHERE id=?").run(requestId);
      const baseSubtitleRevId = edit.parameters.assembly === "mixed_concat"
        ? edit.parameters.subtitles?.track.revisionId ?? null
        : null;
      const attachesNewSubtitleTrack = Boolean(
        input.subtitles && input.subtitles.track.revisionId !== baseSubtitleRevId,
      );
      const result=production.admitLocalRenderInTransaction(ownerId,conversationId,{requestId,messageId},intent,probes,runId,{ allowUnapprovedHeadDraft: !attachesNewSubtitleTrack });
      storeCommandReceipt(db,now,key,input,result);
      touchConversation(db,now,conversationId);
      created=true;
      return result;
    })();
    if(created) production.notifyLocalRenderCommitted(conversationId);
    return receipt;
  }

  getRun(ownerId: string, runId: string) {
    if (this.options.production) return this.options.production.get(ownerId, runId);
    throw new AgentError("NOT_FOUND", "没有找到这个运行。");
  }

  cancelRun(ownerId: string, runId: string, input: CancelRun) {
    const verdict = validatorFor("CancelRun")(input);
    if (!verdict.ok) throw new AgentError("INVALID_INPUT", verdict.message);
    if (this.options.production) return this.options.production.cancel(ownerId, runId, input);
    throw new AgentError("NOT_FOUND", "没有找到这个运行。");
  }

  uploadMedia(ownerId: string, conversationId: string, parts: AsyncIterableIterator<Multipart>, signal: AbortSignal) {
    if (!this.options.blobs) throw new AgentError("CAPABILITY_UNAVAILABLE", "本入口未配置素材存储。");
    return uploadConversationMedia(this.options.db, this.options.blobs, this.options.clock, this.options.hub, ownerId, conversationId, parts, signal);
  }

  initUploadSession(ownerId: string, conversationId: string, input: unknown) {
    if (!this.options.blobs) throw new AgentError("CAPABILITY_UNAVAILABLE", "本入口未配置素材存储。");
    return initUploadSession(this.options.db, this.options.blobs, this.options.clock, ownerId, conversationId, input);
  }

  readUploadReceipt(ownerId: string, conversationId: string, commandId: string, input: unknown) {
    return readUploadReceipt(this.options.db, ownerId, conversationId, commandId, input);
  }

  uploadSessionChunk(ownerId: string, conversationId: string, uploadId: string, chunkIndex: string, stream: Readable, signal: AbortSignal) {
    if (!this.options.blobs) throw new AgentError("CAPABILITY_UNAVAILABLE", "本入口未配置素材存储。");
    return uploadSessionChunk(this.options.db, this.options.blobs, ownerId, conversationId, uploadId, chunkIndex, stream, signal);
  }

  completeUploadSession(ownerId: string, conversationId: string, uploadId: string, input: unknown, signal: AbortSignal) {
    if (!this.options.blobs) throw new AgentError("CAPABILITY_UNAVAILABLE", "本入口未配置素材存储。");
    return completeUploadSession(this.options.db, this.options.blobs, this.options.clock, this.options.hub, ownerId, conversationId, uploadId, input, signal);
  }

  cancelUploadSession(ownerId: string, conversationId: string, uploadId: string) {
    if (!this.options.blobs) throw new AgentError("CAPABILITY_UNAVAILABLE", "本入口未配置素材存储。");
    return cancelUploadSession(this.options.blobs, ownerId, conversationId, uploadId);
  }

  readBlob(ownerId: string, blobId: string) {
    const blobs = this.options.blobs ?? this.options.production?.blobs;
    if (blobs) {
      const blob = blobs.get(ownerId, blobId);
      return { ...blob, path: blobs.filePath(blob.digest) };
    }
    throw new AgentError("NOT_FOUND", "没有找到这个媒体对象。");
  }

  recordClientTiming(ownerId: string, requestId: string, raw: unknown): { recorded: true } {
    const request = getRequestRow(this.options.db, ownerId, requestId);
    if (!request) {
      throw new AgentError("NOT_FOUND", "没有找到这个请求。");
    }
    const timing = parseClientFirstDisplayTiming(raw);
    const merged = saveClientTurnTiming(
      this.options.db,
      this.options.clock(),
      { requestId: request.id, conversationId: request.conversation_id, ownerId },
      timing,
    );
    if (merged) publishTurnDiagnostic(merged, "client_update", this.options.diagnosticLog);
    return { recorded: true };
  }

  readRequestDiagnostics(ownerId: string, requestId: string) {
    const request = getRequestRow(this.options.db, ownerId, requestId);
    if (!request) {
      throw new AgentError("NOT_FOUND", "没有找到这个请求。");
    }
    const diagnostic = readTurnDiagnosticRecord(this.options.db, request.id);
    if (!diagnostic) {
      throw new AgentError("NOT_FOUND", "该请求尚无已落库的回合诊断记录。");
    }
    // 分析和制作往往在对话结束后完成。按真实输出修订与运行终态读取，不把用户审阅时间算进渲染。
    const analyses = stmt(this.options.db, `SELECT id AS jobId,state,json_extract(job_json,'$.analysisMs') AS analysisMs,
      json_extract(job_json,'$.contentAnalysisMs') AS contentAnalysisMs,
      json_extract(job_json,'$.analysisQueueMs') AS analysisQueueMs,
      json_extract(job_json,'$.decodeMs') AS decodeMs,
      json_extract(job_json,'$.selectMs') AS selectMs,
      json_extract(job_json,'$.cacheHits') AS cacheHits,
      json_extract(job_json,'$.sentCalls') AS sentCalls
      FROM edit_jobs WHERE owner_id=? AND request_id=?`).all(ownerId, requestId);
    const runs = stmt(this.options.db, `SELECT r.id AS runId,r.state,r.created_at AS started,
      min(CASE WHEN a.kind='video' THEN v.created_at END) AS playable,
      CASE WHEN r.state IN ('succeeded','failed','cancelled') THEN r.updated_at END AS finished
      FROM production_runs r LEFT JOIN production_operations o ON o.run_id=r.id
      LEFT JOIN artifact_revisions v ON v.id=o.output_revision_id LEFT JOIN artifacts a ON a.id=v.artifact_id
      WHERE r.owner_id=? AND (r.source_request_id=? OR r.id IN
        (SELECT json_extract(job_json,'$.runId') FROM edit_jobs WHERE owner_id=? AND request_id=?)) GROUP BY r.id`)
      .all(ownerId, requestId, ownerId, requestId) as { runId: string; state: string; started: string; playable: string | null; finished: string | null }[];
    return { diagnostic, readable: formatTurnDiagnostic(diagnostic), analyses,
      runs: runs.map(({ runId, state, started, playable, finished }) => ({ runId, state, admittedAt: started,
        firstRevisionMs: playable === null ? null : Date.parse(playable) - Date.parse(started),
        firstPlayableMs: playable === null ? null : Date.parse(playable) - Date.parse(started),
        batchMs: finished === null ? null : Date.parse(finished) - Date.parse(started) })) };

  }

  // —— 事件（SSE 数据源）——

  eventsAfter(ownerId: string, conversationId: string, cursor: string, limit = 200) {
    requireConversation(this.options.db, ownerId, conversationId);
    const afterSeq = decodeEventCursor(cursor, conversationId);
    const rows = readEventsAfter(this.options.db, conversationId, afterSeq, limit);
    const lastRow = rows.length > 0 ? rows[rows.length - 1]! : null;
    return {
      events: rows.map(row => toBusinessEventPayload(row, encodeEventCursor(conversationId, row.seq))),
      nextCursor: encodeEventCursor(conversationId, lastRow ? lastRow.seq : afterSeq),
    };
  }

  hub(): EventHub {
    return this.options.hub;
  }

  // SSE 与后台任务需要的只读数据库句柄。
  database(): AgentDatabase {
    return this.options.db;
  }

  // —— 后台与生命周期 ——

  startBackground(): void {
    if (this.sweepTimer) return;
    const invalidated = this.options.db.transaction(() => invalidateLegacyNarrationProposals(this.options.db, this.options.clock()))();
    for (const row of invalidated) this.options.hub.notifyCommitted(row.conversationId);
    this.sweepProposals();
    this.sweepSocialPublish();
    this.sweepTimer = setInterval(() => {
      this.sweepProposals();
      this.sweepSocialPublish();
    }, 60_000);
    this.sweepTimer.unref();
  }

  sweepProposals(): void {
    const touched = this.options.db.transaction(() =>
      sweepExpiredProposals(this.options.db, this.options.clock()))();
    for (const row of touched) this.options.hub.notifyCommitted(row.conversationId);
  }

  sweepSocialPublish() {
    try {
      return this.options.db.transaction(() =>
        sweepExpiredSocialPublishTickets(this.options.db, this.options.clock()))();
    } catch (error) {
      console.warn("[agent-service] sweepExpiredSocialPublishTickets failed:", error);
      return { expiredTickets: 0, scrubbedDispatches: 0, prunedDispatches: 0, prunedReceipts: 0 };
    }
  }

  recover(): string[] {
    const interrupted = recoverInterruptedRequests(this.options.db, this.options.clock);
    this.options.registry.kickAllWithQueued();
    return interrupted;
  }

  private readonly socialTicketPosterCache = new Map<string, Buffer>();

  async close(): Promise<void> {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    this.socialTicketPosterCache.clear();
    await this.options.registry.close();
    this.options.hub.close();
    this.options.host.dispose();
  }

  // —— 国内多平台分发与微信公众号草稿连接 ——

  private wechatFetchOverride: typeof fetch | undefined;
  private egressIpHintOverride: string | null | undefined;

  setWechatMpTransportForTests(options?: {
    fetchImpl?: typeof fetch | undefined;
    egressIpHint?: string | null | undefined;
  }): void {
    this.wechatFetchOverride = options?.fetchImpl;
    this.egressIpHintOverride = options?.egressIpHint;
  }

  private socialPublishContext(publicOrigin?: string) {
    return {
      db: this.options.db,
      blobs: this.options.blobs ?? this.options.production?.blobs,
      clock: this.options.clock,
      posterCache: this.socialTicketPosterCache,
      wechatFetchImpl: this.wechatFetchOverride ?? this.options.wechatFetch,
      egressIpHint: this.egressIpHintOverride !== undefined ? this.egressIpHintOverride : this.options.egressIpHint,
      publicOrigin: publicOrigin ?? this.options.publicOrigin ?? "http://127.0.0.1:4173",
    };
  }

  private podcastRssContext(publicOrigin?: string) {
    return {
      db: this.options.db,
      blobs: this.options.blobs ?? this.options.production?.blobs,
      clock: this.options.clock,
      publicOrigin: publicOrigin ?? this.options.publicOrigin ?? "http://127.0.0.1:4173",
    };
  }

  getPodcastShow(ownerId: string, publicOrigin?: string): PodcastShowView {
    return readPodcastShow(this.podcastRssContext(publicOrigin), ownerId);
  }

  savePodcastShow(ownerId: string, rawBody: unknown, publicOrigin?: string): PodcastShowView {
    return upsertPodcastShow(this.podcastRssContext(publicOrigin), ownerId, rawBody);
  }

  renderPublicPodcastFeedXml(feedToken: string, publicOrigin?: string): RenderedPodcastFeedXml {
    return buildPublicPodcastFeedXml(this.podcastRssContext(publicOrigin), feedToken);
  }

  resolvePublicPodcastShowCover(feedToken: string, publicOrigin?: string): ResolvedPodcastMediaStream {
    return readPublicPodcastShowCover(this.podcastRssContext(publicOrigin), feedToken);
  }

  resolvePublicPodcastEpisodeAudio(
    feedToken: string,
    episodeId: string,
    publicOrigin?: string,
  ): ResolvedPodcastMediaStream {
    return readPublicPodcastEpisodeAudio(this.podcastRssContext(publicOrigin), feedToken, episodeId);
  }

  resolvePublicPodcastEpisodeCover(
    feedToken: string,
    episodeId: string,
    publicOrigin?: string,
  ): ResolvedPodcastMediaStream {
    return readPublicPodcastEpisodeCover(this.podcastRssContext(publicOrigin), feedToken, episodeId);
  }

  private wechatConnectionContext() {
    return {
      db: this.options.db,
      clock: this.options.clock,
      fetchImpl: this.wechatFetchOverride ?? this.options.wechatFetch,
      egressIpHint: this.egressIpHintOverride !== undefined ? this.egressIpHintOverride : this.options.egressIpHint,
    };
  }

  getWechatMpConnection(ownerId: string): WechatMpConnectionView {
    return readWechatConnection(this.wechatConnectionContext(), ownerId);
  }

  saveWechatMpConnection(ownerId: string, rawBody: unknown): WechatMpConnectionView {
    return upsertWechatConnection(this.wechatConnectionContext(), ownerId, rawBody);
  }

  deleteWechatMpConnection(ownerId: string, rawBody: unknown): WechatMpConnectionView {
    return removeWechatConnection(this.wechatConnectionContext(), ownerId, rawBody);
  }

  downloadArticleDocument(
    ownerId: string,
    artifactId: string,
    revisionId: string,
    rawFormat: unknown,
  ): DownloadedArticleDocument {
    return exportArticleDocument(this.socialPublishContext(), ownerId, artifactId, revisionId, rawFormat);
  }

  downloadImageSetZip(
    ownerId: string,
    artifactId: string,
    revisionId: string,
  ): DownloadedArticleDocument {
    return exportImageSetZip(this.socialPublishContext(), ownerId, artifactId, revisionId);
  }

  getSocialPublishView(
    ownerId: string,
    artifactId: string,
    revisionId: string,
    requestedModality?: SocialPublishModality,
    publicOrigin?: string,
  ): SocialPublishView {
    return readSocialView(this.socialPublishContext(publicOrigin), ownerId, artifactId, revisionId, requestedModality);
  }

  saveSocialPublishDraft(
    ownerId: string,
    artifactId: string,
    revisionId: string,
    rawBody: unknown,
    publicOrigin?: string,
  ): SocialPublishView {
    return writeSocialDraft(this.socialPublishContext(publicOrigin), ownerId, artifactId, revisionId, rawBody);
  }

  async createSocialPublishDispatch(
    ownerId: string,
    artifactId: string,
    revisionId: string,
    rawBody: unknown,
    publicOrigin?: string,
  ): Promise<SocialPublishDispatch> {
    return createSocialDispatch(this.socialPublishContext(publicOrigin), ownerId, artifactId, revisionId, rawBody);
  }

  recordSocialPublishReceipt(ownerId: string, dispatchId: string, rawBody: unknown): SocialPublishDispatch {
    return writeSocialReceipt(this.socialPublishContext(), ownerId, dispatchId, rawBody);
  }

  recordSocialPublishTicketReceipt(ticket: string, rawBody: unknown): SocialPublishDispatch {
    return writeSocialTicketReceipt(this.socialPublishContext(), ticket, rawBody);
  }

  readSocialPublishTicketDispatch(ticket: string): SocialPublishTicketDispatchResponse {
    return readSocialTicketDispatch(this.socialPublishContext(), ticket);
  }

  resolveSocialPublishTicketVideo(ticket: string): ResolvedTicketVideo {
    return resolveSocialTicketVideo(this.socialPublishContext(), ticket);
  }

  resolveSocialPublishTicketAsset(ticket: string): ResolvedTicketVideo {
    return resolveSocialTicketAsset(this.socialPublishContext(), ticket);
  }

  readSocialPublishTicketPoster(ticket: string): Promise<{ bytes: Buffer; etag: string }> {
    return readSocialTicketPoster(this.socialPublishContext(), ticket);
  }

  // —— 内部 ——

  private visibleProposal(ownerId: string, ref: ProposalRef): Proposal {
    const row = getProposalRow(this.options.db, ownerId, ref.proposalId);
    if (!row) throw new AgentError("NOT_FOUND", "没有找到这个提案。");
    if (row.digest !== ref.digest) throw new AgentError("INVALID_INPUT", "提案摘要不一致，请重新读取提案。");
    return rowToProposal(row, this.options.db, this.options.catalog());
  }

  private requireTarget(ownerId: string, conversationId: string, target: Target): void {
    const artifact = getArtifactRow(this.options.db, ownerId, target.artifactId);
    const revision = artifact ? getRevisionRow(this.options.db, target.artifactId, target.revisionId) : undefined;
    if (!artifact || !revision || artifact.conversation_id !== conversationId) {
      throw new AgentError("NOT_FOUND", "目标产物或修订不存在。");
    }
    // 指向片段的入口核对（B2.5）：运行属于当前会话与同一视频事项，且片段真实存在于该运行的片段投影。
    if (target.segment) {
      const run = getScopedRunRow(this.options.db, ownerId, conversationId, target.segment.runId);
      if (!run) throw new AgentError("NOT_FOUND", "目标片段所属的运行不存在。");
      if (run.work_id !== target.workId) throw new AgentError("INVALID_INPUT", "目标片段属于其他视频事项。");
      if (!runSegments(this.options.db, run).some(segment => segment.segmentId === target.segment!.segmentId)) {
        throw new AgentError("INVALID_INPUT", "目标片段不在这份运行的片段列表里；请选择当前存在的片段。");
      }
    }
  }
}

function boundedPageSize(limit: number | undefined): number {
  if (limit === undefined) return PAGE_SIZE;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > PAGE_SIZE) {
    throw new AgentError("INVALID_INPUT", `limit 必须在 1..${PAGE_SIZE} 之间。`);
  }
  return limit;
}

// 超取一行判断是否还有下一页；nextCursor 指向返回页最后一项的不可变创建序。
function pageCursor(
  fetched: { created_seq: number }[],
  pageSize: number,
  scope: { v: 1; c: string; k: string; w: number },
): string | null {
  if (fetched.length <= pageSize || fetched.length === 0) return null;
  return encodeListCursor({ ...scope, p: fetched[pageSize - 1]!.created_seq });
}

// 作品库投影行：确认表按 rowid（首次定稿位置）倒序去重后的最小行。
interface LibraryConfirmationRow {
  src: 0 | 1;
  pos: number;
  conversation_id: string;
  work_id: string;
  subject_json: string;
  source_id: string;
  created_at: string;
}

function sameTarget(left: Target, right: Target): boolean {
  return left.artifactId === right.artifactId && left.revisionId === right.revisionId;
}
