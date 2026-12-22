import { spawn } from "node:child_process";
import {
  createAbortError,
  createExecutionSignal,
  LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
  LOCAL_AV_MEDIA_FORMATS,
  runInMediaLane,
} from "../local-media-scheduler.js";
import type { TimeRangeMs } from "./shot-evidence-scope.js";

// 纯本机 FFmpeg 切点与镜头边界检测：
// - 短范围（<= 20s）启用原生逐帧真实 PTS（-copyts -start_at_zero + showinfo）与 RGB24 空间分块/直方图分析，
//   精准定位 24fps 等非四分之一秒硬切及其前后保护帧（不产生 250ms/500ms 量化闪帧）；
// - 高帧率短窗（超出单遍 720 帧上限）自动降级为 4fps 粗扫 + 至多 6 处 ±450ms 原生逐帧微窗精修；
// - 长范围（> 20s）保持单遍低频有界粗扫（上限 360 帧），严格控制 CPU/内存；
// - 仅产出本地边界元数据，绝不输出画面像素、不扩大 read_artifact 或 ASR 授权范围。

export const SCAN_WIDTH = 32;
export const SCAN_HEIGHT = 18;
export const SCAN_GRAY_BYTES = SCAN_WIDTH * SCAN_HEIGHT;
export const SCAN_RGB_BYTES = SCAN_WIDTH * SCAN_HEIGHT * 3;

export const SHORT_CUT_SCAN_MAX_SPAN_MS = 20_000;
export const BOUNDARY_SEARCH_PAD_MS = 2_000;
export const MAX_EXACT_SCAN_FRAMES = 720;
export const MAX_COARSE_SCAN_FRAMES = 360;
const MAX_MICRO_REFINE_CUTS = 6;
const MICRO_REFINE_HALF_WINDOW_MS = 450;
const MIN_HARD_CUT_GAP_MS = 250;
const BLOCK_COLS = 4;
const BLOCK_ROWS = 3;
const BLOCK_W = SCAN_WIDTH / BLOCK_COLS; // 8
const BLOCK_H = SCAN_HEIGHT / BLOCK_ROWS; // 6
const DECODE_SCAN_TIMEOUT_MS = 120_000;

export type CutBoundaryConfidence = "high" | "medium";

export interface CutBoundaryDetail {
  /** 新镜头首帧的真实解码 PTS（毫秒），可直接用作 edit_video(action="patch") 的 startMs 或 endMs。 */
  atMs: number;
  /** 切点前上一镜头末帧的真实解码 PTS（毫秒），用于核对前后保护帧，防止闪帧或切伤邻镜。 */
  beforeMs: number;
  /** 相对本次审片范围 scopeRangeMs 的位置；adjacent_* 仅限本地边界元数据，不扩大画面/对白授权。 */
  relation: "inside" | "adjacent_before" | "adjacent_after";
  /** 可靠度：high 为清晰单帧硬切；medium 为较明显切点（含粗扫估算或轻微过渡）。 */
  confidence: CutBoundaryConfidence;
  /** 定位精度：exact_frame 为原生逐帧真实 PTS；coarse_scan 为长片低频粗扫估算。 */
  precision: "exact_frame" | "coarse_scan";
  /** 视觉突变综合分（RGB 像素差、空间分块与直方图混合，0–255）。 */
  deltaScore: number;
  /** 相对周围帧运动基线的突刺倍率。 */
  spikeRatio: number;
}

export interface RefinedPatchWindow {
  startMs: number;
  endMs: number;
  startConfidence: CutBoundaryConfidence | "scope_bound";
  endConfidence: CutBoundaryConfidence | "scope_bound";
  /** 替换起点前的上一镜末帧真实 PTS（命中可靠硬切时返回）。 */
  prevShotLastFrameMs: number | null;
  /** 替换起点对应的目标镜首帧真实 PTS。 */
  targetFirstFrameMs: number;
  /** 替换终点前的目标镜末帧真实 PTS（命中可靠硬切时返回）。 */
  targetLastFrameMs: number | null;
  /** 替换终点对应的下一镜首帧真实 PTS（命中可靠硬切时返回）。 */
  nextShotFirstFrameMs: number | null;
  /** 是否在紧邻邻域内对齐到了略超出 scopeRangeMs 的同镜真实硬切点。 */
  adjustedBeyondScope: boolean;
  note: string;
}

export interface ShotBoundaryAnalysis {
  precision: "exact_frame" | "coarse_scan";
  searchWindowMs: TimeRangeMs;
  decodedFrameCount: number;
  frameStepMs: number | null;
  cuts: CutBoundaryDetail[];
  refinedPatchWindow: RefinedPatchWindow | null;
}

export interface DecodedScanFrame {
  timeMs: number;
  ptsSec: number;
  rgb: Buffer;
  luma: Buffer;
}

export type ShotBoundaryScanPlan =
  | {
      kind: "coarse";
      searchWindowMs: TimeRangeMs;
      fps: number;
      maxFrames: number;
    }
  | {
      kind: "exact";
      searchWindowMs: TimeRangeMs;
      maxFrames: number;
    }
  | {
      kind: "coarse_then_refine";
      searchWindowMs: TimeRangeMs;
      coarseFps: number;
      coarseMaxFrames: number;
      maxTotalFrames: number;
    };

