import { videoImageSlots } from "./video-image-inputs.js";
import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { open, stat, statfs } from "node:fs/promises";
import path from "node:path";
import { AgentError } from "./errors.js";
import { promisify } from "node:util";
import type { AgentDatabase } from "./db.js";
import { renderSlotRole } from "./render-inputs.js";
import type { ProductionBlobs } from "./production-blobs.js";
import type { RenderFileProbe } from "./artifact-store.js";
import type { ProductionIntent, ToolProductionIntent, ToolRenderProject } from "../../shared/agent/generated/contracts.js";
import {
  createAbortError,
  createExecutionSignal,
  LIGHTWEIGHT_FFMPEG_FILTER_THREAD_ARGS,
  LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
  LIGHTWEIGHT_FFMPEG_OUTPUT_THREAD_ARGS,
  LIGHTWEIGHT_FFMPEG_PER_INPUT_THREAD_ARGS,
  runInMediaLane,
} from "./local-media-scheduler.js";

const run = promisify(execFile);
const localMediaFormats = ["-protocol_whitelist", "file,pipe", "-format_whitelist", "mov,matroska,webm,image2,image2pipe,jpeg_pipe,mjpeg,png_pipe,webp_pipe,webp,mp3,wav"];
export const EXTRACT_FRAME_BATCH_SIZE = 8;
const EXTRACT_FRAME_CACHE_VERSION = 1;
const MAX_EXTRACT_FRAME_CACHE_ENTRIES = 256;
const MAX_EXTRACT_FRAME_CACHE_BYTES = 32 * 1024 * 1024;
const extractedFrameCache = new Map<string, Buffer>();
let extractedFrameCacheBytes = 0;

const PROBE_VIDEO_CACHE_VERSION = 2;
const MAX_PROBE_VIDEO_CACHE_ENTRIES = 128;
const probeVideoCache = new Map<string, VideoFileFacts>();

export function clearProbeVideoCache(): void {
  probeVideoCache.clear();
}

export function clearExtractedFrameCache(): void {
  extractedFrameCache.clear();
  extractedFrameCacheBytes = 0;
}

function readExtractedFrameCache(key: string): Buffer | null {
  const hit = extractedFrameCache.get(key);
  if (!hit) return null;
  extractedFrameCache.delete(key);
  extractedFrameCache.set(key, hit);
  return Buffer.from(hit);
}

function writeExtractedFrameCache(key: string, frame: Buffer): void {
  if (frame.length === 0 || frame.length > MAX_EXTRACT_FRAME_CACHE_BYTES) return;
  const existing = extractedFrameCache.get(key);
  if (existing) {
    extractedFrameCacheBytes -= existing.length;
    extractedFrameCache.delete(key);
  }
  const copy = Buffer.from(frame);
  extractedFrameCache.set(key, copy);
  extractedFrameCacheBytes += copy.length;
  while (
    extractedFrameCache.size > MAX_EXTRACT_FRAME_CACHE_ENTRIES
    || extractedFrameCacheBytes > MAX_EXTRACT_FRAME_CACHE_BYTES
  ) {
    const oldest = extractedFrameCache.keys().next().value;
    if (!oldest) break;
    const evicted = extractedFrameCache.get(oldest);
    extractedFrameCache.delete(oldest);
    if (evicted) extractedFrameCacheBytes -= evicted.length;
  }
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// 按 PNG 块边界（含 IEND）精确切分 image2pipe 拼接流，任一截断或异常返回 null 交由单帧路径兜底。
function splitConcatenatedPngs(buf: Buffer): Buffer[] | null {
  const frames: Buffer[] = [];
  let offset = 0;
  while (offset < buf.length) {
    if (offset + 8 > buf.length || !buf.subarray(offset, offset + 8).equals(PNG_SIGNATURE)) return null;
    const start = offset;
    offset += 8;
    let sawIend = false;
    while (offset + 12 <= buf.length) {
      const length = buf.readUInt32BE(offset);
      const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
      const next = offset + 12 + length;
      if (next > buf.length) return null;
      offset = next;
      if (type === "IEND") {
        if (length !== 0) return null;
        sawIend = true;
        break;
      }
    }
    if (!sawIend) return null;
    frames.push(Buffer.from(buf.subarray(start, offset)));
  }
  return frames;
}

// 按 JPEG SOI/段长/熵编码扫描/EOI 结构精确切分 image2pipe MJPEG 流，忽略 0xFF 0x00 字节填充。
function splitConcatenatedJpegs(buf: Buffer): Buffer[] | null {
  const frames: Buffer[] = [];
  let offset = 0;
  while (offset < buf.length) {
    if (offset + 4 > buf.length || buf[offset] !== 0xff || buf[offset + 1] !== 0xd8) return null;
    const start = offset;
    offset += 2;
    let sawEoi = false;
    while (offset < buf.length) {
      if (buf[offset] !== 0xff) return null;
      while (offset < buf.length && buf[offset] === 0xff) offset += 1;
      if (offset >= buf.length) return null;
      const marker = buf[offset]!;
      offset += 1;
      if (marker === 0xd9) {
        sawEoi = true;
        break;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > buf.length) return null;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.length) return null;
      offset += segLen;
      if (marker === 0xda) {
        // 熵编码扫描区：仅非 0x00 且非 RST0..RST7 的 0xFF XX 视为下一段标记。
        while (offset < buf.length) {
          if (buf[offset] !== 0xff) {
            offset += 1;
            continue;
          }
          let next = offset + 1;
          while (next < buf.length && buf[next] === 0xff) next += 1;
          if (next >= buf.length) return null;
          const nextMarker = buf[next]!;
          if (nextMarker === 0x00 || (nextMarker >= 0xd0 && nextMarker <= 0xd7)) {
            offset = next + 1;
            continue;
          }
          offset = next - 1;
          break;
        }
      }
    }
    if (!sawEoi) return null;
    frames.push(Buffer.from(buf.subarray(start, offset)));
  }
  return frames;
}

// 受控 ffprobe：只以固定 argv 查询媒体元数据，不执行任意命令、不接受模型提供的参数。
export interface VideoFileFacts {
  /** 异形像素或容器旋转后，播放器实际显示的画幅。 */
  displayWidth?: number;
  displayHeight?: number;
  width: number;
  height: number;
  durationMs: number;
  /** 视频轨的画面时段；容器 durationMs 可能因较长音轨而更长。 */
  videoDurationMs: number;
  frameCount?: number;
  audioDurationMs?: number;
  videoOffsetMs?: number;
  audioLeadMs?: number;
  hasAudio: boolean;
  frameRate: number | null;
  nominalFrameRate: number | null;
  mimeType: "video/mp4" | "video/webm" | "video/quicktime";
  h264Preview?: boolean;
  aacPreview?: boolean;
  hdr?: boolean;
  videoCodec?: string;
  audioCodec?: string;
  audioBitRate?: number;
  audioSampleRate?: number;
  audioChannels?: number;
  subtitleStreamCount?: number;
}

