import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  compileRichTextArticlePackage,
  suggestArticleAlternateTitles,
  type RichTextArticleSlotMeta,
} from "../src/server/agent/article-export.js";
import { defaultSkillsRoot } from "../src/server/agent/offline.js";
import { SkillPackages } from "../src/server/agent/skill-packages.js";

test("① 外链、裸 URL、网盘分享+提取码与私域导流确定性净化：正文 100% 清除且代码块/正常年份/版本号/端口号/分辨率 0 误伤", () => {
  const markdown = [
    "# 2026 多模态引擎架构实测",
    "",
    "在 2026 年发布的 v0.1.77 与 1.4.0 版本中，本地推理默认监听 4317 端口，标准画幅支持 1080×1440 与 3000×3000，CPU 开启 AVX-512 指令集并支持导出微信 HTML 与 QQ 音乐无损音频，同时精确提取码率信息。",
    "",
    "延伸阅读请查看 [官方架构白皮书](https://docs.example.com/geo/whitepaper?ref=article) 或访问裸链接 https://portal.example.org/benchmark/2026，镜像站 www.mirror-test.net/report/v2。",
    "",
    "离线测试包（https://pan.baidu.com/s/1AbCdEfGhIjK 提取码：x9k2）以及夸克备份 pan.quark.cn/s/9876xyz（提取码: 4321），阿里云盘 https://www.alipan.com/s/Z8y7X6w5 提取码 8848。",
    "",
    "商务合作请加微信号：frame_creator_01，或私信vx: helper_2026、+V: studio888，读者交流进 QQ群：87654321（客服QQ: 123456789，联系电话：13800138000，咨询电话 139-1234-5678）。",
    "",
    "行内代码如 `curl https://api.internal.example.com:4317/v1/health` 与 `微信号: keep_in_inline_code` 必须原样保留。",
    "",
    "```bash",
    "# 围栏代码块内技术示例绝不可误删",
    "curl -X POST https://api.example.com:4317/v1/jobs \\",
    "  -H 'X-Wechat-Debug: vx: keep_in_fenced_code' \\",
    "  -d '{\"mirror\":\"https://pan.baidu.com/s/1CodeSample 提取码: 9999\",\"tel\":\"联系电话: 13800138000\"}'",
    "```",
  ].join("\n");

  const pkg = compileRichTextArticlePackage({
    title: "2026 多模态引擎架构实测",
    markdown,
    sanitizeExternalLinks: true,
    sanitizeLeadGen: true,
  });

  // 1) 计数精确核对：1 个 Markdown 超链接、5 个裸 URL/网盘分享、6 处私域导流短语
  assert.equal(pkg.sanitizedCounts.externalLinks, 1);
  assert.ok(pkg.sanitizedCounts.bareUrls >= 5, `expected >=5 bareUrls, got ${pkg.sanitizedCounts.bareUrls}`);
  assert.ok(pkg.sanitizedCounts.leadGenPhrases >= 6, `expected >=6 leadGenPhrases, got ${pkg.sanitizedCounts.leadGenPhrases}`);

  // 2) Markdown 外链剥离 href 但完整保留可读锚文本
  assert.match(pkg.fullHtml, /官方架构白皮书/);
  assert.doesNotMatch(pkg.fullHtml, /<a\s+href=/i);
  assert.doesNotMatch(pkg.fullHtml, /docs\.example\.com/);
  assert.doesNotMatch(pkg.fullHtml, /portal\.example\.org/);
  assert.doesNotMatch(pkg.fullHtml, /www\.mirror-test\.net/);

  // 3) 散文区网盘链接+提取码与私域导流词零残留（仅代码块内保留示例）
  const htmlWithoutCode = pkg.fullHtml
    .replace(/<pre><code>[\s\S]*?<\/code><\/pre>/g, "")
    .replace(/<code>[\s\S]*?<\/code>/g, "");
  assert.doesNotMatch(htmlWithoutCode, /pan\.baidu\.com|pan\.quark\.cn|alipan\.com/);
  assert.doesNotMatch(htmlWithoutCode, /提取码\s*[:：]?\s*(?:x9k2|4321|8848)/i);
  assert.doesNotMatch(htmlWithoutCode, /frame_creator_01|helper_2026|studio888/);
  assert.doesNotMatch(htmlWithoutCode, /87654321|123456789|13800138000|139-1234-5678/);

  // 4) 正常年份、版本号、端口号、分辨率与专业词汇零误伤
  assert.match(htmlWithoutCode, /2026 年/);
  assert.match(htmlWithoutCode, /v0\.1\.77/);
  assert.match(htmlWithoutCode, /1\.4\.0/);
  assert.match(htmlWithoutCode, /4317 端口/);
  assert.match(htmlWithoutCode, /1080×1440/);
  assert.match(htmlWithoutCode, /3000×3000/);
  assert.match(htmlWithoutCode, /AVX-512/);
  assert.match(htmlWithoutCode, /微信 HTML/);
  assert.match(htmlWithoutCode, /QQ 音乐/);
  assert.match(htmlWithoutCode, /提取码率信息/);

  // 5) 行内代码与围栏代码块 100% 原样保留
  assert.match(pkg.fullHtml, /<code>curl https:\/\/api\.internal\.example\.com:4317\/v1\/health<\/code>/);
  assert.match(pkg.fullHtml, /<code>微信号: keep_in_inline_code<\/code>/);
  assert.match(pkg.fullHtml, /https:\/\/pan\.baidu\.com\/s\/1CodeSample 提取码: 9999/);
  assert.match(pkg.fullHtml, /vx: keep_in_fenced_code/);

  // 6) 关闭外链/导流净化开关（如 B站专栏模式）时保留合法 https 超链接，但仍转义原始危险标签防 XSS
  const unstripped = compileRichTextArticlePackage({
    title: "开源工具链说明",
    markdown: "查看 [项目主页](https://example.com/repo) 与恶意输入 <script>alert(1)</script> <iframe src=\"https://evil.test\"></iframe>",
    sanitizeExternalLinks: false,
    sanitizeLeadGen: false,
  });
  assert.equal(unstripped.sanitizedCounts.externalLinks, 0);
  assert.match(unstripped.fullHtml, /<a href="https:\/\/example\.com\/repo" rel="noopener noreferrer">项目主页<\/a>/);
  assert.doesNotMatch(unstripped.fullHtml, /<script\b/i);
  assert.doesNotMatch(unstripped.fullHtml, /<iframe\b/i);
  assert.match(unstripped.fullHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test("② GEO 核心摘要提取与前置幂等性：80..180 字结论提炼、prependGeoSummaryLead 注入与已有『核心摘要』零重复", () => {
  const longOpening =
    "在跨平台图文创作与 AI 搜索问答收录场景中，结构化结论先行能够将搜索引擎摘要命中率提升一倍以上。通过统一采用 Markdown 语义分块、内嵌高清离线架构图以及自动化合规外链净化，个人创作者无需在七八个异构编辑器之间手工重排格式，即可同时获得高确定性的搜索长尾流量与推荐冷启动分发表现。后续章节将进一步从编辑器底层剪切板协议、图片签名票据扇出与多标题冷启动策略三个维度展开完整实测数据对比。";

  assert.ok([...longOpening].length > 180, "测试首段应超过 180 字以验证句末智能截断");
  const firstPass = compileRichTextArticlePackage({
    title: "GEO 搜索优化实战",
    markdown: `${longOpening}\n\n## 为什么结论先行更易被 AI 引用？\n\n因为生成式搜索引擎优先抽取首段完整结论句。`,
    prependGeoSummaryLead: true,
  });

  assert.ok(firstPass.summaryLead, "应自动提取非空 summaryLead");
  const leadLen = [...firstPass.summaryLead!].length;
  assert.ok(leadLen >= 80 && leadLen <= 180, `summaryLead 字数应落在 80..180 区间，实际 ${leadLen}`);
  assert.ok(firstPass.summaryLead!.endsWith("。"), "超长首段应在 80..180 字内的句末句号处完整截断");
  assert.match(
    firstPass.fullHtml,
    /^<blockquote><p><strong>核心摘要：<\/strong>[\s\S]+?<\/p><\/blockquote><p>在跨平台图文创作[\s\S]+?<\/p><h2>为什么结论先行更易被 AI 引用？<\/h2>/,
  );
  assert.equal((firstPass.fullHtml.match(/核心摘要：/g) ?? []).length, 1);

  // 幂等性验证：正文首块已含“核心摘要”时，开启 prependGeoSummaryLead 绝不二次前置重复摘要块
  const alreadyHasGeoLeadMd = [
    `> **核心摘要：** ${firstPass.summaryLead}`,
    "",
    "## 为什么结论先行更易被 AI 引用？",
    "",
    "因为生成式搜索引擎优先抽取首段完整结论句。",
  ].join("\n");

  const secondPass = compileRichTextArticlePackage({
    title: "GEO 搜索优化实战",
    markdown: alreadyHasGeoLeadMd,
    prependGeoSummaryLead: true,
  });
  assert.equal((secondPass.fullHtml.match(/核心摘要/g) ?? []).length, 1);
  assert.equal((secondPass.plainText.match(/核心摘要/g) ?? []).length, 1);

  // 显式传入带外链/导流脏数据的 summary 时，summaryLead 同步完成净化
  const dirtySummaryPkg = compileRichTextArticlePackage({
    title: "摘要净化验证",
    summary: "核心结论详见 [白皮书](https://example.com/a) https://pan.baidu.com/s/1xyz 提取码: 1234，加微信：dirty_id_99 获取支持。",
    markdown: "正文第一段保持干净简洁。",
    prependGeoSummaryLead: true,
  });
  assert.ok(dirtySummaryPkg.summaryLead);
  assert.doesNotMatch(dirtySummaryPkg.summaryLead!, /example\.com|pan\.baidu\.com|提取码|dirty_id_99/);
  assert.match(dirtySummaryPkg.summaryLead!, /核心结论详见 白皮书/);
});

test("③ L1 显著插图锚点与 L2 交错图文切片：多图与同 slotKey 复用票据去重、无图单段保底及白名单语义标签", () => {
  const imagesBySlot = new Map<string, RichTextArticleSlotMeta>([
    ["fig_arch", { caption: "图 1：多端富文本编译总览", alt: "编译总览架构图" }],
    ["fig_perf", { caption: "图 2：各编辑器粘贴耗时对比", alt: "耗时对比柱状图" }],
  ]);

  const markdown = [
    "开篇导读段落，介绍双层预填策略。",
    "",
    "![架构总览](frame-media://fig_arch)",
    "",
    "## 编辑器矩阵与实测对比",
    "",
    "| 平台 | 内核 | 预填等级 |",
    "| :--- | :---: | ---: |",
    "| 百家号 | UEditor | L2 交错贴图 |",
    "| B站专栏 | Quill | L2 交错贴图 |",
    "",
    "![性能对比](frame-media://fig_perf)",
    "",
    "### 关键结论复盘",
    "",
    "- 第一条经验：**结构化切片**稳定可靠",
    "- 第二条经验：同槽位复用的配图共享同一张签名票据",
    "",
    "![架构总览回顾](frame-media://fig_arch)",
    "",
    "收尾总结段落。",
  ].join("\n");

  const pkg = compileRichTextArticlePackage({
    title: "双层富文本预填实测",
    markdown,
    imagesBySlot,
  });

  // 1) referencedSlots 按首次出现顺序去重，供服务端精确签发 inline:0..K-1 票据
  assert.deepEqual(pkg.referencedSlots, ["fig_arch", "fig_perf"]);

  // 2) L1 fullHtml 包含 1-based 顺序插图锚点与白名单语义标签（h2, h3, table, ul/li, strong）
  assert.match(
    pkg.fullHtml,
    /<p data-frame-image-slot="fig_arch" data-frame-image-index="1"><strong>【插图 1：图 1：多端富文本编译总览】<\/strong><\/p>/,
  );
  assert.match(
    pkg.fullHtml,
    /<p data-frame-image-slot="fig_perf" data-frame-image-index="2"><strong>【插图 2：图 2：各编辑器粘贴耗时对比】<\/strong><\/p>/,
  );
  assert.match(
    pkg.fullHtml,
    /<p data-frame-image-slot="fig_arch" data-frame-image-index="3"><strong>【插图 3：图 1：多端富文本编译总览】<\/strong><\/p>/,
  );
  assert.match(pkg.fullHtml, /<table><thead><tr><th>平台<\/th><th>内核<\/th><th>预填等级<\/th><\/tr><\/thead><tbody>/);
  assert.doesNotMatch(pkg.fullHtml, /<h1\b|<h5\b|<h6\b|style=/i);

  // 3) L2 segments 严格呈现 [html, image(inline:0), html, image(inline:1), html, image(inline:0), html] 交错结构
  assert.deepEqual(
    pkg.segments.map(seg => (seg.kind === "html" ? "html" : `${seg.slotKey}@${seg.assetKey}#${seg.ordinal}`)),
    [
      "html",
      "fig_arch@inline:0#0",
      "html",
      "fig_perf@inline:1#1",
      "html",
      "fig_arch@inline:0#0",
      "html",
    ],
  );
  for (const seg of pkg.segments) {
    if (seg.kind === "html") {
      assert.ok(seg.html.length >= 1);
      // L2 的 HTML 切片内绝不混入 L1 的【插图 k】文字占位符
      assert.doesNotMatch(seg.html, /data-frame-image-slot|【插图 /);
    }
  }

  // 4) 全文无图场景：segments 为单元素 [{ kind: "html" }]，满足契约 minItems: 1
  const textOnlyPkg = compileRichTextArticlePackage({
    title: "纯文字技术短评",
    markdown: "## 核心观点\n\n纯文本长文也必须产出至少一个合法的 HTML 段落切片。",
    imagesBySlot: new Map(),
  });
  assert.deepEqual(textOnlyPkg.referencedSlots, []);
  assert.equal(textOnlyPkg.segments.length, 1);
  assert.equal(textOnlyPkg.segments[0]?.kind, "html");
  assert.ok(textOnlyPkg.charCount > 10);
});

test("④ suggestArticleAlternateTitles 候选标题确定性生成与字数/去重/单行硬边界校验", () => {
  const mainTitle = "2026 国内全平台深度图文创作与 AI 搜索优化实战指南";
  const markdown = [
    "## 1. 为什么传统带外链图文在多平台会被限流？",
    "",
    "分析各平台外链审核机制。",
    "",
    "## 2. 双层富文本预填方案关键指标怎么选？",
    "",
    "对比 L2 交错贴图与 L1 悬浮托盘。",
    "",
    "## 3. 百家号与今日头条双标题实操避坑清单",
    "",
    "给出标题字数与首段摘要规范。",
  ].join("\n");

  // 1) 今日头条 5 条候选标题（2..30 字）
  const toutiaoAlts = suggestArticleAlternateTitles({
    title: mainTitle,
    summary: "结论先行导语加结构化对比表可显著提升搜索与推荐冷启动点击率。",
    markdown,
    maxCount: 5,
    minChars: 2,
    maxChars: 30,
  });
  assert.equal(toutiaoAlts.length, 5);
  assert.equal(new Set(toutiaoAlts).size, 5, "候选标题之间不得重复");
  for (const alt of toutiaoAlts) {
    assert.notEqual(alt, mainTitle, "候选标题不得与主标题相同");
    assert.doesNotMatch(alt, /[\r\n]/, "候选标题必须单行无换行");
    const len = [...alt].length;
    assert.ok(len >= 2 && len <= 30, `头条候选标题 "${alt}" 字数 ${len} 超出 [2, 30]`);
  }

  // 2) 百家号 1 条双标题候选（严格 8..30 字）
  const baijiahaoAlts = suggestArticleAlternateTitles({
    title: mainTitle,
    markdown,
    maxCount: 1,
    minChars: 8,
    maxChars: 30,
  });
  assert.equal(baijiahaoAlts.length, 1);
  const bjhLen = [...baijiahaoAlts[0]!].length;
  assert.ok(bjhLen >= 8 && bjhLen <= 30, `百家号候选标题 "${baijiahaoAlts[0]}" 字数 ${bjhLen} 超出 [8, 30]`);
  assert.notEqual(baijiahaoAlts[0], mainTitle);

  // 3) 确定性与极端边界（maxCount=0 或 minChars > maxChars 返回空数组）
  const repeatRun = suggestArticleAlternateTitles({
    title: mainTitle,
    markdown,
    maxCount: 5,
    minChars: 8,
    maxChars: 24,
  });
  assert.deepEqual(
    repeatRun,
    suggestArticleAlternateTitles({ title: mainTitle, markdown, maxCount: 5, minChars: 8, maxChars: 24 }),
  );
  for (const alt of repeatRun) {
    const len = [...alt].length;
    assert.ok(len >= 8 && len <= 24, `窄窗口候选标题 "${alt}" 字数 ${len} 超出 [8, 24]`);
  }
  assert.deepEqual(
    suggestArticleAlternateTitles({ title: mainTitle, markdown, maxCount: 0, minChars: 2, maxChars: 30 }),
    [],
  );
  assert.deepEqual(
    suggestArticleAlternateTitles({ title: mainTitle, markdown, maxCount: 3, minChars: 25, maxChars: 10 }),
    [],
  );
});

test("⑤ geo-search-article 内置技能包发现与 frontmatter 零 metadata 合规校验", async (t) => {
  const tmp = await mkdtemp(path.join(tmpdir(), "stage5-geo-skill-"));
  t.after(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  const skillPath = path.join(defaultSkillsRoot, "geo-search-article", "SKILL.md");
  const rawSkill = await readFile(skillPath, "utf8");
  const fmMatch = /^---\n([\s\S]*?)\n---\n/.exec(rawSkill);
  assert.ok(fmMatch, "SKILL.md 必须包含标准 YAML frontmatter");
  const fmKeys = fmMatch[1]!
    .split("\n")
    .filter(line => line.trim().length > 0)
    .map(line => line.split(":", 1)[0]!.trim());
  assert.deepEqual(fmKeys, ["name", "description"], "内置 SKILL.md frontmatter 严格仅允许 name 与 description");
  assert.doesNotMatch(fmMatch[1]!, /\bmetadata\b/);

  const packages = new SkillPackages(tmp, defaultSkillsRoot);
  await packages.initialize();
  const view = packages.read();
  const builtinPkg = view.packages.find(p => p.origin === "builtin");
  assert.ok(builtinPkg?.skillIds.includes("geo-search-article"), "builtin-skills 包应收录 geo-search-article");
  const geoSkill = view.skills.find(s => s.id === "geo-search-article");
  assert.ok(geoSkill, "SkillPackages 应成功发现 geo-search-article 内置技能");
  assert.match(geoSkill!.description, /GEO/);
});
