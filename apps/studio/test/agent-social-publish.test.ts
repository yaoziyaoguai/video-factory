import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import type { FastifyInstance } from "fastify";
import { buildFrameApp } from "../src/server/agent/app.js";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import type { AgentDatabase } from "../src/server/agent/db.js";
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
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import type {
  MediaContent,
  SocialPublishDispatch,
  SocialPublishDraft,
  SocialPublishPlatformCopy,
  SocialPublishView,
  SubtitleTrack,
} from "../src/shared/agent/generated/contracts.js";
import {
  DOMESTIC_PLATFORM_ORDER,
  WEIXIN_CHANNELS_TITLE_PATTERN,
  countChars,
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
  assert.equal(initial.draft.platforms.find(p => p.platform === "bilibili")!.bilibiliTid, 212); // 美食/咖啡 -> 212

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
  assert.equal(savedView.draft.platforms[1].enabled, false);

  // 再次 GET 返回已保存草稿
  const reread = h.runtime.service.getSocialPublishView(owner, seed.artifactId, seed.revisionId);
  assert.equal(reread.draft.mode, "auto_submit");
  assert.equal(reread.draft.platforms[0].title, "手冲咖啡探店自定义标题");

  // 2) resetToGenerated: true 重新用本地智能提炼器生成五平台初稿并落库返回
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
  assert.ok(resetView.draft.platforms.every(p => p.enabled === true));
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

test("3. 幂等重放与冲突 409、跨用户 404 隔离、票据免 Cookie 全文 200 / Range 206 / 海报抽帧、GET CORS 白名单与 403 拦截、16 分钟过期 404 与回执状态流转", async t => {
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
    1 + 3, // 1 个视频票据 + 3 个启用平台封面票据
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

  // —— 时钟推进 16 分钟后（总超过 15 分钟有效期），视频与封面票据统一失效返回 404 NOT_FOUND ——
  h.advanceClockMs(16 * 60 * 1000);

  const expiredVideoRes = await h.app.inject({
    method: "GET",
    url: dispatch.videoUrl,
    headers: { origin: "https://creator.douyin.com" },
  });
  assert.equal(expiredVideoRes.statusCode, 404);
  assert.equal((expiredVideoRes.json() as { code: string }).code, "NOT_FOUND");

  const expiredPosterRes = await h.app.inject({
    method: "GET",
    url: douyinPosterUrl,
    headers: { origin: "chrome-extension://abc" },
  });
  assert.equal(expiredPosterRes.statusCode, 404);
  assert.equal((expiredPosterRes.json() as { code: string }).code, "NOT_FOUND");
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
  const dispatch = h.runtime.service.createSocialPublishDispatch(owner, seed.artifactId, seed.revisionId, {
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
    const okDispatch = h.runtime.service.createSocialPublishDispatch(owner, artId, revId, {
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
    h.db.prepare("UPDATE social_publish_tickets SET poster_at_ms = 0 WHERE ticket = ?").run(posterTicket);
    const zeroPointRes = await h.app.inject({ method: "GET", url: okDispatch.targets[0].posterUrl });
    assert.equal(zeroPointRes.statusCode, 200);

    h.db.prepare("UPDATE social_publish_tickets SET poster_at_ms = 500 WHERE ticket = ?").run(posterTicket);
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

  const d1 = h.runtime.service.createSocialPublishDispatch(owner, seed.artifactId, seed.revisionId, {
    commandId: "cmd-d1",
    confirmExternalPublish: true,
    mode: "prefill_review",
    scheduledPublishAt: null,
    platforms: basePlatforms,
  });
  const d2 = h.runtime.service.createSocialPublishDispatch(owner, seed.artifactId, seed.revisionId, {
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
  const d3 = h.runtime.service.createSocialPublishDispatch(owner, seed.artifactId, seed.revisionId, {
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