export interface Mp4FaststartFacts {
  validMp4: boolean;
  faststart: boolean;
  moovOffset: number | null;
  mdatOffset: number | null;
  boxes: string[];
}

export interface SignalInterval {
  startMs: number;
  endMs: number;
  durationMs: number;
}

export interface MediaSignalFacts {
  blackIntervals: SignalInterval[];
  silenceIntervals: SignalInterval[];
}

// 只有 ffprobe 明确拒绝媒体或结构不符才归为坏文件；工具启动/超时错误仍由调用者处理。
export class InvalidVideoFile extends Error {}

export interface ImageFileFacts {
  width: number;
  height: number;
  mimeType: "image/jpeg" | "image/png" | "image/webp";
}

export class InvalidImageFile extends Error {}

export interface AudioFileFacts {
  durationMs: number;
  sampleRate: number;
  channels: number;
  mimeType: "audio/mpeg";
}

export class InvalidAudioFile extends Error {}

// §9.2/§9.3：启动核实一次本机 FFmpeg 工具链（T4 图片与 T5 音频的探测/解码验收共用同一能力集，
// 不要求 libx264——那是本地拼接的编码需求，与媒体验收无关）。
export async function mediaDecodeAvailability(
  ffmpegPath = "ffmpeg",
  ffprobePath = "ffprobe",
): Promise<{ available: boolean; reason: string }> {
  try {
    await run(ffprobePath, ["-version"], { timeout: 10_000, maxBuffer: 64 * 1024 });
  } catch {
    return { available: false, reason: "未找到可执行的 ffprobe，媒体输出验收未启用。" };
  }
  try {
    await run(ffmpegPath, ["-version"], { timeout: 10_000, maxBuffer: 64 * 1024 });
  } catch {
    return { available: false, reason: "未找到可执行的 ffmpeg，媒体解码验收未启用。" };
  }
  return { available: true, reason: "媒体探测与解码能力已核实。" };
}

// 复用本机 FFmpeg 解码实际像素；ffprobe 只负责尺寸和格式，不把文件头当解码成功。
// 同时核实图片封装与单帧：单帧 AVI 也可能是 mjpeg，不能仅凭 codec/packet 数认作 JPEG。
export async function probeImageFile(file: string, signal?: AbortSignal): Promise<ImageFileFacts> {
  if (signal?.aborted) throw createAbortError(signal);
  let stdout: string;
  try {
    ({ stdout } = await runInMediaLane(
      "probe",
      () => run("ffprobe", [
        "-v", "error", ...localMediaFormats, "-select_streams", "v:0", "-count_packets",
        "-show_entries", "stream=codec_name,width,height,nb_read_packets:format=format_name", "-of", "json", file,
      ], { timeout: 30_000, maxBuffer: 1024 * 1024, ...(signal ? { signal } : {}) }),
      signal,
    ));
    await runInMediaLane(
      "ffmpeg",
      () => run("ffmpeg", [
        "-nostdin", "-v", "error", ...localMediaFormats, ...LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
        "-xerror", "-i", file, "-map", "0:v:0", "-frames:v", "1", "-f", "null", "-",
      ], { timeout: 30_000, maxBuffer: 1024 * 1024, ...(signal ? { signal } : {}) }),
      signal,
    );
  } catch (error) {
    if (signal?.aborted) throw createAbortError(signal);
    if (typeof (error as { code?: unknown }).code === "number") throw new InvalidImageFile("图片无法解码。");
    throw error;
  }
  const parsed = JSON.parse(stdout) as { streams?: { codec_name?: string; width?: number; height?: number; nb_read_packets?: string }[]; format?: { format_name?: string } };
  const image = parsed.streams?.[0];
  if (!image?.width || !image.height || (image.codec_name !== "mjpeg" && image.codec_name !== "png" && image.codec_name !== "webp")) {
    throw new InvalidImageFile("需要可解码的 JPEG、PNG 或 WebP 图片。");
  }
  const formats = image.codec_name === "png" ? ["png_pipe", "image2"] : image.codec_name === "webp" ? ["webp_pipe", "webp", "image2"] : ["jpeg_pipe", "mjpeg", "image2"];
  if (!formats.includes(parsed.format?.format_name ?? "")) throw new InvalidImageFile("输出不是 JPEG、PNG 或 WebP 图片封装。");
  if (image.nb_read_packets !== "1") {
    throw new InvalidImageFile("不是单张图片文件（含多帧视频数据）。");
  }
  return { width: image.width, height: image.height, mimeType: image.codec_name === "png" ? "image/png" : image.codec_name === "webp" ? "image/webp" : "image/jpeg" };
}

/** 构造多时间点合并抽帧的受控 FFmpeg 参数：每个 `-i` 前均重复 per-input 白名单与单线程解码上限。 */
export function buildExtractVideoFramesBatchArgs(
  file: string,
  seekSecs: readonly string[],
  side: number,
  codec: "png" | "mjpeg",
  jpegQuality?: number,
): string[] {
  const args: string[] = [
    "-nostdin",
    "-v", "error",
    ...LIGHTWEIGHT_FFMPEG_FILTER_THREAD_ARGS,
  ];
  for (const sec of seekSecs) {
    // protocol_whitelist / format_whitelist / threads 均为 FFmpeg per-input 选项，必须作用于每个 -i。
    args.push(
      ...localMediaFormats,
      ...LIGHTWEIGHT_FFMPEG_PER_INPUT_THREAD_ARGS,
      "-ss", sec,
      "-i", file,
    );
  }
  const filterParts = seekSecs.map((_, idx) =>
    `[${idx}:v]trim=end_frame=1,setpts=PTS-STARTPTS,scale=w='min(iw,${side})':h='min(ih,${side})':force_original_aspect_ratio=decrease[v${idx}]`,
  );
  const concatInputs = seekSecs.map((_, idx) => `[v${idx}]`).join("");
  filterParts.push(`${concatInputs}concat=n=${seekSecs.length}:v=1:a=0,settb=1/1,setpts=N[out]`);
  args.push(
    "-filter_complex", filterParts.join(";"),
    "-map", "[out]",
    "-fps_mode", "passthrough",
    "-enc_time_base", "1/1",
    ...LIGHTWEIGHT_FFMPEG_OUTPUT_THREAD_ARGS,
    "-f", "image2pipe",
    "-c:v", codec,
    ...(codec === "mjpeg" && jpegQuality !== undefined ? ["-q:v", String(jpegQuality)] : []),
    "pipe:1",
  );
  return args;
}

