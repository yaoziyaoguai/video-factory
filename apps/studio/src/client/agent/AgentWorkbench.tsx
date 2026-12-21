import { ConversationCache, RevisionCache } from "./reading-cache.js";
import { Fragment, lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Group, Panel, Separator, usePanelRef } from "react-resizable-panels";
import {
  agentApi, AgentApiError, messageInput, subscribeEvents, recoverSnapshot,
  type ArtifactDraft, type ArtifactHead, type ArtifactRevision, type Bootstrap, type BusinessEvent, type ContextStatus,
  type Conversation, type Message, type Proposal, type RequestProgress,
} from "./api.js";
import { useFeedbackDrafts } from "./useFeedbackDrafts.js";
import { useComposerUploads } from "./useComposerUploads.js";
import { hasReadableMarkdownText, MarkdownText } from "./markdown.js";
import {
  agentStorageKey, appendNotice, clearDraft, clearReadingView, loadDraftText, loadEditableDraft, loadPanelLayout, loadReadingView, mergeArtifacts, mergeConversations, mergeLibraryPicks, mergeMaterialBatches, mergeMessages, mergeProposals, mergeRuns, mergeWorks,
  mergeDraftFrames, resolveTerminalRequestIds, runEnded, saveComposerDraft, savePanelLayout, saveReadingView, type DraftState, type LibraryPick, type OutputNotices, type PanelLayout, type ReadingView,
} from "./workspace-state.js";
import {
  applyPausedAnchorQuoteToDraft,
  formatScopedItemLabel,
  isRevisionCurrentHead,
  resolvePausedAnchorChipState,
  resolvePausedAnchorOnSend,
  type PlaybackAnchor,
  type StageComposeAction,
} from "./work-workbench-model.js";
import {
  EMPTY_DRAFT_TARGET,
  evaluateComposerBind,
  extractInlinePausedRef,
  hasUserDraftContent,
  isConflictSnapshotCurrent,
  normalizeTargetTimeClock,
  proposalReplyBind,
  stageComposeBind,
  stageTargetBind,
  type ComposerBindConflictSnapshot,
  type ComposerBindPrefillFact,
  type DraftTargetFields,
  type NormalizedComposerBind,
} from "./composer-bind.js";
import { draftUploads, hasUnclaimedLegacyUploads, isDraftUploadStorageEvent, moveDraftUploads, retireUploadRecords, sealObservedLegacyUploads, storeUploadReceipt, updateUploadIntent, writeUploadBatch, type HashedUploadIntent, type PendingUploadIntent } from "./draft-uploads.js";
import { createUploadRecoveryManager, type UploadRecoveryStatus } from "./upload-recovery.js";
import { acceptDraftSend, bindWelcomeConversation, claimDraftSend, draftSendScope, isDraftSendStorageEvent, legacyDraftSendId, pendingDraftSends, readDraftSend, readLegacySend, releaseDraftSend, welcomeConversation, type PendingDraftSend } from "./draft-send.js";
import type { MessageInput, RequestReceipt, Run, AcceptProposal, CancelRun, SkillPackageMutation, Work, ReviewGroup, ReviewConfirmation, MaterialBatch, MaterialBatchIndexItem, ContentSource, BudgetSummary, UploadAttachment, UploadReceipt, EditJob } from "../../shared/agent/generated/contracts.js";
import type { AdoptPreview, ContinueReconciliationState, ContinueReviewTarget, ReviewAction, ReviewEntry, ReviewNavigation, StageChatTarget, StoredContinueCommand } from "./WorkStagePanel.js";
import {
  continueStorageKey,
  isContinueStorageEvent,
  matchesContinueTarget,
  readStoredContinueCommand,
  removeStoredContinueCommandIfMatches,
  writeStoredContinueCommand,
} from "./review-continue.js";
import { resolveRunFinishedVideo, type FinishedVideoResolution } from "../../shared/agent/edit-presentation.js";
import { useEditSession } from "./useEditSession.js";
import type { FinishedVideoFeedback } from "./EditSuggestions.js";
import { MATERIAL_DEFAULT_TITLES, MATERIAL_UNITS } from "./material-labels.js";
import { ArrowUp, ChevronRight, Cpu, Film, Maximize2, MessageSquare, Moon, PanelLeft, PanelLeftOpen, Paperclip, Pencil, PlugZap, Plus, Search, Sparkles, Sun, Trash2, UserRound, X } from "lucide-react";
import { useStudioTheme } from "../theme.js";
import { subscribeToAuthenticationLoss } from "../auth-api.js";
import { ArtifactIcon, ConversationSkeleton, stageOwnedLabel, FrameEmptyPreview, FrameWelcome } from "./FramePresentation.js";
import { FrameSettingsHost } from "./FrameSettingsHost.js";
import { adminPage, framePageTitle, type FramePage } from "./frame-pages.js";
import { loadWorkLibrary, preloadFrameSettings, preloadWorkLibrary } from "./settings-loader.js";
import { invalidateAllSettingsReads } from "./settings-reads.js";
import { hydrateReferences } from "./references.js";
import {
  describeReplyProposalBlock,
  isExactProposalConfirmationText,
  isRetryableRebindError,
  proposalRuntimeMeta,
  useProposalClock,
  type ProposalCardData,
  type ProposalFocusTarget,
  type ProposalRebindBlockKind,
  type ProposalUiDraftStore,
} from "./proposal-state.js";
import { ExecutionRecord, TaskProgress } from "./TaskProgress.js";
import { TurnClientTimingTracker } from "./turn-timing.js";
import "./agent.css";

// 设置面板、作品库弹层与审阅工作台均按需懒加载：空会话 /agent 首屏不拉取 review-workspace.css 与审阅舞台代码。
const EditSummaryList = lazy(() => import("./EditSuggestions.js").then(module => ({ default: module.EditSummaryList })));
const ProposalCard = lazy(() => import("./ProductionCards.js").then(module => ({ default: module.ProposalCard })));
const LibraryPickerDialog = lazy(() => loadWorkLibrary().then(module => ({ default: module.LibraryPickerDialog })));
const UploadChips = lazy(() => import("./UploadChips.js").then(module => ({ default: module.UploadChips })));
let workStageModulePromise: Promise<{ default: typeof import("./WorkStageSurface.js").WorkStageSurface }> | null = null;
const loadWorkStageSurface = () => (
  workStageModulePromise ??= import("./WorkStageSurface.js")
    .then(module => ({ default: module.WorkStageSurface }))
    .catch(error => {
      workStageModulePromise = null;
      throw error;
    })
);
const preloadWorkStageSurface = () => { void loadWorkStageSurface(); };
const WorkStageSurface = lazy(loadWorkStageSurface);

// 增量 A 工作台：会话列表 | 对话 | 产物预览 三栏（后两栏可拖动）。
// 业务事实只来自 API；事件按 id+版本合并；新产出只提示不抢占预览与输入目标。

interface ConversationView {
  conversation: Conversation;
  messages: Message[];
  requestMessages: Message[];
  artifacts: ArtifactHead[];
  proposals: Proposal[];
  runs: Run[];
  works: Work[];
  materialBatches: MaterialBatchIndexItem[];
  activeRequestId: string | null;
  olderCursor: string | null;
  artifactCursor: string | null;
  proposalCursor: string | null;
  runCursor: string | null;
  /** 服务端还有更早的作品（R8）：快照只载最新 50 件，其余按此游标续拉。 */
  workCursor: string | null;
  /** 定位窗口（§6）：非 null 时消息列表止于该锚点，更晚消息只提示不插入。 */
  windowAnchor: { messageId: string; seq: number } | null;
  /** 曾从最新快照页离开且尚未取得终态的排队消息 id，由后台轮询按 id 补读。 */
  queuedOffPage: string[];
}

interface UploadSendReservation {
  clickedAt: number;
  readyAt: number | null;
}

// 原片只按本次制作的准确输出和唯一匹配的媒体编号，不从标题、最新稿或输出数组下标猜镜号。
function flowOriginalLabels(runs: Run[], proposals: Proposal[], artifacts: ArtifactHead[], revisions: Record<string, ArtifactRevision>) {
  const labels = new Map<string, string>();
  const byProposal = new Map(proposals.map(item => [item.id, item]));
  const byArtifact = new Map(artifacts.map(item => [item.id, item]));
  for (const run of runs) {
    if (run.origin.kind !== "proposal" || !run.outputRevisions.length || run.operations.length > 8) continue;
    const proposal = byProposal.get(run.origin.proposalId);
    if (proposal && (proposal.spec.workId !== run.workId || (proposal.acceptedRunId && proposal.acceptedRunId !== run.id)
      || proposal.spec.operations.length !== run.operations.length)) continue;
    const originals = run.operations.every((op, index) => {
      if (op.kind !== "video" || (op.usage?.externalUnit && op.usage.externalUnit !== "flow_video_credits")) return false;
      const spec = proposal?.spec.operations[index];
      if (spec) return spec.operationId === op.operationId && spec.kind === "video"
        && spec.model.providerId === "flow-browser" && spec.parameters.durationSeconds === 15;
      const duration = op.media?.durationMs ?? op.usage?.mediaDurationMs;
      return op.state !== "succeeded" || (op.usage?.externalUnit === "flow_video_credits" && duration != null && Math.round(duration / 1000) === 15);
    });
    if (!originals) continue;
    for (const ref of run.outputRevisions) {
      const key = `${ref.artifactId}:${ref.revisionId}`;
      const head = byArtifact.get(ref.artifactId);
      const revision = revisions[key];
      if (head?.kind !== "video" || head.workId !== run.workId || revision?.runId !== run.id
        || revision.content.format !== "media" || !revision.content.mimeType.startsWith("video/")) continue;
      const { blobId } = revision.content;
      const matches = run.operations.filter(op => op.state === "succeeded" && op.media?.blobId === blobId);
      if (matches.length === 1) labels.set(key, `原片 ${run.operations.indexOf(matches[0]!) + 1}`);
    }
  }
  return labels;
}

// 工具可在回合运行中保存成果卡；正式助手正文由回合结束事务写入。
function hasPersistedReply(message: Message): message is Message & { requestId: string } {
  return message.role === "assistant" && message.requestId !== null && message.text.length > 0
    && message.state !== "running" && message.state !== "queued";
}

const EMPTY_VIEW: ConversationView = {
  conversation: { id: "", title: "", revision: 1, updatedAt: "" },
  messages: [], requestMessages: [], artifacts: [], proposals: [], runs: [], works: [], materialBatches: [], activeRequestId: null, olderCursor: null, artifactCursor: null, proposalCursor: null, runCursor: null, workCursor: null, windowAnchor: null, queuedOffPage: [],
};

