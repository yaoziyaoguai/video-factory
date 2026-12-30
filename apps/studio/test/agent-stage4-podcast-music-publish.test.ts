import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { deflateSync } from "node:zlib";
import type { FastifyInstance } from "fastify";
import { buildFrameApp, redactSocialPublishTicketUrl } from "../src/server/agent/app.js";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import { rotateCredentialSecret } from "../src/server/agent/credential-cipher.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import {
  defaultSkillsRoot,
  FAUX_PROVIDER,
  FAUX_TEXT_MODEL,
  OFFLINE_QUOTE_CATALOG,
} from "../src/server/agent/offline.js";
import type { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import type {
  MediaContent,
  PodcastShowView,
  SocialPublishDispatch,
  SocialPublishTicketDispatchResponse,
  SocialPublishView,
  SubtitleCue,
} from "../src/shared/agent/generated/contracts.js";
import {
  ALL_DOMESTIC_PLATFORM_ORDER,
  DOMESTIC_PLATFORM_SPECS,
  MUSIC_DOMESTIC_PLATFORM_ORDER,
  PODCAST_DOMESTIC_PLATFORM_ORDER,
  getPlatformSpecForModality,
  platformsForModality,
} from "../src/shared/agent/social-publish-rules.js";

const UI_ORIGIN = "https://video.wangjinkun333.me";

interface Stage4PublishHarness {
  dataDir: string;
  runtime: AgentRuntime;
  app: FastifyInstance;
  db: AgentDatabase;
  blobs: ProductionBlobs;
  logs: string[];
  nowMs: () => number;
  advanceClockMs: (deltaMs: number) => void;
}

async function createStage4Harness(t: TestContext): Promise<Stage4PublishHarness> {
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-stage4-publish-"));
  let currentMs = Date.parse("2026-12-29T11:00:00.000Z");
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
          configurationRevisionId: "stage4-offline",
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

  const logs: string[] = [];
  const logStream = new Writable({
    write(chunk, _encoding, callback) {
      logs.push(chunk.toString("utf8"));
      callback();
    },
  });

  const app = buildFrameApp({
    logger: { stream: logStream, level: "info" },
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
    logs,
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

function pngCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = PNG_CRC_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(pngCrc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([lenBuf, typeBytes, data, crcBuf]);
}

function makeSquareRgbPng(size: number, rgb: [number, number, number]): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // RGB
  const rowStride = 1 + size * 3;
  const raw = Buffer.alloc(rowStride * size);
  for (let y = 0; y < size; y++) {
    const base = y * rowStride;
    raw[base] = 0;
    for (let x = 0; x < size; x++) {
      raw[base + 1 + x * 3] = rgb[0];
      raw[base + 2 + x * 3] = rgb[1];
      raw[base + 3 + x * 3] = rgb[2];
    }
  }
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeFakeAudioBytes(tag: string, byteLength = 2048): Buffer {
  const header = Buffer.from(`ID3-FRAME-STAGE4-${tag}-`, "utf8");
  const body = Buffer.alloc(Math.max(byteLength, header.length + 64));
  header.copy(body, 0);
  for (let i = header.length; i < body.length; i++) {
    body[i] = (i * 31 + tag.charCodeAt(i % tag.length)) & 0xff;
  }
  return body;
}

function seedAudioAndCompanions(
  h: Stage4PublishHarness,
  options: {
    ownerId: string;
    title?: string;
    audioMimeType?: "audio/mpeg" | "audio/wav" | "audio/mp4";
    durationMs?: number;
    cues?: SubtitleCue[];
  },
) {
  const createdAt = new Date(h.nowMs()).toISOString();
  const conv = h.runtime.service.createConversation(options.ownerId, {
    commandId: newAgentId("cmd"),
    title: options.title ?? "Stage 4 播客与商业音乐工作流",
  }).conversation;

  const audioMime = options.audioMimeType ?? "audio/mpeg";
  const durationMs = options.durationMs ?? 1_845_000;
  const masterBytes = makeFakeAudioBytes(`master-${options.ownerId}`, 4096);
  const masterBlob = h.blobs.persist(options.ownerId, conv.id, masterBytes, audioMime, durationMs);

  const instBytes = makeFakeAudioBytes(`inst-${options.ownerId}`, 3072);
  const instBlob = h.blobs.persist(options.ownerId, conv.id, instBytes, "audio/wav", durationMs);

  const showCoverBytes = makeSquareRgbPng(32, [24, 24, 28]);
  const showCoverBlob = h.blobs.persist(options.ownerId, conv.id, showCoverBytes, "image/png", null);

  const epCoverBytes = makeSquareRgbPng(32, [48, 52, 60]);
  const epCoverBlob = h.blobs.persist(options.ownerId, conv.id, epCoverBytes, "image/png", null);

  const unpinnedDraftBytes = makeFakeAudioBytes(`draft-scratch-${options.ownerId}`, 1024);
  const unpinnedDraftBlob = h.blobs.persist(options.ownerId, conv.id, unpinnedDraftBytes, "audio/mpeg", 10_000);

  const audioArtifactId = newAgentId("art");
  const audioRevisionId = newAgentId("rev");
  const subtitleArtifactId = newAgentId("art");
  const subtitleRevisionId = newAgentId("rev");

  const cues: SubtitleCue[] =
    options.cues ?? [
      { id: "cue-1", startMs: 0, endMs: 4200, speaker: "主播A", text: "欢迎收听本期创作者深度播客" },
      { id: "cue-2", startMs: 245_340, endMs: 252_000, speaker: "主播B", text: "为什么播客要用 -16 LUFS 响度标准" },
      { id: "cue-3", startMs: 3_912_340, endMs: 3_920_000, text: "超过一小时的长对谈章节与 LRC 验证 ]]> 安全闭合" },
    ];

  const insertSeededRevision = (params: {
    artifactId: string;
    revisionId: string;
    kind: "script" | "audio" | "image";
    title: string;
    originKind: "tool_auxiliary" | "production_output" | "user_upload" | "delivered";
    content: unknown;
    blobId?: string;
  }) => {
    h.db
      .prepare(
        `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, NULL, 0, ?, ?, ?)`,
      )
      .run(
        params.artifactId,
        conv.id,
        options.ownerId,
        params.title,
        params.kind,
        nextSeq(h.db, "artifacts", conv.id),
        createdAt,
        createdAt,
      );
    h.db
      .prepare(
        `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, request_id, run_id, digest, content_json, created_at, origin_kind)
         VALUES (?, ?, 1, NULL, NULL, NULL, ?, ?, ?, ?)`,
      )
      .run(
        params.revisionId,
        params.artifactId,
        digestOf(params.content),
        canonicalJson(params.content),
        createdAt,
        params.originKind,
      );
    h.db
      .prepare("UPDATE artifacts SET head_revision_id = ?, head_revision_number = 1 WHERE id = ?")
      .run(params.revisionId, params.artifactId);
    if (params.blobId) {
      h.db
        .prepare("INSERT OR IGNORE INTO revision_blob_links(revision_id, blob_id) VALUES (?, ?)")
        .run(params.revisionId, params.blobId);
    }
  };

  insertSeededRevision({
    artifactId: subtitleArtifactId,
    revisionId: subtitleRevisionId,
    kind: "script",
    title: "音频同步字幕轨",
    originKind: "tool_auxiliary",
    content: {
      format: "subtitles",
      source: { artifactId: audioArtifactId, revisionId: audioRevisionId },
      cues,
    },
  });

  const audioContent: MediaContent = {
    format: "media",
    mimeType: audioMime,
    blobId: masterBlob.id,
    durationMs,
    subtitles: {
      mode: "soft",
      track: { artifactId: subtitleArtifactId, revisionId: subtitleRevisionId },
    },
  };
  insertSeededRevision({
    artifactId: audioArtifactId,
    revisionId: audioRevisionId,
    kind: "audio",
    title: options.title ?? "EP01 创作者电台与星河回响",
    originKind: "production_output",
    content: audioContent,
    blobId: masterBlob.id,
  });

  // 伴奏音频产物
  const instArtifactId = newAgentId("art");
  const instRevisionId = newAgentId("rev");
  insertSeededRevision({
    artifactId: instArtifactId,
    revisionId: instRevisionId,
    kind: "audio",
    title: "伴奏母带 WAV",
    originKind: "user_upload",
    content: {
      format: "media",
      mimeType: "audio/wav",
      blobId: instBlob.id,
      durationMs,
    },
    blobId: instBlob.id,
  });

  // 专辑封面与单集封面图片产物
  const showCoverArtifactId = newAgentId("art");
  const showCoverRevisionId = newAgentId("rev");
  insertSeededRevision({
    artifactId: showCoverArtifactId,
    revisionId: showCoverRevisionId,
    kind: "image",
    title: "播客专辑 1400x1400 封面",
    originKind: "production_output",
    content: {
      format: "media",
      mimeType: "image/png",
      blobId: showCoverBlob.id,
      durationMs: null,
    },
    blobId: showCoverBlob.id,
  });

  const epCoverArtifactId = newAgentId("art");
  const epCoverRevisionId = newAgentId("rev");
  insertSeededRevision({
    artifactId: epCoverArtifactId,
    revisionId: epCoverRevisionId,
    kind: "image",
    title: "3000x3000 音乐与单集封面",
    originKind: "production_output",
    content: {
      format: "media",
      mimeType: "image/png",
      blobId: epCoverBlob.id,
      durationMs: null,
    },
    blobId: epCoverBlob.id,
  });

  return {
    conversationId: conv.id,
    audioArtifactId,
    audioRevisionId,
    masterBlob,
    masterBytes,
    subtitleArtifactId,
    subtitleRevisionId,
    instArtifactId,
    instRevisionId,
    instBlob,
    instBytes,
    showCoverArtifactId,
    showCoverRevisionId,
    showCoverBlob,
    showCoverBytes,
    epCoverArtifactId,
    epCoverRevisionId,
    epCoverBlob,
    epCoverBytes,
    unpinnedDraftBlob,
  };
}

test("Stage 4 [1/5] v51 迁移、23 平台规则矩阵、.lrc 时间轴字幕下载与 audio/mp4 内联预览", async t => {
  assert.equal(ALL_DOMESTIC_PLATFORM_ORDER.length, 23);
  assert.deepEqual(platformsForModality("podcast_episode"), PODCAST_DOMESTIC_PLATFORM_ORDER);
  assert.equal(PODCAST_DOMESTIC_PLATFORM_ORDER.length, 8);
  assert.deepEqual(platformsForModality("music_release"), MUSIC_DOMESTIC_PLATFORM_ORDER);
  assert.deepEqual(MUSIC_DOMESTIC_PLATFORM_ORDER, [
    "tencent_musician",
    "netease_creator",
    "douyin_musician",
  ]);
  assert.equal(DOMESTIC_PLATFORM_SPECS.douyin_musician.creatorUploadUrl, "https://musician.douyin.com");
  assert.equal(getPlatformSpecForModality("wechat_mp", "podcast_episode").channel, "browser_extension");
  assert.equal(getPlatformSpecForModality("wechat_mp", "podcast_episode").requiresOptionalPermission, true);
  assert.equal(getPlatformSpecForModality("wechat_mp", "article").channel, "server_api");
  assert.equal(getPlatformSpecForModality("wechat_mp", "image_set").channel, "server_api");

  const h = await createStage4Harness(t);
  const tables = (
    h.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('podcast_shows', 'podcast_episodes') ORDER BY name")
      .pluck()
      .all() as string[]
  );
  assert.deepEqual(tables, ["podcast_episodes", "podcast_shows"]);

  const owner = "owner_stage4_lrc";
  const seeded = seedAudioAndCompanions(h, {
    ownerId: owner,
    title: "深海实录 M4A",
    audioMimeType: "audio/mp4",
  });

  // 1) 字幕修订直接导出 LRC（含 >60 分钟时间戳 [65:12.34]）
  const lrcFromSub = await h.app.inject({
    method: "GET",
    url: `/api/agent/v1/artifacts/${seeded.subtitleArtifactId}/revisions/${seeded.subtitleRevisionId}/subtitles?format=lrc`,
    headers: { "x-test-owner": owner },
  });
  assert.equal(lrcFromSub.statusCode, 200);
  assert.match(String(lrcFromSub.headers["content-type"]), /^text\/plain/i);
  assert.match(String(lrcFromSub.headers["content-disposition"]), /\.lrc/i);
  assert.match(lrcFromSub.body, /\[00:00\.00\]主播A：欢迎收听本期创作者深度播客/);
  assert.match(lrcFromSub.body, /\[65:12\.34\]超过一小时的长对谈章节与 LRC 验证/);

  // 2) 关联字幕轨的 audio/mp4 媒体修订同样支持导出 LRC
  const lrcFromAudio = await h.app.inject({
    method: "GET",
    url: `/api/agent/v1/artifacts/${seeded.audioArtifactId}/revisions/${seeded.audioRevisionId}/subtitles?format=lrc`,
    headers: { "x-test-owner": owner },
  });
  assert.equal(lrcFromAudio.statusCode, 200);
  assert.equal(lrcFromAudio.body, lrcFromSub.body);

  // 3) audio/mp4 blob 内联流预览文件名扩展名为 .m4a
  const m4aInline = await h.app.inject({
    method: "GET",
    url: `/api/agent/v1/blobs/${seeded.masterBlob.id}/content`,
    headers: { "x-test-owner": owner },
  });
  assert.equal(m4aInline.statusCode, 200);
  assert.equal(m4aInline.headers["content-type"], "audio/mp4");
  assert.match(String(m4aInline.headers["content-disposition"]), /^inline; filename="[^"]+\.m4a"$/);
});

test("Stage 4 [2/5] ISS-10 podcast_shows.feed_token_sealed 加密落盘与主密钥轮换无明文泄漏", async t => {
  const temp = await mkdtemp(path.join(tmpdir(), "frame-stage4-cipher-"));
  const previousSecret = process.env.FRAME_CREDENTIAL_SECRET;
  t.after(async () => {
    if (previousSecret === undefined) delete process.env.FRAME_CREDENTIAL_SECRET;
    else process.env.FRAME_CREDENTIAL_SECRET = previousSecret;
    await rm(temp, { recursive: true, force: true });
  });

  const secretA = randomBytes(32).toString("base64url");
  const secretB = randomBytes(32).toString("base64url");
  process.env.FRAME_CREDENTIAL_SECRET = secretA;

  const h = await createStage4Harness(t);
  // 另建独立加密目录验证磁盘二进制与 rotateCredentialSecret
  const encDataDir = path.join(temp, "encrypted-workspace");
  const db = openAgentDatabase(encDataDir);
  t.after(() => db.close());

  const { getPodcastShowView, renderPublicPodcastFeedXml, savePodcastShow } = await import(
    "../src/server/agent/podcast-rss.js"
  );
  const ctx = {
    db,
    blobs: undefined,
    clock: () => "2026-12-29T12:00:00.000Z",
    publicOrigin: UI_ORIGIN,
  };

  const savedView = savePodcastShow(ctx, "owner_cipher", {
    commandId: "cmd_podcast_cipher_1",
    title: "密钥轮换验证播客",
    description: "验证 feed_token_sealed 纳入 rotateCredentialSecret。",
    authorName: "Jinkun",
  });
  assert.equal(savedView.configured, true);
  assert.ok(savedView.feedUrl);
  const tokenMatch = /\/podcasts\/feeds\/(pfd_[A-Za-z0-9_-]+)\/rss\.xml$/.exec(savedView.feedUrl);
  assert.ok(tokenMatch?.[1], "feedUrl 必须包含高熵 pfd_ token");
  const rawFeedToken = tokenMatch[1];

  // GET 响应严禁包含数据库内部字段 feed_token_hash 或 feed_token_sealed
  assert.equal("feed_token_hash" in savedView, false);
  assert.equal("feed_token_sealed" in savedView, false);

  const rowBefore = db
    .prepare("SELECT feed_token_hash, feed_token_sealed FROM podcast_shows WHERE owner_id = ?")
    .get("owner_cipher") as { feed_token_hash: string; feed_token_sealed: string };
  assert.ok(rowBefore.feed_token_sealed.startsWith("enc:v1:"));
  assert.equal(rowBefore.feed_token_sealed.includes(rawFeedToken), false);

  db.pragma("wal_checkpoint(TRUNCATE)");
  for (const fileName of await readdir(encDataDir)) {
    const rawBytes = await readFile(path.join(encDataDir, fileName));
    assert.equal(rawBytes.includes(Buffer.from(rawFeedToken, "utf8")), false, `${fileName} 不得含明文 feedToken`);
  }

  // 执行主密钥轮换 secretA -> secretB
  rotateCredentialSecret(db, secretA, secretB);
  const rowAfter = db
    .prepare("SELECT feed_token_hash, feed_token_sealed FROM podcast_shows WHERE owner_id = ?")
    .get("owner_cipher") as { feed_token_hash: string; feed_token_sealed: string };
  assert.equal(rowAfter.feed_token_hash, rowBefore.feed_token_hash, "轮换主密钥不得改变 feed_token_hash");
  assert.notEqual(rowAfter.feed_token_sealed, rowBefore.feed_token_sealed, "密文必须由新主密钥重加密");
  assert.ok(rowAfter.feed_token_sealed.startsWith("enc:v1:"));

  // 轮换后 owner 仍解出完全相同的 feedUrl，且公开 RSS 查询继续 100% 命中
  const afterView = getPodcastShowView(ctx, "owner_cipher");
  assert.equal(afterView.feedUrl, savedView.feedUrl);
  const xmlOut = renderPublicPodcastFeedXml(ctx, rawFeedToken);
  assert.match(xmlOut.xml, /<title>密钥轮换验证播客<\/title>/);
  void h;
});

test("Stage 4 [3/5] Podcast RSS 2.0 公开订阅源（免 Cookie GET/HEAD/206 Range/CORP: cross-origin/CDATA 转义/Token 轮换失效）与 app.ts 日志脱敏", async t => {
  const h = await createStage4Harness(t);
  const owner = "owner_podcast_rss";
  const seeded = seedAudioAndCompanions(h, {
    ownerId: owner,
    title: "EP08 创作者自托管播客架构",
    audioMimeType: "audio/mpeg",
    durationMs: 1_520_000,
  });

  // 1) 未配置 podcast_shows 时勾选 RSS 平台发起投递必须明确报错拦截（严禁静默占位）
  const initialViewRes = await h.app.inject({
    method: "GET",
    url: `/api/agent/v1/artifacts/${seeded.audioArtifactId}/revisions/${seeded.audioRevisionId}/social-publish`,
    headers: { "x-test-owner": owner },
  });
  assert.equal(initialViewRes.statusCode, 200);
  const initialView = initialViewRes.json() as SocialPublishView;
  assert.equal(initialView.draft.modality, "podcast_episode");
  assert.equal(initialView.draft.platforms.length, 8);

  const blockedDispatch = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seeded.audioArtifactId}/revisions/${seeded.audioRevisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: newAgentId("cmd"),
      confirmExternalPublish: true,
      modality: "podcast_episode",
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: initialView.draft.platforms,
    },
  });
  assert.equal(blockedDispatch.statusCode, 400);
  assert.match(blockedDispatch.body, /Podcast RSS/);

  // 2) 配置 Podcast RSS 专辑（绑定 1:1 专辑封面）
  const saveShowRes = await h.app.inject({
    method: "PUT",
    url: "/api/agent/v1/podcasts/show",
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: newAgentId("cmd"),
      title: "Frame 创作者技术电台",
      subtitle: "个人多平台视听工程实录",
      description: "探讨 AI 辅助播客、长文、套图与音乐的多端创作与自托管分发。",
      authorName: "Jinkun Wang",
      ownerEmail: "podcast@example.com",
      category: "Technology",
      language: "zh-cn",
      coverArtifactId: seeded.showCoverArtifactId,
      coverRevisionId: seeded.showCoverRevisionId,
    },
  });
  assert.equal(saveShowRes.statusCode, 200);
  const showView = saveShowRes.json() as PodcastShowView;
  assert.equal(showView.configured, true);
  assert.ok(showView.feedUrl?.startsWith(`${UI_ORIGIN}/api/agent/v1/podcasts/feeds/pfd_`));
  const feedPath = new URL(showView.feedUrl!).pathname;
  const rawToken = /\/podcasts\/feeds\/([^/]+)\/rss\.xml$/.exec(feedPath)![1]!;

  // 3) 发起混合投递：4 台 RSS 自动同步（小宇宙/喜马拉雅/小红书/微博）+ 2 台闭环扩展预填（TME声播 + 微信公众号音频页）
  const hybridPlatforms = initialView.draft.platforms.map(item => {
    if (item.platform === "xiaoyuzhou") {
      return {
        ...item,
        enabled: true,
        description: `${item.description}\n\n特殊 CDATA 边界验证：包含 ]]> 闭合符与 <script>alert(1)</script> 标签`,
      };
    }
    if (item.platform === "tme_podcast" || item.platform === "wechat_mp") {
      return { ...item, enabled: true };
    }
    return item;
  });

  const dispatchRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seeded.audioArtifactId}/revisions/${seeded.audioRevisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: newAgentId("cmd"),
      confirmExternalPublish: true,
      modality: "podcast_episode",
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: hybridPlatforms,
      audioRelease: {
        coverArtifactId: seeded.epCoverArtifactId,
        coverRevisionId: seeded.epCoverRevisionId,
      },
    },
  });
  assert.equal(dispatchRes.statusCode, 200, dispatchRes.body);
  const dispatch = dispatchRes.json() as SocialPublishDispatch;
  assert.equal(dispatch.modality, "podcast_episode");
  assert.equal(dispatch.targets.length, 6);

  const rssTargets = dispatch.targets.filter(target => target.channel === "podcast_rss");
  const extTargets = dispatch.targets.filter(target => target.channel === "browser_extension");
  assert.equal(rssTargets.length, 4);
  assert.equal(extTargets.length, 2);
  for (const target of rssTargets) {
    assert.equal(target.status, "submitted");
    assert.equal(target.rssFeedUrl, showView.feedUrl);
    assert.equal(target.targetAssetKeys, undefined);
  }
  for (const target of extTargets) {
    assert.equal(target.status, "pending");
    assert.deepEqual(target.targetAssetKeys, ["audio_master", "cover_image"]);
  }

  // 4) 免 Cookie 公开拉取 RSS XML（GET & HEAD & ETag 304）
  const rssGet = await h.app.inject({
    method: "GET",
    url: feedPath,
  });
  assert.equal(rssGet.statusCode, 200);
  assert.match(String(rssGet.headers["content-type"]), /^application\/rss\+xml;\s*charset=utf-8$/i);
  assert.equal(rssGet.headers["access-control-allow-origin"], "*");
  assert.equal(rssGet.headers["cross-origin-resource-policy"], "cross-origin");
  assert.equal(rssGet.headers["cache-control"], "public, max-age=0, must-revalidate");
  assert.ok(rssGet.headers.etag);

  const xml = rssGet.body;
  assert.match(xml, /xmlns:itunes="http:\/\/www\.itunes\.com\/dtds\/podcast-1\.0\.dtd"/);
  assert.match(xml, /xmlns:content="http:\/\/purl\.org\/rss\/1\.0\/modules\/content\/"/);
  assert.match(xml, /xmlns:atom="http:\/\/www\.w3\.org\/2005\/Atom"/);
  assert.match(xml, /<atom:link href="https:\/\/video\.wangjinkun333\.me\/api\/agent\/v1\/podcasts\/feeds\/[^"]+\/rss\.xml" rel="self"/);
  assert.match(xml, /<itunes:explicit>false<\/itunes:explicit>/);
  assert.match(xml, /<itunes:category text="Technology" \/>/);
  assert.match(xml, /<itunes:email>podcast@example\.com<\/itunes:email>/);
  assert.match(xml, /<guid isPermaLink="false">frame-podcast:/);
  assert.match(xml, new RegExp(`length="${seeded.masterBytes.length}" type="audio/mpeg"`));
  assert.match(xml, /<itunes:duration>1520<\/itunes:duration>/);
  // 验证 Markdown 转 HTML 先将 `]]>` 转义为 `]]&gt;` 且过滤裸 `<script>`
  assert.match(xml, /]]&gt;/);
  assert.equal(xml.includes("<script>alert(1)</script>"), false);

  const rssHead = await h.app.inject({
    method: "HEAD",
    url: feedPath,
  });
  assert.equal(rssHead.statusCode, 200);
  assert.equal(Number(rssHead.headers["content-length"]), Buffer.byteLength(xml, "utf8"));
  assert.equal(rssHead.body, "");

  const rss304 = await h.app.inject({
    method: "GET",
    url: feedPath,
    headers: { "if-none-match": String(rssGet.headers.etag) },
  });
  assert.equal(rss304.statusCode, 304);

  // 同时验证对含原始 `]]>` 的 shownotes_html 执行 `]]]]><![CDATA[>` 拆分防闭合逃逸
  const { wrapXmlCdata } = await import("../src/server/agent/podcast-rss.js");
  assert.equal(wrapXmlCdata("<p>raw ]]> token</p>"), "<![CDATA[<p>raw ]]]]><![CDATA[> token</p>]]>");
  h.db.prepare("UPDATE podcast_episodes SET shownotes_html = shownotes_html || '<p>raw ]]> end</p>'").run();
  const rssCdataSplitGet = await h.app.inject({ method: "GET", url: feedPath });
  assert.equal(rssCdataSplitGet.statusCode, 200);
  assert.match(rssCdataSplitGet.body, /]]]]><!\[CDATA\[>/);

  // 5) 免 Cookie 公开流式拉取 enclosure 音频（HEAD 精确 Content-Length + 206 Partial Content Range + 416 + 封面）
  const enclosureMatch = /<enclosure url="([^"]+)"/.exec(xml);
  assert.ok(enclosureMatch?.[1]);
  const audioPath = new URL(enclosureMatch[1]).pathname;

  const audioHead = await h.app.inject({
    method: "HEAD",
    url: audioPath,
  });
  assert.equal(audioHead.statusCode, 200);
  assert.equal(Number(audioHead.headers["content-length"]), seeded.masterBytes.length);
  assert.equal(audioHead.headers["accept-ranges"], "bytes");
  assert.equal(audioHead.headers["access-control-allow-origin"], "*");
  assert.equal(audioHead.headers["cross-origin-resource-policy"], "cross-origin");
  assert.equal(audioHead.body, "");

  const audioRange = await h.app.inject({
    method: "GET",
    url: audioPath,
    headers: { range: "bytes=10-137" },
  });
  assert.equal(audioRange.statusCode, 206);
  assert.equal(audioRange.headers["content-range"], `bytes 10-137/${seeded.masterBytes.length}`);
  assert.equal(Number(audioRange.headers["content-length"]), 128);
  assert.deepEqual(audioRange.rawPayload, seeded.masterBytes.subarray(10, 138));

  const audio416 = await h.app.inject({
    method: "GET",
    url: audioPath,
    headers: { range: `bytes=${seeded.masterBytes.length + 100}-${seeded.masterBytes.length + 200}` },
  });
  assert.equal(audio416.statusCode, 416);

  const showCoverGet = await h.app.inject({
    method: "GET",
    url: `/api/agent/v1/podcasts/feeds/${rawToken}/cover`,
  });
  assert.equal(showCoverGet.statusCode, 200);
  assert.equal(showCoverGet.headers["cross-origin-resource-policy"], "cross-origin");
  assert.deepEqual(showCoverGet.rawPayload, seeded.showCoverBytes);

  // 6) 无效 token 返回 404；轮换 token 后旧 token 立即 404、新 token 立即 200
  const invalidRes = await h.app.inject({
    method: "GET",
    url: "/api/agent/v1/podcasts/feeds/pfd_nonexistent_token_0000000000000000/rss.xml",
  });
  assert.equal(invalidRes.statusCode, 404);

  const rotateRes = await h.app.inject({
    method: "PUT",
    url: "/api/agent/v1/podcasts/show",
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: newAgentId("cmd"),
      title: "Frame 创作者技术电台",
      description: "探讨 AI 辅助播客、长文、套图与音乐的多端创作与自托管分发。",
      authorName: "Jinkun Wang",
      rotateFeedToken: true,
    },
  });
  assert.equal(rotateRes.statusCode, 200);
  const rotatedShow = rotateRes.json() as PodcastShowView;
  assert.notEqual(rotatedShow.feedUrl, showView.feedUrl);

  const oldFeedAfterRotate = await h.app.inject({ method: "GET", url: feedPath });
  assert.equal(oldFeedAfterRotate.statusCode, 404);
  const newFeedAfterRotate = await h.app.inject({
    method: "GET",
    url: new URL(rotatedShow.feedUrl!).pathname,
  });
  assert.equal(newFeedAfterRotate.statusCode, 200);

  // 7) app.ts 请求日志脱敏校验：绝不泄漏真实 rawToken 或轮换后新 token
  const newToken = /\/podcasts\/feeds\/([^/]+)\/rss\.xml$/.exec(rotatedShow.feedUrl!)![1]!;
  assert.equal(
    redactSocialPublishTicketUrl(`/api/agent/v1/podcasts/feeds/${rawToken}/episodes/pep_1/audio?x=1`),
    "/api/agent/v1/podcasts/feeds/[REDACTED]/episodes/pep_1/audio?x=1",
  );
  const combinedLogs = h.logs.join("");
  assert.ok(combinedLogs.includes("/api/agent/v1/podcasts/feeds/[REDACTED]/"), "请求日志必须记录脱敏后的 [REDACTED] 路径");
  assert.equal(combinedLogs.includes(rawToken), false, "请求日志严禁出现原始 feedToken");
  assert.equal(combinedLogs.includes(newToken), false, "请求日志严禁出现轮换后新 feedToken");
});

