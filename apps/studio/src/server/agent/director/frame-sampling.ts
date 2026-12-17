import { spawn } from "node:child_process";
import { AgentError } from "../errors.js";
import type { VideoFileFacts } from "../media-probe.js";
import type { TimeRangeMs } from "./review-intent.js";

// 基于本机低分辨率灰度帧差对授权区间进行真实镜头边界检测与代表帧选点（上限 8 帧）：
// - 优先落在区间内的不同镜头（绝不越出用户授权范围）；
// - 仅当用户明确要求与其他镜头/前后画面对照时，才在预算内分配至多 2 个受限相邻对照帧。

export const MAX_RANGE_SAMPLE_FRAMES = 8;
const SCAN_WIDTH = 32;
const SCAN_HEIGHT = 18;
const SCAN_FRAME_BYTES = SCAN_WIDTH * SCAN_HEIGHT;
const SHOT_CUT_MAD_THRESHOLD = 14;
const MIN_SHOT_SPAN_MS = 400;
const MIN_SAMPLE_SPACING_MS = 300;
const MAX_COMPARISON_CONTEXT_FRAMES = 2;

export interface PlannedSampleFrame {
  timeMs: number;
  role: "explicit" | "range" | "comparison_context";
  shotIndex?: number;
  range?: TimeRangeMs;
}

export interface RangeSamplePlan {
  frames: PlannedSampleFrame[];
  clampedRanges: TimeRangeMs[];
  detectedShotCount: number;
  comparisonCount: number;
}

interface DetectedShot {
  startMs: number;
  endMs: number;
  /** 本镜头内与相邻帧差异最大或中点位置。 */
  anchorMs: number;
  /** 镜头内可用于补充取帧的高区分度候选时刻。 */
  internalTimesMs: number[];
}

function frameMad(a: Buffer, b: Buffer): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i]! - b[i]!);
  return sum / Math.max(1, a.length);
}

