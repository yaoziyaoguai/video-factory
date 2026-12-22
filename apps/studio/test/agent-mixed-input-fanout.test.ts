import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import type { InputRef, ToolRenderProject } from "../src/shared/agent/generated/contracts.js";
import { nextQueueSeq, nextSeq } from "../src/server/agent/conversation-store.js";
import { parseFinishingQcReceipt } from "../src/server/agent/finishing-qc.js";
import { LocalRenderPort } from "../src/server/agent/local-render.js";
import {
  planMixedRenderInputs,
  planMixedRenderStrategy,
} from "../src/server/agent/mixed-input-plan.js";
import {
  renderMixedVideoStageChunks,
  reserveMixedStageDiskSpace,
} from "../src/server/agent/mixed-stage-render.js";
import { probeRenderInputs, probeVideoFile } from "../src/server/agent/media-probe.js";
import { attemptOutput, attemptsFor } from "../src/server/agent/production-store.js";
import { canonicalJson, digestOf, newAgentId } from "../src/server/agent/util.js";
import { finalVideoTarget, seedConfirmedWork } from "./helpers/creative-work-fixture.js";
import { buildLocalRuntime } from "./helpers/native-render.js";

const runExec = promisify(execFile);
const ownerId = "owner-mixed-fanout";
const nowIso = "2026-12-22T04:00:00.000Z";

interface CapturedFfmpegCall {
  argv: string[];
  maxRssBytes?: number;
  peakFootprintBytes?: number;
  elapsedMs?: number;
}

/** 从 macOS (/usr/bin/time -l) 或 Linux (/usr/bin/time -v) 输出中提取子进程峰值 RSS（字节）。 */
function parseTimeRssStats(stderrText: string): { maxRssBytes?: number; peakFootprintBytes?: number } {
  const macRss = /^\s*(\d+)\s+maximum resident set size/m.exec(stderrText);
  const macPeak = /^\s*(\d+)\s+peak memory footprint/m.exec(stderrText);
  if (macRss) {
    return {
      maxRssBytes: Number(macRss[1]),
      ...(macPeak ? { peakFootprintBytes: Number(macPeak[1]) } : {}),
    };
  }
  const linuxRssKb = /Maximum resident set size \(kbytes\):\s*(\d+)/i.exec(stderrText);
  if (linuxRssKb) {
    return { maxRssBytes: Number(linuxRssKb[1]) * 1024 };
  }
  return {};
}

/** 构造透明代理脚本：记录每次主渲染 ffmpeg 的完整 argv（可选通过 /usr/bin/time 采集真实 maxRSS）并原样透传。 */
async function createRecordingFfmpegWrapper(
  dir: string,
  logFile: string,
  options: { measureRss?: boolean; snapshotCardDir?: string } = {},
): Promise<string> {
  const realFfmpeg = (await runExec("which", ["ffmpeg"])).stdout.trim();
  const wrapperPath = path.join(dir, "record-ffmpeg.mjs");
  const measureRss = Boolean(options.measureRss);
  const snapshotCardDir = options.snapshotCardDir ?? null;
  const script = `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
const args = process.argv.slice(2);
const isRender = (args.includes("-filter_complex") && args.includes("libx264"))
  || (args.includes("-f") && args.includes("concat") && (args.includes("libx264") || args.includes("copy")));
const measureRss = ${JSON.stringify(measureRss)} && isRender;
const snapshotCardDir = ${JSON.stringify(snapshotCardDir)};
if (isRender && snapshotCardDir) {
  mkdirSync(snapshotCardDir, { recursive: true });
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === "-i" && /card-\\d+\\.png$/.test(args[i + 1]) && existsSync(args[i + 1])) {
      copyFileSync(args[i + 1], path.join(snapshotCardDir, path.basename(args[i + 1])));
    }
  }
}
const t0 = performance.now();
let status = 1;
let maxRssBytes;
let peakFootprintBytes;
if (measureRss && (process.platform === "darwin" || process.platform === "linux")) {
  const timeFlag = process.platform === "darwin" ? "-l" : "-v";
  const res = spawnSync("/usr/bin/time", [timeFlag, ${JSON.stringify(realFfmpeg)}, ...args], {
    stdio: ["inherit", "inherit", "pipe"],
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  status = res.status ?? 1;
  const errText = res.stderr ?? "";
  const macRss = /^\\s*(\\d+)\\s+maximum resident set size/m.exec(errText);
  const macPeak = /^\\s*(\\d+)\\s+peak memory footprint/m.exec(errText);
  const linuxKb = /Maximum resident set size \\(kbytes\\):\\s*(\\d+)/i.exec(errText);
  if (macRss) maxRssBytes = Number(macRss[1]);
  if (macPeak) peakFootprintBytes = Number(macPeak[1]);
  if (!macRss && linuxKb) maxRssBytes = Number(linuxKb[1]) * 1024;
  if (status !== 0 && errText) process.stderr.write(errText);
} else {
  const res = spawnSync(${JSON.stringify(realFfmpeg)}, args, { stdio: "inherit" });
  status = res.status ?? 1;
}
if (isRender) {
  const elapsedMs = Math.round(performance.now() - t0);
  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({
    argv: args,
    elapsedMs,
    ...(maxRssBytes !== undefined ? { maxRssBytes } : {}),
    ...(peakFootprintBytes !== undefined ? { peakFootprintBytes } : {}),
  }) + "\\n");
}
process.exit(status);
`;
  await writeFile(wrapperPath, script, "utf8");
  await chmod(wrapperPath, 0o755);
  return wrapperPath;
}

/** 将新版按 videoRun 拆开的真实产品 argv 机械还原为旧版“按唯一源文件共享 -i”的等价 argv（仅用于小样旧新 RSS 对照）。 */
function rewriteArgvToLegacySharedInputs(
  newArgv: readonly string[],
  legacyOutputPath: string,
  snapshotCardDir?: string,
): string[] {
  const globalPrefix: string[] = [];
  const parsedInputs: Array<{ preArgs: string[]; file: string }> = [];
  const tailArgs: string[] = [];
  let inInputs = true;
  let sawFirstInput = false;
  let pending: string[] = [];

  for (let i = 0; i < newArgv.length; i++) {
    const tok = newArgv[i]!;
    if (!inInputs) {
      tailArgs.push(tok);
      continue;
    }
    if (tok === "-filter_complex") {
      inInputs = false;
      tailArgs.push(...pending, tok);
      pending = [];
      continue;
    }
    if (!sawFirstInput && (tok === "-y" || tok === "-hide_banner" || tok === "-nostats")) {
      globalPrefix.push(tok);
      continue;
    }
    if (!sawFirstInput && (tok === "-loglevel" || tok === "-progress" || tok === "-filter_threads" || tok === "-filter_complex_threads")) {
      globalPrefix.push(tok, newArgv[i + 1]!);
      i += 1;
      continue;
    }
    if (tok === "-i") {
      sawFirstInput = true;
      parsedInputs.push({ preArgs: pending, file: newArgv[i + 1]! });
      pending = [];
      i += 1;
      continue;
    }
    pending.push(tok);
  }

  const fileToLegacyIdx = new Map<string, number>();
  const legacyInputs: Array<{ preArgs: string[]; file: string }> = [];
  const oldToLegacy = new Map<number, number>();
  for (let oldIdx = 0; oldIdx < parsedInputs.length; oldIdx++) {
    const item = parsedInputs[oldIdx]!;
    const resolvedFile = snapshotCardDir && /card-\d+\.png$/.test(item.file)
      ? path.join(snapshotCardDir, path.basename(item.file))
      : item.file;
    let legacyIdx = fileToLegacyIdx.get(resolvedFile);
    if (legacyIdx === undefined) {
      legacyIdx = legacyInputs.length;
      fileToLegacyIdx.set(resolvedFile, legacyIdx);
      // 还原旧 submitMixed 语义：按唯一文件开单路 ["-threads", "1", "-i", file]（去除 -an/-vn）
      const stripped = item.preArgs.filter(a => a !== "-an" && a !== "-vn");
      legacyInputs.push({ preArgs: stripped.length ? stripped : ["-threads", "1"], file: resolvedFile });
    }
    oldToLegacy.set(oldIdx, legacyIdx);
  }

  const remappedTail = [...tailArgs];
  const fcPos = remappedTail.indexOf("-filter_complex");
  if (fcPos >= 0 && remappedTail[fcPos + 1]) {
    remappedTail[fcPos + 1] = remappedTail[fcPos + 1]!.replace(/\[(\d+):(v|a)(?::(\d+))?\]/g, (_m, idxStr, kind, streamStr) => {
      const mapped = oldToLegacy.get(Number(idxStr)) ?? Number(idxStr);
      return `[${mapped}:${kind}${streamStr !== undefined ? `:${streamStr}` : ""}]`;
    });
  }
  for (let i = 0; i < remappedTail.length - 1; i++) {
    if (remappedTail[i] === "-map") {
      remappedTail[i + 1] = remappedTail[i + 1]!.replace(/^(\d+):(v|a)(?::(\d+))?$/, (_m, idxStr, kind, streamStr) => {
        const mapped = oldToLegacy.get(Number(idxStr)) ?? Number(idxStr);
        return `${mapped}:${kind}${streamStr !== undefined ? `:${streamStr}` : ""}`;
      });
    }
  }
  remappedTail[remappedTail.length - 1] = legacyOutputPath;

  return [
    ...globalPrefix,
    ...legacyInputs.flatMap(item => [...item.preArgs, "-i", item.file]),
    ...remappedTail,
  ];
}

async function runTimedRawFfmpeg(argv: readonly string[]): Promise<{ elapsedMs: number; maxRssBytes?: number; peakFootprintBytes?: number }> {
  const realFfmpeg = (await runExec("which", ["ffmpeg"])).stdout.trim();
  const timeFlag = process.platform === "darwin" ? "-l" : "-v";
  const t0 = performance.now();
  const { stderr } = await runExec("/usr/bin/time", [timeFlag, realFfmpeg, ...argv], {
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    elapsedMs: Math.round(performance.now() - t0),
    ...parseTimeRssStats(stderr),
  };
}

/** 解析 ffmpeg argv 中的所有 -i 输入及其前缀参数，并统计 -filter_complex 与 -map 对每个输入流的扇出次数。 */
function inspectFfmpegGraphFanout(argv: readonly string[]): {
  inputs: Array<{ index: number; preArgs: string[]; file: string }>;
  videoRefsByInput: Map<number, number>;
  audioRefsByInput: Map<number, number>;
  filterComplex: string;
  hasGlobalCopyts: boolean;
  hasInputSeekSs: boolean;
} {
  const inputs: Array<{ index: number; preArgs: string[]; file: string }> = [];
  let pending: string[] = [];
  let sawFirstInput = false;
  let inOutputs = false;
  let hasGlobalCopyts = false;
  let hasInputSeekSs = false;
  let filterComplex = "";

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (tok === "-copyts") hasGlobalCopyts = true;
    if (tok === "-filter_complex") {
      filterComplex = argv[i + 1] ?? "";
      inOutputs = true;
      i += 1;
      pending = [];
      continue;
    }
    if (tok === "-i") {
      const file = argv[i + 1] ?? "";
      if (pending.includes("-ss")) hasInputSeekSs = true;
      inputs.push({ index: inputs.length, preArgs: pending, file });
      pending = [];
      sawFirstInput = true;
      i += 1;
      continue;
    }
    if (!sawFirstInput && (tok === "-y" || tok === "-hide_banner" || tok === "-nostats")) {
      continue;
    }
    if (!sawFirstInput && (tok === "-loglevel" || tok === "-progress" || tok === "-filter_threads" || tok === "-filter_complex_threads")) {
      i += 1;
      continue;
    }
    if (tok === "-map" || tok === "-c:v" || tok === "-c:a" || tok === "-movflags" || (inOutputs && tok === "-f")) {
      inOutputs = true;
      pending = [];
      i += 1;
      continue;
    }
    pending.push(tok);
  }

  const videoRefsByInput = new Map<number, number>();
  const audioRefsByInput = new Map<number, number>();
  for (const m of filterComplex.matchAll(/\[(\d+):(v|a)(?::\d+)?\]/g)) {
    const idx = Number(m[1]);
    const kind = m[2];
    if (kind === "v") videoRefsByInput.set(idx, (videoRefsByInput.get(idx) ?? 0) + 1);
    else audioRefsByInput.set(idx, (audioRefsByInput.get(idx) ?? 0) + 1);
  }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== "-map") continue;
    const target = argv[i + 1] ?? "";
    const m = /^(\d+):(v|a)(?::\d+)?$/.exec(target);
    if (m) {
      const idx = Number(m[1]);
      const kind = m[2];
      if (kind === "v") videoRefsByInput.set(idx, (videoRefsByInput.get(idx) ?? 0) + 1);
      else audioRefsByInput.set(idx, (audioRefsByInput.get(idx) ?? 0) + 1);
    }
  }

  return { inputs, videoRefsByInput, audioRefsByInput, filterComplex, hasGlobalCopyts, hasInputSeekSs };
}

