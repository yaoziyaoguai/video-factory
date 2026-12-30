import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import Database from "better-sqlite3";
import { buildFrameApp, redactSocialPublishTicketUrl } from "../src/server/agent/app.js";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { configureCredentialCipher, rotateCredentialSecret } from "../src/server/agent/credential-cipher.js";
import { MIGRATIONS, openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import {
  clearExtractedFrameCache,
  clearProbeVideoCache,
  probeImageFile,
} from "../src/server/agent/media-probe.js";
import {
  defaultSkillsRoot,
  FAUX_PROVIDER,
  FAUX_TEXT_MODEL,
  OFFLINE_QUOTE_CATALOG,
} from "../src/server/agent/offline.js";
import type { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import {
  DOMESTIC_CREATOR_ORIGINS,
  hashSocialPublishTicket,
  isAllowedSocialPublishTicketOrigin,
  redactSensitiveSecrets,
  resolveSocialPublishTicketTtlMs,
  SOCIAL_PUBLISH_LARGE_TICKET_TTL_MS,
  SOCIAL_PUBLISH_TICKET_TTL_MS,
} from "../src/server/agent/social-publish.js";
import { trimAgentHistory } from "../src/server/agent/history-trim.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import { createPasswordHash } from "../src/server/auth.js";
import type {
  MediaContent,
  SocialPublishDispatch,
  SocialPublishDraft,
  SocialPublishPlatformCopy,
  SocialPublishTicketDispatchResponse,
  SocialPublishView,
  SubtitleTrack,
} from "../src/shared/agent/generated/contracts.js";
import {
  ALLOWED_BILIBILI_TIDS,
  DOMESTIC_PLATFORM_ORDER,
  DOMESTIC_PLATFORM_SPECS,
  EXTENDED_DOMESTIC_PLATFORMS,
  PRIMARY_DOMESTIC_PLATFORMS,
  WEIXIN_CHANNELS_TITLE_PATTERN,
  countChars,
  isValidTopicTag,
  sanitizeTopicTag,
  validateSocialPublishPlatforms,
} from "../src/shared/agent/social-publish-rules.js";

const runExec = promisify(execFile);
const UI_ORIGIN = "http://localhost:5173";

async function makeMinimalMp4(outFile: string, durationSec = 3): Promise<Buffer> {
  await runExec("ffmpeg", [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    `color=c=0x1864ab:s=360x640:r=15:d=${durationSec}`,
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=440:sample_rate=48000:duration=${durationSec}`,
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-movflags",
    "+faststart",
    outFile,
  ]);
  return readFile(outFile);
}

interface Harness {
  dataDir: string;
  runtime: AgentRuntime;
  app: FastifyInstance;
  db: AgentDatabase;
  blobs: ProductionBlobs;
  nowMs: () => number;
  advanceClockMs: (deltaMs: number) => void;
  close: () => Promise<void>;
}

async function createSocialPublishHarness(t: TestContext): Promise<Harness> {
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-social-publish-"));
  let currentMs = Date.parse("2026-12-27T02:00:00.000Z");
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
          configurationRevisionId: "increment-a-offline",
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

  // 通过 x-test-owner 模拟多用户会话鉴权；不带该头时返回 null，用于严密验证短效票据免 Cookie 读取与常规路由 401 隔离。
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

  const close = async () => {
    clearProbeVideoCache();
    clearExtractedFrameCache();
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  };
  t.after(close);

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
    close,
  };
}

function seedVideoWithSubtitlesAndScript(params: {
  db: AgentDatabase;
  blobs: ProductionBlobs;
  ownerId: string;
  conversationId: string;
  videoBytes: Buffer;
  workTitle?: string;
  artifactTitle: string;
  durationMs?: number;
  width?: number;
  height?: number;
  cues?: SubtitleTrack["cues"];
  scriptMarkdown?: string;
  finalized?: boolean;
  nowIso: string;
}): {
  workId: string | null;
  artifactId: string;
  revisionId: string;
  blobId: string;
  scriptArtifactId?: string;
  scriptRevisionId?: string;
} {
  const {
    db,
    blobs,
    ownerId,
    conversationId,
    videoBytes,
    workTitle,
    artifactTitle,
    durationMs = 3000,
    width = 1080,
    height = 1920,
    cues,
    scriptMarkdown,
    finalized = false,
    nowIso,
  } = params;

  const workRow = workTitle
    ? createWork(db, nowIso, { ownerId, conversationId }, workTitle)
    : null;
  const workId = workRow?.id ?? null;

  let scriptRef: { artifactId: string; revisionId: string; digest: string } | undefined;
  if (scriptMarkdown) {
    const scriptArtId = newAgentId("art");
    const scriptRevId = newAgentId("rev");
    const scriptContent = { format: "markdown" as const, markdown: scriptMarkdown };
    const scriptDigest = digestOf(scriptContent);
    db.prepare(
      `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'script', ?, NULL, 0, ?, ?, ?)`,
    ).run(scriptArtId, conversationId, ownerId, "分镜旁白脚本", workId, nextSeq(db, "artifacts", conversationId), nowIso, nowIso);
    db.prepare(
      `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, request_id, run_id, digest, content_json, created_at, origin_kind)
       VALUES (?, ?, 1, NULL, NULL, NULL, ?, ?, ?, 'delivered')`,
    ).run(scriptRevId, scriptArtId, scriptDigest, canonicalJson(scriptContent), nowIso);
    db.prepare("UPDATE artifacts SET head_revision_id = ?, head_revision_number = 1 WHERE id = ?").run(scriptRevId, scriptArtId);
    scriptRef = { artifactId: scriptArtId, revisionId: scriptRevId, digest: scriptDigest };
  }

  const blob = blobs.persist(ownerId, conversationId, videoBytes, "video/mp4", durationMs);
  const videoArtId = newAgentId("art");
  const videoRevId = newAgentId("rev");

  let subtitleTrackRef: { artifactId: string; revisionId: string } | undefined;
  if (cues && cues.length > 0) {
    const subArtId = newAgentId("art");
    const subRevId = newAgentId("rev");
    const subContent: SubtitleTrack = {
      format: "subtitles",
      source: { artifactId: videoArtId, revisionId: videoRevId },
      alignment: "local_asr",
      stylePreset: "clean_bottom",
      cues,
    };
    const subDigest = digestOf(subContent);
    db.prepare(
      `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'script', ?, NULL, 0, ?, ?, ?)`,
    ).run(subArtId, conversationId, ownerId, "成片字幕轨", workId, nextSeq(db, "artifacts", conversationId), nowIso, nowIso);
    db.prepare(
      `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, request_id, run_id, digest, content_json, created_at, origin_kind)
       VALUES (?, ?, 1, NULL, NULL, NULL, ?, ?, ?, 'delivered')`,
    ).run(subRevId, subArtId, subDigest, canonicalJson(subContent), nowIso);
    db.prepare("UPDATE artifacts SET head_revision_id = ?, head_revision_number = 1 WHERE id = ?").run(subRevId, subArtId);
    subtitleTrackRef = { artifactId: subArtId, revisionId: subRevId };
  }

  const mediaContent: MediaContent = {
    format: "media",
    blobId: blob.id,
    mimeType: "video/mp4",
    durationMs,
    upload: {
      fileName: "final-cut.mp4",
      sizeBytes: blob.size_bytes,
      rights: "owned_or_licensed",
      width,
      height,
      hasAudio: true,
    },
    ...(subtitleTrackRef ? { subtitles: { track: subtitleTrackRef, mode: "burn_in" } } : {}),
  };
  const mediaDigest = digestOf(mediaContent);
  const creationBinding = scriptRef
    ? {
        workId: workId ?? "work-standalone",
        groupId: "grp-video",
        itemId: "item-video",
        purpose: "final" as const,
        inputSources: [{ kind: "artifact_revision" as const, ...scriptRef }],
        reviewInputs: [],
      }
    : null;

  db.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'video', ?, NULL, 0, ?, ?, ?)`,
  ).run(videoArtId, conversationId, ownerId, artifactTitle, workId, nextSeq(db, "artifacts", conversationId), nowIso, nowIso);
  db.prepare(
    `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, request_id, run_id, digest, content_json, creation_binding_json, created_at, origin_kind)
     VALUES (?, ?, 1, NULL, NULL, NULL, ?, ?, ?, ?, 'production_output')`,
  ).run(
    videoRevId,
    videoArtId,
    mediaDigest,
    canonicalJson(mediaContent),
    creationBinding ? canonicalJson(creationBinding) : null,
    nowIso,
  );
  db.prepare("UPDATE artifacts SET head_revision_id = ?, head_revision_number = 1 WHERE id = ?").run(videoRevId, videoArtId);

  if (finalized && workId) {
    const subject = {
      kind: "artifact_revision",
      artifactId: videoArtId,
      revisionId: videoRevId,
      digest: mediaDigest,
    };
    db.prepare(
      `INSERT INTO work_review_confirmations(
         id, owner_id, conversation_id, subject_scope, work_id, group_id, item_id, action, subject_json, source_kind, source_id, created_at
       ) VALUES (?, ?, ?, 'work_item', ?, 'grp-video', 'item-video', 'finalize_video', ?, 'pi_tool', 'tc-finalize', ?)`,
    ).run(newAgentId("confirm"), ownerId, conversationId, workId, canonicalJson(subject), nowIso);
  }

  return {
    workId,
    artifactId: videoArtId,
    revisionId: videoRevId,
    blobId: blob.id,
    ...(scriptRef ? { scriptArtifactId: scriptRef.artifactId, scriptRevisionId: scriptRef.revisionId } : {}),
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

test("1. Migration v47 建表与初稿合成：视频号 6-16 字清洗、字幕时间轴提取、B站分区智能匹配、定稿识别与 GET 零写库", async t => {
  const h = await createSocialPublishHarness(t);
  const mp4Path = path.join(h.dataDir, "sample.mp4");
  const videoBytes = await makeMinimalMp4(mp4Path, 3);

  // 确认 v47 迁移与四张新表均已落地
  assert.equal(
    h.db.prepare("SELECT COUNT(*) FROM agent_schema_migrations WHERE version = 47").pluck().get(),
    1,
  );
  for (const table of [
    "social_publish_drafts",
    "social_publish_dispatches",
    "social_publish_tickets",
    "social_publish_command_receipts",
  ]) {
    const exists = h.db
      .prepare("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?")
      .pluck()
      .get(table);
    assert.equal(exists, 1, `missing table ${table}`);
  }

  const ownerA = "owner-a";
  const conv = h.runtime.service.createConversation(ownerA, {
    commandId: "cmd-conv-1",
    title: "五平台分发测试",
  }).conversation;
  const nowIso = new Date(h.nowMs()).toISOString();

  // 场景 A：带复杂标点超长标题 + AI/代码主题 + 字幕轨 + 已定稿
  const aiSeed = seedVideoWithSubtitlesAndScript({
    db: h.db,
    blobs: h.blobs,
    ownerId: ownerA,
    conversationId: conv.id,
    videoBytes,
    workTitle: "【AI重磅】用代码打造自动视频剪辑工作流！效率暴涨300%！！！",
    artifactTitle: "成片输出",
    durationMs: 65_000,
    width: 1080,
    height: 1920,
    cues: [
      { id: "cue-1", startMs: 0, endMs: 4200, text: "今天带你用 AI Agent 搭建全自动剪辑流水线。" },
      { id: "cue-2", startMs: 12_500, endMs: 18_000, text: "第一步在本地完成音画对齐与字幕提取。" },
      { id: "cue-3", startMs: 38_000, endMs: 45_000, text: "最后一键分发到国内五大视频创作者后台。" },
    ],
    scriptMarkdown: "# AI 自动剪辑实战\n通过 #开源工具 与大模型代码协同，把繁琐后期压缩到几分钟。",
    finalized: true,
    nowIso,
  });

  const getRes = await h.app.inject({
    method: "GET",
    url: `/api/agent/v1/artifacts/${aiSeed.artifactId}/revisions/${aiSeed.revisionId}/social-publish`,
    headers: { "x-test-owner": ownerA },
  });
  assert.equal(getRes.statusCode, 200);
  const view = getRes.json() as SocialPublishView;

  // GET 不落库
  assert.equal(
    h.db.prepare("SELECT COUNT(*) FROM social_publish_drafts WHERE artifact_id = ?").pluck().get(aiSeed.artifactId),
    0,
  );

  assert.equal(view.draft.finalized, true);
  assert.equal(view.draft.mode, "prefill_review");
  assert.equal(view.draft.scheduledPublishAt, null);
  assert.equal(view.draft.width, 1080);
  assert.equal(view.draft.height, 1920);
  assert.equal(view.draft.sizeBytes, videoBytes.length);
  assert.deepEqual(view.recentDispatches, []);
  assert.deepEqual(
    view.draft.platforms.map(p => p.platform),
    [...DOMESTIC_PLATFORM_ORDER],
  );
  assert.equal(
    validateSocialPublishPlatforms(view.draft.platforms, {
      requireAtLeastOneEnabled: true,
      durationMs: view.draft.durationMs,
    }).length,
    0,
  );

  const weixin = view.draft.platforms.find(p => p.platform === "weixin_channels")!;
  assert.ok(countChars(weixin.title) >= 6 && countChars(weixin.title) <= 16);
  assert.ok(WEIXIN_CHANNELS_TITLE_PATTERN.test(weixin.title), `unexpected weixin title: ${weixin.title}`);
  assert.ok(weixin.tags.length <= 3 && weixin.tags.every(t => !t.includes("#")));

  const bilibili = view.draft.platforms.find(p => p.platform === "bilibili")!;
  assert.equal(bilibili.bilibiliTid, 230); // AI/代码 -> 科技 · 软件应用 / AI
  assert.ok(bilibili.tags.length >= 2);
  assert.match(bilibili.description, /00:00\s+今天带你用 AI Agent/);
  assert.match(bilibili.description, /00:12\s+第一步在本地完成音画对齐/);
  assert.match(bilibili.description, /00:38\s+最后一键分发到国内五大视频/);

  // 场景 B：极短标题（< 6 字且含非法符号）+ 旅行缆车主题 + 未定稿 -> 视频号自动补足到 6-16 字，B站匹配 250 出行分区
  const shortTravelSeed = seedVideoWithSubtitlesAndScript({
    db: h.db,
    blobs: h.blobs,
    ownerId: ownerA,
    conversationId: conv.id,
    videoBytes,
    artifactTitle: "缆车！",
    finalized: false,
    nowIso,
  });
  const shortView = h.runtime.service.getSocialPublishView(
    ownerA,
    shortTravelSeed.artifactId,
    shortTravelSeed.revisionId,
  );
  assert.equal(shortView.draft.finalized, false);
  const shortWx = shortView.draft.platforms.find(p => p.platform === "weixin_channels")!;
  assert.ok(countChars(shortWx.title) >= 6 && countChars(shortWx.title) <= 16);
  assert.ok(WEIXIN_CHANNELS_TITLE_PATTERN.test(shortWx.title));
  const shortBili = shortView.draft.platforms.find(p => p.platform === "bilibili")!;
  assert.equal(shortBili.bilibiliTid, 250);

  // 非视频修订（markdown 脚本）访问 social-publish 抛 400 INVALID_INPUT
  const nonVideoRes = await h.app.inject({
    method: "GET",
    url: `/api/agent/v1/artifacts/${aiSeed.scriptArtifactId!}/revisions/${aiSeed.scriptRevisionId!}/social-publish`,
    headers: { "x-test-owner": ownerA },
  });
  assert.equal(nonVideoRes.statusCode, 400);
  assert.equal((nonVideoRes.json() as { code: string }).code, "INVALID_INPUT");
});

test("2. 草稿保存、重置与五平台业务规则拒绝（视频号过短/非法符号、零启用投递、定时不足 2 小时、缺少 confirmExternalPublish）", async t => {
  const h = await createSocialPublishHarness(t);
  const mp4Path = path.join(h.dataDir, "draft-check.mp4");
  const videoBytes = await makeMinimalMp4(mp4Path, 4);

  const owner = "owner-draft";
  const conv = h.runtime.service.createConversation(owner, {
    commandId: "cmd-conv-draft",
    title: "草稿与校验测试",
  }).conversation;
  const seed = seedVideoWithSubtitlesAndScript({
    db: h.db,
    blobs: h.blobs,
    ownerId: owner,
    conversationId: conv.id,
    videoBytes,
    workTitle: "杭州西湖手冲咖啡探店记录",
    artifactTitle: "咖啡成片",
    durationMs: 4000,
    nowIso: new Date(h.nowMs()).toISOString(),
  });

  const initial = h.runtime.service.getSocialPublishView(owner, seed.artifactId, seed.revisionId);
  assert.equal(initial.draft.platforms.find(p => p.platform === "bilibili")!.bilibiliTid, 215); // 美食/咖啡 -> 215 (美食记录)

  // 1) 保存自定义草稿（草稿保存允许全部暂时取消勾选 enabled: false，也支持合法定时 > 2h）
  const validScheduleIso = new Date(h.nowMs() + 3 * 60 * 60 * 1000).toISOString();
  const editedPlatforms = initial.draft.platforms.map(item =>
    item.platform === "douyin"
      ? { ...item, title: "手冲咖啡探店自定义标题", tags: ["杭州咖啡", "探店Vlog"], posterAtMs: 1500 }
      : { ...item, enabled: false },
  ) as SocialPublishDraft["platforms"];

  const saveRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seed.artifactId}/revisions/${seed.revisionId}/social-publish/draft`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-save-draft-1",
      mode: "auto_submit",
      scheduledPublishAt: validScheduleIso,
      platforms: editedPlatforms,
    },
  });
  assert.equal(saveRes.statusCode, 200);
  const savedView = saveRes.json() as SocialPublishView;
  assert.equal(savedView.draft.mode, "auto_submit");
  assert.equal(savedView.draft.scheduledPublishAt, validScheduleIso);
  assert.equal(savedView.draft.platforms[0].title, "手冲咖啡探店自定义标题");
  assert.equal(savedView.draft.platforms[1]!.enabled, false);

  // 再次 GET 返回已保存草稿
  const reread = h.runtime.service.getSocialPublishView(owner, seed.artifactId, seed.revisionId);
  assert.equal(reread.draft.mode, "auto_submit");
  assert.equal(reread.draft.platforms[0].title, "手冲咖啡探店自定义标题");

  // 2) resetToGenerated: true 重新用本地智能提炼器生成 12 平台初稿（主力 5 启用 + 扩展 7 默认不勾选）并落库返回
  const resetRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seed.artifactId}/revisions/${seed.revisionId}/social-publish/draft`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-reset-draft-1",
      mode: savedView.draft.mode,
      scheduledPublishAt: savedView.draft.scheduledPublishAt,
      platforms: savedView.draft.platforms,
      resetToGenerated: true,
    },
  });
  assert.equal(resetRes.statusCode, 200);
  const resetView = resetRes.json() as SocialPublishView;
  assert.equal(resetView.draft.mode, "prefill_review");
  assert.equal(resetView.draft.scheduledPublishAt, null);
  assert.ok(
    resetView.draft.platforms.every(p =>
      (PRIMARY_DOMESTIC_PLATFORMS as readonly string[]).includes(p.platform)
        ? p.enabled === true
        : p.enabled === false,
    ),
  );
  assert.deepEqual(resetView.draft.platforms, initial.draft.platforms);

  // 3) 校验拒绝：微信视频号短标题过短（< 6 字）
  const tooShortWx = initial.draft.platforms.map(p =>
    p.platform === "weixin_channels" ? { ...p, title: "好喝咖啡" } : p,
  );
  const shortWxRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seed.artifactId}/revisions/${seed.revisionId}/social-publish/draft`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-bad-wx-short",
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: tooShortWx,
    },
  });
  assert.equal(shortWxRes.statusCode, 400);
  assert.equal((shortWxRes.json() as { code: string }).code, "INVALID_INPUT");
  assert.match((shortWxRes.json() as { message: string }).message, /6–16/);

  // 4) 校验拒绝：微信视频号短标题包含非法标点（感叹号 / 逗号 / 方括号）
  const badPunctWx = initial.draft.platforms.map(p =>
    p.platform === "weixin_channels" ? { ...p, title: "【杭州手冲咖啡】太香了！" } : p,
  );
  const punctWxRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seed.artifactId}/revisions/${seed.revisionId}/social-publish/draft`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-bad-wx-punct",
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: badPunctWx,
    },
  });
  assert.equal(punctWxRes.statusCode, 400);
  assert.equal((punctWxRes.json() as { code: string }).code, "INVALID_INPUT");
  assert.match((punctWxRes.json() as { message: string }).message, /标点符号/);

  // 5) 校验拒绝：创建外发投递时未勾选任何平台
  const allDisabled: SocialPublishPlatformCopy[] = initial.draft.platforms.map(p => ({ ...p, enabled: false }));
  const zeroEnabledRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seed.artifactId}/revisions/${seed.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-bad-zero-enabled",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: allDisabled,
    },
  });
  assert.equal(zeroEnabledRes.statusCode, 400);
  assert.equal((zeroEnabledRes.json() as { code: string }).code, "INVALID_INPUT");
  assert.match((zeroEnabledRes.json() as { message: string }).message, /至少勾选一个/);

  // 6) 校验拒绝：定时发布不足 2 小时（当前 + 45 分钟）
  const tooSoonIso = new Date(h.nowMs() + 45 * 60 * 1000).toISOString();
  const tooSoonRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seed.artifactId}/revisions/${seed.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-bad-schedule-soon",
      confirmExternalPublish: true,
      mode: "auto_submit",
      scheduledPublishAt: tooSoonIso,
      platforms: initial.draft.platforms,
    },
  });
  assert.equal(tooSoonRes.statusCode, 400);
  assert.equal((tooSoonRes.json() as { code: string }).code, "INVALID_INPUT");
  assert.match((tooSoonRes.json() as { message: string }).message, /2 小时/);

  // 7) 校验拒绝：未传 confirmExternalPublish: true（漏传或传 false）
  for (const badConfirm of [
    {
      commandId: "cmd-no-confirm-missing",
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: initial.draft.platforms,
    },
    {
      commandId: "cmd-no-confirm-false",
      confirmExternalPublish: false,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: initial.draft.platforms,
    },
  ]) {
    const noConfirmRes = await h.app.inject({
      method: "POST",
      url: `/api/agent/v1/artifacts/${seed.artifactId}/revisions/${seed.revisionId}/social-publish/dispatches`,
      headers: studioMutationHeaders(owner),
      payload: badConfirm,
    });
    assert.equal(noConfirmRes.statusCode, 400);
    assert.equal((noConfirmRes.json() as { code: string }).code, "INVALID_INPUT");
    assert.match((noConfirmRes.json() as { message: string }).message, /confirmExternalPublish/);
  }

  // 8) 校验拒绝：posterAtMs 超出成片时长
  const outOfRangePoster = initial.draft.platforms.map(p =>
    p.platform === "douyin" ? { ...p, posterAtMs: 9999 } : p,
  );
  const badPosterRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seed.artifactId}/revisions/${seed.revisionId}/social-publish/draft`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-bad-poster-ms",
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: outOfRangePoster,
    },
  });
  assert.equal(badPosterRes.statusCode, 400);
  assert.equal((badPosterRes.json() as { code: string }).code, "INVALID_INPUT");
});

test("3. 幂等重放与冲突 409、跨用户 404 隔离、票据免 Cookie 全文 200 / Range 206 / 海报抽帧、GET CORS 白名单与 403 拦截、16 分钟过期 410 与回执状态流转", async t => {
  const h = await createSocialPublishHarness(t);
  const mp4Path = path.join(h.dataDir, "dispatch-video.mp4");
  const videoBytes = await makeMinimalMp4(mp4Path, 3);

  const ownerA = "owner-alpha";
  const ownerB = "owner-beta";
  const convA = h.runtime.service.createConversation(ownerA, {
    commandId: "cmd-conv-alpha",
    title: "分发投递会话",
  }).conversation;

  const nowIso = new Date(h.nowMs()).toISOString();
  const seedA1 = seedVideoWithSubtitlesAndScript({
    db: h.db,
    blobs: h.blobs,
    ownerId: ownerA,
    conversationId: convA.id,
    videoBytes,
    workTitle: "西湖日落航拍延时成片",
    artifactTitle: "成片 v1",
    durationMs: 3000,
    finalized: true,
    nowIso,
  });
  const seedA2 = seedVideoWithSubtitlesAndScript({
    db: h.db,
    blobs: h.blobs,
    ownerId: ownerA,
    conversationId: convA.id,
    videoBytes,
    artifactTitle: "另一条视频修订",
    durationMs: 3000,
    nowIso,
  });

  const baseView = h.runtime.service.getSocialPublishView(ownerA, seedA1.artifactId, seedA1.revisionId);
  // 启用抖音、视频号、B站三个平台（关闭小红书和快手，同时验证部分平台投递与回执平台范围校验）
  const selectedPlatforms = baseView.draft.platforms.map(p => {
    if (p.platform === "xiaohongshu" || p.platform === "kuaishou") {
      return { ...p, enabled: false };
    }
    if (p.platform === "douyin") {
      return { ...p, posterAtMs: 500 };
    }
    return p;
  }) as SocialPublishDraft["platforms"];

  const dispatchPayload = {
    commandId: "cmd-dispatch-1",
    confirmExternalPublish: true as const,
    mode: "prefill_review" as const,
    scheduledPublishAt: null,
    platforms: selectedPlatforms,
  };

  // —— 创建外发投递 ——
  const createRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seedA1.artifactId}/revisions/${seedA1.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(ownerA),
    payload: dispatchPayload,
  });
  assert.equal(createRes.statusCode, 200);
  const dispatch = createRes.json() as SocialPublishDispatch;
  assert.ok(dispatch.dispatchId.startsWith("spd-"));
  assert.equal(dispatch.targets.length, 3);
  assert.deepEqual(
    dispatch.targets.map(target => target.platform),
    ["douyin", "weixin_channels", "bilibili"],
  );
  assert.ok(dispatch.targets.every(target => target.status === "pending" && target.note === null));
  assert.match(dispatch.videoUrl, /^\/api\/agent\/v1\/social-publish\/tickets\/tkt_[A-Za-z0-9_-]{32}\/video$/);
  for (const target of dispatch.targets) {
    assert.match(target.posterUrl, /^\/api\/agent\/v1\/social-publish\/tickets\/tkt_[A-Za-z0-9_-]{32}\/poster$/);
  }
  assert.equal(dispatch.ticketExpiresAt, new Date(h.nowMs() + 15 * 60 * 1000).toISOString());

  // —— 幂等重放：相同 ownerId + commandId + 相同载荷原样返回同一 dispatch，不重复写库 ——
  const replayRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seedA1.artifactId}/revisions/${seedA1.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(ownerA),
    payload: dispatchPayload,
  });
  assert.equal(replayRes.statusCode, 200);
  assert.deepEqual(replayRes.json(), dispatch);
  assert.equal(
    h.db.prepare("SELECT COUNT(*) FROM social_publish_dispatches WHERE owner_id = ?").pluck().get(ownerA),
    1,
  );
  assert.equal(
    h.db.prepare("SELECT COUNT(*) FROM social_publish_tickets WHERE dispatch_id = ?").pluck().get(dispatch.dispatchId),
    1 + 1 + 1 + 3, // 1 个权威 dispatch 票据 + 1 个视频票据 + 1 个通用 asset 票据 + 3 个启用平台封面票据
  );

  // —— 幂等冲突 409：同 commandId 但不同载荷 ——
  const conflictBodyRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seedA1.artifactId}/revisions/${seedA1.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(ownerA),
    payload: {
      ...dispatchPayload,
      mode: "auto_submit",
    },
  });
  assert.equal(conflictBodyRes.statusCode, 409);
  assert.equal((conflictBodyRes.json() as { code: string }).code, "IDEMPOTENCY_CONFLICT");

  // —— 不同 scope_key 复用同一局部 commandId 各自独立（如不同产物修订、或 saveDraft vs createDispatch），同 scope_key 异参仍报 409 ——
  const sameCmdOtherTargetRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seedA2.artifactId}/revisions/${seedA2.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(ownerA),
    payload: dispatchPayload,
  });
  assert.equal(sameCmdOtherTargetRes.statusCode, 200);
  const otherTargetDispatch = sameCmdOtherTargetRes.json() as SocialPublishDispatch;
  assert.notEqual(otherTargetDispatch.dispatchId, dispatch.dispatchId);

  const sameCmdDraftScopeRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seedA1.artifactId}/revisions/${seedA1.revisionId}/social-publish/draft`,
    headers: studioMutationHeaders(ownerA),
    payload: {
      commandId: dispatchPayload.commandId,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: selectedPlatforms,
    },
  });
  assert.equal(sameCmdDraftScopeRes.statusCode, 200);

  // —— 跨用户 404 隔离：ownerB 访问 ownerA 的视图、保存草稿、创建投递、回写回执一律 404 ——
  const crossGetRes = await h.app.inject({
    method: "GET",
    url: `/api/agent/v1/artifacts/${seedA1.artifactId}/revisions/${seedA1.revisionId}/social-publish`,
    headers: { "x-test-owner": ownerB },
  });
  assert.equal(crossGetRes.statusCode, 404);
  assert.equal((crossGetRes.json() as { code: string }).code, "NOT_FOUND");

  const crossDraftRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seedA1.artifactId}/revisions/${seedA1.revisionId}/social-publish/draft`,
    headers: studioMutationHeaders(ownerB),
    payload: {
      commandId: "cmd-cross-draft",
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: selectedPlatforms,
    },
  });
  assert.equal(crossDraftRes.statusCode, 404);
  assert.equal((crossDraftRes.json() as { code: string }).code, "NOT_FOUND");

  const crossDispatchRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seedA1.artifactId}/revisions/${seedA1.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(ownerB),
    payload: {
      ...dispatchPayload,
      commandId: "cmd-cross-dispatch",
    },
  });
  assert.equal(crossDispatchRes.statusCode, 404);
  assert.equal((crossDispatchRes.json() as { code: string }).code, "NOT_FOUND");

  const crossReceiptRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/social-publish/dispatches/${dispatch.dispatchId}/receipts`,
    headers: studioMutationHeaders(ownerB),
    payload: {
      commandId: "cmd-cross-receipt",
      platform: "douyin",
      status: "opened",
      note: null,
    },
  });
  assert.equal(crossReceiptRes.statusCode, 404);
  assert.equal((crossReceiptRes.json() as { code: string }).code, "NOT_FOUND");

  // 对照验证：未带鉴权头访问常规路由返回 401
  const unauthViewRes = await h.app.inject({
    method: "GET",
    url: `/api/agent/v1/artifacts/${seedA1.artifactId}/revisions/${seedA1.revisionId}/social-publish`,
  });
  assert.equal(unauthViewRes.statusCode, 401);

  // —— 票据免 Cookie 读取视频：全文 200 与 Range 206 ——
  const fullVideoRes = await h.app.inject({
    method: "GET",
    url: dispatch.videoUrl,
    headers: {
      origin: "https://creator.douyin.com",
    },
  });
  assert.equal(fullVideoRes.statusCode, 200);
  assert.equal(fullVideoRes.headers["content-type"], "video/mp4");
  assert.equal(fullVideoRes.headers["accept-ranges"], "bytes");
  assert.equal(fullVideoRes.headers["access-control-allow-origin"], "https://creator.douyin.com");
  assert.equal(fullVideoRes.headers["access-control-allow-private-network"], "true");
  assert.equal(Number(fullVideoRes.headers["content-length"]), videoBytes.length);
  assert.ok(fullVideoRes.rawPayload.equals(videoBytes));

  // Range 分段拉取 206（无 Cookie、带扩展 Origin）
  const rangeRes = await h.app.inject({
    method: "GET",
    url: dispatch.videoUrl,
    headers: {
      origin: "chrome-extension://abc",
      range: "bytes=16-79",
    },
  });
  assert.equal(rangeRes.statusCode, 206);
  assert.equal(rangeRes.headers["access-control-allow-origin"], "chrome-extension://abc");
  assert.equal(rangeRes.headers["content-range"], `bytes 16-79/${videoBytes.length}`);
  assert.equal(Number(rangeRes.headers["content-length"]), 64);
  assert.ok(rangeRes.rawPayload.equals(videoBytes.subarray(16, 80)));

  // —— 票据免 Cookie 读取封面海报（真实 FFmpeg MJPEG 抽帧 + ETag 304 协商） ——
  const douyinPosterUrl = dispatch.targets[0].posterUrl;
  const posterRes = await h.app.inject({
    method: "GET",
    url: douyinPosterUrl,
    headers: {
      origin: "chrome-extension://abc",
    },
  });
  assert.equal(posterRes.statusCode, 200);
  assert.equal(posterRes.headers["content-type"], "image/jpeg");
  assert.equal(posterRes.headers["access-control-allow-origin"], "chrome-extension://abc");
  assert.ok(posterRes.rawPayload.length > 100);
  assert.equal(posterRes.rawPayload[0], 0xff);
  assert.equal(posterRes.rawPayload[1], 0xd8);
  const posterTmpPath = path.join(h.dataDir, "extracted-poster.jpg");
  await import("node:fs/promises").then(fs => fs.writeFile(posterTmpPath, posterRes.rawPayload));
  const probedPoster = await probeImageFile(posterTmpPath);
  assert.equal(probedPoster.mimeType, "image/jpeg");
  assert.ok(probedPoster.width > 0 && probedPoster.height > 0);

  const poster304Res = await h.app.inject({
    method: "GET",
    url: douyinPosterUrl,
    headers: {
      "if-none-match": String(posterRes.headers.etag),
    },
  });
  assert.equal(poster304Res.statusCode, 304);

  // 视频票据与封面票据类型严格隔离：用视频票据读 /poster 或用封面票据读 /video 均返回 404
  const swappedUrl = dispatch.videoUrl.replace(/\/video$/, "/poster");
  const swappedRes = await h.app.inject({ method: "GET", url: swappedUrl });
  assert.equal(swappedRes.statusCode, 404);

  // 未知第三方站点 GET 拦截返回 403 FORBIDDEN
  const evilGetRes = await h.app.inject({
    method: "GET",
    url: dispatch.videoUrl,
    headers: {
      origin: "https://evil.example.com",
    },
  });
  assert.equal(evilGetRes.statusCode, 403);
  assert.equal((evilGetRes.json() as { code: string }).code, "FORBIDDEN");

  // —— 回执回写状态流转（pending -> opened -> uploading -> prefilled -> submitted / failed） ——
  for (const [stepIdx, status] of (["opened", "uploading", "prefilled", "submitted"] as const).entries()) {
    h.advanceClockMs(1000);
    const receiptPayload = {
      commandId: `cmd-receipt-douyin-${stepIdx}`,
      platform: "douyin" as const,
      status,
      note: status === "submitted" ? "已在抖音创作者后台完成投递" : null,
    };
    const recRes = await h.app.inject({
      method: "POST",
      url: `/api/agent/v1/social-publish/dispatches/${dispatch.dispatchId}/receipts`,
      headers: studioMutationHeaders(ownerA),
      payload: receiptPayload,
    });
    assert.equal(recRes.statusCode, 200);
    const updated = recRes.json() as SocialPublishDispatch;
    const douyinTarget = updated.targets.find(item => item.platform === "douyin")!;
    assert.equal(douyinTarget.status, status);
    assert.equal(douyinTarget.note, receiptPayload.note);

    if (status === "submitted") {
      // 幂等重放回执回写
      const recReplay = await h.app.inject({
        method: "POST",
        url: `/api/agent/v1/social-publish/dispatches/${dispatch.dispatchId}/receipts`,
        headers: studioMutationHeaders(ownerA),
        payload: receiptPayload,
      });
      assert.equal(recReplay.statusCode, 200);
      assert.deepEqual(recReplay.json(), updated);

      // 同 commandId 异参冲突 409
      const recConflict = await h.app.inject({
        method: "POST",
        url: `/api/agent/v1/social-publish/dispatches/${dispatch.dispatchId}/receipts`,
        headers: studioMutationHeaders(ownerA),
        payload: { ...receiptPayload, status: "failed" },
      });
      assert.equal(recConflict.statusCode, 409);
      assert.equal((recConflict.json() as { code: string }).code, "IDEMPOTENCY_CONFLICT");
    }
  }

  // 另一个目标平台流转至 failed 并记录错误原因
  const failReceiptRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/social-publish/dispatches/${dispatch.dispatchId}/receipts`,
    headers: studioMutationHeaders(ownerA),
    payload: {
      commandId: "cmd-receipt-wx-fail",
      platform: "weixin_channels",
      status: "failed",
      note: "微信视频号登录态已过期，请扫码登录后重试。",
    },
  });
  assert.equal(failReceiptRes.statusCode, 200);
  const afterFail = failReceiptRes.json() as SocialPublishDispatch;
  assert.equal(afterFail.targets.find(item => item.platform === "weixin_channels")!.status, "failed");

  // 未包含在本次 dispatch.targets 中的平台（如已取消勾选的 kuaishou）抛 400 INVALID_INPUT
  const unscheduledPlatformRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/social-publish/dispatches/${dispatch.dispatchId}/receipts`,
    headers: studioMutationHeaders(ownerA),
    payload: {
      commandId: "cmd-receipt-not-in-targets",
      platform: "kuaishou",
      status: "opened",
      note: null,
    },
  });
  assert.equal(unscheduledPlatformRes.statusCode, 400);
  assert.equal((unscheduledPlatformRes.json() as { code: string }).code, "INVALID_INPUT");

  // GET 视图 recentDispatches 反映最新回执状态
  const viewWithDispatches = h.runtime.service.getSocialPublishView(ownerA, seedA1.artifactId, seedA1.revisionId);
  assert.equal(viewWithDispatches.recentDispatches.length, 1);
  assert.equal(viewWithDispatches.recentDispatches[0]!.dispatchId, dispatch.dispatchId);
  assert.equal(
    viewWithDispatches.recentDispatches[0]!.targets.find(t => t.platform === "douyin")!.status,
    "submitted",
  );
  assert.equal(
    viewWithDispatches.recentDispatches[0]!.targets.find(t => t.platform === "weixin_channels")!.status,
    "failed",
  );

  // —— 时钟推进 16 分钟后（总超过 15 分钟有效期），视频、封面与权威投递查询票据统一失效返回 410 CURSOR_EXPIRED ——
  h.advanceClockMs(16 * 60 * 1000);

  const expiredVideoRes = await h.app.inject({
    method: "GET",
    url: dispatch.videoUrl,
    headers: { origin: "https://creator.douyin.com" },
  });
  assert.equal(expiredVideoRes.statusCode, 410);
  assert.equal((expiredVideoRes.json() as { code: string }).code, "CURSOR_EXPIRED");

  const expiredPosterRes = await h.app.inject({
    method: "GET",
    url: douyinPosterUrl,
    headers: { origin: "chrome-extension://abc" },
  });
  assert.equal(expiredPosterRes.statusCode, 410);
  assert.equal((expiredPosterRes.json() as { code: string }).code, "CURSOR_EXPIRED");

  const expiredDispatchRes = await h.app.inject({
    method: "GET",
    url: dispatch.videoUrl.replace(/\/video$/, "/dispatch"),
    headers: { origin: "chrome-extension://abc" },
  });
  assert.equal(expiredDispatchRes.statusCode, 410);
  assert.equal((expiredDispatchRes.json() as { code: string }).code, "CURSOR_EXPIRED");
});