export function AgentWorkbench({ onLogout, storageOwner }: {
  onLogout?: (() => Promise<void>) | undefined; storageOwner?: string | undefined;
} = {}) {
  const [theme, toggleTheme] = useStudioTheme();
  const { conversationId: routeConversationId } = useParams();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const requestedPage = params.get("page");
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null);
  const canManage = bootstrap !== null && bootstrap.accountRole !== "creator";
  const page: FramePage = adminPage(requestedPage)
    ? canManage ? requestedPage : bootstrap ? "profile" : "chat"
    : requestedPage === "library" || requestedPage === "profile" ? requestedPage : "chat";
  useEffect(() => {
    if (bootstrap?.accountRole === "creator" && adminPage(requestedPage)) setParams({ page: "profile" }, { replace: true });
  }, [bootstrap?.accountRole, requestedPage, setParams]);
  const anchorParam = params.get("anchor");
  const setPage = useCallback(
    (value: FramePage) => setParams(value === "chat" ? (anchorParam ? { anchor: anchorParam } : {}) : { page: value }),
    [setParams, anchorParam],
  );
  // 供稳定回调转发，避免从 /agent 新建上传跳到 /agent/:id 后仍闭包持有初始空路径 setParams。
  const setPageRef = useRef(setPage);
  setPageRef.current = setPage;
  // 首屏可输入并完成字体结算后，在空闲期温和预热设置模块（不预取 API 数据、不拉取 WorkLibrary）。
  useEffect(() => {
    if (!bootstrap || page !== "chat" || authLostRef.current) return;
    let cancelled = false;
    let idleHandle: number | null = null;
    let timer: number | null = null;
    const scheduleIdle = () => {
      if (cancelled || authLostRef.current) return;
      timer = window.setTimeout(() => {
        timer = null;
        if (cancelled || authLostRef.current) return;
        const ric = (window as Window & {
          requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => number;
        }).requestIdleCallback;
        if (typeof ric === "function") {
          idleHandle = ric(() => {
            idleHandle = null;
            if (!cancelled && !authLostRef.current) preloadFrameSettings();
          }, { timeout: 1500 });
        } else {
          preloadFrameSettings();
        }
      }, 450);
    };
    const fontsReady = document.fonts?.ready;
    if (fontsReady) void fontsReady.then(scheduleIdle, scheduleIdle);
    else scheduleIdle();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      const cic = (window as Window & { cancelIdleCallback?: (handle: number) => void }).cancelIdleCallback;
      if (idleHandle !== null && typeof cic === "function") cic(idleHandle);
    };
  }, [bootstrap, page]);
  const [sidebarHidden, setSidebarHidden] = useState(true);
  const chatPanel = usePanelRef();
  const [focusPreview, setFocusPreview] = useState(false);
  const [narrow, setNarrow] = useState(() => window.matchMedia("(max-width:960px)").matches);
  const [chatDrawer, setChatDrawer] = useState(false);
  const chatDrawerRef = useRef(chatDrawer);
  chatDrawerRef.current = chatDrawer;
  const pageRef = useRef(page);
  pageRef.current = page;
  // UIUX-06 抽屉收起或聚焦审片期间收到 Frame 新回复：点亮未读，回对话即清除。
  const [chatUnread, setChatUnread] = useState(false);
  // readEventEntity/refreshSnapshot 是 useCallback，读取渲染期的 chatHidden 需走 ref，避免依赖变化重订阅 SSE。
  const chatHiddenRef = useRef(false);
  const chatFocusFrame = useRef<number | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const chatToggle = useRef<HTMLButtonElement>(null);
  const sidebarToggle = useRef<HTMLButtonElement>(null);
  const sidebarTriggerRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    const query = window.matchMedia("(max-width:960px)");
    const change = () => { setNarrow(query.matches); setChatDrawer(false); setChatUnread(false); };
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  useEffect(() => { setChatDrawer(false); setChatUnread(false); }, [routeConversationId, page]);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [inspectedRun, setInspectedRun] = useState<string | null>(null);
  const [runReadAttempt, setRunReadAttempt] = useState(0);
  const [proposalsOpen, setProposalsOpen] = useState(false);
  const [proposalTarget, setProposalTarget] = useState<ProposalFocusTarget | null>(null);
  const proposalDraftsRef = useRef<ProposalUiDraftStore>(new Map());
  const handleProposalsOpenChange = useCallback((open: boolean) => {
    setProposalsOpen(open);
    if (!open) setProposalTarget(null);
  }, []);
  const openProposalTarget = useCallback((target: ProposalFocusTarget) => {
    setProposalsOpen(true);
    setProposalTarget({ workId: target.workId, proposalId: target.proposalId });
  }, []);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissedText, setSlashDismissedText] = useState<string | null>(null);
  // 部分浏览器/合成按键在 keydown preventDefault 后仍会紧跟触发一次 Enter 换行输入，确认斜杠项后屏蔽该次残留换行。
  const suppressNextNewline = useRef(false);
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const filePicker = useRef<HTMLInputElement>(null);
  const recoveryFilePicker = useRef<HTMLInputElement>(null);
  const recoveryIntentRef = useRef<{ draftId: string; intent: PendingUploadIntent } | null>(null);
  const [reselectedFile, setReselectedFile] = useState<{ draftId: string; commandId: string; file: File } | null>(null);
  const [recoveryStatuses, setRecoveryStatuses] = useState<Record<string, UploadRecoveryStatus>>({});
  const [verifyingRecovery, setVerifyingRecovery] = useState<{ draftId: string; commandId: string; loadedBytes: number; totalBytes: number } | null>(null);
  const recoveryManagerRef = useRef<ReturnType<typeof createUploadRecoveryManager> | null>(null);
  const autoSendTriggered = useRef(new WeakSet<object>());
  const resumeChecks = useRef(new Map<string, AbortController>());
  const [attachmentVersion, setAttachmentVersion] = useState(0);
  const refreshDraftUploads = useCallback(() => setAttachmentVersion(version => version + 1), []);
  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (isDraftUploadStorageEvent(event.key, storageOwner) || isDraftSendStorageEvent(event.key, storageOwner)) refreshDraftUploads();
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [refreshDraftUploads, storageOwner]);
  const [reviewBuffers] = useState(() => new Map<string, unknown>());
  const uploads = useComposerUploads();
  const [fileHover, setFileHover] = useState(false);
  const chatWorkspace = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const viewport = window.matchMedia("(max-width:1180px)");
    const resize = (event: MediaQueryListEvent) => { if (event.matches) setSidebarHidden(true); };
    viewport.addEventListener("change", resize);
    return () => viewport.removeEventListener("change", resize);
  }, []);
  const conversationId = routeConversationId ?? null;

  const [bootError, setBootError] = useState("");
  const [conversationCursor, setConversationCursor] = useState<string | null>(null);
  const conversationPageLoaded = useRef(false);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [storedView, setView] = useState<ConversationView>(EMPTY_VIEW);
  const view = storedView.conversation.id === conversationId ? storedView : EMPTY_VIEW;
  const conversationLoading = Boolean(conversationId && view.conversation.id !== conversationId);
  const needsBudget = page === "profile" || view.proposals.some(proposal =>
    proposal.state === "ready" && proposal.spec.maxSpend.amountMinor > 0);
  const [budgetRead, setBudgetRead] = useState<{ id: string | null; value: BudgetSummary | null; issue: string } | null>(null);
  const [budgetAttempt, setBudgetAttempt] = useState(0);
  const budget = budgetRead && budgetRead.id === conversationId ? budgetRead : null;
  const budgetRemaining = budget?.value?.effectiveRemainingMinor;
  // 预算读取只关心财务终态摘要：runs 数组每次快照都是新引用，直接进依赖会让挂载后的每轮快照都重读预算。
  const runsFinanceKey = view.runs.map(run =>
    `${run.id}:${run.finance?.state ?? "-"}:${run.finance?.reservedMinor ?? 0}:${run.finance?.pendingUnknownMinor ?? 0}:${run.finance?.settledMinor ?? 0}`).join("|");
  useEffect(() => {
    if (!needsBudget) return;
    let current = true;
    agentApi.readBudgetSummary(conversationId).then(
      value => { if (current) setBudgetRead({ id: conversationId, value, issue: "" }); },
      (error: Error) => { if (current) setBudgetRead({ id: conversationId, value: null, issue: error.message }); },
    );
    return () => { current = false; };
  }, [needsBudget, conversationId, runsFinanceKey, budgetAttempt, page]);
  const [revisionStore] = useState(() => new RevisionCache());
  const [revisionCache, setRevisionCache] = useState(revisionStore.values);
  const rememberRevisions = useCallback((id: string, revisions: Record<string, ArtifactRevision>) => {
    setRevisionCache(revisionStore.remember(id, revisions));
  }, [revisionStore]);
  const [drafts, setDrafts] = useState<Record<string, DraftState> & { new: DraftState }>(() => ({ new: loadEditableDraft("new", storageOwner) ?? { text: "", targetArtifactId: null, targetRevisionId: null } }));
  const prefilledDraftRef = useRef<ComposerBindPrefillFact | null>(null);
  const [pendingBindConflict, setPendingBindConflict] = useState<{
    snapshot: ComposerBindConflictSnapshot;
    bind: NormalizedComposerBind;
    message: string;
  } | null>(null);
  // 预约按会话隔离。离页或断流后仍可履行预约，null 表示原点击已不能用于本页计时。
  const [autoSendDrafts, setAutoSendDrafts] = useState<Record<string, { timing: UploadSendReservation | null; selectionKeys: string[] }>>({});
  const forgetAutoSendTiming = useCallback((id: string) => {
    setAutoSendDrafts(current => current[id]?.timing ? { ...current, [id]: { ...current[id], timing: null } } : current);
  }, []);
  // 流式文本下沉（审计第三阶段）：父级只跟踪回合身份（每回合至多两次状态变更），
  // 增量文本经 sink 进子组件，避免每个 delta 重渲染整个工作台。
  const [streamingRequestId, setStreamingRequestId] = useState<string | null>(null);
  const streamingId = useRef<string | null>(null);
  const streamingSink = useRef<StreamingSink | null>(null);
  const streamingText = useRef("");
  const [timingTracker] = useState(() => new TurnClientTimingTracker());
  const bindSubmittedTurnTiming = (
    commandId: string,
    convId: string,
    receipt: RequestReceipt,
  ) => {
    if (mounted.current && activeId.current === convId && receipt.replayed === false &&
      (receipt.state === "queued" || receipt.state === "running")) {
      timingTracker.bindRequest(commandId, convId, receipt.requestId);
    } else {
      timingTracker.forgetCommand(commandId);
    }
  };
  const bindStreamingSink = useCallback((sink: StreamingSink) => {
    streamingSink.current = sink;
    // 子组件挂载晚于首个增量时补投当前全文，避免首屏丢字。
    if (streamingId.current !== null) sink.push(streamingId.current, streamingText.current);
    return () => { if (streamingSink.current === sink) streamingSink.current = null; };
  }, []);
  const setStreamingRequest = (requestId: string | null) => {
    streamingId.current = requestId;
    setStreamingRequestId(current => current === requestId ? current : requestId);
    if (requestId === null) {
      streamingText.current = "";
      streamingSink.current?.clear();
    }
  };
  // 两种暂态回合过程：不落库，断流或回合结束即消失，不与正式产出合并。
  const [draftPanels, setDraftPanels] = useState<Record<string, ArtifactDraft>>({});
  const [referenceErrors, setReferenceErrors] = useState<Record<string, string>>({});
  const [contextNote, setContextNote] = useState<ContextStatus | null>(null);
  const [requestProgress, setRequestProgress] = useState<RequestProgress | null>(null);
  const [notices, setNotices] = useState<OutputNotices>({ byConversation: new Map() });
  const [actionError, setActionError] = useState("");
  const [renaming, setRenaming] = useState<{ id: string; title: string; location: "side" | "topbar" } | null>(null);
  const [conversationQuery, setConversationQuery] = useState("");
  const [confirmArchiveId, setConfirmArchiveId] = useState<string | null>(null);
  const [archivingId, setArchivingId] = useState<string | null>(null);
  type Transfer = { origin: string; command: string; text: string; files: File[]; welcomeDraftId: string | undefined; destination?: string };
  const creatingConversation = useRef<Transfer | null>(null);
  const [transition, setTransition] = useState<Transfer | null>(null);
  const [recovery, setRecovery] = useState<Transfer | null>(() => {
    let draft: { text: string; draftSendId: string; welcomeDraftId?: string } | null;
    try { draft = JSON.parse(sessionStorage.getItem(agentStorageKey("pending-create", "new", storageOwner)) ?? "null"); }
    catch { return null; }
    if (!draft || typeof draft.text !== "string" || typeof draft.draftSendId !== "string" || !/^[A-Za-z0-9_-]{1,96}$/.test(draft.draftSendId)) return null;
    return { command: draft.draftSendId, text: draft.text, files: [], origin: conversationId ?? "new",
      welcomeDraftId: typeof draft.welcomeDraftId === "string" ? draft.welcomeDraftId : undefined };
  });
  const [finishedVideoFeedback, setFinishedVideoFeedback] = useState<FinishedVideoFeedback | null>(null);
  const composerEpoch = useRef(0);
  const composerToken = composerEpoch.current;
  // 面板布局只在挂载时读取一次作为初始值；拖动后仅写回存储，不反向驱动渲染。
  const [panelLayout] = useState<PanelLayout | null>(loadPanelLayout);

  const activeId = useRef(conversationId);
  activeId.current = conversationId;
  // B01：首次快照就绪时确定初始作品一次；之后排序变化/新作品到达不换走正在看的事项。
  const viewGeneration = useRef({ id: conversationId, token: 0 });
  if (viewGeneration.current.id !== conversationId) viewGeneration.current = { id: conversationId, token: viewGeneration.current.token + 1 };
  const openIntent = useRef(0);
  // 只统计用户手动点开独立产物的次数（openArtifact 专属）；openIntent 还承担会话切换失效语义，不能混用。
  const userArtifactOpens = useRef(0);
  const paging = useRef(new Set<string>());
  const scrollIntent = useRef(0);
  const cache = useRef(new ConversationCache<ConversationView>());
  const reads = useRef(new Map<string, number>());
  const [selection, setSelection] = useState<{ artifactId: string; revisionId: string } | null>(null);
  const selectionRef = useRef(selection); selectionRef.current = selection;
  const [skillId, setSkillId] = useState<string | null>(null);
  // 欢迎页自动建会话时，保留所选 Skill 和先于路由切换返回的发送错误。
  const draftNavigation = useRef<{ id: string; sendError?: string } | null>(null);
  const [skillNotice, setSkillNotice] = useState("");
  const [skillMutation, setSkillMutation] = useState<SkillPackageMutation | null>(null);
  // §11.7 来源8：输入框旁的作品库选择弹层；关闭时焦点回到触发按钮，正文与阅读位置不动。
  const [libraryPickerOpen, setLibraryPickerOpen] = useState(false);
  const libraryPickerTrigger = useRef<HTMLButtonElement | null>(null);
  // 审阅组工作台的 UI 状态：选中的创作事项与被点开的素材批次；认可/制作事实全部来自服务端投影。
  const lastSelectedWork = useRef<string | null>(null);
  const [selectedWorkId, setSelectedWorkId] = useState<string | null>(null);
  const [reviewNavigation, setReviewNavigation] = useState<ReviewNavigation | null>(null);
  const [openBatchId, setOpenBatchId] = useState<string | null>(null);
  const [reviewBusyKeys, setReviewBusyKeys] = useState<string[]>([]);
  const reviewInFlight = useRef(new Set<string>());
  const [reviewReceipts, setReviewReceipts] = useState<Record<string, string>>({});
  const [continueReconciliations, setContinueReconciliations] = useState<Record<string, ContinueReconciliationState>>({});
  const [continueStorageVersion, setContinueStorageVersion] = useState(0);
  const continueReconInFlight = useRef(new Map<string, { commandId: string; controller: AbortController }>());
  const [playbackAnchor, setPlaybackAnchor] = useState<PlaybackAnchor | null>(null);
  const terminalRequestIds = useMemo(
    () => resolveTerminalRequestIds([...view.requestMessages, ...view.messages]),
    [view.requestMessages, view.messages],
  );
  const reviewRequests = useMemo(() => {
    const result: Record<string, "queued" | "running"> = {};
    for (const [key, requestId] of Object.entries(reviewReceipts)) {
      if (terminalRequestIds.has(requestId)) continue;
      const message = view.requestMessages.find(item => item.role === "user" && item.requestId === requestId);
      if (!message || message.state === "queued" || message.state === "running") result[key] = message?.state === "running" ? "running" : "queued";
    }
    for (const message of view.requestMessages) if (message.role === "user" && message.reviewContext?.intent === "continue"
      && (message.state === "queued" || message.state === "running")
      && !(message.requestId && terminalRequestIds.has(message.requestId))) {
      result[`${message.reviewContext.workId}:${message.reviewContext.groupId}`] = message.state;
    }
    return result;
  }, [reviewReceipts, view.requestMessages, terminalRequestIds]);
  // 仅依据结构化 workId 关联汇总各作品的排队/执行中请求，不按标题或自由文本猜测，避免误伤其他作品。
  const workRequests = useMemo(() => {
    const result: Record<string, "queued" | "running"> = {};
    const record = (workId: string | null | undefined, state: "queued" | "running") => {
      if (!workId || result[workId] === "running") return;
      result[workId] = state;
    };
    for (const [key, state] of Object.entries(reviewRequests)) {
      if (key.startsWith("standalone:")) continue;
      const separator = key.indexOf(":");
      if (separator > 0) record(key.slice(0, separator), state);
    }
    for (const message of view.requestMessages) {
      if (message.role !== "user" || (message.state !== "queued" && message.state !== "running")) continue;
      if (message.requestId && terminalRequestIds.has(message.requestId)) continue;
      const scopedWorkId = message.reviewContext?.workId
        ?? message.target?.workId
        ?? message.execution?.progress?.workId
        ?? null;
      record(scopedWorkId, message.state);
    }
    if (view.activeRequestId && requestProgress?.requestId === view.activeRequestId) {
      record(requestProgress.workId ?? requestProgress.steps?.find(step => step.workId)?.workId, "running");
    }
    return result;
  }, [reviewRequests, view.requestMessages, terminalRequestIds, view.activeRequestId, requestProgress]);
  const editJobsRef = useRef<readonly EditJob[]>([]);
  useEffect(() => {
    setReviewReceipts(current => {
      const entries = Object.entries(current).filter(([, id]) => !terminalRequestIds.has(id));
      return entries.length === Object.keys(current).length ? current : Object.fromEntries(entries);
    });
  }, [terminalRequestIds]);
  useEffect(() => {
    for (const entry of continueReconInFlight.current.values()) entry.controller.abort();
    continueReconInFlight.current.clear();
    setContinueReconciliations({});
    setContinueStorageVersion(v => v + 1);
  }, [conversationId, storageOwner]);
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (isContinueStorageEvent(event.key, storageOwner)) {
        setContinueStorageVersion(v => v + 1);
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [storageOwner]);
  const effectiveContinueReconciliations = useMemo(() => {
    const next: Record<string, ContinueReconciliationState> = {};
    for (const [key, item] of Object.entries(continueReconciliations)) {
      if (item.status === "accepted_active" && terminalRequestIds.has(item.requestId)) {
        const msg = [...view.requestMessages, ...view.messages].find(entry => entry.requestId === item.requestId && (entry.state === "completed" || entry.state === "stopped" || entry.state === "failed"));
        next[key] = {
          status: "accepted_terminal",
          commandId: item.commandId,
          requestId: item.requestId,
          messageId: item.messageId,
          state: msg?.state === "stopped" || msg?.state === "failed" ? msg.state : "completed",
          previousVersionLabel: item.previousVersionLabel,
          previousItemLabel: item.previousItemLabel,
        };
      } else {
        next[key] = item;
      }
    }
    return next;
  }, [continueReconciliations, terminalRequestIds, view.requestMessages, view.messages]);
  useEffect(() => {
    if (bootstrap && skillId && !bootstrap.skills.some(skill => skill.id === skillId)) {
      setSkillId(null);
      setSkillNotice("已选 Skill 已不在当前目录，已恢复自动选择。聊天草稿已保留。");
    }
  }, [bootstrap, skillId]);
  const [pendingSend, setPendingSend] = useState<Record<string, PendingDraftSend>>({});
  const [pendingTurnRetry, setPendingTurnRetry] = useState<PendingTurnRetry | null>(null);
  const sending = useRef(new Set<string>());
  const [sendingNow, setSendingNow] = useState(false);
  const [connectionState, setConnectionState] = useState("");
  const [streamDisconnected, setStreamDisconnected] = useState(false);
  const [accepting, setAccepting] = useState<string[]>([]);
  const acceptanceInFlight = useRef(new Set<string>());
  const [rebindingIds, setRebindingIds] = useState<string[]>([]);
  const [rebindBlockedByProposal, setRebindBlockedByProposal] = useState<Record<string, { digest: string; kind: ProposalRebindBlockKind }>>({});
  const rebindInFlight = useRef(new Set<string>());
  const rebindCommands = useRef(new Map<string, string>());
  const cancelCommands = useRef(new Map<string, CancelRun>());
  const pendingDraftSaves = useRef(new Map<string, { draft: DraftState; ownerId: string | undefined; timer: number }>());
  const authLostRef = useRef(false);
  const archivedIds = useRef(new Set<string>());
  const [revisionReadAttempt, setRevisionReadAttempt] = useState(0);
  const cancelAllDraftSaves = useCallback(() => {
    for (const pending of pendingDraftSaves.current.values()) {
      window.clearTimeout(pending.timer);
    }
    pendingDraftSaves.current.clear();
  }, []);
  const flushDraftSaves = useCallback((targetId?: string) => {
    if (authLostRef.current) {
      cancelAllDraftSaves();
      return;
    }
    if (targetId !== undefined) {
      const pending = pendingDraftSaves.current.get(targetId);
      if (!pending) return;
      window.clearTimeout(pending.timer);
      pendingDraftSaves.current.delete(targetId);
      saveComposerDraft(targetId, pending.draft, pending.ownerId);
      return;
    }
    for (const [id, pending] of pendingDraftSaves.current) {
      window.clearTimeout(pending.timer);
      saveComposerDraft(id, pending.draft, pending.ownerId);
    }
    pendingDraftSaves.current.clear();
  }, [cancelAllDraftSaves]);
  useEffect(() => subscribeToAuthenticationLoss(() => {
    authLostRef.current = true;
    cancelAllDraftSaves();
  }), [cancelAllDraftSaves]);
  const handleLogout = useMemo(() => (
    onLogout
      ? async () => {
          authLostRef.current = true;
          invalidateAllSettingsReads();
          cancelAllDraftSaves();
          await onLogout();
        }
      : undefined
  ), [onLogout, cancelAllDraftSaves]);
  const cancelDraftSave = useCallback((id: string) => {
    const pending = pendingDraftSaves.current.get(id);
    if (!pending) return;
    window.clearTimeout(pending.timer);
    pendingDraftSaves.current.delete(id);
  }, []);
  const scheduleDraftSave = useCallback((id: string, draft: DraftState) => {
    cancelDraftSave(id);
    const timer = window.setTimeout(() => {
      pendingDraftSaves.current.delete(id);
      saveComposerDraft(id, draft, storageOwner);
    }, 300);
    pendingDraftSaves.current.set(id, { draft, ownerId: storageOwner, timer });
  }, [cancelDraftSave, storageOwner]);
  useEffect(() => {
    if (page !== "chat") flushDraftSaves();
  }, [page, flushDraftSaves]);
  useEffect(() => {
    const flushAll = () => flushDraftSaves();
    window.addEventListener("beforeunload", flushAll);
    window.addEventListener("pagehide", flushAll);
    return () => {
      window.removeEventListener("beforeunload", flushAll);
      window.removeEventListener("pagehide", flushAll);
      flushDraftSaves();
    };
  }, [flushDraftSaves]);
  const chatScroll = useRef<HTMLDivElement | null>(null);
  const pinnedBottom = useRef(true);
  const [unseenMessages, setUnseenMessages] = useState(false);
  const [streamCursor, setStreamCursor] = useState<{ id: string; cursor: string; generation: number } | null>(null);
  const streamFailures = useRef<{ id: string; count: number } | null>(null);
  // 同步记录断流中的会话与视图代际及当前恢复句柄，供业务快照发请求前判断是否升级为完整重连并及时停掉旧恢复。
  const disconnectedStream = useRef<{ id: string; generation: number } | null>(null);
  const activeRecoveryStop = useRef<(() => void) | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    const endPage = () => {
      timingTracker.endPage();
      forgetAutoSendTiming(activeId.current ?? "new");
    };
    window.addEventListener("pagehide", endPage);
    return () => {
      mounted.current = false;
      window.removeEventListener("pagehide", endPage);
      timingTracker.endPage();
      if (chatFocusFrame.current !== null) { cancelAnimationFrame(chatFocusFrame.current); chatFocusFrame.current = null; }
    };
  }, [timingTracker, forgetAutoSendTiming]);
  const draftId = conversationId ?? "new";
  const currentDraft = drafts[draftId] ?? { text: "", targetArtifactId: null, targetRevisionId: null };
  const visibleDraftSendId = currentDraft.draftSendId ?? legacyDraftSendId;
  const observedSends = useMemo(() => {
    try {
      const scope = draftSendScope(draftId, visibleDraftSendId, storageOwner);
      const current = readDraftSend(scope, visibleDraftSendId, storageOwner);
      const legacy = conversationId ? readLegacySend(conversationId, storageOwner) : null;
      const previous = pendingDraftSends(draftId, storageOwner)[0];
      return { current, retry: current?.state === "pending" ? { command: current.command, draftSendId: visibleDraftSendId, draftScope: scope }
        : legacy ? { command: legacy } : previous };
    } catch { return { current: null, retry: undefined }; }
  }, [conversationId, draftId, visibleDraftSendId, storageOwner, attachmentVersion]);
  const pendingForComposer = pendingSend[draftId] ?? observedSends.retry;
  const blocksCurrentDraft = Boolean(pendingForComposer && (pendingForComposer.draftSendId === visibleDraftSendId
    || (pendingForComposer.draftSendId === undefined && visibleDraftSendId.startsWith(legacyDraftSendId))));
  const consumeAcceptedDraft = useCallback((id: string, submittedId: string) => {
    setPendingSend(current => {
      if (current[id]?.draftSendId !== submittedId) return current;
      const next = { ...current }; delete next[id]; return next;
    });
    setDrafts(current => {
      const local = current[id];
      if (!local || (local.draftSendId ?? legacyDraftSendId) !== submittedId) return current;
      cancelDraftSave(id);
      return { ...current, [id]: loadEditableDraft(id, storageOwner) ?? { text: "", targetArtifactId: null, targetRevisionId: null } };
    });
  }, [cancelDraftSave, storageOwner]);
  useEffect(() => {
    if (observedSends.current?.state === "accepted") consumeAcceptedDraft(draftId, visibleDraftSendId);
  }, [draftId, observedSends.current?.state, visibleDraftSendId, consumeAcceptedDraft]);
  const readDraftUploads = useCallback((id: string) => {
    try { return draftUploads(id, storageOwner); }
    catch { return null; }
  }, [storageOwner]);
  const choices = useMemo(() => readDraftUploads(draftId), [draftId, readDraftUploads, attachmentVersion]);
  const legacyUploadsNeedSelection = useMemo(() => {
    try { return hasUnclaimedLegacyUploads(draftId, storageOwner); }
    catch { return false; }
  }, [draftId, storageOwner, attachmentVersion]);
  useEffect(() => {
    if (!choices) return;
    try { if (sealObservedLegacyUploads(choices)) refreshDraftUploads(); }
    catch { setActionError("无法保存旧版附件的核对状态，请恢复浏览器本地存储后重试。"); }
  }, [choices, refreshDraftUploads]);
  const readyUploads = choices?.flatMap(choice => choice.attachment ? [choice.attachment] : []) ?? [];
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const uploadsEntriesRef = useRef(uploads.entries);
  uploadsEntriesRef.current = uploads.entries;


  const refreshConversations = useCallback(async () => {
    try {
      const page = await agentApi.listConversations();
      if (mounted.current) {
        const activeItems = page.items.filter(item => !archivedIds.current.has(item.id));
        setConversations(current => mergeConversations(current, activeItems));
        if (!conversationPageLoaded.current) setConversationCursor(page.nextCursor);
        conversationPageLoaded.current = true;
      }
      return page.items;
    } catch (error) {
      if (mounted.current) setActionError(error instanceof Error ? error.message : "无法读取会话列表。");
      return [];
    }
  }, []);

  const refreshBootstrap = useCallback(async () => {
    const value = await agentApi.bootstrap();
    if (mounted.current) { setBootstrap(value); setBootError(""); }
  }, []);

  useEffect(() => {
    void refreshBootstrap().catch(error => {
      if (mounted.current) setBootError(error instanceof Error ? error.message : "无法连接工作台服务。");
    });
    void refreshConversations();
  }, [refreshBootstrap, refreshConversations]);

  // windowMode：undefined=沿用该会话已有窗口（事件/动作后的刷新）；"latest"=回到最新窗口；
  // 其他字符串=以该消息为锚点的定位窗口（作品库“回到对话”入口）。
  const refreshSnapshot = useCallback(async (id: string, resetStream = false, windowMode: "latest" | string | undefined = undefined, changedArtifactIds: readonly string[] = []) => {
    const generation = viewGeneration.current.token;
    const sequence = (reads.current.get(id) ?? 0) + 1;
    reads.current.set(id, sequence);
    const isAnchorWindow = typeof windowMode === "string" && windowMode !== "latest";
    // 在发请求前捕获断流事实：只有当前会话最新快照在断流后发起时才升级为完整 reset，
    // 断流前已在途、后台轮询或锚点窗口的快照不得误触发重订阅。
    const disconnectedBeforeRead = !isAnchorWindow
      && activeId.current === id
      && disconnectedStream.current?.id === id
      && disconnectedStream.current.generation === generation;
    const effectiveReset = resetStream || disconnectedBeforeRead;
    try {
      let anchorId: string | null = null;
      let anchorPage: Awaited<ReturnType<typeof agentApi.anchorMessages>> | null = null;
      if (isAnchorWindow) {
        anchorId = windowMode;
        anchorPage = await agentApi.anchorMessages(id, windowMode);
      }
      const snapshot = await agentApi.snapshot(id);
      const snapshotArrivedAt = performance.now();
      if (!mounted.current || reads.current.get(id) !== sequence || viewGeneration.current.token !== generation) return false;
      const known = cache.current.get(id);
      const changedMessages = snapshot.messages.items.filter(message => !known?.messages.some(old => old.id === message.id && old.revision >= message.revision));
      const staleRunOutputArtifactIds = snapshot.runs.items.flatMap(run =>
        run.outputRevisions
          .filter(ref => known?.artifacts.some(head => head.id === ref.artifactId && head.revisionId !== ref.revisionId))
          .map(ref => ref.artifactId),
      );
      const refresh = {
        artifacts: [...new Set([...changedArtifactIds, ...staleRunOutputArtifactIds, ...changedMessages.flatMap(message => message.references.artifacts.map(ref => ref.artifactId)), ...(effectiveReset ? known?.artifacts.map(item => item.id) ?? [] : [])])].filter(itemId => !snapshot.artifacts.items.some(item => item.id === itemId)),
        proposals: [...new Set([...changedMessages.flatMap(message => message.references.proposalIds), ...(effectiveReset ? known?.proposals.map(item => item.id) ?? [] : [])])].filter(itemId => !snapshot.proposals.items.some(item => item.id === itemId)),
        runs: [...new Set([...changedMessages.flatMap(message => message.references.runIds), ...(known?.runs.filter(run => effectiveReset || !runEnded(run.state) || (run.finance != null && run.finance.state !== "settled")).map(run => run.id) ?? [])])].filter(itemId => !snapshot.runs.items.some(item => item.id === itemId)),
      };
      // 同一补读入口用于快照、历史页和事件；一项失败不会拒绝整页。
      const refs = await hydrateReferences(snapshot.messages.items, {
        artifacts: mergeArtifacts(known?.artifacts ?? [], snapshot.artifacts.items), proposals: mergeProposals(known?.proposals ?? [], snapshot.proposals.items),
        runs: mergeRuns(known?.runs ?? [], snapshot.runs.items),
      }, revisionStore.values, refresh);
      if (!mounted.current || reads.current.get(id) !== sequence || viewGeneration.current.token !== generation) return false;
      const referencedArtifacts = refs.artifacts, referencedProposals = refs.proposals;
      const referencedRuns = refs.runs;
      rememberRevisions(id, refs.revisions);
      if (activeId.current === id) setReferenceErrors(current => ({ ...current, ...refs.errors }));
      const incomingArtifacts = mergeArtifacts(snapshot.artifacts.items, referencedArtifacts);
      const prior = cache.current.get(id) ?? EMPTY_VIEW;
      const windowAnchor = anchorId && anchorPage
        ? { messageId: anchorId, seq: Math.max(0, ...anchorPage.items.map(item => item.createdSequence)) }
        : windowMode === "latest" ? null : prior.windowAnchor;
      const windowSeq = windowAnchor?.seq ?? null;
      // 定位窗口内只见锚点及之前的消息；快照最新页里更晚的只作为窗口外事实，不进列表。
      const snapshotMessages = windowSeq === null ? snapshot.messages.items : snapshot.messages.items.filter(item => item.createdSequence <= windowSeq);
      let messages: Message[];
      if (windowMode === undefined) {
        messages = mergeMessages(prior.messages, snapshotMessages);
      } else {
        // 重建窗口时只保留新窗口内的 id，同一条消息仍按版本合并。
        const windowMessages = [...(anchorPage?.items ?? []), ...snapshotMessages];
        const windowIds = new Set(windowMessages.map(message => message.id));
        const knownInWindow = [...prior.messages, ...prior.requestMessages].filter(message => windowIds.has(message.id));
        messages = mergeMessages([], [...knownInWindow, ...windowMessages]);
      }
      // 请求状态独立于阅读窗口，切回会话重建窗口时仍保留此前的排队事实。
      const requestMessages = mergeMessages(prior.requestMessages, snapshot.messages.items.filter(message => message.requestId));
      const snapshotMessageIds = new Set(snapshot.messages.items.map(message => message.id));
      const snapshotTerminalRequestIds = resolveTerminalRequestIds([...messages, ...requestMessages]);
      const offPageQueued = (source: readonly Message[]) => source.filter(message => message.state === "queued"
        && !snapshotMessageIds.has(message.id)
        && !(message.requestId && snapshotTerminalRequestIds.has(message.requestId))).map(message => message.id);
      // 排队消息回到最新快照页后，已开始的单实体补读仍需等到终态；对应请求已出现终态消息时立即移除残留。
      const resolvedOffPage = new Set([...messages, ...requestMessages]
        .filter(message => (message.state !== "queued" && message.state !== "running")
          || Boolean(message.requestId && snapshotTerminalRequestIds.has(message.requestId)))
        .map(message => message.id));
      // 锚点页先于最新快照读取，快照游标可能已越过旧请求的终态事件。
      const queuedOffPageIds = [...new Set([...prior.queuedOffPage, ...offPageQueued(prior.messages),
        ...offPageQueued(prior.requestMessages), ...offPageQueued(anchorPage?.items ?? [])])]
        .filter(messageId => !resolvedOffPage.has(messageId));
      const next: ConversationView = {
        conversation: snapshot.conversation,
        messages,
        requestMessages,
        artifacts: mergeArtifacts(prior.artifacts, incomingArtifacts),
        proposals: mergeProposals(prior.proposals, mergeProposals(snapshot.proposals.items, referencedProposals)),
        runs: mergeRuns(prior.runs, mergeRuns(snapshot.runs.items, referencedRuns)),
        works: mergeWorks(prior.works, snapshot.works),
        materialBatches: mergeMaterialBatches(prior.materialBatches, snapshot.materialBatches),
        activeRequestId: snapshot.activeRequestId,
        olderCursor: anchorPage
          ? anchorPage.nextCursor
          : windowMode === "latest" || !prior.conversation.id ? snapshot.messages.nextCursor ?? null : prior.olderCursor,
        artifactCursor: prior.conversation.id ? prior.artifactCursor : snapshot.artifacts.nextCursor,
        proposalCursor: prior.conversation.id ? prior.proposalCursor : snapshot.proposals.nextCursor,
        runCursor: prior.conversation.id ? prior.runCursor : snapshot.runs.nextCursor,
        // 会话内新作品会把更早的顶出 50 件窗口，快照的续拉游标随之出现：null 只代表当时没有更早。
        workCursor: prior.conversation.id ? prior.workCursor ?? snapshot.worksNextCursor : snapshot.worksNextCursor,
        windowAnchor,
        queuedOffPage: queuedOffPageIds,
      };
      cache.current.set(id, next);
      const changed = prior.conversation.id ? incomingArtifacts.filter(item => {
        const before = prior.artifacts.find(old => old.id === item.id);
        return !before || before.revisionNumber < item.revisionNumber;
      }) : [];
      for (const item of changed) setNotices(current => appendNotice(current, id, item.id));
      if (activeId.current !== id) return true;
      for (const item of changedMessages) {
        if (hasPersistedReply(item) && (windowSeq === null || item.createdSequence <= windowSeq)
          && timingTracker.needsFirstArrival(id, item.requestId, "persisted") && hasReadableMarkdownText(item.text)) {
          timingTracker.markFirstVisibleArrival(id, item.requestId, item.text.length, "persisted", snapshotArrivedAt);
        }
      }
      setView(next);
      const terminal = (requestId: string) => next.requestMessages.some(message => message.requestId === requestId && ["completed", "failed", "stopped"].includes(message.state));
      if (streamingId.current !== null && terminal(streamingId.current)) setStreamingRequest(null);
      setDraftPanels(current => Object.fromEntries(Object.entries(current).filter(([, draft]) => !terminal(draft.requestId))));
      setContextNote(current => current && !terminal(current.requestId) ? current : null);
      setRequestProgress(current => current && !terminal(current.requestId) ? current : null);
      // 首次进入已有对话也直接展示最近产出（含回合进行中进入，S1-13「不抢旧阅读」）；已有阅读位置始终优先。
      // 有创作事项时默认呈现阶段工作台，产物页签点击后再看单件产物；
      // 已在观看的会话内，回合未落定时新到的独立产物不抢选（焦点留在当前视图）；作品首次出现时，若用户未手动点开过独立产物，清掉自动选中直达总览。
      const firstPreview = changed[0] ?? incomingArtifacts[0];
      const arrivalMidTurn = Boolean(changed.length) && Boolean(next.activeRequestId);
      if (!selectionRef.current && firstPreview && !next.works.length && !arrivalMidTurn) setSelection({ artifactId: firstPreview.id, revisionId: firstPreview.revisionId });
      if (next.works.length && !prior.works.length && userArtifactOpens.current === 0 && selectionRef.current) setSelection(null);
      // 定位窗口里更晚的消息由窗口横幅提示，不再额外弹“回到最新消息”气泡。
      const arrived = snapshot.messages.items.filter(item => !prior.messages.some(old => old.id === item.id));
      if (windowSeq === null && !pinnedBottom.current && arrived.length) setUnseenMessages(true);
      if (chatHiddenRef.current && arrived.some(item => item.role !== "user")) setChatUnread(true);
      if (effectiveReset) {
        if (disconnectedStream.current?.id === id && disconnectedStream.current.generation === generation) {
          disconnectedStream.current = null;
        }
        activeRecoveryStop.current?.();
      }
      setStreamCursor(current => !current || current.id !== id || effectiveReset
        ? { id, cursor: snapshot.eventCursor, generation: (current?.generation ?? 0) + 1 } : current);
      const unsynced = refresh.artifacts.some(itemId => refs.errors[`artifact:${itemId}`])
        || refresh.proposals.some(itemId => refs.errors[`proposal:${itemId}`]) || refresh.runs.some(itemId => refs.errors[`run:${itemId}`]);
      const stillDisconnected = disconnectedStream.current?.id === id && disconnectedStream.current.generation === generation;
      if (!stillDisconnected) {
        setConnectionState(unsynced ? "部分最新状态尚未同步，请重新连接。当前阅读和草稿已保留。" : "");
      } else if (unsynced) {
        setConnectionState("部分最新状态尚未同步，请重新连接。当前阅读和草稿已保留。");
      }
      return true;
    } catch (error) {
      if (!mounted.current || activeId.current !== id || reads.current.get(id) !== sequence || viewGeneration.current.token !== generation) return false;
      setConnectionState(error instanceof AgentApiError ? error.message : "连接暂不可用。已保留当前阅读和草稿。");
      return false;
    }
  }, []);

  const snapshotBatch = useRef<{ timer?: number; pending: boolean; reading: boolean; artifacts: Set<string> }>({ pending: false, reading: false, artifacts: new Set() });
  const scheduleSnapshot = useCallback((id: string, artifactIds: readonly string[] = []) => {
    const batch = snapshotBatch.current;
    const generation = viewGeneration.current.token;
    batch.pending = true;
    artifactIds.forEach(artifactId => batch.artifacts.add(artifactId));
    const flush = async () => {
      if (!mounted.current || activeId.current !== id || viewGeneration.current.token !== generation) return;
      delete batch.timer; batch.reading = true; batch.pending = false;
      const artifacts = [...batch.artifacts]; batch.artifacts.clear();
      await refreshSnapshot(id, false, undefined, artifacts);
      batch.reading = false;
      if (batch.pending) batch.timer = window.setTimeout(() => void flush(), 120);
    };
    if (!batch.reading && batch.timer === undefined) batch.timer = window.setTimeout(() => void flush(), 120);
  }, [refreshSnapshot]);

  const readEventEntity = useCallback(async (id: string, event: Pick<BusinessEvent, "kind" | "entityId"> & Partial<Pick<BusinessEvent, "notification" | "entityVersion">>, options?: {
    staleGenerationAllowed?: boolean; readHead?: (artifactId: string, version?: number) => Promise<ArtifactHead>;
  }) => {
    const generation = viewGeneration.current.token;
    try {
      const readHead = options?.readHead ?? agentApi.readArtifactHead;
      const entity = event.kind === "artifact.delivered" ? await readHead(event.entityId, event.entityVersion)
        : event.kind === "message.changed" ? await agentApi.readMessage(event.entityId)
        : event.kind === "proposal.changed" ? await agentApi.readProposal(event.entityId) : event.kind === "run.changed" ? await agentApi.readRun(event.entityId)
        : event.kind === "work.changed" ? await agentApi.readWork(event.entityId)
        : event.kind === "material.changed" ? await agentApi.readMaterialBatch(event.entityId) : await agentApi.readConversation(id);
      const entityArrivedAt = performance.now();
      // 后台离页补读允许跨代际落地：它是按事实的和解读取，结果只按 id+版本向前合并
      // （旧版本不覆盖新版本），setView 受 activeId 约束；会话往返（代际 +1）若吞掉该合并，
      // 离页 queued 消息会在重建窗口里丢失且没有重试路径（A' 竞态）。活动 SSE 路径仍受代际守卫。
      if (!mounted.current || (!options?.staleGenerationAllowed && viewGeneration.current.token !== generation)) return;
      const known = cache.current.get(id);
      if (!known) return;
      const message = event.kind === "message.changed" ? entity as Message : null;
      const proposal = event.kind === "proposal.changed" ? entity as Proposal : null;
      const run = event.kind === "run.changed" ? entity as Run : null;
      const work = event.kind === "work.changed" ? entity as Work : null;
      // 独立认可可只发用户消息事件，其 head 上的认可投影会变。run.changed 产出新修订时同步刷新其 head，避免产物列表滞留旧版。
      const refreshHeads = [...new Set([
        ...(message?.references.artifacts.filter(ref => message.role !== "assistant"
          || known.artifacts.some(head => head.id === ref.artifactId && head.revisionId !== ref.revisionId)).map(ref => ref.artifactId) ?? []),
        ...(run?.outputRevisions.filter(ref => known.artifacts.some(head => head.id === ref.artifactId && head.revisionId !== ref.revisionId)).map(ref => ref.artifactId) ?? []),
      ])];
      const refs = message || proposal || run ? await hydrateReferences(message ? [message] : [], {
        artifacts: known.artifacts, proposals: proposal ? mergeProposals(known.proposals, [proposal]) : known.proposals,
        runs: run ? mergeRuns(known.runs, [run]) : known.runs,
      }, revisionStore.values, { artifacts: refreshHeads }, readHead) : null;
      // work.changed 发现新产物/升版 head 时只补读 head（不预读未展开作品的修订正文，且保留当前用户选择）。
      const workArtifactIds = work
        ? [...new Set(work.reviewGroups.flatMap(group => group.items.flatMap(item =>
            [item.draft, item.approved, item.finalizedSource].flatMap(src => {
              if (src?.kind !== "artifact_revision") return [];
              const existing = known.artifacts.find(head => head.id === src.artifactId);
              return !existing || existing.revisionId !== src.revisionId ? [src.artifactId] : [];
            }),
          )))]
        : [];
      const workDiscoveredHeads = workArtifactIds.length
        ? (await Promise.all(workArtifactIds.map(artifactId => readHead(artifactId).catch(() => null))))
            .filter((head): head is ArtifactHead => head !== null)
        : [];
      const batches = event.kind === "material.changed" ? [entity as MaterialBatch] : await Promise.all(
        (message?.references.materialBatchIds ?? []).filter(batchId => !known.materialBatches.some(batch => batch.batchId === batchId)).map(agentApi.readMaterialBatch));
      if (!mounted.current || (!options?.staleGenerationAllowed && viewGeneration.current.token !== generation)) return;
      const prior = cache.current.get(id);
      if (!prior) return;
      const next = { ...prior };
      if (refs) {
        next.artifacts = mergeArtifacts(prior.artifacts, refs.artifacts.filter(item => !known.artifacts.includes(item)));
        for (const item of next.artifacts) {
          const old = prior.artifacts.find(artifact => artifact.id === item.id);
          if (!old || old.revisionNumber < item.revisionNumber) setNotices(current => appendNotice(current, id, item.id));
        }
        next.proposals = mergeProposals(prior.proposals, refs.proposals.filter(item => !known.proposals.includes(item)));
        next.runs = mergeRuns(prior.runs, refs.runs.filter(item => !known.runs.includes(item)));
        rememberRevisions(id, refs.revisions);
        if (activeId.current === id && Object.keys(refs.errors).length) {
          setReferenceErrors(current => ({...current, ...refs.errors}));
          if (!options?.staleGenerationAllowed) scheduleSnapshot(id, message?.references.artifacts.map(ref => ref.artifactId));
        }
      }
      if (workDiscoveredHeads.length) {
        next.artifacts = mergeArtifacts(next.artifacts, workDiscoveredHeads);
        for (const item of workDiscoveredHeads) {
          const old = prior.artifacts.find(artifact => artifact.id === item.id);
          if (!old || old.revisionNumber < item.revisionNumber) setNotices(current => appendNotice(current, id, item.id));
        }
      }
      if (batches.length) next.materialBatches = mergeMaterialBatches(prior.materialBatches, batches.map(batch => ({
        batchId: batch.batchId, requestId: batch.requestId, messageId: batch.messageId, query: batch.query,
        retrievedAt: batch.retrievedAt, resultCount: batch.results.length,
      })));
      if (event.kind === "conversation.changed") {
        const conversation = entity as Conversation;
        if (conversation.revision >= prior.conversation.revision) next.conversation = conversation;
        setConversations(current => mergeConversations(current, [conversation]));
      }
      if (entity && event.kind === "artifact.delivered") {
        next.artifacts = mergeArtifacts(prior.artifacts, [entity as ArtifactHead]);
        // 有创作事项时新产物进入阶段工作台呈现，不抢占当前阅读。
        if (event.notification !== "quiet" && activeId.current === id && !selectionRef.current && !prior.works.length && !(entity as ArtifactHead).workId) {
          const artifact = entity as ArtifactHead; setSelection({ artifactId: artifact.id, revisionId: artifact.revisionId });
        }
      }
      // 定位窗口：晚于锚点的新消息只提示不插入（横幅提供回到最新入口），窗口内更新照常合并。
      if (message) {
        if (message.requestId) next.requestMessages = mergeMessages(prior.requestMessages, [message]);
        const windowSeq = prior.windowAnchor?.seq ?? null;
        if (windowSeq === null || (entity as Message).createdSequence <= windowSeq) {
          next.messages = mergeMessages(prior.messages, [message]);
          if (activeId.current === id && hasPersistedReply(message)
            && timingTracker.needsFirstArrival(id, message.requestId, "persisted") && hasReadableMarkdownText(message.text)) {
            timingTracker.markFirstVisibleArrival(id, message.requestId, message.text.length, "persisted", entityArrivedAt);
          }
        }
        const effective = next.requestMessages.find(item => item.id === message.id);
        const requestAlreadyTerminal = Boolean(effective?.requestId && resolveTerminalRequestIds(next.requestMessages).has(effective.requestId));
        if (effective?.requestId && ["completed", "failed", "stopped"].includes(effective.state)) {
          if (next.activeRequestId === effective.requestId) next.activeRequestId = null;
          next.queuedOffPage = prior.queuedOffPage.filter(messageId => {
            if (messageId === effective.id) return false;
            const queuedMsg = next.requestMessages.find(item => item.id === messageId) ?? next.messages.find(item => item.id === messageId);
            return queuedMsg?.requestId !== effective.requestId;
          });
          if (activeId.current === id) {
            if (streamingId.current === effective.requestId) setStreamingRequest(null);
            setDraftPanels(current => Object.fromEntries(Object.entries(current).filter(([, draft]) => draft.requestId !== effective.requestId)));
            setContextNote(current => current?.requestId === effective.requestId ? null : current);
            setRequestProgress(current => current?.requestId === effective.requestId ? null : current);
          }
        } else if (effective?.role === "user" && effective.requestId && effective.state === "running" && !requestAlreadyTerminal) {
          next.activeRequestId = effective.requestId;
        }
        if (activeId.current === id && !prior.messages.some(old => old.id === message.id)) {
          // 抽屉收起或聚焦审片期间的新回复点亮未读：不受钉底滚动影响（隐藏面板恒钉底）。
          if (chatHiddenRef.current && message.role !== "user") setChatUnread(true);
          if (windowSeq === null && !pinnedBottom.current) setUnseenMessages(true);
        }
      }
      if (event.kind === "work.changed") next.works = mergeWorks(prior.works, [entity as Work]);
      cache.current.set(id, next);
      if (activeId.current === id) setView(next);
      return message?.revision;
    } catch {
      if (!mounted.current || activeId.current !== id || viewGeneration.current.token !== generation) return;
      setConnectionState("最新状态尚未同步，正在补读。当前阅读和草稿已保留。");
      // 离页补读失败由定向轮询重试，最新快照不保证包含该消息。
      if (!options?.staleGenerationAllowed) scheduleSnapshot(id);
    }
  }, [scheduleSnapshot]);

  // 一条当前 SSE；离开的在途会话按事实轮询，避免几十条 EventSource 占满浏览器连接。
  // 同一会话合并在途补读（finally 释放）：慢响应不再每 tick 叠加新请求，也就不会被更新的序号丢弃（R3）。
  // 标签页隐藏时暂停轮询，切回前台时立即补读一次。
  useEffect(() => {
    const inFlight = new Set<string>();
    const tick = () => {
      if (document.visibilityState === "hidden") return;
      for (const [id, item] of cache.current) {
        if (inFlight.has(id)) continue;
        const hasOffPageRequests = item.queuedOffPage.length > 0;
        const needsBackgroundSnapshot = id !== activeId.current && (hasOffPageRequests || item.activeRequestId !== null
          || item.messages.some(message => message.state === "queued")
          || item.runs.some(run => !runEnded(run.state) || (run.finance != null && run.finance.state !== "settled")));
        if (!needsBackgroundSnapshot && !hasOffPageRequests) continue;
        inFlight.add(id);
        void (async () => {
          if (needsBackgroundSnapshot) await refreshSnapshot(id);
          // 旧 queued 消息已离开最新快照页：复用 message.changed 的单实体读取合并缝取回真实终态，
          // 当前会话也保留这些定向补读，切回时短暂读取失败不会卡住排队条。
          for (const messageId of cache.current.get(id)?.queuedOffPage ?? []) {
            await readEventEntity(id, { kind: "message.changed", entityId: messageId }, { staleGenerationAllowed: true });
          }
        })().finally(() => { inFlight.delete(id); });
      }
    };
    let timer: number | undefined;
    const syncTimer = () => {
      if (document.visibilityState === "hidden") {
        if (timer !== undefined) { window.clearInterval(timer); timer = undefined; }
        return;
      }
      if (timer === undefined) timer = window.setInterval(tick, 2000);
    };
    const onVisibility = () => {
      syncTimer();
      if (document.visibilityState !== "hidden") tick();
    };
    syncTimer();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [refreshSnapshot, readEventEntity]);

  useEffect(() => {
    return () => {
      if (conversationId) timingTracker.abandonConversation(conversationId);
      forgetAutoSendTiming(conversationId ?? "new");
    };
  }, [conversationId, page, timingTracker, forgetAutoSendTiming]);

  useEffect(() => {
    flushDraftSaves();
    if (streamFailures.current?.id !== conversationId) streamFailures.current = null;
    cache.current.activate(conversationId);
    setRevisionCache(revisionStore.activate(conversationId));
    setView(conversationId ? cache.current.get(conversationId) ?? EMPTY_VIEW : EMPTY_VIEW);
    openIntent.current++;
    userArtifactOpens.current = 0;
    setSelection(null); setReviewNavigation(null); setFeedbackOpen(false); setInspectedRun(null); setProposalsOpen(false); setProposalTarget(null); setRebindBlockedByProposal({}); proposalDraftsRef.current.clear(); setFinishedVideoFeedback(null); setPlaybackAnchor(null); setStreamingRequest(null); setStreamCursor(null);
    disconnectedStream.current = null;
    activeRecoveryStop.current?.();
    setDraftPanels({}); setContextNote(null); setRequestProgress(null); setReferenceErrors({}); setReviewReceipts({}); setConnectionState(""); setStreamDisconnected(false);
    const navigation = draftNavigation.current;
    draftNavigation.current = null;
    setActionError(navigation?.id === conversationId ? navigation.sendError ?? "" : "");
    if (navigation?.id !== conversationId) setSkillId(null);
    setUnseenMessages(false); pinnedBottom.current = true;
    setSelectedWorkId(null); lastSelectedWork.current = null; setOpenBatchId(null);
    if (!conversationId) return;
    preloadWorkStageSurface();
    const stored = loadEditableDraft(conversationId, storageOwner);
    setDrafts(current => ({ ...current, [conversationId]: current[conversationId] ?? stored ?? { text: "", targetArtifactId: null, targetRevisionId: null } }));
    try {
      // 恢复上次真实视图（阶段工作台/独立产物/素材详情/制作记录）；旧格式只有产物选择，按产物视图解释。
      const reading = loadReadingView(conversationId, storageOwner);
      if (reading?.entry === "artifact" && reading.artifactId && reading.revisionId) setSelection({ artifactId: reading.artifactId, revisionId: reading.revisionId });
      else if (reading?.entry === "run" && reading.runId) setInspectedRun(reading.runId);
      if (reading?.workId) setSelectedWorkId(reading.workId);
      if (reading?.batchId) setOpenBatchId(reading.batchId);
    } catch { /* 本地草稿不可用时仍可继续访问持久业务数据。 */ }
    // 锚点参数决定进入哪种窗口：有 anchor=定位窗口（作品库回到对话），没有=最新窗口。
    const batch = snapshotBatch.current;
    window.clearTimeout(batch.timer);
    snapshotBatch.current = { pending: false, reading: false, artifacts: new Set() };
    const entryGeneration = viewGeneration.current.token;
    const stopEntryRecovery = recoverSnapshot(() => refreshSnapshot(conversationId, true, anchorParam ?? "latest"),
      () => {
        if (activeId.current === conversationId && viewGeneration.current.token === entryGeneration) {
          setConnectionState("暂时无法恢复连接。草稿已保留，可以重新连接；网络恢复或回到页面时会再次尝试。");
        }
      });
    const stopRecovery = () => {
      stopEntryRecovery();
      if (activeRecoveryStop.current === stopRecovery) activeRecoveryStop.current = null;
    };
    activeRecoveryStop.current = stopRecovery;
    return () => { stopRecovery(); window.clearTimeout(snapshotBatch.current.timer); };
  }, [conversationId, anchorParam, refreshSnapshot]);

  useEffect(() => {
    if (!streamCursor || streamCursor.id !== conversationId) return;
    let stopRecovery: (() => void) | undefined;
    let reconnectTimer: number | undefined;
    let stableTimer: number | undefined;
    let disposed = false;
    let disconnected = false;
    let deltaTimer: number | undefined;
    let deltaText = "";
    let awaitingSentence = true;
    let lastDelta = -1;
    let deltaRequest = "";
    const seen = new Set<string>();
    const id = streamCursor.id;
    const streamGeneration = viewGeneration.current.token;
    const stopThisRecovery = () => {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      stopRecovery?.();
      stopRecovery = undefined;
      if (activeRecoveryStop.current === stopThisRecovery) activeRecoveryStop.current = null;
    };
    const readingMessages = new Map<string, Promise<number | undefined>>();
    const readingHeads = new Map<string, Promise<ArtifactHead>>();
    const readHead = (artifactId: string, version?: number) => {
      const pending = readingHeads.get(artifactId);
      // 引用可加入该会话正在读取的 head；新的交付事件必须重新观察可变的 head。
      if (version === undefined && pending) return pending;
      const reading = agentApi.readArtifactHead(artifactId).finally(() => {
        if (readingHeads.get(artifactId) === reading) readingHeads.delete(artifactId);
      });
      readingHeads.set(artifactId, reading);
      return reading;
    };
    const contextSequences = new Map<string, number>();
    const live = (requestId: string) => !cache.current.get(id)?.requestMessages.some(message => message.requestId === requestId && ["completed", "failed", "stopped"].includes(message.state));
    if (disconnectedStream.current?.id === id && disconnectedStream.current.generation === streamGeneration) {
      disconnectedStream.current = null;
    }
    activeRecoveryStop.current?.();
    setStreamDisconnected(false);
    const activeOnSubscribe = cache.current.get(id)?.activeRequestId ?? null;
    const subscription = subscribeEvents(id, streamCursor.cursor, {
      onOpen: () => {
        if (disposed || disconnected || activeId.current !== id) return;
        timingTracker.markStreamSubscribed(id, activeOnSubscribe);
        window.clearTimeout(stableTimer);
        stableTimer = window.setTimeout(() => {
          if (streamFailures.current?.id === id) streamFailures.current = null;
        }, 1500);
      },
      onBusiness: event => {
        if (disposed || disconnected || activeId.current !== id || seen.has(event.eventId)) return;
        seen.add(event.eventId);
        if (seen.size > 2000) {
          let removeCount = seen.size - 1000;
          for (const oldId of seen) {
            seen.delete(oldId);
            if (--removeCount <= 0) break;
          }
        }
        if (event.kind === "artifact.delivered" && event.notification === "new_output") setNotices(current => appendNotice(current, id, event.entityId));
        if (event.kind !== "message.changed") { void readEventEntity(id, event, { readHead }); return; }
        // 同一条消息的 GET 和引用补读一起完成。若新事件超过实际返回的 revision，再读一次。
        const previous = readingMessages.get(event.entityId);
        const read = async (version?: number) => {
          if (disposed || disconnected || activeId.current !== id) return;
          if (version !== undefined && version >= event.entityVersion) return version;
          const view = cache.current.get(id);
          const loaded = view?.requestMessages.find(message => message.id === event.entityId)
            ?? view?.messages.find(message => message.id === event.entityId);
          if (loaded?.role === "assistant" && loaded.revision >= event.entityVersion) return loaded.revision;
          return readEventEntity(id, event, { readHead });
        };
        const reading = previous ? previous.then(read) : read();
        readingMessages.set(event.entityId, reading);
        void reading.finally(() => { if (readingMessages.get(event.entityId) === reading) readingMessages.delete(event.entityId); });
      },
      onDelta: delta => {
        if (disposed || disconnected || activeId.current !== id || !live(delta.requestId)) return;
        if (delta.requestId !== deltaRequest) {
          window.clearTimeout(deltaTimer);
          deltaTimer = undefined;
          deltaRequest = delta.requestId; lastDelta = -1; deltaText = ""; awaitingSentence = true;
        }
        // 服务端在慢连接上会收流而非丢帧，但重连后可能从流中段继续收到暂态增量；
        // 没见过本轮第 0 帧、也不是新段开头（replace）的增量一律不拼接，避免拼错进行中的回复。
        // continuation 是同一逻辑增量的后续小片（慢连接回放）：序号必须等于当前尾帧才追加，不推进序号。
        if (delta.continuation) {
          if (lastDelta < 0 || delta.sequence !== lastDelta) return;
          deltaText += delta.text;
        } else {
          if (lastDelta < 0 && delta.sequence > 0 && !delta.replace) return;
          if (delta.sequence <= lastDelta) return;
          lastDelta = delta.sequence;
          deltaText = (delta.replace ? "" : deltaText) + delta.text;
          if (delta.replace) {
            awaitingSentence = true;
            timingTracker.forgetUnpaintedDelta(delta.requestId);
          }
        }
        const firstText = timingTracker.needsFirstArrival(id, delta.requestId, "delta") && hasReadableMarkdownText(deltaText);
        if (firstText) {
          timingTracker.markFirstVisibleArrival(id, delta.requestId, delta.text.length, "delta");
        }
        // 首句常跨两三个增量。只额外提前一次，长文仍按原有频率合批。
        const opening = awaitingSentence ? deltaText.slice(0, 256) : "";
        const firstSentence = /\S(?:[。！？!?]|\.(?=\s|$)|\n)/u.test(opening) && hasReadableMarkdownText(opening);
        if (firstSentence || deltaText.length >= 256) awaitingSentence = false;
        const immediate = firstText || firstSentence;
        if (immediate) {
          window.clearTimeout(deltaTimer);
          deltaTimer = undefined;
        }
        if (deltaTimer === undefined) deltaTimer = window.setTimeout(() => {
          deltaTimer = undefined;
          if (!disposed && !disconnected && live(deltaRequest)) {
            if (timingTracker.hasPendingPaint(deltaRequest) && !hasReadableMarkdownText(deltaText)) timingTracker.forgetUnpaintedDelta(deltaRequest);
            if (streamingId.current !== deltaRequest) { streamingId.current = deltaRequest; setStreamingRequestId(deltaRequest); }
            streamingText.current = deltaText;
            streamingSink.current?.push(deltaRequest, deltaText);
          }
        }, immediate ? 0 : 80);
      },
      onDraft: draft => {
        if (disposed || disconnected || activeId.current !== id || !live(draft.requestId)) return;
        setDraftPanels(current => mergeDraftFrames(current, draft));
      },
      onContextStatus: status => {
        if (disposed || disconnected || activeId.current !== id || !live(status.requestId) || status.sequence <= (contextSequences.get(status.requestId) ?? -1)) return;
        contextSequences.set(status.requestId, status.sequence);
        setContextNote(status);
      },
      onProgress: progress => {
        if (disposed || disconnected || activeId.current !== id || !live(progress.requestId)) return;
        setRequestProgress(current => current?.requestId === progress.requestId && current.sequence >= progress.sequence ? current : progress);
      },
      onReset: reason => {
        if (disposed || disconnected || activeId.current !== id) return;
        disconnected = true;
        disconnectedStream.current = { id, generation: streamGeneration };
        // 推进本会话快照序号，确保断流前已在途的普通快照返回时被丢弃，不覆盖视图或空清重连提示。
        reads.current.set(id, (reads.current.get(id) ?? 0) + 1);
        setStreamDisconnected(true);
        window.clearTimeout(stableTimer);
        window.clearTimeout(deltaTimer);
        deltaTimer = undefined;
        timingTracker.handleStreamReset(id);
        forgetAutoSendTiming(id);
        setStreamingRequest(null); setDraftPanels({}); setContextNote(null); setRequestProgress(null); setReferenceErrors({}); setConnectionState("连接已中断，正在重新同步…");
        activeRecoveryStop.current?.();
        activeRecoveryStop.current = stopThisRecovery;
        const recover = () => {
          if (disposed || activeId.current !== id || disconnectedStream.current?.id !== id || disconnectedStream.current.generation !== streamGeneration) return;
          stopRecovery = recoverSnapshot(() => refreshSnapshot(id, true),
            () => {
              if (disposed || activeId.current !== id || disconnectedStream.current?.id !== id || disconnectedStream.current.generation !== streamGeneration) return;
              setConnectionState("连接尚未恢复，当前阅读和草稿已保留。可手动重连；网络恢复后也会再试。");
            });
        };
        const failures = streamFailures.current?.id === id ? streamFailures.current.count : 0;
        if (reason !== "offline") streamFailures.current = { id, count: failures + 1 };
        // 快照可用不代表 SSE 恢复；新订阅稳定前，同一会话继续沿用失败次数。
        if (reason === "offline" || (reason === "cursor" && failures === 0)) recover();
        else reconnectTimer = window.setTimeout(recover, 300 * 2 ** Math.min(failures, 4));
      },
    });
    return () => {
      disposed = true;
      subscription.close();
      stopThisRecovery();
      window.clearTimeout(stableTimer);
      window.clearTimeout(deltaTimer);
      if (!disconnected) timingTracker.abandonConversation(id);
    };
  }, [conversationId, streamCursor, refreshSnapshot, readEventEntity, timingTracker, forgetAutoSendTiming]);

  const selectedRevision = selection ? revisionCache[`${selection.artifactId}:${selection.revisionId}`] : undefined;
  // 预览身份是固定修订，读取结果只进入不可变缓存；新 head 不改变正在看的版本。
  useEffect(() => {
    // 刷新恢复的旧作品可能不在首页；会话快照先就绪，补读才有可合并的位置。
    if (page !== "chat" || !selection || !conversationId || view.conversation.id !== conversationId) return;
    const key = `${selection.artifactId}:${selection.revisionId}`;
    const errKey = `revision:${key}`;
    const generation = viewGeneration.current.token;
    let disposed = false;
    // 打开制作记录不取消原作品读取；返回时仍使用这份固定修订。
    const current = () => !disposed && mounted.current && viewGeneration.current.token === generation;
    setReferenceErrors(existing => {
      if (!(errKey in existing)) return existing;
      const next = { ...existing };
      delete next[errKey];
      return next;
    });
    void Promise.all([
      !view.artifacts.some(item => item.id === selection.artifactId) ? agentApi.readArtifactHead(selection.artifactId).then(head => {
        if (!current()) return;
        const prior = cache.current.get(conversationId); if (!prior) return;
        const next = { ...prior, artifacts: mergeArtifacts(prior.artifacts, [head]) };
        cache.current.set(conversationId, next); setView(next);
      }) : Promise.resolve(),
      !selectedRevision ? agentApi.readRevision(selection.artifactId, selection.revisionId).then(revision => {
        if (current()) rememberRevisions(conversationId, { [key]: revision });
      }) : Promise.resolve(),
    ]).catch(error => {
      if (!current()) return;
      const msg = error instanceof Error ? error.message : "无法读取产物。";
      setReferenceErrors(existing => ({ ...existing, [errKey]: msg }));
      setActionError(msg);
    });

    return () => { disposed = true; };
  }, [selection, conversationId, view.conversation.id, page, revisionReadAttempt]);

  // 总览保持多作品入口；修订由可见卡片及单件审阅按需读取，不随快照批量拉取。

  // 当前阅读入口按会话持久（阶段工作台/独立产物/素材详情/制作记录）；关闭视图即同步更新，
  // 刷新回到最后真实视图，不复活已关闭的旧产物（B03）。
  useEffect(() => {
    if (!conversationId || view.conversation.id !== conversationId) return;
    const next: ReadingView | null = inspectedRun
      ? { entry: "run", workId: selectedWorkId, artifactId: null, revisionId: null, runId: inspectedRun, batchId: openBatchId }
      : selection
        ? { entry: "artifact", workId: selectedWorkId, artifactId: selection.artifactId, revisionId: selection.revisionId, runId: null, batchId: openBatchId }
        : openBatchId
          ? { entry: "batch", workId: selectedWorkId, artifactId: null, revisionId: null, runId: null, batchId: openBatchId }
          : view.works.length || selectedWorkId
            ? { entry: "work", workId: selectedWorkId, artifactId: null, revisionId: null, runId: null, batchId: openBatchId }
            : null;
    if (next) saveReadingView(conversationId, next, storageOwner);
    else clearReadingView(conversationId, storageOwner);
  }, [conversationId, view.conversation.id, view.works.length, selection, inspectedRun, selectedWorkId, openBatchId]);

  // 点击新建时就隔离输入。创建请求、地址切换和输入框挂载是三个不同的时点。
  const ownsComposer = () => !creatingConversation.current && composerEpoch.current === composerToken
    && viewGeneration.current.token === routeToken && mounted.current;
  const routeToken = viewGeneration.current.token;
  const rememberTransfer = (pending: Transfer) => {
    creatingConversation.current = pending;
    setTransition(pending);
    try { sessionStorage.setItem(agentStorageKey("pending-create", "new", storageOwner), JSON.stringify({ text: pending.text, draftSendId: pending.command, welcomeDraftId: pending.welcomeDraftId })); }
    catch { setActionError("暂存只在本页有效，请勿刷新。"); }
  };
  const forgetTransfer = () => {
    try { sessionStorage.removeItem(agentStorageKey("pending-create", "new", storageOwner)); }
    catch { setActionError("无法清除浏览器中的暂存，请核对草稿。"); }
  };
  const abandonTransfer = () => {
    const pending = creatingConversation.current;
    if (!pending) return;
    creatingConversation.current = null;
    composerEpoch.current++;
    setTransition(null);
    setRecovery(pending);
  };
  useLayoutEffect(() => {
    const pending = creatingConversation.current;
    if (!pending) return;
    if (pending.destination !== conversationId) {
      if (pending.origin !== draftId) abandonTransfer();
      return;
    }
    const id = pending.destination;
    // 恢复时当前路由不一定是发起页，首页还可能已有后写的草稿。
    const storedWelcome = loadEditableDraft("new", storageOwner);
    const welcome = pending.welcomeDraftId !== undefined
      && pending.welcomeDraftId === (draftsRef.current.new.draftSendId ?? legacyDraftSendId)
      && (!storedWelcome || storedWelcome.draftSendId === pending.welcomeDraftId);
    const existing = loadEditableDraft(id, storageOwner) ?? draftsRef.current[id];
    if (existing && (existing.text || existing.librarySelections?.length || existing.targetWorkId || existing.targetArtifactId || existing.proposalId)) {
      abandonTransfer();
      setActionError("新对话已有另一份草稿，未覆盖。请核对暂存内容。");
      return;
    }
    const draft = { ...(welcome ? draftsRef.current.new : { targetArtifactId: null, targetRevisionId: null }),
      text: pending.text, draftSendId: agentApi.newCommandId() };
    if (welcome) {
      cancelDraftSave("new");
      moveDraftUploads("new", id, storageOwner);
      uploads.bindSelection("new", id);
      clearDraft("new", storageOwner);
      refreshDraftUploads();
    }
    saveComposerDraft(id, draft, storageOwner);
    setDrafts(current => ({ ...current, [id]: draft, ...(welcome ? { new: { text: "", targetArtifactId: null, targetRevisionId: null } } : {}) }));
    uploads.stage(id, pending.files);
    forgetTransfer();
    creatingConversation.current = null;
    composerEpoch.current++;
    setTransition(null);
    setRecovery(null);
    composerInput.current?.focus({ preventScroll: true });
  }, [conversationId, transition]);

  const currentTransfer = () => creatingConversation.current;
  const createConversation = async (resume?: Transfer) => {
    if (creatingConversation.current || (draftId === "new" && (sending.current.has("new") ||
        uploadsEntriesRef.current.some(job => job.owner === "new" && job.confirmedAt !== null)))) {
      setActionError("请等待当前对话绑定完成。");
      return;
    }
    if (recovery && !resume) { setActionError("上次新建尚未完成，请先恢复或放弃新对话草稿。"); return; }
    preloadWorkStageSurface();
    flushDraftSaves(draftId);
    setLibraryPickerOpen(false);
    setRecovery(null);
    setActionError("");
    const command = resume?.command ?? agentApi.newCommandId();
    composerEpoch.current++;
    rememberTransfer({ origin: draftId, command,
      welcomeDraftId: resume ? resume.welcomeDraftId : draftId === "new" ? visibleDraftSendId : undefined,
      text: resume?.text ?? (draftId === "new" ? currentDraft.text : ""), files: resume?.files ?? [] });
    try {
      const created = await agentApi.createConversation("新的会话", command);
      if (!mounted.current) return;
      const pending = currentTransfer();
      if (!pending || pending.command !== command || viewGeneration.current.token !== routeToken) { void refreshConversations(); return; }
      rememberTransfer({ ...pending, destination: created.id });
      setConversations(current => mergeConversations(current, [created]));
      setSidebarHidden(true);
      setConfirmArchiveId(null);
      navigate(`/agent/${created.id}`);
      void refreshConversations();
    } catch (error) {
      if (!mounted.current || currentTransfer()?.command !== command || viewGeneration.current.token !== routeToken) return;
      abandonTransfer();
      setActionError(error instanceof Error ? error.message : "创建会话失败。");
    }
  };
  const archiveConversation = async (id: string) => {
    if (archivingId) return;
    setArchivingId(id);
    setActionError("");
    try {
      await agentApi.archiveConversation(id);
      if (!mounted.current) return;
      archivedIds.current.add(id);
      setConfirmArchiveId(null);
      setConversations(current => current.filter(item => item.id !== id));
      cache.current.delete(id);
      cancelDraftSave(id);
      const storedUploads = readDraftUploads(id);
      if (storedUploads) retireUploadRecords(storedUploads);
      clearDraft(id, storageOwner);
      refreshDraftUploads();
      setDrafts(current => {
        if (!(id in current)) return current;
        const next = { ...current };
        delete next[id];
        return next;
      });
      clearReadingView(id, storageOwner);
      if (activeId.current === id) {
        setSidebarHidden(true);
        navigate("/agent");
      }
    } catch (error) {
      if (mounted.current) setActionError(error instanceof Error ? error.message : "删除会话失败。");
    } finally {
      if (mounted.current) setArchivingId(null);
    }
  };
  const renameBusy = useRef(false);
  const commitRename = async (id: string, title: string, expectedRevision: number) => {
    if (renameBusy.current || !renaming) return;
    renameBusy.current = true; setRenaming(null);
    try {
      const updated = await agentApi.renameConversation(id, title, expectedRevision);
      setConversations(current => current.map(item => item.id === id ? updated : item));
      const prior = cache.current.get(id);
      if (prior && updated.revision >= prior.conversation.revision) {
        const next = { ...prior, conversation: updated };
        cache.current.set(id, next);
        if (activeId.current === id) setView(next);
      }
      await refreshConversations();
      if (id === activeId.current) await refreshSnapshot(id);
    }
    catch (error) { setActionError(error instanceof Error ? error.message : "改名失败。"); await refreshConversations(); }
    finally { renameBusy.current = false; }
  };

  const updateDraftFor = useCallback((
    id: string,
    update: Partial<DraftState> | ((draft: DraftState) => Partial<DraftState> | null),
    immediate = true,
  ) => {
    const draftSendId = agentApi.newCommandId();
    setDrafts(current => {
      const base = current[id] ?? loadDraftText(id, storageOwner) ?? { text: "", targetArtifactId: null, targetRevisionId: null };
      const patch = typeof update === "function" ? update(base) : update;
      if (patch === null) return current;
      // 首页已确认的上传用草稿 ID 建会话。绑定前还没有发送命令，继续打字应沿用这次创建身份。
      const bindingId = id === "new" && uploadsEntriesRef.current.some(
        job => job.owner === "new" && job.phase === "queued" && !job.controller.signal.aborted,
      ) ? base.draftSendId : undefined;
      const next = { ...base, ...patch, draftSendId: bindingId ?? draftSendId };
      if (immediate) {
        cancelDraftSave(id);
        saveComposerDraft(id, next, storageOwner);
      } else {
        scheduleDraftSave(id, next);
      }
      return { ...current, [id]: next };
    });
  }, [cancelDraftSave, scheduleDraftSave, storageOwner]);
  const updateDraft = (update: Partial<DraftState> | ((draft: DraftState) => Partial<DraftState> | null), immediate = true) =>
    ownsComposer() && updateDraftFor(draftId, update, immediate);
  const pendingFiles = uploads.entries.filter(job => job.owner === draftId && (job.confirmedAt === null || choices === null
    || choices.some(choice => choice.intent?.commandId === job.id)));
  const onlyUploadingPending = pendingFiles.length > 0 && pendingFiles.every(job => job.phase === "uploading" || job.phase === "queued");
  const autoSendReservation = autoSendDrafts[draftId];
  const autoSendArmed = autoSendReservation !== undefined;
  const disarmAutoSend = (id: string) => setAutoSendDrafts(current => {
    if (current[id] === undefined) return current;
    const next = { ...current };
    delete next[id];
    return next;
  });
  // 刷新后没有内存 job、只剩草稿意图的上传：结果未核对清零前禁止发送，避免附件被静默丢弃。
  const orphanIntents = choices?.flatMap(({ intent }) => intent && !pendingFiles.some(job => job.id === intent.commandId) ? [intent] : []) ?? [];
  const hasPendingRecovery = orphanIntents.length > 0;
  const changeDraftUploads = useCallback((change: () => boolean | void) => {
    try { return change() !== false; }
    catch {
      setActionError("无法在此浏览器保存附件草稿。请恢复本地存储后重试，或移除未确认文件。");
      return false;
    } finally { refreshDraftUploads(); }
  }, [refreshDraftUploads]);
  const confirmUploadBatch = (id: string, intents: PendingUploadIntent[]) => changeDraftUploads(() => {
    const confirmed = writeUploadBatch(id, intents, storageOwner);
    if (confirmed) {
      flushDraftSaves(id);
      if (!draftsRef.current[id]?.draftSendId) updateDraftFor(id, {});
    }
    return confirmed;
  });
  const patchUploadIntent = useCallback((id: string, intent: PendingUploadIntent) =>
    changeDraftUploads(() => updateUploadIntent(id, intent, storageOwner)), [changeDraftUploads, storageOwner]);
  const removePendingIntent = (id: string, commandId: string) => {
    const removed = changeDraftUploads(() => {
      if (choices) sealObservedLegacyUploads(choices);
      retireUploadRecords(draftUploads(id, storageOwner).filter(record => "intent" in record.seed && record.seed.intent.commandId === commandId));
    });
    if (removed) resumeChecks.current.get(commandId)?.abort();
    return removed;
  };
  const markUploadRecoveryError = useCallback((id: string, intent: PendingUploadIntent, error: string) => {
    const stored = readDraftUploads(id)?.find(record => record.intent?.commandId === intent.commandId)?.intent;
    if (stored && stored.digest === intent.digest && stored.error !== error) patchUploadIntent(id, { ...stored, error });
  }, [patchUploadIntent, readDraftUploads]);
  const applyUploadReceipt = useCallback((receipt: UploadReceipt, intent: HashedUploadIntent, id: string) => {
    if (!mounted.current) return;
    const { conversation, attachment } = receipt;
    if (conversation.id !== id) {
      markUploadRecoveryError(id, intent, "上传回执与当前对话不一致，请重新核对。");
      return;
    }
    changeDraftUploads(() => storeUploadReceipt(id, intent, attachment, storageOwner));
    setConversations(current => mergeConversations(current, [conversation]));
    const prior = cache.current.get(id);
    if (prior && conversation.revision >= prior.conversation.revision) {
      const next = { ...prior, conversation };
      cache.current.set(id, next);
      if (activeId.current === id) setView(next);
    }
  }, [changeDraftUploads, markUploadRecoveryError, storageOwner]);
  const attachFiles = (files: File[]) => {
    const transfer = creatingConversation.current;
    if (transfer) {
      if (files.some(f => f.size > 512 * 1024 * 1024) || files.length + transfer.files.length + (transfer.origin === "new" ? pendingFiles.length + readyUploads.length : 0) > 24)
        return setActionError("最多 24 件素材，每件不超过 512 MiB。");
      rememberTransfer({ ...transfer, files: [...transfer.files, ...files] });
      return;
    }
    if (!ownsComposer() || sending.current.has(draftId) || files.length === 0) return;
    if (choices === null) { setActionError("无法读取附件草稿，请恢复本地存储后重试。"); return; }
    if (hasPendingRecovery) {
      setActionError("有上次上传结果待核对的素材：请先选择原文件继续或移除，再添加新素材。"); return;
    }
    if (files.some(file => file.size > 512 * 1024 * 1024)) { setActionError("单个视频不能超过 512 MiB，请缩小文件后再上传。"); return; }
    if (readyUploads.length + pendingFiles.length + files.length > 24) {
      setActionError("每条消息最多附带 24 个上传素材，请减少文件数量。"); return;
    }
    preloadWorkStageSurface();
    setActionError("");
    uploads.stage(draftId, files);
  };
  const createDraftConversation = async (sendId: string, forUpload = false) => {
    const linked = welcomeConversation(sendId, storageOwner);
    const created = linked === null ? await agentApi.createConversation("新的会话", sendId) : await agentApi.readConversation(linked);
    const savedWelcome = loadEditableDraft("new", storageOwner);
    const localMatches = (draftsRef.current.new.draftSendId ?? legacyDraftSendId) === sendId;
    const move = localMatches && (savedWelcome === null || savedWelcome.draftSendId === sendId);
    if (forUpload && !move) {
      // 保留本页输入，但不让延迟保存或离页刷新覆盖别页的新稿。
      if (localMatches) cancelDraftSave("new");
      disarmAutoSend("new");
      throw new Error("首页草稿已变更，已暂停上传。本页文字尚未保存，请核对其他标签页，编辑本页文字后重试。");
    }
    bindWelcomeConversation(sendId, created.id, storageOwner);
    if (move) {
      moveDraftUploads("new", created.id, storageOwner);
      cancelDraftSave("new");
      const draft = { ...draftsRef.current.new, draftSendId: sendId };
      const existing = loadEditableDraft(created.id, storageOwner);
      if (!existing && readDraftSend("new", sendId, storageOwner)?.state !== "accepted") saveComposerDraft(created.id, draft, storageOwner);
      setDrafts(current => ({ ...current, [created.id]: current[created.id] ?? existing ?? draft,
        new: { text: "", targetArtifactId: null, targetRevisionId: null } }));
      setAutoSendDrafts(current => {
        if (current.new === undefined) return current;
        const next = { ...current, [created.id]: current.new };
        delete next.new;
        return next;
      });
    }
    refreshDraftUploads();
    if (!activeId.current) {
      draftNavigation.current = { id: created.id };
      activeId.current = created.id;
      navigate(`/agent/${created.id}`);
    }
    void refreshConversations();
    return created;
  };
  const getUploadConversation = () => conversationId ? agentApi.readConversation(conversationId)
    : createDraftConversation(draftsRef.current.new.draftSendId ?? legacyDraftSendId, true);
  const confirmUploads = () => {
    if (!ownsComposer()) return;
    preloadWorkStageSurface();
    return uploads.upload(draftId, getUploadConversation, applyUploadReceipt, patchUploadIntent, confirmUploadBatch);
  };
  const recoveryIntentsKey = orphanIntents
    .filter((intent): intent is HashedUploadIntent => intent.digest !== undefined)
    .map(intent => `${intent.commandId}:${intent.digest}:${intent.uploadId ?? ""}:${intent.uploadStage ?? ""}:${intent.confirmedBytes ?? ""}:${intent.confirmedChunks ?? ""}:${intent.totalChunks ?? ""}`)
    .join("|");
  useEffect(() => {
    if (!conversationId || !hasPendingRecovery) {
      setRecoveryStatuses({});
      return;
    }
    const manager = createUploadRecoveryManager({
      conversationId,
      isSkipped: commandId => resumeChecks.current.has(commandId)
        || uploadsEntriesRef.current.some(job => job.owner === conversationId && job.id === commandId),
      onReceipt: (receipt, intent) => applyUploadReceipt(receipt, intent, conversationId),
      onUpdateIntent: intent => patchUploadIntent(conversationId, intent),
      onError: (intent, message) => markUploadRecoveryError(conversationId, intent, message),
      onStatusChange: setRecoveryStatuses,
    });
    recoveryManagerRef.current = manager;
    window.addEventListener("online", manager.handleOnline);
    document.addEventListener("visibilitychange", manager.handleVisibilityChange);
    return () => {
      window.removeEventListener("online", manager.handleOnline);
      document.removeEventListener("visibilitychange", manager.handleVisibilityChange);
      manager.dispose();
      if (recoveryManagerRef.current === manager) recoveryManagerRef.current = null;
      setRecoveryStatuses({});
    };
  }, [conversationId, hasPendingRecovery, applyUploadReceipt, patchUploadIntent, markUploadRecoveryError]);
  useEffect(() => {
    if (!conversationId || !hasPendingRecovery) return;
    const manager = recoveryManagerRef.current;
    if (!manager) return;
    const hashed: HashedUploadIntent[] = [];
    for (const { intent } of readDraftUploads(conversationId) ?? []) {
      if (intent?.digest === undefined) continue;
      if (uploadsEntriesRef.current.some(job => job.owner === conversationId && job.id === intent.commandId)) continue;
      hashed.push({ ...intent, digest: intent.digest });
    }
    manager.sync(hashed);
  }, [conversationId, hasPendingRecovery, recoveryIntentsKey, readDraftUploads]);
  const resumeRecovering = (intent: PendingUploadIntent) => {
    recoveryIntentRef.current = { draftId, intent };
    recoveryFilePicker.current?.click();
  };
  const resumeWithFile = async (file: File) => {
    const picked = recoveryIntentRef.current;
    recoveryIntentRef.current = null;
    if (!ownsComposer() || !picked || picked.draftId !== draftId) return;
    if (file.size > 512 * 1024 * 1024) { setActionError("单个视频不能超过 512 MiB，请选择原文件。"); return; }
    const { commandId } = picked.intent;
    const intent = readDraftUploads(draftId)?.find(record => record.intent?.commandId === commandId)?.intent;
    if (!intent || resumeChecks.current.has(commandId)) return;
    const { digest } = intent;
    if (digest === undefined) {
      setReselectedFile({ draftId, commandId, file });
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const currentIntent = () => mounted.current && !signal.aborted
      ? readDraftUploads(draftId)?.find(record => record.intent?.commandId === commandId && record.intent.digest === digest)?.intent
      : undefined;
    resumeChecks.current.set(commandId, controller);
    setActionError("");
    preloadWorkStageSurface();
    try {
      const original = new File([file], intent.fileName, { type: intent.mimeType });
      let lastVerifyAt = 0;
      setVerifyingRecovery({ draftId, commandId, loadedBytes: 0, totalBytes: original.size });
      const selectedDigest = await agentApi.hashFile(original, signal, (loadedBytes, totalBytes) => {
        const now = Date.now();
        if (loadedBytes < totalBytes && now - lastVerifyAt < 120) return;
        lastVerifyAt = now;
        if (mounted.current && !signal.aborted) {
          setVerifyingRecovery({ draftId, commandId, loadedBytes, totalBytes });
        }
      });
      if (!currentIntent()) return;
      if (selectedDigest !== digest) {
        markUploadRecoveryError(draftId, intent, "所选文件与原上传不一致，请选择原文件。");
        return;
      }
      if (conversationId) {
        try {
          const receipt = await agentApi.readUploadReceipt(conversationId, commandId, digest, signal);
          if (!signal.aborted) applyUploadReceipt(receipt, { ...intent, digest }, conversationId);
          return;
        } catch (error) {
          if (!(error instanceof AgentApiError && error.payload.status === 404)) throw error;
        }
      }
      const pending = currentIntent();
      if (pending) await uploads.resume(draftId, pending, original, getUploadConversation, applyUploadReceipt, patchUploadIntent);
    } catch (error) {
      if (currentIntent() && error instanceof Error) markUploadRecoveryError(draftId, intent, error.message);
    } finally {
      resumeChecks.current.delete(commandId);
      if (mounted.current) {
        setVerifyingRecovery(current => current?.commandId === commandId ? null : current);
      }
    }
  };
  const confirmReselectedFile = () => {
    if (!ownsComposer() || reselectedFile?.draftId !== draftId) return;
    const { file, commandId } = reselectedFile;
    const replacement: PendingUploadIntent = {
      commandId: agentApi.newCommandId(), fileName: file.name, mimeType: file.type || "application/octet-stream",
      sizeBytes: file.size, rights: "owned_or_licensed", createdAt: Date.now(),
    };
    if (!changeDraftUploads(() => writeUploadBatch(draftId, [replacement], storageOwner, commandId))) return;
    setReselectedFile(null);
    disarmAutoSend(draftId);
    setActionError("");
    void uploads.resume(draftId, replacement, file, getUploadConversation, applyUploadReceipt, patchUploadIntent);
  };
  const removeRecoveringIntent = (intent: PendingUploadIntent) => {
    if (!removePendingIntent(draftId, intent.commandId)) return;
    if (reselectedFile?.commandId === intent.commandId) setReselectedFile(null);
    disarmAutoSend(draftId);
    if (intent.uploadId && conversationId) agentApi.cancelUploadSession(conversationId, intent.uploadId);
  };
  const updateDraftText = (text: string) => {
    prefilledDraftRef.current = null;
    if (pendingBindConflict) setPendingBindConflict(null);
    updateDraft({ text }, false);
  };
  const unbindTarget = () => {
    setPendingBindConflict(null);
    updateDraft({ ...EMPTY_DRAFT_TARGET, proposalId: currentDraft.proposalId ?? null, proposalDigest: currentDraft.proposalDigest ?? null });
  };
  const removeLibrarySelection = (index: number) => updateDraft({ librarySelections: currentDraft.librarySelections?.filter((_, i) => i !== index) ?? [] });
  // §11.7 来源9：库选材并入当前会话草稿后回该会话；无当前会话时并入“新对话”草稿
  // （下一条消息发送时沿用现有建会话流程携带），不猜最近会话、不导航到来源对话。
  const bringLibraryPicks = (picks: LibraryPick[]) => {
    if (!ownsComposer() || !picks.length) return;
    updateDraft(draft => ({ librarySelections: mergeLibraryPicks(draft.librarySelections, picks) }));
    setPage("chat");
  };
  const formatSegmentSuffix = (segment: { runId: string; segmentId: string } | null | undefined) => {
    if (!segment) return "";
    const run = view.runs.find(item => item.id === segment.runId);
    const segTitle = run?.segments.find(item => item.segmentId === segment.segmentId)?.title?.trim();
    return segTitle ? ` · 片段「${segTitle}」` : " · 片段";
  };
  const describeTargetFields = (fields: DraftTargetFields, fallbackText = ""): string => {
    if (fields.proposalId) {
      const proposal = view.proposals.find(item => item.id === fields.proposalId);
      return proposal ? `提案《${proposal.spec.title}》` : "已选提案";
    }
    if (fields.targetLabel) return fields.targetLabel;
    if (fields.targetArtifactId) {
      const workTitle = fields.targetWorkId ? view.works.find(work => work.id === fields.targetWorkId)?.title ?? null : null;
      const artifact = view.artifacts.find(item => item.id === fields.targetArtifactId);
      const base = formatScopedItemLabel(workTitle, artifact?.title ?? "已选作品");
      const rev = fields.targetRevisionId ? revisionCache[`${fields.targetArtifactId}:${fields.targetRevisionId}`] : undefined;
      const ver = rev ? ` v${rev.revisionNumber}` : "";
      const clock = normalizeTargetTimeClock(fields.targetTimeSec);
      return `${base}${ver}${clock ? ` · ${clock}` : ""}${formatSegmentSuffix(fields.targetSegment)}`;
    }
    return extractInlinePausedRef(fallbackText) ?? "";
  };
  // 统一舞台/卡片到聊天草稿的显式引用入口：先转完整目标 patch，走同一范围与 digest 校验；
  // 冲突时仅提示并绑定当前草稿快照，绝不暗换、拼错或误清附件/提案/Skill。
  const applyComposerBind = (
    bind: NormalizedComposerBind,
    options?: { forceReplace?: boolean; openChat?: boolean; focusComposer?: boolean },
  ) => {
    if (!ownsComposer()) return;
    const activeDraft = draftsRef.current[draftId] ?? currentDraft;
    const result = evaluateComposerBind({
      draft: activeDraft,
      draftId,
      bind,
      prefillFact: prefilledDraftRef.current,
      forceReplace: Boolean(options?.forceReplace),
    });
    if (result.outcome === "conflict") {
      const currentSummary = describeTargetFields(activeDraft, activeDraft.text);
      const nextSummary = describeTargetFields(bind.target) || bind.incomingText.slice(0, 24);
      setPendingBindConflict({
        snapshot: { draftId, text: activeDraft.text, draftSendId: activeDraft.draftSendId },
        bind,
        message: currentSummary
          ? `输入框已有「${currentSummary}」的草稿，未切换到「${nextSummary}」。`
          : `输入框已有未发送草稿，未切换到「${nextSummary}」。`,
      });
      showChat();
      return;
    }
    setPendingBindConflict(null);
    prefilledDraftRef.current = result.nextPrefillText !== null ? { draftId, text: result.nextPrefillText } : null;
    if (Object.keys(result.patch).length > 0) updateDraft(result.patch);
    if (result.clearSkill) setSkillId(null);
    if (options?.openChat) showChat();
    if (options?.focusComposer) {
      if (chatHidden) scheduleComposerFocus();
      else composerInput.current?.focus();
    }
  };
  const bindTarget = (artifact: ArtifactHead, feedbackText?: string | null) => applyComposerBind(
    stageTargetBind({
      artifactId: artifact.id,
      revisionId: selection?.revisionId ?? artifact.revisionId,
      workId: artifact.workId ?? null,
      feedbackText: feedbackText ?? null,
    }),
    { openChat: true, focusComposer: !compactWork },
  );
  const configuredTextModels = useMemo(
    () => (bootstrap?.models ?? []).filter(entry => entry.kind === "text" && entry.availability === "configured"),
    [bootstrap?.models],
  );
  const defaultTextModel = configuredTextModels.find(entry => entry.isDefault)
    ?? bootstrap?.models.find(entry => entry.kind === "text" && entry.isDefault);
  const canSend = defaultTextModel?.availability === "configured";
  // 仅聊天输入允许沿用会话选择或直接点名，实际使用哪个模型由服务端决定。
  const canChatWithoutDefault = !defaultTextModel && configuredTextModels.length > 0;
  const canSendChat = canSend || canChatWithoutDefault;
  const mediaPoolModels = useMemo(
    () => (bootstrap?.models ?? []).filter(entry => entry.kind !== "text" && !entry.features.includes("offline-fixture")),
    [bootstrap?.models],
  );
  // render没有模型条目；具体提案能否受理由服务端实际目录与受理事务判断。
  // 模拟媒体只指测试装配的目录条目；文本 features 已是用户备注，不决定运行状态（T2）。
  const isSimulated = bootstrap?.models.some(model => model.kind !== "text" && model.features.includes("offline-fixture")) ?? false;
  const activeRuns = useMemo(() => view.runs.filter(run => !runEnded(run.state)), [view.runs]);
  const lockedArtifacts = new Set(activeRuns.flatMap(run => run.inputRevisions.map(ref => ref.artifactId)));
  // 对话和作品中心共用本次渲染的在途状态，不写入提案缓存或改变服务端受理条件。
  const cardProposals = useMemo(() => {
    const byWork = new Map(activeRuns.map(run => [run.workId, run]));
    return view.proposals.map((proposal): ProposalCardData => {
      const blockingRun = proposalRuntimeMeta(proposal).ready && proposal.spec.workId !== null ? byWork.get(proposal.spec.workId) : undefined;
      return blockingRun ? { ...proposal, blockingRun } : proposal;
    });
  }, [view.proposals, activeRuns]);
  const replyProposal = currentDraft.proposalId ? cardProposals.find(p => p.id === currentDraft.proposalId) : undefined;
  const replyProposalNow = useProposalClock(replyProposal);
  const replyProposalRebinding = Boolean(currentDraft.proposalId && rebindingIds.includes(currentDraft.proposalId));
  const replyProposalRebindBlock = replyProposal ? rebindBlockedByProposal[replyProposal.id] : undefined;
  const replyProposalRebindBlockKind = replyProposal && replyProposalRebindBlock?.digest === replyProposal.digest
    ? replyProposalRebindBlock.kind
    : null;
  const replyProposalBlock = describeReplyProposalBlock({
    proposalId: currentDraft.proposalId,
    proposalDigest: currentDraft.proposalDigest,
    proposal: replyProposal,
    rebinding: replyProposalRebinding,
    rebindBlockKind: replyProposalRebindBlockKind,
    now: replyProposalNow,
  });
  // 与服务端 visibleProposal + isExactConfirmation 对齐：已知 digest 变更时所有附带旧 digest 的消息均不可直接发送；
  // 其余阻断只拦明确确认，保留普通讨论与改稿。
  const confirmationBlocked = Boolean(
    currentDraft.proposalId
    && replyProposalBlock.notice
    && (replyProposalBlock.blocksAllSend || isExactProposalConfirmationText(currentDraft.text)),
  );
  // 显式切到当前版提案引用（绝不代发）：普通讨论保留原文，旧版明确确认清空正文防误发到新报价。
  const adoptCurrentReplyProposal = (proposal: Proposal) => {
    updateDraft(draft => {
      if (draft.proposalId !== proposal.id) return null;
      return {
        proposalDigest: proposal.digest,
        ...(isExactProposalConfirmationText(draft.text) ? { text: "" } : {}),
      };
    });
    composerInput.current?.focus();
  };
  const replyToProposal = (proposal: Proposal) => {
    applyComposerBind(proposalReplyBind(proposal), { openChat: true, focusComposer: !compactWork });
  };
  const acceptProposal = async (proposal: Proposal) => {
    if (acceptanceInFlight.current.has(proposal.id)) return;
    acceptanceInFlight.current.add(proposal.id); setAccepting([...acceptanceInFlight.current]);
    const key = agentStorageKey("accept", proposal.id, storageOwner);
    let command: AcceptProposal = { commandId: agentApi.newCommandId(), proposalDigest: proposal.digest };
    try {
      const saved = localStorage.getItem(key);
      if (saved) {
        const parsed = JSON.parse(saved) as AcceptProposal;
        if (parsed.proposalDigest === proposal.digest) command = parsed;
        else localStorage.setItem(key, JSON.stringify(command));
      } else {
        localStorage.setItem(key, JSON.stringify(command));
      }
    } catch { /* 本次内存请求仍有身份。 */ }
    try {
      await agentApi.acceptProposal(proposal.id, command);
      localStorage.removeItem(key);
      await refreshSnapshot(proposal.conversationId);
    } catch (error) {
      if (error instanceof AgentApiError && error.payload.status < 500) {
        localStorage.removeItem(key);
        if (error.payload.status === 409 && error.payload.code === "RUN_BUSY") {
          if (activeId.current === proposal.conversationId) setActionError("这次确认未受理。提交时同一作品还有制作未结束，请先查看制作记录。");
          await refreshSnapshot(proposal.conversationId);
          return;
        }
        void refreshSnapshot(proposal.conversationId);
      }
      if (activeId.current === proposal.conversationId) setActionError(error instanceof Error ? error.message : "确认结果未返回，可用原请求重试。");
    } finally { acceptanceInFlight.current.delete(proposal.id); setAccepting([...acceptanceInFlight.current]); }
  };
  const rebindProposal = async (proposal: Proposal, changes: import("../../shared/agent/generated/contracts.js").RebindProposal["changes"]): Promise<Proposal> => {
    if (rebindInFlight.current.has(proposal.id)) {
      throw new Error("正在更新该提案的报价，请稍候。");
    }
    const changesKey = JSON.stringify(changes);
    const cmdKey = `${proposal.id}:${proposal.digest}:${changesKey}`;
    const commandId = rebindCommands.current.get(cmdKey) ?? agentApi.newCommandId();
    rebindCommands.current.set(cmdKey, commandId);
    rebindInFlight.current.add(proposal.id);
    setRebindingIds([...rebindInFlight.current]);
    setRebindBlockedByProposal(current => {
      if (!(proposal.id in current)) return current;
      const next = { ...current };
      delete next[proposal.id];
      return next;
    });
    try {
      const updated = await agentApi.rebindProposal(proposal.id, {
        commandId,
        expectedDigest: proposal.digest,
        changes,
      });
      for (const key of [...rebindCommands.current.keys()]) {
        if (key.startsWith(`${proposal.id}:`)) rebindCommands.current.delete(key);
      }
      const prior = cache.current.get(proposal.conversationId);
      if (prior) {
        const next = { ...prior, proposals: mergeProposals(prior.proposals, [updated]) };
        cache.current.set(proposal.conversationId, next);
        if (activeId.current === proposal.conversationId) setView(next);
      }
      // 非空草稿保留原绑定 digest，避免未发送的「确认制作」被静默套用到新模型与新报价；空草稿可安全同步。
      updateDraftFor(
        proposal.conversationId,
        draft => (draft.proposalId === proposal.id && !draft.text.trim() ? { proposalDigest: updated.digest } : null),
        true,
      );
      setBudgetAttempt(n => n + 1);
      return updated;
    } catch (error) {
      if (activeId.current === proposal.conversationId) {
        const kind: ProposalRebindBlockKind = isRetryableRebindError(error) ? "unknown" : "rejected";
        setRebindBlockedByProposal(current => ({ ...current, [proposal.id]: { digest: proposal.digest, kind } }));
      }
      if (error instanceof AgentApiError && error.payload.status < 500) {
        rebindCommands.current.delete(cmdKey);
        void refreshSnapshot(proposal.conversationId);
      }
      throw error;
    } finally {
      rebindInFlight.current.delete(proposal.id);
      setRebindingIds([...rebindInFlight.current]);
    }
  };
  const clearProposalRebindError = useCallback((proposalId: string) => {
    setRebindBlockedByProposal(current => {
      if (!(proposalId in current)) return current;
      const next = { ...current };
      delete next[proposalId];
      return next;
    });
  }, []);
  const reconcileProposalRebind = useCallback(async (proposal: Proposal): Promise<boolean> => {
    const ok = await refreshSnapshot(proposal.conversationId);
    if (ok) clearProposalRebindError(proposal.id);
    return ok;
  }, [refreshSnapshot, clearProposalRebindError]);
  const cancelProduction = async (run: Run) => {
    const command = cancelCommands.current.get(run.id) ?? { commandId: agentApi.newCommandId(), expectedRevision: run.revision };
    cancelCommands.current.set(run.id, command);
    try { await agentApi.cancelRun(run.id, command); cancelCommands.current.delete(run.id); await refreshSnapshot(run.conversationId); }
    catch (error) {
      if (error instanceof AgentApiError && error.payload.status < 500) cancelCommands.current.delete(run.id);
      if (activeId.current === run.conversationId) setActionError(error instanceof Error ? error.message : "取消结果未确认。");
      await refreshSnapshot(run.conversationId);
    }
  };
  // 面板命令按组或独立稿保存 commandId，结果未知时原请求重试；不动未发送的聊天草稿。
  const sendPanelCommand = async (scope: { workId: string; groupId: string } | { artifactId: string }, label: string, keySuffix: string,
    reviewConfirmation: ReviewConfirmation | null, failureHint: string): Promise<boolean> => {
    const id = view.conversation.id;
    // 组内任一认可在途时整组禁用；独立稿各自拥有忙态。
    const busy = "workId" in scope ? `${scope.workId}:${scope.groupId}` : `standalone:${scope.artifactId}`;
    const continues = !reviewConfirmation || reviewConfirmation.action === "approve_and_continue";
    const sameWorkBusyForContinue = continues && "workId" in scope && (
      Boolean(workRequests[scope.workId])
      || activeRuns.some(run => run.workId === scope.workId)
      || view.proposals.some(proposal => proposal.spec.workId === scope.workId && proposalRuntimeMeta(proposal).ready)
      || editJobsRef.current.some(job => job.workId === scope.workId && (job.state === "queued" || job.state === "running" || job.state === "ready"))
    );
    if (!id || reviewInFlight.current.has(busy) || (continues && reviewRequests[busy]) || sameWorkBusyForContinue) return false;
    const storageKey = agentStorageKey("review", `${id}:${busy}:${keySuffix}`, storageOwner);
    const buildCommand = (): MessageInput => ({
      commandId: agentApi.newCommandId(), text: label, target: null, skillId: null, proposalRef: null, mode: "new", steerRequestId: null,
      reviewConfirmation,
      // 普通继续附本条消息指向的组（F05）：不带确认时不靠服务端猜当前作品；
      // 与 reviewConfirmation/proposalRef/target 互斥；已有缓存保持原 body，缺目标的旧继续命令提示核对。
      reviewContext: !reviewConfirmation && "workId" in scope ? { ...scope, intent: "continue" } : null,
    });
    let command: MessageInput;
    try {
      const saved = localStorage.getItem(storageKey);
      command = saved ? JSON.parse(saved) as MessageInput : buildCommand();
      if (saved && keySuffix === "continue" && command.reviewConfirmation == null && command.reviewContext == null) {
        setActionError("这是旧版留下的继续操作。请先查看原对话，确认是否已经继续；需要接着做时，可在聊天中说明要继续的作品和分组。");
        return false;
      }
      if (!saved) localStorage.setItem(storageKey, JSON.stringify(command));
    } catch {
      command = buildCommand();
    }
    reviewInFlight.current.add(busy);
    setReviewBusyKeys(current => [...current, busy]);
    try {
      timingTracker.markSubmitStart(command.commandId, id);
      const receipt = await agentApi.sendMessages(id, command);
      bindSubmittedTurnTiming(command.commandId, id, receipt);
      if (receipt.state === "queued" || receipt.state === "running") {
        setReviewReceipts(current => ({ ...current, [busy]: receipt.requestId }));
      }
      try { localStorage.removeItem(storageKey); } catch { /* 受理成功不因存储不可用变成发送失败。 */ }
      await Promise.all([
        readEventEntity(id, { kind: "message.changed", entityId: receipt.messageId }),
        readEventEntity(id, "workId" in scope ? { kind: "work.changed", entityId: scope.workId } : { kind: "artifact.delivered", entityId: scope.artifactId }),
      ]);
      return true;
    } catch (error) {
      timingTracker.forgetCommand(command.commandId);
      // 4xx 说明请求本身被拒（稿已前进/条目状态变化等），丢弃原命令；结果未知时保留以便原请求重试。
      if (error instanceof AgentApiError && error.payload.status < 500) localStorage.removeItem(storageKey);
      if (activeId.current === id) setActionError(error instanceof Error ? error.message : failureHint);
      return false;
    } finally { reviewInFlight.current.delete(busy); setReviewBusyKeys(current => current.filter(key => key !== busy)); }
  };
  const confirmReview = (work: Work, group: ReviewGroup, action: ReviewAction, entries: readonly ReviewEntry[], label: string): Promise<boolean> => {
    const subjectKey = entries.map(entry => entry.source.kind === "artifact_revision"
      ? `${entry.source.artifactId}:${entry.source.revisionId}` : `msg:${entry.source.messageId}`).join("|");
    const confirmationItems = entries.map(entry => ({ itemId: entry.itemId, source: entry.source }));
    return sendPanelCommand({ workId: work.id, groupId: group.id }, label, `${action}:${subjectKey}`,
      { workId: work.id, groupId: group.id, action, items: [confirmationItems[0]!, ...confirmationItems.slice(1)] },
      "认可结果未确认，可重试。");
  };
  const reconcilePendingContinue = useCallback((workId: string, groupId: string, stored: StoredContinueCommand, force = false) => {
    const id = activeId.current;
    if (!id) return;
    const busy = `${workId}:${groupId}`;
    if (!stored.commandId) {
      setContinueReconciliations(current => ({
        ...current,
        [busy]: {
          status: "check_failed",
          commandId: "",
          previousVersionLabel: stored.versionLabel,
          previousItemLabel: stored.itemLabel,
          legacy: true,
          error: "这是旧版留下的继续记录，缺少命令编号；请先查看原对话确认是否已经继续，再在聊天中说明要继续的版本。",
        },
      }));
      return;
    }
    const inFlight = continueReconInFlight.current.get(busy);
    if (!force && inFlight && inFlight.commandId === stored.commandId) return;
    inFlight?.controller.abort();
    const controller = new AbortController();
    continueReconInFlight.current.set(busy, { commandId: stored.commandId, controller });
    setContinueReconciliations(current => ({
      ...current,
      [busy]: {
        status: "checking",
        commandId: stored.commandId,
        previousVersionLabel: stored.versionLabel,
        previousItemLabel: stored.itemLabel,
        legacy: stored.legacyFormat,
      },
    }));
    const storageKey = continueStorageKey(id, workId, groupId, storageOwner);
    void agentApi.readMessageCommandReceipt(id, stored.commandId, controller.signal)
      .then(receipt => {
        if (controller.signal.aborted || activeId.current !== id) return;
        const cas = removeStoredContinueCommandIfMatches(storageKey, stored.commandId, { workId, groupId });
        setContinueStorageVersion(v => v + 1);
        if (cas.current && cas.current.commandId !== stored.commandId) {
          // 另一页已写入新继续命令：保留新命令缓存，仅清理已过时的旧核对条目。
          setContinueReconciliations(current => {
            if (current[busy]?.commandId !== stored.commandId) return current;
            const next = { ...current };
            delete next[busy];
            return next;
          });
          void readEventEntity(id, { kind: "message.changed", entityId: receipt.messageId });
          void refreshSnapshot(id);
          return;
        }
        if (receipt.state === "queued" || receipt.state === "running") {
          const activeState = receipt.state;
          setReviewReceipts(current => ({ ...current, [busy]: receipt.requestId }));
          setContinueReconciliations(current => {
            if (current[busy] && current[busy].commandId !== stored.commandId) return current;
            return {
              ...current,
              [busy]: {
                status: "accepted_active",
                commandId: stored.commandId,
                requestId: receipt.requestId,
                messageId: receipt.messageId,
                state: activeState,
                previousVersionLabel: stored.versionLabel,
                previousItemLabel: stored.itemLabel,
              },
            };
          });
        } else {
          const terminalState = receipt.state;
          setContinueReconciliations(current => {
            if (current[busy] && current[busy].commandId !== stored.commandId) return current;
            return {
              ...current,
              [busy]: {
                status: "accepted_terminal",
                commandId: stored.commandId,
                requestId: receipt.requestId,
                messageId: receipt.messageId,
                state: terminalState,
                previousVersionLabel: stored.versionLabel,
                previousItemLabel: stored.itemLabel,
              },
            };
          });
        }
        void readEventEntity(id, { kind: "message.changed", entityId: receipt.messageId });
        void refreshSnapshot(id);
      })
      .catch(error => {
        if (controller.signal.aborted || activeId.current !== id) return;
        const latestStored = readStoredContinueCommand(storageKey, { workId, groupId });
        if (!latestStored || latestStored.commandId !== stored.commandId) {
          setContinueStorageVersion(v => v + 1);
          setContinueReconciliations(current => {
            if (current[busy]?.commandId !== stored.commandId) return current;
            const next = { ...current };
            delete next[busy];
            return next;
          });
          return;
        }
        if (error instanceof AgentApiError && error.payload.status === 404) {
          // 404 时暂不删除本地缓存，待新版继续携带 supersedesCommandId 受理后再清理，防止迟到 POST 双受理。
          setContinueReconciliations(current => {
            if (current[busy] && current[busy].commandId !== stored.commandId) return current;
            return {
              ...current,
              [busy]: {
                status: "not_found",
                commandId: stored.commandId,
                previousVersionLabel: stored.versionLabel,
                previousItemLabel: stored.itemLabel,
                legacy: stored.legacyFormat,
              },
            };
          });
          return;
        }
        setContinueReconciliations(current => {
          if (current[busy] && current[busy].commandId !== stored.commandId) return current;
          return {
            ...current,
            [busy]: {
              status: "check_failed",
              commandId: stored.commandId,
              previousVersionLabel: stored.versionLabel,
              previousItemLabel: stored.itemLabel,
              legacy: stored.legacyFormat,
              error: error instanceof Error ? error.message : "核对上次继续请求失败，请恢复连接后重新核对。",
            },
          };
        });
      })
      .finally(() => {
        if (continueReconInFlight.current.get(busy)?.controller === controller) {
          continueReconInFlight.current.delete(busy);
        }
      });
  }, [storageOwner]);

  const viewContinueProgress = (messageId: string, _requestId: string) => {
    const id = activeId.current;
    showChat();
    setActionError("");
    if (id && !view.messages.some(item => item.id === messageId)) {
      void readEventEntity(id, { kind: "message.changed", entityId: messageId });
    }
    requestAnimationFrame(() => {
      const target = chatScroll.current?.querySelector<HTMLElement>(`[data-message-id="${messageId.replace(/"/g, '\\"')}"]`);
      target?.scrollIntoView?.({ block: "nearest" });
    });
  };

  // 必选项全部认可后的“用这版继续”：显式绑定作品、组、事项与准确来源；同版重试沿用原 commandId/正文，异版或旧缓存先核对不盲发。
  const continueReview = async (
    work: Work,
    group: ReviewGroup,
    target: ContinueReviewTarget,
    label: string,
    options?: { supersedesCommandId?: string | undefined },
  ): Promise<boolean> => {
    const id = view.conversation.id;
    const busy = `${work.id}:${group.id}`;
    const sameWorkBusyForContinue = Boolean(workRequests[work.id])
      || activeRuns.some(run => run.workId === work.id)
      || view.proposals.some(proposal => proposal.spec.workId === work.id && proposalRuntimeMeta(proposal).ready)
      || editJobsRef.current.some(job => job.workId === work.id && (job.state === "queued" || job.state === "running" || job.state === "ready"));
    if (!id || reviewInFlight.current.has(busy) || reviewRequests[busy] || sameWorkBusyForContinue) return false;

    const storageKey = continueStorageKey(id, work.id, group.id, storageOwner);
    const stored = readStoredContinueCommand(storageKey, { workId: work.id, groupId: group.id });
    let command: MessageInput;
    if (stored && matchesContinueTarget(stored, work.id, group.id, target)) {
      // 同版重试：保持完全相同的 commandId 与请求体，确保服务端幂等重放。
      command = stored.command!;
    } else if (stored) {
      if (!options?.supersedesCommandId || options.supersedesCommandId !== stored.commandId) {
        // 发现未核对的异版或旧缓存继续命令：先只读核对，绝不静默重发旧稿或覆盖旧命令。
        reconcilePendingContinue(work.id, group.id, stored, true);
        return false;
      }
      command = {
        commandId: agentApi.newCommandId(),
        text: label,
        target: null,
        skillId: null,
        proposalRef: null,
        mode: "new",
        steerRequestId: null,
        reviewConfirmation: null,
        reviewContext: {
          workId: work.id,
          groupId: group.id,
          intent: "continue",
          itemId: target.item.id,
          source: target.source,
          supersedesCommandId: options.supersedesCommandId,
        },
      };
      try {
        writeStoredContinueCommand(storageKey, command, { versionLabel: target.versionLabel, itemLabel: target.item.label });
        setContinueStorageVersion(v => v + 1);
      } catch (error) {
        if (!(error instanceof DOMException)) throw error;
      }
    } else {
      command = {
        commandId: agentApi.newCommandId(),
        text: label,
        target: null,
        skillId: null,
        proposalRef: null,
        mode: "new",
        steerRequestId: null,
        reviewConfirmation: null,
        reviewContext: {
          workId: work.id,
          groupId: group.id,
          intent: "continue",
          itemId: target.item.id,
          source: target.source,
        },
      };
      try {
        writeStoredContinueCommand(storageKey, command, { versionLabel: target.versionLabel, itemLabel: target.item.label });
        setContinueStorageVersion(v => v + 1);
      } catch (error) {
        if (!(error instanceof DOMException)) throw error;
      }
    }

    reviewInFlight.current.add(busy);
    setReviewBusyKeys(current => [...current, busy]);
    const replacedCommandId = options?.supersedesCommandId ?? null;
    try {
      timingTracker.markSubmitStart(command.commandId, id);
      const receipt = await agentApi.sendMessages(id, command);
      bindSubmittedTurnTiming(command.commandId, id, receipt);
      const cas = removeStoredContinueCommandIfMatches(storageKey, command.commandId, { workId: work.id, groupId: group.id });
      if (activeId.current === id) {
        if (receipt.state === "queued" || receipt.state === "running") {
          setReviewReceipts(current => ({ ...current, [busy]: receipt.requestId }));
        }
        setContinueStorageVersion(v => v + 1);
        setContinueReconciliations(current => {
          const existing = current[busy];
          if (!existing) return current;
          const belongsToThis = existing.commandId === command.commandId
            || (replacedCommandId !== null && existing.commandId === replacedCommandId);
          if (!belongsToThis || (cas.current && cas.current.commandId !== command.commandId)) return current;
          const next = { ...current };
          delete next[busy];
          return next;
        });
      }
      await Promise.all([
        readEventEntity(id, { kind: "message.changed", entityId: receipt.messageId }),
        readEventEntity(id, { kind: "work.changed", entityId: work.id }),
      ]);
      return true;
    } catch (error) {
      timingTracker.forgetCommand(command.commandId);
      if (error instanceof AgentApiError && error.payload.status < 500) {
        const cas = removeStoredContinueCommandIfMatches(storageKey, command.commandId, { workId: work.id, groupId: group.id });
        if (activeId.current === id) {
          setContinueStorageVersion(v => v + 1);
          setContinueReconciliations(current => {
            const existing = current[busy];
            if (!existing || existing.commandId !== command.commandId) return current;
            const next = { ...current };
            delete next[busy];
            return next;
          });
          void refreshSnapshot(id);
          if (
            error.payload.status === 409
            && error.payload.code === "RUN_BUSY"
            && stored
            && replacedCommandId === stored.commandId
            && !cas.current
          ) {
            // 竞态中旧继续命令刚好已受理且无新标签页覆盖：切回只读核对拉取原回执并展示“查看上次进度”。
            reconcilePendingContinue(work.id, group.id, stored, true);
          }
        }
      }
      if (activeId.current === id) setActionError(error instanceof Error ? error.message : "继续结果未确认，可重试。");
      return false;
    } finally {
      reviewInFlight.current.delete(busy);
      setReviewBusyKeys(current => current.filter(key => key !== busy));
    }
  };
  const adoptPreview: AdoptPreview = (work, group, item, source) =>
    sendPanelCommand({ workId: work.id, groupId: group.id }, `以这版「${item.label}」定稿并入库。`, `adopt_preview:${item.id}:${source.artifactId}:${source.revisionId}`,
      { kind: "adopt_preview", workId: work.id, groupId: group.id, itemId: item.id, source, action: "finalize_video" },
      "定稿结果未确认，可重试。");
  const approveStandalone = (artifact: ArtifactHead, revision: ArtifactRevision): Promise<boolean> =>
    sendPanelCommand({ artifactId: artifact.id }, `认可「${artifact.title}」这一版。`, `approve:${revision.revisionId}`,
      { kind: "standalone_artifact", artifactId: artifact.id, revisionId: revision.revisionId, action: "approve" },
      "认可结果未确认，可重试。");

  const matchesReservation = (records: readonly { key: string }[], selectionKeys: readonly string[]) =>
    records.length === selectionKeys.length && records.every((record, index) => record.key === selectionKeys[index]);
  const reservationChanged = "素材选择已变更，自动发送已取消。请核对附件后重新发送。";
  const sendMessage = async (mode: "new" | "steer" = "new", retry = false,
    attachmentTiming?: { clickedAt: number; readyAt: number } | null, reservedChoices?: readonly string[]) => {
    if (!ownsComposer() || sendingNow || sending.current.has(conversationId ?? "new")) return;
    if (skillMutation) { setActionError("Skill 目录正在更新，完成后再发送。聊天草稿已保留。"); return; }
    const draft = currentDraft;
    let previous = retry ? pendingForComposer : undefined;
    if (!retry && mode === "new") {
      // 另一页可能已认领，storage 通知还没投递。普通发送也先核对这份草稿的原命令。
      try {
        const scope = draftSendScope(draftId, visibleDraftSendId, storageOwner);
        const shared = readDraftSend(scope, visibleDraftSendId, storageOwner);
        if (shared?.state === "accepted") { consumeAcceptedDraft(draftId, visibleDraftSendId); return; }
        if (shared?.state === "pending") {
          if (reservedChoices) return;
          previous = { command: shared.command, draftSendId: visibleDraftSendId, draftScope: scope };
        } else if (conversationId && visibleDraftSendId.startsWith(legacyDraftSendId) && readLegacySend(conversationId, storageOwner)) {
          refreshDraftUploads();
          setActionError("旧版页面有待核对的发送，请先重试上次发送。当前草稿已保留。");
          return;
        }
      } catch { setActionError("无法核对这份草稿的发送状态，请恢复本地存储后重试。"); return; }
    }
    if (retry && !previous) return;
    const reusing = previous !== undefined;
    let selectedUploads: UploadAttachment[] = [];
    if (!reusing && mode === "new") {
      if (confirmationBlocked) return;
      // 实际发送前按当前时刻复核绑定提案是否已变更/到期/报价过期/受阻，防止发出必败旧 digest 或过期确认。
      if (draft.proposalId) {
        const liveProposal = cardProposals.find(item => item.id === draft.proposalId);
        const liveRebind = liveProposal ? rebindBlockedByProposal[liveProposal.id] : undefined;
        const liveBlock = describeReplyProposalBlock({
          proposalId: draft.proposalId,
          proposalDigest: draft.proposalDigest,
          proposal: liveProposal,
          rebinding: rebindingIds.includes(draft.proposalId),
          rebindBlockKind: liveProposal && liveRebind?.digest === liveProposal.digest ? liveRebind.kind : null,
          now: Date.now(),
        });
        if (liveBlock.notice && (liveBlock.blocksAllSend || isExactProposalConfirmationText(draft.text))) {
          setActionError(liveBlock.notice);
          return;
        }
      }
      // storage 通知可晚于点击。发送本身读共享选择，不使用渲染时已过期的附件。
      const latest = readDraftUploads(draftId);
      if (!latest) { setActionError("无法读取附件草稿，请恢复本地存储后重试。"); return; }
      const jobs = uploadsEntriesRef.current.filter(job => job.owner === draftId
        && (job.confirmedAt === null || latest.some(choice => choice.intent?.commandId === job.id)));
      if (latest.some(({ intent }) => intent && !jobs.some(job => job.id === intent.commandId))) {
        setActionError("有上次上传结果待核对的素材：请先选择原文件继续或移除，再发送。"); return;
      }
      if (reservedChoices && !matchesReservation(latest, reservedChoices)) { setActionError(reservationChanged); return; }
      selectedUploads = latest.flatMap(choice => choice.attachment ? [choice.attachment] : []);
      if (jobs.length > 0) {
        if (jobs.every(job => job.phase === "queued" || job.phase === "uploading")
          && (draft.text.trim() || selectedUploads.length) && !pendingForComposer) {
          setActionError("");
          const timing = streamDisconnected ? null : { clickedAt: performance.now(), readyAt: null };
          const reservation = { timing, selectionKeys: latest.map(choice => choice.key) };
          setAutoSendDrafts(current => current[draftId] === undefined ? { ...current, [draftId]: reservation } : current);
        } else if (jobs.some(job => job.phase === "selected") && draft.text.trim()) {
          setActionError("有待确认上传的素材：请先点击上方「确认拥有或获准使用，上传」，或移除素材后再发送。");
        } else if (jobs.some(job => job.phase === "failed") && draft.text.trim()) {
          setActionError("有上传失败的素材：请点击上方「重试上传」或「移除失败文件」后再发送。");
        }
        return;
      }
    }
    if (!reusing && ((!draft.text.trim() && selectedUploads.length === 0) || blocksCurrentDraft)) return;
    const submitAt = performance.now();
    const originGeneration = viewGeneration.current.token;
    // 用户提交瞬间预热审阅舞台与 review-workspace.css，不阻塞首屏 /agent 打开，但在首个交付前就绪。
    preloadWorkStageSurface();
    const activeMessage = view.messages.find(message => message.role === "user" && message.requestId === view.activeRequestId);
    const anchorContext = { artifacts: view.artifacts, works: view.works, runs: view.runs };
    const { text: submittedText, target } = resolvePausedAnchorOnSend({
      draft,
      anchor: playbackAnchor,
      mode,
      reusing,
      context: anchorContext,
    });
    if (!reusing && mode === "new" && target && !isRevisionCurrentHead(target, view.artifacts, view.works)) {
      setActionError("绑定的修改目标已过期，请查看最新版本，再决定是否修改。"); setSendingNow(false); return;
    }
    if (!reusing && mode === "steer" && target && (activeMessage?.target?.artifactId !== target.artifactId || activeMessage.target.revisionId !== target.revisionId)) {
      setActionError("这份草稿针对另一份产物，请正常发送为新请求，或先清除修改目标。"); setSendingNow(false); return;
    }
    let command: MessageInput = previous?.command ?? {
      ...messageInput(submittedText, mode === "steer" ? activeMessage?.target ?? null : target),
      proposalRef: draft.proposalId && draft.proposalDigest ? { proposalId: draft.proposalId, digest: draft.proposalDigest } : null,
      // G4-2：作品库选材只随 new 请求携带（steer 是对在途请求的补充说明）；重试沿用原命令。
      ...(mode === "new" && draft.librarySelections?.length ? { librarySelections: draft.librarySelections.map(pick => pick.selection) } : {}),
      ...(mode === "new" && selectedUploads.length ? { uploads: selectedUploads.map(item => item.source) } : {}),
      skillId: mode === "steer" ? null : skillId, mode, steerRequestId: mode === "steer" ? view.activeRequestId : null,
    };
    const sharedId = previous ? previous.draftSendId : mode === "new" ? visibleDraftSendId : undefined;
    let sharedScope = draftId;
    if (sharedId !== undefined) {
      try {
        sharedScope = previous?.draftScope ?? draftSendScope(draftId, sharedId, storageOwner);
        if (!reusing) {
          flushDraftSaves(draftId);
          const saved = loadDraftText(draftId, storageOwner);
          if (saved && saved.draftSendId === undefined && sharedId.startsWith(legacyDraftSendId)) {
            const { draftSendId: _draftSendId, ...observed } = draft;
            if (JSON.stringify(saved) !== JSON.stringify(observed)) {
              setActionError("旧版页面更新了草稿，请重新核对后发送。"); return;
            }
            saveComposerDraft(draftId, { ...saved, draftSendId: sharedId }, storageOwner);
          }
        }
        const claimed = claimDraftSend(sharedScope, sharedId, command, storageOwner);
        if (claimed.state === "accepted") { consumeAcceptedDraft(draftId, sharedId); return; }
        command = claimed.command;
      } catch {
        setActionError("无法保存共享的发送命令，消息未发出。请恢复浏览器本地存储后重试。");
        return;
      }
    }
    const sendingRecord: PendingDraftSend = sharedId === undefined ? { command } : { command, draftSendId: sharedId, draftScope: sharedScope };
    let id = conversationId;
    if (id === null) {
      if (sharedId === undefined) return;
      setActionError(""); sending.current.add("new"); setSendingNow(true);
      setPendingSend(current => ({ ...current, new: sendingRecord }));
      refreshDraftUploads();
      try {
        id = (await createDraftConversation(sharedId)).id;
        if (reservedChoices) {
          const latest = readDraftUploads(id);
          if (!latest || !matchesReservation(latest, reservedChoices) || latest.some(choice => choice.intent)) {
            setActionError(reservationChanged); setSendingNow(false); return;
          }
        }
      } catch (error) {
        setActionError(error instanceof Error ? error.message : "创建会话结果未确认，可重试原命令。");
        setSendingNow(false); return;
      } finally { sending.current.delete("new"); }
    }
    if (sharedId === undefined && !reusing) {
      try { localStorage.setItem(agentStorageKey("send", id, storageOwner), JSON.stringify(command)); } catch { /* 内存保留原 commandId。 */ }
    }
    setActionError(""); sending.current.add(id); setSendingNow(true);
    setPendingSend(current => {
      const next = { ...current, [id]: sendingRecord };
      if (next.new?.command.commandId === command.commandId) delete next.new;
      return next;
    });
    const forget = () => {
      setPendingSend(current => {
        if (current[id]?.command.commandId !== command.commandId) return current;
        const next = { ...current }; delete next[id]; return next;
      });
      if (sharedId === undefined) {
        try {
          if (readLegacySend(id, storageOwner)?.commandId === command.commandId) localStorage.removeItem(agentStorageKey("send", id, storageOwner));
        } catch { /* 缓存清理不改变服务端回执。 */ }
        refreshDraftUploads();
      }
    };
    const storedTextAtSubmit = loadDraftText(id, storageOwner)?.text;
    try {
      // 欢迎页建会话也是本次等待的一部分。若期间已转去其他会话，旧点击失效。
      if (command.mode === "new" && attachmentTiming !== null && mounted.current && activeId.current === id &&
        (viewGeneration.current.token === originGeneration ||
          (conversationId === null && viewGeneration.current.id === id && viewGeneration.current.token === originGeneration + 1))) {
        timingTracker.markSubmitStart(command.commandId, id, submitAt, attachmentTiming);
      }
      const receipt = await agentApi.sendMessages(id, command);
      if (command.mode === "new") bindSubmittedTurnTiming(command.commandId, id, receipt);
      if (sharedId !== undefined) {
        try { acceptDraftSend(sharedScope, sharedId, storageOwner); } catch { /* 已受理；存储失败时仍可凭原命令向服务端核对。 */ }
        refreshDraftUploads();
      }
      forget();
      // 原型约定：指定 Skill 只用于下一条请求。new 被服务端明确接收后恢复自动选择；
      // 结果未知或明确未受理时不消费（原请求仍带当时 skillId），steer 不携带也不消费。
      if (command.mode === "new") {
        setSkillId(null);
        if (command.uploads?.length) {
          changeDraftUploads(() => retireUploadRecords(draftUploads(id, storageOwner).filter(({ attachment }) => attachment
            && command.uploads!.some(ref => ref.artifactId === attachment.source.artifactId && ref.revisionId === attachment.source.revisionId))));
        }
      }
      if (sharedId !== undefined) consumeAcceptedDraft(id, sharedId);
      else setDrafts(current => {
        const pending = current[id];
        const saved = loadDraftText(id, storageOwner);
        // 旧命令没有草稿身份，不消费其他页后来保存的带版本草稿。
        if (reusing && command.mode === "new" && saved?.draftSendId !== undefined) return current;
        // 首次干预可继承正在执行的目标；旧格式重试只能依据原 command。
        const submittedTarget = reusing ? command.target : target;
        if ((pending?.text.trim() !== command.text && pending?.text.trim() !== draft.text.trim())
          || pending.targetArtifactId !== (submittedTarget?.artifactId ?? null)
          || pending.targetRevisionId !== (submittedTarget?.revisionId ?? null)
          || (pending.targetWorkId ?? null) !== (submittedTarget?.workId ?? null)
          || JSON.stringify(pending.targetSegment ?? null) !== JSON.stringify(submittedTarget?.segment ?? null)
          || (pending.proposalId ?? null) !== (command.proposalRef?.proposalId ?? null)
          || (pending.proposalDigest ?? null) !== (command.proposalRef?.digest ?? null)
          || JSON.stringify(pending.librarySelections ?? []) !== JSON.stringify(draft.librarySelections ?? [])) return current;
        // 上传选择分开消费；steer 只发文本，不修改下一条消息的附件或库选材。
        const keepPicks = command.mode === "new" ? [] : pending.librarySelections ?? [];
        const reset: DraftState = { text: "", targetArtifactId: null, targetRevisionId: null, targetWorkId: null, targetSegment: null, targetLabel: null, targetTimeSec: null, librarySelections: keepPicks };
        cancelDraftSave(id);
        if (saved && saved.text !== storedTextAtSubmit && saved.text.trim() !== command.text) return { ...current, [id]: saved };
        if (keepPicks.length || readDraftUploads(id)?.length) saveComposerDraft(id, reset, storageOwner); else clearDraft(id, storageOwner);
        return { ...current, [id]: reset };
      });
      await readEventEntity(id, { kind: "message.changed", entityId: receipt.messageId });
      // 从定位窗口发出的新消息晚于锚点，不进当前窗口；发完即回到最新窗口看到自己的消息。
      if (view.windowAnchor && activeId.current === id) navigate(`/agent/${encodeURIComponent(id)}`);
    } catch (error) {
      if (command.mode === "new") timingTracker.forgetCommand(command.commandId);
      // 缺少文本模型的明确拒绝也返回 503，其他结果未知的发送仍须保留原命令。
      const missingTextModel = canChatWithoutDefault && command.mode === "new" && error instanceof AgentApiError
        && error.payload.code === "CAPABILITY_UNAVAILABLE" && error.payload.retryAction === "none"
        && error.message.startsWith("尚未配置可用的文本模型");
      if (error instanceof AgentApiError && (error.payload.status < 500 || missingTextModel)
        && (sharedId === undefined || error.payload.code !== "IDEMPOTENCY_CONFLICT")) {
        if (sharedId !== undefined) {
          try { releaseDraftSend(sharedScope, sharedId, storageOwner); } catch { /* 下次仍用同一命令核对。 */ }
          refreshDraftUploads();
        }
        forget();
      }
      const message = missingTextModel
        ? `本次未选定文本模型。请在消息里直接点名，或${canManage ? "" : "请管理员"}设置默认文本模型。`
        : error instanceof Error ? error.message : "发送结果未确认，请先核对原请求状态。";
      if (draftNavigation.current?.id === id) draftNavigation.current.sendError = message;
      else if (activeId.current === id) setActionError(message);
    } finally { sending.current.delete(id); setSendingNow(false); }
  };

  const activeReservationChanged = Boolean(autoSendReservation && choices && !matchesReservation(choices, autoSendReservation.selectionKeys));
  useEffect(() => {
    if (activeReservationChanged) setActionError(reservationChanged);
  }, [draftId, activeReservationChanged]);
  // 摘要、进度、回执仍属同一选择；新增、移除、重选或换序都要重新确认发送。
  useEffect(() => {
    setAutoSendDrafts(current => {
      const armedIds = Object.keys(current);
      if (!armedIds.length) return current;
      let changed = false;
      const next = { ...current };
      for (const id of armedIds) {
        const jobs = uploads.entries.filter(job => job.owner === id);
        const latest = readDraftUploads(id);
        const invalidated = !latest || !matchesReservation(latest, next[id]!.selectionKeys)
          || latest.some(({ intent }) => intent && !jobs.some(job => job.id === intent.commandId));
        if (invalidated || jobs.some(job => job.phase === "failed" || job.phase === "selected")) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [uploads.entries, attachmentVersion, readDraftUploads]);

  // 候选采用沿用普通会话请求；准确引用藏在可读链接里，独立命令不消费输入框或 Skill 草稿。
  const adoptMaterial = async (batch: MaterialBatch, candidate: MaterialBatch["results"][number], index: number): Promise<boolean> => {
    const id = view.conversation.id;
    if (!id || materialAdoptDisabled || sending.current.has(id)) return false;
    const work = view.works.find(item => item.id === batch.workId);
    // 采用素材的默认对象：优先方案稿，其次内容稿（与旧阶段语义一致，来源改为审阅组事项）。
    const workItems = work ? work.reviewGroups.flatMap(group => group.items) : [];
    const source = workItems.find(item => item.role === "plan" && item.draft != null)?.draft
      ?? workItems.find(item => item.role === "content" && item.draft != null)?.draft ?? null;
    const target = work && source?.kind === "artifact_revision" ? { artifactId: source.artifactId, revisionId: source.revisionId, workId: work.id } : null;
    const linkLabel = (text: string) => text.replaceAll("[", "［").replaceAll("]", "］").replace(/\s+/g, " ");
    const batchUrl = new URL(`/api/agent/v1/material-batches/${encodeURIComponent(batch.batchId)}`, window.location.origin);
    batchUrl.hash = `candidate=${encodeURIComponent(candidate.candidateId)}`;
    const label = linkLabel(`「${batch.query.query || "素材搜索"}」原批次第 ${index + 1} ${MATERIAL_UNITS[candidate.kind]}「${candidate.title || MATERIAL_DEFAULT_TITLES[candidate.kind]}」`);
    const workRef = batch.workId ? `，用于[${linkLabel(work?.title ?? "原创作")}](${new URL(`/api/agent/v1/works/${encodeURIComponent(batch.workId)}`, window.location.origin).href})` : "，只作为本次对话的独立素材";
    const text = `请采用[${label}](${batchUrl.href})${workRef}。请先读回这个原始批次核对，不重新搜索。${candidate.provider === "freetouse" ? "用途不明且影响许可时请先向我澄清，不代填用途。" : ""}本次仅采用素材，不新建视频事项、不认可方案或开始制作。`;
    const storageKey = agentStorageKey("material", `${id}:${batch.batchId}:${candidate.candidateId}`, storageOwner);
    let command = messageInput(text, target);
    try {
      const saved = localStorage.getItem(storageKey);
      if (saved) command = JSON.parse(saved) as MessageInput;
      else localStorage.setItem(storageKey, JSON.stringify(command));
    } catch { /* 存储不可用时仍可发送本次请求。 */ }
    setActionError(""); sending.current.add(id); setSendingNow(true);
    try {
      timingTracker.markSubmitStart(command.commandId, id);
      const receipt = await agentApi.sendMessages(id, command);
      bindSubmittedTurnTiming(command.commandId, id, receipt);
      try { localStorage.removeItem(storageKey); } catch { /* 回执已明确，不改变用户草稿。 */ }
      await readEventEntity(id, { kind: "message.changed", entityId: receipt.messageId });
      return true;
    } catch (error) {
      timingTracker.forgetCommand(command.commandId);
      if (error instanceof AgentApiError && error.payload.status < 500) {
        try { localStorage.removeItem(storageKey); } catch { /* 拒绝原因仍按原样显示。 */ }
      }
      if (activeId.current === id) setActionError(error instanceof Error ? error.message : "采用请求结果未确认，可再次点击同一候选重试。");
      return false;
    } finally { sending.current.delete(id); setSendingNow(false); }
  };

  // 仅保存轻量 commandId 用于只读查询核对，绝不在 localStorage 持久化私有正文、附件或重放载荷。
  const readStoredRetryCommandId = (storageKey: string): string | null => {
    try {
      const raw = localStorage.getItem(storageKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { commandId?: unknown };
      return typeof parsed.commandId === "string" && parsed.commandId ? parsed.commandId : null;
    } catch {
      return null;
    }
  };
  const writeStoredRetryCommandId = (storageKey: string, commandId: string) => {
    try { localStorage.setItem(storageKey, JSON.stringify({ commandId })); } catch { /* 内存仍保留该 commandId。 */ }
  };
  const clearStoredRetryCommandId = (storageKey: string) => {
    try { localStorage.removeItem(storageKey); } catch { /* ignore */ }
  };

  // 只读核对「重试本轮」的 commandId：服务端已受理则同步进度并清理；确认未送达则清除未知状态回到可重试；仍未知则禁止误导重发。
  const reconcileTurnRetry = async (
    id: string,
    failedRequestId: string,
    commandId: string,
  ): Promise<"accepted" | "not_found" | "unknown"> => {
    const storageKey = agentStorageKey("retry-turn", `${id}:${failedRequestId}`, storageOwner);
    setPendingTurnRetry({
      conversationId: id,
      failedRequestId,
      commandId,
      status: "checking",
      note: "正在核对上次重试状态…",
    });
    try {
      const receipt = await agentApi.readMessageCommandReceipt(id, commandId);
      clearStoredRetryCommandId(storageKey);
      if (mounted.current && activeId.current === id) {
        setPendingTurnRetry(current => (current?.commandId === commandId ? null : current));
        setActionError("");
      }
      await readEventEntity(id, { kind: "message.changed", entityId: receipt.messageId });
      await refreshSnapshot(id);
      return "accepted";
    } catch (error) {
      if (!mounted.current || activeId.current !== id) return "unknown";
      if (error instanceof AgentApiError && error.payload.status === 404) {
        clearStoredRetryCommandId(storageKey);
        setPendingTurnRetry(current => (current?.commandId === commandId ? null : current));
        setActionError("上次重试尚未送达服务端，可重新点击「重试本轮」。");
        return "not_found";
      }
      setPendingTurnRetry({
        conversationId: id,
        failedRequestId,
        commandId,
        status: "unknown",
        note: "上次重试结果未确认，请先核对状态，勿重复发送。",
      });
      return "unknown";
    }
  };

  const reconcilePendingTurnRetry = async () => {
    if (!pendingTurnRetry || pendingTurnRetry.conversationId !== conversationId || pendingTurnRetry.status === "checking") return;
    await reconcileTurnRetry(pendingTurnRetry.conversationId, pendingTurnRetry.failedRequestId, pendingTurnRetry.commandId);
  };

  // 失败回合一键重试：仅在同 requestId 无已有提案/制作/产出且会话无在途/未知状态时允许重发，且仅缓存 commandId 做只读核对。
  const retryFailedTurn = async (failedRequestId: string | null) => {
    const id = view.conversation.id;
    if (!id || !failedRequestId || !canSend || sendingNow || sending.current.has(id) || view.activeRequestId || pendingForComposer) return;
    const hasQueued = view.requestMessages.some(
      item => item.role === "user" && item.state === "queued" && item.requestId !== view.activeRequestId
        && !(item.requestId && terminalRequestIds.has(item.requestId)),
    );
    if (hasQueued) return;
    const activePending = pendingTurnRetry && pendingTurnRetry.conversationId === id ? pendingTurnRetry : null;
    if (activePending) {
      if (activePending.failedRequestId === failedRequestId && activePending.status === "unknown") {
        await reconcileTurnRetry(id, failedRequestId, activePending.commandId);
      }
      return;
    }
    const existingProgress = resolveRequestProgressRecovery({
      requestId: failedRequestId,
      messages: view.messages,
      proposals: view.proposals,
      runs: view.runs,
      activeRequestId: view.activeRequestId,
      hasQueuedRequests: hasQueued,
      hasPendingComposer: Boolean(pendingForComposer),
      pendingTurnRetry: null,
    });
    if (existingProgress) return;
    const failedUserMsg = [...view.messages].reverse().find(item => item.role === "user" && item.requestId === failedRequestId);
    if (!failedUserMsg) return;
    const storageKey = agentStorageKey("retry-turn", `${id}:${failedRequestId}`, storageOwner);
    const storedCommandId = readStoredRetryCommandId(storageKey);
    if (storedCommandId) {
      // 存在上次遗留的 commandId：先只读核对服务端是否已受理，不盲发。
      const checked = await reconcileTurnRetry(id, failedRequestId, storedCommandId);
      if (checked !== "not_found") return;
    }
    const retryReviewContext = failedUserMsg.reviewContext
      ? (() => {
          const { supersedesCommandId: _superseded, ...rest } = failedUserMsg.reviewContext;
          return rest;
        })()
      : null;
    const command: MessageInput = {
      ...messageInput(failedUserMsg.text, failedUserMsg.target ?? null),
      ...(failedUserMsg.librarySelections.length ? { librarySelections: failedUserMsg.librarySelections } : {}),
      ...(failedUserMsg.uploads?.length ? { uploads: failedUserMsg.uploads.map(item => item.source) } : {}),
      ...(!failedUserMsg.target && retryReviewContext != null ? { reviewContext: retryReviewContext } : {}),
      skillId: null,
      mode: "new",
      steerRequestId: null,
    };
    writeStoredRetryCommandId(storageKey, command.commandId);
    setActionError(""); sending.current.add(id); setSendingNow(true);
    try {
      timingTracker.markSubmitStart(command.commandId, id);
      const receipt = await agentApi.sendMessages(id, command);
      bindSubmittedTurnTiming(command.commandId, id, receipt);
      clearStoredRetryCommandId(storageKey);
      if (mounted.current && activeId.current === id) {
        setPendingTurnRetry(current => (current?.commandId === command.commandId ? null : current));
      }
      await readEventEntity(id, { kind: "message.changed", entityId: receipt.messageId });
      if (receipt.state === "queued" || receipt.state === "running") {
        await refreshSnapshot(id);
      }
    } catch (error) {
      timingTracker.forgetCommand(command.commandId);
      if (error instanceof AgentApiError && error.payload.status < 500) {
        clearStoredRetryCommandId(storageKey);
        if (mounted.current && activeId.current === id) {
          setPendingTurnRetry(current => (current?.commandId === command.commandId ? null : current));
          setActionError(error.message);
        }
        return;
      }
      // 网络断开或 5xx 时结果未知：仅凭 commandId 只读核对回执，绝不误导用户重复发新单。
      await reconcileTurnRetry(id, failedRequestId, command.commandId);
    } finally { sending.current.delete(id); setSendingNow(false); }
  };

  const stopActive = async () => {
    if (!conversationId || !view.activeRequestId) return true;
    const id = conversationId;
    try { await agentApi.stopRequest(view.activeRequestId); await refreshSnapshot(id); return true; }
    catch (error) { if (activeId.current === id) setActionError(error instanceof Error ? error.message : "停止失败。"); return false; }
  };
  const hasEditWorks = view.works.some(work => work.editJobId);
  const editWorksRevisionKey = `${view.works.filter(work => work.editJobId).map(work => `${work.id}:${work.revision}`).join(",")}|${streamCursor?.generation ?? 0}`;
  const deepLinkEditJob = params.get("editJob");
  const deepLinkEditRevRaw = Number(params.get("editRev"));
  const deepLinkEditRev = Number.isInteger(deepLinkEditRevRaw) && deepLinkEditRevRaw >= 1 ? deepLinkEditRevRaw : null;
  const editSession = useEditSession({
    conversationId,
    enabled: Boolean(conversationId && hasEditWorks && !view.windowAnchor),
    revisionKey: editWorksRevisionKey,
    works: view.works,
    runs: view.runs,
    artifacts: view.artifacts,
    revisions: revisionCache,
    storageOwner,
    persistTarget: !view.windowAnchor,
    deepLinkJobId: deepLinkEditJob,
    deepLinkRevision: deepLinkEditRev,
  });
  editJobsRef.current = editSession.jobs;
  const [autoExpandRemixRevisionId, setAutoExpandRemixRevisionId] = useState<string | null>(null);

  const dismissMobileChatDrawer = () => {
    if (chatFocusFrame.current !== null) {
      cancelAnimationFrame(chatFocusFrame.current);
      chatFocusFrame.current = null;
    }
    chatDrawerRef.current = false;
    setChatDrawer(false);
  };
  useEffect(() => {
    if (page !== "chat") openIntent.current++;
  }, [page]);

  const openArtifact = (artifactId: string, revisionId?: string) => {
    userArtifactOpens.current++;
    dismissMobileChatDrawer();
    editSession.closeJob();
    setFinishedVideoFeedback(null);
    if (revisionId) revisionStore.touch(`${artifactId}:${revisionId}`);
    const intent = ++openIntent.current, generation = viewGeneration.current.token, cid = conversationId;
    const known = view.artifacts.find(item => item.id === artifactId);
    const revision = revisionId ?? known?.revisionId;
    setActionError("");
    if (revision) { setInspectedRun(null); setSelection({ artifactId, revisionId: revision }); }
    else void agentApi.readArtifactHead(artifactId).then(head => {
      if (!mounted.current || viewGeneration.current.token !== generation || openIntent.current !== intent) return;
      const prior = cid ? cache.current.get(cid) : undefined;
      if (prior && cid) {
        const next = { ...prior, artifacts: mergeArtifacts(prior.artifacts, [head]) };
        cache.current.set(cid, next); setView(next);
      }
      setInspectedRun(null); setSelection({ artifactId, revisionId: head.revisionId });
    }).catch(error => { if (viewGeneration.current.token === generation && openIntent.current === intent) setActionError(error.message); });
    if (cid) setNotices(current => {
      const byConversation = new Map(current.byConversation);
      byConversation.set(cid, (byConversation.get(cid) ?? []).filter(value => value !== artifactId));
      return { byConversation };
    });
  };
  // openRun、成片直放与面板被动补读共用：按 ID 读 run，连同其引用合入当前会话缓存（E1）。
  const loadRunIntoCache = useCallback(async (id: string, runId: string, current: () => boolean): Promise<{
    run: Run;
    view: ConversationView;
    revisions: Record<string, ArtifactRevision>;
    errors: Record<string, string>;
  } | null> => {
    const run = await agentApi.readRun(runId);
    if (!current()) return null;
    const prior = cache.current.get(id); if (!prior) return null;
    const refs = await hydrateReferences([], { ...prior, runs: mergeRuns(prior.runs, [run]) }, revisionStore.values);
    if (!current()) return null;
    const latest = cache.current.get(id)!;
    const next = { ...latest, artifacts: mergeArtifacts(latest.artifacts, refs.artifacts), proposals: mergeProposals(latest.proposals, refs.proposals), runs: mergeRuns(latest.runs, refs.runs) };
    cache.current.set(id, next); setView(next);
    rememberRevisions(id, refs.revisions);
    const mergedRevisions = { ...revisionStore.values, ...refs.revisions };
    setReferenceErrors(errors => {
      const merged = { ...errors, ...refs.errors };
      if (!refs.errors[`run:${runId}`]) delete merged[`run:${runId}`];
      return merged;
    });
    return { run, view: next, revisions: mergedRevisions, errors: refs.errors };
  }, []);
  const inspectedRunLoaded = view.runs.some(run => run.id === inspectedRun);
  useEffect(() => {
    if (!inspectedRun || inspectedRunLoaded || !conversationId || view.conversation.id !== conversationId) return;
    let disposed = false;
    const generation = viewGeneration.current.token;
    const current = () => !disposed && mounted.current && viewGeneration.current.token === generation;
    setReferenceErrors(errors => { const next = { ...errors }; delete next[`run:${inspectedRun}`]; return next; });
    void loadRunIntoCache(conversationId, inspectedRun, current).catch(error => {
      if (current()) setReferenceErrors(errors => ({ ...errors, [`run:${inspectedRun}`]: error instanceof Error ? error.message : "无法读取制作记录" }));
    });
    return () => { disposed = true; };
  }, [inspectedRun, inspectedRunLoaded, conversationId, view.conversation.id, runReadAttempt, loadRunIntoCache]);
  const openRun = async (runId: string) => {
    if (!conversationId) return;
    dismissMobileChatDrawer();
    editSession.closeJob();
    setFinishedVideoFeedback(null);
    const id = conversationId, generation = viewGeneration.current.token, intent = ++openIntent.current;
    const current = () => mounted.current && viewGeneration.current.token === generation && openIntent.current === intent && pageRef.current === "chat";
    setActionError("");
    try { if (await loadRunIntoCache(id, runId, current)) setInspectedRun(runId); }
    catch (error) { if (current()) setActionError(error instanceof Error ? error.message : "无法读取这条制作记录，请重试。"); }
  };
  const selectFinishedCandidate = (candidate: Extract<FinishedVideoResolution, { kind: "ambiguous" }>["candidates"][number]) => {
    dismissMobileChatDrawer();
    editSession.closeJob();
    setFinishedVideoFeedback(null);
    openIntent.current++;
    setAutoExpandRemixRevisionId(null);
    setInspectedRun(null);
    setOpenBatchId(null);
    if (candidate.target) {
      setSelection(null);
      setSelectedWorkId(candidate.target.workId);
      setReviewNavigation(candidate.target);
    } else {
      setSelection({ artifactId: candidate.ref.artifactId, revisionId: candidate.ref.revisionId });
    }
  };
  // E1 成片直放：只解析该任务绑定的 run，缺失则按 ID 补读；异步前后均复核用户意图，迟到响应绝不覆盖新视图。
  const playFinishedVideo = async (job: EditJob, options?: { expandRemix?: boolean }) => {
    if (!conversationId || !job.runId) return;
    const cid = conversationId;
    const runId = job.runId;
    const intent = ++openIntent.current;
    const generation = viewGeneration.current.token;
    dismissMobileChatDrawer();
    setAutoExpandRemixRevisionId(null);
    setFinishedVideoFeedback(null);
    setActionError("");
    const stillIntended = () => mounted.current
      && activeId.current === cid
      && viewGeneration.current.token === generation
      && openIntent.current === intent
      && pageRef.current === "chat"
      && !chatDrawerRef.current;

    let targetView = cache.current.get(cid) ?? view;
    let targetRevisions = revisionStore.values;
    let targetErrors: Record<string, string> = referenceErrors;
    let run = targetView.runs.find(item => item.id === runId);

    const needsHydrate = !run || run.outputRevisions.some(
      ref => !targetView.artifacts.some(item => item.id === ref.artifactId)
        || !targetRevisions[`${ref.artifactId}:${ref.revisionId}`],
    );

    if (needsHydrate) {
      try {
        const loaded = await loadRunIntoCache(cid, runId, stillIntended);
        if (!stillIntended()) return;
        if (!loaded) {
          setFinishedVideoFeedback({
            jobId: job.id,
            runId,
            resolution: { kind: "error", message: "未能读取该次制作结果，请重试或查看制作记录。" },
          });
          if (narrow) editSession.openJob(job.id, { workId: job.workId });
          return;
        }
        run = loaded.run;
        targetView = loaded.view;
        targetRevisions = loaded.revisions;
        targetErrors = { ...referenceErrors, ...loaded.errors };
      } catch (error) {
        if (!stillIntended()) return;
        setFinishedVideoFeedback({
          jobId: job.id,
          runId,
          resolution: { kind: "error", message: error instanceof Error ? error.message : "读取成片失败，请重试。" },
        });
        if (narrow) editSession.openJob(job.id, { workId: job.workId });
        return;
      }
    }

    if (!stillIntended() || !run) return;
    if (run.state !== "succeeded") {
      setInspectedRun(run.id);
      return;
    }

    const resolution = resolveRunFinishedVideo(run, targetView.works, targetView.artifacts, targetRevisions, targetErrors);
    if (!stillIntended()) return;

    if (resolution.kind === "review_target") {
      editSession.closeJob();
      setAutoExpandRemixRevisionId(options?.expandRemix ? resolution.ref.revisionId : null);
      setSelection(null);
      setInspectedRun(null);
      setOpenBatchId(null);
      setSelectedWorkId(resolution.target.workId);
      setReviewNavigation(resolution.target);
      return;
    }
    if (resolution.kind === "artifact_revision") {
      editSession.closeJob();
      setAutoExpandRemixRevisionId(options?.expandRemix ? resolution.ref.revisionId : null);
      setInspectedRun(null);
      setOpenBatchId(null);
      setSelection({ artifactId: resolution.ref.artifactId, revisionId: resolution.ref.revisionId });
      return;
    }
    setFinishedVideoFeedback({ jobId: job.id, runId: run.id, resolution });
    if (narrow && editSession.activeJob?.id !== job.id) {
      editSession.openJob(job.id, { workId: job.workId });
    }
  };
  const openEditJob = (
    jobId: string,
    opts?: { workId?: string; focusConfirm?: boolean; focusIssue?: boolean; focusModify?: boolean; decisionRevision?: number | null },
  ) => {
    const job = editSession.jobs.find(item => item.id === jobId);
    const targetWorkId = opts?.workId || job?.workId || selectedWorkId || "";
    const wasDrawerOpen = narrow && chatDrawerRef.current;
    const savedScrollTop = chatScroll.current?.scrollTop ?? 0;
    openIntent.current++;
    dismissMobileChatDrawer();
    setAutoExpandRemixRevisionId(null);
    setSelection(null);
    setInspectedRun(null);
    setOpenBatchId(null);
    setFinishedVideoFeedback(null);
    if (targetWorkId) setSelectedWorkId(targetWorkId);
    editSession.openJob(jobId, {
      ...opts,
      workId: targetWorkId,
      returnOrigin: { chatDrawerWasOpen: wasDrawerOpen, chatScrollTop: savedScrollTop, triggerJobId: jobId },
    });
  };
  const closeEditJob = () => {
    openIntent.current++;
    setAutoExpandRemixRevisionId(null);
    const origin = editSession.closeJob();
    chatWorkspace.current?.querySelectorAll<HTMLMediaElement>("video, audio").forEach(media => {
      if (!media.paused) media.pause();
    });
    if (narrow && origin?.chatDrawerWasOpen) {
      // 手机返回恢复对话抽屉、原滚动位置、原按钮焦点与未发送草稿，不唤起键盘。
      chatDrawerRef.current = true;
      setChatDrawer(true);
      requestAnimationFrame(() => {
        if (chatScroll.current) chatScroll.current.scrollTop = origin.chatScrollTop;
        const trigger = chatScroll.current?.querySelector<HTMLElement>(`[data-edit-trigger="${CSS.escape(origin.triggerJobId)}"]`);
        trigger?.focus({ preventScroll: true });
      });
    }
  };
  const continueEditModify = async (job: EditJob) => {
    if (!conversationId) return;
    // 与一键「播放成片」解耦：直接打开并聚焦该版本的可执行调整入口，绝不自动派生或掉进无操作只读播放器。
    if (job.runId && !view.runs.some(run => run.id === job.runId)) {
      void ensureRun(job.runId);
    }
    openEditJob(job.id, { workId: job.workId, focusModify: true });
  };
  const openFinishedRecut = async (job: EditJob) => {
    await playFinishedVideo(job, { expandRemix: true });
  };
  // 所看视频修订的 run 不在已加载列表时按 ID 补读（E1）：不跳页、不换制作记录视图；
  // 失败只记 run 级引用错误供面板提示重试，不弹全局错误。
  const ensureRun = async (runId: string) => {
    if (!conversationId) return;
    const id = conversationId, generation = viewGeneration.current.token;
    const current = () => mounted.current && viewGeneration.current.token === generation;
    try { await loadRunIntoCache(id, runId, current); }
    catch (error) {
      if (current()) setReferenceErrors(errors => ({ ...errors, [`run:${runId}`]: error instanceof Error ? error.message : "读取失败" }));
    }
  };
  // 已提交剪辑任务绑定的 run 若不在首页 runs 中，按 ID 被动补读（不跳页），让旧成功任务一眼可见「播放成片」。
  const missingEditRunIds = editSession.jobs
    .filter(job => job.state === "submitted" && job.runId && !view.runs.some(run => run.id === job.runId) && !referenceErrors[`run:${job.runId}`])
    .map(job => job.runId!)
    .join(",");
  useEffect(() => {
    if (!conversationId || !missingEditRunIds) return;
    for (const runId of missingEditRunIds.split(",")) {
      if (runId) void ensureRun(runId);
    }
  }, [conversationId, missingEditRunIds]);
  const retryReferences = async () => {
    if (!conversationId) return;
    const id = conversationId, generation = viewGeneration.current.token;
    const refs = await hydrateReferences(view.messages, view, revisionStore.values);
    if (!mounted.current || viewGeneration.current.token !== generation) return;
    const prior = cache.current.get(id); if (!prior) return;
    const next = { ...prior, artifacts: mergeArtifacts(prior.artifacts, refs.artifacts), proposals: mergeProposals(prior.proposals, refs.proposals), runs: mergeRuns(prior.runs, refs.runs) };
    cache.current.set(id, next); setView(next); setReferenceErrors(refs.errors);
    rememberRevisions(id, refs.revisions);
  };
  function invalidateArchivedMedia() {
    setRevisionCache(revisionStore.invalidateMedia());
    void retryReferences();
  }
  const feedback = useFeedbackDrafts(conversationId, async id => { await refreshSnapshot(id); }, setActionError, storageOwner);
  const feedbackTarget = selection
    ? { ...selection, workId: view.artifacts.find(item => item.id === selection.artifactId)?.workId ?? null }
    : null;
  const { text: feedbackDraft, saved: feedbackSaved, busy: savingFeedback } = feedback.forTarget(feedbackTarget);
  const updateFeedback = (text: string) => { if (feedbackTarget) feedback.edit(feedbackTarget, text); };
  const saveFeedback = () => { if (feedbackTarget) return feedback.submit(feedbackTarget); };

  // 零多余回流的输入区自适应高度：文本/行数未变化或短单行未曾撑高时不读 scrollHeight、不写 style.height。
  const composerMetrics = useRef<{ text: string; lineCount: number; height: number }>({ text: "", lineCount: 1, height: 0 });
  useEffect(() => {
    const element = composerInput.current;
    const text = currentDraft.text;
    const prev = composerMetrics.current;
    if (!element || text === prev.text) return;
    const lineCount = text.length === 0 ? 1 : text.split("\n").length;
    if (text.length === 0) {
      if (prev.height !== 0) element.style.height = "";
      composerMetrics.current = { text: "", lineCount: 1, height: 0 };
      return;
    }
    if (lineCount === 1 && text.length < 48 && prev.height === 0) {
      composerMetrics.current = { text, lineCount: 1, height: 0 };
      return;
    }
    const shrinking = lineCount < prev.lineCount || text.length < prev.text.length;
    if (!shrinking && lineCount === prev.lineCount && prev.height > 0 && Math.abs(text.length - prev.text.length) < 12) {
      composerMetrics.current = { text, lineCount, height: prev.height };
      return;
    }
    if (shrinking) element.style.height = "auto";
    const scrollHeight = element.scrollHeight;
    const nextHeight = scrollHeight > 62 ? Math.min(160, scrollHeight) : 0;
    if (nextHeight !== prev.height || shrinking) {
      const nextStyle = nextHeight === 0 ? "" : `${nextHeight}px`;
      if (element.style.height !== nextStyle) element.style.height = nextStyle;
    }
    composerMetrics.current = { text, lineCount, height: nextHeight };
  }, [currentDraft.text]);

  // 钉底滚动：消息列表变化在父级处理；流式文本增长由子组件经 onGrow 通知（状态已下沉）。
  // 空会话钉顶不滚底：480px 矮窗下滚到底会把欢迎标题与选题签切出视口（B13-POLISH-05）。
  const messageCount = view.messages.length;
  const keepChatPinned = useCallback(() => {
    const element = chatScroll.current;
    if (!element) return;
    if (!messageCount && !streamingId.current) {
      if (element.scrollTop !== 0) element.scrollTop = 0;
      return;
    }
    if (pinnedBottom.current) {
      const targetTop = element.scrollHeight - element.clientHeight;
      if (targetTop > 0 && Math.abs(element.scrollTop - targetTop) > 1) element.scrollTop = element.scrollHeight;
    }
  }, [messageCount]);
  useEffect(() => { keepChatPinned(); }, [view.messages, draftPanels, contextNote, keepChatPinned]);
  const onChatScroll = () => {
    scrollIntent.current++;
    const element = chatScroll.current;
    if (!element) return;
    pinnedBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight <= 80;
    if (pinnedBottom.current) setUnseenMessages(false);
  };
  const loadOlder = async () => {
    if (!conversationId || !view.olderCursor) return;
    const id = conversationId, cursor = view.olderCursor, generation = viewGeneration.current.token;
    const key = `${generation}:${id}:${cursor}`;
    if (paging.current.has(key)) return;
    paging.current.add(key);
    const scroll = scrollIntent.current;
    const anchor = [...(chatScroll.current?.querySelectorAll<HTMLElement>("[data-message-id]") ?? [])]
      .find(item => item.getBoundingClientRect().bottom > (chatScroll.current?.getBoundingClientRect().top ?? 0));
    const top = anchor?.getBoundingClientRect().top;
    try {
      const page = await agentApi.loadMoreMessages(id, cursor);
      if (!mounted.current || viewGeneration.current.token !== generation) return;
      const prior = cache.current.get(id); if (!prior) return;
      const refs = await hydrateReferences(page.items, prior, revisionStore.values);
      if (!mounted.current || viewGeneration.current.token !== generation) return;
      const latest = cache.current.get(id)!;
      const next = { ...latest, messages: mergeMessages(latest.messages, page.items),
        artifacts: mergeArtifacts(latest.artifacts, refs.artifacts), proposals: mergeProposals(latest.proposals, refs.proposals), runs: mergeRuns(latest.runs, refs.runs),
        olderCursor: latest.olderCursor === cursor ? page.nextCursor : latest.olderCursor };
      cache.current.set(id, next); setView(next);
      rememberRevisions(id, refs.revisions); setReferenceErrors(current => ({ ...current, ...refs.errors }));
      requestAnimationFrame(() => {
        if (chatScroll.current && anchor?.isConnected && top !== undefined && viewGeneration.current.token === generation && scrollIntent.current === scroll) {
          chatScroll.current.scrollTop += anchor.getBoundingClientRect().top - top;
        }
      });
    } catch (error) { if (viewGeneration.current.token === generation) setActionError(error instanceof Error ? error.message : "读取更早消息失败。"); }
    finally { paging.current.delete(key); }
  };
  const loadMoreOutputs = async (kind: "artifacts" | "proposals" | "runs") => {
    if (!conversationId) return;
    const id = conversationId, generation = viewGeneration.current.token;
    const field = kind === "artifacts" ? "artifactCursor" : kind === "proposals" ? "proposalCursor" : "runCursor";
    const cursor = view[field]; if (!cursor) return;
    const key = `${generation}:${id}:${kind}:${cursor}`;
    if (paging.current.has(key)) return;
    paging.current.add(key);
    try {
      const page = kind === "artifacts" ? await agentApi.loadMoreArtifacts(id, cursor) : kind === "proposals" ? await agentApi.loadMoreProposals(id, cursor) : await agentApi.loadMoreRuns(id, cursor);
      if (!mounted.current || viewGeneration.current.token !== generation) return;
      const prior = cache.current.get(id); if (!prior) return;
      const refs = await hydrateReferences([], {
        artifacts: kind === "artifacts" ? mergeArtifacts(prior.artifacts, page.items as ArtifactHead[]) : prior.artifacts,
        proposals: kind === "proposals" ? mergeProposals(prior.proposals, page.items as Proposal[]) : prior.proposals,
        runs: kind === "runs" ? mergeRuns(prior.runs, page.items as Run[]) : prior.runs,
      }, revisionStore.values);
      if (!mounted.current || viewGeneration.current.token !== generation) return;
      const latest = cache.current.get(id)!;
      const next = { ...latest, artifacts: mergeArtifacts(latest.artifacts, refs.artifacts), proposals: mergeProposals(latest.proposals, refs.proposals), runs: mergeRuns(latest.runs, refs.runs),
        [field]: latest[field] === cursor ? page.nextCursor : latest[field] };
      cache.current.set(id, next); setView(next); rememberRevisions(id, refs.revisions);
      setReferenceErrors(current => ({ ...current, ...refs.errors }));
    } catch (error) { if (viewGeneration.current.token === generation) setActionError(error instanceof Error ? error.message : "读取失败。"); }
    finally { paging.current.delete(key); }
  };
  const loadMoreWorks = async () => {
    if (!conversationId) return;
    const id = conversationId, generation = viewGeneration.current.token;
    const cursor = view.workCursor; if (!cursor) return;
    const key = `${generation}:${id}:works:${cursor}`;
    if (paging.current.has(key)) return;
    paging.current.add(key);
    try {
      const page = await agentApi.loadMoreWorks(id, cursor);
      if (!mounted.current || viewGeneration.current.token !== generation) return;
      const latest = cache.current.get(id); if (!latest) return;
      // 作品投影自包含，无引用补读；旧页晚到按 id+版本由 mergeWorks 吸收。
      const next = { ...latest, works: mergeWorks(latest.works, page.items), workCursor: latest.workCursor === cursor ? page.nextCursor : latest.workCursor };
      cache.current.set(id, next); setView(next);
    } catch (error) { if (viewGeneration.current.token === generation) setActionError(error instanceof Error ? error.message : "读取失败。"); }
    finally { paging.current.delete(key); }
  };
  const loadMoreConversations = async () => {
    if (!conversationCursor) return;
    try { const page = await agentApi.listConversations(conversationCursor); setConversations(current => mergeConversations(current, page.items)); setConversationCursor(page.nextCursor); }
    catch (error) { setActionError(error instanceof Error ? error.message : "读取失败。"); }
  };

  const originalLabels = useMemo(() => flowOriginalLabels(view.runs, view.proposals, view.artifacts, revisionCache),
    [view.runs, view.proposals, view.artifacts, revisionCache]);
  // 正式审阅组的卡片仍在组面板双区阅读，不能绕进独立查看器。
  const selectedReview = useMemo(() => {
    if (!selection) return null;
    const related = view.works.flatMap(work => work.reviewGroups.flatMap(group => group.items.flatMap(item => {
      const sources = [item.draft, item.approved, item.finalizedSource].filter(source => source?.kind === "artifact_revision" && source.artifactId === selection.artifactId);
      return sources.length ? [{ workId: work.id, groupId: group.id, itemId: item.id,
        exact: sources.some(source => source?.kind === "artifact_revision" && source.revisionId === selection.revisionId) }] : [];
    })));
    const exact = related.filter(item => item.exact);
    const matches = exact.length ? exact : related;
    // 来源不唯一或已经脱离当前事项时保留准确修订只读，不猜测某个视频事项。
    const match = matches.length === 1 ? matches[0]! : null;
    return match ? { ...selection, workId: match.workId, groupId: match.groupId, itemId: match.itemId } : null;
  }, [selection, view.works]);
  useEffect(() => {
    if (!selectedReview) return;
    setSelectedWorkId(selectedReview.workId);
    setReviewNavigation(selectedReview);
    setSelection(null);
  }, [selectedReview]);
  const openArtifactHead = selection && !selectedReview ? view.artifacts.find(item => item.id === selection.artifactId) ?? null : null;
  const openRevision = selectedRevision ?? null;
  // 独立查看器与阶段面板一致：历史修订只读，意见/修改只针对最新稿（服务端合同只接受 head）。
  const viewingOldRevision = Boolean(selection && openArtifactHead && openArtifactHead.revisionId !== selection.revisionId);
  const unresolvedVideo = Boolean(openArtifactHead?.workId && openArtifactHead.kind === "video");
  const previewReadOnly = viewingOldRevision || unresolvedVideo;
  const standaloneScript = openArtifactHead?.kind === "script" && openArtifactHead.workId === null;
  useEffect(() => {
    if (!conversationId || !selection || !openRevision || page !== "chat" || inspectedRun || openArtifactHead?.revisionId !== selection.revisionId) return;
    setNotices(current => {
      const unread = current.byConversation.get(conversationId) ?? [];
      if (!unread.includes(selection.artifactId)) return current;
      const byConversation = new Map(current.byConversation);
      byConversation.set(conversationId, unread.filter(id => id !== selection.artifactId));
      return { byConversation };
    });
  }, [conversationId, selection, openRevision, openArtifactHead?.revisionId, page, inspectedRun]);
  // 预约了「上传完成后自动发送」的当前会话，在待上传队列清零且全部入库后自动触发发送。
  useEffect(() => {
    if (!ownsComposer() || !autoSendReservation || pendingFiles.length > 0 || hasPendingRecovery) return;
    const { timing, selectionKeys } = autoSendReservation;
    const attachmentTiming = timing === null ? null : { clickedAt: timing.clickedAt, readyAt: timing.readyAt ?? performance.now() };
    if (!canSendChat || Boolean(skillMutation) || sendingNow || pendingForComposer) {
      if (attachmentTiming && timing?.readyAt === null) {
        setAutoSendDrafts(current => current[draftId] === autoSendReservation
          ? { ...current, [draftId]: { timing: attachmentTiming, selectionKeys } } : current);
      }
      return;
    }
    if (autoSendTriggered.current.has(autoSendReservation)) return;
    autoSendTriggered.current.add(autoSendReservation);
    disarmAutoSend(draftId);
    if (currentDraft.text.trim() || readyUploads.length) {
      void sendMessage("new", false, page === "chat" ? attachmentTiming : null, selectionKeys);
    }
  }, [transition, autoSendReservation, pendingFiles.length, hasPendingRecovery, draftId, canSendChat, skillMutation, sendingNow, conversationId, pendingForComposer, currentDraft.text, readyUploads.length, page]);
  const materialAdoptDisabled = !canSend || Boolean(skillMutation) || sendingNow || Boolean(pendingForComposer) || Boolean(view.activeRequestId);
  const sortedMessages = useMemo(() => view.messages, [view.messages]);

  const openConversation = (id: string) => { abandonTransfer(); preloadWorkStageSurface(); setPage("chat"); setSidebarHidden(true); navigate(`/agent/${id}`); };
  const activeMessage = view.requestMessages.find(message => message.requestId === view.activeRequestId && message.role === "user");
  const activeWorkId = (requestProgress?.requestId === view.activeRequestId
    ? (requestProgress.workId ?? requestProgress.steps?.find(step => step.workId)?.workId)
    : undefined)
    ?? activeMessage?.reviewContext?.workId
    ?? activeMessage?.target?.workId
    ?? activeMessage?.execution?.progress?.workId
    ?? null;
  const activeWork = view.works.find(work => work.id === activeWorkId);
  const selectedRun = view.runs.find(run => run.id === inspectedRun);
  const activeEditJob = editSession.activeJob;
  if (selectedWorkId) lastSelectedWork.current = selectedWorkId;
  const workMode = view.works.length > 0 && !inspectedRun && !openArtifactHead && !openBatchId && !activeEditJob;
  useEffect(() => {
    // 隐藏视图保留输入与阅读位置，但不能继续在后台播放声音或解码视频。
    chatWorkspace.current?.querySelectorAll<HTMLMediaElement>("video, audio").forEach(media => {
      if (!media.paused && media.closest("[hidden]")) media.pause();
    });
  }, [page, workMode, selectedWorkId, activeEditJob?.id, editSession.activeDecision?.revision]);
  // 批次有自己的作品归属；独立展开，避免借用当前作品标题。
  const openBatch = (batchId: string) => {
    dismissMobileChatDrawer();
    editSession.closeJob();
    setFinishedVideoFeedback(null);
    openIntent.current++;
    setSelection(null); setInspectedRun(null);
    setOpenBatchId(batchId);
  };
  const backToWork = () => {
    openIntent.current++;
    editSession.closeJob();
    setFinishedVideoFeedback(null);
    setSelection(null); setInspectedRun(null); setOpenBatchId(null);
  };
  const selectWork = (id: string | null) => { backToWork(); setReviewNavigation(null); setSelectedWorkId(id); };
  const openReview = (target: ReviewNavigation) => { dismissMobileChatDrawer(); backToWork(); setSelectedWorkId(target.workId); setReviewNavigation(target); };
  const prefillSwitchTextModel = (modelId: string) => {
    const cleanId = modelId.trim();
    if (!cleanId) return;
    // 仅预填“切换到 MODEL_ID”，绝不自动发送、不改模型池，并完整保留用户已有草稿。
    updateDraft(draft => {
      const existing = draft.text;
      const trimmed = existing.trim();
      if (!trimmed || /^切换到\s+[A-Za-z0-9][A-Za-z0-9._-]{0,79}\s*$/u.test(trimmed)) {
        return { text: `切换到 ${cleanId}` };
      }
      const prefixed = /^切换到\s+[A-Za-z0-9][A-Za-z0-9._-]{0,79}，请继续处理：\n([\s\S]*)$/u.exec(existing);
      if (prefixed) {
        return { text: `切换到 ${cleanId}，请继续处理：\n${prefixed[1]}` };
      }
      return { text: `切换到 ${cleanId}，请继续处理：\n${existing}` };
    }, false);
    composerInput.current?.focus();
  };
  const openModelsSettings = useCallback(() => {
    preloadFrameSettings();
    setPageRef.current("models");
  }, []);
  // 切作品时清理右栏提案定位高亮，避免沿用上一作品的焦点目标。
  useEffect(() => { setProposalTarget(null); }, [selectedWorkId]);
  // 窄屏下任何"单件内容占据工作区"的形态（总览、单产物、制作记录、素材批次、剪辑审片）都收进抽屉式对话，保证右侧内容不与输入框抢高度。
  const compactWork = narrow && (workMode || Boolean(openArtifactHead) || Boolean(inspectedRun) || Boolean(openBatchId) || Boolean(activeEditJob));
  const needsWorkStage = conversationId !== null
    || view.works.length > 0
    || view.artifacts.length > 0
    || view.materialBatches.length > 0
    || view.runs.length > 0
    || view.proposals.length > 0
    || Object.keys(draftPanels).length > 0
    || sendingNow
    || Boolean(openBatchId)
    || Boolean(inspectedRun)
    || Boolean(selection)
    || Boolean(activeEditJob);
  // 同一提案只在右栏提案区可见展开时由右栏承载唯一完整卡；窄屏纯对话或抽屉覆盖舞台时交回对话流，绝不两处失联。
  const stageProposalsActive = page === "chat"
    && needsWorkStage
    && proposalsOpen
    && !(narrow && !compactWork)
    && !(compactWork && chatDrawer);
  const stageHostedProposalIds = useMemo(
    () => stageProposalsActive ? new Set(cardProposals.map(proposal => proposal.id)) : new Set<string>(),
    [stageProposalsActive, cardProposals],
  );
  const locateProposalRef = useRef({ stageProposalsActive, cardProposals });
  locateProposalRef.current = { stageProposalsActive, cardProposals };
  const locateProposal = useCallback((proposalId: string) => {
    const { stageProposalsActive: active, cardProposals: current } = locateProposalRef.current;
    const matched = active ? current.find(item => item.id === proposalId) : undefined;
    if (matched) {
      setProposalTarget({ workId: matched.spec.workId, proposalId: matched.id });
      return;
    }
    const node = document.querySelector<HTMLElement>(`[data-proposal-primary="${CSS.escape(proposalId)}"]`);
    node?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
    node?.focus?.({ preventScroll: true });
  }, []);
  const messageCallbacks = useRef({ openArtifact, openRun, openBatch, acceptProposal, rebindProposal, clearProposalRebindError, reconcileProposalRebind, replyToProposal, locateProposal, retryReferences, retryFailedTurn, reconcilePendingTurnRetry, prefillSwitchTextModel });
  messageCallbacks.current = { openArtifact, openRun, openBatch, acceptProposal, rebindProposal, clearProposalRebindError, reconcileProposalRebind, replyToProposal, locateProposal, retryReferences, retryFailedTurn, reconcilePendingTurnRetry, prefillSwitchTextModel };
  const messageActions = useMemo(() => ({
    onOpenArtifact: (id: string, rev?: string) => messageCallbacks.current.openArtifact(id, rev),
    onOpenRun: (id: string) => void messageCallbacks.current.openRun(id),
    onOpenBatch: (id: string) => messageCallbacks.current.openBatch(id),
    onAccept: (proposal: Proposal) => void messageCallbacks.current.acceptProposal(proposal),
    onRebind: (proposal: Proposal, changes: import("../../shared/agent/generated/contracts.js").RebindProposal["changes"]) =>
      messageCallbacks.current.rebindProposal(proposal, changes),
    onClearRebindError: (proposalId: string) => messageCallbacks.current.clearProposalRebindError(proposalId),
    onReconcileRebind: (proposal: Proposal) => messageCallbacks.current.reconcileProposalRebind(proposal),
    onReply: (proposal: Proposal) => { messageCallbacks.current.replyToProposal(proposal); composerInput.current?.focus(); },
    onLocateProposal: (proposalId: string) => messageCallbacks.current.locateProposal(proposalId),
    onRetry: () => void messageCallbacks.current.retryReferences(),
    onRetryTurn: (requestId: string | null) => void messageCallbacks.current.retryFailedTurn(requestId),
    onReconcileTurnRetry: () => void messageCallbacks.current.reconcilePendingTurnRetry(),
    onPrefillSwitchModel: (modelId: string) => messageCallbacks.current.prefillSwitchTextModel(modelId),
  }), []);
  const hasQueuedRequests = useMemo(() => view.requestMessages.some(
    message => message.role === "user"
      && message.state === "queued"
      && message.requestId !== view.activeRequestId
      && !(message.requestId && terminalRequestIds.has(message.requestId)),
  ), [view.requestMessages, view.activeRequestId, terminalRequestIds]);
  const activePendingTurnRetry = pendingTurnRetry && pendingTurnRetry.conversationId === conversationId ? pendingTurnRetry : null;
  const canRetryTurn = canSend && !sendingNow && !view.activeRequestId && !hasQueuedRequests && !pendingForComposer && !activePendingTurnRetry;
  // 刷新/切回会话时若本地有上次重试留下的 commandId，仅发只读查询核对服务端状态，绝不重放缓存载荷。
  const checkedTurnRetryKeys = useRef(new Set<string>());
  useEffect(() => {
    if (!conversationId || pendingTurnRetry?.conversationId === conversationId) return;
    const noticeReqIds = sortedMessages
      .filter(item => item.role === "system_notice" && TURN_FAILURE_NOTICE_PREFIX(item.text) && item.requestId)
      .map(item => item.requestId!);
    for (const failedRequestId of noticeReqIds) {
      const storageKey = agentStorageKey("retry-turn", `${conversationId}:${failedRequestId}`, storageOwner);
      if (checkedTurnRetryKeys.current.has(storageKey)) continue;
      const storedCommandId = readStoredRetryCommandId(storageKey);
      if (!storedCommandId) continue;
      checkedTurnRetryKeys.current.add(storageKey);
      void reconcileTurnRetry(conversationId, failedRequestId, storedCommandId);
      break;
    }
  }, [conversationId, sortedMessages, storageOwner, pendingTurnRetry]);
  // 按同一 requestId 关联本轮已产生的提案/受理单/制作记录（含已终态）/产出，防止模型报错后误导用户重复提交。
  const requestRecoveryByMessageId = useMemo(() => {
    const map = new Map<string, RequestProgressRecovery>();
    for (const msg of sortedMessages) {
      if (msg.role !== "system_notice" || !TURN_FAILURE_NOTICE_PREFIX(msg.text)) continue;
      const recovery = resolveRequestProgressRecovery({
        requestId: msg.requestId,
        messages: sortedMessages,
        proposals: view.proposals,
        runs: view.runs,
        activeRequestId: view.activeRequestId,
        hasQueuedRequests,
        hasPendingComposer: Boolean(pendingForComposer),
        pendingTurnRetry: activePendingTurnRetry,
      });
      if (recovery) map.set(msg.id, recovery);
    }
    return map;
  }, [sortedMessages, view.proposals, view.runs, view.activeRequestId, hasQueuedRequests, pendingForComposer, activePendingTurnRetry]);
  // 仅从服务端固定 system_notice 末尾解析余额不足「可改用「MODEL_ID」。」或 429「备选模型「MODEL_ID」。」并对照当前可用文本模型唯一核实；
  // 绝不从历史/默认/非系统文本猜测，也不向非管理员发起连接查询。
  const providerRecoveryHintsByMessageId = useMemo(() => {
    const map = new Map<string, ProviderRecoveryHint>();
    for (const msg of sortedMessages) {
      const hint = resolveNoticeRecoveryHint(msg, configuredTextModels);
      if (hint) map.set(msg.id, hint);
    }
    return map;
  }, [sortedMessages, configuredTextModels]);
  // 同一提案在原提案消息与受理通知中重复引用时，只在首条消息展开完整提案卡，后续引用显示单行关联条。
  const primaryProposalMessageById = useMemo(() => {
    const firstByProposal = new Map<string, string>();
    for (const message of sortedMessages) {
      for (const proposalId of message.references.proposalIds) {
        if (!firstByProposal.has(proposalId)) firstByProposal.set(proposalId, message.id);
      }
    }
    return firstByProposal;
  }, [sortedMessages]);
  const historyRows = useMemo(() => sortedMessages.map(message => {
    const uniqueProposalIds = message.references.proposalIds.length ? [...new Set(message.references.proposalIds)] : [];
    const collapsedProposalKey = uniqueProposalIds.length
      ? uniqueProposalIds.filter(id => stageHostedProposalIds.has(id) || primaryProposalMessageById.get(id) !== message.id).join(",")
      : "";
    const stageProposalKey = uniqueProposalIds.length && stageHostedProposalIds.size
      ? uniqueProposalIds.filter(id => stageHostedProposalIds.has(id)).join(",")
      : "";
    const requestEnded = Boolean(
      message.role === "user"
      && (message.state === "queued" || message.state === "running")
      && message.requestId
      && terminalRequestIds.has(message.requestId),
    );
    const providerRecoveryHint = providerRecoveryHintsByMessageId.get(message.id);
    const requestRecovery = requestRecoveryByMessageId.get(message.id);
    return <Fragment key={message.id}><MessageRow budgetRemaining={budgetRemaining} poolModels={mediaPoolModels} onOpenModelsSettings={canManage ? openModelsSettings : undefined} providerRecoveryHint={providerRecoveryHint} requestRecovery={requestRecovery} canManage={canManage} canRetryTurn={canRetryTurn} works={view.works} message={message} anchored={view.windowAnchor?.messageId === message.id} collapsedProposalKey={collapsedProposalKey} stageProposalKey={stageProposalKey} proposalDrafts={proposalDraftsRef.current} requestEnded={requestEnded} {...messageActions} artifacts={view.artifacts} proposals={cardProposals} runs={view.runs} materialBatches={view.materialBatches} accepting={accepting} rebindingIds={rebindingIds} revisions={revisionCache} originalLabels={originalLabels} errors={referenceErrors} /><ExecutionRecord message={message} works={view.works} /></Fragment>;
  }),
    [sortedMessages, primaryProposalMessageById, stageHostedProposalIds, terminalRequestIds, providerRecoveryHintsByMessageId, requestRecoveryByMessageId, view.works, view.windowAnchor, messageActions, view.artifacts, cardProposals, view.runs, view.materialBatches, accepting, rebindingIds, revisionCache, originalLabels, referenceErrors, budgetRemaining, mediaPoolModels, canManage, openModelsSettings, canRetryTurn]);
  const cacheRevision = useCallback((revision: ArtifactRevision) => {
    const key = `${revision.artifactId}:${revision.revisionId}`;
    if (!conversationId) return;
    if (revisionStore.values[key]) revisionStore.touch(key);
    else rememberRevisions(conversationId, { [key]: revision });
  }, [conversationId, rememberRevisions, revisionStore]);
  const chatHidden = compactWork ? !chatDrawer : focusPreview;
  const chatVisible = page === "chat" && !chatHidden;
  chatHiddenRef.current = chatHidden;
  // 回合可在流式节流前落库。正文到达计时独立于可见性，抽屉重开后等实际渲染机会。
  useEffect(() => {
    if (!chatVisible) return;
    const pending = view.messages.filter(hasPersistedReply)
      .filter(item => timingTracker.hasPendingPaint(item.requestId) && hasReadableMarkdownText(item.text));
    if (!pending.length) return;
    const frame = requestAnimationFrame(() => {
      if (chatScroll.current?.closest("[inert], [hidden]") !== null) return;
      for (const item of pending) timingTracker.markFirstPainted(item.requestId);
    });
    return () => cancelAnimationFrame(frame);
  }, [view.messages, chatVisible, timingTracker]);
  const cancelPendingChatFocus = () => {
    if (chatFocusFrame.current !== null) {
      cancelAnimationFrame(chatFocusFrame.current);
      chatFocusFrame.current = null;
    }
  };
  const scheduleComposerFocus = () => {
    cancelPendingChatFocus();
    chatFocusFrame.current = requestAnimationFrame(() => {
      chatFocusFrame.current = null;
      if (!chatHiddenRef.current) composerInput.current?.focus({ preventScroll: true });
    });
  };
  const showChat = () => {
    setChatUnread(false);
    if (compactWork) { chatDrawerRef.current = true; setChatDrawer(true); scheduleComposerFocus(); }
    else { chatPanel.current?.expand(); setFocusPreview(false); }
  };
  const emptyStage = <FrameEmptyPreview
    files={readyUploads.length + pendingFiles.length + orphanIntents.length}
    disabled={!!transition || sendingNow || !!view.windowAnchor}
    pending={pendingFiles}
    hasPendingRecovery={hasPendingRecovery}
    storageUnreadable={choices === null}
    autoSendArmed={autoSendArmed}
    canSend={canSendChat}
    chatHidden={chatHidden}
    onAttach={files => {
      showChat();
      if (files) attachFiles(files);
      else filePicker.current?.click();
    }} />;
  const closeChat = () => { cancelPendingChatFocus(); setChatDrawer(false); chatToggle.current?.focus(); };
  const closeSidebar = () => {
    setSidebarHidden(true);
    const trigger = sidebarTriggerRef.current;
    if (trigger && trigger.isConnected && !trigger.closest("[inert]")) {
      trigger.focus();
      return;
    }
    const topbarToggle = sidebarToggle.current;
    if (topbarToggle && !topbarToggle.closest("[inert]")) {
      topbarToggle.focus();
      return;
    }
    chatToggle.current?.focus();
  };
  const toggleSidebar = (trigger: HTMLButtonElement | null) => {
    if (sidebarHidden) {
      sidebarTriggerRef.current = trigger;
      setSidebarHidden(false);
    } else {
      closeSidebar();
    }
  };
  const keyboardState = useRef({ page, libraryPickerOpen, workMode, selectedWorkId, compactWork, chatDrawer, sidebarHidden, chatHidden, showChat, closeChat, closeSidebar });
  keyboardState.current = { page, libraryPickerOpen, workMode, selectedWorkId, compactWork, chatDrawer, sidebarHidden, chatHidden, showChat, closeChat, closeSidebar };
  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      const state = keyboardState.current;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k") {
        if (state.page !== "chat" || state.libraryPickerOpen) return;
        event.preventDefault();
        if (state.workMode && !state.selectedWorkId) {
          const workSearch = chatWorkspace.current?.querySelector<HTMLInputElement>('input[aria-label="搜索作品和交付内容"]');
          if (workSearch && !workSearch.closest("[hidden]")) {
            workSearch.focus();
            workSearch.select();
            return;
          }
        }
        if (state.chatHidden) {
          state.showChat();
          scheduleComposerFocus();
          return;
        }
        composerInput.current?.focus();
        return;
      }
      if (event.key === "Escape" && state.page === "chat" && !state.libraryPickerOpen) {
        if (event.target instanceof Node && rootRef.current?.contains(event.target)) return;
        if (!state.sidebarHidden) {
          event.preventDefault();
          state.closeSidebar();
        } else if (state.compactWork && state.chatDrawer) {
          event.preventDefault();
          state.closeChat();
        }
      }
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, []);
  const submission = sendingNow && sending.current.has(conversationId ?? "new")
    ? conversationId ? "正在提交请求" : "正在创建会话"
    : reviewBusyKeys.some(key => (selectedWorkId && key.startsWith(`${selectedWorkId}:`)) || (openArtifactHead && key === `standalone:${openArtifactHead.id}`))
      ? "正在提交审阅操作" : null;
  const progressCard = (compact = false) => <TaskProgress submission={submission} activeRequestId={view.activeRequestId} messages={view.requestMessages} progress={requestProgress} runs={activeRuns} editStatus={editSession.statusLabel} editEntries={editSession.taskEntries}
    contextStatus={contextNote} works={view.works} artifacts={view.artifacts} revisions={revisionCache} disconnected={streamDisconnected} compact={compact} onStop={stopActive} onOpenRun={runId => void openRun(runId)} onOpenWork={selectWork} onOpenArtifact={openArtifact}
    onOpenEdit={target => {
      const targetJob = target?.jobId
        ? editSession.jobs.find(item => item.id === target.jobId)
        : editSession.jobs.find(item => item.state === "ready") ?? editSession.jobs[0];
      if (!targetJob) return;
      if (target?.state === "submitted" && targetJob.runId) {
        void playFinishedVideo(targetJob);
        return;
      }
      openEditJob(targetJob.id, { workId: target?.workId ?? targetJob.workId });
    }}
    onOpenChat={() => { showChat(); if (view.windowAnchor) navigate(`/agent/${conversationId}`); }} />;
  // 空工作区不提供"聚焦审片"：没有可聚焦的内容时按钮只是噪音；已进入聚焦态则保留以便退回。
  const hasWorkspaceContent = view.works.length > 0 || view.artifacts.length > 0 || view.runs.length > 0 || view.proposals.length > 0 || Boolean(openBatchId) || Boolean(activeEditJob);
  const focusButton = hasWorkspaceContent || focusPreview ? <button type="button" className="agent-focus-toggle" aria-label={focusPreview ? "展开对话" : "展开作品区"}
    onClick={() => { if (focusPreview) chatPanel.current?.expand(); else chatPanel.current?.collapse(); setFocusPreview(!focusPreview); }}>
    {focusPreview ? <PanelLeftOpen /> : <Maximize2 />}{focusPreview ? "展开对话" : "聚焦审片"}</button> : null;
  const listedTitle = conversationId ? conversations.find(item => item.id === conversationId)?.title ?? "" : "";
  const title = view.conversation.title || listedTitle || (conversationId ? "…" : "新的对话");
  const discussArtifact = () => {
    if (!openArtifactHead || previewReadOnly || lockedArtifacts.has(openArtifactHead.id)) return;
    bindTarget(openArtifactHead, feedbackDraft.trim() ? feedbackDraft.trim() : null);
  };
  // DECISION-01：舞台「在对话中改这版 / 带意见到对话」把当前稿（及可编辑意见与片段）绑进聊天草稿。
  // 只预填目标与草稿、绝不代发：舞台意见与聊天文字都留给用户自己决定是否发送。
  const bindStageTarget = (target: StageChatTarget) => {
    applyComposerBind(stageTargetBind(target), { openChat: true, focusComposer: !compactWork });
  };
  // 舞台与作品总览自然操作（换/补一镜、换素材、按原目标剪合、局部修改、恢复旧版）：
  // 仅写入可编辑聊天草稿（带准确引用与时点），绝不自动发送、绝不触发任何扣费。
  const composeFromStage = (action: StageComposeAction) => {
    applyComposerBind(stageComposeBind(action), { openChat: true, focusComposer: !compactWork });
  };
  const visibleBindConflict = pendingBindConflict
    && isConflictSnapshotCurrent(pendingBindConflict.snapshot, draftId, currentDraft)
    && hasUserDraftContent(currentDraft, draftId, prefilledDraftRef.current)
    ? pendingBindConflict
    : null;
  useEffect(() => {
    setPendingBindConflict(null);
    if (prefilledDraftRef.current && prefilledDraftRef.current.draftId !== draftId) {
      prefilledDraftRef.current = null;
    }
  }, [draftId]);
  useEffect(() => {
    if (pendingBindConflict && !isConflictSnapshotCurrent(pendingBindConflict.snapshot, draftId, currentDraft)) {
      setPendingBindConflict(null);
    }
  }, [pendingBindConflict, draftId, currentDraft]);
  const confirmPendingBind = () => {
    if (!pendingBindConflict) return;
    const liveDraft = draftsRef.current[draftId] ?? currentDraft;
    if (!isConflictSnapshotCurrent(pendingBindConflict.snapshot, draftId, liveDraft)) {
      setPendingBindConflict(null);
      return;
    }
    const { bind } = pendingBindConflict;
    setPendingBindConflict(null);
    applyComposerBind(bind, { forceReplace: true, openChat: true, focusComposer: !compactWork });
  };
  const dismissPendingBind = () => setPendingBindConflict(null);
  const targetWorkTitle = currentDraft.targetWorkId ? view.works.find(work => work.id === currentDraft.targetWorkId)?.title ?? null : null;
  const targetSegmentLabel = formatSegmentSuffix(currentDraft.targetSegment);
  // 暂态事件只在本回合仍在进行时展示；回合结束即让位于正式事实。
  const turnLive = (requestId: string | null) => requestId !== null && (view.activeRequestId === requestId || streamingRequestId === requestId);
  const visibleDrafts = Object.values(draftPanels).filter(draft => draft.state === "streaming" && turnLive(draft.requestId));
  const visibleContextNote = contextNote && turnLive(contextNote.requestId) ? contextNote : null;
  const contextNoteText = visibleContextNote ? ({
    compacting: "正在整理上下文…",
    compacted: "上下文已整理。",
    failed: "上下文整理未完成，已提交的内容保留。",
    cancelled: "上下文压缩已取消。",
  } as const)[visibleContextNote.phase] : null;

  const prepareSimulatedProposal = (artifact: ArtifactHead, revisionId: string) => {
    if (currentDraft.text.trim()) { setActionError("输入框还有草稿，请先处理这条消息，再准备制作提案。"); return; }
    setPendingBindConflict(null);
    prefilledDraftRef.current = null;
    updateDraft({ ...EMPTY_DRAFT_TARGET, text: "按这份准备制作提案，先不要开始", targetArtifactId: artifact.id, targetRevisionId: revisionId });
    composerInput.current?.focus();
  };

  const slashMatch = !currentDraft.proposalId && !skillMutation && bootstrap?.skills.length
    ? /^\/([^\s]*)$/.exec(currentDraft.text)
    : null;
  const slashQuery = slashMatch ? slashMatch[1]!.toLowerCase() : null;
  const matchedSlashSkills = slashQuery !== null && slashDismissedText !== currentDraft.text
    ? bootstrap!.skills
        .filter(skill => !slashQuery || skill.name.toLowerCase().includes(slashQuery) || skill.id.toLowerCase().includes(slashQuery))
        .slice(0, 6)
    : [];
  const activeSlashIndex = matchedSlashSkills.length ? Math.min(slashIndex, matchedSlashSkills.length - 1) : 0;
  const selectSlashSkill = (selectedSkillId: string, viaEnterKey = false) => {
    suppressNextNewline.current = viaEnterKey;
    setSkillId(selectedSkillId);
    setSkillNotice("");
    setSlashIndex(0);
    setSlashDismissedText(null);
    updateDraftText("");
    composerInput.current?.focus();
  };

  return <div ref={rootRef} className={`agent-root${sidebarHidden || focusPreview ? " sidebar-hidden" : ""}${focusPreview ? " review-focused" : ""}`}
    data-compact-workspace={compactWork || undefined} data-narrow-chat={narrow && !compactWork || undefined} data-chat-drawer={compactWork && chatDrawer || undefined}
    onPointerDownCapture={event => {
      if (compactWork && chatDrawer && event.target instanceof Element && !event.target.closest(".agent-chat,.agent-side,.agent-rail")) setChatDrawer(false);
      if (!sidebarHidden && event.target instanceof Element && !event.target.closest(".agent-side,.agent-rail,[aria-label='切换侧栏']")) setSidebarHidden(true);
    }}
    onKeyDown={event => {
      if (event.defaultPrevented || event.nativeEvent.isComposing) return;
      if (event.key === "Escape" && !sidebarHidden) {
        event.preventDefault();
        closeSidebar();
        return;
      }
      if (event.key === "Escape" && compactWork && chatDrawer && sidebarHidden) {
        event.preventDefault();
        closeChat();
      }
    }}>
    <nav className="agent-rail" aria-label="主导航">
      <button type="button" className="agent-rail-brand" aria-label="Frame 新对话" title="Frame · 新对话" onClick={() => void createConversation()}><span className="agent-rail-brand-glyph" aria-hidden="true">F</span></button>
      <button type="button" aria-label="新建对话" title="新建对话" onClick={() => void createConversation()}><Plus /><span className="agent-rail-label">新建</span></button>
      <button type="button" ref={chatToggle} aria-label={page === "chat" && compactWork ? (chatDrawer ? "收起对话" : chatUnread ? "展开对话（有新回复）" : "展开对话") : page === "chat" ? (sidebarHidden || focusPreview ? "展开会话列表" : "收起会话列表") : "返回当前对话"} title={page === "chat" ? "会话列表" : "返回当前对话"}
        aria-current={page === "chat" ? "page" : undefined} aria-expanded={compactWork ? chatDrawer : !sidebarHidden && !focusPreview}
        onClick={() => { if (page === "chat" && compactWork) { if (chatDrawer) closeChat(); else showChat(); } else if (page !== "chat" || focusPreview) { setPage("chat"); chatPanel.current?.expand(); setFocusPreview(false); } else toggleSidebar(chatToggle.current); }}>{page === "chat" ? <span className="agent-rail-pill" aria-hidden="true" /> : null}<MessageSquare />{chatUnread && chatHidden ? <span className="agent-rail-dot" aria-hidden="true" /> : null}<span className="agent-rail-label">对话</span></button>
      <button type="button" aria-label="打开作品库" title="作品库" aria-current={page === "library" ? "page" : undefined} onPointerEnter={preloadWorkLibrary} onFocus={preloadWorkLibrary} onTouchStart={preloadWorkLibrary} onClick={() => setPage("library")}>{page === "library" ? <span className="agent-rail-pill" aria-hidden="true" /> : null}<Film /><span className="agent-rail-label">作品库</span></button>
      <div className="agent-rail-bottom">{canManage ? <><button type="button" aria-label="打开模型配置" title="模型配置" aria-current={page === "models" ? "page" : undefined} onPointerEnter={preloadFrameSettings} onFocus={preloadFrameSettings} onTouchStart={preloadFrameSettings} onClick={() => setPage("models")}>{page === "models" ? <span className="agent-rail-pill" aria-hidden="true" /> : null}<Cpu /><span className="agent-rail-label">模型</span></button>
        <button type="button" aria-label="打开免费服务" title="免费服务" aria-current={page === "services" ? "page" : undefined} onPointerEnter={preloadFrameSettings} onFocus={preloadFrameSettings} onTouchStart={preloadFrameSettings} onClick={() => setPage("services")}>{page === "services" ? <span className="agent-rail-pill" aria-hidden="true" /> : null}<PlugZap /><span className="agent-rail-label">免费服务</span></button>
        <button type="button" aria-label="打开 Skill 管理" title="Skill 管理" aria-current={page === "skills" ? "page" : undefined} onPointerEnter={preloadFrameSettings} onFocus={preloadFrameSettings} onTouchStart={preloadFrameSettings} onClick={() => setPage("skills")}>{page === "skills" ? <span className="agent-rail-pill" aria-hidden="true" /> : null}<Sparkles /><span className="agent-rail-label">技能</span></button></> : null}
        <button type="button" className="agent-theme-toggle" aria-label={theme === "dark" ? "切换到亮色模式" : "切换到深色模式"} title={theme === "dark" ? "切换到亮色模式" : "切换到深色模式"} onClick={toggleTheme}>{theme === "dark" ? <Sun /> : <Moon />}<span className="agent-rail-label">{theme === "dark" ? "亮色" : "暗房"}</span></button>
        <button type="button" aria-label="打开个人设置" title="个人设置" aria-current={page === "profile" ? "page" : undefined} onPointerEnter={preloadFrameSettings} onFocus={preloadFrameSettings} onTouchStart={preloadFrameSettings} onClick={() => setPage("profile")}>{page === "profile" ? <span className="agent-rail-pill" aria-hidden="true" /> : null}<UserRound /><span className="agent-rail-label">我的</span></button></div>
    </nav>
    <aside className="agent-side">
      <div className="agent-brand"><span className="agent-brand-mark">F</span><div><span className="agent-brand-name">帧间 <em>Frame</em></span><span className="agent-brand-caption">AI VIDEO STUDIO</span></div></div>
      <button className="agent-new-chat" type="button" aria-label="＋ 新的会话" onClick={() => void createConversation()}><Plus />新对话</button>
      <label className="agent-side-search"><Search aria-hidden="true" /><input type="search" aria-label="搜索对话" placeholder="搜索标题…" title="搜索标题" value={conversationQuery} onChange={event => setConversationQuery(event.target.value)} />{conversationQuery ? <button type="button" aria-label="清除对话搜索" onClick={() => setConversationQuery("")}><X /></button> : null}</label>
      <span className="agent-nav-label">对话{conversations.length ? ` · ${conversations.length}` : ""}</span>
      <nav className="agent-conversation-list" aria-label="会话列表">{conversations
        .filter(conversation => !conversationQuery.trim() || conversation.title.toLowerCase().includes(conversationQuery.trim().toLowerCase()))
        .map(conversation => {
        const notice = notices.byConversation.get(conversation.id);
        const confirming = confirmArchiveId === conversation.id;
        return <div key={conversation.id} className={`agent-conversation${conversation.id === conversationId && page === "chat" ? " active" : ""}${confirming ? " confirming" : ""}`}>
          {renaming?.id === conversation.id && renaming.location === "side" ? <input autoFocus className="agent-rename-input" value={renaming.title}
            onChange={event => setRenaming({ id: conversation.id, title: event.target.value, location: "side" })}
            onBlur={() => void commitRename(conversation.id, renaming.title.trim() || conversation.title, conversation.revision)}
            onKeyDown={event => { if (event.nativeEvent.isComposing || event.keyCode === 229) return; if (event.key === "Enter") { event.preventDefault(); void commitRename(conversation.id, renaming.title.trim() || conversation.title, conversation.revision); } if (event.key === "Escape") { event.stopPropagation(); setRenaming(null); } }} aria-label="会话名称" />
            : confirming ? <div className="agent-conversation-confirm" role="group" aria-label={`确认删除「${conversation.title}」`}>
              <span>删除此对话？</span>
              <button type="button" className="agent-conversation-confirm-yes" disabled={archivingId === conversation.id} onClick={() => void archiveConversation(conversation.id)}>{archivingId === conversation.id ? "删除中…" : "确认"}</button>
              <button type="button" className="agent-conversation-confirm-no" disabled={archivingId === conversation.id} onClick={() => setConfirmArchiveId(null)}>取消</button>
            </div>
            : <><button type="button" className="agent-conversation-open" aria-label={conversation.title} onClick={() => { setConfirmArchiveId(null); openConversation(conversation.id); }}><MessageSquare /><span className="agent-conversation-meta"><span className="agent-conversation-title">{conversation.title}</span>{conversation.updatedAt ? <span className="agent-conversation-time" aria-hidden="true">{formatConversationTime(conversation.updatedAt)}</span> : null}</span>{notice?.length ? <span className="agent-notice-dot" aria-label="有新产出" title="有新产出" /> : null}</button>
              <div className="agent-conversation-actions">
                <button type="button" className="agent-conversation-rename" aria-label="改名" title="重命名" onClick={() => { setConfirmArchiveId(null); setRenaming({ id: conversation.id, title: conversation.title, location: "side" }); }}><Pencil /></button>
                <button type="button" className="agent-conversation-delete" aria-label="删除会话" title="删除会话" onClick={() => setConfirmArchiveId(conversation.id)}><Trash2 /></button>
              </div></>}
        </div>;
      })}{conversationQuery.trim() && !conversations.some(c => c.title.toLowerCase().includes(conversationQuery.trim().toLowerCase())) ? <p className="agent-side-empty">没有匹配的对话</p> : null}{conversationCursor && !conversationQuery.trim() ? <button type="button" className="agent-side-more" onClick={() => void loadMoreConversations()}>更多会话</button> : null}</nav>
    </aside>
    <main className="agent-frame">

      <FrameSettingsHost
        page={page}
        canManage={canManage}
        storageOwner={storageOwner}
        budget={budget?.value ?? null}
        budgetIssue={budget?.issue ?? ""}
        onBudgetRetry={() => setBudgetAttempt(n => n + 1)}
        onStorageCleaned={invalidateArchivedMedia}
        bootstrap={bootstrap}
        bootstrapError={bootError}
        onBootstrapRetry={() => {
          setBootError("");
          void refreshBootstrap().catch(error => {
            if (mounted.current) setBootError(error instanceof Error ? error.message : "无法连接工作台服务。");
          });
        }}
        conversations={conversations}
        onConversation={openConversation}
        onPage={setPage}
        onLogout={handleLogout}
        onCatalogRefresh={refreshBootstrap}
        onSkillMutationChange={setSkillMutation}
        onLibraryBringIn={bringLibraryPicks}
        libraryBringTarget={conversationId ? "current" : "new"}
      />
      <div ref={chatWorkspace} className="agent-chat-workspace" hidden={page !== "chat"}>
      {connectionState ? <div role="status" className="agent-connection-state">{connectionState}<button type="button" onClick={() => conversationId && void refreshSnapshot(conversationId, true)}>重新连接</button></div> : null}
      {bootError ? <div className="agent-action-error" role="alert"><span>{bootError}</span><button type="button" onClick={() => {
        setBootError("");
        void refreshBootstrap().catch(error => {
          if (mounted.current) setBootError(error instanceof Error ? error.message : "无法连接工作台服务。");
        });
      }}>重试</button><button type="button" onClick={() => setBootError("")}>关闭</button></div> : null}
      {actionError ? <div className="agent-action-error" role="alert"><span>{actionError}</span><button type="button" onClick={() => setActionError("")}>知道了</button></div> : null}
      {focusPreview && !workMode ? progressCard(true) : null}
      <Group className="agent-main" orientation="horizontal" id="vf-agent-panels" onLayoutChanged={layout => { if (!compactWork && !narrow && layout["agent-chat"]) savePanelLayout(layout); }} defaultLayout={panelLayout ?? undefined}>
        <Panel id="agent-chat" defaultSize="29%" minSize="25%" maxSize="42%" collapsible panelRef={chatPanel} onResize={size => { if (!compactWork && !narrow) setFocusPreview(size.asPercentage === 0); }}>
          <section className="agent-chat" inert={chatHidden}>
<header className="agent-topbar agent-conversation-heading">
        <button type="button" ref={sidebarToggle} className="agent-icon-button" aria-label="切换侧栏" aria-expanded={!sidebarHidden} onClick={() => toggleSidebar(sidebarToggle.current)}><PanelLeft /></button>
        <div className="agent-topbar-title">{renaming?.id === conversationId && renaming.location === "topbar" && conversationId ? <input autoFocus className="agent-rename-input" aria-label="会话名称" value={renaming.title} onChange={event => setRenaming({ id: conversationId, title: event.target.value, location: "topbar" })} onBlur={() => void commitRename(conversationId, renaming.title.trim() || title, view.conversation.revision)} onKeyDown={event => { if (event.nativeEvent.isComposing || event.keyCode === 229) return; if (event.key === "Enter") { event.preventDefault(); void commitRename(conversationId, renaming.title.trim() || title, view.conversation.revision); } if (event.key === "Escape") { event.stopPropagation(); setRenaming(null); } }} /> : <h1 onDoubleClick={() => !conversationLoading && conversationId && setRenaming({ id: conversationId, title, location: "topbar" })}>{page === "chat" ? title : framePageTitle[page]}</h1>}</div>
        <button type="button" className="agent-title-rename" aria-label="重命名当前对话" hidden={page !== "chat" || !conversationId} disabled={conversationLoading} onClick={() => conversationId && setRenaming({ id: conversationId, title, location: "topbar" })}><Pencil /></button>
        {compactWork && chatDrawer ? <button type="button" className="agent-icon-button" aria-label="关闭对话" onClick={closeChat}><X /></button> : null}
        <span className="agent-runtime-label agent-sr-only">{canSend ? `${defaultTextModel.name}${isSimulated ? " · 模拟媒体" : ""}` : canChatWithoutDefault ? "未设置默认文本模型" : "文本模型待配置"}</span>
      </header>
            <div className="agent-messages" ref={chatScroll} onScroll={onChatScroll}>
              {view.windowAnchor ? <div className="agent-window-banner" role="status">
                <span>正在查看这条定稿的产出位置，之后的消息未展开</span>
                <button type="button" onClick={() => navigate(`/agent/${encodeURIComponent(conversationId!)}`)}>回到最新消息</button>
              </div> : null}
              {view.olderCursor ? <button className="agent-load-older" type="button" onClick={() => void loadOlder()}>加载更早的消息</button> : null}
              {!sortedMessages.length ? (conversationLoading ? <ConversationSkeleton /> : <FrameWelcome simulated={isSimulated} onChoose={text => { updateDraftText(text); composerInput.current?.focus(); }} />) : null}
              {historyRows}
              {conversationId && hasEditWorks && !view.windowAnchor && <Suspense fallback={null}><EditSummaryList
                session={editSession}
                works={view.works}
                artifacts={view.artifacts}
                revisions={revisionCache}
                runs={view.runs}
                referenceErrors={referenceErrors}
                finishedFeedback={finishedVideoFeedback}
                onOpenJob={openEditJob}
                onPlayFinished={job => void playFinishedVideo(job)}
                onSelectCandidate={selectFinishedCandidate}
                onOpenRun={runId => void openRun(runId)}
                onContinueModify={job => void continueEditModify(job)}
              /></Suspense>}
              {visibleContextNote ? <div className="agent-context-note" role="status" data-phase={visibleContextNote.phase} data-testid="context-status">{contextNoteText}</div> : null}
              {visibleDrafts.map(visibleDraft => <div key={visibleDraft.draftId} className="agent-message assistant draft" data-testid="artifact-draft" aria-live="polite">
                <span className="agent-assistant-avatar">F</span>
                <div className="agent-message-content">
                  <span className="agent-author">Frame · 正在写</span>
                  {visibleDraft.items.length === 0 ? <span className="agent-draft-empty">正在准备交付内容…</span> : visibleDraft.items.map(item => <div className="agent-draft-item" key={item.itemIndex} data-kind={item.kind ?? "unknown"}>
                    <strong>{item.title ?? `第 ${item.itemIndex + 1} 份`}</strong>
                    {item.kind ? <span className="agent-draft-kind">{{ prompt: "Prompt", script: "脚本", analysis: "分析" }[item.kind]}</span> : null}
                    <div className="agent-draft-text"><MarkdownText text={item.text || "正在写…"} /></div>
                  </div>)}
                </div>
              </div>)}
              {streamingRequestId ? <StreamingMessage bind={bindStreamingSink} onGrow={keepChatPinned} visible={chatVisible} timingTracker={timingTracker} /> : null}
            </div>
            {/* 锚点紧贴消息滚动区底边：无论下方进展条、附件条或输入框多高，按钮只向上悬浮，不侵入输入区。 */}
            {unseenMessages && !view.windowAnchor ? <div className="agent-new-messages-anchor"><button className="agent-new-messages" type="button" onClick={() => { pinnedBottom.current = true; setUnseenMessages(false); if (chatScroll.current) chatScroll.current.scrollTop = chatScroll.current.scrollHeight; }}>回到最新消息 ↓</button></div> : null}
            {!chatHidden ? progressCard() : null}
            <footer className="agent-composer" data-file-drop={fileHover || undefined}
              onDragOver={event => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); event.dataTransfer.dropEffect = "copy"; setFileHover(true); } }}
              onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFileHover(false); }}
              onDrop={event => { setFileHover(false); if (event.dataTransfer.files.length) { event.preventDefault(); attachFiles(Array.from(event.dataTransfer.files)); } }}
              onPaste={event => {
                const pending = creatingConversation.current;
                if (pending && !event.clipboardData.files.length) {
                  event.preventDefault();
                  rememberTransfer({ ...pending, text: pending.text + event.clipboardData.getData("text/plain") });
                }
                if (event.clipboardData.files.length) { event.preventDefault(); attachFiles(Array.from(event.clipboardData.files)); } }}>
              {transition && <p role="status" className="agent-config-note">正在新建对话，输入暂存，绑定后才能上传或发送。{transition.files.length > 0 && `已暂存 ${transition.files.length} 个文件。`}</p>}
              {recovery && <p className="agent-config-note">新对话尚未完成。刷新后请重选本地文件。{recovery.text && <span>暂存内容「{recovery.text}」</span>}
                <button type="button" onClick={() => void createConversation(recovery)}>恢复新对话草稿</button>
                <button type="button" onClick={() => { setRecovery(null); forgetTransfer(); }}>放弃暂存</button></p>}
              {skillNotice ? <p className="agent-config-note" role="status">{skillNotice}</p> : null}
              {skillMutation && canManage ? <p className="agent-config-note" role="status">Skill 目录正在更新，聊天草稿已保留。<button type="button" className="agent-text-link" onClick={() => setPage("skills")}>查看进度</button></p> : null}
              {!transition && <>
              {currentDraft.proposalId ? <div className="agent-target-chip" data-has-actions={Boolean(replyProposal && replyProposalBlock.needsReview) || undefined}><span>回复《{replyProposal?.spec.title ?? "已选提案"}》 · {replyProposalBlock.notice ?? "制作请发送「确认制作」，也可继续讨论"}</span><button type="button" onClick={() => { setPendingBindConflict(null); updateDraft({ proposalId: null, proposalDigest: null }); }} aria-label="清除提案引用"><X /></button>{replyProposal && replyProposalBlock.needsReview ? <div className="agent-target-chip-actions"><button type="button" className="agent-text-link" onClick={() => locateProposal(replyProposal.id)}>核对当前提案</button>{replyProposalBlock.digestChanged ? <button type="button" className="agent-text-link" onClick={() => adoptCurrentReplyProposal(replyProposal)}>改为回复当前版</button> : null}</div> : null}</div> : null}
              {currentDraft.targetArtifactId || currentDraft.targetLabel ? <div className="agent-target-chip"><span>针对：{currentDraft.targetLabel ?? `${targetWorkTitle ? `${targetWorkTitle} · ` : ""}${view.artifacts.find(item => item.id === currentDraft.targetArtifactId)?.title ?? "已选作品"}${targetSegmentLabel}`}</span><button type="button" onClick={unbindTarget} aria-label="清除修改目标"><X /></button></div> : null}
              {visibleBindConflict ? <div className="agent-paused-anchor-chip" role="status" data-testid="draft-target-conflict">
                <span>{visibleBindConflict.message}</span>
                <button type="button" onClick={confirmPendingBind}>切换并替换草稿</button>
                <button type="button" onClick={dismissPendingBind}>保留当前草稿</button>
              </div> : null}
              {(() => {
                const anchorContext = { artifacts: view.artifacts, works: view.works, runs: view.runs };
                const chip = resolvePausedAnchorChipState(currentDraft, playbackAnchor, anchorContext);
                if (!chip?.visible) return null;
                return <div className="agent-paused-anchor-chip" data-testid="paused-anchor-chip">
                  <span>暂停位置：{chip.resolved.summary}{chip.autoAttachOnSend ? " · 发送自动附带" : ""}</span>
                  <button type="button" onClick={() => {
                    setPendingBindConflict(null);
                    const before = draftsRef.current[draftId] ?? currentDraft;
                    const wasEmptyOrPrefill = !hasUserDraftContent(before, draftId, prefilledDraftRef.current);
                    const patch = applyPausedAnchorQuoteToDraft(before, playbackAnchor, anchorContext);
                    if (!patch) return;
                    prefilledDraftRef.current = wasEmptyOrPrefill && typeof patch.text === "string"
                      ? { draftId, text: patch.text }
                      : null;
                    updateDraft(patch);
                  }}>引用</button>
                  <button type="button" onClick={() => setPlaybackAnchor(null)} aria-label="清除暂停定位"><X /></button>
                </div>;
              })()}
              {currentDraft.librarySelections?.length ? <div className="agent-library-chips">
                {currentDraft.librarySelections.map((pick, index) => <span className="agent-library-chip" key={index}>作品库 · {pick.label}<button type="button" onClick={() => removeLibrarySelection(index)} aria-label={`移除 ${pick.label}`}><X /></button></span>)}
              </div> : null}
              {readyUploads.length || pendingFiles.length || orphanIntents.length ? <Suspense fallback={null}>
                <UploadChips attachments={readyUploads} pending={pendingFiles} recovering={orphanIntents}
                  recoveryStatuses={recoveryStatuses}
                  verifyingRecovery={verifyingRecovery?.draftId === draftId ? verifyingRecovery : null}
                  reselection={reselectedFile?.draftId === draftId ? reselectedFile : null}
                  onConfirmReselection={confirmReselectedFile}
                  onRemove={attachment => {
                    if (changeDraftUploads(() => retireUploadRecords(draftUploads(draftId, storageOwner).filter(record => record.attachment?.source.revisionId === attachment.source.revisionId)))) disarmAutoSend(draftId);
                  }}
                  onCancel={id => {
                    const job = pendingFiles.find(entry => entry.id === id)!;
                    if (job.confirmedAt === null || removePendingIntent(draftId, id)) { disarmAutoSend(draftId); uploads.remove(id); }
                  }}
                  onClearFailed={() => {
                    disarmAutoSend(draftId);
                    for (const job of pendingFiles.filter(job => job.phase === "failed")) {
                      if (removePendingIntent(draftId, job.id)) uploads.remove(job.id);
                    }
                  }}
                  onConfirm={() => void confirmUploads()}
                  onResumeRecovering={resumeRecovering}
                  onRemoveRecovering={removeRecoveringIntent} />
              </Suspense> : null}
              {legacyUploadsNeedSelection ? <p className="agent-config-note" role="status">旧版页面更新了附件，本页不会自动带入。需要使用时请在本页重新选择。</p> : null}
              {autoSendArmed && onlyUploadingPending ? <div className="agent-config-note agent-autosend-note" role="status">
                <span>已预约：素材上传完成后自动发送本条消息。</span>
                <button type="button" className="agent-text-link" onClick={() => disarmAutoSend(draftId)}>取消自动发送</button>
              </div> : null}
              {matchedSlashSkills.length ? <div className="agent-slash-menu" role="listbox" aria-label="快捷选择 Skill">
                <div className="agent-slash-header"><span>指定本轮 Skill</span><small>↑↓ 选择 · Enter 确认 · Esc 关闭</small></div>
                {matchedSlashSkills.map((skill, index) => <button key={skill.id} type="button" role="option" aria-selected={index === activeSlashIndex} className={`agent-slash-option${skillId === skill.id ? " active" : ""}${index === activeSlashIndex ? " highlighted" : ""}`} onMouseEnter={() => setSlashIndex(index)} onMouseDown={event => event.preventDefault()} onClick={() => selectSlashSkill(skill.id)}>
                  <Sparkles aria-hidden="true" /><strong>{skill.name}</strong><small>{skill.id}</small>
                </button>)}
              </div> : null}
              </>}
              <div className="agent-composer-card">
                <textarea ref={composerInput} readOnly={!!transition} value={transition?.text ?? currentDraft.text}
                  onCompositionEnd={event => {
                    const pending = creatingConversation.current;
                    if (pending && event.data) rememberTransfer({ ...pending, text: pending.text + event.data });
                  }} onBeforeInput={event => {
                  const native = event.nativeEvent as InputEvent;
                  if (suppressNextNewline.current && (native.inputType === "insertLineBreak" || native.data === "\n" || native.data === "\r")) {
                    event.preventDefault();
                    suppressNextNewline.current = false;
                  }
                }} onChange={event => {
                  if (suppressNextNewline.current && event.target.value === "\n") {
                    suppressNextNewline.current = false;
                    return;
                  }
                  suppressNextNewline.current = false;
                  setSlashIndex(0);
                  setSlashDismissedText(null);
                  const pending = creatingConversation.current;
                  if (pending) rememberTransfer({ ...pending, text: event.target.value });
                  else updateDraftText(event.target.value);
                }} onKeyDown={event => {
                  suppressNextNewline.current = false;
                  if (event.nativeEvent.isComposing) return;
                  const pending = creatingConversation.current;
                  if (pending) {
                    if (event.key === "Enter") event.preventDefault();
                    if (!event.ctrlKey && !event.metaKey && !event.altKey && (event.key.length === 1 || event.key === "Backspace")) {
                      event.preventDefault();
                      rememberTransfer({ ...pending, text: event.key === "Backspace" ? pending.text.slice(0, -1) : pending.text + event.key });
                    }
                    return;
                  }
                  if (matchedSlashSkills.length > 0) {
                    if (event.key === "ArrowDown") { event.preventDefault(); setSlashIndex((activeSlashIndex + 1) % matchedSlashSkills.length); return; }
                    if (event.key === "ArrowUp") { event.preventDefault(); setSlashIndex((activeSlashIndex - 1 + matchedSlashSkills.length) % matchedSlashSkills.length); return; }
                    if ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") { event.preventDefault(); selectSlashSkill(matchedSlashSkills[activeSlashIndex]!.id, event.key === "Enter"); return; }
                    if (event.key === "Escape") { event.preventDefault(); setSlashDismissedText(currentDraft.text); return; }
                  }
                  if (canSendChat && event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void sendMessage(); }
                }} placeholder="输入创作想法，或键入 / 快速指定 Skill…" aria-label="消息输入" aria-describedby="agent-composer-hint" />
                <div className="agent-composer-tools"><label className="agent-skill-selector"><Sparkles /><select aria-label="指定 Skill" disabled={!!transition || !!currentDraft.proposalId || Boolean(skillMutation)} value={skillId ?? ""} onChange={event => { setSkillId(event.target.value || null); setSkillNotice(""); }}><option value="">Skill · 自动选择</option>{bootstrap?.skills.map(skill => <option key={skill.id} value={skill.id}>{skill.name}</option>)}</select></label>
                  <div className="agent-composer-pickers"><button type="button" className="agent-library-picker-trigger" aria-label="从作品库选择" title="从作品库选择素材或制作文件" disabled={!!transition || Boolean(skillMutation)} ref={libraryPickerTrigger} onPointerEnter={preloadWorkLibrary} onFocus={preloadWorkLibrary} onTouchStart={preloadWorkLibrary} onClick={() => { setSkillNotice(""); setLibraryPickerOpen(true); }}><Film aria-hidden="true" />作品库</button>
                  <input key={`choose-${composerToken}-${routeToken}`} type="file" ref={filePicker} hidden multiple accept=".jpg,.jpeg,.png,.webp,.mp4,.mov,.webm,.mp3,.wav" aria-label="选择本地素材"
                    onChange={event => { if (event.target.files) attachFiles(Array.from(event.target.files)); event.target.value = ""; }} />
                  <input key={`recover-${composerToken}-${routeToken}`} type="file" ref={recoveryFilePicker} hidden accept=".jpg,.jpeg,.png,.webp,.mp4,.mov,.webm,.mp3,.wav" aria-label="选择原文件继续上传"
                    onChange={event => { const file = event.target.files?.[0]; if (file) void resumeWithFile(file); event.target.value = ""; }} />
                  <button type="button" className="agent-library-picker-trigger" aria-label="上传素材" title="上传素材，也可拖入文件或粘贴截图"
                    disabled={!!transition || sendingNow} onClick={() => filePicker.current?.click()}><Paperclip aria-hidden="true" />上传素材</button></div>
                  {(() => {
                    const canAutoSendWhileUploading = onlyUploadingPending && Boolean(currentDraft.text.trim() || readyUploads.length);
                    const sendLabel = canAutoSendWhileUploading
                      ? (autoSendArmed ? "已预约上传后自动发送" : "上传完成后自动发送")
                      : view.activeRequestId ? "排队发送" : "发送";
                    const sendTitle = canAutoSendWhileUploading
                      ? (autoSendArmed ? "素材上传完成后将自动发送" : "先预约，素材上传完成后自动发送")
                      : view.activeRequestId ? "等待当前请求完成后处理" : "发送";
                    const sendDisabled = !!transition || !canSendChat || confirmationBlocked
                      || Boolean(skillMutation)
                      || choices === null
                      || hasPendingRecovery
                      || (!currentDraft.text.trim() && readyUploads.length === 0)
                      || (pendingFiles.length > 0 && !canAutoSendWhileUploading)
                      || (canAutoSendWhileUploading && autoSendArmed)
                      || sendingNow
                      || blocksCurrentDraft;
                    return <div className="agent-send-actions">{view.activeRequestId ? <button type="button" disabled={!!transition || !!currentDraft.proposalId || Boolean(skillMutation) || !currentDraft.text.trim() || sendingNow || Boolean(pendingForComposer)} onClick={() => void sendMessage("steer")} title={activeWork ? `补充正在处理的「${activeWork.title}」` : "补充当前正在处理的请求"}>{activeWork ? `补充「${activeWork.title}」` : "补充当前请求"}</button> : null}<button className="agent-send" data-queued={Boolean(view.activeRequestId || canAutoSendWhileUploading) || undefined} type="button" aria-label={sendLabel} title={sendTitle} onClick={() => void sendMessage()} disabled={sendDisabled}>{canAutoSendWhileUploading ? <span>{autoSendArmed ? "待上传" : "传完发"}</span> : view.activeRequestId ? <span>排队</span> : null}<ArrowUp /></button></div>;
                  })()}
                </div>
              </div>
              {canSendChat ? <div className="agent-composer-footer-meta">
                {mediaPoolModels.length > 0 ? (() => {
                  const defaultModelsSummary = `当前配置默认：${(["video", "music", "image", "speech"] as const)
                    .filter(k => mediaPoolModels.some(m => m.kind === k))
                    .map(k => {
                      const label = { video: "视频", music: "音乐", image: "图片", speech: "配音" }[k];
                      const def = mediaPoolModels.find(m => m.kind === k && m.isDefault);
                      return `${label} ${def ? `${def.connectionName ? `${def.connectionName}·` : ""}${def.name}` : "每次手动选"}`;
                    })
                    .join(" · ")}`;
                  return <div className="agent-composer-default-models" aria-label="当前配置默认模型">
                    <span className="agent-composer-models-summary" title={defaultModelsSummary}>{defaultModelsSummary}</span>
                    {canManage ? <button type="button" className="agent-text-link agent-composer-models-link" onPointerEnter={preloadFrameSettings} onFocus={preloadFrameSettings} onTouchStart={preloadFrameSettings} onClick={() => setPage("models")}>模型配置</button> : null}
                  </div>;
                })() : null}
                <span id="agent-composer-hint" className="agent-composer-hint">{choices === null ? "无法读取附件草稿 · 请恢复浏览器本地存储后重试" : hasPendingRecovery ? "有待核对的上传素材 · 选择原文件继续或移除后发送 · Shift + Enter 换行" : onlyUploadingPending ? (autoSendArmed ? "素材上传完成后自动发送 · Shift + Enter 换行" : "素材上传中 · Enter 传完后自动发送 · Shift + Enter 换行") : `Enter ${view.activeRequestId ? "排队发送" : "发送"} · Shift + Enter 换行`}</span>
              </div> : <div id="agent-composer-hint" className="agent-config-note" role="status">{canManage ? <>可以先写草稿，发送前请<button className="agent-text-link" type="button" onPointerEnter={preloadFrameSettings} onFocus={preloadFrameSettings} onTouchStart={preloadFrameSettings} onClick={() => setPage("models")}>配置文本模型</button>。</> : bootstrap ? "可以先写草稿，请联系管理员配置文本模型后发送。" : "可以先写草稿。"}</div>}
              {!transition && pendingForComposer && !sendingNow ? <button type="button" className="agent-retry-send" onClick={() => void sendMessage("new", true)}>重试上次发送（保留原请求）</button> : null}
            </footer>
          </section>
        </Panel>
        <Separator className="agent-resizer" aria-label="调整对话与预览的宽度" title="拖动或用左右方向键调整宽度" />
        <Panel id="agent-preview" minSize="55%">
          <section className="agent-preview">
            {needsWorkStage ? <Suspense fallback={null}><WorkStageSurface
              page={page}
              conversationId={conversationId}
              conversationLoading={conversationLoading}
              storageOwner={storageOwner}
              workMode={workMode}
              focusPreview={focusPreview}
              focusButton={focusButton}
              compactWork={compactWork}
              chatHidden={chatHidden}
              chatUnread={chatUnread}
              compactProgress={chatHidden ? progressCard(true) : null}
              emptyStage={emptyStage}
              works={view.works}
              artifacts={view.artifacts}
              runs={view.runs}
              proposals={cardProposals}
              materialBatches={view.materialBatches}
              artifactCursor={view.artifactCursor}
              proposalCursor={view.proposalCursor}
              runCursor={view.runCursor}
              workCursor={view.workCursor}
              activeRequestId={view.activeRequestId}
              activeWorkId={activeWorkId}
              requestProgress={requestProgress}
              activeWork={activeWork}
              selectedRun={selectedRun}
              inspectedRun={inspectedRun}
              openArtifactHead={openArtifactHead}
              openRevision={openRevision}
              originalLabels={originalLabels}
              selection={selection}
              standaloneScript={standaloneScript}
              viewingOldRevision={viewingOldRevision}
              previewReadOnly={previewReadOnly}
              unresolvedVideo={unresolvedVideo}
              lockedArtifacts={lockedArtifacts}
              openBatchId={openBatchId}
              selectedWorkId={selectedWorkId}
              lastSelectedWorkId={lastSelectedWork.current}
              reviewNavigation={reviewNavigation}
              reviewBuffers={reviewBuffers}
              revisionCache={revisionCache}
              referenceErrors={referenceErrors}
              unreadArtifactIds={notices.byConversation.get(conversationId ?? "")}
              proposalsOpen={proposalsOpen}
              proposalsActive={stageProposalsActive}
              proposalTarget={proposalTarget}
              proposalDrafts={proposalDraftsRef.current}
              onProposalsOpenChange={handleProposalsOpenChange}
              onOpenProposalTarget={openProposalTarget}
              budgetRemaining={budgetRemaining}
              mediaPoolModels={mediaPoolModels}
              accepting={accepting}
              rebindingIds={rebindingIds}
              canSend={canSend}
              isSimulated={isSimulated}
              materialAdoptDisabled={materialAdoptDisabled}
              reviewBusyKeys={reviewBusyKeys}
              reviewRequests={reviewRequests}
              workRequests={workRequests}
              feedback={feedback}
              feedbackOpen={feedbackOpen}
              onToggleFeedbackOpen={() => setFeedbackOpen(value => !value)}
              feedbackDraft={feedbackDraft}
              feedbackSaved={feedbackSaved}
              savingFeedback={savingFeedback}
              onUpdateFeedback={updateFeedback}
              onSaveFeedback={() => void saveFeedback()}
              onOpenRun={runId => void openRun(runId)}
              onCloseRun={() => { openIntent.current++; setInspectedRun(null); }}
              onRetryRunRead={() => setRunReadAttempt(value => value + 1)}
              onRetryRevisionRead={() => setRevisionReadAttempt(value => value + 1)}
              onCancelRun={r => void cancelProduction(r)}
              onOpenArtifact={openArtifact}
              onLoadMoreOutputs={kind => void loadMoreOutputs(kind)}
              onLoadMoreWorks={() => void loadMoreWorks()}
              onBackToWork={backToWork}
              onDiscussArtifact={discussArtifact}
              onApproveStandalone={(artifact, revision) => void approveStandalone(artifact, revision)}
              onPrepareSimulatedProposal={prepareSimulatedProposal}
              onCloseBatch={() => { openIntent.current++; setOpenBatchId(null); }}
              onAdoptMaterial={adoptMaterial}
              onShowChat={showChat}
              onSelectWork={selectWork}
              onOpenReview={openReview}
              onCacheRevision={cacheRevision}
              onBindStageTarget={bindStageTarget}
              onConfirmReview={(work, group, action, entries, label) => confirmReview(work, group, action, entries, label)}
              onContinueReview={(work, group, target, label, options) => continueReview(work, group, target, label, options)}
              continueReconciliations={effectiveContinueReconciliations}
              continueStorageVersion={continueStorageVersion}
              onReconcilePendingContinue={reconcilePendingContinue}
              onViewContinueProgress={viewContinueProgress}
              onAdoptPreview={adoptPreview}
              onEnsureRun={runId => void ensureRun(runId)}
              onRetryReferences={() => void retryReferences()}
              onAcceptProposal={p => void acceptProposal(p)}
              onRebindProposal={rebindProposal}
              onClearRebindError={clearProposalRebindError}
              onReconcileRebind={reconcileProposalRebind}
              onReplyProposal={replyToProposal}
              onOpenModelsSettings={canManage ? openModelsSettings : undefined}
              editSession={editSession}
              activeEditJob={activeEditJob}
              finishedVideoFeedback={finishedVideoFeedback}
              narrow={narrow}
              onCloseEdit={closeEditJob}
              onOpenEditJob={openEditJob}
              onPlayEditFinished={job => void playFinishedVideo(job)}
              onSelectFinishedCandidate={selectFinishedCandidate}
              onContinueEditModify={job => void continueEditModify(job)}
              onOpenFinishedRecut={job => void openFinishedRecut(job)}
              autoExpandRemixRevisionId={autoExpandRemixRevisionId}
              onComposeAction={composeFromStage}
              onPlaybackAnchorChange={setPlaybackAnchor}
            /></Suspense> : <>
              <div className="agent-workspace-status"><Film /><strong>{focusPreview ? "聚焦审片" : "作品中心"}</strong>{focusButton}</div>
              <div className="agent-workspace-scroll">{emptyStage}</div>
            </>}
          </section>
        </Panel>
      </Group>
      </div>
    </main>
    {libraryPickerOpen ? <Suspense fallback={null}><LibraryPickerDialog
      onClose={() => { setLibraryPickerOpen(false); libraryPickerTrigger.current?.focus(); }}
      onConfirm={picks => updateDraft(draft => ({ librarySelections: mergeLibraryPicks(draft.librarySelections, picks) }))} /></Suspense> : null}
  </div>;
}

function formatConversationTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (sameDay) return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  if (date.getFullYear() === now.getFullYear()) return `${String(date.getMonth() + 1).padStart(2, "0")}/${String(date.getDate()).padStart(2, "0")}`;
  return `${date.getFullYear()}/${String(date.getMonth() + 1).padStart(2, "0")}`;
}

interface PendingTurnRetry {
  conversationId: string;
  failedRequestId: string;
  commandId: string;
  status: "unknown" | "checking";
  note: string;
}

interface RequestProgressRecovery {
  label: string;
  runId?: string;
  proposalId?: string;
  artifact?: { artifactId: string; revisionId: string };
  pendingRetryStatus?: PendingTurnRetry["status"];
}

// 按同一 requestId 关联已产生的提案、受理单、制作记录（含已转终态）或产出，以及当前会话在途/未决状态；
// 不靠整个对话是否存在 activeRuns 猜测，避免同轮已有受理/产出时仍误导用户重复提交。
function resolveRequestProgressRecovery(params: {
  requestId: string | null;
  messages: readonly Message[];
  proposals: readonly Proposal[];
  runs: readonly Run[];
  activeRequestId: string | null;
  hasQueuedRequests: boolean;
  hasPendingComposer: boolean;
  pendingTurnRetry: PendingTurnRetry | null;
}): RequestProgressRecovery | null {
  const { requestId, messages, proposals, runs, activeRequestId, hasQueuedRequests, hasPendingComposer, pendingTurnRetry } = params;
  if (pendingTurnRetry && requestId && pendingTurnRetry.failedRequestId === requestId) {
    return { label: pendingTurnRetry.note, pendingRetryStatus: pendingTurnRetry.status };
  }
  if (requestId) {
    const turnMessages = messages.filter(item => item.requestId === requestId);
    const proposalIds = new Set<string>();
    const runIds = new Set<string>();
    let firstArtifact: { artifactId: string; revisionId: string } | undefined;
    for (const item of turnMessages) {
      for (const pid of item.references.proposalIds) proposalIds.add(pid);
      for (const rid of item.references.runIds) runIds.add(rid);
      if (!firstArtifact && item.references.artifacts[0]) {
        firstArtifact = { artifactId: item.references.artifacts[0].artifactId, revisionId: item.references.artifacts[0].revisionId };
      }
    }
    const linkedProposals = [...proposalIds]
      .map(id => proposals.find(item => item.id === id))
      .filter((item): item is Proposal => Boolean(item));
    for (const proposal of linkedProposals) {
      if (proposal.acceptedRunId) runIds.add(proposal.acceptedRunId);
    }
    // 同提案后续独立受理通知（即使 requestId 不同）若携带了该提案关联的 runId，也一并纳入同一链路。
    if (proposalIds.size > 0) {
      for (const item of messages) {
        if (item.references.proposalIds.some(pid => proposalIds.has(pid))) {
          for (const rid of item.references.runIds) runIds.add(rid);
        }
      }
    }
    const linkedRuns = [...runIds]
      .map(id => runs.find(item => item.id === id))
      .filter((item): item is Run => Boolean(item));
    const priorityRun = linkedRuns.find(run => run.state === "unknown")
      ?? linkedRuns.find(run => !runEnded(run.state))
      ?? linkedRuns[0];
    if (priorityRun) {
      const label = priorityRun.state === "unknown"
        ? "本轮制作结果待核实，请查看制作记录。"
        : !runEnded(priorityRun.state)
          ? "本轮制作进行中，请查看制作记录。"
          : "本轮已有制作记录，请查看结果。";
      return { label, runId: priorityRun.id };
    }
    const fallbackRunId = [...runIds][0];
    if (fallbackRunId) {
      return { label: "本轮提案已受理，请查看制作记录。", runId: fallbackRunId };
    }
    const fallbackProposalId = [...proposalIds][0];
    if (fallbackProposalId) {
      return { label: "本轮已生成提案，请查看原提案。", proposalId: fallbackProposalId };
    }
    if (firstArtifact) {
      return { label: "本轮已有产出，请查看结果。", artifact: firstArtifact };
    }
  }
  if (pendingTurnRetry) {
    return { label: pendingTurnRetry.note };
  }
  if (activeRequestId || hasQueuedRequests) {
    return { label: "当前已有请求在处理中，请查看下方进展。" };
  }
  if (hasPendingComposer) {
    return { label: "上次发送结果待确认，请先核对原请求。" };
  }
  return null;
}

