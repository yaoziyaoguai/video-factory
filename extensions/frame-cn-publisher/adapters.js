/**
 * Frame 国内多平台分发助手 — 分块编解码器、滑动窗口流控与五大官方创作者后台 DOM 适配器
 *
 * 设计约束：
 * 1. 纯标准 JavaScript（无构建依赖），同时兼容 Chrome/Edge MV3 Service Worker、
 *    Isolated World Content Script 以及 Node + JSDOM 离线自动化单测；
 * 2. 绝不注入任何反风控或抹除浏览器特征的灰产逻辑，
 *    绝不自动操作登录框、二维码或任何验证码/人机挑战；
 * 3. prefill_review 模式下（无论是否包含定时时间）绝对禁止点击任何平台的最终发布按钮，
 *    也绝不替用户勾选原创声明法律协议；
 * 4. auto_submit 模式下仅使用高置信度平台选择器、强制定时回读核验（fail-closed）与提交前持久化锁。
 */
(function (root) {
  "use strict";

  const FRAME_CN_PUBLISHER_CHANNEL = "frame-cn-publisher";
  const FRAME_CN_PUBLISHER_VERSION = "1.0.0";
  const MEDIA_STREAM_PORT_NAME = "frame-cn-media-stream";

  /** Chrome MV3 Port JSON 单消息上限控制在 4 MiB（4,194,304 字节）以内。 */
  const MAX_WIRE_CHUNK_BYTES = 4 * 1024 * 1024;
  /**
   * 原始二进制切块上限：3,144,960 字节（3 的整数倍，小于 3 MiB）。
   * Base64 编码后长度为 4,193,280 字节，加上 JSON 包络总长度约 4,193,345 字节 <= 4 MiB。
   */
  const RAW_MEDIA_CHUNK_BYTES = 3 * 1024 * 1024 - 768;
  /** 默认单连接在途未确认 MEDIA_CHUNK 滑动窗口上限（<= 2 块，即在途 Base64 <= 8 MiB）。 */
  const DEFAULT_MAX_IN_FLIGHT_CHUNKS = 2;
  /** 默认视频流字节上限：2 GiB（配合 > 512 MiB 自动单标签页串行传输，防止多标签页同时拼装大文件 OOM）。 */
  const MAX_VIDEO_STREAM_BYTES = 2 * 1024 * 1024 * 1024;
  /** 大视频串行传输阈值：超过 512 MiB 时后台自动切换为单标签页串行流式注入。 */
  const LARGE_VIDEO_SERIAL_THRESHOLD_BYTES = 512 * 1024 * 1024;
  /** 默认封面图字节上限：20 MiB。 */
  const MAX_POSTER_STREAM_BYTES = 20 * 1024 * 1024;

  const BEIJING_UTC_OFFSET_MS = 8 * 3600 * 1000;

  const LOGIN_REQUIRED_NOTE = "检测到该平台尚未登录或未进入上传页，请在该标签页扫码登录后重试。";
  const PREFILLED_REVIEW_NOTE = "已填入视频与专属文案，请核对无误后点击发布。";
  const AUTO_SUBMITTED_NOTE = "已点击发布按钮，请在创作者页确认平台终态（如验证码或审核提示）。";
  const SUBMIT_TIMEOUT_FALLBACK_NOTE =
    "视频仍在上传或发布按钮尚未就绪，已保留全部预填内容，请待上传完成后手动点击发布。";
  const SCHEDULE_VERIFY_FAILED_NOTE =
    "定时发布未能可靠设置并核验，已安全停在预填页供人工确认，未自动点击发布。";
  const POST_SUBMIT_UNCONFIRMED_NOTE =
    "已点击发布按钮但未检测到页面跳转或成功提示，请在创作者页确认是否提交成功，勿重复发布。";
  const UPLOAD_FAILED_NOTE =
    "检测到视频上传或处理失败提示，已停止自动提交，请在创作者页检查后重试。";
  const ORIGINAL_DECLARATION_FAILED_NOTE =
    "原创声明未能可靠确认或页面存在其他弹窗遮挡，已安全停在预填页供人工确认，未自动点击发布。";
  const BILIBILI_METADATA_FAILED_NOTE =
    "B站稿件版权或分区未能可靠生效，已安全停在预填页供人工确认，未自动点击投稿。";
  const COVER_REQUIRED_FAILED_NOTE =
    "自定义封面未能自动注入，已安全停在预填页供人工确认封面，未自动点击发布。";
  const STRICT_SELECTOR_DOWNGRADE_NOTE =
    "未匹配到高置信度平台表单控件，已安全降级为预填核对模式，未自动点击发布。";
  const DUPLICATE_SUBMIT_GUARD_NOTE =
    "已触发过提交但页面刷新/后台重启，请在该平台作品管理页核实，避免重复发布。";
  const COVER_NOT_INJECTED_SUFFIX = "（封面未自动注入，请在页面内确认封面）";

  const CREATOR_ORIGINS_BY_PLATFORM = Object.freeze({
    douyin: "https://creator.douyin.com",
    weixin_channels: "https://channels.weixin.qq.com",
    xiaohongshu: "https://creator.xiaohongshu.com",
    bilibili: "https://member.bilibili.com",
    kuaishou: "https://cp.kuaishou.com",
  });

  const ALLOWED_CREATOR_ORIGINS = Object.freeze(Object.values(CREATOR_ORIGINS_BY_PLATFORM));

  const PLATFORM_LIMITS = Object.freeze({
    douyin: { titleMax: 30, descMax: 1000, maxTags: 5, tagMax: 20 },
    weixin_channels: { titleMax: 16, descMax: 1000, maxTags: 5, tagMax: 20 },
    xiaohongshu: { titleMax: 20, descMax: 1000, maxTags: 10, tagMax: 20 },
    bilibili: { titleMax: 80, descMax: 2000, maxTags: 10, tagMax: 20 },
    kuaishou: { titleMax: 50, descMax: 500, maxTags: 4, tagMax: 20 },
  });

  // —— 字符串、标签与北京时间（UTC+8）规范化 ——

  function countChars(text) {
    return [...String(text || "")].length;
  }

  function sliceChars(text, maxChars) {
    if (maxChars <= 0) return "";
    const chars = [...String(text || "")];
    return chars.length <= maxChars ? chars.join("") : chars.slice(0, maxChars).join("");
  }

  function sanitizeTopicTag(raw, maxChars = 20) {
    const cleaned = String(raw || "")
      .replace(/[#\r\n\t]/g, "")
      .trim()
      .replace(/\s+/g, " ");
    // 与服务端/前端契约一致：同时满足 Unicode 字符数 <= maxChars（默认 20）与 UTF-16 码元 <= 24
    const maxUtf16 = 24;
    let out = "";
    let count = 0;
    for (const ch of cleaned) {
      if (count >= maxChars) break;
      if (out.length + ch.length > maxUtf16) break;
      out += ch;
      count += 1;
    }
    return out.trim();
  }

  function sanitizeTagList(tags, maxTags, tagMaxChars = 20) {
    if (!Array.isArray(tags) || maxTags <= 0) return [];
    const out = [];
    for (let i = 0; i < tags.length && out.length < maxTags; i++) {
      const cleaned = sanitizeTopicTag(tags[i], tagMaxChars);
      if (cleaned) out.push(cleaned);
    }
    return out;
  }

  function pad2(num) {
    return String(num).padStart(2, "0");
  }

  /**
   * 统一按北京时间（UTC+8，国内五大创作者后台统一时区基准）格式化为 YYYY-MM-DD HH:mm。
   */
  function formatScheduledDateTime(scheduledPublishAt) {
    if (!scheduledPublishAt || typeof scheduledPublishAt !== "string") return null;
    const ms = Date.parse(scheduledPublishAt);
    if (!Number.isFinite(ms)) return null;
    const bj = new Date(ms + BEIJING_UTC_OFFSET_MS);
    return (
      `${bj.getUTCFullYear()}-${pad2(bj.getUTCMonth() + 1)}-${pad2(bj.getUTCDate())} `
      + `${pad2(bj.getUTCHours())}:${pad2(bj.getUTCMinutes())}`
    );
  }

  // —— 高吞吐分块 Base64 编解码器与滑动窗口背压控制器 ——

  function uint8ToBase64Chunk(bytes) {
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError("uint8ToBase64Chunk expects a Uint8Array");
    }
    if (bytes.byteLength === 0) return "";
    const STEP = 0x8000; // 32 KiB 分批转换，避免大数组展开溢出调用栈
    const parts = [];
    for (let offset = 0; offset < bytes.byteLength; offset += STEP) {
      const slice = bytes.subarray(offset, Math.min(offset + STEP, bytes.byteLength));
      parts.push(String.fromCharCode.apply(null, slice));
    }
    return btoa(parts.join(""));
  }

  function base64ChunkToUint8(base64) {
    if (typeof base64 !== "string") {
      throw new TypeError("base64ChunkToUint8 expects a base64 string");
    }
    if (base64.length === 0) return new Uint8Array(0);
    const binary = atob(base64);
    const len = binary.length;
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      out[i] = binary.charCodeAt(i) & 0xff;
    }
    return out;
  }

  /**
   * 创建 MEDIA_CHUNK / MEDIA_CHUNK_ACK 滑动窗口流控器，限制在途未确认分块数量 <= maxInFlightChunks。
   */
  function createChunkFlowController(options) {
    const maxInFlightChunks =
      options && typeof options.maxInFlightChunks === "number" && options.maxInFlightChunks >= 1
        ? Math.floor(options.maxInFlightChunks)
        : DEFAULT_MAX_IN_FLIGHT_CHUNKS;
    const ackTimeoutMs =
      options && typeof options.ackTimeoutMs === "number" && options.ackTimeoutMs > 0
        ? options.ackTimeoutMs
        : 30000;

    const inFlight = new Set();
    const waiters = new Set();
    let aborted = false;
    let abortReason = "媒体分块传输已中止。";
    let peakInFlight = 0;

    function notifyWaiters() {
      for (const wake of [...waiters]) {
        wake();
      }
    }

    function waitCondition(predicate) {
      if (aborted) {
        return Promise.reject(new Error(abortReason));
      }
      if (predicate()) {
        return Promise.resolve();
      }
      return new Promise((resolve, reject) => {
        let timer = null;
        const wake = () => {
          if (aborted) {
            cleanup();
            reject(new Error(abortReason));
            return;
          }
          if (predicate()) {
            cleanup();
            resolve();
          }
        };
        const cleanup = () => {
          waiters.delete(wake);
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
        };
        waiters.add(wake);
        timer = setTimeout(() => {
          cleanup();
          reject(new Error("等待创作者页面媒体分块确认（MEDIA_CHUNK_ACK）超时。"));
        }, ackTimeoutMs);
      });
    }

    return {
      maxInFlightChunks,
      getInFlightCount() {
        return inFlight.size;
      },
      getPeakInFlightCount() {
        return peakInFlight;
      },
      isAborted() {
        return aborted;
      },
      waitForSlot() {
        return waitCondition(() => inFlight.size < maxInFlightChunks);
      },
      markSent(kind, seq) {
        if (aborted) {
          throw new Error(abortReason);
        }
        inFlight.add(`${kind}:${seq}`);
        if (inFlight.size > peakInFlight) {
          peakInFlight = inFlight.size;
        }
      },
      ack(kind, seq) {
        const deleted = inFlight.delete(`${kind}:${seq}`);
        if (deleted) {
          notifyWaiters();
        }
        return deleted;
      },
      waitForKindDrain(kind) {
        const prefix = `${kind}:`;
        return waitCondition(() => {
          for (const key of inFlight) {
            if (key.startsWith(prefix)) return false;
          }
          return true;
        });
      },
      abort(reason) {
        if (aborted) return;
        aborted = true;
        if (typeof reason === "string" && reason.trim()) {
          abortReason = reason.trim();
        }
        notifyWaiters();
      },
    };
  }

  function drainExactBytes(queue, targetLength) {
    const out = new Uint8Array(targetLength);
    let written = 0;
    while (written < targetLength && queue.length > 0) {
      const head = queue[0];
      const need = targetLength - written;
      if (head.byteLength <= need) {
        out.set(head, written);
        written += head.byteLength;
        queue.shift();
      } else {
        out.set(head.subarray(0, need), written);
        queue[0] = head.subarray(need);
        written += need;
      }
    }
    return out;
  }

  /**
   * 从 Fetch Response 或 ReadableStream 按固定上限流式读取并发送 Base64 分块（支持滑动窗口 ACK 背压与总字节上限）。
   */
  async function streamResponseInBase64Chunks(responseOrStream, options) {
    const kind = options.kind;
    const fileName = options.fileName;
    const fallbackMimeType = options.mimeType || "application/octet-stream";
    const onMessage = options.onMessage;
    const shouldAbort = options.shouldAbort;
    const flowController = options.flowController || null;
    const maxRawChunkBytes =
      typeof options.maxRawChunkBytes === "number" && options.maxRawChunkBytes > 0
        ? Math.min(options.maxRawChunkBytes, RAW_MEDIA_CHUNK_BYTES)
        : RAW_MEDIA_CHUNK_BYTES;
    const maxTotalBytes =
      typeof options.maxTotalBytes === "number" && options.maxTotalBytes > 0
        ? Math.floor(options.maxTotalBytes)
        : (kind === "poster" ? MAX_POSTER_STREAM_BYTES : MAX_VIDEO_STREAM_BYTES);

    const checkAborted = () => {
      if (typeof shouldAbort === "function" && shouldAbort()) {
        throw new Error("媒体分块传输已中止。");
      }
      if (flowController && flowController.isAborted()) {
        throw new Error("媒体分块传输已中止。");
      }
    };

    // 先检查响应头 Content-Length，超限时在拉取主体前即刻失败
    if (responseOrStream && responseOrStream.headers && typeof responseOrStream.headers.get === "function") {
      const contentLenRaw = responseOrStream.headers.get("content-length");
      if (contentLenRaw !== null && contentLenRaw !== "") {
        const declaredLen = Number(contentLenRaw);
        if (Number.isFinite(declaredLen) && declaredLen > maxTotalBytes) {
          throw new Error(`媒体体积（${declaredLen} 字节）超出安全上限（${maxTotalBytes} 字节），已拒绝加载。`);
        }
      }
    }

    const emitChunkWithBackpressure = async (slice, seq) => {
      if (flowController) {
        await flowController.waitForSlot();
      }
      checkAborted();
      const base64 = uint8ToBase64Chunk(slice);
      if (flowController) {
        flowController.markSent(kind, seq);
      }
      onMessage({
        type: "MEDIA_CHUNK",
        kind,
        seq,
        base64,
      });
    };

    let stream = null;
    let resolvedMimeType = fallbackMimeType;

    if (responseOrStream && typeof responseOrStream.getReader === "function") {
      stream = responseOrStream;
    } else if (responseOrStream && responseOrStream.body && typeof responseOrStream.body.getReader === "function") {
      stream = responseOrStream.body;
      if (responseOrStream.headers && typeof responseOrStream.headers.get === "function") {
        const headerType = responseOrStream.headers.get("content-type");
        if (headerType && (!options.mimeType || options.preferResponseMimeType)) {
          resolvedMimeType = headerType.split(";")[0].trim() || fallbackMimeType;
        }
      }
    } else if (responseOrStream && typeof responseOrStream.arrayBuffer === "function") {
      const buf = new Uint8Array(await responseOrStream.arrayBuffer());
      if (buf.byteLength > maxTotalBytes) {
        throw new Error(`媒体体积（${buf.byteLength} 字节）超出安全上限（${maxTotalBytes} 字节），已拒绝加载。`);
      }
      let seq = 0;
      for (let offset = 0; offset < buf.byteLength; offset += maxRawChunkBytes) {
        checkAborted();
        const slice = buf.subarray(offset, Math.min(offset + maxRawChunkBytes, buf.byteLength));
        await emitChunkWithBackpressure(slice, seq++);
      }
      if (flowController) {
        await flowController.waitForKindDrain(kind);
      }
      onMessage({
        type: "MEDIA_EOF",
        kind,
        fileName,
        mimeType: resolvedMimeType,
        totalBytes: buf.byteLength,
      });
      return buf.byteLength;
    } else {
      throw new Error("无法读取媒体响应流。");
    }

    const reader = stream.getReader();
    const queue = [];
    let bufferedBytes = 0;
    let totalBytes = 0;
    let seq = 0;

    try {
      while (true) {
        // 窗口已满时暂停拉取底层流 reader.read()，实现真正的端到端流控背压
        if (flowController) {
          await flowController.waitForSlot();
        }
        checkAborted();

        const step = await reader.read();
        if (step.done) break;
        const chunk = step.value instanceof Uint8Array
          ? step.value
          : new Uint8Array(step.value);
        if (chunk.byteLength === 0) continue;

        totalBytes += chunk.byteLength;
        if (totalBytes > maxTotalBytes) {
          throw new Error(`媒体流累计读取字节（${totalBytes} 字节）超出安全上限（${maxTotalBytes} 字节），已中止传输。`);
        }

        queue.push(chunk);
        bufferedBytes += chunk.byteLength;

        while (bufferedBytes >= maxRawChunkBytes) {
          checkAborted();
          const exact = drainExactBytes(queue, maxRawChunkBytes);
          bufferedBytes -= exact.byteLength;
          await emitChunkWithBackpressure(exact, seq++);
        }
      }

      if (bufferedBytes > 0) {
        const tail = drainExactBytes(queue, bufferedBytes);
        bufferedBytes = 0;
        await emitChunkWithBackpressure(tail, seq++);
      }

      if (flowController) {
        await flowController.waitForKindDrain(kind);
      }

      onMessage({
        type: "MEDIA_EOF",
        kind,
        fileName,
        mimeType: resolvedMimeType,
        totalBytes,
      });
      return totalBytes;
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    } finally {
      try {
        reader.releaseLock();
      } catch (_err) {
        // ignore lock release error
      }
    }
  }

  /**
   * 创作者页面端零冗余拷贝分块重组器：收集 Uint8Array 分片，EOF 时直接构建 Blob -> File。
   */
  function createMediaChunkAssembler(options) {
    const BlobCtor = (options && options.BlobCtor) || root.Blob;
    const FileCtor = (options && options.FileCtor) || root.File;
    const buckets = new Map();

    function getBucket(kind) {
      let bucket = buckets.get(kind);
      if (!bucket) {
        bucket = {
          chunks: [],
          expectedSeq: 0,
          receivedBytes: 0,
          file: null,
        };
        buckets.set(kind, bucket);
      }
      return bucket;
    }

    return {
      pushChunk(msg) {
        if (!msg || msg.type !== "MEDIA_CHUNK") {
          throw new Error("无效的媒体分块消息。");
        }
        const bucket = getBucket(msg.kind);
        if (bucket.file) {
          throw new Error(`媒体流 ${msg.kind} 已结束，收到重复分块。`);
        }
        if (msg.seq !== bucket.expectedSeq) {
          throw new Error(`媒体流 ${msg.kind} 分块序号不连续：期望 ${bucket.expectedSeq}，实际 ${msg.seq}。`);
        }
        const bytes = base64ChunkToUint8(msg.base64);
        bucket.chunks.push(bytes);
        bucket.receivedBytes += bytes.byteLength;
        bucket.expectedSeq += 1;
      },

      finalize(msg) {
        if (!msg || msg.type !== "MEDIA_EOF") {
          throw new Error("无效的媒体结束消息。");
        }
        const bucket = getBucket(msg.kind);
        if (typeof msg.totalBytes === "number" && bucket.receivedBytes !== msg.totalBytes) {
          throw new Error(
            `媒体流 ${msg.kind} 字节数校验失败：期望 ${msg.totalBytes}，实际接收 ${bucket.receivedBytes}。`,
          );
        }
        const mimeType = msg.mimeType || "application/octet-stream";
        const fileName = msg.fileName || (msg.kind === "poster" ? "poster.png" : "video.mp4");
        const blob = new BlobCtor(bucket.chunks, { type: mimeType });
        const file = new FileCtor([blob], fileName, { type: mimeType });
        // 立即释放分块数组引用，避免与 Blob/File 重复驻留
        bucket.chunks = [];
        bucket.file = file;
        return file;
      },

      getFile(kind) {
        const bucket = buckets.get(kind);
        return bucket ? bucket.file : null;
      },

      reset() {
        buckets.clear();
      },
    };
  }

  // —— Shadow DOM / 微前端（wujie-app）穿透查找工具 ——

  function collectSearchRoots(rootNode, visited) {
    const seen = visited || new Set();
    const roots = [];
    if (!rootNode || seen.has(rootNode)) return roots;
    seen.add(rootNode);
    roots.push(rootNode);

    if (typeof rootNode.querySelectorAll !== "function") return roots;
    const elements = rootNode.querySelectorAll("*");
    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];
      if (el.shadowRoot) {
        const nested = collectSearchRoots(el.shadowRoot, seen);
        for (let j = 0; j < nested.length; j++) roots.push(nested[j]);
      }
      if (el.tagName === "IFRAME") {
        try {
          if (el.contentDocument) {
            const frameRoots = collectSearchRoots(el.contentDocument, seen);
            for (let j = 0; j < frameRoots.length; j++) roots.push(frameRoots[j]);
          }
        } catch (_err) {
          // 跨域 iframe 安全跳过
        }
      }
    }
    return roots;
  }

  function queryDeepSelector(rootNode, selectors) {
    const list = Array.isArray(selectors) ? selectors : [selectors];
    const roots = collectSearchRoots(rootNode);
    for (let s = 0; s < list.length; s++) {
      const selector = list[s];
      if (!selector) continue;
      for (let r = 0; r < roots.length; r++) {
        const candidate = roots[r];
        if (typeof candidate.querySelector !== "function") continue;
        try {
          const found = candidate.querySelector(selector);
          if (found) return found;
        } catch (_err) {
          // 忽略个别宿主不支持的选择器语法
        }
      }
    }
    return null;
  }

  function queryDeepSelectorAll(rootNode, selectors) {
    const list = Array.isArray(selectors) ? selectors : [selectors];
    const roots = collectSearchRoots(rootNode);
    const results = [];
    const seen = new Set();
    for (let s = 0; s < list.length; s++) {
      const selector = list[s];
      if (!selector) continue;
      for (let r = 0; r < roots.length; r++) {
        const candidate = roots[r];
        if (typeof candidate.querySelectorAll !== "function") continue;
        try {
          const nodes = candidate.querySelectorAll(selector);
          for (let i = 0; i < nodes.length; i++) {
            if (!seen.has(nodes[i])) {
              seen.add(nodes[i]);
              results.push(nodes[i]);
            }
          }
        } catch (_err) {
          // ignore unsupported selector
        }
      }
    }
    return results;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function waitForDeepElement(rootNode, finderOrSelectors, options) {
    const timeoutMs = options && typeof options.timeoutMs === "number" ? options.timeoutMs : 8000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;
    const finder = typeof finderOrSelectors === "function"
      ? () => finderOrSelectors(rootNode)
      : () => queryDeepSelector(rootNode, finderOrSelectors);

    const immediate = finder();
    if (immediate) return immediate;
    if (timeoutMs <= 0) return null;

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
      const found = finder();
      if (found) return found;
    }
    return finder();
  }

  /**
   * 区分高置信度选择器与宽泛兜底选择器：
   * - auto_submit 模式严禁回落到宽泛选择器（如任意 contenteditable / textarea）；
   * - prefill_review 模式优先匹配高置信度选择器，未命中时再尝试兜底选择器。
   */
  async function waitForScopedField(doc, highConfidenceSelectors, genericFallbackSelectors, isAutoSubmit, waitOpts) {
    const selectors = isAutoSubmit
      ? highConfidenceSelectors
      : [...highConfidenceSelectors, ...(genericFallbackSelectors || [])];
    const element = await waitForDeepElement(doc, selectors, waitOpts);
    return {
      element,
      strictMatched: Boolean(element && queryDeepSelector(doc, highConfidenceSelectors) === element),
    };
  }

  function normalizeText(text) {
    return String(text || "").replace(/\s+/g, "").trim();
  }

  function isElementHidden(el, win) {
    if (!el) return true;
    let curr = el;
    let depth = 0;
    while (curr && depth < 64) {
      depth += 1;
      if (curr.hidden === true) return true;
      if (curr.getAttribute && curr.getAttribute("aria-hidden") === "true") return true;
      if (curr.style) {
        if (curr.style.display === "none" || curr.style.visibility === "hidden") return true;
      }
      if (win && typeof win.getComputedStyle === "function" && curr.nodeType === 1) {
        try {
          const style = win.getComputedStyle(curr);
          if (style && (style.display === "none" || style.visibility === "hidden")) {
            return true;
          }
        } catch (_err) {
          // 忽略脱离文档节点的样式读取异常
        }
      }
      // 存在真实布局盒模型（至少有非零滚动或文档尺寸）时检查零宽高
      if (curr === el && typeof curr.getBoundingClientRect === "function") {
        const docEl = curr.ownerDocument && curr.ownerDocument.documentElement;
        const hasLayout = Boolean(
          docEl
          && (
            (typeof docEl.clientWidth === "number" && docEl.clientWidth > 0)
            || (typeof docEl.clientHeight === "number" && docEl.clientHeight > 0)
          ),
        );
        if (hasLayout) {
          try {
            const rect = curr.getBoundingClientRect();
            if (rect && rect.width === 0 && rect.height === 0 && curr.offsetParent === null) {
              return true;
            }
          } catch (_err) {
            // ignore
          }
        }
      }
      if (curr.parentElement) {
        curr = curr.parentElement;
      } else if (curr.parentNode && curr.parentNode.host) {
        // 穿透 Shadow DOM 宿主继续检查祖先可见性
        curr = curr.parentNode.host;
      } else {
        break;
      }
    }
    return false;
  }

  // —— 登录态与上传控件可见性检测（严禁操作登录框/二维码/验证码） ——

  function isLikelyLoginUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return false;
    try {
      const parsed = new URL(rawUrl);
      const host = parsed.hostname.toLowerCase();
      const pathAndHash = `${parsed.pathname}${parsed.hash}`.toLowerCase();
      if (host.startsWith("passport.") || host.startsWith("login.") || host.startsWith("sso.")) {
        return true;
      }
      return /(?:^|\/|#)(?:login|signin|passport|sso|auth)(?:\/|\.html|\?|$)/i.test(pathAndHash);
    } catch (_err) {
      return false;
    }
  }

  function findVideoFileInput(doc) {
    const inputs = queryDeepSelectorAll(doc, 'input[type="file"]');
    if (inputs.length === 0) return null;

    const isAcceptExplicitlyNonVideo = (rawAccept) => {
      const accept = String(rawAccept || "").trim().toLowerCase();
      if (!accept) return false;
      const tokens = accept.split(",").map((t) => t.trim()).filter(Boolean);
      if (tokens.length === 0) return false;
      const videoLike = (tok) =>
        tok === "*/*"
        || tok.startsWith("video/")
        || tok === "video"
        || /\.(?:mp4|mov|mkv|webm|flv|avi|m4v)$/.test(tok);
      return !tokens.some(videoLike);
    };

    for (let i = 0; i < inputs.length; i++) {
      const accept = String(inputs[i].getAttribute("accept") || "").toLowerCase();
      if (
        accept.includes("video")
        || accept.includes(".mp4")
        || accept.includes(".mov")
        || accept.includes(".mkv")
        || accept.includes(".webm")
      ) {
        return inputs[i];
      }
    }

    for (let i = 0; i < inputs.length; i++) {
      const accept = String(inputs[i].getAttribute("accept") || "").toLowerCase();
      if (!isAcceptExplicitlyNonVideo(accept)) {
        return inputs[i];
      }
    }
    return null;
  }

  function findPosterFileInput(doc, excludeInput) {
    const dedicated = queryDeepSelector(doc, [
      '[data-testid="poster-input"]',
      '.cover-upload input[type="file"]',
      '.poster-upload input[type="file"]',
    ]);
    if (dedicated && dedicated !== excludeInput) return dedicated;

    const inputs = queryDeepSelectorAll(doc, 'input[type="file"]');
    for (let i = 0; i < inputs.length; i++) {
      if (inputs[i] === excludeInput) continue;
      const accept = String(inputs[i].getAttribute("accept") || "").toLowerCase();
      if (accept.includes("image") || accept.includes(".png") || accept.includes(".jpg") || accept.includes(".jpeg")) {
        return inputs[i];
      }
    }
    return null;
  }

  async function waitForCoverFileInput(doc, excludeInput, options) {
    const coverWaitMs =
      options && typeof options.coverWaitMs === "number" ? options.coverWaitMs : 1200;
    const pollIntervalMs =
      options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 40;
    return waitForDeepElement(
      doc,
      () => findPosterFileInput(doc, excludeInput),
      { timeoutMs: coverWaitMs, pollIntervalMs },
    );
  }

  function hasExplicitLoginGateWithoutUpload(doc, win) {
    if (win && win.location && isLikelyLoginUrl(win.location.href)) {
      return true;
    }
    if (findVideoFileInput(doc)) {
      return false;
    }
    const loginGate = queryDeepSelector(doc, [
      '[data-testid="login-form"]',
      '#login-app',
      '.qrcode-login',
      '.login-qrcode',
      '[class*="login-container"]',
      '[class*="passport-login"]',
    ]);
    return Boolean(loginGate);
  }

  // —— 文件注入、受控输入框与富文本写入 ——

  function createFallbackFileList(file) {
    return {
      0: file,
      length: 1,
      item(index) {
        return index === 0 ? file : null;
      },
      [Symbol.iterator]: function* () {
        yield file;
      },
    };
  }

  function makeEvent(win, type, init) {
    const EventCtor = (win && win.Event) || Event;
    return new EventCtor(type, Object.assign({ bubbles: true, composed: true }, init || {}));
  }

  function makeInputEvent(win, type, data, inputType) {
    const InputEventCtor = win && win.InputEvent;
    if (typeof InputEventCtor === "function") {
      try {
        return new InputEventCtor(type, {
          bubbles: true,
          cancelable: type === "beforeinput",
          composed: true,
          data: data ?? null,
          inputType: inputType || "insertText",
        });
      } catch (_err) {
        // JSDOM / 旧环境回退到普通 Event
      }
    }
    return makeEvent(win, type, { cancelable: type === "beforeinput" });
  }

  function dispatchEnterKey(targetEl, win) {
    const KeyboardEventCtor = (win && win.KeyboardEvent) || root.KeyboardEvent;
    const keyInit = {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      which: 13,
      charCode: 13,
    };
    for (const eventName of ["keydown", "keypress", "keyup"]) {
      let evt;
      if (typeof KeyboardEventCtor === "function") {
        evt = new KeyboardEventCtor(eventName, keyInit);
      } else {
        evt = makeEvent(win, eventName, { cancelable: true });
        evt.key = "Enter";
        evt.code = "Enter";
        evt.keyCode = 13;
        evt.which = 13;
      }
      targetEl.dispatchEvent(evt);
    }
  }

  /**
   * 向 <input type="file"> 注入 File，支持浏览器原生 DataTransfer 与 JSDOM defineProperty 降级。
   */
  function assignFileToInput(inputEl, file, win) {
    if (!inputEl || !file) {
      throw new Error("assignFileToInput 需要有效的 input 元素与 File 实例。");
    }
    let assigned = false;
    const DataTransferCtor = (win && win.DataTransfer) || root.DataTransfer;
    if (typeof DataTransferCtor === "function") {
      try {
        const dt = new DataTransferCtor();
        if (dt.items && typeof dt.items.add === "function") {
          dt.items.add(file);
          inputEl.files = dt.files;
          assigned = Boolean(inputEl.files && inputEl.files.length === 1 && inputEl.files[0] === file);
        }
      } catch (_err) {
        assigned = false;
      }
    }

    if (!assigned) {
      const fallbackFiles = createFallbackFileList(file);
      Object.defineProperty(inputEl, "files", {
        value: fallbackFiles,
        configurable: true,
        writable: true,
      });
    }

    inputEl.dispatchEvent(makeEvent(win, "input"));
    inputEl.dispatchEvent(makeEvent(win, "change"));
    return inputEl.files;
  }

  function findPrototypeValueSetter(el, win) {
    let proto = Object.getPrototypeOf(el);
    while (proto) {
      const desc = Object.getOwnPropertyDescriptor(proto, "value");
      if (desc && typeof desc.set === "function") {
        return desc.set;
      }
      proto = Object.getPrototypeOf(proto);
    }
    const tag = String(el.tagName || "").toUpperCase();
    if (tag === "TEXTAREA" && win && win.HTMLTextAreaElement) {
      const desc = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value");
      if (desc && typeof desc.set === "function") return desc.set;
    }
    if (win && win.HTMLInputElement) {
      const desc = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value");
      if (desc && typeof desc.set === "function") return desc.set;
    }
    return null;
  }

  /**
   * 写入 React / Vue / Semi / Antd 受控 input 或 textarea。
   */
  function setNativeControlValue(el, value, win) {
    if (!el) throw new Error("目标输入控件不存在。");
    const nextValue = String(value ?? "");
    if (typeof el.focus === "function") {
      el.focus();
    }
    const setter = findPrototypeValueSetter(el, win);
    if (setter) {
      setter.call(el, nextValue);
    } else {
      el.value = nextValue;
    }
    el.dispatchEvent(makeInputEvent(win, "input", nextValue, "insertText"));
    el.dispatchEvent(makeEvent(win, "change"));
    el.dispatchEvent(makeEvent(win, "blur", { bubbles: true }));
  }

  function insertSegmentIntoEditable(editorEl, segment, doc, win) {
    if (!segment) return;
    editorEl.dispatchEvent(makeInputEvent(win, "beforeinput", segment, "insertText"));
    const beforeText = editorEl.textContent || "";
    let insertedByCommand = false;
    if (doc && typeof doc.execCommand === "function") {
      try {
        insertedByCommand = Boolean(doc.execCommand("insertText", false, segment));
      } catch (_err) {
        insertedByCommand = false;
      }
    }
    const afterText = editorEl.textContent || "";
    if (!insertedByCommand || afterText === beforeText) {
      editorEl.textContent = beforeText + segment;
    }
    editorEl.dispatchEvent(makeInputEvent(win, "input", segment, "insertText"));
  }

  /**
   * 向富文本编辑区（contenteditable="true"）或降级 textarea 填入正文与 #话题胶囊。
   * 插入 #话题并触发 input 后等待话题建议列表弹出（默认 160ms，单测可配），再触发回车确认胶囊。
   */
  async function fillDescriptionAndTags(editorEl, description, tags, doc, win, options) {
    if (!editorEl) throw new Error("未找到作品描述编辑区。");
    const tag = String(editorEl.tagName || "").toUpperCase();
    const cleanDesc = String(description || "").trim();
    const cleanTags = Array.isArray(tags) ? tags.filter(Boolean) : [];
    const topicSuggestWaitMs =
      options && typeof options.topicSuggestWaitMs === "number" ? options.topicSuggestWaitMs : 160;

    if (tag === "TEXTAREA" || tag === "INPUT") {
      const suffix = cleanTags.map((t) => `#${t}`).join(" ");
      const combined = [cleanDesc, suffix].filter(Boolean).join(cleanDesc && suffix ? " " : "");
      setNativeControlValue(editorEl, combined, win);
      for (let i = 0; i < cleanTags.length; i++) {
        if (topicSuggestWaitMs > 0) {
          await sleep(topicSuggestWaitMs);
        }
        dispatchEnterKey(editorEl, win);
      }
      return;
    }

    if (typeof editorEl.focus === "function") {
      editorEl.focus();
    }

    editorEl.textContent = "";
    if (cleanDesc) {
      insertSegmentIntoEditable(editorEl, cleanDesc, doc, win);
    }

    for (let i = 0; i < cleanTags.length; i++) {
      const current = editorEl.textContent || "";
      const needsLeadingSpace = current.length > 0 && !/\s$/.test(current);
      const token = `${needsLeadingSpace ? " " : ""}#${cleanTags[i]}`;
      insertSegmentIntoEditable(editorEl, token, doc, win);
      if (topicSuggestWaitMs > 0) {
        await sleep(topicSuggestWaitMs);
      }
      dispatchEnterKey(editorEl, win);
      const afterEnter = editorEl.textContent || "";
      if (i < cleanTags.length - 1 && !/\s$/.test(afterEnter)) {
        insertSegmentIntoEditable(editorEl, " ", doc, win);
      }
    }

    editorEl.dispatchEvent(makeEvent(win, "change"));
    editorEl.dispatchEvent(makeEvent(win, "blur"));
  }

  // —— 单选框 / 复选框 / 开关 / 定时发布（Fail-Closed 核验） ——

  function isControlDisabled(el) {
    if (!el) return true;
    if (el.disabled === true) return true;
    if (el.getAttribute && el.hasAttribute && el.hasAttribute("disabled")) {
      const attrVal = String(el.getAttribute("disabled") || "").toLowerCase();
      if (attrVal !== "false") return true;
    }
    const ariaDisabled = String(el.getAttribute?.("aria-disabled") || "").toLowerCase();
    if (ariaDisabled === "true") return true;
    return false;
  }

  function hasExactClassToken(el, tokens) {
    if (!el) return false;
    const rawTokens = el.classList
      ? Array.from(el.classList).map((c) => String(c).toLowerCase())
      : String(el.className || "").toLowerCase().split(/\s+/).filter(Boolean);
    const negativeTokens = new Set(["inactive", "unchecked", "off", "disabled", "is-disabled", "not-active"]);
    if (rawTokens.some((t) => negativeTokens.has(t))) return false;
    return rawTokens.some((t) => tokens.has(t));
  }

  const TOGGLE_ACTIVE_CLASS_TOKENS = new Set([
    "active",
    "is-active",
    "checked",
    "is-checked",
    "selected",
    "is-selected",
    "ant-switch-checked",
    "semi-switch-checked",
    "el-switch--checked",
    "weui-desktop-switch_checked",
  ]);

  function isToggleEnabled(el) {
    if (!el) return false;
    const tag = String(el.tagName || "").toUpperCase();
    if (tag === "INPUT") {
      const type = String(el.type || "").toLowerCase();
      if (type === "checkbox" || type === "radio") {
        return el.checked === true;
      }
    }
    if (el.getAttribute && el.hasAttribute && el.hasAttribute("aria-checked")) {
      return el.getAttribute("aria-checked") === "true";
    }
    if (el.getAttribute && el.hasAttribute && el.hasAttribute("aria-selected")) {
      return el.getAttribute("aria-selected") === "true";
    }
    if (el.getAttribute && el.hasAttribute && el.hasAttribute("data-checked")) {
      return el.getAttribute("data-checked") === "true";
    }
    return hasExactClassToken(el, TOGGLE_ACTIVE_CLASS_TOKENS);
  }

  function activateToggleElement(el, win) {
    if (!el || isControlDisabled(el)) return false;
    const tag = String(el.tagName || "").toUpperCase();
    if (tag === "INPUT") {
      const type = String(el.type || "").toLowerCase();
      if (type === "checkbox" || type === "radio") {
        if (!el.checked) {
          if (typeof el.click === "function") {
            el.click();
          }
          if (!el.checked && !isControlDisabled(el)) {
            el.checked = true;
            el.dispatchEvent(makeEvent(win, "input"));
            el.dispatchEvent(makeEvent(win, "change"));
          }
        }
        return el.checked === true;
      }
    }
    if (el.getAttribute && el.getAttribute("aria-checked") === "true") {
      return true;
    }
    if (typeof el.click === "function") {
      el.click();
      return isToggleEnabled(el);
    }
    return false;
  }

  function findAssociatedControl(container, rootDoc) {
    if (!container) return null;
    const tag = String(container.tagName || "").toUpperCase();
    if (tag === "INPUT" || container.getAttribute?.("role") === "switch") {
      return container;
    }
    const nested = container.querySelector?.(
      'input[type="radio"], input[type="checkbox"], [role="switch"], [role="radio"], [role="checkbox"]',
    );
    if (nested) return nested;
    if (tag === "LABEL" && container.htmlFor) {
      const owner = container.getRootNode ? container.getRootNode() : rootDoc;
      if (owner && typeof owner.getElementById === "function") {
        const linked = owner.getElementById(container.htmlFor);
        if (linked) return linked;
      }
    }
    return null;
  }

  function findScheduleToggle(doc) {
    const explicit = queryDeepSelector(doc, [
      '[data-testid="schedule-toggle"]',
      'input[type="radio"][value="schedule"]',
      'input[type="radio"][value="scheduled"]',
      'input[type="checkbox"][name*="schedule" i]',
      '[role="switch"][aria-label*="定时"]',
    ]);
    if (explicit) return explicit;

    const keywords = ["定时发布", "定时发表", "定时投稿"];
    const labelsAndRoles = queryDeepSelectorAll(
      doc,
      'label, [role="radio"], [role="checkbox"], [role="switch"]',
    );
    for (const kw of keywords) {
      for (let i = 0; i < labelsAndRoles.length; i++) {
        const el = labelsAndRoles[i];
        const text = normalizeText(el.textContent);
        if (!text || !text.includes(kw)) continue;
        if (text.includes("立即")) continue;
        const inner = findAssociatedControl(el, doc);
        return inner || el;
      }
    }

    const containers = queryDeepSelectorAll(doc, "div, section, li");
    for (const kw of keywords) {
      for (let i = 0; i < containers.length; i++) {
        const box = containers[i];
        const text = normalizeText(box.textContent);
        if (!text || text.length > 40 || !text.includes(kw)) continue;
        const ctrl = box.querySelector(
          '[role="switch"], input[type="checkbox"], input[type="radio"][value*="schedule" i]',
        );
        if (ctrl) return ctrl;
      }
    }
    return null;
  }

  const SCHEDULE_HIGH_CONFIDENCE_INPUTS = Object.freeze([
    '[data-testid="schedule-input"]',
    'input[type="datetime-local"]',
    'input[placeholder*="选择日期"]',
    'input[placeholder*="日期和时间"]',
    'input[placeholder*="定时"]',
    'input[placeholder*="发布时间"]',
    'input[placeholder*="发表时间"]',
    '.schedule-picker input:not([type="checkbox"]):not([type="radio"])',
    '.ant-picker-input input',
    '.semi-datepicker input',
    '.el-date-editor input',
  ]);

  const SCHEDULE_GENERIC_FALLBACK_INPUTS = Object.freeze([
    'input[placeholder*="时间"]',
    'input[placeholder*="日期"]',
  ]);

  function findScheduleInputs(doc, strictSelectors) {
    // 优先检测分拆的日期 + 时间双输入框
    const dateInput = queryDeepSelector(doc, [
      '[data-testid="schedule-date-input"]',
      'input[type="date"]',
    ]);
    const timeInput = queryDeepSelector(doc, [
      '[data-testid="schedule-time-input"]',
      'input[type="time"]',
    ]);
    if (dateInput && timeInput) {
      return { kind: "split", dateInput, timeInput };
    }

    const selectors = strictSelectors
      ? SCHEDULE_HIGH_CONFIDENCE_INPUTS
      : [...SCHEDULE_HIGH_CONFIDENCE_INPUTS, ...SCHEDULE_GENERIC_FALLBACK_INPUTS];
    const single = queryDeepSelector(doc, selectors);
    if (single) {
      return { kind: "single", input: single };
    }
    return null;
  }

  function normalizeScheduleReadback(rawText) {
    return String(rawText || "")
      .trim()
      .replace(/[年/]/g, "-")
      .replace(/月/g, "-")
      .replace(/日/g, " ")
      .replace(/T/g, " ")
      .replace(/\s+/g, " ");
  }

  function verifyScheduleReadback(readbackText, expectedDate, expectedTime) {
    const normalized = normalizeScheduleReadback(readbackText);
    if (!normalized) return false;
    const dateMatch = normalized.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
    const timeMatch = normalized.match(/(?:^|\s)(\d{1,2}):(\d{2})(?::\d{2})?(?:\s|$)/);
    if (!dateMatch || !timeMatch) return false;
    const actualDate = `${dateMatch[1]}-${pad2(Number(dateMatch[2]))}-${pad2(Number(dateMatch[3]))}`;
    const actualTime = `${pad2(Number(timeMatch[1]))}:${timeMatch[2]}`;
    return actualDate === expectedDate && actualTime === expectedTime;
  }

  function verifyScheduleStateNow(doc, scheduledPublishAt, options) {
    if (!scheduledPublishAt) {
      return { verified: true };
    }
    const formatted = formatScheduledDateTime(scheduledPublishAt);
    if (!formatted) {
      return { verified: false, reason: "定时发布时间格式无效" };
    }
    const [expectedDate, expectedTime] = formatted.split(" ");
    const strictSelectors = Boolean(options && options.strictSelectors);

    const toggle = findScheduleToggle(doc);
    if (!toggle || !toggle.isConnected) {
      return { verified: false, reason: "未找到有效的定时发布开关控件" };
    }
    if (isControlDisabled(toggle)) {
      return { verified: false, reason: "定时控件处于禁用状态" };
    }
    if (!isToggleEnabled(toggle)) {
      return { verified: false, reason: "定时发布开关未处于开启状态" };
    }

    const found = findScheduleInputs(doc, strictSelectors);
    if (!found) {
      return { verified: false, reason: "未找到定时发布时间输入框" };
    }

    let readback = "";
    if (found.kind === "split") {
      if (!found.dateInput.isConnected || !found.timeInput.isConnected) {
        return { verified: false, reason: "定时日期或时间输入框已脱离文档" };
      }
      if (isControlDisabled(found.dateInput) || isControlDisabled(found.timeInput)) {
        return { verified: false, reason: "定时控件处于禁用状态" };
      }
      readback = `${String(found.dateInput.value || "").trim()} ${String(found.timeInput.value || "").trim()}`.trim();
    } else {
      if (!found.input.isConnected) {
        return { verified: false, reason: "定时时间输入框已脱离文档" };
      }
      if (isControlDisabled(found.input)) {
        return { verified: false, reason: "定时控件处于禁用状态" };
      }
      const directVal = String(found.input.value || "").trim();
      const pickerReadout = found.input.getAttribute?.("data-schedule-readback") || "";
      readback = directVal || pickerReadout;
    }

    if (!verifyScheduleReadback(readback, expectedDate, expectedTime)) {
      return {
        verified: false,
        reason: `定时发布时间回读核验失败（期望 ${formatted}，实际 ${readback || "空"}）`,
        readback,
      };
    }

    return { verified: true, readback };
  }

  /**
   * Fail-closed 定时发布设置与回读核验（统一北京时间 UTC+8）：
   * 只有当定时开关可用且已开启、日期时间输入框可用且已写入、回读值精确匹配目标 YYYY-MM-DD 与 HH:mm 时，
   * 才返回 { applied: true, verified: true, readback }。
   */
  async function applyScheduleIfNeeded(doc, win, scheduledPublishAt, options) {
    if (!scheduledPublishAt) {
      return { applied: false, verified: true };
    }

    const formatted = formatScheduledDateTime(scheduledPublishAt);
    if (!formatted) {
      return { applied: false, verified: false, reason: "定时发布时间格式无效" };
    }
    const [expectedDate, expectedTime] = formatted.split(" ");
    const strictSelectors = Boolean(options && options.strictSelectors);
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 40;
    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 2500;

    // (a) 查找并开启定时发布开关（禁用控件直接拒绝）
    const toggle = findScheduleToggle(doc);
    if (!toggle) {
      return { applied: false, verified: false, reason: "未找到定时发布开关控件" };
    }
    if (isControlDisabled(toggle)) {
      return { applied: false, verified: false, reason: "定时控件处于禁用状态" };
    }
    activateToggleElement(toggle, win);
    if (!isToggleEnabled(toggle)) {
      await sleep(Math.min(pollIntervalMs, 25));
    }
    if (isControlDisabled(toggle)) {
      return { applied: false, verified: false, reason: "定时控件处于禁用状态" };
    }
    if (!isToggleEnabled(toggle)) {
      return { applied: false, verified: false, reason: "定时发布开关未能确认开启" };
    }

    // (b) 查找定时日期/时间输入框（禁用控件直接拒绝）
    const found = await waitForDeepElement(
      doc,
      () => findScheduleInputs(doc, strictSelectors),
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
    );
    if (!found) {
      return { applied: false, verified: false, reason: "未找到定时发布时间输入框" };
    }

    if (found.kind === "split") {
      if (isControlDisabled(found.dateInput) || isControlDisabled(found.timeInput)) {
        return { applied: false, verified: false, reason: "定时控件处于禁用状态" };
      }
      setNativeControlValue(found.dateInput, expectedDate, win);
      setNativeControlValue(found.timeInput, expectedTime, win);
    } else {
      if (isControlDisabled(found.input)) {
        return { applied: false, verified: false, reason: "定时控件处于禁用状态" };
      }
      const inputType = String(found.input.type || "").toLowerCase();
      const valueToSet = inputType === "datetime-local" ? `${expectedDate}T${expectedTime}` : formatted;
      setNativeControlValue(found.input, valueToSet, win);
    }

    // 等待受控组件可能的同步/微任务回写，随后执行统一同步核验
    await sleep(Math.min(pollIntervalMs, 20));

    const check = verifyScheduleStateNow(doc, scheduledPublishAt, { strictSelectors });
    if (!check.verified) {
      return {
        applied: false,
        verified: false,
        reason: check.reason,
        readback: check.readback,
      };
    }

    return {
      applied: true,
      verified: true,
      readback: check.readback,
    };
  }

  // —— 最终发布按钮查找、真实上传态检测、严格门控与封面诚实披露 ——

  function isButtonDisabled(btn) {
    if (!btn) return true;
    if (btn.disabled === true) return true;
    const ariaDisabled = String(btn.getAttribute?.("aria-disabled") || "").toLowerCase();
    if (ariaDisabled === "true") return true;
    const cls = String(btn.className || "").toLowerCase();
    return (
      cls.includes("disabled")
      || cls.includes("is-loading")
      || cls.includes("btn_loading")
      || cls.includes("ant-btn-loading")
      || cls.includes("semi-button-loading")
    );
  }

  function hasUploadFailureSignal(doc, win) {
    const explicitFail = queryDeepSelector(doc, [
      '[data-upload-state="failed"]',
      '[data-upload-state="error"]',
      '[data-testid="upload-failed"]',
    ]);
    if (explicitFail && !isElementHidden(explicitFail, win)) {
      return true;
    }

    const candidates = queryDeepSelectorAll(
      doc,
      'span, div, p, [role="alert"], .semi-toast, .ant-message, .el-message',
    );
    const failRe = /(?:上传失败|转码失败|格式不支持|视频处理失败|请重新上传)/;
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      if (isElementHidden(el, win)) continue;
      if (el.isContentEditable || el.getAttribute?.("contenteditable") === "true") continue;
      if (el.children && el.children.length > 3) continue;
      const text = normalizeText(el.textContent);
      if (!text || text.length > 80) continue;
      if (failRe.test(text)) {
        return true;
      }
    }
    return false;
  }

  function isUploadCompletedText(text) {
    if (!text) return false;
    return /(?:上传完成|上传成功|已完成|处理完成|转码完成)/.test(text);
  }

  function hasPercentageLessThan100(text) {
    if (!text || !text.includes("%")) return false;
    const matches = text.match(/(\d+(?:\.\d+)?)%/g);
    if (!matches) return false;
    for (let i = 0; i < matches.length; i++) {
      const num = Number.parseFloat(matches[i].slice(0, -1));
      if (Number.isFinite(num) && num < 100) {
        return true;
      }
    }
    return false;
  }

  function isInsideUploadContainer(node) {
    if (!node || typeof node.closest !== "function") return false;
    return Boolean(
      node.closest(
        '[class*="upload"], [data-testid*="upload"], [class*="video-uploader"], [class*="file-item"]',
      ),
    );
  }

  function hasActiveUploadIndicator(doc, win) {
    // 1. 显式上传中/未就绪属性（兼容平台标注与单测信号）
    const explicitUploading = queryDeepSelector(doc, [
      '[data-upload-state="uploading"]',
      '[data-testid="upload-in-progress"]',
      '[data-upload-ready="false"]',
    ]);
    if (explicitUploading && !isElementHidden(explicitUploading, win)) {
      return true;
    }

    // 2. 真实创作者页进度条与加载态控件（通用 spinner 仅在上传容器内判定）
    const progressNodes = queryDeepSelectorAll(doc, [
      '[role="progressbar"]',
      'progress',
      '.semi-spin',
      '.ant-spin-spinning',
      '.el-loading-mask',
      '[class*="upload-progress"]',
      '[class*="uploading"]',
      '[class*="progress-bar"]',
    ]);
    for (let i = 0; i < progressNodes.length; i++) {
      const node = progressNodes[i];
      if (isElementHidden(node, win)) continue;
      const cls = String(node.className || "").toLowerCase();
      const isGenericSpinner =
        cls.includes("semi-spin") || cls.includes("ant-spin-spinning") || cls.includes("el-loading-mask");
      if (isGenericSpinner && !isInsideUploadContainer(node)) {
        continue;
      }
      const ariaNow = node.getAttribute?.("aria-valuenow");
      const ariaMax = node.getAttribute?.("aria-valuemax") || "100";
      if (ariaNow !== null && ariaNow !== "" && Number(ariaNow) >= Number(ariaMax)) continue;
      if (String(node.tagName || "").toUpperCase() === "PROGRESS") {
        const val = Number(node.value);
        const max = Number(node.max || 100);
        if (Number.isFinite(val) && Number.isFinite(max) && val >= max) continue;
      }
      if (cls.includes("success") || cls.includes("done") || cls.includes("complete")) continue;
      const text = normalizeText(node.textContent);
      if (isUploadCompletedText(text) || (text.includes("100%") && !hasPercentageLessThan100(text))) {
        continue;
      }
      return true;
    }

    // 3. 真实创作者页可见百分比上传提示文本（优先识别完成词与真实数值 < 100%）
    const statusCandidates = queryDeepSelectorAll(doc, "span, div, p");
    for (let i = 0; i < statusCandidates.length; i++) {
      const el = statusCandidates[i];
      if (isElementHidden(el, win)) continue;
      if (el.isContentEditable || el.getAttribute?.("contenteditable") === "true") continue;
      if (el.children && el.children.length > 3) continue;
      const text = normalizeText(el.textContent);
      if (!text || text.length > 60) continue;
      if (isUploadCompletedText(text) && !hasPercentageLessThan100(text)) continue;
      if (/(?:上传中|正在上传|视频上传|转码中|处理中)/.test(text) && hasPercentageLessThan100(text)) {
        return true;
      }
      if (/^(?:上传中|正在上传|转码中|处理中)\.{0,3}$/.test(text)) {
        return true;
      }
    }

    return false;
  }

  function hasUploadReadySignal(doc, videoInput, win) {
    if (hasUploadFailureSignal(doc, win)) return false;

    const explicitReady = queryDeepSelector(doc, [
      '[data-upload-ready="true"]',
      '[data-upload-state="ready"]',
      '[data-upload-state="done"]',
      '[data-upload-state="completed"]',
    ]);
    if (explicitReady && !isElementHidden(explicitReady, win)) return true;

    const previewOrReupload = queryDeepSelector(doc, [
      'video[src]',
      'video source[src]',
      '[class*="video-preview"]',
      '[class*="upload-success"]',
    ]);
    if (previewOrReupload && !isElementHidden(previewOrReupload, win)) return true;

    // 若已向视频 input 注入文件且页面无活跃上传进度/失败指示，视作可配合已启用的发布按钮继续
    return Boolean(videoInput && videoInput.files && videoInput.files.length > 0 && !hasActiveUploadIndicator(doc, win));
  }

  function hasPostSubmitTransitionSignal(doc, win, initialUrl, submitBtn) {
    if (win && win.location && win.location.href && win.location.href !== initialUrl) {
      return true;
    }
    if (!submitBtn || !submitBtn.isConnected || isButtonDisabled(submitBtn)) {
      return true;
    }
    const toastCandidates = queryDeepSelectorAll(
      doc,
      '[role="alert"], [role="status"], .semi-toast, .ant-message, .el-message, [class*="toast"], [class*="message"]',
    );
    for (let i = 0; i < toastCandidates.length; i++) {
      const node = toastCandidates[i];
      if (isElementHidden(node, win)) continue;
      const text = normalizeText(node.textContent);
      if (/(?:发布成功|投稿成功|发表成功|已提交|审核中|定时发布成功|定时投稿成功)/.test(text)) {
        return true;
      }
    }
    return false;
  }

  function findPrimarySubmitButton(doc, exactLabels, win) {
    const candidates = queryDeepSelectorAll(doc, 'button, [role="button"]');
    for (let l = 0; l < exactLabels.length; l++) {
      const targetText = exactLabels[l];
      for (let i = 0; i < candidates.length; i++) {
        const btn = candidates[i];
        if (isElementHidden(btn, win)) continue;
        if (btn.closest && btn.closest('[role="dialog"], .weui-desktop-dialog')) continue;
        const typeAttr = String(btn.getAttribute?.("type") || "").toLowerCase();
        if (typeAttr === "reset") continue;
        const text = normalizeText(btn.textContent);
        if (text === targetText) {
          return btn;
        }
      }
    }
    return null;
  }

  function decorateNoteWithCoverStatus(baseNote, ctx) {
    if (ctx && ctx.posterExpected && !ctx.posterInjected) {
      return `${baseNote}${COVER_NOT_INJECTED_SUFFIX}`;
    }
    return baseNote;
  }

  const COVER_EDITOR_TRIGGER_TEXTS = Object.freeze([
    "上传封面",
    "更换封面",
    "修改封面",
    "编辑封面",
    "设置封面",
  ]);

  function openCoverUploadTriggerIfPresent(doc, win) {
    if (!doc) return false;
    const explicit = queryDeepSelector(doc, ['[data-testid="open-cover-editor"]']);
    if (explicit && !isElementHidden(explicit, win) && !isButtonDisabled(explicit)) {
      if (typeof explicit.click === "function") {
        explicit.click();
        return true;
      }
    }
    const candidates = queryDeepSelectorAll(
      doc,
      'button, [role="button"], .cover-edit-btn, [class*="cover-upload"], [class*="upload-cover"]',
    );
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      if (!el || isElementHidden(el, win) || isButtonDisabled(el)) continue;
      if (el.closest && el.closest('[role="dialog"], .weui-desktop-dialog')) continue;
      const text = normalizeText(el.textContent);
      if (COVER_EDITOR_TRIGGER_TEXTS.includes(text) && typeof el.click === "function") {
        el.click();
        return true;
      }
    }
    return false;
  }

  async function tryEnsureCoverInjected(ctx, videoInput) {
    if (!ctx || ctx.posterInjected || !ctx.posterFile) return;
    const immediate = findPosterFileInput(ctx.doc, videoInput);
    if (immediate) {
      assignFileToInput(immediate, ctx.posterFile, ctx.win);
      ctx.posterInjected = true;
      return;
    }
    if (ctx.posterExpected) {
      openCoverUploadTriggerIfPresent(ctx.doc, ctx.win);
      const polled = await waitForCoverFileInput(ctx.doc, videoInput, ctx.options);
      if (polled) {
        assignFileToInput(polled, ctx.posterFile, ctx.win);
        ctx.posterInjected = true;
      }
    }
  }

  async function finalizeByMode(ctx, videoInput, submitLabels, meta) {
    // 表单挂载完成后如封面仍未注入，执行一次短轮询兜底查找封面 input
    await tryEnsureCoverInjected(ctx, videoInput);

    const { doc, win, mode, scheduledPublishAt, options } = ctx;
    const scheduleResult = meta && meta.scheduleResult ? meta.scheduleResult : null;

    if (mode !== "auto_submit") {
      // 铁律：prefill_review 模式（含定时发布）严禁查找或点击最终发布按钮！
      const baseNote = scheduledPublishAt && scheduleResult && !scheduleResult.verified
        ? SCHEDULE_VERIFY_FAILED_NOTE
        : PREFILLED_REVIEW_NOTE;
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(baseNote, ctx),
      };
    }

    // F26：请求了自定义封面但未成功注入时，auto_submit 安全降级为 prefilled
    if (ctx.posterExpected && !ctx.posterInjected) {
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(COVER_REQUIRED_FAILED_NOTE, ctx),
      };
    }

    // F10：检测到显式上传/处理失败提示时，立即中止自动提交
    if (hasUploadFailureSignal(doc, win)) {
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(UPLOAD_FAILED_NOTE, ctx),
      };
    }

    // P0-2 Fail-Closed：请求了定时发布但定时未能设置并回读核验通过，绝对禁止点击发布！
    if (scheduledPublishAt && (!scheduleResult || !scheduleResult.verified)) {
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(SCHEDULE_VERIFY_FAILED_NOTE, ctx),
      };
    }

    const submitTimeoutMs =
      options && typeof options.submitReadyTimeoutMs === "number" ? options.submitReadyTimeoutMs : 45000;
    const pollIntervalMs =
      options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    let uploadFailed = false;
    const readyButton = await waitForDeepElement(
      doc,
      () => {
        if (hasUploadFailureSignal(doc, win)) {
          uploadFailed = true;
          return "__UPLOAD_FAILED__";
        }
        if (hasActiveUploadIndicator(doc, win)) return null;
        if (!hasUploadReadySignal(doc, videoInput, win)) return null;
        const btn = findPrimarySubmitButton(doc, submitLabels, win);
        if (!btn || isButtonDisabled(btn)) return null;
        return btn;
      },
      { timeoutMs: submitTimeoutMs, pollIntervalMs },
    );

    if (uploadFailed || readyButton === "__UPLOAD_FAILED__" || hasUploadFailureSignal(doc, win)) {
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(UPLOAD_FAILED_NOTE, ctx),
      };
    }

    if (!readyButton) {
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(SUBMIT_TIMEOUT_FALLBACK_NOTE, ctx),
      };
    }

    // P1-2：点击发布前必须向后台持久化 submitAttemptedAt，防止页面刷新或后台重启后重复发布
    if (typeof ctx.onBeforeSubmit === "function") {
      const lock = await ctx.onBeforeSubmit();
      if (lock && lock.allowed === false) {
        return {
          status: "prefilled",
          note: decorateNoteWithCoverStatus(lock.reason || DUPLICATE_SUBMIT_GUARD_NOTE, ctx),
        };
      }
    }

    // F01 + F11：获取提交锁后与 click() 之间严禁插入任何 await！同步重新核验定时状态、上传状态与按钮可见可用性
    if (scheduledPublishAt) {
      const finalScheduleCheck = verifyScheduleStateNow(doc, scheduledPublishAt, { strictSelectors: true });
      if (!finalScheduleCheck.verified) {
        return {
          status: "prefilled",
          note: decorateNoteWithCoverStatus(
            finalScheduleCheck.reason ? `${SCHEDULE_VERIFY_FAILED_NOTE}（${finalScheduleCheck.reason}）` : SCHEDULE_VERIFY_FAILED_NOTE,
            ctx,
          ),
        };
      }
    }

    if (hasUploadFailureSignal(doc, win)) {
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(UPLOAD_FAILED_NOTE, ctx),
      };
    }

    const finalButton = findPrimarySubmitButton(doc, submitLabels, win);
    if (!finalButton || !finalButton.isConnected || isElementHidden(finalButton, win) || isButtonDisabled(finalButton)) {
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(SUBMIT_TIMEOUT_FALLBACK_NOTE, ctx),
      };
    }

    const initialUrl = win && win.location ? win.location.href : "";
    finalButton.click();

    // F11 + P1-4：点击发布后观测页面跳转 / 成功提示 / 按钮禁用或卸载，只有真实观测到过渡信号才返回 submitted
    const postSubmitWaitMs =
      options && typeof options.postSubmitWaitMs === "number" ? options.postSubmitWaitMs : 1500;
    let sawTransition = hasPostSubmitTransitionSignal(doc, win, initialUrl, finalButton);
    if (!sawTransition && postSubmitWaitMs > 0) {
      const deadline = Date.now() + postSubmitWaitMs;
      while (Date.now() < deadline) {
        await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
        if (hasPostSubmitTransitionSignal(doc, win, initialUrl, finalButton)) {
          sawTransition = true;
          break;
        }
      }
    }

    if (!sawTransition) {
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(POST_SUBMIT_UNCONFIRMED_NOTE, ctx),
      };
    }

    return {
      status: "submitted",
      note: decorateNoteWithCoverStatus(AUTO_SUBMITTED_NOTE, ctx),
    };
  }

  // —— 五大平台具体 DOM 适配器 ——

  async function ensureUploadAndInjectMedia(ctx) {
    const { doc, win, videoFile, posterFile, options } = ctx;
    if (hasExplicitLoginGateWithoutUpload(doc, win)) {
      return { ok: false, result: { status: "failed", note: LOGIN_REQUIRED_NOTE } };
    }

    const uploadInputTimeoutMs =
      options && typeof options.uploadInputTimeoutMs === "number" ? options.uploadInputTimeoutMs : 10000;
    const pollIntervalMs =
      options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    const videoInput = await waitForDeepElement(
      doc,
      () => findVideoFileInput(doc),
      { timeoutMs: uploadInputTimeoutMs, pollIntervalMs },
    );

    if (!videoInput || (win && win.location && isLikelyLoginUrl(win.location.href))) {
      return { ok: false, result: { status: "failed", note: LOGIN_REQUIRED_NOTE } };
    }

    assignFileToInput(videoInput, videoFile, win);

    if (posterFile) {
      const posterInput = findPosterFileInput(doc, videoInput);
      if (posterInput) {
        assignFileToInput(posterInput, posterFile, win);
        ctx.posterInjected = true;
      }
    }

    return { ok: true, videoInput };
  }

  /** 1. 抖音创作者服务平台（creator.douyin.com） */
  async function adaptDouyin(ctx) {
    const { doc, win, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const mediaStep = await ensureUploadAndInjectMedia(ctx);
    if (!mediaStep.ok) return mediaStep.result;

    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    const titleHigh = [
      '[data-testid="douyin-title-input"]',
      'input[placeholder*="作品标题"]',
      'input[placeholder*="填写作品标题"]',
      '.semi-input[placeholder*="标题"]',
    ];
    const titleFallback = ['input[placeholder*="标题"]'];

    const editorHigh = [
      '[data-testid="douyin-desc-editor"]',
      '.zone-container[contenteditable="true"]',
      '[contenteditable="true"][data-placeholder*="作品简介"]',
      '[contenteditable="true"][data-placeholder*="描述"]',
      '[contenteditable="true"][placeholder*="作品"]',
      'textarea[placeholder*="作品简介"]',
      'textarea[placeholder*="描述"]',
    ];
    const editorFallback = ['[contenteditable="true"]', 'textarea'];

    const titleMatch = await waitForScopedField(doc, titleHigh, titleFallback, isAutoSubmit, {
      timeoutMs: fieldTimeoutMs,
      pollIntervalMs,
    });
    const descMatch = await waitForScopedField(doc, editorHigh, editorFallback, isAutoSubmit, {
      timeoutMs: fieldTimeoutMs,
      pollIntervalMs,
    });

    const titleInput = titleMatch.element;
    const descEditor = descMatch.element;

    if (isAutoSubmit && (!titleInput || !descEditor)) {
      await tryEnsureCoverInjected(ctx, mediaStep.videoInput);
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(STRICT_SELECTOR_DOWNGRADE_NOTE, ctx),
      };
    }
    if (!titleInput && !descEditor) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const title = sliceChars(String(target.title || "").trim(), PLATFORM_LIMITS.douyin.titleMax);
    const description = sliceChars(String(target.description || "").trim(), PLATFORM_LIMITS.douyin.descMax);
    const tags = sanitizeTagList(target.tags, PLATFORM_LIMITS.douyin.maxTags, PLATFORM_LIMITS.douyin.tagMax);

    if (titleInput && title) {
      setNativeControlValue(titleInput, title, win);
    }
    if (descEditor) {
      await fillDescriptionAndTags(descEditor, description, tags, doc, win, options);
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeByMode(ctx, mediaStep.videoInput, ["发布"], { scheduleResult });
  }

  /** 2. 微信视频号助手（channels.weixin.qq.com，含 wujie-app Shadow DOM 穿透） */
  function isOriginalDeclarationDialog(dialog) {
    if (!dialog) return false;
    const text = normalizeText(dialog.textContent);
    const ariaLabel = normalizeText(dialog.getAttribute?.("aria-label") || "");
    const combined = `${ariaLabel} ${text}`;
    // F12：严禁匹配含「删除 / 非原创 / 搬运」的弹窗，防止误点删除原创草稿确认
    if (combined.includes("删除") || combined.includes("非原创") || combined.includes("搬运")) {
      return false;
    }
    return (
      combined.includes("原创声明")
      || combined.includes("声明原创")
      || combined.includes("原创协议")
    );
  }

  function findActiveOriginalDeclarationDialog(doc, win) {
    const dialogs = queryDeepSelectorAll(doc, [
      '[data-testid="original-confirm-dialog"]',
      '[role="dialog"]',
      '.weui-desktop-dialog',
      '.original-proto-dialog',
    ]);
    for (let i = 0; i < dialogs.length; i++) {
      const dialog = dialogs[i];
      if (isElementHidden(dialog, win)) continue;
      if (isOriginalDeclarationDialog(dialog)) {
        return dialog;
      }
    }
    return null;
  }

  function hasBlockingUnrelatedDialog(doc, win) {
    const dialogs = queryDeepSelectorAll(doc, [
      '[role="dialog"]',
      '.weui-desktop-dialog',
      '.ant-modal',
      '.semi-modal',
      '.el-dialog',
    ]);
    for (let i = 0; i < dialogs.length; i++) {
      const dialog = dialogs[i];
      if (isElementHidden(dialog, win)) continue;
      if (!isOriginalDeclarationDialog(dialog)) {
        return true;
      }
    }
    return false;
  }

  async function applyWeixinOriginalDeclaration(doc, win, options, mode) {
    // P1-3：prefill_review 模式下绝不替用户勾选原创声明法律协议或自动确认原创弹窗
    if (mode !== "auto_submit") {
      return false;
    }

    const findOriginalCheckbox = () => {
      const direct = queryDeepSelector(doc, [
        '[data-testid="declare-original"]',
        '.declare-original-checkbox input[type="checkbox"]',
        'input[type="checkbox"][name*="original" i]',
      ]);
      if (direct) return direct;

      const labels = queryDeepSelectorAll(doc, 'label, .original-wrap, .declare-original-wrap, div');
      for (let i = 0; i < labels.length; i++) {
        const node = labels[i];
        if (node.closest && node.closest('[role="dialog"], .weui-desktop-dialog')) continue;
        const text = normalizeText(node.textContent);
        if (!text || text.length > 36) continue;
        if (text.includes("声明原创") || text === "原创") {
          const ctrl = findAssociatedControl(node, doc);
          if (ctrl) return ctrl;
        }
      }
      return null;
    };

    const checkbox = findOriginalCheckbox();
    if (!checkbox || isControlDisabled(checkbox)) return false;

    const alreadyChecked =
      checkbox.checked === true || checkbox.getAttribute?.("aria-checked") === "true";
    if (!alreadyChecked) {
      activateToggleElement(checkbox, win);
    }

    const modalTimeoutMs = options && typeof options.modalTimeoutMs === "number" ? options.modalTimeoutMs : 400;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 30;
    const dialog = await waitForDeepElement(
      doc,
      () => findActiveOriginalDeclarationDialog(doc, win),
      { timeoutMs: modalTimeoutMs, pollIntervalMs },
    );

    if (dialog) {
      // 仅在已确认属于「原创声明」的弹窗容器内部查找勾选框与确认按钮，绝不执行全文档搜索
      const agreeBox = dialog.querySelector('input[type="checkbox"], [role="checkbox"]');
      if (agreeBox) {
        if (!activateToggleElement(agreeBox, win)) {
          return false;
        }
      }
      const buttons = dialog.querySelectorAll('button, [role="button"]');
      const confirmTexts = ["声明原创", "同意并声明", "确定", "确认"];
      let clickedConfirm = false;
      for (let i = 0; i < buttons.length; i++) {
        const btn = buttons[i];
        if (isButtonDisabled(btn)) continue;
        const text = normalizeText(btn.textContent);
        if (confirmTexts.includes(text)) {
          btn.click();
          clickedConfirm = true;
          break;
        }
      }
      if (!clickedConfirm) {
        return false;
      }
    }

    return checkbox.checked === true || checkbox.getAttribute?.("aria-checked") === "true";
  }

  async function adaptWeixinChannels(ctx) {
    const { doc, win, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const mediaStep = await ensureUploadAndInjectMedia(ctx);
    if (!mediaStep.ok) return mediaStep.result;

    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    const shortTitleHigh = [
      '[data-testid="weixin-short-title"]',
      'input[placeholder*="概括视频主要内容"]',
      'input[placeholder*="短标题"]',
      '.post-short-title-wrap input',
    ];
    const shortTitleFallback = ['input[placeholder*="标题"]'];

    const descHigh = [
      '[data-testid="weixin-desc-editor"]',
      '.input-editor[contenteditable="true"]',
      '[contenteditable="true"][data-placeholder*="添加描述"]',
      '[contenteditable="true"][data-placeholder*="描述"]',
      'textarea[placeholder*="描述"]',
    ];
    const descFallback = ['[data-placeholder*="描述"]', '[contenteditable="true"]'];

    const titleMatch = await waitForScopedField(doc, shortTitleHigh, shortTitleFallback, isAutoSubmit, {
      timeoutMs: fieldTimeoutMs,
      pollIntervalMs,
    });
    const descMatch = await waitForScopedField(doc, descHigh, descFallback, isAutoSubmit, {
      timeoutMs: fieldTimeoutMs,
      pollIntervalMs,
    });

    const shortTitleInput = titleMatch.element;
    const descEditor = descMatch.element;

    if (isAutoSubmit && (!shortTitleInput || !descEditor)) {
      await tryEnsureCoverInjected(ctx, mediaStep.videoInput);
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(STRICT_SELECTOR_DOWNGRADE_NOTE, ctx),
      };
    }
    if (!shortTitleInput && !descEditor) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const shortTitle = sliceChars(
      String(target.title || "").trim(),
      PLATFORM_LIMITS.weixin_channels.titleMax,
    );
    const description = sliceChars(
      String(target.description || "").trim(),
      PLATFORM_LIMITS.weixin_channels.descMax,
    );
    const tags = sanitizeTagList(
      target.tags,
      PLATFORM_LIMITS.weixin_channels.maxTags,
      PLATFORM_LIMITS.weixin_channels.tagMax,
    );

    if (shortTitleInput && shortTitle) {
      setNativeControlValue(shortTitleInput, shortTitle, win);
    }
    if (descEditor) {
      await fillDescriptionAndTags(descEditor, description, tags, doc, win, options);
    }

    let originalOk = true;
    if (target.declareOriginal === true) {
      originalOk = await applyWeixinOriginalDeclaration(doc, win, options, mode);
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    // F12：auto_submit 下若要求原创声明但未能确认，或存在无关遮挡弹窗，则强制降级预填
    if (isAutoSubmit && ((target.declareOriginal === true && !originalOk) || hasBlockingUnrelatedDialog(doc, win))) {
      await tryEnsureCoverInjected(ctx, mediaStep.videoInput);
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(ORIGINAL_DECLARATION_FAILED_NOTE, ctx),
      };
    }

    return finalizeByMode(ctx, mediaStep.videoInput, ["发表", "发布"], { scheduleResult });
  }

  /** 3. 小红书创作者服务平台（creator.xiaohongshu.com） */
  async function adaptXiaohongshu(ctx) {
    const { doc, win, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const mediaStep = await ensureUploadAndInjectMedia(ctx);
    if (!mediaStep.ok) return mediaStep.result;

    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    const titleHigh = [
      '[data-testid="xhs-title-input"]',
      'input[placeholder*="填写标题"]',
      '.titleInput input',
      '.c-input_inner[placeholder*="标题"]',
    ];
    const titleFallback = ['input[placeholder*="标题"]'];

    const editorHigh = [
      '[data-testid="xhs-desc-editor"]',
      '.ql-editor[contenteditable="true"]',
      '.tiptap.ProseMirror[contenteditable="true"]',
      '#post-textarea',
      '[contenteditable="true"][data-placeholder*="正文"]',
      '[contenteditable="true"][placeholder*="正文"]',
      'textarea[placeholder*="正文"]',
      'textarea[placeholder*="描述"]',
    ];
    const editorFallback = ['[contenteditable="true"]'];

    const titleMatch = await waitForScopedField(doc, titleHigh, titleFallback, isAutoSubmit, {
      timeoutMs: fieldTimeoutMs,
      pollIntervalMs,
    });
    const descMatch = await waitForScopedField(doc, editorHigh, editorFallback, isAutoSubmit, {
      timeoutMs: fieldTimeoutMs,
      pollIntervalMs,
    });

    const titleInput = titleMatch.element;
    const descEditor = descMatch.element;

    if (isAutoSubmit && (!titleInput || !descEditor)) {
      await tryEnsureCoverInjected(ctx, mediaStep.videoInput);
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(STRICT_SELECTOR_DOWNGRADE_NOTE, ctx),
      };
    }
    if (!titleInput && !descEditor) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const title = sliceChars(String(target.title || "").trim(), PLATFORM_LIMITS.xiaohongshu.titleMax);
    const description = sliceChars(String(target.description || "").trim(), PLATFORM_LIMITS.xiaohongshu.descMax);
    const tags = sanitizeTagList(target.tags, PLATFORM_LIMITS.xiaohongshu.maxTags, PLATFORM_LIMITS.xiaohongshu.tagMax);

    if (titleInput && title) {
      setNativeControlValue(titleInput, title, win);
    }
    if (descEditor) {
      await fillDescriptionAndTags(descEditor, description, tags, doc, win, options);
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeByMode(ctx, mediaStep.videoInput, ["发布"], { scheduleResult });
  }

  /** 4. 哔哩哔哩创作中心（member.bilibili.com） */
  function isLikelySearchInput(el) {
    if (!el) return false;
    const type = String(el.getAttribute?.("type") || el.type || "").toLowerCase();
    if (type === "search") return true;
    const placeholder = String(el.getAttribute?.("placeholder") || "").toLowerCase();
    const ariaLabel = String(el.getAttribute?.("aria-label") || "").toLowerCase();
    const nameAttr = String(el.getAttribute?.("name") || "").toLowerCase();
    const cls = String(el.className || "").toLowerCase();
    if (
      placeholder.includes("搜索")
      || ariaLabel.includes("搜索")
      || nameAttr.includes("search")
      || nameAttr === "keyword"
      || cls.includes("search")
    ) {
      return true;
    }
    if (
      typeof el.closest === "function"
      && el.closest('header, nav, [role="search"], .nav-search-box, .header-search, [class*="search-bar"]')
    ) {
      return true;
    }
    return false;
  }

  function findBilibiliTitleInput(doc, isAutoSubmit) {
    const titleHigh = [
      '[data-testid="bili-title-input"]',
      'input[placeholder*="标题"][maxlength="80"]',
      'input[placeholder*="请输入稿件标题"]',
      'input[maxlength="80"]',
    ];
    const titleFallback = ['input[placeholder*="标题"]'];
    const selectors = isAutoSubmit ? titleHigh : [...titleHigh, ...titleFallback];
    const candidates = queryDeepSelectorAll(doc, selectors);
    for (let i = 0; i < candidates.length; i++) {
      if (!isLikelySearchInput(candidates[i])) {
        return candidates[i];
      }
    }
    return null;
  }

  function applyBilibiliCopyright(doc, win, declareOriginal) {
    const wantOriginal = declareOriginal !== false;
    const directSelectors = wantOriginal
      ? ['[data-testid="bili-copyright-original"]', 'input[type="radio"][value="1"]', 'input[type="radio"][value="original"]']
      : ['[data-testid="bili-copyright-repost"]', 'input[type="radio"][value="2"]', 'input[type="radio"][value="repost"]'];

    let ctrl = queryDeepSelector(doc, directSelectors);
    if (!ctrl) {
      const keyword = wantOriginal ? "自制" : "转载";
      const candidates = queryDeepSelectorAll(doc, 'label, [role="radio"], .check-radio-v2-container');
      for (let i = 0; i < candidates.length; i++) {
        const el = candidates[i];
        const text = normalizeText(el.textContent);
        if (text === keyword || text.startsWith(keyword)) {
          ctrl = findAssociatedControl(el, doc) || el;
          break;
        }
      }
    }
    if (!ctrl || isControlDisabled(ctrl)) return false;
    activateToggleElement(ctrl, win);
    return isToggleEnabled(ctrl);
  }

  function applyBilibiliCategoryIfPresent(doc, win, bilibiliTid) {
    if (typeof bilibiliTid !== "number" || bilibiliTid < 1) return true;
    const tidStr = String(bilibiliTid);
    const optionEl = queryDeepSelector(doc, [
      `[data-tid="${tidStr}"]`,
      `[data-testid="bili-tid-${tidStr}"]`,
    ]);
    if (optionEl) {
      if (isControlDisabled(optionEl)) return false;
      if (typeof optionEl.click === "function") {
        optionEl.click();
      }
      // 若页面使用选中标记（aria-selected / data-selected / active），核验目标节点确实被选中而非停留在其他分区
      const allTidOptions = queryDeepSelectorAll(doc, '[data-tid], [data-testid^="bili-tid-"]');
      const hasSelectionMarker = (el) =>
        el.getAttribute?.("aria-selected") === "true"
        || el.getAttribute?.("aria-checked") === "true"
        || el.getAttribute?.("data-selected") === "true"
        || hasExactClassToken(el, TOGGLE_ACTIVE_CLASS_TOKENS);
      const anyMarked = allTidOptions.some(hasSelectionMarker);
      if (anyMarked && !hasSelectionMarker(optionEl)) {
        return false;
      }
      return true;
    }
    const selectEl = queryDeepSelector(doc, ['select[name="tid"]', '[data-testid="bili-tid-select"]']);
    if (selectEl) {
      if (isControlDisabled(selectEl)) return false;
      const options = selectEl.options ? Array.from(selectEl.options) : [];
      const hasMatchingOption = options.length === 0 || options.some((opt) => String(opt.value) === tidStr && !opt.disabled);
      if (!hasMatchingOption) return false;
      setNativeControlValue(selectEl, tidStr, win);
      return String(selectEl.value || "") === tidStr;
    }
    return false;
  }

  async function adaptBilibili(ctx) {
    const { doc, win, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const mediaStep = await ensureUploadAndInjectMedia(ctx);
    if (!mediaStep.ok) return mediaStep.result;

    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;
    const tagSettleMs = options && typeof options.tagSettleMs === "number" ? options.tagSettleMs : 80;

    const tagHigh = [
      '[data-testid="bili-tag-input"]',
      'input[placeholder*="按回车键Enter创建标签"]',
      '.tag-input-wrp input',
      'input[placeholder*="标签"]',
    ];
    const tagFallback = ['input[placeholder*="回车"]'];

    const descHigh = [
      '[data-testid="bili-desc-input"]',
      'textarea[placeholder*="填写更全面的相关信息"]',
      'textarea[placeholder*="简介"]',
      '.archive-info-editor [contenteditable="true"]',
      '[contenteditable="true"][placeholder*="简介"]',
    ];
    const descFallback = ['textarea'];

    const titleInput = await waitForDeepElement(
      doc,
      () => findBilibiliTitleInput(doc, isAutoSubmit),
      { timeoutMs: fieldTimeoutMs, pollIntervalMs },
    );

    const descInput = queryDeepSelector(doc, isAutoSubmit ? descHigh : [...descHigh, ...descFallback]);
    if (isAutoSubmit && (!titleInput || !descInput)) {
      await tryEnsureCoverInjected(ctx, mediaStep.videoInput);
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(STRICT_SELECTOR_DOWNGRADE_NOTE, ctx),
      };
    }
    if (!titleInput) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const copyrightOk = applyBilibiliCopyright(doc, win, target.declareOriginal);
    const categoryOk = applyBilibiliCategoryIfPresent(doc, win, target.bilibiliTid);

    const title = sliceChars(String(target.title || "").trim(), PLATFORM_LIMITS.bilibili.titleMax);
    const description = sliceChars(String(target.description || "").trim(), PLATFORM_LIMITS.bilibili.descMax);
    const tags = sanitizeTagList(target.tags, PLATFORM_LIMITS.bilibili.maxTags, PLATFORM_LIMITS.bilibili.tagMax);

    if (title) {
      setNativeControlValue(titleInput, title, win);
    }

    const tagInput = queryDeepSelector(doc, isAutoSubmit ? tagHigh : [...tagHigh, ...tagFallback]);
    if (tagInput && tags.length > 0) {
      for (let i = 0; i < tags.length; i++) {
        setNativeControlValue(tagInput, tags[i], win);
        dispatchEnterKey(tagInput, win);
        // 等待 Vue/React 异步状态批处理消费回车事件后，若仍残留当前标签值再清空
        if (tagSettleMs > 0) {
          await sleep(tagSettleMs);
        }
        if (tagInput.value === tags[i]) {
          setNativeControlValue(tagInput, "", win);
        }
      }
    }

    if (descInput && description) {
      const descTag = String(descInput.tagName || "").toUpperCase();
      if (descTag === "TEXTAREA" || descTag === "INPUT") {
        setNativeControlValue(descInput, description, win);
      } else {
        await fillDescriptionAndTags(descInput, description, [], doc, win, options);
      }
    }

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    // F13：auto_submit 下若版权或目标叶子分区未能可靠生效，严禁自动点击投稿
    if (isAutoSubmit && (!copyrightOk || !categoryOk)) {
      await tryEnsureCoverInjected(ctx, mediaStep.videoInput);
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(BILIBILI_METADATA_FAILED_NOTE, ctx),
      };
    }

    // P0-2：B站设了定时发布时只允许匹配「定时投稿 / 定时发布」，绝不点击「立即投稿」！
    const submitLabels = scheduledPublishAt ? ["定时投稿", "定时发布"] : ["立即投稿"];
    return finalizeByMode(ctx, mediaStep.videoInput, submitLabels, { scheduleResult });
  }

  /** 5. 快手创作者服务平台（cp.kuaishou.com） */
  async function adaptKuaishou(ctx) {
    const { doc, win, target, mode, scheduledPublishAt, options } = ctx;
    const isAutoSubmit = mode === "auto_submit";
    const mediaStep = await ensureUploadAndInjectMedia(ctx);
    if (!mediaStep.ok) return mediaStep.result;

    const fieldTimeoutMs = options && typeof options.fieldTimeoutMs === "number" ? options.fieldTimeoutMs : 12000;
    const pollIntervalMs = options && typeof options.pollIntervalMs === "number" ? options.pollIntervalMs : 50;

    const editorHigh = [
      '[data-testid="kuaishou-desc-editor"]',
      '#work-description-edit',
      '[contenteditable="true"][placeholder*="描述"]',
      '[contenteditable="true"][data-placeholder*="描述"]',
      '[contenteditable="true"][placeholder*="话题"]',
      'textarea[placeholder*="描述"]',
      'textarea[placeholder*="作品"]',
    ];
    const editorFallback = ['[contenteditable="true"]', 'textarea'];

    const descMatch = await waitForScopedField(doc, editorHigh, editorFallback, isAutoSubmit, {
      timeoutMs: fieldTimeoutMs,
      pollIntervalMs,
    });
    const descEditor = descMatch.element;

    if (isAutoSubmit && !descEditor) {
      await tryEnsureCoverInjected(ctx, mediaStep.videoInput);
      return {
        status: "prefilled",
        note: decorateNoteWithCoverStatus(STRICT_SELECTOR_DOWNGRADE_NOTE, ctx),
      };
    }
    if (!descEditor) {
      return { status: "failed", note: LOGIN_REQUIRED_NOTE };
    }

    const title = sliceChars(String(target.title || "").trim(), PLATFORM_LIMITS.kuaishou.titleMax);
    const rawDesc = String(target.description || "").trim();
    const tags = sanitizeTagList(target.tags, PLATFORM_LIMITS.kuaishou.maxTags, PLATFORM_LIMITS.kuaishou.tagMax);

    const optionalTitleInput = queryDeepSelector(doc, [
      '[data-testid="kuaishou-title-input"]',
      'input[placeholder*="标题"]',
    ]);
    let separateTitleFilled = false;
    if (optionalTitleInput && title) {
      setNativeControlValue(optionalTitleInput, title, win);
      separateTitleFilled = String(optionalTitleInput.value || "").trim().length > 0;
    }

    // F27：存在独立标题框并已填写时，不再将标题重复拼入描述正文，避免截断末尾正文
    const descBody = sliceChars(
      separateTitleFilled ? rawDesc : [title, rawDesc].filter(Boolean).join("\n"),
      PLATFORM_LIMITS.kuaishou.descMax,
    );
    await fillDescriptionAndTags(descEditor, descBody, tags, doc, win, options);

    const scheduleResult = scheduledPublishAt
      ? await applyScheduleIfNeeded(doc, win, scheduledPublishAt, Object.assign({}, options, { strictSelectors: isAutoSubmit }))
      : null;

    return finalizeByMode(ctx, mediaStep.videoInput, ["发布"], { scheduleResult });
  }

  const PLATFORM_ADAPTERS = Object.freeze({
    douyin: adaptDouyin,
    weixin_channels: adaptWeixinChannels,
    xiaohongshu: adaptXiaohongshu,
    bilibili: adaptBilibili,
    kuaishou: adaptKuaishou,
  });

  async function runPlatformAdapter(params) {
    if (!params || !params.target || typeof params.target.platform !== "string") {
      return { status: "failed", note: "缺少目标平台分发参数。" };
    }
    const platform = params.target.platform;
    const adapter = PLATFORM_ADAPTERS[platform];
    if (typeof adapter !== "function") {
      return { status: "failed", note: `不支持的目标平台：${platform}` };
    }
    const doc = params.doc || root.document;
    const win = params.win || root.window;
    if (!doc || !win) {
      return { status: "failed", note: "未获取到有效的创作者页面文档上下文。" };
    }
    if (!params.videoFile) {
      return { status: "failed", note: "未接收到成片视频文件流。" };
    }

    const hasTargetPoster =
      Boolean(params.target.hasPoster)
      || (typeof params.target.posterUrl === "string" && params.target.posterUrl.trim().length > 0);
    const posterExpected = Boolean(params.posterExpected || params.posterFile || hasTargetPoster);

    return adapter({
      doc,
      win,
      videoFile: params.videoFile,
      posterFile: params.posterFile || null,
      posterExpected,
      posterInjected: false,
      target: params.target,
      mode: params.mode === "auto_submit" ? "auto_submit" : "prefill_review",
      scheduledPublishAt: params.scheduledPublishAt || null,
      onBeforeSubmit: typeof params.onBeforeSubmit === "function" ? params.onBeforeSubmit : null,
      options: params.options || {},
    });
  }

  root.FrameCnPublisherAdapters = {
    FRAME_CN_PUBLISHER_CHANNEL,
    FRAME_CN_PUBLISHER_VERSION,
    MEDIA_STREAM_PORT_NAME,
    MAX_WIRE_CHUNK_BYTES,
    RAW_MEDIA_CHUNK_BYTES,
    DEFAULT_MAX_IN_FLIGHT_CHUNKS,
    MAX_VIDEO_STREAM_BYTES,
    LARGE_VIDEO_SERIAL_THRESHOLD_BYTES,
    MAX_POSTER_STREAM_BYTES,
    BEIJING_UTC_OFFSET_MS,
    LOGIN_REQUIRED_NOTE,
    PREFILLED_REVIEW_NOTE,
    AUTO_SUBMITTED_NOTE,
    SUBMIT_TIMEOUT_FALLBACK_NOTE,
    SCHEDULE_VERIFY_FAILED_NOTE,
    POST_SUBMIT_UNCONFIRMED_NOTE,
    UPLOAD_FAILED_NOTE,
    ORIGINAL_DECLARATION_FAILED_NOTE,
    BILIBILI_METADATA_FAILED_NOTE,
    COVER_REQUIRED_FAILED_NOTE,
    STRICT_SELECTOR_DOWNGRADE_NOTE,
    DUPLICATE_SUBMIT_GUARD_NOTE,
    COVER_NOT_INJECTED_SUFFIX,
    CREATOR_ORIGINS_BY_PLATFORM,
    ALLOWED_CREATOR_ORIGINS,
    PLATFORM_LIMITS,
    countChars,
    sliceChars,
    sanitizeTopicTag,
    sanitizeTagList,
    formatScheduledDateTime,
    uint8ToBase64Chunk,
    base64ChunkToUint8,
    createChunkFlowController,
    streamResponseInBase64Chunks,
    createMediaChunkAssembler,
    collectSearchRoots,
    queryDeepSelector,
    queryDeepSelectorAll,
    waitForDeepElement,
    waitForCoverFileInput,
    isLikelyLoginUrl,
    findVideoFileInput,
    findPosterFileInput,
    assignFileToInput,
    setNativeControlValue,
    fillDescriptionAndTags,
    isToggleEnabled,
    verifyScheduleStateNow,
    applyScheduleIfNeeded,
    applyScheduledPublish: applyScheduleIfNeeded,
    hasUploadFailureSignal,
    hasActiveUploadIndicator,
    runPlatformAdapter,
  };
})(globalThis);
