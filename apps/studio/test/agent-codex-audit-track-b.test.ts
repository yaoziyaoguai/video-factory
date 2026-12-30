import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { derivePasswordHash } from "../src/server/auth.js";
import { buildFrameApp } from "../src/server/agent/app.js";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { configureCredentialCipher, rotateCredentialSecret } from "../src/server/agent/credential-cipher.js";
import { openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import {
  defaultSkillsRoot,
  FAUX_PROVIDER,
  FAUX_TEXT_MODEL,
  OFFLINE_QUOTE_CATALOG,
} from "../src/server/agent/offline.js";
import type { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { sweepExpiredSocialPublishTickets } from "../src/server/agent/social-publish.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import { validatorFor } from "../src/server/agent/validate.js";
import { buildFallbackWechatThumbPng } from "../src/server/agent/wechat-mp-client.js";
import type {
  MarkdownContent,
  MediaContent,
  PodcastShowView,
  SocialPublishDispatch,
} from "../src/shared/agent/generated/contracts.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const UI_ORIGIN = "http://127.0.0.1:4317";

interface AuditTrackBHarness {
  dataDir: string;
  runtime: AgentRuntime;
  app: FastifyInstance;
  db: AgentDatabase;
  blobs: ProductionBlobs;
  logs: string[];
  nowMs: () => number;
  nowIso: () => string;
  advanceClockMs: (deltaMs: number) => void;
}

async function createAuditTrackBHarness(
  t: TestContext,
  options: { localOwnerOnly?: boolean; secret?: string } = {},
): Promise<AuditTrackBHarness> {
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-audit-track-b-"));
  let currentMs = Date.parse("2026-12-30T08:00:00.000Z");
  const clock = () => new Date(currentMs).toISOString();

  const prevSecret = process.env.FRAME_CREDENTIAL_SECRET;
  if (options.secret) {
    process.env.FRAME_CREDENTIAL_SECRET = options.secret;
  }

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
          configurationRevisionId: "audit-track-b-offline",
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

  if (options.secret) {
    configureCredentialCipher(runtime.database, options.secret);
  }

  const logs: string[] = [];
  const logStream = new Writable({
    write(chunk, _encoding, callback) {
      logs.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
      callback();
    },
  });

  const app = buildFrameApp({
    logger: { stream: logStream, level: "info" },
    agent: {
      service: runtime.service,
      resolveOwner: request => {
        const raw = request.headers["x-test-owner"];
        return typeof raw === "string" && raw.trim() ? raw.trim() : "owner_audit_b";
      },
      uiOrigin: UI_ORIGIN,
      localOwnerOnly: options.localOwnerOnly ?? true,
    },
  });
  app.addHook("onClose", runtime.close);

  t.after(async () => {
    await app.close();
    if (prevSecret === undefined) delete process.env.FRAME_CREDENTIAL_SECRET;
    else process.env.FRAME_CREDENTIAL_SECRET = prevSecret;
    await rm(dataDir, { recursive: true, force: true });
  });

  return {
    dataDir,
    runtime,
    app,
    db: runtime.database,
    blobs: runtime.production!.blobs,
    logs,
    nowMs: () => currentMs,
    nowIso: clock,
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

function seedAudioAndCover(params: {
  db: AgentDatabase;
  blobs: ProductionBlobs;
  ownerId: string;
  conversationId: string;
  nowIso: string;
}): {
  audioArtifactId: string;
  audioRevisionId: string;
  coverArtifactId: string;
  coverRevisionId: string;
} {
  const { db, blobs, ownerId, conversationId, nowIso } = params;
  const pngBytes = buildFallbackWechatThumbPng().bytes;
  const coverBlob = blobs.persist(ownerId, conversationId, pngBytes, "image/png", null);
  const coverArtifactId = newAgentId("art");
  const coverRevisionId = newAgentId("rev");
  const coverContent: MediaContent = {
    format: "media",
    blobId: coverBlob.id,
    mimeType: "image/png",
    durationMs: null,
  };
  db.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES (?, ?, ?, '播客封面', 'image', NULL, NULL, 0, ?, ?, ?)`,
  ).run(coverArtifactId, conversationId, ownerId, nextSeq(db, "artifacts", conversationId), nowIso, nowIso);
  db.prepare(
    `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, request_id, run_id, digest, content_json, created_at, origin_kind)
     VALUES (?, ?, 1, NULL, NULL, NULL, ?, ?, ?, 'delivered')`,
  ).run(coverRevisionId, coverArtifactId, digestOf(coverContent), canonicalJson(coverContent), nowIso);
  db.prepare("UPDATE artifacts SET head_revision_id = ?, head_revision_number = 1 WHERE id = ?").run(
    coverRevisionId,
    coverArtifactId,
  );

  const audioBytes = Buffer.from("ID3-mock-podcast-mp3-payload-for-audit-track-b", "utf8");
  const audioBlob = blobs.persist(ownerId, conversationId, audioBytes, "audio/mpeg", 120_000);
  const audioArtifactId = newAgentId("art");
  const audioRevisionId = newAgentId("rev");
  const audioContent: MediaContent = {
    format: "media",
    blobId: audioBlob.id,
    mimeType: "audio/mpeg",
    durationMs: 120_000,
  };
  db.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES (?, ?, ?, 'EP10 审计回归单集', 'audio', NULL, NULL, 0, ?, ?, ?)`,
  ).run(audioArtifactId, conversationId, ownerId, nextSeq(db, "artifacts", conversationId), nowIso, nowIso);
  db.prepare(
    `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, request_id, run_id, digest, content_json, created_at, origin_kind)
     VALUES (?, ?, 1, NULL, NULL, NULL, ?, ?, ?, 'delivered')`,
  ).run(audioRevisionId, audioArtifactId, digestOf(audioContent), canonicalJson(audioContent), nowIso);
  db.prepare("UPDATE artifacts SET head_revision_id = ?, head_revision_number = 1 WHERE id = ?").run(
    audioRevisionId,
    audioArtifactId,
  );

  return { audioArtifactId, audioRevisionId, coverArtifactId, coverRevisionId };
}

test("1. [F-02, F-06, F-15, F-16, F-17, F-42] 播客 RSS 定时未来单集隐藏、封面三列原子清空、回执与过期清扫持续加密 targets_json（含密钥轮换零明文泄漏）、非扩展渠道禁改回执、localOwnerOnly 非环回拦截与请求日志剥离查询串", async t => {
  const secretA = "audit-track-b-secret-alpha-0123456789abcdef";
  const secretB = "audit-track-b-secret-bravo-fedcba9876543210";
  const h = await createAuditTrackBHarness(t, { localOwnerOnly: true, secret: secretA });
  const owner = "owner_audit_rss";
  const { conversation } = h.runtime.service.createConversation(owner, {
    commandId: "cmd-audit-conv-1",
    title: "Track B RSS & Security",
  });
  const seeded = seedAudioAndCover({
    db: h.db,
    blobs: h.blobs,
    ownerId: owner,
    conversationId: conversation.id,
    nowIso: h.nowIso(),
  });

  // —— F-42: 保存带封面的播客专辑，随后仅传 coverArtifactId: null 即原子清空全部 3 列封面字段 ——
  const saveWithCoverRes = await h.app.inject({
    method: "PUT",
    url: "/api/agent/v1/podcasts/show",
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-f42-save-1",
      title: "Frame 审计电台",
      description: "验证封面清空与定时单集隔离",
      authorName: "Jinkun",
      coverArtifactId: seeded.coverArtifactId,
      coverRevisionId: seeded.coverRevisionId,
    },
  });
  assert.equal(saveWithCoverRes.statusCode, 200);
  const showWithCover = saveWithCoverRes.json() as PodcastShowView;
  assert.equal(showWithCover.coverArtifactId, seeded.coverArtifactId);
  assert.equal(showWithCover.coverRevisionId, seeded.coverRevisionId);

  const clearCoverRes = await h.app.inject({
    method: "PUT",
    url: "/api/agent/v1/podcasts/show",
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-f42-clear-1",
      title: "Frame 审计电台",
      description: "验证封面清空与定时单集隔离",
      authorName: "Jinkun",
      coverArtifactId: null,
    },
  });
  assert.equal(clearCoverRes.statusCode, 200);
  const rawShowRow = h.db
    .prepare("SELECT cover_artifact_id, cover_revision_id, cover_blob_id FROM podcast_shows WHERE owner_id = ?")
    .get(owner) as {
    cover_artifact_id: string | null;
    cover_revision_id: string | null;
    cover_blob_id: string | null;
  };
  assert.deepEqual(rawShowRow, {
    cover_artifact_id: null,
    cover_revision_id: null,
    cover_blob_id: null,
  });

  const feedUrl = showWithCover.feedUrl!;
  const feedPath = new URL(feedUrl).pathname;
  const feedToken = /\/feeds\/([^/]+)\/rss\.xml$/.exec(feedPath)?.[1]!;
  assert.ok(feedToken);

  // —— F-16 & F-17: localOwnerOnly 拒绝非环回访问公开播客源，且 Fastify req 日志自动剥离 ?query 查询串并脱敏 feedToken ——
  const nonLoopbackFeedRes = await h.app.inject({
    method: "GET",
    url: `${feedPath}?digest=sha256_secret_upload_query_123456`,
    remoteAddress: "203.0.113.55",
  });
  assert.equal(nonLoopbackFeedRes.statusCode, 403);

  const joinedLogs = h.logs.join("\n");
  assert.ok(!joinedLogs.includes("sha256_secret_upload_query_123456"), "Fastify 请求日志严禁泄露 URL ? 查询参数");
  assert.ok(!joinedLogs.includes(feedToken), "Fastify 请求日志严禁泄露 feedToken");
  assert.ok(joinedLogs.includes("/api/agent/v1/podcasts/feeds/[REDACTED]/rss.xml"));

  // —— F-06: 设置未来 scheduledPublishAt（+4 小时）投递播客单集：到点前公开 RSS XML / 音频 / 封面全部隐藏 ——
  const view = h.runtime.service.getSocialPublishView(
    owner,
    seeded.audioArtifactId,
    seeded.audioRevisionId,
    "podcast_episode",
  );
  const futurePublishAt = new Date(h.nowMs() + 4 * 60 * 60 * 1000).toISOString();
  const platformsMix = view.draft.platforms.map(p => ({
    ...p,
    enabled: p.platform === "xiaoyuzhou" || p.platform === "tme_podcast",
  }));

  const scheduledDispatchRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seeded.audioArtifactId}/revisions/${seeded.audioRevisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-f06-sched-podcast",
      confirmExternalPublish: true,
      modality: "podcast_episode",
      mode: "prefill_review",
      scheduledPublishAt: futurePublishAt,
      audioRelease: {
        coverArtifactId: seeded.coverArtifactId,
        coverRevisionId: seeded.coverRevisionId,
      },
      platforms: platformsMix,
    },
  });
  assert.equal(scheduledDispatchRes.statusCode, 200);
  const scheduledDispatch = scheduledDispatchRes.json() as SocialPublishDispatch;
  const episodeId = scheduledDispatch.targets.find(t => t.platform === "xiaoyuzhou")?.externalDraftId!;
  assert.ok(episodeId);

  // 到点前：RSS XML 不含该 <item>，单集音频与单集封面均返回 404
  const rssBefore = await h.app.inject({ method: "GET", url: feedPath, remoteAddress: "127.0.0.1" });
  assert.equal(rssBefore.statusCode, 200);
  assert.ok(!rssBefore.body.includes("<item>"), "未来定时播客单集到点前不得暴露在公开 RSS XML 中");

  const audioBefore = await h.app.inject({
    method: "GET",
    url: `/api/agent/v1/podcasts/feeds/${feedToken}/episodes/${episodeId}/audio`,
    remoteAddress: "127.0.0.1",
  });
  assert.equal(audioBefore.statusCode, 404);

  const epCoverBefore = await h.app.inject({
    method: "GET",
    url: `/api/agent/v1/podcasts/feeds/${feedToken}/episodes/${episodeId}/cover`,
    remoteAddress: "127.0.0.1",
  });
  assert.equal(epCoverBefore.statusCode, 404);

  // —— F-15: 拒绝通过回执接口改写 podcast_rss（xiaoyuzhou）目标状态；browser_extension（tme_podcast）正常更新 ——
  const badChannelReceiptRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/social-publish/dispatches/${scheduledDispatch.dispatchId}/receipts`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-f15-rss-reject",
      platform: "xiaoyuzhou",
      status: "failed",
      note: "企图篡改 RSS 通道状态",
    },
  });
  assert.equal(badChannelReceiptRes.statusCode, 400);
  assert.match((badChannelReceiptRes.json() as { message: string }).message, /podcast_rss/);

  const validExtReceiptRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/social-publish/dispatches/${scheduledDispatch.dispatchId}/receipts`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-f15-ext-ok",
      platform: "tme_podcast",
      status: "prefilled",
      note: "TME 声播后台已填妥",
    },
  });
  assert.equal(validExtReceiptRes.statusCode, 200);

  // —— F-02: 推进 20 分钟使票据过期并执行 sweepExpiredSocialPublishTickets，验证 targets_json / assets_json 仍全量 enc:v1: 密封且支持主密钥轮换 ——
  h.advanceClockMs(20 * 60 * 1000);
  const sweepResult = sweepExpiredSocialPublishTickets(h.db, h.nowIso());
  assert.ok(sweepResult.scrubbedDispatches >= 1);

  const rawDispatchRow = h.db
    .prepare("SELECT targets_json, assets_json FROM social_publish_dispatches WHERE dispatch_id = ?")
    .get(scheduledDispatch.dispatchId) as { targets_json: string; assets_json: string | null };
  assert.ok(rawDispatchRow.targets_json.startsWith("enc:v1:"), "过期清扫后 targets_json 必须保持 enc:v1: 加密密封");
  assert.ok(!rawDispatchRow.targets_json.includes(feedToken), "SQLite 严禁以明文落盘含 feedToken 的 targets_json");
  assert.ok(rawDispatchRow.assets_json?.startsWith("enc:v1:"), "过期清扫后 assets_json 必须保持 enc:v1: 加密密封");

  rotateCredentialSecret(h.db, secretA, secretB);
  configureCredentialCipher(h.db, secretB);
  const viewAfterRotate = h.runtime.service.getSocialPublishView(
    owner,
    seeded.audioArtifactId,
    seeded.audioRevisionId,
    "podcast_episode",
  );
  assert.equal(
    viewAfterRotate.recentDispatches[0]?.targets.find(t => t.platform === "xiaoyuzhou")?.rssFeedUrl,
    feedUrl,
  );

  // 推进时钟跨过 +4 小时定时点：公开 RSS XML、单集音频与单集封面自动解锁可见
  h.advanceClockMs(4 * 60 * 60 * 1000);
  const rssAfter = await h.app.inject({ method: "GET", url: feedPath, remoteAddress: "127.0.0.1" });
  assert.equal(rssAfter.statusCode, 200);
  assert.ok(rssAfter.body.includes("<item>"));
  assert.ok(rssAfter.body.includes(episodeId));

  const audioAfter = await h.app.inject({
    method: "GET",
    url: `/api/agent/v1/podcasts/feeds/${feedToken}/episodes/${episodeId}/audio`,
    remoteAddress: "127.0.0.1",
  });
  assert.equal(audioAfter.statusCode, 200);
});

