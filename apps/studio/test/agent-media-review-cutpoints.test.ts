import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import { nextQueueSeq, nextSeq } from "../src/server/agent/conversation-store.js";
import { MAX_COARSE_SCAN_FRAMES } from "../src/server/agent/director/cut-boundaries.js";
import { planRangeRepresentativeFrames } from "../src/server/agent/director/frame-sampling.js";
import { runLocalMediaReview, type ReviewMediaInput } from "../src/server/agent/director/media-review.js";
import { AgentError, AgentToolError } from "../src/server/agent/errors.js";
import { EventHub } from "../src/server/agent/event-log.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { probeRenderInputs, probeVideoFile } from "../src/server/agent/media-probe.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import { mixedRenderCatalogEntry } from "../src/server/agent/media-config.js";
import { ProductionService } from "../src/server/agent/production-service.js";
import { ProductionWorker } from "../src/server/agent/production-worker.js";
import { patchEdit } from "../src/server/agent/source-edit.js";
import type { SpeechTiming } from "../src/server/agent/subtitle-track.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";

const runExec = promisify(execFile);
const ownerId = "owner-cutpoints";
const clock = () => "2026-12-17T00:00:00.000Z";

interface LocalFixture {
  dir: string;
  db: AgentDatabase;
  blobs: ProductionBlobs;
  conversationId: string;
  workId: string;
  makeContext: (userText: string) => RequestContext;
  seedVideo: (
    file: string,
    durationMs: number,
    options?: { title?: string; workId?: string | null; secondFile?: string },
  ) => Promise<{ artifactId: string; revisionId: string; v2RevisionId?: string; blobId: string; digest: string }>;
}

async function setupFixture(t: TestContext, prefix: string): Promise<LocalFixture> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  const db = openAgentDatabase(path.join(dir, "data"));
  const blobs = new ProductionBlobs(db, path.join(dir, "blobs"), clock);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const conversationId = newAgentId("conv");
  const now = clock();
  db.prepare(
    `INSERT INTO conversations(id,owner_id,title,revision,created_seq,epoch,pi_session_id,created_at,updated_at)
     VALUES(?,?,?,1,1,0,?,?,?)`,
  ).run(conversationId, ownerId, "精准切点测试", `pi-${conversationId}`, now, now);
  const seeded = seedConfirmedWork(db, now, { ownerId, conversationId });
  let msgCounter = 0;

  const makeContext = (userText: string): RequestContext => {
    msgCounter += 1;
    db.prepare("UPDATE requests SET state = 'completed' WHERE conversation_id = ? AND state = 'running'").run(conversationId);
    const msgId = `msg-${msgCounter}-${newAgentId("m")}`;
    const reqId = `req-${msgCounter}-${newAgentId("r")}`;
    const emptyRefs = JSON.stringify({ artifacts: [], proposalIds: [], runIds: [], materialBatchIds: [] });
    db.prepare(
      `INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,text,references_json,created_seq,created_at,updated_at)
       VALUES(?,?,?,?, 'user','chat','running', ?, ?, ?, ?, ?)`,
    ).run(msgId, conversationId, ownerId, reqId, userText, emptyRefs, nextSeq(db, "messages", conversationId), now, now);
    db.prepare(
      `INSERT INTO requests(id,conversation_id,owner_id,command_id,message_id,text,mode,state,queue_seq,execution_epoch,created_at,updated_at)
       VALUES(?,?,?,?,?,?,'new','running',?,1,?,?)`,
    ).run(reqId, conversationId, ownerId, `cmd-${msgCounter}`, msgId, userText, nextQueueSeq(db, conversationId), now, now);
    return {
      actorId: ownerId,
      conversationId,
      requestId: reqId,
      executionEpoch: 1,
      target: null,
      actionSourceMessageId: msgId,
      toolCallId: `tc-${msgCounter}`,
    } as unknown as RequestContext;
  };

  const seedVideo: LocalFixture["seedVideo"] = async (file, durationMs, options = {}) => {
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
    ).run(
      artifactId,
      conversationId,
      ownerId,
      options.title ?? "测试视频",
      options.workId === undefined ? seeded.workId : options.workId,
      revisionId,
      nextSeq(db, "artifacts", conversationId),
      now,
      now,
    );
    db.prepare(
      `INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,digest,content_json,created_at)
       VALUES(?,?,1,NULL,?,?,?)`,
    ).run(revisionId, artifactId, digestOf(content), canonicalJson(content), now);

    let v2RevisionId: string | undefined;
    if (options.secondFile) {
      const bytes2 = await readFile(options.secondFile);
      const blob2 = blobs.persist(ownerId, conversationId, bytes2, "video/mp4", durationMs);
      const content2 = { format: "media", blobId: blob2.id, mimeType: "video/mp4", durationMs };
      v2RevisionId = newAgentId("rev");
      db.prepare(
        `INSERT INTO artifact_revisions(id,artifact_id,revision_number,base_revision_id,run_id,digest,content_json,created_at)
         VALUES(?,?,2,?,NULL,?,?,?)`,
      ).run(v2RevisionId, artifactId, revisionId, digestOf(content2), canonicalJson(content2), now);
      db.prepare("UPDATE artifacts SET head_revision_id=?, head_revision_number=2 WHERE id=?").run(v2RevisionId, artifactId);
    }
    return { artifactId, revisionId, ...(v2RevisionId ? { v2RevisionId } : {}), blobId: blob.id, digest: blob.digest };
  };

  return { dir, db, blobs, conversationId, workId: seeded.workId, makeContext, seedVideo };
}

