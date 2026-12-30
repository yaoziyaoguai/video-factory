/**
 * Frame 国内多平台分发助手 — 扩展侧独立确认与按需创作者域名手势授权脚本
 *
 * 统一覆盖三种场景（解决跨进程 IPC 丢失 Chromium User Gesture）：
 * 1. permissions_only：仅需授权首次启用的扩展创作者后台域名并开始预填（绝不升级为 auto_submit）；
 * 2. permissions_and_auto_submit：先通过真实按钮点击手势触发 chrome.permissions.request，再确认自动发布或降级仅预填；
 * 3. auto_submit_only：原有独立自动发布确认（approve_auto_submit / downgrade_prefill / cancel）。
 * 关闭窗口、拒绝浏览器权限弹窗或超时均由后台按 fail-closed 干净取消并回写失败回执。
 */
(function (root) {
  "use strict";

  function parseDispatchIdFromSearch(search) {
    if (typeof search !== "string" || !search) return "";
    try {
      const params = new URLSearchParams(search.startsWith("?") ? search : `?${search}`);
      return (params.get("dispatchId") || "").trim();
    } catch (_err) {
      return "";
    }
  }

  function showError(doc, message) {
    const errEl = doc.getElementById("confirm-error");
    if (!errEl) return;
    errEl.textContent = message;
    errEl.hidden = false;
  }

  function setButtonsDisabled(doc, disabled) {
    const ids = [
      "btn-authorize-prefill",
      "btn-approve-auto-submit",
      "btn-downgrade-prefill",
      "btn-cancel-dispatch",
    ];
    for (let i = 0; i < ids.length; i++) {
      const btn = doc.getElementById(ids[i]);
      if (btn) btn.disabled = Boolean(disabled);
    }
  }

  function setDecisionButtonsDisabled(doc, disabled, isPermissionsOnly) {
    const authorizePrefillBtn = doc.getElementById("btn-authorize-prefill");
    const approveBtn = doc.getElementById("btn-approve-auto-submit");
    const downgradeBtn = doc.getElementById("btn-downgrade-prefill");

    if (isPermissionsOnly) {
      if (authorizePrefillBtn) {
        authorizePrefillBtn.hidden = false;
        authorizePrefillBtn.disabled = Boolean(disabled);
      }
      if (approveBtn) {
        approveBtn.hidden = true;
        approveBtn.disabled = true;
      }
      if (downgradeBtn) {
        downgradeBtn.hidden = true;
        downgradeBtn.disabled = true;
      }
    } else {
      if (authorizePrefillBtn) {
        authorizePrefillBtn.hidden = true;
        authorizePrefillBtn.disabled = true;
      }
      if (approveBtn) {
        approveBtn.hidden = false;
        approveBtn.disabled = Boolean(disabled);
      }
      if (downgradeBtn) {
        downgradeBtn.hidden = false;
        downgradeBtn.disabled = Boolean(disabled);
      }
    }
  }

  function isPermissionsOnlySummary(summary) {
    if (!summary || typeof summary !== "object") return false;
    return (
      summary.confirmReason === "permissions_only"
      || summary.requiresAutoSubmitConfirm === false
      || summary.mode === "prefill_review"
    );
  }

  function renderConfirmSummary(doc, summary) {
    const headingEl = doc.getElementById("confirm-heading");
    const pillEl = doc.getElementById("confirm-pill");
    const noticeEl = doc.getElementById("confirm-notice");
    const originEl = doc.getElementById("confirm-origin");
    const fileLabelEl = doc.getElementById("confirm-file-label");
    const fileEl = doc.getElementById("confirm-file");
    const schedEl = doc.getElementById("confirm-schedule");
    const permSecEl = doc.getElementById("confirm-permissions-section");
    const permListEl = doc.getElementById("confirm-permissions-list");
    const listEl = doc.getElementById("confirm-targets");
    const approveBtn = doc.getElementById("btn-approve-auto-submit");
    const downgradeBtn = doc.getElementById("btn-downgrade-prefill");

    const permissionsOnly = isPermissionsOnlySummary(summary);
    const requiredPatterns = Array.isArray(summary.requiredOriginPatterns)
      ? summary.requiredOriginPatterns.filter((p) => typeof p === "string" && p.length > 0)
      : [];
    const hasPermissionRequest = requiredPatterns.length > 0;

    if (permissionsOnly) {
      if (headingEl) headingEl.textContent = "授权新创作者后台域名";
      if (pillEl) pillEl.textContent = "按需域名授权";
      if (noticeEl) {
        noticeEl.textContent =
          "当前分发包含首次启用的扩展创作者后台，请点击下方按钮授予对应官方创作者域名访问权限后开始打开页面预填（不会自动点击最终发布）。关闭窗口或取消将终止本次投递。";
      }
    } else if (hasPermissionRequest) {
      if (headingEl) headingEl.textContent = "授权新平台并确认自动发布";
      if (pillEl) pillEl.textContent = "域名授权 + 发布确认";
      if (noticeEl) {
        noticeEl.textContent =
          "当前任务包含首次启用的扩展创作者后台，且请求自动点击「发布 / 投稿」。点击下方按钮将先申请对应官方创作者域名权限；关闭窗口或超时将自动取消。";
      }
      if (approveBtn) approveBtn.textContent = "授权域名并确认自动发布";
      if (downgradeBtn) downgradeBtn.textContent = "授权域名并改为仅预填";
    } else {
      if (headingEl) headingEl.textContent = "确认自动发布";
      if (pillEl) pillEl.textContent = "扩展独立确认";
      if (approveBtn) approveBtn.textContent = "确认自动发布";
      if (downgradeBtn) downgradeBtn.textContent = "改为仅预填";
    }

    if (originEl) originEl.textContent = summary.frameOrigin || "-";
    if (fileLabelEl) {
      fileLabelEl.textContent =
        summary.modality === "article"
          ? "文稿文件"
          : (summary.modality === "image_set"
            ? "套图文件"
            : (summary.modality === "podcast_episode"
              ? "播客音频"
              : (summary.modality === "music_release" ? "母带音轨" : "视频文件")));
    }
    if (fileEl) fileEl.textContent = summary.videoFileName || summary.dispatchId || "-";
    if (schedEl) {
      schedEl.textContent = summary.scheduledBeijingTime
        ? `定时 ${summary.scheduledBeijingTime} (北京时间)`
        : "立即发布";
    }

    if (permSecEl && permListEl) {
      while (permListEl.firstChild) permListEl.removeChild(permListEl.firstChild);
      if (hasPermissionRequest) {
        permSecEl.hidden = false;
        const missingPlatforms = Array.isArray(summary.missingPlatforms) ? summary.missingPlatforms : [];
        if (missingPlatforms.length > 0) {
          for (let i = 0; i < missingPlatforms.length; i++) {
            const mp = missingPlatforms[i];
            const li = doc.createElement("li");
            li.className = "perm-item";
            const nameDiv = doc.createElement("div");
            nameDiv.className = "target-platform";
            nameDiv.textContent = mp.label || mp.platform || "-";
            const originsP = doc.createElement("p");
            originsP.className = "perm-origins";
            const list = Array.isArray(mp.origins) ? mp.origins : (Array.isArray(mp.matchPatterns) ? mp.matchPatterns : []);
            originsP.textContent = list.join(" , ");
            li.appendChild(nameDiv);
            li.appendChild(originsP);
            permListEl.appendChild(li);
          }
        } else {
          const li = doc.createElement("li");
          li.className = "perm-item";
          const originsP = doc.createElement("p");
          originsP.className = "perm-origins";
          originsP.textContent = requiredPatterns.join(" , ");
          li.appendChild(originsP);
          permListEl.appendChild(li);
        }
      } else {
        permSecEl.hidden = true;
      }
    }

    if (listEl) {
      while (listEl.firstChild) listEl.removeChild(listEl.firstChild);
      const targets = Array.isArray(summary.targets) ? summary.targets : [];
      for (let i = 0; i < targets.length; i++) {
        const t = targets[i];
        const li = doc.createElement("li");
        li.className = "target-item";
        const nameDiv = doc.createElement("div");
        nameDiv.className = "target-platform";
        nameDiv.textContent = t.requiresPermission
          ? `${t.label || t.platform || "-"}（需授权新域名）`
          : (t.label || t.platform || "-");
        const titleP = doc.createElement("p");
        titleP.className = "target-title";
        titleP.textContent = t.title ? t.title : "（无独立标题，将使用描述正文）";
        li.appendChild(nameDiv);
        li.appendChild(titleP);
        listEl.appendChild(li);
      }
    }
  }

  function requestHostPermissionsFromGesture(chromeApi, originPatterns, onResult) {
    if (!Array.isArray(originPatterns) || originPatterns.length === 0) {
      onResult(true, "");
      return;
    }
    if (!chromeApi || !chromeApi.permissions || typeof chromeApi.permissions.request !== "function") {
      onResult(false, "当前扩展环境不支持动态主机权限申请。");
      return;
    }
    let settled = false;
    const finish = (granted, errMsg) => {
      if (settled) return;
      settled = true;
      onResult(Boolean(granted), errMsg || "");
    };
    try {
      const maybePromise = chromeApi.permissions.request(
        { origins: originPatterns },
        (granted) => {
          const lastErr = chromeApi.runtime && chromeApi.runtime.lastError;
          finish(Boolean(granted) && !lastErr, lastErr ? lastErr.message : "");
        },
      );
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(
          (granted) => finish(Boolean(granted), ""),
          (err) => finish(false, err instanceof Error ? err.message : "浏览器拒绝了域名权限申请。"),
        );
      }
    } catch (err) {
      finish(false, err instanceof Error ? err.message : "触发浏览器权限申请失败。");
    }
  }

  function initConfirmDialog(options) {
    const doc = (options && options.doc) || root.document;
    const win = (options && options.win) || root.window;
    const chromeApi = (options && options.chromeApi) || root.chrome;
    if (!doc || !chromeApi || !chromeApi.runtime) {
      return Promise.resolve({ ok: false, error: "缺少扩展运行时环境。" });
    }

    const dispatchId =
      (options && typeof options.dispatchId === "string" && options.dispatchId.trim())
      || parseDispatchIdFromSearch(win && win.location ? win.location.search : "");

    if (!dispatchId) {
      setButtonsDisabled(doc, true);
      showError(doc, "缺少有效的分发单编号（dispatchId），已阻止操作。");
      return Promise.resolve({ ok: false, error: "缺少 dispatchId。" });
    }

    let decided = false;
    let summaryLoaded = false;
    let currentSummary = null;
    // F20：摘要加载完成且 dispatchId 严格匹配前禁用所有放行按钮
    setDecisionButtonsDisabled(doc, true, false);

    const postDecisionToBackground = (decision, customFailureHint) => {
      chromeApi.runtime.sendMessage(
        {
          type: "RESOLVE_AUTO_SUBMIT_CONFIRM",
          dispatchId,
          decision,
        },
        (res) => {
          const lastErr = chromeApi.runtime && chromeApi.runtime.lastError;
          if (lastErr || !res || !res.ok) {
            showError(
              doc,
              customFailureHint
              || (res && typeof res.error === "string" && res.error)
              || (lastErr && lastErr.message)
              || "提交确认结果失败，任务已取消或过期。",
            );
            return;
          }
          if (customFailureHint) {
            showError(doc, customFailureHint);
          }
          if (win && typeof win.close === "function") {
            try {
              win.close();
            } catch (_err) {
              // ignore in JSDOM
            }
          }
        },
      );
    };

    const handleUserDecisionClick = (decision) => {
      if (decided) return;
      if (decision !== "cancel" && !summaryLoaded) return;
      decided = true;
      setButtonsDisabled(doc, true);

      if (decision === "cancel") {
        postDecisionToBackground("cancel", "");
        return;
      }

      const requiredPatterns =
        currentSummary && Array.isArray(currentSummary.requiredOriginPatterns)
          ? currentSummary.requiredOriginPatterns.filter((p) => typeof p === "string" && p.length > 0)
          : [];

      // 必须在真实点击事件栈内同步触发 chrome.permissions.request 以保留 Chromium User Gesture
      requestHostPermissionsFromGesture(chromeApi, requiredPatterns, (granted, errMsg) => {
        if (!granted) {
          const reason = errMsg || "未获得浏览器域名访问授权，已安全取消本次分发。";
          postDecisionToBackground("permission_denied", reason);
          return;
        }
        postDecisionToBackground(decision, "");
      });
    };

    const authorizePrefillBtn = doc.getElementById("btn-authorize-prefill");
    const approveBtn = doc.getElementById("btn-approve-auto-submit");
    const downgradeBtn = doc.getElementById("btn-downgrade-prefill");
    const cancelBtn = doc.getElementById("btn-cancel-dispatch");

    if (authorizePrefillBtn) {
      authorizePrefillBtn.addEventListener("click", () => handleUserDecisionClick("approve_permissions_prefill"));
    }
    if (approveBtn) {
      approveBtn.addEventListener("click", () => handleUserDecisionClick("approve_auto_submit"));
    }
    if (downgradeBtn) {
      downgradeBtn.addEventListener("click", () => handleUserDecisionClick("downgrade_prefill"));
    }
    if (cancelBtn) {
      cancelBtn.addEventListener("click", () => handleUserDecisionClick("cancel"));
    }

    return new Promise((resolve) => {
      chromeApi.runtime.sendMessage(
        {
          type: "GET_CONFIRM_DISPATCH",
          dispatchId,
        },
        (res) => {
          const lastErr = chromeApi.runtime && chromeApi.runtime.lastError;
          if (lastErr || !res || !res.ok || !res.confirm || res.confirm.dispatchId !== dispatchId) {
            setButtonsDisabled(doc, true);
            const msg =
              (res && typeof res.error === "string" && res.error)
              || (lastErr && lastErr.message)
              || "未找到待确认的分发任务，可能已取消或超时。";
            showError(doc, msg);
            resolve({ ok: false, error: msg });
            return;
          }
          currentSummary = res.confirm;
          renderConfirmSummary(doc, currentSummary);
          summaryLoaded = true;
          if (!decided) {
            setDecisionButtonsDisabled(doc, false, isPermissionsOnlySummary(currentSummary));
          }
          resolve({ ok: true, confirm: currentSummary });
        },
      );
    });
  }

  root.FrameCnPublisherConfirm = {
    parseDispatchIdFromSearch,
    isPermissionsOnlySummary,
    renderConfirmSummary,
    initConfirmDialog,
  };

  if (
    typeof root.document !== "undefined"
    && typeof root.chrome !== "undefined"
    && root.chrome
    && root.chrome.runtime
    && !root.__FRAME_CN_PUBLISHER_DISABLE_AUTOBOOT__
  ) {
    void initConfirmDialog({ doc: root.document, win: root.window, chromeApi: root.chrome });
  }
})(globalThis);
