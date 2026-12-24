import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import type { MediaContent } from "../src/shared/agent/generated/contracts.js";
import { getArtifactRow, insertRevision } from "../src/server/agent/artifact-store.js";
import { createAgentRuntime, type AgentRuntime } from "../src/server/agent/assembly.js";
import {
  claimNextRequest,
  emptyReferences,
  finalizeRequestMessages,
  insertMessage,
  insertQueuedRequest,
  markRequestTerminal,
  nextQueueSeq,
  nextSeq,
} from "../src/server/agent/conversation-store.js";
import { createWork } from "../src/server/agent/creative-work.js";
import { startContinuationTurn, type ContinuationDelegationPayload } from "../src/server/agent/director/continuation.js";
import {
  renderStoryboardContactSheets,
  type StoryboardShotItem,
} from "../src/server/agent/director/storyboard-sheet.js";
import { AgentToolError } from "../src/server/agent/errors.js";
import {
  inspectFinalCut,
  mergeDeliveryQcIntoReceipt,
  parseFinishingQcReceipt,
  serializeFinishingQcReceipt,
} from "../src/server/agent/finishing-qc.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import { mixedRenderCatalogEntry } from "../src/server/agent/media-config.js";
import { probeVideoFile } from "../src/server/agent/media-probe.js";
import {
  inspectDecodedFinalCut,
  resolveDeliveryQcConstraints,
  type DeliveryQcConstraints,
  type DeliveryQcTimelineSegment,
} from "../src/server/agent/qc/delivery-qc.js";
import {
  inspectAuthorizedQcArtifactAndRecord,
  recordReceivedQcFrames,
  readAuthorizedQcArtifactFrames,
  resolveAuthorizedQcCandidateVideo,
} from "../src/server/agent/qc/frame-inspection.js";
import { digestOf, newAgentId } from "../src/server/agent/util.js";
import { finalVideoTarget } from "./helpers/creative-work-fixture.js";

const runExec = promisify(execFile);
const defaultSkillsRoot = path.resolve(import.meta.dirname, "../skills");
const FAUX_PROVIDER = "faux-p6-s2";
const FAUX_MODEL = "faux-p6-s2-v1";
const FAUX_ENTRY = {
  binding: {
    providerId: FAUX_PROVIDER,
    modelId: FAUX_MODEL,
    connectionId: "offline-p6-s2",
    configurationRevisionId: "p6-s2-b1-test",
  },
  name: "Faux P6 S2",
  kind: "text" as const,
  features: ["chat", "tools"],
  availability: "configured" as const,
  verificationNote: "离线 P6-S2-B1 故事板与 QC 授权测试",
  isDefault: true,
};

const TWELVE_SHOT_COLORS = [
  { hex: "0xdc2626", rgb: [220, 38, 38] as const },   // #1 红
  { hex: "0x16a34a", rgb: [22, 163, 74] as const },   // #2 绿
  { hex: "0x2563eb", rgb: [37, 99, 235] as const },   // #3 蓝
  { hex: "0xeab308", rgb: [234, 179, 8] as const },   // #4 黄
  { hex: "0x9333ea", rgb: [147, 51, 234] as const },  // #5 紫
  { hex: "0x06b6d4", rgb: [6, 182, 212] as const },   // #6 青
  { hex: "0xea580c", rgb: [234, 88, 12] as const },   // #7 橙
  { hex: "0x14b8a6", rgb: [20, 184, 166] as const },  // #8 碧绿
  { hex: "0xdb2777", rgb: [219, 39, 119] as const },  // #9 玫红
  { hex: "0x4f46e5", rgb: [79, 70, 229] as const },   // #10 靛蓝
  { hex: "0x65a30d", rgb: [101, 163, 13] as const },  // #11 嫩绿
  { hex: "0x0284c7", rgb: [2, 132, 199] as const },   // #12 天蓝
] as const;

/** 合成 12 镜异色+模拟底部字幕条视频（零 drawtext 依赖）。 */
async function makeTwelveShotVideo(outFile: string, size = "640x360"): Promise<Buffer> {
  const args = ["-nostdin", "-y", "-v", "error"];
  for (const seg of TWELVE_SHOT_COLORS) {
    args.push("-f", "lavfi", "-i", `color=c=${seg.hex}:s=${size}:r=24:d=1.00`);
  }
  args.push("-f", "lavfi", "-i", "sine=frequency=440:sample_rate=16000:duration=12.00");
  // 每镜底部绘制白色模拟烧录字幕条（纯 drawbox，不依赖 drawtext/freetype）
  const filters = TWELVE_SHOT_COLORS.map((_, idx) =>
    `[${idx}:v]drawbox=x=120:y=304:w=400:h=34:color=white@0.92:t=fill[v${idx}]`,
  ).join(";");
  const concatInputs = TWELVE_SHOT_COLORS.map((_, idx) => `[v${idx}]`).join("");
  args.push(
    "-filter_complex", `${filters};${concatInputs}concat=n=${TWELVE_SHOT_COLORS.length}:v=1:a=0[v]`,
    "-map", "[v]", "-map", `${TWELVE_SHOT_COLORS.length}:a`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest",
    outFile,
  );
  await runExec("ffmpeg", args);
  return readFile(outFile);
}