test("4. 票据 CORS OPTIONS 预检：放行受信任创作者后台与浏览器扩展返回 204，拦截未知第三方站点返回 403", async t => {
  const h = await createSocialPublishHarness(t);
  const mp4Path = path.join(h.dataDir, "preflight.mp4");
  const videoBytes = await makeMinimalMp4(mp4Path, 2);

  const owner = "owner-cors";
  const conv = h.runtime.service.createConversation(owner, {
    commandId: "cmd-conv-cors",
    title: "CORS 预检测试",
  }).conversation;
  const seed = seedVideoWithSubtitlesAndScript({
    db: h.db,
    blobs: h.blobs,
    ownerId: owner,
    conversationId: conv.id,
    videoBytes,
    artifactTitle: "CORS 测试视频",
    nowIso: new Date(h.nowMs()).toISOString(),
  });
  const initial = h.runtime.service.getSocialPublishView(owner, seed.artifactId, seed.revisionId);
  const dispatch = await h.runtime.service.createSocialPublishDispatch(owner, seed.artifactId, seed.revisionId, {
    commandId: "cmd-cors-dispatch",
    confirmExternalPublish: true,
    mode: "prefill_review",
    scheduledPublishAt: null,
    platforms: initial.draft.platforms,
  });

  for (const trustedOrigin of ["https://creator.douyin.com", "chrome-extension://abc"]) {
    for (const targetUrl of [dispatch.videoUrl, dispatch.targets[0].posterUrl]) {
      const preflightRes = await h.app.inject({
        method: "OPTIONS",
        url: targetUrl,
        headers: {
          origin: trustedOrigin,
          "access-control-request-method": "GET",
          "access-control-request-headers": "Range",
        },
      });
      assert.equal(preflightRes.statusCode, 204);
      assert.equal(preflightRes.headers["access-control-allow-origin"], trustedOrigin);
      assert.match(String(preflightRes.headers["access-control-allow-methods"]), /GET/);
    }
  }

  const evilOptionsRes = await h.app.inject({
    method: "OPTIONS",
    url: dispatch.videoUrl,
    headers: {
      origin: "https://evil.example.com",
      "access-control-request-method": "GET",
    },
  });
  assert.equal(evilOptionsRes.statusCode, 403);
  assert.equal((evilOptionsRes.json() as { code: string }).code, "FORBIDDEN");

  // 非法扩展 Origin（含路径斜杠或域名点号）一律拒绝返回 403，绝不反射到 CORS 头
  for (const forgedExtOrigin of [
    "chrome-extension://bad/path",
    "chrome-extension://evil.com",
    "moz-extension://bad/path",
    "chrome-extension://",
  ]) {
    for (const method of ["OPTIONS", "GET"] as const) {
      const forgedRes = await h.app.inject({
        method,
        url: dispatch.videoUrl,
        headers: { origin: forgedExtOrigin },
      });
      assert.equal(forgedRes.statusCode, 403, `expected 403 for ${method} ${forgedExtOrigin}`);
      assert.equal((forgedRes.json() as { code: string }).code, "FORBIDDEN");
      assert.equal(forgedRes.headers["access-control-allow-origin"], undefined);
    }
  }

  // localOwnerOnly: true 下非环回地址（如局域网 192.168.1.50）访问票据 /video、/poster 及 OPTIONS 均返回 403 FORBIDDEN
  for (const [method, targetUrl] of [
    ["GET", dispatch.videoUrl],
    ["GET", dispatch.targets[0].posterUrl],
    ["OPTIONS", dispatch.videoUrl],
  ] as const) {
    const lanRes = await h.app.inject({
      method,
      url: targetUrl,
      remoteAddress: "192.168.1.50",
      headers: { origin: "https://creator.douyin.com" },
    });
    assert.equal(lanRes.statusCode, 403, `expected 403 from non-loopback for ${method} ${targetUrl}`);
    assert.equal((lanRes.json() as { code: string }).code, "FORBIDDEN");
  }
});

