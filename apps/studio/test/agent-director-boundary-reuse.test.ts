import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import type { InputRef } from "../src/shared/agent/generated/contracts.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { nextQueueSeq, nextSeq } from "../src/server/agent/conversation-store.js";
import { openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import {
  MAX_EXACT_SCAN_FRAMES,
  resolveShotBoundaryScanPlan,
  SCAN_GRAY_BYTES,
  SCAN_RGB_BYTES,
  tryReuseExactBoundaryScan,
  type DecodedScanFrame,
  type ReusableBoundaryScan,
} from "../src/server/agent/director/cut-boundaries.js";
import { planShotSelectionFrames } from "../src/server/agent/director/frame-sampling.js";
import { scanLocalMediaSignalsCached } from "../src/server/agent/director/media-review.js";
import { inspectShotCandidates } from "../src/server/agent/director/shot-selection.js";
import { getMediaSchedulerStats } from "../src/server/agent/local-media-scheduler.js";
import { probeVideoFile } from "../src/server/agent/media-probe.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";

const runExec = promisify(execFile);
const ownerId = "owner-boundary-reuse";
const nowIso = "2026-12-22T02:00:00.000Z";
const clock = () => nowIso;

type RevisionRef = Extract<InputRef, { kind: "artifact_revision" }>;

interface ReuseFixture {
  dir: string;
  db: AgentDatabase;
  blobs: ProductionBlobs;
  conversationId: string;
  workId: string;
  makeContext: (userText: string) => RequestContext;
  seedVideo: (file: string, durationMs: number, title?: string) => Promise<{
    artifactId: string;
    revisionId: string;
    blobId: string;
    blobDigest: string;
    ref: RevisionRef;
  }>;
}

async function setupFixture(t: TestContext, prefix: string): Promise<ReuseFixture> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  const db = openAgentDatabase(path.join(dir, "data"));
  const blobs = new ProductionBlobs(db, path.join(dir, "blobs"), clock);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const conversationId = newAgentId("conv");
  db.prepare(
    `INSERT INTO conversations(id,owner_id,title,revision,created_seq,epoch,pi_session_id,created_at,updated_at)
     VALUES(?,?,?,1,1,0,?,?,?)`,
  ).run(conversationId, ownerId, "同候选边界扫描复用回归", `pi-${conversationId}`, nowIso, nowIso);
  const seeded = seedConfirmedWork(db, nowIso, { ownerId, conversationId });
  let counter = 0;

  const makeContext = (userText: string): RequestContext => {
    counter += 1;
    db.prepare("UPDATE requests SET state = 'completed' WHERE conversation_id = ? AND state = 'running'").run(conversationId);
    const msgId = `msg-${counter}-${newAgentId("m")}`;
    const reqId = `req-${counter}-${newAgentId("r")}`;
    const emptyRefs = JSON.stringify({ artifacts: [], proposalIds: [], runIds: [], materialBatchIds: [] });
    db.prepare(
      `INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,text,references_json,created_seq,created_at,updated_at)
       VALUES(?,?,?,?, 'user','chat','running', ?, ?, ?, ?, ?)`,
    ).run(msgId, conversationId, ownerId, reqId, userText, emptyRefs, nextSeq(db, "messages", conversationId), nowIso, nowIso);
    db.prepare(
      `INSERT INTO requests(id,conversation_id,owner_id,command_id,message_id,text,mode,state,queue_seq,execution_epoch,created_at,updated_at)
       VALUES(?,?,?,?,?,?,'new','running',?,1,?,?)`,
    ).run(reqId, conversationId, ownerId, `cmd-${counter}`, msgId, userText, nextQueueSeq(db, conversationId), nowIso, nowIso);
    return {
      actorId: ownerId,
      conversationId,
      requestId: reqId,
      executionEpoch: 1,
      target: null,
      actionSourceMessageId: msgId,
      toolCallId: `tc-${counter}`,
    } as unknown as RequestContext;
  };

  const seedVideo: ReuseFixture["seedVideo"] = async (file, durationMs, title = "空镜候选") => {
    const bytes = await readFile(file);
    const blob = blobs.persist(ownerId, conversationId, bytes, "video/mp4", durationMs);
    const content = {
      format: "media",
      blobId: blob.id,
      mimeType: "video/mp4",
      durationMs,
    };
    const artifactId = newAgentId("art");
    const revisionId = newAgentId("rev");
    db.prepare(
      `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
       VALUES(?,?,?,?, 'video', ?, ?, 1, ?, ?, ?)`,
    ).run(artifactId, conversationId, ownerId, title, seeded.workId, revisionId, nextSeq(db, "artifacts", conversationId), nowIso, nowIso);
    const revDigest = digestOf(content);
    db.prepare(
      `INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,digest,content_json,created_at)
       VALUES(?,?,1,NULL,?,?,?)`,
    ).run(revisionId, artifactId, revDigest, canonicalJson(content), nowIso);
    return {
      artifactId,
      revisionId,
      blobId: blob.id,
      blobDigest: blob.digest,
      ref: { kind: "artifact_revision", artifactId, revisionId, digest: revDigest },
    };
  };

  return { dir, db, blobs, conversationId, workId: seeded.workId, makeContext, seedVideo };
}