export interface BoundaryScanMeta {
  file: string;
  durationMs: number;
  scope: TimeRangeMs;
  isScoped: boolean;
  padOutsideScope: boolean;
  plan: ShotBoundaryScanPlan;
  /** 仅当 FFmpeg 正常退出、帧与 PTS 对齐且未触达上限时为 true，才允许同次等价复用。 */
  completeUnclipped: boolean;
}

export interface VisualBoundaryScanResult {
  frames: DecodedScanFrame[];
  analysis: ShotBoundaryAnalysis;
  scanMeta?: BoundaryScanMeta;
}

/**
 * 同次单候选处理的瞬态边界扫描交接对象（绝不写入全局缓存、磁盘或数据库）：
 * 携带源扫描参数与完整性标记，仅在目标范围与有效解码语义可证等价时供取帧规划复用。
 */
export interface ReusableBoundaryScan {
  file: string;
  blobDigest?: string;
  durationMs: number;
  scope: TimeRangeMs;
  isScoped: boolean;
  padOutsideScope: boolean;
  plan: ShotBoundaryScanPlan;
  completeUnclipped: boolean;
  result: VisualBoundaryScanResult;
}

export function rgb24ToGray(rgb: Buffer): Buffer {
  const gray = Buffer.allocUnsafe(SCAN_GRAY_BYTES);
  for (let p = 0, i = 0; p < SCAN_GRAY_BYTES; p++, i += 3) {
    // ITU-R BT.601 整数近似，零浮点分配
    gray[p] = (rgb[i]! * 77 + rgb[i + 1]! * 150 + rgb[i + 2]! * 29) >> 8;
  }
  return gray;
}

export function grayFrameMad(a: Buffer, b: Buffer): number {
  let sum = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) sum += Math.abs(a[i]! - b[i]!);
  return sum / Math.max(1, len);
}

export function grayMeanLuma(buf: Buffer): number {
  let sum = 0;
  for (let i = 0; i < buf.length; i++) sum += buf[i]!;
  return sum / Math.max(1, buf.length);
}

/** 计算两帧 32×18 RGB24 的综合视觉突变分（全帧 MAD + 前 1/3 显著变化分块 + 16-bin 颜色直方图 1D Wasserstein/CDF 距离，消除溶图分箱跳变）。 */
export function computeVisualDelta(a: Buffer, b: Buffer): {
  score: number;
  pixelScore: number;
  pixelMad: number;
  topBlockMad: number;
  histDiff: number;
} {
  let totalDiff = 0;
  const blockDiffs = new Float64Array(BLOCK_COLS * BLOCK_ROWS);
  const histA = new Int32Array(48); // 3 channels × 16 bins
  const histB = new Int32Array(48);

  for (let y = 0; y < SCAN_HEIGHT; y++) {
    const br = Math.floor(y / BLOCK_H);
    for (let x = 0; x < SCAN_WIDTH; x++) {
      const bc = Math.floor(x / BLOCK_W);
      const off = (y * SCAN_WIDTH + x) * 3;
      const r1 = a[off]!;
      const g1 = a[off + 1]!;
      const b1 = a[off + 2]!;
      const r2 = b[off]!;
      const g2 = b[off + 1]!;
      const b2 = b[off + 2]!;
      const diff = Math.abs(r1 - r2) + Math.abs(g1 - g2) + Math.abs(b1 - b2);
      totalDiff += diff;
      blockDiffs[br * BLOCK_COLS + bc]! += diff;
      histA[r1 >> 4]! += 1;
      histA[16 + (g1 >> 4)]! += 1;
      histA[32 + (b1 >> 4)]! += 1;
      histB[r2 >> 4]! += 1;
      histB[16 + (g2 >> 4)]! += 1;
      histB[32 + (b2 >> 4)]! += 1;
    }
  }

  const pixelMad = totalDiff / SCAN_RGB_BYTES;
  const blockPixelsChannels = BLOCK_W * BLOCK_H * 3;
  const sortedBlocks = Array.from(blockDiffs, v => v / blockPixelsChannels).sort((x, y) => y - x);
  const topCount = 4;
  let topSum = 0;
  for (let i = 0; i < topCount; i++) topSum += sortedBlocks[i]!;
  const topBlockMad = topSum / topCount;

  // 使用 CDF L1（一维推土机距离）衡量颜色分布移动：连续渐隐溶图越过分箱边界时平滑渐变，不产生假尖峰。
  let emdSum = 0;
  for (let c = 0; c < 3; c++) {
    let cdfA = 0;
    let cdfB = 0;
    const base = c * 16;
    for (let bin = 0; bin < 15; bin++) {
      cdfA += histA[base + bin]!;
      cdfB += histB[base + bin]!;
      emdSum += Math.abs(cdfA - cdfB);
    }
  }
  const histDiff = (emdSum / (3 * 15 * SCAN_GRAY_BYTES)) * 255;

  const pixelScore = 0.6 * pixelMad + 0.4 * topBlockMad;
  const score = 0.5 * pixelMad + 0.3 * topBlockMad + 0.2 * histDiff;
  return { score, pixelScore, pixelMad, topBlockMad, histDiff };
}

