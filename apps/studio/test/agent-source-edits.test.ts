import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { exportTimeline } from "../src/server/agent/edit-timeline.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { probeVideoFile } from "../src/server/agent/media-probe.js";
import { validatorFor } from "../src/server/agent/validate.js";
import { alignSpeechToPicture } from "../src/server/agent/subtitle-service.js";
import { projectCues } from "../src/server/agent/subtitle-track.js";
import type { MixedConcatSegments, RenderFrameRate } from "../src/shared/agent/generated/contracts.js";
import { buildLocalRuntime } from "./helpers/native-render.js";
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { admitLocalIntent } from "./helpers/tool-args.js";

const run = promisify(execFile);
async function markers(file: string) {
  const { stderr } = await run("ffmpeg", ["-hide_banner", "-xerror", "-i", file,
    "-vf", "blackdetect=d=0.03:pic_th=0.99:pix_th=0.02", "-af", "silencedetect=noise=-40dB:d=0.04", "-f", "null", "-"]);
  const times = (pattern: RegExp) => Array.from(stderr.matchAll(pattern), match => Math.round(Number(match[1]) * 1000));
  return { image: times(/black_start:([\d.]+)/g), sound: times(/silence_start: ([\d.]+)/g) };
}
const cuts = (durationMs: number, n = 24) => Array.from({ length: n }, (_, i) => ({
  kind: "video", inputSlot: 0, startMs: 2000 * i, durationMs, originalGain: 1,
})) as MixedConcatSegments;

test("画面晚于音轨 44ms 时，首词和后续词都换算到画面时轴", () => {
  const timing = { starts: [20], ends: [1600], words: [
    { text: "不", offsetMs: 20, durationMs: 200 }, { text: "是", offsetMs: 1044, durationMs: 556 },
  ] };
  assert.deepEqual(alignSpeechToPicture(timing, 44), { starts: [0], ends: [1556], words: [
    { text: "不", offsetMs: 0, durationMs: 176 }, { text: "是", offsetMs: 1000, durationMs: 556 },
  ] });
});

test("原片位置与片长、槽位与段数相互独立", () => {
  const check = validatorFor("MixedConcatSegments");
  assert.ok(check([{ ...cuts(12000)[0], startMs: 1900000 }]).ok);
  assert.ok(check(cuts(441000, 1)).ok);
  assert.ok(!check(cuts(1800001, 1)).ok);
  assert.ok(check(cuts(1100, 36)).ok);
  assert.ok(!check(cuts(1100, 37)).ok);
  assert.ok(check([{ ...cuts(1100)[0], inputSlot: 35 }]).ok);
  assert.ok(!check([{ ...cuts(1100)[0], inputSlot: 36 }]).ok);
});

test("没有词对齐的旧字幕横跨删减时要求校对，不重复整句", () => {
  assert.throws(() => projectCues([{ id: "phrase", startMs: 0, endMs: 4000, text: "前半句和后半句" }], "a", {
    assembly: "mixed_concat", segments: [cuts(1200)[0], { ...cuts(1200)[0], startMs: 2800, kind: "video" }],
  }, new Map([[0, "a"]])), /校对/);
});

