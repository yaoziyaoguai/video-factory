// 纯通用中心安全带抗角标/抗字幕视觉指纹、跨镜头多相位重复匹配与纯几何人像构图计算。
// 零外部依赖、零专案特判，供 delivery-qc.ts / media-review.ts / shot-selection.ts 共享复用。

export const VISUAL_FINGERPRINT_PATCH_COLS = 4;
export const VISUAL_FINGERPRINT_PATCH_ROWS = 2;
export const VISUAL_FINGERPRINT_PATCH_COUNT = VISUAL_FINGERPRINT_PATCH_COLS * VISUAL_FINGERPRINT_PATCH_ROWS; // 8
const PATCH_CELL_W = 4;
const PATCH_CELL_H = 4;
const PATCH_CELL_COUNT = PATCH_CELL_W * PATCH_CELL_H; // 16
const GRID_W = VISUAL_FINGERPRINT_PATCH_COLS * PATCH_CELL_W; // 16
const GRID_H = VISUAL_FINGERPRINT_PATCH_ROWS * PATCH_CELL_H; // 8
const DHASH_W = 9;
const DHASH_H = 8;

export interface VisualBandFingerprint {
  /** 中心安全带 9×8 亮度横向梯度 64 位指纹。 */
  readonly dHash64: bigint;
  /** 8 个 4×4 子块（128 维）相对中心安全带均值的零均值亮度向量。 */
  readonly patchesLuma: Float32Array;
  /** 8 个子块各自的 (Cb, Cr) 均值（16 维）。 */
  readonly patchesChroma: Float32Array;
  /** 中心安全带平均亮度（0..255）。 */
  readonly meanLuma: number;
  /** 中心安全带亮度标准差（用于排除纯黑/纯色帧误匹配）。 */
  readonly lumaStd: number;
}

export interface SerializedVisualBandFingerprint {
  dHashHex: string;
  patchesLuma: number[];
  patchesChroma: number[];
  meanLuma: number;
  lumaStd: number;
}

export interface VisualFingerprintComparison {
  hamming: number;
  trimmedNcc: number;
  trimmedChromaL1: number;
  meanAbsDiff: number;
  droppedPatchIndex: number;
}

export interface VisualSequenceMatchThresholds {
  minNcc: number;
  maxHamming: number;
  maxChromaL1: number;
  minMatches?: number;
}

/** 经实片全量校准的跨文件/跨段视觉重复默认阈值（delivery-qc / media-review / shot-selection 共用）。 */
export const DEFAULT_VISUAL_REPEAT_THRESHOLDS: Readonly<Required<VisualSequenceMatchThresholds>> = {
  minNcc: 0.90,
  maxHamming: 11,
  maxChromaL1: 10.0,
  minMatches: 2,
};

export interface VisualSequenceMatchResult {
  matched: boolean;
  matchedCount: number;
  bestNcc: number;
  bestHamming: number;
  bestChromaL1: number;
  meanMatchedNcc: number;
  meanMatchedHamming: number;
  meanMatchedChromaL1: number;
}

export interface TimedVisualBandFingerprint {
  timeMs: number;
  fingerprint: VisualBandFingerprint;
}

export interface VisualSubShotSegment {
  /** 所属父切片内 1-based 原子子镜头序号。 */
  subShotIndex: number;
  startMs: number;
  endMs: number;
  durationMs: number;
  fingerprints: VisualBandFingerprint[];
  timesMs: number[];
}

export interface SubShotSegmentationOptions {
  /** 相邻有效帧源内硬切判定：trimmedNcc < cutMaxNcc 且 meanAbsDiff > cutMinMeanAbsDiff。 */
  cutMaxNcc?: number;
  cutMinMeanAbsDiff?: number;
  /** 有效原子子镜头最小时长（毫秒），过滤切点边缘瞬态单帧或极短抖动。 */
  minSubShotDurationMs?: number;
  /** 有效原子子镜头最少有效纹理帧数。 */
  minSubShotFrames?: number;
  /** 单个原子子镜头保留的最大均匀采样帧数，防止长镜比对膨胀。 */
  maxFingerprintsPerSubShot?: number;
}