test("5. 审计回归：回执乱序状态单调防倒退、不同 dispatchId 局部 commandId 隔离、无时长视频首帧封面边界与过期票据自动清扫", async t => {
  const h = await createSocialPublishHarness(t);
  const mp4Path = path.join(h.dataDir, "audit-reg.mp4");
  const videoBytes = await makeMinimalMp4(mp4Path, 2);

  const owner = "owner-audit";
  const conv = h.runtime.service.createConversation(owner, {
    commandId: "cmd-conv-audit",
    title: "审计回归会话",
  }).conversation;

  // 1) durationMs 为 null 与 0 的视频：允许默认封面抽首帧（0ms），拒绝任何非 null posterAtMs
  for (const zeroOrNullDuration of [null, 0] as const) {
    const nowIso = new Date(h.nowMs()).toISOString();
    const blob = h.blobs.persist(owner, conv.id, videoBytes, "video/mp4", zeroOrNullDuration);
    const artId = newAgentId("art");
    const revId = newAgentId("rev");
    const content: MediaContent = {
      format: "media",
      blobId: blob.id,
      mimeType: "video/mp4",
      durationMs: zeroOrNullDuration,
    };
    const digest = digestOf(content);
    h.db
      .prepare(
        `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'video', NULL, NULL, 0, ?, ?, ?)`,
      )
      .run(artId, conv.id, owner, "无时长视频成片", nextSeq(h.db, "artifacts", conv.id), nowIso, nowIso);
    h.db
      .prepare(
        `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, request_id, run_id, digest, content_json, created_at, origin_kind)
         VALUES (?, ?, 1, NULL, NULL, NULL, ?, ?, ?, 'production_output')`,
      )
      .run(revId, artId, digest, canonicalJson(content), nowIso);
    h.db.prepare("UPDATE artifacts SET head_revision_id = ?, head_revision_number = 1 WHERE id = ?").run(revId, artId);

    const view = h.runtime.service.getSocialPublishView(owner, artId, revId);
    assert.equal(view.draft.durationMs, zeroOrNullDuration);

    // 传入非 null posterAtMs 被拒绝（400 INVALID_INPUT）
    const withNonNullPoster = view.draft.platforms.map(p =>
      p.platform === "douyin" ? { ...p, posterAtMs: 200 } : p,
    );
    const badDraftRes = await h.app.inject({
      method: "POST",
      url: `/api/agent/v1/artifacts/${artId}/revisions/${revId}/social-publish/draft`,
      headers: studioMutationHeaders(owner),
      payload: {
        commandId: `cmd-null-dur-bad-${String(zeroOrNullDuration)}`,
        mode: "prefill_review",
        scheduledPublishAt: null,
        platforms: withNonNullPoster,
      },
    });
    assert.equal(badDraftRes.statusCode, 400);
    assert.equal((badDraftRes.json() as { code: string }).code, "INVALID_INPUT");

    // 默认 posterAtMs: null 允许创建投递并成功抽取 0ms 首帧 JPEG 封面
    const okDispatch = await h.runtime.service.createSocialPublishDispatch(owner, artId, revId, {
      commandId: `cmd-null-dur-ok-${String(zeroOrNullDuration)}`,
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: view.draft.platforms,
    });
    const posterRes = await h.app.inject({
      method: "GET",
      url: okDispatch.targets[0].posterUrl,
    });
    assert.equal(posterRes.statusCode, 200);
    assert.equal(posterRes.headers["content-type"], "image/jpeg");
    assert.equal(posterRes.rawPayload[0], 0xff);
    assert.equal(posterRes.rawPayload[1], 0xd8);

    // 若数据库历史票据含非零 poster_at_ms，在无时长 blob 上读取也抛 400 INVALID_INPUT（而 poster_at_ms = 0 允许首帧）
    const posterTicket = okDispatch.targets[0].posterUrl.split("/").at(-2)!;
    const posterTicketHash = hashSocialPublishTicket(posterTicket);
    h.db.prepare("UPDATE social_publish_tickets SET poster_at_ms = 0 WHERE ticket = ?").run(posterTicketHash);
    const zeroPointRes = await h.app.inject({ method: "GET", url: okDispatch.targets[0].posterUrl });
    assert.equal(zeroPointRes.statusCode, 200);

    h.db.prepare("UPDATE social_publish_tickets SET poster_at_ms = 500 WHERE ticket = ?").run(posterTicketHash);
    const nonZeroPointRes = await h.app.inject({ method: "GET", url: okDispatch.targets[0].posterUrl });
    assert.equal(nonZeroPointRes.statusCode, 400);
    assert.equal((nonZeroPointRes.json() as { code: string }).code, "INVALID_INPUT");
  }

  // 2) 回执状态机单调防倒退 + 不同 dispatchId 复用同一局部 commandId 互不冲突
  const seed = seedVideoWithSubtitlesAndScript({
    db: h.db,
    blobs: h.blobs,
    ownerId: owner,
    conversationId: conv.id,
    videoBytes,
    artifactTitle: "乱序回执与清扫测试",
    durationMs: 2000,
    nowIso: new Date(h.nowMs()).toISOString(),
  });
  const basePlatforms = h.runtime.service.getSocialPublishView(owner, seed.artifactId, seed.revisionId).draft.platforms;

  const d1 = await h.runtime.service.createSocialPublishDispatch(owner, seed.artifactId, seed.revisionId, {
    commandId: "cmd-d1",
    confirmExternalPublish: true,
    mode: "prefill_review",
    scheduledPublishAt: null,
    platforms: basePlatforms,
  });
  const d2 = await h.runtime.service.createSocialPublishDispatch(owner, seed.artifactId, seed.revisionId, {
    commandId: "cmd-d2",
    confirmExternalPublish: true,
    mode: "prefill_review",
    scheduledPublishAt: null,
    platforms: basePlatforms,
  });

  // 不同 dispatchId 使用相同局部 commandId "local-step-1" 互不冲突；同 dispatchId 篡改载荷仍报 409
  const r1 = h.runtime.service.recordSocialPublishReceipt(owner, d1.dispatchId, {
    commandId: "local-step-1",
    platform: "douyin",
    status: "prefilled",
    note: "已填好文案",
  });
  assert.equal(r1.targets.find(t => t.platform === "douyin")!.status, "prefilled");

  const r2 = h.runtime.service.recordSocialPublishReceipt(owner, d2.dispatchId, {
    commandId: "local-step-1",
    platform: "douyin",
    status: "opened",
    note: "已打开页面",
  });
  assert.equal(r2.targets.find(t => t.platform === "douyin")!.status, "opened");

  const r1Conflict = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/social-publish/dispatches/${d1.dispatchId}/receipts`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "local-step-1",
      platform: "douyin",
      status: "uploading",
      note: "同 scope 篡改载荷",
    },
  });
  assert.equal(r1Conflict.statusCode, 409);
  assert.equal((r1Conflict.json() as { code: string }).code, "IDEMPOTENCY_CONFLICT");

  // d1 的 douyin 已处于 prefilled：迟到的 opened / uploading 不得将其倒退回旧状态
  for (const lateBeforePrefilled of ["opened", "uploading"] as const) {
    const afterLate = h.runtime.service.recordSocialPublishReceipt(owner, d1.dispatchId, {
      commandId: `cmd-late-${lateBeforePrefilled}`,
      platform: "douyin",
      status: lateBeforePrefilled,
      note: "迟到的旧进度事件",
    });
    const douyinTarget = afterLate.targets.find(t => t.platform === "douyin")!;
    assert.equal(douyinTarget.status, "prefilled");
    assert.equal(douyinTarget.note, "已填好文案");
  }

  // d1 的 douyin 推进至 submitted 后：迟到的 prefilled / failed / opened 均不得覆盖回退 submitted
  const afterSubmit = h.runtime.service.recordSocialPublishReceipt(owner, d1.dispatchId, {
    commandId: "cmd-advance-submitted",
    platform: "douyin",
    status: "submitted",
    note: "已正式提交发布",
  });
  assert.equal(afterSubmit.targets.find(t => t.platform === "douyin")!.status, "submitted");

  for (const lateAfterSubmit of ["prefilled", "failed", "opened", "pending"] as const) {
    const guarded = h.runtime.service.recordSocialPublishReceipt(owner, d1.dispatchId, {
      commandId: `cmd-after-submit-${lateAfterSubmit}`,
      platform: "douyin",
      status: lateAfterSubmit,
      note: "迟到异常事件",
    });
    const douyinTarget = guarded.targets.find(t => t.platform === "douyin")!;
    assert.equal(douyinTarget.status, "submitted");
    assert.equal(douyinTarget.note, "已正式提交发布");
  }

  // 3) 过期票据自动清扫：推进时钟 16 分钟使既有票据全部过期后，新建一次投递应将旧过期票据从表中清除
  const ticketsBeforeAdvance = Number(
    h.db.prepare("SELECT COUNT(*) FROM social_publish_tickets").pluck().get(),
  );
  assert.ok(ticketsBeforeAdvance >= 12);

  h.advanceClockMs(16 * 60 * 1000);
  const d3 = await h.runtime.service.createSocialPublishDispatch(owner, seed.artifactId, seed.revisionId, {
    commandId: "cmd-d3-sweep",
    confirmExternalPublish: true,
    mode: "prefill_review",
    scheduledPublishAt: null,
    platforms: basePlatforms,
  });

  const remainingDispatchIds = h.db
    .prepare("SELECT DISTINCT dispatch_id FROM social_publish_tickets")
    .pluck()
    .all() as string[];
  assert.deepEqual(remainingDispatchIds, [d3.dispatchId]);
});

test("6. 权威投递回源端点 GET/OPTIONS /tickets/:ticket/dispatch 与精确路由免鉴权边界", async t => {
  const h = await createSocialPublishHarness(t);
  const mp4Path = path.join(h.dataDir, "dispatch-auth.mp4");
  const videoBytes = await makeMinimalMp4(mp4Path, 3);

  const owner = "owner-dispatch-endpoint";
  const conv = h.runtime.service.createConversation(owner, {
    commandId: "cmd-conv-dispatch-ep",
    title: "权威回源端点测试",
  }).conversation;
  const seed = seedVideoWithSubtitlesAndScript({
    db: h.db,
    blobs: h.blobs,
    ownerId: owner,
    conversationId: conv.id,
    videoBytes,
    workTitle: "高燃影视剪辑混剪合集",
    artifactTitle: "成片",
    durationMs: 3000,
    nowIso: new Date(h.nowMs()).toISOString(),
  });

  const view = h.runtime.service.getSocialPublishView(owner, seed.artifactId, seed.revisionId);
  const scheduleIso = new Date(h.nowMs() + 4 * 60 * 60 * 1000).toISOString();
  const dispatch = await h.runtime.service.createSocialPublishDispatch(owner, seed.artifactId, seed.revisionId, {
    commandId: "cmd-create-auth-dispatch",
    confirmExternalPublish: true,
    mode: "auto_submit",
    scheduledPublishAt: scheduleIso,
    platforms: view.draft.platforms,
  });

  const videoTicket = dispatch.videoUrl.split("/").at(-2)!;
  const posterTicket = dispatch.targets[0].posterUrl.split("/").at(-2)!;
  const dispatchUrl = `/api/agent/v1/social-publish/tickets/${videoTicket}/dispatch`;

  // 1) OPTIONS 预检放行白名单，拦截未知站点
  const okOptions = await h.app.inject({
    method: "OPTIONS",
    url: dispatchUrl,
    headers: { origin: "chrome-extension://ext123" },
  });
  assert.equal(okOptions.statusCode, 204);
  assert.equal(okOptions.headers["access-control-allow-origin"], "chrome-extension://ext123");

  const badOptions = await h.app.inject({
    method: "OPTIONS",
    url: dispatchUrl,
    headers: { origin: "https://attacker.example.com" },
  });
  assert.equal(badOptions.statusCode, 403);

  // 2) 免会话读取权威投递参数返回精确 { dispatch }
  const okGet = await h.app.inject({
    method: "GET",
    url: dispatchUrl,
    headers: { origin: "chrome-extension://ext123" },
  });
  assert.equal(okGet.statusCode, 200);
  const body = okGet.json() as SocialPublishTicketDispatchResponse;
  assert.deepEqual(body, { dispatch });
  assert.equal(body.dispatch.mode, "auto_submit");
  assert.equal(body.dispatch.scheduledPublishAt, scheduleIso);
  assert.equal(body.dispatch.targets.find(x => x.platform === "bilibili")!.bilibiliTid, 183);

  // 3) 恶意 Origin 被拒 403
  const badOriginGet = await h.app.inject({
    method: "GET",
    url: dispatchUrl,
    headers: { origin: "https://attacker.example.com" },
  });
  assert.equal(badOriginGet.statusCode, 403);

  // 4) 封面票据访问 /dispatch 必须返回 404
  const posterAsDispatch = await h.app.inject({
    method: "GET",
    url: `/api/agent/v1/social-publish/tickets/${posterTicket}/dispatch`,
  });
  assert.equal(posterAsDispatch.statusCode, 404);
  assert.equal((posterAsDispatch.json() as { code: string }).code, "NOT_FOUND");

  // 5) 未知或格式错误票据返回 404
  for (const badTicket of ["tkt_nonexistent_0123456789abcdef01234567", "short"]) {
    const unknownRes = await h.app.inject({
      method: "GET",
      url: `/api/agent/v1/social-publish/tickets/${badTicket}/dispatch`,
    });
    assert.equal(unknownRes.statusCode, 404);
  }

  // 6) 精确免鉴权路由匹配：/tickets/ 下的非声明子路径绝不绕过会话鉴权，返回 401 UNAUTHENTICATED
  for (const nonTicketRoute of [
    "/api/agent/v1/social-publish/tickets/anything/other",
    "/api/agent/v1/social-publish/tickets/a/b/video",
    "/api/agent/v1/social-publish/tickets/anything",
  ]) {
    const res = await h.app.inject({ method: "GET", url: nonTicketRoute });
    assert.equal(res.statusCode, 401, `expected 401 for ${nonTicketRoute}`);
    assert.equal((res.json() as { code: string }).code, "UNAUTHENTICATED");
  }

  // 7) 过期后返回 410 CURSOR_EXPIRED
  h.advanceClockMs(16 * 60 * 1000);
  const expiredRes = await h.app.inject({ method: "GET", url: dispatchUrl });
  assert.equal(expiredRes.statusCode, 410);
  assert.equal((expiredRes.json() as { code: string }).code, "CURSOR_EXPIRED");
});

test("7. P1-10 B站叶子分区映射与白名单校验、P1-11 凭据脱敏正反向用例及标签码点/UTF-16 统一边界", async t => {
  const h = await createSocialPublishHarness(t);
  const mp4Path = path.join(h.dataDir, "rules-check.mp4");
  const videoBytes = await makeMinimalMp4(mp4Path, 3);
  const owner = "owner-rules";
  const conv = h.runtime.service.createConversation(owner, {
    commandId: "cmd-conv-rules",
    title: "规则校验会话",
  }).conversation;
  const nowIso = new Date(h.nowMs()).toISOString();

  // —— P1-10 B站分区推理与非法分区拦截 ——
  assert.equal(ALLOWED_BILIBILI_TIDS.has(215), true);
  assert.equal(ALLOWED_BILIBILI_TIDS.has(183), true);
  assert.equal(ALLOWED_BILIBILI_TIDS.has(182), true);
  assert.equal(ALLOWED_BILIBILI_TIDS.has(181), false);
  assert.equal(ALLOWED_BILIBILI_TIDS.has(212), false);

  const cases: Array<{ title: string; expectedTid: number }> = [
    { title: "深夜食堂手冲咖啡与美食探店", expectedTid: 215 },
    { title: "年度电影高燃影视剪辑混剪", expectedTid: 183 },
    { title: "经典科幻影评与深度剧情解析", expectedTid: 182 },
  ];
  for (const item of cases) {
    const seed = seedVideoWithSubtitlesAndScript({
      db: h.db,
      blobs: h.blobs,
      ownerId: owner,
      conversationId: conv.id,
      videoBytes,
      workTitle: item.title,
      artifactTitle: item.title,
      nowIso,
    });
    const view = h.runtime.service.getSocialPublishView(owner, seed.artifactId, seed.revisionId);
    assert.equal(
      view.draft.platforms.find(p => p.platform === "bilibili")!.bilibiliTid,
      item.expectedTid,
      `expected tid=${item.expectedTid} for "${item.title}"`,
    );
  }

  // 运行时拼接合成假样本，避免源码出现完整密钥字面量触发 Secret Scanning 误报
  const fakeSkProj = ["sk", "proj", "1234567890abcdef1234"].join("-");
  const fakePkLive = ["pk", "live", "1234567890abcdef1234"].join("_");
  const fakeRkLive = ["rk", "live", "1234567890abcdef1234"].join("_");
  const fakeGhp = ["ghp", "1234567890abcdefghij123456"].join("_");
  const fakeGithubPat = ["github", "pat", "1234567890abcdefghij1234"].join("_");
  const fakeXoxb = ["xoxb", "1234567890", "abcdefghij"].join("-");
  const fakeGoogleApiKey = ["AIza", "Sy", "DaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe"].join("");
  const fakeAwsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");

  // 提交非叶子/非白名单 B站分区（如 181、212、9999）必须被 400 INVALID_INPUT 拒绝
  const seed = seedVideoWithSubtitlesAndScript({
    db: h.db,
    blobs: h.blobs,
    ownerId: owner,
    conversationId: conv.id,
    videoBytes,
    workTitle: "desk-organizer 与 Task-Scheduler教程 实战",
    artifactTitle: "成片",
    cues: [
      { id: "c1", startMs: 0, endMs: 1500, text: "用 risk-management 与 api-design 做好 monkey-patch 和 author-notes。" },
    ],
    scriptMarkdown:
      "正文含正常词 desk-organizer、risk-management、Task-Scheduler教程、api-design、monkey-patch、author-notes；"
      + `敏感值 ${fakeSkProj} 与 ${fakeAwsKey} 以及 密码：MySecretPass99，应脱敏。`,
    nowIso,
  });
  const baseView = h.runtime.service.getSocialPublishView(owner, seed.artifactId, seed.revisionId);

  for (const invalidTid of [181, 212, 9999]) {
    const badPlatforms = baseView.draft.platforms.map(p =>
      p.platform === "bilibili" ? { ...p, bilibiliTid: invalidTid } : p,
    );
    const res = await h.app.inject({
      method: "POST",
      url: `/api/agent/v1/artifacts/${seed.artifactId}/revisions/${seed.revisionId}/social-publish/draft`,
      headers: studioMutationHeaders(owner),
      payload: {
        commandId: `cmd-invalid-tid-${invalidTid}`,
        mode: "prefill_review",
        scheduledPublishAt: null,
        platforms: badPlatforms,
      },
    });
    assert.equal(res.statusCode, 400, `expected 400 for invalid tid ${invalidTid}`);
    assert.equal((res.json() as { code: string }).code, "INVALID_INPUT");
  }

  // —— P1-11 脱敏正则：正常连字符英文/中英混合绝不截坏，各类真实密钥全部清除 ——
  const safeTexts = [
    "desk-organizer",
    "risk-management",
    "Task-Scheduler教程",
    "api-design",
    "monkey-patch",
    "author-notes",
    "SK-II-facial-treatment-essence",
    "flask-restful-api-design",
  ];
  for (const safe of safeTexts) {
    assert.equal(redactSensitiveSecrets(safe), safe, `safe phrase corrupted: ${safe}`);
  }

  const secretSamples = [
    fakeSkProj,
    fakePkLive,
    fakeRkLive,
    fakeGhp,
    fakeGithubPat,
    fakeXoxb,
    fakeGoogleApiKey,
    fakeAwsKey,
    "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
    "Bearer: eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
    "api_key: supersecretvalue123",
    "api_key: DUMMYVALUE123456789",
    "API-Key=supersecretvalue123",
    "secret: my_top_secret",
    'token: "abc def"',
    "token=abc123456789",
    "password: hunter2value",
    "passwd=rootpass123",
    "access_key: AK_123456789",
    "密钥：mySecretKey123",
    "口令: myPasscode99",
    "密码：12345678",
  ];
  for (const secret of secretSamples) {
    const redacted = redactSensitiveSecrets(`前缀 ${secret} 后缀`).trim();
    assert.ok(!redacted.includes(secret), `secret was not redacted: ${secret} -> ${redacted}`);
    assert.ok(redacted.includes("前缀") && redacted.includes("后缀"), `surrounding text lost for ${secret}`);
  }
  assert.ok(!redactSensitiveSecrets('前缀 token: "abc def" 后缀').includes("def"));
  // LLM 上下文用量语义中的 Token 说明应原样保留
  for (const benignTokenProse of [
    "Token: 128k上下文长度",
    "token: 500字",
    "token: 4096个",
  ]) {
    assert.equal(redactSensitiveSecrets(benignTokenProse), benignTokenProse);
  }

  // 端到端验证：初稿标题与简介完整保留 desk-organizer / Task-Scheduler教程 / risk-management，且绝不包含泄露密钥
  const biliDraft = baseView.draft.platforms.find(p => p.platform === "bilibili")!;
  assert.ok(biliDraft.title.includes("desk-organizer"));
  assert.ok(biliDraft.title.includes("Task-Scheduler教程"));
  assert.ok(biliDraft.description.includes("risk-management"));
  assert.ok(biliDraft.description.includes("api-design"));
  assert.ok(biliDraft.description.includes("monkey-patch"));
  assert.ok(biliDraft.description.includes("author-notes"));
  assert.ok(!biliDraft.description.includes(fakeSkProj));
  assert.ok(!biliDraft.description.includes(fakeAwsKey));
  assert.ok(!biliDraft.description.includes("MySecretPass99"));

  // —— 标签长度口径统一：<= 20 Unicode 码点 AND <= 24 UTF-16 码元 ——
  const thirteenEmojis = "🎉".repeat(13); // 13 codepoints <= 20, 但 26 UTF-16 code units > 24
  assert.equal(Array.from(thirteenEmojis).length, 13);
  assert.equal(thirteenEmojis.length, 26);
  assert.equal(isValidTopicTag(thirteenEmojis), false);
  const sanitizedEmojiTag = sanitizeTopicTag(`#${thirteenEmojis}`);
  assert.equal(Array.from(sanitizedEmojiTag).length, 12);
  assert.equal(sanitizedEmojiTag.length, 24);
  assert.equal(isValidTopicTag(sanitizedEmojiTag), true);
});

