import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import { nextQueueSeq, nextSeq } from "../src/server/agent/conversation-store.js";
import { planRangeRepresentativeFrames } from "../src/server/agent/director/frame-sampling.js";
import {
  clearLocalSignalCache,
  clearReviewAsrCache,
  runLocalMediaReview,
  scanLocalMediaSignalsCached,
} from "../src/server/agent/director/media-review.js";
import { buildDecodeTilesBatchArgs } from "../src/server/agent/director/storyboard-sheet.js";
import { AgentError } from "../src/server/agent/errors.js";
import {
  createExecutionSignal,
  DEFAULT_MEDIA_LANE_LIMITS,
  getMediaSchedulerStats,
  resetMediaSchedulerStats,
  runInMediaLane,
  withMediaLaneLimits,
} from "../src/server/agent/local-media-scheduler.js";
import {
  buildExtractVideoFramesBatchArgs,
  clearExtractedFrameCache,
  clearProbeVideoCache,
  EXTRACT_FRAME_BATCH_SIZE,
  extractVideoFrames,
  InvalidVideoFile,
  probeAudioOutputFile,
  probeImageFile,
  probeVideoFile,
} from "../src/server/agent/media-probe.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import type { SpeechTiming } from "../src/server/agent/subtitle-track.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";

const runExec = promisify(execFile);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const clock = () => "2026-12-17T08:00:00.000Z";

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function synthMultiShotVideo(
  outFile: string,
  options: { width: number; height: number; fps?: number; segSec?: number; withBlack?: boolean },
): Promise<void> {
  const fps = options.fps ?? 24;
  const seg = options.segSec ?? 1.5;
  const size = `${options.width}x${options.height}`;
  const vInputs = [
    "-f", "lavfi", "-i", `color=c=0xdc2626:s=${size}:r=${fps}:d=${seg}`,
    "-f", "lavfi", "-i", `color=c=0x16a34a:s=${size}:r=${fps}:d=${seg}`,
    "-f", "lavfi", "-i", `color=c=0x2563eb:s=${size}:r=${fps}:d=${seg}`,
    ...(options.withBlack
      ? ["-f", "lavfi", "-i", `color=c=black:s=${size}:r=${fps}:d=0.6`]
      : []),
  ];
  const vCount = options.withBlack ? 4 : 3;
  const totalSec = seg * 3 + (options.withBlack ? 0.6 : 0);
  const vLabels = Array.from({ length: vCount }, (_, i) => `[${i}:v]`).join("");
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    ...vInputs,
    "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${totalSec.toFixed(2)}`,
    "-filter_complex", `${vLabels}concat=n=${vCount}:v=1:a=0[v]`,
    "-map", "[v]",
    "-map", `${vCount}:a`,
    "-pix_fmt", "yuv420p",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "28",
    "-c:a", "aac", "-b:a", "96k",
    "-movflags", "+faststart",
    outFile,
  ], { timeout: 60_000 });
}

interface ReviewFixture {
  dir: string;
  db: AgentDatabase;
  blobs: ProductionBlobs;
  createConversation: (title: string) => {
    conversationId: string;
    workId: string;
    makeContext: (userText: string) => RequestContext;
    seedVideo: (file: string, durationMs: number, title?: string) => Promise<{ artifactId: string; revisionId: string }>;
  };
}