interface ProviderRecoveryHint {
  kind: "balance_exhausted" | "rate_limited" | "quota_429";
  recommended: Bootstrap["models"][number] | null;
}

const TURN_FAILURE_NOTICE_PREFIX = (text: string): boolean =>
  text.startsWith("本回合执行失败")
  || text.startsWith("文本模型请求超时")
  || text.startsWith("暂时无法连接文本模型");

const BALANCE_NOTICE_RECOMMEND_RE = /可改用「([A-Za-z0-9][A-Za-z0-9._-]{0,79})」。\s*$/u;
const RATE_LIMIT_NOTICE_RECOMMEND_RE = /备选模型「([A-Za-z0-9][A-Za-z0-9._-]{0,79})」。\s*$/u;

const normalizeModelKey = (raw: string): string => raw.normalize("NFKC").toLowerCase().replace(/[\s_-]+/gu, "");

function isProviderBalanceExhaustedNotice(message: Pick<Message, "role" | "text">): boolean {
  return message.role === "system_notice"
    && TURN_FAILURE_NOTICE_PREFIX(message.text)
    && message.text.includes("供应商")
    && message.text.includes("余额不足");
}

// 核对服务端推荐 MODEL_ID 在当前可用文本模型中唯一可达（已停用/过期/规范化同名碰撞均拒绝）。
function resolveVerifiedRecommendedModel(
  recommendedId: string,
  configuredTextModels: readonly Bootstrap["models"][number][],
): Bootstrap["models"][number] | null {
  const exact = configuredTextModels.filter(item => item.binding.modelId === recommendedId);
  if (exact.length !== 1) return null;
  const reqKey = normalizeModelKey(recommendedId);
  const matchingLabels = configuredTextModels.filter(
    item => normalizeModelKey(item.binding.modelId) === reqKey || normalizeModelKey(item.name) === reqKey,
  );
  if (matchingLabels.length !== 1) return null;
  return exact[0]!;
}

