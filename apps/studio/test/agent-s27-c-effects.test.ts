import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { buildLipSyncOverlayFilters, type LipSyncOverlayResult } from "../src/server/agent/lip-sync.js";
import { attachEffectWitness, requestedEffects, verifiedCoverage, verifyRenderedEffects } from "../src/server/agent/qc/effect-verification.js";
import { parseFinishingQcReceipt } from "../src/server/agent/finishing-qc.js";
import { openAgentDatabase } from "../src/server/agent/db.js";
import { AgentToolError } from "../src/server/agent/errors.js";
import { inspectDecodedFinalCut } from "../src/server/agent/qc/delivery-qc.js";
import { probeVideoFile } from "../src/server/agent/media-probe.js";
import { resolveRenderNarrationOriginalGain } from "../src/server/agent/render-precheck.js";
import { finalVideoTarget } from "./helpers/creative-work-fixture.js";
import type { MixedConcatVisualPatch, RenderParameters, ToolRenderProject } from "../src/shared/agent/generated/contracts.js";

const run = promisify(execFile);
const ffmpeg = (...args: string[]) => run("ffmpeg", ["-v", "error", "-y", ...args]);
const parameters: Extract<RenderParameters, { assembly: "mixed_concat" }> = {
  assembly: "mixed_concat", format: "mp4", width: 320, height: 180, fps: 24,
  segments: [
    { kind: "video", inputSlot: 0, startMs: 0, durationMs: 257 },
    { kind: "video", inputSlot: 0, startMs: 257, durationMs: 497, originalGain: 0 },
    { kind: "video", inputSlot: 0, startMs: 754, durationMs: 246 },
  ],
  segmentIds: ["a", "b", "c"], narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
  lipSync: { enabled: true, segmentIndices: [1] },
};

async function fixture(t: TestContext, fault = "", canvas = parameters) {
  const attemptDir = await mkdtemp(path.join(tmpdir(), "s27-effects-"));
  t.after(() => rm(attemptDir, { force: true, recursive: true }));
  const file = path.join(attemptDir, "movie.mp4");
  const overlayFile = path.join(attemptDir, "overlay.mov");
  const sparse = ["sides", "hole", "missing", "other"].includes(fault);
  const alpha = fault === "opaque" ? 1 : fault === "transparent" ? 0 : 0.8;
  const pattern = sparse ? ",geq=r=255:g=255:b=255:a='if(between(X,8,39),0,204)'"
    : fault === "texture" ? ",drawbox=12:8:24:16:black:fill"
    : fault === "partial" ? ",fade=t=out:start_frame=5:nb_frames=1:alpha=1" : "";
  await ffmpeg("-f", "lavfi", "-i", `color=white@${alpha}:s=48x32:r=24:d=0.5,format=rgba${pattern}`,
    "-c:v", "png", "-pix_fmt", fault === "opaque" ? "rgb24" : "rgba", overlayFile);
  const overlay: LipSyncOverlayResult = {
    segmentIndex: 1, startFrame: 6, endFrame: 18, activeFrames: 12, roiX: 70, roiY: 50, roiW: 48, roiH: 32,
    overlayFile, reportFile: "", applied: true, status: "applied", warnings: [],
    persistedAudit: { segmentIndex: 1, startMs: 250, endMs: 750, status: "applied", activeFrames: 12, protectedFrames: 0,
      mouthRoi: { x: 70, y: 50, width: 48, height: 32 } },
  };
  if (fault === "partial") {
    overlay.persistedAudit.status = "partial_fallback";
    overlay.persistedAudit.protectedFrames = 6;
    overlay.persistedAudit.activeFrames = 6;
  }
  const detail = JSON.stringify({ kind: "finishing_qc", ok: true, warnings: [], frameCount: 24,
    lipSync: { authorized: true, identityConstraint: fault === "identity" ? "unverified_blocked" : "single_slot", segments: [overlay.persistedAudit] } });
  const input = { parameters: canvas, attemptDir, file, detail, totalFrames: 24, lipOverlays: [overlay], trackedOverlays: new Map() };
  const graph = [
    "[0:v]settb=1/24,setpts=N[base]",
    ...(fault === "hole" ? ["[base]drawbox=86:58:16:16:white:fill:enable='between(n,6,17)'[pre]"]
      : fault === "other" ? ["[base]drawbox=70:50:8:32:gray:fill:enable='between(n,6,17)'[pre]"]
      : buildLipSyncOverlayFilters("base", [{ ...overlay, inputIndex: 1, endFrame: fault === "flash" ? 7 : 18 }], "pre", 24)),
    fault === "spill" ? "[pre]drawbox=0:0:20:20:white:fill:enable='eq(n,18)'[effects]" : "[pre]null[effects]",
    "[effects]drawbox=0:150:320:20:white:fill[final]",
  ];
  const args = ["-f", "lavfi", "-i", `color=black:s=${canvas.width}x${canvas.height}:r=24:d=1`, "-i", overlayFile,
    "-filter_complex", graph.join(";"), "-map", "[final]", "-c:v", "libx264", "-crf", "18", "-pix_fmt", "yuv420p", file];
  attachEffectWitness(args, { ...input, beforeLabel: "base", afterLabel: "effects" });
  await ffmpeg(...args);
  if (fault === "replace") await ffmpeg("-f", "lavfi", "-i", "color=black:s=320x180:r=24:d=1", "-c:v", "libx264", file);
  return input;
}

