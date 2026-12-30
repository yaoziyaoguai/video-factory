import type {
  DomesticVideoPlatform,
  SocialPublishDispatch,
  SocialPublishDispatchTarget,
  SocialPublishDispatchTargetStatus,
  SocialPublishModality,
  SocialPublishMode,
  SocialPublishPlatformCopy,
} from "../../shared/agent/generated/contracts.js";
import {
  ALL_DOMESTIC_PLATFORM_ORDER,
  countChars,
  DOMESTIC_PLATFORM_SPECS,
  formatBeijingDateTime,
  FRAME_CN_PUBLISHER_CHANNEL,
  sanitizeTopicTag,
  sliceChars,
  type FramePublisherBridgeDispatchPayload,
  type FramePublisherExtensionToPageMessage,
  type FramePublisherPageToExtensionMessage,
} from "../../shared/agent/social-publish-rules.js";
import { agentApi } from "./api.js";

export const MULTIPOST_ACTION_CHECK_STATUS = "MULTIPOST_EXTENSION_CHECK_SERVICE_STATUS" as const;
export const MULTIPOST_ACTION_TRUST_DOMAIN = "MULTIPOST_EXTENSION_REQUEST_TRUST_DOMAIN" as const;
export const MULTIPOST_ACTION_PUBLISH = "MULTIPOST_EXTENSION_PUBLISH" as const;

export const RECEIPT_NOTE_MAX_CHARS = 500;
export const BRIDGE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
/** Frame 扩展进入 auto_submit 模式必须同时具备的三项能力声明。 */
export const FRAME_EXTENSION_REQUIRED_AUTO_SUBMIT_CAPABILITIES = [
  "server_authoritative_dispatch",
  "extension_auto_submit_confirm",
  "bridge_token",
] as const;
export const BRIDGE_TIMEOUT_UNKNOWN_MESSAGE =
  "扩展未及时应答，请先核查扩展弹窗或创作者页，确认未发出后再重试。" as const;
const DISPATCH_GUARD_MAX_TTL_MS = 65 * 60 * 1000;
const RECEIPT_RETRY_DELAY_MS = 500;

export type PublishBridgeKind = "frame-extension" | "multipost" | "none";
export type BridgeDispatchOutcome = "ok" | "timeout_unknown" | "failed";

/** 握手或回执超时代表结果未知，调用方绝不能据此伪造 failed 回执或盲目重发。 */
export class FrameExtensionTimeoutError extends Error {
  readonly outcome = "timeout_unknown" as const;
  readonly timedOut = true as const;
  constructor(message: string = BRIDGE_TIMEOUT_UNKNOWN_MESSAGE) {
    super(message);
    this.name = "FrameExtensionTimeoutError";
  }
}

export interface PublishBridgeDetection {
  readonly kind: PublishBridgeKind;
  readonly version: string | null;
  readonly capabilities: readonly string[];
  /** MultiPost 模式下当前域名是否已获扩展信任；未信任时须先完成信任授权。 */
  readonly multipostTrusted: boolean;
  /** 仅当检测到具备全部三项安全能力的 Frame 扩展时才为 true。 */
  readonly autoSubmitSupported: boolean;
}

export interface MultiPostDispatchResult {
  readonly outcome: BridgeDispatchOutcome;
  readonly timedOutPlatforms: DomesticVideoPlatform[];
  readonly failedPlatforms: DomesticVideoPlatform[];
}

export function hasFrameAutoSubmitCapabilities(capabilities: readonly string[]): boolean {
  const capSet = new Set(capabilities);
  return FRAME_EXTENSION_REQUIRED_AUTO_SUBMIT_CAPABILITIES.every(cap => capSet.has(cap));
}

export function supportsAutoSubmit(bridge: PublishBridgeDetection): boolean {
  return bridge.kind === "frame-extension" && hasFrameAutoSubmitCapabilities(bridge.capabilities);
}

export interface SocialPublishTargetProgress {
  readonly dispatchId: string;
  readonly platform: DomesticVideoPlatform;
  readonly status: SocialPublishDispatchTargetStatus;
  readonly note: string | null;
  /** 当回执成功写回服务端后附带服务端返回的最新投递单。 */
  readonly syncedDispatch?: SocialPublishDispatch;
}

export interface DispatchViewSubscriber {
  onProgress?: ((progress: SocialPublishTargetProgress) => void) | undefined;
  onReceiptError?: ((platform: DomesticVideoPlatform, error: unknown) => void) | undefined;
}

export interface FrameExtensionDispatchHandle {
  /** 仅解绑当前 UI 抽屉视图回调，后台回执落库守护继续运行直到所有目标平台到达终态或票据过期。 */
  detachView(): void;
  /** 完全终止该投递单的 window.message 监听与后台守护。 */
  unsubscribe(): void;
  /** 等待当前已入队的回执持久化请求全部收尾。 */
  flushReceipts(): Promise<void>;
}

const VALID_PLATFORMS = new Set<string>(ALL_DOMESTIC_PLATFORM_ORDER);

