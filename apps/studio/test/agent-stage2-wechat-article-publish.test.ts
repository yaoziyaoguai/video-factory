import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { FastifyInstance } from "fastify";
import Database from "better-sqlite3";
import { buildFrameApp } from "../src/server/agent/app.js";
import { sniffImageDimensions } from "../src/server/agent/article-export.js";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { configureCredentialCipher, rotateCredentialSecret } from "../src/server/agent/credential-cipher.js";
import { MIGRATIONS, openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import {
  defaultSkillsRoot,
  FAUX_PROVIDER,
  FAUX_TEXT_MODEL,
  OFFLINE_QUOTE_CATALOG,
} from "../src/server/agent/offline.js";
import type { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import {
  buildFallbackWechatThumbPng,
  scrubWechatSecrets,
} from "../src/server/agent/wechat-mp-client.js";
import type {
  MarkdownContent,
  SocialPublishDispatch,
  SocialPublishTicketDispatchResponse,
  SocialPublishView,
  WechatMpConnectionView,
} from "../src/shared/agent/generated/contracts.js";
import {
  ARTICLE_DOMESTIC_PLATFORM_ORDER,
  platformsForModality,
} from "../src/shared/agent/social-publish-rules.js";

const UI_ORIGIN = "http://localhost:5173";

interface Stage2Harness {
  dataDir: string;
  runtime: AgentRuntime;
  app: FastifyInstance;
  db: AgentDatabase;
  blobs: ProductionBlobs;
  nowMs: () => number;
  advanceClockMs: (deltaMs: number) => void;
}

async function createStage2Harness(t: TestContext): Promise<Stage2Harness> {
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-stage2-article-"));
  let currentMs = Date.parse("2026-12-29T09:00:00.000Z");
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
          configurationRevisionId: "stage2-offline",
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

function seedIllustratedArticle(params: {
  db: AgentDatabase;
  blobs: ProductionBlobs;
  ownerId: string;
  conversationId: string;
  title: string;
  markdownText: string;
  images?: ReadonlyArray<{ slotKey: string; bytes: Buffer; mimeType: "image/png" | "image/jpeg" | "image/webp"; caption?: string }>;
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
    db.prepare("UPDATE artifacts SET head_revision_id = ?, head_revision_number = 1 WHERE id = ?").run(imgRevId, imgArtId);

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
  const mdDigest = digestOf(mdContent);

  db.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'script', NULL, NULL, 0, ?, ?, ?)`,
  ).run(docArtId, conversationId, ownerId, title, nextSeq(db, "artifacts", conversationId), nowIso, nowIso);
  db.prepare(
    `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, request_id, run_id, digest, content_json, created_at, origin_kind)
     VALUES (?, ?, 1, NULL, NULL, NULL, ?, ?, ?, 'delivered')`,
  ).run(docRevId, docArtId, mdDigest, canonicalJson(mdContent), nowIso);
  db.prepare("UPDATE artifacts SET head_revision_id = ?, head_revision_number = 1 WHERE id = ?").run(docRevId, docArtId);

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

test("1. Migration v49->v50 表重建与主密钥轮换：revision_blob_links 复合主键支持多图关联、存量行零丢失、wechat_mp_connections 密文轮换", async t => {
  const secretA = "stage2-mig-secret-alpha-0123456789abcdef0123";
  const secretB = "stage2-mig-secret-bravo-fedcba98765432109876";
  const previousSecret = process.env.FRAME_CREDENTIAL_SECRET;
  process.env.FRAME_CREDENTIAL_SECRET = secretA;
  t.after(() => {
    if (previousSecret === undefined) delete process.env.FRAME_CREDENTIAL_SECRET;
    else process.env.FRAME_CREDENTIAL_SECRET = previousSecret;
  });

  const migDir = await mkdtemp(path.join(tmpdir(), "frame-mig-v50-"));
  t.after(async () => {
    await rm(migDir, { recursive: true, force: true });
  });

  // 1) 构造停在 v49 的真实历史库，向旧单列主键 revision_blob_links 插入 1 条记录后升级至 v50
  const preDb = new Database(path.join(migDir, "agent.db"));
  preDb.pragma("journal_mode = WAL");
  preDb.pragma("foreign_keys = ON");
  preDb.exec("CREATE TABLE agent_schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  for (const mig of MIGRATIONS) {
    if (mig.version > 49) break;
    if (mig.foreignKeys === "off") preDb.pragma("foreign_keys = OFF");
    preDb.transaction(() => {
      for (const sql of mig.statements) preDb.exec(sql);
      mig.data?.(preDb);
      preDb.prepare("INSERT INTO agent_schema_migrations(version, applied_at) VALUES (?, ?)").run(
        mig.version,
        "2026-12-29T00:00:00.000Z",
      );
    }).immediate();
    if (mig.foreignKeys === "off") preDb.pragma("foreign_keys = ON");
  }
  configureCredentialCipher(preDb, secretA);

  preDb.prepare(
    `INSERT INTO conversations(id, owner_id, title, revision, created_seq, epoch, pi_session_id, created_at, updated_at)
     VALUES ('conv-v49', 'owner-v49', '旧库会话', 1, 1, 0, 'pi-v49', '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z')`,
  ).run();
  preDb.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES ('art-v49', 'conv-v49', 'owner-v49', '旧库长文', 'script', NULL, 'rev-v49', 1, 1, '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z')`,
  ).run();
  preDb.prepare(
    `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, request_id, run_id, digest, content_json, created_at, origin_kind)
     VALUES ('rev-v49', 'art-v49', 1, NULL, NULL, NULL, 'sha256:aa', '{"format":"markdown","text":"hello"}', '2026-12-29T00:00:00.000Z', 'delivered')`,
  ).run();
  for (const bId of ["blob-1", "blob-2", "blob-3"]) {
    preDb.prepare(
      `INSERT INTO production_blobs(id, owner_id, conversation_id, digest, mime_type, size_bytes, duration_ms, created_at)
       VALUES (?, 'owner-v49', 'conv-v49', ?, 'image/png', 512, NULL, '2026-12-29T00:00:00.000Z')`,
    ).run(bId, `digest-${bId}`);
  }
  preDb.prepare("INSERT INTO revision_blob_links(revision_id, blob_id) VALUES ('rev-v49', 'blob-1')").run();
  preDb.close();

  const upgraded = openAgentDatabase(migDir);
  try {
    assert.equal(
      upgraded.prepare("SELECT COUNT(*) FROM agent_schema_migrations WHERE version = 50").pluck().get(),
      1,
    );
    // 同一 revision_id 现可绑定多个不同的 blob_id，且原有 blob-1 完整保留
    upgraded.prepare("INSERT INTO revision_blob_links(revision_id, blob_id) VALUES ('rev-v49', 'blob-2')").run();
    upgraded.prepare("INSERT INTO revision_blob_links(revision_id, blob_id) VALUES ('rev-v49', 'blob-3')").run();
    const linkedBlobs = upgraded
      .prepare("SELECT blob_id FROM revision_blob_links WHERE revision_id = 'rev-v49' ORDER BY blob_id ASC")
      .pluck()
      .all() as string[];
    assert.deepEqual(linkedBlobs, ["blob-1", "blob-2", "blob-3"]);

    const hasBlobIdx = upgraded
      .prepare("SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_revision_blob_links_blob'")
      .pluck()
      .get();
    assert.equal(hasBlobIdx, 1);

    // 写入加密公众号 AppSecret 并执行主密钥轮换，确认密文更新且解密结果一致
    const plainSecret = ["wx", "secret", "9876543210abcdef"].join("_");
    const sealedA = upgraded.prepare("SELECT frame_seal(?)").pluck().get(plainSecret) as string;
    assert.ok(sealedA.startsWith("enc:v1:"));
    assert.ok(!sealedA.includes(plainSecret));
    upgraded
      .prepare(
        `INSERT INTO wechat_mp_connections(owner_id, app_id, app_secret_sealed, default_author, updated_at)
         VALUES ('owner-v49', 'wx112233445566', ?, '作者甲', '2026-12-29T01:00:00.000Z')`,
      )
      .run(sealedA);

    rotateCredentialSecret(upgraded, secretA, secretB);

    const sealedB = upgraded
      .prepare("SELECT app_secret_sealed FROM wechat_mp_connections WHERE owner_id = 'owner-v49'")
      .pluck()
      .get() as string;
    assert.ok(sealedB.startsWith("enc:v1:"));
    assert.notEqual(sealedB, sealedA);
    assert.ok(!sealedB.includes(plainSecret));
    const openedAfterRotate = upgraded.prepare("SELECT frame_open(?)").pluck().get(sealedB) as string;
    assert.equal(openedAfterRotate, plainSecret);
  } finally {
    upgraded.close();
  }
});