for (const fault of ["sides", "hole", "missing", "other"]) {
  test(`透明叠层逐像素归因 ${fault}`, async t => {
    const input = await fixture(t, fault);
    const overlay = input.lipOverlays[0]!;
    const decode = async (file: string, filter: string) => (await run("ffmpeg", [
      "-v", "error", "-i", file, "-vf", filter, "-pix_fmt", "gray", "-f", "rawvideo", "-",
    ], { encoding: "buffer" })).stdout;
    // 独立按原分辨率统计成片变化与 alpha 的交集，不使用核验器的采样逻辑。
    const alpha = await decode(overlay.overlayFile!, "alphaextract");
    const movie = await decode(input.file, "trim=start_frame=6:end_frame=18,crop=48:32:70:50,extractplanes=y");
    assert.equal(alpha.length, 12 * 48 * 32);
    assert.equal(movie.length, alpha.length);
    const changed = movie.filter(y => y > 32).length;
    const intersection = movie.filter((y, i) => y > 32 && alpha[i]! > 0).length;
    assert.ok(changed > 0 && alpha.some(a => a > 0));
    assert.equal(intersection > 0, fault !== "hole");
    t.diagnostic(`alpha=${alpha.filter(a => a > 0).length} changed=${changed} intersection=${intersection}`);
    if (fault === "missing") overlay.overlayFile = null;
    const detail = await verifyRenderedEffects(input);
    const proof = parseFinishingQcReceipt(detail)!.effectVerification!;
    const item = proof.effects[0]!;
    assert.equal(proof.checkedFrames, 24);
    assert.deepEqual(item.generated, fault === "missing" ? [] : [[6, 18]]);
    assert.deepEqual(item.composited, fault === "sides" ? [[6, 18]] : []);
    assert.deepEqual(item.decoded, fault === "sides" ? [[6, 18]] : []);
    assert.deepEqual(item.unverified, fault === "sides" ? [] : [[6, 18]]);
    assert.equal(verifiedCoverage(proof, requestedEffects(parameters)[0]!), fault === "sides");
    if (fault === "hole") assert.deepEqual(proof.unexpected, [[6, 18]]);
  });
}

test("降采样对齐画布与叠层的原始像素，非整倍尺寸不跨透明区归因", async t => {
  const canvas = { ...parameters, width: 962, height: 542 };
  for (const mode of ["sides", "hole"]) {
    const detail = await verifyRenderedEffects(await fixture(t, mode, canvas));
    const proof = parseFinishingQcReceipt(detail)!.effectVerification!;
    assert.equal(proof.checkedFrames, 24);
    assert.deepEqual(proof.effects[0]!.decoded, mode === "sides" ? [[6, 18]] : []);
    assert.equal(verifiedCoverage(proof, requestedEffects(canvas)[0]!), mode === "sides", detail);
  }
});

test("透明区内另一个有效效果的变化不能重复归给口型", async t => {
  const canvas: typeof parameters = {
    ...parameters,
    visualPatches: [{ kind: "image_patch", inputSlot: 2, startMs: 250, endMs: 750,
      keyframes: [{ timeMs: 250, x: 86 / 320, y: 58 / 180, width: 16 / 320, height: 16 / 180 }] }],
  };
  const detail = await verifyRenderedEffects(await fixture(t, "hole", canvas));
  const proof = parseFinishingQcReceipt(detail)!.effectVerification!;
  assert.deepEqual(proof.unexpected, []);
  assert.deepEqual(proof.effects.map(e => e.decoded), [[], [[6, 18]]]);
  assert.equal(verifiedCoverage(proof, requestedEffects(canvas)[0]!), false);
});

test("非首段且切点非整帧，区分旁路、成片及字幕，连续覆盖 [6,18)", async t => {
  const input = await fixture(t);
  const detail = await verifyRenderedEffects(input);
  const result = parseFinishingQcReceipt(detail)?.effectVerification;
  assert.equal(result?.checkedFrames, 24, detail);
  assert.equal(result.semantic, "unverified");
  assert.deepEqual(result.unexpected, []);
  assert.deepEqual(result.effects, [{
    kind: "lip", index: 1, requested: [6, 18], generated: [[6, 18]], composited: [[6, 18]], decoded: [[6, 18]], fallback: [], unverified: [],
  }]);
});