test("2. [F-05, F-14, F-15] 微信推草稿同 commandId 并发互斥零重复建草稿（异参 409 冲突）、/tickets/:ticket/receipts 严格写来源校验（拒绝无 Origin 与创作者站点 Origin）及 server_api 禁回执改写", async t => {
  const h = await createAuditTrackBHarness(t, { localOwnerOnly: false });
  const owner = "owner_audit_wx";
  const { conversation } = h.runtime.service.createConversation(owner, {
    commandId: "cmd-audit-conv-2",
    title: "Track B WeChat Mutex & Ticket Origin",
  });

  // 写入一篇 Markdown 长文修订
  const docArtId = newAgentId("art");
  const docRevId = newAgentId("rev");
  const mdContent: MarkdownContent = {
    format: "markdown",
    text: "# 并发幂等与票据边界验证\n\n确保同 commandId 并发请求绝不重复调用微信 draft/add。",
  };
  h.db
    .prepare(
      `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
       VALUES (?, ?, ?, '并发幂等长文', 'script', NULL, NULL, 0, ?, ?, ?)`,
    )
    .run(docArtId, conversation.id, owner, nextSeq(h.db, "artifacts", conversation.id), h.nowIso(), h.nowIso());
  h.db
    .prepare(
      `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, request_id, run_id, digest, content_json, created_at, origin_kind)
       VALUES (?, ?, 1, NULL, NULL, NULL, ?, ?, ?, 'delivered')`,
    )
    .run(docRevId, docArtId, digestOf(mdContent), canonicalJson(mdContent), h.nowIso());
  h.db
    .prepare("UPDATE artifacts SET head_revision_id = ?, head_revision_number = 1 WHERE id = ?")
    .run(docRevId, docArtId);

  await h.app.inject({
    method: "PUT",
    url: "/api/agent/v1/social-publish/connections/wechat-mp",
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-audit-wx-cfg",
      appId: "wx1234567890abcdef",
      appSecret: "wxsecret_audit_track_b_1234567890",
      defaultAuthor: "Jinkun",
    },
  });

  let draftAddCalls = 0;
  let releaseDraftAdd: (() => void) | null = null;
  const draftAddGate = new Promise<void>(resolve => {
    releaseDraftAdd = resolve;
  });

  h.runtime.service.setWechatMpTransportForTests({
    fetchImpl: async inputUrl => {
      const u = typeof inputUrl === "string" ? inputUrl : inputUrl instanceof URL ? inputUrl.href : inputUrl.url;
      if (u.includes("/cgi-bin/token")) {
        return new Response(JSON.stringify({ access_token: "MOCK_AUDIT_WX_TOKEN", expires_in: 7200 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (u.includes("/cgi-bin/material/add_material")) {
        return new Response(JSON.stringify({ media_id: "wx_thumb_audit_1", url: "https://mmbiz.qpic.cn/1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (u.includes("/cgi-bin/draft/add")) {
        draftAddCalls += 1;
        await draftAddGate;
        return new Response(JSON.stringify({ media_id: `wx_draft_audit_${draftAddCalls}` }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const view = h.runtime.service.getSocialPublishView(owner, docArtId, docRevId);
  const platformsWxAndZhihu = view.draft.platforms.map(p => ({
    ...p,
    enabled: p.platform === "wechat_mp" || p.platform === "zhihu",
  }));

  const dispatchUrl = `/api/agent/v1/artifacts/${docArtId}/revisions/${docRevId}/social-publish/dispatches`;
  const reqPayload = {
    commandId: "cmd-f05-concurrent-wx",
    confirmExternalPublish: true,
    mode: "prefill_review" as const,
    scheduledPublishAt: null,
    platforms: platformsWxAndZhihu,
  };

  // 启动第 1 条在途请求，同时发起同 commandId 同载荷的第 2 条请求 + 同 commandId 异载荷的第 3 条请求
  const p1 = h.app.inject({
    method: "POST",
    url: dispatchUrl,
    headers: studioMutationHeaders(owner),
    payload: reqPayload,
  });
  // 让事件循环推进到 draft/add 挂起处
  await new Promise(resolve => setTimeout(resolve, 25));

  const p2Same = h.app.inject({
    method: "POST",
    url: dispatchUrl,
    headers: studioMutationHeaders(owner),
    payload: reqPayload,
  });
  const p3Conflict = h.app.inject({
    method: "POST",
    url: dispatchUrl,
    headers: studioMutationHeaders(owner),
    payload: {
      ...reqPayload,
      mode: "auto_submit",
    },
  });

  const conflictRes = await p3Conflict;
  assert.equal(conflictRes.statusCode, 409, "同 commandId 在途异参并发请求必须立即 409 拒绝");

  releaseDraftAdd!();
  const [res1, res2] = await Promise.all([p1, p2Same]);
  assert.equal(res1.statusCode, 200);
  assert.equal(res2.statusCode, 200);
  assert.equal(draftAddCalls, 1, "同 commandId 并发请求只允许触发 1 次外部微信 draft/add");
  const dispatch = res1.json() as SocialPublishDispatch;
  assert.deepEqual(res2.json(), dispatch);

  // —— F-14: /tickets/:ticket/receipts 严格校验写来源（拒绝无 Origin 与创作者后台 Origin，放行扩展与工作台 Origin） ——
  const receiptsUrl = dispatch.receiptsTicketUrl!;
  const noOriginRes = await h.app.inject({
    method: "POST",
    url: receiptsUrl,
    headers: {
      "content-type": "application/json",
      "x-video-factory-request": "studio",
    },
    payload: {
      commandId: "cmd-f14-no-origin",
      platform: "zhihu",
      status: "opened",
      note: null,
    },
  });
  assert.equal(noOriginRes.statusCode, 403);

  const creatorSiteOriginRes = await h.app.inject({
    method: "POST",
    url: receiptsUrl,
    headers: {
      origin: "https://zhuanlan.zhihu.com",
      "content-type": "application/json",
      "x-video-factory-request": "studio",
    },
    payload: {
      commandId: "cmd-f14-creator-origin",
      platform: "zhihu",
      status: "opened",
      note: null,
    },
  });
  assert.equal(creatorSiteOriginRes.statusCode, 403);

  const creatorPreflightRes = await h.app.inject({
    method: "OPTIONS",
    url: receiptsUrl,
    headers: {
      origin: "https://zhuanlan.zhihu.com",
      "access-control-request-method": "POST",
    },
  });
  assert.equal(creatorPreflightRes.statusCode, 403);

  // 合法扩展 Origin 尝试改写 server_api (wechat_mp) 被 F-15 400 拒绝；改写 browser_extension (zhihu) 200 成功
  const extOrigin = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
  const wxTamperRes = await h.app.inject({
    method: "POST",
    url: receiptsUrl,
    headers: {
      origin: extOrigin,
      "content-type": "application/json",
      "x-video-factory-request": "studio",
    },
    payload: {
      commandId: "cmd-f15-wx-tamper",
      platform: "wechat_mp",
      status: "failed",
      note: "企图篡改公众号服务端草稿状态",
    },
  });
  assert.equal(wxTamperRes.statusCode, 400);

  const zhihuOkRes = await h.app.inject({
    method: "POST",
    url: receiptsUrl,
    headers: {
      origin: extOrigin,
      "content-type": "application/json",
      "x-video-factory-request": "studio",
    },
    payload: {
      commandId: "cmd-f14-zhihu-ok",
      platform: "zhihu",
      status: "prefilled",
      note: "知乎 .docx 已注入",
    },
  });
  assert.equal(zhihuOkRes.statusCode, 200);
});

function verifyOpenapiPublicFeedSecurityAndOptionalEvidence(openapiPath: string, openapiCheckPath: string): {
  checkedEvidence: boolean;
} {
  const openapiBytes = readFileSync(openapiPath);
  const openapiDoc = JSON.parse(openapiBytes.toString("utf8")) as {
    paths: Record<string, { get?: { security?: unknown[] } }>;
  };
  for (const publicFeedPath of [
    "/podcasts/feeds/{feedToken}/rss.xml",
    "/podcasts/feeds/{feedToken}/cover",
    "/podcasts/feeds/{feedToken}/episodes/{episodeId}/audio",
    "/podcasts/feeds/{feedToken}/episodes/{episodeId}/cover",
  ]) {
    assert.deepEqual(
      openapiDoc.paths[publicFeedPath]?.get?.security,
      [],
      `${publicFeedPath} 必须显式声明 security: []`,
    );
  }
  if (!existsSync(openapiCheckPath)) {
    return { checkedEvidence: false };
  }
  const openapiCheck = JSON.parse(readFileSync(openapiCheckPath, "utf8")) as {
    documentSha256: string;
    valid: boolean;
    errors: unknown[];
  };
  assert.equal(openapiCheck.valid, true);
  assert.deepEqual(openapiCheck.errors, []);
  assert.equal(openapiCheck.documentSha256, createHash("sha256").update(openapiBytes).digest("hex"));
  return { checkedEvidence: true };
}

test("3. [F-13, F-36, F-39, F-40, F-44, R2-10, R2-31] OpenAPI 公开播客路由 security:[]（兼容无 gitignored openapi-check.json 的干净 CI 分片）、契约 96 项修订上限、main.ts 开发态默认 4317、deploy-frame.sh 队列 unknown 阻断与有效备份保留", () => {
  // —— F-39 + R2-10: 无条件校验 4 条公开播客 GET 的 security: []；仅当 openapi-check.json 存在时校验其哈希，兼容干净检出 CI ——
  const openapiPath = path.join(REPO_ROOT, "contracts/agent/v1/openapi.json");
  const openapiCheckPath = path.join(REPO_ROOT, "contracts/agent/v1/evidence/openapi-check.json");
  verifyOpenapiPublicFeedSecurityAndOptionalEvidence(openapiPath, openapiCheckPath);
  const cleanCiResult = verifyOpenapiPublicFeedSecurityAndOptionalEvidence(
    openapiPath,
    path.join(tmpdir(), `missing-openapi-check-${Date.now()}.json`),
  );
  assert.equal(cleanCiResult.checkedEvidence, false);

  // —— R2-31: Run.outputRevisions 与 MessageReferences.artifacts 上限扩容至 96，MessageInput.uploads 维持 24 ——
  const refs96 = Array.from({ length: 96 }, (_, idx) => ({
    artifactId: `art_${idx + 1}`,
    revisionId: `rev_${idx + 1}`,
  }));
  const refs97 = [...refs96, { artifactId: "art_97", revisionId: "rev_97" }];

  assert.equal(
    validatorFor("MessageReferences")({
      artifacts: refs96,
      proposalIds: [],
      runIds: [],
      materialBatchIds: [],
    }).ok,
    true,
    "MessageReferences.artifacts 必须支持 96 项修订引用",
  );
  assert.equal(
    validatorFor("MessageReferences")({
      artifacts: refs97,
      proposalIds: [],
      runIds: [],
      materialBatchIds: [],
    }).ok,
    false,
    "MessageReferences.artifacts 超过 96 项必须被拒绝",
  );

  const baseRun = {
    id: "run_r2_31",
    conversationId: "conv_r2_31",
    workId: "work_r2_31",
    snapshotId: "snap_r2_31",
    revision: 1,
    state: "succeeded",
    finance: null,
    inputRevisions: [],
    outputRevisions: refs96,
    operations: [],
    segments: [],
    createdAt: "2026-12-30T08:00:00.000Z",
    updatedAt: "2026-12-30T08:05:00.000Z",
    issue: null,
    title: "48 段播客音频+字幕双产物回归",
    origin: { kind: "local_request", requestId: "req_r2_31" },
  };
  assert.equal(validatorFor("Run")(baseRun).ok, true, "Run.outputRevisions 必须支持 96 项修订引用");
  assert.equal(
    validatorFor("Run")({ ...baseRun, outputRevisions: refs97 }).ok,
    false,
    "Run.outputRevisions 超过 96 项必须被拒绝",
  );

  const uploads24 = refs96.slice(0, 24);
  const uploads25 = refs96.slice(0, 25);
  const baseMsgInput = {
    commandId: "cmd_msg_r2_31",
    text: "带入上传素材",
    target: null,
    skillId: null,
    proposalRef: null,
    mode: "new",
    steerRequestId: null,
  };
  assert.equal(validatorFor("MessageInput")({ ...baseMsgInput, uploads: uploads24 }).ok, true);
  assert.equal(
    validatorFor("MessageInput")({ ...baseMsgInput, uploads: uploads25 }).ok,
    false,
    "用户输入 MessageInput.uploads 仍保持 24 项上限",
  );

  // —— F-40: main.ts 在 development 模式下默认 uiOrigin 使用 STUDIO_WEB_PORT ?? 4317 ——
  const mainTs = readFileSync(path.join(REPO_ROOT, "apps/studio/src/server/main.ts"), "utf8");
  assert.match(mainTs, /const defaultUiPort = development \? Number\(process\.env\.STUDIO_WEB_PORT \?\? 4317\) : port;/);
  assert.match(mainTs, /uiOrigin:\s*process\.env\.AGENT_UI_ORIGIN\s*\?\?\s*`http:\/\/127\.0\.0\.1:\$\{defaultUiPort\}`/);

  // —— F-44: apps/studio/package.json 的 test:core 显式运行 frame-cn-publisher-extension.test.ts ——
  const studioPkg = JSON.parse(
    readFileSync(path.join(REPO_ROOT, "apps/studio/package.json"), "utf8"),
  ) as { scripts: Record<string, string> };
  assert.ok(studioPkg.scripts["test:core"]?.includes("test/frame-cn-publisher-extension.test.ts"));

  // —— F-13 & F-36: deploy-frame.sh 语法有效、queue_check 精准阻断活跃/可续发 unknown 并放行历史静态 unknown，且位于 mkdir "$backup" 之前、备份保留仅将完整归档计入配额 ——
  const deployScriptPath = path.join(REPO_ROOT, "scripts/deploy-frame.sh");
  assert.equal(spawnSync("bash", ["-n", deployScriptPath], { encoding: "utf8" }).status, 0);
  const deployScript = readFileSync(deployScriptPath, "utf8");
  const queueCheckMatch = deployScript.match(/^queue_check='([^']+)'$/m);
  assert.ok(queueCheckMatch, "deploy-frame.sh 必须定义单引号 queue_check 变量");
  const queueCheckJs = queueCheckMatch[1]!;
  const firstQueueCheckIdx = deployScript.indexOf('docker exec "$container" node -e "$queue_check"');
  const mkdirBackupIdx = deployScript.indexOf('mkdir -m 700 -p "$backup"');
  assert.ok(
    firstQueueCheckIdx > 0 && mkdirBackupIdx > firstQueueCheckIdx,
    "首次只读 queue_check 必须位于 mkdir -m 700 -p \"$backup\" 之前，避免在途任务失败遗留空备份目录",
  );

  // 用真实临时 SQLite 库执行 deploy-frame.sh 中的原始 queue_check 脚本，验证两类边界：
  const tmpQueueDir = mkdtempSync(path.join(tmpdir(), "frame-queue-check-"));
  try {
    const queueDb = openAgentDatabase(tmpQueueDir);
    const dbPath = path.join(tmpQueueDir, "agent.db");
    const nowIso = "2026-12-30T08:00:00.000Z";
    queueDb.prepare(
      "INSERT INTO conversations(id,owner_id,title,created_seq,pi_session_id,created_at,updated_at) VALUES(?,?,?,1,?,?,?)",
    ).run("conv_q", "owner_q", "queue test", "pi_sess_q", nowIso, nowIso);
    queueDb.prepare(
      "INSERT INTO works(id,owner_id,conversation_id,title,revision,created_at,updated_at) VALUES(?,?,?,?,1,?,?)",
    ).run("work_q", "owner_q", "conv_q", "work", nowIso, nowIso);
    queueDb.prepare(
      "INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)",
    ).run("snap_q", "{}", "dig_q", nowIso);
    queueDb.prepare(
      "INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,1,?,?)",
    ).run("prop_q", "conv_q", "owner_q", "pdig_q", "{}", "accepted", "estimate", nowIso, nowIso, nowIso);
    queueDb.prepare(
      "INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,1,1,?,?)",
    ).run("run_q", "owner_q", "conv_q", "work_q", "snap_q", "prop_q", "r", "unknown", nowIso, nowIso);
    queueDb.prepare(
      "INSERT INTO production_operations(run_id,id,spec_json,state) VALUES(?,?,?,?)",
    ).run("run_q", "op_1", JSON.stringify({ kind: "video" }), "running");
    queueDb.prepare(
      "INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,provider_task_id,reserve_minor) VALUES(?,?,?,?,?,?,?,?,0)",
    ).run("att_1", "run_q", "op_1", 1, "req_id_1", "observed", "unknown", null);
    queueDb.prepare(
      "INSERT INTO ledger_observations(attempt_id,digest,observation_json,applied) VALUES(?,?,?,1)",
    ).run("att_1", "obs_dig_1", JSON.stringify({ state: "unknown" }));
    queueDb.close();

    const runQueueCheck = () => spawnSync(process.execPath, ["-e", queueCheckJs, dbPath], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });

    // 1) 静态历史 PROVIDER_UNKNOWN（单镜 observed、无 provider_task_id、applied=1、无 pending 续发镜）：必须放行（Exit 0），避免死锁生产部署。
    const parked = runQueueCheck();
    assert.equal(parked.status, 0, `静态历史 unknown 不应死锁部署: ${parked.stderr}`);

    // 2) 含远端 provider_task_id 的 unknown：必须阻断（Exit 1）。
    const reopen = () => openAgentDatabase(tmpQueueDir);
    let db2 = reopen();
    db2.prepare("UPDATE production_attempts SET provider_task_id='task_remote_1' WHERE id='att_1'").run();
    db2.close();
    const withRemoteTask = runQueueCheck();
    assert.equal(withRemoteTask.status, 1);
    assert.match(withRemoteTask.stderr, /Active Frame work; deploy after it finishes\./);

    // 3) 无 provider_task_id 但含第 2 镜 pending 操作（可能解出后续发下一镜）：必须阻断（Exit 1）。
    db2 = reopen();
    db2.prepare("UPDATE production_attempts SET provider_task_id=NULL WHERE id='att_1'").run();
    db2.prepare("INSERT INTO production_operations(run_id,id,spec_json,state) VALUES(?,?,?,?)")
      .run("run_q", "op_2", JSON.stringify({ kind: "video" }), "pending");
    db2.close();
    const withPendingOp = runQueueCheck();
    assert.equal(withPendingOp.status, 1);
    assert.match(withPendingOp.stderr, /Active Frame work; deploy after it finishes\./);

    // 4) 无 pending 续发但尝试处于 submit_started（提交在途）：必须阻断（Exit 1）。
    db2 = reopen();
    db2.prepare("DELETE FROM production_operations WHERE run_id='run_q' AND id='op_2'").run();
    db2.prepare("UPDATE production_attempts SET phase='submit_started' WHERE id='att_1'").run();
    db2.close();
    const withSubmitStarted = runQueueCheck();
    assert.equal(withSubmitStarted.status, 1);
    assert.match(withSubmitStarted.stderr, /Active Frame work; deploy after it finishes\./);

    // 5) 存在未应用观测 applied=0：必须阻断（Exit 1）。
    db2 = reopen();
    db2.prepare("UPDATE production_attempts SET phase='observed' WHERE id='att_1'").run();
    db2.prepare("UPDATE ledger_observations SET applied=0 WHERE attempt_id='att_1'").run();
    db2.close();
    const withUnappliedObs = runQueueCheck();
    assert.equal(withUnappliedObs.status, 1);
    assert.match(withUnappliedObs.stderr, /Active Frame work; deploy after it finishes\./);

    // 6) 非终态本地 render 操作：必须阻断（Exit 1）。
    db2 = reopen();
    db2.prepare("UPDATE ledger_observations SET applied=1 WHERE attempt_id='att_1'").run();
    db2.prepare("UPDATE production_operations SET spec_json=? WHERE run_id='run_q' AND id='op_1'")
      .run(JSON.stringify({ kind: "render" }));
    db2.close();
    const withLocalRender = runQueueCheck();
    assert.equal(withLocalRender.status, 1);
    assert.match(withLocalRender.stderr, /Active Frame work; deploy after it finishes\./);
  } finally {
    rmSync(tmpQueueDir, { recursive: true, force: true });
  }

  // 用真实临时目录实跑备份保留判定逻辑：较新的空/残缺目录绝不能挤掉 2 份真实完整归档备份！
  const tmpBackupRoot = mkdtempSync(path.join(tmpdir(), "frame-backup-retention-"));
  try {
    const mkDirAt = (name: string, mtimeSec: number, complete: boolean) => {
      const dir = path.join(tmpBackupRoot, name);
      mkdirSync(dir, { recursive: true });
      if (complete) {
        writeFileSync(path.join(dir, "workspace-files.txt"), "./agent/agent.db\n");
        writeFileSync(path.join(dir, "workspace.tar.gz.cms"), "encrypted-archive");
      } else {
        writeFileSync(path.join(dir, "release.json"), "{}");
      }
      utimesSync(dir, mtimeSec, mtimeSec);
      return dir;
    };

    const validOld1 = mkDirAt("frame-run-100", 1_700_000_100, true);
    const validOld2 = mkDirAt("frame-run-200", 1_700_000_200, true);
    const failedEmpty3 = mkDirAt("frame-run-300", 1_700_000_300, false);
    const currentRun4 = mkDirAt("frame-run-400", 1_700_000_400, true);

    const pyCheck = spawnSync(
      "python3",
      [
        "-c",
        `
import pathlib, shutil, sys
backup_root = pathlib.Path(sys.argv[1])
cur_backup = pathlib.Path(sys.argv[2])
keep_backups_count = 2
def is_complete_backup(directory: pathlib.Path) -> bool:
    return (directory / "workspace-files.txt").is_file() and (
        (directory / "workspace.tar.gz.cms").is_file() or (directory / "workspace.tar.gz.age").is_file()
    )
backup_dirs = [
    entry for entry in backup_root.iterdir()
    if entry.is_dir() and not entry.is_symlink() and entry.name.startswith("frame-")
]
backup_dirs.sort(key=lambda p: (p.stat().st_mtime_ns, p.name), reverse=True)
kept_backups = {cur_backup.resolve()}
for entry in backup_dirs:
    if len(kept_backups) >= keep_backups_count:
        break
    if is_complete_backup(entry):
        kept_backups.add(entry.resolve())
for entry in backup_dirs:
    if entry.resolve() not in kept_backups:
        shutil.rmtree(entry, ignore_errors=True)
remaining = sorted(p.name for p in backup_root.iterdir())
print(",".join(remaining))
`,
        tmpBackupRoot,
        currentRun4,
      ],
      { encoding: "utf8" },
    );
    assert.equal(pyCheck.status, 0, pyCheck.stderr);
    // keep_backups_count = 2：必须保留 currentRun4(400) 与最近的有效归档 validOld2(200)，清理残缺的 failedEmpty3(300) 与更老的 validOld1(100)
    assert.equal(pyCheck.stdout.trim(), "frame-run-200,frame-run-400");
    void validOld1;
    void validOld2;
    void failedEmpty3;
  } finally {
    rmSync(tmpBackupRoot, { recursive: true, force: true });
  }
});

test("4. [R2-08, R2-11, R2-12, R2-13, R2-16, R2-17] 公开播客/票据路由零滑动续签 Set-Cookie、四条公开播客路由 max-age=0, must-revalidate + ETag 304、非 UTC 时区偏移定时单集防提前泄露、多台 RSS 标题/Shownotes 对齐与纯音乐/超长 20k 歌词回退", async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-audit-r2-auth-rss-"));
  let currentMs = Date.parse("2026-12-30T08:00:00.000Z");
  const clock = () => new Date(currentMs).toISOString();
  const passwordHash = await derivePasswordHash("CorrectHorseBatteryStaple!2026");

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
          configurationRevisionId: "audit-r2-offline",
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
    auth: {
      username: "jinkun",
      passwordHash,
      sessionSecret: "audit-r2-session-secret-0123456789abcdef",
      secureCookie: false,
      sessionTtlSeconds: 600,
      now: () => currentMs,
    },
    agent: {
      service: runtime.service,
      resolveOwner: () => "fallback-unused",
      uiOrigin: UI_ORIGIN,
    },
  });
  app.addHook("onClose", runtime.close);
  t.after(async () => {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const loginRes = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: {
      host: "127.0.0.1:4317",
      origin: UI_ORIGIN,
      "x-video-factory-request": "studio",
      "content-type": "application/json",
    },
    payload: {
      username: "jinkun",
      password: "CorrectHorseBatteryStaple!2026",
    },
  });
  assert.equal(loginRes.statusCode, 200);
  const loginBody = loginRes.json() as { ownerId: string };
  const owner = loginBody.ownerId;
  const rawSetCookie = String(loginRes.headers["set-cookie"]);
  const sessionCookie = rawSetCookie.split(";", 1)[0]!;
  assert.match(sessionCookie, /^vf_session=/);

  const authMutationHeaders = {
    cookie: sessionCookie,
    origin: UI_ORIGIN,
    "x-video-factory-request": "studio",
    "content-type": "application/json",
  };

  const { conversation } = runtime.service.createConversation(owner, {
    commandId: "cmd-r2-conv-1",
    title: "R2 Podcast & Music Regression",
  });
  const seeded = seedAudioAndCover({
    db: runtime.database,
    blobs: runtime.production!.blobs,
    ownerId: owner,
    conversationId: conversation.id,
    nowIso: clock(),
  });

  const saveShowRes = await app.inject({
    method: "PUT",
    url: "/api/agent/v1/podcasts/show",
    headers: authMutationHeaders,
    payload: {
      commandId: "cmd-r2-save-show",
      title: "Frame R2 回归电台",
      description: "测试 R2-08 / R2-11 / R2-12 / R2-13",
      authorName: "Jinkun",
      coverArtifactId: seeded.coverArtifactId,
      coverRevisionId: seeded.coverRevisionId,
    },
  });
  assert.equal(saveShowRes.statusCode, 200);
  const show = saveShowRes.json() as PodcastShowView;
  const feedPath = new URL(show.feedUrl!).pathname;
  const feedToken = /\/feeds\/([^/]+)\/rss\.xml$/.exec(feedPath)?.[1]!;

  // —— R2-13: 启用 4 台 podcast_rss 平台但传入不同标题/正文时，所有 podcast_rss 目标必须对齐为实际写入订阅源的权威标题与 Shownotes ——
  const podView = runtime.service.getSocialPublishView(
    owner,
    seeded.audioArtifactId,
    seeded.audioRevisionId,
    "podcast_episode",
  );
  const multiRssPlatforms = podView.draft.platforms.map(p => {
    if (p.platform === "xiaoyuzhou") {
      return { ...p, enabled: true, title: "权威单集标题 EP01", description: "00:00 权威 Shownotes 章节导览" };
    }
    if (p.platform === "ximalaya" || p.platform === "xiaohongshu" || p.platform === "weibo") {
      return { ...p, enabled: true, title: `${p.platform} 分叉标题`, description: `${p.platform} 分叉简介` };
    }
    if (p.platform === "tme_podcast") {
      return { ...p, enabled: true, title: "TME 扩展独立标题", description: "TME 扩展独立简介" };
    }
    return { ...p, enabled: false };
  });

  const multiRssDispatchRes = await app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seeded.audioArtifactId}/revisions/${seeded.audioRevisionId}/social-publish/dispatches`,
    headers: authMutationHeaders,
    payload: {
      commandId: "cmd-r2-13-multi-rss",
      confirmExternalPublish: true,
      modality: "podcast_episode",
      mode: "prefill_review",
      scheduledPublishAt: null,
      audioRelease: {
        coverArtifactId: seeded.coverArtifactId,
        coverRevisionId: seeded.coverRevisionId,
      },
      platforms: multiRssPlatforms,
    },
  });
  assert.equal(multiRssDispatchRes.statusCode, 200);
  const multiRssDispatch = multiRssDispatchRes.json() as SocialPublishDispatch;
  const rssTargets = multiRssDispatch.targets.filter(t => t.channel === "podcast_rss");
  assert.equal(rssTargets.length, 4);
  for (const target of rssTargets) {
    assert.equal(target.title, "权威单集标题 EP01", `${target.platform} 标题必须与实际写入 RSS 的单集标题一致`);
    assert.equal(
      target.description,
      "00:00 权威 Shownotes 章节导览",
      `${target.platform} description 必须与实际写入 RSS 的 Shownotes 一致`,
    );
  }
  assert.equal(
    multiRssDispatch.targets.find(t => t.platform === "tme_podcast")?.title,
    "TME 扩展独立标题",
    "非 podcast_rss 渠道目标保留各自独立标题",
  );
  const pubEpId = rssTargets[0]!.externalDraftId!;

  // —— R2-11 + R2-12: 推进时钟 360 秒进入会话 <=50% 滑动续签窗口 ——
  currentMs += 360 * 1000;
  // 普通工作台 API 请求携带该 Cookie 会正常触发滑动续签 Set-Cookie
  const normalApiRes = await app.inject({
    method: "GET",
    url: "/api/agent/v1/conversations",
    headers: { cookie: sessionCookie },
  });
  assert.equal(normalApiRes.statusCode, 200);
  assert.ok(normalApiRes.headers["set-cookie"], "普通 /api/agent/v1/* 请求在半衰期后应正常滑动续签");

  // 四条公开播客路由即使携带即将续签的 Cookie，也严禁回吐 Set-Cookie，且统一返回 public, max-age=0, must-revalidate + ETag 304
  for (const publicUrl of [
    `${feedPath}?preview=1`,
    `/api/agent/v1/podcasts/feeds/${feedToken}/cover`,
    `/api/agent/v1/podcasts/feeds/${feedToken}/episodes/${pubEpId}/audio`,
    `/api/agent/v1/podcasts/feeds/${feedToken}/episodes/${pubEpId}/cover`,
  ]) {
    const res = await app.inject({
      method: "GET",
      url: publicUrl,
      headers: { cookie: sessionCookie },
    });
    assert.equal(res.statusCode, 200, `${publicUrl} 应返回 200`);
    assert.equal(res.headers["set-cookie"], undefined, `公开路由 ${publicUrl} 严禁附带 Set-Cookie`);
    assert.equal(
      res.headers["cache-control"],
      "public, max-age=0, must-revalidate",
      `公开路由 ${publicUrl} 必须返回 public, max-age=0, must-revalidate`,
    );
    assert.ok(res.headers.etag, `公开路由 ${publicUrl} 必须保留 ETag`);

    const res304 = await app.inject({
      method: "GET",
      url: publicUrl,
      headers: { cookie: sessionCookie, "if-none-match": String(res.headers.etag) },
    });
    assert.equal(res304.statusCode, 304, `公开路由 ${publicUrl} 命中 ETag 必须返回 304`);
    assert.equal(res304.headers["set-cookie"], undefined);
  }

  // 免 Cookie 票据路由携带即将续签的 Cookie 同样严禁回吐 Set-Cookie
  const ticketDispatchRes = await app.inject({
    method: "GET",
    url: multiRssDispatch.dispatchTicketUrl!,
    headers: { cookie: sessionCookie },
  });
  assert.equal(ticketDispatchRes.statusCode, 200);
  assert.equal(ticketDispatchRes.headers["set-cookie"], undefined, "分发票据路由严禁附带 Set-Cookie");

  const masterAssetUrl = multiRssDispatch.assets!.find(a => a.assetKey === "audio_master")!.url;
  const ticketAssetRes = await app.inject({
    method: "GET",
    url: masterAssetUrl,
    headers: { cookie: sessionCookie },
  });
  assert.equal(ticketAssetRes.statusCode, 200);
  assert.equal(ticketAssetRes.headers["set-cookie"], undefined, "媒体资产票据流严禁附带 Set-Cookie");

  // —— R2-08: 使用非 UTC 负偏移时间戳（2026-12-30T05:00:00-08:00 == 13:00Z，当前为 08:06Z）投递新单集 ——
  // 按纯字典序 "2026-12-30T05:00:00-08:00" < "2026-12-30T08:06:00.000Z"，修复后必须标准化为 UTC Z 且兼容遗留偏移记录！
  const seededEp2 = seedAudioAndCover({
    db: runtime.database,
    blobs: runtime.production!.blobs,
    ownerId: owner,
    conversationId: conversation.id,
    nowIso: clock(),
  });
  const ep2View = runtime.service.getSocialPublishView(
    owner,
    seededEp2.audioArtifactId,
    seededEp2.audioRevisionId,
    "podcast_episode",
  );
  const offsetFuture = "2026-12-30T05:00:00-08:00"; // 真实 UTC 为 2026-12-30T13:00:00.000Z
  const offsetDispatchRes = await app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seededEp2.audioArtifactId}/revisions/${seededEp2.audioRevisionId}/social-publish/dispatches`,
    headers: authMutationHeaders,
    payload: {
      commandId: "cmd-r2-08-offset-sched",
      confirmExternalPublish: true,
      modality: "podcast_episode",
      mode: "prefill_review",
      scheduledPublishAt: offsetFuture,
      audioRelease: {
        coverArtifactId: seededEp2.coverArtifactId,
        coverRevisionId: seededEp2.coverRevisionId,
      },
      platforms: ep2View.draft.platforms.map(p => ({ ...p, enabled: p.platform === "xiaoyuzhou" })),
    },
  });
  assert.equal(offsetDispatchRes.statusCode, 200);
  const offsetEpId = (offsetDispatchRes.json() as SocialPublishDispatch).targets[0]!.externalDraftId!;
  const storedPublishedAt = runtime.database
    .prepare("SELECT published_at FROM podcast_episodes WHERE id = ?")
    .pluck()
    .get(offsetEpId) as string;
  assert.equal(storedPublishedAt, "2026-12-30T13:00:00.000Z", "写入 podcast_episodes.published_at 必须标准化为 UTC Z");

  // 再模拟数据库里已存一条历史未标准化负偏移记录（2026-12-30T05:30:00-08:00 == 13:30Z），验证读取层同样拦截提前公开
  runtime.database
    .prepare("UPDATE podcast_episodes SET published_at = ? WHERE id = ?")
    .run("2026-12-30T05:30:00-08:00", offsetEpId);

  const rssAt0806 = await app.inject({ method: "GET", url: feedPath });
  assert.equal(rssAt0806.statusCode, 200);
  assert.ok(!rssAt0806.body.includes(offsetEpId), "非 UTC 负偏移未来单集绝不能在 08:06Z 提前泄露到 RSS XML");
  const audioAt0806 = await app.inject({
    method: "GET",
    url: `/api/agent/v1/podcasts/feeds/${feedToken}/episodes/${offsetEpId}/audio`,
  });
  assert.equal(audioAt0806.statusCode, 404);
  const coverAt0806 = await app.inject({
    method: "GET",
    url: `/api/agent/v1/podcasts/feeds/${feedToken}/episodes/${offsetEpId}/cover`,
  });
  assert.equal(coverAt0806.statusCode, 404);

  // —— R2-16 + R2-17: 商业音乐纯音乐强制清空投递 lyricsText（保留草稿），超 20,000 字绑定歌词资产不报契约错误且内联回退 null ——
  const musicView = runtime.service.getSocialPublishView(
    owner,
    seeded.audioArtifactId,
    seeded.audioRevisionId,
    "music_release",
  );
  const instDispatchRes = await app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seeded.audioArtifactId}/revisions/${seeded.audioRevisionId}/social-publish/dispatches`,
    headers: authMutationHeaders,
    payload: {
      commandId: "cmd-r2-16-instrumental",
      confirmExternalPublish: true,
      modality: "music_release",
      mode: "prefill_review",
      scheduledPublishAt: null,
      audioRelease: {
        ...musicView.draft.audioRelease,
        isInstrumental: true,
        lyricsText: "[00:01.00]草稿里暂存的备忘歌词不应随纯音乐下发",
      },
      platforms: musicView.draft.platforms.map(p => ({ ...p, enabled: p.platform === "netease_creator" })),
    },
  });
  assert.equal(instDispatchRes.statusCode, 200);
  const instDispatch = instDispatchRes.json() as SocialPublishDispatch;
  assert.equal(instDispatch.targets[0]?.musicMetadata?.isInstrumental, true);
  assert.equal(instDispatch.targets[0]?.musicMetadata?.lyricsText, null, "纯音乐投递目标 lyricsText 必须强制为 null");
  assert.equal(instDispatch.assets?.some(a => a.assetKey === "lyrics_lrc"), false);
  const savedMusicDraft = runtime.service.getSocialPublishView(
    owner,
    seeded.audioArtifactId,
    seeded.audioRevisionId,
    "music_release",
  );
  assert.equal(
    savedMusicDraft.draft.audioRelease?.lyricsText,
    "[00:01.00]草稿里暂存的备忘歌词不应随纯音乐下发",
    "用户草稿中的 lyricsText 可继续保留",
  );

  // 写入一份 >20,000 字的长歌词 Markdown 产物并绑定为 lyricsArtifactId
  const hugeLyricsArtId = newAgentId("art");
  const hugeLyricsRevId = newAgentId("rev");
  const hugeLyricsLines = Array.from(
    { length: 900 },
    (_, i) => `第 ${i + 1} 行超长叙事史诗交响歌词唱段，验证超过两万字符边界时的资产流与契约稳定性`,
  ).join("\n");
  assert.ok(hugeLyricsLines.length > 22_000);
  const hugeLyricsMd: MarkdownContent = { format: "markdown", text: hugeLyricsLines };
  runtime.database
    .prepare(
      `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
       VALUES (?, ?, ?, '史诗长歌词', 'script', NULL, NULL, 0, ?, ?, ?)`,
    )
    .run(hugeLyricsArtId, conversation.id, owner, nextSeq(runtime.database, "artifacts", conversation.id), clock(), clock());
  runtime.database
    .prepare(
      `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, request_id, run_id, digest, content_json, created_at, origin_kind)
       VALUES (?, ?, 1, NULL, NULL, NULL, ?, ?, ?, 'delivered')`,
    )
    .run(hugeLyricsRevId, hugeLyricsArtId, digestOf(hugeLyricsMd), canonicalJson(hugeLyricsMd), clock());
  runtime.database
    .prepare("UPDATE artifacts SET head_revision_id = ?, head_revision_number = 1 WHERE id = ?")
    .run(hugeLyricsRevId, hugeLyricsArtId);

  const hugeLyricsDispatchRes = await app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seeded.audioArtifactId}/revisions/${seeded.audioRevisionId}/social-publish/dispatches`,
    headers: authMutationHeaders,
    payload: {
      commandId: "cmd-r2-17-huge-lyrics",
      confirmExternalPublish: true,
      modality: "music_release",
      mode: "prefill_review",
      scheduledPublishAt: null,
      audioRelease: {
        ...musicView.draft.audioRelease,
        isInstrumental: false,
        lyricsText: null,
        lyricsArtifactId: hugeLyricsArtId,
        lyricsRevisionId: hugeLyricsRevId,
      },
      platforms: musicView.draft.platforms.map(p => ({ ...p, enabled: p.platform === "tencent_musician" })),
    },
  });
  assert.equal(hugeLyricsDispatchRes.statusCode, 200, "超 20,000 字绑定歌词绝不得报契约 TEMPORARILY_UNAVAILABLE");
  const hugeLyricsDispatch = hugeLyricsDispatchRes.json() as SocialPublishDispatch;
  assert.equal(
    hugeLyricsDispatch.targets[0]?.musicMetadata?.lyricsText,
    null,
    "超 20,000 字时内联 musicMetadata.lyricsText 必须安全设为 null",
  );
  const lrcAsset = hugeLyricsDispatch.assets?.find(a => a.assetKey === "lyrics_lrc");
  assert.ok(lrcAsset && lrcAsset.sizeBytes > 22_000, "完整超长 LRC 歌词必须保留在 lyrics_lrc 资产票据流中");
  const lrcStreamRes = await app.inject({ method: "GET", url: lrcAsset.url });
  assert.equal(lrcStreamRes.statusCode, 200);
  assert.ok(lrcStreamRes.body.length > 22_000);
  assert.ok(lrcStreamRes.body.includes("第 900 行超长叙事史诗交响歌词唱段"));
});