test("2. 微信公众号连接管理（GET/PUT/DELETE）：AppSecret 只写不回读、留空改作者、跨账号隔离与幂等冲突 409", async t => {
  const previousSecret = process.env.FRAME_CREDENTIAL_SECRET;
  process.env.FRAME_CREDENTIAL_SECRET = "stage2-conn-secret-0123456789abcdef01234567";
  t.after(() => {
    if (previousSecret === undefined) delete process.env.FRAME_CREDENTIAL_SECRET;
    else process.env.FRAME_CREDENTIAL_SECRET = previousSecret;
  });

  const h = await createStage2Harness(t);
  h.runtime.service.setWechatMpTransportForTests({ egressIpHint: "47.100.88.99" });

  const ownerA = "creator-alpha";
  const ownerB = "creator-bravo";

  // 1) 初始未配置状态
  const initRes = await h.app.inject({
    method: "GET",
    url: "/api/agent/v1/social-publish/connections/wechat-mp",
    headers: { "x-test-owner": ownerA },
  });
  assert.equal(initRes.statusCode, 200);
  assert.deepEqual(initRes.json(), {
    configured: false,
    appId: null,
    defaultAuthor: null,
    egressIpHint: "47.100.88.99",
    updatedAt: null,
  });

  // 2) 首次配置漏传 appSecret 被 400 拒绝
  const missingSecretRes = await h.app.inject({
    method: "PUT",
    url: "/api/agent/v1/social-publish/connections/wechat-mp",
    headers: studioMutationHeaders(ownerA),
    payload: {
      commandId: "cmd-wx-no-secret",
      appId: "wxabcdef1234567890",
      defaultAuthor: "阿坤",
    },
  });
  assert.equal(missingSecretRes.statusCode, 400);

  // 3) 首次合法保存：响应严禁包含 appSecret，库内加密存储
  const rawAppSecret = ["wxsec", "topsecret", "0123456789abcdef"].join("_");
  const savePayload = {
    commandId: "cmd-wx-save-1",
    appId: "wxabcdef1234567890",
    appSecret: rawAppSecret,
    defaultAuthor: "阿坤",
  };
  const saveRes = await h.app.inject({
    method: "PUT",
    url: "/api/agent/v1/social-publish/connections/wechat-mp",
    headers: studioMutationHeaders(ownerA),
    payload: savePayload,
  });
  assert.equal(saveRes.statusCode, 200);
  assert.ok(!saveRes.body.includes(rawAppSecret), "HTTP response must never echo appSecret");
  const savedView = saveRes.json() as WechatMpConnectionView & Record<string, unknown>;
  assert.equal(savedView.configured, true);
  assert.equal(savedView.appId, "wxabcdef1234567890");
  assert.equal(savedView.defaultAuthor, "阿坤");
  assert.equal(savedView.egressIpHint, "47.100.88.99");
  assert.equal("appSecret" in savedView, false);

  const dbSealed = h.db
    .prepare("SELECT app_secret_sealed FROM wechat_mp_connections WHERE owner_id = ?")
    .pluck()
    .get(ownerA) as string;
  assert.ok(dbSealed.startsWith("enc:v1:"));
  assert.ok(!dbSealed.includes(rawAppSecret));

  // 幂等重放与冲突 409
  const replayRes = await h.app.inject({
    method: "PUT",
    url: "/api/agent/v1/social-publish/connections/wechat-mp",
    headers: studioMutationHeaders(ownerA),
    payload: savePayload,
  });
  assert.equal(replayRes.statusCode, 200);
  assert.deepEqual(replayRes.json(), savedView);

  const conflictRes = await h.app.inject({
    method: "PUT",
    url: "/api/agent/v1/social-publish/connections/wechat-mp",
    headers: studioMutationHeaders(ownerA),
    payload: { ...savePayload, defaultAuthor: "另一个名字" },
  });
  assert.equal(conflictRes.statusCode, 409);

  // 4) 同 AppID 下不传 appSecret 仅修改 defaultAuthor 成功且保留原密文；更换 AppID 不传新 appSecret 则 400 拒绝
  const updateAuthorRes = await h.app.inject({
    method: "PUT",
    url: "/api/agent/v1/social-publish/connections/wechat-mp",
    headers: studioMutationHeaders(ownerA),
    payload: {
      commandId: "cmd-wx-update-author",
      appId: "wxabcdef1234567890",
      defaultAuthor: "新笔名",
    },
  });
  assert.equal(updateAuthorRes.statusCode, 200);
  assert.equal((updateAuthorRes.json() as WechatMpConnectionView).defaultAuthor, "新笔名");
  const openedStillMatches = h.db
    .prepare("SELECT frame_open(app_secret_sealed) FROM wechat_mp_connections WHERE owner_id = ?")
    .pluck()
    .get(ownerA) as string;
  assert.equal(openedStillMatches, rawAppSecret);

  const changeAppIdWithoutSecret = await h.app.inject({
    method: "PUT",
    url: "/api/agent/v1/social-publish/connections/wechat-mp",
    headers: studioMutationHeaders(ownerA),
    payload: {
      commandId: "cmd-wx-change-appid-no-sec",
      appId: "wx9999999999999999",
    },
  });
  assert.equal(changeAppIdWithoutSecret.statusCode, 400);

  // 5) 跨账号隔离：ownerB 读取仍为未配置
  const ownerBGet = await h.app.inject({
    method: "GET",
    url: "/api/agent/v1/social-publish/connections/wechat-mp",
    headers: { "x-test-owner": ownerB },
  });
  assert.equal(ownerBGet.statusCode, 200);
  assert.equal((ownerBGet.json() as WechatMpConnectionView).configured, false);

  // 6) DELETE 断开连接清理凭据
  const delRes = await h.app.inject({
    method: "DELETE",
    url: "/api/agent/v1/social-publish/connections/wechat-mp",
    headers: studioMutationHeaders(ownerA),
    payload: { commandId: "cmd-wx-delete-1" },
  });
  assert.equal(delRes.statusCode, 200);
  assert.equal((delRes.json() as WechatMpConnectionView).configured, false);
  assert.equal(
    h.db.prepare("SELECT COUNT(*) FROM wechat_mp_connections WHERE owner_id = ?").pluck().get(ownerA),
    0,
  );
});