// read_artifact 的视频抽帧：按反馈目标毫秒位抽帧；不执行任意命令、不接受模型参数。
// 多时间点在单次受控 FFmpeg 进程内按批次合并快速定位（每批至多 8 帧、占用单个 ffmpeg 调度槽，不扩大并发峰值），
// 既大幅减少逐点拉起进程的开销，又在任何边缘时间点异常时回退到单帧精确抽取以保持原有容错语义。
export async function extractVideoFrames(file: string, timesMs: readonly number[], signal?: AbortSignal, format: "analysis" | "poster" | "reference" | "social_poster" = "analysis"): Promise<Buffer[]> {
  if (signal?.aborted) throw createAbortError(signal);
  if (timesMs.length === 0) return [];
  const side = format === "poster" ? 512 : format === "reference" ? 1280 : format === "social_poster" ? 1920 : 2000;
  const codec = format === "analysis" ? "png" : "mjpeg";
  const jpegQuality = format === "social_poster" ? 2 : undefined;
  const seekKeyOf = (timeMs: number) => (Math.max(0, timeMs) / 1000).toFixed(3);

  const extractOne = (seekSec: string, frameSignal?: AbortSignal): Promise<Buffer> =>
    runInMediaLane("ffmpeg", async () => {
      const { stdout } = await run("ffmpeg", [
        "-nostdin",
        "-v", "error",
        ...localMediaFormats,
        ...LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
        "-ss", seekSec,
        "-i", file,
        "-vf", `scale=w='min(iw,${side})':h='min(ih,${side})':force_original_aspect_ratio=decrease`,
        "-frames:v", "1",
        ...LIGHTWEIGHT_FFMPEG_OUTPUT_THREAD_ARGS,
        "-f", "image2",
        "-c:v", codec,
        ...(codec === "mjpeg" && jpegQuality !== undefined ? ["-q:v", String(jpegQuality)] : []),
        "pipe:1",
      ], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024, encoding: "buffer", ...(frameSignal ? { signal: frameSignal } : {}) });
      if (!stdout.length) throw new InvalidVideoFile("指定时间点没有可抽取的画面。");
      return stdout;
    }, frameSignal);

  const extractBatch = (seekSecs: readonly string[], batchSignal?: AbortSignal): Promise<Buffer[] | null> =>
    runInMediaLane("ffmpeg", async () => {
      const execScope = createExecutionSignal(batchSignal, 30_000 + seekSecs.length * 5_000);
      const args = buildExtractVideoFramesBatchArgs(file, seekSecs, side, codec, jpegQuality);
      const child = spawn("ffmpeg", args, { signal: execScope.signal, stdio: ["ignore", "pipe", "ignore"] });
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      const maxBytes = Math.min(64 * 1024 * 1024, seekSecs.length * 16 * 1024 * 1024);
      let overflow = false;
      const closed = new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      const readStdout = async () => {
        for await (const chunk of child.stdout) {
          const buf = Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > maxBytes) {
            overflow = true;
            child.kill();
            break;
          }
          chunks.push(buf);
        }
      };
      try {
        const [code] = await Promise.all([closed, readStdout()]);
        if (batchSignal?.aborted) throw createAbortError(batchSignal);
        if (execScope.timedOut() || overflow || code !== 0) return null;
        const combined = Buffer.concat(chunks);
        const parsed = codec === "png" ? splitConcatenatedPngs(combined) : splitConcatenatedJpegs(combined);
        if (!parsed || parsed.length !== seekSecs.length || parsed.some(frame => frame.length === 0)) {
          return null;
        }
        return parsed;
      } catch (error) {
        if (batchSignal?.aborted) throw createAbortError(batchSignal);
        return null;
      } finally {
        execScope.cleanup();
        if (child.exitCode === null && !child.killed) child.kill();
      }
    }, batchSignal);

  let fileFingerprint: string | null = null;
  try {
    const st = await stat(file, { bigint: true });
    if (st.isFile()) {
      fileFingerprint = `${st.dev.toString()}:${st.ino.toString()}:${st.ctimeNs.toString()}:${st.mtimeNs.toString()}:${st.size.toString()}`;
    }
  } catch {
    // 无法 stat 时直接走 FFmpeg 原错误路径。
  }
  if (signal?.aborted) throw createAbortError(signal);
  const frameCacheKey = (seekSec: string) =>
    fileFingerprint ? `${EXTRACT_FRAME_CACHE_VERSION}:${fileFingerprint}:${format}:${seekSec}` : null;

  const uniqueKeys: string[] = [];
  const seenKeys = new Set<string>();
  for (const timeMs of timesMs) {
    const key = seekKeyOf(timeMs);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      uniqueKeys.push(key);
    }
  }

  const byKey = new Map<string, Buffer>();
  const missingKeys: string[] = [];
  for (const key of uniqueKeys) {
    const cKey = frameCacheKey(key);
    const hit = cKey ? readExtractedFrameCache(cKey) : null;
    if (hit) byKey.set(key, hit);
    else missingKeys.push(key);
  }

  const storeFrame = (key: string, buf: Buffer) => {
    byKey.set(key, buf);
    const cKey = frameCacheKey(key);
    if (cKey) writeExtractedFrameCache(cKey, buf);
  };

  if (missingKeys.length === 1) {
    storeFrame(missingKeys[0]!, await extractOne(missingKeys[0]!, signal));
  } else if (missingKeys.length > 1) {
    for (let offset = 0; offset < missingKeys.length; offset += EXTRACT_FRAME_BATCH_SIZE) {
      if (signal?.aborted) throw createAbortError(signal);
      const chunk = missingKeys.slice(offset, offset + EXTRACT_FRAME_BATCH_SIZE);
      if (chunk.length === 1) {
        storeFrame(chunk[0]!, await extractOne(chunk[0]!, signal));
        continue;
      }
      const batched = await extractBatch(chunk, signal);
      if (batched) {
        for (let i = 0; i < chunk.length; i++) storeFrame(chunk[i]!, batched[i]!);
        continue;
      }
      // 批处理遇边缘时间点异常时按单帧顺序回退，保留精确错误定位且不扩大并发峰值。
      for (const sec of chunk) {
        if (signal?.aborted) throw createAbortError(signal);
        storeFrame(sec, await extractOne(sec, signal));
      }
    }
  }

  return timesMs.map(timeMs => byKey.get(seekKeyOf(timeMs))!);
}

// 一次只处理一个镜头，沿用逐点精确 seek，首中尾三张图按传入次序交付。
export function scenePosters(file: string, times: [number, number, number], signal: AbortSignal) {
  return extractVideoFrames(file, times, signal, "poster");
}

interface RawAudioProbe {
  streams?: {
    codec_type?: string;
    codec_name?: string;
    channels?: number;
    sample_rate?: string;
    bit_rate?: string;
    duration?: string;
    disposition?: { attached_pic?: number };
  }[];
  format?: { duration?: string; format_name?: string; bit_rate?: string };
}