/** 构造多色段无声合成视频，用于校验乱序多段裁剪后各时间点真实画面像素完全对齐。 */
async function makeColorBandsVideo(
  outFile: string,
  bands: ReadonlyArray<{ color: string; durationSec: number }>,
  options: { fps?: number; size?: string; withAudioFreqs?: readonly number[]; videoItsoffsetSec?: number } = {},
): Promise<Buffer> {
  const fps = options.fps ?? 24;
  const size = options.size ?? "640x360";
  const inputs: string[] = [];
  const vFilters: string[] = [];
  const aFilters: string[] = [];
  let idx = 0;
  for (const [b, band] of bands.entries()) {
    inputs.push("-f", "lavfi", "-i", `color=c=${band.color}:s=${size}:r=${fps}:d=${band.durationSec.toFixed(3)}`);
    vFilters.push(`[${idx}:v]`);
    idx += 1;
    if (options.withAudioFreqs) {
      const freq = options.withAudioFreqs[b] ?? 440;
      inputs.push("-f", "lavfi", "-i", `sine=frequency=${freq}:sample_rate=48000:duration=${band.durationSec.toFixed(3)}`);
      aFilters.push(`[${idx}:a]`);
      idx += 1;
    }
  }
  const vConcat = `${vFilters.join("")}concat=n=${bands.length}:v=1:a=0[vout]`;
  const aConcat = options.withAudioFreqs ? `;${aFilters.join("")}concat=n=${bands.length}:v=0:a=1[aout]` : "";
  const args = [
    "-nostdin", "-y", "-v", "error",
    ...inputs,
    "-filter_complex", `${vConcat}${aConcat}`,
    "-map", "[vout]",
    ...(options.withAudioFreqs ? ["-map", "[aout]"] : []),
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    ...(options.withAudioFreqs ? ["-c:a", "aac", "-ar", "48000", "-ac", "2"] : []),
    outFile,
  ];
  await runExec("ffmpeg", args);
  if (options.videoItsoffsetSec && options.withAudioFreqs) {
    const shifted = `${outFile}.shifted.mp4`;
    await runExec("ffmpeg", [
      "-nostdin", "-y", "-v", "error",
      "-itsoffset", options.videoItsoffsetSec.toFixed(3), "-i", outFile,
      "-i", outFile,
      "-map", "0:v:0", "-map", "1:a:0",
      "-c", "copy",
      shifted,
    ]);
    await runExec("mv", [shifted, outFile]);
  }
  return readFile(outFile);
}

async function makePng(outFile: string, color: string, size = "640x360"): Promise<Buffer> {
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", `color=c=${color}:s=${size}:d=0.1`,
    "-frames:v", "1", outFile,
  ]);
  return readFile(outFile);
}

async function makeWav(outFile: string, freqHz: number, durationSec: number): Promise<Buffer> {
  await runExec("ffmpeg", [
    "-nostdin", "-y", "-v", "error",
    "-f", "lavfi", "-i", `sine=frequency=${freqHz}:sample_rate=48000:duration=${durationSec.toFixed(3)}`,
    "-ac", "2", "-ar", "48000", outFile,
  ]);
  return readFile(outFile);
}

async function sampleCenterRgb(videoFile: string, atSec: number): Promise<[number, number, number]> {
  const { stdout } = await runExec("ffmpeg", [
    "-nostdin", "-v", "error",
    "-ss", atSec.toFixed(3), "-i", videoFile,
    "-vf", "crop=16:16:(iw-16)/2:(ih-16)/2,scale=1:1",
    "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
  ], { encoding: "buffer" });
  return [stdout[0]!, stdout[1]!, stdout[2]!];
}

async function measureBandRms(videoFile: string, startSec: number, durSec: number, freqHz: number): Promise<number> {
  const { stdout } = await runExec("ffmpeg", [
    "-nostdin", "-v", "error",
    "-ss", startSec.toFixed(3), "-t", durSec.toFixed(3), "-i", videoFile,
    "-vn", "-af", `bandpass=f=${freqHz}:width_type=h:w=120`,
    "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1",
  ], { encoding: "buffer" });
  let sq = 0;
  const n = Math.floor(stdout.length / 2);
  for (let i = 0; i < n; i++) {
    const s = stdout.readInt16LE(i * 2) / 32768;
    sq += s * s;
  }
  return n > 0 ? Math.sqrt(sq / n) : 0;
}

function seedMedia(
  db: import("../src/server/agent/db.js").AgentDatabase,
  blobs: import("../src/server/agent/production-blobs.js").ProductionBlobs,
  convId: string,
  workId: string,
  title: string,
  bytes: Buffer,
  mimeType: "video/mp4" | "image/png" | "audio/wav",
  durationMs: number | null,
): Extract<InputRef, { kind: "artifact_revision" }> {
  const blob = blobs.persist(ownerId, convId, bytes, mimeType, durationMs);
  const kind = mimeType.startsWith("image/") ? "image" : mimeType.startsWith("audio/") ? "audio" : "video";
  const content = { format: "media" as const, blobId: blob.id, mimeType, ...(durationMs !== null ? { durationMs } : {}) };
  const artifactId = newAgentId("art");
  const revisionId = newAgentId("rev");
  const digest = digestOf(content);
  db.prepare(
    `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,work_id,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
     VALUES(?,?,?,?, ?, ?, ?, 1, ?, ?, ?)`,
  ).run(artifactId, convId, ownerId, title, kind, workId, revisionId, nextSeq(db, "artifacts", convId), nowIso, nowIso);
  db.prepare(
    `INSERT INTO artifact_revisions(id,artifact_id,revision_number,run_id,digest,content_json,created_at)
     VALUES(?,?,1,NULL,?,?,?)`,
  ).run(revisionId, artifactId, digest, canonicalJson(content), nowIso);
  return { kind: "artifact_revision", artifactId, revisionId, digest };
}

test("1. 同源跨段多次乱序复用 + 无声片 + 图片 + 旁白 + 音乐 + 字卡：消除隐式 split 扇出且每段像素精准对齐", { timeout: 90_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-mixed-fanout-"));
  const logFile = path.join(dir, "ffmpeg-calls.jsonl");
  const wrapper = await createRecordingFfmpegWrapper(dir, logFile);
  const runtime = await buildLocalRuntime(dir, (blobs, db) => new LocalRenderPort(db, blobs, () => nowIso, {
    workRoot: path.join(dir, "render"),
    ffmpegPath: wrapper,
  }));
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const convId = runtime.service.createConversation(ownerId, { commandId: newAgentId("cmd"), title: "混剪去扇出" }).conversation.id;
  const work = seedConfirmedWork(db, nowIso, { ownerId, conversationId: convId });
  const msgId = newAgentId("msg");
  const reqId = newAgentId("req");
  db.prepare(
    `INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,text,references_json,created_seq,created_at,updated_at)
     VALUES(?,?,?,?, 'user','chat','running', '混剪测试', '{"artifacts":[],"proposalIds":[],"runIds":[],"materialBatchIds":[]}', ?, ?, ?)`,
  ).run(msgId, convId, ownerId, reqId, nextSeq(db, "messages", convId), nowIso, nowIso);
  db.prepare(
    `INSERT INTO requests(id,conversation_id,owner_id,command_id,message_id,text,mode,state,queue_seq,execution_epoch,created_at,updated_at)
     VALUES(?,?,?,?,?, '混剪测试','new','running',?,1,?,?)`,
  ).run(reqId, convId, ownerId, "cmd-req-1", msgId, nextQueueSeq(db, convId), nowIso, nowIso);

  // Source A（无声，4 个色彩带各 1.5s：0-1.5 蓝、1.5-3.0 绿、3.0-4.5 红、4.5-6.0 黄）
  const clipA = path.join(dir, "src-a-silent.mp4");
  const bytesA = await makeColorBandsVideo(clipA, [
    { color: "0x1d4ed8", durationSec: 1.5 },
    { color: "0x16a34a", durationSec: 1.5 },
    { color: "0xdc2626", durationSec: 1.5 },
    { color: "0xeab308", durationSec: 1.5 },
  ]);
  const factsA = await probeVideoFile(clipA);
  // Source B（带音轨但本片静音 originalGain=0，2 个色彩带各 1.5s：0-1.5 紫、1.5-3.0 橙）
  const clipB = path.join(dir, "src-b-muted.mp4");
  const bytesB = await makeColorBandsVideo(clipB, [
    { color: "0x7c3aed", durationSec: 1.5 },
    { color: "0xf97316", durationSec: 1.5 },
  ], { withAudioFreqs: [320, 620] });
  const factsB = await probeVideoFile(clipB);
  const imgBytes = await makePng(path.join(dir, "still.png"), "0xffffff");
  const narBytes = await makeWav(path.join(dir, "nar.wav"), 520, 4.0);
  const bgmBytes = await makeWav(path.join(dir, "bgm.wav"), 260, 8.0);

  const refA = seedMedia(db, blobs, convId, work.workId, "A无声空镜", bytesA, "video/mp4", factsA.videoDurationMs);
  const refB = seedMedia(db, blobs, convId, work.workId, "B静音原声", bytesB, "video/mp4", factsB.videoDurationMs);
  const refImg = seedMedia(db, blobs, convId, work.workId, "静态图", imgBytes, "image/png", null);
  const refNar = seedMedia(db, blobs, convId, work.workId, "旁白", narBytes, "audio/wav", 4000);
  const refBgm = seedMedia(db, blobs, convId, work.workId, "配乐", bgmBytes, "audio/wav", 8000);

  // 7 段乱序复用：A 复用 3 次（黄->蓝->绿）、B 复用 2 次（橙->紫）、静态图复用 2 次（白->白），全部静音原声 + 旁白 + 配乐 + 字卡。
  const intent: ToolRenderProject = {
    workId: work.workId,
    title: "同源乱序去扇出验证",
    scope: "验证每条 videoRun 独立 -i 无隐式 split",
    purpose: "draft",
    inputSources: [refA, refB, refImg, refNar, refBgm],
    reviewInputs: [],
    operations: [{
      operationId: "render-fanout",
      outputSlot: "video",
      inputs: [refA, refB, refImg, refNar, refBgm],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 640,
        height: 360,
        fps: 24,
        segmentIds: ["s1", "s2", "s3", "s4", "s5", "s6", "s7"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 4600, durationMs: 1000, originalGain: 0 }, // 0.0-1.0s: A 黄
          { kind: "video", inputSlot: 1, startMs: 1600, durationMs: 1000, originalGain: 0 }, // 1.0-2.0s: B 橙
          { kind: "video", inputSlot: 0, startMs: 100, durationMs: 1000, originalGain: 0 },  // 2.0-3.0s: A 蓝
          { kind: "image", inputSlot: 2, durationMs: 1000 },                                 // 3.0-4.0s: 图 白
          { kind: "video", inputSlot: 1, startMs: 100, durationMs: 1000, originalGain: 0 },  // 4.0-5.0s: B 紫
          { kind: "video", inputSlot: 0, startMs: 1600, durationMs: 1000, originalGain: 0 }, // 5.0-6.0s: A 绿
          { kind: "image", inputSlot: 2, durationMs: 1000 },                                 // 6.0-7.0s: 图 白
        ],
        narration: { inputSlot: 3, timelineStartMs: 500, gain: 0.9 },
        music: {
          inputSlot: 4,
          sourceStartMs: 0,
          sourceDurationMs: 7000,
          timelineStartMs: 0,
          playDurationMs: 7000,
          repeat: false,
          gain: 0.25,
          fadeInMs: 0,
          fadeOutMs: 0,
          duckUnderNarration: true,
        },
        dataCards: [
          { id: "dc-1", startMs: 1000, endMs: 2500, label: "指标", value: "100%", placement: "top_left" },
        ],
      },
      target: finalVideoTarget("乱序去扇出成片"),
    }],
  };

  const probes = await probeRenderInputs(db, blobs, { ownerId, conversationId: convId }, intent);
  const receipt = runtime.production!.admitLocalRender(ownerId, convId, { requestId: reqId, messageId: msgId }, intent, probes);
  for (let i = 0; i < 20 && !["succeeded", "failed"].includes(runtime.service.getRun(ownerId, receipt.run.id).state); i++) {
    await runtime.worker!.pollOnce();
  }
  const done = runtime.service.getRun(ownerId, receipt.run.id);
  assert.equal(done.state, "succeeded", JSON.stringify(done.issue));

  // 1) 真实 ffmpeg 命令与滤镜图核验：零跨段视频扇出、零音频扇出、无全局 copyts、无盲目 -ss、静音段不额外开音频输入。
  const lines = (await readFile(logFile, "utf8")).trim().split("\n").map(line => JSON.parse(line) as CapturedFfmpegCall);
  assert.equal(lines.length, 1);
  const graph = inspectFfmpegGraphFanout(lines[0]!.argv);
  assert.equal(graph.hasGlobalCopyts, false, "绝不能注入全局 -copyts");
  assert.equal(graph.hasInputSeekSs, false, "绝不能对 trim 源盲加 -ss");
  for (const [idx, count] of graph.videoRefsByInput) {
    assert.equal(count, 1, `输入 #${idx} 在 filter_complex 中的视频扇出应为 1（无隐式 split），实际 ${count}`);
  }
  for (const [idx, count] of graph.audioRefsByInput) {
    assert.equal(count, 1, `输入 #${idx} 在 filter_complex 中的音频扇出应为 1（无隐式 asplit），实际 ${count}`);
  }
  // 7 条 videoRuns + 1 音乐 + 1 旁白 + 1 字卡 PNG = 10 路输入（静音原声 B 不开音频解码输入）
  assert.equal(graph.inputs.length, 10, `应精确开出 7 videoRuns + 音乐 + 旁白 + 字卡 = 10 路 -i，实际 ${graph.inputs.length}`);
  assert.equal(graph.filterComplex.includes("anullsrc=r=48000:cl=stereo"), true, "静音原声段必须走 anullsrc");

  // 2) 真实成片像素与质检回执核验（中心像素避开 top_left 字卡）
  const outRef = done.outputRevisions.at(-1)!;
  const outRev = runtime.service.readRevision(ownerId, outRef.artifactId, outRef.revisionId);
  assert.equal(outRev.content.format, "media");
  const outFile = runtime.service.readBlob(ownerId, outRev.content.blobId).path;
  const rgb0 = await sampleCenterRgb(outFile, 0.5); // 黄 (high R, high G, low B)
  const rgb1 = await sampleCenterRgb(outFile, 1.5); // 橙 (high R, mid G, low B)
  const rgb2 = await sampleCenterRgb(outFile, 2.5); // 蓝 (low R, low-mid G, high B)
  const rgb3 = await sampleCenterRgb(outFile, 3.5); // 白 (all high)
  const rgb4 = await sampleCenterRgb(outFile, 4.5); // 紫 (mid R, low G, high B)
  const rgb5 = await sampleCenterRgb(outFile, 5.5); // 绿 (low R, high G, low B)
  assert.ok(rgb0[0] > 180 && rgb0[1] > 140 && rgb0[2] < 60, `段0应为黄，实际 ${rgb0}`);
  assert.ok(rgb1[0] > 180 && rgb1[1] > 80 && rgb1[1] < 160 && rgb1[2] < 60, `段1应为橙，实际 ${rgb1}`);
  assert.ok(rgb2[0] < 70 && rgb2[2] > 170, `段2应为蓝，实际 ${rgb2}`);
  assert.ok(rgb3[0] > 220 && rgb3[1] > 220 && rgb3[2] > 220, `段3应为白，实际 ${rgb3}`);
  assert.ok(rgb4[0] > 80 && rgb4[1] < 90 && rgb4[2] > 180, `段4应为紫，实际 ${rgb4}`);
  assert.ok(rgb5[0] < 70 && rgb5[1] > 120 && rgb5[2] < 110, `段5应为绿，实际 ${rgb5}`);

  const attemptRow = attemptsFor(db, done.id).at(-1)!;
  const qc = parseFinishingQcReceipt(attemptOutput(db, attemptRow.id)?.detail);
  assert.ok(qc && qc.ok, "终剪质检回执必须通过");
});

