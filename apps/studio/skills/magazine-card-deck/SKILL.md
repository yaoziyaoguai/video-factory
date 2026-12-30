---
name: magazine-card-deck
description: 禁网沙盒 3:4（1080×1440）高清杂志风多图卡片套图（1–35 张）制作技能：使用单实例 Headless Chromium CDP 连拍与预装 Noto Sans/Serif CJK 字体（含碳黑编辑风与冷白瑞士网格双主题、小红书首图中央 80% 安全区与防截断自动分页），产出 ImageSetContent 套图，支持单张局部替换、14 平台图文矩阵分发及一键派生配乐动态图集 MP4。
---

# 3:4 杂志卡片套图（Magazine Card Deck）创作技能

当用户希望把深度观点、干货清单、长文笔记、产品评测或教程切分为一套高审美 **`3:4`（`1080×1440`）多图杂志卡片（`1..35` 张）**，发布至**小红书（18图）、微信公众号“小绿书”（20图 `newspic` 官方草稿直推）、抖音图文（35图）、B站专栏动态（18图）、微信视频号（9图）、新浪微博（9图）、今日头条微头条、知乎想法、百家号动态、快手、淘宝光合、支付宝生活号+、大鱼号图集、企鹅号组图**等 14 大多图阵地时，启用本技能。

## 1. 核心架构与沙盒单实例连拍铁律

1. **单实例 Headless Chromium CDP 连拍（严禁循环冷启动浏览器）**：
   - `frame-creative` 沙盒具备严格资源护栏：`--network=none --read-only --memory=1g --cpus=2 --pids-limit=128` 及 `256m` `/tmp` tmpfs（且 `env -i` 无默认 `HOME`）。
   - **绝对禁止**在 `for` 循环中为每张卡片反复启动 `chromium --screenshot`（冷启动 N 次会瞬间撑爆 `256m` `/tmp` 缓存并超时 30s+）！
   - **必须**采用下方提供的 **Node 22 原生 `--remote-debugging-pipe` 单进程 CDP 连拍脚本**：仅启动 **1 次** `/usr/bin/chromium`（显式注入 `HOME=/tmp`、`--no-sandbox`、`--disable-dev-shm-usage`、独立临时 `--user-data-dir`），用真实中文字形度量自动分页后连拍全部 `cards/01.png .. cards/NN.png`，并在 `finally` 中彻底删除 `/tmp/chrome-deck-*` 释放 `tmpfs`。
2. **完全离线（零网络请求）**：
   - 严禁引用 Google Fonts、CDN 样式或外链图片；仅使用沙盒预装的 `'Noto Sans CJK SC'`、`'Noto Serif CJK SC'` 与内联 CSS；如需穿插会话图片，通过 `render_project` 的 `inputs` 槽位挂载并读取本地 `inputs/<slot>.<ext>` 转 Data URL 内嵌。
3. **张数与目标平台对齐**：
   - 常规精选干货推荐 **`6..9` 张**（一次通吃全部 14 个平台，包括 9 图上限的微博/视频号/微头条/知乎想法/快手/光合/生活号+，同时满足企鹅号 `≥3` 张与大鱼号 `≥2` 张下限！）。
   - 深度长图集可扩至 **`10..18` 张**（完整覆盖小红书 18 图、B站动态 18 图、小绿书 20 图、抖音 35 图；若同时投递 9 图平台，用户可在分发抽屉可视化勾选保留的 9 张核心卡，绝不静默截断）。

## 2. 视觉美学与小红书首图安全区规范

1. **两套无彩色高审美编辑主题（契合 `DESIGN.md` 极简画廊气质）**：
   - `carbon_editorial`（**碳黑杂志风**）：深曜石底 `#0D0E11`、微边框卡片层 `#16181D`、冷银主标题 `#F4F5F7`、柔和灰正文 `#B8BCC6`、细线网格与衬线大刊头，适合科技、商业、摄影、深度评论。
   - `swiss_paper`（**冷白瑞士网格风**）：暖白纸感底 `#FAF9F5`、墨黑标题 `#141518`、深炭正文 `#2E3138`、高对比黑底反白序号角标与严谨水平分割线，适合清单教程、读书笔记、效率干货、科普报告。