function medianOf(values: readonly number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

interface DecodeWindowBounds {
  startMs: number;
  endMs: number;
  startSec: string;
  trimEndSec: string;
  stopToSec: string;
  trimEndSecNumber: number;
}

function computeDecodeWindowBounds(windowMs: TimeRangeMs): DecodeWindowBounds {
  const startMs = Math.max(0, Math.round(windowMs.startMs));
  const endMs = Math.max(startMs + 1, Math.round(windowMs.endMs));
  const startSec = (startMs / 1000).toFixed(3);
  // trim 尾部留 50ms 余量覆盖刚好落在 endMs 的边界帧；-to 留 500ms 余量供 trim 正常完结后立刻停读容器。
  const trimEndSec = ((endMs + 50) / 1000).toFixed(3);
  const stopToSec = ((endMs + 500) / 1000).toFixed(3);
  return { startMs, endMs, startSec, trimEndSec, stopToSec, trimEndSecNumber: Number(trimEndSec) };
}

interface DetailedDecodeScanResult {
  frames: DecodedScanFrame[];
  completeUnclipped: boolean;
}

async function decodeScanFramesDetailed(
  file: string,
  windowMs: TimeRangeMs,
  options: {
    mode: "exact" | "coarse";
    fps?: number;
    maxFrames: number;
    signal?: AbortSignal;
  },
): Promise<DetailedDecodeScanResult> {
  const { startSec, trimEndSec, stopToSec } = computeDecodeWindowBounds(windowMs);
  const maxFrames = Math.max(2, Math.min(MAX_EXACT_SCAN_FRAMES, options.maxFrames));

  const vfParts = [`trim=start=${startSec}:end=${trimEndSec}`];
  if (options.mode === "coarse") {
    const fps = Math.max(1, Math.min(8, options.fps ?? 2));
    vfParts.push(`fps=${fps}`);
  }
  vfParts.push(`scale=${SCAN_WIDTH}:${SCAN_HEIGHT}:flags=area`, "format=rgb24", "showinfo");

  const args = [
    "-nostdin",
    "-hide_banner",
    "-loglevel", "info",
    ...LOCAL_AV_MEDIA_FORMATS,
    ...LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
    "-ss", startSec,
    "-i", file,
    "-copyts",
    "-start_at_zero",
    "-to", stopToSec,
    "-an",
    ...(options.mode === "exact" ? ["-fps_mode", "passthrough"] : []),
    "-vf", vfParts.join(","),
    "-frames:v", String(maxFrames),
    "-f", "rawvideo",
    "pipe:1",
  ];

  return runInMediaLane("ffmpeg", async () => {
    const execScope = createExecutionSignal(options.signal, DECODE_SCAN_TIMEOUT_MS);
    const child = spawn("ffmpeg", args, {
      signal: execScope.signal,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const closed = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });

    const rawFrames: Buffer[] = [];
    let pendingRaw = Buffer.alloc(0);
    let droppedStdoutFrames = false;
    const readStdout = async () => {
      for await (const chunk of child.stdout) {
        if (rawFrames.length >= maxFrames) {
          droppedStdoutFrames = true;
          continue;
        }
        pendingRaw = pendingRaw.length ? Buffer.concat([pendingRaw, chunk]) : Buffer.from(chunk);
        let offset = 0;
        while (offset + SCAN_RGB_BYTES <= pendingRaw.length && rawFrames.length < maxFrames) {
          rawFrames.push(Buffer.from(pendingRaw.subarray(offset, offset + SCAN_RGB_BYTES)));
          offset += SCAN_RGB_BYTES;
        }
        if (offset > 0) pendingRaw = pendingRaw.subarray(offset);
      }
    };

    // 流式解析 showinfo 的 pts_time，仅保留数字数组，绝不缓存无界 stderr 文本。
    const ptsList: number[] = [];
    let pendingErr = "";
    let hasNegativePts = false;
    let droppedPtsEntries = false;
    const readStderr = async () => {
      for await (const chunk of child.stderr) {
        pendingErr += chunk.toString("utf8");
        const lines = pendingErr.split(/\r?\n/);
        pendingErr = lines.pop() ?? "";
        for (const line of lines) {
          const m = /pts_time:(-?[\d.]+)/.exec(line);
          if (!m) continue;
          if (ptsList.length >= maxFrames + 8) {
            droppedPtsEntries = true;
            continue;
          }
          const val = Number(m[1]);
          if (Number.isFinite(val)) {
            if (val < 0) hasNegativePts = true;
            ptsList.push(val);
          }
        }
      }
      if (pendingErr) {
        const m = /pts_time:(-?[\d.]+)/.exec(pendingErr);
        if (m) {
          if (ptsList.length >= maxFrames + 8) {
            droppedPtsEntries = true;
          } else {
            const val = Number(m[1]);
            if (Number.isFinite(val)) {
              if (val < 0) hasNegativePts = true;
              ptsList.push(val);
            }
          }
        }
      }
    };

    let exitCode: number | null = null;
    try {
      const [code] = await Promise.all([closed, readStdout(), readStderr()]);
      exitCode = code;
      if (options.signal?.aborted) throw createAbortError(options.signal);
      if (execScope.timedOut()) throw execScope.signal.reason;
      if (code !== 0 && rawFrames.length === 0) return { frames: [], completeUnclipped: false };
    } catch (error) {
      if (options.signal?.aborted) throw createAbortError(options.signal);
      if (execScope.timedOut()) throw execScope.signal.reason;
      throw error;
    } finally {
      execScope.cleanup();
      if (child.exitCode === null && !child.killed) child.kill();
    }

    const count = Math.min(rawFrames.length, ptsList.length);
    const out: DecodedScanFrame[] = [];
    for (let i = 0; i < count; i++) {
      const ptsSec = Math.max(0, ptsList[i]!);
      const timeMs = Math.round(ptsSec * 1000);
      const rgb = rawFrames[i]!;
      out.push({ timeMs, ptsSec, rgb, luma: rgb24ToGray(rgb) });
    }
    const completeUnclipped = exitCode === 0
      && !droppedStdoutFrames
      && !droppedPtsEntries
      && !hasNegativePts
      && pendingRaw.length === 0
      && rawFrames.length === ptsList.length
      && out.length > 0
      && out.length < maxFrames;
    return { frames: out, completeUnclipped };
  }, options.signal);
}

/** 单遍 FFmpeg 解码指定窗口内的 32×18 RGB24 帧与真实 PTS（-copyts -start_at_zero + showinfo）。 */
export async function decodeScanFrames(
  file: string,
  windowMs: TimeRangeMs,
  options: {
    mode: "exact" | "coarse";
    fps?: number;
    maxFrames: number;
    signal?: AbortSignal;
  },
): Promise<DecodedScanFrame[]> {
  return (await decodeScanFramesDetailed(file, windowMs, options)).frames;
}

/** 基于真实解码帧序列检测可靠硬切，过滤普通运动、缓变溶图与单帧闪光。 */
export function detectHardCuts(
  frames: readonly DecodedScanFrame[],
  scope: TimeRangeMs,
  precision: "exact_frame" | "coarse_scan",
): CutBoundaryDetail[] {
  const n = frames.length;
  if (n < 2) return [];

  const scores = new Float64Array(n);
  const pixelScores = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    const delta = computeVisualDelta(frames[i - 1]!.rgb, frames[i]!.rgb);
    scores[i] = delta.score;
    pixelScores[i] = delta.pixelScore;
  }

  const rawCandidates: Array<CutBoundaryDetail & { frameIdx: number }> = [];
  for (let i = 1; i < n; i++) {
    const score = scores[i]!;
    const pixelScore = pixelScores[i]!;
    if (score < 12 || pixelScore < 10) continue;

    // 计算邻域局部运动基线（排除自身，取前后各至多 6 帧的中位数）。
    const neighbors: number[] = [];
    const pixelNeighbors: number[] = [];
    for (let k = Math.max(1, i - 6); k < i; k++) {
      neighbors.push(scores[k]!);
      pixelNeighbors.push(pixelScores[k]!);
    }
    for (let k = i + 1; k <= Math.min(n - 1, i + 6); k++) {
      neighbors.push(scores[k]!);
      pixelNeighbors.push(pixelScores[k]!);
    }
    const baseline = medianOf(neighbors);
    const pixelBaseline = medianOf(pixelNeighbors);
    const spikeRatio = score / Math.max(1.5, baseline);
    const pixelSpikeRatio = pixelScore / Math.max(1.5, pixelBaseline);

    // 校验跨切点双向持久性（排除单帧闪光/噪点：i-1 与 i+1、i-2 与 i 均必须明显不同）。
    const hasNext = i + 1 < n;
    const hasPrev2 = i >= 2;
    const crossScore = hasNext ? computeVisualDelta(frames[i - 1]!.rgb, frames[i + 1]!.rgb).score : score;
    const crossBackScore = hasPrev2 ? computeVisualDelta(frames[i - 2]!.rgb, frames[i]!.rgb).score : score;
    const prevScore = i > 1 ? scores[i - 1]! : 0;
    const nextScore = hasNext ? scores[i + 1]! : 0;

    if (hasNext && nextScore >= score * 0.65 && crossScore < 10) continue;
    if (hasNext && crossScore < 8) continue;
    if (hasPrev2 && crossBackScore < 8) continue;

    let confidence: CutBoundaryConfidence | null = null;
    if (precision === "exact_frame") {
      const sharpLeft = i === 1 || (prevScore < score * 0.55 && crossBackScore >= 12);
      const sharpRight = !hasNext || (nextScore < score * 0.55 && crossScore >= 12);
      if (
        score >= 18
        && pixelScore >= 14
        && spikeRatio >= 4.0
        && pixelSpikeRatio >= 3.5
        && sharpLeft
        && sharpRight
        && (hasNext || (score >= 28 && spikeRatio >= 6.0))
      ) {
        confidence = "high";
      } else if (
        score >= 12
        && pixelScore >= 10
        && spikeRatio >= 2.5
        && pixelSpikeRatio >= 2.2
        && (i === 1 || prevScore < score * 0.72)
        && (!hasNext || (nextScore < score * 0.72 && crossScore >= 8))
      ) {
        confidence = "medium";
      }
    } else if (score >= 18 && pixelScore >= 14 && spikeRatio >= 2.0) {
      // 粗扫模式下绝不标高可靠（high 仅限原生逐帧精扫）。
      confidence = "medium";
    }

    if (!confidence) continue;

    const atMs = frames[i]!.timeMs;
    const beforeMs = frames[i - 1]!.timeMs;
    const relation: CutBoundaryDetail["relation"] =
      atMs < scope.startMs
        ? "adjacent_before"
        : atMs > scope.endMs
          ? "adjacent_after"
          : "inside";

    rawCandidates.push({
      frameIdx: i,
      atMs,
      beforeMs,
      relation,
      confidence,
      precision,
      deltaScore: Number(score.toFixed(1)),
      spikeRatio: Number(spikeRatio.toFixed(1)),
    });
  }

  // 非极大值抑制：250ms 窗口内仅保留峰值最强的硬切，避免编码块伪影双触发。
  const suppressed: CutBoundaryDetail[] = [];
  for (const cand of rawCandidates) {
    const prev = suppressed.at(-1);
    if (prev && cand.atMs - prev.atMs < MIN_HARD_CUT_GAP_MS) {
      if (cand.deltaScore > prev.deltaScore) {
        suppressed[suppressed.length - 1] = stripIdx(cand);
      }
    } else {
      suppressed.push(stripIdx(cand));
    }
  }
  return suppressed;
}