test("2. 同源有声乱序（含非零 videoOffsetMs）与 pictureSource 保留 stream_copy：音画异窗单独开 -vn 且无扇出", { timeout: 90_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-mixed-av-"));
  const logFile = path.join(dir, "ffmpeg-calls.jsonl");
  const wrapper = await createRecordingFfmpegWrapper(dir, logFile);
  const runtime = await buildLocalRuntime(dir, (blobs, db) => new LocalRenderPort(db, blobs, () => nowIso, {
    workRoot: path.join(dir, "render"),
    ffmpegPath: wrapper,
  }));
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const convId = runtime.service.createConversation(ownerId, { commandId: newAgentId("cmd"), title: "音画异窗与copy" }).conversation.id;
  const work = seedConfirmedWork(db, nowIso, { ownerId, conversationId: convId });
  let reqSeq = 0;
  const nextReq = () => {
    reqSeq += 1;
    db.prepare("UPDATE requests SET state = 'completed' WHERE conversation_id = ? AND state = 'running'").run(convId);
    const msgId = newAgentId("msg");
    const reqId = newAgentId("req");
    db.prepare(
      `INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,text,references_json,created_seq,created_at,updated_at)
       VALUES(?,?,?,?, 'user','chat','running', '混剪测试', '{"artifacts":[],"proposalIds":[],"runIds":[],"materialBatchIds":[]}', ?, ?, ?)`,
    ).run(msgId, convId, ownerId, reqId, nextSeq(db, "messages", convId), nowIso, nowIso);
    db.prepare(
      `INSERT INTO requests(id,conversation_id,owner_id,command_id,message_id,text,mode,state,queue_seq,execution_epoch,created_at,updated_at)
       VALUES(?,?,?,?,?, '混剪测试','new','running',?,1,?,?)`,
    ).run(reqId, convId, ownerId, `cmd-av-${reqSeq}`, msgId, nextQueueSeq(db, convId), nowIso, nowIso);
    return { requestId: reqId, messageId: msgId };
  };

  // 2a) 有声带 videoOffsetMs=80ms 的同源乱序双段（前段 1.5s 440Hz 蓝，后段 1.5s 1200Hz 红），乱序拼成 [红(1200Hz), 蓝(440Hz)]
  const avClip = path.join(dir, "av-offset.mp4");
  const avBytes = await makeColorBandsVideo(
    avClip,
    [{ color: "0x1d4ed8", durationSec: 1.5 }, { color: "0xdc2626", durationSec: 1.5 }],
    { withAudioFreqs: [440, 1200], videoItsoffsetSec: 0.08 },
  );
  const avFacts = await probeVideoFile(avClip);
  const refAv = seedMedia(db, blobs, convId, work.workId, "带偏移原声", avBytes, "video/mp4", avFacts.videoDurationMs);

  const intentAv: ToolRenderProject = {
    workId: work.workId,
    title: "有声乱序保偏移",
    scope: "同源有声乱序去扇出且保偏移",
    purpose: "draft",
    inputSources: [refAv],
    reviewInputs: [],
    operations: [{
      operationId: "render-av-reorder",
      outputSlot: "video",
      inputs: [refAv],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 640,
        height: 360,
        fps: 24,
        segmentIds: ["seg-hi", "seg-lo"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 1700, durationMs: 1000, originalGain: 1 },
          { kind: "video", inputSlot: 0, startMs: 200, durationMs: 1000, originalGain: 1 },
        ],
      },
      target: finalVideoTarget("有声乱序成片"),
    }],
  };
  const probesAv = await probeRenderInputs(db, blobs, { ownerId, conversationId: convId }, intentAv);
  const recAv = runtime.production!.admitLocalRender(ownerId, convId, nextReq(), intentAv, probesAv);
  for (let i = 0; i < 20 && !["succeeded", "failed"].includes(runtime.service.getRun(ownerId, recAv.run.id).state); i++) {
    await runtime.worker!.pollOnce();
  }
  const doneAv = runtime.service.getRun(ownerId, recAv.run.id);
  assert.equal(doneAv.state, "succeeded", JSON.stringify(doneAv.issue));

  const outAvRef = doneAv.outputRevisions.at(-1)!;
  const outAvRev = runtime.service.readRevision(ownerId, outAvRef.artifactId, outAvRef.revisionId);
  assert.equal(outAvRev.content.format, "media");
  const outAvFile = runtime.service.readBlob(ownerId, outAvRev.content.blobId).path;
  // 0.5s 应为红 + 1200Hz 主导；1.5s 应为蓝 + 440Hz 主导
  const firstRgb = await sampleCenterRgb(outAvFile, 0.5);
  const secondRgb = await sampleCenterRgb(outAvFile, 1.5);
  assert.ok(firstRgb[0] > 180 && firstRgb[2] < 70, `段0应为红，实际 ${firstRgb}`);
  assert.ok(secondRgb[0] < 70 && secondRgb[2] > 170, `段1应为蓝，实际 ${secondRgb}`);
  const rms1200First = await measureBandRms(outAvFile, 0.2, 0.6, 1200);
  const rms440First = await measureBandRms(outAvFile, 0.2, 0.6, 440);
  const rms440Second = await measureBandRms(outAvFile, 1.2, 0.6, 440);
  const rms1200Second = await measureBandRms(outAvFile, 1.2, 0.6, 1200);
  assert.ok(rms1200First > rms440First * 4, `前段应为 1200Hz 主导（1200=${rms1200First}, 440=${rms440First}）`);
  assert.ok(rms440Second > rms1200Second * 4, `后段应为 440Hz 主导（440=${rms440Second}, 1200=${rms1200Second}）`);

  // 2b) pictureSource 局部换画 + copy_if_compatible：原片两段视频拆成独立 -an 输入，整段原声单开 -vn 走 -c:a copy！
  const baseClip = path.join(dir, "base-copy.mp4");
  const baseBytes = await makeColorBandsVideo(baseClip, [{ color: "0x1d4ed8", durationSec: 3.0 }], { withAudioFreqs: [500] });
  const baseFacts = await probeVideoFile(baseClip);
  const replClip = path.join(dir, "repl-green.mp4");
  const replBytes = await makeColorBandsVideo(replClip, [{ color: "0x16a34a", durationSec: 1.5 }]);
  const replFacts = await probeVideoFile(replClip);
  const refBase = seedMedia(db, blobs, convId, work.workId, "原片", baseBytes, "video/mp4", baseFacts.videoDurationMs);
  const refRepl = seedMedia(db, blobs, convId, work.workId, "替换画", replBytes, "video/mp4", replFacts.videoDurationMs);

  const intentCopy: ToolRenderProject = {
    workId: work.workId,
    title: "局部换画保无损原声",
    scope: "验证 pictureSource + stream_copy 零扇出且保 copy 资格",
    purpose: "draft",
    inputSources: [refBase, refRepl],
    reviewInputs: [],
    operations: [{
      operationId: "render-copy-patch",
      outputSlot: "video",
      inputs: [refBase, refRepl],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 640,
        height: 360,
        fps: 24,
        audioProtection: "copy_if_compatible",
        segmentIds: ["p1", "p2", "p3"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1000, originalGain: 1 },
          { kind: "video", inputSlot: 0, startMs: 1000, durationMs: 1000, originalGain: 1, pictureSource: { inputSlot: 1, startMs: 0 } },
          { kind: "video", inputSlot: 0, startMs: 2000, durationMs: 1000, originalGain: 1 },
        ],
      },
      target: finalVideoTarget("换画保原声成片"),
    }],
  };
  const probesCopy = await probeRenderInputs(db, blobs, { ownerId, conversationId: convId }, intentCopy);
  const recCopy = runtime.production!.admitLocalRender(ownerId, convId, nextReq(), intentCopy, probesCopy);
  for (let i = 0; i < 20 && !["succeeded", "failed"].includes(runtime.service.getRun(ownerId, recCopy.run.id).state); i++) {
    await runtime.worker!.pollOnce();
  }
  const doneCopy = runtime.service.getRun(ownerId, recCopy.run.id);
  assert.equal(doneCopy.state, "succeeded", JSON.stringify(doneCopy.issue));

  const calls = (await readFile(logFile, "utf8")).trim().split("\n").map(line => JSON.parse(line) as CapturedFfmpegCall);
  assert.equal(calls.length, 2);

  // 核验 2a（重编码多段严禁音画绑定同一 -i：2 路 -an 纯视频 + 2 路 -vn 纯音频 = 4 路输入，零扇出且零音画共用输入）
  const gAv = inspectFfmpegGraphFanout(calls[0]!.argv);
  assert.equal(gAv.inputs.length, 4, `重编码有声双段应分离为 2 路 -an 视频 + 2 路 -vn 音频 = 4 路 -i，实际 ${gAv.inputs.length}`);
  for (const [idx, count] of gAv.videoRefsByInput) {
    assert.equal(count, 1);
    assert.equal(gAv.inputs[idx]!.preArgs[0], "-an", `视频输入 #${idx} 必须带 -an 与音频解耦`);
    assert.equal(gAv.audioRefsByInput.has(idx), false, `重编码视频输入 #${idx} 禁止与音频共用同一 -i`);
  }
  for (const [idx, count] of gAv.audioRefsByInput) {
    assert.equal(count, 1);
    assert.equal(gAv.inputs[idx]!.preArgs[0], "-vn", `重编码音频输入 #${idx} 必须带 -vn 不开视频解码器`);
    assert.equal(gAv.videoRefsByInput.has(idx), false, `重编码音频输入 #${idx} 禁止与视频共用同一 -i`);
  }

  // 核验 2b（3 段视频 + 1 路独立 -vn 原声 copy = 4 路输入，零扇出，且保留 -c:a copy）
  const gCopy = inspectFfmpegGraphFanout(calls[1]!.argv);
  assert.equal(gCopy.inputs.length, 4, `局部换画保原声应为 3 路 -an 视频 + 1 路 -vn copy 音轨 = 4 路 -i，实际 ${gCopy.inputs.length}`);
  for (const [, count] of gCopy.videoRefsByInput) assert.equal(count, 1);
  for (const [, count] of gCopy.audioRefsByInput) assert.equal(count, 1);
  assert.ok(calls[1]!.argv.includes("copy"), "必须保留 -c:a copy 无损原声资格");
  const copyAttempt = attemptsFor(db, doneCopy.id).at(-1)!;
  const copyQc = parseFinishingQcReceipt(attemptOutput(db, copyAttempt.id)?.detail);
  assert.equal(copyQc?.audioMode, "stream_copy", "QC 回执必须确认命中 stream_copy");

  // 核验成片像素：蓝 -> 绿 -> 蓝
  const outCopyRef = doneCopy.outputRevisions.at(-1)!;
  const outCopyRev = runtime.service.readRevision(ownerId, outCopyRef.artifactId, outCopyRef.revisionId);
  assert.equal(outCopyRev.content.format, "media");
  const outCopyFile = runtime.service.readBlob(ownerId, outCopyRev.content.blobId).path;
  const c0 = await sampleCenterRgb(outCopyFile, 0.5);
  const c1 = await sampleCenterRgb(outCopyFile, 1.5);
  const c2 = await sampleCenterRgb(outCopyFile, 2.5);
  assert.ok(c0[2] > 170 && c0[0] < 70, `段0应为蓝，实际 ${c0}`);
  assert.ok(c1[1] > 120 && c1[0] < 70, `段1应为绿，实际 ${c1}`);
  assert.ok(c2[2] > 170 && c2[0] < 70, `段2应为蓝，实际 ${c2}`);
});

