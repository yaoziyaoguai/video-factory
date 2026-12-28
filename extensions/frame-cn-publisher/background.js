/**
 * Frame 国内多平台分发助手 — Manifest V3 后台 Service Worker
 *
 * 核心职责：
 * 1. 严格校验 DISPATCH 请求的同源媒体地址（防跨源 SSRF）与五大官方创作者域名白名单；
 * 2. 支持自托管 HTTPS / 局域网 Frame 工作台按域名动态申请权限并持久化注册 content-frame.js；
 * 3. 全局流并发信号量（MAX_CONCURRENT_MEDIA_STREAMS = 2）+ 单连接滑动窗口 ACK 背压（<= 2 块）；
 * 4. 创作者标签页同域 SSO 刷新重连容错（15s 宽限期，最多重连 2 次）、storage.session 状态恢复与 HEARTBEAT 保活。
 */
(function (root) {
  "use strict";

  if (typeof importScripts === "function" && !root.FrameCnPublisherAdapters) {
    importScripts("adapters.js");
  }

  const adapters = root.FrameCnPublisherAdapters;
  if (!adapters) {
    throw new Error("FrameCnPublisherAdapters 未加载。");
  }

  const {
    FRAME_CN_PUBLISHER_CHANNEL,
    FRAME_CN_PUBLISHER_VERSION,
    MEDIA_STREAM_PORT_NAME,
    RAW_MEDIA_CHUNK_BYTES,
    DEFAULT_MAX_IN_FLIGHT_CHUNKS,
    LOGIN_REQUIRED_NOTE,
    CREATOR_ORIGINS_BY_PLATFORM,
    ALLOWED_CREATOR_ORIGINS,
    countChars,
    sliceChars,
    createChunkFlowController,
    streamResponseInBase64Chunks,
  } = adapters;

  const SESSION_STORAGE_KEY = "frameCnPublisherRecentDispatches";
  const SESSION_RUNTIME_KEY = "frameCnPublisherRuntimeSession";
  const AUTHORIZED_ORIGINS_STORAGE_KEY = "frameCnPublisherAuthorizedOrigins";

  const MAX_RECENT_DISPATCHES = 10;
  const DEFAULT_MAX_CONCURRENT_MEDIA_STREAMS = 2;
  const DEFAULT_RECONNECT_GRACE_MS = 15000;
  const DEFAULT_MAX_RECONNECTS = 2;
  const MAX_PROGRESS_NOTE_CHARS = 480;

  const CAPABILITIES = Object.freeze([
    "douyin",
    "weixin_channels",
    "xiaohongshu",
    "bilibili",
    "kuaishou",
    "prefill_review",
    "auto_submit",
    "chunked_media_stream_4mib",
    "sliding_window_backpressure",
    "dynamic_self_hosted_origin",
  ]);

  const PLATFORM_LABELS = Object.freeze({
    douyin: "抖音",
    weixin_channels: "微信视频号",
    xiaohongshu: "小红书",
    bilibili: "哔哩哔哩",
    kuaishou: "快手",
  });

  function isPlainObject(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }

  function sanitizeProgressNote(note) {
    if (typeof note !== "string") return null;
    const trimmed = note.trim();
    if (!trimmed) return null;
    if (countChars(trimmed) <= MAX_PROGRESS_NOTE_CHARS) return trimmed;
    return `${sliceChars(trimmed, MAX_PROGRESS_NOTE_CHARS - 1)}…`;
  }

  function extractHttpOrigin(rawUrlOrOrigin) {
    if (typeof rawUrlOrOrigin !== "string" || rawUrlOrOrigin.trim().length === 0) {
      return null;
    }
    try {
      const parsed = new URL(rawUrlOrOrigin);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return null;
      }
      if (!parsed.origin || parsed.origin === "null") {
        return null;
      }
      return parsed.origin;
    } catch (_err) {
      return null;
    }
  }

  function classifyWorkbenchOrigin(rawUrlOrOrigin) {
    const origin = extractHttpOrigin(rawUrlOrOrigin);
    if (!origin) {
      return { kind: "unsupported", origin: null, matchPattern: null };
    }
    if (ALLOWED_CREATOR_ORIGINS.includes(origin)) {
      return { kind: "creator", origin, matchPattern: null };
    }
    try {
      const parsed = new URL(origin);
      const host = parsed.hostname.toLowerCase();
      if (host === "127.0.0.1" || host === "localhost") {
        return { kind: "loopback", origin, matchPattern: `${parsed.protocol}//${host}/*` };
      }
      return {
        kind: "custom",
        origin,
        matchPattern: `${origin}/*`,
        hostOnlyMatchPattern: `${parsed.protocol}//${parsed.hostname}/*`,
      };
    } catch (_err) {
      return { kind: "unsupported", origin: null, matchPattern: null };
    }
  }

  function scriptIdForOrigin(origin) {
    const slug = String(origin || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    return `frame-cn-bridge-${slug}`;
  }

  function resolveSenderOrigin(sender) {
    if (!isPlainObject(sender)) return null;
    return (
      extractHttpOrigin(sender.origin)
      || extractHttpOrigin(sender.url)
      || (isPlainObject(sender.tab) ? extractHttpOrigin(sender.tab.url) : null)
    );
  }

  /**
   * 严格同源媒体地址校验：防止任意页面借扩展后台特权读取跨源/内网资源（防 SSRF）。
   */
  function resolveSameOriginMediaUrl(rawUrl, expectedOrigin, options) {
    const allowEmpty = Boolean(options && options.allowEmpty);
    if (allowEmpty && (rawUrl === "" || rawUrl === null || rawUrl === undefined)) {
      return { ok: true, href: "" };
    }
    if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
      return { ok: false, error: "媒体地址不能为空。" };
    }
    const trimmed = rawUrl.trim();
    if (trimmed.startsWith("//")) {
      return { ok: false, error: "拒绝协议相对媒体地址。" };
    }

    let parsed;
    try {
      parsed = trimmed.startsWith("/") ? new URL(trimmed, expectedOrigin) : new URL(trimmed);
    } catch (_err) {
      return { ok: false, error: "媒体地址格式无效。" };
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, error: "媒体地址仅支持 HTTP/HTTPS 协议。" };
    }
    if (parsed.username !== "" || parsed.password !== "") {
      return { ok: false, error: "拒绝包含凭据字段的媒体地址。" };
    }
    if (parsed.origin !== expectedOrigin) {
      return {
        ok: false,
        error: `拒绝跨源媒体读取：地址源 ${parsed.origin} 与发起方工作台源 ${expectedOrigin} 不一致。`,
      };
    }
    return { ok: true, href: parsed.href };
  }

  /**
   * 严格校验创作者上传地址：必须为 HTTPS 且精确匹配对应平台的官方创作者后台域名白名单。
   */
  function validateCreatorUploadUrl(platform, rawCreatorUrl) {
    const expectedOrigin = CREATOR_ORIGINS_BY_PLATFORM[platform];
    if (!expectedOrigin) {
      return { ok: false, error: `不支持的目标平台标识：${String(platform)}` };
    }
    if (typeof rawCreatorUrl !== "string" || rawCreatorUrl.trim().length === 0) {
      return { ok: false, error: `${PLATFORM_LABELS[platform] || platform} 缺少创作者上传页地址。` };
    }
    let parsed;
    try {
      parsed = new URL(rawCreatorUrl);
    } catch (_err) {
      return { ok: false, error: `${PLATFORM_LABELS[platform] || platform} 创作者上传页地址格式无效。` };
    }
    if (parsed.protocol !== "https:") {
      return { ok: false, error: "创作者上传页必须使用 HTTPS 协议。" };
    }
    if (parsed.username !== "" || parsed.password !== "") {
      return { ok: false, error: "拒绝包含凭据字段的创作者地址。" };
    }
    if (!ALLOWED_CREATOR_ORIGINS.includes(parsed.origin) || parsed.origin !== expectedOrigin) {
      return {
        ok: false,
        error: `拒绝非官方白名单创作者地址：${parsed.origin}（期望 ${expectedOrigin}）。`,
      };
    }
    return { ok: true, href: parsed.href };
  }

  function validateDispatchRequest(payload, sender) {
    if (!isPlainObject(sender) || !isPlainObject(sender.tab) || typeof sender.tab.id !== "number") {
      return { ok: false, error: "仅接受来自工作台浏览器标签页的分发请求。" };
    }
    if (typeof sender.frameId === "number" && sender.frameId !== 0) {
      return { ok: false, error: "拒绝嵌套子框架发起的分发请求。" };
    }
    const senderOrigin = resolveSenderOrigin(sender);
    if (!senderOrigin) {
      return { ok: false, error: "无法确认发起方工作台标签页的同源身份。" };
    }

    if (!isPlainObject(payload)) {
      return { ok: false, error: "分发请求负载格式无效。" };
    }
    const dispatchId = typeof payload.dispatchId === "string" ? payload.dispatchId.trim() : "";
    if (!dispatchId) {
      return { ok: false, error: "缺少有效的 dispatchId。" };
    }
    if (payload.mode !== "prefill_review" && payload.mode !== "auto_submit") {
      return { ok: false, error: "不支持的分发模式（仅支持 prefill_review 或 auto_submit）。" };
    }
    if (payload.scheduledPublishAt !== null && payload.scheduledPublishAt !== undefined) {
      if (typeof payload.scheduledPublishAt !== "string" || !Number.isFinite(Date.parse(payload.scheduledPublishAt))) {
        return { ok: false, error: "scheduledPublishAt 定时时间格式无效。" };
      }
    }

    const videoFileName = typeof payload.videoFileName === "string" && payload.videoFileName.trim()
      ? payload.videoFileName.trim()
      : "frame-export.mp4";
    const mimeType = typeof payload.mimeType === "string" && /^video\/[a-z0-9.+-]+$/i.test(payload.mimeType.trim())
      ? payload.mimeType.trim()
      : null;
    if (!mimeType) {
      return { ok: false, error: "成片 mimeType 无效（必须为 video/*）。" };
    }
    const sizeBytes = typeof payload.sizeBytes === "number" && Number.isFinite(payload.sizeBytes) && payload.sizeBytes > 0
      ? Math.floor(payload.sizeBytes)
      : 0;
    if (sizeBytes <= 0) {
      return { ok: false, error: "成片 sizeBytes 必须为正整数。" };
    }

    const videoCheck = resolveSameOriginMediaUrl(payload.videoUrl, senderOrigin, { allowEmpty: false });
    if (!videoCheck.ok) {
      return { ok: false, error: `videoUrl 校验失败：${videoCheck.error}` };
    }

    if (!Array.isArray(payload.targets) || payload.targets.length === 0 || payload.targets.length > 5) {
      return { ok: false, error: "目标平台列表 targets 必须包含 1–5 个平台。" };
    }

    const seenPlatforms = new Set();
    const normalizedTargets = [];
    for (let i = 0; i < payload.targets.length; i++) {
      const item = payload.targets[i];
      if (!isPlainObject(item)) {
        return { ok: false, error: `targets[${i}] 格式无效。` };
      }
      const platform = item.platform;
      if (seenPlatforms.has(platform)) {
        return { ok: false, error: `目标平台 ${String(platform)} 重复出现。` };
      }
      seenPlatforms.add(platform);

      const creatorCheck = validateCreatorUploadUrl(platform, item.creatorUploadUrl);
      if (!creatorCheck.ok) {
        return { ok: false, error: creatorCheck.error };
      }

      const posterCheck = resolveSameOriginMediaUrl(item.posterUrl, senderOrigin, { allowEmpty: true });
      if (!posterCheck.ok) {
        return { ok: false, error: `posterUrl 校验失败（${platform}）：${posterCheck.error}` };
      }

      normalizedTargets.push({
        platform,
        creatorUploadUrl: creatorCheck.href,
        title: typeof item.title === "string" ? item.title : "",
        description: typeof item.description === "string" ? item.description : "",
        tags: Array.isArray(item.tags) ? item.tags.filter((t) => typeof t === "string") : [],
        declareOriginal: Boolean(item.declareOriginal),
        bilibiliTid: typeof item.bilibiliTid === "number" ? item.bilibiliTid : null,
        posterUrl: posterCheck.href,
        status: "pending",
        note: null,
        tabId: null,
        updatedAt: new Date().toISOString(),
      });
    }

    return {
      ok: true,
      normalized: {
        dispatchId,
        frameTabId: sender.tab.id,
        frameOrigin: senderOrigin,
        mode: payload.mode,
        scheduledPublishAt: payload.scheduledPublishAt || null,
        videoUrl: videoCheck.href,
        videoFileName,
        mimeType,
        sizeBytes,
        createdAt: new Date().toISOString(),
        targets: normalizedTargets,
      },
    };
  }

  function posterExtensionFromMime(mimeType) {
    const clean = String(mimeType || "").toLowerCase();
    if (clean.includes("jpeg") || clean.includes("jpg")) return "jpg";
    if (clean.includes("webp")) return "webp";
    return "png";
  }

  /** 全局媒体流传输并发信号量（防止 5 平台同时读取数百 MB 视频流导致 OOM）。 */
  function createStreamSemaphore(limit) {
    const maxConcurrency = typeof limit === "number" && limit >= 1 ? Math.floor(limit) : 2;
    let activeCount = 0;
    const queue = [];

    function pump() {
      while (activeCount < maxConcurrency && queue.length > 0) {
        const next = queue.shift();
        if (!next || next.cancelled) continue;
        activeCount += 1;
        next.grant();
      }
    }

    return {
      getActiveCount() {
        return activeCount;
      },
      getQueuedCount() {
        return queue.length;
      },
      isSaturated() {
        return activeCount >= maxConcurrency;
      },
      acquire() {
        let entry = null;
        const promise = new Promise((resolve, reject) => {
          let released = false;
          const release = () => {
            if (released) return;
            released = true;
            activeCount = Math.max(0, activeCount - 1);
            pump();
          };
          if (activeCount < maxConcurrency) {
            activeCount += 1;
            resolve(release);
            return;
          }
          entry = {
            cancelled: false,
            grant() {
              resolve(release);
            },
            cancel(reason) {
              if (this.cancelled) return;
              this.cancelled = true;
              const idx = queue.indexOf(this);
              if (idx !== -1) queue.splice(idx, 1);
              reject(new Error(reason || "排队等待流传输槽位时连接已取消。"));
            },
          };
          queue.push(entry);
        });
        return {
          promise,
          cancel(reason) {
            if (entry) entry.cancel(reason);
          },
        };
      },
    };
  }

  function callChromeAsync(chromeApi, fn, ...args) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err, val) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve(val);
      };
      try {
        const runtimeObj = (chromeApi && chromeApi.runtime) || (root.chrome && root.chrome.runtime);
        const maybePromise = fn(...args, (result) => {
          const lastErr = runtimeObj && runtimeObj.lastError;
          if (lastErr) finish(new Error(lastErr.message || "Chrome API 调用失败"));
          else finish(null, result);
        });
        if (maybePromise && typeof maybePromise.then === "function") {
          maybePromise.then((val) => finish(null, val), (err) => finish(err));
        }
      } catch (err) {
        finish(err);
      }
    });
  }

  function createBackgroundController(options) {
    const chromeApi = (options && options.chromeApi) || root.chrome;
    const fetchImpl = (options && options.fetchImpl) || root.fetch;
    const maxRawChunkBytes =
      options && typeof options.maxRawChunkBytes === "number" && options.maxRawChunkBytes > 0
        ? Math.min(options.maxRawChunkBytes, RAW_MEDIA_CHUNK_BYTES)
        : RAW_MEDIA_CHUNK_BYTES;
    const maxInFlightChunks =
      options && typeof options.maxInFlightChunks === "number" && options.maxInFlightChunks >= 1
        ? Math.floor(options.maxInFlightChunks)
        : DEFAULT_MAX_IN_FLIGHT_CHUNKS;
    const maxConcurrentStreams =
      options && typeof options.maxConcurrentStreams === "number" && options.maxConcurrentStreams >= 1
        ? Math.floor(options.maxConcurrentStreams)
        : DEFAULT_MAX_CONCURRENT_MEDIA_STREAMS;
    const reconnectGraceMs =
      options && typeof options.reconnectGraceMs === "number" && options.reconnectGraceMs >= 0
        ? options.reconnectGraceMs
        : DEFAULT_RECONNECT_GRACE_MS;
    const maxReconnects =
      options && typeof options.maxReconnects === "number" && options.maxReconnects >= 0
        ? Math.floor(options.maxReconnects)
        : DEFAULT_MAX_RECONNECTS;

    const streamSemaphore = createStreamSemaphore(maxConcurrentStreams);
    const dispatches = new Map();
    const dispatchOrder = [];
    const tabAssignments = new Map();
    let hydratedRuntimeSession = false;

    function snapshotDispatchesForPopup() {
      return dispatchOrder.map((id) => {
        const d = dispatches.get(id);
        if (!d) return null;
        return {
          dispatchId: d.dispatchId,
          frameOrigin: d.frameOrigin,
          mode: d.mode,
          scheduledPublishAt: d.scheduledPublishAt,
          videoFileName: d.videoFileName,
          mimeType: d.mimeType,
          sizeBytes: d.sizeBytes,
          createdAt: d.createdAt,
          targets: d.targets.map((t) => ({
            platform: t.platform,
            label: PLATFORM_LABELS[t.platform] || t.platform,
            creatorUploadUrl: t.creatorUploadUrl,
            title: t.title,
            status: t.status,
            note: t.note,
            tabId: t.tabId,
            updatedAt: t.updatedAt,
          })),
        };
      }).filter(Boolean);
    }

    function snapshotRuntimeSession() {
      const runtimeDispatches = dispatchOrder
        .map((id) => dispatches.get(id))
        .filter(Boolean);
      const runtimeAssignments = [];
      for (const [tabId, a] of tabAssignments.entries()) {
        if (a.consumed) continue;
        runtimeAssignments.push({
          tabId,
          dispatchId: a.dispatchId,
          platform: a.platform,
          consumed: a.consumed,
          reconnectCount: a.reconnectCount || 0,
          lastHeartbeatAt: a.lastHeartbeatAt || Date.now(),
        });
      }
      return {
        dispatchOrder: [...dispatchOrder],
        dispatches: runtimeDispatches,
        tabAssignments: runtimeAssignments,
      };
    }

    async function persistStateToSession() {
      if (!chromeApi || !chromeApi.storage || !chromeApi.storage.session) return;
      try {
        await chromeApi.storage.session.set({
          [SESSION_STORAGE_KEY]: snapshotDispatchesForPopup(),
          [SESSION_RUNTIME_KEY]: snapshotRuntimeSession(),
        });
      } catch (_err) {
        // storage.session 写入异常不阻塞主流程
      }
    }

    async function ensureRuntimeHydrated() {
      if (hydratedRuntimeSession) return;
      hydratedRuntimeSession = true;
      if (dispatches.size > 0 || !chromeApi || !chromeApi.storage || !chromeApi.storage.session) {
        return;
      }
      try {
        const stored = await chromeApi.storage.session.get(SESSION_RUNTIME_KEY);
        const snap = stored && isPlainObject(stored[SESSION_RUNTIME_KEY])
          ? stored[SESSION_RUNTIME_KEY]
          : null;
        if (!snap) return;

        if (Array.isArray(snap.dispatches)) {
          for (const rec of snap.dispatches) {
            if (isPlainObject(rec) && typeof rec.dispatchId === "string" && !dispatches.has(rec.dispatchId)) {
              dispatches.set(rec.dispatchId, rec);
              dispatchOrder.push(rec.dispatchId);
            }
          }
        }
        if (Array.isArray(snap.tabAssignments)) {
          for (const item of snap.tabAssignments) {
            if (
              isPlainObject(item)
              && typeof item.tabId === "number"
              && typeof item.dispatchId === "string"
              && !item.consumed
              && dispatches.has(item.dispatchId)
              && !tabAssignments.has(item.tabId)
            ) {
              tabAssignments.set(item.tabId, {
                tabId: item.tabId,
                dispatchId: item.dispatchId,
                platform: item.platform,
                consumed: false,
                streaming: false,
                queued: false,
                reconnectCount: typeof item.reconnectCount === "number" ? item.reconnectCount : 0,
                graceTimer: null,
                activePortId: 0,
                abortCurrentPort: null,
                lastHeartbeatAt: typeof item.lastHeartbeatAt === "number" ? item.lastHeartbeatAt : Date.now(),
              });
            }
          }
        }
      } catch (_err) {
        // ignore hydration error
      }
    }

    async function getPopupState() {
      await ensureRuntimeHydrated();
      const liveList = snapshotDispatchesForPopup();
      if (liveList.length > 0) {
        return {
          version: FRAME_CN_PUBLISHER_VERSION,
          capabilities: CAPABILITIES,
          dispatches: liveList,
        };
      }
      if (chromeApi && chromeApi.storage && chromeApi.storage.session) {
        try {
          const stored = await chromeApi.storage.session.get(SESSION_STORAGE_KEY);
          const list = stored && Array.isArray(stored[SESSION_STORAGE_KEY])
            ? stored[SESSION_STORAGE_KEY]
            : [];
          return {
            version: FRAME_CN_PUBLISHER_VERSION,
            capabilities: CAPABILITIES,
            dispatches: list,
          };
        } catch (_err) {
          // ignore
        }
      }
      return {
        version: FRAME_CN_PUBLISHER_VERSION,
        capabilities: CAPABILITIES,
        dispatches: [],
      };
    }

    // —— 自托管 HTTPS / 局域网 Frame 工作台动态域名注册与持久化恢复 ——

    async function readAuthorizedOriginsFromLocal() {
      if (!chromeApi || !chromeApi.storage || !chromeApi.storage.local) return [];
      try {
        const stored = await callChromeAsync(
          chromeApi,
          chromeApi.storage.local.get.bind(chromeApi.storage.local),
          AUTHORIZED_ORIGINS_STORAGE_KEY,
        );
        const list = stored && Array.isArray(stored[AUTHORIZED_ORIGINS_STORAGE_KEY])
          ? stored[AUTHORIZED_ORIGINS_STORAGE_KEY]
          : [];
        return list.filter((item) => typeof item === "string" && classifyWorkbenchOrigin(item).kind === "custom");
      } catch (_err) {
        return [];
      }
    }

    async function writeAuthorizedOriginsToLocal(origins) {
      if (!chromeApi || !chromeApi.storage || !chromeApi.storage.local) return;
      const unique = [...new Set(origins)];
      try {
        await callChromeAsync(
          chromeApi,
          chromeApi.storage.local.set.bind(chromeApi.storage.local),
          { [AUTHORIZED_ORIGINS_STORAGE_KEY]: unique },
        );
      } catch (_err) {
        // ignore
      }
    }

    async function ensureContentScriptForOrigin(info) {
      if (!chromeApi || !chromeApi.scripting) return null;
      const scriptId = scriptIdForOrigin(info.origin);

      if (typeof chromeApi.scripting.getRegisteredContentScripts === "function") {
        const existing = await callChromeAsync(
          chromeApi,
          chromeApi.scripting.getRegisteredContentScripts.bind(chromeApi.scripting),
          { ids: [scriptId] },
        ).catch(() => []);
        if (Array.isArray(existing) && existing.some((item) => item && item.id === scriptId)) {
          if (typeof chromeApi.scripting.unregisterContentScripts === "function") {
            await callChromeAsync(
              chromeApi,
              chromeApi.scripting.unregisterContentScripts.bind(chromeApi.scripting),
              { ids: [scriptId] },
            ).catch(() => {});
          }
        }
      }

      const buildEntry = (matchPattern) => ({
        id: scriptId,
        matches: [matchPattern],
        js: ["content-frame.js"],
        runAt: "document_start",
        persistAcrossSessions: true,
      });

      if (typeof chromeApi.scripting.registerContentScripts === "function") {
        try {
          await callChromeAsync(
            chromeApi,
            chromeApi.scripting.registerContentScripts.bind(chromeApi.scripting),
            [buildEntry(info.matchPattern)],
          );
        } catch (err) {
          if (info.hostOnlyMatchPattern && info.hostOnlyMatchPattern !== info.matchPattern) {
            await callChromeAsync(
              chromeApi,
              chromeApi.scripting.registerContentScripts.bind(chromeApi.scripting),
              [buildEntry(info.hostOnlyMatchPattern)],
            );
          } else {
            throw err;
          }
        }
      }
      return scriptId;
    }

    async function registerCustomWorkbenchOrigin(rawOrigin, tabId) {
      const info = classifyWorkbenchOrigin(rawOrigin);
      if (info.kind !== "custom" || !info.origin) {
        return { ok: false, error: "仅支持对非本机、非创作者后台的 HTTP/HTTPS 自托管工作台域名执行动态授权。" };
      }

      const scriptId = await ensureContentScriptForOrigin(info);
      const current = await readAuthorizedOriginsFromLocal();
      if (!current.includes(info.origin)) {
        current.push(info.origin);
        await writeAuthorizedOriginsToLocal(current);
      }

      if (
        typeof tabId === "number"
        && chromeApi
        && chromeApi.scripting
        && typeof chromeApi.scripting.executeScript === "function"
      ) {
        await callChromeAsync(
          chromeApi,
          chromeApi.scripting.executeScript.bind(chromeApi.scripting),
          {
            target: { tabId },
            files: ["content-frame.js"],
          },
        );
      }

      return { ok: true, origin: info.origin, scriptId };
    }

    async function revokeCustomWorkbenchOrigin(rawOrigin) {
      const info = classifyWorkbenchOrigin(rawOrigin);
      if (info.kind !== "custom" || !info.origin) {
        return { ok: false, error: "无效的自托管工作台域名。" };
      }
      const scriptId = scriptIdForOrigin(info.origin);
      if (
        chromeApi
        && chromeApi.scripting
        && typeof chromeApi.scripting.unregisterContentScripts === "function"
      ) {
        await callChromeAsync(
          chromeApi,
          chromeApi.scripting.unregisterContentScripts.bind(chromeApi.scripting),
          { ids: [scriptId] },
        ).catch(() => {});
      }
      const current = await readAuthorizedOriginsFromLocal();
      const filtered = current.filter((item) => item !== info.origin);
      await writeAuthorizedOriginsToLocal(filtered);
      return { ok: true, origin: info.origin, scriptId };
    }

    async function restoreAuthorizedWorkbenchOrigins() {
      const storedOrigins = await readAuthorizedOriginsFromLocal();
      if (storedOrigins.length === 0) return;
      const retained = [];
      for (const origin of storedOrigins) {
        const info = classifyWorkbenchOrigin(origin);
        if (info.kind !== "custom") continue;
        let hasPerm = true;
        if (chromeApi && chromeApi.permissions && typeof chromeApi.permissions.contains === "function") {
          hasPerm = Boolean(
            await callChromeAsync(
              chromeApi,
              chromeApi.permissions.contains.bind(chromeApi.permissions),
              { origins: [info.matchPattern] },
            ).catch(() => false),
          );
        }
        if (!hasPerm) continue;
        try {
          await ensureContentScriptForOrigin(info);
          retained.push(origin);
        } catch (_err) {
          // ignore registration failure during startup
        }
      }
      if (retained.length !== storedOrigins.length) {
        await writeAuthorizedOriginsToLocal(retained);
      }
    }

    // —— 进度回推与投递生命周期 ——

    function notifyFrameProgress(dispatchRecord, platform, status, note) {
      const safeNote = sanitizeProgressNote(note);
      const target = dispatchRecord.targets.find((item) => item.platform === platform);
      if (target) {
        target.status = status;
        target.note = safeNote;
        target.updatedAt = new Date().toISOString();
      }
      void persistStateToSession();

      if (
        chromeApi
        && chromeApi.tabs
        && typeof chromeApi.tabs.sendMessage === "function"
        && typeof dispatchRecord.frameTabId === "number"
      ) {
        const message = {
          channel: FRAME_CN_PUBLISHER_CHANNEL,
          direction: "from-extension",
          type: "TARGET_PROGRESS",
          dispatchId: dispatchRecord.dispatchId,
          platform,
          status,
          note: safeNote,
        };
        try {
          const maybePromise = chromeApi.tabs.sendMessage(dispatchRecord.frameTabId, message, () => {
            void (chromeApi.runtime && chromeApi.runtime.lastError);
          });
          if (maybePromise && typeof maybePromise.catch === "function") {
            maybePromise.catch(() => {});
          }
        } catch (_err) {
          // ignore closed tab
        }
      }
    }

    function registerDispatch(record) {
      hydratedRuntimeSession = true;
      dispatches.set(record.dispatchId, record);
      const existingIdx = dispatchOrder.indexOf(record.dispatchId);
      if (existingIdx !== -1) {
        dispatchOrder.splice(existingIdx, 1);
      }
      dispatchOrder.unshift(record.dispatchId);
      while (dispatchOrder.length > MAX_RECENT_DISPATCHES) {
        const evicted = dispatchOrder.pop();
        if (evicted) dispatches.delete(evicted);
      }
      void persistStateToSession();
    }

    function createTabAsync(createProperties) {
      return new Promise((resolve, reject) => {
        if (!chromeApi || !chromeApi.tabs || typeof chromeApi.tabs.create !== "function") {
          reject(new Error("当前环境不支持 chrome.tabs.create。"));
          return;
        }
        let settled = false;
        const finish = (err, tab) => {
          if (settled) return;
          settled = true;
          if (err) reject(err);
          else resolve(tab);
        };
        try {
          const maybePromise = chromeApi.tabs.create(createProperties, (tab) => {
            const lastErr = chromeApi.runtime && chromeApi.runtime.lastError;
            if (lastErr) {
              finish(new Error(lastErr.message || "创建标签页失败。"));
            } else {
              finish(null, tab);
            }
          });
          if (maybePromise && typeof maybePromise.then === "function") {
            maybePromise.then((tab) => finish(null, tab), (err) => finish(err));
          }
        } catch (err) {
          finish(err);
        }
      });
    }

    async function openCreatorTabsForDispatch(record) {
      for (let i = 0; i < record.targets.length; i++) {
        const target = record.targets[i];
        try {
          const tab = await createTabAsync({
            url: target.creatorUploadUrl,
            active: i === 0,
          });
          if (!tab || typeof tab.id !== "number") {
            notifyFrameProgress(record, target.platform, "failed", "无法获取新打开的创作者标签页句柄。");
            continue;
          }
          target.tabId = tab.id;
          tabAssignments.set(tab.id, {
            tabId: tab.id,
            dispatchId: record.dispatchId,
            platform: target.platform,
            consumed: false,
            streaming: false,
            queued: false,
            reconnectCount: 0,
            graceTimer: null,
            activePortId: 0,
            abortCurrentPort: null,
            lastHeartbeatAt: Date.now(),
          });
          notifyFrameProgress(record, target.platform, "opened", "已打开官方创作者上传页，等待页面就绪。");
        } catch (err) {
          notifyFrameProgress(
            record,
            target.platform,
            "failed",
            err instanceof Error ? `打开创作者上传页失败：${err.message}` : "打开创作者上传页失败。",
          );
        }
      }
    }

    async function fetchSameOriginMedia(url, expectedOrigin, signal) {
      if (typeof fetchImpl !== "function") {
        throw new Error("后台运行环境缺少 fetch 实现。");
      }
      const response = await fetchImpl(url, {
        method: "GET",
        redirect: "error",
        credentials: "include",
        signal,
      });
      if (response.url) {
        const finalOrigin = extractHttpOrigin(response.url);
        if (finalOrigin && finalOrigin !== expectedOrigin) {
          throw new Error("媒体响应发生跨源跳转，已被安全策略拦截。");
        }
      }
      return response;
    }

    function clearAssignmentGraceTimer(assignment) {
      if (assignment && assignment.graceTimer !== null) {
        clearTimeout(assignment.graceTimer);
        assignment.graceTimer = null;
      }
    }

    function finalizeTabFailure(tabId, assignment, record, note) {
      clearAssignmentGraceTimer(assignment);
      if (typeof assignment.abortCurrentPort === "function") {
        const abortFn = assignment.abortCurrentPort;
        assignment.abortCurrentPort = null;
        abortFn();
      }
      if (!assignment.consumed) {
        assignment.consumed = true;
        assignment.streaming = false;
        assignment.queued = false;
        tabAssignments.delete(tabId);
        notifyFrameProgress(record, assignment.platform, "failed", note);
      } else {
        tabAssignments.delete(tabId);
      }
    }

    async function streamTaskMediaToPort(port, tabId, assignment, record, target, flowController) {
      clearAssignmentGraceTimer(assignment);
      const connId = (assignment.activePortId || 0) + 1;
      assignment.activePortId = connId;
      assignment.lastHeartbeatAt = Date.now();

      let disconnected = false;
      const abortController = typeof AbortController === "function" ? new AbortController() : null;
      let semaphoreTicket = null;
      let releaseStreamSlot = null;

      const abortThisPort = (reason) => {
        if (disconnected) return;
        disconnected = true;
        flowController.abort(reason || "创作者连接已断开。");
        if (semaphoreTicket) {
          semaphoreTicket.cancel(reason || "创作者连接已断开。");
        }
        if (abortController) {
          try {
            abortController.abort();
          } catch (_err) {
            // ignore
          }
        }
      };

      assignment.abortCurrentPort = () => abortThisPort("创作者标签页已关闭或被新连接接管。");

      const onDisconnect = () => {
        abortThisPort("创作者页面 Port 已断开。");
        if (assignment.activePortId !== connId || assignment.consumed) {
          return;
        }
        assignment.streaming = false;
        assignment.queued = false;
        assignment.abortCurrentPort = null;

        // 区分标签页真正关闭（tabs.onRemoved）与创作者后台首次打开时的同域 SSO 鉴权刷新：
        // 若仍在重连预算内（默认最多重连 2 次），启动 15 秒宽限期等待刷新后的新页面重连，不立即锁死报错。
        if (!tabAssignments.has(tabId)) {
          return;
        }
        if (assignment.reconnectCount >= maxReconnects) {
          finalizeTabFailure(tabId, assignment, record, "创作者标签页多次刷新导致连接中断，请待页面稳定后重试。");
          return;
        }

        assignment.reconnectCount += 1;
        void persistStateToSession();

        if (reconnectGraceMs <= 0) {
          finalizeTabFailure(tabId, assignment, record, "创作者标签页已关闭或连接中断。");
          return;
        }

        assignment.graceTimer = setTimeout(() => {
          assignment.graceTimer = null;
          if (assignment.activePortId === connId && !assignment.consumed && tabAssignments.has(tabId)) {
            finalizeTabFailure(tabId, assignment, record, "创作者标签页已关闭或连接中断。");
          }
        }, reconnectGraceMs);
      };

      if (port.onDisconnect && typeof port.onDisconnect.addListener === "function") {
        port.onDisconnect.addListener(onDisconnect);
      }

      // 全局流并发控制（最多 2 路并发大视频流，其余连接保持排队等待）
      if (streamSemaphore.isSaturated()) {
        assignment.queued = true;
        notifyFrameProgress(record, target.platform, "opened", "创作者页面已就绪，正在排队等待媒体流传输槽位…");
      }
      semaphoreTicket = streamSemaphore.acquire();
      try {
        releaseStreamSlot = await semaphoreTicket.promise;
      } catch (_queueCancelErr) {
        return;
      } finally {
        semaphoreTicket = null;
        assignment.queued = false;
      }

      if (disconnected || assignment.activePortId !== connId || assignment.consumed) {
        if (releaseStreamSlot) releaseStreamSlot();
        return;
      }

      assignment.streaming = true;
      notifyFrameProgress(record, target.platform, "uploading", "正在分块流式传输成片与封面至创作者页面…");

      const posterRequested = Boolean(target.posterUrl);
      port.postMessage({
        type: "TASK_ASSIGNED",
        dispatchId: record.dispatchId,
        mode: record.mode,
        scheduledPublishAt: record.scheduledPublishAt,
        target: {
          platform: target.platform,
          creatorUploadUrl: target.creatorUploadUrl,
          title: target.title,
          description: target.description,
          tags: target.tags,
          declareOriginal: target.declareOriginal,
          bilibiliTid: target.bilibiliTid,
          hasPoster: posterRequested,
        },
      });

      try {
        const videoResponse = await fetchSameOriginMedia(
          record.videoUrl,
          record.frameOrigin,
          abortController ? abortController.signal : undefined,
        );
        if (!videoResponse.ok) {
          throw new Error(`读取工作台成片流失败（HTTP ${videoResponse.status}）。`);
        }

        const totalVideoBytes = await streamResponseInBase64Chunks(videoResponse, {
          kind: "video",
          fileName: record.videoFileName,
          mimeType: record.mimeType,
          maxRawChunkBytes,
          flowController,
          shouldAbort: () => disconnected,
          onMessage: (chunkMsg) => {
            if (!disconnected) port.postMessage(chunkMsg);
          },
        });
        if (totalVideoBytes <= 0) {
          throw new Error("读取到的成片媒体流为空（0 字节）。");
        }

        let posterStreamed = false;
        let posterFetchWarning = null;
        if (posterRequested && !disconnected) {
          try {
            const posterResponse = await fetchSameOriginMedia(
              target.posterUrl,
              record.frameOrigin,
              abortController ? abortController.signal : undefined,
            );
            if (posterResponse.ok) {
              const headerMime =
                posterResponse.headers && typeof posterResponse.headers.get === "function"
                  ? (posterResponse.headers.get("content-type") || "image/png").split(";")[0].trim()
                  : "image/png";
              const ext = posterExtensionFromMime(headerMime);
              const posterBytes = await streamResponseInBase64Chunks(posterResponse, {
                kind: "poster",
                fileName: `${target.platform}-poster.${ext}`,
                mimeType: headerMime || "image/png",
                preferResponseMimeType: true,
                maxRawChunkBytes,
                flowController,
                shouldAbort: () => disconnected,
                onMessage: (chunkMsg) => {
                  if (!disconnected) port.postMessage(chunkMsg);
                },
              });
              posterStreamed = posterBytes > 0;
              if (!posterStreamed) {
                posterFetchWarning = "封面流为空（0 字节）";
              }
            } else {
              posterFetchWarning = `封面拉取返回 HTTP ${posterResponse.status}`;
            }
          } catch (posterErr) {
            if (disconnected) throw posterErr;
            posterFetchWarning = posterErr instanceof Error ? posterErr.message : "封面拉取异常";
          }
        }

        if (!disconnected) {
          port.postMessage({
            type: "MEDIA_STREAM_DONE",
            posterRequested,
            posterStreamed,
            posterFetchWarning,
          });
        }
      } catch (err) {
        if (!disconnected && !assignment.consumed && assignment.activePortId === connId) {
          const errNote = err instanceof Error ? err.message : "成片媒体流分块传输失败。";
          finalizeTabFailure(tabId, assignment, record, errNote);
          try {
            port.postMessage({ type: "TASK_ABORTED", reason: sanitizeProgressNote(errNote) });
          } catch (_sendErr) {
            // ignore
          }
        }
      } finally {
        if (releaseStreamSlot) {
          releaseStreamSlot();
          releaseStreamSlot = null;
        }
      }
    }

    function handleRuntimeMessage(message, sender, sendResponse) {
      if (!isPlainObject(message)) return false;

      if (message.channel === FRAME_CN_PUBLISHER_CHANNEL && message.type === "FRAME_BRIDGE_PING") {
        sendResponse({
          ok: true,
          version: FRAME_CN_PUBLISHER_VERSION,
          capabilities: CAPABILITIES,
        });
        return false;
      }

      if (message.channel === FRAME_CN_PUBLISHER_CHANNEL && message.type === "FRAME_BRIDGE_DISPATCH") {
        const fallbackDispatchId =
          isPlainObject(message.payload) && typeof message.payload.dispatchId === "string"
            ? message.payload.dispatchId
            : "";
        const validation = validateDispatchRequest(message.payload, sender);
        if (!validation.ok) {
          sendResponse({
            ok: false,
            dispatchId: fallbackDispatchId,
            error: validation.error,
          });
          return false;
        }

        const record = validation.normalized;
        registerDispatch(record);
        sendResponse({
          ok: true,
          dispatchId: record.dispatchId,
        });
        setTimeout(() => {
          void openCreatorTabsForDispatch(record);
        }, 0);
        return false;
      }

      if (
        message.type === "REGISTER_CUSTOM_WORKBENCH_ORIGIN" ||
        message.type === "REVOKE_CUSTOM_WORKBENCH_ORIGIN" ||
        message.type === "GET_POPUP_STATE" ||
        message.type === "CLEAR_POPUP_HISTORY" ||
        message.type === "FOCUS_CREATOR_TAB"
      ) {
        if (isPlainObject(sender) && sender.tab) {
          sendResponse({ ok: false, error: "仅允许扩展管理界面调用该操作。" });
          return false;
        }
      }

      if (message.type === "REGISTER_CUSTOM_WORKBENCH_ORIGIN") {
        void registerCustomWorkbenchOrigin(message.origin, message.tabId)
          .then((res) => sendResponse(res))
          .catch((err) => sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : "注册自托管工作台域名失败。",
          }));
        return true;
      }

      if (message.type === "REVOKE_CUSTOM_WORKBENCH_ORIGIN") {
        void revokeCustomWorkbenchOrigin(message.origin)
          .then((res) => sendResponse(res))
          .catch((err) => sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : "撤销自托管工作台域名失败。",
          }));
        return true;
      }

      if (message.type === "GET_POPUP_STATE") {
        void getPopupState().then((state) => sendResponse(state));
        return true;
      }

      if (message.type === "FOCUS_CREATOR_TAB" && typeof message.tabId === "number") {
        if (chromeApi && chromeApi.tabs && typeof chromeApi.tabs.update === "function") {
          try {
            chromeApi.tabs.update(message.tabId, { active: true }, () => {
              void (chromeApi.runtime && chromeApi.runtime.lastError);
              sendResponse({ ok: true });
            });
            return true;
          } catch (_err) {
            sendResponse({ ok: false });
            return false;
          }
        }
        sendResponse({ ok: false });
        return false;
      }

      if (message.type === "CLEAR_POPUP_HISTORY") {
        void ensureRuntimeHydrated().then(() => {
          for (const [id, record] of dispatches.entries()) {
            const hasInFlight = record.targets.some((t) => t.status === "opened" || t.status === "uploading");
            if (!hasInFlight) {
              dispatches.delete(id);
              const idx = dispatchOrder.indexOf(id);
              if (idx !== -1) dispatchOrder.splice(idx, 1);
            }
          }
          return persistStateToSession();
        }).then(() => getPopupState()).then((state) => sendResponse(state));
        return true;
      }

      return false;
    }

    function handlePortConnect(port) {
      if (!port || port.name !== MEDIA_STREAM_PORT_NAME) return;
      const tabId = port.sender && port.sender.tab && typeof port.sender.tab.id === "number"
        ? port.sender.tab.id
        : null;

      let activeFlowController = null;

      port.onMessage.addListener((msg) => {
        if (!isPlainObject(msg)) return;

        if (msg.type === "MEDIA_CHUNK_ACK") {
          if (activeFlowController && typeof msg.kind === "string" && typeof msg.seq === "number") {
            activeFlowController.ack(msg.kind, msg.seq);
          }
          if (tabId !== null) {
            const assignment = tabAssignments.get(tabId);
            if (assignment) assignment.lastHeartbeatAt = Date.now();
          }
          return;
        }

        if (msg.type === "HEARTBEAT") {
          if (tabId !== null) {
            const assignment = tabAssignments.get(tabId);
            if (assignment) {
              assignment.lastHeartbeatAt = Date.now();
            }
          }
          // 触发一次轻量级扩展存储异步读取以刷新 Chromium MV3 Service Worker 30s 空闲计时器
          if (chromeApi && chromeApi.storage && chromeApi.storage.session) {
            try {
              void chromeApi.storage.session.get(SESSION_STORAGE_KEY);
            } catch (_err) {
              // ignore
            }
          }
          return;
        }

        if (msg.type === "CREATOR_TAB_READY") {
          void ensureRuntimeHydrated().then(() => {
            if (tabId === null) {
              port.postMessage({ type: "NO_ACTIVE_TASK" });
              return;
            }
            const assignment = tabAssignments.get(tabId);
            if (!assignment || assignment.consumed) {
              port.postMessage({ type: "NO_ACTIVE_TASK" });
              return;
            }

            // 若旧页面在刷新瞬间尚未完成断开回调，先中止旧连接并由当前新连接平滑接管
            if (typeof assignment.abortCurrentPort === "function") {
              const prevAbort = assignment.abortCurrentPort;
              assignment.abortCurrentPort = null;
              prevAbort();
            }

            const record = dispatches.get(assignment.dispatchId);
            const target = record
              ? record.targets.find((item) => item.platform === assignment.platform)
              : null;
            if (!record || !target) {
              port.postMessage({ type: "NO_ACTIVE_TASK" });
              return;
            }

            const expectedCreatorOrigin = CREATOR_ORIGINS_BY_PLATFORM[target.platform];
            const portOrigin = resolveSenderOrigin(port.sender) || extractHttpOrigin(msg.url);
            if (!portOrigin || portOrigin !== expectedCreatorOrigin) {
              finalizeTabFailure(tabId, assignment, record, LOGIN_REQUIRED_NOTE);
              port.postMessage({ type: "TASK_ABORTED", reason: LOGIN_REQUIRED_NOTE });
              return;
            }

            if (msg.isLoginRedirect === true) {
              finalizeTabFailure(tabId, assignment, record, LOGIN_REQUIRED_NOTE);
              port.postMessage({ type: "TASK_ABORTED", reason: LOGIN_REQUIRED_NOTE });
              return;
            }

            activeFlowController = createChunkFlowController({ maxInFlightChunks });
            void streamTaskMediaToPort(port, tabId, assignment, record, target, activeFlowController);
          });
          return;
        }

        if (msg.type === "ADAPTER_RESULT" && tabId !== null) {
          const assignment = tabAssignments.get(tabId);
          if (!assignment || assignment.consumed) return;
          clearAssignmentGraceTimer(assignment);
          const record = dispatches.get(assignment.dispatchId);
          if (!record) return;

          const validStatuses = ["prefilled", "submitted", "failed"];
          const nextStatus = validStatuses.includes(msg.status) ? msg.status : "failed";
          const nextNote = sanitizeProgressNote(msg.note);

          assignment.consumed = true;
          assignment.streaming = false;
          assignment.queued = false;
          const abortInFlight = assignment.abortCurrentPort;
          assignment.abortCurrentPort = null;
          if (typeof abortInFlight === "function") {
            abortInFlight();
          }
          tabAssignments.delete(tabId);
          notifyFrameProgress(record, assignment.platform, nextStatus, nextNote);
          try {
            if (typeof port.disconnect === "function") {
              port.disconnect();
            }
          } catch (_err) {
            // ignore
          }
        }
      });
    }

    function handleTabRemoved(closedTabId) {
      const assignment = tabAssignments.get(closedTabId);
      if (!assignment) return;
      const record = dispatches.get(assignment.dispatchId);
      if (record) {
        finalizeTabFailure(closedTabId, assignment, record, "创作者标签页已关闭或连接中断。");
      } else {
        clearAssignmentGraceTimer(assignment);
        tabAssignments.delete(closedTabId);
      }
    }

    function attach() {
      if (!chromeApi || !chromeApi.runtime) return;
      if (chromeApi.runtime.onMessage && typeof chromeApi.runtime.onMessage.addListener === "function") {
        chromeApi.runtime.onMessage.addListener(handleRuntimeMessage);
      }
      if (chromeApi.runtime.onConnect && typeof chromeApi.runtime.onConnect.addListener === "function") {
        chromeApi.runtime.onConnect.addListener(handlePortConnect);
      }
      if (chromeApi.runtime.onInstalled && typeof chromeApi.runtime.onInstalled.addListener === "function") {
        chromeApi.runtime.onInstalled.addListener(() => {
          void restoreAuthorizedWorkbenchOrigins();
        });
      }
      if (chromeApi.runtime.onStartup && typeof chromeApi.runtime.onStartup.addListener === "function") {
        chromeApi.runtime.onStartup.addListener(() => {
          void restoreAuthorizedWorkbenchOrigins();
        });
      }
      if (chromeApi.tabs && chromeApi.tabs.onRemoved && typeof chromeApi.tabs.onRemoved.addListener === "function") {
        chromeApi.tabs.onRemoved.addListener(handleTabRemoved);
      }
    }

    return {
      attach,
      handleRuntimeMessage,
      handlePortConnect,
      handleTabRemoved,
      registerCustomWorkbenchOrigin,
      revokeCustomWorkbenchOrigin,
      restoreAuthorizedWorkbenchOrigins,
      getPopupState,
      _state: {
        dispatches,
        tabAssignments,
        streamSemaphore,
      },
    };
  }

  root.FrameCnPublisherBackground = {
    CAPABILITIES,
    PLATFORM_LABELS,
    MAX_PROGRESS_NOTE_CHARS,
    sanitizeProgressNote,
    classifyWorkbenchOrigin,
    scriptIdForOrigin,
    resolveSameOriginMediaUrl,
    validateCreatorUploadUrl,
    validateDispatchRequest,
    createStreamSemaphore,
    createBackgroundController,
  };

  if (
    typeof root.chrome !== "undefined"
    && root.chrome
    && root.chrome.runtime
    && !root.__FRAME_CN_PUBLISHER_DISABLE_AUTOBOOT__
  ) {
    const controller = createBackgroundController({ chromeApi: root.chrome });
    controller.attach();
  }
})(globalThis);