test("8. P2 服务端加固：Fastify 日志票据脱敏、库内哈希/加密存储、media-retention 保护、过期重放 409、损坏行容错、统一封面时长、每账号 429 限流与 30 天清扫", async t => {
  const previousSecret = process.env.FRAME_CREDENTIAL_SECRET;
  process.env.FRAME_CREDENTIAL_SECRET = "0123456789abcdef0123456789abcdef-social-publish-test";
  t.after(() => {
    if (previousSecret === undefined) delete process.env.FRAME_CREDENTIAL_SECRET;
    else process.env.FRAME_CREDENTIAL_SECRET = previousSecret;
  });

  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-social-hardening-"));
  let currentMs = Date.parse("2026-12-28T02:00:00.000Z");
  const clock = () => new Date(currentMs).toISOString();
  const logChunks: string[] = [];
  const logStream = new Writable({
    write(chunk, _encoding, callback) {
      logChunks.push(String(chunk));
      callback();
    },
  });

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
          configurationRevisionId: "increment-a-offline",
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
    clearProbeVideoCache();
    clearExtractedFrameCache();
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const mp4Path = path.join(dataDir, "hardening.mp4");
  const videoBytes = await makeMinimalMp4(mp4Path, 3);
  const owner = "owner-hardening";
  const ownerOther = "owner-hardening-2";
  const conv = runtime.service.createConversation(owner, { commandId: "cmd-h-conv", title: "加固测试" }).conversation;
  const conv2 = runtime.service.createConversation(ownerOther, { commandId: "cmd-h-conv-2", title: "加固测试2" }).conversation;

  // 1) 统一媒体时长源：blob.duration_ms 为 null，但 revision.content.durationMs 为 3000 -> posterAtMs=1500 在创建投递与封面抽帧两端保持一致
  const blobNoDur = blobs.persist(owner, conv.id, videoBytes, "video/mp4", null);
  const artUnified = newAgentId("art");
  const revUnified = newAgentId("rev");
  const nowIso = clock();
  const unifiedContent: MediaContent = {
    format: "media",
    blobId: blobNoDur.id,
    mimeType: "video/mp4",
    durationMs: 3000,
  };
  db.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'video', NULL, NULL, 0, ?, ?, ?)`,
  ).run(artUnified, conv.id, owner, "统一时长源视频", nextSeq(db, "artifacts", conv.id), nowIso, nowIso);
  db.prepare(
    `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, request_id, run_id, digest, content_json, created_at, origin_kind)
     VALUES (?, ?, 1, NULL, NULL, NULL, ?, ?, ?, 'production_output')`,
  ).run(revUnified, artUnified, digestOf(unifiedContent), canonicalJson(unifiedContent), nowIso);
  db.prepare("UPDATE artifacts SET head_revision_id = ?, head_revision_number = 1 WHERE id = ?").run(revUnified, artUnified);

  const unifiedView = runtime.service.getSocialPublishView(owner, artUnified, revUnified);
  const unifiedPlatforms = unifiedView.draft.platforms.map(p =>
    p.platform === "douyin" ? { ...p, posterAtMs: 1500 } : { ...p, enabled: false },
  ) as SocialPublishDraft["platforms"];
  const dUnified = await runtime.service.createSocialPublishDispatch(owner, artUnified, revUnified, {
    commandId: "cmd-h-unified-1",
    confirmExternalPublish: true,
    mode: "prefill_review",
    scheduledPublishAt: null,
    platforms: unifiedPlatforms,
  });

  const rawVideoTicket = dUnified.videoUrl.split("/").at(-2)!;
  const rawPosterTicket = dUnified.targets[0].posterUrl.split("/").at(-2)!;

  // 2) 库内票据哈希与静态加密：原票据绝不以明文落盘在 tickets / dispatches / command_receipts
  const ticketIds = db.prepare("SELECT ticket FROM social_publish_tickets").pluck().all() as string[];
  assert.ok(ticketIds.includes(hashSocialPublishTicket(rawVideoTicket)));
  assert.ok(ticketIds.includes(hashSocialPublishTicket(rawPosterTicket)));
  assert.ok(!ticketIds.includes(rawVideoTicket));
  assert.ok(!ticketIds.includes(rawPosterTicket));

  const rawDispatchRow = db
    .prepare("SELECT video_ticket, targets_json FROM social_publish_dispatches WHERE dispatch_id = ?")
    .get(dUnified.dispatchId) as { video_ticket: string; targets_json: string };
  assert.ok(rawDispatchRow.video_ticket.startsWith("enc:v1:"));
  assert.ok(rawDispatchRow.targets_json.startsWith("enc:v1:"));
  assert.ok(!rawDispatchRow.video_ticket.includes(rawVideoTicket));
  assert.ok(!rawDispatchRow.targets_json.includes(rawPosterTicket));

  const rawReceiptJson = db
    .prepare("SELECT response_json FROM social_publish_command_receipts WHERE owner_id = ? AND command_id = ?")
    .pluck()
    .get(owner, "cmd-h-unified-1") as string;
  assert.ok(rawReceiptJson.startsWith("enc:v1:"));
  assert.ok(!rawReceiptJson.includes(rawVideoTicket));

  // 3) Fastify 日志票据脱敏 + 统一时长封面抽帧成功（含 /blobs/:blobId/poster 预览与投递一致）
  assert.equal(
    redactSocialPublishTicketUrl(`/api/agent/v1/social-publish/tickets/${rawVideoTicket}/video?a=1`),
    "/api/agent/v1/social-publish/tickets/[REDACTED]/video?a=1",
  );
  const previewPosterWithRef = await app.inject({
    method: "GET",
    url: `/api/agent/v1/blobs/${blobNoDur.id}/poster?atMs=1500&artifactId=${artUnified}&revisionId=${revUnified}`,
    headers: { "x-test-owner": owner },
  });
  assert.equal(previewPosterWithRef.statusCode, 200);
  assert.equal(previewPosterWithRef.headers["content-type"], "image/jpeg");

  const previewPosterWithoutRef = await app.inject({
    method: "GET",
    url: `/api/agent/v1/blobs/${blobNoDur.id}/poster?atMs=1500`,
    headers: { "x-test-owner": owner },
  });
  assert.equal(previewPosterWithoutRef.statusCode, 200);
  assert.equal(previewPosterWithoutRef.headers["content-type"], "image/jpeg");

  const previewPosterPartialRef = await app.inject({
    method: "GET",
    url: `/api/agent/v1/blobs/${blobNoDur.id}/poster?atMs=1500&artifactId=${artUnified}`,
    headers: { "x-test-owner": owner },
  });
  assert.equal(previewPosterPartialRef.statusCode, 400);

  const posterGet = await app.inject({ method: "GET", url: dUnified.targets[0].posterUrl });
  assert.equal(posterGet.statusCode, 200);
  assert.equal(posterGet.headers["content-type"], "image/jpeg");

  const dispatchGet = await app.inject({
    method: "GET",
    url: `/api/agent/v1/social-publish/tickets/${rawVideoTicket}/dispatch`,
  });
  assert.equal(dispatchGet.statusCode, 200);
  const videoGet = await app.inject({ method: "GET", url: dUnified.videoUrl });
  assert.equal(videoGet.statusCode, 200);

  const combinedLogs = logChunks.join("");
  assert.ok(combinedLogs.includes("/api/agent/v1/social-publish/tickets/[REDACTED]/dispatch"));
  assert.ok(combinedLogs.includes("/api/agent/v1/social-publish/tickets/[REDACTED]/video"));
  assert.ok(combinedLogs.includes("/api/agent/v1/social-publish/tickets/[REDACTED]/poster"));
  assert.ok(!combinedLogs.includes(rawVideoTicket), "raw video ticket leaked into Fastify logs");
  assert.ok(!combinedLogs.includes(rawPosterTicket), "raw poster ticket leaked into Fastify logs");

  // 4) media-retention 保护：把关联修订改为超龄且非 head（通常可回收），活跃票据必须阻止回收；票据过期后立即恢复可回收
  const oldIso = new Date(currentMs - 45 * 24 * 60 * 60 * 1000).toISOString();
  const newerBlob = blobs.persist(owner, conv.id, Buffer.concat([videoBytes, Buffer.from("v2")]), "video/mp4", 3000);
  const revNewer = newAgentId("rev");
  const newerContent: MediaContent = { format: "media", blobId: newerBlob.id, mimeType: "video/mp4", durationMs: 3000 };
  db.prepare(
    `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, request_id, run_id, digest, content_json, created_at, origin_kind)
     VALUES (?, ?, 2, ?, NULL, NULL, ?, ?, ?, 'production_output')`,
  ).run(revNewer, artUnified, revUnified, digestOf(newerContent), canonicalJson(newerContent), nowIso);
  db.prepare("UPDATE artifacts SET head_revision_id = ?, head_revision_number = 2 WHERE id = ?").run(revNewer, artUnified);
  db.prepare("UPDATE production_blobs SET created_at = ? WHERE id = ?").run(oldIso, blobNoDur.id);
  db.prepare("UPDATE artifact_revisions SET created_at = ? WHERE id = ?").run(oldIso, revUnified);

  const usageWhileActive = runtime.service.storageUsage(owner);
  assert.equal(usageWhileActive.reclaimableBytes, 0, "active social publish ticket blob must be protected from cleanup");

  // 5) 损坏的 recentDispatches 行容错：单行损坏 JSON 不应导致整个 GET 失败
  db.prepare(
    `INSERT INTO social_publish_dispatches(
       dispatch_id, owner_id, artifact_id, revision_id, mode, scheduled_publish_at,
       video_file_name, mime_type, size_bytes, video_ticket, ticket_expires_at, targets_json, created_at
     ) VALUES (?, ?, ?, ?, 'prefill_review', NULL, 'corrupt.mp4', 'video/mp4', 100, 'expired', ?, '{not-json', ?)`,
  ).run("spd-corrupt-row", owner, artUnified, revUnified, nowIso, new Date(currentMs + 1000).toISOString());

  const tolerantView = runtime.service.getSocialPublishView(owner, artUnified, revUnified);
  assert.equal(tolerantView.recentDispatches.length, 1);
  assert.equal(tolerantView.recentDispatches[0]!.dispatchId, dUnified.dispatchId);
  db.prepare("DELETE FROM social_publish_dispatches WHERE dispatch_id = 'spd-corrupt-row'").run();

  // 6) 票据过期后（16 分钟）：(a) media-retention 允许回收该超龄 blob；(b) 同 commandId 重放返回 409 STALE_REVISION 而非死链
  currentMs += 16 * 60 * 1000;
  const usageAfterExpiry = runtime.service.storageUsage(owner);
  assert.equal(usageAfterExpiry.reclaimableBytes, blobNoDur.size_bytes);

  const expiredReplayRes = await app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${artUnified}/revisions/${revUnified}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-h-unified-1",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: unifiedPlatforms,
    },
  });
  assert.equal(expiredReplayRes.statusCode, 409);
  assert.equal((expiredReplayRes.json() as { code: string }).code, "STALE_REVISION");

  // 7) 单账号 60 秒窗口限流（最多 10 次创建，第 11 次 429 QUEUE_FULL；其他账号不受影响；61 秒后恢复）
  const rlSeed = seedVideoWithSubtitlesAndScript({
    db,
    blobs,
    ownerId: owner,
    conversationId: conv.id,
    videoBytes,
    artifactTitle: "限流测试视频",
    nowIso: clock(),
  });
  const rlSeedOther = seedVideoWithSubtitlesAndScript({
    db,
    blobs,
    ownerId: ownerOther,
    conversationId: conv2.id,
    videoBytes,
    artifactTitle: "其他账号视频",
    nowIso: clock(),
  });
  const rlPlatforms = runtime.service.getSocialPublishView(owner, rlSeed.artifactId, rlSeed.revisionId).draft.platforms;
  const rlOtherPlatforms = runtime.service.getSocialPublishView(ownerOther, rlSeedOther.artifactId, rlSeedOther.revisionId).draft.platforms;

  for (let i = 0; i < 10; i++) {
    const res = await app.inject({
      method: "POST",
      url: `/api/agent/v1/artifacts/${rlSeed.artifactId}/revisions/${rlSeed.revisionId}/social-publish/dispatches`,
      headers: studioMutationHeaders(owner),
      payload: {
        commandId: `cmd-rl-${i}`,
        confirmExternalPublish: true,
        mode: "prefill_review",
        scheduledPublishAt: null,
        platforms: rlPlatforms,
      },
    });
    assert.equal(res.statusCode, 200, `dispatch #${i + 1} should succeed`);
  }

  const eleventhRes = await app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${rlSeed.artifactId}/revisions/${rlSeed.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-rl-10",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: rlPlatforms,
    },
  });
  assert.equal(eleventhRes.statusCode, 429);
  assert.equal((eleventhRes.json() as { code: string }).code, "QUEUE_FULL");

  // 另一账号仍可正常创建
  const otherOwnerRes = await app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${rlSeedOther.artifactId}/revisions/${rlSeedOther.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(ownerOther),
    payload: {
      commandId: "cmd-rl-other",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: rlOtherPlatforms,
    },
  });
  assert.equal(otherOwnerRes.statusCode, 200);

  // 推进 61 秒后原账号恢复配额
  currentMs += 61 * 1000;
  const afterWindowRes = await app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${rlSeed.artifactId}/revisions/${rlSeed.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-rl-after-window",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: rlPlatforms,
    },
  });
  assert.equal(afterWindowRes.statusCode, 200);

  // 8) 周期清扫 sweepSocialPublish（F33）：30 天后清扫全部过期投递单（含 submitted/failed/prefilled/opened/pending），近期过期记录仍保留并脱敏为 expired
  runtime.service.recordSocialPublishReceipt(owner, dUnified.dispatchId, {
    commandId: "cmd-mark-terminal-submitted",
    platform: "douyin",
    status: "submitted",
    note: "已完成",
  });
  currentMs += 20 * 24 * 60 * 60 * 1000;
  const recentExpiredSweep = runtime.service.sweepSocialPublish();
  assert.ok(recentExpiredSweep.scrubbedDispatches >= 1);
  const scrubbedRecent = db
    .prepare("SELECT video_ticket FROM social_publish_dispatches WHERE owner_id = ? LIMIT 1")
    .pluck()
    .get(ownerOther) as string | undefined;
  assert.equal(scrubbedRecent, "expired", "expired dispatch within 30 days should remain with scrubbed ticket");

  currentMs += 11 * 24 * 60 * 60 * 1000;
  const sweepStats = runtime.service.sweepSocialPublish();
  assert.ok(sweepStats.prunedDispatches >= 1);

  const terminalStillExists = db
    .prepare("SELECT COUNT(*) FROM social_publish_dispatches WHERE dispatch_id = ?")
    .pluck()
    .get(dUnified.dispatchId);
  assert.equal(terminalStillExists, 0, "terminal dispatch older than 30 days should be pruned");

  const staleNonTerminalCount = db
    .prepare("SELECT COUNT(*) FROM social_publish_dispatches WHERE owner_id = ?")
    .pluck()
    .get(ownerOther);
  assert.equal(staleNonTerminalCount, 0, "stale non-terminal dispatch older than 30 days should also be pruned");
});