test("3. planMixedRenderInputs 纯逻辑覆盖：17段10源静音原声、L-cut异窗、timeAnchors 与 stream_copy 配对边界", () => {
  // 3a) 17 段来自 10 路视频 + 静音原声 + 旁白 + 音乐（复现线上结构）
  const slotPaths = new Map<number, string>();
  for (let s = 0; s < 10; s++) slotPaths.set(s, `/tmp/v${s}.mp4`);
  const videoRuns = Array.from({ length: 17 }, (_, i) => ({
    kind: "video" as const,
    inputSlot: i % 10,
    startMs: (i % 3) * 1500,
    durationMs: 3000,
    timelineStartMs: i * 3000,
    timelineEndMs: (i + 1) * 3000,
    hasTimeAnchors: false,
  }));
  const audioRuns = videoRuns.map(vr => ({
    hasAudio: true,
    inputSlot: vr.inputSlot,
    startMs: vr.startMs,
    durationMs: vr.durationMs,
    timelineStartMs: vr.timelineStartMs,
    timelineEndMs: vr.timelineEndMs,
    originalGain: 0,
  }));
  const plan17 = planMixedRenderInputs({
    fps: 24,
    targetMs: 51_000,
    videoRuns,
    audioRuns,
    slotPaths,
    audioStreamCopy: false,
    musicPath: "/tmp/bgm.mp3",
    narrationPath: "/tmp/nar.wav",
  });
  assert.equal(plan17.videoFileIndices.length, 17);
  assert.equal(new Set(plan17.videoFileIndices).size, 17, "17 条 videoRuns 必须各自拥有唯一输入序号");
  assert.ok(plan17.audioFileIndices.every(idx => idx === -1), "静音原声段不应分配任何音频输入");
  assert.equal(plan17.inputArgs.length, 19, "17 路 -an 视频 + 1 音乐 + 1 旁白 = 19 路输入");
  for (const idx of plan17.videoFileIndices) {
    assert.equal(plan17.inputArgs[idx]![0], "-an", "静音原声视频输入必须带 -an");
    assert.equal(plan17.inputArgs[idx]!.includes("-ss"), false, "不得盲加 -ss");
    assert.equal(plan17.inputArgs[idx]!.includes("-copyts"), false, "不得加 -copyts");
  }
  assert.equal(plan17.inputArgs[plan17.musicFileIndex!]![0], "-vn");
  assert.equal(plan17.inputArgs[plan17.narrationFileIndex!]![0], "-vn");

  // 3a-2) 同 17 段 10 源全部 originalGain=1（重编码多段禁止音画绑定：17 路 -an 视频 + 17 路 -vn 音频 + 2 路音轨 = 36 路输入）
  const plan17Gain1 = planMixedRenderInputs({
    fps: 30,
    targetMs: 51_000,
    videoRuns,
    audioRuns: audioRuns.map(ar => ({ ...ar, originalGain: 1 })),
    slotPaths,
    audioStreamCopy: false,
    musicPath: "/tmp/bgm.mp3",
    narrationPath: "/tmp/nar.wav",
  });
  assert.equal(plan17Gain1.inputArgs.length, 36, "17 段可听原声重编码应拆为 17 -an 视频 + 17 -vn 音频 + 音乐 + 旁白 = 36 路");
  const vSet17 = new Set(plan17Gain1.videoFileIndices);
  const aSet17 = new Set(plan17Gain1.audioFileIndices);
  assert.equal(vSet17.size, 17);
  assert.equal(aSet17.size, 17);
  for (const idx of vSet17) {
    assert.equal(plan17Gain1.inputArgs[idx]![0], "-an");
    assert.equal(aSet17.has(idx), false, "重编码多段视频输入不得与音频共用");
  }
  for (const idx of aSet17) {
    assert.equal(plan17Gain1.inputArgs[idx]![0], "-vn");
  }

  // 3b) L-cut 音画异窗（video 被 pictureSource 拆成 2 段，audio 连续合并为 1 段）+ timeAnchors 分段重定时：
  const planLcut = planMixedRenderInputs({
    fps: 24,
    targetMs: 6000,
    videoRuns: [
      { kind: "video", inputSlot: 0, startMs: 0, durationMs: 2000, timelineStartMs: 0, timelineEndMs: 2000, hasTimeAnchors: false },
      { kind: "video", inputSlot: 1, startMs: 0, durationMs: 2000, timelineStartMs: 2000, timelineEndMs: 4000, hasTimeAnchors: false },
      { kind: "video", inputSlot: 2, startMs: 0, durationMs: 2000, timelineStartMs: 4000, timelineEndMs: 6000, hasTimeAnchors: true },
    ],
    audioRuns: [
      { hasAudio: true, inputSlot: 0, startMs: 0, durationMs: 4000, timelineStartMs: 0, timelineEndMs: 4000, originalGain: 1 },
      { hasAudio: true, inputSlot: 2, startMs: 0, durationMs: 2000, timelineStartMs: 4000, timelineEndMs: 6000, originalGain: 1 },
    ],
    slotPaths: new Map([[0, "/tmp/a.mp4"], [1, "/tmp/b.mp4"], [2, "/tmp/c.mp4"]]),
    audioStreamCopy: false,
  });
  // 3 路 -an 视频 + 2 路 -vn 独立音频（L-cut 异窗 + timeAnchors 重定时不与画面共用输入）= 5 路
  assert.equal(planLcut.inputArgs.length, 5);
  for (const idx of planLcut.videoFileIndices) assert.equal(planLcut.inputArgs[idx]![0], "-an");
  for (const idx of planLcut.audioFileIndices) {
    assert.ok(!planLcut.videoFileIndices.includes(idx));
    assert.equal(planLcut.inputArgs[idx]![0], "-vn");
  }

  // 3c) stream_copy 单段全长 1:1 配对：共用 1 路无 -an/-vn 输入
  const planCopy1to1 = planMixedRenderInputs({
    fps: 24,
    targetMs: 4000,
    videoRuns: [{ kind: "video", inputSlot: 0, startMs: 0, durationMs: 4000, timelineStartMs: 0, timelineEndMs: 4000, hasTimeAnchors: false }],
    audioRuns: [{ hasAudio: true, inputSlot: 0, startMs: 0, durationMs: 4000, timelineStartMs: 0, timelineEndMs: 4000, originalGain: 1 }],
    slotPaths: new Map([[0, "/tmp/full.mp4"]]),
    audioStreamCopy: true,
  });
  assert.equal(planCopy1to1.inputArgs.length, 1);
  assert.equal(planCopy1to1.streamCopyAudioFileIndex, 0);
  assert.deepEqual(planCopy1to1.inputArgs[0], ["-threads", "1", "-i", "/tmp/full.mp4"]);
});

test("4. L-cut 音画异窗（重编码）+ timeAnchors + 同图复用两处 image_patch：全程零扇出且成片通过质检", { timeout: 90_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-mixed-lcut-"));
  const logFile = path.join(dir, "ffmpeg-calls.jsonl");
  const wrapper = await createRecordingFfmpegWrapper(dir, logFile);
  const runtime = await buildLocalRuntime(dir, (blobs, db) => new LocalRenderPort(db, blobs, () => nowIso, {
    workRoot: path.join(dir, "render"),
    ffmpegPath: wrapper,
  }));
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const convId = runtime.service.createConversation(ownerId, { commandId: newAgentId("cmd"), title: "L-cut与贴片" }).conversation.id;
  const work = seedConfirmedWork(db, nowIso, { ownerId, conversationId: convId });
  const msgId = newAgentId("msg");
  const reqId = newAgentId("req");
  db.prepare(
    `INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,text,references_json,created_seq,created_at,updated_at)
     VALUES(?,?,?,?, 'user','chat','running', '混剪测试', '{"artifacts":[],"proposalIds":[],"runIds":[],"materialBatchIds":[]}', ?, ?, ?)`,
  ).run(msgId, convId, ownerId, reqId, nextSeq(db, "messages", convId), nowIso, nowIso);
  db.prepare(
    `INSERT INTO requests(id,conversation_id,owner_id,command_id,message_id,text,mode,state,queue_seq,execution_epoch,created_at,updated_at)
     VALUES(?,?,?,?,?, '混剪测试','new','running',?,1,?,?)`,
  ).run(reqId, convId, ownerId, "cmd-lcut-1", msgId, nextQueueSeq(db, convId), nowIso, nowIso);

  const talkClip = path.join(dir, "talk.mp4");
  const talkBytes = await makeColorBandsVideo(
    talkClip,
    [{ color: "0x1d4ed8", durationSec: 2.0 }, { color: "0xdc2626", durationSec: 2.0 }],
    { withAudioFreqs: [440, 880] },
  );
  const talkFacts = await probeVideoFile(talkClip);
  const brollClip = path.join(dir, "broll.mp4");
  const brollBytes = await makeColorBandsVideo(brollClip, [{ color: "0x16a34a", durationSec: 3.0 }]);
  const brollFacts = await probeVideoFile(brollClip);
  const stickerBytes = await makePng(path.join(dir, "sticker.png"), "0xfacc15", "160x160");

  const refTalk = seedMedia(db, blobs, convId, work.workId, "口播源", talkBytes, "video/mp4", talkFacts.videoDurationMs);
  const refBroll = seedMedia(db, blobs, convId, work.workId, "空镜源", brollBytes, "video/mp4", brollFacts.videoDurationMs);
  const refSticker = seedMedia(db, blobs, convId, work.workId, "贴片图", stickerBytes, "image/png", null);

  const intent: ToolRenderProject = {
    workId: work.workId,
    title: "L-cut与贴片去扇出",
    scope: "验证异窗音频、分段重定时与双贴片零扇出",
    purpose: "draft",
    inputSources: [refTalk, refBroll, refSticker],
    reviewInputs: [],
    operations: [{
      operationId: "render-lcut",
      outputSlot: "video",
      inputs: [refTalk, refBroll, refSticker],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 640,
        height: 360,
        fps: 24,
        segmentIds: ["l1", "l2", "l3"],
        segments: [
          { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1000, originalGain: 0.9 },
          { kind: "video", inputSlot: 0, startMs: 1000, durationMs: 1000, originalGain: 0.9, pictureSource: { inputSlot: 1, startMs: 0 } },
          {
            kind: "video",
            inputSlot: 0,
            startMs: 2000,
            durationMs: 1000,
            originalGain: 0.9,
            timeAnchors: [{ sourceMs: 0, targetMs: 0 }, { sourceMs: 1200, targetMs: 1000 }],
          },
        ],
        visualPatches: [
          {
            kind: "image_patch",
            inputSlot: 2,
            startMs: 100,
            endMs: 800,
            keyframes: [{ timeMs: 100, x: 0.05, y: 0.05, width: 0.15, height: 0.2 }],
          },
          {
            kind: "image_patch",
            inputSlot: 2,
            startMs: 1500,
            endMs: 2500,
            keyframes: [{ timeMs: 1500, x: 0.75, y: 0.05, width: 0.15, height: 0.2 }],
          },
        ],
      },
      target: finalVideoTarget("L-cut成片"),
    }],
  };

  const probes = await probeRenderInputs(db, blobs, { ownerId, conversationId: convId }, intent);
  const rec = runtime.production!.admitLocalRender(ownerId, convId, { requestId: reqId, messageId: msgId }, intent, probes);
  for (let i = 0; i < 20 && !["succeeded", "failed"].includes(runtime.service.getRun(ownerId, rec.run.id).state); i++) {
    await runtime.worker!.pollOnce();
  }
  const done = runtime.service.getRun(ownerId, rec.run.id);
  assert.equal(done.state, "succeeded", JSON.stringify(done.issue));

  const calls = (await readFile(logFile, "utf8")).trim().split("\n").map(line => JSON.parse(line) as CapturedFfmpegCall);
  assert.equal(calls.length, 1);
  const g = inspectFfmpegGraphFanout(calls[0]!.argv);
  for (const [idx, count] of g.videoRefsByInput) {
    assert.equal(count, 1, `输入 #${idx} 视频扇出必须为 1，实际 ${count}`);
  }
  for (const [idx, count] of g.audioRefsByInput) {
    assert.equal(count, 1, `输入 #${idx} 音频扇出必须为 1，实际 ${count}`);
  }
  // 3 条 -an 视频 + 1 条合并的 -vn 连续原声（0..3s）+ 2 路独立贴片图 = 6 路输入
  assert.equal(g.inputs.length, 6, `应开出 3 视频 + 1 合并原声(-vn) + 2 贴片 = 6 路输入，实际 ${g.inputs.length}`);
  assert.equal(g.inputs[3]!.preArgs[0], "-vn", "跨 3 段画面的合并原声应走独立 -vn 纯音频输入");
});

/**
 * 本地手动启用基准（默认 CI 跳过，需显式设置 FRAME_MIXED_RSS_BENCH=1）：
 * 完整走 LocalRenderPort 真实产品渲染，复现线上 17 段 / 10 源均有音轨 / 多次错序复用 / 旁白 / 主题乐跨两窗 / 8 字卡 / duck+loudnorm。
 * - 默认 profile=480p（854x480@30fps，总长 10.2s）：测 originalGain=1 与 originalGain=0，并分别跑等价旧版共享 -i 对比真实 maxRSS。
 * - 手动 profile=1080p30（1920x1080@30fps，总长 59.856s）：仅跑新版真实产品渲染（绝不跑旧版 1080p 防 OOM），支持 FRAME_MIXED_BENCH_GAIN=1|0|both。
 */