test("真实渲染：逐切点检查画面和原声，尾段不可用总时长冒充", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-sync-"));
  const runtime = await buildLocalRuntime(dir);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });
  const file = path.join(dir, "source.mp4");
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=white:s=640x360:r=24:d=48,drawbox=color=black:t=fill:enable='gte(mod(t,2),1)'",
    "-f", "lavfi", "-i", "sine=f=523:r=48000:d=48,asetnsamples=n=480,volume=0:enable='gte(mod(t,2),1)'",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", file]);
  const original = await markers(file);
  assert.equal(original.image.length, 24);
  assert.deepEqual(original.image, original.sound);
  async function render(fps: RenderFrameRate, durationMs: number, timed: boolean) {
    const id = `${fps}-${durationMs}-${timed}`;
    const scope = { ownerId: "local-owner", conversationId: runtime.service.createConversation("local-owner", { commandId: id, title: id }).conversation.id };
    const work = seedConfirmedWork(runtime.database, "2026-10-28T00:00:00.000Z", scope);
    const save = async (input: string, mime: string, ms: number) => {
      const blob = await runtime.production!.blobs.persistFromFileAsync(scope.ownerId, scope.conversationId, input, mime, ms);
      return { kind: "blob" as const, blobId: blob.id, digest: blob.digest };
    };
    const video = await save(file, "video/mp4", 48000);
    const segments = cuts(durationMs);
    const videoOnly = segments.map(({ inputSlot, durationMs, kind }, i) => ({ inputSlot, durationMs, kind, startMs: i * 2000 })) as typeof segments;
    const voice = path.join(dir, `${id}.wav`);
    if (timed) await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=r=48000:d=1", voice]);
    const canvas = { format: "mp4" as const, fps, width: 640, height: 360 };
    const { run: admitted } = await admitLocalIntent(runtime, scope, {
      workId: work.workId, title: id, scope: "逐帧检查", purpose: "production", inputSources: [], reviewInputs: [work.reviewInput], outputTarget: finalVideoTarget(),
      operations: [{ kind: "render", model: null, operationId: "render", outputSlot: "final", maxCreateAttempts: 1,
        inputs: timed ? [video, await save(voice, "audio/wav", 1000)] : [video],
        parameters: timed ? { ...canvas, assembly: "timed_narrated_concat", narrationInputSlot: 1, segments: videoOnly }
          : { ...canvas, assembly: "mixed_concat", segmentIds: segments.map((_, i) => `cut-${i}`) as [string, ...string[]], segments } }],
      finalOutput: { operationId: "render", outputSlot: "final" }, maxSpend: { currency: "CNY", amountMinor: 0 },
    });
    for (let i = 0; i < 8 && runtime.service.getRun(scope.ownerId, admitted.id).state !== "succeeded"; i++) await runtime.worker!.pollOnce();
    const completed = runtime.service.getRun(scope.ownerId, admitted.id);
    assert.equal(completed.state, "succeeded", JSON.stringify(completed.operations));
    const ref = completed.outputRevisions.at(-1)!;
    const { content } = runtime.service.readRevision(scope.ownerId, ref.artifactId, ref.revisionId);
    assert.ok(content.format === "media");
    const output = runtime.service.readBlob(scope.ownerId, content.blobId).path;
    const { image, sound } = await markers(output);
    const facts = await probeVideoFile(output);
    t.diagnostic(JSON.stringify({ id, image, sound, duration: facts.durationMs, digest: video.digest, state: completed.state }));
    if (process.env.FRAME_TEST_EXPORT_DIR) {
      await copyFile(file, path.join(process.env.FRAME_TEST_EXPORT_DIR, "source.mp4"));
      await copyFile(output, path.join(process.env.FRAME_TEST_EXPORT_DIR, `${id}.mp4`));
    }
    if (fps === 24 && !timed) {
      const timeline = await exportTimeline(runtime.database, runtime.production!.blobs, scope.ownerId, admitted.id, "otio", ref.revisionId);
      const archive = path.join(dir, `${id}.zip`);
      await pipeline(timeline, createWriteStream(archive));
      const project = JSON.parse((await run("unzip", ["-p", archive, "Frame.otio"])).stdout);
      const clips = project.tracks.children[0].children;
      assert.equal(clips.length, 24);
      let at = 0;
      for (const [i, clip] of clips.entries()) {
        assert.equal(clip.source_range.start_time.value, 48 * i);
        assert.equal(clip.source_range.start_time.rate, fps);
        assert.equal(Math.round(1000 + at * 1000 / fps), image[i], `工程剪点 ${i + 1}`);
        at += clip.source_range.duration.value;
      }
      assert.equal(at, Math.round(fps * 24 * durationMs / 1000));
      if (process.env.FRAME_TEST_EXPORT_DIR) await copyFile(archive, path.join(process.env.FRAME_TEST_EXPORT_DIR, `${id}.zip`));
    }
    assert.equal(image.length, 24);
    if (!timed) assert.equal(sound.length, 24);
    assert.ok(Math.abs(facts.durationMs - 24 * durationMs) <= 1000 / fps);
    image.forEach((ms, i) => {
      const expected = 1000 + i * durationMs;
      if (!timed) assert.ok(Math.abs(sound[i]! - expected) <= 1);
      assert.ok(Math.abs(ms - expected) <= 1000 / fps, `剪点 ${i + 1}: ${ms} vs ${expected}`);
      if (fps === 24 && !timed) assert.ok(Math.abs(ms - sound[i]!) <= (durationMs === 1125 ? 0 : 17));
    });
  }
  for (const [fps, ms, timed] of [[24, 1100, false], [24, 1125, false], [24, 1100, true], [25, 1100, false], [30, 1110, false], [60, 1110, false]] as const)
    await t.test(`${fps}fps × ${ms}ms ${timed ? "旁白" : "原声"}`, () => render(fps, ms, timed));
});
