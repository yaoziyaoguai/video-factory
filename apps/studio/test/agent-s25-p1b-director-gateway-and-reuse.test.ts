import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, it, type TestContext } from "node:test";
import { createWork } from "../src/server/agent/creative-work.js";
import { captureVideoFrameSnapshot } from "../src/server/agent/director/frame-snapshot.js";
import { runLocalMediaReview } from "../src/server/agent/director/media-review.js";
import {
  auditMixedCutSelection,
  inspectShotCandidates,
  verifyShotSelectionBeforeRender,
} from "../src/server/agent/director/shot-selection.js";
import { AgentToolError } from "../src/server/agent/errors.js";
import { mergeAttemptAdditionalOutputsDetail } from "../src/server/agent/flow-browser-media.js";
import { importLibraryAssetLocally } from "../src/server/agent/library-reuse.js";
import { assembleOfflineAgent } from "../src/server/agent/offline.js";
import type { SpeechTiming } from "../src/server/agent/subtitle-track.js";
import { digestOf, newAgentId } from "../src/server/agent/util.js";
import type { MediaContent, MediaOutboundPolicy, Target } from "../src/shared/agent/generated/contracts.js";
import type { RequestContext } from "../src/shared/agent/ports.js";

const execFileAsync = promisify(execFile);
const ORIGIN = "http://127.0.0.1:4397";

let seq = 0;
const nextId = (prefix: string) => `${prefix}-${++seq}`;

async function makeTestVideo(dest: string, color: string, freqHz: number, durationSec = 4): Promise<Buffer> {
  mkdirSync(path.dirname(dest), { recursive: true });
  await execFileAsync("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", `color=c=${color}:s=640x360:r=24:d=${durationSec}`,
    "-f", "lavfi", "-i", `sine=frequency=${freqHz}:duration=${durationSec}`,
    "-map", "0:v", "-map", "1:a",
    "-c:v", "libx264", "-pix_fmt", "yuv420p",
    "-c:a", "aac",
    dest,
  ]);
  return readFileSync(dest);
}

function seedMediaArtifact(
  app: Awaited<ReturnType<typeof assembleOfflineAgent>>,
  params: {
    ownerId: string;
    conversationId: string;
    workId: string | null;
    title: string;
    bytes: Buffer;
    mimeType: MediaContent["mimeType"];
    durationMs: number | null;
    originKind?: "delivered" | "user_upload" | "production_output" | "library_import" | "tool_auxiliary";
    createdAt: string;
    extraRevisions?: Array<{ bytes: Buffer; durationMs: number | null; createdAt: string }>;
  },
) {
  const db = app.database;
  const blobs = app.production!.blobs;
  const artKind = params.mimeType.startsWith("video/") ? "video" : params.mimeType.startsWith("audio/") ? "audio" : "image";
  const artifactId = nextId("art");
  db.prepare(
    `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,?,?,NULL,0,?,?,?)`,
  ).run(artifactId, params.conversationId, params.ownerId, params.title, artKind, params.workId, ++seq, params.createdAt, params.createdAt);

  const revsInput = [
    { bytes: params.bytes, durationMs: params.durationMs, createdAt: params.createdAt },
    ...(params.extraRevisions ?? []),
  ];
  const revisions: Array<{ revisionId: string; revisionNumber: number; blobId: string; blobDigest: string; digest: string }> = [];
  for (let i = 0; i < revsInput.length; i++) {
    const item = revsInput[i]!;
    const blob = blobs.persist(params.ownerId, params.conversationId, item.bytes, params.mimeType, item.durationMs);
    const content: MediaContent = {
      format: "media",
      blobId: blob.id,
      mimeType: params.mimeType,
      durationMs: item.durationMs,
    };
    const revisionId = nextId("rev");
    const contentDigest = digestOf(content);
    db.prepare(
      `INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,origin_kind,digest,content_json,created_at)
       VALUES(?,?,?,NULL,?,?,?,?)`,
    ).run(revisionId, artifactId, i + 1, params.originKind ?? "user_upload", contentDigest, JSON.stringify(content), item.createdAt);
    db.prepare("INSERT INTO revision_blob_links(revision_id,blob_id) VALUES(?,?)").run(revisionId, blob.id);
    revisions.push({ revisionId, revisionNumber: i + 1, blobId: blob.id, blobDigest: blob.digest, digest: contentDigest });
  }
  const latest = revisions.at(-1)!;
  db.prepare("UPDATE artifacts SET head_revision_id=?, head_revision_number=?, updated_at=? WHERE id=?")
    .run(latest.revisionId, latest.revisionNumber, revsInput.at(-1)!.createdAt, artifactId);

  return {
    artifactId,
    revisionId: latest.revisionId,
    blobId: latest.blobId,
    blobDigest: latest.blobDigest,
    digest: latest.digest,
    ref: { kind: "artifact_revision" as const, artifactId, revisionId: latest.revisionId, digest: latest.digest },
    revisions,
  };
}

