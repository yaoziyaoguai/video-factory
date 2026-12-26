import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { nextSeq } from "../src/server/agent/conversation-store.js";
import { disposeEffectSnapshot, RenderEffectPool, RenderEffects } from "../src/server/agent/local-render-effects.js";
import { probeRenderInputs } from "../src/server/agent/media-probe.js";
import { resolveRunFinalOutput, runRow, snapshotFor } from "../src/server/agent/production-store.js";
import {
  prepareTrackedImagePatchOverlay,
  trackRegionSequence,
  type PreparedTrackedOverlay,
} from "../src/server/agent/region-tracker.js";
import type { LocalRenderOperation, RenderParameters, ReviewTarget, ToolRenderProject } from "../src/shared/agent/generated/contracts.js";
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

async function workspace(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "s27-b-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const scope = { owner_id: "owner", conversation_id: "c", work_id: "work", id: "before", remix_of_run_id: null };
const op: LocalRenderOperation = {
  operationId: "op", kind: "render", model: null, outputSlot: "final",
  inputs: [{ kind: "artifact_revision", artifactId: "a", revisionId: "v", digest: "digest" }],
  parameters: { format: "mp4", width: 640, height: 360, fps: 24, assembly: "mixed_concat",
    segmentIds: ["first"], segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 1000 }] },
  target: { groupId: "g", itemId: "i", baseRevisionId: null },
};
const input = { operation: op, resolvedInputs: [{ slot: 0, blobId: "blob", digest: "data" }] };
const child = { ...scope, id: "after", remix_of_run_id: scope.id };