// 仅解析服务端 system_notice 末尾追加的固定推荐尾句：
// - 余额不足：仅解析「可改用「MODEL_ID」。」（后端已排除同 HTTP 服务域全部型号）
// - HTTP 429（速率限制 / 配额受限）：仅解析「备选模型「MODEL_ID」。」
// 绝不从历史消息、当前默认或非系统文本猜测。
function resolveNoticeRecoveryHint(
  message: Pick<Message, "role" | "text">,
  configuredTextModels: readonly Bootstrap["models"][number][],
): ProviderRecoveryHint | null {
  if (message.role !== "system_notice" || !TURN_FAILURE_NOTICE_PREFIX(message.text)) {
    return null;
  }
  const trimmed = message.text.trimEnd();
  if (isProviderBalanceExhaustedNotice(message)) {
    const match = BALANCE_NOTICE_RECOMMEND_RE.exec(trimmed);
    const recommended = match ? resolveVerifiedRecommendedModel(match[1]!, configuredTextModels) : null;
    return { kind: "balance_exhausted", recommended };
  }
  if (message.text.includes("速率限制 HTTP 429")) {
    const match = RATE_LIMIT_NOTICE_RECOMMEND_RE.exec(trimmed);
    const recommended = match ? resolveVerifiedRecommendedModel(match[1]!, configuredTextModels) : null;
    return { kind: "rate_limited", recommended };
  }
  if (message.text.includes("配额耗尽或仍处于免费层 HTTP 429")) {
    const match = RATE_LIMIT_NOTICE_RECOMMEND_RE.exec(trimmed);
    const recommended = match ? resolveVerifiedRecommendedModel(match[1]!, configuredTextModels) : null;
    return { kind: "quota_429", recommended };
  }
  return null;
}

