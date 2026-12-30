/**
 * Frame 国内多平台分发助手 — 页面桥接脚本（Isolated World）
 *
 * 安全边界：
 * 1. 仅在顶层窗口执行（跳过 iframe），仅接受当前窗口同源（event.source === window && event.origin === window.location.origin）消息；
 * 2. 透传顶层 bridgeToken 并由后台严格校验来源白名单、票据路径与服务端权威投递单；
 * 3. 在每条回推页面的 DISPATCH_ACK / TARGET_PROGRESS 中原样回显后台返回的顶层 bridgeToken（绝不伪造缺失 token）；
 * 4. 运行于浏览器扩展 Isolated World，绝不向网页暴露 chrome.* 或任何特权对象；
 * 5. 内置 __FRAME_CN_PUBLISHER_ATTACHED__ 幂等守卫，支持动态授权后 executeScript 立即挂载且绝不重复绑定。
 */
(function (root) {
  "use strict";

  const CHANNEL = "frame-cn-publisher";
  const VERSION = "1.4.0";
  const ATTACHED_FLAG = "__FRAME_CN_PUBLISHER_ATTACHED__";
  const ATTACHED_HANDLE_KEY = "__FRAME_CN_PUBLISHER_HANDLE__";
  const BRIDGE_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

  function isPlainObject(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }

  function isValidBridgeToken(value) {
    return typeof value === "string" && BRIDGE_TOKEN_RE.test(value);
  }

  function attachFrameBridge(options) {
    const win = options && options.win ? options.win : root.window;
    const chromeApi = options && options.chromeApi ? options.chromeApi : root.chrome;
    if (!win || !chromeApi || !chromeApi.runtime) {
      return { detach() {} };
    }
    // 仅在顶层工作台窗口挂载桥接脚本，拒绝嵌套 iframe
    if (win.top && win !== win.top) {
      return { detach() {} };
    }

    // 幂等守卫：同一窗口隔离上下文重复注入 content-frame.js 时复用既有桥接句柄，绝不重复绑定监听器
    if (win[ATTACHED_FLAG] === true && win[ATTACHED_HANDLE_KEY]) {
      return win[ATTACHED_HANDLE_KEY];
    }

    function postToPage(payload) {
      const targetOrigin = win.location && win.location.origin && win.location.origin !== "null"
        ? win.location.origin
        : null;
      if (!targetOrigin) return;
      win.postMessage(payload, targetOrigin);
    }

    function sendDispatchAck(requestId, dispatchId, bridgeToken, ok, error, extra) {
      const ack = {
        channel: CHANNEL,
        direction: "from-extension",
        type: "DISPATCH_ACK",
        requestId,
        dispatchId,
        ok: ok === true,
      };
      if (typeof bridgeToken === "string" && bridgeToken.length > 0) {
        ack.bridgeToken = bridgeToken;
      }
      if (!ack.ok && typeof error === "string" && error.length > 0) {
        ack.error = error;
      }
      if (extra && extra.alreadyRegistered) ack.alreadyRegistered = true;
      if (extra && extra.awaitingConfirmation) ack.awaitingConfirmation = true;
      postToPage(ack);
    }

    function forwardDispatchToBackground(requestId, bridgeToken, payload) {
      const dispatchId = isPlainObject(payload) && typeof payload.dispatchId === "string"
        ? payload.dispatchId.trim()
        : "";

      if (!isValidBridgeToken(bridgeToken)) {
        sendDispatchAck(
          requestId,
          dispatchId,
          "",
          false,
          "缺少有效的 bridgeToken（需为 16–128 位字母、数字、下划线或连字符）。",
        );
        return;
      }

      try {
        chromeApi.runtime.sendMessage(
          {
            channel: CHANNEL,
            type: "FRAME_BRIDGE_DISPATCH",
            requestId,
            bridgeToken,
            payload,
          },
          (response) => {
            const lastErr = chromeApi.runtime.lastError;
            if (lastErr) {
              sendDispatchAck(
                requestId,
                dispatchId,
                bridgeToken,
                false,
                lastErr.message || "扩展后台未响应，请确认扩展处于启用状态。",
              );
              return;
            }
            if (!isPlainObject(response)) {
              sendDispatchAck(
                requestId,
                dispatchId,
                bridgeToken,
                false,
                "扩展后台返回了无效回执。",
              );
              return;
            }
            const resolvedDispatchId =
              typeof response.dispatchId === "string" ? response.dispatchId : dispatchId;
            // F21：绝不为缺失 bridgeToken 的后台响应伪造/补齐 token
            const resolvedToken =
              typeof response.bridgeToken === "string" ? response.bridgeToken : "";
            sendDispatchAck(
              requestId,
              resolvedDispatchId,
              resolvedToken,
              response.ok === true,
              typeof response.error === "string" ? response.error : "",
              {
                alreadyRegistered: Boolean(response.alreadyRegistered),
                awaitingConfirmation: Boolean(response.awaitingConfirmation),
              },
            );
          },
        );
      } catch (err) {
        sendDispatchAck(
          requestId,
          dispatchId,
          bridgeToken,
          false,
          err instanceof Error ? err.message : "浏览器扩展连接已断开，请刷新页面重试。",
        );
      }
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
              if (lastErr || !isPlainObject(response) || response.ok !== true) {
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
        forwardDispatchToBackground(data.requestId, data.bridgeToken, data.payload);
      }
    }

    function onRuntimeMessage(message) {
      if (!isPlainObject(message)) return;
      if (message.channel !== CHANNEL || message.direction !== "from-extension") return;
      if (message.type !== "TARGET_PROGRESS") return;

      const dispatchId = typeof message.dispatchId === "string" ? message.dispatchId : "";
      const bridgeToken = typeof message.bridgeToken === "string" ? message.bridgeToken : "";
      const note = typeof message.note === "string" ? message.note : null;

      const out = {
        channel: CHANNEL,
        direction: "from-extension",
        type: "TARGET_PROGRESS",
        dispatchId,
        bridgeToken,
        platform: message.platform,
        status: message.status,
        note,
      };
      if (message.downgraded === true) {
        out.downgraded = true;
      }
      if (typeof message.mode === "string") {
        out.mode = message.mode;
      }
      postToPage(out);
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
    BRIDGE_TOKEN_RE,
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
