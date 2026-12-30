/**
 * Frame 国内多平台分发助手 — 状态弹窗视图与自托管工作台域名精确授权管理
 */
(function (root) {
  "use strict";

  const BEIJING_UTC_OFFSET_MS = 8 * 3600 * 1000;
  const AUTHORIZED_ORIGINS_STORAGE_KEY = "authorizedOrigins";

  const BUILTIN_WORKBENCH_ORIGINS = Object.freeze([
    "http://127.0.0.1:4317",
    "http://localhost:4317",
    "https://video.wangjinkun333.me",
  ]);

  const CREATOR_ORIGINS = Object.freeze([
    "https://creator.douyin.com",
    "https://channels.weixin.qq.com",
    "https://creator.xiaohongshu.com",
    "https://podcaster.xiaohongshu.com",
    "https://member.bilibili.com",
    "https://t.bilibili.com",
    "https://cp.kuaishou.com",
    "https://mp.toutiao.com",
    "https://studio.ixigua.com",
    "https://baijiahao.baidu.com",
    "https://om.qq.com",
    "https://mp.dayu.com",
    "https://mp.youku.com",
    "https://creator.guanghe.taobao.com",
    "https://guanghe.taobao.com",
    "https://s.alipay.com",
    "https://c.alipay.com",
    "https://b.alipay.com",
    "https://weibo.com",
    "https://d.weibo.com",
    "https://card.weibo.com",
    "https://mp.weixin.qq.com",
    "https://zhuanlan.zhihu.com",
    "https://www.zhihu.com",
    "https://wenku.baidu.com",
    "https://cp.baidu.com",
    "https://podcaster.xiaoyuzhoufm.com",
    "https://studio.ximalaya.com",
    "https://www.ximalaya.com",
    "https://mp.tencentmusic.com",
    "https://www.novelfm.com",
    "https://y.tencent.com",
    "https://y.qq.com",
    "https://creator.music.163.com",
    "https://musician.163.com",
    "https://musician.douyin.com",
  ]);

  const EXTENDED_CREATOR_PLATFORM_SPECS = Object.freeze([
    {
      platform: "toutiao",
      label: "今日头条",
      origins: ["https://mp.toutiao.com"],
      matchPatterns: ["https://mp.toutiao.com/*"],
    },
    {
      platform: "ixigua",
      label: "西瓜视频",
      origins: ["https://studio.ixigua.com"],
      matchPatterns: ["https://studio.ixigua.com/*"],
    },
    {
      platform: "baijiahao",
      label: "百家号",
      origins: ["https://baijiahao.baidu.com"],
      matchPatterns: ["https://baijiahao.baidu.com/*"],
    },
    {
      platform: "penguin",
      label: "企鹅号",
      origins: ["https://om.qq.com"],
      matchPatterns: ["https://om.qq.com/*"],
    },
    {
      platform: "dayu",
      label: "大鱼号",
      origins: ["https://mp.dayu.com", "https://mp.youku.com"],
      matchPatterns: ["https://mp.dayu.com/*", "https://mp.youku.com/*"],
    },
    {
      platform: "taobao_guanghe",
      label: "淘宝光合",
      origins: ["https://creator.guanghe.taobao.com", "https://guanghe.taobao.com"],
      matchPatterns: ["https://creator.guanghe.taobao.com/*", "https://guanghe.taobao.com/*"],
    },
    {
      platform: "alipay_life",
      label: "支付宝生活号+",
      origins: ["https://s.alipay.com", "https://c.alipay.com", "https://b.alipay.com"],
      matchPatterns: ["https://s.alipay.com/*", "https://c.alipay.com/*", "https://b.alipay.com/*"],
    },
    {
      platform: "weibo",
      label: "新浪微博 / 头条文章",
      origins: ["https://weibo.com", "https://d.weibo.com", "https://card.weibo.com"],
      matchPatterns: ["https://weibo.com/*", "https://d.weibo.com/*", "https://card.weibo.com/*"],
    },
    {
      platform: "bilibili",
      label: "B站图文动态",
      origins: ["https://t.bilibili.com"],
      matchPatterns: ["https://t.bilibili.com/*"],
    },
    {
      platform: "zhihu",
      label: "知乎专栏 / 想法",
      origins: ["https://zhuanlan.zhihu.com", "https://www.zhihu.com"],
      matchPatterns: ["https://zhuanlan.zhihu.com/*", "https://www.zhihu.com/*"],
    },
    {
      platform: "baidu_wenku",
      label: "百度文库",
      origins: ["https://wenku.baidu.com", "https://cp.baidu.com"],
      matchPatterns: ["https://wenku.baidu.com/*", "https://cp.baidu.com/*"],
    },
    {
      platform: "tme_podcast",
      label: "TME 声播（QQ音乐播客）",
      origins: ["https://mp.tencentmusic.com"],
      matchPatterns: ["https://mp.tencentmusic.com/*"],
    },
    {
      platform: "tomato_audio",
      label: "番茄音频",
      origins: ["https://www.novelfm.com"],
      matchPatterns: ["https://www.novelfm.com/*"],
    },
    {
      platform: "wechat_mp",
      label: "公众号独立音频（PC Web）",
      origins: ["https://mp.weixin.qq.com"],
      matchPatterns: ["https://mp.weixin.qq.com/*"],
    },
    {
      platform: "tencent_musician",
      label: "腾讯音乐人",
      origins: ["https://y.tencent.com", "https://y.qq.com"],
      matchPatterns: ["https://y.tencent.com/*", "https://y.qq.com/*"],
    },
    {
      platform: "netease_creator",
      label: "网易云音乐创作者中心",
      origins: ["https://creator.music.163.com", "https://musician.163.com"],
      matchPatterns: ["https://creator.music.163.com/*", "https://musician.163.com/*"],
    },
    {
      platform: "douyin_musician",
      label: "抖音音乐人（炙热星河）",
      origins: ["https://musician.douyin.com"],
      matchPatterns: ["https://musician.douyin.com/*"],
    },
  ]);

  const STATUS_VIEW = Object.freeze({
    pending: { label: "待打开", tone: "neutral" },
    opened: { label: "页面已打开", tone: "blue" },
    uploading: { label: "流式传输中", tone: "blue" },
    prefilled: { label: "待核对发布", tone: "amber" },
    submitted: { label: "已点击发布", tone: "green" },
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
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.origin || parsed.origin === "null") {
        return { kind: "unsupported", origin: null };
      }
      if (CREATOR_ORIGINS.includes(parsed.origin)) {
        return { kind: "creator", origin: parsed.origin };
      }
      if (BUILTIN_WORKBENCH_ORIGINS.includes(parsed.origin)) {
        const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
        return { kind: "builtin", isLoopback, origin: parsed.origin };
      }
      // 任何非内置来源（含本机其他端口如 http://127.0.0.1:4318）均必须按精确 origin（含端口）显式授权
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

  async function readAuthorizedOrigins(chromeApi) {
    if (!chromeApi || !chromeApi.storage || !chromeApi.storage.local) return [];
    const stored = await invokeChromeCallbackOrPromise(
      chromeApi,
      chromeApi.storage.local.get.bind(chromeApi.storage.local),
      AUTHORIZED_ORIGINS_STORAGE_KEY,
    );
    const list = stored && Array.isArray(stored[AUTHORIZED_ORIGINS_STORAGE_KEY])
      ? stored[AUTHORIZED_ORIGINS_STORAGE_KEY]
      : [];
    return list.filter((item) => typeof item === "string");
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
      hint.textContent = "在你的 Frame 工作台标签页打开此弹窗可一键授权非默认域名或端口";
      panel.appendChild(hint);
      return;
    }

    if (info.kind === "builtin") {
      const row = doc.createElement("div");
      row.className = "origin-status-row";
      const badge = doc.createElement("span");
      badge.className = "badge";
      badge.dataset.tone = "green";
      badge.textContent = info.isLoopback ? "本机工作台已默认连接" : "官方工作台已默认连接";
      const hostSpan = doc.createElement("span");
      hostSpan.className = "origin-host";
      hostSpan.textContent = info.origin;
      row.appendChild(badge);
      row.appendChild(hostSpan);
      panel.appendChild(row);
      return;
    }

    // 非内置工作台来源（含自托管域名或本机其他端口）：必须同时具备浏览器权限与精确 origin 白名单记录
    let permissionGranted = false;
    if (chromeApi && chromeApi.permissions && typeof chromeApi.permissions.contains === "function") {
      permissionGranted = Boolean(
        await invokeChromeCallbackOrPromise(
          chromeApi,
          chromeApi.permissions.contains.bind(chromeApi.permissions),
          { origins: [info.matchPattern] },
        ),
      );
    }
    const authorizedOrigins = await readAuthorizedOrigins(chromeApi);
    const exactOriginAuthorized = permissionGranted && authorizedOrigins.includes(info.origin);

    if (!exactOriginAuthorized) {
      const statusHint = doc.createElement("p");
      statusHint.id = "origin-status-hint";
      statusHint.className = "origin-hint";
      statusHint.textContent = `检测到未授权工作台地址：${info.origin}`;
      panel.appendChild(statusHint);

      const authBtn = doc.createElement("button");
      authBtn.id = "authorize-origin-btn";
      authBtn.type = "button";
      authBtn.className = "primary-cta-btn";
      authBtn.textContent = `授权连接当前 Frame 工作台（${info.origin}）`;

      authBtn.addEventListener("click", () => {
        if (!chromeApi.permissions || typeof chromeApi.permissions.request !== "function") {
          statusHint.textContent = "当前浏览器环境不支持动态权限申请。";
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
            statusHint.textContent = "未获得浏览器访问授权，已取消连接。";
            return;
          }
          chromeApi.runtime.sendMessage(
            {
              type: "REGISTER_CUSTOM_WORKBENCH_ORIGIN",
              origin: info.origin,
              tabId: activeTab && typeof activeTab.id === "number" ? activeTab.id : undefined,
            },
            (res) => {
              const lastErr = chromeApi.runtime && chromeApi.runtime.lastError;
              if (lastErr || !res || !res.ok) {
                authBtn.disabled = false;
                statusHint.textContent =
                  (res && typeof res.error === "string" && res.error)
                  || (lastErr && lastErr.message)
                  || "注册自托管工作台地址失败，请稍后重试。";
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
              (err) => {
                if (settled) return;
                settled = true;
                authBtn.disabled = false;
                statusHint.textContent =
                  err instanceof Error && err.message ? err.message : "权限申请失败，请稍后重试。";
              },
            );
          }
        } catch (err) {
          authBtn.disabled = false;
          statusHint.textContent =
            err instanceof Error && err.message ? err.message : "权限申请失败，请稍后重试。";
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

    const revokeErr = doc.createElement("p");
    revokeErr.id = "origin-revoke-error";
    revokeErr.className = "origin-hint";
    revokeErr.hidden = true;

    revokeBtn.addEventListener("click", () => {
      revokeBtn.disabled = true;
      revokeErr.hidden = true;
      revokeErr.textContent = "";
      chromeApi.runtime.sendMessage(
        {
          type: "REVOKE_CUSTOM_WORKBENCH_ORIGIN",
          origin: info.origin,
        },
        (res) => {
          const lastErr = chromeApi.runtime && chromeApi.runtime.lastError;
          if (lastErr || !res || res.ok !== true) {
            revokeBtn.disabled = false;
            revokeErr.textContent =
              (res && typeof res.error === "string" && res.error)
              || (lastErr && lastErr.message)
              || "撤销扩展白名单失败，该来源仍处于授权状态。";
            revokeErr.hidden = false;
            return;
          }
          if (chromeApi.permissions && typeof chromeApi.permissions.remove === "function") {
            let permSettled = false;
            const handlePermRemove = (removed, errMsg) => {
              if (permSettled) return;
              permSettled = true;
              if (!removed) {
                revokeBtn.disabled = false;
                revokeErr.textContent = errMsg || "已移除扩展白名单，但浏览器站点权限撤销失败，请在扩展管理页手动收回。";
                revokeErr.hidden = false;
                return;
              }
              void renderOriginConnectionSection(doc, chromeApi);
            };
            try {
              const maybePromise = chromeApi.permissions.remove(
                { origins: [info.matchPattern] },
                (removed) => {
                  const permErr = chromeApi.runtime && chromeApi.runtime.lastError;
                  handlePermRemove(Boolean(removed) && !permErr, permErr ? permErr.message : "");
                },
              );
              if (maybePromise && typeof maybePromise.then === "function") {
                maybePromise.then(
                  (removed) => handlePermRemove(Boolean(removed), ""),
                  (err) => handlePermRemove(false, err instanceof Error ? err.message : ""),
                );
              }
            } catch (err) {
              handlePermRemove(false, err instanceof Error ? err.message : "");
            }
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
    panel.appendChild(revokeErr);
  }

  function requestCreatorPermissionsWithGesture(chromeApi, matchPatterns, onDone) {
    if (!chromeApi || !chromeApi.permissions || typeof chromeApi.permissions.request !== "function") {
      onDone(false, "当前浏览器环境不支持动态权限申请。");
      return;
    }
    let settled = false;
    const finish = (granted, errMsg) => {
      if (settled) return;
      settled = true;
      onDone(Boolean(granted), errMsg || "");
    };
    try {
      const maybePromise = chromeApi.permissions.request(
        { origins: matchPatterns },
        (allowed) => {
          const lastErr = chromeApi.runtime && chromeApi.runtime.lastError;
          finish(Boolean(allowed) && !lastErr, lastErr ? lastErr.message : "");
        },
      );
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(
          (allowed) => finish(Boolean(allowed), ""),
          (err) => finish(false, err instanceof Error ? err.message : "权限申请失败。"),
        );
      }
    } catch (err) {
      finish(false, err instanceof Error ? err.message : "权限申请失败。");
    }
  }

  async function renderCreatorPermissionsSection(doc, chromeApi) {
    const panel = doc.getElementById("creator-permissions-panel");
    if (!panel) return;
    while (panel.firstChild) {
      panel.removeChild(panel.firstChild);
    }

    const statuses = [];
    for (let i = 0; i < EXTENDED_CREATOR_PLATFORM_SPECS.length; i++) {
      const spec = EXTENDED_CREATOR_PLATFORM_SPECS[i];
      let granted = false;
      if (chromeApi && chromeApi.permissions && typeof chromeApi.permissions.contains === "function") {
        granted = Boolean(
          await invokeChromeCallbackOrPromise(
            chromeApi,
            chromeApi.permissions.contains.bind(chromeApi.permissions),
            { origins: spec.matchPatterns },
          ),
        );
      }
      statuses.push({ spec, granted });
    }

    const grantedCount = statuses.filter((s) => s.granted).length;
    const missingItems = statuses.filter((s) => !s.granted);

    const headRow = doc.createElement("div");
    headRow.className = "origin-status-row";
    const titleSpan = doc.createElement("span");
    titleSpan.className = "origin-hint";
    titleSpan.textContent = "创作者后台权限（基础 5 台已内置）";
    const countBadge = doc.createElement("span");
    countBadge.className = "badge";
    countBadge.dataset.tone = grantedCount === statuses.length ? "green" : "blue";
    countBadge.textContent = `扩展 ${grantedCount}/${statuses.length} 已授权`;
    headRow.appendChild(titleSpan);
    headRow.appendChild(countBadge);
    panel.appendChild(headRow);

    const feedbackHint = doc.createElement("p");
    feedbackHint.id = "creator-perm-feedback";
    feedbackHint.className = "origin-hint";
    feedbackHint.hidden = true;
    panel.appendChild(feedbackHint);

    const showFeedback = (text) => {
      feedbackHint.textContent = text;
      feedbackHint.hidden = !text;
    };

    if (missingItems.length > 0) {
      const authAllBtn = doc.createElement("button");
      authAllBtn.id = "authorize-all-creators-btn";
      authAllBtn.type = "button";
      authAllBtn.className = "primary-cta-btn";
      authAllBtn.textContent = `一键授权全部扩展创作者平台（${missingItems.length} 个）`;
      authAllBtn.addEventListener("click", () => {
        authAllBtn.disabled = true;
        showFeedback("");
        const allPatterns = [];
        const allPlatforms = [];
        for (let i = 0; i < missingItems.length; i++) {
          allPlatforms.push(missingItems[i].spec.platform);
          for (let j = 0; j < missingItems[i].spec.matchPatterns.length; j++) {
            const p = missingItems[i].spec.matchPatterns[j];
            if (!allPatterns.includes(p)) allPatterns.push(p);
          }
        }
        requestCreatorPermissionsWithGesture(chromeApi, allPatterns, (granted, errMsg) => {
          if (!granted) {
            authAllBtn.disabled = false;
            showFeedback(errMsg || "未获得浏览器域名访问授权。");
            return;
          }
          chromeApi.runtime.sendMessage(
            { type: "REGISTER_OPTIONAL_CREATOR_ORIGINS", platforms: allPlatforms },
            (res) => {
              const lastErr = chromeApi.runtime && chromeApi.runtime.lastError;
              if (lastErr || !res || !res.ok) {
                authAllBtn.disabled = false;
                showFeedback((res && res.error) || (lastErr && lastErr.message) || "注册创作者脚本失败。");
                return;
              }
              void renderCreatorPermissionsSection(doc, chromeApi);
            },
          );
        });
      });
      panel.appendChild(authAllBtn);
    }

    const grid = doc.createElement("div");
    grid.className = "creator-perm-grid";
    for (let i = 0; i < statuses.length; i++) {
      const { spec, granted } = statuses[i];
      const row = doc.createElement("div");
      row.className = "creator-perm-row";

      const info = doc.createElement("div");
      info.className = "creator-perm-info";
      const nameSpan = doc.createElement("span");
      nameSpan.className = "creator-perm-name";
      nameSpan.textContent = spec.label;
      const hostSpan = doc.createElement("span");
      hostSpan.className = "creator-perm-host";
      hostSpan.textContent = spec.origins.map((o) => o.replace(/^https:\/\//, "")).join(" / ");
      info.appendChild(nameSpan);
      info.appendChild(hostSpan);

      const actions = doc.createElement("div");
      actions.className = "target-actions";
      const stateBadge = doc.createElement("span");
      stateBadge.className = "badge";
      stateBadge.dataset.tone = granted ? "green" : "neutral";
      stateBadge.textContent = granted ? "已授权" : "按需授权";
      actions.appendChild(stateBadge);

      if (!granted) {
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.className = "target-row-btn";
        btn.dataset.authorizeCreator = spec.platform;
        btn.textContent = "授权";
        btn.addEventListener("click", () => {
          btn.disabled = true;
          showFeedback("");
          requestCreatorPermissionsWithGesture(chromeApi, spec.matchPatterns, (allowed, errMsg) => {
            if (!allowed) {
              btn.disabled = false;
              showFeedback(errMsg || `未授予${spec.label}域名权限。`);
              return;
            }
            chromeApi.runtime.sendMessage(
              { type: "REGISTER_OPTIONAL_CREATOR_ORIGINS", platforms: [spec.platform] },
              (res) => {
                const lastErr = chromeApi.runtime && chromeApi.runtime.lastError;
                if (lastErr || !res || !res.ok) {
                  btn.disabled = false;
                  showFeedback((res && res.error) || (lastErr && lastErr.message) || `注册${spec.label}脚本失败。`);
                  return;
                }
                void renderCreatorPermissionsSection(doc, chromeApi);
              },
            );
          });
        });
        actions.appendChild(btn);
      } else {
        const btn = doc.createElement("button");
        btn.type = "button";
        btn.className = "ghost-btn";
        btn.dataset.revokeCreator = spec.platform;
        btn.textContent = "撤销";
        btn.addEventListener("click", () => {
          btn.disabled = true;
          showFeedback("");
          chromeApi.runtime.sendMessage(
            { type: "REVOKE_OPTIONAL_CREATOR_ORIGINS", platforms: [spec.platform] },
            (res) => {
              const lastErr = chromeApi.runtime && chromeApi.runtime.lastError;
              if (lastErr || !res || !res.ok) {
                btn.disabled = false;
                showFeedback((res && res.error) || (lastErr && lastErr.message) || `撤销${spec.label}失败。`);
                return;
              }
              if (chromeApi.permissions && typeof chromeApi.permissions.remove === "function") {
                let removeSettled = false;
                const finishRemove = (removed, errMsg) => {
                  if (removeSettled) return;
                  removeSettled = true;
                  if (!removed) {
                    btn.disabled = false;
                    showFeedback(errMsg || `已移除${spec.label}脚本，但浏览器站点权限撤销失败，请在扩展设置中手动收回。`);
                    return;
                  }
                  void renderCreatorPermissionsSection(doc, chromeApi);
                };
                try {
                  const maybePromise = chromeApi.permissions.remove(
                    { origins: spec.matchPatterns },
                    (removed) => {
                      const permErr = chromeApi.runtime && chromeApi.runtime.lastError;
                      finishRemove(Boolean(removed) && !permErr, permErr ? permErr.message : "");
                    },
                  );
                  if (maybePromise && typeof maybePromise.then === "function") {
                    maybePromise.then(
                      (removed) => finishRemove(Boolean(removed), ""),
                      (err) => finishRemove(false, err instanceof Error ? err.message : ""),
                    );
                  }
                } catch (err) {
                  finishRemove(false, err instanceof Error ? err.message : "");
                }
              } else {
                void renderCreatorPermissionsSection(doc, chromeApi);
              }
            },
          );
        });
        actions.appendChild(btn);
      }

      row.appendChild(info);
      row.appendChild(actions);
      grid.appendChild(row);
    }

    panel.appendChild(grid);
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
    await renderCreatorPermissionsSection(doc, chromeApi);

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
    BUILTIN_WORKBENCH_ORIGINS,
    AUTHORIZED_ORIGINS_STORAGE_KEY,
    EXTENDED_CREATOR_PLATFORM_SPECS,
    formatBeijingDateTime,
    formatBytes,
    classifyTabOrigin,
    renderOriginConnectionSection,
    renderCreatorPermissionsSection,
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
