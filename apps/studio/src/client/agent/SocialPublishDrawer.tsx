import "./social-publish.css";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  ExternalLink,
  PlugZap,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  Sparkles,
  X,
} from "lucide-react";
import type {
  DomesticVideoPlatform,
  SaveSocialPublishDraftInput,
  SocialPublishDispatch,
  SocialPublishDispatchTargetStatus,
  SocialPublishDraft,
  SocialPublishMode,
  SocialPublishPlatformCopy,
} from "../../shared/agent/generated/contracts.js";
import {
  BILIBILI_CATEGORIES,
  countChars,
  DOMESTIC_PLATFORM_ORDER,
  DOMESTIC_PLATFORM_SPECS,
  formatBeijingDateTime,
  normalizeWeixinChannelsShortTitle,
  sliceChars,
  trimSocialPublishPlatformCopy,
  validateScheduledPublishAt,
  validateSocialPublishPlatforms,
} from "../../shared/agent/social-publish-rules.js";
import { AgentApiError, agentApi } from "./api.js";
import {
  attachDispatchViewSubscriber,
  BRIDGE_TIMEOUT_UNKNOWN_MESSAGE,
  copyTextToClipboard,
  detectPublishBridge,
  dispatchViaFrameExtension,
  dispatchViaMultiPost,
  formatPlatformCopyBundle,
  FrameExtensionTimeoutError,
  requestMultiPostTrustDomain,
  supportsAutoSubmit,
  type FrameExtensionDispatchHandle,
  type PublishBridgeDetection,
  type SocialPublishTargetProgress,
} from "./social-publish-bridge.js";

export interface SocialPublishDrawerProps {
  artifactId: string;
  revisionId: string;
  revisionNumber: number;
  fallbackTitle?: string | undefined;
  fallbackFinalized?: boolean | undefined;
  onClose: () => void;
}

const TARGET_STATUS_META: Record<
  SocialPublishDispatchTargetStatus,
  { label: string; tone: "neutral" | "accent" | "ready" | "danger" }
> = {
  pending: { label: "等待打开", tone: "neutral" },
  opened: { label: "已打开后台", tone: "accent" },
  uploading: { label: "正在注入视频", tone: "accent" },
  prefilled: { label: "已填妥待核对", tone: "ready" },
  submitted: { label: "已触发发布", tone: "ready" },
  failed: { label: "失败", tone: "danger" },
};

const FOCUSABLE_SELECTOR =
  'a[href]:not([tabindex="-1"]), summary:not([tabindex="-1"]), button:not([disabled]):not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), select:not([disabled]):not([tabindex="-1"]), textarea:not([disabled]):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])';

function toPlatformTuple(
  items: readonly SocialPublishPlatformCopy[],
): SaveSocialPublishDraftInput["platforms"] {
  const byPlatform = new Map<DomesticVideoPlatform, SocialPublishPlatformCopy>();
  for (const item of items) {
    byPlatform.set(item.platform, {
      ...item,
      tags: [...item.tags],
    });
  }
  const ordered = DOMESTIC_PLATFORM_ORDER.map((platform): SocialPublishPlatformCopy => {
    const found = byPlatform.get(platform);
    if (found) return found;
    return {
      platform,
      enabled: false,
      title: "",
      description: "",
      tags: [],
      declareOriginal: true,
      bilibiliTid: platform === "bilibili" ? BILIBILI_CATEGORIES[0]!.tid : null,
      posterAtMs: null,
    };
  });
  return [ordered[0]!, ordered[1]!, ordered[2]!, ordered[3]!, ordered[4]!];
}

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const BEIJING_DATETIME_LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;
const TAG_MAX_UTF16_UNITS = 24;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** 将 UTC ISO 时间显式按北京时间（UTC+8，Asia/Shanghai）格式化为 datetime-local 值 YYYY-MM-DDTHH:mm。 */
export function isoToBeijingDatetimeLocal(iso: string | null): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const bj = new Date(ms + BEIJING_OFFSET_MS);
  return `${bj.getUTCFullYear()}-${pad2(bj.getUTCMonth() + 1)}-${pad2(bj.getUTCDate())}T${pad2(bj.getUTCHours())}:${pad2(bj.getUTCMinutes())}`;
}

/** 显式按北京时间（UTC+8）解析 datetime-local 值（YYYY-MM-DDTHH:mm）为 UTC ISO 字符串，绝不依赖浏览器本地时区。 */
export function beijingDatetimeLocalToIso(localValue: string): string {
  const trimmed = localValue.trim();
  const match = BEIJING_DATETIME_LOCAL_RE.exec(trimmed);
  if (!match) return "invalid";
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() + 1 !== month
    || check.getUTCDate() !== day
    || check.getUTCHours() !== hour
    || check.getUTCMinutes() !== minute
    || check.getUTCSeconds() !== second
  ) {
    return "invalid";
  }
  const isoWithOffset = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${pad2(second)}+08:00`;
  const ms = new Date(isoWithOffset).getTime();
  if (!Number.isFinite(ms)) return "invalid";
  return new Date(ms).toISOString();
}

function defaultPlusThreeHoursBeijing(nowMs = Date.now()): string {
  const targetMs = Math.floor((nowMs + 3 * 60 * 60 * 1000) / 60_000) * 60_000;
  return isoToBeijingDatetimeLocal(new Date(targetMs).toISOString());
}

function buildEditableSnapshot(
  modeValue: SocialPublishMode,
  schedEnabled: boolean,
  schedLocal: string,
  platformList: readonly SocialPublishPlatformCopy[],
): string {
  return JSON.stringify({
    mode: modeValue,
    scheduleEnabled: schedEnabled,
    scheduleLocal: schedEnabled ? schedLocal : "",
    platforms: platformList,
  });
}

function formatVideoFacts(draft: SocialPublishDraft): string {
  const parts: string[] = [];
  if (draft.width && draft.height) {
    parts.push(`${draft.width}×${draft.height}`);
  }
  if (typeof draft.durationMs === "number" && draft.durationMs > 0) {
    parts.push(`${(draft.durationMs / 1000).toFixed(1)}s`);
  }
  if (draft.sizeBytes > 0) {
    const mb = draft.sizeBytes / (1024 * 1024);
    parts.push(mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(draft.sizeBytes / 1024))} KB`);
  }
  return parts.join(" · ");
}

