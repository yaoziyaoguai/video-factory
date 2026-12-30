import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildFrameApp } from "../src/server/agent/app.js";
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
import type {
  ImageSetContent,
  ImageSetItem,
  MediaContent,
  SocialPublishDispatch,
  SocialPublishTicketDispatchResponse,
  SocialPublishView,
} from "../src/shared/agent/generated/contracts.js";
import {
  IMAGE_SET_DOMESTIC_PLATFORM_ORDER,
  IMAGE_SET_EXTENDED_DOMESTIC_PLATFORMS,
  IMAGE_SET_PRIMARY_DOMESTIC_PLATFORMS,
  platformsForModality,
} from "../src/shared/agent/social-publish-rules.js";

const UI_ORIGIN = "http://localhost:5173";

interface Stage3GalleryHarness {
  dataDir: string;
  runtime: AgentRuntime;
  app: FastifyInstance;
  db: AgentDatabase;
  blobs: ProductionBlobs;
  nowMs: () => number;
  advanceClockMs: (deltaMs: number) => void;
}

async function createStage3Harness(t: TestContext): Promise<Stage3GalleryHarness> {
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-stage3-gallery-"));
  let currentMs = Date.parse("2026-12-29T10:00:00.000Z");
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
          configurationRevisionId: "stage3-offline",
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
    nowMs: () => currentMs,
    advanceClockMs: (deltaMs: number) => {
      currentMs += deltaMs;
    },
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

const PNG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = PNG_CRC_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const t = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([t, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

/** 构造具有不同色彩像素的合法 PNG，确保每张图卡拥有唯一 SHA-256 digest。 */
function makeDistinctCardPng(seedByte: number, width = 36, height = 48): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // RGB
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const base = y * stride;
    raw[base] = 0;
    for (let x = 0; x < width; x++) {
      const px = base + 1 + x * 3;
      raw[px] = (seedByte * 19 + x) & 0xff;
      raw[px + 1] = (seedByte * 37 + y) & 0xff;
      raw[px + 2] = (seedByte * 73 + x + y) & 0xff;
    }
  }
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
}

function seedImageSetDeck(params: {
  db: AgentDatabase;
  blobs: ProductionBlobs;
  ownerId: string;
  conversationId: string;
  title: string;
  cardCount: number;
  captions?: readonly (string | null)[];
  nowIso: string;
}): {
  artifactId: string;
  revisionId: string;
  cardBuffers: Buffer[];
  blobIds: string[];
} {
  const { db, blobs, ownerId, conversationId, title, cardCount, captions, nowIso } = params;
  const artId = newAgentId("art");
  const revId = newAgentId("rev");
  const items: ImageSetItem[] = [];
  const cardBuffers: Buffer[] = [];
  const blobIds: string[] = [];

  for (let i = 0; i < cardCount; i++) {
    const buf = makeDistinctCardPng(i + 1);
    const blob = blobs.persist(ownerId, conversationId, buf, "image/png", null);
    cardBuffers.push(buf);
    blobIds.push(blob.id);
    items.push({
      itemId: `card_${String(i + 1).padStart(2, "0")}`,
      blobId: blob.id,
      mimeType: "image/png",
      width: 1080,
      height: 1440,
      caption: captions?.[i] !== undefined ? captions[i]! : `第 ${i + 1}/${cardCount} 页：多平台杂志图卡核心拆解`,
      sourceRevision: null,
    });
  }

  const content: ImageSetContent = {
    format: "image_set",
    aspectRatio: "3:4",
    items: [items[0]!, ...items.slice(1)],
  };
  const digest = digestOf(content);

  db.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'image', NULL, NULL, 0, ?, ?, ?)`,
  ).run(artId, conversationId, ownerId, title, nextSeq(db, "artifacts", conversationId), nowIso, nowIso);
  db.prepare(
    `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, request_id, run_id, digest, content_json, created_at, origin_kind)
     VALUES (?, ?, 1, NULL, NULL, NULL, ?, ?, ?, 'delivered')`,
  ).run(revId, artId, digest, canonicalJson(content), nowIso);
  db.prepare("UPDATE artifacts SET head_revision_id = ?, head_revision_number = 1 WHERE id = ?").run(revId, artId);

  const linkStmt = db.prepare("INSERT OR IGNORE INTO revision_blob_links(revision_id, blob_id) VALUES (?, ?)");
  for (const blobId of blobIds) {
    linkStmt.run(revId, blobId);
  }

  return { artifactId: artId, revisionId: revId, cardBuffers, blobIds };
}

test("1. Stage 3 12 张套图全矩阵分发：14 台默认草稿与推荐选图、禁止静默截断拦截、公众号小绿书 newspic 直推与永久素材缓存命中、微博 9 图 targetAssetKeys + #话题# 双井号及 CORS", async t => {
  const previousSecret = process.env.FRAME_CREDENTIAL_SECRET;
  process.env.FRAME_CREDENTIAL_SECRET = "stage3-gallery-secret-0123456789abcdef0123";
  t.after(() => {
    if (previousSecret === undefined) delete process.env.FRAME_CREDENTIAL_SECRET;
    else process.env.FRAME_CREDENTIAL_SECRET = previousSecret;
  });

  const h = await createStage3Harness(t);
  const owner = "owner-gallery-1";
  const conv = h.runtime.service.createConversation(owner, {
    commandId: "cmd-s3-conv-1",
    title: "杂志套图全网分发会话",
  }).conversation;
  const nowIso = new Date(h.nowMs()).toISOString();

  const deck = seedImageSetDeck({
    db: h.db,
    blobs: h.blobs,
    ownerId: owner,
    conversationId: conv.id,
    title: "个人创作者 3:4 杂志图卡自动化指南",
    cardCount: 12,
    nowIso,
  });

  // —— A) GET social-publish 视图：14 个 image_set 平台、主力 5 台启用、9 图平台预填首尾核心 9 张推荐下标 ——
  const view = h.runtime.service.getSocialPublishView(owner, deck.artifactId, deck.revisionId);
  assert.equal(view.draft.modality, "image_set");
  assert.equal(view.draft.mimeType, "image/png");
  assert.equal(view.draft.imageItems?.length, 12);
  assert.deepEqual(platformsForModality("image_set"), IMAGE_SET_DOMESTIC_PLATFORM_ORDER);
  assert.deepEqual(
    view.draft.platforms.map(p => p.platform),
    [...IMAGE_SET_DOMESTIC_PLATFORM_ORDER],
  );
  assert.deepEqual(
    view.draft.platforms.filter(p => p.enabled).map(p => p.platform),
    [...IMAGE_SET_PRIMARY_DOMESTIC_PLATFORMS],
  );
  assert.deepEqual(
    view.draft.platforms.filter(p => !p.enabled).map(p => p.platform),
    [...IMAGE_SET_EXTENDED_DOMESTIC_PLATFORMS],
  );

  // 小红书(18)、公众号小绿书(20)、抖音图文(35) 可完整容纳 12 张，不截断；视频号(9) 与微博(9) 预填 9 张推荐下标
  assert.equal(view.draft.platforms.find(p => p.platform === "xiaohongshu")!.selectedImageIndices, undefined);
  assert.equal(view.draft.platforms.find(p => p.platform === "wechat_mp")!.selectedImageIndices, undefined);
  assert.deepEqual(
    view.draft.platforms.find(p => p.platform === "weibo")!.selectedImageIndices,
    [0, 1, 2, 3, 4, 5, 6, 7, 11],
  );

  // —— B) 严禁静默截断：显式清空微博 selectedImageIndices 并在 12 张套图上启用 9 图微博投递，必须返回 400 ——
  const missingWeiboSelection = view.draft.platforms.map(p => {
    if (p.platform === "weibo") {
      const copy = { ...p, enabled: true };
      delete copy.selectedImageIndices;
      return copy;
    }
    return { ...p, enabled: false };
  });
  const unpickedRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${deck.artifactId}/revisions/${deck.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-s3-unpicked-weibo",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: missingWeiboSelection,
    },
  });
  assert.equal(unpickedRes.statusCode, 400);
  assert.match((unpickedRes.json() as { message: string }).message, /最多支持 9 张图片.*不会静默截断/);

  // —— C) 配置公众号连接 + Mock 微信官方 API（验证小绿书 article_type='newspic' 与永久素材缓存命中） ——
  await h.app.inject({
    method: "PUT",
    url: "/api/agent/v1/social-publish/connections/wechat-mp",
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-s3-wx-cfg",
      appId: "wx9876543210abcdef",
      appSecret: "wxsecret_stage3_0123456789abcdef",
      defaultAuthor: "Jinkun",
    },
  });

  const wxCalls = {
    token: 0,
    addMaterial: 0,
    draftAdd: 0,
    lastDraftBodies: [] as Array<Record<string, unknown>>,
  };
  h.runtime.service.setWechatMpTransportForTests({
    fetchImpl: async (inputUrl, init) => {
      const urlStr = typeof inputUrl === "string" ? inputUrl : inputUrl instanceof URL ? inputUrl.href : inputUrl.url;
      if (urlStr.includes("/cgi-bin/token")) {
        wxCalls.token += 1;
        return new Response(JSON.stringify({ access_token: "WX_S3_TOKEN_MOCK", expires_in: 7200 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (urlStr.includes("/cgi-bin/material/add_material")) {
        wxCalls.addMaterial += 1;
        return new Response(
          JSON.stringify({
            media_id: `wx_perm_img_${wxCalls.addMaterial}`,
            url: `https://mmbiz.qpic.cn/mmbiz_png/perm_${wxCalls.addMaterial}/0`,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (urlStr.includes("/cgi-bin/draft/add")) {
        wxCalls.draftAdd += 1;
        wxCalls.lastDraftBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(JSON.stringify({ media_id: `wx_newspic_draft_${wxCalls.draftAdd}` }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ errcode: 404, errmsg: "not found" }), { status: 404 });
    },
  });

  // 同时勾选：小红书（12 张全量）+ 微信公众号小绿书（12 张服务端直推）+ 新浪微博（自定义勾选 9 张 [0,2,3,4,5,6,8,10,11]）+ B站动态（12 张 #话题#）
  const customWeiboIndices = [0, 2, 3, 4, 5, 6, 8, 10, 11];
  const dispatchPlatforms = view.draft.platforms.map(p => {
    if (p.platform === "weibo") {
      return { ...p, enabled: true, selectedImageIndices: customWeiboIndices };
    }
    return {
      ...p,
      enabled: p.platform === "xiaohongshu" || p.platform === "wechat_mp" || p.platform === "bilibili",
    };
  });

  const dispRes1 = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${deck.artifactId}/revisions/${deck.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-s3-dispatch-1",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: dispatchPlatforms,
    },
  });
  assert.equal(dispRes1.statusCode, 200);
  const disp1 = dispRes1.json() as SocialPublishDispatch;
  assert.equal(disp1.modality, "image_set");
  assert.equal(disp1.videoUrl, "");
  assert.equal(disp1.assets?.length, 12);

  // 验证微信小绿书 newspic 载荷与首次 12 张永久素材上传
  assert.equal(wxCalls.token, 1);
  assert.equal(wxCalls.addMaterial, 12);
  assert.equal(wxCalls.draftAdd, 1);
  const newspicArticle = ((wxCalls.lastDraftBodies[0]!.articles as Array<Record<string, unknown>>)[0])!;
  assert.equal(newspicArticle.article_type, "newspic");
  const pushedImageList = (newspicArticle.image_info as { image_list: Array<{ image_media_id: string }> }).image_list;
  assert.equal(pushedImageList.length, 12);
  assert.equal(pushedImageList[0]!.image_media_id, "wx_perm_img_1");
  assert.equal(pushedImageList[11]!.image_media_id, "wx_perm_img_12");

  const wxTarget = disp1.targets.find(t => t.platform === "wechat_mp")!;
  assert.equal(wxTarget.channel, "server_api");
  assert.equal(wxTarget.status, "prefilled");
  assert.equal(wxTarget.externalDraftId, "wx_newspic_draft_1");
  assert.equal(wxTarget.targetAssetKeys, undefined);

  const xhsTarget = disp1.targets.find(t => t.platform === "xiaohongshu")!;
  assert.equal(xhsTarget.channel, "browser_extension");
  assert.equal(xhsTarget.doubleHashTag, undefined);
  assert.deepEqual(
    xhsTarget.targetAssetKeys,
    Array.from({ length: 12 }, (_, i) => `image:${i}`),
  );

  const biliTarget = disp1.targets.find(t => t.platform === "bilibili")!;
  assert.equal(biliTarget.creatorUploadUrl, "https://t.bilibili.com");
  assert.equal(biliTarget.doubleHashTag, true);
  assert.equal(biliTarget.bilibiliTid, null);

  const weiboTarget = disp1.targets.find(t => t.platform === "weibo")!;
  assert.equal(weiboTarget.creatorUploadUrl, "https://weibo.com");
  assert.equal(weiboTarget.doubleHashTag, true);
  assert.deepEqual(
    weiboTarget.targetAssetKeys,
    customWeiboIndices.map(idx => `image:${idx}`),
  );

  // 再次推送同一套图到微信公众号：12 张永久图片必须 100% 命中 wechat_mp_media_cache，零重复 add_material 上传！
  const dispRes2 = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${deck.artifactId}/revisions/${deck.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-s3-dispatch-2-cache-hit",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: view.draft.platforms.map(p => ({ ...p, enabled: p.platform === "wechat_mp" })),
    },
  });
  assert.equal(dispRes2.statusCode, 200);
  assert.equal(wxCalls.addMaterial, 12, "wechat_mp_media_cache must prevent re-uploading permanent images");
  assert.equal(wxCalls.draftAdd, 2);

  // 验证 dispatchTicket 权威回源与新增创作者域名（weibo.com / d.weibo.com / t.bilibili.com）CORS 放行
  const lookupRes = await h.app.inject({
    method: "GET",
    url: disp1.dispatchTicketUrl!,
    headers: { origin: "chrome-extension://abcdefghijklmnop" },
  });
  assert.equal(lookupRes.statusCode, 200);
  assert.deepEqual((lookupRes.json() as SocialPublishTicketDispatchResponse).dispatch, disp1);

  const firstImageAsset = disp1.assets![0]!;
  for (const creatorOrigin of ["https://weibo.com", "https://d.weibo.com", "https://t.bilibili.com", "https://www.zhihu.com"]) {
    const preflight = await h.app.inject({
      method: "OPTIONS",
      url: firstImageAsset.url,
      headers: {
        origin: creatorOrigin,
        "access-control-request-method": "GET",
      },
    });
    assert.equal(preflight.statusCode, 204, `CORS preflight failed for ${creatorOrigin}`);
    assert.equal(preflight.headers["access-control-allow-origin"], creatorOrigin);
  }

  const assetGet = await h.app.inject({
    method: "GET",
    url: firstImageAsset.url,
    headers: { origin: "https://weibo.com" },
  });
  assert.equal(assetGet.statusCode, 200);
  assert.equal(assetGet.headers["content-type"], "image/png");
  assert.deepEqual(assetGet.rawPayload, deck.cardBuffers[0]);
});

