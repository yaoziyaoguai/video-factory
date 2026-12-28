/**
 * Frame 国内多平台分发助手 — 扩展侧独立 auto_submit 确认弹窗脚本
 *
 * 仅接受用户显式点击以下三项之一：
 * 1. 确认自动发布（approve_auto_submit）
 * 2. 改为仅预填（downgrade_prefill）
 * 3. 取消（cancel）
 * 关闭窗口或超时均由后台按 cancel（fail-closed）处理，绝不自动放行。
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
    const ids = ["btn-approve-auto-submit", "btn-downgrade-prefill", "btn-cancel-dispatch"];
    for (let i = 0; i < ids.length; i++) {
      const btn = doc.getElementById(ids[i]);
      if (btn) btn.disabled = Boolean(disabled);
    }
  }

  function setDecisionButtonsDisabled(doc, disabled) {
    const ids = ["btn-approve-auto-submit", "btn-downgrade-prefill"];
    for (let i = 0; i < ids.length; i++) {
      const btn = doc.getElementById(ids[i]);
      if (btn) btn.disabled = Boolean(disabled);
    }
  }

  function renderConfirmSummary(doc, summary) {
    const originEl = doc.getElementById("confirm-origin");
    const fileEl = doc.getElementById("confirm-file");
    const schedEl = doc.getElementById("confirm-schedule");
    const listEl = doc.getElementById("confirm-targets");

    if (originEl) originEl.textContent = summary.frameOrigin || "-";
    if (fileEl) fileEl.textContent = summary.videoFileName || summary.dispatchId || "-";
    if (schedEl) {
      schedEl.textContent = summary.scheduledBeijingTime
        ? `定时 ${summary.scheduledBeijingTime} (北京时间)`
        : "立即发布";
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
        nameDiv.textContent = t.label || t.platform || "-";
        const titleP = doc.createElement("p");
        titleP.className = "target-title";
        titleP.textContent = t.title ? t.title : "（无独立标题，将使用描述正文）";
        li.appendChild(nameDiv);
        li.appendChild(titleP);
        listEl.appendChild(li);
      }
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
    // F20：摘要加载完成且 dispatchId 严格匹配前禁用批准与降级按钮
    setDecisionButtonsDisabled(doc, true);

    const sendDecision = (decision) => {
      if (decided) return;
      if (decision !== "cancel" && !summaryLoaded) return;
      decided = true;
      setButtonsDisabled(doc, true);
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
              (res && typeof res.error === "string" && res.error)
              || (lastErr && lastErr.message)
              || "提交确认结果失败，任务已取消或过期。",
            );
            return;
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

    const approveBtn = doc.getElementById("btn-approve-auto-submit");
    const downgradeBtn = doc.getElementById("btn-downgrade-prefill");
    const cancelBtn = doc.getElementById("btn-cancel-dispatch");

    if (approveBtn) approveBtn.addEventListener("click", () => sendDecision("approve_auto_submit"));
    if (downgradeBtn) downgradeBtn.addEventListener("click", () => sendDecision("downgrade_prefill"));
    if (cancelBtn) cancelBtn.addEventListener("click", () => sendDecision("cancel"));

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
          renderConfirmSummary(doc, res.confirm);
          summaryLoaded = true;
          if (!decided) {
            setDecisionButtonsDisabled(doc, false);
          }
          resolve({ ok: true, confirm: res.confirm });
        },
      );
    });
  }

  root.FrameCnPublisherConfirm = {
    parseDispatchIdFromSearch,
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