test("5. [手动基准] 17段10源错序复用 + 旁白 + 跨两窗主题乐 + 8字卡 + duck/loudnorm（480p 旧新 maxRSS 对照 / 1080p30 仅新版）", {
  skip: process.env.FRAME_MIXED_RSS_BENCH !== "1",
  timeout: 600_000,
}, async (t: TestContext) => {
  const profile = process.env.FRAME_MIXED_BENCH_PROFILE === "1080p30" ? "1080p30" : "480p";
  const gainMode = process.env.FRAME_MIXED_BENCH_GAIN ?? "both";
  const gainsToRun: Array<0 | 1> = gainMode === "1" ? [1] : gainMode === "0" ? [0] : [1, 0];

  const cfg = profile === "1080p30"
    ? {
        width: 1920,
        height: 1080,
        fps: 30 as const,
        sourceSec: 15.0,
        segDurationsMs: [...Array.from({ length: 16 }, () => 3520), 3536], // 59856 ms
        startPickMs: [10_500, 300, 5_200], // 同源乱序：先尾 -> 再首 -> 再中
        uniqueStartMs: 2_000,
        musicWin0: { offsetMs: 0, timelineStartMs: 0, durationMs: 30_400 },
        musicWin1: { offsetMs: 31_000, timelineStartMs: 29_800, durationMs: 30_056 },
        musicPlayMs: 61_200,
        runLegacyCompare: false,
      }
    : {
        width: 854,
        height: 480,
        fps: 30 as const,
        sourceSec: 6.0,
        segDurationsMs: Array.from({ length: 17 }, () => 600), // 10200 ms
        startPickMs: [4_800, 200, 2_400], // 同源乱序：先尾 -> 再首 -> 再中
        uniqueStartMs: 1_200,
        musicWin0: { offsetMs: 0, timelineStartMs: 0, durationMs: 5_400 },
        musicWin1: { offsetMs: 5_600, timelineStartMs: 5_000, durationMs: 5_200 },
        musicPlayMs: 11_200,
        runLegacyCompare: true,
      };

  const totalTargetMs = cfg.segDurationsMs.reduce((a, b) => a + b, 0);
  const dir = await mkdtemp(path.join(tmpdir(), `frame-mixed-bench-${profile}-`));
  const logFile = path.join(dir, "bench-ffmpeg.jsonl");
  const snapshotCardDir = cfg.runLegacyCompare ? path.join(dir, "cards-snapshot") : undefined;
  const wrapper = await createRecordingFfmpegWrapper(dir, logFile, {
    measureRss: true,
    ...(snapshotCardDir ? { snapshotCardDir } : {}),
  });
  const runtime = await buildLocalRuntime(dir, (blobs, db) => new LocalRenderPort(db, blobs, () => nowIso, {
    workRoot: path.join(dir, "render"),
    ffmpegPath: wrapper,
  }));
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const convId = runtime.service.createConversation(ownerId, { commandId: newAgentId("cmd"), title: `基准-${profile}` }).conversation.id;
  const work = seedConfirmedWork(db, nowIso, { ownerId, conversationId: convId });
  const sizeStr = `${cfg.width}x${cfg.height}`;

  // 合成 10 条互不相同的无版权纹理音视频源（全部带 48kHz 立体声 AAC 音轨）
  const sourceRefs: Extract<InputRef, { kind: "artifact_revision" }>[] = [];
  const generators = ["testsrc2", "smptehdbars", "rgbtestsrc", "testsrc", "yuvtestsrc"];
  for (let s = 0; s < 10; s++) {
    const clipFile = path.join(dir, `src-${s}.mp4`);
    const gen = generators[s % generators.length]!;
    const toneHz = 280 + s * 45;
    await runExec("ffmpeg", [
      "-nostdin", "-y", "-v", "error",
      "-f", "lavfi", "-i", `${gen}=s=${sizeStr}:r=${cfg.fps}:d=${cfg.sourceSec.toFixed(3)}`,
      "-f", "lavfi", "-i", `sine=frequency=${toneHz}:sample_rate=48000:duration=${cfg.sourceSec.toFixed(3)}`,
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest",
      clipFile,
    ]);
    const facts = await probeVideoFile(clipFile);
    const bytes = await readFile(clipFile);
    sourceRefs.push(seedMedia(db, blobs, convId, work.workId, `合成源-${s}`, bytes, "video/mp4", facts.videoDurationMs));
  }

  const narDurSec = (totalTargetMs - 200) / 1000;
  const narBytes = await makeWav(path.join(dir, "narration.wav"), 520, narDurSec);
  const bgmBytes = await makeWav(path.join(dir, "theme-bgm.wav"), 240, (cfg.musicPlayMs + 500) / 1000);
  const refNar = seedMedia(db, blobs, convId, work.workId, "合成旁白", narBytes, "audio/wav", Math.round(narDurSec * 1000));
  const refBgm = seedMedia(db, blobs, convId, work.workId, "合成主题乐", bgmBytes, "audio/wav", cfg.musicPlayMs + 500);

  // 17 段使用全部 10 源，且源 0/1 各错序复用 3 次、源 2/3/4 各错序复用 2 次（无相邻同源合并，实际 17 条 videoRuns）
  const slotOrder = [0, 1, 2, 3, 4, 5, 0, 6, 7, 1, 8, 2, 9, 3, 0, 4, 1];
  const slotTotalUses = new Map<number, number>();
  for (const s of slotOrder) slotTotalUses.set(s, (slotTotalUses.get(s) ?? 0) + 1);

  const cardSpan = Math.floor((totalTargetMs - 400) / 8);
  const dataCards = Array.from({ length: 8 }, (_, idx) => ({
    id: `bench-dc-${idx + 1}`,
    startMs: 200 + idx * cardSpan,
    endMs: 200 + idx * cardSpan + Math.max(400, Math.floor(cardSpan * 0.72)),
    label: `指标 #${idx + 1}`,
    value: `${(idx + 1) * 12}%`,
    unit: "合成",
    placement: "auto" as const,
  })) as [
    import("../src/shared/agent/generated/contracts.js").TimedDataCard,
    ...import("../src/shared/agent/generated/contracts.js").TimedDataCard[],
  ];

  const allInputs: [
    Extract<InputRef, { kind: "artifact_revision" }>,
    ...Extract<InputRef, { kind: "artifact_revision" }>[],
  ] = [sourceRefs[0]!, ...sourceRefs.slice(1), refNar, refBgm];
  const narSlot = 10;
  const bgmSlot = 11;
  const results: Array<Record<string, unknown>> = [];
  let reqCounter = 0;
  let prevCallCount = 0;

  for (const originalGain of gainsToRun) {
    reqCounter += 1;
    db.prepare("UPDATE requests SET state = 'completed' WHERE conversation_id = ? AND state = 'running'").run(convId);
    const msgId = newAgentId("msg");
    const reqId = newAgentId("req");
    db.prepare(
      `INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,text,references_json,created_seq,created_at,updated_at)
       VALUES(?,?,?,?, 'user','chat','running', '基准渲染', '{"artifacts":[],"proposalIds":[],"runIds":[],"materialBatchIds":[]}', ?, ?, ?)`,
    ).run(msgId, convId, ownerId, reqId, nextSeq(db, "messages", convId), nowIso, nowIso);
    db.prepare(
      `INSERT INTO requests(id,conversation_id,owner_id,command_id,message_id,text,mode,state,queue_seq,execution_epoch,created_at,updated_at)
       VALUES(?,?,?,?,?, '基准渲染','new','running',?,1,?,?)`,
    ).run(reqId, convId, ownerId, `cmd-bench-${reqCounter}`, msgId, nextQueueSeq(db, convId), nowIso, nowIso);

    const slotSeen = new Map<number, number>();
    const segments = slotOrder.map((inputSlot, idx) => {
      const seen = slotSeen.get(inputSlot) ?? 0;
      slotSeen.set(inputSlot, seen + 1);
      const isReused = (slotTotalUses.get(inputSlot) ?? 1) > 1;
      const startMs = isReused ? cfg.startPickMs[seen % cfg.startPickMs.length]! : cfg.uniqueStartMs;
      return {
        kind: "video" as const,
        inputSlot,
        startMs,
        durationMs: cfg.segDurationsMs[idx]!,
        originalGain,
      };
    });

    const intent: ToolRenderProject = {
      workId: work.workId,
      title: `基准-${profile}-gain${originalGain}`,
      scope: "本地真实产品渲染基准",
      purpose: "draft",
      inputSources: allInputs,
      reviewInputs: [],
      operations: [{
        operationId: `render-bench-g${originalGain}`,
        outputSlot: "video",
        inputs: allInputs,
        parameters: {
          assembly: "mixed_concat",
          format: "mp4",
          width: cfg.width,
          height: cfg.height,
          fps: cfg.fps,
          segmentIds: slotOrder.map((_, idx) => `seg-${idx + 1}`) as [string, ...string[]],
          segments: segments as Extract<ToolRenderProject["operations"][number]["parameters"], { assembly: "mixed_concat" }>["segments"],
          narration: { inputSlot: narSlot, timelineStartMs: 0, gain: 0.9 },
          music: {
            inputSlot: bgmSlot,
            sourceStartMs: 0,
            sourceDurationMs: cfg.musicPlayMs,
            timelineStartMs: 0,
            playDurationMs: cfg.musicPlayMs,
            repeat: false,
            gain: 0.28,
            fadeInMs: 300,
            fadeOutMs: 400,
            duckUnderNarration: true,
            windows: [cfg.musicWin0, cfg.musicWin1],
          },
          audioMix: {
            preset: "dialogue_first",
            duckMusicUnderOriginal: originalGain > 0,
            duckDepthDb: 14,
            dialogueEnhance: true,
            cutCrossfadeMs: 20,
            targetLufs: -16,
          },
          dataCards,
        },
        target: finalVideoTarget(`基准成片-${profile}-g${originalGain}`),
      }],
    };

    const probes = await probeRenderInputs(db, blobs, { ownerId, conversationId: convId }, intent);
    const receipt = runtime.production!.admitLocalRender(ownerId, convId, { requestId: reqId, messageId: msgId }, intent, probes);
    for (let i = 0; i < 40 && !["succeeded", "failed"].includes(runtime.service.getRun(ownerId, receipt.run.id).state); i++) {
      await runtime.worker!.pollOnce();
    }
    const done = runtime.service.getRun(ownerId, receipt.run.id);
    assert.equal(done.state, "succeeded", JSON.stringify(done.issue));

    const allCalls = (await readFile(logFile, "utf8")).trim().split("\n").map(line => JSON.parse(line) as CapturedFfmpegCall);
    const runCalls = allCalls.slice(prevCallCount);
    prevCallCount = allCalls.length;
    assert.ok(runCalls.length >= 1, "至少应记录 1 次渲染 ffmpeg 调用");
    const finalCall = runCalls.at(-1)!;
    const newGraph = inspectFfmpegGraphFanout(finalCall.argv);
    const newMaxVideoFanout = Math.max(0, ...runCalls.flatMap(c => [...inspectFfmpegGraphFanout(c.argv).videoRefsByInput.values()]));
    const newMaxAudioFanout = Math.max(0, ...runCalls.flatMap(c => [...inspectFfmpegGraphFanout(c.argv).audioRefsByInput.values()]));
    assert.equal(newMaxVideoFanout, 1, "新版真实产品渲染视频扇出必须为 1");
    assert.equal(newMaxAudioFanout, 1, "新版真实产品渲染音频扇出必须为 1");
    for (const c of runCalls) {
      const cg = inspectFfmpegGraphFanout(c.argv);
      for (const vIdx of cg.videoRefsByInput.keys()) {
        assert.equal(cg.audioRefsByInput.has(vIdx), false, `重编码多段输入 #${vIdx} 禁止音画绑定同一 -i`);
      }
    }
    const peakMaxRssBytes = Math.max(0, ...runCalls.map(c => c.maxRssBytes ?? 0));
    const peakFootprintBytes = Math.max(0, ...runCalls.map(c => c.peakFootprintBytes ?? 0));
    const totalElapsedMs = runCalls.reduce((sum, c) => sum + (c.elapsedMs ?? 0), 0);
    const maxStageVideoInputs = Math.max(0, ...runCalls.map(c => inspectFfmpegGraphFanout(c.argv).videoRefsByInput.size));

    const row: Record<string, unknown> = {
      profile,
      resolution: sizeStr,
      fps: cfg.fps,
      durationMs: totalTargetMs,
      originalGain,
      stageCalls: runCalls.length,
      maxStageVideoInputs,
      newInputs: newGraph.inputs.length,
      newMaxVideoFanout,
      newMaxAudioFanout,
      newElapsedMs: totalElapsedMs,
      newMaxRssMiB: peakMaxRssBytes ? Number((peakMaxRssBytes / (1024 * 1024)).toFixed(1)) : null,
      newPeakFootprintMiB: peakFootprintBytes ? Number((peakFootprintBytes / (1024 * 1024)).toFixed(1)) : null,
    };

    if (cfg.runLegacyCompare && runCalls.length === 1) {
      const legacyOut = path.join(dir, `legacy-g${originalGain}.mp4`);
      const legacyArgv = rewriteArgvToLegacySharedInputs(finalCall.argv, legacyOut, snapshotCardDir);
      const legacyGraph = inspectFfmpegGraphFanout(legacyArgv);
      const legacyRun = await runTimedRawFfmpeg(legacyArgv);
      row.legacyInputs = legacyGraph.inputs.length;
      row.legacyMaxVideoFanout = Math.max(0, ...legacyGraph.videoRefsByInput.values());
      row.legacyMaxAudioFanout = Math.max(0, ...legacyGraph.audioRefsByInput.values());
      row.legacyElapsedMs = legacyRun.elapsedMs;
      row.legacyMaxRssMiB = legacyRun.maxRssBytes ? Number((legacyRun.maxRssBytes / (1024 * 1024)).toFixed(1)) : null;
      row.legacyPeakFootprintMiB = legacyRun.peakFootprintBytes ? Number((legacyRun.peakFootprintBytes / (1024 * 1024)).toFixed(1)) : null;
      if (peakMaxRssBytes && legacyRun.maxRssBytes) {
        row.rssDeltaPct = Number((((peakMaxRssBytes - legacyRun.maxRssBytes) / legacyRun.maxRssBytes) * 100).toFixed(1));
      }
      if (peakFootprintBytes && legacyRun.peakFootprintBytes) {
        row.peakFootprintDeltaPct = Number((((peakFootprintBytes - legacyRun.peakFootprintBytes) / legacyRun.peakFootprintBytes) * 100).toFixed(1));
      }
    }

    results.push(row);
  }

  console.log("MIXED_RSS_BENCH_RESULT=" + JSON.stringify(results, null, 2));
});