/** 经实片 4fps 采样校准的源内硬切子镜头分割默认参数（避免正常快速横移镜头误切碎）。 */
export const DEFAULT_SUB_SHOT_SEGMENTATION_OPTIONS: Readonly<Required<SubShotSegmentationOptions>> = {
  cutMaxNcc: 0.55,
  cutMinMeanAbsDiff: 24.0,
  minSubShotDurationMs: 700,
  minSubShotFrames: 2,
  maxFingerprintsPerSubShot: 16,
};

export interface PortraitFramingGeometry {
  shotScale: "close" | "medium" | "wide";
  chestClippedAtBottom: boolean;
  overlapsBottomSubtitleSafeZone: boolean;
}

function sampleAreaRgb(
  rgb: Buffer,
  width: number,
  height: number,
  fx0: number,
  fy0: number,
  fx1: number,
  fy1: number,
): [number, number, number] {
  const xStart = Math.max(0, Math.floor(fx0));
  const xEnd = Math.min(width, Math.ceil(fx1));
  const yStart = Math.max(0, Math.floor(fy0));
  const yEnd = Math.min(height, Math.ceil(fy1));
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let totalW = 0;

  for (let y = yStart; y < yEnd; y++) {
    const wy = Math.min(y + 1, fy1) - Math.max(y, fy0);
    if (wy <= 0) continue;
    const rowOff = y * width;
    for (let x = xStart; x < xEnd; x++) {
      const wx = Math.min(x + 1, fx1) - Math.max(x, fx0);
      if (wx <= 0) continue;
      const w = wx * wy;
      const p = (rowOff + x) * 3;
      sumR += rgb[p]! * w;
      sumG += rgb[p + 1]! * w;
      sumB += rgb[p + 2]! * w;
      totalW += w;
    }
  }
  if (totalW <= 0) return [0, 0, 0];
  return [sumR / totalW, sumG / totalW, sumB / totalW];
}

function popcount64(x: bigint): number {
  let v = x & 0xffffffffffffffffn;
  let count = 0;
  while (v !== 0n) {
    v &= v - 1n;
    count += 1;
  }
  return count;
}

/**
 * 从 RGB24 帧提取中心安全带视觉指纹：
 * - 64×36 标准帧精确裁剪纵向 y∈[8,27)、横向 x∈[2,62)（剔除顶带角标字卡与底带烧录字幕）；
 * - 任意低清分辨率按同比例映射到中心安全带，使用面积加权下采样避免锯齿。
 */