function stripIdx(cand: CutBoundaryDetail & { frameIdx: number }): CutBoundaryDetail {
  return {
    atMs: cand.atMs,
    beforeMs: cand.beforeMs,
    relation: cand.relation,
    confidence: cand.confidence,
    precision: cand.precision,
    deltaScore: cand.deltaScore,
    spikeRatio: cand.spikeRatio,
  };
}

function estimateFrameStepMs(frames: readonly DecodedScanFrame[], fallbackFps: number | null): number | null {
  const steps: number[] = [];
  for (let i = 1; i < frames.length; i++) {
    const d = (frames[i]!.ptsSec - frames[i - 1]!.ptsSec) * 1000;
    if (d > 1 && d < 2000) steps.push(d);
  }
  if (steps.length > 0) return Number(medianOf(steps).toFixed(2));
  if (fallbackFps && fallbackFps > 0) return Number((1000 / fallbackFps).toFixed(2));
  return null;
}

/**
 * 在短范围逐帧精确扫描下，基于可靠硬切推导与当前请求范围对齐的精准换画边界：
 * - 仅当存在明确主导镜头（覆盖请求范围 >= 60%）且至少一侧命中真实可靠硬切时才返回；
 * - 紧邻 scopeRangeMs 外的边界扩展仅允许 high 级硬切且受最大外扩幅度约束；
 * - 无可靠硬切侧严格保留用户原范围边界（scope_bound），绝不擅改或虚构切点。
 */
