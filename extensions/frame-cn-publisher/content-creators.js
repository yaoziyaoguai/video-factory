/**
 * Frame 国内多平台分发助手 — 创作者后台接收与 DOM 注入脚本（Isolated World）
 *
 * 流程：
 * 1. 页面加载完成后与 background.js 建立 frame-cn-media-stream 长连接查询当前标签页是否绑定投递任务；
 * 2. 若页面跳转登录页或未登录，直接上报 failed，绝不操作任何登录/验证码控件；
 * 3. 流式接收 <= 4 MiB Base64 分块并逐块回发 MEDIA_CHUNK_ACK 驱动滑动窗口背压，还原为 Blob -> File；
 * 4. auto_submit 点击发布前先通过 SUBMIT_ATTEMPTING / SUBMIT_ATTEMPT_ACK 持久化 submitAttemptedAt，防止页面刷新或后台重启导致重复发布；
 * 5. 执行 DOM 注入与等待上传期间每 10 秒发送 HEARTBEAT 保活，防止 MV3 Service Worker 30 秒休眠断联。
 */
(function (root) {
  "use strict";

  const DEFAULT_HEARTBEAT_INTERVAL_MS = 10000;
  const DEFAULT_SUBMIT_ACK_TIMEOUT_MS = 5000;

  function startCreatorContentClient(options) {
    const adapters = (options && options.adapters) || root.FrameCnPublisherAdapters;
    const chromeApi = (options && options.chromeApi) || root.chrome;
    const win = (options && options.win) || root.window;
    const doc = (options && options.doc) || (win && win.document) || root.document;
    const adapterOptions = (options && options.adapterOptions) || {};
    const heartbeatIntervalMs =
      options && typeof options.heartbeatIntervalMs === "number" && options.heartbeatIntervalMs > 0
        ? options.heartbeatIntervalMs
        : DEFAULT_HEARTBEAT_INTERVAL_MS;
    const submitAckTimeoutMs =
      options && typeof options.submitAckTimeoutMs === "number" && options.submitAckTimeoutMs > 0
        ? options.submitAckTimeoutMs
        : DEFAULT_SUBMIT_ACK_TIMEOUT_MS;

    if (!adapters || !chromeApi || !chromeApi.runtime || typeof chromeApi.runtime.connect !== "function" || !win || !doc) {
      return null;
    }

    const assembler = adapters.createMediaChunkAssembler({
      BlobCtor: win.Blob || root.Blob,
      FileCtor: win.File || root.File,
    });

    let assignedTask = null;
    let settled = false;
    let port = null;
    let heartbeatTimer = null;
    let pendingSubmitAck = null;

    function stopHeartbeat() {
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    }

    function rejectPendingSubmitAck(reason) {
      if (!pendingSubmitAck) return;
      const pending = pendingSubmitAck;
      pendingSubmitAck = null;
      if (pending.timer !== null) clearTimeout(pending.timer);
      pending.resolve({ allowed: false, reason: reason || "提交锁确认中断。" });
    }

    function requestSubmitAttemptLock() {
      if (settled || !port) {
        return Promise.resolve({ allowed: false, reason: "创作者连接已断开，已阻止自动点击发布。" });
      }
      if (pendingSubmitAck) {
        return Promise.resolve({ allowed: false, reason: "已有进行中的提交确认请求。" });
      }
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (pendingSubmitAck) {
            pendingSubmitAck = null;
            resolve({ allowed: false, reason: "等待后台持久化提交锁超时，已安全停在预填页。" });
          }
        }, submitAckTimeoutMs);
        pendingSubmitAck = { resolve, timer };
        try {
          port.postMessage({ type: "SUBMIT_ATTEMPTING", ts: Date.now() });
        } catch (_err) {
          clearTimeout(timer);
          pendingSubmitAck = null;
          resolve({ allowed: false, reason: "向后台记录提交锁失败，已阻止自动点击发布。" });
        }
      });
    }

    function startHeartbeat() {
      stopHeartbeat();
      heartbeatTimer = setInterval(() => {
        if (settled || !port) {
          stopHeartbeat();
          return;
        }
        try {
          port.postMessage({ type: "HEARTBEAT", ts: Date.now() });
        } catch (_err) {
          stopHeartbeat();
        }
      }, heartbeatIntervalMs);
    }

    function finishWithResult(status, note) {
      if (settled) return;
      settled = true;
      stopHeartbeat();
      rejectPendingSubmitAck("任务已结束。");
      assembler.reset();
      if (port) {
        try {
          // 由 background.js 在确认消费 ADAPTER_RESULT 后主动关闭 Port，避免客户端提前 disconnect 引发竞争
          port.postMessage({
            type: "ADAPTER_RESULT",
            status,
            note,
          });
        } catch (_err) {
          // ignore disconnected port
        }
      }
    }

    try {
      port = chromeApi.runtime.connect({ name: adapters.MEDIA_STREAM_PORT_NAME });
    } catch (_err) {
      return null;
    }

    if (port.onDisconnect && typeof port.onDisconnect.addListener === "function") {
      port.onDisconnect.addListener(() => {
        stopHeartbeat();
        rejectPendingSubmitAck("创作者页面连接已断开，已阻止自动点击发布。");
      });
    }

    port.onMessage.addListener((msg) => {
      if (!msg || typeof msg !== "object" || settled) return;

      if (msg.type === "SUBMIT_ATTEMPT_ACK") {
        if (pendingSubmitAck) {
          const pending = pendingSubmitAck;
          pendingSubmitAck = null;
          if (pending.timer !== null) clearTimeout(pending.timer);
          pending.resolve({
            allowed: msg.allowed === true,
            reason: typeof msg.reason === "string" ? msg.reason : undefined,
          });
        }
        return;
      }

      if (msg.type === "NO_ACTIVE_TASK" || msg.type === "TASK_ABORTED") {
        settled = true;
        stopHeartbeat();
        rejectPendingSubmitAck(typeof msg.reason === "string" ? msg.reason : "任务已中止。");
        assembler.reset();
        try {
          if (typeof port.disconnect === "function") port.disconnect();
        } catch (_err) {
          // ignore
        }
        return;
      }

      if (msg.type === "TASK_ASSIGNED") {
        assignedTask = msg;
        return;
      }

      if (msg.type === "MEDIA_CHUNK") {
        try {
          assembler.pushChunk(msg);
          port.postMessage({
            type: "MEDIA_CHUNK_ACK",
            kind: msg.kind,
            seq: msg.seq,
          });
        } catch (err) {
          finishWithResult("failed", err instanceof Error ? err.message : "接收成片媒体分块失败。");
        }
        return;
      }

      if (msg.type === "MEDIA_EOF") {
        try {
          assembler.finalize(msg);
        } catch (err) {
          finishWithResult("failed", err instanceof Error ? err.message : "拼装成片媒体文件失败。");
        }
        return;
      }

      if (msg.type === "MEDIA_STREAM_DONE") {
        if (!assignedTask || !assignedTask.target) {
          finishWithResult("failed", "未收到有效的平台分发任务元数据。");
          return;
        }
        const rawTaskModality = assignedTask.modality || msg.modality || "video";
        const taskModality =
          rawTaskModality === "podcast_episode"
          || rawTaskModality === "music_release"
          || rawTaskModality === "image_set"
          || rawTaskModality === "article"
            ? rawTaskModality
            : "video";
        const videoFile = assembler.getFile("video");
        let posterFile = msg.posterStreamed === false ? null : assembler.getFile("poster");
        const assembledAssets = typeof assembler.getAssets === "function" ? assembler.getAssets() : [];
        const posterExpected = Boolean(assignedTask.target.hasPoster || msg.posterRequested);

        let docFile = null;
        let imageFiles = null;
        let imageCaptions = null;
        let inlineImageFiles = null;
        let inlineImagesByKey = null;
        let articleRich = null;
        let alternateTitles = null;
        let audioFile = null;
        let instrumentalFile = null;
        let lrcFile = null;

        if (taskModality === "podcast_episode" || taskModality === "music_release") {
          const isInst = (a) =>
            Boolean(
              a
              && a.file
              && (a.role === "audio_inst"
                || a.role === "audio_instrumental"
                || a.assetKey === "audio_inst"
                || a.assetKey === "audio_instrumental"
                || /^audio:(?:inst|instrumental)/i.test(String(a.assetKey || ""))),
            );
          const isCover = (a) =>
            Boolean(
              a
              && a.file
              && (a.role === "cover_image"
                || a.role === "poster"
                || a.assetKey === "cover_image"
                || a.assetKey === "poster"
                || /^(?:cover|poster)(?:$|:)/i.test(String(a.assetKey || ""))),
            );
          const isLrc = (a) =>
            Boolean(
              a
              && a.file
              && (a.role === "lyrics_lrc"
                || a.assetKey === "lyrics_lrc"
                || /^lyrics/i.test(String(a.assetKey || ""))
                || /\.lrc$/i.test(String(a.fileName || a.file.name || ""))),
            );

          const masterHit =
            assembledAssets.find(
              (a) =>
                a
                && a.file
                && !isInst(a)
                && (a.role === "audio_master"
                  || a.assetKey === "audio_master"
                  || /^audio:(?:master|0)/i.test(String(a.assetKey || ""))),
            )
            || assembledAssets.find(
              (a) =>
                a
                && a.file
                && !isInst(a)
                && !isCover(a)
                && !isLrc(a)
                && String(a.mimeType || a.file.type || "").toLowerCase().startsWith("audio/"),
            );
          audioFile = (masterHit && masterHit.file) || videoFile || null;

          const instHit = assembledAssets.find(isInst);
          instrumentalFile = (instHit && instHit.file) || null;

          if (!posterFile) {
            const coverHit = assembledAssets.find(isCover);
            posterFile = (coverHit && coverHit.file) || null;
          }

          const lrcHit = assembledAssets.find(isLrc);
          lrcFile = (lrcHit && lrcHit.file) || null;

          if (!audioFile) {
            finishWithResult("failed", "未完整接收到播客主音频或商业音乐母带音轨流。");
            return;
          }
        } else if (taskModality === "image_set") {
          const assetByKey = new Map();
          for (let i = 0; i < assembledAssets.length; i++) {
            const item = assembledAssets[i];
            if (item && typeof item.assetKey === "string" && item.file) {
              assetByKey.set(item.assetKey, item);
            }
          }
          const reqKeys = Array.isArray(assignedTask.target.targetAssetKeys)
            ? assignedTask.target.targetAssetKeys.filter((k) => typeof k === "string" && k.trim().length > 0)
            : [];
          const targetCaps = Array.isArray(assignedTask.target.imageCaptions)
            ? assignedTask.target.imageCaptions
            : [];

          if (reqKeys.length > 0) {
            imageFiles = [];
            imageCaptions = [];
            for (let i = 0; i < reqKeys.length; i++) {
              const hit = assetByKey.get(reqKeys[i]);
              if (!hit || !hit.file) {
                finishWithResult("failed", `套图卡片资产 ${reqKeys[i]} 未完整接收，已停止注入以防丢图或乱序。`);
                return;
              }
              imageFiles.push(hit.file);
              const cap =
                typeof targetCaps[i] === "string" && targetCaps[i].trim()
                  ? targetCaps[i]
                  : (typeof hit.caption === "string" ? hit.caption : "");
              imageCaptions.push(cap);
            }
          } else {
            const orderedImages = assembledAssets
              .filter((a) => a && a.file && (a.role === "image_item" || /^image:\d+$/.test(String(a.assetKey || ""))))
              .sort((a, b) => (typeof a.ordinal === "number" ? a.ordinal : 0) - (typeof b.ordinal === "number" ? b.ordinal : 0));
            imageFiles = orderedImages.map((a) => a.file);
            imageCaptions = orderedImages.map((a, idx) =>
              typeof targetCaps[idx] === "string" && targetCaps[idx].trim()
                ? targetCaps[idx]
                : (typeof a.caption === "string" ? a.caption : ""),
            );
          }

          if (!imageFiles || imageFiles.length === 0) {
            finishWithResult("failed", "套图卡片图片流未完整接收。");
            return;
          }
        } else if (taskModality === "article") {
          docFile =
            assembler.getFile("doc:docx")
            || assembler.getFile("doc:pdf")
            || (
              assembledAssets.find(
                (a) => a && a.file && a.role === "doc_file" && a.mimeType !== "text/markdown" && !/\.md$/i.test(a.fileName || ""),
              ) || {}
            ).file
            || (assembledAssets.find((a) => a && a.file && a.role === "doc_file") || {}).file
            || null;

          // F-32：当封面通过多资产流（extraAssets 的 poster / cover_image）传输导致顶层 poster 桶未命中时，从 assembledAssets 恢复封面 File
          if (!posterFile) {
            const articleCoverHit = assembledAssets.find(
              (a) =>
                a
                && a.file
                && (a.role === "poster"
                  || a.role === "cover_image"
                  || a.assetKey === "poster"
                  || a.assetKey === "cover_image"
                  || /^(?:poster|cover)(?:$|:)/i.test(String(a.assetKey || ""))),
            );
            posterFile = (articleCoverHit && articleCoverHit.file) || null;
          }

          const inlineAssets = assembledAssets
            .filter((a) => a && a.file && (a.role === "inline_image" || /^inline:\d+$/.test(String(a.assetKey || ""))))
            .sort((a, b) => (typeof a.ordinal === "number" ? a.ordinal : 0) - (typeof b.ordinal === "number" ? b.ordinal : 0));
          inlineImagesByKey = {};
          inlineImageFiles = [];
          for (let i = 0; i < inlineAssets.length; i++) {
            const item = inlineAssets[i];
            if (typeof item.assetKey === "string" && item.assetKey) {
              inlineImagesByKey[item.assetKey] = item.file;
            }
            inlineImageFiles.push(item.file);
          }

          if (Array.isArray(assignedTask.target.targetAssetKeys)) {
            for (let i = 0; i < assignedTask.target.targetAssetKeys.length; i++) {
              const reqKey = assignedTask.target.targetAssetKeys[i];
              if (typeof reqKey === "string" && /^inline:\d+$/.test(reqKey) && !inlineImagesByKey[reqKey]) {
                finishWithResult("failed", `长文内嵌配图资产 ${reqKey} 未完整接收，已停止注入以防丢图。`);
                return;
              }
            }
          }

          if (
            assignedTask.target.articleRich
            && typeof assignedTask.target.articleRich === "object"
            && typeof assignedTask.target.articleRich.fullHtml === "string"
            && assignedTask.target.articleRich.fullHtml.trim().length > 0
          ) {
            articleRich = assignedTask.target.articleRich;
          }
          if (Array.isArray(assignedTask.target.alternateTitles)) {
            alternateTitles = assignedTask.target.alternateTitles.filter((t) => typeof t === "string" && t.trim().length > 0);
          }

          const hasTargetMarkdown =
            typeof assignedTask.target.articleMarkdown === "string"
            && assignedTask.target.articleMarkdown.trim().length > 0;
          const hasMdAsset = assembledAssets.some(
            (a) =>
              a
              && a.file
              && (a.assetKey === "doc:md"
                || a.assetKey === "article:md"
                || a.mimeType === "text/markdown"
                || a.mimeType === "text/plain"
                || /\.md$/i.test(a.fileName || "")),
          );
          if (!docFile && !hasTargetMarkdown && !hasMdAsset && !articleRich) {
            finishWithResult("failed", "长文文档文件（.docx/.pdf）、富文本载荷或 Markdown 正文流未完整接收。");
            return;
          }
        } else if (!videoFile) {
          finishWithResult("failed", "成片视频流未完整接收。");
          return;
        }

        startHeartbeat();
        void adapters
          .runPlatformAdapter({
            doc,
            win,
            modality: taskModality,
            videoFile,
            audioFile,
            instrumentalFile,
            coverFile: posterFile,
            lrcFile,
            docFile,
            imageFiles,
            imageCaptions,
            inlineImageFiles,
            inlineImagesByKey,
            articleRich,
            alternateTitles,
            articleMarkdown:
              typeof assignedTask.target.articleMarkdown === "string"
                ? assignedTask.target.articleMarkdown
                : null,
            posterFile,
            assets: assembledAssets,
            posterExpected,
            target: assignedTask.target,
            mode: assignedTask.mode,
            scheduledPublishAt: assignedTask.scheduledPublishAt,
            onBeforeSubmit: requestSubmitAttemptLock,
            options: adapterOptions,
          })
          .then((result) => {
            finishWithResult(
              result && typeof result.status === "string" ? result.status : "failed",
              result && typeof result.note === "string" ? result.note : null,
            );
          })
          .catch((err) => {
            finishWithResult(
              "failed",
              err instanceof Error ? `平台表单预填异常：${err.message}` : "平台表单预填异常。",
            );
          })
          .finally(() => {
            stopHeartbeat();
          });
      }
    });

    const currentHref = win.location ? win.location.href : "";
    port.postMessage({
      type: "CREATOR_TAB_READY",
      url: currentHref,
      isLoginRedirect: adapters.isLikelyLoginUrl(currentHref),
    });

    return {
      port,
      stopHeartbeat,
    };
  }

  root.FrameCnPublisherContentCreators = {
    DEFAULT_HEARTBEAT_INTERVAL_MS,
    startCreatorContentClient,
  };

  if (
    typeof root.window !== "undefined"
    && (!root.window.top || root.window === root.window.top)
    && typeof root.chrome !== "undefined"
    && root.chrome
    && root.chrome.runtime
    && !root.__FRAME_CN_PUBLISHER_DISABLE_AUTOBOOT__
  ) {
    startCreatorContentClient({
      win: root.window,
      doc: root.document,
      chromeApi: root.chrome,
      adapters: root.FrameCnPublisherAdapters,
    });
  }
})(globalThis);