export function extractVisualBandFingerprint(
  rgb: Buffer,
  width = 64,
  height = 36,
): VisualBandFingerprint {
  const y0 = width === 64 && height === 36 ? 8 : Math.max(0, Math.round((height * 8) / 36));
  const y1 = width === 64 && height === 36 ? 27 : Math.min(height, Math.max(y0 + 1, Math.round((height * 27) / 36)));
  const x0 = width === 64 && height === 36 ? 2 : Math.max(0, Math.round((width * 2) / 64));
  const x1 = width === 64 && height === 36 ? 62 : Math.min(width, Math.max(x0 + 1, width - x0));
  const bandW = Math.max(1, x1 - x0);
  const bandH = Math.max(1, y1 - y0);

  // 1) 9×8 亮度网格 -> 64 位横向梯度 dHash
  const dGrid = new Float64Array(DHASH_W * DHASH_H);
  for (let r = 0; r < DHASH_H; r++) {
    const fy0 = y0 + (r * bandH) / DHASH_H;
    const fy1 = y0 + ((r + 1) * bandH) / DHASH_H;
    for (let c = 0; c < DHASH_W; c++) {
      const fx0 = x0 + (c * bandW) / DHASH_W;
      const fx1 = x0 + ((c + 1) * bandW) / DHASH_W;
      const [rr, gg, bb] = sampleAreaRgb(rgb, width, height, fx0, fy0, fx1, fy1);
      dGrid[r * DHASH_W + c] = 0.299 * rr + 0.587 * gg + 0.114 * bb;
    }
  }
  let dHash64 = 0n;
  for (let r = 0; r < DHASH_H; r++) {
    const rowBase = r * DHASH_W;
    for (let c = 0; c < 8; c++) {
      if (dGrid[rowBase + c]! > dGrid[rowBase + c + 1]!) {
        dHash64 |= 1n << BigInt(r * 8 + c);
      }
    }
  }

  // 2) 16×8 亮度/色度网格 -> 8 个 4×4 子块零均值亮度 + 子块 (Cb, Cr) 均值
  const gridY = new Float64Array(GRID_W * GRID_H);
  const gridCb = new Float64Array(GRID_W * GRID_H);
  const gridCr = new Float64Array(GRID_W * GRID_H);
  let sumY = 0;
  let sumY2 = 0;
  for (let gy = 0; gy < GRID_H; gy++) {
    const fy0 = y0 + (gy * bandH) / GRID_H;
    const fy1 = y0 + ((gy + 1) * bandH) / GRID_H;
    for (let gx = 0; gx < GRID_W; gx++) {
      const fx0 = x0 + (gx * bandW) / GRID_W;
      const fx1 = x0 + ((gx + 1) * bandW) / GRID_W;
      const [rr, gg, bb] = sampleAreaRgb(rgb, width, height, fx0, fy0, fx1, fy1);
      const y = 0.299 * rr + 0.587 * gg + 0.114 * bb;
      const cb = 128 - 0.168736 * rr - 0.331264 * gg + 0.5 * bb;
      const cr = 128 + 0.5 * rr - 0.418688 * gg - 0.081312 * bb;
      const idx = gy * GRID_W + gx;
      gridY[idx] = y;
      gridCb[idx] = cb;
      gridCr[idx] = cr;
      sumY += y;
      sumY2 += y * y;
    }
  }

  const totalCells = GRID_W * GRID_H;
  const meanLuma = sumY / totalCells;
  const lumaStd = Math.sqrt(Math.max(0, sumY2 / totalCells - meanLuma * meanLuma));
  const patchesLuma = new Float32Array(VISUAL_FINGERPRINT_PATCH_COUNT * PATCH_CELL_COUNT);
  const patchesChroma = new Float32Array(VISUAL_FINGERPRINT_PATCH_COUNT * 2);

  for (let pr = 0; pr < VISUAL_FINGERPRINT_PATCH_ROWS; pr++) {
    for (let pc = 0; pc < VISUAL_FINGERPRINT_PATCH_COLS; pc++) {
      const p = pr * VISUAL_FINGERPRINT_PATCH_COLS + pc;
      const dstBase = p * PATCH_CELL_COUNT;
      let sumCb = 0;
      let sumCr = 0;
      for (let ly = 0; ly < PATCH_CELL_H; ly++) {
        const gy = pr * PATCH_CELL_H + ly;
        for (let lx = 0; lx < PATCH_CELL_W; lx++) {
          const gx = pc * PATCH_CELL_W + lx;
          const srcIdx = gy * GRID_W + gx;
          patchesLuma[dstBase + ly * PATCH_CELL_W + lx] = gridY[srcIdx]! - meanLuma;
          sumCb += gridCb[srcIdx]!;
          sumCr += gridCr[srcIdx]!;
        }
      }
      patchesChroma[p * 2] = sumCb / PATCH_CELL_COUNT;
      patchesChroma[p * 2 + 1] = sumCr / PATCH_CELL_COUNT;
    }
  }

  return { dHash64, patchesLuma, patchesChroma, meanLuma, lumaStd };
}

const PATCH_DHASH_MASKS: readonly bigint[] = (() => {
  const masks: bigint[] = [];
  for (let pr = 0; pr < VISUAL_FINGERPRINT_PATCH_ROWS; pr++) {
    for (let pc = 0; pc < VISUAL_FINGERPRINT_PATCH_COLS; pc++) {
      let mask = 0n;
      for (let r = pr * 4; r < pr * 4 + 4; r++) {
        for (let c = pc * 2; c < pc * 2 + 2; c++) {
          mask |= 1n << BigInt(r * 8 + c);
        }
      }
      masks.push(mask);
    }
  }
  return masks;
})();