type MessageRowProps = {
  originalLabels?: ReadonlyMap<string, string>;
  works: Work[]; message: Message; anchored?: boolean; collapsedProposalKey?: string; stageProposalKey?: string; proposalDrafts?: ProposalUiDraftStore | undefined; requestEnded?: boolean; onOpenArtifact: (artifactId: string, revisionId: string) => void; artifacts: ArtifactHead[];
  proposals: ProposalCardData[]; runs: Run[]; onOpenRun: (runId: string) => void; onOpenBatch: (batchId: string) => void; materialBatches: MaterialBatchIndexItem[];
  budgetRemaining?: number | null | undefined;
  poolModels?: Bootstrap["models"] | undefined;
  onRebind?: ((proposal: Proposal, changes: import("../../shared/agent/generated/contracts.js").RebindProposal["changes"]) => Promise<Proposal>) | undefined;
  onClearRebindError?: ((proposalId: string) => void) | undefined;
  onReconcileRebind?: ((proposal: Proposal) => Promise<boolean>) | undefined;
  onOpenModelsSettings?: (() => void) | undefined;
  providerRecoveryHint?: ProviderRecoveryHint | undefined;
  requestRecovery?: RequestProgressRecovery | undefined;
  canManage?: boolean | undefined;
  onPrefillSwitchModel?: ((modelId: string) => void) | undefined;
  canRetryTurn?: boolean | undefined;
  onRetryTurn?: ((requestId: string | null) => void) | undefined;
  onReconcileTurnRetry?: (() => void) | undefined;
  onAccept?: ((proposal: Proposal) => void) | undefined; onReply: (proposal: Proposal) => void; onLocateProposal?: ((proposalId: string) => void) | undefined; accepting: string[];
  rebindingIds?: readonly string[] | undefined;
  revisions: Record<string, ArtifactRevision>; errors: Record<string, string>; onRetry: () => void;
};