for (const fault of ["flash", "opaque", "transparent", "spill", "replace", "identity"]) {
  test(`防误报 ${fault}`, async t => {
    const input = await fixture(t, fault);
    const detail = await verifyRenderedEffects(input);
    const result = parseFinishingQcReceipt(detail)?.effectVerification;
    assert.equal(result?.checkedFrames, 24, detail);
    const item = result.effects[0]!;
    if (fault === "spill") assert.deepEqual(result.unexpected, [[18, 19]]);
    else if (fault === "flash") {
      assert.deepEqual(item.generated, [[6, 18]]);
      assert.deepEqual(item.decoded, [[6, 7]]);
      assert.deepEqual(item.unverified, [[7, 18]]);
    } else {
      assert.deepEqual(item.decoded, []);
      assert.deepEqual(item.unverified, [[6, 18]]);
    }
    assert.ok(parseFinishingQcReceipt(detail)?.warnings.length);
  });
}

test("跟踪帧、非首帧锚点与叠层位置必须一致，漂移不能取得覆盖证据", async t => {
  for (const mode of ["normal", "sides", "hole", "drift"]) {
    const input = await fixture(t, mode);
    const { overlayFile, roiX, roiY, roiW, roiH } = input.lipOverlays[0]!;
    const frames = Array.from({ length: 12 }, (_, i) => ({
      status: "tracked" as const, weight: 1, frameOffset: i, timelineFrame: 6 + i,
      cx: mode === "drift" && i > 7 ? 160 : 94, cy: 66, width: 48, height: 32, rotationDeg: 0,
      confidence: 1, refSimilarity: 1, anchorSimilarity: 1, previousSimilarity: 1, peakMargin: 1, cellCoverage: 1, videoMeanY: 0,
    }));
    const detail = await verifyRenderedEffects({
      ...input, lipOverlays: [], detail: JSON.stringify({ kind: "finishing_qc", ok: true, frameCount: 24, warnings: [] }),
      parameters: {
        ...parameters, lipSync: false,
        visualPatches: [{ kind: "image_patch", inputSlot: 2, trackRegion: true, startMs: 257, endMs: 754,
          keyframes: [{ timeMs: 500, x: 70 / 320, y: 50 / 180, width: 48 / 320, height: 32 / 180 }] }],
      },
      trackedOverlays: new Map([[0, { overlayFile, roiX, roiY, roiW, roiH, trackResult: {
        frames, initialRefSimilarity: 1, trackedFrames: 12, occludedFrames: 0, ambiguousFrames: 0,
        lowConfidenceFrames: 0, meanTrackedConfidence: 1,
      } }]]),
    });
    const proof = parseFinishingQcReceipt(detail)?.effectVerification;
    assert.equal(proof?.effects[0]?.kind, "patch");
    assert.deepEqual(proof.effects[0].decoded, mode === "normal" || mode === "sides" ? [[6, 18]] : []);
    assert.equal(proof.semantic, "unverified");
  }
});

test("取消不写新证据，旁路缺失仍保留旧收据及原始请求，错误区间不得采信", async t => {
  const input = await fixture(t);
  const cancelled = await verifyRenderedEffects({ ...input, signal: AbortSignal.abort() });
  assert.equal(cancelled, input.detail);
  const detail = await verifyRenderedEffects(input);
  const parsed = parseFinishingQcReceipt(detail)!;
  assert.deepEqual(parsed.lipSync, JSON.parse(input.detail).lipSync);
  const evidence = parsed.effectVerification!;
  assert.equal(evidence.checkedFrames, 0);
  assert.deepEqual(evidence.effects[0]!.unverified, [[6, 18]]);
  assert.deepEqual(evidence.effects[0]!.decoded, []);
  evidence.effects[0]!.decoded = [[6, 18.1]];
  assert.equal(parseFinishingQcReceipt(JSON.stringify(parsed)), null);
});