/**
 * 抗单角落角标遮挡指纹比对：
 * - 逐子块计算亮度+色度综合误差，剔除误差最大的 1 个子块（免疫左上/右上角标卡遮挡）；
 * - 在剩余 7 个子块（112 维亮度 + 14 维色度 + 56 位梯度）上计算 hamming、trimmedNcc、trimmedChromaL1 与 meanAbsDiff。
 */
export function compareVisualFingerprints(
  a: VisualBandFingerprint,
  b: VisualBandFingerprint,
): VisualFingerprintComparison {
  let droppedPatchIndex = 0;
  let maxPatchErr = -1;
  for (let p = 0; p < VISUAL_FINGERPRINT_PATCH_COUNT; p++) {
    const base = p * PATCH_CELL_COUNT;
    let lumaErr = 0;
    for (let k = 0; k < PATCH_CELL_COUNT; k++) {
      const la = a.patchesLuma[base + k]! + a.meanLuma;
      const lb = b.patchesLuma[base + k]! + b.meanLuma;
      lumaErr += Math.abs(la - lb);
    }
    const chromaErr =
      Math.abs(a.patchesChroma[p * 2]! - b.patchesChroma[p * 2]!)
      + Math.abs(a.patchesChroma[p * 2 + 1]! - b.patchesChroma[p * 2 + 1]!);
    const score = lumaErr / PATCH_CELL_COUNT + 0.5 * chromaErr;
    if (score > maxPatchErr) {
      maxPatchErr = score;
      droppedPatchIndex = p;
    }
  }

  const keepMask = 0xffffffffffffffffn ^ PATCH_DHASH_MASKS[droppedPatchIndex]!;
  const hamming = popcount64((a.dHash64 ^ b.dHash64) & keepMask);

  const keptCount = (VISUAL_FINGERPRINT_PATCH_COUNT - 1) * PATCH_CELL_COUNT; // 112
  let sumA = 0;
  let sumB = 0;
  let sumAbsDiff = 0;
  let chromaSum = 0;
  for (let p = 0; p < VISUAL_FINGERPRINT_PATCH_COUNT; p++) {
    if (p === droppedPatchIndex) continue;
    const base = p * PATCH_CELL_COUNT;
    for (let k = 0; k < PATCH_CELL_COUNT; k++) {
      const la = a.patchesLuma[base + k]! + a.meanLuma;
      const lb = b.patchesLuma[base + k]! + b.meanLuma;
      sumA += la;
      sumB += lb;
      sumAbsDiff += Math.abs(la - lb);
    }
    chromaSum +=
      (Math.abs(a.patchesChroma[p * 2]! - b.patchesChroma[p * 2]!)
        + Math.abs(a.patchesChroma[p * 2 + 1]! - b.patchesChroma[p * 2 + 1]!)) / 2;
  }

  const meanA = sumA / keptCount;
  const meanB = sumB / keptCount;
  let varA = 0;
  let varB = 0;
  let cov = 0;
  for (let p = 0; p < VISUAL_FINGERPRINT_PATCH_COUNT; p++) {
    if (p === droppedPatchIndex) continue;
    const base = p * PATCH_CELL_COUNT;
    for (let k = 0; k < PATCH_CELL_COUNT; k++) {
      const da = a.patchesLuma[base + k]! + a.meanLuma - meanA;
      const db = b.patchesLuma[base + k]! + b.meanLuma - meanB;
      varA += da * da;
      varB += db * db;
      cov += da * db;
    }
  }

  const meanAbsDiff = sumAbsDiff / keptCount;
  const trimmedChromaL1 = chromaSum / (VISUAL_FINGERPRINT_PATCH_COUNT - 1);
  const denom = Math.sqrt(varA * varB);
  const trimmedNcc = denom > 1e-3 ? cov / denom : (meanAbsDiff <= 6.0 ? 1.0 : 0.0);

  return {
    hamming,
    trimmedNcc,
    trimmedChromaL1,
    meanAbsDiff,
    droppedPatchIndex,
  };
}

