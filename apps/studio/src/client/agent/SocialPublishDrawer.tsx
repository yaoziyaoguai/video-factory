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
  LibraryAsset,
  PodcastShowView,
  RevisionRef,
  SaveSocialPublishDraftInput,
  SocialPublishAudioReleaseConfig,
  SocialPublishDispatch,
  SocialPublishDispatchTargetStatus,
  SocialPublishDraft,
  SocialPublishModality,
  SocialPublishMode,
  SocialPublishPlatformCopy,
  WechatMpConnectionView,
} from "../../shared/agent/generated/contracts.js";
import {
  BILIBILI_CATEGORIES,
  countChars,
  type DomesticArticleDeliveryMode,
  DOMESTIC_PLATFORM_ORDER,
  DOMESTIC_PLATFORM_SPECS,
  extendedPlatformsForModality,
  formatBeijingDateTime,
  getPlatformSpecForModality,
  mergeSocialPublishPlatforms,
  normalizeWeixinChannelsShortTitle,
  platformsForModality,
  primaryPlatformsForModality,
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
  isBrowserExtensionTarget,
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

function toPlatformList(
  items: readonly SocialPublishPlatformCopy[],
  modality: SocialPublishModality = "video",
): SaveSocialPublishDraftInput["platforms"] {
  const merged = mergeSocialPublishPlatforms(items, [], modality);
  return [merged[0]!, ...merged.slice(1)];
}

function toNonEmptyIndices(indices: readonly number[]): [number, ...number[]] {
  return [indices[0]!, ...indices.slice(1)];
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

const PODCAST_CATEGORIES = [
  "Technology",
  "Business",
  "Arts",
  "Education",
  "Society & Culture",
  "Science",
  "Music",
  "Leisure",
  "News",
] as const;

interface CompanionImageOption {
  readonly key: string;
  readonly artifactId: string;
  readonly revisionId: string;
  readonly blobId: string | null;
  readonly label: string;
}

interface CompanionAudioOption {
  readonly key: string;
  readonly artifactId: string;
  readonly revisionId: string;
  readonly label: string;
  readonly subtitleRevision: RevisionRef | null;
}

function emptyAudioReleaseConfig(): SocialPublishAudioReleaseConfig {
  return {
    coverArtifactId: null,
    coverRevisionId: null,
    instrumentalArtifactId: null,
    instrumentalRevisionId: null,
    lyricsArtifactId: null,
    lyricsRevisionId: null,
    lyricsText: null,
    lyricist: null,
    composer: null,
    arranger: null,
    singer: null,
    genre: null,
    isInstrumental: false,
    isAiGenerated: true,
  };
}

function parseRevisionPairKey(rawKey: string): { artifactId: string; revisionId: string } | null {
  const sep = rawKey.indexOf(":");
  if (sep <= 0 || sep >= rawKey.length - 1) return null;
  return {
    artifactId: rawKey.slice(0, sep),
    revisionId: rawKey.slice(sep + 1),
  };
}

function buildEditableSnapshot(
  modeValue: SocialPublishMode,
  schedEnabled: boolean,
  schedLocal: string,
  platformList: readonly SocialPublishPlatformCopy[],
  audioReleaseValue?: SocialPublishAudioReleaseConfig | null,
): string {
  return JSON.stringify({
    mode: modeValue,
    scheduleEnabled: schedEnabled,
    scheduleLocal: schedEnabled ? schedLocal : "",
    platforms: platformList,
    ...(audioReleaseValue ? { audioRelease: audioReleaseValue } : {}),
  });
}

function formatVideoFacts(draft: SocialPublishDraft): string {
  const parts: string[] = [];
  if (draft.modality === "image_set" && draft.imageItems && draft.imageItems.length > 0) {
    parts.push(`${draft.imageItems.length} 张图卡`);
  }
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

function getArticleDeliveryBadge(mode: DomesticArticleDeliveryMode | undefined): {
  label: string;
  tone: "ready" | "accent" | "neutral";
} | null {
  if (mode === "server_api") return { label: "官方草稿 API", tone: "ready" };
  if (mode === "docx_import") return { label: "原生文档导入", tone: "neutral" };
  if (mode === "rich_text") return { label: "富文本带图预填 L2+L1", tone: "accent" };
  return null;
}

function fitCandidateTitleBounds(raw: string, minChars: number, maxChars: number): string | null {
  let clean = raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s：:｜|—\-、，,。·]+|[\s：:｜|—\-、，,]+$/g, "")
    .trim();
  if (!clean) return null;
  const chars = [...clean];
  if (chars.length > maxChars) {
    let cutAt = -1;
    for (let i = Math.min(chars.length, maxChars) - 1; i >= minChars; i--) {
      if (/[：:｜|，,、—？?！!]/.test(chars[i]!)) {
        cutAt = i;
        break;
      }
    }
    clean = (cutAt >= minChars ? chars.slice(0, cutAt) : chars.slice(0, maxChars)).join("").trim();
    clean = clean.replace(/^[\s：:｜|—\-、，,。·]+|[\s：:｜|—\-、，,]+$/g, "").trim();
  }
  const len = countChars(clean);
  if (len < minChars || len > maxChars || clean.length > 120) return null;
  return clean;
}

function deriveAlternateTitlesFromCopy(input: {
  mainTitle: string;
  description: string;
  fallbackTitle: string;
  maxCount: number;
  minChars: number;
  maxChars: number;
}): string[] {
  const maxCount = Math.min(5, Math.max(0, input.maxCount));
  const minChars = Math.max(1, input.minChars);
  const maxChars = Math.min(120, input.maxChars);
  if (maxCount === 0 || maxChars < minChars) return [];

  const baseTitle = (input.mainTitle.trim() || input.fallbackTitle.trim() || "深度专题解析")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ");
  const forbidden = new Set<string>([input.mainTitle.trim(), baseTitle].filter(Boolean));
  const parts = baseTitle
    .split(/\s*(?:：|:|｜|\||——|—)\s*/)
    .map(p => p.trim())
    .filter(Boolean);
  const coreTopic = sliceChars(parts[0] ?? baseTitle, Math.max(4, Math.min(14, maxChars)));
  const summaryClauses = input.description
    .replace(/^(?:核心摘要|摘要|导语)\s*[:：]\s*/i, "")
    .split(/[。！？!?；;\r\n]+/)
    .map(s => s.trim())
    .filter(Boolean);

  const rawPool: string[] = [];
  if (parts.length >= 2) {
    rawPool.push(`${parts[1]}：${parts[0]}`);
    rawPool.push(`${parts[0]}怎么做？${parts[1]}`);
  }
  for (const clause of summaryClauses.slice(0, 3)) {
    rawPool.push(`${coreTopic}：${clause}`);
    rawPool.push(clause);
  }
  rawPool.push(
    `深度解析：${baseTitle}`,
    `实战指南：${baseTitle}`,
    `一文读懂${baseTitle}`,
    `为什么关注${coreTopic}？核心方案全拆解`,
    `${coreTopic}：核心原理与落地实操指南`,
    `${coreTopic}全流程拆解与关键避坑清单`,
    `${coreTopic}怎么选？关键指标与方案对比`,
    `${coreTopic}实操指南`,
    `${coreTopic}深度解析`,
  );

  const out: string[] = [];
  for (const candidate of rawPool) {
    if (out.length >= maxCount) break;
    const fitted = fitCandidateTitleBounds(candidate, minChars, maxChars);
    if (!fitted || forbidden.has(fitted)) continue;
    forbidden.add(fitted);
    out.push(fitted);
  }
  return out;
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

  const [wechatConn, setWechatConn] = useState<WechatMpConnectionView | null>(null);
  const [wechatAppIdDraft, setWechatAppIdDraft] = useState("");
  const [wechatSecretDraft, setWechatSecretDraft] = useState("");
  const [wechatAuthorDraft, setWechatAuthorDraft] = useState("");
  const [savingWechatConn, setSavingWechatConn] = useState(false);
  const [wechatConnFeedback, setWechatConnFeedback] = useState<string | null>(null);
  const [wechatConnError, setWechatConnError] = useState<string | null>(null);
  const [publishedWechatUrl, setPublishedWechatUrl] = useState("");
  const [captionsExpanded, setCaptionsExpanded] = useState(false);

  const [audioRelease, setAudioRelease] = useState<SocialPublishAudioReleaseConfig>(emptyAudioReleaseConfig);
  const [switchingAudioModality, setSwitchingAudioModality] = useState(false);
  const [audioSwitchConfirmTarget, setAudioSwitchConfirmTarget] = useState<
    "podcast_episode" | "music_release" | null
  >(null);
  const [podcastShow, setPodcastShow] = useState<PodcastShowView | null>(null);
  const [podcastTitleDraft, setPodcastTitleDraft] = useState("");
  const [podcastAuthorDraft, setPodcastAuthorDraft] = useState("");
  const [podcastCategoryDraft, setPodcastCategoryDraft] = useState("Technology");
  const [podcastEmailDraft, setPodcastEmailDraft] = useState("");
  const [podcastDescDraft, setPodcastDescDraft] = useState("");
  const [podcastCoverKeyDraft, setPodcastCoverKeyDraft] = useState("");
  const [savingPodcastShow, setSavingPodcastShow] = useState(false);
  const [podcastShowFeedback, setPodcastShowFeedback] = useState<string | null>(null);
  const [podcastShowError, setPodcastShowError] = useState<string | null>(null);
  const [imageOptions, setImageOptions] = useState<CompanionImageOption[]>([]);
  const [audioOptions, setAudioOptions] = useState<CompanionAudioOption[]>([]);

  const drawerRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const tabButtonRefs = useRef<Partial<Record<DomesticVideoPlatform, HTMLButtonElement | null>>>({});
  const mountAbortRef = useRef<AbortController | null>(null);
  const loadAbortRef = useRef<AbortController | null>(null);
  const audioSwitchAbortRef = useRef<AbortController | null>(null);
  const audioSwitchSeqRef = useRef(0);
  const pendingAudioModalityRef = useRef<"podcast_episode" | "music_release" | null>(null);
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
  // 记录初次从服务端加载的平台条数，保持存量 5 平台桩响应的提示语义向后兼容
  const loadedPlatformCountRef = useRef<number>(DOMESTIC_PLATFORM_ORDER.length);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const submittingRef = useRef(submitting);
  submittingRef.current = submitting;
  const autoSubmitConfirmOpenRef = useRef(autoSubmitConfirmOpen);
  autoSubmitConfirmOpenRef.current = autoSubmitConfirmOpen;
  const closeConfirmOpenRef = useRef(closeConfirmOpen);
  closeConfirmOpenRef.current = closeConfirmOpen;
  const audioSwitchConfirmOpenRef = useRef(Boolean(audioSwitchConfirmTarget));
  audioSwitchConfirmOpenRef.current = Boolean(audioSwitchConfirmTarget);

  const rawModalityForBridge: SocialPublishModality = draft?.modality ?? "video";
  const draftModalityRef = useRef<SocialPublishModality>(rawModalityForBridge);
  draftModalityRef.current = rawModalityForBridge;
  const effectiveBridge: PublishBridgeDetection = useMemo(
    () =>
      bridge.kind === "multipost" && rawModalityForBridge !== "video"
        ? {
            kind: "none",
            version: null,
            capabilities: [],
            multipostTrusted: false,
            autoSubmitSupported: false,
          }
        : bridge,
    [bridge, rawModalityForBridge],
  );

  const autoSubmitSupported = supportsAutoSubmit(effectiveBridge);
  const effectiveMode: SocialPublishMode = autoSubmitSupported ? mode : "prefill_review";

  useEffect(() => {
    if (!autoSubmitSupported && mode === "auto_submit") {
      setMode("prefill_review");
      setAutoSubmitConfirmOpen(false);
      setConfirmExternalPublish(false);
    }
  }, [autoSubmitSupported, mode]);

  const isAudioModalityActive = draft?.modality === "podcast_episode" || draft?.modality === "music_release";

  const isDirty = useMemo(() => {
    if (!platforms || baselineSnapshot === null) return false;
    return (
      buildEditableSnapshot(
        effectiveMode,
        scheduleEnabled,
        scheduleLocal,
        platforms,
        isAudioModalityActive ? audioRelease : null,
      ) !== baselineSnapshot
    );
  }, [audioRelease, baselineSnapshot, effectiveMode, isAudioModalityActive, platforms, scheduleEnabled, scheduleLocal]);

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
      audioSwitchAbortRef.current?.abort();
      audioSwitchAbortRef.current = null;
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
        if (audioSwitchConfirmOpenRef.current) {
          setAudioSwitchConfirmTarget(null);
          return;
        }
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
      const draftModality: SocialPublishModality = view.draft.modality ?? "video";
      const modalityOrder = platformsForModality(draftModality);
      const hasDuration = typeof view.draft.durationMs === "number" && view.draft.durationMs > 0;
      const sanitizedPlatforms = view.draft.platforms.map(item =>
        (!hasDuration || draftModality !== "video") && item.posterAtMs !== null ? { ...item, posterAtMs: null } : item,
      );
      const tuple = toPlatformList(sanitizedPlatforms, draftModality);
      // 从草稿加载/恢复时绝不自动恢复 auto_submit，始终默认 prefill_review，需当次会话显式选择
      const hydratedMode: SocialPublishMode = options.nextMode ?? "prefill_review";
      const nextScheduleEnabled = Boolean(view.draft.scheduledPublishAt);
      const nextScheduleLocal = view.draft.scheduledPublishAt
        ? isoToBeijingDatetimeLocal(view.draft.scheduledPublishAt)
        : "";
      const nextIsAudio = draftModality === "podcast_episode" || draftModality === "music_release";
      const nextAudioRelease: SocialPublishAudioReleaseConfig = nextIsAudio
        ? { ...emptyAudioReleaseConfig(), ...(view.draft.audioRelease ?? {}) }
        : emptyAudioReleaseConfig();
      setDraft(view.draft);
      setPlatforms(tuple);
      lastValidPlatformsRef.current = tuple;
      setMode(hydratedMode);
      setScheduleEnabled(nextScheduleEnabled);
      setScheduleLocal(nextScheduleLocal);
      setAudioRelease(nextAudioRelease);
      setBaselineSnapshot(
        buildEditableSnapshot(
          hydratedMode,
          nextScheduleEnabled,
          nextScheduleLocal,
          tuple,
          nextIsAudio ? nextAudioRelease : null,
        ),
      );
      setValidationNowMs(Date.now());
      setDispatches(view.recentDispatches);
      setConfirmExternalPublish(false);
      setAutoSubmitConfirmOpen(false);
      setCloseConfirmOpen(false);
      setAudioSwitchConfirmTarget(null);
      setTagFeedback(null);
      const firstEnabled = tuple.find(item => item.enabled)?.platform ?? modalityOrder[0] ?? "douyin";
      setActiveTab(prev => (modalityOrder.includes(prev) ? prev : firstEnabled));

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

  const runBridgeProbe = useCallback(async (modalityOverride?: SocialPublishModality) => {
    setProbingBridge(true);
    setTrustMessage(null);
    try {
      const targetModality = modalityOverride ?? draftModalityRef.current;
      const detected = await detectPublishBridge(350, { modality: targetModality });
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
      loadedPlatformCountRef.current = view.draft.platforms.length;
      if (view.draft.modality === "article" || view.draft.modality === "image_set") {
        void agentApi
          .getWechatMpConnection(controller.signal)
          .then(conn => {
            if (controller.signal.aborted || mountAbortRef.current?.signal.aborted) return;
            setWechatConn(conn);
            setWechatAppIdDraft(conn.appId ?? "");
            setWechatAuthorDraft(conn.defaultAuthor ?? "");
            setWechatSecretDraft("");
          })
          .catch((err: unknown) => {
            if (controller.signal.aborted || mountAbortRef.current?.signal.aborted) return;
            setWechatConnError(err instanceof Error ? err.message : "读取微信公众号连接状态失败。");
          });
      }
      if (
        view.draft.modality === "podcast_episode"
        || view.draft.modality === "music_release"
        || view.draft.mimeType.startsWith("audio/")
      ) {
        if (typeof agentApi.getPodcastShow === "function") {
          void agentApi
            .getPodcastShow(controller.signal)
            .then(show => {
              if (controller.signal.aborted || mountAbortRef.current?.signal.aborted) return;
              setPodcastShow(show);
              setPodcastTitleDraft(show.title || view.draft.videoTitle || "");
              setPodcastAuthorDraft(show.authorName || "");
              setPodcastCategoryDraft(show.category || "Technology");
              setPodcastEmailDraft(show.ownerEmail || "");
              setPodcastDescDraft(show.description || "");
              setPodcastCoverKeyDraft(
                show.coverArtifactId && show.coverRevisionId
                  ? `${show.coverArtifactId}:${show.coverRevisionId}`
                  : "",
              );
            })
            .catch((err: unknown) => {
              if (controller.signal.aborted || mountAbortRef.current?.signal.aborted) return;
              setPodcastShowError(err instanceof Error ? err.message : "读取自托管播客专辑配置失败。");
            });
        }
        if (typeof agentApi.listLibraryAssets === "function") {
          void Promise.all([
            agentApi.listLibraryAssets({ kind: "image", includeLocalDrafts: true, limit: 30 }, controller.signal),
            agentApi.listLibraryAssets({ kind: "audio", includeLocalDrafts: true, limit: 30 }, controller.signal),
          ])
            .then(([imgPage, audPage]) => {
              if (controller.signal.aborted || mountAbortRef.current?.signal.aborted) return;
              const extractImages = (items: readonly LibraryAsset[]): CompanionImageOption[] => {
                const seen = new Set<string>();
                const out: CompanionImageOption[] = [];
                for (const item of items) {
                  for (const ver of item.versions) {
                    if (ver.ref.kind !== "artifact_revision") continue;
                    const key = `${ver.ref.artifactId}:${ver.ref.revisionId}`;
                    if (seen.has(key)) continue;
                    seen.add(key);
                    out.push({
                      key,
                      artifactId: ver.ref.artifactId,
                      revisionId: ver.ref.revisionId,
                      blobId: ver.blobId,
                      label: `${item.title} (${ver.versionLabel})`,
                    });
                  }
                }
                return out;
              };
              const extractAudios = (items: readonly LibraryAsset[]): CompanionAudioOption[] => {
                const seen = new Set<string>();
                const out: CompanionAudioOption[] = [];
                for (const item of items) {
                  for (const ver of item.versions) {
                    if (ver.ref.kind !== "artifact_revision") continue;
                    if (ver.ref.artifactId === artifactId && ver.ref.revisionId === revisionId) continue;
                    const key = `${ver.ref.artifactId}:${ver.ref.revisionId}`;
                    if (seen.has(key)) continue;
                    seen.add(key);
                    out.push({
                      key,
                      artifactId: ver.ref.artifactId,
                      revisionId: ver.ref.revisionId,
                      label: `${item.title} (${ver.versionLabel} · ${ver.mimeType})`,
                      subtitleRevision: ver.subtitleRevision ?? null,
                    });
                  }
                }
                return out;
              };
              setImageOptions(extractImages(imgPage.items));
              setAudioOptions(extractAudios(audPage.items));
            })
            .catch((err: unknown) => {
              if (controller.signal.aborted || mountAbortRef.current?.signal.aborted) return;
              if (err instanceof Error && err.name !== "AbortError") {
                console.warn("[social-publish] library companion assets unavailable:", err.message);
              }
            });
        }
      }
      applyView(view);
      const modalityOrder = platformsForModality(view.draft.modality ?? "video");
      const firstEnabled = view.draft.platforms.find(item => item.enabled)?.platform ?? modalityOrder[0] ?? "douyin";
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

  const currentModality: SocialPublishModality = draft?.modality ?? "video";
  const isAudioRevision =
    Boolean(draft?.mimeType?.startsWith("audio/"))
    || currentModality === "podcast_episode"
    || currentModality === "music_release";
  const imageItems = useMemo(() => draft?.imageItems ?? [], [draft?.imageItems]);
  const defaultImageCaptions = useMemo(
    () => imageItems.map(item => item.caption ?? ""),
    [imageItems],
  );
  const modalityPlatformOrder = useMemo(() => platformsForModality(currentModality), [currentModality]);
  const primaryPlatforms = useMemo(() => primaryPlatformsForModality(currentModality), [currentModality]);
  const extendedPlatforms = useMemo(() => extendedPlatformsForModality(currentModality), [currentModality]);
  const primaryPlatformSet = useMemo<ReadonlySet<DomesticVideoPlatform>>(
    () => new Set(primaryPlatforms),
    [primaryPlatforms],
  );

  const allPlatformValidationIssues = useMemo(() => {
    if (!platforms) return [];
    return validateSocialPublishPlatforms(platforms, {
      requireAtLeastOneEnabled: true,
      modality: currentModality,
      durationMs: draft?.durationMs ?? null,
      sizeBytes: draft?.sizeBytes ?? null,
      ...(currentModality === "image_set" && imageItems.length > 0
        ? {
            imageCount: imageItems.length,
            imageCaptions: defaultImageCaptions,
          }
        : {}),
    });
  }, [currentModality, defaultImageCaptions, draft?.durationMs, draft?.sizeBytes, imageItems.length, platforms]);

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

  const wechatMpEnabled = useMemo(
    () => Boolean(platforms?.some(item => item.platform === "wechat_mp" && item.enabled)),
    [platforms],
  );

  const requiresBrowserBridge = useMemo(
    () =>
      Boolean(
        platforms?.some(
          item => item.enabled && getPlatformSpecForModality(item.platform, currentModality).channel === "browser_extension",
        ),
      ),
    [currentModality, platforms],
  );

  const wechatMissingConnection =
    (currentModality === "article" || currentModality === "image_set")
    && wechatMpEnabled
    && !wechatConn?.configured;

  const podcastRssEnabled = useMemo(
    () =>
      currentModality === "podcast_episode"
      && Boolean(
        platforms?.some(
          item => item.enabled && getPlatformSpecForModality(item.platform, "podcast_episode").channel === "podcast_rss",
        ),
      ),
    [currentModality, platforms],
  );

  const podcastRssMissingShow = podcastRssEnabled && !podcastShow?.configured;

  const updateAudioRelease = useCallback(
    (updater: (prev: SocialPublishAudioReleaseConfig) => SocialPublishAudioReleaseConfig) => {
      editVersionRef.current += 1;
      setActionFeedback(null);
      setActionError(null);
      resetDispatchConfirmation();
      setAudioRelease(prev => updater(prev));
    },
    [resetDispatchConfirmation],
  );

  const handleSwitchAudioModality = async (
    targetModality: "podcast_episode" | "music_release",
    options: { forceDiscardDirty?: boolean } = {},
  ) => {
    if (savingDraft || submitting) return;
    const activeTarget = pendingAudioModalityRef.current ?? currentModality;
    if (targetModality === activeTarget && !switchingAudioModality) return;
    if (targetModality === pendingAudioModalityRef.current && switchingAudioModality) return;

    if (isDirty && !options.forceDiscardDirty) {
      setAudioSwitchConfirmTarget(targetModality);
      return;
    }

    setAudioSwitchConfirmTarget(null);
    audioSwitchAbortRef.current?.abort();
    const controller = new AbortController();
    audioSwitchAbortRef.current = controller;
    const reqSeq = ++audioSwitchSeqRef.current;
    pendingAudioModalityRef.current = targetModality;

    setSwitchingAudioModality(true);
    setActionError(null);
    setActionFeedback(null);
    const switchStartedEditVersion = editVersionRef.current;
    try {
      const view = await agentApi.getSocialPublishView(
        artifactId,
        revisionId,
        controller.signal,
        targetModality,
      );
      if (
        reqSeq !== audioSwitchSeqRef.current
        || controller.signal.aborted
        || mountAbortRef.current?.signal.aborted
        || editVersionRef.current !== switchStartedEditVersion
      ) {
        if (reqSeq === audioSwitchSeqRef.current) {
          pendingAudioModalityRef.current = null;
        }
        return;
      }
      pendingAudioModalityRef.current = null;
      loadedPlatformCountRef.current = view.draft.platforms.length;
      applyView(view);
      const modalityOrder = platformsForModality(targetModality);
      const firstEnabled = view.draft.platforms.find(item => item.enabled)?.platform ?? modalityOrder[0]!;
      setActiveTab(firstEnabled);
    } catch (error) {
      if (
        reqSeq !== audioSwitchSeqRef.current
        || controller.signal.aborted
        || mountAbortRef.current?.signal.aborted
      ) {
        return;
      }
      pendingAudioModalityRef.current = null;
      if (error instanceof Error && error.name === "AbortError") return;
      setActionError(error instanceof Error ? error.message : "切换音频分发模式失败。");
    } finally {
      if (reqSeq === audioSwitchSeqRef.current && !mountAbortRef.current?.signal.aborted) {
        setSwitchingAudioModality(false);
      }
    }
  };

  const handleSavePodcastShow = async (rotateFeedToken = false) => {
    const cleanTitle = podcastTitleDraft.trim();
    const cleanAuthor = podcastAuthorDraft.trim();
    const cleanDesc = podcastDescDraft.trim();
    const cleanEmail = podcastEmailDraft.trim();
    if (!cleanTitle) {
      setPodcastShowError("请填写播客专辑名称（1–120 字）。");
      return;
    }
    if (!cleanAuthor) {
      setPodcastShowError("请填写播客作者或主播名（1–80 字）。");
      return;
    }
    if (!cleanDesc) {
      setPodcastShowError("请填写播客专辑简介（1–4000 字）。");
      return;
    }
    const coverPair = podcastCoverKeyDraft ? parseRevisionPairKey(podcastCoverKeyDraft) : null;
    setSavingPodcastShow(true);
    setPodcastShowError(null);
    setPodcastShowFeedback(null);
    try {
      const saved = await agentApi.savePodcastShow({
        commandId: agentApi.newCommandId(),
        title: cleanTitle,
        description: cleanDesc,
        authorName: cleanAuthor,
        ...(cleanEmail ? { ownerEmail: cleanEmail } : {}),
        category: podcastCategoryDraft || "Technology",
        language: "zh-cn",
        coverArtifactId: coverPair?.artifactId ?? null,
        coverRevisionId: coverPair?.revisionId ?? null,
        ...(rotateFeedToken ? { rotateFeedToken: true } : {}),
      });
      if (mountAbortRef.current?.signal.aborted) return;
      setPodcastShow(saved);
      setPodcastTitleDraft(saved.title);
      setPodcastAuthorDraft(saved.authorName);
      setPodcastCategoryDraft(saved.category);
      setPodcastEmailDraft(saved.ownerEmail);
      setPodcastDescDraft(saved.description);
      setPodcastCoverKeyDraft(
        saved.coverArtifactId && saved.coverRevisionId ? `${saved.coverArtifactId}:${saved.coverRevisionId}` : "",
      );
      setPodcastShowFeedback(
        rotateFeedToken
          ? "已轮换生成全新的 Podcast RSS 订阅链接（旧链接已立即失效），请同步更新外部播客平台绑定地址。"
          : "自托管 Podcast RSS 专辑配置已保存。",
      );
    } catch (error) {
      if (mountAbortRef.current?.signal.aborted) return;
      setPodcastShowError(error instanceof Error ? error.message : "保存播客专辑配置失败。");
    } finally {
      if (!mountAbortRef.current?.signal.aborted) {
        setSavingPodcastShow(false);
      }
    }
  };

  const currentCopy = useMemo(
    () => platforms?.find(item => item.platform === activeTab) ?? null,
    [activeTab, platforms],
  );

  const currentSpec = useMemo(
    () => getPlatformSpecForModality(activeTab, currentModality),
    [activeTab, currentModality],
  );
  const hasValidDuration = typeof draft?.durationMs === "number" && draft.durationMs > 0;
  const isUntrustedMultiPost =
    currentModality === "video"
    && requiresBrowserBridge
    && effectiveBridge.kind === "multipost"
    && !effectiveBridge.multipostTrusted;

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
        return toPlatformList(
          prev.map(item => (item.platform === platform ? updater(item) : item)),
          currentModality,
        );
      });
    },
    [currentModality, resetDispatchConfirmation],
  );

  const handleToggleAllPlatforms = () => {
    if (!platforms) return;
    editVersionRef.current += 1;
    setActionFeedback(null);
    setActionError(null);
    resetDispatchConfirmation();
    const allSelected = enabledCount === modalityPlatformOrder.length;
    setPlatforms(
      toPlatformList(
        platforms.map(item => ({
          ...item,
          enabled: allSelected ? item.platform === activeTab : true,
        })),
        currentModality,
      ),
    );
  };

  const handleSelectPrimaryPlatforms = () => {
    if (!platforms) return;
    editVersionRef.current += 1;
    setActionFeedback(null);
    setActionError(null);
    resetDispatchConfirmation();
    setPlatforms(
      toPlatformList(
        platforms.map(item => ({
          ...item,
          enabled: primaryPlatformSet.has(item.platform),
        })),
        currentModality,
      ),
    );
    if (!primaryPlatformSet.has(activeTab)) {
      setActiveTab(primaryPlatforms[0] ?? modalityPlatformOrder[0] ?? "douyin");
    }
  };

  const handleSelectOnlyCurrent = () => {
    if (!platforms) return;
    editVersionRef.current += 1;
    setActionFeedback(null);
    setActionError(null);
    resetDispatchConfirmation();
    setPlatforms(
      toPlatformList(
        platforms.map(item => ({
          ...item,
          enabled: item.platform === activeTab,
        })),
        currentModality,
      ),
    );
  };

  const handleTabListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const currentIndex = modalityPlatformOrder.indexOf(activeTab);
    if (currentIndex < 0) return;
    let nextIndex = -1;
    if (event.key === "ArrowRight") {
      nextIndex = (currentIndex + 1) % modalityPlatformOrder.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (currentIndex - 1 + modalityPlatformOrder.length) % modalityPlatformOrder.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = modalityPlatformOrder.length - 1;
    }
    if (nextIndex >= 0) {
      event.preventDefault();
      const nextPlatform = modalityPlatformOrder[nextIndex]!;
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
    doubleHashTag?: boolean,
  ) => {
    const ok = await copyTextToClipboard(
      formatPlatformCopyBundle(copy, doubleHashTag !== undefined ? { doubleHashTag } : {}),
    );
    if (ok) {
      markCopied(key);
    } else {
      setActionError("当前浏览器环境限制自动写入剪贴板，请手动选中文本复制。");
    }
  };

  const handleSaveWechatConnection = async () => {
    const trimmedAppId = wechatAppIdDraft.trim();
    const trimmedSecret = wechatSecretDraft.trim();
    const trimmedAuthor = wechatAuthorDraft.trim();
    if (trimmedAppId.length < 4) {
      setWechatConnError("请输入有效的微信公众号 AppID。");
      return;
    }
    if (!wechatConn?.configured && trimmedSecret.length < 8) {
      setWechatConnError("首次配置微信公众号连接时必须填写有效的 AppSecret。");
      return;
    }
    setSavingWechatConn(true);
    setWechatConnError(null);
    setWechatConnFeedback(null);
    try {
      const saved = await agentApi.saveWechatMpConnection({
        commandId: agentApi.newCommandId(),
        appId: trimmedAppId,
        ...(trimmedSecret ? { appSecret: trimmedSecret } : {}),
        defaultAuthor: trimmedAuthor ? trimmedAuthor : null,
      });
      if (mountAbortRef.current?.signal.aborted) return;
      setWechatConn(saved);
      setWechatAppIdDraft(saved.appId ?? trimmedAppId);
      setWechatAuthorDraft(saved.defaultAuthor ?? "");
      setWechatSecretDraft("");
      setWechatConnFeedback("微信公众号连接已加密保存。");
    } catch (error) {
      if (mountAbortRef.current?.signal.aborted) return;
      setWechatConnError(error instanceof Error ? error.message : "保存微信公众号连接失败。");
    } finally {
      if (!mountAbortRef.current?.signal.aborted) {
        setSavingWechatConn(false);
      }
    }
  };

  const handleDeleteWechatConnection = async () => {
    setSavingWechatConn(true);
    setWechatConnError(null);
    setWechatConnFeedback(null);
    try {
      const cleared = await agentApi.deleteWechatMpConnection({
        commandId: agentApi.newCommandId(),
      });
      if (mountAbortRef.current?.signal.aborted) return;
      setWechatConn(cleared);
      setWechatAppIdDraft("");
      setWechatSecretDraft("");
      setWechatAuthorDraft("");
      setWechatConnFeedback("已断开并清除微信公众号连接。");
    } catch (error) {
      if (mountAbortRef.current?.signal.aborted) return;
      setWechatConnError(error instanceof Error ? error.message : "断开微信公众号连接失败。");
    } finally {
      if (!mountAbortRef.current?.signal.aborted) {
        setSavingWechatConn(false);
      }
    }
  };

  const handleCrossPostWechatLink = async (dest: "xiaohongshu" | "weixin_channels") => {
    const cleanUrl = publishedWechatUrl.trim();
    if (!/^https:\/\/mp\.weixin\.qq\.com\//i.test(cleanUrl)) {
      setActionError("请粘贴以 https://mp.weixin.qq.com/ 开头的已发表微信公众号文章链接。");
      return;
    }
    setActionError(null);
    const copied = await copyTextToClipboard(cleanUrl);
    const targetUrl =
      dest === "xiaohongshu"
        ? "https://creator.xiaohongshu.com/publish/publish?source=official"
        : "https://channels.weixin.qq.com/platform/post/create";
    if (typeof window !== "undefined" && typeof window.open === "function") {
      window.open(targetUrl, "_blank", "noopener,noreferrer");
    }
    setActionFeedback(
      dest === "xiaohongshu"
        ? `${copied ? "已复制公众号链接，" : ""}请在小红书「写长文 -> 导入公众号链接」粘贴生成多图卡片。`
        : `${copied ? "已复制公众号链接，" : ""}请在微信视频号发表页「扩展链接」处粘贴挂载该文章。`,
    );
  };

  const handleSaveDraft = async (resetToGenerated = false) => {
    if (!platforms || switchingAudioModality) return;
    const normalizedPlatforms = toPlatformList(
      platforms.map(item => trimSocialPublishPlatformCopy(item, currentModality)),
      currentModality,
    );

    if (!resetToGenerated) {
      setPlatforms(normalizedPlatforms);
      const freshNow = Date.now();
      setValidationNowMs(freshNow);
      const freshScheduleIssue = scheduleEnabled ? validateScheduledPublishAt(scheduledPublishAt, freshNow) : null;
      const freshDraftIssues = validateSocialPublishPlatforms(normalizedPlatforms, {
        requireAtLeastOneEnabled: false,
        modality: currentModality,
        durationMs: draft?.durationMs ?? null,
        sizeBytes: draft?.sizeBytes ?? null,
        ...(currentModality === "image_set" && imageItems.length > 0
          ? {
              imageCount: imageItems.length,
              imageCaptions: defaultImageCaptions,
            }
          : {}),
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
        ...(isAudioRevision ? { modality: currentModality } : {}),
        ...(isAudioRevision && !resetToGenerated ? { audioRelease } : {}),
        ...(resetToGenerated ? { resetToGenerated: true } : {}),
      });
      if (mountAbortRef.current?.signal.aborted) return;
      const viewModality: SocialPublishModality = view.draft.modality ?? currentModality;
      const savedTuple = toPlatformList(view.draft.platforms, viewModality);
      lastValidPlatformsRef.current = savedTuple;
      const savedLabelPrefix =
        viewModality === "podcast_episode"
          ? "播客单集分发草稿"
          : viewModality === "music_release"
            ? "商业音乐发行草稿"
            : viewModality === "image_set"
              ? "多图分发草稿"
              : viewModality === "article"
                ? "长文分发草稿"
                : loadedPlatformCountRef.current <= 5
                  ? "五平台分发草稿"
                  : "12 平台分发草稿";

      if (!resetToGenerated && editVersionRef.current !== saveStartedVersion) {
        // 保存请求在途期间用户又有新输入，仅更新服务端元数据与基线快照，绝不覆盖新编辑
        const savedScheduleEnabled = Boolean(view.draft.scheduledPublishAt);
        const savedScheduleLocal = view.draft.scheduledPublishAt
          ? isoToBeijingDatetimeLocal(view.draft.scheduledPublishAt)
          : "";
        const savedIsAudio = viewModality === "podcast_episode" || viewModality === "music_release";
        const savedAudioRelease = savedIsAudio
          ? { ...emptyAudioReleaseConfig(), ...(view.draft.audioRelease ?? {}) }
          : null;
        setDraft(view.draft);
        setDispatches(view.recentDispatches);
        setBaselineSnapshot(
          buildEditableSnapshot(
            submittedMode,
            savedScheduleEnabled,
            savedScheduleLocal,
            savedTuple,
            savedAudioRelease,
          ),
        );
        setActionFeedback(`${savedLabelPrefix}已保存（保存期间的新修改已保留）。`);
        return;
      }

      applyView(view, { nextMode: resetToGenerated ? "prefill_review" : submittedMode });
      setTagDraft("");
      setActionFeedback(resetToGenerated ? "已恢复服务端智能初稿。" : `${savedLabelPrefix}已保存。`);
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
    const normalizedPlatforms = toPlatformList(
      platforms.map(item => trimSocialPublishPlatformCopy(item, currentModality)),
      currentModality,
    );
    setPlatforms(normalizedPlatforms);

    if (
      (currentModality === "article" || currentModality === "image_set")
      && normalizedPlatforms.some(p => p.platform === "wechat_mp" && p.enabled)
      && !wechatConn?.configured
    ) {
      setActiveTab("wechat_mp");
      setActionError("启用微信公众号直推前，请先在公众号连接配置卡片填写并保存 AppID 与 AppSecret。");
      return null;
    }

    if (
      currentModality === "podcast_episode"
      && normalizedPlatforms.some(
        p => p.enabled && getPlatformSpecForModality(p.platform, "podcast_episode").channel === "podcast_rss",
      )
      && !podcastShow?.configured
    ) {
      setActionError("启用小宇宙/喜马拉雅/小红书/微博 RSS 同步前，请先在上方「自托管 Podcast RSS 专辑配置」卡片保存专辑信息。");
      return null;
    }

    const freshNow = Date.now();
    setValidationNowMs(freshNow);
    const freshScheduleIssue = scheduleEnabled ? validateScheduledPublishAt(scheduledPublishAt, freshNow) : null;
    const enabledSet = new Set(normalizedPlatforms.filter(item => item.enabled).map(item => item.platform));
    const freshPlatformIssues = validateSocialPublishPlatforms(normalizedPlatforms, {
      requireAtLeastOneEnabled: true,
      modality: currentModality,
      durationMs: draft?.durationMs ?? null,
      sizeBytes: draft?.sizeBytes ?? null,
      ...(currentModality === "image_set" && imageItems.length > 0
        ? {
            imageCount: imageItems.length,
            imageCaptions: defaultImageCaptions,
          }
        : {}),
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
    if (!platforms || !confirmExternalPublish || (requiresBrowserBridge && probingBridge) || savingDraft) return;
    dispatchInFlightRef.current = true;

    try {
      const normalizedPlatforms = preNormalized ?? validateForDispatch();
      if (!normalizedPlatforms) return;

      if (requiresBrowserBridge && effectiveBridge.kind === "multipost" && !effectiveBridge.multipostTrusted) {
        const granted = await handleRequestMultiPostTrust();
        if (!granted) {
          setActionError("当前工作台域名尚未获得 MultiPost 扩展信任，请先授权信任域名后再推送。");
          return;
        }
      }

      const submittedMode = effectiveMode;
      const submittedScheduleEnabled = scheduleEnabled;
      const submittedScheduleLocal = scheduleLocal;
      const submittedAudioRelease = isAudioRevision ? audioRelease : undefined;
      const payloadKey = JSON.stringify({
        artifactId,
        revisionId,
        modality: currentModality,
        mode: submittedMode,
        scheduledPublishAt,
        platforms: normalizedPlatforms,
        ...(submittedAudioRelease ? { audioRelease: submittedAudioRelease } : {}),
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
        ...(isAudioRevision ? { modality: currentModality } : {}),
        ...(submittedAudioRelease ? { audioRelease: submittedAudioRelease } : {}),
      });

      // 投递单创建成功后立即清掉重试令牌，确保后续新投递生成全新的 commandId
      pendingDispatchCommandRef.current = null;
      if (mountAbortRef.current?.signal.aborted) return;

      // F36：用成功提交的规范化载荷更新基线快照，避免投递后立刻关闭抽屉误报未保存更改
      lastValidPlatformsRef.current = normalizedPlatforms;
      setBaselineSnapshot(
        buildEditableSnapshot(
          submittedMode,
          submittedScheduleEnabled,
          submittedScheduleLocal,
          normalizedPlatforms,
          submittedAudioRelease ?? null,
        ),
      );

      // 投递成功后强制复位确认勾选与二次确认弹窗，杜绝误点二次外发
      setConfirmExternalPublish(false);
      setAutoSubmitConfirmOpen(false);
      setDispatches(prev => [created, ...prev.filter(item => item.dispatchId !== created.dispatchId)]);

      const browserTargets = created.targets.filter(isBrowserExtensionTarget);
      const rssTargets = created.targets.filter(t => t.channel === "podcast_rss");
      const wechatTarget = created.targets.find(
        t => t.platform === "wechat_mp" && t.channel === "server_api",
      );

      if (rssTargets.length > 0 && typeof agentApi.getPodcastShow === "function") {
        void agentApi
          .getPodcastShow(mountAbortRef.current?.signal)
          .then(refreshed => {
            if (!mountAbortRef.current?.signal.aborted) setPodcastShow(refreshed);
          })
          .catch((err: unknown) => {
            if (!mountAbortRef.current?.signal.aborted && err instanceof Error && err.name !== "AbortError") {
              setPodcastShowError(err.message);
            }
          });
      }

      if (browserTargets.length === 0) {
        if (rssTargets.length > 0) {
          const feedHint = rssTargets[0]?.rssFeedUrl ? `（RSS：${rssTargets[0].rssFeedUrl}）` : "";
          setActionFeedback(
            `已同步写入自托管 Podcast RSS 2.0 订阅源，覆盖 ${rssTargets.length} 个已绑定播客平台${feedHint}。`,
          );
        } else if (wechatTarget?.status === "failed") {
          setActionError(wechatTarget.note ?? "微信公众号草稿箱直推失败，请核对配置与 IP 白名单。");
        } else {
          setActionFeedback(
            wechatTarget?.note
              ?? `已直推入微信公众号官方草稿箱${wechatTarget?.externalDraftId ? `（media_id=${wechatTarget.externalDraftId}）` : ""}。`,
          );
        }
      } else if (effectiveBridge.kind === "frame-extension") {
        extensionHandleRef.current?.detachView();
        reattachedUnsubRef.current?.();
        reattachedUnsubRef.current = null;
        try {
          const handle = await dispatchViaFrameExtension(created, handleTargetProgress, {
            ...(mountAbortRef.current ? { signal: mountAbortRef.current.signal } : {}),
            onReceiptError: handleReceiptError,
          });
          extensionHandleRef.current = handle;
          const rssSuffix =
            rssTargets.length > 0 ? `（同时已写入 Podcast RSS 订阅源覆盖 ${rssTargets.length} 个平台）` : "";
          const wxSuffix = wechatTarget
            ? wechatTarget.status === "failed"
              ? `（公众号直推失败：${wechatTarget.note ?? "请核对配置"}）`
              : `（公众号已直推入草稿箱${wechatTarget.externalDraftId ? ` media_id=${wechatTarget.externalDraftId}` : ""}）`
            : "";
          setActionFeedback(`已向 Frame 国内分发扩展投递 ${browserTargets.length} 个平台任务${rssSuffix}${wxSuffix}。`);
        } catch (bridgeError) {
          if (bridgeError instanceof FrameExtensionTimeoutError) {
            // F08：握手超时按结果未知处理，保留已创建的投递单与警示横幅
            setReceiptWarning(BRIDGE_TIMEOUT_UNKNOWN_MESSAGE);
            setActionFeedback("投递单已创建，但扩展未及时应答。请先核查扩展弹窗或创作者页，确认未发出后再重试。");
          } else {
            throw bridgeError;
          }
        }
      } else if (effectiveBridge.kind === "multipost" && currentModality === "video") {
        const mpResult = await dispatchViaMultiPost(created, handleTargetProgress, {
          ...(mountAbortRef.current ? { signal: mountAbortRef.current.signal } : {}),
          onReceiptError: handleReceiptError,
        });
        if (mpResult.outcome === "timeout_unknown") {
          setReceiptWarning(BRIDGE_TIMEOUT_UNKNOWN_MESSAGE);
          setActionFeedback("投递单已创建，部分平台扩展未及时应答。请先核查创作者标签页，确认未发出后再重试。");
        } else {
          setActionFeedback(`已通过 MultiPost 逐平台发起 ${browserTargets.length} 个预填核对请求。`);
        }
      } else {
        const rssPrefix =
          rssTargets.length > 0 ? `已同步写入 Podcast RSS 2.0 订阅源（${rssTargets.length} 个平台）；` : "";
        const wxPrefix = wechatTarget
          ? wechatTarget.status === "failed"
            ? `公众号直推失败（${wechatTarget.note ?? "请核查配置"}）；`
            : "公众号已服务端直推入草稿箱；"
          : "";
        setActionFeedback(`${rssPrefix}${wxPrefix}已生成投递单。当前未连接浏览器扩展，请使用下方各平台的「复制文案」与「打开创作者上传页」完成粘贴。`);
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
    if (
      dispatchInFlightRef.current
      || submitting
      || savingDraft
      || switchingAudioModality
      || (requiresBrowserBridge && probingBridge)
      || !confirmExternalPublish
    ) {
      return;
    }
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
  const hasSelectedImagesIssue = currentPlatformIssues.some(issue => issue.field === "selectedImageIndices");
  const hasImageCaptionsIssue = currentPlatformIssues.some(issue => issue.field === "imageCaptions");
  const hasAlternateTitlesIssue = currentPlatformIssues.some(issue => issue.field === "alternateTitles");
  const maxAlternateTitles = currentSpec.maxAlternateTitles ?? 0;
  const currentAlternateTitles = currentCopy?.alternateTitles ?? [];
  const currentArticleDeliveryBadge =
    currentModality === "article" ? getArticleDeliveryBadge(currentSpec.articleDeliveryMode) : null;

  const effectiveSelectedIndices = useMemo<readonly number[]>(() => {
    if (currentModality !== "image_set" || imageItems.length === 0) return [];
    if (currentCopy?.selectedImageIndices && currentCopy.selectedImageIndices.length > 0) {
      return currentCopy.selectedImageIndices;
    }
    return imageItems.map((_, idx) => idx);
  }, [currentCopy?.selectedImageIndices, currentModality, imageItems]);

  const isPureDynamicFeedTab =
    currentModality === "image_set"
    && (currentSpec.titleMaxChars === 0
      || activeTab === "weibo"
      || activeTab === "toutiao"
      || activeTab === "zhihu"
      || activeTab === "baijiahao");
  const mediaSpecIssues = useMemo(
    () =>
      currentPlatformIssues.filter(
        issue =>
          issue.field === "videoSize"
          || issue.field === "videoDuration"
          || issue.field === "articleBodyLength"
          || issue.field === "articleImages",
      ),
    [currentPlatformIssues],
  );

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
    || wechatMissingConnection
    || podcastRssMissingShow
    || switchingAudioModality
    || (requiresBrowserBridge && (isUntrustedMultiPost || probingBridge))
    || savingDraft
    || submitting;

  const primaryButtonLabel = submitting
    ? "正在推送…"
    : wechatMissingConnection
      ? "请先配置微信公众号连接"
      : podcastRssMissingShow
        ? "请先保存 Podcast RSS 专辑配置"
        : !requiresBrowserBridge && podcastRssEnabled
          ? `同步至 Podcast RSS 订阅源（${enabledCount} 平台）`
          : !requiresBrowserBridge && wechatMpEnabled
            ? currentModality === "image_set"
              ? "直推微信公众号小绿书草稿箱"
              : "直推微信公众号草稿箱"
            : effectiveBridge.kind === "none"
              ? "生成投递单并手动打开后台"
              : isUntrustedMultiPost
                ? "请先授权信任域名后推送"
                : podcastRssEnabled
                  ? `同步 RSS 并推送到 ${enabledCount} 个平台`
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

            {effectiveBridge.kind === "frame-extension" ? (
              <span className="frame-social-badge" data-tone="ready">
                <PlugZap aria-hidden="true" />
                已连接 Frame 国内分发扩展{effectiveBridge.version ? ` v${effectiveBridge.version}` : ""}
              </span>
            ) : effectiveBridge.kind === "multipost" ? (
              <span className="frame-social-badge" data-tone={effectiveBridge.multipostTrusted ? "ready" : "amber"}>
                <PlugZap aria-hidden="true" />
                已连接 MultiPost{effectiveBridge.multipostTrusted ? "" : "（待信任当前域名）"}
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
              onClick={() => void runBridgeProbe(currentModality)}
              disabled={probingBridge}
            >
              <RefreshCw aria-hidden="true" />
              {probingBridge ? "检测中…" : "重新检测"}
            </button>
          </div>

          {trustMessage ? <p className="frame-social-meta-line" role="status">{trustMessage}</p> : null}

          {effectiveBridge.kind === "none" && guideExpanded ? (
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
              <span>正在读取多平台分发草稿…</span>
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
              {/* Stage 4 音频双模态切换器（同一条 audio/* 修订可一键切换播客单集分发与商业音乐发行并独立保存草稿） */}
              {isAudioRevision ? (
                <section className="frame-social-section" aria-label="音频分发体裁切换">
                  <div className="frame-social-section-head">
                    <span className="frame-social-section-label">音频分发模式（两套草稿与伴随资产独立保存）</span>
                    {switchingAudioModality ? (
                      <span className="frame-social-meta-line" role="status">
                        正在切换音频体裁…
                      </span>
                    ) : null}
                  </div>
                  <div className="frame-social-audio-switch" role="group" aria-label="选择音频分发模式">
                    <button
                      type="button"
                      className="frame-social-audio-switch-btn"
                      aria-pressed={currentModality === "podcast_episode"}
                      disabled={savingDraft || submitting}
                      onClick={() => void handleSwitchAudioModality("podcast_episode")}
                    >
                      <strong>播客单集分发（RSS 四端同步 + 闭环预填）</strong>
                      <small>小宇宙 / 喜马拉雅 / 小红书 / 微博 RSS 一源四同步 + TME声播 / 网易 / 番茄 / 公众号预填</small>
                    </button>
                    <button
                      type="button"
                      className="frame-social-audio-switch-btn"
                      aria-pressed={currentModality === "music_release"}
                      disabled={savingDraft || submitting}
                      onClick={() => void handleSwitchAudioModality("music_release")}
                    >
                      <strong>商业音乐发行（三大音乐人三件套）</strong>
                      <small>腾讯音乐人 / 网易音乐人 / 炙热星河（musician.douyin.com）四槽位精准预填</small>
                    </button>
                  </div>

                  {audioSwitchConfirmTarget ? (
                    <div
                      className="frame-social-confirm-panel"
                      role="alertdialog"
                      aria-label="切换音频模式未保存确认"
                    >
                      <p className="frame-social-confirm-title">
                        当前音频模式下有尚未保存的更改，确定放弃未保存修改并切换至
                        {audioSwitchConfirmTarget === "music_release" ? "商业音乐发行" : "播客单集分发"}
                        吗？
                      </p>
                      <div className="frame-social-inline-actions">
                        <button
                          type="button"
                          className="frame-social-ghost-btn"
                          onClick={() => setAudioSwitchConfirmTarget(null)}
                        >
                          继续编辑
                        </button>
                        <button
                          type="button"
                          className="frame-social-danger-btn"
                          onClick={() =>
                            void handleSwitchAudioModality(audioSwitchConfirmTarget, {
                              forceDiscardDirty: true,
                            })
                          }
                        >
                          放弃修改并切换
                        </button>
                      </div>
                    </div>
                  ) : null}

                  {currentModality === "podcast_episode" ? (
                    <div className="frame-social-podcast-card" aria-label="自托管 Podcast RSS 专辑配置">
                      <div className="frame-social-section-head">
                        <span className="frame-social-field-title">自托管 Podcast RSS 2.0 专辑配置</span>
                        <span
                          className="frame-social-badge"
                          data-tone={podcastShow?.configured ? "ready" : "amber"}
                        >
                          {podcastShow?.configured
                            ? `RSS 订阅源已就绪 · 已同步 ${podcastShow.episodeCount} 期`
                            : "待初始化播客专辑"}
                        </span>
                      </div>
                      <p className="frame-social-meta-line">
                        已发布到 RSS 的播客音频与 1:1 封面自动钉入永久留存（finals），会话归档或 30 天草稿清理均不会误删线上订阅源音频。
                      </p>

                      {podcastShow?.configured && podcastShow.feedUrl ? (
                        <>
                          <div className="frame-social-rss-url-row">
                            <code className="frame-social-rss-url-code">{podcastShow.feedUrl}</code>
                            <button
                              type="button"
                              className="frame-social-ghost-btn"
                              onClick={async () => {
                                const ok = await copyTextToClipboard(podcastShow.feedUrl!);
                                if (ok) markCopied("podcast-rss-feed-url");
                                else setPodcastShowError("剪贴板写入受限，请手动选中上方 RSS 链接复制。");
                              }}
                            >
                              <Copy aria-hidden="true" />
                              {copiedKey === "podcast-rss-feed-url" ? "已复制 RSS 链接" : "复制 RSS 订阅地址"}
                            </button>
                            <button
                              type="button"
                              className="frame-social-ghost-btn"
                              disabled={savingPodcastShow}
                              onClick={() => void handleSavePodcastShow(true)}
                            >
                              <RotateCcw aria-hidden="true" />
                              轮换 RSS 链接
                            </button>
                          </div>
                          <div className="frame-social-rss-guide-grid" aria-label="四大播客平台首次 RSS 绑定说明">
                            <div>
                              <strong>小宇宙：</strong>创作者中心 → 节目设置 → 托管/导入外部 RSS 粘贴一次即可自动同步。
                            </div>
                            <div>
                              <strong>喜马拉雅：</strong>主播工作台 → 播客 RSS 认领同步 → 填入订阅链接自动抓取新单集。
                            </div>
                            <div>
                              <strong>小红书播客：</strong>创作者服务平台 → 播客专区 → 绑定自托管 RSS 自动同步音频与章节。
                            </div>
                            <div>
                              <strong>微博播客：</strong>音频/播客管理后台 → 绑定 RSS 源，后续每次推送自动轮询更新。
                            </div>
                          </div>
                        </>
                      ) : null}

                      <div className="frame-social-wechat-grid">
                        <input
                          type="text"
                          maxLength={120}
                          className="frame-social-input"
                          aria-label="播客专辑名称"
                          placeholder="播客专辑名称（必填，1–120 字）"
                          value={podcastTitleDraft}
                          onChange={event => {
                            setPodcastShowError(null);
                            setPodcastShowFeedback(null);
                            setPodcastTitleDraft(event.target.value);
                          }}
                        />
                        <input
                          type="text"
                          maxLength={80}
                          className="frame-social-input"
                          aria-label="播客作者或主播名"
                          placeholder="作者 / 主播名（必填，1–80 字）"
                          value={podcastAuthorDraft}
                          onChange={event => {
                            setPodcastShowError(null);
                            setPodcastShowFeedback(null);
                            setPodcastAuthorDraft(event.target.value);
                          }}
                        />
                        <select
                          className="frame-social-select"
                          aria-label="播客分类"
                          value={podcastCategoryDraft}
                          onChange={event => {
                            setPodcastShowError(null);
                            setPodcastShowFeedback(null);
                            setPodcastCategoryDraft(event.target.value);
                          }}
                        >
                          {PODCAST_CATEGORIES.map(cat => (
                            <option key={cat} value={cat}>
                              iTunes 分类 · {cat}
                            </option>
                          ))}
                        </select>
                        <input
                          type="email"
                          maxLength={160}
                          className="frame-social-input"
                          aria-label="播客联系邮箱"
                          placeholder="联系邮箱（选填，用于 RSS 认领验证码）"
                          value={podcastEmailDraft}
                          onChange={event => {
                            setPodcastShowError(null);
                            setPodcastShowFeedback(null);
                            setPodcastEmailDraft(event.target.value);
                          }}
                        />
                      </div>

                      <div className="frame-social-wechat-grid">
                        <select
                          className="frame-social-select"
                          aria-label="播客专辑封面"
                          value={podcastCoverKeyDraft}
                          onChange={event => {
                            setPodcastShowError(null);
                            setPodcastShowFeedback(null);
                            setPodcastCoverKeyDraft(event.target.value);
                          }}
                        >
                          <option value="">专辑 1:1 封面：暂不指定（沿用单集封面）</option>
                          {podcastCoverKeyDraft && !imageOptions.some(opt => opt.key === podcastCoverKeyDraft) ? (
                            <option value={podcastCoverKeyDraft}>已绑定专辑封面（{podcastCoverKeyDraft}）</option>
                          ) : null}
                          {imageOptions.map(opt => (
                            <option key={opt.key} value={opt.key}>
                              {opt.label}
                            </option>
                          ))}
                        </select>

                        <select
                          className="frame-social-select"
                          aria-label="本期单集封面"
                          disabled={switchingAudioModality}
                          value={
                            audioRelease.coverArtifactId && audioRelease.coverRevisionId
                              ? `${audioRelease.coverArtifactId}:${audioRelease.coverRevisionId}`
                              : ""
                          }
                          onChange={event => {
                            const pair = parseRevisionPairKey(event.target.value);
                            updateAudioRelease(prev => ({
                              ...prev,
                              coverArtifactId: pair?.artifactId ?? null,
                              coverRevisionId: pair?.revisionId ?? null,
                            }));
                          }}
                        >
                          <option value="">本期单集 1:1 封面：沿用专辑默认封面（推荐 ≥1400×1400）</option>
                          {audioRelease.coverArtifactId
                          && audioRelease.coverRevisionId
                          && !imageOptions.some(
                            opt => opt.key === `${audioRelease.coverArtifactId}:${audioRelease.coverRevisionId}`,
                          ) ? (
                            <option value={`${audioRelease.coverArtifactId}:${audioRelease.coverRevisionId}`}>
                              已绑定单集封面（{audioRelease.coverArtifactId}）
                            </option>
                          ) : null}
                          {imageOptions.map(opt => (
                            <option key={opt.key} value={opt.key}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </div>

                      <textarea
                        rows={2}
                        maxLength={4000}
                        className="frame-social-textarea"
                        aria-label="播客专辑简介"
                        placeholder="输入播客专辑简介（必填，展示在各播客客户端节目主页）"
                        value={podcastDescDraft}
                        onChange={event => {
                          setPodcastShowError(null);
                          setPodcastShowFeedback(null);
                          setPodcastDescDraft(event.target.value);
                        }}
                      />

                      <div className="frame-social-inline-actions">
                        <button
                          type="button"
                          className="frame-social-ghost-btn"
                          disabled={savingPodcastShow}
                          onClick={() => void handleSavePodcastShow(false)}
                        >
                          <Save aria-hidden="true" />
                          {savingPodcastShow ? "保存中…" : "保存播客专辑配置"}
                        </button>
                        {podcastShowFeedback ? (
                          <span className="frame-social-feedback-text" role="status">
                            {podcastShowFeedback}
                          </span>
                        ) : null}
                      </div>
                      {podcastShowError ? (
                        <p className="frame-social-error-text" role="alert">
                          {podcastShowError}
                        </p>
                      ) : null}
                    </div>
                  ) : null}

                  {currentModality === "music_release" ? (
                    <fieldset
                      disabled={switchingAudioModality}
                      style={{ display: "contents", border: 0, margin: 0, padding: 0, minInlineSize: 0 }}
                    >
                    <div className="frame-social-music-card" aria-label="商业音乐发行四件套与词曲元数据">
                      <div className="frame-social-section-head">
                        <span className="frame-social-field-title">商业音乐发行四件套槽位与词曲元数据</span>
                        <span className="frame-social-badge" data-tone="accent">
                          四槽位防错位预填
                        </span>
                      </div>

                      <div className="frame-social-slot-grid">
                        <div className="frame-social-slot-item">
                          <div className="frame-social-slot-head">
                            <span>1. 主母带音频（audio_master）</span>
                            <span className="frame-social-badge" data-tone="ready">
                              当前音轨
                            </span>
                          </div>
                          <span className="frame-social-meta-line">
                            {displayTitle} · v{displayVersion} · {draft.mimeType}
                          </span>
                        </div>

                        <div className="frame-social-slot-item">
                          <div className="frame-social-slot-head">
                            <span>2. 伴奏音频（audio_instrumental）</span>
                          </div>
                          <select
                            className="frame-social-select"
                            aria-label="伴奏音频槽位"
                            value={
                              audioRelease.instrumentalArtifactId && audioRelease.instrumentalRevisionId
                                ? `${audioRelease.instrumentalArtifactId}:${audioRelease.instrumentalRevisionId}`
                                : ""
                            }
                            onChange={event => {
                              const pair = parseRevisionPairKey(event.target.value);
                              updateAudioRelease(prev => ({
                                ...prev,
                                instrumentalArtifactId: pair?.artifactId ?? null,
                                instrumentalRevisionId: pair?.revisionId ?? null,
                              }));
                            }}
                          >
                            <option value="">暂不附带伴奏（选填 WAV / MP3）</option>
                            {audioRelease.instrumentalArtifactId
                            && audioRelease.instrumentalRevisionId
                            && !audioOptions.some(
                              opt =>
                                opt.key
                                === `${audioRelease.instrumentalArtifactId}:${audioRelease.instrumentalRevisionId}`,
                            ) ? (
                              <option
                                value={`${audioRelease.instrumentalArtifactId}:${audioRelease.instrumentalRevisionId}`}
                              >
                                已绑定伴奏（{audioRelease.instrumentalArtifactId}）
                              </option>
                            ) : null}
                            {audioOptions.map(opt => (
                              <option key={opt.key} value={opt.key}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div className="frame-social-slot-item">
                          <div className="frame-social-slot-head">
                            <span>3. 专辑封面（3000×3000 1:1）</span>
                          </div>
                          <select
                            className="frame-social-select"
                            aria-label="音乐专辑封面槽位"
                            value={
                              audioRelease.coverArtifactId && audioRelease.coverRevisionId
                                ? `${audioRelease.coverArtifactId}:${audioRelease.coverRevisionId}`
                                : ""
                            }
                            onChange={event => {
                              const pair = parseRevisionPairKey(event.target.value);
                              updateAudioRelease(prev => ({
                                ...prev,
                                coverArtifactId: pair?.artifactId ?? null,
                                coverRevisionId: pair?.revisionId ?? null,
                              }));
                            }}
                          >
                            <option value="">暂不附带专辑封面（推荐 3000×3000 无水印方图）</option>
                            {audioRelease.coverArtifactId
                            && audioRelease.coverRevisionId
                            && !imageOptions.some(
                              opt => opt.key === `${audioRelease.coverArtifactId}:${audioRelease.coverRevisionId}`,
                            ) ? (
                              <option value={`${audioRelease.coverArtifactId}:${audioRelease.coverRevisionId}`}>
                                已绑定专辑封面（{audioRelease.coverArtifactId}）
                              </option>
                            ) : null}
                            {imageOptions.map(opt => (
                              <option key={opt.key} value={opt.key}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div className="frame-social-slot-item">
                          <div className="frame-social-slot-head">
                            <span>4. 时间轴歌词（lyrics_lrc）</span>
                            {audioRelease.lyricsArtifactId ? (
                              <span className="frame-social-badge" data-tone="ready">
                                已关联 .lrc 轨
                              </span>
                            ) : null}
                          </div>
                          <label className="frame-social-checkbox-label">
                            <input
                              type="checkbox"
                              aria-label="纯音乐作品"
                              checked={Boolean(audioRelease.isInstrumental)}
                              onChange={event =>
                                updateAudioRelease(prev => ({
                                  ...prev,
                                  isInstrumental: event.target.checked,
                                }))
                              }
                            />
                            <span>纯音乐 / 无人声（免填歌词）</span>
                          </label>
                        </div>
                      </div>

                      <div className="frame-social-credits-grid">
                        <input
                          type="text"
                          maxLength={80}
                          className="frame-social-input"
                          aria-label="作词"
                          placeholder="作词（选填）"
                          value={audioRelease.lyricist ?? ""}
                          onChange={event =>
                            updateAudioRelease(prev => ({
                              ...prev,
                              lyricist: event.target.value || null,
                            }))
                          }
                        />
                        <input
                          type="text"
                          maxLength={80}
                          className="frame-social-input"
                          aria-label="作曲"
                          placeholder="作曲（选填）"
                          value={audioRelease.composer ?? ""}
                          onChange={event =>
                            updateAudioRelease(prev => ({
                              ...prev,
                              composer: event.target.value || null,
                            }))
                          }
                        />
                        <input
                          type="text"
                          maxLength={80}
                          className="frame-social-input"
                          aria-label="编曲"
                          placeholder="编曲（选填）"
                          value={audioRelease.arranger ?? ""}
                          onChange={event =>
                            updateAudioRelease(prev => ({
                              ...prev,
                              arranger: event.target.value || null,
                            }))
                          }
                        />
                        <input
                          type="text"
                          maxLength={80}
                          className="frame-social-input"
                          aria-label="演唱者"
                          placeholder="演唱 / 音乐人（选填）"
                          value={audioRelease.singer ?? ""}
                          onChange={event =>
                            updateAudioRelease(prev => ({
                              ...prev,
                              singer: event.target.value || null,
                            }))
                          }
                        />
                        <input
                          type="text"
                          maxLength={40}
                          className="frame-social-input"
                          aria-label="曲风流派"
                          placeholder="曲风（如 流行 / 独立电子）"
                          value={audioRelease.genre ?? ""}
                          onChange={event =>
                            updateAudioRelease(prev => ({
                              ...prev,
                              genre: event.target.value || null,
                            }))
                          }
                        />
                      </div>

                      {!audioRelease.isInstrumental ? (
                        <textarea
                          rows={3}
                          maxLength={20000}
                          className="frame-social-textarea"
                          aria-label="歌词正文或 LRC 时间轴"
                          placeholder="输入 [00:12.30]LRC 时间轴歌词或纯文本歌词（留空时若音轨已关联字幕轨将自动生成 .lrc 文件注入）"
                          value={audioRelease.lyricsText ?? ""}
                          onChange={event =>
                            updateAudioRelease(prev => ({
                              ...prev,
                              lyricsText: event.target.value || null,
                            }))
                          }
                        />
                      ) : null}

                      <label className="frame-social-checkbox-label">
                        <input
                          type="checkbox"
                          aria-label="包含 AI 生成或辅助创作"
                          checked={audioRelease.isAiGenerated ?? true}
                          onChange={event =>
                            updateAudioRelease(prev => ({
                              ...prev,
                              isAiGenerated: event.target.checked,
                            }))
                          }
                        />
                        <span>包含 AI 生成 / 辅助创作（发行时须由本人在音乐人后台如实勾选 AIGC 声明）</span>
                      </label>

                      <p className="frame-social-amber-note">
                        合规红线说明：Frame 绝不伪造假 DAW 分轨工程；在腾讯音乐人（y.tencent.com）、网易音乐人（creator.music.163.com）、字节炙热星河（musician.douyin.com）发行 AI 歌曲时，扩展仅预填四槽位文件与词曲信息，必须由本人核对实名认证并如实勾选 AIGC 声明与原创版权承诺，严禁未授权翻唱或克隆真人歌手声线。
                      </p>
                    </div>
                    </fieldset>
                  ) : null}
                </section>
              ) : null}

              {/* 顶部全局控制条 */}
              <fieldset
                disabled={switchingAudioModality}
                style={{ display: "contents", border: 0, margin: 0, padding: 0, minInlineSize: 0 }}
              >
              <section className="frame-social-section" aria-label="全局分发设置">
                <div className="frame-social-section-head">
                  <span className="frame-social-section-label">
                    目标平台（已选 {enabledCount} / {modalityPlatformOrder.length}）
                  </span>
                  <div className="frame-social-inline-actions">
                    <button type="button" className="frame-social-ghost-btn" onClick={handleSelectPrimaryPlatforms}>
                      主力 {primaryPlatforms.length} 平台
                    </button>
                    <button type="button" className="frame-social-ghost-btn" onClick={handleToggleAllPlatforms}>
                      {enabledCount === modalityPlatformOrder.length
                        ? "仅保留当前"
                        : `全选 ${modalityPlatformOrder.length} 平台`}
                    </button>
                    {enabledCount > 1 && enabledCount < modalityPlatformOrder.length ? (
                      <button type="button" className="frame-social-ghost-btn" onClick={handleSelectOnlyCurrent}>
                        仅选{currentSpec.shortLabel}
                      </button>
                    ) : null}
                  </div>
                </div>

                <div className="frame-social-platform-matrix" role="group" aria-label="目标平台勾选">
                  <div className="frame-social-platform-tier">
                    <span className="frame-social-tier-label">主力平台（{primaryPlatforms.length}）</span>
                    <div className="frame-social-platform-pills">
                      {platforms
                        .filter(item => primaryPlatformSet.has(item.platform))
                        .map(item => {
                          const spec = getPlatformSpecForModality(item.platform, currentModality);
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
                  </div>

                  {extendedPlatforms.length > 0 ? (
                    <div className="frame-social-platform-tier">
                      <div className="frame-social-tier-head">
                        <span className="frame-social-tier-label">扩展矩阵（{extendedPlatforms.length}）</span>
                        <span className="frame-social-tier-hint">首次推送按需授权对应创作者域名</span>
                      </div>
                      <div className="frame-social-platform-pills">
                        {platforms
                          .filter(item => !primaryPlatformSet.has(item.platform))
                          .map(item => {
                            const spec = getPlatformSpecForModality(item.platform, currentModality);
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
                    </div>
                  ) : null}

                  {currentModality === "article" ? (
                    <div className="frame-social-article-legend" aria-label="长文投递通道分类说明">
                      <span className="frame-social-badge" data-tone="ready">
                        官方草稿 API
                      </span>
                      <span>公众号免扩展直推</span>
                      <span className="frame-social-badge">原生文档导入</span>
                      <span>知乎 / 百度文库 .docx</span>
                      <span className="frame-social-badge" data-tone="accent">
                        富文本带图预填 L2+L1
                      </span>
                      <span>百家号 / 头条 / B站 / 抖音 / 企鹅号 / 大鱼号 / 生活号+ / 微博</span>
                    </div>
                  ) : null}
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
                          : effectiveBridge.kind === "multipost"
                            ? "MultiPost 桥接仅支持预填后人工核对，不会弹出扩展自动发布确认"
                            : effectiveBridge.kind === "frame-extension"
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

                {effectiveBridge.kind === "multipost" && effectiveMode === "prefill_review" && scheduleEnabled ? (
                  <p className="frame-social-amber-note">
                    兼容说明：原版 MultiPost 传入定时时间会强制触发自动点击发布；MultiPost 桥接仅支持「预填核对」模式且不会传入定时参数，请在后台核对时手动勾选定时时间。
                  </p>
                ) : null}
              </section>

              {/* 套图缩略图总览条与一键打包 ZIP 下载 */}
              {currentModality === "image_set" && imageItems.length > 0 ? (
                <section className="frame-social-section" aria-label="套图缩略图总览">
                  <div className="frame-social-section-head">
                    <span className="frame-social-section-label">
                      套图卡片总览（共 {imageItems.length} 张 · {draft.width ?? 1080}×{draft.height ?? 1440}）
                    </span>
                    <a
                      className="frame-social-ext-link"
                      href={`/api/agent/v1/artifacts/${encodeURIComponent(artifactId)}/revisions/${encodeURIComponent(revisionId)}/images.zip`}
                      download
                    >
                      打包下载套图 (.zip)
                    </a>
                  </div>
                  <div className="frame-social-gallery-strip">
                    {imageItems.map((img, idx) => (
                      <div key={img.itemId || idx} className="frame-social-gallery-thumb">
                        <img
                          src={`/api/agent/v1/blobs/${encodeURIComponent(img.blobId)}/content`}
                          alt={img.caption || `第 ${idx + 1} 张图卡`}
                          loading="lazy"
                        />
                        <span className="frame-social-gallery-index">{pad2(idx + 1)}</span>
                      </div>
                    ))}
                  </div>
                </section>
              ) : null}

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
                    {currentArticleDeliveryBadge ? (
                      <>
                        <span
                          className="frame-social-badge"
                          data-tone={
                            currentArticleDeliveryBadge.tone === "neutral"
                              ? undefined
                              : currentArticleDeliveryBadge.tone
                          }
                        >
                          {currentArticleDeliveryBadge.label}
                        </span>{" "}
                      </>
                    ) : null}
                    {currentSpec.helperHint}
                    {currentModality === "video" ? `（推荐封面 ${currentSpec.preferredCoverRatio}` : ""}
                    {currentModality === "video" && currentSpec.requiresOptionalPermission
                      ? " · 扩展按需授权域名）"
                      : currentModality === "video"
                        ? "）"
                        : currentSpec.channel === "podcast_rss"
                          ? "（自托管 Podcast RSS 自动同步 · 无需浏览器扩展）"
                          : currentSpec.channel === "server_api"
                            ? "（服务端 API 直推 · 无需浏览器扩展）"
                            : currentSpec.requiresOptionalPermission
                              ? "（扩展按需授权域名）"
                              : ""}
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
                      {currentSpec.channel === "server_api" ? "打开公众平台后台" : "打开创作者上传页"}
                      <ExternalLink aria-hidden="true" />
                    </a>
                  </div>
                </div>

                {(currentModality === "article" || currentModality === "image_set")
                && (activeTab === "wechat_mp" || wechatMpEnabled) ? (
                  <div className="frame-social-wechat-card" aria-label="微信公众号草稿连接">
                    <div className="frame-social-section-head">
                      <span className="frame-social-field-title">微信公众号官方草稿箱连接</span>
                      <span
                        className="frame-social-badge"
                        data-tone={wechatConn?.configured ? "ready" : "amber"}
                      >
                        {wechatConn?.configured ? `已连接 ${wechatConn.appId}` : "待配置 AppID / AppSecret"}
                      </span>
                    </div>
                    <p className="frame-social-meta-line">
                      个人未认证订阅号同样支持官方草稿箱直推；需将服务器出口 IP
                      {wechatConn?.egressIpHint ? `（${wechatConn.egressIpHint}）` : ""}
                      加入「微信公众平台 → 设置与开发 → 基本配置 → IP 白名单」。
                    </p>
                    <div className="frame-social-wechat-grid">
                      <input
                        type="text"
                        className="frame-social-input"
                        aria-label="微信公众号 AppID"
                        placeholder="AppID（如 wx1234567890abcdef）"
                        value={wechatAppIdDraft}
                        onChange={event => {
                          setWechatConnError(null);
                          setWechatConnFeedback(null);
                          setWechatAppIdDraft(event.target.value);
                        }}
                      />
                      <input
                        type="password"
                        autoComplete="new-password"
                        className="frame-social-input"
                        aria-label="微信公众号 AppSecret"
                        placeholder={
                          wechatConn?.configured
                            ? "AppSecret 已加密保存（留空保持不变）"
                            : "AppSecret（加密存储，不回显）"
                        }
                        value={wechatSecretDraft}
                        onChange={event => {
                          setWechatConnError(null);
                          setWechatConnFeedback(null);
                          setWechatSecretDraft(event.target.value);
                        }}
                      />
                      <input
                        type="text"
                        maxLength={16}
                        className="frame-social-input"
                        aria-label="公众号默认作者"
                        placeholder="默认作者（选填，≤16 字）"
                        value={wechatAuthorDraft}
                        onChange={event => {
                          setWechatConnError(null);
                          setWechatConnFeedback(null);
                          setWechatAuthorDraft(event.target.value);
                        }}
                      />
                    </div>
                    <div className="frame-social-inline-actions">
                      <button
                        type="button"
                        className="frame-social-ghost-btn"
                        disabled={savingWechatConn}
                        onClick={() => void handleSaveWechatConnection()}
                      >
                        <Save aria-hidden="true" />
                        {savingWechatConn ? "保存中…" : "保存公众号连接"}
                      </button>
                      {wechatConn?.configured ? (
                        <button
                          type="button"
                          className="frame-social-ghost-btn"
                          disabled={savingWechatConn}
                          onClick={() => void handleDeleteWechatConnection()}
                        >
                          断开连接
                        </button>
                      ) : null}
                      {wechatConnFeedback ? (
                        <span className="frame-social-feedback-text" role="status">
                          {wechatConnFeedback}
                        </span>
                      ) : null}
                    </div>
                    {wechatConnError ? (
                      <p className="frame-social-error-text" role="alert">
                        {wechatConnError}
                      </p>
                    ) : null}
                  </div>
                ) : null}

                {mediaSpecIssues.length > 0 ? (
                  <div role="alert">
                    {mediaSpecIssues.map(issue => (
                      <p key={issue.message} className="frame-social-error-text">
                        {issue.message}
                      </p>
                    ))}
                  </div>
                ) : null}

                {/* Stage 3 平台可视化选图器（当套图张数超出当前平台上限或已显式设置子集时展示） */}
                {currentModality === "image_set"
                && imageItems.length > 0
                && ((currentSpec.maxImages ?? 35) < imageItems.length || currentCopy.selectedImageIndices !== undefined) ? (
                  <div className="frame-social-picker-box" role="group" aria-label="平台选图器">
                    <div className="frame-social-section-head">
                      <span className="frame-social-field-title">
                        平台选图器（已选 {effectiveSelectedIndices.length} / {imageItems.length} 张，上限{" "}
                        {currentSpec.maxImages ?? 35} 张
                        {(currentSpec.minImages ?? 1) > 1 ? `，最少 ${currentSpec.minImages} 张` : ""}）
                      </span>
                      <div className="frame-social-inline-actions">
                        <button
                          type="button"
                          className="frame-social-ghost-btn"
                          onClick={() => {
                            const limit = Math.min(currentSpec.maxImages ?? 35, imageItems.length);
                            updatePlatformCopy(activeTab, prev => ({
                              ...prev,
                              selectedImageIndices: toNonEmptyIndices(Array.from({ length: limit }, (_, i) => i)),
                            }));
                          }}
                        >
                          选前 {Math.min(currentSpec.maxImages ?? 35, imageItems.length)} 张
                        </button>
                        {imageItems.length > (currentSpec.maxImages ?? 35) && (currentSpec.maxImages ?? 35) >= 2 ? (
                          <button
                            type="button"
                            className="frame-social-ghost-btn"
                            onClick={() => {
                              const maxK = currentSpec.maxImages ?? 35;
                              const core = [
                                ...Array.from({ length: maxK - 1 }, (_, i) => i),
                                imageItems.length - 1,
                              ];
                              updatePlatformCopy(activeTab, prev => ({
                                ...prev,
                                selectedImageIndices: toNonEmptyIndices(core),
                              }));
                            }}
                          >
                            选首尾核心 {currentSpec.maxImages} 张
                          </button>
                        ) : null}
                      </div>
                    </div>
                    <p className="frame-social-meta-line">
                      已从 {imageItems.length} 张中选定 {effectiveSelectedIndices.length} 张（点击卡片切换保留项并按 P1→PK 严格保序投递，绝不静默截断）。
                    </p>
                    <div className="frame-social-picker-grid">
                      {imageItems.map((img, idx) => {
                        const orderPos = effectiveSelectedIndices.indexOf(idx);
                        const selected = orderPos >= 0;
                        return (
                          <button
                            key={img.itemId || idx}
                            type="button"
                            className="frame-social-picker-card"
                            aria-pressed={selected}
                            aria-label={`选择第 ${idx + 1} 张卡片`}
                            onClick={() => {
                              updatePlatformCopy(activeTab, prev => {
                                const current =
                                  prev.selectedImageIndices && prev.selectedImageIndices.length > 0
                                    ? [...prev.selectedImageIndices]
                                    : imageItems.map((_, i) => i);
                                const exists = current.includes(idx);
                                if (exists) {
                                  if (current.length <= 1) {
                                    setActionError("至少需保留 1 张图片卡片；如需更换请先勾选其他卡片。");
                                    return prev;
                                  }
                                  return {
                                    ...prev,
                                    selectedImageIndices: toNonEmptyIndices(current.filter(i => i !== idx)),
                                  };
                                }
                                const next = [...current, idx].sort((a, b) => a - b);
                                return {
                                  ...prev,
                                  selectedImageIndices: toNonEmptyIndices(next),
                                };
                              });
                            }}
                          >
                            <img
                              src={`/api/agent/v1/blobs/${encodeURIComponent(img.blobId)}/content`}
                              alt={img.caption || `第 ${idx + 1} 张图卡`}
                              loading="lazy"
                            />
                            <span className="frame-social-gallery-index">#{pad2(idx + 1)}</span>
                            {selected ? <span className="frame-social-picker-order">P{orderPos + 1}</span> : null}
                          </button>
                        );
                      })}
                    </div>
                    {hasSelectedImagesIssue ? (
                      <div role="alert">
                        {currentPlatformIssues
                          .filter(issue => issue.field === "selectedImageIndices")
                          .map(issue => (
                            <p key={issue.message} className="frame-social-error-text">
                              {issue.message}
                            </p>
                          ))}
                      </div>
                    ) : null}
                  </div>
                ) : hasSelectedImagesIssue ? (
                  <div role="alert">
                    {currentPlatformIssues
                      .filter(issue => issue.field === "selectedImageIndices")
                      .map(issue => (
                        <p key={issue.message} className="frame-social-error-text">
                          {issue.message}
                        </p>
                      ))}
                  </div>
                ) : null}

                {/* Stage 3 逐图图注编辑区（企鹅号组图 5–200 字必填 / 大鱼号图集图注） */}
                {currentModality === "image_set"
                && imageItems.length > 0
                && (currentSpec.requiresPerImageCaption || activeTab === "dayu") ? (
                  <div className="frame-social-captions-box" aria-label="逐图图注编辑">
                    <div className="frame-social-section-head">
                      <span className="frame-social-field-title">
                        逐图图注（已选 {effectiveSelectedIndices.length} 张
                        {currentSpec.requiresPerImageCaption ? " · 必填 5–200 字/图" : " · 可选图注"}）
                      </span>
                      <button
                        type="button"
                        className="frame-social-ghost-btn"
                        aria-expanded={captionsExpanded || hasImageCaptionsIssue || Boolean(currentSpec.requiresPerImageCaption)}
                        onClick={() => setCaptionsExpanded(prev => !prev)}
                      >
                        {captionsExpanded || hasImageCaptionsIssue || currentSpec.requiresPerImageCaption
                          ? "收起图注列表"
                          : "展开微调逐图图注"}
                      </button>
                    </div>
                    {captionsExpanded || hasImageCaptionsIssue || currentSpec.requiresPerImageCaption ? (
                      <div className="frame-social-caption-list">
                        {effectiveSelectedIndices.map(cardIdx => {
                          const baseCap = imageItems[cardIdx]?.caption ?? "";
                          const val = currentCopy.imageCaptions?.[cardIdx] ?? baseCap;
                          const capLen = countChars(val.trim());
                          const invalid = Boolean(
                            currentSpec.requiresPerImageCaption && (capLen < 5 || capLen > 200),
                          );
                          return (
                            <div key={cardIdx} className="frame-social-caption-row">
                              <span className="frame-social-caption-idx">#{pad2(cardIdx + 1)}</span>
                              <input
                                type="text"
                                className="frame-social-input"
                                aria-label={`第 ${cardIdx + 1} 张图注`}
                                value={val}
                                placeholder="输入该张图片说明（5–200 字）"
                                onChange={event => {
                                  const nextText = event.target.value;
                                  updatePlatformCopy(activeTab, prev => {
                                    const nextArr = imageItems.map(
                                      (item, i) => prev.imageCaptions?.[i] ?? item.caption ?? "",
                                    );
                                    nextArr[cardIdx] = nextText;
                                    return {
                                      ...prev,
                                      imageCaptions: nextArr,
                                    };
                                  });
                                }}
                              />
                              <output className="frame-social-char-counter" data-invalid={invalid ? "true" : "false"}>
                                {capLen} / 200
                              </output>
                            </div>
                          );
                        })}
                      </div>
                    ) : null}
                    {hasImageCaptionsIssue ? (
                      <div role="alert">
                        {currentPlatformIssues
                          .filter(issue => issue.field === "imageCaptions")
                          .map(issue => (
                            <p key={issue.message} className="frame-social-error-text">
                              {issue.message}
                            </p>
                          ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {/* 标题（纯动态无标题平台如微博多图/微头条/知乎想法/百家动态自动隐藏独立标题框，聚焦动态正文与 #话题#） */}
                {!isPureDynamicFeedTab ? (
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
                ) : (
                  <p className="frame-social-meta-line">
                    {currentSpec.label}当前采用纯动态正文发布（无需填写独立标题，请直接编辑下方动态正文与话题标签）。
                  </p>
                )}

                {/* Stage 5 A/B 多候选标题编辑器（今日头条最多 +5 条共 6 标题 A/B，百家号双标题最多 +1 条） */}
                {maxAlternateTitles > 0 ? (
                  <div
                    className="frame-social-alt-titles-box"
                    role="group"
                    aria-label="A/B 候选标题编辑器"
                  >
                    <div className="frame-social-section-head">
                      <span className="frame-social-field-title">
                        {maxAlternateTitles === 1
                          ? "双标题 A/B 候选（最多 +1 条候选标题）"
                          : `多标题 A/B 候选（最多 +${maxAlternateTitles} 条，含主标题共 ${maxAlternateTitles + 1} 条）`}
                      </span>
                      <div className="frame-social-inline-actions">
                        <button
                          type="button"
                          className="frame-social-ghost-btn"
                          onClick={() => {
                            const suggestedCount = maxAlternateTitles === 1 ? 1 : Math.min(3, maxAlternateTitles);
                            const derived = deriveAlternateTitlesFromCopy({
                              mainTitle: currentCopy.title,
                              description: currentCopy.description,
                              fallbackTitle: draft.videoTitle,
                              maxCount: Math.max(suggestedCount, currentAlternateTitles.length),
                              minChars: currentSpec.titleMinChars,
                              maxChars: currentSpec.titleMaxChars,
                            });
                            if (derived.length > 0) {
                              updatePlatformCopy(activeTab, prev => ({
                                ...prev,
                                alternateTitles: derived.slice(0, maxAlternateTitles),
                              }));
                            }
                          }}
                        >
                          <Sparkles aria-hidden="true" />
                          一键派生候选标题
                        </button>
                        <button
                          type="button"
                          className="frame-social-ghost-btn"
                          disabled={currentAlternateTitles.length >= maxAlternateTitles}
                          onClick={() => {
                            if (currentAlternateTitles.length >= maxAlternateTitles) return;
                            const existingSet = new Set(
                              [currentCopy.title.trim(), ...currentAlternateTitles.map(t => t.trim())].filter(Boolean),
                            );
                            const pool = deriveAlternateTitlesFromCopy({
                              mainTitle: currentCopy.title,
                              description: currentCopy.description,
                              fallbackTitle: draft.videoTitle,
                              maxCount: maxAlternateTitles,
                              minChars: currentSpec.titleMinChars,
                              maxChars: currentSpec.titleMaxChars,
                            });
                            const nextCandidate = pool.find(item => !existingSet.has(item)) ?? "";
                            updatePlatformCopy(activeTab, prev => ({
                              ...prev,
                              alternateTitles: [...(prev.alternateTitles ?? []), nextCandidate],
                            }));
                          }}
                        >
                          添加候选标题
                        </button>
                        <output
                          className="frame-social-char-counter"
                          data-invalid={hasAlternateTitlesIssue ? "true" : "false"}
                        >
                          {currentAlternateTitles.length} / {maxAlternateTitles}
                        </output>
                      </div>
                    </div>

                    {currentAlternateTitles.length > 0 ? (
                      <div className="frame-social-alt-title-list">
                        {currentAlternateTitles.map((altValue, idx) => {
                          const trimmedAlt = altValue.trim();
                          const altLen = countChars(trimmedAlt);
                          const minAlt = Math.max(1, currentSpec.titleMinChars);
                          const isDuplicate =
                            trimmedAlt.length > 0
                            && (trimmedAlt === currentCopy.title.trim()
                              || currentAlternateTitles.some((other, j) => j < idx && other.trim() === trimmedAlt));
                          const rowInvalid =
                            altLen < minAlt || altLen > currentSpec.titleMaxChars || isDuplicate;
                          return (
                            <div key={idx} className="frame-social-alt-title-row">
                              <span className="frame-social-caption-idx">候选 {idx + 1}</span>
                              <input
                                type="text"
                                className="frame-social-input"
                                aria-label={`候选标题 ${idx + 1}`}
                                aria-invalid={rowInvalid ? "true" : "false"}
                                value={altValue}
                                placeholder={`输入${currentSpec.label}候选标题（${minAlt}–${currentSpec.titleMaxChars} 字，不可重复）`}
                                onChange={event => {
                                  const nextVal = event.target.value;
                                  updatePlatformCopy(activeTab, prev => {
                                    const nextList = [...(prev.alternateTitles ?? [])];
                                    nextList[idx] = nextVal;
                                    return {
                                      ...prev,
                                      alternateTitles: nextList,
                                    };
                                  });
                                }}
                              />
                              <output
                                className="frame-social-char-counter"
                                data-invalid={rowInvalid ? "true" : "false"}
                              >
                                {altLen} / {currentSpec.titleMaxChars}
                              </output>
                              <button
                                type="button"
                                className="frame-social-ghost-btn"
                                aria-label={`删除候选标题 ${idx + 1}`}
                                onClick={() => {
                                  updatePlatformCopy(activeTab, prev => {
                                    const nextList = (prev.alternateTitles ?? []).filter((_, j) => j !== idx);
                                    return {
                                      ...prev,
                                      alternateTitles: nextList,
                                    };
                                  });
                                }}
                              >
                                删除
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="frame-social-meta-line">
                        暂未配置额外候选标题；可点击「一键派生候选标题」或「添加候选标题」开启平台标题 A/B 分发测试。
                      </p>
                    )}

                    {hasAlternateTitlesIssue ? (
                      <div role="alert">
                        {currentPlatformIssues
                          .filter(issue => issue.field === "alternateTitles")
                          .map(issue => (
                            <p key={issue.message} className="frame-social-error-text">
                              {issue.message}
                            </p>
                          ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {/* Stage 5 搜索 / AI GEO 摘要前置与外链私域导流确定性净化卡片 */}
                {currentModality === "article"
                && (currentSpec.sanitizeExternalLinks || activeTab === "baijiahao" || activeTab === "toutiao") ? (
                  <div className="frame-social-geo-card" aria-label="GEO 与外链导流合规设置">
                    {currentSpec.sanitizeExternalLinks ? (
                      <p className="frame-social-geo-rule-note">
                        <strong>自动剥离非白名单外链与私域导流词（保护代码块）：</strong>
                        推送富文本前由服务端确定性净化外部超链接、裸网址/网盘分享（含提取码）与微信号/QQ群/手机号等导流表达，完整豁免围栏代码块与行内代码。
                      </p>
                    ) : null}
                    {activeTab === "baijiahao" || activeTab === "toutiao" ? (
                      <label className="frame-social-checkbox-label">
                        <input
                          type="checkbox"
                          checked={Boolean(currentCopy.geoSummaryLead)}
                          onChange={event =>
                            updatePlatformCopy(activeTab, prev => ({
                              ...prev,
                              geoSummaryLead: event.target.checked,
                            }))
                          }
                        />
                        <span>前置 GEO 核心摘要导语（在正文顶部生成结构化结论引用块，提升搜索与 AI 引擎摘录）</span>
                      </label>
                    ) : null}
                  </div>
                ) : null}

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

                {/* 话题标签芯片编辑（最大标签数为 0 的平台如微信公众号隐藏输入框） */}
                {currentSpec.maxTags > 0 ? (
                  <div className="frame-social-field">
                    <div className="frame-social-field-head">
                      <label htmlFor={tagInputId}>
                        话题标签{currentSpec.doubleHashTag ? "（双井号 #话题# 格式）" : ""}
                      </label>
                      <output className="frame-social-char-counter" data-invalid={hasTagsIssue ? "true" : "false"}>
                        {currentCopy.tags.length} / {currentSpec.maxTags}
                      </output>
                    </div>
                    {currentCopy.tags.length > 0 ? (
                      <div className="frame-social-tags-wrap">
                        {currentCopy.tags.map(tag => (
                          <span key={tag} className="frame-social-tag-chip">
                            <span>{currentSpec.doubleHashTag ? `#${tag}#` : `#${tag}`}</span>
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
                ) : null}

                {/* B站专属视频分区（图文动态无需选择视频投稿分区） */}
                {currentModality === "video" && activeTab === "bilibili" ? (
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

                {/* 原创声明 + 视频专属封面关键帧时刻 */}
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

                    {currentModality === "video" ? (
                      <>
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
                      </>
                    ) : null}
                  </div>

                  {currentModality === "video" && draft.blobId ? (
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
                  ) : null}
                </div>

                {/* 编辑区底部辅助动作 */}
                <div className="frame-social-editor-footer">
                  <div className="frame-social-inline-actions">
                    <button
                      type="button"
                      className="frame-social-ghost-btn"
                      disabled={savingDraft || submitting || switchingAudioModality}
                      onClick={() => void handleSaveDraft(false)}
                    >
                      <Save aria-hidden="true" />
                      {savingDraft ? "保存中…" : "保存草稿"}
                    </button>
                    <button
                      type="button"
                      className="frame-social-ghost-btn"
                      disabled={savingDraft || submitting || switchingAudioModality}
                      onClick={() => void handleSaveDraft(true)}
                    >
                      <RotateCcw aria-hidden="true" />
                      恢复智能初稿
                    </button>
                    <button
                      type="button"
                      className="frame-social-ghost-btn"
                      onClick={() => void handleCopyBundle(`editor-${activeTab}`, currentCopy, currentSpec.doubleHashTag)}
                    >
                      <Copy aria-hidden="true" />
                      {copiedKey === `editor-${activeTab}` ? "已复制完整文案" : "一键复制本平台完整文案"}
                    </button>
                  </div>
                </div>
              </section>
              </fieldset>

              {/* 公众号已发表链接跨端联动辅助栏（小红书写长文切卡 + 视频号扩展链接） */}
              {currentModality === "article" ? (
                <section className="frame-social-section" aria-label="公众号已发表链接跨端联动">
                  <div className="frame-social-section-head">
                    <span className="frame-social-section-label">公众号已发表链接跨端联动</span>
                    <span className="frame-social-meta-line">发表公众号后粘贴链接一键转小红书多图卡或视频号扩展链接</span>
                  </div>
                  <div className="frame-social-tag-input-row">
                    <input
                      type="url"
                      className="frame-social-input"
                      aria-label="已发表微信公众号文章链接"
                      placeholder="粘贴 https://mp.weixin.qq.com/s/..."
                      value={publishedWechatUrl}
                      onChange={event => setPublishedWechatUrl(event.target.value)}
                    />
                  </div>
                  <div className="frame-social-inline-actions">
                    <button
                      type="button"
                      className="frame-social-ghost-btn"
                      disabled={!publishedWechatUrl.trim()}
                      onClick={() => void handleCrossPostWechatLink("xiaohongshu")}
                    >
                      <ExternalLink aria-hidden="true" />
                      复制链接并打开小红书「写长文」
                    </button>
                    <button
                      type="button"
                      className="frame-social-ghost-btn"
                      disabled={!publishedWechatUrl.trim()}
                      onClick={() => void handleCrossPostWechatLink("weixin_channels")}
                    >
                      <ExternalLink aria-hidden="true" />
                      复制链接并打开视频号发表页
                    </button>
                  </div>
                </section>
              ) : null}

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
                      const dispatchModality: SocialPublishModality = latestDispatch.modality ?? currentModality;
                      const spec = getPlatformSpecForModality(target.platform, dispatchModality);
                      const isRssTarget = target.channel === "podcast_rss";
                      const statusMeta =
                        isRssTarget && (target.status === "submitted" || target.status === "prefilled")
                          ? ({ label: "RSS 已同步就绪", tone: "ready" } as const)
                          : TARGET_STATUS_META[target.status];
                      const copyKey = `dispatch-${latestDispatch.dispatchId}-${target.platform}`;
                      const rssCopyKey = `dispatch-rss-${latestDispatch.dispatchId}-${target.platform}`;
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
                              {isRssTarget && target.rssFeedUrl ? (
                                <button
                                  type="button"
                                  className="frame-social-ghost-btn"
                                  onClick={async () => {
                                    const ok = await copyTextToClipboard(target.rssFeedUrl!);
                                    if (ok) markCopied(rssCopyKey);
                                    else setActionError("当前浏览器限制剪贴板自动复制，请手动复制上方 RSS 链接。");
                                  }}
                                >
                                  <Copy aria-hidden="true" />
                                  {copiedKey === rssCopyKey ? "已复制 RSS" : "复制 RSS 链接"}
                                </button>
                              ) : null}
                              <button
                                type="button"
                                className="frame-social-ghost-btn"
                                onClick={() =>
                                  void handleCopyBundle(copyKey, target, target.doubleHashTag ?? spec.doubleHashTag)
                                }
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
                                {isRssTarget ? "打开播客管理后台" : "打开创作者上传页"}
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
