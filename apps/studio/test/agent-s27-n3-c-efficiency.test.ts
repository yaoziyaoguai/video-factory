import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools, type JsonObject } from "@earendil-works/pi-ai";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import { nextQueueSeq, nextSeq } from "../src/server/agent/conversation-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { CreativeRunner } from "../src/server/agent/creative-runner.js";
import { openAgentDatabase, type AgentDatabase } from "../src/server/agent/db.js";
import { defaultSkillsRoot, FAUX_PROVIDER, FAUX_TEXT_MODEL } from "../src/server/agent/offline.js";
import {
  clearLocalSignalCache,
  clearReviewAsrCache,
  getCachedFullVideoShotBoundaryAnalysis,
  runLocalMediaReview,
} from "../src/server/agent/director/media-review.js";
import {
  clearStoryboardSheetCache,
  renderStoryboardContactSheets,
} from "../src/server/agent/director/storyboard-sheet.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { mixedRenderCatalogEntry } from "../src/server/agent/media-config.js";
import {
  clearExtractedFrameCache,
  clearProbeVideoCache,
  extractVideoFrames,
  InvalidVideoFile,
  probeImageFile,
  probeVideoFile,
} from "../src/server/agent/media-probe.js";
import { ProductionBlobs } from "../src/server/agent/production-blobs.js";
import type { DeliveryQcConstraints } from "../src/server/agent/qc/delivery-qc.js";
import { readAuthorizedQcArtifactFrames } from "../src/server/agent/qc/frame-inspection.js";
import type { SpeechTiming } from "../src/server/agent/subtitle-track.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import type { RequestContext } from "../src/shared/agent/ports.js";
import { seedConfirmedWork } from "./helpers/creative-work-fixture.js";

const runExec = promisify(execFile);
const ownerId = "owner-s27-n3-c";
const clock = () => "2026-12-25T00:00:00.000Z";

async function makeMultiShotVideo(outFile: string, shotColors: readonly string[], shotSec = 1): Promise<void> {
  const inputs: string[] = [];
  const filters: string[] = [];
  for (let i = 0; i < shotColors.length; i++) {
    inputs.push("-f", "lavfi", "-i", `color=c=${shotColors[i]}:s=640x360:r=24:d=${shotSec}`);
    filters.push(`[${i}:v]trim=end_frame=${Math.round(shotSec * 24)},setpts=PTS-STARTPTS[v${i}]`);
  }
  const totalSec = shotColors.length * shotSec;
  inputs.push("-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${totalSec}`);
  filters.push(`${shotColors.map((_, i) => `[v${i}]`).join("")}concat=n=${shotColors.length}:v=1:a=0[v]`);
  await runExec("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    ...inputs,
    "-filter_complex", filters.join(";"),
    "-map", "[v]", "-map", `${shotColors.length}:a`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-r", "24",
    "-c:a", "aac",
    outFile,
  ]);
}

function makeReviewContext(
  db: AgentDatabase,
  conversationId: string,
  seq: number,
  userText: string,
  policy: "allow_bound_model" | "local_only" = "allow_bound_model",
): RequestContext {
  const now = clock();
  db.prepare("UPDATE requests SET state = 'completed' WHERE conversation_id = ? AND state = 'running'").run(conversationId);
  const msgId = `msg-${seq}-${newAgentId("m")}`;
  const reqId = `req-${seq}-${newAgentId("r")}`;
  const emptyRefs = JSON.stringify({ artifacts: [], proposalIds: [], runIds: [], materialBatchIds: [] });
  db.prepare(
    `INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,text,references_json,created_seq,created_at,updated_at)
     VALUES(?,?,?,?, 'user','chat','running', ?, ?, ?, ?, ?)`,
  ).run(msgId, conversationId, ownerId, reqId, userText, emptyRefs, nextSeq(db, "messages", conversationId), now, now);
  db.prepare(
    `INSERT INTO requests(id,conversation_id,owner_id,command_id,message_id,text,media_outbound_policy,mode,state,queue_seq,execution_epoch,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,'new','running',?,1,?,?)`,
  ).run(reqId, conversationId, ownerId, `cmd-${seq}`, msgId, userText, policy, nextQueueSeq(db, conversationId), now, now);
  return {
    actorId: ownerId,
    conversationId,
    requestId: reqId,
    executionEpoch: 1,
    target: null,
    actionSourceMessageId: msgId,
    toolCallId: `tc-${seq}`,
  } as unknown as RequestContext;
}

