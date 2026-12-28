/**
 * Frame 国内多平台分发助手 — 状态弹窗视图与自托管工作台域名授权管理
 */
(function (root) {
  "use strict";

  const BEIJING_UTC_OFFSET_MS = 8 * 3600 * 1000;

  const CREATOR_ORIGINS = Object.freeze([
    "https://creator.douyin.com",
    "https://channels.weixin.qq.com",
    "https://creator.xiaohongshu.com",
    "https://member.bilibili.com",
    "https://cp.kuaishou.com",
  ]);

  const STATUS_VIEW = Object.freeze({
    pending: { label: "待打开", tone: "neutral" },
    opened: { label: "页面已打开", tone: "blue" },
    uploading: { label: "流式传输中", tone: "blue" },
    prefilled: { label: "待核对发布", tone: "amber" },
    submitted: { label: "已触发发布", tone: "green" },
    failed: { label: "需处理", tone: "danger" },
  });

  function pad2(num) {
    return String(num).padStart(2, "0");
  }

  /**
   * 统一按北京时间（UTC+8）将 ISO 时间格式化为 YYYY-MM-DD HH:mm。
   */
  function formatBeijingDateTime(scheduledPublishAt) {
    if (!scheduledPublishAt || typeof scheduledPublishAt !== "string") return null;
    const ms = Date.parse(scheduledPublishAt);
    if (!Number.isFinite(ms)) return null;
    const bj = new Date(ms + BEIJING_UTC_OFFSET_MS);
    return (
      `${bj.getUTCFullYear()}-${pad2(bj.getUTCMonth() + 1)}-${pad2(bj.getUTCDate())} `
      + `${pad2(bj.getUTCHours())}:${pad2(bj.getUTCMinutes())}`
    );
  }

  function formatBytes(bytes) {
    if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "0 B";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function classifyTabOrigin(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") {
      return { kind: "unsupported", origin: null };
    }
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:" || !parsed.origin || parsed.origin === "null") {
        return { kind: "unsupported", origin: null };
      }
      if (CREATOR_ORIGINS.includes(parsed.origin)) {
        return { kind: "creator", origin: parsed.origin };
      }
      const host = parsed.hostname.toLowerCase();
      if (host === "127.0.0.1" || host === "localhost") {
        return { kind: "loopback", origin: parsed.origin };
      }
      return {
        kind: "custom",
        origin: parsed.origin,
        matchPattern: `${parsed.origin}/*`,
      };
    } catch (_err) {
      return { kind: "unsupported", origin: null };
    }
  }

  function invokeChromeCallbackOrPromise(chromeApi, fn, ...args) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      try {
        const maybePromise = fn(...args, (res) => {
          void (chromeApi.runtime && chromeApi.runtime.lastError);
          finish(res);
        });
        if (maybePromise && typeof maybePromise.then === "function") {
          maybePromise.then((val) => finish(val), () => finish(undefined));
        }
      } catch (_err) {
        finish(undefined);
      }
    });
  }

  async function renderOriginConnectionSection(doc, chromeApi) {
    const panel = doc.getElementById("origin-panel");
    if (!panel) return;

    while (panel.firstChild) {
      panel.removeChild(panel.firstChild);
    }

    let activeTab = null;
    if (chromeApi && chromeApi.tabs && typeof chromeApi.tabs.query === "function") {
      const tabs = await invokeChromeCallbackOrPromise(
        chromeApi,
        chromeApi.tabs.query.bind(chromeApi.tabs),
        { active: true, currentWindow: true },
      );
      if (Array.isArray(tabs) && tabs.length > 0) {
        activeTab = tabs[0];
      }
    }

    const info = classifyTabOrigin(activeTab && activeTab.url);

    if (info.kind === "unsupported" || info.kind === "creator") {
      const hint = doc.createElement("p");
      hint.className = "origin-hint";
      hint.textContent = "在你的 Frame 工作台标签页打开此弹窗可一键授权非本机域名";
      panel.appendChild(hint);
      return;
    }

    if (info.kind === "loopback") {
      const row = doc.createElement("div");
      row.className = "origin-status-row";
      const badge = doc.createElement("span");
      badge.className = "badge";
      badge.dataset.tone = "green";
      badge.textContent = "本机工作台已默认连接";
      const hostSpan = doc.createElement("span");
      hostSpan.className = "origin-host";
      hostSpan.textContent = info.origin;
      row.appendChild(badge);
      row.appendChild(hostSpan);
      panel.appendChild(row);
      return;
    }

    // 自托管 HTTPS / 局域网工作台域名：检查并支持用户手势动态申请或撤销权限
    let granted = false;
    if (chromeApi && chromeApi.permissions && typeof chromeApi.permissions.contains === "function") {
      granted = Boolean(
        await invokeChromeCallbackOrPromise(
          chromeApi,
          chromeApi.permissions.contains.bind(chromeApi.permissions),
          { origins: [info.matchPattern] },
        ),
      );
    }

    if (!granted) {
      const hostLabel = doc.createElement("div");
      hostLabel.className = "origin-hint";
      hostLabel.textContent = `检测到未授权工作台域名：${info.origin}`;
      panel.appendChild(hostLabel);

      const authBtn = doc.createElement("button");
      authBtn.id = "authorize-origin-btn";
      authBtn.type = "button";
      authBtn.className = "primary-cta-btn";
      authBtn.textContent = `授权连接当前 Frame 工作台（${info.origin}）`;

      authBtn.addEventListener("click", () => {
        if (!chromeApi.permissions || typeof chromeApi.permissions.request !== "function") {
          return;
        }
        authBtn.disabled = true;
        // 必须在点击事件处理器内同步直接调用 permissions.request 以满足浏览器用户手势要求
        let settled = false;
        const handleGrantResult = (allowed) => {
          if (settled) return;
          settled = true;
          if (!allowed) {
            authBtn.disabled = false;
            return;
          }
          chromeApi.runtime.sendMessage(
            {
              type: "REGISTER_CUSTOM_WORKBENCH_ORIGIN",
              origin: info.origin,
              tabId: activeTab && typeof activeTab.id === "number" ? activeTab.id : undefined,
            },
            (res) => {
              void (chromeApi.runtime && chromeApi.runtime.lastError);
              if (!res || !res.ok) {
                authBtn.disabled = false;
                if (res && typeof res.error === "string" && res.error) {
                  hint.textContent = res.error;
                }
                return;
              }
              void renderOriginConnectionSection(doc, chromeApi);
            },
          );
        };

        try {
          const reqResult = chromeApi.permissions.request(
            { origins: [info.matchPattern] },
            (allowed) => {
              void (chromeApi.runtime && chromeApi.runtime.lastError);
              handleGrantResult(Boolean(allowed));
            },
          );
          if (reqResult && typeof reqResult.then === "function") {
            reqResult.then(
              (allowed) => handleGrantResult(Boolean(allowed)),
              () => {
                authBtn.disabled = false;
              },
            );
          }
        } catch (_err) {
          authBtn.disabled = false;
        }
      });

      panel.appendChild(authBtn);
      return;
    }

    const row = doc.createElement("div");
    row.className = "origin-status-row";

    const badge = doc.createElement("span");
    badge.className = "badge";
    badge.dataset.tone = "green";
    badge.textContent = "自托管工作台已连接";

    const revokeBtn = doc.createElement("button");
    revokeBtn.id = "revoke-origin-btn";
    revokeBtn.type = "button";
    revokeBtn.className = "ghost-btn";
    revokeBtn.textContent = "撤销该域名授权";
    revokeBtn.addEventListener("click", () => {
      revokeBtn.disabled = true;
      chromeApi.runtime.sendMessage(
        {
          type: "REVOKE_CUSTOM_WORKBENCH_ORIGIN",
          origin: info.origin,
        },
        () => {
          void (chromeApi.runtime && chromeApi.runtime.lastError);
          if (chromeApi.permissions && typeof chromeApi.permissions.remove === "function") {
            void invokeChromeCallbackOrPromise(
              chromeApi,
              chromeApi.permissions.remove.bind(chromeApi.permissions),
              { origins: [info.matchPattern] },
            ).then(() => renderOriginConnectionSection(doc, chromeApi));
          } else {
            void renderOriginConnectionSection(doc, chromeApi);
          }
        },
      );
    });

    row.appendChild(badge);
    row.appendChild(revokeBtn);

    const hostLine = doc.createElement("div");
    hostLine.className = "origin-host";
    hostLine.textContent = info.origin;

    panel.appendChild(row);
    panel.appendChild(hostLine);
  }

  function renderDispatches(doc, chromeApi, state) {
    const versionEl = doc.getElementById("ext-version");
    const summaryEl = doc.getElementById("summary-label");
    const clearBtn = doc.getElementById("clear-btn");
    const listEl = doc.getElementById("dispatch-list");
    if (!listEl) return;

    if (versionEl && state && typeof state.version === "string") {
      versionEl.textContent = `v${state.version}`;
    }

    while (listEl.firstChild) {
      listEl.removeChild(listEl.firstChild);
    }

    const dispatches = state && Array.isArray(state.dispatches) ? state.dispatches : [];
    if (dispatches.length === 0) {
      if (summaryEl) summaryEl.textContent = "等待工作台投递";
      if (clearBtn) clearBtn.hidden = true;

      const empty = doc.createElement("section");
      empty.className = "empty-box";
      const title = doc.createElement("p");
      title.className = "empty-title";
      title.textContent = "暂无进行中或最近投递记录";
      const desc = doc.createElement("div");
      desc.textContent =
        "在 Frame 工作台打开已定稿成片的「国内多平台分发」面板发起投递后，扩展将自动桥接大视频至你本人已登录的创作者后台。";
      empty.appendChild(title);
      empty.appendChild(desc);
      listEl.appendChild(empty);
      return;
    }

    if (summaryEl) summaryEl.textContent = `最近 ${dispatches.length} 批次投递`;
    if (clearBtn) clearBtn.hidden = false;

    for (let i = 0; i < dispatches.length; i++) {
      const item = dispatches[i];
      const card = doc.createElement("section");
      card.className = "dispatch-card";

      const head = doc.createElement("div");
      head.className = "dispatch-head";

      const fileRow = doc.createElement("div");
      fileRow.className = "dispatch-file";
      fileRow.textContent = item.videoFileName || item.dispatchId;

      const metaRow = doc.createElement("div");
      metaRow.className = "dispatch-meta";

      const modeSpan = doc.createElement("span");
      modeSpan.textContent = item.mode === "auto_submit" ? "自动触发发布" : "预填后人工核对";
      metaRow.appendChild(modeSpan);

      const sizeSpan = doc.createElement("span");
      sizeSpan.textContent = formatBytes(item.sizeBytes);
      metaRow.appendChild(sizeSpan);

      if (item.scheduledPublishAt) {
        const bjFormatted = formatBeijingDateTime(item.scheduledPublishAt);
        if (bjFormatted) {
          const schedSpan = doc.createElement("span");
          schedSpan.textContent = `定时 ${bjFormatted} (北京时间)`;
          metaRow.appendChild(schedSpan);
        }
      }

      head.appendChild(fileRow);
      head.appendChild(metaRow);
      card.appendChild(head);

      const targetsGroup = doc.createElement("div");
      targetsGroup.className = "targets-group";
      const targets = Array.isArray(item.targets) ? item.targets : [];

      for (let j = 0; j < targets.length; j++) {
        const t = targets[j];
        const row = doc.createElement("div");
        row.className = "target-item";

        const top = doc.createElement("div");
        top.className = "target-top";

        const name = doc.createElement("span");
        name.className = "target-name";
        name.textContent = t.label || t.platform;

        const actions = doc.createElement("div");
        actions.className = "target-actions";

        const meta = STATUS_VIEW[t.status] || STATUS_VIEW.pending;
        const badge = doc.createElement("span");
        badge.className = "badge";
        badge.dataset.tone = meta.tone;
        badge.textContent = meta.label;
        actions.appendChild(badge);

        if (typeof t.tabId === "number") {
          const jumpBtn = doc.createElement("button");
          jumpBtn.type = "button";
          jumpBtn.className = "target-row-btn";
          jumpBtn.textContent = "查看标签页";
          jumpBtn.addEventListener("click", () => {
            chromeApi.runtime.sendMessage({ type: "FOCUS_CREATOR_TAB", tabId: t.tabId });
          });
          actions.appendChild(jumpBtn);
        }

        top.appendChild(name);
        top.appendChild(actions);
        row.appendChild(top);

        if (t.note) {
          const noteP = doc.createElement("p");
          noteP.className = "target-note";
          noteP.textContent = t.note;
          row.appendChild(noteP);
        }

        targetsGroup.appendChild(row);
      }

      card.appendChild(targetsGroup);
      listEl.appendChild(card);
    }
  }

  async function initPopup(options) {
    const doc = (options && options.doc) || root.document;
    const chromeApi = (options && options.chromeApi) || root.chrome;
    if (!doc || !chromeApi || !chromeApi.runtime) return;

    await renderOriginConnectionSection(doc, chromeApi);

    const refresh = () => {
      chromeApi.runtime.sendMessage({ type: "GET_POPUP_STATE" }, (state) => {
        void chromeApi.runtime.lastError;
        renderDispatches(doc, chromeApi, state || { dispatches: [] });
      });
    };

    const clearBtn = doc.getElementById("clear-btn");
    if (clearBtn) {
      clearBtn.addEventListener("click", () => {
        chromeApi.runtime.sendMessage({ type: "CLEAR_POPUP_HISTORY" }, (state) => {
          void chromeApi.runtime.lastError;
          renderDispatches(doc, chromeApi, state || { dispatches: [] });
        });
      });
    }

    refresh();
  }

  root.FrameCnPublisherPopup = {
    formatBeijingDateTime,
    formatBytes,
    classifyTabOrigin,
    renderOriginConnectionSection,
    renderDispatches,
    initPopup,
  };

  if (
    typeof root.document !== "undefined"
    && typeof root.chrome !== "undefined"
    && root.chrome
    && root.chrome.runtime
    && !root.__FRAME_CN_PUBLISHER_DISABLE_AUTOBOOT__
  ) {
    void initPopup({ doc: root.document, chromeApi: root.chrome });
  }
})(globalThis);
