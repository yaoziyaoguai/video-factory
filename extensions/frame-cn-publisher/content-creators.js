/**
 * Frame 国内多平台分发助手 — 创作者后台接收与 DOM 注入脚本（Isolated World）
 *
 * 流程：
 * 1. 页面加载完成后与 background.js 建立 frame-cn-media-stream 长连接查询当前标签页是否绑定投递任务；
 * 2. 若页面跳转登录页或未登录，直接上报 failed，绝不操作任何登录/验证码控件；
 * 3. 流式接收 <= 4 MiB Base64 分块并逐块回发 MEDIA_CHUNK_ACK 驱动滑动窗口背压，还原为 Blob -> File；
 * 4. 执行 DOM 注入与等待上传期间每 10 秒发送 HEARTBEAT 保活，防止 MV3 Service Worker 30 秒休眠断联。
 */
(function (root) {
  "use strict";

  const DEFAULT_HEARTBEAT_INTERVAL_MS = 10000;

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

    function stopHeartbeat() {
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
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
      });
    }

    port.onMessage.addListener((msg) => {
      if (!msg || typeof msg !== "object" || settled) return;

      if (msg.type === "NO_ACTIVE_TASK" || msg.type === "TASK_ABORTED") {
        settled = true;
        stopHeartbeat();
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
        const videoFile = assembler.getFile("video");
        const posterFile = msg.posterStreamed === false ? null : assembler.getFile("poster");
        const posterExpected = Boolean(assignedTask.target.hasPoster || msg.posterRequested);
        if (!videoFile) {
          finishWithResult("failed", "成片视频流未完整接收。");
          return;
        }

        startHeartbeat();
        void adapters
          .runPlatformAdapter({
            doc,
            win,
            videoFile,
            posterFile,
            posterExpected,
            target: assignedTask.target,
            mode: assignedTask.mode,
            scheduledPublishAt: assignedTask.scheduledPublishAt,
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