export function deriveRefinedPatchWindow(
  scope: TimeRangeMs,
  searchWindowMs: TimeRangeMs,
  cuts: readonly CutBoundaryDetail[],
  options: { isScoped: boolean; precision: "exact_frame" | "coarse_scan" },
): RefinedPatchWindow | null {
  if (!options.isScoped || options.precision !== "exact_frame" || cuts.length === 0) return null;
  const scopeSpan = scope.endMs - scope.startMs;
  if (scopeSpan <= 0) return null;

  // 构造用于切分镜头的可靠硬切集合：区间外仅接受 high 级硬切，区间内接受 high/medium。
  const eligibleCuts = cuts
    .filter(c => (c.relation === "inside" ? true : c.confidence === "high"))
    .sort((a, b) => a.atMs - b.atMs);
  if (eligibleCuts.length === 0) return null;

  interface PartitionShot {
    startMs: number;
    endMs: number;
    leftCut: CutBoundaryDetail | null;
    rightCut: CutBoundaryDetail | null;
  }

  const shots: PartitionShot[] = [];
  let cursorStart = searchWindowMs.startMs;
  let leftCut: CutBoundaryDetail | null = null;
  for (const cut of eligibleCuts) {
    if (cut.atMs <= cursorStart) continue;
    shots.push({ startMs: cursorStart, endMs: cut.atMs, leftCut, rightCut: cut });
    cursorStart = cut.atMs;
    leftCut = cut;
  }
  if (searchWindowMs.endMs > cursorStart) {
    shots.push({ startMs: cursorStart, endMs: searchWindowMs.endMs, leftCut, rightCut: null });
  }
  if (shots.length === 0) return null;

  let bestShot = shots[0]!;
  let bestOverlap = -1;
  for (const shot of shots) {
    const overlap = Math.max(0, Math.min(shot.endMs, scope.endMs) - Math.max(shot.startMs, scope.startMs));
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      bestShot = shot;
    }
  }
  if (bestOverlap / scopeSpan < 0.6) return null;

  const maxOutsideSnapMs = Math.min(BOUNDARY_SEARCH_PAD_MS, Math.max(1000, scopeSpan));

  let startMs = scope.startMs;
  let startConfidence: CutBoundaryConfidence | "scope_bound" = "scope_bound";
  let prevShotLastFrameMs: number | null = null;
  let targetFirstFrameMs = scope.startMs;
  if (bestShot.leftCut) {
    const outsideDelta = scope.startMs - bestShot.leftCut.atMs;
    const canUseLeft = outsideDelta <= 0 || (bestShot.leftCut.confidence === "high" && outsideDelta <= maxOutsideSnapMs);
    if (canUseLeft) {
      startMs = bestShot.leftCut.atMs;
      startConfidence = bestShot.leftCut.confidence;
      prevShotLastFrameMs = bestShot.leftCut.beforeMs;
      targetFirstFrameMs = bestShot.leftCut.atMs;
    }
  }

  let endMs = scope.endMs;
  let endConfidence: CutBoundaryConfidence | "scope_bound" = "scope_bound";
  let targetLastFrameMs: number | null = null;
  let nextShotFirstFrameMs: number | null = null;
  if (bestShot.rightCut) {
    const outsideDelta = bestShot.rightCut.atMs - scope.endMs;
    const canUseRight = outsideDelta <= 0 || (bestShot.rightCut.confidence === "high" && outsideDelta <= maxOutsideSnapMs);
    if (canUseRight) {
      endMs = bestShot.rightCut.atMs;
      endConfidence = bestShot.rightCut.confidence;
      targetLastFrameMs = bestShot.rightCut.beforeMs;
      nextShotFirstFrameMs = bestShot.rightCut.atMs;
    }
  }

  if (startConfidence === "scope_bound" && endConfidence === "scope_bound") return null;
  if (endMs <= startMs) return null;

  const adjustedBeyondScope = startMs < scope.startMs || endMs > scope.endMs;
  const guardNotes: string[] = [];
  if (prevShotLastFrameMs !== null) guardNotes.push(`上一镜末帧 ${prevShotLastFrameMs}ms`);
  if (targetLastFrameMs !== null && nextShotFirstFrameMs !== null) {
    guardNotes.push(`本镜末帧 ${targetLastFrameMs}ms / 下一镜首帧 ${nextShotFirstFrameMs}ms`);
  }
  const note =
    `本机逐帧检测命中可靠硬切，精准换画边界建议为 ${startMs}–${endMs}ms（起点可信度 ${startConfidence}，终点可信度 ${endConfidence}`
    + `${guardNotes.length ? `；前后保护帧：${guardNotes.join("，")}` : ""}），可直接用于 edit_video(action="patch") 以避免闪帧；`
    + "该信息仅为本地边界元数据，不扩大 read_artifact 抽帧或 ASR 对白授权范围。";

  return {
    startMs,
    endMs,
    startConfidence,
    endConfidence,
    prevShotLastFrameMs,
    targetFirstFrameMs,
    targetLastFrameMs,
    nextShotFirstFrameMs,
    adjustedBeyondScope,
    note,
  };
}

