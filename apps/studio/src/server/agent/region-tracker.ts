import { spawn } from "node:child_process";
import path from "node:path";
import type { NormalizedCropBox } from "../../shared/agent/generated/contracts.js";
import { AgentError } from "./errors.js";
import { MIN_PATCH_BOX_PX } from "./finishing-transforms.js";

/** 局部跟踪与羽化还原的特征网格尺寸（须为 3 的倍数以均分 3x3 遮挡检测子块）。 */
const FEATURE_GRID = 24;
const FEATURE_CELLS = FEATURE_GRID * FEATURE_GRID;
const SUB_GRID = 3;
const SUB_CELL_SIZE = FEATURE_GRID / SUB_GRID;

export interface PixelTrackBox {
  cx: number;
  cy: number;
  width: number;
  height: number;
  rotationDeg: number;
}

export type TrackFrameStatus = "tracked" | "occluded" | "ambiguous" | "low_confidence";

export interface TrackedFrameState extends PixelTrackBox {
  frameOffset: number;
  timelineFrame: number;
  status: TrackFrameStatus;
  confidence: number;
  refSimilarity: number;
  anchorSimilarity: number;
  peakMargin: number;
  cellCoverage: number;
  /** 最终平滑后的合成权重（0 表示本帧保守跳过、不强贴）。 */
  weight: number;
  /** 跟踪采样时记录的源画面局部平均亮度，供合成阶段温和曝光匹配使用。 */
  videoMeanY: number;
}

export interface RegionTrackerThresholds {
  /** 首帧参考图局部与视频初始区域的最低匹配度，低于此值视为坐标错误或非同一局部，整段保守跳过。 */
  minInitialRefSimilarity: number;
  /** 局部纹理最低标准差，过平坦区域拒绝强行跟踪。 */
  minTextureStd: number;
  /** 逐帧综合匹配度下限。 */
  minTrackCombinedSim: number;
  /** 相对首帧锚点模板的匹配度下限。 */
  minTrackAnchorSim: number;
  /** 相对可信参考图的保底匹配度，防止长期跟踪漂移到无关物体。 */
  minTrackRefSim: number;
  /** 3x3 子块有效覆盖率下限，捕获局部遮挡。 */
  minCellCoverage: number;
  /** 最高峰与次高峰的最小分差，低于此值且次高峰足够高时判为歧义。 */
  minPeakMargin: number;
  /** 触发歧义判定的次高峰最低绝对分数。 */
  minAmbiguousSecondPeak: number;
  /** 遮挡/丢失后重新捕获的更高门禁，避免吸附到背景噪声。 */
  minReacquireSim: number;
  minScaleRatio: number;
  maxScaleRatio: number;
  maxRotationDeg: number;
}

export const DEFAULT_REGION_TRACKER_THRESHOLDS: RegionTrackerThresholds = {
  minInitialRefSimilarity: 0.24,
  minTextureStd: 5.5,
  minTrackCombinedSim: 0.42,
  minTrackAnchorSim: 0.34,
  minTrackRefSim: 0.18,
  minCellCoverage: 0.44,
  minPeakMargin: 0.055,
  minAmbiguousSecondPeak: 0.52,
  minReacquireSim: 0.50,
  minScaleRatio: 0.45,
  maxScaleRatio: 2.2,
  maxRotationDeg: 30,
};

export interface RegionTrackResult {
  frames: TrackedFrameState[];
  initialRefSimilarity: number;
  trackedFrames: number;
  occludedFrames: number;
  ambiguousFrames: number;
  lowConfidenceFrames: number;
  meanTrackedConfidence: number;
  suppressedReason?: string;
}

export interface TrackSequenceInput {
  framesRgb: readonly Uint8Array[];
  frameWidth: number;
  frameHeight: number;
  referenceRgba: Uint8Array;
  refWidth: number;
  refHeight: number;
  initialBox: PixelTrackBox;
  anchorFrameIndex?: number;
  startTimelineFrame?: number;
  thresholds?: Partial<RegionTrackerThresholds>;
}

interface PatchFeature {
  yNorm: Float32Array;
  gradNorm: Float32Array;
  cbNorm: Float32Array;
  crNorm: Float32Array;
  rawY: Float32Array;
  rawGrad: Float32Array;
  meanY: number;
  lumaStd: number;
  gradEnergy: number;
  chromaEnergy: number;
  hasTexture: boolean;
  outOfBoundsRatio: number;
}

/** 中心高权重、边缘低权重的 2D 余弦窗，降低背景透出对矩形框匹配的干扰。 */
const SPATIAL_WEIGHTS: Float32Array = (() => {
  const weights = new Float32Array(FEATURE_CELLS);
  let sum = 0;
  for (let gy = 0; gy < FEATURE_GRID; gy++) {
    const v = ((gy + 0.5) / FEATURE_GRID - 0.5) * Math.PI;
    const wy = 0.35 + 0.65 * Math.cos(v) * Math.cos(v);
    for (let gx = 0; gx < FEATURE_GRID; gx++) {
      const u = ((gx + 0.5) / FEATURE_GRID - 0.5) * Math.PI;
      const wx = 0.35 + 0.65 * Math.cos(u) * Math.cos(u);
      const w = wx * wy;
      weights[gy * FEATURE_GRID + gx] = w;
      sum += w;
    }
  }
  for (let i = 0; i < FEATURE_CELLS; i++) weights[i] = weights[i]! / sum;
  return weights;
})();

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** 点 (px, py) 到线段 (ax, ay)-(bx, by) 的欧氏距离，用于衡量重捕候选是否落在合理运动走廊内。 */
function distancePointToSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const abx = bx - ax;
  const aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  if (lenSq <= 1e-6) return Math.hypot(px - ax, py - ay);
  const t = clamp(((px - ax) * abx + (py - ay) * aby) / lenSq, 0, 1);
  return Math.hypot(px - (ax + abx * t), py - (ay + aby * t));
}

function smoothstep(u: number): number {
  const c = clamp(u, 0, 1);
  return c * c * (3 - 2 * c);
}

function featherAlpha(x: number, y: number, w: number, h: number, feather: number): number {
  if (feather <= 1e-4) return 1;
  const edgePx = Math.max(1, feather * Math.min(w, h));
  const dx = Math.min(x + 0.5, w - x - 0.5) / edgePx;
  const dy = Math.min(y + 0.5, h - y - 0.5) / edgePx;
  return smoothstep(dx) * smoothstep(dy);
}

function evenFloor(v: number): number {
  const n = Math.floor(v);
  return n % 2 === 0 ? n : n - 1;
}

function evenCeil(v: number, minVal = 2): number {
  const n = Math.max(minVal, Math.ceil(v));
  return n % 2 === 0 ? n : n + 1;
}

/** 从 RGB24/RGBA32 缓冲区中按旋转矩形双线性采样并提取光照/对比度无关的多通道特征。 */
function extractPatchFeature(
  buf: Uint8Array,
  imgW: number,
  imgH: number,
  channels: 3 | 4,
  box: PixelTrackBox,
  minTextureStd: number,
): PatchFeature {
  const rawY = new Float32Array(FEATURE_CELLS);
  const rawCb = new Float32Array(FEATURE_CELLS);
  const rawCr = new Float32Array(FEATURE_CELLS);
  const rawGrad = new Float32Array(FEATURE_CELLS);
  const rad = (box.rotationDeg * Math.PI) / 180;
  const cosR = Math.cos(rad);
  const sinR = Math.sin(rad);
  const maxX = imgW - 1;
  const maxY = imgH - 1;
  const stepUx = (box.width / FEATURE_GRID) * cosR;
  const stepUy = (box.width / FEATURE_GRID) * sinR;
  const stepVx = -(box.height / FEATURE_GRID) * sinR;
  const stepVy = (box.height / FEATURE_GRID) * cosR;
  const halfSpan = (FEATURE_GRID - 1) / 2;
  const originX = box.cx - halfSpan * stepUx - halfSpan * stepVx;
  const originY = box.cy - halfSpan * stepUy - halfSpan * stepVy;

  let outOfBounds = 0;
  for (let gy = 0; gy < FEATURE_GRID; gy++) {
    let px = originX + gy * stepVx;
    let py = originY + gy * stepVy;
    const rowOff = gy * FEATURE_GRID;
    for (let gx = 0; gx < FEATURE_GRID; gx++) {
      if (px < 0 || py < 0 || px > maxX || py > maxY) outOfBounds++;
      const sx = clamp(px, 0, maxX);
      const sy = clamp(py, 0, maxY);
      const x0 = sx | 0;
      const y0 = sy | 0;
      const x1 = x0 < maxX ? x0 + 1 : maxX;
      const y1 = y0 < maxY ? y0 + 1 : maxY;
      const fx = sx - x0;
      const fy = sy - y0;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;
      const i00 = (y0 * imgW + x0) * channels;
      const i10 = (y0 * imgW + x1) * channels;
      const i01 = (y1 * imgW + x0) * channels;
      const i11 = (y1 * imgW + x1) * channels;
      const r = buf[i00]! * w00 + buf[i10]! * w10 + buf[i01]! * w01 + buf[i11]! * w11;
      const g = buf[i00 + 1]! * w00 + buf[i10 + 1]! * w10 + buf[i01 + 1]! * w01 + buf[i11 + 1]! * w11;
      const b = buf[i00 + 2]! * w00 + buf[i10 + 2]! * w10 + buf[i01 + 2]! * w01 + buf[i11 + 2]! * w11;
      const yVal = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const idx = rowOff + gx;
      rawY[idx] = yVal;
      rawCb[idx] = b - yVal;
      rawCr[idx] = r - yVal;
      px += stepUx;
      py += stepUy;
    }
  }

  for (let gy = 0; gy < FEATURE_GRID; gy++) {
    const ym = gy > 0 ? gy - 1 : 0;
    const yp = gy < FEATURE_GRID - 1 ? gy + 1 : FEATURE_GRID - 1;
    const rowOff = gy * FEATURE_GRID;
    for (let gx = 0; gx < FEATURE_GRID; gx++) {
      const xm = gx > 0 ? gx - 1 : 0;
      const xp = gx < FEATURE_GRID - 1 ? gx + 1 : FEATURE_GRID - 1;
      const dx = rawY[rowOff + xp]! - rawY[rowOff + xm]!;
      const dy = rawY[yp * FEATURE_GRID + gx]! - rawY[ym * FEATURE_GRID + gx]!;
      rawGrad[rowOff + gx] = Math.hypot(dx, dy);
    }
  }

  const normalizeChannel = (src: Float32Array): { norm: Float32Array; mean: number; std: number } => {
    let mean = 0;
    for (let i = 0; i < FEATURE_CELLS; i++) mean += src[i]! * SPATIAL_WEIGHTS[i]!;
    let variance = 0;
    for (let i = 0; i < FEATURE_CELLS; i++) {
      const d = src[i]! - mean;
      variance += d * d * SPATIAL_WEIGHTS[i]!;
    }
    const std = Math.sqrt(variance);
    const norm = new Float32Array(FEATURE_CELLS);
    if (std > 1e-3) {
      const inv = 1 / std;
      for (let i = 0; i < FEATURE_CELLS; i++) {
        norm[i] = (src[i]! - mean) * inv * Math.sqrt(SPATIAL_WEIGHTS[i]!);
      }
    }
    return { norm, mean, std };
  };

  const yRes = normalizeChannel(rawY);
  const gRes = normalizeChannel(rawGrad);
  const cbRes = normalizeChannel(rawCb);
  const crRes = normalizeChannel(rawCr);
  const chromaEnergy = Math.hypot(cbRes.std, crRes.std);
  const hasTexture = yRes.std >= minTextureStd || gRes.std >= minTextureStd * 0.55;

  return {
    yNorm: yRes.norm,
    gradNorm: gRes.norm,
    cbNorm: cbRes.norm,
    crNorm: crRes.norm,
    rawY,
    rawGrad,
    meanY: yRes.mean,
    lumaStd: yRes.std,
    gradEnergy: gRes.std,
    chromaEnergy,
    hasTexture,
    outOfBoundsRatio: outOfBounds / FEATURE_CELLS,
  };
}