async function hasIsoBmffNonQuickTimeHeader(file: string): Promise<boolean> {
  const handle = await open(file, "r");
  try {
    const head = Buffer.alloc(16);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    if (bytesRead < 12) return false;
    if (head.subarray(4, 8).toString("ascii") !== "ftyp") return false;
    const majorBrand = head.subarray(8, 12).toString("ascii");
    return majorBrand !== "qt  ";
  } finally {
    await handle.close();
  }
}

async function runAudioProbeAndDecode(file: string, signal?: AbortSignal): Promise<RawAudioProbe> {
  const { stdout } = await runInMediaLane(
    "probe",
    () => run("ffprobe", [
      "-v", "error", ...localMediaFormats,
      "-show_entries", "stream=codec_type,codec_name,channels,sample_rate,bit_rate,duration:stream_disposition=attached_pic:format=duration,format_name,bit_rate", "-of", "json", file,
    ], { timeout: 30_000, maxBuffer: 1024 * 1024, ...(signal ? { signal } : {}) }),
    signal,
  );
  await runInMediaLane(
    "ffmpeg",
    () => run("ffmpeg", [
      "-nostdin", "-v", "error", ...localMediaFormats, ...LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
      "-xerror", "-i", file, "-map", "0:a:0", "-f", "null", "-",
    ], { timeout: 60_000, maxBuffer: 1024 * 1024, ...(signal ? { signal } : {}) }),
    signal,
  );
  return JSON.parse(stdout) as RawAudioProbe;
}

// §9.3：ffprobe 只读元数据；再用 ffmpeg 实际解码一遍，截断/坏字节 MP3 必须在这里被拒绝，
// 不相信扩展名或供应商 extra_info 代替文件本身。
export async function probeAudioFile(file: string, signal?: AbortSignal): Promise<AudioFileFacts> {
  if (signal?.aborted) throw createAbortError(signal);
  let parsed: RawAudioProbe;
  try {
    parsed = await runAudioProbeAndDecode(file, signal);
  } catch (error) {
    if (signal?.aborted) throw createAbortError(signal);
    if (typeof (error as { code?: unknown }).code === "number") throw new InvalidAudioFile("音频无法解码。");
    throw error;
  }
  const hasRealVideo = (parsed.streams ?? []).some(
    s => s.codec_type === "video" && s.disposition?.attached_pic !== 1,
  );
  if (hasRealVideo) throw new InvalidAudioFile("文件包含视频流，不是纯 MP3 音频。");
  const audio = (parsed.streams ?? []).find(s => !s.codec_type || s.codec_type === "audio");
  if (!audio || audio.codec_name !== "mp3") throw new InvalidAudioFile("不是可解码的 MP3 音频。");
  if (!parsed.format?.format_name?.split(",").includes("mp3")) throw new InvalidAudioFile("输出不是 MP3 容器。");
  const streamDuration = Number(audio.duration ?? Number.NaN);
  const duration = Number.isFinite(streamDuration) && streamDuration > 0
    ? streamDuration
    : Number(parsed.format?.duration ?? Number.NaN);
  if (!Number.isFinite(duration) || duration <= 0) throw new InvalidAudioFile("音频时长不可读。");
  return { durationMs: Math.round(duration * 1000), sampleRate: Number(audio.sample_rate), channels: audio.channels ?? 0, mimeType: "audio/mpeg" };
}

export interface AudioOutputFacts {
  durationMs: number;
  sampleRate: number;
  channels: number;
  bitRate?: number;
  mimeType: "audio/mpeg" | "audio/wav" | "audio/mp4";
}

export class InvalidAudioOutput extends Error {}

// 已登记音频（用户上传 MP3/WAV/M4A、code_project 成品与本地渲染的音乐/旁白/播客输入）核验：
// 严格区分纯音频 MP4 容器（.m4a，无真实视频流）与含视频流的 MP4 视频文件；与 probeAudioFile 的供应商 MP3 契约分开。
export async function probeAudioOutputFile(file: string, signal?: AbortSignal): Promise<AudioOutputFacts> {
  if (signal?.aborted) throw createAbortError(signal);
  let parsed: RawAudioProbe;
  try {
    parsed = await runAudioProbeAndDecode(file, signal);
  } catch (error) {
    if (signal?.aborted) throw createAbortError(signal);
    if (typeof (error as { code?: unknown }).code === "number") throw new InvalidAudioOutput("音频无法解码。");
    throw error;
  }
  const streams = parsed.streams ?? [];
  const hasRealVideo = streams.some(
    s => s.codec_type === "video" && s.disposition?.attached_pic !== 1,
  );
  if (hasRealVideo) {
    throw new InvalidAudioOutput("文件包含视频画面轨，不是纯音频文件。");
  }
  const audio = streams.find(s => !s.codec_type || s.codec_type === "audio");
  const container = parsed.format?.format_name?.split(",") ?? [];
  const wav = container.includes("wav");
  const mp3 = audio?.codec_name === "mp3" && container.includes("mp3");
  const m4aCandidate =
    !wav
    && !mp3
    && (container.includes("m4a") || container.includes("mp4") || container.includes("mov"))
    && ["aac", "alac", "mp4a"].includes(audio?.codec_name ?? "");
  const m4a = m4aCandidate ? await hasIsoBmffNonQuickTimeHeader(file) : false;
  if (!audio || !(wav || mp3 || m4a)) {
    throw new InvalidAudioOutput("输出不是有效的 WAV、MP3 或 M4A 纯音频文件。");
  }
  const streamDuration = Number(audio.duration ?? Number.NaN);
  const duration = Number.isFinite(streamDuration) && streamDuration > 0
    ? streamDuration
    : Number(parsed.format?.duration ?? Number.NaN);
  if (!Number.isFinite(duration) || duration <= 0) throw new InvalidAudioOutput("音频时长不可读。");
  const sampleRate = Number(audio.sample_rate);
  if (!Number.isFinite(sampleRate) || sampleRate <= 0 || !audio.channels) throw new InvalidAudioOutput("音频采样率或声道不可读。");
  const rawBitRate = Number(audio.bit_rate ?? parsed.format?.bit_rate ?? Number.NaN);
  const bitRate = Number.isFinite(rawBitRate) && rawBitRate > 0 ? Math.round(rawBitRate) : undefined;
  return {
    durationMs: Math.round(duration * 1000),
    sampleRate,
    channels: audio.channels,
    ...(bitRate !== undefined ? { bitRate } : {}),
    mimeType: wav ? "audio/wav" : mp3 ? "audio/mpeg" : "audio/mp4",
  };
}

function parseFrameRate(value: string | undefined): number | null {
  if (!value) return null;
  const parts = value.split("/");
  if (parts.length !== 2 || Number(parts[1]) <= 0) return null;
  const fps = Number(parts[0]) / Number(parts[1]);
  return Number.isFinite(fps) && fps > 0 ? fps : null;
}