/** 将逐帧结果按固定间隔（约 250ms）子采样，用于声画脱节/重复画面检测，避免重复启动 FFmpeg。 */
export function subsampleFramesByStep(
  frames: readonly DecodedScanFrame[],
  scope: TimeRangeMs,
  minStepMs = 240,
): DecodedScanFrame[] {
  const out: DecodedScanFrame[] = [];
  let lastPickedMs = -Infinity;
  for (const f of frames) {
    if (f.timeMs < scope.startMs || f.timeMs > scope.endMs) continue;
    if (f.timeMs - lastPickedMs >= minStepMs) {
      out.push(f);
      lastPickedMs = f.timeMs;
    }
  }
  return out;
}

/** 确定性解析本次边界扫描的有效解码计划（exact / coarse_then_refine / coarse），供扫描执行与复用校验共用。 */
export function resolveShotBoundaryScanPlan(
  scope: TimeRangeMs,
  durationMs: number,
  options: {
    frameRate: number | null;
    padOutsideScope: boolean;
    maxCoarseFrames?: number;
  },
): ShotBoundaryScanPlan {
  const scopeSpan = Math.max(0, scope.endMs - scope.startMs);
  const isShort = scopeSpan <= SHORT_CUT_SCAN_MAX_SPAN_MS;

  if (!isShort) {
    const fps = scopeSpan <= 45_000 ? 4 : scopeSpan <= 120_000 ? 2 : 1;
    const maxFrames = Math.min(
      options.maxCoarseFrames ?? MAX_COARSE_SCAN_FRAMES,
      Math.max(2, Math.ceil((scopeSpan / 1000) * fps) + 2),
    );
    return {
      kind: "coarse",
      searchWindowMs: { startMs: scope.startMs, endMs: scope.endMs },
      fps,
      maxFrames,
    };
  }

  const padMs = options.padOutsideScope ? BOUNDARY_SEARCH_PAD_MS : 0;
  const searchWindowMs: TimeRangeMs = {
    startMs: Math.max(0, scope.startMs - padMs),
    endMs: Math.min(durationMs, scope.endMs + padMs),
  };
  const searchSpanMs = Math.max(1, searchWindowMs.endMs - searchWindowMs.startMs);
  const fpsHint = options.frameRate && options.frameRate > 0 ? options.frameRate : 24;
  const estNativeFrames = Math.ceil((searchSpanMs / 1000) * fpsHint) + 6;

  if (estNativeFrames <= MAX_EXACT_SCAN_FRAMES) {
    return {
      kind: "exact",
      searchWindowMs,
      maxFrames: MAX_EXACT_SCAN_FRAMES,
    };
  }

  return {
    kind: "coarse_then_refine",
    searchWindowMs,
    coarseFps: 4,
    coarseMaxFrames: Math.min(160, Math.ceil((searchSpanMs / 1000) * 4) + 4),
    maxTotalFrames: MAX_EXACT_SCAN_FRAMES,
  };
}