test("2. 单张 image/* 笔记兼容、企鹅号组图 >=3 张与逐图 5-200 字图注硬校验、/images.zip 无损打包下载与越权拦截", async t => {
  const h = await createStage3Harness(t);
  const owner = "owner-gallery-2";
  const stranger = "owner-stranger-2";
  const conv = h.runtime.service.createConversation(owner, {
    commandId: "cmd-s3-conv-2",
    title: "单图笔记与企鹅号组图校验",
  }).conversation;
  const nowIso = new Date(h.nowMs()).toISOString();

  // —— A) 单张 image/png MediaContent 自动归一化为 1 项 image_set ——
  const singlePng = makeDistinctCardPng(99, 64, 64);
  const singleBlob = h.blobs.persist(owner, conv.id, singlePng, "image/png", null);
  const singleArtId = newAgentId("art");
  const singleRevId = newAgentId("rev");
  const singleMedia: MediaContent = {
    format: "media",
    blobId: singleBlob.id,
    mimeType: "image/png",
    durationMs: null,
  };
  h.db
    .prepare(
      `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'image', NULL, NULL, 0, ?, ?, ?)`,
    )
    .run(singleArtId, conv.id, owner, "独立 AI 海报单图笔记", nextSeq(h.db, "artifacts", conv.id), nowIso, nowIso);
  h.db
    .prepare(
      `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, request_id, run_id, digest, content_json, created_at, origin_kind)
       VALUES (?, ?, 1, NULL, NULL, NULL, ?, ?, ?, 'production_output')`,
    )
    .run(singleRevId, singleArtId, digestOf(singleMedia), canonicalJson(singleMedia), nowIso);
  h.db
    .prepare("UPDATE artifacts SET head_revision_id = ?, head_revision_number = 1 WHERE id = ?")
    .run(singleRevId, singleArtId);

  const singleView = h.runtime.service.getSocialPublishView(owner, singleArtId, singleRevId);
  assert.equal(singleView.draft.modality, "image_set");
  assert.equal(singleView.draft.imageItems?.length, 1);
  assert.equal(singleView.draft.width, 64);
  assert.equal(singleView.draft.height, 64);

  // 单张图可正常发小红书 / 微博
  const singleOkRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${singleArtId}/revisions/${singleRevId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-s3-single-xhs-weibo",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: singleView.draft.platforms.map(p => ({
        ...p,
        enabled: p.platform === "xiaohongshu" || p.platform === "weibo",
      })),
    },
  });
  assert.equal(singleOkRes.statusCode, 200);

  // 单张图启用企鹅号组图（要求 >= 3 张）或大鱼号图集（要求 >= 2 张）必须被 400 拦截
  const singlePenguinFail = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${singleArtId}/revisions/${singleRevId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-s3-single-penguin-fail",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: singleView.draft.platforms.map(p => ({
        ...p,
        enabled: p.platform === "penguin",
      })),
    },
  });
  assert.equal(singlePenguinFail.statusCode, 400);
  assert.match((singlePenguinFail.json() as { message: string }).message, /企鹅号至少需要 3 张图片/);

  // —— B) 3 张套图企鹅号逐图图注校验：某张 < 5 字报 400，补齐 5-200 字后通过并透传到 asset.caption ——
  const deck3 = seedImageSetDeck({
    db: h.db,
    blobs: h.blobs,
    ownerId: owner,
    conversationId: conv.id,
    title: "三页极简技术架构卡片",
    cardCount: 3,
    nowIso,
  });
  const view3 = h.runtime.service.getSocialPublishView(owner, deck3.artifactId, deck3.revisionId);

  const shortCaptionPlatforms = view3.draft.platforms.map(p =>
    p.platform === "penguin"
      ? {
          ...p,
          enabled: true,
          imageCaptions: ["合格的第一页图注说明", "太短", "合格的第三页图注说明"],
        }
      : { ...p, enabled: false },
  );
  const shortCapRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${deck3.artifactId}/revisions/${deck3.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-s3-penguin-short-cap",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: shortCaptionPlatforms,
    },
  });
  assert.equal(shortCapRes.statusCode, 400);
  assert.match((shortCapRes.json() as { message: string }).message, /5–200 字图注/);

  const validCaptionPlatforms = view3.draft.platforms.map(p =>
    p.platform === "penguin"
      ? {
          ...p,
          enabled: true,
          imageCaptions: [
            "自定义第 1 页企鹅号图注：整体架构总览",
            "自定义第 2 页企鹅号图注：核心数据流转",
            "自定义第 3 页企鹅号图注：性能与安全边界",
          ],
        }
      : { ...p, enabled: false },
  );
  const okPenguinRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${deck3.artifactId}/revisions/${deck3.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-s3-penguin-ok-cap",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: validCaptionPlatforms,
    },
  });
  assert.equal(okPenguinRes.statusCode, 200);
  const okPenguinDisp = okPenguinRes.json() as SocialPublishDispatch;
  assert.equal(okPenguinDisp.assets![1]!.caption, "自定义第 2 页企鹅号图注：核心数据流转");

  // —— C) GET /artifacts/:artifactId/revisions/:revisionId/images.zip 无损打包下载与跨账号 404 隔离 ——
  const zipRes = await h.app.inject({
    method: "GET",
    url: `/api/agent/v1/artifacts/${deck3.artifactId}/revisions/${deck3.revisionId}/images.zip`,
    headers: { "x-test-owner": owner },
  });
  assert.equal(zipRes.statusCode, 200);
  assert.equal(zipRes.headers["content-type"], "application/zip");
  assert.match(String(zipRes.headers["content-disposition"]), /^attachment;/);
  assert.match(String(zipRes.headers["content-disposition"]), /\.zip/);
  assert.equal(zipRes.rawPayload.subarray(0, 4).toString("binary"), "PK\x03\x04");
  for (const expectedName of ["01.png", "02.png", "03.png", "captions.json", "README.txt"]) {
    assert.ok(
      zipRes.rawPayload.includes(Buffer.from(expectedName, "utf8")),
      `ZIP archive missing entry ${expectedName}`,
    );
  }
  // STORE 无损打包：每张原始 PNG 字节完整存在于 ZIP 载荷中
  for (let i = 0; i < 3; i++) {
    assert.ok(zipRes.rawPayload.includes(deck3.cardBuffers[i]!), `card #${i + 1} lossless bytes missing in ZIP`);
  }

  const crossOwnerZip = await h.app.inject({
    method: "GET",
    url: `/api/agent/v1/artifacts/${deck3.artifactId}/revisions/${deck3.revisionId}/images.zip`,
    headers: { "x-test-owner": stranger },
  });
  assert.equal(crossOwnerZip.statusCode, 404);

  // —— D) video 模态启用新浪微博（weibo）投递：校验 target.doubleHashTag === true 与 channel === 'browser_extension' ——
  const fakeMp4Bytes = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");
  const videoBlob = h.blobs.persist(owner, conv.id, fakeMp4Bytes, "video/mp4", 3000);
  const videoArtId = newAgentId("art");
  const videoRevId = newAgentId("rev");
  const videoMedia: MediaContent = {
    format: "media",
    blobId: videoBlob.id,
    mimeType: "video/mp4",
    durationMs: 3000,
  };
  h.db
    .prepare(
      `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'video', NULL, NULL, 0, ?, ?, ?)`,
    )
    .run(videoArtId, conv.id, owner, "微博高清视频双井号测试", nextSeq(h.db, "artifacts", conv.id), nowIso, nowIso);
  h.db
    .prepare(
      `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, request_id, run_id, digest, content_json, created_at, origin_kind)
       VALUES (?, ?, 1, NULL, NULL, NULL, ?, ?, ?, 'production_output')`,
    )
    .run(videoRevId, videoArtId, digestOf(videoMedia), canonicalJson(videoMedia), nowIso);
  h.db
    .prepare("UPDATE artifacts SET head_revision_id = ?, head_revision_number = 1 WHERE id = ?")
    .run(videoRevId, videoArtId);

  const videoView = h.runtime.service.getSocialPublishView(owner, videoArtId, videoRevId);
  const videoWeiboDispatchRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${videoArtId}/revisions/${videoRevId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-s3-video-weibo-double-hash",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: videoView.draft.platforms.map(p => ({
        ...p,
        enabled: p.platform === "weibo" || p.platform === "douyin",
      })),
    },
  });
  assert.equal(videoWeiboDispatchRes.statusCode, 200);
  const videoWeiboDispatch = videoWeiboDispatchRes.json() as SocialPublishDispatch;
  const weiboVideoTarget = videoWeiboDispatch.targets.find(t => t.platform === "weibo")!;
  const douyinVideoTarget = videoWeiboDispatch.targets.find(t => t.platform === "douyin")!;
  assert.equal(weiboVideoTarget.channel, "browser_extension");
  assert.equal(weiboVideoTarget.creatorUploadUrl, "https://weibo.com/upload/channel");
  assert.equal(weiboVideoTarget.doubleHashTag, true);
  assert.equal(douyinVideoTarget.doubleHashTag, undefined);
});