/** 判断投递目标是否需要交由浏览器扩展打开标签页预填（排除服务端 API 与自托管 Podcast RSS 同步通道）。 */
export function isBrowserExtensionTarget(
  target: Pick<SocialPublishDispatchTarget, "platform" | "channel">,
): boolean {
  if (target.channel !== undefined) {
    return target.channel === "browser_extension";
  }
  return DOMESTIC_PLATFORM_SPECS[target.platform].channel === "browser_extension";
}
const VALID_TARGET_STATUSES = new Set<SocialPublishDispatchTargetStatus>([
  "pending",
  "opened",
  "uploading",
  "prefilled",
  "submitted",
  "failed",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isValidPlatform(value: unknown): value is DomesticVideoPlatform {
  return typeof value === "string" && VALID_PLATFORMS.has(value);
}

function isValidTargetStatus(value: unknown): value is SocialPublishDispatchTargetStatus {
  return typeof value === "string" && VALID_TARGET_STATUSES.has(value as SocialPublishDispatchTargetStatus);
}

function newBridgeRequestId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

/** 生成单次扩展投递会话专用的高熵随机 bridgeToken（24 字节 base64url，32 字符，匹配 ^[A-Za-z0-9_-]{16,128}$）。 */
export function generateBridgeToken(): string {
  if (typeof globalThis.crypto === "undefined" || typeof globalThis.crypto.getRandomValues !== "function") {
    throw new Error("当前浏览器环境缺少安全的随机数生成器，无法建立扩展桥接令牌。");
  }
  const bytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(bytes);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  const token = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  if (!BRIDGE_TOKEN_PATTERN.test(token)) {
    throw new Error("生成的扩展桥接令牌格式无效。");
  }
  return token;
}

/** 回执持久化瞬态失败时按同一 commandId 退避重试一次，利用服务端幂等避免重复记录。 */
async function recordReceiptWithRetry(
  dispatchId: string,
  input: {
    commandId: string;
    platform: DomesticVideoPlatform;
    status: SocialPublishDispatchTargetStatus;
    note: string | null;
  },
  retryDelayMs = RECEIPT_RETRY_DELAY_MS,
): Promise<SocialPublishDispatch> {
  try {
    return await agentApi.recordSocialPublishReceipt(dispatchId, input);
  } catch {
    await new Promise<void>(resolve => {
      if (typeof window !== "undefined") {
        window.setTimeout(resolve, Math.max(0, retryDelayMs));
      } else {
        setTimeout(resolve, Math.max(0, retryDelayMs));
      }
    });
    return await agentApi.recordSocialPublishReceipt(dispatchId, input);
  }
}

/**
 * 将回执说明安全截断在契约 Schema `maxLength: 500` 以内（同时兼容 Unicode 码点与 UTF-16 长度上限），
 * 防止扩展返回超长异常堆栈导致 400 丢失回执。
 */
export function clampReceiptNote(note: string | null | undefined): string | null {
  if (typeof note !== "string") return null;
  let clamped = sliceChars(note, RECEIPT_NOTE_MAX_CHARS);
  while (clamped.length > RECEIPT_NOTE_MAX_CHARS) {
    clamped = sliceChars(clamped, Math.max(0, countChars(clamped) - 1));
  }
  return clamped;
}

/** 将服务端相对媒体票据地址转换为当前站点完整绝对 URL，供浏览器扩展跨上下文拉流。 */
export function toAbsoluteBridgeUrl(relativeOrAbsoluteUrl: string, baseOrigin?: string): string {
  const origin = baseOrigin ?? window.location.origin;
  return new URL(relativeOrAbsoluteUrl, origin).href;
}

/** 生成用于剪贴板手动一键复制的组合文案（标题 + 描述 + #话题，双井号平台自动按 #话题# 格式化）。 */
export function formatPlatformCopyBundle(
  copy: Pick<SocialPublishPlatformCopy | SocialPublishDispatchTarget, "title" | "description" | "tags"> & {
    doubleHashTag?: boolean;
  },
  options: { includeTitle?: boolean; doubleHashTag?: boolean } = {},
): string {
  const includeTitle = options.includeTitle ?? true;
  const useDoubleHash = options.doubleHashTag ?? Boolean(copy.doubleHashTag);
  const parts: string[] = [];
  const title = copy.title.trim();
  const description = copy.description.trim();
  const tagLine = copy.tags
    .map(tag => sanitizeTopicTag(tag))
    .filter(Boolean)
    .map(tag => (useDoubleHash ? `#${tag}#` : `#${tag}`))
    .join(" ");

  if (includeTitle && title) parts.push(title);
  if (description) parts.push(description);
  if (tagLine) parts.push(tagLine);
  return parts.join("\n\n");
}

/** 复制纯文本到系统剪贴板；无 Clipboard API 时降级 execCommand，绝不静默伪报成功。 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 继续尝试同步选区降级路径
    }
  }
  if (typeof document === "undefined" || !document.body) return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "true");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";
  document.body.appendChild(textarea);
  textarea.select();
  let copied = false;
  try {
    copied = typeof document.execCommand === "function" && document.execCommand("copy");
  } catch {
    copied = false;
  } finally {
    textarea.remove();
  }
  return copied;
}

function isFrameExtensionMessageEvent(
  event: MessageEvent,
): event is MessageEvent<FramePublisherExtensionToPageMessage> {
  if (typeof window === "undefined") return false;
  if (event.source !== window || event.origin !== window.location.origin) return false;
  if (!isRecord(event.data)) return false;
  return (
    event.data.channel === FRAME_CN_PUBLISHER_CHANNEL
    && event.data.direction === "from-extension"
    && typeof event.data.type === "string"
  );
}

function isMultiPostResponseEvent(
  event: MessageEvent,
  expectedTraceId: string,
  expectedAction: string,
): event is MessageEvent<Record<string, unknown>> {
  if (typeof window === "undefined") return false;
  if (event.source !== window || event.origin !== window.location.origin) return false;
  if (!isRecord(event.data)) return false;
  if (event.data.type !== "response" || event.data.traceId !== expectedTraceId) return false;
  if (typeof event.data.action === "string" && event.data.action !== expectedAction) return false;
  return true;
}

/**
 * 严格判定 MultiPost 回包结果（禁止将缺失 code 静默兜底为 0）：
 * - 存在非空 error、显式失败码或显式 false 标识时一律判失败；
 * - 必须具备明确成功标识（code === 0 | 200、ok === true、data === true、data.status === "ok"、data.trusted === true）才判成功。
 */
function evaluateMultiPostResponse(payload: Record<string, unknown>): {
  readonly ok: boolean;
  readonly errorMessage: string | null;
  readonly inner: Record<string, unknown> | null;
} {
  const inner = isRecord(payload.data) ? payload.data : null;
  const topError = typeof payload.error === "string" && payload.error.trim() ? payload.error.trim() : null;
  const innerError = inner && typeof inner.error === "string" && inner.error.trim() ? inner.error.trim() : null;
  const topMessage = typeof payload.message === "string" && payload.message.trim() ? payload.message.trim() : null;

  if (topError || innerError) {
    return {
      ok: false,
      errorMessage: topError ?? innerError,
      inner,
    };
  }

  const hasExplicitFailure =
    payload.ok === false
    || payload.data === false
    || (typeof payload.code === "number" && payload.code !== 0 && payload.code !== 200)
    || (inner !== null && (inner.ok === false || inner.trusted === false || inner.status === "error"));

  if (hasExplicitFailure) {
    const codeHint = typeof payload.code === "number" ? `MultiPost 返回错误码 ${String(payload.code)}` : null;
    return {
      ok: false,
      errorMessage: topMessage ?? codeHint ?? "MultiPost 扩展未授权或拒绝了请求。",
      inner,
    };
  }

  const hasExplicitSuccess =
    payload.code === 0
    || payload.code === 200
    || payload.ok === true
    || payload.data === true
    || (inner !== null && (inner.ok === true || inner.status === "ok" || inner.trusted === true));

  if (!hasExplicitSuccess) {
    return {
      ok: false,
      errorMessage: topMessage ?? "MultiPost 扩展响应缺少明确成功标识。",
      inner,
    };
  }

  return {
    ok: true,
    errorMessage: null,
    inner,
  };
}

function probeFrameExtension(timeoutMs: number): Promise<PublishBridgeDetection | null> {
  if (typeof window === "undefined") return Promise.resolve(null);
  return new Promise(resolve => {
    const requestId = newBridgeRequestId("frame-ping");
    let settled = false;
    const finish = (result: PublishBridgeDetection | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      resolve(result);
    };
    const onMessage = (event: MessageEvent) => {
      if (!isFrameExtensionMessageEvent(event)) return;
      const msg = event.data;
      if (msg.type !== "PONG" || msg.requestId !== requestId) return;
      const capabilities = Array.isArray(msg.capabilities)
        ? msg.capabilities.filter((item): item is string => typeof item === "string")
        : [];
      finish({
        kind: "frame-extension",
        version: typeof msg.version === "string" && msg.version.trim() ? msg.version.trim() : null,
        capabilities,
        multipostTrusted: false,
        autoSubmitSupported: hasFrameAutoSubmitCapabilities(capabilities),
      });
    };
    const timer = window.setTimeout(() => finish(null), Math.max(10, timeoutMs));
    window.addEventListener("message", onMessage);
    const ping: FramePublisherPageToExtensionMessage = {
      channel: FRAME_CN_PUBLISHER_CHANNEL,
      direction: "to-extension",
      type: "PING",
      requestId,
    };
    window.postMessage(ping, window.location.origin);
  });
}

function probeMultiPostExtension(timeoutMs: number): {
  promise: Promise<PublishBridgeDetection | null>;
  cancel: () => void;
} {
  if (typeof window === "undefined") {
    return { promise: Promise.resolve(null), cancel: () => undefined };
  }
  let cancel: () => void = () => {};
  const promise = new Promise<PublishBridgeDetection | null>(resolve => {
    const traceId = newBridgeRequestId("mp-status");
    let settled = false;
    const finish = (result: PublishBridgeDetection | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      resolve(result);
    };
    cancel = () => finish(null);
    const onMessage = (event: MessageEvent) => {
      if (!isMultiPostResponseEvent(event, traceId, MULTIPOST_ACTION_CHECK_STATUS)) return;
      const evaluated = evaluateMultiPostResponse(event.data);
      const version =
        evaluated.inner && typeof evaluated.inner.version === "string" && evaluated.inner.version.trim()
          ? evaluated.inner.version.trim()
          : null;
      // 若响应存在非信任类的底层错误且无任何有效扩展信息，严禁误判为已就绪；
      // 若检测到 MultiPost 响应但未信任或缺少成功标识，multipostTrusted 严格置为 false，触发前端信任门控。
      if (!evaluated.ok && !evaluated.inner && typeof event.data.error === "string") {
        const lowerErr = event.data.error.toLowerCase();
        if (lowerErr.includes("untrusted") || lowerErr.includes("trust") || lowerErr.includes("origin") || lowerErr.includes("domain") || lowerErr.includes("permission")) {
          finish({
            kind: "multipost",
            version,
            capabilities: [],
            multipostTrusted: false,
            autoSubmitSupported: false,
          });
          return;
        }
        finish(null);
        return;
      }
      if (!evaluated.ok && !evaluated.inner && event.data.code === undefined) {
        finish(null);
        return;
      }
      finish({
        kind: "multipost",
        version,
        capabilities: [],
        multipostTrusted: evaluated.ok,
        autoSubmitSupported: false,
      });
    };
    const timer = window.setTimeout(() => finish(null), Math.max(10, timeoutMs));
    window.addEventListener("message", onMessage);
    window.postMessage(
      {
        type: "request",
        traceId,
        action: MULTIPOST_ACTION_CHECK_STATUS,
        data: {},
      },
      window.location.origin,
    );
  });
  return { promise, cancel };
}

/**
 * 双模浏览器扩展探测（并发发包、严格优先级裁决）：
 * 1. 优先采用仓库内置 `Frame CN Publisher`（channel: "frame-cn-publisher"），命中即刻清理备选监听并返回；
 * 2. 未命中时采用同一时间窗内的开源 `MultiPost-Extension` 响应；
 * 3. 均未命中在单个 `timeoutMs` 内返回 `kind: "none"` 进入手动极速辅助模式。
 */
export async function detectPublishBridge(
  timeoutMs = 350,
  options: { modality?: SocialPublishModality } = {},
): Promise<PublishBridgeDetection> {
  const allowMultiPostFallback = (options.modality ?? "video") === "video";
  const framePromise = probeFrameExtension(timeoutMs);
  const multiPostProbe = allowMultiPostFallback ? probeMultiPostExtension(timeoutMs) : null;
  const frameExt = await framePromise;
  if (frameExt) {
    multiPostProbe?.cancel();
    return frameExt;
  }
  if (multiPostProbe) {
    const multiPost = await multiPostProbe.promise;
    if (multiPost) return multiPost;
  }
  return {
    kind: "none",
    version: null,
    capabilities: [],
    multipostTrusted: false,
    autoSubmitSupported: false,
  };
}

/** 请求 MultiPost 扩展将当前工作台域名加入受信任列表。 */
export function requestMultiPostTrustDomain(
  timeoutMs = 15_000,
): Promise<{ trusted: boolean; message: string | null }> {
  if (typeof window === "undefined") {
    return Promise.resolve({ trusted: false, message: "当前环境不支持浏览器扩展通信。" });
  }
  return new Promise(resolve => {
    const traceId = newBridgeRequestId("mp-trust");
    let settled = false;
    const finish = (result: { trusted: boolean; message: string | null }) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      resolve(result);
    };
    const onMessage = (event: MessageEvent) => {
      if (!isMultiPostResponseEvent(event, traceId, MULTIPOST_ACTION_TRUST_DOMAIN)) return;
      const evaluated = evaluateMultiPostResponse(event.data);
      finish({
        trusted: evaluated.ok,
        message: evaluated.ok ? null : (evaluated.errorMessage ?? "MultiPost 未授权当前工作台域名。"),
      });
    };
    const timer = window.setTimeout(
      () => finish({ trusted: false, message: "等待 MultiPost 域名信任授权超时，请确认扩展弹窗是否已允许。" }),
      Math.max(50, timeoutMs),
    );
    window.addEventListener("message", onMessage);
    window.postMessage(
      {
        type: "request",
        traceId,
        action: MULTIPOST_ACTION_TRUST_DOMAIN,
        data: {},
      },
      window.location.origin,
    );
  });
}

// —— Frame CN Publisher 会话级后台回执落库守护 ——
// 用户点击「一键推送」打开多个创作者后台标签页后常会随手关闭抽屉；
// 将 TARGET_PROGRESS 监听与 recordSocialPublishReceipt 队列托管在模块会话级，
// 确保抽屉关闭后扩展回传的进度仍可靠写入服务端 SQLite，直到所有目标平台到达终态或满 15 分钟票据过期。

interface ActiveFrameDispatchGuardian {
  readonly dispatchId: string;
  mode: SocialPublishMode;
  readonly expectedPlatforms: ReadonlySet<DomesticVideoPlatform>;
  readonly terminalPlatforms: Set<DomesticVideoPlatform>;
  readonly subscribers: Set<DispatchViewSubscriber>;
  receiptChain: Promise<void>;
  dispose(): void;
}

const activeDispatchGuardians = new Map<string, ActiveFrameDispatchGuardian>();

function isTargetTerminalForMode(status: SocialPublishDispatchTargetStatus, mode: SocialPublishMode): boolean {
  if (mode === "auto_submit") {
    return status === "submitted" || status === "failed";
  }
  return status === "prefilled" || status === "submitted" || status === "failed";
}

/** 为已在途的活跃投递单挂载/恢复 UI 视图订阅者（例如抽屉关闭后重新打开时继续同步实时进度）。 */
export function attachDispatchViewSubscriber(
  dispatchId: string,
  subscriber: DispatchViewSubscriber,
): () => void {
  const guardian = activeDispatchGuardians.get(dispatchId);
  if (!guardian) return () => {};
  guardian.subscribers.add(subscriber);
  return () => {
    guardian.subscribers.delete(subscriber);
  };
}

/** 仅供单元测试在 afterEach 中一键清理所有会话级后台扩展监听与过期计时器。 */
export function resetActiveBridgeListenersForTests(): void {
  for (const guardian of [...activeDispatchGuardians.values()]) {
    guardian.dispose();
  }
  activeDispatchGuardians.clear();
}

/**
 * 通过仓库内置扩展 `Frame CN Publisher` 发起一键投递，并建立会话级 `TARGET_PROGRESS` 回执落库守护。
 */
export function dispatchViaFrameExtension(
  dispatch: SocialPublishDispatch,
  onProgress?: (progress: SocialPublishTargetProgress) => void,
  options: {
    ackTimeoutMs?: number;
    receiptRetryDelayMs?: number;
    /** 仅用于等待 DISPATCH_ACK 握手阶段的取消信号；ACK 成功后后台回执守护独立运行。 */
    signal?: AbortSignal;
    onReceiptError?: (platform: DomesticVideoPlatform, error: unknown) => void;
  } = {},
): Promise<FrameExtensionDispatchHandle> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("当前环境不支持浏览器扩展通信。"));
  }
  // F29：在注册任何监听、定时器或替换旧守护之前先检查已中止信号，避免 TDZ
  if (options.signal?.aborted) {
    return Promise.reject(new DOMException("投递握手已中止", "AbortError"));
  }

  const browserTargets = dispatch.targets.filter(isBrowserExtensionTarget);
  if (browserTargets.length === 0) {
    return Promise.resolve({
      detachView: () => {},
      unsubscribe: () => {},
      flushReceipts: () => Promise.resolve(),
    });
  }

  // 若同一 dispatchId 已有旧守护先清理，避免重复监听
  activeDispatchGuardians.get(dispatch.dispatchId)?.dispose();

  const ackTimeoutMs = options.ackTimeoutMs ?? 5_000;
  const receiptRetryDelayMs = options.receiptRetryDelayMs ?? RECEIPT_RETRY_DELAY_MS;
  const requestId = newBridgeRequestId("frame-dispatch");
  const bridgeToken = generateBridgeToken();
  const payload: FramePublisherBridgeDispatchPayload = {
    dispatchId: dispatch.dispatchId,
    mode: dispatch.mode,
    scheduledPublishAt: dispatch.scheduledPublishAt,
    videoUrl: dispatch.videoUrl ? toAbsoluteBridgeUrl(dispatch.videoUrl) : "",
    videoFileName: dispatch.videoFileName,
    mimeType: dispatch.mimeType,
    sizeBytes: dispatch.sizeBytes,
    targets: browserTargets.map(target => ({
      platform: target.platform,
      ...(target.channel ? { channel: target.channel } : {}),
      creatorUploadUrl: target.creatorUploadUrl,
      title: target.title,
      ...(target.alternateTitles !== undefined ? { alternateTitles: [...target.alternateTitles] } : {}),
      description: target.description,
      tags: [...target.tags],
      declareOriginal: target.declareOriginal,
      bilibiliTid: target.bilibiliTid,
      posterUrl: target.posterUrl ? toAbsoluteBridgeUrl(target.posterUrl) : "",
      ...(target.customPoster !== undefined ? { customPoster: target.customPoster } : {}),
      ...(target.articleMarkdown !== undefined ? { articleMarkdown: target.articleMarkdown } : {}),
      ...(target.articleRich !== undefined ? { articleRich: target.articleRich } : {}),
      ...(target.doubleHashTag !== undefined ? { doubleHashTag: target.doubleHashTag } : {}),
      ...(target.targetAssetKeys !== undefined ? { targetAssetKeys: [...target.targetAssetKeys] } : {}),
      ...(target.musicMetadata !== undefined ? { musicMetadata: target.musicMetadata } : {}),
    })),
    ...(dispatch.modality ? { modality: dispatch.modality } : {}),
    ...(dispatch.dispatchTicketUrl
      ? { dispatchTicketUrl: toAbsoluteBridgeUrl(dispatch.dispatchTicketUrl) }
      : {}),
    ...(dispatch.receiptsTicketUrl
      ? { receiptsTicketUrl: toAbsoluteBridgeUrl(dispatch.receiptsTicketUrl) }
      : {}),
    ...(dispatch.assets
      ? {
          assets: dispatch.assets.map(asset => ({
            ...asset,
            url: toAbsoluteBridgeUrl(asset.url),
          })),
        }
      : {}),
  };

  const expectedPlatforms = new Set<DomesticVideoPlatform>(browserTargets.map(t => t.platform));
  const terminalPlatforms = new Set<DomesticVideoPlatform>();
  const latestStatusByPlatform = new Map<DomesticVideoPlatform, SocialPublishDispatchTargetStatus>();
  const subscribers = new Set<DispatchViewSubscriber>();
  const initialSubscriber: DispatchViewSubscriber = {
    onProgress,
    onReceiptError: options.onReceiptError,
  };
  if (onProgress || options.onReceiptError) {
    subscribers.add(initialSubscriber);
  }

  const lastSignatureByPlatform = new Map<DomesticVideoPlatform, string>();
  const latestSeqByPlatform = new Map<DomesticVideoPlatform, number>();
  let disposed = false;

  const parsedExpiryMs = Date.parse(dispatch.ticketExpiresAt);
  const ttlMs = Number.isFinite(parsedExpiryMs)
    ? Math.min(DISPATCH_GUARD_MAX_TTL_MS, Math.max(10_000, parsedExpiryMs - Date.now() + 30_000))
    : DISPATCH_GUARD_MAX_TTL_MS;

  return new Promise<FrameExtensionDispatchHandle>((resolve, reject) => {
    let ackSettled = false;
    let pendingReceiptWrites = 0;
    let ackTimer: number | undefined;
    let ttlTimer: number | undefined;

    const canDisposeAfterDrain = () =>
      !disposed
      && ackSettled
      && pendingReceiptWrites === 0
      && expectedPlatforms.size > 0
      && [...expectedPlatforms].every(p => terminalPlatforms.has(p));

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      if (ackTimer !== undefined) {
        window.clearTimeout(ackTimer);
        ackTimer = undefined;
      }
      if (ttlTimer !== undefined) {
        window.clearTimeout(ttlTimer);
        ttlTimer = undefined;
      }
      window.removeEventListener("message", onMessage);
      options.signal?.removeEventListener("abort", onAckAbort);
      subscribers.clear();
      activeDispatchGuardians.delete(dispatch.dispatchId);
    };

    const guardian: ActiveFrameDispatchGuardian = {
      dispatchId: dispatch.dispatchId,
      mode: dispatch.mode,
      expectedPlatforms,
      terminalPlatforms,
      subscribers,
      receiptChain: Promise.resolve(),
      dispose,
    };
    activeDispatchGuardians.set(dispatch.dispatchId, guardian);

    ttlTimer = window.setTimeout(() => {
      dispose();
    }, ttlMs);

    const onAckAbort = () => {
      if (ackSettled) return;
      ackSettled = true;
      dispose();
      reject(new DOMException("投递握手已中止", "AbortError"));
    };

    if (options.signal?.aborted) {
      dispose();
      reject(new DOMException("投递握手已中止", "AbortError"));
      return;
    }
    options.signal?.addEventListener("abort", onAckAbort, { once: true });

    const notifyProgress = (progress: SocialPublishTargetProgress) => {
      for (const sub of [...subscribers]) {
        sub.onProgress?.(progress);
      }
    };

    const notifyReceiptError = (platform: DomesticVideoPlatform, error: unknown) => {
      for (const sub of [...subscribers]) {
        sub.onReceiptError?.(platform, error);
      }
    };

    const enqueueReceipt = (
      platform: DomesticVideoPlatform,
      status: SocialPublishDispatchTargetStatus,
      clampedNote: string | null,
      seq: number,
    ) => {
      const commandId = agentApi.newCommandId();
      // F09：入队时同步递增计数，确保连续到达的回执全部完成前不会提前回收监听
      pendingReceiptWrites += 1;
      guardian.receiptChain = guardian.receiptChain.then(async () => {
        try {
          const synced = await recordReceiptWithRetry(
            dispatch.dispatchId,
            {
              commandId,
              platform,
              status,
              note: clampedNote,
            },
            receiptRetryDelayMs,
          );
          if (!disposed && latestSeqByPlatform.get(platform) === seq) {
            notifyProgress({
              dispatchId: dispatch.dispatchId,
              platform,
              status,
              note: clampedNote,
              syncedDispatch: synced,
            });
          }
        } catch (error) {
          if (!disposed) {
            notifyReceiptError(platform, error);
          }
        } finally {
          pendingReceiptWrites = Math.max(0, pendingReceiptWrites - 1);
          if (canDisposeAfterDrain()) {
            // 仅在 ACK 已完成、所有目标平台均已终态且无待处理回执写入时回收会话级监听器
            dispose();
          }
        }
      });
    };

    const onMessage = (event: MessageEvent) => {
      if (disposed || !isFrameExtensionMessageEvent(event)) return;
      const msg = event.data as FramePublisherExtensionToPageMessage & {
        bridgeToken?: unknown;
        downgraded?: unknown;
        mode?: unknown;
      };

      if (msg.type === "DISPATCH_ACK") {
        if (msg.requestId !== requestId || msg.dispatchId !== dispatch.dispatchId || ackSettled) return;
        // F07/F21：严格校验 bridgeToken 存在且与当前会话一致，缺失或不匹配的 ACK 一律忽略
        if (typeof msg.bridgeToken !== "string" || msg.bridgeToken !== bridgeToken) return;
        ackSettled = true;
        if (ackTimer !== undefined) {
          window.clearTimeout(ackTimer);
          ackTimer = undefined;
        }
        options.signal?.removeEventListener("abort", onAckAbort);
        if (msg.ok !== true) {
          dispose();
          reject(
            new Error(
              typeof msg.error === "string" && msg.error.trim()
                ? msg.error.trim()
                : "Frame 国内分发扩展未能受理投递请求。",
            ),
          );
          return;
        }
        if (canDisposeAfterDrain()) {
          dispose();
        }
        resolve({
          detachView: () => {
            subscribers.delete(initialSubscriber);
          },
          unsubscribe: () => {
            dispose();
          },
          flushReceipts: () => guardian.receiptChain,
        });
        return;
      }

      if (msg.type === "TARGET_PROGRESS") {
        if (msg.dispatchId !== dispatch.dispatchId) return;
        // 强制校验本会话签发的随机 bridgeToken，拦截同源页面伪造或过期会话的进度事件
        if (typeof msg.bridgeToken !== "string" || msg.bridgeToken !== bridgeToken) return;
        if (!isValidPlatform(msg.platform) || !isValidTargetStatus(msg.status)) return;
        if (!expectedPlatforms.has(msg.platform)) return;

        // 扩展端降级为 prefill_review 时同步降级当前守护模式，使 prefilled 立即按终态释放
        if (msg.downgraded === true || msg.mode === "prefill_review") {
          guardian.mode = "prefill_review";
          for (const [trackedPlatform, trackedStatus] of latestStatusByPlatform.entries()) {
            if (isTargetTerminalForMode(trackedStatus, guardian.mode)) {
              terminalPlatforms.add(trackedPlatform);
            }
          }
        }

        const clampedNote = clampReceiptNote(typeof msg.note === "string" ? msg.note : null);
        const signature = `${msg.status}\u0000${clampedNote ?? ""}`;
        if (lastSignatureByPlatform.get(msg.platform) === signature) {
          // 即使状态重复，若降级导致全量终态且无待处理回执，也及时回收监听
          if (canDisposeAfterDrain()) {
            dispose();
          }
          return;
        }
        lastSignatureByPlatform.set(msg.platform, signature);
        latestStatusByPlatform.set(msg.platform, msg.status);

        const nextSeq = (latestSeqByPlatform.get(msg.platform) ?? 0) + 1;
        latestSeqByPlatform.set(msg.platform, nextSeq);

        if (isTargetTerminalForMode(msg.status, guardian.mode)) {
          terminalPlatforms.add(msg.platform);
        } else {
          terminalPlatforms.delete(msg.platform);
        }

        notifyProgress({
          dispatchId: dispatch.dispatchId,
          platform: msg.platform,
          status: msg.status,
          note: clampedNote,
        });
        enqueueReceipt(msg.platform, msg.status, clampedNote, nextSeq);
      }
    };

    ackTimer = window.setTimeout(() => {
      if (ackSettled) return;
      ackSettled = true;
      dispose();
      // F08：握手超时按未知结果抛出专用错误，绝不伪造 failed 回执
      reject(new FrameExtensionTimeoutError());
    }, Math.max(50, ackTimeoutMs));

    window.addEventListener("message", onMessage);

    const dispatchMessage: FramePublisherPageToExtensionMessage & { bridgeToken: string } = {
      channel: FRAME_CN_PUBLISHER_CHANNEL,
      direction: "to-extension",
      type: "DISPATCH",
      requestId,
      bridgeToken,
      payload,
    };
    window.postMessage(dispatchMessage, window.location.origin);
  });
}