export function isTexturedVisualFingerprint(fp: VisualBandFingerprint): boolean {
  return fp.meanLuma >= 14 && fp.lumaStd >= 6;
}

/**
 * 源内硬切子镜头分割（Sub-Shot Segmentation）：
 * - 对单个时间线视频切片的按时间升序采样帧序列，逐对计算 compareVisualFingerprints(f[k-1], f[k])；
 * - 仅在出现显著源内硬切（默认 trimmedNcc < 0.55 且 meanAbsDiff > 24.0）处拆分为原子子镜头，
 *   保留时长 >= minSubShotDurationMs（默认 700ms）且至少 minSubShotFrames（默认 2）帧的有效子镜头；
 * - 在子镜头级别独立抽稀（最多 maxFingerprintsPerSubShot 帧），避免单一切片跨越源内硬切后稀释跨文件重复画面匹配。
 */
export function segmentVisualFingerprintsIntoSubShots(
  frames: readonly TimedVisualBandFingerprint[],
  segmentStartMs: number,
  segmentEndMs: number,
  options?: SubShotSegmentationOptions,
): VisualSubShotSegment[] {
  const cutMaxNcc = options?.cutMaxNcc ?? DEFAULT_SUB_SHOT_SEGMENTATION_OPTIONS.cutMaxNcc;
  const cutMinMeanAbsDiff = options?.cutMinMeanAbsDiff ?? DEFAULT_SUB_SHOT_SEGMENTATION_OPTIONS.cutMinMeanAbsDiff;
  const minSubShotDurationMs = options?.minSubShotDurationMs ?? DEFAULT_SUB_SHOT_SEGMENTATION_OPTIONS.minSubShotDurationMs;
  const minSubShotFrames = Math.max(2, options?.minSubShotFrames ?? DEFAULT_SUB_SHOT_SEGMENTATION_OPTIONS.minSubShotFrames);
  const maxFingerprintsPerSubShot = Math.max(
    minSubShotFrames,
    options?.maxFingerprintsPerSubShot ?? DEFAULT_SUB_SHOT_SEGMENTATION_OPTIONS.maxFingerprintsPerSubShot,
  );

  if (segmentEndMs - segmentStartMs < minSubShotDurationMs) return [];
  const usable = frames.filter(f => isTexturedVisualFingerprint(f.fingerprint));
  if (usable.length < minSubShotFrames) return [];

  const cutIndices: number[] = [];
  for (let k = 1; k < usable.length; k++) {
    const cmp = compareVisualFingerprints(usable[k - 1]!.fingerprint, usable[k]!.fingerprint);
    if (cmp.trimmedNcc < cutMaxNcc && cmp.meanAbsDiff > cutMinMeanAbsDiff) {
      cutIndices.push(k);
    }
  }

  const boundaries = [0, ...cutIndices, usable.length];
  const subShots: VisualSubShotSegment[] = [];
  for (let b = 0; b + 1 < boundaries.length; b++) {
    const fromIdx = boundaries[b]!;
    const toIdx = boundaries[b + 1]!;
    const slice = usable.slice(fromIdx, toIdx);
    if (slice.length < minSubShotFrames) continue;

    const rawStartMs = fromIdx === 0
      ? segmentStartMs
      : Math.round((usable[fromIdx - 1]!.timeMs + slice[0]!.timeMs) / 2);
    const rawEndMs = toIdx === usable.length
      ? segmentEndMs
      : Math.round((slice[slice.length - 1]!.timeMs + usable[toIdx]!.timeMs) / 2);
    const startMs = Math.max(segmentStartMs, Math.min(segmentEndMs, rawStartMs));
    const endMs = Math.max(startMs, Math.min(segmentEndMs, rawEndMs));
    const durationMs = endMs - startMs;
    if (durationMs < minSubShotDurationMs) continue;

    const fingerprints: VisualBandFingerprint[] = [];
    const timesMs: number[] = [];
    if (slice.length <= maxFingerprintsPerSubShot) {
      for (const item of slice) {
        fingerprints.push(item.fingerprint);
        timesMs.push(item.timeMs);
      }
    } else {
      const lastIdx = slice.length - 1;
      for (let k = 0; k < maxFingerprintsPerSubShot; k++) {
        const idx = Math.round((k * lastIdx) / (maxFingerprintsPerSubShot - 1));
        const item = slice[idx]!;
        fingerprints.push(item.fingerprint);
        timesMs.push(item.timeMs);
      }
    }

    subShots.push({
      subShotIndex: subShots.length + 1,
      startMs,
      endMs,
      durationMs,
      fingerprints,
      timesMs,
    });
  }

  return subShots;
}

