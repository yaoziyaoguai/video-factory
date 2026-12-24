import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { RenderParameters, ToolRenderProject } from "../src/shared/agent/generated/contracts.js";
import { getArtifactRow, insertRevision, MIXED_CATALOG_KEY, type RenderFileProbe } from "../src/server/agent/artifact-store.js";
import { openAgentDatabase } from "../src/server/agent/db.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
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
import { emptyExplicitCutConstraints } from "../src/server/agent/cut-point-constraints.js";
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

  // 3b) 半开源窗 [startMs, endMs) 边界（与 isTimeInDeclaredDecisionWindow 一致）：尾帧绝不能冒充窗内已看/已审点，也绝不能被原窗右端误锁
  assert.equal(
    chooseSilentBrollStartMs({
      sourceDurationMs: 8000,
      requestedDurationMs: 4000,
      profile: headBlackProfile,
      rejectedRanges: [{ startMs: 5200, endMs: 8000 }],
      inspectedTimesMs: [5200],
    }),
    null,
    "仅在候选窗右端 t=5200ms 有抽帧时，不可冒充半开窗 [1200, 5200) 内已看帧",
  );
  const inspectedInsideHalfOpen = chooseSilentBrollStartMs({
    sourceDurationMs: 8000,
    requestedDurationMs: 4000,
    profile: headBlackProfile,
    rejectedRanges: [{ startMs: 5200, endMs: 8000 }],
    inspectedTimesMs: [1200, 5199],
  });
  assert.ok(inspectedInsideHalfOpen && inspectedInsideHalfOpen.startMs === 1200, "严格落在 [1200, 5200) 内的抽帧应允许移窗");

  const tailBlackFrames: DecodedScanFrame[] = [];
  for (let t = 0; t < 8000; t += 200) {
    tailBlackFrames.push(t >= 6800 ? makeSolidFrame(t, 0, 0, 0) : makeMovingFrame(t, t / 200));
  }
  const tailBlackProfile = analyzeSilentBrollFrames(tailBlackFrames, 8000);
  assert.equal(
    chooseSilentBrollStartMs({
      sourceDurationMs: 8000,
      requestedDurationMs: 4000,
      currentStartMs: 4000,
      profile: tailBlackProfile,
      rejectedRanges: [{ startMs: 4000, endMs: 8000 }],
      requiredCheckedTimesMs: [4000],
    }),
    null,
    "排除 [4000, 8000) 后仅剩 [0, 4000)，原窗已审点 4000ms 位于半开窗右边界外，绝不可冒充窗内已保留",
  );
  const tailLegalContrast = chooseSilentBrollStartMs({
    sourceDurationMs: 8000,
    requestedDurationMs: 4000,
    currentStartMs: 4000,
    profile: tailBlackProfile,
    rejectedRanges: [{ startMs: 4001, endMs: 8000 }],
    requiredCheckedTimesMs: [4000],
  });
  assert.ok(
    tailLegalContrast && tailLegalContrast.startMs === 1,
    "排除 [4001, 8000) 时 [1, 4001) 严格包含已审点 4000ms 且不重叠淘汰窗，作为合法对照应允许滑窗到 1ms",
  );

  const longHeadBlackFrames: DecodedScanFrame[] = [];
  for (let t = 0; t < 9000; t += 200) {
    longHeadBlackFrames.push(t < 4200 ? makeSolidFrame(t, 0, 0, 0) : makeMovingFrame(t, t / 200));
  }
  const longHeadBlackProfile = analyzeSilentBrollFrames(longHeadBlackFrames, 9000);
  const tailNotLocked = chooseSilentBrollStartMs({
    sourceDurationMs: 9000,
    requestedDurationMs: 4000,
    currentStartMs: 0,
    profile: longHeadBlackProfile,
    requiredCheckedTimesMs: [4000],
  });
  assert.ok(tailNotLocked && tailNotLocked.startMs >= 4200, "原窗 [0, 4000) 右边界尾帧 4000ms 不属于原窗内，不得被误锁阻断滑向干净后段");
  assert.equal(
    chooseSilentBrollStartMs({
      sourceDurationMs: 9000,
      requestedDurationMs: 4000,
      currentStartMs: 0,
      profile: longHeadBlackProfile,
      requiredCheckedTimesMs: [3999],
    }),
    null,
    "严格位于原窗 [0, 4000) 内的 3999ms 仍须锁定，禁止滑窗丢失",
  );

  // 3c) A11 单点视觉授权（points）绝不可当作连续区间或全片放行移窗；合法 ranges / 无视觉收据仍正常移窗
  assert.equal(
    chooseSilentBrollStartMs({
      sourceDurationMs: 8000,
      requestedDurationMs: 4000,
      profile: headBlackProfile,
      inspectedTimesMs: [1500],
      hasPointOnlyVisualAuth: true,
    }),
    null,
    "单点视觉授权 [1500] 绝不可把包络当连续区间自动移窗",
  );
  assert.equal(
    chooseSilentBrollStartMs({
      sourceDurationMs: 8000,
      requestedDurationMs: 4000,
      profile: headBlackProfile,
      inspectedTimesMs: [1000, 5000],
      hasPointOnlyVisualAuth: true,
    }),
    null,
    "双单点视觉授权 [1000, 5000] 包络再宽也无可证明连续覆盖，必须保留原切点",
  );
  const legalRangeShift = chooseSilentBrollStartMs({
    sourceDurationMs: 8000,
    requestedDurationMs: 4000,
    profile: headBlackProfile,
    inspectedTimesMs: [1500, 4500],
    restrictedAuthRangesMs: [{ startMs: 1200, endMs: 5200 }],
    hasPointOnlyVisualAuth: false,
  });
  assert.ok(legalRangeShift && legalRangeShift.startMs === 1200, "合法连续区间授权 [1200, 5200] 应允许移入该区间");
  assert.equal(
    chooseSilentBrollStartMs({
      sourceDurationMs: 8000,
      requestedDurationMs: 4000,
      profile: headBlackProfile,
      inspectedTimesMs: [1500, 4500],
      restrictedAuthRangesMs: [{ startMs: 1200, endMs: 3500 }],
      hasPointOnlyVisualAuth: false,
    }),
    null,
    "连续授权区间短于请求时长时不可越界移窗",
  );

  // 4) 共用门禁：结构化冻结 cutConstraints.forbidsAutoWindow 严格控制自动精修
  assert.equal(
    wantsNarratedAutoPolish("帮我检查并自动精剪成完整成片", { forbidsAutoWindow: true }),
    false,
    "冻结 forbidsAutoWindow=true 必须直接阻断自动精修",
  );
  assert.equal(
    wantsNarratedAutoPolish("保留片头不要跳过，自动精剪成完整成片", { forbidsAutoWindow: false }),
    true,
    "冻结 forbidsAutoWindow=false 时允许自动精修",
  );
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

    // 4) 结构化显式切点锁 / forbidsAutoWindow：planMixedCut 与 refineMixedConcatForRender 均不改动入点
    for (const [label, cutConstraints] of [
      ["lockAllSegments=true", { lockAllSegments: true, hasExplicitCutPoints: true, shotLocks: [], lockedShotIndices: [], forbidsAutoWindow: false, unscopedSourceRangesMs: [], timelineLockedRangesMs: [], invalidCutSpecs: [] }],
      ["forbidsAutoWindow=true", { lockAllSegments: false, hasExplicitCutPoints: false, shotLocks: [], lockedShotIndices: [], forbidsAutoWindow: true, unscopedSourceRangesMs: [], timelineLockedRangesMs: [], invalidCutSpecs: [] }],
      ["lockedShotIndices=[1]", { lockAllSegments: false, hasExplicitCutPoints: true, shotLocks: [], lockedShotIndices: [1], forbidsAutoWindow: false, unscopedSourceRangesMs: [], timelineLockedRangesMs: [], invalidCutSpecs: [] }],
    ] as const) {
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
        { cutConstraints: { ...cutConstraints, shotLocks: [], lockedShotIndices: [...cutConstraints.lockedShotIndices], unscopedSourceRangesMs: [], timelineLockedRangesMs: [], invalidCutSpecs: [] } },
      );
      assert.equal(
        guardedPlan.recommendedParameters.segments[0]!.kind === "video"
          ? guardedPlan.recommendedParameters.segments[0]!.startMs
          : -1,
        0,
        `结构化约束 ${label} 下不得移动入点`,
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

    // 5b) 半开淘汰窗 rejected={startMs:4000} 与等价有界 rejected={startMs:4000,endMs:8000} 选窗一致；
    //     非选镜用途收据（reference / qc_review / cutaway）不得污染主镜选窗
    const origMemoryRow = db.prepare("SELECT memory_json FROM director_work_memory WHERE work_id = ?").get(work.id) as { memory_json: string };
    const planBlackBothWithMemory = async (memoryPayload: Record<string, unknown>) => {
      db.prepare("UPDATE director_work_memory SET memory_json = ? WHERE work_id = ?").run(JSON.stringify(memoryPayload), work.id);
      const res = await planMixedCut(
        db,
        blobs,
        scope,
        {
          workId: work.id,
          inputs: [mBlackBoth.ref],
          segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0 }],
          fps: 24,
        },
        { requestText: "自动精剪成完整成片" },
      );
      const seg0 = res.recommendedParameters.segments[0]!;
      return seg0.kind === "video" ? seg0.startMs : -1;
    };
    const baseEmptyMem = {
      characters: [],
      dialogues: [],
      shots: [],
      constraints: [],
      referenceSamples: [],
      shotDecisions: [],
      evidenceReceipts: [],
    };
    try {
      const startFree = await planBlackBothWithMemory(baseEmptyMem);
      assert.ok(startFree >= 1000, `无约束应移开黑头，实际 ${startFree}`);

      const startOnlyRej = await planBlackBothWithMemory({
        ...baseEmptyMem,
        shotDecisions: [{
          shotLabel: "rej-half-open",
          receiptId: "rcpt-rej-1",
          artifactId: mBlackBoth.artifactId,
          revisionId: mBlackBoth.revisionId,
          blobId: mBlackBoth.blobId,
          digest: mBlackBoth.digest,
          startMs: 4000,
          verdict: "rejected",
          rationale: "4秒起画面淘汰",
          visualVerified: true,
        }],
      });
      const boundedRej = await planBlackBothWithMemory({
        ...baseEmptyMem,
        shotDecisions: [{
          shotLabel: "rej-bounded",
          receiptId: "rcpt-rej-2",
          artifactId: mBlackBoth.artifactId,
          revisionId: mBlackBoth.revisionId,
          blobId: mBlackBoth.blobId,
          digest: mBlackBoth.digest,
          startMs: 4000,
          endMs: 8000,
          verdict: "rejected",
          rationale: "4-8秒画面淘汰",
          visualVerified: true,
        }],
      });
      assert.equal(boundedRej, 0, "有界淘汰 [4000,8000) 应保留 [0,4000)");
      assert.equal(startOnlyRej, boundedRej, "半开淘汰 {startMs:4000} 必须与 {startMs:4000,endMs:8000} 一致保留 [0,4000)");

      const startWithNonSelectionReceipts = await planBlackBothWithMemory({
        ...baseEmptyMem,
        evidenceReceipts: [
          {
            receiptId: "rcpt-ref-only",
            usage: "reference",
            artifactId: mBlackBoth.artifactId,
            revisionId: mBlackBoth.revisionId,
            blobId: mBlackBoth.blobId,
            blobDigest: mBlackBoth.digest,
            mediaKind: "video",
            frames: [{ timeMs: 200, frameDigest: "f-ref", sentAt: now }],
            visualSentToModel: true,
            visualAuthMode: "ranges",
            authorizedRangesMs: [{ startMs: 0, endMs: 2000 }],
            transcriptExposed: false,
            dialogueStatus: "verified_match",
            referenceDigests: [],
            scriptDigest: null,
            inspectedAt: now,
          },
          {
            receiptId: "rcpt-qc-only",
            usage: "qc_review",
            artifactId: mBlackBoth.artifactId,
            revisionId: mBlackBoth.revisionId,
            blobId: mBlackBoth.blobId,
            blobDigest: mBlackBoth.digest,
            mediaKind: "video",
            frames: [{ timeMs: 300, frameDigest: "f-qc", sentAt: now }],
            visualSentToModel: true,
            visualAuthMode: "ranges",
            authorizedRangesMs: [{ startMs: 0, endMs: 2000 }],
            transcriptExposed: false,
            dialogueStatus: "verified_match",
            referenceDigests: [],
            scriptDigest: null,
            inspectedAt: now,
          },
          {
            receiptId: "rcpt-cutaway-only",
            usage: "cutaway",
            artifactId: mBlackBoth.artifactId,
            revisionId: mBlackBoth.revisionId,
            blobId: mBlackBoth.blobId,
            blobDigest: mBlackBoth.digest,
            mediaKind: "video",
            frames: [{ timeMs: 400, frameDigest: "f-cut", sentAt: now }],
            visualSentToModel: true,
            visualAuthMode: "ranges",
            authorizedRangesMs: [{ startMs: 0, endMs: 2000 }],
            transcriptExposed: false,
            dialogueStatus: "verified_match",
            referenceDigests: [],
            scriptDigest: null,
            inspectedAt: now,
          },
        ],
      });
      assert.equal(startWithNonSelectionReceipts, startFree, "reference/qc_review/非主镜 cutaway 收据不得干扰主镜滑窗选点");

      // A11 真实空镜对照：单点/双单点 points 收据禁止移窗，合法 ranges / full 收据允许移窗
      const startWithSinglePoint = await planBlackBothWithMemory({
        ...baseEmptyMem,
        evidenceReceipts: [{
          receiptId: "rcpt-point-1",
          usage: "visual_read",
          artifactId: mBlackBoth.artifactId,
          revisionId: mBlackBoth.revisionId,
          blobId: mBlackBoth.blobId,
          blobDigest: mBlackBoth.digest,
          mediaKind: "video",
          frames: [{ timeMs: 1500, frameDigest: "f-pt-1", sentAt: now }],
          visualSentToModel: true,
          visualAuthMode: "points",
          authorizedTimesMs: [1500],
          transcriptExposed: false,
          dialogueStatus: "no_speech",
          referenceDigests: [],
          scriptDigest: null,
          inspectedAt: now,
        }],
      });
      assert.equal(startWithSinglePoint, 0, "单点视觉授权收据不得触发无声空镜自动移窗");

      const startWithDualPoints = await planBlackBothWithMemory({
        ...baseEmptyMem,
        evidenceReceipts: [{
          receiptId: "rcpt-point-2",
          usage: "visual_read",
          artifactId: mBlackBoth.artifactId,
          revisionId: mBlackBoth.revisionId,
          blobId: mBlackBoth.blobId,
          blobDigest: mBlackBoth.digest,
          mediaKind: "video",
          frames: [
            { timeMs: 1000, frameDigest: "f-pt-a", sentAt: now },
            { timeMs: 5000, frameDigest: "f-pt-b", sentAt: now },
          ],
          visualSentToModel: true,
          visualAuthMode: "points",
          authorizedTimesMs: [1000, 5000],
          transcriptExposed: false,
          dialogueStatus: "no_speech",
          referenceDigests: [],
          scriptDigest: null,
          inspectedAt: now,
        }],
      });
      assert.equal(startWithDualPoints, 0, "双单点视觉授权收据绝不可凭包络滑入未授权区间");

      const startWithLegalRange = await planBlackBothWithMemory({
        ...baseEmptyMem,
        evidenceReceipts: [{
          receiptId: "rcpt-range-legal",
          usage: "visual_read",
          artifactId: mBlackBoth.artifactId,
          revisionId: mBlackBoth.revisionId,
          blobId: mBlackBoth.blobId,
          blobDigest: mBlackBoth.digest,
          mediaKind: "video",
          frames: [
            { timeMs: 1500, frameDigest: "f-rng-1", sentAt: now },
            { timeMs: 4500, frameDigest: "f-rng-2", sentAt: now },
          ],
          visualSentToModel: true,
          visualAuthMode: "ranges",
          authorizedRangesMs: [{ startMs: 1200, endMs: 5200 }],
          transcriptExposed: false,
          dialogueStatus: "no_speech",
          referenceDigests: [],
          scriptDigest: null,
          inspectedAt: now,
        }],
      });
      assert.equal(startWithLegalRange, 1200, "合法连续区间视觉授权 [1200, 5200] 应允许避黑滑窗");
    } finally {
      db.prepare("UPDATE director_work_memory SET memory_json = ? WHERE work_id = ?").run(origMemoryRow.memory_json, work.id);
    }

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
      cutConstraints: { ...emptyExplicitCutConstraints(), forbidsAutoWindow: true },
    });
    assert.equal(untouchedPlain, renderInput, "结构化 forbidsAutoWindow=true 不得改写");

    const refinedAuto = await refineMixedConcatForRender(db, blobs, scope, renderInput, new Map(), {
      requestText: "自动精剪成完整成片",
    });
    const refinedSeg0 = refinedAuto.operations[0]!.parameters.assembly === "mixed_concat"
      ? refinedAuto.operations[0]!.parameters.segments[0]!
      : null;
    assert.ok(refinedSeg0 && refinedSeg0.kind === "video" && refinedSeg0.startMs === 0, "直接提交保留明确的零入点");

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

    // 阶段 1B：默认 allow_bound_model 下多视频作品渲染前先通过 inspectShotCandidates 看实帧取得物理选镜收据
    const inspected = await tools.inspectShotCandidates(reqCtx, {
      workId: work.id,
      candidates: [mBlackBoth.ref],
      includeVisualFrames: true,
    });
    assert.ok(inspected.blocks.some(b => b.type === "image"), "应成功抽取并留存真实物理核验帧");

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
    assert.ok(refinedSegs[1]!.kind === "video" && refinedSegs[1]!.startMs === 0);
    const suggestion = await planMixedCut(db, blobs, scope, { workId: mixedWithOrigInput.workId, inputs: mixedWithOrigInput.operations[0]!.inputs, segments: refinedSegs });
    const suggestedTail = suggestion.recommendedParameters.segments[1]!;
    assert.ok(suggestedTail.kind === "video" && suggestedTail.startMs >= 1000, "省略 originalGain 的已证实无音轨空镜必须正常滑窗避黑");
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