function sendSingleMultiPostPublish(
  requestData: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ok: boolean; error: string | null; aborted?: boolean; timedOut?: boolean }> {
  if (typeof window === "undefined") {
    return Promise.resolve({ ok: false, error: "当前环境不支持浏览器扩展通信。" });
  }
  return new Promise(resolve => {
    const traceId = newBridgeRequestId("mp-pub");
    let settled = false;
    const finish = (result: { ok: boolean; error: string | null; aborted?: boolean; timedOut?: boolean }) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = () => finish({ ok: false, error: null, aborted: true });
    if (signal?.aborted) {
      finish({ ok: false, error: null, aborted: true });
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    const onMessage = (event: MessageEvent) => {
      if (!isMultiPostResponseEvent(event, traceId, MULTIPOST_ACTION_PUBLISH)) return;
      const evaluated = evaluateMultiPostResponse(event.data);
      finish({
        ok: evaluated.ok,
        error: evaluated.ok ? null : (evaluated.errorMessage ?? "MultiPost 未能受理该平台投递请求。"),
      });
    };
    const timer = window.setTimeout(
      () =>
        finish({
          ok: false,
          timedOut: true,
          error: BRIDGE_TIMEOUT_UNKNOWN_MESSAGE,
        }),
      Math.max(50, timeoutMs),
    );
    window.addEventListener("message", onMessage);
    window.postMessage(
      {
        type: "request",
        traceId,
        action: MULTIPOST_ACTION_PUBLISH,
        data: requestData,
      },
      window.location.origin,
    );
  });
}

function formatScheduledHintForNote(iso: string): string {
  // F28：统一使用北京时间（Asia/Shanghai / UTC+8）并显式标注，避免 UTC 浏览器错显示小时数
  const formatted = formatBeijingDateTime(iso);
  return formatted ? `北京时间 ${formatted}` : iso;
}

/**
 * 通过开源 `MultiPost-Extension` 兼容投递：
 * 按已启用目标平台逐个拆分为独立的 `MULTIPOST_EXTENSION_PUBLISH` 请求，
 * `data.content` 仅传纯描述文本（避免与 `tags` 叠加造成双倍 `#标签`），
 * F02：MultiPost 不具备独立扩展确认弹窗能力，始终强制限制为 prefill_review（isAutoPublish: false 且不传定时参数）。
 */
export async function dispatchViaMultiPost(
  dispatch: SocialPublishDispatch,
  onProgress?: (progress: SocialPublishTargetProgress) => void,
  options: {
    perTargetTimeoutMs?: number;
    receiptRetryDelayMs?: number;
    signal?: AbortSignal;
    onReceiptError?: (platform: DomesticVideoPlatform, error: unknown) => void;
  } = {},
): Promise<MultiPostDispatchResult> {
  const effectiveModality: SocialPublishModality = dispatch.modality ?? "video";
  if (effectiveModality !== "video") {
    throw new Error("MultiPost 兼容桥接仅支持视频（video）体裁分发，请使用本仓库 Frame 国内分发扩展或手动辅助模式。");
  }
  const perTargetTimeoutMs = options.perTargetTimeoutMs ?? 8_000;
  const receiptRetryDelayMs = options.receiptRetryDelayMs ?? RECEIPT_RETRY_DELAY_MS;
  const videoUrl = dispatch.videoUrl ? toAbsoluteBridgeUrl(dispatch.videoUrl) : "";
  const timedOutPlatforms: DomesticVideoPlatform[] = [];
  const failedPlatforms: DomesticVideoPlatform[] = [];
  const browserTargets = dispatch.targets.filter(isBrowserExtensionTarget);

  for (const target of browserTargets) {
    if (options.signal?.aborted) break;
    const spec = DOMESTIC_PLATFORM_SPECS[target.platform];
    const posterUrl = target.posterUrl ? toAbsoluteBridgeUrl(target.posterUrl) : "";
    const requestData: Record<string, unknown> = {
      platforms: [
        {
          name: spec.multipostPlatformName,
          injectUrl: target.creatorUploadUrl || spec.creatorUploadUrl,
          extraConfig: {},
        },
      ],
      isAutoPublish: false,
      data: {
        title: target.title,
        content: target.description.trim(),
        tags: [...target.tags],
        video: {
          name: dispatch.videoFileName,
          url: videoUrl,
          type: dispatch.mimeType,
          size: dispatch.sizeBytes,
        },
        cover: {
          name: `${dispatch.dispatchId}-${target.platform}-poster.jpg`,
          url: posterUrl,
          type: "image/jpeg",
          size: 0,
        },
      },
    };

    const result = await sendSingleMultiPostPublish(requestData, perTargetTimeoutMs, options.signal);
    // 抽屉卸载或取消信号触发时仅停止监听，严禁把已在途或已发出的平台误写为 failed 回执
    if (result.aborted || options.signal?.aborted) {
      break;
    }
    // F08：MultiPost 交接超时代表结果未知，绝不伪造 failed 回执
    if (result.timedOut) {
      timedOutPlatforms.push(target.platform);
      onProgress?.({
        dispatchId: dispatch.dispatchId,
        platform: target.platform,
        status: "pending",
        note: clampReceiptNote(BRIDGE_TIMEOUT_UNKNOWN_MESSAGE),
      });
      continue;
    }

    const status: SocialPublishDispatchTargetStatus = result.ok ? "opened" : "failed";
    if (!result.ok) {
      failedPlatforms.push(target.platform);
    }
    let rawNote: string;
    if (!result.ok) {
      rawNote = `MultiPost 投递失败：${result.error ?? "未知错误"}`;
    } else if (dispatch.scheduledPublishAt) {
      rawNote = `已通过 MultiPost 打开${spec.label}后台预填（MultiPost 桥接仅支持预填核对，未自动传入定时时间 ${formatScheduledHintForNote(dispatch.scheduledPublishAt)}，请在后台核对时手动设置定时发布）。`;
    } else {
      rawNote = `已通过 MultiPost 打开${spec.label}后台注入视频与文案，请前往标签页核对后点击发布。`;
    }
    const note = clampReceiptNote(rawNote);

    onProgress?.({
      dispatchId: dispatch.dispatchId,
      platform: target.platform,
      status,
      note,
    });

    try {
      const synced = await recordReceiptWithRetry(
        dispatch.dispatchId,
        {
          commandId: agentApi.newCommandId(),
          platform: target.platform,
          status,
          note,
        },
        receiptRetryDelayMs,
      );
      if (!options.signal?.aborted) {
        onProgress?.({
          dispatchId: dispatch.dispatchId,
          platform: target.platform,
          status,
          note,
          syncedDispatch: synced,
        });
      }
    } catch (error) {
      if (!options.signal?.aborted) {
        options.onReceiptError?.(target.platform, error);
      }
    }
  }

  const outcome: BridgeDispatchOutcome =
    timedOutPlatforms.length > 0
      ? "timeout_unknown"
      : failedPlatforms.length > 0
        ? "failed"
        : "ok";
  return { outcome, timedOutPlatforms, failedPlatforms };
}
