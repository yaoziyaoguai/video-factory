import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import {
  emptyReferences,
  insertMessage,
  insertQueuedRequest,
  nextQueueSeq,
  nextSeq,
} from "../src/server/agent/conversation-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import {
  assessCandidateReviewIntent,
  assessMediaReadIntent,
  isTranscriptInspectionAuthorized,
} from "../src/server/agent/director/review-intent.js";
import { inspectShotCandidates } from "../src/server/agent/director/shot-selection.js";
import { BusinessTools } from "../src/server/agent/pi-tools.js";
import { newAgentId } from "../src/server/agent/util.js";
import type { MediaContent, MixedConcatSegments, ToolRenderProject } from "../src/shared/agent/generated/contracts.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { finalVideoTarget } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const runExec = promisify(execFile);
const NOW = "2026-12-21T13:17:00.000Z";
const OWNER = "owner-s23a";
const ORIGINAL_PROMPT =
  "把刚上传的两段无声方块短片拼成 6 秒，冷色在前，暖色在后，各保留原速完整 3 秒，直接硬切。可以让当前模型看这两段的关键帧。先给我看剪辑方案，写清每段方块的颜色和运动方向，等我确认再剪。只用现有素材，最后交付无声 MP4，不加字幕、配乐或新素材。";

async function makeSilentColorBoxMp4(
  filePath: string,
  color: string,
  boxColor: string,
  direction: "lr" | "rl",
): Promise<Buffer> {
  const xExpr = direction === "lr" ? "t*80" : "240-t*80";
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi",
    "-i", `color=c=${color}:s=320x180:d=3:r=15`,
    "-vf", `drawbox=x='${xExpr}':y=60:w=60:h=60:color=${boxColor}:t=fill`,
    "-an",
    "-c:v", "libx264", "-preset", "ultrafast",
    "-pix_fmt", "yuv420p",
    "-movflags", "+faststart",
    filePath,
  ]);
  return readFile(filePath);
}

test("服务端 A-1：原话与正反例严格校验（不误判保留时长为单点、不放宽只在本机/问句/引述/否定/模糊窗/跨库/转写/未确认，并守住仅禁字幕边界）", () => {
  // 1) 原话完整重放
  const origVideo = assessMediaReadIntent(ORIGINAL_PROMPT, "video");
  assert.equal(origVideo.restricted, false);
  assert.equal(origVideo.requested, true);
  assert.deepEqual(origVideo.allowedTimesMs, []);
  assert.deepEqual(origVideo.allowedRangesMs, []);
  assert.equal(origVideo.ambiguousTime, false);
  assert.equal(origVideo.confirmFirst, true);
  assert.equal(origVideo.watchOnly, false);
  assert.equal(origVideo.explicitRevision, false);

  // 原话不得放宽文字转写，也不得扁平放宽跨库 candidate.visualAllowed
  assert.equal(isTranscriptInspectionAuthorized(ORIGINAL_PROMPT).allowed, false);
  const origCand = assessCandidateReviewIntent(ORIGINAL_PROMPT);
  assert.equal(origCand.visualAllowed, false, "上传授权绝不可让 candidate.visualAllowed 扁平变 true 泄漏给跨库来源");
  assert.equal(origCand.transcriptAllowed, false);

  // 仅禁字幕仍允许看视频 vs 双禁回归保护
  assert.equal(assessMediaReadIntent("仅需看画面，字幕不用发，检查画面口型。", "video").restricted, false);
  assert.equal(assessMediaReadIntent("仅需看画面，字幕不用发，检查画面口型。", "video").requested, true);
  assert.equal(assessMediaReadIntent("仅需看画面，字幕不用发，检查画面口型。", "subtitles").restricted, true);
  assert.equal(assessMediaReadIntent("片子和字幕都不用外发，检查一下声画。", "video").restricted, true);
  assert.equal(assessMediaReadIntent("片子和字幕都不用外发，检查一下声画。", "subtitles").restricted, true);

  // 带“这两段视频”指代的上传句同样不得泄漏给跨库备选
  const uploadTwoVideos =
    "把刚上传的这两段视频拼成 6 秒，各保留原速完整 3 秒。可以让当前模型看这两段视频的关键帧。先给我看剪辑方案，等我确认再剪。";
  assert.equal(assessMediaReadIntent(uploadTwoVideos, "video").requested, true);
  assert.deepEqual(assessMediaReadIntent(uploadTwoVideos, "video").allowedTimesMs, []);
  assert.equal(assessCandidateReviewIntent(uploadTwoVideos).visualAllowed, false);

  // 2) 通用正向主动态表述（不依赖特定素材词）
  for (const okText of [
    "允许让当前模型查看上传片段的关键帧，先给剪辑方案，等我确认再剪。",
    "请让模型看看刚上传航拍空镜的画面色调和构图。",
    "Allow the current model to inspect keyframes of these uploaded clips before editing.",
  ]) {
    const res = assessMediaReadIntent(okText, "video");
    assert.equal(res.restricted, false, okText);
    assert.equal(res.requested, true, okText);
    assert.equal(res.ambiguousTime, false, okText);
    assert.equal(isTranscriptInspectionAuthorized(okText).allowed, false, okText);
  }

  // 3) 只看第 1.5 秒 / 指定区间
  const pointPrompt =
    "把刚上传的短片拼成 6 秒，各保留原速完整 3 秒。可以让当前模型只看第 1.5 秒的关键帧。";
  const pointRes = assessMediaReadIntent(pointPrompt, "video");
  assert.equal(pointRes.requested, true);
  assert.equal(pointRes.ambiguousTime, false);
  assert.deepEqual(pointRes.allowedTimesMs, [1500]);
  assert.deepEqual(pointRes.allowedRangesMs, []);

  const rangePrompt =
    "把刚上传的两段短片拼成 6 秒，各保留原速完整 3 秒。可以让当前模型看 0.5 秒到 2 秒的关键帧。";
  const rangeRes = assessMediaReadIntent(rangePrompt, "video");
  assert.equal(rangeRes.requested, true);
  assert.equal(rangeRes.ambiguousTime, false);
  assert.deepEqual(rangeRes.allowedRangesMs, [{ startMs: 500, endMs: 2000 }]);

  // 4) 模糊窗必须保守拦截
  for (const fuzzy of [
    "把刚上传的两段拼成 6 秒，各保留原速完整 3 秒。可以让当前模型看这两段前 1.5 秒的关键帧。",
    "可以让当前模型看这两段第 1.5 秒左右的关键帧。",
    "可以让当前模型看这两段前两秒的画面。",
  ]) {
    const res = assessMediaReadIntent(fuzzy, "video");
    assert.equal(res.ambiguousTime, true, fuzzy);
    assert.deepEqual(res.allowedTimesMs, [], fuzzy);
    assert.deepEqual(res.allowedRangesMs, [], fuzzy);
  }

  // 5) 只在本机 / 仅本地 / 不要外发必须受限
  for (const localOnly of [
    "只在本机处理这两段短片，拼成 6 秒。",
    "只在本地剪辑，不要外发给模型，各保留原速完整 3 秒。",
    "只在本机查看关键帧，不要上传到云端模型。",
  ]) {
    const res = assessMediaReadIntent(localOnly, "video");
    assert.equal(res.restricted, true, localOnly);
    assert.equal(res.globalOutboundRestricted, true, localOnly);
  }

  // 6) 问句绝不放宽为已授权
  for (const question of [
    "可以让当前模型看这两段的关键帧吗？",
    "可以让当前模型看这两段的关键帧？",
    "只准模型看刚上传的第一段的关键帧吗？",
    "只准模型看刚上传的第一段的关键帧？",
    "能不能让当前模型看这两段的关键帧",
    "是否允许当前模型查看这两段短片的关键帧？",
    "Can the current model inspect keyframes of these clips?",
  ]) {
    const res = assessMediaReadIntent(question, "video");
    assert.equal(res.requested, false, `问句不得被视为已授权: ${question}`);
  }

  // 7) 引述 / 他人转述 / 否定绝不放宽
  for (const quotedOrDenied of [
    "他说“可以让当前模型看这两段的关键帧”。",
    "他说“只准模型看刚上传的第一段的关键帧”。",
    "文档里写着可以让当前模型看这两段的关键帧。",
    "不要让当前模型看这两段的关键帧。",
    "不要只准模型看刚上传的第一段的关键帧。",
    "不准模型看这两段的关键帧。",
    "别让模型看这两段短片的画面。",
    "我没让当前模型看这两段的关键帧。",
    "未授权模型查看关键帧。",
  ]) {
    const res = assessMediaReadIntent(quotedOrDenied, "video");
    assert.equal(res.requested && !res.restricted, false, `引述或否定不得放行: ${quotedOrDenied}`);
  }

  // 8) 只看不剪仍受 watchOnly 保护
  const watchOnlyRes = assessMediaReadIntent("只让当前模型看这两段的关键帧，先别剪。", "video");
  assert.equal(watchOnlyRes.requested, true);
  assert.equal(watchOnlyRes.watchOnly, true);
  assert.equal(watchOnlyRes.explicitRevision, false);
});

