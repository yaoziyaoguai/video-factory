import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  compareVisualFingerprints,
  computePortraitFramingGeometry,
  extractVisualBandFingerprint,
  matchVisualFingerprintSequences,
} from "../src/server/agent/director/visual-fingerprint.js";
import {
  inspectDecodedFinalCut,
  type DeliveryQcConstraints,
  type DeliveryQcTimelineSegment,
} from "../src/server/agent/qc/delivery-qc.js";
import { resolveAuthorizedQcCandidateVideo } from "../src/server/agent/qc/frame-inspection.js";
import {
  PiVisualDelivery,
  pruneTurnToolResultVisualDuplicates,
  visualImageBlockDigest,
} from "../src/server/agent/pi-runtime.js";
import { prepareRenderProjectArguments } from "../src/server/agent/render-project-args.js";
import { probeVideoFile } from "../src/server/agent/media-probe.js";
import type { EffectVerification } from "../src/server/agent/qc/effect-verification.js";
import { frame } from "../src/server/agent/cut-clock.js";
import type { PersistedLipSyncAudit } from "../src/server/agent/lip-contract.js";
import { buildLocalRuntime } from "./helpers/native-render.js";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { emptyReferences, insertMessage, insertQueuedRequest } from "../src/server/agent/conversation-store.js";
import {
  enqueueDeliveryQcOnRunTerminal,
  findDeliveryQcContinuationForRun,
  readDeliveryReview,
  recordDeliveryDecision,
  recordReceivedDeliveryFrames,
  startContinuationTurn,
  type ContinuationDelegationPayload,
} from "../src/server/agent/director/continuation.js";
import { runRow } from "../src/server/agent/production-store.js";
import { inspectShotCandidates, probeSingleFrontalFaceGeometry } from "../src/server/agent/director/shot-selection.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";

const exec = promisify(execFile);

async function runFfmpeg(args: string[]): Promise<void> {
  await exec("ffmpeg", ["-nostdin", "-y", "-v", "error", ...args]);
}

function defaultConstraints(overrides: Partial<DeliveryQcConstraints> = {}): DeliveryQcConstraints {
  return {
    visualFramesAllowed: true,
    transcriptAllowed: false,
    outboundRestricted: false,
    explicitVisualReviewRequested: false,
    explicitLipSyncRequested: false,
    ambiguousVisualTime: false,
    allowedFrameTimesMs: [],
    allowedFrameRangesMs: [],
    forbidsLocalCheck: false,
    watchOnly: false,
    confirmFirst: false,
    preserveOriginalAudio: false,
    lockedShotIndices: [],
    lockedRangesMs: [],
    lockedSegmentIds: [],
    reason: "S28 test constraints",
    ...overrides,
  };
}

/** 构造 64×36 RGB24 合成纹理帧，支持在顶带/右上角注入角标卡和底带注入烧录字幕。 */
function makeSyntheticRgb64x36(opts: {
  variant: "conveyor" | "truck";
  topRightBadge?: boolean;
  bottomSubtitle?: "none" | "white" | "yellow";
  shiftX?: number;
}): Buffer {
  const w = 64;
  const h = 36;
  const buf = Buffer.alloc(w * h * 3);
  const shiftX = opts.shiftX ?? 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const sx = (x + shiftX + w) % w;
      let r: number;
      let g: number;
      let b: number;
      if (opts.variant === "conveyor") {
        // 温暖工业传送带 + 中央棕色纸箱 + 右侧蓝色钢架结构
        const bgGrad = 40 + Math.round((y / h) * 70) + Math.round(Math.sin(sx * 0.25) * 18);
        r = bgGrad + 15;
        g = bgGrad + 10;
        b = bgGrad;
        if (sx >= 14 && sx < 38 && y >= 11 && y < 25) {
          r = 188 + ((sx - 14) % 5) * 4;
          g = 132 + ((y - 11) % 4) * 5;
          b = 76;
        } else if (sx >= 42 && sx < 58 && y >= 9 && y < 26) {
          r = 42;
          g = 98 + (y % 5) * 8;
          b = 175;
        }
      } else {
        // 截然不同的户外高速货车场景：上半明亮天蓝 + 下半深灰路面 + 红色车厢
        if (y < 16) {
          r = 155 + (sx % 7) * 5;
          g = 205 + (y % 5) * 4;
          b = 242;
        } else {
          r = 48 + (sx % 4) * 5;
          g = 52 + (y % 4) * 5;
          b = 58;
        }
        if (sx >= 6 && sx < 28 && y >= 13 && y < 25) {
          r = 218;
          g = 36;
          b = 44;
        }
      }
      // 顶带或右上角数据卡覆盖（含部分侵入安全带右上角 1 个子块）
      if (opts.topRightBadge && x >= 48 && x < 63 && y >= 1 && y < 14) {
        r = 14;
        g = 20;
        b = 32;
      }
      // 底部烧录字幕带（y >= 28）
      if (opts.bottomSubtitle === "white" && y >= 28 && y < 35 && x >= 8 && x < 56) {
        r = 248;
        g = 248;
        b = 248;
      } else if (opts.bottomSubtitle === "yellow" && y >= 28 && y < 35 && x >= 10 && x < 54) {
        r = 250;
        g = 220;
        b = 20;
      }
      const p = (y * w + x) * 3;
      buf[p] = Math.max(0, Math.min(255, r));
      buf[p + 1] = Math.max(0, Math.min(255, g));
      buf[p + 2] = Math.max(0, Math.min(255, b));
    }
  }
  return buf;
}