test("6. 负荷分流与磁盘并发预检纯逻辑：按画面层/像素/解码负荷分流且拦截并发临时文件超量", async () => {
  const mkRuns = (count: number, srcW: number, srcH: number, durationMs = 2000) =>
    Array.from({ length: count }, (_, i) => ({
      kind: "video" as const,
      inputSlot: i % 5,
      startMs: (i % 3) * 500,
      durationMs,
      timelineStartMs: i * durationMs,
      timelineEndMs: (i + 1) * durationMs,
      hasTimeAnchors: false,
      frames: Math.round((durationMs / 1000) * 30),
      sourceWidth: srcW,
      sourceHeight: srcH,
    }));

  // 6a) 小片保持 direct
  const smallPlan = planMixedRenderStrategy({
    width: 640,
    height: 360,
    fps: 24,
    targetMs: 7000,
    videoRuns: mkRuns(7, 640, 360, 1000),
    audioStreamCopy: false,
    audibleAudioRunCount: 0,
    hasMusic: true,
    hasNarration: true,
    hasLoudnorm: false,
    hasSidechain: true,
    lipOverlayCount: 0,
    visualPatchCount: 0,
    dataCardCount: 1,
    burnInSubtitles: false,
    hasSubtitleWindows: false,
  });
  assert.equal(smallPlan.mode, "direct");
  assert.equal(smallPlan.batches.length, 0);
  assert.equal(smallPlan.estimatedStageTempBytes, 0);

  // 6b) 单段 stream_copy 永远直出
  const singleCopyPlan = planMixedRenderStrategy({
    width: 1920,
    height: 1080,
    fps: 30,
    targetMs: 30_000,
    videoRuns: mkRuns(1, 3840, 2160, 30_000),
    audioStreamCopy: true,
    audibleAudioRunCount: 1,
    hasMusic: false,
    hasNarration: false,
    hasLoudnorm: false,
    hasSidechain: false,
    lipOverlayCount: 0,
    visualPatchCount: 0,
    dataCardCount: 0,
    burnInSubtitles: false,
    hasSubtitleWindows: false,
  });
  assert.equal(singleCopyPlan.mode, "direct");

  // 6c) 高像素解码负荷 + 无后置画面层 -> 优先更轻量 staged_copy
  const hdNoLayerPlan = planMixedRenderStrategy({
    width: 1920,
    height: 1080,
    fps: 30,
    targetMs: 34_000,
    videoRuns: mkRuns(17, 1920, 1080, 2000),
    audioStreamCopy: false,
    audibleAudioRunCount: 17,
    hasMusic: true,
    hasNarration: true,
    hasLoudnorm: true,
    hasSidechain: true,
    lipOverlayCount: 0,
    visualPatchCount: 0,
    dataCardCount: 0,
    burnInSubtitles: false,
    hasSubtitleWindows: false,
  });
  assert.equal(hdNoLayerPlan.mode, "staged_copy");
  assert.ok(hdNoLayerPlan.batches.length >= 6);
  assert.ok(hdNoLayerPlan.batches.every(b => b.runIndices.length <= 3));
  assert.deepEqual(hdNoLayerPlan.batches.flatMap(b => b.runIndices), Array.from({ length: 17 }, (_, i) => i));

  // 6d) 同高负荷 + 含字卡后置画面层 -> staged_lossless，且无损预估高于 staged_copy
  const hdWithCardsPlan = planMixedRenderStrategy({
    width: 1920,
    height: 1080,
    fps: 30,
    targetMs: 34_000,
    videoRuns: mkRuns(17, 1920, 1080, 2000),
    audioStreamCopy: false,
    audibleAudioRunCount: 17,
    hasMusic: true,
    hasNarration: true,
    hasLoudnorm: true,
    hasSidechain: true,
    lipOverlayCount: 0,
    visualPatchCount: 0,
    dataCardCount: 8,
    burnInSubtitles: false,
    hasSubtitleWindows: false,
  });
  assert.equal(hdWithCardsPlan.mode, "staged_lossless");
  assert.ok(hdWithCardsPlan.batches.every(b => b.runIndices.length <= 3));
  assert.ok(hdWithCardsPlan.estimatedStageTempBytes > hdNoLayerPlan.estimatedStageTempBytes);
  assert.ok(hdWithCardsPlan.estimatedStagePeakMiB < hdWithCardsPlan.estimatedDirectPeakMiB);

  // 6e) 4K 源输出 1080p：单段解码负荷大，自动收紧为每批 1 段
  const fourKPlan = planMixedRenderStrategy({
    width: 1920,
    height: 1080,
    fps: 30,
    targetMs: 12_000,
    videoRuns: mkRuns(4, 3840, 2160, 3000),
    audioStreamCopy: false,
    audibleAudioRunCount: 0,
    hasMusic: false,
    hasNarration: false,
    hasLoudnorm: false,
    hasSidechain: false,
    lipOverlayCount: 0,
    visualPatchCount: 0,
    dataCardCount: 1,
    burnInSubtitles: false,
    hasSubtitleWindows: false,
  });
  assert.equal(fourKPlan.mode, "staged_lossless");
  assert.ok(fourKPlan.batches.every(b => b.runIndices.length === 1), "4K 源分批应严格限制每批 1 路解码");

  // 6f) 磁盘余量预检 + 同 workRoot 并发临时文件超量拦截与释放
  const fakeWorkRoot = "/tmp/frame-stage-disk-unit-test";
  const lowDisk = await reserveMixedStageDiskSpace({
    workRoot: fakeWorkRoot,
    attemptId: "att-low",
    dirToCheck: fakeWorkRoot,
    estimatedTempBytes: 200 * 1024 * 1024,
    estimatedOutputBytes: 50 * 1024 * 1024,
    minFreeMarginBytes: 128 * 1024 * 1024,
    maxConcurrentTempBytes: 1024 * 1024 * 1024,
    statfsImpl: async () => ({ bavail: 100, bsize: 1024 * 1024 }),
  });
  assert.equal(lowDisk.ok, false);

  const first = await reserveMixedStageDiskSpace({
    workRoot: fakeWorkRoot,
    attemptId: "att-1",
    dirToCheck: fakeWorkRoot,
    estimatedTempBytes: 300 * 1024 * 1024,
    estimatedOutputBytes: 40 * 1024 * 1024,
    minFreeMarginBytes: 64 * 1024 * 1024,
    maxConcurrentTempBytes: 500 * 1024 * 1024,
    statfsImpl: async () => ({ bavail: 4096, bsize: 1024 * 1024 }),
  });
  assert.equal(first.ok, true);
  try {
    const secondBlocked = await reserveMixedStageDiskSpace({
      workRoot: fakeWorkRoot,
      attemptId: "att-2",
      dirToCheck: fakeWorkRoot,
      estimatedTempBytes: 300 * 1024 * 1024,
      estimatedOutputBytes: 40 * 1024 * 1024,
      minFreeMarginBytes: 64 * 1024 * 1024,
      maxConcurrentTempBytes: 500 * 1024 * 1024,
      statfsImpl: async () => ({ bavail: 4096, bsize: 1024 * 1024 }),
    });
    assert.equal(secondBlocked.ok, false, "并发总临时空间超过上限必须拒绝");
  } finally {
    if (first.ok) first.reservation.release();
  }
  const secondAfterRelease = await reserveMixedStageDiskSpace({
    workRoot: fakeWorkRoot,
    attemptId: "att-2",
    dirToCheck: fakeWorkRoot,
    estimatedTempBytes: 300 * 1024 * 1024,
    estimatedOutputBytes: 40 * 1024 * 1024,
    minFreeMarginBytes: 64 * 1024 * 1024,
    maxConcurrentTempBytes: 500 * 1024 * 1024,
    statfsImpl: async () => ({ bavail: 4096, bsize: 1024 * 1024 }),
  });
  assert.equal(secondAfterRelease.ok, true, "前序释放后并发预留应恢复放行");
  if (secondAfterRelease.ok) secondAfterRelease.reservation.release();
});