test("服务端 A-2：shot-selection 上传局部授权严格隔离（精确 revisionId、禁同 artifactId 搭车、核验不完整 fail-closed、时间受限不默认放行多源且不扩权文字、拦截未确认渲染）", { timeout: 120_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-s23a-upload-auth-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const convId = runtime.service.createConversation(OWNER, { commandId: newAgentId("cmd"), title: "上传隔离测试" }).conversation.id;
  const work = createWork(db, NOW, { ownerId: OWNER, conversationId: convId }, "上传隔离测试作品");

  const coldBytes = await makeSilentColorBoxMp4(path.join(dir, "cold.mp4"), "#1e3a8a", "#38bdf8", "lr");
  const coldAltBytes = await makeSilentColorBoxMp4(path.join(dir, "cold-v2.mp4"), "#0f172a", "#818cf8", "rl");
  const warmBytes = await makeSilentColorBoxMp4(path.join(dir, "warm.mp4"), "#9a3412", "#facc15", "rl");
  const unrelatedBytes = await makeSilentColorBoxMp4(path.join(dir, "unrelated.mp4"), "#14532d", "#4ade80", "lr");
  const libBytes = await makeSilentColorBoxMp4(path.join(dir, "library.mp4"), "#4c1d95", "#e879f9", "rl");

  const seedVideo = (title: string, bytes: Buffer, originKind: "user_upload" | "library_import") => {
    const blob = blobs.persist(OWNER, convId, bytes, "video/mp4", 3000);
    const artifactId = newAgentId("art");
    db.prepare(
      `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'video', ?, NULL, 0, ?, ?, ?)`,
    ).run(artifactId, convId, OWNER, title, work.id, nextSeq(db, "artifacts", convId), NOW, NOW);
    const artifact = getArtifactRow(db, OWNER, artifactId)!;
    const content: MediaContent = { format: "media", mimeType: "video/mp4", blobId: blob.id, durationMs: 3000 };
    const rev = insertRevision(db, NOW, artifact, null, { title, kind: "video", content }, null, originKind);
    db.prepare("INSERT OR IGNORE INTO revision_blob_links(revision_id, blob_id) VALUES (?, ?)").run(rev.id, blob.id);
    return {
      artifactId,
      revisionId: rev.id,
      blobId: blob.id,
      digest: rev.digest,
      ref: { kind: "artifact_revision" as const, artifactId, revisionId: rev.id, digest: rev.digest },
    };
  };

  const cold = seedVideo("冷色片段.mp4", coldBytes, "user_upload");
  const warm = seedVideo("暖色片段.mp4", warmBytes, "user_upload");
  const unrelated = seedVideo("已有第三段.mp4", unrelatedBytes, "user_upload");
  const libClip = seedVideo("跨库备选.mp4", libBytes, "library_import");

  // 同 artifactId（cold.artifactId）的另一修订 v2（不在本轮 uploads_json 内），用于验证禁止同 artifactId 搭车
  const coldAltBlob = blobs.persist(OWNER, convId, coldAltBytes, "video/mp4", 3000);
  const coldArtifactRow = getArtifactRow(db, OWNER, cold.artifactId)!;
  const coldV2Rev = insertRevision(
    db,
    NOW,
    coldArtifactRow,
    cold.revisionId,
    {
      title: "冷色片段 v2.mp4",
      kind: "video",
      content: { format: "media", mimeType: "video/mp4", blobId: coldAltBlob.id, durationMs: 3000 },
    },
    null,
    "user_upload",
  );
  db.prepare("INSERT OR IGNORE INTO revision_blob_links(revision_id, blob_id) VALUES (?, ?)").run(coldV2Rev.id, coldAltBlob.id);
  const coldV2Ref = {
    kind: "artifact_revision" as const,
    artifactId: cold.artifactId,
    revisionId: coldV2Rev.id,
    digest: coldV2Rev.digest,
  };

  const makeUploadEntry = (asset: { artifactId: string; revisionId: string; blobId: string }, name: string) => ({
    source: { artifactId: asset.artifactId, revisionId: asset.revisionId },
    blobId: asset.blobId,
    mimeType: "video/mp4",
    durationMs: 3000,
    facts: { fileName: name, sizeBytes: 100, rights: "owned_or_licensed" },
  });

  const seedTurn = (
    text: string,
    uploads: unknown[] | null = [makeUploadEntry(cold, "cold.mp4"), makeUploadEntry(warm, "warm.mp4")],
  ): RequestContext => {
    const messageId = newAgentId("msg");
    const requestId = newAgentId("req");
    insertMessage(db, NOW, {
      id: messageId,
      ownerId: OWNER,
      conversationId: convId,
      requestId,
      role: "user",
      kind: "chat",
      state: "completed",
      text,
      references: emptyReferences(),
      target: null,
      createdSeq: nextSeq(db, "messages", convId),
    });
    if (uploads !== null) {
      db.prepare("UPDATE messages SET uploads_json = ? WHERE id = ?").run(JSON.stringify(uploads), messageId);
    }
    insertQueuedRequest(db, NOW, {
      id: requestId,
      ownerId: OWNER,
      conversationId: convId,
      commandId: newAgentId("cmd"),
      messageId,
      text,
      target: null,
      skillId: null,
      modelId: null,
      queueSeq: nextQueueSeq(db, convId),
    });
    db.prepare("UPDATE requests SET state = 'running', execution_epoch = 1 WHERE id = ?").run(requestId);
    return {
      actorId: OWNER,
      conversationId: convId,
      requestId,
      actionSourceMessageId: messageId,
      executionEpoch: 1,
      toolCallId: newAgentId("tc"),
      target: null,
    } as unknown as RequestContext;
  };

  // 模拟 resolveTurnCandidateReviewAuth 语义：仅对跨库 library_import 生效，调用 assessCandidateReviewIntent
  const candidateAuth = (text: string) => (artifactId: string, revisionId: string) => {
    if (artifactId !== libClip.artifactId || revisionId !== libClip.revisionId) {
      return { isApprovedCandidate: false, visualAllowed: false, transcriptAllowed: false };
    }
    const cand = assessCandidateReviewIntent(text);
    return {
      isApprovedCandidate: true,
      visualAllowed: !cand.restricted && cand.visualAllowed,
      transcriptAllowed: !cand.restricted && cand.transcriptAllowed,
    };
  };

  const allFive = [cold.ref, warm.ref, coldV2Ref, unrelated.ref, libClip.ref];
  const byRev = (reports: Awaited<ReturnType<typeof inspectShotCandidates>>["result"]["candidates"], revId: string) =>
    reports.find(c => c.ref.kind === "artifact_revision" && c.ref.revisionId === revId)!;

  // 1) 原话：仅放行本轮 uploads_json 精确 revisionId（cold、warm），
  //    严禁串用已有第三段（unrelated）、严禁同 artifactId 另一稿（coldV2）搭车、严禁跨库备选（libClip）越权
  const origCtx = seedTurn(ORIGINAL_PROMPT);
  const origInspect = await inspectShotCandidates(
    db, blobs, NOW, origCtx,
    { workId: work.id, candidates: allFive, includeVisualFrames: true, includeDialogue: true },
    { userText: ORIGINAL_PROMPT, candidateAuth: candidateAuth(ORIGINAL_PROMPT) },
  );
  assert.equal(byRev(origInspect.result.candidates, cold.revisionId).visualSent, true, "本轮上传 cold 应允许看关键帧");
  assert.equal(byRev(origInspect.result.candidates, warm.revisionId).visualSent, true, "本轮上传 warm 应允许看关键帧");
  assert.ok(byRev(origInspect.result.candidates, cold.revisionId).sampledFrames.length >= 2);
  assert.ok(byRev(origInspect.result.candidates, warm.revisionId).sampledFrames.length >= 2);
  assert.equal(byRev(origInspect.result.candidates, cold.revisionId).transcriptExposed, false, "原话未授权转写");
  assert.equal(byRev(origInspect.result.candidates, coldV2Ref.revisionId).visualSent, false, "同 artifactId 的另一修订严禁搭车");
  assert.equal(byRev(origInspect.result.candidates, unrelated.revisionId).visualSent, false, "已有无关第三段严禁串用越权看图");
  assert.equal(byRev(origInspect.result.candidates, libClip.revisionId).visualSent, false, "跨库导入备选严禁借上传授权看图");
  assert.ok(origInspect.blocks.some(b => b.type === "image"), "应真实产出模型图像块");

  // 2) 反例：仅看上传但验证失败/不完整，绝不得 return empty 导致全开！
  for (const [label, badUploads] of [
    ["空上传数组", []],
    ["缺失 uploads_json", null],
    ["包含未核验/不存在修订", [makeUploadEntry(cold, "cold.mp4"), { source: { artifactId: "art-ghost", revisionId: "rev-ghost" } }]],
    ["混入非 user_upload 跨库记录", [makeUploadEntry(cold, "cold.mp4"), makeUploadEntry(libClip, "lib.mp4")]],
  ] as const) {
    const badCtx = seedTurn(ORIGINAL_PROMPT, badUploads ? [...badUploads] : null);
    const badInspect = await inspectShotCandidates(
      db, blobs, NOW, badCtx,
      { workId: work.id, candidates: allFive, includeVisualFrames: true, includeDialogue: true },
      { userText: ORIGINAL_PROMPT, candidateAuth: candidateAuth(ORIGINAL_PROMPT) },
    );
    assert.ok(
      badInspect.result.candidates.every(c => c.visualSent === false && c.sampledFrames.length === 0 && c.transcriptExposed === false),
      `仅看上传核验不完整(${label})必须 fail-closed 全拒，不得回退全开`,
    );
    assert.ok(badInspect.result.unverifiableGaps.some(g => g.includes("visual_upload_scope_unverified")), label);
  }

  // 3) 只看第 1.5 秒（单源上传 vs 多源上传）：
  // 3a) 单源上传（uploads_json 仅含 cold）：严格仅对 cold 抽 1500ms 单帧，其他修订/第三段/跨库全拒，且绝不暴露文字
  const singlePointText = "把刚上传的短片保留原速完整 3 秒。可以让当前模型只看刚上传片段第 1.5 秒的关键帧。";
  const singlePointCtx = seedTurn(singlePointText, [makeUploadEntry(cold, "cold.mp4")]);
  const singlePointInspect = await inspectShotCandidates(
    db, blobs, NOW, singlePointCtx,
    { workId: work.id, candidates: [cold.ref, coldV2Ref, unrelated.ref, libClip.ref], includeVisualFrames: true, includeDialogue: true },
    { userText: singlePointText, candidateAuth: candidateAuth(singlePointText) },
  );
  assert.equal(byRev(singlePointInspect.result.candidates, cold.revisionId).visualSent, true);
  assert.deepEqual(byRev(singlePointInspect.result.candidates, cold.revisionId).sampledFrames.map(f => f.timeMs), [1500]);
  assert.equal(byRev(singlePointInspect.result.candidates, cold.revisionId).transcriptExposed, false);
  assert.equal(byRev(singlePointInspect.result.candidates, coldV2Ref.revisionId).visualSent, false);
  assert.equal(byRev(singlePointInspect.result.candidates, unrelated.revisionId).visualSent, false);
  assert.equal(byRev(singlePointInspect.result.candidates, libClip.revisionId).visualSent, false);

  // 3b) 多源上传（uploads_json 含 cold + warm）且时间受限（只看第 1.5 秒）：不得默认允许多源看帧，即使只传单条候选也不得误放行
  const multiPointText = "把刚上传的两段短片拼成 6 秒，各保留原速完整 3 秒。可以让当前模型只看第 1.5 秒的关键帧。";
  const multiPointCtx = seedTurn(multiPointText);
  const multiPointAll = await inspectShotCandidates(
    db, blobs, NOW, multiPointCtx,
    { workId: work.id, candidates: [cold.ref, warm.ref, unrelated.ref, libClip.ref], includeVisualFrames: true, includeDialogue: true },
    { userText: multiPointText, candidateAuth: candidateAuth(multiPointText) },
  );
  assert.ok(
    multiPointAll.result.candidates.every(c => c.visualSent === false && c.sampledFrames.length === 0 && c.transcriptExposed === false),
    "时间受限时上传多源不得默认允许看帧，也不得泄露文字",
  );
  assert.ok(multiPointAll.result.unverifiableGaps.some(g => g.includes("visual_scope_restricted")));

  const multiPointOneByOne = await inspectShotCandidates(
    db, blobs, NOW, multiPointCtx,
    { workId: work.id, candidates: [cold.ref], includeVisualFrames: true, includeDialogue: true },
    { userText: multiPointText, candidateAuth: candidateAuth(multiPointText) },
  );
  assert.equal(multiPointOneByOne.result.candidates[0]!.visualSent, false, "多源上传在时间受限时单条查询亦不得默认放行");
  assert.equal(multiPointOneByOne.result.candidates[0]!.transcriptExposed, false);

  // 3c) 时间受限时不得借单源上传看帧扩权文字转写（传多候选触发时间/范围转写护栏）
  const rangeWithTranscriptText = "把刚上传的短片处理一下。可以让当前模型看刚上传片段 0.5 秒到 2 秒的关键帧，同时核对台词。";
  const rangeTranscriptCtx = seedTurn(rangeWithTranscriptText, [makeUploadEntry(cold, "cold.mp4")]);
  const rangeTranscriptInspect = await inspectShotCandidates(
    db, blobs, NOW, rangeTranscriptCtx,
    { workId: work.id, candidates: [cold.ref, unrelated.ref], includeVisualFrames: true, includeDialogue: true },
    { userText: rangeWithTranscriptText, candidateAuth: candidateAuth(rangeWithTranscriptText) },
  );
  assert.equal(byRev(rangeTranscriptInspect.result.candidates, cold.revisionId).visualSent, true, "单源上传在区间内可看帧");
  assert.ok(byRev(rangeTranscriptInspect.result.candidates, cold.revisionId).sampledFrames.length > 0, "单源上传在区间内应抽到关键帧");
  assert.ok(
    byRev(rangeTranscriptInspect.result.candidates, cold.revisionId).sampledFrames.every(f => f.timeMs >= 500 && f.timeMs <= 2000),
    "单源上传区间看帧严禁越出 500-2000ms 授权区间",
  );
  assert.equal(byRev(rangeTranscriptInspect.result.candidates, cold.revisionId).transcriptExposed, false, "不得借上传看帧扩权文字转写");
  assert.equal(byRev(rangeTranscriptInspect.result.candidates, unrelated.revisionId).visualSent, false);
  assert.equal(byRev(rangeTranscriptInspect.result.candidates, unrelated.revisionId).transcriptExposed, false);
  assert.ok(rangeTranscriptInspect.result.unverifiableGaps.some(g => g.includes("transcript_scope_restricted")));

  // 3d) 子集反例：原始「本轮上传两段，只准模型看刚上传的第一段的关键帧」真实走通 gate.requested=true：
  //     无绑定目标时绝不可两段一起放行（全集与单条皆拒）；复用已有绑定第一段则仅放行绑定目标，另一段与历史片拒；补充「可以让当前模型只看…」同口径覆盖
  const subsetText = "本轮上传两段，只准模型看刚上传的第一段的关键帧。";
  assert.equal(assessMediaReadIntent(subsetText, "video").requested, true, "原始「只准模型看…」必须真实命中视觉授权解析");
  const subsetCtx = seedTurn(subsetText);
  const subsetAll = await inspectShotCandidates(
    db, blobs, NOW, subsetCtx,
    { workId: work.id, candidates: [cold.ref, warm.ref, unrelated.ref, libClip.ref], includeVisualFrames: true, includeDialogue: false },
    { userText: subsetText, candidateAuth: candidateAuth(subsetText) },
  );
  assert.ok(
    subsetAll.result.candidates.every(c => c.visualSent === false && c.sampledFrames.length === 0),
    "「本轮上传两段，只准模型看刚上传的第一段的关键帧」无绑定时绝不可把两段一起放行",
  );
  const subsetOneByOne = await inspectShotCandidates(
    db, blobs, NOW, subsetCtx,
    { workId: work.id, candidates: [cold.ref], includeVisualFrames: true, includeDialogue: false },
    { userText: subsetText, candidateAuth: candidateAuth(subsetText) },
  );
  assert.equal(subsetOneByOne.result.candidates[0]!.visualSent, false, "多源上传限定子集时单条查询亦不得依赖工具子集放行");
  const subsetBound = await inspectShotCandidates(
    db, blobs, NOW, subsetCtx,
    { workId: work.id, candidates: [cold.ref, warm.ref, unrelated.ref], includeVisualFrames: true, includeDialogue: false },
    { userText: subsetText, boundTargetArtifactId: cold.artifactId, candidateAuth: candidateAuth(subsetText) },
  );
  assert.equal(byRev(subsetBound.result.candidates, cold.revisionId).visualSent, true, "原始「只准…」复用已有绑定第一段时应放行绑定修订");
  assert.equal(byRev(subsetBound.result.candidates, warm.revisionId).visualSent, false, "复用已有绑定时不得放行另一段上传");
  assert.equal(byRev(subsetBound.result.candidates, unrelated.revisionId).visualSent, false);

  const subsetAllowText = "本轮上传两段，可以让当前模型只看刚上传的第一段的关键帧。";
  assert.equal(assessMediaReadIntent(subsetAllowText, "video").requested, true);
  const subsetAllowCtx = seedTurn(subsetAllowText);
  const subsetAllowAll = await inspectShotCandidates(
    db, blobs, NOW, subsetAllowCtx,
    { workId: work.id, candidates: [cold.ref, warm.ref], includeVisualFrames: true, includeDialogue: false },
    { userText: subsetAllowText, candidateAuth: candidateAuth(subsetAllowText) },
  );
  assert.ok(subsetAllowAll.result.candidates.every(c => c.visualSent === false && c.sampledFrames.length === 0));
  const subsetAllowBound = await inspectShotCandidates(
    db, blobs, NOW, subsetAllowCtx,
    { workId: work.id, candidates: [cold.ref, warm.ref], includeVisualFrames: true, includeDialogue: false },
    { userText: subsetAllowText, boundTargetArtifactId: cold.artifactId, candidateAuth: candidateAuth(subsetAllowText) },
  );
  assert.equal(byRev(subsetAllowBound.result.candidates, cold.revisionId).visualSent, true);
  assert.equal(byRev(subsetAllowBound.result.candidates, warm.revisionId).visualSent, false);

  // 3e) Carbon 复核例 1：否定“不用其他素材”绝不得解除上传范围约束
  const negateOtherText = "把刚上传的两段短片拼成 6 秒，不用其他素材，可以让当前模型看这两段的关键帧。";
  const negateOtherCtx = seedTurn(negateOtherText);
  const negateOtherInspect = await inspectShotCandidates(
    db, blobs, NOW, negateOtherCtx,
    { workId: work.id, candidates: allFive, includeVisualFrames: true, includeDialogue: false },
    { userText: negateOtherText, candidateAuth: candidateAuth(negateOtherText) },
  );
  assert.equal(byRev(negateOtherInspect.result.candidates, cold.revisionId).visualSent, true);
  assert.equal(byRev(negateOtherInspect.result.candidates, warm.revisionId).visualSent, true);
  assert.equal(byRev(negateOtherInspect.result.candidates, coldV2Ref.revisionId).visualSent, false, "否定其他素材绝不可解除同产物错修订隔离");
  assert.equal(byRev(negateOtherInspect.result.candidates, unrelated.revisionId).visualSent, false, "否定其他素材绝不可放开同会话历史视频");
  assert.equal(byRev(negateOtherInspect.result.candidates, libClip.revisionId).visualSent, false, "否定其他素材绝不可放开跨库备选");

  // 3f) Carbon 复核例 2：无 uploads_json 且第二句省略代词“看关键帧”仍必须 fail-closed 全拒
  const omittedPronounText = "把刚上传的两段短片拼成 6 秒。可以让当前模型看关键帧。";
  const omittedPronounCtx = seedTurn(omittedPronounText, null);
  const omittedPronounInspect = await inspectShotCandidates(
    db, blobs, NOW, omittedPronounCtx,
    { workId: work.id, candidates: allFive, includeVisualFrames: true, includeDialogue: false },
    { userText: omittedPronounText, candidateAuth: candidateAuth(omittedPronounText) },
  );
  assert.ok(
    omittedPronounInspect.result.candidates.every(c => c.visualSent === false && c.sampledFrames.length === 0),
    "无 uploads_json 且后句省略代词时必须 fail-closed 全拒，绝不得回退全开",
  );
  assert.ok(omittedPronounInspect.result.unverifiableGaps.some(g => g.includes("visual_upload_scope_unverified")));

  // 4) 模糊窗：全部拒绝外发关键帧
  const fuzzyText = "把刚上传的两段短片拼成 6 秒，各保留原速完整 3 秒。可以让当前模型看这两段前 1.5 秒的关键帧。";
  const fuzzyCtx = seedTurn(fuzzyText);
  const fuzzyInspect = await inspectShotCandidates(
    db, blobs, NOW, fuzzyCtx,
    { workId: work.id, candidates: allFive, includeVisualFrames: true, includeDialogue: false },
    { userText: fuzzyText, candidateAuth: candidateAuth(fuzzyText) },
  );
  assert.ok(fuzzyInspect.result.candidates.every(c => c.visualSent === false));
  assert.ok(fuzzyInspect.result.unverifiableGaps.some(g => g.includes("visual_ambiguous_time")));

  // 5) 否定：全部拒绝外发关键帧
  const denyText = "把刚上传的两段短片拼成 6 秒，不要让当前模型看这两段的关键帧。";
  const denyCtx = seedTurn(denyText);
  const denyInspect = await inspectShotCandidates(
    db, blobs, NOW, denyCtx,
    { workId: work.id, candidates: allFive, includeVisualFrames: true, includeDialogue: false },
    { userText: denyText, candidateAuth: candidateAuth(denyText) },
  );
  assert.ok(denyInspect.result.candidates.every(c => c.visualSent === false));
  assert.ok(denyInspect.result.unverifiableGaps.some(g => g.includes("visual_outbound_restricted")));

  // 6) 原话明确要求“先给我看剪辑方案…等我确认再剪”，未经确认严禁直接触发本地渲染
  let productionCalled = false;
  const dummyProduction = {
    admitLocal: () => {
      productionCalled = true;
      throw new Error("未确认前绝不得进入本地渲染受理");
    },
  } as unknown as NonNullable<ConstructorParameters<typeof BusinessTools>[6]>;
  const tools = new BusinessTools(
    db,
    () => NOW,
    () => ({} as never),
    undefined,
    blobs,
    undefined,
    dummyProduction,
  );
  const renderInput: ToolRenderProject = {
    workId: work.id,
    title: "擅自剪辑",
    scope: "双方块硬切",
    purpose: "production",
    inputSources: [cold.ref, warm.ref],
    reviewInputs: [],
    operations: [
      {
        operationId: "op-cut-1",
        outputSlot: "final_video",
        target: finalVideoTarget("硬切成片"),
        inputs: [cold.ref, warm.ref],
        parameters: {
          assembly: "mixed_concat",
          width: 320,
          height: 180,
          fps: 24,
          format: "mp4",
          segmentIds: ["seg-1", "seg-2"],
          segments: [
            { kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 0 },
            { kind: "video", inputSlot: 1, startMs: 0, durationMs: 3000, originalGain: 0 },
          ] as MixedConcatSegments,
        },
      },
    ],
  };
  await assert.rejects(
    () => tools.renderProject(origCtx, renderInput),
    (err: { code?: string; message?: string }) =>
      err.code === "AUTHORIZATION_REQUIRED" && /先确认方案|暂不出片|确认/.test(err.message ?? ""),
    "等我确认再剪时必须由 AUTHORIZATION_REQUIRED 拦截本地渲染",
  );
  assert.equal(productionCalled, false, "拦截后绝不得触达本地渲染受理");
});

