import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import type {
  CreationBinding,
  MediaContent,
  ProductionIntent,
  RevisionRef,
  ToolRenderProject,
} from "../src/shared/agent/generated/contracts.js";
import {
  applyPrepareProposal,
  getArtifactRow,
  getRevisionRow,
  insertRevision,
} from "../src/server/agent/artifact-store.js";
import {
  emptyReferences,
  insertMessage,
  insertQueuedRequest,
  nextQueueSeq,
  nextSeq,
} from "../src/server/agent/conversation-store.js";
import {
  recordWorkReviewConfirmation,
  requireWork,
} from "../src/server/agent/creative-work.js";
import { exportTimeline } from "../src/server/agent/edit-timeline.js";
import { probeRenderInputs } from "../src/server/agent/media-probe.js";
import { patchEdit } from "../src/server/agent/source-edit.js";
import {
  createSubtitle,
  editSubtitles,
  renderedCues,
  resolvedSubtitle,
} from "../src/server/agent/subtitle-service.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime, LOCAL_CATALOG } from "./helpers/native-render.js";

const runExec = promisify(execFile);

async function makeRealMp4(filePath: string, color: string, durationSec: number): Promise<void> {
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error", "-threads", "1",
    "-f", "lavfi", "-i", `color=c=${color}:s=640x360:r=24:d=${durationSec}`,
    "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${durationSec}`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", filePath,
  ]);
}

async function makeRealNarrationMp3(filePath: string, durationSec: number): Promise<void> {
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error", "-threads", "1",
    "-f", "lavfi", "-i", `sine=frequency=520:sample_rate=48000:duration=${durationSec}`,
    "-c:a", "libmp3lame", "-b:a", "128k", filePath,
  ]);
}

async function ffprobeStreams(filePath: string): Promise<Array<{ codec_type?: string; codec_name?: string }>> {
  const { stdout } = await runExec("ffprobe", [
    "-v", "error", "-show_entries", "stream=codec_type,codec_name", "-of", "json", filePath,
  ]);
  const parsed = JSON.parse(stdout) as { streams?: Array<{ codec_type?: string; codec_name?: string }> };
  return parsed.streams ?? [];
}

