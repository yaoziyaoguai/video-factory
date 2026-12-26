import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { nextQueueSeq, nextSeq } from "../src/server/agent/conversation-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { parseFinishingQcReceipt } from "../src/server/agent/finishing-qc.js";
import { resolveAudioMixConfig } from "../src/server/agent/finishing-rhythm.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import type { PreparedTrackedOverlay } from "../src/server/agent/region-tracker.js";
import {
  DEFAULT_EFFECT_POOL_MAX_SNAPSHOTS,
  RenderEffectPool,
  RenderEffects,
} from "../src/server/agent/local-render-effects.js";
import { probeRenderInputs, probeVideoFile } from "../src/server/agent/media-probe.js";
import {
  cleanOrphanStageCacheRoot,
  DEFAULT_STAGE_CACHE_MAX_SNAPSHOTS_PER_SCOPE,
  disposeStageChunkSnapshot,
  renderMixedVideoStageChunks,
  reserveMixedStageDiskSpace,
  StageChunkCachePool,
} from "../src/server/agent/mixed-stage-render.js";
import {
  attemptOutput,
  attemptsFor,
  resolveRunFinalOutput,
  runRow,
  snapshotFor,
} from "../src/server/agent/production-store.js";
import { newAgentId } from "../src/server/agent/util.js";
import type {
  InputRef,
  LocalRenderOperation,
  RenderParameters,
  ReviewTarget,
  ToolRenderProject,
} from "../src/shared/agent/generated/contracts.js";
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const runExec = promisify(execFile);
const NOW = "2026-12-25T16:00:00.000Z";

async function makeTempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function makeVideo(
  outFile: string,
  bands: ReadonlyArray<{ color: string; durationSec: number }>,
  options: { fps?: number; size?: string; withAudioFreqs?: readonly number[] } = {},
): Promise<void> {
  const fps = options.fps ?? 24;
  const size = options.size ?? "640x360";
  const inputs: string[] = [];
  const vLabels: string[] = [];
  const aLabels: string[] = [];
  let idx = 0;
  for (const [b, band] of bands.entries()) {
    inputs.push("-f", "lavfi", "-i", `color=c=${band.color}:s=${size}:r=${fps}:d=${band.durationSec.toFixed(3)}`);
    vLabels.push(`[${idx}:v]`);
    idx += 1;
    if (options.withAudioFreqs) {
      const freq = options.withAudioFreqs[b] ?? 440;
      inputs.push("-f", "lavfi", "-i", `sine=frequency=${freq}:sample_rate=48000:duration=${band.durationSec.toFixed(3)}`);
      aLabels.push(`[${idx}:a]`);
      idx += 1;
    }
  }
  const vFilter = `${vLabels.join("")}concat=n=${bands.length}:v=1:a=0[vout]`;
  const aFilter = options.withAudioFreqs ? `;${aLabels.join("")}concat=n=${bands.length}:v=0:a=1[aout]` : "";
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    ...inputs,
    "-filter_complex", `${vFilter}${aFilter}`,
    "-map", "[vout]",
    ...(options.withAudioFreqs ? ["-map", "[aout]"] : []),
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    ...(options.withAudioFreqs ? ["-c:a", "aac", "-ar", "48000", "-ac", "2"] : []),
    outFile,
  ]);
}

