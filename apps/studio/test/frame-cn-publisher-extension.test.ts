import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import type { DomesticVideoPlatform } from "../src/shared/agent/generated/contracts.js";
import {
  DOMESTIC_PLATFORM_ORDER,
  DOMESTIC_PLATFORM_SPECS,
  FRAME_CN_PUBLISHER_CHANNEL,
  FRAME_CN_PUBLISHER_VERSION,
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
  readonly MAX_WIRE_CHUNK_BYTES: number;
  readonly RAW_MEDIA_CHUNK_BYTES: number;
  readonly MAX_VIDEO_STREAM_BYTES: number;
  readonly LARGE_VIDEO_SERIAL_THRESHOLD_BYTES: number;
  readonly LOGIN_REQUIRED_NOTE: string;
  readonly PREFILLED_REVIEW_NOTE: string;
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
  readonly CREATOR_ORIGINS_BY_PLATFORM: Readonly<Record<DomesticVideoPlatform, string>>;
  uint8ToBase64Chunk(bytes: Uint8Array): string;
  base64ChunkToUint8(base64: string): Uint8Array;
  sanitizeTopicTag(raw: string, maxChars?: number): string;
  formatScheduledDateTime(iso: string | null): string | null;
  isToggleEnabled(el: Element | null): boolean;
  hasActiveUploadIndicator(doc: Document, win?: Window): boolean;
  hasUploadFailureSignal(doc: Document, win?: Window): boolean;
  applyScheduleIfNeeded(
    doc: Document,
    win: Window & typeof globalThis,
    scheduledPublishAt: string | null,
    options?: Record<string, unknown>,
  ): Promise<ScheduleResult>;
  runPlatformAdapter(params: {
    doc: Document;
    win: Window & typeof globalThis;
    videoFile: File;
    posterFile?: File | null;
    posterExpected?: boolean;
    target: Omit<FramePublisherBridgeTarget, "posterUrl"> & { posterUrl?: string; hasPoster?: boolean };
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
    };
  }): Promise<{ status: "prefilled" | "submitted" | "failed"; note: string | null }>;
}

interface ExtensionBackgroundApi {
  readonly BUILTIN_WORKBENCH_ORIGINS: readonly string[];
  readonly AUTHORIZED_ORIGINS_STORAGE_KEY: string;
  readonly RUNTIME_LOCAL_STORAGE_KEY: string;
  readonly MAX_PROGRESS_NOTE_CHARS: number;
  sanitizeProgressNote(note: unknown): string | null;
  scriptIdForOrigin(origin: string): string;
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
    handleTabRemoved(tabId: number): void;
    handleWindowRemoved(windowId: number): void;
    handleAlarm(alarm: { name: string }): void;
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
      for (const o of origins) grantedOriginPatterns.add(o);
      if (cb) cb(true);
      return Promise.resolve(true);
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

  const backgroundChrome = {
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
        addListener(_fn: () => void) {},
      },
      onStartup: {
        addListener(_fn: () => void) {},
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
    setThrowOnServerPortPostMessage(fn: ((msg: unknown) => boolean) | null) {
      throwOnServerPortPostMessage = fn;
    },
    setActiveQueryTab(tab: { id: number; url: string } | null) {
      activeQueryTab = tab;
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
      bgMessageListeners.length = 0;
      bgConnectListeners.length = 0;
      tabRemovedListeners.length = 0;
      tabUpdatedListeners.length = 0;
      windowRemovedListeners.length = 0;
      alarmListeners.length = 0;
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
    assert.equal(manifest.version, FRAME_CN_PUBLISHER_VERSION);
    assert.equal(adapters.FRAME_CN_PUBLISHER_CHANNEL, FRAME_CN_PUBLISHER_CHANNEL);
    assert.equal(adapters.FRAME_CN_PUBLISHER_VERSION, FRAME_CN_PUBLISHER_VERSION);

    assert.deepEqual(manifest.permissions, ["alarms", "storage", "scripting", "activeTab"]);
    assert.deepEqual(manifest.optional_host_permissions, ["https://*/*", "http://*/*"]);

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

    const expectedCreatorPatterns = DOMESTIC_PLATFORM_ORDER.map(
      (p) => `${DOMESTIC_PLATFORM_SPECS[p].creatorOrigin}/*`,
    );
    const expectedBuiltinPatterns = [
      "http://127.0.0.1:4317/*",
      "http://localhost:4317/*",
      "https://video.wangjinkun333.me/*",
    ];
    assert.deepEqual(
      [...manifest.host_permissions].sort(),
      [...expectedBuiltinPatterns, ...expectedCreatorPatterns].sort(),
    );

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

    // 2. 受控日期组件拒收原生赋值（在 input 事件后把值清空或改回旧值）-> 回读核验失败 -> auto_submit 绝不点击发布
    for (const platform of DOMESTIC_PLATFORM_ORDER) {
      const dom = new JSDOM(
        `<!doctype html><html><body>
          <input type="file" accept="video/mp4" />
          <input data-testid="${platform === "douyin" ? "douyin-title-input" : platform === "weixin_channels" ? "weixin-short-title" : platform === "xiaohongshu" ? "xhs-title-input" : platform === "bilibili" ? "bili-title-input" : "kuaishou-title-input"}" type="text" />
          ${platform === "bilibili" ? '<label><input type="radio" name="copyright" value="2" />转载</label>' : ""}
          <div data-testid="${platform === "douyin" ? "douyin-desc-editor" : platform === "weixin_channels" ? "weixin-desc-editor" : platform === "xiaohongshu" ? "xhs-desc-editor" : platform === "bilibili" ? "bili-desc-input" : "kuaishou-desc-editor"}" contenteditable="true"></div>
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
      reconnectGraceMs: 400,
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

    // 模拟 SW 休眠重启
    harness.clearBackgroundListeners();
    const bg2 = backgroundModule.createBackgroundController({
      chromeApi: harness.backgroundChrome,
      fetchImpl: makeFetch(),
      maxRawChunkBytes: chunkSize,
      reconnectGraceMs: 400,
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
});