// UIUX-05 行级渲染收窄：签名只收集本行实际读取的字典条目（针对标题、归属标签、错误横幅），
// 外层字典换引用但被引用条目不变时跳过重渲染；带提案引用的行交回引用比较，保持 ProposalCard 全量语义。
function messageRowSignature({ works, message, artifacts, runs, materialBatches, revisions, originalLabels, errors }: MessageRowProps): string {
  const parts: unknown[] = [
    message.target ? artifacts.find(item => item.id === message.target?.artifactId)?.title ?? "已选作品" : null,
    message.feedback?.workId ? works.find(work => work.id === message.feedback?.workId)?.title ?? "已选创作" : null,
  ];
  const segment = message.target?.segment ?? null;
  parts.push(segment ? runs.find(run => run.id === segment.runId)?.segments.find(item => item.segmentId === segment.segmentId)?.title ?? null : null);
  for (const reference of message.references.artifacts) {
    const artifact = artifacts.find(item => item.id === reference.artifactId) ?? null;
    const revision = revisions[`${reference.artifactId}:${reference.revisionId}`] ?? null;
    parts.push(artifact ? `${stageOwnedLabel(works, artifact)}|${artifact.title}|${artifact.kind}` : null,
      revision?.revisionNumber ?? null, originalLabels?.get(`${reference.artifactId}:${reference.revisionId}`),
      errors[`artifact:${reference.artifactId}`] ?? null, errors[`revision:${reference.artifactId}:${reference.revisionId}`] ?? null);
  }
  for (const id of message.references.runIds) {
    const run = runs.find(item => item.id === id) ?? null;
    parts.push(run ? run.title : null, errors[`run:${id}`] ?? null);
  }
  for (const id of message.references.materialBatchIds) {
    const batch = materialBatches.find(item => item.batchId === id) ?? null;
    parts.push(batch ? `${batch.query.query}|${batch.resultCount}` : null);
  }
  return JSON.stringify(parts);
}

