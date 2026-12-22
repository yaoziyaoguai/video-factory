import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import {
  emptyReferences,
  insertConversation,
  insertMessage,
  insertQueuedRequest,
  nextQueueSeq,
  nextSeq,
} from "../src/server/agent/conversation-store.js";
import {
  aggregateExplicitCutConstraints,
  emptyExplicitCutConstraints,
  isSegmentLockedByExplicitConstraints,
  overlapsLockedTimelineRange,
  validateExplicitCutConstraintsForRenderOp,
  validateExplicitCutConstraintsForSegments,
} from "../src/server/agent/cut-point-constraints.js";
import { openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import { extractAuthoritativeTurnInlineScript } from "../src/server/agent/director/inline-script.js";
import { resolveTurnEffectiveInstructionFacts } from "../src/server/agent/director/turn-work-scope.js";
import { AgentToolError } from "../src/server/agent/errors.js";
import {
  buildInstructionFacts,
  readInstructionFacts,
  resolveEffectiveInstructionFacts,
} from "../src/server/agent/instruction-facts.js";
import {
  MAX_SINGLE_RENDER_DURATION_SECONDS,
  type TimeRangeMs,
} from "../src/server/agent/media-outbound-gateway.js";
import {
  planMixedCut,
  wantsNarratedAutoPolish,
} from "../src/server/agent/mixed-cut-planner.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import {
  assertDelegatedSubtitleNotOmittedForDataCards,
  resolveRenderNarrationOriginalGain,
  verifyRenderScopeAndMediaRefs,
} from "../src/server/agent/render-precheck.js";
import { canonicalJson } from "../src/server/agent/util.js";
import type { RenderFileProbe } from "../src/server/agent/artifact-store.js";
import type { ToolRenderProject } from "../src/shared/agent/generated/contracts.js";

const NOW = "2026-12-23T01:30:00.000Z";

async function openTempDb(t: test.TestContext): Promise<{ db: AgentDatabase; dir: string; blobs: ProductionBlobs }> {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-s25-p1b-contracts-"));
  const db = openAgentDatabase(dir);
  const blobs = new ProductionBlobs(db, path.join(dir, "blobs"), () => NOW);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { db, dir, blobs };
}