/** 提取指定帧序号处的中心区域平均 RGB，用于真实像素验证零闪帧与前后保护。 */
async function probeFrameCenterRgb(file: string, frameIndex: number): Promise<[number, number, number]> {
  const { stdout } = await runExec(
    "ffmpeg",
    [
      "-nostdin", "-hide_banner", "-loglevel", "error",
      "-i", file,
      "-vf", `select=eq(n\\,${frameIndex}),crop=32:32:(iw-32)/2:(ih-32)/2,scale=1:1:flags=area,format=rgb24`,
      "-vsync", "0",
      "-frames:v", "1",
      "-f", "rawvideo",
      "pipe:1",
    ],
    { encoding: "buffer", maxBuffer: 1024 * 1024 },
  );
  assert.equal(stdout.length, 3, `应解码出第 ${frameIndex} 帧的 RGB 像素`);
  return [stdout[0]!, stdout[1]!, stdout[2]!];
}

test("1. 24fps 非四分之一秒切点精确定位、短窗口性能、零闪帧端到端 patch 与长片资源有界", { timeout: 120_000 }, async (t) => {
  const fx = await setupFixture(t, "frame-cutpoints-90s-");

  // 合成真实 90 秒 24fps 含 B 帧与音轨的视频：
  // - 0..5.000s (120 帧) 红，5.000..7.000s (48 帧) 纯黑+静音（用于核实短窗口扫描不越窗漏报片头黑帧），
  // - 7.000..33.500s (636 帧) 红，33.500..37.708s (101 帧，非四分之一秒 24fps 切出) 绿，
  // - 37.708..90.000s (1255 帧) 蓝。
  const long90 = path.join(fx.dir, "film90-24fps.mp4");
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=0xc92a2a:s=640x360:r=24:d=5",
    "-f", "lavfi", "-i", "color=c=black:s=640x360:r=24:d=2",
    "-f", "lavfi", "-i", "color=c=0xc92a2a:s=640x360:r=24:d=26.5",
    "-f", "lavfi", "-i", "color=c=0x2b8a3e:s=640x360:r=24:d=4.3",
    "-f", "lavfi", "-i", "color=c=0x1864ab:s=640x360:r=24:d=52.5",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=5",
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=2",
    "-f", "lavfi", "-i", "sine=frequency=520:sample_rate=48000:duration=83",
    "-filter_complex",
    "[0:v]trim=end_frame=120,setpts=PTS-STARTPTS[v0];"
    + "[1:v]trim=end_frame=48,setpts=PTS-STARTPTS[v1];"
    + "[2:v]trim=end_frame=636,setpts=PTS-STARTPTS[v2];"
    + "[3:v]trim=end_frame=101,setpts=PTS-STARTPTS[v3];"
    + "[4:v]trim=end_frame=1255,setpts=PTS-STARTPTS[v4];"
    + "[v0][v1][v2][v3][v4]concat=n=5:v=1:a=0[v];"
    + "[5:a][6:a][7:a]concat=n=3:v=0:a=1[a]",
    "-map", "[v]", "-map", "[a]",
    "-c:v", "libx264", "-preset", "ultrafast", "-bf", "2", "-pix_fmt", "yuv420p", "-r", "24",
    "-c:a", "aac",
    long90,
  ]);

  const film = await fx.seedVideo(long90, 90_000, { title: "90秒多镜片" });
  const userText = "33到37秒角色不同，请换掉这一镜，对照前后镜头和原片备选，保留原音、字幕，其他不动";

  // 1A) 短窗口 33–37s：原生逐帧精扫命中 33500ms / 37708ms，保留前后保护帧，不扫整片、不启动 ASR。
  let asrInvocations = 0;
  const stubAsr = async (): Promise<SpeechTiming> => {
    asrInvocations += 1;
    return { words: [{ text: "秘密", offsetMs: 34_000, durationMs: 400 }], starts: [34_000], ends: [34_400] };
  };
  const tShort0 = performance.now();
  const shortRes = await runLocalMediaReview(
    fx.db,
    fx.blobs,
    fx.makeContext(userText),
    { artifactId: film.artifactId, revisionId: film.revisionId, rangeMs: { startMs: 33_000, endMs: 37_000 }, includeAsr: true },
    { transcribe: stubAsr },
  );
  const shortElapsedMs = performance.now() - tShort0;
  const analysis = shortRes.result.signals.shotBoundaryAnalysis;
  assert.ok(analysis, "视频审片应返回 shotBoundaryAnalysis");
  assert.equal(analysis.precision, "exact_frame");
  assert.deepEqual(analysis.searchWindowMs, { startMs: 31_000, endMs: 39_000 });
  assert.ok(analysis.decodedFrameCount >= 180 && analysis.decodedFrameCount <= 220, `短窗仅应解码 ~192 帧，实际 ${analysis.decodedFrameCount}`);
  assert.ok(shortElapsedMs < 15_000, `短窗口扫描应远快于整片解码，实际 ${Math.round(shortElapsedMs)}ms`);

  const cutIn = analysis.cuts.find(c => Math.abs(c.atMs - 33_500) <= 2);
  const cutOut = analysis.cuts.find(c => Math.abs(c.atMs - 37_708) <= 2);
  assert.ok(cutIn, `应精准命中 33500ms 入点，实际切点：${JSON.stringify(analysis.cuts)}`);
  assert.ok(cutOut, `应精准命中 37708ms 非四分之一秒出点，实际切点：${JSON.stringify(analysis.cuts)}`);
  assert.equal(cutIn.atMs, 33_500);
  assert.equal(cutIn.beforeMs, 33_458);
  assert.equal(cutIn.relation, "inside");
  assert.equal(cutIn.confidence, "high");
  assert.equal(cutOut.atMs, 37_708);
  assert.equal(cutOut.beforeMs, 37_667);
  assert.equal(cutOut.relation, "adjacent_after");
  assert.equal(cutOut.confidence, "high");

  const refined = analysis.refinedPatchWindow;
  assert.ok(refined, "命中清晰双侧硬切应给出 refinedPatchWindow");
  assert.equal(refined.startMs, 33_500);
  assert.equal(refined.endMs, 37_708);
  assert.equal(refined.startConfidence, "high");
  assert.equal(refined.endConfidence, "high");
  assert.equal(refined.prevShotLastFrameMs, 33_458);
  assert.equal(refined.targetFirstFrameMs, 33_500);
  assert.equal(refined.targetLastFrameMs, 37_667);
  assert.equal(refined.nextShotFirstFrameMs, 37_708);
  assert.equal(refined.adjustedBeyondScope, true);

  // 严格时域裁剪：片头 5–7s 的黑帧与静音绝不出现在 33–37s 的信号结果中；且未授权转写零泄露。
  assert.equal(shortRes.result.signals.blackIntervals.length, 0);
  assert.equal(shortRes.result.signals.silenceIntervals.length, 0);
  assert.equal(shortRes.result.speech.status, "not_authorized");
  assert.equal(shortRes.result.speech.segments, undefined);
  assert.equal(shortRes.result.speech.wordAnchors, undefined);
  assert.equal(asrInvocations, 0);
  assert.equal(shortRes.result.verificationBoundary.framesSentToModel, false);
  assert.equal(shortRes.result.verificationBoundary.transcriptExposed, false);
  assert.equal(shortRes.privateEditMedia, false);

  // 1B) 长片全片审片（不传 rangeMs）：自动走低频粗扫、解码帧数严格 <= 360，绝不解码整片 2160 原生帧，且不臆造 refinedPatchWindow。
  const longRes = await runLocalMediaReview(
    fx.db,
    fx.blobs,
    fx.makeContext("帮我检查一下整条片有没有黑帧和静音"),
    { artifactId: film.artifactId, revisionId: film.revisionId },
  );
  const longAnalysis = longRes.result.signals.shotBoundaryAnalysis;
  assert.ok(longAnalysis);
  assert.equal(longAnalysis.precision, "coarse_scan");
  assert.ok(longAnalysis.decodedFrameCount <= MAX_COARSE_SCAN_FRAMES, `长片粗扫解码帧数应 <= ${MAX_COARSE_SCAN_FRAMES}，实际 ${longAnalysis.decodedFrameCount}`);
  assert.equal(longAnalysis.refinedPatchWindow, null);
  assert.ok(longRes.result.signals.blackIntervals.length >= 1, "全片模式仍应检出 5–7s 黑帧");
  assert.ok(longRes.result.signals.silenceIntervals.length >= 1, "全片模式仍应检出 5–7s 静音");

  // 1C) frame-sampling.ts 严格范围保护：无对照上下文时全帧落在 33000..37000ms 内，且覆盖 33.5s 两侧不同镜头；允许对照时至多 2 帧受限对照。
  const facts90 = await probeVideoFile(long90);
  const strictPlan = await planRangeRepresentativeFrames(long90, facts90, [{ startMs: 33_000, endMs: 37_000 }], {
    maxFrames: 8,
    allowComparisonContext: false,
  });
  assert.equal(strictPlan.comparisonCount, 0);
  assert.ok(strictPlan.frames.length >= 2 && strictPlan.frames.length <= 8);
  assert.ok(strictPlan.frames.every(f => f.timeMs >= 33_000 && f.timeMs <= 37_000), `无对照授权严禁越界抽帧: ${JSON.stringify(strictPlan.frames)}`);
  assert.ok(strictPlan.frames.some(f => f.timeMs < 33_500) && strictPlan.frames.some(f => f.timeMs >= 33_500), "应覆盖 33500ms 硬切前后两镜");

  const cmpPlan = await planRangeRepresentativeFrames(long90, facts90, [{ startMs: 33_000, endMs: 37_000 }], {
    maxFrames: 8,
    allowComparisonContext: true,
  });
  assert.ok(cmpPlan.frames.length <= 8);
  assert.ok(cmpPlan.comparisonCount >= 1 && cmpPlan.comparisonCount <= 2);
  assert.ok(cmpPlan.frames.filter(f => f.role === "range").every(f => f.timeMs >= 33_000 && f.timeMs <= 37_000));

  // 1D) 用短片（12s 24fps，非四分之一秒切点 3.500s–7.708s = 帧 84..184）把 refinedPatchWindow 直接送入 standalonePatchEdit + LocalRenderPort，
  // 验证渲染成品在 83/84/184/185 四个边界帧上 100% 零闪帧且前后镜头完整保护（同时验证多句无底框描边 text_patch）。
  const short12 = path.join(fx.dir, "short12-24fps.mp4");
  const repl5 = path.join(fx.dir, "repl5-24fps.mp4");
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=0xc92a2a:s=640x360:r=24:d=3.5",
    "-f", "lavfi", "-i", "color=c=0x2b8a3e:s=640x360:r=24:d=4.3",
    "-f", "lavfi", "-i", "color=c=0x1864ab:s=640x360:r=24:d=4.5",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=12",
    "-filter_complex",
    "[0:v]trim=end_frame=84,setpts=PTS-STARTPTS[v0];"
    + "[1:v]trim=end_frame=101,setpts=PTS-STARTPTS[v1];"
    + "[2:v]trim=end_frame=103,setpts=PTS-STARTPTS[v2];"
    + "[v0][v1][v2]concat=n=3:v=1:a=0[v]",
    "-map", "[v]", "-map", "3:a",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-r", "24", "-c:a", "aac",
    short12,
  ]);
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=0xe67700:s=640x360:r=24:d=5",
    "-f", "lavfi", "-i", "sine=frequency=660:sample_rate=48000:duration=5",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-r", "24", "-c:a", "aac",
    repl5,
  ]);
  const base12 = await fx.seedVideo(short12, 12_000, { title: "12秒原片" });
  const cand5 = await fx.seedVideo(repl5, 5_000, { title: "橙色备选" });
  const review12 = await runLocalMediaReview(
    fx.db,
    fx.blobs,
    fx.makeContext("3到7秒角色不对，换掉这一镜，保留原音和字幕"),
    { artifactId: base12.artifactId, revisionId: base12.revisionId, rangeMs: { startMs: 3_000, endMs: 7_000 } },
  );
  const w12 = review12.result.signals.shotBoundaryAnalysis?.refinedPatchWindow;
  assert.ok(w12);
  assert.equal(w12.startMs, 3_500);
  assert.equal(w12.endMs, 7_708);

  const intent = patchEdit(fx.db, fx.blobs, { ownerId, conversationId: fx.conversationId }, {
    action: "patch",
    workId: fx.workId,
    sourceVideo: { artifactId: base12.artifactId, revisionId: base12.revisionId },
    pictureReplacements: [{
      startMs: w12.startMs,
      endMs: w12.endMs,
      source: { artifactId: cand5.artifactId, revisionId: cand5.revisionId },
      preserveOriginalAudio: true,
    }],
    visualPatches: [
      {
        kind: "text_patch",
        startMs: w12.startMs,
        endMs: w12.startMs + 2000,
        text: "第一句无底框描边字幕",
        textColor: "#FFFFFF",
        outlineColor: "#000000",
        outlineWidth: 3,
        keyframes: [{ timeMs: w12.startMs, x: 0.1, y: 0.8, width: 0.8, height: 0.12 }],
      },
      {
        kind: "text_patch",
        startMs: w12.startMs + 2000,
        endMs: w12.endMs,
        text: "第二句无底框描边字幕",
        textColor: "#FFFFFF",
        outlineColor: "#000000",
        outlineWidth: 3,
        keyframes: [{ timeMs: w12.startMs + 2000, x: 0.1, y: 0.8, width: 0.8, height: 0.12 }],
      },
    ],
  });
  const hub = new EventHub();
  const renderPort = new LocalRenderPort(fx.db, fx.blobs, clock, { workRoot: path.join(fx.dir, "render-work") });
  const prodService = new ProductionService(fx.db, clock, hub, () => ({ "render:mixed_concat": mixedRenderCatalogEntry() }), fx.blobs);
  const worker = new ProductionWorker(fx.db, clock, hub, fx.blobs, renderPort);
  const reqCtx = fx.makeContext("3到7秒角色不对，换掉这一镜，保留原音和字幕");
  const probes = await probeRenderInputs(fx.db, fx.blobs, { ownerId, conversationId: fx.conversationId }, intent);
  const admitted = prodService.admitLocalRender(ownerId, fx.conversationId, { requestId: reqCtx.requestId, messageId: reqCtx.actionSourceMessageId }, intent, probes);
  let outputBlobId: string | null = null;
  for (let i = 0; i < 20; i++) {
    const runRow = fx.db.prepare("SELECT state FROM production_runs WHERE id = ?").get(admitted.run.id) as { state: string };
    if (runRow.state === "succeeded" || runRow.state === "failed") {
      assert.equal(runRow.state, "succeeded");
      const opRow = fx.db.prepare("SELECT output_blob_id FROM production_operations WHERE run_id = ? LIMIT 1").get(admitted.run.id) as { output_blob_id: string | null };
      outputBlobId = opRow.output_blob_id;
      break;
    }
    await worker.pollOnce();
  }
  assert.ok(outputBlobId, "本地 patch 渲染应产出成片 blob");
  const renderedBlob = fx.blobs.get(ownerId, outputBlobId);
  const renderedFile = fx.blobs.filePath(renderedBlob.digest);

  // 验证精确 4 个边界帧像素：帧 83 仍为红、帧 84 已为橙、帧 184 仍为橙、帧 185 已为蓝（绿色旧镜零残帧！）
  const rgb83 = await probeFrameCenterRgb(renderedFile, 83);
  const rgb84 = await probeFrameCenterRgb(renderedFile, 84);
  const rgb184 = await probeFrameCenterRgb(renderedFile, 184);
  const rgb185 = await probeFrameCenterRgb(renderedFile, 185);
  assert.ok(rgb83[0] > 150 && rgb83[1] < 80, `帧 83（上一镜末帧）应保护为红色，实际 ${rgb83}`);
  assert.ok(rgb84[0] > 180 && rgb84[1] > 80 && rgb84[2] < 50, `帧 84（目标首帧）应立刻切入橙色备选，实际 ${rgb84}`);
  assert.ok(rgb184[0] > 180 && rgb184[1] > 80 && rgb184[2] < 50, `帧 184（目标末帧）应保持橙色备选，实际 ${rgb184}`);
  assert.ok(rgb185[2] > 130 && rgb185[0] < 70, `帧 185（下一镜首帧）应立刻切回蓝色，零绿闪帧，实际 ${rgb185}`);

  // 同时验证替换区间内（帧 100）底部无底框描边硬字幕存在白字、黑描边且保留橙色透底，区间外（帧 185）无叠字残留
  const renderedFacts = await probeVideoFile(renderedFile);
  const subY = Math.round(renderedFacts.height * 0.8);
  const subH = Math.round(renderedFacts.height * 0.12);
  const subX = Math.round(renderedFacts.width * 0.1);
  const subW = Math.round(renderedFacts.width * 0.8);
  const readSubBox = async (frameIndex: number) => {
    const { stdout } = await runExec(
      "ffmpeg",
      [
        "-nostdin", "-hide_banner", "-loglevel", "error",
        "-i", renderedFile,
        "-vf", `select=eq(n\\,${frameIndex}),crop=${subW}:${subH}:${subX}:${subY},format=rgb24`,
        "-vsync", "0", "-frames:v", "1", "-f", "rawvideo", "pipe:1",
      ],
      { encoding: "buffer", maxBuffer: 4 * 1024 * 1024 },
    );
    let white = 0;
    let black = 0;
    let orange = 0;
    for (let i = 0; i + 2 < stdout.length; i += 3) {
      const r = stdout[i]!;
      const g = stdout[i + 1]!;
      const b = stdout[i + 2]!;
      if (r > 210 && g > 210 && b > 210) white += 1;
      else if (r < 40 && g < 40 && b < 40) black += 1;
      else if (r > 180 && g > 80 && b < 50) orange += 1;
    }
    return { white, black, orange, total: Math.floor(stdout.length / 3) };
  };
  const subIn = await readSubBox(100);
  const subOut = await readSubBox(185);
  assert.ok(subIn.white > 100, `替换段内无底框描边字幕应有清晰白字，实际 ${JSON.stringify(subIn)}`);
  assert.ok(subIn.black > 100, `替换段内无底框描边字幕应有黑色描边，实际 ${JSON.stringify(subIn)}`);
  assert.ok(subIn.orange > subIn.total * 0.5, `无底框字幕框内应透出原橙色背景而非黑盒，实际 ${JSON.stringify(subIn)}`);
  assert.equal(subOut.white, 0, `替换段外帧 185 不得残留白字，实际 ${JSON.stringify(subOut)}`);
});