/** 构造无音轨多硬切短视频（纯本地 lavfi 合成，不依赖任何真实素材）。 */
async function makeSilentCutVideo(
  outFile: string,
  options: { fps: number; seg1Sec: number; seg2Sec: number; color1?: string; color2?: string; size?: string },
): Promise<void> {
  const size = options.size ?? "640x360";
  const c1 = options.color1 ?? "0x1d4ed8";
  const c2 = options.color2 ?? "0xdc2626";
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=${c1}:s=${size}:r=${options.fps}:d=${options.seg1Sec.toFixed(3)}`,
    "-f", "lavfi", "-i", `color=c=${c2}:s=${size}:r=${options.fps}:d=${options.seg2Sec.toFixed(3)}`,
    "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
    "-map", "[v]",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    outFile,
  ]);
}

/** 构造真实 VFR 短视频（前半段与后半段帧间隔不同，验证 VFR 下的严格复用与一致性）。 */
async function makeVfrCutVideo(outFile: string): Promise<void> {
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", "color=c=0x2563eb:s=320x180:r=15:d=1.6",
    "-f", "lavfi", "-i", "color=c=0x16a34a:s=320x180:r=30:d=1.6",
    "-filter_complex", "[0:v]settb=AVTB,setpts=PTS-STARTPTS[v0];[1:v]settb=AVTB,setpts=PTS-STARTPTS+1.6/TB[v1];[v0][v1]concat=n=2:v=1:a=0[v]",
    "-map", "[v]",
    "-fps_mode", "vfr",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    outFile,
  ]);
}

function makeSyntheticFrame(ptsSec: number, value = 128): DecodedScanFrame {
  return {
    ptsSec,
    timeMs: Math.round(ptsSec * 1000),
    rgb: Buffer.alloc(SCAN_RGB_BYTES, value),
    luma: Buffer.alloc(SCAN_GRAY_BYTES, value),
  };
}

test("1. 同候选全片短片（30fps 含末帧取整差）消除重复 boundary scan 且输出与 forceRefresh 完全一致", { timeout: 60_000 }, async (t: TestContext) => {
  const fx = await setupFixture(t, "frame-reuse-30fps-");
  const clipPath = path.join(fx.dir, "broll-30fps.mp4");
  await makeSilentCutVideo(clipPath, { fps: 30, seg1Sec: 2.0, seg2Sec: 2.0 });
  const facts = await probeVideoFile(clipPath);
  assert.equal(facts.hasAudio, false);
  const seeded = await fx.seedVideo(clipPath, facts.videoDurationMs, "空镜30fps");
  const userText = "请看画面选镜，帮我挑这个空镜候选。";
  const ctx = fx.makeContext(userText);

  const ffmpegBefore = getMediaSchedulerStats().ffmpeg.totalRun;
  const reusedRun = await inspectShotCandidates(
    fx.db,
    fx.blobs,
    nowIso,
    ctx,
    { workId: fx.workId, candidates: [seeded.ref], includeDialogue: false, maxFramesPerCandidate: 2 },
    { userText },
  );
  const ffmpegAfter = getMediaSchedulerStats().ffmpeg.totalRun;

  const cand = reusedRun.result.candidates[0]!;
  assert.equal(cand.visualSent, true);
  assert.ok(cand.sampledFrames.length >= 1 && cand.sampledFrames.length <= 2);
  // 无音轨全片冷启动：scanBlackFreezeSilence(1) + 单次 boundary scan(1) + extractVideoFrames(sampledFrames.length)
  const expectedFfmpegRuns = 1 + 1 + cand.sampledFrames.length;
  assert.equal(
    ffmpegAfter - ffmpegBefore,
    expectedFfmpegRuns,
    `同候选短片全片扫描应只做 1 次 boundary scan（总 ffmpeg=${expectedFfmpegRuns}），实际 ${ffmpegAfter - ffmpegBefore}`,
  );

  // forceRefresh: true 必须按原语义分别扫描，不做同次复用，且输出与复用版完全一致。
  const ctxFresh = fx.makeContext(userText);
  const freshBefore = getMediaSchedulerStats().ffmpeg.totalRun;
  const freshRun = await inspectShotCandidates(
    fx.db,
    fx.blobs,
    nowIso,
    ctxFresh,
    { workId: fx.workId, candidates: [seeded.ref], includeDialogue: false, maxFramesPerCandidate: 2, forceRefresh: true },
    { userText },
  );
  const freshAfter = getMediaSchedulerStats().ffmpeg.totalRun;
  const freshCand = freshRun.result.candidates[0]!;
  assert.equal(
    freshAfter - freshBefore,
    1 + 2 + freshCand.sampledFrames.length,
    "forceRefresh 必须走原语义双次扫描，不复用",
  );
  assert.deepEqual(cand.sampledFrames, freshCand.sampledFrames, "复用与原生扫描的关键帧结果必须完全一致");
  assert.deepEqual(cand.localSignals, freshCand.localSignals, "复用与原生扫描的本地信号必须完全一致");
  assert.equal(cand.deduplicatedFrameCount, freshCand.deduplicatedFrameCount);
  assert.equal(cand.suspectFrameCount, freshCand.suspectFrameCount);
  assert.deepEqual(reusedRun.result.continuityChecks, freshRun.result.continuityChecks);

  // 确认磁盘缓存文件不落任何原始扫描帧数组。
  const cacheDir = path.join(path.dirname(fx.blobs.transferRoot), "director-shot-cache");
  const files = await readdir(cacheDir);
  for (const name of files) {
    const raw = await readFile(path.join(cacheDir, name), "utf8");
    assert.equal(raw.includes("reusableBoundaryScan"), false, `${name} 不得落盘 reusableBoundaryScan`);
    assert.equal(raw.includes("\"ptsSec\""), false, `${name} 不得落盘原始扫描帧`);
  }
});

test("2. 非视觉外发路径（includeVisualFrames=false）两条不同短片均消除重复扫描且连续性一致", { timeout: 60_000 }, async (t: TestContext) => {
  const fx = await setupFixture(t, "frame-reuse-novis-");
  const clipA = path.join(fx.dir, "clip-a.mp4");
  const clipB = path.join(fx.dir, "clip-b.mp4");
  // 不同色彩确保两条 blobDigest 完全不同，均为冷缓存。
  await makeSilentCutVideo(clipA, { fps: 24, seg1Sec: 1.5, seg2Sec: 1.5, color1: "0x1d4ed8", color2: "0xdc2626" });
  await makeSilentCutVideo(clipB, { fps: 24, seg1Sec: 1.5, seg2Sec: 1.5, color1: "0x15803d", color2: "0xca8a04" });
  const factsA = await probeVideoFile(clipA);
  const factsB = await probeVideoFile(clipB);
  const seedA = await fx.seedVideo(clipA, factsA.videoDurationMs, "A");
  const seedB = await fx.seedVideo(clipB, factsB.videoDurationMs, "B");
  assert.notEqual(seedA.blobDigest, seedB.blobDigest);
  const userText = "请先做本地连续性排查。";
  const ctx = fx.makeContext(userText);

  const before = getMediaSchedulerStats().ffmpeg.totalRun;
  const res = await inspectShotCandidates(
    fx.db,
    fx.blobs,
    nowIso,
    ctx,
    { workId: fx.workId, candidates: [seedA.ref, seedB.ref], includeVisualFrames: false, includeDialogue: false },
    { userText },
  );
  const after = getMediaSchedulerStats().ffmpeg.totalRun;
  // 每条无音轨不外发：scanBlackFreezeSilence(1) + boundary scan(1) = 2；两条合计 4（原为 6）。
  assert.equal(after - before, 4, `两条独立冷片无视觉外发应共执行 4 次 ffmpeg，实际 ${after - before}`);
  assert.equal(res.result.continuityChecks.length, 1);
  assert.notEqual(res.result.continuityChecks[0]!.edgeVisualDelta, null);

  // 对照 forceRefresh：应回退为每条双次扫描（总 6 次），且连续性结果完全一致。
  const ctxFresh = fx.makeContext(userText);
  const freshBefore = getMediaSchedulerStats().ffmpeg.totalRun;
  const freshRes = await inspectShotCandidates(
    fx.db,
    fx.blobs,
    nowIso,
    ctxFresh,
    { workId: fx.workId, candidates: [seedA.ref, seedB.ref], includeVisualFrames: false, includeDialogue: false, forceRefresh: true },
    { userText },
  );
  const freshAfter = getMediaSchedulerStats().ffmpeg.totalRun;
  assert.equal(freshAfter - freshBefore, 6, "forceRefresh 应执行 6 次 ffmpeg");
  assert.deepEqual(res.result.continuityChecks, freshRes.result.continuityChecks);
});

test("3. 限定区间、多段区间、窄时点、缓存预热不全必须回退原语义且绝不泄露范围外帧", { timeout: 60_000 }, async (t: TestContext) => {
  const fx = await setupFixture(t, "frame-reuse-guards-");
  const clipPath = path.join(fx.dir, "guarded.mp4");
  await makeSilentCutVideo(clipPath, { fps: 24, seg1Sec: 2.0, seg2Sec: 2.0 });
  const facts = await probeVideoFile(clipPath);
  const seeded = await fx.seedVideo(clipPath, facts.videoDurationMs, "受限测试片");

  // 3a) 限定区间：不得复用，且所有采样帧严格落在 [500, 1500] 内。
  const scopedText = "只看第0.5秒到1.5秒画面，核对镜头。";
  const ctxScoped = fx.makeContext(scopedText);
  const scopedBefore = getMediaSchedulerStats().ffmpeg.totalRun;
  const scopedRes = await inspectShotCandidates(
    fx.db,
    fx.blobs,
    nowIso,
    ctxScoped,
    { workId: fx.workId, candidates: [seeded.ref], includeDialogue: false, maxFramesPerCandidate: 2 },
    { userText: scopedText },
  );
  const scopedAfter = getMediaSchedulerStats().ffmpeg.totalRun;
  const scopedCand = scopedRes.result.candidates[0]!;
  assert.ok(scopedCand.sampledFrames.length >= 1);
  assert.ok(scopedCand.sampledFrames.every(f => f.timeMs >= 500 && f.timeMs <= 1500), "限定区间不得泄露范围外帧");
  assert.equal(
    scopedAfter - scopedBefore,
    1 + 2 + scopedCand.sampledFrames.length,
    "限定区间不得复用带外扩的信号边界扫描，必须走原语义",
  );

  // 3b) 窄时点（只看第 1 秒）：走 explicitOnlyTimesMs，不触发复用，仅抽取 1000ms。
  const pointClipPath = path.join(fx.dir, "point-only.mp4");
  await makeSilentCutVideo(pointClipPath, { fps: 24, seg1Sec: 1.7, seg2Sec: 1.7, color1: "0x0f766e", color2: "0x9333ea" });
  const pointFacts = await probeVideoFile(pointClipPath);
  const seedPoint = await fx.seedVideo(pointClipPath, pointFacts.videoDurationMs, "窄时点片");
  const pointText = "只看第1秒画面。";
  const ctxPoint = fx.makeContext(pointText);
  const pointRes = await inspectShotCandidates(
    fx.db,
    fx.blobs,
    nowIso,
    ctxPoint,
    { workId: fx.workId, candidates: [seedPoint.ref], includeDialogue: false, maxFramesPerCandidate: 2 },
    { userText: pointText },
  );
  assert.deepEqual(pointRes.result.candidates[0]!.sampledFrames.map(f => f.timeMs), [1000]);

  // 3c) 信号缓存已预热（sigHit=true，全局缓存不保存大帧）但关键帧缓存未命中：必须回退原语义补扫且输出一致。
  const clipWarm = path.join(fx.dir, "warm.mp4");
  await makeSilentCutVideo(clipWarm, { fps: 24, seg1Sec: 1.8, seg2Sec: 1.8, color1: "0x334155", color2: "0xf97316" });
  const warmFacts = await probeVideoFile(clipWarm);
  const seedWarm = await fx.seedVideo(clipWarm, warmFacts.videoDurationMs, "预热缓存片");
  const warmFile = fx.blobs.filePath(seedWarm.blobDigest);
  const coldSig = await scanLocalMediaSignalsCached(seedWarm.blobDigest, warmFile, warmFacts.videoDurationMs, {
    isVideo: true,
    hasAudio: false,
    scope: { startMs: 0, endMs: warmFacts.videoDurationMs },
    isScoped: false,
    frameRate: warmFacts.nominalFrameRate ?? warmFacts.frameRate,
    includeReusableBoundaryScan: true,
  });
  assert.equal(coldSig.cacheHit, false);
  assert.ok(coldSig.reusableBoundaryScan, "冷扫描请求瞬态句柄时应返回");

  // 再次命中全局信号缓存时，绝不从全局缓存返还大帧句柄。
  const warmSig = await scanLocalMediaSignalsCached(seedWarm.blobDigest, warmFile, warmFacts.videoDurationMs, {
    isVideo: true,
    hasAudio: false,
    scope: { startMs: 0, endMs: warmFacts.videoDurationMs },
    isScoped: false,
    frameRate: warmFacts.nominalFrameRate ?? warmFacts.frameRate,
    includeReusableBoundaryScan: true,
  });
  assert.equal(warmSig.cacheHit, true);
  assert.equal(warmSig.reusableBoundaryScan, undefined, "全局信号缓存不得保存或返还原始解码帧");

  const fullText = "请看画面选镜，帮我挑候选。";
  const ctxWarm = fx.makeContext(fullText);
  const warmBefore = getMediaSchedulerStats().ffmpeg.totalRun;
  const warmRes = await inspectShotCandidates(
    fx.db,
    fx.blobs,
    nowIso,
    ctxWarm,
    { workId: fx.workId, candidates: [seedWarm.ref], includeDialogue: false, maxFramesPerCandidate: 2 },
    { userText: fullText },
  );
  const warmAfter = getMediaSchedulerStats().ffmpeg.totalRun;
  const warmCand = warmRes.result.candidates[0]!;
  assert.equal(warmRes.result.cacheStats.signalCacheHits, 1, "应命中信号缓存");
  // sigHit=true（0 次信号 ffmpeg）+ planShotSelectionFrames 原生 boundary scan(1) + extractVideoFrames(n)
  assert.equal(
    warmAfter - warmBefore,
    1 + warmCand.sampledFrames.length,
    "信号缓存命中但无瞬态帧时必须回退原生 boundary scan",
  );
  const expectedPlan = await planShotSelectionFrames(warmFile, warmFacts, {
    suspectRangesMs: warmCand.localSignals.suspectRangesMs,
    maxFrames: 2,
  });
  assert.deepEqual(
    warmCand.sampledFrames.map(f => f.timeMs),
    expectedPlan.frames.map(f => f.timeMs),
  );
});

test("4. 严格等价边界：VFR、末帧超界、20s 精度边界、高帧率/长片、多段授权与截断保护", { timeout: 60_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-reuse-math-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 4a) 真实 VFR 夹具：复用与原生 planShotSelectionFrames 必须逐字段一致。
  const vfrFile = path.join(dir, "vfr-cut.mp4");
  await makeVfrCutVideo(vfrFile);
  const vfrFacts = await probeVideoFile(vfrFile);
  const vfrSig = await scanLocalMediaSignalsCached("vfr-digest-1", vfrFile, vfrFacts.videoDurationMs, {
    isVideo: true,
    hasAudio: false,
    scope: { startMs: 0, endMs: vfrFacts.videoDurationMs },
    isScoped: false,
    frameRate: vfrFacts.nominalFrameRate ?? vfrFacts.frameRate,
    includeReusableBoundaryScan: true,
  });
  const freshVfrPlan = await planShotSelectionFrames(vfrFile, vfrFacts, { maxFrames: 4 });
  const reusedVfrBefore = getMediaSchedulerStats().ffmpeg.totalRun;
  const reusedVfrPlan = await planShotSelectionFrames(vfrFile, vfrFacts, {
    maxFrames: 4,
    ...(vfrSig.reusableBoundaryScan ? { reusableBoundaryScan: vfrSig.reusableBoundaryScan, blobDigest: "vfr-digest-1" } : {}),
  });
  const reusedVfrAfter = getMediaSchedulerStats().ffmpeg.totalRun;
  assert.deepEqual(reusedVfrPlan, freshVfrPlan, "真实 VFR 夹具复用后规划结果必须与原生完全一致");
  if (vfrSig.reusableBoundaryScan) {
    // 若通过可证等价校验，则 0 次额外 ffmpeg；若因 VFR 帧率/末帧不满足等价条件，则自动回退 1 次 ffmpeg。
    assert.ok(reusedVfrAfter - reusedVfrBefore === 0 || reusedVfrAfter - reusedVfrBefore === 1);
  }

  // 4b) 正常短片直接复用 planShotSelectionFrames：验证 0 次额外 ffmpeg，且多段 authorizedRanges / explicitTimesMs 必拒复用。
  const shortFile = path.join(dir, "short-30fps.mp4");
  await makeSilentCutVideo(shortFile, { fps: 30, seg1Sec: 1.5, seg2Sec: 1.5, color1: "0x1e3a8a", color2: "0xb91c1c" });
  const shortFacts = await probeVideoFile(shortFile);
  const shortSig = await scanLocalMediaSignalsCached("short-digest-1", shortFile, shortFacts.videoDurationMs, {
    isVideo: true,
    hasAudio: false,
    scope: { startMs: 0, endMs: shortFacts.videoDurationMs },
    isScoped: false,
    frameRate: shortFacts.nominalFrameRate ?? shortFacts.frameRate,
    includeReusableBoundaryScan: true,
  });
  assert.ok(shortSig.reusableBoundaryScan, "短片 30fps 冷扫描应产出可复用句柄");

  const freshShort = await planShotSelectionFrames(shortFile, shortFacts, { maxFrames: 4 });
  const f0 = getMediaSchedulerStats().ffmpeg.totalRun;
  const reusedShort = await planShotSelectionFrames(shortFile, shortFacts, {
    maxFrames: 4,
    reusableBoundaryScan: shortSig.reusableBoundaryScan,
    blobDigest: "short-digest-1",
  });
  const f1 = getMediaSchedulerStats().ffmpeg.totalRun;
  assert.equal(f1 - f0, 0, "全片可证等价短片复用时 planShotSelectionFrames 应 0 次 ffmpeg");
  assert.deepEqual(reusedShort, freshShort, "全片短片复用 plan 必须与原生逐字段一致");

  // 多段 authorizedRanges 即使传入 reusableBoundaryScan 也绝不可复用且绝不越界。
  const fMulti0 = getMediaSchedulerStats().ffmpeg.totalRun;
  const multiPlan = await planShotSelectionFrames(shortFile, shortFacts, {
    authorizedRanges: [{ startMs: 200, endMs: 900 }, { startMs: 1800, endMs: 2600 }],
    maxFrames: 4,
    reusableBoundaryScan: shortSig.reusableBoundaryScan,
    blobDigest: "short-digest-1",
  });
  const fMulti1 = getMediaSchedulerStats().ffmpeg.totalRun;
  assert.equal(fMulti1 - fMulti0, 2, "多段授权区间必须按段走原生扫描，绝不复用全片句柄");
  assert.ok(
    multiPlan.frames.every(f => (f.timeMs >= 200 && f.timeMs <= 900) || (f.timeMs >= 1800 && f.timeMs <= 2600)),
    "多段授权不得泄露区间外帧",
  );

  // 显式单点 explicitTimesMs 必拒复用。
  const fExp0 = getMediaSchedulerStats().ffmpeg.totalRun;
  await planShotSelectionFrames(shortFile, shortFacts, {
    explicitTimesMs: [1000],
    maxFrames: 4,
    reusableBoundaryScan: shortSig.reusableBoundaryScan,
    blobDigest: "short-digest-1",
  });
  const fExp1 = getMediaSchedulerStats().ffmpeg.totalRun;
  assert.equal(fExp1 - fExp0, 1, "携带 explicitTimesMs 时必须回退原生扫描");

  // 4c) 精准边界不变量单元测试（覆盖所有不可证场景，防止精度降级与末帧偏差）。
  const baseFrames = [makeSyntheticFrame(0), makeSyntheticFrame(1.0), makeSyntheticFrame(14.95)];
  const baseExactPlan = resolveShotBoundaryScanPlan({ startMs: 0, endMs: 15_000 }, 15_000, {
    frameRate: 30,
    padOutsideScope: false,
  });
  assert.equal(baseExactPlan.kind, "exact");
  const baseReusable: ReusableBoundaryScan = {
    file: "/tmp/a.mp4",
    blobDigest: "digest-a",
    durationMs: 15_000,
    scope: { startMs: 0, endMs: 15_000 },
    isScoped: false,
    padOutsideScope: false,
    plan: baseExactPlan,
    completeUnclipped: true,
    result: {
      frames: baseFrames,
      analysis: {
        precision: "exact_frame",
        searchWindowMs: { startMs: 0, endMs: 15_000 },
        decodedFrameCount: baseFrames.length,
        frameStepMs: 33.33,
        cuts: [{
          atMs: 14_967,
          beforeMs: 14_933,
          relation: "inside",
          confidence: "high",
          precision: "exact_frame",
          deltaScore: 40,
          spikeRatio: 8,
        }],
        refinedPatchWindow: null,
      },
    },
  };

  // 正例：15s 30fps（lastFrameMs = 14966，trimEndSec = 15.016），且位于 14967ms 的切点应被重标为 adjacent_after。
  const ok = tryReuseExactBoundaryScan(baseReusable, {
    file: "/tmp/a.mp4",
    blobDigest: "digest-a",
    range: { startMs: 0, endMs: 14_966 },
    durationMs: 15_000,
    frameRate: 30,
    maxCoarseFrames: 180,
  });
  assert.ok(ok, "正常 15s 30fps 应通过等价证明");
  assert.equal(ok.analysis.cuts[0]!.relation, "adjacent_after", "超出 target range.endMs 的切点必须重标为 adjacent_after");

  // 反例 1：末帧真实 ptsSec >= targetTrimEndSec - 0.001（例如 VFR 末帧落入 15.020s，会被目标 trim=15.016 裁掉）。
  const trailingFrameReusable: ReusableBoundaryScan = {
    ...baseReusable,
    result: {
      ...baseReusable.result,
      frames: [...baseFrames, makeSyntheticFrame(15.02)],
    },
  };
  assert.equal(
    tryReuseExactBoundaryScan(trailingFrameReusable, {
      file: "/tmp/a.mp4",
      blobDigest: "digest-a",
      range: { startMs: 0, endMs: 14_966 },
      durationMs: 15_000,
      frameRate: 30,
      maxCoarseFrames: 180,
    }),
    null,
    "存在超出目标 trimEndSec 的尾帧时必须拒绝复用",
  );

  // 反例 2：VFR 帧率差异导致源为 coarse_then_refine（nominal=60fps），目标为 exact（avg=30fps）-> 绝不可降精度复用。
  const highFpsPlan = resolveShotBoundaryScanPlan({ startMs: 0, endMs: 15_000 }, 15_000, {
    frameRate: 60,
    padOutsideScope: false,
  });
  assert.equal(highFpsPlan.kind, "coarse_then_refine");
  assert.equal(
    tryReuseExactBoundaryScan({ ...baseReusable, plan: highFpsPlan }, {
      file: "/tmp/a.mp4",
      blobDigest: "digest-a",
      range: { startMs: 0, endMs: 14_966 },
      durationMs: 15_000,
      frameRate: 30,
      maxCoarseFrames: 180,
    }),
    null,
    "源扫描为 60fps coarse_then_refine 时不得复用给 30fps exact 目标",
  );

  // 反例 3：反之，源为 exact（nominal=30fps），目标为 coarse_then_refine（avg=60fps）-> 亦须拒绝。
  assert.equal(
    tryReuseExactBoundaryScan(baseReusable, {
      file: "/tmp/a.mp4",
      blobDigest: "digest-a",
      range: { startMs: 0, endMs: 14_983 },
      durationMs: 15_000,
      frameRate: 60,
      maxCoarseFrames: 180,
    }),
    null,
    "目标有效计划为 coarse_then_refine 时不得复用",
  );

  // 反例 4：20s 精度边界（durationMs=20020 触发源 coarse，而 lastFrameMs=19960 触发目标 exact）-> 绝不可降精度。
  const boundaryCoarsePlan = resolveShotBoundaryScanPlan({ startMs: 0, endMs: 20_020 }, 20_020, {
    frameRate: 25,
    padOutsideScope: false,
  });
  assert.equal(boundaryCoarsePlan.kind, "coarse");
  assert.equal(
    tryReuseExactBoundaryScan({
      ...baseReusable,
      durationMs: 20_020,
      scope: { startMs: 0, endMs: 20_020 },
      plan: boundaryCoarsePlan,
      result: { ...baseReusable.result, analysis: { ...baseReusable.result.analysis, precision: "coarse_scan" } },
    }, {
      file: "/tmp/a.mp4",
      blobDigest: "digest-a",
      range: { startMs: 0, endMs: 19_960 },
      durationMs: 20_020,
      frameRate: 25,
      maxCoarseFrames: 180,
    }),
    null,
    "20s 临界处源 coarse 与目标 exact 必须拒绝复用",
  );

  // 反例 5：长片（25s coarse）源/目标均为 coarse -> 不可证末帧未入 fps 滤镜，必须拒绝复用。
  const longPlan = resolveShotBoundaryScanPlan({ startMs: 0, endMs: 25_000 }, 25_000, {
    frameRate: 25,
    padOutsideScope: false,
  });
  assert.equal(longPlan.kind, "coarse");
  assert.equal(
    tryReuseExactBoundaryScan({
      ...baseReusable,
      durationMs: 25_000,
      scope: { startMs: 0, endMs: 25_000 },
      plan: longPlan,
      result: { ...baseReusable.result, analysis: { ...baseReusable.result.analysis, precision: "coarse_scan" } },
    }, {
      file: "/tmp/a.mp4",
      blobDigest: "digest-a",
      range: { startMs: 0, endMs: 24_960 },
      durationMs: 25_000,
      frameRate: 25,
      maxCoarseFrames: 180,
    }),
    null,
    "长片 coarse 模式不得复用",
  );

  // 反例 6：触达 720 帧上限截断 / completeUnclipped=false / 空帧 / isScoped / padOutsideScope / 异素材 / 异 digest。
  const clippedFrames = Array.from({ length: MAX_EXACT_SCAN_FRAMES }, (_, i) => makeSyntheticFrame(i * 0.02));
  assert.equal(
    tryReuseExactBoundaryScan({ ...baseReusable, result: { ...baseReusable.result, frames: clippedFrames } }, {
      file: "/tmp/a.mp4", blobDigest: "digest-a", range: { startMs: 0, endMs: 14_966 }, durationMs: 15_000, frameRate: 30,
    }),
    null,
    "触达 MAX_EXACT_SCAN_FRAMES 截断上限必须拒绝复用",
  );
  assert.equal(
    tryReuseExactBoundaryScan({ ...baseReusable, completeUnclipped: false }, {
      file: "/tmp/a.mp4", blobDigest: "digest-a", range: { startMs: 0, endMs: 14_966 }, durationMs: 15_000, frameRate: 30,
    }),
    null,
  );
  assert.equal(
    tryReuseExactBoundaryScan({ ...baseReusable, result: { ...baseReusable.result, frames: [] } }, {
      file: "/tmp/a.mp4", blobDigest: "digest-a", range: { startMs: 0, endMs: 14_966 }, durationMs: 15_000, frameRate: 30,
    }),
    null,
  );
  assert.equal(
    tryReuseExactBoundaryScan({ ...baseReusable, isScoped: true }, {
      file: "/tmp/a.mp4", blobDigest: "digest-a", range: { startMs: 0, endMs: 14_966 }, durationMs: 15_000, frameRate: 30,
    }),
    null,
  );
  assert.equal(
    tryReuseExactBoundaryScan({ ...baseReusable, padOutsideScope: true }, {
      file: "/tmp/a.mp4", blobDigest: "digest-a", range: { startMs: 0, endMs: 14_966 }, durationMs: 15_000, frameRate: 30,
    }),
    null,
  );
  assert.equal(
    tryReuseExactBoundaryScan(baseReusable, {
      file: "/tmp/other.mp4", blobDigest: "digest-a", range: { startMs: 0, endMs: 14_966 }, durationMs: 15_000, frameRate: 30,
    }),
    null,
  );
  assert.equal(
    tryReuseExactBoundaryScan(baseReusable, {
      file: "/tmp/a.mp4", blobDigest: "digest-other", range: { startMs: 0, endMs: 14_966 }, durationMs: 15_000, frameRate: 30,
    }),
    null,
  );
  assert.equal(
    tryReuseExactBoundaryScan(baseReusable, {
      file: "/tmp/a.mp4", blobDigest: "digest-a", range: { startMs: 0, endMs: 14_966 }, durationMs: 15_050, frameRate: 30,
    }),
    null,
  );

  // 4d) 真实 60fps 13s 片段（estNativeFrames > 720 -> coarse_then_refine）：scanLocalMediaSignalsCached 不应产出 reusableBoundaryScan。
  const fps60File = path.join(dir, "highfps-60-13s.mp4");
  await makeSilentCutVideo(fps60File, { fps: 60, seg1Sec: 6.5, seg2Sec: 6.5, size: "160x90" });
  const fps60Facts = await probeVideoFile(fps60File);
  const fps60Sig = await scanLocalMediaSignalsCached("fps60-digest", fps60File, fps60Facts.videoDurationMs, {
    isVideo: true,
    hasAudio: false,
    scope: { startMs: 0, endMs: fps60Facts.videoDurationMs },
    isScoped: false,
    frameRate: fps60Facts.nominalFrameRate ?? fps60Facts.frameRate,
    includeReusableBoundaryScan: true,
  });
  assert.equal(fps60Sig.reusableBoundaryScan, undefined, "高帧率 coarse_then_refine 片段不应产出 exact 复用句柄");
});