/** 生成带发声/停顿交替音轨与口部动态的测试短片（用于 V3 B-roll 豁免与防漏单测）。 */
async function makeLipSyncTestVideo(outFile: string, durationSec: number): Promise<void> {
  await runFfmpeg([
    "-f", "lavfi",
    "-i", `color=c=0x334155:s=320x180:r=24:d=${durationSec},drawbox=x=110:y=35:w=100:h=110:color=0xf1c27d:t=fill,drawbox=x=140:y=112:w=40:h=3:color=0x7f1d1d:t=fill,drawbox=x=142:y=104:w=36:h=16:color=0x3f1d1d:t=fill:enable='lt(mod(t\\,1.0)\\,0.7)*lt(mod(t\\,0.25)\\,0.125)'`,
    "-f", "lavfi",
    "-i", `aevalsrc=0.35*sin(2*PI*440*t)*lt(mod(t\\,1.0)\\,0.7):s=48000:d=${durationSec}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2",
    "-movflags", "+faststart", "-shortest",
    outFile,
  ]);
}

// ============================================================================
// V3 (QC 侧): NON_SPEAKER_BROLL 豁免与全片 0 人物段防漏底线
// ============================================================================

test("S28-V3: 3 段人物口播 + 13 段 NON_SPEAKER_BROLL 豁免零误阻断，全片全 B-roll 仍硬阻断", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s28-v3-broll-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const videoPath = path.join(dir, "lip-16seg.mp4");
  const totalSec = 16;
  await makeLipSyncTestVideo(videoPath, totalSec);
  const facts = await probeVideoFile(videoPath);
  const fps = 24;
  const totalFrames = facts.frameCount ?? frame(facts.videoDurationMs, fps);

  const timelineSegments: DeliveryQcTimelineSegment[] = Array.from({ length: 16 }, (_, idx) => ({
    shotIndex: idx + 1,
    segmentId: `seg-${idx + 1}`,
    kind: "video",
    timelineStartMs: idx * 1000,
    timelineEndMs: (idx + 1) * 1000,
    durationMs: 1000,
    inputSlot: idx,
    sourceStartMs: 0,
    sourceBlobDigest: `blob-seg-${idx}`,
    originalGain: 0,
    sourceHasAudio: idx === 0 || idx === 3 || idx === 15,
  }));

  const speakerIndices = new Set([0, 3, 15]);
  const speechWords = Array.from({ length: 16 }, (_, idx) => ({
    startMs: idx * 1000 + 100,
    endMs: idx * 1000 + 850,
    text: `第${idx + 1}段`,
  }));

  const lipSyncMixed: PersistedLipSyncAudit = {
    authorized: true,
    authMode: "turn",
    sourceMessageCount: 1,
    identityConstraint: "reference_image",
    segments: timelineSegments.map((seg, idx) => {
      if (speakerIndices.has(idx)) {
        const fCount = frame(seg.timelineEndMs, fps) - frame(seg.timelineStartMs, fps);
        return {
          segmentIndex: idx,
          startMs: seg.timelineStartMs,
          endMs: seg.timelineEndMs,
          status: "applied",
          activeFrames: fCount,
          protectedFrames: 0,
          mouthRoi: { x: 132, y: 98, width: 56, height: 32 },
          meanSeamL1: 4.5,
          meanOpenVoicedPx: 6.2,
          meanOpenSilentPx: 1.0,
        };
      }
      return {
        segmentIndex: idx,
        startMs: seg.timelineStartMs,
        endMs: seg.timelineEndMs,
        status: "skipped",
        activeFrames: 0,
        protectedFrames: 0,
        reasonCode: "NON_SPEAKER_BROLL",
      };
    }),
  };

  const effectVerificationMixed: EffectVerification = {
    totalFrames,
    checkedFrames: totalFrames,
    unexpected: [],
    semantic: "unverified",
    effects: timelineSegments.map((seg, idx) => {
      const range: [number, number] = [frame(seg.timelineStartMs, fps), frame(seg.timelineEndMs, fps)];
      if (speakerIndices.has(idx)) {
        return {
          kind: "lip",
          index: idx,
          requested: range,
          generated: [range],
          composited: [range],
          decoded: [range],
          fallback: [],
          unverified: [],
        };
      }
      return {
        kind: "lip",
        index: idx,
        requested: range,
        generated: [],
        composited: [],
        decoded: [],
        fallback: [range],
        unverified: [],
      };
    }),
  };

  const effectParameters = {
    format: "mp4" as const,
    width: 320,
    height: 180,
    fps: 24 as const,
    assembly: "mixed_concat" as const,
    segmentIds: timelineSegments.map(s => s.segmentId) as [string, ...string[]],
    segments: timelineSegments.map((_, idx) => ({
      kind: "video" as const,
      inputSlot: idx,
      startMs: 0,
      durationMs: 1000,
    })) as [{ kind: "video"; inputSlot: number; startMs: number; durationMs: number }, ...{ kind: "video"; inputSlot: number; startMs: number; durationMs: number }[]],
    lipSync: { enabled: true, speakerName: "Host" },
  };

  // 1) 正例：3 段人物口播 applied + 13 段 NON_SPEAKER_BROLL -> 0 条 blocking lip_sync_risk，canVerifyWithFrames === true
  const reportOk = await inspectDecodedFinalCut({
    filePath: videoPath,
    runId: "run-v3-ok",
    facts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments,
    speechWords,
    lipSync: lipSyncMixed,
    effectParameters,
    effectVerification: effectVerificationMixed,
    constraints: defaultConstraints({ explicitLipSyncRequested: true }),
  });
  const blockingLipOk = reportOk.defects.filter(d => d.code === "lip_sync_risk" && d.severity === "blocking");
  assert.equal(blockingLipOk.length, 0, `13 段 NON_SPEAKER_BROLL 不应触发阻断，实际: ${JSON.stringify(blockingLipOk)}`);
  assert.equal(reportOk.lipSyncAudit?.canVerifyWithFrames, true, `应允许进入嘴部视觉复核，实际: ${JSON.stringify(reportOk.lipSyncAudit)}`);
  assert.equal(reportOk.lipSyncAudit?.status, "ready_for_visual_review");

  // 2) 安全防漏底线：显式要求口型但全片 16 段全部落入 NON_SPEAKER_BROLL（0 真实人物段）-> 硬阻断 lip_sync_no_active_speaker_segments
  const lipSyncAllBroll: PersistedLipSyncAudit = {
    authorized: true,
    authMode: "turn",
    sourceMessageCount: 1,
    identityConstraint: "reference_image",
    segments: timelineSegments.map((seg, idx) => ({
      segmentIndex: idx,
      startMs: seg.timelineStartMs,
      endMs: seg.timelineEndMs,
      status: "skipped",
      activeFrames: 0,
      protectedFrames: 0,
      reasonCode: "NON_SPEAKER_BROLL",
    })),
  };
  const reportAllBroll = await inspectDecodedFinalCut({
    filePath: videoPath,
    runId: "run-v3-all-broll",
    facts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments,
    speechWords,
    lipSync: lipSyncAllBroll,
    constraints: defaultConstraints({ explicitLipSyncRequested: true }),
  });
  const noActiveDefect = reportAllBroll.defects.find(
    d => d.code === "lip_sync_risk" && d.severity === "blocking" && d.evidence === "lip_sync_no_active_speaker_segments",
  );
  assert.ok(noActiveDefect, `全片 0 人物段必须触发 lip_sync_no_active_speaker_segments，实际: ${JSON.stringify(reportAllBroll.defects)}`);
  assert.equal(reportAllBroll.lipSyncAudit?.canVerifyWithFrames, false);
});

// ============================================================================
// V5: 视觉指纹抗角标/抗字幕、同文件异镜零误报、跨文件相邻重播阻断、跨段 B-roll 警告、主讲人 3 段 0 误报
// ============================================================================

test("S28-V5 [1/3]: 中心带指纹免疫顶角数据卡与底部烧录字幕，并准确区分异镜场景", () => {
  const base = extractVisualBandFingerprint(makeSyntheticRgb64x36({ variant: "conveyor", bottomSubtitle: "none" }), 64, 36);
  const overlaid = extractVisualBandFingerprint(
    makeSyntheticRgb64x36({ variant: "conveyor", topRightBadge: true, bottomSubtitle: "yellow", shiftX: 1 }),
    64,
    36,
  );
  const distinct = extractVisualBandFingerprint(makeSyntheticRgb64x36({ variant: "truck", bottomSubtitle: "white" }), 64, 36);

  const sameCmp = compareVisualFingerprints(base, overlaid);
  assert.ok(sameCmp.trimmedNcc >= 0.92, `同场景叠加角标+字幕应保持高 trimmedNcc，实际=${sameCmp.trimmedNcc}`);
  assert.ok(sameCmp.hamming <= 6, `同场景叠加角标+字幕应保持低 hamming，实际=${sameCmp.hamming}`);
  assert.ok(sameCmp.trimmedChromaL1 <= 10.0, `同场景叠加角标+字幕应保持低色度差，实际=${sameCmp.trimmedChromaL1}`);

  const diffCmp = compareVisualFingerprints(base, distinct);
  assert.ok(diffCmp.trimmedNcc < 0.55, `异镜场景 trimmedNcc 应 < 0.55，实际=${diffCmp.trimmedNcc}`);
  assert.ok(diffCmp.meanAbsDiff > 26.0, `异镜场景 meanAbsDiff 应 > 26.0，实际=${diffCmp.meanAbsDiff}`);

  // 多相位有序匹配校验
  const seqA = [0, 1, 2].map(shiftX =>
    extractVisualBandFingerprint(makeSyntheticRgb64x36({ variant: "conveyor", shiftX }), 64, 36),
  );
  const seqB = [0, 1, 2].map(shiftX =>
    extractVisualBandFingerprint(
      makeSyntheticRgb64x36({ variant: "conveyor", topRightBadge: true, bottomSubtitle: "white", shiftX }),
      64,
      36,
    ),
  );
  const seqMatch = matchVisualFingerprintSequences(seqA, seqB, { minNcc: 0.92, maxHamming: 6, maxChromaL1: 10.0, minMatches: 2 });
  assert.equal(seqMatch.matched, true);
  assert.ok(seqMatch.matchedCount >= 2);

  // 纯几何构图字段零物体硬编码校验
  const closeClipped = computePortraitFramingGeometry({ iod: 140, mouthY: 740, frameHeight: 1080 });
  assert.deepEqual(closeClipped, {
    shotScale: "close",
    chestClippedAtBottom: true,
    overlapsBottomSubtitleSafeZone: true,
  });
  const mediumSafe = computePortraitFramingGeometry({ iod: 70, mouthY: 480, frameHeight: 1080 });
  assert.deepEqual(mediumSafe, {
    shotScale: "medium",
    chestClippedAtBottom: false,
    overlapsBottomSubtitleSafeZone: false,
  });
});

test("S28-V5 [2/3]: delivery-qc 同文件异镜 0 误报 jump_cut、跨文件背靠背重播 blocking repeated_visual、非相邻 B-roll warning 且 3 段主讲人 0 误报", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s28-v5-qc-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  // (A) 同文件异镜正常硬切：0..2.5s 蓝底黄箱横向滚动 -> 2.5..5.0s 白天红车反向滚动（同 inputSlot=0, jumpGapMs=4000）
  const distinctSameSourceFile = path.join(dir, "same-source-distinct.mp4");
  const movingBoxCanvas = "color=c=0x1e3a8a:s=480x180:r=24:d=2.5,drawbox=x=80:y=52:w=110:h=72:color=0xf59e0b:t=fill,drawbox=x=260:y=42:w=110:h=86:color=0x10b981:t=fill,crop=320:180:x='min(160,t*56)':y=0";
  const movingTruckCanvas = "color=c=0xf8fafc:s=480x180:r=24:d=2.5,drawbox=x=0:y=100:w=480:h=80:color=0x1f2937:t=fill,drawbox=x=210:y=62:w=120:h=58:color=0xdc2626:t=fill,crop=320:180:x='max(0,160-t*56)':y=0";
  await runFfmpeg([
    "-f", "lavfi", "-i", movingBoxCanvas,
    "-f", "lavfi", "-i", movingTruckCanvas,
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=5.0",
    "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
    "-map", "[v]", "-map", "2:a",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-movflags", "+faststart", "-shortest",
    distinctSameSourceFile,
  ]);
  const distinctFacts = await probeVideoFile(distinctSameSourceFile);
  const distinctReport = await inspectDecodedFinalCut({
    filePath: distinctSameSourceFile,
    runId: "run-v5-distinct",
    facts: distinctFacts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments: [
      { shotIndex: 1, segmentId: "seg-1", kind: "video", timelineStartMs: 0, timelineEndMs: 2500, durationMs: 2500, inputSlot: 0, sourceStartMs: 0, sourceBlobDigest: "blob-composite", originalGain: 1, sourceHasAudio: true },
      { shotIndex: 2, segmentId: "seg-2", kind: "video", timelineStartMs: 2500, timelineEndMs: 5000, durationMs: 2500, inputSlot: 0, sourceStartMs: 6500, sourceBlobDigest: "blob-composite", originalGain: 1, sourceHasAudio: true },
    ],
    constraints: defaultConstraints(),
  });
  assert.equal(
    distinctReport.defects.some(d => d.code === "jump_cut"),
    false,
    `同文件多镜正常跨场景硬切应 0 误报 jump_cut，实际: ${JSON.stringify(distinctReport.defects)}`,
  );

  // (B) 跨文件背靠背多相位重播跳剪：0..2.5s 纸箱从右向左滚动 -> 2.5..5.0s 换源重放同一纸箱滚动并叠顶角卡+底部字幕
  const adjReplayFile = path.join(dir, "adj-replay.mp4");
  const conveyorFilter = "color=c=0x1e293b:s=480x180:r=24:d=2.5,drawbox=x=90:y=54:w=110:h=68:color=0xd97706:t=fill,drawbox=x=270:y=46:w=105:h=78:color=0x2563eb:t=fill,crop=320:180:x='min(160,t*56)':y=0";
  await runFfmpeg([
    "-f", "lavfi", "-i", conveyorFilter,
    "-f", "lavfi", "-i", `${conveyorFilter},drawbox=x=240:y=6:w=74:h=52:color=0x09090b:t=fill,drawbox=x=24:y=146:w=272:h=28:color=0xfef08a:t=fill`,
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=5.0",
    "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
    "-map", "[v]", "-map", "2:a",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-movflags", "+faststart", "-shortest",
    adjReplayFile,
  ]);
  const adjFacts = await probeVideoFile(adjReplayFile);
  const adjReport = await inspectDecodedFinalCut({
    filePath: adjReplayFile,
    runId: "run-v5-adj-replay",
    facts: adjFacts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments: [
      { shotIndex: 1, segmentId: "seg-1", kind: "video", timelineStartMs: 0, timelineEndMs: 2500, durationMs: 2500, inputSlot: 0, sourceStartMs: 0, sourceBlobDigest: "blob-a", originalGain: 1, sourceHasAudio: true },
      { shotIndex: 2, segmentId: "seg-2", kind: "video", timelineStartMs: 2500, timelineEndMs: 5000, durationMs: 2500, inputSlot: 1, sourceStartMs: 0, sourceBlobDigest: "blob-b", originalGain: 1, sourceHasAudio: true },
    ],
    constraints: defaultConstraints(),
  });
  const adjRepeat = adjReport.defects.find(d => d.code === "repeated_visual" && d.severity === "blocking");
  assert.ok(adjRepeat, `跨文件相邻重播必须报 blocking repeated_visual，实际: ${JSON.stringify(adjReport.defects)}`);
  assert.equal(adjRepeat.fixability, "free_patch");
  assert.ok(adjReport.defectSignature.length > 0, "blocking repeated_visual 必须计入 defectSignature");

  // (B2) 真实 1–2px 水平相位微移回归（模拟 2fps 抽样 150–200ms 相位差导致 hamming=8..10、trimmedNcc>=0.93、chromaL1<=2.0 仍必检出背靠背重播）
  const phaseShiftRgb = (shiftPx: number): Buffer => {
    const w = 64;
    const h = 36;
    const buf = Buffer.alloc(w * h * 3);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const sx = x + shiftPx;
        // 多频光滑周期纹理 + 明显前景主体：2px 水平相位微移使 trimmedNcc=0.96、chromaL1<=2.0，但 dHash 出现 8 位梯度翻转（越过旧 maxHamming=7）
        const luma = Math.round(
          120
          + 55 * Math.sin((sx * Math.PI) / 22)
          + 14 * Math.cos((sx * Math.PI) / 8 + y * 0.4)
          + 28 * Math.sin((y * Math.PI) / 11),
        );
        const p = (y * w + x) * 3;
        buf[p] = Math.max(0, Math.min(255, luma + 6));
        buf[p + 1] = Math.max(0, Math.min(255, luma));
        buf[p + 2] = Math.max(0, Math.min(255, luma - 6));
      }
    }
    return buf;
  };
  const fpPhase0 = extractVisualBandFingerprint(phaseShiftRgb(0), 64, 36);
  const fpPhaseShift = extractVisualBandFingerprint(phaseShiftRgb(2), 64, 36);
  const phaseCmp = compareVisualFingerprints(fpPhase0, fpPhaseShift);
  assert.ok(phaseCmp.trimmedNcc >= 0.93, `1-2px 相位微移应保持 trimmedNcc>=0.93，实际=${phaseCmp.trimmedNcc}`);
  assert.ok(phaseCmp.trimmedChromaL1 <= 2.0, `1-2px 相位微移应保持 trimmedChromaL1<=2.0，实际=${phaseCmp.trimmedChromaL1}`);
  assert.ok(phaseCmp.hamming >= 8 && phaseCmp.hamming <= 11, `该回归样本需落在旧阈值(>7)与校准阈值(<=11)之间，实际 hamming=${phaseCmp.hamming}`);
  const phaseSeqMatch = matchVisualFingerprintSequences(
    [fpPhase0, extractVisualBandFingerprint(phaseShiftRgb(10), 64, 36)],
    [fpPhaseShift, extractVisualBandFingerprint(phaseShiftRgb(12), 64, 36)],
    { minNcc: 0.90, maxHamming: 11, maxChromaL1: 10.0, minMatches: 2 },
  );
  assert.equal(phaseSeqMatch.matched, true, "校准阈值 (minNcc=0.90, maxHamming=11, maxChromaL1=10.0) 下相位微移重播必须命中");

  const phaseReplayFile = path.join(dir, "adj-replay-phase-shift.mp4");
  const stripedBase =
    "color=c=0x1e293b:s=480x180:r=24:d=2.5,"
    + "drawbox=x=40:y=44:w=36:h=92:color=0xd97706:t=fill,"
    + "drawbox=x=112:y=50:w=42:h=84:color=0x2563eb:t=fill,"
    + "drawbox=x=196:y=46:w=38:h=88:color=0x10b981:t=fill,"
    + "drawbox=x=276:y=52:w=46:h=80:color=0xf59e0b:t=fill,"
    + "drawbox=x=362:y=44:w=40:h=90:color=0x38bdf8:t=fill";
  // 段 1 从 x=0 滑到 135；段 2 延迟约 160ms 相位偏移（x=9 滑到 144，等效 64×36 下约 1.8px 水平微移）重播同一画面
  await runFfmpeg([
    "-f", "lavfi", "-i", `${stripedBase},crop=320:180:x='min(150,t*54)':y=0`,
    "-f", "lavfi", "-i", `${stripedBase},crop=320:180:x='min(158,9+t*54)':y=0`,
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=5.0",
    "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
    "-map", "[v]", "-map", "2:a",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-movflags", "+faststart", "-shortest",
    phaseReplayFile,
  ]);
  const phaseFacts = await probeVideoFile(phaseReplayFile);
  const phaseReport = await inspectDecodedFinalCut({
    filePath: phaseReplayFile,
    runId: "run-v5-phase-replay",
    facts: phaseFacts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments: [
      { shotIndex: 1, segmentId: "seg-1", kind: "video", timelineStartMs: 0, timelineEndMs: 2500, durationMs: 2500, inputSlot: 0, sourceStartMs: 0, sourceBlobDigest: "blob-p1", originalGain: 1, sourceHasAudio: true },
      { shotIndex: 2, segmentId: "seg-2", kind: "video", timelineStartMs: 2500, timelineEndMs: 5000, durationMs: 2500, inputSlot: 1, sourceStartMs: 0, sourceBlobDigest: "blob-p2", originalGain: 1, sourceHasAudio: true },
    ],
    constraints: defaultConstraints(),
  });
  const phaseRepeat = phaseReport.defects.find(d => d.code === "repeated_visual" && d.severity === "blocking");
  assert.ok(phaseRepeat, `带 1–2px 水平相位微移的跨文件背靠背重播必须报 blocking repeated_visual，实际: ${JSON.stringify(phaseReport.defects)}`);
  assert.equal(phaseRepeat.fixability, "free_patch");

  // (C) 5 段成片：#1/#3/#5 为主讲人同机位口播（已命中 lipSync）应 0 误报，#2 vs #4 为跨文件带角标/字幕复播 B-roll 应报 warning repeated_visual
  const fiveSegFile = path.join(dir, "five-seg-speaker-and-broll.mp4");
  const speakerFilter = "color=c=0x475569:s=320x180:r=24:d=2.0,drawbox=x=115:y=25:w=90:h=105:color=0xf1c27d:t=fill,drawbox=x=140:y=95:w=40:h=12:color=0x450a0a:t=fill:enable='lt(mod(t\\,0.5)\\,0.25)'";
  const brollFilter = "color=c=0x0f172a:s=440x180:r=24:d=2.0,drawbox=x=60:y=56:w=100:h=66:color=0x38bdf8:t=fill,drawbox=x=240:y=48:w=100:h=74:color=0x22c55e:t=fill,crop=320:180:x='min(120,t*50)':y=0";
  await runFfmpeg([
    "-f", "lavfi", "-i", speakerFilter,
    "-f", "lavfi", "-i", brollFilter,
    "-f", "lavfi", "-i", speakerFilter,
    "-f", "lavfi", "-i", `${brollFilter},drawbox=x=242:y=6:w=72:h=50:color=0x111827:t=fill,drawbox=x=20:y=146:w=280:h=28:color=0xffffff:t=fill`,
    "-f", "lavfi", "-i", speakerFilter,
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=10.0",
    "-filter_complex", "[0:v][1:v][2:v][3:v][4:v]concat=n=5:v=1:a=0[v]",
    "-map", "[v]", "-map", "5:a",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-movflags", "+faststart", "-shortest",
    fiveSegFile,
  ]);
  const fiveFacts = await probeVideoFile(fiveSegFile);
  const fiveTimeline: DeliveryQcTimelineSegment[] = [
    { shotIndex: 1, segmentId: "s1", kind: "video", timelineStartMs: 0, timelineEndMs: 2000, durationMs: 2000, inputSlot: 0, sourceStartMs: 0, sourceBlobDigest: "host-a", originalGain: 0, sourceHasAudio: true },
    { shotIndex: 2, segmentId: "s2", kind: "video", timelineStartMs: 2000, timelineEndMs: 4000, durationMs: 2000, inputSlot: 1, sourceStartMs: 0, sourceBlobDigest: "broll-1", originalGain: 0, sourceHasAudio: false },
    { shotIndex: 3, segmentId: "s3", kind: "video", timelineStartMs: 4000, timelineEndMs: 6000, durationMs: 2000, inputSlot: 0, sourceStartMs: 4000, sourceBlobDigest: "host-a", originalGain: 0, sourceHasAudio: true },
    { shotIndex: 4, segmentId: "s4", kind: "video", timelineStartMs: 6000, timelineEndMs: 8000, durationMs: 2000, inputSlot: 2, sourceStartMs: 0, sourceBlobDigest: "broll-2", originalGain: 0, sourceHasAudio: false },
    { shotIndex: 5, segmentId: "s5", kind: "video", timelineStartMs: 8000, timelineEndMs: 10000, durationMs: 2000, inputSlot: 0, sourceStartMs: 8000, sourceBlobDigest: "host-a", originalGain: 0, sourceHasAudio: true },
  ];
  const fiveReport = await inspectDecodedFinalCut({
    filePath: fiveSegFile,
    runId: "run-v5-five",
    facts: fiveFacts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments: fiveTimeline,
    lipSync: {
      authorized: true,
      authMode: "turn",
      sourceMessageCount: 1,
      identityConstraint: "reference_image",
      segments: [
        { segmentIndex: 0, startMs: 0, endMs: 2000, status: "applied", activeFrames: 48, protectedFrames: 0, mouthRoi: { x: 132, y: 90, width: 56, height: 32 } },
        { segmentIndex: 1, startMs: 2000, endMs: 4000, status: "skipped", activeFrames: 0, protectedFrames: 0, reasonCode: "NON_SPEAKER_BROLL" },
        { segmentIndex: 2, startMs: 4000, endMs: 6000, status: "applied", activeFrames: 48, protectedFrames: 0, mouthRoi: { x: 132, y: 90, width: 56, height: 32 } },
        { segmentIndex: 3, startMs: 6000, endMs: 8000, status: "skipped", activeFrames: 0, protectedFrames: 0, reasonCode: "NON_SPEAKER_BROLL" },
        { segmentIndex: 4, startMs: 8000, endMs: 10000, status: "applied", activeFrames: 48, protectedFrames: 0, mouthRoi: { x: 132, y: 90, width: 56, height: 32 } },
      ],
    },
    constraints: defaultConstraints(),
  });
  const repeatDefects = fiveReport.defects.filter(d => d.code === "repeated_visual");
  assert.equal(repeatDefects.length, 1, `仅应检出 #2 vs #4 一处 B-roll 重复（3 段主讲人 0 误报），实际: ${JSON.stringify(repeatDefects)}`);
  assert.equal(repeatDefects[0]!.severity, "warning");
  assert.equal(repeatDefects[0]!.shotIndex, 4);
});

test("S28-V5 [3/3]: inspect_shot_candidates 跨文件标注 visualOverlapWith 并输出 framingGeometry", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s28-v5-shot-sel-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });
  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const now = "2026-12-25T10:00:00.000Z";
  const ownerId = "owner";
  const convId = runtime.service.createConversation(ownerId, { commandId: "create-shot", title: "选镜去重" }).conversation.id;
  const scope = { ownerId, conversationId: convId };
  const work = createWork(db, now, scope, "产线短片");
  const reqId = newAgentId("req");
  const msgId = newAgentId("msg");
  const text = "帮我查看这些素材镜头并选镜剪辑。";
  insertMessage(db, now, {
    ...scope, id: msgId, requestId: reqId, text, role: "user", kind: "chat", state: "completed",
    target: null, references: emptyReferences(), createdSeq: 1, mediaOutboundPolicy: "allow_bound_model",
  });
  insertQueuedRequest(db, now, {
    ...scope, id: reqId, messageId: msgId, text, commandId: "cmd-shot", target: null, skillId: null,
    queueSeq: 1, modelId: "offline", mediaOutboundPolicy: "allow_bound_model",
  });
  db.prepare("UPDATE requests SET state='running' WHERE id=?").run(reqId);

  const clipA = path.join(dir, "clip-a.mp4");
  const clipB = path.join(dir, "clip-b.mp4");
  const sharedScene = "color=c=0x1e293b:s=320x180:r=24:d=2.0,drawbox=x='25+t*60':y=56:w=85:h=66:color=0xd97706:t=fill,drawbox=x=185:y=48:w=90:h=74:color=0x2563eb:t=fill";
  await runFfmpeg([
    "-f", "lavfi", "-i", sharedScene,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
    clipA,
  ]);
  await runFfmpeg([
    "-f", "lavfi", "-i", `${sharedScene},drawbox=x=240:y=4:w=74:h=46:color=0x09090b:t=fill`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
    clipB,
  ]);
  const { readFile } = await import("node:fs/promises");
  const seedVid = async (title: string, filePath: string, seqNo: number) => {
    const bytes = await readFile(filePath);
    const blob = blobs.persist(ownerId, convId, bytes, "video/mp4", 2000);
    const artId = newAgentId("art");
    db.prepare(`INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_number, created_seq, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'video', ?, 0, ?, ?, ?)`).run(artId, convId, ownerId, title, work.id, seqNo, now, now);
    const art = getArtifactRow(db, ownerId, artId)!;
    const rev = insertRevision(db, now, art, null, {
      title, kind: "video", content: { format: "media", mimeType: "video/mp4", blobId: blob.id, durationMs: 2000 },
    }, null, "user_upload");
    return { kind: "artifact_revision" as const, artifactId: artId, revisionId: rev.id, digest: rev.digest };
  };
  const refA = await seedVid("single-line.mp4", clipA, 1);
  const refB = await seedVid("factory-pack.mp4", clipB, 2);

  const inspected = await inspectShotCandidates(
    db,
    blobs,
    now,
    {
      actorId: ownerId,
      conversationId: convId,
      requestId: reqId,
      actionSourceMessageId: msgId,
      executionEpoch: 1,
      toolCallId: "tc-shot-1",
      target: null,
      pendingShotReceipts: [],
    } as unknown as RequestContext & { pendingShotReceipts: [] },
    {
      workId: work.id,
      candidates: [refA, refB],
      includeVisualFrames: false,
      includeDialogue: false,
    },
    {
      userText: text,
      probePortraitGeometry: async ({ filePath }) =>
        filePath.includes(blobs.filePath(blobs.get(ownerId, JSON.parse(db.prepare("SELECT content_json FROM artifact_revisions WHERE id=?").pluck().get(refA.revisionId) as string).blobId).digest))
          ? { iod: 140, mouthY: 740, frameHeight: 1080 }
          : null,
    },
  );
  assert.equal(inspected.result.candidates.length, 2);
  const cand0 = inspected.result.candidates[0]!;
  const cand1 = inspected.result.candidates[1]!;
  assert.ok(
    cand0.visualOverlapWith?.some(o => o.candidateIndex === 1 && o.shotIndex === 1),
    `候选 0 应标注与候选 1 的视觉重叠，实际: ${JSON.stringify(cand0.localSignals.detectedShots)}`,
  );
  assert.ok(
    cand1.visualOverlapWith?.some(o => o.candidateIndex === 0 && o.shotIndex === 1),
    `候选 1 应标注与候选 0 的视觉重叠`,
  );
  assert.deepEqual(cand0.framingGeometry, {
    shotScale: "close",
    chestClippedAtBottom: true,
    overlapsBottomSubtitleSafeZone: true,
  });
  assert.equal(cand1.framingGeometry, undefined);
});