async function setupReviewFixture(t: TestContext, prefix: string): Promise<ReviewFixture> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  const db = openAgentDatabase(path.join(dir, "data"));
  const blobs = new ProductionBlobs(db, path.join(dir, "blobs"), clock);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const ownerId = "owner-media-scheduler";
  let convSeq = 0;
  let msgSeq = 0;

  const createConversation = (title: string) => {
    convSeq += 1;
    const conversationId = newAgentId("conv");
    const now = clock();
    db.prepare(
      `INSERT INTO conversations(id,owner_id,title,revision,created_seq,epoch,pi_session_id,created_at,updated_at)
       VALUES(?,?,?,1,?,0,?,?,?)`,
    ).run(conversationId, ownerId, title, convSeq, `pi-${conversationId}`, now, now);
    const seeded = seedConfirmedWork(db, now, { ownerId, conversationId });

    const makeContext = (userText: string): RequestContext => {
      msgSeq += 1;
      db.prepare("UPDATE requests SET state = 'completed' WHERE conversation_id = ? AND state = 'running'").run(conversationId);
      const msgId = `msg-${msgSeq}-${newAgentId("m")}`;
      const reqId = `req-${msgSeq}-${newAgentId("r")}`;
      const emptyRefs = JSON.stringify({ artifacts: [], proposalIds: [], runIds: [], materialBatchIds: [] });
      db.prepare(
        `INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,text,references_json,created_seq,created_at,updated_at)
         VALUES(?,?,?,?, 'user','chat','running', ?, ?, ?, ?, ?)`,
      ).run(msgId, conversationId, ownerId, reqId, userText, emptyRefs, nextSeq(db, "messages", conversationId), now, now);
      db.prepare(
        `INSERT INTO requests(id,conversation_id,owner_id,command_id,message_id,text,mode,state,queue_seq,execution_epoch,created_at,updated_at)
         VALUES(?,?,?,?,?,?,'new','running',?,1,?,?)`,
      ).run(reqId, conversationId, ownerId, `cmd-${msgSeq}`, msgId, userText, nextQueueSeq(db, conversationId), now, now);
      return {
        actorId: ownerId,
        conversationId,
        requestId: reqId,
        executionEpoch: 1,
        target: null,
        actionSourceMessageId: msgId,
        toolCallId: `tc-${msgSeq}`,
      } as unknown as RequestContext;
    };

    const seedVideo = async (file: string, durationMs: number, videoTitle = "合成测试视频") => {
      const bytes = await readFile(file);
      const blob = blobs.persist(ownerId, conversationId, bytes, "video/mp4", durationMs);
      const content = { format: "media", blobId: blob.id, mimeType: "video/mp4", durationMs };
      const artifactId = newAgentId("art");
      const revisionId = newAgentId("rev");
      db.prepare(
        `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
         VALUES(?,?,?,?, 'video', ?, ?, 1, ?, ?, ?)`,
      ).run(artifactId, conversationId, ownerId, videoTitle, seeded.workId, revisionId, nextSeq(db, "artifacts", conversationId), now, now);
      db.prepare(
        `INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,digest,content_json,created_at)
         VALUES(?,?,1,NULL,?,?,?)`,
      ).run(revisionId, artifactId, digestOf(content), canonicalJson(content), now);
      return { artifactId, revisionId };
    };

    return { conversationId, workId: seeded.workId, makeContext, seedVideo };
  };

  return { dir, db, blobs, createConversation };
}

test("1. 进程级调度器契约：跨请求并发上限、FIFO 顺序、排队/运行取消、出错释放与超时从真正启动起算", async () => {
  await withMediaLaneLimits({ ffmpeg: 2, probe: 2, asr: 1 }, async () => {
    resetMediaSchedulerStats();

    // A) 并发上限 + FIFO 顺序 + 排队中途取消（未执行且不阻断后续）+ 出错释放槽位
    const started: string[] = [];
    const cancelQueued = new AbortController();
    const cancelRunning = new AbortController();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });

    const t1 = runInMediaLane("ffmpeg", async () => {
      started.push("t1");
      await firstGate;
      return "ok-1";
    });
    const t2 = runInMediaLane("ffmpeg", async () => {
      started.push("t2");
      await new Promise<void>((_, reject) => {
        cancelRunning.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
      });
      return "never";
    }, cancelRunning.signal);
    const t3 = runInMediaLane("ffmpeg", async () => {
      started.push("t3");
      return "never-queued";
    }, cancelQueued.signal);
    const t4 = runInMediaLane("ffmpeg", async () => {
      started.push("t4");
      throw new Error("boom-t4");
    });
    const t5 = runInMediaLane("ffmpeg", async () => {
      started.push("t5");
      await sleep(15);
      return "ok-5";
    });

    await sleep(15);
    const midStats = getMediaSchedulerStats();
    assert.equal(midStats.ffmpeg.active, 2, "活跃数必须严守上限 2");
    assert.equal(midStats.ffmpeg.queued, 3, "其余 3 项应处于等待队列");

    // 取消仍在队列中的 t3：应立即拒绝且绝不执行
    cancelQueued.abort();
    await assert.rejects(t3, { name: "AbortError" });
    assert.equal(getMediaSchedulerStats().ffmpeg.queued, 2, "取消排队项后应立即离队");

    // 取消正在运行的 t2 -> 释放槽位 -> t4 立刻顶上并抛错 -> 再释放槽位 -> t5 执行
    cancelRunning.abort();
    await assert.rejects(t2, { name: "AbortError" });
    await assert.rejects(t4, { message: "boom-t4" });
    releaseFirst();

    assert.equal(await t1, "ok-1");
    assert.equal(await t5, "ok-5");
    assert.deepEqual(started, ["t1", "t2", "t4", "t5"], "排队取消项不得启动，其余保持 FIFO 启动序");

    const afterA = getMediaSchedulerStats();
    assert.equal(afterA.ffmpeg.active, 0);
    assert.equal(afterA.ffmpeg.queued, 0);
    assert.equal(afterA.ffmpeg.peakActive, 2);
    assert.equal(afterA.ffmpeg.totalCancelledWhileQueued, 1);

    // B) 超时严格从真正开始执行起算（排队等待 140ms > 执行超时 90ms，但执行仅 25ms 必须成功）
    await withMediaLaneLimits({ asr: 1 }, async () => {
      const hold = runInMediaLane("asr", async () => {
        await sleep(140);
        return "held";
      });
      const queuedFast = runInMediaLane("asr", async () => {
        const execScope = createExecutionSignal(undefined, 90);
        try {
          await sleep(25);
          assert.equal(execScope.timedOut(), false, "排队耗时绝不能计入执行超时");
          return "ran-after-wait";
        } finally {
          execScope.cleanup();
        }
      });
      const queuedSlow = runInMediaLane("asr", async () => {
        const execScope = createExecutionSignal(undefined, 60);
        try {
          await new Promise<void>((_, reject) => {
            execScope.signal.addEventListener("abort", () => reject(execScope.signal.reason), { once: true });
          });
          return "unreachable";
        } finally {
          execScope.cleanup();
        }
      });

      assert.equal(await hold, "held");
      assert.equal(await queuedFast, "ran-after-wait");
      await assert.rejects(queuedSlow, { name: "TimeoutError" });
      assert.equal(getMediaSchedulerStats().asr.active, 0);
      assert.equal(getMediaSchedulerStats().asr.queued, 0);
    });
  });
});

