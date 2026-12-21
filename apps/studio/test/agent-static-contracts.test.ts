import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// UIUX-01/06/07 的静态样式契约统一收口：jsdom 不加载样式表、client tsconfig 也不含 node 类型，
// 读文件的断言放在 node 测试侧工程里跑；真实坐标与渲染效果仍留浏览器验收。

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8");
const agentCss = read("../src/client/agent/agent.css");
const reviewCss = read("../src/client/agent/review-workspace.css");
const baseCss = read("../src/client/frame-base.css");
const settingsCss = read("../src/client/agent/frame-settings.css");
const libraryCss = read("../src/client/agent/work-library.css");
const settingsSource = read("../src/client/agent/FrameSettings.tsx");
const workbenchSource = read("../src/client/agent/AgentWorkbench.tsx");
const designDoc = read("../../../DESIGN.md");

test("UIUX-01 新消息提示样式契约：锚定滚动区底边，玻璃底浮层与输入框保持可分辨间距", () => {
  assert.ok(!agentCss.includes("bottom:171px"), "不得回到硬编码偏移");
  assert.match(agentCss, /\.agent-new-messages-anchor\s*\{[^}]*position:relative;[^}]*height:0;/);
  assert.match(agentCss, /\.agent-root \.agent-new-messages\s*\{[^}]*position:absolute;[^}]*bottom:16px;/);
  assert.match(agentCss, /\.agent-root \.agent-new-messages\s*\{[^}]*backdrop-filter:blur\(6px\);/);
});

test("UIUX-06 对话入口与切换作品热区样式契约：select 透明覆盖，暗栏按钮可挂未读圆点", () => {
  assert.match(reviewCss, /\.agent-work-switch\s*\{[^}]*min-height:36px;/);
  assert.match(reviewCss, /\.agent-work-switch select\s*\{[^}]*position:absolute;[^}]*inset:0;[^}]*opacity:0;/);
  assert.match(agentCss, /\.agent-rail button\s*\{[^}]*position:relative;/);
  assert.match(agentCss, /\.agent-rail-dot\s*\{[^}]*border-radius:\s*50%;[^}]*background:\s*var\(--frame-amber\);/);
});

test("UIUX-07 正文与标题字体栈全面升级现代无衬线：严禁低清点阵或复古宋体回流", () => {
  const bodyStack = /--font-body:([^;]+);/.exec(baseCss)![1]!;
  const editorialStack = /--font-editorial:([^;]+);/.exec(baseCss)![1]!;
  assert.doesNotMatch(bodyStack, /SimSun|SimHei|STSong|Songti SC|FangSong/i);
  assert.doesNotMatch(editorialStack, /SimSun|SimHei|STSong|Songti SC|FangSong/i);
  // 跨平台现代无衬线回退齐备：Manrope Variable + macOS / HarmonyOS / Windows / 开源 Noto 系。
  assert.ok(bodyStack.includes('"Manrope Variable"'), bodyStack);
  assert.ok(editorialStack.includes('"Manrope Variable"'), editorialStack);
  for (const family of ["PingFang SC", "HarmonyOS Sans SC", "Microsoft YaHei UI", "Source Han Sans SC", "Noto Sans SC", "Noto Sans CJK SC"]) {
    assert.ok(bodyStack.includes(`"${family}"`), bodyStack);
    assert.ok(editorialStack.includes(`"${family}"`), editorialStack);
  }
});

test("UIUX-07 首屏零中文字体阻塞：唯一 @font-face 仅覆盖拉丁子集", () => {
  const faces = baseCss.match(/@font-face\s*{[^}]*}/g) ?? [];
  assert.equal(faces.length, 1);
  assert.ok(faces[0]!.includes("unicode-range:U+0000-00FF"));
});

test("UIUX-07 版本号与计时元素固定等宽数字", () => {
  assert.match(baseCss, /time,\s*output\s*\{[^}]*font-variant-numeric:\s*tabular-nums/);
});

test("UIUX-07 DESIGN.md 字体说明与实际加载策略一致", () => {
  assert.ok(!designDoc.includes("随应用分发的 Noto Sans SC"));
  assert.ok(designDoc.includes("系统高质量现代 CJK 字体栈"));
  assert.ok(designDoc.includes("首屏零中文字体阻塞"));
  assert.ok(designDoc.includes("容器内渲染统一使用预装的 Noto Sans/Serif CJK SC"));
});