test("2. 可靠度与不擅改边界：渐隐溶图与单帧闪光不误报硬切、单侧硬切严守另侧原范围、同背景局部主体换色硬切准确命中", { timeout: 120_000 }, async (t) => {
  const fx = await setupFixture(t, "frame-cutpoints-guard-");

  // 2A) 1.0s 渐隐溶图（无硬切）：严禁误报可靠硬切或改写用户范围
  const dissolveFile = path.join(fx.dir, "dissolve.mp4");
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=0xc92a2a:s=320x180:r=24:d=5",
    "-f", "lavfi", "-i", "color=c=0x1864ab:s=320x180:r=24:d=5",
    "-filter_complex", "[0:v][1:v]xfade=transition=fade:duration=1.0:offset=4.0[v]",
    "-map", "[v]", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-r", "24",
    dissolveFile,
  ]);
  const dissolveArt = await fx.seedVideo(dissolveFile, 9_000, { title: "渐隐溶图" });
  const dissolveRes = await runLocalMediaReview(
    fx.db,
    fx.blobs,
    fx.makeContext("看下 3 到 6 秒画面"),
    { artifactId: dissolveArt.artifactId, revisionId: dissolveArt.revisionId, rangeMs: { startMs: 3_000, endMs: 6_000 } },
  );
  assert.equal(dissolveRes.result.signals.shotBoundaryAnalysis?.cuts.length, 0, "渐隐溶图不得误报硬切");
  assert.equal(dissolveRes.result.signals.shotBoundaryAnalysis?.refinedPatchWindow, null, "无可靠硬切不得擅改范围");

  // 2B) 单帧白闪（帧 72 闪 1 帧白，帧 71 与 73 均为绿）：不得误报镜头硬切
  const flashFile = path.join(fx.dir, "one-frame-flash.mp4");
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=0x2b8a3e:s=320x180:r=24:d=6",
    "-f", "lavfi", "-i", "color=c=white:s=320x180:r=24:d=0.1",
    "-filter_complex",
    "[0:v]trim=end_frame=72,setpts=PTS-STARTPTS[a];"
    + "[1:v]trim=end_frame=1,setpts=PTS-STARTPTS[f];"
    + "[0:v]trim=start_frame=73:end_frame=144,setpts=PTS-STARTPTS[b];"
    + "[a][f][b]concat=n=3:v=1:a=0[v]",
    "-map", "[v]", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-r", "24",
    flashFile,
  ]);
  const flashArt = await fx.seedVideo(flashFile, 6_000, { title: "单帧闪光" });
  const flashRes = await runLocalMediaReview(
    fx.db,
    fx.blobs,
    fx.makeContext("检查 1.5 到 4.5 秒画面"),
    { artifactId: flashArt.artifactId, revisionId: flashArt.revisionId, rangeMs: { startMs: 1_500, endMs: 4_500 } },
  );
  assert.equal(flashRes.result.signals.shotBoundaryAnalysis?.cuts.length, 0, "单帧闪光不得误判为硬切");
  assert.equal(flashRes.result.signals.shotBoundaryAnalysis?.refinedPatchWindow, null);

  // 2C) 仅左侧有硬切（3500ms），右侧持续至 10s 无硬切：只对齐 startMs=3500，严格保留 endMs=6000（scope_bound）不擅扩
  const oneSideFile = path.join(fx.dir, "one-side-cut.mp4");
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=0xc92a2a:s=320x180:r=24:d=3.5",
    "-f", "lavfi", "-i", "color=c=0x2b8a3e:s=320x180:r=24:d=6.5",
    "-filter_complex", "[0:v]trim=end_frame=84,setpts=PTS-STARTPTS[a];[1:v]trim=end_frame=156,setpts=PTS-STARTPTS[b];[a][b]concat=n=2:v=1:a=0[v]",
    "-map", "[v]", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-r", "24",
    oneSideFile,
  ]);
  const oneSideArt = await fx.seedVideo(oneSideFile, 10_000, { title: "单侧硬切" });
  const oneSideRes = await runLocalMediaReview(
    fx.db,
    fx.blobs,
    fx.makeContext("看下 3 到 6 秒画面"),
    { artifactId: oneSideArt.artifactId, revisionId: oneSideArt.revisionId, rangeMs: { startMs: 3_000, endMs: 6_000 } },
  );
  const oneWin = oneSideRes.result.signals.shotBoundaryAnalysis?.refinedPatchWindow;
  assert.ok(oneWin);
  assert.equal(oneWin.startMs, 3_500);
  assert.equal(oneWin.startConfidence, "high");
  assert.equal(oneWin.prevShotLastFrameMs, 3_458);
  assert.equal(oneWin.endMs, 6_000, "右侧无硬切时必须严格保留原范围终点 6000ms");
  assert.equal(oneWin.endConfidence, "scope_bound");
  assert.equal(oneWin.nextShotFirstFrameMs, null);
  assert.equal(oneWin.adjustedBeyondScope, false);

  // 2D) 同背景局部主体换色（65% 相同灰背景，仅中央主体在 2375ms=帧57 骤变）：RGB 分块检测精准命中 2375ms
  const partialSubjectFile = path.join(fx.dir, "partial-subject-cut.mp4");
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=0xcccccc:s=320x180:r=24:d=2.5",
    "-f", "lavfi", "-i", "color=c=0xcccccc:s=320x180:r=24:d=3.6",
    "-filter_complex",
    "[0:v]drawbox=x=90:y=20:w=140:h=140:color=0xf5f5f5:t=fill,trim=end_frame=57,setpts=PTS-STARTPTS[a];"
    + "[1:v]drawbox=x=90:y=20:w=140:h=140:color=0x112266:t=fill,trim=end_frame=87,setpts=PTS-STARTPTS[b];"
    + "[a][b]concat=n=2:v=1:a=0[v]",
    "-map", "[v]", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-r", "24",
    partialSubjectFile,
  ]);
  const partialArt = await fx.seedVideo(partialSubjectFile, 6_000, { title: "同背景局部主体切换" });
  const partialRes = await runLocalMediaReview(
    fx.db,
    fx.blobs,
    fx.makeContext("看下 1 到 4 秒画面"),
    { artifactId: partialArt.artifactId, revisionId: partialArt.revisionId, rangeMs: { startMs: 1_000, endMs: 4_000 } },
  );
  const subCut = partialRes.result.signals.shotBoundaryAnalysis?.cuts.find(c => Math.abs(c.atMs - 2_375) <= 2);
  assert.ok(subCut, `应精准命中 2375ms（帧 57）局部主体切换，实际：${JSON.stringify(partialRes.result.signals.shotBoundaryAnalysis?.cuts)}`);
  assert.equal(subCut.beforeMs, 2_333);
  assert.equal(subCut.confidence, "high");
});