/** 扫描指定区间内的 32×18 灰度低清帧，按真实画面跳变切分不同镜头，仅在本机执行。 */
async function scanRangeShots(
  file: string,
  range: TimeRangeMs,
  lastFrameMs: number,
  signal?: AbortSignal,
): Promise<DetectedShot[]> {
  const startMs = Math.max(0, Math.min(range.startMs, lastFrameMs));
  const endMs = Math.max(startMs, Math.min(range.endMs, lastFrameMs));
  const spanMs = endMs - startMs;
  if (spanMs < 200) {
    return [{ startMs, endMs, anchorMs: Math.round((startMs + endMs) / 2), internalTimesMs: [startMs, endMs] }];
  }

  const fps = spanMs <= 30_000 ? 4 : spanMs <= 120_000 ? 2 : 1;
  const stepMs = Math.round(1000 / fps);
  const maxFrames = Math.min(240, Math.max(2, Math.ceil((spanMs / 1000) * fps) + 2));
  const durationSec = Math.max(0.25, (spanMs + stepMs) / 1000);

  const child = spawn("ffmpeg", [
    "-nostdin",
    "-v", "error",
    "-protocol_whitelist", "file,pipe",
    "-threads", "2",
    "-ss", (startMs / 1000).toFixed(3),
    "-t", durationSec.toFixed(3),
    "-i", file,
    "-an",
    "-vf", `fps=${fps},scale=${SCAN_WIDTH}:${SCAN_HEIGHT}:flags=area,format=gray`,
    "-frames:v", String(maxFrames),
    "-f", "rawvideo",
    "pipe:1",
  ], { signal, stdio: ["ignore", "pipe", "ignore"] });

  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });

  const frames: { timeMs: number; buf: Buffer }[] = [];
  let pending = Buffer.alloc(0);
  const readFrames = async () => {
    for await (const chunk of child.stdout) {
      pending = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
      let offset = 0;
      while (offset + SCAN_FRAME_BYTES <= pending.length && frames.length < maxFrames) {
        const timeMs = Math.min(endMs, startMs + frames.length * stepMs);
        frames.push({ timeMs, buf: Buffer.from(pending.subarray(offset, offset + SCAN_FRAME_BYTES)) });
        offset += SCAN_FRAME_BYTES;
      }
      if (offset > 0) pending = pending.subarray(offset);
    }
  };

  try {
    const [code] = await Promise.all([closed, readFrames()]);
    if (code !== 0 || frames.length === 0) {
      return [{
        startMs,
        endMs,
        anchorMs: Math.round((startMs + endMs) / 2),
        internalTimesMs: [startMs, Math.round((startMs + endMs) / 2), endMs],
      }];
    }
  } finally {
    if (child.exitCode === null && !child.killed) child.kill();
  }

  // 检测镜头切点（帧间 MAD 超过阈值且满足最小镜头时长）
  const cutIndices: number[] = [0];
  let lastCutMs = frames[0]!.timeMs;
  for (let i = 1; i < frames.length; i++) {
    const diff = frameMad(frames[i - 1]!.buf, frames[i]!.buf);
    if (diff >= SHOT_CUT_MAD_THRESHOLD && frames[i]!.timeMs - lastCutMs >= MIN_SHOT_SPAN_MS) {
      cutIndices.push(i);
      lastCutMs = frames[i]!.timeMs;
    }
  }

  const shots: DetectedShot[] = [];
  for (let s = 0; s < cutIndices.length; s++) {
    const fromIdx = cutIndices[s]!;
    const toIdx = s + 1 < cutIndices.length ? cutIndices[s + 1]! - 1 : frames.length - 1;
    const shotStartMs = s === 0 ? startMs : frames[fromIdx]!.timeMs;
    const shotEndMs = s + 1 < cutIndices.length ? Math.max(shotStartMs, frames[toIdx]!.timeMs) : endMs;
    const midIdx = Math.floor((fromIdx + toIdx) / 2);
    const anchorMs = Math.max(startMs, Math.min(endMs, frames[midIdx]!.timeMs));
    const internal = new Set<number>([
      Math.max(startMs, Math.min(endMs, frames[fromIdx]!.timeMs)),
      anchorMs,
      Math.max(startMs, Math.min(endMs, frames[toIdx]!.timeMs)),
    ]);
    shots.push({
      startMs: shotStartMs,
      endMs: shotEndMs,
      anchorMs,
      internalTimesMs: [...internal].sort((a, b) => a - b),
    });
  }
  return shots;
}

/** 仅在明确要求对照其他画面时，按受限相邻规则选取至多 2 个区间外对照时刻。 */
function pickBoundedComparisonTimes(
  ranges: readonly TimeRangeMs[],
  lastFrameMs: number,
  maxCount: number,
): number[] {
  if (maxCount <= 0 || ranges.length === 0 || lastFrameMs <= 0) return [];
  const first = ranges[0]!;
  const last = ranges.at(-1)!;
  const beforeSpan = first.startMs;
  const afterSpan = Math.max(0, lastFrameMs - last.endMs);
  const picked: number[] = [];

  const isInsideAny = (t: number) => ranges.some(r => t >= r.startMs && t <= r.endMs);
  const addSafe = (t: number) => {
    const clamped = Math.max(0, Math.min(lastFrameMs, Math.round(t)));
    if (isInsideAny(clamped)) return;
    if (picked.some(p => Math.abs(p - clamped) < MIN_SAMPLE_SPACING_MS)) return;
    picked.push(clamped);
  };

  // 前后均有余量时各取 1 张受限相邻对照帧（偏移控制在 1s–4s 邻近窗口内，避免任意跳跃）。
  if (beforeSpan >= 500 && picked.length < maxCount) {
    const offset = Math.min(4000, Math.max(1000, Math.round(beforeSpan * 0.45)));
    addSafe(Math.max(0, first.startMs - offset));
  }
  if (afterSpan >= 500 && picked.length < maxCount) {
    const offset = Math.min(4000, Math.max(1000, Math.round(afterSpan * 0.45)));
    addSafe(Math.min(lastFrameMs, last.endMs + offset));
  }
  // 仅单侧有足够空间且预算允许 2 帧时，补充同一侧第二张邻近对比帧。
  if (picked.length < maxCount && afterSpan >= 2500 && beforeSpan < 500) {
    addSafe(Math.min(lastFrameMs, last.endMs + Math.min(8000, Math.round(afterSpan * 0.75))));
  } else if (picked.length < maxCount && beforeSpan >= 2500 && afterSpan < 500) {
    addSafe(Math.max(0, first.startMs - Math.min(8000, Math.round(beforeSpan * 0.75))));
  }

  return picked.slice(0, maxCount).sort((a, b) => a - b);
}

