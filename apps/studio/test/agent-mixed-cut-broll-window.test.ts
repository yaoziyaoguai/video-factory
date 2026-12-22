import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { RenderParameters, ToolRenderProject } from "../src/shared/agent/generated/contracts.js";
import { getArtifactRow, insertRevision, MIXED_CATALOG_KEY } from "../src/server/agent/artifact-store.js";
import {
  emptyReferences,
  insertMessage,
  insertQueuedRequest,
  nextQueueSeq,
  nextSeq,
} from "../src/server/agent/conversation-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import {
  SCAN_GRAY_BYTES,
  SCAN_RGB_BYTES,
  type DecodedScanFrame,
} from "../src/server/agent/director/cut-boundaries.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { mixedRenderCatalogEntry } from "../src/server/agent/media-config.js";
import {
  analyzeSilentBrollFrames,
  chooseSilentBrollStartMs,
  isInternalMediaScanTimeoutError,
  planMixedCut,
  refineMixedConcatForRender,
  scanSilentBrollVisualProfile,
  userForbidsAutoWindowAdjust,
  wantsNarratedAutoPolish,
} from "../src/server/agent/mixed-cut-planner.js";
import { BusinessTools } from "../src/server/agent/pi-tools.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { probeVideoFile } from "../src/server/agent/media-probe.js";
import { snapshotFor } from "../src/server/agent/production-store.js";
import { newAgentId } from "../src/server/agent/util.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const runExec = promisify(execFile);

function makeSolidFrame(timeMs: number, r: number, g: number, b: number): DecodedScanFrame {
  const rgb = Buffer.alloc(SCAN_RGB_BYTES);
  const luma = Buffer.alloc(SCAN_GRAY_BYTES);
  const y = Math.min(255, Math.max(0, (r * 77 + g * 150 + b * 29) >> 8));
  for (let i = 0; i < SCAN_RGB_BYTES; i += 3) {
    rgb[i] = r;
    rgb[i + 1] = g;
    rgb[i + 2] = b;
  }
  luma.fill(y);
  return { timeMs, ptsSec: timeMs / 1000, rgb, luma };
}

function makeMovingFrame(timeMs: number, seed: number): DecodedScanFrame {
  const rgb = Buffer.alloc(SCAN_RGB_BYTES);
  const luma = Buffer.alloc(SCAN_GRAY_BYTES);
  for (let p = 0; p < SCAN_GRAY_BYTES; p++) {
    const r = (p * 17 + seed * 53) & 0xff;
    const g = (p * 31 + seed * 37 + 40) & 0xff;
    const b = (p * 13 + seed * 71 + 90) & 0xff;
    rgb[p * 3] = r;
    rgb[p * 3 + 1] = g;
    rgb[p * 3 + 2] = b;
    luma[p] = (r * 77 + g * 150 + b * 29) >> 8;
  }
  return { timeMs, ptsSec: timeMs / 1000, rgb, luma };
}

async function synthVideo(outFile: string, filterComplex: string, withSilentAudio = false): Promise<void> {
  const args = ["-nostdin", "-y", "-v", "error", "-filter_complex", filterComplex, "-map", "[v]"];
  if (withSilentAudio) {
    args.push("-map", "[a]", "-c:a", "aac", "-b:a", "64k");
  } else {
    args.push("-an");
  }
  args.push("-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", outFile);
  await runExec("ffmpeg", args);
}

async function synthAudio(outFile: string, durationSec: number): Promise<void> {
  await runExec("ffmpeg", [
    "-nostdin",
    "-y",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `aevalsrc=if(lt(mod(t\\,1.5)\\,0.9)\\,0.35*sin(2*PI*360*t)\\,0):s=16000:d=${durationSec}`,
    "-c:a",
    "libmp3lame",
    "-b:a",
    "96k",
    outFile,
  ]);
}