// 部分 WebM 只有容器时长，音频可能更长。流式读视频包而非整片解码，也不把长视频包列表留在内存里。
async function packetSpan(file: string, ffprobe: string, signal?: AbortSignal) {
  return runInMediaLane("probe", async () => {
    const execScope = createExecutionSignal(signal, 60_000);
    const child = spawn(ffprobe, ["-v", "error", ...localMediaFormats, "-select_streams", "v:0", "-show_entries",
      "packet=pts_time,duration_time", "-of", "csv=p=0", file], { signal: execScope.signal, stdio: ["ignore", "pipe", "ignore"] });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let first = Infinity, last = -Infinity, end = -Infinity;
    lines.on("line", line => {
      const [pts, duration] = line.split(",").map(Number);
      if (pts === undefined || !Number.isFinite(pts)) return;
      first = Math.min(first, pts);
      if (pts > last) {
        last = pts;
        end = duration !== undefined && duration > 0 ? pts + duration : Number.NaN;
      }
    });
    try {
      const code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
      if (signal?.aborted) throw createAbortError(signal);
      if (execScope.timedOut()) throw execScope.signal.reason;
      if (code !== 0 || !Number.isFinite(end - first) || end <= first) throw new InvalidVideoFile("视频包时间不完整，无法确认真实画面区间。");
      return end - first;
    } catch (error) {
      if (signal?.aborted) throw createAbortError(signal);
      throw error;
    } finally {
      execScope.cleanup();
      lines.close();
      if (child.exitCode === null && !child.killed) child.kill();
    }
  }, signal);
}

export async function probeVideoFile(file: string, ffprobePath = "ffprobe", signal?: AbortSignal): Promise<VideoFileFacts> {
  if (signal?.aborted) throw createAbortError(signal);
  let cacheKey: string | null = null;
  try {
    const st = await stat(file, { bigint: true });
    if (signal?.aborted) throw createAbortError(signal);
    if (st.isFile()) {
      cacheKey = JSON.stringify({
        v: PROBE_VIDEO_CACHE_VERSION,
        ffprobePath,
        file: path.resolve(file),
        dev: st.dev.toString(),
        ino: st.ino.toString(),
        size: st.size.toString(),
        mtimeNs: st.mtimeNs.toString(),
        ctimeNs: st.ctimeNs.toString(),
      });
      const cached = probeVideoCache.get(cacheKey);
      if (cached) {
        probeVideoCache.delete(cacheKey);
        probeVideoCache.set(cacheKey, cached);
        return structuredClone(cached);
      }
    }
  } catch {
    // 文件不存在或不可 stat 时继续走 ffprobe 报错路径。
  }
  let stdout: string;
  try {
    ({ stdout } = await runInMediaLane(
      "probe",
      () => run(ffprobePath, [
        "-v", "error", ...localMediaFormats, "-show_entries",
        "format=duration,start_time,format_name:format_tags=major_brand:stream=codec_type,codec_name,pix_fmt,color_transfer,start_time,nb_frames,width,height,sample_aspect_ratio,avg_frame_rate,r_frame_rate,duration,channels,sample_rate,bit_rate:stream_side_data=rotation:stream_tags=DURATION",
        "-of", "json", file,
      ], { timeout: 30_000, maxBuffer: 1024 * 1024, ...(signal ? { signal } : {}) }),
      signal,
    ));
  } catch (error) {
    if (signal?.aborted) throw createAbortError(signal);
    if (typeof (error as { code?: unknown }).code === "number") throw new InvalidVideoFile("媒体文件不可读。");
    throw error;
  }
  const parsed = JSON.parse(stdout) as {
    streams?: { codec_type?: string; start_time?: string; codec_name?: string; pix_fmt?: string; color_transfer?: string; nb_frames?: string; width?: number; height?: number; sample_aspect_ratio?: string; side_data_list?: { rotation?: number }[]; avg_frame_rate?: string; r_frame_rate?: string; duration?: string; channels?: number; sample_rate?: string; bit_rate?: string; tags?: { DURATION?: string } }[];
    format?: { duration?: string; start_time?: string; format_name?: string; tags?: { major_brand?: string } };
  };
  const video = parsed.streams?.find(stream => stream.codec_type === "video");
  if (!video || !video.width || !video.height) throw new InvalidVideoFile("没有可读的视频轨道。");
  // 同一个解复用器同时列出 mov 和 mp4，不能靠文件扩展名区分。
  const container = parsed.format?.format_name?.split(",") ?? [];
  const mimeType = container.includes("mp4") ? (parsed.format?.tags?.major_brand?.trim() === "qt" ? "video/quicktime" as const : "video/mp4" as const) : container.includes("webm") ? "video/webm" as const : null;
  if (!mimeType) throw new InvalidVideoFile("输出不是 MP4、MOV 或 WebM 容器。");
  const duration = Number(parsed.format?.duration ?? Number.NaN);
  if (!Number.isFinite(duration) || duration <= 0) throw new InvalidVideoFile("视频时长不可读。");
  const audio = parsed.streams?.find(stream => stream.codec_type === "audio");
  const subtitleStreamCount = parsed.streams?.filter(stream => stream.codec_type === "subtitle").length ?? 0;
  const hasAudio = audio !== undefined;
  const audioSampleRate = audio?.sample_rate ? Number(audio.sample_rate) : undefined;
  const audioChannels = typeof audio?.channels === "number" && audio.channels > 0 ? audio.channels : undefined;
  const audioBitRate = audio?.bit_rate ? Number(audio.bit_rate) : undefined;
  const offset = Number(video.start_time) - Number(parsed.format?.start_time);
  const audioLead = Number(video.start_time) - Number(audio?.start_time);
  // 轨级画面时长：MP4 常见于 stream.duration（秒）；WebM/Matroska 写在视频轨自身标签 DURATION
  // 有声时容器时长会被较长的音轨带偏。非零起点的 DURATION 可能是末帧结束时刻，需从包时标求跨度。
  const streamDuration = Number(video.duration ?? Number.NaN);
  let videoDuration = Number.isFinite(streamDuration) && streamDuration > 0 ? streamDuration : Number.NaN;
  if (!(videoDuration > 0) && mimeType === "video/webm") {
    const tag = /^(\d+):([0-5]?\d):([0-5]?\d(?:\.\d+)?)$/.exec(video.tags?.DURATION?.trim() ?? "");
    const tagged = tag ? Number(tag[1]!) * 3600 + Number(tag[2]!) * 60 + Number(tag[3]!) : Number.NaN;
    videoDuration = tagged > 0 && Number(video.start_time) === 0 ? tagged : await packetSpan(file, ffprobePath, signal);
  }
  // 无声文件没有音轨可比，容器时长就是画面时长，保留这个回退。
  if (!(videoDuration > 0) && !hasAudio) videoDuration = duration;
  if (!(videoDuration > 0)) throw new InvalidVideoFile("视频轨时长不可读。");
  const sar = video.sample_aspect_ratio?.split(":").map(Number);
  const pixelWidth = sar && sar[0]! > 0 && sar[1]! > 0 ? video.width * sar[0]! / sar[1]! : video.width;
  const quarterTurn = video.side_data_list?.some(side => side.rotation !== undefined && Math.abs(side.rotation) % 180 === 90);
  const [displayWidth, displayHeight] = quarterTurn ? [video.height, pixelWidth] : [pixelWidth, video.height];
  const facts: VideoFileFacts = {
    width: video.width, height: video.height,
    ...(displayWidth !== video.width || displayHeight !== video.height ? { displayWidth, displayHeight } : {}),
    durationMs: Math.round(duration * 1000), videoDurationMs: Math.round(videoDuration * 1000),
    hasAudio,
    h264Preview: video.codec_name === "h264" && video.pix_fmt === "yuv420p",
    aacPreview: !audio || audio.codec_name === "aac",
    hdr: video.color_transfer === "smpte2084" || video.color_transfer === "arib-std-b67",
    ...(Number.isFinite(audioLead) && audioLead !== 0 ? { audioLeadMs: Math.round(audioLead * 1000) } : {}),
    ...(Number.isFinite(offset) && offset !== 0 ? { videoOffsetMs: Math.round(offset * 1000) } : {}),
    ...(video.nb_frames !== undefined ? { frameCount: Number(video.nb_frames) } : {}),
    ...(audio?.duration !== undefined ? { audioDurationMs: Math.round(Number(audio.duration) * 1000) } : {}),
    ...(video.codec_name ? { videoCodec: video.codec_name } : {}),
    ...(audio?.codec_name ? { audioCodec: audio.codec_name } : {}),
    ...(audioBitRate !== undefined && Number.isFinite(audioBitRate) && audioBitRate > 0 ? { audioBitRate: Math.round(audioBitRate) } : {}),
    ...(audioSampleRate !== undefined && Number.isFinite(audioSampleRate) && audioSampleRate > 0 ? { audioSampleRate } : {}),
    ...(audioChannels !== undefined ? { audioChannels } : {}),
    ...(subtitleStreamCount > 0 ? { subtitleStreamCount } : {}),
    frameRate: parseFrameRate(video.avg_frame_rate), nominalFrameRate: parseFrameRate(video.r_frame_rate),
    mimeType,
  };
  if (cacheKey) {
    probeVideoCache.set(cacheKey, facts);
    while (probeVideoCache.size > MAX_PROBE_VIDEO_CACHE_ENTRIES) {
      const oldest = probeVideoCache.keys().next().value;
      if (!oldest) break;
      probeVideoCache.delete(oldest);
    }
  }
  return structuredClone(facts);
}

