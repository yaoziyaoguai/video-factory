// S25-P6-S2 跨轨共享故事板联系表实现（零 drawtext / 零外部字体依赖，Node 内存 5x7 点阵角标 + rgb24 网格拼接）
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { AgentToolError } from "../errors.js";
import {
  createAbortError,
  createExecutionSignal,
  LIGHTWEIGHT_FFMPEG_FILTER_THREAD_ARGS,
  LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
  LIGHTWEIGHT_FFMPEG_OUTPUT_THREAD_ARGS,
  LIGHTWEIGHT_FFMPEG_PER_INPUT_THREAD_ARGS,
  LOCAL_AV_MEDIA_FORMATS,
  runInMediaLane,
} from "../local-media-scheduler.js";
import { probeVideoFile, type VideoFileFacts } from "../media-probe.js";
import { scanShotBoundaries } from "./cut-boundaries.js";
import { getCachedFullVideoShotBoundaryAnalysis } from "./media-review.js";

export interface StoryboardShotItem {
  /** 1-based 成片镜头序号 */
  shotIndex: number;
  /** 成片输出轴起始毫秒 */
  outputStartMs: number;
  /** 成片输出轴结束毫秒 */
  outputEndMs: number;
  /** 取样代表帧在成片中的毫秒时间点 */
  sampleTimeMs: number;
  /** 可选简短来源槽标签（仅如 "S1" / "S2"，不含文件名或路径） */
  slotLabel?: string;
}

export interface StoryboardSequence {
  startMs: number;
  endMs: number;
  crop?: { x: number; y: number; width: number; height: number };
}

export interface RenderStoryboardSheetsOptions {
  revisionId?: string;
  /** 可选内容摘要，仅由已重验权限与版本的服务端调用方传入，用于内存故事板结果与切点扫描复用。 */
  blobDigest?: string;
  /** 可选已探测视频元数据，避免调用方刚探测后再次拉起 ffprobe。 */
  probeFacts?: VideoFileFacts;
  sequence?: StoryboardSequence;
  /** 成片视频本地物理路径 */
  videoPath: string;
  /** 成片视频总时长（毫秒） */
  videoDurationMs: number;
  /** 显式时间线镜头列表；缺省或为空时内部自动执行硬切边界扫描切分镜头 */
  shots?: readonly StoryboardShotItem[];
  /** 每页网格列数（默认 3） */
  columns?: number;
  /** 每页网格行数（默认 3，每页最多 9 镜；最多生成 3 页 = 27 镜） */
  rows?: number;
  /** 单格缩略图宽度（默认 426，3 列总宽 <= 1280px） */
  tileWidth?: number;
  signal?: AbortSignal;
}

export interface RenderedStoryboardPage {
  /** 1-based 页码 */
  pageIndex: number;
  /** 总页数 */
  totalPages: number;
  /** 本页覆盖的成片镜头列表 */
  coveredShots: readonly StoryboardShotItem[];
  width: number;
  height: number;
  mimeType: "image/jpeg";
  bytes: Buffer;
}

export interface RenderStoryboardSheetsResult {
  totalShotCount: number;
  coveredShotCount: number;
  pages: readonly RenderedStoryboardPage[];
  summaryText: string;
}

const SEQUENCE_LIMIT = 9;
const MAX_STORYBOARD_PAGES = 3;
const MAX_STORYBOARD_SHOTS = 27;
const MAX_SHEET_WIDTH = 1280;
const TILE_GAP_PX = 2;
const STORYBOARD_DECODE_BATCH_SIZE = 9;
const FFMPEG_TILE_TIMEOUT_MS = 30_000;
const FFMPEG_ENCODE_TIMEOUT_MS = 30_000;
const DEFAULT_ASPECT_RATIO = 16 / 9;

const STORYBOARD_CACHE_VERSION = 1;
const MAX_STORYBOARD_CACHE_ENTRIES = 16;
const MAX_STORYBOARD_CACHE_BYTES = 12 * 1024 * 1024;
const storyboardSheetCache = new Map<string, { result: RenderStoryboardSheetsResult; bytes: number }>();
let storyboardSheetCacheBytes = 0;

export function clearStoryboardSheetCache(): void {
  storyboardSheetCache.clear();
  storyboardSheetCacheBytes = 0;
}

function cloneStoryboardResult(source: RenderStoryboardSheetsResult): RenderStoryboardSheetsResult {
  return {
    totalShotCount: source.totalShotCount,
    coveredShotCount: source.coveredShotCount,
    summaryText: source.summaryText,
    pages: source.pages.map(page => ({
      ...page,
      coveredShots: page.coveredShots.map(shot => ({ ...shot })),
      bytes: Buffer.from(page.bytes),
    })),
  };
}

