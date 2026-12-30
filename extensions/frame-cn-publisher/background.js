/**
 * Frame 国内多平台分发助手 — Manifest V3 后台 Service Worker
 *
 * 核心职责：
 * 1. 严格来源白名单（内置 Frame 地址 + 精确含端口的 authorizedOrigins）、严格票据路径校验、
 *    以服务端 /dispatch 响应为唯一权威数据源、顶层 bridgeToken 回显与校验；
 * 2. auto_submit 必须经扩展独立确认弹窗（confirm.html）人工确认，关闭或超时一律 fail-closed 取消；
 * 3. 投递单幂等（P1-1）、MV3 重启 TTL 与 submitAttemptedAt 防重复发布锁（P1-2）；
 * 4. 全局流并发信号量（MAX_CONCURRENT_MEDIA_STREAMS = 2，> 512 MiB 自动单路串行）+ 单连接滑动窗口 ACK 背压（<= 2 块）+
 *    credentials:"omit" / Content-Type / 2 GiB 上限 + 终态敏感字段清理。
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
    MAX_VIDEO_STREAM_BYTES,
    LARGE_VIDEO_SERIAL_THRESHOLD_BYTES,
    MAX_POSTER_STREAM_BYTES,
    LOGIN_REQUIRED_NOTE,
    DUPLICATE_SUBMIT_GUARD_NOTE,
    PRIMARY_DOMESTIC_PLATFORMS,
    EXTENDED_DOMESTIC_PLATFORMS,
    DOMESTIC_PLATFORM_ORDER,
    OPTIONAL_CREATOR_PLATFORMS,
    PODCAST_RSS_PLATFORMS,
    SERVER_API_PLATFORMS,
    STATIC_CREATOR_ORIGINS,
    PLATFORM_LABELS,
    CREATOR_ORIGINS_BY_PLATFORM,
    CREATOR_ORIGIN_LIST_BY_PLATFORM,
    ALLOWED_CREATOR_ORIGINS,
    resolveEffectiveTargetChannel,
    countChars,
    sliceChars,
    formatScheduledDateTime,
    createChunkFlowController,
    streamResponseInBase64Chunks,
  } = adapters;

  const BUILTIN_WORKBENCH_ORIGINS = Object.freeze([
    "http://127.0.0.1:4317",
    "http://localhost:4317",
    "https://video.wangjinkun333.me",
  ]);

  const SESSION_STORAGE_KEY = "frameCnPublisherRecentDispatches";
  const SESSION_RUNTIME_KEY = "frameCnPublisherRuntimeSession";
  const RUNTIME_LOCAL_STORAGE_KEY = "frameCnPublisherRuntimeState";
  const AUTHORIZED_ORIGINS_STORAGE_KEY = "authorizedOrigins";
  const AUTHORIZED_CREATOR_ORIGINS_STORAGE_KEY = "authorizedCreatorOrigins";

  const BRIDGE_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
  const VIDEO_TICKET_PATH_RE = /^\/api\/agent\/v1\/social-publish\/tickets\/([A-Za-z0-9_-]{32,256})\/video$/;
  const POSTER_TICKET_PATH_RE = /^\/api\/agent\/v1\/social-publish\/tickets\/([A-Za-z0-9_-]{32,256})\/poster$/;
  const ASSET_TICKET_PATH_RE = /^\/api\/agent\/v1\/social-publish\/tickets\/([A-Za-z0-9_-]{32,256})\/asset$/;
  const DISPATCH_TICKET_PATH_RE = /^\/api\/agent\/v1\/social-publish\/tickets\/([A-Za-z0-9_-]{32,256})\/dispatch$/;
  const RECEIPTS_TICKET_PATH_RE = /^\/api\/agent\/v1\/social-publish\/tickets\/([A-Za-z0-9_-]{32,256})\/receipts$/;
  const VIDEO_CONTENT_TYPE_RE = /^video\/[a-z0-9.+-]+$/i;
  const AUDIO_CONTENT_TYPE_RE = /^audio\/[a-z0-9.+-]+$/i;
  const IMAGE_CONTENT_TYPE_RE = /^image\/[a-z0-9.+-]+$/i;
  const GENERIC_MIME_TYPE_RE = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i;
  const DOC_AND_TEXT_CONTENT_TYPES = Object.freeze(
    new Set([
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/pdf",
      "text/markdown",
      "text/plain",
      "text/lrc",
      "text/x-lrc",
      "application/lrc",
      "application/x-lrc",
    ]),
  );

  const MAX_RECENT_DISPATCHES = 10;
  const MAX_DISPATCH_TARGETS = 25;
  const MAX_DISPATCH_ASSETS = 80;
  const MAX_ASSET_ORDINAL = 128;
  const MAX_TARGET_ASSET_KEYS = 80;
  const MAX_ALTERNATE_TITLES = 5;
  const MAX_ARTICLE_RICH_SEGMENTS = 160;
  const MAX_DISPATCH_TTL_MS = 20 * 60 * 1000;
  const MAX_LARGE_DISPATCH_TTL_MS = 65 * 60 * 1000;
  const MAX_CACHED_VIDEO_BYTES = 128 * 1024 * 1024;
  const MAX_CACHED_DISPATCH_VIDEOS = 2;
  const DEFAULT_CONFIRM_TIMEOUT_MS = 2 * 60 * 1000;
  const CONFIRM_ALARM_PREFIX = "confirm-timeout:";
  const DEFAULT_DISPATCH_FETCH_TIMEOUT_MS = 8000;
  const DEFAULT_MAX_CONCURRENT_MEDIA_STREAMS = 2;
  const DEFAULT_RECONNECT_GRACE_MS = 15000;
  const DEFAULT_MAX_RECONNECTS = 2;
  const MAX_PROGRESS_NOTE_CHARS = 480;

  const TERMINAL_TARGET_STATUSES = Object.freeze(new Set(["prefilled", "submitted", "failed"]));
  const VALID_ASSET_ROLES = Object.freeze(
    new Set([
      "video",
      "poster",
      "cover_image",
      "image_item",
      "doc_file",
      "audio_master",
      "audio_inst",
      "audio_instrumental",
      "lyrics_lrc",
      "inline_image",
    ]),
  );
  const OPTIONAL_PLATFORM_SET = Object.freeze(new Set(OPTIONAL_CREATOR_PLATFORMS));

  const CAPABILITIES = Object.freeze([
    "douyin",
    "weixin_channels",
    "xiaohongshu",
    "bilibili",
    "kuaishou",
    "toutiao",
    "ixigua",
    "baijiahao",
    "penguin",
    "dayu",
    "taobao_guanghe",
    "alipay_life",
    "weibo",
    "zhihu",
    "baidu_wenku",
    "tme_podcast",
    "tomato_audio",
    "wechat_mp_podcast_audio",
    "tencent_musician",
    "netease_creator",
    "douyin_musician",
    "modality_video",
    "modality_article",
    "modality_image_set",
    "modality_podcast_episode",
    "modality_music_release",
    "docx_file_import",
    "markdown_article_prefill",
    "rich_text_article_l2_l1",
    "article_shadow_image_tray",
    "alternate_titles_ab",
    "ordered_image_set_prefill",
    "target_asset_subset_fanout",
    "podcast_closed_web_prefill",
    "musician_four_slot_prefill",
    "prefill_review",
    "auto_submit",
    "chunked_media_stream_4mib",
    "sliding_window_backpressure",
    "dynamic_self_hosted_origin",
    "optional_creator_permissions",
    "generic_asset_tickets",
    "bridge_token",
    "server_authoritative_dispatch",
    "extension_auto_submit_confirm",
  ]);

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
    if (BUILTIN_WORKBENCH_ORIGINS.includes(origin)) {
      return { kind: "builtin", origin, matchPattern: `${origin}/*` };
    }
    // 禁止 hostOnly 降级通配：所有非内置工作台（含本机其他端口）都必须保留精确 origin（含端口）
    return {
      kind: "custom",
      origin,
      matchPattern: `${origin}/*`,
    };
  }

  function encodeOriginHex(origin) {
    const str = String(origin || "");
    let hex = "";
    for (let i = 0; i < str.length; i++) {
      hex += str.charCodeAt(i).toString(16).padStart(4, "0");
    }
    return hex;
  }

  function scriptIdForOrigin(origin) {
    // 使用完整 origin 的 UTF-16 定长十六进制编码，确保 https://a-b.example 与 https://a.b.example 绝不碰撞
    return `frame-cn-bridge-${encodeOriginHex(origin)}`;
  }

  function creatorScriptIdForOrigin(origin) {
    // 独立创作者后台动态脚本命名空间，严禁与工作台 content-frame.js 混用
    return `frame-cn-creator-${encodeOriginHex(origin)}`;
  }

  function getOptionalCreatorOriginsForPlatforms(platforms) {
    const list = Array.isArray(platforms) && platforms.length > 0
      ? platforms
      : OPTIONAL_CREATOR_PLATFORMS;
    const origins = [];
    const seen = new Set();
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      if (SERVER_API_PLATFORMS.has(p)) continue;
      const pOrigins = CREATOR_ORIGIN_LIST_BY_PLATFORM[p];
      if (!Array.isArray(pOrigins)) continue;
      for (let j = 0; j < pOrigins.length; j++) {
        const origin = pOrigins[j];
        if (STATIC_CREATOR_ORIGINS.includes(origin)) continue;
        if (!seen.has(origin)) {
          seen.add(origin);
          origins.push(origin);
        }
      }
    }
    return origins;
  }

  async function computeTicketDigest(ticket) {
    const raw = String(ticket || "");
    if (!raw) return "";
    const subtle = root.crypto && root.crypto.subtle;
    if (subtle && typeof subtle.digest === "function" && typeof TextEncoder === "function") {
      try {
        const encoded = new TextEncoder().encode(raw);
        const hashBuf = await subtle.digest("SHA-256", encoded);
        const bytes = new Uint8Array(hashBuf);
        let hex = "";
        for (let i = 0; i < bytes.length; i++) {
          hex += bytes[i].toString(16).padStart(2, "0");
        }
        return `sha256:${hex}`;
      } catch (_err) {
        // 降级到轻量确定性摘要（仅用于重放同票据比对，绝不替代服务端鉴权）
      }
    }
    // 64-bit 双路 FNV-1a 降级摘要
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < raw.length; i++) {
      const c = raw.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (c + i), 0x01000193) >>> 0;
    }
    return `fnv:${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
  }

  function resolveSenderOrigin(sender) {
    if (!isPlainObject(sender)) return null;
    return (
      extractHttpOrigin(sender.origin)
      || extractHttpOrigin(sender.url)
      || (isPlainObject(sender.tab) ? extractHttpOrigin(sender.tab.url) : null)
    );
  }

  function isExtensionConfirmSender(sender, chromeApi) {
    if (!isPlainObject(sender)) return false;
    const rawOrigin = typeof sender.origin === "string" ? sender.origin : "";
    const rawUrl = typeof sender.url === "string"
      ? sender.url
      : (isPlainObject(sender.tab) && typeof sender.tab.url === "string" ? sender.tab.url : "");
    if (!rawUrl) return false;
    if (rawOrigin.startsWith("http://") || rawOrigin.startsWith("https://")) return false;
    if (chromeApi && chromeApi.runtime && typeof chromeApi.runtime.getURL === "function") {
      const expectedPrefix = chromeApi.runtime.getURL("confirm.html");
      if (rawUrl.startsWith(expectedPrefix)) {
        return true;
      }
      return false;
    }
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "chrome-extension:" && parsed.protocol !== "moz-extension:") {
        return false;
      }
      return parsed.pathname === "/confirm.html";
    } catch (_err) {
      return false;
    }
  }

  function isExtensionPopupSender(sender) {
    if (!isPlainObject(sender)) return false;
    if (sender.tab) return false;
    const rawOrigin = typeof sender.origin === "string" ? sender.origin : "";
    if (rawOrigin.startsWith("http://") || rawOrigin.startsWith("https://")) return false;
    return true;
  }

  /**
   * 严格同源媒体地址校验：防止任意页面借扩展后台特权读取跨源/内网资源（防 SSRF）。
   */
  function resolveSameOriginMediaUrl(rawUrl, expectedOrigin, options) {
    const allowEmpty = Boolean(options && options.allowEmpty);
    if (allowEmpty && (rawUrl === "" || rawUrl === null || rawUrl === undefined)) {
      return { ok: true, href: "", pathname: "" };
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
    return {
      ok: true,
      href: parsed.href,
      pathname: parsed.pathname,
      search: parsed.search,
      hash: parsed.hash,
    };
  }

  /**
   * 严格票据路径校验：仅允许 /api/agent/v1/social-publish/tickets/<32..256位票据>/(video|poster|asset|dispatch|receipts)。
   */
  function resolveTicketMediaUrl(rawUrl, expectedOrigin, kind, options) {
    const allowEmpty = Boolean(options && options.allowEmpty);
    const sameOrigin = resolveSameOriginMediaUrl(rawUrl, expectedOrigin, { allowEmpty });
    if (!sameOrigin.ok) return sameOrigin;
    if (allowEmpty && !sameOrigin.href) {
      return { ok: true, href: "", pathname: "", ticket: "" };
    }
    if (sameOrigin.search || sameOrigin.hash) {
      return { ok: false, error: "媒体票据路径不允许附加查询参数或片段。" };
    }
    let regexes;
    if (kind === "dispatch") {
      regexes = [DISPATCH_TICKET_PATH_RE];
    } else if (kind === "receipts") {
      regexes = [RECEIPTS_TICKET_PATH_RE];
    } else if (kind === "poster") {
      regexes = [POSTER_TICKET_PATH_RE, ASSET_TICKET_PATH_RE];
    } else if (kind === "asset") {
      regexes = [ASSET_TICKET_PATH_RE, VIDEO_TICKET_PATH_RE, POSTER_TICKET_PATH_RE];
    } else {
      regexes = [VIDEO_TICKET_PATH_RE, ASSET_TICKET_PATH_RE];
    }

    let match = null;
    for (let i = 0; i < regexes.length; i++) {
      match = sameOrigin.pathname.match(regexes[i]);
      if (match) break;
    }
    if (!match) {
      return {
        ok: false,
        error: `拒绝非标准票据路径：${sameOrigin.pathname}`,
      };
    }
    return {
      ok: true,
      href: sameOrigin.href,
      pathname: sameOrigin.pathname,
      ticket: match[1],
    };
  }

  /**
   * 严格校验创作者上传地址：必须为 HTTPS 且精确匹配对应平台的官方创作者后台多子域白名单。
   */
  function validateCreatorUploadUrl(platform, rawCreatorUrl) {
    const allowedOrigins = CREATOR_ORIGIN_LIST_BY_PLATFORM[platform];
    if (!Array.isArray(allowedOrigins) || allowedOrigins.length === 0) {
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
    if (!ALLOWED_CREATOR_ORIGINS.includes(parsed.origin) || !allowedOrigins.includes(parsed.origin)) {
      return {
        ok: false,
        error: `拒绝非官方白名单创作者地址：${parsed.origin}（期望 ${allowedOrigins.join(" / ")}）。`,
      };
    }
    return { ok: true, href: parsed.href, origin: parsed.origin };
  }

  /**
   * 校验来自页面的初始分发信封（提取 dispatchId、bridgeToken、dispatchTicketUrl / videoUrl，不信任页面附带的模式/文案/目标）。
   */
  function validatePageDispatchEnvelope(message, sender) {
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

    const bridgeToken = isPlainObject(message) && typeof message.bridgeToken === "string"
      ? message.bridgeToken
      : "";
    if (!BRIDGE_TOKEN_RE.test(bridgeToken)) {
      return { ok: false, error: "缺少有效的 bridgeToken（需为 16–128 位字母、数字、下划线或连字符）。" };
    }

    const payload = isPlainObject(message) ? message.payload : null;
    if (!isPlainObject(payload)) {
      return { ok: false, error: "分发请求负载格式无效。" };
    }

    const dispatchId = typeof payload.dispatchId === "string" ? payload.dispatchId.trim() : "";
    if (!dispatchId) {
      return { ok: false, error: "缺少有效的 dispatchId。" };
    }

    const dispatchTicketCheck = resolveTicketMediaUrl(payload.dispatchTicketUrl, senderOrigin, "dispatch", {
      allowEmpty: true,
    });
    if (!dispatchTicketCheck.ok) {
      return { ok: false, error: `dispatchTicketUrl 校验失败：${dispatchTicketCheck.error}` };
    }

    const receiptsTicketCheck = resolveTicketMediaUrl(payload.receiptsTicketUrl, senderOrigin, "receipts", {
      allowEmpty: true,
    });
    if (!receiptsTicketCheck.ok) {
      return { ok: false, error: `receiptsTicketUrl 校验失败：${receiptsTicketCheck.error}` };
    }

    const videoCheck = resolveTicketMediaUrl(payload.videoUrl, senderOrigin, "video", {
      allowEmpty: Boolean(dispatchTicketCheck.href),
    });
    if (!videoCheck.ok) {
      return { ok: false, error: `videoUrl 校验失败：${videoCheck.error}` };
    }

    return {
      ok: true,
      envelope: {
        dispatchId,
        bridgeToken,
        frameTabId: sender.tab.id,
        frameOrigin: senderOrigin,
        videoUrl: videoCheck.href,
        videoTicket: videoCheck.ticket,
        dispatchTicketUrl: dispatchTicketCheck.href,
        dispatchTicket: dispatchTicketCheck.ticket || videoCheck.ticket,
        receiptsTicketUrl: receiptsTicketCheck.href,
      },
    };
  }

  /**
   * 校验并规范化服务端权威返回体 `{ dispatch: SocialPublishDispatch }`：
   * 完全忽略页面传入的 mode / scheduledPublishAt / targets / 文案 / 封面，只信任服务端校验结果。
   */
  function validateAuthoritativeServerDispatch(serverDispatch, envelope, options) {
    const maxVideoBytes =
      options && typeof options.maxVideoBytes === "number" && options.maxVideoBytes > 0
        ? Math.floor(options.maxVideoBytes)
        : MAX_VIDEO_STREAM_BYTES;
    const maxPosterBytes =
      options && typeof options.maxPosterBytes === "number" && options.maxPosterBytes > 0
        ? Math.floor(options.maxPosterBytes)
        : MAX_POSTER_STREAM_BYTES;
    const nowMs = options && typeof options.nowMs === "number" ? options.nowMs : Date.now();

    if (!isPlainObject(serverDispatch)) {
      return { ok: false, error: "服务端权威分发响应缺少有效 dispatch 对象。" };
    }
    if (serverDispatch.dispatchId !== envelope.dispatchId) {
      return { ok: false, error: "服务端分发单 dispatchId 与页面请求不一致，已拒绝执行。" };
    }

    const modality =
      serverDispatch.modality === undefined || serverDispatch.modality === null
        ? "video"
        : serverDispatch.modality;
    if (
      modality !== "video"
      && modality !== "article"
      && modality !== "image_set"
      && modality !== "podcast_episode"
      && modality !== "music_release"
    ) {
      return { ok: false, error: `服务端返回了当前扩展版本尚未支持的内容体裁：${String(modality)}` };
    }
    const isArticleModality = modality === "article";
    const isImageSetModality = modality === "image_set";
    const isPodcastModality = modality === "podcast_episode";
    const isMusicModality = modality === "music_release";
    const isAudioModality = isPodcastModality || isMusicModality;
    const isNonVideoModality = isArticleModality || isImageSetModality || isAudioModality;

    const serverDispatchTicketCheck = resolveTicketMediaUrl(
      serverDispatch.dispatchTicketUrl,
      envelope.frameOrigin,
      "dispatch",
      { allowEmpty: true },
    );
    if (!serverDispatchTicketCheck.ok) {
      return { ok: false, error: `服务端 dispatchTicketUrl 校验失败：${serverDispatchTicketCheck.error}` };
    }
    if (
      envelope.dispatchTicketUrl
      && serverDispatchTicketCheck.href
      && serverDispatchTicketCheck.href !== envelope.dispatchTicketUrl
    ) {
      return { ok: false, error: "服务端 dispatchTicketUrl 与页面请求不一致，已拒绝执行。" };
    }

    const serverReceiptsTicketCheck = resolveTicketMediaUrl(
      serverDispatch.receiptsTicketUrl,
      envelope.frameOrigin,
      "receipts",
      { allowEmpty: true },
    );
    if (!serverReceiptsTicketCheck.ok) {
      return { ok: false, error: `服务端 receiptsTicketUrl 校验失败：${serverReceiptsTicketCheck.error}` };
    }

    const serverVideoCheck = resolveTicketMediaUrl(serverDispatch.videoUrl, envelope.frameOrigin, "video", {
      allowEmpty: isNonVideoModality,
    });
    if (!serverVideoCheck.ok) {
      return { ok: false, error: `服务端 videoUrl 校验失败：${serverVideoCheck.error}` };
    }
    if (
      envelope.videoUrl
      && (serverVideoCheck.href !== envelope.videoUrl || serverVideoCheck.ticket !== envelope.videoTicket)
    ) {
      return { ok: false, error: "服务端 videoUrl 与页面票据地址不一致，已拒绝执行。" };
    }
    if (isNonVideoModality && !serverVideoCheck.href && !serverDispatchTicketCheck.href && !envelope.dispatchTicketUrl) {
      return { ok: false, error: `${modality} 体裁分发单缺少有效的 dispatchTicketUrl。` };
    }

    if (serverDispatch.mode !== "prefill_review" && serverDispatch.mode !== "auto_submit") {
      return { ok: false, error: "服务端返回了不支持的分发模式（仅支持 prefill_review 或 auto_submit）。" };
    }

    if (
      serverDispatch.scheduledPublishAt !== null
      && (
        typeof serverDispatch.scheduledPublishAt !== "string"
        || !Number.isFinite(Date.parse(serverDispatch.scheduledPublishAt))
      )
    ) {
      return { ok: false, error: "服务端 scheduledPublishAt 必须为 null 或有效 ISO 时间字符串。" };
    }

    const videoFileName = typeof serverDispatch.videoFileName === "string" && serverDispatch.videoFileName.trim()
      ? serverDispatch.videoFileName.trim()
      : (isArticleModality
        ? "frame-article.docx"
        : (isImageSetModality
          ? "frame-image-set.png"
          : (isPodcastModality ? "frame-podcast.mp3" : (isMusicModality ? "frame-master.wav" : "frame-export.mp4"))));
    const rawDispatchMime = typeof serverDispatch.mimeType === "string" ? serverDispatch.mimeType.trim() : "";
    const lowerDispatchMime = rawDispatchMime.toLowerCase();
    const mimeValid = isArticleModality
      ? (DOC_AND_TEXT_CONTENT_TYPES.has(lowerDispatchMime) || VIDEO_CONTENT_TYPE_RE.test(rawDispatchMime))
      : (isImageSetModality
        ? IMAGE_CONTENT_TYPE_RE.test(rawDispatchMime)
        : (isAudioModality
          ? AUDIO_CONTENT_TYPE_RE.test(rawDispatchMime)
          : VIDEO_CONTENT_TYPE_RE.test(rawDispatchMime)));
    const mimeType = mimeValid ? rawDispatchMime : null;
    if (!mimeType) {
      return {
        ok: false,
        error: isArticleModality
          ? "服务端长文 mimeType 无效（仅允许 .docx / .pdf / text/markdown / text/plain）。"
          : (isImageSetModality
            ? "服务端套图 mimeType 无效（必须为 image/*）。"
            : (isAudioModality
              ? "服务端音频/母带 mimeType 无效（必须为 audio/*）。"
              : "服务端成片 mimeType 无效（必须为 video/*）。")),
      };
    }

    const sizeBytes =
      typeof serverDispatch.sizeBytes === "number"
      && Number.isFinite(serverDispatch.sizeBytes)
      && serverDispatch.sizeBytes > 0
        ? Math.floor(serverDispatch.sizeBytes)
        : 0;
    if (sizeBytes <= 0) {
      return { ok: false, error: "服务端成片 sizeBytes 必须为正整数。" };
    }
    if (sizeBytes > maxVideoBytes) {
      return { ok: false, error: `成片体积（${sizeBytes} 字节）超过扩展安全上限（${maxVideoBytes} 字节）。` };
    }

    if (typeof serverDispatch.ticketExpiresAt !== "string" || !serverDispatch.ticketExpiresAt.trim()) {
      return { ok: false, error: "服务端分发单缺少必填字段 ticketExpiresAt。" };
    }
    const parsedServerExpiresMs = Date.parse(serverDispatch.ticketExpiresAt);
    if (!Number.isFinite(parsedServerExpiresMs)) {
      return { ok: false, error: "服务端 ticketExpiresAt 时间格式无效。" };
    }
    const hardCapMs =
      nowMs + (sizeBytes > MAX_CACHED_VIDEO_BYTES ? MAX_LARGE_DISPATCH_TTL_MS : MAX_DISPATCH_TTL_MS);
    const expiresAtMs = Math.min(parsedServerExpiresMs, hardCapMs);
    if (expiresAtMs <= nowMs) {
      return { ok: false, error: "该分发单票据已过期，请重新生成分发单。" };
    }

    const normalizedAssets = [];
    if (serverDispatch.assets !== undefined) {
      if (!Array.isArray(serverDispatch.assets) || serverDispatch.assets.length > MAX_DISPATCH_ASSETS) {
        return { ok: false, error: `服务端 assets 列表格式无效或超出 ${MAX_DISPATCH_ASSETS} 项上限。` };
      }
      const seenAssetKeys = new Set();
      for (let i = 0; i < serverDispatch.assets.length; i++) {
        const asset = serverDispatch.assets[i];
        if (!isPlainObject(asset)) {
          return { ok: false, error: `服务端 assets[${i}] 格式无效。` };
        }
        const assetKey = typeof asset.assetKey === "string" ? asset.assetKey.trim() : "";
        if (!assetKey || seenAssetKeys.has(assetKey)) {
          return { ok: false, error: `服务端 assets[${i}].assetKey 缺失或重复。` };
        }
        seenAssetKeys.add(assetKey);

        const role = typeof asset.role === "string" ? asset.role.trim() : "";
        if (!VALID_ASSET_ROLES.has(role)) {
          return { ok: false, error: `服务端 assets[${i}].role 不受支持：${String(asset.role)}` };
        }
        const ordinal =
          typeof asset.ordinal === "number"
          && Number.isSafeInteger(asset.ordinal)
          && asset.ordinal >= 0
          && asset.ordinal <= MAX_ASSET_ORDINAL
            ? asset.ordinal
            : -1;
        if (ordinal < 0) {
          return { ok: false, error: `服务端 assets[${i}].ordinal 无效。` };
        }
        const assetUrlCheck = resolveTicketMediaUrl(asset.url, envelope.frameOrigin, "asset", { allowEmpty: false });
        if (!assetUrlCheck.ok) {
          return { ok: false, error: `服务端 assets[${i}].url 校验失败：${assetUrlCheck.error}` };
        }
        const assetFileName = typeof asset.fileName === "string" && asset.fileName.trim()
          ? asset.fileName.trim()
          : `${assetKey.replace(/[^A-Za-z0-9_.-]/g, "_")}`;
        const assetMime = typeof asset.mimeType === "string" ? asset.mimeType.trim() : "";
        if (!GENERIC_MIME_TYPE_RE.test(assetMime)) {
          return { ok: false, error: `服务端 assets[${i}].mimeType 无效。` };
        }
        if (role === "video" && !VIDEO_CONTENT_TYPE_RE.test(assetMime)) {
          return { ok: false, error: `服务端视频资产 assets[${i}].mimeType 必须为 video/*。` };
        }
        const isAudioRole = role === "audio_master" || role === "audio_inst" || role === "audio_instrumental";
        if (isAudioRole && !AUDIO_CONTENT_TYPE_RE.test(assetMime)) {
          return { ok: false, error: `服务端音频资产 assets[${i}].mimeType 必须为 audio/*。` };
        }
        const isImageRole = role === "poster" || role === "cover_image" || role === "image_item" || role === "inline_image";
        if (isImageRole && !IMAGE_CONTENT_TYPE_RE.test(assetMime)) {
          return { ok: false, error: `服务端图片资产 assets[${i}].mimeType 必须为 image/*。` };
        }
        if ((role === "doc_file" || role === "lyrics_lrc") && !DOC_AND_TEXT_CONTENT_TYPES.has(assetMime.toLowerCase())) {
          return {
            ok: false,
            error: `服务端文档/文本资产 assets[${i}].mimeType 不在安全白名单内：${assetMime}`,
          };
        }
        const assetSize =
          typeof asset.sizeBytes === "number" && Number.isFinite(asset.sizeBytes) && asset.sizeBytes > 0
            ? Math.floor(asset.sizeBytes)
            : 0;
        const capBytes = isImageRole ? maxPosterBytes : maxVideoBytes;
        if (assetSize <= 0 || assetSize > capBytes) {
          return { ok: false, error: `服务端 assets[${i}].sizeBytes 超出安全范围。` };
        }

        normalizedAssets.push({
          assetKey,
          role,
          ordinal,
          url: assetUrlCheck.href,
          ticket: assetUrlCheck.ticket,
          fileName: assetFileName,
          mimeType: assetMime,
          sizeBytes: assetSize,
          caption: typeof asset.caption === "string" ? asset.caption : null,
        });
      }
    }

    if (
      !Array.isArray(serverDispatch.targets)
      || serverDispatch.targets.length === 0
      || serverDispatch.targets.length > MAX_DISPATCH_TARGETS
    ) {
      return { ok: false, error: `服务端目标平台列表 targets 必须包含 1–${MAX_DISPATCH_TARGETS} 个平台。` };
    }

    const seenPlatforms = new Set();
    const normalizedTargets = [];
    for (let i = 0; i < serverDispatch.targets.length; i++) {
      const item = serverDispatch.targets[i];
      if (!isPlainObject(item)) {
        return { ok: false, error: `服务端 targets[${i}] 格式无效。` };
      }
      const platform = item.platform;
      if (typeof platform !== "string" || !Object.prototype.hasOwnProperty.call(CREATOR_ORIGIN_LIST_BY_PLATFORM, platform)) {
        return { ok: false, error: `不支持的目标平台标识：${String(platform)}` };
      }
      if (seenPlatforms.has(platform)) {
        return { ok: false, error: `服务端目标平台 ${String(platform)} 重复出现。` };
      }
      seenPlatforms.add(platform);

      // Stage 2–4 渠道严格隔离：仅处理 channel === "browser_extension" 的目标！
      // 对 channel === "server_api"（如公众号长文/小绿书）及 channel === "podcast_rss"（如小宇宙/喜马拉雅/小红书播客/微博播客 RSS 同步）严格跳过，
      // 绝不打开标签页，也绝不请求其 optional_host_permissions！
      const effectiveChannel = resolveEffectiveTargetChannel(platform, modality, item.channel);
      if (effectiveChannel !== "browser_extension") {
        continue;
      }

      const creatorCheck = validateCreatorUploadUrl(platform, item.creatorUploadUrl);
      if (!creatorCheck.ok) {
        return { ok: false, error: creatorCheck.error };
      }

      const posterCheck = resolveTicketMediaUrl(item.posterUrl, envelope.frameOrigin, "poster", {
        allowEmpty: true,
      });
      if (!posterCheck.ok) {
        return { ok: false, error: `posterUrl 校验失败（${platform}）：${posterCheck.error}` };
      }

      if (typeof item.declareOriginal !== "boolean") {
        return { ok: false, error: `服务端 targets[${i}].declareOriginal 必须为布尔值。` };
      }

      // F04：保留服务端已返回的终态（prefilled / submitted / failed），禁止重置回 pending
      const serverTargetStatus =
        typeof item.status === "string" && TERMINAL_TARGET_STATUSES.has(item.status)
          ? item.status
          : "pending";

      const resolvedArticleMarkdown =
        typeof item.articleMarkdown === "string"
          ? item.articleMarkdown
          : (isPlainObject(item.extra) && typeof item.extra.articleMarkdown === "string"
            ? item.extra.articleMarkdown
            : null);

      let normalizedTargetAssetKeys = undefined;
      if (item.targetAssetKeys !== undefined) {
        if (
          !Array.isArray(item.targetAssetKeys)
          || (!isArticleModality && item.targetAssetKeys.length === 0)
          || item.targetAssetKeys.length > MAX_TARGET_ASSET_KEYS
        ) {
          return {
            ok: false,
            error: `服务端 targets[${i}].targetAssetKeys 必须为 ${isArticleModality ? "0" : "1"}–${MAX_TARGET_ASSET_KEYS} 项资产键数组。`,
          };
        }
        const knownKeys = new Set(normalizedAssets.map((a) => a.assetKey));
        const seenTargetKeys = new Set();
        normalizedTargetAssetKeys = [];
        for (let k = 0; k < item.targetAssetKeys.length; k++) {
          const rawKey = item.targetAssetKeys[k];
          const cleanKey = typeof rawKey === "string" ? rawKey.trim() : "";
          if (!cleanKey || seenTargetKeys.has(cleanKey)) {
            return { ok: false, error: `服务端 targets[${i}].targetAssetKeys[${k}] 缺失或重复。` };
          }
          if (knownKeys.size > 0 && !knownKeys.has(cleanKey)) {
            return { ok: false, error: `服务端 targets[${i}].targetAssetKeys 引用了未知资产键：${cleanKey}` };
          }
          seenTargetKeys.add(cleanKey);
          normalizedTargetAssetKeys.push(cleanKey);
        }
      }

      let normalizedAlternateTitles = undefined;
      if (item.alternateTitles !== undefined) {
        if (!Array.isArray(item.alternateTitles) || item.alternateTitles.length > MAX_ALTERNATE_TITLES) {
          return { ok: false, error: `服务端 targets[${i}].alternateTitles 超出 ${MAX_ALTERNATE_TITLES} 条上限。` };
        }
        normalizedAlternateTitles = [];
        for (let aIdx = 0; aIdx < item.alternateTitles.length; aIdx++) {
          const rawAlt = item.alternateTitles[aIdx];
          if (typeof rawAlt !== "string" || /[\r\n]/.test(rawAlt)) {
            return { ok: false, error: `服务端 targets[${i}].alternateTitles[${aIdx}] 格式无效或含换行符。` };
          }
          const cleanAlt = sliceChars(rawAlt.trim(), 120);
          if (cleanAlt) {
            normalizedAlternateTitles.push(cleanAlt);
          }
        }
      }

      let normalizedArticleRich = undefined;
      if (item.articleRich !== undefined && item.articleRich !== null) {
        if (!isPlainObject(item.articleRich)) {
          return { ok: false, error: `服务端 targets[${i}].articleRich 格式无效。` };
        }
        const ar = item.articleRich;
        if (typeof ar.fullHtml !== "string" || ar.fullHtml.length === 0 || ar.fullHtml.length > 300000) {
          return { ok: false, error: `服务端 targets[${i}].articleRich.fullHtml 无效或超出长度上限。` };
        }
        if (typeof ar.plainText !== "string" || ar.plainText.length > 200000) {
          return { ok: false, error: `服务端 targets[${i}].articleRich.plainText 无效或超出长度上限。` };
        }
        if (
          ar.summaryLead !== null
          && ar.summaryLead !== undefined
          && (typeof ar.summaryLead !== "string" || ar.summaryLead.length > 1000)
        ) {
          return { ok: false, error: `服务端 targets[${i}].articleRich.summaryLead 无效。` };
        }
        if (
          !Array.isArray(ar.segments)
          || ar.segments.length === 0
          || ar.segments.length > MAX_ARTICLE_RICH_SEGMENTS
        ) {
          return { ok: false, error: `服务端 targets[${i}].articleRich.segments 必须为 1–${MAX_ARTICLE_RICH_SEGMENTS} 项切片数组。` };
        }
        const normSegments = [];
        for (let sIdx = 0; sIdx < ar.segments.length; sIdx++) {
          const seg = ar.segments[sIdx];
          if (!isPlainObject(seg)) {
            return { ok: false, error: `服务端 targets[${i}].articleRich.segments[${sIdx}] 格式无效。` };
          }
          if (seg.kind === "html") {
            if (typeof seg.html !== "string" || seg.html.length === 0 || seg.html.length > 200000) {
              return { ok: false, error: `服务端 targets[${i}].articleRich.segments[${sIdx}].html 无效。` };
            }
            normSegments.push({
              kind: "html",
              html: seg.html,
              plainText: typeof seg.plainText === "string" ? sliceChars(seg.plainText, 200000) : "",
            });
          } else if (seg.kind === "image") {
            const slotKey = typeof seg.slotKey === "string" ? seg.slotKey.trim() : "";
            const segAssetKey = typeof seg.assetKey === "string" ? seg.assetKey.trim() : "";
            const segOrd = typeof seg.ordinal === "number" && Number.isSafeInteger(seg.ordinal) && seg.ordinal >= 0 ? seg.ordinal : -1;
            if (!slotKey || !segAssetKey || segOrd < 0) {
              return { ok: false, error: `服务端 targets[${i}].articleRich.segments[${sIdx}] 图片切片字段无效。` };
            }
            normSegments.push({
              kind: "image",
              slotKey,
              assetKey: segAssetKey,
              ordinal: segOrd,
              caption: typeof seg.caption === "string" ? sliceChars(seg.caption, 500) : null,
              alt: typeof seg.alt === "string" ? sliceChars(seg.alt, 300) : null,
            });
          } else {
            return { ok: false, error: `服务端 targets[${i}].articleRich.segments[${sIdx}].kind 不受支持。` };
          }
        }
        const sc = isPlainObject(ar.sanitizedCounts) ? ar.sanitizedCounts : {};
        normalizedArticleRich = {
          fullHtml: ar.fullHtml,
          plainText: ar.plainText,
          summaryLead: typeof ar.summaryLead === "string" ? ar.summaryLead : null,
          segments: normSegments,
          sanitizedCounts: {
            externalLinks: Math.max(0, Math.floor(Number(sc.externalLinks) || 0)),
            bareUrls: Math.max(0, Math.floor(Number(sc.bareUrls) || 0)),
            leadGenPhrases: Math.max(0, Math.floor(Number(sc.leadGenPhrases) || 0)),
          },
        };
      }

      const normalizedImageCaptions = Array.isArray(item.imageCaptions)
        ? item.imageCaptions.slice(0, MAX_TARGET_ASSET_KEYS).map((cap) => (typeof cap === "string" ? cap : ""))
        : undefined;

      let normalizedMusicMetadata = undefined;
      if (isPlainObject(item.musicMetadata)) {
        const mm = item.musicMetadata;
        normalizedMusicMetadata = {
          ...(typeof mm.lyricist === "string" ? { lyricist: sliceChars(mm.lyricist.trim(), 80) } : {}),
          ...(typeof mm.composer === "string" ? { composer: sliceChars(mm.composer.trim(), 80) } : {}),
          ...(typeof mm.arranger === "string" ? { arranger: sliceChars(mm.arranger.trim(), 80) } : {}),
          ...(typeof mm.singer === "string" ? { singer: sliceChars(mm.singer.trim(), 80) } : {}),
          ...(typeof mm.genre === "string" ? { genre: sliceChars(mm.genre.trim(), 40) } : {}),
          ...(typeof mm.isInstrumental === "boolean" ? { isInstrumental: mm.isInstrumental } : {}),
          ...(typeof mm.isAiGenerated === "boolean" ? { isAiGenerated: mm.isAiGenerated } : {}),
          ...(typeof mm.lyricsText === "string" ? { lyricsText: sliceChars(mm.lyricsText, 20000) } : {}),
        };
      }

      normalizedTargets.push({
        platform,
        channel: "browser_extension",
        creatorUploadUrl: creatorCheck.href,
        title: typeof item.title === "string" ? item.title : "",
        description: typeof item.description === "string" ? item.description : "",
        tags: Array.isArray(item.tags) ? item.tags.filter((t) => typeof t === "string") : [],
        declareOriginal: item.declareOriginal,
        bilibiliTid: typeof item.bilibiliTid === "number" ? item.bilibiliTid : null,
        posterUrl: posterCheck.href,
        ...(typeof item.customPoster === "boolean" ? { customPoster: item.customPoster } : {}),
        ...(typeof item.videoWidth === "number" && item.videoWidth > 0 ? { videoWidth: item.videoWidth } : {}),
        ...(typeof item.videoHeight === "number" && item.videoHeight > 0 ? { videoHeight: item.videoHeight } : {}),
        ...(typeof resolvedArticleMarkdown === "string" ? { articleMarkdown: resolvedArticleMarkdown } : {}),
        ...(typeof item.doubleHashTag === "boolean" ? { doubleHashTag: item.doubleHashTag } : {}),
        ...(normalizedTargetAssetKeys !== undefined ? { targetAssetKeys: normalizedTargetAssetKeys } : {}),
        ...(normalizedAlternateTitles !== undefined ? { alternateTitles: normalizedAlternateTitles } : {}),
        ...(normalizedArticleRich !== undefined ? { articleRich: normalizedArticleRich } : {}),
        ...(normalizedImageCaptions ? { imageCaptions: normalizedImageCaptions } : {}),
        ...(normalizedMusicMetadata ? { musicMetadata: normalizedMusicMetadata } : {}),
        status: serverTargetStatus,
        note: typeof item.note === "string" ? sanitizeProgressNote(item.note) : null,
        tabId: null,
        submitAttemptedAt: null,
        updatedAt: new Date(nowMs).toISOString(),
      });
    }

    if (
      isImageSetModality
      && normalizedTargets.some((t) => !TERMINAL_TARGET_STATUSES.has(t.status))
      && !normalizedAssets.some((a) => a.role === "image_item")
    ) {
      return { ok: false, error: "image_set 体裁分发单缺少有效的 image_item 套图资产列表。" };
    }

    const resolvedDispatchTicketUrl = serverDispatchTicketCheck.href || envelope.dispatchTicketUrl || "";
    const resolvedDispatchTicket =
      serverDispatchTicketCheck.ticket || envelope.dispatchTicket || serverVideoCheck.ticket || envelope.videoTicket;
    const resolvedReceiptsTicketUrl = serverReceiptsTicketCheck.href || envelope.receiptsTicketUrl || "";

    return {
      ok: true,
      normalized: {
        dispatchId: envelope.dispatchId,
        bridgeToken: envelope.bridgeToken,
        frameTabId: envelope.frameTabId,
        frameOrigin: envelope.frameOrigin,
        modality,
        mode: serverDispatch.mode,
        scheduledPublishAt: serverDispatch.scheduledPublishAt,
        videoUrl: serverVideoCheck.href,
        videoTicket: serverVideoCheck.ticket || envelope.videoTicket,
        dispatchTicketUrl: resolvedDispatchTicketUrl,
        dispatchTicket: resolvedDispatchTicket,
        receiptsTicketUrl: resolvedReceiptsTicketUrl,
        videoTicketDigest: "",
        videoFileName,
        mimeType,
        sizeBytes,
        assets: normalizedAssets,
        createdAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(expiresAtMs).toISOString(),
        expiresAtMs,
        expired: false,
        hiddenFromPopup: false,
        confirmationState: serverDispatch.mode === "auto_submit" ? "pending" : "not_required",
        confirmReason: serverDispatch.mode === "auto_submit" ? "auto_submit_only" : null,
        requiredOrigins: [],
        requiredOriginPatterns: [],
        missingPlatforms: [],
        optionalPlatforms: [],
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

  /** 全局媒体流传输并发信号量（支持带权重的严格 FIFO 许可，防止大视频并行拼装撑爆浏览器内存）。 */
  function createStreamSemaphore(limit) {
    const maxConcurrency = typeof limit === "number" && limit >= 1 ? Math.floor(limit) : 2;
    let activeCount = 0;
    const queue = [];

    function normalizeWeight(requestedWeight) {
      return typeof requestedWeight === "number" && requestedWeight > 1
        ? Math.min(maxConcurrency, Math.floor(requestedWeight))
        : 1;
    }

    function pump() {
      while (queue.length > 0) {
        const head = queue[0];
        if (!head || head.cancelled) {
          queue.shift();
          continue;
        }
        // 严格按队头 FIFO 等待，避免独占全部槽位的大视频流被后续小流饿死
        if (activeCount + head.weight > maxConcurrency) {
          break;
        }
        queue.shift();
        activeCount += head.weight;
        head.grant();
      }
    }

    return {
      getActiveCount() {
        return activeCount;
      },
      getQueuedCount() {
        return queue.length;
      },
      isSaturated(requestedWeight) {
        const weight = normalizeWeight(requestedWeight);
        return queue.length > 0 || activeCount + weight > maxConcurrency;
      },
      acquire(requestedWeight) {
        const weight = normalizeWeight(requestedWeight);
        let entry = null;
        const promise = new Promise((resolve, reject) => {
          let released = false;
          const release = () => {
            if (released) return;
            released = true;
            activeCount = Math.max(0, activeCount - weight);
            pump();
          };
          if (queue.length === 0 && activeCount + weight <= maxConcurrency) {
            activeCount += weight;
            resolve(release);
            return;
          }
          entry = {
            weight,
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
              // 队头高权重等待者取消后，立即唤醒后方可能已满足剩余槽位的等待者
              pump();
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
    const nowFn = (options && typeof options.now === "function") ? options.now : () => Date.now();
    const maxRawChunkBytes =
      options && typeof options.maxRawChunkBytes === "number" && options.maxRawChunkBytes > 0
        ? Math.min(options.maxRawChunkBytes, RAW_MEDIA_CHUNK_BYTES)
        : RAW_MEDIA_CHUNK_BYTES;
    const maxVideoBytes =
      options && typeof options.maxVideoBytes === "number" && options.maxVideoBytes > 0
        ? Math.floor(options.maxVideoBytes)
        : MAX_VIDEO_STREAM_BYTES;
    const maxPosterBytes =
      options && typeof options.maxPosterBytes === "number" && options.maxPosterBytes > 0
        ? Math.floor(options.maxPosterBytes)
        : MAX_POSTER_STREAM_BYTES;
    const maxInFlightChunks =
      options && typeof options.maxInFlightChunks === "number" && options.maxInFlightChunks >= 1
        ? Math.floor(options.maxInFlightChunks)
        : DEFAULT_MAX_IN_FLIGHT_CHUNKS;
    const maxConcurrentStreams =
      options && typeof options.maxConcurrentStreams === "number" && options.maxConcurrentStreams >= 1
        ? Math.floor(options.maxConcurrentStreams)
        : DEFAULT_MAX_CONCURRENT_MEDIA_STREAMS;
    const serialStreamThresholdBytes =
      options && typeof options.serialStreamThresholdBytes === "number" && options.serialStreamThresholdBytes >= 1
        ? Math.floor(options.serialStreamThresholdBytes)
        : (typeof LARGE_VIDEO_SERIAL_THRESHOLD_BYTES === "number"
          ? LARGE_VIDEO_SERIAL_THRESHOLD_BYTES
          : 512 * 1024 * 1024);
    const reconnectGraceMs =
      options && typeof options.reconnectGraceMs === "number" && options.reconnectGraceMs >= 0
        ? options.reconnectGraceMs
        : DEFAULT_RECONNECT_GRACE_MS;
    const maxReconnects =
      options && typeof options.maxReconnects === "number" && options.maxReconnects >= 0
        ? Math.floor(options.maxReconnects)
        : DEFAULT_MAX_RECONNECTS;
    const confirmTimeoutMs =
      options && typeof options.confirmTimeoutMs === "number" && options.confirmTimeoutMs > 0
        ? options.confirmTimeoutMs
        : DEFAULT_CONFIRM_TIMEOUT_MS;
    const dispatchFetchTimeoutMs =
      options && typeof options.dispatchFetchTimeoutMs === "number" && options.dispatchFetchTimeoutMs > 0
        ? options.dispatchFetchTimeoutMs
        : DEFAULT_DISPATCH_FETCH_TIMEOUT_MS;

    const streamSemaphore = createStreamSemaphore(maxConcurrentStreams);
    const dispatches = new Map();
    const dispatchOrder = [];
    const tabAssignments = new Map();
    const pendingConfirmations = new Map();
    // 多平台同批分发（<=128 MiB）共享单次拉取缓存，避免多个创作者标签页重复下载同一成片或同一组套图卡片。
    const dispatchVideoCache = new Map();
    const dispatchAssetCache = new Map();
    // F06：单一共享 hydrationPromise，确保所有并发冷启动事件等待同一次存储恢复
    let hydrationPromise = null;
    // F03：单调递增快照版本与串行写入链，防止旧快照覆盖新防重锁
    let stateVersion = 0;
    let persistChain = Promise.resolve();
    let disposed = false;
    const deferredTimers = new Set();

    function scheduleDeferredTimer(fn, delayMs) {
      if (disposed) return null;
      const timerId = setTimeout(() => {
        deferredTimers.delete(timerId);
        if (disposed) return;
        fn();
      }, delayMs);
      deferredTimers.add(timerId);
      return timerId;
    }

    function isSharedCacheEntryEvictable(candidate) {
      return Boolean(
        candidate
        && candidate.settled === true
        && (!candidate.waiters || candidate.waiters.size === 0),
      );
    }

    function evictSettledEntriesFromCacheMap(cacheMap, maxEntries) {
      if (typeof maxEntries !== "number" || maxEntries <= 0 || cacheMap.size < maxEntries) {
        return;
      }
      // R2-20：仅淘汰已结算且无活跃等待消费者（waiters.size === 0 && settled === true）的条目；
      // 若全部条目均有在途活跃下载消费者，绝不淘汰或 abort() 活跃下载任务！
      for (const [candidateKey, candidateEntry] of [...cacheMap.entries()]) {
        if (cacheMap.size < maxEntries) break;
        if (isSharedCacheEntryEvictable(candidateEntry)) {
          cacheMap.delete(candidateKey);
        }
      }
    }

    function ensurePerDispatchAssetCacheMap(dispatchId) {
      let perDispatchMap = dispatchAssetCache.get(dispatchId);
      if (perDispatchMap) return perDispatchMap;

      const maxDispatches = MAX_CACHED_DISPATCH_VIDEOS + 2;
      if (dispatchAssetCache.size >= maxDispatches) {
        for (const [candidateDispatchId, candidateMap] of [...dispatchAssetCache.entries()]) {
          if (dispatchAssetCache.size < maxDispatches) break;
          if (!candidateMap || typeof candidateMap.values !== "function") {
            dispatchAssetCache.delete(candidateDispatchId);
            continue;
          }
          let allSettledAndIdle = true;
          for (const assetEntry of candidateMap.values()) {
            if (!isSharedCacheEntryEvictable(assetEntry)) {
              allSettledAndIdle = false;
              break;
            }
          }
          if (allSettledAndIdle) {
            dispatchAssetCache.delete(candidateDispatchId);
          }
        }
      }

      perDispatchMap = new Map();
      dispatchAssetCache.set(dispatchId, perDispatchMap);
      return perDispatchMap;
    }

    /**
     * F-31 + R2-20：多标签页并发共享缓存下载与独立消费者取消协调器。
     * - 每个等待中的标签页消费者绑定自身 port 的 AbortSignal：若某标签页中途关闭/断联，立即退出等待并在 finally 归还其 streamSemaphore 槽位，绝不阻塞排队中的后续标签页；
     * - 若仍有其他活跃标签页在等待同一共享资产，底层共享 fetch 继续完成；
     * - 当所有等待该共享资产的消费者全部离开后，立即联动 abort 底层共享 fetch AbortController，释放网络连接与内存缓冲；
     * - 容量淘汰严格跳过在途或仍有活跃等待消费者的条目，绝不误杀活跃下载。
     */
    function acquireSharedCacheResource(cacheMap, cacheKey, maxEntries, loaderWithSharedSignal, consumerSignal, isConsumerAbortedFn) {
      if (disposed || (typeof isConsumerAbortedFn === "function" && isConsumerAbortedFn()) || (consumerSignal && consumerSignal.aborted)) {
        return Promise.reject(new Error("媒体分块传输已中止。"));
      }

      let entry = cacheMap.get(cacheKey);
      if (!entry) {
        evictSettledEntriesFromCacheMap(cacheMap, maxEntries);

        const sharedAbortController = typeof AbortController === "function" ? new AbortController() : null;
        const sharedSignal = sharedAbortController ? sharedAbortController.signal : undefined;
        const newEntry = {
          settled: false,
          failed: false,
          resolvedValue: null,
          waiters: new Set(),
          sharedAbortController,
          promise: null,
        };
        const loadPromise = Promise.resolve()
          .then(() => loaderWithSharedSignal(sharedSignal))
          .then(
            (val) => {
              newEntry.settled = true;
              newEntry.resolvedValue = val;
              newEntry.sharedAbortController = null;
              return val;
            },
            (err) => {
              newEntry.settled = true;
              newEntry.failed = true;
              newEntry.sharedAbortController = null;
              if (cacheMap.get(cacheKey) === newEntry) {
                cacheMap.delete(cacheKey);
              }
              throw err;
            },
          );
        newEntry.promise = loadPromise;
        // 挂载静默收口监听，避免所有消费者离开触发 abort 后产生 unhandledRejection
        loadPromise.catch(() => null);
        cacheMap.set(cacheKey, newEntry);
        entry = newEntry;
      }

      if (entry.settled && !entry.failed && entry.resolvedValue !== null) {
        return Promise.resolve(entry.resolvedValue);
      }

      return new Promise((resolve, reject) => {
        if (disposed || (typeof isConsumerAbortedFn === "function" && isConsumerAbortedFn()) || (consumerSignal && consumerSignal.aborted)) {
          if (!entry.settled && entry.waiters.size === 0) {
            if (cacheMap.get(cacheKey) === entry) cacheMap.delete(cacheKey);
            if (entry.sharedAbortController) {
              try {
                entry.sharedAbortController.abort();
              } catch (_abortErr) {
                // 忽略重复中止异常
              }
            }
          }
          reject(new Error("媒体分块传输已中止。"));
          return;
        }

        const waiterToken = {};
        entry.waiters.add(waiterToken);
        let finished = false;

        const cleanupWaiter = (consumerCancelled) => {
          entry.waiters.delete(waiterToken);
          if (consumerSignal && typeof consumerSignal.removeEventListener === "function") {
            consumerSignal.removeEventListener("abort", onConsumerAbort);
          }
          if (consumerCancelled && !entry.settled && entry.waiters.size === 0) {
            if (cacheMap.get(cacheKey) === entry) {
              cacheMap.delete(cacheKey);
            }
            if (entry.sharedAbortController) {
              try {
                entry.sharedAbortController.abort();
              } catch (_abortErr) {
                // 全部消费者断开联动中止底层共享拉流时忽略重复 abort
              }
            }
          }
        };

        function onConsumerAbort() {
          if (finished) return;
          finished = true;
          cleanupWaiter(true);
          reject(new Error("媒体分块传输已中止。"));
        }

        if (consumerSignal && typeof consumerSignal.addEventListener === "function") {
          consumerSignal.addEventListener("abort", onConsumerAbort, { once: true });
        }

        entry.promise.then(
          (val) => {
            if (finished) return;
            finished = true;
            cleanupWaiter(false);
            if (disposed || (typeof isConsumerAbortedFn === "function" && isConsumerAbortedFn())) {
              reject(new Error("媒体分块传输已中止。"));
              return;
            }
            resolve(val);
          },
          (err) => {
            if (finished) return;
            finished = true;
            cleanupWaiter(false);
            reject(err);
          },
        );
      });
    }

    function isRecordTerminal(record) {
      if (!record) return true;
      if (record.expired || record.confirmationState === "cancelled") return true;
      if (!Array.isArray(record.targets) || record.targets.length === 0) return true;
      return record.targets.every((t) => TERMINAL_TARGET_STATUSES.has(t.status));
    }

    /**
     * P2：当某批次所有目标到达终态（或取消/过期）时，从持久化存储清除 videoUrl / posterUrl / bridgeToken。
     */
    function resolveFallbackReceiptTarget(record) {
      if (!record) return "";
      if (typeof record.receiptsTicketUrl === "string" && record.receiptsTicketUrl.length > 0) {
        return record.receiptsTicketUrl;
      }
      if (typeof record.dispatchTicket === "string" && record.dispatchTicket.length > 0) {
        return record.dispatchTicket;
      }
      if (typeof record.videoTicket === "string" && record.videoTicket.length > 0) {
        return record.videoTicket;
      }
      return "";
    }

    /**
     * P2：当某批次所有目标到达终态（或取消/过期）时，从持久化存储清除所有票据 URL 与 bridgeToken。
     */
    function scrubSensitiveFieldsIfTerminal(record) {
      if (!record || !isRecordTerminal(record)) return false;
      dispatchVideoCache.delete(record.dispatchId);
      dispatchAssetCache.delete(record.dispatchId);
      record.videoUrl = "";
      record.videoTicket = "";
      record.dispatchTicketUrl = "";
      record.dispatchTicket = "";
      record.receiptsTicketUrl = "";
      record.bridgeToken = null;
      if (Array.isArray(record.targets)) {
        for (let i = 0; i < record.targets.length; i++) {
          record.targets[i].posterUrl = "";
          if (typeof record.targets[i].articleMarkdown === "string") {
            record.targets[i].articleMarkdown = "";
          }
          if (record.targets[i].articleRich !== undefined) {
            record.targets[i].articleRich = null;
          }
          if (Array.isArray(record.targets[i].alternateTitles)) {
            record.targets[i].alternateTitles = [];
          }
          if (Array.isArray(record.targets[i].targetAssetKeys)) {
            record.targets[i].targetAssetKeys = [];
          }
          if (Array.isArray(record.targets[i].imageCaptions)) {
            record.targets[i].imageCaptions = [];
          }
          if (isPlainObject(record.targets[i].musicMetadata) && typeof record.targets[i].musicMetadata.lyricsText === "string") {
            record.targets[i].musicMetadata.lyricsText = "";
          }
        }
      }
      if (Array.isArray(record.assets)) {
        for (let i = 0; i < record.assets.length; i++) {
          record.assets[i].url = "";
          record.assets[i].ticket = "";
        }
      }
      return true;
    }

    function isRecordExpiredAt(record, currentMs) {
      if (!record) return true;
      if (record.expired) return true;
      const expiresAtMs = typeof record.expiresAtMs === "number"
        ? record.expiresAtMs
        : Date.parse(record.expiresAt || "");
      return Number.isFinite(expiresAtMs) && currentMs > expiresAtMs;
    }

    function snapshotDispatchesForPopup() {
      return dispatchOrder.map((id) => {
        const d = dispatches.get(id);
        if (!d || d.hiddenFromPopup === true) return null;
        return {
          dispatchId: d.dispatchId,
          frameOrigin: d.frameOrigin,
          mode: d.mode,
          scheduledPublishAt: d.scheduledPublishAt,
          videoFileName: d.videoFileName,
          mimeType: d.mimeType,
          sizeBytes: d.sizeBytes,
          createdAt: d.createdAt,
          expiresAt: d.expiresAt,
          confirmationState: d.confirmationState,
          targets: d.targets.map((t) => ({
            platform: t.platform,
            label: PLATFORM_LABELS[t.platform] || t.platform,
            creatorUploadUrl: t.creatorUploadUrl,
            title: t.title,
            status: t.status,
            note: t.note,
            tabId: t.tabId,
            submitAttemptedAt: t.submitAttemptedAt || null,
            updatedAt: t.updatedAt,
          })),
        };
      }).filter(Boolean).slice(0, MAX_RECENT_DISPATCHES);
    }

    function snapshotRuntimeSession(nextVersion) {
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
          lastHeartbeatAt: a.lastHeartbeatAt || nowFn(),
        });
      }
      const runtimePendingConfirmations = [];
      for (const [dispatchId, p] of pendingConfirmations.entries()) {
        runtimePendingConfirmations.push({
          dispatchId,
          windowId: typeof p.windowId === "number" ? p.windowId : null,
          expiresAtMs: typeof p.expiresAtMs === "number" ? p.expiresAtMs : (nowFn() + confirmTimeoutMs),
        });
      }
      return {
        stateVersion: nextVersion,
        dispatchOrder: [...dispatchOrder],
        dispatches: runtimeDispatches,
        tabAssignments: runtimeAssignments,
        pendingConfirmations: runtimePendingConfirmations,
      };
    }

    function persistRuntimeState() {
      if (disposed) {
        return Promise.resolve({ version: stateVersion, sessionOk: false, localOk: false, localError: null });
      }
      const task = persistChain.then(async () => {
        if (disposed) {
          return { version: stateVersion, sessionOk: false, localOk: false, localError: null };
        }
        stateVersion += 1;
        const versionToWrite = stateVersion;
        const popupSnap = snapshotDispatchesForPopup();
        const runtimeSnap = snapshotRuntimeSession(versionToWrite);
        let sessionOk = true;
        let localOk = true;
        let localError = null;
        if (chromeApi && chromeApi.storage && chromeApi.storage.session) {
          try {
            await chromeApi.storage.session.set({
              [SESSION_STORAGE_KEY]: popupSnap,
              [SESSION_RUNTIME_KEY]: runtimeSnap,
            });
          } catch (_err) {
            sessionOk = false;
          }
        }
        if (chromeApi && chromeApi.storage && chromeApi.storage.local) {
          try {
            await callChromeAsync(
              chromeApi,
              chromeApi.storage.local.set.bind(chromeApi.storage.local),
              { [RUNTIME_LOCAL_STORAGE_KEY]: runtimeSnap },
            );
          } catch (err) {
            localOk = false;
            localError = err instanceof Error ? err : new Error("storage.local.set 失败");
          }
        }
        return { version: versionToWrite, sessionOk, localOk, localError };
      });
      // 保持写入链不断裂，同时允许调用方 await 本次写入的真实结果
      persistChain = task.catch(() => {});
      return task;
    }

    function clearConfirmAlarm(dispatchId) {
      if (
        chromeApi
        && chromeApi.alarms
        && typeof chromeApi.alarms.clear === "function"
      ) {
        try {
          const maybePromise = chromeApi.alarms.clear(`${CONFIRM_ALARM_PREFIX}${dispatchId}`);
          if (maybePromise && typeof maybePromise.catch === "function") {
            maybePromise.catch(() => {});
          }
        } catch (_err) {
          // ignore
        }
      }
    }

    function scheduleConfirmTimeout(record, pendingEntry) {
      const remainingMs = Math.max(0, pendingEntry.expiresAtMs - nowFn());
      if (
        chromeApi
        && chromeApi.alarms
        && typeof chromeApi.alarms.create === "function"
      ) {
        try {
          chromeApi.alarms.create(`${CONFIRM_ALARM_PREFIX}${record.dispatchId}`, {
            when: pendingEntry.expiresAtMs,
          });
        } catch (_err) {
          // ignore
        }
      }
      if (pendingEntry.timer !== null) {
        clearTimeout(pendingEntry.timer);
      }
      pendingEntry.timer = setTimeout(() => {
        if (disposed) return;
        if (pendingConfirmations.has(record.dispatchId)) {
          const timeoutMsg = record.confirmReason === "permissions_only"
            ? "创作者后台域名授权确认已超时，已安全取消本次分发，未打开任何创作者页面。"
            : "自动发布确认弹窗已超时未确认，已安全取消本次发布，未打开任何创作者页面。";
          cancelPendingConfirmation(record, timeoutMsg, true);
        }
      }, remainingMs);
    }

    function clearPendingConfirmation(dispatchId, closeWindow) {
      clearConfirmAlarm(dispatchId);
      const pending = pendingConfirmations.get(dispatchId);
      if (!pending) return;
      pendingConfirmations.delete(dispatchId);
      if (pending.timer !== null) {
        clearTimeout(pending.timer);
        pending.timer = null;
      }
      if (
        closeWindow
        && typeof pending.windowId === "number"
        && chromeApi
        && chromeApi.windows
        && typeof chromeApi.windows.remove === "function"
      ) {
        try {
          void callChromeAsync(
            chromeApi,
            chromeApi.windows.remove.bind(chromeApi.windows),
            pending.windowId,
          ).catch(() => {});
        } catch (_err) {
          // ignore
        }
      }
    }

    function postTicketReceiptFallback(frameOrigin, ticketOrReceiptUrl, dispatchId, platform, status, safeNote) {
      if (
        !frameOrigin
        || !ticketOrReceiptUrl
        || typeof fetchImpl !== "function"
        || !TERMINAL_TARGET_STATUSES.has(status)
      ) {
        return;
      }
      const receiptUrl =
        ticketOrReceiptUrl.startsWith("http://") || ticketOrReceiptUrl.startsWith("https://")
          ? ticketOrReceiptUrl
          : `${frameOrigin}/api/agent/v1/social-publish/tickets/${encodeURIComponent(ticketOrReceiptUrl)}/receipts`;
      const payload = {
        commandId: `ext-ticket-rcpt-${dispatchId}-${platform}-${status}`,
        platform,
        status,
        note: safeNote,
      };
      try {
        const req = fetchImpl(receiptUrl, {
          method: "POST",
          credentials: "omit",
          cache: "no-store",
          headers: {
            "Content-Type": "application/json",
            "X-Video-Factory-Request": "studio",
          },
          body: JSON.stringify(payload),
        });
        if (req && typeof req.catch === "function") {
          req.catch(() => {});
        }
      } catch (_err) {
        // 兜底直写失败时静默忽略，避免干扰扩展主流程
      }
    }

    function sendTargetProgressMessage(dispatchRecord, platform, status, note, tokenOverride) {
      if (disposed) return Promise.resolve(false);
      const safeNote = sanitizeProgressNote(note);
      const bridgeToken =
        typeof tokenOverride === "string" && tokenOverride.length > 0
          ? tokenOverride
          : (typeof dispatchRecord.bridgeToken === "string" ? dispatchRecord.bridgeToken : "");

      if (
        !(chromeApi
          && chromeApi.tabs
          && typeof chromeApi.tabs.sendMessage === "function"
          && typeof dispatchRecord.frameTabId === "number")
      ) {
        return Promise.resolve(false);
      }

      const message = {
        channel: FRAME_CN_PUBLISHER_CHANNEL,
        direction: "from-extension",
        type: "TARGET_PROGRESS",
        dispatchId: dispatchRecord.dispatchId,
        bridgeToken,
        platform,
        status,
        note: safeNote,
      };
      if (dispatchRecord.confirmationState === "downgraded") {
        message.downgraded = true;
        message.mode = "prefill_review";
      }

      return new Promise((resolve) => {
        let settled = false;
        const finish = (delivered) => {
          if (settled) return;
          settled = true;
          resolve(delivered);
        };
        try {
          const maybePromise = chromeApi.tabs.sendMessage(
            dispatchRecord.frameTabId,
            message,
            { frameId: 0 },
            () => {
              const lastErr = chromeApi.runtime && chromeApi.runtime.lastError;
              finish(!lastErr);
            },
          );
          if (maybePromise && typeof maybePromise.then === "function") {
            maybePromise.then(
              () => finish(true),
              () => finish(false),
            );
          }
        } catch (_err) {
          finish(false);
        }
      });
    }

    function notifyFrameProgress(dispatchRecord, platform, status, note) {
      if (disposed) return;
      const safeNote = sanitizeProgressNote(note);
      const tokenBeforeScrub = typeof dispatchRecord.bridgeToken === "string" ? dispatchRecord.bridgeToken : "";
      const receiptTargetBeforeScrub = resolveFallbackReceiptTarget(dispatchRecord);
      const frameOrigin = dispatchRecord.frameOrigin;
      const dispatchId = dispatchRecord.dispatchId;
      const target = dispatchRecord.targets.find((item) => item.platform === platform);
      if (target) {
        target.status = status;
        target.note = safeNote;
        target.updatedAt = new Date(nowFn()).toISOString();
      }
      void sendTargetProgressMessage(dispatchRecord, platform, status, safeNote, tokenBeforeScrub).then((delivered) => {
        if (!delivered && TERMINAL_TARGET_STATUSES.has(status) && receiptTargetBeforeScrub) {
          postTicketReceiptFallback(frameOrigin, receiptTargetBeforeScrub, dispatchId, platform, status, safeNote);
        }
      });
      scrubSensitiveFieldsIfTerminal(dispatchRecord);
      void persistRuntimeState();
    }

    function purgeExpiredDispatches() {
      const currentMs = nowFn();
      let mutated = false;
      // F05：清理已超时的确认弹窗记录（即使 alarm/setTimeout 尚未触发）
      for (const [dispatchId, pending] of [...pendingConfirmations.entries()]) {
        if (typeof pending.expiresAtMs === "number" && currentMs > pending.expiresAtMs) {
          const record = dispatches.get(dispatchId);
          if (record && record.confirmationState === "pending") {
            const timeoutMsg = record.confirmReason === "permissions_only"
              ? "创作者后台域名授权确认已超时，已安全取消本次分发，未打开任何创作者页面。"
              : "自动发布确认弹窗已超时未确认，已安全取消本次发布，未打开任何创作者页面。";
            cancelPendingConfirmation(record, timeoutMsg, true);
          } else {
            clearPendingConfirmation(dispatchId, true);
          }
          mutated = true;
        }
      }
      for (const record of dispatches.values()) {
        const expiresAtMs = typeof record.expiresAtMs === "number"
          ? record.expiresAtMs
          : Date.parse(record.expiresAt || "");
        if (!Number.isFinite(expiresAtMs) || currentMs <= expiresAtMs) continue;
        if (record.expired) continue;

        record.expired = true;
        mutated = true;
        dispatchVideoCache.delete(record.dispatchId);
        dispatchAssetCache.delete(record.dispatchId);
        clearPendingConfirmation(record.dispatchId, true);
        if (record.confirmationState === "pending") {
          record.confirmationState = "cancelled";
        }

        const tokenBeforeScrub = typeof record.bridgeToken === "string" ? record.bridgeToken : "";
        const receiptTargetBeforeScrub = resolveFallbackReceiptTarget(record);
        for (const target of record.targets) {
          if (typeof target.tabId === "number") {
            const assignment = tabAssignments.get(target.tabId);
            if (assignment && assignment.dispatchId === record.dispatchId) {
              clearAssignmentGraceTimer(assignment);
              if (typeof assignment.abortCurrentPort === "function") {
                const abortFn = assignment.abortCurrentPort;
                assignment.abortCurrentPort = null;
                abortFn();
              }
              assignment.consumed = true;
              tabAssignments.delete(target.tabId);
            }
          }
          if (!TERMINAL_TARGET_STATUSES.has(target.status)) {
            target.status = "failed";
            target.note = "分发任务已超过有效期，请回到 Frame 工作台重新发起分发。";
            target.updatedAt = new Date(currentMs).toISOString();
            void sendTargetProgressMessage(record, target.platform, target.status, target.note, tokenBeforeScrub).then((delivered) => {
              if (!delivered && receiptTargetBeforeScrub) {
                postTicketReceiptFallback(record.frameOrigin, receiptTargetBeforeScrub, record.dispatchId, target.platform, target.status, target.note);
              }
            });
          }
        }
        scrubSensitiveFieldsIfTerminal(record);
      }
      if (mutated) {
        void persistRuntimeState();
      }
    }

    async function ensureRuntimeHydrated() {
      if (!hydrationPromise) {
        hydrationPromise = (async () => {
          if (dispatches.size > 0 || !chromeApi || !chromeApi.storage) {
            return;
          }
          let localSnap = null;
          let sessionSnap = null;
          if (chromeApi.storage.local) {
            try {
              const storedLocal = await callChromeAsync(
                chromeApi,
                chromeApi.storage.local.get.bind(chromeApi.storage.local),
                RUNTIME_LOCAL_STORAGE_KEY,
              );
              if (storedLocal && isPlainObject(storedLocal[RUNTIME_LOCAL_STORAGE_KEY])) {
                localSnap = storedLocal[RUNTIME_LOCAL_STORAGE_KEY];
              }
            } catch (_err) {
              // ignore
            }
          }
          if (chromeApi.storage.session) {
            try {
              const storedSession = await chromeApi.storage.session.get(SESSION_RUNTIME_KEY);
              if (storedSession && isPlainObject(storedSession[SESSION_RUNTIME_KEY])) {
                sessionSnap = storedSession[SESSION_RUNTIME_KEY];
              }
            } catch (_err) {
              // ignore
            }
          }

          // F03：比较 local 与 session 的 stateVersion，选用版本更高的有效快照
          const localVer = localSnap && typeof localSnap.stateVersion === "number" ? localSnap.stateVersion : 0;
          const sessionVer = sessionSnap && typeof sessionSnap.stateVersion === "number" ? sessionSnap.stateVersion : 0;
          let snap = null;
          if (localSnap && sessionSnap) {
            snap = sessionVer > localVer ? sessionSnap : localSnap;
          } else {
            snap = localSnap || sessionSnap;
          }
          const chosenVer = Math.max(localVer, sessionVer);
          if (chosenVer > stateVersion) {
            stateVersion = chosenVer;
          }

          if (snap) {
            if (Array.isArray(snap.dispatches)) {
              for (const rec of snap.dispatches) {
                if (isPlainObject(rec) && typeof rec.dispatchId === "string" && !dispatches.has(rec.dispatchId)) {
                  if (typeof rec.expiresAtMs !== "number") {
                    const parsedExp = Date.parse(rec.expiresAt || "");
                    const parsedCreated = Date.parse(rec.createdAt || "");
                    rec.expiresAtMs = Number.isFinite(parsedExp)
                      ? parsedExp
                      : ((Number.isFinite(parsedCreated) ? parsedCreated : nowFn()) + MAX_DISPATCH_TTL_MS);
                  }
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
                    lastHeartbeatAt: typeof item.lastHeartbeatAt === "number" ? item.lastHeartbeatAt : nowFn(),
                  });
                }
              }
            }
            // F05：恢复 pendingConfirmations 及其 windowId / expiresAtMs，并重排超时保护
            if (Array.isArray(snap.pendingConfirmations)) {
              for (const item of snap.pendingConfirmations) {
                if (
                  isPlainObject(item)
                  && typeof item.dispatchId === "string"
                  && dispatches.has(item.dispatchId)
                  && !pendingConfirmations.has(item.dispatchId)
                ) {
                  const rec = dispatches.get(item.dispatchId);
                  if (!rec || rec.confirmationState !== "pending") continue;
                  const entry = {
                    dispatchId: item.dispatchId,
                    windowId: typeof item.windowId === "number" ? item.windowId : null,
                    expiresAtMs: typeof item.expiresAtMs === "number"
                      ? item.expiresAtMs
                      : (typeof rec.expiresAtMs === "number" ? rec.expiresAtMs : (nowFn() + confirmTimeoutMs)),
                    timer: null,
                  };
                  pendingConfirmations.set(item.dispatchId, entry);
                  if (nowFn() <= entry.expiresAtMs) {
                    scheduleConfirmTimeout(rec, entry);
                  }
                }
              }
            }
          }
        })();
      }
      await hydrationPromise;
      purgeExpiredDispatches();
    }

    async function getPopupState() {
      await ensureRuntimeHydrated();
      const creatorPermissions = await getCreatorPermissionsState();
      return {
        version: FRAME_CN_PUBLISHER_VERSION,
        capabilities: CAPABILITIES,
        creatorPermissions,
        dispatches: snapshotDispatchesForPopup(),
      };
    }

    // —— 自托管 HTTPS / 非默认端口 Frame 工作台精确来源白名单管理 ——

    async function readAuthorizedOriginsFromLocal(options) {
      const throwOnError = Boolean(options && options.throwOnError);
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
      } catch (err) {
        if (throwOnError) throw err;
        return [];
      }
    }

    async function writeAuthorizedOriginsToLocal(origins) {
      if (!chromeApi || !chromeApi.storage || !chromeApi.storage.local) {
        throw new Error("当前环境不支持 chrome.storage.local 持久化。");
      }
      const unique = [...new Set(origins)];
      await callChromeAsync(
        chromeApi,
        chromeApi.storage.local.set.bind(chromeApi.storage.local),
        { [AUTHORIZED_ORIGINS_STORAGE_KEY]: unique },
      );
    }

    async function isSenderOriginAllowed(origin) {
      if (!origin || typeof origin !== "string") return false;
      if (BUILTIN_WORKBENCH_ORIGINS.includes(origin)) return true;
      const authorized = await readAuthorizedOriginsFromLocal();
      return authorized.includes(origin);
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
            try {
              await callChromeAsync(
                chromeApi,
                chromeApi.scripting.unregisterContentScripts.bind(chromeApi.scripting),
                { ids: [scriptId] },
              );
            } catch (unregErr) {
              const msg = unregErr instanceof Error ? unregErr.message : String(unregErr || "");
              if (!/nonexistent|not exist|not found/i.test(msg)) {
                throw unregErr;
              }
            }
          }
        }
      }

      // 严格仅注册精确 origin（含端口）的 matchPattern，严禁回退至 hostOnly 通配端口模式
      const entry = {
        id: scriptId,
        matches: [info.matchPattern],
        js: ["content-frame.js"],
        runAt: "document_start",
        persistAcrossSessions: true,
      };

      if (typeof chromeApi.scripting.registerContentScripts === "function") {
        await callChromeAsync(
          chromeApi,
          chromeApi.scripting.registerContentScripts.bind(chromeApi.scripting),
          [entry],
        );
      }
      return scriptId;
    }

    async function registerCustomWorkbenchOrigin(rawOrigin, tabId) {
      const info = classifyWorkbenchOrigin(rawOrigin);
      if (info.kind !== "custom" || !info.origin) {
        return { ok: false, error: "仅支持对非内置、非创作者后台的 HTTP/HTTPS 工作台地址执行动态授权。" };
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
        return { ok: false, error: "无效的自托管工作台地址。" };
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
      const current = await readAuthorizedOriginsFromLocal({ throwOnError: true });
      const filtered = current.filter((item) => item !== info.origin);
      await writeAuthorizedOriginsToLocal(filtered);
      // F18：写入后重新读取核验，确保存储中已真实移除该来源
      const verified = await readAuthorizedOriginsFromLocal({ throwOnError: true });
      if (verified.includes(info.origin)) {
        return { ok: false, error: "撤销授权未生效：本地授权白名单仍保留该来源。" };
      }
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

    // —— 独立创作者后台 optional_host_permissions 动态挂载（严禁混用 content-frame.js） ——

    async function readAuthorizedCreatorOriginsFromLocal(options) {
      const throwOnError = Boolean(options && options.throwOnError);
      if (!chromeApi || !chromeApi.storage || !chromeApi.storage.local) return [];
      try {
        const stored = await callChromeAsync(
          chromeApi,
          chromeApi.storage.local.get.bind(chromeApi.storage.local),
          AUTHORIZED_CREATOR_ORIGINS_STORAGE_KEY,
        );
        const list = stored && Array.isArray(stored[AUTHORIZED_CREATOR_ORIGINS_STORAGE_KEY])
          ? stored[AUTHORIZED_CREATOR_ORIGINS_STORAGE_KEY]
          : [];
        return list.filter(
          (item) => typeof item === "string" && ALLOWED_CREATOR_ORIGINS.includes(item) && !STATIC_CREATOR_ORIGINS.includes(item),
        );
      } catch (err) {
        if (throwOnError) throw err;
        return [];
      }
    }

    async function writeAuthorizedCreatorOriginsToLocal(origins) {
      if (!chromeApi || !chromeApi.storage || !chromeApi.storage.local) return;
      const unique = [...new Set(origins)].filter(
        (item) => typeof item === "string" && ALLOWED_CREATOR_ORIGINS.includes(item) && !STATIC_CREATOR_ORIGINS.includes(item),
      );
      await callChromeAsync(
        chromeApi,
        chromeApi.storage.local.set.bind(chromeApi.storage.local),
        { [AUTHORIZED_CREATOR_ORIGINS_STORAGE_KEY]: unique },
      );
    }

    async function hasCreatorOriginPermission(origin) {
      if (!origin || typeof origin !== "string") return false;
      if (STATIC_CREATOR_ORIGINS.includes(origin)) return true;
      if (!chromeApi || !chromeApi.permissions || typeof chromeApi.permissions.contains !== "function") {
        return false;
      }
      try {
        const granted = await callChromeAsync(
          chromeApi,
          chromeApi.permissions.contains.bind(chromeApi.permissions),
          { origins: [`${origin}/*`] },
        );
        return Boolean(granted);
      } catch (_err) {
        return false;
      }
    }

    async function ensureCreatorContentScriptForOrigin(origin) {
      if (!chromeApi || !chromeApi.scripting) return null;
      if (STATIC_CREATOR_ORIGINS.includes(origin)) return null;
      const scriptId = creatorScriptIdForOrigin(origin);
      const matchPattern = `${origin}/*`;

      if (typeof chromeApi.scripting.getRegisteredContentScripts === "function") {
        const existing = await callChromeAsync(
          chromeApi,
          chromeApi.scripting.getRegisteredContentScripts.bind(chromeApi.scripting),
          { ids: [scriptId] },
        ).catch(() => []);
        if (Array.isArray(existing) && existing.some((item) => item && item.id === scriptId)) {
          if (typeof chromeApi.scripting.unregisterContentScripts === "function") {
            try {
              await callChromeAsync(
                chromeApi,
                chromeApi.scripting.unregisterContentScripts.bind(chromeApi.scripting),
                { ids: [scriptId] },
              );
            } catch (unregErr) {
              const msg = unregErr instanceof Error ? unregErr.message : String(unregErr || "");
              if (!/nonexistent|not exist|not found/i.test(msg)) {
                throw unregErr;
              }
            }
          }
        }
      }

      // 红队校准 #1：独立注入创作者接收脚本 adapters.js + content-creators.js，严禁注入 content-frame.js！
      const entry = {
        id: scriptId,
        matches: [matchPattern],
        js: ["adapters.js", "content-creators.js"],
        runAt: "document_idle",
        allFrames: true,
        persistAcrossSessions: true,
      };

      if (typeof chromeApi.scripting.registerContentScripts === "function") {
        await callChromeAsync(
          chromeApi,
          chromeApi.scripting.registerContentScripts.bind(chromeApi.scripting),
          [entry],
        );
      }
      return scriptId;
    }

    async function registerOptionalCreatorOrigins(platforms, regOptions) {
      const regModality = regOptions && typeof regOptions.modality === "string" ? regOptions.modality : "";
      const requireWechatMpWebAudio =
        Boolean(regOptions && regOptions.requireWechatMpWebAudio) || regModality === "podcast_episode";

      let targetPlatforms;
      if (platforms === undefined || platforms === null) {
        targetPlatforms = [...OPTIONAL_CREATOR_PLATFORMS];
      } else if (Array.isArray(platforms)) {
        for (let i = 0; i < platforms.length; i++) {
          const p = platforms[i];
          if (typeof p !== "string" || !Object.prototype.hasOwnProperty.call(CREATOR_ORIGIN_LIST_BY_PLATFORM, p)) {
            return { ok: false, error: `包含未知的创作者平台标识：${String(p)}` };
          }
        }
        targetPlatforms = [...new Set(platforms)];
      } else {
        return { ok: false, error: "platforms 必须为创作者平台标识数组。" };
      }

      const registeredOrigins = [];
      const missingOrigins = [];
      const missingPlatforms = new Set();
      const scriptIds = [];
      const seenOrigins = new Set();

      for (let i = 0; i < targetPlatforms.length; i++) {
        const platform = targetPlatforms[i];
        // 默认 podcast_rss 平台无需挂载浏览器内容脚本（除非用户已显式授予主机权限）
        if (PODCAST_RSS_PLATFORMS.has(platform) && regModality !== "podcast_web_fallback") {
          continue;
        }
        // wechat_mp 在 article / image_set 下走 server_api（未授权时自动跳过）；在 podcast_episode 下走 PC Web 音频扩展预填！
        if (platform === "wechat_mp" && !requireWechatMpWebAudio) {
          const alreadyGrantedWx = await hasCreatorOriginPermission("https://mp.weixin.qq.com");
          if (!alreadyGrantedWx) {
            continue;
          }
        }
        const origins = CREATOR_ORIGIN_LIST_BY_PLATFORM[platform] || [];
        for (let j = 0; j < origins.length; j++) {
          const origin = origins[j];
          if (STATIC_CREATOR_ORIGINS.includes(origin)) continue;
          const granted = await hasCreatorOriginPermission(origin);
          if (!granted) {
            if (!missingOrigins.includes(origin)) missingOrigins.push(origin);
            missingPlatforms.add(platform);
            continue;
          }
          if (seenOrigins.has(origin)) continue;
          seenOrigins.add(origin);
          const scriptId = await ensureCreatorContentScriptForOrigin(origin);
          registeredOrigins.push(origin);
          if (scriptId) scriptIds.push(scriptId);
        }
      }

      if (registeredOrigins.length > 0) {
        const existingStored = await readAuthorizedCreatorOriginsFromLocal();
        const merged = [...new Set([...existingStored, ...registeredOrigins])];
        await writeAuthorizedCreatorOriginsToLocal(merged);
      }

      if (missingOrigins.length > 0) {
        return {
          ok: false,
          registeredOrigins,
          missingOrigins,
          missingPlatforms: [...missingPlatforms],
          scriptIds,
          error: `以下创作者域名尚未获得浏览器访问权限：${missingOrigins.join(", ")}`,
        };
      }

      return {
        ok: true,
        registeredOrigins,
        missingOrigins: [],
        missingPlatforms: [],
        scriptIds,
      };
    }

    async function revokeOptionalCreatorOrigins(platforms) {
      if (!Array.isArray(platforms) || platforms.length === 0) {
        return { ok: false, error: "请指定要撤销授权的扩展创作者平台。" };
      }
      const originsToRevoke = [];
      for (let i = 0; i < platforms.length; i++) {
        const p = platforms[i];
        const pOrigins = CREATOR_ORIGIN_LIST_BY_PLATFORM[p] || [];
        const nonStaticOrigins = pOrigins.filter((o) => !STATIC_CREATOR_ORIGINS.includes(o));
        if (nonStaticOrigins.length === 0) {
          return { ok: false, error: `平台 ${String(p)} 为静态内置通道，不支持动态撤销浏览器权限。` };
        }
        for (let j = 0; j < nonStaticOrigins.length; j++) {
          if (!originsToRevoke.includes(nonStaticOrigins[j])) {
            originsToRevoke.push(nonStaticOrigins[j]);
          }
        }
      }

      const scriptIds = originsToRevoke.map((o) => creatorScriptIdForOrigin(o));
      if (
        scriptIds.length > 0
        && chromeApi
        && chromeApi.scripting
        && typeof chromeApi.scripting.unregisterContentScripts === "function"
      ) {
        try {
          await callChromeAsync(
            chromeApi,
            chromeApi.scripting.unregisterContentScripts.bind(chromeApi.scripting),
            { ids: scriptIds },
          );
        } catch (unregErr) {
          const msg = unregErr instanceof Error ? unregErr.message : String(unregErr || "");
          if (!/nonexistent|not exist|not found/i.test(msg)) {
            throw unregErr;
          }
        }
      }

      const existingStored = await readAuthorizedCreatorOriginsFromLocal({ throwOnError: true });
      const remaining = existingStored.filter((o) => !originsToRevoke.includes(o));
      await writeAuthorizedCreatorOriginsToLocal(remaining);
      const verified = await readAuthorizedCreatorOriginsFromLocal({ throwOnError: true });
      if (originsToRevoke.some((o) => verified.includes(o))) {
        return { ok: false, error: "撤销扩展创作者授权未生效：本地记录仍保留该来源。" };
      }

      return {
        ok: true,
        revokedOrigins: originsToRevoke,
        matchPatterns: originsToRevoke.map((o) => `${o}/*`),
        scriptIds,
      };
    }

    async function restoreAuthorizedCreatorOrigins() {
      const candidateOrigins = [
        ...getOptionalCreatorOriginsForPlatforms([
          ...OPTIONAL_CREATOR_PLATFORMS,
          "bilibili",
        ]),
        "https://mp.weixin.qq.com",
      ];
      const storedOrigins = await readAuthorizedCreatorOriginsFromLocal();
      const allToCheck = [...new Set([...candidateOrigins, ...storedOrigins])];
      const retained = [];

      for (let i = 0; i < allToCheck.length; i++) {
        const origin = allToCheck[i];
        if (STATIC_CREATOR_ORIGINS.includes(origin)) continue;
        const granted = await hasCreatorOriginPermission(origin);
        if (!granted) {
          const staleScriptId = creatorScriptIdForOrigin(origin);
          if (
            chromeApi
            && chromeApi.scripting
            && typeof chromeApi.scripting.unregisterContentScripts === "function"
          ) {
            try {
              await callChromeAsync(
                chromeApi,
                chromeApi.scripting.unregisterContentScripts.bind(chromeApi.scripting),
                { ids: [staleScriptId] },
              );
            } catch (unregErr) {
              const msg = unregErr instanceof Error ? unregErr.message : String(unregErr || "");
              if (!/nonexistent|not exist|not found/i.test(msg)) {
                throw unregErr;
              }
            }
          }
          continue;
        }
        try {
          await ensureCreatorContentScriptForOrigin(origin);
          retained.push(origin);
        } catch (_err) {
          // 启动期单个脚本注册异常不阻断其余创作者域名恢复
        }
      }

      try {
        await writeAuthorizedCreatorOriginsToLocal(retained);
      } catch (_storageErr) {
        // 启动自愈阶段若本地存储暂不可写，保留已恢复的内存与脚本挂载状态
      }
      return retained;
    }

    async function getCreatorPermissionsState() {
      const browserPlatforms = [...PRIMARY_DOMESTIC_PLATFORMS, ...OPTIONAL_CREATOR_PLATFORMS];
      const items = [];
      for (let i = 0; i < browserPlatforms.length; i++) {
        const platform = browserPlatforms[i];
        const isOptional = OPTIONAL_PLATFORM_SET.has(platform);
        const origins = [...(CREATOR_ORIGIN_LIST_BY_PLATFORM[platform] || [])];
        const optionalOrigins = isOptional
          ? origins.filter((o) => !STATIC_CREATOR_ORIGINS.includes(o))
          : [];
        let granted = true;
        if (isOptional) {
          for (let j = 0; j < optionalOrigins.length; j++) {
            const ok = await hasCreatorOriginPermission(optionalOrigins[j]);
            if (!ok) {
              granted = false;
              break;
            }
          }
        }
        items.push({
          platform,
          label: PLATFORM_LABELS[platform] || platform,
          tier: isOptional ? "extended" : "primary",
          requiresOptionalPermission: isOptional,
          origins: isOptional ? optionalOrigins : origins,
          matchPatterns: (isOptional ? optionalOrigins : origins).map((o) => `${o}/*`),
          granted,
        });
      }
      return items;
    }

    async function inspectRequiredCreatorPermissions(targets, dispatchModality) {
      const requiredPlatforms = [];
      const requiredOrigins = [];
      const missingOrigins = [];
      const missingPlatforms = [];

      for (let i = 0; i < targets.length; i++) {
        const target = targets[i];
        if (!target || TERMINAL_TARGET_STATUSES.has(target.status)) continue;
        const platform = target.platform;
        const effectiveChannel = resolveEffectiveTargetChannel(platform, dispatchModality || "video", target.channel);
        if (effectiveChannel !== "browser_extension") continue;
        let platformOptionalOrigins = [];

        if (OPTIONAL_PLATFORM_SET.has(platform) || (platform === "wechat_mp" && effectiveChannel === "browser_extension")) {
          const list = CREATOR_ORIGIN_LIST_BY_PLATFORM[platform] || [];
          platformOptionalOrigins = list.filter((o) => !STATIC_CREATOR_ORIGINS.includes(o));
        } else {
          const uploadOrigin = extractHttpOrigin(target.creatorUploadUrl);
          if (uploadOrigin && !STATIC_CREATOR_ORIGINS.includes(uploadOrigin)) {
            platformOptionalOrigins = [uploadOrigin];
          }
        }

        if (platformOptionalOrigins.length === 0) continue;

        if (!requiredPlatforms.includes(platform)) {
          requiredPlatforms.push(platform);
        }

        const platformMissing = [];
        for (let j = 0; j < platformOptionalOrigins.length; j++) {
          const origin = platformOptionalOrigins[j];
          if (!requiredOrigins.includes(origin)) {
            requiredOrigins.push(origin);
          }
          const granted = await hasCreatorOriginPermission(origin);
          if (!granted) {
            if (!missingOrigins.includes(origin)) {
              missingOrigins.push(origin);
            }
            platformMissing.push(origin);
          }
        }

        if (platformMissing.length > 0) {
          const displayLabel =
            platform === "bilibili" && platformMissing.includes("https://t.bilibili.com")
              ? "哔哩哔哩（图文动态）"
              : (platform === "wechat_mp" && platformMissing.includes("https://mp.weixin.qq.com")
                ? "微信公众号（独立音频）"
                : (platform === "weibo" && platformMissing.includes("https://card.weibo.com")
                  ? "新浪微博（含头条文章）"
                  : (PLATFORM_LABELS[platform] || platform)));
          missingPlatforms.push({
            platform,
            label: displayLabel,
            origins: platformMissing,
            matchPatterns: platformMissing.map((o) => `${o}/*`),
          });
        }
      }

      return {
        requiredPlatforms,
        requiredOrigins,
        missingOrigins,
        missingOriginPatterns: missingOrigins.map((o) => `${o}/*`),
        missingPlatforms,
      };
    }

    // —— 投递单注册、服务端权威拉取与扩展侧 auto_submit 确认 ——

    function registerDispatch(record) {
      if (dispatches.has(record.dispatchId)) {
        return false;
      }
      dispatches.set(record.dispatchId, record);
      dispatchOrder.unshift(record.dispatchId);
      // F04：超过展示数量上限时仅淘汰已过期且终态的记录，绝不淘汰未过期去重记录与防重锁
      const currentMs = nowFn();
      if (dispatchOrder.length > MAX_RECENT_DISPATCHES) {
        for (let i = dispatchOrder.length - 1; i >= 0 && dispatchOrder.length > MAX_RECENT_DISPATCHES; i--) {
          const candidateId = dispatchOrder[i];
          const candidate = dispatches.get(candidateId);
          if (!candidate || (isRecordExpiredAt(candidate, currentMs) && isRecordTerminal(candidate))) {
            dispatchOrder.splice(i, 1);
            if (candidateId) dispatches.delete(candidateId);
          }
        }
      }
      void persistRuntimeState();
      return true;
    }

    async function fetchAuthoritativeDispatch(envelope) {
      if (typeof fetchImpl !== "function") {
        throw new Error("后台运行环境缺少 fetch 实现。");
      }
      const dispatchEndpoint =
        envelope.dispatchTicketUrl
        || (envelope.videoTicket
          ? `${envelope.frameOrigin}/api/agent/v1/social-publish/tickets/${envelope.videoTicket}/dispatch`
          : "");
      if (!dispatchEndpoint) {
        throw new Error("缺少有效的服务端权威分发单票据地址（dispatchTicketUrl）。");
      }
      // F08：为权威分发单拉取增加 8 秒 AbortController 超时，避免迟到响应继续打开创作者页
      const abortController = typeof AbortController === "function" ? new AbortController() : null;
      let timeoutId = null;
      if (abortController) {
        timeoutId = setTimeout(() => {
          try {
            abortController.abort();
          } catch (_err) {
            // ignore
          }
        }, dispatchFetchTimeoutMs);
      }
      let response;
      try {
        response = await fetchImpl(dispatchEndpoint, {
          method: "GET",
          credentials: "omit",
          redirect: "error",
          signal: abortController ? abortController.signal : undefined,
        });
      } catch (err) {
        if (abortController && abortController.signal && abortController.signal.aborted) {
          throw new Error("拉取服务端权威分发单超时，请稍后重试。");
        }
        throw err;
      } finally {
        if (timeoutId !== null) {
          clearTimeout(timeoutId);
          timeoutId = null;
        }
      }
      if (response.url) {
        const finalOrigin = extractHttpOrigin(response.url);
        if (finalOrigin && finalOrigin !== envelope.frameOrigin) {
          throw new Error("服务端分发单响应发生跨源跳转，已被安全策略拦截。");
        }
      }
      if (response.status !== 200) {
        throw new Error(`服务端权威分发单校验失败（HTTP ${response.status}）。`);
      }
      let parsedBody;
      try {
        parsedBody = await response.json();
      } catch (_err) {
        throw new Error("服务端权威分发单响应 JSON 解析失败。");
      }
      if (!isPlainObject(parsedBody) || !isPlainObject(parsedBody.dispatch)) {
        throw new Error("服务端权威分发单响应缺少 dispatch 字段。");
      }
      return parsedBody.dispatch;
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
      if (disposed) return;
      if (record.expired || nowFn() > record.expiresAtMs) {
        purgeExpiredDispatches();
        return;
      }
      for (let i = 0; i < record.targets.length; i++) {
        if (disposed) return;
        const target = record.targets[i];
        // F04：服务端已返回终态的目标绝不重开标签页或覆盖状态为 opened
        if (TERMINAL_TARGET_STATUSES.has(target.status)) {
          continue;
        }
        try {
          const tab = await createTabAsync({
            url: target.creatorUploadUrl,
            active: i === 0,
          });
          if (disposed) return;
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
            lastHeartbeatAt: nowFn(),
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

    function cancelPendingConfirmation(record, reasonNote, closeWindow) {
      clearPendingConfirmation(record.dispatchId, closeWindow);
      if (record.confirmationState !== "pending") return;
      record.confirmationState = "cancelled";
      const tokenBeforeScrub = typeof record.bridgeToken === "string" ? record.bridgeToken : "";
      const receiptTargetBeforeScrub = resolveFallbackReceiptTarget(record);
      for (const target of record.targets) {
        if (!TERMINAL_TARGET_STATUSES.has(target.status)) {
          target.status = "failed";
          target.note = sanitizeProgressNote(reasonNote);
          target.updatedAt = new Date(nowFn()).toISOString();
          void sendTargetProgressMessage(record, target.platform, target.status, target.note, tokenBeforeScrub).then((delivered) => {
            if (!delivered && receiptTargetBeforeScrub) {
              postTicketReceiptFallback(record.frameOrigin, receiptTargetBeforeScrub, record.dispatchId, target.platform, target.status, target.note);
            }
          });
        }
      }
      scrubSensitiveFieldsIfTerminal(record);
      void persistRuntimeState();
    }

    async function openAutoSubmitConfirmationWindow(record) {
      const isPermOnly = record.confirmReason === "permissions_only";
      if (
        !chromeApi
        || !chromeApi.windows
        || typeof chromeApi.windows.create !== "function"
      ) {
        const errText = isPermOnly
          ? "当前扩展环境无法打开创作者后台域名授权确认窗口，已安全取消本次分发。"
          : "当前扩展环境无法打开自动发布独立确认弹窗，已安全取消本次自动发布。";
        cancelPendingConfirmation(record, errText, false);
        return { ok: false, error: errText };
      }

      const confirmUrl =
        chromeApi.runtime && typeof chromeApi.runtime.getURL === "function"
          ? chromeApi.runtime.getURL(`confirm.html?dispatchId=${encodeURIComponent(record.dispatchId)}`)
          : `chrome-extension://frame-cn-publisher/confirm.html?dispatchId=${encodeURIComponent(record.dispatchId)}`;

      const confirmExpiresAtMs = Math.min(nowFn() + confirmTimeoutMs, record.expiresAtMs);
      const pendingEntry = {
        dispatchId: record.dispatchId,
        windowId: null,
        expiresAtMs: confirmExpiresAtMs,
        timer: null,
      };
      pendingConfirmations.set(record.dispatchId, pendingEntry);
      scheduleConfirmTimeout(record, pendingEntry);
      await persistRuntimeState();

      try {
        const win = await callChromeAsync(
          chromeApi,
          chromeApi.windows.create.bind(chromeApi.windows),
          {
            url: confirmUrl,
            type: "popup",
            width: 460,
            height: 580,
            focused: true,
          },
        );
        if (!win || typeof win.id !== "number") {
          throw new Error(isPermOnly ? "创建创作者域名授权窗口失败。" : "创建自动发布确认窗口失败。");
        }
        if (!pendingConfirmations.has(record.dispatchId)) {
          return { ok: false, error: isPermOnly ? "域名授权确认已被取消。" : "自动发布确认已被取消。" };
        }
        pendingEntry.windowId = win.id;
        await persistRuntimeState();
        return { ok: true, windowId: win.id };
      } catch (err) {
        const msg = err instanceof Error
          ? `打开扩展确认窗口失败：${err.message}`
          : "打开扩展确认窗口失败，已安全取消本次分发。";
        cancelPendingConfirmation(record, msg, false);
        return { ok: false, error: msg };
      }
    }

    async function verifyAndRegisterDispatchPermissionsAndOpenTabs(record) {
      const permCheck = await inspectRequiredCreatorPermissions(record.targets, record.modality);
      if (permCheck.missingOrigins.length > 0) {
        const msg = `缺少目标创作者后台浏览器域名授权（${permCheck.missingOrigins.join(", ")}），已安全取消本次分发。`;
        for (const target of record.targets) {
          if (!TERMINAL_TARGET_STATUSES.has(target.status)) {
            notifyFrameProgress(record, target.platform, "failed", msg);
          }
        }
        return { ok: false, error: msg };
      }
      if (permCheck.requiredPlatforms.length > 0) {
        let reg;
        try {
          reg = await registerOptionalCreatorOrigins(permCheck.requiredPlatforms, { modality: record.modality });
        } catch (err) {
          const msg = err instanceof Error ? `注册创作者脚本失败：${err.message}` : "注册创作者脚本失败。";
          for (const target of record.targets) {
            if (!TERMINAL_TARGET_STATUSES.has(target.status)) {
              notifyFrameProgress(record, target.platform, "failed", msg);
            }
          }
          return { ok: false, error: msg };
        }
        if (!reg.ok) {
          const msg = reg.error || "注册创作者后台内容脚本失败，已安全取消本次分发。";
          for (const target of record.targets) {
            if (!TERMINAL_TARGET_STATUSES.has(target.status)) {
              notifyFrameProgress(record, target.platform, "failed", msg);
            }
          }
          return { ok: false, error: msg };
        }
      }
      record.requiredOrigins = [];
      record.requiredOriginPatterns = [];
      record.missingPlatforms = [];
      void persistRuntimeState();
      await openCreatorTabsForDispatch(record);
      return { ok: true };
    }

    async function resolveDispatchConfirmationAsync(dispatchId, decision) {
      purgeExpiredDispatches();
      const record = dispatches.get(dispatchId);
      const pending = pendingConfirmations.get(dispatchId);
      if (!record || !pending || record.confirmationState !== "pending") {
        return { ok: false, error: "该确认请求已处理或已过期。" };
      }
      const currentMs = nowFn();
      if (
        record.expired
        || currentMs > record.expiresAtMs
        || (typeof pending.expiresAtMs === "number" && currentMs > pending.expiresAtMs)
      ) {
        cancelPendingConfirmation(record, "扩展确认弹窗已超时或分发单已过期，已安全取消本次分发。", true);
        return { ok: false, error: "该确认请求已超时或分发单已过期，已取消分发。" };
      }

      if (decision === "permission_denied") {
        cancelPendingConfirmation(
          record,
          "未授予目标创作者后台浏览器域名访问权限，已安全取消本次分发，未打开任何创作者页面。",
          true,
        );
        return { ok: true, decision };
      }

      if (decision === "cancel") {
        const cancelNote = record.confirmReason === "permissions_only"
          ? "用户已取消新创作者后台域名授权，未打开任何创作者页面。"
          : "用户已取消自动发布确认，未打开任何创作者页面。";
        cancelPendingConfirmation(record, cancelNote, true);
        return { ok: true, decision };
      }

      if (decision === "approve_auto_submit" && record.confirmReason === "permissions_only") {
        return { ok: false, error: "当前分发为仅预填模式，不允许升级为自动发布。" };
      }

      if (
        decision !== "approve_permissions_prefill"
        && decision !== "approve_auto_submit"
        && decision !== "downgrade_prefill"
      ) {
        return { ok: false, error: "无效的确认操作类型。" };
      }

      // 在清理确认窗口前先校验主机权限已真实到位并完成创作者脚本注册（fail-closed）
      const permCheck = await inspectRequiredCreatorPermissions(record.targets, record.modality);
      if (permCheck.missingOrigins.length > 0) {
        const msg = `未检测到目标创作者后台域名访问权限（${permCheck.missingOrigins.join(", ")}），已安全取消本次分发。`;
        cancelPendingConfirmation(record, msg, true);
        return { ok: false, error: msg };
      }
      if (permCheck.requiredPlatforms.length > 0) {
        let reg;
        try {
          reg = await registerOptionalCreatorOrigins(permCheck.requiredPlatforms, { modality: record.modality });
        } catch (err) {
          const msg = err instanceof Error ? `注册创作者脚本失败：${err.message}` : "注册创作者脚本失败。";
          cancelPendingConfirmation(record, msg, true);
          return { ok: false, error: msg };
        }
        if (!reg.ok) {
          const msg = reg.error || "注册创作者后台内容脚本失败，已安全取消本次分发。";
          cancelPendingConfirmation(record, msg, true);
          return { ok: false, error: msg };
        }
      }

      clearPendingConfirmation(dispatchId, true);
      if (decision === "approve_auto_submit") {
        record.mode = "auto_submit";
        record.confirmationState = "approved";
      } else if (decision === "downgrade_prefill") {
        record.mode = "prefill_review";
        record.confirmationState = record.confirmReason === "permissions_only" ? "approved" : "downgraded";
      } else {
        record.mode = "prefill_review";
        record.confirmationState = "approved";
      }
      record.requiredOrigins = [];
      record.requiredOriginPatterns = [];
      record.missingPlatforms = [];
      void persistRuntimeState();
      scheduleDeferredTimer(() => {
        void openCreatorTabsForDispatch(record);
      }, 0);
      return { ok: true, decision, mode: record.mode };
    }

    function resolveAutoSubmitConfirmation(dispatchId, decision) {
      purgeExpiredDispatches();
      const record = dispatches.get(dispatchId);
      const pending = pendingConfirmations.get(dispatchId);
      if (!record || !pending || record.confirmationState !== "pending") {
        return { ok: false, error: "该确认请求已处理或已过期。" };
      }
      // F05：同步核对确认截止时间与任务 TTL，即使定时器/alarm 尚未触发也立即拒绝
      const currentMs = nowFn();
      if (
        record.expired
        || currentMs > record.expiresAtMs
        || (typeof pending.expiresAtMs === "number" && currentMs > pending.expiresAtMs)
      ) {
        cancelPendingConfirmation(record, "自动发布确认弹窗已超时或分发单已过期，已安全取消自动发布。", true);
        return { ok: false, error: "该确认请求已超时或分发单已过期，已取消自动发布。" };
      }

      if (decision === "approve_auto_submit") {
        if (record.confirmReason === "permissions_only") {
          return { ok: false, error: "当前分发为仅预填模式，不允许升级为自动发布。" };
        }
        clearPendingConfirmation(dispatchId, true);
        record.mode = "auto_submit";
        record.confirmationState = "approved";
        void persistRuntimeState();
        scheduleDeferredTimer(() => {
          void verifyAndRegisterDispatchPermissionsAndOpenTabs(record);
        }, 0);
        return { ok: true, decision, mode: record.mode };
      }

      if (decision === "downgrade_prefill" || decision === "approve_permissions_prefill") {
        clearPendingConfirmation(dispatchId, true);
        record.mode = "prefill_review";
        record.confirmationState =
          decision === "downgrade_prefill" && record.confirmReason !== "permissions_only"
            ? "downgraded"
            : "approved";
        void persistRuntimeState();
        scheduleDeferredTimer(() => {
          void verifyAndRegisterDispatchPermissionsAndOpenTabs(record);
        }, 0);
        return { ok: true, decision, mode: record.mode };
      }

      if (decision === "cancel" || decision === "permission_denied") {
        const cancelNote = decision === "permission_denied"
          ? "未授予目标创作者后台浏览器域名访问权限，已安全取消本次分发，未打开任何创作者页面。"
          : (record.confirmReason === "permissions_only"
            ? "用户已取消新创作者后台域名授权，未打开任何创作者页面。"
            : "用户已取消自动发布确认，未打开任何创作者页面。");
        cancelPendingConfirmation(record, cancelNote, true);
        return { ok: true, decision };
      }

      return { ok: false, error: "无效的确认操作类型。" };
    }

    async function fetchSameOriginMedia(url, expectedOrigin, signal) {
      if (typeof fetchImpl !== "function") {
        throw new Error("后台运行环境缺少 fetch 实现。");
      }
      const response = await fetchImpl(url, {
        method: "GET",
        redirect: "error",
        credentials: "omit",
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
      assignment.lastHeartbeatAt = nowFn();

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

        if (!tabAssignments.has(tabId)) {
          return;
        }
        // P1-2：若该目标已记录 submitAttemptedAt，页面刷新/断联后绝不允许重新跑适配器再次提交
        if (target.submitAttemptedAt) {
          assignment.consumed = true;
          tabAssignments.delete(tabId);
          notifyFrameProgress(record, target.platform, "prefilled", DUPLICATE_SUBMIT_GUARD_NOTE);
          return;
        }

        if (assignment.reconnectCount >= maxReconnects) {
          finalizeTabFailure(tabId, assignment, record, "创作者标签页多次刷新导致连接中断，请待页面稳定后重试。");
          return;
        }

        assignment.reconnectCount += 1;
        void persistRuntimeState();

        if (reconnectGraceMs <= 0) {
          finalizeTabFailure(tabId, assignment, record, "创作者标签页已关闭或连接中断。");
          return;
        }

        assignment.graceTimer = setTimeout(() => {
          assignment.graceTimer = null;
          if (disposed) return;
          if (assignment.activePortId === connId && !assignment.consumed && tabAssignments.has(tabId)) {
            finalizeTabFailure(tabId, assignment, record, "创作者标签页已关闭或连接中断。");
          }
        }, reconnectGraceMs);
      };

      if (port.onDisconnect && typeof port.onDisconnect.addListener === "function") {
        port.onDisconnect.addListener(onDisconnect);
      }

      // 全局流并发控制（常规最多 2 路并发；超过 512 MiB 的大视频独占全部槽位以单标签页串行传输防 OOM）
      const streamWeight =
        typeof record.sizeBytes === "number" && record.sizeBytes > serialStreamThresholdBytes
          ? maxConcurrentStreams
          : 1;
      if (streamSemaphore.isSaturated(streamWeight)) {
        assignment.queued = true;
        notifyFrameProgress(record, target.platform, "opened", "创作者页面已就绪，正在排队等待媒体流传输槽位…");
      }
      semaphoreTicket = streamSemaphore.acquire(streamWeight);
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

      try {
        assignment.streaming = true;
        const isArticleDispatch = record.modality === "article";
        const isImageSetDispatch = record.modality === "image_set";
        const isPodcastDispatch = record.modality === "podcast_episode";
        const isMusicDispatch = record.modality === "music_release";
        const isAudioDispatch = isPodcastDispatch || isMusicDispatch;
        const isNonVideoDispatch = isArticleDispatch || isImageSetDispatch || isAudioDispatch;
        notifyFrameProgress(
          record,
          target.platform,
          "uploading",
          isArticleDispatch
            ? "正在分块流式传输长文文档与元数据至创作者页面…"
            : (isImageSetDispatch
              ? "正在按序分块传输套图卡片与元数据至创作者页面…"
              : (isAudioDispatch
                ? "正在分块流式传输母带/播客音频与伴随资产至创作者页面…"
                : "正在分块流式传输成片与封面至创作者页面…")),
        );

        const recordAssets = Array.isArray(record.assets) ? record.assets : [];
        const hasExplicitTargetAssetSubset = Array.isArray(target.targetAssetKeys);
        const targetRequestsPoster =
          !hasExplicitTargetAssetSubset
          || target.targetAssetKeys.some(
            (k) => k === "poster" || k === "cover_image" || k === `poster:${target.platform}` || k === "poster:0",
          );
        const targetPosterAsset =
          targetRequestsPoster
            ? (recordAssets.find((a) => (a.role === "poster" || a.role === "cover_image") && a.assetKey === `poster:${target.platform}`)
              || recordAssets.find((a) => (a.role === "poster" || a.role === "cover_image") && (a.assetKey === "poster" || a.assetKey === "poster:0" || a.assetKey === "cover_image"))
              || null)
            : null;
        const effectivePosterUrl = targetRequestsPoster
          ? ((targetPosterAsset && targetPosterAsset.url) || target.posterUrl)
          : target.posterUrl;
        const posterRequested = target.customPoster === false ? false : Boolean(effectivePosterUrl);

        // F24：将 TASK_ASSIGNED 发送纳入同一 try/finally，Port 断连抛错时也能释放并发槽位
        port.postMessage({
          type: "TASK_ASSIGNED",
          dispatchId: record.dispatchId,
          modality: record.modality || "video",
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
            ...(typeof target.videoWidth === "number" ? { videoWidth: target.videoWidth } : {}),
            ...(typeof target.videoHeight === "number" ? { videoHeight: target.videoHeight } : {}),
            ...(typeof target.articleMarkdown === "string" && target.articleMarkdown.length > 0
              ? { articleMarkdown: target.articleMarkdown }
              : {}),
            ...(typeof target.doubleHashTag === "boolean" ? { doubleHashTag: target.doubleHashTag } : {}),
            ...(Array.isArray(target.targetAssetKeys)
              ? { targetAssetKeys: [...target.targetAssetKeys] }
              : {}),
            ...(Array.isArray(target.alternateTitles) && target.alternateTitles.length > 0
              ? { alternateTitles: [...target.alternateTitles] }
              : {}),
            ...(isPlainObject(target.articleRich)
              ? {
                  articleRich: {
                    fullHtml: target.articleRich.fullHtml,
                    plainText: target.articleRich.plainText,
                    summaryLead: target.articleRich.summaryLead,
                    segments: target.articleRich.segments.map((seg) => Object.assign({}, seg)),
                    sanitizedCounts: Object.assign({}, target.articleRich.sanitizedCounts),
                  },
                }
              : {}),
            ...(Array.isArray(target.imageCaptions) && target.imageCaptions.length > 0
              ? { imageCaptions: [...target.imageCaptions] }
              : {}),
            ...(isPlainObject(target.musicMetadata) ? { musicMetadata: Object.assign({}, target.musicMetadata) } : {}),
          },
        });

        const streamedAssetKeys = [];
        let primaryVideoAsset = null;

        if (!isNonVideoDispatch) {
          primaryVideoAsset =
            recordAssets.find((a) => a.role === "video" && a.ordinal === 0)
            || recordAssets.find((a) => a.role === "video")
            || null;
          const effectiveVideoUrl = (primaryVideoAsset && primaryVideoAsset.url) || record.videoUrl;
          const effectiveVideoFileName = (primaryVideoAsset && primaryVideoAsset.fileName) || record.videoFileName;
          const effectiveVideoMime = (primaryVideoAsset && primaryVideoAsset.mimeType) || record.mimeType;
          const effectiveVideoSize =
            primaryVideoAsset && typeof primaryVideoAsset.sizeBytes === "number" && primaryVideoAsset.sizeBytes > 0
              ? primaryVideoAsset.sizeBytes
              : record.sizeBytes;
          const effectiveVideoAssetKey = (primaryVideoAsset && primaryVideoAsset.assetKey) || "video:0";

          const shouldShareVideoCache =
            Array.isArray(record.targets)
            && record.targets.length >= 2
            && typeof effectiveVideoSize === "number"
            && effectiveVideoSize > 0
            && effectiveVideoSize <= MAX_CACHED_VIDEO_BYTES
            && effectiveVideoSize <= serialStreamThresholdBytes
            && effectiveVideoSize <= maxVideoBytes;

          let totalVideoBytes = 0;
          if (shouldShareVideoCache) {
            const cached = await acquireSharedCacheResource(
              dispatchVideoCache,
              record.dispatchId,
              MAX_CACHED_DISPATCH_VIDEOS,
              async (sharedSignal) => {
                const videoResponse = await fetchSameOriginMedia(
                  effectiveVideoUrl,
                  record.frameOrigin,
                  sharedSignal,
                );
                if (videoResponse.status !== 200) {
                  throw new Error(`读取工作台成片流失败（期望 HTTP 200，实际 HTTP ${videoResponse.status}）。`);
                }
                const rawVideoContentType =
                  videoResponse.headers && typeof videoResponse.headers.get === "function"
                    ? (videoResponse.headers.get("content-type") || "").split(";")[0].trim()
                    : "";
                if (!VIDEO_CONTENT_TYPE_RE.test(rawVideoContentType)) {
                  throw new Error(`拒绝非视频响应 Content-Type（${rawVideoContentType || "缺失"}）。`);
                }
                const contentLenRaw =
                  videoResponse.headers && typeof videoResponse.headers.get === "function"
                    ? videoResponse.headers.get("content-length")
                    : null;
                if (contentLenRaw !== null && contentLenRaw !== "") {
                  const declaredLen = Number(contentLenRaw);
                  if (Number.isFinite(declaredLen) && declaredLen > maxVideoBytes) {
                    throw new Error(`媒体体积（${declaredLen} 字节）超出安全上限（${maxVideoBytes} 字节），已拒绝加载。`);
                  }
                }
                let bytes;
                if (videoResponse.body && typeof videoResponse.body.getReader === "function") {
                  const reader = videoResponse.body.getReader();
                  const chunks = [];
                  let acc = 0;
                  try {
                    while (true) {
                      if (sharedSignal && sharedSignal.aborted) {
                        if (typeof reader.cancel === "function") await reader.cancel();
                        throw new Error("媒体分块传输已中止。");
                      }
                      const { value, done } = await reader.read();
                      if (done) break;
                      if (value && value.byteLength > 0) {
                        const u8 = value instanceof Uint8Array
                          ? value
                          : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
                        acc += u8.byteLength;
                        if (acc > maxVideoBytes) {
                          throw new Error(`媒体体积（${acc} 字节）超出安全上限（${maxVideoBytes} 字节），已拒绝加载。`);
                        }
                        chunks.push(u8);
                      }
                    }
                  } finally {
                    if (typeof reader.releaseLock === "function") reader.releaseLock();
                  }
                  bytes = new Uint8Array(acc);
                  let offset = 0;
                  for (let i = 0; i < chunks.length; i++) {
                    bytes.set(chunks[i], offset);
                    offset += chunks[i].byteLength;
                  }
                } else if (typeof videoResponse.arrayBuffer === "function") {
                  bytes = new Uint8Array(await videoResponse.arrayBuffer());
                } else {
                  throw new Error("成片响应体不支持读取。");
                }
                if (bytes.byteLength <= 0) {
                  throw new Error("读取到的成片媒体流为空（0 字节）。");
                }
                if (bytes.byteLength > maxVideoBytes) {
                  throw new Error(`媒体体积（${bytes.byteLength} 字节）超出安全上限（${maxVideoBytes} 字节），已拒绝加载。`);
                }
                if (bytes.byteLength !== effectiveVideoSize) {
                  throw new Error(
                    `成片媒体流字节数与权威声明不一致（期望 ${effectiveVideoSize} 字节，实际 ${bytes.byteLength} 字节）。`,
                  );
                }
                return { bytes, mimeType: rawVideoContentType || effectiveVideoMime };
              },
              abortController ? abortController.signal : null,
              () => disconnected || disposed,
            );
            if (disconnected) {
              throw new Error("媒体分块传输已中止。");
            }
            const cachedResponseLike = {
              headers: {
                get(name) {
                  const lower = String(name || "").toLowerCase();
                  if (lower === "content-type") return cached.mimeType;
                  if (lower === "content-length") return String(cached.bytes.byteLength);
                  return null;
                },
              },
              body: {
                getReader() {
                  let offset = 0;
                  return {
                    async read() {
                      if (offset >= cached.bytes.byteLength) {
                        return { value: undefined, done: true };
                      }
                      const nextEnd = Math.min(offset + maxRawChunkBytes, cached.bytes.byteLength);
                      const slice = cached.bytes.subarray(offset, nextEnd);
                      offset = nextEnd;
                      return { value: slice, done: false };
                    },
                    async cancel() {
                      offset = cached.bytes.byteLength;
                    },
                    releaseLock() {},
                  };
                },
              },
            };
            totalVideoBytes = await streamResponseInBase64Chunks(cachedResponseLike, {
              kind: "video",
              assetKey: effectiveVideoAssetKey,
              role: "video",
              ordinal: 0,
              fileName: effectiveVideoFileName,
              mimeType: cached.mimeType,
              maxRawChunkBytes,
              maxTotalBytes: maxVideoBytes,
              flowController,
              shouldAbort: () => disconnected,
              onMessage: (chunkMsg) => {
                if (!disconnected) port.postMessage(chunkMsg);
              },
            });
          } else {
            const videoResponse = await fetchSameOriginMedia(
              effectiveVideoUrl,
              record.frameOrigin,
              abortController ? abortController.signal : undefined,
            );
            // F23：未请求 Range 时必须收到完整 HTTP 200 响应，拒绝 206 部分响应
            if (videoResponse.status !== 200) {
              throw new Error(`读取工作台成片流失败（期望 HTTP 200，实际 HTTP ${videoResponse.status}）。`);
            }

            const rawVideoContentType =
              videoResponse.headers && typeof videoResponse.headers.get === "function"
                ? (videoResponse.headers.get("content-type") || "").split(";")[0].trim()
                : "";
            if (!VIDEO_CONTENT_TYPE_RE.test(rawVideoContentType)) {
              throw new Error(`拒绝非视频响应 Content-Type（${rawVideoContentType || "缺失"}）。`);
            }

            totalVideoBytes = await streamResponseInBase64Chunks(videoResponse, {
              kind: "video",
              assetKey: effectiveVideoAssetKey,
              role: "video",
              ordinal: 0,
              fileName: effectiveVideoFileName,
              mimeType: rawVideoContentType || effectiveVideoMime,
              maxRawChunkBytes,
              maxTotalBytes: maxVideoBytes,
              flowController,
              shouldAbort: () => disconnected,
              onMessage: (chunkMsg) => {
                if (!disconnected) port.postMessage(chunkMsg);
              },
            });
          }
          if (totalVideoBytes <= 0) {
            throw new Error("读取到的成片媒体流为空（0 字节）。");
          }
          // F23：权威 sizeBytes > 0 时严格核对实际累计字节数，截断响应绝不发送 MEDIA_STREAM_DONE
          if (typeof effectiveVideoSize === "number" && effectiveVideoSize > 0 && totalVideoBytes !== effectiveVideoSize) {
            throw new Error(
              `成片媒体流字节数与权威声明不一致（期望 ${effectiveVideoSize} 字节，实际 ${totalVideoBytes} 字节）。`,
            );
          }
          streamedAssetKeys.push(effectiveVideoAssetKey);
        }

        let posterStreamed = false;
        let posterFetchWarning = null;
        if (posterRequested && !disconnected) {
          try {
            const isSharedPosterAcrossTargets =
              Array.isArray(record.targets)
              && record.targets.length >= 2
              && (
                (targetPosterAsset && !String(targetPosterAsset.assetKey || "").startsWith("poster:"))
                || record.targets.filter((t) => ((targetPosterAsset && targetPosterAsset.url) || t.posterUrl) === effectivePosterUrl).length >= 2
              );

            if (isSharedPosterAcrossTargets) {
              const perDispatchMap = ensurePerDispatchAssetCacheMap(record.dispatchId);
              const posterCacheKey = `poster_shared:${effectivePosterUrl}`;
              const cachedPoster = await acquireSharedCacheResource(
                perDispatchMap,
                posterCacheKey,
                0,
                async (sharedSignal) => {
                  const resp = await fetchSameOriginMedia(effectivePosterUrl, record.frameOrigin, sharedSignal);
                  if (!resp.ok) {
                    throw new Error(`封面拉取返回 HTTP ${resp.status}`);
                  }
                  const headerMime =
                    resp.headers && typeof resp.headers.get === "function"
                      ? (resp.headers.get("content-type") || "").split(";")[0].trim()
                      : "";
                  if (!IMAGE_CONTENT_TYPE_RE.test(headerMime)) {
                    throw new Error(`拒绝非图片封面 Content-Type（${headerMime || "缺失"}）`);
                  }
                  let bytes;
                  if (resp.body && typeof resp.body.getReader === "function") {
                    const reader = resp.body.getReader();
                    const chunks = [];
                    let acc = 0;
                    try {
                      while (true) {
                        if (sharedSignal && sharedSignal.aborted) {
                          if (typeof reader.cancel === "function") await reader.cancel();
                          throw new Error("媒体分块传输已中止。");
                        }
                        const { value, done } = await reader.read();
                        if (done) break;
                        if (value && value.byteLength > 0) {
                          const u8 = value instanceof Uint8Array
                            ? value
                            : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
                          acc += u8.byteLength;
                          if (acc > maxPosterBytes) {
                            throw new Error(`封面体积（${acc} 字节）超出安全上限（${maxPosterBytes} 字节）`);
                          }
                          chunks.push(u8);
                        }
                      }
                    } finally {
                      if (typeof reader.releaseLock === "function") reader.releaseLock();
                    }
                    bytes = new Uint8Array(acc);
                    let offset = 0;
                    for (let c = 0; c < chunks.length; c++) {
                      bytes.set(chunks[c], offset);
                      offset += chunks[c].byteLength;
                    }
                  } else if (typeof resp.arrayBuffer === "function") {
                    bytes = new Uint8Array(await resp.arrayBuffer());
                  } else {
                    throw new Error("封面响应体不支持读取");
                  }
                  if (bytes.byteLength <= 0) {
                    throw new Error("封面流为空（0 字节）");
                  }
                  if (bytes.byteLength > maxPosterBytes) {
                    throw new Error(`封面体积（${bytes.byteLength} 字节）超出安全上限（${maxPosterBytes} 字节）`);
                  }
                  return { bytes, mimeType: headerMime };
                },
                abortController ? abortController.signal : null,
                () => disconnected || disposed,
              );
              if (disconnected) {
                throw new Error("媒体分块传输已中止。");
              }
              const ext = posterExtensionFromMime(cachedPoster.mimeType);
              const posterFileName =
                (targetPosterAsset && targetPosterAsset.fileName)
                || `${target.platform}-poster.${ext}`;
              const cachedPosterRespLike = {
                headers: {
                  get(name) {
                    const lower = String(name || "").toLowerCase();
                    if (lower === "content-type") return cachedPoster.mimeType;
                    if (lower === "content-length") return String(cachedPoster.bytes.byteLength);
                    return null;
                  },
                },
                body: {
                  getReader() {
                    let offset = 0;
                    return {
                      async read() {
                        if (offset >= cachedPoster.bytes.byteLength) {
                          return { value: undefined, done: true };
                        }
                        const nextEnd = Math.min(offset + maxRawChunkBytes, cachedPoster.bytes.byteLength);
                        const slice = cachedPoster.bytes.subarray(offset, nextEnd);
                        offset = nextEnd;
                        return { value: slice, done: false };
                      },
                      async cancel() {
                        offset = cachedPoster.bytes.byteLength;
                      },
                      releaseLock() {},
                    };
                  },
                },
              };
              const posterBytes = await streamResponseInBase64Chunks(cachedPosterRespLike, {
                kind: "poster",
                assetKey: (targetPosterAsset && targetPosterAsset.assetKey) || "poster",
                role: (targetPosterAsset && targetPosterAsset.role) || "poster",
                ordinal: 0,
                fileName: posterFileName,
                mimeType: cachedPoster.mimeType,
                preferResponseMimeType: true,
                maxRawChunkBytes,
                maxTotalBytes: maxPosterBytes,
                flowController,
                shouldAbort: () => disconnected,
                onMessage: (chunkMsg) => {
                  if (!disconnected) port.postMessage(chunkMsg);
                },
              });
              posterStreamed = posterBytes > 0;
            } else {
              const posterResponse = await fetchSameOriginMedia(
                effectivePosterUrl,
                record.frameOrigin,
                abortController ? abortController.signal : undefined,
              );
              if (posterResponse.ok) {
                const headerMime =
                  posterResponse.headers && typeof posterResponse.headers.get === "function"
                    ? (posterResponse.headers.get("content-type") || "").split(";")[0].trim()
                    : "";
                if (!IMAGE_CONTENT_TYPE_RE.test(headerMime)) {
                  posterFetchWarning = `拒绝非图片封面 Content-Type（${headerMime || "缺失"}）`;
                } else {
                  const ext = posterExtensionFromMime(headerMime);
                  const posterFileName =
                    (targetPosterAsset && targetPosterAsset.fileName)
                    || `${target.platform}-poster.${ext}`;
                  const posterBytes = await streamResponseInBase64Chunks(posterResponse, {
                    kind: "poster",
                    assetKey: (targetPosterAsset && targetPosterAsset.assetKey) || "poster",
                    role: (targetPosterAsset && targetPosterAsset.role) || "poster",
                    ordinal: 0,
                    fileName: posterFileName,
                    mimeType: headerMime,
                    preferResponseMimeType: true,
                    maxRawChunkBytes,
                    maxTotalBytes: maxPosterBytes,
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
                }
              } else {
                posterFetchWarning = `封面拉取返回 HTTP ${posterResponse.status}`;
              }
            }
          } catch (posterErr) {
            if (disconnected) throw posterErr;
            posterFetchWarning = posterErr instanceof Error ? posterErr.message : "封面拉取异常";
          }
        }

        if (posterStreamed) {
          streamedAssetKeys.push((targetPosterAsset && targetPosterAsset.assetKey) || "poster");
        }

        // 流式传输多模态资产（image_set / podcast_episode / music_release / article / video 附属资产 + 单次拉流多标签内存扇出）
        const effectiveAssetPool = [...recordAssets];
        if (
          isAudioDispatch
          && record.videoUrl
          && !effectiveAssetPool.some((a) => a.role === "audio_master" || a.assetKey === "audio_master")
        ) {
          effectiveAssetPool.unshift({
            assetKey: "audio_master",
            role: "audio_master",
            ordinal: 0,
            url: record.videoUrl,
            fileName: record.videoFileName || (isPodcastDispatch ? "frame-podcast.mp3" : "frame-master.wav"),
            mimeType: record.mimeType || "audio/mpeg",
            sizeBytes: record.sizeBytes,
            caption: null,
          });
        }

        let extraAssets;
        if ((isImageSetDispatch || isAudioDispatch || isArticleDispatch) && Array.isArray(target.targetAssetKeys)) {
          const assetByKey = new Map(effectiveAssetPool.map((a) => [a.assetKey, a]));
          extraAssets = [];
          for (let k = 0; k < target.targetAssetKeys.length; k++) {
            const reqKey = target.targetAssetKeys[k];
            const hit = assetByKey.get(reqKey);
            if (!hit || !hit.url) {
              throw new Error(`目标平台 ${target.platform} 选定的资产 ${reqKey} 缺失或地址无效。`);
            }
            if (posterStreamed && hit === targetPosterAsset) {
              continue;
            }
            const overrideCap =
              Array.isArray(target.imageCaptions) && typeof target.imageCaptions[k] === "string" && target.imageCaptions[k].trim()
                ? target.imageCaptions[k]
                : (hit.caption ?? null);
            extraAssets.push(Object.assign({}, hit, { ordinal: k, caption: overrideCap }));
          }
        } else {
          extraAssets = effectiveAssetPool
            .filter((a) => {
              if (a === primaryVideoAsset || (posterStreamed && a === targetPosterAsset)) return false;
              if ((a.role === "poster" || a.role === "cover_image") && a.assetKey.startsWith("poster:") && a.assetKey !== `poster:${target.platform}`) {
                return false;
              }
              return Boolean(a.url);
            })
            .sort((a, b) => a.ordinal - b.ordinal);
        }

        const totalExtraBytes = extraAssets.reduce(
          (sum, item) => sum + (typeof item.sizeBytes === "number" && item.sizeBytes > 0 ? item.sizeBytes : 0),
          0,
        );
        const shouldShareAssetCache =
          Array.isArray(record.targets)
          && record.targets.length >= 2
          && totalExtraBytes > 0
          && totalExtraBytes <= MAX_CACHED_VIDEO_BYTES;

        for (let i = 0; i < extraAssets.length && !disconnected; i++) {
          const extra = extraAssets[i];
          const isExtraImage =
            extra.role === "image_item" || extra.role === "inline_image" || extra.role === "poster" || extra.role === "cover_image";
          const isExtraAudio =
            extra.role === "audio_master" || extra.role === "audio_inst" || extra.role === "audio_instrumental";
          const isDocOrTextRole = extra.role === "doc_file" || extra.role === "lyrics_lrc";
          const capBytes = isExtraImage ? maxPosterBytes : maxVideoBytes;

          const verifyExtraHeaderMime = (rawMime) => {
            if (isExtraImage && !IMAGE_CONTENT_TYPE_RE.test(rawMime)) {
              throw new Error(`拒绝非图片资产 ${extra.assetKey} Content-Type（${rawMime || "缺失"}）。`);
            }
            if (isExtraAudio && !AUDIO_CONTENT_TYPE_RE.test(rawMime)) {
              throw new Error(`拒绝非音频资产 ${extra.assetKey} Content-Type（${rawMime || "缺失"}）。`);
            }
            if (extra.role === "video" && !VIDEO_CONTENT_TYPE_RE.test(rawMime)) {
              throw new Error(`拒绝非视频资产 ${extra.assetKey} Content-Type（${rawMime || "缺失"}）。`);
            }
            if (isDocOrTextRole && !DOC_AND_TEXT_CONTENT_TYPES.has(rawMime.toLowerCase())) {
              throw new Error(`拒绝非授权文档/文本资产 ${extra.assetKey} Content-Type（${rawMime || "缺失"}）。`);
            }
          };

          let extraBytes = 0;
          if (shouldShareAssetCache) {
            const perDispatchMap = ensurePerDispatchAssetCacheMap(record.dispatchId);

            const cachedAsset = await acquireSharedCacheResource(
              perDispatchMap,
              extra.assetKey,
              0,
              async (sharedSignal) => {
                const resp = await fetchSameOriginMedia(extra.url, record.frameOrigin, sharedSignal);
                if (resp.status !== 200) {
                  throw new Error(`读取资产 ${extra.assetKey} 失败（期望 HTTP 200，实际 HTTP ${resp.status}）。`);
                }
                const headerMime =
                  resp.headers && typeof resp.headers.get === "function"
                    ? (resp.headers.get("content-type") || "").split(";")[0].trim()
                    : "";
                verifyExtraHeaderMime(headerMime);

                let bytes;
                if (resp.body && typeof resp.body.getReader === "function") {
                  const reader = resp.body.getReader();
                  const chunks = [];
                  let acc = 0;
                  try {
                    while (true) {
                      if (sharedSignal && sharedSignal.aborted) {
                        if (typeof reader.cancel === "function") await reader.cancel();
                        throw new Error("媒体分块传输已中止。");
                      }
                      const { value, done } = await reader.read();
                      if (done) break;
                      if (value && value.byteLength > 0) {
                        const u8 = value instanceof Uint8Array
                          ? value
                          : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
                        acc += u8.byteLength;
                        if (acc > capBytes) {
                          throw new Error(`资产 ${extra.assetKey} 体积（${acc} 字节）超出安全上限（${capBytes} 字节）。`);
                        }
                        chunks.push(u8);
                      }
                    }
                  } finally {
                    if (typeof reader.releaseLock === "function") reader.releaseLock();
                  }
                  bytes = new Uint8Array(acc);
                  let offset = 0;
                  for (let c = 0; c < chunks.length; c++) {
                    bytes.set(chunks[c], offset);
                    offset += chunks[c].byteLength;
                  }
                } else if (typeof resp.arrayBuffer === "function") {
                  bytes = new Uint8Array(await resp.arrayBuffer());
                } else {
                  throw new Error(`资产 ${extra.assetKey} 响应体不支持读取。`);
                }

                if (bytes.byteLength <= 0 || bytes.byteLength > capBytes) {
                  throw new Error(`资产 ${extra.assetKey} 体积（${bytes.byteLength} 字节）超出有效范围。`);
                }
                if (typeof extra.sizeBytes === "number" && extra.sizeBytes > 0 && bytes.byteLength !== extra.sizeBytes) {
                  throw new Error(`资产 ${extra.assetKey} 实际流字节数（${bytes.byteLength}）与声明（${extra.sizeBytes}）不一致。`);
                }
                return { bytes, mimeType: headerMime || extra.mimeType };
              },
              abortController ? abortController.signal : null,
              () => disconnected || disposed,
            );
            if (disconnected) {
              throw new Error("媒体分块传输已中止。");
            }
            const cachedAssetResponseLike = {
              headers: {
                get(name) {
                  const lower = String(name || "").toLowerCase();
                  if (lower === "content-type") return cachedAsset.mimeType;
                  if (lower === "content-length") return String(cachedAsset.bytes.byteLength);
                  return null;
                },
              },
              body: {
                getReader() {
                  let offset = 0;
                  return {
                    async read() {
                      if (offset >= cachedAsset.bytes.byteLength) {
                        return { value: undefined, done: true };
                      }
                      const nextEnd = Math.min(offset + maxRawChunkBytes, cachedAsset.bytes.byteLength);
                      const slice = cachedAsset.bytes.subarray(offset, nextEnd);
                      offset = nextEnd;
                      return { value: slice, done: false };
                    },
                    async cancel() {
                      offset = cachedAsset.bytes.byteLength;
                    },
                    releaseLock() {},
                  };
                },
              },
            };

            extraBytes = await streamResponseInBase64Chunks(cachedAssetResponseLike, {
              kind: extra.assetKey,
              assetKey: extra.assetKey,
              role: extra.role,
              ordinal: extra.ordinal,
              caption: extra.caption ?? null,
              fileName: extra.fileName,
              mimeType: cachedAsset.mimeType,
              maxRawChunkBytes,
              maxTotalBytes: capBytes,
              flowController,
              shouldAbort: () => disconnected,
              onMessage: (chunkMsg) => {
                if (!disconnected) port.postMessage(chunkMsg);
              },
            });
          } else {
            const extraResp = await fetchSameOriginMedia(
              extra.url,
              record.frameOrigin,
              abortController ? abortController.signal : undefined,
            );
            if (extraResp.status !== 200) {
              throw new Error(`读取资产 ${extra.assetKey} 失败（期望 HTTP 200，实际 HTTP ${extraResp.status}）。`);
            }
            const extraHeaderMime =
              extraResp.headers && typeof extraResp.headers.get === "function"
                ? (extraResp.headers.get("content-type") || "").split(";")[0].trim()
                : "";
            verifyExtraHeaderMime(extraHeaderMime);
            extraBytes = await streamResponseInBase64Chunks(extraResp, {
              kind: extra.assetKey,
              assetKey: extra.assetKey,
              role: extra.role,
              ordinal: extra.ordinal,
              caption: extra.caption ?? null,
              fileName: extra.fileName,
              mimeType: extraHeaderMime || extra.mimeType,
              maxRawChunkBytes,
              maxTotalBytes: capBytes,
              flowController,
              shouldAbort: () => disconnected,
              onMessage: (chunkMsg) => {
                if (!disconnected) port.postMessage(chunkMsg);
              },
            });
          }
          if (extraBytes <= 0 || (typeof extra.sizeBytes === "number" && extra.sizeBytes > 0 && extraBytes !== extra.sizeBytes)) {
            throw new Error(`资产 ${extra.assetKey} 实际流字节数（${extraBytes}）与声明（${extra.sizeBytes}）不一致。`);
          }
          streamedAssetKeys.push(extra.assetKey);
        }

        if (!disconnected) {
          port.postMessage({
            type: "MEDIA_STREAM_DONE",
            modality: record.modality || "video",
            posterRequested,
            posterStreamed,
            posterFetchWarning,
            streamedAssetKeys,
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

    async function handleBridgeDispatchAsync(message, sender) {
      const fallbackDispatchId =
        isPlainObject(message.payload) && typeof message.payload.dispatchId === "string"
          ? message.payload.dispatchId.trim()
          : "";
      const fallbackToken = typeof message.bridgeToken === "string" ? message.bridgeToken : "";

      const envCheck = validatePageDispatchEnvelope(message, sender);
      if (!envCheck.ok) {
        return {
          ok: false,
          dispatchId: fallbackDispatchId,
          bridgeToken: fallbackToken,
          error: envCheck.error,
        };
      }

      const envelope = envCheck.envelope;
      const originAllowed = await isSenderOriginAllowed(envelope.frameOrigin);
      if (!originAllowed) {
        return {
          ok: false,
          dispatchId: envelope.dispatchId,
          bridgeToken: envelope.bridgeToken,
          error: `拒绝未授权来源（${envelope.frameOrigin}）的分发请求：请先在扩展弹窗授权当前 Frame 工作台地址。`,
        };
      }

      await ensureRuntimeHydrated();

      // P1-1 / F07 投递单幂等重放：核验同源及票据，绑定新 tabId/bridgeToken，先回 ACK 再异步回放 PROGRESS
      const existing = dispatches.get(envelope.dispatchId);
      if (existing && !existing.expired && nowFn() <= existing.expiresAtMs) {
        if (existing.frameOrigin !== envelope.frameOrigin) {
          return {
            ok: false,
            dispatchId: envelope.dispatchId,
            bridgeToken: envelope.bridgeToken,
            error: "该分发单归属来源不匹配，已拒绝访问。",
          };
        }
        const canonicalEnvelopeTicket = envelope.dispatchTicket || envelope.videoTicket;
        const incomingTicketDigest = await computeTicketDigest(canonicalEnvelopeTicket);
        const ticketMismatch =
          (typeof existing.dispatchTicket === "string" && existing.dispatchTicket.length > 0 && envelope.dispatchTicket && existing.dispatchTicket !== envelope.dispatchTicket)
          || (typeof existing.videoTicket === "string" && existing.videoTicket.length > 0 && envelope.videoTicket && existing.videoTicket !== envelope.videoTicket)
          || (typeof existing.videoTicketDigest === "string" && existing.videoTicketDigest.length > 0 && existing.videoTicketDigest !== incomingTicketDigest);
        if (ticketMismatch) {
          return {
            ok: false,
            dispatchId: envelope.dispatchId,
            bridgeToken: envelope.bridgeToken,
            error: "该分发单票据与既有记录不匹配，已拒绝重放。",
          };
        }

        const freshToken = envelope.bridgeToken;
        existing.frameTabId = envelope.frameTabId;
        if (!isRecordTerminal(existing)) {
          existing.bridgeToken = freshToken;
        }
        void persistRuntimeState();

        const replayTargets = existing.targets.map((t) => ({
          platform: t.platform,
          status: t.status,
          note: t.note,
          tabId: t.tabId,
        }));

        // F-43：纳入受控延迟调度器，确保 dispose() 后不会触发残留回放
        scheduleDeferredTimer(() => {
          for (const target of replayTargets) {
            void sendTargetProgressMessage(existing, target.platform, target.status, target.note, freshToken);
          }
        }, 0);

        return {
          ok: true,
          dispatchId: existing.dispatchId,
          bridgeToken: freshToken,
          alreadyRegistered: true,
          awaitingConfirmation: existing.confirmationState === "pending",
          targets: replayTargets,
        };
      }

      let serverDispatch;
      try {
        serverDispatch = await fetchAuthoritativeDispatch(envelope);
      } catch (err) {
        return {
          ok: false,
          dispatchId: envelope.dispatchId,
          bridgeToken: envelope.bridgeToken,
          error: err instanceof Error ? err.message : "拉取服务端权威分发单失败。",
        };
      }

      const serverValidation = validateAuthoritativeServerDispatch(serverDispatch, envelope, {
        maxVideoBytes,
        maxPosterBytes,
        nowMs: nowFn(),
      });
      if (!serverValidation.ok) {
        return {
          ok: false,
          dispatchId: envelope.dispatchId,
          bridgeToken: envelope.bridgeToken,
          error: serverValidation.error,
        };
      }

      const record = serverValidation.normalized;
      record.videoTicketDigest = await computeTicketDigest(record.dispatchTicket || record.videoTicket);
      // 如果旧记录已过期，移除后再注册新记录；否则若并发竞态期间已注册则按幂等返回
      if (dispatches.has(record.dispatchId)) {
        const current = dispatches.get(record.dispatchId);
        if (current && !current.expired && nowFn() <= current.expiresAtMs) {
          return {
            ok: true,
            dispatchId: current.dispatchId,
            bridgeToken: envelope.bridgeToken,
            alreadyRegistered: true,
            awaitingConfirmation: current.confirmationState === "pending",
          };
        }
        dispatches.delete(record.dispatchId);
        const oldIdx = dispatchOrder.indexOf(record.dispatchId);
        if (oldIdx !== -1) dispatchOrder.splice(oldIdx, 1);
      }

      registerDispatch(record);

      // F04：若服务端权威分发单所有目标已达终态，直接脱敏并返回，不再弹窗或打开创作者标签页
      if (isRecordTerminal(record)) {
        const tokenBeforeScrub = record.bridgeToken;
        scrubSensitiveFieldsIfTerminal(record);
        void persistRuntimeState();
        return {
          ok: true,
          dispatchId: record.dispatchId,
          bridgeToken: tokenBeforeScrub,
          targets: record.targets.map((t) => ({
            platform: t.platform,
            status: t.status,
            note: t.note,
            tabId: t.tabId,
          })),
        };
      }

      // 红队校准 #1：检查目标平台是否包含尚未获得浏览器主机权限的扩展创作者域名（解决跨进程 IPC 丢失 User Gesture）
      const permCheck = await inspectRequiredCreatorPermissions(record.targets, record.modality);
      record.optionalPlatforms = permCheck.requiredPlatforms;

      if (permCheck.missingOrigins.length > 0) {
        record.confirmationState = "pending";
        record.confirmReason = record.mode === "auto_submit" ? "permissions_and_auto_submit" : "permissions_only";
        record.requiredOrigins = permCheck.missingOrigins;
        record.requiredOriginPatterns = permCheck.missingOriginPatterns;
        record.missingPlatforms = permCheck.missingPlatforms;
        const confirmWin = await openAutoSubmitConfirmationWindow(record);
        if (!confirmWin.ok) {
          return {
            ok: false,
            dispatchId: record.dispatchId,
            bridgeToken: envelope.bridgeToken,
            error: confirmWin.error,
          };
        }
        return {
          ok: true,
          dispatchId: record.dispatchId,
          bridgeToken: record.bridgeToken,
          awaitingConfirmation: true,
          awaitingPermissions: true,
        };
      }

      // 若已获授权的扩展创作者平台存在，确保打开标签页前已挂载 adapters.js + content-creators.js
      if (permCheck.requiredPlatforms.length > 0) {
        try {
          const reg = await registerOptionalCreatorOrigins(permCheck.requiredPlatforms, { modality: record.modality });
          if (!reg.ok) {
            const msg = reg.error || "注册扩展创作者内容脚本失败，已安全取消本次分发。";
            for (const target of record.targets) {
              if (!TERMINAL_TARGET_STATUSES.has(target.status)) {
                notifyFrameProgress(record, target.platform, "failed", msg);
              }
            }
            return {
              ok: false,
              dispatchId: record.dispatchId,
              bridgeToken: envelope.bridgeToken,
              error: msg,
            };
          }
        } catch (err) {
          const msg = err instanceof Error ? `注册创作者内容脚本失败：${err.message}` : "注册创作者内容脚本失败。";
          for (const target of record.targets) {
            if (!TERMINAL_TARGET_STATUSES.has(target.status)) {
              notifyFrameProgress(record, target.platform, "failed", msg);
            }
          }
          return {
            ok: false,
            dispatchId: record.dispatchId,
            bridgeToken: envelope.bridgeToken,
            error: msg,
          };
        }
      }

      // P0-1：auto_submit 必须经扩展独立确认窗口人工确认，绝不直接打开创作者标签页并点击发布！
      if (record.mode === "auto_submit") {
        record.confirmationState = "pending";
        record.confirmReason = "auto_submit_only";
        const confirmWin = await openAutoSubmitConfirmationWindow(record);
        if (!confirmWin.ok) {
          return {
            ok: false,
            dispatchId: record.dispatchId,
            bridgeToken: envelope.bridgeToken,
            error: confirmWin.error,
          };
        }
        return {
          ok: true,
          dispatchId: record.dispatchId,
          bridgeToken: record.bridgeToken,
          awaitingConfirmation: true,
        };
      }

      // F-43：使用受控延迟调度器，确保 dispose() 后绝不再异步创建孤儿创作者标签页
      scheduleDeferredTimer(() => {
        void openCreatorTabsForDispatch(record);
      }, 0);
      return {
        ok: true,
        dispatchId: record.dispatchId,
        bridgeToken: record.bridgeToken,
      };
    }

    function handleRuntimeMessage(message, sender, sendResponse) {
      if (!isPlainObject(message)) return false;

      if (message.channel === FRAME_CN_PUBLISHER_CHANNEL && message.type === "FRAME_BRIDGE_PING") {
        const senderOrigin = resolveSenderOrigin(sender);
        if (!senderOrigin || !isPlainObject(sender) || !isPlainObject(sender.tab)) {
          sendResponse({ ok: false, error: "拒绝未授权来源的探测请求。" });
          return false;
        }
        void isSenderOriginAllowed(senderOrigin).then((allowed) => {
          if (!allowed) {
            sendResponse({ ok: false, error: "当前页面来源未获扩展授权。" });
            return;
          }
          sendResponse({
            ok: true,
            version: FRAME_CN_PUBLISHER_VERSION,
            capabilities: CAPABILITIES,
          });
        });
        return true;
      }

      if (message.channel === FRAME_CN_PUBLISHER_CHANNEL && message.type === "FRAME_BRIDGE_DISPATCH") {
        void handleBridgeDispatchAsync(message, sender)
          .then((res) => sendResponse(res))
          .catch((err) => {
            sendResponse({
              ok: false,
              dispatchId:
                isPlainObject(message.payload) && typeof message.payload.dispatchId === "string"
                  ? message.payload.dispatchId
                  : "",
              bridgeToken: typeof message.bridgeToken === "string" ? message.bridgeToken : "",
              error: err instanceof Error ? err.message : "分发请求处理异常。",
            });
          });
        return true;
      }

      // 扩展独立确认弹窗消息：严格限定仅允许扩展自身 confirm.html 调用
      if (message.type === "GET_CONFIRM_DISPATCH" || message.type === "RESOLVE_AUTO_SUBMIT_CONFIRM") {
        if (!isExtensionConfirmSender(sender, chromeApi)) {
          sendResponse({ ok: false, error: "仅允许扩展自动发布确认窗口调用该操作。" });
          return false;
        }

        const dispatchId = typeof message.dispatchId === "string" ? message.dispatchId.trim() : "";
        if (message.type === "GET_CONFIRM_DISPATCH") {
          void ensureRuntimeHydrated().then(() => {
            const record = dispatches.get(dispatchId);
            const pending = pendingConfirmations.get(dispatchId);
            if (!record || !pending || record.confirmationState !== "pending") {
              sendResponse({ ok: false, error: "未找到待确认的分发任务，可能已取消或超时。" });
              return;
            }
            const currentMs = nowFn();
            if (
              record.expired
              || currentMs > record.expiresAtMs
              || (typeof pending.expiresAtMs === "number" && currentMs > pending.expiresAtMs)
            ) {
              cancelPendingConfirmation(record, "自动发布确认弹窗已超时或分发单已过期，已安全取消自动发布。", true);
              sendResponse({ ok: false, error: "自动发布确认弹窗已超时，已安全取消本次发布。" });
              return;
            }
            sendResponse({
              ok: true,
              confirm: {
                dispatchId: record.dispatchId,
                frameOrigin: record.frameOrigin,
                modality: record.modality || "video",
                videoFileName: record.videoFileName,
                mode: record.mode,
                confirmReason: record.confirmReason || (record.mode === "auto_submit" ? "auto_submit_only" : "permissions_only"),
                requiresAutoSubmitConfirm: record.mode === "auto_submit",
                requiredOrigins: Array.isArray(record.requiredOrigins) ? record.requiredOrigins : [],
                requiredOriginPatterns: Array.isArray(record.requiredOriginPatterns) ? record.requiredOriginPatterns : [],
                missingPlatforms: Array.isArray(record.missingPlatforms) ? record.missingPlatforms : [],
                scheduledPublishAt: record.scheduledPublishAt,
                scheduledBeijingTime: formatScheduledDateTime(record.scheduledPublishAt),
                expiresAt: record.expiresAt,
                targets: record.targets.map((t) => ({
                  platform: t.platform,
                  label: PLATFORM_LABELS[t.platform] || t.platform,
                  title: t.title,
                  requiresPermission: Boolean(
                    Array.isArray(record.missingPlatforms)
                    && record.missingPlatforms.some((m) => m && m.platform === t.platform),
                  ),
                })),
              },
            });
          });
          return true;
        }

        if (message.type === "RESOLVE_AUTO_SUBMIT_CONFIRM") {
          void ensureRuntimeHydrated()
            .then(() => resolveDispatchConfirmationAsync(dispatchId, message.decision))
            .then((res) => sendResponse(res))
            .catch((err) => sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : "处理确认决策异常。",
            }));
          return true;
        }
      }

      if (
        message.type === "REGISTER_CUSTOM_WORKBENCH_ORIGIN"
        || message.type === "REVOKE_CUSTOM_WORKBENCH_ORIGIN"
        || message.type === "REGISTER_OPTIONAL_CREATOR_ORIGINS"
        || message.type === "REVOKE_OPTIONAL_CREATOR_ORIGINS"
        || message.type === "GET_CREATOR_PERMISSIONS_STATE"
        || message.type === "GET_POPUP_STATE"
        || message.type === "CLEAR_POPUP_HISTORY"
        || message.type === "FOCUS_CREATOR_TAB"
      ) {
        if (!isExtensionPopupSender(sender)) {
          sendResponse({ ok: false, error: "仅允许扩展管理界面调用该操作。" });
          return false;
        }
      }

      if (message.type === "REGISTER_OPTIONAL_CREATOR_ORIGINS") {
        void registerOptionalCreatorOrigins(message.platforms)
          .then((res) => sendResponse(res))
          .catch((err) => sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : "注册扩展创作者后台脚本失败。",
          }));
        return true;
      }

      if (message.type === "REVOKE_OPTIONAL_CREATOR_ORIGINS") {
        void revokeOptionalCreatorOrigins(message.platforms)
          .then((res) => sendResponse(res))
          .catch((err) => sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : "撤销扩展创作者后台脚本失败。",
          }));
        return true;
      }

      if (message.type === "GET_CREATOR_PERMISSIONS_STATE") {
        void getCreatorPermissionsState()
          .then((items) => sendResponse({ ok: true, creatorPermissions: items }))
          .catch((err) => sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : "读取创作者权限状态失败。",
          }));
        return true;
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
          // F04：清空弹窗历史仅隐藏已完成记录，绝不删除活跃去重记录与 submitAttemptedAt 防重锁
          for (const record of dispatches.values()) {
            const hasInFlight =
              record.confirmationState === "pending"
              || record.targets.some((t) => t.status === "opened" || t.status === "uploading");
            if (!hasInFlight) {
              record.hiddenFromPopup = true;
            }
          }
          return persistRuntimeState();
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
            if (assignment) assignment.lastHeartbeatAt = nowFn();
          }
          return;
        }

        if (msg.type === "HEARTBEAT") {
          void ensureRuntimeHydrated().then(() => {
            if (tabId !== null) {
              const assignment = tabAssignments.get(tabId);
              if (assignment) {
                assignment.lastHeartbeatAt = nowFn();
              }
            }
            if (chromeApi && chromeApi.storage && chromeApi.storage.session) {
              try {
                void chromeApi.storage.session.get(SESSION_STORAGE_KEY);
              } catch (_err) {
                // ignore
              }
            }
          });
          return;
        }

        // P1-2 / F03：在点击发布按钮前可靠持久化 submitAttemptedAt，storage.local 失败则拒绝自动点击
        if (msg.type === "SUBMIT_ATTEMPTING") {
          void ensureRuntimeHydrated().then(async () => {
            if (tabId === null) {
              port.postMessage({ type: "SUBMIT_ATTEMPT_ACK", allowed: false, reason: "无效的创作者标签页上下文。" });
              return;
            }
            const assignment = tabAssignments.get(tabId);
            if (!assignment || assignment.consumed) {
              port.postMessage({ type: "SUBMIT_ATTEMPT_ACK", allowed: false, reason: DUPLICATE_SUBMIT_GUARD_NOTE });
              return;
            }
            const record = dispatches.get(assignment.dispatchId);
            const target = record
              ? record.targets.find((item) => item.platform === assignment.platform)
              : null;
            if (!record || !target || record.expired || nowFn() > record.expiresAtMs) {
              port.postMessage({
                type: "SUBMIT_ATTEMPT_ACK",
                allowed: false,
                reason: "分发任务已超过有效期，已阻止自动点击发布。",
              });
              return;
            }
            if (record.mode !== "auto_submit" || record.confirmationState !== "approved") {
              port.postMessage({
                type: "SUBMIT_ATTEMPT_ACK",
                allowed: false,
                reason: "未获得扩展侧自动发布确认，已阻止自动点击发布。",
              });
              return;
            }
            if (target.submitAttemptedAt) {
              port.postMessage({
                type: "SUBMIT_ATTEMPT_ACK",
                allowed: false,
                reason: DUPLICATE_SUBMIT_GUARD_NOTE,
              });
              return;
            }
            target.submitAttemptedAt = new Date(nowFn()).toISOString();
            const persisted = await persistRuntimeState();
            if (!persisted || !persisted.localOk) {
              port.postMessage({
                type: "SUBMIT_ATTEMPT_ACK",
                allowed: false,
                reason: "持久化防重锁失败，已停止自动提交以避免重复发布",
              });
              return;
            }
            port.postMessage({ type: "SUBMIT_ATTEMPT_ACK", allowed: true });
          });
          return;
        }

        if (msg.type === "CREATOR_TAB_READY") {
          void ensureRuntimeHydrated().then(() => {
            // 子框架（allFrames: true 挂载时 frameId > 0）不得抢占或中断顶层创作者窗口的流传输任务
            if (tabId === null || (port.sender && typeof port.sender.frameId === "number" && port.sender.frameId !== 0)) {
              port.postMessage({ type: "NO_ACTIVE_TASK" });
              return;
            }
            const assignment = tabAssignments.get(tabId);
            if (!assignment || assignment.consumed) {
              port.postMessage({ type: "NO_ACTIVE_TASK" });
              return;
            }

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

            if (record.expired || nowFn() > record.expiresAtMs) {
              finalizeTabFailure(tabId, assignment, record, "分发任务已超过有效期，请回到 Frame 工作台重新发起分发。");
              port.postMessage({ type: "TASK_ABORTED", reason: "分发任务已超过有效期。" });
              return;
            }

            // P1-2：若该目标此前已触发过提交，页面刷新或 Service Worker 重启后绝不再重跑适配器或二次点击发布
            if (target.submitAttemptedAt) {
              clearAssignmentGraceTimer(assignment);
              assignment.consumed = true;
              assignment.streaming = false;
              assignment.queued = false;
              tabAssignments.delete(tabId);
              notifyFrameProgress(record, target.platform, "prefilled", DUPLICATE_SUBMIT_GUARD_NOTE);
              port.postMessage({ type: "TASK_ABORTED", reason: DUPLICATE_SUBMIT_GUARD_NOTE });
              return;
            }

            const allowedCreatorOrigins = CREATOR_ORIGIN_LIST_BY_PLATFORM[target.platform] || [];
            const portOrigin = resolveSenderOrigin(port.sender) || extractHttpOrigin(msg.url);
            if (!portOrigin || !allowedCreatorOrigins.includes(portOrigin)) {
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
          void ensureRuntimeHydrated().then(() => {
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
          });
        }
      });
    }

    function handleTabRemoved(closedTabId) {
      void ensureRuntimeHydrated().then(() => {
        const assignment = tabAssignments.get(closedTabId);
        if (!assignment) return;
        const record = dispatches.get(assignment.dispatchId);
        if (record) {
          const target = record.targets.find((item) => item.platform === assignment.platform);
          if (target && target.submitAttemptedAt) {
            clearAssignmentGraceTimer(assignment);
            assignment.consumed = true;
            tabAssignments.delete(closedTabId);
            notifyFrameProgress(record, target.platform, "prefilled", DUPLICATE_SUBMIT_GUARD_NOTE);
            return;
          }
          finalizeTabFailure(closedTabId, assignment, record, "创作者标签页已关闭或连接中断。");
        } else {
          clearAssignmentGraceTimer(assignment);
          tabAssignments.delete(closedTabId);
        }
      });
    }

    function handleTabUpdated(updatedTabId, changeInfo) {
      if (!changeInfo || changeInfo.status !== "loading") return;
      void ensureRuntimeHydrated().then(() => {
        const assignment = tabAssignments.get(updatedTabId);
        if (!assignment || assignment.consumed) return;
        const record = dispatches.get(assignment.dispatchId);
        const target = record
          ? record.targets.find((item) => item.platform === assignment.platform)
          : null;
        if (!record || !target) return;
        if (target.submitAttemptedAt) {
          clearAssignmentGraceTimer(assignment);
          assignment.consumed = true;
          tabAssignments.delete(updatedTabId);
          notifyFrameProgress(record, target.platform, "prefilled", DUPLICATE_SUBMIT_GUARD_NOTE);
        }
      });
    }

    function handleWindowRemoved(closedWindowId) {
      void ensureRuntimeHydrated().then(() => {
        for (const [dispatchId, pending] of pendingConfirmations.entries()) {
          if (pending.windowId === closedWindowId) {
            const record = dispatches.get(dispatchId);
            if (record) {
              const closeMsg = record.confirmReason === "permissions_only"
                ? "创作者后台域名授权窗口已关闭，已安全取消本次分发，未打开任何创作者页面。"
                : "自动发布确认窗口已关闭，已安全取消本次发布，未打开任何创作者页面。";
              cancelPendingConfirmation(record, closeMsg, false);
            } else {
              clearPendingConfirmation(dispatchId, false);
            }
            break;
          }
        }
      });
    }

    function handleAlarm(alarm) {
      if (!alarm || typeof alarm.name !== "string") return;
      if (!alarm.name.startsWith(CONFIRM_ALARM_PREFIX)) return;
      const dispatchId = alarm.name.slice(CONFIRM_ALARM_PREFIX.length);
      if (!dispatchId) return;
      void ensureRuntimeHydrated().then(() => {
        const record = dispatches.get(dispatchId);
        if (record && record.confirmationState === "pending" && pendingConfirmations.has(dispatchId)) {
          const timeoutMsg = record.confirmReason === "permissions_only"
            ? "创作者后台域名授权确认已超时，已安全取消本次分发，未打开任何创作者页面。"
            : "自动发布确认弹窗已超时未确认，已安全取消本次发布，未打开任何创作者页面。";
          cancelPendingConfirmation(record, timeoutMsg, true);
        }
      });
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      for (const timerId of deferredTimers) {
        clearTimeout(timerId);
      }
      deferredTimers.clear();
      for (const assignment of tabAssignments.values()) {
        clearAssignmentGraceTimer(assignment);
        if (typeof assignment.abortCurrentPort === "function") {
          const abortFn = assignment.abortCurrentPort;
          assignment.abortCurrentPort = null;
          try {
            abortFn();
          } catch (_err) {
            // 销毁休眠实例连接时忽略断开异常
          }
        }
      }
      for (const pending of pendingConfirmations.values()) {
        if (pending && pending.timer !== null) {
          clearTimeout(pending.timer);
          pending.timer = null;
        }
      }
      for (const videoEntry of dispatchVideoCache.values()) {
        if (videoEntry && !videoEntry.settled && videoEntry.sharedAbortController) {
          try {
            videoEntry.sharedAbortController.abort();
          } catch (_vAbortErr) {
            // 销毁控制器时忽略重复中止异常
          }
        }
      }
      for (const perDispatchMap of dispatchAssetCache.values()) {
        if (perDispatchMap && typeof perDispatchMap.values === "function") {
          for (const assetEntry of perDispatchMap.values()) {
            if (assetEntry && !assetEntry.settled && assetEntry.sharedAbortController) {
              try {
                assetEntry.sharedAbortController.abort();
              } catch (_aAbortErr) {
                // 销毁控制器时忽略重复中止异常
              }
            }
          }
        }
      }
      tabAssignments.clear();
      pendingConfirmations.clear();
      dispatches.clear();
      dispatchOrder.length = 0;
      dispatchVideoCache.clear();
      dispatchAssetCache.clear();
      hydrationPromise = null;
    }

    function attach() {
      if (!chromeApi || !chromeApi.runtime) return;
      if (typeof chromeApi.__registerControllerDisposer === "function") {
        chromeApi.__registerControllerDisposer(dispose);
      }
      if (chromeApi.runtime.onMessage && typeof chromeApi.runtime.onMessage.addListener === "function") {
        chromeApi.runtime.onMessage.addListener(handleRuntimeMessage);
      }
      if (chromeApi.runtime.onConnect && typeof chromeApi.runtime.onConnect.addListener === "function") {
        chromeApi.runtime.onConnect.addListener(handlePortConnect);
      }
      if (chromeApi.runtime.onInstalled && typeof chromeApi.runtime.onInstalled.addListener === "function") {
        chromeApi.runtime.onInstalled.addListener(() => {
          void restoreAuthorizedWorkbenchOrigins();
          void restoreAuthorizedCreatorOrigins();
        });
      }
      if (chromeApi.runtime.onStartup && typeof chromeApi.runtime.onStartup.addListener === "function") {
        chromeApi.runtime.onStartup.addListener(() => {
          void restoreAuthorizedWorkbenchOrigins();
          void restoreAuthorizedCreatorOrigins();
        });
      }
      if (chromeApi.tabs && chromeApi.tabs.onRemoved && typeof chromeApi.tabs.onRemoved.addListener === "function") {
        chromeApi.tabs.onRemoved.addListener(handleTabRemoved);
      }
      if (chromeApi.tabs && chromeApi.tabs.onUpdated && typeof chromeApi.tabs.onUpdated.addListener === "function") {
        chromeApi.tabs.onUpdated.addListener(handleTabUpdated);
      }
      if (chromeApi.windows && chromeApi.windows.onRemoved && typeof chromeApi.windows.onRemoved.addListener === "function") {
        chromeApi.windows.onRemoved.addListener(handleWindowRemoved);
      }
      if (chromeApi.alarms && chromeApi.alarms.onAlarm && typeof chromeApi.alarms.onAlarm.addListener === "function") {
        chromeApi.alarms.onAlarm.addListener(handleAlarm);
      }
    }

    return {
      attach,
      dispose,
      handleRuntimeMessage,
      handlePortConnect,
      handleTabRemoved,
      handleTabUpdated,
      handleWindowRemoved,
      handleAlarm,
      ensureRuntimeHydrated,
      registerCustomWorkbenchOrigin,
      revokeCustomWorkbenchOrigin,
      restoreAuthorizedWorkbenchOrigins,
      registerOptionalCreatorOrigins,
      revokeOptionalCreatorOrigins,
      restoreAuthorizedCreatorOrigins,
      getCreatorPermissionsState,
      resolveDispatchConfirmationAsync,
      resolveAutoSubmitConfirmation,
      getPopupState,
      _state: {
        dispatches,
        tabAssignments,
        pendingConfirmations,
        streamSemaphore,
      },
    };
  }

  root.FrameCnPublisherBackground = {
    BUILTIN_WORKBENCH_ORIGINS,
    AUTHORIZED_ORIGINS_STORAGE_KEY,
    AUTHORIZED_CREATOR_ORIGINS_STORAGE_KEY,
    RUNTIME_LOCAL_STORAGE_KEY,
    BRIDGE_TOKEN_RE,
    VIDEO_TICKET_PATH_RE,
    POSTER_TICKET_PATH_RE,
    ASSET_TICKET_PATH_RE,
    DISPATCH_TICKET_PATH_RE,
    RECEIPTS_TICKET_PATH_RE,
    CAPABILITIES,
    PLATFORM_LABELS,
    MAX_PROGRESS_NOTE_CHARS,
    sanitizeProgressNote,
    classifyWorkbenchOrigin,
    scriptIdForOrigin,
    creatorScriptIdForOrigin,
    getOptionalCreatorOriginsForPlatforms,
    resolveSameOriginMediaUrl,
    resolveTicketMediaUrl,
    validateCreatorUploadUrl,
    validatePageDispatchEnvelope,
    validateAuthoritativeServerDispatch,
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