/**
 * 核实 MP4 顶层 ISO-BMFF box 顺序：仅在 ftyp 存在且 moov 位于 mdat 之前时确认已满足移动端 faststart。
 * 只读取每个 box 的 8/16 字节头部并按大小跳转，不读入 mdat 载荷。
 */
export async function inspectMp4Faststart(file: string): Promise<Mp4FaststartFacts> {
  const handle = await open(file, "r");
  try {
    const fileSize = (await handle.stat()).size;
    const header = Buffer.alloc(16);
    const boxes: string[] = [];
    let offset = 0;
    let moovOffset: number | null = null;
    let mdatOffset: number | null = null;
    let sawFtyp = false;
    for (let count = 0; count < 512 && offset + 8 <= fileSize; count++) {
      const toRead = Math.min(16, fileSize - offset);
      const { bytesRead } = await handle.read(header, 0, toRead, offset);
      if (bytesRead < 8) break;
      const size32 = header.readUInt32BE(0);
      const type = header.subarray(4, 8).toString("latin1");
      let boxSize: number;
      if (size32 === 0) {
        boxSize = fileSize - offset;
      } else if (size32 === 1) {
        if (bytesRead < 16) break;
        const size64 = Number(header.readBigUInt64BE(8));
        if (!Number.isSafeInteger(size64) || size64 < 16) break;
        boxSize = size64;
      } else {
        if (size32 < 8) break;
        boxSize = size32;
      }
      if (offset + boxSize > fileSize) break;
      boxes.push(type);
      if (type === "ftyp" && offset === 0) sawFtyp = true;
      if (type === "moov" && moovOffset === null) moovOffset = offset;
      if (type === "mdat" && mdatOffset === null) mdatOffset = offset;
      offset += boxSize;
    }
    const validMp4 = sawFtyp && moovOffset !== null;
    const faststart = validMp4 && (mdatOffset === null || moovOffset! < mdatOffset);
    return { validMp4, faststart, moovOffset, mdatOffset, boxes };
  } finally {
    await handle.close();
  }
}

export function parseBlackIntervals(stderr: string, durationMs: number): SignalInterval[] {
  const intervals: SignalInterval[] = [];
  for (const match of stderr.matchAll(/black_start:([\d.]+)\s+black_end:([\d.]+)\s+black_duration:([\d.]+)/g)) {
    const startMs = Math.max(0, Math.round(Number(match[1]) * 1000));
    const endMs = Math.min(durationMs, Math.round(Number(match[2]) * 1000));
    const spanMs = Math.max(0, endMs - startMs);
    if (spanMs > 0) intervals.push({ startMs, endMs, durationMs: spanMs });
  }
  return intervals;
}

export function parseSilenceIntervals(stderr: string, durationMs: number): SignalInterval[] {
  const intervals: SignalInterval[] = [];
  let pendingStartMs: number | null = null;
  for (const line of stderr.split(/\r?\n/)) {
    const startMatch = /silence_start:\s*(-?[\d.]+)/.exec(line);
    if (startMatch) {
      pendingStartMs = Math.max(0, Math.round(Number(startMatch[1]) * 1000));
      continue;
    }
    const endMatch = /silence_end:\s*([\d.]+)\s*\|\s*silence_duration:\s*([\d.]+)/.exec(line);
    if (endMatch) {
      const endMs = Math.min(durationMs, Math.round(Number(endMatch[1]) * 1000));
      const rawDurationMs = Math.round(Number(endMatch[2]) * 1000);
      const startMs = pendingStartMs ?? Math.max(0, endMs - rawDurationMs);
      pendingStartMs = null;
      if (endMs > startMs) intervals.push({ startMs, endMs, durationMs: endMs - startMs });
    }
  }
  // 结尾持续静音时 FFmpeg 可能只输出 silence_start，按总时长收口。
  if (pendingStartMs !== null && durationMs > pendingStartMs) {
    intervals.push({ startMs: pendingStartMs, endMs: durationMs, durationMs: durationMs - pendingStartMs });
  }
  return intervals;
}

/**
 * 单遍受控 FFmpeg 解码与信号检测：验证视音频完整可解码（-xerror），并采集黑帧与静音区间。
 */
