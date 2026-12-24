import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { prepareTrackedImagePatchOverlay } from "../src/server/agent/region-tracker.js";
import { test } from "node:test";
import {
  buildVisualPatchOverlayFilters, clampVisualPatchesToDuration, projectVisualPatchesOnRecut, validateVisualPatches,
} from "../src/server/agent/finishing-transforms.js";
import { buildLipSyncOverlayFilters } from "../src/server/agent/lip-sync.js";
import type { MixedConcatVisualPatch } from "../src/shared/agent/generated/contracts.js";

function patchAt(timeMs: number): MixedConcatVisualPatch {
  return {
    kind: "image_patch", trackRegion: true, inputSlot: 1, startMs: 1000, endMs: 3000,
    keyframes: [{ timeMs, x: 0, y: 0, width: 0.25, height: 0.25, rotationDeg: 0 }],
  };
}

test("贴片时长检查与重剪往返保留真实跟踪锚和全部 32 个关键帧", () => {
  const full = patchAt(1050);
  for (let i = 1; i < 32; i++) full.keyframes.push({ ...full.keyframes[0], timeMs: 1050 + i * 60, x: i / 100 });
  const original = [patchAt(1800), full];
  validateVisualPatches(original, 128, 128, 3200, { fps: 24 });
  let current = structuredClone(original);
  for (let i = 0; i < 3; i++) {
    current = clampVisualPatchesToDuration(current, 3000)!;
    assert.deepEqual(current, original);
    current = projectVisualPatchesOnRecut(current, [{ startMs: 500, endMs: 3000 }], 500)!;
    assert.deepEqual(current, original);
  }
  assert.deepEqual(projectVisualPatchesOnRecut(current, [
    { startMs: 0, endMs: 1500 }, { startMs: 1500, endMs: 3000 },
  ]), original);
  const shifted = projectVisualPatchesOnRecut(current, [{ startMs: 1300, endMs: 2700 }], 50)!;
  assert.deepEqual(shifted[0]!.keyframes, [{ ...original[0]!.keyframes[0], timeMs: 550 }]);
  assert.deepEqual(clampVisualPatchesToDuration(original, 2000)![0]!.keyframes, original[0]!.keyframes);
});

test("裁切只在截断插值时补边界，保留内部关键帧", () => {
  const patch = patchAt(1200);
  patch.trackRegion = false;
  patch.keyframes.push({ ...patch.keyframes[0], timeMs: 2000, x: 0.5 }, { ...patch.keyframes[0], timeMs: 2800 });
  const out = projectVisualPatchesOnRecut([patch], [{ startMs: 1600, endMs: 2400 }])!;
  assert.deepEqual(out[0]!.keyframes.map(k => [k.timeMs, k.x]), [[0, 0.25], [400, 0.5], [800, 0.25]]);
});