2. **首图 `01.png` 中央 80% 黄金安全区（防信息流裁切与遮挡）**：
   - 锁定 `1080×1440`（`3:4`）。小红书/抖音双列瀑布流在首图顶部右上角有图集页码角标、底部边缘有渐变压暗及标题昵称栏。
   - 首图核心主标题、副标题与视觉焦点必须收束在 **中央 80% 安全区**（`top: 160px..1260px`，左右留白 `≥ 96px`），字号醒目（主标题 `68..84px` 粗体，不超过 3 行），一眼看清核心价值。
3. **防截断智能分页与逐图图注**：
   - 基于浏览器真实渲染高度自动装箱：`<h2>/<h3>` 标题禁止孤行落在页尾（必须与紧随其后的首段同页）；`<pre>` 代码块、`<blockquote>` 金句框、整行 `<tr>` 表格行与 `<li>` 要点禁止从中间硬切截断；每页底部统一印制 `01 / NN` 页码与栏目眉标。
   - 每页同步提炼一条 **15~80 字精炼图注**（写入 `deck.json` 并在 `code_project` `captions` 或 `deliver_artifacts` `image_set` 中带上，天然满足企鹅号组图 `5..200` 字逐图图注要求）。

## 3. 标准无外网单实例 CDP 连拍工程范式（`render_deck.mjs`）

在创作沙盒工作区写入 `deck.json`（结构化卡片数据）与 `render_deck.mjs`（**注意：封存 `publish_project` 前切勿预先保留 `cards/*.png` 输出文件**，输出文件必须由 `render_project` 执行期实时生成）：

### `deck.json` 示例结构
```json
{
  "theme": "swiss_paper",
  "kicker": "CREATOR WORKFLOW · 深度笔记",
  "title": "个人创作者如何一源多端高质量分发",
  "subtitle": "从长文、3:4 杂志切卡到配乐视频的确定性工作流",
  "author": "Frame Studio",
  "blocks": [
    { "type": "h2", "text": "一、为什么多平台分发总是半途而废？" },
    { "type": "p", "text": "痛点从来不是缺少内容，而是每个平台的画幅、字数与编辑器脾气完全不同。手工逐台重排会把创作热情消耗殆尽。" },
    { "type": "quote", "text": "高确定性的本地排版切卡 + 半自动预填核对，远胜脆弱的黑盒静默群发。" },
    { "type": "list", "ordered": true, "items": ["主稿先行：沉淀结构化 Markdown 与核心论点", "一源多生：自动切分 3:4 杂志卡与动态配乐 MP4", "精准投递：公众号草稿直推 + 多端上传预填"] }
  ]
}
```