function createTurn(
  app: Awaited<ReturnType<typeof assembleOfflineAgent>>,
  params: {
    ownerId: string;
    conversationId: string;
    text: string;
    nowIso: string;
    policy?: MediaOutboundPolicy;
    target?: Target | null;
    uploads?: Array<{ source: { artifactId: string; revisionId: string }; mimeType: string }>;
    pickerArtifacts?: Array<{ artifactId: string; revisionId: string }>;
    stopRequested?: boolean;
  },
): { ctx: RequestContext; requestId: string; messageId: string } {
  const db = app.database;
  const requestId = newAgentId("req");
  const messageId = newAgentId("msg");
  const queueSeq = ++seq;
  const msgSeq = ++seq;
  const policy = params.policy ?? "allow_bound_model";
  const targetJson = params.target ? JSON.stringify(params.target) : null;
  const uploadsJson = params.uploads ? JSON.stringify(params.uploads) : null;
  const librarySelectionsJson = params.pickerArtifacts?.length
    ? JSON.stringify(params.pickerArtifacts.map(a => ({
        kind: "library_asset",
        ref: { kind: "artifact_revision", artifactId: a.artifactId, revisionId: a.revisionId },
      })))
    : null;
  const referencesJson = JSON.stringify({
    artifacts: params.pickerArtifacts ?? [],
    proposalIds: [],
    runIds: [],
    workIds: [],
  });
  db.prepare(
    `INSERT INTO requests(id,conversation_id,owner_id,command_id,text,target_json,mode,queue_seq,state,execution_epoch,stop_requested,delivery_closed,message_id,media_outbound_policy,created_at,updated_at)
     VALUES(?,?,?,?,?,?,'new',?,'running',1,?,0,?,?,?,?)`,
  ).run(
    requestId,
    params.conversationId,
    params.ownerId,
    nextId("cmd"),
    params.text,
    targetJson,
    queueSeq,
    params.stopRequested ? 1 : 0,
    messageId,
    policy,
    params.nowIso,
    params.nowIso,
  );
  db.prepare(
    `INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,revision,text,target_json,references_json,uploads_json,library_selections_json,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,'user','chat','running',1,?,?,?,?,?,?,?,?)`,
  ).run(
    messageId,
    params.conversationId,
    params.ownerId,
    requestId,
    params.text,
    targetJson,
    referencesJson,
    uploadsJson,
    librarySelectionsJson,
    msgSeq,
    params.nowIso,
    params.nowIso,
  );
  const ctx = {
    actorId: params.ownerId,
    conversationId: params.conversationId,
    requestId,
    executionEpoch: 1,
    actionSourceMessageId: messageId,
    toolCallId: nextId("tc"),
    target: params.target ?? null,
  } as RequestContext;
  return { ctx, requestId, messageId };
}