test("2. 复合流程零死锁（最严 1/1/1 并发）、多帧顺序/质量保持、局部报错中止同批与跨请求取消隔离", async (t) => {
  const fixture = await setupReviewFixture(t, "vf-media-sched-unit-");
  const videoFile = path.join(fixture.dir, "multi-shot.mp4");
  const wavFile = path.join(fixture.dir, "tone.wav");
  const pngFile = path.join(fixture.dir, "still.png");
  await synthMultiShotVideo(videoFile, { width: 640, height: 360, fps: 24, segSec: 1.0 });
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", "sine=frequency=520:sample_rate=48000:duration=1.2",
    "-ac", "2", wavFile,
  ], { timeout: 30_000 });
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", "color=c=0x112233:s=320x180:d=0.1",
    "-frames:v", "1", pngFile,
  ], { timeout: 30_000 });

  const conv = fixture.createConversation("死锁与取消隔离");
  const seeded = await conv.seedVideo(videoFile, 3000, "三色镜头");
  const ctx = conv.makeContext("请检查这段视频的镜头边界和画质");

  // 最严单并发（probe=1, ffmpeg=1, asr=1）并发跑全部复合流程，必须零死锁且完全释放槽位
  await withMediaLaneLimits({ probe: 1, ffmpeg: 1, asr: 1 }, async () => {
    resetMediaSchedulerStats();
    const facts = await probeVideoFile(videoFile);
    const [imgFacts, audioFacts, frames, planned, reviewed] = await Promise.all([
      probeImageFile(pngFile),
      probeAudioOutputFile(wavFile),
      extractVideoFrames(videoFile, [200, 1500, 2600], undefined, "analysis"),
      planRangeRepresentativeFrames(videoFile, facts, [{ startMs: 0, endMs: 3000 }], { maxFrames: 6 }),
      runLocalMediaReview(fixture.db, fixture.blobs, ctx, {
        artifactId: seeded.artifactId,
        revisionId: seeded.revisionId,
      }),
    ]);

    assert.equal(imgFacts.width, 320);
    assert.equal(audioFacts.mimeType, "audio/wav");
    assert.equal(frames.length, 3);
    for (const buf of frames) {
      assert.ok(buf.subarray(0, 8).equals(PNG_MAGIC), "analysis 模式必须保留无损 PNG 输出");
    }
    // 三个镜头颜色不同（红/绿/蓝），按传入时间顺序抽取结果必须互异且保序
    const [f0, f1, f2] = frames;
    assert.ok(!f0!.equals(f1!) && !f1!.equals(f2!) && !f0!.equals(f2!), "三帧应分别对应三个不同镜头并保持传入次序");
    assert.ok(planned.frames.length >= 2);
    assert.equal(reviewed.result.metadata.width, 640);
    assert.ok(reviewed.result.signals.shotBoundariesMs.length >= 1);

    const stats = getMediaSchedulerStats();
    assert.equal(stats.probe.peakActive, 1);
    assert.equal(stats.ffmpeg.peakActive, 1);
    assert.equal(stats.probe.active, 0);
    assert.equal(stats.ffmpeg.active, 0);
    assert.equal(stats.ffmpeg.queued, 0);

    // 同批局部越界失败：立即中止同批剩余帧并归还全部槽位，不误伤并发的其他正常请求
    const healthy = extractVideoFrames(videoFile, [300, 1400], undefined, "analysis");
    const broken = extractVideoFrames(videoFile, [200, 999_000, 2500], undefined, "analysis");
    await assert.rejects(broken, InvalidVideoFile);
    const healthyFrames = await healthy;
    assert.equal(healthyFrames.length, 2);

    // 取消其中一个并发抽帧请求：立刻拒绝 AbortError，另一请求完整交付
    const cancelCtrl = new AbortController();
    const keepGoing = extractVideoFrames(videoFile, [200, 1500, 2500], undefined, "analysis");
    const toCancel = extractVideoFrames(videoFile, [250, 1550, 2550], cancelCtrl.signal, "analysis");
    cancelCtrl.abort();
    await assert.rejects(toCancel, { name: "AbortError" });
    const kept = await keepGoing;
    assert.equal(kept.length, 3);

    const endStats = getMediaSchedulerStats();
    assert.equal(endStats.ffmpeg.active, 0);
    assert.equal(endStats.ffmpeg.queued, 0);
  });
});