test("真实 FFmpeg 锚前跨批与逐帧基准一致，局改沿用压缩叠层，重建文件与旧目录无关", async t => {
  const root = await workspace(t);
  const ref = path.join(root, "ref.png");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=green:s=32x32", "-frames:v", "1", ref]);
  const source = ["-f", "lavfi", "-i", "testsrc=size=96x96:rate=24:duration=1.5"];
  const initialBox = { cx: 48, cy: 48, width: 64, height: 64, rotationDeg: 0 };
  const params = {
    ffmpegPath: "ffmpeg", videoInputArgs: source, videoFilterComplex: "[0:v]null[track_src]",
    frameWidth: 96, frameHeight: 96, fps: 24, startFrame: 15, activeFrames: 36, anchorFrameOffset: 27,
    referenceImagePath: ref, referenceImageWidth: 32, referenceImageHeight: 32, initialBox,
    feather: 0, opacity: 1, patchIndex: 0,
  };
  const raw = execFileSync("ffmpeg", ["-v", "error", ...source, "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
  const expected = trackRegionSequence({
    framesRgb: Array.from({ length: 36 }, (_, i) => raw.subarray(i * 27648, (i + 1) * 27648)),
    frameWidth: 96, frameHeight: 96, initialBox, startTimelineFrame: 15, anchorFrameIndex: 27,
  });
  const before = path.join(root, "old");
  await mkdir(before);
  const prev = new RenderEffects(scope, input, before, "ffmpeg");
  const key = prev.key("track", [0], [ref], params);
  assert.ok(key);
  const cold = await prev.prepare(undefined, key, () => prepareTrackedImagePatchOverlay({ ...params, attemptDir: before }), assert.fail);
  assert.deepEqual(cold.trackResult, expected);
  assert.ok(cold.overlayFile);
  const bytes = await readFile(cold.overlayFile);
  await rm(before, { recursive: true });
  const now = new RenderEffects(child, input, root, "ffmpeg");
  let hits = 0;
  const warm = await now.prepare(prev.snapshot, now.key("track", [0], [ref], params), async (): Promise<typeof cold> => assert.fail(), () => hits++);
  assert.equal(hits, 1);
  assert.deepEqual(warm.trackResult, expected);
  assert.ok(warm.overlayFile);
  assert.deepEqual(await readFile(warm.overlayFile), bytes);
  const signal = AbortSignal.abort();
  await assert.rejects(now.prepare(prev.snapshot, key, async () => cold, assert.fail, signal), { name: "AbortError" });
  for (const changed of [{ anchorFrameOffset: 26 }, { videoFilterComplex: "[0:v]hflip[track_src]" }, { fps: 25 }, { opacity: 0 }]) {
    assert.notEqual(now.key("track", [0], [ref], { ...params, ...changed }), key);
  }
  for (const changed of [{ owner_id: "o" }, { conversation_id: "d" }, { work_id: "w" }]) {
    assert.notEqual(new RenderEffects({ ...child, ...changed }, input, root, "ffmpeg").key("track", [0], [ref], params), key);
  }
  const revised = structuredClone(input);
  Object.assign(revised.operation.inputs[0]!, { revisionId: "other" });
  assert.notEqual(new RenderEffects(child, revised, root, "ffmpeg").key("track", [0], [ref], params), key);
  await writeFile(ref, Buffer.alloc((await readFile(ref)).length));
  assert.notEqual(now.key("track", [0], [ref], params), key);
});

test("RenderEffects 受控磁盘缓存零堆缓冲、硬链接跨版独立、SHA-256 防篡改与 RenderEffectPool 淘汰", async t => {
  const root = await workspace(t);
  const cacheRoot = path.join(root, ".effects-cache");
  const d1 = path.join(root, "a1");
  const d2 = path.join(root, "a2");
  const d3 = path.join(root, "a3");
  await Promise.all([mkdir(d1), mkdir(d2), mkdir(d3)]);

  const refFile = path.join(d1, "ref-patch.png");
  const ov1 = path.join(d1, "vpatch-tracked-0.mov");
  await writeFile(refFile, "patch-ref-bytes");
  await writeFile(ov1, "disk-encoded-overlay-bytes");
  const coldTrack: PreparedTrackedOverlay = {
    overlayFile: ov1,
    roiX: 10,
    roiY: 12,
    roiW: 40,
    roiH: 30,
    trackResult: {
      frames: [{
        status: "tracked",
        weight: 1,
        frameOffset: 0,
        timelineFrame: 24,
        cx: 30,
        cy: 27,
        width: 40,
        height: 30,
        rotationDeg: 0,
        confidence: 0.96,
        anchorSimilarity: 0.96,
        previousSimilarity: 0.96,
        peakMargin: 0.4,
        cellCoverage: 1,
        videoMeanY: 120,
      }],
      trackedFrames: 1,
      occludedFrames: 0,
      ambiguousFrames: 0,
      lowConfidenceFrames: 0,
      meanTrackedConfidence: 0.96,
    },
  };

  const e1 = new RenderEffects(scope, input, d1, "ffmpeg", { cacheRoot });
  const k1 = e1.key("track", [0], [refFile], { activeFrames: 24 });
  assert.ok(k1);
  await e1.prepare(undefined, k1, async () => coldTrack, assert.fail);
  const saved1 = e1.snapshot.layers.get(k1)!;
  assert.equal(saved1.mov, undefined);
  assert.ok(saved1.movFile && existsSync(saved1.movFile));

  // v1 -> v2 平移重定位，并删除 v1 目录后 v2 -> v3 仍完整命中。
  const recent = new Map([[e1.snapshot.runId, e1.snapshot]]);
  const e2 = new RenderEffects(child, input, d2, "ffmpeg", { cacheRoot });
  let hits = 0;
  const warm2 = await e2.prepare(recent, k1, async (): Promise<PreparedTrackedOverlay> => assert.fail(), () => hits++, undefined, {
    overlayFile: path.join(d2, "vpatch-tracked-2.mov"),
    relocate: cached => ({
      ...cached,
      trackResult: {
        ...cached.trackResult,
        frames: cached.trackResult.frames.map(st => ({ ...st, timelineFrame: 72 + st.frameOffset })),
      },
    }),
  });
  assert.equal(hits, 1);
  assert.equal(warm2.trackResult.frames[0]?.timelineFrame, 72);
  assert.equal(warm2.overlayFile, path.join(d2, "vpatch-tracked-2.mov"));
  assert.equal(await readFile(warm2.overlayFile!, "utf8"), "disk-encoded-overlay-bytes");

  await disposeEffectSnapshot(e1.snapshot);
  assert.equal(existsSync(e1.snapshot.cacheDir!), false);

  const v3Scope = { ...scope, id: "v3", remix_of_run_id: child.id };
  const e3 = new RenderEffects(v3Scope, input, d3, "ffmpeg", { cacheRoot });
  const warm3 = await e3.prepare(e2.snapshot, k1, async (): Promise<PreparedTrackedOverlay> => assert.fail(), () => hits++, undefined, {
    overlayFile: path.join(d3, "vpatch-tracked-1.mov"),
  });
  assert.equal(hits, 2);
  assert.equal(await readFile(warm3.overlayFile!, "utf8"), "disk-encoded-overlay-bytes");

  // 篡改磁盘缓存 .mov 必须被 SHA-256 拦截并自动回退冷计算，不调用 onHit。
  const cachedMov3 = e3.snapshot.layers.get(k1)!.movFile!;
  await writeFile(cachedMov3, "tampered-corrupt-bytes");
  const d4 = path.join(root, "a4");
  await mkdir(d4);
  const e4 = new RenderEffects({ ...scope, id: "v4", remix_of_run_id: "v3" }, input, d4, "ffmpeg", { cacheRoot });
  let coldCalled = 0;
  const ov4 = path.join(d4, "fresh.mov");
  await writeFile(ov4, "recomputed");
  const recomputed = await e4.prepare(e3.snapshot, k1, async () => {
    coldCalled++;
    return { ...coldTrack, overlayFile: ov4 };
  }, assert.fail);
  assert.equal(coldCalled, 1);
  assert.equal(await readFile(recomputed.overlayFile!, "utf8"), "recomputed");

  // RenderEffectPool 保留最近 3 版：v1 -> v2 -> v3 后退回以 v1 为父版改 v4 仍命中 v1，提交 v4 后淘汰最老 v1。
  await e4.discard();
  await disposeEffectSnapshot(e2.snapshot);
  await disposeEffectSnapshot(e3.snapshot);
  const pool = new RenderEffectPool(3);
  const pd = async (name: string) => { const p = path.join(root, name); await mkdir(p); return p; };
  const p1Dir = await pd("p1");
  const p1 = new RenderEffects({ ...scope, id: "p1", remix_of_run_id: null }, input, p1Dir, "ffmpeg", { cacheRoot });
  await p1.prepare(pool.snapshots, k1, async () => coldTrack, assert.fail);
  await pool.commit(p1.snapshot);
  const p2 = new RenderEffects({ ...scope, id: "p2", remix_of_run_id: "p1" }, input, await pd("p2"), "ffmpeg", { cacheRoot });
  await p2.prepare(pool.snapshots, k1, async (): Promise<PreparedTrackedOverlay> => assert.fail(), () => hits++);
  await pool.commit(p2.snapshot);
  const p3 = new RenderEffects({ ...scope, id: "p3", remix_of_run_id: "p2" }, input, await pd("p3"), "ffmpeg", { cacheRoot });
  await p3.prepare(pool.snapshots, k1, async (): Promise<PreparedTrackedOverlay> => assert.fail(), () => hits++);
  await pool.commit(p3.snapshot);
  assert.deepEqual([...pool.snapshots.keys()], ["p1", "p2", "p3"]);
  const p4 = new RenderEffects({ ...scope, id: "p4", remix_of_run_id: "p1" }, input, await pd("p4"), "ffmpeg", { cacheRoot });
  await p4.prepare(pool.snapshots, k1, async (): Promise<PreparedTrackedOverlay> => assert.fail(), () => hits++);
  await pool.commit(p4.snapshot);
  assert.deepEqual([...pool.snapshots.keys()], ["p2", "p3", "p4"]);
  assert.equal(existsSync(p1.snapshot.cacheDir!), false);
  assert.equal(existsSync(p4.snapshot.layers.get(k1)!.movFile!), true);
  await pool.clear();
  assert.equal((await readdir(cacheRoot)).length, 0);
});

test("LocalRenderPort 端到端：局改缩短首镜导致后镜贴片平移时命中 trackReuse 且成片逐帧一致，close() 清理磁盘缓存", async t => {
  const dir = await workspace(t);
  const runtime = await buildLocalRuntime(dir);
  let closed = false;
  const closeRuntime = async () => {
    if (closed) return;
    closed = true;
    await runtime.close();
  };
  t.after(closeRuntime);

  const { service, database: db } = runtime;
  const production = runtime.production!;
  const ownerId = "local-owner";
  const now = "2026-12-25T10:00:00.000Z";
  const conversationId = service.createConversation(ownerId, { commandId: "s27-b-e2e", title: "平移复用" }).conversation.id;
  const convScope = { ownerId, conversationId };
  const { workId } = seedConfirmedWork(db, now, convScope);
  const request = db.prepare("SELECT id AS requestId, message_id AS messageId FROM requests WHERE conversation_id=?")
    .get(conversationId) as { requestId: string; messageId: string };

  const vidFile = path.join(dir, "clip.mp4");
  const patchFile = path.join(dir, "badge.png");
  await promisify(execFile)("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "testsrc=size=640x360:rate=24:duration=3,format=yuv420p",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", vidFile,
  ]);
  await promisify(execFile)("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "color=c=green:s=64x64", "-frames:v", "1", patchFile,
  ]);

  const seedArtifact = async (id: string, file: string, kind: "video" | "image", mimeType: "video/mp4" | "image/png", durationMs: number | null) => {
    const blob = await production.blobs.persistFromFileAsync(ownerId, conversationId, file, mimeType, durationMs);
    db.prepare("INSERT INTO artifacts(id,conversation_id,owner_id,work_id,title,kind,head_revision_number,created_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?,?)")
      .run(id, conversationId, ownerId, workId, id, kind, nextSeq(db, "artifacts", conversationId), now, now);
    const rev = insertRevision(db, now, getArtifactRow(db, ownerId, id)!, null, {
      title: id, kind, content: { format: "media", blobId: blob.id, mimeType, durationMs },
    }, null, "user_upload");
    return { kind: "artifact_revision" as const, artifactId: id, revisionId: rev.id, digest: rev.digest };
  };
  const vidRef = await seedArtifact("vid", vidFile, "video", "video/mp4", 3000);
  const badgeRef = await seedArtifact("badge", patchFile, "image", "image/png", null);

  const timings: Array<Record<string, number>> = [];
  const origInfo = console.info;
  console.info = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].includes("mixed_render_timing")) {
      timings.push(JSON.parse(args[0]).elapsedMs);
    }
    origInfo(...args);
  };
  t.after(() => { console.info = origInfo; });

  const renderCut = async (firstMs: number, remixOf?: string, existingTarget?: ReviewTarget) => {
    const params: Extract<RenderParameters, { assembly: "mixed_concat" }> = {
      format: "mp4", assembly: "mixed_concat", width: 640, height: 360, fps: 24,
      segmentIds: ["s1", "s2"],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: firstMs, originalGain: 0 },
        { kind: "video", inputSlot: 1, startMs: 1000, durationMs: 1000, originalGain: 0 },
      ],
      visualPatches: [{
        kind: "image_patch", inputSlot: 2,
        startMs: firstMs, endMs: firstMs + 1000,
        trackRegion: true, opacity: 1, feather: 0,
        keyframes: [{ timeMs: firstMs + 500, x: 0.25, y: 0.25, width: 0.5, height: 0.5 }],
      }],
    };
    const sources = [vidRef, vidRef, badgeRef];
    const intent: ToolRenderProject = {
      workId, title: "平移复用", scope: "局改", purpose: "draft",
      inputSources: sources, reviewInputs: [],
      operations: [{
        operationId: "cut", outputSlot: "video",
        inputs: sources, parameters: params, target: existingTarget ?? finalVideoTarget(),
      }],
    };
    const probes = await probeRenderInputs(db, production.blobs, convScope, intent);
    const { run } = production.admitLocalRender(ownerId, conversationId, request, intent, probes, remixOf);
    for (let n = 0; n < 10 && service.getRun(ownerId, run.id).state !== "succeeded"; n++) {
      await runtime.worker!.pollOnce();
    }
    assert.equal(service.getRun(ownerId, run.id).state, "succeeded");
    return run.id;
  };

  const cacheDir = path.join(dir, "media-work", ".effects-cache");
  const orphanDir = path.join(cacheDir, "run-orphan-crashed");
  await mkdir(orphanDir, { recursive: true });
  await writeFile(path.join(orphanDir, "stale.mov"), "stale");

  const run1 = await renderCut(1000);
  assert.ok(timings.length >= 1);
  assert.ok("track.0.encode" in timings[0]!);
  assert.equal(existsSync(orphanDir), false, "冷启必须清理历史残留孤儿目录");
  assert.equal(existsSync(path.join(cacheDir, run1)), true);
  const frozenTarget = (snapshotFor(db, runRow(db, run1)).spec.operations[0] as LocalRenderOperation).target;
  const sameTarget: ReviewTarget = {
    group: { mode: "existing", groupId: frozenTarget.groupId },
    item: { mode: "existing", itemId: frozenTarget.itemId },
  };

  const run2 = await renderCut(750, run1, sameTarget);
  assert.equal(timings.length, 2);
  assert.ok("trackReuse.0" in timings[1]!, `预期 v2 命中 trackReuse.0，实际计时：${JSON.stringify(timings[1])}`);
  assert.equal("track.0.encode" in timings[1]!, false);

  const run3 = await renderCut(500, run2, sameTarget);
  assert.equal(timings.length, 3);
  assert.ok("trackReuse.0" in timings[2]!, `预期 v3 命中 trackReuse.0，实际计时：${JSON.stringify(timings[2])}`);
  assert.equal(existsSync(path.join(cacheDir, run1)), true, "保留 4 版时 v1 尚未淘汰");

  const run4 = await renderCut(875, run1, sameTarget);
  assert.equal(timings.length, 4);
  assert.ok("trackReuse.0" in timings[3]!, `预期回退基于 v1 的 v4 命中 trackReuse.0，实际计时：${JSON.stringify(timings[3])}`);
  assert.equal("track.0.encode" in timings[3]!, false);
  assert.equal(existsSync(path.join(cacheDir, run1)), true, "默认容量为 4 时提交第 4 版 v1 仍在缓存池");
  assert.equal(existsSync(path.join(cacheDir, run2)), true);
  assert.equal(existsSync(path.join(cacheDir, run3)), true);
  assert.equal(existsSync(path.join(cacheDir, run4)), true);

  const run5 = await renderCut(625, run4, sameTarget);
  assert.equal(timings.length, 5);
  assert.ok("trackReuse.0" in timings[4]!, `预期 v5 命中 trackReuse.0，实际计时：${JSON.stringify(timings[4])}`);
  assert.equal("track.0.encode" in timings[4]!, false);
  assert.equal(existsSync(path.join(cacheDir, run1)), false, "提交第 5 版后应淘汰最老的 v1 缓存目录");
  assert.equal(existsSync(path.join(cacheDir, run2)), true);
  assert.equal(existsSync(path.join(cacheDir, run3)), true);
  assert.equal(existsSync(path.join(cacheDir, run4)), true);
  assert.equal(existsSync(path.join(cacheDir, run5)), true);

  const failIntent: ToolRenderProject = {
    workId, title: "失败清理", scope: "局改", purpose: "draft",
    inputSources: [vidRef, vidRef, badgeRef], reviewInputs: [],
    operations: [{
      operationId: "cut", outputSlot: "video",
      inputs: [vidRef, vidRef, badgeRef],
      parameters: {
        format: "mp4", assembly: "mixed_concat", width: 640, height: 360, fps: 24,
        segmentIds: ["s1", "s2"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 0, durationMs: 875, originalGain: 0 },
          { kind: "video", inputSlot: 1, startMs: 1000, durationMs: 1000, originalGain: 0 },
        ],
        visualPatches: [
          {
            kind: "image_patch", inputSlot: 2,
            startMs: 875, endMs: 1875,
            trackRegion: true, opacity: 1, feather: 0,
            keyframes: [{ timeMs: 1375, x: 0.25, y: 0.25, width: 0.5, height: 0.5 }],
          },
          {
            kind: "image_patch", inputSlot: 2,
            startMs: 875, endMs: 1875,
            sourceCrop: { x: 0, y: 0, width: 0.02, height: 0.02 },
            keyframes: [{ timeMs: 1375, x: 0.25, y: 0.25, width: 0.5, height: 0.5 }],
          },
        ],
      },
      target: sameTarget,
    }],
  };
  const failProbes = await probeRenderInputs(db, production.blobs, convScope, failIntent);
  const { run: failRun } = production.admitLocalRender(ownerId, conversationId, request, failIntent, failProbes, run5);
  for (let n = 0; n < 10 && !["failed", "cancelled", "succeeded"].includes(service.getRun(ownerId, failRun.id).state); n++) {
    await runtime.worker!.pollOnce();
  }
  assert.equal(service.getRun(ownerId, failRun.id).state, "failed");
  assert.equal(existsSync(path.join(cacheDir, failRun.id)), false, "失败尝试不得遗留 .effects-cache/<runId>");
  assert.equal(existsSync(path.join(cacheDir, run2)), true);
  assert.equal(existsSync(path.join(cacheDir, run3)), true);
  assert.equal(existsSync(path.join(cacheDir, run4)), true);
  assert.equal(existsSync(path.join(cacheDir, run5)), true);

  const final4 = resolveRunFinalOutput(db, runRow(db, run4));
  assert.ok(final4.receiptVerified && final4.attemptOutput?.digest);
  const outMp4 = production.blobs.filePath(final4.attemptOutput.digest);
  const sampleCenterRgb = (frameIdx: number) => {
    const raw = execFileSync("ffmpeg", [
      "-v", "error", "-i", outMp4, "-vf", `select=eq(n\\,${frameIdx}),crop=2:2:320:180,scale=1:1`,
      "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-",
    ]);
    return [raw[0]!, raw[1]!, raw[2]!] as const;
  };
  const [r1, g1, b1] = sampleCenterRgb(10);
  const [r2, g2, b2] = sampleCenterRgb(33);
  assert.ok(g2 > r2 + 80 && g2 > b2 + 80, `第二镜贴片中心应为绿色，实测 RGB=(${r2},${g2},${b2})`);
  assert.ok(!(g1 > r1 + 80 && g1 > b1 + 80), `首镜非贴片区不应被贴片污染，实测 RGB=(${r1},${g1},${b1})`);

  await closeRuntime();
  assert.equal(existsSync(path.join(cacheDir, run2)), false);
  assert.equal(existsSync(path.join(cacheDir, run3)), false);
  assert.equal(existsSync(path.join(cacheDir, run4)), false);
  assert.equal(existsSync(path.join(cacheDir, run5)), false);
});