test("S27-N3-C 1. extractVideoFrames 合并多点抽帧（PNG/MJPEG/去重保序）与异常单点报错回退一致", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s27-n3-c-extract-"));
  t.after(async () => {
    clearProbeVideoCache();
    clearExtractedFrameCache();
    await rm(dir, { recursive: true, force: true });
  });

  clearExtractedFrameCache();
  const videoPath = path.join(dir, "shots.mp4");
  await makeMultiShotVideo(videoPath, ["0xc92a2a", "0x2b8a3e", "0x1864ab", "0xe67700", "0x7048e8", "0x0ca678"], 1);
  const times = [200, 1200, 2200, 1200, 3200, 4200, 5200];

  const pngs = await extractVideoFrames(videoPath, times, undefined, "analysis");
  assert.equal(pngs.length, times.length);
  assert.deepEqual(pngs[1], pngs[3], "重复时间点应复用同一抽取帧并保留调用方顺序");
  for (let i = 0; i < pngs.length; i++) {
    assert.ok(pngs[i]!.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), `PNG #${i} 头校验`);
  }
  const pngFile = path.join(dir, "frame0.png");
  await writeFile(pngFile, pngs[0]!);
  const pngFacts = await probeImageFile(pngFile);
  assert.equal(pngFacts.mimeType, "image/png");
  assert.equal(pngFacts.width, 640);
  assert.equal(pngFacts.height, 360);

  // 同文件同时刻再次调用直接命中进程内 LRU 帧缓存（零 FFmpeg 启动），且内容逐字节一致。
  const tWarm0 = performance.now();
  const pngsWarm = await extractVideoFrames(videoPath, [200, 3200, 5200], undefined, "analysis");
  const warmMs = performance.now() - tWarm0;
  assert.deepEqual(pngsWarm[0], pngs[0]);
  assert.deepEqual(pngsWarm[1], pngs[4]);
  assert.deepEqual(pngsWarm[2], pngs[6]);
  assert.ok(warmMs < 50, `命中进程内帧缓存应远快于 FFmpeg 启动，实际 ${warmMs.toFixed(1)}ms`);

  // 文件内容变更后（新指纹），旧帧缓存立即失效，绝不返回旧画面。
  const videoPath2 = path.join(dir, "shots-updated.mp4");
  await makeMultiShotVideo(videoPath2, ["0x0ca678", "0x7048e8"], 1);
  await writeFile(videoPath, await readFile(videoPath2));
  const [afterUpdate] = await extractVideoFrames(videoPath, [200], undefined, "analysis");
  assert.equal(afterUpdate!.equals(pngs[0]!), false, "文件变更后帧缓存必须失效");

  // 恢复 6 秒文件测试 MJPEG 与异常时间点回退
  await makeMultiShotVideo(videoPath, ["0xc92a2a", "0x2b8a3e", "0x1864ab", "0xe67700", "0x7048e8", "0x0ca678"], 1);
  const posters = await extractVideoFrames(videoPath, times, undefined, "poster");
  assert.equal(posters.length, times.length);
  assert.deepEqual(posters[1], posters[3]);
  for (let i = 0; i < posters.length; i++) {
    assert.equal(posters[i]![0], 0xff);
    assert.equal(posters[i]![1], 0xd8);
    assert.equal(posters[i]![posters[i]!.length - 2], 0xff);
    assert.equal(posters[i]![posters[i]!.length - 1], 0xd9);
  }
  const jpgFile = path.join(dir, "poster0.jpg");
  await writeFile(jpgFile, posters[0]!);
  const jpgFacts = await probeImageFile(jpgFile);
  assert.equal(jpgFacts.mimeType, "image/jpeg");
  assert.equal(jpgFacts.width, 512);

  // 超出时长的异常时间点仍如实报错，绝不静默伪造帧。
  await assert.rejects(
    () => extractVideoFrames(videoPath, [200, 99_000], undefined, "analysis"),
    InvalidVideoFile,
  );
});