function areMessageRowPropsEqual(prev: MessageRowProps, next: MessageRowProps): boolean {
  if (prev.message !== next.message || prev.anchored !== next.anchored || prev.collapsedProposalKey !== next.collapsedProposalKey || prev.stageProposalKey !== next.stageProposalKey || prev.requestEnded !== next.requestEnded || prev.canRetryTurn !== next.canRetryTurn || prev.canManage !== next.canManage || prev.providerRecoveryHint !== next.providerRecoveryHint || prev.requestRecovery !== next.requestRecovery) return false;
  // 回调经 messageActions 的 ref 转发是稳定引用，出现新引用即视为行为变化。
  if (prev.onOpenArtifact !== next.onOpenArtifact || prev.onOpenRun !== next.onOpenRun || prev.onOpenBatch !== next.onOpenBatch
    || prev.onAccept !== next.onAccept || prev.onRebind !== next.onRebind || prev.onClearRebindError !== next.onClearRebindError || prev.onReconcileRebind !== next.onReconcileRebind || prev.onOpenModelsSettings !== next.onOpenModelsSettings
    || prev.onPrefillSwitchModel !== next.onPrefillSwitchModel
    || prev.onReply !== next.onReply || prev.onLocateProposal !== next.onLocateProposal || prev.onRetry !== next.onRetry || prev.onRetryTurn !== next.onRetryTurn || prev.onReconcileTurnRetry !== next.onReconcileTurnRetry) return false;
  if (next.message.references.proposalIds.length) {
    for (const key of ["works", "artifacts", "proposals", "runs", "materialBatches", "revisions", "errors", "accepting", "rebindingIds", "budgetRemaining", "poolModels"] as const) if (prev[key] !== next[key]) return false;
    return true;
  }
  return messageRowSignature(prev) === messageRowSignature(next);
}

export const MessageRow = memo(function MessageRow({ works, message, budgetRemaining, poolModels, onRebind, onClearRebindError, onReconcileRebind, onOpenModelsSettings, providerRecoveryHint, requestRecovery, canManage, onPrefillSwitchModel, canRetryTurn, onRetryTurn, onReconcileTurnRetry, anchored, collapsedProposalKey = "", stageProposalKey = "", proposalDrafts, requestEnded = false, onOpenArtifact, artifacts, proposals, runs, onOpenRun, onOpenBatch, materialBatches, onAccept, onReply, onLocateProposal, accepting, rebindingIds, revisions, originalLabels, errors, onRetry }: MessageRowProps) {
  const isUser = message.role === "user", notice = message.role === "system_notice";
  const collapsedProposals = collapsedProposalKey ? new Set(collapsedProposalKey.split(",")) : null;
  const stageProposals = stageProposalKey ? new Set(stageProposalKey.split(",")) : null;
  const locatePrimaryProposal = (id: string) => {
    if (onLocateProposal) {
      onLocateProposal(id);
      return;
    }
    const node = document.querySelector<HTMLElement>(`[data-proposal-primary="${CSS.escape(id)}"]`);
    node?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
    node?.focus?.({ preventScroll: true });
  };
  const isTurnFailureNotice = notice && TURN_FAILURE_NOTICE_PREFIX(message.text);
  const isProviderBalanceExhausted = providerRecoveryHint?.kind === "balance_exhausted";
  const recommendedModel = providerRecoveryHint?.recommended ?? null;
  const targetTitle = message.feedback?.workId ? works.find(work => work.id === message.feedback?.workId)?.title ?? "已选创作"
    : message.target ? artifacts.find(artifact => artifact.id === message.target?.artifactId)?.title ?? "已选作品" : null;
  // 片段针对（B1）：按 runId+segmentId 找回该次运行里的片段标题；找不到就说明段已不在，不猜。
  const segment = message.target?.segment ?? null;
  const segmentTitle = segment
    ? runs.find(run => run.id === segment.runId)?.segments.find(item => item.segmentId === segment.segmentId)?.title ?? null
    : null;
  const unavailable = (key: string, label: string) => <div className="agent-reference-error" key={key}>
    <span>{label} · {errors[key] ? "暂不可读" : "正在读取"}</span><button type="button" onClick={onRetry}>重试读取</button>
  </div>;
  return <div className={`agent-message ${notice ? "notice" : isUser ? "user" : "assistant"}`} data-message-id={message.id} data-state={message.state} data-kind={message.kind} data-anchor={anchored || undefined}>
    {!isUser && !notice ? <span className="agent-assistant-avatar">F</span> : null}
    <div className="agent-message-content">
      {!isUser && !notice ? <span className="agent-author">Frame</span> : null}
      {message.feedback ? <span className="agent-feedback-tag">{message.feedback.disposition === "next_version" ? "意见（留给下一版）" : "修改意见"}</span> : null}
      {targetTitle ? <span className="agent-message-target">针对：{targetTitle}{segment ? ` · 片段「${segmentTitle ?? "已不在当前版本"}」` : ""}</span> : null}
      <MarkdownText text={message.text} />
      {isTurnFailureNotice && requestRecovery ? <>
        <p className="agent-config-note" role="status">{requestRecovery.label}</p>
        {(requestRecovery.runId || requestRecovery.proposalId || requestRecovery.artifact || requestRecovery.pendingRetryStatus) ? <div className="agent-notice-actions">
          {requestRecovery.runId ? <button type="button" onClick={() => onOpenRun(requestRecovery.runId!)}>查看制作记录</button> : null}
          {!requestRecovery.runId && requestRecovery.proposalId ? <button type="button" onClick={() => locatePrimaryProposal(requestRecovery.proposalId!)}>定位原提案</button> : null}
          {!requestRecovery.runId && !requestRecovery.proposalId && requestRecovery.artifact ? (
            <button type="button" onClick={() => onOpenArtifact(requestRecovery.artifact!.artifactId, requestRecovery.artifact!.revisionId)}>查看已有产出</button>
          ) : null}
          {requestRecovery.pendingRetryStatus && onReconcileTurnRetry ? (
            <button type="button" disabled={requestRecovery.pendingRetryStatus === "checking"} onClick={() => onReconcileTurnRetry()}>
              {requestRecovery.pendingRetryStatus === "checking" ? "正在核对状态…" : "核对上次重试状态"}
            </button>
          ) : null}
        </div> : null}
      </> : isTurnFailureNotice && isProviderBalanceExhausted ? <>
        {!recommendedModel && !canManage ? <p className="agent-config-note">请在对话开头指定其他供应商的文本模型，或联系管理员配置。</p> : null}
        {(recommendedModel || onOpenModelsSettings) ? <div className="agent-notice-actions">
          {recommendedModel ? (
            <button
              type="button"
              title={`预填「切换到 ${recommendedModel.binding.modelId}」`}
              onClick={() => onPrefillSwitchModel?.(recommendedModel.binding.modelId)}
            >
              切到 {recommendedModel.name}
            </button>
          ) : onOpenModelsSettings ? <button type="button" onClick={onOpenModelsSettings}>切换文本模型</button> : null}
        </div> : null}
      </> : isTurnFailureNotice && (onRetryTurn || recommendedModel || onOpenModelsSettings) ? <div className="agent-notice-actions">
        {onRetryTurn && message.requestId ? <button type="button" disabled={!canRetryTurn} onClick={() => onRetryTurn(message.requestId)}>重试本轮</button> : null}
        {recommendedModel ? (
          <button
            type="button"
            title={`预填「切换到 ${recommendedModel.binding.modelId}」`}
            onClick={() => onPrefillSwitchModel?.(recommendedModel.binding.modelId)}
          >
            切到 {recommendedModel.name}
          </button>
        ) : onOpenModelsSettings ? <button type="button" onClick={onOpenModelsSettings}>切换文本模型</button> : null}
      </div> : null}
      {message.uploads?.length ? <Suspense fallback={null}><UploadChips attachments={message.uploads} onOpen={onOpenArtifact} /></Suspense> : null}
      {message.librarySelections.length ? <div className="agent-library-chips">
        {message.librarySelections.map((selection, index) => <span className="agent-library-chip" key={index}>作品库 · {"kind" in selection ? "素材" : selection.source.kind === "project_file" ? selection.source.relativePath : selection.source.kind === "finalized_video" ? "定稿成片" : "素材"}</span>)}
      </div> : null}
      {message.state !== "completed" && !requestEnded ? <span className="agent-message-state">{{ queued: "已排队", running: "处理中", failed: "未完成", stopped: "已停止" }[message.state]}</span> : null}
      <div className="agent-references">{message.references.artifacts.map(reference => {
        const artifact = artifacts.find(item => item.id === reference.artifactId);
        const revision = revisions[`${reference.artifactId}:${reference.revisionId}`];
        const errorKey = errors[`artifact:${reference.artifactId}`] ? `artifact:${reference.artifactId}` : `revision:${reference.artifactId}:${reference.revisionId}`;
        if ((!artifact || !revision) && errors[errorKey]) return unavailable(errorKey, artifact?.title ?? "产出");
        // A11：历史卡以「类型·准确版本」为主识别；产物改名/升版后的当前名只作补充说明，避免把旧修订误读成最新内容。
        const ownedLabel = originalLabels?.get(`${reference.artifactId}:${reference.revisionId}`) ?? (artifact ? stageOwnedLabel(works, artifact) : "内容");
        const versionText = revision ? ` · v${revision.revisionNumber}` : " · 绑定版本";
        return <button key={reference.revisionId} type="button" aria-label={`${ownedLabel}${versionText}${artifact ? `，现名：${artifact.title}` : ""}`} onClick={() => onOpenArtifact(reference.artifactId, reference.revisionId)}><ArtifactIcon kind={artifact?.kind ?? "prompt"} /><span><strong>{ownedLabel}{versionText}</strong><small>{artifact ? `现名：${artifact.title}` : "查看产出"}</small></span><ChevronRight /></button>;
      })}{message.references.runIds.map(id => {
        const run = runs.find(item => item.id === id);
        return run ? <button key={id} type="button" onClick={() => onOpenRun(id)}><span><strong>{run.title}</strong><small>制作记录</small></span><ChevronRight /></button> : unavailable(`run:${id}`, "制作记录");
      })}{message.references.materialBatchIds.map(id => {
        const batch = materialBatches.find(item => item.batchId === id);
        return <button key={id} type="button" onClick={() => onOpenBatch(id)}>
          <span><strong>{batch?.query.query || "素材搜索"}</strong><small>{batch ? `素材批次 · ${batch.resultCount} 项` : "素材批次"}</small></span><ChevronRight />
        </button>;
      })}</div>
      {[...new Set(message.references.proposalIds)].map(id => {
        const proposal = proposals.find(item => item.id === id);
        if (collapsedProposals?.has(id)) {
          if (!proposal) return null;
          const { summaryStatusLabel, recordId } = proposalRuntimeMeta(proposal);
          const inStage = Boolean(stageProposals?.has(id));
          return <div className="agent-proposal-ref-pill" key={id} data-proposal-ref={id} data-proposal-host={inStage ? "stage" : "chat"}>
            <span>关联提案：<strong>{proposal.spec.title}</strong>{summaryStatusLabel ? ` · ${summaryStatusLabel}` : ""}</span>
            <button type="button" onClick={() => locatePrimaryProposal(id)}>{inStage ? "查看右侧提案" : "定位原提案"}</button>
            {recordId && !message.references.runIds.includes(recordId)
              ? <button type="button" onClick={() => onOpenRun(recordId)}>查看制作记录</button>
              : null}
          </div>;
        }
        return proposal ? <div key={id} data-proposal-primary={id} tabIndex={-1}><Suspense fallback={<span role="status">{proposal.acceptanceBlocker ? proposal.acceptanceBlocker.message : "正在加载制作提案…"}</span>}><ProposalCard budgetRemaining={budgetRemaining} poolModels={poolModels} onRebind={onRebind} onClearRebindError={onClearRebindError} onReconcileRebind={onReconcileRebind} onOpenModelsSettings={onOpenModelsSettings} proposal={proposal} onAccept={onAccept} onReply={onReply} busy={accepting.includes(id)} rebinding={rebindingIds?.includes(id) ?? false} artifacts={artifacts} revisions={revisions} works={works} onOpen={onOpenArtifact} onOpenRun={onOpenRun} draftStore={proposalDrafts} /></Suspense></div> : unavailable(`proposal:${id}`, "制作提案");
      })}
    </div>
  </div>;
}, areMessageRowPropsEqual);

// 流式文本行（审计第三阶段状态下沉）：增量只驱动这一行重渲染，工作台其余部分不受 delta 影响。
interface StreamingSink {
  push: (requestId: string, text: string) => void;
  clear: () => void;
}
function StreamingMessage({
  bind,
  onGrow,
  visible,
  timingTracker,
}: {
  bind: (sink: StreamingSink) => () => void;
  onGrow: () => void;
  visible: boolean;
  timingTracker: TurnClientTimingTracker;
}) {
  const row = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<{ requestId: string; text: string } | null>(null);
  useEffect(() => bind({
    push: (requestId, text) => setState(current => current?.requestId === requestId && current.text === text ? current : { requestId, text }),
    clear: () => setState(null),
  }), [bind]);
  useEffect(() => { if (state) onGrow(); }, [state, onGrow]);
  useEffect(() => {
    if (!visible || !state || !timingTracker.hasPendingPaint(state.requestId) || !hasReadableMarkdownText(state.text)) return;
    const frame = requestAnimationFrame(() => {
      if (row.current?.closest("[inert], [hidden]") === null) timingTracker.markFirstPainted(state.requestId);
    });
    return () => cancelAnimationFrame(frame);
  }, [state, visible, timingTracker]);
  if (!state) return null;
  return <div ref={row} className="agent-message assistant streaming" data-testid="streaming-message"><span className="agent-assistant-avatar">F</span><div className="agent-message-content"><span className="agent-author">Frame</span><MarkdownText text={state.text || "正在想…"} /></div></div>;
}