test("3. review_media 并发识音排队：多路同启有序串行全部转写、不静默 busy 漏台词，且排队取消可立即生效", async (t) => {
  const fixture = await setupReviewFixture(t, "vf-media-sched-asr-");
  clearLocalSignalCache();
  clearReviewAsrCache();
  clearProbeVideoCache();
  // 为 5 路并发识音准备各自独立的视频内容（不同 blobDigest），消除同片 ASR 缓存导致的并发竞态。
  const clipFiles = Array.from({ length: 5 }, (_, idx) => path.join(fixture.dir, `speech-clip-${idx + 1}.mp4`));
  await Promise.all(
    clipFiles.map((file, idx) =>
      synthMultiShotVideo(file, { width: 320, height: 180, fps: 24, segSec: 0.7 + idx * 0.1 }),
    ),
  );

  const convA = fixture.createConversation("并发审片会话A");
  const convB = fixture.createConversation("并发审片会话B");
  const vidA1 = await convA.seedVideo(clipFiles[0]!, 2100, "口播片A1");
  const vidB1 = await convB.seedVideo(clipFiles[1]!, 2400, "口播片B1");
  const vidA2 = await convA.seedVideo(clipFiles[2]!, 2700, "口播片A2");
  const vidB2 = await convB.seedVideo(clipFiles[3]!, 3000, "口播片B2");
  const vidA3 = await convA.seedVideo(clipFiles[4]!, 3300, "口播片A3");

  // 模拟与 subtitle-service 等价的单并发约束：若同时进入 > 1 个则抛 QUEUE_FULL
  let activeAsr = 0;
  let peakActiveAsr = 0;
  let asrCallCount = 0;
  let notifyFirstAsrStarted!: () => void;
  const firstAsrStarted = new Promise<void>(resolve => { notifyFirstAsrStarted = resolve; });
  const strictSingleAsr = async (_file: string, signal?: AbortSignal): Promise<SpeechTiming> => {
    if (activeAsr >= 1) {
      throw new AgentError("QUEUE_FULL", "并发撞锁：不应同时进入第二个 ASR");
    }
    activeAsr += 1;
    peakActiveAsr = Math.max(peakActiveAsr, activeAsr);
    asrCallCount += 1;
    const callIdx = asrCallCount;
    if (callIdx === 1) notifyFirstAsrStarted();
    try {
      await sleep(70);
      if (signal?.aborted) {
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      }
      return {
        words: [
          { text: `第${callIdx}段台词`, offsetMs: 100, durationMs: 600 },
          { text: "核对完成", offsetMs: 800, durationMs: 600 },
        ],
        starts: [100],
        ends: [1400],
      };
    } finally {
      activeAsr -= 1;
    }
  };

  resetMediaSchedulerStats();
  const cancelFifth = new AbortController();
  const calls = [
    runLocalMediaReview(
      fixture.db, fixture.blobs, convA.makeContext("请核对这段口播台词有没有漏读"),
      { artifactId: vidA1.artifactId, revisionId: vidA1.revisionId, includeAsr: true },
      { transcribe: strictSingleAsr },
    ),
    runLocalMediaReview(
      fixture.db, fixture.blobs, convB.makeContext("请核对这段口播台词有没有漏读"),
      { artifactId: vidB1.artifactId, revisionId: vidB1.revisionId, includeAsr: true },
      { transcribe: strictSingleAsr },
    ),
    runLocalMediaReview(
      fixture.db, fixture.blobs, convA.makeContext("请核对这段口播台词有没有漏读"),
      { artifactId: vidA2.artifactId, revisionId: vidA2.revisionId, includeAsr: true },
      { transcribe: strictSingleAsr },
    ),
    runLocalMediaReview(
      fixture.db, fixture.blobs, convB.makeContext("请核对这段口播台词有没有漏读"),
      { artifactId: vidB2.artifactId, revisionId: vidB2.revisionId, includeAsr: true },
      { transcribe: strictSingleAsr },
    ),
  ];
  const fifthRejected = assert.rejects(
    runLocalMediaReview(
      fixture.db, fixture.blobs, convA.makeContext("请核对这段口播台词有没有漏读"),
      { artifactId: vidA3.artifactId, revisionId: vidA3.revisionId, includeAsr: true },
      { transcribe: strictSingleAsr, signal: cancelFifth.signal },
    ),
    { name: "AbortError" },
  );

  // 待首个 ASR 真正运行并形成排队后中止第 5 个请求，确定性覆盖排队取消且无未捕获拒绝。
  await firstAsrStarted;
  cancelFifth.abort();

  const [settled] = await Promise.all([Promise.all(calls), fifthRejected]);

  assert.equal(peakActiveAsr, 1, "同一时刻最多只能有 1 个 ASR 在运行");
  assert.equal(asrCallCount, 4, "4 个未取消请求应全部完成识音，取消项不得触发额外识音");
  for (const item of settled) {
    assert.equal(item.result.speech.status, "transcribed", "并发 review_media 不得因撞锁退化成 busy 而漏台词");
    assert.equal(item.result.speech.wordCount, 2);
    assert.ok((item.result.speech.segments?.length ?? 0) >= 1);
  }
  const stats = getMediaSchedulerStats();
  assert.equal(stats.asr.peakActive, 1);
  assert.equal(stats.asr.active, 0);
  assert.equal(stats.asr.queued, 0);
});