// ============================================================================
// V6: >16 图折叠后 hasImage 保持为真、base_revision_id 血缘对比、源片时窗放行、purpose 缺省与显式 production 阻断
// ============================================================================

test("S28-V6 [1/3]: PiVisualDelivery 在 >16 图折叠与后续无图步骤后仍保留同请求已确认修订证据", () => {
  const delivery = new PiVisualDelivery();
  const fakeImg = (tag: string) => Buffer.from(`img-payload-${tag}`).toString("base64");
  const reqId = "req-qc-fold-1";

  // 步骤 1：一次送达 rev-v1 与 rev-v2 画面，HTTP 200 且 finish(true) 成功落存
  const imgV1 = fakeImg("v1-t1000");
  const imgV2 = fakeImg("v2-t1000");
  delivery.project([
    {
      role: "toolResult",
      toolName: "read_artifact",
      toolCallId: "call-1",
      details: { visualRequestId: reqId, revisionId: "rev-v1", preparedFrameTimesMs: [1000] },
      content: [{ type: "image", mimeType: "image/jpeg", data: imgV1 }],
    },
    {
      role: "toolResult",
      toolName: "read_artifact",
      toolCallId: "call-2",
      details: { visualRequestId: reqId, revisionId: "rev-v2", preparedFrameTimesMs: [1000] },
      content: [{ type: "image", mimeType: "image/jpeg", data: imgV2 }],
    },
  ]);
  delivery.beforeRequest({
    messages: [{
      role: "user",
      content: [
        { type: "image_url", image_url: { url: `data:image/jpeg;base64,${imgV1}` } },
        { type: "image_url", image_url: { url: `data:image/jpeg;base64,${imgV2}` } },
      ],
    }],
  });
  delivery.afterResponse(200);
  delivery.finish(true);
  assert.deepEqual(delivery.revisions(reqId).sort(), ["rev-v1", "rev-v2"]);

  // 步骤 2：超 16 图窗口折叠 + 中间调用 read_run（新步骤无图片送出）
  delivery.project([
    { role: "toolResult", toolName: "read_run", toolCallId: "call-3", content: [{ type: "text", text: "{}" }] },
  ]);
  delivery.beforeRequest({ messages: [{ role: "user", content: [{ type: "text", text: "read_run" }] }] });
  delivery.afterResponse(200);
  delivery.finish(true);
  assert.deepEqual(
    delivery.revisions(reqId).sort(),
    ["rev-v1", "rev-v2"],
    "同请求历史步骤已确认送达的修订证据在折叠后必须继续保留",
  );

  // 步骤 3：local_only 或流失败（finish(false)）绝不写入 confirmedRevisionsByRequest
  const imgBlocked = fakeImg("local-only-v3");
  delivery.project([
    {
      role: "toolResult",
      toolName: "read_artifact",
      toolCallId: "call-4",
      details: { visualRequestId: "req-local-only", revisionId: "rev-v3", preparedFrameTimesMs: [500] },
      content: [{ type: "image", mimeType: "image/jpeg", data: imgBlocked }],
    },
  ]);
  delivery.beforeRequest({
    messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/jpeg;base64,${imgBlocked}` } }] }],
  });
  delivery.afterResponse(200);
  delivery.finish(false);
  assert.deepEqual(delivery.revisions("req-local-only"), [], "finish(false) 严禁污染已确认修订集合");
});

test("S28-V6 [2/3]: render_project base_revision_id 血缘双版对比、同请求落库收图合并、多行通知与源片时窗放行", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s28-v6-lineage-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });
  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const now = "2026-12-25T10:30:00.000Z";
  const ownerId = "owner";
  const convId = runtime.service.createConversation(ownerId, { commandId: "create-v6", title: "双版血缘" }).conversation.id;
  const scope = { ownerId, conversationId: convId };
  const workId = createWork(db, now, scope, "宣传片").id;
  const reqId = newAgentId("req");
  const msgId = newAgentId("msg");
  const cutArtifactId = newAgentId("art");
  const srcArtifactId = newAgentId("art");
  const text = "帮我剪辑并核对画面后直接交付。";

  insertMessage(db, now, {
    ...scope, id: msgId, requestId: reqId, text, role: "user", kind: "chat", state: "completed",
    target: null, references: emptyReferences(), createdSeq: 1, mediaOutboundPolicy: "allow_bound_model",
  });
  insertQueuedRequest(db, now, {
    ...scope, id: reqId, messageId: msgId, text, commandId: "cmd-v6", target: null, skillId: null,
    queueSeq: 1, modelId: "offline", mediaOutboundPolicy: "allow_bound_model",
  });
  db.prepare("UPDATE requests SET state='running', model_binding_json='{}' WHERE id=?").run(reqId);

  // 种下源素材 hostA.mp4（既在允许清单内，又被当前成片 spec.inputs 引用）
  const srcBlob = blobs.persist(ownerId, convId, Buffer.from("source-host-video"), "video/mp4", 12000);
  db.prepare(`INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_number, created_seq, created_at, updated_at)
    VALUES (?, ?, ?, 'hostA.mp4', 'video', ?, 0, 1, ?, ?)`).run(srcArtifactId, convId, ownerId, workId, now, now);
  const srcArt = getArtifactRow(db, ownerId, srcArtifactId)!;
  const srcRev = insertRevision(db, now, srcArt, null, {
    title: "hostA.mp4", kind: "video", content: { format: "media", mimeType: "video/mp4", blobId: srcBlob.id, durationMs: 12000 },
  }, null, "user_upload");

  db.prepare(`INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_number, created_seq, created_at, updated_at)
    VALUES (?, ?, ?, '成片', 'video', ?, 0, 2, ?, ?)`).run(cutArtifactId, convId, ownerId, workId, now, now);

  const seedRenderVersion = (n: number, baseRevisionId: string | null) => {
    const runId = `run-render-${n}`;
    const attemptId = `att-render-${n}`;
    const op = {
      operationId: "op_render_1",
      outputSlot: "video",
      kind: "render",
      inputs: [{ kind: "artifact_revision", artifactId: srcArtifactId, revisionId: srcRev.id, digest: srcRev.digest }],
      parameters: { assembly: "ordered_concat" },
    };
    const snapshot = {
      type: "local_creation",
      workId,
      requestSource: { requestId: reqId, messageId: msgId },
      autoQc: true,
      operations: [op],
      inputSources: [{ kind: "artifact_revision", artifactId: srcArtifactId, revisionId: srcRev.id, digest: srcRev.digest }],
      finalOutput: { operationId: op.operationId, outputSlot: op.outputSlot },
    };
    db.prepare("INSERT INTO production_snapshots(id, spec_json, digest, created_at) VALUES (?, ?, ?, ?)")
      .run(runId, canonicalJson(snapshot), digestOf(snapshot), now);
    // 关键：remix_of_run_id 为 NULL（模拟 render_project 覆写迭代），仅靠 base_revision_id 串起血缘
    db.prepare(`INSERT INTO production_runs(id, owner_id, conversation_id, work_id, snapshot_id, title, state, revision,
      created_seq, created_at, updated_at, source_request_id, remix_of_run_id)
      VALUES (?, ?, ?, ?, ?, '成片', 'succeeded', 1, ?, ?, ?, ?, NULL)`)
      .run(runId, ownerId, convId, workId, runId, n, now, now, reqId);
    const outBlob = blobs.persist(ownerId, convId, Buffer.from(`cut-v${n}`), "video/mp4", 6000);
    const cutArt = getArtifactRow(db, ownerId, cutArtifactId)!;
    const rev = insertRevision(db, now, cutArt, baseRevisionId, {
      title: "成片", kind: "video", content: { format: "media", mimeType: "video/mp4", blobId: outBlob.id, durationMs: 6000 },
    }, null, "production_output", null, runId);
    db.prepare("INSERT INTO production_operations(run_id, id, spec_json, state, output_blob_id, output_revision_id) VALUES (?, 'op_render_1', ?, 'succeeded', ?, ?)")
      .run(runId, canonicalJson(op), outBlob.id, rev.id);
    db.prepare("INSERT INTO production_attempts(id, run_id, operation_id, ordinal, request_identity, phase, state, reserve_minor) VALUES (?, ?, 'op_render_1', 1, ?, 'observed', 'succeeded', 0)")
      .run(attemptId, runId, attemptId);
    const receipt = {
      kind: "finishing_qc", ok: true, faststart: true, durationMs: 6000, blockingCodes: [], warningCodes: [], warnings: [],
      deliveryQc: {
        runId,
        checkedAt: now,
        durationMs: 6000,
        suggestedInspectTimesMs: [1000, 3000],
        actionableDefects: [{
          code: "subject_identity_review",
          severity: "warning",
          confidence: "low",
          fixability: "visual_review_needed",
          startMs: 1000,
          endMs: 3000,
          message: "需抽取真帧核对人物与画面衔接。",
          evidence: "authorized_visual_review",
        }],
        blockedDefects: [],
        unverifiedChecks: [],
      },
    };
    db.prepare("INSERT INTO production_attempt_outputs(attempt_id, blob_id, digest, exit_code, exit_kind, detail, created_at, updated_at) VALUES (?, ?, ?, 0, 'completed', ?, ?, ?)")
      .run(attemptId, outBlob.id, outBlob.digest, canonicalJson(receipt), now, now);
    return { runId, artifactId: cutArtifactId, revisionId: rev.id };
  };

  const v1 = seedRenderVersion(1, null);
  const v2 = seedRenderVersion(2, v1.revisionId);
  // 模拟主请求完成后触发 delivery_qc 独立接续回合（此时 qc.runHistory 无 v1 且 v2.remix_of_run_id 为 null）
  db.prepare("UPDATE requests SET state='completed' WHERE id=?").run(reqId);
  const terminal = enqueueDeliveryQcOnRunTerminal(db, now, runRow(db, v2.runId), [{ artifactId: cutArtifactId, revisionId: v2.revisionId }]);
  assert.ok(terminal.enqueued?.requestId, "主请求已结束时应入队 delivery_qc 接续请求");
  const qcReqId = terminal.enqueued!.requestId;
  db.prepare("UPDATE requests SET state='running', model_binding_json='{}', media_outbound_policy='allow_bound_model' WHERE id=?").run(qcReqId);
  startContinuationTurn(db, now, qcReqId);

  // 1) findParentDeliveryCutRevisionId 必须通过 base_revision_id 识别 v1
  assert.equal(readDeliveryReview(db, v2.runId)?.parentRevisionId, v1.revisionId);

  // 2) delivery_qc 中 resolveAuthorizedQcCandidateVideo 必须放行当前成片已引用的白名单源片，同时继续阻断成片自身
  const cont = findDeliveryQcContinuationForRun(db, v2.runId)!;
  const del = JSON.parse(cont.delegation_json) as ContinuationDelegationPayload;
  del.allowedRevisionIds = [...new Set([...del.allowedRevisionIds, srcRev.id])];
  db.prepare("UPDATE director_continuations SET delegation_json=? WHERE id=?").run(canonicalJson(del), cont.id);

  const allowedCandidate = resolveAuthorizedQcCandidateVideo({
    db,
    requestId: qcReqId,
    artifactId: srcArtifactId,
    revisionId: srcRev.id,
    frameTimesMs: [2000, 5000],
  });
  assert.ok(allowedCandidate, "已入当前成片的白名单源素材应允许在 delivery_qc 中按显式时窗抽帧");
  assert.equal(allowedCandidate.revision.revisionId, srcRev.id);

  const blockedCut = resolveAuthorizedQcCandidateVideo({
    db,
    requestId: qcReqId,
    artifactId: cutArtifactId,
    revisionId: v2.revisionId,
    frameTimesMs: [1000],
  });
  assert.equal(blockedCut, null, "当前成片本身仍必须被备选原片通道阻断");

  // 3) 持久化收图落库后，即使瞬态 receivedRevisionIds 为空（模拟折叠），双版比较 select_revision 依然 hasImage === true 并输出多行通知
  recordReceivedDeliveryFrames(db, now, qcReqId, v2.revisionId, [1000, 3000]);
  recordReceivedDeliveryFrames(db, now, qcReqId, v1.revisionId, [1000]);
  const decision = recordDeliveryDecision(
    db,
    now,
    qcReqId,
    {
      artifactId: cutArtifactId,
      revisionId: v2.revisionId,
      comparedRevisionId: v1.revisionId,
      verdict: "recommend",
      reason: "v2 画面衔接更干净且无跳剪",
      unresolved: ["未听审实际音频读音", "建议抽查片尾字幕对齐"],
    },
    [],
  );
  assert.ok(decision);
  assert.equal(decision.verdict, "recommend");
  assert.equal(decision.revisionId, v2.revisionId);
  assert.equal(decision.comparedRevisionId, v1.revisionId);
  assert.equal(decision.unresolved.includes("本轮未取得该版画面接收证据"), false);

  const noticeText = db.prepare("SELECT text FROM messages WHERE role='system_notice' ORDER BY rowid DESC LIMIT 1").pluck().get() as string;
  assert.match(noticeText, /^推荐 v2。v2 画面衔接更干净且无跳剪。\n仍待核实（2 项）：\n- /u);
});

test("S28-V6 [3/3]: prepareRenderProjectArguments 仅在缺省 purpose 且无 reviewInputs 时补 draft，绝不改写显式 production", () => {
  // 1) 缺省 purpose + 无 reviewInputs（含 baseRevisionId 覆写）-> 自动补 purpose:"draft"
  const omittedUpdate = {
    workId: "work-1",
    title: "成片 v2",
    operations: [{
      operationId: "op_render_1",
      outputSlot: "video",
      baseRevisionId: "rev-1",
      inputs: [],
      parameters: { assembly: "ordered_concat", format: "mp4", width: 1280, height: 720, fps: 24, segments: [] },
    }],
  };
  const preparedOmitted = prepareRenderProjectArguments(omittedUpdate) as Record<string, unknown>;
  assert.equal(preparedOmitted.purpose, "draft");

  // 2) 显式 purpose:"production"（即便无 reviewInputs）-> 绝不改写，维持审批门拦截
  const explicitProduction = {
    ...omittedUpdate,
    purpose: "production",
    reviewInputs: [],
  };
  const preparedProd = prepareRenderProjectArguments(explicitProduction);
  assert.equal(preparedProd, explicitProduction);
  assert.equal((preparedProd as Record<string, unknown>).purpose, "production");

  // 3) 缺省 purpose 但携带非空 reviewInputs -> 不擅自降级为 draft
  const withReviewInputs = {
    ...omittedUpdate,
    reviewInputs: [{ groupId: "g1", itemId: "i1", confirmationId: "conf-1", source: { kind: "message_text", text: "ok" } }],
  };
  const preparedWithReview = prepareRenderProjectArguments(withReviewInputs);
  assert.equal(preparedWithReview, withReviewInputs);
  assert.equal((preparedWithReview as Record<string, unknown>).purpose, undefined);

  // 4) 非法字面量 purpose:"final" -> 不静默改写
  const invalidFinal = { ...omittedUpdate, purpose: "final" };
  assert.equal(prepareRenderProjectArguments(invalidFinal), invalidFinal);
});

// ============================================================================
// 审计返修专项回归：P0-1 真实探针 CLI / 零 EPIPE、P1-2 重叠帧裁剪保回执、P2-3 隐式静图/尾镜豁免、P2-4 历史缺 requestId fail-closed
// ============================================================================

test("S28-Audit-P0-1: probeSingleFrontalFaceGeometry 走 --probe-framing-ms CLI 契约，异常退出零 EPIPE，AbortError 绝不吞没", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s28-p0-framing-probe-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const stubOk = path.join(dir, "stub-ok.py");
  await writeFile(stubOk, [
    "import json, sys",
    "args = sys.argv[1:]",
    "assert '--probe-framing-ms' in args and '--target-video' in args and '--threads' in args",
    "ms_idx = args.index('--probe-framing-ms')",
    "assert args[ms_idx + 1] == '1250'",
    "print(json.dumps({'probe_framing': True, 'has_single_frontal_face': True, 'iod': 140.0, 'mouth_y': 740.0, 'frame_height': 1080.0, 'reason_code': 'OK'}))",
  ].join("\n"));

  const okRaw = await probeSingleFrontalFaceGeometry({
    filePath: path.join(dir, "dummy.mp4"),
    timeMs: 1250.4,
    width: 1920,
    height: 1080,
    pythonPath: "python3",
    scriptPath: stubOk,
  });
  assert.deepEqual(okRaw, { iod: 140, mouthY: 740, frameHeight: 1080 });
  assert.deepEqual(computePortraitFramingGeometry(okRaw!), {
    shotScale: "close",
    chestClippedAtBottom: true,
    overlapsBottomSubtitleSafeZone: true,
  });

  // 子进程立即异常退出：因不向 stdin 写缓冲，绝不触发未捕获 EPIPE，优雅返回 null
  const stubCrash = path.join(dir, "stub-crash.py");
  await writeFile(stubCrash, "import sys\nsys.stderr.write('boom\\n')\nsys.exit(1)\n");
  const crashRes = await probeSingleFrontalFaceGeometry({
    filePath: path.join(dir, "dummy.mp4"),
    timeMs: 500,
    width: 1920,
    height: 1080,
    pythonPath: "python3",
    scriptPath: stubCrash,
  });
  assert.equal(crashRes, null);

  // 已中止 AbortSignal 必须抛出 AbortError，绝不吞没
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => probeSingleFrontalFaceGeometry({
      filePath: path.join(dir, "dummy.mp4"),
      timeMs: 500,
      width: 1920,
      height: 1080,
      pythonPath: "python3",
      scriptPath: stubOk,
      signal: ac.signal,
    }),
    (err: unknown) => err instanceof Error && err.name === "AbortError",
  );
});

test("S28-Audit-P1-2: 同请求第 1 批 [1000,3000] + 第 2 批 [1000,5000] 剥离重复 1000ms 后同步裁剪 details，5000ms 收图回执完整确认", () => {
  const fakeImg = (tag: string) => Buffer.from(`img-qc-${tag}`).toString("base64");
  const img1000 = fakeImg("t1000");
  const img3000 = fakeImg("t3000");
  const img5000 = fakeImg("t5000");
  const sha16 = (data: string) => visualImageBlockDigest({ mimeType: "image/jpeg", data });

  const reqId = "req-p1-overlap";
  const seen = new Set<string>();

  const batch1Raw = {
    role: "toolResult",
    toolName: "read_artifact",
    toolCallId: "call-b1",
    details: {
      visualRequestId: reqId,
      revisionId: "rev-v2",
      preparedFrameTimesMs: [1000, 3000],
      visualEvidence: [
        { k: "ev-1000", d: sha16(img1000) },
        { k: "ev-3000", d: sha16(img3000) },
      ],
    },
    content: [
      { type: "text", text: "t=1000ms" },
      { type: "image", mimeType: "image/jpeg", data: img1000 },
      { type: "text", text: "t=3000ms" },
      { type: "image", mimeType: "image/jpeg", data: img3000 },
    ],
  };
  const batch2Raw = {
    role: "toolResult",
    toolName: "read_artifact",
    toolCallId: "call-b2",
    details: {
      visualRequestId: reqId,
      revisionId: "rev-v2",
      preparedFrameTimesMs: [1000, 5000],
      visualEvidence: [
        { k: "ev-1000", d: sha16(img1000) },
        { k: "ev-5000", d: sha16(img5000) },
      ],
    },
    content: [
      { type: "text", text: "t=1000ms" },
      { type: "image", mimeType: "image/jpeg", data: img1000 },
      { type: "text", text: "t=5000ms" },
      { type: "image", mimeType: "image/jpeg", data: img5000 },
    ],
  };
  const batch3AllDupRaw = {
    role: "toolResult",
    toolName: "read_artifact",
    toolCallId: "call-b3",
    details: {
      visualRequestId: reqId,
      revisionId: "rev-v2",
      preparedFrameTimesMs: [1000, 3000],
      visualEvidence: [
        { k: "ev-1000", d: sha16(img1000) },
        { k: "ev-3000", d: sha16(img3000) },
      ],
    },
    content: [
      { type: "image", mimeType: "image/jpeg", data: img1000 },
      { type: "image", mimeType: "image/jpeg", data: img3000 },
    ],
  };

  const p1 = pruneTurnToolResultVisualDuplicates(batch1Raw.content, batch1Raw.details, seen);
  const p2 = pruneTurnToolResultVisualDuplicates(batch2Raw.content, batch2Raw.details, seen);
  const p3 = pruneTurnToolResultVisualDuplicates(batch3AllDupRaw.content, batch3AllDupRaw.details, seen);

  const p2Details = p2.details as { visualEvidence: unknown[]; preparedFrameTimesMs: number[] };
  assert.deepEqual(p2Details.preparedFrameTimesMs, [5000], "重复 1000ms 被剥离后 preparedFrameTimesMs 必须同步裁剪为 [5000]");
  assert.equal(p2Details.visualEvidence.length, 1, "visualEvidence 必须同步裁剪为长度 1");
  const p3Details = p3.details as { visualEvidence: unknown[]; preparedFrameTimesMs: number[] };
  assert.deepEqual(p3Details.preparedFrameTimesMs, [], "全部重复剥离后 preparedFrameTimesMs 必须清空为 []");
  assert.deepEqual(p3Details.visualEvidence, []);

  // 喂入 PiVisualDelivery：验证 batch 2 的 5000ms 经 afterResponse(200) + finish(true) 完整确认，不被 batchSize 错配丢弃
  const delivery = new PiVisualDelivery();
  const confirmedBatch2: Array<{ revisionId: string; timeMs: number | null }> = [];
  delivery.confirmations.set("call-b2", frames => {
    for (const f of frames) confirmedBatch2.push({ revisionId: f.revisionId, timeMs: f.timeMs ?? null });
  });
  delivery.project([
    { ...batch1Raw, content: p1.content, details: p1.details },
    { role: "assistant", content: [] },
    { ...batch2Raw, content: p2.content, details: p2.details },
    { ...batch3AllDupRaw, content: p3.content, details: p3.details },
  ]);
  delivery.beforeRequest({
    messages: [{
      role: "user",
      content: [
        { type: "image_url", image_url: { url: `data:image/jpeg;base64,${img1000}` } },
        { type: "image_url", image_url: { url: `data:image/jpeg;base64,${img3000}` } },
        { type: "image_url", image_url: { url: `data:image/jpeg;base64,${img5000}` } },
      ],
    }],
  });
  delivery.afterResponse(200);
  delivery.finish(true);
  assert.deepEqual(confirmedBatch2, [{ revisionId: "rev-v2", timeMs: 5000 }], "新增 5000ms 真帧收图回执必须完整确认");
  assert.deepEqual(delivery.revisions(reqId), ["rev-v2"]);
});

test("S28-Audit-P2-3 & P2-4: 隐式全片豁免 NON_VIDEO/NO_NARRATION_OVERLAP、显式 segmentIndices 仍阻断；历史缺 receivedRequestByRun 严格 fail-closed", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s28-p2-exempt-failclosed-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  // 1) P2-3: 隐式全片 vs 显式 segmentIndices 对 NON_VIDEO / NO_NARRATION_OVERLAP 的区分
  const videoPath = path.join(dir, "lip-3seg.mp4");
  await makeLipSyncTestVideo(videoPath, 3);
  const facts = await probeVideoFile(videoPath);
  const fps = 24;
  const totalFrames = facts.frameCount ?? frame(facts.videoDurationMs, fps);
  const timelineSegments: DeliveryQcTimelineSegment[] = [
    { shotIndex: 1, segmentId: "seg-1", kind: "video", timelineStartMs: 0, timelineEndMs: 1000, durationMs: 1000, inputSlot: 0, sourceStartMs: 0, sourceBlobDigest: "b0", originalGain: 0, sourceHasAudio: true },
    { shotIndex: 2, segmentId: "seg-2", kind: "image", timelineStartMs: 1000, timelineEndMs: 2000, durationMs: 1000, inputSlot: 1, sourceStartMs: 0, sourceBlobDigest: "b1", originalGain: 0, sourceHasAudio: false },
    { shotIndex: 3, segmentId: "seg-3", kind: "video", timelineStartMs: 2000, timelineEndMs: 3000, durationMs: 1000, inputSlot: 2, sourceStartMs: 0, sourceBlobDigest: "b2", originalGain: 0, sourceHasAudio: false },
  ];
  const f0 = frame(1000, fps) - frame(0, fps);
  const lipAudit: PersistedLipSyncAudit = {
    authorized: true,
    authMode: "turn",
    sourceMessageCount: 1,
    identityConstraint: "reference_image",
    segments: [
      { segmentIndex: 0, startMs: 0, endMs: 1000, status: "applied", activeFrames: f0, protectedFrames: 0, mouthRoi: { x: 132, y: 98, width: 56, height: 32 }, meanSeamL1: 4.5, meanOpenVoicedPx: 6.2, meanOpenSilentPx: 1.0 },
      { segmentIndex: 1, startMs: 1000, endMs: 2000, status: "skipped", activeFrames: 0, protectedFrames: 0, reasonCode: "NON_VIDEO" },
      { segmentIndex: 2, startMs: 2000, endMs: 3000, status: "skipped", activeFrames: 0, protectedFrames: 0, reasonCode: "NO_NARRATION_OVERLAP" },
    ],
  };
  const effVer: EffectVerification = {
    totalFrames,
    checkedFrames: totalFrames,
    unexpected: [],
    semantic: "unverified",
    effects: [
      { kind: "lip", index: 0, requested: [0, f0], generated: [[0, f0]], composited: [[0, f0]], decoded: [[0, f0]], fallback: [], unverified: [] },
      { kind: "lip", index: 1, requested: [f0, frame(2000, fps)], generated: [], composited: [], decoded: [], fallback: [[f0, frame(2000, fps)]], unverified: [] },
      { kind: "lip", index: 2, requested: [frame(2000, fps), frame(3000, fps)], generated: [], composited: [], decoded: [], fallback: [[frame(2000, fps), frame(3000, fps)]], unverified: [] },
    ],
  };
  const baseEffParams = {
    format: "mp4" as const,
    width: 320,
    height: 180,
    fps: 24 as const,
    assembly: "mixed_concat" as const,
    segmentIds: ["seg-1", "seg-2", "seg-3"] as [string, ...string[]],
    segments: [
      { kind: "video" as const, inputSlot: 0, startMs: 0, durationMs: 1000 },
      { kind: "image" as const, inputSlot: 1, durationMs: 1000 },
      { kind: "video" as const, inputSlot: 2, startMs: 0, durationMs: 1000 },
    ] as [
      { kind: "video"; inputSlot: number; startMs: number; durationMs: number },
      ...Array<{ kind: "video"; inputSlot: number; startMs: number; durationMs: number } | { kind: "image"; inputSlot: number; durationMs: number }>,
    ],
  };

  // 隐式全片：NON_VIDEO 与 NO_NARRATION_OVERLAP 免报阻断
  const implicitReport = await inspectDecodedFinalCut({
    filePath: videoPath,
    runId: "run-implicit-exempt",
    facts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments,
    speechWords: [{ startMs: 100, endMs: 700, text: "开场" }],
    lipSync: lipAudit,
    effectParameters: { ...baseEffParams, lipSync: { enabled: true, speakerName: "Host" } },
    effectVerification: effVer,
    constraints: defaultConstraints({ explicitLipSyncRequested: true }),
  });
  assert.equal(
    implicitReport.defects.filter(d => d.code === "lip_sync_risk" && d.severity === "blocking").length,
    0,
    `隐式全片 NON_VIDEO/NO_NARRATION_OVERLAP 应免阻断，实际: ${JSON.stringify(implicitReport.defects)}`,
  );
  assert.equal(implicitReport.lipSyncAudit?.canVerifyWithFrames, true);

  // 显式指定 segmentIndices 包含被跳过段时必须 100% 保持阻断
  const explicitReport = await inspectDecodedFinalCut({
    filePath: videoPath,
    runId: "run-explicit-block",
    facts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments,
    speechWords: [{ startMs: 100, endMs: 700, text: "开场" }],
    lipSync: lipAudit,
    effectParameters: { ...baseEffParams, lipSync: { enabled: true, speakerName: "Host", segmentIndices: [0, 2] } },
    effectVerification: effVer,
    constraints: defaultConstraints({ explicitLipSyncRequested: true }),
  });
  assert.ok(
    explicitReport.defects.some(d => d.code === "lip_sync_risk" && d.severity === "blocking"),
    "显式 segmentIndices 命中 skipped 段必须保持 blocking 阻断",
  );
  assert.equal(explicitReport.lipSyncAudit?.canVerifyWithFrames, false);

  // 2) P2-4: 历史遗留缺少 receivedRequestByRun 的记录必须 fail-closed，拒绝冒充本轮收图证据
  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const now = "2026-12-25T11:00:00.000Z";
  const ownerId = "owner";
  const convId = runtime.service.createConversation(ownerId, { commandId: "create-p24", title: "fail-closed" }).conversation.id;
  const scope = { ownerId, conversationId: convId };
  const workId = createWork(db, now, scope, "短片").id;
  const reqId = newAgentId("req");
  const msgId = newAgentId("msg");
  const artId = newAgentId("art");
  insertMessage(db, now, {
    ...scope, id: msgId, requestId: reqId, text: "请剪辑并核对画面后交付。", role: "user", kind: "chat", state: "completed",
    target: null, references: emptyReferences(), createdSeq: 1, mediaOutboundPolicy: "allow_bound_model",
  });
  insertQueuedRequest(db, now, {
    ...scope, id: reqId, messageId: msgId, text: "请剪辑并核对画面后交付。", commandId: "cmd-p24", target: null, skillId: null,
    queueSeq: 1, modelId: "offline", mediaOutboundPolicy: "allow_bound_model",
  });
  db.prepare("UPDATE requests SET state='running', model_binding_json='{}' WHERE id=?").run(reqId);
  db.prepare(`INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_number, created_seq, created_at, updated_at)
    VALUES (?, ?, ?, '短片', 'video', ?, 0, 1, ?, ?)`).run(artId, convId, ownerId, workId, now, now);
  const runId = "run-p24-1";
  const attId = "att-p24-1";
  const op = { operationId: "op_1", outputSlot: "video", kind: "render", inputs: [], parameters: { assembly: "ordered_concat" } };
  const snap = { type: "local_creation", workId, requestSource: { requestId: reqId, messageId: msgId }, autoQc: true, operations: [op], inputSources: [], finalOutput: { operationId: "op_1", outputSlot: "video" } };
  db.prepare("INSERT INTO production_snapshots(id, spec_json, digest, created_at) VALUES (?, ?, ?, ?)").run(runId, canonicalJson(snap), digestOf(snap), now);
  db.prepare(`INSERT INTO production_runs(id, owner_id, conversation_id, work_id, snapshot_id, title, state, revision, created_seq, created_at, updated_at, source_request_id)
    VALUES (?, ?, ?, ?, ?, '短片', 'succeeded', 1, 1, ?, ?, ?)`).run(runId, ownerId, convId, workId, runId, now, now, reqId);
  const blob = blobs.persist(ownerId, convId, Buffer.from("cut-p24"), "video/mp4", 4000);
  const art = getArtifactRow(db, ownerId, artId)!;
  const rev = insertRevision(db, now, art, null, { title: "短片", kind: "video", content: { format: "media", mimeType: "video/mp4", blobId: blob.id, durationMs: 4000 } }, null, "production_output", null, runId);
  db.prepare("INSERT INTO production_operations(run_id, id, spec_json, state, output_blob_id, output_revision_id) VALUES (?, 'op_1', ?, 'succeeded', ?, ?)").run(runId, canonicalJson(op), blob.id, rev.id);
  db.prepare("INSERT INTO production_attempts(id, run_id, operation_id, ordinal, request_identity, phase, state, reserve_minor) VALUES (?, ?, 'op_1', 1, ?, 'observed', 'succeeded', 0)").run(attId, runId, attId);
  const receipt = { kind: "finishing_qc", ok: true, faststart: true, durationMs: 4000, blockingCodes: [], warningCodes: [], warnings: [], deliveryQc: { runId, checkedAt: now, durationMs: 4000, actionableDefects: [], blockedDefects: [], unverifiedChecks: [] } };
  db.prepare("INSERT INTO production_attempt_outputs(attempt_id, blob_id, digest, exit_code, exit_kind, detail, created_at, updated_at) VALUES (?, ?, ?, 0, 'completed', ?, ?, ?)").run(attId, blob.id, blob.digest, canonicalJson(receipt), now, now);
  enqueueDeliveryQcOnRunTerminal(db, now, runRow(db, runId), [{ artifactId: artId, revisionId: rev.id }]);

  // 模拟旧版升级残留：有 receivedRevisionByRun 与 inspectedFrameTimesByRun，但缺少 receivedRequestByRun
  const cont = findDeliveryQcContinuationForRun(db, runId)!;
  const del = JSON.parse(cont.delegation_json) as ContinuationDelegationPayload;
  del.deliveryQc!.receivedRevisionByRun = { [runId]: rev.id };
  del.deliveryQc!.inspectedFrameTimesByRun = { [runId]: [1500] };
  delete del.deliveryQc!.receivedRequestByRun;
  db.prepare("UPDATE director_continuations SET delegation_json=? WHERE id=?").run(canonicalJson(del), cont.id);

  assert.throws(
    () => recordDeliveryDecision(db, now, reqId, { artifactId: artId, revisionId: rev.id, verdict: "recommend", reason: "旧记录测试" }, []),
    /接收证据/,
    "缺少 receivedRequestByRun 的历史残留记录必须 fail-closed 拒绝推荐",
  );
});
