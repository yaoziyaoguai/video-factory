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
  sanitizeTopicTag,
  trimSocialPublishPlatformCopy,
  validateScheduledPublishAt,
  validateSocialPublishPlatforms,
} from "../../shared/agent/social-publish-rules.js";
import { agentApi } from "./api.js";
import {
  attachDispatchViewSubscriber,
  copyTextToClipboard,
  detectPublishBridge,
  dispatchViaFrameExtension,
  dispatchViaMultiPost,
  formatPlatformCopyBundle,
  requestMultiPostTrustDomain,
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

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function isoToDatetimeLocal(iso: string | null): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function datetimeLocalToIso(localValue: string): string | null {
  const trimmed = localValue.trim();
  if (!trimmed) return "invalid";
  const ms = new Date(trimmed).getTime();
  if (!Number.isFinite(ms)) return "invalid";
  return new Date(ms).toISOString();
}

function defaultPlusThreeHoursLocal(nowMs = Date.now()): string {
  const target = new Date(nowMs + 3 * 60 * 60 * 1000);
  target.setSeconds(0, 0);
  return isoToDatetimeLocal(target.toISOString());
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
  const titleInputId = useId();
  const descInputId = useId();
  const tagInputId = useId();
  const biliSelectId = useId();

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<SocialPublishDraft | null>(null);
  const [platforms, setPlatforms] = useState<SaveSocialPublishDraftInput["platforms"] | null>(null);
  const [mode, setMode] = useState<SocialPublishMode>("prefill_review");
  const [scheduleEnabled, setScheduleEnabled] = useState(false);
  const [scheduleLocal, setScheduleLocal] = useState("");
  const [validationNowMs, setValidationNowMs] = useState(() => Date.now());
  const [activeTab, setActiveTab] = useState<DomesticVideoPlatform>("douyin");
  const [tagDraft, setTagDraft] = useState("");
  const [dispatches, setDispatches] = useState<SocialPublishDispatch[]>([]);

  const [bridge, setBridge] = useState<PublishBridgeDetection>({
    kind: "none",
    version: null,
    capabilities: [],
    multipostTrusted: false,
  });
  const [probingBridge, setProbingBridge] = useState(false);
  const [guideExpanded, setGuideExpanded] = useState(false);
  const [trustMessage, setTrustMessage] = useState<string | null>(null);

  const [confirmExternalPublish, setConfirmExternalPublish] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const drawerRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const tabButtonRefs = useRef<Partial<Record<DomesticVideoPlatform, HTMLButtonElement | null>>>({});
  const mountAbortRef = useRef<AbortController | null>(null);
  const loadAbortRef = useRef<AbortController | null>(null);
  const extensionHandleRef = useRef<FrameExtensionDispatchHandle | null>(null);
  const reattachedUnsubRef = useRef<(() => void) | null>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const submittingRef = useRef(submitting);
  submittingRef.current = submitting;

  const handleReceiptError = useCallback((platform: DomesticVideoPlatform, error: unknown) => {
    if (mountAbortRef.current?.signal.aborted) return;
    const spec = DOMESTIC_PLATFORM_SPECS[platform];
    const reason = error instanceof Error ? error.message : "网络或服务暂时异常";
    setActionError(`${spec.label}状态回执保存失败：${reason}`);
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
        if (submittingRef.current) return;
        event.preventDefault();
        event.stopPropagation();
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
    (view: { draft: SocialPublishDraft; recentDispatches: SocialPublishDispatch[] }) => {
      const hasDuration = typeof view.draft.durationMs === "number" && view.draft.durationMs > 0;
      const sanitizedPlatforms = view.draft.platforms.map(item =>
        !hasDuration && item.posterAtMs !== null ? { ...item, posterAtMs: null } : item,
      );
      const tuple = toPlatformTuple(sanitizedPlatforms);
      setDraft(view.draft);
      setPlatforms(tuple);
      setMode(view.draft.mode);
      if (view.draft.scheduledPublishAt) {
        setScheduleEnabled(true);
        setScheduleLocal(isoToDatetimeLocal(view.draft.scheduledPublishAt));
      } else {
        setScheduleEnabled(false);
        setScheduleLocal("");
      }
      setValidationNowMs(Date.now());
      setDispatches(view.recentDispatches);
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
    return datetimeLocalToIso(scheduleLocal);
  }, [scheduleEnabled, scheduleLocal]);

  const scheduleBeijingPreview = useMemo<string | null>(() => {
    if (!scheduleEnabled || !scheduledPublishAt) return null;
    return formatBeijingDateTime(scheduledPublishAt);
  }, [scheduleEnabled, scheduledPublishAt]);

  const scheduleIssue = useMemo(() => {
    if (!scheduleEnabled) return null;
    return validateScheduledPublishAt(scheduledPublishAt, validationNowMs);
  }, [scheduleEnabled, scheduledPublishAt, validationNowMs]);

  const draftPlatformIssues = useMemo(() => {
    if (!platforms) return [];
    return validateSocialPublishPlatforms(platforms, {
      requireAtLeastOneEnabled: false,
      durationMs: draft?.durationMs ?? null,
    });
  }, [draft?.durationMs, platforms]);

  const dispatchPlatformIssues = useMemo(() => {
    if (!platforms) return [];
    return validateSocialPublishPlatforms(platforms, {
      requireAtLeastOneEnabled: true,
      durationMs: draft?.durationMs ?? null,
    });
  }, [draft?.durationMs, platforms]);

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
    () => dispatchPlatformIssues.filter(issue => issue.platform === activeTab),
    [activeTab, dispatchPlatformIssues],
  );

  const updatePlatformCopy = useCallback(
    (platform: DomesticVideoPlatform, updater: (prev: SocialPublishPlatformCopy) => SocialPublishPlatformCopy) => {
      setActionFeedback(null);
      setActionError(null);
      setPlatforms(prev => {
        if (!prev) return prev;
        return toPlatformTuple(prev.map(item => (item.platform === platform ? updater(item) : item)));
      });
    },
    [],
  );

  const handleToggleAllPlatforms = () => {
    if (!platforms) return;
    setActionFeedback(null);
    setActionError(null);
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
    setActionFeedback(null);
    setActionError(null);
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
      tabButtonRefs.current[nextPlatform]?.focus();
    }
  };

  const commitTagsFromRaw = (raw: string) => {
    if (!currentCopy) return;
    const pieces = raw.split(/[,，\r\n]+/);
    const nextTags = [...currentCopy.tags];
    let changed = false;
    for (const piece of pieces) {
      if (nextTags.length >= currentSpec.maxTags) break;
      const cleaned = sanitizeTopicTag(piece, currentSpec.tagMaxChars);
      if (!cleaned || nextTags.includes(cleaned)) continue;
      nextTags.push(cleaned);
      changed = true;
    }
    if (changed) {
      updatePlatformCopy(activeTab, prev => ({ ...prev, tags: nextTags }));
    }
    setTagDraft("");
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
    setPlatforms(normalizedPlatforms);

    if (!resetToGenerated) {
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

    setSavingDraft(true);
    setActionError(null);
    setActionFeedback(null);
    try {
      const view = await agentApi.saveSocialPublishDraft(artifactId, revisionId, {
        commandId: agentApi.newCommandId(),
        mode,
        scheduledPublishAt: resetToGenerated ? null : scheduledPublishAt,
        platforms: normalizedPlatforms,
        ...(resetToGenerated ? { resetToGenerated: true } : {}),
      });
      if (mountAbortRef.current?.signal.aborted) return;
      applyView(view);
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

  const handleDispatch = async () => {
    if (!platforms || !confirmExternalPublish) return;
    const normalizedPlatforms = toPlatformTuple(platforms.map(trimSocialPublishPlatformCopy));
    setPlatforms(normalizedPlatforms);

    const freshNow = Date.now();
    setValidationNowMs(freshNow);
    const freshScheduleIssue = scheduleEnabled ? validateScheduledPublishAt(scheduledPublishAt, freshNow) : null;
    const freshPlatformIssues = validateSocialPublishPlatforms(normalizedPlatforms, {
      requireAtLeastOneEnabled: true,
      durationMs: draft?.durationMs ?? null,
    });
    const blockingIssues = freshScheduleIssue ? [...freshPlatformIssues, freshScheduleIssue] : freshPlatformIssues;
    if (blockingIssues.length > 0) {
      const first = blockingIssues[0]!;
      if (first.platform !== "global") setActiveTab(first.platform);
      setActionError(first.message);
      return;
    }

    if (bridge.kind === "multipost" && !bridge.multipostTrusted) {
      const granted = await handleRequestMultiPostTrust();
      if (!granted) {
        setActionError("当前工作台域名尚未获得 MultiPost 扩展信任，请先授权信任域名后再推送。");
        return;
      }
    }

    setSubmitting(true);
    setActionError(null);
    setActionFeedback(null);

    try {
      const created = await agentApi.createSocialPublishDispatch(artifactId, revisionId, {
        commandId: agentApi.newCommandId(),
        confirmExternalPublish: true,
        mode,
        scheduledPublishAt,
        platforms: normalizedPlatforms,
      });
      if (mountAbortRef.current?.signal.aborted) return;

      setDispatches(prev => [created, ...prev.filter(item => item.dispatchId !== created.dispatchId)]);

      if (bridge.kind === "frame-extension") {
        extensionHandleRef.current?.detachView();
        reattachedUnsubRef.current?.();
        reattachedUnsubRef.current = null;
        const handle = await dispatchViaFrameExtension(created, handleTargetProgress, {
          ...(mountAbortRef.current ? { signal: mountAbortRef.current.signal } : {}),
          onReceiptError: handleReceiptError,
        });
        extensionHandleRef.current = handle;
        setActionFeedback(`已向 Frame 国内分发扩展投递 ${created.targets.length} 个平台任务。`);
      } else if (bridge.kind === "multipost") {
        await dispatchViaMultiPost(created, handleTargetProgress, {
          ...(mountAbortRef.current ? { signal: mountAbortRef.current.signal } : {}),
          onReceiptError: handleReceiptError,
        });
        setActionFeedback(`已通过 MultiPost 逐平台发起 ${created.targets.length} 个后台投递请求。`);
      } else {
        setActionFeedback("已生成投递单。当前未连接浏览器扩展，请使用下方各平台的「复制文案」与「打开创作者上传页」完成粘贴。");
      }
    } catch (error) {
      if (mountAbortRef.current?.signal.aborted) return;
      setActionError(error instanceof Error ? error.message : "发起平台分发投递失败。");
    } finally {
      if (!mountAbortRef.current?.signal.aborted) {
        setSubmitting(false);
      }
    }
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
          onClose();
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
              onClick={onClose}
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
                    data-selected={mode === "prefill_review" ? "true" : "false"}
                  >
                    <input
                      type="radio"
                      name="social-publish-mode"
                      value="prefill_review"
                      checked={mode === "prefill_review"}
                      onChange={() => setMode("prefill_review")}
                    />
                    <span>
                      <strong>预填后由我核对点击发布（推荐）</strong>
                      <small>自动填入视频、封面、标题与话题，停在发布按钮前由你最终过目</small>
                    </span>
                  </label>
                  <label
                    className="frame-social-mode-option"
                    data-selected={mode === "auto_submit" ? "true" : "false"}
                  >
                    <input
                      type="radio"
                      name="social-publish-mode"
                      value="auto_submit"
                      checked={mode === "auto_submit"}
                      onChange={() => setMode("auto_submit")}
                    />
                    <span>
                      <strong>上传填妥后自动点击发布</strong>
                      <small>视频上传与表单校验通过后直接触发创作者后台发布按钮</small>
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
                        setActionError(null);
                        setValidationNowMs(Date.now());
                        setScheduleEnabled(checked);
                        if (checked && !scheduleLocal) {
                          setScheduleLocal(defaultPlusThreeHoursLocal());
                        }
                      }}
                    />
                    <span>官方定时发布（2 小时 ~ 14 天）</span>
                  </label>
                  {scheduleEnabled ? (
                    <input
                      type="datetime-local"
                      className="frame-social-datetime-input"
                      aria-label="定时发布时间"
                      aria-invalid={scheduleIssue ? "true" : "false"}
                      value={scheduleLocal}
                      onChange={event => {
                        setActionError(null);
                        setValidationNowMs(Date.now());
                        setScheduleLocal(event.target.value);
                      }}
                    />
                  ) : null}
                </div>

                {scheduleEnabled && scheduleBeijingPreview ? (
                  <p className="frame-social-beijing-hint">
                    北京时间（UTC+8）：{scheduleBeijingPreview}
                  </p>
                ) : null}

                {scheduleIssue ? (
                  <p className="frame-social-error-text" role="alert">
                    {scheduleIssue.message}
                  </p>
                ) : null}

                {bridge.kind === "multipost" && mode === "prefill_review" && scheduleEnabled ? (
                  <p className="frame-social-amber-note">
                    兼容说明：原版 MultiPost 传入定时时间会强制触发自动点击发布；在「预填核对」模式下不会向 MultiPost 传定时参数，请在后台核对时手动勾选定时时间。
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
                  {currentPlatformIssues
                    .filter(issue => issue.field === "title")
                    .map(issue => (
                      <p key={issue.message} className="frame-social-error-text">
                        {issue.message}
                      </p>
                    ))}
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
                  {currentPlatformIssues
                    .filter(issue => issue.field === "description")
                    .map(issue => (
                      <p key={issue.message} className="frame-social-error-text">
                        {issue.message}
                      </p>
                    ))}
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
                            onClick={() =>
                              updatePlatformCopy(activeTab, prev => ({
                                ...prev,
                                tags: prev.tags.filter(t => t !== tag),
                              }))
                            }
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
                      disabled={currentCopy.tags.length >= currentSpec.maxTags}
                      value={tagDraft}
                      placeholder={
                        currentCopy.tags.length >= currentSpec.maxTags
                          ? `已达 ${currentSpec.maxTags} 个话题上限`
                          : "输入话题按回车或逗号添加（自动去除 #）"
                      }
                      onChange={event => {
                        const val = event.target.value;
                        if (val.includes(",") || val.includes("，")) {
                          commitTagsFromRaw(val);
                        } else {
                          setTagDraft(val);
                        }
                      }}
                      onKeyDown={event => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          commitTagsFromRaw(tagDraft);
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="frame-social-ghost-btn"
                      disabled={!tagDraft.trim() || currentCopy.tags.length >= currentSpec.maxTags}
                      onClick={() => commitTagsFromRaw(tagDraft)}
                    >
                      添加
                    </button>
                  </div>
                  {currentPlatformIssues
                    .filter(issue => issue.field === "tags")
                    .map(issue => (
                      <p key={issue.message} className="frame-social-error-text">
                        {issue.message}
                      </p>
                    ))}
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
                    {currentPlatformIssues
                      .filter(issue => issue.field === "bilibiliTid")
                      .map(issue => (
                        <p key={issue.message} className="frame-social-error-text">
                          {issue.message}
                        </p>
                      ))}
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
                    ) : null}
                    {currentPlatformIssues
                      .filter(issue => issue.field === "posterAtMs")
                      .map(issue => (
                        <p key={issue.message} className="frame-social-error-text">
                          {issue.message}
                        </p>
                      ))}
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

            <label className="frame-social-checkbox-label">
              <input
                type="checkbox"
                checked={confirmExternalPublish}
                onChange={event => setConfirmExternalPublish(event.target.checked)}
              />
              <span>我已核对文案与目标账号，确认将本版成片外发至所选创作者后台</span>
            </label>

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
              <button type="button" className="frame-social-ghost-btn" onClick={onClose} disabled={submitting}>
                取消
              </button>
              <button
                type="button"
                className="frame-social-primary-btn"
                disabled={
                  !confirmExternalPublish
                  || enabledCount === 0
                  || allDispatchIssues.length > 0
                  || isUntrustedMultiPost
                  || submitting
                }
                onClick={() => void handleDispatch()}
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