function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < FEATURE_CELLS; i++) s += a[i]! * b[i]!;
  return clamp(s, -1, 1);
}

/** 计算两个局部特征的加权零均值归一化互相关（对单色目标自动降权色度通道）。 */
function featureSimilarity(a: PatchFeature, b: PatchFeature): number {
  if (a.outOfBoundsRatio > 0.35 || b.outOfBoundsRatio > 0.35) return -1;
  const sY = dot(a.yNorm, b.yNorm);
  const sG = dot(a.gradNorm, b.gradNorm);
  const minChroma = Math.min(a.chromaEnergy, b.chromaEnergy);
  const chromaBlend = clamp((minChroma - 4) / 14, 0, 1);
  const wC = 0.14 * chromaBlend;
  const remain = 1 - 2 * wC;
  const wY = remain * 0.58;
  const wG = remain * 0.42;
  let score = sY * wY + sG * wG;
  if (wC > 1e-4) {
    score += (dot(a.cbNorm, b.cbNorm) + dot(a.crNorm, b.crNorm)) * wC;
  }
  if (a.outOfBoundsRatio > 0.08) {
    score -= (a.outOfBoundsRatio - 0.08) * 0.8;
  }
  return clamp(score, -1, 1);
}

/** 将两个已归一化的外观特征做保守指数滑动融合（仅在高置信无遮挡帧更新）。 */
function blendFeature(prev: PatchFeature, cur: PatchFeature, alpha: number): PatchFeature {
  const beta = 1 - alpha;
  const blendRaw = (a: Float32Array, b: Float32Array): Float32Array => {
    const out = new Float32Array(FEATURE_CELLS);
    for (let i = 0; i < FEATURE_CELLS; i++) out[i] = a[i]! * beta + b[i]! * alpha;
    return out;
  };
  const blendNorm = (a: Float32Array, b: Float32Array): Float32Array => {
    const out = new Float32Array(FEATURE_CELLS);
    let normSq = 0;
    for (let i = 0; i < FEATURE_CELLS; i++) {
      const v = a[i]! * beta + b[i]! * alpha;
      out[i] = v;
      normSq += v * v;
    }
    if (normSq > 1e-6) {
      const inv = 1 / Math.sqrt(normSq);
      for (let i = 0; i < FEATURE_CELLS; i++) out[i] = out[i]! * inv;
    }
    return out;
  };
  return {
    yNorm: blendNorm(prev.yNorm, cur.yNorm),
    gradNorm: blendNorm(prev.gradNorm, cur.gradNorm),
    cbNorm: blendNorm(prev.cbNorm, cur.cbNorm),
    crNorm: blendNorm(prev.crNorm, cur.crNorm),
    rawY: blendRaw(prev.rawY, cur.rawY),
    rawGrad: blendRaw(prev.rawGrad, cur.rawGrad),
    meanY: prev.meanY * beta + cur.meanY * alpha,
    lumaStd: prev.lumaStd * beta + cur.lumaStd * alpha,
    gradEnergy: prev.gradEnergy * beta + cur.gradEnergy * alpha,
    chromaEnergy: prev.chromaEnergy * beta + cur.chromaEnergy * alpha,
    hasTexture: prev.hasTexture || cur.hasTexture,
    outOfBoundsRatio: 0,
  };
}

/**
 * 3x3 子块局部一致性检测：即便整框平均 NCC 尚可，若半边被手/杆/字幕挡住，
 * 对应子块的相关性或相对亮度会显著崩溃，从而可靠识别局部遮挡。
 */
function computeCellCoverage(cand: PatchFeature, template: PatchFeature): number {
  const scaleY = template.lumaStd > 2 ? clamp(cand.lumaStd / template.lumaStd, 0.55, 1.8) : 1;
  const n = SUB_CELL_SIZE * SUB_CELL_SIZE;
  let passed = 0;
  for (let cy = 0; cy < SUB_GRID; cy++) {
    for (let cx = 0; cx < SUB_GRID; cx++) {
      let sumAY = 0, sumBY = 0, sumAG = 0, sumBG = 0;
      for (let dy = 0; dy < SUB_CELL_SIZE; dy++) {
        const row = (cy * SUB_CELL_SIZE + dy) * FEATURE_GRID + cx * SUB_CELL_SIZE;
        for (let dx = 0; dx < SUB_CELL_SIZE; dx++) {
          const i = row + dx;
          sumAY += cand.rawY[i]!;
          sumBY += template.rawY[i]!;
          sumAG += cand.rawGrad[i]!;
          sumBG += template.rawGrad[i]!;
        }
      }
      const meanAY = sumAY / n;
      const meanBY = sumBY / n;
      const meanAG = sumAG / n;
      const meanBG = sumBG / n;
      let varAY = 0, varBY = 0, covY = 0;
      let varAG = 0, varBG = 0, covG = 0;
      for (let dy = 0; dy < SUB_CELL_SIZE; dy++) {
        const row = (cy * SUB_CELL_SIZE + dy) * FEATURE_GRID + cx * SUB_CELL_SIZE;
        for (let dx = 0; dx < SUB_CELL_SIZE; dx++) {
          const i = row + dx;
          const dAY = cand.rawY[i]! - meanAY;
          const dBY = template.rawY[i]! - meanBY;
          varAY += dAY * dAY;
          varBY += dBY * dBY;
          covY += dAY * dBY;
          const dAG = cand.rawGrad[i]! - meanAG;
          const dBG = template.rawGrad[i]! - meanBG;
          varAG += dAG * dAG;
          varBG += dBG * dBG;
          covG += dAG * dBG;
        }
      }
      const stdBY = Math.sqrt(varBY / n);
      const stdBG = Math.sqrt(varBG / n);
      const expectedMeanAY = cand.meanY + (meanBY - template.meanY) * scaleY;
      const meanDiff = Math.abs(meanAY - expectedMeanAY);

      if (stdBY < 4.5 && stdBG < 3.5) {
        const stdAY = Math.sqrt(varAY / n);
        if (meanDiff < 38 && stdAY < 26) passed++;
      } else {
        const znccY = varAY > 1e-3 && varBY > 1e-3 ? covY / Math.sqrt(varAY * varBY) : 0;
        const znccG = varAG > 1e-3 && varBG > 1e-3 ? covG / Math.sqrt(varAG * varBG) : 0;
        const cellSim = 0.62 * znccY + 0.38 * znccG;
        if (cellSim >= 0.28 && meanDiff < 62) passed++;
      }
    }
  }
  return passed / (SUB_GRID * SUB_GRID);
}

/** 一维抛物线亚像素插值：由左/中/右三点响应推算 [-0.5, 0.5] 亚像素偏移。 */
function parabolicSubpixelOffset(left: number, center: number, right: number): number {
  const denom = left - 2 * center + right;
  if (denom >= -1e-6) return 0;
  return clamp((0.5 * (left - right)) / denom, -0.5, 0.5);
}

/** 局部跟踪器状态机：支持流式逐帧喂入（恒定单帧内存）与纯内存序列单测。 */
class StreamingRegionTracker {
  private readonly cfg: RegionTrackerThresholds;
  private readonly frameWidth: number;
  private readonly frameHeight: number;
  private readonly refFeat: PatchFeature;
  private readonly initialBox: PixelTrackBox;
  private anchorFeat: PatchFeature | null = null;
  private prevFeat: PatchFeature | null = null;
  private anchorBox: PixelTrackBox;
  private curBox: PixelTrackBox;
  private lastGoodBox: PixelTrackBox;
  private vx = 0;
  private vy = 0;
  private lastGoodVx = 0;
  private lastGoodVy = 0;
  private trackedStreak = 0;
  private hadEstablishedMotion = false;
  private lostStreak = 0;
  private lastTracked = false;
  public initialRefSimilarity = 0;
  public suppressedReason: string | undefined;