test("S27-N3-C 2. 审片信号/ASR/故事板缓存仅在版本、时窗和参数一致且权限重验通过时复用，禁外发与换版严格隔离", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s27-n3-c-cache-"));
  const db = openAgentDatabase(path.join(dir, "data"));
  const blobs = new ProductionBlobs(db, path.join(dir, "blobs"), clock);
  t.after(async () => {
    clearProbeVideoCache();
    clearLocalSignalCache();
    clearReviewAsrCache();
    clearStoryboardSheetCache();
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const conversationId = newAgentId("conv");
  const now = clock();
  db.prepare(
    `INSERT INTO conversations(id,owner_id,title,revision,created_seq,epoch,pi_session_id,created_at,updated_at)
     VALUES(?,?,?,1,1,0,?,?,?)`,
  ).run(conversationId, ownerId, "缓存与权限重验", `pi-${conversationId}`, now, now);
  const seeded = seedConfirmedWork(db, now, { ownerId, conversationId });

  const v1Path = path.join(dir, "v1.mp4");
  const v2Path = path.join(dir, "v2.mp4");
  await makeMultiShotVideo(v1Path, ["0xc92a2a", "0x2b8a3e", "0x1864ab", "0xe67700", "0x7048e8", "0x0ca678"], 1);
  await makeMultiShotVideo(v2Path, ["0x0ca678", "0x7048e8", "0xe67700", "0x1864ab", "0x2b8a3e", "0xc92a2a"], 1);

  const blob1 = blobs.persist(ownerId, conversationId, await readFile(v1Path), "video/mp4", 6000);
  const blob2 = blobs.persist(ownerId, conversationId, await readFile(v2Path), "video/mp4", 6000);
  const artId = newAgentId("art");
  const rev1Id = newAgentId("rev");
  const rev2Id = newAgentId("rev");
  const c1 = { format: "media", blobId: blob1.id, mimeType: "video/mp4", durationMs: 6000 };
  const c2 = { format: "media", blobId: blob2.id, mimeType: "video/mp4", durationMs: 6000 };
  db.prepare(
    `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
     VALUES(?,?,?,'成片','video',?,?,2,?,?,?)`,
  ).run(artId, conversationId, ownerId, seeded.workId, rev2Id, nextSeq(db, "artifacts", conversationId), now, now);
  db.prepare(
    `INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,digest,content_json,created_at)
     VALUES(?,?,1,NULL,?,?,?)`,
  ).run(rev1Id, artId, digestOf(c1), canonicalJson(c1), now);
  db.prepare(
    `INSERT INTO artifact_revisions(id,artifact_id,revision_number,base_revision_id,run_id,digest,content_json,created_at)
     VALUES(?,?,2,?,NULL,?,?,?)`,
  ).run(rev2Id, artId, rev1Id, digestOf(c2), canonicalJson(c2), now);

  let asrCalls = 0;
  const fakeAsr = async (): Promise<SpeechTiming> => {
    asrCalls += 1;
    return {
      words: [
        { text: "开场测试", offsetMs: 500, durationMs: 600 },
        { text: "尾声收口", offsetMs: 4200, durationMs: 800 },
      ],
      starts: [500, 4200],
      ends: [1100, 5000],
    };
  };

  // 1) 首次完整审片 v1：写入信号与 ASR 缓存，并可被故事板复用全片切点。
  const first = await runLocalMediaReview(
    db, blobs, makeReviewContext(db, conversationId, 1, "检查成片并核对口播"),
    { artifactId: artId, revisionId: rev1Id, includeAsr: true },
    { transcribe: fakeAsr },
  );
  assert.equal(asrCalls, 1);
  assert.equal(first.result.speech.status, "transcribed");
  assert.equal(first.result.speech.wordCount, 2);
  const cachedBoundary = getCachedFullVideoShotBoundaryAnalysis(blob1.digest, 6000, first.result.metadata.frameRate, true);
  assert.ok(cachedBoundary && cachedBoundary.cuts.length >= 4, "全片切点分析应可供同版本故事板复用");

  // 2) 同版同窗复审（模拟恢复回合）：复用 ASR 缓存（asrCalls 不增加），结果一致。
  const second = await runLocalMediaReview(
    db, blobs, makeReviewContext(db, conversationId, 2, "复核同一成片与口播"),
    { artifactId: artId, revisionId: rev1Id, includeAsr: true },
    { transcribe: fakeAsr },
  );
  assert.equal(asrCalls, 1, "同版本同轨复审应复用 ASR 缓存");
  assert.equal(second.result.speech.wordCount, 2);

  // 3) 同一版本切换到 local_only：必须重验权限，绝不泄露缓存转写！
  const localOnly = await runLocalMediaReview(
    db, blobs, makeReviewContext(db, conversationId, 3, "仅本地检查", "local_only"),
    { artifactId: artId, revisionId: rev1Id, includeAsr: true },
    { transcribe: fakeAsr },
  );
  assert.equal(asrCalls, 1);
  assert.equal(localOnly.result.speech.status, "not_authorized");
  assert.equal(localOnly.result.speech.segments, undefined);
  assert.equal(localOnly.result.verificationBoundary.transcriptExposed, false);

  // 4) 同一版本按子窗 [3500, 6000) 复审：复用同轨 ASR 结果但严格按子窗裁剪词界。
  const scoped = await runLocalMediaReview(
    db, blobs, makeReviewContext(db, conversationId, 4, "只查后半段口播"),
    { artifactId: artId, revisionId: rev1Id, rangeMs: { startMs: 3500, endMs: 6000 }, includeAsr: true },
    { transcribe: fakeAsr },
  );
  assert.equal(asrCalls, 1);
  assert.equal(scoped.result.speech.wordCount, 1);

  // 5) 切换到 v2（不同 blobDigest）：缓存严格失效，重新运行 ASR。
  const v2Review = await runLocalMediaReview(
    db, blobs, makeReviewContext(db, conversationId, 5, "核对新版成片与口播"),
    { artifactId: artId, revisionId: rev2Id, includeAsr: true },
    { transcribe: fakeAsr },
  );
  assert.equal(asrCalls, 2, "换版本后不得跨版本复用旧 ASR 缓存");
  assert.equal(v2Review.result.revisionId, rev2Id);

  // 6) 故事板批量解码与同版/权限重验：先授权生成并命中缓存，再切 outboundRestricted 严格零图返回。
  const allowConstraints: DeliveryQcConstraints = {
    visualFramesAllowed: true,
    transcriptAllowed: true,
    outboundRestricted: false,
    explicitVisualReviewRequested: false,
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
    reason: "测试允许审片与抽帧",
  };
  const sb1 = await readAuthorizedQcArtifactFrames({
    db, blobs, ownerId, conversationId, artifactId: artId, revisionId: rev1Id,
    viewMode: "storyboard", constraints: allowConstraints,
  });
  assert.equal(sb1.framesSent, true);
  assert.equal(sb1.content.filter(b => b.type === "image").length, 1);
  const tWarm0 = performance.now();
  const sb2 = await readAuthorizedQcArtifactFrames({
    db, blobs, ownerId, conversationId, artifactId: artId, revisionId: rev1Id,
    viewMode: "storyboard", constraints: allowConstraints,
  });
  const warmMs = performance.now() - tWarm0;
  assert.equal(sb2.framesSent, true);
  assert.deepEqual(sb2.content, sb1.content);
  assert.ok(warmMs < 200, `同版本同参数故事板命中内存缓存应极快，实际 ${warmMs.toFixed(1)}ms`);

  const sbRestricted = await readAuthorizedQcArtifactFrames({
    db, blobs, ownerId, conversationId, artifactId: artId, revisionId: rev1Id,
    viewMode: "storyboard", constraints: { ...allowConstraints, outboundRestricted: true },
  });
  assert.equal(sbRestricted.framesSent, false);
  assert.equal(sbRestricted.content.filter(b => b.type === "image").length, 0, "禁外发时绝不返回已缓存的故事板图片");

  // 7) 明确比较单页 9 镜批量解码结果：每格真实 PTS 递增且非空。
  const shots9 = Array.from({ length: 6 }, (_, i) => ({
    shotIndex: i + 1,
    outputStartMs: i * 1000,
    outputEndMs: (i + 1) * 1000,
    sampleTimeMs: i * 1000 + 400,
    slotLabel: `S${i + 1}`,
  }));
  const facts1 = await probeVideoFile(blobs.filePath(blob1.digest));
  const batchedSheet = await renderStoryboardContactSheets({
    videoPath: blobs.filePath(blob1.digest),
    blobDigest: blob1.digest,
    probeFacts: facts1,
    revisionId: rev1Id,
    videoDurationMs: facts1.videoDurationMs,
    shots: shots9,
  });
  assert.equal(batchedSheet.coveredShotCount, 6);
  assert.equal(batchedSheet.pages.length, 1);
  const pts = batchedSheet.pages[0]!.coveredShots.map(s => s.sampleTimeMs);
  for (let i = 0; i < pts.length; i++) {
    assert.ok(pts[i]! >= shots9[i]!.sampleTimeMs, `镜 #${i + 1} 实际 PTS 必须 >= 请求时刻`);
    if (i > 0) assert.ok(pts[i]! > pts[i - 1]!, "离散镜格实际 PTS 应严格递增");
  }
});

test("S27-N3-C 3. 未绑定隐藏 bash/edit/write，start_work 开放、deliver_artifacts 收回，全量工具仍严守显式 64k 预算", async (t: TestContext) => {
  const root = await mkdtemp(path.join(tmpdir(), "s27-n3-c-64k-bound-"));
  const runner = new CreativeRunner({ socketPath: path.join(root, "unused.sock") });
  const runtime = await createAgentRuntime({
    dataDir: path.join(root, "app"),
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL], tokensPerSecond: 0 }, fauxContextWindow: 64_000 },
    models: [{
      binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "local-fixture", configurationRevisionId: "n3c-64k" },
      name: "Faux 64k",
      kind: "text",
      features: ["chat", "tools", "vision", "offline-fixture"],
      availability: "configured",
      verificationNote: "离线 64k 测试模型。",
      isDefault: true,
    }],
    defaultModelId: FAUX_TEXT_MODEL,
    creative: { runner },
  });
  t.after(async () => {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  });

  const owner = "local-owner";
  const selection = await runtime.host.modelForBinding(runtime.service.bootstrap(owner).models[0]!.binding);
  assert.equal(selection.model.contextWindow, 64_000, "显式 fauxContextWindow: 64_000 应准确生效");
  const convId = runtime.service.createConversation(owner, { commandId: "n3c-64k-bound", title: "动态工具与 64k 预算" }).conversation.id;

  let unboundTools: string[] = [];
  let boundTools: string[] = [];
  let afterDeliverTools: string[] = [];
  let boundUsage: number | undefined;
  let createdWorkId = "";

  runtime.host.faux!.setResponses([
    context => {
      unboundTools = getCurrentTools(context.messages).map(tool => tool.name);
      return fauxAssistantMessage(fauxToolCall("start_work", { title: "作品一" } as JsonObject));
    },
    context => {
      boundTools = getCurrentTools(context.messages).map(tool => tool.name);
      const lastResult = context.messages.filter(m => m.role === "toolResult").at(-1)!;
      const text = lastResult.content.flatMap(b => b.type === "text" ? [b.text] : []).join("");
      createdWorkId = (JSON.parse(text) as { id: string }).id;
      return fauxAssistantMessage(fauxToolCall("deliver_artifacts", {
        items: [{
          mode: "create",
          title: "作品一脚本",
          kind: "script",
          content: { format: "markdown", text: "# 作品一\n交付脚本。" },
        }],
      } as JsonObject));
    },
    context => {
      const deliverResult = context.messages.filter(m => m.role === "toolResult").at(-1)!;
      assert.equal(deliverResult.isError, false, "deliver_artifacts 应成功交付");
      afterDeliverTools = getCurrentTools(context.messages).map(tool => tool.name);
      const assistantMsgs = context.messages.filter(m => m.role === "assistant" && m.usage.totalTokens > 0);
      if (assistantMsgs.length >= 2) {
        const second = assistantMsgs[1]!;
        if (second.role === "assistant") boundUsage = second.usage.totalTokens;
      }
      return fauxAssistantMessage("已完成绑定态动态工具切换与 64k 预算核验。");
    },
  ]);

  const reply = await runtime.service.sendMessage(owner, convId, {
    commandId: "n3c-64k-turn",
    text: "新建作品并交付",
    target: null,
    skillId: null,
    proposalRef: null,
    mode: "new",
    steerRequestId: null,
  });
  const stateStmt = runtime.database.prepare("SELECT state FROM requests WHERE id = ?").pluck();
  const started = performance.now();
  while (["queued", "running"].includes(stateStmt.get(reply.receipt.requestId) as string)) {
    assert.ok(performance.now() - started < 30_000);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(stateStmt.get(reply.receipt.requestId), "completed");
  assert.ok(createdWorkId.length > 0);
  assert.ok(unboundTools.includes("read"), "未绑定前应保留 read 供读技能");
  for (const name of ["bash", "edit", "write"]) {
    assert.equal(unboundTools.includes(name), false, `未绑定前应隐藏 ${name}`);
    assert.equal(boundTools.includes(name), true, `start_work 后应立即开放 ${name}`);
    assert.equal(afterDeliverTools.includes(name), false, `deliver_artifacts 后应收回 ${name}`);
  }
  assert.ok(typeof boundUsage === "number" && boundUsage > 0 && boundUsage < 47_600, `绑定全量工具 64k 预算应 < 47600，实际 ${boundUsage}`);
  t.diagnostic(JSON.stringify({
    unboundToolCount: unboundTools.length,
    boundToolCount: boundTools.length,
    afterDeliverToolCount: afterDeliverTools.length,
    boundUsage,
    headroomBelow48k: 48_000 - boundUsage,
  }));
});