test("7. HD 高压大图端到端：staged_lossless（含字卡+原声混音）与 staged_copy（无后置画面层）及磁盘超限拒载", { timeout: 180_000 }, async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "frame-mixed-staged-hd-"));
  const logFile = path.join(dir, "ffmpeg-calls.jsonl");
  const wrapper = await createRecordingFfmpegWrapper(dir, logFile);
  const renderRoot = path.join(dir, "render");
  const runtime = await buildLocalRuntime(dir, (blobs, db) => new LocalRenderPort(db, blobs, () => nowIso, {
    workRoot: renderRoot,
    ffmpegPath: wrapper,
  }));
  t.after(async () => {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  });

  const db = runtime.database;
  const blobs = runtime.production!.blobs;
  const convId = runtime.service.createConversation(ownerId, { commandId: newAgentId("cmd"), title: "HD分批渲染" }).conversation.id;
  const work = seedConfirmedWork(db, nowIso, { ownerId, conversationId: convId });
  let reqSeq = 0;
  const nextReq = () => {
    reqSeq += 1;
    db.prepare("UPDATE requests SET state = 'completed' WHERE conversation_id = ? AND state = 'running'").run(convId);
    const msgId = newAgentId("msg");
    const reqId = newAgentId("req");
    db.prepare(
      `INSERT INTO messages(id,conversation_id,owner_id,request_id,role,kind,state,text,references_json,created_seq,created_at,updated_at)
       VALUES(?,?,?,?, 'user','chat','running', 'HD分批测试', '{"artifacts":[],"proposalIds":[],"runIds":[],"materialBatchIds":[]}', ?, ?, ?)`,
    ).run(msgId, convId, ownerId, reqId, nextSeq(db, "messages", convId), nowIso, nowIso);
    db.prepare(
      `INSERT INTO requests(id,conversation_id,owner_id,command_id,message_id,text,mode,state,queue_seq,execution_epoch,created_at,updated_at)
       VALUES(?,?,?,?,?, 'HD分批测试','new','running',?,1,?,?)`,
    ).run(reqId, convId, ownerId, `cmd-hd-${reqSeq}`, msgId, nextQueueSeq(db, convId), nowIso, nowIso);
    return { requestId: reqId, messageId: msgId };
  };

  // 2 条 1080p 有声色带源（各自带不同颜色与正弦频率），拼 8 段错序复用触发 1080p 高解码负荷（>800 MiB）
  const clipA = path.join(dir, "hd-a.mp4");
  const bytesA = await makeColorBandsVideo(
    clipA,
    [{ color: "0x1d4ed8", durationSec: 1.0 }, { color: "0xdc2626", durationSec: 1.0 }],
    { fps: 30, size: "1920x1080", withAudioFreqs: [440, 920] },
  );
  const clipB = path.join(dir, "hd-b.mp4");
  const bytesB = await makeColorBandsVideo(
    clipB,
    [{ color: "0x16a34a", durationSec: 1.0 }, { color: "0xeab308", durationSec: 1.0 }],
    { fps: 30, size: "1920x1080", withAudioFreqs: [660, 1280] },
  );
  const factsA = await probeVideoFile(clipA);
  const factsB = await probeVideoFile(clipB);
  const refA = seedMedia(db, blobs, convId, work.workId, "HD源A", bytesA, "video/mp4", factsA.videoDurationMs);
  const refB = seedMedia(db, blobs, convId, work.workId, "HD源B", bytesB, "video/mp4", factsB.videoDurationMs);

  const hdSegments = [
    { kind: "video" as const, inputSlot: 0, startMs: 1100, durationMs: 500, originalGain: 1 }, // 0.0-0.5s: A红 920Hz
    { kind: "video" as const, inputSlot: 1, startMs: 100, durationMs: 500, originalGain: 1 },  // 0.5-1.0s: B绿 660Hz
    { kind: "video" as const, inputSlot: 0, startMs: 100, durationMs: 500, originalGain: 1 },  // 1.0-1.5s: A蓝 440Hz
    { kind: "video" as const, inputSlot: 1, startMs: 1100, durationMs: 500, originalGain: 1 }, // 1.5-2.0s: B黄 1280Hz
    { kind: "video" as const, inputSlot: 0, startMs: 1100, durationMs: 500, originalGain: 1 }, // 2.0-2.5s: A红 920Hz
    { kind: "video" as const, inputSlot: 1, startMs: 100, durationMs: 500, originalGain: 1 },  // 2.5-3.0s: B绿 660Hz
    { kind: "video" as const, inputSlot: 0, startMs: 100, durationMs: 500, originalGain: 1 },  // 3.0-3.5s: A蓝 440Hz
    { kind: "video" as const, inputSlot: 1, startMs: 1100, durationMs: 500, originalGain: 1 }, // 3.5-4.0s: B黄 1280Hz
  ] as Extract<ToolRenderProject["operations"][number]["parameters"], { assembly: "mixed_concat" }>["segments"];
  const segIds = hdSegments.map((_, i) => `hd-${i + 1}`) as [string, ...string[]];

  // 7a) staged_lossless：1080p 8 段 + 字卡（有后置画面层）
  const intentLossless: ToolRenderProject = {
    workId: work.workId,
    title: "HD无损分批含字卡",
    scope: "验证 staged_lossless 降低单次解码路数并精确对齐像素与声音",
    purpose: "draft",
    inputSources: [refA, refB],
    reviewInputs: [],
    operations: [{
      operationId: "render-hd-lossless",
      outputSlot: "video",
      inputs: [refA, refB],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 1920,
        height: 1080,
        fps: 30,
        segmentIds: segIds,
        segments: hdSegments,
        dataCards: [{ id: "hd-card-1", startMs: 500, endMs: 2500, label: "清晰度", value: "1080p", placement: "top_left" }],
      },
      target: finalVideoTarget("HD无损分批成片"),
    }],
  };
  const probesLossless = await probeRenderInputs(db, blobs, { ownerId, conversationId: convId }, intentLossless);
  const recLossless = runtime.production!.admitLocalRender(ownerId, convId, nextReq(), intentLossless, probesLossless);
  for (let i = 0; i < 30 && !["succeeded", "failed"].includes(runtime.service.getRun(ownerId, recLossless.run.id).state); i++) {
    await runtime.worker!.pollOnce();
  }
  const doneLossless = runtime.service.getRun(ownerId, recLossless.run.id);
  assert.equal(doneLossless.state, "succeeded", JSON.stringify(doneLossless.issue));

  const callsAfter7a = (await readFile(logFile, "utf8")).trim().split("\n").map(line => JSON.parse(line) as CapturedFfmpegCall);
  assert.ok(callsAfter7a.length >= 3, `1080p 8段含字卡应走多阶段分批，实际调用 ${callsAfter7a.length} 次`);
  const stage1Calls7a = callsAfter7a.slice(0, -1);
  const stage2Call7a = callsAfter7a.at(-1)!;
  for (const sc of stage1Calls7a) {
    const sg = inspectFfmpegGraphFanout(sc.argv);
    assert.ok(sg.videoRefsByInput.size <= 3, `无损分批单次最多开 3 路 1080p 解码，实际 ${sg.videoRefsByInput.size}`);
    assert.equal(sg.hasInputSeekSs, false);
    assert.equal(sg.hasGlobalCopyts, false);
    assert.ok(sc.argv.includes("-qp") && sc.argv.includes("0"), "无损中间流必须使用无损编码");
  }
  const stage2Graph7a = inspectFfmpegGraphFanout(stage2Call7a.argv);
  assert.equal(stage2Call7a.argv.includes("concat"), true, "末段必须通过 concat 单路拼接中间流");
  assert.equal(stage2Graph7a.inputs[0]!.preArgs.includes("-reinit_filter"), true);
  assert.equal(stage2Graph7a.videoRefsByInput.get(0), 1);

  const out7aRef = doneLossless.outputRevisions.at(-1)!;
  const out7aRev = runtime.service.readRevision(ownerId, out7aRef.artifactId, out7aRef.revisionId);
  assert.equal(out7aRev.content.format, "media");
  const out7aFile = runtime.service.readBlob(ownerId, out7aRev.content.blobId).path;
  // 跨批次像素（中心避开 top_left 字卡）+ 音频频率校验
  const p0 = await sampleCenterRgb(out7aFile, 0.25); // A红
  const p3 = await sampleCenterRgb(out7aFile, 1.75); // B黄（跨入第2批）
  const p6 = await sampleCenterRgb(out7aFile, 3.25); // A蓝（跨入第3批）
  assert.ok(p0[0] > 180 && p0[2] < 70, `段0应为红，实际 ${p0}`);
  assert.ok(p3[0] > 180 && p3[1] > 140 && p3[2] < 60, `段3应为黄，实际 ${p3}`);
  assert.ok(p6[0] < 70 && p6[2] > 170, `段6应为蓝，实际 ${p6}`);
  const rms920 = await measureBandRms(out7aFile, 0.1, 0.3, 920);
  const rms440At0 = await measureBandRms(out7aFile, 0.1, 0.3, 440);
  assert.ok(rms920 > rms440At0 * 3, `段0原声应为 920Hz 主导（920=${rms920}, 440=${rms440At0}）`);
  const rms440At6 = await measureBandRms(out7aFile, 3.1, 0.3, 440);
  const rms1280At6 = await measureBandRms(out7aFile, 3.1, 0.3, 1280);
  assert.ok(rms440At6 > rms1280At6 * 3, `段6原声应为 440Hz 主导（440=${rms440At6}, 1280=${rms1280At6}）`);

  // 7b) staged_copy：同 1080p 8 段但无后置画面层 -> 分批直出 + 末段 -c:v copy 单路拼接
  const intentCopy: ToolRenderProject = {
    workId: work.workId,
    title: "HD轻量无层分批直出",
    scope: "验证无后置画面层走 staged_copy 末段 -c:v copy",
    purpose: "draft",
    inputSources: [refA, refB],
    reviewInputs: [],
    operations: [{
      operationId: "render-hd-copy",
      outputSlot: "video",
      inputs: [refA, refB],
      parameters: {
        assembly: "mixed_concat",
        format: "mp4",
        width: 1920,
        height: 1080,
        fps: 30,
        segmentIds: segIds,
        segments: hdSegments,
      },
      target: finalVideoTarget("HD轻量分批成片"),
    }],
  };
  const probesCopy = await probeRenderInputs(db, blobs, { ownerId, conversationId: convId }, intentCopy);
  const recCopy = runtime.production!.admitLocalRender(ownerId, convId, nextReq(), intentCopy, probesCopy);
  for (let i = 0; i < 30 && !["succeeded", "failed"].includes(runtime.service.getRun(ownerId, recCopy.run.id).state); i++) {
    await runtime.worker!.pollOnce();
  }
  const doneCopy = runtime.service.getRun(ownerId, recCopy.run.id);
  assert.equal(doneCopy.state, "succeeded", JSON.stringify(doneCopy.issue));
  const callsAfter7b = (await readFile(logFile, "utf8")).trim().split("\n").map(line => JSON.parse(line) as CapturedFfmpegCall);
  const calls7b = callsAfter7b.slice(callsAfter7a.length);
  assert.ok(calls7b.length >= 4, `1080p 8段无后置层应分批后末段 copy，实际 ${calls7b.length} 次`);
  const final7bArgv = calls7b.at(-1)!.argv;
  const cvPos = final7bArgv.indexOf("-c:v");
  assert.equal(cvPos >= 0 ? final7bArgv[cvPos + 1] : null, "copy", "无后置画面层的分批末段应走 -c:v copy");
  const out7bRef = doneCopy.outputRevisions.at(-1)!;
  const out7bRev = runtime.service.readRevision(ownerId, out7bRef.artifactId, out7bRef.revisionId);
  assert.equal(out7bRev.content.format, "media");
  const out7bFile = runtime.service.readBlob(ownerId, out7bRev.content.blobId).path;
  const c0 = await sampleCenterRgb(out7bFile, 0.25);
  const c7 = await sampleCenterRgb(out7bFile, 3.75);
  assert.ok(c0[0] > 180 && c0[2] < 70, `staged_copy 段0应为红，实际 ${c0}`);
  assert.ok(c7[0] > 180 && c7[1] > 140 && c7[2] < 60, `staged_copy 段7应为黄，实际 ${c7}`);

  // 7c) 磁盘临时预算超限拒载：收紧上限后高压任务如实 failed 且不留脏临时文件，无关小片直出不受影响
  const prevLimit = process.env.FRAME_MIXED_STAGE_MAX_TEMP_BYTES;
  process.env.FRAME_MIXED_STAGE_MAX_TEMP_BYTES = "1024";
  try {
    const recBlocked = runtime.production!.admitLocalRender(ownerId, convId, nextReq(), intentLossless, probesLossless);
    for (let i = 0; i < 20 && !["succeeded", "failed"].includes(runtime.service.getRun(ownerId, recBlocked.run.id).state); i++) {
      await runtime.worker!.pollOnce();
    }
    const doneBlocked = runtime.service.getRun(ownerId, recBlocked.run.id);
    assert.equal(doneBlocked.state, "failed");
    assert.match(JSON.stringify(doneBlocked.issue), /磁盘|临时空间|空间不足/);

    // 紧缩临时预算期间，低负荷小片仍走 direct 直出不受分批限制影响
    const smallDirectIntent: ToolRenderProject = {
      workId: work.workId,
      title: "小片直出回归",
      scope: "验证小片直出不受分批磁盘门槛影响",
      purpose: "draft",
      inputSources: [refA],
      reviewInputs: [],
      operations: [{
        operationId: "render-small-direct",
        outputSlot: "video",
        inputs: [refA],
        parameters: {
          assembly: "mixed_concat",
          format: "mp4",
          width: 640,
          height: 360,
          fps: 30,
          segmentIds: ["sm-1"],
          segments: [{ kind: "video", inputSlot: 0, startMs: 100, durationMs: 500, originalGain: 1 }],
        },
        target: finalVideoTarget("小片直出成片"),
      }],
    };
    const probesSmall = await probeRenderInputs(db, blobs, { ownerId, conversationId: convId }, smallDirectIntent);
    const recSmall = runtime.production!.admitLocalRender(ownerId, convId, nextReq(), smallDirectIntent, probesSmall);
    for (let i = 0; i < 20 && !["succeeded", "failed"].includes(runtime.service.getRun(ownerId, recSmall.run.id).state); i++) {
      await runtime.worker!.pollOnce();
    }
    const doneSmall = runtime.service.getRun(ownerId, recSmall.run.id);
    assert.equal(doneSmall.state, "succeeded", JSON.stringify(doneSmall.issue));
  } finally {
    if (prevLimit === undefined) delete process.env.FRAME_MIXED_STAGE_MAX_TEMP_BYTES;
    else process.env.FRAME_MIXED_STAGE_MAX_TEMP_BYTES = prevLimit;
  }

  // 确认已完成/已失败的尝试目录均已清理，无 stage-chunks 残留
  const leftover = await runExec("find", [renderRoot, "-name", "stage-chunks"]).catch(() => ({ stdout: "" }));
  assert.equal(leftover.stdout.trim(), "", `不应残留 stage-chunks 临时目录，实际：${leftover.stdout}`);
});