function seedWorkWithSubtitle(
  db: AgentDatabase,
  opts: {
    ownerId: string;
    conversationId: string;
    workId: string;
    narBlobId: string;
    narArtId: string;
    narRevId: string;
    subArtId: string;
    subRevId: string;
    subRevNum?: number;
    approved?: boolean;
    manualEdited?: boolean;
    extraDraftSubRevId?: string;
    seqBase: number;
  },
): void {
  db.prepare("INSERT OR IGNORE INTO works(id, owner_id, conversation_id) VALUES (?, ?, ?)").run(
    opts.workId, opts.ownerId, opts.conversationId,
  );
  db.prepare(
    `INSERT OR IGNORE INTO production_blobs(id, owner_id, conversation_id, digest, mime_type, size_bytes, duration_ms, created_at)
     VALUES (?, ?, ?, ?, 'audio/wav', 2048, 4000, ?)`,
  ).run(opts.narBlobId, opts.ownerId, opts.conversationId, `dig-${opts.narBlobId}`, NOW);

  // 配音媒体产物
  db.prepare(
    `INSERT OR IGNORE INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES (?, ?, ?, '配音', 'audio', ?, ?, 1, ?, ?, ?)`,
  ).run(opts.narArtId, opts.conversationId, opts.ownerId, opts.workId, opts.narRevId, opts.seqBase, NOW, NOW);
  db.prepare(
    `INSERT OR IGNORE INTO artifact_revisions(id, artifact_id, revision_number, digest, content_json, origin_kind, created_at)
     VALUES (?, ?, 1, ?, ?, 'delivered', ?)`,
  ).run(
    opts.narRevId,
    opts.narArtId,
    `dig-${opts.narRevId}`,
    JSON.stringify({ format: "media", mimeType: "audio/wav", blobId: opts.narBlobId, durationMs: 4000 }),
    NOW,
  );

  // 字幕产物与修订
  const subBinding = { workId: opts.workId, groupId: "grp-sub", itemId: "item-sub" };
  const subContent = {
    format: "subtitles",
    stylePreset: "clean_white",
    source: { kind: "artifact_revision", artifactId: opts.narArtId, revisionId: opts.narRevId },
    cues: [
      { id: "c1", startMs: 0, endMs: 1800, text: "欢迎来到展厅" },
      { id: "c2", startMs: 1900, endMs: 3800, text: "一起看新品演示" },
    ],
  };
  const subRevNum = opts.subRevNum ?? (opts.manualEdited ? 2 : 1);
  db.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES (?, ?, ?, '同步字幕', 'script', ?, ?, ?, ?, ?, ?)`,
  ).run(opts.subArtId, opts.conversationId, opts.ownerId, opts.workId, opts.subRevId, subRevNum, opts.seqBase + 1, NOW, NOW);
  let baseRevId: string | null = null;
  if (opts.manualEdited) {
    baseRevId = `${opts.subRevId}-v1-auto`;
    db.prepare(
      `INSERT INTO artifact_revisions(id, artifact_id, revision_number, request_id, digest, content_json, creation_binding_json, origin_kind, created_at)
       VALUES (?, ?, 1, 'req-create-sub', ?, ?, ?, 'delivered', ?)`,
    ).run(baseRevId, opts.subArtId, `dig-${baseRevId}`, JSON.stringify(subContent), JSON.stringify(subBinding), NOW);
  }
  db.prepare(
    `INSERT INTO artifact_revisions(id, artifact_id, revision_number, base_revision_id, request_id, digest, content_json, creation_binding_json, origin_kind, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'delivered', ?)`,
  ).run(
    opts.subRevId,
    opts.subArtId,
    subRevNum,
    baseRevId,
    opts.manualEdited ? null : "req-create-sub",
    `dig-${opts.subRevId}`,
    JSON.stringify(subContent),
    JSON.stringify(subBinding),
    NOW,
  );
  if (opts.extraDraftSubRevId) {
    db.prepare(
      `INSERT INTO artifact_revisions(id, artifact_id, revision_number, request_id, digest, content_json, creation_binding_json, origin_kind, created_at)
       VALUES (?, ?, ?, 'req-other-sub', ?, ?, ?, 'delivered', ?)`,
    ).run(
      opts.extraDraftSubRevId,
      opts.subArtId,
      subRevNum + 1,
      `dig-${opts.extraDraftSubRevId}`,
      JSON.stringify(subContent),
      JSON.stringify(subBinding),
      NOW,
    );
  }

  const subSourceRef = {
    kind: "artifact_revision",
    artifactId: opts.subArtId,
    revisionId: opts.subRevId,
    digest: `dig-${opts.subRevId}`,
  };
  const workState = {
    groups: [
      {
        id: "grp-sub",
        key: "subtitles",
        title: "字幕",
        items: [
          {
            id: "item-sub",
            key: "narration_subtitles",
            label: "同步字幕",
            role: "subtitle",
            required: true,
            draft: subSourceRef,
            ...(opts.approved ? { approved: subSourceRef } : {}),
          },
        ],
      },
    ],
  };
  db.prepare("UPDATE works SET creation_state_json = ? WHERE id = ?").run(JSON.stringify(workState), opts.workId);

  if (opts.approved) {
    db.prepare(
      `INSERT INTO work_review_confirmations(id, owner_id, conversation_id, subject_scope, work_id, group_id, item_id, action, subject_json, source_kind, source_id, created_at)
       VALUES (?, ?, ?, 'work_item', ?, 'grp-sub', 'item-sub', 'approve', ?, 'user_message', 'msg-approve', ?)`,
    ).run(`conf-${opts.workId}`, opts.ownerId, opts.conversationId, opts.workId, canonicalJson(subSourceRef), NOW);
  }
}

test("基础常量导出、instruction-facts 零正则空壳与 inline-script 独立自含解析", () => {
  assert.equal(MAX_SINGLE_RENDER_DURATION_SECONDS, 120);
  const sampleRange: TimeRangeMs = { startMs: 1000, endMs: 4000 };
  assert.equal(sampleRange.endMs - sampleRange.startMs, 3000);

  const facts = buildInstructionFacts("第2版明天再说，严禁外发画面，不要字幕，保留原声，先停手。");
  assert.equal(facts.parserVersion, 1);
  assert.equal(facts.versionScopes, undefined);
  assert.ok(readInstructionFacts({ text: "任意文本", instruction_facts_json: "{broken-json" }) !== null);
  const eff = resolveEffectiveInstructionFacts(
    [{ text: "任意文本", instruction_facts_json: null, workId: "w1" }],
    [],
    { workId: "w1" },
  );
  assert.equal(eff.factsCorrupt, false);

  const script = extractAuthoritativeTurnInlineScript([
    "请按下面的新稿配音：\n\n新稿：\n第一句展厅开场。第二句展示产品亮点。",
  ]);
  assert.equal(script, "第一句展厅开场。第二句展示产品亮点。");
  assert.equal(
    extractAuthoritativeTurnInlineScript(["旧稿：\n老台词。\n\n新稿：\n新台词。"]),
    null,
  );
});

test("turn-work-scope 仅按结构化 work-binding 追踪作品/修订与已消费边界，不受正文 V2/第2版干扰", async t => {
  const { db } = await openTempDb(t);
  insertConversation(db, NOW, { id: "c1", ownerId: "u1", title: "作用域测试", createdSeq: 1, piSessionId: "pi-1" });
  db.prepare("INSERT INTO works(id, owner_id, conversation_id) VALUES('work-A', 'u1', 'c1'), ('work-B', 'u1', 'c1')").run();
  db.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES('art-A', 'c1', 'u1', '成片A', 'video', 'work-A', 'rev-A2', 2, 1, ?, ?)`,
  ).run(NOW, NOW);
  db.prepare(
    `INSERT INTO artifact_revisions(id, artifact_id, revision_number, digest, content_json, origin_kind, created_at)
     VALUES('rev-A1', 'art-A', 1, 'd1', '{"format":"media"}', 'delivered', ?),
           ('rev-A2', 'art-A', 2, 'd2', '{"format":"media"}', 'delivered', ?)`,
  ).run(NOW, NOW);

  insertMessage(db, NOW, {
    id: "m1", conversationId: "c1", ownerId: "u1", requestId: "req-1",
    role: "user", kind: "chat", state: "completed",
    text: "第2版明天再说。关于第1版，把产品导览V2放片头。",
    target: { workId: "work-A", artifactId: "art-A", revisionId: "rev-A2" },
    references: emptyReferences(), createdSeq: nextSeq(db, "messages", "c1"),
  });
  insertQueuedRequest(db, NOW, {
    id: "req-1", conversationId: "c1", ownerId: "u1", commandId: "cmd-1",
    text: "第2版明天再说。关于第1版，把产品导览V2放片头。",
    target: { workId: "work-A", artifactId: "art-A", revisionId: "rev-A2" },
    skillId: null, modelId: null, queueSeq: nextQueueSeq(db, "c1"), messageId: "m1",
  });
  insertMessage(db, NOW, {
    id: "m2", conversationId: "c1", ownerId: "u1", requestId: "req-1",
    role: "user", kind: "chat", state: "running", text: "节奏再轻快一点。",
    target: null, references: emptyReferences(), createdSeq: nextSeq(db, "messages", "c1"),
  });
  insertMessage(db, NOW, {
    id: "m3-queued", conversationId: "c1", ownerId: "u1", requestId: "req-1",
    role: "user", kind: "chat", state: "queued", text: "排队中尚未消费的插话。",
    target: null, references: emptyReferences(), createdSeq: nextSeq(db, "messages", "c1"),
  });

  // 同作显式 workId 不丢弃同作权威修订，完整归集已消费消息并严格隔离排队未消费消息。
  const sameWork = resolveTurnEffectiveInstructionFacts(db, { ownerId: "u1", conversationId: "c1" }, {
    requestId: "req-1",
    actionSourceMessageId: "m2",
    targetScope: { workId: "work-A" },
  });
  assert.equal(sameWork.ok, true);
  assert.equal(sameWork.scopeCorrupt, false);
  assert.deepEqual(sameWork.consumedTexts, [
    "第2版明天再说。关于第1版，把产品导览V2放片头。",
    "节奏再轻快一点。",
  ]);
  assert.deepEqual(sameWork.newerUnconsumedTexts, ["排队中尚未消费的插话。"]);

  // 跨作品 targetScope 冲突仍严格 fail-closed。
  const wrongWork = resolveTurnEffectiveInstructionFacts(db, { ownerId: "u1", conversationId: "c1" }, {
    requestId: "req-1",
    actionSourceMessageId: "m2",
    targetScope: { workId: "work-B" },
  });
  assert.equal(wrongWork.ok, false);
  assert.equal(wrongWork.scopeCorrupt, true);
});