/** 解码 JPEG Buffer 为原始 rgb24 以像素级验证尺寸、左上角纯白点阵角标与中心镜头色彩。 */
async function decodeJpegToRgb24(jpegBytes: Buffer): Promise<{ width: number; height: number; rgb: Buffer }> {
  const probe = await new Promise<{ width: number; height: number }>((resolve, reject) => {
    const child = spawn("ffprobe", [
      "-v", "error", "-select_streams", "v:0",
      "-show_entries", "stream=width,height", "-of", "json",
      "-i", "pipe:0",
    ], { stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    child.stdout.on("data", c => chunks.push(Buffer.from(c)));
    child.once("error", reject);
    child.once("close", code => {
      if (code !== 0) return reject(new Error(`ffprobe jpeg failed: ${code}`));
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { streams: Array<{ width: number; height: number }> };
      resolve({ width: parsed.streams[0]!.width, height: parsed.streams[0]!.height });
    });
    child.stdin.end(jpegBytes);
  });

  const rgb = await new Promise<Buffer>((resolve, reject) => {
    const child = spawn("ffmpeg", [
      "-nostdin", "-v", "error", "-f", "mjpeg", "-i", "pipe:0",
      "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
    ], { stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    child.stdout.on("data", c => chunks.push(Buffer.from(c)));
    child.once("error", reject);
    child.once("close", code => {
      if (code !== 0) return reject(new Error(`ffmpeg decode jpeg failed: ${code}`));
      resolve(Buffer.concat(chunks));
    });
    child.stdin.end(jpegBytes);
  });
  return { width: probe.width, height: probe.height, rgb };
}

/** 合成跨源两镜连续性测试片：similar=true 时两段主画面高度相似仅底部 20% 字幕色块截然不同；similar=false 时两段构图与色彩截然不同。 */
async function makeCrossSourceCutVideo(outFile: string, similarMiddle: boolean): Promise<Buffer> {
  if (similarMiddle) {
    // 0..3s 与 3..6s 具备相同中段纹理构图（带轻微水平偏移/亮度微差模拟同机位跨源近似景别），
    // 但底部 20%（y=292..354）从纯白高对比字幕块切换为纯黑+高亮黄字幕块，验证相似度检测剥离底部字幕带。
    const seg0 = "[0:v]drawbox=x=80:y=95:w=180:h=140:color=0x2563eb:t=fill,drawbox=x=340:y=110:w=210:h=120:color=0xeab308:t=fill,drawbox=x=40:y=294:w=560:h=58:color=white:t=fill[v0]";
    const seg1 = "[1:v]drawbox=x=86:y=97:w=180:h=140:color=0x2a69f0:t=fill,drawbox=x=344:y=112:w=210:h=120:color=0xebb510:t=fill,drawbox=x=40:y=294:w=560:h=58:color=0x101010:t=fill,drawbox=x=180:y=308:w=280:h=30:color=0x00ff66:t=fill[v1]";
    await runExec("ffmpeg", [
      "-nostdin", "-y", "-v", "error",
      "-f", "lavfi", "-i", "color=c=0x1e293b:s=640x360:r=24:d=3.00",
      "-f", "lavfi", "-i", "color=c=0x222d40:s=640x360:r=24:d=3.00",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=6.00",
      "-filter_complex", `${seg0};${seg1};[v0][v1]concat=n=2:v=1:a=0[v]`,
      "-map", "[v]", "-map", "2:a",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-ar", "48000", "-ac", "2", "-movflags", "+faststart", "-shortest",
      outFile,
    ]);
    return readFile(outFile);
  }
  // 正常跨源镜头切换：第 1 镜深蓝左重心构图 -> 第 2 镜暖橙右重心高对比构图
  const seg0 = "[0:v]drawbox=x=40:y=80:w=220:h=190:color=0x1d4ed8:t=fill,drawbox=x=300:y=150:w=100:h=80:color=0x93c5fd:t=fill[v0]";
  const seg1 = "[1:v]drawbox=x=360:y=70:w=240:h=210:color=0xdc2626:t=fill,drawbox=x=60:y=120:w=180:h=110:color=0xfde047:t=fill[v1]";
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", "color=c=0x0f172a:s=640x360:r=24:d=3.00",
    "-f", "lavfi", "-i", "color=c=0xfff7ed:s=640x360:r=24:d=3.00",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=6.00",
    "-filter_complex", `${seg0};${seg1};[v0][v1]concat=n=2:v=1:a=0[v]`,
    "-map", "[v]", "-map", "2:a",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-movflags", "+faststart", "-shortest",
    outFile,
  ]);
  return readFile(outFile);
}

async function makeSimplePng(outFile: string): Promise<Buffer> {
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", "color=c=0x22c55e:s=320x180:r=1:d=1",
    "-frames:v", "1", outFile,
  ]);
  return readFile(outFile);
}

async function createTestRuntime(dir: string, now: string): Promise<AgentRuntime> {
  return createAgentRuntime({
    dataDir: path.join(dir, "data"),
    skillsRoot: defaultSkillsRoot,
    host: { faux: { provider: FAUX_PROVIDER, modelIds: [FAUX_MODEL] } },
    models: [FAUX_ENTRY],
    defaultModelId: FAUX_MODEL,
    clock: () => now,
    media: {
      autoStart: false,
      factory: (db, blobs) => ({
        port: new LocalRenderPort(db, blobs, () => now, { workRoot: path.join(dir, "work") }),
        catalog: () => ({ "render:mixed_concat": mixedRenderCatalogEntry() }),
        models: () => [],
      }),
    },
  });
}