test("Stage 4 [4/5] media-retention finals 永久留存护栏：对话归档 + 31 天草稿清扫绝不误删已发布 Podcast RSS 音频与封面", async t => {
  const h = await createStage4Harness(t);
  const owner = "owner_podcast_retention";
  const seeded = seedAudioAndCompanions(h, {
    ownerId: owner,
    title: "EP09 永久留存抗清扫测试",
    audioMimeType: "audio/mpeg",
  });

  const saveShow = await h.app.inject({
    method: "PUT",
    url: "/api/agent/v1/podcasts/show",
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: newAgentId("cmd"),
      title: "长期留存测试播客",
      description: "验证会话归档与 31 天清扫不删除线上 RSS 音频与封面。",
      authorName: "Jinkun",
      coverArtifactId: seeded.showCoverArtifactId,
      coverRevisionId: seeded.showCoverRevisionId,
    },
  });
  assert.equal(saveShow.statusCode, 200);
  const showView = saveShow.json() as PodcastShowView;

  const pubView = (
    await h.app.inject({
      method: "GET",
      url: `/api/agent/v1/artifacts/${seeded.audioArtifactId}/revisions/${seeded.audioRevisionId}/social-publish`,
      headers: { "x-test-owner": owner },
    })
  ).json() as SocialPublishView;

  const dispatchRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seeded.audioArtifactId}/revisions/${seeded.audioRevisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: newAgentId("cmd"),
      confirmExternalPublish: true,
      modality: "podcast_episode",
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: pubView.draft.platforms,
      audioRelease: {
        coverArtifactId: seeded.epCoverArtifactId,
        coverRevisionId: seeded.epCoverRevisionId,
      },
    },
  });
  assert.equal(dispatchRes.statusCode, 200);

  // 归档原始创作会话并推进时钟 31 天（超过 30 天保留窗口，同时令短效分发票据过期）
  const archiveRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/conversations/${seeded.conversationId}/archive`,
    headers: studioMutationHeaders(owner),
    payload: {},
  });
  assert.equal(archiveRes.statusCode, 200);
  h.advanceClockMs(31 * 24 * 60 * 60 * 1000);

  const usageBefore = h.runtime.service.storageUsage(owner);
  const expectedPinnedFinalBytes =
    seeded.masterBytes.length + seeded.showCoverBytes.length + seeded.epCoverBytes.length;
  assert.ok(
    usageBefore.finalBytes >= expectedPinnedFinalBytes,
    `finalBytes (${usageBefore.finalBytes}) 必须包含播客音频与封面 (${expectedPinnedFinalBytes})`,
  );

  const cleanupReceipt = h.runtime.service.cleanupStorage(owner, {
    commandId: newAgentId("cmd"),
    expectedRevision: usageBefore.revision,
  });
  assert.ok(cleanupReceipt.freedBytes >= seeded.unpinnedDraftBlob.size_bytes, "未引用的草稿音频应正常释放");

  // 核查未固定草稿已被清理（purged_at IS NOT NULL），而播客主音频、专辑封面与单集封面 100% 存活！
  const draftPurged = h.db
    .prepare("SELECT purged_at FROM production_blobs WHERE id = ?")
    .pluck()
    .get(seeded.unpinnedDraftBlob.id) as string | null;
  assert.notEqual(draftPurged, null);

  for (const protectedId of [seeded.masterBlob.id, seeded.showCoverBlob.id, seeded.epCoverBlob.id]) {
    const purgedAt = h.db
      .prepare("SELECT purged_at FROM production_blobs WHERE id = ?")
      .pluck()
      .get(protectedId) as string | null;
    assert.equal(purgedAt, null, `受 finals 保护的播客资产 ${protectedId} 绝不可被 GC 清理`);
  }

  // 31 天清扫后外部播客平台依然能免 Cookie 正常拉取 RSS XML 与完整单集音频字节！
  const feedRes = await h.app.inject({
    method: "GET",
    url: new URL(showView.feedUrl!).pathname,
  });
  assert.equal(feedRes.statusCode, 200);
  const enclosureUrl = /<enclosure url="([^"]+)"/.exec(feedRes.body)?.[1];
  assert.ok(enclosureUrl);
  const audioRes = await h.app.inject({
    method: "GET",
    url: new URL(enclosureUrl).pathname,
  });
  assert.equal(audioRes.statusCode, 200);
  assert.deepEqual(audioRes.rawPayload, seeded.masterBytes);
});

test("Stage 4 [5/5] 同一音轨双模态独立草稿、商业音乐发行四件套票据（母带/伴奏/3000px封面/LRC）与跨租户/已归档越权拦截", async t => {
  const h = await createStage4Harness(t);
  const ownerA = "owner_music_a";
  const ownerB = "owner_music_b";
  const seededA = seedAudioAndCompanions(h, {
    ownerId: ownerA,
    title: "星河回响 Master",
    audioMimeType: "audio/wav",
    durationMs: 215_000,
  });
  const seededB = seedAudioAndCompanions(h, {
    ownerId: ownerB,
    title: "他人私有音轨",
    audioMimeType: "audio/wav",
  });

  // 1) 同一条音频修订分别保存 podcast_episode 与 music_release 草稿，互不覆盖
  const podcastInit = (
    await h.app.inject({
      method: "GET",
      url: `/api/agent/v1/artifacts/${seededA.audioArtifactId}/revisions/${seededA.audioRevisionId}/social-publish?modality=podcast_episode`,
      headers: { "x-test-owner": ownerA },
    })
  ).json() as SocialPublishView;
  assert.equal(podcastInit.draft.modality, "podcast_episode");

  const musicInit = (
    await h.app.inject({
      method: "GET",
      url: `/api/agent/v1/artifacts/${seededA.audioArtifactId}/revisions/${seededA.audioRevisionId}/social-publish?modality=music_release`,
      headers: { "x-test-owner": ownerA },
    })
  ).json() as SocialPublishView;
  assert.equal(musicInit.draft.modality, "music_release");
  assert.equal(musicInit.draft.platforms.length, 3);

  const editedPodcastPlatforms = podcastInit.draft.platforms.map(p =>
    p.platform === "xiaoyuzhou" ? { ...p, title: "定制播客单集标题 EP01" } : p,
  );
  const savePodcastRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seededA.audioArtifactId}/revisions/${seededA.audioRevisionId}/social-publish/draft`,
    headers: studioMutationHeaders(ownerA),
    payload: {
      commandId: newAgentId("cmd"),
      modality: "podcast_episode",
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: editedPodcastPlatforms,
    },
  });
  assert.equal(savePodcastRes.statusCode, 200);

  const editedMusicPlatforms = musicInit.draft.platforms.map(p =>
    p.platform === "douyin_musician" ? { ...p, title: "星河回响（炙热星河首发）" } : p,
  );
  const saveMusicRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seededA.audioArtifactId}/revisions/${seededA.audioRevisionId}/social-publish/draft`,
    headers: studioMutationHeaders(ownerA),
    payload: {
      commandId: newAgentId("cmd"),
      modality: "music_release",
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: editedMusicPlatforms,
      audioRelease: {
        coverArtifactId: seededA.epCoverArtifactId,
        coverRevisionId: seededA.epCoverRevisionId,
        instrumentalArtifactId: seededA.instArtifactId,
        instrumentalRevisionId: seededA.instRevisionId,
        lyricsArtifactId: seededA.subtitleArtifactId,
        lyricsRevisionId: seededA.subtitleRevisionId,
        lyricist: "Jinkun",
        composer: "Flow Music",
        arranger: "Frame Studio",
        singer: "Jinkun",
        genre: "Synthwave",
        isInstrumental: false,
        isAiGenerated: true,
      },
    },
  });
  assert.equal(saveMusicRes.statusCode, 200);

  // 切回 podcast_episode 验证之前保存的播客标题毫发无损，再切回 music_release 验证音乐草稿与 audioRelease 亦独立保留
  const reloadPodcast = (
    await h.app.inject({
      method: "GET",
      url: `/api/agent/v1/artifacts/${seededA.audioArtifactId}/revisions/${seededA.audioRevisionId}/social-publish?modality=podcast_episode`,
      headers: { "x-test-owner": ownerA },
    })
  ).json() as SocialPublishView;
  assert.equal(
    reloadPodcast.draft.platforms.find(p => p.platform === "xiaoyuzhou")?.title,
    "定制播客单集标题 EP01",
  );

  const reloadMusic = (
    await h.app.inject({
      method: "GET",
      url: `/api/agent/v1/artifacts/${seededA.audioArtifactId}/revisions/${seededA.audioRevisionId}/social-publish?modality=music_release`,
      headers: { "x-test-owner": ownerA },
    })
  ).json() as SocialPublishView;
  assert.equal(
    reloadMusic.draft.platforms.find(p => p.platform === "douyin_musician")?.title,
    "星河回响（炙热星河首发）",
  );
  assert.equal(reloadMusic.draft.audioRelease?.composer, "Flow Music");

  // 2) 发起 music_release 四件套分发并校验 4 张受控 /asset 票据与 musicMetadata
  const musicDispatchRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seededA.audioArtifactId}/revisions/${seededA.audioRevisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(ownerA),
    payload: {
      commandId: newAgentId("cmd"),
      confirmExternalPublish: true,
      modality: "music_release",
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: reloadMusic.draft.platforms,
      audioRelease: reloadMusic.draft.audioRelease,
    },
  });
  assert.equal(musicDispatchRes.statusCode, 200, musicDispatchRes.body);
  const musicDispatch = musicDispatchRes.json() as SocialPublishDispatch;
  assert.equal(musicDispatch.modality, "music_release");
  assert.ok(musicDispatch.assets);
  assert.deepEqual(
    musicDispatch.assets.map(a => ({ assetKey: a.assetKey, role: a.role })),
    [
      { assetKey: "audio_master", role: "audio_master" },
      { assetKey: "audio_instrumental", role: "audio_inst" },
      { assetKey: "cover_image", role: "poster" },
      { assetKey: "lyrics_lrc", role: "lyrics_lrc" },
    ],
  );

  const douyinTarget = musicDispatch.targets.find(t => t.platform === "douyin_musician");
  assert.ok(douyinTarget);
  assert.equal(douyinTarget.creatorUploadUrl, "https://musician.douyin.com");
  assert.deepEqual(douyinTarget.targetAssetKeys, [
    "audio_master",
    "audio_instrumental",
    "cover_image",
    "lyrics_lrc",
  ]);
  assert.equal(douyinTarget.musicMetadata?.lyricist, "Jinkun");
  assert.equal(douyinTarget.musicMetadata?.genre, "Synthwave");
  assert.equal(douyinTarget.musicMetadata?.isAiGenerated, true);

  // 通过扩展权威票据读取 dispatch 与 .lrc 资产字节流
  const ticketDispatch = (
    await h.app.inject({
      method: "GET",
      url: musicDispatch.dispatchTicketUrl!,
      headers: { origin: "https://musician.douyin.com" },
    })
  );
  assert.equal(ticketDispatch.statusCode, 200);
  const ticketBody = ticketDispatch.json() as SocialPublishTicketDispatchResponse;
  assert.equal(ticketBody.dispatch.assets?.length, 4);

  const lrcAsset = musicDispatch.assets.find(a => a.assetKey === "lyrics_lrc")!;
  const lrcStreamRes = await h.app.inject({
    method: "GET",
    url: lrcAsset.url,
    headers: { origin: "https://y.tencent.com" },
  });
  assert.equal(lrcStreamRes.statusCode, 200);
  assert.match(lrcStreamRes.body, /\[ti:/);
  assert.match(lrcStreamRes.body, /\[ar:Jinkun\]/);
  assert.match(lrcStreamRes.body, /\[00:00\.00\]/);

  // 3) 跨租户越权拦截：ownerA 引用 ownerB 的封面/伴奏/歌词，以及 ownerB 读取 ownerA 的播客配置
  const crossShowRes = await h.app.inject({
    method: "PUT",
    url: "/api/agent/v1/podcasts/show",
    headers: studioMutationHeaders(ownerA),
    payload: {
      commandId: newAgentId("cmd"),
      title: "越权封面测试",
      description: "尝试绑定他人封面",
      authorName: "Owner A",
      coverArtifactId: seededB.epCoverArtifactId,
      coverRevisionId: seededB.epCoverRevisionId,
    },
  });
  assert.equal(crossShowRes.statusCode, 404);

  const crossInstRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seededA.audioArtifactId}/revisions/${seededA.audioRevisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(ownerA),
    payload: {
      commandId: newAgentId("cmd"),
      confirmExternalPublish: true,
      modality: "music_release",
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: reloadMusic.draft.platforms,
      audioRelease: {
        instrumentalArtifactId: seededB.instArtifactId,
        instrumentalRevisionId: seededB.instRevisionId,
      },
    },
  });
  assert.equal(crossInstRes.statusCode, 404);

  // 已归档（purged_at IS NOT NULL）的伴奏资产同样被严格拒绝
  h.db
    .prepare("UPDATE production_blobs SET purged_at = ? WHERE id = ?")
    .run("2026-12-29T12:00:00.000Z", seededA.instBlob.id);
  const purgedInstRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seededA.audioArtifactId}/revisions/${seededA.audioRevisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(ownerA),
    payload: {
      commandId: newAgentId("cmd"),
      confirmExternalPublish: true,
      modality: "music_release",
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: reloadMusic.draft.platforms,
      audioRelease: {
        instrumentalArtifactId: seededA.instArtifactId,
        instrumentalRevisionId: seededA.instRevisionId,
      },
    },
  });
  assert.equal(purgedInstRes.statusCode, 410);
});