test("4. 真实 FFmpeg 分级并发压测：先小规模 4x3+2 审片，再扩大到线上同型 13x3 PNG + 6 路 review_media 同启", async (t) => {
  const fixture = await setupReviewFixture(t, "vf-media-sched-stress-");

  // 阶段 A：小规模合成夹具（320x180），4x3 抽帧 + 2 路审片同时启动
  const smallFile = path.join(fixture.dir, "small-320p.mp4");
  await synthMultiShotVideo(smallFile, { width: 320, height: 180, fps: 24, segSec: 1.0, withBlack: true });
  const convSmall = fixture.createConversation("小规模压测");
  const smallAsset = await convSmall.seedVideo(smallFile, 3600, "小样片");

  resetMediaSchedulerStats();
  const [smallFrames, smallReviews] = await Promise.all([
    Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        extractVideoFrames(smallFile, [200 + i * 20, 1400, 2500], undefined, "analysis"),
      ),
    ),
    Promise.all(
      Array.from({ length: 2 }, () =>
        runLocalMediaReview(
          fixture.db, fixture.blobs, convSmall.makeContext("检查黑帧和镜头边界"),
          { artifactId: smallAsset.artifactId, revisionId: smallAsset.revisionId },
        ),
      ),
    ),
  ]);
  assert.equal(smallFrames.flat().length, 12);
  assert.equal(smallReviews.length, 2);
  for (const r of smallReviews) assert.ok(r.result.signals.blackIntervals.length >= 1);
  const statsSmall = getMediaSchedulerStats();
  assert.ok(statsSmall.ffmpeg.peakActive <= DEFAULT_MEDIA_LANE_LIMITS.ffmpeg, `ffmpeg 峰值并发超限: ${statsSmall.ffmpeg.peakActive}`);
  assert.ok(statsSmall.probe.peakActive <= DEFAULT_MEDIA_LANE_LIMITS.probe, `probe 峰值并发超限: ${statsSmall.probe.peakActive}`);
  assert.equal(statsSmall.ffmpeg.active, 0);
  assert.equal(statsSmall.probe.active, 0);

  // 阶段 B：扩大到线上事故同型 —— 1080p 24fps 真实 MP4，同步发起 13×3 PNG 抽帧（39 帧）+ 6 路 review_media
  const hdFile = path.join(fixture.dir, "hd-1080p.mp4");
  await synthMultiShotVideo(hdFile, { width: 1920, height: 1080, fps: 24, segSec: 1.2, withBlack: true });
  const convA = fixture.createConversation("13x3压测会话A");
  const convB = fixture.createConversation("13x3压测会话B");
  const hdA = await convA.seedVideo(hdFile, 4200, "1080p主样片A");
  const hdB = await convB.seedVideo(hdFile, 4200, "1080p主样片B");

  clearExtractedFrameCache();
  clearLocalSignalCache();
  clearProbeVideoCache();
  resetMediaSchedulerStats();
  const startedAt = Date.now();
  const [extractBatches, reviewResults] = await Promise.all([
    Promise.all(
      Array.from({ length: 13 }, (_, idx) =>
        extractVideoFrames(hdFile, [200 + idx * 10, 1600, 2900], undefined, "analysis"),
      ),
    ),
    Promise.all(
      Array.from({ length: 6 }, (_, idx) => {
        const target = idx % 2 === 0 ? { conv: convA, asset: hdA } : { conv: convB, asset: hdB };
        return runLocalMediaReview(
          fixture.db, fixture.blobs, target.conv.makeContext("检查这段1080p视频的黑帧、静音与镜头切点"),
          { artifactId: target.asset.artifactId, revisionId: target.asset.revisionId },
        );
      }),
    ),
  ]);
  const elapsedMs = Date.now() - startedAt;
  const statsHd = getMediaSchedulerStats();

  assert.equal(extractBatches.length, 13);
  let totalPngs = 0;
  for (const batch of extractBatches) {
    assert.equal(batch.length, 3, "每路 read_artifact 必须完整返回 3 帧");
    for (const png of batch) {
      assert.ok(png.length > 1024 && png.subarray(0, 8).equals(PNG_MAGIC), "每帧必须是完整有效的 PNG");
      totalPngs += 1;
    }
    assert.ok(!batch[0]!.equals(batch[1]!) && !batch[1]!.equals(batch[2]!), "三帧应保持红/绿/蓝顺序且互异");
  }
  assert.equal(totalPngs, 39, "13×3 共 39 张 PNG 必须全部完成无丢帧");

  assert.equal(reviewResults.length, 6);
  for (const rev of reviewResults) {
    assert.equal(rev.result.metadata.width, 1920);
    assert.equal(rev.result.metadata.height, 1080);
    assert.ok(rev.result.signals.blackIntervals.length >= 1, "每路 review_media 应完整检出黑帧");
    assert.ok(rev.result.signals.shotBoundariesMs.length >= 2, "每路 review_media 应完整检出硬切点");
  }

  assert.ok(statsHd.ffmpeg.peakActive <= DEFAULT_MEDIA_LANE_LIMITS.ffmpeg, `13x3+6 压测 ffmpeg 并发超限: ${statsHd.ffmpeg.peakActive}`);
  assert.equal(statsHd.ffmpeg.peakActive, DEFAULT_MEDIA_LANE_LIMITS.ffmpeg, `13x3+6 压测应打满受控 ffmpeg 并发上限 ${DEFAULT_MEDIA_LANE_LIMITS.ffmpeg}`);
  assert.ok(statsHd.probe.peakActive <= DEFAULT_MEDIA_LANE_LIMITS.probe, `13x3+6 压测 probe 并发超限: ${statsHd.probe.peakActive}`);
  // 13 路各 3 帧按批合并抽帧（每路 ceil(3/EXTRACT_FRAME_BATCH_SIZE)=1 次 FFmpeg）+ 6 路并发审片冷扫描（每路 3 次 FFmpeg）= 31 次；
  // 下界证明全部抽帧与审片 FFmpeg 任务均经统一调度器无绕过，上界证明多点抽帧未退回 39 次逐帧拉起进程。
  const expectedExtractBatchRuns = 13 * Math.ceil(3 / EXTRACT_FRAME_BATCH_SIZE);
  const expectedReviewSignalRuns = 6 * 3;
  assert.ok(
    statsHd.ffmpeg.totalRun >= expectedExtractBatchRuns + expectedReviewSignalRuns,
    `应统一调度全部批抽帧与审片 FFmpeg 任务（下界 ${expectedExtractBatchRuns + expectedReviewSignalRuns}），实际 ${statsHd.ffmpeg.totalRun}`,
  );
  assert.ok(
    statsHd.ffmpeg.totalRun < 39 + expectedReviewSignalRuns,
    `多点抽帧应保持单进程批合并，不应退回逐帧拉起 39 次进程（实际 ${statsHd.ffmpeg.totalRun}）`,
  );
  assert.equal(statsHd.ffmpeg.active, 0);
  assert.equal(statsHd.ffmpeg.queued, 0);
  assert.equal(statsHd.probe.active, 0);
  assert.equal(statsHd.probe.queued, 0);
  const rssMb = (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);
  t.diagnostic(`13x3 PNG + 6 review_media (1080p): ${elapsedMs}ms, peakFfmpeg=${statsHd.ffmpeg.peakActive}/${statsHd.ffmpeg.limit}, peakProbe=${statsHd.probe.peakActive}/${statsHd.probe.limit}, totalFfmpegRuns=${statsHd.ffmpeg.totalRun}, nodeRss=${rssMb}MiB`);
});