/**
 * 严格核验同次单候选处理的边界扫描是否可无损复用替代目标 range 的重复解码：
 * - 仅允许非限定全片完整单遍精确解码（kind="exact"、无外扩、未截断）；
 * - 要求同文件、同 blobDigest（若提供）、同 videoDurationMs，且目标 range 的有效计划亦为 exact；
 * - 逐帧核验源扫描全部真实 ptsSec 严格小于目标 trimEndSec - 1ms，确保目标窗口不会裁掉任何帧且不会新增任何帧。
 */
export function tryReuseExactBoundaryScan(
  reusable: ReusableBoundaryScan | undefined,
  target: {
    file: string;
    blobDigest?: string;
    range: TimeRangeMs;
    durationMs: number;
    frameRate: number | null;
    maxCoarseFrames?: number;
  },
): VisualBoundaryScanResult | null {
  if (!reusable || !reusable.completeUnclipped) return null;
  if (reusable.file !== target.file) return null;
  if (reusable.blobDigest !== target.blobDigest) return null;
  if (!Number.isFinite(reusable.durationMs) || reusable.durationMs !== target.durationMs) return null;
  if (reusable.isScoped || reusable.padOutsideScope) return null;
  if (reusable.scope.startMs !== 0 || reusable.scope.endMs !== target.durationMs) return null;
  if (reusable.plan.kind !== "exact" || reusable.result.analysis.precision !== "exact_frame") return null;
  if (target.range.startMs !== 0 || target.range.endMs > target.durationMs || target.range.endMs - target.range.startMs < 200) {
    return null;
  }

  const targetPlan = resolveShotBoundaryScanPlan(target.range, target.durationMs, {
    frameRate: target.frameRate,
    padOutsideScope: false,
    ...(target.maxCoarseFrames !== undefined ? { maxCoarseFrames: target.maxCoarseFrames } : {}),
  });
  if (targetPlan.kind !== "exact") return null;

  const sourceBounds = computeDecodeWindowBounds(reusable.plan.searchWindowMs);
  const targetBounds = computeDecodeWindowBounds(targetPlan.searchWindowMs);
  if (sourceBounds.startMs !== 0 || targetBounds.startMs !== 0) return null;
  if (targetBounds.endMs > sourceBounds.endMs) return null;
  if (reusable.plan.maxFrames !== targetPlan.maxFrames) return null;

  const frames = reusable.result.frames;
  if (frames.length === 0 || frames.length >= reusable.plan.maxFrames) return null;

  const safeTrimCutoffSec = targetBounds.trimEndSecNumber - 0.001;
  for (let i = 0; i < frames.length; i++) {
    const ptsSec = frames[i]!.ptsSec;
    if (!Number.isFinite(ptsSec) || ptsSec < 0 || ptsSec >= safeTrimCutoffSec) {
      return null;
    }
  }

  // detectHardCuts 的全部阈值与 NMS 仅依赖 frames 与 precision，与 scope 无关；只需按目标 range 重标 relation。
  const retaggedCuts: CutBoundaryDetail[] = reusable.result.analysis.cuts.map(cut => ({
    ...cut,
    relation: cut.atMs < target.range.startMs
      ? "adjacent_before"
      : cut.atMs > target.range.endMs
        ? "adjacent_after"
        : "inside",
  }));

  return {
    frames,
    analysis: {
      precision: "exact_frame",
      searchWindowMs: targetPlan.searchWindowMs,
      decodedFrameCount: frames.length,
      frameStepMs: estimateFrameStepMs(frames, target.frameRate),
      cuts: retaggedCuts,
      refinedPatchWindow: null,
    },
  };
}

/**
 * 统一受控镜头边界扫描入口：
 * - 短范围（<= 20s）：自动执行原生逐帧精确硬切检测（高帧率自动降级为 4fps 粗扫 + 局部微窗精修，总解码帧数严格 <= 720）；
 * - 长范围（> 20s）：仅执行单遍有界低频粗扫（2fps/1fps，总帧数 <= 360），不解码整片原生帧。
 */