export async function inspectMediaSignals(
  file: string,
  durationMs: number,
  options: {
    ffmpegPath?: string;
    hasAudio: boolean;
    blackMinDurationSec?: number;
    blackPicTh?: number;
    blackPixTh?: number;
    silenceNoiseDb?: number;
    silenceMinDurationSec?: number;
    signal?: AbortSignal;
  },
): Promise<MediaSignalFacts> {
  const ffmpeg = options.ffmpegPath ?? "ffmpeg";
  const blackMin = options.blackMinDurationSec ?? 0.4;
  const blackPic = options.blackPicTh ?? 0.98;
  const blackPix = options.blackPixTh ?? 0.05;
  const silenceNoise = options.silenceNoiseDb ?? -50;
  const silenceMin = options.silenceMinDurationSec ?? 0.5;
  const args = [
    "-nostdin",
    "-hide_banner",
    "-loglevel", "info",
    "-xerror",
    ...localMediaFormats,
    ...LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
    "-i", file,
    "-map", "0:v:0",
    "-vf", `blackdetect=d=${blackMin}:pic_th=${blackPic}:pix_th=${blackPix}`,
    ...(options.hasAudio
      ? ["-map", "0:a:0", "-af", `silencedetect=noise=${silenceNoise}dB:d=${silenceMin}`]
      : ["-an"]),
    "-f", "null",
    "-",
  ];
  let stderr: string;
  try {
    ({ stderr } = await runInMediaLane(
      "ffmpeg",
      () => run(ffmpeg, args, {
        timeout: 180_000,
        maxBuffer: 8 * 1024 * 1024,
        ...(options.signal ? { signal: options.signal } : {}),
      }),
      options.signal,
    ));
  } catch (error) {
    if (options.signal?.aborted) throw createAbortError(options.signal);
    if (typeof (error as NodeJS.ErrnoException).code === "number") {
      const detail = ((error as { stderr?: string }).stderr ?? "").trim().slice(-240);
      throw new InvalidVideoFile(`视频或音轨无法完整解码${detail ? `：${detail}` : "。"}`);
    }
    throw error;
  }
  return {
    blackIntervals: parseBlackIntervals(stderr, durationMs),
    silenceIntervals: options.hasAudio ? parseSilenceIntervals(stderr, durationMs) : [],
  };
}

/** 仅扫描音频轨静音区间（供节奏/对白去停顿剪辑复用）。 */
export async function detectAudioSilences(
  file: string,
  durationMs: number,
  options: {
    ffmpegPath?: string;
    noiseDb?: number;
    minDurationSec?: number;
    signal?: AbortSignal;
  } = {},
): Promise<SignalInterval[]> {
  const ffmpeg = options.ffmpegPath ?? "ffmpeg";
  const noiseDb = options.noiseDb ?? -38;
  const minDurationSec = options.minDurationSec ?? 0.35;
  const args = [
    "-nostdin",
    "-hide_banner",
    "-loglevel", "info",
    "-xerror",
    ...localMediaFormats,
    ...LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
    "-i", file,
    "-vn",
    "-map", "0:a:0",
    "-af", `silencedetect=noise=${noiseDb}dB:d=${minDurationSec}`,
    "-f", "null",
    "-",
  ];
  const { stderr } = await runInMediaLane(
    "ffmpeg",
    () => run(ffmpeg, args, {
      timeout: 120_000,
      maxBuffer: 4 * 1024 * 1024,
      ...(options.signal ? { signal: options.signal } : {}),
    }),
    options.signal,
  );
  return parseSilenceIntervals(stderr, durationMs);
}

/** 仅复制主视频轨。目标位于私有暂存目录，不能覆盖下载回执对应的原文件。 */
export async function copySilentVideo(file: string, output: string) {
  await runInMediaLane(
    "ffmpeg",
    () => run("ffmpeg", ["-nostdin", "-n", "-v", "error", "-xerror", ...localMediaFormats, ...LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS, "-i", file,
      "-map", "0:v:0", "-c:v", "copy", "-an", "-map_chapters", "-1", "-map_metadata", "-1",
      ...(output.endsWith(".mp4") ? ["-movflags", "+faststart"] : []), output],
      { timeout: 60_000, maxBuffer: 64 * 1024 }),
  );
  return probeVideoFile(output);
}

export async function createVideoPreview(file: string, output: string, bytes: number, video: VideoFileFacts, signal: AbortSignal) {
  if (video.mimeType === "video/webm" || (video.mimeType === "video/mp4" && video.h264Preview && video.aacPreview)) return false;
  const disk = await statfs(file);
  // 原片 AAC 直拷时保留最高 512 kbps（不超过原文件体积）余量，避免长视频高码率原声触发 -fs 截断误删分片。
  const audioBudget = video.aacPreview
    ? Math.max(video.durationMs * 16, Math.min(bytes, video.durationMs * 64))
    : video.durationMs * 24;
  const budget = (video.h264Preview ? bytes : video.durationMs * 250) + audioBudget + 16 * 1024 * 1024;
  if (disk.bavail * disk.bsize < budget) throw new AgentError("TEMPORARILY_UNAVAILABLE", "可用空间不足，无法生成视频预览。请稍后重试。");
  const picture = video.h264Preview ? ["-c:v", "copy"] : ["-vf", "scale=w='min(1280,iw)':h='min(1280,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
    "-fps_mode", "vfr", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-threads", "2", "-preset", "veryfast", "-maxrate", "2M", "-bufsize", "4M"];
  try {
    await runInMediaLane(
      "ffmpeg",
      () => run("ffmpeg", ["-nostdin", "-v", "error", "-xerror", ...localMediaFormats, "-threads", "2", "-filter_threads", "1", "-filter_complex_threads", "1", "-i", file,
        "-map", "0:v:0", "-map", "0:a:0?", ...picture, "-c:a", video.aacPreview ? "copy" : "aac",
        "-map_metadata", "-1", "-movflags", "+faststart", "-fs", String(budget), output], { signal, timeout: 900_000 }),
      signal,
    );
    const result = await probeVideoFile(output, "ffprobe", signal);
    if (!result.h264Preview || !result.aacPreview || result.hasAudio !== video.hasAudio || Math.abs(result.videoDurationMs - video.videoDurationMs) > 50)
      throw new InvalidVideoFile("预览副本与原片轨道或时长不符。");
  } catch (error) {
    if (signal.aborted) throw createAbortError(signal);
    if (error instanceof InvalidVideoFile || typeof (error as NodeJS.ErrnoException).code === "number")
      throw new AgentError("INVALID_INPUT", "无法生成完整的浏览器预览，请导出 H.264/AAC 的 SDR 版本。");
    throw error;
  }
  return true;
}

export async function decodeUploadedVideo(
  file: string,
  mime: VideoFileFacts["mimeType"],
  signal: AbortSignal,
): Promise<void> {
  // ffprobe 为 Matroska/WebM 共报一个解复用器。EBML 的 DocType 才能区分真正的 WebM。
  const handle = await open(file, "r");
  try {
    const head = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    const bytes = head.subarray(0, bytesRead);
    if (
      mime === "video/webm" &&
      (!bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) ||
        !bytes.includes(Buffer.from([0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d])))
    )
      throw new InvalidVideoFile("文件未声明 WebM 容器。");
  } finally {
    await handle.close();
  }
  try {
    await runInMediaLane(
      "ffmpeg",
      () => run(
        "ffmpeg",
        [
          "-nostdin",
          "-v",
          "error",
          "-xerror",
          "-format_whitelist",
          "mov,matroska,webm",
          "-protocol_whitelist",
          "file,pipe",
          "-threads",
          "2",
          "-filter_threads",
          "1",
          "-i",
          file,
          "-map",
          "0:v:0",
          "-map",
          "0:a?",
          "-f",
          "null",
          "-",
        ],
        { signal, timeout: 300000, maxBuffer: 256 * 1024 },
      ),
      signal,
    );
  } catch (error) {
    if (signal.aborted) throw createAbortError(signal);
    if (typeof (error as NodeJS.ErrnoException).code === "number")
      throw new InvalidVideoFile("视频或音轨无法完整解码。");
    throw error;
  }
}