  constructor(options: {
    frameWidth: number;
    frameHeight: number;
    referenceRgba: Uint8Array;
    refWidth: number;
    refHeight: number;
    initialBox: PixelTrackBox;
    thresholds?: Partial<RegionTrackerThresholds>;
  }) {
    this.cfg = { ...DEFAULT_REGION_TRACKER_THRESHOLDS, ...options.thresholds };
    this.frameWidth = options.frameWidth;
    this.frameHeight = options.frameHeight;
    this.initialBox = { ...options.initialBox };
    this.anchorBox = { ...options.initialBox };
    this.curBox = { ...options.initialBox };
    this.lastGoodBox = { ...options.initialBox };
    this.refFeat = extractPatchFeature(
      options.referenceRgba,
      options.refWidth,
      options.refHeight,
      4,
      { cx: options.refWidth / 2, cy: options.refHeight / 2, width: options.refWidth, height: options.refHeight, rotationDeg: 0 },
      this.cfg.minTextureStd,
    );
  }

  /** 在锚点帧校验参考图一致性并做小范围对齐；不匹配或无纹理时直接进入整段保守跳过。 */
  initAnchor(frameRgb: Uint8Array, frameOffset: number, timelineFrame: number): TrackedFrameState {
    if (!this.refFeat.hasTexture) {
      this.suppressedReason = "参考局部区域纹理不足，已保守跳过跟踪还原。";
      return this.makeState(frameOffset, timelineFrame, this.initialBox, "low_confidence", 0, 0, 0, 0, 0, 0, 128);
    }

    const base = this.initialBox;
    const baseFeat = extractPatchFeature(frameRgb, this.frameWidth, this.frameHeight, 3, base, this.cfg.minTextureStd);
    let bestBox: PixelTrackBox = { ...base };
    let bestFeat = baseFeat;
    let bestSim = featureSimilarity(baseFeat, this.refFeat);

    // 允许在用户/Pi 给定的首帧框附近做小幅局部对齐（粗平移 -> 1px 精平移 -> 多尺度 -> 1px 复核 -> 微角度 -> 亚像素），
    // 容忍近似框选误差并避免粗格未对齐时误吸收虚假旋转角。
    const radius = clamp(Math.round(Math.max(base.width, base.height) * 0.16), 4, 28);
    const step = clamp(Math.round(Math.min(base.width, base.height) / 14), 2, 5);
    for (let dy = -radius; dy <= radius; dy += step) {
      for (let dx = -radius; dx <= radius; dx += step) {
        if (dx === 0 && dy === 0) continue;
        const candBox: PixelTrackBox = { ...base, cx: base.cx + dx, cy: base.cy + dy };
        const feat = extractPatchFeature(frameRgb, this.frameWidth, this.frameHeight, 3, candBox, this.cfg.minTextureStd);
        const sim = featureSimilarity(feat, this.refFeat);
        if (sim > bestSim + 0.004) {
          bestSim = sim;
          bestBox = candBox;
          bestFeat = feat;
        }
      }
    }
    const refineAnchorCenter = () => {
      const fineR = Math.min(step, 4);
      const baseCx = bestBox.cx;
      const baseCy = bestBox.cy;
      for (let dy = -fineR; dy <= fineR; dy++) {
        for (let dx = -fineR; dx <= fineR; dx++) {
          if (dx === 0 && dy === 0) continue;
          const candBox: PixelTrackBox = { ...bestBox, cx: baseCx + dx, cy: baseCy + dy };
          const feat = extractPatchFeature(frameRgb, this.frameWidth, this.frameHeight, 3, candBox, this.cfg.minTextureStd);
          const sim = featureSimilarity(feat, this.refFeat);
          if (sim > bestSim + 0.001) {
            bestSim = sim;
            bestBox = candBox;
            bestFeat = feat;
          }
        }
      }
    };
    refineAnchorCenter();
    for (const s of [0.88, 0.92, 0.96, 1.04, 1.08, 1.12]) {
      const candBox: PixelTrackBox = { ...bestBox, width: base.width * s, height: base.height * s };
      const feat = extractPatchFeature(frameRgb, this.frameWidth, this.frameHeight, 3, candBox, this.cfg.minTextureStd);
      const sim = featureSimilarity(feat, this.refFeat);
      if (sim > bestSim + 0.006) {
        bestSim = sim;
        bestBox = candBox;
        bestFeat = feat;
      }
    }
    refineAnchorCenter();
    for (const dRot of [-6, -3, 3, 6]) {
      const candBox: PixelTrackBox = {
        ...bestBox,
        rotationDeg: clamp(base.rotationDeg + dRot, -this.cfg.maxRotationDeg, this.cfg.maxRotationDeg),
      };
      const feat = extractPatchFeature(frameRgb, this.frameWidth, this.frameHeight, 3, candBox, this.cfg.minTextureStd);
      const sim = featureSimilarity(feat, this.refFeat);
      if (sim > bestSim + 0.015) {
        bestSim = sim;
        bestBox = candBox;
        bestFeat = feat;
      }
    }

    this.initialRefSimilarity = Math.max(0, bestSim);
    if (!bestFeat.hasTexture || bestSim < this.cfg.minInitialRefSimilarity) {
      this.suppressedReason = `首帧参考图与视频目标区域匹配度过低（${this.initialRefSimilarity.toFixed(2)} < ${this.cfg.minInitialRefSimilarity.toFixed(2)}），已保守跳过跟踪还原。`;
      return this.makeState(
        frameOffset,
        timelineFrame,
        bestBox,
        "low_confidence",
        this.initialRefSimilarity,
        this.initialRefSimilarity,
        0,
        1,
        0,
        0,
        bestFeat.meanY,
      );
    }

    this.anchorFeat = bestFeat;
    this.prevFeat = bestFeat;
    this.anchorBox = { ...bestBox };
    this.curBox = { ...bestBox };
    this.lastGoodBox = { ...bestBox };
    this.vx = 0;
    this.vy = 0;
    this.lastGoodVx = 0;
    this.lastGoodVy = 0;
    this.trackedStreak = 1;
    this.hadEstablishedMotion = false;
    this.lostStreak = 0;
    this.lastTracked = true;

    return this.makeState(
      frameOffset,
      timelineFrame,
      bestBox,
      "tracked",
      Math.max(0.75, bestSim),
      bestSim,
      1,
      1,
      1,
      1,
      bestFeat.meanY,
    );
  }

  /** 为逆向追踪半段重置动态状态回锚点。 */
  resetToAnchor(): void {
    if (!this.anchorFeat) return;
    this.prevFeat = this.anchorFeat;
    this.curBox = { ...this.anchorBox };
    this.lastGoodBox = { ...this.anchorBox };
    this.vx = 0;
    this.vy = 0;
    this.lastGoodVx = 0;
    this.lastGoodVy = 0;
    this.trackedStreak = 1;
    this.hadEstablishedMotion = false;
    this.lostStreak = 0;
    this.lastTracked = true;
  }

  isAnchorValid(): boolean {
    return this.anchorFeat !== null;
  }

  private scoreAgainstTemplates(feat: PatchFeature): { combined: number; anchorSim: number; prevSim: number; refSim: number } {
    const anchorSim = featureSimilarity(feat, this.anchorFeat!);
    const prevSim = featureSimilarity(feat, this.prevFeat!);
    const refSim = featureSimilarity(feat, this.refFeat);
    const combined = 0.45 * anchorSim + 0.35 * prevSim + 0.20 * refSim;
    return { combined, anchorSim, prevSim, refSim };
  }