### `render_deck.mjs`（Node 22 标准库 + 单实例 Chromium `--remote-debugging-pipe`）
```javascript
#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const WIDTH = 1080;
const HEIGHT = 1440;
const MAX_CARDS = 35;

const deck = JSON.parse(readFileSync("deck.json", "utf8"));
const fixedCardCount = Number.isInteger(deck.targetCardCount)
  ? Math.max(1, Math.min(MAX_CARDS, deck.targetCardCount))
  : null;

const THEMES = {
  carbon_editorial: {
    bg: "#0D0E11", surface: "#16181D", border: "#282C35",
    fg: "#F4F5F7", body: "#C4C8D2", muted: "#7E8594",
    accentBg: "#F4F5F7", accentFg: "#0D0E11", codeBg: "#13151A",
  },
  swiss_paper: {
    bg: "#FAF9F5", surface: "#F0EFEA", border: "#DCDAD2",
    fg: "#141518", body: "#2E3138", muted: "#707582",
    accentBg: "#141518", accentFg: "#FAF9F5", codeBg: "#EFECE6",
  },
};
const t = THEMES[deck.theme] ?? THEMES.swiss_paper;

const esc = (s) => String(s ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function renderBlockHtml(b) {
  if (b.type === "h2") return `<h2 class="blk blk-h2">${esc(b.text)}</h2>`;
  if (b.type === "h3") return `<h3 class="blk blk-h3">${esc(b.text)}</h3>`;
  if (b.type === "quote") return `<blockquote class="blk blk-quote">${esc(b.text)}</blockquote>`;
  if (b.type === "code") return `<pre class="blk blk-code"><code>${esc(b.text)}</code></pre>`;
  if (b.type === "list") {
    const tag = b.ordered ? "ol" : "ul";
    const lis = (b.items ?? []).map((it) => `<li>${esc(it)}</li>`).join("");
    return `<${tag} class="blk blk-list">${lis}</${tag}>`;
  }
  if (b.type === "table") {
    const ths = (b.headers ?? []).map((h) => `<th>${esc(h)}</th>`).join("");
    const trs = (b.rows ?? []).map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("");
    return `<table class="blk blk-table"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`;
  }
  return `<p class="blk blk-p">${esc(b.text)}</p>`;
}

const htmlDoc = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: ${WIDTH}px;
    background: ${t.bg};
    color: ${t.fg};
    font-family: 'Noto Sans CJK SC', 'Noto Sans SC', sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .card {
    width: ${WIDTH}px;
    height: ${HEIGHT}px;
    padding: 88px 96px 84px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    background: ${t.bg};
    position: relative;
    overflow: hidden;
  }
  /* 首图封面：核心标题与导语严格锁定在中央 80% 黄金安全区（top>=160px, bottom<=1260px） */
  .card-cover {
    padding: 172px 96px 180px;
  }
  .cover-kicker {
    display: inline-block;
    padding: 10px 20px;
    background: ${t.accentBg};
    color: ${t.accentFg};
    font-size: 24px;
    font-weight: 700;
    letter-spacing: 2px;
    margin-bottom: 44px;
  }
  .cover-title {
    font-family: 'Noto Serif CJK SC', 'Noto Sans CJK SC', serif;
    font-size: 76px;
    line-height: 1.24;
    font-weight: 700;
    color: ${t.fg};
    letter-spacing: -0.5px;
    margin-bottom: 36px;
  }
  .cover-sub {
    font-size: 34px;
    line-height: 1.55;
    color: ${t.body};
    border-left: 5px solid ${t.fg};
    padding-left: 26px;
  }
  .card-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding-bottom: 24px;
    border-bottom: 2px solid ${t.border};
    font-size: 22px;
    color: ${t.muted};
    letter-spacing: 1.2px;
  }
  .card-body {
    flex: 1;
    padding: 36px 0 24px;
    display: flex;
    flex-direction: column;
    gap: 26px;
    overflow: hidden;
  }
  .card-footer {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding-top: 22px;
    border-top: 1px solid ${t.border};
    font-size: 22px;
    color: ${t.muted};
    font-variant-numeric: tabular-nums;
  }
  .blk-h2 {
    font-family: 'Noto Serif CJK SC', 'Noto Sans CJK SC', serif;
    font-size: 44px;
    line-height: 1.35;
    font-weight: 700;
    color: ${t.fg};
    margin-top: 8px;
  }
  .blk-h3 { font-size: 35px; line-height: 1.4; font-weight: 700; color: ${t.fg}; }
  .blk-p { font-size: 30px; line-height: 1.72; color: ${t.body}; text-align: justify; }
  .blk-quote {
    padding: 28px 32px;
    background: ${t.surface};
    border-left: 6px solid ${t.fg};
    font-size: 30px;
    line-height: 1.65;
    color: ${t.fg};
  }
  .blk-code {
    padding: 24px 28px;
    background: ${t.codeBg};
    border: 1px solid ${t.border};
    border-radius: 12px;
    font-family: monospace;
    font-size: 24px;
    line-height: 1.55;
    white-space: pre-wrap;
    word-break: break-word;
    color: ${t.fg};
  }
  .blk-list { padding-left: 40px; font-size: 29px; line-height: 1.68; color: ${t.body}; display: flex; flex-direction: column; gap: 14px; }
  .blk-table { width: 100%; border-collapse: collapse; font-size: 25px; }
  .blk-table th, .blk-table td { border: 1px solid ${t.border}; padding: 14px 18px; text-align: left; }
  .blk-table th { background: ${t.surface}; color: ${t.fg}; font-weight: 700; }
  #staging { width: ${WIDTH - 192}px; position: absolute; left: -9999px; top: 0; visibility: hidden; }
</style>
</head>
<body>
  <div id="staging">${(deck.blocks ?? []).map(renderBlockHtml).join("\n")}</div>
  <div id="deck-root"></div>
</body>
</html>`;