test("5. 生产 Compose 主站资源与安全契约：主站 app 无硬内存/CPU 上限，保留只读根、tmpfs、权限与隔离边界", () => {
  const composePath = new URL("../../../docker/docker-compose.prod.yml", import.meta.url);
  const compose = readFileSync(composePath, "utf8");
  // 主站不设 mem_limit / cpus / memswap_limit / deploy.resources 等硬顶，避免高分辨率正常处理或成片渲染被误杀。
  assert.doesNotMatch(compose, /^\s*mem_limit\s*:/m, "主站 docker-compose.prod.yml 不得设置 mem_limit 硬顶");
  assert.doesNotMatch(compose, /^\s*memswap_limit\s*:/m, "主站 docker-compose.prod.yml 不得设置 memswap_limit 硬顶");
  assert.doesNotMatch(compose, /^\s*cpus\s*:/m, "主站 docker-compose.prod.yml 不得设置 cpus 硬顶");
  assert.doesNotMatch(compose, /^\s*deploy\s*:/m, "主站 docker-compose.prod.yml 不得改由 deploy.resources 设硬顶");
  assert.doesNotMatch(compose, /^\s*limits\s*:/m, "主站 docker-compose.prod.yml 不得包含 resources.limits 硬顶");
  // 保留安全、只读根、tmpfs、优雅退出与隔离侧车卷挂载。
  assert.match(compose, /^\s*read_only:\s*true\s*$/m, "应保留只读根文件系统");
  assert.match(compose, /\/tmp:rw,nosuid,mode=1777,size=512m/, "应保留 tmpfs 临时盘配置");
  assert.match(compose, /^\s*cap_drop:\s*\[ALL\]\s*$/m, "应保留 cap_drop: [ALL]");
  assert.match(compose, /^\s*security_opt:\s*\[no-new-privileges:true\]\s*$/m, "应保留 no-new-privileges");
  assert.match(compose, /flow_api:\/run\/frame-flow-api:ro/, "应保留 Flow 侧车只读 UDS 卷挂载");
});