  /** 追踪下一帧：粗网格 2D 响应图（兼检歧义次高峰） -> 精定位 + 亚像素 + 多尺度/微旋转 -> 遮挡与置信门禁。 */
  step(frameRgb: Uint8Array, frameOffset: number, timelineFrame: number): TrackedFrameState {
    if (!this.anchorFeat || !this.prevFeat) {
      return this.makeState(frameOffset, timelineFrame, this.initialBox, "low_confidence", 0, 0, 0, 0, 0, 0, 128);
    }

    const speed = Math.hypot(this.vx, this.vy);
    const boxMaxDim = Math.max(this.curBox.width, this.curBox.height);
    const boxMinDim = Math.min(this.curBox.width, this.curBox.height);
    const predCx = clamp(this.curBox.cx + (this.lastTracked ? this.vx * 0.9 : 0), 0, this.frameWidth - 1);
    const predCy = clamp(this.curBox.cy + (this.lastTracked ? this.vy * 0.9 : 0), 0, this.frameHeight - 1);

    // 失锁期间同时覆盖原位置（目标遮挡后静止）与惯性外推位置（高速目标穿遮挡继续移动），避免高速失锁后无法重捕。
    const coastSteps = this.lostStreak > 0 ? Math.min(this.lostStreak + 1, 8) : 0;
    const coastCx = this.lostStreak > 0
      ? clamp(this.lastGoodBox.cx + this.lastGoodVx * coastSteps, 0, this.frameWidth - 1)
      : predCx;
    const coastCy = this.lostStreak > 0
      ? clamp(this.lastGoodBox.cy + this.lastGoodVy * coastSteps, 0, this.frameHeight - 1)
      : predCy;
    const searchCx = this.lostStreak > 0 ? (this.lastGoodBox.cx + coastCx) * 0.5 : predCx;
    const searchCy = this.lostStreak > 0 ? (this.lastGoodBox.cy + coastCy) * 0.5 : predCy;
    const coastHalfSpan = this.lostStreak > 0
      ? Math.hypot(coastCx - this.lastGoodBox.cx, coastCy - this.lastGoodBox.cy) * 0.5
      : 0;

    // 粗搜索半径兼顾紧邻非重叠双生干扰物检测（>=1.35 倍框尺寸）与高速运动余量。
    const baseRadius = clamp(
      Math.round(Math.max(boxMaxDim * 1.35, speed * 1.2 + boxMaxDim * 0.75)),
      56,
      160,
    );
    const searchRadius = this.lostStreak > 0
      ? clamp(Math.round(baseRadius + coastHalfSpan + this.lostStreak * 8), 64, 220)
      : baseRadius;
    const minStep = clamp(Math.round(boxMinDim / 11), 3, 7);
    const maxCellStep = Math.max(minStep, Math.min(10, Math.floor(boxMinDim * 0.24)));
    const step = clamp(Math.ceil((searchRadius * 2) / 28), minStep, maxCellStep);
    const halfCols = Math.max(2, Math.min(18, Math.ceil(searchRadius / step)));
    const gridN = halfCols * 2 + 1;
    const rawMap = new Float32Array(gridN * gridN);
    rawMap.fill(-2);

    let bestPenalized = -2;
    let bestPenIx = halfCols;
    let bestPenIy = halfCols;

    for (let iy = 0; iy < gridN; iy++) {
      const cy = searchCy + (iy - halfCols) * step;
      if (cy < -this.curBox.height * 0.25 || cy > this.frameHeight + this.curBox.height * 0.25) continue;
      for (let ix = 0; ix < gridN; ix++) {
        const cx = searchCx + (ix - halfCols) * step;
        if (cx < -this.curBox.width * 0.25 || cx > this.frameWidth + this.curBox.width * 0.25) continue;
        const candBox: PixelTrackBox = { ...this.curBox, cx, cy };
        const feat = extractPatchFeature(frameRgb, this.frameWidth, this.frameHeight, 3, candBox, this.cfg.minTextureStd);
        const s = this.scoreAgainstTemplates(feat).combined;
        rawMap[iy * gridN + ix] = s;
        const distPx = this.lostStreak > 0
          ? distancePointToSegment(cx, cy, this.lastGoodBox.cx, this.lastGoodBox.cy, coastCx, coastCy)
          : Math.hypot(cx - predCx, cy - predCy);
        const distNorm = distPx / Math.max(1, searchRadius);
        const penalized = s - 0.012 * distNorm * distNorm;
        if (penalized > bestPenalized) {
          bestPenalized = penalized;
          bestPenIx = ix;
          bestPenIy = iy;
        }
      }
    }

    // 精定位：先按细步长细搜主峰，再联合测试多尺度与微角度旋转，最后抛物线亚像素收尾。
    let bestBox: PixelTrackBox = {
      ...this.curBox,
      cx: searchCx + (bestPenIx - halfCols) * step,
      cy: searchCy + (bestPenIy - halfCols) * step,
    };
    const evalBox = (box: PixelTrackBox) => {
      const feat = extractPatchFeature(frameRgb, this.frameWidth, this.frameHeight, 3, box, this.cfg.minTextureStd);
      const scores = this.scoreAgainstTemplates(feat);
      return { feat, ...scores };
    };
    let bestEval = evalBox(bestBox);

    const fineRad = Math.min(step, 8);
    const fineStep = fineRad > 2 ? 2 : 1;
    for (let dy = -fineRad; dy <= fineRad; dy += fineStep) {
      for (let dx = -fineRad; dx <= fineRad; dx += fineStep) {
        if (dx === 0 && dy === 0) continue;
        const cand = { ...bestBox, cx: bestBox.cx + dx, cy: bestBox.cy + dy };
        const res = evalBox(cand);
        if (res.combined > bestEval.combined) {
          bestEval = res;
          bestBox = cand;
        }
      }
    }
    if (fineStep > 1) {
      const baseCx = bestBox.cx;
      const baseCy = bestBox.cy;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const cand = { ...bestBox, cx: baseCx + dx, cy: baseCy + dy };
          const res = evalBox(cand);
          if (res.combined > bestEval.combined) {
            bestEval = res;
            bestBox = cand;
          }
        }
      }
    }

    // 多尺度搜索（受初始框比例上下界约束，防止退化挤压）。
    const minW = Math.max(MIN_PATCH_BOX_PX, this.anchorBox.width * this.cfg.minScaleRatio);
    const maxW = Math.min(this.frameWidth * 0.9, this.anchorBox.width * this.cfg.maxScaleRatio);
    const aspect = this.anchorBox.height / Math.max(1e-3, this.anchorBox.width);
    const scaleFactors = this.lostStreak > 0
      ? [0.86, 0.93, 1.07, 1.15]
      : [0.94, 0.97, 1.03, 1.06];
    let bestScaleBox = bestBox;
    let bestScaleEval = bestEval;
    for (const sf of scaleFactors) {
      const nw = clamp(bestBox.width * sf, minW, maxW);
      const nh = Math.max(MIN_PATCH_BOX_PX, nw * aspect);
      if (Math.abs(nw - bestBox.width) < 0.25) continue;
      const cand: PixelTrackBox = { ...bestBox, width: nw, height: nh };
      const res = evalBox(cand);
      if (res.combined > bestScaleEval.combined + 0.004) {
        bestScaleEval = res;
        bestScaleBox = cand;
      }
    }
    bestBox = bestScaleBox;
    bestEval = bestScaleEval;

    // 微角度旋转搜索（限制每帧最大增量并钳制在 ±maxRotationDeg）。
    const rotDeltas = this.lostStreak > 0 ? [-5, -2.5, 2.5, 5] : [-3, -1.5, 1.5, 3];
    let bestRotBox = bestBox;
    let bestRotEval = bestEval;
    for (const dRot of rotDeltas) {
      const nRot = clamp(bestBox.rotationDeg + dRot, -this.cfg.maxRotationDeg, this.cfg.maxRotationDeg);
      if (Math.abs(nRot - bestBox.rotationDeg) < 0.1) continue;
      const cand: PixelTrackBox = { ...bestBox, rotationDeg: nRot };
      const res = evalBox(cand);
      if (res.combined > bestRotEval.combined + 0.008) {
        bestRotEval = res;
        bestRotBox = cand;
      }
    }
    bestBox = bestRotBox;
    bestEval = bestRotEval;

    // 尺度/角度微调后再做一次 1px 中心复核 + 抛物线亚像素微调。
    const leftScore = evalBox({ ...bestBox, cx: bestBox.cx - 1 }).combined;
    const rightScore = evalBox({ ...bestBox, cx: bestBox.cx + 1 }).combined;
    const upScore = evalBox({ ...bestBox, cy: bestBox.cy - 1 }).combined;
    const downScore = evalBox({ ...bestBox, cy: bestBox.cy + 1 }).combined;
    const subDx = parabolicSubpixelOffset(leftScore, bestEval.combined, rightScore);
    const subDy = parabolicSubpixelOffset(upScore, bestEval.combined, downScore);
    if (Math.abs(subDx) > 0.05 || Math.abs(subDy) > 0.05) {
      const subCand = { ...bestBox, cx: bestBox.cx + subDx, cy: bestBox.cy + subDy };
      const subRes = evalBox(subCand);
      if (subRes.combined >= bestEval.combined - 0.003) {
        bestBox = subCand;
        bestEval = subRes;
      }
    }

    // 歧义检测：以最终定位的 bestBox 为排除中心搜索粗响应图外最强独立次高峰，
    // 防止双生干扰物原始响应略高于主目标时因排除中心错位而漏检歧义。
    const exclusionPx = Math.max(Math.min(bestBox.width, bestBox.height) * 0.65, 16);
    const exclusionSqPx = exclusionPx * exclusionPx;
    let secondPeak = -2;
    let secondIx = -1;
    let secondIy = -1;
    let fallbackSecondPeak = -2;
    let fallbackSecondIx = -1;
    let fallbackSecondIy = -1;
    for (let iy = 0; iy < gridN; iy++) {
      const cy = searchCy + (iy - halfCols) * step;
      const ddy = cy - bestBox.cy;
      for (let ix = 0; ix < gridN; ix++) {
        const cx = searchCx + (ix - halfCols) * step;
        const ddx = cx - bestBox.cx;
        if (ddx * ddx + ddy * ddy < exclusionSqPx) continue;
        const v = rawMap[iy * gridN + ix]!;
        if (v > fallbackSecondPeak) {
          fallbackSecondPeak = v;
          fallbackSecondIx = ix;
          fallbackSecondIy = iy;
        }
        if (v <= secondPeak) continue;
        let isLocalMax = true;
        for (let ny = Math.max(0, iy - 1); ny <= Math.min(gridN - 1, iy + 1) && isLocalMax; ny++) {
          for (let nx = Math.max(0, ix - 1); nx <= Math.min(gridN - 1, ix + 1); nx++) {
            if (nx === ix && ny === iy) continue;
            if (rawMap[ny * gridN + nx]! > v) {
              isLocalMax = false;
              break;
            }
          }
        }
        if (isLocalMax) {
          secondPeak = v;
          secondIx = ix;
          secondIy = iy;
        }
      }
    }
    if (secondIx < 0 && fallbackSecondIx >= 0) {
      secondPeak = fallbackSecondPeak;
      secondIx = fallbackSecondIx;
      secondIy = fallbackSecondIy;
    }

    // 用与主峰相同的尺寸/角度对次高峰做细定位（始终保持在 bestBox 排除半径之外），消除网格相位偏置。
    let secBestCx = secondIx >= 0 ? searchCx + (secondIx - halfCols) * step : 0;
    let secBestCy = secondIy >= 0 ? searchCy + (secondIy - halfCols) * step : 0;
    if (secondIx >= 0 && secondPeak >= 0.2) {
      const secRad = Math.min(8, Math.ceil(step * 0.75));
      const secStep = secRad > 2 ? 2 : 1;
      const baseSecCx = secBestCx;
      const baseSecCy = secBestCy;
      for (let dy = -secRad; dy <= secRad; dy += secStep) {
        for (let dx = -secRad; dx <= secRad; dx += secStep) {
          const cx = baseSecCx + dx;
          const cy = baseSecCy + dy;
          if (Math.hypot(cx - bestBox.cx, cy - bestBox.cy) < exclusionPx) continue;
          const s = evalBox({ ...bestBox, cx, cy }).combined;
          if (s > secondPeak) {
            secondPeak = s;
            secBestCx = cx;
            secBestCy = cy;
          }
        }
      }
      if (secStep > 1) {
        const refSecCx = secBestCx;
        const refSecCy = secBestCy;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const cx = refSecCx + dx;
            const cy = refSecCy + dy;
            if (Math.hypot(cx - bestBox.cx, cy - bestBox.cy) < exclusionPx) continue;
            const s = evalBox({ ...bestBox, cx, cy }).combined;
            if (s > secondPeak) {
              secondPeak = s;
              secBestCx = cx;
              secBestCy = cy;
            }
          }
        }
      }
    }

    const distinctSecond = secondIx >= 0 && Math.hypot(secBestCx - bestBox.cx, secBestCy - bestBox.cy) >= exclusionPx;
    const peakMargin = distinctSecond && secondPeak > -1 ? Math.max(0, bestEval.combined - secondPeak) : 1;

    const covAnchor = computeCellCoverage(bestEval.feat, this.anchorFeat);
    const covPrev = computeCellCoverage(bestEval.feat, this.prevFeat);
    const cellCoverage = Math.max(covAnchor, covPrev);

    // 防止原目标被遮挡瞬间直接“瞬移劫持”到邻近相似干扰物：在已建立稳定速度后，
    // 候选位置偏离运动走廊超过合理单帧加速阈值的突跳判为歧义并保守保留原画。
    const refSpeed = this.lastTracked ? speed : Math.hypot(this.lastGoodVx, this.lastGoodVy);
    const maxSingleFrameAccelPx = Math.max(boxMinDim * 0.72, refSpeed * 1.4 + 22);
    const isOffCorridorJump = this.lastTracked
      ? (this.trackedStreak >= 3 && Math.hypot(bestBox.cx - predCx, bestBox.cy - predCy) > maxSingleFrameAccelPx)
      : (
          this.hadEstablishedMotion
          && this.lostStreak <= 10
          && distancePointToSegment(bestBox.cx, bestBox.cy, this.lastGoodBox.cx, this.lastGoodBox.cy, coastCx, coastCy)
            > maxSingleFrameAccelPx + this.lostStreak * Math.max(2.5, refSpeed * 0.25)
        );

    const isAmbiguous =
      (secondPeak >= this.cfg.minAmbiguousSecondPeak && peakMargin < this.cfg.minPeakMargin)
      || (isOffCorridorJump && bestEval.combined >= this.cfg.minAmbiguousSecondPeak);
    const needsReacquire = this.lostStreak > 0;
    const minSim = needsReacquire ? this.cfg.minReacquireSim : this.cfg.minTrackCombinedSim;
    const minCov = needsReacquire ? Math.min(0.66, this.cfg.minCellCoverage + 0.1) : this.cfg.minCellCoverage;
    const simOk = bestEval.combined >= minSim
      && bestEval.anchorSim >= this.cfg.minTrackAnchorSim
      && bestEval.refSim >= this.cfg.minTrackRefSim
      && bestEval.feat.outOfBoundsRatio <= 0.25;
    const covOk = cellCoverage >= minCov;

    if (isAmbiguous) {
      this.lostStreak++;
      this.lastTracked = false;
      this.trackedStreak = 0;
      this.vx *= 0.5;
      this.vy *= 0.5;
      return this.makeState(
        frameOffset,
        timelineFrame,
        this.lastGoodBox,
        "ambiguous",
        Math.max(0, bestEval.combined),
        Math.max(0, bestEval.refSim),
        Math.max(0, bestEval.anchorSim),
        isOffCorridorJump ? 0 : peakMargin,
        cellCoverage,
        0,
        bestEval.feat.meanY,
      );
    }

    if (!simOk || !covOk) {
      this.lostStreak++;
      this.lastTracked = false;
      this.trackedStreak = 0;
      this.vx *= 0.4;
      this.vy *= 0.4;
      const status: TrackFrameStatus = !covOk || bestEval.anchorSim < this.cfg.minTrackAnchorSim ? "occluded" : "low_confidence";
      return this.makeState(
        frameOffset,
        timelineFrame,
        this.lastGoodBox,
        status,
        Math.max(0, bestEval.combined),
        Math.max(0, bestEval.refSim),
        Math.max(0, bestEval.anchorSim),
        peakMargin,
        cellCoverage,
        0,
        bestEval.feat.meanY,
      );
    }

    // 成功跟踪：首步快速锁定真实速度，后续阻尼平滑；重捕后按跨遮挡均值恢复速度避免高速二次失锁。
    if (this.lastTracked) {
      const dx = bestBox.cx - this.curBox.cx;
      const dy = bestBox.cy - this.curBox.cy;
      if (this.trackedStreak <= 1) {
        this.vx = dx;
        this.vy = dy;
      } else {
        this.vx = this.vx * 0.3 + dx * 0.7;
        this.vy = this.vy * 0.3 + dy * 0.7;
      }
      this.trackedStreak++;
    } else {
      const span = this.lostStreak + 1;
      if (span <= 10) {
        this.vx = clamp((bestBox.cx - this.lastGoodBox.cx) / span, -80, 80);
        this.vy = clamp((bestBox.cy - this.lastGoodBox.cy) / span, -80, 80);
      } else {
        this.vx = 0;
        this.vy = 0;
      }
      this.trackedStreak = 1;
    }
    if (this.trackedStreak >= 3) this.hadEstablishedMotion = true;
    this.curBox = bestBox;
    this.lastGoodBox = { ...bestBox };
    this.lastGoodVx = this.vx;
    this.lastGoodVy = this.vy;
    this.lostStreak = 0;
    this.lastTracked = true;

    if (bestEval.combined >= 0.66 && cellCoverage >= 0.66 && peakMargin >= 0.09) {
      this.prevFeat = blendFeature(this.prevFeat, bestEval.feat, 0.12);
    }

    return this.makeState(
      frameOffset,
      timelineFrame,
      bestBox,
      "tracked",
      Math.max(0, bestEval.combined),
      Math.max(0, bestEval.refSim),
      Math.max(0, bestEval.anchorSim),
      peakMargin,
      cellCoverage,
      1,
      bestEval.feat.meanY,
    );
  }

  private makeState(
    frameOffset: number,
    timelineFrame: number,
    box: PixelTrackBox,
    status: TrackFrameStatus,
    confidence: number,
    refSimilarity: number,
    anchorSimilarity: number,
    peakMargin: number,
    cellCoverage: number,
    weight: number,
    videoMeanY: number,
  ): TrackedFrameState {
    return {
      frameOffset,
      timelineFrame,
      cx: box.cx,
      cy: box.cy,
      width: box.width,
      height: box.height,
      rotationDeg: box.rotationDeg,
      status,
      confidence,
      refSimilarity,
      anchorSimilarity,
      peakMargin,
      cellCoverage,
      weight,
      videoMeanY,
    };
  }
}

