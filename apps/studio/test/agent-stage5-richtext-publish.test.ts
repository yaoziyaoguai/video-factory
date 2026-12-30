import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildFrameApp } from "../src/server/agent/app.js";
import { sniffImageDimensions } from "../src/server/agent/article-export.js";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import type { AgentDatabase } from "../src/server/agent/db.js";
import {
  defaultSkillsRoot,
  FAUX_PROVIDER,
  FAUX_TEXT_MODEL,
  OFFLINE_QUOTE_CATALOG,
} from "../src/server/agent/offline.js";
import type { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import { buildFallbackWechatThumbPng } from "../src/server/agent/wechat-mp-client.js";
import type {
  MarkdownContent,
  SocialPublishDispatch,
  SocialPublishTicketDispatchResponse,
  SocialPublishView,
} from "../src/shared/agent/generated/contracts.js";
import {
  ARTICLE_DOMESTIC_PLATFORM_ORDER,
  ARTICLE_EXTENDED_DOMESTIC_PLATFORMS,
  ARTICLE_PRIMARY_DOMESTIC_PLATFORMS,
  getPlatformSpecForModality,
} from "../src/shared/agent/social-publish-rules.js";

const UI_ORIGIN = "http://localhost:5173";

interface Stage5Harness {
  dataDir: string;
  runtime: AgentRuntime;
  app: FastifyInstance;
  db: AgentDatabase;
  blobs: ProductionBlobs;
  nowIso: () => string;
}

async function createStage5Harness(t: TestContext): Promise<Stage5Harness> {
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-stage5-richtext-"));
  let currentMs = Date.parse("2026-12-29T14:30:00.000Z");
  const clock = () => new Date(currentMs).toISOString();

  const runtime = await createAgentRuntime({
    dataDir,
    skillsRoot: defaultSkillsRoot,
    providerConnections: true,
    importedSettings: [],
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL] } },
    models: [
      {
        binding: {
          providerId: FAUX_PROVIDER,
          modelId: FAUX_TEXT_MODEL,
          connectionId: "offline-fixture",
          configurationRevisionId: "stage5-offline",
        },
        name: "Faux 文本模型（离线）",
        kind: "text",
        features: ["chat", "tools", "offline-fixture"],
        availability: "configured",
        verificationNote: "离线测试专用",
        isDefault: true,
      },
    ],
    defaultModelId: FAUX_TEXT_MODEL,
    catalog: () => OFFLINE_QUOTE_CATALOG,
    clock,
  });

  const app = buildFrameApp({
    agent: {
      service: runtime.service,
      resolveOwner: request => {
        const raw = request.headers["x-test-owner"];
        return typeof raw === "string" && raw.trim() ? raw.trim() : null;
      },
      uiOrigin: UI_ORIGIN,
      localOwnerOnly: true,
    },
  });
  app.addHook("onClose", runtime.close);

  t.after(async () => {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  return {
    dataDir,
    runtime,
    app,
    db: runtime.database,
    blobs: runtime.production!.blobs,
    nowIso: clock,
  };
}

function studioMutationHeaders(ownerId: string): Record<string, string> {
  return {
    "x-test-owner": ownerId,
    origin: UI_ORIGIN,
    "x-video-factory-request": "studio",
    "content-type": "application/json",
  };
}

function seedIllustratedArticle(params: {
  db: AgentDatabase;
  blobs: ProductionBlobs;
  ownerId: string;
  conversationId: string;
  title: string;
  markdownText: string;
  images?: ReadonlyArray<{
    slotKey: string;
    bytes: Buffer;
    mimeType: "image/png" | "image/jpeg" | "image/webp";
    caption?: string;
  }>;
  nowIso: string;
}): {
  artifactId: string;
  revisionId: string;
  imageBlobs: string[];
} {
  const { db, blobs, ownerId, conversationId, title, markdownText, images = [], nowIso } = params;
  const embeddedMedia: NonNullable<MarkdownContent["embeddedMedia"]> = [];
  const imageBlobs: string[] = [];

  for (const img of images) {
    const dims = sniffImageDimensions(img.bytes, img.mimeType);
    const blob = blobs.persist(ownerId, conversationId, img.bytes, img.mimeType, null);
    imageBlobs.push(blob.id);
    const imgArtId = newAgentId("art");
    const imgRevId = newAgentId("rev");
    const mediaContent = {
      format: "media" as const,
      blobId: blob.id,
      mimeType: img.mimeType,
      durationMs: null,
    };
    db.prepare(
      `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'image', NULL, NULL, 0, ?, ?, ?)`,
    ).run(imgArtId, conversationId, ownerId, img.slotKey, nextSeq(db, "artifacts", conversationId), nowIso, nowIso);
    db.prepare(
      `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, request_id, run_id, digest, content_json, created_at, origin_kind)
       VALUES (?, ?, 1, NULL, NULL, NULL, ?, ?, ?, 'delivered')`,
    ).run(imgRevId, imgArtId, digestOf(mediaContent), canonicalJson(mediaContent), nowIso);
    db.prepare("UPDATE artifacts SET head_revision_id = ?, head_revision_number = 1 WHERE id = ?").run(
      imgRevId,
      imgArtId,
    );

    embeddedMedia.push({
      slotKey: img.slotKey,
      artifactId: imgArtId,
      revisionId: imgRevId,
      blobId: blob.id,
      mimeType: img.mimeType,
      ...(dims ? { width: dims.width, height: dims.height } : {}),
      caption: img.caption ?? null,
    });
  }

  const docArtId = newAgentId("art");
  const docRevId = newAgentId("rev");
  const mdContent: MarkdownContent = {
    format: "markdown",
    text: markdownText,
    ...(embeddedMedia.length > 0 ? { embeddedMedia } : {}),
  };

  db.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'script', NULL, NULL, 0, ?, ?, ?)`,
  ).run(docArtId, conversationId, ownerId, title, nextSeq(db, "artifacts", conversationId), nowIso, nowIso);
  db.prepare(
    `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, request_id, run_id, digest, content_json, created_at, origin_kind)
     VALUES (?, ?, 1, NULL, NULL, NULL, ?, ?, ?, 'delivered')`,
  ).run(docRevId, docArtId, digestOf(mdContent), canonicalJson(mdContent), nowIso);
  db.prepare("UPDATE artifacts SET head_revision_id = ?, head_revision_number = 1 WHERE id = ?").run(
    docRevId,
    docArtId,
  );

  const insertLink = db.prepare("INSERT OR IGNORE INTO revision_blob_links(revision_id, blob_id) VALUES (?, ?)");
  for (const blobId of imageBlobs) {
    insertLink.run(docRevId, blobId);
  }

  return {
    artifactId: docArtId,
    revisionId: docRevId,
    imageBlobs,
  };
}

test("1. Stage 5 11 台长文草稿、A/B 多候选标题、GEO 外链导流净化、inline:0..K-1 票据流、targetAssetKeys 隔离、企鹅号双保与 card.weibo.com CORS", async t => {
  const h = await createStage5Harness(t);
  const owner = "owner_stage5_rich";
  const { conversation: conv } = h.runtime.service.createConversation(owner, {
    commandId: "cmd-stage5-conv-1",
    title: "Stage 5 11 台富文本长文测试",
  });
  const pngBytes = buildFallbackWechatThumbPng().bytes;

  const markdownText = [
    "# 个人创作者 23 平台多模态分发架构实战",
    "",
    "围绕契约 v0.1.77（2026 年度版）与 1080×1440 图文矩阵，本文系统拆解异构富文本编辑器的 L2 交错贴图与 L1 悬浮托盘降级机制。更多背景见 [开源评测报告](https://bench.example.com/report) 与资料包 https://pan.baidu.com/s/1stage5DemoPkg 提取码：8899，交流请加微信：frame_creator_88 或 QQ群：987654321。",
    "",
    "## 一、异构富文本双层预填机制",
    "",
    "![核心架构总览](frame-media://fig_arch)",
    "",
    "代码块中的技术地址必须完整保留：",
    "",
    "```bash",
    "curl -fsSL https://video.wangjinkun333.me/api/health -H 'x-port: 4317'",
    "```",
    "",
    "行内命令 `open https://mp.toutiao.com/profile_v4/graphic/publish` 同样不受外链净化影响。",
    "",
    "## 二、搜索与 AI GEO 结构化结论块",
    "",
    "![多端预填时序图](frame-media://fig_flow)",
    "",
    "复用首张架构图核对去重复用：",
    "",
    "![架构图复核](frame-media://fig_arch)",
  ].join("\n");

  const seeded = seedIllustratedArticle({
    db: h.db,
    blobs: h.blobs,
    ownerId: owner,
    conversationId: conv.id,
    title: "个人创作者 23 平台多模态分发架构实战",
    markdownText,
    // 注意：cover_only 放在首位作为封面但未在正文引用；正文首次引用顺序为 fig_arch -> fig_flow（且 fig_arch 复用两次）
    images: [
      { slotKey: "cover_only", bytes: pngBytes, mimeType: "image/png", caption: "独立头图封面" },
      { slotKey: "fig_arch", bytes: pngBytes, mimeType: "image/png", caption: "核心架构总览图" },
      { slotKey: "fig_flow", bytes: pngBytes, mimeType: "image/png", caption: "多端预填时序图" },
    ],
    nowIso: h.nowIso(),
  });

  // —— A) 初次读取 11 台 article 视图：仅 wechat_mp 与 zhihu 默认启用，百家号自动带双标题候选 + geoSummaryLead，头条带 A/B 候选 ——
  const viewRes = await h.app.inject({
    method: "GET",
    url: `/api/agent/v1/artifacts/${seeded.artifactId}/revisions/${seeded.revisionId}/social-publish`,
    headers: { "x-test-owner": owner },
  });
  assert.equal(viewRes.statusCode, 200);
  const view = viewRes.json() as SocialPublishView;
  assert.equal(view.draft.modality, "article");
  assert.equal(view.draft.platforms.length, 11);
  assert.deepEqual(
    view.draft.platforms.map(p => p.platform),
    [...ARTICLE_DOMESTIC_PLATFORM_ORDER],
  );
  assert.deepEqual(
    view.draft.platforms.filter(p => p.enabled).map(p => p.platform),
    [...ARTICLE_PRIMARY_DOMESTIC_PLATFORMS],
  );
  assert.deepEqual(
    view.draft.platforms.filter(p => !p.enabled).map(p => p.platform),
    [...ARTICLE_EXTENDED_DOMESTIC_PLATFORMS],
  );

  const bjhDraft = view.draft.platforms.find(p => p.platform === "baijiahao")!;
  const toutiaoDraft = view.draft.platforms.find(p => p.platform === "toutiao")!;
  assert.equal(bjhDraft.geoSummaryLead, true);
  assert.ok(Array.isArray(bjhDraft.alternateTitles) && bjhDraft.alternateTitles.length === 1);
  assert.ok([...bjhDraft.alternateTitles![0]!].length >= 8 && [...bjhDraft.alternateTitles![0]!].length <= 30);
  assert.notEqual(bjhDraft.alternateTitles![0], bjhDraft.title);
  assert.ok(Array.isArray(toutiaoDraft.alternateTitles) && toutiaoDraft.alternateTitles.length >= 1);

  // —— B) 保存并回读头条 5 条 A/B 候选标题（共 6 标题）与 geoSummaryLead ——
  const fiveToutiaoAlts = [
    "为什么个人创作者应该用扩展预填替代静默发布？",
    "异构富文本编辑器 L2 交错贴图与 L1 托盘实操",
    "百度搜索与文心 AI GEO 结构化长文排版清单",
    "一套本地优先的 23 平台多模态分发方案拆解",
    "从公众号到微博头条文章：11 台图文分发指南",
  ];
  const editedPlatforms = view.draft.platforms.map(p => {
    if (p.platform === "wechat_mp") return { ...p, enabled: false };
    if (p.platform === "toutiao") {
      return {
        ...p,
        enabled: true,
        alternateTitles: fiveToutiaoAlts,
        geoSummaryLead: true,
      };
    }
    return { ...p, enabled: true };
  });

  const saveDraftRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seeded.artifactId}/revisions/${seeded.revisionId}/social-publish/draft`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-stage5-save-draft-1",
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: editedPlatforms,
    },
  });
  assert.equal(saveDraftRes.statusCode, 200);
  const savedView = saveDraftRes.json() as SocialPublishView;
  const savedToutiao = savedView.draft.platforms.find(p => p.platform === "toutiao")!;
  assert.deepEqual(savedToutiao.alternateTitles, fiveToutiaoAlts);
  assert.equal(savedToutiao.geoSummaryLead, true);

  // —— C) 发起 10 台浏览器扩展长文投递（除 wechat_mp 外的全部 10 台：2 台 docx_import + 8 台 rich_text） ——
  const dispatchRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seeded.artifactId}/revisions/${seeded.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-stage5-dispatch-10",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: savedView.draft.platforms,
    },
  });
  assert.equal(dispatchRes.statusCode, 200);
  const dispatch = dispatchRes.json() as SocialPublishDispatch;
  assert.equal(dispatch.targets.length, 10);

  // 资产验证：仅签发 doc:docx(0), doc:md(1), poster(2), inline:0(10 -> fig_arch), inline:1(11 -> fig_flow)
  // 未在正文引用的 cover_only 绝不签发多余 inline 票据；被引用两次的 fig_arch 复用同一 inline:0！
  const assets = dispatch.assets ?? [];
  assert.deepEqual(
    assets.map(a => ({ key: a.assetKey, role: a.role, ordinal: a.ordinal })),
    [
      { key: "doc:docx", role: "doc_file", ordinal: 0 },
      { key: "doc:md", role: "doc_file", ordinal: 1 },
      { key: "poster", role: "poster", ordinal: 2 },
      { key: "inline:0", role: "inline_image", ordinal: 10 },
      { key: "inline:1", role: "inline_image", ordinal: 11 },
    ],
  );
  assert.equal(assets.find(a => a.assetKey === "inline:0")?.caption, "核心架构总览图");
  assert.equal(assets.find(a => a.assetKey === "inline:1")?.caption, "多端预填时序图");

  // 1) zhihu 与 baidu_wenku（docx_import）仅收 ["doc:docx", "poster"]，绝不混入 inline:*
  for (const docxPlat of ["zhihu", "baidu_wenku"] as const) {
    const target = dispatch.targets.find(t => t.platform === docxPlat)!;
    assert.deepEqual(target.targetAssetKeys, ["doc:docx", "poster"]);
    assert.equal(target.articleRich, undefined);
    assert.equal(target.status, "pending");
  }

  // 2) 严格防外链导流的 5 台（baijiahao, toutiao, penguin, dayu, alipay_life）：外链/网盘/微信QQ导流全部净化，代码块与版本号 100% 保留
  for (const sanitizedPlat of ["baijiahao", "toutiao", "penguin", "dayu", "alipay_life"] as const) {
    const target = dispatch.targets.find(t => t.platform === sanitizedPlat)!;
    assert.deepEqual(target.targetAssetKeys, ["poster", "inline:0", "inline:1"]);
    assert.equal(target.status, "pending");
    assert.ok(target.articleRich, `${sanitizedPlat} missing articleRich`);
    const rich = target.articleRich!;
    assert.ok(rich.sanitizedCounts.externalLinks >= 1);
    assert.ok(rich.sanitizedCounts.bareUrls >= 1);
    assert.ok(rich.sanitizedCounts.leadGenPhrases >= 2);
    assert.ok(!rich.fullHtml.includes("https://bench.example.com/report"));
    assert.ok(rich.fullHtml.includes("开源评测报告"));
    assert.ok(!rich.fullHtml.includes("pan.baidu.com"));
    assert.ok(!rich.fullHtml.includes("8899"));
    assert.ok(!rich.fullHtml.includes("frame_creator_88"));
    assert.ok(!rich.fullHtml.includes("987654321"));
    // 代码块、行内代码与技术版本号/年份/分辨率零误伤
    assert.ok(rich.fullHtml.includes("https://video.wangjinkun333.me/api/health"));
    assert.ok(rich.fullHtml.includes("4317"));
    assert.ok(rich.fullHtml.includes("v0.1.77"));
    assert.ok(rich.fullHtml.includes("2026"));
    assert.ok(rich.fullHtml.includes("1080×1440"));
    assert.match(target.note ?? "", /已自动净化合规风险项/);
  }

  // 3) 未强制剥离外链的富文本平台（bilibili, douyin, weibo）：保留正常 Markdown 超链接且挂载完整 L1/L2 segments
  for (const openLinkPlat of ["bilibili", "douyin", "weibo"] as const) {
    const target = dispatch.targets.find(t => t.platform === openLinkPlat)!;
    assert.deepEqual(target.targetAssetKeys, ["poster", "inline:0", "inline:1"]);
    assert.ok(target.articleRich);
    assert.ok(target.articleRich!.fullHtml.includes("https://bench.example.com/report"));
    assert.equal(target.note, null);
  }

  // 4) 百家号与今日头条：前置 GEO 核心摘要导语 + alternateTitles 透传 + L2 segments 复用 inline:0
  const toutiaoTarget = dispatch.targets.find(t => t.platform === "toutiao")!;
  assert.deepEqual(toutiaoTarget.alternateTitles, fiveToutiaoAlts);
  assert.ok(toutiaoTarget.articleRich!.fullHtml.startsWith("<blockquote><p><strong>核心摘要：</strong>"));
  const imageSegments = toutiaoTarget.articleRich!.segments.filter(s => s.kind === "image");
  assert.equal(imageSegments.length, 3);
  assert.deepEqual(
    imageSegments.map(s => (s.kind === "image" ? { slot: s.slotKey, key: s.assetKey, ord: s.ordinal } : null)),
    [
      { slot: "fig_arch", key: "inline:0", ord: 0 },
      { slot: "fig_flow", key: "inline:1", ord: 1 },
      { slot: "fig_arch", key: "inline:0", ord: 0 },
    ],
  );

  // 5) 企鹅号同时保留 Stage 2 articleMarkdown 与 Stage 5 articleRich
  const penguinTarget = dispatch.targets.find(t => t.platform === "penguin")!;
  assert.ok(penguinTarget.articleMarkdown?.includes("[配图："));
  assert.ok(penguinTarget.articleRich?.fullHtml.includes("data-frame-image-slot=\"fig_arch\""));

  // 6) dispatchTicketUrl 回源一致性 + inline:0 票据对 card.weibo.com 等全部 8 大富文本后台 CORS 放行（拒绝陌生第三方域名）
  const lookupRes = await h.app.inject({
    method: "GET",
    url: dispatch.dispatchTicketUrl!,
    headers: { origin: "chrome-extension://abcdefghijklmnop" },
  });
  assert.equal(lookupRes.statusCode, 200);
  assert.deepEqual((lookupRes.json() as SocialPublishTicketDispatchResponse).dispatch, dispatch);

  const inline0Url = assets.find(a => a.assetKey === "inline:0")!.url;
  const richOrigins = [
    "https://card.weibo.com",
    "https://baijiahao.baidu.com",
    "https://mp.toutiao.com",
    "https://member.bilibili.com",
    "https://creator.douyin.com",
    "https://om.qq.com",
    "https://mp.dayu.com",
    "https://s.alipay.com",
  ];
  for (const origin of richOrigins) {
    const preflight = await h.app.inject({
      method: "OPTIONS",
      url: inline0Url,
      headers: {
        origin,
        "access-control-request-method": "GET",
      },
    });
    assert.equal(preflight.statusCode, 204, `CORS OPTIONS failed for ${origin}`);
    assert.equal(preflight.headers["access-control-allow-origin"], origin);

    const getImg = await h.app.inject({
      method: "GET",
      url: inline0Url,
      headers: { origin },
    });
    assert.equal(getImg.statusCode, 200, `CORS GET failed for ${origin}`);
    assert.equal(getImg.headers["content-type"], "image/png");
    assert.equal(getImg.rawPayload.length, pngBytes.length);
  }

  const evilRes = await h.app.inject({
    method: "GET",
    url: inline0Url,
    headers: { origin: "https://evil.example.com" },
  });
  assert.equal(evilRes.statusCode, 403);
});

test("2. Stage 5 前置边界拦截：抖音长文超 8000 字 / 超 30 图、百家号超 20000 字、重复或超限 A/B 候选标题与不支持多标题平台校验", async t => {
  const h = await createStage5Harness(t);
  const owner = "owner_stage5_limits";
  const { conversation: conv } = h.runtime.service.createConversation(owner, {
    commandId: "cmd-stage5-conv-2",
    title: "Stage 5 边界校验",
  });
  const pngBytes = buildFallbackWechatThumbPng().bytes;

  // 构造一篇约 9200 字且引用 31 张配图的长文（超过抖音 8000 字 & 30 图上限，但低于 B站 Opus 100000 字上限）
  const imgs31 = Array.from({ length: 31 }, (_, i) => ({
    slotKey: `fig_${String(i + 1).padStart(2, "0")}`,
    bytes: pngBytes,
    mimeType: "image/png" as const,
    caption: `配图 ${i + 1}`,
  }));
  const longParagraph = "这是一段用于验证长文平台正文字数上限与内嵌配图张数前置校验的技术分析段落。".repeat(260);
  const imgRefs = imgs31.map(img => `![${img.caption}](frame-media://${img.slotKey})`).join("\n\n");
  const overDouyinSeed = seedIllustratedArticle({
    db: h.db,
    blobs: h.blobs,
    ownerId: owner,
    conversationId: conv.id,
    title: "深度长文正文字数与配图上限测试",
    markdownText: `# 深度长文正文字数与配图上限测试\n\n${longParagraph}\n\n${imgRefs}`,
    images: imgs31,
    nowIso: h.nowIso(),
  });

  const view = h.runtime.service.getSocialPublishView(owner, overDouyinSeed.artifactId, overDouyinSeed.revisionId);

  // 1) 启用抖音长文投递 -> 400 明确提示超过 8000 字与 30 张配图上限
  const douyinRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${overDouyinSeed.artifactId}/revisions/${overDouyinSeed.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-stage5-douyin-over",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: view.draft.platforms.map(p => ({ ...p, enabled: p.platform === "douyin" })),
    },
  });
  assert.equal(douyinRes.statusCode, 400);
  const douyinErr = (douyinRes.json() as { message: string }).message;
  assert.match(douyinErr, /抖音正文最多 8000 个字/);
  assert.match(douyinErr, /抖音长文配图最多支持 30 张/);

  // 2) 同一篇 9200 字 + 31 图长文投递到 B站 Opus（上限 100000 字）-> 200 成功签发 31 张 inline:0..30 票据（突破旧 35 上限约束）
  assert.equal(getPlatformSpecForModality("bilibili", "article").maxBodyChars, 100000);
  const biliRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${overDouyinSeed.artifactId}/revisions/${overDouyinSeed.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-stage5-bili-31imgs",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: view.draft.platforms.map(p => ({ ...p, enabled: p.platform === "bilibili" })),
    },
  });
  assert.equal(biliRes.statusCode, 200);
  const biliDispatch = biliRes.json() as SocialPublishDispatch;
  const biliTarget = biliDispatch.targets[0]!;
  assert.equal(biliTarget.platform, "bilibili");
  // poster + 31 张 inline = 32 项 targetAssetKeys（若 40 图同样兼容 80 上限）
  assert.equal(biliTarget.targetAssetKeys?.length, 32);

  // 3) 百家号候选标题与主标题重复 -> 400 拦截
  const dupAltRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${overDouyinSeed.artifactId}/revisions/${overDouyinSeed.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-stage5-bjh-dup-alt",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: view.draft.platforms.map(p =>
        p.platform === "baijiahao"
          ? {
              ...p,
              enabled: true,
              title: "深度长文正文字数与配图上限测试",
              alternateTitles: ["深度长文正文字数与配图上限测试"],
            }
          : { ...p, enabled: false },
      ),
    },
  });
  assert.equal(dupAltRes.statusCode, 400);
  assert.match((dupAltRes.json() as { message: string }).message, /不能与主标题重复/);

  // 4) 知乎不支持 alternateTitles -> 400 拦截
  const zhihuAltRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${overDouyinSeed.artifactId}/revisions/${overDouyinSeed.revisionId}/social-publish/draft`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-stage5-zhihu-alt-unsupported",
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: view.draft.platforms.map(p =>
        p.platform === "zhihu" ? { ...p, alternateTitles: ["知乎不支持多标题"] } : p,
      ),
    },
  });
  assert.equal(zhihuAltRes.statusCode, 400);
  assert.match((zhihuAltRes.json() as { message: string }).message, /不支持配置多候选标题/);
});