test("S25-P6-S2-B1 [1/3]: 零 drawtext/零外部字体 3x3 故事板联系表覆盖 12 镜并校验角标像素、色彩、自动硬切及 >27 镜均匀抽样", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "p6-s2-storyboard-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const videoPath = path.join(dir, "twelve-shots.mp4");
  await makeTwelveShotVideo(videoPath);
  const facts = await probeVideoFile(videoPath);

  // (A) 缺省 shots：内部自动硬切检测 12 镜 -> 2 页 3x3 JPEG，宽 <= 1280，像素级校验角标纯白点阵与真实镜头色
  const autoRes = await renderStoryboardContactSheets({
    videoPath,
    videoDurationMs: facts.videoDurationMs,
  });
  assert.equal(autoRes.totalShotCount, 12, `应自动识别 12 镜，实际 ${autoRes.totalShotCount}`);
  assert.equal(autoRes.coveredShotCount, 12);
  assert.equal(autoRes.pages.length, 2, "12 镜应恰好输出 2 页 3x3 网格");
  assert.equal(autoRes.pages[0]!.coveredShots.length, 9);
  assert.equal(autoRes.pages[1]!.coveredShots.length, 3);
  assert.ok(autoRes.summaryText.includes("共 12 镜"));

  for (let p = 0; p < autoRes.pages.length; p++) {
    const page = autoRes.pages[p]!;
    assert.equal(page.pageIndex, p + 1);
    assert.equal(page.totalPages, 2);
    assert.equal(page.mimeType, "image/jpeg");
    assert.ok(page.width <= 1280, `故事板页宽必须 <= 1280，实际 ${page.width}`);
    assert.equal(page.bytes[0], 0xff);
    assert.equal(page.bytes[1], 0xd8);

    const decoded = await decodeJpegToRgb24(page.bytes);
    assert.equal(decoded.width, page.width);
    assert.equal(decoded.height, page.height);

    // 校验第 1 页第 1 格左上角角标带内存在高对比纯白点阵像素，且格中心像素色彩接近第 1 镜真实红色 (220,38,38)
    if (p === 0) {
      let brightBadgePixels = 0;
      for (let y = 4; y < 20; y++) {
        for (let x = 6; x < 140; x++) {
          const off = (y * decoded.width + x) * 3;
          const r = decoded.rgb[off]!;
          const g = decoded.rgb[off + 1]!;
          const b = decoded.rgb[off + 2]!;
          if (r >= 220 && g >= 220 && b >= 220) brightBadgePixels += 1;
        }
      }
      assert.ok(brightBadgePixels >= 40, `左上角点阵角标应包含高对比纯白像素，实际仅 ${brightBadgePixels}`);

      // 第 1 格中心 (212, 120) 应为红色；第 2 格中心 (638, 120) 应为绿色；第 3 格中心 (1064, 120) 应为蓝色
      const tileW = Math.floor((page.width - 4) / 3);
      const tileH = Math.floor((page.height - 4) / 3);
      const sampleCenter = (col: number, row: number) => {
        const cx = col * (tileW + 2) + Math.floor(tileW / 2);
        const cy = row * (tileH + 2) + Math.floor(tileH / 2);
        const off = (cy * decoded.width + cx) * 3;
        return [decoded.rgb[off]!, decoded.rgb[off + 1]!, decoded.rgb[off + 2]!] as const;
      };
      const [r1, g1, b1] = sampleCenter(0, 0);
      assert.ok(r1 > 170 && g1 < 90 && b1 < 90, `第 1 镜应为红色，实测 RGB(${r1},${g1},${b1})`);
      const [r2, g2, b2] = sampleCenter(1, 0);
      assert.ok(g2 > 130 && r2 < 90 && b2 < 110, `第 2 镜应为绿色，实测 RGB(${r2},${g2},${b2})`);
      const [r3, g3, b3] = sampleCenter(2, 0);
      assert.ok(b3 > 180 && r3 < 90 && g3 < 130, `第 3 镜应为蓝色，实测 RGB(${r3},${g3},${b3})`);
    }
  }

  // (B) 超过 27 镜（32 镜显式列表，含越界 sampleTimeMs 需自动规范化避开切点）-> 自动均匀抽样 27 镜、3 页、必含 #1 与 #32
  const shots32: StoryboardShotItem[] = Array.from({ length: 32 }, (_, idx) => {
    const startMs = Math.round((idx * facts.videoDurationMs) / 32);
    const endMs = Math.round(((idx + 1) * facts.videoDurationMs) / 32);
    return {
      shotIndex: idx + 1,
      outputStartMs: startMs,
      outputEndMs: endMs,
      sampleTimeMs: idx === 0 ? startMs : (idx === 31 ? endMs + 999 : Math.round((startMs + endMs) / 2)),
      slotLabel: `S${(idx % 4) + 1}`,
    };
  });
  const sampledRes = await renderStoryboardContactSheets({
    videoPath,
    videoDurationMs: facts.videoDurationMs,
    shots: shots32,
  });
  assert.equal(sampledRes.totalShotCount, 32);
  assert.equal(sampledRes.coveredShotCount, 27);
  assert.equal(sampledRes.pages.length, 3);
  assert.equal(sampledRes.pages[0]!.coveredShots[0]!.shotIndex, 1, "均匀抽样必含首镜 #1");
  assert.equal(sampledRes.pages[2]!.coveredShots.at(-1)!.shotIndex, 32, "均匀抽样必含尾镜 #32");
  assert.ok(sampledRes.summaryText.includes("共 32 镜，故事板均匀覆盖 27 镜"), `summaryText 应注明均匀抽样，实际: ${sampledRes.summaryText}`);
  // 校验首镜 (>260ms) sampleTimeMs 避开 0ms 硬切边界且尾镜 < videoDurationMs
  const firstCovered = sampledRes.pages[0]!.coveredShots[0]!;
  assert.ok(firstCovered.sampleTimeMs >= firstCovered.outputStartMs + 120);
  const lastCovered = sampledRes.pages[2]!.coveredShots.at(-1)!;
  assert.ok(lastCovered.sampleTimeMs < facts.videoDurationMs);
});