test("9. 多账号 Cookie 鉴权模式隔离与停用账号即时吊销活跃票据", async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "frame-social-cookie-auth-"));
  let currentMs = Date.parse("2026-12-28T05:00:00.000Z");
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
          configurationRevisionId: "increment-a-offline",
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

  const adminPassword = "AdminPassword!2026";
  const creatorPassword = "CreatorPassword!2026";
  const app = buildFrameApp({
    auth: {
      username: "admin",
      passwordHash: createPasswordHash(adminPassword),
      sessionSecret: "0123456789abcdef0123456789abcdef-cookie-session",
      secureCookie: false,
      now: () => currentMs,
    },
    agent: {
      service: runtime.service,
      resolveOwner: () => null,
      uiOrigin: UI_ORIGIN,
    },
  });
  app.addHook("onClose", runtime.close);
  t.after(async () => {
    clearProbeVideoCache();
    clearExtractedFrameCache();
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const loginAs = async (username: string, password: string): Promise<{ cookie: string; ownerId: string }> => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: {
        host: "localhost:5173",
        origin: UI_ORIGIN,
        "x-video-factory-request": "studio",
        "content-type": "application/json",
      },
      payload: { username, password },
    });
    assert.equal(res.statusCode, 200, `login failed for ${username}: ${res.body}`);
    const setCookie = res.headers["set-cookie"];
    const rawCookie = Array.isArray(setCookie) ? setCookie[0]! : String(setCookie);
    const cookie = rawCookie.split(";", 1)[0]!;
    const body = res.json() as { ownerId: string };
    return { cookie, ownerId: body.ownerId };
  };

  const admin = await loginAs("admin", adminPassword);
  const accountsList = await app.inject({
    method: "GET",
    url: "/api/agent/v1/settings/accounts",
    headers: { cookie: admin.cookie },
  });
  assert.equal(accountsList.statusCode, 200);
  const initialRev = (accountsList.json() as { revision: number }).revision;

  const createCreatorRes = await app.inject({
    method: "POST",
    url: "/api/agent/v1/settings/accounts",
    headers: {
      cookie: admin.cookie,
      origin: UI_ORIGIN,
      "x-video-factory-request": "studio",
      "content-type": "application/json",
    },
    payload: {
      commandId: "cmd-create-creator",
      expectedRevision: initialRev,
      username: "creator",
      role: "creator",
      password: creatorPassword,
    },
  });
  assert.equal(createCreatorRes.statusCode, 201);
  const afterCreateRev = (createCreatorRes.json() as { revision: number }).revision;
  const creator = await loginAs("creator", creatorPassword);

  const mp4Path = path.join(dataDir, "cookie-mode.mp4");
  const videoBytes = await makeMinimalMp4(mp4Path, 2);
  const conv = runtime.service.createConversation(creator.ownerId, {
    commandId: "cmd-creator-conv",
    title: "创作者分发会话",
  }).conversation;
  const seed = seedVideoWithSubtitlesAndScript({
    db: runtime.database,
    blobs: runtime.production!.blobs,
    ownerId: creator.ownerId,
    conversationId: conv.id,
    videoBytes,
    workTitle: "创作者专属成片",
    artifactTitle: "成片",
    nowIso: clock(),
  });

  // Creator 凭 Cookie 读取与创建投递成功
  const creatorViewRes = await app.inject({
    method: "GET",
    url: `/api/agent/v1/artifacts/${seed.artifactId}/revisions/${seed.revisionId}/social-publish`,
    headers: { cookie: creator.cookie },
  });
  assert.equal(creatorViewRes.statusCode, 200);
  const creatorView = creatorViewRes.json() as SocialPublishView;

  const createDispatchRes = await app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${seed.artifactId}/revisions/${seed.revisionId}/social-publish/dispatches`,
    headers: {
      cookie: creator.cookie,
      origin: UI_ORIGIN,
      "x-video-factory-request": "studio",
      "content-type": "application/json",
    },
    payload: {
      commandId: "cmd-creator-dispatch",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: creatorView.draft.platforms,
    },
  });
  assert.equal(createDispatchRes.statusCode, 200);
  const dispatch = createDispatchRes.json() as SocialPublishDispatch;
  const videoTicket = dispatch.videoUrl.split("/").at(-2)!;
  const dispatchUrl = `/api/agent/v1/social-publish/tickets/${videoTicket}/dispatch`;

  // Admin 账号无法跨账号查看或操作 Creator 的分发资源（404）
  const adminCrossView = await app.inject({
    method: "GET",
    url: `/api/agent/v1/artifacts/${seed.artifactId}/revisions/${seed.revisionId}/social-publish`,
    headers: { cookie: admin.cookie },
  });
  assert.equal(adminCrossView.statusCode, 404);

  const adminCrossReceipt = await app.inject({
    method: "POST",
    url: `/api/agent/v1/social-publish/dispatches/${dispatch.dispatchId}/receipts`,
    headers: {
      cookie: admin.cookie,
      origin: UI_ORIGIN,
      "x-video-factory-request": "studio",
      "content-type": "application/json",
    },
    payload: {
      commandId: "cmd-admin-cross-receipt",
      platform: "douyin",
      status: "opened",
      note: null,
    },
  });
  assert.equal(adminCrossReceipt.statusCode, 404);

  // 未停用时活跃票据免 Cookie 读取 /dispatch、/video、/poster 均成功
  assert.equal((await app.inject({ method: "GET", url: dispatchUrl })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: dispatch.videoUrl })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: dispatch.targets[0].posterUrl })).statusCode, 200);

  // 管理员停用 Creator 账号后，未过期的活跃票据必须立即全部拒绝（403 FORBIDDEN）
  const disableRes = await app.inject({
    method: "PATCH",
    url: "/api/agent/v1/settings/accounts/creator",
    headers: {
      cookie: admin.cookie,
      origin: UI_ORIGIN,
      "x-video-factory-request": "studio",
      "content-type": "application/json",
    },
    payload: {
      commandId: "cmd-disable-creator",
      expectedRevision: afterCreateRev,
      disabled: true,
    },
  });
  assert.equal(disableRes.statusCode, 200);

  for (const url of [dispatchUrl, dispatch.videoUrl, dispatch.targets[0].posterUrl]) {
    const res = await app.inject({ method: "GET", url });
    assert.equal(res.statusCode, 403, `expected 403 after account disabled for ${url}`);
    assert.equal((res.json() as { code: string }).code, "FORBIDDEN");
  }

  // 同时 Creator 的会话 Cookie 也立即失效（401）
  const disabledCookieRes = await app.inject({
    method: "GET",
    url: `/api/agent/v1/artifacts/${seed.artifactId}/revisions/${seed.revisionId}/social-publish`,
    headers: { cookie: creator.cookie },
  });
  assert.equal(disabledCookieRes.statusCode, 401);
});

test("10. S31 服务端安全回归：F14 仅按哈希查票据、F15 主密钥轮换、F16 无字幕脱敏、F17 严格修订/已认可来源与 F38 仅校验启用平台上限", async t => {
  const secretA = "secret-alpha-0123456789abcdef0123456789";
  const secretB = "secret-bravo-fedcba98765432109876543210";
  const previousSecret = process.env.FRAME_CREDENTIAL_SECRET;
  process.env.FRAME_CREDENTIAL_SECRET = secretA;
  t.after(() => {
    if (previousSecret === undefined) delete process.env.FRAME_CREDENTIAL_SECRET;
    else process.env.FRAME_CREDENTIAL_SECRET = previousSecret;
  });

  const h = await createSocialPublishHarness(t);
  const mp4Path = path.join(h.dataDir, "s31-regressions.mp4");
  const videoBytes = await makeMinimalMp4(mp4Path, 3);
  const owner = "owner-s31";
  const conv = h.runtime.service.createConversation(owner, {
    commandId: "cmd-s31-conv",
    title: "S31 回归测试",
  }).conversation;

  // —— F16：无字幕文稿含 api_key / Bearer: / 带引号 token / 正常 Token 上下文说明 ——
  const f16Seed = seedVideoWithSubtitlesAndScript({
    db: h.db,
    blobs: h.blobs,
    ownerId: owner,
    conversationId: conv.id,
    videoBytes,
    workTitle: "大模型上下文评测",
    artifactTitle: "评测成片",
    durationMs: 3000,
    scriptMarkdown: [
      "评测参数 api_key: DUMMYVALUE123456789 需要彻底隐藏。",
      "鉴权头 Bearer: eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9 也必须清除。",
      '临时口令 token: "abc def" 不得残留尾部。',
      "模型能力 Token: 128k上下文长度，欢迎收藏。",
    ].join("\n"),
    nowIso: new Date(h.nowMs()).toISOString(),
  });
  const f16View = h.runtime.service.getSocialPublishView(owner, f16Seed.artifactId, f16Seed.revisionId);
  for (const p of f16View.draft.platforms) {
    assert.ok(!p.title.includes("DUMMYVALUE123456789"), `title leaked api_key for ${p.platform}`);
    assert.ok(!p.description.includes("DUMMYVALUE123456789"), `desc leaked api_key for ${p.platform}`);
    assert.ok(!p.description.includes("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"), `desc leaked bearer for ${p.platform}`);
    assert.ok(!p.description.includes("abc def"), `desc leaked quoted token for ${p.platform}`);
    assert.ok(!p.description.includes('def"'), `desc leaked quoted token tail for ${p.platform}`);
  }
  const f16Bili = f16View.draft.platforms.find(p => p.platform === "bilibili")!;
  assert.ok(f16Bili.description.includes("Token: 128k上下文长度"), `benign token prose lost: ${f16Bili.description}`);

  // —— F17：无显式 binding / 无 content.subtitles 时，不拉取未认可 prompt、未认可 script 或其他修订字幕 ——
  const nowIso = new Date(h.nowMs()).toISOString();
  const f17Seed = seedVideoWithSubtitlesAndScript({
    db: h.db,
    blobs: h.blobs,
    ownerId: owner,
    conversationId: conv.id,
    videoBytes,
    workTitle: "干净的成片标题",
    artifactTitle: "干净成片",
    durationMs: 3000,
    nowIso,
  });
  const insertTextArtifact = (kind: "prompt" | "script", title: string, markdown: string) => {
    const artId = newAgentId("art");
    const revId = newAgentId("rev");
    const content = { format: "markdown" as const, markdown };
    const digest = digestOf(content);
    h.db.prepare(
      `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?)`,
    ).run(artId, conv.id, owner, title, kind, f17Seed.workId, nextSeq(h.db, "artifacts", conv.id), nowIso, nowIso);
    h.db.prepare(
      `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, request_id, run_id, digest, content_json, created_at, origin_kind)
       VALUES (?, ?, 1, NULL, NULL, NULL, ?, ?, ?, 'delivered')`,
    ).run(revId, artId, digest, canonicalJson(content), nowIso);
    h.db.prepare("UPDATE artifacts SET head_revision_id = ?, head_revision_number = 1 WHERE id = ?").run(revId, artId);
    return { artId, revId, digest };
  };
  insertTextArtifact("prompt", "内部提示词", "内部备注PROMPT_INTERNAL_SECRET仅供内部使用。");
  insertTextArtifact("script", "未认可脚本草稿", "未认可草稿UNAPPROVED_SCRIPT_XYZ不应外发。");
  // 插入指向其他 revisionId 的字幕轨
  const otherSubArtId = newAgentId("art");
  const otherSubRevId = newAgentId("rev");
  const otherSubContent: SubtitleTrack = {
    format: "subtitles",
    source: { artifactId: f17Seed.artifactId, revisionId: "rev-other-version" },
    alignment: "local_asr",
    stylePreset: "clean_bottom",
    cues: [{ id: "c-other", startMs: 0, endMs: 1200, text: "其他修订字幕OTHER_REV_SUBTITLE" }],
  };
  h.db.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES (?, ?, ?, '其他修订字幕', 'script', ?, NULL, 0, ?, ?, ?)`,
  ).run(otherSubArtId, conv.id, owner, f17Seed.workId, nextSeq(h.db, "artifacts", conv.id), nowIso, nowIso);
  h.db.prepare(
    `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, request_id, run_id, digest, content_json, created_at, origin_kind)
     VALUES (?, ?, 1, NULL, NULL, NULL, ?, ?, ?, 'delivered')`,
  ).run(otherSubRevId, otherSubArtId, digestOf(otherSubContent), canonicalJson(otherSubContent), nowIso);
  h.db.prepare("UPDATE artifacts SET head_revision_id = ?, head_revision_number = 1 WHERE id = ?").run(otherSubRevId, otherSubArtId);

  const f17View = h.runtime.service.getSocialPublishView(owner, f17Seed.artifactId, f17Seed.revisionId);
  for (const p of f17View.draft.platforms) {
    assert.ok(!p.description.includes("PROMPT_INTERNAL_SECRET"));
    assert.ok(!p.description.includes("UNAPPROVED_SCRIPT_XYZ"));
    assert.ok(!p.description.includes("OTHER_REV_SUBTITLE"));
  }

  // —— F38：仅校验已启用平台的业务上限（未启用平台的不合法标题/标签/分区不阻断已启用平台） ——
  const f38Platforms = f17View.draft.platforms.map(p => {
    if (p.platform === "douyin") return { ...p, enabled: true };
    if (p.platform === "xiaohongshu") {
      return { ...p, enabled: false, title: "一二三四五六七八九十一二三四五六七八九十一" }; // 21 字 > 20
    }
    if (p.platform === "weixin_channels") {
      return { ...p, enabled: false, title: "短" }; // < 6 字
    }
    if (p.platform === "bilibili") {
      return { ...p, enabled: false, bilibiliTid: 181, tags: [] }; // 非叶子分区 + 零标签
    }
    return { ...p, enabled: false };
  }) as SocialPublishDraft["platforms"];
  assert.equal(
    validateSocialPublishPlatforms(f38Platforms, {
      requireAtLeastOneEnabled: true,
      durationMs: f17View.draft.durationMs,
    }).length,
    0,
  );
  const f38DispatchRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${f17Seed.artifactId}/revisions/${f17Seed.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-f38-douyin-only",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: f38Platforms,
    },
  });
  assert.equal(f38DispatchRes.statusCode, 200);

  // 未启用平台的结构性非法值（如负 posterAtMs）仍须拦截
  const badShapeDisabled = f38Platforms.map(p =>
    p.platform === "xiaohongshu" ? { ...p, posterAtMs: -1 } : p,
  );
  assert.ok(
    validateSocialPublishPlatforms(badShapeDisabled, {
      requireAtLeastOneEnabled: true,
      durationMs: f17View.draft.durationMs,
    }).length > 0,
  );
  // 启用小红书后 21 字标题立即报错
  const enabledXhs = f38Platforms.map(p =>
    p.platform === "xiaohongshu" ? { ...p, enabled: true } : p,
  );
  assert.ok(
    validateSocialPublishPlatforms(enabledXhs, {
      requireAtLeastOneEnabled: true,
      durationMs: f17View.draft.durationMs,
    }).some(issue => issue.platform === "xiaohongshu" && issue.field === "title"),
  );

  // —— F14：泄漏的 SHA-256 哈希绝不能当作票据读取 /dispatch、/video、/poster ——
  const dispatchA = f38DispatchRes.json() as SocialPublishDispatch;
  const rawVideoTicket = dispatchA.videoUrl.split("/").at(-2)!;
  const rawPosterTicket = dispatchA.targets[0].posterUrl.split("/").at(-2)!;
  const leakedVideoHash = hashSocialPublishTicket(rawVideoTicket);
  const leakedPosterHash = hashSocialPublishTicket(rawPosterTicket);
  for (const url of [
    `/api/agent/v1/social-publish/tickets/${leakedVideoHash}/dispatch`,
    `/api/agent/v1/social-publish/tickets/${leakedVideoHash}/video`,
    `/api/agent/v1/social-publish/tickets/${leakedPosterHash}/poster`,
    `/api/agent/v1/social-publish/tickets/${"a".repeat(36)}/dispatch`,
  ]) {
    const res = await h.app.inject({ method: "GET", url });
    assert.equal(res.statusCode, 404, `leaked/malformed ticket must return 404: ${url}`);
  }
  assert.equal(
    (await h.app.inject({ method: "GET", url: `/api/agent/v1/social-publish/tickets/${rawVideoTicket}/dispatch` })).statusCode,
    200,
  );

  // —— F15：主密钥轮换后，活跃投递单 /dispatch、recentDispatches 与 commandId 重放全部正常，且已清扫过期记录不阻碍轮换 ——
  const receiptPayload = {
    commandId: "cmd-f15-receipt",
    platform: "douyin" as const,
    status: "opened" as const,
    note: "已打开抖音",
  };
  const receiptBefore = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/social-publish/dispatches/${dispatchA.dispatchId}/receipts`,
    headers: studioMutationHeaders(owner),
    payload: receiptPayload,
  });
  assert.equal(receiptBefore.statusCode, 200);

  // 插入一条已过期并脱敏为明文 targets_json 的历史投递单，确认轮换兼容跳过
  h.db.prepare(
    `INSERT INTO social_publish_dispatches(
       dispatch_id, owner_id, artifact_id, revision_id, mode, scheduled_publish_at,
       video_file_name, mime_type, size_bytes, video_ticket, ticket_expires_at, targets_json, created_at
     ) VALUES (?, ?, ?, ?, 'prefill_review', NULL, 'old.mp4', 'video/mp4', 100, 'expired', ?, ?, ?)`,
  ).run(
    "spd-expired-scrubbed",
    owner,
    f17Seed.artifactId,
    f17Seed.revisionId,
    new Date(h.nowMs() - 60_000).toISOString(),
    canonicalJson([
      {
        ...dispatchA.targets[0],
        posterUrl: "/api/agent/v1/social-publish/tickets/expired/poster",
      },
    ]),
    new Date(h.nowMs() - 120_000).toISOString(),
  );

  const beforeTicketCipher = h.db
    .prepare("SELECT video_ticket FROM social_publish_dispatches WHERE dispatch_id = ?")
    .pluck()
    .get(dispatchA.dispatchId) as string;
  assert.ok(beforeTicketCipher.startsWith("enc:v1:"));

  rotateCredentialSecret(h.db, secretA, secretB);

  const afterTicketCipher = h.db
    .prepare("SELECT video_ticket FROM social_publish_dispatches WHERE dispatch_id = ?")
    .pluck()
    .get(dispatchA.dispatchId) as string;
  assert.ok(afterTicketCipher.startsWith("enc:v1:"));
  assert.notEqual(afterTicketCipher, beforeTicketCipher);

  // 1) /dispatch 返回 200
  const dispatchAfterRotate = await h.app.inject({
    method: "GET",
    url: `/api/agent/v1/social-publish/tickets/${rawVideoTicket}/dispatch`,
  });
  assert.equal(dispatchAfterRotate.statusCode, 200);
  assert.equal(
    (dispatchAfterRotate.json() as SocialPublishTicketDispatchResponse).dispatch.dispatchId,
    dispatchA.dispatchId,
  );

  // 2) listRecentDispatches 仍返回原投递记录
  const viewAfterRotate = h.runtime.service.getSocialPublishView(owner, f17Seed.artifactId, f17Seed.revisionId);
  assert.ok(viewAfterRotate.recentDispatches.some(item => item.dispatchId === dispatchA.dispatchId));

  // 3) commandId 重放（创建投递与回执）均正常返回 200
  const replayDispatchAfterRotate = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${f17Seed.artifactId}/revisions/${f17Seed.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-f38-douyin-only",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: f38Platforms,
    },
  });
  assert.equal(replayDispatchAfterRotate.statusCode, 200);
  assert.deepEqual(replayDispatchAfterRotate.json(), dispatchA);

  const replayReceiptAfterRotate = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/social-publish/dispatches/${dispatchA.dispatchId}/receipts`,
    headers: studioMutationHeaders(owner),
    payload: receiptPayload,
  });
  assert.equal(replayReceiptAfterRotate.statusCode, 200);
  assert.deepEqual(replayReceiptAfterRotate.json(), receiptBefore.json());
});