test("口型与跟踪贴片共用帧时钟，连续单帧、非整帧边界和过长叠层逐帧核对", async () => {
  const overlay = { inputIndex: 1, startFrame: 5, endFrame: 29, roiX: 0, roiY: 0 };
  const lip = buildLipSyncOverlayFilters("0:v", [overlay, { ...overlay, inputIndex: 2, startFrame: 29, endFrame: 30, roiX: 16 }], "lip", 24);
  const tracked = await buildVisualPatchOverlayFilters("lip", [
    { ...patchAt(1668), startMs: 1668, endMs: 2659 },
  ], "out", {
    width: 64, height: 64, fps: 24, totalDurationMs: 3000, totalFrames: 72,
    attemptDir: "", addImageInput: assert.fail, imageSlotToInputIndex: () => assert.fail(),
    trackedImageOverlays: new Map([[0, { inputIndex: 3, roiX: 32, roiY: 0, roiW: 16, roiH: 16 }]]),
  });
  const filters = [...lip, ...tracked].join(";");
  assert.doesNotMatch(filters, /between\(n,/);
  const pixels = execFileSync("ffmpeg", [
    "-v", "error", "-filter_complex_threads", "1", "-f", "lavfi", "-i", "color=black:s=64x64:d=3:r=24",
    ...Array(3).fill(["-f", "lavfi", "-i", "color=white:s=16x16:d=2:r=24"]).flat(),
    "-filter_complex", filters, "-map", "[out]", "-pix_fmt", "gray", "-f", "rawvideo", "-",
  ]);
  assert.equal(pixels.length, 72 * 4096);
  for (let f = 0; f < 72; f++) {
    const expected = Buffer.alloc(4096);
    const x = f >= 5 && f < 29 ? 0 : f === 29 ? 16 : f >= 40 && f < 64 ? 32 : -1;
    if (x >= 0) for (let y = 0; y < 16; y++) expected.fill(255, y * 64 + x, y * 64 + x + 16);
    assert.ok(pixels.subarray(f * 4096, (f + 1) * 4096).equals(expected), `帧 ${f}`);
  }
});

test("口型羽化区只混合一次，半透明叠层保留完整供体颜色", () => {
  execFileSync("python3", ["-B", "-c", `
import runpy, sys
import numpy as np
v = runpy.run_path(sys.argv[1])
base = np.full((192, 192, 3), 40, dtype=np.uint8)
donor = base.copy()
donor[134:141, 93:100] = 200
calib = v["calibrate_canonical_mouth"]([base], [])
layer, alpha, _ = v["prepare_mouth_layer"](base, donor, calib, 0.5)
roi = v["project_canonical_mouth_to_roi"](layer, alpha, v["CANON_LE"], v["CANON_RE"], 0, 0, 192, 192)
np.testing.assert_array_equal(roi[137, 96], [200, 200, 200, 128])
assert roi[68, 64, 3] == 0
`, fileURLToPath(new URL("../../../scripts/frame-lip-vision.py", import.meta.url))]);
});

test("同一原画替换不同外观，跨切点保留原画，背景柔化与跟踪同进同退", async t => {
  const attemptDir = await mkdtemp(path.join(tmpdir(), "frame-s27-track-"));
  t.after(() => rm(attemptDir, { recursive: true, force: true }));
  const ref = path.join(attemptDir, "ref.png");
  const source = ["-f", "lavfi", "-i", "testsrc=size=96x96:rate=24:duration=1"];
  const prepare = async (color: string, patchIndex: number) => {
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `color=${color}:s=32x32`, "-frames:v", "1", ref]);
    return prepareTrackedImagePatchOverlay({
      ffmpegPath: "ffmpeg", videoInputArgs: source, videoFilterComplex: "[0:v]trim=start_frame=8:end_frame=15[track_src]",
      frameWidth: 96, frameHeight: 96, fps: 24, startFrame: 5, activeFrames: 12,
      anchorFrameOffset: 5, anchorRun: { startFrame: 8, endFrame: 15 },
      referenceImagePath: ref, referenceImageWidth: 32, referenceImageHeight: 32,
      initialBox: { cx: 48, cy: 48, width: 64, height: 64, rotationDeg: 0 },
      feather: 0, opacity: 1, attemptDir, patchIndex,
    });
  };
  const red = await prepare("red", 0);
  const blue = await prepare("blue", 1);
  assert.deepEqual(red.trackResult, blue.trackResult);
  assert.deepEqual(red.trackResult.frames.filter(f => f.weight > 0).map(f => f.timelineFrame), [8, 9, 10, 11, 12, 13, 14]);
  assert.ok(red.overlayFile && blue.overlayFile);
  const raw = ["-pix_fmt", "yuv420p", "-f", "rawvideo", "-"];
  const base = execFileSync("ffmpeg", ["-v", "error", ...source, ...raw]);
  for (const overlay of [red, blue]) {
    const filters = await buildVisualPatchOverlayFilters("0:v", [
      { ...patchAt(417), startMs: 210, endMs: 707, backdropBlur: 4 },
    ], "out", {
      width: 96, height: 96, fps: 24, totalDurationMs: 1000, totalFrames: 24,
      attemptDir, addImageInput: assert.fail, imageSlotToInputIndex: () => assert.fail(),
      trackedImageOverlays: new Map([[0, { ...overlay, inputIndex: 1 }]]),
    });
    const rendered = execFileSync("ffmpeg", ["-v", "error", "-filter_complex_threads", "1", ...source,
      "-i", overlay.overlayFile!, "-filter_complex", filters.join(";"), "-map", "[out]", ...raw]);
    assert.equal(rendered.length, base.length);
    const stride = 96 * 96 * 1.5;
    for (let f = 0; f < 24; f++) {
      const frame = (buf: Buffer) => buf.subarray(f * stride, (f + 1) * stride);
      if (f >= 8 && f < 15) {
        const idx = 96 * 96 + 24 * 48 + 24;
        const cb = frame(rendered)[idx]!;
        const cr = frame(rendered)[idx + 48 * 48]!;
        assert.ok(overlay === red ? cr > cb : cb > cr, `帧 ${f} 色度 ${cb}/${cr}`);
      } else {
        assert.ok(frame(rendered).equals(frame(base)), `帧 ${f} 应保留原画`);
      }
    }
  }
});