test("8. 分批磁盘预留反例与修复：并发TOCTOU、串行计入输出、取消默认2GiB硬顶、刷新不双算、取消不复活及临时清理", async (t: TestContext) => {
  const MiB = 1024 * 1024;
  const GiB = 1024 * MiB;
  const rootPrefix = `/tmp/frame-stage-disk-rework-${newAgentId("r")}`;

  // ① 反例 1：同根目录 statfs=170MiB，余量 1MiB，Promise.all 并发两单各 100 临时 + 20 输出，绝不可双双准入。
  {
    const root = `${rootPrefix}-race`;
    const delayedStatfs = async () => {
      await new Promise(resolve => setTimeout(resolve, 15));
      return { bavail: 170, bsize: MiB };
    };
    const [r1, r2] = await Promise.all([
      reserveMixedStageDiskSpace({
        workRoot: root,
        attemptId: "race-1",
        dirToCheck: root,
        estimatedTempBytes: 100 * MiB,
        estimatedOutputBytes: 20 * MiB,
        minFreeMarginBytes: 1 * MiB,
        statfsImpl: delayedStatfs,
      }),
      reserveMixedStageDiskSpace({
        workRoot: root,
        attemptId: "race-2",
        dirToCheck: root,
        estimatedTempBytes: 100 * MiB,
        estimatedOutputBytes: 20 * MiB,
        minFreeMarginBytes: 1 * MiB,
        statfsImpl: delayedStatfs,
      }),
    ]);
    try {
      const admitted = [r1, r2].filter(r => r.ok);
      assert.equal(admitted.length, 1, "并发两单合计 240MiB+1MiB 余量超过 170MiB，只能准入 1 单");
    } finally {
      if (r1.ok) r1.reservation.release();
      if (r2.ok) r2.reservation.release();
    }
  }

  // ② 反例 2：同根目录 statfs=170MiB，余量 1MiB，串行两单各 60 临时 + 35 输出（合计 190+1 > 170），第二单必拒。
  {
    const root = `${rootPrefix}-serial-output`;
    const statfs170 = async () => ({ bavail: 170, bsize: MiB });
    const s1 = await reserveMixedStageDiskSpace({
      workRoot: root,
      attemptId: "serial-1",
      dirToCheck: root,
      estimatedTempBytes: 60 * MiB,
      estimatedOutputBytes: 35 * MiB,
      minFreeMarginBytes: 1 * MiB,
      statfsImpl: statfs170,
    });
    assert.equal(s1.ok, true);
    try {
      const s2 = await reserveMixedStageDiskSpace({
        workRoot: root,
        attemptId: "serial-2",
        dirToCheck: root,
        estimatedTempBytes: 60 * MiB,
        estimatedOutputBytes: 35 * MiB,
        minFreeMarginBytes: 1 * MiB,
        statfsImpl: statfs170,
      });
      if (s2.ok) s2.reservation.release();
      assert.equal(s2.ok, false, "串行在途预留必须计入输出需求，第二单不得准入");
    } finally {
      if (s1.ok) s1.reservation.release();
    }
    const s2After = await reserveMixedStageDiskSpace({
      workRoot: root,
      attemptId: "serial-2",
      dirToCheck: root,
      estimatedTempBytes: 60 * MiB,
      estimatedOutputBytes: 35 * MiB,
      minFreeMarginBytes: 1 * MiB,
      statfsImpl: statfs170,
    });
    assert.equal(s2After.ok, true, "首单释放后第二单应可准入");
    if (s2After.ok) s2After.reservation.release();
  }

  // ③ 反例 3：100GiB 空闲且未显式配置上限时，3GiB 正常创作必须准入；显式部署上限与默认 256MiB 系统余量仍生效。
  {
    const root = `${rootPrefix}-no-hard-cap`;
    const prevEnv = process.env.FRAME_MIXED_STAGE_MAX_TEMP_BYTES;
    delete process.env.FRAME_MIXED_STAGE_MAX_TEMP_BYTES;
    try {
      const largeOk = await reserveMixedStageDiskSpace({
        workRoot: root,
        attemptId: "large-3g",
        dirToCheck: root,
        estimatedTempBytes: 3 * GiB,
        estimatedOutputBytes: 512 * MiB,
        statfsImpl: async () => ({ bavail: 100 * 1024, bsize: MiB }),
      });
      assert.equal(largeOk.ok, true, "100GiB 空闲时 3GiB 不得被默认 2GiB 硬顶误拒");
      if (largeOk.ok) largeOk.reservation.release();

      // 默认系统余量（256MiB）仍生效：300MiB 可用时 100MiB 临时 + 20MiB 输出 + 256MiB 余量 = 376MiB 必拒。
      const marginBlocked = await reserveMixedStageDiskSpace({
        workRoot: root,
        attemptId: "margin-check",
        dirToCheck: root,
        estimatedTempBytes: 100 * MiB,
        estimatedOutputBytes: 20 * MiB,
        statfsImpl: async () => ({ bavail: 300, bsize: MiB }),
      });
      if (marginBlocked.ok) marginBlocked.reservation.release();
      assert.equal(marginBlocked.ok, false, "默认系统余量保护必须保留");

      // 部署显式配置环境变量上限时仍严格保护。
      process.env.FRAME_MIXED_STAGE_MAX_TEMP_BYTES = String(2 * GiB);
      const envCapBlocked = await reserveMixedStageDiskSpace({
        workRoot: root,
        attemptId: "env-cap-3g",
        dirToCheck: root,
        estimatedTempBytes: 3 * GiB,
        estimatedOutputBytes: 100 * MiB,
        statfsImpl: async () => ({ bavail: 100 * 1024, bsize: MiB }),
      });
      if (envCapBlocked.ok) envCapBlocked.reservation.release();
      assert.equal(envCapBlocked.ok, false, "显式配置的 FRAME_MIXED_STAGE_MAX_TEMP_BYTES 保护必须保留");
    } finally {
      if (prevEnv === undefined) delete process.env.FRAME_MIXED_STAGE_MAX_TEMP_BYTES;
      else process.env.FRAME_MIXED_STAGE_MAX_TEMP_BYTES = prevEnv;
    }
  }

  // ④ 登记/刷新/清理不双算：已写盘字节已在 statfs 扣除，刷新后仅保留未写入需求（剩余临时 + 输出）。
  {
    const root = `${rootPrefix}-no-double-count`;
    let freeBytes = 200 * MiB;
    const dynamicStatfs = async () => ({ bavail: freeBytes, bsize: 1 });
    const a = await reserveMixedStageDiskSpace({
      workRoot: root,
      attemptId: "dc-a",
      dirToCheck: root,
      estimatedTempBytes: 100 * MiB,
      estimatedOutputBytes: 20 * MiB,
      minFreeMarginBytes: 1 * MiB,
      statfsImpl: dynamicStatfs,
    });
    assert.equal(a.ok, true);
    try {
      // A 实际写入 50MiB 后磁盘剩余降至 150MiB，剩余未写临时 50MiB + 输出 20MiB = 70MiB；有效可用 150 - 70 = 80MiB。
      freeBytes -= 50 * MiB;
      const upd = await a.reservation.updateProgress(50 * MiB, 50 * MiB);
      assert.equal(upd.ok, true);

      const b = await reserveMixedStageDiskSpace({
        workRoot: root,
        attemptId: "dc-b",
        dirToCheck: root,
        estimatedTempBytes: 60 * MiB,
        estimatedOutputBytes: 15 * MiB,
        minFreeMarginBytes: 1 * MiB,
        statfsImpl: dynamicStatfs,
      });
      assert.equal(b.ok, true, "刷新后不应把 A 已写盘的 50MiB 与 statfs 双算，B（75+1 <= 80MiB）应准入");
      try {
        const c = await reserveMixedStageDiskSpace({
          workRoot: root,
          attemptId: "dc-c",
          dirToCheck: root,
          estimatedTempBytes: 10 * MiB,
          estimatedOutputBytes: 0,
          minFreeMarginBytes: 1 * MiB,
          statfsImpl: dynamicStatfs,
        });
        if (c.ok) c.reservation.release();
        assert.equal(c.ok, false, "A(70) + B(75) 未写需求后仅余 5MiB，C(10+1) 必须被拒");
      } finally {
        if (b.ok) b.reservation.release();
      }
    } finally {
      if (a.ok) {
        a.reservation.release();
        a.reservation.release(); // 幂等重复清理
      }
    }
  }

  // ⑤ 取消/释放后不复活：updateProgress await 期间 release，以及 reserve await 期间 signal abort 均不得残留预留。
  {
    const root = `${rootPrefix}-no-resurrect`;
    let releaseStatfs!: () => void;
    let calls = 0;
    const gateStatfs = async () => {
      calls += 1;
      if (calls === 2) {
        await new Promise<void>(resolve => { releaseStatfs = resolve; });
      }
      return { bavail: 100, bsize: MiB };
    };
    const r = await reserveMixedStageDiskSpace({
      workRoot: root,
      attemptId: "res-1",
      dirToCheck: root,
      estimatedTempBytes: 70 * MiB,
      estimatedOutputBytes: 10 * MiB,
      minFreeMarginBytes: 1 * MiB,
      statfsImpl: gateStatfs,
    });
    assert.equal(r.ok, true);
    const pendingUpd = r.reservation.updateProgress(20 * MiB, 50 * MiB);
    await new Promise(resolve => setTimeout(resolve, 5));
    r.reservation.release();
    releaseStatfs();
    await pendingUpd;

    // 若释放后被 updateProgress 复活，下面 90MiB 请求会因 100 - 60 < 91 失败；未复活则必通过。
    const afterRelease = await reserveMixedStageDiskSpace({
      workRoot: root,
      attemptId: "res-2",
      dirToCheck: root,
      estimatedTempBytes: 80 * MiB,
      estimatedOutputBytes: 10 * MiB,
      minFreeMarginBytes: 1 * MiB,
      statfsImpl: async () => ({ bavail: 100, bsize: MiB }),
    });
    assert.equal(afterRelease.ok, true, "release 后在途 updateProgress 绝不可复活已释放预留");
    if (afterRelease.ok) afterRelease.reservation.release();

    // reserve await statfs 期间取消 signal：必须拒绝且不留幽灵预留。
    const ac = new AbortController();
    let releaseAbortStatfs!: () => void;
    const pendingReserve = reserveMixedStageDiskSpace({
      workRoot: root,
      attemptId: "res-abort",
      dirToCheck: root,
      estimatedTempBytes: 80 * MiB,
      estimatedOutputBytes: 10 * MiB,
      minFreeMarginBytes: 1 * MiB,
      signal: ac.signal,
      statfsImpl: async () => {
        await new Promise<void>(resolve => { releaseAbortStatfs = resolve; });
        return { bavail: 100, bsize: MiB };
      },
    } as Parameters<typeof reserveMixedStageDiskSpace>[0]);
    await new Promise(resolve => setTimeout(resolve, 5));
    ac.abort();
    releaseAbortStatfs();
    const abortedRes = await pendingReserve;
    assert.equal(abortedRes.ok, false, "statfs 期间取消不得准入");
    const afterAbort = await reserveMixedStageDiskSpace({
      workRoot: root,
      attemptId: "res-after-abort",
      dirToCheck: root,
      estimatedTempBytes: 80 * MiB,
      estimatedOutputBytes: 10 * MiB,
      minFreeMarginBytes: 1 * MiB,
      statfsImpl: async () => ({ bavail: 100, bsize: MiB }),
    });
    assert.equal(afterAbort.ok, true, "取消的预留不得残留占额");
    if (afterAbort.ok) afterAbort.reservation.release();
  }

  // ⑥ 未完成/失败/取消临时目录与预留清理核对（轻量本地合成，不跑 HD 基准）。
  {
    const dir = await mkdtemp(path.join(tmpdir(), "frame-stage-cleanup-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const workRoot = path.join(dir, "render");
    const fakeInput = path.join(dir, "in.mp4");
    await writeFile(fakeInput, Buffer.alloc(1024, 1));
    const slotPaths = new Map<number, string>([[0, fakeInput]]);
    const baseRuns = [0, 1].map(i => ({
      fileIndex: i,
      kind: "video" as const,
      inputSlot: 0,
      startMs: i * 1000,
      videoOffsetMs: 0,
      durationMs: 1000,
      timelineStartMs: i * 1000,
      timelineEndMs: (i + 1) * 1000,
      frames: 24,
    }));
    const strategy = {
      mode: "staged_copy" as const,
      reason: "test",
      hasPostConcatVisualLayers: false,
      estimatedDirectPeakMiB: 200,
      estimatedStagePeakMiB: 100,
      estimatedStageTempBytes: 50 * MiB,
      estimatedOutputBytes: 20 * MiB,
      batches: [
        { runIndices: [0], totalFrames: 24, totalDurationMs: 1000, estimatedPeakMiB: 50 },
        { runIndices: [1], totalFrames: 24, totalDurationMs: 1000, estimatedPeakMiB: 50 },
      ],
    };
    const params: Parameters<typeof renderMixedVideoStageChunks>[0]["parameters"] = {
      assembly: "mixed_concat",
      format: "mp4",
      width: 640,
      height: 360,
      fps: 24,
      segmentIds: ["s1", "s2"],
      segments: [
        { kind: "video", inputSlot: 0, startMs: 0, durationMs: 1000, originalGain: 1 },
        { kind: "video", inputSlot: 0, startMs: 1000, durationMs: 1000, originalGain: 1 },
      ],
    };

    // 6a) 第二批写入半成品后失败：stage-chunks 与预留全部清理。
    const failDir = path.join(workRoot, "att-fail");
    let callIdx = 0;
    const failRes = await renderMixedVideoStageChunks({
      workRoot,
      attemptId: "att-fail",
      attemptDir: failDir,
      parameters: params,
      videoRuns: baseRuns,
      slotPaths,
      strategy,
      renderThreads: "1",
      h264Level: "4.0",
      runFfmpeg: async (args) => {
        const outPath = args.at(-1)!;
        callIdx += 1;
        await writeFile(outPath, Buffer.alloc(4096, callIdx));
        return callIdx === 1 ? { kind: "completed" } : { kind: "failed", detail: "模拟第二批编码失败" };
      },
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.kind, "failed");
    await assert.rejects(() => access(path.join(failDir, "stage-chunks")), "失败后必须删除 stage-chunks 及半成品");

    // 6b) 第一批完成后取消 signal：返回 terminated，清理 stage-chunks 且不残留预留。
    const cancelDir = path.join(workRoot, "att-cancel");
    const ac = new AbortController();
    const cancelRes = await renderMixedVideoStageChunks({
      workRoot,
      attemptId: "att-cancel",
      attemptDir: cancelDir,
      parameters: params,
      videoRuns: baseRuns,
      slotPaths,
      strategy,
      renderThreads: "1",
      h264Level: "4.0",
      signal: ac.signal,
      runFfmpeg: async (args) => {
        const outPath = args.at(-1)!;
        await writeFile(outPath, Buffer.alloc(4096, 9));
        ac.abort();
        return { kind: "completed" };
      },
    });
    assert.equal(cancelRes.ok, false);
    assert.equal(cancelRes.kind, "terminated");
    await assert.rejects(() => access(path.join(cancelDir, "stage-chunks")), "取消后必须删除 stage-chunks 临时文件");

    // 确认失败与取消均未残留任何磁盘预留占额（80MiB 磁盘可立即准入 70+9 MiB）。
    const probeFree = await reserveMixedStageDiskSpace({
      workRoot,
      attemptId: "att-after-clean",
      dirToCheck: workRoot,
      estimatedTempBytes: 70 * MiB,
      estimatedOutputBytes: 9 * MiB,
      minFreeMarginBytes: 1 * MiB,
      statfsImpl: async () => ({ bavail: 80, bsize: MiB }),
    });
    assert.equal(probeFree.ok, true, "失败与取消后不应残留任何磁盘预留");
    if (probeFree.ok) probeFree.reservation.release();
  }
});