test("S25-P6-S2-B1 [2/3]: delivery-qc 跨源切点视觉连续性复核提醒（忽略底部字幕差异检出同景别近似，正常异镜切换 0 误报）", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "p6-s2-cross-cut-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const similarPath = path.join(dir, "cross-similar.mp4");
  const distinctPath = path.join(dir, "cross-distinct.mp4");
  await Promise.all([
    makeCrossSourceCutVideo(similarPath, true),
    makeCrossSourceCutVideo(distinctPath, false),
  ]);
  const [simFacts, distFacts] = await Promise.all([
    probeVideoFile(similarPath),
    probeVideoFile(distinctPath),
  ]);

  const crossSourceTimeline: DeliveryQcTimelineSegment[] = [
    {
      shotIndex: 1, segmentId: "seg-1", kind: "video",
      timelineStartMs: 0, timelineEndMs: 3000, durationMs: 3000,
      inputSlot: 0, sourceStartMs: 0, sourceBlobDigest: "blob-source-a",
      originalGain: 1, sourceHasAudio: true,
    },
    {
      shotIndex: 2, segmentId: "seg-2", kind: "video",
      timelineStartMs: 3000, timelineEndMs: 6000, durationMs: 3000,
      inputSlot: 1, sourceStartMs: 0, sourceBlobDigest: "blob-source-b",
      originalGain: 1, sourceHasAudio: true,
    },
  ];
  const baseConstraints: DeliveryQcConstraints = {
    visualFramesAllowed: true,
    transcriptAllowed: false,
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
    reason: "测试跨源连续性检测",
  };

  // (A) 正例：两段来自不同源素材且底部字幕条色块截然不同，但中间 60% 主画面构图高度近似 -> 发出 warning jump_cut 并纳入 suggestedInspectTimesMs
  const simReport = await inspectDecodedFinalCut({
    filePath: similarPath,
    runId: "run-cross-sim",
    facts: simFacts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments: crossSourceTimeline,
    constraints: baseConstraints,
  });
  const simJump = simReport.defects.find(
    d => d.code === "jump_cut" && d.evidence.startsWith("cross_source_visual_similarity:ncc="),
  );
  assert.ok(simJump, `应检出 cross_source_visual_similarity jump_cut 提醒，实际 defects=${JSON.stringify(simReport.defects)}`);
  assert.equal(simJump.severity, "warning", "跨源近似切点严禁标 blocking 强迫误改合理镜头");
  assert.equal(simJump.confidence, "medium");
  assert.equal(simJump.fixability, "free_patch");
  assert.ok(simJump.evidence.includes(",diff="), `evidence 应含 ncc 与 diff，实际: ${simJump.evidence}`);
  assert.ok(
    simReport.suggestedInspectTimesMs.includes(3000),
    `cutMs(3000) 必须纳入 suggestedInspectTimesMs，实际 ${JSON.stringify(simReport.suggestedInspectTimesMs)}`,
  );
  assert.equal(simReport.defectSignature, "", "跨源视觉相似度提醒不应进入同因阻断指纹");

  // 合并进 finishing_qc 回执仍通过 isValidTrustedFinishingQcReceipt 校验且 ok=true（仅 warning，非 blocking）
  const baseTech = await inspectFinalCut(similarPath, {
    width: 640, height: 360, fps: 24, expectedDurationMs: 6000, expectAudio: true, expectAudibleAudio: true,
  });
  const baseParsed = parseFinishingQcReceipt(serializeFinishingQcReceipt(baseTech))!;
  const merged = parseFinishingQcReceipt(mergeDeliveryQcIntoReceipt(baseParsed, simReport));
  assert.ok(merged && merged.ok === true, "合并跨源相似度 warning 后 finishing_qc 回执必须依然合法且 ok=true");

  // (B) 反例：跨源两镜构图与色彩显著不同 -> 0 误报
  const distReport = await inspectDecodedFinalCut({
    filePath: distinctPath,
    runId: "run-cross-dist",
    facts: distFacts,
    blackIntervals: [],
    silenceIntervals: [],
    allSilent: false,
    expectAudio: true,
    expectAudibleAudio: true,
    timelineSegments: crossSourceTimeline,
    constraints: baseConstraints,
  });
  const distJumps = distReport.defects.filter(d => d.code === "jump_cut");
  assert.equal(distJumps.length, 0, `正常跨源异镜切换应 0 误报，实际 ${JSON.stringify(distJumps)}`);
});