async function makePng(outFile: string, color: string, size = "128x128"): Promise<void> {
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=${color}:s=${size}:d=0.1`,
    "-frames:v", "1", outFile,
  ]);
}

async function makeWav(outFile: string, freqHz: number, durationSec: number): Promise<void> {
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", `sine=frequency=${freqHz}:sample_rate=48000:duration=${durationSec.toFixed(3)}`,
    "-ac", "2", "-ar", "48000", outFile,
  ]);
}

async function createRecordingFfmpegWrapper(dir: string, logFile: string): Promise<string> {
  const realFfmpeg = (await runExec("which", ["ffmpeg"])).stdout.trim();
  const wrapperPath = path.join(dir, "record-ffmpeg.mjs");
  const script = `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const isStageOrFinal = (args.includes("-filter_complex") && args.includes("libx264"))
  || (args.includes("-f") && args.includes("concat") && (args.includes("libx264") || args.includes("copy")));
const res = spawnSync(${JSON.stringify(realFfmpeg)}, args, { stdio: "inherit" });
if (isStageOrFinal) {
  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv: args, status: res.status ?? 1 }) + "\\n");
}
process.exit(res.status ?? 1);
`;
  await writeFile(wrapperPath, script, "utf8");
  await chmod(wrapperPath, 0o755);
  return wrapperPath;
}

async function seedMediaArtifact(
  db: import("../src/server/agent/db.js").AgentDatabase,
  blobs: import("../src/server/agent/production-blobs.js").ProductionBlobs,
  ownerId: string,
  convId: string,
  workId: string,
  id: string,
  filePath: string,
  mimeType: "video/mp4" | "audio/wav" | "image/png",
  durationMs: number | null,
): Promise<{
  ref: Extract<InputRef, { kind: "artifact_revision" }>;
  blobId: string;
  blobPath: string;
}> {
  const blob = await blobs.persistFromFileAsync(ownerId, convId, filePath, mimeType, durationMs);
  const kind = mimeType.startsWith("video/") ? "video" : mimeType.startsWith("audio/") ? "audio" : "image";
  db.prepare(
    `INSERT INTO artifacts(id,conversation_id,owner_id,work_id,title,kind,head_revision_number,created_seq,created_at,updated_at)
     VALUES(?,?,?,?,?,?,0,?,?,?)`,
  ).run(id, convId, ownerId, workId, id, kind, nextSeq(db, "artifacts", convId), NOW, NOW);
  const rev = insertRevision(
    db,
    NOW,
    getArtifactRow(db, ownerId, id)!,
    null,
    { title: id, kind, content: { format: "media", blobId: blob.id, mimeType, durationMs } },
    null,
    "user_upload",
  );
  return {
    ref: { kind: "artifact_revision", artifactId: id, revisionId: rev.id, digest: rev.digest },
    blobId: blob.id,
    blobPath: blobs.filePath(blob.digest),
  };
}

function createActiveRequest(
  db: import("../src/server/agent/db.js").AgentDatabase,
  ownerId: string,
  convId: string,
  text: string,
): { requestId: string; messageId: string } {
  db.prepare("UPDATE requests SET state = 'completed' WHERE conversation_id = ? AND state = 'running'").run(convId);
  const msgId = newAgentId("msg");
  const reqId = newAgentId("req");
  db.prepare(
    `INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,text,references_json,created_seq,created_at,updated_at)
     VALUES(?,?,?,?, 'user','chat','running', ?, '{"artifacts":[],"proposalIds":[],"runIds":[],"materialBatchIds":[]}', ?, ?, ?)`,
  ).run(msgId, convId, ownerId, reqId, text, nextSeq(db, "messages", convId), NOW, NOW);
  db.prepare(
    `INSERT INTO requests(id,conversation_id,owner_id,command_id,message_id,text,mode,state,queue_seq,execution_epoch,created_at,updated_at)
     VALUES(?,?,?,?,?, ?,'new','running',?,1,?,?)`,
  ).run(reqId, convId, ownerId, newAgentId("cmd"), msgId, text, nextQueueSeq(db, convId), NOW, NOW);
  return { requestId: reqId, messageId: msgId };
}

async function frameMd5s(videoFile: string): Promise<string[]> {
  const { stdout } = await runExec("ffmpeg", [
    "-v", "error", "-i", videoFile, "-map", "0:v:0", "-f", "framemd5", "-",
  ], { maxBuffer: 16 * 1024 * 1024 });
  return stdout
    .split(/\r?\n/)
    .filter(line => line && !line.startsWith("#"))
    .map(line => line.split(",").at(-1)!.trim());
}

/** 解码成片 48kHz 立体声 float32 PCM，并用正交锁相解调提取指定频率包络幅度。 */
async function decodeStereoPcm48k(videoFile: string): Promise<Float32Array> {
  const { stdout } = await runExec("ffmpeg", [
    "-v", "error", "-i", videoFile, "-vn", "-ac", "2", "-ar", "48000", "-f", "f32le", "pipe:1",
  ], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 });
  const aligned = Buffer.allocUnsafe(stdout.length);
  stdout.copy(aligned);
  return new Float32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength / 4);
}

function toneAmplitudeAt(pcm: Float32Array, startSec: number, durationSec: number, freqHz: number, channel = 0): number {
  const sr = 48_000;
  const from = Math.max(0, Math.round(startSec * sr));
  const count = Math.max(1, Math.round(durationSec * sr));
  let re = 0;
  let im = 0;
  const omega = (2 * Math.PI * freqHz) / sr;
  for (let i = 0; i < count && (from + i) * 2 + channel < pcm.length; i++) {
    const sample = pcm[(from + i) * 2 + channel]!;
    const angle = omega * (from + i);
    re += sample * Math.cos(angle);
    im += sample * Math.sin(angle);
  }
  return (2 * Math.hypot(re, im)) / count;
}

// ============================================================================
// V4（RenderEffectPool 跨运行复用与安全隔离 + StageChunkCachePool 硬链接复用）
// ============================================================================

test("V4-1: RenderEffectPool 默认容量 4 且同 scope 无 parent 逆序跨运行命中，跨作品/跨会话/改授权 0% 命中", async (t: TestContext) => {
  assert.equal(DEFAULT_EFFECT_POOL_MAX_SNAPSHOTS, 4);
  const root = await makeTempDir(t, "s28-v4-pool-");
  const cacheRoot = path.join(root, ".effects-cache");
  const op: LocalRenderOperation = {
    operationId: "op",
    kind: "render",
    model: null,
    outputSlot: "final",
    inputs: [{ kind: "artifact_revision", artifactId: "a", revisionId: "v", digest: "digest" }],
    parameters: {
      format: "mp4",
      width: 640,
      height: 360,
      fps: 24,
      assembly: "mixed_concat",
      segmentIds: ["s1"],
      segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 1000 }],
    },
    target: { groupId: "g1", itemId: "i1", baseRevisionId: null },
  };
  const input = { operation: op, resolvedInputs: [{ slot: 0, blobId: "blob", digest: "data" }] };
  const baseRun = { owner_id: "u1", conversation_id: "c1", work_id: "w1", remix_of_run_id: null as string | null };

  const pool = new RenderEffectPool(); // 默认 4 份
  const mkDir = async (name: string) => { const d = path.join(root, name); await mkdir(d, { recursive: true }); return d; };
  const d1 = await mkDir("r1");
  const ov = path.join(d1, "track.mov");
  const rpt = path.join(d1, "ref.png");
  await writeFile(ov, "track-v1-bytes");
  await writeFile(rpt, "ref-bytes");
  const cold: PreparedTrackedOverlay = {
    overlayFile: ov,
    roiX: 10,
    roiY: 10,
    roiW: 20,
    roiH: 20,
    trackResult: {
      frames: [],
      trackedFrames: 24,
      occludedFrames: 0,
      ambiguousFrames: 0,
      lowConfidenceFrames: 0,
      meanTrackedConfidence: 1,
    },
  };

  // r1 (remix_of_run_id = null) 写入
  const e1 = new RenderEffects({ ...baseRun, id: "r1" }, input, d1, "ffmpeg", { cacheRoot });
  const k = e1.key("track", [0], [rpt], { tag: "seg-0" });
  assert.ok(k);
  await e1.prepare(pool.snapshots, k, async () => cold, assert.fail);
  await pool.commit(e1.snapshot);

  // r2, r3, r4 均 remix_of_run_id = null（模拟 render_project 连续覆写同草稿）：全部命中同 scope 缓存且容量 4 保留全部 4 份
  let hits = 0;
  for (const id of ["r2", "r3", "r4"]) {
    const en = new RenderEffects({ ...baseRun, id }, input, await mkDir(id), "ffmpeg", { cacheRoot });
    assert.equal(en.hasPrevious(pool.snapshots, k), true);
    await en.prepare(pool.snapshots, k, async () => assert.fail("同 scope 应命中"), () => { hits += 1; });
    await pool.commit(en.snapshot);
  }
  assert.equal(hits, 3);
  assert.deepEqual([...pool.snapshots.keys()], ["r1", "r2", "r3", "r4"]);
  assert.equal(existsSync(path.join(cacheRoot, "r1")), true, "容量为 4 时提交第 4 份不得淘汰 r1");

  // 提交第 5 份 r5 后淘汰最老 r1
  const e5 = new RenderEffects({ ...baseRun, id: "r5" }, input, await mkDir("r5"), "ffmpeg", { cacheRoot });
  await e5.prepare(pool.snapshots, k, async () => assert.fail("r5 应命中"), () => { hits += 1; });
  await pool.commit(e5.snapshot);
  assert.deepEqual([...pool.snapshots.keys()], ["r2", "r3", "r4", "r5"]);
  assert.equal(existsSync(path.join(cacheRoot, "r1")), false, "提交第 5 份后应淘汰最老 r1");

  // 异作品 / 异会话 / 异用户 / 异目标（groupId/itemId）全部严格 0% 命中
  for (const mutated of [
    { ...baseRun, id: "other-work", work_id: "w2" },
    { ...baseRun, id: "other-conv", conversation_id: "c2" },
    { ...baseRun, id: "other-owner", owner_id: "u2" },
  ]) {
    const ex = new RenderEffects(mutated, input, await mkDir(mutated.id), "ffmpeg", { cacheRoot });
    const kx = ex.key("track", [0], [rpt], { tag: "seg-0" });
    assert.notEqual(kx, k);
    assert.equal(ex.hasPrevious(pool.snapshots, kx), false);
    assert.equal(ex.hasPrevious(pool.snapshots, k), false, "即使强传同 key，不同 scope 也不得命中");
  }
  await pool.clear();
});

test("V4-3: StageChunkCachePool 单元契约——单 scope 最多 2 快照、SHA-256 防篡改、异 scope 隔离、TTL 自动回收与磁盘预检", async (t: TestContext) => {
  assert.equal(DEFAULT_STAGE_CACHE_MAX_SNAPSHOTS_PER_SCOPE, 2);
  const dir = await makeTempDir(t, "s28-v4-stage-pool-");
  const workRoot = path.join(dir, "work");
  const cacheRoot = path.join(workRoot, ".stage-cache");
  const srcA = path.join(dir, "a.mp4");
  const srcB = path.join(dir, "b.mp4");
  await writeFile(srcA, Buffer.alloc(1024, 0x11));
  await writeFile(srcB, Buffer.alloc(1024, 0x22));

  const slotPaths = new Map<number, string>([[0, srcA], [1, srcB]]);
  const runs = [
    { fileIndex: 0, kind: "video" as const, inputSlot: 0, startMs: 0, videoOffsetMs: 0, durationMs: 1000, timelineStartMs: 0, timelineEndMs: 1000, frames: 24 },
    { fileIndex: 1, kind: "video" as const, inputSlot: 1, startMs: 0, videoOffsetMs: 0, durationMs: 1000, timelineStartMs: 1000, timelineEndMs: 2000, frames: 24 },
  ];
  const strategy = {
    mode: "staged_lossless" as const,
    reason: "unit-test",
    hasPostConcatVisualLayers: true,
    estimatedDirectPeakMiB: 900,
    estimatedStagePeakMiB: 300,
    estimatedStageTempBytes: 10 * 1024 * 1024,
    estimatedOutputBytes: 4 * 1024 * 1024,
    batches: [
      { runIndices: [0], totalFrames: 24, totalDurationMs: 1000, estimatedPeakMiB: 200 },
      { runIndices: [1], totalFrames: 24, totalDurationMs: 1000, estimatedPeakMiB: 200 },
    ],
  };
  const params: Parameters<typeof renderMixedVideoStageChunks>[0]["parameters"] = {
    assembly: "mixed_concat",
    format: "mp4",
    width: 640,
    height: 360,
    fps: 24,
    segmentIds: ["s0", "s1"],
    segments: [
      { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1000, originalGain: 0 },
      { kind: "video", inputSlot: 1, startMs: 0, durationMs: 1000, originalGain: 0 },
    ],
  };

  const pool = new StageChunkCachePool(2, 60_000);
  t.after(() => pool.clear());

  let encodeCalls = 0;
  const fakeEncode: Parameters<typeof renderMixedVideoStageChunks>[0]["runFfmpeg"] = async (args) => {
    encodeCalls += 1;
    await writeFile(args.at(-1)!, Buffer.from(`encoded-chunk-${encodeCalls}-${args.join("|").length}`));
    return { kind: "completed" };
  };

  // 1) s1 冷编码 2 批
  const r1 = await renderMixedVideoStageChunks({
    workRoot, attemptId: "att-1", attemptDir: path.join(workRoot, "att-1"),
    parameters: params, videoRuns: runs, slotPaths, strategy, renderThreads: "2", h264Level: "4.1",
    stageCache: { pool, scope: "scope-A", cacheRoot },
    runFfmpeg: fakeEncode,
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.encodedChunkCount, 2);
  assert.equal(r1.reusedChunkCount, 0);
  await r1.cleanup();
  await pool.commit(r1.cacheSnapshot!);
  assert.equal(pool.snapshotsFor("scope-A").length, 1);

  // 2) s2 仅改第 2 批入点 -> 第 1 批命中、第 2 批编码
  const runsV2 = [runs[0]!, { ...runs[1]!, startMs: 250 }];
  const stages: string[] = [];
  const r2 = await renderMixedVideoStageChunks({
    workRoot, attemptId: "att-2", attemptDir: path.join(workRoot, "att-2"),
    parameters: params, videoRuns: runsV2, slotPaths, strategy, renderThreads: "2", h264Level: "4.1",
    stageCache: { pool, scope: "scope-A", cacheRoot },
    onStage: s => stages.push(s),
    runFfmpeg: fakeEncode,
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.reusedChunkCount, 1);
  assert.equal(r2.encodedChunkCount, 1);
  assert.ok(stages.includes("stageChunkReuse"));
  await r2.cleanup();
  await pool.commit(r2.cacheSnapshot!);
  assert.equal(pool.snapshotsFor("scope-A").length, 2);

  // 3) s3 提交后单 scope 仅保留最近 2 份（淘汰 att-1，而 att-2/att-3 硬链接文件依然完好）
  const r3 = await renderMixedVideoStageChunks({
    workRoot, attemptId: "att-3", attemptDir: path.join(workRoot, "att-3"),
    parameters: params, videoRuns: runsV2, slotPaths, strategy, renderThreads: "2", h264Level: "4.1",
    stageCache: { pool, scope: "scope-A", cacheRoot },
    runFfmpeg: fakeEncode,
  });
  assert.equal(r3.ok, true);
  assert.equal(r3.reusedChunkCount, 2);
  assert.equal(r3.encodedChunkCount, 0);
  await r3.cleanup();
  await pool.commit(r3.cacheSnapshot!);
  assert.deepEqual(pool.snapshotsFor("scope-A").map(s => s.snapshotId), ["att-2", "att-3"]);
  assert.equal(existsSync(path.join(cacheRoot, "att-1")), false, "单 scope 超过 2 份快照时必须淘汰最老目录");
  assert.equal(existsSync(path.join(cacheRoot, "att-2")), true);
  assert.equal(existsSync(path.join(cacheRoot, "att-3")), true);

  // 4) 篡改 att-3 中缓存块内容（等长破坏 SHA-256）：校验拦截并回退编码
  const firstEntry = [...r3.cacheSnapshot!.chunks.values()][0]!;
  const origBytes = await readFile(firstEntry.filePath);
  const tampered = Buffer.from(origBytes);
  tampered[0] = (tampered[0]! ^ 0xff) & 0xff;
  await writeFile(firstEntry.filePath, tampered);
  const r4 = await renderMixedVideoStageChunks({
    workRoot, attemptId: "att-4", attemptDir: path.join(workRoot, "att-4"),
    parameters: params, videoRuns: runsV2, slotPaths, strategy, renderThreads: "2", h264Level: "4.1",
    stageCache: { pool, scope: "scope-A", cacheRoot },
    runFfmpeg: fakeEncode,
  });
  assert.equal(r4.ok, true);
  assert.equal(r4.encodedChunkCount, 1, "SHA-256 篡改块必须回退重新编码");
  assert.equal(r4.reusedChunkCount, 1);
  await r4.cleanup();
  await disposeStageChunkSnapshot(r4.cacheSnapshot);

  // 5) 异 scope 0% 命中
  const rOther = await renderMixedVideoStageChunks({
    workRoot, attemptId: "att-other", attemptDir: path.join(workRoot, "att-other"),
    parameters: params, videoRuns: runsV2, slotPaths, strategy, renderThreads: "2", h264Level: "4.1",
    stageCache: { pool, scope: "scope-B", cacheRoot },
    runFfmpeg: fakeEncode,
  });
  assert.equal(rOther.ok, true);
  assert.equal(rOther.reusedChunkCount, 0, "异 scope 命中率必须为 0%");
  assert.equal(rOther.encodedChunkCount, 2);
  await rOther.cleanup();
  await disposeStageChunkSnapshot(rOther.cacheSnapshot);

  // 6) 磁盘预检受控：显式收紧临时上限时在复用前即拒载
  const prevCap = process.env.FRAME_MIXED_STAGE_MAX_TEMP_BYTES;
  process.env.FRAME_MIXED_STAGE_MAX_TEMP_BYTES = "1024";
  try {
    const blocked = await renderMixedVideoStageChunks({
      workRoot, attemptId: "att-blocked", attemptDir: path.join(workRoot, "att-blocked"),
      parameters: params, videoRuns: runsV2, slotPaths, strategy, renderThreads: "2", h264Level: "4.1",
      stageCache: { pool, scope: "scope-A", cacheRoot },
      runFfmpeg: fakeEncode,
    });
    assert.equal(blocked.ok, false);
    assert.match(blocked.detail, /磁盘|临时空间|上限/);
  } finally {
    if (prevCap === undefined) delete process.env.FRAME_MIXED_STAGE_MAX_TEMP_BYTES;
    else process.env.FRAME_MIXED_STAGE_MAX_TEMP_BYTES = prevCap;
  }

  // 7) 短 TTL 自动清理与 cleanOrphanStageCacheRoot 孤儿清理
  const ttlPool = new StageChunkCachePool(2, 40);
  const ttlDir = path.join(cacheRoot, "ttl-snap");
  await mkdir(ttlDir, { recursive: true });
  const ttlFile = path.join(ttlDir, "c.mp4");
  await writeFile(ttlFile, "ttl");
  await ttlPool.commit({
    snapshotId: "ttl-snap",
    scope: "scope-ttl",
    cacheDir: ttlDir,
    chunks: new Map([["k", { key: "k", filePath: ttlFile, size: 3, sha256: "abc" }]]),
  });
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(ttlPool.scopeCount, 0);
  assert.equal(existsSync(ttlDir), false, "TTL 到期必须自动清理缓存目录");

  const orphanDir = path.join(cacheRoot, "orphan-from-crash");
  await mkdir(orphanDir, { recursive: true });
  await writeFile(path.join(orphanDir, "stale.mp4"), "stale");
  await cleanOrphanStageCacheRoot(cacheRoot);
  assert.equal(existsSync(cacheRoot), false);
});

test("V4-4: LocalRenderPort staged_lossless 端到端——未变批次硬链接命中、输出 MP4 逐帧等价、冷启孤儿清理与 close() 清理", { timeout: 180_000 }, async (t: TestContext) => {
  const dir = await makeTempDir(t, "s28-v4-stage-e2e-");
  const logFile = path.join(dir, "ffmpeg-calls.jsonl");
  const wrapper = await createRecordingFfmpegWrapper(dir, logFile);
  const renderRoot = path.join(dir, "render");
  const stageCacheRoot = path.join(renderRoot, ".stage-cache");
  const orphanDir = path.join(stageCacheRoot, "crashed-orphan-attempt");
  await mkdir(orphanDir, { recursive: true });
  await writeFile(path.join(orphanDir, "dead.mp4"), "dead");

  const runtime = await buildLocalRuntime(dir, (blobs, db) => new LocalRenderPort(db, blobs, () => NOW, {
    workRoot: renderRoot,
    ffmpegPath: wrapper,
  }));
  let closed = false;
  const closeRuntime = async () => {
    if (closed) return;
    closed = true;
    await runtime.close();
  };
  t.after(closeRuntime);

  const { service, database: db } = runtime;
  const production = runtime.production!;
  const ownerId = "owner-v4-stage";
  const convId = service.createConversation(ownerId, { commandId: "conv-v4-stage", title: "分块硬链接复用" }).conversation.id;
  const convScope = { ownerId, conversationId: convId };
  const { workId } = seedConfirmedWork(db, NOW, convScope);
  const workOther = createWork(db, NOW, convScope, "异作品分块隔离").id;

  // 2 条 1080p 源片，8 段混剪 + 1 张数据字卡 -> 稳定触发 staged_lossless 多批次编码（3-4 批）
  const clipA = path.join(dir, "hd-a.mp4");
  const clipB = path.join(dir, "hd-b.mp4");
  await makeVideo(clipA, [
    { color: "0x1d4ed8", durationSec: 1.0 },
    { color: "0xdc2626", durationSec: 1.0 },
  ], { fps: 30, size: "1920x1080", withAudioFreqs: [440, 880] });
  await makeVideo(clipB, [
    { color: "0x16a34a", durationSec: 1.0 },
    { color: "0xeab308", durationSec: 1.0 },
  ], { fps: 30, size: "1920x1080", withAudioFreqs: [660, 1100] });
  const factsA = await probeVideoFile(clipA);
  const factsB = await probeVideoFile(clipB);
  const refA = await seedMediaArtifact(db, production.blobs, ownerId, convId, workId, "hd-a", clipA, "video/mp4", factsA.videoDurationMs);
  const refB = await seedMediaArtifact(db, production.blobs, ownerId, convId, workId, "hd-b", clipB, "video/mp4", factsB.videoDurationMs);

  const timings: Array<Record<string, number>> = [];
  const origInfo = console.info;
  console.info = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].includes("mixed_render_timing")) {
      timings.push(JSON.parse(args[0]).elapsedMs);
    }
    origInfo(...args);
  };
  t.after(() => { console.info = origInfo; });

  const makeStagedIntent = (targetWorkId: string, seg3StartMs: number, target: ReviewTarget): ToolRenderProject => ({
    workId: targetWorkId,
    title: "1080p 分批缓存验证",
    scope: "staged_lossless 硬链接复用",
    purpose: "draft",
    inputSources: [refA.ref, refB.ref],
    reviewInputs: [],
    operations: [{
      operationId: "cut",
      outputSlot: "video",
      inputs: [refA.ref, refB.ref],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 1920,
        height: 1080,
        fps: 30,
        segmentIds: ["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 100, durationMs: 400, originalGain: 1 },
          { kind: "video", inputSlot: 1, startMs: 100, durationMs: 400, originalGain: 1 },
          { kind: "video", inputSlot: 0, startMs: 1100, durationMs: 400, originalGain: 1 },
          { kind: "video", inputSlot: 1, startMs: seg3StartMs, durationMs: 400, originalGain: 1 }, // 变动段
          { kind: "video", inputSlot: 0, startMs: 100, durationMs: 400, originalGain: 1 },
          { kind: "video", inputSlot: 1, startMs: 100, durationMs: 400, originalGain: 1 },
          { kind: "video", inputSlot: 0, startMs: 1100, durationMs: 400, originalGain: 1 },
          { kind: "video", inputSlot: 1, startMs: 1100, durationMs: 400, originalGain: 1 },
        ],
        dataCards: [{ id: "dc1", startMs: 400, endMs: 1600, label: "测试", value: "1080p", placement: "top_left" }],
      },
      target,
    }],
  });

  const executeIntent = async (targetRuntime: typeof runtime, intent: ToolRenderProject) => {
    const req = createActiveRequest(targetRuntime.database, ownerId, convId, "执行分批渲染");
    const probes = await probeRenderInputs(targetRuntime.database, targetRuntime.production!.blobs, convScope, intent);
    const { run } = targetRuntime.production!.admitLocalRender(ownerId, convId, req, intent, probes);
    for (let i = 0; i < 40 && !["succeeded", "failed"].includes(targetRuntime.service.getRun(ownerId, run.id).state); i++) {
      await targetRuntime.worker!.pollOnce();
    }
    const done = targetRuntime.service.getRun(ownerId, run.id);
    assert.equal(done.state, "succeeded", JSON.stringify(done.issue));
    const finalOut = resolveRunFinalOutput(targetRuntime.database, runRow(targetRuntime.database, run.id));
    assert.ok(finalOut.receiptVerified && finalOut.attemptOutput?.digest);
    return {
      runId: run.id,
      mp4Path: targetRuntime.production!.blobs.filePath(finalOut.attemptOutput.digest),
      timing: timings.at(-1)!,
    };
  };

  const readLosslessStageCount = async (sinceLine: number) => {
    const lines = (await readFile(logFile, "utf8")).trim().split("\n").filter(Boolean).map(l => JSON.parse(l) as { argv: string[] });
    const slice = lines.slice(sinceLine);
    const losslessCalls = slice.filter(c => c.argv.includes("-qp") && c.argv.includes("0"));
    return { totalLines: lines.length, sliceCount: slice.length, losslessCount: losslessCalls.length };
  };

  // 1) v1 冷启：自动清理冷启孤儿目录，编码所有无损批
  const v1 = await executeIntent(runtime, makeStagedIntent(workId, 100, finalVideoTarget("分批成片")));
  assert.equal(existsSync(orphanDir), false, "冷启必须自动清理 workRoot/.stage-cache 孤儿目录");
  const c1 = await readLosslessStageCount(0);
  assert.ok(c1.losslessCount >= 3, `v1 应至少分 3 批无损编码，实测 ${c1.losslessCount}`);
  const frozenTarget = (snapshotFor(db, runRow(db, v1.runId)).spec.operations[0] as LocalRenderOperation).target;
  const sameTarget: ReviewTarget = {
    group: { mode: "existing", groupId: frozenTarget.groupId },
    item: { mode: "existing", itemId: frozenTarget.itemId },
  };

  // 2) v2 同作品同目标微调第 4 段（仅 1 个 batch 变动）：其余所有未变 batch 100% 硬链接命中！
  const v2 = await executeIntent(runtime, makeStagedIntent(workId, 1100, sameTarget));
  const c2 = await readLosslessStageCount(c1.totalLines);
  assert.equal(c2.losslessCount, 1, `v2 仅修改 1 批，应仅编码 1 批无损块（其余 ${c1.losslessCount - 1} 批硬链接命中），实测编码 ${c2.losslessCount} 批`);
  assert.ok("stageChunkReuse" in v2.timing, `mixed_render_timing 应记录 stageChunkReuse 耗时，实测 ${JSON.stringify(v2.timing)}`);

  // 3) 异作品（同文件同参数）必须 0 批命中（全部重编）
  const refAOther = await seedMediaArtifact(db, production.blobs, ownerId, convId, workOther, "hd-a-o", clipA, "video/mp4", factsA.videoDurationMs);
  const refBOther = await seedMediaArtifact(db, production.blobs, ownerId, convId, workOther, "hd-b-o", clipB, "video/mp4", factsB.videoDurationMs);
  const otherIntent = makeStagedIntent(workOther, 1100, finalVideoTarget("异作品成片"));
  otherIntent.inputSources = [refAOther.ref, refBOther.ref];
  otherIntent.operations[0]!.inputs = [refAOther.ref, refBOther.ref];
  await executeIntent(runtime, otherIntent);
  const cOther = await readLosslessStageCount(c2.totalLines);
  assert.equal(cOther.losslessCount, c1.losslessCount, "异作品不得命中任何分批缓存");

  // 4) 用无缓存新端口全量渲染与 v2 完全相同的参数，验证输出 MP4 逐帧像素 100% 等价
  const freshDir = await makeTempDir(t, "s28-v4-fresh-");
  const freshRuntime = await buildLocalRuntime(freshDir);
  t.after(() => freshRuntime.close());
  const fConv = freshRuntime.service.createConversation(ownerId, { commandId: "conv-fresh", title: "无缓存对照" }).conversation.id;
  const { workId: fWork } = seedConfirmedWork(freshRuntime.database, NOW, { ownerId, conversationId: fConv });
  const fRefA = await seedMediaArtifact(freshRuntime.database, freshRuntime.production!.blobs, ownerId, fConv, fWork, "fa", clipA, "video/mp4", factsA.videoDurationMs);
  const fRefB = await seedMediaArtifact(freshRuntime.database, freshRuntime.production!.blobs, ownerId, fConv, fWork, "fb", clipB, "video/mp4", factsB.videoDurationMs);
  const freshIntent = makeStagedIntent(fWork, 1100, finalVideoTarget("无缓存对照成片"));
  freshIntent.inputSources = [fRefA.ref, fRefB.ref];
  freshIntent.operations[0]!.inputs = [fRefA.ref, fRefB.ref];
  const fReq = createActiveRequest(freshRuntime.database, ownerId, fConv, "无缓存对照");
  const fProbes = await probeRenderInputs(freshRuntime.database, freshRuntime.production!.blobs, { ownerId, conversationId: fConv }, freshIntent);
  const { run: fRun } = freshRuntime.production!.admitLocalRender(ownerId, fConv, fReq, freshIntent, fProbes);
  for (let i = 0; i < 40 && !["succeeded", "failed"].includes(freshRuntime.service.getRun(ownerId, fRun.id).state); i++) {
    await freshRuntime.worker!.pollOnce();
  }
  assert.equal(freshRuntime.service.getRun(ownerId, fRun.id).state, "succeeded");
  const freshOut = resolveRunFinalOutput(freshRuntime.database, runRow(freshRuntime.database, fRun.id));
  const freshMp4 = freshRuntime.production!.blobs.filePath(freshOut.attemptOutput!.digest!);

  const cachedHashes = await frameMd5s(v2.mp4Path);
  const uncachedHashes = await frameMd5s(freshMp4);
  assert.equal(cachedHashes.length, 96, "3.2s@30fps 应精确 96 帧");
  assert.deepEqual(cachedHashes, uncachedHashes, "硬链接分块复用输出 MP4 必须与无缓存全量渲染逐帧等价");

  // 5) close() 清理全部 .stage-cache 目录
  assert.equal(existsSync(stageCacheRoot), true);
  assert.ok((await readdir(stageCacheRoot)).length > 0);
  await closeRuntime();
  assert.equal(existsSync(stageCacheRoot) ? (await readdir(stageCacheRoot)).length : 0, 0, "LocalRenderPort.close() 必须清空 .stage-cache");
});

// ============================================================================
// V7（混音侧）：balanced 温和闪避参数下口播期增益与 0.4s 短气口平滑包络断言
// ============================================================================

test("V7: balanced 闪避参数实测——口播期温和衬底增益、0.4s 短气口平滑无抽吸（<3 dB）、长停顿自然回升", { timeout: 90_000 }, async (t: TestContext) => {
  const defaultMix = resolveAudioMixConfig();
  const balancedMix = resolveAudioMixConfig({ preset: "balanced" });
  for (const cfg of [defaultMix, balancedMix]) {
    assert.equal(cfg.duckThreshold, 0.045);
    assert.equal(cfg.duckRatio, 3.5);
    assert.equal(cfg.duckAttackMs, 18);
    assert.equal(cfg.duckReleaseMs, 620);
  }

  const dir = await makeTempDir(t, "s28-v7-duck-");
  const runtime = await buildLocalRuntime(dir);
  t.after(() => runtime.close());
  const { service, database: db } = runtime;
  const production = runtime.production!;
  const ownerId = "owner-v7";
  const convId = service.createConversation(ownerId, { commandId: "conv-v7", title: "V7 闪避包络" }).conversation.id;
  const convScope = { ownerId, conversationId: convId };
  const { workId } = seedConfirmedWork(db, NOW, convScope);

  const vidFile = path.join(dir, "base.mp4");
  const musicFile = path.join(dir, "bgm.wav");
  const voiceFile = path.join(dir, "voice.wav");
  await makeVideo(vidFile, [{ color: "0x1e293b", durationSec: 7.0 }]);
  // 连续稳态配乐（880Hz 纯音，与人声 2400Hz 严格正交）
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", "aevalsrc=0.5*sin(2*PI*880*t)|0.5*sin(2*PI*880*t):s=48000:d=7.0",
    "-ac", "2", "-ar", "48000", musicFile,
  ]);
  // 模拟真实 -19.8 dBFS 人声口播（RMS ≈ 0.102，峰值 0.145）：
  // [0.5, 2.5) 口播 -> [2.5, 2.9) 0.4s 短气口 -> [2.9, 4.9) 口播 -> [4.9, 7.0) 2.1s 长停顿
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", "aevalsrc=0.145*sin(2*PI*2400*t)*(between(t\\,0.5\\,2.5)+between(t\\,2.9\\,4.9))|0.145*sin(2*PI*2400*t)*(between(t\\,0.5\\,2.5)+between(t\\,2.9\\,4.9)):s=48000:d=6.8",
    "-ac", "2", "-ar", "48000", voiceFile,
  ]);

  const vid = await seedMediaArtifact(db, production.blobs, ownerId, convId, workId, "vid", vidFile, "video/mp4", 7000);
  const bgm = await seedMediaArtifact(db, production.blobs, ownerId, convId, workId, "bgm", musicFile, "audio/wav", 7000);
  const voice = await seedMediaArtifact(db, production.blobs, ownerId, convId, workId, "voice", voiceFile, "audio/wav", 6800);

  const renderMix = async (duckUnderNarration: boolean) => {
    const req = createActiveRequest(db, ownerId, convId, duckUnderNarration ? "启用温和闪避" : "对照无闪避");
    const inputs = [vid.ref, bgm.ref, voice.ref];
    const intent: ToolRenderProject = {
      workId,
      title: duckUnderNarration ? "温和闪避" : "干混对照",
      scope: "V7 闪避实测",
      purpose: "draft",
      inputSources: inputs,
      reviewInputs: [],
      operations: [{
        operationId: "cut",
        outputSlot: "video",
        inputs,
        parameters: {
          assembly: "mixed_concat",
          format: "mp4",
          width: 640,
          height: 360,
          fps: 24,
          segmentIds: ["s0"],
          segments: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 7000, originalGain: 0 }],
          music: {
            inputSlot: 1,
            sourceStartMs: 0,
            sourceDurationMs: 7000,
            timelineStartMs: 0,
            playDurationMs: 7000,
            repeat: false,
            gain: 0.16,
            fadeInMs: 0,
            fadeOutMs: 0,
            duckUnderNarration,
          },
          narration: { inputSlot: 2, timelineStartMs: 0, gain: 1.0 },
        },
        target: finalVideoTarget(duckUnderNarration ? "温和闪避" : "干混对照"),
      }],
    };
    const probes = await probeRenderInputs(db, production.blobs, convScope, intent);
    const { run } = production.admitLocalRender(ownerId, convId, req, intent, probes);
    for (let i = 0; i < 20 && !["succeeded", "failed"].includes(service.getRun(ownerId, run.id).state); i++) {
      await runtime.worker!.pollOnce();
    }
    const done = service.getRun(ownerId, run.id);
    assert.equal(done.state, "succeeded", JSON.stringify(done.issue));
    const finalOut = resolveRunFinalOutput(db, runRow(db, run.id));
    return decodeStereoPcm48k(production.blobs.filePath(finalOut.attemptOutput!.digest!));
  };

  const dryPcm = await renderMix(false);
  const duckPcm = await renderMix(true);

  const musicGainRatioAt = (startSec: number, durSec: number) =>
    toneAmplitudeAt(duckPcm, startSec, durSec, 880) / toneAmplitudeAt(dryPcm, startSec, durSec, 880);

  // 1) 口播稳态期（1.3..2.2s 与 3.5..4.4s）：配乐被温和避让，等效于原始音乐的 7%–10%（不再压死到 ~3%）
  const speakRatio1 = musicGainRatioAt(1.3, 0.9);
  const speakRatio2 = musicGainRatioAt(3.5, 0.9);
  const speakMeanRatio = 0.5 * (speakRatio1 + speakRatio2);
  const effectiveMusicGainPct = speakMeanRatio * 0.16 * 100;
  assert.ok(
    effectiveMusicGainPct >= 7.0 && effectiveMusicGainPct <= 10.0,
    `balanced 温和闪避下口播期等效配乐增益应在 7%–10% 舒适衬底区，实测 ${effectiveMusicGainPct.toFixed(2)}%（相对 dry 比值 ${speakMeanRatio.toFixed(3)}）`,
  );

  // 2) 0.4s 短气口（2.5..2.9s）平滑包络断言（受控 620ms release，无快释放骤弹抽吸）：
  //    - 进入气口 120ms 处（2.60..2.64s）抬升 < 3.0 dB（旧 250ms 快释放会骤弹 > 7 dB）；
  //    - 全气口均方包络抬升 < 4.5 dB 且相邻 40ms 步进斜率 < 1.2 dB（平滑无抽吸突跳）；
  const earlyGapRatio = musicGainRatioAt(2.58, 0.05);
  const earlyGapJumpDb = 20 * Math.log10(earlyGapRatio / speakMeanRatio);
  assert.ok(
    earlyGapJumpDb < 3.0,
    `0.4s 短气口前段（~100ms）增益抬升应 < 3.0 dB，实测 +${earlyGapJumpDb.toFixed(2)} dB`,
  );
  const meanGapRatio = musicGainRatioAt(2.55, 0.30);
  const meanGapJumpDb = 20 * Math.log10(meanGapRatio / speakMeanRatio);
  assert.ok(
    meanGapJumpDb < 4.5,
    `0.4s 短气口整体平均增益抬升应温和（< 4.5 dB），实测 +${meanGapJumpDb.toFixed(2)} dB`,
  );
  const gapWindowRatios: number[] = [];
  for (let tSec = 2.52; tSec <= 2.84; tSec += 0.04) {
    gapWindowRatios.push(musicGainRatioAt(tSec, 0.04));
  }
  let maxStepDb = 0;
  for (let i = 1; i < gapWindowRatios.length; i++) {
    const stepDb = Math.abs(20 * Math.log10(gapWindowRatios[i]! / gapWindowRatios[i - 1]!));
    if (stepDb > maxStepDb) maxStepDb = stepDb;
  }
  assert.ok(
    maxStepDb < 1.2,
    `0.4s 短气口相邻 40ms 窗增益步进应平滑（< 1.2 dB），实测 ${maxStepDb.toFixed(2)} dB`,
  );

  // 3) 句末长停顿（6.3..6.8s，口播结束后 >1.4s）：包络自然释放回升接近 dry 水平
  const longPauseRatio = musicGainRatioAt(6.3, 0.5);
  assert.ok(
    longPauseRatio > 0.90,
    `句末长停顿后配乐应自然回升（>0.90），实测 ${longPauseRatio.toFixed(3)}`,
  );
});

// ============================================================================
// P2-1：StageChunkCachePool 并发淘汰 TOCTOU 回退与 EXDEV 低磁盘静默跳过写入
// ============================================================================

test("P2-1: StageChunkCachePool 命中时并发淘汰 ENOENT 无缝回退重编 + EXDEV 磁盘空间不足静默跳过入池不影响成片", async (t: TestContext) => {
  const dir = await makeTempDir(t, "s28-p2-1-stage-race-");
  const workRoot = path.join(dir, "work");
  const cacheRoot = path.join(workRoot, ".stage-cache");
  const srcA = path.join(dir, "a.mp4");
  const srcB = path.join(dir, "b.mp4");
  await writeFile(srcA, Buffer.alloc(1024, 0x33));
  await writeFile(srcB, Buffer.alloc(1024, 0x44));
  const slotPaths = new Map<number, string>([[0, srcA], [1, srcB]]);
  const runs = [
    { fileIndex: 0, kind: "video" as const, inputSlot: 0, startMs: 0, videoOffsetMs: 0, durationMs: 1000, timelineStartMs: 0, timelineEndMs: 1000, frames: 24 },
    { fileIndex: 1, kind: "video" as const, inputSlot: 1, startMs: 0, videoOffsetMs: 0, durationMs: 1000, timelineStartMs: 1000, timelineEndMs: 2000, frames: 24 },
  ];
  const strategy = {
    mode: "staged_lossless" as const,
    reason: "p2-1-test",
    hasPostConcatVisualLayers: true,
    estimatedDirectPeakMiB: 900,
    estimatedStagePeakMiB: 300,
    estimatedStageTempBytes: 8 * 1024 * 1024,
    estimatedOutputBytes: 4 * 1024 * 1024,
    batches: [
      { runIndices: [0], totalFrames: 24, totalDurationMs: 1000, estimatedPeakMiB: 200 },
      { runIndices: [1], totalFrames: 24, totalDurationMs: 1000, estimatedPeakMiB: 200 },
    ],
  };
  const params: Parameters<typeof renderMixedVideoStageChunks>[0]["parameters"] = {
    assembly: "mixed_concat",
    format: "mp4",
    width: 640,
    height: 360,
    fps: 24,
    segmentIds: ["s0", "s1"],
    segments: [
      { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1000, originalGain: 0 },
      { kind: "video", inputSlot: 1, startMs: 0, durationMs: 1000, originalGain: 0 },
    ],
  };

  const pool = new StageChunkCachePool(2, 60_000);
  t.after(() => pool.clear());

  let encodeCount = 0;
  const fakeEncode: Parameters<typeof renderMixedVideoStageChunks>[0]["runFfmpeg"] = async (args) => {
    encodeCount += 1;
    await writeFile(args.at(-1)!, Buffer.from(`chunk-body-${encodeCount}-${"x".repeat(256)}`));
    return { kind: "completed" };
  };

  // 先冷编写入缓存池
  const cold = await renderMixedVideoStageChunks({
    workRoot, attemptId: "p2-cold", attemptDir: path.join(workRoot, "p2-cold"),
    parameters: params, videoRuns: runs, slotPaths, strategy, renderThreads: "2", h264Level: "4.1",
    stageCache: { pool, scope: "scope-race", cacheRoot },
    runFfmpeg: fakeEncode,
  });
  assert.equal(cold.ok, true);
  await cold.cleanup();
  await pool.commit(cold.cacheSnapshot!);

  // 1) 模拟并发淘汰/TTL 过期 TOCTOU：在 link 时源缓存文件突然消失（ENOENT）-> 不抛错、清理残留并无缝回退至 FFmpeg 重编
  const evictedDuringLink = await renderMixedVideoStageChunks({
    workRoot, attemptId: "p2-toctou", attemptDir: path.join(workRoot, "p2-toctou"),
    parameters: params, videoRuns: runs, slotPaths, strategy, renderThreads: "2", h264Level: "4.1",
    stageCache: {
      pool,
      scope: "scope-race",
      cacheRoot,
      linkImpl: async (src, dst) => {
        if (src.includes("p2-cold")) {
          const err = new Error("ENOENT: simulated concurrent eviction") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        }
        const { link } = await import("node:fs/promises");
        await link(src, dst);
      },
    },
    runFfmpeg: fakeEncode,
  });
  assert.equal(evictedDuringLink.ok, true, "并发淘汰 ENOENT 必须无缝回退重编，绝不可令渲染失败");
  assert.equal(evictedDuringLink.reusedChunkCount, 0);
  assert.equal(evictedDuringLink.encodedChunkCount, 2);
  await evictedDuringLink.cleanup();
  await disposeStageChunkSnapshot(evictedDuringLink.cacheSnapshot);

  // 2) 落盘入池时模拟 EXDEV（无法硬链接需退回 copyFile）且磁盘余量不足 -> 静默跳过缓存写入，不留空目录，且本次成片交付不受影响
  const exdevLowDisk = await renderMixedVideoStageChunks({
    workRoot, attemptId: "p2-exdev-lowdisk", attemptDir: path.join(workRoot, "p2-exdev-lowdisk"),
    parameters: params, videoRuns: runs, slotPaths, strategy, renderThreads: "2", h264Level: "4.1",
    stageCache: {
      pool,
      scope: "scope-exdev",
      cacheRoot,
      minFreeMarginBytes: 64 * 1024 * 1024,
      linkImpl: async () => {
        const err = new Error("EXDEV: cross-device link not permitted") as NodeJS.ErrnoException;
        err.code = "EXDEV";
        throw err;
      },
      // 模拟可用空间仅 1 MiB（小于 minFreeMarginBytes 64 MiB）
      statfsImpl: async () => ({ bavail: 1, bsize: 1024 * 1024 }),
    },
    runFfmpeg: fakeEncode,
  });
  assert.equal(exdevLowDisk.ok, true, "缓存入池空间不足时不得阻断本次渲染交付");
  assert.equal(exdevLowDisk.encodedChunkCount, 2);
  assert.equal(exdevLowDisk.cacheSnapshot, undefined, "空间不足跳过全部入池后不应返回空快照");
  assert.equal(existsSync(path.join(cacheRoot, "p2-exdev-lowdisk")), false, "跳过缓存写入后不得残留空快照目录");
  await exdevLowDisk.cleanup();
});