test("6. 多输入批处理 FFmpeg 安全与并发预算契约：每个 -i 均独立携带协议/封装白名单与单线程解码上限", () => {
  const assertEveryInputBounded = (args: readonly string[], label: string) => {
    assert.ok(args.includes("-filter_threads") && args[args.indexOf("-filter_threads") + 1] === "1", `${label} 应全局限制 -filter_threads 1`);
    assert.ok(args.includes("-filter_complex_threads") && args[args.indexOf("-filter_complex_threads") + 1] === "1", `${label} 应全局限制 -filter_complex_threads 1`);

    const inputIndices: number[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "-i") inputIndices.push(i);
    }
    assert.ok(inputIndices.length >= 3, `${label} 应包含全部批量输入`);

    for (let k = 0; k < inputIndices.length; k++) {
      const prevEnd = k === 0 ? 0 : inputIndices[k - 1]! + 2;
      const slice = args.slice(prevEnd, inputIndices[k]!);
      const protoIdx = slice.indexOf("-protocol_whitelist");
      const fmtIdx = slice.indexOf("-format_whitelist");
      const threadsIdx = slice.indexOf("-threads");
      assert.ok(protoIdx >= 0 && slice[protoIdx + 1] === "file,pipe", `${label} 第 ${k + 1} 个 -i 前必须设置 -protocol_whitelist file,pipe`);
      assert.ok(fmtIdx >= 0 && Boolean(slice[fmtIdx + 1]), `${label} 第 ${k + 1} 个 -i 前必须设置 -format_whitelist`);
      assert.ok(threadsIdx >= 0 && slice[threadsIdx + 1] === "1", `${label} 第 ${k + 1} 个 -i 前必须设置 -threads 1`);
    }
  };

  const extractArgs = buildExtractVideoFramesBatchArgs("/tmp/sample.mp4", ["0.200", "1.400", "2.600"], 2000, "png");
  assertEveryInputBounded(extractArgs, "extractVideoFrames(batch)");

  const storyboardArgs = buildDecodeTilesBatchArgs(
    "/tmp/sample.mp4",
    [{ sampleTimeMs: 300 }, { sampleTimeMs: 1500 }, { sampleTimeMs: 2700 }],
    426,
    240,
  );
  assertEveryInputBounded(storyboardArgs, "storyboard decodeTilesBatch");
});