async function runSingleChromiumDeck() {
  const tmpSession = mkdtempSync("/tmp/chrome-deck-");
  mkdirSync("cards", { recursive: true });
  const htmlPath = path.join(tmpSession, "deck.html");
  writeFileSync(htmlPath, htmlDoc, "utf8");

  const child = spawn("/usr/bin/chromium", [
    "--headless",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--disable-software-rasterizer",
    "--disable-extensions",
    "--disable-background-networking",
    "--no-first-run",
    "--hide-scrollbars",
    "--js-flags=--max-old-space-size=256",
    `--user-data-dir=${path.join(tmpSession, "profile")}`,
    `--window-size=${WIDTH},${HEIGHT}`,
    "--remote-debugging-pipe",
    "about:blank",
  ], {
    env: {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      LANG: "C.UTF-8",
      HOME: tmpSession,
      XDG_CONFIG_HOME: tmpSession,
      XDG_CACHE_HOME: tmpSession,
    },
    stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
  });

  const pipeOut = child.stdio[3];
  const pipeIn = child.stdio[4];
  let seq = 0;
  let recvBuf = "";
  const pending = new Map();
  const waiters = [];

  pipeIn.setEncoding("utf8");
  pipeIn.on("data", (chunk) => {
    recvBuf += chunk;
    let nul;
    while ((nul = recvBuf.indexOf("\0")) !== -1) {
      const raw = recvBuf.slice(0, nul);
      recvBuf = recvBuf.slice(nul + 1);
      if (!raw) continue;
      const msg = JSON.parse(raw);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method) {
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i].method === msg.method && (!waiters[i].sessionId || waiters[i].sessionId === msg.sessionId)) {
            const w = waiters.splice(i, 1)[0];
            w.resolve(msg.params);
          }
        }
      }
    }
  });

  const send = (method, params = {}, sessionId = undefined) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      const payload = JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params });
      pipeOut.write(`${payload}\0`);
    });

  const waitEvent = (method, sessionId) =>
    new Promise((resolve) => waiters.push({ method, sessionId, resolve }));

  try {
    const { targetInfos } = await send("Target.getTargets");
    const pageTarget = targetInfos.find((x) => x.type === "page");
    const { sessionId } = await send("Target.attachToTarget", { targetId: pageTarget.targetId, flatten: true });
    await send("Page.enable", {}, sessionId);
    await send("Emulation.setDeviceMetricsOverride", {
      width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false,
    }, sessionId);

    const loaded = waitEvent("Page.loadEventFired", sessionId);
    await send("Page.navigate", { url: `file://${htmlPath}` }, sessionId);
    await loaded;

    // 在真实中文字形排版下执行防孤行/防截断自动分页，并返回总页数与逐页摘要图注
    const evalRes = await send("Runtime.evaluate", {
      returnByValue: true,
      awaitPromise: true,
      expression: `(async () => {
        await document.fonts.ready;
        const meta = ${JSON.stringify({
          kicker: deck.kicker ?? "FRAME MAGAZINE",
          title: deck.title ?? "",
          subtitle: deck.subtitle ?? "",
          author: deck.author ?? "Frame",
          maxCards: fixedCardCount ?? MAX_CARDS,
          fixedCardCount,
        })};
        const root = document.getElementById("deck-root");
        const staging = document.getElementById("staging");
        const nodes = Array.from(staging.children);
        const pages = [];

        // 第 1 页：3:4 安全区杂志封面
        const cover = document.createElement("section");
        cover.className = "card card-cover";
        cover.innerHTML = \`
          <div>
            <div class="cover-kicker">\${meta.kicker}</div>
            <h1 class="cover-title">\${meta.title}</h1>
            \${meta.subtitle ? \`<p class="cover-sub">\${meta.subtitle}</p>\` : ""}
          </div>
          <div class="card-footer"><span>\${meta.author}</span><span class="pg-num"></span></div>
        \`;
        root.appendChild(cover);
        pages.push({ el: cover, summary: \`\${meta.title}：\${meta.subtitle || "核心导读封面"}\`.slice(0, 80) });

        const BODY_BUDGET = 1040;
        const GAP = 26;
        let curBody = null;
        let usedH = 0;
        let curTexts = [];

        const openContentCard = () => {
          const card = document.createElement("section");
          card.className = "card";
          card.innerHTML = \`
            <div class="card-header"><span>\${meta.kicker}</span><span>\${meta.title.slice(0, 18)}</span></div>
            <div class="card-body"></div>
            <div class="card-footer"><span>\${meta.author}</span><span class="pg-num"></span></div>
          \`;
          root.appendChild(card);
          curBody = card.querySelector(".card-body");
          usedH = 0;
          const pageTexts = [];
          curTexts = pageTexts;
          pages.push({ el: card, getText: () => pageTexts.join(" ").replace(/\\s+/g, " ").trim().slice(0, 80) });
        };

        for (let i = 0; i < nodes.length; i++) {
          const el = nodes[i];
          const h = Math.ceil(el.getBoundingClientRect().height);
          const isHeading = el.tagName === "H2" || el.tagName === "H3";
          const nextH = isHeading && nodes[i + 1] ? Math.ceil(nodes[i + 1].getBoundingClientRect().height) + GAP : 0;
          const need = (curBody && usedH > 0 ? GAP : 0) + h + nextH;

          if (!curBody || (usedH > 0 && usedH + need > BODY_BUDGET && pages.length < meta.maxCards)) {
            openContentCard();
          }
          const clone = el.cloneNode(true);
          curBody.appendChild(clone);
          usedH += (usedH > 0 ? GAP : 0) + h;
          curTexts.push(el.textContent || "");
        }

        // 若调用方声明了固定张数（如 code_project outputPaths 预设 N 张），平滑补齐尾注总结卡或收束在 N 张
        while (meta.fixedCardCount && pages.length < meta.fixedCardCount) {
          openContentCard();
          const note = document.createElement("blockquote");
          note.className = "blk blk-quote";
          note.textContent = meta.subtitle || meta.title;
          curBody.appendChild(note);
          curTexts.push(note.textContent);
        }

        staging.remove();
        const total = pages.length;
        const captions = pages.map((p, idx) => {
          const num = String(idx + 1).padStart(2, "0") + " / " + String(total).padStart(2, "0");
          p.el.querySelector(".pg-num").textContent = num;
          const raw = p.summary || (p.getText ? p.getText() : meta.title) || meta.title;
          return raw.length >= 6 ? raw : \`\${meta.title}（第 \${idx + 1} 页）\`;
        });
        return { total, captions };
      })()`,
    }, sessionId);

    const { total, captions } = evalRes.result.value;
    await send("Emulation.setDeviceMetricsOverride", {
      width: WIDTH, height: HEIGHT * total, deviceScaleFactor: 1, mobile: false,
    }, sessionId);

    const outputPaths = [];
    for (let idx = 0; idx < total; idx++) {
      const fileName = `cards/${String(idx + 1).padStart(2, "0")}.png`;
      const shot = await send("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: true,
        clip: { x: 0, y: idx * HEIGHT, width: WIDTH, height: HEIGHT, scale: 1 },
      }, sessionId);
      writeFileSync(fileName, Buffer.from(shot.data, "base64"));
      outputPaths.push(fileName);
    }

    writeFileSync(path.join(tmpSession, "manifest.json"), JSON.stringify({ total, outputPaths, captions }, null, 2));
    console.log(JSON.stringify({ total, outputPaths, captions }));
    await send("Browser.close").catch(() => {});
  } finally {
    child.kill("SIGKILL");
    rmSync(tmpSession, { recursive: true, force: true });
  }
}