test("A11 point-only visual auth: 首剪/重复/冷读单点保原切点，合法区间/全片/无视觉收据正常移窗，用户锁点不受损", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "agent-a11-broll-point-auth-"));
  const dbPath = path.join(dir, "agent.db");
  const blobDir = path.join(dir, "blobs");
  const now = "2026-12-22T12:30:00.000Z";
  const ownerId = "owner-a11-broll";
  const convId = "conv-a11-broll";
  let db = openAgentDatabase(dbPath);
  try {
    db.prepare(
      `INSERT INTO conversations(id, owner_id, title, created_seq, pi_session_id, created_at, updated_at)
       VALUES (?, ?, 'A11单点视觉授权移窗', 1, 'pi-a11-broll', ?, ?)`,
    ).run(convId, ownerId, now, now);
    const work = createWork(db, now, { ownerId, conversationId: convId }, "A11空镜作品");
    const blobs = new ProductionBlobs(db, blobDir, () => now);
    const clip = path.join(dir, "broll.mp4");
    await synthVideo(clip, "color=c=black:s=320x180:r=24:d=1[a];testsrc2=s=320x180:r=24:d=7[b];[a][b]concat=n=2:v=1:a=0[v]");
    const saved = blobs.persist(ownerId, convId, await readFile(clip), "video/mp4", 8000);
    const artId = newAgentId("art");
    db.prepare(
      `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
       VALUES (?, ?, ?, '无声空镜', 'video', ?, NULL, 0, ?, ?, ?)`,
    ).run(artId, convId, ownerId, work.id, nextSeq(db, "artifacts", convId), now, now);
    const rev = insertRevision(
      db,
      now,
      getArtifactRow(db, ownerId, artId)!,
      null,
      { title: "无声空镜", kind: "video", content: { format: "media", blobId: saved.id, mimeType: "video/mp4", durationMs: 8000 } },
      null,
      "user_upload",
    );
    const revId = rev.id;
    const ref = { kind: "artifact_revision" as const, artifactId: artId, revisionId: revId, digest: rev.digest };
    const probes = new Map<string, RenderFileProbe>([
      [saved.id, { ok: true, kind: "video", durationMs: 8000, videoDurationMs: 8000, hasAudio: false, width: 320, height: 180 }],
    ]);

    // 预置 0..1000ms 片头黑屏、1200..8000ms 正常运动的低清扫描画像（复用现有扫描入口，零外部进程）
    const headBlackFrames: DecodedScanFrame[] = [];
    for (let t = 0; t < 8000; t += 200) {
      headBlackFrames.push(t < 1000 ? makeSolidFrame(t, 0, 0, 0) : makeMovingFrame(t, t / 200));
    }
    const seeded = await scanSilentBrollVisualProfile(
      { filePath: blobs.filePath(saved.digest), digest: saved.digest, durationMs: 8000 },
      { decodeFrames: async () => headBlackFrames },
    );
    assert.equal(seeded.evidenceStatus, "available");

    const buildProject = (): ToolRenderProject => ({
      workId: work.id,
      title: "a11-broll-point-auth",
      scope: "验证单点视觉授权移窗边界",
      purpose: "draft",
      inputSources: [ref],
      reviewInputs: [],
      operations: [{
        operationId: "op-a11-broll",
        outputSlot: "final",
        inputs: [ref],
        parameters: {
          assembly: "mixed_concat",
          format: "mp4",
          width: 640,
          height: 360,
          fps: 24,
          segmentIds: ["broll-0"],
          segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, originalGain: 0 }],
        },
        target: {
          group: { mode: "create", key: "g-a11", title: "成片", nextIntent: null },
          item: { mode: "create", key: "i-a11", label: "空镜", role: "video", required: false },
        },
      }],
    });

    const writeMemory = (targetDb: typeof db, mem: Record<string, unknown>) => {
      targetDb.prepare(
        `INSERT INTO director_work_memory(work_id, owner_id, conversation_id, revision, memory_json, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)
         ON CONFLICT(work_id) DO UPDATE SET memory_json = excluded.memory_json, revision = revision + 1, updated_at = excluded.updated_at`,
      ).run(work.id, ownerId, convId, JSON.stringify(mem), now);
    };

    const runStartMs = async (targetDb: typeof db): Promise<number> => {
      const targetBlobs = new ProductionBlobs(targetDb, blobDir, () => now);
      const project = buildProject();
      const op = project.operations[0]!;
      assert.equal(op.parameters.assembly, "mixed_concat");
      const plan = await planMixedCut(targetDb, targetBlobs, { ownerId, conversationId: convId }, {
        workId: project.workId, inputs: op.inputs, segments: op.parameters.segments,
      });
      op.parameters.segments = plan.recommendedParameters.segments;
      const refined = await refineMixedConcatForRender(targetDb, targetBlobs, { ownerId, conversationId: convId }, project, probes);
      const seg = (refined.operations[0]!.parameters as Extract<RenderParameters, { assembly: "mixed_concat" }>).segments[0]!;
      return seg.kind === "video" ? seg.startMs : -1;
    };

    const baseMem = {
      characters: [],
      dialogues: [],
      shots: [],
      constraints: [],
      referenceSamples: [],
      shotDecisions: [] as Record<string, unknown>[],
      evidenceReceipts: [] as Record<string, unknown>[],
    };
    const makeReceipt = (overrides: Record<string, unknown>) => ({
      receiptId: newAgentId("rcpt"),
      usage: "visual_read",
      artifactId: artId,
      revisionId: revId,
      blobId: saved.id,
      blobDigest: saved.digest,
      mediaKind: "video",
      visualSentToModel: true,
      transcriptExposed: false,
      dialogueStatus: "no_speech",
      referenceDigests: [],
      scriptDigest: null,
      inspectedAt: now,
      ...overrides,
    });

    // 1) 无视觉收据（纯本地静音空镜）：首剪仍正常滑窗避黑，不破坏本地能力
    writeMemory(db, baseMem);
    const localStart = await runStartMs(db);
    assert.ok(localStart >= 1000 && localStart <= 4000, `无视觉收据本地空镜应避黑移窗，实际 ${localStart}`);

    // 2) 首剪 + 重复执行：单点 visualAuthMode="points" ([1500]) 严禁移窗
    writeMemory(db, {
      ...baseMem,
      evidenceReceipts: [
        makeReceipt({
          visualAuthMode: "points",
          authorizedTimesMs: [1500],
          frames: [{ timeMs: 1500, frameDigest: "sha256:pt1500", sentAt: now }],
        }),
      ],
    });
    assert.equal(await runStartMs(db), 0, "首剪单点视觉授权必须保留原 0 起点");
    assert.equal(await runStartMs(db), 0, "重复规划单点视觉授权仍须保留原 0 起点");

    // 3) 冷读重连 SQLite：双单点 visualAuthMode="points" ([1000, 5000]) 包络宽达全片仍严禁移窗
    writeMemory(db, {
      ...baseMem,
      evidenceReceipts: [
        makeReceipt({
          visualAuthMode: "points",
          authorizedTimesMs: [1000, 5000],
          frames: [
            { timeMs: 1000, frameDigest: "sha256:pt1000", sentAt: now },
            { timeMs: 5000, frameDigest: "sha256:pt5000", sentAt: now },
          ],
        }),
      ],
    });
    db.close();
    db = openAgentDatabase(dbPath);
    assert.equal(await runStartMs(db), 0, "冷读双单点视觉授权绝不可冒充连续区间移窗");

    // 4) 畸形/旧格式 visualAuthMode="full" 但携带 authorizedTimesMs=[1500]：由 resolveEffectiveVisualAuthMode 判为 points，严禁膨胀成 full
    writeMemory(db, {
      ...baseMem,
      evidenceReceipts: [
        makeReceipt({
          visualAuthMode: "full",
          authorizedTimesMs: [1500],
          frames: [{ timeMs: 1500, frameDigest: "sha256:pt-full-guard", sentAt: now }],
        }),
      ],
    });
    assert.equal(await runStartMs(db), 0, "携带 authorizedTimesMs 的 full 标记绝不可膨胀为全片移窗");

    // 5) 合法连续区间对照（与双单点完全相同的抽帧时点 [1500, 4500]）：ranges [1200, 5200] 允许移入 1200；窄区间 [1200, 3000] 拒绝移窗
    writeMemory(db, {
      ...baseMem,
      evidenceReceipts: [
        makeReceipt({
          visualAuthMode: "ranges",
          authorizedRangesMs: [{ startMs: 1200, endMs: 5200 }],
          frames: [
            { timeMs: 1500, frameDigest: "sha256:rng1500", sentAt: now },
            { timeMs: 4500, frameDigest: "sha256:rng4500", sentAt: now },
          ],
        }),
      ],
    });
    assert.equal(await runStartMs(db), 1200, "合法连续区间授权 [1200, 5200] 应正常移窗至 1200ms");

    writeMemory(db, {
      ...baseMem,
      evidenceReceipts: [
        makeReceipt({
          visualAuthMode: "ranges",
          authorizedRangesMs: [{ startMs: 1200, endMs: 3000 }],
          frames: [{ timeMs: 1500, frameDigest: "sha256:rng-narrow", sentAt: now }],
        }),
      ],
    });
    assert.equal(await runStartMs(db), 0, "不足请求时长的连续授权区间不得越界移窗");

    // 6) 点收据 + 合法连续区间收据并存：仅允许在合法区间内移窗（绝不借 6500ms 单点越出 [1200, 5200]）
    writeMemory(db, {
      ...baseMem,
      evidenceReceipts: [
        makeReceipt({
          visualAuthMode: "points",
          authorizedTimesMs: [6500],
          frames: [{ timeMs: 6500, frameDigest: "sha256:pt6500", sentAt: now }],
        }),
        makeReceipt({
          visualAuthMode: "ranges",
          authorizedRangesMs: [{ startMs: 1200, endMs: 5200 }],
          frames: [
            { timeMs: 1500, frameDigest: "sha256:rng1500-mix", sentAt: now },
            { timeMs: 4500, frameDigest: "sha256:rng4500-mix", sentAt: now },
          ],
        }),
      ],
    });
    assert.equal(await runStartMs(db), 1200, "单点与合法连续区间并存时仅允许在合法区间内移窗");

    // 7) 合法全片 visualAuthMode="full" 对照正常移窗；用户原有物理锁点仍优先锁定 0 起点
    writeMemory(db, {
      ...baseMem,
      evidenceReceipts: [
        makeReceipt({
          visualAuthMode: "full",
          frames: [
            { timeMs: 1500, frameDigest: "sha256:full1500", sentAt: now },
            { timeMs: 4500, frameDigest: "sha256:full4500", sentAt: now },
          ],
        }),
      ],
    });
    const fullStart = await runStartMs(db);
    assert.ok(fullStart >= 1000 && fullStart <= 4000, `合法 full 视觉授权应允许避黑移窗，实际 ${fullStart}`);

    writeMemory(db, {
      ...baseMem,
      shotDecisions: [{
        shotLabel: "shot-lock-0",
        receiptId: "rcpt-lock-0",
        usage: "shot_selection",
        artifactId: artId,
        revisionId: revId,
        blobId: saved.id,
        digest: saved.digest,
        startMs: 0,
        endMs: 4000,
        verdict: "selected",
        lockCut: true,
        rationale: "人工锁点",
        visualVerified: true,
      }],
      evidenceReceipts: [
        makeReceipt({
          visualAuthMode: "full",
          frames: [
            { timeMs: 1500, frameDigest: "sha256:full-locked-1", sentAt: now },
            { timeMs: 4500, frameDigest: "sha256:full-locked-2", sentAt: now },
          ],
        }),
      ],
    });
    assert.equal(await runStartMs(db), 0, "用户原有锁点即便有 full 收据仍必须严格锁定 0 起点");
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
