/**
 * Frame 国内多平台分发助手 — 页面桥接脚本（Isolated World）
 *
 * 安全边界：
 * 1. 仅接受当前窗口同源（event.source === window && event.origin === window.location.origin）消息；
 * 2. 仅转发 channel === "frame-cn-publisher" && direction === "to-extension" 的 PING / DISPATCH；
 * 3. 运行于浏览器扩展 Isolated World，绝不向网页暴露 chrome.* 或任何特权对象；
 * 4. 内置 __FRAME_CN_PUBLISHER_ATTACHED__ 幂等守卫，支持动态授权后 executeScript 立即挂载且绝不重复绑定。
 */
(function (root) {
  "use strict";

  const CHANNEL = "frame-cn-publisher";
  const VERSION = "1.0.0";
  const ATTACHED_FLAG = "__FRAME_CN_PUBLISHER_ATTACHED__";
  const ATTACHED_HANDLE_KEY = "__FRAME_CN_PUBLISHER_HANDLE__";

  function isPlainObject(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }

  function attachFrameBridge(options) {
    const win = options && options.win ? options.win : root.window;
    const chromeApi = options && options.chromeApi ? options.chromeApi : root.chrome;
    if (!win || !chromeApi || !chromeApi.runtime) {
      return { detach() {} };
    }

    // 幂等守卫：同一窗口隔离上下文重复注入 content-frame.js 时复用既有桥接句柄，绝不重复绑定监听器
    if (win[ATTACHED_FLAG] === true && win[ATTACHED_HANDLE_KEY]) {
      return win[ATTACHED_HANDLE_KEY];
    }

    function postToPage(payload) {
      const targetOrigin = win.location && win.location.origin && win.location.origin !== "null"
        ? win.location.origin
        : "*";
      win.postMessage(payload, targetOrigin);
    }

    function onWindowMessage(event) {
      if (event.source !== win) return;
      if (!win.location || event.origin !== win.location.origin) return;

      const data = event.data;
      if (!isPlainObject(data)) return;
      if (data.channel !== CHANNEL || data.direction !== "to-extension") return;
      if (typeof data.requestId !== "string" || data.requestId.trim().length === 0) return;

      if (data.type === "PING") {
        try {
          chromeApi.runtime.sendMessage(
            {
              channel: CHANNEL,
              type: "FRAME_BRIDGE_PING",
              requestId: data.requestId,
            },
            (response) => {
              const lastErr = chromeApi.runtime.lastError;
              if (lastErr || !isPlainObject(response)) {
                return;
              }
              postToPage({
                channel: CHANNEL,
                direction: "from-extension",
                type: "PONG",
                requestId: data.requestId,
                version: typeof response.version === "string" ? response.version : VERSION,
                capabilities: Array.isArray(response.capabilities) ? response.capabilities : [],
              });
            },
          );
        } catch (_err) {
          // 扩展重载后旧页面上下文失效时静默忽略，等待用户刷新工作台
        }
        return;
      }

      if (data.type === "DISPATCH") {
        const dispatchId = isPlainObject(data.payload) && typeof data.payload.dispatchId === "string"
          ? data.payload.dispatchId
          : "";
        try {
          chromeApi.runtime.sendMessage(
            {
              channel: CHANNEL,
              type: "FRAME_BRIDGE_DISPATCH",
              requestId: data.requestId,
              payload: data.payload,
            },
            (response) => {
              const lastErr = chromeApi.runtime.lastError;
              if (lastErr) {
                postToPage({
                  channel: CHANNEL,
                  direction: "from-extension",
                  type: "DISPATCH_ACK",
                  requestId: data.requestId,
                  dispatchId,
                  ok: false,
                  error: lastErr.message || "扩展后台未响应，请确认扩展处于启用状态。",
                });
                return;
              }
              if (!isPlainObject(response)) {
                postToPage({
                  channel: CHANNEL,
                  direction: "from-extension",
                  type: "DISPATCH_ACK",
                  requestId: data.requestId,
                  dispatchId,
                  ok: false,
                  error: "扩展后台返回了无效回执。",
                });
                return;
              }
              const ack = {
                channel: CHANNEL,
                direction: "from-extension",
                type: "DISPATCH_ACK",
                requestId: data.requestId,
                dispatchId: typeof response.dispatchId === "string" ? response.dispatchId : dispatchId,
                ok: Boolean(response.ok),
              };
              if (!ack.ok && typeof response.error === "string" && response.error.length > 0) {
                ack.error = response.error;
              }
              postToPage(ack);
            },
          );
        } catch (err) {
          postToPage({
            channel: CHANNEL,
            direction: "from-extension",
            type: "DISPATCH_ACK",
            requestId: data.requestId,
            dispatchId,
            ok: false,
            error: err instanceof Error ? err.message : "浏览器扩展连接已断开，请刷新页面重试。",
          });
        }
      }
    }

    function onRuntimeMessage(message) {
      if (!isPlainObject(message)) return;
      if (message.channel !== CHANNEL || message.direction !== "from-extension") return;
      if (message.type !== "TARGET_PROGRESS") return;
      postToPage({
        channel: CHANNEL,
        direction: "from-extension",
        type: "TARGET_PROGRESS",
        dispatchId: message.dispatchId,
        platform: message.platform,
        status: message.status,
        note: typeof message.note === "string" ? message.note : null,
      });
    }

    win.addEventListener("message", onWindowMessage);
    if (chromeApi.runtime.onMessage && typeof chromeApi.runtime.onMessage.addListener === "function") {
      chromeApi.runtime.onMessage.addListener(onRuntimeMessage);
    }

    const handle = {
      detach() {
        win.removeEventListener("message", onWindowMessage);
        if (chromeApi.runtime.onMessage && typeof chromeApi.runtime.onMessage.removeListener === "function") {
          chromeApi.runtime.onMessage.removeListener(onRuntimeMessage);
        }
        win[ATTACHED_FLAG] = false;
        delete win[ATTACHED_HANDLE_KEY];
      },
    };

    win[ATTACHED_FLAG] = true;
    win[ATTACHED_HANDLE_KEY] = handle;
    return handle;
  }

  root.FrameCnPublisherContentFrame = {
    CHANNEL,
    VERSION,
    ATTACHED_FLAG,
    attachFrameBridge,
  };

  if (
    typeof root.window !== "undefined"
    && typeof root.chrome !== "undefined"
    && root.chrome
    && root.chrome.runtime
    && !root.__FRAME_CN_PUBLISHER_DISABLE_AUTOBOOT__
  ) {
    attachFrameBridge({ win: root.window, chromeApi: root.chrome });
  }
})(globalThis);