// 制作受理前探测已有渲染输入文件：付费批次与纯本地 render 的 blob/媒体修订共用 ffprobe；
// 依赖输出（operation_output）尚未产生，按冻结能力校验、产出后再验证，这里跳过。
export async function probeRenderInputs(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  scope: { ownerId: string; conversationId: string },
  intent: Pick<ProductionIntent, "operations"> | Pick<ToolProductionIntent, "operations"> | Pick<ToolRenderProject, "operations">,
  ffprobePath?: string,
): Promise<Map<string, RenderFileProbe>> {
  const targets = new Map<string, { digest: string; role: "video" | "image" | "audio" }>();
  const blobDigest = (blobId: string): string | undefined =>
    (db.prepare("SELECT digest FROM production_blobs WHERE id=? AND owner_id=? AND conversation_id=? AND purged_at IS NULL")
      .get(blobId, scope.ownerId, scope.conversationId) as { digest: string } | undefined)?.digest;
  const revisionBlobDigest = (revisionId: string, blobId: string): string | undefined =>
    (db.prepare(`SELECT b.digest FROM production_blobs b
      WHERE b.id=? AND b.owner_id=? AND b.purged_at IS NULL
        AND (b.conversation_id=? OR EXISTS (SELECT 1 FROM revision_blob_links l WHERE l.revision_id=? AND l.blob_id=b.id))`)
      .get(blobId, scope.ownerId, scope.conversationId, revisionId) as { digest: string } | undefined)?.digest;
  for (const op of intent.operations) {
    if ("kind" in op && op.kind !== "render" && op.kind !== "video") continue;
    const imageSlots = "kind" in op && op.kind === "video" ? new Set(videoImageSlots(op.parameters).map(entry => entry.slot)) : null;
    const sourceVideoSlot = "kind" in op && op.kind === "video" ? op.parameters.sourceVideoSlot : undefined;
    for (const [slot, input] of op.inputs.entries()) {
      const role = "kind" in op && op.kind === "video"
        ? (imageSlots!.has(slot) ? "image" : sourceVideoSlot === slot ? "video" : "none")
        : renderSlotRole(op.parameters, slot);
      if (role === "none") continue;
      if (input.kind === "blob") {
        const digest = blobDigest(input.blobId);
        if (digest) targets.set(input.blobId, { digest, role });
      } else if (input.kind === "artifact_revision") {
        const content = db.prepare(`SELECT r.content_json FROM artifact_revisions r JOIN artifacts a ON a.id=r.artifact_id
          WHERE r.artifact_id=? AND r.id=? AND a.owner_id=? AND a.conversation_id=?`)
          .get(input.artifactId, input.revisionId, scope.ownerId, scope.conversationId) as { content_json: string } | undefined;
        const parsed = content ? JSON.parse(content.content_json) as { format?: string; blobId?: string } : undefined;
        if (parsed?.format === "media" && parsed.blobId) {
          const digest = revisionBlobDigest(input.revisionId, parsed.blobId);
          if (digest) targets.set(parsed.blobId, { digest, role });
        }
      }
    }
  }
  const probes = new Map<string, RenderFileProbe>();
  for (const [blobId, { digest, role }] of targets) {
    try {
      // 按槽位角色探测：音频槽（供应商旁白 MP3 与本地登记 WAV 音乐）按文件本身核对解码事实，
      // 哪种槽位接受哪种封装由 prepare 的 MIME 边界决定；图片槽核实实际解码，视频槽是视频事实
      // （timed/narrated 画面允许自带原声，执行时明确丢弃）。
      if (role === "audio") {
        const { durationMs, mimeType } = await probeAudioOutputFile(blobs.filePath(digest));
        probes.set(blobId, { ok: true, kind: "audio", durationMs, mimeType });
      }
      else if (role === "image") {
        const facts = await probeImageFile(blobs.filePath(digest));
        probes.set(blobId, { ok: true, kind: "image", width: facts.width, height: facts.height, sizeBytes: blobs.get(scope.ownerId,blobId).size_bytes });
      } else {
        const facts = await probeVideoFile(blobs.filePath(digest), ffprobePath);
        probes.set(blobId, { ok: true, kind: "video", ...facts, sizeBytes: blobs.get(scope.ownerId, blobId).size_bytes });
      }
    } catch (error) {
      if (!(error instanceof InvalidVideoFile || error instanceof InvalidAudioFile || error instanceof InvalidAudioOutput || error instanceof InvalidImageFile)) throw error;
      probes.set(blobId, { ok: false, reason: `媒体文件不可读：${String(error instanceof Error ? error.message : error)}` });
    }
  }
  return probes;
}

// 管道输出不能回填 RIFF 长度。短试听与配乐使用已经收齐的 48 kHz 双声道 PCM。
export function stereoWav(pcm: Buffer) {
  if (!pcm.length || pcm.length % 4) throw new Error("双声道音频采样不完整。");
  const header = Buffer.alloc(44);
  header.write("RIFF"); header.writeUInt32LE(pcm.length+36,4); header.write("WAVEfmt ",8);
  header.writeUInt32LE(16,16); header.writeUInt16LE(1,20); header.writeUInt16LE(2,22);
  header.writeUInt32LE(48000,24); header.writeUInt32LE(192000,28); header.writeUInt16LE(4,32);
  header.writeUInt16LE(16,34); header.write("data",36); header.writeUInt32LE(pcm.length,40);
  return Buffer.concat([header, pcm]);
}