test("S25-P6-S2-B1 [3/3]: delivery_qc 精确只读放行同成片构件历史成片 v1/v2、拒绝 rawOut/失败版/非 run 版，及 viewMode=storyboard 安全隔离", async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "p6-s2-qc-auth-"));
  const now = "2026-12-23T19:55:00.000Z";
  const clock = () => now;
  const runtime = await createTestRuntime(dir, now);
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const owner = "owner_qc_p6";
  const conv = runtime.service.createConversation(owner, { commandId: newAgentId("cmd"), title: "P6-S2 QC 权限核验" }).conversation;
  const work = createWork(db, now, { ownerId: owner, conversationId: conv.id }, "测试作品A");
  const otherWork = createWork(db, now, { ownerId: owner, conversationId: conv.id }, "测试作品B");

  const videoPath = path.join(dir, "cut-6s.mp4");
  const pngPath = path.join(dir, "ref.png");
  const [videoBytes, pngBytes] = await Promise.all([
    makeCrossSourceCutVideo(videoPath, false),
    makeSimplePng(pngPath),
  ]);
  const videoBlob = blobs.persist(owner, conv.id, videoBytes, "video/mp4", 6000);
  const pngBlob = blobs.persist(owner, conv.id, pngBytes, "image/png", null);

  // 辅助函数：构造消息、请求、快照、运行、操作及修订
  const seedMsgAndReq = (text: string, role: "user" | "system_notice") => {
    const reqId = newAgentId("req");
    const msgId = newAgentId("msg");
    const seq = nextSeq(db, "messages", conv.id);
    insertMessage(db, now, {
      id: msgId, ownerId: owner, conversationId: conv.id, requestId: reqId,
      role, kind: role === "user" ? "chat" : "notice", state: "queued", text,
      references: emptyReferences(), target: null, mediaOutboundPolicy: "allow_bound_model", createdSeq: seq,
    });
    insertQueuedRequest(db, now, {
      id: reqId, ownerId: owner, conversationId: conv.id, commandId: newAgentId("cmd"),
      messageId: msgId, text, target: null, skillId: null, modelId: null,
      mediaOutboundPolicy: "allow_bound_model", queueSeq: nextQueueSeq(db, conv.id),
    });
    return { reqId, msgId, seq };
  };

  const createArt = (workId: string, title: string, kind: "video" | "image") => {
    const artId = newAgentId("art");
    db.prepare(
      `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?)`,
    ).run(artId, conv.id, owner, title, kind, workId, nextSeq(db, "artifacts", conv.id), now, now);
    return artId;
  };

  const addVideoRev = (artId: string, runId: string | null, summary: string, originKind: "production_output" | "user_upload" = "production_output") => {
    const art = getArtifactRow(db, owner, artId)!;
    const content: MediaContent = {
      format: "media",
      blobId: videoBlob.id,
      mimeType: "video/mp4",
      durationMs: 6000,
    };
    const rev = insertRevision(db, now, art, null, { title: summary, kind: "video", content }, runId, originKind);
    db.prepare("INSERT OR IGNORE INTO revision_blob_links(revision_id, blob_id) VALUES (?, ?)").run(rev.id, videoBlob.id);
    return rev;
  };

  let runSeq = 0;
  const seedLocalRenderRun = (opts: {
    workId: string;
    state: "succeeded" | "failed";
    remixOfRunId?: string | null;
    outputRevId: string;
    opKind?: "render" | "video";
  }) => {
    const runId = newAgentId("run");
    const snapId = newAgentId("snap");
    const opSpec = opts.opKind === "video"
      ? {
          operationId: "gen-op",
          outputSlot: "video",
          kind: "video",
          target: finalVideoTarget("上游原片"),
          inputs: [{ kind: "text", text: "生成镜头" }],
          parameters: { durationSeconds: 6, aspectRatio: "16:9", resolution: "720p" },
        }
      : {
          operationId: "mix-op",
          outputSlot: "video",
          kind: "render",
          target: finalVideoTarget("成片"),
          inputs: [
            { kind: "blob", blobId: videoBlob.id },
            { kind: "blob", blobId: videoBlob.id },
          ],
          parameters: {
            assembly: "mixed_concat",
            format: "mp4",
            width: 640,
            height: 360,
            fps: 24,
            segments: [
              { kind: "video", inputSlot: 0, startMs: 0, durationMs: 3000, originalGain: 1 },
              { kind: "video", inputSlot: 1, startMs: 0, durationMs: 3000, originalGain: 1 },
            ],
          },
        };
    const snapSpec = {
      type: "local_creation",
      workId: opts.workId,
      title: "本地混剪",
      purpose: "draft",
      operations: [opSpec],
      finalOutput: { operationId: opSpec.operationId, outputSlot: "video" },
    };
    const snapJson = JSON.stringify(snapSpec);
    db.prepare("INSERT INTO production_snapshots(id, spec_json, digest, created_at) VALUES (?, ?, ?, ?)")
      .run(snapId, snapJson, digestOf(snapJson), now);
    db.prepare(
      `INSERT INTO production_runs(id, owner_id, conversation_id, work_id, snapshot_id, proposal_id, source_request_id, title, frozen_target_json, remix_of_run_id, state, revision, created_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, NULL, ?, ?, 1, ?, ?, ?)`,
    ).run(
      runId, owner, conv.id, opts.workId, snapId, "本地混剪",
      opts.remixOfRunId ?? null, opts.state, ++runSeq, now, now,
    );
    db.prepare(
      `INSERT INTO production_operations(run_id, id, spec_json, state, output_blob_id, output_revision_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(runId, opSpec.operationId, JSON.stringify(opSpec), opts.state, videoBlob.id, opts.outputRevId);
    // 关联 revision.run_id 到刚创建的 runId
    db.prepare("UPDATE artifact_revisions SET run_id = ? WHERE id = ?").run(runId, opts.outputRevId);
    return runId;
  };

  // 1) 创建上游原片 rawOut（不同 artifactId）、参考图 refImg、以及成片构件 cutArt（含 v1 祖先 / v2 历史 / v3 当前 / vFailed / vUpload）
  const rawArtId = createArt(work.id, "上游原片", "video");
  const rawRev = addVideoRev(rawArtId, null, "上游原片 v1");
  const rawRunId = seedLocalRenderRun({ workId: work.id, state: "succeeded", outputRevId: rawRev.id, opKind: "video" });

  const refArtId = createArt(work.id, "角色参考图", "image");
  const refArtRow = getArtifactRow(db, owner, refArtId)!;
  const refRev = insertRevision(
    db, now, refArtRow, null,
    { title: "参考图", kind: "image", content: { format: "media", blobId: pngBlob.id, mimeType: "image/png", durationMs: null } },
    null, "user_upload",
  );
  db.prepare("INSERT OR IGNORE INTO revision_blob_links(revision_id, blob_id) VALUES (?, ?)").run(refRev.id, pngBlob.id);

  const cutArtId = createArt(work.id, "最终成片", "video");
  const v1Rev = addVideoRev(cutArtId, null, "成片 v1（较早祖先版，不在 qc.runHistory 中）");
  const runV1 = seedLocalRenderRun({ workId: work.id, state: "succeeded", outputRevId: v1Rev.id });
  const vFailedRev = addVideoRev(cutArtId, null, "成片失败版");
  seedLocalRenderRun({ workId: work.id, state: "failed", remixOfRunId: runV1, outputRevId: vFailedRev.id });
  const vUploadRev = addVideoRev(cutArtId, null, "无 run_id 手动上传修订", "user_upload");
  const v2Rev = addVideoRev(cutArtId, null, "成片 v2（qc.runHistory 中）");
  const runV2 = seedLocalRenderRun({ workId: work.id, state: "succeeded", remixOfRunId: runV1, outputRevId: v2Rev.id });
  const v3Rev = addVideoRev(cutArtId, null, "成片 v3（当前待复校 head）");
  const runV3 = seedLocalRenderRun({ workId: work.id, state: "succeeded", remixOfRunId: runV2, outputRevId: v3Rev.id });

  // 另一个作品的成片（跨作品绝不可访问）
  const otherCutArtId = createArt(otherWork.id, "作品B成片", "video");
  const otherCutRev = addVideoRev(otherCutArtId, null, "作品B成片 v1");
  seedLocalRenderRun({ workId: otherWork.id, state: "succeeded", outputRevId: otherCutRev.id });

  // 创建提案（供 director_continuations 外键引用）与活跃 delivery_qc continuation
  const propId = newAgentId("prop");
  db.prepare(
    `INSERT INTO proposals(id, conversation_id, owner_id, digest, spec_json, state, price_disclosure, expires_at, created_seq, created_at, updated_at)
     VALUES (?, ?, ?, 'prop-dig', '{}', 'accepted', '0元', ?, ?, ?, ?)`,
  ).run(propId, conv.id, owner, "2027-01-01T00:00:00.000Z", nextSeq(db, "proposals", conv.id), now, now);

  const sourceText = "请剪辑成片并做好交付前视觉质检";
  const srcTurn = seedMsgAndReq(sourceText, "user");
  const source = claimNextRequest(db, now, conv.id);
  assert.ok(source);
  assert.equal(source.row.id, srcTurn.reqId);
  markRequestTerminal(db, now, source.row, "completed");
  finalizeRequestMessages(db, now, source.row, "completed");
  const qcTurn = seedMsgAndReq("自动交付前 QC 回合", "system_notice");
  const contId = newAgentId("cont");
  // 两版复用同一文件，终剪报告和产物收据分别绑定各自的运行。
  const facts = await probeVideoFile(videoPath);
  const tech = await inspectFinalCut(videoPath, {
    width: 640, height: 360, fps: 24, expectedDurationMs: 6000, expectAudio: true, expectAudibleAudio: true,
  });
  const constraints = resolveDeliveryQcConstraints(db, {
    ownerId: owner, conversationId: conv.id, workId: work.id,
  }, sourceText, { requestId: srcTurn.reqId, actionSourceMessageId: srcTurn.msgId });
  const inspectVersion = async (runId: string) => {
    const report = await inspectDecodedFinalCut({
      filePath: videoPath, runId, facts, constraints,
      blackIntervals: [], silenceIntervals: [], allSilent: false, expectAudio: true,
    });
    const detail = mergeDeliveryQcIntoReceipt(parseFinishingQcReceipt(serializeFinishingQcReceipt(tech))!, report);
    const attemptId = newAgentId("att");
    db.prepare(`INSERT INTO production_attempts(id, run_id, operation_id, ordinal, request_identity, phase, state, reserve_minor)
                VALUES (?, ?, 'mix-op', 1, ?, 'observed', 'succeeded', 0)`).run(attemptId, runId, attemptId);
    db.prepare(`INSERT INTO production_attempt_outputs(attempt_id, blob_id, digest, exit_code, exit_kind, detail, created_at, updated_at)
                VALUES (?, ?, ?, 0, 'completed', ?, ?, ?)`).run(attemptId, videoBlob.id, videoBlob.digest, detail, now, now);
    return report;
  };
  await inspectVersion(runV2);
  const delegation: ContinuationDelegationPayload = {
    originalText: sourceText,
    targetDurationSeconds: 6,
    proposalTitle: "测试提案",
    proposalPurpose: "draft",
    sources: [],
    allowedRevisionIds: [rawRev.id, refRev.id],
    allowedBlobIds: [videoBlob.id, pngBlob.id],
    deliveryQc: {
      active: true,
      phase: "reviewing",
      mode: "visual_review",
      round: 2,
      currentRunId: runV3,
      latestReport: await inspectVersion(runV3),
      currentArtifactId: cutArtId,
      currentRevisionId: v3Rev.id,
      currentRevisionNumber: v3Rev.revision_number,
      lastUsableVersion: {
        runId: runV2, artifactId: cutArtId, revisionId: v2Rev.id, revisionNumber: v2Rev.revision_number,
        defectSignature: "", actionableCount: 0, blockingCount: 0, usable: true, checkedAt: now,
      },
      runHistory: [
        {
          runId: runV2, artifactId: cutArtId, revisionId: v2Rev.id, revisionNumber: v2Rev.revision_number,
          defectSignature: "", actionableCount: 0, blockingCount: 0, usable: true, checkedAt: now,
        },
        {
          runId: runV3, artifactId: cutArtId, revisionId: v3Rev.id, revisionNumber: v3Rev.revision_number,
          defectSignature: "", actionableCount: 0, blockingCount: 0, usable: true, checkedAt: now,
        },
      ],
      checkedRunIds: [runV2, runV3],
      seenDefectSignatures: [],
      attemptedPatchFingerprints: [],
    },
  };
  db.prepare(
    `INSERT INTO director_continuations(id, owner_id, conversation_id, work_id, source_request_id, source_message_id, source_message_seq, proposal_id, run_id, continuation_request_id, delivery_run_id, state, attempt_count, max_attempts, delegation_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'enqueued', 1, 3, ?, ?, ?)`,
  ).run(
    contId, owner, conv.id, work.id, srcTurn.reqId, srcTurn.msgId, srcTurn.seq,
    propId, rawRunId, qcTurn.reqId, runV3, JSON.stringify(delegation), now, now,
  );

  const readQcState = () => (
    JSON.parse((db.prepare("SELECT delegation_json FROM director_continuations WHERE id=?").get(contId) as { delegation_json: string }).delegation_json) as ContinuationDelegationPayload
  ).deliveryQc!;

  const receive = (timeMs: number, revisionId = v3Rev.id) =>
    recordReceivedQcFrames(db, now, qcTurn.reqId, [{ revisionId, timeMs }]);
  receive(1000);
  assert.equal(readQcState().inspectedFrameTimesByRun, undefined);
  assert.equal(claimNextRequest(db, now, conv.id)?.row.id, qcTurn.reqId);
  assert.equal(startContinuationTurn(db, now, qcTurn.reqId)?.state, "running");

  // (1) resolveAuthorizedQcCandidateVideo 对同成片构件历史修订 v1/v2 必须返回 null（不提前误抛，交由 inspectAuthorizedQcArtifactAndRecord 处理）
  assert.equal(
    resolveAuthorizedQcCandidateVideo({ db, requestId: qcTurn.reqId, artifactId: cutArtId, revisionId: v1Rev.id, frameTimesMs: [1000] }),
    null,
  );

  // (2) 读取祖先父成片 v1（经 remix_of_run_id 追溯）与历史成片 v2（在 qc.runHistory 中）：frames 与 storyboard 均放行，且绝不污染 runV3 的 inspectedFrameTimesByRun
  const v1Frames = await inspectAuthorizedQcArtifactAndRecord({
    db, blobs, clock, requestId: qcTurn.reqId, artifactId: cutArtId, revisionId: v1Rev.id, frameTimesMs: [1500],
  });
  assert.ok(v1Frames && v1Frames.framesSent);
  assert.deepEqual(v1Frames.inspectedTimesMs, [1500]);
  assert.ok(v1Frames.content.some(b => b.type === "image"));

  const v1Storyboard = await inspectAuthorizedQcArtifactAndRecord({
    db, blobs, clock, requestId: qcTurn.reqId, artifactId: cutArtId, revisionId: v1Rev.id, viewMode: "storyboard",
  });
  assert.ok(v1Storyboard && v1Storyboard.framesSent);
  assert.deepEqual(v1Storyboard.inspectedTimesMs, [], "storyboard 绝不登记 inspectedTimesMs");
  assert.ok(v1Storyboard.content.some(b => b.type === "image"));

  const v2Frames = await inspectAuthorizedQcArtifactAndRecord({
    db, blobs, clock, requestId: qcTurn.reqId, artifactId: cutArtId, revisionId: v2Rev.id, frameTimesMs: [2000],
  });
  assert.ok(v2Frames && v2Frames.framesSent);
  assert.equal(readQcState().inspectedFrameTimesByRun?.[runV3], undefined, "读取历史父成片 v1/v2 绝不得污染 currentRunId 的已看帧记录");

  // (3) 当前成片 v3 调用 viewMode="storyboard"：正常产出故事板网格图，但 inspectedTimesMs=[] 且绝不冒充 1280px 逐帧回执写入 inspectedFrameTimesByRun
  const v3Storyboard = await inspectAuthorizedQcArtifactAndRecord({
    db, blobs, clock, requestId: qcTurn.reqId, artifactId: cutArtId, revisionId: v3Rev.id, viewMode: "storyboard",
  });
  assert.ok(v3Storyboard && v3Storyboard.framesSent && v3Storyboard.privateEditMedia);
  assert.deepEqual(v3Storyboard.inspectedTimesMs, []);
  assert.ok(v3Storyboard.content.some(b => b.type === "image"));
  assert.equal(readQcState().inspectedFrameTimesByRun?.[runV3], undefined, "storyboard 缩略图绝不得冒充 currentRunId 的逐帧/口型真帧回执");

  // (4) 上游原片 rawOut（不同 artifactId）、失败版 vFailed、无 run_id 上传版 vUpload、跨作品成片一律继续拦截
  await assert.rejects(
    () => inspectAuthorizedQcArtifactAndRecord({
      db, blobs, clock, requestId: qcTurn.reqId, artifactId: rawArtId, revisionId: rawRev.id, frameTimesMs: [1000],
    }),
    (err: unknown) => err instanceof AgentToolError && err.code === "AUTHORIZATION_REQUIRED" && /确切成片修订/.test(err.message),
    "上游原片 rawOut 必须继续抛 AUTHORIZATION_REQUIRED",
  );
  await assert.rejects(
    () => inspectAuthorizedQcArtifactAndRecord({
      db, blobs, clock, requestId: qcTurn.reqId, artifactId: rawArtId, revisionId: rawRev.id, viewMode: "storyboard",
    }),
    (err: unknown) => err instanceof AgentToolError && err.code === "AUTHORIZATION_REQUIRED",
  );
  await assert.rejects(
    () => inspectAuthorizedQcArtifactAndRecord({
      db, blobs, clock, requestId: qcTurn.reqId, artifactId: cutArtId, revisionId: vFailedRev.id, frameTimesMs: [1000],
    }),
    (err: unknown) => err instanceof AgentToolError && err.code === "AUTHORIZATION_REQUIRED",
    "失败运行的成片修订绝不可放行",
  );
  await assert.rejects(
    () => inspectAuthorizedQcArtifactAndRecord({
      db, blobs, clock, requestId: qcTurn.reqId, artifactId: cutArtId, revisionId: vUploadRev.id, frameTimesMs: [1000],
    }),
    (err: unknown) => err instanceof AgentToolError && err.code === "AUTHORIZATION_REQUIRED",
    "无 run_id 的修订绝不可放行",
  );
  await assert.rejects(
    () => inspectAuthorizedQcArtifactAndRecord({
      db, blobs, clock, requestId: qcTurn.reqId, artifactId: otherCutArtId, revisionId: otherCutRev.id, frameTimesMs: [1000],
    }),
    (err: unknown) => err instanceof AgentToolError && (err.code === "TARGET_SCOPE_MISMATCH" || err.code === "AUTHORIZATION_REQUIRED"),
    "跨作品成片绝不可放行",
  );

  // (5) 对图片传 viewMode="storyboard" 必须抛 INVALID_INPUT
  await assert.rejects(
    () => inspectAuthorizedQcArtifactAndRecord({
      db, blobs, clock, requestId: qcTurn.reqId, artifactId: refArtId, revisionId: refRev.id, viewMode: "storyboard",
    }),
    (err: unknown) => err instanceof AgentToolError && err.code === "INVALID_INPUT",
  );

  assert.deepEqual(v1Frames.preparedFrameTimesMs, [1500]);
  assert.deepEqual(v2Frames.preparedFrameTimesMs, [2000]);
  assert.equal(v1Storyboard.preparedFrameTimesMs, undefined);
  assert.equal(v3Storyboard?.preparedFrameTimesMs, undefined);
  const prepare = (timeMs: number) => inspectAuthorizedQcArtifactAndRecord({
    db, blobs, clock, requestId: qcTurn.reqId, artifactId: cutArtId, revisionId: v3Rev.id, frameTimesMs: [timeMs],
  });
  const pair = await Promise.all([1500, 2500].map(prepare));
  assert.deepEqual(pair.map(r => r?.preparedFrameTimesMs), [[1500], [2500]]);
  assert.equal(readQcState().inspectedFrameTimesByRun?.[runV3], undefined);
  db.prepare("UPDATE requests SET stop_requested=1 WHERE id=?").run(qcTurn.reqId);
  receive(1000);
  db.prepare("UPDATE requests SET stop_requested=0 WHERE id=?").run(qcTurn.reqId);
  receive(1500, v1Rev.id); // 可只读对照，但缺少匹配收据。
  receive(1500, vFailedRev.id);
  receive(1500, rawRev.id);
  receive(7000);
  assert.equal(readQcState().inspectedFrameTimesByRun, undefined);
  receive(2000, v2Rev.id);
  assert.deepEqual(readQcState().inspectedFrameTimesByRun, { [runV2]: [2000] });
  assert.equal(readQcState().latestReport?.verificationBoundary.framesSentToModel, false);
  assert.equal(readQcState().inspectedFrameTimesByRun?.[runV3], undefined);
  receive(2500);
  receive(1500);
  receive(2500);
  assert.deepEqual(readQcState().inspectedFrameTimesByRun, { [runV2]: [2000], [runV3]: [1500, 2500] });
  assert.deepEqual(readQcState().latestReport?.verificationBoundary.inspectedFrameTimesMs, [1500, 2500]);

  const sameTime = await prepare(2000);
  assert.deepEqual(sameTime?.preparedFrameTimesMs, [2000]);
  recordReceivedQcFrames(db, now, qcTurn.reqId, [
    { revisionId: v2Rev.id, timeMs: 2000 }, { revisionId: v3Rev.id, timeMs: 2000 },
  ]);
  const received = { [runV2]: [2000], [runV3]: [1500, 2000, 2500] };
  assert.deepEqual(readQcState().inspectedFrameTimesByRun, received);

  // (6) local_only 下 viewMode="storyboard" 必须 0 图像块、framesSent=false，仅返回镜头数量与时间轴纯文本摘要
  db.prepare("UPDATE conversations SET media_outbound_policy = 'local_only' WHERE id = ?").run(conv.id);
  receive(3000);
  receive(3000, v2Rev.id);
  assert.deepEqual(readQcState().inspectedFrameTimesByRun, received);
  const localSb = await inspectAuthorizedQcArtifactAndRecord({
    db, blobs, clock, requestId: qcTurn.reqId, artifactId: cutArtId, revisionId: v3Rev.id, viewMode: "storyboard",
  });
  assert.ok(localSb);
  assert.equal(localSb.framesSent, false);
  assert.equal(localSb.privateEditMedia, false);
  assert.deepEqual(localSb.inspectedTimesMs, []);
  assert.equal(localSb.content.some(b => b.type === "image"), false, "local_only 下 storyboard 必须 0 图像块");
  const localText = JSON.parse((localSb.content[0] as { type: "text"; text: string }).text) as {
    viewMode: string;
    framesSentToModel: boolean;
    shotCount: number;
    timelineSummary: unknown[];
  };
  assert.equal(localText.viewMode, "storyboard");
  assert.equal(localText.framesSentToModel, false);
  assert.equal(localText.shotCount, 2);
  assert.equal(localText.timelineSummary.length, 2);

  // (7) 窄时间窗 / 离散点 / 歧义时间约束下，viewMode="storyboard" 必须抛 AUTHORIZATION_REQUIRED（严禁越窗拼接全片）
  const baseAllowConstraints: DeliveryQcConstraints = {
    visualFramesAllowed: true,
    transcriptAllowed: false,
    outboundRestricted: false,
    explicitVisualReviewRequested: true,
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
    reason: "测试窄时间窗限制",
  };
  db.prepare("UPDATE conversations SET media_outbound_policy = 'allow_bound_model' WHERE id=?").run(conv.id);
  await assert.rejects(readAuthorizedQcArtifactFrames({
    db, blobs, ownerId: owner, conversationId: conv.id, artifactId: cutArtId, revisionId: v3Rev.id,
    frameTimesMs: [5999], constraints: { ...baseAllowConstraints, allowedFrameTimesMs: [5999] },
  }), /授权范围/);
  const sequenceRead = (endMs: number) => readAuthorizedQcArtifactFrames({
    db, blobs, ownerId: owner, conversationId: conv.id,
    artifactId: cutArtId, revisionId: v3Rev.id, viewMode: "storyboard",
    sequence: { startMs: 100, endMs },
    constraints: { ...baseAllowConstraints, allowedFrameRangesMs: [{ startMs: 100, endMs: 300 }] },
  });
  const strip = await sequenceRead(300);
  assert.deepEqual(strip.inspectedTimesMs, []);
  assert.ok(strip.content.some(b => b.type === "image"));
  await assert.rejects(sequenceRead(301), (e: unknown) => e instanceof AgentToolError && e.code === "AUTHORIZATION_REQUIRED");
  for (const narrow of [
    { ...baseAllowConstraints, allowedFrameRangesMs: [{ startMs: 0, endMs: 2000 }] },
    { ...baseAllowConstraints, allowedFrameTimesMs: [1500] },
    { ...baseAllowConstraints, ambiguousVisualTime: true },
  ]) {
    await assert.rejects(
      () => readAuthorizedQcArtifactFrames({
        db, blobs, ownerId: owner, conversationId: conv.id,
        artifactId: cutArtId, revisionId: v3Rev.id,
        viewMode: "storyboard",
        constraints: narrow,
      }),
      (err: unknown) => err instanceof AgentToolError && err.code === "AUTHORIZATION_REQUIRED",
      "窄时间窗/离散点/歧义约束下 storyboard 必须抛 AUTHORIZATION_REQUIRED",
    );
  }
  const late = prepare(3100);
  db.prepare("UPDATE director_continuations SET state='completed', delegation_json=json_set(delegation_json,'$.deliveryQc.phase','done','$.deliveryQc.active',0) WHERE id=?").run(contId);
  const terminal = readQcState();
  assert.equal((await late)?.framesSent, false);
  receive(3100);
  assert.deepEqual(readQcState(), terminal);
});