runSingleChromiumDeck().catch((err) => {
  console.error(err);
  process.exit(1);
});
```

## 4. 工程预检、封存与 `image_set` 正式交付流程

1. **沙盒内先跑一次确定真实页数 `N` 与逐页 `captions`，随即清理输出目录再封存**：
   - 在创作沙盒 `bash` 中运行 `node render_deck.mjs`，记录打印出的 `outputPaths`（如 `["cards/01.png", ..., "cards/07.png"]`）与 `captions` 数组，然后在 `deck.json` 写入 `"targetCardCount": N` 锁定张数，**并执行 `rm -rf cards` 清理工作区输出文件**（因为 `validateCodeProjectExecution` 要求 `outputPaths` 由 `render_project` 正式执行期实时生成，不得与已封存源文件重名！）。
   - 调用 `publish_project` 封存 `files: ["render_deck.mjs", "deck.json"]`，`entrypoint: { "argv": ["node", "render_deck.mjs"] }`。
2. **调用免费本地 `render_project`（`expectedMediaKind: "image_set"`）一次产出有序套图产物**：
   ```json
   {
     "assembly": "code_project",
     "projectRevision": { "artifactId": "<projectArtifactId>", "revisionId": "<projectRevisionId>" },
     "entrypoint": { "argv": ["node", "render_deck.mjs"] },
     "expectedMediaKind": "image_set",
     "outputPaths": ["cards/01.png", "cards/02.png", "cards/03.png", "cards/04.png", "cards/05.png", "cards/06.png"],
     "format": "png",
     "width": 1080,
     "height": 1440,
     "aspectRatio": "3:4",
     "captions": ["第1页图注...", "第2页图注...", "第3页图注...", "第4页图注...", "第5页图注...", "第6页图注..."]
   }
   ```
   运行成功后，Frame 自动将其登记为单个 `kind: "image"`（`content.format === "image_set"`）有序套图修订！
3. **单张局部替换 / 重绘（零拷贝继承其余卡片）**：
   - 当用户审阅后提出“其他页都很好，只把第 3 张换成 AI 插画 / 重新改一下第 3 张的数据”时，**无需重传或重建未改动的卡片**：
     - 若局部替换某张为新生成的 AI `3:4` 配图或单张新渲染 PNG，直接调用 `deliver_artifacts`（`mode: "revise"`, `kind: "image"`, `baseRevisionId: "<当前套图 revisionId>"`），使用 `content: { format: "image_set", replaceItems: [{ index: 2, source: { ... }, caption: "更新后的第3页图注" }] }`，未替换页自动零拷贝沿用原 `blobId`！
4. **一源双生：与 `slideshow-bgm-video` 联动直出配乐动态图集 MP4**：
   - 小红书、微信视频号、快手的 PC Web 图文入口不支持在线挂载平台曲库 BGM；
   - 若用户还想发带背景音乐的版本，可直接复用本套图的 `1..35` 张高清卡片 `blob` + 一首自产 Flow Music / 免费曲库音乐，按 `slideshow-bgm-video` 技能调用免费 `render_project`（`mixed_concat`，`width: 1080, height: 1440, fps: 30, audioBitrateKbps: 320`），零提案费再出一版同画幅高音质动态图集视频！