test("pure temporal guards: unavailable evidence, maxFrames truncation boundary, checked points & shared gates", () => {
  // 1) 解码帧不足或首帧滞后：明确 unavailable，绝不伪装成无瑕画像
  const emptyProfile = analyzeSilentBrollFrames([], 8000);
  assert.equal(emptyProfile.evidenceStatus, "unavailable");
  assert.equal(emptyProfile.scannedEndMs, 0);
  assert.equal(
    chooseSilentBrollStartMs({ sourceDurationMs: 8000, requestedDurationMs: 4000, profile: emptyProfile }),
    null,
  );

  const delayedFrames = [
    makeMovingFrame(2400, 1),
    makeMovingFrame(2600, 2),
    makeMovingFrame(2800, 3),
    makeMovingFrame(3000, 4),
  ];
  assert.equal(analyzeSilentBrollFrames(delayedFrames, 8000).evidenceStatus, "unavailable");

  // 2) 长源受 maxFrames 截断：未解码后半段 [259s, 600s] 绝不可被当成有效区
  const truncatedAllBlack: DecodedScanFrame[] = [];
  for (let s = 0; s < 260; s++) truncatedAllBlack.push(makeSolidFrame(s * 1000, 0, 0, 0));
  const truncBlackProfile = analyzeSilentBrollFrames(truncatedAllBlack, 600_000);
  assert.equal(truncBlackProfile.evidenceStatus, "available");
  assert.equal(truncBlackProfile.scannedEndMs, 259_000);
  assert.equal(
    chooseSilentBrollStartMs({
      sourceDurationMs: 600_000,
      requestedDurationMs: 4000,
      profile: truncBlackProfile,
    }),
    null,
    "已解码前段全黑时，严禁跳进未解码的 259s..600s 区间",
  );

  const truncatedHeadBlack: DecodedScanFrame[] = [];
  for (let s = 0; s < 260; s++) {
    truncatedHeadBlack.push(s < 2 ? makeSolidFrame(s * 1000, 0, 0, 0) : makeMovingFrame(s * 1000, s));
  }
  const truncHeadProfile = analyzeSilentBrollFrames(truncatedHeadBlack, 600_000);
  const truncChoice = chooseSilentBrollStartMs({
    sourceDurationMs: 600_000,
    requestedDurationMs: 4000,
    profile: truncHeadProfile,
  });
  assert.ok(truncChoice, "长源前段内有明确干净区时应移入已解码有效区");
  assert.ok(truncChoice.startMs >= 2000 && truncChoice.startMs + 4000 <= truncHeadProfile.scannedEndMs);

  // 3) 已审点保护与授权抽帧包络
  const headBlackFrames: DecodedScanFrame[] = [];
  for (let t = 0; t < 8000; t += 200) {
    headBlackFrames.push(t < 1200 ? makeSolidFrame(t, 0, 0, 0) : makeMovingFrame(t, t / 200));
  }
  const headBlackProfile = analyzeSilentBrollFrames(headBlackFrames, 8000);
  assert.equal(
    chooseSilentBrollStartMs({
      sourceDurationMs: 8000,
      requestedDurationMs: 4000,
      profile: headBlackProfile,
      requiredCheckedTimesMs: [200, 1800],
      inspectedTimesMs: [200, 1800, 4200],
    }),
    null,
    "原窗内已审点 200ms 不可因滑窗被丢弃",
  );
  assert.equal(
    chooseSilentBrollStartMs({
      sourceDurationMs: 8000,
      requestedDurationMs: 4000,
      profile: headBlackProfile,
      inspectedTimesMs: [200, 600],
    }),
    null,
    "仅授权审看片头 [200, 600] 时不得跳入未审后段",
  );
  const scopedAllowed = chooseSilentBrollStartMs({
    sourceDurationMs: 8000,
    requestedDurationMs: 4000,
    profile: headBlackProfile,
    requiredCheckedTimesMs: [2200, 3600],
    inspectedTimesMs: [400, 2200, 3600, 6200],
  });
  assert.ok(scopedAllowed && scopedAllowed.startMs >= 1200 && scopedAllowed.startMs <= 2200);

  // 4) 共用门禁：仅检查/禁改/零点锁/原样拼接均拦截，明确精剪放行
  assert.equal(userForbidsAutoWindowAdjust("仅检查这段空镜有没有黑屏"), true);
  assert.equal(wantsNarratedAutoPolish("仅检查这段精剪效果，先别改"), false);
  assert.equal(userForbidsAutoWindowAdjust("保留片头不要跳过，自动精剪"), true);
  assert.equal(userForbidsAutoWindowAdjust("必须从 0 秒开始剪"), true);
  assert.equal(userForbidsAutoWindowAdjust("把两段按顺序直接拼接"), true);
  assert.equal(userForbidsAutoWindowAdjust("帮我检查并自动精剪成完整成片"), false);
  assert.equal(wantsNarratedAutoPolish("帮我检查并自动精剪成完整成片"), true);
});

