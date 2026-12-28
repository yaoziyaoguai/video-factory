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

interface ExtensionAdaptersApi {
  readonly FRAME_CN_PUBLISHER_CHANNEL: string;
  readonly FRAME_CN_PUBLISHER_VERSION: string;
  readonly MEDIA_STREAM_PORT_NAME: string;
  readonly MAX_WIRE_CHUNK_BYTES: number;
  readonly RAW_MEDIA_CHUNK_BYTES: number;
  readonly LOGIN_REQUIRED_NOTE: string;
  readonly PREFILLED_REVIEW_NOTE: string;
  readonly AUTO_SUBMITTED_NOTE: string;
  readonly COVER_NOT_INJECTED_SUFFIX: string;
  readonly CREATOR_ORIGINS_BY_PLATFORM: Readonly<Record<DomesticVideoPlatform, string>>;
  uint8ToBase64Chunk(bytes: Uint8Array): string;
  base64ChunkToUint8(base64: string): Uint8Array;
  formatScheduledDateTime(iso: string | null): string | null;
  runPlatformAdapter(params: {
    doc: Document;
    win: Window & typeof globalThis;
    videoFile: File;
    posterFile?: File | null;
    posterExpected?: boolean;
    target: Omit<FramePublisherBridgeTarget, "posterUrl"> & { posterUrl?: string; hasPoster?: boolean };
    mode: "prefill_review" | "auto_submit";
    scheduledPublishAt: string | null;
    options?: {
      uploadInputTimeoutMs?: number;
      fieldTimeoutMs?: number;
      submitReadyTimeoutMs?: number;
      modalTimeoutMs?: number;
      pollIntervalMs?: number;
      coverWaitMs?: number;
      topicSuggestWaitMs?: number;
      tagSettleMs?: number;
    };
  }): Promise<{ status: "prefilled" | "submitted" | "failed"; note: string | null }>;
}