/** 对连续有效跟踪段做局部线性无偏 5 点高斯时序平滑，剔除遮挡/歧义夹缝中的短闪孤岛并在边界施加柔顺权重过渡。 */
function finalizeTrackStates(
  states: TrackedFrameState[],
  initialRefSimilarity: number,
  suppressedReason?: string,
  maxRotationDeg = DEFAULT_REGION_TRACKER_THRESHOLDS.maxRotationDeg,
): RegionTrackResult {
  const n = states.length;
  // 1. 剔除两侧均被抑制的 1-2 帧短闪孤岛（防止遮挡/歧义中间残留悬空半透明贴片），保留段首/段尾真实短段。
  if (n >= 3) {
    let idx = 0;
    while (idx < n) {
      if (states[idx]!.status !== "tracked") {
        idx++;
        continue;
      }
      let end = idx;
      while (end < n && states[end]!.status === "tracked") end++;
      const islandLen = end - idx;
      if (idx > 0 && end < n && islandLen <= 2) {
        const prevStatus = states[idx - 1]!.status;
        const nextStatus = states[end]!.status;
        const mergedStatus: TrackFrameStatus = prevStatus === nextStatus ? prevStatus : "low_confidence";
        for (let k = idx; k < end; k++) {
          states[k]!.status = mergedStatus;
          states[k]!.weight = 0;
        }
      }
      idx = end;
    }
  }

  // 2. 在每段连续 tracked 区间内做 5 点高斯加权局部线性回归平滑（不跨越遮挡/歧义断层）：
  //    - 内部点（k∈[2..segLen-3]）一阶矩 s1=0，数学上与原对称 5 点高斯完全一致，完整保留静态与中间抑抖；
  //    - 首尾与遮挡两侧（k=0,1,segLen-2,segLen-1）消除非对称截断导致的一阶平移滞后/前冲，保匀速轨迹零滞后与锚点对齐。
  const kernel = [0.06, 0.24, 0.4, 0.24, 0.06];
  let i = 0;
  while (i < n) {
    if (states[i]!.status !== "tracked") {
      i++;
      continue;
    }
    let j = i;
    while (j < n && states[j]!.status === "tracked") j++;
    const segLen = j - i;
    if (segLen >= 3) {
      const orig = states.slice(i, j).map(s => ({
        cx: s.cx,
        cy: s.cy,
        width: s.width,
        height: s.height,
        rotationDeg: s.rotationDeg,
      }));
      for (let k = 0; k < segLen; k++) {
        let s0 = 0, s1 = 0, s2 = 0;
        let cx0 = 0, cx1 = 0;
        let cy0 = 0, cy1 = 0;
        let w0 = 0, w1 = 0;
        let h0 = 0, h1 = 0;
        let r0 = 0, r1 = 0;
        for (let tap = -2; tap <= 2; tap++) {
          const idx = k + tap;
          if (idx < 0 || idx >= segLen) continue;
          const kw = kernel[tap + 2]!;
          const p = orig[idx]!;
          const kwT = kw * tap;
          s0 += kw;
          s1 += kwT;
          s2 += kwT * tap;
          cx0 += kw * p.cx;
          cx1 += kwT * p.cx;
          cy0 += kw * p.cy;
          cy1 += kwT * p.cy;
          w0 += kw * p.width;
          w1 += kwT * p.width;
          h0 += kw * p.height;
          h1 += kwT * p.height;
          r0 += kw * p.rotationDeg;
          r1 += kwT * p.rotationDeg;
        }
        const det = s0 * s2 - s1 * s1;
        const evalFit = (y0: number, y1: number) =>
          Math.abs(s1) <= 1e-9 || det <= 1e-9 ? y0 / s0 : (s2 * y0 - s1 * y1) / det;
        const st = states[i + k]!;
        st.cx = evalFit(cx0, cx1);
        st.cy = evalFit(cy0, cy1);
        st.width = Math.max(MIN_PATCH_BOX_PX, evalFit(w0, w1));
        st.height = Math.max(MIN_PATCH_BOX_PX, evalFit(h0, h1));
        st.rotationDeg = clamp(evalFit(r0, r1), -maxRotationDeg, maxRotationDeg);
      }
    }
    // 3. 在内部遮挡/歧义起止边缘施加 1-2 帧柔和权重淡入淡出（被遮挡帧自身仍严格保持 weight=0）。
    if (i > 0 && segLen >= 2) {
      states[i]!.weight = 0.45;
      if (segLen >= 4) states[i + 1]!.weight = 0.8;
    }
    if (j < n && segLen >= 2) {
      states[j - 1]!.weight = Math.min(states[j - 1]!.weight, 0.45);
      if (segLen >= 4) states[j - 2]!.weight = Math.min(states[j - 2]!.weight, 0.8);
    }
    i = j;
  }

  let trackedFrames = 0;
  let occludedFrames = 0;
  let ambiguousFrames = 0;
  let lowConfidenceFrames = 0;
  let confSum = 0;
  for (const st of states) {
    if (st.status === "tracked") {
      trackedFrames++;
      confSum += st.confidence;
    } else if (st.status === "occluded") {
      occludedFrames++;
    } else if (st.status === "ambiguous") {
      ambiguousFrames++;
    } else {
      lowConfidenceFrames++;
    }
  }

  return {
    frames: states,
    initialRefSimilarity,
    trackedFrames,
    occludedFrames,
    ambiguousFrames,
    lowConfidenceFrames,
    meanTrackedConfidence: trackedFrames > 0 ? confSum / trackedFrames : 0,
    ...(suppressedReason ? { suppressedReason } : {}),
  };
}