test("real planning & render linkage: silent B-roll non-zero windows, weak evidence, constraints & idempotency", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "f21b-broll-window-"));
  const runtime = await buildLocalRuntime(
    dir,
    (blobs, db) => new LocalRenderPort(db, blobs, () => new Date().toISOString(), { workRoot: path.join(dir, "work") }),
  );
  try {
    const db = runtime.database;
    const blobs = runtime.production!.blobs;
    const owner = "owner-broll";
    const now = "2026-12-21T07:00:00.000Z";
    const conv = runtime.service.createConversation(owner, { commandId: "cmd-conv", title: "broll-test" }).conversation;
    const work = createWork(db, now, { ownerId: owner, conversationId: conv.id }, "broll-work");
    const otherWork = createWork(db, now, { ownerId: owner, conversationId: conv.id }, "other-work");
    const scope = { ownerId: owner, conversationId: conv.id };

    // 合成不相关低清测试素材（离线 FFmpeg）
    const frozenCloneFile = path.join(dir, "frozen-clone.mp4");
    const blackBothFile = path.join(dir, "black-head-tail.mp4");
    const midBlackTailFile = path.join(dir, "mid-black-tail.mp4");
    const movingJumpFile = path.join(dir, "moving-jump.mp4");
    const stillSceneFile = path.join(dir, "still-scene.mp4");
    const slowPanFile = path.join(dir, "slow-pan.mp4");
    const nightSceneFile = path.join(dir, "night-scene.mp4");
    const shortHeadroomFile = path.join(dir, "short-headroom.mp4");
    const silentAudioTrackFile = path.join(dir, "silent-audio-track.mp4");
    const narrationFile = path.join(dir, "narration.mp3");

    await Promise.all([
      // 克隆首帧静止 1.6s + 连续运动 6.4s（无硬切）
      synthVideo(
        frozenCloneFile,
        "testsrc2=s=240x136:r=24:d=6.4,tpad=start_duration=1.6:start_mode=clone[v]",
      ),
      // 黑头 1.0s + 正常 5.8s + 黑尾 1.2s
      synthVideo(
        blackBothFile,
        "color=c=black:s=240x136:r=24:d=1.0[a];testsrc2=s=240x136:r=24:d=5.8[b];color=c=black:s=240x136:r=24:d=1.2[c];[a][b][c]concat=n=3:v=1:a=0[v]",
      ),
      // [0, 2.8s] 正常 + [2.8, 4.0s] 尾黑落在 0..4s 窗内 + [4.0, 8.2s] 干净画面
      synthVideo(
        midBlackTailFile,
        "testsrc2=s=240x136:r=24:d=2.8[a];color=c=black:s=240x136:r=24:d=1.2[b];testsrc2=s=240x136:r=24:d=4.4[c];[a][b][c]concat=n=3:v=1:a=0[v]",
      ),
      // 两段均在运动的硬切突跳（无黑帧、无冻结）：1.2s 彩条横移 -> 硬切 -> 6.8s testsrc2
      synthVideo(
        movingJumpFile,
        "smptebars=s=240x136:r=24:d=1.2,scroll=h=0.05:v=0[a];testsrc2=s=240x136:r=24:d=6.8[b];[a][b]concat=n=2:v=1:a=0[v]",
      ),
      // 正常静景（全片稳定构图，无黑帧/硬切）
      synthVideo(
        stillSceneFile,
        "testsrc2=s=240x136:r=24:d=0.05,tpad=stop_duration=8.0:stop_mode=clone,trim=duration=8.0[v]",
      ),
      // 有意慢镜（全片极柔和匀速慢移）
      synthVideo(
        slowPanFile,
        "testsrc2=s=320x180:r=24:d=0.05,tpad=stop_duration=8.0:stop_mode=clone,crop=240:136:x='min(78,t*8)':y=20,trim=duration=8.0[v]",
      ),
      // 暗夜实景（暗底 + 亮灯区域，maxLuma 远高于纯黑）
      synthVideo(
        nightSceneFile,
        "color=c=0x050508:s=240x136:r=24:d=8.0,drawbox=x=100:y=50:w=24:h=24:color=0xe0e0ff:t=fill[v]",
      ),
      // 余量不足（总长 4.2s，黑头 1.0s，请求 4.0s，仅剩 200ms < 400ms）
      synthVideo(
        shortHeadroomFile,
        "color=c=black:s=240x136:r=24:d=1.0[a];testsrc2=s=240x136:r=24:d=3.2[b];[a][b]concat=n=2:v=1:a=0[v]",
      ),
      // 带静音音轨的源片（hasAudio=true，静音轨 ≠ 空镜）
      synthVideo(
        silentAudioTrackFile,
        "color=c=black:s=240x136:r=24:d=1.2[a];testsrc2=s=240x136:r=24:d=6.8[b];[a][b]concat=n=2:v=1:a=0[v];anullsrc=r=16000:cl=mono:d=8.0[a]",
        true,
      ),
      synthAudio(narrationFile, 14),
    ]);

    const regMedia = async (
      file: string,
      title: string,
      kind: "video" | "audio",
      targetWorkId = work.id,
    ): Promise<{
      ref: { kind: "artifact_revision"; artifactId: string; revisionId: string; digest: string };
      blobId: string;
      digest: string;
      revisionId: string;
      artifactId: string;
    }> => {
      const prep = await blobs.prepareFile(file);
      const mimeType = kind === "video" ? "video/mp4" : "audio/mpeg";
      const durationMs = kind === "audio" ? 14_000 : (await probeVideoFile(file)).videoDurationMs;
      const blob = blobs.withRegistration(owner, conv.id, r => r(prep, mimeType, durationMs));
      const artId = newAgentId("art");
      db.prepare(
        `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
         VALUES(?,?,?,?,?,?,NULL,0,?,?,?)`,
      ).run(artId, conv.id, owner, title, kind, targetWorkId, nextSeq(db, "artifacts", conv.id), now, now);
      const rev = insertRevision(
        db,
        now,
        getArtifactRow(db, owner, artId)!,
        null,
        { title, kind, content: { format: "media", blobId: blob.id, mimeType, durationMs } },
        null,
        "user_upload",
      );
      return {
        ref: { kind: "artifact_revision", artifactId: artId, revisionId: rev.id, digest: rev.digest },
        blobId: blob.id,
        digest: blob.digest,
        revisionId: rev.id,
        artifactId: artId,
      };
    };

    const mFrozen = await regMedia(frozenCloneFile, "frozen-clone", "video");
    const mBlackBoth = await regMedia(blackBothFile, "black-head-tail", "video");
    const mMidBlack = await regMedia(midBlackTailFile, "mid-black-tail", "video");
    const mJump = await regMedia(movingJumpFile, "moving-jump", "video");
    const mStill = await regMedia(stillSceneFile, "still-scene", "video");
    const mSlowPan = await regMedia(slowPanFile, "slow-pan", "video");
    const mNight = await regMedia(nightSceneFile, "night-scene", "video");
    const mShort = await regMedia(shortHeadroomFile, "short-headroom", "video");
    const mSilentAudioTrack = await regMedia(silentAudioTrackFile, "silent-audio-track", "video");
    const mOtherWork = await regMedia(blackBothFile, "other-work-clip", "video", otherWork.id);
    const mNarration = await regMedia(narrationFile, "narration", "audio");

    // 1) 正例：克隆冻结头、黑头+黑尾、窗内尾黑、运动间突跳全部自动移入非 0 干净区，且总时长与配音严格不变
    const planPositive = await planMixedCut(
      db,
      blobs,
      scope,
      {
        workId: work.id,
        inputs: [mFrozen.ref, mBlackBoth.ref, mMidBlack.ref, mJump.ref, mNarration.ref],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0 },
          { kind: "video", inputSlot: 1, startMs: 0, durationMs: 4000, originalGain: 0 },
          { kind: "video", inputSlot: 2, startMs: 0, durationMs: 4000, originalGain: 0 },
          { kind: "video", inputSlot: 3, startMs: 0, durationMs: 4000, originalGain: 0 },
        ],
        narration: { inputSlot: 4, timelineStartMs: 0, gain: 1 },
        fps: 24,
        width: 240,
        height: 136,
      },
      { requestText: "自动精剪成完整成片" },
    );

    const posSegs = planPositive.recommendedParameters.segments;
    assert.equal(planPositive.totalDurationMs, 16_000);
    assert.equal(planPositive.narrationStartMs, 0);
    assert.equal(posSegs[0]!.kind, "video");
    assert.equal(posSegs[1]!.kind, "video");
    assert.equal(posSegs[2]!.kind, "video");
    assert.equal(posSegs[3]!.kind, "video");
    assert.ok(posSegs[0]!.startMs >= 1600, `克隆冻结头应跳过 1.6s，实际 ${posSegs[0]!.startMs}`);
    assert.ok(
      posSegs[1]!.startMs >= 1000 && posSegs[1]!.startMs + 4000 <= 6800,
      `黑头+黑尾应落在安全中段，实际 ${posSegs[1]!.startMs}`,
    );
    assert.ok(posSegs[2]!.startMs >= 4000, `窗内尾黑 [2.8,4.0s] 应移至 4s 后干净区，实际 ${posSegs[2]!.startMs}`);
    assert.ok(posSegs[3]!.startMs >= 1200, `运动硬切突跳应跳过 1.2s，实际 ${posSegs[3]!.startMs}`);
    assert.equal(planPositive.brollWindows?.filter(w => w.status === "shifted").length, 4);

    // 2) 弱证据与余量不足：正常静景、有意慢镜、暗夜实景、余量不足一律保守留在 0 起点
    const planConservative = await planMixedCut(
      db,
      blobs,
      scope,
      {
        workId: work.id,
        inputs: [mStill.ref, mSlowPan.ref, mNight.ref, mShort.ref],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0 },
          { kind: "video", inputSlot: 1, startMs: 0, durationMs: 4000, originalGain: 0 },
          { kind: "video", inputSlot: 2, startMs: 0, durationMs: 4000, originalGain: 0 },
          { kind: "video", inputSlot: 3, startMs: 0, durationMs: 4000, originalGain: 0 },
        ],
        fps: 24,
      },
      { requestText: "自动精剪成完整成片" },
    );
    for (let i = 0; i < 4; i++) {
      const seg = planConservative.recommendedParameters.segments[i]!;
      assert.equal(seg.kind, "video");
      assert.equal(seg.startMs, 0, `弱证据/余量不足第 ${i} 段不得无故移动`);
    }
    assert.equal(planConservative.brollWindows?.[3]?.status, "insufficient_headroom");

    // 3) 保护约束：原声、静音音轨源片、已有非 0 选窗、lockCut、pictureSource、跟踪视觉贴片均不误移
    const planGuarded = await planMixedCut(
      db,
      blobs,
      scope,
      {
        workId: work.id,
        inputs: [mBlackBoth.ref, mSilentAudioTrack.ref, mFrozen.ref, mJump.ref],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 1 }, // 原声保护
          { kind: "video", inputSlot: 1, startMs: 0, durationMs: 4000, originalGain: 0 }, // 静音音轨 ≠ 空镜
          { kind: "video", inputSlot: 2, startMs: 300, durationMs: 4000, originalGain: 0 }, // 已有非 0 选窗
          { kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0, lockCut: true }, // lockCut
          {
            kind: "video",
            inputSlot: 2,
            startMs: 0,
            durationMs: 4000,
            originalGain: 0,
            pictureSource: { inputSlot: 0, startMs: 0 },
          }, // pictureSource 补丁
          { kind: "video", inputSlot: 3, startMs: 0, durationMs: 4000, originalGain: 0 }, // 20s..24s 覆盖跟踪贴片
        ],
        visualPatches: [
          {
            kind: "blur_mask",
            startMs: 20_500,
            endMs: 23_000,
            trackRegion: true,
            keyframes: [{ timeMs: 20_500, x: 0.2, y: 0.2, width: 0.2, height: 0.2 }],
          },
        ],
        fps: 24,
      },
      { requestText: "自动精剪成完整成片" },
    );
    const guardedStarts = planGuarded.recommendedParameters.segments.map(s => (s.kind === "video" ? s.startMs : -1));
    assert.deepEqual(guardedStarts, [0, 0, 300, 0, 0, 0]);
    assert.equal(planGuarded.brollWindows?.find(w => w.segmentIndex === 5)?.status, "preserved_constraint");

    // 4) 显式用户切点 / 仅检查 / 原样拼接 / 保留片头：planMixedCut 与 refineMixedConcatForRender 均不改动
    for (const guardText of [
      "第 1 段从 0.0 秒裁到 4.0 秒",
      "仅检查这段空镜有没有黑屏",
      "保留片头不要跳过，自动精剪",
      "把这两段按顺序直接拼接",
    ]) {
      const guardedPlan = await planMixedCut(
        db,
        blobs,
        scope,
        {
          workId: work.id,
          inputs: [mBlackBoth.ref],
          segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0 }],
          fps: 24,
        },
        { requestText: guardText },
      );
      assert.equal(
        guardedPlan.recommendedParameters.segments[0]!.kind === "video"
          ? guardedPlan.recommendedParameters.segments[0]!.startMs
          : -1,
        0,
        `约束文案“${guardText}”下不得移动入点`,
      );
    }

    // 5) 作品记忆约束：lockCut / 已审点 / 对白核验记录均受保护
    db.prepare(
      `INSERT INTO director_work_memory(work_id, owner_id, conversation_id, revision, memory_json, updated_at)
       VALUES (?, ?, ?, 1, ?, ?)`,
    ).run(
      work.id,
      owner,
      conv.id,
      JSON.stringify({
        characters: [],
        dialogues: [],
        shots: [],
        constraints: [],
        referenceSamples: [],
        shotDecisions: [
          {
            shotLabel: "shot-locked",
            receiptId: "rcpt-1",
            artifactId: mFrozen.artifactId,
            revisionId: mFrozen.revisionId,
            blobId: mFrozen.blobId,
            digest: mFrozen.digest,
            checkedTimesMs: [200, 1800],
            verdict: "selected",
            rationale: "人工已审片头 200ms",
            visualVerified: true,
          },
        ],
        evidenceReceipts: [
          {
            receiptId: "rcpt-2",
            artifactId: mJump.artifactId,
            revisionId: mJump.revisionId,
            blobId: mJump.blobId,
            blobDigest: mJump.digest,
            mediaKind: "video",
            sampledTimesMs: [500, 2000],
            frameDigests: ["d1", "d2"],
            visualSentToModel: true,
            transcriptExposed: false,
            dialogueStatus: "verified_match",
            referenceDigests: [],
            scriptDigest: null,
            inspectedAt: now,
          },
        ],
      }),
      now,
    );

    const planWithMemory = await planMixedCut(
      db,
      blobs,
      scope,
      {
        workId: work.id,
        inputs: [mFrozen.ref, mJump.ref, mBlackBoth.ref],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0 },
          { kind: "video", inputSlot: 1, startMs: 0, durationMs: 4000, originalGain: 0 },
          { kind: "video", inputSlot: 2, startMs: 0, durationMs: 4000, originalGain: 0 },
        ],
        fps: 24,
      },
      { requestText: "自动精剪成完整成片" },
    );
    const memSegs = planWithMemory.recommendedParameters.segments;
    assert.equal(memSegs[0]!.kind === "video" ? memSegs[0]!.startMs : -1, 0, "已审点 200ms 必须保留");
    assert.equal(memSegs[1]!.kind === "video" ? memSegs[1]!.startMs : -1, 0, "对白核验镜头不得误移");
    assert.ok(memSegs[2]!.kind === "video" && memSegs[2]!.startMs >= 1000, "未受限空镜仍正常移开黑头");

    // 6) 未授权跨作品空镜仍被拒绝；取消信号直接向上传播（绝不 catch 伪装无瑕）
    await assert.rejects(
      () =>
        planMixedCut(
          db,
          blobs,
          scope,
          {
            workId: work.id,
            inputs: [mOtherWork.ref],
            segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0 }],
            fps: 24,
          },
          { requestText: "自动精剪成完整成片" },
        ),
      /TARGET_SCOPE_MISMATCH|跨作品/,
    );
    const abortCtrl = new AbortController();
    abortCtrl.abort();
    await assert.rejects(
      () =>
        planMixedCut(
          db,
          blobs,
          scope,
          {
            workId: work.id,
            inputs: [mMidBlack.ref],
            segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0 }],
            fps: 24,
          },
          { requestText: "自动精剪成完整成片", signal: abortCtrl.signal },
        ),
      (err: unknown) => err instanceof Error && (err.name === "AbortError" || /abort|取消/i.test(err.message)),
    );

    // 7) 自动精剪入口 refineMixedConcatForRender（无旁白空镜 + parent 补丁保护 + 真实 Pi/render_project 幂等渲染衔接）
    const renderInput: ToolRenderProject = {
      workId: work.id,
      title: "auto-broll-cut",
      scope: "auto polish broll",
      purpose: "draft",
      inputSources: [mBlackBoth.ref],
      reviewInputs: [],
      operations: [
        {
          operationId: "op-broll-cut",
          outputSlot: "final",
          inputs: [mBlackBoth.ref],
          parameters: {
            assembly: "mixed_concat",
            format: "mp4",
            width: 640,
            height: 360,
            fps: 24,
            segmentIds: ["shot-1"],
            segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0 }],
          },
          target: {
            group: { mode: "create", key: "g-auto", title: "成片", nextIntent: null },
            item: { mode: "create", key: "i-auto", label: "自动混剪", role: "video", required: false },
          },
        },
      ],
    };
    const untouchedParent = await refineMixedConcatForRender(db, blobs, scope, renderInput, new Map(), {
      requestText: "自动精剪成完整成片",
      parent: "rev-parent",
    });
    assert.equal(untouchedParent, renderInput, "局部 patch/recut（含 parent）不得改写");

    const untouchedPlain = await refineMixedConcatForRender(db, blobs, scope, renderInput, new Map(), {
      requestText: "把素材按顺序直接拼接",
    });
    assert.equal(untouchedPlain, renderInput, "普通拼接不得改写");

    const refinedAuto = await refineMixedConcatForRender(db, blobs, scope, renderInput, new Map(), {
      requestText: "自动精剪成完整成片",
    });
    const refinedSeg0 = refinedAuto.operations[0]!.parameters.assembly === "mixed_concat"
      ? refinedAuto.operations[0]!.parameters.segments[0]!
      : null;
    assert.ok(refinedSeg0 && refinedSeg0.kind === "video" && refinedSeg0.startMs >= 1000);

    // 通过真实 BusinessTools.planMixedCut -> renderProject -> LocalRenderPort 端到端衔接验证幂等与真实 MP4 输出
    const messageId = newAgentId("msg");
    const requestId = newAgentId("req");
    insertMessage(db, now, {
      id: messageId,
      ownerId: owner,
      conversationId: conv.id,
      requestId,
      role: "user",
      kind: "chat",
      state: "completed",
      text: "把空镜自动精剪成完整成片",
      target: null,
      references: emptyReferences(),
      createdSeq: nextSeq(db, "messages", conv.id),
    });
    insertQueuedRequest(db, now, {
      id: requestId,
      ownerId: owner,
      conversationId: conv.id,
      commandId: newAgentId("cmd"),
      messageId,
      text: "把空镜自动精剪成完整成片",
      target: null,
      skillId: null,
      modelId: null,
      queueSeq: nextQueueSeq(db, conv.id),
    });
    db.prepare("UPDATE requests SET state='running', execution_epoch=1 WHERE id=?").run(requestId);
    const reqCtx = {
      actorId: owner,
      conversationId: conv.id,
      requestId,
      executionEpoch: 1,
      target: null,
      actionSourceMessageId: messageId,
      toolCallId: newAgentId("call"),
    } as unknown as RequestContext;
    const tools = new BusinessTools(
      db,
      () => now,
      () => ({ [MIXED_CATALOG_KEY]: mixedRenderCatalogEntry() }),
      undefined,
      blobs,
      undefined,
      runtime.production!,
    );
    const piPlan = await tools.planMixedCut(reqCtx, {
      workId: work.id,
      inputs: [mBlackBoth.ref],
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0 }],
      fps: 24,
      width: 640,
      height: 360,
    });
    const plannedStartMs = piPlan.recommendedParameters.segments[0]!.kind === "video"
      ? piPlan.recommendedParameters.segments[0]!.startMs
      : -1;
    assert.ok(plannedStartMs >= 1000 && plannedStartMs + 4000 <= 6800);

    const receipt = await tools.renderProject(reqCtx, {
      workId: work.id,
      title: "pi-broll-final",
      scope: "render planned broll",
      purpose: "draft",
      inputSources: piPlan.recommendedInputs.filter(ref => ref.kind === "artifact_revision"),
      reviewInputs: [],
      operations: [
        {
          operationId: "render-broll-planned",
          outputSlot: "final",
          inputs: piPlan.recommendedInputs,
          parameters: {
            ...piPlan.recommendedParameters,
            segmentIds: piPlan.recommendedParameters.segmentIds as [string, ...string[]],
          },
          target: {
            group: { mode: "create", key: "g-pi-broll", title: "成片", nextIntent: null },
            item: { mode: "create", key: "i-pi-broll", label: "空镜精剪", role: "video", required: false },
          },
        },
      ],
    });
    const frozen = snapshotFor(db, db.prepare("SELECT * FROM production_runs WHERE id=?").get(receipt.run.id) as never);
    const frozenParams = frozen.spec.operations[0]!.parameters as Extract<RenderParameters, { assembly: "mixed_concat" }>;
    assert.equal(
      frozenParams.segments[0]!.kind === "video" ? frozenParams.segments[0]!.startMs : -1,
      plannedStartMs,
      "plan_mixed_cut -> render_project 必须严格幂等不重复修",
    );

    await runtime.worker!.pollOnce();
    const runAfter = db.prepare("SELECT state FROM production_runs WHERE id=?").get(receipt.run.id) as { state: string };
    assert.equal(runAfter.state, "succeeded");
    const opRow = db.prepare("SELECT output_blob_id FROM production_operations WHERE run_id=?").get(receipt.run.id) as {
      output_blob_id: string;
    };
    const outBlob = blobs.get(owner, opRow.output_blob_id);
    const outProbe = await probeVideoFile(blobs.filePath(outBlob.digest));
    assert.ok(Math.abs(outProbe.videoDurationMs - 4000) <= 250, `真实渲染输出时长应接近 4000ms，实际 ${outProbe.videoDurationMs}`);

    // 8) ③ 复用已验证 probes：含原声镜头 + 省略 originalGain 的原生静音空镜 -> 原声保留不动，静音空镜正常滑窗避黑
    const mixedWithOrigProbes = new Map<string, import("../src/server/agent/artifact-store.js").RenderFileProbe>([
      [mSilentAudioTrack.blobId, { ok: true, kind: "video", durationMs: 8000, videoDurationMs: 8000, hasAudio: true, width: 320, height: 180 }],
      [mBlackBoth.blobId, { ok: true, kind: "video", durationMs: 8000, videoDurationMs: 8000, hasAudio: false, width: 320, height: 180 }],
    ]);
    const mixedWithOrigInput: ToolRenderProject = {
      workId: work.id,
      title: "orig-plus-omitted-silent-broll",
      scope: "有原声配省略 originalGain 的静音空镜",
      purpose: "draft",
      inputSources: [mSilentAudioTrack.ref, mBlackBoth.ref],
      reviewInputs: [],
      operations: [{
        operationId: "op-mixed-orig",
        outputSlot: "final",
        inputs: [mSilentAudioTrack.ref, mBlackBoth.ref],
        parameters: {
          assembly: "mixed_concat", format: "mp4", width: 640, height: 360, fps: 24,
          segmentIds: ["voiced", "broll-omitted-gain"],
          segments: [
            { kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 1 },
            { kind: "video", inputSlot: 1, startMs: 0, durationMs: 4000 },
          ],
        },
        target: {
          group: { mode: "create", key: "g-orig-broll", title: "成片", nextIntent: null },
          item: { mode: "create", key: "i-orig-broll", label: "有原声+静音空镜", role: "video", required: false },
        },
      }],
    };
    const refinedOrigBroll = await refineMixedConcatForRender(db, blobs, scope, mixedWithOrigInput, mixedWithOrigProbes, {
      requestText: "自动精剪成完整成片",
    });
    const refinedSegs = (refinedOrigBroll.operations[0]!.parameters as Extract<RenderParameters, { assembly: "mixed_concat" }>).segments;
    assert.equal(refinedSegs[0]!.kind === "video" ? refinedSegs[0]!.startMs : -1, 0, "有原声段保持 0 起点不误移");
    assert.ok(refinedSegs[1]!.kind === "video" && refinedSegs[1]!.startMs >= 1000, "省略 originalGain 的已证实无音轨空镜必须正常滑窗避黑");
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("F2 scan timeout isolation: internal TimeoutError/AbortError(cause=TimeoutError) degrades without caching; external abort & other errors throw", async () => {
  const mkTimeoutErr = () => {
    const err = new Error("本机媒体处理超时（超过 120000ms）。");
    err.name = "TimeoutError";
    return err;
  };
  const mkWrappedSpawnTimeoutErr = () => {
    const err = new Error("The operation was aborted", { cause: mkTimeoutErr() });
    err.name = "AbortError";
    return err;
  };
  const mkPlainAbortErr = () => {
    const err = new Error("The operation was aborted");
    err.name = "AbortError";
    return err;
  };

  assert.equal(isInternalMediaScanTimeoutError(mkTimeoutErr()), true);
  assert.equal(isInternalMediaScanTimeoutError(mkWrappedSpawnTimeoutErr()), true);
  assert.equal(isInternalMediaScanTimeoutError(mkPlainAbortErr()), false);
  assert.equal(isInternalMediaScanTimeoutError(new Error("spawn ffmpeg ENOENT")), false);

  // 外部取消时即使 reason 是 TimeoutError 也必须按外部取消上抛，绝不误判为内部超时
  const extAbort = new AbortController();
  extAbort.abort(mkTimeoutErr());
  assert.equal(isInternalMediaScanTimeoutError(mkTimeoutErr(), extAbort.signal), false);

  const media = { filePath: "/nonexistent/fake.mp4", digest: "f2-timeout-isolation-digest-1", durationMs: 8000 };
  let calls = 0;

  // 1) 直接 TimeoutError -> unavailable、chooseSilentBrollStartMs 保原切点且不缓存
  const p1 = await scanSilentBrollVisualProfile(media, {
    decodeFrames: async () => {
      calls++;
      throw mkTimeoutErr();
    },
  });
  assert.equal(p1.evidenceStatus, "unavailable");
  assert.equal(p1.scannedEndMs, 0);
  assert.match(p1.unavailableReason ?? "", /超时/);
  assert.equal(
    chooseSilentBrollStartMs({ sourceDurationMs: 8000, requestedDurationMs: 4000, profile: p1 }),
    null,
    "unavailable 画像必须保原切点",
  );

  // 2) Node spawn AbortError(cause=TimeoutError) -> unavailable 且仍未被缓存（calls 递增）
  const p2 = await scanSilentBrollVisualProfile(media, {
    decodeFrames: async () => {
      calls++;
      throw mkWrappedSpawnTimeoutErr();
    },
  });
  assert.equal(p2.evidenceStatus, "unavailable");
  assert.equal(calls, 2, "内部超时结果绝不可写入缓存");
  assert.equal(
    chooseSilentBrollStartMs({ sourceDurationMs: 8000, requestedDurationMs: 4000, profile: p2 }),
    null,
  );

  // 3) 外部取消必须抛出
  await assert.rejects(
    () =>
      scanSilentBrollVisualProfile(media, {
        signal: extAbort.signal,
        decodeFrames: async () => {
          throw mkTimeoutErr();
        },
      }),
    (err: unknown) => err instanceof Error && err.name === "TimeoutError",
  );

  // 4) 非超时普通异常与无 TimeoutError cause 的 AbortError 绝不吞没
  await assert.rejects(
    () =>
      scanSilentBrollVisualProfile(media, {
        decodeFrames: async () => {
          throw new Error("spawn ffmpeg ENOENT");
        },
      }),
    /ENOENT/,
  );
  await assert.rejects(
    () =>
      scanSilentBrollVisualProfile(media, {
        decodeFrames: async () => {
          throw mkPlainAbortErr();
        },
      }),
    (err: unknown) => err instanceof Error && err.name === "AbortError",
  );

  // 5) 恢复后可正常解码并命中有效画像
  const cleanFrames: DecodedScanFrame[] = [];
  for (let t = 0; t < 8000; t += 200) cleanFrames.push(makeMovingFrame(t, t / 200));
  const pOk = await scanSilentBrollVisualProfile(media, {
    decodeFrames: async () => {
      calls++;
      return cleanFrames;
    },
  });
  assert.equal(pOk.evidenceStatus, "available");
  assert.equal(calls, 3);
});