test("1080p 动态底片叠加多段贴片，主输出独立解码核查边界和连续性", async t => {
  const attemptDir = await mkdtemp(path.join(tmpdir(), "s27-scaled-"));
  t.after(() => rm(attemptDir, { force: true, recursive: true }));
  const file = path.join(attemptDir, "movie.mp4");
  const spans = [[0, 24], [37, 65], [70, 96]] as const;
  const patch = ([a, b]: readonly [number, number]): MixedConcatVisualPatch => ({
    kind: "image_patch", inputSlot: 2, startMs: Math.round(a * 1000 / 24), endMs: Math.round(b * 1000 / 24),
    keyframes: [{ timeMs: Math.round(a * 1000 / 24), x: 0.5, y: 0.5, width: 0.05, height: 0.05 }],
  });
  const input: Parameters<typeof verifyRenderedEffects>[0] = {
    parameters: {
      ...parameters, width: 1920, height: 1080, lipSync: false,
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000 }], segmentIds: ["s"],
      visualPatches: [patch(spans[0]), patch(spans[1]), patch(spans[2])],
    },
    file, attemptDir, totalFrames: 96, lipOverlays: [], trackedOverlays: new Map(),
    detail: JSON.stringify({ kind: "finishing_qc", ok: true, warnings: [], frameCount: 96 }),
  };
  const args = ["-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=24:d=4",
    "-filter_complex", "[0:v]settb=1/24,setpts=N[base];[base]drawbox=960:540:96:54:white:fill:enable='between(n,0,23)+between(n,37,64)+between(n,70,95)'[out]",
    "-map", "[out]", "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-threads", "2", "-pix_fmt", "yuv420p", file];
  attachEffectWitness(args, { ...input, beforeLabel: "base", afterLabel: "out" });
  await ffmpeg(...args);
  const start = performance.now();
  const detail = await verifyRenderedEffects(input);
  t.diagnostic(`1080p / 96 frames verify ${Math.round(performance.now() - start)} ms`);
  const proof = parseFinishingQcReceipt(detail)?.effectVerification;
  assert.equal(proof?.checkedFrames, 96, detail);
  assert.deepEqual(proof.unexpected, []);
  assert.deepEqual(proof.effects.map(e => e.decoded), spans.map(r => [r]));
});

test("历史 applied 缺少技术证据，即使提供了嘴部位置也不能认证", async t => {
  const input = await fixture(t, "texture");
  const facts = await probeVideoFile(input.file);
  const audit = parseFinishingQcReceipt(input.detail)!.lipSync!;
  const report = await inspectDecodedFinalCut({
    runId: "render-1", filePath: input.file, facts, blackIntervals: [], silenceIntervals: [], allSilent: false,
    expectAudio: false, lipSync: audit, effectParameters: input.parameters,
    constraints: {
      visualFramesAllowed: true, explicitVisualReviewRequested: false, transcriptAllowed: false, outboundRestricted: false,
      ambiguousVisualTime: false, allowedFrameTimesMs: [], allowedFrameRangesMs: [], forbidsLocalCheck: false,
      watchOnly: false, confirmFirst: false, preserveOriginalAudio: false,
      lockedShotIndices: [], lockedRangesMs: [], lockedSegmentIds: [], reason: "本地测试",
    },
  });
  assert.equal(report.lipSyncAudit?.status, "technical_unverified");
  assert.equal(report.lipSyncAudit.appliedSegments, 0);
  assert.equal(report.lipSyncAudit.canVerifyWithFrames, false);
  assert.equal(report.verificationBoundary.lipSyncCertified, false);
});

test("空局改范围不能绕过当前操作授权，显式关闭不能继承选项里的启用值", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "s27-lip-"));
  const db = openAgentDatabase(dir);
  t.after(async () => { db.close(); await rm(dir, { force: true, recursive: true }); });
  const project: ToolRenderProject = {
    workId: "work", title: "测试", scope: "本地", purpose: "draft", reviewInputs: [], inputSources: [],
    operations: [{ operationId: "mix", outputSlot: "video", inputs: [], parameters, target: finalVideoTarget() }],
  };
  const options = { ownerId: "own", conversationId: "conv", requestId: "missing", patchTargetSegmentIndices: new Set<number>() };
  const index = { blobIdByRefKey: new Map() };
  assert.throws(
    () => resolveRenderNarrationOriginalGain(db, project, new Map(), index, options),
    (error: unknown) => error instanceof AgentToolError && error.code === "INVALID_INPUT"
      && (error.message === "INVALID_INPUT: 未核实真实用户授权，已关闭口型替换。"
        || error.message === "INVALID_INPUT: 当前请求归属或状态不允许启用同人口型同步。"),
  );
  project.operations[0].parameters = { ...parameters, lipSync: false };
  assert.equal(resolveRenderNarrationOriginalGain(db, project, new Map(), index, { ...options, lipSync: true }), project);
});


test("局部保护回退与透明帧一致时精确记录，保留已核部分", async t => {
  const detail = await verifyRenderedEffects(await fixture(t, "partial"));
  const item = parseFinishingQcReceipt(detail)?.effectVerification?.effects[0];
  assert.deepEqual(item?.generated, [[6, 12]]);
  assert.deepEqual(item.decoded, [[6, 12]]);
  assert.deepEqual(item.fallback, [[12, 18]]);
  assert.deepEqual(item.unverified, []);
});