export interface PartialTrackLossRange {
  startFrame: number;
  endFrame: number;
  startMs: number;
  endMs: number;
}

export interface PartialTrackLossSummary {
  substantial: boolean;
  untrackedFrames: number;
  totalFrames: number;
  ranges: PartialTrackLossRange[];
  warning: string | null;
}

/**
 * 汇总已产出局部跟踪叠层中的实质部分失锁范围（遮挡/歧义/低置信均已保守保留原画面），
 * 供 local-render 既有 trackedWarnings 如实披露失锁时间段，避免用户误以为全程已贴合。
 */
export function summarizePartialTrackLoss(
  trackResult: RegionTrackResult,
  fps: number,
  patchNumber: number,
): PartialTrackLossSummary {
  const totalFrames = trackResult.frames.length;
  const untrackedFrames = Math.max(0, totalFrames - trackResult.trackedFrames);
  if (totalFrames === 0 || trackResult.trackedFrames === 0 || untrackedFrames === 0) {
    return { substantial: false, untrackedFrames, totalFrames, ranges: [], warning: null };
  }

  const safeFps = Math.max(1, fps);
  const ranges: PartialTrackLossRange[] = [];
  let maxRunLen = 0;
  let i = 0;
  while (i < totalFrames) {
    if (trackResult.frames[i]!.status === "tracked") {
      i++;
      continue;
    }
    let j = i;
    while (j < totalFrames && trackResult.frames[j]!.status !== "tracked") j++;
    const runLen = j - i;
    if (runLen > maxRunLen) maxRunLen = runLen;
    const startFrame = trackResult.frames[i]!.timelineFrame;
    const endFrame = trackResult.frames[j - 1]!.timelineFrame + 1;
    ranges.push({
      startFrame,
      endFrame,
      startMs: Math.round((startFrame * 1000) / safeFps),
      endMs: Math.round((endFrame * 1000) / safeFps),
    });
    i = j;
  }

  const substantial = maxRunLen >= 3 || untrackedFrames >= Math.max(3, Math.ceil(totalFrames * 0.08));
  if (!substantial) {
    return { substantial: false, untrackedFrames, totalFrames, ranges, warning: null };
  }

  const shownRanges = ranges
    .slice(0, 4)
    .map(r => `${(r.startMs / 1000).toFixed(2)}s–${(r.endMs / 1000).toFixed(2)}s`)
    .join("、");
  const extraCount = ranges.length > 4 ? `等共 ${ranges.length} 段` : "";
  const reasonParts: string[] = [];
  if (trackResult.occludedFrames > 0) reasonParts.push(`遮挡 ${trackResult.occludedFrames} 帧`);
  if (trackResult.ambiguousFrames > 0) reasonParts.push(`歧义 ${trackResult.ambiguousFrames} 帧`);
  if (trackResult.lowConfidenceFrames > 0) reasonParts.push(`低置信 ${trackResult.lowConfidenceFrames} 帧`);
  const detail = reasonParts.length ? `（${reasonParts.join("，")}）` : "";
  return {
    substantial: true,
    untrackedFrames,
    totalFrames,
    ranges,
    warning: `画面贴片 #${patchNumber} 存在部分区间局部跟踪失锁（共 ${untrackedFrames}/${totalFrames} 帧，范围 ${shownRanges}${extraCount}${detail}），失锁区间已保守保留原画面。`,
  };
}

/** 纯内存帧序列局部跟踪入口（供确定性单测与离线评估直接调用）。 */
export function trackRegionSequence(input: TrackSequenceInput): RegionTrackResult {
  const numFrames = input.framesRgb.length;
  if (numFrames === 0) {
    return {
      frames: [],
      initialRefSimilarity: 0,
      trackedFrames: 0,
      occludedFrames: 0,
      ambiguousFrames: 0,
      lowConfidenceFrames: 0,
      meanTrackedConfidence: 0,
      suppressedReason: "输入帧序列为空。",
    };
  }
  const startTimelineFrame = input.startTimelineFrame ?? 0;
  const anchorIdx = clamp(Math.round(input.anchorFrameIndex ?? 0), 0, numFrames - 1);
  const tracker = new StreamingRegionTracker({
    frameWidth: input.frameWidth,
    frameHeight: input.frameHeight,
    referenceRgba: input.referenceRgba,
    refWidth: input.refWidth,
    refHeight: input.refHeight,
    initialBox: input.initialBox,
    ...(input.thresholds ? { thresholds: input.thresholds } : {}),
  });

  const states = new Array<TrackedFrameState>(numFrames);
  states[anchorIdx] = tracker.initAnchor(input.framesRgb[anchorIdx]!, anchorIdx, startTimelineFrame + anchorIdx);

  const maxRotationDeg = input.thresholds?.maxRotationDeg ?? DEFAULT_REGION_TRACKER_THRESHOLDS.maxRotationDeg;
  if (!tracker.isAnchorValid()) {
    for (let i = 0; i < numFrames; i++) {
      if (i === anchorIdx) continue;
      states[i] = {
        ...states[anchorIdx]!,
        frameOffset: i,
        timelineFrame: startTimelineFrame + i,
      };
    }
    return finalizeTrackStates(states, tracker.initialRefSimilarity, tracker.suppressedReason, maxRotationDeg);
  }

  for (let i = anchorIdx + 1; i < numFrames; i++) {
    states[i] = tracker.step(input.framesRgb[i]!, i, startTimelineFrame + i);
  }
  if (anchorIdx > 0) {
    tracker.resetToAnchor();
    for (let i = anchorIdx - 1; i >= 0; i--) {
      states[i] = tracker.step(input.framesRgb[i]!, i, startTimelineFrame + i);
    }
  }

  return finalizeTrackStates(states, tracker.initialRefSimilarity, tracker.suppressedReason, maxRotationDeg);
}

/** 计算参考图（RGBA）的平均亮度（仅统计非透明像素），供合成阶段温和曝光匹配使用。 */
export function computeReferenceMeanLuma(referenceRgba: Uint8Array, refWidth: number, refHeight: number): number {
  let sum = 0;
  let weightSum = 0;
  const total = refWidth * refHeight;
  for (let i = 0; i < total; i++) {
    const p = i * 4;
    const a = referenceRgba[p + 3]! / 255;
    if (a < 0.1) continue;
    const y = 0.2126 * referenceRgba[p]! + 0.7152 * referenceRgba[p + 1]! + 0.0722 * referenceRgba[p + 2]!;
    sum += y * a;
    weightSum += a;
  }
  return weightSum > 1e-3 ? sum / weightSum : 128;
}

/**
 * 将单帧已跟踪的可信参考局部经双线性重采样、平滑羽化与温和亮度对齐写入 ROI RGBA 缓冲区。
 * 不改动文字/结构，仅按实测几何位置与羽化权重贴合原画面。
 */