/**
 * 为 read_artifact 规划授权区间内的代表帧时间点（严格 ≤ 8 帧）：
 * - 先校验至少有一段区间落在视频实际时长内；
 * - 对每个区间做真实低清镜头切分，优先覆盖区间内不同镜头；
 * - 严格保证所有 range 帧都落在用户授权区间内；
 * - 仅当 allowComparisonContext=true 时，在 8 帧总预算内预留至多 2 张受限相邻对照帧。
 */
export async function planRangeRepresentativeFrames(
  file: string,
  facts: Pick<VideoFileFacts, "videoDurationMs" | "frameRate">,
  ranges: readonly TimeRangeMs[],
  options: {
    maxFrames?: number;
    allowComparisonContext?: boolean;
    explicitPointsMs?: readonly number[];
    signal?: AbortSignal;
  } = {},
): Promise<RangeSamplePlan> {
  const maxFrames = Math.max(1, Math.min(MAX_RANGE_SAMPLE_FRAMES, options.maxFrames ?? MAX_RANGE_SAMPLE_FRAMES));
  const lastFrameMs = facts.frameRate
    ? Math.max(0, Math.floor((Math.round((facts.videoDurationMs * facts.frameRate) / 1000) - 1) * 1000 / facts.frameRate))
    : Math.max(0, facts.videoDurationMs - 40);

  const clampedRanges: TimeRangeMs[] = [];
  for (const r of ranges) {
    if (r.startMs >= facts.videoDurationMs) continue;
    const startMs = Math.max(0, Math.min(r.startMs, lastFrameMs));
    const endMs = Math.max(startMs, Math.min(r.endMs, lastFrameMs));
    clampedRanges.push({ startMs, endMs });
  }
  if (clampedRanges.length === 0) {
    throw new AgentError(
      "INVALID_INPUT",
      `指定区间超出视频实际时长（${facts.videoDurationMs}ms），没有可抽取的画面。`,
    );
  }

  const chosen: PlannedSampleFrame[] = [];
  const addFrame = (frame: PlannedSampleFrame, minSpacingMs = MIN_SAMPLE_SPACING_MS): boolean => {
    if (chosen.length >= maxFrames) return false;
    if (chosen.some(existing => Math.abs(existing.timeMs - frame.timeMs) < minSpacingMs)) return false;
    chosen.push(frame);
    return true;
  };

  // 1) 若同句中还指定了明确单点（如“对比第 2 秒和 12 到 18 秒”），先保留合法单点。
  for (const pt of options.explicitPointsMs ?? []) {
    if (pt < 0 || pt >= facts.videoDurationMs) {
      throw new AgentError("INVALID_INPUT", `指定时间点 ${pt}ms 超出视频实际时长（${facts.videoDurationMs}ms）。`);
    }
    const safePt = Math.min(pt, lastFrameMs);
    addFrame({ timeMs: safePt, role: "explicit" }, 1);
  }

  // 2) 仅在明确对照上下文时预留至多 2 个受限相邻对照槽位。
  const reservedComparisonTimes = options.allowComparisonContext
    ? pickBoundedComparisonTimes(
        clampedRanges,
        lastFrameMs,
        Math.min(MAX_COMPARISON_CONTEXT_FRAMES, Math.max(0, maxFrames - chosen.length - 2)),
      )
    : [];
  const rangeBudget = Math.max(1, maxFrames - chosen.length - reservedComparisonTimes.length);

  // 3) 对每个授权区间执行真实 FFmpeg 低清扫描，识别不同镜头并按镜头优先分配代表帧。
  const allShots: Array<{ shot: DetectedShot; range: TimeRangeMs; shotIndex: number }> = [];
  let shotCounter = 0;
  for (const range of clampedRanges) {
    const shots = await scanRangeShots(file, range, lastFrameMs, options.signal);
    for (const shot of shots) {
      shotCounter += 1;
      allShots.push({ shot, range, shotIndex: shotCounter });
    }
  }

  const totalRangeSpanMs = clampedRanges.reduce((sum, r) => sum + Math.max(1, r.endMs - r.startMs), 0);
  // 短区间不强行堆满 8 张几乎重复的帧；至少 2 帧（除非区间极短），有多个不同镜头时优先每镜至少 1 帧。
  const desiredRangeFrames = Math.min(
    rangeBudget,
    Math.max(
      Math.min(allShots.length, rangeBudget),
      totalRangeSpanMs < 400 ? 1 : Math.max(2, Math.min(rangeBudget, Math.ceil(totalRangeSpanMs / 1000))),
    ),
  );

  // 3a) 第一轮：均匀覆盖区间内检测到的不同镜头（每个镜头优先取其代表锚点）。
  if (allShots.length <= desiredRangeFrames) {
    for (const entry of allShots) {
      addFrame({ timeMs: entry.shot.anchorMs, role: "range", shotIndex: entry.shotIndex, range: entry.range });
    }
  } else {
    for (let i = 0; i < desiredRangeFrames; i++) {
      const idx = Math.min(allShots.length - 1, Math.round((i * (allShots.length - 1)) / Math.max(1, desiredRangeFrames - 1)));
      const entry = allShots[idx]!;
      addFrame({ timeMs: entry.shot.anchorMs, role: "range", shotIndex: entry.shotIndex, range: entry.range });
    }
  }

  // 3b) 第二轮：在剩余区间预算内，优先从较长镜头补充起/末/均匀分布锚点，保持全部落在授权区间内。
  const shotsBySpan = [...allShots].sort((a, b) => (b.shot.endMs - b.shot.startMs) - (a.shot.endMs - a.shot.startMs));
  for (const entry of shotsBySpan) {
    const rangeCount = chosen.filter(f => f.role === "range").length;
    if (rangeCount >= desiredRangeFrames) break;
    for (const candidateMs of entry.shot.internalTimesMs) {
      if (chosen.filter(f => f.role === "range").length >= desiredRangeFrames) break;
      const clamped = Math.max(entry.range.startMs, Math.min(entry.range.endMs, candidateMs));
      addFrame({ timeMs: clamped, role: "range", shotIndex: entry.shotIndex, range: entry.range });
    }
  }

  // 3c) 若区间较长但镜头内部候选不足，按区间等距补齐至 desiredRangeFrames（仍严格落在授权区间内）。
  const rangeFramesNow = chosen.filter(f => f.role === "range").length;
  if (rangeFramesNow < desiredRangeFrames) {
    const needed = desiredRangeFrames - rangeFramesNow;
    const primary = clampedRanges[0]!;
    const span = primary.endMs - primary.startMs;
    if (span >= MIN_SAMPLE_SPACING_MS) {
      for (let i = 0; i < needed + 2; i++) {
        if (chosen.filter(f => f.role === "range").length >= desiredRangeFrames) break;
        const frac = (i + 1) / (needed + 3);
        const t = Math.max(primary.startMs, Math.min(primary.endMs, Math.round(primary.startMs + span * frac)));
        addFrame({ timeMs: t, role: "range", range: primary });
      }
    }
  }

  // 4) 最后追加受限相邻对照帧（绝不超过总上限 8）。
  for (const compMs of reservedComparisonTimes) {
    addFrame({ timeMs: compMs, role: "comparison_context" });
  }

  // 兜底：极端短区间确保至少抽出 1 张区间内有效帧。
  if (chosen.length === 0) {
    const first = clampedRanges[0]!;
    chosen.push({ timeMs: first.startMs, role: "range", shotIndex: 1, range: first });
  }

  chosen.sort((a, b) => a.timeMs - b.timeMs);
  return {
    frames: chosen.slice(0, maxFrames),
    clampedRanges,
    detectedShotCount: allShots.length,
    comparisonCount: chosen.filter(f => f.role === "comparison_context").length,
  };
}