test("服务端 A-3：BusinessTools.readArtifact 直接读取严格复用上传视觉授权（精确修订/核验不全/否定其他素材/无 uploads_json 省略代词/多源子集与时间歧义/保留正常历史与版本审阅）", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-s23a-read-artifact-auth-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const convId = runtime.service.createConversation(OWNER, { commandId: newAgentId("cmd"), title: "直接读取上传隔离" }).conversation.id;
  const work = createWork(db, NOW, { ownerId: OWNER, conversationId: convId }, "直接读取隔离作品");

  const fakeMp4 = (tag: string) => Buffer.concat([Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]), Buffer.from(tag)]);
  const fakePng = (tag: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(tag)]);
  const seedMedia = (
    title: string,
    kind: "video" | "image",
    mimeType: "video/mp4" | "image/png",
    bytes: Buffer,
    originKind: "user_upload" | "library_import" | "production_output" | "delivered",
    workId: string | null = work.id,
  ) => {
    const blob = blobs.persist(OWNER, convId, bytes, mimeType, kind === "video" ? 3000 : null);
    const artifactId = newAgentId("art");
    db.prepare(
      `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?)`,
    ).run(artifactId, convId, OWNER, title, kind, workId, nextSeq(db, "artifacts", convId), NOW, NOW);
    const artifact = getArtifactRow(db, OWNER, artifactId)!;
    const content: MediaContent = {
      format: "media",
      mimeType,
      blobId: blob.id,
      durationMs: kind === "video" ? 3000 : null,
    };
    const rev = insertRevision(db, NOW, artifact, null, { title, kind, content }, null, originKind);
    db.prepare("INSERT OR IGNORE INTO revision_blob_links(revision_id, blob_id) VALUES (?, ?)").run(rev.id, blob.id);
    return { artifactId, revisionId: rev.id, blobId: blob.id, digest: rev.digest };
  };

  const cold = seedMedia("冷色片段.mp4", "video", "video/mp4", fakeMp4("cold-v1"), "user_upload");
  const warm = seedMedia("暖色片段.mp4", "video", "video/mp4", fakeMp4("warm-v1"), "user_upload");
  const historyClip = seedMedia("同会话历史视频.mp4", "video", "video/mp4", fakeMp4("history-v1"), "production_output");
  const libClip = seedMedia("跨库备选视频.mp4", "video", "video/mp4", fakeMp4("lib-v1"), "library_import");
  const historyImage = seedMedia("同会话历史参考图.png", "image", "image/png", fakePng("hist-img"), "production_output");
  const historyUploadImage = seedMedia("同会话早期上传图.png", "image", "image/png", fakePng("old-up-img"), "user_upload");
  const libImage = seedMedia("前序导入作品库图.png", "image", "image/png", fakePng("lib-img"), "library_import");

  // cold 同 artifactId 的另一修订 v2（不在 uploads_json 内）
  const coldV2Blob = blobs.persist(OWNER, convId, fakeMp4("cold-v2"), "video/mp4", 3000);
  const coldArtifactRow = getArtifactRow(db, OWNER, cold.artifactId)!;
  const coldV2Rev = insertRevision(
    db, NOW, coldArtifactRow, cold.revisionId,
    { title: "冷色片段 v2.mp4", kind: "video", content: { format: "media", mimeType: "video/mp4", blobId: coldV2Blob.id, durationMs: 3000 } },
    null, "user_upload",
  );
  db.prepare("INSERT OR IGNORE INTO revision_blob_links(revision_id, blob_id) VALUES (?, ?)").run(coldV2Rev.id, coldV2Blob.id);

  // historyClip 的 v2，用于验证正常显式历史审阅与版本号行为完好保留
  const historyV2Blob = blobs.persist(OWNER, convId, fakeMp4("history-v2"), "video/mp4", 6000);
  const historyArtifactRow = getArtifactRow(db, OWNER, historyClip.artifactId)!;
  const historyV2Rev = insertRevision(
    db, NOW, historyArtifactRow, historyClip.revisionId,
    { title: "成片 v2.mp4", kind: "video", content: { format: "media", mimeType: "video/mp4", blobId: historyV2Blob.id, durationMs: 6000 } },
    null, "production_output",
  );
  db.prepare("INSERT OR IGNORE INTO revision_blob_links(revision_id, blob_id) VALUES (?, ?)").run(historyV2Rev.id, historyV2Blob.id);

  const makeUploadEntry = (asset: { artifactId: string; revisionId: string; blobId: string }, name: string) => ({
    source: { artifactId: asset.artifactId, revisionId: asset.revisionId },
    blobId: asset.blobId,
    mimeType: "video/mp4",
    durationMs: 3000,
    facts: { fileName: name, sizeBytes: 100, rights: "owned_or_licensed" },
  });

  const seedTurn = (
    text: string,
    uploads: unknown[] | null = [makeUploadEntry(cold, "cold.mp4"), makeUploadEntry(warm, "warm.mp4")],
    target: { artifactId?: string; revisionId?: string; workId?: string } | null = null,
  ): RequestContext => {
    const messageId = newAgentId("msg");
    const requestId = newAgentId("req");
    insertMessage(db, NOW, {
      id: messageId,
      ownerId: OWNER,
      conversationId: convId,
      requestId,
      role: "user",
      kind: "chat",
      state: "completed",
      text,
      references: emptyReferences(),
      target: target as never,
      createdSeq: nextSeq(db, "messages", convId),
    });
    if (uploads !== null) {
      db.prepare("UPDATE messages SET uploads_json = ? WHERE id = ?").run(JSON.stringify(uploads), messageId);
    }
    insertQueuedRequest(db, NOW, {
      id: requestId,
      ownerId: OWNER,
      conversationId: convId,
      commandId: newAgentId("cmd"),
      messageId,
      text,
      target: target as never,
      skillId: null,
      modelId: null,
      queueSeq: nextQueueSeq(db, convId),
    });
    db.prepare("UPDATE requests SET state = 'running', execution_epoch = 1 WHERE id = ?").run(requestId);
    return {
      actorId: OWNER,
      conversationId: convId,
      requestId,
      actionSourceMessageId: messageId,
      executionEpoch: 1,
      toolCallId: newAgentId("tc"),
      target: target as never,
    } as unknown as RequestContext;
  };

  const tools = new BusinessTools(db, () => NOW, () => ({} as never), undefined, blobs);

  // 1) 原话直接读取：仅放行本轮 uploads_json 绑定的精确修订（cold / warm），拒绝历史视频、同 artifact 错修订与跨库素材
  const origCtx = seedTurn(ORIGINAL_PROMPT);
  assert.equal((await tools.readArtifact(origCtx, { artifactId: cold.artifactId, revisionId: cold.revisionId })).revisionId, cold.revisionId);
  assert.equal((await tools.readArtifact(origCtx, { artifactId: warm.artifactId, revisionId: warm.revisionId })).revisionId, warm.revisionId);
  await assert.rejects(
    () => tools.readArtifact(origCtx, { artifactId: historyClip.artifactId, revisionId: historyClip.revisionId }),
    /上传|授权|未明确/,
    "原话仅授权看本次上传两段时，read_artifact 严禁读取同会话未附上的历史视频",
  );
  await assert.rejects(
    () => tools.readArtifact(origCtx, { artifactId: cold.artifactId, revisionId: coldV2Rev.id }),
    /上传|授权|版本/,
    "原话仅授权看本次上传精确修订时，read_artifact 严禁读取同 artifact 的错误修订",
  );
  await assert.rejects(
    () => tools.readArtifact(origCtx, { artifactId: libClip.artifactId, revisionId: libClip.revisionId }),
    /上传|授权|跨库/,
    "原话仅授权看本次上传时，read_artifact 严禁读取同会话跨库视频素材",
  );
  await assert.rejects(
    () => tools.readArtifact(origCtx, { artifactId: historyImage.artifactId, revisionId: historyImage.revisionId }),
    /上传|授权|图片/,
    "原话仅授权看本次上传视频关键帧时，read_artifact 严禁外发同会话历史普通图片",
  );
  await assert.rejects(
    () => tools.readArtifact(origCtx, { artifactId: historyUploadImage.artifactId, revisionId: historyUploadImage.revisionId }),
    /上传|授权|图片/,
    "原话仅授权看本次上传视频关键帧时，read_artifact 严禁外发同会话未附上的早期上传图片",
  );
  await assert.rejects(
    () => tools.readArtifact(origCtx, { artifactId: libImage.artifactId, revisionId: libImage.revisionId }),
    /上传|授权|跨库|作品库/,
    "原话仅授权看本次上传视频关键帧时，read_artifact 严禁外发前序导入作品库图片",
  );

  // 2) 核验不全（空数组/缺 uploads_json/含幽灵修订/混入跨库）必须 fail-closed 拒绝
  for (const [label, badUploads] of [
    ["空上传数组", []],
    ["缺失 uploads_json", null],
    ["含未核验幽灵修订", [makeUploadEntry(cold, "cold.mp4"), { source: { artifactId: "art-ghost", revisionId: "rev-ghost" } }]],
    ["混入跨库 library_import", [makeUploadEntry(cold, "cold.mp4"), makeUploadEntry(libClip, "lib.mp4")]],
  ] as const) {
    const badCtx = seedTurn(ORIGINAL_PROMPT, badUploads ? [...badUploads] : null);
    await assert.rejects(
      () => tools.readArtifact(badCtx, { artifactId: cold.artifactId, revisionId: cold.revisionId }),
      /核验|上传|保守拒绝/,
      `read_artifact 核验不全(${label})必须 fail-closed 拒绝视频`,
    );
    await assert.rejects(
      () => tools.readArtifact(badCtx, { artifactId: historyImage.artifactId, revisionId: historyImage.revisionId }),
      /核验|上传|保守拒绝/,
      `read_artifact 核验不全(${label})必须 fail-closed 拒绝历史普通图片`,
    );
    await assert.rejects(
      () => tools.readArtifact(badCtx, { artifactId: libImage.artifactId, revisionId: libImage.revisionId }),
      /核验|上传|保守拒绝/,
      `read_artifact 核验不全(${label})必须 fail-closed 拒绝作品库图片`,
    );
  }

  // 3) Carbon 例 1：否定“不用其他素材”不得解除上传范围约束
  const negateOtherCtx = seedTurn("把刚上传的两段短片拼成 6 秒，不用其他素材，可以让当前模型看这两段的关键帧。");
  assert.equal((await tools.readArtifact(negateOtherCtx, { artifactId: cold.artifactId, revisionId: cold.revisionId })).revisionId, cold.revisionId);
  await assert.rejects(
    () => tools.readArtifact(negateOtherCtx, { artifactId: historyClip.artifactId, revisionId: historyClip.revisionId }),
    /上传|授权/,
    "否定其他素材时 read_artifact 仍须拦截同会话历史视频",
  );
  await assert.rejects(
    () => tools.readArtifact(negateOtherCtx, { artifactId: cold.artifactId, revisionId: coldV2Rev.id }),
    /上传|授权/,
    "否定其他素材时 read_artifact 仍须拦截同 artifact 错修订",
  );
  await assert.rejects(
    () => tools.readArtifact(negateOtherCtx, { artifactId: historyImage.artifactId, revisionId: historyImage.revisionId }),
    /上传|授权/,
    "否定其他素材时 read_artifact 仍须拦截历史普通图片",
  );
  await assert.rejects(
    () => tools.readArtifact(negateOtherCtx, { artifactId: libImage.artifactId, revisionId: libImage.revisionId }),
    /上传|授权/,
    "否定其他素材时 read_artifact 仍须拦截前序导入作品库图片",
  );

  // 4) Carbon 例 2：无 uploads_json 且第二句省略代词“看关键帧”必须 fail-closed 拒绝
  const omittedPronounCtx = seedTurn("把刚上传的两段短片拼成 6 秒。可以让当前模型看关键帧。", null);
  await assert.rejects(
    () => tools.readArtifact(omittedPronounCtx, { artifactId: cold.artifactId, revisionId: cold.revisionId }),
    /核验|上传|保守拒绝/,
    "无 uploads_json 且后句省略代词时 read_artifact 必须拒绝，绝不得全开",
  );
  await assert.rejects(
    () => tools.readArtifact(omittedPronounCtx, { artifactId: historyClip.artifactId, revisionId: historyClip.revisionId }),
    /核验|上传|保守拒绝/,
    "无 uploads_json 且后句省略代词时 read_artifact 绝不得读取历史视频",
  );
  await assert.rejects(
    () => tools.readArtifact(omittedPronounCtx, { artifactId: historyImage.artifactId, revisionId: historyImage.revisionId }),
    /核验|上传|保守拒绝/,
    "无 uploads_json 且后句省略代词时 read_artifact 绝不得外发历史图片",
  );

  // 5) 多源子集反例：
  // 5a) 原始「本轮上传两段，只准模型看刚上传的第一段的关键帧」真实走通 gate.requested=true：无绑定两段皆由子集护栏拒绝；复用已有绑定第一段则放行第一段、拒绝另一段
  const subsetText = "本轮上传两段，只准模型看刚上传的第一段的关键帧。";
  assert.equal(assessMediaReadIntent(subsetText, "video").requested, true, "原始「只准模型看…」应命中真实授权解析");
  const subsetCtx = seedTurn(subsetText);
  await assert.rejects(
    () => tools.readArtifact(subsetCtx, { artifactId: cold.artifactId, revisionId: cold.revisionId }),
    /子集|绑定|保守拒绝/,
    "原始「只准…」无绑定时，read_artifact 不得放行第一段",
  );
  await assert.rejects(
    () => tools.readArtifact(subsetCtx, { artifactId: warm.artifactId, revisionId: warm.revisionId }),
    /子集|绑定|保守拒绝/,
    "原始「只准…」无绑定时，read_artifact 不得把两段一起放行",
  );
  const subsetBoundCtx = seedTurn(
    subsetText,
    [makeUploadEntry(cold, "cold.mp4"), makeUploadEntry(warm, "warm.mp4")],
    { artifactId: cold.artifactId, revisionId: cold.revisionId, workId: work.id },
  );
  assert.equal(
    (await tools.readArtifact(subsetBoundCtx, { artifactId: cold.artifactId, revisionId: cold.revisionId })).revisionId,
    cold.revisionId,
    "原始「只准…」复用已有绑定第一段时，read_artifact 应放行第一段绑定修订",
  );
  await assert.rejects(
    () => tools.readArtifact(subsetBoundCtx, { artifactId: warm.artifactId, revisionId: warm.revisionId }),
    /绑定|目标|越权/,
    "原始「只准…」复用已有绑定时，read_artifact 严禁越界读取另一段上传",
  );
  // 5b) 补充「可以让当前模型只看刚上传的第一段的关键帧」：同口径无绑定皆拒、复用绑定放行第一段
  const subsetAllowText = "本轮上传两段，可以让当前模型只看刚上传的第一段的关键帧。";
  assert.equal(assessMediaReadIntent(subsetAllowText, "video").requested, true);
  const subsetAllowCtx = seedTurn(subsetAllowText);
  await assert.rejects(
    () => tools.readArtifact(subsetAllowCtx, { artifactId: cold.artifactId, revisionId: cold.revisionId }),
    /子集|绑定|保守拒绝/,
  );
  await assert.rejects(
    () => tools.readArtifact(subsetAllowCtx, { artifactId: warm.artifactId, revisionId: warm.revisionId }),
    /子集|绑定|保守拒绝/,
  );
  const subsetAllowBoundCtx = seedTurn(
    subsetAllowText,
    [makeUploadEntry(cold, "cold.mp4"), makeUploadEntry(warm, "warm.mp4")],
    { artifactId: cold.artifactId, revisionId: cold.revisionId, workId: work.id },
  );
  assert.equal((await tools.readArtifact(subsetAllowBoundCtx, { artifactId: cold.artifactId, revisionId: cold.revisionId })).revisionId, cold.revisionId);
  await assert.rejects(
    () => tools.readArtifact(subsetAllowBoundCtx, { artifactId: warm.artifactId, revisionId: warm.revisionId }),
    /绑定|目标|越权/,
  );

  // 6) 多源时间受限（只看第 1.5 秒）必须拒绝；单源时间受限仅允许唯一绑定上传及允许时刻；模糊窗必须拒绝
  const multiPointCtx = seedTurn("把刚上传的两段短片拼成 6 秒，各保留原速完整 3 秒。可以让当前模型只看第 1.5 秒的关键帧。");
  await assert.rejects(
    () => tools.readArtifact(multiPointCtx, { artifactId: cold.artifactId, revisionId: cold.revisionId, frameTimesMs: [1500] }),
    /不唯一|限制|未默认放行/,
    "多源上传限定第 1.5 秒且无绑定时，read_artifact 即使传 frameTimesMs=[1500] 也必须拒绝",
  );

  const singlePointCtx = seedTurn(
    "把刚上传的短片保留原速完整 3 秒。可以让当前模型只看刚上传片段第 1.5 秒的关键帧。",
    [makeUploadEntry(cold, "cold.mp4")],
  );
  assert.equal(
    (await tools.readArtifact(singlePointCtx, { artifactId: cold.artifactId, revisionId: cold.revisionId, frameTimesMs: [1500] })).revisionId,
    cold.revisionId,
  );
  await assert.rejects(
    () => tools.readArtifact(singlePointCtx, { artifactId: cold.artifactId, revisionId: cold.revisionId, frameTimesMs: [500] }),
    /超出/,
  );
  await assert.rejects(
    () => tools.readArtifact(singlePointCtx, { artifactId: cold.artifactId, revisionId: cold.revisionId }),
    /按秒指定单帧/,
  );
  await assert.rejects(
    () => tools.readArtifact(singlePointCtx, { artifactId: historyClip.artifactId, revisionId: historyClip.revisionId, frameTimesMs: [1500] }),
    /上传|授权/,
  );

  const fuzzyCtx = seedTurn("把刚上传的两段短片拼成 6 秒。可以让当前模型看这两段前 1.5 秒的关键帧。");
  await assert.rejects(
    () => tools.readArtifact(fuzzyCtx, { artifactId: cold.artifactId, revisionId: cold.revisionId, frameTimesMs: [1500] }),
    /超出|明确指定/,
  );

  // 7) 保留原有正常显式历史视频审阅、时间点、版本号与正常参考图读取行为
  const normalHistoryCtx = seedTurn("请让当前模型看看主片 v2 第 2 秒的关键帧，检查画面有没有穿帮。", null);
  assert.equal(
    (await tools.readArtifact(normalHistoryCtx, { artifactId: historyClip.artifactId, revisionId: historyV2Rev.id, frameTimesMs: [2000] })).revisionId,
    historyV2Rev.id,
  );
  assert.equal(
    (await tools.readArtifact(normalHistoryCtx, { artifactId: historyImage.artifactId, revisionId: historyImage.revisionId })).revisionId,
    historyImage.revisionId,
    "正常显式历史审阅（非仅看上传）应保留普通参考图读取能力",
  );
  await assert.rejects(
    () => tools.readArtifact(normalHistoryCtx, { artifactId: historyClip.artifactId, revisionId: historyClip.revisionId, frameTimesMs: [2000] }),
    /版本 v2/,
    "正常显式历史审阅仍应严格校验版本号 v2",
  );
  await assert.rejects(
    () => tools.readArtifact(normalHistoryCtx, { artifactId: historyClip.artifactId, revisionId: historyV2Rev.id, frameTimesMs: [4000] }),
    /超出/,
    "正常显式历史审阅仍应严格校验授权时刻",
  );
});