function writeStoryboardSheetCache(key: string, result: RenderStoryboardSheetsResult): void {
  const bytes = result.pages.reduce((sum, page) => sum + page.bytes.length, 0);
  if (bytes > MAX_STORYBOARD_CACHE_BYTES) return;
  const existing = storyboardSheetCache.get(key);
  if (existing) {
    storyboardSheetCacheBytes -= existing.bytes;
    storyboardSheetCache.delete(key);
  }
  storyboardSheetCache.set(key, { result: cloneStoryboardResult(result), bytes });
  storyboardSheetCacheBytes += bytes;
  while (storyboardSheetCache.size > MAX_STORYBOARD_CACHE_ENTRIES || storyboardSheetCacheBytes > MAX_STORYBOARD_CACHE_BYTES) {
    const oldest = storyboardSheetCache.keys().next().value;
    if (!oldest) break;
    const evicted = storyboardSheetCache.get(oldest);
    storyboardSheetCache.delete(oldest);
    if (evicted) storyboardSheetCacheBytes -= evicted.bytes;
  }
}

// 格间深灰分隔线与空余格深灰底色
const GAP_RGB: readonly [number, number, number] = [28, 28, 32];
const EMPTY_TILE_RGB: readonly [number, number, number] = [20, 20, 24];

// 内置 5x7 ASCII 点阵字模（零外部字体/零 drawtext 依赖，覆盖角标所需的 # 0-9 . - s S : 空格 及常见槽位字母）
const BITMAP_FONT_5X7: Readonly<Record<string, readonly string[]>> = {
  " ": [".....", ".....", ".....", ".....", ".....", ".....", "....."],
  "#": [".#.#.", ".#.#.", "#####", ".#.#.", "#####", ".#.#.", ".#.#."],
  ".": [".....", ".....", ".....", ".....", ".....", ".##..", ".##.."],
  "-": [".....", ".....", ".....", "#####", ".....", ".....", "....."],
  ":": [".....", ".##..", ".##..", ".....", ".##..", ".##..", "....."],
  "/": ["....#", "...#.", "...#.", "..#..", ".#...", ".#...", "#...."],
  "_": [".....", ".....", ".....", ".....", ".....", ".....", "#####"],
  "0": [".###.", "#...#", "#..##", "#.#.#", "##..#", "#...#", ".###."],
  "1": ["..#..", ".##..", "..#..", "..#..", "..#..", "..#..", ".###."],
  "2": [".###.", "#...#", "....#", "..##.", ".#...", "#....", "#####"],
  "3": [".###.", "#...#", "....#", "..##.", "....#", "#...#", ".###."],
  "4": ["...#.", "..##.", ".#.#.", "#..#.", "#####", "...#.", "...#."],
  "5": ["#####", "#....", "####.", "....#", "....#", "#...#", ".###."],
  "6": [".###.", "#....", "####.", "#...#", "#...#", "#...#", ".###."],
  "7": ["#####", "....#", "...#.", "..#..", ".#...", ".#...", ".#..."],
  "8": [".###.", "#...#", "#...#", ".###.", "#...#", "#...#", ".###."],
  "9": [".###.", "#...#", "#...#", ".####", "....#", "...#.", ".##.."],
  "s": [".....", ".....", ".####", "#....", ".###.", "....#", "####."],
  "S": [".####", "#....", "#....", ".###.", "....#", "....#", "####."],
  "A": [".###.", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
  "B": ["####.", "#...#", "#...#", "####.", "#...#", "#...#", "####."],
  "C": [".###.", "#...#", "#....", "#....", "#....", "#...#", ".###."],
  "D": ["####.", "#...#", "#...#", "#...#", "#...#", "#...#", "####."],
  "E": ["#####", "#....", "#....", "####.", "#....", "#....", "#####"],
  "F": ["#####", "#....", "#....", "####.", "#....", "#....", "#...."],
  "G": [".###.", "#...#", "#....", "#..##", "#...#", "#...#", ".###."],
  "H": ["#...#", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
  "I": [".###.", "..#..", "..#..", "..#..", "..#..", "..#..", ".###."],
  "J": ["..###", "...#.", "...#.", "...#.", "#..#.", "#..#.", ".##.."],
  "K": ["#...#", "#..#.", "#.#..", "##...", "#.#..", "#..#.", "#...#"],
  "L": ["#....", "#....", "#....", "#....", "#....", "#....", "#####"],
  "M": ["#...#", "##.##", "#.#.#", "#...#", "#...#", "#...#", "#...#"],
  "N": ["#...#", "##..#", "#.#.#", "#..##", "#...#", "#...#", "#...#"],
  "O": [".###.", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
  "P": ["####.", "#...#", "#...#", "####.", "#....", "#....", "#...."],
  "Q": [".###.", "#...#", "#...#", "#...#", "#.#.#", "#..#.", ".##.#"],
  "R": ["####.", "#...#", "#...#", "####.", "#.#..", "#..#.", "#...#"],
  "T": ["#####", "..#..", "..#..", "..#..", "..#..", "..#..", "..#.."],
  "U": ["#...#", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
  "V": ["#...#", "#...#", "#...#", "#...#", ".#.#.", ".#.#.", "..#.."],
  "W": ["#...#", "#...#", "#...#", "#...#", "#.#.#", "##.##", "#...#"],
  "X": ["#...#", ".#.#.", "..#..", "..#..", "..#..", ".#.#.", "#...#"],
  "Y": ["#...#", ".#.#.", "..#..", "..#..", "..#..", "..#..", "..#.."],
  "Z": ["#####", "....#", "...#.", "..#..", ".#...", "#....", "#####"],
};

function sanitizeSlotLabel(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.trim().replace(/[^A-Za-z0-9_:\-]/g, "").slice(0, 8);
  return cleaned.length > 0 ? cleaned : undefined;
}

function normalizeShotItem(shot: StoryboardShotItem, fallbackIndex: number, durationMs: number): StoryboardShotItem {
  const maxSampleMs = durationMs > 1 ? durationMs - 1 : 0;
  const outputStartMs = Math.max(0, Math.min(durationMs, Math.round(Number.isFinite(shot.outputStartMs) ? shot.outputStartMs : 0)));
  const outputEndMs = Math.max(outputStartMs, Math.min(durationMs, Math.round(Number.isFinite(shot.outputEndMs) ? shot.outputEndMs : durationMs)));
  const spanMs = outputEndMs - outputStartMs;

  let sampleTimeMs = Number.isFinite(shot.sampleTimeMs)
    && shot.sampleTimeMs >= outputStartMs
    && shot.sampleTimeMs <= outputEndMs
    && shot.sampleTimeMs < durationMs
    ? Math.round(shot.sampleTimeMs)
    : Math.round((outputStartMs + outputEndMs) / 2);

  // 镜头跨度超过 260ms 时将抽帧点夹在 [start+120, end-120] 避开硬切过渡帧，且严格 < videoDurationMs。
  if (spanMs > 260) {
    const safeLo = Math.min(maxSampleMs, outputStartMs + 120);
    const safeHi = Math.max(safeLo, Math.min(maxSampleMs, outputEndMs - 120));
    sampleTimeMs = Math.max(safeLo, Math.min(safeHi, sampleTimeMs));
  } else {
    sampleTimeMs = Math.max(0, Math.min(maxSampleMs, sampleTimeMs));
  }

  const slotLabel = sanitizeSlotLabel(shot.slotLabel);
  return {
    shotIndex: Number.isInteger(shot.shotIndex) && shot.shotIndex > 0 ? shot.shotIndex : fallbackIndex,
    outputStartMs,
    outputEndMs,
    sampleTimeMs,
    ...(slotLabel ? { slotLabel } : {}),
  };
}

function selectUniformShots(shots: readonly StoryboardShotItem[], maxCount: number): StoryboardShotItem[] {
  if (shots.length <= maxCount) return [...shots];
  if (maxCount <= 1) return [shots[0]!];
  const out: StoryboardShotItem[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < maxCount; i++) {
    const idx = i === 0
      ? 0
      : i === maxCount - 1
        ? shots.length - 1
        : Math.round((i * (shots.length - 1)) / (maxCount - 1));
    if (!seen.has(idx)) {
      seen.add(idx);
      out.push(shots[idx]!);
    }
  }
  return out;
}

/** 在单格 rgb24 缓冲左上角叠加半透明深底条与 2x 放大 5x7 纯白点阵角标（绝不含文件名/路径/用户文本）。 */
function drawTileBadge(tileRgb: Buffer, tileW: number, tileH: number, label: string): void {
  const scale = label.length * 12 + 10 <= tileW ? 2 : 1;
  const charW = 5 * scale;
  const charH = 7 * scale;
  const pitchX = charW + scale;
  const padX = 6;
  const padY = 4;
  const maxChars = Math.max(1, Math.floor((tileW - padX * 2 + scale) / pitchX));
  const text = label.slice(0, maxChars);
  for (let ci = 0; ci < text.length; ci++) {
    const ch = text[ci]!;
    const glyph = BITMAP_FONT_5X7[ch] ?? BITMAP_FONT_5X7[ch.toUpperCase()] ?? BITMAP_FONT_5X7[" "]!;
    const originX = padX + ci * pitchX;
    for (let gy = 0; gy < 7; gy++) {
      const rowBits = glyph[gy]!;
      for (let gx = 0; gx < 5; gx++) {
        if (rowBits[gx] !== "#") continue;
        for (let sy = 0; sy < scale; sy++) {
          const py = padY + gy * scale + sy;
          if (py < 0 || py >= tileH) continue;
          for (let sx = 0; sx < scale; sx++) {
            const px = originX + gx * scale + sx;
            if (px < 0 || px >= tileW) continue;
            const off = (py * tileW + px) * 3;
            tileRgb[off] = 255;
            tileRgb[off + 1] = 255;
            tileRgb[off + 2] = 255;
          }
        }
      }
    }
  }
}

async function decodeTiles(
  videoPath: string,
  timeMs: number,
  tileW: number,
  tileH: number,
  sequence: StoryboardSequence | undefined,
  displayScale: string | undefined,
  signal?: AbortSignal,
) {
  const expectedBytes = tileW * tileH * 3;
  return runInMediaLane("ffmpeg", async () => {
    const execScope = createExecutionSignal(signal, FFMPEG_TILE_TIMEOUT_MS);
    const crop = sequence?.crop;
    const limit = sequence ? SEQUENCE_LIMIT + 1 : 1;
    const vf = [
      "settb=AVTB",
      `trim=start_pts=${timeMs * 1000}${sequence ? ":end_pts=" + sequence.endMs * 1000 : ""}`,
      `trim=end_frame=${limit}`,
      ...(displayScale ? [displayScale, "setsar=1"] : []),
      ...(crop ? [`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}:exact=1`] : []),
      `scale=${tileW}:${tileH}:force_original_aspect_ratio=decrease,pad=${tileW}:${tileH}:(ow-iw)/2:(oh-ih)/2:color=0x141418,format=rgb24`, "showinfo=checksum=0",
    ].join(",");
    const child = spawn("ffmpeg", [
      "-nostdin",
      "-v", "info", "-hide_banner", "-nostats", "-copyts", "-start_at_zero",
      ...LOCAL_AV_MEDIA_FORMATS,
      ...LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
      "-ss", (Math.max(0, timeMs) / 1000).toFixed(3),
      "-i", videoPath,
      "-an",
      "-frames:v", String(limit), "-fps_mode", "passthrough",
      "-vf", vf,
      ...LIGHTWEIGHT_FFMPEG_OUTPUT_THREAD_ARGS,
      "-f", "rawvideo",
      "-pix_fmt", "rgb24",
      "pipe:1",
    ], { signal: execScope.signal, stdio: ["ignore", "pipe", "pipe"] });

    let stderr = "";
    const chunks: Buffer[] = [];
    const closed = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    const readStdout = async () => {
      for await (const chunk of child.stdout) chunks.push(Buffer.from(chunk));
    };
    const readStderr = async () => {
      for await (const chunk of child.stderr) {
        if (stderr.length < 32 * 1024) stderr += chunk.toString("utf8");
      }
    };
    try {
      const [code] = await Promise.all([closed, readStdout(), readStderr()]);
      if (signal?.aborted) throw createAbortError(signal);
      if (execScope.timedOut()) throw execScope.signal.reason;
      if (code !== 0) {
        throw new AgentToolError("INVALID_INPUT", `故事板解码失败（t=${timeMs}ms, code=${code}）。`);
      }
      const raw = Buffer.concat(chunks);
      // showinfo 读取滤镜的微秒时基，禁止用请求的 seek 时间或名义帧率代替实际 PTS。
      const times = Array.from(stderr.matchAll(/\[Parsed_showinfo_\d+ @ [^\]]+\]\s+n:\s*\d+\s+pts:\s*(-?\d+)/g),
        match => Number(match[1]) / 1000);
      if (!times.length || raw.length !== times.length * expectedBytes
        || times.some((ms, i) => ms < timeMs || (sequence && ms >= sequence.endMs) || (i && ms <= times[i - 1]!))) {
        throw new AgentToolError("INVALID_INPUT", `故事板区间无可用帧或无法核对实际帧时间（t=${timeMs}ms）。`);
      }
      return times.map((ms, i) => ({ ms, rgb: raw.subarray(i * expectedBytes, (i + 1) * expectedBytes) }));
    } finally {
      execScope.cleanup();
    }
  }, signal);
}

/** 构造故事板多镜格批量解码的受控 FFmpeg 参数：每个 `-i` 前均重复 per-input 白名单与单线程解码上限。 */
export function buildDecodeTilesBatchArgs(
  videoPath: string,
  shots: readonly Pick<StoryboardShotItem, "sampleTimeMs">[],
  tileW: number,
  tileH: number,
): string[] {
  const args: string[] = [
    "-nostdin",
    "-v", "info", "-hide_banner", "-nostats",
    "-copyts", "-start_at_zero",
    ...LIGHTWEIGHT_FFMPEG_FILTER_THREAD_ARGS,
  ];
  for (const shot of shots) {
    // protocol_whitelist / format_whitelist / threads 均为 FFmpeg per-input 选项，必须作用于每个 -i。
    args.push(
      ...LOCAL_AV_MEDIA_FORMATS,
      ...LIGHTWEIGHT_FFMPEG_PER_INPUT_THREAD_ARGS,
      "-ss", (Math.max(0, shot.sampleTimeMs) / 1000).toFixed(3),
      "-i", videoPath,
    );
  }
  const filterParts = shots.map((shot, idx) =>
    `[${idx}:v]settb=AVTB,trim=start_pts=${shot.sampleTimeMs * 1000},trim=end_frame=1,scale=${tileW}:${tileH}:force_original_aspect_ratio=decrease,pad=${tileW}:${tileH}:(ow-iw)/2:(oh-ih)/2:color=0x141418,format=rgb24,showinfo@tile${idx}=checksum=0,setpts=PTS-STARTPTS[t${idx}]`,
  );
  const concatInputs = shots.map((_, idx) => `[t${idx}]`).join("");
  filterParts.push(`${concatInputs}concat=n=${shots.length}:v=1:a=0[out]`);
  args.push(
    "-filter_complex", filterParts.join(";"),
    "-map", "[out]",
    "-an",
    "-fps_mode", "passthrough",
    ...LIGHTWEIGHT_FFMPEG_OUTPUT_THREAD_ARGS,
    "-f", "rawvideo",
    "-pix_fmt", "rgb24",
    "pipe:1",
  );
  return args;
}

/** 单次 FFmpeg 进程合并解码一批离散镜格（最多 9 格/页），用命名 showinfo 核对每格真实 PTS；遇异常回退逐格解码。 */
async function decodeTilesBatch(
  videoPath: string,
  shots: readonly StoryboardShotItem[],
  tileW: number,
  tileH: number,
  signal?: AbortSignal,
): Promise<Array<{ ms: number; rgb: Buffer }> | null> {
  if (shots.length < 2) return null;
  const expectedBytes = tileW * tileH * 3;
  return runInMediaLane("ffmpeg", async () => {
    const execScope = createExecutionSignal(signal, FFMPEG_TILE_TIMEOUT_MS + shots.length * 4_000);
    const args = buildDecodeTilesBatchArgs(videoPath, shots, tileW, tileH);
    const child = spawn("ffmpeg", args, { signal: execScope.signal, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    const chunks: Buffer[] = [];
    const closed = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    const readStdout = async () => {
      for await (const chunk of child.stdout) chunks.push(Buffer.from(chunk));
    };
    const readStderr = async () => {
      for await (const chunk of child.stderr) {
        if (stderr.length < 64 * 1024) stderr += chunk.toString("utf8");
      }
    };
    try {
      const [code] = await Promise.all([closed, readStdout(), readStderr()]);
      if (signal?.aborted) throw createAbortError(signal);
      if (execScope.timedOut() || code !== 0) return null;
      const raw = Buffer.concat(chunks);
      if (raw.length !== shots.length * expectedBytes) return null;
      const timesByIndex = new Map<number, number>();
      for (const match of stderr.matchAll(/\[showinfo@tile(\d+) @ [^\]]+\]\s+n:\s*\d+\s+pts:\s*(-?\d+)/g)) {
        const idx = Number(match[1]);
        const ms = Number(match[2]) / 1000;
        if (!timesByIndex.has(idx)) timesByIndex.set(idx, ms);
      }
      if (timesByIndex.size !== shots.length) return null;
      const out: Array<{ ms: number; rgb: Buffer }> = [];
      for (let i = 0; i < shots.length; i++) {
        const ms = timesByIndex.get(i);
        if (ms === undefined || ms < shots[i]!.sampleTimeMs) return null;
        out.push({ ms, rgb: raw.subarray(i * expectedBytes, (i + 1) * expectedBytes) });
      }
      return out;
    } catch (error) {
      if (signal?.aborted) throw createAbortError(signal);
      return null;
    } finally {
      execScope.cleanup();
      if (child.exitCode === null && !child.killed) child.kill();
    }
  }, signal);
}

async function encodeSheetRgb24ToJpeg(
  sheetRgb: Buffer,
  width: number,
  height: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  return runInMediaLane("ffmpeg", async () => {
    const execScope = createExecutionSignal(signal, FFMPEG_ENCODE_TIMEOUT_MS);
    const child = spawn("ffmpeg", [
      "-nostdin",
      "-v", "error",
      "-f", "rawvideo",
      "-pix_fmt", "rgb24",
      "-s", `${width}x${height}`,
      "-i", "pipe:0",
      "-frames:v", "1",
      "-c:v", "mjpeg",
      "-q:v", "4",
      "-f", "image2pipe",
      "pipe:1",
    ], { signal: execScope.signal, stdio: ["pipe", "pipe", "pipe"] });

    let stderr = "";
    const chunks: Buffer[] = [];
    const closed = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    const readStdout = async () => {
      for await (const chunk of child.stdout) chunks.push(Buffer.from(chunk));
    };
    const readStderr = async () => {
      for await (const chunk of child.stderr) {
        if (stderr.length < 32 * 1024) stderr += chunk.toString("utf8");
      }
    };
    const writeStdin = new Promise<void>((resolve, reject) => {
      child.stdin.once("error", err => {
        // EPIPE 在进程提前退出时由 close 统一报错
        if ((err as NodeJS.ErrnoException).code === "EPIPE") resolve();
        else reject(err);
      });
      child.stdin.end(sheetRgb, () => resolve());
    });
    try {
      const [code] = await Promise.all([closed, readStdout(), readStderr(), writeStdin]);
      if (signal?.aborted) throw createAbortError(signal);
      if (code !== 0) {
        throw new AgentToolError("INVALID_INPUT", `故事板 JPEG 编码失败（code=${code}）：${stderr.trim() || "ffmpeg error"}`);
      }
      const jpeg = Buffer.concat(chunks);
      if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
        throw new AgentToolError("INVALID_INPUT", "故事板 JPEG 编码输出为空或格式无效。");
      }
      return jpeg;
    } finally {
      execScope.cleanup();
    }
  }, signal);
}

function fillRgbBuffer(buf: Buffer, rgb: readonly [number, number, number]): void {
  const [r, g, b] = rgb;
  for (let i = 0; i < buf.length; i += 3) {
    buf[i] = r;
    buf[i + 1] = g;
    buf[i + 2] = b;
  }
}

function blitTileToSheet(
  sheetRgb: Buffer,
  sheetW: number,
  tileRgb: Buffer,
  tileW: number,
  tileH: number,
  destX: number,
  destY: number,
): void {
  const rowBytes = tileW * 3;
  for (let y = 0; y < tileH; y++) {
    const srcOff = y * rowBytes;
    const dstOff = ((destY + y) * sheetW + destX) * 3;
    tileRgb.copy(sheetRgb, dstOff, srcOff, srcOff + rowBytes);
  }
}

function fillRectRgb(
  sheetRgb: Buffer,
  sheetW: number,
  destX: number,
  destY: number,
  rectW: number,
  rectH: number,
  rgb: readonly [number, number, number],
): void {
  const [r, g, b] = rgb;
  for (let y = 0; y < rectH; y++) {
    let off = ((destY + y) * sheetW + destX) * 3;
    for (let x = 0; x < rectW; x++) {
      sheetRgb[off] = r;
      sheetRgb[off + 1] = g;
      sheetRgb[off + 2] = b;
      off += 3;
    }
  }
}

async function detectAutoShots(
  videoPath: string,
  durationMs: number,
  frameRate: number | null | undefined,
  blobDigest: string | undefined,
  hasAudio: boolean,
  signal?: AbortSignal,
): Promise<StoryboardShotItem[]> {
  if (durationMs < 200) {
    return [normalizeShotItem({ shotIndex: 1, outputStartMs: 0, outputEndMs: durationMs, sampleTimeMs: Math.floor(durationMs / 2) }, 1, durationMs)];
  }
  const cachedAnalysis = blobDigest
    ? getCachedFullVideoShotBoundaryAnalysis(blobDigest, durationMs, frameRate ?? null, hasAudio)
    : null;
  const analysis = cachedAnalysis ?? (await scanShotBoundaries(videoPath, { startMs: 0, endMs: durationMs }, durationMs, {
    isScoped: false,
    frameRate: frameRate ?? null,
    padOutsideScope: false,
    maxCoarseFrames: 240,
    ...(signal ? { signal } : {}),
  })).analysis;
  const insideCutTimes = analysis.cuts
    .filter(c => c.relation === "inside" && c.atMs > 0 && c.atMs < durationMs)
    .map(c => Math.round(c.atMs))
    .sort((a, b) => a - b);

  const bounds: number[] = [0];
  for (const cutMs of insideCutTimes) {
    if (cutMs > bounds[bounds.length - 1]!) bounds.push(cutMs);
  }
  if (durationMs > bounds[bounds.length - 1]!) bounds.push(durationMs);
  if (bounds.length < 2) {
    return [normalizeShotItem({ shotIndex: 1, outputStartMs: 0, outputEndMs: durationMs, sampleTimeMs: Math.floor(durationMs / 2) }, 1, durationMs)];
  }

  const shots: StoryboardShotItem[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const startMs = bounds[i]!;
    const endMs = bounds[i + 1]!;
    shots.push(normalizeShotItem({
      shotIndex: i + 1,
      outputStartMs: startMs,
      outputEndMs: endMs,
      sampleTimeMs: Math.round((startMs + endMs) / 2),
    }, i + 1, durationMs));
  }
  return shots;
}

export async function renderStoryboardContactSheets(
  options: RenderStoryboardSheetsOptions,
): Promise<RenderStoryboardSheetsResult> {
  if (options.signal?.aborted) throw createAbortError(options.signal);
  if (!options.videoPath?.trim()) {
    throw new AgentToolError("INVALID_INPUT", "renderStoryboardContactSheets 缺少有效的视频路径。");
  }
  const probeFacts = options.probeFacts ?? await probeVideoFile(options.videoPath, undefined, options.signal);
  const durationMs = Math.max(
    1,
    Math.round(
      Number.isFinite(options.videoDurationMs) && options.videoDurationMs > 0
        ? options.videoDurationMs
        : (probeFacts?.videoDurationMs ?? 1),
    ),
  );

  const { sequence, revisionId } = options;
  const crop = sequence?.crop;
  if (sequence && (!Number.isSafeInteger(sequence.startMs) || !Number.isSafeInteger(sequence.endMs)
    || sequence.startMs < 0 || sequence.startMs >= sequence.endMs || sequence.endMs > durationMs)) {
    throw new AgentToolError("INVALID_INPUT", "连续取帧区间无效或超出视频时长。");
  }
  if (crop && (![crop.x, crop.y, crop.width, crop.height].every(Number.isSafeInteger)
    || crop.x < 0 || crop.y < 0 || crop.width < 2 || crop.height < 2
    || crop.x + crop.width > (probeFacts?.displayWidth ?? probeFacts?.width ?? 0)
    || crop.y + crop.height > (probeFacts?.displayHeight ?? probeFacts?.height ?? 0))) {
    throw new AgentToolError("INVALID_INPUT", "裁区无效或超出画面。");
  }
  // 1) 推导并规范化全部镜头列表
  let normalizedShots: StoryboardShotItem[];
  if (sequence) {
    normalizedShots = [];
  } else if (options.shots && options.shots.length > 0) {
    normalizedShots = [...options.shots]
      .map((s, origIdx) => ({ s, origIdx }))
      .sort((a, b) => (a.s.shotIndex - b.s.shotIndex) || (a.origIdx - b.origIdx))
      .map((entry, idx) => normalizeShotItem(entry.s, idx + 1, durationMs));
  } else {
    normalizedShots = await detectAutoShots(
      options.videoPath,
      durationMs,
      probeFacts?.nominalFrameRate ?? probeFacts?.frameRate,
      options.blobDigest,
      Boolean(probeFacts?.hasAudio),
      options.signal,
    );
  }

  const columns = sequence ? 3 : Math.max(1, Math.min(6, Math.round(options.columns ?? 3)));
  const rows = sequence ? 3 : Math.max(1, Math.min(6, Math.round(options.rows ?? 3)));
  const perPage = columns * rows;
  const maxCoveredShots = Math.min(MAX_STORYBOARD_SHOTS, perPage * MAX_STORYBOARD_PAGES);
  const coveredShots = selectUniformShots(normalizedShots, maxCoveredShots);

  // 2) 计算单格与整页偶数尺寸（确保含 2px 格间分隔线总宽严格 <= 1280px）
  const maxTileW = Math.max(64, Math.floor((MAX_SHEET_WIDTH - (columns - 1) * TILE_GAP_PX) / columns) & ~1);
  const requestedTileW = Math.max(64, Math.round(options.tileWidth ?? 426)) & ~1;
  const tileW = Math.max(revisionId ? 210 : 64, Math.min(requestedTileW, maxTileW));

  const srcW = crop?.width ?? probeFacts?.displayWidth ?? probeFacts?.width ?? 0;
  const srcH = crop?.height ?? probeFacts?.displayHeight ?? probeFacts?.height ?? 0;
  const aspectRatio = srcW > 0 && srcH > 0 ? srcW / srcH : DEFAULT_ASPECT_RATIO;
  const imageH = Math.max(160, Math.min(426, Math.round(tileW / aspectRatio) & ~1));
  const badgeH = crop ? 44 : 22;
  const tileH = imageH + badgeH;

  const sheetW = columns * tileW + (columns - 1) * TILE_GAP_PX;
  const sheetH = rows * tileH + (rows - 1) * TILE_GAP_PX;

  const sheetCacheKey = options.blobDigest
    ? JSON.stringify({
        v: STORYBOARD_CACHE_VERSION,
        blobDigest: options.blobDigest,
        revisionId: revisionId ?? null,
        durationMs,
        srcW,
        srcH,
        fps: probeFacts?.nominalFrameRate ?? probeFacts?.frameRate ?? null,
        columns,
        rows,
        tileW,
        imageH,
        sequence: sequence ?? null,
        totalShotCount: normalizedShots.length,
        shots: sequence ? null : coveredShots.map(s => [s.shotIndex, s.outputStartMs, s.outputEndMs, s.sampleTimeMs, s.slotLabel ?? ""]),
      })
    : null;
  if (sheetCacheKey) {
    const cached = storyboardSheetCache.get(sheetCacheKey);
    if (cached) {
      storyboardSheetCache.delete(sheetCacheKey);
      storyboardSheetCache.set(sheetCacheKey, cached);
      return cloneStoryboardResult(cached.result);
    }
  }

  const version = revisionId ? "V" + createHash("sha256").update(revisionId).digest("hex").slice(0, 10).toUpperCase() : "";
  const cropLabel = crop ? `C ${crop.x}:${crop.y}:${crop.width}:${crop.height}` : "";
  const displayScale = crop && probeFacts?.displayWidth && probeFacts.displayHeight
    ? `scale=${Math.round(probeFacts.displayWidth)}:${Math.round(probeFacts.displayHeight)}` : undefined;
  let frames: Array<{ ms: number; rgb: Buffer }>;
  if (sequence) {
    frames = await decodeTiles(options.videoPath, sequence.startMs, tileW, imageH, sequence, displayScale, options.signal);
  } else {
    frames = [];
    for (let offset = 0; offset < coveredShots.length; offset += STORYBOARD_DECODE_BATCH_SIZE) {
      if (options.signal?.aborted) throw createAbortError(options.signal);
      const chunk = coveredShots.slice(offset, offset + STORYBOARD_DECODE_BATCH_SIZE);
      const batched = chunk.length >= 2
        ? await decodeTilesBatch(options.videoPath, chunk, tileW, imageH, options.signal)
        : null;
      if (batched) {
        frames.push(...batched);
        continue;
      }
      for (const shot of chunk) {
        if (options.signal?.aborted) throw createAbortError(options.signal);
        frames.push((await decodeTiles(options.videoPath, shot.sampleTimeMs, tileW, imageH, undefined, undefined, options.signal))[0]!);
      }
    }
  }
  const next = sequence ? frames[SEQUENCE_LIMIT] : undefined;
  if (sequence) {
    frames.slice(0, SEQUENCE_LIMIT).forEach(({ ms }, index) => coveredShots.push({
      shotIndex: index + 1, outputStartMs: ms, outputEndMs: frames[index + 1]?.ms ?? sequence.endMs, sampleTimeMs: ms,
    }));
  }
  const totalShotCount = sequence ? coveredShots.length : normalizedShots.length;
  const decodedTiles = coveredShots.map((shot, i) => {
    const { ms, rgb } = frames[i]!;
    shot.sampleTimeMs = ms;
    const tile = Buffer.alloc(tileW * tileH * 3);
    drawTileBadge(tile, tileW, 22, `${version} ${(ms / 1000).toFixed(6)}s #${shot.shotIndex}`.trim());
    if (crop) drawTileBadge(tile.subarray(tileW * 22 * 3), tileW, 22, cropLabel);
    rgb.copy(tile, tileW * badgeH * 3);
    return tile;
  });

  // 4) 按页拼接 rows x columns 网格并一次编码为 image/jpeg
  const totalPages = Math.max(1, Math.ceil(coveredShots.length / perPage));
  const pages: RenderedStoryboardPage[] = [];
  for (let p = 0; p < totalPages; p++) {
    if (options.signal?.aborted) throw createAbortError(options.signal);
    const startIdx = p * perPage;
    const pageShots = coveredShots.slice(startIdx, startIdx + perPage);
    const sheetRgb = Buffer.allocUnsafe(sheetW * sheetH * 3);
    fillRgbBuffer(sheetRgb, GAP_RGB);

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < columns; c++) {
        const cellIdx = r * columns + c;
        const ox = c * (tileW + TILE_GAP_PX);
        const oy = r * (tileH + TILE_GAP_PX);
        if (cellIdx < pageShots.length) {
          blitTileToSheet(sheetRgb, sheetW, decodedTiles[startIdx + cellIdx]!, tileW, tileH, ox, oy);
        } else {
          fillRectRgb(sheetRgb, sheetW, ox, oy, tileW, tileH, EMPTY_TILE_RGB);
        }
      }
    }

    const jpegBytes = await encodeSheetRgb24ToJpeg(sheetRgb, sheetW, sheetH, options.signal);
    pages.push({
      pageIndex: p + 1,
      totalPages,
      coveredShots: pageShots,
      width: sheetW,
      height: sheetH,
      mimeType: "image/jpeg",
      bytes: jpegBytes,
    });
  }

  const shotListText = coveredShots
    .map(s => `#${s.shotIndex}(${(s.outputStartMs / 1000).toFixed(1)}-${(s.outputEndMs / 1000).toFixed(1)}s${s.slotLabel ? `/${s.slotLabel}` : ""})`)
    .join("、");
  const overview = totalShotCount > coveredShots.length
    ? `成片故事板联系表（共 ${totalShotCount} 镜，故事板均匀覆盖 ${coveredShots.length} 镜，共 ${totalPages} 页 ${columns}x${rows} 网格）：${shotListText}`
    : `成片故事板联系表（共 ${totalShotCount} 镜，完整覆盖全部 ${coveredShots.length} 镜，共 ${totalPages} 页 ${columns}x${rows} 网格）：${shotListText}`;

  const result: RenderStoryboardSheetsResult = {
    totalShotCount,
    coveredShotCount: coveredShots.length,
    pages,
    summaryText: [
      revisionId ? `${version}=revisionId ${revisionId}` : "",
      sequence ? `连续实帧 [${sequence.startMs},${sequence.endMs})ms ${cropLabel}${next ? "，已截断，下帧 " + next.ms + "ms" : ""}` : overview,
      `按格实际 PTS(ms)：${coveredShots.map(s => s.sampleTimeMs).join(",")}`,
    ].filter(Boolean).join("；"),
  };
  if (sheetCacheKey) {
    writeStoryboardSheetCache(sheetCacheKey, result);
  }
  return result;
}
