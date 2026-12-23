import { AgentError } from "../errors.js";
import { createAbortError } from "../local-media-scheduler.js";
import type { VideoFileFacts } from "../media-probe.js";
import {
  computeVisualDelta,
  grayFrameMad,
  grayMeanLuma,
  scanShotBoundaries,
  tryReuseExactBoundaryScan,
  type DecodedScanFrame,
  type ReusableBoundaryScan,
} from "./cut-boundaries.js";
import type { TimeRangeMs } from "./shot-evidence-scope.js";

// 基于本机真实帧差与精确 PTS 对授权区间进行镜头边界检测与代表帧选点（上限 8 帧）：
// - 短区间复用精确硬切边界（严格限授权区间内，不越界外扩），优先覆盖不同镜头并避开切换边闪帧；
// - 长区间保持低频有界扫描（<= 240 帧），严格控制资源；
// - 仅当用户明确要求与其他镜头/前后画面对照时，才在预算内分配至多 2 个受限相邻对照帧。

export const MAX_RANGE_SAMPLE_FRAMES = 8;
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

/** 扫描授权区间内的真实解码帧并按可靠硬切切分不同镜头（绝不越出授权区间，仅在本机执行）。 */
async function scanRangeShots(
  file: string,
  range: TimeRangeMs,
  facts: Pick<VideoFileFacts, "videoDurationMs" | "frameRate">,
  lastFrameMs: number,
  signal?: AbortSignal,
): Promise<DetectedShot[]> {
  const startMs = Math.max(0, Math.min(range.startMs, lastFrameMs));
  const endMs = Math.max(startMs, Math.min(range.endMs, lastFrameMs));
  const spanMs = endMs - startMs;
  if (spanMs < 200) {
    return [{ startMs, endMs, anchorMs: Math.round((startMs + endMs) / 2), internalTimesMs: [startMs, endMs] }];
  }

  const { frames, analysis } = await scanShotBoundaries(file, { startMs, endMs }, facts.videoDurationMs, {
    isScoped: false,
    frameRate: facts.frameRate,
    padOutsideScope: false,
    maxCoarseFrames: 240,
    ...(signal ? { signal } : {}),
  });
  const inRangeFrames = frames.filter(f => f.timeMs >= startMs && f.timeMs <= endMs);
  if (inRangeFrames.length === 0) {
    return [{
      startMs,
      endMs,
      anchorMs: Math.round((startMs + endMs) / 2),
      internalTimesMs: [startMs, Math.round((startMs + endMs) / 2), endMs],
    }];
  }

  const insideCuts = analysis.cuts.filter(c => c.relation === "inside" && c.atMs > startMs && c.atMs < endMs);
  const shots: DetectedShot[] = [];
  for (let s = 0; s <= insideCuts.length; s++) {
    const shotStartMs = s === 0 ? startMs : Math.max(startMs, Math.min(endMs, insideCuts[s - 1]!.atMs));
    const rawEndMs = s < insideCuts.length ? insideCuts[s]!.beforeMs : endMs;
    const shotEndMs = Math.max(shotStartMs, Math.min(endMs, rawEndMs));
    const segFrames = inRangeFrames.filter(f => f.timeMs >= shotStartMs && f.timeMs <= shotEndMs);
    const anchorMs = segFrames.length
      ? Math.max(startMs, Math.min(endMs, segFrames[Math.floor(segFrames.length / 2)]!.timeMs))
      : Math.round((shotStartMs + shotEndMs) / 2);
    const firstMs = segFrames.length ? Math.max(startMs, Math.min(endMs, segFrames[0]!.timeMs)) : shotStartMs;
    const lastMs = segFrames.length ? Math.max(startMs, Math.min(endMs, segFrames.at(-1)!.timeMs)) : shotEndMs;
    const internal = new Set<number>([firstMs, anchorMs, lastMs]);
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
  if (options.signal?.aborted) throw createAbortError(options.signal);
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
    if (options.signal?.aborted) throw createAbortError(options.signal);
    const shots = await scanRangeShots(file, range, facts, lastFrameMs, options.signal);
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

export type ShotSelectionFrameRole = "shot_anchor" | "suspect" | "boundary" | "explicit";

export interface PlannedShotSelectionFrame {
  timeMs: number;
  role: ShotSelectionFrameRole;
  reason: string;
  shotIndex?: number;
  shotWindowMs?: TimeRangeMs;
  luma: number;
  visualDeltaFromPrev?: number;
  /** 同连续镜头内经 FFmpeg 实际解码与像素一致比对、且中间无硬切/突变而被本保留帧去重吸收的时刻（升序去重）。 */
  dedupVerifiedTimesMs?: number[];
}

export interface DetectedShotPlanEntry {
  shotIndex: number;
  startMs: number;
  endMs: number;
  anchorTimeMs: number;
}

export interface EdgeVisualSummary {
  firstTimeMs: number;
  firstRgbBase64: string;
  firstLuma: number;
  lastTimeMs: number;
  lastRgbBase64: string;
  lastLuma: number;
  internalCutCount: number;
  maxInternalDelta: number;
}

export interface ShotSelectionFramePlan {
  frames: PlannedShotSelectionFrame[];
  clampedRanges: TimeRangeMs[];
  detectedShotCount: number;
  detectedShots?: DetectedShotPlanEntry[];
  suspectCount: number;
  deduplicatedCount: number;
  scannedFrameCount: number;
  edgeVisuals?: EdgeVisualSummary;
}

export interface ShotSelectionFrameOptions {
  authorizedRanges?: readonly TimeRangeMs[];
  suspectRangesMs?: readonly TimeRangeMs[];
  suspectTimesMs?: readonly number[];
  explicitTimesMs?: readonly number[];
  /** 已核对的计划时间窗中点。 */
  preferredTimesMs?: readonly number[];
  maxFrames?: number;
  minSpacingMs?: number;
  suspectSpacingMs?: number;
  dedupeDeltaThreshold?: number;
  dedupeLumaThreshold?: number;
  /** 仅限同次单候选处理的瞬态边界扫描交接；仅在全片且严格可证等价时复用，否则回退原生扫描。 */
  reusableBoundaryScan?: ReusableBoundaryScan;
  /** 与 reusableBoundaryScan 配对核验素材身份的可选摘要。 */
  blobDigest?: string;
  signal?: AbortSignal;
}

const DEFAULT_SHOT_SELECTION_MAX_FRAMES = 6;
const DEFAULT_SUSPECT_SPACING_MS = 150;
const DEFAULT_DEDUPE_DELTA_THRESHOLD = 5.5;
const DEFAULT_DEDUPE_LUMA_THRESHOLD = 4.0;
const LONG_SHOT_UNIFORM_SPAN_THRESHOLD_MS = 3500;
const LONG_SHOT_UNIFORM_STEP_MS = 2500;

function nearestDecodedFrame(frames: readonly DecodedScanFrame[], targetMs: number): DecodedScanFrame | null {
  if (frames.length === 0) return null;
  let best = frames[0]!;
  let bestDist = Math.abs(best.timeMs - targetMs);
  for (let i = 1; i < frames.length; i++) {
    const cur = frames[i]!;
    const dist = Math.abs(cur.timeMs - targetMs);
    if (dist < bestDist) {
      best = cur;
      bestDist = dist;
    }
  }
  return best;
}

function isInsideRanges(timeMs: number, ranges: readonly TimeRangeMs[]): boolean {
  return ranges.some(r => timeMs >= r.startMs && timeMs <= r.endMs);
}

/**
 * 为导演自主选镜与候选取帧规划「去重 + 疑点加密」的低清代表帧时间点（严格 ≤ 8 帧且严格限授权区间内）：
 * - 常规平稳段低频抽锚点并基于真实 32×18 RGB/亮度帧差去重，消除重复静态帧以节省多模态 token；
 * - 对疑点区间（黑帧/冻结/重复/声画脱节/旧台词边界/内部硬切/高帧间视觉突变）按更密间距加密取帧；
 * - 同步返回首尾 32×18 RGB 摘要，供跨镜头动作/画面连续性本机比对复用（绝不外发原始扫描帧）。
 */
export async function planShotSelectionFrames(
  file: string,
  facts: Pick<VideoFileFacts, "videoDurationMs" | "frameRate">,
  options: ShotSelectionFrameOptions = {},
): Promise<ShotSelectionFramePlan> {
  if (options.signal?.aborted) throw createAbortError(options.signal);
  const maxFrames = Math.max(1, Math.min(MAX_RANGE_SAMPLE_FRAMES, options.maxFrames ?? DEFAULT_SHOT_SELECTION_MAX_FRAMES));
  const minSpacingMs = Math.max(100, options.minSpacingMs ?? MIN_SAMPLE_SPACING_MS);
  const suspectSpacingMs = Math.max(80, Math.min(minSpacingMs, options.suspectSpacingMs ?? DEFAULT_SUSPECT_SPACING_MS));
  const dedupeDeltaThreshold = options.dedupeDeltaThreshold ?? DEFAULT_DEDUPE_DELTA_THRESHOLD;
  const dedupeLumaThreshold = options.dedupeLumaThreshold ?? DEFAULT_DEDUPE_LUMA_THRESHOLD;

  const lastFrameMs = facts.frameRate
    ? Math.max(0, Math.floor((Math.round((facts.videoDurationMs * facts.frameRate) / 1000) - 1) * 1000 / facts.frameRate))
    : Math.max(0, facts.videoDurationMs - 40);

  const sourceRanges: readonly TimeRangeMs[] = options.authorizedRanges?.length
    ? options.authorizedRanges
    : [{ startMs: 0, endMs: facts.videoDurationMs }];

  const clampedRanges: TimeRangeMs[] = [];
  const clampedWindowEnds: number[] = [];
  for (const r of sourceRanges) {
    if (r.startMs >= facts.videoDurationMs) continue;
    const startMs = Math.max(0, Math.min(r.startMs, lastFrameMs));
    const endMs = Math.max(startMs, Math.min(r.endMs, lastFrameMs));
    const windowEndMs = Math.max(endMs, Math.min(r.endMs, facts.videoDurationMs));
    clampedRanges.push({ startMs, endMs });
    clampedWindowEnds.push(windowEndMs);
  }
  if (clampedRanges.length === 0) {
    throw new AgentError(
      "INVALID_INPUT",
      `指定区间超出视频实际时长（${facts.videoDurationMs}ms），没有可抽取的画面。`,
    );
  }

  interface CandidatePoint {
    timeMs: number;
    role: ShotSelectionFrameRole;
    reason: string;
    priority: number;
    shotIndex?: number;
    shotWindowMs?: TimeRangeMs;
    frame: DecodedScanFrame | null;
    preserveContrast?: boolean;
    plannedRepresentative?: boolean;
  }

  const allDecoded: DecodedScanFrame[] = [];
  const allSpikes: Array<{ frame: DecodedScanFrame; score: number }> = [];
  const allCutTimesMs: number[] = [];
  const detectedShots: DetectedShotPlanEntry[] = [];
  const candidates: CandidatePoint[] = [];
  let detectedShotCount = 0;
  let internalCutCount = 0;
  let maxInternalDelta = 0;

  // 1) 保留用户或调用方显式指定时刻（严格校验在授权区间内）。
  for (const pt of options.explicitTimesMs ?? []) {
    if (pt < 0 || pt >= facts.videoDurationMs) {
      throw new AgentError("INVALID_INPUT", `指定时间点 ${pt}ms 超出视频实际时长（${facts.videoDurationMs}ms）。`);
    }
    const safePt = Math.min(pt, lastFrameMs);
    if (!isInsideRanges(safePt, clampedRanges)) {
      throw new AgentError("INVALID_INPUT", `指定时间点 ${pt}ms 超出本轮授权查看区间。`);
    }
    candidates.push({ timeMs: safePt, role: "explicit", reason: "显式指定时刻", priority: 100, frame: null });
  }

  for (const t of options.preferredTimesMs ?? []) {
    if (
      !Number.isInteger(t)
      || t < 0
      || t > lastFrameMs
      || t >= facts.videoDurationMs
      || !isInsideRanges(t, clampedRanges)
    ) {
      continue;
    }
    candidates.push({ timeMs: t, role: "shot_anchor", reason: "计划源窗代表帧", priority: 90, frame: null, plannedRepresentative: true });
  }

  // 2) 对每个授权区间执行真实 FFmpeg 低清扫描，识别镜头、硬切与帧间突变疑点。
  // 仅当未设限定/多段授权区间与显式单点、且全片单段范围与同次精确扫描严格可证等价时，才复用瞬态解码结果。
  const canConsiderBoundaryReuse = Boolean(
    options.reusableBoundaryScan
    && !options.authorizedRanges?.length
    && !options.explicitTimesMs?.length
    && clampedRanges.length === 1,
  );
  for (let rIdx = 0; rIdx < clampedRanges.length; rIdx++) {
    const range = clampedRanges[rIdx]!;
    const rangeWindowEndMs = clampedWindowEnds[rIdx] ?? range.endMs;
    if (options.signal?.aborted) throw createAbortError(options.signal);
    const spanMs = range.endMs - range.startMs;
    if (spanMs < 200) {
      detectedShotCount += 1;
      const anchorTimeMs = Math.round((range.startMs + range.endMs) / 2);
      const shotWindowMs: TimeRangeMs = { startMs: range.startMs, endMs: rangeWindowEndMs };
      detectedShots.push({
        shotIndex: detectedShotCount,
        startMs: shotWindowMs.startMs,
        endMs: shotWindowMs.endMs,
        anchorTimeMs,
      });
      candidates.push({
        timeMs: anchorTimeMs,
        role: "shot_anchor",
        reason: "短片段代表帧",
        priority: 80,
        shotIndex: detectedShotCount,
        shotWindowMs,
        frame: null,
      });
      continue;
    }

    const reused = canConsiderBoundaryReuse && range.startMs === 0 && range.endMs === lastFrameMs
      ? tryReuseExactBoundaryScan(options.reusableBoundaryScan, {
          file,
          ...(options.blobDigest !== undefined ? { blobDigest: options.blobDigest } : {}),
          range,
          durationMs: facts.videoDurationMs,
          frameRate: facts.frameRate,
          maxCoarseFrames: 180,
        })
      : null;

    const { frames, analysis } = reused ?? await scanShotBoundaries(file, range, facts.videoDurationMs, {
      isScoped: false,
      frameRate: facts.frameRate,
      padOutsideScope: false,
      maxCoarseFrames: 180,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const inRange = frames.filter(f => f.timeMs >= range.startMs && f.timeMs <= range.endMs);
    allDecoded.push(...inRange);

    const insideCuts = analysis.cuts.filter(c => c.relation === "inside" && c.atMs > range.startMs && c.atMs < range.endMs);
    internalCutCount += insideCuts.length;
    for (const cut of insideCuts) {
      allCutTimesMs.push(cut.beforeMs, cut.atMs);
    }

    // 切分镜头并为每镜挑 1 个清晰代表锚点（避开近黑帧），同时记录起止边界；长连续子镜头按约 2500ms 补充均匀扫描锚点。
    for (let s = 0; s <= insideCuts.length; s++) {
      detectedShotCount += 1;
      const shotStartMs = s === 0 ? range.startMs : Math.max(range.startMs, Math.min(range.endMs, insideCuts[s - 1]!.atMs));
      const rawEndMs = s < insideCuts.length ? insideCuts[s]!.beforeMs : range.endMs;
      const shotEndMs = Math.max(shotStartMs, Math.min(range.endMs, rawEndMs));
      // 半开子镜头区间 [shotStartMs, shotWindowEndMs)：切点 cut.atMs 归新镜头，cut.beforeMs 归前镜头。
      const shotWindowEndMs = s < insideCuts.length
        ? Math.max(shotStartMs, Math.min(rangeWindowEndMs, insideCuts[s]!.atMs))
        : rangeWindowEndMs;
      const shotWindowMs: TimeRangeMs = { startMs: shotStartMs, endMs: shotWindowEndMs };
      const segFrames = inRange.filter(f => f.timeMs >= shotStartMs && f.timeMs <= shotEndMs);
      if (segFrames.length > 0) {
        const midIdx = Math.floor(segFrames.length / 2);
        let anchor = segFrames[midIdx]!;
        if (grayMeanLuma(anchor.luma) < 16) {
          const brighter = segFrames.reduce((best, cur) => (grayMeanLuma(cur.luma) > grayMeanLuma(best.luma) ? cur : best), anchor);
          anchor = brighter;
        }
        detectedShots.push({
          shotIndex: detectedShotCount,
          startMs: shotWindowMs.startMs,
          endMs: shotWindowMs.endMs,
          anchorTimeMs: anchor.timeMs,
        });
        candidates.push({
          timeMs: anchor.timeMs,
          role: "shot_anchor",
          reason: `镜头 #${detectedShotCount} 代表帧`,
          priority: 85,
          shotIndex: detectedShotCount,
          shotWindowMs,
          frame: anchor,
        });
        const first = segFrames[0]!;
        const last = segFrames.at(-1)!;
        // 连续子镜头跨度超过 3500ms 时，在授权子镜头内按约 2500ms 步长补充均匀候选锚点，确保任意 >=3000ms 子窗均有实测解码比对帧。
        if (shotEndMs - shotStartMs > LONG_SHOT_UNIFORM_SPAN_THRESHOLD_MS) {
          const seenUniformTimes = new Set<number>([anchor.timeMs, first.timeMs, last.timeMs]);
          for (let t = shotStartMs + LONG_SHOT_UNIFORM_STEP_MS; t < shotEndMs; t += LONG_SHOT_UNIFORM_STEP_MS) {
            const uniformFrame = nearestDecodedFrame(segFrames, t);
            if (!uniformFrame || seenUniformTimes.has(uniformFrame.timeMs)) continue;
            seenUniformTimes.add(uniformFrame.timeMs);
            candidates.push({
              timeMs: uniformFrame.timeMs,
              role: "shot_anchor",
              reason: `镜头 #${detectedShotCount} 均匀扫描锚点`,
              priority: 45,
              shotIndex: detectedShotCount,
              shotWindowMs,
              frame: uniformFrame,
            });
          }
        }
        candidates.push({
          timeMs: first.timeMs,
          role: "boundary",
          reason: `镜头 #${detectedShotCount} 入点边界`,
          priority: 40,
          shotIndex: detectedShotCount,
          shotWindowMs,
          frame: first,
        });
        candidates.push({
          timeMs: last.timeMs,
          role: "boundary",
          reason: `镜头 #${detectedShotCount} 出点边界`,
          priority: 38,
          shotIndex: detectedShotCount,
          shotWindowMs,
          frame: last,
        });
      } else {
        const anchorTimeMs = Math.round((shotStartMs + shotEndMs) / 2);
        detectedShots.push({
          shotIndex: detectedShotCount,
          startMs: shotWindowMs.startMs,
          endMs: shotWindowMs.endMs,
          anchorTimeMs,
        });
        candidates.push({
          timeMs: anchorTimeMs,
          role: "shot_anchor",
          reason: `镜头 #${detectedShotCount} 中点帧`,
          priority: 80,
          shotIndex: detectedShotCount,
          shotWindowMs,
          frame: null,
        });
      }
    }

    // 2a) 内部硬切前后加密（疑点：换人/换衣/场景跳变）。
    for (const cut of insideCuts) {
      const before = nearestDecodedFrame(inRange, cut.beforeMs);
      const after = nearestDecodedFrame(inRange, cut.atMs);
      if (before) {
        candidates.push({
          timeMs: before.timeMs,
          role: "suspect",
          reason: `硬切前帧（${cut.atMs}ms 切点）`,
          priority: 76,
          frame: before,
          preserveContrast: true,
        });
      }
      if (after) {
        candidates.push({
          timeMs: after.timeMs,
          role: "suspect",
          reason: `硬切后帧（${cut.atMs}ms 切点）`,
          priority: 77,
          frame: after,
          preserveContrast: true,
        });
      }
    }

    // 2b) 检测非硬切但帧间视觉突变显著的时刻（如局部人物进出、衣着/道具变化、动作跳变）。
    const spikes: Array<{ frame: DecodedScanFrame; score: number }> = [];
    for (let i = 1; i < inRange.length; i++) {
      const prev = inRange[i - 1]!;
      const cur = inRange[i]!;
      const delta = computeVisualDelta(prev.rgb, cur.rgb);
      if (delta.score > maxInternalDelta) maxInternalDelta = delta.score;
      if (delta.score >= 16) {
        spikes.push({ frame: cur, score: delta.score });
        allSpikes.push({ frame: cur, score: delta.score });
      }
    }
    spikes.sort((a, b) => b.score - a.score);
    for (const spike of spikes.slice(0, 3)) {
      candidates.push({
        timeMs: spike.frame.timeMs,
        role: "suspect",
        reason: `画面突变疑点（视觉差 ${spike.score.toFixed(1)}）`,
        priority: 74,
        frame: spike.frame,
        preserveContrast: true,
      });
    }
  }

  // 3) 外部诊断疑点时刻与区间加密（严格裁剪在授权区间内）。
  for (const t of options.suspectTimesMs ?? []) {
    const clamped = Math.max(0, Math.min(lastFrameMs, Math.round(t)));
    if (!isInsideRanges(clamped, clampedRanges)) continue;
    candidates.push({
      timeMs: clamped,
      role: "suspect",
      reason: "指定疑点时刻加密",
      priority: 82,
      frame: nearestDecodedFrame(allDecoded, clamped),
      preserveContrast: true,
    });
  }
  for (const sRange of options.suspectRangesMs ?? []) {
    for (const auth of clampedRanges) {
      const startMs = Math.max(auth.startMs, Math.min(lastFrameMs, sRange.startMs));
      const endMs = Math.min(auth.endMs, lastFrameMs, sRange.endMs);
      if (endMs <= startMs) continue;
      const midMs = Math.round((startMs + endMs) / 2);
      const pts: Array<[number, string, number]> = [
        [midMs, "疑点区间中点加密", 81],
        [startMs, "疑点区间起点加密", 72],
        [endMs, "疑点区间终点加密", 71],
      ];
      for (const [t, reason, priority] of pts) {
        candidates.push({
          timeMs: t,
          role: "suspect",
          reason,
          priority,
          frame: nearestDecodedFrame(allDecoded, t),
          preserveContrast: true,
        });
      }
    }
  }

  const resolveShotForTime = (timeMs: number): DetectedShotPlanEntry | undefined => {
    if (detectedShots.length === 0) return undefined;
    // 优先半开区间 [startMs, endMs)：边界处 cut.atMs 归新镜头，cut.beforeMs 归前镜头。
    for (const shot of detectedShots) {
      if (timeMs >= shot.startMs && timeMs < shot.endMs) {
        return shot;
      }
    }
    // 末帧落在区间右端点时倒序闭区间匹配，避免右边界误落回前镜头。
    for (let i = detectedShots.length - 1; i >= 0; i--) {
      const shot = detectedShots[i]!;
      if (timeMs >= shot.startMs && timeMs <= shot.endMs) {
        return shot;
      }
    }
    let best = detectedShots[0]!;
    let bestDist = timeMs < best.startMs ? best.startMs - timeMs : Math.max(0, timeMs - best.endMs);
    for (let i = 1; i < detectedShots.length; i++) {
      const cur = detectedShots[i]!;
      const dist = timeMs < cur.startMs ? cur.startMs - timeMs : Math.max(0, timeMs - cur.endMs);
      if (dist <= bestDist) {
        best = cur;
        bestDist = dist;
      }
    }
    return best;
  };

  // 为尚未绑定扫描帧或子镜头元数据的所有候选（含 suspect / explicit / plannedRepresentative）补齐归属。
  for (const cand of candidates) {
    if (!cand.frame && allDecoded.length > 0) {
      cand.frame = nearestDecodedFrame(allDecoded, cand.timeMs);
    }
    if (cand.shotIndex === undefined || !cand.shotWindowMs) {
      const shot = cand.shotIndex !== undefined
        ? detectedShots.find(s => s.shotIndex === cand.shotIndex)
        : resolveShotForTime(cand.timeMs);
      if (shot) {
        cand.shotIndex = shot.shotIndex;
        cand.shotWindowMs = { startMs: shot.startMs, endMs: shot.endMs };
      }
    }
  }

  // 4) 按优先级挑选帧并执行真实 RGB/亮度去重（疑点与硬切前后对照使用更紧凑时间间距）。
  candidates.sort((a, b) => b.priority - a.priority || a.timeMs - b.timeMs);
  const kept: Array<{ point: CandidatePoint; frame: DecodedScanFrame | null; dedupVerifiedTimesMs: Set<number> }> = [];
  let deduplicatedCount = 0;

  const hasIntermediateCutOrSpike = (aMs: number, bMs: number): boolean => {
    const lo = Math.min(aMs, bMs);
    const hi = Math.max(aMs, bMs);
    return (
      allCutTimesMs.some(ct => ct > lo && ct < hi)
      || allSpikes.some(s => s.frame.timeMs > lo && s.frame.timeMs < hi)
    );
  };

  for (const cand of candidates) {
    const atBudget = kept.length >= maxFrames;
    const spacing = cand.role === "explicit" || cand.plannedRepresentative
      ? 1
      : cand.role === "suspect"
        ? suspectSpacingMs
        : minSpacingMs;
    if (kept.some(item => Math.abs(item.point.timeMs - cand.timeMs) < spacing)) {
      continue;
    }

    if (cand.role !== "explicit" && !cand.plannedRepresentative && cand.frame && kept.length > 0) {
      const deltaLimit = cand.preserveContrast ? dedupeDeltaThreshold * 0.75 : dedupeDeltaThreshold;
      const lumaLimit = cand.preserveContrast ? dedupeLumaThreshold * 0.75 : dedupeLumaThreshold;

      // 优先匹配同一连续镜头且中间无任何内部硬切/高突变疑点的保留帧；异镜头绝不跨硬切互相去重背书。
      const matchedSameShot = cand.shotIndex !== undefined
        ? kept.find(item => {
            if (!item.frame || item.point.shotIndex !== cand.shotIndex) return false;
            if (cand.role === "suspect" && Math.abs(item.point.timeMs - cand.timeMs) >= minSpacingMs * 2) {
              return false;
            }
            if (hasIntermediateCutOrSpike(item.point.timeMs, cand.timeMs)) {
              return false;
            }
            const delta = computeVisualDelta(cand.frame!.rgb, item.frame.rgb);
            const lumaMad = grayFrameMad(cand.frame!.luma, item.frame.luma);
            return delta.score < deltaLimit && lumaMad < lumaLimit;
          })
        : undefined;

      if (matchedSameShot) {
        deduplicatedCount += 1;
        if (matchedSameShot.point.role !== "explicit" && cand.timeMs !== matchedSameShot.point.timeMs) {
          matchedSameShot.dedupVerifiedTimesMs.add(cand.timeMs);
        }
        continue;
      }

      // 预算已满时仅允许同镜实测去重记录，绝不再新增帧也不做异镜去重。
      if (atBudget) {
        continue;
      }

      // 非分镜锚点（如无 shotIndex 的外部疑点加密帧或与显式帧比对）保留原有邻近去重，但跨异镜或跨硬切/突变绝不去重，且绝不写入 dedupVerifiedTimesMs。
      const isOtherDuplicate = kept.some(item => {
        if (!item.frame) return false;
        if (cand.shotIndex !== undefined && item.point.shotIndex !== undefined) {
          return false;
        }
        if (cand.role === "suspect" && Math.abs(item.point.timeMs - cand.timeMs) >= minSpacingMs * 2) {
          return false;
        }
        if (hasIntermediateCutOrSpike(item.point.timeMs, cand.timeMs)) {
          return false;
        }
        const delta = computeVisualDelta(cand.frame!.rgb, item.frame.rgb);
        const lumaMad = grayFrameMad(cand.frame!.luma, item.frame.luma);
        return delta.score < deltaLimit && lumaMad < lumaLimit;
      });
      if (isOtherDuplicate) {
        deduplicatedCount += 1;
        continue;
      }
    } else if (atBudget) {
      continue;
    }

    kept.push({ point: cand, frame: cand.frame, dedupVerifiedTimesMs: new Set<number>() });
  }

  // 兜底：至少保留 1 帧有效授权画面（静态单色/低变化素材绝不返回空帧列表）。
  if (kept.length === 0) {
    const firstRange = clampedRanges[0]!;
    const fallbackFrame = allDecoded[0] ?? null;
    const fallbackTimeMs = fallbackFrame ? fallbackFrame.timeMs : firstRange.startMs;
    const fallbackShot = resolveShotForTime(fallbackTimeMs);
    kept.push({
      point: {
        timeMs: fallbackTimeMs,
        role: "shot_anchor",
        reason: "兜底代表帧",
        priority: 1,
        shotIndex: fallbackShot?.shotIndex ?? 1,
        shotWindowMs: fallbackShot
          ? { startMs: fallbackShot.startMs, endMs: fallbackShot.endMs }
          : { startMs: firstRange.startMs, endMs: clampedWindowEnds[0] ?? firstRange.endMs },
        frame: fallbackFrame,
      },
      frame: fallbackFrame,
      dedupVerifiedTimesMs: new Set<number>(),
    });
  }

  kept.sort((a, b) => a.point.timeMs - b.point.timeMs);
  const plannedFrames: PlannedShotSelectionFrame[] = kept.map((entry, idx) => {
    const prev = idx > 0 ? kept[idx - 1]!.frame : null;
    const deltaFromPrev = prev && entry.frame
      ? Number(computeVisualDelta(prev.rgb, entry.frame.rgb).score.toFixed(2))
      : undefined;
    const dedupVerifiedTimesMs = entry.dedupVerifiedTimesMs.size > 0
      ? [...entry.dedupVerifiedTimesMs].filter(t => Number.isInteger(t) && t >= 0 && t !== entry.point.timeMs).sort((a, b) => a - b)
      : undefined;
    return {
      timeMs: entry.point.timeMs,
      role: entry.point.role,
      reason: entry.point.reason,
      ...(entry.point.shotIndex !== undefined ? { shotIndex: entry.point.shotIndex } : {}),
      ...(entry.point.shotWindowMs
        ? { shotWindowMs: { startMs: entry.point.shotWindowMs.startMs, endMs: entry.point.shotWindowMs.endMs } }
        : {}),
      luma: entry.frame ? Number(grayMeanLuma(entry.frame.luma).toFixed(1)) : 0,
      ...(deltaFromPrev !== undefined ? { visualDeltaFromPrev: deltaFromPrev } : {}),
      ...(dedupVerifiedTimesMs?.length ? { dedupVerifiedTimesMs } : {}),
    };
  });

  const sortedDecoded = [...allDecoded].sort((a, b) => a.timeMs - b.timeMs);
  const firstDecoded = sortedDecoded[0];
  const lastDecoded = sortedDecoded.at(-1);
  const edgeVisuals: EdgeVisualSummary | undefined = firstDecoded && lastDecoded
    ? {
        firstTimeMs: firstDecoded.timeMs,
        firstRgbBase64: firstDecoded.rgb.toString("base64"),
        firstLuma: Number(grayMeanLuma(firstDecoded.luma).toFixed(1)),
        lastTimeMs: lastDecoded.timeMs,
        lastRgbBase64: lastDecoded.rgb.toString("base64"),
        lastLuma: Number(grayMeanLuma(lastDecoded.luma).toFixed(1)),
        internalCutCount,
        maxInternalDelta: Number(maxInternalDelta.toFixed(2)),
      }
    : undefined;

  return {
    frames: plannedFrames,
    clampedRanges,
    detectedShotCount: Math.max(1, detectedShotCount),
    ...(detectedShots.length > 0 ? { detectedShots } : {}),
    suspectCount: plannedFrames.filter(f => f.role === "suspect").length,
    deduplicatedCount,
    scannedFrameCount: allDecoded.length,
    ...(edgeVisuals ? { edgeVisuals } : {}),
  };
}