test("3. candidateReview 内部协议与隐私/授权硬边界：仅跳过主片时码范围，绝不绕过授权、禁外发、版本门或模型伪传参", { timeout: 120_000 }, async (t) => {
  const fx = await setupFixture(t, "frame-cutpoints-cand-");

  // 主片 42s（含 33.500..37.708s 切点与音轨），候选短片 6s（含音轨）
  const mainFile = path.join(fx.dir, "main42.mp4");
  const candFile = path.join(fx.dir, "cand6.mp4");
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=0xc92a2a:s=320x180:r=24:d=33.5",
    "-f", "lavfi", "-i", "color=c=0x2b8a3e:s=320x180:r=24:d=4.3",
    "-f", "lavfi", "-i", "color=c=0x1864ab:s=320x180:r=24:d=4.5",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=42",
    "-filter_complex",
    "[0:v]trim=end_frame=804,setpts=PTS-STARTPTS[a];"
    + "[1:v]trim=end_frame=101,setpts=PTS-STARTPTS[b];"
    + "[2:v]trim=end_frame=103,setpts=PTS-STARTPTS[c];"
    + "[a][b][c]concat=n=3:v=1:a=0[v]",
    "-map", "[v]", "-map", "3:a",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-r", "24", "-c:a", "aac",
    mainFile,
  ]);
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=0xe67700:s=320x180:r=24:d=6",
    "-f", "lavfi", "-i", "sine=frequency=520:sample_rate=48000:duration=6",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-r", "24", "-c:a", "aac",
    candFile,
  ]);

  const mainArt = await fx.seedVideo(mainFile, 42_000, { title: "主片成片" });
  const candArt = await fx.seedVideo(candFile, 6_000, { title: "私密候选原片" });

  let asrCalls = 0;
  const mainTiming: SpeechTiming = {
    words: [
      { text: "区间前词", offsetMs: 32_200, durationMs: 300 },
      { text: "区间内词", offsetMs: 34_200, durationMs: 400 },
      { text: "区间后切点前词", offsetMs: 37_250, durationMs: 300 },
    ],
    starts: [32_200],
    ends: [37_550],
  };
  const candTiming: SpeechTiming = {
    words: [
      { text: "候选开场", offsetMs: 1_200, durationMs: 400 },
      { text: "候选尾段", offsetMs: 4_500, durationMs: 400 },
    ],
    starts: [1_200],
    ends: [4_900],
  };
  const stubTranscribe = async (file: string): Promise<SpeechTiming> => {
    asrCalls += 1;
    return file === fx.blobs.filePath(candArt.digest) ? candTiming : mainTiming;
  };

  // 3A) 主片授权仅 33–37s：即使本地 refinedPatchWindow 定位到 33500..37708ms，对白裁剪仍严格锁定在 33000..37000ms，绝不泄漏 32.2s 或 37.25s！
  const mainReview = await runLocalMediaReview(
    fx.db,
    fx.blobs,
    fx.makeContext("请核对 33 到 37 秒的对白有没有问题"),
    { artifactId: mainArt.artifactId, revisionId: mainArt.revisionId, rangeMs: { startMs: 33_000, endMs: 37_000 }, includeAsr: true },
    { transcribe: stubTranscribe },
  );
  assert.equal(mainReview.result.signals.shotBoundaryAnalysis?.refinedPatchWindow?.endMs, 37_708);
  assert.equal(mainReview.result.speech.status, "transcribed");
  assert.deepEqual(mainReview.result.speech.wordAnchors?.map(w => w.text), ["区间内词"]);
  assert.ok(!JSON.stringify(mainReview.result).includes("区间前词"));
  assert.ok(!JSON.stringify(mainReview.result).includes("区间后切点前词"));

  // 3B) 候选短片（6s）：未传内部 options.candidateReview（即便恶意塞进 input.candidateReview=true）仍被主片 33–37s 范围拒绝且零 ASR！
  const callsBeforeBlockedCand = asrCalls;
  const smuggledInput = {
    artifactId: candArt.artifactId,
    revisionId: candArt.revisionId,
    includeAsr: true,
    candidateReview: true,
  } as ReviewMediaInput;
  const blockedCand = await runLocalMediaReview(
    fx.db,
    fx.blobs,
    fx.makeContext("请核对 33 到 37 秒的对白并对照原片备选"),
    smuggledInput,
    { transcribe: stubTranscribe },
  );
  assert.equal(blockedCand.result.speech.status, "not_authorized", "input 夹带 candidateReview 不得生效");
  assert.equal(blockedCand.result.speech.segments, undefined);
  assert.equal(asrCalls, callsBeforeBlockedCand);

  // 3C) 由服务端内部 options.candidateReview=true 传入：仅跳过主片 33–37s 错位范围，成功核对候选短片自身对白；
  // 且当对候选再指定 rangeMs 时仍按候选自身 rangeMs 裁剪。
  const allowedCand = await runLocalMediaReview(
    fx.db,
    fx.blobs,
    fx.makeContext("请核对 33 到 37 秒的对白并对照原片备选"),
    { artifactId: candArt.artifactId, revisionId: candArt.revisionId, includeAsr: true },
    { transcribe: stubTranscribe, candidateReview: true },
  );
  assert.equal(allowedCand.result.speech.status, "transcribed");
  assert.deepEqual(allowedCand.result.speech.wordAnchors?.map(w => w.text), ["候选开场", "候选尾段"]);

  const scopedCand = await runLocalMediaReview(
    fx.db,
    fx.blobs,
    fx.makeContext("请核对 33 到 37 秒的对白并对照原片备选"),
    { artifactId: candArt.artifactId, revisionId: candArt.revisionId, rangeMs: { startMs: 0, endMs: 3_000 }, includeAsr: true },
    { transcribe: stubTranscribe, candidateReview: true },
  );
  assert.equal(scopedCand.result.speech.status, "transcribed");
  assert.deepEqual(scopedCand.result.speech.wordAnchors?.map(w => w.text), ["候选开场"]);
  assert.ok(!JSON.stringify(scopedCand.result).includes("候选尾段"));

  // 3D) candidateReview=true 绝不绕过未授权转写、全局禁外发、硬禁检查与版本号校验。
  const callsBeforeDenied = asrCalls;
  const preserveOnlyCand = await runLocalMediaReview(
    fx.db,
    fx.blobs,
    fx.makeContext("33到37秒角色不同，请换掉这一镜，对照前后镜头和原片备选，保留原音、字幕，其他不动"),
    { artifactId: candArt.artifactId, revisionId: candArt.revisionId, includeAsr: true },
    { transcribe: stubTranscribe, candidateReview: true },
  );
  assert.equal(preserveOnlyCand.result.speech.status, "not_authorized");
  assert.equal(preserveOnlyCand.result.speech.segments, undefined);
  assert.equal(preserveOnlyCand.result.verificationBoundary.transcriptExposed, false);

  const noOutboundCand = await runLocalMediaReview(
    fx.db,
    fx.blobs,
    fx.makeContext("不要外发，请核对 33 到 37 秒的对白并对照原片备选"),
    { artifactId: candArt.artifactId, revisionId: candArt.revisionId, includeAsr: true },
    { transcribe: stubTranscribe, candidateReview: true },
  );
  assert.equal(noOutboundCand.result.speech.status, "not_authorized");
  assert.ok(noOutboundCand.result.candidateAnchors.filter(a => a.kind === "existing_candidate").every(a => a.title === undefined));
  assert.equal(asrCalls, callsBeforeDenied, "未授权或禁外发场景下即使 candidateReview=true 也绝不启动 ASR");

  await assert.rejects(
    runLocalMediaReview(
      fx.db,
      fx.blobs,
      fx.makeContext("禁止检查这个视频"),
      { artifactId: candArt.artifactId, revisionId: candArt.revisionId },
      { transcribe: stubTranscribe, candidateReview: true },
    ),
    (err: unknown) => err instanceof AgentToolError && err.code === "AUTHORIZATION_REQUIRED",
  );

  await assert.rejects(
    runLocalMediaReview(
      fx.db,
      fx.blobs,
      fx.makeContext("请核对 v2 的 33 到 37 秒对白并对照原片备选"),
      { artifactId: candArt.artifactId, revisionId: candArt.revisionId },
      { transcribe: stubTranscribe, candidateReview: true },
    ),
    (err: unknown) => err instanceof AgentToolError && err.code === "INVALID_INPUT",
  );

  // 非法 rangeMs 依然严格报错（不静默兜底）
  await assert.rejects(
    runLocalMediaReview(
      fx.db,
      fx.blobs,
      fx.makeContext("检查 33 到 37 秒画面"),
      { artifactId: candArt.artifactId, revisionId: candArt.revisionId, rangeMs: { startMs: 9_000, endMs: 12_000 } },
      { candidateReview: true },
    ),
    (err: unknown) => err instanceof AgentError && err.code === "INVALID_INPUT",
  );
});