test("cut-point-constraints 不再从聊天文本抠假锁点，仅执行结构化锁点与物理重叠校验", () => {
  // 自然语言不再通过正则产生假锁点。
  const fromText = aggregateExplicitCutConstraints(["第1镜严格取2-6秒，不要自动调窗，00:05-00:08不要动"]);
  assert.equal(fromText.hasExplicitCutPoints, false);
  assert.equal(fromText.forbidsAutoWindow, false);
  assert.deepEqual(fromText.shotLocks, []);
  assert.equal(wantsNarratedAutoPolish("把这两段拼起来", fromText), true);

  // 结构化锁点（UI 硬锁 / work-memory）仍执行严格物理校验。
  const structural = {
    ...emptyExplicitCutConstraints(),
    hasExplicitCutPoints: true,
    forbidsAutoWindow: true,
    lockedShotIndices: [1],
    shotLocks: [{ shotIndex: 1, sourceStartMs: 2000, sourceEndMs: 6000, reason: "UI 锁段" }],
    timelineLockedRangesMs: [{ startMs: 5000, endMs: 8000, reason: "UI 时段锁" }],
  };
  assert.equal(wantsNarratedAutoPolish("继续精剪", structural), false);
  assert.equal(isSegmentLockedByExplicitConstraints(structural, 0), true);
  assert.equal(isSegmentLockedByExplicitConstraints(structural, 1), false);
  assert.ok(overlapsLockedTimelineRange(structural, 4000, 6000));
  assert.equal(overlapsLockedTimelineRange(structural, 8000, 10000), null);

  validateExplicitCutConstraintsForSegments(structural, [
    { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 4000, originalGain: 1 },
  ]);
  assert.throws(
    () =>
      validateExplicitCutConstraintsForSegments(structural, [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 1 },
      ]),
    (err: unknown) => err instanceof AgentToolError && err.code === "INVALID_INPUT",
  );

  // 两步叠层下游全长承接放行，截断偏移拒单。
  const upstreamOp: ToolRenderProject["operations"][number] = {
    operationId: "cut",
    outputSlot: "draft",
    inputs: [{ kind: "blob", blobId: "b1", digest: "d1" }],
    parameters: {
      assembly: "mixed_concat",
      format: "mp4",
      segments: [{ kind: "video", inputSlot: 0, startMs: 2000, durationMs: 4000 }],
      segmentIds: ["s1"],
    },
    target: { group: { mode: "existing", groupId: "g1" }, item: { mode: "existing", itemId: "i1" } },
  };
  const overlayOpOk: ToolRenderProject["operations"][number] = {
    ...upstreamOp,
    operationId: "overlay",
    inputs: [{ kind: "operation_output", producerOperationId: "cut", outputSlot: "draft" }],
    parameters: {
      assembly: "mixed_concat",
      format: "mp4",
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000 }],
      segmentIds: ["ov1"],
    },
  };
  validateExplicitCutConstraintsForRenderOp(structural, overlayOpOk, [upstreamOp, overlayOpOk]);
  const overlayOpCropped: ToolRenderProject["operations"][number] = {
    ...overlayOpOk,
    parameters: {
      assembly: "mixed_concat",
      format: "mp4",
      segments: [{ kind: "video", inputSlot: 0, startMs: 500, durationMs: 3500 }],
      segmentIds: ["ov1"],
    },
  };
  assert.throws(
    () => validateExplicitCutConstraintsForRenderOp(structural, overlayOpCropped, [upstreamOp, overlayOpCropped]),
    (err: unknown) => err instanceof AgentToolError && err.code === "INVALID_INPUT",
  );
});