test("Batch 3：迁移 48 索引、1080p 高清封面、customPoster 标志、大视频 60m TTL 与票据直写回执端点", { timeout: 120_000 }, async t => {
  const h = await createSocialPublishHarness(t);
  const owner = "owner-batch3";

  // 1) Migration 48 索引已建立
  const indexRows = h.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_social_publish_tickets_owner_expires', 'idx_social_publish_dispatches_owner_created')")
    .all() as { name: string }[];
  assert.equal(indexRows.length, 2, "Migration 48 必须创建两个社媒分发复合索引");

  // 2) Size-adaptive TTL：<=128 MiB 保持 15m，>128 MiB 扩展至 60m
  assert.equal(resolveSocialPublishTicketTtlMs(128 * 1024 * 1024), SOCIAL_PUBLISH_TICKET_TTL_MS);
  assert.equal(resolveSocialPublishTicketTtlMs(128 * 1024 * 1024 + 1), SOCIAL_PUBLISH_LARGE_TICKET_TTL_MS);

  // 3) 1280×720 源视频验证 customPoster（posterAtMs=null -> false, 1000 -> true）与 1920px HD 封面输出
  const hdFile = path.join(h.dataDir, "hd-source.mp4");
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=0x1864ab:s=1280x720:r=15:d=3",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
    hdFile,
  ]);
  const hdBytes = await readFile(hdFile);
  const convId = h.runtime.service.createConversation(owner, {
    commandId: "cmd-b3-conv",
    title: "高清分发会话",
  }).conversation.id;
  const hdSeed = seedVideoWithSubtitlesAndScript({
    db: h.db,
    blobs: h.blobs,
    ownerId: owner,
    conversationId: convId,
    videoBytes: hdBytes,
    artifactTitle: "高清分发验证",
    durationMs: 3000,
    width: 1280,
    height: 720,
    nowIso: new Date(h.nowMs()).toISOString(),
  });

  const view = h.runtime.service.getSocialPublishView(owner, hdSeed.artifactId, hdSeed.revisionId);
  const platforms = view.draft.platforms.map(item =>
    item.platform === "douyin"
      ? { ...item, enabled: true, posterAtMs: null }
      : item.platform === "bilibili"
        ? { ...item, enabled: true, posterAtMs: 1000 }
        : { ...item, enabled: false },
  ) as SocialPublishDraft["platforms"];

  const createdRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${hdSeed.artifactId}/revisions/${hdSeed.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-b3-dispatch",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms,
    },
  });
  assert.equal(createdRes.statusCode, 200);
  const dispatch = createdRes.json() as SocialPublishDispatch;
  const douyinTarget = dispatch.targets.find(item => item.platform === "douyin")!;
  const biliTarget = dispatch.targets.find(item => item.platform === "bilibili")!;
  assert.equal(douyinTarget.customPoster, false);
  assert.equal(biliTarget.customPoster, true);

  // 拉取封面票据：1280×720 源视频应保持 1280×720 高清 JPEG（远超旧 512px 缩略图）
  const posterRes = await h.app.inject({
    method: "GET",
    url: biliTarget.posterUrl,
  });
  assert.equal(posterRes.statusCode, 200);
  const posterOut = path.join(h.dataDir, "fetched-hd-poster.jpg");
  await import("node:fs/promises").then(fs => fs.writeFile(posterOut, posterRes.rawPayload));
  const posterInfo = await probeImageFile(posterOut);
  assert.equal(posterInfo.width, 1280);
  assert.equal(posterInfo.height, 720);

  // 4) POST /social-publish/tickets/:ticket/receipts：扩展 Origin + x-video-factory-request: studio 直写回执
  const videoTicket = /\/tickets\/([^/]+)\/video$/.exec(dispatch.videoUrl)?.[1];
  assert.ok(videoTicket);
  const extOrigin = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";

  // 缺少 x-video-factory-request 返回 403
  const missingHeaderRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/social-publish/tickets/${videoTicket}/receipts`,
    headers: {
      origin: extOrigin,
      "content-type": "application/json",
    },
    payload: {
      commandId: "cmd-b3-rcpt-1",
      platform: "douyin",
      status: "prefilled",
      note: "缺安全头应拒",
    },
  });
  assert.equal(missingHeaderRes.statusCode, 403);

  // OPTIONS 预检允许 POST 与 X-Video-Factory-Request
  const preflightRes = await h.app.inject({
    method: "OPTIONS",
    url: `/api/agent/v1/social-publish/tickets/${videoTicket}/receipts`,
    headers: { origin: extOrigin },
  });
  assert.equal(preflightRes.statusCode, 204);
  assert.match(String(preflightRes.headers["access-control-allow-methods"] ?? ""), /\bPOST\b/);
  assert.match(String(preflightRes.headers["access-control-allow-headers"] ?? ""), /X-Video-Factory-Request/i);

  // 合法扩展直写回执并幂等重放
  const receiptBody = {
    commandId: "cmd-b3-rcpt-1",
    platform: "douyin",
    status: "prefilled",
    note: "工作台关闭后直写终态回执",
  };
  const ticketReceiptRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/social-publish/tickets/${videoTicket}/receipts`,
    headers: {
      origin: extOrigin,
      "content-type": "application/json",
      "x-video-factory-request": "studio",
    },
    payload: receiptBody,
  });
  assert.equal(ticketReceiptRes.statusCode, 200);
  const updated = ticketReceiptRes.json() as SocialPublishDispatch;
  assert.equal(updated.targets.find(item => item.platform === "douyin")?.status, "prefilled");
  assert.equal(updated.targets.find(item => item.platform === "douyin")?.note, "工作台关闭后直写终态回执");

  const replayRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/social-publish/tickets/${videoTicket}/receipts`,
    headers: {
      origin: extOrigin,
      "content-type": "application/json",
      "x-video-factory-request": "studio",
    },
    payload: receiptBody,
  });
  assert.equal(replayRes.statusCode, 200);
  assert.deepEqual(replayRes.json(), updated);

  // 日志 URL 脱敏覆盖 /receipts
  assert.equal(
    redactSocialPublishTicketUrl(`/api/agent/v1/social-publish/tickets/${videoTicket}/receipts`),
    "/api/agent/v1/social-publish/tickets/[REDACTED]/receipts",
  );

  // 过期票据直写返回 410；history-trim 清理已过期票据与 >30d 命令回执
  h.advanceClockMs(16 * 60 * 1000);
  const expiredRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/social-publish/tickets/${videoTicket}/receipts`,
    headers: {
      origin: extOrigin,
      "content-type": "application/json",
      "x-video-factory-request": "studio",
    },
    payload: {
      commandId: "cmd-b3-rcpt-2",
      platform: "bilibili",
      status: "submitted",
      note: "已过期",
    },
  });
  assert.equal(expiredRes.statusCode, 410);

  trimAgentHistory(h.db, { now: () => new Date(h.nowMs() + 31 * 24 * 60 * 60 * 1000) });
  const remainingTickets = Number(h.db.prepare("SELECT COUNT(*) FROM social_publish_tickets").pluck().get());
  const remainingReceipts = Number(h.db.prepare("SELECT COUNT(*) FROM social_publish_command_receipts").pluck().get());
  assert.equal(remainingTickets, 0);
  assert.equal(remainingReceipts, 0);
});

