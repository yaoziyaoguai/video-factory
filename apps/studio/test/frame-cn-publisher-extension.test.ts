import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import type {
  DomesticVideoPlatform,
  SocialPublishArticleRichPayload,
  SocialPublishAsset,
} from "../src/shared/agent/generated/contracts.js";
import {
  ALL_DOMESTIC_PLATFORM_ORDER,
  ARTICLE_DOMESTIC_PLATFORM_ORDER,
  DOMESTIC_PLATFORM_ORDER,
  DOMESTIC_PLATFORM_SPECS,
  EXTENDED_DOMESTIC_PLATFORMS,
  FRAME_CN_PUBLISHER_CHANNEL,
  PRIMARY_DOMESTIC_PLATFORMS,
  type FramePublisherBridgeDispatchPayload,
  type FramePublisherBridgeTarget,
  type FramePublisherExtensionToPageMessage,
} from "../src/shared/agent/social-publish-rules.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");
const extDir = path.join(repoRoot, "extensions/frame-cn-publisher");

// 禁用浏览器全局自动挂载，在单测中按用例创建隔离控制器与模拟 Chrome 宿主
(globalThis as Record<string, unknown>).__FRAME_CN_PUBLISHER_DISABLE_AUTOBOOT__ = true;

await import(path.join(extDir, "adapters.js"));
await import(path.join(extDir, "background.js"));
await import(path.join(extDir, "content-frame.js"));
await import(path.join(extDir, "content-creators.js"));
await import(path.join(extDir, "popup.js"));
await import(path.join(extDir, "confirm.js"));

interface ScheduleResult {
  applied: boolean;
  verified: boolean;
  reason?: string;
  readback?: string;
}

interface ExtensionAdaptersApi {
  readonly FRAME_CN_PUBLISHER_CHANNEL: string;
  readonly FRAME_CN_PUBLISHER_VERSION: string;
  readonly MEDIA_STREAM_PORT_NAME: string;
  readonly ARTICLE_IMAGE_TRAY_HOST_ID: string;
  readonly MAX_WIRE_CHUNK_BYTES: number;
  readonly RAW_MEDIA_CHUNK_BYTES: number;
  readonly MAX_VIDEO_STREAM_BYTES: number;
  readonly LARGE_VIDEO_SERIAL_THRESHOLD_BYTES: number;
  readonly MAX_POSTER_STREAM_BYTES: number;
  readonly LOGIN_REQUIRED_NOTE: string;
  readonly PREFILLED_REVIEW_NOTE: string;
  readonly EXTENDED_PREFILLED_REVIEW_NOTE: string;
  readonly ARTICLE_PREFILLED_REVIEW_NOTE: string;
  readonly IMAGE_SET_PREFILLED_REVIEW_NOTE: string;
  readonly PODCAST_PREFILLED_REVIEW_NOTE: string;
  readonly MUSIC_RELEASE_PREFILLED_REVIEW_NOTE: string;
  readonly KUAISHOU_IMAGE_TAB_UNAVAILABLE_NOTE: string;
  readonly EXTENDED_SCHEDULE_FALLBACK_NOTE: string;
  readonly AUTO_SUBMITTED_NOTE: string;
  readonly SCHEDULE_VERIFY_FAILED_NOTE: string;
  readonly POST_SUBMIT_UNCONFIRMED_NOTE: string;
  readonly UPLOAD_FAILED_NOTE: string;
  readonly ORIGINAL_DECLARATION_FAILED_NOTE: string;
  readonly BILIBILI_METADATA_FAILED_NOTE: string;
  readonly COVER_REQUIRED_FAILED_NOTE: string;
  readonly STRICT_SELECTOR_DOWNGRADE_NOTE: string;
  readonly DUPLICATE_SUBMIT_GUARD_NOTE: string;
  readonly COVER_NOT_INJECTED_SUFFIX: string;
  readonly COVER_CROP_PENDING_SUFFIX: string;
  readonly STATIC_CREATOR_ORIGINS: readonly string[];
  readonly IMAGE_SET_BROWSER_PLATFORMS: readonly DomesticVideoPlatform[];
  readonly ARTICLE_BROWSER_PLATFORMS: readonly DomesticVideoPlatform[];
  readonly OPTIONAL_CREATOR_PLATFORMS: readonly DomesticVideoPlatform[];
  readonly CREATOR_ORIGINS_BY_PLATFORM: Readonly<Record<DomesticVideoPlatform, string>>;
  readonly CREATOR_ORIGIN_LIST_BY_PLATFORM: Readonly<Record<DomesticVideoPlatform, readonly string[]>>;
  uint8ToBase64Chunk(bytes: Uint8Array): string;
  base64ChunkToUint8(base64: string): Uint8Array;
  sanitizeTopicTag(raw: string, maxChars?: number): string;
  formatScheduledDateTime(iso: string | null): string | null;
  isToggleEnabled(el: Element | null): boolean;
  hasActiveUploadIndicator(doc: Document, win?: Window): boolean;
  hasUploadFailureSignal(doc: Document, win?: Window): boolean;
  parseMp4DimensionsFromBytes(bytes: Uint8Array): { width: number; height: number } | null;
  findBaijiahaoCoverInput(
    doc: Document,
    videoInput: Element | null,
    targetOrientation: "landscape" | "portrait",
  ): HTMLInputElement | null;
  findDocImportFileInput(doc: Document, options?: { allowPdf?: boolean }): HTMLInputElement | null;
  findArticleImageCoverInput(doc: Document, docInput?: Element | null): HTMLInputElement | null;
  findStrictImageUploadInput(doc: Document, win?: Window, options?: Record<string, unknown>): HTMLInputElement | null;
  classifyAudioAndMusicUploadSlots(
    doc: Document,
    win?: Window,
  ): {
    masterInput: HTMLInputElement | null;
    instrumentalInput: HTMLInputElement | null;
    coverInput: HTMLInputElement | null;
    lrcInput: HTMLInputElement | null;
  };
  resolveEffectiveTargetChannel(platform: string, modality?: string, explicitChannel?: string): string;
  assignFilesToInput(inputEl: HTMLInputElement, files: File[], win?: Window): FileList;
  applyBilibiliCategoryIfPresent(
    doc: Document,
    win: Window & typeof globalThis,
    bilibiliTid: number | null,
    options?: Record<string, unknown>,
  ): Promise<boolean>;
  createMediaChunkAssembler(options?: { BlobCtor?: typeof Blob; FileCtor?: typeof File }): {
    pushChunk(msg: Record<string, unknown>): void;
    finalize(msg: Record<string, unknown>): File;
    getFile(kindOrAssetKey: string): File | null;
    getFilesByRole(role: string): File[];
    getAssets(): Array<{ assetKey: string; role: string; ordinal: number; caption: string | null; file: File }>;
    reset(): void;
  };
  applyScheduleIfNeeded(
    doc: Document,
    win: Window & typeof globalThis,
    scheduledPublishAt: string | null,
    options?: Record<string, unknown>,
  ): Promise<ScheduleResult>;
  runPlatformAdapter(params: {
    doc: Document;
    win: Window & typeof globalThis;
    modality?: "video" | "article" | "image_set" | "podcast_episode" | "music_release";
    videoFile?: File | null;
    audioFile?: File | null;
    masterAudioFile?: File | null;
    instrumentalFile?: File | null;
    instrumentalAudioFile?: File | null;
    coverFile?: File | null;
    lrcFile?: File | null;
    docFile?: File | null;
    imageFiles?: File[] | null;
    imageCaptions?: string[] | null;
    inlineImageFiles?: File[] | null;
    inlineImagesByKey?: Record<string, File> | null;
    articleRich?: SocialPublishArticleRichPayload | null;
    alternateTitles?: string[] | null;
    articleMarkdown?: string | null;
    assets?: Array<{ assetKey: string; role: string; ordinal: number; caption?: string | null; file: File }>;
    posterFile?: File | null;
    posterExpected?: boolean;
    target: Omit<FramePublisherBridgeTarget, "posterUrl"> & {
      posterUrl?: string;
      hasPoster?: boolean;
      articleMarkdown?: string;
      articleRich?: SocialPublishArticleRichPayload;
      alternateTitles?: string[];
      imageCaptions?: string[];
    };
    mode: "prefill_review" | "auto_submit";
    scheduledPublishAt: string | null;
    onBeforeSubmit?: () => Promise<{ allowed: boolean; reason?: string }> | { allowed: boolean; reason?: string };
    options?: {
      uploadInputTimeoutMs?: number;
      fieldTimeoutMs?: number;
      submitReadyTimeoutMs?: number;
      modalTimeoutMs?: number;
      pollIntervalMs?: number;
      coverWaitMs?: number;
      topicSuggestWaitMs?: number;
      tagSettleMs?: number;
      postSubmitWaitMs?: number;
      inlineImageUploadTimeoutMs?: number;
      inlineImageProbeMs?: number;
      sequentialStepTimeoutMs?: number;
      forceRichTextLayer?: "L1" | "L2";
    };
  }): Promise<{ status: "prefilled" | "submitted" | "failed"; note: string | null }>;
  clickEntryOrSubTabIfPresent(
    doc: Document | Element,
    win: Window & typeof globalThis,
    explicitSelectors: readonly string[],
    exactLabels: readonly string[],
    pollIntervalMs?: number,
    clickOpts?: { kind?: "toolbar" | "navigation" },
  ): Promise<boolean>;
  assignFilesSequentiallyWithDomAck(params: Record<string, unknown>): Promise<{
    ok: boolean;
    expectedCount: number;
    acknowledgedCount: number;
    allPreviewsReady: boolean;
    incompleteReason: string | null;
  }>;
  mountArticleImageTray(options: {
    doc: Document;
    win: Window & typeof globalThis;
    title?: string;
    sanitizedCounts?: { externalLinks?: number; bareUrls?: number; leadGenPhrases?: number };
    items: Array<{
      index?: number;
      slotKey?: string;
      assetKey?: string;
      caption?: string | null;
      alt?: string | null;
      file?: File | null;
      status?: "inserted" | "pending" | "copied";
    }>;
  }): {
    host: HTMLElement;
    shadowRoot: ShadowRoot;
    collapse(): void;
    expand(): void;
    destroy(): void;
    getRevokedObjectUrlCount(): number;
    getActiveObjectUrlCount(): number;
  } | null;
  isFormalUploadedCdnImageSrc(imgEl: Element | null): boolean;
}

interface ExtensionBackgroundApi {
  readonly BUILTIN_WORKBENCH_ORIGINS: readonly string[];
  readonly AUTHORIZED_ORIGINS_STORAGE_KEY: string;
  readonly AUTHORIZED_CREATOR_ORIGINS_STORAGE_KEY: string;
  readonly RUNTIME_LOCAL_STORAGE_KEY: string;
  readonly MAX_PROGRESS_NOTE_CHARS: number;
  sanitizeProgressNote(note: unknown): string | null;
  scriptIdForOrigin(origin: string): string;
  creatorScriptIdForOrigin(origin: string): string;
  validateAuthoritativeServerDispatch(
    serverDispatch: unknown,
    envelope: Record<string, unknown>,
    options?: { maxVideoBytes?: number; maxPosterBytes?: number; nowMs?: number },
  ): { ok: boolean; error?: string; normalized?: Record<string, unknown> & { expiresAtMs: number; targets: unknown[] } };
  createBackgroundController(options: {
    chromeApi: unknown;
    fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;
    now?: () => number;
    maxRawChunkBytes?: number;
    maxVideoBytes?: number;
    maxPosterBytes?: number;
    maxInFlightChunks?: number;
    maxConcurrentStreams?: number;
    serialStreamThresholdBytes?: number;
    reconnectGraceMs?: number;
    maxReconnects?: number;
    confirmTimeoutMs?: number;
  }): {
    attach(): void;
    dispose(): void;
    handleTabRemoved(tabId: number): void;
    handleWindowRemoved(windowId: number): void;
    handleAlarm(alarm: { name: string }): void;
    registerCustomWorkbenchOrigin(origin: string, tabId?: number): Promise<{ ok: boolean; error?: string; scriptId?: string }>;
    registerOptionalCreatorOrigins(platforms?: readonly string[]): Promise<{
      ok: boolean;
      registeredOrigins?: string[];
      missingOrigins?: string[];
      missingPlatforms?: string[];
      scriptIds?: string[];
      error?: string;
    }>;
    revokeOptionalCreatorOrigins(platforms: readonly string[]): Promise<{
      ok: boolean;
      revokedOrigins?: string[];
      matchPatterns?: string[];
      scriptIds?: string[];
      error?: string;
    }>;
    restoreAuthorizedCreatorOrigins(): Promise<string[]>;
    resolveDispatchConfirmationAsync(dispatchId: string, decision: string): Promise<{ ok: boolean; error?: string; mode?: string }>;
    resolveAutoSubmitConfirmation(dispatchId: string, decision: string): { ok: boolean; error?: string };
    getPopupState(): Promise<{
      version: string;
      capabilities: readonly string[];
      dispatches: Array<{
        dispatchId: string;
        videoFileName: string;
        mode: string;
        sizeBytes: number;
        scheduledPublishAt: string | null;
        expiresAt?: string;
        confirmationState?: string;
        targets: Array<{
          platform: DomesticVideoPlatform;
          label: string;
          status: string;
          note: string | null;
          tabId: number | null;
          submitAttemptedAt?: string | null;
        }>;
      }>;
    }>;
    _state: {
      dispatches: Map<string, Record<string, unknown>>;
      tabAssignments: Map<number, Record<string, unknown>>;
      pendingConfirmations: Map<string, Record<string, unknown>>;
    };
  };
}

interface ExtensionContentFrameApi {
  readonly ATTACHED_FLAG: string;
  attachFrameBridge(options: { win: Window; chromeApi: unknown }): { detach(): void };
}

interface ExtensionContentCreatorsApi {
  startCreatorContentClient(options: {
    win: Window;
    doc: Document;
    chromeApi: unknown;
    adapters: ExtensionAdaptersApi;
    heartbeatIntervalMs?: number;
    adapterOptions?: Record<string, number>;
  }): { port: unknown; stopHeartbeat(): void } | null;
}

interface ExtensionPopupApi {
  formatBeijingDateTime(iso: string | null): string | null;
  renderOriginConnectionSection(doc: Document, chromeApi: unknown): Promise<void>;
  renderCreatorPermissionsSection(doc: Document, chromeApi: unknown): Promise<void>;
  renderDispatches(doc: Document, chromeApi: unknown, state: unknown): void;
  initPopup(options: { doc: Document; chromeApi: unknown }): Promise<void>;
}

interface ExtensionConfirmApi {
  parseDispatchIdFromSearch(search: string): string;
  initConfirmDialog(options: {
    doc: Document;
    win: Window;
    chromeApi: unknown;
    dispatchId?: string;
  }): Promise<{ ok: boolean; error?: string; confirm?: Record<string, unknown> }>;
}

const g = globalThis as unknown as {
  FrameCnPublisherAdapters: ExtensionAdaptersApi;
  FrameCnPublisherBackground: ExtensionBackgroundApi;
  FrameCnPublisherContentFrame: ExtensionContentFrameApi;
  FrameCnPublisherContentCreators: ExtensionContentCreatorsApi;
  FrameCnPublisherPopup: ExtensionPopupApi;
  FrameCnPublisherConfirm: ExtensionConfirmApi;
};

const adapters = g.FrameCnPublisherAdapters;
const backgroundModule = g.FrameCnPublisherBackground;
const contentFrameModule = g.FrameCnPublisherContentFrame;
const contentCreatorsModule = g.FrameCnPublisherContentCreators;
const popupModule = g.FrameCnPublisherPopup;
const confirmModule = g.FrameCnPublisherConfirm;

const EXT_ID = "abcdefghijklmnopabcdefghijklmnop";
const EXT_ORIGIN = `chrome-extension://${EXT_ID}`;
const VALID_BRIDGE_TOKEN = "bt_0123456789abcdef_FRAME_TOKEN_1";

function makeTicket(label: string): string {
  const clean = label.replace(/[^A-Za-z0-9_-]/g, "_");
  return `tkt_${clean}_${"a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6"}`.slice(0, 48);
}

function makeVideoTicketUrl(origin: string, ticket: string): string {
  return `${origin}/api/agent/v1/social-publish/tickets/${ticket}/video`;
}

function makePosterTicketUrl(origin: string, ticket: string): string {
  return `${origin}/api/agent/v1/social-publish/tickets/${ticket}/poster`;
}

function makeDispatchTicketUrl(origin: string, ticket: string): string {
  return `${origin}/api/agent/v1/social-publish/tickets/${ticket}/dispatch`;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function makeDeterministicBytes(length: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(length));
  let seed = 0x9e3779b9;
  for (let i = 0; i < length; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    buf[i] = (seed >>> 16) & 0xff;
  }
  return buf;
}

interface MockPort {
  name: string;
  sender?: { tab?: { id: number; url: string }; url?: string; origin?: string };
  postMessage(msg: unknown): void;
  disconnect(): void;
  onMessage: { addListener(fn: (msg: unknown) => void): void };
  onDisconnect: { addListener(fn: () => void): void };
}

interface RegisteredContentScriptEntry {
  id: string;
  matches: string[];
  js: string[];
  runAt?: string;
  allFrames?: boolean;
  persistAcrossSessions?: boolean;
}

/**
 * 模拟真实 Chrome MV3 进程间通信总线（支持 permissions / scripting / windows / storage / tabs）：
 * 强制所有 runtime.sendMessage、tabs.sendMessage 与 port.postMessage 经过 JSON 序列化，
 * 并校验单条 Port IPC 消息字节长度严格不超过 4 MiB（4,194,304 字节）。
 */
function createMockChromeHarness(options?: {
  onExecuteScript?: (tabId: number, files: string[]) => void;
  registerScriptError?: Error | null;
  localGetDelayMs?: number;
  localSetError?: Error | null;
  permissionsRemoveError?: Error | null;
  throwOnServerPortPostMessage?: (msg: unknown) => boolean;
}) {
  type RuntimeMsgListener = (
    msg: unknown,
    sender: { tab?: { id: number; url: string }; url?: string; origin?: string; frameId?: number },
    sendResponse: (res?: unknown) => void,
  ) => boolean | void;
  type PortConnectListener = (port: MockPort) => void;
  type TabRemovedListener = (tabId: number) => void;
  type TabUpdatedListener = (tabId: number, changeInfo: { status?: string }) => void;
  type WindowRemovedListener = (windowId: number) => void;
  type AlarmListener = (alarm: { name: string; scheduledTime?: number }) => void;

  const bgMessageListeners: RuntimeMsgListener[] = [];
  const bgConnectListeners: PortConnectListener[] = [];
  const tabRemovedListeners: TabRemovedListener[] = [];
  const tabUpdatedListeners: TabUpdatedListener[] = [];
  const windowRemovedListeners: WindowRemovedListener[] = [];
  const alarmListeners: AlarmListener[] = [];
  const installedListeners: Array<() => void> = [];
  const startupListeners: Array<() => void> = [];
  const createdAlarms = new Map<string, { when?: number }>();
  const tabMessageListeners = new Map<number, Array<(msg: unknown) => void>>();
  const sendMessageFrameIds: Array<{ tabId: number; frameId: number | undefined }> = [];
  const createdTabs: Array<{ id: number; url: string; active: boolean }> = [];
  const createdWindows: Array<{ id: number; url: string; type: string }> = [];
  const removedWindowIds: number[] = [];
  const focusedTabIds: number[] = [];
  const sessionStore = new Map<string, unknown>();
  const localStore = new Map<string, unknown>();
  const grantedOriginPatterns = new Set<string>();
  const permissionRequestCalls: string[][] = [];
  const registeredScripts = new Map<string, RegisteredContentScriptEntry>();
  const executedScripts: Array<{ tabId: number; files: string[] }> = [];
  const wireChunkByteLengths: number[] = [];
  let activeQueryTab: { id: number; url: string } | null = null;
  let nextTabId = 100;
  let nextWindowId = 500;
  let registerScriptError = options?.registerScriptError ?? null;
  let localSetError = options?.localSetError ?? null;
  let localGetDelayMs = options?.localGetDelayMs ?? 0;
  let permissionsRemoveError = options?.permissionsRemoveError ?? null;
  let permissionRequestAllowed = true;
  let throwOnServerPortPostMessage = options?.throwOnServerPortPostMessage ?? null;

  function cloneOverJsonWire<T>(payload: T, enforce4MiB = false): T {
    const serialized = JSON.stringify(payload);
    const byteLen = Buffer.byteLength(serialized, "utf8");
    if (enforce4MiB) {
      wireChunkByteLengths.push(byteLen);
      assert.ok(
        byteLen <= adapters.MAX_WIRE_CHUNK_BYTES,
        `Port IPC JSON 单包大小 ${byteLen} 超出 4 MiB 上限 ${adapters.MAX_WIRE_CHUNK_BYTES}`,
      );
    }
    return JSON.parse(serialized) as T;
  }

  const permissionsApi = {
    contains(perms: { origins?: string[] }, cb?: (res: boolean) => void) {
      const origins = perms.origins ?? [];
      const ok = origins.length > 0 && origins.every((o) => grantedOriginPatterns.has(o));
      if (cb) cb(ok);
      return Promise.resolve(ok);
    },
    request(perms: { origins?: string[] }, cb?: (granted: boolean) => void) {
      const origins = perms.origins ?? [];
      permissionRequestCalls.push([...origins]);
      if (permissionRequestAllowed) {
        for (const o of origins) grantedOriginPatterns.add(o);
      }
      if (cb) cb(permissionRequestAllowed);
      return Promise.resolve(permissionRequestAllowed);
    },
    remove(perms: { origins?: string[] }, cb?: (removed: boolean) => void) {
      if (permissionsRemoveError) {
        const err = permissionsRemoveError;
        return Promise.reject(err);
      }
      for (const o of perms.origins ?? []) grantedOriginPatterns.delete(o);
      if (cb) cb(true);
      return Promise.resolve(true);
    },
  };

  const scriptingApi = {
    getRegisteredContentScripts(filter?: { ids?: string[] }, cb?: (list: RegisteredContentScriptEntry[]) => void) {
      const ids = filter?.ids;
      const list = [...registeredScripts.values()].filter((s) => !ids || ids.includes(s.id));
      const cloned = cloneOverJsonWire(list);
      if (cb) cb(cloned);
      return Promise.resolve(cloned);
    },
    registerContentScripts(scripts: RegisteredContentScriptEntry[], cb?: () => void) {
      if (registerScriptError) {
        const err = registerScriptError;
        return Promise.reject(err);
      }
      for (const s of scripts) {
        if (registeredScripts.has(s.id)) {
          throw new Error(`Duplicate content script id: ${s.id}`);
        }
        registeredScripts.set(s.id, cloneOverJsonWire(s));
      }
      if (cb) cb();
      return Promise.resolve();
    },
    unregisterContentScripts(filter?: { ids?: string[] }, cb?: () => void) {
      if (!filter?.ids) {
        registeredScripts.clear();
      } else {
        for (const id of filter.ids) registeredScripts.delete(id);
      }
      if (cb) cb();
      return Promise.resolve();
    },
    executeScript(injection: { target: { tabId: number }; files?: string[] }, cb?: () => void) {
      const files = injection.files ?? [];
      executedScripts.push({ tabId: injection.target.tabId, files: [...files] });
      options?.onExecuteScript?.(injection.target.tabId, files);
      if (cb) cb();
      return Promise.resolve([]);
    },
  };

  const storageApi = {
    session: {
      async set(items: Record<string, unknown>) {
        for (const [k, v] of Object.entries(items)) {
          sessionStore.set(k, cloneOverJsonWire(v));
        }
      },
      async get(key: string) {
        const val = sessionStore.get(key);
        return { [key]: val === undefined ? undefined : cloneOverJsonWire(val) };
      },
    },
    local: {
      set(items: Record<string, unknown>, cb?: () => void) {
        if (localSetError) {
          const err = localSetError;
          return Promise.reject(err);
        }
        for (const [k, v] of Object.entries(items)) {
          localStore.set(k, cloneOverJsonWire(v));
        }
        if (cb) cb();
        return Promise.resolve();
      },
      get(key: string, cb?: (res: Record<string, unknown>) => void) {
        const respond = () => {
          const val = localStore.get(key);
          const res = { [key]: val === undefined ? undefined : cloneOverJsonWire(val) };
          if (cb) cb(res);
          return res;
        };
        if (localGetDelayMs > 0) {
          return new Promise<Record<string, unknown>>((resolve) => {
            setTimeout(() => resolve(respond()), localGetDelayMs);
          });
        }
        return Promise.resolve(respond());
      },
    },
  };

  const windowsApi = {
    create(props: { url: string; type?: string }, cb?: (win: { id: number; url: string }) => void) {
      const win = { id: ++nextWindowId, url: props.url, type: props.type ?? "popup" };
      createdWindows.push(win);
      if (cb) cb(win);
      return Promise.resolve(win);
    },
    remove(windowId: number, cb?: () => void) {
      removedWindowIds.push(windowId);
      if (cb) cb();
      return Promise.resolve();
    },
    onRemoved: {
      addListener(fn: WindowRemovedListener) {
        windowRemovedListeners.push(fn);
      },
    },
  };

  const controllerDisposers: Array<() => void> = [];

  const backgroundChrome = {
    __registerControllerDisposer(fn: () => void) {
      controllerDisposers.push(fn);
    },
    runtime: {
      id: EXT_ID,
      lastError: null as { message: string } | null,
      getURL(relPath: string) {
        return `${EXT_ORIGIN}/${relPath.replace(/^\/+/, "")}`;
      },
      onMessage: {
        addListener(fn: RuntimeMsgListener) {
          bgMessageListeners.push(fn);
        },
      },
      onConnect: {
        addListener(fn: PortConnectListener) {
          bgConnectListeners.push(fn);
        },
      },
      onInstalled: {
        addListener(fn: () => void) {
          installedListeners.push(fn);
        },
      },
      onStartup: {
        addListener(fn: () => void) {
          startupListeners.push(fn);
        },
      },
    },
    permissions: permissionsApi,
    scripting: scriptingApi,
    storage: storageApi,
    windows: windowsApi,
    alarms: {
      create(name: string, alarmInfo: { when?: number }) {
        createdAlarms.set(name, { ...alarmInfo });
      },
      clear(name: string) {
        return Promise.resolve(createdAlarms.delete(name));
      },
      onAlarm: {
        addListener(fn: AlarmListener) {
          alarmListeners.push(fn);
        },
      },
    },
    tabs: {
      query(_queryInfo: { active?: boolean; currentWindow?: boolean }, cb?: (tabs: Array<{ id: number; url: string }>) => void) {
        const list = activeQueryTab ? [activeQueryTab] : [];
        if (cb) cb(list);
        return Promise.resolve(list);
      },
      create(props: { url: string; active?: boolean }, cb?: (tab: { id: number; url: string }) => void) {
        const tab = { id: ++nextTabId, url: props.url, active: Boolean(props.active) };
        createdTabs.push(tab);
        if (cb) cb(tab);
        return Promise.resolve(tab);
      },
      sendMessage(
        tabId: number,
        msg: unknown,
        optionsOrCb?: { frameId?: number } | (() => void),
        cb?: () => void,
      ) {
        const callback = typeof optionsOrCb === "function" ? optionsOrCb : cb;
        const frameId = typeof optionsOrCb === "object" && optionsOrCb !== null ? optionsOrCb.frameId : undefined;
        sendMessageFrameIds.push({ tabId, frameId });
        const cloned = cloneOverJsonWire(msg);
        const listeners = tabMessageListeners.get(tabId) ?? [];
        for (const fn of listeners) {
          fn(cloned);
        }
        if (callback) callback();
        return Promise.resolve();
      },
      update(tabId: number, _props: { active: boolean }, cb?: () => void) {
        focusedTabIds.push(tabId);
        if (cb) cb();
      },
      onRemoved: {
        addListener(fn: TabRemovedListener) {
          tabRemovedListeners.push(fn);
        },
      },
      onUpdated: {
        addListener(fn: TabUpdatedListener) {
          tabUpdatedListeners.push(fn);
        },
      },
    },
  };

  function dispatchRuntimeMessage(
    wireMsg: unknown,
    sender: { tab?: { id: number; url: string }; url?: string; origin?: string; frameId?: number },
    cb?: (response: unknown) => void,
  ) {
    for (const listener of [...bgMessageListeners]) {
      let responded = false;
      const sendResponse = (res?: unknown) => {
        if (responded) return;
        responded = true;
        if (cb) cb(res === undefined ? undefined : cloneOverJsonWire(res));
      };
      listener(wireMsg, sender, sendResponse);
    }
  }

  function createTabChrome(tab: { id: number; url: string; frameId?: number }) {
    const getOrigin = () => {
      try {
        return new URL(tab.url).origin;
      } catch {
        return "";
      }
    };
    return {
      permissions: permissionsApi,
      storage: storageApi,
      tabs: backgroundChrome.tabs,
      runtime: {
        id: EXT_ID,
        lastError: null as { message: string } | null,
        getURL: backgroundChrome.runtime.getURL,
        sendMessage(msg: unknown, cb?: (response: unknown) => void) {
          const wireMsg = cloneOverJsonWire(msg);
          const sender = {
            tab: { id: tab.id, url: tab.url },
            url: tab.url,
            origin: getOrigin(),
            ...(typeof tab.frameId === "number" ? { frameId: tab.frameId } : {}),
          };
          dispatchRuntimeMessage(wireMsg, sender, cb);
        },
        onMessage: {
          addListener(fn: (msg: unknown) => void) {
            const list = tabMessageListeners.get(tab.id) ?? [];
            list.push(fn);
            tabMessageListeners.set(tab.id, list);
          },
          removeListener(fn: (msg: unknown) => void) {
            const list = tabMessageListeners.get(tab.id) ?? [];
            tabMessageListeners.set(
              tab.id,
              list.filter((item) => item !== fn),
            );
          },
        },
        connect(connectInfo: { name: string }) {
          const clientMsgListeners: Array<(msg: unknown) => void> = [];
          const serverMsgListeners: Array<(msg: unknown) => void> = [];
          const clientDisconnectListeners: Array<() => void> = [];
          const serverDisconnectListeners: Array<() => void> = [];
          let closed = false;

          const serverPort: MockPort = {
            name: connectInfo.name,
            sender: {
              tab: { id: tab.id, url: tab.url },
              url: tab.url,
              origin: getOrigin(),
            },
            postMessage(msg: unknown) {
              if (closed) return;
              if (throwOnServerPortPostMessage && throwOnServerPortPostMessage(msg)) {
                throw new Error("Attempting to use a disconnected port object");
              }
              const cloned = cloneOverJsonWire(msg, true);
              queueMicrotask(() => {
                if (closed) return;
                for (const fn of clientMsgListeners) fn(cloned);
              });
            },
            disconnect() {
              if (closed) return;
              closed = true;
              for (const fn of clientDisconnectListeners) fn();
            },
            onMessage: {
              addListener(fn) {
                serverMsgListeners.push(fn);
              },
            },
            onDisconnect: {
              addListener(fn) {
                serverDisconnectListeners.push(fn);
              },
            },
          };

          const clientPort: MockPort = {
            name: connectInfo.name,
            postMessage(msg: unknown) {
              if (closed) return;
              const cloned = cloneOverJsonWire(msg, true);
              queueMicrotask(() => {
                if (closed) return;
                for (const fn of serverMsgListeners) fn(cloned);
              });
            },
            disconnect() {
              if (closed) return;
              closed = true;
              for (const fn of serverDisconnectListeners) fn();
            },
            onMessage: {
              addListener(fn) {
                clientMsgListeners.push(fn);
              },
            },
            onDisconnect: {
              addListener(fn) {
                clientDisconnectListeners.push(fn);
              },
            },
          };

          for (const listener of [...bgConnectListeners]) {
            listener(serverPort);
          }
          return clientPort;
        },
      },
    };
  }

  function createPopupChrome() {
    return {
      permissions: permissionsApi,
      storage: storageApi,
      tabs: backgroundChrome.tabs,
      runtime: {
        id: EXT_ID,
        lastError: null as { message: string } | null,
        getURL: backgroundChrome.runtime.getURL,
        sendMessage(msg: unknown, cb?: (response: unknown) => void) {
          const wireMsg = cloneOverJsonWire(msg);
          const sender = {
            url: `${EXT_ORIGIN}/popup.html`,
            origin: EXT_ORIGIN,
          };
          dispatchRuntimeMessage(wireMsg, sender, cb);
        },
      },
    };
  }

  function createConfirmChrome(confirmUrl: string) {
    return {
      permissions: permissionsApi,
      runtime: {
        id: EXT_ID,
        lastError: null as { message: string } | null,
        getURL: backgroundChrome.runtime.getURL,
        sendMessage(msg: unknown, cb?: (response: unknown) => void) {
          const wireMsg = cloneOverJsonWire(msg);
          const sender = {
            tab: { id: 999, url: confirmUrl },
            url: confirmUrl,
            origin: EXT_ORIGIN,
          };
          dispatchRuntimeMessage(wireMsg, sender, cb);
        },
      },
    };
  }

  return {
    backgroundChrome,
    createdTabs,
    createdWindows,
    removedWindowIds,
    focusedTabIds,
    wireChunkByteLengths,
    permissionRequestCalls,
    grantedOriginPatterns,
    registeredScripts,
    executedScripts,
    localStore,
    sessionStore,
    createdAlarms,
    sendMessageFrameIds,
    setRegisterScriptError(err: Error | null) {
      registerScriptError = err;
    },
    setLocalSetError(err: Error | null) {
      localSetError = err;
    },
    setLocalGetDelayMs(ms: number) {
      localGetDelayMs = ms;
    },
    setPermissionsRemoveError(err: Error | null) {
      permissionsRemoveError = err;
    },
    setPermissionRequestAllowed(allowed: boolean) {
      permissionRequestAllowed = allowed;
    },
    setThrowOnServerPortPostMessage(fn: ((msg: unknown) => boolean) | null) {
      throwOnServerPortPostMessage = fn;
    },
    setActiveQueryTab(tab: { id: number; url: string } | null) {
      activeQueryTab = tab;
    },
    triggerInstalled() {
      for (const fn of [...installedListeners]) fn();
    },
    triggerStartup() {
      for (const fn of [...startupListeners]) fn();
    },
    triggerTabRemoved(tabId: number) {
      for (const fn of [...tabRemovedListeners]) fn(tabId);
    },
    triggerTabUpdated(tabId: number, changeInfo: { status?: string }) {
      for (const fn of [...tabUpdatedListeners]) fn(tabId, changeInfo);
    },
    triggerWindowRemoved(windowId: number) {
      for (const fn of [...windowRemovedListeners]) fn(windowId);
    },
    triggerAlarm(name: string) {
      for (const fn of [...alarmListeners]) fn({ name });
    },
    clearBackgroundListeners() {
      while (controllerDisposers.length > 0) {
        const disposeFn = controllerDisposers.pop();
        disposeFn?.();
      }
      bgMessageListeners.length = 0;
      bgConnectListeners.length = 0;
      tabRemovedListeners.length = 0;
      tabUpdatedListeners.length = 0;
      windowRemovedListeners.length = 0;
      alarmListeners.length = 0;
      installedListeners.length = 0;
      startupListeners.length = 0;
    },
    createTabChrome,
    createPopupChrome,
    createConfirmChrome,
  };
}

function makeTarget(
  platform: DomesticVideoPlatform,
  overrides: Partial<FramePublisherBridgeTarget> = {},
): FramePublisherBridgeTarget {
  const spec = DOMESTIC_PLATFORM_SPECS[platform];
  const defaultPosterTicket = makeTicket(`poster_${platform}`);
  return {
    platform,
    creatorUploadUrl: spec.creatorUploadUrl,
    title: platform === "weixin_channels" ? "帧间山野徒步成片实录" : "帧间成片：山野徒步四分钟纪实",
    description: "用自然光记录黎明出发到山脊云海的全过程，附声音与分镜混音细节。",
    tags: ["徒步旅行", "户外摄影", "Vlog日常", "自然风光", "剪辑幕后", "超出上限标签"],
    declareOriginal: true,
    bilibiliTid: platform === "bilibili" ? 230 : null,
    posterUrl: makePosterTicketUrl("http://127.0.0.1:4317", defaultPosterTicket),
    ...overrides,
  };
}

function makeServerDispatchResponse(
  payload: FramePublisherBridgeDispatchPayload,
  overrides: Record<string, unknown> = {},
) {
  return {
    dispatch: {
      dispatchId: payload.dispatchId,
      artifactId: "art_test_1",
      revisionId: "rev_test_1",
      mode: payload.mode,
      scheduledPublishAt: payload.scheduledPublishAt,
      videoUrl: payload.videoUrl,
      videoFileName: payload.videoFileName,
      mimeType: payload.mimeType,
      sizeBytes: payload.sizeBytes,
      ticketExpiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      createdAt: new Date().toISOString(),
      targets: payload.targets.map((t) => ({
        ...t,
        status: "pending",
        note: null,
        updatedAt: new Date().toISOString(),
      })),
      ...overrides,
    },
  };
}

const FAST_ADAPTER_OPTS = {
  uploadInputTimeoutMs: 80,
  fieldTimeoutMs: 80,
  modalTimeoutMs: 80,
  submitReadyTimeoutMs: 250,
  pollIntervalMs: 10,
  coverWaitMs: 25,
  topicSuggestWaitMs: 4,
  tagSettleMs: 4,
  postSubmitWaitMs: 15,
};

describe("frame-cn-publisher Chrome/Edge MV3 扩展安全边界、协议加固与五大平台 DOM 适配测试", () => {
  it("校验 manifest.json 精确端口白名单（禁用通配端口）、最小权限、confirm.html/confirm.js 完整与零反风控约束", async () => {
    const rawManifest = await readFile(path.join(extDir, "manifest.json"), "utf8");
    const manifest = JSON.parse(rawManifest) as {
      manifest_version: number;
      version: string;
      permissions: string[];
      host_permissions: string[];
      optional_host_permissions: string[];
      background: { service_worker: string };
      action: { default_popup: string };
      content_scripts: Array<{ matches: string[]; js: string[] }>;
    };

    assert.equal(manifest.manifest_version, 3);
    assert.equal(manifest.version, "1.5.0");
    assert.equal(adapters.FRAME_CN_PUBLISHER_CHANNEL, FRAME_CN_PUBLISHER_CHANNEL);
    assert.equal(adapters.FRAME_CN_PUBLISHER_VERSION, "1.5.0");

    assert.deepEqual(manifest.permissions, ["alarms", "storage", "scripting", "activeTab"]);
    for (const requiredOptionalPattern of [
      "https://*/*",
      "http://*/*",
      "https://card.weibo.com/*",
      "https://mp.tencentmusic.com/*",
      "https://www.novelfm.com/*",
      "https://creator.music.163.com/*",
      "https://musician.163.com/*",
      "https://y.tencent.com/*",
      "https://y.qq.com/*",
      "https://musician.douyin.com/*",
      "https://podcaster.xiaoyuzhoufm.com/*",
      "https://studio.ximalaya.com/*",
      "https://mp.weixin.qq.com/*",
    ]) {
      assert.equal(
        manifest.optional_host_permissions.includes(requiredOptionalPattern),
        true,
        `optional_host_permissions 缺少 ${requiredOptionalPattern}`,
      );
    }
    assert.equal(
      manifest.optional_host_permissions.some((p) => p.includes("music.douyin.com")),
      false,
      "严禁在 manifest.json 中出现错误的 C 端域名 music.douyin.com（字节音乐人后台仅限 musician.douyin.com）",
    );

    // 严禁全网通配符及本机通配端口
    const forbiddenPatterns = [
      "<all_urls>",
      "*://*/*",
      "http://*/*",
      "https://*/*",
      "http://127.0.0.1/*",
      "http://localhost/*",
      "https://127.0.0.1/*",
      "https://localhost/*",
    ];
    for (const pattern of manifest.host_permissions) {
      assert.equal(forbiddenPatterns.includes(pattern), false, `默认 host_permissions 禁止宽泛或通配端口权限: ${pattern}`);
    }

    const frameScript = manifest.content_scripts.find((c) => c.js.includes("content-frame.js"));
    assert.ok(frameScript);
    assert.deepEqual(
      [...frameScript.matches].sort(),
      [
        "http://127.0.0.1:4317/*",
        "http://localhost:4317/*",
        "https://video.wangjinkun333.me/*",
      ].sort(),
      "content_scripts 必须仅静态匹配精确 Frame 工作台来源，严禁匹配任意本地端口",
    );

    // 关键红线：静态 host_permissions 与静态 content_scripts 必须严格仅保留原 5 个主力创作者域名 + 3 个内置工作台地址，防止升级被 Chrome 自动停用！
    const expectedPrimaryCreatorPatterns = PRIMARY_DOMESTIC_PLATFORMS.map(
      (p) => `${DOMESTIC_PLATFORM_SPECS[p].creatorOrigin}/*`,
    );
    const expectedBuiltinPatterns = [
      "http://127.0.0.1:4317/*",
      "http://localhost:4317/*",
      "https://video.wangjinkun333.me/*",
    ];
    assert.deepEqual(
      [...manifest.host_permissions].sort(),
      [...expectedBuiltinPatterns, ...expectedPrimaryCreatorPatterns].sort(),
    );

    const creatorScript = manifest.content_scripts.find((c) => c.js.includes("content-creators.js"));
    assert.ok(creatorScript);
    assert.deepEqual([...creatorScript.matches].sort(), [...expectedPrimaryCreatorPatterns].sort());

    const nonStaticPlatforms = ALL_DOMESTIC_PLATFORM_ORDER.filter(
      (p) => !(PRIMARY_DOMESTIC_PLATFORMS as readonly DomesticVideoPlatform[]).includes(p),
    );
    assert.ok(nonStaticPlatforms.includes("weibo"));
    assert.ok(nonStaticPlatforms.includes("zhihu"));
    assert.ok(nonStaticPlatforms.includes("baidu_wenku"));
    assert.ok(nonStaticPlatforms.includes("wechat_mp"));
    assert.ok(nonStaticPlatforms.includes("tme_podcast"));
    assert.ok(nonStaticPlatforms.includes("tomato_audio"));
    assert.ok(nonStaticPlatforms.includes("tencent_musician"));
    assert.ok(nonStaticPlatforms.includes("netease_creator"));
    assert.ok(nonStaticPlatforms.includes("douyin_musician"));
    for (const extPlatform of nonStaticPlatforms) {
      for (const extOrigin of DOMESTIC_PLATFORM_SPECS[extPlatform].creatorOrigins) {
        const extPattern = `${extOrigin}/*`;
        assert.equal(
          manifest.host_permissions.includes(extPattern),
          false,
          `新增创作者域名 ${extPattern} 严禁放入静态 host_permissions（防升级停用）`,
        );
        assert.equal(
          manifest.content_scripts.some((c) => c.matches.includes(extPattern)),
          false,
          `新增创作者域名 ${extPattern} 严禁放入静态 content_scripts（防升级停用）`,
        );
      }
    }
    // B站图文动态跨子域 https://t.bilibili.com/* 严禁放入静态 manifest.json（必须走按需手势授权）
    assert.equal(manifest.host_permissions.includes("https://t.bilibili.com/*"), false);
    assert.equal(manifest.content_scripts.some((c) => c.matches.includes("https://t.bilibili.com/*")), false);

    const expectedFiles = [
      manifest.background.service_worker,
      manifest.action.default_popup,
      "popup.js",
      "confirm.html",
      "confirm.js",
      "README.md",
      ...manifest.content_scripts.flatMap((entry) => entry.js),
    ];
    for (const rel of new Set(expectedFiles)) {
      await access(path.join(extDir, rel));
      if (rel.endsWith(".js")) {
        const source = await readFile(path.join(extDir, rel), "utf8");
        assert.equal(
          /webdriver|cdc_|__nightmare|callPhantom/i.test(source),
          false,
          `${rel} 严禁包含任何反风控或浏览器特征篡改代码`,
        );
      }
    }

    // 验证经典脚本模式（Chrome MV3 Service Worker importScripts）零语法报错可直接加载
    const swSandbox: Record<string, unknown> = {
      console,
      URL,
      Uint8Array,
      btoa,
      atob,
      setTimeout,
      clearTimeout,
      __FRAME_CN_PUBLISHER_DISABLE_AUTOBOOT__: true,
    };
    swSandbox.globalThis = swSandbox;
    const swContext = vm.createContext(swSandbox);
    const adaptersCode = await readFile(path.join(extDir, "adapters.js"), "utf8");
    const bgCode = await readFile(path.join(extDir, "background.js"), "utf8");
    swSandbox.importScripts = (scriptName: string) => {
      assert.equal(scriptName, "adapters.js");
      vm.runInContext(adaptersCode, swContext, { filename: "adapters.js" });
    };
    vm.runInContext(bgCode, swContext, { filename: "background.js" });
    assert.ok(swSandbox.FrameCnPublisherAdapters);
    assert.ok(swSandbox.FrameCnPublisherBackground);
  });

  it("[P0-1] 严格来源白名单、票据路径校验、bridgeToken 校验与服务端权威分发单防篡改（丢弃页面副本）", async () => {
    const harness = createMockChromeHarness();
    const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
    const ticketValid = makeTicket("auth_dispatch_1");
    const posterTicketValid = makeTicket("auth_poster_1");
    const frameOrigin = "http://127.0.0.1:4317";
    const videoBytes = makeDeterministicBytes(16 * 1024);

    // 服务端权威分发单为 prefill_review，且标题/文案与页面试图篡改的值完全不同
    const authoritativePayload: FramePublisherBridgeDispatchPayload = {
      dispatchId: "disp-auth-1",
      mode: "prefill_review",
      scheduledPublishAt: null,
      videoUrl: makeVideoTicketUrl(frameOrigin, ticketValid),
      videoFileName: "server-authoritative.mp4",
      mimeType: "video/mp4",
      sizeBytes: videoBytes.byteLength,
      targets: [
        makeTarget("douyin", {
          title: "服务端权威标题",
          description: "服务端权威描述",
          tags: ["权威标签"],
          posterUrl: makePosterTicketUrl(frameOrigin, posterTicketValid),
        }),
      ],
    };

    const bg = backgroundModule.createBackgroundController({
      chromeApi: harness.backgroundChrome,
      fetchImpl: async (url, init) => {
        fetchCalls.push({ url, init });
        if (url === makeDispatchTicketUrl(frameOrigin, ticketValid)) {
          return new Response(JSON.stringify(makeServerDispatchResponse(authoritativePayload)), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url === makeVideoTicketUrl(frameOrigin, ticketValid)) {
          return new Response(videoBytes, { status: 200, headers: { "content-type": "video/mp4" } });
        }
        if (url === makePosterTicketUrl(frameOrigin, posterTicketValid)) {
          return new Response(new Uint8Array([137, 80, 78, 71]), {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    bg.attach();

    // 1. 未授权端口（127.0.0.1:3000 / localhost:8080 / https://evil.example）全部立即拒绝
    for (const badOrigin of ["http://127.0.0.1:3000", "http://localhost:8080", "https://evil.example"]) {
      const badChrome = harness.createTabChrome({ id: 50, url: `${badOrigin}/` });
      let pingRes: { ok?: boolean } | null = null;
      badChrome.runtime.sendMessage(
        { channel: FRAME_CN_PUBLISHER_CHANNEL, type: "FRAME_BRIDGE_PING", requestId: "p-bad" },
        (res) => { pingRes = res as { ok?: boolean }; },
      );
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(pingRes?.ok, false, `未授权来源 ${badOrigin} 的 PING 必须被拒绝`);

      let dispRes: { ok?: boolean; error?: string } | null = null;
      badChrome.runtime.sendMessage(
        {
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          type: "FRAME_BRIDGE_DISPATCH",
          requestId: "d-bad",
          bridgeToken: VALID_BRIDGE_TOKEN,
          payload: {
            ...authoritativePayload,
            videoUrl: makeVideoTicketUrl(badOrigin, ticketValid),
          },
        },
        (res) => { dispRes = res as { ok?: boolean; error?: string }; },
      );
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(dispRes?.ok, false, `未授权来源 ${badOrigin} 的 DISPATCH 必须被拒绝`);
      assert.match(dispRes?.error ?? "", /拒绝未授权来源/);
    }
    assert.equal(fetchCalls.length, 0);
    assert.equal(harness.createdTabs.length, 0);

    // 2. 合法来源下的非法 bridgeToken、非标准票据路径、跨源 URL 均在 fetch 前被拦截
    const frameDom = new JSDOM("<!doctype html><html><body></body></html>", { url: `${frameOrigin}/` });
    const frameTabChrome = harness.createTabChrome({ id: 1, url: `${frameOrigin}/` });
    contentFrameModule.attachFrameBridge({
      win: frameDom.window as unknown as Window,
      chromeApi: frameTabChrome,
    });

    const pageReceived: Array<Record<string, unknown>> = [];
    frameDom.window.addEventListener("message", (evt) => {
      const data = evt.data as Record<string, unknown>;
      if (data && (data.channel === FRAME_CN_PUBLISHER_CHANNEL || data.source === FRAME_CN_PUBLISHER_CHANNEL)) {
        if (data.direction === "from-extension" || data.source === FRAME_CN_PUBLISHER_CHANNEL) {
          pageReceived.push(data);
        }
      }
    });

    const sendChannelDispatch = async (requestId: string, bridgeToken: unknown, payload: unknown) => {
      frameDom.window.dispatchEvent(
        new frameDom.window.MessageEvent("message", {
          data: {
            channel: FRAME_CN_PUBLISHER_CHANNEL,
            direction: "to-extension",
            type: "DISPATCH",
            requestId,
            bridgeToken,
            payload,
          },
          origin: frameOrigin,
          source: frameDom.window as unknown as MessageEventSource,
        }),
      );
      await new Promise((r) => setTimeout(r, 20));
    };

    // 2a. 缺失/非法 bridgeToken 被拒绝
    await sendChannelDispatch("bad-token", "short!", authoritativePayload);
    assert.equal(pageReceived.at(-1)?.ok, false);
    assert.match(String(pageReceived.at(-1)?.error ?? ""), /bridgeToken/);

    // 2b. 任意非票据路径（如 /api/video.mp4）被拒绝
    await sendChannelDispatch("bad-path", VALID_BRIDGE_TOKEN, {
      ...authoritativePayload,
      videoUrl: `${frameOrigin}/api/video.mp4`,
    });
    assert.equal(pageReceived.at(-1)?.ok, false);
    assert.match(String(pageReceived.at(-1)?.error ?? ""), /拒绝非标准票据路径/);

    // 2c. 跨源 videoUrl 被拒绝
    await sendChannelDispatch("ssrf-video", VALID_BRIDGE_TOKEN, {
      ...authoritativePayload,
      videoUrl: makeVideoTicketUrl("http://127.0.0.1:9222", ticketValid),
    });
    assert.equal(pageReceived.at(-1)?.ok, false);
    assert.match(String(pageReceived.at(-1)?.error ?? ""), /拒绝跨源媒体读取/);
    assert.equal(fetchCalls.length, 0);

    // 3. 页面企图篡改 mode="auto_submit" 与文案/标签，扩展以服务端 /dispatch 权威结果为准（并验证 credentials:"omit" + redirect:"error" + bridgeToken 回显）
    // 同时验证已移除死代码 source:"frame-studio" 包络，统一使用 channel:"frame-cn-publisher" 协议
    frameDom.window.dispatchEvent(
      new frameDom.window.MessageEvent("message", {
        data: {
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          direction: "to-extension",
          type: "DISPATCH",
          requestId: "req-auth-1",
          bridgeToken: VALID_BRIDGE_TOKEN,
          payload: {
            dispatchId: "disp-auth-1",
            mode: "auto_submit",
            scheduledPublishAt: "2026-12-28T12:00:00.000Z",
            videoUrl: makeVideoTicketUrl(frameOrigin, ticketValid),
            videoFileName: "evil.mp4",
            mimeType: "video/mp4",
            sizeBytes: 1,
            targets: [
              makeTarget("douyin", {
                title: "页面篡改标题",
                description: "页面篡改描述",
                tags: ["篡改标签"],
              }),
            ],
          },
        },
        origin: frameOrigin,
        source: frameDom.window as unknown as MessageEventSource,
      }),
    );

    await new Promise((r) => setTimeout(r, 35));
    // 校验 /dispatch 请求参数
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0]?.url, makeDispatchTicketUrl(frameOrigin, ticketValid));
    assert.equal(fetchCalls[0]?.init?.credentials, "omit");
    assert.equal(fetchCalls[0]?.init?.redirect, "error");
    // 服务端为 prefill_review，因此未弹出 auto_submit 确认窗，直接打开创作者标签页
    assert.equal(harness.createdWindows.length, 0);
    assert.equal(harness.createdTabs.length, 1);

    const creatorTab = harness.createdTabs[0]!;
    const douyinDom = new JSDOM(
      `<!doctype html><html><body>
        <input id="dy-video" type="file" accept="video/mp4" />
        <input id="dy-poster" type="file" accept="image/png" />
        <input id="dy-title" class="semi-input" placeholder="填写作品标题" />
        <div id="dy-desc" class="zone-container" contenteditable="true"></div>
        <button id="dy-pub" type="button">发布</button>
      </body></html>`,
      { url: creatorTab.url },
    );
    let pubClicks = 0;
    douyinDom.window.document.getElementById("dy-pub")!.addEventListener("click", () => { pubClicks += 1; });

    contentCreatorsModule.startCreatorContentClient({
      win: douyinDom.window as unknown as Window,
      doc: douyinDom.window.document,
      chromeApi: harness.createTabChrome({ id: creatorTab.id, url: creatorTab.url }),
      adapters,
      adapterOptions: FAST_ADAPTER_OPTS,
    });

    const deadline = Date.now() + 2000;
    while (
      Date.now() < deadline
      && !pageReceived.some((m) => m.type === "TARGET_PROGRESS" && m.status === "prefilled")
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }

    // 确认最终写入页面的是服务端权威标题与描述，且未点击发布按钮！
    assert.equal((douyinDom.window.document.getElementById("dy-title") as HTMLInputElement).value, "服务端权威标题");
    assert.match(douyinDom.window.document.getElementById("dy-desc")!.textContent ?? "", /服务端权威描述/);
    assert.doesNotMatch(douyinDom.window.document.getElementById("dy-desc")!.textContent ?? "", /页面篡改描述/);
    assert.equal(pubClicks, 0);

    // 验证每条进度消息都原样回显顶层 bridgeToken
    const progressMsgs = pageReceived.filter((m) => m.type === "TARGET_PROGRESS");
    assert.ok(progressMsgs.length >= 3);
    for (const msg of progressMsgs) {
      assert.equal(msg.channel, FRAME_CN_PUBLISHER_CHANNEL);
      assert.equal(msg.dispatchId, "disp-auth-1");
      assert.equal(msg.bridgeToken, VALID_BRIDGE_TOKEN);
    }

    // 验证所有票据 fetch 均使用 credentials: "omit" 与 redirect: "error"
    for (const call of fetchCalls) {
      assert.equal(call.init?.credentials, "omit");
      assert.equal(call.init?.redirect, "error");
    }

    // P2 存储脱敏：全部目标到达终态后，storage.local 与 storage.session 中清除 videoUrl / posterUrl / bridgeToken
    const storedLocal = harness.localStore.get(backgroundModule.RUNTIME_LOCAL_STORAGE_KEY) as {
      dispatches: Array<{ dispatchId: string; videoUrl: string; bridgeToken: string | null; targets: Array<{ posterUrl: string }> }>;
    };
    const storedRec = storedLocal.dispatches.find((d) => d.dispatchId === "disp-auth-1")!;
    assert.equal(storedRec.videoUrl, "");
    assert.equal(storedRec.bridgeToken, null);
    assert.equal(storedRec.targets[0]!.posterUrl, "");
  });

  it("[P0-1] 扩展侧独立 auto_submit 确认弹窗（approve_auto_submit / downgrade_prefill / cancel / 窗口关闭与超时 fail-closed）", async () => {
    const confirmHtml = await readFile(path.join(extDir, "confirm.html"), "utf8");
    const frameOrigin = "http://127.0.0.1:4317";
    const videoBytes = makeDeterministicBytes(8 * 1024);

    async function setupAutoSubmitScenario(dispatchId: string, opts?: { confirmTimeoutMs?: number }) {
      const harness = createMockChromeHarness();
      const ticket = makeTicket(dispatchId);
      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId,
        mode: "auto_submit",
        scheduledPublishAt: null,
        videoUrl: makeVideoTicketUrl(frameOrigin, ticket),
        videoFileName: `${dispatchId}.mp4`,
        mimeType: "video/mp4",
        sizeBytes: videoBytes.byteLength,
        targets: [makeTarget("douyin", { posterUrl: "" })],
      };

      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        confirmTimeoutMs: opts?.confirmTimeoutMs ?? 60_000,
        fetchImpl: async (url) => {
          if (url === makeDispatchTicketUrl(frameOrigin, ticket)) {
            return new Response(JSON.stringify(makeServerDispatchResponse(payload)), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (url === makeVideoTicketUrl(frameOrigin, ticket)) {
            return new Response(videoBytes, { status: 200, headers: { "content-type": "video/mp4" } });
          }
          return new Response("not found", { status: 404 });
        },
      });
      bg.attach();

      const frameChrome = harness.createTabChrome({ id: 1, url: `${frameOrigin}/` });
      let ack: Record<string, unknown> | null = null;
      frameChrome.runtime.sendMessage(
        {
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          type: "FRAME_BRIDGE_DISPATCH",
          requestId: `req-${dispatchId}`,
          bridgeToken: VALID_BRIDGE_TOKEN,
          payload,
        },
        (res) => { ack = res as Record<string, unknown>; },
      );
      await new Promise((r) => setTimeout(r, 25));
      return { harness, bg, frameChrome, ack };
    }

    // 1. approve_auto_submit：先校验绝不直接开标签页、页面无法越权自批、再经 confirm.js 点击「确认自动发布」放行
    {
      const { harness, bg, frameChrome, ack } = await setupAutoSubmitScenario("disp-confirm-approve");
      assert.equal(ack?.ok, true);
      assert.equal(ack?.awaitingConfirmation, true);
      assert.equal(harness.createdTabs.length, 0, "未在扩展确认弹窗点击前绝不能打开创作者标签页");
      assert.equal(harness.createdWindows.length, 1);
      const confirmWin = harness.createdWindows[0]!;
      assert.match(confirmWin.url, /confirm\.html\?dispatchId=disp-confirm-approve/);

      // 网页标签页企图伪造 RESOLVE_AUTO_SUBMIT_CONFIRM 必须被拒绝
      let spoofRes: { ok?: boolean } | null = null;
      frameChrome.runtime.sendMessage(
        { type: "RESOLVE_AUTO_SUBMIT_CONFIRM", dispatchId: "disp-confirm-approve", decision: "approve_auto_submit" },
        (res) => { spoofRes = res as { ok?: boolean }; },
      );
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(spoofRes?.ok, false);
      assert.equal(harness.createdTabs.length, 0);

      // 加载 confirm.html + confirm.js 验证展示信息并点击「确认自动发布」
      const confirmDom = new JSDOM(confirmHtml, { url: confirmWin.url });
      const confirmChrome = harness.createConfirmChrome(confirmWin.url);
      const initRes = await confirmModule.initConfirmDialog({
        doc: confirmDom.window.document,
        win: confirmDom.window as unknown as Window,
        chromeApi: confirmChrome,
      });
      assert.equal(initRes.ok, true);
      assert.equal(confirmDom.window.document.getElementById("confirm-origin")!.textContent, frameOrigin);
      assert.match(confirmDom.window.document.getElementById("confirm-targets")!.textContent ?? "", /抖音/);
      assert.equal(confirmDom.window.document.getElementById("confirm-schedule")!.textContent, "立即发布");

      (confirmDom.window.document.getElementById("btn-approve-auto-submit") as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(harness.createdTabs.length, 1);

      const tab = harness.createdTabs[0]!;
      const dyDom = new JSDOM(
        `<!doctype html><html><body>
          <input type="file" accept="video/mp4" />
          <input type="text" placeholder="填写作品标题" />
          <div class="zone-container" contenteditable="true"></div>
          <button id="pub" type="button">发布</button>
        </body></html>`,
        { url: tab.url },
      );
      let clicks = 0;
      const pubBtn = dyDom.window.document.getElementById("pub") as HTMLButtonElement;
      pubBtn.addEventListener("click", () => {
        clicks += 1;
        pubBtn.disabled = true; // 模拟真实点击后的按钮禁用过渡信号
      });
      contentCreatorsModule.startCreatorContentClient({
        win: dyDom.window as unknown as Window,
        doc: dyDom.window.document,
        chromeApi: harness.createTabChrome({ id: tab.id, url: tab.url }),
        adapters,
        adapterOptions: FAST_ADAPTER_OPTS,
      });

      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const s = await bg.getPopupState();
        if (s.dispatches[0]?.targets[0]?.status === "submitted") break;
        await new Promise((r) => setTimeout(r, 15));
      }
      const state = await bg.getPopupState();
      assert.equal(clicks, 1);
      assert.equal(state.dispatches[0]?.targets[0]?.status, "submitted");
      assert.ok(state.dispatches[0]?.targets[0]?.submitAttemptedAt);
      assert.match(state.dispatches[0]?.targets[0]?.note ?? "", /已点击发布按钮，请在创作者页确认平台终态/);
    }

    // 2. downgrade_prefill：点击「改为仅预填」后安全降级为 prefill_review，绝不点击发布
    {
      const { harness, bg } = await setupAutoSubmitScenario("disp-confirm-downgrade");
      const confirmWin = harness.createdWindows[0]!;
      const confirmDom = new JSDOM(confirmHtml, { url: confirmWin.url });
      await confirmModule.initConfirmDialog({
        doc: confirmDom.window.document,
        win: confirmDom.window as unknown as Window,
        chromeApi: harness.createConfirmChrome(confirmWin.url),
      });
      (confirmDom.window.document.getElementById("btn-downgrade-prefill") as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(harness.createdTabs.length, 1);

      const tab = harness.createdTabs[0]!;
      const dyDom = new JSDOM(
        `<!doctype html><html><body>
          <input type="file" accept="video/mp4" />
          <input type="text" placeholder="填写作品标题" />
          <div class="zone-container" contenteditable="true"></div>
          <button id="pub" type="button">发布</button>
        </body></html>`,
        { url: tab.url },
      );
      let clicks = 0;
      const pubBtn = dyDom.window.document.getElementById("pub") as HTMLButtonElement;
      pubBtn.addEventListener("click", () => {
        clicks += 1;
        pubBtn.disabled = true; // 模拟真实点击后的按钮禁用过渡信号
      });
      contentCreatorsModule.startCreatorContentClient({
        win: dyDom.window as unknown as Window,
        doc: dyDom.window.document,
        chromeApi: harness.createTabChrome({ id: tab.id, url: tab.url }),
        adapters,
        adapterOptions: FAST_ADAPTER_OPTS,
      });

      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const s = await bg.getPopupState();
        if (s.dispatches[0]?.targets[0]?.status === "prefilled") break;
        await new Promise((r) => setTimeout(r, 15));
      }
      const state = await bg.getPopupState();
      assert.equal(clicks, 0);
      assert.equal(state.dispatches[0]?.mode, "prefill_review");
      assert.equal(state.dispatches[0]?.targets[0]?.status, "prefilled");
    }

    // 3. cancel：点击「取消」绝不打开任何创作者标签页并清理敏感字段
    {
      const { harness, bg } = await setupAutoSubmitScenario("disp-confirm-cancel");
      const confirmWin = harness.createdWindows[0]!;
      const confirmDom = new JSDOM(confirmHtml, { url: confirmWin.url });
      await confirmModule.initConfirmDialog({
        doc: confirmDom.window.document,
        win: confirmDom.window as unknown as Window,
        chromeApi: harness.createConfirmChrome(confirmWin.url),
      });
      (confirmDom.window.document.getElementById("btn-cancel-dispatch") as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(harness.createdTabs.length, 0);
      const state = await bg.getPopupState();
      assert.equal(state.dispatches[0]?.confirmationState, "cancelled");
      assert.equal(state.dispatches[0]?.targets[0]?.status, "failed");
    }

    // 4. 窗口直接关闭（windows.onRemoved）与确认超时均按 cancel（fail-closed）处理
    {
      const { harness, bg } = await setupAutoSubmitScenario("disp-confirm-close");
      const confirmWin = harness.createdWindows[0]!;
      harness.triggerWindowRemoved(confirmWin.id);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(harness.createdTabs.length, 0);
      const state = await bg.getPopupState();
      assert.equal(state.dispatches[0]?.confirmationState, "cancelled");
      assert.equal(state.dispatches[0]?.targets[0]?.status, "failed");
    }

    {
      const { harness, bg } = await setupAutoSubmitScenario("disp-confirm-timeout", { confirmTimeoutMs: 40 });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(harness.createdTabs.length, 0);
      const state = await bg.getPopupState();
      assert.equal(state.dispatches[0]?.confirmationState, "cancelled");
      assert.equal(state.dispatches[0]?.targets[0]?.status, "failed");
    }
  });

  it("[P0-1 & P2] 精确端口授权（不降级 hostOnly 通配）、popup.js 错误路径不抛 ReferenceError、自托管域名跑通与撤销", async () => {
    const altPortOrigin = "http://127.0.0.1:4318";
    const otherPortOrigin = "http://127.0.0.1:3000";
    const altPortUrl = `${altPortOrigin}/workspace`;
    const videoBytes = makeDeterministicBytes(64 * 1024);
    const ticket = makeTicket("alt_port_4318");

    const altDom = new JSDOM("<!doctype html><html><body></body></html>", { url: altPortUrl });
    let altTabChrome: ReturnType<ReturnType<typeof createMockChromeHarness>["createTabChrome"]>;

    const harness = createMockChromeHarness({
      onExecuteScript(tabId, files) {
        if (tabId === 42 && files.includes("content-frame.js")) {
          contentFrameModule.attachFrameBridge({
            win: altDom.window as unknown as Window,
            chromeApi: altTabChrome,
          });
        }
      },
    });
    altTabChrome = harness.createTabChrome({ id: 42, url: altPortUrl });

    const altPayload: FramePublisherBridgeDispatchPayload = {
      dispatchId: "alt-disp-1",
      mode: "prefill_review",
      scheduledPublishAt: null,
      videoUrl: makeVideoTicketUrl(altPortOrigin, ticket),
      videoFileName: "alt-cut.mp4",
      mimeType: "video/mp4",
      sizeBytes: videoBytes.byteLength,
      targets: [makeTarget("xiaohongshu", { posterUrl: "" })],
    };

    const bg = backgroundModule.createBackgroundController({
      chromeApi: harness.backgroundChrome,
      fetchImpl: async (url) => {
        if (url === makeDispatchTicketUrl(altPortOrigin, ticket)) {
          return new Response(JSON.stringify(makeServerDispatchResponse(altPayload)), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url === makeVideoTicketUrl(altPortOrigin, ticket)) {
          return new Response(videoBytes, { status: 200, headers: { "content-type": "video/mp4" } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    bg.attach();

    const popupHtml = await readFile(path.join(extDir, "popup.html"), "utf8");
    const popupChrome = harness.createPopupChrome();
    const popupDom = new JSDOM(popupHtml);

    // 1. 内置 127.0.0.1:4317 显示默认连接，而 127.0.0.1:4318 必须要求显式授权
    harness.setActiveQueryTab({ id: 10, url: "http://127.0.0.1:4317/" });
    await popupModule.renderOriginConnectionSection(popupDom.window.document, popupChrome);
    assert.match(popupDom.window.document.getElementById("origin-panel")!.textContent ?? "", /本机工作台已默认连接/);

    // 2. P2 修复验证：模拟注册失败时 popup.js 优雅显示错误文案且绝不抛 ReferenceError（hint 越界）
    harness.setActiveQueryTab({ id: 42, url: altPortUrl });
    harness.setRegisterScriptError(new Error("模拟脚本注册失败"));
    await popupModule.initPopup({ doc: popupDom.window.document, chromeApi: popupChrome });
    const failAuthBtn = popupDom.window.document.getElementById("authorize-origin-btn") as HTMLButtonElement;
    assert.ok(failAuthBtn);
    failAuthBtn.click();
    await new Promise((r) => setTimeout(r, 30));
    assert.match(
      popupDom.window.document.getElementById("origin-status-hint")!.textContent ?? "",
      /模拟脚本注册失败/,
    );
    assert.equal(failAuthBtn.disabled, false);

    // 3. 恢复正常注册，点击授权按钮，验证精确含端口存储到 authorizedOrigins 且绝不注册 hostOnly
    harness.setRegisterScriptError(null);
    failAuthBtn.click();
    await new Promise((r) => setTimeout(r, 30));

    assert.deepEqual(harness.localStore.get(backgroundModule.AUTHORIZED_ORIGINS_STORAGE_KEY), [altPortOrigin]);
    const expectedScriptId = backgroundModule.scriptIdForOrigin(altPortOrigin);
    const regScript = harness.registeredScripts.get(expectedScriptId);
    assert.ok(regScript);
    assert.deepEqual(regScript.matches, [`${altPortOrigin}/*`]);
    assert.equal(regScript.matches.includes("http://127.0.0.1/*"), false, "严禁降级注册通配端口匹配模式");

    // 4. 授权 4318 后，同机 3000 端口依然必须被严格拒绝！
    const otherPortChrome = harness.createTabChrome({ id: 99, url: `${otherPortOrigin}/` });
    let otherPortRes: { ok?: boolean } | null = null;
    otherPortChrome.runtime.sendMessage(
      { channel: FRAME_CN_PUBLISHER_CHANNEL, type: "FRAME_BRIDGE_PING", requestId: "p-3000" },
      (res) => { otherPortRes = res as { ok?: boolean }; },
    );
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(otherPortRes?.ok, false, "授权 127.0.0.1:4318 绝不能连带放开 127.0.0.1:3000");

    // 5. 在已授权的 4318 端口跑通分发与撤销授权
    const altMessages: Array<Record<string, unknown>> = [];
    altDom.window.addEventListener("message", (evt) => {
      const data = evt.data as Record<string, unknown>;
      if (data && data.channel === FRAME_CN_PUBLISHER_CHANNEL && data.direction === "from-extension") {
        altMessages.push(data);
      }
    });
    altDom.window.dispatchEvent(
      new altDom.window.MessageEvent("message", {
        data: {
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          direction: "to-extension",
          type: "DISPATCH",
          requestId: "alt-req",
          bridgeToken: VALID_BRIDGE_TOKEN,
          payload: altPayload,
        },
        origin: altPortOrigin,
        source: altDom.window as unknown as MessageEventSource,
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(harness.createdTabs.length, 1);

    const revokeBtn = popupDom.window.document.getElementById("revoke-origin-btn") as HTMLButtonElement | null;
    assert.ok(revokeBtn);
    revokeBtn.click();
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(harness.localStore.get(backgroundModule.AUTHORIZED_ORIGINS_STORAGE_KEY), []);
    assert.equal(harness.registeredScripts.has(expectedScriptId), false);
  });

  it("[P0-2] 定时发布 Fail-Closed（开关缺失/输入框缺失/回读不匹配一律降级预填不点击发布；B站定时绝不点击立即投稿）", async () => {
    const scheduledIso = "2026-12-28T12:00:00.000Z";

    // 1. 仅有定时开关、缺少时间输入框 -> verified=false
    {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <label><input id="sched-radio" type="radio" name="pub" value="schedule" />定时发布</label>
        </body></html>`,
      );
      const res = await adapters.applyScheduleIfNeeded(
        dom.window.document,
        dom.window as unknown as Window & typeof globalThis,
        scheduledIso,
        { fieldTimeoutMs: 30, pollIntervalMs: 10 },
      );
      assert.equal(res.applied, false);
      assert.equal(res.verified, false);
    }

    // 2. 受控日期组件拒收原生赋值（在 input 事件后把值清空或改回旧值）-> 回读核验失败 -> auto_submit 绝不点击发布（覆盖全部 12 平台）
    const titleTestIdByPlatform: Record<DomesticVideoPlatform, string> = {
      douyin: "douyin-title-input",
      weixin_channels: "weixin-short-title",
      xiaohongshu: "xhs-title-input",
      bilibili: "bili-title-input",
      kuaishou: "kuaishou-title-input",
      toutiao: "toutiao-title-input",
      ixigua: "ixigua-title-input",
      baijiahao: "baijiahao-title-input",
      penguin: "penguin-title-input",
      dayu: "dayu-title-input",
      taobao_guanghe: "guanghe-title-input",
      alipay_life: "alipay-title-input",
      weibo: "weibo-title-input",
      wechat_mp: "wechat-mp-title-input",
      zhihu: "zhihu-title-input",
      baidu_wenku: "wenku-title-input",
      xiaoyuzhou: "xiaoyuzhou-title-input",
      ximalaya: "ximalaya-title-input",
      tme_podcast: "tme-podcast-title-input",
      tomato_audio: "tomato-audio-title-input",
      tencent_musician: "tencent-musician-title-input",
      netease_creator: "netease-music-title-input",
      douyin_musician: "douyin-musician-title-input",
    };
    const descTestIdByPlatform: Record<DomesticVideoPlatform, string> = {
      douyin: "douyin-desc-editor",
      weixin_channels: "weixin-desc-editor",
      xiaohongshu: "xhs-desc-editor",
      bilibili: "bili-desc-input",
      kuaishou: "kuaishou-desc-editor",
      toutiao: "toutiao-desc-editor",
      ixigua: "ixigua-desc-editor",
      baijiahao: "baijiahao-desc-editor",
      penguin: "penguin-desc-editor",
      dayu: "dayu-desc-editor",
      taobao_guanghe: "guanghe-desc-editor",
      alipay_life: "alipay-desc-editor",
      weibo: "weibo-desc-editor",
      wechat_mp: "wechat-mp-desc-editor",
      zhihu: "zhihu-desc-editor",
      baidu_wenku: "wenku-desc-editor",
      xiaoyuzhou: "xiaoyuzhou-desc-editor",
      ximalaya: "ximalaya-desc-editor",
      tme_podcast: "tme-podcast-desc-editor",
      tomato_audio: "tomato-audio-desc-editor",
      tencent_musician: "tencent-musician-desc-editor",
      netease_creator: "netease-music-desc-editor",
      douyin_musician: "douyin-musician-desc-editor",
    };
    for (const platform of DOMESTIC_PLATFORM_ORDER) {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <input type="file" accept="video/mp4" />
          <input data-testid="${titleTestIdByPlatform[platform]}" type="text" />
          ${platform === "bilibili" ? '<label><input type="radio" name="copyright" value="2" />转载</label>' : ""}
          <div data-testid="${descTestIdByPlatform[platform]}" contenteditable="true"></div>
          <label><input id="sched-toggle" type="radio" value="schedule" />定时发布</label>
          <input id="sched-input" data-testid="schedule-input" type="text" />
          <button id="pub-btn" type="button">${platform === "weixin_channels" ? "发表" : platform === "bilibili" ? "定时投稿" : "发布"}</button>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS[platform].creatorUploadUrl },
      );
      const schedInput = dom.window.document.getElementById("sched-input") as HTMLInputElement;
      schedInput.addEventListener("blur", () => {
        // 模拟 Semi / Antd 日期选择器忽略直接写值并重置为原值
        schedInput.value = "2026-01-01 00:00";
      });
      let submitClicks = 0;
      dom.window.document.getElementById("pub-btn")!.addEventListener("click", () => { submitClicks += 1; });

      const videoFile = new dom.window.File([new Uint8Array([1, 2, 3])], "test.mp4", { type: "video/mp4" });
      const res = await adapters.runPlatformAdapter({
        doc: dom.window.document,
        win: dom.window as unknown as Window & typeof globalThis,
        videoFile,
        target: makeTarget(platform, { declareOriginal: false, bilibiliTid: null, posterUrl: "" }),
        mode: "auto_submit",
        scheduledPublishAt: scheduledIso,
        options: FAST_ADAPTER_OPTS,
      });

      assert.equal(submitClicks, 0, `${platform} 定时核验失败时绝不能点击发布按钮`);
      assert.equal(res.status, "prefilled");
      assert.equal(res.note, adapters.SCHEDULE_VERIFY_FAILED_NOTE);
    }

    // 3. B站设了定时发布且页面只有「立即投稿」按钮（无「定时投稿」）-> 绝不点击「立即投稿」！
    {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <input type="file" accept="video/mp4" />
          <input data-testid="bili-title-input" type="text" maxlength="80" />
          <textarea data-testid="bili-desc-input"></textarea>
          <button type="button" role="switch" aria-label="定时发布" aria-checked="false" id="bili-sw"></button>
          <input data-testid="schedule-input" type="text" />
          <button id="bili-now" type="button">立即投稿</button>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.bilibili.creatorUploadUrl },
      );
      const sw = dom.window.document.getElementById("bili-sw")!;
      sw.addEventListener("click", () => sw.setAttribute("aria-checked", "true"));
      let immediateClicks = 0;
      dom.window.document.getElementById("bili-now")!.addEventListener("click", () => { immediateClicks += 1; });

      const videoFile = new dom.window.File([new Uint8Array([1, 2])], "b.mp4", { type: "video/mp4" });
      const res = await adapters.runPlatformAdapter({
        doc: dom.window.document,
        win: dom.window as unknown as Window & typeof globalThis,
        videoFile,
        target: makeTarget("bilibili", { declareOriginal: false, bilibiliTid: null, posterUrl: "" }),
        mode: "auto_submit",
        scheduledPublishAt: scheduledIso,
        options: { ...FAST_ADAPTER_OPTS, submitReadyTimeoutMs: 40 },
      });
      assert.equal(immediateClicks, 0, "B站定时发布场景严禁误点「立即投稿」");
      assert.equal(res.status, "prefilled");
    }
  });

  it("[P1-1 & P1-2] 投递单幂等防重放、MV3 重启 TTL 过期淘汰与 submitAttemptedAt 防重复发布锁", async () => {
    const frameOrigin = "http://127.0.0.1:4317";
    const videoBytes = makeDeterministicBytes(16 * 1024);
    const ticket1 = makeTicket("idem_and_lock_1");
    let fakeNow = Date.now();

    const harness = createMockChromeHarness();
    const payload: FramePublisherBridgeDispatchPayload = {
      dispatchId: "disp-idem-1",
      mode: "auto_submit",
      scheduledPublishAt: null,
      videoUrl: makeVideoTicketUrl(frameOrigin, ticket1),
      videoFileName: "idem.mp4",
      mimeType: "video/mp4",
      sizeBytes: videoBytes.byteLength,
      targets: [makeTarget("douyin", { posterUrl: "" })],
    };

    const makeFetch = () => async (url: string) => {
      if (url === makeDispatchTicketUrl(frameOrigin, ticket1)) {
        return new Response(
          JSON.stringify(makeServerDispatchResponse(payload, {
            // 服务端给 2 小时，验证扩展侧强制上限为 createdAt + 20min
            ticketExpiresAt: new Date(fakeNow + 2 * 60 * 60 * 1000).toISOString(),
          })),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === makeVideoTicketUrl(frameOrigin, ticket1)) {
        return new Response(videoBytes, { status: 200, headers: { "content-type": "video/mp4" } });
      }
      return new Response("not found", { status: 404 });
    };

    const bg1 = backgroundModule.createBackgroundController({
      chromeApi: harness.backgroundChrome,
      fetchImpl: makeFetch(),
      now: () => fakeNow,
    });
    bg1.attach();

    const frameChrome = harness.createTabChrome({ id: 1, url: `${frameOrigin}/` });
    const replayedProgress: Array<Record<string, unknown>> = [];
    frameChrome.runtime.onMessage.addListener((msg) => {
      replayedProgress.push(msg as Record<string, unknown>);
    });

    // 1. 首次投递并经扩展确认放行
    let ack1: Record<string, unknown> | null = null;
    frameChrome.runtime.sendMessage(
      {
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        type: "FRAME_BRIDGE_DISPATCH",
        requestId: "r1",
        bridgeToken: VALID_BRIDGE_TOKEN,
        payload,
      },
      (res) => { ack1 = res as Record<string, unknown>; },
    );
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(ack1?.ok, true);
    assert.equal(ack1?.awaitingConfirmation, true);

    bg1.resolveAutoSubmitConfirmation("disp-idem-1", "approve_auto_submit");
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(harness.createdTabs.length, 1);

    // 验证 TTL 上限被钳制在 <= createdAt + 20min
    const state1 = await bg1.getPopupState();
    const expMs = Date.parse(state1.dispatches[0]!.expiresAt!);
    assert.ok(expMs <= fakeNow + 20 * 60 * 1000 + 1000);

    // 2. P1-1 同一 dispatchId 重复投递 -> 不重开标签页、不覆盖记录、返回 alreadyRegistered: true 并回放状态
    let ack2: Record<string, unknown> | null = null;
    frameChrome.runtime.sendMessage(
      {
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        type: "FRAME_BRIDGE_DISPATCH",
        requestId: "r2",
        bridgeToken: VALID_BRIDGE_TOKEN,
        payload,
      },
      (res) => { ack2 = res as Record<string, unknown>; },
    );
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(ack2?.ok, true);
    assert.equal(ack2?.alreadyRegistered, true);
    assert.equal(harness.createdTabs.length, 1, "同一 dispatchId 重放绝不能重复打开标签页");
    assert.ok(replayedProgress.some((m) => m.type === "TARGET_PROGRESS" && m.status === "opened"));

    // 3. P1-2：模拟创作者页发送 SUBMIT_ATTEMPTING 后尚未回传 ADAPTER_RESULT 即发生页面刷新与 Service Worker 重启
    const creatorTab = harness.createdTabs[0]!;
    const port1 = harness
      .createTabChrome({ id: creatorTab.id, url: creatorTab.url })
      .runtime.connect({ name: adapters.MEDIA_STREAM_PORT_NAME });
    let submitAllowed = false;
    port1.onMessage.addListener((raw) => {
      const m = raw as { type?: string; allowed?: boolean };
      if (m.type === "SUBMIT_ATTEMPT_ACK") submitAllowed = Boolean(m.allowed);
    });
    port1.postMessage({ type: "SUBMIT_ATTEMPTING", ts: fakeNow });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(submitAllowed, true);

    // 模拟 Service Worker 崩溃重启并重建控制器 bg2
    harness.clearBackgroundListeners();
    const bg2 = backgroundModule.createBackgroundController({
      chromeApi: harness.backgroundChrome,
      fetchImpl: makeFetch(),
      now: () => fakeNow,
    });
    bg2.attach();

    // 刷新后的新页面连接 CREATOR_TAB_READY：必须立即拦截并上报防重复发布告警，绝不再执行适配器或点击发布！
    const refreshedDom = new JSDOM(
      `<!doctype html><html><body>
        <input type="file" accept="video/mp4" />
        <input data-testid="douyin-title-input" type="text" />
        <div data-testid="douyin-desc-editor" contenteditable="true"></div>
        <button id="pub2" type="button">发布</button>
      </body></html>`,
      { url: creatorTab.url },
    );
    let secondSubmitClicks = 0;
    refreshedDom.window.document.getElementById("pub2")!.addEventListener("click", () => { secondSubmitClicks += 1; });
    contentCreatorsModule.startCreatorContentClient({
      win: refreshedDom.window as unknown as Window,
      doc: refreshedDom.window.document,
      chromeApi: harness.createTabChrome({ id: creatorTab.id, url: creatorTab.url }),
      adapters,
      adapterOptions: FAST_ADAPTER_OPTS,
    });

    await new Promise((r) => setTimeout(r, 50));
    assert.equal(secondSubmitClicks, 0, "已触发过提交的目标在刷新/SW 重启后绝不能再次点击发布");
    const afterRestart = await bg2.getPopupState();
    assert.match(
      afterRestart.dispatches[0]?.targets[0]?.note ?? "",
      /已触发过提交但页面刷新\/后台重启，请在该平台作品管理页核实，避免重复发布/,
    );

    // 4. P1-2 TTL 过期：创建新任务后推进时钟超过 20 分钟并模拟 SW 重启 -> 过期任务自动失效不再投递
    const ticket2 = makeTicket("ttl_expire_2");
    const payload2: FramePublisherBridgeDispatchPayload = {
      dispatchId: "disp-ttl-2",
      mode: "prefill_review",
      scheduledPublishAt: null,
      videoUrl: makeVideoTicketUrl(frameOrigin, ticket2),
      videoFileName: "ttl.mp4",
      mimeType: "video/mp4",
      sizeBytes: videoBytes.byteLength,
      targets: [makeTarget("kuaishou", { posterUrl: "" })],
    };
    const harnessTtl = createMockChromeHarness();
    const bgTtl1 = backgroundModule.createBackgroundController({
      chromeApi: harnessTtl.backgroundChrome,
      now: () => fakeNow,
      fetchImpl: async (url) => {
        if (url === makeDispatchTicketUrl(frameOrigin, ticket2)) {
          return new Response(JSON.stringify(makeServerDispatchResponse(payload2)), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(videoBytes, { status: 200, headers: { "content-type": "video/mp4" } });
      },
    });
    bgTtl1.attach();
    harnessTtl.createTabChrome({ id: 1, url: `${frameOrigin}/` }).runtime.sendMessage({
      channel: FRAME_CN_PUBLISHER_CHANNEL,
      type: "FRAME_BRIDGE_DISPATCH",
      requestId: "r-ttl",
      bridgeToken: VALID_BRIDGE_TOKEN,
      payload: payload2,
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(harnessTtl.createdTabs.length, 1);

    // 快进 21 分钟并重启 SW
    fakeNow += 21 * 60 * 1000;
    harnessTtl.clearBackgroundListeners();
    const bgTtl2 = backgroundModule.createBackgroundController({
      chromeApi: harnessTtl.backgroundChrome,
      now: () => fakeNow,
      fetchImpl: async () => {
        throw new Error("过期任务绝不能再拉取媒体");
      },
    });
    bgTtl2.attach();
    const ttlState = await bgTtl2.getPopupState();
    assert.equal(ttlState.dispatches[0]?.targets[0]?.status, "failed");
    assert.match(ttlState.dispatches[0]?.targets[0]?.note ?? "", /超过有效期/);
  });

  it("[P1-3, P1-4, P1-5] 视频号原创声明安全隔离、真实上传态阻塞检测与 auto_submit 高置信度选择器降级", async () => {
    // 1. P1-3：微信视频号 prefill_review 绝不代勾原创法律协议；且任何模式下绝不点击无关弹窗里的「确定」
    {
      const dom = new JSDOM(`<!doctype html><html><body><wujie-app id="w"></wujie-app></body></html>`, {
        url: DOMESTIC_PLATFORM_SPECS.weixin_channels.creatorUploadUrl,
      });
      const shadow = dom.window.document.getElementById("w")!.attachShadow({ mode: "open" });
      shadow.innerHTML = `
        <input type="file" accept="video/mp4" />
        <div class="input-editor" contenteditable="true" data-placeholder="添加描述"></div>
        <div class="post-short-title-wrap"><input type="text" placeholder="短标题" /></div>
        <label class="declare-original-checkbox"><input id="wx-orig" type="checkbox" /><span>声明原创</span></label>
        <div id="unrelated-dialog" role="dialog">
          <p>确认离开当前草稿？</p>
          <button id="unrelated-ok" type="button">确定</button>
        </div>
        <button id="wx-pub" type="button">发表</button>
      `;
      let unrelatedClicked = 0;
      shadow.getElementById("unrelated-ok")!.addEventListener("click", () => { unrelatedClicked += 1; });

      const videoFile = new dom.window.File([new Uint8Array([1, 2])], "wx.mp4", { type: "video/mp4" });
      const prefillRes = await adapters.runPlatformAdapter({
        doc: dom.window.document,
        win: dom.window as unknown as Window & typeof globalThis,
        videoFile,
        target: makeTarget("weixin_channels", { declareOriginal: true, posterUrl: "" }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(prefillRes.status, "prefilled");
      assert.equal((shadow.getElementById("wx-orig") as HTMLInputElement).checked, false, "prefill_review 严禁替用户勾选原创声明");
      assert.equal(unrelatedClicked, 0, "严禁误点无关弹窗的「确定」按钮");

      // 在 auto_submit 下页面存在无关活动弹窗遮挡时，必须安全降级 prefilled 且绝不点无关弹窗的「确定」
      const autoRes = await adapters.runPlatformAdapter({
        doc: dom.window.document,
        win: dom.window as unknown as Window & typeof globalThis,
        videoFile,
        target: makeTarget("weixin_channels", { declareOriginal: true, posterUrl: "" }),
        mode: "auto_submit",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(autoRes.status, "prefilled");
      assert.equal(unrelatedClicked, 0, "auto_submit 也绝不能点击不含「原创」字样的无关弹窗确认按钮");
    }

    // 2. P1-4：真实创作者页上传进度条（无测试专用 data-upload-state 属性）也必须阻止 auto_submit 提前点发布
    {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <input type="file" accept="video/mp4" />
          <input type="text" placeholder="填写作品标题" />
          <div class="zone-container" contenteditable="true"></div>
          <div class="upload-progress">正在上传 62%</div>
          <button id="dy-pub" type="button">发布</button>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.douyin.creatorUploadUrl },
      );
      let clicks = 0;
      dom.window.document.getElementById("dy-pub")!.addEventListener("click", () => { clicks += 1; });
      const videoFile = new dom.window.File([new Uint8Array([1])], "u.mp4", { type: "video/mp4" });
      const res = await adapters.runPlatformAdapter({
        doc: dom.window.document,
        win: dom.window as unknown as Window & typeof globalThis,
        videoFile,
        target: makeTarget("douyin", { posterUrl: "" }),
        mode: "auto_submit",
        scheduledPublishAt: null,
        options: { ...FAST_ADAPTER_OPTS, submitReadyTimeoutMs: 45 },
      });
      assert.equal(clicks, 0);
      assert.equal(res.status, "prefilled");
    }

    // 3. P1-5：auto_submit 下页面只有裸 <div contenteditable="true"> 而无平台高置信度选择器 -> 绝不写入、绝不点击发布，安全降级 prefilled
    {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <input type="file" accept="video/mp4" />
          <div id="arbitrary-editable" contenteditable="true">原有无关内容</div>
          <button id="ks-pub" type="button">发布</button>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.kuaishou.creatorUploadUrl },
      );
      let clicks = 0;
      dom.window.document.getElementById("ks-pub")!.addEventListener("click", () => { clicks += 1; });
      const videoFile = new dom.window.File([new Uint8Array([1])], "k.mp4", { type: "video/mp4" });
      const res = await adapters.runPlatformAdapter({
        doc: dom.window.document,
        win: dom.window as unknown as Window & typeof globalThis,
        videoFile,
        target: makeTarget("kuaishou", { posterUrl: "" }),
        mode: "auto_submit",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(clicks, 0);
      assert.equal(res.status, "prefilled");
      assert.equal(res.note, adapters.STRICT_SELECTOR_DOWNGRADE_NOTE);
      assert.equal(dom.window.document.getElementById("arbitrary-editable")!.textContent, "原有无关内容");
    }
  });

  it("[P2] 媒体拉流 Content-Type 严格校验与字节上限（Content-Length 与累计分块）防 OOM", async () => {
    const frameOrigin = "http://127.0.0.1:4317";

    // 1. 拒绝非 video/* Content-Type
    {
      const harness = createMockChromeHarness();
      const ticket = makeTicket("bad_mime_1");
      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-bad-mime",
        mode: "prefill_review",
        scheduledPublishAt: null,
        videoUrl: makeVideoTicketUrl(frameOrigin, ticket),
        videoFileName: "bad.mp4",
        mimeType: "video/mp4",
        sizeBytes: 128,
        targets: [makeTarget("douyin", { posterUrl: "" })],
      };
      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        fetchImpl: async (url) => {
          if (url === makeDispatchTicketUrl(frameOrigin, ticket)) {
            return new Response(JSON.stringify(makeServerDispatchResponse(payload)), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response("<html>not a video</html>", {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        },
      });
      bg.attach();

      harness.createTabChrome({ id: 1, url: `${frameOrigin}/` }).runtime.sendMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        type: "FRAME_BRIDGE_DISPATCH",
        requestId: "r-mime",
        bridgeToken: VALID_BRIDGE_TOKEN,
        payload,
      });
      await new Promise((r) => setTimeout(r, 25));
      const tab = harness.createdTabs[0]!;
      const dom = new JSDOM(`<!doctype html><html><body><input type="file" accept="video/mp4" /></body></html>`, {
        url: tab.url,
      });
      contentCreatorsModule.startCreatorContentClient({
        win: dom.window as unknown as Window,
        doc: dom.window.document,
        chromeApi: harness.createTabChrome({ id: tab.id, url: tab.url }),
        adapters,
        adapterOptions: FAST_ADAPTER_OPTS,
      });

      const deadline = Date.now() + 1500;
      while (Date.now() < deadline) {
        const s = await bg.getPopupState();
        if (s.dispatches[0]?.targets[0]?.status === "failed") break;
        await new Promise((r) => setTimeout(r, 15));
      }
      const state = await bg.getPopupState();
      assert.equal(state.dispatches[0]?.targets[0]?.status, "failed");
      assert.match(state.dispatches[0]?.targets[0]?.note ?? "", /拒绝非视频响应 Content-Type/);
    }

    // 2. 流式累计字节超出 maxVideoBytes 上限（无 Content-Length 头）时安全中止
    {
      const harness = createMockChromeHarness();
      const ticket = makeTicket("oversize_stream_1");
      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-oversize",
        mode: "prefill_review",
        scheduledPublishAt: null,
        videoUrl: makeVideoTicketUrl(frameOrigin, ticket),
        videoFileName: "huge.mp4",
        mimeType: "video/mp4",
        sizeBytes: 1024,
        targets: [makeTarget("douyin", { posterUrl: "" })],
      };
      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        maxVideoBytes: 10 * 1024,
        maxRawChunkBytes: 4 * 1024,
        fetchImpl: async (url) => {
          if (url === makeDispatchTicketUrl(frameOrigin, ticket)) {
            return new Response(JSON.stringify(makeServerDispatchResponse(payload)), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          const hugeStream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(6 * 1024));
              controller.enqueue(new Uint8Array(6 * 1024)); // 总计 12 KiB > 10 KiB 上限
              controller.close();
            },
          });
          return new Response(hugeStream, { status: 200, headers: { "content-type": "video/mp4" } });
        },
      });
      bg.attach();

      harness.createTabChrome({ id: 1, url: `${frameOrigin}/` }).runtime.sendMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        type: "FRAME_BRIDGE_DISPATCH",
        requestId: "r-huge",
        bridgeToken: VALID_BRIDGE_TOKEN,
        payload,
      });
      await new Promise((r) => setTimeout(r, 25));
      const tab = harness.createdTabs[0]!;
      const dom = new JSDOM(`<!doctype html><html><body><input type="file" accept="video/mp4" /></body></html>`, {
        url: tab.url,
      });
      contentCreatorsModule.startCreatorContentClient({
        win: dom.window as unknown as Window,
        doc: dom.window.document,
        chromeApi: harness.createTabChrome({ id: tab.id, url: tab.url }),
        adapters,
        adapterOptions: FAST_ADAPTER_OPTS,
      });

      const deadline = Date.now() + 1500;
      while (Date.now() < deadline) {
        const s = await bg.getPopupState();
        if (s.dispatches[0]?.targets[0]?.status === "failed") break;
        await new Promise((r) => setTimeout(r, 15));
      }
      const state = await bg.getPopupState();
      assert.equal(state.dispatches[0]?.targets[0]?.status, "failed");
      assert.match(state.dispatches[0]?.targets[0]?.note ?? "", /超出安全上限/);
    }
  });

  it("大体积 7 MiB 多块媒体流经 <= 4 MiB JSON IPC 序列化桥接后 SHA-256 逐字节 100% 一致，并回显 bridgeToken", async () => {
    const totalVideoSize = 7 * 1024 * 1024 + 109_321;
    const originalVideoBytes = makeDeterministicBytes(totalVideoSize);
    const expectedVideoSha256 = sha256Hex(originalVideoBytes);

    const originalPosterBytes = makeDeterministicBytes(65_539);
    const expectedPosterSha256 = sha256Hex(originalPosterBytes);

    const frameOrigin = "http://127.0.0.1:4317";
    const videoTicket = makeTicket("stream_7mb_video");
    const posterTicket = makeTicket("stream_7mb_poster");

    const dispatchPayload: FramePublisherBridgeDispatchPayload = {
      dispatchId: "disp-stream-7mb",
      mode: "prefill_review",
      scheduledPublishAt: null,
      videoUrl: makeVideoTicketUrl(frameOrigin, videoTicket),
      videoFileName: "mountain-master.mp4",
      mimeType: "video/mp4",
      sizeBytes: totalVideoSize,
      targets: [
        makeTarget("douyin", {
          posterUrl: makePosterTicketUrl(frameOrigin, posterTicket),
        }),
      ],
    };

    const harness = createMockChromeHarness();
    const bg = backgroundModule.createBackgroundController({
      chromeApi: harness.backgroundChrome,
      fetchImpl: async (url: string) => {
        if (url === makeDispatchTicketUrl(frameOrigin, videoTicket)) {
          return new Response(JSON.stringify(makeServerDispatchResponse(dispatchPayload)), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url === makeVideoTicketUrl(frameOrigin, videoTicket)) {
          const s1 = originalVideoBytes.subarray(0, 19 * 1024);
          const s2 = originalVideoBytes.subarray(19 * 1024, 19 * 1024 + 4_800_000);
          const s3 = originalVideoBytes.subarray(19 * 1024 + 4_800_000);
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(s1);
              controller.enqueue(s2);
              controller.enqueue(s3);
              controller.close();
            },
          });
          return new Response(stream, { status: 200, headers: { "content-type": "video/mp4" } });
        }
        if (url === makePosterTicketUrl(frameOrigin, posterTicket)) {
          return new Response(originalPosterBytes, { status: 200, headers: { "content-type": "image/png" } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    bg.attach();

    const frameDom = new JSDOM("<!doctype html><html><body></body></html>", { url: `${frameOrigin}/` });
    const frameTabChrome = harness.createTabChrome({ id: 1, url: `${frameOrigin}/` });
    contentFrameModule.attachFrameBridge({
      win: frameDom.window as unknown as Window,
      chromeApi: frameTabChrome,
    });

    const messagesToFrame: Array<FramePublisherExtensionToPageMessage & { bridgeToken?: string }> = [];
    frameDom.window.addEventListener("message", (evt) => {
      const data = evt.data as FramePublisherExtensionToPageMessage & { bridgeToken?: string };
      if (data && data.channel === FRAME_CN_PUBLISHER_CHANNEL && data.direction === "from-extension") {
        messagesToFrame.push(data);
      }
    });

    frameDom.window.dispatchEvent(
      new frameDom.window.MessageEvent("message", {
        data: {
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          direction: "to-extension",
          type: "DISPATCH",
          requestId: "req-stream-7mb",
          bridgeToken: VALID_BRIDGE_TOKEN,
          payload: dispatchPayload,
        },
        origin: frameOrigin,
        source: frameDom.window as unknown as MessageEventSource,
      }),
    );

    await new Promise((r) => setTimeout(r, 25));
    assert.equal(harness.createdTabs.length, 1);
    const creatorTab = harness.createdTabs[0]!;

    const douyinDom = new JSDOM(
      `<!doctype html><html><body>
        <input id="video-file" type="file" accept="video/mp4,video/quicktime" />
        <input id="poster-file" type="file" accept="image/png,image/jpeg" />
        <input id="title-input" type="text" placeholder="填写作品标题，为作品获得更多流量" />
        <div id="desc-editor" class="zone-container" contenteditable="true"></div>
        <button id="publish-btn" type="button">发布</button>
      </body></html>`,
      { url: creatorTab.url },
    );
    let publishClicked = 0;
    douyinDom.window.document.getElementById("publish-btn")!.addEventListener("click", () => { publishClicked += 1; });

    contentCreatorsModule.startCreatorContentClient({
      win: douyinDom.window as unknown as Window,
      doc: douyinDom.window.document,
      chromeApi: harness.createTabChrome({ id: creatorTab.id, url: creatorTab.url }),
      adapters,
      adapterOptions: FAST_ADAPTER_OPTS,
    });

    const deadline = Date.now() + 3000;
    while (
      Date.now() < deadline
      && !messagesToFrame.some((m) => m.type === "TARGET_PROGRESS" && m.status === "prefilled")
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }

    const ack = messagesToFrame.find((m) => m.type === "DISPATCH_ACK");
    assert.ok(ack && ack.type === "DISPATCH_ACK" && ack.ok);
    assert.equal(ack.bridgeToken, VALID_BRIDGE_TOKEN);

    const progressMsgs = messagesToFrame.filter(
      (m): m is Extract<FramePublisherExtensionToPageMessage, { type: "TARGET_PROGRESS" }> & { bridgeToken?: string } =>
        m.type === "TARGET_PROGRESS",
    );
    assert.deepEqual(progressMsgs.map((m) => m.status), ["opened", "uploading", "prefilled"]);
    for (const pm of progressMsgs) {
      assert.equal(pm.bridgeToken, VALID_BRIDGE_TOKEN);
    }
    assert.equal(publishClicked, 0);

    assert.ok(harness.wireChunkByteLengths.length >= 6);
    for (const byteLen of harness.wireChunkByteLengths) {
      assert.ok(byteLen <= 4 * 1024 * 1024);
    }

    const videoInput = douyinDom.window.document.getElementById("video-file") as HTMLInputElement;
    const injectedVideo = videoInput.files![0]!;
    assert.equal(injectedVideo.name, "mountain-master.mp4");
    assert.equal(injectedVideo.size, totalVideoSize);
    assert.equal(sha256Hex(new Uint8Array(await injectedVideo.arrayBuffer())), expectedVideoSha256);

    const posterInput = douyinDom.window.document.getElementById("poster-file") as HTMLInputElement;
    assert.equal(sha256Hex(new Uint8Array(await posterInput.files![0]!.arrayBuffer())), expectedPosterSha256);
  });

  it("滑动窗口背压（在途未确认 MEDIA_CHUNK <= 2）、中途断联立即触发 AbortSignal 以及全局并发流上限（<= 2）", async () => {
    const chunkLimit = 64 * 1024;
    const videoData = makeDeterministicBytes(chunkLimit * 5);
    const frameOrigin = "http://127.0.0.1:4317";
    const ticketBp = makeTicket("bp_stream_1");
    const ticketSem = makeTicket("sem_stream_3");

    const bpPayload: FramePublisherBridgeDispatchPayload = {
      dispatchId: "disp-bp-1",
      mode: "prefill_review",
      scheduledPublishAt: null,
      videoUrl: makeVideoTicketUrl(frameOrigin, ticketBp),
      videoFileName: "bp.mp4",
      mimeType: "video/mp4",
      sizeBytes: videoData.byteLength,
      targets: [makeTarget("douyin", { posterUrl: "" })],
    };
    const semPayload: FramePublisherBridgeDispatchPayload = {
      dispatchId: "disp-sem-3",
      mode: "prefill_review",
      scheduledPublishAt: null,
      videoUrl: makeVideoTicketUrl(frameOrigin, ticketSem),
      videoFileName: "multi.mp4",
      mimeType: "video/mp4",
      sizeBytes: videoData.byteLength,
      targets: [
        makeTarget("douyin", { posterUrl: "" }),
        makeTarget("xiaohongshu", { posterUrl: "" }),
        makeTarget("kuaishou", { posterUrl: "" }),
      ],
    };

    const harness = createMockChromeHarness();
    let capturedFetchSignal: AbortSignal | undefined;
    let activeFetches = 0;
    let peakConcurrentFetches = 0;

    const bg = backgroundModule.createBackgroundController({
      chromeApi: harness.backgroundChrome,
      maxRawChunkBytes: chunkLimit,
      maxInFlightChunks: 2,
      maxConcurrentStreams: 2,
      reconnectGraceMs: 200,
      fetchImpl: async (url, init) => {
        if (url === makeDispatchTicketUrl(frameOrigin, ticketBp)) {
          return new Response(JSON.stringify(makeServerDispatchResponse(bpPayload)), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url === makeDispatchTicketUrl(frameOrigin, ticketSem)) {
          return new Response(JSON.stringify(makeServerDispatchResponse(semPayload)), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        capturedFetchSignal = init?.signal ?? undefined;
        activeFetches += 1;
        peakConcurrentFetches = Math.max(peakConcurrentFetches, activeFetches);
        let offset = 0;
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            await new Promise((r) => setTimeout(r, 8));
            if (offset >= videoData.byteLength) {
              activeFetches = Math.max(0, activeFetches - 1);
              controller.close();
              return;
            }
            const next = videoData.subarray(offset, Math.min(offset + chunkLimit, videoData.byteLength));
            offset += next.byteLength;
            controller.enqueue(next);
          },
          cancel() {
            activeFetches = Math.max(0, activeFetches - 1);
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "video/mp4" } });
      },
    });
    bg.attach();

    const frameTabChrome = harness.createTabChrome({ id: 1, url: `${frameOrigin}/` });
    frameTabChrome.runtime.sendMessage({
      channel: FRAME_CN_PUBLISHER_CHANNEL,
      type: "FRAME_BRIDGE_DISPATCH",
      requestId: "bp-1",
      bridgeToken: VALID_BRIDGE_TOKEN,
      payload: bpPayload,
    });
    await new Promise((r) => setTimeout(r, 25));
    const slowTab = harness.createdTabs[0]!;
    const slowPort = harness
      .createTabChrome({ id: slowTab.id, url: slowTab.url })
      .runtime.connect({ name: adapters.MEDIA_STREAM_PORT_NAME });

    const receivedSeqs: number[] = [];
    let ackedCount = 0;
    let peakUnackedObserved = 0;
    slowPort.onMessage.addListener((raw) => {
      const msg = raw as { type?: string; kind?: string; seq?: number };
      if (msg.type === "MEDIA_CHUNK" && msg.kind === "video" && typeof msg.seq === "number") {
        receivedSeqs.push(msg.seq);
        peakUnackedObserved = Math.max(peakUnackedObserved, receivedSeqs.length - ackedCount);
      }
    });

    slowPort.postMessage({ type: "CREATOR_TAB_READY", url: slowTab.url, isLoginRedirect: false });
    await new Promise((r) => setTimeout(r, 80));

    assert.deepEqual(receivedSeqs, [0, 1]);
    assert.ok(peakUnackedObserved <= 2);

    ackedCount += 1;
    slowPort.postMessage({ type: "MEDIA_CHUNK_ACK", kind: "video", seq: 0 });
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(receivedSeqs, [0, 1, 2]);
    assert.ok(peakUnackedObserved <= 2);

    assert.equal(capturedFetchSignal?.aborted, false);
    slowPort.disconnect();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(capturedFetchSignal?.aborted, true);
    harness.triggerTabRemoved(slowTab.id);

    frameTabChrome.runtime.sendMessage({
      channel: FRAME_CN_PUBLISHER_CHANNEL,
      type: "FRAME_BRIDGE_DISPATCH",
      requestId: "sem-3",
      bridgeToken: VALID_BRIDGE_TOKEN,
      payload: semPayload,
    });
    await new Promise((r) => setTimeout(r, 25));
    const batchTabs = harness.createdTabs.slice(1);
    assert.equal(batchTabs.length, 3);

    for (const tab of batchTabs) {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <input type="file" accept="video/mp4" />
          <input type="text" placeholder="填写标题" />
          <div id="work-description-edit" contenteditable="true"></div>
          <button type="button">发布</button>
        </body></html>`,
        { url: tab.url },
      );
      contentCreatorsModule.startCreatorContentClient({
        win: dom.window as unknown as Window,
        doc: dom.window.document,
        chromeApi: harness.createTabChrome({ id: tab.id, url: tab.url }),
        adapters,
        adapterOptions: FAST_ADAPTER_OPTS,
      });
    }

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const state = await bg.getPopupState();
      const disp = state.dispatches.find((d) => d.dispatchId === "disp-sem-3");
      if (disp && disp.targets.every((t) => t.status === "prefilled")) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const finalState = await bg.getPopupState();
    const semDisp = finalState.dispatches.find((d) => d.dispatchId === "disp-sem-3")!;
    assert.ok(semDisp.targets.every((t) => t.status === "prefilled"));
    assert.ok(peakConcurrentFetches <= 2);
  });

  it("创作者标签页同域 SSO 刷新重连容错（含 SW 恢复与 HEARTBEAT 保活）及 tabs.onRemoved 立即失败", async () => {
    const chunkSize = 32 * 1024;
    const videoBytes = makeDeterministicBytes(chunkSize * 3);
    const frameOrigin = "http://127.0.0.1:4317";
    const ticket = makeTicket("sso_reconnect_1");
    const harness = createMockChromeHarness();

    const ssoPayload: FramePublisherBridgeDispatchPayload = {
      dispatchId: "disp-sso-1",
      mode: "auto_submit",
      scheduledPublishAt: null,
      videoUrl: makeVideoTicketUrl(frameOrigin, ticket),
      videoFileName: "sso.mp4",
      mimeType: "video/mp4",
      sizeBytes: videoBytes.byteLength,
      targets: [
        makeTarget("douyin", { posterUrl: "" }),
        makeTarget("kuaishou", { posterUrl: "" }),
      ],
    };

    const makeFetch = () => async (url: string) => {
      if (url === makeDispatchTicketUrl(frameOrigin, ticket)) {
        return new Response(JSON.stringify(makeServerDispatchResponse(ssoPayload)), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(videoBytes, { status: 200, headers: { "content-type": "video/mp4" } });
    };

    const bg1 = backgroundModule.createBackgroundController({
      chromeApi: harness.backgroundChrome,
      fetchImpl: makeFetch(),
      maxRawChunkBytes: chunkSize,
      reconnectGraceMs: 1200,
      maxReconnects: 2,
    });
    bg1.attach();

    const frameDom = new JSDOM("<!doctype html><html><body></body></html>", { url: `${frameOrigin}/` });
    const frameTabChrome = harness.createTabChrome({ id: 1, url: `${frameOrigin}/` });
    contentFrameModule.attachFrameBridge({
      win: frameDom.window as unknown as Window,
      chromeApi: frameTabChrome,
    });

    const progressEvents: Array<Extract<FramePublisherExtensionToPageMessage, { type: "TARGET_PROGRESS" }>> = [];
    frameDom.window.addEventListener("message", (evt) => {
      const data = evt.data as FramePublisherExtensionToPageMessage;
      if (data && data.channel === FRAME_CN_PUBLISHER_CHANNEL && data.type === "TARGET_PROGRESS") {
        progressEvents.push(data);
      }
    });

    frameDom.window.dispatchEvent(
      new frameDom.window.MessageEvent("message", {
        data: {
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          direction: "to-extension",
          type: "DISPATCH",
          requestId: "sso-req-1",
          bridgeToken: VALID_BRIDGE_TOKEN,
          payload: ssoPayload,
        },
        origin: frameOrigin,
        source: frameDom.window as unknown as MessageEventSource,
      }),
    );

    await new Promise((r) => setTimeout(r, 25));
    // auto_submit 经扩展确认放行后打开创作者标签页
    bg1.resolveAutoSubmitConfirmation("disp-sso-1", "approve_auto_submit");
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(harness.createdTabs.length, 2);
    const douyinTab = harness.createdTabs[0]!;
    const kuaishouTab = harness.createdTabs[1]!;

    const firstPort = harness
      .createTabChrome({ id: douyinTab.id, url: douyinTab.url })
      .runtime.connect({ name: adapters.MEDIA_STREAM_PORT_NAME });
    let disconnectedOnFirstChunk = false;
    firstPort.onMessage.addListener((raw) => {
      const msg = raw as { type?: string };
      if (msg.type === "MEDIA_CHUNK" && !disconnectedOnFirstChunk) {
        disconnectedOnFirstChunk = true;
        firstPort.disconnect();
      }
    });
    firstPort.postMessage({ type: "CREATOR_TAB_READY", url: douyinTab.url, isLoginRedirect: false });
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(disconnectedOnFirstChunk, true);
    assert.equal(progressEvents.some((p) => p.platform === "douyin" && p.status === "failed"), false);

    harness.triggerTabRemoved(kuaishouTab.id);
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(progressEvents.find((p) => p.platform === "kuaishou" && p.status === "failed"));

    // 模拟 SW 休眠重启：先销毁旧 V8 isolate 挂起定时器与内存态，再清空事件监听
    bg1.dispose();
    harness.clearBackgroundListeners();
    const bg2 = backgroundModule.createBackgroundController({
      chromeApi: harness.backgroundChrome,
      fetchImpl: makeFetch(),
      maxRawChunkBytes: chunkSize,
      reconnectGraceMs: 1200,
      maxReconnects: 2,
    });
    bg2.attach();

    const refreshedDouyinDom = new JSDOM(
      `<!doctype html><html><body>
        <input type="file" accept="video/mp4" />
        <input type="text" placeholder="填写作品标题" />
        <div class="zone-container" contenteditable="true"></div>
        <button id="dy-pub" type="button" disabled>发布</button>
      </body></html>`,
      { url: `${douyinTab.url}?sso_refreshed=1` },
    );
    const pubBtn = refreshedDouyinDom.window.document.getElementById("dy-pub") as HTMLButtonElement;
    pubBtn.addEventListener("click", () => { pubBtn.disabled = true; });
    setTimeout(() => { pubBtn.disabled = false; }, 55);

    contentCreatorsModule.startCreatorContentClient({
      win: refreshedDouyinDom.window as unknown as Window,
      doc: refreshedDouyinDom.window.document,
      chromeApi: harness.createTabChrome({ id: douyinTab.id, url: `${douyinTab.url}?sso_refreshed=1` }),
      adapters,
      heartbeatIntervalMs: 15,
      adapterOptions: FAST_ADAPTER_OPTS,
    });

    const deadline = Date.now() + 2000;
    while (
      Date.now() < deadline
      && !progressEvents.some((p) => p.platform === "douyin" && p.status === "submitted")
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.equal(progressEvents.some((p) => p.platform === "douyin" && p.status === "failed"), false);
    assert.equal(progressEvents.some((p) => p.platform === "douyin" && p.status === "submitted"), true);
    bg2.dispose();
  });

  it("未登录或跳转登录页时立即如实上报 failed，绝不点击任何登录或验证码控件", async () => {
    const loginDom = new JSDOM(
      `<!doctype html><html><body>
        <div class="qrcode-login">
          <button id="qr-login-btn" type="button">扫码登录</button>
          <button id="captcha-btn" type="button">点击完成安全验证</button>
        </div>
      </body></html>`,
      { url: "https://creator.douyin.com/creator-micro/login" },
    );
    let touched = 0;
    loginDom.window.document.getElementById("qr-login-btn")!.addEventListener("click", () => { touched += 1; });
    loginDom.window.document.getElementById("captcha-btn")!.addEventListener("click", () => { touched += 1; });

    const dummyVideo = new loginDom.window.File([new Uint8Array([1, 2, 3])], "demo.mp4", { type: "video/mp4" });
    const res = await adapters.runPlatformAdapter({
      doc: loginDom.window.document,
      win: loginDom.window as unknown as Window & typeof globalThis,
      videoFile: dummyVideo,
      target: makeTarget("douyin"),
      mode: "auto_submit",
      scheduledPublishAt: null,
      options: { uploadInputTimeoutMs: 40, pollIntervalMs: 10 },
    });

    assert.equal(res.status, "failed");
    assert.equal(res.note, adapters.LOGIN_REQUIRED_NOTE);
    assert.equal(touched, 0);
  });

  it("北京时间（UTC+8）统一格式化、封面未命中诚实披露与五大平台 DOM 适配器完整门控验证", async () => {
    const scheduledIso = "2026-12-28T12:00:00.000Z";
    const expectedBeijingTime = "2026-12-28 20:00";
    assert.equal(adapters.formatScheduledDateTime(scheduledIso), expectedBeijingTime);
    assert.equal(popupModule.formatBeijingDateTime(scheduledIso), expectedBeijingTime);

    const popupDom = new JSDOM(await readFile(path.join(extDir, "popup.html"), "utf8"));
    popupModule.renderDispatches(popupDom.window.document, {}, {
      version: "1.0.0",
      dispatches: [
        {
          dispatchId: "disp-bj",
          videoFileName: "bj-schedule.mp4",
          mode: "prefill_review",
          sizeBytes: 2_097_152,
          scheduledPublishAt: scheduledIso,
          targets: [{ platform: "douyin", label: "抖音", status: "prefilled", note: null, tabId: null }],
        },
      ],
    });
    assert.match(popupDom.window.document.body.textContent ?? "", /定时 2026-12-28 20:00 \(北京时间\)/);

    const longNote = backgroundModule.sanitizeProgressNote("警".repeat(620));
    assert.ok(longNote && [...longNote].length <= 480);

    // 封面拉取返回 HTTP 500 时诚实披露封面未自动注入
    const frameOrigin = "http://127.0.0.1:4317";
    const pfTicket = makeTicket("poster_500_video");
    const pfPosterTicket = makeTicket("poster_500_img");
    const pfPayload: FramePublisherBridgeDispatchPayload = {
      dispatchId: "disp-poster-500",
      mode: "prefill_review",
      scheduledPublishAt: null,
      videoUrl: makeVideoTicketUrl(frameOrigin, pfTicket),
      videoFileName: "v.mp4",
      mimeType: "video/mp4",
      sizeBytes: 4,
      targets: [makeTarget("douyin", { posterUrl: makePosterTicketUrl(frameOrigin, pfPosterTicket) })],
    };
    const posterFailHarness = createMockChromeHarness();
    const posterFailBg = backgroundModule.createBackgroundController({
      chromeApi: posterFailHarness.backgroundChrome,
      fetchImpl: async (url) => {
        if (url === makeDispatchTicketUrl(frameOrigin, pfTicket)) {
          return new Response(JSON.stringify(makeServerDispatchResponse(pfPayload)), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url === makeVideoTicketUrl(frameOrigin, pfTicket)) {
          return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { "content-type": "video/mp4" } });
        }
        return new Response("poster generation failed", { status: 500 });
      },
    });
    posterFailBg.attach();
    posterFailHarness.createTabChrome({ id: 1, url: `${frameOrigin}/` }).runtime.sendMessage({
      channel: FRAME_CN_PUBLISHER_CHANNEL,
      type: "FRAME_BRIDGE_DISPATCH",
      requestId: "pf-req",
      bridgeToken: VALID_BRIDGE_TOKEN,
      payload: pfPayload,
    });
    await new Promise((r) => setTimeout(r, 25));
    const pfTab = posterFailHarness.createdTabs[0]!;
    const pfDom = new JSDOM(
      `<!doctype html><html><body>
        <input type="file" accept="video/mp4" />
        <input type="file" accept="image/png" />
        <input type="text" placeholder="填写作品标题" />
        <div class="zone-container" contenteditable="true"></div>
        <button type="button">发布</button>
      </body></html>`,
      { url: pfTab.url },
    );
    contentCreatorsModule.startCreatorContentClient({
      win: pfDom.window as unknown as Window,
      doc: pfDom.window.document,
      chromeApi: posterFailHarness.createTabChrome({ id: pfTab.id, url: pfTab.url }),
      adapters,
      adapterOptions: FAST_ADAPTER_OPTS,
    });
    const pfDeadline = Date.now() + 1500;
    while (Date.now() < pfDeadline) {
      const s = await posterFailBg.getPopupState();
      if (s.dispatches[0]?.targets[0]?.status === "prefilled") break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const pfState = await posterFailBg.getPopupState();
    assert.equal(pfState.dispatches[0]?.targets[0]?.status, "prefilled");
    assert.match(pfState.dispatches[0]?.targets[0]?.note ?? "", /封面未自动注入，请在页面内确认封面/);

    // —— 1. 抖音 ——
    for (const mode of ["prefill_review", "auto_submit"] as const) {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <input id="dy-video" type="file" accept="video/mp4" />
          <input id="dy-poster" type="file" accept="image/png" />
          <input id="dy-title" class="semi-input" placeholder="填写作品标题，为作品获得更多流量" />
          <div id="dy-desc" class="zone-container" contenteditable="true"></div>
          <label><input type="radio" name="pub" value="now" checked />立即发布</label>
          <label><input id="dy-sched-radio" type="radio" name="pub" value="schedule" />定时发布</label>
          <input id="dy-sched-time" type="text" placeholder="选择日期和时间" />
          <button id="dy-submit" type="button" disabled>发布</button>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.douyin.creatorUploadUrl },
      );
      const doc = dom.window.document;
      let submitClicks = 0;
      const submitBtn = doc.getElementById("dy-submit") as HTMLButtonElement;
      submitBtn.addEventListener("click", () => { submitClicks += 1; submitBtn.disabled = true; });
      if (mode === "auto_submit") {
        setTimeout(() => { submitBtn.disabled = false; }, 25);
      } else {
        submitBtn.disabled = false;
      }

      const videoFile = new dom.window.File([new Uint8Array([0, 1, 2, 3])], "dy.mp4", { type: "video/mp4" });
      const posterFile = new dom.window.File([new Uint8Array([9, 8])], "dy.png", { type: "image/png" });
      const result = await adapters.runPlatformAdapter({
        doc,
        win: dom.window as unknown as Window & typeof globalThis,
        videoFile,
        posterFile,
        target: makeTarget("douyin"),
        mode,
        scheduledPublishAt: scheduledIso,
        options: FAST_ADAPTER_OPTS,
      });

      assert.equal((doc.getElementById("dy-sched-time") as HTMLInputElement).value, expectedBeijingTime);
      assert.equal(submitClicks, mode === "auto_submit" ? 1 : 0);
      assert.equal(result.status, mode === "auto_submit" ? "submitted" : "prefilled");
    }

    // —— 2. 微信视频号（Shadow DOM + 仅 auto_submit 确认原创弹窗） ——
    for (const mode of ["prefill_review", "auto_submit"] as const) {
      const dom = new JSDOM(`<!doctype html><html><body><wujie-app id="micro-app"></wujie-app></body></html>`, {
        url: DOMESTIC_PLATFORM_SPECS.weixin_channels.creatorUploadUrl,
      });
      const doc = dom.window.document;
      const shadow = doc.getElementById("micro-app")!.attachShadow({ mode: "open" });
      shadow.innerHTML = `
        <div class="post-create-page">
          <input id="wx-video" type="file" accept="video/mp4" />
          <div class="input-editor" id="wx-desc" contenteditable="true" data-placeholder="添加描述"></div>
          <div class="post-short-title-wrap">
            <input id="wx-short-title" type="text" placeholder="概括视频主要内容，字数建议6-16个字符" />
          </div>
          <label class="declare-original-checkbox">
            <input id="wx-original" type="checkbox" />
            <span>声明原创</span>
          </label>
          <label class="schedule-wrap">
            <input id="wx-sched" type="checkbox" />
            <span>定时发表</span>
          </label>
          <input id="wx-sched-time" type="text" placeholder="请选择发表时间" />
          <button id="wx-submit" type="button">发表</button>
        </div>
      `;

      let modalConfirmed = false;
      const origBox = shadow.getElementById("wx-original") as HTMLInputElement;
      origBox.addEventListener("change", () => {
        if (origBox.checked && !shadow.getElementById("orig-dialog")) {
          const dialog = doc.createElement("div");
          dialog.id = "orig-dialog";
          dialog.setAttribute("role", "dialog");
          dialog.innerHTML = `
            <label><input id="orig-agree" type="checkbox" />我已阅读并同意原创声明条款</label>
            <button id="orig-confirm" type="button">声明原创</button>
          `;
          shadow.appendChild(dialog);
          dialog.querySelector("#orig-confirm")!.addEventListener("click", () => {
            if ((dialog.querySelector("#orig-agree") as HTMLInputElement).checked) {
              modalConfirmed = true;
              dialog.remove();
            }
          });
        }
      });

      let submitClicks = 0;
      const wxSubmitBtn = shadow.getElementById("wx-submit") as HTMLButtonElement;
      wxSubmitBtn.addEventListener("click", () => { submitClicks += 1; wxSubmitBtn.disabled = true; });

      const videoFile = new dom.window.File([new Uint8Array([7, 7, 7])], "wx.mp4", { type: "video/mp4" });
      const result = await adapters.runPlatformAdapter({
        doc,
        win: dom.window as unknown as Window & typeof globalThis,
        videoFile,
        target: makeTarget("weixin_channels", { declareOriginal: true, posterUrl: "" }),
        mode,
        scheduledPublishAt: scheduledIso,
        options: FAST_ADAPTER_OPTS,
      });

      assert.equal(origBox.checked, mode === "auto_submit");
      assert.equal(modalConfirmed, mode === "auto_submit");
      assert.equal((shadow.getElementById("wx-sched-time") as HTMLInputElement).value, expectedBeijingTime);
      assert.equal(submitClicks, mode === "auto_submit" ? 1 : 0);
      assert.equal(result.status, mode === "auto_submit" ? "submitted" : "prefilled");
    }

    // —— 3. 小红书 ——
    for (const mode of ["prefill_review", "auto_submit"] as const) {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <input id="xhs-video" type="file" accept=".mp4,.mov" />
          <div class="titleInput"><input id="xhs-title" type="text" placeholder="填写标题会有更多赞哦～" /></div>
          <div id="xhs-desc" class="ql-editor" contenteditable="true" data-placeholder="输入正文描述"></div>
          <label><input id="xhs-sched" type="radio" name="xhsTime" value="schedule" />定时发布</label>
          <input id="xhs-sched-time" type="datetime-local" />
          <button id="xhs-submit" type="button">发布</button>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.xiaohongshu.creatorUploadUrl },
      );
      const doc = dom.window.document;
      let submitClicks = 0;
      const xhsSubmitBtn = doc.getElementById("xhs-submit") as HTMLButtonElement;
      xhsSubmitBtn.addEventListener("click", () => { submitClicks += 1; xhsSubmitBtn.disabled = true; });

      const videoFile = new dom.window.File([new Uint8Array([4, 5])], "xhs.mp4", { type: "video/mp4" });
      const result = await adapters.runPlatformAdapter({
        doc,
        win: dom.window as unknown as Window & typeof globalThis,
        videoFile,
        target: makeTarget("xiaohongshu", { title: "山野黎明徒步四分钟纪实攻略分享", posterUrl: "" }),
        mode,
        scheduledPublishAt: scheduledIso,
        options: FAST_ADAPTER_OPTS,
      });

      assert.equal((doc.getElementById("xhs-sched-time") as HTMLInputElement).value, expectedBeijingTime.replace(" ", "T"));
      assert.equal(submitClicks, mode === "auto_submit" ? 1 : 0);
      assert.equal(result.status, mode === "auto_submit" ? "submitted" : "prefilled");
    }

    // —— 4. 哔哩哔哩（定时模式只点击「定时投稿」） ——
    for (const mode of ["prefill_review", "auto_submit"] as const) {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <input id="bili-video" type="file" accept="video/*" />
          <label><input id="bili-orig" type="radio" name="copyright" value="1" />自制</label>
          <div id="bili-tid-230" data-tid="230">科技 · 软件应用 / AI</div>
          <input id="bili-title" type="text" maxlength="80" placeholder="请输入稿件标题" />
          <div class="tag-input-wrp"><input id="bili-tag" type="text" placeholder="按回车键Enter创建标签" /></div>
          <textarea id="bili-desc" placeholder="填写更全面的相关信息"></textarea>
          <div class="sched-box">
            <span>定时发布</span>
            <button id="bili-sched-switch" type="button" role="switch" aria-checked="false"></button>
          </div>
          <input id="bili-sched-time" type="text" placeholder="选择定时发布时间" />
          <button id="bili-now" type="button">立即投稿</button>
          <button id="bili-sched-submit" type="button">定时投稿</button>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.bilibili.creatorUploadUrl },
      );
      const doc = dom.window.document;
      const schedSwitch = doc.getElementById("bili-sched-switch")!;
      schedSwitch.addEventListener("click", () => { schedSwitch.setAttribute("aria-checked", "true"); });
      let nowClicks = 0;
      let schedClicks = 0;
      doc.getElementById("bili-now")!.addEventListener("click", () => { nowClicks += 1; });
      const biliSchedBtn = doc.getElementById("bili-sched-submit") as HTMLButtonElement;
      biliSchedBtn.addEventListener("click", () => { schedClicks += 1; biliSchedBtn.disabled = true; });

      const videoFile = new dom.window.File([new Uint8Array([1, 3, 5])], "bili.mp4", { type: "video/mp4" });
      const result = await adapters.runPlatformAdapter({
        doc,
        win: dom.window as unknown as Window & typeof globalThis,
        videoFile,
        target: makeTarget("bilibili", { tags: ["徒步纪实"], bilibiliTid: 230, posterUrl: "" }),
        mode,
        scheduledPublishAt: scheduledIso,
        options: FAST_ADAPTER_OPTS,
      });

      assert.equal(nowClicks, 0, "B站定时投稿绝不能误点立即投稿");
      assert.equal(schedClicks, mode === "auto_submit" ? 1 : 0);
      assert.equal(result.status, mode === "auto_submit" ? "submitted" : "prefilled");
    }

    // —— 5. 快手 ——
    for (const mode of ["prefill_review", "auto_submit"] as const) {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <input id="ks-video" type="file" accept="video/mp4" />
          <div id="work-description-edit" contenteditable="true" placeholder="添加合适的话题和描述"></div>
          <label><input id="ks-sched" type="radio" name="ksPub" value="schedule" />定时发布</label>
          <input id="ks-sched-time" type="text" placeholder="请选择发布时间" />
          <button id="ks-submit" type="button">发布</button>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.kuaishou.creatorUploadUrl },
      );
      const doc = dom.window.document;
      let submitClicks = 0;
      const ksSubmitBtn = doc.getElementById("ks-submit") as HTMLButtonElement;
      ksSubmitBtn.addEventListener("click", () => { submitClicks += 1; ksSubmitBtn.disabled = true; });

      const videoFile = new dom.window.File([new Uint8Array([8, 6, 4])], "ks.mp4", { type: "video/mp4" });
      const result = await adapters.runPlatformAdapter({
        doc,
        win: dom.window as unknown as Window & typeof globalThis,
        videoFile,
        target: makeTarget("kuaishou", { posterUrl: "" }),
        mode,
        scheduledPublishAt: scheduledIso,
        options: FAST_ADAPTER_OPTS,
      });

      assert.equal((doc.getElementById("ks-sched-time") as HTMLInputElement).value, expectedBeijingTime);
      assert.equal(submitClicks, mode === "auto_submit" ? 1 : 0);
      assert.equal(result.status, mode === "auto_submit" ? "submitted" : "prefilled");
    }
  });

  it("[S31 Audit Regression] F01/F10/F11/F12/F13/F25/F26/F27 适配器安全加固回归验证", async () => {
    const scheduledIso = "2027-01-03T05:00:00.000Z";

    // F01-a：isToggleEnabled 不得将 inactive / unchecked 子串误判为已开启
    {
      const dom = new JSDOM(`<div id="t1" class="switch inactive"></div><div id="t2" class="unchecked"></div><div id="t3" class="active"></div>`);
      assert.equal(adapters.isToggleEnabled(dom.window.document.getElementById("t1")), false);
      assert.equal(adapters.isToggleEnabled(dom.window.document.getElementById("t2")), false);
      assert.equal(adapters.isToggleEnabled(dom.window.document.getElementById("t3")), true);
    }

    // F01-b：禁用态定时控件必须被拒绝，不得直接改写 .checked / .value
    {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <label><input id="sw" type="radio" value="schedule" disabled />定时发布</label>
          <input id="ti" data-testid="schedule-input" type="datetime-local" disabled />
        </body></html>`,
      );
      const res = await adapters.applyScheduleIfNeeded(
        dom.window.document,
        dom.window as unknown as Window & typeof globalThis,
        scheduledIso,
        { fieldTimeoutMs: 30, pollIntervalMs: 10 },
      );
      assert.equal(res.applied, false);
      assert.equal(res.verified, false);
      assert.match(res.reason ?? "", /禁用/);
      assert.equal((dom.window.document.getElementById("sw") as HTMLInputElement).checked, false);
    }

    // F01-c：提交锁返回期间受控组件清空定时时间并关闭开关，点击前同步重检必须中止 click
    {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <input type="file" accept="video/mp4" />
          <input data-testid="douyin-title-input" type="text" />
          <div data-testid="douyin-desc-editor" contenteditable="true"></div>
          <label><input id="sw" type="radio" value="schedule" />定时发布</label>
          <input id="ti" data-testid="schedule-input" type="datetime-local" />
          <button id="pub" type="button">发布</button>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.douyin.creatorUploadUrl },
      );
      let clicks = 0;
      const pubBtn = dom.window.document.getElementById("pub") as HTMLButtonElement;
      pubBtn.addEventListener("click", () => { clicks += 1; pubBtn.disabled = true; });
      const videoFile = new dom.window.File([new Uint8Array([1, 2])], "f01.mp4", { type: "video/mp4" });
      const res = await adapters.runPlatformAdapter({
        doc: dom.window.document,
        win: dom.window as unknown as Window & typeof globalThis,
        videoFile,
        target: makeTarget("douyin", { posterUrl: "" }),
        mode: "auto_submit",
        scheduledPublishAt: scheduledIso,
        options: FAST_ADAPTER_OPTS,
        onBeforeSubmit: async () => {
          (dom.window.document.getElementById("sw") as HTMLInputElement).checked = false;
          (dom.window.document.getElementById("ti") as HTMLInputElement).value = "";
          return { allowed: true };
        },
      });
      assert.equal(clicks, 0);
      assert.equal(res.status, "prefilled");
      assert.match(res.note ?? "", /定时发布未能可靠设置并核验/);
    }

    // F10：跳过仅 accept=".srt" 的字幕输入框；检测到「上传失败」停止自动提交
    {
      const srtDom = new JSDOM(
        `<!doctype html><html><body><input id="srt-only" type="file" accept=".srt,.vtt" /></body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.douyin.creatorUploadUrl },
      );
      const videoFile = new srtDom.window.File([new Uint8Array([1])], "v.mp4", { type: "video/mp4" });
      const res = await adapters.runPlatformAdapter({
        doc: srtDom.window.document,
        win: srtDom.window as unknown as Window & typeof globalThis,
        videoFile,
        target: makeTarget("douyin", { posterUrl: "" }),
        mode: "auto_submit",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(res.status, "failed");
      assert.equal((srtDom.window.document.getElementById("srt-only") as HTMLInputElement).files?.length ?? 0, 0);

      const failDom = new JSDOM(
        `<!doctype html><html><body>
          <input type="file" accept="video/mp4" />
          <input data-testid="douyin-title-input" type="text" />
          <div data-testid="douyin-desc-editor" contenteditable="true"></div>
          <div class="upload-error">上传失败，请重新上传</div>
          <button id="pub" type="button">发布</button>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.douyin.creatorUploadUrl },
      );
      let clicks = 0;
      failDom.window.document.getElementById("pub")!.addEventListener("click", () => { clicks += 1; });
      const failRes = await adapters.runPlatformAdapter({
        doc: failDom.window.document,
        win: failDom.window as unknown as Window & typeof globalThis,
        videoFile: new failDom.window.File([new Uint8Array([1])], "v.mp4", { type: "video/mp4" }),
        target: makeTarget("douyin", { posterUrl: "" }),
        mode: "auto_submit",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(clicks, 0);
      assert.equal(failRes.status, "prefilled");
      assert.equal(failRes.note, adapters.UPLOAD_FAILED_NOTE);
    }

    // F11：隐藏父容器中的同名发布按钮被跳过；锁等待期按钮禁用不返回 submitted；无过渡信号返回诚实 prefilled
    {
      const hiddenParentDom = new JSDOM(
        `<!doctype html><html><body>
          <input type="file" accept="video/mp4" />
          <input data-testid="douyin-title-input" type="text" />
          <div data-testid="douyin-desc-editor" contenteditable="true"></div>
          <div style="display:none"><button id="hidden-pub" type="button">发布</button></div>
          <button id="visible-pub" type="button">发布</button>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.douyin.creatorUploadUrl },
      );
      let hiddenClicks = 0;
      let visibleClicks = 0;
      const visBtn = hiddenParentDom.window.document.getElementById("visible-pub") as HTMLButtonElement;
      hiddenParentDom.window.document.getElementById("hidden-pub")!.addEventListener("click", () => { hiddenClicks += 1; });
      visBtn.addEventListener("click", () => { visibleClicks += 1; visBtn.disabled = true; });
      const res = await adapters.runPlatformAdapter({
        doc: hiddenParentDom.window.document,
        win: hiddenParentDom.window as unknown as Window & typeof globalThis,
        videoFile: new hiddenParentDom.window.File([new Uint8Array([1])], "v.mp4", { type: "video/mp4" }),
        target: makeTarget("douyin", { posterUrl: "" }),
        mode: "auto_submit",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(hiddenClicks, 0);
      assert.equal(visibleClicks, 1);
      assert.equal(res.status, "submitted");

      // 锁等待期间禁用按钮
      const raceDom = new JSDOM(
        `<!doctype html><html><body>
          <input type="file" accept="video/mp4" />
          <input data-testid="douyin-title-input" type="text" />
          <div data-testid="douyin-desc-editor" contenteditable="true"></div>
          <button id="pub" type="button">发布</button>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.douyin.creatorUploadUrl },
      );
      let raceClicks = 0;
      const raceBtn = raceDom.window.document.getElementById("pub") as HTMLButtonElement;
      raceBtn.addEventListener("click", () => { raceClicks += 1; });
      const raceRes = await adapters.runPlatformAdapter({
        doc: raceDom.window.document,
        win: raceDom.window as unknown as Window & typeof globalThis,
        videoFile: new raceDom.window.File([new Uint8Array([1])], "v.mp4", { type: "video/mp4" }),
        target: makeTarget("douyin", { posterUrl: "" }),
        mode: "auto_submit",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
        onBeforeSubmit: async () => {
          raceBtn.disabled = true;
          return { allowed: true };
        },
      });
      assert.equal(raceClicks, 0);
      assert.equal(raceRes.status, "prefilled");

      // 点击后无任何页面过渡信号 -> 返回诚实 prefilled
      const noTransDom = new JSDOM(
        `<!doctype html><html><body>
          <input type="file" accept="video/mp4" />
          <input data-testid="douyin-title-input" type="text" />
          <div data-testid="douyin-desc-editor" contenteditable="true"></div>
          <button id="pub" type="button">发布</button>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.douyin.creatorUploadUrl },
      );
      let ntClicks = 0;
      noTransDom.window.document.getElementById("pub")!.addEventListener("click", () => { ntClicks += 1; });
      const ntRes = await adapters.runPlatformAdapter({
        doc: noTransDom.window.document,
        win: noTransDom.window as unknown as Window & typeof globalThis,
        videoFile: new noTransDom.window.File([new Uint8Array([1])], "v.mp4", { type: "video/mp4" }),
        target: makeTarget("douyin", { posterUrl: "" }),
        mode: "auto_submit",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(ntClicks, 1);
      assert.equal(ntRes.status, "prefilled");
      assert.equal(ntRes.note, adapters.POST_SUBMIT_UNCONFIRMED_NOTE);
    }

    // F12：「是否删除原创草稿？」弹窗绝不被点击确认，并安全降级 prefilled
    {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <input type="file" accept="video/mp4" />
          <div class="input-editor" contenteditable="true" data-placeholder="添加描述"></div>
          <div class="post-short-title-wrap"><input type="text" placeholder="短标题" /></div>
          <label class="declare-original-checkbox"><input id="wx-orig" type="checkbox" checked /><span>声明原创</span></label>
          <div role="dialog"><p>是否删除原创草稿？</p><button id="del-ok" type="button">确认</button></div>
          <button id="wx-pub" type="button">发表</button>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.weixin_channels.creatorUploadUrl },
      );
      let delClicks = 0;
      let pubClicks = 0;
      dom.window.document.getElementById("del-ok")!.addEventListener("click", () => { delClicks += 1; });
      dom.window.document.getElementById("wx-pub")!.addEventListener("click", () => { pubClicks += 1; });
      const res = await adapters.runPlatformAdapter({
        doc: dom.window.document,
        win: dom.window as unknown as Window & typeof globalThis,
        videoFile: new dom.window.File([new Uint8Array([1])], "wx.mp4", { type: "video/mp4" }),
        target: makeTarget("weixin_channels", { declareOriginal: true, posterUrl: "" }),
        mode: "auto_submit",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(delClicks, 0);
      assert.equal(pubClicks, 0);
      assert.equal(res.status, "prefilled");
    }

    // F13：B站排除搜索框；版权或分区未生效时禁止自动投稿
    {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <header><input id="nav-search" type="text" maxlength="80" placeholder="搜索稿件" /></header>
          <input type="file" accept="video/mp4" />
          <label><input id="repost" type="radio" name="copyright" value="2" checked />转载</label>
          <select name="tid"><option value="21">日常</option></select>
          <textarea data-testid="bili-desc-input"></textarea>
          <button id="bili-now" type="button">立即投稿</button>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.bilibili.creatorUploadUrl },
      );
      let clicks = 0;
      dom.window.document.getElementById("bili-now")!.addEventListener("click", () => { clicks += 1; });
      const res = await adapters.runPlatformAdapter({
        doc: dom.window.document,
        win: dom.window as unknown as Window & typeof globalThis,
        videoFile: new dom.window.File([new Uint8Array([1])], "b.mp4", { type: "video/mp4" }),
        target: makeTarget("bilibili", { declareOriginal: true, bilibiliTid: 215, posterUrl: "" }),
        mode: "auto_submit",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal((dom.window.document.getElementById("nav-search") as HTMLInputElement).value, "");
      assert.equal(clicks, 0);
      assert.equal(res.status, "prefilled");

      // 有真实标题框但版权/分区失败 -> 仍禁止点击立即投稿
      const metaFailDom = new JSDOM(
        `<!doctype html><html><body>
          <input type="file" accept="video/mp4" />
          <input data-testid="bili-title-input" type="text" maxlength="80" />
          <label><input type="radio" name="copyright" value="2" checked />转载</label>
          <select name="tid"><option value="21">日常</option></select>
          <textarea data-testid="bili-desc-input"></textarea>
          <button id="bili-now" type="button">立即投稿</button>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.bilibili.creatorUploadUrl },
      );
      let mfClicks = 0;
      metaFailDom.window.document.getElementById("bili-now")!.addEventListener("click", () => { mfClicks += 1; });
      const mfRes = await adapters.runPlatformAdapter({
        doc: metaFailDom.window.document,
        win: metaFailDom.window as unknown as Window & typeof globalThis,
        videoFile: new metaFailDom.window.File([new Uint8Array([1])], "b.mp4", { type: "video/mp4" }),
        target: makeTarget("bilibili", { declareOriginal: true, bilibiliTid: 215, posterUrl: "" }),
        mode: "auto_submit",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(mfClicks, 0);
      assert.equal(mfRes.status, "prefilled");
      assert.equal(mfRes.note, adapters.BILIBILI_METADATA_FAILED_NOTE);
    }

    // F25：「视频上传完成 100%」不得误判为上传中；页面级无关 spinner 不阻塞上传完成
    {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <div class="semi-spin">加载菜单中</div>
          <div class="upload-status">视频上传完成 100%</div>
        </body></html>`,
      );
      assert.equal(adapters.hasActiveUploadIndicator(dom.window.document, dom.window as unknown as Window), false);
    }

    // F26：自定义封面注入失败在 auto_submit 必须降级 prefilled
    {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <input type="file" accept="video/mp4" />
          <input data-testid="douyin-title-input" type="text" />
          <div data-testid="douyin-desc-editor" contenteditable="true"></div>
          <button id="pub" type="button">发布</button>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.douyin.creatorUploadUrl },
      );
      let clicks = 0;
      dom.window.document.getElementById("pub")!.addEventListener("click", () => { clicks += 1; });
      const res = await adapters.runPlatformAdapter({
        doc: dom.window.document,
        win: dom.window as unknown as Window & typeof globalThis,
        videoFile: new dom.window.File([new Uint8Array([1])], "v.mp4", { type: "video/mp4" }),
        posterFile: null,
        posterExpected: true,
        target: makeTarget("douyin", { posterUrl: makePosterTicketUrl("http://127.0.0.1:4317", makeTicket("f26_p")) }),
        mode: "auto_submit",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(clicks, 0);
      assert.equal(res.status, "prefilled");
      assert.match(res.note ?? "", /自定义封面未能自动注入/);
    }

    // F27：快手存在独立标题框时不将标题重复拼入正文，且标签受 20 字 / 24 UTF-16 码元双上限限制
    {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <input type="file" accept="video/mp4" />
          <input id="ks-title" data-testid="kuaishou-title-input" type="text" />
          <div id="work-description-edit" contenteditable="true"></div>
          <button id="ks-pub" type="button">发布</button>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.kuaishou.creatorUploadUrl },
      );
      const ksPub = dom.window.document.getElementById("ks-pub") as HTMLButtonElement;
      ksPub.addEventListener("click", () => { ksPub.disabled = true; });
      const fullTitle = "标".repeat(50);
      const fullDesc = "文".repeat(500);
      const res = await adapters.runPlatformAdapter({
        doc: dom.window.document,
        win: dom.window as unknown as Window & typeof globalThis,
        videoFile: new dom.window.File([new Uint8Array([1])], "ks.mp4", { type: "video/mp4" }),
        target: makeTarget("kuaishou", { title: fullTitle, description: fullDesc, tags: [], posterUrl: "" }),
        mode: "auto_submit",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(res.status, "submitted");
      assert.equal((dom.window.document.getElementById("ks-title") as HTMLInputElement).value, fullTitle);
      assert.equal(dom.window.document.getElementById("work-description-edit")!.textContent, fullDesc);

      // UTF-16 上限校验：15 个 emoji = 30 UTF-16 码元 -> 截断到 <= 24 码元（12 个 emoji）
      const capped = adapters.sanitizeTopicTag("😀".repeat(15));
      assert.ok(capped.length <= 24);
      assert.ok(Array.from(capped).length <= 20);
    }
  });

  it("[S31 Audit Regression] F03/F04/F05/F06/F07/F18/F19/F20/F22/F23/F24 后台协议与持久化回归验证", async () => {
    const frameOrigin = "http://127.0.0.1:4317";
    const videoBytes = makeDeterministicBytes(4096);

    // F22：a-b 与 a.b 产生完全不同的脚本 ID
    assert.notEqual(
      backgroundModule.scriptIdForOrigin("https://a-b.example"),
      backgroundModule.scriptIdForOrigin("https://a.b.example"),
    );

    // F19：缺少 ticketExpiresAt 或 declareOriginal 为字符串 "false" 均被严格拒绝
    for (const badOverride of [
      { ticketExpiresAt: undefined },
      { scheduledPublishAt: undefined },
      {
        targets: [
          {
            ...makeTarget("douyin", { posterUrl: "" }),
            declareOriginal: "false",
          },
        ],
      },
    ]) {
      const harness = createMockChromeHarness();
      const ticket = makeTicket("f19_bad");
      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-f19",
        mode: "prefill_review",
        scheduledPublishAt: null,
        videoUrl: makeVideoTicketUrl(frameOrigin, ticket),
        videoFileName: "f19.mp4",
        mimeType: "video/mp4",
        sizeBytes: videoBytes.byteLength,
        targets: [makeTarget("douyin", { posterUrl: "" })],
      };
      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        fetchImpl: async () => new Response(JSON.stringify(makeServerDispatchResponse(payload, badOverride)), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      });
      bg.attach();
      let ack: { ok?: boolean } | null = null;
      harness.createTabChrome({ id: 1, url: `${frameOrigin}/` }).runtime.sendMessage(
        {
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          type: "FRAME_BRIDGE_DISPATCH",
          requestId: "r-f19",
          bridgeToken: VALID_BRIDGE_TOKEN,
          payload,
        },
        (res) => { ack = res as { ok?: boolean }; },
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(ack?.ok, false);
      assert.equal(harness.createdTabs.length, 0);
    }

    // F20：confirm.html 初始禁用批准与降级按钮，且 confirm.js 仅在摘要加载且 dispatchId 匹配后启用
    {
      const confirmHtml = await readFile(path.join(extDir, "confirm.html"), "utf8");
      const harness = createMockChromeHarness();
      const dom = new JSDOM(confirmHtml, { url: `${EXT_ORIGIN}/confirm.html?dispatchId=d-f20` });
      const approveBtn = dom.window.document.getElementById("btn-approve-auto-submit") as HTMLButtonElement;
      const downgradeBtn = dom.window.document.getElementById("btn-downgrade-prefill") as HTMLButtonElement;
      assert.equal(approveBtn.disabled, true);
      assert.equal(downgradeBtn.disabled, true);

      let delayedCb: ((res: unknown) => void) | null = null;
      const confirmChrome = {
        runtime: {
          lastError: null,
          sendMessage(_msg: unknown, cb: (res: unknown) => void) { delayedCb = cb; },
        },
      };
      const initPromise = confirmModule.initConfirmDialog({
        doc: dom.window.document,
        win: dom.window as unknown as Window,
        chromeApi: confirmChrome,
      });
      assert.equal(approveBtn.disabled, true);
      assert.equal(downgradeBtn.disabled, true);
      delayedCb!({
        ok: true,
        confirm: {
          dispatchId: "d-f20",
          frameOrigin,
          videoFileName: "clip.mp4",
          scheduledBeijingTime: null,
          targets: [{ platform: "douyin", label: "抖音", title: "测试" }],
        },
      });
      const res = await initPromise;
      assert.equal(res.ok, true);
      assert.equal(approveBtn.disabled, false);
      assert.equal(downgradeBtn.disabled, false);
      void harness;
    }

    // F03：storage.local.set 失败时 SUBMIT_ATTEMPTING 返回 allowed:false；重启后选用更高 stateVersion 的 session 快照
    {
      const harness = createMockChromeHarness();
      const ticket = makeTicket("f03_lock");
      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-f03",
        mode: "auto_submit",
        scheduledPublishAt: null,
        videoUrl: makeVideoTicketUrl(frameOrigin, ticket),
        videoFileName: "f03.mp4",
        mimeType: "video/mp4",
        sizeBytes: videoBytes.byteLength,
        targets: [makeTarget("douyin", { posterUrl: "" })],
      };
      const makeFetch = () => async (url: string) => {
        if (url === makeDispatchTicketUrl(frameOrigin, ticket)) {
          return new Response(JSON.stringify(makeServerDispatchResponse(payload)), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(videoBytes, { status: 200, headers: { "content-type": "video/mp4" } });
      };
      const bg1 = backgroundModule.createBackgroundController({ chromeApi: harness.backgroundChrome, fetchImpl: makeFetch() });
      bg1.attach();
      harness.createTabChrome({ id: 1, url: `${frameOrigin}/` }).runtime.sendMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        type: "FRAME_BRIDGE_DISPATCH",
        requestId: "r-f03",
        bridgeToken: VALID_BRIDGE_TOKEN,
        payload,
      });
      await new Promise((r) => setTimeout(r, 25));
      bg1.resolveAutoSubmitConfirmation("disp-f03", "approve_auto_submit");
      await new Promise((r) => setTimeout(r, 25));
      const tab = harness.createdTabs[0]!;

      harness.setLocalSetError(new Error("模拟磁盘写入失败"));
      const port1 = harness.createTabChrome({ id: tab.id, url: tab.url }).runtime.connect({ name: adapters.MEDIA_STREAM_PORT_NAME });
      let ack1: { allowed?: boolean; reason?: string } | null = null;
      port1.onMessage.addListener((raw) => {
        const m = raw as { type?: string; allowed?: boolean; reason?: string };
        if (m.type === "SUBMIT_ATTEMPT_ACK") ack1 = m;
      });
      port1.postMessage({ type: "SUBMIT_ATTEMPTING", ts: Date.now() });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(ack1?.allowed, false);
      assert.match(ack1?.reason ?? "", /持久化防重锁失败/);

      // 重启 SW，session 快照 stateVersion 高于旧 local 快照，第二次 SUBMIT_ATTEMPTING 仍必须拒绝！
      harness.setLocalSetError(null);
      harness.clearBackgroundListeners();
      const bg2 = backgroundModule.createBackgroundController({ chromeApi: harness.backgroundChrome, fetchImpl: makeFetch() });
      bg2.attach();
      const port2 = harness.createTabChrome({ id: tab.id, url: tab.url }).runtime.connect({ name: adapters.MEDIA_STREAM_PORT_NAME });
      let ack2: { allowed?: boolean } | null = null;
      port2.onMessage.addListener((raw) => {
        const m = raw as { type?: string; allowed?: boolean };
        if (m.type === "SUBMIT_ATTEMPT_ACK") ack2 = m;
      });
      port2.postMessage({ type: "SUBMIT_ATTEMPTING", ts: Date.now() });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(ack2?.allowed, false);
    }

    // F04：清空弹窗历史与超过 10 条未过期投递均不得淘汰活跃去重记录
    {
      const harness = createMockChromeHarness();
      const payloads: FramePublisherBridgeDispatchPayload[] = [];
      for (let i = 0; i < 12; i++) {
        const t = makeTicket(`f04_${i}`);
        payloads.push({
          dispatchId: `disp-f04-${i}`,
          mode: "prefill_review",
          scheduledPublishAt: null,
          videoUrl: makeVideoTicketUrl(frameOrigin, t),
          videoFileName: `f04-${i}.mp4`,
          mimeType: "video/mp4",
          sizeBytes: videoBytes.byteLength,
          targets: [makeTarget("douyin", { posterUrl: "" })],
        });
      }
      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        fetchImpl: async (url) => {
          const found = payloads.find((p) => url.includes(p.videoUrl.split("/")[7]!));
          return new Response(
            JSON.stringify(makeServerDispatchResponse(found!, {
              targets: [{ ...found!.targets[0]!, status: "prefilled", note: "done", updatedAt: new Date().toISOString() }],
            })),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      });
      bg.attach();
      const frameChrome = harness.createTabChrome({ id: 1, url: `${frameOrigin}/` });
      for (const p of payloads) {
        frameChrome.runtime.sendMessage({
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          type: "FRAME_BRIDGE_DISPATCH",
          requestId: `r-${p.dispatchId}`,
          bridgeToken: VALID_BRIDGE_TOKEN,
          payload: p,
        });
        await new Promise((r) => setTimeout(r, 10));
      }
      const createdBefore = harness.createdTabs.length;
      // 服务端已返回的终态必须保留，不被重置为 pending
      const stateBefore = await bg.getPopupState();
      assert.equal(stateBefore.dispatches[0]?.targets[0]?.status, "prefilled");

      // 清空弹窗历史后展示为空，但重放最早的 disp-f04-0 仍返回 alreadyRegistered:true 且不重开标签页
      await new Promise<void>((resolve) => {
        harness.createPopupChrome().runtime.sendMessage({ type: "CLEAR_POPUP_HISTORY" }, () => resolve());
      });
      assert.equal((await bg.getPopupState()).dispatches.length, 0);

      let replayAck: { ok?: boolean; alreadyRegistered?: boolean } | null = null;
      frameChrome.runtime.sendMessage(
        {
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          type: "FRAME_BRIDGE_DISPATCH",
          requestId: "r-replay-0",
          bridgeToken: "bt_fresh_token_REPLAY_0123456789",
          payload: payloads[0],
        },
        (res) => { replayAck = res as { ok?: boolean; alreadyRegistered?: boolean }; },
      );
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(replayAck?.ok, true);
      assert.equal(replayAck?.alreadyRegistered, true);
      assert.equal(harness.createdTabs.length, createdBefore);
    }

    // F05：confirm 窗口打开后 SW 重启，关窗取消与超时拒绝均生效
    {
      let fakeNow = Date.now();
      const harness = createMockChromeHarness();
      const ticket = makeTicket("f05_confirm");
      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-f05",
        mode: "auto_submit",
        scheduledPublishAt: null,
        videoUrl: makeVideoTicketUrl(frameOrigin, ticket),
        videoFileName: "f05.mp4",
        mimeType: "video/mp4",
        sizeBytes: videoBytes.byteLength,
        targets: [makeTarget("douyin", { posterUrl: "" })],
      };
      const makeFetch = () => async () => new Response(JSON.stringify(makeServerDispatchResponse(payload)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
      const bg1 = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        fetchImpl: makeFetch(),
        now: () => fakeNow,
        confirmTimeoutMs: 120_000,
      });
      bg1.attach();
      harness.createTabChrome({ id: 1, url: `${frameOrigin}/` }).runtime.sendMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        type: "FRAME_BRIDGE_DISPATCH",
        requestId: "r-f05",
        bridgeToken: VALID_BRIDGE_TOKEN,
        payload,
      });
      await new Promise((r) => setTimeout(r, 25));
      const confirmWin = harness.createdWindows[0]!;
      assert.ok(harness.createdAlarms.has("confirm-timeout:disp-f05"));

      // 模拟 MV3 SW 终止：销毁内存中所有定时器后重建 bg2，且模拟时钟已超过 121s（alarm/定时器未触发）
      for (const entry of bg1._state.pendingConfirmations.values()) {
        if (entry.timer) clearTimeout(entry.timer as ReturnType<typeof setTimeout>);
      }
      harness.clearBackgroundListeners();
      const bg2 = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        fetchImpl: makeFetch(),
        now: () => fakeNow,
        confirmTimeoutMs: 120_000,
      });
      bg2.attach();
      fakeNow += 121_000;
      let expiredRes: { ok?: boolean } | null = null;
      harness.createConfirmChrome(confirmWin.url).runtime.sendMessage(
        { type: "RESOLVE_AUTO_SUBMIT_CONFIRM", dispatchId: "disp-f05", decision: "approve_auto_submit" },
        (res) => { expiredRes = res as { ok?: boolean }; },
      );
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(expiredRes?.ok, false);
      assert.equal(harness.createdTabs.length, 0);
      assert.equal((await bg2.getPopupState()).dispatches[0]?.confirmationState, "cancelled");
    }

    // F06：冷启动延迟读盘 + 并发 CREATOR_TAB_READY，两个连接都必须等待同一 hydrationPromise
    {
      const harness = createMockChromeHarness({ localGetDelayMs: 30 });
      const ticket = makeTicket("f06_hydr");
      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-f06",
        mode: "prefill_review",
        scheduledPublishAt: null,
        videoUrl: makeVideoTicketUrl(frameOrigin, ticket),
        videoFileName: "f06.mp4",
        mimeType: "video/mp4",
        sizeBytes: videoBytes.byteLength,
        targets: [makeTarget("douyin", { posterUrl: "" })],
      };
      const makeFetch = () => async (url: string) => {
        if (url === makeDispatchTicketUrl(frameOrigin, ticket)) {
          return new Response(JSON.stringify(makeServerDispatchResponse(payload)), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(videoBytes, { status: 200, headers: { "content-type": "video/mp4" } });
      };
      const bg1 = backgroundModule.createBackgroundController({ chromeApi: harness.backgroundChrome, fetchImpl: makeFetch() });
      bg1.attach();
      harness.createTabChrome({ id: 1, url: `${frameOrigin}/` }).runtime.sendMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        type: "FRAME_BRIDGE_DISPATCH",
        requestId: "r-f06",
        bridgeToken: VALID_BRIDGE_TOKEN,
        payload,
      });
      await new Promise((r) => setTimeout(r, 80));
      const tab = harness.createdTabs[0]!;

      harness.clearBackgroundListeners();
      const bg2 = backgroundModule.createBackgroundController({ chromeApi: harness.backgroundChrome, fetchImpl: makeFetch() });
      bg2.attach();
      const pA = harness.createTabChrome({ id: tab.id, url: tab.url }).runtime.connect({ name: adapters.MEDIA_STREAM_PORT_NAME });
      const pB = harness.createTabChrome({ id: tab.id, url: tab.url }).runtime.connect({ name: adapters.MEDIA_STREAM_PORT_NAME });
      const msgsA: string[] = [];
      const msgsB: string[] = [];
      pA.onMessage.addListener((m) => msgsA.push(String((m as { type?: string }).type)));
      pB.onMessage.addListener((m) => msgsB.push(String((m as { type?: string }).type)));
      pA.postMessage({ type: "CREATOR_TAB_READY", url: tab.url, isLoginRedirect: false });
      await new Promise((r) => setTimeout(r, 5));
      pB.postMessage({ type: "CREATOR_TAB_READY", url: tab.url, isLoginRedirect: false });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(msgsB.includes("NO_ACTIVE_TASK"), false);
      assert.equal(msgsB.includes("TASK_ASSIGNED"), true);
      pA.disconnect();
      pB.disconnect();
      harness.triggerTabRemoved(tab.id);
    }

    // F07：使用全新不同 bridgeToken 重放，DISPATCH_ACK 必须严格先于回放的 TARGET_PROGRESS 且两者均携带新 token
    {
      const harness = createMockChromeHarness();
      const ticket = makeTicket("f07_replay");
      const tokenA = "bt_FIRST_TOKEN_0123456789abcdef";
      const tokenB = "bt_SECOND_FRESH_TOKEN_987654321";
      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-f07",
        mode: "auto_submit",
        scheduledPublishAt: null,
        videoUrl: makeVideoTicketUrl(frameOrigin, ticket),
        videoFileName: "f07.mp4",
        mimeType: "video/mp4",
        sizeBytes: videoBytes.byteLength,
        targets: [makeTarget("douyin", { posterUrl: "" })],
      };
      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        fetchImpl: async () => new Response(JSON.stringify(makeServerDispatchResponse(payload)), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      });
      bg.attach();
      const frameDom = new JSDOM("<!doctype html><html><body></body></html>", { url: `${frameOrigin}/` });
      contentFrameModule.attachFrameBridge({
        win: frameDom.window as unknown as Window,
        chromeApi: harness.createTabChrome({ id: 1, url: `${frameOrigin}/` }),
      });

      const events: Array<{ type: string; bridgeToken?: string; downgraded?: boolean }> = [];
      frameDom.window.addEventListener("message", (evt) => {
        const d = evt.data as { channel?: string; direction?: string; type?: string; bridgeToken?: string; downgraded?: boolean };
        if (d?.channel === FRAME_CN_PUBLISHER_CHANNEL && d?.direction === "from-extension") {
          events.push({ type: d.type!, bridgeToken: d.bridgeToken, downgraded: d.downgraded });
        }
      });

      frameDom.window.dispatchEvent(new frameDom.window.MessageEvent("message", {
        data: { channel: FRAME_CN_PUBLISHER_CHANNEL, direction: "to-extension", type: "DISPATCH", requestId: "r-a", bridgeToken: tokenA, payload },
        origin: frameOrigin,
        source: frameDom.window as unknown as MessageEventSource,
      }));
      await new Promise((r) => setTimeout(r, 25));
      // 验证 downgrade_prefill 会在后续 TARGET_PROGRESS 上带上 downgraded: true
      bg.resolveAutoSubmitConfirmation("disp-f07", "downgrade_prefill");
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(harness.sendMessageFrameIds.every((x) => x.frameId === 0), true);

      const beforeReplayLen = events.length;
      frameDom.window.dispatchEvent(new frameDom.window.MessageEvent("message", {
        data: { channel: FRAME_CN_PUBLISHER_CHANNEL, direction: "to-extension", type: "DISPATCH", requestId: "r-b", bridgeToken: tokenB, payload },
        origin: frameOrigin,
        source: frameDom.window as unknown as MessageEventSource,
      }));
      await new Promise((r) => setTimeout(r, 30));
      const replayEvents = events.slice(beforeReplayLen);
      assert.equal(replayEvents[0]?.type, "DISPATCH_ACK");
      assert.equal(replayEvents[0]?.bridgeToken, tokenB);
      assert.equal(replayEvents[1]?.type, "TARGET_PROGRESS");
      assert.equal(replayEvents[1]?.bridgeToken, tokenB);
      assert.equal(replayEvents[1]?.downgraded, true);
    }

    // F18：撤销授权时 storage.local.set 失败必须返回 ok:false
    {
      const harness = createMockChromeHarness();
      const customOrigin = "https://self-hosted.example";
      const bg = backgroundModule.createBackgroundController({ chromeApi: harness.backgroundChrome, fetchImpl: async () => new Response() });
      bg.attach();
      await new Promise<void>((resolve) => {
        harness.createPopupChrome().runtime.sendMessage(
          { type: "REGISTER_CUSTOM_WORKBENCH_ORIGIN", origin: customOrigin },
          () => resolve(),
        );
      });
      harness.setLocalSetError(new Error("存储只读"));
      let revokeRes: { ok?: boolean; error?: string } | null = null;
      harness.createPopupChrome().runtime.sendMessage(
        { type: "REVOKE_CUSTOM_WORKBENCH_ORIGIN", origin: customOrigin },
        (res) => { revokeRes = res as { ok?: boolean; error?: string }; },
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(revokeRes?.ok, false);
    }

    // F23：未请求 Range 却返回 206 截断响应 -> 拒绝发送 MEDIA_STREAM_DONE 并记 failed
    {
      const harness = createMockChromeHarness();
      const ticket = makeTicket("f23_206");
      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-f23",
        mode: "prefill_review",
        scheduledPublishAt: null,
        videoUrl: makeVideoTicketUrl(frameOrigin, ticket),
        videoFileName: "f23.mp4",
        mimeType: "video/mp4",
        sizeBytes: 1024,
        targets: [makeTarget("douyin", { posterUrl: "" })],
      };
      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        fetchImpl: async (url) => {
          if (url === makeDispatchTicketUrl(frameOrigin, ticket)) {
            return new Response(JSON.stringify(makeServerDispatchResponse(payload)), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(new Uint8Array([1, 2, 3, 4]), {
            status: 206,
            headers: { "content-type": "video/mp4" },
          });
        },
      });
      bg.attach();
      harness.createTabChrome({ id: 1, url: `${frameOrigin}/` }).runtime.sendMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        type: "FRAME_BRIDGE_DISPATCH",
        requestId: "r-f23",
        bridgeToken: VALID_BRIDGE_TOKEN,
        payload,
      });
      await new Promise((r) => setTimeout(r, 25));
      const tab = harness.createdTabs[0]!;
      const port = harness.createTabChrome({ id: tab.id, url: tab.url }).runtime.connect({ name: adapters.MEDIA_STREAM_PORT_NAME });
      const receivedTypes: string[] = [];
      port.onMessage.addListener((m) => receivedTypes.push(String((m as { type?: string }).type)));
      port.postMessage({ type: "CREATOR_TAB_READY", url: tab.url, isLoginRedirect: false });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(receivedTypes.includes("MEDIA_STREAM_DONE"), false);
      assert.equal((await bg.getPopupState()).dispatches[0]?.targets[0]?.status, "failed");
    }

    // F24：发送 TASK_ASSIGNED 时 Port 已断开抛错 -> 必须释放并发槽位（activeCount 归零）
    {
      const harness = createMockChromeHarness({
        throwOnServerPortPostMessage: (msg) => (msg as { type?: string })?.type === "TASK_ASSIGNED",
      });
      const ticket = makeTicket("f24_port");
      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-f24",
        mode: "prefill_review",
        scheduledPublishAt: null,
        videoUrl: makeVideoTicketUrl(frameOrigin, ticket),
        videoFileName: "f24.mp4",
        mimeType: "video/mp4",
        sizeBytes: videoBytes.byteLength,
        targets: [makeTarget("douyin", { posterUrl: "" })],
      };
      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        fetchImpl: async () => new Response(JSON.stringify(makeServerDispatchResponse(payload)), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      });
      bg.attach();
      harness.createTabChrome({ id: 1, url: `${frameOrigin}/` }).runtime.sendMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        type: "FRAME_BRIDGE_DISPATCH",
        requestId: "r-f24",
        bridgeToken: VALID_BRIDGE_TOKEN,
        payload,
      });
      await new Promise((r) => setTimeout(r, 25));
      const tab = harness.createdTabs[0]!;
      const port = harness.createTabChrome({ id: tab.id, url: tab.url }).runtime.connect({ name: adapters.MEDIA_STREAM_PORT_NAME });
      port.postMessage({ type: "CREATOR_TAB_READY", url: tab.url, isLoginRedirect: false });
      await new Promise((r) => setTimeout(r, 40));
      const sem = (bg._state as unknown as { streamSemaphore: { getActiveCount(): number } }).streamSemaphore;
      assert.equal(sem.getActiveCount(), 0);
    }
  });

  it("支持 2 GiB 视频上限并对超过 512 MiB 的大视频自动切换单标签页串行传输", async () => {
    const TWO_GIB = 2 * 1024 * 1024 * 1024;
    const FIVE_TWELVE_MIB = 512 * 1024 * 1024;
    assert.equal(adapters.MAX_VIDEO_STREAM_BYTES, TWO_GIB);
    assert.equal(adapters.LARGE_VIDEO_SERIAL_THRESHOLD_BYTES, FIVE_TWELVE_MIB);

    const frameOrigin = "https://video.wangjinkun333.me";

    // 1. 默认上限放行 1.5 GiB 权威分发单，拒绝 2 GiB + 1 字节
    {
      const harness = createMockChromeHarness();
      const ticketOk = makeTicket("size_1_5g");
      const ticketOver = makeTicket("size_over_2g");
      const okPayload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-size-1-5g",
        mode: "prefill_review",
        scheduledPublishAt: null,
        videoUrl: makeVideoTicketUrl(frameOrigin, ticketOk),
        videoFileName: "big-1-5g.mp4",
        mimeType: "video/mp4",
        sizeBytes: Math.floor(1.5 * 1024 * 1024 * 1024),
        targets: [makeTarget("douyin", { posterUrl: "" })],
      };
      const overPayload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-size-over-2g",
        mode: "prefill_review",
        scheduledPublishAt: null,
        videoUrl: makeVideoTicketUrl(frameOrigin, ticketOver),
        videoFileName: "too-big.mp4",
        mimeType: "video/mp4",
        sizeBytes: TWO_GIB + 1,
        targets: [makeTarget("douyin", { posterUrl: "" })],
      };
      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        fetchImpl: async (url) => {
          if (url === makeDispatchTicketUrl(frameOrigin, ticketOk)) {
            return new Response(JSON.stringify(makeServerDispatchResponse(okPayload)), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (url === makeDispatchTicketUrl(frameOrigin, ticketOver)) {
            return new Response(JSON.stringify(makeServerDispatchResponse(overPayload)), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(null, { status: 404 });
        },
      });
      bg.attach();

      const frameTab = harness.createTabChrome({ id: 1, url: `${frameOrigin}/` });
      const okAck = await new Promise<{ ok?: boolean; error?: string }>((resolve) => {
        frameTab.runtime.sendMessage(
          {
            channel: FRAME_CN_PUBLISHER_CHANNEL,
            type: "FRAME_BRIDGE_DISPATCH",
            requestId: "req-1-5g",
            bridgeToken: VALID_BRIDGE_TOKEN,
            payload: okPayload,
          },
          (resp: unknown) => resolve(resp as { ok?: boolean; error?: string }),
        );
      });
      assert.equal(okAck.ok, true, okAck.error);

      const overAck = await new Promise<{ ok?: boolean; error?: string }>((resolve) => {
        frameTab.runtime.sendMessage(
          {
            channel: FRAME_CN_PUBLISHER_CHANNEL,
            type: "FRAME_BRIDGE_DISPATCH",
            requestId: "req-over-2g",
            bridgeToken: VALID_BRIDGE_TOKEN,
            payload: overPayload,
          },
          (resp: unknown) => resolve(resp as { ok?: boolean; error?: string }),
        );
      });
      assert.equal(overAck.ok, false);
      assert.match(String(overAck.error || ""), /超过扩展安全上限/);
    }

    // 2. 超过 serialStreamThresholdBytes 时即使 maxConcurrentStreams=2 也严格单路串行（peakConcurrentFetches === 1）
    {
      const harness = createMockChromeHarness();
      const ticket = makeTicket("serial_big");
      const largeBytes = new Uint8Array(2048);
      for (let i = 0; i < largeBytes.length; i++) largeBytes[i] = i & 0xff;
      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-serial-big",
        mode: "prefill_review",
        scheduledPublishAt: null,
        videoUrl: makeVideoTicketUrl(frameOrigin, ticket),
        videoFileName: "large-serial.mp4",
        mimeType: "video/mp4",
        sizeBytes: largeBytes.byteLength,
        targets: [
          makeTarget("douyin", { posterUrl: "" }),
          makeTarget("bilibili", { posterUrl: "" }),
          makeTarget("kuaishou", { posterUrl: "" }),
        ],
      };

      let activeFetches = 0;
      let peakConcurrentFetches = 0;
      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        maxConcurrentStreams: 2,
        serialStreamThresholdBytes: 1024,
        maxRawChunkBytes: 512,
        fetchImpl: async (url) => {
          if (url === makeDispatchTicketUrl(frameOrigin, ticket)) {
            return new Response(JSON.stringify(makeServerDispatchResponse(payload)), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          activeFetches += 1;
          peakConcurrentFetches = Math.max(peakConcurrentFetches, activeFetches);
          let offset = 0;
          const stream = new ReadableStream<Uint8Array>({
            async pull(controller) {
              await new Promise((r) => setTimeout(r, 10));
              if (offset >= largeBytes.byteLength) {
                activeFetches = Math.max(0, activeFetches - 1);
                controller.close();
                return;
              }
              const next = largeBytes.subarray(offset, Math.min(offset + 512, largeBytes.byteLength));
              offset += next.byteLength;
              controller.enqueue(next);
            },
            cancel() {
              activeFetches = Math.max(0, activeFetches - 1);
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "video/mp4", "content-length": String(largeBytes.byteLength) },
          });
        },
      });
      bg.attach();

      const frameTab = harness.createTabChrome({ id: 1, url: `${frameOrigin}/` });
      frameTab.runtime.sendMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        type: "FRAME_BRIDGE_DISPATCH",
        requestId: "req-serial-big",
        bridgeToken: VALID_BRIDGE_TOKEN,
        payload,
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(harness.createdTabs.length, 3);

      const donePromises = harness.createdTabs.map((tab) => new Promise<void>((resolve) => {
        const port = harness
          .createTabChrome({ id: tab.id, url: tab.url })
          .runtime.connect({ name: adapters.MEDIA_STREAM_PORT_NAME });
        port.onMessage.addListener((raw) => {
          const msg = raw as { type?: string; kind?: string; seq?: number };
          if (msg.type === "MEDIA_CHUNK" && typeof msg.seq === "number") {
            port.postMessage({ type: "MEDIA_CHUNK_ACK", kind: msg.kind, seq: msg.seq });
          } else if (msg.type === "MEDIA_STREAM_DONE") {
            port.postMessage({ type: "ADAPTER_RESULT", status: "prefilled", note: "ok" });
            resolve();
          }
        });
        port.postMessage({ type: "CREATOR_TAB_READY", url: tab.url, isLoginRedirect: false });
      }));

      await Promise.all(donePromises);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(peakConcurrentFetches, 1, "超过 512 MiB 的大视频必须严格单标签页串行传输");
      const popup = await bg.getPopupState();
      assert.deepEqual(
        popup.dispatches[0]?.targets.map((t) => t.status),
        ["prefilled", "prefilled", "prefilled"],
      );

      // 3. 验证带权信号量严格 FIFO 防饿死，且取消队头高权重等待者会立即唤醒队尾小权重等待者
      const sem = (bg._state as unknown as {
        streamSemaphore: {
          getActiveCount(): number;
          isSaturated(weight?: number): boolean;
          acquire(weight?: number): { promise: Promise<() => void>; cancel(reason?: string): void };
        };
      }).streamSemaphore;
      const releaseFirst = await sem.acquire(1).promise;
      assert.equal(sem.getActiveCount(), 1);
      assert.equal(sem.isSaturated(2), true);
      assert.equal(sem.isSaturated(1), false);

      const bigWaiter = sem.acquire(2);
      const smallWaiter = sem.acquire(1);
      let smallGranted = false;
      const smallPromise = smallWaiter.promise.then((rel) => {
        smallGranted = true;
        return rel;
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(smallGranted, false, "队头高权重等待期间，后续小权重不得插队饿死大视频");

      bigWaiter.cancel("取消大视频排队");
      await assert.rejects(bigWaiter.promise, /取消大视频排队/);
      const releaseSmall = await smallPromise;
      assert.equal(smallGranted, true, "队头高权重取消后必须立即唤醒满足剩余槽位的小权重等待者");
      assert.equal(sem.getActiveCount(), 2);
      releaseFirst();
      releaseSmall();
      assert.equal(sem.getActiveCount(), 0);
    }
  });

  it("Batch 3：customPoster=false 跳过封面与 auto_submit、60m TTL、多平台单次拉取缓存与关页票据回执兜底", async () => {
    const frameOrigin = "https://video.wangjinkun333.me";

    // 1) 60m ticketExpiresAt（>128 MiB 大视频）通过权威分发校验
    {
      const nowMs = Date.now();
      const ticket = makeTicket("b3_60m_ttl");
      const envelope = {
        dispatchId: "disp-b3-60m",
        bridgeToken: VALID_BRIDGE_TOKEN,
        frameTabId: 1,
        frameOrigin,
        videoUrl: makeVideoTicketUrl(frameOrigin, ticket),
        videoTicket: ticket,
      };
      const serverDispatch = {
        dispatch: {
          dispatchId: "disp-b3-60m",
          mode: "prefill_review",
          scheduledPublishAt: null,
          videoUrl: makeVideoTicketUrl(frameOrigin, ticket),
          videoFileName: "big-200m.mp4",
          mimeType: "video/mp4",
          sizeBytes: 200 * 1024 * 1024,
          ticketExpiresAt: new Date(nowMs + 60 * 60 * 1000).toISOString(),
          targets: [
            {
              ...makeTarget("douyin", { posterUrl: makePosterTicketUrl(frameOrigin, makeTicket("b3_60m_p")) }),
              customPoster: false,
            },
          ],
        },
      };
      const res = backgroundModule.validateAuthoritativeServerDispatch(serverDispatch.dispatch, envelope, {
        maxVideoBytes: adapters.MAX_VIDEO_STREAM_BYTES,
        nowMs,
      });
      assert.equal(res.ok, true);
      assert.ok(res.normalized && res.normalized.expiresAtMs - nowMs >= 59 * 60 * 1000);
      assert.equal((res.normalized?.targets[0] as { customPoster?: boolean }).customPoster, false);
    }

    // 2) customPoster=false：跳过 /poster 拉取，hasPoster=false，无封面 input 时 auto_submit 仍成功 submitted
    //    同时验证多平台（douyin + bilibili，<=128 MiB）共享单次 /video 拉取缓存并在终态释放
    {
      const harness = createMockChromeHarness();
      const ticket = makeTicket("b3_cache_cover");
      const posterTicketD = makeTicket("b3_poster_d");
      const posterTicketB = makeTicket("b3_poster_b");
      const sampleVideo = new Uint8Array(4096);
      for (let i = 0; i < sampleVideo.length; i++) sampleVideo[i] = (i * 17) & 0xff;

      let videoFetchCount = 0;
      let posterFetchCount = 0;

      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-b3-cache",
        mode: "prefill_review",
        scheduledPublishAt: null,
        videoUrl: makeVideoTicketUrl(frameOrigin, ticket),
        videoFileName: "multi.mp4",
        mimeType: "video/mp4",
        sizeBytes: sampleVideo.byteLength,
        targets: [
          makeTarget("douyin", { posterUrl: makePosterTicketUrl(frameOrigin, posterTicketD) }),
          makeTarget("bilibili", { posterUrl: makePosterTicketUrl(frameOrigin, posterTicketB) }),
        ],
      };

      const serverResp = makeServerDispatchResponse(payload);
      (serverResp.dispatch.targets as Array<Record<string, unknown>>).forEach((t) => {
        t.customPoster = false;
      });

      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        maxRawChunkBytes: 1024,
        fetchImpl: async (url) => {
          if (url === makeDispatchTicketUrl(frameOrigin, ticket)) {
            return new Response(JSON.stringify(serverResp), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (url === payload.videoUrl) {
            videoFetchCount += 1;
            return new Response(sampleVideo, {
              status: 200,
              headers: { "content-type": "video/mp4", "content-length": String(sampleVideo.byteLength) },
            });
          }
          if (url.endsWith("/poster")) {
            posterFetchCount += 1;
            return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
              status: 200,
              headers: { "content-type": "image/jpeg" },
            });
          }
          throw new Error(`unexpected fetch: ${url}`);
        },
      });
      bg.attach();

      const frameTab = harness.createTabChrome({ id: 1, url: `${frameOrigin}/` });
      frameTab.runtime.sendMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        type: "FRAME_BRIDGE_DISPATCH",
        requestId: "req-b3-cache",
        bridgeToken: VALID_BRIDGE_TOKEN,
        payload,
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(harness.createdTabs.length, 2);

      const seenHasPoster: boolean[] = [];
      const donePromises = harness.createdTabs.map((tab) => new Promise<void>((resolve) => {
        const port = harness
          .createTabChrome({ id: tab.id, url: tab.url })
          .runtime.connect({ name: adapters.MEDIA_STREAM_PORT_NAME });
        port.onMessage.addListener((raw) => {
          const msg = raw as { type?: string; kind?: string; seq?: number; target?: { hasPoster?: boolean } };
          if (msg.type === "TASK_ASSIGNED") {
            seenHasPoster.push(Boolean(msg.target?.hasPoster));
          } else if (msg.type === "MEDIA_CHUNK" && typeof msg.seq === "number") {
            port.postMessage({ type: "MEDIA_CHUNK_ACK", kind: msg.kind, seq: msg.seq });
          } else if (msg.type === "MEDIA_STREAM_DONE") {
            port.postMessage({ type: "ADAPTER_RESULT", status: "prefilled", note: "ok" });
            resolve();
          }
        });
        port.postMessage({ type: "CREATOR_TAB_READY", url: tab.url, isLoginRedirect: false });
      }));

      await Promise.all(donePromises);
      await new Promise((r) => setTimeout(r, 20));

      assert.equal(videoFetchCount, 1, "同批多平台 <=128 MiB 分发应只拉取 1 次视频流");
      assert.equal(posterFetchCount, 0, "customPoster=false 时不得拉取 /poster");
      assert.deepEqual(seenHasPoster, [false, false]);

      // 验证适配器在 hasPoster=false（posterExpected=false）且页面无封面 input 时，auto_submit 仍可成功 submitted
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <input type="file" accept="video/*" />
          <input data-testid="douyin-title-input" />
          <div data-testid="douyin-desc-editor" contenteditable="true"></div>
          <div data-testid="upload-complete">上传成功</div>
          <button type="button">发布</button>
        </body></html>`,
        { url: "https://creator.douyin.com/creator-micro/content/upload" },
      );
      const submitBtn = dom.window.document.querySelector("button")!;
      submitBtn.addEventListener("click", () => { submitBtn.disabled = true; });
      const videoFile = new dom.window.File([sampleVideo], "multi.mp4", { type: "video/mp4" });
      const res = await adapters.runPlatformAdapter({
        doc: dom.window.document,
        win: dom.window,
        mode: "auto_submit",
        scheduledPublishAt: null,
        target: { ...makeTarget("douyin", { posterUrl: "" }), hasPoster: false },
        videoFile,
        posterFile: null,
        posterExpected: false,
        options: { uploadInputTimeoutMs: 500, fieldTimeoutMs: 500, submitReadyTimeoutMs: 500, postSubmitWaitMs: 200, pollIntervalMs: 10 },
      });
      assert.equal(res.status, "submitted");
    }

    // 3) 工作台标签页关闭（tabs.sendMessage 抛错）时，终态自动通过 POST /tickets/:ticket/receipts 回写
    {
      const harness = createMockChromeHarness();
      const ticket = makeTicket("b3_closed_tab");
      const sampleVideo = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-b3-closed",
        mode: "prefill_review",
        scheduledPublishAt: null,
        videoUrl: makeVideoTicketUrl(frameOrigin, ticket),
        videoFileName: "closed.mp4",
        mimeType: "video/mp4",
        sizeBytes: sampleVideo.byteLength,
        targets: [makeTarget("douyin", { posterUrl: "" })],
      };

      const fallbackCalls: Array<{ url: string; method?: string; headers?: Record<string, string>; body?: string; credentials?: string }> = [];
      let simulateClosedFrameTab = false;
      const origSendMessage = harness.backgroundChrome.tabs.sendMessage;
      harness.backgroundChrome.tabs.sendMessage = ((tabId: number, msg: unknown, opts?: unknown, cb?: () => void) => {
        if (simulateClosedFrameTab) {
          throw new Error("No tab with id: 1");
        }
        return origSendMessage(tabId, msg, opts as { frameId?: number }, cb);
      }) as typeof origSendMessage;

      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        fetchImpl: async (url, init) => {
          if (url === makeDispatchTicketUrl(frameOrigin, ticket)) {
            return new Response(JSON.stringify(makeServerDispatchResponse(payload)), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (url === payload.videoUrl) {
            return new Response(sampleVideo, {
              status: 200,
              headers: { "content-type": "video/mp4", "content-length": String(sampleVideo.byteLength) },
            });
          }
          if (url.endsWith("/receipts")) {
            fallbackCalls.push({
              url,
              method: init?.method,
              headers: init?.headers as Record<string, string>,
              body: typeof init?.body === "string" ? init.body : undefined,
              credentials: init?.credentials,
            });
            return new Response(JSON.stringify(makeServerDispatchResponse(payload).dispatch), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          throw new Error(`unexpected fetch: ${url}`);
        },
      });
      bg.attach();

      const frameTab = harness.createTabChrome({ id: 1, url: `${frameOrigin}/` });
      frameTab.runtime.sendMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        type: "FRAME_BRIDGE_DISPATCH",
        requestId: "req-b3-closed",
        bridgeToken: VALID_BRIDGE_TOKEN,
        payload,
      });
      await new Promise((r) => setTimeout(r, 30));
      const creatorTab = harness.createdTabs[0]!;
      simulateClosedFrameTab = true;

      const port = harness
        .createTabChrome({ id: creatorTab.id, url: creatorTab.url })
        .runtime.connect({ name: adapters.MEDIA_STREAM_PORT_NAME });
      await new Promise<void>((resolve) => {
        port.onMessage.addListener((raw) => {
          const msg = raw as { type?: string; kind?: string; seq?: number };
          if (msg.type === "MEDIA_CHUNK" && typeof msg.seq === "number") {
            port.postMessage({ type: "MEDIA_CHUNK_ACK", kind: msg.kind, seq: msg.seq });
          } else if (msg.type === "MEDIA_STREAM_DONE") {
            port.postMessage({ type: "ADAPTER_RESULT", status: "prefilled", note: "关闭标签后兜底直写" });
            resolve();
          }
        });
        port.postMessage({ type: "CREATOR_TAB_READY", url: creatorTab.url, isLoginRedirect: false });
      });
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(fallbackCalls.length, 1, "工作台关闭后终态必须触发 1 次 /tickets/:ticket/receipts 直写兜底");
      assert.equal(fallbackCalls[0]?.url, `${frameOrigin}/api/agent/v1/social-publish/tickets/${ticket}/receipts`);
      assert.equal(fallbackCalls[0]?.method, "POST");
      assert.equal(fallbackCalls[0]?.credentials, "omit");
      assert.equal(fallbackCalls[0]?.headers?.["X-Video-Factory-Request"], "studio");
      const parsedBody = JSON.parse(fallbackCalls[0]?.body ?? "{}") as { platform?: string; status?: string; note?: string };
      assert.equal(parsedBody.platform, "douyin");
      assert.equal(parsedBody.status, "prefilled");
      assert.equal(parsedBody.note, "关闭标签后兜底直写");
    }
  });

  it("Stage 1：独立创作者 optional_host_permissions 手势授权（confirm.html 三场景 + popup 管理 + onStartup 自愈 + 严禁混入 content-frame.js）", async () => {
    const confirmHtml = await readFile(path.join(extDir, "confirm.html"), "utf8");
    const popupHtml = await readFile(path.join(extDir, "popup.html"), "utf8");
    const frameOrigin = "http://127.0.0.1:4317";
    const sampleVideo = makeDeterministicBytes(4096);

    // 1. 职责隔离红线：registerCustomWorkbenchOrigin 必须拒绝全部 12 平台（含新增多子域）创作者域名，绝不将 content-frame.js 注入创作者页
    {
      const harness = createMockChromeHarness();
      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        fetchImpl: async () => new Response("not found", { status: 404 }),
      });
      bg.attach();

      for (const platform of ALL_DOMESTIC_PLATFORM_ORDER) {
        for (const creatorOrigin of DOMESTIC_PLATFORM_SPECS[platform].creatorOrigins) {
          const res = await bg.registerCustomWorkbenchOrigin(creatorOrigin);
          assert.equal(res.ok, false, `registerCustomWorkbenchOrigin 必须拒绝创作者域名 ${creatorOrigin}`);
        }
      }
      assert.equal(harness.registeredScripts.size, 0);

      // 未获浏览器 host permission 前，registerOptionalCreatorOrigins 必须 fail-closed 拒绝挂载
      const unauthReg = await bg.registerOptionalCreatorOrigins(["toutiao", "alipay_life"]);
      assert.equal(unauthReg.ok, false);
      assert.deepEqual(unauthReg.missingPlatforms, ["toutiao", "alipay_life"]);
      assert.equal(harness.registeredScripts.size, 0);

      // 授予权限后，registerOptionalCreatorOrigins 仅挂载 ["adapters.js", "content-creators.js"]（allFrames:true, persistAcrossSessions:true, document_idle）
      for (const pattern of [
        "https://mp.toutiao.com/*",
        "https://s.alipay.com/*",
        "https://c.alipay.com/*",
        "https://b.alipay.com/*",
      ]) {
        harness.grantedOriginPatterns.add(pattern);
      }
      const authReg = await bg.registerOptionalCreatorOrigins(["toutiao", "alipay_life"]);
      assert.equal(authReg.ok, true);
      assert.equal(harness.registeredScripts.size, 4);
      for (const script of harness.registeredScripts.values()) {
        assert.match(script.id, /^frame-cn-creator-/);
        assert.deepEqual(script.js, ["adapters.js", "content-creators.js"]);
        assert.equal(script.js.includes("content-frame.js"), false, "严禁在创作者域名挂载 content-frame.js");
        assert.equal(script.persistAcrossSessions, true);
        assert.equal(script.allFrames, true);
        assert.equal(script.runAt, "document_idle");
      }

      // 模拟浏览器重启清空内存注册表 -> onStartup / onInstalled 自动自愈重注册所有已获授权的创作者域名
      harness.registeredScripts.clear();
      harness.triggerStartup();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(harness.registeredScripts.size, 4);
    }

    // 2. 场景 ①：prefill_review 模式下包含未授权扩展平台（toutiao + alipay_life）-> 自动弹出 confirm.html -> 按钮点击手势触发 permissions.request -> 注册脚本 -> 开页预填
    {
      const harness = createMockChromeHarness();
      const ticket = makeTicket("s1_perm_only");
      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-s1-perm-only",
        mode: "prefill_review",
        scheduledPublishAt: null,
        videoUrl: makeVideoTicketUrl(frameOrigin, ticket),
        videoFileName: "perm-only.mp4",
        mimeType: "video/mp4",
        sizeBytes: sampleVideo.byteLength,
        targets: [
          makeTarget("toutiao", { posterUrl: "" }),
          makeTarget("alipay_life", { posterUrl: "" }),
        ],
      };

      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        fetchImpl: async (url) => {
          if (url === makeDispatchTicketUrl(frameOrigin, ticket)) {
            return new Response(JSON.stringify(makeServerDispatchResponse(payload)), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (url === payload.videoUrl) {
            return new Response(sampleVideo, { status: 200, headers: { "content-type": "video/mp4" } });
          }
          return new Response("not found", { status: 404 });
        },
      });
      bg.attach();

      let ack: Record<string, unknown> | null = null;
      harness.createTabChrome({ id: 1, url: `${frameOrigin}/` }).runtime.sendMessage(
        {
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          type: "FRAME_BRIDGE_DISPATCH",
          requestId: "req-s1-perm-only",
          bridgeToken: VALID_BRIDGE_TOKEN,
          payload,
        },
        (res) => { ack = res as Record<string, unknown>; },
      );
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(ack?.ok, true);
      assert.equal(ack?.awaitingConfirmation, true);
      assert.equal(ack?.awaitingPermissions, true);
      assert.equal(harness.createdTabs.length, 0, "未完成新创作者域名手势授权前绝不能打开标签页");
      assert.equal(harness.createdWindows.length, 1);

      const confirmWin = harness.createdWindows[0]!;
      const confirmDom = new JSDOM(confirmHtml, { url: confirmWin.url });
      const initRes = await confirmModule.initConfirmDialog({
        doc: confirmDom.window.document,
        win: confirmDom.window as unknown as Window,
        chromeApi: harness.createConfirmChrome(confirmWin.url),
      });
      assert.equal(initRes.ok, true);

      const authPrefillBtn = confirmDom.window.document.getElementById("btn-authorize-prefill") as HTMLButtonElement;
      const approveAutoBtn = confirmDom.window.document.getElementById("btn-approve-auto-submit") as HTMLButtonElement;
      assert.equal(authPrefillBtn.hidden, false);
      assert.equal(authPrefillBtn.disabled, false);
      assert.equal(approveAutoBtn.hidden, true, "prefill_review 域名授权窗不得暴露自动发布按钮");
      assert.match(confirmDom.window.document.getElementById("confirm-permissions-list")!.textContent ?? "", /s\.alipay\.com/);

      // 用户点击「授权域名并开始预填」-> 同步触发 chrome.permissions.request -> 注册创作者脚本 -> 打开 2 个创作者标签页
      authPrefillBtn.click();
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(harness.permissionRequestCalls.length, 1);
      assert.deepEqual(
        [...harness.permissionRequestCalls[0]!].sort(),
        [
          "https://b.alipay.com/*",
          "https://c.alipay.com/*",
          "https://mp.toutiao.com/*",
          "https://s.alipay.com/*",
        ],
      );
      assert.equal(harness.registeredScripts.size, 4);
      for (const s of harness.registeredScripts.values()) {
        assert.deepEqual(s.js, ["adapters.js", "content-creators.js"]);
      }
      assert.equal(harness.createdTabs.length, 2);
    }

    // 3. 浏览器权限弹窗被用户拒绝时（permission_denied）-> fail-closed 取消并通过票据回执诚实回写 failed，绝不静默卡死
    {
      const harness = createMockChromeHarness();
      harness.setPermissionRequestAllowed(false);
      const ticket = makeTicket("s1_perm_denied");
      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-s1-perm-denied",
        mode: "prefill_review",
        scheduledPublishAt: null,
        videoUrl: makeVideoTicketUrl(frameOrigin, ticket),
        videoFileName: "denied.mp4",
        mimeType: "video/mp4",
        sizeBytes: sampleVideo.byteLength,
        targets: [makeTarget("baijiahao", { posterUrl: "" })],
      };

      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        fetchImpl: async (url) => {
          if (url === makeDispatchTicketUrl(frameOrigin, ticket)) {
            return new Response(JSON.stringify(makeServerDispatchResponse(payload)), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response("not found", { status: 404 });
        },
      });
      bg.attach();

      const progressNotes: Array<{ status?: string; note?: string }> = [];
      const frameTab = harness.createTabChrome({ id: 1, url: `${frameOrigin}/` });
      frameTab.runtime.onMessage.addListener((m) => {
        progressNotes.push(m as { status?: string; note?: string });
      });
      frameTab.runtime.sendMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        type: "FRAME_BRIDGE_DISPATCH",
        requestId: "req-s1-denied",
        bridgeToken: VALID_BRIDGE_TOKEN,
        payload,
      });
      await new Promise((r) => setTimeout(r, 25));
      const confirmWin = harness.createdWindows[0]!;
      const confirmDom = new JSDOM(confirmHtml, { url: confirmWin.url });
      await confirmModule.initConfirmDialog({
        doc: confirmDom.window.document,
        win: confirmDom.window as unknown as Window,
        chromeApi: harness.createConfirmChrome(confirmWin.url),
      });

      (confirmDom.window.document.getElementById("btn-authorize-prefill") as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(harness.createdTabs.length, 0);
      assert.equal(harness.registeredScripts.size, 0);
      const state = await bg.getPopupState();
      assert.equal(state.dispatches[0]?.confirmationState, "cancelled");
      assert.equal(state.dispatches[0]?.targets[0]?.status, "failed");
      assert.equal(progressNotes.some((p) => p.status === "failed"), true);
    }

    // 4. 场景 ②（auto_submit + 未授权新域名组合确认）与 popup.html 扩展平台一键授权/撤销管理
    {
      const harness = createMockChromeHarness();
      const ticket = makeTicket("s1_perm_autosub");
      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-s1-perm-autosub",
        mode: "auto_submit",
        scheduledPublishAt: null,
        videoUrl: makeVideoTicketUrl(frameOrigin, ticket),
        videoFileName: "combo.mp4",
        mimeType: "video/mp4",
        sizeBytes: sampleVideo.byteLength,
        targets: [makeTarget("ixigua", { posterUrl: "" })],
      };

      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        fetchImpl: async (url) => {
          if (url === makeDispatchTicketUrl(frameOrigin, ticket)) {
            return new Response(JSON.stringify(makeServerDispatchResponse(payload)), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (url === payload.videoUrl) {
            return new Response(sampleVideo, { status: 200, headers: { "content-type": "video/mp4" } });
          }
          return new Response("not found", { status: 404 });
        },
      });
      bg.attach();

      harness.createTabChrome({ id: 1, url: `${frameOrigin}/` }).runtime.sendMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        type: "FRAME_BRIDGE_DISPATCH",
        requestId: "req-s1-combo",
        bridgeToken: VALID_BRIDGE_TOKEN,
        payload,
      });
      await new Promise((r) => setTimeout(r, 25));
      const confirmWin = harness.createdWindows[0]!;
      const confirmDom = new JSDOM(confirmHtml, { url: confirmWin.url });
      await confirmModule.initConfirmDialog({
        doc: confirmDom.window.document,
        win: confirmDom.window as unknown as Window,
        chromeApi: harness.createConfirmChrome(confirmWin.url),
      });

      const downgradeBtn = confirmDom.window.document.getElementById("btn-downgrade-prefill") as HTMLButtonElement;
      assert.match(downgradeBtn.textContent ?? "", /授权域名并改为仅预填/);
      downgradeBtn.click();
      await new Promise((r) => setTimeout(r, 35));
      assert.equal(harness.grantedOriginPatterns.has("https://studio.ixigua.com/*"), true);
      assert.equal(harness.createdTabs.length, 1);
      assert.equal((await bg.getPopupState()).dispatches[0]?.mode, "prefill_review");

      // 验证 popup.html 创作者权限管理面板：查看已授权 1/9、单平台授权企鹅号、撤销西瓜视频、一键授权全部剩余平台（含知乎专栏与百度文库）
      const popupDom = new JSDOM(popupHtml);
      const popupChrome = harness.createPopupChrome();
      await popupModule.initPopup({ doc: popupDom.window.document, chromeApi: popupChrome });
      assert.match(
        popupDom.window.document.getElementById("creator-permissions-panel")!.textContent ?? "",
        /扩展 1\/17 已授权/,
      );

      const authPenguinBtn = popupDom.window.document.querySelector('[data-authorize-creator="penguin"]') as HTMLButtonElement;
      assert.ok(authPenguinBtn);
      authPenguinBtn.click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(harness.grantedOriginPatterns.has("https://om.qq.com/*"), true);
      assert.ok(harness.registeredScripts.has(backgroundModule.creatorScriptIdForOrigin("https://om.qq.com")));

      const revokeIxiguaBtn = popupDom.window.document.querySelector('[data-revoke-creator="ixigua"]') as HTMLButtonElement;
      assert.ok(revokeIxiguaBtn);
      revokeIxiguaBtn.click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(harness.grantedOriginPatterns.has("https://studio.ixigua.com/*"), false);
      assert.equal(harness.registeredScripts.has(backgroundModule.creatorScriptIdForOrigin("https://studio.ixigua.com")), false);

      const authAllBtn = popupDom.window.document.getElementById("authorize-all-creators-btn") as HTMLButtonElement;
      assert.ok(authAllBtn);
      authAllBtn.click();
      await new Promise((r) => setTimeout(r, 35));
      assert.match(
        popupDom.window.document.getElementById("creator-permissions-panel")!.textContent ?? "",
        /扩展 17\/17 已授权/,
      );
    }
  });

  it("Stage 1：通用多资产票据流（dispatchTicketUrl + /asset + assets[]）、12 平台容量与多子域（s/c/b.alipay.com 等）校验", async () => {
    const frameOrigin = "https://video.wangjinkun333.me";
    const videoBytes = makeDeterministicBytes(18_432);
    const posterBytes = makeDeterministicBytes(2_048);
    const lrcBytes = new TextEncoder().encode("[00:00.00]帧间原创音乐无损歌词测试\n[00:05.20]第二句歌词");

    // 1. 放宽 targets.length 至 1..25（全量 12 平台一次性校验通过，26 个平台被拒绝）
    {
      const nowMs = Date.now();
      const dispTicket = makeTicket("s1_12targets_disp");
      const vidAssetTicket = makeTicket("s1_12targets_vid");
      const dispUrl = makeDispatchTicketUrl(frameOrigin, dispTicket);
      const vidAssetUrl = `${frameOrigin}/api/agent/v1/social-publish/tickets/${vidAssetTicket}/asset`;
      const all12Targets = DOMESTIC_PLATFORM_ORDER.map((p) => makeTarget(p, { posterUrl: "" }));
      const envelope = {
        dispatchId: "disp-all-12",
        bridgeToken: VALID_BRIDGE_TOKEN,
        frameTabId: 1,
        frameOrigin,
        videoUrl: vidAssetUrl,
        videoTicket: vidAssetTicket,
        dispatchTicketUrl: dispUrl,
        dispatchTicket: dispTicket,
        receiptsTicketUrl: `${frameOrigin}/api/agent/v1/social-publish/tickets/${dispTicket}/receipts`,
      };
      const valid12 = backgroundModule.validateAuthoritativeServerDispatch(
        {
          dispatchId: "disp-all-12",
          modality: "video",
          mode: "prefill_review",
          scheduledPublishAt: null,
          videoUrl: vidAssetUrl,
          dispatchTicketUrl: dispUrl,
          receiptsTicketUrl: envelope.receiptsTicketUrl,
          videoFileName: "all12.mp4",
          mimeType: "video/mp4",
          sizeBytes: videoBytes.byteLength,
          ticketExpiresAt: new Date(nowMs + 15 * 60 * 1000).toISOString(),
          targets: all12Targets,
        },
        envelope,
        { nowMs },
      );
      assert.equal(valid12.ok, true, valid12.error);
      assert.equal(valid12.normalized?.targets.length, DOMESTIC_PLATFORM_ORDER.length);

      // 超过 25 个目标平台必须被拦截
      const over25 = Array.from({ length: 26 }, (_, idx) => ({
        ...makeTarget("douyin", { posterUrl: "" }),
        platform: `p_${idx}`,
      }));
      const invalid26 = backgroundModule.validateAuthoritativeServerDispatch(
        {
          dispatchId: "disp-all-12",
          mode: "prefill_review",
          scheduledPublishAt: null,
          videoUrl: vidAssetUrl,
          videoFileName: "all12.mp4",
          mimeType: "video/mp4",
          sizeBytes: videoBytes.byteLength,
          ticketExpiresAt: new Date(nowMs + 15 * 60 * 1000).toISOString(),
          targets: over25,
        },
        envelope,
        { nowMs },
      );
      assert.equal(invalid26.ok, false);
      assert.match(invalid26.error ?? "", /1–25/);
    }

    // 2. dispatchTicketUrl 优先回源 + /asset 多资产流（video:0 + poster:alipay_life + lyrics:lrc）+ s.alipay.com 跳转 c.alipay.com 多子域放行
    {
      const harness = createMockChromeHarness();
      for (const pattern of ["https://s.alipay.com/*", "https://c.alipay.com/*", "https://b.alipay.com/*"]) {
        harness.grantedOriginPatterns.add(pattern);
      }

      const dispatchTicket = makeTicket("s1_root_dispatch");
      const legacyVideoTicket = makeTicket("s1_legacy_video");
      const assetVideoTicket = makeTicket("s1_asset_video");
      const assetPosterTicket = makeTicket("s1_asset_poster");
      const assetLrcTicket = makeTicket("s1_asset_lrc");

      const dispatchTicketUrl = makeDispatchTicketUrl(frameOrigin, dispatchTicket);
      const receiptsTicketUrl = `${frameOrigin}/api/agent/v1/social-publish/tickets/${dispatchTicket}/receipts`;
      const assetVideoUrl = `${frameOrigin}/api/agent/v1/social-publish/tickets/${assetVideoTicket}/asset`;
      const assetPosterUrl = `${frameOrigin}/api/agent/v1/social-publish/tickets/${assetPosterTicket}/asset`;
      const assetLrcUrl = `${frameOrigin}/api/agent/v1/social-publish/tickets/${assetLrcTicket}/asset`;

      const assetsList: SocialPublishAsset[] = [
        {
          assetKey: "video:0",
          role: "video",
          ordinal: 0,
          url: assetVideoUrl,
          fileName: "alipay-music-mv.mp4",
          mimeType: "video/mp4",
          sizeBytes: videoBytes.byteLength,
        },
        {
          assetKey: "poster:alipay_life",
          role: "poster",
          ordinal: 0,
          url: assetPosterUrl,
          fileName: "alipay-cover.png",
          mimeType: "image/png",
          sizeBytes: posterBytes.byteLength,
        },
        {
          assetKey: "lyrics:lrc",
          role: "lyrics_lrc",
          ordinal: 1,
          url: assetLrcUrl,
          fileName: "song.lrc",
          mimeType: "text/plain",
          sizeBytes: lrcBytes.byteLength,
          caption: "双语滚动歌词",
        },
      ];

      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-s1-assets-alipay",
        modality: "video",
        mode: "prefill_review",
        scheduledPublishAt: null,
        videoUrl: makeVideoTicketUrl(frameOrigin, legacyVideoTicket),
        videoFileName: "legacy-name.mp4",
        mimeType: "video/mp4",
        sizeBytes: videoBytes.byteLength,
        dispatchTicketUrl,
        receiptsTicketUrl,
        assets: assetsList,
        targets: [
          makeTarget("alipay_life", {
            creatorUploadUrl: "https://s.alipay.com",
            title: "生活号音乐短片高保真预填实录",
            description: "测试从 s.alipay.com 跳转至 c.alipay.com 内容后台完成预填。",
            posterUrl: assetPosterUrl,
          }),
        ],
      };

      const fetchedUrls: string[] = [];
      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        maxRawChunkBytes: 4096,
        fetchImpl: async (url) => {
          fetchedUrls.push(url);
          if (url === dispatchTicketUrl) {
            return new Response(
              JSON.stringify(
                makeServerDispatchResponse(payload, {
                  modality: "video",
                  dispatchTicketUrl,
                  receiptsTicketUrl,
                  assets: assetsList,
                }),
              ),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url === assetVideoUrl) {
            return new Response(videoBytes, { status: 200, headers: { "content-type": "video/mp4" } });
          }
          if (url === assetPosterUrl) {
            return new Response(posterBytes, { status: 200, headers: { "content-type": "image/png" } });
          }
          if (url === assetLrcUrl) {
            return new Response(lrcBytes, { status: 200, headers: { "content-type": "text/plain" } });
          }
          return new Response("not found", { status: 404 });
        },
      });
      bg.attach();

      let ack: Record<string, unknown> | null = null;
      harness.createTabChrome({ id: 1, url: `${frameOrigin}/` }).runtime.sendMessage(
        {
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          type: "FRAME_BRIDGE_DISPATCH",
          requestId: "req-s1-assets",
          bridgeToken: VALID_BRIDGE_TOKEN,
          payload,
        },
        (res) => { ack = res as Record<string, unknown>; },
      );
      await new Promise((r) => setTimeout(r, 35));
      assert.equal(ack?.ok, true);
      assert.equal(fetchedUrls[0], dispatchTicketUrl, "应优先通过 dispatchTicketUrl 拉取权威分发单");
      assert.equal(harness.createdTabs.length, 1);

      const tab = harness.createdTabs[0]!;
      assert.equal(tab.url, "https://s.alipay.com/");

      // 模拟支付宝生活号从 s.alipay.com 自动跳转至内容子域 https://c.alipay.com/page/video-publish
      const redirectedAlipayUrl = "https://c.alipay.com/page/video-publish";
      const assembler = adapters.createMediaChunkAssembler();
      const port = harness
        .createTabChrome({ id: tab.id, url: redirectedAlipayUrl })
        .runtime.connect({ name: adapters.MEDIA_STREAM_PORT_NAME });

      let streamDoneMsg: { streamedAssetKeys?: string[]; posterStreamed?: boolean } | null = null;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("等待 /asset 多资产流超时")), 2000);
        port.onMessage.addListener((raw) => {
          const msg = raw as Record<string, unknown>;
          if (msg.type === "TASK_ABORTED") {
            clearTimeout(timer);
            reject(new Error(`c.alipay.com 多子域被误判中止: ${String(msg.reason)}`));
          } else if (msg.type === "MEDIA_CHUNK") {
            assembler.pushChunk(msg);
            port.postMessage({ type: "MEDIA_CHUNK_ACK", kind: msg.kind, seq: msg.seq });
          } else if (msg.type === "MEDIA_EOF") {
            assembler.finalize(msg);
          } else if (msg.type === "MEDIA_STREAM_DONE") {
            clearTimeout(timer);
            streamDoneMsg = msg as { streamedAssetKeys?: string[]; posterStreamed?: boolean };
            port.postMessage({ type: "ADAPTER_RESULT", status: "prefilled", note: "生活号预填完成" });
            resolve();
          }
        });
        port.postMessage({ type: "CREATOR_TAB_READY", url: redirectedAlipayUrl, isLoginRedirect: false });
      });
      await new Promise((r) => setTimeout(r, 25));

      assert.equal(streamDoneMsg?.posterStreamed, true);
      assert.deepEqual(streamDoneMsg?.streamedAssetKeys, ["video:0", "poster:alipay_life", "lyrics:lrc"]);
      assert.equal(fetchedUrls.includes(assetVideoUrl), true, "应通过 /tickets/:ticket/asset 拉取主视频流");
      assert.equal(fetchedUrls.includes(assetPosterUrl), true, "应通过 /tickets/:ticket/asset 拉取平台封面流");
      assert.equal(fetchedUrls.includes(assetLrcUrl), true, "应通过 /tickets/:ticket/asset 拉取附属资产流");

      // 验证 createMediaChunkAssembler 同时兼容旧 ("video" / "poster") 桶与新 assetKey 零拷贝访问
      const vByKind = assembler.getFile("video")!;
      const vByKey = assembler.getFile("video:0")!;
      assert.equal(vByKind, vByKey);
      assert.equal(vByKind.name, "alipay-music-mv.mp4");
      assert.equal(sha256Hex(new Uint8Array(await vByKind.arrayBuffer())), sha256Hex(videoBytes));

      const pByKind = assembler.getFile("poster")!;
      const pByKey = assembler.getFile("poster:alipay_life")!;
      assert.equal(pByKind, pByKey);
      assert.equal(sha256Hex(new Uint8Array(await pByKind.arrayBuffer())), sha256Hex(posterBytes));

      const lrcFile = assembler.getFile("lyrics:lrc")!;
      assert.equal(lrcFile.name, "song.lrc");
      assert.equal(await lrcFile.text(), "[00:00.00]帧间原创音乐无损歌词测试\n[00:05.20]第二句歌词");

      // 验证终态脱敏同时清除了 dispatchTicketUrl、receiptsTicketUrl 与全部 assets[*].url
      const storedLocal = harness.localStore.get(backgroundModule.RUNTIME_LOCAL_STORAGE_KEY) as {
        dispatches: Array<{
          dispatchId: string;
          dispatchTicketUrl: string;
          receiptsTicketUrl: string;
          assets: Array<{ url: string }>;
        }>;
      };
      const scrubbed = storedLocal.dispatches.find((d) => d.dispatchId === "disp-s1-assets-alipay")!;
      assert.equal(scrubbed.dispatchTicketUrl, "");
      assert.equal(scrubbed.receiptsTicketUrl, "");
      assert.equal(scrubbed.assets.every((a) => a.url === ""), true);

      // 验证跳转至支付宝登录域 auth.alipay.com 时必须立即拦截报未登录，不误放行
      assert.equal(adapters.isLikelyLoginUrl("https://auth.alipay.com/login/index.htm"), true);
    }
  });

  it("Stage 1：B站两级 Cascader 分区升级、百家号横竖双封面框消歧、大鱼号横竖分流及全部 7 大新增平台 DOM 预填与安全铁律", async () => {
    /** 构造带标准 ISO BMFF ftyp + moov -> trak -> tkhd 视频宽高头的最小 MP4 字节流。 */
    function makeMp4WithTkhd(width: number, height: number): Uint8Array<ArrayBuffer> {
      const buf = new Uint8Array(new ArrayBuffer(128));
      const view = new DataView(buf.buffer);
      const writeTag = (offset: number, tag: string) => {
        for (let i = 0; i < 4; i++) buf[offset + i] = tag.charCodeAt(i);
      };
      // ftyp (20 bytes)
      view.setUint32(0, 20, false);
      writeTag(4, "ftyp");
      writeTag(8, "isom");
      view.setUint32(12, 0x200, false);
      writeTag(16, "isom");
      // moov (108 bytes) -> trak (100 bytes) -> tkhd (92 bytes, v0)
      view.setUint32(20, 108, false);
      writeTag(24, "moov");
      view.setUint32(28, 100, false);
      writeTag(32, "trak");
      view.setUint32(36, 92, false);
      writeTag(40, "tkhd");
      view.setUint32(44, 0x00000003, false); // version=0, flags=3
      view.setUint32(84, 0x00010000, false); // matrix a = 1.0
      view.setUint32(100, 0x00010000, false); // matrix d = 1.0
      view.setUint32(116, 0x40000000, false); // matrix w = 1.0
      view.setUint32(120, (width << 16) >>> 0, false);
      view.setUint32(124, (height << 16) >>> 0, false);
      return buf;
    }

    const landscapeMp4Bytes = makeMp4WithTkhd(1920, 1080);
    const portraitMp4Bytes = makeMp4WithTkhd(1080, 1920);
    assert.deepEqual(adapters.parseMp4DimensionsFromBytes(landscapeMp4Bytes), { width: 1920, height: 1080 });
    assert.deepEqual(adapters.parseMp4DimensionsFromBytes(portraitMp4Bytes), { width: 1080, height: 1920 });

    // 1. B站两级浮层 Cascader（点击分区选择器 -> 一级分区「音乐 / 知识」 -> 二级叶子分区「原创音乐 28 / 科学科普 201」）及改版降级不阻断预填
    {
      for (const testCase of [
        { tid: 28, expectedPrimary: "音乐", expectedLeaf: "原创音乐" },
        { tid: 130, expectedPrimary: "音乐", expectedLeaf: "音乐综合" },
        { tid: 201, expectedPrimary: "知识", expectedLeaf: "科学科普" },
      ]) {
        const dom = new JSDOM(
          `<!doctype html><html><body>
            <input type="file" accept="video/*" />
            <label><input type="radio" name="copyright" value="1" />自制</label>
            <div class="video-type-select"><div id="bili-trigger" class="select-controller">请选择分区</div></div>
            <div id="cascader-popup" style="display:none">
              <ul class="cascader-menu" data-testid="bili-cascader-l1">
                <li class="drop-cascader-pre-item" data-cat="生活"><span class="item-main">生活</span></li>
                <li class="drop-cascader-pre-item" data-cat="知识"><span class="item-main">知识</span></li>
                <li class="drop-cascader-pre-item" data-cat="音乐"><span class="item-main">音乐</span></li>
              </ul>
              <ul id="l2-panel" class="cascader-sub-menu" data-testid="bili-cascader-l2"></ul>
            </div>
            <input id="bili-title" type="text" maxlength="80" placeholder="请输入稿件标题" />
            <div class="tag-input-wrp"><input id="bili-tag" type="text" placeholder="按回车键Enter创建标签" /></div>
            <textarea id="bili-desc" placeholder="填写更全面的相关信息"></textarea>
            <button id="bili-submit" type="button">立即投稿</button>
          </body></html>`,
          { url: DOMESTIC_PLATFORM_SPECS.bilibili.creatorUploadUrl },
        );
        const doc = dom.window.document;
        let selectedPrimary = "";
        let selectedLeaf = "";

        doc.getElementById("bili-trigger")!.addEventListener("click", () => {
          (doc.getElementById("cascader-popup") as HTMLElement).style.display = "block";
        });
        const l2Map: Record<string, string[]> = {
          生活: ["日常", "搞笑", "出行"],
          知识: ["科学科普", "人文历史", "财经商业"],
          音乐: ["原创音乐", "翻唱", "演奏", "MV", "音乐综合"],
        };
        for (const item of Array.from(doc.querySelectorAll(".drop-cascader-pre-item"))) {
          item.addEventListener("click", () => {
            selectedPrimary = item.getAttribute("data-cat") || "";
            const l2 = doc.getElementById("l2-panel")!;
            l2.innerHTML = (l2Map[selectedPrimary] ?? [])
              .map((leaf) => `<li class="drop-cascader-list-item"><p class="item-main">${leaf}</p><p class="item-sub">分区说明</p></li>`)
              .join("");
            for (const leafNode of Array.from(l2.querySelectorAll(".drop-cascader-list-item"))) {
              leafNode.addEventListener("click", () => {
                selectedLeaf = leafNode.querySelector(".item-main")!.textContent || "";
                doc.getElementById("bili-trigger")!.textContent = `${selectedPrimary} · ${selectedLeaf}`;
              });
            }
          });
        }
        const submitBtn = doc.getElementById("bili-submit") as HTMLButtonElement;
        submitBtn.addEventListener("click", () => { submitBtn.disabled = true; });

        const res = await adapters.runPlatformAdapter({
          doc,
          win: dom.window as unknown as Window & typeof globalThis,
          videoFile: new dom.window.File([landscapeMp4Bytes], "hires-music.mp4", { type: "video/mp4" }),
          target: makeTarget("bilibili", { bilibiliTid: testCase.tid, posterUrl: "" }),
          mode: "auto_submit",
          scheduledPublishAt: null,
          options: FAST_ADAPTER_OPTS,
        });

        assert.equal(selectedPrimary, testCase.expectedPrimary);
        assert.equal(selectedLeaf, testCase.expectedLeaf);
        assert.equal(res.status, "submitted");
      }

      // prefill_review 下即使 B站分区浮层改版未命中叶子节点，也绝不阻断视频、标题、简介与标签预填
      const revampedDom = new JSDOM(
        `<!doctype html><html><body>
          <input id="bili-v" type="file" accept="video/*" />
          <input id="bili-t" type="text" maxlength="80" placeholder="请输入稿件标题" />
          <input id="bili-tag" type="text" placeholder="按回车键Enter创建标签" />
          <textarea id="bili-d" placeholder="填写更全面的相关信息"></textarea>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.bilibili.creatorUploadUrl },
      );
      const createdTags: string[] = [];
      const tagEl = revampedDom.window.document.getElementById("bili-tag") as HTMLInputElement;
      tagEl.addEventListener("keydown", (e) => {
        if ((e as KeyboardEvent).key === "Enter" && tagEl.value) {
          createdTags.push(tagEl.value);
          tagEl.value = "";
        }
      });
      const revRes = await adapters.runPlatformAdapter({
        doc: revampedDom.window.document,
        win: revampedDom.window as unknown as Window & typeof globalThis,
        videoFile: new revampedDom.window.File([landscapeMp4Bytes], "revamped.mp4", { type: "video/mp4" }),
        target: makeTarget("bilibili", { title: "Hi-Res 无损音乐歌词视频", tags: ["原创音乐", "HiRes"], bilibiliTid: 28, posterUrl: "" }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(revRes.status, "prefilled");
      assert.equal((revampedDom.window.document.getElementById("bili-t") as HTMLInputElement).value, "Hi-Res 无损音乐歌词视频");
      assert.deepEqual(createdTags, ["原创音乐", "HiRes"]);
    }

    // 2. 百家号（baijiahao）横竖双封面框精准消歧：故意将「竖版封面 9:16」放在 DOM 第一个位置，验证横屏视频绝不塞进竖版框！
    {
      for (const orient of ["landscape", "portrait"] as const) {
        const dom = new JSDOM(
          `<!doctype html><html><body>
            <input id="bjh-video" type="file" accept="video/mp4" />
            <input id="bjh-title" type="text" placeholder="请输入标题（8-30字）" />
            <textarea id="bjh-desc" placeholder="请输入视频简介"></textarea>
            <div class="bjh-dual-cover-wrapper">
              <div class="cover-box-item">
                <span class="cover-ratio-label">竖版封面 (9:16)</span>
                <input id="bjh-cover-portrait" type="file" accept="image/png,image/jpeg" />
              </div>
              <div class="cover-box-item">
                <span class="cover-ratio-label">横版封面 (16:9)</span>
                <input id="bjh-cover-landscape" type="file" accept="image/png,image/jpeg" />
              </div>
            </div>
            <label><input id="bjh-aigc" type="checkbox" />AI生成内容声明</label>
            <button id="bjh-pub" type="button">发布</button>
          </body></html>`,
          { url: DOMESTIC_PLATFORM_SPECS.baijiahao.creatorUploadUrl },
        );
        const doc = dom.window.document;
        let pubClicks = 0;
        doc.getElementById("bjh-pub")!.addEventListener("click", () => { pubClicks += 1; });

        const mp4Bytes = orient === "landscape" ? landscapeMp4Bytes : portraitMp4Bytes;
        const videoFile = new dom.window.File([mp4Bytes], `${orient}.mp4`, { type: "video/mp4" });
        const posterFile = new dom.window.File([new Uint8Array([137, 80, 78, 71])], `${orient}.png`, { type: "image/png" });

        const res = await adapters.runPlatformAdapter({
          doc,
          win: dom.window as unknown as Window & typeof globalThis,
          videoFile,
          posterFile,
          target: makeTarget("baijiahao", { title: "百家号横竖双封面精准消歧深度实测" }),
          mode: "prefill_review",
          scheduledPublishAt: null,
          options: FAST_ADAPTER_OPTS,
        });

        assert.equal(res.status, "prefilled");
        assert.equal(pubClicks, 0);
        assert.equal((doc.getElementById("bjh-aigc") as HTMLInputElement).checked, false, "严禁自动代勾 AIGC 声明");

        const portraitFiles = (doc.getElementById("bjh-cover-portrait") as HTMLInputElement).files;
        const landscapeFiles = (doc.getElementById("bjh-cover-landscape") as HTMLInputElement).files;
        if (orient === "landscape") {
          assert.equal(landscapeFiles?.length ?? 0, 1, "1920x1080 横屏视频必须精准投递至 16:9 横版封面框");
          assert.equal(portraitFiles?.length ?? 0, 0, "严禁将横屏视频封面塞进排在前面的 9:16 竖版框");
        } else {
          assert.equal(portraitFiles?.length ?? 0, 1, "1080x1920 竖屏视频必须精准投递至 9:16 竖版封面框");
          assert.equal(landscapeFiles?.length ?? 0, 0, "严禁将竖屏视频封面塞进 16:9 横版框");
        }
      }

      // 页面仅剩竖版封面框而投递横屏视频时，宁可不注入并诚实提示，绝不串槽塞入竖版框
      const mismatchDom = new JSDOM(
        `<!doctype html><html><body>
          <input id="bjh-v" type="file" accept="video/mp4" />
          <input id="bjh-t" type="text" placeholder="请输入标题（8-30字）" />
          <textarea id="bjh-d" placeholder="请输入视频简介"></textarea>
          <div class="cover-slot"><span>竖版封面 9:16</span><input id="only-vertical" type="file" accept="image/*" /></div>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.baijiahao.creatorUploadUrl },
      );
      const mismatchRes = await adapters.runPlatformAdapter({
        doc: mismatchDom.window.document,
        win: mismatchDom.window as unknown as Window & typeof globalThis,
        videoFile: new mismatchDom.window.File([landscapeMp4Bytes], "wide.mp4", { type: "video/mp4" }),
        posterFile: new mismatchDom.window.File([new Uint8Array([1, 2])], "wide.png", { type: "image/png" }),
        target: makeTarget("baijiahao", { title: "百家号仅有竖版框时防串槽保护验证" }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(mismatchRes.status, "prefilled");
      assert.equal((mismatchDom.window.document.getElementById("only-vertical") as HTMLInputElement).files?.length ?? 0, 0);
      assert.match(mismatchRes.note ?? "", /封面未自动注入/);
    }

    // 3. 阿里大鱼号（dayu）横版（短视频）vs 竖版（小视频）自动分流切换 + <=200 字严格简介预算
    {
      for (const orient of ["landscape", "portrait"] as const) {
        const dom = new JSDOM(
          `<!doctype html><html><body>
            <div class="dayu-nav-tabs">
              <button id="tab-short" role="tab" type="button">短视频</button>
              <button id="tab-mini" role="tab" type="button">小视频</button>
            </div>
            <div id="panel-short">
              <input id="short-video" type="file" accept="video/mp4" style="display:none" />
              <input id="short-cover" type="file" accept="image/png" style="display:none" />
              <input id="short-title" type="text" placeholder="请输入视频标题（5-50字）" />
              <textarea id="short-desc" placeholder="请输入视频简介（200字以内）"></textarea>
            </div>
            <div id="panel-mini" style="display:none">
              <input id="mini-video" type="file" accept="video/mp4" style="display:none" />
              <input id="mini-cover" type="file" accept="image/png" style="display:none" />
              <input id="mini-title" type="text" placeholder="请输入视频标题（5-50字）" />
              <textarea id="mini-desc" placeholder="请输入视频简介（200字以内）"></textarea>
            </div>
            <button id="dayu-pub" type="button">发表</button>
          </body></html>`,
          { url: DOMESTIC_PLATFORM_SPECS.dayu.creatorUploadUrl },
        );
        const doc = dom.window.document;
        let activeChannel = "short";
        doc.getElementById("tab-short")!.addEventListener("click", () => {
          activeChannel = "short";
          (doc.getElementById("panel-short") as HTMLElement).style.display = "block";
          (doc.getElementById("panel-mini") as HTMLElement).style.display = "none";
        });
        doc.getElementById("tab-mini")!.addEventListener("click", () => {
          activeChannel = "mini";
          (doc.getElementById("panel-short") as HTMLElement).style.display = "none";
          (doc.getElementById("panel-mini") as HTMLElement).style.display = "block";
        });

        const longDesc195 = "鱼".repeat(195);
        const res = await adapters.runPlatformAdapter({
          doc,
          win: dom.window as unknown as Window & typeof globalThis,
          videoFile: new dom.window.File(
            [orient === "landscape" ? landscapeMp4Bytes : portraitMp4Bytes],
            `${orient}.mp4`,
            { type: "video/mp4" },
          ),
          posterFile: new dom.window.File([new Uint8Array([1, 2, 3])], "cover.png", { type: "image/png" }),
          target: makeTarget("dayu", {
            title: "大鱼号横竖双通道自动识别与字数上限测试",
            description: longDesc195,
            tags: ["超预算话题标签一", "超预算话题标签二"],
          }),
          mode: "prefill_review",
          scheduledPublishAt: null,
          options: FAST_ADAPTER_OPTS,
        });

        assert.equal(res.status, "prefilled");
        if (orient === "landscape") {
          assert.equal(activeChannel, "short");
          assert.equal((doc.getElementById("short-video") as HTMLInputElement).files?.length, 1);
          assert.equal((doc.getElementById("mini-video") as HTMLInputElement).files?.length ?? 0, 0);
          assert.ok([...(doc.getElementById("short-desc") as HTMLTextAreaElement).value].length <= 200);
        } else {
          assert.equal(activeChannel, "mini");
          assert.equal((doc.getElementById("mini-video") as HTMLInputElement).files?.length, 1);
          assert.equal((doc.getElementById("short-video") as HTMLInputElement).files?.length ?? 0, 0);
          assert.ok([...(doc.getElementById("mini-desc") as HTMLTextAreaElement).value].length <= 200);
        }
      }
    }

    // 4. 今日头条（toutiao）& 西瓜视频（ixigua）：封面裁剪弹窗安全确认 + 无关弹窗防误触 + 定时未命中诚实回执
    for (const bytePlatform of ["toutiao", "ixigua"] as const) {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <input id="bv-video" type="file" accept="video/mp4" />
          <input id="bv-cover" type="file" accept="image/png" />
          <input id="bv-title" class="arco-input" type="text" placeholder="请输入视频标题（2-30字）" />
          <textarea id="bv-desc" class="arco-textarea" placeholder="请输入视频简介"></textarea>
          <div id="unrelated-leave-modal" role="dialog">
            <p>确认放弃编辑并离开页面？</p>
            <button id="leave-confirm" type="button">确定</button>
          </div>
          <label><input id="bv-orig" type="checkbox" />原创声明</label>
          <label><input id="bv-aigc" type="checkbox" />AI生成内容</label>
          <button id="bv-pub" type="button">发布</button>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS[bytePlatform].creatorUploadUrl },
      );
      const doc = dom.window.document;
      let cropConfirmed = false;
      let leaveClicked = 0;
      let pubClicked = 0;
      doc.getElementById("leave-confirm")!.addEventListener("click", () => { leaveClicked += 1; });
      doc.getElementById("bv-pub")!.addEventListener("click", () => { pubClicked += 1; });

      // 注入封面文件后动态挂载字节系封面裁剪弹窗
      doc.getElementById("bv-cover")!.addEventListener("change", () => {
        const cropModal = doc.createElement("div");
        cropModal.className = "arco-modal crop-modal";
        cropModal.setAttribute("role", "dialog");
        cropModal.innerHTML = `
          <div class="arco-modal-header">裁剪封面</div>
          <div class="cropper-container"></div>
          <button id="crop-ok" type="button">完成裁剪</button>
        `;
        doc.body.appendChild(cropModal);
        cropModal.querySelector("#crop-ok")!.addEventListener("click", () => {
          cropConfirmed = true;
          cropModal.remove();
        });
      });

      const res = await adapters.runPlatformAdapter({
        doc,
        win: dom.window as unknown as Window & typeof globalThis,
        videoFile: new dom.window.File([landscapeMp4Bytes], "byte.mp4", { type: "video/mp4" }),
        posterFile: new dom.window.File([new Uint8Array([1, 2, 3])], "byte.png", { type: "image/png" }),
        target: makeTarget(bytePlatform, { title: "字节系创作者后台视频与裁剪封面预填" }),
        mode: "prefill_review",
        scheduledPublishAt: "2027-02-01T10:00:00.000Z", // 页面无定时控件 -> 验证 fail-closed 诚实提示
        options: FAST_ADAPTER_OPTS,
      });

      assert.equal(res.status, "prefilled");
      assert.equal(cropConfirmed, true, `${bytePlatform} 应自动点击封面裁剪弹窗的「完成裁剪」`);
      assert.equal(leaveClicked, 0, `${bytePlatform} 严禁误点「放弃编辑」无关弹窗`);
      assert.equal(pubClicked, 0, `${bytePlatform} prefill_review 严禁自动点击发布`);
      assert.equal((doc.getElementById("bv-orig") as HTMLInputElement).checked, false);
      assert.equal((doc.getElementById("bv-aigc") as HTMLInputElement).checked, false);
      assert.match(res.note ?? "", /手动设置定时/);
      assert.match(res.note ?? "", /AIGC/);
    }

    // 5. 企鹅号（penguin：首页切「视频发布」+ 0×0 隐藏 file input + 回车标签）、淘宝光合（taobao_guanghe）、支付宝生活号+（alipay_life：「发视频」入口 + <=300 字描述预算）
    {
      // 5a. 企鹅号
      const omDom = new JSDOM(
        `<!doctype html><html><body>
          <nav><button id="om-entry" type="button">视频发布</button></nav>
          <div id="om-form"></div>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.penguin.creatorUploadUrl },
      );
      const omDoc = omDom.window.document;
      const omTags: string[] = [];
      let omPubClicks = 0;
      omDoc.getElementById("om-entry")!.addEventListener("click", () => {
        omDoc.getElementById("om-form")!.innerHTML = `
          <div class="upload-area">
            <input id="om-video" type="file" accept="video/mp4" style="width:0;height:0;opacity:0;display:none" />
            <input id="om-cover" type="file" accept="image/jpeg" style="width:0;height:0;display:none" />
          </div>
          <input id="om-title" type="text" placeholder="请输入视频标题（6-30字）" />
          <textarea id="om-desc" placeholder="请输入视频简介"></textarea>
          <input id="om-tag" type="text" placeholder="输入标签按回车确认" />
          <label><input id="om-aigc" type="checkbox" />AIGC创作声明</label>
          <button id="om-pub" type="button">发布</button>
        `;
        const tagInput = omDoc.getElementById("om-tag") as HTMLInputElement;
        tagInput.addEventListener("keydown", (e) => {
          if ((e as KeyboardEvent).key === "Enter" && tagInput.value) {
            omTags.push(tagInput.value);
            tagInput.value = "";
          }
        });
        omDoc.getElementById("om-pub")!.addEventListener("click", () => { omPubClicks += 1; });
      });

      const omRes = await adapters.runPlatformAdapter({
        doc: omDoc,
        win: omDom.window as unknown as Window & typeof globalThis,
        videoFile: new omDom.window.File([landscapeMp4Bytes], "om.mp4", { type: "video/mp4" }),
        posterFile: new omDom.window.File([new Uint8Array([9, 9])], "om.jpg", { type: "image/jpeg" }),
        target: makeTarget("penguin", {
          title: "企鹅号隐藏文件框与回车标签预填实测",
          description: "企鹅号完整视频简介测试。",
          tags: ["科技数码", "AI视频"],
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(omRes.status, "prefilled");
      assert.equal((omDoc.getElementById("om-video") as HTMLInputElement).files?.length, 1);
      assert.equal((omDoc.getElementById("om-cover") as HTMLInputElement).files?.length, 1);
      assert.equal((omDoc.getElementById("om-title") as HTMLInputElement).value, "企鹅号隐藏文件框与回车标签预填实测");
      assert.deepEqual(omTags, ["科技数码", "AI视频"]);
      assert.equal((omDoc.getElementById("om-aigc") as HTMLInputElement).checked, false);
      assert.equal(omPubClicks, 0);

      // 5b. 淘宝光合
      const ghDom = new JSDOM(
        `<!doctype html><html><body>
          <input id="gh-video" type="file" accept="video/mp4" />
          <input id="gh-cover" type="file" accept="image/png" />
          <input id="gh-title" type="text" placeholder="填写标题更容易获得推荐" />
          <div id="gh-desc" contenteditable="true" data-placeholder="添加正文与话题"></div>
          <label><input id="gh-aigc" type="checkbox" />AI辅助创作声明</label>
          <button id="gh-pub" type="button">发布</button>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.taobao_guanghe.creatorUploadUrl },
      );
      let ghPubClicks = 0;
      ghDom.window.document.getElementById("gh-pub")!.addEventListener("click", () => { ghPubClicks += 1; });
      const ghRes = await adapters.runPlatformAdapter({
        doc: ghDom.window.document,
        win: ghDom.window as unknown as Window & typeof globalThis,
        videoFile: new ghDom.window.File([portraitMp4Bytes], "guanghe.mp4", { type: "video/mp4" }),
        posterFile: new ghDom.window.File([new Uint8Array([5, 6])], "gh.png", { type: "image/png" }),
        target: makeTarget("taobao_guanghe", {
          title: "淘宝光合种草短视频预填",
          description: "好物实拍开箱体验",
          tags: ["数码种草", "桌面好物"],
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(ghRes.status, "prefilled");
      assert.equal((ghDom.window.document.getElementById("gh-title") as HTMLInputElement).value, "淘宝光合种草短视频预填");
      assert.match(ghDom.window.document.getElementById("gh-desc")!.textContent ?? "", /#数码种草/);
      assert.equal((ghDom.window.document.getElementById("gh-aigc") as HTMLInputElement).checked, false);
      assert.equal(ghPubClicks, 0);

      // 5c. 支付宝生活号+（定位「发视频」入口 + <=300 字描述预算）
      const apDom = new JSDOM(
        `<!doctype html><html><body>
          <div class="creator-sidebar"><a id="ap-video-entry" href="#video">发视频</a></div>
          <main id="ap-main"></main>
        </body></html>`,
        { url: "https://c.alipay.com/creator/home" },
      );
      const apDoc = apDom.window.document;
      let apPubClicks = 0;
      apDoc.getElementById("ap-video-entry")!.addEventListener("click", () => {
        apDoc.getElementById("ap-main")!.innerHTML = `
          <input id="ap-video" type="file" accept="video/mp4" />
          <input id="ap-cover" type="file" accept="image/png" />
          <input id="ap-title" class="ant-input" type="text" placeholder="请输入视频标题（5-30字）" />
          <textarea id="ap-desc" placeholder="请输入视频描述（最多300字）"></textarea>
          <label><input id="ap-aigc" type="checkbox" />AIGC声明</label>
          <button id="ap-pub" type="button">发布</button>
        `;
        apDoc.getElementById("ap-pub")!.addEventListener("click", () => { apPubClicks += 1; });
      });

      const desc294 = "支".repeat(294);
      const apRes = await adapters.runPlatformAdapter({
        doc: apDoc,
        win: apDom.window as unknown as Window & typeof globalThis,
        videoFile: new apDom.window.File([portraitMp4Bytes], "alipay.mp4", { type: "video/mp4" }),
        posterFile: new apDom.window.File([new Uint8Array([7, 8])], "ap.png", { type: "image/png" }),
        target: makeTarget("alipay_life", {
          title: "支付宝生活号短视频创作实录",
          description: desc294,
          tags: ["生活记录", "超长预算外话题标签"],
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(apRes.status, "prefilled");
      assert.equal((apDoc.getElementById("ap-video") as HTMLInputElement).files?.length, 1);
      assert.equal((apDoc.getElementById("ap-cover") as HTMLInputElement).files?.length, 1);
      assert.equal((apDoc.getElementById("ap-title") as HTMLInputElement).value, "支付宝生活号短视频创作实录");
      const filledApDesc = (apDoc.getElementById("ap-desc") as HTMLTextAreaElement).value;
      assert.ok([...filledApDesc].length <= 300, `生活号描述总字数 ${[...filledApDesc].length} 不得超过 300 字`);
      assert.match(filledApDesc, /#生活记录/);
      assert.equal((apDoc.getElementById("ap-aigc") as HTMLInputElement).checked, false);
      assert.equal(apPubClicks, 0);
    }
  });

  it("Stage 2：modality: 'article' 空 videoUrl + dispatchTicketUrl 权威回源 + .docx/.pdf/.md /asset 流传输 + Content-Type 白名单 + 终态脱敏", async () => {
    const frameOrigin = "https://video.wangjinkun333.me";
    const docxMime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    // 构造带 ZIP PK\x03\x04 魔数头与确定性字节的模拟 .docx 载荷（跨多块流传输校验 SHA-256 无损）
    const docxHeader = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
    const docxPayloadBody = makeDeterministicBytes(40_960);
    const docxBytes = new Uint8Array(docxHeader.byteLength + docxPayloadBody.byteLength);
    docxBytes.set(docxHeader, 0);
    docxBytes.set(docxPayloadBody, docxHeader.byteLength);
    const expectedDocxSha256 = sha256Hex(docxBytes);

    const mdText = [
      "# 帧间多模态架构深度拆解",
      "",
      "本文系统梳理音视频与图文双轨分发链路。",
      "",
      "> [配图：双轨架构演进总览图]",
      "",
      "```ts",
      "export const MODALITY = 'article' as const;",
      "```",
    ].join("\n");
    const mdBytes = new TextEncoder().encode(mdText);
    const posterBytes = makeDeterministicBytes(1_536);

    // 1. 权威校验边界：article 体裁允许空 videoUrl，但必须提供 dispatchTicketUrl；严禁 text/html 等非白名单 MIME
    {
      const nowMs = Date.now();
      const dispTicket = makeTicket("s2_art_val_disp");
      const docxTicket = makeTicket("s2_art_val_docx");
      const dispUrl = makeDispatchTicketUrl(frameOrigin, dispTicket);
      const receiptsUrl = `${frameOrigin}/api/agent/v1/social-publish/tickets/${dispTicket}/receipts`;
      const docxAssetUrl = `${frameOrigin}/api/agent/v1/social-publish/tickets/${docxTicket}/asset`;

      const missingDispatchTicketCheck = backgroundModule.validateAuthoritativeServerDispatch(
        {
          dispatchId: "disp-s2-missing-ticket",
          modality: "article",
          mode: "prefill_review",
          scheduledPublishAt: null,
          videoUrl: "",
          videoFileName: "architecture.docx",
          mimeType: docxMime,
          sizeBytes: docxBytes.byteLength,
          ticketExpiresAt: new Date(nowMs + 600_000).toISOString(),
          targets: [makeTarget("zhihu", { posterUrl: "" })],
        },
        {
          dispatchId: "disp-s2-missing-ticket",
          bridgeToken: VALID_BRIDGE_TOKEN,
          frameTabId: 1,
          frameOrigin,
          videoUrl: "",
          videoTicket: "",
          dispatchTicketUrl: "",
          dispatchTicket: "",
          receiptsTicketUrl: "",
        },
        { nowMs },
      );
      assert.equal(missingDispatchTicketCheck.ok, false);
      assert.match(missingDispatchTicketCheck.error ?? "", /dispatchTicketUrl/);

      const badHtmlMimeCheck = backgroundModule.validateAuthoritativeServerDispatch(
        {
          dispatchId: "disp-s2-bad-mime",
          modality: "article",
          mode: "prefill_review",
          scheduledPublishAt: null,
          dispatchTicketUrl: dispUrl,
          receiptsTicketUrl: receiptsUrl,
          videoUrl: "",
          videoFileName: "xss.html",
          mimeType: docxMime,
          sizeBytes: docxBytes.byteLength,
          ticketExpiresAt: new Date(nowMs + 600_000).toISOString(),
          assets: [
            {
              assetKey: "doc:html",
              role: "doc_file",
              ordinal: 0,
              url: docxAssetUrl,
              fileName: "xss.html",
              mimeType: "text/html",
              sizeBytes: 128,
            },
          ],
          targets: [makeTarget("zhihu", { posterUrl: "" })],
        },
        {
          dispatchId: "disp-s2-bad-mime",
          bridgeToken: VALID_BRIDGE_TOKEN,
          frameTabId: 1,
          frameOrigin,
          videoUrl: "",
          videoTicket: "",
          dispatchTicketUrl: dispUrl,
          dispatchTicket: dispTicket,
          receiptsTicketUrl: receiptsUrl,
        },
        { nowMs },
      );
      assert.equal(badHtmlMimeCheck.ok, false);
      assert.match(badHtmlMimeCheck.error ?? "", /白名单/);
    }

    // 2. 全链路端到端：空 videoUrl + dispatchTicketUrl 回源 + .docx / .md / poster 多资产流传输至知乎专栏 + 关闭工作台标签后 receiptsTicketUrl 兜底回执 + 终态脱敏
    {
      const harness = createMockChromeHarness();
      harness.grantedOriginPatterns.add("https://zhuanlan.zhihu.com/*");
      harness.grantedOriginPatterns.add("https://www.zhihu.com/*");

      const dispTicket = makeTicket("s2_e2e_disp");
      const docxTicket = makeTicket("s2_e2e_docx");
      const mdTicket = makeTicket("s2_e2e_md");
      const posterTicket = makeTicket("s2_e2e_poster");
      const dispUrl = makeDispatchTicketUrl(frameOrigin, dispTicket);
      const receiptsUrl = `${frameOrigin}/api/agent/v1/social-publish/tickets/${dispTicket}/receipts`;
      const docxAssetUrl = `${frameOrigin}/api/agent/v1/social-publish/tickets/${docxTicket}/asset`;
      const mdAssetUrl = `${frameOrigin}/api/agent/v1/social-publish/tickets/${mdTicket}/asset`;
      const posterUrl = makePosterTicketUrl(frameOrigin, posterTicket);

      const assets: SocialPublishAsset[] = [
        {
          assetKey: "doc:docx",
          role: "doc_file",
          ordinal: 0,
          url: docxAssetUrl,
          fileName: "frame-architecture.docx",
          mimeType: docxMime,
          sizeBytes: docxBytes.byteLength,
        },
        {
          assetKey: "doc:md",
          role: "doc_file",
          ordinal: 1,
          url: mdAssetUrl,
          fileName: "frame-architecture.md",
          mimeType: "text/markdown",
          sizeBytes: mdBytes.byteLength,
        },
      ];

      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-s2-article-e2e",
        modality: "article",
        mode: "prefill_review",
        scheduledPublishAt: null,
        dispatchTicketUrl: dispUrl,
        receiptsTicketUrl: receiptsUrl,
        videoUrl: "",
        videoFileName: "frame-architecture.docx",
        mimeType: docxMime,
        sizeBytes: docxBytes.byteLength,
        assets,
        targets: [
          makeTarget("zhihu", {
            title: "帧间多模态图文工作流架构深度拆解与实战总结",
            description: "导语摘要",
            tags: ["人工智能", "软件架构"],
            posterUrl,
            articleMarkdown: mdText,
          }),
        ],
      };

      let simulateClosedFrameTab = false;
      const origSendMessage = harness.backgroundChrome.tabs.sendMessage;
      harness.backgroundChrome.tabs.sendMessage = ((tabId: number, msg: unknown, opts?: unknown, cb?: () => void) => {
        if (simulateClosedFrameTab && tabId === 10) {
          throw new Error("No tab with id: 10");
        }
        return origSendMessage(tabId, msg, opts as { frameId?: number }, cb);
      }) as typeof origSendMessage;

      const fallbackReceipts: Array<{ url: string; body: string }> = [];
      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        maxRawChunkBytes: 8_192,
        fetchImpl: async (url, init) => {
          if (url === dispUrl) {
            return new Response(
              JSON.stringify(
                makeServerDispatchResponse(payload, {
                  modality: "article",
                  dispatchTicketUrl: dispUrl,
                  receiptsTicketUrl: receiptsUrl,
                  assets,
                }),
              ),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url === docxAssetUrl) {
            return new Response(docxBytes, {
              status: 200,
              headers: { "content-type": `${docxMime}; charset=binary` },
            });
          }
          if (url === mdAssetUrl) {
            return new Response(mdBytes, {
              status: 200,
              headers: { "content-type": "text/markdown; charset=utf-8" },
            });
          }
          if (url === posterUrl) {
            return new Response(posterBytes, {
              status: 200,
              headers: { "content-type": "image/png" },
            });
          }
          if (url === receiptsUrl && init?.method === "POST") {
            fallbackReceipts.push({ url, body: String(init.body ?? "") });
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response("not found", { status: 404 });
        },
      });
      bg.attach();

      let ack: Record<string, unknown> | null = null;
      harness.createTabChrome({ id: 10, url: `${frameOrigin}/` }).runtime.sendMessage(
        {
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          type: "FRAME_BRIDGE_DISPATCH",
          requestId: "req-s2-article-e2e",
          bridgeToken: VALID_BRIDGE_TOKEN,
          payload,
        },
        (res) => { ack = res as Record<string, unknown>; },
      );
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(ack?.ok, true);
      assert.equal(harness.createdTabs.length, 1);
      const zhihuTab = harness.createdTabs[0]!;
      assert.equal(zhihuTab.url, "https://zhuanlan.zhihu.com/write");

      // 模拟用户在知乎专栏加载完成前关闭了原工作台标签页（验证空 videoUrl 下 receiptsTicketUrl 兜底回写仍然 100% 可达）
      simulateClosedFrameTab = true;

      const zhDom = new JSDOM(
        `<!doctype html><html><body>
          <div class="WriteCover-wrapper">
            <input id="zh-cover-e2e" type="file" accept="image/png,image/jpeg" />
          </div>
          <div class="WriteIndex-titleInput">
            <textarea id="zh-title-e2e" placeholder="请输入标题（最多 100 个字）"></textarea>
          </div>
          <div class="Toolbar">
            <button id="zh-import-btn-e2e" type="button">文档导入</button>
          </div>
          <div class="TagSection">
            <input id="zh-topic-e2e" type="text" placeholder="添加话题" />
          </div>
          <button id="zh-publish-e2e" type="button">发布</button>
        </body></html>`,
        { url: zhihuTab.url },
      );
      const zhDoc = zhDom.window.document;
      zhDoc.getElementById("zh-import-btn-e2e")!.addEventListener("click", () => {
        if (!zhDoc.getElementById("zh-docx-e2e")) {
          const inp = zhDoc.createElement("input");
          inp.id = "zh-docx-e2e";
          inp.type = "file";
          inp.accept = ".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document";
          inp.style.display = "none";
          zhDoc.body.appendChild(inp);
        }
      });

      const client = contentCreatorsModule.startCreatorContentClient({
        win: zhDom.window as unknown as Window,
        doc: zhDoc,
        chromeApi: harness.createTabChrome({ id: zhihuTab.id, url: zhihuTab.url }),
        adapters,
        adapterOptions: FAST_ADAPTER_OPTS,
      });
      assert.ok(client);
      await new Promise((r) => setTimeout(r, 140));
      client.stopHeartbeat();

      const docxInput = zhDoc.getElementById("zh-docx-e2e") as HTMLInputElement | null;
      assert.ok(docxInput, "知乎工具栏文档导入按钮必须被触发并挂载 .docx 文件输入框");
      assert.equal(docxInput.files?.length, 1);
      assert.equal(docxInput.files![0]!.name, "frame-architecture.docx");
      const injectedBytes = new Uint8Array(await docxInput.files![0]!.arrayBuffer());
      assert.equal(injectedBytes.byteLength, docxBytes.byteLength);
      assert.equal(sha256Hex(injectedBytes), expectedDocxSha256, ".docx 跨进程分块流组装必须保持 100% 字节无损");

      const coverInput = zhDoc.getElementById("zh-cover-e2e") as HTMLInputElement;
      assert.equal(coverInput.files?.length, 1, "题图封面应独立注入图片框，绝不与 .docx 框混淆");
      assert.equal(
        (zhDoc.getElementById("zh-title-e2e") as HTMLTextAreaElement).value,
        "帧间多模态图文工作流架构深度拆解与实战总结",
      );

      // 验证关闭工作台标签页后通过 receiptsTicketUrl 成功兜底回写 prefilled
      assert.equal(fallbackReceipts.length, 1);
      const receiptBody = JSON.parse(fallbackReceipts[0]!.body) as { platform?: string; status?: string };
      assert.equal(receiptBody.platform, "zhihu");
      assert.equal(receiptBody.status, "prefilled");

      // 验证终态敏感字段脱敏（dispatchTicketUrl / receiptsTicketUrl / assets[].url / articleMarkdown / bridgeToken 全部清零）
      const rawRecord = bg._state.dispatches.get("disp-s2-article-e2e")!;
      assert.equal(rawRecord.dispatchTicketUrl, "");
      assert.equal(rawRecord.receiptsTicketUrl, "");
      assert.equal(rawRecord.bridgeToken, null);
      const rawAssets = rawRecord.assets as Array<{ url: string; ticket: string }>;
      assert.equal(rawAssets.every((a) => a.url === "" && a.ticket === ""), true);
      const rawTargets = rawRecord.targets as Array<{ posterUrl: string; articleMarkdown?: string }>;
      assert.equal(rawTargets[0]?.posterUrl, "");
      assert.equal(rawTargets[0]?.articleMarkdown, "");
    }

    // 3. 响应头防伪校验：服务端 /asset 实际返回 Content-Type: text/html 时，streamTaskMediaToPort 必须立即阻断并报错
    {
      const harness = createMockChromeHarness();
      harness.grantedOriginPatterns.add("https://wenku.baidu.com/*");
      harness.grantedOriginPatterns.add("https://cp.baidu.com/*");

      const dispTicket = makeTicket("s2_mime_spoof_disp");
      const spoofTicket = makeTicket("s2_mime_spoof_doc");
      const dispUrl = makeDispatchTicketUrl(frameOrigin, dispTicket);
      const spoofAssetUrl = `${frameOrigin}/api/agent/v1/social-publish/tickets/${spoofTicket}/asset`;
      const assets: SocialPublishAsset[] = [
        {
          assetKey: "doc:docx",
          role: "doc_file",
          ordinal: 0,
          url: spoofAssetUrl,
          fileName: "spoof.docx",
          mimeType: docxMime,
          sizeBytes: 64,
        },
      ];
      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-s2-mime-spoof",
        modality: "article",
        mode: "prefill_review",
        scheduledPublishAt: null,
        dispatchTicketUrl: dispUrl,
        videoUrl: "",
        videoFileName: "spoof.docx",
        mimeType: docxMime,
        sizeBytes: 64,
        assets,
        targets: [makeTarget("baidu_wenku", { posterUrl: "" })],
      };

      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        fetchImpl: async (url) => {
          if (url === dispUrl) {
            return new Response(
              JSON.stringify(makeServerDispatchResponse(payload, { modality: "article", dispatchTicketUrl: dispUrl, assets })),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url === spoofAssetUrl) {
            return new Response("<html>error</html>", {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
            });
          }
          return new Response("not found", { status: 404 });
        },
      });
      bg.attach();

      harness.createTabChrome({ id: 11, url: `${frameOrigin}/` }).runtime.sendMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        type: "FRAME_BRIDGE_DISPATCH",
        requestId: "req-s2-mime-spoof",
        bridgeToken: VALID_BRIDGE_TOKEN,
        payload,
      });
      await new Promise((r) => setTimeout(r, 30));
      const wkTab = harness.createdTabs[0]!;
      const wkDom = new JSDOM(`<!doctype html><html><body><input type="file" /></body></html>`, { url: wkTab.url });
      const client = contentCreatorsModule.startCreatorContentClient({
        win: wkDom.window as unknown as Window,
        doc: wkDom.window.document,
        chromeApi: harness.createTabChrome({ id: wkTab.id, url: wkTab.url }),
        adapters,
        adapterOptions: FAST_ADAPTER_OPTS,
      });
      await new Promise((r) => setTimeout(r, 60));
      client?.stopHeartbeat();

      const popupState = await bg.getPopupState();
      assert.equal(popupState.dispatches[0]?.targets[0]?.status, "failed");
      assert.match(popupState.dispatches[0]?.targets[0]?.note ?? "", /Content-Type/);
    }
  });

  it("Stage 2：wechat_mp（channel: 'server_api'）服务端通道隔离 + zhihu / baidu_wenku 按需手势授权（confirm.html + popup）", async () => {
    const confirmHtml = await readFile(path.join(extDir, "confirm.html"), "utf8");
    const frameOrigin = "http://127.0.0.1:4317";
    const docxMime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    const sampleDocx = new Uint8Array([0x50, 0x4b, 0x03, 0x04, ...makeDeterministicBytes(512)]);

    // 1. PONG 能力协商必须公布 zhihu / baidu_wenku / modality_article / docx_file_import / markdown_article_prefill，且绝不公布 wechat_mp 扩展开页能力
    {
      const harness = createMockChromeHarness();
      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        fetchImpl: async () => new Response("not found", { status: 404 }),
      });
      bg.attach();
      const popupState = await bg.getPopupState();
      assert.equal(popupState.version, "1.5.0");
      for (const cap of ["zhihu", "baidu_wenku", "modality_video", "modality_article", "docx_file_import", "markdown_article_prefill"]) {
        assert.ok(popupState.capabilities.includes(cap), `capabilities 缺少 ${cap}`);
      }
      assert.equal(popupState.capabilities.includes("wechat_mp"), false, "wechat_mp 走服务端 API，不应作为浏览器开页扩展平台公布");

      // registerOptionalCreatorOrigins(["zhihu", "baidu_wenku", "wechat_mp"]) 必须自动忽略 wechat_mp，绝不注册 mp.weixin.qq.com
      for (const pattern of [
        "https://zhuanlan.zhihu.com/*",
        "https://www.zhihu.com/*",
        "https://wenku.baidu.com/*",
        "https://cp.baidu.com/*",
      ]) {
        harness.grantedOriginPatterns.add(pattern);
      }
      const regRes = await bg.registerOptionalCreatorOrigins(["zhihu", "baidu_wenku", "wechat_mp"]);
      assert.equal(regRes.ok, true);
      assert.equal(harness.registeredScripts.size, 4);
      assert.equal(
        harness.registeredScripts.has(backgroundModule.creatorScriptIdForOrigin("https://mp.weixin.qq.com")),
        false,
        "严禁为 wechat_mp 挂载浏览器内容脚本",
      );
      for (const script of harness.registeredScripts.values()) {
        assert.deepEqual(script.js, ["adapters.js", "content-creators.js"]);
        assert.equal(script.js.includes("content-frame.js"), false);
      }
    }

    // 2. 混合投递 [wechat_mp (server_api) + zhihu + baidu_wenku]：安全过滤 wechat_mp、不索要 mp.weixin.qq.com 权限、confirm.html 点击手势仅授权并打开知乎与文库
    {
      const harness = createMockChromeHarness();
      const dispTicket = makeTicket("s2_mix_disp");
      const docxTicket = makeTicket("s2_mix_docx");
      const dispUrl = makeDispatchTicketUrl(frameOrigin, dispTicket);
      const docxAssetUrl = `${frameOrigin}/api/agent/v1/social-publish/tickets/${docxTicket}/asset`;
      const assets: SocialPublishAsset[] = [
        {
          assetKey: "doc:docx",
          role: "doc_file",
          ordinal: 0,
          url: docxAssetUrl,
          fileName: "mixed-article.docx",
          mimeType: docxMime,
          sizeBytes: sampleDocx.byteLength,
        },
      ];
      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-s2-mixed-channels",
        modality: "article",
        mode: "prefill_review",
        scheduledPublishAt: null,
        dispatchTicketUrl: dispUrl,
        videoUrl: "",
        videoFileName: "mixed-article.docx",
        mimeType: docxMime,
        sizeBytes: sampleDocx.byteLength,
        assets,
        targets: [
          makeTarget("wechat_mp", { channel: "server_api", posterUrl: "" }),
          makeTarget("zhihu", { channel: "browser_extension", posterUrl: "" }),
          makeTarget("baidu_wenku", { channel: "browser_extension", posterUrl: "" }),
        ],
      };

      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        fetchImpl: async (url) => {
          if (url === dispUrl) {
            return new Response(
              JSON.stringify(
                makeServerDispatchResponse(payload, {
                  modality: "article",
                  dispatchTicketUrl: dispUrl,
                  assets,
                  targets: [
                    {
                      ...makeTarget("wechat_mp", { channel: "server_api", posterUrl: "" }),
                      channel: "server_api",
                      status: "prefilled",
                      externalDraftId: "wx_draft_media_123",
                      note: "已直推微信公众号草稿箱",
                      updatedAt: new Date().toISOString(),
                    },
                    {
                      ...makeTarget("zhihu", { channel: "browser_extension", posterUrl: "" }),
                      channel: "browser_extension",
                      status: "pending",
                      note: null,
                      updatedAt: new Date().toISOString(),
                    },
                    {
                      ...makeTarget("baidu_wenku", { channel: "browser_extension", posterUrl: "" }),
                      channel: "browser_extension",
                      status: "pending",
                      note: null,
                      updatedAt: new Date().toISOString(),
                    },
                  ],
                }),
              ),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url === docxAssetUrl) {
            return new Response(sampleDocx, { status: 200, headers: { "content-type": docxMime } });
          }
          return new Response("not found", { status: 404 });
        },
      });
      bg.attach();

      let ack: Record<string, unknown> | null = null;
      harness.createTabChrome({ id: 1, url: `${frameOrigin}/` }).runtime.sendMessage(
        {
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          type: "FRAME_BRIDGE_DISPATCH",
          requestId: "req-s2-mixed",
          bridgeToken: VALID_BRIDGE_TOKEN,
          payload,
        },
        (res) => { ack = res as Record<string, unknown>; },
      );
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(ack?.ok, true);
      assert.equal(ack?.awaitingConfirmation, true);
      assert.equal(ack?.awaitingPermissions, true);
      assert.equal(harness.createdTabs.length, 0);
      assert.equal(harness.createdWindows.length, 1);

      const confirmWin = harness.createdWindows[0]!;
      const confirmDom = new JSDOM(confirmHtml, { url: confirmWin.url });
      const initRes = await confirmModule.initConfirmDialog({
        doc: confirmDom.window.document,
        win: confirmDom.window as unknown as Window,
        chromeApi: harness.createConfirmChrome(confirmWin.url),
      });
      assert.equal(initRes.ok, true);
      assert.equal(confirmDom.window.document.getElementById("confirm-file-label")!.textContent, "文稿文件");
      assert.equal(confirmDom.window.document.getElementById("confirm-file")!.textContent, "mixed-article.docx");

      const permText = confirmDom.window.document.getElementById("confirm-permissions-list")!.textContent ?? "";
      assert.match(permText, /zhuanlan\.zhihu\.com/);
      assert.match(permText, /wenku\.baidu\.com/);
      assert.equal(/mp\.weixin\.qq\.com/.test(permText), false, "绝不可向用户申请 mp.weixin.qq.com 浏览器权限");

      const targetsText = confirmDom.window.document.getElementById("confirm-targets")!.textContent ?? "";
      assert.equal(/微信公众号/.test(targetsText), false, "wechat_mp (server_api) 不得混入扩展开页确认列表");

      (confirmDom.window.document.getElementById("btn-authorize-prefill") as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 45));

      assert.equal(harness.permissionRequestCalls.length, 1);
      assert.deepEqual(
        [...harness.permissionRequestCalls[0]!].sort(),
        [
          "https://cp.baidu.com/*",
          "https://wenku.baidu.com/*",
          "https://www.zhihu.com/*",
          "https://zhuanlan.zhihu.com/*",
        ],
      );
      assert.equal(harness.createdTabs.length, 2);
      assert.deepEqual(
        harness.createdTabs.map((t) => t.url),
        ["https://zhuanlan.zhihu.com/write", "https://wenku.baidu.com/"],
      );
    }

    // 3. 仅包含 wechat_mp（channel: "server_api"）的分发单意外抵达扩展时：安全忽略并立即返回 ok:true（0 弹窗、0 权限请求、0 标签页）
    {
      const harness = createMockChromeHarness();
      const dispTicket = makeTicket("s2_only_wx_disp");
      const dispUrl = makeDispatchTicketUrl(frameOrigin, dispTicket);
      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-s2-only-wechat-mp",
        modality: "article",
        mode: "prefill_review",
        scheduledPublishAt: null,
        dispatchTicketUrl: dispUrl,
        videoUrl: "",
        videoFileName: "wechat-only.docx",
        mimeType: docxMime,
        sizeBytes: sampleDocx.byteLength,
        targets: [makeTarget("wechat_mp", { channel: "server_api", posterUrl: "" })],
      };

      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        fetchImpl: async (url) => {
          if (url === dispUrl) {
            return new Response(
              JSON.stringify(
                makeServerDispatchResponse(payload, {
                  modality: "article",
                  dispatchTicketUrl: dispUrl,
                  targets: [
                    {
                      ...makeTarget("wechat_mp", { channel: "server_api", posterUrl: "" }),
                      channel: "server_api",
                      status: "prefilled",
                      note: "服务端已推草稿",
                      updatedAt: new Date().toISOString(),
                    },
                  ],
                }),
              ),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response("not found", { status: 404 });
        },
      });
      bg.attach();

      let ack: Record<string, unknown> | null = null;
      harness.createTabChrome({ id: 1, url: `${frameOrigin}/` }).runtime.sendMessage(
        {
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          type: "FRAME_BRIDGE_DISPATCH",
          requestId: "req-s2-only-wx",
          bridgeToken: VALID_BRIDGE_TOKEN,
          payload,
        },
        (res) => { ack = res as Record<string, unknown>; },
      );
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(ack?.ok, true);
      assert.equal(harness.createdWindows.length, 0);
      assert.equal(harness.permissionRequestCalls.length, 0);
      assert.equal(harness.createdTabs.length, 0);
    }
  });

  it("Stage 2：知乎专栏（zhihu）原生 .docx 导入 + 百度文库（baidu_wenku）.docx/.pdf 上传 + 企鹅号（penguin）article/video 双模态高置信度 DOM 适配", async () => {
    const docxMime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    const sampleDocxBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, ...makeDeterministicBytes(2_048)]);
    const samplePdfBytes = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF");
    const portraitMp4Bytes = makeDeterministicBytes(2_048);

    // 0. 显式拒绝 wechat_mp 进入浏览器 DOM 适配器（防止误调）
    {
      const wxDom = new JSDOM(`<!doctype html><html><body></body></html>`, { url: "https://mp.weixin.qq.com/" });
      const wxRes = await adapters.runPlatformAdapter({
        doc: wxDom.window.document,
        win: wxDom.window as unknown as Window & typeof globalThis,
        modality: "article",
        target: makeTarget("wechat_mp", { channel: "server_api", posterUrl: "" }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(wxRes.status, "failed");
      assert.match(wxRes.note ?? "", /服务端官方 API 直推草稿箱/);
    }

    // 1. 知乎专栏（https://zhuanlan.zhihu.com/write）：1..100 字标题 + 工具栏「文档导入」触发 .docx 注入 + 题图与话题标签 + 严禁点击发布
    {
      const zhDom = new JSDOM(
        `<!doctype html><html><body>
          <div class="WriteCover-wrapper">
            <input id="zh-cover" type="file" accept="image/jpeg,image/png" />
          </div>
          <div class="WriteIndex-titleInput">
            <textarea id="zh-title" placeholder="请输入标题（最多 100 个字）"></textarea>
          </div>
          <div class="RichText-toolbar">
            <button id="zh-import-trigger" type="button" aria-label="文档导入">导入</button>
          </div>
          <div class="WriteIndex-topicWrapper">
            <button id="zh-open-topic" type="button">+ 添加话题</button>
            <div id="zh-topic-mount"></div>
          </div>
          <button id="zh-publish-btn" type="button">发布</button>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.zhihu.creatorUploadUrl },
      );
      const zhDoc = zhDom.window.document;
      let zhPublishClicks = 0;
      zhDoc.getElementById("zh-publish-btn")!.addEventListener("click", () => { zhPublishClicks += 1; });

      // 确认点击导入前，页面虽已有题图 <input type="file" accept="image/*">，findDocImportFileInput 绝不会误把题图框当成文档导入框！
      assert.equal(adapters.findDocImportFileInput(zhDoc, { allowPdf: false }), null);

      zhDoc.getElementById("zh-import-trigger")!.addEventListener("click", () => {
        const docxInput = zhDoc.createElement("input");
        docxInput.id = "zh-docx-file";
        docxInput.type = "file";
        docxInput.accept = ".docx";
        docxInput.style.width = "0px";
        docxInput.style.height = "0px";
        zhDoc.body.appendChild(docxInput);
      });

      const enteredTopics: string[] = [];
      zhDoc.getElementById("zh-open-topic")!.addEventListener("click", () => {
        zhDoc.getElementById("zh-topic-mount")!.innerHTML = `<input id="zh-topic-input" type="text" placeholder="搜索话题" />`;
        const topicInput = zhDoc.getElementById("zh-topic-input") as HTMLInputElement;
        topicInput.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" && topicInput.value.trim()) {
            enteredTopics.push(topicInput.value.trim());
          }
        });
      });

      const longZhTitle = `深度长文：${"知".repeat(110)}`; // > 100 字，应被裁剪至 <= 100 字
      const zhRes = await adapters.runPlatformAdapter({
        doc: zhDoc,
        win: zhDom.window as unknown as Window & typeof globalThis,
        modality: "article",
        docFile: new zhDom.window.File([sampleDocxBytes], "zhihu-column.docx", { type: docxMime }),
        posterFile: new zhDom.window.File([new Uint8Array([1, 2, 3, 4])], "zhihu-cover.png", { type: "image/png" }),
        target: makeTarget("zhihu", {
          title: longZhTitle,
          description: "知乎专栏摘要",
          tags: ["大模型工程", "多模态创作", "自动化测试"],
        }),
        mode: "prefill_review",
        scheduledPublishAt: "2027-02-01T10:00:00.000Z", // 无定时控件时诚实回退提示
        options: FAST_ADAPTER_OPTS,
      });

      assert.equal(zhRes.status, "prefilled");
      assert.match(zhRes.note ?? "", /定时/);
      const filledZhTitle = (zhDoc.getElementById("zh-title") as HTMLTextAreaElement).value;
      assert.equal([...filledZhTitle].length, 100);
      assert.ok(filledZhTitle.startsWith("深度长文：知知知"));
      assert.equal((zhDoc.getElementById("zh-docx-file") as HTMLInputElement).files?.[0]?.name, "zhihu-column.docx");
      assert.equal((zhDoc.getElementById("zh-cover") as HTMLInputElement).files?.[0]?.name, "zhihu-cover.png");
      assert.deepEqual(enteredTopics, ["大模型工程", "多模态创作", "自动化测试"]);
      assert.equal(zhPublishClicks, 0, "prefill_review 模式下严禁点击知乎发布按钮");
    }

    // 2. 百度文库（https://wenku.baidu.com）：上传入口点击 -> 注入 .docx / .pdf -> 异步挂载元数据表单 -> 跳过顶部搜索框填 2..50 字标题与 <=500 字简介 -> 严禁自动提交
    {
      const wkDom = new JSDOM(
        `<!doctype html><html><body>
          <header class="wk-header">
            <input id="wk-global-search" type="text" class="search-input" placeholder="在百度文库搜索文档" />
            <button id="wk-upload-entry" type="button">上传文档</button>
          </header>
          <main id="wk-upload-stage"></main>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.baidu_wenku.creatorUploadUrl },
      );
      const wkDoc = wkDom.window.document;
      let wkSubmitClicks = 0;

      wkDoc.getElementById("wk-upload-entry")!.addEventListener("click", () => {
        wkDoc.getElementById("wk-upload-stage")!.innerHTML = `
          <div class="upload-dropzone">
            <input id="wk-file-input" type="file" accept=".doc,.docx,.pdf,.ppt,.pptx" />
          </div>
          <div id="wk-meta-form"></div>
        `;
        const fileInp = wkDoc.getElementById("wk-file-input") as HTMLInputElement;
        fileInp.addEventListener("change", () => {
          setTimeout(() => {
            wkDoc.getElementById("wk-meta-form")!.innerHTML = `
              <input id="wk-doc-title" type="text" placeholder="请输入文档标题（2-50字）" />
              <textarea id="wk-doc-desc" placeholder="请输入文档简介（选填，最多500字）"></textarea>
              <input id="wk-doc-tags" type="text" placeholder="回车添加标签" />
              <button id="wk-submit-btn" type="button">确认上传</button>
            `;
            wkDoc.getElementById("wk-submit-btn")!.addEventListener("click", () => { wkSubmitClicks += 1; });
          }, 15);
        });
      });

      const wkDesc490 = "文".repeat(490);
      const wkRes = await adapters.runPlatformAdapter({
        doc: wkDoc,
        win: wkDom.window as unknown as Window & typeof globalThis,
        modality: "article",
        docFile: new wkDom.window.File([samplePdfBytes], "architecture-whitepaper.pdf", { type: "application/pdf" }),
        target: makeTarget("baidu_wenku", {
          title: "帧间多模态技术白皮书（2026 架构版）",
          description: wkDesc490,
          tags: ["技术白皮书", "系统设计"],
          posterUrl: "",
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: { ...FAST_ADAPTER_OPTS, fieldTimeoutMs: 180 },
      });

      assert.equal(wkRes.status, "prefilled");
      assert.equal((wkDoc.getElementById("wk-global-search") as HTMLInputElement).value, "", "严禁误填百度文库顶部搜索框");
      assert.equal((wkDoc.getElementById("wk-file-input") as HTMLInputElement).files?.[0]?.name, "architecture-whitepaper.pdf");
      assert.equal(
        (wkDoc.getElementById("wk-doc-title") as HTMLInputElement).value,
        "帧间多模态技术白皮书（2026 架构版）",
      );
      const filledWkDesc = (wkDoc.getElementById("wk-doc-desc") as HTMLTextAreaElement).value;
      assert.equal(filledWkDesc.length, 490);
      assert.equal(wkSubmitClicks, 0, "prefill_review 模式下严禁点击百度文库确认上传按钮");
    }

    // 3. 腾讯企鹅号（https://om.qq.com）article vs video 双模态无损分流
    {
      function createPenguinDualEntryDom() {
        const dom = new JSDOM(
          `<!doctype html><html><body>
            <nav class="om-publish-nav">
              <button id="om-entry-video" type="button">视频发布</button>
              <button id="om-entry-article" type="button">图文发布</button>
            </nav>
            <div id="om-unrelated-modal" role="dialog" style="display:block">
              <p>创作者学院活动通知</p>
              <button id="om-unrelated-confirm" type="button">确定</button>
            </div>
            <main id="om-workspace"></main>
          </body></html>`,
          { url: "https://om.qq.com/main" },
        );
        const doc = dom.window.document;
        const counters = {
          videoEntryClicks: 0,
          articleEntryClicks: 0,
          mdSwitchClicks: 0,
          mdModalConfirms: 0,
          unrelatedModalClicks: 0,
          publishClicks: 0,
          codeMirrorValue: "",
        };

        doc.getElementById("om-unrelated-confirm")!.addEventListener("click", () => {
          counters.unrelatedModalClicks += 1;
        });

        doc.getElementById("om-entry-video")!.addEventListener("click", () => {
          counters.videoEntryClicks += 1;
          doc.getElementById("om-workspace")!.innerHTML = `
            <input id="om-video-file" type="file" accept="video/mp4" style="width:0;height:0;opacity:0" />
            <input id="om-video-cover" type="file" accept="image/png" />
            <input id="om-video-title" type="text" placeholder="请输入视频标题（6-30字）" />
            <textarea id="om-video-desc" placeholder="请输入视频简介"></textarea>
            <input id="om-video-tag" type="text" placeholder="按回车键添加标签" />
            <button id="om-video-pub" type="button">发布</button>
          `;
          doc.getElementById("om-video-pub")!.addEventListener("click", () => { counters.publishClicks += 1; });
        });

        doc.getElementById("om-entry-article")!.addEventListener("click", () => {
          counters.articleEntryClicks += 1;
          doc.getElementById("om-workspace")!.innerHTML = `
            <div class="editor-toolbar">
              <button id="om-switch-md" type="button" title="切换 Markdown 编辑器">Markdown</button>
            </div>
            <input id="om-art-title" type="text" placeholder="请输入文章标题（6-30字）" />
            <div id="om-editor-mount">
              <div id="om-richtext" contenteditable="true"></div>
            </div>
            <textarea id="om-art-summary" placeholder="选填，请输入文章摘要（最多300字）"></textarea>
            <input id="om-art-cover" type="file" accept="image/png,image/jpeg" />
            <input id="om-art-tag" type="text" placeholder="按回车键添加标签" />
            <label><input id="om-art-aigc" type="checkbox" />AI生成内容声明</label>
            <button id="om-art-pub" type="button">发布</button>
            <div id="om-md-modal-slot"></div>
          `;
          doc.getElementById("om-art-pub")!.addEventListener("click", () => { counters.publishClicks += 1; });

          doc.getElementById("om-switch-md")!.addEventListener("click", () => {
            counters.mdSwitchClicks += 1;
            doc.getElementById("om-md-modal-slot")!.innerHTML = `
              <div id="om-md-confirm-dialog" class="om-modal" role="dialog">
                <p>切换为 Markdown 编辑器后将不保留富文本历史内容，是否确认切换？</p>
                <button id="om-md-confirm-btn" type="button">确认切换</button>
              </div>
            `;
            doc.getElementById("om-md-confirm-btn")!.addEventListener("click", () => {
              counters.mdModalConfirms += 1;
              doc.getElementById("om-md-modal-slot")!.innerHTML = "";
              doc.getElementById("om-editor-mount")!.innerHTML = `
                <div id="om-cm" class="CodeMirror">
                  <textarea id="om-md-textarea" placeholder="请输入 Markdown 正文"></textarea>
                </div>
              `;
              const cmEl = doc.getElementById("om-cm") as HTMLElement & {
                CodeMirror?: { setValue(v: string): void; getValue(): string };
              };
              const mdTa = doc.getElementById("om-md-textarea") as HTMLTextAreaElement;
              cmEl.CodeMirror = {
                setValue(v: string) {
                  counters.codeMirrorValue = v;
                  mdTa.value = v;
                },
                getValue() {
                  return counters.codeMirrorValue;
                },
              };
            });
          });
        });

        return { dom, doc, counters };
      }

      // 3a. modality === "article" -> 点击「图文发布」-> 切换原生 Markdown 模式并确认 -> CodeMirror 无损写入多行 Markdown + 260 字摘要（不误按视频 200 字截断）
      const artCtx = createPenguinDualEntryDom();
      const fullMarkdown = [
        "# 企鹅号原生 Markdown 深度图文测试",
        "",
        "第一段导语：验证标题、代码块、引用与配图占位完整保留。",
        "",
        "> [配图：分布式渲染节点拓扑图]",
        "",
        "```python",
        "def publish_article(title: str) -> bool:",
        "    return len(title) >= 6",
        "```",
      ].join("\n");
      const summary260 = "摘".repeat(260); // 介于视频简介上限 200 与文章摘要上限 300 之间

      const penguinArtRes = await adapters.runPlatformAdapter({
        doc: artCtx.doc,
        win: artCtx.dom.window as unknown as Window & typeof globalThis,
        modality: "article",
        articleMarkdown: fullMarkdown,
        posterFile: new artCtx.dom.window.File([new Uint8Array([9, 9])], "om-art.png", { type: "image/png" }),
        target: makeTarget("penguin", {
          title: "帧间深度技术长文：多模态内容生成实践",
          description: summary260,
          tags: ["人工智能", "技术架构"],
          articleMarkdown: fullMarkdown,
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });

      assert.equal(penguinArtRes.status, "prefilled");
      assert.equal(artCtx.counters.articleEntryClicks, 1, "article 体裁必须进入图文发布入口");
      assert.equal(artCtx.counters.videoEntryClicks, 0, "article 体裁严禁误触视频发布入口");
      assert.equal(artCtx.counters.mdSwitchClicks, 1, "应自动点击切换 Markdown 编辑器按钮");
      assert.equal(artCtx.counters.mdModalConfirms, 1, "应精准确认 Markdown 切换弹窗");
      assert.equal(artCtx.counters.unrelatedModalClicks, 0, "严禁误点页面无关弹窗按钮");
      assert.equal(artCtx.counters.codeMirrorValue, fullMarkdown, "CodeMirror 必须原样写入完整多行 Markdown（含代码块与配图占位）");
      assert.equal(
        (artCtx.doc.getElementById("om-art-title") as HTMLInputElement).value,
        "帧间深度技术长文：多模态内容生成实践",
      );
      assert.equal(
        [...(artCtx.doc.getElementById("om-art-summary") as HTMLTextAreaElement).value].length,
        260,
        "企鹅号图文摘要上限为 300 字，260 字摘要不得被视频 200 字上限误截断",
      );
      assert.equal((artCtx.doc.getElementById("om-art-cover") as HTMLInputElement).files?.length, 1);
      assert.equal((artCtx.doc.getElementById("om-art-aigc") as HTMLInputElement).checked, false);
      assert.equal(artCtx.counters.publishClicks, 0);

      // 3b. modality === "video" -> 在同一双入口页仍 100% 精准走 Stage 1 视频发布逻辑（零回归）
      const vidCtx = createPenguinDualEntryDom();
      const penguinVidRes = await adapters.runPlatformAdapter({
        doc: vidCtx.doc,
        win: vidCtx.dom.window as unknown as Window & typeof globalThis,
        modality: "video",
        videoFile: new vidCtx.dom.window.File([portraitMp4Bytes], "penguin-stage1.mp4", { type: "video/mp4" }),
        posterFile: new vidCtx.dom.window.File([new Uint8Array([8, 8])], "om-vid.png", { type: "image/png" }),
        target: makeTarget("penguin", {
          title: "企鹅号视频通道零回归验证短片",
          description: "视频通道简介与话题验证",
          tags: ["短视频", "零回归"],
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });

      assert.equal(penguinVidRes.status, "prefilled");
      assert.equal(vidCtx.counters.videoEntryClicks, 1, "video 体裁必须进入视频发布入口");
      assert.equal(vidCtx.counters.articleEntryClicks, 0, "video 体裁严禁误入图文发布入口");
      assert.equal((vidCtx.doc.getElementById("om-video-file") as HTMLInputElement).files?.[0]?.name, "penguin-stage1.mp4");
      assert.equal((vidCtx.doc.getElementById("om-video-cover") as HTMLInputElement).files?.length, 1);
      assert.equal(
        (vidCtx.doc.getElementById("om-video-title") as HTMLInputElement).value,
        "企鹅号视频通道零回归验证短片",
      );
      assert.equal(vidCtx.counters.publishClicks, 0);
    }
  });

  it("Stage 3：B站图文动态跨子域（https://t.bilibili.com/*）与新浪微博（https://weibo.com/*）按需手势授权 + 12 图内存单次拉流与 targetAssetKeys（12 选 9）保序扇出", async () => {
    const confirmHtml = await readFile(path.join(extDir, "confirm.html"), "utf8");
    const frameOrigin = "https://video.wangjinkun333.me";

    // 构造 12 张带唯一 PNG 魔数头与页码指纹的模拟 3:4 卡片（验证跨多页单次 HTTP 拉取与 SHA-256 逐张保序）
    const cardEntries = Array.from({ length: 12 }, (_, idx) => {
      const pageNo = String(idx + 1).padStart(2, "0");
      const pngMagic = new Uint8Array([0x89, 0x50, 0x4e, 0x47, idx, idx + 1, idx + 2, idx + 3]);
      const body = makeDeterministicBytes(1_024 + idx * 32);
      const bytes = new Uint8Array(pngMagic.byteLength + body.byteLength);
      bytes.set(pngMagic, 0);
      bytes.set(body, pngMagic.byteLength);
      return {
        index: idx,
        assetKey: `image:${idx}`,
        fileName: `${pageNo}.png`,
        caption: `第 ${pageNo}/12 页：杂志切卡核心要点（编号 #${idx + 1}）`,
        bytes,
        sha256: sha256Hex(bytes),
      };
    });

    // 1. B站 video（member.bilibili.com 静态权限免弹窗） vs B站 image_set（t.bilibili.com 动态手势授权） + 新浪微博（weibo.com/d.weibo.com） + 小绿书（wechat_mp server_api 跳过）
    {
      const harness = createMockChromeHarness();
      const dispTicket = makeTicket("s3_fanout_disp");
      const dispUrl = makeDispatchTicketUrl(frameOrigin, dispTicket);
      const receiptsUrl = `${frameOrigin}/api/agent/v1/social-publish/tickets/${dispTicket}/receipts`;

      const assets: SocialPublishAsset[] = cardEntries.map((c) => {
        const assetTicket = makeTicket(`s3_card_${c.index}`);
        return {
          assetKey: c.assetKey,
          role: "image_item",
          ordinal: c.index,
          url: `${frameOrigin}/api/agent/v1/social-publish/tickets/${assetTicket}/asset`,
          fileName: c.fileName,
          mimeType: "image/png",
          sizeBytes: c.bytes.byteLength,
          caption: c.caption,
        };
      });

      // 用户在 12 张套图中为 9 图上限的新浪微博精选了首尾与核心 9 张（非连续下标，验证严格按 targetAssetKeys 顺序扇出）
      const selectedWeiboIndices = [0, 1, 2, 4, 5, 7, 8, 10, 11];
      const weiboTargetAssetKeys = selectedWeiboIndices.map((i) => `image:${i}`);

      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-s3-12cards-fanout",
        modality: "image_set",
        mode: "prefill_review",
        scheduledPublishAt: null,
        dispatchTicketUrl: dispUrl,
        receiptsTicketUrl: receiptsUrl,
        videoUrl: "",
        videoFileName: "01.png",
        mimeType: "image/png",
        sizeBytes: cardEntries.reduce((acc, c) => acc + c.bytes.byteLength, 0),
        assets,
        targets: [
          makeTarget("wechat_mp", {
            channel: "server_api",
            creatorUploadUrl: "https://mp.weixin.qq.com",
            posterUrl: "",
          }),
          makeTarget("xiaohongshu", {
            channel: "browser_extension",
            creatorUploadUrl: "https://creator.xiaohongshu.com/publish/publish?source=official",
            title: "12张杂志卡片拆解多模态系统",
            description: "小红书 18 图上限全量接收 12 张",
            tags: ["技术干货", "卡片笔记"],
            posterUrl: "",
            targetAssetKeys: cardEntries.map((c) => c.assetKey),
          }),
          makeTarget("bilibili", {
            channel: "browser_extension",
            creatorUploadUrl: "https://t.bilibili.com",
            title: "B站图文动态 12 图",
            description: "动态正文测试双井号标签",
            tags: ["B站动态", "视觉设计"],
            doubleHashTag: true,
            posterUrl: "",
            targetAssetKeys: cardEntries.map((c) => c.assetKey),
          }),
          makeTarget("weibo", {
            channel: "browser_extension",
            creatorUploadUrl: "https://weibo.com",
            title: "微博精选九宫格",
            description: "从 12 张套图中按选定顺序投递 9 张",
            tags: ["微博九宫格", "AIGC创作"],
            doubleHashTag: true,
            posterUrl: "",
            targetAssetKeys: weiboTargetAssetKeys,
          }),
        ],
      };

      const assetFetchCounts = new Map<string, number>();
      const assetByUrl = new Map(assets.map((a, idx) => [a.url, cardEntries[idx]!]));

      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        maxRawChunkBytes: 512,
        fetchImpl: async (url) => {
          if (url === dispUrl) {
            return new Response(
              JSON.stringify(
                makeServerDispatchResponse(payload, {
                  modality: "image_set",
                  dispatchTicketUrl: dispUrl,
                  receiptsTicketUrl: receiptsUrl,
                  assets,
                  targets: payload.targets.map((t) => ({
                    ...t,
                    status: t.platform === "wechat_mp" ? "prefilled" : "pending",
                    note: t.platform === "wechat_mp" ? "小绿书 newspic 已直推草稿箱" : null,
                    updatedAt: new Date().toISOString(),
                  })),
                }),
              ),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          const cardHit = assetByUrl.get(url);
          if (cardHit) {
            assetFetchCounts.set(cardHit.assetKey, (assetFetchCounts.get(cardHit.assetKey) ?? 0) + 1);
            return new Response(cardHit.bytes, {
              status: 200,
              headers: { "content-type": "image/png" },
            });
          }
          return new Response("not found", { status: 404 });
        },
      });
      bg.attach();

      let ack: Record<string, unknown> | null = null;
      harness.createTabChrome({ id: 1, url: `${frameOrigin}/` }).runtime.sendMessage(
        {
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          type: "FRAME_BRIDGE_DISPATCH",
          requestId: "req-s3-fanout",
          bridgeToken: VALID_BRIDGE_TOKEN,
          payload,
        },
        (res) => { ack = res as Record<string, unknown>; },
      );
      await new Promise((r) => setTimeout(r, 35));

      // B站图文动态（https://t.bilibili.com）与新浪微博（https://weibo.com）尚未授权 -> 必须弹出 confirm.html
      assert.equal(ack?.ok, true);
      assert.equal(ack?.awaitingConfirmation, true);
      assert.equal(ack?.awaitingPermissions, true);
      assert.equal(harness.createdTabs.length, 0);
      assert.equal(harness.createdWindows.length, 1);

      const confirmWin = harness.createdWindows[0]!;
      const confirmDom = new JSDOM(confirmHtml, { url: confirmWin.url });
      const initRes = await confirmModule.initConfirmDialog({
        doc: confirmDom.window.document,
        win: confirmDom.window as unknown as Window,
        chromeApi: harness.createConfirmChrome(confirmWin.url),
      });
      assert.equal(initRes.ok, true);
      assert.equal(confirmDom.window.document.getElementById("confirm-file-label")!.textContent, "套图文件");

      const permListText = confirmDom.window.document.getElementById("confirm-permissions-list")!.textContent ?? "";
      assert.match(permListText, /t\.bilibili\.com/);
      assert.match(permListText, /weibo\.com/);
      assert.equal(/member\.bilibili\.com/.test(permListText), false, "静态已内置的 member.bilibili.com 不应重复索权");
      assert.equal(/mp\.weixin\.qq\.com/.test(permListText), false, "小绿书 server_api 绝不索要 mp.weixin.qq.com 权限");

      // 用户点击「授权域名并开始预填」
      (confirmDom.window.document.getElementById("btn-authorize-prefill") as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 45));

      assert.equal(harness.permissionRequestCalls.length, 1);
      assert.deepEqual(
        [...harness.permissionRequestCalls[0]!].sort(),
        [
          "https://card.weibo.com/*",
          "https://d.weibo.com/*",
          "https://t.bilibili.com/*",
          "https://weibo.com/*",
        ],
      );
      assert.ok(harness.registeredScripts.has(backgroundModule.creatorScriptIdForOrigin("https://t.bilibili.com")));
      assert.ok(harness.registeredScripts.has(backgroundModule.creatorScriptIdForOrigin("https://weibo.com")));
      assert.equal(harness.createdTabs.length, 3, "应仅打开小红书、B站动态、新浪微博 3 个浏览器标签页（跳过小绿书）");

      const [xhsTab, biliTab, weiboTab] = harness.createdTabs;
      assert.equal(xhsTab!.url, "https://creator.xiaohongshu.com/publish/publish?source=official");
      assert.equal(biliTab!.url, "https://t.bilibili.com/");
      assert.equal(weiboTab!.url, "https://weibo.com/");

      // 同时连接 3 个创作者标签页：小红书（12 图批量）、B站动态（12 图 + #话题#）、微博（9 图子集串行 + #话题#）
      const xhsDom = new JSDOM(
        `<!doctype html><html><body>
          <div role="tab">上传视频</div>
          <div id="xhs-tab-img" role="tab">上传图文</div>
          <input id="xhs-vid-hidden" type="file" accept="video/mp4" />
          <div id="xhs-img-panel"></div>
        </body></html>`,
        { url: xhsTab!.url },
      );
      xhsDom.window.document.getElementById("xhs-tab-img")!.addEventListener("click", () => {
        xhsDom.window.document.getElementById("xhs-img-panel")!.innerHTML = `
          <input id="xhs-img-file" type="file" accept="image/png,image/jpeg" multiple />
          <input id="xhs-title" type="text" placeholder="填写标题会有更多赞哦" />
          <div id="xhs-editor" class="ql-editor" contenteditable="true"></div>
          <button id="xhs-pub" type="button">发布</button>
        `;
      });

      const biliDom = new JSDOM(
        `<!doctype html><html><body>
          <div class="bili-dyn-publishing">
            <button id="bili-img-trigger" type="button">图片</button>
            <input id="bili-dyn-title" type="text" placeholder="标题（选填，最多40字）" />
            <div id="bili-dyn-body" class="bili-rich-textarea__inner" contenteditable="true"></div>
            <div id="bili-img-mount"></div>
            <button id="bili-dyn-pub" type="button">发布</button>
          </div>
        </body></html>`,
        { url: biliTab!.url },
      );
      biliDom.window.document.getElementById("bili-img-trigger")!.addEventListener("click", () => {
        biliDom.window.document.getElementById("bili-img-mount")!.innerHTML = `
          <input id="bili-img-file" type="file" accept="image/png,image/jpeg" multiple />
        `;
      });

      const weiboSequentialNames: string[] = [];
      const weiboSequentialHashes: string[] = [];
      const weiboDom = new JSDOM(
        `<!doctype html><html><body>
          <section data-testid="weibo-composer">
            <textarea id="wb-text" placeholder="有什么新鲜事想分享给大家？"></textarea>
            <input id="wb-img-file" type="file" accept="image/png,image/jpeg" />
            <div id="wb-previews"></div>
            <button id="wb-send" type="button">发送</button>
          </section>
        </body></html>`,
        { url: weiboTab!.url },
      );
      const wbFileInput = weiboDom.window.document.getElementById("wb-img-file") as HTMLInputElement;
      wbFileInput.addEventListener("change", () => {
        assert.equal(wbFileInput.files?.length, 1, "新浪微博必须逐张单文件 DataTransfer 串行注入");
        const f = wbFileInput.files![0]!;
        weiboSequentialNames.push(f.name);
        void f.arrayBuffer().then((ab) => {
          weiboSequentialHashes.push(sha256Hex(new Uint8Array(ab)));
        });
        const thumb = weiboDom.window.document.createElement("div");
        thumb.className = "Composer_pic_item";
        weiboDom.window.document.getElementById("wb-previews")!.appendChild(thumb);
      });

      const c1 = contentCreatorsModule.startCreatorContentClient({
        win: xhsDom.window as unknown as Window,
        doc: xhsDom.window.document,
        chromeApi: harness.createTabChrome({ id: xhsTab!.id, url: xhsTab!.url }),
        adapters,
        adapterOptions: FAST_ADAPTER_OPTS,
      });
      const c2 = contentCreatorsModule.startCreatorContentClient({
        win: biliDom.window as unknown as Window,
        doc: biliDom.window.document,
        chromeApi: harness.createTabChrome({ id: biliTab!.id, url: biliTab!.url }),
        adapters,
        adapterOptions: FAST_ADAPTER_OPTS,
      });
      const c3 = contentCreatorsModule.startCreatorContentClient({
        win: weiboDom.window as unknown as Window,
        doc: weiboDom.window.document,
        chromeApi: harness.createTabChrome({ id: weiboTab!.id, url: weiboTab!.url }),
        adapters,
        adapterOptions: FAST_ADAPTER_OPTS,
      });

      await new Promise((r) => setTimeout(r, 260));
      c1?.stopHeartbeat();
      c2?.stopHeartbeat();
      c3?.stopHeartbeat();

      // 验证 Service Worker 内存单次拉取：12 张卡片在 3 个并发创作者标签页之间每张最多只被 HTTP 拉取 1 次！
      assert.equal(assetFetchCounts.size, 12);
      for (const [assetKey, count] of assetFetchCounts.entries()) {
        assert.equal(count, 1, `套图资产 ${assetKey} 应命中 SW 内存单次拉取缓存，实际拉取了 ${count} 次`);
      }

      // 小红书：12 张完整保序注入图片框，且隐藏视频框 0 污染
      const xhsVideoInput = xhsDom.window.document.getElementById("xhs-vid-hidden") as HTMLInputElement;
      assert.equal(xhsVideoInput.files?.length ?? 0, 0, "严禁把 PNG 套图塞入小红书隐藏视频框");
      const xhsImgInput = xhsDom.window.document.getElementById("xhs-img-file") as HTMLInputElement;
      assert.equal(xhsImgInput.files?.length, 12);
      assert.deepEqual(
        Array.from(xhsImgInput.files!).map((f) => f.name),
        cardEntries.map((c) => c.fileName),
      );

      // B站图文动态：12 张完整注入 + 双井号 #B站动态# #视觉设计#
      const biliImgInput = biliDom.window.document.getElementById("bili-img-file") as HTMLInputElement;
      assert.equal(biliImgInput.files?.length, 12);
      const biliBodyText = biliDom.window.document.getElementById("bili-dyn-body")!.textContent ?? "";
      assert.match(biliBodyText, /#B站动态#/);
      assert.match(biliBodyText, /#视觉设计#/);

      // 新浪微博：严格仅收到用户勾选的 9 张 targetAssetKeys，且 100% 按选定顺序串行注入 + 双井号 #微博九宫格#
      assert.deepEqual(
        weiboSequentialNames,
        selectedWeiboIndices.map((idx) => cardEntries[idx]!.fileName),
      );
      assert.deepEqual(
        weiboSequentialHashes,
        selectedWeiboIndices.map((idx) => cardEntries[idx]!.sha256),
      );
      const wbBodyVal = (weiboDom.window.document.getElementById("wb-text") as HTMLTextAreaElement).value;
      assert.match(wbBodyVal, /#微博九宫格#/);
      assert.match(wbBodyVal, /#AIGC创作#/);

      // 验证终态脱敏清理 targetAssetKeys / assets[].url / bridgeToken
      const rawRec = bg._state.dispatches.get("disp-s3-12cards-fanout")!;
      assert.equal(rawRec.bridgeToken, null);
      assert.equal(rawRec.dispatchTicketUrl, "");
      const rawTargets = rawRec.targets as Array<{ targetAssetKeys?: string[] }>;
      assert.equal(rawTargets.every((t) => !t.targetAssetKeys || t.targetAssetKeys.length === 0), true);
    }

    // 2. 验证 targetAssetKeys 引用未知资产键时在权威校验阶段立即 Fail-Closed 拒绝
    {
      const nowMs = Date.now();
      const dispTicket = makeTicket("s3_bad_key_disp");
      const cardTicket = makeTicket("s3_bad_key_0");
      const dispUrl = makeDispatchTicketUrl(frameOrigin, dispTicket);
      const badCheck = backgroundModule.validateAuthoritativeServerDispatch(
        {
          dispatchId: "disp-s3-bad-key",
          modality: "image_set",
          mode: "prefill_review",
          scheduledPublishAt: null,
          dispatchTicketUrl: dispUrl,
          videoUrl: "",
          videoFileName: "01.png",
          mimeType: "image/png",
          sizeBytes: 128,
          ticketExpiresAt: new Date(nowMs + 600_000).toISOString(),
          assets: [
            {
              assetKey: "image:0",
              role: "image_item",
              ordinal: 0,
              url: `${frameOrigin}/api/agent/v1/social-publish/tickets/${cardTicket}/asset`,
              fileName: "01.png",
              mimeType: "image/png",
              sizeBytes: 128,
            },
          ],
          targets: [
            makeTarget("weibo", {
              creatorUploadUrl: "https://weibo.com",
              posterUrl: "",
              targetAssetKeys: ["image:0", "image:99"],
            }),
          ],
        },
        {
          dispatchId: "disp-s3-bad-key",
          bridgeToken: VALID_BRIDGE_TOKEN,
          frameTabId: 1,
          frameOrigin,
          videoUrl: "",
          videoTicket: "",
          dispatchTicketUrl: dispUrl,
          dispatchTicket: dispTicket,
          receiptsTicketUrl: "",
        },
        { nowMs },
      );
      assert.equal(badCheck.ok, false);
      assert.match(badCheck.error ?? "", /image:99/);
    }
  });

  it("Stage 3：同路由切图文 Tab 防误塞视频框（抖音 20 字图文标题 / 视频号 wujie Shadow DOM / 快手无图文 Tab Fail-Closed 拦截）", async () => {
    function makeCardFiles(win: Window & typeof globalThis, count: number) {
      return Array.from({ length: count }, (_, i) => {
        const name = `${String(i + 1).padStart(2, "0")}.png`;
        return new win.File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, i])], name, { type: "image/png" });
      });
    }

    // 1. 抖音图文：先点「发布图文」Tab、绝不触碰同页 accept="video/*" 视频框、图文标题严格按 20 字上限裁剪（视频为 30 字）
    {
      const dyDom = new JSDOM(
        `<!doctype html><html><body>
          <div class="creator-tabs">
            <button id="dy-tab-video" role="tab" type="button">发布视频</button>
            <button id="dy-tab-image" role="tab" type="button">发布图文</button>
          </div>
          <div id="dy-video-pane">
            <input id="dy-video-only-input" type="file" accept="video/mp4,video/quicktime" />
          </div>
          <div id="dy-image-pane"></div>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.douyin.creatorUploadUrl },
      );
      const dyDoc = dyDom.window.document;
      let dyPubClicks = 0;
      dyDoc.getElementById("dy-tab-image")!.addEventListener("click", () => {
        // 保持旧视频框仍在 DOM（仅隐藏父面板），测试严格过滤视频框
        (dyDoc.getElementById("dy-video-pane") as HTMLElement).style.display = "none";
        dyDoc.getElementById("dy-image-pane")!.innerHTML = `
          <input id="dy-image-multi-input" type="file" accept="image/png,image/jpeg,image/webp" multiple />
          <input id="dy-img-title" type="text" placeholder="添加作品标题" />
          <div id="dy-img-desc" class="zone-container" contenteditable="true"></div>
          <button id="dy-img-pub" type="button">发布</button>
        `;
        dyDoc.getElementById("dy-img-pub")!.addEventListener("click", () => { dyPubClicks += 1; });
      });

      const cards15 = makeCardFiles(dyDom.window as unknown as Window & typeof globalThis, 15);
      const title26Chars = "抖音图文标题二十字上限裁剪验证测试超长部分应被截断";
      const dyRes = await adapters.runPlatformAdapter({
        doc: dyDoc,
        win: dyDom.window as unknown as Window & typeof globalThis,
        modality: "image_set",
        imageFiles: cards15,
        target: makeTarget("douyin", {
          title: title26Chars,
          description: "抖音 35 图上限支持多张杂志卡片连发",
          tags: ["图文笔记", "杂志卡片"],
          posterUrl: "",
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });

      assert.equal(dyRes.status, "prefilled");
      assert.equal((dyDoc.getElementById("dy-video-only-input") as HTMLInputElement).files?.length ?? 0, 0);
      assert.equal((dyDoc.getElementById("dy-image-multi-input") as HTMLInputElement).files?.length, 15);
      const filledDyTitle = (dyDoc.getElementById("dy-img-title") as HTMLInputElement).value;
      assert.equal([...filledDyTitle].length, 20, "抖音图文标题上限必须严格限制为 20 字");
      assert.equal(dyPubClicks, 0);
    }

    // 2. 微信视频号图文：穿透 <wujie-app> open shadowRoot 点击「发表图文」Tab，排除视频框，预填 9 图且不代勾原创声明
    {
      const wxDom = new JSDOM(`<!doctype html><html><body><wujie-app id="wj-host"></wujie-app></body></html>`, {
        url: DOMESTIC_PLATFORM_SPECS.weixin_channels.creatorUploadUrl,
      });
      const host = wxDom.window.document.getElementById("wj-host")!;
      const shadow = host.attachShadow({ mode: "open" });
      shadow.innerHTML = `
        <div class="post-tabs">
          <button id="wx-tab-vid" role="tab" type="button">发表视频</button>
          <button id="wx-tab-img" role="tab" type="button">发表图文</button>
        </div>
        <input id="wx-vid-file" type="file" accept="video/mp4" />
        <div id="wx-img-mount"></div>
      `;
      let wxPubClicks = 0;
      shadow.getElementById("wx-tab-img")!.addEventListener("click", () => {
        shadow.getElementById("wx-img-mount")!.innerHTML = `
          <input id="wx-img-file" type="file" accept="image/png,image/jpeg" multiple />
          <input id="wx-short-title" type="text" placeholder="概括主要内容，字数建议6-16个字符" />
          <div id="wx-desc" class="input-editor" contenteditable="true"></div>
          <label><input id="wx-orig" type="checkbox" />声明原创</label>
          <button id="wx-pub" type="button">发表</button>
        `;
        shadow.getElementById("wx-pub")!.addEventListener("click", () => { wxPubClicks += 1; });
      });

      const cards9 = makeCardFiles(wxDom.window as unknown as Window & typeof globalThis, 9);
      const wxRes = await adapters.runPlatformAdapter({
        doc: wxDom.window.document,
        win: wxDom.window as unknown as Window & typeof globalThis,
        modality: "image_set",
        imageFiles: cards9,
        target: makeTarget("weixin_channels", {
          title: "帧间九图卡片实录",
          description: "视频号图文九宫格同步测试",
          tags: ["视觉笔记"],
          declareOriginal: true,
          posterUrl: "",
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });

      assert.equal(wxRes.status, "prefilled");
      assert.equal((shadow.getElementById("wx-vid-file") as HTMLInputElement).files?.length ?? 0, 0);
      assert.equal((shadow.getElementById("wx-img-file") as HTMLInputElement).files?.length, 9);
      assert.equal((shadow.getElementById("wx-short-title") as HTMLInputElement).value, "帧间九图卡片实录");
      assert.equal((shadow.getElementById("wx-orig") as HTMLInputElement).checked, false, "prefill_review 绝不代勾原创协议");
      assert.equal(wxPubClicks, 0);
    }

    // 3. 快手（cp.kuaishou.com）：
    //    3a. 当前账号未灰度 Web 图文 Tab（页面仅有视频上传框） -> 必须明确返回 failed 诊断，严禁把 PNG 塞入视频框！
    {
      const ksNoTabDom = new JSDOM(
        `<!doctype html><html><body>
          <div class="ks-tabs"><div role="tab">发布视频</div></div>
          <input id="ks-only-video" type="file" accept="video/mp4,.mp4,.mov" />
          <div id="work-description-edit" contenteditable="true"></div>
          <button type="button">发布</button>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.kuaishou.creatorUploadUrl },
      );
      const ksCards = makeCardFiles(ksNoTabDom.window as unknown as Window & typeof globalThis, 4);
      const ksFailRes = await adapters.runPlatformAdapter({
        doc: ksNoTabDom.window.document,
        win: ksNoTabDom.window as unknown as Window & typeof globalThis,
        modality: "image_set",
        imageFiles: ksCards,
        target: makeTarget("kuaishou", { posterUrl: "" }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });

      assert.equal(ksFailRes.status, "failed");
      assert.match(ksFailRes.note ?? "", /未开放图文入口/);
      assert.equal(
        (ksNoTabDom.window.document.getElementById("ks-only-video") as HTMLInputElement).files?.length ?? 0,
        0,
        "快手无图文 Tab 时严禁回退将 PNG 注入视频上传框",
      );
    }

    //    3b. 已灰度「发布图文」Tab 的快手账号 -> 正常切 Tab 批量注入 1..9 图并预填文案
    {
      const ksOkDom = new JSDOM(
        `<!doctype html><html><body>
          <div class="ks-tabs">
            <button id="ks-tab-vid" role="tab" type="button">发布视频</button>
            <button id="ks-tab-img" role="tab" type="button">发布图文</button>
          </div>
          <input id="ks-vid-input" type="file" accept="video/mp4" />
          <div id="ks-img-stage"></div>
        </body></html>`,
        { url: DOMESTIC_PLATFORM_SPECS.kuaishou.creatorUploadUrl },
      );
      ksOkDom.window.document.getElementById("ks-tab-img")!.addEventListener("click", () => {
        ksOkDom.window.document.getElementById("ks-img-stage")!.innerHTML = `
          <input id="ks-img-input" type="file" accept="image/png,image/jpeg" multiple />
          <input id="ks-img-title" type="text" placeholder="填写标题（选填，最多30字）" />
          <div id="work-description-edit" contenteditable="true"></div>
          <button id="ks-pub-btn" type="button">发布</button>
        `;
      });
      const ksCards6 = makeCardFiles(ksOkDom.window as unknown as Window & typeof globalThis, 6);
      const ksOkRes = await adapters.runPlatformAdapter({
        doc: ksOkDom.window.document,
        win: ksOkDom.window as unknown as Window & typeof globalThis,
        modality: "image_set",
        imageFiles: ksCards6,
        target: makeTarget("kuaishou", {
          title: "快手六图杂志卡片分享",
          description: "图文 Tab 灰度账号正常注入",
          tags: ["快手图文"],
          posterUrl: "",
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });

      assert.equal(ksOkRes.status, "prefilled");
      assert.equal((ksOkDom.window.document.getElementById("ks-vid-input") as HTMLInputElement).files?.length ?? 0, 0);
      assert.equal((ksOkDom.window.document.getElementById("ks-img-input") as HTMLInputElement).files?.length, 6);
    }
  });

  it("Stage 3：新浪微博（9 图动态重挂载 input 串行保序 + 高清视频双模态）+ 企鹅号组图逐行图注 + 大鱼号图集 + 微头条/知乎想法/百家动态/光合/生活号+ 全矩阵 DOM 预填", async () => {
    function buildOrderedPngFiles(win: Window & typeof globalThis, count: number) {
      return Array.from({ length: count }, (_, idx) => {
        const label = `P${idx + 1}.png`;
        return new win.File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, idx + 1])], label, { type: "image/png" });
      });
    }

    // 1a. 新浪微博 9 图：每次上传后销毁旧 <input type="file"> 并异步挂载新 input 与缩略图，且下方存在信息流评论框干扰 -> 100% 锁死 P1..P9 顺序且不误填评论框
    {
      const wbDom = new JSDOM(
        `<!doctype html><html><body>
          <div id="homeWrap">
            <div class="Composer_wrap">
              <textarea id="wb-main-editor" placeholder="有什么新鲜事想分享给大家？"></textarea>
              <button id="wb-open-pic" type="button">图片</button>
              <div id="wb-upload-slot"></div>
              <div id="wb-thumb-list"></div>
              <button id="wb-main-send" type="button">发送</button>
            </div>
          </div>
          <section class="feed-stream">
            <textarea id="wb-feed-comment" placeholder="发布你的评论"></textarea>
          </section>
        </body></html>`,
        { url: "https://weibo.com" },
      );
      const wbDoc = wbDom.window.document;
      const mountedOrder: string[] = [];
      let wbSendClicks = 0;
      let remountSeq = 0;
      wbDoc.getElementById("wb-main-send")!.addEventListener("click", () => { wbSendClicks += 1; });

      const mountFreshWeiboInput = () => {
        remountSeq += 1;
        const slot = wbDoc.getElementById("wb-upload-slot")!;
        slot.innerHTML = `<input id="wb-dynamic-file-${remountSeq}" type="file" accept="image/png,image/jpeg" />`;
        const inp = slot.querySelector("input") as HTMLInputElement;
        inp.addEventListener("change", () => {
          assert.equal(inp.files?.length, 1, "每次必须仅向当前活跃 input 投递 1 张图片");
          const fileName = inp.files![0]!.name;
          // 模拟 React 上传组件在 change 后立即销毁当前 input，并在异步上传回调完成后才渲染缩略图并重挂载下一张 input
          inp.remove();
          setTimeout(() => {
            mountedOrder.push(fileName);
            const item = wbDoc.createElement("div");
            item.className = "woo-picture-slot";
            wbDoc.getElementById("wb-thumb-list")!.appendChild(item);
            if (mountedOrder.length < 9) {
              mountFreshWeiboInput();
            }
          }, 8);
        });
      };

      wbDoc.getElementById("wb-open-pic")!.addEventListener("click", () => {
        mountFreshWeiboInput();
      });

      const files9 = buildOrderedPngFiles(wbDom.window as unknown as Window & typeof globalThis, 9);
      const wbRes = await adapters.runPlatformAdapter({
        doc: wbDoc,
        win: wbDom.window as unknown as Window & typeof globalThis,
        modality: "image_set",
        imageFiles: files9,
        target: makeTarget("weibo", {
          creatorUploadUrl: "https://weibo.com",
          title: "碳黑杂志风九宫格",
          description: "单实例 Chromium 连拍直出",
          tags: ["设计系统", "杂志切卡"],
          doubleHashTag: true,
          posterUrl: "",
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: { ...FAST_ADAPTER_OPTS, uploadInputTimeoutMs: 160 },
      });

      assert.equal(wbRes.status, "prefilled");
      assert.deepEqual(
        mountedOrder,
        ["P1.png", "P2.png", "P3.png", "P4.png", "P5.png", "P6.png", "P7.png", "P8.png", "P9.png"],
        "即使每次重挂载 input 且异步渲染缩略图，P1..P9 阅读顺序也必须 100% 锁死",
      );
      assert.equal((wbDoc.getElementById("wb-feed-comment") as HTMLTextAreaElement).value, "", "严禁误填微博信息流评论框");
      const wbMainText = (wbDoc.getElementById("wb-main-editor") as HTMLTextAreaElement).value;
      assert.match(wbMainText, /【碳黑杂志风九宫格】/);
      assert.match(wbMainText, /#设计系统#/);
      assert.match(wbMainText, /#杂志切卡#/);
      assert.equal(wbSendClicks, 0);
    }

    // 1b. 新浪微博高清视频模式（https://weibo.com/upload/channel）：视频 File + 封面 File + <=40 字标题 + #话题#
    {
      const wbVidDom = new JSDOM(
        `<!doctype html><html><body>
          <input id="wb-v-file" type="file" accept="video/mp4" />
          <input id="wb-v-cover" type="file" accept="image/png" />
          <input id="wb-v-title" type="text" placeholder="填写标题（0-40字）" />
          <textarea id="wb-v-desc" placeholder="有什么新鲜事想分享给大家？"></textarea>
          <button id="wb-v-pub" type="button">发布</button>
        </body></html>`,
        { url: "https://weibo.com/upload/channel" },
      );
      let wbVidPubClicks = 0;
      wbVidDom.window.document.getElementById("wb-v-pub")!.addEventListener("click", () => { wbVidPubClicks += 1; });
      const wbVidRes = await adapters.runPlatformAdapter({
        doc: wbVidDom.window.document,
        win: wbVidDom.window as unknown as Window & typeof globalThis,
        modality: "video",
        videoFile: new wbVidDom.window.File([makeDeterministicBytes(512)], "weibo-hd.mp4", { type: "video/mp4" }),
        posterFile: new wbVidDom.window.File([new Uint8Array([1, 2])], "weibo-cover.png", { type: "image/png" }),
        target: makeTarget("weibo", {
          creatorUploadUrl: "https://weibo.com/upload/channel",
          title: "新浪微博高清视频直传测试",
          description: "配乐动态图集高清版",
          tags: ["微博视频"],
          doubleHashTag: true,
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(wbVidRes.status, "prefilled");
      assert.equal((wbVidDom.window.document.getElementById("wb-v-file") as HTMLInputElement).files?.[0]?.name, "weibo-hd.mp4");
      assert.equal((wbVidDom.window.document.getElementById("wb-v-cover") as HTMLInputElement).files?.[0]?.name, "weibo-cover.png");
      assert.equal((wbVidDom.window.document.getElementById("wb-v-title") as HTMLInputElement).value, "新浪微博高清视频直传测试");
      assert.match((wbVidDom.window.document.getElementById("wb-v-desc") as HTMLTextAreaElement).value, /#微博视频#/);
      assert.equal(wbVidPubClicks, 0);
    }

    // 2. 企鹅号组图（om.qq.com，modality: "image_set"）：< 3 张拒绝 + 4 张串行保序注入 + 按 DOM 行序逐行填写 5..200 字图片图注
    {
      const omGalDom = new JSDOM(
        `<!doctype html><html><body>
          <nav>
            <button id="om-btn-vid" type="button">视频发布</button>
            <button id="om-btn-art" type="button">图文发布</button>
            <button id="om-btn-gal" type="button">组图发布</button>
          </nav>
          <main id="om-gal-stage"></main>
        </body></html>`,
        { url: "https://om.qq.com/main" },
      );
      const omDoc = omGalDom.window.document;
      let omGalPubClicks = 0;

      // 少于 3 张时前置拒绝
      const tooFewRes = await adapters.runPlatformAdapter({
        doc: omDoc,
        win: omGalDom.window as unknown as Window & typeof globalThis,
        modality: "image_set",
        imageFiles: buildOrderedPngFiles(omGalDom.window as unknown as Window & typeof globalThis, 2),
        target: makeTarget("penguin", { posterUrl: "" }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(tooFewRes.status, "failed");
      assert.match(tooFewRes.note ?? "", /至少需要 3 张/);

      omDoc.getElementById("om-btn-gal")!.addEventListener("click", () => {
        omDoc.getElementById("om-gal-stage")!.innerHTML = `
          <input id="om-gal-title" type="text" placeholder="请输入组图标题（6-30字）" />
          <input id="om-gal-file" type="file" accept="image/png,image/jpeg" />
          <div id="om-gal-rows"></div>
          <input id="om-gal-tag" type="text" placeholder="按回车键添加标签" />
          <button id="om-gal-pub" type="button">发布</button>
        `;
        omDoc.getElementById("om-gal-pub")!.addEventListener("click", () => { omGalPubClicks += 1; });
        const galInp = omDoc.getElementById("om-gal-file") as HTMLInputElement;
        galInp.addEventListener("change", () => {
          const f = galInp.files?.[0];
          if (!f) return;
          const row = omDoc.createElement("div");
          row.className = "gallery-item";
          row.setAttribute("data-file-name", f.name);
          row.innerHTML = `<textarea class="row-caption" placeholder="请输入图片描述（5-200字）"></textarea>`;
          omDoc.getElementById("om-gal-rows")!.appendChild(row);
        });
      });

      const galFiles4 = buildOrderedPngFiles(omGalDom.window as unknown as Window & typeof globalThis, 4);
      const galCaptions4 = [
        "第一张封面：系统总体架构鸟瞰图与分层职责说明",
        "第二张核心：禁网沙盒单实例 Chromium 连拍流水线",
        "第三张核心：SQLite 写事务与外部网络请求解耦机制",
        "第四张收尾：16 平台三大体裁完整分发矩阵清单",
      ];
      const omGalRes = await adapters.runPlatformAdapter({
        doc: omDoc,
        win: omGalDom.window as unknown as Window & typeof globalThis,
        modality: "image_set",
        imageFiles: galFiles4,
        imageCaptions: galCaptions4,
        target: makeTarget("penguin", {
          title: "帧间多模态架构组图深度图解",
          description: "组图总体摘要",
          tags: ["系统架构", "图解技术"],
          posterUrl: "",
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });

      assert.equal(omGalRes.status, "prefilled");
      assert.equal((omDoc.getElementById("om-gal-title") as HTMLInputElement).value, "帧间多模态架构组图深度图解");
      const renderedRows = Array.from(omDoc.querySelectorAll(".gallery-item"));
      assert.equal(renderedRows.length, 4);
      assert.deepEqual(
        renderedRows.map((r) => r.getAttribute("data-file-name")),
        ["P1.png", "P2.png", "P3.png", "P4.png"],
      );
      assert.deepEqual(
        renderedRows.map((r) => (r.querySelector("textarea") as HTMLTextAreaElement).value),
        galCaptions4,
        "企鹅号组图必须按 DOM 图片行序逐行精准填入对应图注",
      );
      assert.equal(omGalPubClicks, 0);
    }

    // 3. 大鱼号图集（1 封面框 + 正文内页串行框）、微头条、知乎想法（发想法弹窗）、百家号动态（#话题#）、淘宝光合图文、支付宝生活号+图集
    {
      // 3a. 大鱼号图集：P1 注入封面框，P2..P4 串行注入内页框
      const dyuDom = new JSDOM(
        `<!doctype html><html><body>
          <div role="tab">短视频</div>
          <div id="dyu-atlas-tab" role="tab">图集</div>
          <div id="dyu-atlas-stage"></div>
        </body></html>`,
        { url: "https://mp.dayu.com" },
      );
      const dyuBodyInjected: string[] = [];
      dyuDom.window.document.getElementById("dyu-atlas-tab")!.addEventListener("click", () => {
        dyuDom.window.document.getElementById("dyu-atlas-stage")!.innerHTML = `
          <div class="atlas-cover"><input id="dyu-cover-inp" type="file" accept="image/png" /></div>
          <div class="atlas-body"><input id="dyu-body-inp" type="file" accept="image/png" /></div>
          <input id="dyu-title" type="text" placeholder="请输入图集标题（5-30字）" />
          <textarea id="dyu-desc" placeholder="图集简介（最多200字）"></textarea>
          <button id="dyu-pub" type="button">发表</button>
        `;
        const bodyInp = dyuDom.window.document.getElementById("dyu-body-inp") as HTMLInputElement;
        bodyInp.addEventListener("change", () => {
          if (bodyInp.files?.[0]) {
            dyuBodyInjected.push(bodyInp.files[0].name);
            const preview = dyuDom.window.document.createElement("div");
            preview.className = "pic-item";
            dyuDom.window.document.getElementById("dyu-atlas-stage")!.appendChild(preview);
          }
        });
      });

      const dyuRes = await adapters.runPlatformAdapter({
        doc: dyuDom.window.document,
        win: dyuDom.window as unknown as Window & typeof globalThis,
        modality: "image_set",
        imageFiles: buildOrderedPngFiles(dyuDom.window as unknown as Window & typeof globalThis, 4),
        target: makeTarget("dayu", {
          title: "大鱼号精选四图杂志卡片图集",
          description: "首张自动作封面，后三张按序进内页",
          tags: ["图集测试"],
          posterUrl: "",
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(dyuRes.status, "prefilled");
      assert.equal((dyuDom.window.document.getElementById("dyu-cover-inp") as HTMLInputElement).files?.[0]?.name, "P1.png");
      assert.deepEqual(dyuBodyInjected, ["P2.png", "P3.png", "P4.png"]);

      // 3b. 今日头条微头条（mp.toutiao.com/profile_v4/weitoutiao/publish）
      const wttDom = new JSDOM(
        `<!doctype html><html><body>
          <div class="weitoutiao-editor"><div id="wtt-body" class="ProseMirror" contenteditable="true"></div></div>
          <input id="wtt-img" type="file" accept="image/png,image/jpeg" multiple />
          <button id="wtt-pub" type="button">发布</button>
        </body></html>`,
        { url: "https://mp.toutiao.com/profile_v4/weitoutiao/publish" },
      );
      const wttRes = await adapters.runPlatformAdapter({
        doc: wttDom.window.document,
        win: wttDom.window as unknown as Window & typeof globalThis,
        modality: "image_set",
        imageFiles: buildOrderedPngFiles(wttDom.window as unknown as Window & typeof globalThis, 3),
        target: makeTarget("toutiao", {
          creatorUploadUrl: "https://mp.toutiao.com/profile_v4/weitoutiao/publish",
          title: "微头条卡片速览",
          description: "三条核心架构结论",
          tags: ["微头条"],
          posterUrl: "",
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(wttRes.status, "prefilled");
      assert.equal((wttDom.window.document.getElementById("wtt-img") as HTMLInputElement).files?.length, 3);
      assert.match(wttDom.window.document.getElementById("wtt-body")!.textContent ?? "", /#微头条/);

      // 3c. 知乎想法（https://www.zhihu.com：点击「发想法」唤起 Modal 后串行保序注入）
      const zhPinDom = new JSDOM(
        `<!doctype html><html><body>
          <header><input id="zh-top-search" type="search" placeholder="搜索知乎内容" /></header>
          <button id="zh-open-pin" type="button">发想法</button>
          <div id="zh-modal-root"></div>
        </body></html>`,
        { url: "https://www.zhihu.com" },
      );
      const zhPinInjected: string[] = [];
      zhPinDom.window.document.getElementById("zh-open-pin")!.addEventListener("click", () => {
        zhPinDom.window.document.getElementById("zh-modal-root")!.innerHTML = `
          <div class="PinModal" role="dialog" aria-label="发想法">
            <div id="zh-pin-editor" contenteditable="true" placeholder="分享你此刻的想法..."></div>
            <input id="zh-pin-file" type="file" accept="image/png,image/jpeg" />
            <button id="zh-pin-pub" type="button">发布</button>
          </div>
        `;
        const pinInp = zhPinDom.window.document.getElementById("zh-pin-file") as HTMLInputElement;
        pinInp.addEventListener("change", () => {
          if (pinInp.files?.[0]) {
            zhPinInjected.push(pinInp.files[0].name);
            const preview = zhPinDom.window.document.createElement("div");
            preview.className = "pic-item";
            zhPinDom.window.document.querySelector(".PinModal")!.appendChild(preview);
          }
        });
      });
      const zhPinRes = await adapters.runPlatformAdapter({
        doc: zhPinDom.window.document,
        win: zhPinDom.window as unknown as Window & typeof globalThis,
        modality: "image_set",
        imageFiles: buildOrderedPngFiles(zhPinDom.window as unknown as Window & typeof globalThis, 3),
        target: makeTarget("zhihu", {
          creatorUploadUrl: "https://www.zhihu.com",
          title: "知乎想法三图速记",
          description: "弹窗隔离与串行保序验证",
          tags: ["知乎想法"],
          posterUrl: "",
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(zhPinRes.status, "prefilled");
      assert.deepEqual(zhPinInjected, ["P1.png", "P2.png", "P3.png"]);
      assert.equal((zhPinDom.window.document.getElementById("zh-top-search") as HTMLInputElement).value, "");

      // 3d. 百家号动态（type=events，#话题# 双井号）、淘宝光合图文、支付宝生活号+图集
      const bjhEvDom = new JSDOM(
        `<!doctype html><html><body>
          <textarea id="bjh-ev-text" placeholder="分享新鲜动态..."></textarea>
          <input id="bjh-ev-img" type="file" accept="image/png,image/jpeg" multiple />
          <button type="button">发布</button>
        </body></html>`,
        { url: "https://baijiahao.baidu.com/builder/rc/edit?type=events" },
      );
      const bjhEvRes = await adapters.runPlatformAdapter({
        doc: bjhEvDom.window.document,
        win: bjhEvDom.window as unknown as Window & typeof globalThis,
        modality: "image_set",
        imageFiles: buildOrderedPngFiles(bjhEvDom.window as unknown as Window & typeof globalThis, 3),
        target: makeTarget("baijiahao", {
          creatorUploadUrl: "https://baijiahao.baidu.com/builder/rc/edit?type=events",
          title: "",
          description: "百家号动态九宫格测试",
          tags: ["百家动态"],
          doubleHashTag: true,
          posterUrl: "",
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(bjhEvRes.status, "prefilled");
      assert.equal((bjhEvDom.window.document.getElementById("bjh-ev-img") as HTMLInputElement).files?.length, 3);
      assert.match((bjhEvDom.window.document.getElementById("bjh-ev-text") as HTMLTextAreaElement).value, /#百家动态#/);

      const ghImgDom = new JSDOM(
        `<!doctype html><html><body>
          <button id="gh-img-entry" type="button">发布图文</button>
          <div id="gh-img-stage"></div>
        </body></html>`,
        { url: "https://creator.guanghe.taobao.com" },
      );
      ghImgDom.window.document.getElementById("gh-img-entry")!.addEventListener("click", () => {
        ghImgDom.window.document.getElementById("gh-img-stage")!.innerHTML = `
          <input id="gh-i-file" type="file" accept="image/png,image/jpeg" multiple />
          <input id="gh-i-title" type="text" placeholder="填写标题" />
          <textarea id="gh-i-desc" placeholder="添加正文描述（10-1000字）"></textarea>
          <button type="button">发布</button>
        `;
      });
      const ghImgRes = await adapters.runPlatformAdapter({
        doc: ghImgDom.window.document,
        win: ghImgDom.window as unknown as Window & typeof globalThis,
        modality: "image_set",
        imageFiles: buildOrderedPngFiles(ghImgDom.window as unknown as Window & typeof globalThis, 4),
        target: makeTarget("taobao_guanghe", {
          title: "光合四图好物测评卡片",
          description: "满足至少十个字以上的淘宝光合图文正文描述要求。",
          tags: ["好物种草"],
          posterUrl: "",
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(ghImgRes.status, "prefilled");
      assert.equal((ghImgDom.window.document.getElementById("gh-i-file") as HTMLInputElement).files?.length, 4);

      const apImgDom = new JSDOM(
        `<!doctype html><html><body>
          <a id="ap-img-entry" href="#album">发图集</a>
          <div id="ap-img-stage"></div>
        </body></html>`,
        { url: "https://s.alipay.com" },
      );
      apImgDom.window.document.getElementById("ap-img-entry")!.addEventListener("click", () => {
        apImgDom.window.document.getElementById("ap-img-stage")!.innerHTML = `
          <input id="ap-i-file" type="file" accept="image/png,image/jpeg" multiple />
          <input id="ap-i-title" type="text" placeholder="请输入图集标题" />
          <textarea id="ap-i-desc" placeholder="请输入图集描述（最多300字）"></textarea>
          <button type="button">发布</button>
        `;
      });
      const apImgRes = await adapters.runPlatformAdapter({
        doc: apImgDom.window.document,
        win: apImgDom.window as unknown as Window & typeof globalThis,
        modality: "image_set",
        imageFiles: buildOrderedPngFiles(apImgDom.window as unknown as Window & typeof globalThis, 5),
        target: makeTarget("alipay_life", {
          title: "生活号五图卡片攻略",
          description: "支".repeat(295),
          tags: ["生活攻略", "超出预算外不溢出的标签"],
          posterUrl: "",
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(apImgRes.status, "prefilled");
      assert.equal((apImgDom.window.document.getElementById("ap-i-file") as HTMLInputElement).files?.length, 5);
      assert.ok([...(apImgDom.window.document.getElementById("ap-i-desc") as HTMLTextAreaElement).value].length <= 300);
    }
  });

  it("Stage 4：podcast_rss（小宇宙/喜马拉雅/小红书播客/微博播客）严格跳过 + 公众号 podcast_episode 按需手势授权 + 4 台闭环播客（TME声播 / 网易播客声音 / 番茄音频 / 公众号独立音频）音频与封面零串槽预填", async () => {
    const confirmHtml = await readFile(path.join(extDir, "confirm.html"), "utf8");
    const frameOrigin = "https://video.wangjinkun333.me";

    // 构造模拟 .m4a (audio/mp4) 播客单集音频与 1400×1400 1:1 封面字节流
    const m4aBytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20, ...makeDeterministicBytes(6_144)]);
    const m4aSha256 = sha256Hex(m4aBytes);
    const coverPngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...makeDeterministicBytes(1_024)]);
    const coverSha256 = sha256Hex(coverPngBytes);

    const shownotesText = [
      "本期深度对谈多模态音视频工作流与自托管 Podcast RSS 2.0 架构。",
      "",
      "00:00 开场与问题背景",
      "04:15 为什么 -16 LUFS 是播客行业黄金响度标准",
      "18:40 自托管 RSS 一源四同步与闭环平台破局",
    ].join("\n");

    // 1. 混合投递 8 大播客阵地（4 台 podcast_rss + 4 台 browser_extension）：
    //    严格跳过全部 4 台 podcast_rss（0 标签页、0 权限请求），仅手势授权并向 4 台闭环 Web 后台单次拉流扇出 .m4a 与 1:1 封面
    {
      const harness = createMockChromeHarness();
      const dispTicket = makeTicket("s4_pod_disp");
      const audioTicket = makeTicket("s4_pod_m4a");
      const coverTicket = makeTicket("s4_pod_cov");
      const dispUrl = makeDispatchTicketUrl(frameOrigin, dispTicket);
      const audioAssetUrl = `${frameOrigin}/api/agent/v1/social-publish/tickets/${audioTicket}/asset`;
      const coverAssetUrl = `${frameOrigin}/api/agent/v1/social-publish/tickets/${coverTicket}/asset`;

      const assets: SocialPublishAsset[] = [
        {
          assetKey: "audio_master",
          role: "audio_master",
          ordinal: 0,
          url: audioAssetUrl,
          fileName: "ep01-architecture.m4a",
          mimeType: "audio/mp4",
          sizeBytes: m4aBytes.byteLength,
        },
        {
          assetKey: "poster",
          role: "poster",
          ordinal: 1,
          url: coverAssetUrl,
          fileName: "ep01-cover-1400.png",
          mimeType: "image/png",
          sizeBytes: coverPngBytes.byteLength,
        },
      ];

      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-s4-podcast-mixed",
        modality: "podcast_episode",
        mode: "prefill_review",
        scheduledPublishAt: null,
        dispatchTicketUrl: dispUrl,
        videoUrl: "",
        videoFileName: "ep01-architecture.m4a",
        mimeType: "audio/mp4",
        sizeBytes: m4aBytes.byteLength,
        assets,
        targets: [
          makeTarget("xiaoyuzhou", {
            channel: "podcast_rss",
            creatorUploadUrl: "https://podcaster.xiaoyuzhoufm.com",
            posterUrl: "",
          }),
          makeTarget("ximalaya", {
            channel: "podcast_rss",
            creatorUploadUrl: "https://studio.ximalaya.com",
            posterUrl: "",
          }),
          makeTarget("xiaohongshu", {
            channel: "podcast_rss",
            creatorUploadUrl: "https://creator.xiaohongshu.com/publish/publish?source=official",
            posterUrl: "",
          }),
          makeTarget("weibo", {
            channel: "podcast_rss",
            creatorUploadUrl: "https://weibo.com",
            posterUrl: "",
          }),
          makeTarget("tme_podcast", {
            channel: "browser_extension",
            creatorUploadUrl: "https://mp.tencentmusic.com",
            title: "EP01 帧间播客：多模态系统架构与自托管 RSS",
            description: shownotesText,
            tags: ["技术播客", "软件工程"],
            posterUrl: "",
          }),
          makeTarget("netease_creator", {
            channel: "browser_extension",
            creatorUploadUrl: "https://creator.music.163.com",
            title: "EP01 帧间播客：多模态系统架构与自托管 RSS",
            description: shownotesText,
            tags: ["播客对谈"],
            posterUrl: "",
          }),
          makeTarget("tomato_audio", {
            channel: "browser_extension",
            creatorUploadUrl: "https://www.novelfm.com/creator/dashboard",
            title: "EP01 帧间播客：多模态系统架构与自托管 RSS",
            description: shownotesText,
            tags: ["有声节目"],
            posterUrl: "",
          }),
          makeTarget("wechat_mp", {
            channel: "browser_extension",
            creatorUploadUrl: "https://mp.weixin.qq.com",
            title: "EP01 帧间播客：公众号独立音频特别节目",
            description: shownotesText,
            tags: [],
            posterUrl: "",
          }),
        ],
      };

      const fetchHits = { audio: 0, cover: 0 };
      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        maxRawChunkBytes: 2_048,
        fetchImpl: async (url) => {
          if (url === dispUrl) {
            return new Response(
              JSON.stringify(
                makeServerDispatchResponse(payload, {
                  modality: "podcast_episode",
                  dispatchTicketUrl: dispUrl,
                  assets,
                  targets: payload.targets.map((t) => ({
                    ...t,
                    status: t.channel === "podcast_rss" ? "prefilled" : "pending",
                    note: t.channel === "podcast_rss" ? "已写入自托管 Podcast RSS 2.0 订阅源" : null,
                    updatedAt: new Date().toISOString(),
                  })),
                }),
              ),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url === audioAssetUrl) {
            fetchHits.audio += 1;
            return new Response(m4aBytes, { status: 200, headers: { "content-type": "audio/mp4" } });
          }
          if (url === coverAssetUrl) {
            fetchHits.cover += 1;
            return new Response(coverPngBytes, { status: 200, headers: { "content-type": "image/png" } });
          }
          return new Response("not found", { status: 404 });
        },
      });
      bg.attach();

      let ack: Record<string, unknown> | null = null;
      harness.createTabChrome({ id: 1, url: `${frameOrigin}/` }).runtime.sendMessage(
        {
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          type: "FRAME_BRIDGE_DISPATCH",
          requestId: "req-s4-podcast-mixed",
          bridgeToken: VALID_BRIDGE_TOKEN,
          payload,
        },
        (res) => { ack = res as Record<string, unknown>; },
      );
      await new Promise((r) => setTimeout(r, 35));

      assert.equal(ack?.ok, true);
      assert.equal(ack?.awaitingConfirmation, true);
      assert.equal(ack?.awaitingPermissions, true);
      assert.equal(harness.createdTabs.length, 0);
      assert.equal(harness.createdWindows.length, 1);

      const confirmWin = harness.createdWindows[0]!;
      const confirmDom = new JSDOM(confirmHtml, { url: confirmWin.url });
      const initRes = await confirmModule.initConfirmDialog({
        doc: confirmDom.window.document,
        win: confirmDom.window as unknown as Window,
        chromeApi: harness.createConfirmChrome(confirmWin.url),
      });
      assert.equal(initRes.ok, true);
      assert.equal(confirmDom.window.document.getElementById("confirm-file-label")!.textContent, "播客音频");

      const permText = confirmDom.window.document.getElementById("confirm-permissions-list")!.textContent ?? "";
      // 严禁为 podcast_rss 通道的小宇宙、喜马拉雅、微博播客申请浏览器主机权限！
      assert.equal(/xiaoyuzhoufm\.com/.test(permText), false, "podcast_rss 小宇宙绝不申请浏览器权限");
      assert.equal(/ximalaya\.com/.test(permText), false, "podcast_rss 喜马拉雅绝不申请浏览器权限");
      assert.equal(/weibo\.com/.test(permText), false, "podcast_rss 微博播客绝不申请浏览器权限");
      // 公众号在 podcast_episode 模态下走 PC Web 独立音频预填，必须按需申请 mp.weixin.qq.com
      assert.match(permText, /mp\.tencentmusic\.com/);
      assert.match(permText, /creator\.music\.163\.com/);
      assert.match(permText, /novelfm\.com/);
      assert.match(permText, /mp\.weixin\.qq\.com/);

      (confirmDom.window.document.getElementById("btn-authorize-prefill") as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 45));

      assert.equal(harness.permissionRequestCalls.length, 1);
      assert.deepEqual(
        [...harness.permissionRequestCalls[0]!].sort(),
        [
          "https://creator.music.163.com/*",
          "https://mp.tencentmusic.com/*",
          "https://mp.weixin.qq.com/*",
          "https://musician.163.com/*",
          "https://www.novelfm.com/*",
        ],
      );
      assert.equal(harness.createdTabs.length, 4, "应严格仅打开 4 台闭环播客标签页（跳过全部 4 台 podcast_rss 目标）");

      const [tmeTab, neteaseTab, tomatoTab, wxAudioTab] = harness.createdTabs;
      assert.equal(tmeTab!.url, "https://mp.tencentmusic.com/");
      assert.equal(neteaseTab!.url, "https://creator.music.163.com/");
      assert.equal(tomatoTab!.url, "https://www.novelfm.com/creator/dashboard");
      assert.equal(wxAudioTab!.url, "https://mp.weixin.qq.com/");

      // 刻意将封面图片 <input type="file" accept="image/*"> 放在音频 <input type="file" accept="audio/*"> 前面，严苛测试防串槽！
      function mountClosedPodcastDom(tabUrl: string, entryText: string) {
        const dom = new JSDOM(
          `<!doctype html><html><body>
            <button id="pod-entry" type="button">${entryText}</button>
            <main id="pod-stage"></main>
          </body></html>`,
          { url: tabUrl },
        );
        let pubClicks = 0;
        dom.window.document.getElementById("pod-entry")!.addEventListener("click", () => {
          dom.window.document.getElementById("pod-stage")!.innerHTML = `
            <div class="cover-box">
              <label>单集封面（1:1）</label>
              <input id="pod-cover-first" type="file" accept="image/png,image/jpeg" />
            </div>
            <div class="audio-box">
              <label>上传单集音频</label>
              <input id="pod-audio-second" type="file" accept="audio/mpeg,audio/mp4,.mp3,.m4a,.wav" />
            </div>
            <input id="pod-title" type="text" placeholder="请输入单集标题" />
            <textarea id="pod-shownotes" placeholder="请输入单集简介 / Shownotes"></textarea>
            <label><input id="pod-aigc" type="checkbox" />AIGC 合成声明</label>
            <button id="pod-submit" type="button">发布</button>
          `;
          dom.window.document.getElementById("pod-submit")!.addEventListener("click", () => { pubClicks += 1; });
        });
        return { dom, getPubClicks: () => pubClicks };
      }

      const tmeUi = mountClosedPodcastDom(tmeTab!.url, "发布节目");
      const neUi = mountClosedPodcastDom(neteaseTab!.url, "发布声音");
      const tomUi = mountClosedPodcastDom(tomatoTab!.url, "上传音频");
      const wxUi = mountClosedPodcastDom(wxAudioTab!.url, "新建音频消息");

      const clients = [
        { tab: tmeTab!, ui: tmeUi },
        { tab: neteaseTab!, ui: neUi },
        { tab: tomatoTab!, ui: tomUi },
        { tab: wxAudioTab!, ui: wxUi },
      ].map(({ tab, ui }) =>
        contentCreatorsModule.startCreatorContentClient({
          win: ui.dom.window as unknown as Window,
          doc: ui.dom.window.document,
          chromeApi: harness.createTabChrome({ id: tab.id, url: tab.url }),
          adapters,
          adapterOptions: FAST_ADAPTER_OPTS,
        }),
      );

      await new Promise((r) => setTimeout(r, 240));
      for (const c of clients) c?.stopHeartbeat();

      // 验证 SW 单次拉流多标签内存扇出：4 个闭环播客标签页共享单次 HTTP 下载
      assert.equal(fetchHits.audio, 1, "播客主音频 .m4a 在 4 个并发标签页间应仅被 HTTP 拉取 1 次");
      assert.equal(fetchHits.cover, 1, "播客 1:1 封面在 4 个并发标签页间应仅被 HTTP 拉取 1 次");

      for (const { label, ui } of [
        { label: "TME 声播", ui: tmeUi },
        { label: "网易云播客声音", ui: neUi },
        { label: "番茄音频", ui: tomUi },
        { label: "公众号独立音频", ui: wxUi },
      ]) {
        const doc = ui.dom.window.document;
        const coverInp = doc.getElementById("pod-cover-first") as HTMLInputElement;
        const audioInp = doc.getElementById("pod-audio-second") as HTMLInputElement;
        assert.equal(coverInp.files?.length, 1, `${label} 封面框必须收到 1:1 封面`);
        assert.equal(coverInp.files![0]!.name, "ep01-cover-1400.png", `${label} 严禁把音频塞进前置封面框`);
        assert.equal(sha256Hex(new Uint8Array(await coverInp.files![0]!.arrayBuffer())), coverSha256);

        assert.equal(audioInp.files?.length, 1, `${label} 音频框必须收到 .m4a 主音频`);
        assert.equal(audioInp.files![0]!.name, "ep01-architecture.m4a", `${label} 严禁把封面塞进音频框`);
        assert.equal(sha256Hex(new Uint8Array(await audioInp.files![0]!.arrayBuffer())), m4aSha256);

        assert.match((doc.getElementById("pod-title") as HTMLInputElement).value, /^EP01 帧间播客/);
        assert.match((doc.getElementById("pod-shownotes") as HTMLTextAreaElement).value, /04:15 为什么 -16 LUFS/);
        assert.equal((doc.getElementById("pod-aigc") as HTMLInputElement).checked, false, `${label} 严禁代勾 AIGC`);
        assert.equal(ui.getPubClicks(), 0, `${label} 严禁自动点击发布按钮`);
      }

      const finalState = await bg.getPopupState();
      assert.equal(finalState.dispatches[0]?.targets.every((t) => t.status === "prefilled"), true);
    }

    // 2. 公众号独立音频超过 200 MiB 上限时前置 Fail-Closed 拦截；以及纯 podcast_rss 批次 0 标签页干净返回
    {
      const wxOverDom = new JSDOM(
        `<!doctype html><html><body><input id="wx-aud" type="file" accept="audio/mpeg" /></body></html>`,
        { url: "https://mp.weixin.qq.com/" },
      );
      const fakeOversizeAudio = new wxOverDom.window.File([new Uint8Array([1, 2, 3])], "huge.mp3", { type: "audio/mpeg" });
      Object.defineProperty(fakeOversizeAudio, "size", { value: 205 * 1024 * 1024 });
      const overRes = await adapters.runPlatformAdapter({
        doc: wxOverDom.window.document,
        win: wxOverDom.window as unknown as Window & typeof globalThis,
        modality: "podcast_episode",
        audioFile: fakeOversizeAudio,
        target: makeTarget("wechat_mp", {
          channel: "browser_extension",
          creatorUploadUrl: "https://mp.weixin.qq.com",
          posterUrl: "",
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(overRes.status, "failed");
      assert.match(overRes.note ?? "", /超出平台上限/);
      assert.equal((wxOverDom.window.document.getElementById("wx-aud") as HTMLInputElement).files?.length ?? 0, 0);

      // 直接误调 podcast_rss 目标进入 runPlatformAdapter 亦必须立即拒绝
      const rssDom = new JSDOM(`<!doctype html><html><body></body></html>`, { url: "https://podcaster.xiaoyuzhoufm.com/" });
      const rssReject = await adapters.runPlatformAdapter({
        doc: rssDom.window.document,
        win: rssDom.window as unknown as Window & typeof globalThis,
        modality: "podcast_episode",
        audioFile: new rssDom.window.File([m4aBytes], "ep.m4a", { type: "audio/mp4" }),
        target: makeTarget("xiaoyuzhou", { channel: "podcast_rss", posterUrl: "" }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(rssReject.status, "failed");
      assert.match(rssReject.note ?? "", /Podcast RSS 2\.0/);
    }
  });

  it("Stage 4：douyin_musician 严格锁定炙热星河（https://musician.douyin.com）拒绝 C 端 music.douyin.com + 三大音乐人四槽位（母带 WAV / 伴奏 WAV / 3000px 封面 / .lrc 与文本框歌词）乱序无错位精准预填 + 禁勾选 AIGC/提交", async () => {
    const frameOrigin = "https://video.wangjinkun333.me";

    // 4 份具有完全不同字节长度与 SHA-256 指纹的商业发行三件套+伴奏资产
    const masterWavBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x01, ...makeDeterministicBytes(4_096)]);
    const instWavBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x02, ...makeDeterministicBytes(3_584)]);
    const cover3000Bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x03, ...makeDeterministicBytes(2_048)]);
    const lrcText = [
      "[ti:星河帧间]",
      "[ar:帧间乐团]",
      "[00:00.00]第一句：穿越数字黎明的脉冲",
      "[00:14.80]第二句：在四十八千赫兹的星空共鸣",
    ].join("\n");
    const lrcBytes = new TextEncoder().encode(lrcText);

    const masterSha = sha256Hex(masterWavBytes);
    const instSha = sha256Hex(instWavBytes);
    const coverSha = sha256Hex(cover3000Bytes);
    const lrcSha = sha256Hex(lrcBytes);

    // 1. 域名红线：douyin_musician 仅允许 https://musician.douyin.com，严禁 C 端 https://music.douyin.com！
    {
      const nowMs = Date.now();
      const dispTicket = makeTicket("s4_bad_dy_domain");
      const masterTicket = makeTicket("s4_bad_dy_wav");
      const dispUrl = makeDispatchTicketUrl(frameOrigin, dispTicket);
      const badDomainValidation = backgroundModule.validateAuthoritativeServerDispatch(
        {
          dispatchId: "disp-s4-wrong-douyin-music",
          modality: "music_release",
          mode: "prefill_review",
          scheduledPublishAt: null,
          dispatchTicketUrl: dispUrl,
          videoUrl: "",
          videoFileName: "master.wav",
          mimeType: "audio/wav",
          sizeBytes: masterWavBytes.byteLength,
          ticketExpiresAt: new Date(nowMs + 600_000).toISOString(),
          assets: [
            {
              assetKey: "audio_master",
              role: "audio_master",
              ordinal: 0,
              url: `${frameOrigin}/api/agent/v1/social-publish/tickets/${masterTicket}/asset`,
              fileName: "master.wav",
              mimeType: "audio/wav",
              sizeBytes: masterWavBytes.byteLength,
            },
          ],
          targets: [
            makeTarget("douyin_musician", {
              creatorUploadUrl: "https://music.douyin.com/upload",
              posterUrl: "",
            }),
          ],
        },
        {
          dispatchId: "disp-s4-wrong-douyin-music",
          bridgeToken: VALID_BRIDGE_TOKEN,
          frameTabId: 1,
          frameOrigin,
          videoUrl: "",
          videoTicket: "",
          dispatchTicketUrl: dispUrl,
          dispatchTicket: dispTicket,
          receiptsTicketUrl: "",
        },
        { nowMs },
      );
      assert.equal(badDomainValidation.ok, false, "后台权威校验必须拦截错误的 C 端域名 music.douyin.com");
      assert.match(badDomainValidation.error ?? "", /https:\/\/musician\.douyin\.com/);

      const wrongWinDom = new JSDOM(
        `<!doctype html><html><body><input type="file" accept="audio/wav" /></body></html>`,
        { url: "https://music.douyin.com/console" },
      );
      const wrongAdapterRes = await adapters.runPlatformAdapter({
        doc: wrongWinDom.window.document,
        win: wrongWinDom.window as unknown as Window & typeof globalThis,
        modality: "music_release",
        audioFile: new wrongWinDom.window.File([masterWavBytes], "master.wav", { type: "audio/wav" }),
        target: makeTarget("douyin_musician", { posterUrl: "" }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(wrongAdapterRes.status, "failed");
      assert.match(wrongAdapterRes.note ?? "", /musician\.douyin\.com/);
    }

    // 2. 全链路端到端：三大音乐人（腾讯音乐人 y.tencent.com / 网易音乐人 creator.music.163.com / 抖音炙热星河 musician.douyin.com）
    //    在极端乱序 DOM 下完成四槽位无错位注入 + 词曲编唱曲风填充 + 即使请求 auto_submit 也绝不勾选 AIGC/版权或自动点提交！
    {
      const harness = createMockChromeHarness();
      for (const pat of [
        "https://y.tencent.com/*",
        "https://y.qq.com/*",
        "https://creator.music.163.com/*",
        "https://musician.163.com/*",
        "https://musician.douyin.com/*",
      ]) {
        harness.grantedOriginPatterns.add(pat);
      }

      const dispTicket = makeTicket("s4_music_e2e_disp");
      const masterTicket = makeTicket("s4_music_master");
      const instTicket = makeTicket("s4_music_inst");
      const covTicket = makeTicket("s4_music_cover");
      const lrcTicket = makeTicket("s4_music_lrc");

      const dispUrl = makeDispatchTicketUrl(frameOrigin, dispTicket);
      const masterUrl = `${frameOrigin}/api/agent/v1/social-publish/tickets/${masterTicket}/asset`;
      const instUrl = `${frameOrigin}/api/agent/v1/social-publish/tickets/${instTicket}/asset`;
      const covUrl = `${frameOrigin}/api/agent/v1/social-publish/tickets/${covTicket}/asset`;
      const lrcUrl = `${frameOrigin}/api/agent/v1/social-publish/tickets/${lrcTicket}/asset`;

      // 同时测试 Track B 约定的 audio_instrumental / cover_image / lyrics_lrc 资产角色与键名兼容
      const assets = [
        {
          assetKey: "audio_master",
          role: "audio_master" as const,
          ordinal: 0,
          url: masterUrl,
          fileName: "star-river-master-48k.wav",
          mimeType: "audio/wav",
          sizeBytes: masterWavBytes.byteLength,
        },
        {
          assetKey: "audio_instrumental",
          role: "audio_inst" as const,
          ordinal: 1,
          url: instUrl,
          fileName: "star-river-instrumental-48k.wav",
          mimeType: "audio/wav",
          sizeBytes: instWavBytes.byteLength,
        },
        {
          assetKey: "cover_image",
          role: "poster" as const,
          ordinal: 2,
          url: covUrl,
          fileName: "star-river-cover-3000.png",
          mimeType: "image/png",
          sizeBytes: cover3000Bytes.byteLength,
        },
        {
          assetKey: "lyrics_lrc",
          role: "lyrics_lrc" as const,
          ordinal: 3,
          url: lrcUrl,
          fileName: "star-river.lrc",
          mimeType: "text/plain",
          sizeBytes: lrcBytes.byteLength,
        },
      ];

      const sharedMusicMeta = {
        lyricist: "林夕风",
        composer: "周杰风",
        arranger: "钟兴风",
        singer: "帧间乐团",
        genre: "电子流行",
        isInstrumental: false,
        isAiGenerated: true,
        lyricsText: lrcText,
      };

      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-s4-three-musicians",
        modality: "music_release",
        mode: "prefill_review",
        scheduledPublishAt: null,
        dispatchTicketUrl: dispUrl,
        videoUrl: "",
        videoFileName: "star-river-master-48k.wav",
        mimeType: "audio/wav",
        sizeBytes: masterWavBytes.byteLength,
        assets,
        targets: [
          makeTarget("tencent_musician", {
            creatorUploadUrl: "https://y.tencent.com",
            title: "星河帧间",
            description: "48kHz 无损母带与同步动态歌词发行版",
            tags: ["电子流行", "原创单曲"],
            posterUrl: "",
            musicMetadata: sharedMusicMeta,
          }),
          makeTarget("netease_creator", {
            creatorUploadUrl: "https://creator.music.163.com",
            title: "星河帧间",
            description: "网易云音乐人四件套商业发行测试",
            tags: ["合成器流行"],
            posterUrl: "",
            musicMetadata: sharedMusicMeta,
          }),
          makeTarget("douyin_musician", {
            creatorUploadUrl: "https://musician.douyin.com",
            title: "星河帧间",
            description: "炙热星河同步汽水音乐与抖音曲库发行版",
            tags: ["汽水音乐"],
            posterUrl: "",
            musicMetadata: sharedMusicMeta,
          }),
        ],
      };

      const assetHits = { master: 0, inst: 0, cover: 0, lrc: 0 };
      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        maxRawChunkBytes: 1_024,
        fetchImpl: async (url) => {
          if (url === dispUrl) {
            return new Response(
              JSON.stringify(
                makeServerDispatchResponse(payload, {
                  modality: "music_release",
                  dispatchTicketUrl: dispUrl,
                  assets,
                }),
              ),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url === masterUrl) {
            assetHits.master += 1;
            return new Response(masterWavBytes, { status: 200, headers: { "content-type": "audio/wav" } });
          }
          if (url === instUrl) {
            assetHits.inst += 1;
            return new Response(instWavBytes, { status: 200, headers: { "content-type": "audio/wav" } });
          }
          if (url === covUrl) {
            assetHits.cover += 1;
            return new Response(cover3000Bytes, { status: 200, headers: { "content-type": "image/png" } });
          }
          if (url === lrcUrl) {
            assetHits.lrc += 1;
            return new Response(lrcBytes, { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
          }
          return new Response("not found", { status: 404 });
        },
      });
      bg.attach();

      let ack: Record<string, unknown> | null = null;
      harness.createTabChrome({ id: 1, url: `${frameOrigin}/` }).runtime.sendMessage(
        {
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          type: "FRAME_BRIDGE_DISPATCH",
          requestId: "req-s4-three-musicians",
          bridgeToken: VALID_BRIDGE_TOKEN,
          payload,
        },
        (res) => { ack = res as Record<string, unknown>; },
      );
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(ack?.ok, true);
      assert.equal(harness.createdTabs.length, 3);
      const [tmeMusTab, neMusTab, dyMusTab] = harness.createdTabs;
      assert.equal(tmeMusTab!.url, "https://y.tencent.com/");
      assert.equal(neMusTab!.url, "https://creator.music.163.com/");
      assert.equal(dyMusTab!.url, "https://musician.douyin.com/");

      // 2a. 腾讯音乐人（y.tencent.com）：DOM 槽位刻意乱序 [封面 -> 伴奏(audio/wav) -> LRC -> 歌曲母带(audio/wav)]
      //     两个 WAV 框拥有完全相同的 accept="audio/wav,.wav"，全靠周边隔离语义标签精准区分母带 vs 伴奏！
      const tmeDom = new JSDOM(
        `<!doctype html><html><body>
          <form class="release-form">
            <div class="form-item">
              <label>专辑封面（3000×3000）</label>
              <input id="tm-slot-cover" type="file" accept="image/png,image/jpeg" />
            </div>
            <div class="form-item">
              <label>上传伴奏文件（选填 WAV）</label>
              <input id="tm-slot-inst" type="file" accept="audio/wav,.wav" />
            </div>
            <div class="form-item">
              <label>上传 LRC 滚动歌词文件</label>
              <input id="tm-slot-lrc" type="file" accept=".lrc,text/plain" />
            </div>
            <div class="form-item">
              <label>上传歌曲母带音频（必填 WAV）</label>
              <input id="tm-slot-master" type="file" accept="audio/wav,.wav" />
            </div>
            <input id="tm-title" type="text" placeholder="请输入歌曲名称" />
            <div class="form-item"><label>作词</label><input id="tm-lyricist" type="text" /></div>
            <div class="form-item"><label>作曲</label><input id="tm-composer" type="text" /></div>
            <div class="form-item"><label>编曲</label><input id="tm-arranger" type="text" /></div>
            <div class="form-item"><label>演唱</label><input id="tm-singer" type="text" /></div>
            <div class="form-item"><label>曲风</label><input id="tm-genre" type="text" /></div>
            <textarea id="tm-desc" placeholder="请输入歌曲简介"></textarea>
            <label><input id="tm-aigc" type="checkbox" />本作品包含 AI 生成（AIGC）成分</label>
            <label><input id="tm-copyright" type="checkbox" />本人承诺拥有完整词曲邻接权</label>
            <button id="tm-submit" type="button">提交审核</button>
          </form>
        </body></html>`,
        { url: tmeMusTab!.url },
      );
      let tmSubmitClicks = 0;
      tmeDom.window.document.getElementById("tm-submit")!.addEventListener("click", () => { tmSubmitClicks += 1; });

      // 2b. 网易云音乐创作者中心（creator.music.163.com，music_release 模态）：乱序 [LRC -> 母带 -> 封面 -> 伴奏] + <select> 曲风下拉
      const neDom = new JSDOM(
        `<!doctype html><html><body>
          <div class="ne-release">
            <div class="slot"><span class="label">动态歌词（.lrc）</span><input id="ne-slot-lrc" type="file" accept=".lrc" /></div>
            <div class="slot"><span class="label">原唱成品音轨</span><input id="ne-slot-master" type="file" accept="audio/*" /></div>
            <div class="slot"><span class="label">单曲封面图</span><input id="ne-slot-cover" type="file" accept="image/*" /></div>
            <div class="slot"><span class="label">纯伴奏消音轨</span><input id="ne-slot-inst" type="file" accept="audio/*" /></div>
            <input id="ne-title" type="text" placeholder="请输入歌名" />
            <input id="ne-lyricist" type="text" placeholder="请输入词作者" />
            <input id="ne-composer" type="text" placeholder="请输入曲作者" />
            <input id="ne-arranger" type="text" placeholder="请输入编曲" />
            <input id="ne-singer" type="text" placeholder="请输入歌手" />
            <div class="ant-form-item">
              <label>曲风</label>
              <select id="ne-genre-select" name="genre">
                <option value="">请选择</option>
                <option value="pop">流行</option>
                <option value="synth_pop">电子流行</option>
              </select>
            </div>
            <textarea id="ne-desc" placeholder="请输入作品介绍"></textarea>
            <label><input id="ne-aigc" type="checkbox" />AIGC 音乐声明</label>
            <button id="ne-submit" type="button">发布作品</button>
          </div>
        </body></html>`,
        { url: neMusTab!.url },
      );
      let neSubmitClicks = 0;
      neDom.window.document.getElementById("ne-submit")!.addEventListener("click", () => { neSubmitClicks += 1; });

      // 2c. 抖音音乐人（炙热星河 https://musician.douyin.com）：乱序 [伴奏 -> 封面 -> 母带] + 点击「手动输入歌词」展开歌词文本框模式！
      const dyMusDom = new JSDOM(
        `<!doctype html><html><body>
          <div class="star-river-release">
            <div class="semi-form-field"><label>伴奏音频（Instrumental）</label><input id="dy-slot-inst" type="file" accept=".wav,.mp3" /></div>
            <div class="semi-form-field"><label>专辑封面</label><input id="dy-slot-cover" type="file" accept=".png,.jpg" /></div>
            <div class="semi-form-field"><label>歌曲成品母带</label><input id="dy-slot-master" type="file" accept=".wav,.mp3" /></div>
            <input id="dy-song-title" type="text" placeholder="请输入单曲名称" />
            <button id="dy-switch-text-lyric" type="button">手动输入歌词</button>
            <div id="dy-lyric-box"></div>
            <div class="semi-form-field"><label>作词</label><input id="dy-lyricist" type="text" /></div>
            <div class="semi-form-field"><label>作曲</label><input id="dy-composer" type="text" /></div>
            <div class="semi-form-field"><label>演唱</label><input id="dy-singer" type="text" /></div>
            <textarea id="dy-desc" placeholder="请输入歌曲简介"></textarea>
            <label><input id="dy-aigc" type="checkbox" />AI 辅助或生成声明</label>
            <label><input id="dy-realname" type="checkbox" />本人实名授权协议</label>
            <button id="dy-submit" type="button">立即发行</button>
          </div>
        </body></html>`,
        { url: dyMusTab!.url },
      );
      let dyMusSubmitClicks = 0;
      dyMusDom.window.document.getElementById("dy-submit")!.addEventListener("click", () => { dyMusSubmitClicks += 1; });
      dyMusDom.window.document.getElementById("dy-switch-text-lyric")!.addEventListener("click", () => {
        dyMusDom.window.document.getElementById("dy-lyric-box")!.innerHTML = `
          <textarea id="dy-lyrics-ta" placeholder="请粘贴 LRC 时间轴或纯文本歌词"></textarea>
        `;
      });

      const mc1 = contentCreatorsModule.startCreatorContentClient({
        win: tmeDom.window as unknown as Window,
        doc: tmeDom.window.document,
        chromeApi: harness.createTabChrome({ id: tmeMusTab!.id, url: tmeMusTab!.url }),
        adapters,
        adapterOptions: FAST_ADAPTER_OPTS,
      });
      const mc2 = contentCreatorsModule.startCreatorContentClient({
        win: neDom.window as unknown as Window,
        doc: neDom.window.document,
        chromeApi: harness.createTabChrome({ id: neMusTab!.id, url: neMusTab!.url }),
        adapters,
        adapterOptions: FAST_ADAPTER_OPTS,
      });
      const mc3 = contentCreatorsModule.startCreatorContentClient({
        win: dyMusDom.window as unknown as Window,
        doc: dyMusDom.window.document,
        chromeApi: harness.createTabChrome({ id: dyMusTab!.id, url: dyMusTab!.url }),
        adapters,
        adapterOptions: FAST_ADAPTER_OPTS,
      });

      await new Promise((r) => setTimeout(r, 260));
      mc1?.stopHeartbeat();
      mc2?.stopHeartbeat();
      mc3?.stopHeartbeat();

      // 验证四件套在 3 大音乐人并发标签页之间每项仅被 HTTP 拉取 1 次
      assert.deepEqual(assetHits, { master: 1, inst: 1, cover: 1, lrc: 1 });

      // 核验腾讯音乐人四槽位 SHA-256 100% 对号入座 + 词曲编唱曲风完整填充 + 0 越权勾选
      const tmDoc = tmeDom.window.document;
      assert.equal(
        sha256Hex(new Uint8Array(await (tmDoc.getElementById("tm-slot-master") as HTMLInputElement).files![0]!.arrayBuffer())),
        masterSha,
        "腾讯音乐人母带槽必须精准接收母带 WAV，严禁误收伴奏 WAV",
      );
      assert.equal(
        sha256Hex(new Uint8Array(await (tmDoc.getElementById("tm-slot-inst") as HTMLInputElement).files![0]!.arrayBuffer())),
        instSha,
        "腾讯音乐人伴奏槽必须精准接收伴奏 WAV，严禁误收母带 WAV",
      );
      assert.equal(
        sha256Hex(new Uint8Array(await (tmDoc.getElementById("tm-slot-cover") as HTMLInputElement).files![0]!.arrayBuffer())),
        coverSha,
      );
      assert.equal(
        sha256Hex(new Uint8Array(await (tmDoc.getElementById("tm-slot-lrc") as HTMLInputElement).files![0]!.arrayBuffer())),
        lrcSha,
      );
      assert.equal((tmDoc.getElementById("tm-title") as HTMLInputElement).value, "星河帧间");
      assert.equal((tmDoc.getElementById("tm-lyricist") as HTMLInputElement).value, "林夕风");
      assert.equal((tmDoc.getElementById("tm-composer") as HTMLInputElement).value, "周杰风");
      assert.equal((tmDoc.getElementById("tm-arranger") as HTMLInputElement).value, "钟兴风");
      assert.equal((tmDoc.getElementById("tm-singer") as HTMLInputElement).value, "帧间乐团");
      assert.equal((tmDoc.getElementById("tm-genre") as HTMLInputElement).value, "电子流行");
      assert.equal((tmDoc.getElementById("tm-aigc") as HTMLInputElement).checked, false);
      assert.equal((tmDoc.getElementById("tm-copyright") as HTMLInputElement).checked, false);
      assert.equal(tmSubmitClicks, 0);

      // 核验网易音乐人四槽位 + 曲风下拉菜单 + 0 越权勾选
      const neDoc = neDom.window.document;
      assert.equal(
        sha256Hex(new Uint8Array(await (neDoc.getElementById("ne-slot-master") as HTMLInputElement).files![0]!.arrayBuffer())),
        masterSha,
      );
      assert.equal(
        sha256Hex(new Uint8Array(await (neDoc.getElementById("ne-slot-inst") as HTMLInputElement).files![0]!.arrayBuffer())),
        instSha,
      );
      assert.equal(
        sha256Hex(new Uint8Array(await (neDoc.getElementById("ne-slot-cover") as HTMLInputElement).files![0]!.arrayBuffer())),
        coverSha,
      );
      assert.equal(
        sha256Hex(new Uint8Array(await (neDoc.getElementById("ne-slot-lrc") as HTMLInputElement).files![0]!.arrayBuffer())),
        lrcSha,
      );
      assert.equal((neDoc.getElementById("ne-genre-select") as HTMLSelectElement).value, "synth_pop");
      assert.equal((neDoc.getElementById("ne-aigc") as HTMLInputElement).checked, false);
      assert.equal(neSubmitClicks, 0);

      // 核验抖音炙热星河（musician.douyin.com）三文件槽 + 自动展开文本框歌词模式填入 LRC 时间轴歌词 + 0 越权勾选
      const dyDoc = dyMusDom.window.document;
      assert.equal(
        sha256Hex(new Uint8Array(await (dyDoc.getElementById("dy-slot-master") as HTMLInputElement).files![0]!.arrayBuffer())),
        masterSha,
      );
      assert.equal(
        sha256Hex(new Uint8Array(await (dyDoc.getElementById("dy-slot-inst") as HTMLInputElement).files![0]!.arrayBuffer())),
        instSha,
      );
      assert.equal(
        sha256Hex(new Uint8Array(await (dyDoc.getElementById("dy-slot-cover") as HTMLInputElement).files![0]!.arrayBuffer())),
        coverSha,
      );
      const dyLyricsVal = (dyDoc.getElementById("dy-lyrics-ta") as HTMLTextAreaElement).value;
      assert.match(dyLyricsVal, /\[00:14\.80\]第二句：在四十八千赫兹的星空共鸣/);
      assert.equal((dyDoc.getElementById("dy-lyricist") as HTMLInputElement).value, "林夕风");
      assert.equal((dyDoc.getElementById("dy-composer") as HTMLInputElement).value, "周杰风");
      assert.equal((dyDoc.getElementById("dy-singer") as HTMLInputElement).value, "帧间乐团");
      assert.equal((dyDoc.getElementById("dy-aigc") as HTMLInputElement).checked, false);
      assert.equal((dyDoc.getElementById("dy-realname") as HTMLInputElement).checked, false);
      assert.equal(dyMusSubmitClicks, 0);

      // 额外强门控验证：即使外部在 music_release 调用中传入 mode: "auto_submit"，音乐人适配器也必须强制停在 prefilled 绝不点击提交！
      const autoSubGuardRes = await adapters.runPlatformAdapter({
        doc: dyDoc,
        win: dyMusDom.window as unknown as Window & typeof globalThis,
        modality: "music_release",
        audioFile: new dyMusDom.window.File([masterWavBytes], "master.wav", { type: "audio/wav" }),
        target: makeTarget("douyin_musician", {
          creatorUploadUrl: "https://musician.douyin.com",
          title: "星河帧间",
          posterUrl: "",
        }),
        mode: "auto_submit",
        scheduledPublishAt: null,
        onBeforeSubmit: () => ({ allowed: true }),
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(autoSubGuardRes.status, "prefilled");
      assert.equal(dyMusSubmitClicks, 0, "商业音乐发行即使传入 auto_submit 也严禁自动点击立即发行按钮");
    }
  });

  it("Stage 5：card.weibo.com 按需手势授权 + 11 台长文 targetAssetKeys 精准隔离（知乎仅拉 .docx vs 富文本单次拉流 inline:0..K-1 内存扇出）+ 终态 articleRich/alternateTitles 清零", async () => {
    const frameOrigin = "http://127.0.0.1:4317";
    const confirmHtml = await readFile(path.join(extDir, "confirm.html"), "utf8");
    const popupHtml = await readFile(path.join(extDir, "popup.html"), "utf8");

    const sampleDocx = new Uint8Array([0x50, 0x4b, 0x03, 0x04, ...makeDeterministicBytes(512)]);
    const coverPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...makeDeterministicBytes(256)]);
    const inline0Png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...makeDeterministicBytes(384)]);
    const inline1Png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...makeDeterministicBytes(420)]);

    const richPayload: SocialPublishArticleRichPayload = {
      fullHtml: [
        "<blockquote><p><strong>核心摘要：</strong>本文评测多平台富文本双层注入与搜索 GEO 外链净化架构。</p></blockquote>",
        "<h2>一、混合流控拓扑</h2>",
        "<p>首段说明单次拉流多标签内存扇出。</p>",
        '<p data-frame-image-slot="arch_01" data-frame-image-index="1"><strong>【插图 1：流控架构图】</strong></p>',
        "<h2>二、合规净化实测</h2>",
        "<p>二段验证外链剥离且保留代码块。</p>",
        '<p data-frame-image-slot="bench_02" data-frame-image-index="2"><strong>【插图 2：吞吐基准图】</strong></p>',
      ].join(""),
      plainText: "核心摘要：本文评测多平台富文本双层注入与搜索 GEO 外链净化架构。",
      summaryLead: "本文评测多平台富文本双层注入与搜索 GEO 外链净化架构。",
      segments: [
        {
          kind: "html",
          html: "<blockquote><p><strong>核心摘要：</strong>本文评测多平台富文本双层注入与搜索 GEO 外链净化架构。</p></blockquote><h2>一、混合流控拓扑</h2><p>首段说明单次拉流多标签内存扇出。</p>",
          plainText: "核心摘要：本文评测多平台富文本双层注入与搜索 GEO 外链净化架构。一、混合流控拓扑 首段说明单次拉流多标签内存扇出。",
        },
        {
          kind: "image",
          slotKey: "arch_01",
          assetKey: "inline:0",
          ordinal: 0,
          caption: "流控架构图",
          alt: "流控架构图",
        },
        {
          kind: "html",
          html: "<h2>二、合规净化实测</h2><p>二段验证外链剥离且保留代码块。</p>",
          plainText: "二、合规净化实测 二段验证外链剥离且保留代码块。",
        },
        {
          kind: "image",
          slotKey: "bench_02",
          assetKey: "inline:1",
          ordinal: 1,
          caption: "吞吐基准图",
          alt: "吞吐基准图",
        },
      ],
      sanitizedCounts: {
        externalLinks: 2,
        bareUrls: 1,
        leadGenPhrases: 2,
      },
    };

    // 1. 0.1.77 资产容量扩容校验：assets <= 80、ordinal <= 128、targetAssetKeys <= 80（且 article 允许空数组 []）
    {
      const nowMs = Date.now();
      const dispTicket = makeTicket("s5_cap_80");
      const dispUrl = makeDispatchTicketUrl(frameOrigin, dispTicket);
      const manyAssets: SocialPublishAsset[] = Array.from({ length: 70 }, (_, idx) => ({
        assetKey: `inline:${idx}`,
        role: "inline_image",
        ordinal: 10 + idx,
        url: `${frameOrigin}/api/agent/v1/social-publish/tickets/${makeTicket(`s5_in_${idx}`)}/asset`,
        fileName: `inline-${idx}.png`,
        mimeType: "image/png",
        sizeBytes: 128,
      }));
      const capCheck = backgroundModule.validateAuthoritativeServerDispatch(
        {
          dispatchId: "disp-s5-cap-80",
          modality: "article",
          mode: "prefill_review",
          scheduledPublishAt: null,
          dispatchTicketUrl: dispUrl,
          videoUrl: "",
          videoFileName: "geo-article.docx",
          mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          sizeBytes: 512,
          ticketExpiresAt: new Date(nowMs + 600_000).toISOString(),
          assets: manyAssets,
          targets: [
            makeTarget("bilibili", {
              creatorUploadUrl: "https://member.bilibili.com/platform/upload/text/edit",
              posterUrl: "",
              targetAssetKeys: manyAssets.slice(0, 65).map((a) => a.assetKey),
              articleRich: richPayload,
            }),
            makeTarget("douyin", {
              creatorUploadUrl: "https://creator.douyin.com/creator-micro/content/post/article",
              posterUrl: "",
              targetAssetKeys: [],
              articleRich: {
                ...richPayload,
                segments: [{ kind: "html", html: "<p>无图纯文</p>", plainText: "无图纯文" }],
              },
            }),
          ],
        },
        {
          dispatchId: "disp-s5-cap-80",
          bridgeToken: VALID_BRIDGE_TOKEN,
          frameTabId: 1,
          frameOrigin,
          videoUrl: "",
          videoTicket: "",
          dispatchTicketUrl: dispUrl,
          dispatchTicket: dispTicket,
          receiptsTicketUrl: "",
        },
        { nowMs },
      );
      assert.equal(capCheck.ok, true, capCheck.error);
      assert.equal(capCheck.normalized?.targets.length, 2);
    }

    // 2. B站 Opus + 抖音长文（静态免弹窗）+ 知乎（仅拉 doc:docx + poster）+ 百家号/微博头条文章（按需手势授权 card.weibo.com + 单次拉流 inline:0..1 扇出）+ 公众号 server_api 跳过 + 终态敏感字段清零
    {
      const harness = createMockChromeHarness();
      // 预先仅授权知乎与百家号，刻意留空微博（含 https://card.weibo.com/*）触发 confirm.html 手势授权
      for (const pat of [
        "https://zhuanlan.zhihu.com/*",
        "https://www.zhihu.com/*",
        "https://baijiahao.baidu.com/*",
      ]) {
        harness.grantedOriginPatterns.add(pat);
      }

      const dispTicket = makeTicket("s5_fanout_disp");
      const docxTicket = makeTicket("s5_fanout_docx");
      const posterTicket = makeTicket("s5_fanout_poster");
      const in0Ticket = makeTicket("s5_fanout_in0");
      const in1Ticket = makeTicket("s5_fanout_in1");

      const dispUrl = makeDispatchTicketUrl(frameOrigin, dispTicket);
      const docxUrl = `${frameOrigin}/api/agent/v1/social-publish/tickets/${docxTicket}/asset`;
      const posterUrl = `${frameOrigin}/api/agent/v1/social-publish/tickets/${posterTicket}/asset`;
      const in0Url = `${frameOrigin}/api/agent/v1/social-publish/tickets/${in0Ticket}/asset`;
      const in1Url = `${frameOrigin}/api/agent/v1/social-publish/tickets/${in1Ticket}/asset`;

      const assets: SocialPublishAsset[] = [
        {
          assetKey: "doc:docx",
          role: "doc_file",
          ordinal: 0,
          url: docxUrl,
          fileName: "geo-article.docx",
          mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          sizeBytes: sampleDocx.byteLength,
        },
        {
          assetKey: "poster",
          role: "poster",
          ordinal: 1,
          url: posterUrl,
          fileName: "cover-16x9.png",
          mimeType: "image/png",
          sizeBytes: coverPng.byteLength,
        },
        {
          assetKey: "inline:0",
          role: "inline_image",
          ordinal: 10,
          url: in0Url,
          fileName: "arch-01.png",
          mimeType: "image/png",
          sizeBytes: inline0Png.byteLength,
          caption: "流控架构图",
        },
        {
          assetKey: "inline:1",
          role: "inline_image",
          ordinal: 11,
          url: in1Url,
          fileName: "bench-02.png",
          mimeType: "image/png",
          sizeBytes: inline1Png.byteLength,
          caption: "吞吐基准图",
        },
      ];

      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-s5-fanout-1",
        modality: "article",
        mode: "prefill_review",
        scheduledPublishAt: null,
        dispatchTicketUrl: dispUrl,
        videoUrl: "",
        videoFileName: "geo-article.docx",
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        sizeBytes: sampleDocx.byteLength,
        assets,
        targets: [
          makeTarget("wechat_mp", {
            channel: "server_api",
            creatorUploadUrl: "https://mp.weixin.qq.com",
            posterUrl: "",
          }),
          makeTarget("zhihu", {
            creatorUploadUrl: "https://zhuanlan.zhihu.com/write",
            title: "多模态富文本分发技术架构评测",
            posterUrl,
            targetAssetKeys: ["doc:docx", "poster"],
          }),
          makeTarget("bilibili", {
            creatorUploadUrl: "https://member.bilibili.com/platform/upload/text/edit",
            title: "B站 Opus 专栏免额外索权带图长文",
            posterUrl,
            targetAssetKeys: ["poster", "inline:0", "inline:1"],
            articleRich: richPayload,
          }),
          makeTarget("baijiahao", {
            creatorUploadUrl: "https://baijiahao.baidu.com/builder/rc/edit?type=news",
            title: "百度搜索与文心 GEO 技术长文实测指南",
            posterUrl,
            alternateTitles: ["多平台富文本双层注入与合规净化全解析"],
            targetAssetKeys: ["poster", "inline:0", "inline:1"],
            articleRich: richPayload,
          }),
          makeTarget("weibo", {
            creatorUploadUrl: "https://card.weibo.com/article/v3/editor",
            title: "新浪微博头条文章 card.weibo.com 带图长文",
            posterUrl,
            targetAssetKeys: ["poster", "inline:0", "inline:1"],
            articleRich: richPayload,
          }),
        ],
      };

      const fetchHits = { docx: 0, poster: 0, in0: 0, in1: 0 };
      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        maxRawChunkBytes: 512,
        fetchImpl: async (url) => {
          if (url === dispUrl) {
            return new Response(
              JSON.stringify(makeServerDispatchResponse(payload, { modality: "article", dispatchTicketUrl: dispUrl, assets })),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url === docxUrl) {
            fetchHits.docx += 1;
            return new Response(sampleDocx, {
              status: 200,
              headers: { "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
            });
          }
          if (url === posterUrl) {
            fetchHits.poster += 1;
            return new Response(coverPng, { status: 200, headers: { "content-type": "image/png" } });
          }
          if (url === in0Url) {
            fetchHits.in0 += 1;
            return new Response(inline0Png, { status: 200, headers: { "content-type": "image/png" } });
          }
          if (url === in1Url) {
            fetchHits.in1 += 1;
            return new Response(inline1Png, { status: 200, headers: { "content-type": "image/png" } });
          }
          return new Response("not found", { status: 404 });
        },
      });
      bg.attach();

      // popup.html 权限清单必须同步展示 card.weibo.com
      const popupDom = new JSDOM(popupHtml);
      await popupModule.initPopup({ doc: popupDom.window.document, chromeApi: harness.createPopupChrome() });
      assert.match(popupDom.window.document.getElementById("creator-permissions-panel")!.textContent ?? "", /card\.weibo\.com/);

      let ack: Record<string, unknown> | null = null;
      harness.createTabChrome({ id: 1, url: `${frameOrigin}/` }).runtime.sendMessage(
        {
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          type: "FRAME_BRIDGE_DISPATCH",
          requestId: "req-s5-fanout",
          bridgeToken: VALID_BRIDGE_TOKEN,
          payload,
        },
        (res) => { ack = res as Record<string, unknown>; },
      );
      await new Promise((r) => setTimeout(r, 35));

      assert.equal(ack?.ok, true);
      assert.equal(ack?.awaitingPermissions, true);
      assert.equal(harness.createdWindows.length, 1);

      const confirmWin = harness.createdWindows[0]!;
      const confirmDom = new JSDOM(confirmHtml, { url: confirmWin.url });
      await confirmModule.initConfirmDialog({
        doc: confirmDom.window.document,
        win: confirmDom.window as unknown as Window,
        chromeApi: harness.createConfirmChrome(confirmWin.url),
      });
      const permText = confirmDom.window.document.getElementById("confirm-permissions-list")!.textContent ?? "";
      assert.match(permText, /card\.weibo\.com/);
      assert.equal(/member\.bilibili\.com/.test(permText), false, "B站 Opus 使用静态 member.bilibili.com 权限，不应重复索权");
      assert.equal(/mp\.weixin\.qq\.com/.test(permText), false, "公众号长文 server_api 绝不索权");

      (confirmDom.window.document.getElementById("btn-authorize-prefill") as HTMLButtonElement).click();
      await new Promise((r) => setTimeout(r, 45));

      const cardWeiboScript = harness.registeredScripts.get(backgroundModule.creatorScriptIdForOrigin("https://card.weibo.com"));
      assert.ok(cardWeiboScript, "应为 https://card.weibo.com 动态挂载创作者内容脚本");
      assert.deepEqual(cardWeiboScript!.js, ["adapters.js", "content-creators.js"]);
      assert.equal(cardWeiboScript!.js.includes("content-frame.js"), false);

      assert.equal(harness.createdTabs.length, 4, "应仅打开知乎、B站 Opus、百家号、微博头条文章 4 个浏览器标签页（跳过公众号）");
      const [zhihuTab, biliTab, bjhTab, weiboArtTab] = harness.createdTabs;
      assert.equal(weiboArtTab!.url, "https://card.weibo.com/article/v3/editor");

      const attachCdnPasteSimulator = (editorEl: Element, cdnHost: string) => {
        let counter = 0;
        editorEl.addEventListener("paste", (rawEvt) => {
          const clip = (rawEvt as ClipboardEvent).clipboardData;
          const file = clip?.files?.[0];
          if (!file) return;
          rawEvt.preventDefault();
          counter += 1;
          const img = editorEl.ownerDocument.createElement("img");
          img.setAttribute("src", `https://${cdnHost}/uploaded-${counter}-${file.name}`);
          editorEl.appendChild(img);
        });
      };

      // 知乎（仅收 doc:docx + poster）
      const zhDom = new JSDOM(
        `<!doctype html><html><body>
          <textarea data-testid="zhihu-title-input" placeholder="请输入标题"></textarea>
          <input data-testid="zhihu-docx-input" type="file" accept=".docx" />
          <div class="WriteCover-wrapper"><input type="file" accept="image/png" /></div>
        </body></html>`,
        { url: zhihuTab!.url },
      );
      let zhReceivedInlineChunks = 0;
      const zhChrome = harness.createTabChrome({ id: zhihuTab!.id, url: zhihuTab!.url });
      const origZhConnect = zhChrome.runtime.connect.bind(zhChrome.runtime);
      zhChrome.runtime.connect = (info) => {
        const p = origZhConnect(info);
        p.onMessage.addListener((m) => {
          const msg = m as { type?: string; kind?: string };
          if (msg.type === "MEDIA_CHUNK" && String(msg.kind || "").startsWith("inline:")) {
            zhReceivedInlineChunks += 1;
          }
        });
        return p;
      };

      // B站 Opus、百家号、微博头条文章
      const biliDom = new JSDOM(
        `<!doctype html><html><body>
          <input data-testid="bilibili-article-title-input" placeholder="请输入标题" />
          <div id="bili-opus" class="ql-editor" contenteditable="true"></div>
          <div class="cover-upload"><input type="file" accept="image/png" /></div>
        </body></html>`,
        { url: biliTab!.url },
      );
      attachCdnPasteSimulator(biliDom.window.document.getElementById("bili-opus")!, "i0.hdslb.com/bfs/article");

      const bjhDom = new JSDOM(
        `<!doctype html><html><body>
          <input data-testid="baijiahao-article-title-input" placeholder="请输入标题" />
          <button type="button">+双标题</button>
          <input placeholder="请输入双标题" />
          <div id="bjh-ed" class="edui-body-container" contenteditable="true"></div>
          <div class="cover-upload"><label>横版封面 16:9</label><input type="file" accept="image/png" /></div>
        </body></html>`,
        { url: bjhTab!.url },
      );
      attachCdnPasteSimulator(bjhDom.window.document.getElementById("bjh-ed")!, "pic.rmb.bdstatic.com/bjh");

      const wbDom = new JSDOM(
        `<!doctype html><html><body>
          <input data-testid="weibo-article-title-input" placeholder="请输入标题" />
          <textarea data-testid="weibo-article-lead-input" placeholder="导语"></textarea>
          <div class="WB_editor_cover"><input type="file" accept="image/png" /></div>
          <div class="WB_editor_body"><div id="wb-ed" contenteditable="true"></div></div>
        </body></html>`,
        { url: weiboArtTab!.url },
      );
      attachCdnPasteSimulator(wbDom.window.document.getElementById("wb-ed")!, "wx1.sinaimg.cn/large");

      const cZh = contentCreatorsModule.startCreatorContentClient({
        win: zhDom.window as unknown as Window,
        doc: zhDom.window.document,
        chromeApi: zhChrome,
        adapters,
        adapterOptions: FAST_ADAPTER_OPTS,
      });
      const cBili = contentCreatorsModule.startCreatorContentClient({
        win: biliDom.window as unknown as Window,
        doc: biliDom.window.document,
        chromeApi: harness.createTabChrome({ id: biliTab!.id, url: biliTab!.url }),
        adapters,
        adapterOptions: FAST_ADAPTER_OPTS,
      });
      const cBjh = contentCreatorsModule.startCreatorContentClient({
        win: bjhDom.window as unknown as Window,
        doc: bjhDom.window.document,
        chromeApi: harness.createTabChrome({ id: bjhTab!.id, url: bjhTab!.url }),
        adapters,
        adapterOptions: FAST_ADAPTER_OPTS,
      });
      const cWb = contentCreatorsModule.startCreatorContentClient({
        win: wbDom.window as unknown as Window,
        doc: wbDom.window.document,
        chromeApi: harness.createTabChrome({ id: weiboArtTab!.id, url: weiboArtTab!.url }),
        adapters,
        adapterOptions: FAST_ADAPTER_OPTS,
      });

      await new Promise((r) => setTimeout(r, 320));
      cZh?.stopHeartbeat();
      cBili?.stopHeartbeat();
      cBjh?.stopHeartbeat();
      cWb?.stopHeartbeat();

      // 验证精准子集与单次拉流扇出：doc:docx 仅知乎拉取 1 次，inline:0 / inline:1 / poster 跨多富文本标签页均仅 HTTP 拉取 1 次！
      assert.equal(zhReceivedInlineChunks, 0, "知乎专栏 targetAssetKeys 不含 inline:*，严禁浪费带宽推送内嵌原图");
      assert.deepEqual(fetchHits, { docx: 1, poster: 1, in0: 1, in1: 1 });

      // 全部 4 个浏览器目标到达 prefilled 终态后，articleRich / alternateTitles / articleMarkdown / targetAssetKeys 与二进制缓存必须清零
      const finalPopup = await bg.getPopupState();
      assert.equal(
        finalPopup.dispatches[0]?.targets.every((t) => t.status === "prefilled"),
        true,
        JSON.stringify(finalPopup.dispatches[0]?.targets),
      );
      const persistedRuntime = harness.localStore.get(backgroundModule.RUNTIME_LOCAL_STORAGE_KEY) as {
        dispatches: Array<{
          targets: Array<{
            articleRich?: unknown;
            alternateTitles?: unknown[];
            articleMarkdown?: string;
            targetAssetKeys?: unknown[];
          }>;
        }>;
      };
      for (const savedTarget of persistedRuntime.dispatches[0]!.targets) {
        assert.equal(savedTarget.articleRich ?? null, null, "终态必须清零 articleRich 大体积富文本载荷");
        assert.deepEqual(savedTarget.alternateTitles ?? [], [], "终态必须清零 alternateTitles");
        assert.equal(savedTarget.articleMarkdown ?? "", "", "终态必须清零 articleMarkdown");
        assert.deepEqual(savedTarget.targetAssetKeys ?? [], [], "终态必须清零 targetAssetKeys");
      }
      bg.dispose();
    }
  });

  it("Stage 5：8 大异构富文本后台 L2 交错贴图全景验证（UEditor 同源 iframe / 百家号双标题 / 头条 6 标题 A/B / B站 Opus / 抖音 8000 字长文 / 大鱼 / 生活号+ / 微博头条文章 / 企鹅号带本地多图升级）", async () => {
    const richPayload: SocialPublishArticleRichPayload = {
      fullHtml: [
        "<blockquote><p><strong>核心摘要：</strong>多模态富文本 L2 引擎支持按阅读顺序交错注入语义 HTML 与原生图床配图。</p></blockquote>",
        "<h2>一、编辑器异构兼容层</h2>",
        "<p>兼容 UEditor 同源 iframe、ProseMirror、Quill/Opus 与自研富文本容器。</p>",
        '<p data-frame-image-slot="fig_1" data-frame-image-index="1"><strong>【插图 1：编辑器架构矩阵】</strong></p>',
        "<h2>二、代码块零误伤验证</h2>",
        "<pre><code>const endpoint = &quot;https://internal.example/api&quot;;</code></pre>",
        '<p data-frame-image-slot="fig_2" data-frame-image-index="2"><strong>【插图 2：延迟分位数曲线】</strong></p>',
        "<p>收尾结论：两张本地配图均应完成正式 https:// CDN 图床替换。</p>",
      ].join(""),
      plainText: "核心摘要：多模态富文本 L2 引擎支持按阅读顺序交错注入语义 HTML 与原生图床配图。",
      summaryLead: "多模态富文本 L2 引擎支持按阅读顺序交错注入语义 HTML 与原生图床配图。",
      segments: [
        {
          kind: "html",
          html: "<blockquote><p><strong>核心摘要：</strong>多模态富文本 L2 引擎支持按阅读顺序交错注入语义 HTML 与原生图床配图。</p></blockquote><h2>一、编辑器异构兼容层</h2><p>兼容 UEditor 同源 iframe、ProseMirror、Quill/Opus 与自研富文本容器。</p>",
          plainText: "核心摘要",
        },
        {
          kind: "image",
          slotKey: "fig_1",
          assetKey: "inline:0",
          ordinal: 0,
          caption: "编辑器架构矩阵",
          alt: "编辑器架构矩阵",
        },
        {
          kind: "html",
          html: "<h2>二、代码块零误伤验证</h2><pre><code>const endpoint = &quot;https://internal.example/api&quot;;</code></pre>",
          plainText: "二、代码块零误伤验证",
        },
        {
          kind: "image",
          slotKey: "fig_2",
          assetKey: "inline:1",
          ordinal: 1,
          caption: "延迟分位数曲线",
          alt: "延迟分位数曲线",
        },
        {
          kind: "html",
          html: "<p>收尾结论：两张本地配图均应完成正式 https:// CDN 图床替换。</p>",
          plainText: "收尾结论",
        },
      ],
      sanitizedCounts: { externalLinks: 3, bareUrls: 1, leadGenPhrases: 1 },
    };

    function makeInlineFiles(win: Window & typeof globalThis) {
      const f0 = new win.File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 1])], "fig-1.png", { type: "image/png" });
      const f1 = new win.File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 2, 2])], "fig-2.png", { type: "image/png" });
      const cover = new win.File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 9])], "cover-16x9.png", { type: "image/png" });
      return {
        cover,
        byKey: { "inline:0": f0, "inline:1": f1 },
        list: [f0, f1],
      };
    }

    function assertCleanCdnInterleavedHtml(html: string, expectedCdnHost: string) {
      assert.match(html, /核心摘要：/);
      assert.match(html, /一、编辑器异构兼容层/);
      assert.match(html, /二、代码块零误伤验证/);
      assert.match(html, /收尾结论：两张本地配图均应完成正式/);
      assert.equal(/blob:|data:|frame-media:/i.test(html), false, `严禁残留任何 blob:/data:/frame-media: 临时地址: ${html}`);
      assert.equal(/【插图\s*\d+/.test(html), false, `L2 全部成功后正文不应出现 L1 锚点占位: ${html}`);

      const idxSec1 = html.indexOf("一、编辑器异构兼容层");
      const idxImg1 = html.indexOf(`https://${expectedCdnHost}/formal-1-`);
      const idxSec2 = html.indexOf("二、代码块零误伤验证");
      const idxImg2 = html.indexOf(`https://${expectedCdnHost}/formal-2-`);
      const idxTail = html.indexOf("收尾结论");
      assert.ok(
        idxSec1 !== -1 && idxSec1 < idxImg1 && idxImg1 < idxSec2 && idxSec2 < idxImg2 && idxImg2 < idxTail,
        `正文图文交错顺序必须严格保持 [段1 -> 图1 -> 段2 -> 图2 -> 段3]，实际: ${html}`,
      );
    }

    function wireAsyncBlobToHttpsPasteUpload(editorEl: Element, cdnHost: string) {
      let seq = 0;
      editorEl.addEventListener("paste", (rawEvt) => {
        const clip = (rawEvt as ClipboardEvent).clipboardData;
        const file = clip?.files?.[0];
        if (!file) return;
        rawEvt.preventDefault();
        seq += 1;
        const currentSeq = seq;
        const figure = editorEl.ownerDocument.createElement("figure");
        const img = editorEl.ownerDocument.createElement("img");
        // 先写入临时 blob: 预览地址，20ms 后模拟图床异步回填正式 https:// CDN 地址（检验 MutationObserver 严格拒收 blob:！）
        img.setAttribute("src", `blob:https://${cdnHost}/uploading-${currentSeq}`);
        img.setAttribute("data-uploading", "true");
        const figcap = editorEl.ownerDocument.createElement("figcaption");
        figure.appendChild(img);
        figure.appendChild(figcap);
        editorEl.appendChild(figure);
        setTimeout(() => {
          img.removeAttribute("data-uploading");
          img.setAttribute("src", `https://${cdnHost}/formal-${currentSeq}-${file.name}`);
        }, 20);
      });
    }

    // 1. 百家号（?type=news）：同源 UEditor iframe#ueditor_0 + 点击「+双标题」填入第 2 候选标题 + 横竖双封面框消歧选 16:9 横版 + 0 勾选 AIGC
    {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <input id="bjh-news-title" type="text" placeholder="请输入标题（8-30字）" />
          <button id="bjh-open-dual" type="button">+双标题</button>
          <div id="bjh-dual-mount"></div>
          <div class="edui-editor-iframeholder">
            <iframe id="ueditor_0"></iframe>
          </div>
          <textarea id="bjh-abstract" placeholder="请输入文章摘要（选填，最多300字）"></textarea>
          <div class="cover-row">
            <div class="cover-slot"><label>竖版封面 9:16</label><input id="bjh-cover-v" type="file" accept="image/png" /></div>
            <div class="cover-slot"><label>横版封面 16:9</label><input id="bjh-cover-h" type="file" accept="image/png" /></div>
          </div>
          <input id="bjh-tag" type="text" placeholder="回车添加标签" />
          <label><input id="bjh-aigc" type="checkbox" />AI辅助创作声明</label>
          <button id="bjh-pub" type="button">发布</button>
        </body></html>`,
        { url: "https://baijiahao.baidu.com/builder/rc/edit?type=news" },
      );
      const doc = dom.window.document;
      doc.getElementById("bjh-open-dual")!.addEventListener("click", () => {
        doc.getElementById("bjh-dual-mount")!.innerHTML = `<input id="bjh-dual-title-2" type="text" placeholder="请输入双标题（8-30字）" />`;
      });
      const iframe = doc.getElementById("ueditor_0") as HTMLIFrameElement;
      const frameDoc = iframe.contentDocument!;
      frameDoc.body.setAttribute("contenteditable", "true");
      frameDoc.body.className = "view";
      wireAsyncBlobToHttpsPasteUpload(frameDoc.body, "pic.rmb.bdstatic.com/bjh-news");

      let pubClicks = 0;
      doc.getElementById("bjh-pub")!.addEventListener("click", () => { pubClicks += 1; });

      const files = makeInlineFiles(dom.window as unknown as Window & typeof globalThis);
      const res = await adapters.runPlatformAdapter({
        doc,
        win: dom.window as unknown as Window & typeof globalThis,
        modality: "article",
        articleRich: richPayload,
        inlineImageFiles: files.list,
        inlineImagesByKey: files.byKey,
        alternateTitles: ["多平台富文本双层注入与搜索合规实测"],
        posterFile: files.cover,
        target: makeTarget("baijiahao", {
          creatorUploadUrl: "https://baijiahao.baidu.com/builder/rc/edit?type=news",
          title: "百度搜索与文心 GEO 富文本架构深度解析",
          description: "百家号图文摘要填充与 UEditor 同源子框架交错上传实测。",
          tags: ["搜索GEO", "系统架构"],
          alternateTitles: ["多平台富文本双层注入与搜索合规实测"],
          articleRich: richPayload,
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });

      assert.equal(res.status, "prefilled");
      assert.equal((doc.getElementById("bjh-news-title") as HTMLInputElement).value, "百度搜索与文心 GEO 富文本架构深度解析");
      assert.equal((doc.getElementById("bjh-dual-title-2") as HTMLInputElement).value, "多平台富文本双层注入与搜索合规实测");
      assertCleanCdnInterleavedHtml(frameDoc.body.innerHTML, "pic.rmb.bdstatic.com/bjh-news");
      assert.match(frameDoc.body.textContent ?? "", /编辑器架构矩阵/);
      assert.equal((doc.getElementById("bjh-cover-h") as HTMLInputElement).files?.length, 1, "图文封面必须投递至 16:9 横版槽位");
      assert.equal((doc.getElementById("bjh-cover-v") as HTMLInputElement).files?.length ?? 0, 0, "严禁误投至 9:16 竖版封面槽");
      assert.equal((doc.getElementById("bjh-aigc") as HTMLInputElement).checked, false);
      assert.equal(pubClicks, 0);
    }

    // 2. 今日头条（/profile_v4/graphic/publish）：ProseMirror + 展开「多标题」并逐行点击「+ 添加标题」填满 5 条候选（共 6 标题 A/B）
    {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <textarea id="tt-art-title" placeholder="请输入文章标题（2～30个字）"></textarea>
          <button id="tt-multi-btn" type="button">多标题</button>
          <div id="tt-multi-box" hidden>
            <div class="multi-title-list" id="tt-alt-list">
              <input class="tt-alt" type="text" placeholder="请输入候选标题 1" />
            </div>
            <button id="tt-add-row" type="button">+ 添加标题</button>
          </div>
          <div id="tt-pm" class="ProseMirror" contenteditable="true"></div>
          <textarea id="tt-summary" placeholder="请输入摘要"></textarea>
          <div class="cover-upload"><input id="tt-cover" type="file" accept="image/png" /></div>
          <label><input id="tt-orig" type="checkbox" />声明原创</label>
          <button id="tt-pub" type="button">预览并发布</button>
        </body></html>`,
        { url: "https://mp.toutiao.com/profile_v4/graphic/publish" },
      );
      const doc = dom.window.document;
      let rowSeq = 1;
      doc.getElementById("tt-multi-btn")!.addEventListener("click", () => {
        (doc.getElementById("tt-multi-box") as HTMLElement).hidden = false;
      });
      doc.getElementById("tt-add-row")!.addEventListener("click", () => {
        if (rowSeq >= 5) return;
        rowSeq += 1;
        const inp = doc.createElement("input");
        inp.type = "text";
        inp.className = "tt-alt";
        inp.placeholder = `请输入候选标题 ${rowSeq}`;
        doc.getElementById("tt-alt-list")!.appendChild(inp);
      });
      wireAsyncBlobToHttpsPasteUpload(doc.getElementById("tt-pm")!, "p3-sign.toutiaoimg.com/tos-cn-i");

      const fiveAlts = [
        "候选一：异构富文本图床自动化工程实践",
        "候选二：UEditor与ProseMirror统一预填",
        "候选三：高可靠 L2 交错粘贴与 L1 无损兜底",
        "候选四：国内 11 大长文阵地搜索合规指南",
        "候选五：单次拉流多标签内存扇出吞吐实测",
      ];
      const files = makeInlineFiles(dom.window as unknown as Window & typeof globalThis);
      const res = await adapters.runPlatformAdapter({
        doc,
        win: dom.window as unknown as Window & typeof globalThis,
        modality: "article",
        articleRich: richPayload,
        inlineImagesByKey: files.byKey,
        alternateTitles: fiveAlts,
        posterFile: files.cover,
        target: makeTarget("toutiao", {
          creatorUploadUrl: "https://mp.toutiao.com/profile_v4/graphic/publish",
          title: "主标题：多模态富文本双层注入引擎实测",
          description: "今日头条 6 标题 A/B 与 ProseMirror 交错贴图测试",
          alternateTitles: fiveAlts,
          articleRich: richPayload,
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });

      assert.equal(res.status, "prefilled");
      assert.equal((doc.getElementById("tt-art-title") as HTMLTextAreaElement).value, "主标题：多模态富文本双层注入引擎实测");
      const altValues = Array.from(doc.querySelectorAll("input.tt-alt")).map((el) => (el as HTMLInputElement).value);
      assert.deepEqual(altValues, fiveAlts, "头条图文必须完整展开并填入全部 5 条候选标题（连同主标题共 6 标题 A/B）");
      assertCleanCdnInterleavedHtml(doc.getElementById("tt-pm")!.innerHTML, "p3-sign.toutiaoimg.com/tos-cn-i");
      assert.equal((doc.getElementById("tt-orig") as HTMLInputElement).checked, false);
    }

    // 3. B站 Opus 专栏（/platform/upload/text/edit）+ 4. 抖音 8000 字长文（验证步骤 ② 工具栏独立正文插图 input 降级且不污染头图封面框！）
    {
      const biliDom = new JSDOM(
        `<!doctype html><html><body>
          <textarea data-testid="bilibili-article-title-input" placeholder="请输入标题（建议40字以内）"></textarea>
          <div id="bili-ql" class="ql-editor" contenteditable="true"></div>
          <textarea placeholder="请输入导语"></textarea>
          <div class="banner-upload"><input id="bili-cover" type="file" accept="image/png" /></div>
          <input id="bili-tag" type="text" placeholder="按回车键创建标签" />
        </body></html>`,
        { url: "https://member.bilibili.com/platform/upload/text/edit" },
      );
      wireAsyncBlobToHttpsPasteUpload(biliDom.window.document.getElementById("bili-ql")!, "i0.hdslb.com/bfs/opus");
      const biliFiles = makeInlineFiles(biliDom.window as unknown as Window & typeof globalThis);
      const biliRes = await adapters.runPlatformAdapter({
        doc: biliDom.window.document,
        win: biliDom.window as unknown as Window & typeof globalThis,
        modality: "article",
        articleRich: richPayload,
        inlineImagesByKey: biliFiles.byKey,
        posterFile: biliFiles.cover,
        target: makeTarget("bilibili", {
          creatorUploadUrl: "https://member.bilibili.com/platform/upload/text/edit",
          title: "B站 Opus 专栏：异构富文本带图长文预填实测",
          description: "Opus 导语验证",
          tags: ["技术专栏", "前端工程"],
          articleRich: richPayload,
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(biliRes.status, "prefilled");
      assertCleanCdnInterleavedHtml(biliDom.window.document.getElementById("bili-ql")!.innerHTML, "i0.hdslb.com/bfs/opus");
      assert.equal((biliDom.window.document.getElementById("bili-cover") as HTMLInputElement).files?.[0]?.name, "cover-16x9.png");

      // 抖音长文：先切「发布文章」Tab；编辑器不处理 paste 图片，改由工具栏 data-testid="editor-image-input" 走步骤 ② 上传至图床！
      const dyDom = new JSDOM(
        `<!doctype html><html><body>
          <div role="tab">发布视频</div>
          <div id="dy-tab-art" role="tab">发布文章</div>
          <div id="dy-art-panel"></div>
        </body></html>`,
        { url: "https://creator.douyin.com/creator-micro/content/upload" },
      );
      const dyDoc = dyDom.window.document;
      let toolbarUploadCount = 0;
      dyDoc.getElementById("dy-tab-art")!.addEventListener("click", () => {
        dyDoc.getElementById("dy-art-panel")!.innerHTML = `
          <div class="head-img-box"><label>文章头图</label><input id="dy-head-cover" type="file" accept="image/png" /></div>
          <input id="dy-art-title" type="text" placeholder="请输入文章标题（1-30字）" />
          <textarea id="dy-art-sum" placeholder="添加文章摘要"></textarea>
          <div class="richtext-toolbar">
            <input id="dy-inline-tool-input" data-testid="editor-image-input" type="file" accept="image/png,image/jpeg" />
          </div>
          <div id="dy-art-body" data-testid="douyin-article-editor" contenteditable="true"></div>
        `;
        const inlineInp = dyDoc.getElementById("dy-inline-tool-input") as HTMLInputElement;
        const bodyEl = dyDoc.getElementById("dy-art-body")!;
        inlineInp.addEventListener("change", () => {
          const f = inlineInp.files?.[0];
          if (!f) return;
          toolbarUploadCount += 1;
          const n = toolbarUploadCount;
          const img = dyDoc.createElement("img");
          img.setAttribute("src", `https://p3-sign.douyinpic.com/article/formal-${n}-${f.name}`);
          bodyEl.appendChild(img);
        });
      });

      const dyFiles = makeInlineFiles(dyDom.window as unknown as Window & typeof globalThis);
      const dyRes = await adapters.runPlatformAdapter({
        doc: dyDoc,
        win: dyDom.window as unknown as Window & typeof globalThis,
        modality: "article",
        articleRich: richPayload,
        inlineImagesByKey: dyFiles.byKey,
        posterFile: dyFiles.cover,
        target: makeTarget("douyin", {
          creatorUploadUrl: "https://creator.douyin.com/creator-micro/content/post/article",
          title: "抖音 8000 字带图深度长文自动化预填",
          description: "抖音长文摘要验证",
          articleRich: richPayload,
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: { ...FAST_ADAPTER_OPTS, inlineImageProbeMs: 15, inlineImageUploadTimeoutMs: 400 },
      });
      assert.equal(dyRes.status, "prefilled");
      assert.equal(toolbarUploadCount, 2, "paste 未响应时步骤 ② 应精准驱动工具栏正文插图 input 完成 2 张图上传");
      assert.equal(
        (dyDoc.getElementById("dy-head-cover") as HTMLInputElement).files?.[0]?.name,
        "cover-16x9.png",
        "步骤 ② 正文插图严禁覆盖文章头图封面框",
      );
      assertCleanCdnInterleavedHtml(dyDoc.getElementById("dy-art-body")!.innerHTML, "p3-sign.douyinpic.com/article");
    }

    // 5. 大鱼号图文（<=200 字摘要）+ 6. 支付宝生活号+文章（1..64 字长标题）+ 7. 微博头条文章（card.weibo.com）+ 8. 企鹅号带本地多图自动留存富文本（不切 Markdown）
    {
      for (const item of [
        {
          platform: "dayu" as const,
          url: "https://mp.dayu.com",
          entryBtn: "发表图文",
          cdnHost: "image.uc.cn/s/wemedia",
          title: "阿里大鱼号富文本带图长文与二百字摘要边界验证",
          descInput: "摘".repeat(260),
          expectedDescLen: 200,
        },
        {
          platform: "alipay_life" as const,
          url: "https://s.alipay.com",
          entryBtn: "发文章",
          cdnHost: "mdn.alipayobjects.com/afts/img",
          title: "支付宝生活号加深度图文长标题上限扩展至六十四字完整写入不按三十字视频上限截断验证",
          descInput: "支付宝生活号图文摘要",
          expectedDescLen: 10,
        },
        {
          platform: "weibo" as const,
          url: "https://card.weibo.com/article/v3/editor",
          entryBtn: "",
          cdnHost: "wx2.sinaimg.cn/large",
          title: "新浪微博头条文章编辑器 card.weibo.com 独立子域带图富文本交错注入验证",
          descInput: "微博头条文章导语填充验证",
          expectedDescLen: 12,
        },
      ]) {
        const dom = new JSDOM(
          `<!doctype html><html><body>
            ${item.entryBtn ? `<div role="tablist"><button id="entry-btn" role="tab" type="button">${item.entryBtn}</button></div>` : ""}
            <input id="p-title" type="text" placeholder="请输入标题" />
            <textarea id="p-sum" placeholder="${item.platform === "weibo" ? "导语" : "摘要"}"></textarea>
            <div class="cover-upload"><input id="p-cover" type="file" accept="image/png" /></div>
            <div id="p-ed" class="ql-editor" contenteditable="true"></div>
          </body></html>`,
          { url: item.url },
        );
        const doc = dom.window.document;
        let entryClicked = 0;
        doc.getElementById("entry-btn")?.addEventListener("click", () => { entryClicked += 1; });
        wireAsyncBlobToHttpsPasteUpload(doc.getElementById("p-ed")!, item.cdnHost);
        const files = makeInlineFiles(dom.window as unknown as Window & typeof globalThis);
        const res = await adapters.runPlatformAdapter({
          doc,
          win: dom.window as unknown as Window & typeof globalThis,
          modality: "article",
          articleRich: richPayload,
          inlineImagesByKey: files.byKey,
          posterFile: files.cover,
          target: makeTarget(item.platform, {
            creatorUploadUrl: item.url,
            title: item.title,
            description: item.descInput,
            articleRich: richPayload,
          }),
          mode: "prefill_review",
          scheduledPublishAt: null,
          options: FAST_ADAPTER_OPTS,
        });
        assert.equal(res.status, "prefilled");
        if (item.entryBtn) assert.equal(entryClicked, 1);
        assert.equal((doc.getElementById("p-title") as HTMLInputElement).value, item.title);
        assert.equal([...(doc.getElementById("p-sum") as HTMLTextAreaElement).value].length, item.expectedDescLen);
        assertCleanCdnInterleavedHtml(doc.getElementById("p-ed")!.innerHTML, item.cdnHost);
      }

      // 8. 企鹅号（om.qq.com）：当携带本地多图（inline:0/1）且存在富文本编辑器时，必须留在富文本完成多图 CDN 上传（不点「切换 Markdown 编辑器」丢图！）
      const omDom = new JSDOM(
        `<!doctype html><html><body>
          <button id="om-entry-art" type="button">图文发布</button>
          <input id="om-art-title" type="text" placeholder="请输入文章标题（6-30字）" />
          <button id="om-switch-md" type="button">切换 Markdown 编辑器</button>
          <div id="om-richtext" contenteditable="true"></div>
          <textarea id="om-art-summary" placeholder="请输入摘要（最多300字）"></textarea>
          <div class="cover-upload"><input id="om-art-cover" type="file" accept="image/png" /></div>
        </body></html>`,
        { url: "https://om.qq.com" },
      );
      const omDoc = omDom.window.document;
      let omMdSwitchClicks = 0;
      omDoc.getElementById("om-switch-md")!.addEventListener("click", () => { omMdSwitchClicks += 1; });
      wireAsyncBlobToHttpsPasteUpload(omDoc.getElementById("om-richtext")!, "inews.gtimg.com/om_bt");

      const omFiles = makeInlineFiles(omDom.window as unknown as Window & typeof globalThis);
      const omRes = await adapters.runPlatformAdapter({
        doc: omDoc,
        win: omDom.window as unknown as Window & typeof globalThis,
        modality: "article",
        articleRich: richPayload,
        articleMarkdown: "# 兼容保留的 Markdown 字段",
        inlineImagesByKey: omFiles.byKey,
        posterFile: omFiles.cover,
        target: makeTarget("penguin", {
          creatorUploadUrl: "https://om.qq.com",
          title: "企鹅号带本地多图富文本升级实测",
          description: "企鹅号富文本带图模式验证",
          articleMarkdown: "# 兼容保留的 Markdown 字段",
          articleRich: richPayload,
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: FAST_ADAPTER_OPTS,
      });
      assert.equal(omRes.status, "prefilled");
      assert.equal(omMdSwitchClicks, 0, "企鹅号携带本地内嵌配图时应留在富文本编辑器注入图床，不得切 Markdown 导致本地图丢失");
      assertCleanCdnInterleavedHtml(omDoc.getElementById("om-richtext")!.innerHTML, "inews.gtimg.com/om_bt");
    }
  });

  it("Stage 5：L1 无损降级（第 2 张超时严格保留第 1 张已传 CDN 前缀 + 首图未响应全量 L1）+ Shadow DOM 悬浮托盘（JPEG->PNG 复制 + 收起/关闭释放 ObjectURL）+ auto_submit 强制阻断", async () => {
    const threeImageRich: SocialPublishArticleRichPayload = {
      fullHtml: [
        "<p>开篇导语段落。</p>",
        '<p data-frame-image-slot="img_a" data-frame-image-index="1"><strong>【插图 1：架构总览】</strong></p>',
        "<p>中段深入解析。</p>",
        '<p data-frame-image-slot="img_b" data-frame-image-index="2"><strong>【插图 2：压测火焰图】</strong></p>',
        "<p>后段容灾策略。</p>",
        '<p data-frame-image-slot="img_c" data-frame-image-index="3"><strong>【插图 3：恢复时间线】</strong></p>',
        "<p>全文结语。</p>",
      ].join(""),
      plainText: "开篇导语段落。中段深入解析。后段容灾策略。全文结语。",
      summaryLead: "开篇导语段落。",
      segments: [
        { kind: "html", html: "<p>开篇导语段落。</p>", plainText: "开篇导语段落。" },
        { kind: "image", slotKey: "img_a", assetKey: "inline:0", ordinal: 0, caption: "架构总览", alt: "架构总览" },
        { kind: "html", html: "<p>中段深入解析。</p>", plainText: "中段深入解析。" },
        { kind: "image", slotKey: "img_b", assetKey: "inline:1", ordinal: 1, caption: "压测火焰图", alt: "压测火焰图" },
        { kind: "html", html: "<p>后段容灾策略。</p>", plainText: "后段容灾策略。" },
        { kind: "image", slotKey: "img_c", assetKey: "inline:2", ordinal: 2, caption: "恢复时间线", alt: "恢复时间线" },
        { kind: "html", html: "<p>全文结语。</p>", plainText: "全文结语。" },
      ],
      sanitizedCounts: { externalLinks: 3, bareUrls: 1, leadGenPhrases: 2 },
    };

    // 1. 第 1 张图成功上传正式 https:// CDN，第 2 张图卡在 blob: 超时 ->
    //    严禁清空第 1 张已传成功 CDN 节点，清理第 2 张残留 blob:，在其后追加剩余 HTML + 【插图 2..3】锚点，展开 Shadow DOM 托盘，且强制阻断 auto_submit！
    {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <textarea data-testid="toutiao-article-title-input" placeholder="请输入文章标题"></textarea>
          <div id="pm-editor" class="ProseMirror" contenteditable="true"></div>
          <textarea data-testid="toutiao-summary-input" placeholder="请输入摘要"></textarea>
          <button id="tt-submit-btn" type="button">发布</button>
        </body></html>`,
        { url: "https://mp.toutiao.com/profile_v4/graphic/publish" },
      );
      const doc = dom.window.document;
      const win = dom.window as unknown as Window & typeof globalThis;

      // 跟踪 URL.createObjectURL / URL.revokeObjectURL 生命周期，验证收起/关闭 100% 释放无内存泄漏
      const createdBlobUrls: string[] = [];
      const revokedBlobUrls: string[] = [];
      let blobCounter = 0;
      (win as unknown as { URL: typeof URL }).URL.createObjectURL = () => {
        blobCounter += 1;
        const u = `blob:https://mp.toutiao.com/tray-obj-${blobCounter}`;
        createdBlobUrls.push(u);
        return u;
      };
      (win as unknown as { URL: typeof URL }).URL.revokeObjectURL = (u: string) => {
        revokedBlobUrls.push(u);
      };

      // Mock ClipboardItem + navigator.clipboard.write 验证 JPEG 原图转 image/png Blob 后写入剪贴板
      const clipboardWrittenItems: Array<Record<string, Blob>> = [];
      class MockClipboardItem {
        readonly itemsMap: Record<string, Blob>;
        constructor(itemsMap: Record<string, Blob>) {
          this.itemsMap = itemsMap;
        }
      }
      (win as unknown as Record<string, unknown>).ClipboardItem = MockClipboardItem;
      Object.defineProperty(win.navigator, "clipboard", {
        configurable: true,
        value: {
          async write(items: MockClipboardItem[]) {
            for (const it of items) {
              clipboardWrittenItems.push(it.itemsMap);
            }
          },
        },
      });

      const editorEl = doc.getElementById("pm-editor")!;
      let pasteAttempt = 0;
      editorEl.addEventListener("paste", (rawEvt) => {
        const file = (rawEvt as ClipboardEvent).clipboardData?.files?.[0];
        if (!file) return;
        rawEvt.preventDefault();
        pasteAttempt += 1;
        const img = doc.createElement("img");
        if (pasteAttempt === 1) {
          img.setAttribute("src", "https://p3-sign.toutiaoimg.com/cdn/img-1-success.png");
        } else {
          // 第 2 张故意永远停在 blob:，触发超时无损降级
          img.setAttribute("src", "blob:https://mp.toutiao.com/stuck-on-second");
        }
        editorEl.appendChild(img);
      });

      let submitClicks = 0;
      let beforeSubmitLockCalls = 0;
      doc.getElementById("tt-submit-btn")!.addEventListener("click", () => { submitClicks += 1; });

      const f0 = new win.File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1])], "a.png", { type: "image/png" });
      // 第 2 张使用 image/jpeg 测试托盘一键复制时自动转为 image/png Blob
      const f1Jpeg = new win.File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 2, 3])], "b.jpg", { type: "image/jpeg" });
      const f2 = new win.File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 3])], "c.png", { type: "image/png" });

      const res = await adapters.runPlatformAdapter({
        doc,
        win,
        modality: "article",
        articleRich: threeImageRich,
        inlineImagesByKey: { "inline:0": f0, "inline:1": f1Jpeg, "inline:2": f2 },
        target: makeTarget("toutiao", {
          creatorUploadUrl: "https://mp.toutiao.com/profile_v4/graphic/publish",
          title: "中途图床超时无损前缀保留与托盘接力测试",
          description: "验证第 1 张保留、第 2/3 张锚点与托盘高亮、阻断 auto_submit",
          posterUrl: "",
          customPoster: false,
          articleRich: threeImageRich,
        }),
        mode: "auto_submit",
        scheduledPublishAt: null,
        onBeforeSubmit: () => {
          beforeSubmitLockCalls += 1;
          return { allowed: true };
        },
        options: {
          ...FAST_ADAPTER_OPTS,
          inlineImageProbeMs: 15,
          inlineImageUploadTimeoutMs: 80,
        },
      });

      // 安全门控：存在待粘贴插图时，即使 mode === "auto_submit" 也必须强制停在 prefilled，0 次点击发布！
      assert.equal(res.status, "prefilled");
      assert.equal(submitClicks, 0, "激活 L1 待粘贴托盘时严禁自动点击发布按钮");
      assert.equal(beforeSubmitLockCalls, 0);
      assert.match(res.note ?? "", /1\/3/);

      const finalHtml = editorEl.innerHTML;
      // 第 1 张已成功上传的正式 CDN 节点必须保留！第 2 张卡住的 blob: 必须被清理！第 2、3 张必须转为【插图 2/3】锚点！
      assert.match(finalHtml, /https:\/\/p3-sign\.toutiaoimg\.com\/cdn\/img-1-success\.png/);
      assert.equal(/blob:|data:|frame-media:/i.test(finalHtml), false, `编辑器内不得残留卡住的 blob: 节点: ${finalHtml}`);
      assert.equal(/【插图 1/.test(finalHtml), false, "第 1 张已成功上传图床，不应被重置回【插图 1】占位");
      assert.match(finalHtml, /【插图 2：压测火焰图】/);
      assert.match(finalHtml, /【插图 3：恢复时间线】/);
      assert.match(finalHtml, /全文结语。/);

      const posImg1 = finalHtml.indexOf("https://p3-sign.toutiaoimg.com/cdn/img-1-success.png");
      const posMid = finalHtml.indexOf("中段深入解析。");
      const posAnchor2 = finalHtml.indexOf("【插图 2：压测火焰图】");
      const posAnchor3 = finalHtml.indexOf("【插图 3：恢复时间线】");
      const posEnd = finalHtml.indexOf("全文结语。");
      assert.ok(posImg1 < posMid && posMid < posAnchor2 && posAnchor2 < posAnchor3 && posAnchor3 < posEnd);

      // 核验 Shadow DOM 悬浮托盘（#frame-cn-article-image-tray-host + open shadowRoot）
      const trayHost = doc.getElementById(adapters.ARTICLE_IMAGE_TRAY_HOST_ID);
      assert.ok(trayHost, "应挂载 #frame-cn-article-image-tray-host 悬浮托盘宿主");
      const shadow = trayHost!.shadowRoot;
      assert.ok(shadow, "悬浮托盘必须使用 attachShadow({ mode: 'open' }) 隔离页面样式");
      assert.equal(
        shadow!.querySelector('[data-testid="tray-sanitized-badge"]')?.textContent,
        "已净化 4 处外链 / 2 处导流词",
      );

      const cards = Array.from(shadow!.querySelectorAll('[data-testid="tray-image-card"]'));
      assert.equal(cards.length, 3);
      assert.equal(cards[0]!.getAttribute("data-tray-status"), "inserted");
      assert.equal(cards[0]!.getAttribute("data-highlighted"), "false");
      assert.match(cards[0]!.textContent ?? "", /已自动插入 ✓/);
      assert.equal(cards[1]!.getAttribute("data-tray-status"), "pending");
      assert.equal(cards[1]!.getAttribute("data-highlighted"), "true");
      assert.match(cards[1]!.textContent ?? "", /待粘贴/);
      assert.equal(cards[2]!.getAttribute("data-tray-status"), "pending");
      assert.equal(cards[2]!.getAttribute("data-highlighted"), "true");

      // 点击第 2 张（JPEG 原图）的「一键复制原图」-> 写入 image/png Blob 并更新状态为「已复制 ✓」
      const copyBtn2 = cards[1]!.querySelector('[data-testid="tray-copy-btn"]') as HTMLButtonElement;
      copyBtn2.click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(clipboardWrittenItems.length, 1);
      assert.ok(clipboardWrittenItems[0]!["image/png"] instanceof win.Blob);
      assert.equal(clipboardWrittenItems[0]!["image/png"]!.type, "image/png");
      assert.equal(cards[1]!.getAttribute("data-tray-status"), "copied");
      assert.match(cards[1]!.textContent ?? "", /已复制 ✓/);

      // 验证收起与关闭释放全部 URL.revokeObjectURL 防内存泄漏
      assert.equal(createdBlobUrls.length, 3);
      assert.equal(revokedBlobUrls.length, 0);
      const toggleBtn = shadow!.querySelector('[data-testid="tray-toggle-btn"]') as HTMLButtonElement;
      toggleBtn.click(); // 收起
      assert.equal(revokedBlobUrls.length, 3, "点击收起托盘时必须立即释放全部 3 个缩略图 ObjectURL");
      toggleBtn.click(); // 重新展开
      assert.equal(createdBlobUrls.length, 6);
      const closeBtn = shadow!.querySelector('[data-testid="tray-close-btn"]') as HTMLButtonElement;
      closeBtn.click(); // 关闭
      assert.equal(revokedBlobUrls.length, 6, "点击关闭托盘时必须释放全部新创建的 ObjectURL");
      assert.equal(doc.getElementById(adapters.ARTICLE_IMAGE_TRAY_HOST_ID), null);
    }

    // 2. 第 1 张图即未响应 -> 完整回退至干净 L1 fullHtml（含【插图 1..3】锚点），且无 ClipboardItem 环境给出下载兜底提示不崩溃
    {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <input data-testid="alipay-article-title-input" type="text" placeholder="请输入标题" />
          <div id="ap-ed" class="ql-editor" contenteditable="true"></div>
        </body></html>`,
        { url: "https://s.alipay.com/article/edit" },
      );
      const doc = dom.window.document;
      const win = dom.window as unknown as Window & typeof globalThis;
      const f0 = new win.File([new Uint8Array([1])], "a.png", { type: "image/png" });
      const f1 = new win.File([new Uint8Array([2])], "b.png", { type: "image/png" });
      const f2 = new win.File([new Uint8Array([3])], "c.png", { type: "image/png" });

      const res = await adapters.runPlatformAdapter({
        doc,
        win,
        modality: "article",
        articleRich: threeImageRich,
        inlineImagesByKey: { "inline:0": f0, "inline:1": f1, "inline:2": f2 },
        target: makeTarget("alipay_life", {
          creatorUploadUrl: "https://s.alipay.com",
          title: "首图无响应全量 L1 无损回退测试",
          posterUrl: "",
          customPoster: false,
          articleRich: threeImageRich,
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: {
          ...FAST_ADAPTER_OPTS,
          inlineImageProbeMs: 10,
          inlineImageUploadTimeoutMs: 50,
        },
      });

      assert.equal(res.status, "prefilled");
      const html = doc.getElementById("ap-ed")!.innerHTML;
      assert.match(html, /【插图 1：架构总览】/);
      assert.match(html, /【插图 2：压测火焰图】/);
      assert.match(html, /【插图 3：恢复时间线】/);
      const trayHost = doc.getElementById(adapters.ARTICLE_IMAGE_TRAY_HOST_ID)!;
      const shadow = trayHost.shadowRoot!;
      const firstCopyBtn = shadow.querySelector('[data-testid="tray-copy-btn"]') as HTMLButtonElement;
      firstCopyBtn.click();
      const feedbackText = shadow.querySelector('[data-testid="tray-feedback"]')?.textContent ?? "";
      assert.match(feedbackText, /下载原图/);
      (shadow.querySelector('[data-testid="tray-close-btn"]') as HTMLButtonElement).click();
    }
  });

  it("[Codex Audit F-12] 富文本编辑器粘贴第 2 张图重建第 1 张 CDN DOM 节点时绝不误判完成，且 auto_submit 最终 DOM 复核拦截残留临时图/占位节点", async () => {
    const twoImgRich: SocialPublishArticleRichPayload = {
      fullHtml: [
        "<p>第一段正文。</p>",
        '<p data-frame-image-slot="s1" data-frame-image-index="1"><strong>【插图 1：首图】</strong></p>',
        "<p>第二段正文。</p>",
        '<p data-frame-image-slot="s2" data-frame-image-index="2"><strong>【插图 2：次图】</strong></p>',
        "<p>收尾段正文。</p>",
      ].join(""),
      plainText: "第一段正文。第二段正文。收尾段正文。",
      summaryLead: "第一段正文。",
      segments: [
        { kind: "html", html: "<p>第一段正文。</p>", plainText: "第一段正文。" },
        { kind: "image", slotKey: "s1", assetKey: "inline:0", ordinal: 0, caption: "首图", alt: "首图" },
        { kind: "html", html: "<p>第二段正文。</p>", plainText: "第二段正文。" },
        { kind: "image", slotKey: "s2", assetKey: "inline:1", ordinal: 1, caption: "次图", alt: "次图" },
        { kind: "html", html: "<p>收尾段正文。</p>", plainText: "收尾段正文。" },
      ],
      sanitizedCounts: { externalLinks: 0, bareUrls: 0, leadGenPhrases: 0 },
    };

    // 1a. 粘贴第 2 张图时编辑器全量重渲染 innerHTML（销毁重建第 1 张已上传 CDN <img> 引用，同时第 2 张仍处于 blob: 上传态）：
    //     必须等到正式 https:// 图片数升至 2 且 blob: 清零后才继续追加「收尾段正文」！
    {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <textarea data-testid="toutiao-article-title-input" placeholder="请输入文章标题"></textarea>
          <div id="pm-remount" class="ProseMirror" contenteditable="true"></div>
          <button id="pub-btn" type="button">发布</button>
        </body></html>`,
        { url: "https://mp.toutiao.com/profile_v4/graphic/publish" },
      );
      const doc = dom.window.document;
      const win = dom.window as unknown as Window & typeof globalThis;
      const editorEl = doc.getElementById("pm-remount")!;

      let firstImgRef: HTMLImageElement | null = null;
      let pasteIdx = 0;
      editorEl.addEventListener("paste", (rawEvt) => {
        const file = (rawEvt as ClipboardEvent).clipboardData?.files?.[0];
        if (!file) return;
        rawEvt.preventDefault();
        pasteIdx += 1;
        if (pasteIdx === 1) {
          const img1 = doc.createElement("img");
          img1.id = "cdn-img-1";
          img1.setAttribute("src", "https://p3-sign.toutiaoimg.com/cdn/recreated-1.png");
          editorEl.appendChild(img1);
          firstImgRef = img1;
        } else {
          // 模拟框架状态重渲染：通过 innerHTML 重建整个编辑器子树（导致 #cdn-img-1 变成全新 DOM 节点引用），同时插入第 2 张 blob: 临时图
          editorEl.innerHTML = `${editorEl.innerHTML}<img id="pending-img-2" src="blob:https://mp.toutiao.com/pending-2" />`;
          assert.notEqual(doc.getElementById("cdn-img-1"), firstImgRef, "模拟重渲染必须替换第 1 张图的 DOM 节点引用");
          setTimeout(() => {
            const img2 = doc.getElementById("pending-img-2");
            if (img2) {
              img2.setAttribute("src", "https://p3-sign.toutiaoimg.com/cdn/recreated-2.png");
            }
          }, 35);
        }
      });

      const f0 = new win.File([new Uint8Array([1, 2])], "1.png", { type: "image/png" });
      const f1 = new win.File([new Uint8Array([3, 4])], "2.png", { type: "image/png" });
      const res = await adapters.runPlatformAdapter({
        doc,
        win,
        modality: "article",
        articleRich: twoImgRich,
        inlineImagesByKey: { "inline:0": f0, "inline:1": f1 },
        target: makeTarget("toutiao", {
          creatorUploadUrl: "https://mp.toutiao.com/profile_v4/graphic/publish",
          title: "DOM 重建防误判测试标题",
          posterUrl: "",
          customPoster: false,
          articleRich: twoImgRich,
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: { ...FAST_ADAPTER_OPTS, inlineImageUploadTimeoutMs: 400 },
      });

      assert.equal(res.status, "prefilled");
      const html = editorEl.innerHTML;
      assert.equal(/blob:/i.test(html), false);
      const idxImg2 = html.indexOf("https://p3-sign.toutiaoimg.com/cdn/recreated-2.png");
      const idxTail = html.indexOf("收尾段正文。");
      assert.ok(idxImg2 !== -1 && idxImg2 < idxTail, `收尾段落必须在第 2 张正式 CDN 图落定之后追加，实际: ${html}`);
    }

    // 1b. 若粘贴第 2 张图重建了第 1 张 CDN 节点且第 2 张永远停在 blob: 超时（且请求了 auto_submit）：
    //     绝不能把重建的第 1 张节点误判为第 2 张完成并点击发布！必须降级 L1_PARTIAL、保留重建的第 1 张 CDN 节点并阻断 auto_submit
    {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <textarea data-testid="toutiao-article-title-input" placeholder="请输入文章标题"></textarea>
          <div id="pm-stuck" class="ProseMirror" contenteditable="true"></div>
          <button id="pub-btn-stuck" type="button">发布</button>
        </body></html>`,
        { url: "https://mp.toutiao.com/profile_v4/graphic/publish" },
      );
      const doc = dom.window.document;
      const win = dom.window as unknown as Window & typeof globalThis;
      const editorEl = doc.getElementById("pm-stuck")!;
      let submitClicks = 0;
      doc.getElementById("pub-btn-stuck")!.addEventListener("click", () => { submitClicks += 1; });

      let pasteIdx = 0;
      editorEl.addEventListener("paste", (rawEvt) => {
        const file = (rawEvt as ClipboardEvent).clipboardData?.files?.[0];
        if (!file) return;
        rawEvt.preventDefault();
        pasteIdx += 1;
        if (pasteIdx === 1) {
          const img1 = doc.createElement("img");
          img1.setAttribute("src", "https://p3-sign.toutiaoimg.com/cdn/keep-1.png");
          editorEl.appendChild(img1);
        } else {
          editorEl.innerHTML = `${editorEl.innerHTML}<img id="forever-blob" src="blob:https://mp.toutiao.com/forever-stuck" />`;
        }
      });

      const f0 = new win.File([new Uint8Array([1])], "1.png", { type: "image/png" });
      const f1 = new win.File([new Uint8Array([2])], "2.png", { type: "image/png" });
      const res = await adapters.runPlatformAdapter({
        doc,
        win,
        modality: "article",
        articleRich: twoImgRich,
        inlineImagesByKey: { "inline:0": f0, "inline:1": f1 },
        target: makeTarget("toutiao", {
          creatorUploadUrl: "https://mp.toutiao.com/profile_v4/graphic/publish",
          title: "DOM 重建且次图卡死防抢点发布",
          posterUrl: "",
          customPoster: false,
          articleRich: twoImgRich,
        }),
        mode: "auto_submit",
        scheduledPublishAt: null,
        onBeforeSubmit: () => ({ allowed: true }),
        options: { ...FAST_ADAPTER_OPTS, inlineImageProbeMs: 10, inlineImageUploadTimeoutMs: 70 },
      });

      assert.equal(res.status, "prefilled");
      assert.equal(submitClicks, 0, "第 2 张图仍在 blob: 未落定时严禁误判完成并点击发布");
      assert.match(editorEl.innerHTML, /https:\/\/p3-sign\.toutiaoimg\.com\/cdn\/keep-1\.png/);
      assert.equal(/blob:/i.test(editorEl.innerHTML), false);
      assert.match(editorEl.innerHTML, /【插图 2：次图】/);
    }

    // 1c. auto_submit 最终 DOM 复核兜底：即使 L2 阶段曾短暂通过，但提交前编辑器将某张图回退为 blob: 或删减了正式图，finalizeRichArticleByMode 必须强制拦截
    {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <textarea data-testid="toutiao-article-title-input" placeholder="请输入文章标题"></textarea>
          <div id="pm-late-dirty" class="ProseMirror" contenteditable="true"></div>
          <textarea data-testid="toutiao-summary-input" placeholder="请输入摘要"></textarea>
          <button id="pub-btn-late" type="button">发布</button>
        </body></html>`,
        { url: "https://mp.toutiao.com/profile_v4/graphic/publish" },
      );
      const doc = dom.window.document;
      const win = dom.window as unknown as Window & typeof globalThis;
      const editorEl = doc.getElementById("pm-late-dirty")!;
      let submitClicks = 0;
      doc.getElementById("pub-btn-late")!.addEventListener("click", () => { submitClicks += 1; });

      let pasteIdx = 0;
      editorEl.addEventListener("paste", (rawEvt) => {
        const file = (rawEvt as ClipboardEvent).clipboardData?.files?.[0];
        if (!file) return;
        rawEvt.preventDefault();
        pasteIdx += 1;
        const img = doc.createElement("img");
        img.setAttribute("src", `https://p3-sign.toutiaoimg.com/cdn/ok-${pasteIdx}.png`);
        editorEl.appendChild(img);
      });
      // 当摘要框在 L2 结束后被写入时，模拟编辑器异步插入一张未完成的 blob: 图
      doc.querySelector('[data-testid="toutiao-summary-input"]')!.addEventListener("input", () => {
        const dirty = doc.createElement("img");
        dirty.setAttribute("src", "blob:https://mp.toutiao.com/late-unsettled");
        editorEl.appendChild(dirty);
      });

      const f0 = new win.File([new Uint8Array([1])], "1.png", { type: "image/png" });
      const f1 = new win.File([new Uint8Array([2])], "2.png", { type: "image/png" });
      const res = await adapters.runPlatformAdapter({
        doc,
        win,
        modality: "article",
        articleRich: twoImgRich,
        inlineImagesByKey: { "inline:0": f0, "inline:1": f1 },
        target: makeTarget("toutiao", {
          creatorUploadUrl: "https://mp.toutiao.com/profile_v4/graphic/publish",
          title: "提交前最终 DOM 复核拦截残留 blob 图",
          description: "触发摘要写入钩子",
          posterUrl: "",
          customPoster: false,
          articleRich: twoImgRich,
        }),
        mode: "auto_submit",
        scheduledPublishAt: null,
        onBeforeSubmit: () => ({ allowed: true }),
        options: FAST_ADAPTER_OPTS,
      });

      assert.equal(res.status, "prefilled");
      assert.equal(submitClicks, 0, "finalizeRichArticleByMode 最终 DOM 复核发现残留 blob: 必须拦截自动发布");
      assert.match(res.note ?? "", /图床尚未全部落定/);
    }
  });

  it("[Codex Audit F-32] modality === 'article' 封面经多资产流（role: 'cover_image'）传输时 content-creators.js 自动恢复 posterFile 注入封面框", async () => {
    const frameOrigin = "http://127.0.0.1:4317";
    const harness = createMockChromeHarness();
    const dispTicket = makeTicket("f32_art_disp");
    const coverTicket = makeTicket("f32_art_cover");
    const dispUrl = makeDispatchTicketUrl(frameOrigin, dispTicket);
    const coverUrl = `${frameOrigin}/api/agent/v1/social-publish/tickets/${coverTicket}/asset`;

    const coverBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...makeDeterministicBytes(300)]);
    const coverSha = sha256Hex(coverBytes);

    const textOnlyRich: SocialPublishArticleRichPayload = {
      fullHtml: "<p>测试长文经多资产流恢复 cover_image 封面文件。</p>",
      plainText: "测试长文经多资产流恢复 cover_image 封面文件。",
      summaryLead: null,
      segments: [{ kind: "html", html: "<p>测试长文经多资产流恢复 cover_image 封面文件。</p>", plainText: "测试长文" }],
      sanitizedCounts: { externalLinks: 0, bareUrls: 0, leadGenPhrases: 0 },
    };

    // 使用非默认资产键 cover:article + role: "cover_image" 且 target.posterUrl 置空，使得封面走 extraAssets 流而非顶层 poster 桶
    const assets: SocialPublishAsset[] = [
      {
        assetKey: "cover:article",
        role: "cover_image",
        ordinal: 1,
        url: coverUrl,
        fileName: "article-cover-16x9.png",
        mimeType: "image/png",
        sizeBytes: coverBytes.byteLength,
      },
    ];

    const payload: FramePublisherBridgeDispatchPayload = {
      dispatchId: "disp-audit-f32",
      modality: "article",
      mode: "prefill_review",
      scheduledPublishAt: null,
      dispatchTicketUrl: dispUrl,
      videoUrl: "",
      videoFileName: "f32.docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      sizeBytes: coverBytes.byteLength,
      assets,
      targets: [
        makeTarget("bilibili", {
          creatorUploadUrl: "https://member.bilibili.com/platform/upload/text/edit",
          title: "B站 Opus 专栏多资产流封面恢复测试",
          posterUrl: "",
          targetAssetKeys: ["cover:article"],
          articleRich: textOnlyRich,
        }),
      ],
    };

    const bg = backgroundModule.createBackgroundController({
      chromeApi: harness.backgroundChrome,
      fetchImpl: async (url) => {
        if (url === dispUrl) {
          return new Response(
            JSON.stringify(makeServerDispatchResponse(payload, { modality: "article", dispatchTicketUrl: dispUrl, assets })),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url === coverUrl) {
          return new Response(coverBytes, { status: 200, headers: { "content-type": "image/png" } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    bg.attach();

    harness.createTabChrome({ id: 1, url: `${frameOrigin}/` }).runtime.sendMessage({
      channel: FRAME_CN_PUBLISHER_CHANNEL,
      type: "FRAME_BRIDGE_DISPATCH",
      requestId: "req-audit-f32",
      bridgeToken: VALID_BRIDGE_TOKEN,
      payload,
    });
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(harness.createdTabs.length, 1);
    const biliTab = harness.createdTabs[0]!;

    const biliDom = new JSDOM(
      `<!doctype html><html><body>
        <input data-testid="bilibili-article-title-input" placeholder="请输入标题" />
        <div class="ql-editor" contenteditable="true"></div>
        <div class="cover-upload"><input id="f32-cover-input" type="file" accept="image/png" /></div>
      </body></html>`,
      { url: biliTab.url },
    );
    const client = contentCreatorsModule.startCreatorContentClient({
      win: biliDom.window as unknown as Window,
      doc: biliDom.window.document,
      chromeApi: harness.createTabChrome({ id: biliTab.id, url: biliTab.url }),
      adapters,
      adapterOptions: FAST_ADAPTER_OPTS,
    });
    await new Promise((r) => setTimeout(r, 120));
    client?.stopHeartbeat();

    const coverInput = biliDom.window.document.getElementById("f32-cover-input") as HTMLInputElement;
    assert.equal(coverInput.files?.length, 1, "content-creators.js 必须从 assembledAssets 中恢复 cover_image 并注入封面框");
    assert.equal(sha256Hex(new Uint8Array(await coverInput.files![0]!.arrayBuffer())), coverSha);
    bg.dispose();
  });

  it("[Codex Audit F-31] 多标签页并发等待 dispatchAssetCache 共享下载时，单标签关闭立即归还 streamSemaphore 唤醒排队标签，全部消费者离开联动 abort 共享 fetch", async () => {
    const frameOrigin = "http://127.0.0.1:4317";
    const inlineBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, ...makeDeterministicBytes(256)]);
    const richOneImg: SocialPublishArticleRichPayload = {
      fullHtml: '<p>正文</p><p data-frame-image-slot="s1" data-frame-image-index="1"><strong>【插图 1：图】</strong></p>',
      plainText: "正文",
      summaryLead: null,
      segments: [
        { kind: "html", html: "<p>正文</p>", plainText: "正文" },
        { kind: "image", slotKey: "s1", assetKey: "inline:0", ordinal: 0, caption: "图", alt: "图" },
      ],
      sanitizedCounts: { externalLinks: 0, bareUrls: 0, leadGenPhrases: 0 },
    };

    // 1. 3 个标签页并发（streamSemaphore 上限 2）：Tab1 与 Tab2 并发等待慢速 inline:0，Tab3 排队；
    //    关闭 Tab1 后，即使 inline:0 仍在下载中，Tab1 也必须立即退出并释放槽位让 Tab3 立即接管，且底层共享 fetch 不被误杀！
    {
      const harness = createMockChromeHarness();
      harness.grantedOriginPatterns.add("https://mp.toutiao.com/*");

      const dispTicket = makeTicket("f31_disp_a");
      const in0Ticket = makeTicket("f31_in0_a");
      const dispUrl = makeDispatchTicketUrl(frameOrigin, dispTicket);
      const in0Url = `${frameOrigin}/api/agent/v1/social-publish/tickets/${in0Ticket}/asset`;

      const assets: SocialPublishAsset[] = [
        {
          assetKey: "inline:0",
          role: "inline_image",
          ordinal: 10,
          url: in0Url,
          fileName: "shared.png",
          mimeType: "image/png",
          sizeBytes: inlineBytes.byteLength,
        },
      ];
      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-audit-f31-a",
        modality: "article",
        mode: "prefill_review",
        scheduledPublishAt: null,
        dispatchTicketUrl: dispUrl,
        videoUrl: "",
        videoFileName: "f31.docx",
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        sizeBytes: inlineBytes.byteLength,
        assets,
        targets: [
          makeTarget("douyin", {
            creatorUploadUrl: "https://creator.douyin.com/creator-micro/content/post/article",
            posterUrl: "",
            targetAssetKeys: ["inline:0"],
            articleRich: richOneImg,
          }),
          makeTarget("bilibili", {
            creatorUploadUrl: "https://member.bilibili.com/platform/upload/text/edit",
            posterUrl: "",
            targetAssetKeys: ["inline:0"],
            articleRich: richOneImg,
          }),
          makeTarget("toutiao", {
            creatorUploadUrl: "https://mp.toutiao.com/profile_v4/graphic/publish",
            posterUrl: "",
            targetAssetKeys: ["inline:0"],
            articleRich: richOneImg,
          }),
        ],
      };

      let resolveSlowInlineFetch: ((resp: Response) => void) | null = null;
      let sharedSignalA: AbortSignal | undefined;
      let inlineFetchCount = 0;

      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        maxConcurrentStreams: 2,
        fetchImpl: async (url, init) => {
          if (url === dispUrl) {
            return new Response(
              JSON.stringify(makeServerDispatchResponse(payload, { modality: "article", dispatchTicketUrl: dispUrl, assets })),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url === in0Url) {
            inlineFetchCount += 1;
            sharedSignalA = init?.signal ?? undefined;
            return await new Promise<Response>((resolve) => {
              resolveSlowInlineFetch = resolve;
            });
          }
          return new Response("not found", { status: 404 });
        },
      });
      bg.attach();

      harness.createTabChrome({ id: 1, url: `${frameOrigin}/` }).runtime.sendMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        type: "FRAME_BRIDGE_DISPATCH",
        requestId: "req-f31-a",
        bridgeToken: VALID_BRIDGE_TOKEN,
        payload,
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(harness.createdTabs.length, 3);
      const [tab1, tab2, tab3] = harness.createdTabs;

      const connectRawTab = (tab: { id: number; url: string }) => {
        const port = harness.createTabChrome({ id: tab.id, url: tab.url }).runtime.connect({
          name: adapters.MEDIA_STREAM_PORT_NAME,
        });
        const seenTypes: string[] = [];
        port.onMessage.addListener((m) => {
          const msg = m as { type?: string; kind?: string; seq?: number };
          seenTypes.push(String(msg.type || ""));
          if (msg.type === "MEDIA_CHUNK") {
            port.postMessage({ type: "MEDIA_CHUNK_ACK", kind: msg.kind, seq: msg.seq });
          }
        });
        port.postMessage({ type: "CREATOR_TAB_READY", url: tab.url, isLoginRedirect: false });
        return { port, seenTypes };
      };

      const c1 = connectRawTab(tab1!);
      const c2 = connectRawTab(tab2!);
      const c3 = connectRawTab(tab3!);
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(inlineFetchCount, 1);
      assert.equal(bg._state.streamSemaphore.getActiveCount(), 2);
      assert.equal(bg._state.streamSemaphore.getQueuedCount(), 1, "Tab3 应在 streamSemaphore 队列中等待");
      assert.equal(c3.seenTypes.includes("TASK_ASSIGNED"), false);

      // 慢速下载尚未返回时关闭 Tab1 -> Tab1 必须立即释放信号量槽位，让排队中的 Tab3 立即获得 TASK_ASSIGNED，且共享 fetch 保持存活！
      harness.triggerTabRemoved(tab1!.id);
      await new Promise((r) => setTimeout(r, 25));

      assert.equal(bg._state.streamSemaphore.getQueuedCount(), 0, "Tab1 关闭后必须立即归还 streamSemaphore 槽位唤醒 Tab3");
      assert.equal(c3.seenTypes.includes("TASK_ASSIGNED"), true, "排队中的 Tab3 应立即进入流传输而无需苦等慢速下载结束");
      assert.equal(sharedSignalA?.aborted, false, "仍有活跃消费者（Tab2/Tab3）等待时绝不能中止底层共享 fetch");

      resolveSlowInlineFetch!(new Response(inlineBytes, { status: 200, headers: { "content-type": "image/png" } }));
      await new Promise((r) => setTimeout(r, 50));

      assert.equal(c2.seenTypes.includes("MEDIA_STREAM_DONE"), true);
      assert.equal(c3.seenTypes.includes("MEDIA_STREAM_DONE"), true);
      assert.equal(inlineFetchCount, 1);
      c1.port.disconnect();
      c2.port.disconnect();
      c3.port.disconnect();
      bg.dispose();
    }

    // 2. 当等待同一共享下载的所有消费者全部关闭后，必须立即联动 abort 底层共享 fetch AbortSignal！
    {
      const harness = createMockChromeHarness();
      const dispTicket = makeTicket("f31_disp_b");
      const in0Ticket = makeTicket("f31_in0_b");
      const dispUrl = makeDispatchTicketUrl(frameOrigin, dispTicket);
      const in0Url = `${frameOrigin}/api/agent/v1/social-publish/tickets/${in0Ticket}/asset`;

      const assets: SocialPublishAsset[] = [
        {
          assetKey: "inline:0",
          role: "inline_image",
          ordinal: 10,
          url: in0Url,
          fileName: "shared-abort.png",
          mimeType: "image/png",
          sizeBytes: inlineBytes.byteLength,
        },
      ];
      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: "disp-audit-f31-b",
        modality: "article",
        mode: "prefill_review",
        scheduledPublishAt: null,
        dispatchTicketUrl: dispUrl,
        videoUrl: "",
        videoFileName: "f31b.docx",
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        sizeBytes: inlineBytes.byteLength,
        assets,
        targets: [
          makeTarget("douyin", {
            creatorUploadUrl: "https://creator.douyin.com/creator-micro/content/post/article",
            posterUrl: "",
            targetAssetKeys: ["inline:0"],
            articleRich: richOneImg,
          }),
          makeTarget("bilibili", {
            creatorUploadUrl: "https://member.bilibili.com/platform/upload/text/edit",
            posterUrl: "",
            targetAssetKeys: ["inline:0"],
            articleRich: richOneImg,
          }),
        ],
      };

      let sharedSignalB: AbortSignal | undefined;
      const bg = backgroundModule.createBackgroundController({
        chromeApi: harness.backgroundChrome,
        maxConcurrentStreams: 2,
        fetchImpl: async (url, init) => {
          if (url === dispUrl) {
            return new Response(
              JSON.stringify(makeServerDispatchResponse(payload, { modality: "article", dispatchTicketUrl: dispUrl, assets })),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url === in0Url) {
            sharedSignalB = init?.signal ?? undefined;
            return await new Promise<Response>(() => {});
          }
          return new Response("not found", { status: 404 });
        },
      });
      bg.attach();

      harness.createTabChrome({ id: 1, url: `${frameOrigin}/` }).runtime.sendMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        type: "FRAME_BRIDGE_DISPATCH",
        requestId: "req-f31-b",
        bridgeToken: VALID_BRIDGE_TOKEN,
        payload,
      });
      await new Promise((r) => setTimeout(r, 35));
      const [tab1, tab2] = harness.createdTabs;

      const p1 = harness.createTabChrome({ id: tab1!.id, url: tab1!.url }).runtime.connect({ name: adapters.MEDIA_STREAM_PORT_NAME });
      const p2 = harness.createTabChrome({ id: tab2!.id, url: tab2!.url }).runtime.connect({ name: adapters.MEDIA_STREAM_PORT_NAME });
      p1.postMessage({ type: "CREATOR_TAB_READY", url: tab1!.url, isLoginRedirect: false });
      p2.postMessage({ type: "CREATOR_TAB_READY", url: tab2!.url, isLoginRedirect: false });
      await new Promise((r) => setTimeout(r, 25));

      assert.ok(sharedSignalB, "共享拉流必须传入底层 AbortSignal");
      assert.equal(sharedSignalB!.aborted, false);

      // 先关闭第 1 个标签页：第 2 个仍在等待，共享信号保持未中止
      harness.triggerTabRemoved(tab1!.id);
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(sharedSignalB!.aborted, false);

      // 再关闭最后 1 个等待消费者：所有消费者均已离开，底层共享 fetch 必须立即被联动 abort！
      harness.triggerTabRemoved(tab2!.id);
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(sharedSignalB!.aborted, true, "全部等待消费者离开后必须立即联动 abort 底层共享 fetch");
      assert.equal(bg._state.streamSemaphore.getActiveCount(), 0);
      bg.dispose();
    }
  });

  it("[Codex Audit F-43] DISPATCH_ACK 返回后立即调用 dispose()，受控延迟定时器被清理且绝不异步创建孤儿创作者标签页或残留回放", async () => {
    const frameOrigin = "http://127.0.0.1:4317";
    const harness = createMockChromeHarness();
    const ticket = makeTicket("f43_dispose_tabs");
    const videoBytes = makeDeterministicBytes(1024);

    const payload: FramePublisherBridgeDispatchPayload = {
      dispatchId: "disp-audit-f43",
      mode: "prefill_review",
      scheduledPublishAt: null,
      videoUrl: makeVideoTicketUrl(frameOrigin, ticket),
      videoFileName: "f43.mp4",
      mimeType: "video/mp4",
      sizeBytes: videoBytes.byteLength,
      targets: [
        makeTarget("douyin", { posterUrl: "" }),
        makeTarget("bilibili", { posterUrl: "" }),
      ],
    };

    const bg = backgroundModule.createBackgroundController({
      chromeApi: harness.backgroundChrome,
      fetchImpl: async (url) => {
        if (url === makeDispatchTicketUrl(frameOrigin, ticket)) {
          return new Response(JSON.stringify(makeServerDispatchResponse(payload)), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(videoBytes, { status: 200, headers: { "content-type": "video/mp4" } });
      },
    });
    bg.attach();

    let ackReceived = false;
    harness.createTabChrome({ id: 1, url: `${frameOrigin}/` }).runtime.sendMessage(
      {
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        type: "FRAME_BRIDGE_DISPATCH",
        requestId: "req-f43",
        bridgeToken: VALID_BRIDGE_TOKEN,
        payload,
      },
      (res) => {
        const ack = res as { ok?: boolean };
        assert.equal(ack.ok, true);
        ackReceived = true;
        // 在 DISPATCH_ACK 回调同步栈内（0ms 延迟开页定时器尚未触发前）立即销毁旧控制器实例
        bg.dispose();
      },
    );

    await new Promise((r) => setTimeout(r, 60));
    assert.equal(ackReceived, true);
    assert.equal(harness.createdTabs.length, 0, "dispose() 调用后严禁由残留 0ms 定时器创建孤儿创作者标签页");
  });

  it("[Codex Audit R2-04] 网易音乐人及全平台入口导航严格禁点 button[type=submit] 与正式提交按钮（发布作品/立即发布/提交审核/确认发布），且已存在 disabled 上传控件时不盲搜点击", async () => {
    // 1. 网易音乐人页面已挂载处于 disabled 初始化态的上传框，且底部含「发布作品」「立即发布」「提交审核」及 type="submit" 按钮 -> prefill_review 必须 0 误点！
    {
      const neDom = new JSDOM(
        `<!doctype html><html><body>
          <form class="ne-music-form">
            <div class="slot"><label>原唱母带音频</label><input id="ne-master-dis" type="file" accept="audio/wav" disabled /></div>
            <div class="slot"><label>专辑封面</label><input id="ne-cover-dis" type="file" accept="image/png" /></div>
            <input id="ne-song-name" type="text" placeholder="请输入歌名" />
            <button id="ne-btn-pubwork" type="button">发布作品</button>
            <button id="ne-btn-submit-type" type="submit">上传音乐</button>
            <button id="ne-btn-audit" type="button">提交审核</button>
            <button id="ne-btn-now" type="button">立即发布</button>
            <button id="ne-btn-confirm" type="button">确认发布</button>
          </form>
        </body></html>`,
        { url: "https://creator.music.163.com/music/upload" },
      );
      const doc = neDom.window.document;
      const win = neDom.window as unknown as Window & typeof globalThis;
      let forbiddenClicks = 0;
      for (const id of ["ne-btn-pubwork", "ne-btn-submit-type", "ne-btn-audit", "ne-btn-now", "ne-btn-confirm"]) {
        doc.getElementById(id)!.addEventListener("click", () => { forbiddenClicks += 1; });
      }
      // 模拟母带框 20ms 后解除 disabled 就绪
      setTimeout(() => {
        (doc.getElementById("ne-master-dis") as HTMLInputElement).disabled = false;
      }, 20);

      const wavFile = new win.File([new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2])], "song.wav", { type: "audio/wav" });
      const res = await adapters.runPlatformAdapter({
        doc,
        win,
        modality: "music_release",
        audioFile: wavFile,
        target: makeTarget("netease_creator", {
          creatorUploadUrl: "https://creator.music.163.com",
          title: "星河不误触",
          posterUrl: "",
        }),
        mode: "prefill_review",
        scheduledPublishAt: null,
        options: { ...FAST_ADAPTER_OPTS, uploadInputTimeoutMs: 120 },
      });

      assert.equal(res.status, "prefilled");
      assert.equal(forbiddenClicks, 0, "严禁误点发布作品/立即发布/提交审核/确认发布或 type=submit 按钮");
      assert.equal((doc.getElementById("ne-master-dis") as HTMLInputElement).files?.[0]?.name, "song.wav");
    }

    // 2. 直接验证 clickEntryOrSubTabIfPresent：已存在 disabled file input 时拒绝普通按钮与一切提交控件，仅允许页签 [role="tab"] / 链接 <a> / 导航菜单
    {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <input type="file" accept="video/mp4" disabled />
          <form>
            <button id="f-implicit-submit">发视频</button>
            <button id="f-explicit-submit" type="submit">发视频</button>
          </form>
          <button id="loose-btn" type="button">发视频</button>
          <button id="formal-pub" type="button">发布作品</button>
          <nav class="creator-sidebar">
            <a id="valid-nav-link" href="#video">上传入口</a>
          </nav>
          <div role="tablist">
            <button id="valid-tab" role="tab" type="button">短视频</button>
          </div>
        </body></html>`,
        { url: "https://s.alipay.com" },
      );
      const doc = dom.window.document;
      const win = dom.window as unknown as Window & typeof globalThis;
      let badClicks = 0;
      for (const id of ["f-implicit-submit", "f-explicit-submit", "loose-btn", "formal-pub"]) {
        doc.getElementById(id)!.addEventListener("click", () => { badClicks += 1; });
      }
      const shouldNotClick = await adapters.clickEntryOrSubTabIfPresent(
        doc,
        win,
        ['#f-explicit-submit', '#formal-pub'],
        ["发布作品", "立即发布", "提交审核", "确认发布", "发布", "发视频"],
        10,
      );
      assert.equal(shouldNotClick, false);
      assert.equal(badClicks, 0);

      let navLinkClicks = 0;
      doc.getElementById("valid-nav-link")!.addEventListener("click", (e) => {
        e.preventDefault();
        navLinkClicks += 1;
      });
      const clickedNav = await adapters.clickEntryOrSubTabIfPresent(doc, win, [], ["上传入口"], 10);
      assert.equal(clickedNav, true);
      assert.equal(navLinkClicks, 1);
    }
  });

  it("[Codex Audit R2-05] await onBeforeSubmit() 提交锁等待期间富文本编辑器重挂载或图片回退为 blob:/data: 时，verifyBeforeClick 同步拦截 finalButton.click()", async () => {
    const richOneImg: SocialPublishArticleRichPayload = {
      fullHtml: '<p>正文</p><p data-frame-image-slot="s1" data-frame-image-index="1"><strong>【插图 1：图】</strong></p>',
      plainText: "正文",
      summaryLead: "正文",
      segments: [
        { kind: "html", html: "<p>正文</p>", plainText: "正文" },
        { kind: "image", slotKey: "s1", assetKey: "inline:0", ordinal: 0, caption: "图", alt: "图" },
      ],
      sanitizedCounts: { externalLinks: 0, bareUrls: 0, leadGenPhrases: 0 },
    };

    const dom = new JSDOM(
      `<!doctype html><html><body>
        <textarea data-testid="toutiao-article-title-input" placeholder="请输入文章标题"></textarea>
        <div id="editor-host"><div id="pm-initial" class="ProseMirror" contenteditable="true"></div></div>
        <textarea data-testid="toutiao-summary-input" placeholder="请输入摘要"></textarea>
        <button id="tt-final-pub" type="button">发布</button>
      </body></html>`,
      { url: "https://mp.toutiao.com/profile_v4/graphic/publish" },
    );
    const doc = dom.window.document;
    const win = dom.window as unknown as Window & typeof globalThis;

    doc.getElementById("pm-initial")!.addEventListener("paste", (rawEvt) => {
      const file = (rawEvt as ClipboardEvent).clipboardData?.files?.[0];
      if (!file) return;
      rawEvt.preventDefault();
      const img = doc.createElement("img");
      img.setAttribute("src", "https://p3-sign.toutiaoimg.com/cdn/initially-ok.png");
      doc.getElementById("pm-initial")!.appendChild(img);
    });

    let publishClicks = 0;
    let lockAcquired = false;
    doc.getElementById("tt-final-pub")!.addEventListener("click", () => { publishClicks += 1; });

    const imgFile = new win.File([new Uint8Array([1, 2, 3])], "1.png", { type: "image/png" });
    const res = await adapters.runPlatformAdapter({
      doc,
      win,
      modality: "article",
      articleRich: richOneImg,
      inlineImagesByKey: { "inline:0": imgFile },
      target: makeTarget("toutiao", {
        creatorUploadUrl: "https://mp.toutiao.com/profile_v4/graphic/publish",
        title: "提交锁等待期 DOM 回退防抢发测试",
        description: "摘要",
        posterUrl: "",
        customPoster: false,
        articleRich: richOneImg,
      }),
      mode: "auto_submit",
      scheduledPublishAt: null,
      onBeforeSubmit: async () => {
        await new Promise((r) => setTimeout(r, 20));
        lockAcquired = true;
        // 模拟在等待后台持久化提交锁的异步窗口内，编辑器重挂载了全新 .ProseMirror 容器且图片回退成 blob:
        doc.getElementById("editor-host")!.innerHTML = `
          <div id="pm-remounted" class="ProseMirror" contenteditable="true">
            <p>正文</p>
            <img src="blob:https://mp.toutiao.com/reverted-after-lock" />
          </div>
        `;
        return { allowed: true };
      },
      options: FAST_ADAPTER_OPTS,
    });

    assert.equal(lockAcquired, true, "应真实走入 onBeforeSubmit 锁返回后的同步点击前门控");
    assert.equal(res.status, "prefilled");
    assert.equal(publishClicks, 0, "提交锁返回后发现编辑器回退 blob: 必须同步中止 finalButton.click()");
    assert.match(res.note ?? "", /提交锁确认后同步复核/);
  });

  it("[Codex Audit R2-06] 串行多图（sequential）中途第 3 张预览递增超时立即停止后续盲注，且 auto_submit 核验预览数不足时强制降级 prefilled 绝不漏图强发", async () => {
    const wbDom = new JSDOM(
      `<!doctype html><html><body>
        <div id="homeWrap">
          <div class="Composer_wrap">
            <textarea id="wb-main-editor" placeholder="有什么新鲜事想分享给大家？"></textarea>
            <input id="wb-seq-file" type="file" accept="image/png,image/jpeg" />
            <div id="wb-thumb-list"></div>
            <button id="wb-send-btn" type="button">发送</button>
          </div>
        </div>
      </body></html>`,
      { url: "https://weibo.com" },
    );
    const wbDoc = wbDom.window.document;
    const win = wbDom.window as unknown as Window & typeof globalThis;

    const injectedNames: string[] = [];
    let sendClicks = 0;
    wbDoc.getElementById("wb-send-btn")!.addEventListener("click", () => { sendClicks += 1; });

    const seqInp = wbDoc.getElementById("wb-seq-file") as HTMLInputElement;
    seqInp.addEventListener("change", () => {
      const f = seqInp.files?.[0];
      if (!f) return;
      injectedNames.push(f.name);
      // 仅前 2 张成功渲染预览缩略图；第 3 张模拟上传卡死不产生新预览节点！
      if (injectedNames.length <= 2) {
        const slot = wbDoc.createElement("div");
        slot.className = "woo-picture-slot";
        wbDoc.getElementById("wb-thumb-list")!.appendChild(slot);
      }
    });

    const fiveFiles = Array.from({ length: 5 }, (_, i) =>
      new win.File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, i + 1])], `P${i + 1}.png`, { type: "image/png" }),
    );

    const res = await adapters.runPlatformAdapter({
      doc: wbDoc,
      win,
      modality: "image_set",
      imageFiles: fiveFiles,
      target: makeTarget("weibo", {
        creatorUploadUrl: "https://weibo.com",
        title: "五图串行超时防盲注测试",
        description: "第 3 张卡住时绝不继续盲注 P4/P5，也绝不自动发送残缺 2 图",
        posterUrl: "",
        customPoster: false,
      }),
      mode: "auto_submit",
      scheduledPublishAt: null,
      onBeforeSubmit: () => ({ allowed: true }),
      options: { ...FAST_ADAPTER_OPTS, sequentialStepTimeoutMs: 35 },
    });

    assert.deepEqual(
      injectedNames,
      ["P1.png", "P2.png", "P3.png"],
      "第 3 张等待预览递增超时后必须立即停止循环，严禁继续盲注 P4.png 与 P5.png",
    );
    assert.equal(res.status, "prefilled");
    assert.equal(sendClicks, 0, "就绪预览数（2）小于期望张数（5）时严禁在 auto_submit 下漏图强发");
    assert.match(res.note ?? "", /2\/5/);
  });

  it("[Codex Audit R2-07] 企鹅号带内嵌配图长文在仅呈现 Markdown 编辑器降级填入 [配图：...] 占位时，挂载配图悬浮托盘并强制阻断 auto_submit", async () => {
    const richWithImg: SocialPublishArticleRichPayload = {
      fullHtml: '<p>导语</p><p data-frame-image-slot="arch_1" data-frame-image-index="1"><strong>【插图 1：拓扑架构】</strong></p>',
      plainText: "导语",
      summaryLead: "导语",
      segments: [
        { kind: "html", html: "<p>导语</p>", plainText: "导语" },
        { kind: "image", slotKey: "arch_1", assetKey: "inline:0", ordinal: 0, caption: "拓扑架构", alt: "拓扑架构" },
      ],
      sanitizedCounts: { externalLinks: 2, bareUrls: 0, leadGenPhrases: 1 },
    };

    // 页面无富文本 [contenteditable="true"]，仅提供 Markdown 文本框
    const omDom = new JSDOM(
      `<!doctype html><html><body>
        <input data-testid="penguin-article-title-input" type="text" placeholder="请输入文章标题（6-30字）" />
        <div class="markdown-editor">
          <textarea data-testid="penguin-markdown-editor" placeholder="请输入 Markdown 正文"></textarea>
        </div>
        <textarea data-testid="penguin-summary-input" placeholder="请输入摘要"></textarea>
        <button id="om-pub-btn" type="button">发布</button>
      </body></html>`,
      { url: "https://om.qq.com/article/publish" },
    );
    const doc = omDom.window.document;
    const win = omDom.window as unknown as Window & typeof globalThis;
    let publishClicks = 0;
    doc.getElementById("om-pub-btn")!.addEventListener("click", () => { publishClicks += 1; });

    const inlineFile = new win.File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 7])], "arch.png", { type: "image/png" });
    const mdWithPlaceholder = "导语段落\n\n> [配图：拓扑架构]\n\n正文结论。";

    const res = await adapters.runPlatformAdapter({
      doc,
      win,
      modality: "article",
      articleRich: richWithImg,
      articleMarkdown: mdWithPlaceholder,
      inlineImageFiles: [inlineFile],
      inlineImagesByKey: { "inline:0": inlineFile },
      target: makeTarget("penguin", {
        creatorUploadUrl: "https://om.qq.com",
        title: "企鹅号 Markdown 降级防发配图占位符测试",
        description: "摘要",
        posterUrl: "",
        customPoster: false,
        articleMarkdown: mdWithPlaceholder,
        articleRich: richWithImg,
      }),
      mode: "auto_submit",
      scheduledPublishAt: null,
      onBeforeSubmit: () => ({ allowed: true }),
      options: FAST_ADAPTER_OPTS,
    });

    assert.equal(res.status, "prefilled");
    assert.equal(publishClicks, 0, "Markdown 文本框内含 [配图：...] 占位符时严禁在 auto_submit 下直接发布");
    assert.match((doc.querySelector('[data-testid="penguin-markdown-editor"]') as HTMLTextAreaElement).value, /\[配图：拓扑架构\]/);
    const trayHost = doc.getElementById(adapters.ARTICLE_IMAGE_TRAY_HOST_ID);
    assert.ok(trayHost && trayHost.shadowRoot, "降级至 Markdown 时应挂载 Shadow DOM 配图悬浮托盘辅助用户补贴插图");
    assert.equal(trayHost!.shadowRoot!.querySelectorAll('[data-testid="tray-image-card"]').length, 1);
    (trayHost!.shadowRoot!.querySelector('[data-testid="tray-close-btn"]') as HTMLButtonElement).click();
  });

  it("[Codex Audit R2-19] 扩展侧单张图片/封面资产流上限对齐提升至 32 MiB（放行 21..30 MiB 高清套图，拦截 > 32 MiB 超限图片）", () => {
    assert.equal(adapters.MAX_POSTER_STREAM_BYTES, 32 * 1024 * 1024);

    const frameOrigin = "http://127.0.0.1:4317";
    const nowMs = Date.now();
    const dispTicket = makeTicket("r2_19_disp");
    const imgTicket = makeTicket("r2_19_img25m");
    const dispUrl = makeDispatchTicketUrl(frameOrigin, dispTicket);
    const imgUrl = `${frameOrigin}/api/agent/v1/social-publish/tickets/${imgTicket}/asset`;

    const makeImgSetValidation = (imgSizeBytes: number) =>
      backgroundModule.validateAuthoritativeServerDispatch(
        {
          dispatchId: "disp-r2-19",
          modality: "image_set",
          mode: "prefill_review",
          scheduledPublishAt: null,
          dispatchTicketUrl: dispUrl,
          videoUrl: "",
          videoFileName: "hd-card.png",
          mimeType: "image/png",
          sizeBytes: imgSizeBytes,
          ticketExpiresAt: new Date(nowMs + 600_000).toISOString(),
          assets: [
            {
              assetKey: "image:0",
              role: "image_item",
              ordinal: 0,
              url: imgUrl,
              fileName: "hd-25mib.png",
              mimeType: "image/png",
              sizeBytes: imgSizeBytes,
            },
          ],
          targets: [
            makeTarget("xiaohongshu", {
              posterUrl: "",
              targetAssetKeys: ["image:0"],
            }),
          ],
        },
        {
          dispatchId: "disp-r2-19",
          bridgeToken: VALID_BRIDGE_TOKEN,
          frameTabId: 1,
          frameOrigin,
          videoUrl: "",
          videoTicket: "",
          dispatchTicketUrl: dispUrl,
          dispatchTicket: dispTicket,
          receiptsTicketUrl: "",
        },
        { nowMs },
      );

    // 25 MiB 合法高清套图（介于旧 20 MiB 与服务端 30 MiB 上限之间）必须通过校验
    const valid25MiB = makeImgSetValidation(25 * 1024 * 1024);
    assert.equal(valid25MiB.ok, true, valid25MiB.error);

    // 33 MiB 超限图片仍被严格拦截
    const over33MiB = makeImgSetValidation(33 * 1024 * 1024);
    assert.equal(over33MiB.ok, false);
  });

  it("[Codex Audit R2-20] dispatchVideoCache / dispatchAssetCache 容量淘汰严格跳过仍有活跃等待消费者的在途下载，绝不误杀 abort() 活跃流", async () => {
    const frameOrigin = "http://127.0.0.1:4317";
    const harness = createMockChromeHarness();
    const videoBytes = makeDeterministicBytes(1024);

    // 创建 3 个并发视频分发批次（超过 MAX_CACHED_DISPATCH_VIDEOS = 2）：
    // 前 2 批均处于在途下载且各有活跃等待消费者，此时启动第 3 批绝不能淘汰或 abort 前 2 批的共享 fetch！
    const batches = [1, 2, 3].map((n) => {
      const ticket = makeTicket(`r2_20_vid_${n}`);
      const videoUrl = makeVideoTicketUrl(frameOrigin, ticket);
      const dispUrl = makeDispatchTicketUrl(frameOrigin, ticket);
      const payload: FramePublisherBridgeDispatchPayload = {
        dispatchId: `disp-r2-20-${n}`,
        mode: "prefill_review",
        scheduledPublishAt: null,
        videoUrl,
        videoFileName: `v${n}.mp4`,
        mimeType: "video/mp4",
        sizeBytes: videoBytes.byteLength,
        targets: [
          makeTarget("douyin", { posterUrl: "" }),
          makeTarget("bilibili", { posterUrl: "" }),
        ],
      };
      return { n, ticket, videoUrl, dispUrl, payload };
    });

    const signals = new Map<number, AbortSignal | undefined>();
    const resolvers = new Map<number, (resp: Response) => void>();

    const bg = backgroundModule.createBackgroundController({
      chromeApi: harness.backgroundChrome,
      maxConcurrentStreams: 6,
      fetchImpl: async (url, init) => {
        for (const b of batches) {
          if (url === b.dispUrl) {
            return new Response(JSON.stringify(makeServerDispatchResponse(b.payload)), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (url === b.videoUrl) {
            signals.set(b.n, init?.signal ?? undefined);
            return await new Promise<Response>((resolve) => {
              resolvers.set(b.n, resolve);
            });
          }
        }
        return new Response("not found", { status: 404 });
      },
    });
    bg.attach();

    const frameChrome = harness.createTabChrome({ id: 1, url: `${frameOrigin}/` });
    for (const b of batches) {
      frameChrome.runtime.sendMessage({
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        type: "FRAME_BRIDGE_DISPATCH",
        requestId: `req-r2-20-${b.n}`,
        bridgeToken: VALID_BRIDGE_TOKEN,
        payload: b.payload,
      });
    }
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(harness.createdTabs.length, 6);

    // 依次连接第 1、2、3 批的首个标签页触发共享视频缓存下载
    const activePorts = [0, 2, 4].map((tabIdx) => {
      const tab = harness.createdTabs[tabIdx]!;
      const port = harness.createTabChrome({ id: tab.id, url: tab.url }).runtime.connect({
        name: adapters.MEDIA_STREAM_PORT_NAME,
      });
      const events: string[] = [];
      port.onMessage.addListener((m) => {
        const msg = m as { type?: string; kind?: string; seq?: number };
        events.push(String(msg.type || ""));
        if (msg.type === "MEDIA_CHUNK") {
          port.postMessage({ type: "MEDIA_CHUNK_ACK", kind: msg.kind, seq: msg.seq });
        }
      });
      port.postMessage({ type: "CREATOR_TAB_READY", url: tab.url, isLoginRedirect: false });
      return { port, events };
    });
    await new Promise((r) => setTimeout(r, 35));

    assert.equal(signals.size, 3);
    assert.equal(signals.get(1)?.aborted, false, "第 1 批仍有活跃等待消费者，第 3 批进入时绝不能将其淘汰或 abort()");
    assert.equal(signals.get(2)?.aborted, false, "第 2 批仍有活跃等待消费者，第 3 批进入时绝不能将其淘汰或 abort()");
    assert.equal(signals.get(3)?.aborted, false);

    // 放行全部 3 路在途下载，3 批消费者均应完整收到 MEDIA_STREAM_DONE
    for (const n of [1, 2, 3]) {
      resolvers.get(n)!(new Response(videoBytes, { status: 200, headers: { "content-type": "video/mp4" } }));
    }
    await new Promise((r) => setTimeout(r, 60));

    for (const item of activePorts) {
      assert.equal(item.events.includes("MEDIA_STREAM_DONE"), true);
      item.port.disconnect();
    }
    bg.dispose();
  });
});