/**
 * 多相位有序指纹序列比对：
 * 在两段按时间升序排列的代表帧指纹中，寻找最长严格递增对应序列 (p_1<...<p_k, q_1<...<q_k)，
 * 精准识别带裁切位移或首尾动作偏移的跨文件重复重播，同时过滤纯黑/纯色帧。
 */
export function matchVisualFingerprintSequences(
  seqA: readonly VisualBandFingerprint[],
  seqB: readonly VisualBandFingerprint[],
  thresholds: VisualSequenceMatchThresholds,
): VisualSequenceMatchResult {
  const validA = seqA.filter(isTexturedVisualFingerprint);
  const validB = seqB.filter(isTexturedVisualFingerprint);
  const minMatches = thresholds.minMatches ?? 2;
  const m = validA.length;
  const n = validB.length;
  if (m === 0 || n === 0) {
    return {
      matched: false,
      matchedCount: 0,
      bestNcc: 0,
      bestHamming: 64,
      bestChromaL1: 255,
      meanMatchedNcc: 0,
      meanMatchedHamming: 64,
      meanMatchedChromaL1: 255,
    };
  }

  const cmpGrid: VisualFingerprintComparison[][] = Array.from({ length: m }, (_, i) =>
    Array.from({ length: n }, (_, j) => compareVisualFingerprints(validA[i]!, validB[j]!)),
  );
  const passGrid: boolean[][] = Array.from({ length: m }, (_, i) =>
    Array.from({ length: n }, (_, j) => {
      const c = cmpGrid[i]![j]!;
      return (
        c.trimmedNcc >= thresholds.minNcc
        && c.hamming <= thresholds.maxHamming
        && c.trimmedChromaL1 <= thresholds.maxChromaL1
      );
    }),
  );

  let bestNcc = -1;
  let bestHamming = 64;
  let bestChromaL1 = 255;
  for (let i = 0; i < m; i++) {
    for (let j = 0; j < n; j++) {
      const c = cmpGrid[i]![j]!;
      if (c.trimmedNcc > bestNcc) {
        bestNcc = c.trimmedNcc;
        bestHamming = c.hamming;
        bestChromaL1 = c.trimmedChromaL1;
      }
    }
  }

  // LCS 动态规划求最长有序匹配点对，并以总 trimmedNcc 打破同长平局
  const dpLen: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  const dpScore: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  const dpChoice: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0)); // 1=diag, 2=up, 3=left

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      let len = dpLen[i - 1]![j]!;
      let score = dpScore[i - 1]![j]!;
      let choice = 2;
      if (
        dpLen[i]![j - 1]! > len
        || (dpLen[i]![j - 1]! === len && dpScore[i]![j - 1]! > score)
      ) {
        len = dpLen[i]![j - 1]!;
        score = dpScore[i]![j - 1]!;
        choice = 3;
      }
      if (passGrid[i - 1]![j - 1]) {
        const candLen = dpLen[i - 1]![j - 1]! + 1;
        const candScore = dpScore[i - 1]![j - 1]! + cmpGrid[i - 1]![j - 1]!.trimmedNcc;
        if (candLen > len || (candLen === len && candScore > score)) {
          len = candLen;
          score = candScore;
          choice = 1;
        }
      }
      dpLen[i]![j] = len;
      dpScore[i]![j] = score;
      dpChoice[i]![j] = choice;
    }
  }

  const matchedCount = dpLen[m]![n]!;
  const matchedPairs: VisualFingerprintComparison[] = [];
  let ci = m;
  let cj = n;
  while (ci > 0 && cj > 0) {
    const ch = dpChoice[ci]![cj]!;
    if (ch === 1) {
      matchedPairs.push(cmpGrid[ci - 1]![cj - 1]!);
      ci -= 1;
      cj -= 1;
    } else if (ch === 2) {
      ci -= 1;
    } else {
      cj -= 1;
    }
  }

  const meanMatchedNcc = matchedPairs.length
    ? matchedPairs.reduce((acc, c) => acc + c.trimmedNcc, 0) / matchedPairs.length
    : 0;
  const meanMatchedHamming = matchedPairs.length
    ? matchedPairs.reduce((acc, c) => acc + c.hamming, 0) / matchedPairs.length
    : 64;
  const meanMatchedChromaL1 = matchedPairs.length
    ? matchedPairs.reduce((acc, c) => acc + c.trimmedChromaL1, 0) / matchedPairs.length
    : 255;

  return {
    matched: matchedCount >= minMatches,
    matchedCount,
    bestNcc: Math.max(0, bestNcc),
    bestHamming,
    bestChromaL1,
    meanMatchedNcc,
    meanMatchedHamming,
    meanMatchedChromaL1,
  };
}