export async function scanShotBoundaries(
  file: string,
  scope: TimeRangeMs,
  durationMs: number,
  options: {
    isScoped: boolean;
    frameRate: number | null;
    padOutsideScope: boolean;
    maxCoarseFrames?: number;
    signal?: AbortSignal;
  },
): Promise<VisualBoundaryScanResult> {
  const plan = resolveShotBoundaryScanPlan(scope, durationMs, {
    frameRate: options.frameRate,
    padOutsideScope: options.padOutsideScope,
    ...(options.maxCoarseFrames !== undefined ? { maxCoarseFrames: options.maxCoarseFrames } : {}),
  });

  if (plan.kind === "coarse") {
    const decoded = await decodeScanFramesDetailed(file, plan.searchWindowMs, {
      mode: "coarse",
      fps: plan.fps,
      maxFrames: plan.maxFrames,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const cuts = detectHardCuts(decoded.frames, scope, "coarse_scan");
    return {
      frames: decoded.frames,
      analysis: {
        precision: "coarse_scan",
        searchWindowMs: scope,
        decodedFrameCount: decoded.frames.length,
        frameStepMs: estimateFrameStepMs(decoded.frames, plan.fps),
        cuts,
        refinedPatchWindow: null,
      },
      scanMeta: {
        file,
        durationMs,
        scope: { ...scope },
        isScoped: options.isScoped,
        padOutsideScope: options.padOutsideScope,
        plan,
        completeUnclipped: false,
      },
    };
  }

  const { searchWindowMs } = plan;

  if (plan.kind === "exact") {
    const decoded = await decodeScanFramesDetailed(file, searchWindowMs, {
      mode: "exact",
      maxFrames: plan.maxFrames,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const cuts = detectHardCuts(decoded.frames, scope, "exact_frame");
    const refinedPatchWindow = deriveRefinedPatchWindow(scope, searchWindowMs, cuts, {
      isScoped: options.isScoped,
      precision: "exact_frame",
    });
    return {
      frames: decoded.frames,
      analysis: {
        precision: "exact_frame",
        searchWindowMs,
        decodedFrameCount: decoded.frames.length,
        frameStepMs: estimateFrameStepMs(decoded.frames, options.frameRate),
        cuts,
        refinedPatchWindow,
      },
      scanMeta: {
        file,
        durationMs,
        scope: { ...scope },
        isScoped: options.isScoped,
        padOutsideScope: options.padOutsideScope,
        plan,
        completeUnclipped: decoded.completeUnclipped,
      },
    };
  }

  // 高帧率短窗口（如 60fps × 20s）：先 4fps 粗扫候选，再仅对至多 6 处候选做 ±450ms 原生微窗精修。
  const coarseFrames = await decodeScanFrames(file, searchWindowMs, {
    mode: "coarse",
    fps: plan.coarseFps,
    maxFrames: plan.coarseMaxFrames,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  let totalDecoded = coarseFrames.length;
  const coarseCuts = detectHardCuts(coarseFrames, scope, "coarse_scan")
    .sort((a, b) => b.deltaScore - a.deltaScore)
    .slice(0, MAX_MICRO_REFINE_CUTS)
    .sort((a, b) => a.atMs - b.atMs);

  const exactCuts: CutBoundaryDetail[] = [];
  let exactStepMs: number | null = null;
  for (const coarse of coarseCuts) {
    if (options.signal?.aborted) throw createAbortError(options.signal);
    const remainingBudget = plan.maxTotalFrames - totalDecoded;
    if (remainingBudget < 6) break;
    const microWindow: TimeRangeMs = {
      startMs: Math.max(searchWindowMs.startMs, coarse.atMs - MICRO_REFINE_HALF_WINDOW_MS),
      endMs: Math.min(searchWindowMs.endMs, coarse.atMs + MICRO_REFINE_HALF_WINDOW_MS),
    };
    const microFrames = await decodeScanFrames(file, microWindow, {
      mode: "exact",
      maxFrames: remainingBudget,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    totalDecoded += microFrames.length;
    if (exactStepMs === null && microFrames.length >= 2) {
      exactStepMs = estimateFrameStepMs(microFrames, options.frameRate);
    }
    const localCuts = detectHardCuts(microFrames, scope, "exact_frame");
    for (const cut of localCuts) {
      if (!exactCuts.some(existing => Math.abs(existing.atMs - cut.atMs) < MIN_HARD_CUT_GAP_MS)) {
        exactCuts.push(cut);
      }
    }
  }
  exactCuts.sort((a, b) => a.atMs - b.atMs);

  const refinedPatchWindow = deriveRefinedPatchWindow(scope, searchWindowMs, exactCuts, {
    isScoped: options.isScoped,
    precision: "exact_frame",
  });
  return {
    frames: coarseFrames,
    analysis: {
      precision: "exact_frame",
      searchWindowMs,
      decodedFrameCount: totalDecoded,
      frameStepMs: exactStepMs ?? (options.frameRate ? Number((1000 / options.frameRate).toFixed(2)) : null),
      cuts: exactCuts,
      refinedPatchWindow,
    },
    scanMeta: {
      file,
      durationMs,
      scope: { ...scope },
      isScoped: options.isScoped,
      padOutsideScope: options.padOutsideScope,
      plan,
      completeUnclipped: false,
    },
  };
}