describe("S25-P1B-DIRECTOR 媒体出站网关统一接入与作品库去正则复用", () => {
  it("① 传多段视频不写“允许看画面”直接看帧选镜成功，且未看真实帧盲拼多候选依然 100% 拦回", async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-s25-p1b-1-"));
    const nowIso = "2026-12-23T01:00:00.000Z";
    const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock: () => nowIso, media: { autoStart: false, delayMs: 0 } });
    t.after(async () => {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    });

    const db = app.database;
    const blobs = app.production!.blobs;
    const owner = "alice";
    const convId = app.service.createConversation(owner, { commandId: nextId("cmd"), title: "自然口语选镜" }).conversation.id;
    const work = createWork(db, nowIso, { ownerId: owner, conversationId: convId }, "海边混剪");

    const [vid1Bytes, vid2Bytes] = await Promise.all([
      makeTestVideo(path.join(dir, "v1.mp4"), "teal", 262, 4),
      makeTestVideo(path.join(dir, "v2.mp4"), "navy", 330, 4),
    ]);
    const clip1 = seedMediaArtifact(app, {
      ownerId: owner,
      conversationId: convId,
      workId: work.id,
      title: "镜头A.mp4",
      bytes: vid1Bytes,
      mimeType: "video/mp4",
      durationMs: 4000,
      originKind: "user_upload",
      createdAt: nowIso,
    });
    const clip2 = seedMediaArtifact(app, {
      ownerId: owner,
      conversationId: convId,
      workId: work.id,
      title: "镜头B.mp4",
      bytes: vid2Bytes,
      mimeType: "video/mp4",
      durationMs: 4000,
      originKind: "user_upload",
      createdAt: nowIso,
    });

    // 日常口语：不写“允许看画面”，甚至口语提及“V2风格”也不误拒 v1 修订
    const casualText = "我传了两段片子，想做 V2 风格的剪辑，挑合适的段落拼起来。";
    const turn = createTurn(app, {
      ownerId: owner,
      conversationId: convId,
      text: casualText,
      nowIso,
      policy: "allow_bound_model",
      uploads: [
        { source: { artifactId: clip1.artifactId, revisionId: clip1.revisionId }, mimeType: "video/mp4" },
        { source: { artifactId: clip2.artifactId, revisionId: clip2.revisionId }, mimeType: "video/mp4" },
      ],
    });

    // 未看真实帧盲拼多候选：必须 100% 拦回（unverified_visual）
    const blindAudit = auditMixedCutSelection(
      db,
      blobs,
      turn.ctx,
      {
        workId: work.id,
        inputs: [clip1.ref],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }],
      },
      { userText: casualText },
    );
    assert.equal(blindAudit.status, "blocked", "未看真实帧就盲拼多候选必须拦回");
    assert.ok(blindAudit.blockingIssues.some(i => i.code === "unverified_visual"));

    assert.throws(
      () => verifyShotSelectionBeforeRender(
        db,
        blobs,
        turn.ctx,
        {
          workId: work.id,
          title: "盲拼成片",
          scope: "盲拼核验",
          purpose: "draft",
          inputSources: [],
          reviewInputs: [],
          operations: [{
            operationId: "render-1",
            outputSlot: "out-1",
            inputs: [clip1.ref],
            target: {
              group: { mode: "existing", groupId: "g1" },
              item: { mode: "existing", itemId: "i1" },
            },
            parameters: {
              assembly: "mixed_concat",
              format: "mp4",
              width: 1280,
              height: 720,
              fps: 24,
              segmentIds: ["seg-1"],
              segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }],
            },
          }],
        },
        { userText: casualText },
      ),
      (err: unknown) => err instanceof AgentToolError && err.code === "INVALID_INPUT",
      "render_project 前置物理收据门禁必须拦截未看帧盲拼",
    );

    // 无需“允许看画面”咒语，直接调 inspectShotCandidates 成功抽帧并落 SQLite 物理收据
    let asrCalls = 0;
    const stubTranscribe = async (): Promise<SpeechTiming> => {
      asrCalls += 1;
      return {
        words: [{ text: "海边风很轻", offsetMs: 400, durationMs: 1200 }],
        starts: [400],
        ends: [1600],
      };
    };
    const inspected = await inspectShotCandidates(
      db,
      blobs,
      nowIso,
      turn.ctx,
      {
        workId: work.id,
        candidates: [clip1.ref, clip2.ref],
        includeVisualFrames: true,
        includeDialogue: true,
        plannedSegments: [{ artifactId: clip1.artifactId, revisionId: clip1.revisionId, startMs: 0, durationMs: 3000 }],
      },
      { userText: casualText, transcribe: stubTranscribe },
    );
    assert.equal(inspected.result.visualAuthorized, true);
    assert.equal(inspected.result.transcriptAuthorized, true);
    assert.ok(inspected.blocks.filter(b => b.type === "image").length >= 2, "不写“允许看画面”也应直接返回多段视频低清关键帧");
    assert.equal(inspected.result.candidates.every(c => c.visualSent), true);
    assert.equal(asrCalls, 2, "默认 allow_bound_model 应对两段候选完整执行对白核验");

    // 看过真实帧并落盘 SQLite 收据后，同窗口混剪审计放行 verified
    const afterInspectAudit = auditMixedCutSelection(
      db,
      blobs,
      turn.ctx,
      {
        workId: work.id,
        inputs: [clip1.ref],
        segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 }],
      },
      { userText: casualText },
    );
    assert.equal(afterInspectAudit.status, "verified");
    assert.equal(afterInspectAudit.blockingIssues.length, 0);
    assert.deepEqual(afterInspectAudit.verifiedSegmentIndices, [0]);
  });

  it("② “看画面检查对白并截第2秒参考图”全片 ASR=1 畅通、本地截帧成功，跨作品 B 严格 TARGET_SCOPE_MISMATCH 且 ASR=0", async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-s25-p1b-2-"));
    const nowIso = "2026-12-23T01:10:00.000Z";
    const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock: () => nowIso, media: { autoStart: false, delayMs: 0 } });
    t.after(async () => {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    });

    const db = app.database;
    const blobs = app.production!.blobs;
    const owner = "alice";
    const convId = app.service.createConversation(owner, { commandId: nextId("cmd"), title: "跨作品隔离与截帧" }).conversation.id;
    const workA = createWork(db, nowIso, { ownerId: owner, conversationId: convId }, "作品A");
    const workB = createWork(db, nowIso, { ownerId: owner, conversationId: convId }, "作品B");

    const [vidABytes, vidBBytes] = await Promise.all([
      makeTestVideo(path.join(dir, "workA.mp4"), "olive", 294, 4),
      makeTestVideo(path.join(dir, "workB.mp4"), "purple", 349, 4),
    ]);
    const videoA = seedMediaArtifact(app, {
      ownerId: owner,
      conversationId: convId,
      workId: workA.id,
      title: "作品A原片.mp4",
      bytes: vidABytes,
      mimeType: "video/mp4",
      durationMs: 4000,
      originKind: "production_output",
      createdAt: nowIso,
    });
    const videoB = seedMediaArtifact(app, {
      ownerId: owner,
      conversationId: convId,
      workId: workB.id,
      title: "作品B私密原片.mp4",
      bytes: vidBBytes,
      mimeType: "video/mp4",
      durationMs: 4000,
      originKind: "production_output",
      createdAt: nowIso,
    });

    const promptText = "帮我看看画面、检查对白和字幕，并截第 2 秒存作参考图";
    const turn = createTurn(app, {
      ownerId: owner,
      conversationId: convId,
      text: promptText,
      nowIso,
      policy: "allow_bound_model",
      target: { workId: workA.id, artifactId: videoA.artifactId, revisionId: videoA.revisionId },
    });

    let asrCallsA = 0;
    let asrCallsB = 0;
    const fileA = blobs.filePath(videoA.blobDigest);
    const fileB = blobs.filePath(videoB.blobDigest);
    const stubTranscribe = async (filePath: string): Promise<SpeechTiming> => {
      if (filePath === fileA) {
        asrCallsA += 1;
        return {
          words: [
            { text: "作品A开场台词", offsetMs: 200, durationMs: 1200 },
            { text: "后半段补充", offsetMs: 2400, durationMs: 1200 },
          ],
          starts: [200, 2400],
          ends: [1400, 3600],
        };
      }
      if (filePath === fileB) asrCallsB += 1;
      return { words: [{ text: "作品B机密台词", offsetMs: 100, durationMs: 1000 }], starts: [100], ends: [1100] };
    };

    // 1) 作品 A 全片 ASR=1 畅通，不被“第 2 秒”截帧点误封字幕轴
    const reviewA = await runLocalMediaReview(
      db,
      blobs,
      turn.ctx,
      { artifactId: videoA.artifactId, revisionId: videoA.revisionId, includeAsr: true },
      { transcribe: stubTranscribe },
    );
    assert.equal(asrCallsA, 1, "作品 A 必须完整执行一次全片 ASR");
    assert.equal(reviewA.result.speech.status, "transcribed");
    assert.equal(reviewA.result.verificationBoundary.transcriptExposed, true);
    assert.equal(reviewA.result.speech.wordCount, 2, "全片词界均应保留，不受第 2 秒截帧词污染");
    assert.ok(reviewA.result.candidateAnchors.every(a => a.artifactId !== videoB.artifactId));

    // 2) 作品 A 本地截帧成功且零外发（outboundSent: false）
    const snapA = await captureVideoFrameSnapshot(db, blobs, () => nowIso, turn.ctx, {
      artifactId: videoA.artifactId,
      revisionId: videoA.revisionId,
      timeMs: 2000,
    });
    assert.equal(snapA.outboundSent, false);
    assert.equal(snapA.mimeType, "image/png");
    assert.equal(snapA.workId, workA.id);
    assert.ok(existsSync(blobs.filePath(blobs.get(owner, snapA.blobId).digest)));

    // 3) 跨作品 B：review_media / capture_video_frame / inspect_shot_candidates 全部 TARGET_SCOPE_MISMATCH 且作品 B ASR=0
    await assert.rejects(
      () => runLocalMediaReview(
        db,
        blobs,
        turn.ctx,
        { artifactId: videoB.artifactId, revisionId: videoB.revisionId, includeAsr: true },
        { transcribe: stubTranscribe },
      ),
      (err: unknown) => err instanceof AgentToolError && err.code === "TARGET_SCOPE_MISMATCH",
    );
    await assert.rejects(
      () => captureVideoFrameSnapshot(db, blobs, () => nowIso, turn.ctx, {
        artifactId: videoB.artifactId,
        revisionId: videoB.revisionId,
        timeMs: 2000,
      }),
      (err: unknown) => err instanceof AgentToolError && err.code === "TARGET_SCOPE_MISMATCH",
    );
    await assert.rejects(
      () => inspectShotCandidates(
        db,
        blobs,
        nowIso,
        turn.ctx,
        { workId: workA.id, candidates: [videoB.ref], includeVisualFrames: true, includeDialogue: true },
        { userText: promptText, transcribe: stubTranscribe },
      ),
      (err: unknown) => err instanceof AgentToolError && err.code === "TARGET_SCOPE_MISMATCH",
    );
    assert.equal(asrCallsB, 0, "跨作品 B 严禁触发任何 ASR");

    // 4) 请求已 stop_requested 时 capture_video_frame 拒绝执行
    const stoppedTurn = createTurn(app, {
      ownerId: owner,
      conversationId: convId,
      text: "截第 2 秒图",
      nowIso,
      target: { workId: workA.id, artifactId: videoA.artifactId, revisionId: videoA.revisionId },
      stopRequested: true,
    });
    await assert.rejects(
      () => captureVideoFrameSnapshot(db, blobs, () => nowIso, stoppedTurn.ctx, {
        artifactId: videoA.artifactId,
        revisionId: videoA.revisionId,
        timeMs: 2000,
      }),
      (err: unknown) => err instanceof AgentToolError && err.code === "AUTHORIZATION_REQUIRED",
    );
  });

  it("③ local_only 策略下物理零外发：inspect_shot_candidates 与 review_media 均 0 图 0 转写 0 ASR，本地截帧不受影响", async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-s25-p1b-3-"));
    const nowIso = "2026-12-23T01:20:00.000Z";
    const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock: () => nowIso, media: { autoStart: false, delayMs: 0 } });
    t.after(async () => {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    });

    const db = app.database;
    const blobs = app.production!.blobs;
    const owner = "alice";
    const convId = app.service.createConversation(owner, { commandId: nextId("cmd"), title: "local_only 会话" }).conversation.id;
    const work = createWork(db, nowIso, { ownerId: owner, conversationId: convId }, "隐私素材作品");

    const vidBytes = await makeTestVideo(path.join(dir, "priv.mp4"), "maroon", 440, 4);
    const clip = seedMediaArtifact(app, {
      ownerId: owner,
      conversationId: convId,
      workId: work.id,
      title: "机密原片.mp4",
      bytes: vidBytes,
      mimeType: "video/mp4",
      durationMs: 4000,
      originKind: "user_upload",
      createdAt: nowIso,
    });

    const localTurn = createTurn(app, {
      ownerId: owner,
      conversationId: convId,
      text: "帮我看看画面并检查全部口播台词",
      nowIso,
      policy: "local_only",
      uploads: [{ source: { artifactId: clip.artifactId, revisionId: clip.revisionId }, mimeType: "video/mp4" }],
    });

    let asrCalls = 0;
    const stubTranscribe = async (): Promise<SpeechTiming> => {
      asrCalls += 1;
      return { words: [{ text: "不应外发", offsetMs: 100, durationMs: 900 }], starts: [100], ends: [1000] };
    };

    const inspected = await inspectShotCandidates(
      db,
      blobs,
      nowIso,
      localTurn.ctx,
      { workId: work.id, candidates: [clip.ref], includeVisualFrames: true, includeDialogue: true },
      { userText: "帮我看看画面并检查全部口播台词", transcribe: stubTranscribe },
    );
    assert.equal(inspected.blocks.filter(b => b.type === "image").length, 0, "local_only 下必须 0 图像块外发");
    assert.equal(inspected.result.visualAuthorized, false);
    assert.equal(inspected.result.transcriptAuthorized, false);
    assert.equal(inspected.result.candidates[0]!.visualSent, false);
    assert.equal(inspected.result.candidates[0]!.transcriptExposed, false);
    assert.equal(inspected.privateEditMedia, false);

    const reviewed = await runLocalMediaReview(
      db,
      blobs,
      localTurn.ctx,
      { artifactId: clip.artifactId, revisionId: clip.revisionId, includeAsr: true },
      { transcribe: stubTranscribe },
    );
    assert.equal(reviewed.result.speech.status, "not_authorized");
    assert.equal(reviewed.result.speech.segments, undefined);
    assert.equal(reviewed.result.verificationBoundary.transcriptExposed, false);
    assert.equal(reviewed.result.candidateAnchors.filter(a => a.kind === "existing_candidate").length, 0);
    assert.equal(asrCalls, 0, "local_only 下全程严禁触发任何 ASR");

    // 纯本地截帧（0 外发）在 local_only 下依然可用
    const snap = await captureVideoFrameSnapshot(db, blobs, () => nowIso, localTurn.ctx, {
      artifactId: clip.artifactId,
      revisionId: clip.revisionId,
      timeMs: 1000,
    });
    assert.equal(snap.outboundSent, false);
  });

  it("④ 日常口语调 import_library_asset 零正则复用未采用多输出候选（0 积分、共享 blob、真歧义结构化返回），未经 UI 勾选禁外发帧、经 UI 勾选放行", async (t: TestContext) => {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-s25-p1b-4-"));
    const nowIso = "2026-12-23T01:30:00.000Z";
    const app = await assembleOfflineAgent({ dataDir: dir, uiOrigin: ORIGIN, clock: () => nowIso, media: { autoStart: false, delayMs: 0 } });
    t.after(async () => {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    });

    const db = app.database;
    const blobs = app.production!.blobs;
    const owner = "alice";
    const convA = app.service.createConversation(owner, { commandId: nextId("cmd"), title: "历史生成会话" }).conversation.id;
    const convB = app.service.createConversation(owner, { commandId: nextId("cmd"), title: "新剪辑会话" }).conversation.id;
    const workA = createWork(db, nowIso, { ownerId: owner, conversationId: convA }, "历史作品");
    const workB = createWork(db, nowIso, { ownerId: owner, conversationId: convB }, "新作品");

    const [cand1Bytes, cand2Bytes, dupABytes, dupBBytes, v1Bytes, v2Bytes] = await Promise.all([
      makeTestVideo(path.join(dir, "c1.mp4"), "blue", 262, 3),
      makeTestVideo(path.join(dir, "c2.mp4"), "green", 330, 3),
      makeTestVideo(path.join(dir, "dupA.mp4"), "red", 392, 2),
      makeTestVideo(path.join(dir, "dupB.mp4"), "yellow", 440, 2),
      makeTestVideo(path.join(dir, "mv1.mp4"), "cyan", 494, 2),
      makeTestVideo(path.join(dir, "mv2.mp4"), "magenta", 523, 2),
    ]);

    // 1) 在 convA 构造 Flow Video 同批多输出（主输出 + additionalOutputs 备选未采用候选 #2）
    const primaryBlob = blobs.persist(owner, convA, cand1Bytes, "video/mp4", 3000);
    const cand2Blob = blobs.persist(owner, convA, cand2Bytes, "video/mp4", 3000);
    const runId = nextId("run");
    const snapId = nextId("snap");
    const propId = nextId("prop");
    const opId = "shot-1";
    const attemptId = nextId("att");
    const opSpec = {
      operationId: opId,
      outputSlot: "out-1",
      kind: "video",
      model: { providerId: "flow-browser", modelId: "omni-flash-1.2", connectionId: "conn-1", configurationRevisionId: "cfg-1" },
      inputs: [{ kind: "text", text: "海边慢镜头" }],
      maxCreateAttempts: 1,
      quotePerAttempt: { currency: "CNY", amountMinor: 0 },
      priceKind: "bounded",
      parameters: { durationSeconds: 8, aspectRatio: "16:9", resolution: "720p", audioMode: "native", outputCount: 2 },
    };
    const snapSpec = { type: "paid_production", workId: workA.id, title: "海边多候选原片", operations: [opSpec] };
    db.prepare("INSERT INTO production_snapshots(id,spec_json,digest,created_at) VALUES(?,?,?,?)")
      .run(snapId, JSON.stringify(snapSpec), digestOf(snapSpec), nowIso);
    db.prepare(
      `INSERT INTO proposals(id,conversation_id,owner_id,digest,spec_json,state,price_disclosure,expires_at,revision,created_seq,created_at,updated_at)
       VALUES(?,?,?,?,?,'accepted','20 积分',?,1,?,?,?)`,
    ).run(propId, convA, owner, digestOf({ propId }), JSON.stringify(snapSpec), "2099-01-01T00:00:00.000Z", ++seq, nowIso, nowIso);
    db.prepare(
      `INSERT INTO production_runs(id,owner_id,conversation_id,work_id,snapshot_id,proposal_id,title,state,revision,created_seq,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,'succeeded',1,?,?,?)`,
    ).run(runId, owner, convA, workA.id, snapId, propId, "海边多候选原片", ++seq, nowIso, nowIso);
    db.prepare("INSERT INTO production_operations(run_id,id,spec_json,state,output_blob_id) VALUES(?,?,?,'succeeded',?)")
      .run(runId, opId, JSON.stringify(opSpec), primaryBlob.id);
    db.prepare(
      `INSERT INTO production_attempts(id,run_id,operation_id,ordinal,request_identity,phase,state,reserve_minor)
       VALUES(?,?,?,1,?,'observed','succeeded',0)`,
    ).run(attemptId, runId, opId, `req-${attemptId}`);
    const detail = mergeAttemptAdditionalOutputsDetail(null, [{
      blobId: cand2Blob.id,
      digest: cand2Blob.digest,
      mimeType: "video/mp4",
      durationMs: 3000,
      ordinal: 2,
    }])!;
    db.prepare(
      `INSERT INTO production_attempt_outputs(attempt_id,blob_id,digest,exit_code,exit_kind,detail,created_at,updated_at)
       VALUES(?,?,?,0,'completed',?,?,?)`,
    ).run(attemptId, primaryBlob.id, primaryBlob.digest, detail, nowIso, nowIso);

    // 2) 同名两件资产（真歧义）与单资产双版本（多版本真歧义）
    seedMediaArtifact(app, {
      ownerId: owner, conversationId: convA, workId: workA.id, title: "日落空镜",
      bytes: dupABytes, mimeType: "video/mp4", durationMs: 2000, originKind: "user_upload", createdAt: "2026-12-22T09:00:00.000Z",
    });
    seedMediaArtifact(app, {
      ownerId: owner, conversationId: convA, workId: workA.id, title: "日落空镜",
      bytes: dupBBytes, mimeType: "video/mp4", durationMs: 2000, originKind: "user_upload", createdAt: "2026-12-22T10:00:00.000Z",
    });
    const multiVer = seedMediaArtifact(app, {
      ownerId: owner, conversationId: convA, workId: workA.id, title: "双版片头",
      bytes: v1Bytes, mimeType: "video/mp4", durationMs: 2000, originKind: "user_upload", createdAt: "2026-12-22T08:00:00.000Z",
      extraRevisions: [{ bytes: v2Bytes, durationMs: 2000, createdAt: "2026-12-22T08:30:00.000Z" }],
    });

    // 3) 日常口语/疑问句调用 import_library_asset 复用未采用候选 #2：0 正则误拒、0 积分、共享不可变 blob
    const casualTurn = createTurn(app, {
      ownerId: owner,
      conversationId: convB,
      text: "能不能先试试把那条没选上的备选拿过来？",
      nowIso,
      policy: "allow_bound_model",
    });
    const cand2Ref = {
      kind: "attempt_output" as const,
      runId,
      operationId: opId,
      attemptId,
      blobId: cand2Blob.id,
    };
    const blobCountBefore = (db.prepare("SELECT COUNT(*) FROM production_blobs WHERE owner_id=?").pluck().get(owner) as number);
    const imported = importLibraryAssetLocally(db, blobs, () => nowIso, casualTurn.ctx, { ref: cand2Ref, workId: workB.id });
    assert.equal(imported.imported, true);
    assert.equal(imported.reusedExisting, false);
    assert.equal(imported.blobId, cand2Blob.id, "必须共享原不可变 production_blobs，绝不物理拷贝");
    assert.equal(imported.permissions.externalTransferAuthorized, false);
    assert.equal(imported.permissions.paidGenerationAuthorized, false);
    assert.equal(imported.permissions.flowRawOrigin, true, "同批额外候选也须保留 Flow 原片来源边界");
    assert.equal(
      db.prepare("SELECT COUNT(*) FROM production_blobs WHERE owner_id=?").pluck().get(owner),
      blobCountBefore,
      "零物理双份拷贝",
    );
    const linkRow = db.prepare("SELECT blob_id FROM revision_blob_links WHERE revision_id=?").get(imported.revisionId) as { blob_id: string } | undefined;
    assert.equal(linkRow?.blob_id, cand2Blob.id, "必须写入 revision_blob_links");

    // 幂等二次调用不重复创建副本
    const importedAgain = importLibraryAssetLocally(db, blobs, () => nowIso, casualTurn.ctx, { ref: cand2Ref, workId: workB.id });
    assert.equal(importedAgain.imported, false);
    assert.equal(importedAgain.reusedExisting, true);
    assert.equal(importedAgain.revisionId, imported.revisionId);

    // 跨账号访问严格拒绝（NOT_FOUND）
    const bobConv = app.service.createConversation("bob", { commandId: nextId("cmd"), title: "bob会话" }).conversation.id;
    const bobTurn = createTurn(app, { ownerId: "bob", conversationId: bobConv, text: "导入一下", nowIso });
    assert.throws(
      () => importLibraryAssetLocally(db, blobs, () => nowIso, bobTurn.ctx, { ref: cand2Ref }),
      /没有找到/,
      "跨账号严禁复用他人素材",
    );

    // 同名真歧义与多版本真歧义：结构化返回候选列表供确认，绝不盲猜
    const dupAmbig = importLibraryAssetLocally(db, blobs, () => nowIso, casualTurn.ctx, { query: "日落空镜", workId: workB.id });
    assert.equal(dupAmbig.imported, false);
    assert.equal(dupAmbig.needsConfirmation, true);
    assert.equal(dupAmbig.ambiguityKind, "multiple_assets");
    assert.equal(dupAmbig.candidates?.length, 2);

    const verAmbig = importLibraryAssetLocally(db, blobs, () => nowIso, casualTurn.ctx, { query: "双版片头", workId: workB.id });
    assert.equal(verAmbig.imported, false);
    assert.equal(verAmbig.needsConfirmation, true);
    assert.equal(verAmbig.ambiguityKind, "multiple_versions");
    assert.equal(verAmbig.candidates?.[0]?.versions.length, 2);

    // 指定明确 versionLabel="v1" 消歧成功
    const pickedV1 = importLibraryAssetLocally(db, blobs, () => nowIso, casualTurn.ctx, {
      query: "双版片头",
      versionLabel: "v1",
      workId: workB.id,
    });
    assert.equal(pickedV1.imported, true);
    assert.equal(pickedV1.blobId, multiVer.revisions[0]!.blobId);

    // 4) 跨会话 import_library_asset 引入但未经当轮 UI 勾选的 library_import：严禁外发帧与转写（0 图 0 ASR）
    let asrCalls = 0;
    const stubTranscribe = async (): Promise<SpeechTiming> => {
      asrCalls += 1;
      return { words: [{ text: "跨会话备选台词", offsetMs: 100, durationMs: 800 }], starts: [100], ends: [900] };
    };
    const importedRef = {
      kind: "artifact_revision" as const,
      artifactId: imported.artifactId,
      revisionId: imported.revisionId,
      digest: imported.digest,
    };
    const unconfirmedInspect = await inspectShotCandidates(
      db,
      blobs,
      nowIso,
      casualTurn.ctx,
      { workId: workB.id, candidates: [importedRef], includeVisualFrames: true, includeDialogue: true },
      { userText: "看看画面和台词", transcribe: stubTranscribe },
    );
    assert.equal(unconfirmedInspect.blocks.filter(b => b.type === "image").length, 0, "未经 UI 勾选的跨会话 library_import 必须 0 图外发");
    assert.equal(unconfirmedInspect.result.visualAuthorized, false);
    assert.equal(unconfirmedInspect.result.transcriptAuthorized, false);
    assert.equal(unconfirmedInspect.result.candidates[0]!.visualSent, false);
    assert.equal(unconfirmedInspect.result.candidates[0]!.transcriptExposed, false);
    assert.ok(unconfirmedInspect.result.unverifiableGaps.some(g => g.includes("cross_session_library_import_unconfirmed")));

    const unconfirmedReview = await runLocalMediaReview(
      db,
      blobs,
      casualTurn.ctx,
      { artifactId: imported.artifactId, revisionId: imported.revisionId, workId: workB.id, includeAsr: true },
      { transcribe: stubTranscribe },
    );
    assert.equal(unconfirmedReview.result.speech.status, "not_authorized");
    assert.equal(asrCalls, 0, "未经 UI 勾选的跨会话 library_import 严禁触发 ASR");

    // 5) 同一 library_import 修订若经当轮 UI 选择器勾选（library_selections_json + references_json）：放行看帧与对白
    const uiPickerTurn = createTurn(app, {
      ownerId: owner,
      conversationId: convB,
      text: "帮我看看这条选入的备选素材",
      nowIso,
      policy: "allow_bound_model",
      pickerArtifacts: [{ artifactId: imported.artifactId, revisionId: imported.revisionId }],
    });
    const confirmedInspect = await inspectShotCandidates(
      db,
      blobs,
      nowIso,
      uiPickerTurn.ctx,
      { workId: workB.id, candidates: [importedRef], includeVisualFrames: true, includeDialogue: true, forceRefresh: true },
      { userText: "帮我看看这条选入的备选素材", transcribe: stubTranscribe },
    );
    assert.ok(confirmedInspect.blocks.filter(b => b.type === "image").length >= 1, "当轮 UI 勾选的 library_import 应放行看帧");
    assert.equal(confirmedInspect.result.visualAuthorized, true);
    assert.equal(confirmedInspect.result.candidates[0]!.visualSent, true);
    assert.equal(asrCalls, 1, "当轮 UI 勾选的 library_import 应放行对白核验");
  });
});