export function SocialPublishDrawer({
  artifactId,
  revisionId,
  revisionNumber,
  fallbackTitle,
  fallbackFinalized = false,
  onClose,
}: SocialPublishDrawerProps) {
  const headingId = useId();
  const tabsBaseId = useId();
  const scheduleInputId = useId();
  const scheduleHintId = useId();
  const scheduleErrorId = useId();
  const titleInputId = useId();
  const titleErrorId = useId();
  const descInputId = useId();
  const descErrorId = useId();
  const tagInputId = useId();
  const tagErrorId = useId();
  const tagFeedbackId = useId();
  const biliSelectId = useId();
  const biliErrorId = useId();
  const posterErrorId = useId();

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<SocialPublishDraft | null>(null);
  const [platforms, setPlatforms] = useState<SaveSocialPublishDraftInput["platforms"] | null>(null);
  const [mode, setMode] = useState<SocialPublishMode>("prefill_review");
  const [scheduleEnabled, setScheduleEnabled] = useState(false);
  const [scheduleLocal, setScheduleLocal] = useState("");
  const [baselineSnapshot, setBaselineSnapshot] = useState<string | null>(null);
  const [validationNowMs, setValidationNowMs] = useState(() => Date.now());
  const [activeTab, setActiveTab] = useState<DomesticVideoPlatform>("douyin");
  const [tagDraft, setTagDraft] = useState("");
  const [tagFeedback, setTagFeedback] = useState<string | null>(null);
  const [dispatches, setDispatches] = useState<SocialPublishDispatch[]>([]);

  const [bridge, setBridge] = useState<PublishBridgeDetection>({
    kind: "none",
    version: null,
    capabilities: [],
    multipostTrusted: false,
    autoSubmitSupported: false,
  });
  const [probingBridge, setProbingBridge] = useState(false);
  const [guideExpanded, setGuideExpanded] = useState(false);
  const [trustMessage, setTrustMessage] = useState<string | null>(null);

  const [confirmExternalPublish, setConfirmExternalPublish] = useState(false);
  const [autoSubmitConfirmOpen, setAutoSubmitConfirmOpen] = useState(false);
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [receiptWarning, setReceiptWarning] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const drawerRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const tabButtonRefs = useRef<Partial<Record<DomesticVideoPlatform, HTMLButtonElement | null>>>({});
  const mountAbortRef = useRef<AbortController | null>(null);
  const loadAbortRef = useRef<AbortController | null>(null);
  const extensionHandleRef = useRef<FrameExtensionDispatchHandle | null>(null);
  const reattachedUnsubRef = useRef<(() => void) | null>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const tagComposingRef = useRef(false);
  // 同步防连击锁：避免在同一事件循环内双击触发两条并发 createSocialPublishDispatch
  const dispatchInFlightRef = useRef(false);
  // 同一载荷重试复用 commandId，利用服务端幂等防止响应丢失后的重复投递单
  const pendingDispatchCommandRef = useRef<{ payloadKey: string; commandId: string } | null>(null);
  // F35：每次用户编辑递增，防止慢返回的 saveDraft 覆盖用户在请求期间的新输入
  const editVersionRef = useRef(0);
  // F37：缓存最近一次服务端认可的有效平台配置，供「恢复智能初稿」跳过当前未保存的非法表单值
  const lastValidPlatformsRef = useRef<SaveSocialPublishDraftInput["platforms"] | null>(null);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const submittingRef = useRef(submitting);
  submittingRef.current = submitting;
  const autoSubmitConfirmOpenRef = useRef(autoSubmitConfirmOpen);
  autoSubmitConfirmOpenRef.current = autoSubmitConfirmOpen;
  const closeConfirmOpenRef = useRef(closeConfirmOpen);
  closeConfirmOpenRef.current = closeConfirmOpen;

  const autoSubmitSupported = supportsAutoSubmit(bridge);
  const effectiveMode: SocialPublishMode = autoSubmitSupported ? mode : "prefill_review";

  useEffect(() => {
    if (!autoSubmitSupported && mode === "auto_submit") {
      setMode("prefill_review");
      setAutoSubmitConfirmOpen(false);
      setConfirmExternalPublish(false);
    }
  }, [autoSubmitSupported, mode]);

  const isDirty = useMemo(() => {
    if (!platforms || baselineSnapshot === null) return false;
    return buildEditableSnapshot(effectiveMode, scheduleEnabled, scheduleLocal, platforms) !== baselineSnapshot;
  }, [baselineSnapshot, effectiveMode, platforms, scheduleEnabled, scheduleLocal]);

  const isDirtyRef = useRef(isDirty);
  isDirtyRef.current = isDirty;

  const resetDispatchConfirmation = useCallback(() => {
    setConfirmExternalPublish(false);
    setAutoSubmitConfirmOpen(false);
  }, []);

  const requestClose = useCallback(() => {
    if (submittingRef.current || dispatchInFlightRef.current) return;
    if (autoSubmitConfirmOpenRef.current) {
      setAutoSubmitConfirmOpen(false);
      return;
    }
    if (isDirtyRef.current) {
      setCloseConfirmOpen(true);
      return;
    }
    onCloseRef.current();
  }, []);

  const handleReceiptError = useCallback((platform: DomesticVideoPlatform, error: unknown) => {
    if (mountAbortRef.current?.signal.aborted) return;
    const spec = DOMESTIC_PLATFORM_SPECS[platform];
    const reason = error instanceof Error ? error.message : "网络或服务暂时异常";
    setReceiptWarning(
      `${spec.label}状态回执持久化失败（已自动重试一次）：${reason}。扩展端推送不受影响，稍后重新打开可核对最新状态。`,
    );
  }, []);

  const handleTargetProgress = useCallback((progress: SocialPublishTargetProgress) => {
    if (mountAbortRef.current?.signal.aborted) return;
    setDispatches(prev =>
      prev.map(item => {
        if (item.dispatchId !== progress.dispatchId) return item;
        const syncedTarget = progress.syncedDispatch?.targets.find(t => t.platform === progress.platform);
        const updatedTargets = item.targets.map(target => {
          if (target.platform !== progress.platform) return target;
          return {
            ...target,
            status: syncedTarget?.status ?? progress.status,
            note: syncedTarget ? syncedTarget.note : progress.note,
            updatedAt: syncedTarget?.updatedAt ?? new Date().toISOString(),
          };
        });
        return {
          ...item,
          targets: [updatedTargets[0]!, ...updatedTargets.slice(1)],
        };
      }),
    );
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    mountAbortRef.current = controller;
    return () => {
      controller.abort();
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
      // 仅解绑当前抽屉视图回调，保持后台回执落库守护继续将扩展进度写回 SQLite
      extensionHandleRef.current?.detachView();
      extensionHandleRef.current = null;
      reattachedUnsubRef.current?.();
      reattachedUnsubRef.current = null;
      if (copyTimerRef.current !== undefined) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  // 初始焦点移入模态抽屉内部，并在异步加载完成导致聚焦节点替换回落 body 时拉回抽屉容器
  useEffect(() => {
    if (!drawerRef.current) return;
    if (!drawerRef.current.contains(document.activeElement)) {
      if (closeBtnRef.current && !closeBtnRef.current.disabled) {
        closeBtnRef.current.focus();
      } else {
        drawerRef.current.focus();
      }
    }
  }, [loading]);

  // 捕获阶段处理 Escape 与模态 Tab 循环焦点陷阱（防止焦点逃逸到工作台底层按钮）
  useEffect(() => {
    const handleWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (submittingRef.current || dispatchInFlightRef.current) return;
        event.preventDefault();
        event.stopPropagation();
        if (closeConfirmOpenRef.current) {
          setCloseConfirmOpen(false);
          return;
        }
        if (autoSubmitConfirmOpenRef.current) {
          setAutoSubmitConfirmOpen(false);
          return;
        }
        if (isDirtyRef.current) {
          setCloseConfirmOpen(true);
          return;
        }
        onCloseRef.current();
        return;
      }
      if (event.key === "Tab" && drawerRef.current) {
        const focusables = drawerRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
        if (!focusables.length) {
          event.preventDefault();
          drawerRef.current.focus();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement;
        if (!drawerRef.current.contains(active)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        } else if (event.shiftKey && (active === first || active === drawerRef.current)) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && (active === last || active === drawerRef.current)) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", handleWindowKeyDown, true);
    return () => window.removeEventListener("keydown", handleWindowKeyDown, true);
  }, []);

  const applyView = useCallback(
    (
      view: { draft: SocialPublishDraft; recentDispatches: SocialPublishDispatch[] },
      options: { nextMode?: SocialPublishMode } = {},
    ) => {
      const hasDuration = typeof view.draft.durationMs === "number" && view.draft.durationMs > 0;
      const sanitizedPlatforms = view.draft.platforms.map(item =>
        !hasDuration && item.posterAtMs !== null ? { ...item, posterAtMs: null } : item,
      );
      const tuple = toPlatformTuple(sanitizedPlatforms);
      // 从草稿加载/恢复时绝不自动恢复 auto_submit，始终默认 prefill_review，需当次会话显式选择
      const hydratedMode: SocialPublishMode = options.nextMode ?? "prefill_review";
      const nextScheduleEnabled = Boolean(view.draft.scheduledPublishAt);
      const nextScheduleLocal = view.draft.scheduledPublishAt
        ? isoToBeijingDatetimeLocal(view.draft.scheduledPublishAt)
        : "";
      setDraft(view.draft);
      setPlatforms(tuple);
      lastValidPlatformsRef.current = tuple;
      setMode(hydratedMode);
      setScheduleEnabled(nextScheduleEnabled);
      setScheduleLocal(nextScheduleLocal);
      setBaselineSnapshot(buildEditableSnapshot(hydratedMode, nextScheduleEnabled, nextScheduleLocal, tuple));
      setValidationNowMs(Date.now());
      setDispatches(view.recentDispatches);
      setConfirmExternalPublish(false);
      setAutoSubmitConfirmOpen(false);
      setCloseConfirmOpen(false);
      setTagFeedback(null);
      const firstEnabled = tuple.find(item => item.enabled)?.platform ?? "douyin";
      setActiveTab(prev => (DOMESTIC_PLATFORM_ORDER.includes(prev) ? prev : firstEnabled));

      // 若之前发起的活跃投递仍在后台回执守护中，自动重新挂接视图订阅以实时显示进度
      reattachedUnsubRef.current?.();
      const latest = view.recentDispatches[0];
      if (latest) {
        reattachedUnsubRef.current = attachDispatchViewSubscriber(latest.dispatchId, {
          onProgress: handleTargetProgress,
          onReceiptError: handleReceiptError,
        });
      } else {
        reattachedUnsubRef.current = null;
      }
    },
    [handleReceiptError, handleTargetProgress],
  );

  const runBridgeProbe = useCallback(async () => {
    setProbingBridge(true);
    setTrustMessage(null);
    try {
      const detected = await detectPublishBridge();
      if (!mountAbortRef.current?.signal.aborted) {
        setBridge(detected);
      }
    } finally {
      if (!mountAbortRef.current?.signal.aborted) {
        setProbingBridge(false);
      }
    }
  }, []);

  const loadView = useCallback(async () => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;

    setLoading(true);
    setLoadError(null);
    setActionError(null);
    setActionFeedback(null);
    setConfirmExternalPublish(false);
    void runBridgeProbe();

    try {
      const view = await agentApi.getSocialPublishView(artifactId, revisionId, controller.signal);
      if (controller.signal.aborted || mountAbortRef.current?.signal.aborted) return;
      applyView(view);
      const firstEnabled = view.draft.platforms.find(item => item.enabled)?.platform ?? "douyin";
      setActiveTab(firstEnabled);
    } catch (error) {
      if (controller.signal.aborted || mountAbortRef.current?.signal.aborted) return;
      setLoadError(error instanceof Error ? error.message : "读取国内分发草稿失败，请稍后重试。");
    } finally {
      if (loadAbortRef.current === controller && !controller.signal.aborted && !mountAbortRef.current?.signal.aborted) {
        setLoading(false);
      }
    }
  }, [applyView, artifactId, revisionId, runBridgeProbe]);

  useEffect(() => {
    void loadView();
  }, [loadView]);

  const scheduledPublishAt = useMemo<string | null>(() => {
    if (!scheduleEnabled) return null;
    return beijingDatetimeLocalToIso(scheduleLocal);
  }, [scheduleEnabled, scheduleLocal]);

  const scheduleBeijingPreview = useMemo<string | null>(() => {
    if (!scheduleEnabled || !scheduledPublishAt) return null;
    return formatBeijingDateTime(scheduledPublishAt);
  }, [scheduleEnabled, scheduledPublishAt]);

  const scheduleIssue = useMemo(() => {
    if (!scheduleEnabled) return null;
    return validateScheduledPublishAt(scheduledPublishAt, validationNowMs);
  }, [scheduleEnabled, scheduledPublishAt, validationNowMs]);

  const allPlatformValidationIssues = useMemo(() => {
    if (!platforms) return [];
    return validateSocialPublishPlatforms(platforms, {
      requireAtLeastOneEnabled: true,
      durationMs: draft?.durationMs ?? null,
    });
  }, [draft?.durationMs, platforms]);

  // F38：禁用平台的字数/字段校验错误不得阻断其他已启用平台投递
  const dispatchPlatformIssues = useMemo(() => {
    if (!platforms) return [];
    const enabledSet = new Set(platforms.filter(item => item.enabled).map(item => item.platform));
    return allPlatformValidationIssues.filter(issue => issue.platform === "global" || enabledSet.has(issue.platform));
  }, [allPlatformValidationIssues, platforms]);

  const allDispatchIssues = useMemo(
    () => (scheduleIssue ? [...dispatchPlatformIssues, scheduleIssue] : dispatchPlatformIssues),
    [dispatchPlatformIssues, scheduleIssue],
  );

  const enabledCount = useMemo(
    () => (platforms ? platforms.filter(item => item.enabled).length : 0),
    [platforms],
  );

  const currentCopy = useMemo(
    () => platforms?.find(item => item.platform === activeTab) ?? null,
    [activeTab, platforms],
  );

  const currentSpec = DOMESTIC_PLATFORM_SPECS[activeTab];
  const hasValidDuration = typeof draft?.durationMs === "number" && draft.durationMs > 0;
  const isUntrustedMultiPost = bridge.kind === "multipost" && !bridge.multipostTrusted;

  const currentPlatformIssues = useMemo(
    () => allPlatformValidationIssues.filter(issue => issue.platform === activeTab),
    [activeTab, allPlatformValidationIssues],
  );

  const updatePlatformCopy = useCallback(
    (platform: DomesticVideoPlatform, updater: (prev: SocialPublishPlatformCopy) => SocialPublishPlatformCopy) => {
      editVersionRef.current += 1;
      setActionFeedback(null);
      setActionError(null);
      resetDispatchConfirmation();
      setPlatforms(prev => {
        if (!prev) return prev;
        return toPlatformTuple(prev.map(item => (item.platform === platform ? updater(item) : item)));
      });
    },
    [resetDispatchConfirmation],
  );

  const handleToggleAllPlatforms = () => {
    if (!platforms) return;
    editVersionRef.current += 1;
    setActionFeedback(null);
    setActionError(null);
    resetDispatchConfirmation();
    const allSelected = enabledCount === DOMESTIC_PLATFORM_ORDER.length;
    setPlatforms(
      toPlatformTuple(
        platforms.map(item => ({
          ...item,
          enabled: allSelected ? item.platform === activeTab : true,
        })),
      ),
    );
  };

  const handleSelectOnlyCurrent = () => {
    if (!platforms) return;
    editVersionRef.current += 1;
    setActionFeedback(null);
    setActionError(null);
    resetDispatchConfirmation();
    setPlatforms(
      toPlatformTuple(
        platforms.map(item => ({
          ...item,
          enabled: item.platform === activeTab,
        })),
      ),
    );
  };

  const handleTabListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const currentIndex = DOMESTIC_PLATFORM_ORDER.indexOf(activeTab);
    if (currentIndex < 0) return;
    let nextIndex = -1;
    if (event.key === "ArrowRight") {
      nextIndex = (currentIndex + 1) % DOMESTIC_PLATFORM_ORDER.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (currentIndex - 1 + DOMESTIC_PLATFORM_ORDER.length) % DOMESTIC_PLATFORM_ORDER.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = DOMESTIC_PLATFORM_ORDER.length - 1;
    }
    if (nextIndex >= 0) {
      event.preventDefault();
      const nextPlatform = DOMESTIC_PLATFORM_ORDER[nextIndex]!;
      setActiveTab(nextPlatform);
      setTagDraft("");
      setTagFeedback(null);
      tabButtonRefs.current[nextPlatform]?.focus();
    }
  };

  const commitTagsFromRaw = (raw: string) => {
    if (!currentCopy) return;
    const pieces = raw.split(/[,，#\s]+/);
    const nextTags = [...currentCopy.tags];
    let changed = false;
    const overlongTags: string[] = [];
    const overflowTags: string[] = [];
    const duplicateTags: string[] = [];

    for (const piece of pieces) {
      const cleaned = piece.replace(/[#\r\n\t]/g, "").trim();
      if (!cleaned) continue;
      // 与服务端保持完全一致的标签长度口径：Unicode 码点 <= 20 且 UTF-16 编码单元 <= 24
      if (Array.from(cleaned).length > currentSpec.tagMaxChars || cleaned.length > TAG_MAX_UTF16_UNITS) {
        overlongTags.push(cleaned);
        continue;
      }
      if (nextTags.includes(cleaned)) {
        duplicateTags.push(cleaned);
        continue;
      }
      if (nextTags.length >= currentSpec.maxTags) {
        overflowTags.push(cleaned);
        continue;
      }
      nextTags.push(cleaned);
      changed = true;
    }

    if (changed) {
      updatePlatformCopy(activeTab, prev => ({ ...prev, tags: nextTags }));
    }

    const feedbackParts: string[] = [];
    if (overlongTags.length > 0) {
      feedbackParts.push(
        `单个话题标签最多 ${currentSpec.tagMaxChars} 字（且不超过 ${TAG_MAX_UTF16_UNITS} 个字符编码单元），未添加超长标签：${overlongTags
          .map(tag => `#${sliceChars(tag, 12)}…`)
          .join("、")}`,
      );
    }
    if (overflowTags.length > 0) {
      feedbackParts.push(
        `${currentSpec.label}最多支持 ${currentSpec.maxTags} 个话题标签，已达上限，未添加：${overflowTags
          .map(tag => `#${tag}`)
          .join("、")}`,
      );
    } else if (!changed && duplicateTags.length > 0 && overlongTags.length === 0) {
      feedbackParts.push(`标签已存在：${duplicateTags.map(tag => `#${tag}`).join("、")}`);
    }

    setTagFeedback(feedbackParts.length > 0 ? feedbackParts.join("；") : null);
    if (overlongTags.length > 0 && nextTags.length < currentSpec.maxTags) {
      setTagDraft(overlongTags.join(" "));
    } else {
      setTagDraft("");
    }
  };

  const markCopied = (key: string) => {
    setCopiedKey(key);
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopiedKey(null), 2000);
  };

  const handleCopyBundle = async (
    key: string,
    copy: Pick<SocialPublishPlatformCopy, "title" | "description" | "tags">,
  ) => {
    const ok = await copyTextToClipboard(formatPlatformCopyBundle(copy));
    if (ok) {
      markCopied(key);
    } else {
      setActionError("当前浏览器环境限制自动写入剪贴板，请手动选中文本复制。");
    }
  };

  const handleSaveDraft = async (resetToGenerated = false) => {
    if (!platforms) return;
    const normalizedPlatforms = toPlatformTuple(platforms.map(trimSocialPublishPlatformCopy));

    if (!resetToGenerated) {
      setPlatforms(normalizedPlatforms);
      const freshNow = Date.now();
      setValidationNowMs(freshNow);
      const freshScheduleIssue = scheduleEnabled ? validateScheduledPublishAt(scheduledPublishAt, freshNow) : null;
      const freshDraftIssues = validateSocialPublishPlatforms(normalizedPlatforms, {
        requireAtLeastOneEnabled: false,
        durationMs: draft?.durationMs ?? null,
      });
      const blocking = freshScheduleIssue ? [...freshDraftIssues, freshScheduleIssue] : freshDraftIssues;
      if (blocking.length > 0) {
        const first = blocking[0]!;
        if (first.platform !== "global") setActiveTab(first.platform);
        setActionError(first.message);
        return;
      }
    }

    // F35：记录发起保存时的编辑版本与提交参数；F37：重置初稿使用上一次服务端有效平台配置避免 400
    const saveStartedVersion = editVersionRef.current;
    const submittedMode = effectiveMode;
    const platformsToSubmit = resetToGenerated
      ? (lastValidPlatformsRef.current ?? normalizedPlatforms)
      : normalizedPlatforms;

    setSavingDraft(true);
    setActionError(null);
    setActionFeedback(null);
    try {
      const view = await agentApi.saveSocialPublishDraft(artifactId, revisionId, {
        commandId: agentApi.newCommandId(),
        mode: submittedMode,
        scheduledPublishAt: resetToGenerated ? null : scheduledPublishAt,
        platforms: platformsToSubmit,
        ...(resetToGenerated ? { resetToGenerated: true } : {}),
      });
      if (mountAbortRef.current?.signal.aborted) return;
      const savedTuple = toPlatformTuple(view.draft.platforms);
      lastValidPlatformsRef.current = savedTuple;

      if (!resetToGenerated && editVersionRef.current !== saveStartedVersion) {
        // 保存请求在途期间用户又有新输入，仅更新服务端元数据与基线快照，绝不覆盖新编辑
        const savedScheduleEnabled = Boolean(view.draft.scheduledPublishAt);
        const savedScheduleLocal = view.draft.scheduledPublishAt
          ? isoToBeijingDatetimeLocal(view.draft.scheduledPublishAt)
          : "";
        setDraft(view.draft);
        setDispatches(view.recentDispatches);
        setBaselineSnapshot(
          buildEditableSnapshot(submittedMode, savedScheduleEnabled, savedScheduleLocal, savedTuple),
        );
        setActionFeedback("五平台分发草稿已保存（保存期间的新修改已保留）。");
        return;
      }

      applyView(view, { nextMode: resetToGenerated ? "prefill_review" : submittedMode });
      setTagDraft("");
      setActionFeedback(resetToGenerated ? "已恢复服务端智能初稿。" : "五平台分发草稿已保存。");
    } catch (error) {
      if (mountAbortRef.current?.signal.aborted) return;
      setActionError(error instanceof Error ? error.message : "保存分发草稿失败。");
    } finally {
      if (!mountAbortRef.current?.signal.aborted) {
        setSavingDraft(false);
      }
    }
  };

  const handleRequestMultiPostTrust = async () => {
    setProbingBridge(true);
    setTrustMessage(null);
    setActionError(null);
    try {
      const res = await requestMultiPostTrustDomain();
      if (mountAbortRef.current?.signal.aborted) return false;
      if (res.trusted) {
        setBridge(prev => ({ ...prev, multipostTrusted: true }));
        setTrustMessage("已授权信任当前工作台域名。");
        return true;
      }
      setTrustMessage(res.message ?? "未能完成 MultiPost 域名信任授权。");
      return false;
    } finally {
      if (!mountAbortRef.current?.signal.aborted) {
        setProbingBridge(false);
      }
    }
  };

  const validateForDispatch = (): SaveSocialPublishDraftInput["platforms"] | null => {
    if (!platforms) return null;
    const normalizedPlatforms = toPlatformTuple(platforms.map(trimSocialPublishPlatformCopy));
    setPlatforms(normalizedPlatforms);

    const freshNow = Date.now();
    setValidationNowMs(freshNow);
    const freshScheduleIssue = scheduleEnabled ? validateScheduledPublishAt(scheduledPublishAt, freshNow) : null;
    const enabledSet = new Set(normalizedPlatforms.filter(item => item.enabled).map(item => item.platform));
    const freshPlatformIssues = validateSocialPublishPlatforms(normalizedPlatforms, {
      requireAtLeastOneEnabled: true,
      durationMs: draft?.durationMs ?? null,
    }).filter(issue => issue.platform === "global" || enabledSet.has(issue.platform));
    const blockingIssues = freshScheduleIssue ? [...freshPlatformIssues, freshScheduleIssue] : freshPlatformIssues;
    if (blockingIssues.length > 0) {
      const first = blockingIssues[0]!;
      if (first.platform !== "global") setActiveTab(first.platform);
      setActionError(first.message);
      return null;
    }
    return normalizedPlatforms;
  };

  const executeDispatch = async (preNormalized?: SaveSocialPublishDraftInput["platforms"]) => {
    // 同步单飞锁：彻底阻止同一事件循环内的快速连击发起并发 createSocialPublishDispatch
    if (dispatchInFlightRef.current) return;
    if (!platforms || !confirmExternalPublish || probingBridge || savingDraft) return;
    dispatchInFlightRef.current = true;

    try {
      const normalizedPlatforms = preNormalized ?? validateForDispatch();
      if (!normalizedPlatforms) return;

      if (bridge.kind === "multipost" && !bridge.multipostTrusted) {
        const granted = await handleRequestMultiPostTrust();
        if (!granted) {
          setActionError("当前工作台域名尚未获得 MultiPost 扩展信任，请先授权信任域名后再推送。");
          return;
        }
      }

      const submittedMode = effectiveMode;
      const submittedScheduleEnabled = scheduleEnabled;
      const submittedScheduleLocal = scheduleLocal;
      const payloadKey = JSON.stringify({
        artifactId,
        revisionId,
        mode: submittedMode,
        scheduledPublishAt,
        platforms: normalizedPlatforms,
      });
      const commandId =
        pendingDispatchCommandRef.current?.payloadKey === payloadKey
          ? pendingDispatchCommandRef.current.commandId
          : agentApi.newCommandId();
      pendingDispatchCommandRef.current = { payloadKey, commandId };

      setSubmitting(true);
      setActionError(null);
      setActionFeedback(null);
      setReceiptWarning(null);

      const created = await agentApi.createSocialPublishDispatch(artifactId, revisionId, {
        commandId,
        confirmExternalPublish: true,
        mode: submittedMode,
        scheduledPublishAt,
        platforms: normalizedPlatforms,
      });

      // 投递单创建成功后立即清掉重试令牌，确保后续新投递生成全新的 commandId
      pendingDispatchCommandRef.current = null;
      if (mountAbortRef.current?.signal.aborted) return;

      // F36：用成功提交的规范化载荷更新基线快照，避免投递后立刻关闭抽屉误报未保存更改
      lastValidPlatformsRef.current = normalizedPlatforms;
      setBaselineSnapshot(
        buildEditableSnapshot(submittedMode, submittedScheduleEnabled, submittedScheduleLocal, normalizedPlatforms),
      );

      // 投递成功后强制复位确认勾选与二次确认弹窗，杜绝误点二次外发
      setConfirmExternalPublish(false);
      setAutoSubmitConfirmOpen(false);
      setDispatches(prev => [created, ...prev.filter(item => item.dispatchId !== created.dispatchId)]);

      if (bridge.kind === "frame-extension") {
        extensionHandleRef.current?.detachView();
        reattachedUnsubRef.current?.();
        reattachedUnsubRef.current = null;
        try {
          const handle = await dispatchViaFrameExtension(created, handleTargetProgress, {
            ...(mountAbortRef.current ? { signal: mountAbortRef.current.signal } : {}),
            onReceiptError: handleReceiptError,
          });
          extensionHandleRef.current = handle;
          setActionFeedback(`已向 Frame 国内分发扩展投递 ${created.targets.length} 个平台任务。`);
        } catch (bridgeError) {
          if (bridgeError instanceof FrameExtensionTimeoutError) {
            // F08：握手超时按结果未知处理，保留已创建的投递单与警示横幅
            setReceiptWarning(BRIDGE_TIMEOUT_UNKNOWN_MESSAGE);
            setActionFeedback("投递单已创建，但扩展未及时应答。请先核查扩展弹窗或创作者页，确认未发出后再重试。");
          } else {
            throw bridgeError;
          }
        }
      } else if (bridge.kind === "multipost") {
        const mpResult = await dispatchViaMultiPost(created, handleTargetProgress, {
          ...(mountAbortRef.current ? { signal: mountAbortRef.current.signal } : {}),
          onReceiptError: handleReceiptError,
        });
        if (mpResult.outcome === "timeout_unknown") {
          setReceiptWarning(BRIDGE_TIMEOUT_UNKNOWN_MESSAGE);
          setActionFeedback("投递单已创建，部分平台扩展未及时应答。请先核查创作者标签页，确认未发出后再重试。");
        } else {
          setActionFeedback(`已通过 MultiPost 逐平台发起 ${created.targets.length} 个预填核对请求。`);
        }
      } else {
        setActionFeedback("已生成投递单。当前未连接浏览器扩展，请使用下方各平台的「复制文案」与「打开创作者上传页」完成粘贴。");
      }
    } catch (error) {
      if (mountAbortRef.current?.signal.aborted) return;
      // F30：收到 409 / STALE_REVISION（过期命令回执）时清除旧 commandId 并复位确认勾选，避免用户死循环
      if (
        error instanceof AgentApiError
        && (error.payload.status === 409 || error.payload.code === "STALE_REVISION")
      ) {
        pendingDispatchCommandRef.current = null;
        setConfirmExternalPublish(false);
        setAutoSubmitConfirmOpen(false);
        setActionError("上一次投递命令已过期，已重置确认状态。请重新勾选并确认后创建新的投递单。");
      } else {
        setActionError(error instanceof Error ? error.message : "发起平台分发投递失败。");
      }
    } finally {
      dispatchInFlightRef.current = false;
      if (!mountAbortRef.current?.signal.aborted) {
        setSubmitting(false);
      }
    }
  };

  const handleDispatch = () => {
    if (dispatchInFlightRef.current || submitting || savingDraft || probingBridge || !confirmExternalPublish) return;
    const normalizedPlatforms = validateForDispatch();
    if (!normalizedPlatforms) return;
    if (effectiveMode === "auto_submit") {
      setAutoSubmitConfirmOpen(true);
      return;
    }
    void executeDispatch(normalizedPlatforms);
  };

  const displayTitle = draft?.videoTitle || fallbackTitle || "成片分发";
  const displayVersion = draft?.revisionNumber ?? revisionNumber;
  const isFinalized = draft ? draft.finalized : fallbackFinalized;
  const videoFacts = draft ? formatVideoFacts(draft) : "";
  const latestDispatch = dispatches[0] ?? null;

  const titleTrimmedLen = currentCopy ? countChars(currentCopy.title.trim()) : 0;
  const descTrimmedLen = currentCopy ? countChars(currentCopy.description.trim()) : 0;
  const hasTitleIssue = currentPlatformIssues.some(issue => issue.field === "title");
  const hasDescIssue = currentPlatformIssues.some(issue => issue.field === "description");
  const hasTagsIssue = currentPlatformIssues.some(issue => issue.field === "tags");
  const hasBiliIssue = currentPlatformIssues.some(issue => issue.field === "bilibiliTid");
  const hasPosterIssue = currentPlatformIssues.some(issue => issue.field === "posterAtMs");

  const selectedPlatformLabels = useMemo(
    () =>
      platforms
        ? platforms.filter(item => item.enabled).map(item => DOMESTIC_PLATFORM_SPECS[item.platform].label)
        : [],
    [platforms],
  );

  const scheduleDescribedBy = useMemo(() => {
    const ids: string[] = [];
    if (scheduleEnabled && scheduleBeijingPreview) ids.push(scheduleHintId);
    if (scheduleIssue) ids.push(scheduleErrorId);
    return ids.length > 0 ? ids.join(" ") : undefined;
  }, [scheduleBeijingPreview, scheduleEnabled, scheduleErrorId, scheduleHintId, scheduleIssue]);

  const tagDescribedBy = useMemo(() => {
    const ids: string[] = [];
    if (hasTagsIssue) ids.push(tagErrorId);
    if (tagFeedback) ids.push(tagFeedbackId);
    return ids.length > 0 ? ids.join(" ") : undefined;
  }, [hasTagsIssue, tagErrorId, tagFeedback, tagFeedbackId]);

  const primaryButtonDisabled =
    !confirmExternalPublish
    || enabledCount === 0
    || allDispatchIssues.length > 0
    || isUntrustedMultiPost
    || probingBridge
    || savingDraft
    || submitting;

  const primaryButtonLabel = submitting
    ? "正在推送…"
    : bridge.kind === "none"
      ? "生成投递单并手动打开后台"
      : isUntrustedMultiPost
        ? "请先授权信任域名后推送"
        : `一键推送到 ${enabledCount} 个平台`;

  const drawerNode = (
    <div
      className="frame-social-backdrop"
      onMouseDown={event => {
        if (event.target === event.currentTarget && !submitting) {
          requestClose();
        }
      }}
    >
      <div
        ref={drawerRef}
        className="frame-social-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        tabIndex={-1}
      >
        <header className="frame-social-header">
          <div className="frame-social-header-top">
            <div className="frame-social-title-group">
              <div className="frame-social-title-row">
                <h2 id={headingId}>{displayTitle}</h2>
                <span className="frame-social-version-pill">v{displayVersion}</span>
              </div>
              {videoFacts ? <p className="frame-social-meta-line">{videoFacts}</p> : null}
            </div>
            <button
              ref={closeBtnRef}
              type="button"
              className="frame-social-close-btn"
              aria-label="关闭国内分发面板"
              onClick={requestClose}
              disabled={submitting}
            >
              <X aria-hidden="true" />
            </button>
          </div>

          <div className="frame-social-badges-row">
            {isFinalized ? (
              <span className="frame-social-badge" data-tone="ready">
                <CheckCircle2 aria-hidden="true" />
                已定稿版本
              </span>
            ) : (
              <span className="frame-social-badge" data-tone="amber">
                <AlertTriangle aria-hidden="true" />
                草稿版本 · 尚未定稿入库
              </span>
            )}

            {bridge.kind === "frame-extension" ? (
              <span className="frame-social-badge" data-tone="ready">
                <PlugZap aria-hidden="true" />
                已连接 Frame 国内分发扩展{bridge.version ? ` v${bridge.version}` : ""}
              </span>
            ) : bridge.kind === "multipost" ? (
              <span className="frame-social-badge" data-tone={bridge.multipostTrusted ? "ready" : "amber"}>
                <PlugZap aria-hidden="true" />
                已连接 MultiPost{bridge.multipostTrusted ? "" : "（待信任当前域名）"}
              </span>
            ) : (
              <button
                type="button"
                className="frame-social-badge"
                data-tone="amber"
                aria-expanded={guideExpanded}
                onClick={() => setGuideExpanded(v => !v)}
              >
                <AlertTriangle aria-hidden="true" />
                未检测到扩展 · {guideExpanded ? "收起说明" : "安装说明"}
              </button>
            )}

            {isUntrustedMultiPost ? (
              <button
                type="button"
                className="frame-social-ghost-btn"
                onClick={() => void handleRequestMultiPostTrust()}
                disabled={probingBridge}
              >
                授权信任当前域名
              </button>
            ) : null}

            <button
              type="button"
              className="frame-social-ghost-btn"
              onClick={() => void runBridgeProbe()}
              disabled={probingBridge}
            >
              <RefreshCw aria-hidden="true" />
              {probingBridge ? "检测中…" : "重新检测"}
            </button>
          </div>

          {trustMessage ? <p className="frame-social-meta-line" role="status">{trustMessage}</p> : null}

          {bridge.kind === "none" && guideExpanded ? (
            <div className="frame-social-bridge-guide">
              <p>
                1. 打开浏览器 <code>chrome://extensions</code> 开启「开发者模式」，点击「加载已解压的扩展程序」选择本仓库{" "}
                <code>extensions/frame-cn-publisher</code> 即可本机一键自动上传与填表。
              </p>
              <p>2. 未装扩展时，也可直接在下方复制各平台合规文案并打开创作者上传页粘贴发布。</p>
            </div>
          ) : null}
        </header>

        <div className="frame-social-body">
          {loading ? (
            <div className="frame-social-state-box" role="status">
              <span>正在读取五平台分发草稿…</span>
            </div>
          ) : loadError || !draft || !platforms || !currentCopy ? (
            <div className="frame-social-state-box" role="alert">
              <p className="frame-social-error-text">{loadError ?? "未能读取分发草稿。"}</p>
              <button type="button" className="frame-social-ghost-btn" onClick={() => void loadView()}>
                <RefreshCw aria-hidden="true" />
                重试读取
              </button>
            </div>
          ) : (
            <>
              {/* 顶部全局控制条 */}
              <section className="frame-social-section" aria-label="全局分发设置">
                <div className="frame-social-section-head">
                  <span className="frame-social-section-label">
                    目标平台（已选 {enabledCount} / {DOMESTIC_PLATFORM_ORDER.length}）
                  </span>
                  <div className="frame-social-inline-actions">
                    <button type="button" className="frame-social-ghost-btn" onClick={handleToggleAllPlatforms}>
                      {enabledCount === DOMESTIC_PLATFORM_ORDER.length ? "仅保留当前" : "全选五平台"}
                    </button>
                    {enabledCount > 1 && enabledCount < DOMESTIC_PLATFORM_ORDER.length ? (
                      <button type="button" className="frame-social-ghost-btn" onClick={handleSelectOnlyCurrent}>
                        仅选{currentSpec.shortLabel}
                      </button>
                    ) : null}
                  </div>
                </div>

                <div className="frame-social-platform-pills" role="group" aria-label="目标平台勾选">
                  {platforms.map(item => {
                    const spec = DOMESTIC_PLATFORM_SPECS[item.platform];
                    return (
                      <label
                        key={item.platform}
                        className="frame-social-platform-pill"
                        data-enabled={item.enabled ? "true" : "false"}
                      >
                        <input
                          type="checkbox"
                          checked={item.enabled}
                          onChange={event => {
                            const nextEnabled = event.target.checked;
                            updatePlatformCopy(item.platform, prev => ({ ...prev, enabled: nextEnabled }));
                            if (nextEnabled) setActiveTab(item.platform);
                          }}
                        />
                        <span>{spec.shortLabel}</span>
                      </label>
                    );
                  })}
                </div>

                <div className="frame-social-mode-grid" role="radiogroup" aria-label="投递动作模式">
                  <label
                    className="frame-social-mode-option"
                    data-selected={effectiveMode === "prefill_review" ? "true" : "false"}
                  >
                    <input
                      type="radio"
                      name="social-publish-mode"
                      value="prefill_review"
                      checked={effectiveMode === "prefill_review"}
                      onChange={() => {
                        editVersionRef.current += 1;
                        setMode("prefill_review");
                        resetDispatchConfirmation();
                      }}
                    />
                    <span>
                      <strong>预填后由我核对点击发布（推荐）</strong>
                      <small>自动填入视频、封面、标题与话题，停在发布按钮前由你最终过目</small>
                    </span>
                  </label>
                  <label
                    className="frame-social-mode-option"
                    data-selected={effectiveMode === "auto_submit" ? "true" : "false"}
                  >
                    <input
                      type="radio"
                      name="social-publish-mode"
                      value="auto_submit"
                      checked={effectiveMode === "auto_submit"}
                      disabled={!autoSubmitSupported}
                      onChange={() => {
                        if (!autoSubmitSupported) return;
                        editVersionRef.current += 1;
                        setMode("auto_submit");
                        resetDispatchConfirmation();
                      }}
                    />
                    <span>
                      <strong>上传填妥后自动点击发布</strong>
                      <small>
                        {autoSubmitSupported
                          ? "视频上传与表单校验通过后，经扩展弹窗确认再尝试触发发布按钮"
                          : bridge.kind === "multipost"
                            ? "MultiPost 桥接仅支持预填后人工核对，不会弹出扩展自动发布确认"
                            : bridge.kind === "frame-extension"
                              ? "当前 Frame 扩展缺少独立确认与权威投递能力，仅支持预填后人工核对"
                              : "需连接支持独立确认弹窗的 Frame 扩展后才能启用自动发布"}
                      </small>
                    </span>
                  </label>
                </div>

                <div className="frame-social-schedule-row">
                  <label className="frame-social-checkbox-label">
                    <input
                      type="checkbox"
                      checked={scheduleEnabled}
                      onChange={event => {
                        const checked = event.target.checked;
                        editVersionRef.current += 1;
                        setActionError(null);
                        setValidationNowMs(Date.now());
                        setScheduleEnabled(checked);
                        resetDispatchConfirmation();
                        if (checked && !scheduleLocal) {
                          setScheduleLocal(defaultPlusThreeHoursBeijing());
                        }
                      }}
                    />
                    <span>官方定时发布（2 小时 ~ 14 天）</span>
                  </label>
                  {scheduleEnabled ? (
                    <div className="frame-social-schedule-input-wrap">
                      <label htmlFor={scheduleInputId} className="frame-social-schedule-label">
                        定时发布时间（北京时间 UTC+8）
                      </label>
                      <input
                        id={scheduleInputId}
                        type="datetime-local"
                        className="frame-social-datetime-input"
                        aria-invalid={scheduleIssue ? "true" : "false"}
                        aria-describedby={scheduleDescribedBy}
                        value={scheduleLocal}
                        onChange={event => {
                          editVersionRef.current += 1;
                          setActionError(null);
                          setValidationNowMs(Date.now());
                          setScheduleLocal(event.target.value);
                          resetDispatchConfirmation();
                        }}
                      />
                    </div>
                  ) : null}
                </div>

                {scheduleEnabled && scheduleBeijingPreview ? (
                  <p id={scheduleHintId} className="frame-social-beijing-hint">
                    北京时间（UTC+8）：{scheduleBeijingPreview}
                  </p>
                ) : null}

                {scheduleIssue ? (
                  <p id={scheduleErrorId} className="frame-social-error-text" role="alert">
                    {scheduleIssue.message}
                  </p>
                ) : null}

                {bridge.kind === "multipost" && effectiveMode === "prefill_review" && scheduleEnabled ? (
                  <p className="frame-social-amber-note">
                    兼容说明：原版 MultiPost 传入定时时间会强制触发自动点击发布；MultiPost 桥接仅支持「预填核对」模式且不会传入定时参数，请在后台核对时手动勾选定时时间。
                  </p>
                ) : null}
              </section>

              {/* 五平台切换 Tab（支持 ArrowLeft / ArrowRight 键盘导航与完整 ARIA 绑定） */}
              <div
                className="frame-social-tabs"
                role="tablist"
                aria-label="平台文案编辑页签"
                onKeyDown={handleTabListKeyDown}
              >
                {platforms.map(item => {
                  const spec = DOMESTIC_PLATFORM_SPECS[item.platform];
                  const hasIssue = dispatchPlatformIssues.some(issue => issue.platform === item.platform);
                  const selected = activeTab === item.platform;
                  const tabId = `${tabsBaseId}-tab-${item.platform}`;
                  const panelId = `${tabsBaseId}-panel-${item.platform}`;
                  return (
                    <button
                      key={item.platform}
                      ref={el => {
                        tabButtonRefs.current[item.platform] = el;
                      }}
                      id={tabId}
                      type="button"
                      role="tab"
                      className="frame-social-tab"
                      aria-selected={selected}
                      aria-controls={panelId}
                      tabIndex={selected ? 0 : -1}
                      data-enabled={item.enabled ? "true" : "false"}
                      data-invalid={hasIssue ? "true" : "false"}
                      onClick={() => {
                        setActiveTab(item.platform);
                        setTagDraft("");
                        setTagFeedback(null);
                      }}
                    >
                      <span>{spec.label}</span>
                      {item.enabled ? <span className="frame-social-tab-check" aria-hidden="true">●</span> : null}
                      {hasIssue ? (
                        <span
                          className="frame-social-tab-dot"
                          title={`${spec.label}存在待修正校验项`}
                          aria-label={`${spec.label}存在待修正项`}
                        />
                      ) : null}
                    </button>
                  );
                })}
              </div>

              {/* 中部单平台专属编辑区 */}
              <section
                id={`${tabsBaseId}-panel-${activeTab}`}
                className="frame-social-editor"
                role="tabpanel"
                aria-labelledby={`${tabsBaseId}-tab-${activeTab}`}
              >
                <div className="frame-social-platform-banner">
                  <span>
                    {currentSpec.helperHint}（推荐封面 {currentSpec.preferredCoverRatio}）
                  </span>
                  <div className="frame-social-inline-actions">
                    {!currentCopy.enabled ? (
                      <button
                        type="button"
                        className="frame-social-ghost-btn"
                        onClick={() => updatePlatformCopy(activeTab, prev => ({ ...prev, enabled: true }))}
                      >
                        启用{currentSpec.shortLabel}推送
                      </button>
                    ) : null}
                    <a
                      className="frame-social-ext-link"
                      href={currentSpec.creatorUploadUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      打开创作者上传页
                      <ExternalLink aria-hidden="true" />
                    </a>
                  </div>
                </div>

                {/* 标题 */}
                <div className="frame-social-field">
                  <div className="frame-social-field-head">
                    <label htmlFor={titleInputId}>{currentSpec.label}标题</label>
                    <div className="frame-social-inline-actions">
                      {activeTab === "weixin_channels" ? (
                        <button
                          type="button"
                          className="frame-social-ghost-btn"
                          onClick={() =>
                            updatePlatformCopy("weixin_channels", prev => ({
                              ...prev,
                              title: normalizeWeixinChannelsShortTitle(prev.title || draft.videoTitle),
                            }))
                          }
                        >
                          <Sparkles aria-hidden="true" />
                          一键整形为 6–16 字合规短标题
                        </button>
                      ) : null}
                      <output
                        className="frame-social-char-counter"
                        data-invalid={
                          hasTitleIssue || titleTrimmedLen > currentSpec.titleMaxChars ? "true" : "false"
                        }
                      >
                        {titleTrimmedLen} / {currentSpec.titleMaxChars}
                      </output>
                    </div>
                  </div>
                  <input
                    id={titleInputId}
                    type="text"
                    className="frame-social-input"
                    aria-invalid={hasTitleIssue ? "true" : "false"}
                    aria-describedby={hasTitleIssue ? titleErrorId : undefined}
                    value={currentCopy.title}
                    placeholder={
                      activeTab === "weixin_channels"
                        ? "输入 6–16 字短标题（支持中英文、数字、空格与书名号《》）"
                        : `输入${currentSpec.label}标题`
                    }
                    onChange={event =>
                      updatePlatformCopy(activeTab, prev => ({ ...prev, title: event.target.value }))
                    }
                  />
                  {hasTitleIssue ? (
                    <div id={titleErrorId}>
                      {currentPlatformIssues
                        .filter(issue => issue.field === "title")
                        .map(issue => (
                          <p key={issue.message} className="frame-social-error-text">
                            {issue.message}
                          </p>
                        ))}
                    </div>
                  ) : null}
                </div>

                {/* 正文描述 */}
                <div className="frame-social-field">
                  <div className="frame-social-field-head">
                    <label htmlFor={descInputId}>{currentSpec.label}正文描述</label>
                    <output
                      className="frame-social-char-counter"
                      data-invalid={
                        hasDescIssue || descTrimmedLen > currentSpec.descriptionMaxChars ? "true" : "false"
                      }
                    >
                      {descTrimmedLen} / {currentSpec.descriptionMaxChars}
                    </output>
                  </div>
                  <textarea
                    id={descInputId}
                    className="frame-social-textarea"
                    aria-invalid={hasDescIssue ? "true" : "false"}
                    aria-describedby={hasDescIssue ? descErrorId : undefined}
                    value={currentCopy.description}
                    placeholder={
                      activeTab === "bilibili"
                        ? "输入视频简介（支持 00:00 时间轴章节跳转）"
                        : `输入${currentSpec.label}作品描述`
                    }
                    onChange={event =>
                      updatePlatformCopy(activeTab, prev => ({ ...prev, description: event.target.value }))
                    }
                  />
                  {hasDescIssue ? (
                    <div id={descErrorId}>
                      {currentPlatformIssues
                        .filter(issue => issue.field === "description")
                        .map(issue => (
                          <p key={issue.message} className="frame-social-error-text">
                            {issue.message}
                          </p>
                        ))}
                    </div>
                  ) : null}
                </div>

                {/* 话题标签芯片编辑 */}
                <div className="frame-social-field">
                  <div className="frame-social-field-head">
                    <label htmlFor={tagInputId}>话题标签</label>
                    <output className="frame-social-char-counter" data-invalid={hasTagsIssue ? "true" : "false"}>
                      {currentCopy.tags.length} / {currentSpec.maxTags}
                    </output>
                  </div>
                  {currentCopy.tags.length > 0 ? (
                    <div className="frame-social-tags-wrap">
                      {currentCopy.tags.map(tag => (
                        <span key={tag} className="frame-social-tag-chip">
                          <span>#{tag}</span>
                          <button
                            type="button"
                            aria-label={`移除标签 ${tag}`}
                            onClick={() => {
                              setTagFeedback(null);
                              updatePlatformCopy(activeTab, prev => ({
                                ...prev,
                                tags: prev.tags.filter(t => t !== tag),
                              }));
                            }}
                          >
                            ×
                          </button>
                        </span>
                      ))}
                    </div>
                  ) : null}
                  <div className="frame-social-tag-input-row">
                    <input
                      id={tagInputId}
                      type="text"
                      className="frame-social-input"
                      aria-label="添加话题标签"
                      aria-invalid={hasTagsIssue || Boolean(tagFeedback) ? "true" : "false"}
                      aria-describedby={tagDescribedBy}
                      value={tagDraft}
                      placeholder={
                        currentCopy.tags.length >= currentSpec.maxTags
                          ? `已达 ${currentSpec.maxTags} 个话题上限（移除后可继续添加）`
                          : "输入话题按回车或逗号添加（支持 # 与空格分隔）"
                      }
                      onCompositionStart={() => {
                        tagComposingRef.current = true;
                      }}
                      onCompositionEnd={() => {
                        tagComposingRef.current = false;
                      }}
                      onPaste={event => {
                        const pasted = event.clipboardData?.getData("text") ?? "";
                        if (/[,，#\s]/.test(pasted)) {
                          event.preventDefault();
                          commitTagsFromRaw(`${tagDraft} ${pasted}`);
                        }
                      }}
                      onChange={event => {
                        const val = event.target.value;
                        setTagFeedback(null);
                        const nativeIsComposing = Boolean(
                          (event.nativeEvent as InputEvent | undefined)?.isComposing,
                        );
                        if (!nativeIsComposing && !tagComposingRef.current && /[,，\r\n]/.test(val)) {
                          commitTagsFromRaw(val);
                        } else {
                          setTagDraft(val);
                        }
                      }}
                      onKeyDown={event => {
                        if (event.key === "Enter") {
                          if (event.nativeEvent.isComposing || event.keyCode === 229 || tagComposingRef.current) {
                            return;
                          }
                          event.preventDefault();
                          commitTagsFromRaw(tagDraft);
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="frame-social-ghost-btn"
                      disabled={!tagDraft.trim()}
                      onClick={() => commitTagsFromRaw(tagDraft)}
                    >
                      添加
                    </button>
                  </div>
                  {tagFeedback ? (
                    <p id={tagFeedbackId} className="frame-social-error-text" role="status">
                      {tagFeedback}
                    </p>
                  ) : null}
                  {hasTagsIssue ? (
                    <div id={tagErrorId}>
                      {currentPlatformIssues
                        .filter(issue => issue.field === "tags")
                        .map(issue => (
                          <p key={issue.message} className="frame-social-error-text">
                            {issue.message}
                          </p>
                        ))}
                    </div>
                  ) : null}
                </div>

                {/* B站专属分区 */}
                {activeTab === "bilibili" ? (
                  <div className="frame-social-field">
                    <div className="frame-social-field-head">
                      <label htmlFor={biliSelectId}>B站投稿分区</label>
                    </div>
                    <select
                      id={biliSelectId}
                      className="frame-social-select"
                      aria-invalid={hasBiliIssue ? "true" : "false"}
                      aria-describedby={hasBiliIssue ? biliErrorId : undefined}
                      value={currentCopy.bilibiliTid ?? ""}
                      onChange={event => {
                        const val = event.target.value;
                        updatePlatformCopy("bilibili", prev => ({
                          ...prev,
                          bilibiliTid: val ? Number(val) : null,
                        }));
                      }}
                    >
                      <option value="">请选择投稿分区</option>
                      {BILIBILI_CATEGORIES.map(cat => (
                        <option key={cat.tid} value={cat.tid}>
                          {cat.label}
                        </option>
                      ))}
                    </select>
                    {hasBiliIssue ? (
                      <div id={biliErrorId}>
                        {currentPlatformIssues
                          .filter(issue => issue.field === "bilibiliTid")
                          .map(issue => (
                            <p key={issue.message} className="frame-social-error-text">
                              {issue.message}
                            </p>
                          ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {/* 原创声明 + 封面关键帧时刻 */}
                <div className="frame-social-cover-row">
                  <div className="frame-social-cover-controls">
                    <label className="frame-social-checkbox-label">
                      <input
                        type="checkbox"
                        checked={currentCopy.declareOriginal}
                        onChange={event =>
                          updatePlatformCopy(activeTab, prev => ({
                            ...prev,
                            declareOriginal: event.target.checked,
                          }))
                        }
                      />
                      <span>声明原创 / 自制作品</span>
                    </label>

                    <div className="frame-social-cover-mode">
                      <span className="frame-social-field-title">封面关键帧：</span>
                      <button
                        type="button"
                        className="frame-social-ghost-btn"
                        aria-pressed={currentCopy.posterAtMs === null}
                        onClick={() => updatePlatformCopy(activeTab, prev => ({ ...prev, posterAtMs: null }))}
                      >
                        默认封面
                      </button>
                      <button
                        type="button"
                        className="frame-social-ghost-btn"
                        disabled={!hasValidDuration}
                        aria-pressed={hasValidDuration && currentCopy.posterAtMs !== null}
                        onClick={() => {
                          if (!hasValidDuration) return;
                          updatePlatformCopy(activeTab, prev => ({
                            ...prev,
                            posterAtMs:
                              prev.posterAtMs !== null
                                ? prev.posterAtMs
                                : draft.durationMs && draft.durationMs > 1000
                                  ? 1000
                                  : 0,
                          }));
                        }}
                      >
                        自定义秒数
                      </button>
                      {hasValidDuration && currentCopy.posterAtMs !== null ? (
                        <input
                          type="number"
                          min={0}
                          step={0.5}
                          className="frame-social-seconds-input"
                          aria-label="封面关键帧秒数"
                          aria-invalid={hasPosterIssue ? "true" : "false"}
                          aria-describedby={hasPosterIssue ? posterErrorId : undefined}
                          value={Number((currentCopy.posterAtMs / 1000).toFixed(2))}
                          onChange={event => {
                            const raw = event.target.value;
                            const sec = raw === "" ? 0 : Number(raw);
                            const nextMs = Number.isFinite(sec) ? Math.round(sec * 1000) : -1;
                            updatePlatformCopy(activeTab, prev => ({ ...prev, posterAtMs: nextMs }));
                          }}
                        />
                      ) : null}
                    </div>
                    {!hasValidDuration ? (
                      <p className="frame-social-meta-line">当前成片无可用时长信息，使用默认首帧封面</p>
                    ) : currentCopy.posterAtMs === null ? (
                      <p className="frame-social-meta-line">
                        未指定秒数时沿用平台智能推荐封面；切换「自定义秒数」可抽取 1080p 高清帧注入
                      </p>
                    ) : null}
                    {hasPosterIssue ? (
                      <div id={posterErrorId}>
                        {currentPlatformIssues
                          .filter(issue => issue.field === "posterAtMs")
                          .map(issue => (
                            <p key={issue.message} className="frame-social-error-text">
                              {issue.message}
                            </p>
                          ))}
                      </div>
                    ) : null}
                  </div>

                  <div className="frame-social-poster-preview" data-ratio={currentSpec.preferredCoverRatio}>
                    <img
                      src={`/api/agent/v1/blobs/${encodeURIComponent(draft.blobId)}/poster${
                        hasValidDuration && currentCopy.posterAtMs !== null && currentCopy.posterAtMs >= 0
                          ? `?atMs=${currentCopy.posterAtMs}`
                          : ""
                      }`}
                      alt={`${currentSpec.label}封面预览`}
                    />
                  </div>
                </div>

                {/* 编辑区底部辅助动作 */}
                <div className="frame-social-editor-footer">
                  <div className="frame-social-inline-actions">
                    <button
                      type="button"
                      className="frame-social-ghost-btn"
                      disabled={savingDraft || submitting}
                      onClick={() => void handleSaveDraft(false)}
                    >
                      <Save aria-hidden="true" />
                      {savingDraft ? "保存中…" : "保存草稿"}
                    </button>
                    <button
                      type="button"
                      className="frame-social-ghost-btn"
                      disabled={savingDraft || submitting}
                      onClick={() => void handleSaveDraft(true)}
                    >
                      <RotateCcw aria-hidden="true" />
                      恢复智能初稿
                    </button>
                    <button
                      type="button"
                      className="frame-social-ghost-btn"
                      onClick={() => void handleCopyBundle(`editor-${activeTab}`, currentCopy)}
                    >
                      <Copy aria-hidden="true" />
                      {copiedKey === `editor-${activeTab}` ? "已复制完整文案" : "一键复制本平台完整文案"}
                    </button>
                  </div>
                </div>
              </section>

              {/* 投递执行与最近投递记录区 */}
              {latestDispatch ? (
                <section className="frame-social-dispatches" aria-label="投递执行与状态">
                  <div className="frame-social-section-head">
                    <span className="frame-social-section-label">
                      最近投递执行（{latestDispatch.targets.length} 个平台）
                    </span>
                    <span className="frame-social-meta-line">
                      {latestDispatch.mode === "auto_submit" ? "自动发布模式" : "预填核对模式"}
                    </span>
                  </div>
                  <ul className="frame-social-target-list">
                    {latestDispatch.targets.map(target => {
                      const spec = DOMESTIC_PLATFORM_SPECS[target.platform];
                      const statusMeta = TARGET_STATUS_META[target.status];
                      const copyKey = `dispatch-${latestDispatch.dispatchId}-${target.platform}`;
                      return (
                        <li key={target.platform} className="frame-social-target-row">
                          <div className="frame-social-target-top">
                            <span className="frame-social-target-name">
                              <span>{spec.label}</span>
                              <span
                                className="frame-social-badge"
                                data-tone={statusMeta.tone === "neutral" ? undefined : statusMeta.tone}
                              >
                                {statusMeta.label}
                              </span>
                            </span>
                            <div className="frame-social-inline-actions">
                              <button
                                type="button"
                                className="frame-social-ghost-btn"
                                onClick={() => void handleCopyBundle(copyKey, target)}
                              >
                                <Copy aria-hidden="true" />
                                {copiedKey === copyKey ? "已复制" : "复制标题+正文+#话题"}
                              </button>
                              <a
                                className="frame-social-ext-link"
                                href={target.creatorUploadUrl || spec.creatorUploadUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                              >
                                打开创作者上传页
                                <ExternalLink aria-hidden="true" />
                              </a>
                            </div>
                          </div>
                          {target.note ? <p className="frame-social-target-note">{target.note}</p> : null}
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ) : null}
            </>
          )}
        </div>

        {/* 底部确认外发栏（严格遵守 Frame 显式授权原则） */}
        {!loading && draft && platforms ? (
          <footer className="frame-social-footer">
            <p className="frame-social-scope-statement">
              将把 v{displayVersion} 成片与所选 {enabledCount} 个平台文案发送至你本机已登录的创作者后台（不产生模型/云端费用）
            </p>

            {isUntrustedMultiPost ? (
              <div className="frame-social-inline-actions" role="status">
                <p className="frame-social-amber-note">
                  当前域名尚未在 MultiPost 扩展中获信任，请先点击「授权信任当前域名」后再执行一键推送。
                </p>
              </div>
            ) : null}

            {receiptWarning ? (
              <div className="frame-social-warning-banner" role="status">
                <p>{receiptWarning}</p>
                <button
                  type="button"
                  className="frame-social-ghost-btn"
                  onClick={() => setReceiptWarning(null)}
                >
                  知道了
                </button>
              </div>
            ) : null}

            {closeConfirmOpen ? (
              <div className="frame-social-confirm-panel" role="alertdialog" aria-label="未保存更改确认">
                <p className="frame-social-confirm-title">当前有尚未保存的分发文案或设置更改，确定关闭吗？</p>
                <div className="frame-social-inline-actions">
                  <button
                    type="button"
                    className="frame-social-ghost-btn"
                    onClick={() => setCloseConfirmOpen(false)}
                  >
                    继续编辑
                  </button>
                  <button
                    type="button"
                    className="frame-social-danger-btn"
                    onClick={() => {
                      setCloseConfirmOpen(false);
                      onCloseRef.current();
                    }}
                  >
                    放弃更改并关闭
                  </button>
                </div>
              </div>
            ) : null}

            {autoSubmitConfirmOpen ? (
              <div
                className="frame-social-confirm-panel"
                data-tone="danger"
                role="alertdialog"
                aria-label="自动发布二次确认"
              >
                <p className="frame-social-confirm-title">高风险二次确认：即将进入扩展自动发布流程</p>
                <p className="frame-social-confirm-meta">
                  目标平台（{selectedPlatformLabels.length} 个）：{selectedPlatformLabels.join("、")}
                </p>
                <p className="frame-social-confirm-meta">
                  发布时机：
                  {scheduleEnabled && scheduleBeijingPreview
                    ? `定时发布（北京时间 UTC+8 ${scheduleBeijingPreview}）`
                    : "立即公开发布"}
                </p>
                <p className="frame-social-meta-line">
                  扩展将打开各创作者后台页面，并在扩展弹窗二次确认后尝试点击发布；视频一旦发布无法撤回。
                </p>
                <div className="frame-social-inline-actions">
                  <button
                    type="button"
                    className="frame-social-ghost-btn"
                    disabled={submitting}
                    onClick={() => setAutoSubmitConfirmOpen(false)}
                  >
                    返回修改
                  </button>
                  <button
                    type="button"
                    className="frame-social-danger-btn"
                    disabled={primaryButtonDisabled}
                    onClick={() => void executeDispatch()}
                  >
                    确认进入扩展自动发布
                  </button>
                </div>
              </div>
            ) : null}

            {effectiveMode === "auto_submit" ? (
              <label className="frame-social-confirm-danger">
                <input
                  type="checkbox"
                  checked={confirmExternalPublish}
                  onChange={event => {
                    const checked = event.target.checked;
                    setConfirmExternalPublish(checked);
                    if (!checked) setAutoSubmitConfirmOpen(false);
                  }}
                />
                <span>
                  高风险自动发布确认：将打开所选创作者页面，并在浏览器扩展弹窗确认后尝试自动点击发布；一旦公开发布将无法撤回，我已核对全部文案、定时设置与目标账号
                </span>
              </label>
            ) : (
              <label className="frame-social-checkbox-label">
                <input
                  type="checkbox"
                  checked={confirmExternalPublish}
                  onChange={event => setConfirmExternalPublish(event.target.checked)}
                />
                <span>我已核对文案与目标账号，确认将本版成片外发至所选创作者后台</span>
              </label>
            )}

            {(() => {
              const isDuplicateVisibleFieldError = Boolean(
                actionError
                && (actionError === scheduleIssue?.message
                  || currentPlatformIssues.some(issue => issue.message === actionError)),
              );
              const offscreenIssue = allDispatchIssues.find(
                issue => issue.platform !== activeTab && issue.field !== "scheduledPublishAt",
              );
              if (actionError && !isDuplicateVisibleFieldError) {
                return (
                  <p className="frame-social-error-text" role="alert">
                    {actionError}
                  </p>
                );
              }
              if (offscreenIssue) {
                return (
                  <div className="frame-social-inline-actions" role="status">
                    <p className="frame-social-error-text">待修正：{offscreenIssue.message}</p>
                    {offscreenIssue.platform !== "global" ? (
                      <button
                        type="button"
                        className="frame-social-ghost-btn"
                        onClick={() => {
                          if (offscreenIssue.platform !== "global") {
                            setActiveTab(offscreenIssue.platform);
                          }
                        }}
                      >
                        前往{DOMESTIC_PLATFORM_SPECS[offscreenIssue.platform].shortLabel}修正
                      </button>
                    ) : null}
                  </div>
                );
              }
              return null;
            })()}

            {actionFeedback ? (
              <p className="frame-social-feedback-text" role="status">
                {actionFeedback}
              </p>
            ) : null}

            <div className="frame-social-footer-actions">
              <button type="button" className="frame-social-ghost-btn" onClick={requestClose} disabled={submitting}>
                取消
              </button>
              <button
                type="button"
                className="frame-social-primary-btn"
                disabled={primaryButtonDisabled || autoSubmitConfirmOpen}
                onClick={handleDispatch}
              >
                <Send aria-hidden="true" />
                {primaryButtonLabel}
              </button>
            </div>
          </footer>
        ) : null}
      </div>
    </div>
  );

  if (typeof document === "undefined" || !document.body) {
    return drawerNode;
  }
  return createPortal(drawerNode, document.body);
}