export function serializeVisualBandFingerprint(fp: VisualBandFingerprint): SerializedVisualBandFingerprint {
  return {
    dHashHex: fp.dHash64.toString(16).padStart(16, "0"),
    patchesLuma: Array.from(fp.patchesLuma, v => Math.round(v * 10) / 10),
    patchesChroma: Array.from(fp.patchesChroma, v => Math.round(v * 10) / 10),
    meanLuma: Math.round(fp.meanLuma * 100) / 100,
    lumaStd: Math.round(fp.lumaStd * 100) / 100,
  };
}

export function deserializeVisualBandFingerprint(
  raw: SerializedVisualBandFingerprint | null | undefined,
): VisualBandFingerprint | null {
  if (
    !raw
    || typeof raw.dHashHex !== "string"
    || !/^[0-9a-fA-F]{1,16}$/.test(raw.dHashHex)
    || !Array.isArray(raw.patchesLuma)
    || raw.patchesLuma.length !== VISUAL_FINGERPRINT_PATCH_COUNT * PATCH_CELL_COUNT
    || !Array.isArray(raw.patchesChroma)
    || raw.patchesChroma.length !== VISUAL_FINGERPRINT_PATCH_COUNT * 2
    || typeof raw.meanLuma !== "number"
    || typeof raw.lumaStd !== "number"
  ) {
    return null;
  }
  return {
    dHash64: BigInt(`0x${raw.dHashHex}`),
    patchesLuma: Float32Array.from(raw.patchesLuma),
    patchesChroma: Float32Array.from(raw.patchesChroma),
    meanLuma: raw.meanLuma,
    lumaStd: raw.lumaStd,
  };
}

/**
 * 纯几何摄影景别与下三分之一字幕安全区计算（零特定物体硬编码）：
 * - iodRatio = iod / frameHeight 区分近景/中景/远景；
 * - chestBottomRatio = (mouthY + 2.4 * iod) / frameHeight 评估底部裁切与底部字幕安全线（y = 0.82 * H）重叠。
 */
export function computePortraitFramingGeometry(input: {
  iod: number;
  mouthY: number;
  frameHeight: number;
}): PortraitFramingGeometry | null {
  const { iod, mouthY, frameHeight } = input;
  if (
    !Number.isFinite(iod)
    || !Number.isFinite(mouthY)
    || !Number.isFinite(frameHeight)
    || iod <= 0
    || frameHeight <= 0
  ) {
    return null;
  }
  const iodRatio = iod / frameHeight;
  const shotScale: PortraitFramingGeometry["shotScale"] =
    iodRatio >= 0.11 ? "close" : iodRatio >= 0.045 ? "medium" : "wide";
  const chestBottomRatio = (mouthY + 2.4 * iod) / frameHeight;
  return {
    shotScale,
    chestClippedAtBottom: chestBottomRatio > 0.98,
    overlapsBottomSubtitleSafeZone: chestBottomRatio > 0.82,
  };
}