test("S27-N3-C 4. 跨素材多修订缺帧在单轮内合并补读确认，且微调切点复用已落窗实发真帧", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "s27-n3-c-cross-rev-"));
  const now = () => new Date().toISOString();
  const owner = "local-owner";
  const runtime: AgentRuntime = await createAgentRuntime({
    dataDir: path.join(dir, "app"),
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_TEXT_MODEL], tokensPerSecond: 0 } },
    models: [{
      binding: { providerId: FAUX_PROVIDER, modelId: FAUX_TEXT_MODEL, connectionId: "local-fixture", configurationRevisionId: "n3c-cross" },
      name: "Faux Vision",
      kind: "text",
      features: ["chat", "tools", "vision", "offline-fixture"],
      availability: "configured",
      verificationNote: "离线跨修订补帧测试模型。",
      isDefault: true,
    }],
    defaultModelId: FAUX_TEXT_MODEL,
    media: {
      autoStart: false,
      factory: (db, blobs) => ({
        port: new LocalRenderPort(db, blobs, now, { workRoot: path.join(dir, "worker") }),
        catalog: () => ({ "render:mixed_concat": mixedRenderCatalogEntry() }),
        models: () => [],
      }),
    },
  });
  t.after(async () => {
    clearProbeVideoCache();
    clearExtractedFrameCache();
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const convId = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "跨修订补帧" }).conversation.id;
  const work = createWork(runtime.database, now(), { ownerId: owner, conversationId: convId }, "跨修订选镜");
  const clipAFile = path.join(dir, "a.mp4");
  const clipBFile = path.join(dir, "b.mp4");
  const refFile = path.join(dir, "ref.png");
  await makeMultiShotVideo(clipAFile, ["0xc92a2a", "0x2b8a3e"], 2);
  await makeMultiShotVideo(clipBFile, ["0x1864ab", "0xe67700"], 2);
  await runExec("ffmpeg", ["-y", "-hide_banner", "-v", "error", "-f", "lavfi", "-i", "color=c=0x1864ab:s=128x128:d=1", "-frames:v", "1", refFile]);

  const seed = async (title: string, file: string, mimeType: string, durationMs: number | null) => {
    const blob = runtime.production!.blobs.persist(owner, convId, await readFile(file), mimeType, durationMs);
    const content = { format: "media", blobId: blob.id, mimeType, ...(durationMs !== null ? { durationMs } : {}) };
    const artifactId = newAgentId("art");
    const revisionId = newAgentId("rev");
    const kind = mimeType.startsWith("image/") ? "image" : "video";
    const ts = now();
    runtime.database.prepare(
      `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,1,?,?,?)`,
    ).run(artifactId, convId, owner, title, kind, work.id, revisionId, nextSeq(runtime.database, "artifacts", convId), ts, ts);
    runtime.database.prepare(
      `INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,digest,content_json,created_at)
       VALUES(?,?,1,NULL,?,?,?)`,
    ).run(revisionId, artifactId, digestOf(content), canonicalJson(content), ts);
    return {
      artifactId,
      revisionId,
      ref: { kind: "artifact_revision" as const, artifactId, revisionId, digest: digestOf(content) },
    };
  };

  const clipA = await seed("素材A", clipAFile, "video/mp4", 4000);
  const clipB = await seed("素材B", clipBFile, "video/mp4", 4000);
  await seed("参考图", refFile, "image/png", null);

  const renderCall = (startA: number, startB: number) => fauxAssistantMessage([fauxToolCall("render_project", {
    workId: work.id,
    title: "双素材混剪",
    scope: "跨修订补帧验证",
    purpose: "draft",
    inputSources: [clipA.ref, clipB.ref],
    reviewInputs: [],
    operations: [{
      operationId: "assemble",
      outputSlot: "final",
      inputs: [clipA.ref, clipB.ref],
      target: {
        group: { mode: "create", key: "final", title: "成片", nextIntent: null },
        item: { mode: "create", key: "video", label: "成片", role: "video", required: true },
      },
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 640,
        height: 360,
        fps: 24,
        segmentIds: ["seg-a", "seg-b"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: startA, durationMs: 1200, originalGain: 0 },
          { kind: "video", inputSlot: 1, startMs: startB, durationMs: 1200, originalGain: 0 },
        ],
      },
    }],
  } as unknown as JsonObject)]);

  const runCount = () => Number(runtime.database.prepare("SELECT count(*) FROM production_runs WHERE conversation_id=?").pluck().get(convId));
  const mergedPreviewBox: { current: { isError: boolean; text: string; imageCount: number } | null } = { current: null };
  let runsBeforeConfirm = -1;
  let admittedText = "";
  let admittedError = true;

  runtime.host.faux!.setResponses([
    // 首调同时缺少素材 A [1000,2200) 和素材 B [1600,2800) 的帧 -> 应在单轮合并返回 2 个不同修订的真帧！
    () => renderCall(1000, 1600),
    ctx => {
      const r = ctx.messages
        .filter((m): m is Extract<typeof m, { role: "toolResult" }> => m.role === "toolResult" && m.toolName === "render_project")
        .at(-1)!;
      mergedPreviewBox.current = {
        isError: r.isError,
        text: r.content.flatMap(b => b.type === "text" ? [b.text] : []).join(" "),
        imageCount: r.content.filter(b => b.type === "image").length,
      };
      runsBeforeConfirm = runCount();
      // 模型收到两份素材的真帧后，微调切点（仍包含已实发帧 1600ms 和 2200ms）一次受理！
      return renderCall(1200, 1800);
    },
    ctx => {
      const r = ctx.messages
        .filter((m): m is Extract<typeof m, { role: "toolResult" }> => m.role === "toolResult" && m.toolName === "render_project")
        .at(-1)!;
      admittedError = r.isError;
      admittedText = r.content.flatMap(b => b.type === "text" ? [b.text] : []).join(" ");
      return fauxAssistantMessage("双素材缺帧已在单轮合并核验并受理渲染。");
    },
  ]);

  const reply = await runtime.service.sendMessage(owner, convId, {
    commandId: newAgentId("cmd"),
    text: "对照参考图把素材 A 和素材 B 混剪成片。",
    target: null,
    skillId: null,
    proposalRef: null,
    mode: "new",
    steerRequestId: null,
  });
  const stateStmt = runtime.database.prepare("SELECT state FROM requests WHERE id = ?").pluck();
  const started = performance.now();
  while (["queued", "running"].includes(stateStmt.get(reply.receipt.requestId) as string)) {
    assert.ok(performance.now() - started < 30_000);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(stateStmt.get(reply.receipt.requestId), "completed");
  assert.equal(runsBeforeConfirm, 0, "补帧预览阶段绝不能提前受理渲染");
  const mergedPreview = mergedPreviewBox.current;
  assert.ok(mergedPreview && !mergedPreview.isError);
  assert.equal(mergedPreview.imageCount, 2, "跨修订缺帧应在单轮合并返回两份素材各自真帧");
  assert.ok(mergedPreview.text.includes(clipA.revisionId) && mergedPreview.text.includes(clipB.revisionId), "补读说明应列出全部已补修订");
  assert.equal(admittedError, false, admittedText);
  assert.match(admittedText, /"runId"/);
  assert.equal(runCount(), 1, "单轮合并确认后微调切点应一次受理");
});