interface ExtensionBackgroundApi {
  readonly MAX_PROGRESS_NOTE_CHARS: number;
  sanitizeProgressNote(note: unknown): string | null;
  scriptIdForOrigin(origin: string): string;
  createBackgroundController(options: {
    chromeApi: unknown;
    fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;
    maxRawChunkBytes?: number;
    maxInFlightChunks?: number;
    maxConcurrentStreams?: number;
    reconnectGraceMs?: number;
    maxReconnects?: number;
  }): {
    attach(): void;
    getPopupState(): Promise<{
      version: string;
      capabilities: readonly string[];
      dispatches: Array<{
        dispatchId: string;
        videoFileName: string;
        mode: string;
        sizeBytes: number;
        scheduledPublishAt: string | null;
        targets: Array<{
          platform: DomesticVideoPlatform;
          label: string;
          status: string;
          note: string | null;
          tabId: number | null;
        }>;
      }>;
    }>;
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

const g = globalThis as unknown as {
  FrameCnPublisherAdapters: ExtensionAdaptersApi;
  FrameCnPublisherBackground: ExtensionBackgroundApi;
  FrameCnPublisherContentFrame: ExtensionContentFrameApi;
  FrameCnPublisherContentCreators: ExtensionContentCreatorsApi;
  FrameCnPublisherPopup: ExtensionPopupApi;
};

const adapters = g.FrameCnPublisherAdapters;
const backgroundModule = g.FrameCnPublisherBackground;
const contentFrameModule = g.FrameCnPublisherContentFrame;
const contentCreatorsModule = g.FrameCnPublisherContentCreators;
const popupModule = g.FrameCnPublisherPopup;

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
 * 模拟真实 Chrome MV3 进程间通信总线（支持 permissions / scripting / storage.session / storage.local / tabs.onRemoved）：
 * 强制所有 runtime.sendMessage、tabs.sendMessage 与 port.postMessage 经过 JSON.stringify -> JSON.parse，
 * 并校验单条 Port IPC 消息字节长度严格不超过 4 MiB（4,194,304 字节）。
 */
function createMockChromeHarness(options?: {
  onExecuteScript?: (tabId: number, files: string[]) => void;
}) {
  type RuntimeMsgListener = (
    msg: unknown,
    sender: { tab?: { id: number; url: string }; url?: string; origin?: string; frameId?: number },
    sendResponse: (res?: unknown) => void,
  ) => boolean | void;
  type PortConnectListener = (port: MockPort) => void;
  type TabRemovedListener = (tabId: number) => void;

  const bgMessageListeners: RuntimeMsgListener[] = [];
  const bgConnectListeners: PortConnectListener[] = [];
  const tabRemovedListeners: TabRemovedListener[] = [];
  const tabMessageListeners = new Map<number, Array<(msg: unknown) => void>>();
  const createdTabs: Array<{ id: number; url: string; active: boolean }> = [];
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
        return { [key]: sessionStore.get(key) };
      },
    },
    local: {
      set(items: Record<string, unknown>, cb?: () => void) {
        for (const [k, v] of Object.entries(items)) {
          localStore.set(k, cloneOverJsonWire(v));
        }
        if (cb) cb();
        return Promise.resolve();
      },
      get(key: string, cb?: (res: Record<string, unknown>) => void) {
        const res = { [key]: localStore.get(key) };
        if (cb) cb(res);
        return Promise.resolve(res);
      },
    },
  };

  const backgroundChrome = {
    runtime: {
      lastError: null as { message: string } | null,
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
      sendMessage(tabId: number, msg: unknown, cb?: () => void) {
        const cloned = cloneOverJsonWire(msg);
        const listeners = tabMessageListeners.get(tabId) ?? [];
        for (const fn of listeners) {
          fn(cloned);
        }
        if (cb) cb();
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
    },
  };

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
      tabs: backgroundChrome.tabs,
      runtime: {
        lastError: null as { message: string } | null,
        sendMessage(msg: unknown, cb?: (response: unknown) => void) {
          const wireMsg = cloneOverJsonWire(msg);
          const sender = {
            tab: { id: tab.id, url: tab.url },
            url: tab.url,
            origin: getOrigin(),
            ...(typeof tab.frameId === "number" ? { frameId: tab.frameId } : {}),
          };
          for (const listener of [...bgMessageListeners]) {
            let responded = false;
            const sendResponse = (res?: unknown) => {
              if (responded) return;
              responded = true;
              if (cb) cb(res === undefined ? undefined : cloneOverJsonWire(res));
            };
            listener(wireMsg, sender, sendResponse);
          }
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

  function setActiveQueryTab(tab: { id: number; url: string } | null) {
    activeQueryTab = tab;
  }

  function triggerTabRemoved(tabId: number) {
    for (const fn of [...tabRemovedListeners]) {
      fn(tabId);
    }
  }

  function clearBackgroundListeners() {
    bgMessageListeners.length = 0;
    bgConnectListeners.length = 0;
    tabRemovedListeners.length = 0;
  }

  function createPopupChrome() {
    return {
      permissions: permissionsApi,
      tabs: backgroundChrome.tabs,
      runtime: {
        lastError: null as { message: string } | null,
        sendMessage(msg: unknown, cb?: (response: unknown) => void) {
          const wireMsg = cloneOverJsonWire(msg);
          const sender = {
            url: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html",
            origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
          };
          for (const listener of [...bgMessageListeners]) {
            let responded = false;
            const sendResponse = (res?: unknown) => {
              if (responded) return;
              responded = true;
              if (cb) cb(res === undefined ? undefined : cloneOverJsonWire(res));
            };
            listener(wireMsg, sender, sendResponse);
          }
        },
      },
    };
  }

  return {
    backgroundChrome,
    createdTabs,
    focusedTabIds,
    wireChunkByteLengths,
    permissionRequestCalls,
    grantedOriginPatterns,
    registeredScripts,
    executedScripts,
    localStore,
    sessionStore,
    setActiveQueryTab,
    triggerTabRemoved,
    clearBackgroundListeners,
    createTabChrome,
    createPopupChrome,
  };
}

function makeTarget(
  platform: DomesticVideoPlatform,
  overrides: Partial<FramePublisherBridgeTarget> = {},
): FramePublisherBridgeTarget {
  const spec = DOMESTIC_PLATFORM_SPECS[platform];
  return {
    platform,
    creatorUploadUrl: spec.creatorUploadUrl,
    title: platform === "weixin_channels" ? "帧间山野徒步成片实录" : "帧间成片：山野徒步四分钟纪实",
    description: "用自然光记录黎明出发到山脊云海的全过程，附声音与分镜混音细节。",
    tags: ["徒步旅行", "户外摄影", "Vlog日常", "自然风光", "剪辑幕后", "超出上限标签"],
    declareOriginal: true,
    bilibiliTid: platform === "bilibili" ? 230 : null,
    posterUrl: "http://127.0.0.1:4317/api/agent/v1/social-publish/tickets/tk_demo/poster",
    ...overrides,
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
};

describe("frame-cn-publisher Chrome/Edge MV3 扩展协议、安全边界与五大平台 DOM 适配测试", () => {
  it("校验 manifest.json MV3 结构合法性、默认零通配符最小权限、optional_host_permissions 与零反风控代码约束", async () => {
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

    assert.deepEqual(manifest.permissions, ["storage", "scripting", "activeTab"]);
    assert.deepEqual(manifest.optional_host_permissions, ["https://*/*", "http://*/*"]);

    // 默认 host_permissions 严禁任何全网通配符权限
    const forbiddenWildcards = ["<all_urls>", "*://*/*", "http://*/*", "https://*/*"];
    for (const pattern of manifest.host_permissions) {
      assert.equal(forbiddenWildcards.includes(pattern), false, `默认 host_permissions 禁止宽泛域名权限: ${pattern}`);
    }

    const expectedCreatorPatterns = DOMESTIC_PLATFORM_ORDER.map(
      (p) => `${DOMESTIC_PLATFORM_SPECS[p].creatorOrigin}/*`,
    );
    const expectedLoopbackPatterns = [
      "http://127.0.0.1/*",
      "http://localhost/*",
      "https://127.0.0.1/*",
      "https://localhost/*",
    ];
    assert.deepEqual(
      [...manifest.host_permissions].sort(),
      [...expectedLoopbackPatterns, ...expectedCreatorPatterns].sort(),
    );

    const expectedFiles = [
      manifest.background.service_worker,
      manifest.action.default_popup,
      "popup.js",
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

    // 验证经典脚本模式（Chrome MV3 Content Script 与 Service Worker importScripts）零语法报错可直接加载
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

  it("content-frame.js 与 background.js 严格拦截跨源 SSRF videoUrl/posterUrl 及非白名单 creatorUploadUrl", async () => {
    const harness = createMockChromeHarness();
    let fetchCount = 0;
    const bg = backgroundModule.createBackgroundController({
      chromeApi: harness.backgroundChrome,
      fetchImpl: async () => {
        fetchCount += 1;
        return new Response("unexpected");
      },
    });
    bg.attach();

    const frameDom = new JSDOM("<!doctype html><html><body></body></html>", {
      url: "http://127.0.0.1:4317/",
    });
    const frameTabChrome = harness.createTabChrome({
      id: 1,
      url: "http://127.0.0.1:4317/",
    });
    contentFrameModule.attachFrameBridge({
      win: frameDom.window as unknown as Window,
      chromeApi: frameTabChrome,
    });

    assert.equal((frameDom.window as unknown as Record<string, unknown>).chrome, undefined);

    const pageReceived: FramePublisherExtensionToPageMessage[] = [];
    frameDom.window.addEventListener("message", (evt) => {
      const data = evt.data as FramePublisherExtensionToPageMessage;
      if (data && data.channel === FRAME_CN_PUBLISHER_CHANNEL && data.direction === "from-extension") {
        pageReceived.push(data);
      }
    });

    const flushPostMessage = () => new Promise((resolve) => setTimeout(resolve, 15));
    const frameSource = frameDom.window as unknown as MessageEventSource;

    // 1. 跨源 window.postMessage 必须被 content-frame.js 直接丢弃
    frameDom.window.dispatchEvent(
      new frameDom.window.MessageEvent("message", {
        data: {
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          direction: "to-extension",
          type: "PING",
          requestId: "forged-origin-ping",
        },
        origin: "https://evil.example.com",
        source: frameSource,
      }),
    );
    await flushPostMessage();
    assert.equal(pageReceived.length, 0);

    // 2. 同源合法 PING -> 返回精确对齐协议的 PONG
    frameDom.window.dispatchEvent(
      new frameDom.window.MessageEvent("message", {
        data: {
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          direction: "to-extension",
          type: "PING",
          requestId: "ping-1",
        },
        origin: "http://127.0.0.1:4317",
        source: frameSource,
      }),
    );
    await flushPostMessage();
    assert.equal(pageReceived.length, 1);
    assert.equal(pageReceived[0]?.type, "PONG");
    if (pageReceived[0]?.type === "PONG") {
      assert.equal(pageReceived[0].requestId, "ping-1");
      assert.equal(pageReceived[0].version, FRAME_CN_PUBLISHER_VERSION);
      assert.ok(pageReceived[0].capabilities.includes("weixin_channels"));
    }

    async function sendDispatchFromPage(requestId: string, payload: FramePublisherBridgeDispatchPayload) {
      frameDom.window.dispatchEvent(
        new frameDom.window.MessageEvent("message", {
          data: {
            channel: FRAME_CN_PUBLISHER_CHANNEL,
            direction: "to-extension",
            type: "DISPATCH",
            requestId,
            payload,
          },
          origin: "http://127.0.0.1:4317",
          source: frameSource,
        }),
      );
      await flushPostMessage();
    }

    // 3. 拦截跨源内网探测 videoUrl（SSRF 防护：不同 IP 与不同端口均必须拒绝）
    await sendDispatchFromPage("ssrf-video-lan", {
      dispatchId: "disp-ssrf-1",
      mode: "prefill_review",
      scheduledPublishAt: null,
      videoUrl: "http://192.168.1.1/admin/config.mp4",
      videoFileName: "probe.mp4",
      mimeType: "video/mp4",
      sizeBytes: 1024,
      targets: [makeTarget("douyin")],
    });
    const ssrfAck1 = pageReceived.at(-1);
    assert.equal(ssrfAck1?.type, "DISPATCH_ACK");
    if (ssrfAck1?.type === "DISPATCH_ACK") {
      assert.equal(ssrfAck1.ok, false);
      assert.match(ssrfAck1.error ?? "", /拒绝跨源媒体读取/);
    }

    await sendDispatchFromPage("ssrf-video-port", {
      dispatchId: "disp-ssrf-port",
      mode: "prefill_review",
      scheduledPublishAt: null,
      videoUrl: "http://127.0.0.1:9222/json/version",
      videoFileName: "probe.mp4",
      mimeType: "video/mp4",
      sizeBytes: 1024,
      targets: [makeTarget("douyin")],
    });
    const ssrfAckPort = pageReceived.at(-1);
    assert.equal(ssrfAckPort?.type, "DISPATCH_ACK");
    if (ssrfAckPort?.type === "DISPATCH_ACK") {
      assert.equal(ssrfAckPort.ok, false);
      assert.match(ssrfAckPort.error ?? "", /拒绝跨源媒体读取/);
    }

    // 4. 拦截跨源 posterUrl
    await sendDispatchFromPage("ssrf-poster", {
      dispatchId: "disp-ssrf-poster",
      mode: "prefill_review",
      scheduledPublishAt: null,
      videoUrl: "http://127.0.0.1:4317/api/agent/v1/social-publish/tickets/tk_1/video",
      videoFileName: "cut.mp4",
      mimeType: "video/mp4",
      sizeBytes: 1024,
      targets: [
        makeTarget("douyin", {
          posterUrl: "http://169.254.169.254/latest/meta-data/iam",
        }),
      ],
    });
    const ssrfPosterAck = pageReceived.at(-1);
    assert.equal(ssrfPosterAck?.type, "DISPATCH_ACK");
    if (ssrfPosterAck?.type === "DISPATCH_ACK") {
      assert.equal(ssrfPosterAck.ok, false);
      assert.match(ssrfPosterAck.error ?? "", /posterUrl 校验失败/);
    }

    // 5. 拦截非白名单或平台不匹配的 creatorUploadUrl
    await sendDispatchFromPage("bad-creator-domain", {
      dispatchId: "disp-bad-domain",
      mode: "prefill_review",
      scheduledPublishAt: null,
      videoUrl: "http://127.0.0.1:4317/api/agent/v1/social-publish/tickets/tk_1/video",
      videoFileName: "cut.mp4",
      mimeType: "video/mp4",
      sizeBytes: 1024,
      targets: [
        makeTarget("douyin", {
          creatorUploadUrl: "https://creator.douyin.com.evil.example/upload",
        }),
      ],
    });
    const badCreatorAck = pageReceived.at(-1);
    assert.equal(badCreatorAck?.type, "DISPATCH_ACK");
    if (badCreatorAck?.type === "DISPATCH_ACK") {
      assert.equal(badCreatorAck.ok, false);
      assert.match(badCreatorAck.error ?? "", /拒绝非官方白名单创作者地址/);
    }

    await sendDispatchFromPage("mismatched-platform-domain", {
      dispatchId: "disp-mismatch-domain",
      mode: "prefill_review",
      scheduledPublishAt: null,
      videoUrl: "http://127.0.0.1:4317/api/agent/v1/social-publish/tickets/tk_1/video",
      videoFileName: "cut.mp4",
      mimeType: "video/mp4",
      sizeBytes: 1024,
      targets: [
        makeTarget("douyin", {
          creatorUploadUrl: "https://cp.kuaishou.com/article/publish/video",
        }),
      ],
    });
    const mismatchAck = pageReceived.at(-1);
    assert.equal(mismatchAck?.type, "DISPATCH_ACK");
    if (mismatchAck?.type === "DISPATCH_ACK") {
      assert.equal(mismatchAck.ok, false);
    }

    assert.equal(harness.createdTabs.length, 0, "安全拦截失败时绝不能打开任何标签页");
    assert.equal(fetchCount, 0, "安全拦截失败时绝不能发起任何后台 fetch");
  });

  it("[P0-1] 自托管云端域名（https://frame.example.com）通过 popup 动态申请权限、幂等注入 content-frame.js 并跑通投递", async () => {
    const cloudUrl = "https://frame.example.com/workspace";
    const cloudOrigin = "https://frame.example.com";
    const cloudVideoBytes = makeDeterministicBytes(128 * 1024);

    const cloudDom = new JSDOM("<!doctype html><html><body></body></html>", { url: cloudUrl });
    let cloudTabChrome: ReturnType<ReturnType<typeof createMockChromeHarness>["createTabChrome"]>;

    const harness = createMockChromeHarness({
      onExecuteScript(tabId, files) {
        if (tabId === 42 && files.includes("content-frame.js")) {
          // 模拟 executeScript 向当前活跃工作台标签页注入 content-frame.js
          contentFrameModule.attachFrameBridge({
            win: cloudDom.window as unknown as Window,
            chromeApi: cloudTabChrome,
          });
        }
      },
    });
    cloudTabChrome = harness.createTabChrome({ id: 42, url: cloudUrl });

    const bg = backgroundModule.createBackgroundController({
      chromeApi: harness.backgroundChrome,
      fetchImpl: async (url) => {
        if (url === "https://frame.example.com/api/agent/v1/social-publish/tickets/tk_cloud/video") {
          return new Response(cloudVideoBytes, { status: 200, headers: { "content-type": "video/mp4" } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    bg.attach();

    const popupHtml = await readFile(path.join(extDir, "popup.html"), "utf8");

    // 1. 创作者页面下打开弹窗显示引导提示；本机地址下显示已默认连接
    const popupChrome = harness.createPopupChrome();
    const popupDom = new JSDOM(popupHtml);
    harness.setActiveQueryTab({ id: 9, url: "https://creator.douyin.com/creator-micro/content/upload" });
    await popupModule.renderOriginConnectionSection(popupDom.window.document, popupChrome);
    assert.match(
      popupDom.window.document.getElementById("origin-panel")!.textContent ?? "",
      /在你的 Frame 工作台标签页打开此弹窗可一键授权非本机域名/,
    );

    harness.setActiveQueryTab({ id: 10, url: "http://127.0.0.1:4317/" });
    await popupModule.renderOriginConnectionSection(popupDom.window.document, popupChrome);
    assert.match(
      popupDom.window.document.getElementById("origin-panel")!.textContent ?? "",
      /本机工作台已默认连接/,
    );

    // 验证标签页 Content Script 上下文（带 sender.tab）越权调用管理消息会被后台直接拒绝
    let spoofRes: unknown = null;
    cloudTabChrome.runtime.sendMessage(
      { type: "REGISTER_CUSTOM_WORKBENCH_ORIGIN", origin: cloudOrigin, tabId: 42 },
      (res) => { spoofRes = res; },
    );
    assert.deepEqual(spoofRes, { ok: false, error: "仅允许扩展管理界面调用该操作。" });
    assert.equal(harness.registeredScripts.size, 0);

    // 2. 切到自托管云端工作台 https://frame.example.com，初始未授权
    harness.setActiveQueryTab({ id: 42, url: cloudUrl });
    await popupModule.initPopup({ doc: popupDom.window.document, chromeApi: popupChrome });

    const authBtn = popupDom.window.document.getElementById("authorize-origin-btn") as HTMLButtonElement | null;
    assert.ok(authBtn, "未授权自托管域名应渲染一键授权按钮");
    assert.equal(authBtn.textContent, `授权连接当前 Frame 工作台（${cloudOrigin}）`);

    // 点击按钮触发用户手势 permissions.request -> registerContentScripts -> executeScript
    authBtn.click();
    await new Promise((r) => setTimeout(r, 30));

    assert.deepEqual(harness.permissionRequestCalls, [[`${cloudOrigin}/*`]]);
    const expectedScriptId = backgroundModule.scriptIdForOrigin(cloudOrigin);
    const regScript = harness.registeredScripts.get(expectedScriptId);
    assert.ok(regScript);
    assert.deepEqual(regScript.matches, [`${cloudOrigin}/*`]);
    assert.deepEqual(regScript.js, ["content-frame.js"]);
    assert.equal(regScript.runAt, "document_start");
    assert.equal(regScript.persistAcrossSessions, true);
    assert.deepEqual(harness.executedScripts, [{ tabId: 42, files: ["content-frame.js"] }]);

    // 3. 重复注入 content-frame.js 必须幂等（__FRAME_CN_PUBLISHER_ATTACHED__ 生效，PING 只收到单条 PONG）
    contentFrameModule.attachFrameBridge({
      win: cloudDom.window as unknown as Window,
      chromeApi: cloudTabChrome,
    });
    assert.equal(
      (cloudDom.window as unknown as Record<string, unknown>)[contentFrameModule.ATTACHED_FLAG],
      true,
    );

    const cloudMessages: FramePublisherExtensionToPageMessage[] = [];
    cloudDom.window.addEventListener("message", (evt) => {
      const data = evt.data as FramePublisherExtensionToPageMessage;
      if (data && data.channel === FRAME_CN_PUBLISHER_CHANNEL && data.direction === "from-extension") {
        cloudMessages.push(data);
      }
    });

    cloudDom.window.dispatchEvent(
      new cloudDom.window.MessageEvent("message", {
        data: {
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          direction: "to-extension",
          type: "PING",
          requestId: "cloud-ping-1",
        },
        origin: cloudOrigin,
        source: cloudDom.window as unknown as MessageEventSource,
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(cloudMessages.filter((m) => m.type === "PONG").length, 1, "重复执行桥接脚本不得产生重复 PONG");

    // 4. 在无需刷新的云端工作台页面直接发起 DISPATCH 并完整跑通创作者页注入
    cloudDom.window.dispatchEvent(
      new cloudDom.window.MessageEvent("message", {
        data: {
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          direction: "to-extension",
          type: "DISPATCH",
          requestId: "cloud-disp-req",
          payload: {
            dispatchId: "cloud-disp-1",
            mode: "prefill_review",
            scheduledPublishAt: null,
            videoUrl: `${cloudOrigin}/api/agent/v1/social-publish/tickets/tk_cloud/video`,
            videoFileName: "cloud-cut.mp4",
            mimeType: "video/mp4",
            sizeBytes: cloudVideoBytes.byteLength,
            targets: [makeTarget("xiaohongshu", { posterUrl: "" })],
          } satisfies FramePublisherBridgeDispatchPayload,
        },
        origin: cloudOrigin,
        source: cloudDom.window as unknown as MessageEventSource,
      }),
    );

    await new Promise((r) => setTimeout(r, 25));
    assert.equal(harness.createdTabs.length, 1);
    const xhsTab = harness.createdTabs[0]!;
    const xhsDom = new JSDOM(
      `<!doctype html><html><body>
        <input id="v" type="file" accept=".mp4" />
        <input id="t" type="text" placeholder="填写标题" />
        <div id="d" class="ql-editor" contenteditable="true"></div>
        <button type="button">发布</button>
      </body></html>`,
      { url: xhsTab.url },
    );
    contentCreatorsModule.startCreatorContentClient({
      win: xhsDom.window as unknown as Window,
      doc: xhsDom.window.document,
      chromeApi: harness.createTabChrome({ id: xhsTab.id, url: xhsTab.url }),
      adapters,
      adapterOptions: FAST_ADAPTER_OPTS,
    });

    const deadline = Date.now() + 2000;
    while (
      Date.now() < deadline
      && !cloudMessages.some((m) => m.type === "TARGET_PROGRESS" && m.status === "prefilled")
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(cloudMessages.some((m) => m.type === "TARGET_PROGRESS" && m.status === "prefilled"));

    // 5. 点击弹窗「撤销该域名授权」按钮后清理注册脚本与权限
    const revokeBtn = popupDom.window.document.getElementById("revoke-origin-btn") as HTMLButtonElement | null;
    assert.ok(revokeBtn, "授权成功后应渲染撤销该域名授权按钮");
    revokeBtn.click();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(harness.registeredScripts.has(expectedScriptId), false);
    assert.equal(harness.grantedOriginPatterns.has(`${cloudOrigin}/*`), false);
  });

  it("大体积多块媒体流经 <= 4 MiB JSON IPC 序列化桥接后 SHA-256 逐字节 100% 一致，并完整回推 TARGET_PROGRESS", async () => {
    const totalVideoSize = 7 * 1024 * 1024 + 109_321;
    const originalVideoBytes = makeDeterministicBytes(totalVideoSize);
    const expectedVideoSha256 = sha256Hex(originalVideoBytes);

    const originalPosterBytes = makeDeterministicBytes(65_539);
    const expectedPosterSha256 = sha256Hex(originalPosterBytes);

    const harness = createMockChromeHarness();
    const bg = backgroundModule.createBackgroundController({
      chromeApi: harness.backgroundChrome,
      fetchImpl: async (url: string) => {
        if (url.endsWith("/video")) {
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
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "video/mp4" },
          });
        }
        if (url.endsWith("/poster")) {
          return new Response(originalPosterBytes, {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    bg.attach();

    const frameDom = new JSDOM("<!doctype html><html><body></body></html>", {
      url: "http://127.0.0.1:4317/",
    });
    const frameTabChrome = harness.createTabChrome({ id: 1, url: "http://127.0.0.1:4317/" });
    contentFrameModule.attachFrameBridge({
      win: frameDom.window as unknown as Window,
      chromeApi: frameTabChrome,
    });

    const messagesToFrame: FramePublisherExtensionToPageMessage[] = [];
    frameDom.window.addEventListener("message", (evt) => {
      const data = evt.data as FramePublisherExtensionToPageMessage;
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
          payload: {
            dispatchId: "disp-stream-7mb",
            mode: "prefill_review",
            scheduledPublishAt: null,
            videoUrl: "http://127.0.0.1:4317/api/agent/v1/social-publish/tickets/tk_7m/video",
            videoFileName: "mountain-master.mp4",
            mimeType: "video/mp4",
            sizeBytes: totalVideoSize,
            targets: [
              makeTarget("douyin", {
                posterUrl: "http://127.0.0.1:4317/api/agent/v1/social-publish/tickets/tk_7m/poster",
              }),
            ],
          } satisfies FramePublisherBridgeDispatchPayload,
        },
        origin: "http://127.0.0.1:4317",
        source: frameDom.window as unknown as MessageEventSource,
      }),
    );

    await new Promise((r) => setTimeout(r, 25));
    assert.equal(harness.createdTabs.length, 1);
    const creatorTab = harness.createdTabs[0]!;

    const douyinDom = new JSDOM(
      `<!doctype html>
      <html>
        <body>
          <input id="video-file" type="file" accept="video/mp4,video/quicktime" />
          <input id="poster-file" type="file" accept="image/png,image/jpeg" />
          <input id="title-input" type="text" placeholder="填写作品标题，为作品获得更多流量" />
          <div id="desc-editor" class="zone-container" contenteditable="true"></div>
          <button id="publish-btn" type="button">发布</button>
        </body>
      </html>`,
      { url: creatorTab.url },
    );
    let publishClicked = 0;
    douyinDom.window.document.getElementById("publish-btn")!.addEventListener("click", () => {
      publishClicked += 1;
    });

    const creatorTabChrome = harness.createTabChrome({ id: creatorTab.id, url: creatorTab.url });
    contentCreatorsModule.startCreatorContentClient({
      win: douyinDom.window as unknown as Window,
      doc: douyinDom.window.document,
      chromeApi: creatorTabChrome,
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

    const progressStatuses = messagesToFrame
      .filter((m): m is Extract<FramePublisherExtensionToPageMessage, { type: "TARGET_PROGRESS" }> => m.type === "TARGET_PROGRESS")
      .map((m) => m.status);
    assert.deepEqual(progressStatuses, ["opened", "uploading", "prefilled"]);
    assert.equal(publishClicked, 0);

    assert.ok(harness.wireChunkByteLengths.length >= 6);
    for (const byteLen of harness.wireChunkByteLengths) {
      assert.ok(byteLen <= 4 * 1024 * 1024);
    }

    const videoInput = douyinDom.window.document.getElementById("video-file") as HTMLInputElement;
    assert.equal(videoInput.files?.length, 1);
    const injectedVideo = videoInput.files![0]!;
    assert.equal(injectedVideo.name, "mountain-master.mp4");
    assert.equal(injectedVideo.size, totalVideoSize);
    assert.equal(sha256Hex(new Uint8Array(await injectedVideo.arrayBuffer())), expectedVideoSha256);

    const posterInput = douyinDom.window.document.getElementById("poster-file") as HTMLInputElement;
    assert.equal(posterInput.files?.length, 1);
    assert.equal(sha256Hex(new Uint8Array(await posterInput.files![0]!.arrayBuffer())), expectedPosterSha256);
  });

  it("[P1-2] 滑动窗口背压（在途未确认 MEDIA_CHUNK <= 2）、中途断联立即触发 AbortSignal 以及全局并发流上限（<= 2）", async () => {
    const chunkLimit = 64 * 1024;
    const videoData = makeDeterministicBytes(chunkLimit * 5); // 共 5 个分块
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
      fetchImpl: async (_url, init) => {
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

    // 1. 慢消费者背压与断联中止测试
    const frameTabChrome = harness.createTabChrome({ id: 1, url: "http://127.0.0.1:4317/" });
    frameTabChrome.runtime.sendMessage({
      channel: FRAME_CN_PUBLISHER_CHANNEL,
      type: "FRAME_BRIDGE_DISPATCH",
      requestId: "bp-1",
      payload: {
        dispatchId: "disp-bp-1",
        mode: "prefill_review",
        scheduledPublishAt: null,
        videoUrl: "http://127.0.0.1:4317/api/video.mp4",
        videoFileName: "bp.mp4",
        mimeType: "video/mp4",
        sizeBytes: videoData.byteLength,
        targets: [makeTarget("douyin", { posterUrl: "" })],
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    const slowTab = harness.createdTabs[0]!;
    const slowChrome = harness.createTabChrome({ id: slowTab.id, url: slowTab.url });
    const slowPort = slowChrome.runtime.connect({ name: adapters.MEDIA_STREAM_PORT_NAME });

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

    // 未发送任何 ACK 时，发送端必须在第 2 块后暂停，绝不能把全部 5 块灌入 Port
    assert.deepEqual(receivedSeqs, [0, 1], "滑动窗口满（2 块未确认）时必须暂停后续分块读取与发送");
    assert.ok(peakUnackedObserved <= 2);

    // 确认第 0 块后，应且仅应再推进发送第 2 块
    ackedCount += 1;
    slowPort.postMessage({ type: "MEDIA_CHUNK_ACK", kind: "video", seq: 0 });
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(receivedSeqs, [0, 1, 2]);
    assert.ok(peakUnackedObserved <= 2);

    // 中途断开 Port，底层 fetch 的 AbortSignal 必须立即 aborted === true
    assert.equal(capturedFetchSignal?.aborted, false);
    slowPort.disconnect();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(capturedFetchSignal?.aborted, true, "Port 中途断开必须立即触发 fetch AbortController.abort()");
    harness.triggerTabRemoved(slowTab.id);

    // 2. 跨平台全局并发流信号量上限（3 平台同时就绪拉流，并发活跃流严格 <= 2）
    frameTabChrome.runtime.sendMessage({
      channel: FRAME_CN_PUBLISHER_CHANNEL,
      type: "FRAME_BRIDGE_DISPATCH",
      requestId: "sem-3",
      payload: {
        dispatchId: "disp-sem-3",
        mode: "prefill_review",
        scheduledPublishAt: null,
        videoUrl: "http://127.0.0.1:4317/api/video.mp4",
        videoFileName: "multi.mp4",
        mimeType: "video/mp4",
        sizeBytes: videoData.byteLength,
        targets: [
          makeTarget("douyin", { posterUrl: "" }),
          makeTarget("xiaohongshu", { posterUrl: "" }),
          makeTarget("kuaishou", { posterUrl: "" }),
        ],
      },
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
    assert.ok(peakConcurrentFetches <= 2, `全局并发媒体流峰值 ${peakConcurrentFetches} 不得超过上限 2`);
  });

  it("[P1-7] 创作者标签页同域 SSO 刷新重连容错（含 Service Worker storage.session 唤醒与 HEARTBEAT 保活）及 tabs.onRemoved 立即失败", async () => {
    const chunkSize = 32 * 1024;
    const videoBytes = makeDeterministicBytes(chunkSize * 3);
    const harness = createMockChromeHarness();

    const makeFetch = () => async () => {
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

    const frameDom = new JSDOM("<!doctype html><html><body></body></html>", {
      url: "http://127.0.0.1:4317/",
    });
    const frameTabChrome = harness.createTabChrome({ id: 1, url: "http://127.0.0.1:4317/" });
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
          payload: {
            dispatchId: "disp-sso-1",
            mode: "auto_submit",
            scheduledPublishAt: null,
            videoUrl: "http://127.0.0.1:4317/api/video.mp4",
            videoFileName: "sso.mp4",
            mimeType: "video/mp4",
            sizeBytes: videoBytes.byteLength,
            targets: [
              makeTarget("douyin", { posterUrl: "" }),
              makeTarget("kuaishou", { posterUrl: "" }),
            ],
          } satisfies FramePublisherBridgeDispatchPayload,
        },
        origin: "http://127.0.0.1:4317",
        source: frameDom.window as unknown as MessageEventSource,
      }),
    );

    await new Promise((r) => setTimeout(r, 25));
    assert.equal(harness.createdTabs.length, 2);
    const douyinTab = harness.createdTabs[0]!;
    const kuaishouTab = harness.createdTabs[1]!;

    // 1. 模拟抖音标签页首次加载建立 Port #1，收到首个分块后发生同域 SSO 刷新导致 Port #1 断开（标签页未关闭！）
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
    assert.equal(
      progressEvents.some((p) => p.platform === "douyin" && p.status === "failed"),
      false,
      "同域刷新导致 Port 断开在宽限期内绝不能误报 failed",
    );

    // 2. 同时验证快手标签页真正被用户关闭（tabs.onRemoved）时立即上报 failed，无需苦等宽限期
    harness.triggerTabRemoved(kuaishouTab.id);
    await new Promise((r) => setTimeout(r, 20));
    const ksFailed = progressEvents.find((p) => p.platform === "kuaishou" && p.status === "failed");
    assert.ok(ksFailed, "触发 tabs.onRemoved 时必须立即上报 failed");

    // 3. 模拟 MV3 Service Worker 被休眠回收后重启：清空监听器并用同一 storage.session 创建新后台控制器 bg2
    harness.clearBackgroundListeners();
    const bg2 = backgroundModule.createBackgroundController({
      chromeApi: harness.backgroundChrome,
      fetchImpl: makeFetch(),
      maxRawChunkBytes: chunkSize,
      reconnectGraceMs: 400,
      maxReconnects: 2,
    });
    bg2.attach();

    // 4. 刷新后的抖音新文档在同一 tabId 发起第二次连接（同时测试 15ms HEARTBEAT 保活发送）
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
    setTimeout(() => {
      pubBtn.disabled = false;
    }, 55);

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

    assert.equal(
      progressEvents.some((p) => p.platform === "douyin" && p.status === "failed"),
      false,
      "重连成功后全过程不得出现误报 failed",
    );
    assert.equal(
      progressEvents.some((p) => p.platform === "douyin" && p.status === "submitted"),
      true,
      "SSO 刷新重连及 SW storage.session 恢复后应完整走完 submitted",
    );
  });

  it("未登录或跳转登录页时立即如实上报 failed，绝不点击任何登录或验证码控件", async () => {
    const loginDom = new JSDOM(
      `<!doctype html>
      <html>
        <body>
          <div class="qrcode-login">
            <button id="qr-login-btn" type="button">扫码登录</button>
            <button id="captcha-btn" type="button">点击完成安全验证</button>
          </div>
        </body>
      </html>`,
      { url: "https://creator.douyin.com/creator-micro/login" },
    );
    let touchedLoginOrCaptcha = 0;
    loginDom.window.document.getElementById("qr-login-btn")!.addEventListener("click", () => {
      touchedLoginOrCaptcha += 1;
    });
    loginDom.window.document.getElementById("captcha-btn")!.addEventListener("click", () => {
      touchedLoginOrCaptcha += 1;
    });

    const dummyVideo = new loginDom.window.File([new Uint8Array([1, 2, 3])], "demo.mp4", {
      type: "video/mp4",
    });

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
    assert.equal(res.note, "检测到该平台尚未登录或未进入上传页，请在该标签页扫码登录后重试。");
    assert.equal(touchedLoginOrCaptcha, 0);
  });

  it("[P1-8 & P1-9] 北京时间（UTC+8）统一格式化、封面未命中诚实披露与五大平台 DOM 适配器（含视频号 Shadow DOM）门控验证", async () => {
    // 验证 UTC 12:00 无论宿主机处于任何时区，在 adapters.js 与 popup.js 中均统一输出北京时间 20:00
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

    // 验证 note 出口长度严格截断 <= 480 字
    const longNote = backgroundModule.sanitizeProgressNote("警".repeat(620));
    assert.ok(longNote && [...longNote].length <= 480);

    // 验证请求了封面但页面无封面 <input type="file"> 时，回执 note 如实追加封面手动确认提示
    const noCoverDom = new JSDOM(
      `<!doctype html><html><body>
        <input id="nc-video" type="file" accept="video/mp4" />
        <input id="nc-title" type="text" placeholder="填写作品标题" />
        <div id="nc-desc" contenteditable="true"></div>
        <button type="button">发布</button>
      </body></html>`,
      { url: DOMESTIC_PLATFORM_SPECS.douyin.creatorUploadUrl },
    );
    const noCoverVideo = new noCoverDom.window.File([new Uint8Array([1, 2])], "nc.mp4", { type: "video/mp4" });
    const noCoverPoster = new noCoverDom.window.File([new Uint8Array([3, 4])], "nc.png", { type: "image/png" });
    const noCoverResult = await adapters.runPlatformAdapter({
      doc: noCoverDom.window.document,
      win: noCoverDom.window as unknown as Window & typeof globalThis,
      videoFile: noCoverVideo,
      posterFile: noCoverPoster,
      target: makeTarget("douyin"),
      mode: "prefill_review",
      scheduledPublishAt: null,
      options: FAST_ADAPTER_OPTS,
    });
    assert.equal(noCoverResult.status, "prefilled");
    assert.match(noCoverResult.note ?? "", /封面未自动注入，请在页面内确认封面/);

    // 同时验证后台拉取 posterUrl 返回 HTTP 500 时，即使页面具备封面 <input>，也会如实披露封面未自动注入（绝不静默吞错）
    const posterFailHarness = createMockChromeHarness();
    const posterFailBg = backgroundModule.createBackgroundController({
      chromeApi: posterFailHarness.backgroundChrome,
      fetchImpl: async (url) => {
        if (url.endsWith("/video")) {
          return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { "content-type": "video/mp4" } });
        }
        return new Response("poster generation failed", { status: 500 });
      },
    });
    posterFailBg.attach();
    const pfFrameChrome = posterFailHarness.createTabChrome({ id: 1, url: "http://127.0.0.1:4317/" });
    pfFrameChrome.runtime.sendMessage({
      channel: FRAME_CN_PUBLISHER_CHANNEL,
      type: "FRAME_BRIDGE_DISPATCH",
      requestId: "pf-req",
      payload: {
        dispatchId: "disp-poster-500",
        mode: "prefill_review",
        scheduledPublishAt: null,
        videoUrl: "http://127.0.0.1:4317/api/video",
        videoFileName: "v.mp4",
        mimeType: "video/mp4",
        sizeBytes: 4,
        targets: [makeTarget("douyin", { posterUrl: "http://127.0.0.1:4317/api/poster" })],
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    const pfTab = posterFailHarness.createdTabs[0]!;
    const pfDom = new JSDOM(
      `<!doctype html><html><body>
        <input type="file" accept="video/mp4" />
        <input type="file" accept="image/png" />
        <input type="text" placeholder="填写作品标题" />
        <div contenteditable="true"></div>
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

    // —— 1. 抖音（creator.douyin.com） ——
    for (const mode of ["prefill_review", "auto_submit"] as const) {
      const dom = new JSDOM(
        `<!doctype html>
        <html>
          <body>
            <input id="dy-video" type="file" accept="video/mp4" />
            <input id="dy-poster" type="file" accept="image/png" />
            <input id="dy-title" class="semi-input" placeholder="填写作品标题，为作品获得更多流量" />
            <div id="dy-desc" class="zone-container" contenteditable="true"></div>
            <label><input type="radio" name="pub" value="now" checked />立即发布</label>
            <label><input id="dy-sched-radio" type="radio" name="pub" value="schedule" />定时发布</label>
            <input id="dy-sched-time" type="text" placeholder="选择日期和时间" />
            <button id="dy-draft" type="button">暂存离开</button>
            <button id="dy-submit" type="button" disabled>发布</button>
          </body>
        </html>`,
        { url: DOMESTIC_PLATFORM_SPECS.douyin.creatorUploadUrl },
      );
      const doc = dom.window.document;
      let controlledTitleState = "";
      doc.getElementById("dy-title")!.addEventListener("input", (e) => {
        controlledTitleState = (e.target as HTMLInputElement).value;
      });
      let enterCount = 0;
      doc.getElementById("dy-desc")!.addEventListener("keydown", (e) => {
        if ((e as KeyboardEvent).key === "Enter") enterCount += 1;
      });
      let submitClicks = 0;
      const submitBtn = doc.getElementById("dy-submit") as HTMLButtonElement;
      submitBtn.addEventListener("click", () => {
        submitClicks += 1;
      });
      if (mode === "auto_submit") {
        setTimeout(() => {
          submitBtn.disabled = false;
        }, 25);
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

      assert.equal((doc.getElementById("dy-video") as HTMLInputElement).files?.[0], videoFile);
      assert.equal((doc.getElementById("dy-poster") as HTMLInputElement).files?.[0], posterFile);
      assert.equal(controlledTitleState, "帧间成片：山野徒步四分钟纪实");
      const descText = doc.getElementById("dy-desc")!.textContent ?? "";
      assert.match(descText, /用自然光记录黎明出发到山脊云海的全过程/);
      assert.match(descText, /#徒步旅行/);
      assert.match(descText, /#剪辑幕后/);
      assert.doesNotMatch(descText, /#超出上限标签/);
      assert.equal(enterCount, 5);
      assert.equal((doc.getElementById("dy-sched-radio") as HTMLInputElement).checked, true);
      assert.equal((doc.getElementById("dy-sched-time") as HTMLInputElement).value, expectedBeijingTime);
      assert.doesNotMatch(result.note ?? "", /封面未自动注入/);

      if (mode === "prefill_review") {
        assert.equal(submitClicks, 0, "抖音 prefill_review（含定时发布）严禁点击发布按钮");
        assert.equal(result.status, "prefilled");
      } else {
        assert.equal(submitClicks, 1);
        assert.equal(result.status, "submitted");
      }
    }

    // —— 2. 微信视频号（channels.weixin.qq.com，wujie-app Shadow DOM 穿透 + 原创声明弹窗） ——
    for (const mode of ["prefill_review", "auto_submit"] as const) {
      const dom = new JSDOM(`<!doctype html><html><body><wujie-app id="micro-app"></wujie-app></body></html>`, {
        url: DOMESTIC_PLATFORM_SPECS.weixin_channels.creatorUploadUrl,
      });
      const doc = dom.window.document;
      const host = doc.getElementById("micro-app")!;
      const shadow = host.attachShadow({ mode: "open" });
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

      let tagEnterCount = 0;
      shadow.getElementById("wx-desc")!.addEventListener("keydown", (e) => {
        if ((e as KeyboardEvent).key === "Enter") tagEnterCount += 1;
      });
      let submitClicks = 0;
      shadow.getElementById("wx-submit")!.addEventListener("click", () => {
        submitClicks += 1;
      });

      const videoFile = new dom.window.File([new Uint8Array([7, 7, 7])], "wx.mp4", { type: "video/mp4" });
      const result = await adapters.runPlatformAdapter({
        doc,
        win: dom.window as unknown as Window & typeof globalThis,
        videoFile,
        target: makeTarget("weixin_channels", {
          title: "帧间山野徒步成片实录",
          declareOriginal: true,
          posterUrl: "",
        }),
        mode,
        scheduledPublishAt: scheduledIso,
        options: FAST_ADAPTER_OPTS,
      });

      assert.equal((shadow.getElementById("wx-video") as HTMLInputElement).files?.[0], videoFile);
      assert.equal((shadow.getElementById("wx-short-title") as HTMLInputElement).value, "帧间山野徒步成片实录");
      assert.match(shadow.getElementById("wx-desc")!.textContent ?? "", /#徒步旅行/);
      assert.equal(tagEnterCount, 5);
      assert.equal(origBox.checked, true);
      assert.equal(modalConfirmed, true);
      assert.equal((shadow.getElementById("wx-sched") as HTMLInputElement).checked, true);
      assert.equal((shadow.getElementById("wx-sched-time") as HTMLInputElement).value, expectedBeijingTime);
      assert.equal(submitClicks, mode === "auto_submit" ? 1 : 0);
      assert.equal(result.status, mode === "auto_submit" ? "submitted" : "prefilled");
    }

    // —— 3. 小红书（creator.xiaohongshu.com） ——
    for (const mode of ["prefill_review", "auto_submit"] as const) {
      const dom = new JSDOM(
        `<!doctype html>
        <html>
          <body>
            <input id="xhs-video" type="file" accept=".mp4,.mov" />
            <div class="titleInput"><input id="xhs-title" type="text" placeholder="填写标题会有更多赞哦～" /></div>
            <div id="xhs-desc" class="ql-editor" contenteditable="true" data-placeholder="输入正文描述"></div>
            <label><input id="xhs-sched" type="radio" name="xhsTime" value="schedule" />定时发布</label>
            <input id="xhs-sched-time" type="datetime-local" />
            <button id="xhs-submit" type="button">发布</button>
          </body>
        </html>`,
        { url: DOMESTIC_PLATFORM_SPECS.xiaohongshu.creatorUploadUrl },
      );
      const doc = dom.window.document;
      let submitClicks = 0;
      doc.getElementById("xhs-submit")!.addEventListener("click", () => {
        submitClicks += 1;
      });

      const videoFile = new dom.window.File([new Uint8Array([4, 5])], "xhs.mp4", { type: "video/mp4" });
      const result = await adapters.runPlatformAdapter({
        doc,
        win: dom.window as unknown as Window & typeof globalThis,
        videoFile,
        target: makeTarget("xiaohongshu", {
          title: "山野黎明徒步四分钟纪实攻略分享",
          posterUrl: "",
        }),
        mode,
        scheduledPublishAt: scheduledIso,
        options: FAST_ADAPTER_OPTS,
      });

      assert.equal((doc.getElementById("xhs-video") as HTMLInputElement).files?.[0], videoFile);
      assert.equal((doc.getElementById("xhs-title") as HTMLInputElement).value, "山野黎明徒步四分钟纪实攻略分享");
      assert.match(doc.getElementById("xhs-desc")!.textContent ?? "", /#户外摄影/);
      assert.equal((doc.getElementById("xhs-sched") as HTMLInputElement).checked, true);
      assert.equal(
        (doc.getElementById("xhs-sched-time") as HTMLInputElement).value,
        expectedBeijingTime.replace(" ", "T"),
      );
      assert.equal(submitClicks, mode === "auto_submit" ? 1 : 0);
      assert.equal(result.status, mode === "auto_submit" ? "submitted" : "prefilled");
    }

    // —— 4. 哔哩哔哩（member.bilibili.com，含 Vue 异步 nextTick 消费标签值验证） ——
    for (const mode of ["prefill_review", "auto_submit"] as const) {
      const dom = new JSDOM(
        `<!doctype html>
        <html>
          <body>
            <input id="bili-video" type="file" accept="video/*" />
            <label><input id="bili-orig" type="radio" name="copyright" value="1" />自制</label>
            <label><input id="bili-repost" type="radio" name="copyright" value="2" />转载</label>
            <div id="bili-tid-230" data-tid="230">科技 · 软件应用 / AI</div>
            <input id="bili-title" type="text" maxlength="80" placeholder="请输入稿件标题" />
            <div class="tag-input-wrp">
              <input id="bili-tag" type="text" placeholder="按回车键Enter创建标签" />
            </div>
            <textarea id="bili-desc" placeholder="填写更全面的相关信息，让更多的人能找到你的视频吧"></textarea>
            <div class="sched-box">
              <span>定时发布</span>
              <button id="bili-sched-switch" type="button" role="switch" aria-checked="false"></button>
            </div>
            <input id="bili-sched-time" type="text" placeholder="选择定时发布时间" />
            <button id="bili-submit" type="button">立即投稿</button>
          </body>
        </html>`,
        { url: DOMESTIC_PLATFORM_SPECS.bilibili.creatorUploadUrl },
      );
      const doc = dom.window.document;
      let selectedTid = 0;
      doc.getElementById("bili-tid-230")!.addEventListener("click", () => {
        selectedTid = 230;
      });
      const createdTagChips: string[] = [];
      const tagInput = doc.getElementById("bili-tag") as HTMLInputElement;
      tagInput.addEventListener("keydown", (e) => {
        if ((e as KeyboardEvent).key === "Enter") {
          // 模拟 Vue/React 异步批处理在下一微任务才读取 tagInput.value，验证不会在同微任务被提前清空
          queueMicrotask(() => {
            if (tagInput.value.trim()) {
              createdTagChips.push(tagInput.value.trim());
              tagInput.value = "";
            }
          });
        }
      });
      const schedSwitch = doc.getElementById("bili-sched-switch")!;
      schedSwitch.addEventListener("click", () => {
        schedSwitch.setAttribute("aria-checked", "true");
      });
      let submitClicks = 0;
      doc.getElementById("bili-submit")!.addEventListener("click", () => {
        submitClicks += 1;
      });

      const videoFile = new dom.window.File([new Uint8Array([1, 3, 5])], "bili.mp4", { type: "video/mp4" });
      const result = await adapters.runPlatformAdapter({
        doc,
        win: dom.window as unknown as Window & typeof globalThis,
        videoFile,
        target: makeTarget("bilibili", {
          tags: ["徒步纪实", "调色混音", "独立创作"],
          declareOriginal: true,
          bilibiliTid: 230,
          posterUrl: "",
        }),
        mode,
        scheduledPublishAt: scheduledIso,
        options: FAST_ADAPTER_OPTS,
      });

      assert.equal((doc.getElementById("bili-video") as HTMLInputElement).files?.[0], videoFile);
      assert.equal((doc.getElementById("bili-orig") as HTMLInputElement).checked, true);
      assert.equal(selectedTid, 230);
      assert.equal((doc.getElementById("bili-title") as HTMLInputElement).value, "帧间成片：山野徒步四分钟纪实");
      assert.deepEqual(createdTagChips, ["徒步纪实", "调色混音", "独立创作"]);
      assert.match((doc.getElementById("bili-desc") as HTMLTextAreaElement).value, /用自然光记录黎明出发/);
      assert.equal(schedSwitch.getAttribute("aria-checked"), "true");
      assert.equal((doc.getElementById("bili-sched-time") as HTMLInputElement).value, expectedBeijingTime);
      assert.equal(submitClicks, mode === "auto_submit" ? 1 : 0);
      assert.equal(result.status, mode === "auto_submit" ? "submitted" : "prefilled");
    }

    // —— 5. 快手（cp.kuaishou.com） ——
    for (const mode of ["prefill_review", "auto_submit"] as const) {
      const dom = new JSDOM(
        `<!doctype html>
        <html>
          <body>
            <input id="ks-video" type="file" accept="video/mp4" />
            <div id="work-description-edit" contenteditable="true" placeholder="添加合适的话题和描述"></div>
            <label><input id="ks-sched" type="radio" name="ksPub" value="schedule" />定时发布</label>
            <input id="ks-sched-time" type="text" placeholder="请选择发布时间" />
            <button id="ks-submit" type="button">发布</button>
          </body>
        </html>`,
        { url: DOMESTIC_PLATFORM_SPECS.kuaishou.creatorUploadUrl },
      );
      const doc = dom.window.document;
      let enterCount = 0;
      doc.getElementById("work-description-edit")!.addEventListener("keydown", (e) => {
        if ((e as KeyboardEvent).key === "Enter") enterCount += 1;
      });
      let submitClicks = 0;
      doc.getElementById("ks-submit")!.addEventListener("click", () => {
        submitClicks += 1;
      });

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

      assert.equal((doc.getElementById("ks-video") as HTMLInputElement).files?.[0], videoFile);
      const ksBody = doc.getElementById("work-description-edit")!.textContent ?? "";
      assert.match(ksBody, /帧间成片：山野徒步四分钟纪实/);
      assert.match(ksBody, /用自然光记录黎明出发/);
      assert.match(ksBody, /#自然风光/);
      assert.doesNotMatch(ksBody, /#剪辑幕后/);
      assert.equal(enterCount, 4);
      assert.equal((doc.getElementById("ks-sched") as HTMLInputElement).checked, true);
      assert.equal((doc.getElementById("ks-sched-time") as HTMLInputElement).value, expectedBeijingTime);
      assert.equal(submitClicks, mode === "auto_submit" ? 1 : 0);
      assert.equal(result.status, mode === "auto_submit" ? "submitted" : "prefilled");
    }

    // —— 6. auto_submit 上传未就绪超时优雅降级（保留已填表单并降级为 prefilled） ——
    const stuckDom = new JSDOM(
      `<!doctype html>
      <html>
        <body>
          <input id="stuck-video" type="file" accept="video/mp4" />
          <input id="stuck-title" type="text" placeholder="填写作品标题" />
          <div id="stuck-desc" contenteditable="true"></div>
          <div data-upload-state="uploading">视频上传中 68%</div>
          <button id="stuck-submit" type="button" disabled>发布</button>
        </body>
      </html>`,
      { url: DOMESTIC_PLATFORM_SPECS.douyin.creatorUploadUrl },
    );
    let stuckClicks = 0;
    stuckDom.window.document.getElementById("stuck-submit")!.addEventListener("click", () => {
      stuckClicks += 1;
    });
    const stuckVideo = new stuckDom.window.File([new Uint8Array([1])], "stuck.mp4", { type: "video/mp4" });
    const stuckRes = await adapters.runPlatformAdapter({
      doc: stuckDom.window.document,
      win: stuckDom.window as unknown as Window & typeof globalThis,
      videoFile: stuckVideo,
      target: makeTarget("douyin", { posterUrl: "" }),
      mode: "auto_submit",
      scheduledPublishAt: null,
      options: { ...FAST_ADAPTER_OPTS, submitReadyTimeoutMs: 45 },
    });
    assert.equal(stuckClicks, 0);
    assert.equal(stuckRes.status, "prefilled");
    assert.equal(
      (stuckDom.window.document.getElementById("stuck-title") as HTMLInputElement).value,
      "帧间成片：山野徒步四分钟纪实",
    );
  });
});