async function setupFixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "frame-s25-p2c-sub-draft-"));
  const runtime = await buildLocalRuntime(root);
  t.after(async () => {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const production = runtime.production!;
  const worker = runtime.worker!;
  const owner = "creator-p2c";
  const now = "2026-12-23T04:00:00.000Z";
  const clock = () => now;
  const conversationId = runtime.service.createConversation(owner, {
    commandId: "conv-p2c",
    title: "未认可字幕草稿直出初剪",
  }).conversation.id;
  const scope = { ownerId: owner, conversationId };
  const workId = seedConfirmedWork(db, now, scope).workId;

  const vid1Path = path.join(root, "clip1.mp4");
  const vid2Path = path.join(root, "clip2.mp4");
  const narPath = path.join(root, "nar.mp3");
  await makeRealMp4(vid1Path, "#1f3a5f", 4);
  await makeRealMp4(vid2Path, "#5f2f1f", 4);
  await makeRealNarrationMp3(narPath, 4);

  const registerMedia = async (
    id: string,
    kind: "video" | "audio",
    filePath: string,
    mimeType: "video/mp4" | "audio/mpeg",
    durationMs: number,
    dub?: MediaContent["dub"],
  ): Promise<{ ref: RevisionRef; digest: string; blobId: string }> => {
    const blob = await blobs.persistFromFileAsync(owner, conversationId, filePath, mimeType, durationMs);
    db.prepare(
      `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_number, created_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    ).run(id, conversationId, owner, id, kind, workId, nextSeq(db, "artifacts", conversationId), now, now);
    const content: MediaContent = {
      format: "media",
      blobId: blob.id,
      mimeType,
      durationMs,
      ...(dub ? { dub } : {}),
    };
    const rev = insertRevision(
      db, now, getArtifactRow(db, owner, id)!, null,
      { title: id, kind, content },
      null,
      "user_upload",
    );
    return { ref: { artifactId: id, revisionId: rev.id }, digest: rev.digest, blobId: blob.id };
  };

  const vid1 = await registerMedia("art-vid-1", "video", vid1Path, "video/mp4", 4000);
  const vid2 = await registerMedia("art-vid-2", "video", vid2Path, "video/mp4", 4000);
  const nar = await registerMedia("art-nar-1", "audio", narPath, "audio/mpeg", 4000, {
    voice: "zh-CN-XiaoxiaoNeural",
    rate: "+0%",
    granularity: "word",
    text: "欢迎来到展厅，今天一起体验新品。",
    boundaries: [
      { text: "欢迎来到展厅", offsetMs: 100, durationMs: 1500 },
      { text: "今天一起体验新品", offsetMs: 1800, durationMs: 1800 },
    ],
  });

  const makeRequest = (reqId: string, msgId: string, text: string) => {
    insertMessage(db, now, {
      id: msgId, conversationId, ownerId: owner, requestId: reqId,
      role: "user", kind: "chat", state: "running", text,
      target: null, references: emptyReferences(), createdSeq: nextSeq(db, "messages", conversationId),
    });
    insertQueuedRequest(db, now, {
      id: reqId, conversationId, ownerId: owner, commandId: `cmd-${reqId}`, text,
      target: null, skillId: null, modelId: null, queueSeq: nextQueueSeq(db, conversationId), messageId: msgId,
    });
    return { requestId: reqId, messageId: msgId };
  };

  const runUntilTerminal = async (runId: string) => {
    const deadline = Date.now() + 60_000;
    for (;;) {
      await worker.pollOnce();
      const row = db.prepare("SELECT state, issue_json FROM production_runs WHERE id = ?").get(runId) as {
        state: string; issue_json: string | null;
      };
      if (row.state === "succeeded" || row.state === "failed" || row.state === "cancelled") {
        return row;
      }
      if (Date.now() > deadline) throw new Error(`run ${runId} timed out in state=${row.state}`);
      await new Promise(resolve => setTimeout(resolve, 40));
    }
  };

  const subtitleBindingOf = (ref: RevisionRef): CreationBinding => {
    const rev = getRevisionRow(db, ref.artifactId, ref.revisionId);
    assert.ok(rev?.creation_binding_json, "字幕修订必须带 creation_binding_json");
    return JSON.parse(rev.creation_binding_json) as CreationBinding;
  };

  return {
    root, runtime, db, blobs, production, worker, owner, now, clock,
    conversationId, scope, workId, vid1, vid2, nar, makeRequest, runUntilTerminal, subtitleBindingOf,
  };
}

test("S25-P2C 正例：未认可头版字幕草稿可直出软封与烧录初剪成片、不伪造 approved，且支持导出时间线/字幕与 patchEdit 局改保留", async t => {
  const fx = await setupFixture(t);
  const reqSub = fx.makeRequest("req-sub", "msg-sub", "帮我生成同步字幕并直接剪成初剪成片草稿");

  // 1) createSubtitle 产出未认可最新头版字幕草稿（draft_pending_approval）
  const created = await createSubtitle(
    fx.db,
    fx.blobs,
    fx.clock,
    fx.owner,
    fx.workId,
    {
      commandId: "cmd-create-sub-1",
      expectedRevision: requireWork(fx.db, fx.owner, fx.conversationId, fx.workId).revision,
      source: fx.nar.ref,
      stylePreset: "clean_bottom",
    },
    { id: reqSub.requestId, check: () => {} },
  );
  const subRef = created.artifact;
  const subBinding = fx.subtitleBindingOf(subRef);
  const subConfirmationsBefore = fx.db.prepare(
    "SELECT COUNT(*) FROM work_review_confirmations WHERE owner_id=? AND work_id=? AND group_id=? AND item_id=?",
  ).pluck().get(fx.owner, fx.workId, subBinding.groupId, subBinding.itemId) as number;
  assert.equal(subConfirmationsBefore, 0, "新生成字幕草稿尚无任何认可记录");

  const makeDraftRenderIntent = (
    opId: string,
    mode: "soft" | "burn_in",
    groupKey: string,
    itemKey: string,
  ): ToolRenderProject => ({
    workId: fx.workId,
    title: `初剪成片-${mode}`,
    scope: `直出初剪草稿(${mode})`,
    purpose: "draft",
    inputSources: [
      { kind: "artifact_revision", ...fx.vid1.ref, digest: fx.vid1.digest },
      { kind: "artifact_revision", ...fx.nar.ref, digest: fx.nar.digest },
    ],
    reviewInputs: [],
    operations: [{
      operationId: opId,
      outputSlot: "video",
      inputs: [
        { kind: "artifact_revision", ...fx.vid1.ref, digest: fx.vid1.digest },
        { kind: "artifact_revision", ...fx.nar.ref, digest: fx.nar.digest },
      ],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 640,
        height: 360,
        fps: 24,
        segments: [
          { kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, originalGain: 0 },
          { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 2000, originalGain: 0 },
        ],
        segmentIds: ["seg-1", "seg-2"],
        narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
        subtitles: { track: subRef, mode },
      },
      target: {
        group: { mode: "create", key: groupKey, title: `成片草稿-${mode}`, nextIntent: null },
        item: { mode: "create", key: itemKey, label: `初剪-${mode}`, role: "video", required: false },
      },
    }],
  });

  // 2) 本地零付费 admitLocalRender + 真实 FFmpeg 软封（soft）渲染成功，且物理包含 subtitle 流
  const softIntent = makeDraftRenderIntent("render-soft", "soft", "g-soft", "i-soft");
  const softProbes = await probeRenderInputs(fx.db, fx.blobs, fx.scope, softIntent);
  const softReceipt = fx.production.admitLocalRender(fx.owner, fx.conversationId, reqSub, softIntent, softProbes);
  const softResult = await fx.runUntilTerminal(softReceipt.run.id);
  assert.equal(softResult.state, "succeeded", `soft 渲染应成功: ${softResult.issue_json}`);

  const softOutRev = fx.db.prepare(
    "SELECT id, artifact_id, content_json FROM artifact_revisions WHERE run_id = ? ORDER BY rowid DESC LIMIT 1",
  ).get(softReceipt.run.id) as { id: string; artifact_id: string; content_json: string };
  assert.ok(softOutRev, "应产出初剪成片修订");
  const softContent = JSON.parse(softOutRev.content_json) as MediaContent;
  const softBlob = fx.blobs.get(fx.owner, softContent.blobId);
  const softStreams = await ffprobeStreams(fx.blobs.filePath(softBlob.digest));
  assert.ok(softStreams.some(s => s.codec_type === "video"), "软封 MP4 应包含视频流");
  assert.ok(softStreams.some(s => s.codec_type === "subtitle"), `软封 MP4 应物理内封字幕流: ${JSON.stringify(softStreams)}`);

  // 3) edit-timeline.exportTimeline 与 agent-service.downloadSubtitles 均可正常读取该初剪草稿成片的字幕
  const exportedStream = await exportTimeline(fx.db, fx.blobs, fx.owner, softReceipt.run.id, "fcpxml", softOutRev.id);
  let exportedBytes = 0;
  for await (const chunk of exportedStream) exportedBytes += (chunk as Buffer).length;
  assert.ok(exportedBytes > 0, "导出的工程时间线包应非空");
  const srt = fx.runtime.service.downloadSubtitles(fx.owner, softOutRev.artifact_id, softOutRev.id, "srt");
  assert.match(srt, /欢迎来到展厅/);
  const vtt = fx.runtime.service.downloadSubtitles(fx.owner, softOutRev.artifact_id, softOutRev.id, "vtt");
  assert.match(vtt, /^WEBVTT/);

  // 4) 本地零付费 admitLocalRender + 真实 FFmpeg 烧录（burn_in）渲染成功
  const reqBurn = fx.makeRequest("req-burn", "msg-burn", "出一版硬字幕压制初剪草稿");
  const burnIntent = makeDraftRenderIntent("render-burn", "burn_in", "g-burn", "i-burn");
  const burnProbes = await probeRenderInputs(fx.db, fx.blobs, fx.scope, burnIntent);
  const burnReceipt = fx.production.admitLocalRender(fx.owner, fx.conversationId, reqBurn, burnIntent, burnProbes);
  const burnResult = await fx.runUntilTerminal(burnReceipt.run.id);
  assert.equal(burnResult.state, "succeeded", `burn_in 渲染应成功: ${burnResult.issue_json}`);

  const burnOutRev = fx.db.prepare(
    "SELECT id, artifact_id, content_json FROM artifact_revisions WHERE run_id = ? ORDER BY rowid DESC LIMIT 1",
  ).get(burnReceipt.run.id) as { id: string; artifact_id: string; content_json: string };
  const burnContent = JSON.parse(burnOutRev.content_json) as MediaContent;
  const burnBlob = fx.blobs.get(fx.owner, burnContent.blobId);
  const burnStreams = await ffprobeStreams(fx.blobs.filePath(burnBlob.digest));
  assert.ok(burnStreams.some(s => s.codec_type === "video"), "烧录 MP4 应包含有效视频流");

  // 5) 核实绝不伪造 approved 确认记录：字幕项确认数始终为 0
  const subConfirmationsAfterRender = fx.db.prepare(
    "SELECT COUNT(*) FROM work_review_confirmations WHERE owner_id=? AND work_id=? AND group_id=? AND item_id=?",
  ).pluck().get(fx.owner, fx.workId, subBinding.groupId, subBinding.itemId) as number;
  assert.equal(subConfirmationsAfterRender, 0, "直出初剪草稿绝不得伪造 work_review_confirmations 认可记录");

  // 6) 对初剪成片执行 edit_video(patch)（patchEdit 局改替换第 2 镜），正常保留待审头版字幕轨并可再次本地渲染
  const patchedIntent = patchEdit(fx.db, fx.blobs, fx.scope, {
    action: "patch",
    runId: softReceipt.run.id,
    baseRevisionId: softOutRev.id,
    pictureReplacements: [{
      segmentId: "seg-2",
      source: fx.vid2.ref,
      sourceStartMs: 0,
      preserveOriginalAudio: false,
      replacementGain: 0,
    }],
  });
  const patchedParams = patchedIntent.operations[0]!.parameters;
  assert.equal(patchedParams.assembly, "mixed_concat");
  assert.deepEqual(patchedParams.subtitles?.track, subRef, "patchEdit 局改后必须保留原待审头版字幕轨");
  assert.equal(patchedParams.subtitles?.mode, "soft");

  const reqPatch = fx.makeRequest("req-patch", "msg-patch", "把第 2 镜换成另一个镜头并保留字幕");
  const patchProbes = await probeRenderInputs(fx.db, fx.blobs, fx.scope, patchedIntent);
  const patchReceipt = fx.production.admitLocalRender(fx.owner, fx.conversationId, reqPatch, patchedIntent, patchProbes, softReceipt.run.id);
  const patchResult = await fx.runUntilTerminal(patchReceipt.run.id);
  assert.equal(patchResult.state, "succeeded", `局改后带待审头版字幕渲染应成功: ${patchResult.issue_json}`);

  const subConfirmationsFinal = fx.db.prepare(
    "SELECT COUNT(*) FROM work_review_confirmations WHERE owner_id=? AND work_id=? AND group_id=? AND item_id=?",
  ).pluck().get(fx.owner, fx.workId, subBinding.groupId, subBinding.itemId) as number;
  assert.equal(subConfirmationsFinal, 0, "局改与重渲全过程绝不得伪造字幕认可记录");
});

test("S25-P2C 反例 1 & 2：无参 resolvedSubtitle/renderedCues、付费提案、覆盖已认可版与淘汰非头版草稿均严格拦截", async t => {
  const fx = await setupFixture(t);
  const req1 = fx.makeRequest("req-neg-1", "msg-neg-1", "生成字幕");

  // 创建未认可 v1 字幕草稿
  const subV1 = await createSubtitle(
    fx.db,
    fx.blobs,
    fx.clock,
    fx.owner,
    fx.workId,
    {
      commandId: "cmd-create-neg-1",
      expectedRevision: requireWork(fx.db, fx.owner, fx.conversationId, fx.workId).revision,
      source: fx.nar.ref,
      stylePreset: "clean_bottom",
    },
    { id: req1.requestId, check: () => {} },
  );
  const subBinding = fx.subtitleBindingOf(subV1.artifact);

  // 反例 2：直接调用无参 resolvedSubtitle / renderedCues 仍抛 /尚未认可/
  assert.throws(
    () => resolvedSubtitle(fx.db, fx.scope, fx.workId, { track: subV1.artifact, mode: "burn_in" }),
    /尚未认可/,
  );
  assert.throws(
    () =>
      renderedCues(
        fx.db,
        fx.scope,
        fx.workId,
        {
          assembly: "mixed_concat",
          segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0 }],
          narration: { inputSlot: 1, timelineStartMs: 0 },
          subtitles: { track: subV1.artifact, mode: "burn_in" },
        },
        new Map([[0, fx.vid1.blobId], [1, fx.nar.blobId]]),
      ),
    /尚未认可/,
  );

  // 付费 applyPrepareProposal 保持严格不放宽（即使该字幕是唯一最新未认可头版草稿）
  const paidIntent: ProductionIntent = {
    workId: fx.workId,
    title: "付费提案带未认可字幕",
    scope: "付费路径严禁绕过字幕认可",
    purpose: "draft",
    maxSpend: { currency: "CNY", amountMinor: 0 },
    inputSources: [
      { kind: "artifact_revision", ...fx.vid1.ref, digest: fx.vid1.digest },
      { kind: "artifact_revision", ...fx.nar.ref, digest: fx.nar.digest },
    ],
    reviewInputs: [],
    outputTarget: {
      group: { mode: "create", key: "g-paid", title: "付费成片", nextIntent: null },
      item: { mode: "create", key: "i-paid", label: "付费成片", role: "video", required: false },
    },
    operations: [{
      operationId: "paid-render",
      outputSlot: "video",
      kind: "render",
      model: null,
      maxCreateAttempts: 1,
      inputs: [
        { kind: "artifact_revision", ...fx.vid1.ref, digest: fx.vid1.digest },
        { kind: "artifact_revision", ...fx.nar.ref, digest: fx.nar.digest },
      ],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 640,
        height: 360,
        fps: 24,
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0 }],
        segmentIds: ["p1"],
        narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
        subtitles: { track: subV1.artifact, mode: "burn_in" },
      },
    }],
    finalOutput: { operationId: "paid-render", outputSlot: "video" },
  };
  const paidProbes = await probeRenderInputs(fx.db, fx.blobs, fx.scope, paidIntent);
  assert.throws(
    () =>
      applyPrepareProposal(
        fx.db, fx.now, fx.scope, paidIntent, LOCAL_CATALOG(),
        { requestId: req1.requestId, messageId: req1.messageId },
        paidProbes,
      ),
    /尚未认可/,
    "付费 applyPrepareProposal 路径不得放宽未认可字幕校验",
  );

  // 反例 1a：未认可字幕产出 v2 新头版后，企图用已淘汰的非头版旧草稿 v1 渲染仍被拦截
  const subArtRow1 = getArtifactRow(fx.db, fx.owner, subV1.artifact.artifactId)!;
  const editedDraftV2 = editSubtitles(
    fx.db, fx.clock, subArtRow1,
    {
      commandId: "cmd-edit-sub-v2",
      expectedRevision: subArtRow1.head_revision_number,
      baseRevisionId: subV1.artifact.revisionId,
      stylePreset: "clean_bottom",
      cues: [
        { id: "c1", startMs: 100, endMs: 1600, text: "第二版手改字幕" },
        { id: "c2", startMs: 1800, endMs: 3600, text: "已修改文案" },
      ],
    },
  );
  const subV2Ref: RevisionRef = editedDraftV2.artifact;
  assert.throws(
    () => resolvedSubtitle(fx.db, fx.scope, fx.workId, { track: subV1.artifact, mode: "burn_in" }, { allowUnapprovedHeadDraft: true }),
    /尚未认可/,
    "非头版旧草稿 v1 即使开启 allowUnapprovedHeadDraft 也必须拒绝",
  );
  // 当前唯一最新头版手改草稿 v2（无已认可不同版）允许本地直出草稿
  const okV2Draft = resolvedSubtitle(fx.db, fx.scope, fx.workId, { track: subV2Ref, mode: "burn_in" }, { allowUnapprovedHeadDraft: true });
  assert.equal(okV2Draft.track.cues[0]!.text, "第二版手改字幕");

  // 反例 1b：用户正式 approve 了 v2，随后再产生未认可 v3；企图用未认可 v3 覆盖已认可 v2 必须拦截！
  const v2Row = getRevisionRow(fx.db, subV2Ref.artifactId, subV2Ref.revisionId)!;
  recordWorkReviewConfirmation(
    fx.db, fx.now, fx.scope,
    {
      workId: fx.workId,
      groupId: subBinding.groupId,
      action: "approve",
      items: [{
        itemId: subBinding.itemId,
        source: { kind: "artifact_revision", artifactId: subV2Ref.artifactId, revisionId: subV2Ref.revisionId, digest: v2Row.digest },
      }],
    },
    { kind: "user_message", messageId: "msg-user-approve-v2" },
  );
  assert.equal(
    resolvedSubtitle(fx.db, fx.scope, fx.workId, { track: subV2Ref, mode: "burn_in" }).track.cues[0]!.text,
    "第二版手改字幕",
  );

  // 在已认可 v2 基础上产生新的未认可 v3 草稿
  const subArtRow2 = getArtifactRow(fx.db, fx.owner, subV2Ref.artifactId)!;
  const unapprovedV3 = editSubtitles(
    fx.db, fx.clock, subArtRow2,
    {
      commandId: "cmd-edit-sub-v3",
      expectedRevision: subArtRow2.head_revision_number,
      baseRevisionId: subV2Ref.revisionId,
      stylePreset: "clean_bottom",
      cues: [
        { id: "c1", startMs: 100, endMs: 1600, text: "未认可的第三版字幕" },
        { id: "c2", startMs: 1800, endMs: 3600, text: "不得覆盖已认可 v2" },
      ],
    },
  );
  const subV3Ref: RevisionRef = unapprovedV3.artifact;
  assert.throws(
    () => resolvedSubtitle(fx.db, fx.scope, fx.workId, { track: subV3Ref, mode: "burn_in" }, { allowUnapprovedHeadDraft: true }),
    /尚未认可/,
    "已有已认可 v2 时，企图用未认可头版 v3 覆盖必须拦截",
  );

  const overwriteIntent: ToolRenderProject = {
    workId: fx.workId,
    title: "企图用未认可v3覆盖已认可v2",
    scope: "反例拦截",
    purpose: "draft",
    inputSources: [
      { kind: "artifact_revision", ...fx.vid1.ref, digest: fx.vid1.digest },
      { kind: "artifact_revision", ...fx.nar.ref, digest: fx.nar.digest },
    ],
    reviewInputs: [],
    operations: [{
      operationId: "overwrite-v2",
      outputSlot: "video",
      inputs: [
        { kind: "artifact_revision", ...fx.vid1.ref, digest: fx.vid1.digest },
        { kind: "artifact_revision", ...fx.nar.ref, digest: fx.nar.digest },
      ],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 640,
        height: 360,
        fps: 24,
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0 }],
        segmentIds: ["s1"],
        narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
        subtitles: { track: subV3Ref, mode: "burn_in" },
      },
      target: {
        group: { mode: "create", key: "g-ov", title: "反例", nextIntent: null },
        item: { mode: "create", key: "i-ov", label: "反例", role: "video", required: false },
      },
    }],
  };
  const overwriteProbes = await probeRenderInputs(fx.db, fx.blobs, fx.scope, overwriteIntent);
  const reqOv = fx.makeRequest("req-ov", "msg-ov", "用未认可v3渲染");
  assert.throws(
    () => fx.production.admitLocalRender(fx.owner, fx.conversationId, reqOv, overwriteIntent, overwriteProbes),
    /尚未认可/,
    "admitLocalRender 亦必须拦截企图用未认可 v3 覆盖已认可 v2",
  );
  // 已认可 v2 依然完好可用
  assert.equal(
    resolvedSubtitle(fx.db, fx.scope, fx.workId, { track: subV2Ref, mode: "burn_in" }, { allowUnapprovedHeadDraft: true }).track.cues[0]!.text,
    "第二版手改字幕",
  );
});