test("3. 深度长文双通道分发与文档直下：Mock 微信 uploadimg/add_material 去重缓存、draft/add 外链剥离、无图 900×383 兜底封面、40164 IP 提示与凭据脱敏、知乎/文库 .docx /asset 票据流及 /document 三格式导出", async t => {
  const previousSecret = process.env.FRAME_CREDENTIAL_SECRET;
  process.env.FRAME_CREDENTIAL_SECRET = "stage2-push-secret-0123456789abcdef01234567";
  t.after(() => {
    if (previousSecret === undefined) delete process.env.FRAME_CREDENTIAL_SECRET;
    else process.env.FRAME_CREDENTIAL_SECRET = previousSecret;
  });

  // 核验内置 900×383 兜底封面 PNG 尺寸合法
  const fallbackCover = buildFallbackWechatThumbPng();
  assert.deepEqual(sniffImageDimensions(fallbackCover.bytes, "image/png"), { width: 900, height: 383 });

  const h = await createStage2Harness(t);
  const owner = "owner-article-flow";
  const otherOwner = "owner-stranger";
  const conv = h.runtime.service.createConversation(owner, {
    commandId: "cmd-s2-conv",
    title: "深度图文工作流会话",
  }).conversation;
  const nowIso = new Date(h.nowMs()).toISOString();

  // 使用合法 900×383 PNG 作为两张不同的会话内嵌配图（第二张追加 tEXt 辅助块前或改 1 像素使 digest 不同）
  const imgBytesA = fallbackCover.bytes;
  // 再构造一张真实合法 16×16 RGB PNG 作为第二张配图
  const imgBytesB = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFUlEQVR42mNk+M9QzwAEjDAGNzYAAIoaB/5r5L4zAAAAAElFTkSuQmCC",
    "base64",
  );
  assert.deepEqual(sniffImageDimensions(imgBytesB, "image/png"), { width: 16, height: 16 });

  const articleMarkdown = [
    "# 个人创作者多平台深度长文自动化实践",
    "",
    "本文将系统拆解如何通过官方草稿箱接口与离线 OpenXML 引擎完成一稿多投。",
    "",
    "![系统总览图](frame-media://fig_overview)",
    "",
    "完整源码参见 [GitHub 示例仓库](https://github.com/example/video-factory) 以及 [公众号往期文章](https://mp.weixin.qq.com/s/prev_article_001)。",
    "",
    "| 平台 | 通道 | 格式 |",
    "| --- | --- | --- |",
    "| 微信公众号 | 官方 API | 内联 HTML |",
    "| 知乎专栏 | 浏览器扩展 | .docx |",
    "",
    "![延迟对比图](frame-media://fig_benchmark)",
  ].join("\n");

  const articleSeed = seedIllustratedArticle({
    db: h.db,
    blobs: h.blobs,
    ownerId: owner,
    conversationId: conv.id,
    title: "个人创作者多平台深度长文自动化实践",
    markdownText: articleMarkdown,
    images: [
      { slotKey: "fig_overview", bytes: imgBytesA, mimeType: "image/png", caption: "图 1：多模态分发总览" },
      { slotKey: "fig_benchmark", bytes: imgBytesB, mimeType: "image/png", caption: "图 2：各通道耗时对比" },
    ],
    nowIso,
  });

  // —— A) GET social-publish 视图识别为 modality='article'，返回 4 个图文平台（公众号/知乎默认启用，企鹅号/文库默认关闭） ——
  const view = h.runtime.service.getSocialPublishView(owner, articleSeed.artifactId, articleSeed.revisionId);
  assert.equal(view.draft.modality, "article");
  assert.equal(view.draft.blobId, null);
  assert.equal(view.draft.mimeType, "text/markdown");
  assert.deepEqual(
    view.draft.platforms.map(p => p.platform),
    [...ARTICLE_DOMESTIC_PLATFORM_ORDER],
  );
  assert.deepEqual(platformsForModality("article"), ARTICLE_DOMESTIC_PLATFORM_ORDER);
  assert.deepEqual(
    view.draft.platforms.filter(p => p.enabled).map(p => p.platform),
    ["wechat_mp", "zhihu"],
  );

  // 未配置公众号连接时，启用 wechat_mp 发起投递必须被 400 拦截
  const unconfiguredRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${articleSeed.artifactId}/revisions/${articleSeed.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-dispatch-unconfigured-wx",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: view.draft.platforms,
    },
  });
  assert.equal(unconfiguredRes.statusCode, 400);
  assert.match((unconfiguredRes.json() as { message: string }).message, /尚未配置微信公众号连接/);

  // —— B) 配置公众号连接并注入离线确定性 Mock 微信 API ——
  const rawSecret = ["wxsecret", "mock", "abcdef0123456789"].join("_");
  const rawAccessToken = ["MOCK_WX_ACCESS_TOKEN", "9988776655"].join("_");
  await h.app.inject({
    method: "PUT",
    url: "/api/agent/v1/social-publish/connections/wechat-mp",
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-cfg-wx-1",
      appId: "wx1234567890abcdef",
      appSecret: rawSecret,
      defaultAuthor: "Jinkun",
    },
  });

  const apiCalls = {
    token: 0,
    uploadImg: 0,
    addMaterial: 0,
    draftAdd: 0,
    lastDraftBodies: [] as Array<Record<string, unknown>>,
    nextMode: "ok" as "ok" | "ip_40164" | "network_leak",
  };

  const mockWechatFetch: typeof fetch = async (inputUrl, init) => {
    const urlStr = typeof inputUrl === "string" ? inputUrl : inputUrl instanceof URL ? inputUrl.href : inputUrl.url;
    if (apiCalls.nextMode === "network_leak") {
      throw new Error(`connect ETIMEDOUT ${urlStr}`);
    }
    if (urlStr.includes("/cgi-bin/token")) {
      apiCalls.token += 1;
      if (apiCalls.nextMode === "ip_40164") {
        return new Response(
          JSON.stringify({
            errcode: 40164,
            errmsg: "invalid ip 47.100.66.77 ipv6 ::ffff:47.100.66.77, not in whitelist rid: 6789abcd",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ access_token: rawAccessToken, expires_in: 7200 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (urlStr.includes("/cgi-bin/media/uploadimg")) {
      apiCalls.uploadImg += 1;
      return new Response(
        JSON.stringify({ url: `https://mmbiz.qpic.cn/mmbiz_png/mock_inline_${apiCalls.uploadImg}/0?wx_fmt=png` }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (urlStr.includes("/cgi-bin/material/add_material")) {
      apiCalls.addMaterial += 1;
      return new Response(
        JSON.stringify({
          media_id: `wx_thumb_media_${apiCalls.addMaterial}`,
          url: `https://mmbiz.qpic.cn/mmbiz_png/mock_thumb_${apiCalls.addMaterial}/0`,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (urlStr.includes("/cgi-bin/draft/add")) {
      if (apiCalls.nextMode === "ip_40164") {
        return new Response(
          JSON.stringify({
            errcode: 40164,
            errmsg: "invalid ip 47.100.66.77 ipv6 ::ffff:47.100.66.77, not in whitelist rid: 6789abcd",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      apiCalls.draftAdd += 1;
      const parsedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      apiCalls.lastDraftBodies.push(parsedBody);
      return new Response(
        JSON.stringify({ media_id: `wx_draft_id_${apiCalls.draftAdd}` }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ errcode: 404, errmsg: "unknown endpoint" }), { status: 404 });
  };

  h.runtime.service.setWechatMpTransportForTests({ fetchImpl: mockWechatFetch });

  // —— C) 仅勾选微信公众号（免浏览器扩展直推草稿箱） ——
  const onlyWechatPlatforms = view.draft.platforms.map(p => ({
    ...p,
    enabled: p.platform === "wechat_mp",
  }));
  const wxOnlyRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${articleSeed.artifactId}/revisions/${articleSeed.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-dispatch-wx-only",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: onlyWechatPlatforms,
    },
  });
  assert.equal(wxOnlyRes.statusCode, 200);
  const wxOnlyDispatch = wxOnlyRes.json() as SocialPublishDispatch;
  assert.equal(wxOnlyDispatch.modality, "article");
  assert.equal(wxOnlyDispatch.videoUrl, "");
  assert.equal(wxOnlyDispatch.targets.length, 1);
  assert.equal(wxOnlyDispatch.targets[0].platform, "wechat_mp");
  assert.equal(wxOnlyDispatch.targets[0].channel, "server_api");
  assert.equal(wxOnlyDispatch.targets[0].status, "prefilled");
  assert.equal(wxOnlyDispatch.targets[0].externalDraftId, "wx_draft_id_1");
  assert.equal(wxOnlyDispatch.targets[0].posterUrl, "");

  assert.equal(apiCalls.token, 1);
  assert.equal(apiCalls.uploadImg, 2); // fig_overview + fig_benchmark
  assert.equal(apiCalls.addMaterial, 1); // 首张配图作封面永久素材
  assert.equal(apiCalls.draftAdd, 1);

  const pushedArticles = (apiCalls.lastDraftBodies[0]!.articles as Array<Record<string, unknown>>);
  const pushedArticle = pushedArticles[0]!;
  assert.equal(pushedArticle.article_type, "news");
  assert.equal(pushedArticle.author, "Jinkun");
  assert.equal(pushedArticle.thumb_media_id, "wx_thumb_media_1");
  const pushedHtml = String(pushedArticle.content);
  assert.ok(pushedHtml.includes("https://mmbiz.qpic.cn/mmbiz_png/mock_inline_1/0?wx_fmt=png"));
  assert.ok(pushedHtml.includes("https://mmbiz.qpic.cn/mmbiz_png/mock_inline_2/0?wx_fmt=png"));
  // 非微信外链已安全剥离，mp.weixin.qq.com 内部链接保留
  assert.ok(!pushedHtml.includes("https://github.com/example/video-factory"));
  assert.ok(pushedHtml.includes("GitHub 示例仓库"));
  assert.ok(pushedHtml.includes("https://mp.weixin.qq.com/s/prev_article_001"));
  assert.ok(!/<script|<style|<iframe/i.test(pushedHtml));

  // —— D) 混合四平台全量投递（公众号 + 知乎 + 企鹅号 + 百度文库）：验证图片与 access_token 缓存 100% 命中零重复上传，且签发 .docx/.md /asset 票据 ——
  const all4ArticlePlatforms = view.draft.platforms.map(p => ({ ...p, enabled: true }));
  const mixedRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${articleSeed.artifactId}/revisions/${articleSeed.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-dispatch-article-all4",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: all4ArticlePlatforms,
    },
  });
  assert.equal(mixedRes.statusCode, 200);
  const mixedDispatch = mixedRes.json() as SocialPublishDispatch;
  // access_token、两张正文配图、封面永久素材全部命中缓存，不重复请求微信上传！
  assert.equal(apiCalls.token, 1, "access_token memory cache must hit");
  assert.equal(apiCalls.uploadImg, 2, "wechat_mp_media_cache inline_img must hit without re-uploading");
  assert.equal(apiCalls.addMaterial, 1, "wechat_mp_media_cache thumb must hit without re-uploading");
  assert.equal(apiCalls.draftAdd, 2);

  assert.equal(mixedDispatch.targets.length, ARTICLE_DOMESTIC_PLATFORM_ORDER.length);
  assert.equal(mixedDispatch.targets.find(t => t.platform === "wechat_mp")?.status, "prefilled");
  assert.equal(mixedDispatch.targets.find(t => t.platform === "wechat_mp")?.externalDraftId, "wx_draft_id_2");
  for (const extPlat of ["zhihu", "penguin", "baidu_wenku"] as const) {
    const target = mixedDispatch.targets.find(t => t.platform === extPlat)!;
    assert.equal(target.channel, "browser_extension");
    assert.equal(target.status, "pending");
  }
  const penguinTarget = mixedDispatch.targets.find(t => t.platform === "penguin")!;
  assert.ok(penguinTarget.articleMarkdown?.includes("个人创作者多平台深度长文自动化实践"));
  assert.ok(penguinTarget.articleMarkdown?.includes("[配图："));
  assert.equal(mixedDispatch.targets.find(t => t.platform === "zhihu")?.articleMarkdown, undefined);

  // 校验 dispatchTicketUrl 权威回源与 .docx / .md / poster 三个 /asset 票据流及知乎/文库 CORS
  assert.ok(mixedDispatch.dispatchTicketUrl);
  const dispatchLookup = await h.app.inject({
    method: "GET",
    url: mixedDispatch.dispatchTicketUrl!,
    headers: { origin: "chrome-extension://abcdefghijklmnop" },
  });
  assert.equal(dispatchLookup.statusCode, 200);
  assert.deepEqual((dispatchLookup.json() as SocialPublishTicketDispatchResponse).dispatch, mixedDispatch);

  const docxAsset = mixedDispatch.assets!.find(a => a.assetKey === "doc:docx")!;
  const mdAsset = mixedDispatch.assets!.find(a => a.assetKey === "doc:md")!;
  const coverAsset = mixedDispatch.assets!.find(a => a.assetKey === "poster")!;
  assert.ok(docxAsset && mdAsset && coverAsset);

  for (const origin of ["https://zhuanlan.zhihu.com", "https://www.zhihu.com", "https://wenku.baidu.com", "https://cp.baidu.com"]) {
    const optRes = await h.app.inject({
      method: "OPTIONS",
      url: docxAsset.url,
      headers: {
        origin,
        "access-control-request-method": "GET",
      },
    });
    assert.equal(optRes.statusCode, 204, `CORS preflight failed for ${origin}`);
    assert.equal(optRes.headers["access-control-allow-origin"], origin);
  }

  const docxStreamRes = await h.app.inject({
    method: "GET",
    url: docxAsset.url,
    headers: { origin: "https://zhuanlan.zhihu.com" },
  });
  assert.equal(docxStreamRes.statusCode, 200);
  assert.equal(
    docxStreamRes.headers["content-type"],
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  );
  // 标准 ZIP / OpenXML .docx 文件头 PK\x03\x04 且内含 word/document.xml 与 word/media/image1.png
  assert.equal(docxStreamRes.rawPayload.subarray(0, 4).toString("binary"), "PK\x03\x04");
  assert.ok(docxStreamRes.rawPayload.includes(Buffer.from("word/document.xml", "utf8")));
  assert.ok(docxStreamRes.rawPayload.includes(Buffer.from("word/media/image1.png", "utf8")));

  const mdStreamRes = await h.app.inject({
    method: "GET",
    url: mdAsset.url,
    headers: { origin: "https://om.qq.com" },
  });
  assert.equal(mdStreamRes.statusCode, 200);
  assert.ok(mdStreamRes.body.includes("个人创作者多平台深度长文自动化实践"));
  assert.ok(mdStreamRes.body.includes("[配图："));

  // —— E) 纯文字无图长文：自动使用 900×383 极简封面 PNG 上传永久素材并成功推入草稿箱 ——
  const textOnlySeed = seedIllustratedArticle({
    db: h.db,
    blobs: h.blobs,
    ownerId: owner,
    conversationId: conv.id,
    title: "无配图纯文字深度随笔自动封面兜底验证",
    markdownText: "# 无配图纯文字深度随笔自动封面兜底验证\n\n即使没有插入任何图片，也能自动合成干净的 900×383 默认封面推入草稿箱。",
    nowIso,
  });
  const textOnlyView = h.runtime.service.getSocialPublishView(owner, textOnlySeed.artifactId, textOnlySeed.revisionId);
  const textOnlyDispatchRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${textOnlySeed.artifactId}/revisions/${textOnlySeed.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-dispatch-text-only-wx",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: textOnlyView.draft.platforms.map(p => ({ ...p, enabled: p.platform === "wechat_mp" })),
    },
  });
  assert.equal(textOnlyDispatchRes.statusCode, 200);
  const textOnlyDispatch = textOnlyDispatchRes.json() as SocialPublishDispatch;
  assert.equal(textOnlyDispatch.targets[0].status, "prefilled");
  assert.equal(textOnlyDispatch.targets[0].externalDraftId, "wx_draft_id_3");

  // —— F) 微信 40164 IP 白名单错误提取与网络报错 access_token/secret 彻底脱敏 ——
  apiCalls.nextMode = "ip_40164";
  const ipBlockedRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${textOnlySeed.artifactId}/revisions/${textOnlySeed.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-dispatch-wx-40164",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: textOnlyView.draft.platforms.map(p => ({ ...p, enabled: p.platform === "wechat_mp" || p.platform === "zhihu" })),
    },
  });
  assert.equal(ipBlockedRes.statusCode, 200);
  const ipBlockedDispatch = ipBlockedRes.json() as SocialPublishDispatch;
  const failedWxTarget = ipBlockedDispatch.targets.find(t => t.platform === "wechat_mp")!;
  const unaffectedZhihuTarget = ipBlockedDispatch.targets.find(t => t.platform === "zhihu")!;
  assert.equal(failedWxTarget.status, "failed");
  assert.match(failedWxTarget.note ?? "", /47\.100\.66\.77/);
  assert.match(failedWxTarget.note ?? "", /IP 白名单/);
  assert.equal(unaffectedZhihuTarget.status, "pending", "公众号失败不得阻断同批次知乎扩展预填目标");

  // 连接只读视图自动记录并展示刚刚从 40164 检测到的真实出口 IP 提示
  const connAfter40164 = h.runtime.service.getWechatMpConnection(owner);
  assert.equal(connAfter40164.egressIpHint, "47.100.66.77");

  apiCalls.nextMode = "network_leak";
  const leakTestRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${textOnlySeed.artifactId}/revisions/${textOnlySeed.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-dispatch-wx-net-leak",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: textOnlyView.draft.platforms.map(p => ({ ...p, enabled: p.platform === "wechat_mp" })),
    },
  });
  assert.equal(leakTestRes.statusCode, 200);
  const leakNote = (leakTestRes.json() as SocialPublishDispatch).targets[0].note ?? "";
  assert.ok(!leakNote.includes(rawAccessToken), `leaked access_token in note: ${leakNote}`);
  assert.ok(!leakNote.includes(rawSecret), `leaked appSecret in note: ${leakNote}`);
  assert.equal(
    scrubWechatSecrets(
      `GET https://api.weixin.qq.com/cgi-bin/token?appid=wx1&secret=${rawSecret}&access_token=${rawAccessToken}`,
      [rawSecret, rawAccessToken],
    ),
    "GET https://api.weixin.qq.com/cgi-bin/token?appid=wx1&secret=[REDACTED]&access_token=[REDACTED]",
  );

  // —— G) 文稿三格式附件直下端点 GET /artifacts/:artifactId/revisions/:revisionId/document?format=docx|wechat_html|md ——
  const dlDocx = await h.app.inject({
    method: "GET",
    url: `/api/agent/v1/artifacts/${articleSeed.artifactId}/revisions/${articleSeed.revisionId}/document?format=docx`,
    headers: { "x-test-owner": owner },
  });
  assert.equal(dlDocx.statusCode, 200);
  assert.equal(
    dlDocx.headers["content-type"],
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  );
  assert.match(String(dlDocx.headers["content-disposition"]), /^attachment;/);
  assert.match(String(dlDocx.headers["content-disposition"]), /\.docx/);
  assert.equal(dlDocx.rawPayload.subarray(0, 4).toString("binary"), "PK\x03\x04");

  const dlHtml = await h.app.inject({
    method: "GET",
    url: `/api/agent/v1/artifacts/${articleSeed.artifactId}/revisions/${articleSeed.revisionId}/document?format=wechat_html`,
    headers: { "x-test-owner": owner },
  });
  assert.equal(dlHtml.statusCode, 200);
  assert.match(String(dlHtml.headers["content-type"]), /^text\/html/);
  assert.match(String(dlHtml.headers["content-disposition"]), /\.html/);
  assert.ok(dlHtml.body.includes("data:image/png;base64,"));
  assert.ok(!dlHtml.body.includes("https://github.com/example/video-factory"));

  const dlMd = await h.app.inject({
    method: "GET",
    url: `/api/agent/v1/artifacts/${articleSeed.artifactId}/revisions/${articleSeed.revisionId}/document?format=md`,
    headers: { "x-test-owner": owner },
  });
  assert.equal(dlMd.statusCode, 200);
  assert.match(String(dlMd.headers["content-type"]), /^text\/markdown/);
  assert.match(String(dlMd.headers["content-disposition"]), /\.md/);
  assert.ok(dlMd.body.includes("# 个人创作者多平台深度长文自动化实践"));

  const dlInvalidFmt = await h.app.inject({
    method: "GET",
    url: `/api/agent/v1/artifacts/${articleSeed.artifactId}/revisions/${articleSeed.revisionId}/document?format=exe`,
    headers: { "x-test-owner": owner },
  });
  assert.equal(dlInvalidFmt.statusCode, 400);

  const dlCrossOwner = await h.app.inject({
    method: "GET",
    url: `/api/agent/v1/artifacts/${articleSeed.artifactId}/revisions/${articleSeed.revisionId}/document?format=docx`,
    headers: { "x-test-owner": otherOwner },
  });
  assert.equal(dlCrossOwner.statusCode, 404);
});