test("UIUX-03 冷绿与泛黄纸色清场：历史低对比绿灰与暖黄纸色不得回流核心样式表", () => {
  // 覆盖历史遗留：低对比灰绿正文/图标、冷绿浅底、泛黄纸色与复古赤陶字面量。
  const denylist = [
    "#9aa79b", "#98a69c", "#8aa392", "#72937b", "#396e54", "#43836a", "#7a8d7b",
    "#477358", "#4c6b55", "#5a8260", "#648365", "#738b73", "#7b947c", "#91ad99",
    "#365e43", "#293a32", "#249359", "#8a6a52",
    "#ceded1", "#dbeadf", "#deebe2", "#dce6df", "#9eb1a4", "#dbe3de", "#e8eee9",
    "#faf9f5", "#f4f3ee", "#fffef9", "#d07a52",
  ];
  for (const hex of denylist) {
    for (const [name, css] of [["agent.css", agentCss], ["review-workspace.css", reviewCss], ["frame-settings.css", settingsCss], ["work-library.css", libraryCss], ["frame-base.css", baseCss]] as const) {
      assert.ok(!css.includes(hex), `${name} 不应再包含 ${hex}`);
    }
  }
});

// WCAG 相对亮度与对比度：颜色值来自样式表 token，背景取真实承载面。
const channel = (value: number) => {
  const s = value / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
const luminance = (hex: string) => {
  const n = Number.parseInt(hex.slice(1), 16);
  return 0.2126 * channel(n >> 16 & 255) + 0.7152 * channel(n >> 8 & 255) + 0.0722 * channel(n & 255);
};
const contrast = (foreground: string, background: string) => {
  const [light, dark] = [luminance(foreground), luminance(background)].sort((a, b) => b - a) as [number, number];
  return (light + 0.05) / (dark + 0.05);
};

const parseThemeTokens = (block: string) => {
  const map = new Map<string, string>();
  for (const match of block.matchAll(/--frame-([a-z-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) {
    map.set(match[1]!, match[2]!);
  }
  return map;
};

test("UIUX-03 WCAG 对比度：Carbon Dark 与 Geist Light 双主题 token 单源且全承载面达标", () => {
  // 色彩 token 单源：只在 frame-base.css (:root 与 html[data-theme="light"]) 声明；其余样式表严禁重复声明。
  const rootBlock = /:root\s*\{([^}]*)\}/.exec(baseCss)?.[1] ?? "";
  const lightBlock = /html\[data-theme="light"\]\s*\{([^}]*)\}/.exec(baseCss)?.[1] ?? "";
  const darkTokens = parseThemeTokens(rootBlock);
  const lightTokens = parseThemeTokens(lightBlock);

  const requiredTokens = [
    "canvas", "rail", "paper", "shelf", "surface", "soft", "active", "plinth",
    "ink", "muted", "line", "line-strong", "cta-bg", "cta-ink",
    "green", "green-tint", "amber", "amber-tint", "accent", "accent-tint",
    "danger", "danger-tint", "disabled-bg", "disabled-ink",
  ] as const;

  for (const name of requiredTokens) {
    assert.ok(darkTokens.has(name), `frame-base.css :root 缺少 --frame-${name}`);
    assert.ok(lightTokens.has(name), `frame-base.css [data-theme="light"] 缺少 --frame-${name}`);
  }
  for (const [file, css] of [["agent.css", agentCss], ["review-workspace.css", reviewCss], ["frame-settings.css", settingsCss], ["work-library.css", libraryCss]] as const) {
    for (const match of css.matchAll(/--frame-(?:canvas|rail|paper|shelf|surface|soft|ink|muted|line|green|green-tint|amber|accent|danger|disabled-bg|disabled-ink):\s*#/g)) {
      assert.fail(`${file} 重复声明了色彩 token（唯一来源是 frame-base.css）：${match[0]}`);
    }
  }

  for (const [themeName, tokens] of [["Carbon Dark", darkTokens], ["Geist Light", lightTokens]] as const) {
    // 普通文字 ≥4.5：正文/次级/语义状态色 × 五级表面承载底板 + 语义胶囊底板 + 主行动胶囊 + 禁用态。
    const textPairs: Array<[string, string, string]> = [
      ...(["ink", "muted", "green", "amber", "accent", "danger"] as const).flatMap(fg =>
        (["canvas", "paper", "shelf", "surface", "soft"] as const).map(
          bg => [tokens.get(fg)!, tokens.get(bg)!, `${themeName}: --frame-${fg} on --frame-${bg}`] as [string, string, string],
        ),
      ),
      [tokens.get("ink")!, tokens.get("rail")!, `${themeName}: --frame-ink on --frame-rail`],
      [tokens.get("muted")!, tokens.get("rail")!, `${themeName}: --frame-muted on --frame-rail`],
      [tokens.get("cta-ink")!, tokens.get("cta-bg")!, `${themeName}: --frame-cta-ink on --frame-cta-bg`],
      [tokens.get("green")!, tokens.get("green-tint")!, `${themeName}: --frame-green on --frame-green-tint`],
      [tokens.get("amber")!, tokens.get("amber-tint")!, `${themeName}: --frame-amber on --frame-amber-tint`],
      [tokens.get("accent")!, tokens.get("accent-tint")!, `${themeName}: --frame-accent on --frame-accent-tint`],
      [tokens.get("danger")!, tokens.get("danger-tint")!, `${themeName}: --frame-danger on --frame-danger-tint`],
      [tokens.get("disabled-ink")!, tokens.get("disabled-bg")!, `${themeName}: --frame-disabled-ink on --frame-disabled-bg`],
    ];
    for (const [foreground, background, label] of textPairs) {
      assert.ok(contrast(foreground, background) >= 4.5, `${label}: ${contrast(foreground, background).toFixed(2)} < 4.5`);
    }

    // 图形与焦点指示 ≥3：未读圆点、语义边框与焦点高亮。
    const graphicsPairs: Array<[string, string, string]> = [
      [tokens.get("amber")!, tokens.get("rail")!, `${themeName}: rail 未读圆点 on rail`],
      [tokens.get("green")!, tokens.get("paper")!, `${themeName}: 认可状态指示 on paper`],
      [tokens.get("accent")!, tokens.get("paper")!, `${themeName}: 焦点环 on paper`],
    ];
    for (const [foreground, background, label] of graphicsPairs) {
      assert.ok(contrast(foreground, background) >= 3, `${label}: ${contrast(foreground, background).toFixed(2)} < 3`);
    }
  }
});

test("UIUX-03 FrameSettings 免费服务图标换用 PlugZap，不再复用文件夹图标", () => {
  assert.ok(settingsSource.includes("PlugZap"), "FrameSettings 应引入 PlugZap");
  assert.ok(!settingsSource.includes("FolderOpen"), "FrameSettings 不应再使用 FolderOpen 表达接入状态");
});

test("UIUX-10 预算读取依赖是财务摘要键，不再是 runs 数组引用", () => {
  // 预算读取已归属 useProposalController，经 AgentWorkbench 装配；
  // runs 每轮快照都是新引用，进依赖会让挂载后的每轮快照都重读预算。
  const proposalControllerSource = read("../src/client/agent/useProposalController.ts");
  assert.ok(workbenchSource.includes('from "./useProposalController.js"'), "AgentWorkbench 应引入 useProposalController");
  assert.ok(workbenchSource.includes("useProposalController("), "AgentWorkbench 应装配 useProposalController");
  assert.ok(!workbenchSource.includes("readBudgetSummary("), "AgentWorkbench 不应保留重复的预算读取路径");
  assert.ok(!workbenchSource.includes("view.runs, budgetAttempt"), "AgentWorkbench 不应直接将 view.runs 放入预算依赖");
  assert.ok(proposalControllerSource.includes("readBudgetSummary("), "useProposalController 应实际拥有预算读取");
  assert.ok(proposalControllerSource.includes("runsFinanceKey"), "useProposalController 应构造 runsFinanceKey 财务摘要键");
  assert.ok(
    proposalControllerSource.includes("runsFinanceKey, budgetAttempt, page]"),
    "预算读取依赖数组应使用 runsFinanceKey",
  );
  assert.ok(
    !proposalControllerSource.includes("runs, budgetAttempt") && !proposalControllerSource.includes("view.runs, budgetAttempt"),
    "预算读取依赖数组不应直接引用 runs 数组",
  );
});

test("UIUX-12 归档导出是纯 TS 流式实现：无子进程，crc32 在进程内计算", () => {
  const exportSource = read("../src/server/agent/export-bundle.ts");
  assert.ok(!exportSource.includes("child_process"), "导出不得再 spawn 子进程");
  assert.ok(!exportSource.includes("spawn("), "导出不得再 spawn 子进程");
  assert.ok(exportSource.includes('crc32 } from "node:zlib"'), "CRC 应使用进程内 zlib.crc32");
  assert.ok(exportSource.includes("MAX_ARCHIVE_STREAMS"), "导出应有并发流上限保护");
});

test("DEPLOY-FIX-01 生产环境变量契约：example 列出的运行期变量在 prod compose 全部显式承接", () => {
  // Compose --env-file 只解析 YAML 占位符、不自动注入容器进程环境；.env.docker.prod.example
  // 声明的每个变量（含注释示例）都必须在 prod compose 的 environment 映射或既有改名映射中
  // 显式承接，否则生产 .env.docker.prod 配好也会断路（如 NEWSNOW_ALLOWED_ORIGINS 403）。
  const prodEnvExample = read("../../../.env.docker.prod.example");
  const prodCompose = read("../../../docker/docker-compose.prod.yml");
  const renamed: Record<string, string> = {
    FRAME_EDGE_TTS_PYTHON: "AGENT_EDGE_TTS_PYTHON",
    FRAME_HTTP_PROXY: "HTTP_PROXY",
    FRAME_HTTPS_PROXY: "HTTPS_PROXY",
    FRAME_NO_PROXY: "NO_PROXY",
  };
  const declared = [...prodEnvExample.matchAll(/^(?:#\s*)?([A-Z][A-Z0-9_]*)=/gm)].map(m => m[1]!);
  // 哨兵：防止 example 被改写成别的格式后本断言静默退化为恒真。
  assert.ok(declared.includes("FRAME_CREDENTIAL_SECRET"), "example 应声明 FRAME_CREDENTIAL_SECRET");
  assert.ok(declared.includes("NEWSNOW_ALLOWED_ORIGINS"), "example 应声明 NEWSNOW_ALLOWED_ORIGINS");
  for (const name of declared) {
    const target = renamed[name] ?? name;
    assert.ok(
      prodCompose.includes(`${target}:`) || prodCompose.includes(`\${${target}`),
      `${name} 未在 docker-compose.prod.yml 承接（期望键 ${target}）`,
    );
  }
});

test("BUG-06 FRAME_NO_PROXY 默认值：example 与 prod compose 一致，并让国内模型与对象存储域名免代理", () => {
  // 配置了出站代理时，国内模型与成片下载必须直连。生产未显式配置就用 compose 的默认值，
  // 照抄 example 的实例得到的结果必须与之相同。
  const composeDefault = /\$\{FRAME_NO_PROXY:-([^}]+)\}/.exec(read("../../../docker/docker-compose.prod.yml"))![1]!;
  const exampleDefault = /^# FRAME_NO_PROXY=(.+)$/m.exec(read("../../../.env.docker.prod.example"))![1]!;
  assert.equal(exampleDefault, composeDefault, "example 的默认值应与 prod compose 保持一致");
  const entries = composeDefault.split(",");
  for (const suffix of [".volces.com", ".aliyuncs.com", ".minimaxi.com", ".minimax.cn", ".deepseek.com", ".bigmodel.cn"]) {
    assert.ok(entries.includes(suffix), `默认 NO_PROXY 应包含 ${suffix}`);
  }
});

test("CSP-01 入口 HTML 禁止内联 <script>（生产网关启用 script-src 'self'），主题防闪通过外链 /theme-init.js 加载", () => {
  const themeInitJs = read("../public/theme-init.js");
  assert.ok(themeInitJs.includes("vf:studio-theme") && themeInitJs.includes("theme-color"));
  for (const file of ["../index.html", "../preview.html"]) {
    const html = read(file);
    assert.ok(html.includes('<script src="/theme-init.js"></script>'), `${file} 应通过外链加载 /theme-init.js`);
    for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      const attrs = match[1]!;
      const body = match[2]!.trim();
      assert.ok(/\bsrc=/.test(attrs) && body.length === 0, `${file} 不得包含内联脚本（会触发 CSP script-src 'self' 拦截）`);
    }
  }
});
