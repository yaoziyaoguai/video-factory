import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { buildVisualPatchOverlayFilters } from "../src/server/agent/finishing-transforms.js";
import type { PreparedTrackedOverlay } from "../src/server/agent/region-tracker.js";
import { attachEffectWitness, requestedEffects, verifiedCoverage, verifyRenderedEffects } from "../src/server/agent/qc/effect-verification.js";
import { parseFinishingQcReceipt } from "../src/server/agent/finishing-qc.js";
import type { MixedConcatVisualPatch, RenderParameters } from "../src/shared/agent/generated/contracts.js";

const run = promisify(execFile);
const ffmpeg = (...args: string[]) => run("ffmpeg", ["-v", "error", "-y", ...args]);

function makeTrackedPatch(width: number, height: number): MixedConcatVisualPatch {
  return {
    kind: "image_patch",
    inputSlot: 2,
    trackRegion: true,
    startMs: 257,
    endMs: 754,
    keyframes: [{ timeMs: 500, x: 70 / width, y: 50 / height, width: 48 / width, height: 32 / height }],
  };
}

const parameters: Extract<RenderParameters, { assembly: "mixed_concat" }> = {
  assembly: "mixed_concat", format: "mp4", width: 320, height: 180, fps: 24,
  segments: [
    { kind: "video", inputSlot: 0, startMs: 0, durationMs: 257 },
    { kind: "video", inputSlot: 0, startMs: 257, durationMs: 497, originalGain: 0 },
    { kind: "video", inputSlot: 0, startMs: 754, durationMs: 246 },
  ],
  segmentIds: ["a", "b", "c"],
  narration: { inputSlot: 1, timelineStartMs: 0, gain: 1 },
  visualPatches: [makeTrackedPatch(320, 180)],
};

async function fixture(t: TestContext, fault = "", canvas = parameters) {
  const attemptDir = await mkdtemp(path.join(tmpdir(), "s27-effects-"));
  t.after(() => rm(attemptDir, { force: true, recursive: true }));
  const file = path.join(attemptDir, "movie.mp4");
  const overlayFile = path.join(attemptDir, "overlay.mov");
  const sparse = ["sides", "hole", "missing", "other"].includes(fault);
  const alpha = fault === "opaque" ? 1 : fault === "transparent" ? 0 : 0.8;
  const pattern = sparse ? ",geq=r=255:g=255:b=255:a='if(between(X,8,39),0,204)'"
    : fault === "partial" ? ",geq=r=255:g=255:b=255:a='if(gte(N,6),0,204)'" : "";
  await ffmpeg("-f", "lavfi", "-i", `color=white@${alpha}:s=48x32:r=24:d=0.5,format=rgba${pattern}`,
    "-c:v", "png", "-pix_fmt", fault === "opaque" ? "rgb24" : "rgba", overlayFile);

  const frames = Array.from({ length: 12 }, (_, i) => ({
    status: (fault === "partial" && i >= 6 ? "occluded" : "tracked") as "tracked" | "occluded",
    weight: fault === "partial" && i >= 6 ? 0 : 1,
    frameOffset: i,
    timelineFrame: 6 + i,
    cx: fault === "drift" && i > 7 ? 160 : 94,
    cy: 66,
    width: 48,
    height: 32,
    rotationDeg: 0,
    confidence: 1,
    anchorSimilarity: 1,
    previousSimilarity: 1,
    peakMargin: 1,
    cellCoverage: 1,
    videoMeanY: 0,
  }));

  const overlay: PreparedTrackedOverlay = {
    overlayFile,
    roiX: 70,
    roiY: 50,
    roiW: 48,
    roiH: 32,
    trackResult: {
      frames,
      trackedFrames: fault === "partial" ? 6 : 12,
      occludedFrames: fault === "partial" ? 6 : 0,
      ambiguousFrames: 0,
      lowConfidenceFrames: 0,
      meanTrackedConfidence: 1,
    },
  };

  const filterPatch: MixedConcatVisualPatch = {
    ...makeTrackedPatch(canvas.width, canvas.height),
    ...(fault === "flash" ? { endMs: 292 } : {}),
  };
  const trackedPatchFilters = await buildVisualPatchOverlayFilters(
    "base",
    [filterPatch],
    "pre",
    {
      width: canvas.width,
      height: canvas.height,
      fps: 24,
      totalDurationMs: 1000,
      totalFrames: 24,
      attemptDir,
      addImageInput: () => assert.fail("tracked patch must use overlay input"),
      imageSlotToInputIndex: () => assert.fail("tracked patch must use overlay input"),
      trackedImageOverlays: new Map([[0, { inputIndex: 1, roiX: 70, roiY: 50, roiW: 48, roiH: 32 }]]),
    },
  );

  const detail = JSON.stringify({ kind: "finishing_qc", ok: true, warnings: [], frameCount: 24 });
  const trackedOverlays = new Map<number, PreparedTrackedOverlay | null>([[0, overlay]]);
  const input = { parameters: canvas, attemptDir, file, detail, totalFrames: 24, trackedOverlays };
  const graph = [
    "[0:v]settb=1/24,setpts=N[base]",
    ...(fault === "hole" ? ["[base]drawbox=86:58:16:16:white:fill:enable='between(n,6,17)'[pre]"]
      : fault === "other" ? ["[base]drawbox=70:50:8:32:gray:fill:enable='between(n,6,17)'[pre]"]
      : trackedPatchFilters),
    fault === "spill" ? "[pre]drawbox=0:0:20:20:white:fill:enable='eq(n,18)'[effects]" : "[pre]null[effects]",
    "[effects]drawbox=0:150:320:20:white:fill[final]",
  ];
  const args = ["-f", "lavfi", "-i", `color=black:s=${canvas.width}x${canvas.height}:r=24:d=1`, "-i", overlayFile,
    "-filter_complex", graph.join(";"), "-map", "[final]", "-c:v", "libx264", "-crf", "18", "-pix_fmt", "yuv420p", file];
  attachEffectWitness(args, { ...input, beforeLabel: "base", afterLabel: "effects" });
  await ffmpeg(...args);
  if (fault === "replace") await ffmpeg("-f", "lavfi", "-i", "color=black:s=320x180:r=24:d=1", "-c:v", "libx264", file);
  return { input, overlay };
}