test("render-precheck 与 mixed-cut-planner：解除待审字幕直出初剪草稿阻断，保护已认可/手改同源字幕与结构化口型防串音", async t => {
  const { db, dir, blobs } = await openTempDb(t);
  insertConversation(db, NOW, { id: "c1", ownerId: "u1", title: "初剪草稿字幕测试", createdSeq: 1, piSessionId: "pi-sub" });
  insertMessage(db, NOW, {
    id: "m-sub", conversationId: "c1", ownerId: "u1", requestId: "req-sub",
    role: "user", kind: "chat", state: "running", text: "直接帮我剪出初剪草稿",
    target: null, references: emptyReferences(), createdSeq: nextSeq(db, "messages", "c1"),
  });
  insertQueuedRequest(db, NOW, {
    id: "req-sub", conversationId: "c1", ownerId: "u1", commandId: "cmd-sub",
    text: "直接帮我剪出初剪草稿", target: null, skillId: null, modelId: null,
    queueSeq: nextQueueSeq(db, "c1"), messageId: "m-sub",
  });

  // 生成真实物理视频与配音文件并写入 ProductionBlobs（真实媒体探针与校验，零造假）
  const vidFile = path.join(dir, "clip.mp4");
  const narFile = path.join(dir, "nar.wav");
  await execFileAsync("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error", "-threads", "1",
    "-f", "lavfi", "-i", "color=c=#223344:s=640x360:r=24:d=5",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=5",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", vidFile,
  ]);
  await execFileAsync("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error", "-threads", "1",
    "-f", "lavfi", "-i", "sine=frequency=520:sample_rate=48000:duration=4",
    "-c:a", "pcm_s16le", narFile,
  ]);
  const vidBlob = await blobs.persistFromFileAsync("u1", "c1", vidFile, "video/mp4", 5000);
  const narBlob1 = await blobs.persistFromFileAsync("u1", "c1", narFile, "audio/wav", 4000);

  db.prepare(
    `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
     VALUES('art-vid-1', 'c1', 'u1', '原片1', 'video', NULL, 'rev-vid-1', 1, 1, ?, ?)`,
  ).run(NOW, NOW);
  db.prepare(
    `INSERT INTO artifact_revisions(id, artifact_id, revision_number, digest, content_json, origin_kind, created_at)
     VALUES('rev-vid-1', 'art-vid-1', 1, 'dig-rev-vid-1', ?, 'user_upload', ?)`,
  ).run(JSON.stringify({ format: "media", mimeType: "video/mp4", blobId: vidBlob.id, durationMs: 5000 }), NOW);

  // 作品 1：仅有新生成的未点认可字幕草稿（draft_pending_approval, manualEdited=false），绑定真实物理配音 blob
  seedWorkWithSubtitle(db, {
    ownerId: "u1", conversationId: "c1", workId: "work-draft",
    narBlobId: narBlob1.id, narArtId: "art-nar-1", narRevId: "rev-nar-1",
    subArtId: "art-sub-1", subRevId: "rev-sub-1",
    approved: false, manualEdited: false, seqBase: 10,
  });
  // 作品 2：已有用户已认可字幕轨（approved），另有一条未审修订 rev-sub-2-unapproved
  seedWorkWithSubtitle(db, {
    ownerId: "u1", conversationId: "c1", workId: "work-approved",
    narBlobId: "b-nar-2", narArtId: "art-nar-2", narRevId: "rev-nar-2",
    subArtId: "art-sub-2", subRevId: "rev-sub-2-ok",
    approved: true, manualEdited: false, extraDraftSubRevId: "rev-sub-2-unapproved", seqBase: 20,
  });
  // 作品 3：已有用户手改字幕草稿（draft_pending_approval, manualEdited=true），另有未审修订 rev-sub-3-other
  seedWorkWithSubtitle(db, {
    ownerId: "u1", conversationId: "c1", workId: "work-manual",
    narBlobId: "b-nar-3", narArtId: "art-nar-3", narRevId: "rev-nar-3",
    subArtId: "art-sub-3", subRevId: "rev-sub-3-manual",
    approved: false, manualEdited: true, extraDraftSubRevId: "rev-sub-3-other", seqBase: 30,
  });

  const makeProbes = (narBlobId: string): Map<string, RenderFileProbe> => new Map<string, RenderFileProbe>([
    [vidBlob.id, { ok: true, kind: "video", durationMs: 5000, videoDurationMs: 5000, width: 640, height: 360, hasAudio: true }],
    [narBlobId, { ok: true, kind: "audio", durationMs: 4000 }],
  ]);

  const makeProject = (
    workId: string,
    narArtId: string,
    narRevId: string,
    subtitles?: { track: { artifactId: string; revisionId: string }; mode: "burn_in" },
    originalGain?: number,
  ): ToolRenderProject => ({
    workId,
    title: "初剪成片草稿",
    scope: "初剪草稿",
    purpose: "draft",
    inputSources: [
      { kind: "artifact_revision", artifactId: "art-vid-1", revisionId: "rev-vid-1", digest: "dig-rev-vid-1" },
      { kind: "artifact_revision", artifactId: narArtId, revisionId: narRevId, digest: `dig-${narRevId}` },
    ],
    reviewInputs: [],
    operations: [{
      operationId: "final",
      outputSlot: "video",
      inputs: [
        { kind: "artifact_revision", artifactId: "art-vid-1", revisionId: "rev-vid-1", digest: "dig-rev-vid-1" },
        { kind: "artifact_revision", artifactId: narArtId, revisionId: narRevId, digest: `dig-${narRevId}` },
      ],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        fps: 24,
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, ...(originalGain !== undefined ? { originalGain } : {}) }],
        segmentIds: ["s1"],
        narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
        ...(subtitles ? { subtitles } : {}),
      },
      target: { group: { mode: "existing", groupId: "g1" }, item: { mode: "existing", itemId: "i1" } },
    }],
  });

  // 1) 作品 1（未认可新字幕草稿）：
  //    a) planMixedCut 允许直接绑定待审字幕草稿直出初剪草稿，且如实保持 draft_pending_approval（绝不伪造 approved）！
  const plan = await planMixedCut(
    db,
    blobs,
    { ownerId: "u1", conversationId: "c1" },
    {
      workId: "work-draft",
      inputs: [
        { kind: "artifact_revision", artifactId: "art-vid-1", revisionId: "rev-vid-1", digest: "dig-rev-vid-1" },
        { kind: "artifact_revision", artifactId: "art-nar-1", revisionId: "rev-nar-1", digest: "dig-rev-nar-1" },
      ],
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0 }],
      segmentIds: ["s1"],
      narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
    },
  );
  assert.deepEqual(plan.recommendedParameters.subtitles, {
    track: { artifactId: "art-sub-1", revisionId: "rev-sub-1" },
    mode: "burn_in",
  });
  assert.equal(plan.subtitlePlan.status, "draft_pending_approval");
  assert.deepEqual(plan.subtitlePlan.draftTrackRef, { artifactId: "art-sub-1", revisionId: "rev-sub-1" });
  assert.equal(plan.subtitlePlan.approvedTrackRef, undefined);
  assert.equal(
    db.prepare("SELECT COUNT(*) FROM work_review_confirmations WHERE work_id = 'work-draft'").pluck().get(),
    0,
    "绑定待审字幕草稿绝不得伪造数据库认可记录",
  );

  //    b) render-precheck 放行模型显式绑定该同源待审字幕草稿直接渲染初剪成片草稿！
  const draftProj = makeProject("work-draft", "art-nar-1", "rev-nar-1", {
    track: { artifactId: "art-sub-1", revisionId: "rev-sub-1" },
    mode: "burn_in",
  }, 0);
  const draftIdx = verifyRenderScopeAndMediaRefs(db, { ownerId: "u1", conversationId: "c1" }, draftProj);
  assertDelegatedSubtitleNotOmittedForDataCards(db, draftProj, makeProbes(narBlob1.id), draftIdx, {
    ownerId: "u1", conversationId: "c1", delegatedFullFilm: true, requiresSubtitles: true, userTexts: [],
  });

  // 2) 作品 2（已有已认可字幕轨）：
  //    a) 试图用另一条未审草稿静默覆盖 -> 拦截保护！
  const overwriteApproved = makeProject("work-approved", "art-nar-2", "rev-nar-2", {
    track: { artifactId: "art-sub-2", revisionId: "rev-sub-2-unapproved" },
    mode: "burn_in",
  }, 0);
  const idx2 = verifyRenderScopeAndMediaRefs(db, { ownerId: "u1", conversationId: "c1" }, overwriteApproved);
  assert.throws(
    () =>
      assertDelegatedSubtitleNotOmittedForDataCards(db, overwriteApproved, makeProbes("b-nar-2"), idx2, {
        ownerId: "u1", conversationId: "c1", delegatedFullFilm: true, requiresSubtitles: true, userTexts: [],
      }),
    (err: unknown) => err instanceof AgentToolError && err.code === "INVALID_INPUT" && err.message.includes("禁止静默覆盖"),
  );
  //    b) 试图丢弃已有已认可字幕轨 -> 拦截保护！
  const dropApproved = makeProject("work-approved", "art-nar-2", "rev-nar-2", undefined, 0);
  assert.throws(
    () =>
      assertDelegatedSubtitleNotOmittedForDataCards(db, dropApproved, makeProbes("b-nar-2"), idx2, {
        ownerId: "u1", conversationId: "c1", delegatedFullFilm: true, requiresSubtitles: true, userTexts: [],
      }),
    (err: unknown) => err instanceof AgentToolError && err.code === "INVALID_INPUT" && err.message.includes("静默丢弃"),
  );

  // 3) 作品 3（已有用户手改字幕草稿）：
  //    a) 试图用未审草稿静默覆盖用户手改字幕 -> 拦截保护！
  const overwriteManual = makeProject("work-manual", "art-nar-3", "rev-nar-3", {
    track: { artifactId: "art-sub-3", revisionId: "rev-sub-3-other" },
    mode: "burn_in",
  }, 0);
  const idx3 = verifyRenderScopeAndMediaRefs(db, { ownerId: "u1", conversationId: "c1" }, overwriteManual);
  assert.throws(
    () =>
      assertDelegatedSubtitleNotOmittedForDataCards(db, overwriteManual, makeProbes("b-nar-3"), idx3, {
        ownerId: "u1", conversationId: "c1", delegatedFullFilm: true, requiresSubtitles: true, userTexts: [],
      }),
    (err: unknown) => err instanceof AgentToolError && err.code === "INVALID_INPUT" && err.message.includes("用户手改字幕草稿"),
  );
  //    b) 试图丢弃用户手改字幕草稿 -> 拦截保护！
  const dropManual = makeProject("work-manual", "art-nar-3", "rev-nar-3", undefined, 0);
  assert.throws(
    () =>
      assertDelegatedSubtitleNotOmittedForDataCards(db, dropManual, makeProbes("b-nar-3"), idx3, {
        ownerId: "u1", conversationId: "c1", delegatedFullFilm: true, requiresSubtitles: true, userTexts: [],
      }),
    (err: unknown) => err instanceof AgentToolError && err.code === "INVALID_INPUT" && err.message.includes("静默丢弃"),
  );
  //    c) 绑定用户手改字幕本身 -> 直接放行渲染初剪草稿！
  const keepManual = makeProject("work-manual", "art-nar-3", "rev-nar-3", {
    track: { artifactId: "art-sub-3", revisionId: "rev-sub-3-manual" },
    mode: "burn_in",
  }, 0);
  const idx3Keep = verifyRenderScopeAndMediaRefs(db, { ownerId: "u1", conversationId: "c1" }, keepManual);
  assertDelegatedSubtitleNotOmittedForDataCards(db, keepManual, makeProbes("b-nar-3"), idx3Keep, {
    ownerId: "u1", conversationId: "c1", delegatedFullFilm: true, requiresSubtitles: true, userTexts: [],
  });

  // 4) 音轨/口型结构化物理预检：
  //    a) 不启用 lipSync 时原样尊重模型提交的 originalGain（不再靠正则强改或拦回）
  const kept = resolveRenderNarrationOriginalGain(db, draftProj, makeProbes(narBlob1.id), draftIdx, {
    ownerId: "u1", conversationId: "c1", requestId: "req-sub",
  });
  assert.equal(kept, draftProj);
  //    b) 启用 lipSync 且 originalGain > 0 串音 -> 物理硬拦截！
  const lipConflictProj = makeProject("work-draft", "art-nar-1", "rev-nar-1", undefined, 0.8);
  assert.throws(
    () =>
      resolveRenderNarrationOriginalGain(db, lipConflictProj, makeProbes(narBlob1.id), draftIdx, {
        ownerId: "u1", conversationId: "c1", requestId: "req-sub", lipSync: { enabled: true },
      }),
    (err: unknown) => err instanceof AgentToolError && err.code === "INVALID_INPUT" && err.message.includes("串音"),
  );
});