test("7. 缓存热态严守 AbortSignal：probeVideoFile / extractVideoFrames / scanLocalMediaSignalsCached / runLocalMediaReview 命中缓存前必先抛 AbortError", async (t) => {
  const fixture = await setupReviewFixture(t, "vf-media-abort-hot-");
  const videoFile = path.join(fixture.dir, "hot.mp4");
  await synthMultiShotVideo(videoFile, { width: 320, height: 180, fps: 24, segSec: 0.8 });
  const conv = fixture.createConversation("热缓存取消校验");
  const seeded = await conv.seedVideo(videoFile, 2400, "热缓存样片");
  const blobFile = fixture.blobs.filePath(
    fixture.blobs.get("owner-media-scheduler", (JSON.parse(
      (fixture.db.prepare("SELECT content_json FROM artifact_revisions WHERE id = ?").get(seeded.revisionId) as { content_json: string }).content_json,
    ) as { blobId: string }).blobId).digest,
  );
  const blobDigest = fixture.blobs.get("owner-media-scheduler", (JSON.parse(
    (fixture.db.prepare("SELECT content_json FROM artifact_revisions WHERE id = ?").get(seeded.revisionId) as { content_json: string }).content_json,
  ) as { blobId: string }).blobId).digest;

  // 预热全部内存缓存
  const facts = await probeVideoFile(blobFile);
  await extractVideoFrames(blobFile, [200, 1200], undefined, "analysis");
  await scanLocalMediaSignalsCached(blobDigest, blobFile, facts.videoDurationMs, {
    isVideo: true,
    hasAudio: facts.hasAudio,
    scope: { startMs: 0, endMs: facts.videoDurationMs },
    isScoped: false,
    frameRate: facts.nominalFrameRate ?? facts.frameRate,
  });
  await runLocalMediaReview(
    fixture.db,
    fixture.blobs,
    conv.makeContext("预热审片缓存"),
    { artifactId: seeded.artifactId, revisionId: seeded.revisionId },
  );

  // 已取消信号进入热缓存路径：必须立即抛 AbortError，绝不吞信号返回缓存
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(probeVideoFile(blobFile, "ffprobe", aborted.signal), { name: "AbortError" });
  await assert.rejects(extractVideoFrames(blobFile, [200, 1200], aborted.signal, "analysis"), { name: "AbortError" });
  await assert.rejects(
    scanLocalMediaSignalsCached(blobDigest, blobFile, facts.videoDurationMs, {
      isVideo: true,
      hasAudio: facts.hasAudio,
      scope: { startMs: 0, endMs: facts.videoDurationMs },
      isScoped: false,
      frameRate: facts.nominalFrameRate ?? facts.frameRate,
      signal: aborted.signal,
    }),
    { name: "AbortError" },
  );
  await assert.rejects(
    runLocalMediaReview(
      fixture.db,
      fixture.blobs,
      conv.makeContext("已取消请求不得返回热缓存"),
      { artifactId: seeded.artifactId, revisionId: seeded.revisionId },
      { signal: aborted.signal },
    ),
    { name: "AbortError" },
  );
});