export function renderTrackedPatchFrameRgba(
  outRgba: Uint8Array,
  roiX: number,
  roiY: number,
  roiW: number,
  roiH: number,
  referenceRgba: Uint8Array,
  refWidth: number,
  refHeight: number,
  refMeanY: number,
  state: TrackedFrameState,
  options: {
    feather: number;
    opacity: number;
    harmonizeExposure?: boolean;
  },
): void {
  outRgba.fill(0);
  const effOpacity = clamp(options.opacity * state.weight, 0, 1);
  if (effOpacity <= 1e-4) return;

  const w = Math.max(MIN_PATCH_BOX_PX, state.width);
  const h = Math.max(MIN_PATCH_BOX_PX, state.height);
  const rad = (state.rotationDeg * Math.PI) / 180;
  const cosR = Math.cos(rad);
  const sinR = Math.sin(rad);

  // 计算旋转矩形在 ROI 坐标系内的紧包络，避免遍历整张 ROI。
  const halfExtentX = Math.abs(w * 0.5 * cosR) + Math.abs(h * 0.5 * sinR) + 1;
  const halfExtentY = Math.abs(w * 0.5 * sinR) + Math.abs(h * 0.5 * cosR) + 1;
  const minX = Math.max(0, Math.floor(state.cx - halfExtentX - roiX));
  const maxX = Math.min(roiW - 1, Math.ceil(state.cx + halfExtentX - roiX));
  const minY = Math.max(0, Math.floor(state.cy - halfExtentY - roiY));
  const maxY = Math.min(roiH - 1, Math.ceil(state.cy + halfExtentY - roiY));
  if (minX > maxX || minY > maxY) return;

  // 温和钳制亮度比例，缓解不同光照下“贴纸发亮/发暗”突兀感，同时绝不扭曲原参考纹理与文字对比。
  const lumaGain = options.harmonizeExposure === false
    ? 1
    : clamp(state.videoMeanY / Math.max(16, refMeanY), 0.84, 1.18);
  const maxRefX = refWidth - 1;
  const maxRefY = refHeight - 1;

  for (let ly = minY; ly <= maxY; ly++) {
    const dy = roiY + ly + 0.5 - state.cy;
    const rowBase = ly * roiW * 4;
    for (let lx = minX; lx <= maxX; lx++) {
      const dx = roiX + lx + 0.5 - state.cx;
      // 逆向旋转到贴片局部坐标 [0, w] x [0, h]
      const localX = dx * cosR + dy * sinR + w * 0.5;
      const localY = -dx * sinR + dy * cosR + h * 0.5;
      if (localX < 0 || localX >= w || localY < 0 || localY >= h) continue;

      const u = (localX / w) * maxRefX;
      const v = (localY / h) * maxRefY;
      const x0 = clamp(u | 0, 0, maxRefX);
      const y0 = clamp(v | 0, 0, maxRefY);
      const x1 = x0 < maxRefX ? x0 + 1 : maxRefX;
      const y1 = y0 < maxRefY ? y0 + 1 : maxRefY;
      const fx = u - x0;
      const fy = v - y0;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;
      const i00 = (y0 * refWidth + x0) * 4;
      const i10 = (y0 * refWidth + x1) * 4;
      const i01 = (y1 * refWidth + x0) * 4;
      const i11 = (y1 * refWidth + x1) * 4;

      const r = referenceRgba[i00]! * w00 + referenceRgba[i10]! * w10 + referenceRgba[i01]! * w01 + referenceRgba[i11]! * w11;
      const g = referenceRgba[i00 + 1]! * w00 + referenceRgba[i10 + 1]! * w10 + referenceRgba[i01 + 1]! * w01 + referenceRgba[i11 + 1]! * w11;
      const b = referenceRgba[i00 + 2]! * w00 + referenceRgba[i10 + 2]! * w10 + referenceRgba[i01 + 2]! * w01 + referenceRgba[i11 + 2]! * w11;
      const refA = (referenceRgba[i00 + 3]! * w00 + referenceRgba[i10 + 3]! * w10 + referenceRgba[i01 + 3]! * w01 + referenceRgba[i11 + 3]! * w11) / 255;

      const fAlpha = featherAlpha(localX, localY, w, h, options.feather);
      const alpha = clamp(refA * fAlpha * effOpacity, 0, 1);
      if (alpha <= 1e-4) continue;

      const outIdx = rowBase + lx * 4;
      outRgba[outIdx] = clamp(Math.round(r * lumaGain), 0, 255);
      outRgba[outIdx + 1] = clamp(Math.round(g * lumaGain), 0, 255);
      outRgba[outIdx + 2] = clamp(Math.round(b * lumaGain), 0, 255);
      outRgba[outIdx + 3] = Math.round(alpha * 255);
    }
  }
}

function makeAbortError(): Error {
  const err = new Error("本地渲染已停止。");
  err.name = "AbortError";
  return err;
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw makeAbortError();
  }
}

function attachAbortKill(child: ReturnType<typeof spawn>, signal?: AbortSignal): () => void {
  if (!signal) return () => {};
  const onAbort = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

/** 通过 FFmpeg 解码参考图（可选按归一化 sourceCrop 裁切），返回紧致 RGBA 像素。 */
async function decodeCroppedReferenceImage(
  ffmpegPath: string,
  imagePath: string,
  sourceWidth: number,
  sourceHeight: number,
  sourceCrop: NormalizedCropBox | undefined,
  signal?: AbortSignal,
): Promise<{ rgba: Uint8Array; width: number; height: number }> {
  assertNotAborted(signal);
  const cropX = sourceCrop ? clamp(Math.round(sourceCrop.x * sourceWidth), 0, Math.max(0, sourceWidth - MIN_PATCH_BOX_PX)) : 0;
  const cropY = sourceCrop ? clamp(Math.round(sourceCrop.y * sourceHeight), 0, Math.max(0, sourceHeight - MIN_PATCH_BOX_PX)) : 0;
  const cropW = sourceCrop
    ? clamp(Math.round(sourceCrop.width * sourceWidth), MIN_PATCH_BOX_PX, sourceWidth - cropX)
    : sourceWidth;
  const cropH = sourceCrop
    ? clamp(Math.round(sourceCrop.height * sourceHeight), MIN_PATCH_BOX_PX, sourceHeight - cropY)
    : sourceHeight;
  if (cropW < MIN_PATCH_BOX_PX || cropH < MIN_PATCH_BOX_PX) {
    throw new AgentError("INVALID_INPUT", `参考图裁切区域像素尺寸过小（${cropW}x${cropH}），无法用于局部跟踪。`);
  }

  // 参考图较大时限制解码上限至 512px（同时保持清晰纹理与低内存占用）。
  const maxDim = 512;
  const downScale = Math.max(cropW, cropH) > maxDim ? maxDim / Math.max(cropW, cropH) : 1;
  const outW = Math.max(MIN_PATCH_BOX_PX, Math.round(cropW * downScale));
  const outH = Math.max(MIN_PATCH_BOX_PX, Math.round(cropH * downScale));
  const vfParts: string[] = [];
  if (sourceCrop) vfParts.push(`crop=${cropW}:${cropH}:${cropX}:${cropY}`);
  if (outW !== cropW || outH !== cropH) vfParts.push(`scale=${outW}:${outH}:flags=lanczos`);
  vfParts.push("format=rgba");

  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-threads",
    "1",
    "-i",
    imagePath,
    "-vf",
    vfParts.join(","),
    "-frames:v",
    "1",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgba",
    "pipe:1",
  ];
  const expectedBytes = outW * outH * 4;
  return await new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    const detach = attachAbortKill(child, signal);
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      totalBytes += chunk.length;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 2048) stderr += chunk.toString("utf8");
    });
    child.once("error", err => {
      detach();
      reject(err);
    });
    child.once("close", code => {
      detach();
      if (signal?.aborted) {
        reject(makeAbortError());
        return;
      }
      if (code !== 0 || totalBytes < expectedBytes) {
        reject(new Error(`解码参考图局部失败：${stderr.trim() || `exit=${code}`}`));
        return;
      }
      const merged = Buffer.concat(chunks, totalBytes);
      resolve({ rgba: new Uint8Array(merged.buffer, merged.byteOffset, expectedBytes), width: outW, height: outH });
    });
  });
}

/** 流式读取 FFmpeg 原始 RGB24 视频帧，恒定单帧内存占用（约 6MB@1080p）；回调返回 false 时提前终止解码。 */
async function streamRgbFramesFromFfmpeg(
  ffmpegPath: string,
  args: string[],
  frameWidth: number,
  frameHeight: number,
  expectedFrames: number,
  onFrame: (frameRgb: Uint8Array, index: number) => boolean | void,
  signal?: AbortSignal,
): Promise<number> {
  assertNotAborted(signal);
  const frameBytes = frameWidth * frameHeight * 3;
  const frameBuf = Buffer.allocUnsafe(frameBytes);
  return await new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    const detach = attachAbortKill(child, signal);
    let filled = 0;
    let frameIndex = 0;
    let stderr = "";
    let failed: Error | null = null;
    let stoppedEarly = false;

    child.stdout.on("data", (chunk: Buffer) => {
      if (failed || stoppedEarly) return;
      let offset = 0;
      while (offset < chunk.length && frameIndex < expectedFrames && !stoppedEarly) {
        const need = frameBytes - filled;
        const take = Math.min(need, chunk.length - offset);
        chunk.copy(frameBuf, filled, offset, offset + take);
        filled += take;
        offset += take;
        if (filled === frameBytes) {
          try {
            const keepGoing = onFrame(new Uint8Array(frameBuf.buffer, frameBuf.byteOffset, frameBytes), frameIndex);
            frameIndex++;
            filled = 0;
            if (keepGoing === false) {
              stoppedEarly = true;
              child.kill("SIGTERM");
              return;
            }
          } catch (err) {
            failed = err instanceof Error ? err : new Error(String(err));
            child.kill("SIGTERM");
            return;
          }
        }
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });
    child.once("error", err => {
      detach();
      reject(err);
    });
    child.once("close", code => {
      detach();
      if (failed) {
        reject(failed);
        return;
      }
      if (signal?.aborted) {
        reject(makeAbortError());
        return;
      }
      if (!stoppedEarly && code !== 0) {
        reject(new Error(`局部跟踪解码源画面失败：${stderr.trim() || `exit=${code}`}`));
        return;
      }
      resolve(frameIndex);
    });
  });
}