test("Stage 1 (0.1.73)：12 平台矩阵与存量 5 平台兼容、v48->v49 表重建迁移与密钥轮换、/tickets/:ticket/asset、淘宝光合 1.5 GiB/15m 与百家号 8 字门槛、B站音乐叶子分区及多子域 CORS", async t => {
  const secretA = "stage1-secret-alpha-0123456789abcdef012345";
  const secretB = "stage1-secret-bravo-fedcba9876543210987654";
  const previousSecret = process.env.FRAME_CREDENTIAL_SECRET;
  process.env.FRAME_CREDENTIAL_SECRET = secretA;
  t.after(() => {
    if (previousSecret === undefined) delete process.env.FRAME_CREDENTIAL_SECRET;
    else process.env.FRAME_CREDENTIAL_SECRET = previousSecret;
  });

  // —— 1) 真实 v48 -> v49 SQLite 父表重建迁移核验（存量票据行与双复合索引完整保留） ——
  const migDir = await mkdtemp(path.join(tmpdir(), "frame-social-mig-v49-"));
  t.after(async () => {
    await rm(migDir, { recursive: true, force: true });
  });
  {
    const preDb = new Database(path.join(migDir, "agent.db"));
    preDb.pragma("journal_mode = WAL");
    preDb.pragma("foreign_keys = ON");
    preDb.exec(`CREATE TABLE agent_schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)`);
    for (const mig of MIGRATIONS) {
      if (mig.version > 48) break;
      if (mig.foreignKeys === "off") preDb.pragma("foreign_keys = OFF");
      preDb.transaction(() => {
        for (const sql of mig.statements) preDb.exec(sql);
        mig.data?.(preDb);
        preDb.prepare("INSERT INTO agent_schema_migrations(version, applied_at) VALUES (?, ?)").run(
          mig.version,
          "2026-12-28T00:00:00.000Z",
        );
      }).immediate();
      if (mig.foreignKeys === "off") preDb.pragma("foreign_keys = ON");
    }
    configureCredentialCipher(preDb, secretA);
    preDb.prepare(
      `INSERT INTO conversations(id, owner_id, title, revision, created_seq, epoch, pi_session_id, created_at, updated_at)
       VALUES ('conv-pre49', 'owner-pre49', '旧库会话', 1, 1, 0, 'pi-pre49', '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z')`,
    ).run();
    preDb.prepare(
      `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
       VALUES ('art-pre49', 'conv-pre49', 'owner-pre49', '旧库成片', 'video', NULL, 'rev-pre49', 1, 1, '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z')`,
    ).run();
    preDb.prepare(
      `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, request_id, run_id, digest, content_json, created_at, origin_kind)
       VALUES ('rev-pre49', 'art-pre49', 1, NULL, NULL, NULL, 'sha256:00', '{"format":"media","blobId":"blob-pre49","mimeType":"video/mp4"}', '2026-12-28T00:00:00.000Z', 'production_output')`,
    ).run();
    preDb.prepare(
      `INSERT INTO production_blobs(id, owner_id, conversation_id, digest, mime_type, size_bytes, duration_ms, created_at)
       VALUES ('blob-pre49', 'owner-pre49', 'conv-pre49', 'sha256:11', 'video/mp4', 1024, 3000, '2026-12-28T00:00:00.000Z')`,
    ).run();
    preDb.prepare(
      `INSERT INTO social_publish_dispatches(
         dispatch_id, owner_id, artifact_id, revision_id, mode, scheduled_publish_at,
         video_file_name, mime_type, size_bytes, video_ticket, ticket_expires_at, targets_json, created_at
       ) VALUES (
         'spd-pre49', 'owner-pre49', 'art-pre49', 'rev-pre49', 'prefill_review', NULL,
         'pre49.mp4', 'video/mp4', 1024, 'expired', '2026-12-28T00:15:00.000Z', '[]', '2026-12-28T00:00:00.000Z'
       )`,
    ).run();
    preDb.prepare(
      `INSERT INTO social_publish_tickets(
         ticket, dispatch_id, owner_id, blob_id, kind, poster_at_ms, file_name, mime_type, expires_at, created_at
       ) VALUES (
         'hash-pre49-video', 'spd-pre49', 'owner-pre49', 'blob-pre49', 'video', NULL,
         'pre49.mp4', 'video/mp4', '2026-12-28T00:15:00.000Z', '2026-12-28T00:00:00.000Z'
       )`,
    ).run();
    preDb.close();

    const upgraded = openAgentDatabase(migDir);
    try {
      assert.equal(
        upgraded.prepare("SELECT COUNT(*) FROM agent_schema_migrations WHERE version = 49").pluck().get(),
        1,
      );
      const survivedTicket = upgraded
        .prepare("SELECT ticket, blob_id, kind, ordinal, asset_key FROM social_publish_tickets WHERE ticket = 'hash-pre49-video'")
        .get() as { ticket: string; blob_id: string | null; kind: string; ordinal: number; asset_key: string } | undefined;
      assert.deepEqual(survivedTicket, {
        ticket: "hash-pre49-video",
        blob_id: "blob-pre49",
        kind: "video",
        ordinal: 0,
        asset_key: "video:0",
      });
      const indexes = upgraded
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type = 'index'
             AND name IN ('idx_social_publish_tickets_expires', 'idx_social_publish_tickets_owner_expires')`,
        )
        .all() as { name: string }[];
      assert.equal(indexes.length, 2);
    } finally {
      upgraded.close();
    }
  }

  // —— 2) 12 平台初稿合成（极短标题自动补足百家号 >=8 字、企鹅号 >=6 字、大鱼/生活号 >=5 字）与存量 5 平台草稿无缝合并 ——
  const h = await createSocialPublishHarness(t);
  const mp4Path = path.join(h.dataDir, "stage1-12plat.mp4");
  const videoBytes = await makeMinimalMp4(mp4Path, 3);
  const owner = "owner-stage1";
  const conv = h.runtime.service.createConversation(owner, {
    commandId: "cmd-stage1-conv",
    title: "12 平台与资产票据测试",
  }).conversation;
  const nowIso = new Date(h.nowMs()).toISOString();

  const shortSeed = seedVideoWithSubtitlesAndScript({
    db: h.db,
    blobs: h.blobs,
    ownerId: owner,
    conversationId: conv.id,
    videoBytes,
    artifactTitle: "缆车！",
    durationMs: 3000,
    nowIso,
  });

  const view12 = h.runtime.service.getSocialPublishView(owner, shortSeed.artifactId, shortSeed.revisionId);
  assert.equal(view12.draft.modality, "video");
  assert.equal(view12.draft.platforms.length, DOMESTIC_PLATFORM_ORDER.length);
  assert.deepEqual(
    view12.draft.platforms.map(p => p.platform),
    [...DOMESTIC_PLATFORM_ORDER],
  );
  assert.deepEqual(
    view12.draft.platforms.filter(p => p.enabled).map(p => p.platform),
    [...PRIMARY_DOMESTIC_PLATFORMS],
  );
  assert.deepEqual(
    view12.draft.platforms.filter(p => !p.enabled).map(p => p.platform),
    [...EXTENDED_DOMESTIC_PLATFORMS],
  );

  // 将全部 12 平台全部设为 enabled: true，验证生成的默认文案在所有 12 平台零报错通过
  const all12Enabled = view12.draft.platforms.map(p => ({ ...p, enabled: true }));
  assert.deepEqual(
    validateSocialPublishPlatforms(all12Enabled, {
      requireAtLeastOneEnabled: true,
      durationMs: view12.draft.durationMs,
      sizeBytes: view12.draft.sizeBytes,
    }),
    [],
  );
  assert.ok(countChars(all12Enabled.find(p => p.platform === "baijiahao")!.title) >= 8);
  assert.ok(countChars(all12Enabled.find(p => p.platform === "penguin")!.title) >= 6);
  assert.ok(countChars(all12Enabled.find(p => p.platform === "dayu")!.title) >= 5);
  assert.ok(countChars(all12Enabled.find(p => p.platform === "alipay_life")!.title) >= 5);

  // 模拟数据库存量 0.1.72 仅含 5 平台的草稿行：GET 自动补齐为 12 平台且保留原 5 平台编辑，且旧 5 平台请求体可直接保存/投递
  const legacy5Platforms = view12.draft.platforms
    .filter(p => (PRIMARY_DOMESTIC_PLATFORMS as readonly string[]).includes(p.platform))
    .map(p => (p.platform === "douyin" ? { ...p, title: "存量五平台抖音标题" } : p));
  h.db
    .prepare(
      `INSERT INTO social_publish_drafts(owner_id, artifact_id, revision_id, mode, scheduled_publish_at, platforms_json, updated_at)
       VALUES (?, ?, ?, 'prefill_review', NULL, ?, ?)`,
    )
    .run(owner, shortSeed.artifactId, shortSeed.revisionId, canonicalJson(legacy5Platforms), nowIso);

  const hydratedFromLegacy5 = h.runtime.service.getSocialPublishView(owner, shortSeed.artifactId, shortSeed.revisionId);
  assert.equal(hydratedFromLegacy5.draft.platforms.length, DOMESTIC_PLATFORM_ORDER.length);
  assert.equal(hydratedFromLegacy5.draft.platforms[0].title, "存量五平台抖音标题");
  assert.ok(
    hydratedFromLegacy5.draft.platforms
      .filter(p => (EXTENDED_DOMESTIC_PLATFORMS as readonly string[]).includes(p.platform))
      .every(p => p.enabled === false && p.title.length > 0),
  );

  const saveLegacy5Res = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${shortSeed.artifactId}/revisions/${shortSeed.revisionId}/social-publish/draft`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-save-legacy-5",
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: legacy5Platforms,
    },
  });
  assert.equal(saveLegacy5Res.statusCode, 200);
  assert.equal((saveLegacy5Res.json() as SocialPublishView).draft.platforms.length, DOMESTIC_PLATFORM_ORDER.length);

  // —— 3) B站音乐叶子分区（28/31/59/193）推理与主分区 3 拦截 ——
  assert.equal(ALLOWED_BILIBILI_TIDS.has(28), true);
  assert.equal(ALLOWED_BILIBILI_TIDS.has(31), true);
  assert.equal(ALLOWED_BILIBILI_TIDS.has(59), true);
  assert.equal(ALLOWED_BILIBILI_TIDS.has(193), true);
  assert.equal(ALLOWED_BILIBILI_TIDS.has(3), false);

  for (const musicCase of [
    { title: "深夜木吉他指弹演奏实录", expectedTid: 59 },
    { title: "女声粤语翻唱 cover 现场版", expectedTid: 31 },
    { title: "独立音乐人原创歌曲单曲首发", expectedTid: 28 },
    { title: "年度单曲官方MV概念音乐视频", expectedTid: 193 },
  ]) {
    const mSeed = seedVideoWithSubtitlesAndScript({
      db: h.db,
      blobs: h.blobs,
      ownerId: owner,
      conversationId: conv.id,
      videoBytes,
      workTitle: musicCase.title,
      artifactTitle: musicCase.title,
      nowIso,
    });
    const mView = h.runtime.service.getSocialPublishView(owner, mSeed.artifactId, mSeed.revisionId);
    assert.equal(
      mView.draft.platforms.find(p => p.platform === "bilibili")!.bilibiliTid,
      musicCase.expectedTid,
      `expected tid ${musicCase.expectedTid} for "${musicCase.title}"`,
    );
  }

  const badRootMusicTid = view12.draft.platforms.map(p =>
    p.platform === "bilibili" ? { ...p, enabled: true, bilibiliTid: 3 } : p,
  );
  const badRootTidRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${shortSeed.artifactId}/revisions/${shortSeed.revisionId}/social-publish/draft`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-bad-bili-tid-3",
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: badRootMusicTid,
    },
  });
  assert.equal(badRootTidRes.statusCode, 400);
  assert.equal((badRootTidRes.json() as { code: string }).code, "INVALID_INPUT");

  // —— 4) 扩展平台专属规则：百家号 <8 字拦截、淘宝光合 >1.5 GiB 与 >15 分钟仅在启用时拦截 ——
  const shortBaijiahao = view12.draft.platforms.map(p =>
    p.platform === "baijiahao" ? { ...p, enabled: true, title: "只有七个字标题" } : p,
  );
  const shortBjhRes = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${shortSeed.artifactId}/revisions/${shortSeed.revisionId}/social-publish/draft`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-bad-bjh-7chars",
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: shortBaijiahao,
    },
  });
  assert.equal(shortBjhRes.statusCode, 400);
  assert.match((shortBjhRes.json() as { message: string }).message, /8–30/);

  // 构造一条时长 16 分钟（> 淘宝光合 15m）的修订，且验证 sizeBytes > 1.5 GiB 校验
  const overGuangheSize = 1610612736 + 1024; // 1.5 GiB + 1 KiB
  assert.equal(
    validateSocialPublishPlatforms(
      view12.draft.platforms.map(p =>
        p.platform === "taobao_guanghe" ? { ...p, enabled: false } : p,
      ),
      { requireAtLeastOneEnabled: true, sizeBytes: overGuangheSize, durationMs: 16 * 60_000 },
    ).length,
    0,
    "淘宝光合未勾选时不得阻断 1.5GiB+ / 16m 成片推送到其他平台",
  );
  const guangheEnabledIssues = validateSocialPublishPlatforms(
    view12.draft.platforms.map(p =>
      p.platform === "taobao_guanghe" ? { ...p, enabled: true } : { ...p, enabled: false },
    ),
    { requireAtLeastOneEnabled: true, sizeBytes: overGuangheSize, durationMs: 16 * 60_000 },
  );
  assert.ok(guangheEnabledIssues.some(i => i.platform === "taobao_guanghe" && i.field === "videoSize"));
  assert.ok(guangheEnabledIssues.some(i => i.platform === "taobao_guanghe" && i.field === "videoDuration"));

  const longSeed = seedVideoWithSubtitlesAndScript({
    db: h.db,
    blobs: h.blobs,
    ownerId: owner,
    conversationId: conv.id,
    videoBytes,
    artifactTitle: "十六分钟长视频压测",
    durationMs: 16 * 60_000,
    nowIso,
  });
  const longView = h.runtime.service.getSocialPublishView(owner, longSeed.artifactId, longSeed.revisionId);
  const saveLongWithGuangheDisabled = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${longSeed.artifactId}/revisions/${longSeed.revisionId}/social-publish/draft`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-long-guanghe-disabled",
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: longView.draft.platforms, // taobao_guanghe 默认为 false
    },
  });
  assert.equal(saveLongWithGuangheDisabled.statusCode, 200);

  const saveLongWithGuangheEnabled = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${longSeed.artifactId}/revisions/${longSeed.revisionId}/social-publish/draft`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-long-guanghe-enabled",
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: longView.draft.platforms.map(p =>
        p.platform === "taobao_guanghe" ? { ...p, enabled: true } : p,
      ),
    },
  });
  assert.equal(saveLongWithGuangheEnabled.statusCode, 400);
  assert.match((saveLongWithGuangheEnabled.json() as { message: string }).message, /15 分钟/);

  // —— 5) 12 平台全量投递、dispatchTicket + /tickets/:ticket/asset 流式端点、多子域 CORS、media-retention 与主密钥轮换 ——
  const dispatch12Res = await h.app.inject({
    method: "POST",
    url: `/api/agent/v1/artifacts/${shortSeed.artifactId}/revisions/${shortSeed.revisionId}/social-publish/dispatches`,
    headers: studioMutationHeaders(owner),
    payload: {
      commandId: "cmd-dispatch-all-12",
      confirmExternalPublish: true,
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms: all12Enabled,
    },
  });
  assert.equal(dispatch12Res.statusCode, 200);
  const dispatch12 = dispatch12Res.json() as SocialPublishDispatch;
  assert.equal(dispatch12.targets.length, DOMESTIC_PLATFORM_ORDER.length);
  assert.equal(dispatch12.modality, "video");
  assert.equal(dispatch12.targets.find(t => t.platform === "weibo")?.doubleHashTag, true);
  assert.ok(dispatch12.dispatchTicketUrl);
  assert.ok(dispatch12.receiptsTicketUrl);
  assert.equal(dispatch12.assets?.length, 1);
  const videoAsset = dispatch12.assets![0]!;
  assert.equal(videoAsset.role, "video");
  assert.equal(videoAsset.ordinal, 0);
  assert.equal(videoAsset.sizeBytes, videoBytes.length);
  assert.match(videoAsset.url, /^\/api\/agent\/v1\/social-publish\/tickets\/tkt_[A-Za-z0-9_-]{32}\/asset$/);

  const rawDispatchTicket = dispatch12.dispatchTicketUrl!.split("/").at(-2)!;
  const rawVideoTicket = dispatch12.videoUrl.split("/").at(-2)!;
  const rawAssetTicket = videoAsset.url.split("/").at(-2)!;
  assert.notEqual(rawDispatchTicket, rawVideoTicket);
  assert.notEqual(rawAssetTicket, rawVideoTicket);
  assert.notEqual(rawDispatchTicket, rawAssetTicket);

  // Fastify 日志脱敏覆盖 /asset
  assert.equal(
    redactSocialPublishTicketUrl(`${videoAsset.url}?token=1`),
    "/api/agent/v1/social-publish/tickets/[REDACTED]/asset?token=1",
  );

  // dispatchTicket 仅授权访问 /dispatch 与 /receipts，严禁混用读取 /video、/poster 或 /asset
  const authByDispatchTicket = await h.app.inject({
    method: "GET",
    url: dispatch12.dispatchTicketUrl!,
    headers: { origin: "chrome-extension://abcdefghijklmnop" },
  });
  assert.equal(authByDispatchTicket.statusCode, 200);
  const authBody = authByDispatchTicket.json() as SocialPublishTicketDispatchResponse;
  assert.deepEqual(authBody, { dispatch: dispatch12 });
  assert.equal(authBody.dispatch.videoUrl, dispatch12.videoUrl);

  for (const forbiddenKindSuffix of ["video", "poster", "asset"] as const) {
    const res = await h.app.inject({
      method: "GET",
      url: `/api/agent/v1/social-publish/tickets/${rawDispatchTicket}/${forbiddenKindSuffix}`,
    });
    assert.equal(res.statusCode, 404, `dispatch ticket must not resolve /${forbiddenKindSuffix}`);
  }

  // dispatchTicket 直写扩展平台（如百家号）回执成功
  const bjhReceiptRes = await h.app.inject({
    method: "POST",
    url: dispatch12.receiptsTicketUrl!,
    headers: {
      origin: "chrome-extension://abcdefghijklmnop",
      "content-type": "application/json",
      "x-video-factory-request": "studio",
    },
    payload: {
      commandId: "cmd-rcpt-bjh-1",
      platform: "baijiahao",
      status: "prefilled",
      note: "百家号 videoV2 标题与视频已预填",
    },
  });
  assert.equal(bjhReceiptRes.statusCode, 200);
  assert.equal(
    (bjhReceiptRes.json() as SocialPublishDispatch).targets.find(t => t.platform === "baijiahao")?.status,
    "prefilled",
  );

  // /tickets/:ticket/asset 支持 200 全量流、206 Range、304 ETag、416 越界，以及全部 12 平台多子域创作者 Origin 白名单
  const allExpectedOrigins = DOMESTIC_PLATFORM_ORDER.flatMap(p => DOMESTIC_PLATFORM_SPECS[p].creatorOrigins);
  for (const expectedOrigin of allExpectedOrigins) {
    assert.equal(DOMESTIC_CREATOR_ORIGINS.has(expectedOrigin), true, `missing origin ${expectedOrigin}`);
    assert.equal(isAllowedSocialPublishTicketOrigin(expectedOrigin, UI_ORIGIN), true);
  }
  for (const multiSubOrigin of [
    "https://mp.toutiao.com",
    "https://studio.ixigua.com",
    "https://baijiahao.baidu.com",
    "https://om.qq.com",
    "https://mp.dayu.com",
    "https://mp.youku.com",
    "https://guanghe.taobao.com",
    "https://b.alipay.com",
    "https://s.alipay.com",
    "https://c.alipay.com",
    "https://t.bilibili.com",
  ]) {
    const optRes = await h.app.inject({
      method: "OPTIONS",
      url: videoAsset.url,
      headers: {
        origin: multiSubOrigin,
        "access-control-request-method": "GET",
        "access-control-request-headers": "Range",
      },
    });
    assert.equal(optRes.statusCode, 204, `OPTIONS failed for ${multiSubOrigin}`);
    assert.equal(optRes.headers["access-control-allow-origin"], multiSubOrigin);
  }

  for (const untrustedOrigin of ["https://sub.s.alipay.com", "https://evil-alipay.com"]) {
    assert.equal(isAllowedSocialPublishTicketOrigin(untrustedOrigin, UI_ORIGIN), false);
    const blocked = await h.app.inject({
      method: "GET",
      url: videoAsset.url,
      headers: { origin: untrustedOrigin },
    });
    assert.equal(blocked.statusCode, 403);
  }

  const assetFullRes = await h.app.inject({
    method: "GET",
    url: videoAsset.url,
    headers: { origin: "https://s.alipay.com" },
  });
  assert.equal(assetFullRes.statusCode, 200);
  assert.equal(assetFullRes.headers["content-type"], "video/mp4");
  assert.equal(assetFullRes.headers["access-control-allow-origin"], "https://s.alipay.com");
  assert.ok(assetFullRes.rawPayload.equals(videoBytes));

  const asset304Res = await h.app.inject({
    method: "GET",
    url: videoAsset.url,
    headers: { "if-none-match": String(assetFullRes.headers.etag) },
  });
  assert.equal(asset304Res.statusCode, 304);

  const assetRangeRes = await h.app.inject({
    method: "GET",
    url: videoAsset.url,
    headers: {
      origin: "https://mp.youku.com",
      range: "bytes=8-39",
    },
  });
  assert.equal(assetRangeRes.statusCode, 206);
  assert.equal(assetRangeRes.headers["content-range"], `bytes 8-39/${videoBytes.length}`);
  assert.ok(assetRangeRes.rawPayload.equals(videoBytes.subarray(8, 40)));

  const asset416Res = await h.app.inject({
    method: "GET",
    url: videoAsset.url,
    headers: { range: `bytes=${videoBytes.length + 100}-${videoBytes.length + 200}` },
  });
  assert.equal(asset416Res.statusCode, 416);

  // 主密钥轮换覆盖 dispatch_ticket 与 assets_json
  const storedBeforeRotate = h.db
    .prepare("SELECT dispatch_ticket, assets_json FROM social_publish_dispatches WHERE dispatch_id = ?")
    .get(dispatch12.dispatchId) as { dispatch_ticket: string; assets_json: string };
  assert.ok(storedBeforeRotate.dispatch_ticket.startsWith("enc:v1:"));
  assert.ok(storedBeforeRotate.assets_json.startsWith("enc:v1:"));
  assert.ok(!storedBeforeRotate.dispatch_ticket.includes(rawDispatchTicket));
  assert.ok(!storedBeforeRotate.assets_json.includes(rawAssetTicket));

  rotateCredentialSecret(h.db, secretA, secretB);

  const storedAfterRotate = h.db
    .prepare("SELECT dispatch_ticket, assets_json FROM social_publish_dispatches WHERE dispatch_id = ?")
    .get(dispatch12.dispatchId) as { dispatch_ticket: string; assets_json: string };
  assert.notEqual(storedAfterRotate.dispatch_ticket, storedBeforeRotate.dispatch_ticket);
  assert.notEqual(storedAfterRotate.assets_json, storedBeforeRotate.assets_json);

  const readAfterRotate = await h.app.inject({
    method: "GET",
    url: dispatch12.dispatchTicketUrl!,
  });
  assert.equal(readAfterRotate.statusCode, 200);
  assert.equal(
    (readAfterRotate.json() as SocialPublishTicketDispatchResponse).dispatch.assets?.[0]?.url,
    videoAsset.url,
  );

  // media-retention：即使仅剩无 blob_id 的 dispatch 票据 + kind='asset' 票据，超龄非 head blob 依然受保护不可误删
  const oldIso = new Date(h.nowMs() - 45 * 24 * 60 * 60 * 1000).toISOString();
  const newerBlob = h.blobs.persist(owner, conv.id, Buffer.concat([videoBytes, Buffer.from("head2")]), "video/mp4", 3000);
  const revHead2 = newAgentId("rev");
  const head2Content: MediaContent = { format: "media", blobId: newerBlob.id, mimeType: "video/mp4", durationMs: 3000 };
  h.db
    .prepare(
      `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, request_id, run_id, digest, content_json, created_at, origin_kind)
       VALUES (?, ?, 2, ?, NULL, NULL, ?, ?, ?, 'production_output')`,
    )
    .run(revHead2, shortSeed.artifactId, shortSeed.revisionId, digestOf(head2Content), canonicalJson(head2Content), nowIso);
  h.db
    .prepare("UPDATE artifacts SET head_revision_id = ?, head_revision_number = 2 WHERE id = ?")
    .run(revHead2, shortSeed.artifactId);
  h.db.prepare("UPDATE production_blobs SET created_at = ? WHERE id = ?").run(oldIso, shortSeed.blobId);
  h.db.prepare("UPDATE artifact_revisions SET created_at = ? WHERE id = ?").run(oldIso, shortSeed.revisionId);
  h.db
    .prepare("DELETE FROM social_publish_tickets WHERE dispatch_id = ? AND kind IN ('video', 'poster')")
    .run(dispatch12.dispatchId);

  assert.equal(
    h.runtime.service.storageUsage(owner).reclaimableBytes,
    0,
    "active asset ticket must protect aged non-head blob while dispatch ticket has NULL blob_id",
  );

  // 推进 16 分钟过期并执行 sweep：/asset 返回 410，且库内 dispatch_ticket 与 assets_json 均彻底脱敏为 expired
  h.advanceClockMs(16 * 60 * 1000);
  const expiredAssetRes = await h.app.inject({ method: "GET", url: videoAsset.url });
  assert.equal(expiredAssetRes.statusCode, 410);

  const sweepRes = h.runtime.service.sweepSocialPublish();
  assert.ok(sweepRes.scrubbedDispatches >= 1);
  const scrubbedRow = h.db
    .prepare("SELECT video_ticket, dispatch_ticket, assets_json FROM social_publish_dispatches WHERE dispatch_id = ?")
    .get(dispatch12.dispatchId) as { video_ticket: string; dispatch_ticket: string; assets_json: string };
  assert.equal(scrubbedRow.video_ticket, "expired");
  assert.equal(scrubbedRow.dispatch_ticket, "expired");
  assert.ok(scrubbedRow.assets_json.startsWith("enc:v1:"));
  assert.ok(!scrubbedRow.assets_json.includes(rawAssetTicket));
  const openedScrubbedAssets = h.db.prepare("SELECT frame_open(?)").pluck().get(scrubbedRow.assets_json) as string;
  assert.ok(!openedScrubbedAssets.includes(rawAssetTicket));
  assert.ok(openedScrubbedAssets.includes("/api/agent/v1/social-publish/tickets/expired/asset"));
});