test("4. 高帧率短窗微窗精修有界（60fps 解码帧 <= 720）与短窗纯音频静音扫描不扫整段", { timeout: 120_000 }, async (t) => {
  const fx = await setupFixture(t, "frame-cutpoints-60fps-");

  // 合成 16s 60fps 视频（总 960 帧 > 720 帧上限）：
  // 0..6.217s (373 帧红) -> 6.217..10.583s (262 帧绿，帧 373..634) -> 10.583..16s (325 帧蓝)
  // 当请求 rangeMs = 2000..14000ms（12s 区间 + ±2s 搜索窗 = 16s × 60fps = 960 > 720）触发两阶段微窗精修！
  const clip60 = path.join(fx.dir, "clip60fps.mp4");
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=0xc92a2a:s=160x90:r=60:d=6.3",
    "-f", "lavfi", "-i", "color=c=0x2b8a3e:s=160x90:r=60:d=4.5",
    "-f", "lavfi", "-i", "color=c=0x1864ab:s=160x90:r=60:d=5.6",
    "-filter_complex",
    "[0:v]trim=end_frame=373,setpts=PTS-STARTPTS[a];"
    + "[1:v]trim=end_frame=262,setpts=PTS-STARTPTS[b];"
    + "[2:v]trim=end_frame=325,setpts=PTS-STARTPTS[c];"
    + "[a][b][c]concat=n=3:v=1:a=0[v]",
    "-map", "[v]", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-r", "60",
    clip60,
  ]);
  const art60 = await fx.seedVideo(clip60, 16_000, { title: "60fps高帧率样片" });
  const res60 = await runLocalMediaReview(
    fx.db,
    fx.blobs,
    fx.makeContext("检查 2 到 14 秒画面"),
    { artifactId: art60.artifactId, revisionId: art60.revisionId, rangeMs: { startMs: 2_000, endMs: 14_000 } },
  );
  const a60 = res60.result.signals.shotBoundaryAnalysis;
  assert.ok(a60);
  assert.equal(a60.precision, "exact_frame");
  assert.ok(a60.decodedFrameCount <= 720, `60fps 微窗精修总解码帧数必须 <= 720，实际 ${a60.decodedFrameCount}`);
  const expectedCut1 = Math.round((373 * 1000) / 60); // 6217
  const expectedCut2 = Math.round((635 * 1000) / 60); // 10583
  const hit1 = a60.cuts.find(c => Math.abs(c.atMs - expectedCut1) <= 2);
  const hit2 = a60.cuts.find(c => Math.abs(c.atMs - expectedCut2) <= 2);
  assert.ok(hit1 && hit1.confidence === "high", `60fps 应精确命中 ${expectedCut1}ms，实际 ${JSON.stringify(a60.cuts)}`);
  assert.ok(hit2 && hit2.confidence === "high", `60fps 应精确命中 ${expectedCut2}ms，实际 ${JSON.stringify(a60.cuts)}`);

  // 纯音频 WAV 按短窗扫描：0..2s 静音，2..6s 有声，6..8s 静音；请求 4..9s 仅报告 6..8s 静音且无 shotBoundaryAnalysis
  const wavFile = path.join(fx.dir, "scoped-audio.wav");
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=2",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4",
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=2",
    "-f", "lavfi", "-i", "sine=frequency=520:sample_rate=48000:duration=2",
    "-filter_complex", "[0:a][1:a][2:a][3:a]concat=n=4:v=0:a=1[a]",
    "-map", "[a]", wavFile,
  ]);
  const wavBytes = await readFile(wavFile);
  const wavBlob = fx.blobs.persist(ownerId, fx.conversationId, wavBytes, "audio/wav", 10_000);
  const wavArtId = newAgentId("art");
  const wavRevId = newAgentId("rev");
  const wavContent = { format: "media", blobId: wavBlob.id, mimeType: "audio/wav", durationMs: 10_000 };
  fx.db.prepare(
    `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
     VALUES(?,?,?,?, 'audio', ?, ?, 1, ?, ?, ?)`,
  ).run(wavArtId, fx.conversationId, ownerId, "音频测试", fx.workId, wavRevId, nextSeq(fx.db, "artifacts", fx.conversationId), clock(), clock());
  fx.db.prepare(
    `INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,digest,content_json,created_at)
     VALUES(?,?,1,NULL,?,?,?)`,
  ).run(wavRevId, wavArtId, digestOf(wavContent), canonicalJson(wavContent), clock());

  const wavRes = await runLocalMediaReview(
    fx.db,
    fx.blobs,
    fx.makeContext("检查 4 到 9 秒静音"),
    { artifactId: wavArtId, revisionId: wavRevId, rangeMs: { startMs: 4_000, endMs: 9_000 } },
  );
  assert.equal(wavRes.result.mediaKind, "audio");
  assert.equal(wavRes.result.signals.shotBoundaryAnalysis, undefined);
  assert.equal(wavRes.result.signals.silenceIntervals.length, 1);
  assert.ok(
    wavRes.result.signals.silenceIntervals[0]!.startMs >= 5_900 && wavRes.result.signals.silenceIntervals[0]!.endMs <= 8_100,
    `音频短窗仅应报告 6..8s 静音，实际 ${JSON.stringify(wavRes.result.signals.silenceIntervals)}`,
  );
});