/** 将紧致 ROI 逐帧 RGBA 叠层直接管道编码为无损透明 PNG-in-MOV（兼容 Linux FFmpeg 5.1.9）。 */
async function encodeRoiOverlayVideo(
  ffmpegPath: string,
  outFile: string,
  roiX: number,
  roiY: number,
  roiW: number,
  roiH: number,
  fps: number,
  referenceRgba: Uint8Array,
  refWidth: number,
  refHeight: number,
  refMeanY: number,
  states: readonly TrackedFrameState[],
  renderOptions: { feather: number; opacity: number },
  signal?: AbortSignal,
): Promise<void> {
  assertNotAborted(signal);
  const args = [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-threads",
    "1",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgba",
    "-s",
    `${roiW}x${roiH}`,
    "-r",
    String(fps),
    "-i",
    "pipe:0",
    "-c:v",
    "png",
    "-compression_level",
    "1",
    "-pix_fmt",
    "rgba",
    "-f",
    "mov",
    outFile,
  ];
  const child = spawn(ffmpegPath, args, { stdio: ["pipe", "ignore", "pipe"] });
  const detach = attachAbortKill(child, signal);
  let stderr = "";
  let stdinClosed = false;
  child.stdin.on("error", () => {
    stdinClosed = true;
  });
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderr.length < 4096) stderr += chunk.toString("utf8");
  });
  const done = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => {
      if (signal?.aborted) {
        reject(makeAbortError());
      } else if (code !== 0) {
        reject(new Error(`编码跟踪叠层失败：${stderr.trim() || `exit=${code}`}`));
      } else {
        resolve();
      }
    });
  });

  const frameBuf = Buffer.allocUnsafe(roiW * roiH * 4);
  const frameView = new Uint8Array(frameBuf.buffer, frameBuf.byteOffset, frameBuf.byteLength);
  try {
    for (const state of states) {
      assertNotAborted(signal);
      if (stdinClosed) break;
      renderTrackedPatchFrameRgba(
        frameView,
        roiX,
        roiY,
        roiW,
        roiH,
        referenceRgba,
        refWidth,
        refHeight,
        refMeanY,
        state,
        renderOptions,
      );
      const ok = child.stdin.write(frameBuf);
      if (!ok && !stdinClosed) {
        await new Promise<void>((resolve) => {
          const onDone = () => {
            child.stdin.off("error", onDone);
            child.stdin.off("close", onDone);
            child.stdin.off("drain", onDone);
            resolve();
          };
          child.stdin.once("drain", onDone);
          child.stdin.once("error", onDone);
          child.stdin.once("close", onDone);
        });
      }
    }
    if (!stdinClosed) child.stdin.end();
    await done;
  } finally {
    detach();
  }
}

export interface PrepareTrackedOverlayInput {
  ffmpegPath: string;
  /** 仅覆盖当前贴片生效区间的视频输入参数（与主渲染一致的归一化滤镜输入）。 */
  videoInputArgs: readonly string[];
  /** 生成 [track_src]（尺寸 width×height、帧率 fps、恰好 activeFrames 帧）的 filter_complex。 */
  videoFilterComplex: string;
  frameWidth: number;
  frameHeight: number;
  fps: number;
  startFrame: number;
  activeFrames: number;
  anchorFrameOffset: number;
  referenceImagePath: string;
  referenceImageWidth: number;
  referenceImageHeight: number;
  sourceCrop?: NormalizedCropBox;
  initialBox: PixelTrackBox;
  feather: number;
  opacity: number;
  attemptDir: string;
  patchIndex: number;
  thresholds?: Partial<RegionTrackerThresholds>;
  signal?: AbortSignal;
}

export interface PreparedTrackedOverlay {
  overlayFile: string | null;
  roiX: number;
  roiY: number;
  roiW: number;
  roiH: number;
  trackResult: RegionTrackResult;
}

/**
 * 端到端执行单个 trackRegion 图片贴片的流式解码跟踪与局部羽化叠层生成。
 * 若首帧匹配失败或全程遮挡/歧义导致无有效跟踪帧，返回 overlayFile: null 供主链保守跳过。
 */
export async function prepareTrackedImagePatchOverlay(
  input: PrepareTrackedOverlayInput,
): Promise<PreparedTrackedOverlay> {
  assertNotAborted(input.signal);
  const { rgba: refRgba, width: refW, height: refH } = await decodeCroppedReferenceImage(
    input.ffmpegPath,
    input.referenceImagePath,
    input.referenceImageWidth,
    input.referenceImageHeight,
    input.sourceCrop,
    input.signal,
  );
  const refMeanY = computeReferenceMeanLuma(refRgba, refW, refH);
  const anchorOffset = clamp(Math.round(input.anchorFrameOffset), 0, Math.max(0, input.activeFrames - 1));
  const tracker = new StreamingRegionTracker({
    frameWidth: input.frameWidth,
    frameHeight: input.frameHeight,
    referenceRgba: refRgba,
    refWidth: refW,
    refHeight: refH,
    initialBox: input.initialBox,
    ...(input.thresholds ? { thresholds: input.thresholds } : {}),
  });

  const states = new Array<TrackedFrameState>(input.activeFrames);
  const runStreamSlice = async (
    sliceStart: number,
    sliceCount: number,
    onFrame: (frameRgb: Uint8Array, localIdx: number) => boolean | void,
  ): Promise<number> => {
    const fc = `${input.videoFilterComplex};[track_src]trim=start_frame=${sliceStart}:end_frame=${sliceStart + sliceCount},setpts=PTS-STARTPTS,format=rgb24[track_rgb]`;
    const args = [
      "-hide_banner",
      "-loglevel",
      "error",
      "-filter_threads",
      "2",
      "-filter_complex_threads",
      "2",
      ...input.videoInputArgs,
      "-filter_complex",
      fc,
      "-map",
      "[track_rgb]",
      "-fps_mode",
      "passthrough",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "pipe:1",
    ];
    return await streamRgbFramesFromFfmpeg(
      input.ffmpegPath,
      args,
      input.frameWidth,
      input.frameHeight,
      sliceCount,
      onFrame,
      input.signal,
    );
  };

  // 正向流式跟踪 [anchorOffset .. activeFrames - 1]（恒定单帧内存）；首帧校验未通过时立即中止解码。
  let forwardCount = 0;
  let anchorFailedEarly = false;
  await runStreamSlice(anchorOffset, input.activeFrames - anchorOffset, (frameRgb, localIdx) => {
    const offset = anchorOffset + localIdx;
    const tlFrame = input.startFrame + offset;
    if (localIdx === 0) {
      states[offset] = tracker.initAnchor(frameRgb, offset, tlFrame);
      forwardCount++;
      if (!tracker.isAnchorValid()) {
        anchorFailedEarly = true;
        return false;
      }
      return true;
    }
    states[offset] = tracker.step(frameRgb, offset, tlFrame);
    forwardCount++;
    return true;
  });

  if (forwardCount === 0) {
    throw new Error("局部跟踪未能从目标时间区间读取到有效视频帧。");
  }
  if (anchorFailedEarly) {
    for (let i = 0; i < input.activeFrames; i++) {
      if (i === anchorOffset) continue;
      states[i] = {
        ...states[anchorOffset]!,
        frameOffset: i,
        timelineFrame: input.startFrame + i,
      };
    }
  } else {
    const actualActive = anchorOffset + forwardCount;
    if (actualActive < input.activeFrames) {
      states.length = actualActive;
    }
  }

  // 若锚点帧不在区间开头，则以每批最多 24 帧的分块方式逆向补齐 [0 .. anchorOffset - 1]（内存上限可控）。
  if (anchorOffset > 0) {
    if (!tracker.isAnchorValid()) {
      for (let i = 0; i < anchorOffset; i++) {
        states[i] = {
          ...states[anchorOffset]!,
          frameOffset: i,
          timelineFrame: input.startFrame + i,
        };
      }
    } else {
      tracker.resetToAnchor();
      const chunkSize = 24;
      for (let end = anchorOffset; end > 0; end -= chunkSize) {
        assertNotAborted(input.signal);
        const start = Math.max(0, end - chunkSize);
        const count = end - start;
        const batch: Uint8Array[] = [];
        await runStreamSlice(start, count, (frameRgb) => {
          batch.push(new Uint8Array(frameRgb));
        });
        for (let k = batch.length - 1; k >= 0; k--) {
          const offset = start + k;
          states[offset] = tracker.step(batch[k]!, offset, input.startFrame + offset);
        }
      }
    }
  }

  const maxRotationDeg = input.thresholds?.maxRotationDeg ?? DEFAULT_REGION_TRACKER_THRESHOLDS.maxRotationDeg;
  const trackResult = finalizeTrackStates(states, tracker.initialRefSimilarity, tracker.suppressedReason, maxRotationDeg);
  if (trackResult.trackedFrames === 0) {
    return {
      overlayFile: null,
      roiX: 0,
      roiY: 0,
      roiW: 0,
      roiH: 0,
      trackResult,
    };
  }

  // 计算全部有效跟踪帧的偶数对齐联合 ROI，最大限度压低透明叠层编码与主链 overlay 像素量。
  let minX = input.frameWidth;
  let minY = input.frameHeight;
  let maxX = 0;
  let maxY = 0;
  for (const st of trackResult.frames) {
    if (st.weight <= 1e-4) continue;
    const rad = (st.rotationDeg * Math.PI) / 180;
    const halfX = Math.abs(st.width * 0.5 * Math.cos(rad)) + Math.abs(st.height * 0.5 * Math.sin(rad)) + 2;
    const halfY = Math.abs(st.width * 0.5 * Math.sin(rad)) + Math.abs(st.height * 0.5 * Math.cos(rad)) + 2;
    minX = Math.min(minX, st.cx - halfX);
    minY = Math.min(minY, st.cy - halfY);
    maxX = Math.max(maxX, st.cx + halfX);
    maxY = Math.max(maxY, st.cy + halfY);
  }

  const roiX = clamp(evenFloor(minX), 0, Math.max(0, input.frameWidth - 2));
  const roiY = clamp(evenFloor(minY), 0, Math.max(0, input.frameHeight - 2));
  const roiX2 = clamp(evenCeil(maxX, roiX + 2), roiX + 2, input.frameWidth);
  const roiY2 = clamp(evenCeil(maxY, roiY + 2), roiY + 2, input.frameHeight);
  const roiW = Math.max(2, evenFloor(roiX2 - roiX));
  const roiH = Math.max(2, evenFloor(roiY2 - roiY));

  const overlayFile = path.join(input.attemptDir, `vpatch-tracked-${input.patchIndex}.mov`);
  await encodeRoiOverlayVideo(
    input.ffmpegPath,
    overlayFile,
    roiX,
    roiY,
    roiW,
    roiH,
    input.fps,
    refRgba,
    refW,
    refH,
    refMeanY,
    trackResult.frames,
    { feather: input.feather, opacity: input.opacity },
    input.signal,
  );

  return {
    overlayFile,
    roiX,
    roiY,
    roiW,
    roiH,
    trackResult,
  };
}