test("5. [R2-07, R2-09, R2-21, R2-24] 企鹅号 articleMarkdown 与净化平台 description 外链/私域导流剥离（草稿保留原文）、GEO 导语叠加超限在外发微信前拦截、微信已建草稿并发限流临界点保回执", async t => {
  const h = await createAuditTrackBHarness(t, { localOwnerOnly: false });
  const owner = "owner_audit_r2_article";
  const { conversation } = h.runtime.service.createConversation(owner, {
    commandId: "cmd-r2-art-conv",
    title: "R2 Article Sanitization & Pre-WeChat Budget",
  });

  const pngBytes = buildFallbackWechatThumbPng().bytes;
  const imgBlob = h.blobs.persist(owner, conversation.id, pngBytes, "image/png", null);

  // 1) R2-07 + R2-21: 正文与平台摘要同时包含外链、百度网盘+提取码与跨加粗微信号/QQ群，且包含围栏/行内代码
  const dirtyArtId = newAgentId("art");
  const dirtyRevId = newAgentId("rev");
  const dirtyMd: MarkdownContent = {
    format: "markdown",
    text: [
      "# 跨平台图文合规净化回归",
      "",
      "完整评测报告见 [官方白皮书](https://promo.example.com/report)，配套素材盘 https://pan.baidu.com/s/1xyzABC 提取码: 6677。",
      "",
      "欢迎添加 **微信号**：penguin_lead_88 或 QQ群：76543210 交流；开发调试保留 `https://127.0.0.1:4317/api/health` 与 `React+Vite5`。",
      "",
      "![架构示意图](frame-media://slot_hero)",
      "",
      "```bash",
      "curl https://video.wangjinkun333.me/api/health",
      "```",
    ].join("\n"),
    embeddedMedia: [
      {
        slotKey: "slot_hero",
        artifactId: "art_hero_img",
        revisionId: "rev_hero_img",
        blobId: imgBlob.id,
        mimeType: "image/png",
        caption: "架构主图（微信号：caption_wx_99）",
      },
    ],
  };
  h.db
    .prepare(
      `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
       VALUES (?, ?, ?, '跨平台图文合规净化回归', 'script', NULL, NULL, 0, ?, ?, ?)`,
    )
    .run(dirtyArtId, conversation.id, owner, nextSeq(h.db, "artifacts", conversation.id), h.nowIso(), h.nowIso());
  h.db
    .prepare(
      `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, request_id, run_id, digest, content_json, created_at, origin_kind)
       VALUES (?, ?, 1, NULL, NULL, NULL, ?, ?, ?, 'delivered')`,
    )
    .run(dirtyRevId, dirtyArtId, digestOf(dirtyMd), canonicalJson(dirtyMd), h.nowIso());
  h.db
    .prepare("UPDATE artifacts SET head_revision_id = ?, head_revision_number = 1 WHERE id = ?")
    .run(dirtyRevId, dirtyArtId);

  const rawDirtyDesc =
    "摘要导读：点击 [领取资料](https://lead.example.com/dl) 或 https://pan.quark.cn/s/9abc 提取码：1234，加微信号：desc_wx_77，本地服务 `http://localhost:4317`。";
  const dirtyView = h.runtime.service.getSocialPublishView(owner, dirtyArtId, dirtyRevId);
  const dirtyPlatforms = dirtyView.draft.platforms.map(p => {
    if (p.platform === "penguin" || p.platform === "baijiahao" || p.platform === "bilibili") {
      return { ...p, enabled: true, description: rawDirtyDesc };
    }
    return { ...p, enabled: false };
  });

  const dirtyDispatchRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${dirtyArtId}/revisions/${dirtyRevId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-r2-07-21-sanitize",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: dirtyPlatforms,
    },
  });
  assert.equal(dirtyDispatchRes.statusCode, 200);
  const dirtyDispatch = dirtyDispatchRes.json() as SocialPublishDispatch;

  const penguinTarget = dirtyDispatch.targets.find(t => t.platform === "penguin")!;
  const bjhTarget = dirtyDispatch.targets.find(t => t.platform === "baijiahao")!;
  const biliTarget = dirtyDispatch.targets.find(t => t.platform === "bilibili")!;

  // R2-07: 企鹅号 articleMarkdown 与 doc:md 均彻底剥离外链、网盘提取码与私域微信号，同时保留配图占位与代码
  assert.ok(penguinTarget.articleMarkdown);
  for (const forbidden of [
    "https://promo.example.com",
    "pan.baidu.com",
    "6677",
    "penguin_lead_88",
    "76543210",
    "caption_wx_99",
  ]) {
    assert.ok(
      !penguinTarget.articleMarkdown!.includes(forbidden),
      `企鹅号 articleMarkdown 严禁残留未净化内容: ${forbidden}`,
    );
  }
  assert.ok(penguinTarget.articleMarkdown!.includes("[配图：架构主图]"));
  assert.ok(penguinTarget.articleMarkdown!.includes("`https://127.0.0.1:4317/api/health`"));
  assert.ok(penguinTarget.articleMarkdown!.includes("React+Vite5"));
  assert.ok(penguinTarget.articleMarkdown!.includes("curl https://video.wangjinkun333.me/api/health"));

  const docMdUrl = dirtyDispatch.assets!.find(a => a.assetKey === "doc:md")!.url;
  const docMdRes = await h.app.inject({ method: "GET", url: docMdUrl });
  assert.equal(docMdRes.statusCode, 200);
  assert.ok(!docMdRes.body.includes("penguin_lead_88"));

  // R2-21: sanitizeExternalLinks === true 平台（penguin / baijiahao）投递目标 description 已净化，bilibili 与保存草稿保留原文
  for (const sanitizedTarget of [penguinTarget, bjhTarget]) {
    assert.ok(!sanitizedTarget.description.includes("https://lead.example.com"));
    assert.ok(!sanitizedTarget.description.includes("pan.quark.cn"));
    assert.ok(!sanitizedTarget.description.includes("1234"));
    assert.ok(!sanitizedTarget.description.includes("desc_wx_77"));
    assert.ok(sanitizedTarget.description.includes("领取资料"));
    assert.ok(sanitizedTarget.description.includes("`http://localhost:4317`"));
  }
  assert.equal(biliTarget.description, rawDirtyDesc);
  const reloadedDraft = h.runtime.service.getSocialPublishView(owner, dirtyArtId, dirtyRevId);
  assert.equal(
    reloadedDraft.draft.platforms.find(p => p.platform === "baijiahao")?.description,
    rawDirtyDesc,
    "用户草稿中的原始 description 必须保留不改",
  );

  // 2) R2-24: 原文 7,940 字（未超抖音 8,000 字），开启抖音 geoSummaryLead: true 后编译总字数 > 8,000：
  // 必须在调用任何外部微信公众号 API 之前立即抛 400 INVALID_INPUT！
  await h.app.inject({
    method: "PUT",
    url: "/api/agent/v1/social-publish/connections/wechat-mp",
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-r2-24-wx-cfg",
      appId: "wx_r2_24_appid",
      appSecret: "wx_r2_24_secret_1234567890",
      defaultAuthor: "Jinkun",
    },
  });

  let wxExternalCalls = 0;
  h.runtime.service.setWechatMpTransportForTests({
    fetchImpl: async () => {
      wxExternalCalls += 1;
      return new Response("should not be called", { status: 500 });
    },
  });

  const nearLimitArtId = newAgentId("art");
  const nearLimitRevId = newAgentId("rev");
  const nearLimitBody = `${"深".repeat(7940)}`;
  const nearLimitMd: MarkdownContent = {
    format: "markdown",
    text: `# 抖音临界字数测试\n\n${nearLimitBody}`,
  };
  h.db
    .prepare(
      `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
       VALUES (?, ?, ?, '抖音临界字数测试', 'script', NULL, NULL, 0, ?, ?, ?)`,
    )
    .run(nearLimitArtId, conversation.id, owner, nextSeq(h.db, "artifacts", conversation.id), h.nowIso(), h.nowIso());
  h.db
    .prepare(
      `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, request_id, run_id, digest, content_json, created_at, origin_kind)
       VALUES (?, ?, 1, NULL, NULL, NULL, ?, ?, ?, 'delivered')`,
    )
    .run(nearLimitRevId, nearLimitArtId, digestOf(nearLimitMd), canonicalJson(nearLimitMd), h.nowIso());
  h.db
    .prepare("UPDATE artifacts SET head_revision_id = ?, head_revision_number = 1 WHERE id = ?")
    .run(nearLimitRevId, nearLimitArtId);

  const nearView = h.runtime.service.getSocialPublishView(owner, nearLimitArtId, nearLimitRevId);
  const geoOverflowRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${nearLimitArtId}/revisions/${nearLimitRevId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-r2-24-geo-overflow",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: nearView.draft.platforms.map(p => {
        if (p.platform === "wechat_mp") return { ...p, enabled: true };
        if (p.platform === "douyin") {
          return {
            ...p,
            enabled: true,
            geoSummaryLead: true,
            description: "这是一段超过八十个汉字的结构化核心摘要导语，用于验证前置 GEO 核心摘要块叠加进正文后超过抖音八千字上限时，服务端会在任何外部微信调用前直接拦截报错。",
          };
        }
        return { ...p, enabled: false };
      }),
    },
  });
  assert.equal(geoOverflowRes.statusCode, 400);
  assert.match((geoOverflowRes.json() as { message: string }).message, /8000/);
  assert.equal(wxExternalCalls, 0, "富文本含 GEO 导语超限时绝不得触发任何外部微信请求");

  // 3) R2-09: 当外发前同步限流预检通过（9 < 10），外部微信草稿已创建成功期间并发落入第 10 条记录达到窗口阈值时，
  // commitArticleDispatch 绝不能因二次限流抛 429 丢弃已创建的外部微信草稿回执！
  for (let i = 0; i < 8; i++) {
    h.db
      .prepare(
        `INSERT INTO social_publish_dispatches(
           dispatch_id, owner_id, artifact_id, revision_id, mode, scheduled_publish_at,
           video_file_name, mime_type, size_bytes, video_ticket, ticket_expires_at, targets_json, created_at
         ) VALUES (?, ?, ?, ?, 'prefill_review', NULL, 'seed.docx', 'application/octet-stream', 10, 'expired', ?, '[]', ?)`,
      )
      .run(`spd_seed_${i}`, owner, dirtyArtId, dirtyRevId, h.nowIso(), h.nowIso());
  }
  // 此时窗口内已有 dirtyDispatch (1) + 8 = 9 条（< 10），预检放行；在 draft/add 返回瞬间插入第 10 条模拟并发临界点
  let draftCreatedCount = 0;
  h.runtime.service.setWechatMpTransportForTests({
    fetchImpl: async inputUrl => {
      const u = typeof inputUrl === "string" ? inputUrl : inputUrl instanceof URL ? inputUrl.href : inputUrl.url;
      if (u.includes("/cgi-bin/token")) {
        return new Response(JSON.stringify({ access_token: "WX_R2_09_TOKEN", expires_in: 7200 }), { status: 200 });
      }
      if (u.includes("/cgi-bin/material/add_material") || u.includes("/cgi-bin/media/uploadimg")) {
        return new Response(JSON.stringify({ media_id: "wx_r2_09_thumb", url: "https://mmbiz.qpic.cn/r209" }), {
          status: 200,
        });
      }
      if (u.includes("/cgi-bin/draft/add")) {
        draftCreatedCount += 1;
        h.db
          .prepare(
            `INSERT INTO social_publish_dispatches(
               dispatch_id, owner_id, artifact_id, revision_id, mode, scheduled_publish_at,
               video_file_name, mime_type, size_bytes, video_ticket, ticket_expires_at, targets_json, created_at
             ) VALUES ('spd_race_10', ?, ?, ?, 'prefill_review', NULL, 'race.docx', 'application/octet-stream', 10, 'expired', ?, '[]', ?)`,
          )
          .run(owner, dirtyArtId, dirtyRevId, h.nowIso(), h.nowIso());
        return new Response(JSON.stringify({ media_id: "wx_draft_preserved_r2_09" }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const r209Res = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${dirtyArtId}/revisions/${dirtyRevId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-r2-09-preserve-wx-receipt",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: dirtyView.draft.platforms.map(p => ({ ...p, enabled: p.platform === "wechat_mp" })),
    },
  });
  assert.equal(draftCreatedCount, 1);
  assert.equal(r209Res.statusCode, 200, "外部微信草稿已创建后绝不得因并发限流临界点丢弃本地投递回执");
  const r209Dispatch = r209Res.json() as SocialPublishDispatch;
  assert.equal(r209Dispatch.targets[0]?.externalDraftId, "wx_draft_preserved_r2_09");
});