for (const fault of ["sides", "hole", "missing", "other"]) {
  test(`透明叠层逐像素归因 ${fault}`, async t => {
    const { input, overlay } = await fixture(t, fault);
    const decode = async (file: string, filter: string) => (await run("ffmpeg", [
      "-v", "error", "-i", file, "-vf", filter, "-pix_fmt", "gray", "-f", "rawvideo", "-",
    ], { encoding: "buffer" })).stdout;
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
  const canvas: typeof parameters = {
    ...parameters,
    width: 962,
    height: 542,
    visualPatches: [makeTrackedPatch(962, 542)],
  };
  for (const mode of ["sides", "hole"]) {
    const { input } = await fixture(t, mode, canvas);
    const detail = await verifyRenderedEffects(input);
    const proof = parseFinishingQcReceipt(detail)!.effectVerification!;
    assert.equal(proof.checkedFrames, 24);
    assert.deepEqual(proof.effects[0]!.decoded, mode === "sides" ? [[6, 18]] : []);
    assert.equal(verifiedCoverage(proof, requestedEffects(canvas)[0]!), mode === "sides", detail);
  }
});

test("透明区内另一个有效贴片的变化不能重复归给跟踪叠层", async t => {
  const canvas: typeof parameters = {
    ...parameters,
    visualPatches: [
      makeTrackedPatch(320, 180),
      {
        kind: "image_patch",
        inputSlot: 2,
        startMs: 250,
        endMs: 750,
        keyframes: [{ timeMs: 250, x: 86 / 320, y: 58 / 180, width: 16 / 320, height: 16 / 180 }],
      },
    ],
  };
  const { input } = await fixture(t, "hole", canvas);
  const detail = await verifyRenderedEffects(input);
  const proof = parseFinishingQcReceipt(detail)!.effectVerification!;
  assert.deepEqual(proof.unexpected, []);
  assert.deepEqual(proof.effects.map(e => e.decoded), [[], [[6, 18]]]);
  assert.equal(verifiedCoverage(proof, requestedEffects(canvas)[0]!), false);
});

test("非首段且切点非整帧，区分旁路、成片及字幕，连续覆盖 [6,18)", async t => {
  const { input } = await fixture(t);
  const detail = await verifyRenderedEffects(input);
  const result = parseFinishingQcReceipt(detail)?.effectVerification;
  assert.equal(result?.checkedFrames, 24, detail);
  assert.equal(result?.semantic, "unverified");
  assert.deepEqual(result?.unexpected, []);
  assert.deepEqual(result?.effects, [{
    kind: "patch", index: 0, requested: [6, 18], generated: [[6, 18]], composited: [[6, 18]], decoded: [[6, 18]], fallback: [], unverified: [],
  }]);
});

for (const fault of ["flash", "opaque", "transparent", "spill", "replace", "drift"]) {
  test(`防误报与漂移拦截 ${fault}`, async t => {
    const { input } = await fixture(t, fault);
    const detail = await verifyRenderedEffects(input);
    const result = parseFinishingQcReceipt(detail)?.effectVerification;
    assert.equal(result?.checkedFrames, 24, detail);
    const item = result!.effects[0]!;
    if (fault === "spill") assert.deepEqual(result!.unexpected, [[18, 19]]);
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

test("取消不写新证据，旁路缺失仍保留旧收据及原始请求，错误区间不得采信", async t => {
  const { input } = await fixture(t);
  const cancelled = await verifyRenderedEffects({ ...input, signal: AbortSignal.abort() });
  assert.equal(cancelled, input.detail);
  const detail = await verifyRenderedEffects(input);
  const parsed = parseFinishingQcReceipt(detail)!;
  assert.equal(parsed.ok, true);
  assert.equal(parsed.frameCount, 24);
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
      ...parameters, width: 1920, height: 1080,
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000 }], segmentIds: ["s"],
      visualPatches: [patch(spans[0]), patch(spans[1]), patch(spans[2])],
    },
    file, attemptDir, totalFrames: 96, trackedOverlays: new Map(),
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
  assert.deepEqual(proof?.unexpected, []);
  assert.deepEqual(proof?.effects.map(e => e.decoded), spans.map(r => [r]));
});

test("局部失锁保护回退与透明帧一致时精确记录，保留已核部分", async t => {
  const { input } = await fixture(t, "partial");
  const detail = await verifyRenderedEffects(input);
  const item = parseFinishingQcReceipt(detail)?.effectVerification?.effects[0];
  assert.deepEqual(item?.generated, [[6, 12]]);
  assert.deepEqual(item?.decoded, [[6, 12]]);
  assert.deepEqual(item?.fallback, [[12, 18]]);
  assert.deepEqual(item?.unverified, []);
});
