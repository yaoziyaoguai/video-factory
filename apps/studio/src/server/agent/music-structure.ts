import { spawn } from "node:child_process";
import type { MixedConcatMusic } from "../../shared/agent/generated/contracts.js";
import {
  createAbortError,
  createExecutionSignal,
  LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
  LOCAL_AV_MEDIA_FORMATS,
  runInMediaLane,
} from "./local-media-scheduler.js";
import { MAX_WINDOW_SOURCE_MS, type MusicWindow } from "./music-timeline.js";

/**
 * 纯本地主题配乐结构分析与保首尾中段缩编模块。
 * - 使用单遍流式 STFT（22050Hz / 1024 / 512）提取低成本谱通量、低频强拍通量、12 维色度与 RMS 能量；
 * - 常规曲目全曲解码；长曲（超过全量分析阈值且在 20 分钟来源定位上限内）分段实测真实片头与真实片尾窗口，绝不将截断尾帧冒充整曲片尾；
 * - 支持按已授权内容版本/digest 与会话归属做有界 LRU 缓存复用（不按易变路径缓存，严禁跨权共享）；
 * - 支持稳拍（steady）、变速（tempo_varying）与无稳拍/氛围曲（non_steady）自动识别与回退，不写死任何 BPM 或 60s 时长。
 */

const ANALYSIS_SAMPLE_RATE = 22_050;
const FFT_SIZE = 1024;
const HOP_SIZE = 512;
const FRAMES_PER_SEC = ANALYSIS_SAMPLE_RATE / HOP_SIZE; // ~43.0664 fps
const FRAME_MS = 1000 / FRAMES_PER_SEC; // ~23.22 ms
const ANALYSIS_TIMEOUT_MS = 60_000;
/** 默认单遍全量分析上限（6 分钟）；超出后在 20 分钟来源定位范围内自动走首尾双段真实实测。 */
export const DEFAULT_FULL_ANALYZE_LIMIT_MS = 6 * 60_000;
const DEFAULT_SEGMENT_MIN_MS = 90_000;
const DEFAULT_SEGMENT_MAX_MS = 180_000;
const MAX_ANALYSIS_CACHE_ENTRIES = 16;

const MIN_BPM = 55;
const MAX_BPM = 190;
const MIN_LAG_FRAMES = Math.max(8, Math.floor((60 / MAX_BPM) * FRAMES_PER_SEC));
const MAX_LAG_FRAMES = Math.ceil((60 / MIN_BPM) * FRAMES_PER_SEC);

const HANN_WINDOW = new Float64Array(FFT_SIZE);
for (let i = 0; i < FFT_SIZE; i++) {
  HANN_WINDOW[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1)));
}

// 预计算频点到 12 音级（C..B）的软权重映射（65Hz–4000Hz）与谱通量频带边界。
const HALF_FFT = FFT_SIZE / 2;
const BIN_HZ = ANALYSIS_SAMPLE_RATE / FFT_SIZE;
const FLUX_MIN_BIN = Math.max(1, Math.floor(40 / BIN_HZ));
const FLUX_MAX_BIN = Math.min(HALF_FFT - 1, Math.ceil(6000 / BIN_HZ));
const LOW_FLUX_MAX_BIN = Math.min(HALF_FFT - 1, Math.ceil(250 / BIN_HZ));

interface ChromaBinMapping {
  bin: number;
  pc1: number;
  w1: number;
  pc2: number;
  w2: number;
}

const CHROMA_MAP: ChromaBinMapping[] = [];
for (let bin = 1; bin < HALF_FFT; bin++) {
  const hz = bin * BIN_HZ;
  if (hz < 65 || hz > 4000) continue;
  const midi = 69 + 12 * Math.log2(hz / 440);
  const floorMidi = Math.floor(midi);
  const frac = midi - floorMidi;
  const pc1 = ((floorMidi % 12) + 12) % 12;
  const pc2 = (pc1 + 1) % 12;
  CHROMA_MAP.push({ bin, pc1, w1: 1 - frac, pc2, w2: frac });
}

export type MusicRhythmMode = "steady" | "tempo_varying" | "non_steady";

export type MusicAnalysisCoverage =
  | { mode: "full"; startMs: 0; endMs: number }
  | {
      mode: "head_tail_segments";
      headEndMs: number;
      tailStartMs: number;
      tailEndMs: number;
      headFrameCount: number;
      tailFrameCount: number;
      unmeasuredMiddleMs: number;
    }
  | {
      mode: "partial_head_only";
      headEndMs: number;
      unmeasuredTailMs: number;
    };

export interface MusicAnalysisCacheKey {
  ownerId: string;
  conversationId: string;
  workId?: string;
  /** 经归属校验后的不可变内容 SHA-256 摘要，绝不使用易变文件路径作键。 */
  contentDigest: string;
  /** 可选内容修订版本标识（如 rev:<artifactId>:<revisionId>:<digest>）。 */
  contentVersionKey?: string;
}

export interface LocalTempoPoint {
  timeMs: number;
  bpm: number;
  confidence: number;
}

export interface MusicStructureAnalysis {
  durationMs: number;
  musicalEndMs: number;
  coverage: MusicAnalysisCoverage;
  /** 仅当真实解码并核验到曲目尾段时为 true；截断未核尾段时恒为 false。 */
  tailVerified: boolean;
  sampleRate: number;
  hopMs: number;
  frameCount: number;
  rhythmMode: MusicRhythmMode;
  estimatedBpm: number | null;
  bpmRange: { min: number; max: number } | null;
  beatConfidence: number;
  meter: 3 | 4 | null;
  beatsMs: number[];
  beatBarPhases: number[];
  downbeatsMs: number[];
  phraseBoundariesMs: number[];
  energyValleysMs: number[];
  localTempoCurve: LocalTempoPoint[];
  rmsDb: Float32Array;
  onsetStrength: Float32Array;
  lowFlux: Float32Array;
  phraseNovelty: Float32Array;
  /** 扁平化帧色度矩阵：frameCount * 12，每帧 L2 归一。 */
  chroma: Float32Array;
}

export interface MusicArrangementSeamReport {
  cutOutMs: number;
  cutInMs: number;
  timelineStartMs: number;
  crossfadeMs: number;
  chromaSimilarity: number;
  rmsDeltaDb: number;
  beatAligned: boolean;
  beatResidualMs: number | null;
  downbeatMatched: boolean;
  localBpmBefore: number | null;
  localBpmAfter: number | null;
}

export interface MusicArrangementPlan {
  strategy: "unchanged" | "beat_phrase_trim" | "tempo_varying_phrase_trim" | "energy_valley_fallback";
  changed: boolean;
  rhythmMode: MusicRhythmMode;
  estimatedBpm: number | null;
  beatConfidence: number;
  sourceDurationMs: number;
  playDurationMs: number;
  targetDurationMs: number;
  preservedHeadMs: number;
  preservedTailMs: number;
  removedMs: number;
  windows?: [MusicWindow, ...MusicWindow[]];
  seams: MusicArrangementSeamReport[];
  warnings: string[];
  reason: string;
}

export interface MusicArrangementRequest {
  targetDurationMs: number;
  timelineStartMs: number;
  sourceStartMs?: number;
  sourceDurationMs?: number;
  fadeInMs?: number;
  fadeOutMs?: number;
  repeat?: boolean;
  existingWindows?: readonly MusicWindow[];
}

/** 原地基-2 Cooley-Tukey FFT，长度必须为 2 的幂。 */
function fftInPlace(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]!;
      re[i] = re[j]!;
      re[j] = tr;
      const ti = im[i]!;
      im[i] = im[j]!;
      im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = (-2 * Math.PI) / len;
    const wLenRe = Math.cos(ang);
    const wLenIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j]!;
        const uIm = im[i + j]!;
        const vRe = re[i + j + half]! * wRe - im[i + j + half]! * wIm;
        const vIm = re[i + j + half]! * wIm + im[i + j + half]! * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextRe = wRe * wLenRe - wIm * wLenIm;
        wIm = wRe * wLenIm + wIm * wLenRe;
        wRe = nextRe;
      }
    }
  }
}

interface StreamingFeatureAccumulator {
  rmsDb: number[];
  rawFlux: number[];
  rawLowFlux: number[];
  chroma: number[];
  prevLogMag: Float64Array;
  hasPrev: boolean;
  re: Float64Array;
  im: Float64Array;
}

function createAccumulator(): StreamingFeatureAccumulator {
  return {
    rmsDb: [],
    rawFlux: [],
    rawLowFlux: [],
    chroma: [],
    prevLogMag: new Float64Array(HALF_FFT),
    hasPrev: false,
    re: new Float64Array(FFT_SIZE),
    im: new Float64Array(FFT_SIZE),
  };
}

function pushStftFrame(acc: StreamingFeatureAccumulator, frame: Float32Array): void {
  const { re, im, prevLogMag } = acc;
  let sumSq = 0;
  for (let i = 0; i < FFT_SIZE; i++) {
    const s = frame[i] ?? 0;
    sumSq += s * s;
    re[i] = s * HANN_WINDOW[i]!;
    im[i] = 0;
  }
  const rms = Math.sqrt(sumSq / FFT_SIZE);
  const rmsDb = Math.max(-90, 20 * Math.log10(Math.max(rms, 1e-6)));
  acc.rmsDb.push(rmsDb);

  fftInPlace(re, im);

  let flux = 0;
  let lowFlux = 0;
  const mags = new Float64Array(HALF_FFT);
  for (let k = 1; k < HALF_FFT; k++) {
    const mag = Math.hypot(re[k]!, im[k]!) / FFT_SIZE;
    mags[k] = mag;
    const logMag = Math.log1p(12 * mag);
    if (acc.hasPrev && k >= FLUX_MIN_BIN && k <= FLUX_MAX_BIN) {
      const diff = logMag - prevLogMag[k]!;
      if (diff > 0) {
        flux += diff;
        if (k <= LOW_FLUX_MAX_BIN) lowFlux += diff;
      }
    }
    prevLogMag[k] = logMag;
  }
  acc.hasPrev = true;
  acc.rawFlux.push(flux);
  acc.rawLowFlux.push(lowFlux);

  const pc = new Float64Array(12);
  if (rmsDb > -65) {
    for (const m of CHROMA_MAP) {
      const power = mags[m.bin]! * mags[m.bin]!;
      pc[m.pc1] = pc[m.pc1]! + power * m.w1;
      pc[m.pc2] = pc[m.pc2]! + power * m.w2;
    }
    let norm = 0;
    for (let c = 0; c < 12; c++) norm += pc[c]! * pc[c]!;
    norm = Math.sqrt(norm);
    if (norm > 1e-12) {
      for (let c = 0; c < 12; c++) pc[c] = pc[c]! / norm;
    }
  }
  for (let c = 0; c < 12; c++) acc.chroma.push(pc[c]!);
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function quantile(values: readonly number[], q: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = clamp(q, 0, 1) * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(sorted.length - 1, Math.ceil(pos));
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! * (hi - pos) + sorted[hi]! * (pos - lo);
}

/** 局部移动均值去基线 + 95 分位归一化，使稳态和弦/白噪不会虚构节拍通量。 */
function buildOnsetEnvelope(rawFlux: readonly number[], rawLowFlux: readonly number[]): {
  onset: Float32Array;
  low: Float32Array;
} {
  const n = rawFlux.length;
  const onset = new Float32Array(n);
  const low = new Float32Array(n);
  const radius = 10; // ±232ms
  for (let i = 0; i < n; i++) {
    const start = Math.max(0, i - radius);
    const end = Math.min(n - 1, i + radius);
    let sumF = 0;
    let sumL = 0;
    const count = end - start + 1;
    for (let j = start; j <= end; j++) {
      sumF += rawFlux[j]!;
      sumL += rawLowFlux[j]!;
    }
    const meanF = sumF / count;
    const meanL = sumL / count;
    const f = Math.max(0, rawFlux[i]! - meanF * 1.05);
    const l = Math.max(0, rawLowFlux[i]! - meanL * 1.05);
    onset[i] = f * 0.72 + l * 0.28;
    low[i] = l;
  }
  const activeVals = Array.from(onset).filter(v => v > 1e-6);
  // 设物理通量下限，避免无打击乐/无瞬态的平滑氛围音把微小频点泄漏噪声归一化放大成假节拍。
  const MIN_ONSET_FLUX_FLOOR = 0.45;
  const MIN_LOW_FLUX_FLOOR = 0.20;
  const scale = Math.max(MIN_ONSET_FLUX_FLOOR, activeVals.length ? quantile(activeVals, 0.95) : 0);
  for (let i = 0; i < n; i++) onset[i] = Math.min(3.5, onset[i]! / scale);

  const activeLow = Array.from(low).filter(v => v > 1e-6);
  const lowScale = Math.max(MIN_LOW_FLUX_FLOOR, activeLow.length ? quantile(activeLow, 0.95) : 0);
  for (let i = 0; i < n; i++) low[i] = Math.min(3.5, low[i]! / lowScale);
  return { onset, low };
}

interface WindowTempoEstimate {
  centerFrame: number;
  lagFrames: number;
  bpm: number;
  confidence: number;
  active: boolean;
}

/** 窗口归一化自相关 + 谐波梳状评分，不锁定单一 BPM，同时抑制倍频/半频误判与非稳拍假阳性。 */
function estimateWindowTempo(
  onset: Float32Array,
  rmsDb: Float32Array,
  startFrame: number,
  endFrame: number,
): WindowTempoEstimate {
  const len = endFrame - startFrame;
  const centerFrame = Math.floor((startFrame + endFrame) / 2);
  if (len < MAX_LAG_FRAMES * 2 + 4) {
    return { centerFrame, lagFrames: Math.round(FRAMES_PER_SEC * 0.5), bpm: 120, confidence: 0, active: false };
  }
  const windowRms: number[] = [];
  let sum = 0;
  let maxOnset = 0;
  for (let i = startFrame; i < endFrame; i++) {
    windowRms.push(rmsDb[i]!);
    const v = onset[i]!;
    sum += v;
    if (v > maxOnset) maxOnset = v;
  }
  const medianRms = quantile(windowRms, 0.5);
  const mean = sum / len;
  if (medianRms < -56 || mean < 1e-4 || maxOnset < 0.12) {
    return { centerFrame, lagFrames: Math.round(FRAMES_PER_SEC * 0.5), bpm: 120, confidence: 0, active: false };
  }
  let variance = 0;
  for (let i = startFrame; i < endFrame; i++) {
    const d = onset[i]! - mean;
    variance += d * d;
  }
  if (variance < 1e-5) {
    return { centerFrame, lagFrames: Math.round(FRAMES_PER_SEC * 0.5), bpm: 120, confidence: 0, active: false };
  }

  const maxEvalLag = Math.min(len - 4, MAX_LAG_FRAMES * 3);
  const ac = new Float64Array(maxEvalLag + 1);
  for (let lag = MIN_LAG_FRAMES; lag <= maxEvalLag; lag++) {
    let dot = 0;
    const count = len - lag;
    for (let i = 0; i < count; i++) {
      dot += (onset[startFrame + i]! - mean) * (onset[startFrame + i + lag]! - mean);
    }
    // 轻微无偏修正同时防止长滞后噪声放大
    ac[lag] = dot / (variance * Math.sqrt(count / len));
  }

  const rawValues: number[] = [];
  for (let lag = MIN_LAG_FRAMES; lag <= Math.min(MAX_LAG_FRAMES, maxEvalLag); lag++) {
    rawValues.push(ac[lag]!);
  }
  const bgMedian = quantile(rawValues, 0.5);

  let bestLag = MIN_LAG_FRAMES;
  let bestScore = -Infinity;
  for (let lag = MIN_LAG_FRAMES; lag <= Math.min(MAX_LAG_FRAMES, maxEvalLag); lag++) {
    const bpm = (60 * FRAMES_PER_SEC) / lag;
    // 温和宽高斯先验仅用于打破 2x/0.5x 八度平手，中心 110 BPM，sigma = 0.72 倍频程
    const octaveDist = Math.log2(bpm / 110);
    const prior = 0.84 + 0.16 * Math.exp(-0.5 * (octaveDist / 0.72) ** 2);
    const r1 = ac[lag]!;
    const r2 = lag * 2 <= maxEvalLag ? Math.max(0, ac[lag * 2]!) : Math.max(0, r1);
    const r3 = lag * 3 <= maxEvalLag ? Math.max(0, ac[lag * 3]!) : Math.max(0, r2);
    const comb = 0.62 * r1 + 0.26 * r2 + 0.12 * r3;
    const score = comb * prior;
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }

  // 抛物线插值精细化局部滞后（亚帧精度）
  let refinedLag = bestLag;
  if (bestLag > MIN_LAG_FRAMES && bestLag < Math.min(MAX_LAG_FRAMES, maxEvalLag)) {
    const yL = ac[bestLag - 1]!;
    const y0 = ac[bestLag]!;
    const yR = ac[bestLag + 1]!;
    const denom = yL - 2 * y0 + yR;
    if (Math.abs(denom) > 1e-6) {
      refinedLag = bestLag + clamp(0.5 * (yL - yR) / denom, -0.5, 0.5);
    }
  }

  // 检查包络脉冲锐度：纯平稳持续音即便有微弱周期也不应被误判为稳拍
  const onsetSlice = Array.from(onset.subarray(startFrame, endFrame));
  const p95 = quantile(onsetSlice, 0.95);
  const crest = p95 / Math.max(mean, 1e-4);
  const crestFactor = clamp((crest - 1.55) / 1.4, 0, 1);

  const peakAc = Math.max(0, ac[bestLag]!);
  const prominence = Math.max(0, peakAc - Math.max(0, bgMedian));
  const harmonicSupport = bestLag * 2 <= maxEvalLag ? Math.max(0, ac[bestLag * 2]!) : peakAc;
  const rawConf = (0.55 * peakAc + 0.30 * prominence + 0.15 * harmonicSupport) * (0.35 + 0.65 * crestFactor);
  const confidence = clamp(rawConf * 1.45, 0, 1);
  const bpm = (60 * FRAMES_PER_SEC) / refinedLag;
  return { centerFrame, lagFrames: refinedLag, bpm, confidence, active: true };
}

/** 局部自适应动态规划节拍追踪（支持稳拍与变速曲目）。 */
function trackBeatsAdaptive(
  onset: Float32Array,
  rmsDb: Float32Array,
  localPeriodFrames: Float64Array,
): { beatsFrames: number[]; gridAlignment: number } {
  const n = onset.length;
  if (n < MIN_LAG_FRAMES * 3) return { beatsFrames: [], gridAlignment: 0 };

  const dp = new Float64Array(n);
  const back = new Int32Array(n).fill(-1);
  const tightness = 6.2;

  for (let t = 0; t < n; t++) {
    const localP = clamp(localPeriodFrames[t]!, MIN_LAG_FRAMES, MAX_LAG_FRAMES);
    const minD = Math.max(Math.round(localP * 0.62), MIN_LAG_FRAMES - 2);
    const maxD = Math.min(Math.round(localP * 1.52), Math.ceil(MAX_LAG_FRAMES * 1.35));
    let bestPrev = -Infinity;
    let bestIdx = -1;
    const lo = Math.max(0, t - maxD);
    const hi = t - minD;
    for (let prev = lo; prev <= hi; prev++) {
      const dist = t - prev;
      const ratio = Math.log(dist / localP);
      const cand = dp[prev]! - tightness * ratio * ratio;
      if (cand > bestPrev) {
        bestPrev = cand;
        bestIdx = prev;
      }
    }
    const localEnergy = onset[t]!;
    if (bestIdx >= 0) {
      dp[t] = localEnergy + bestPrev;
      back[t] = bestIdx;
    } else {
      dp[t] = localEnergy;
    }
  }

  // 从尾部最后一个有效节拍窗口回溯
  const lastPeriod = Math.round(clamp(localPeriodFrames[n - 1]!, MIN_LAG_FRAMES, MAX_LAG_FRAMES));
  const tailStart = Math.max(0, n - lastPeriod * 2);
  let cursor = n - 1;
  let bestEnd = -Infinity;
  for (let t = tailStart; t < n; t++) {
    if (dp[t]! > bestEnd) {
      bestEnd = dp[t]!;
      cursor = t;
    }
  }

  const beats: number[] = [];
  while (cursor >= 0) {
    beats.push(cursor);
    cursor = back[cursor]!;
  }
  beats.reverse();

  // 评估追踪到的拍点在有声段落上的实际起始对齐度（排除静音片头/片尾）
  let activeBeats = 0;
  let alignedBeats = 0;
  for (const b of beats) {
    if (rmsDb[b]! < -52) continue;
    activeBeats++;
    let localPeak = 0;
    for (let k = Math.max(0, b - 2); k <= Math.min(n - 1, b + 2); k++) {
      if (onset[k]! > localPeak) localPeak = onset[k]!;
    }
    if (localPeak >= 0.32) alignedBeats++;
  }
  const gridAlignment = activeBeats >= 3 ? alignedBeats / activeBeats : 0;
  return { beatsFrames: beats, gridAlignment };
}

function chromaCosine(chroma: Float32Array, fA: number, fB: number): number {
  const offA = fA * 12;
  const offB = fB * 12;
  let dot = 0;
  let nA = 0;
  let nB = 0;
  for (let c = 0; c < 12; c++) {
    const a = chroma[offA + c]!;
    const b = chroma[offB + c]!;
    dot += a * b;
    nA += a * a;
    nB += b * b;
  }
  if (nA < 1e-10 || nB < 1e-10) return 0.5;
  return clamp(dot / Math.sqrt(nA * nB), 0, 1);
}

function meanChromaVector(chroma: Float32Array, startFrame: number, endFrame: number, totalFrames: number): Float64Array {
  const vec = new Float64Array(12);
  const lo = clamp(startFrame, 0, totalFrames - 1);
  const hi = clamp(endFrame, lo + 1, totalFrames);
  for (let f = lo; f < hi; f++) {
    const off = f * 12;
    for (let c = 0; c < 12; c++) vec[c] = vec[c]! + chroma[off + c]!;
  }
  let norm = 0;
  for (let c = 0; c < 12; c++) norm += vec[c]! * vec[c]!;
  norm = Math.sqrt(norm);
  if (norm > 1e-10) {
    for (let c = 0; c < 12; c++) vec[c] = vec[c]! / norm;
  }
  return vec;
}

function vecCosine(a: Float64Array, b: Float64Array): number {
  let dot = 0;
  let nA = 0;
  let nB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    nA += a[i]! * a[i]!;
    nB += b[i]! * b[i]!;
  }
  if (nA < 1e-10 || nB < 1e-10) return 0.5;
  return clamp(dot / Math.sqrt(nA * nB), 0, 1);
}

/** 联合低频重音与小节和声变化估算拍号（4/4 或 3/4）与强拍相位。 */
function estimateDownbeats(
  beatsFrames: readonly number[],
  onset: Float32Array,
  lowFlux: Float32Array,
  chroma: Float32Array,
  totalFrames: number,
): { meter: 3 | 4; phase: number; beatBarPhases: number[]; downbeatsMs: number[] } {
  if (beatsFrames.length < 4) {
    return {
      meter: 4,
      phase: 0,
      beatBarPhases: beatsFrames.map((_, i) => i % 4),
      downbeatsMs: beatsFrames.length ? [Math.round(beatsFrames[0]! * FRAME_MS)] : [],
    };
  }

  // 每个拍点的综合强拍特征：低频冲击 + 起始重音 + 前后和声变化
  const beatStrength = new Float64Array(beatsFrames.length);
  for (let i = 0; i < beatsFrames.length; i++) {
    const bf = beatsFrames[i]!;
    let maxLow = 0;
    let maxOnset = 0;
    for (let k = Math.max(0, bf - 2); k <= Math.min(totalFrames - 1, bf + 2); k++) {
      if (lowFlux[k]! > maxLow) maxLow = lowFlux[k]!;
      if (onset[k]! > maxOnset) maxOnset = onset[k]!;
    }
    const prevSpan = i > 0 ? Math.max(4, bf - beatsFrames[i - 1]!) : 16;
    const nextSpan = i + 1 < beatsFrames.length ? Math.max(4, beatsFrames[i + 1]! - bf) : prevSpan;
    const beforeC = meanChromaVector(chroma, bf - prevSpan, bf, totalFrames);
    const afterC = meanChromaVector(chroma, bf, bf + nextSpan, totalFrames);
    const harmonicChange = 1 - vecCosine(beforeC, afterC);
    beatStrength[i] = 0.45 * maxLow + 0.25 * maxOnset + 0.30 * harmonicChange * 2.2;
  }

  let bestMeter: 3 | 4 = 4;
  let bestPhase = 0;
  let bestContrast = -Infinity;
  for (const meter of [4, 3] as const) {
    const phaseMeans = new Float64Array(meter);
    const phaseCounts = new Int32Array(meter);
    for (let i = 0; i < beatsFrames.length; i++) {
      const p = i % meter;
      phaseMeans[p] = phaseMeans[p]! + beatStrength[i]!;
      phaseCounts[p] = phaseCounts[p]! + 1;
    }
    let avgAll = 0;
    for (let p = 0; p < meter; p++) {
      phaseMeans[p] = phaseCounts[p]! > 0 ? phaseMeans[p]! / phaseCounts[p]! : 0;
      avgAll += phaseMeans[p]!;
    }
    avgAll /= meter;
    for (let p = 0; p < meter; p++) {
      // 4/4 在同等对比度下略优先（常见商业主题曲拍号），3/4 须明显胜出才切换
      const bias = meter === 4 ? 1.0 : 0.89;
      const contrast = (phaseMeans[p]! - avgAll) * bias;
      if (contrast > bestContrast) {
        bestContrast = contrast;
        bestMeter = meter;
        bestPhase = p;
      }
    }
  }

  const beatBarPhases = beatsFrames.map((_, i) => (((i - bestPhase) % bestMeter) + bestMeter) % bestMeter);
  const downbeatsMs: number[] = [];
  for (let i = 0; i < beatsFrames.length; i++) {
    if (beatBarPhases[i] === 0) downbeatsMs.push(Math.round(beatsFrames[i]! * FRAME_MS));
  }
  return { meter: bestMeter, phase: bestPhase, beatBarPhases, downbeatsMs };
}

/** 计算多尺度色度+能量棋盘新奇度（乐句边界）与局部能量谷。 */
function computePhraseNoveltyAndValleys(
  chroma: Float32Array,
  rmsDb: Float32Array,
  frameCount: number,
): {
  phraseNovelty: Float32Array;
  phraseBoundariesMs: number[];
  energyValleysMs: number[];
  musicalEndMs: number;
} {
  const durationMs = Math.round(frameCount * FRAME_MS);
  const phraseNovelty = new Float32Array(frameCount);
  if (frameCount < 16) {
    return { phraseNovelty, phraseBoundariesMs: [], energyValleysMs: [], musicalEndMs: durationMs };
  }

  // 下采样 4x（~93ms/步）做自相似棋盘核，兼顾长乐句结构识别与 O(N) 低延迟
  const stride = 4;
  const dsLen = Math.ceil(frameCount / stride);
  const dsChroma = new Float64Array(dsLen * 12);
  const dsRms = new Float64Array(dsLen);
  for (let d = 0; d < dsLen; d++) {
    const s = d * stride;
    const e = Math.min(frameCount, s + stride);
    let sumR = 0;
    for (let f = s; f < e; f++) {
      sumR += rmsDb[f]!;
      const off = f * 12;
      for (let c = 0; c < 12; c++) dsChroma[d * 12 + c] = dsChroma[d * 12 + c]! + chroma[off + c]!;
    }
    dsRms[d] = sumR / Math.max(1, e - s);
    let norm = 0;
    for (let c = 0; c < 12; c++) norm += dsChroma[d * 12 + c]! ** 2;
    norm = Math.sqrt(norm);
    if (norm > 1e-10) {
      for (let c = 0; c < 12; c++) dsChroma[d * 12 + c] = dsChroma[d * 12 + c]! / norm;
    }
  }

  const dsSim = (a: number, b: number): number => {
    let dot = 0;
    const offA = a * 12;
    const offB = b * 12;
    for (let c = 0; c < 12; c++) dot += dsChroma[offA + c]! * dsChroma[offB + c]!;
    const rmsSim = Math.exp(-Math.abs(dsRms[a]! - dsRms[b]!) / 14);
    return 0.72 * clamp(dot, 0, 1) + 0.28 * rmsSim;
  };

  const kernelHalf = Math.min(28, Math.max(6, Math.floor(dsLen / 6))); // ~2.6s 半宽
  const dsNov = new Float64Array(dsLen);
  let maxNov = 0;
  for (let i = kernelHalf; i < dsLen - kernelHalf; i++) {
    // 使用块均值近似棋盘核（O(N*K) 极快且抗局部波动）
    let withinPast = 0;
    let withinFuture = 0;
    let cross = 0;
    let countW = 0;
    let countC = 0;
    const step = kernelHalf > 16 ? 2 : 1;
    for (let u = 1; u <= kernelHalf; u += step) {
      const w = Math.exp(-0.5 * (u / (kernelHalf * 0.6)) ** 2);
      withinPast += w * dsSim(i - u, i - Math.max(1, Math.floor(u / 2)));
      withinFuture += w * dsSim(i + u, i + Math.max(1, Math.floor(u / 2)));
      countW += w;
      cross += w * dsSim(i - u, i + u);
      countC += w;
    }
    const nov = Math.max(0, 0.5 * ((withinPast + withinFuture) / Math.max(countW, 1e-6)) - cross / Math.max(countC, 1e-6));
    dsNov[i] = nov;
    if (nov > maxNov) maxNov = nov;
  }

  if (maxNov > 1e-6) {
    for (let i = 0; i < dsLen; i++) dsNov[i] = dsNov[i]! / maxNov;
  }
  for (let f = 0; f < frameCount; f++) {
    phraseNovelty[f] = dsNov[Math.min(dsLen - 1, Math.floor(f / stride))]!;
  }

  // 拾取乐句边界局部极大值（最小间隔 2.0s）
  const phraseBoundariesMs: number[] = [];
  const minPhraseGapDs = Math.round(2.0 / (stride * FRAME_MS / 1000));
  let lastPicked = -minPhraseGapDs;
  for (let i = 2; i < dsLen - 2; i++) {
    const v = dsNov[i]!;
    if (v < 0.25) continue;
    if (v >= dsNov[i - 1]! && v >= dsNov[i + 1]! && v >= dsNov[i - 2]! && v >= dsNov[i + 2]!) {
      if (i - lastPicked >= minPhraseGapDs) {
        phraseBoundariesMs.push(Math.round(i * stride * FRAME_MS));
        lastPicked = i;
      }
    }
  }

  // 平滑 RMS 找能量谷（±1.2s 局部极小值）
  const smoothRms = new Float64Array(dsLen);
  const smoothRadius = 4; // ~0.37s
  for (let i = 0; i < dsLen; i++) {
    const lo = Math.max(0, i - smoothRadius);
    const hi = Math.min(dsLen - 1, i + smoothRadius);
    let s = 0;
    for (let j = lo; j <= hi; j++) s += dsRms[j]!;
    smoothRms[i] = s / (hi - lo + 1);
  }
  const valleyRadius = 12; // ~1.1s
  const energyValleysMs: number[] = [];
  let lastValley = -valleyRadius;
  for (let i = 3; i < dsLen - 3; i++) {
    const v = smoothRms[i]!;
    if (v < -72) continue; // 跳过纯死静音区
    let isMin = true;
    let surroundingMax = -90;
    for (let j = Math.max(0, i - valleyRadius); j <= Math.min(dsLen - 1, i + valleyRadius); j++) {
      if (smoothRms[j]! > surroundingMax) surroundingMax = smoothRms[j]!;
      if (j !== i && smoothRms[j]! < v) {
        isMin = false;
        break;
      }
    }
    if (isMin && surroundingMax - v >= 1.5 && i - lastValley >= Math.floor(valleyRadius * 0.8)) {
      energyValleysMs.push(Math.round(i * stride * FRAME_MS));
      lastValley = i;
    }
  }

  // 检测真实音乐片尾终点：仅剥离末尾超过 1.5s 的纯死静音（<-56dBFS），保留完整自然余韵与片尾
  const peakRms = quantile(Array.from(rmsDb), 0.98);
  const silentFloor = Math.min(-52, peakRms - 38);
  let lastAudibleFrame = frameCount - 1;
  while (lastAudibleFrame > 0 && rmsDb[lastAudibleFrame]! < silentFloor) {
    lastAudibleFrame--;
  }
  const naturalDecayEndMs = Math.min(durationMs, Math.round((lastAudibleFrame + 1) * FRAME_MS) + 650);
  const musicalEndMs = durationMs - naturalDecayEndMs > 1500 ? naturalDecayEndMs : durationMs;

  return { phraseNovelty, phraseBoundariesMs, energyValleysMs, musicalEndMs };
}

function finalizeAnalysis(
  acc: StreamingFeatureAccumulator,
  durationMsOverride?: number,
  coverageOverride?: { coverage: MusicAnalysisCoverage; tailVerified: boolean },
): MusicStructureAnalysis {
  const frameCount = acc.rmsDb.length;
  const decodedMs = Math.round(frameCount * FRAME_MS);
  const durationMs = durationMsOverride !== undefined && durationMsOverride > 0
    ? Math.round(durationMsOverride)
    : decodedMs;
  const defaultCoverage: MusicAnalysisCoverage = { mode: "full", startMs: 0, endMs: durationMs };
  const coverage = coverageOverride?.coverage ?? defaultCoverage;
  const tailVerified = coverageOverride?.tailVerified ?? true;
  const rmsDb = Float32Array.from(acc.rmsDb);
  const chroma = Float32Array.from(acc.chroma);
  const { onset, low } = buildOnsetEnvelope(acc.rawFlux, acc.rawLowFlux);

  // 分窗局部速度估算（每 10s 一窗，步长 4s）
  const winFrames = Math.min(frameCount, Math.max(MAX_LAG_FRAMES * 2 + 8, Math.round(10 * FRAMES_PER_SEC)));
  const hopFrames = Math.max(16, Math.round(4 * FRAMES_PER_SEC));
  const estimates: WindowTempoEstimate[] = [];
  if (frameCount >= MAX_LAG_FRAMES * 2 + 8) {
    for (let s = 0; s + winFrames <= frameCount; s += hopFrames) {
      estimates.push(estimateWindowTempo(onset, rmsDb, s, s + winFrames));
    }
    if (!estimates.length || estimates.at(-1)!.centerFrame + winFrames / 2 < frameCount - hopFrames / 2) {
      estimates.push(estimateWindowTempo(onset, rmsDb, Math.max(0, frameCount - winFrames), frameCount));
    }
  }

  const activeEstimates = estimates.filter(e => e.active);
  const confidentEstimates = activeEstimates.filter(e => e.confidence >= 0.28);

  // 逐帧插值局部拍长（供稳拍与变速 DP 节拍追踪使用）
  const localPeriodFrames = new Float64Array(frameCount);
  const fallbackLag = confidentEstimates.length
    ? quantile(confidentEstimates.map(e => e.lagFrames), 0.5)
    : Math.round(FRAMES_PER_SEC * 0.5);
  if (confidentEstimates.length === 0) {
    localPeriodFrames.fill(fallbackLag);
  } else if (confidentEstimates.length === 1) {
    localPeriodFrames.fill(confidentEstimates[0]!.lagFrames);
  } else {
    // 局部中值防单窗八度跳变，同时保留真实分段变速
    const smoothedLags = confidentEstimates.map((e, idx) => {
      const prev = confidentEstimates[Math.max(0, idx - 1)]!.lagFrames;
      const next = confidentEstimates[Math.min(confidentEstimates.length - 1, idx + 1)]!.lagFrames;
      const med = quantile([prev, e.lagFrames, next], 0.5);
      // 若当前窗与相邻窗相差接近 2x 或 0.5x，折叠到邻近八度
      if (Math.abs(e.lagFrames / med - 2) < 0.14) return e.lagFrames / 2;
      if (Math.abs(e.lagFrames / med - 0.5) < 0.09) return e.lagFrames * 2;
      return e.lagFrames;
    });
    for (let f = 0; f < frameCount; f++) {
      if (f <= confidentEstimates[0]!.centerFrame) {
        localPeriodFrames[f] = smoothedLags[0]!;
      } else if (f >= confidentEstimates.at(-1)!.centerFrame) {
        localPeriodFrames[f] = smoothedLags.at(-1)!;
      } else {
        let idx = 0;
        while (idx + 1 < confidentEstimates.length && confidentEstimates[idx + 1]!.centerFrame < f) idx++;
        const c0 = confidentEstimates[idx]!.centerFrame;
        const c1 = confidentEstimates[idx + 1]!.centerFrame;
        const alpha = c1 > c0 ? (f - c0) / (c1 - c0) : 0;
        localPeriodFrames[f] = smoothedLags[idx]! * (1 - alpha) + smoothedLags[idx + 1]! * alpha;
      }
    }
  }

  const localTempoCurve: LocalTempoPoint[] = confidentEstimates.map(e => ({
    timeMs: Math.round(e.centerFrame * FRAME_MS),
    bpm: Number(e.bpm.toFixed(2)),
    confidence: Number(e.confidence.toFixed(3)),
  }));

  const meanConf = activeEstimates.length
    ? activeEstimates.reduce((s, e) => s + e.confidence, 0) / activeEstimates.length
    : 0;
  const topConf = confidentEstimates.length
    ? quantile(confidentEstimates.map(e => e.confidence), 0.7)
    : 0;
  let beatConfidence = Number(clamp(0.55 * meanConf + 0.45 * topConf, 0, 1).toFixed(3));

  let rhythmMode: MusicRhythmMode = "non_steady";
  let estimatedBpm: number | null = null;
  let bpmRange: { min: number; max: number } | null = null;
  let beatsMs: number[] = [];
  let beatBarPhases: number[] = [];
  let downbeatsMs: number[] = [];
  let meter: 3 | 4 | null = null;

  if (confidentEstimates.length > 0 && beatConfidence >= 0.28) {
    const tracked = trackBeatsAdaptive(onset, rmsDb, localPeriodFrames);
    if (tracked.beatsFrames.length >= 4 && tracked.gridAlignment >= 0.24) {
      beatsMs = tracked.beatsFrames.map(f => Math.round(f * FRAME_MS));
      const barInfo = estimateDownbeats(tracked.beatsFrames, onset, low, chroma, frameCount);
      meter = barInfo.meter;
      beatBarPhases = barInfo.beatBarPhases;
      downbeatsMs = barInfo.downbeatsMs;

      // 用实际相邻拍间隔核算全局/局部 BPM 分布，避免单一窗口误判变速或稳拍
      const ibiBpms: number[] = [];
      for (let i = 1; i < beatsMs.length; i++) {
        const dt = beatsMs[i]! - beatsMs[i - 1]!;
        if (dt >= 280 && dt <= 1250) ibiBpms.push(60_000 / dt);
      }
      const refBpms = ibiBpms.length >= 4 ? ibiBpms : confidentEstimates.map(e => e.bpm);
      const medBpm = quantile(refBpms, 0.5);
      const p10 = quantile(refBpms, 0.1);
      const p90 = quantile(refBpms, 0.9);
      const spreadRatio = medBpm > 0 ? (p90 - p10) / medBpm : 0;
      const winSpreadRatio = confidentEstimates.length >= 2
        ? (quantile(confidentEstimates.map(e => e.bpm), 0.9) - quantile(confidentEstimates.map(e => e.bpm), 0.1))
          / Math.max(1, quantile(confidentEstimates.map(e => e.bpm), 0.5))
        : 0;
      estimatedBpm = Number(medBpm.toFixed(1));
      bpmRange = { min: Number(p10.toFixed(1)), max: Number(p90.toFixed(1)) };
      beatConfidence = Number(clamp(beatConfidence * 0.65 + tracked.gridAlignment * 0.35, 0, 1).toFixed(3));
      rhythmMode = Math.max(spreadRatio, winSpreadRatio) > 0.09 ? "tempo_varying" : "steady";
    } else {
      beatConfidence = Number((beatConfidence * 0.6).toFixed(3));
      rhythmMode = "non_steady";
    }
  }

  const { phraseNovelty, phraseBoundariesMs, energyValleysMs, musicalEndMs } =
    computePhraseNoveltyAndValleys(chroma, rmsDb, frameCount);

  return {
    durationMs,
    musicalEndMs: tailVerified ? musicalEndMs : Math.min(decodedMs, durationMs),
    coverage,
    tailVerified,
    sampleRate: ANALYSIS_SAMPLE_RATE,
    hopMs: FRAME_MS,
    frameCount,
    rhythmMode,
    estimatedBpm,
    bpmRange,
    beatConfidence,
    meter,
    beatsMs,
    beatBarPhases,
    downbeatsMs,
    phraseBoundariesMs,
    energyValleysMs,
    localTempoCurve,
    rmsDb,
    onsetStrength: onset,
    lowFlux: low,
    phraseNovelty,
    chroma,
  };
}

/** 直接对内存单声道 PCM 样本做音乐结构分析（用于单测或已解码音频）。 */
export function analyzeMusicPcm(
  samples: Float32Array,
  sampleRate = ANALYSIS_SAMPLE_RATE,
  durationMsOverride?: number,
): MusicStructureAnalysis {
  // 若采样率非 22050Hz，线性重采样到 22050Hz 保证频带映射一致
  let mono = samples;
  if (sampleRate !== ANALYSIS_SAMPLE_RATE && samples.length > 1) {
    const ratio = sampleRate / ANALYSIS_SAMPLE_RATE;
    const outLen = Math.max(1, Math.floor(samples.length / ratio));
    const resampled = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const lo = Math.floor(pos);
      const hi = Math.min(samples.length - 1, lo + 1);
      const frac = pos - lo;
      resampled[i] = samples[lo]! * (1 - frac) + samples[hi]! * frac;
    }
    mono = resampled;
  }

  const acc = createAccumulator();
  const frameBuf = new Float32Array(FFT_SIZE);
  for (let start = 0; start < mono.length; start += HOP_SIZE) {
    const remain = mono.length - start;
    if (remain < HOP_SIZE / 2 && acc.rmsDb.length > 0) break;
    frameBuf.fill(0);
    frameBuf.set(mono.subarray(start, Math.min(mono.length, start + FFT_SIZE)));
    pushStftFrame(acc, frameBuf);
  }
  const actualDurationMs = durationMsOverride ?? Math.round((samples.length / sampleRate) * 1000);
  return finalizeAnalysis(acc, actualDurationMs);
}

// —— 按已授权内容版本/digest 隔离的有界 LRU 分析缓存（绝不按易变路径缓存，严禁跨权复用） ——

const analysisCache = new Map<string, MusicStructureAnalysis>();
let analysisCacheHits = 0;
let analysisCacheMisses = 0;
let analysisCacheEvictions = 0;

export function clearMusicStructureCache(): void {
  analysisCache.clear();
  analysisCacheHits = 0;
  analysisCacheMisses = 0;
  analysisCacheEvictions = 0;
}

export function getMusicStructureCacheStats(): {
  size: number;
  maxEntries: number;
  hits: number;
  misses: number;
  evictions: number;
} {
  return {
    size: analysisCache.size,
    maxEntries: MAX_ANALYSIS_CACHE_ENTRIES,
    hits: analysisCacheHits,
    misses: analysisCacheMisses,
    evictions: analysisCacheEvictions,
  };
}

function buildCacheStorageKey(key: MusicAnalysisCacheKey, modeSig: string): string {
  return [
    key.ownerId,
    key.conversationId,
    key.workId ?? "",
    key.contentVersionKey ?? key.contentDigest,
    key.contentDigest,
    modeSig,
  ].join("\0");
}

function readCachedAnalysis(storageKey: string): MusicStructureAnalysis | undefined {
  const hit = analysisCache.get(storageKey);
  if (!hit) return undefined;
  // LRU 刷新：移到末尾
  analysisCache.delete(storageKey);
  analysisCache.set(storageKey, hit);
  analysisCacheHits++;
  return hit;
}

function writeCachedAnalysis(storageKey: string, value: MusicStructureAnalysis): void {
  if (analysisCache.has(storageKey)) {
    analysisCache.delete(storageKey);
  } else if (analysisCache.size >= MAX_ANALYSIS_CACHE_ENTRIES) {
    const oldest = analysisCache.keys().next().value;
    if (oldest !== undefined) {
      analysisCache.delete(oldest);
      analysisCacheEvictions++;
    }
  }
  analysisCache.set(storageKey, value);
}

/** 解码指定时间窗 [startMs, startMs + maxDurationMs] 到流式 STFT 累加器。 */
async function decodeSegmentToAccumulator(
  filePath: string,
  options: {
    ffmpegPath: string;
    startMs: number;
    maxDurationMs: number;
    signal?: AbortSignal;
  },
): Promise<{ acc: StreamingFeatureAccumulator; decodedSamples: number; decodedMs: number }> {
  const acc = createAccumulator();
  const decodedSamples = await runInMediaLane("ffmpeg", async () => {
    const execScope = createExecutionSignal(options.signal, ANALYSIS_TIMEOUT_MS);
    const inputSeekArgs = options.startMs > 0 ? ["-ss", (options.startMs / 1000).toFixed(3)] : [];
    const child = spawn(
      options.ffmpegPath,
      [
        "-nostdin",
        "-v", "error",
        ...LOCAL_AV_MEDIA_FORMATS,
        ...LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
        ...inputSeekArgs,
        "-i", filePath,
        "-vn",
        "-map", "0:a:0?",
        "-ac", "1",
        "-ar", String(ANALYSIS_SAMPLE_RATE),
        "-t", (options.maxDurationMs / 1000).toFixed(3),
        "-f", "f32le",
        "pipe:1",
      ],
      { signal: execScope.signal, stdio: ["ignore", "pipe", "pipe"] },
    );

    let stderrTail = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => {
      stderrTail = (stderrTail + chunk).slice(-1024);
    });

    const closed = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });

    const ring = new Float32Array(FFT_SIZE);
    let ringFilled = 0;
    let totalSamples = 0;
    let byteCarry: Buffer<ArrayBufferLike> = Buffer.alloc(0);

    const consumeFloats = (floats: Float32Array) => {
      let idx = 0;
      while (idx < floats.length) {
        const need = FFT_SIZE - ringFilled;
        const take = Math.min(need, floats.length - idx);
        ring.set(floats.subarray(idx, idx + take), ringFilled);
        ringFilled += take;
        idx += take;
        totalSamples += take;
        if (ringFilled === FFT_SIZE) {
          pushStftFrame(acc, ring);
          ring.copyWithin(0, HOP_SIZE, FFT_SIZE);
          ringFilled = FFT_SIZE - HOP_SIZE;
        }
      }
    };

    try {
      for await (const rawChunk of child.stdout) {
        const buf: Buffer<ArrayBufferLike> = byteCarry.length
          ? Buffer.concat([byteCarry, rawChunk as Buffer])
          : (rawChunk as Buffer);
        const usableBytes = buf.length - (buf.length % 4);
        if (usableBytes > 0) {
          const aligned = Buffer.allocUnsafe(usableBytes);
          buf.copy(aligned, 0, 0, usableBytes);
          const floats = new Float32Array(aligned.buffer, aligned.byteOffset, usableBytes / 4);
          consumeFloats(floats);
        }
        byteCarry = usableBytes < buf.length ? Buffer.from(buf.subarray(usableBytes)) : Buffer.alloc(0);
      }
      if (ringFilled >= HOP_SIZE / 2) {
        ring.fill(0, ringFilled);
        pushStftFrame(acc, ring);
      }
      const code = await closed;
      if (execScope.signal.aborted) {
        throw createAbortError(execScope.signal);
      }
      if (code !== 0) {
        throw new Error(`配乐结构解码失败（exit=${code ?? "null"}）：${stderrTail.trim() || "未知错误"}`);
      }
      return totalSamples;
    } finally {
      execScope.cleanup();
    }
  }, options.signal);

  const decodedMs = Math.round((decodedSamples / ANALYSIS_SAMPLE_RATE) * 1000);
  return { acc, decodedSamples, decodedMs };
}

function concatFloat32(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** 合并真实实测的片头与片尾双窗口分析，保留精确真实时间戳与覆盖区间元数据（不虚构中段）。 */
function mergeHeadTailAnalyses(
  head: MusicStructureAnalysis,
  tail: MusicStructureAnalysis,
  tailStartMs: number,
  totalDurationMs: number,
): MusicStructureAnalysis {
  const headEndMs = Math.min(tailStartMs, head.durationMs);
  const tailEndMs = Math.min(totalDurationMs, tailStartMs + tail.durationMs);
  const headCount = head.frameCount;
  const tailCount = tail.frameCount;

  const beatsMs = [
    ...head.beatsMs,
    ...tail.beatsMs.map(t => tailStartMs + t),
  ];
  const beatBarPhases = [
    ...head.beatBarPhases,
    ...tail.beatBarPhases,
  ];
  const downbeatsMs = [
    ...head.downbeatsMs,
    ...tail.downbeatsMs.map(t => tailStartMs + t),
  ];
  const phraseBoundariesMs = [
    ...head.phraseBoundariesMs,
    ...tail.phraseBoundariesMs.map(t => tailStartMs + t),
  ];
  const energyValleysMs = [
    ...head.energyValleysMs,
    ...tail.energyValleysMs.map(t => tailStartMs + t),
  ];
  const localTempoCurve: LocalTempoPoint[] = [
    ...head.localTempoCurve,
    ...tail.localTempoCurve.map(p => ({ ...p, timeMs: tailStartMs + p.timeMs })),
  ];

  // 合并节奏模式：头尾均无稳拍 -> non_steady；任一变速或头尾速度差 >9% -> tempo_varying；否则 steady
  let rhythmMode: MusicRhythmMode = "non_steady";
  let estimatedBpm: number | null = null;
  let bpmRange: { min: number; max: number } | null = null;
  const activeBpms = [head.estimatedBpm, tail.estimatedBpm].filter((v): v is number => v !== null);
  if (activeBpms.length > 0 && (head.rhythmMode !== "non_steady" || tail.rhythmMode !== "non_steady")) {
    const minBpm = Math.min(
      head.bpmRange?.min ?? head.estimatedBpm ?? Infinity,
      tail.bpmRange?.min ?? tail.estimatedBpm ?? Infinity,
    );
    const maxBpm = Math.max(
      head.bpmRange?.max ?? head.estimatedBpm ?? -Infinity,
      tail.bpmRange?.max ?? tail.estimatedBpm ?? -Infinity,
    );
    const medBpm = activeBpms.length === 2 ? 0.5 * (activeBpms[0]! + activeBpms[1]!) : activeBpms[0]!;
    estimatedBpm = Number(medBpm.toFixed(1));
    bpmRange = { min: Number(minBpm.toFixed(1)), max: Number(maxBpm.toFixed(1)) };
    const headTailDiff = head.estimatedBpm !== null && tail.estimatedBpm !== null
      ? Math.abs(head.estimatedBpm - tail.estimatedBpm) / Math.max(1, medBpm)
      : 0;
    const isVarying = head.rhythmMode === "tempo_varying" || tail.rhythmMode === "tempo_varying" || headTailDiff > 0.09;
    rhythmMode = isVarying ? "tempo_varying" : "steady";
  }

  const beatConfidence = Number((0.5 * (head.beatConfidence + tail.beatConfidence)).toFixed(3));
  const meter = head.meter ?? tail.meter;
  const musicalEndMs = Math.min(totalDurationMs, tailStartMs + tail.musicalEndMs);

  return {
    durationMs: totalDurationMs,
    musicalEndMs,
    coverage: {
      mode: "head_tail_segments",
      headEndMs,
      tailStartMs,
      tailEndMs,
      headFrameCount: headCount,
      tailFrameCount: tailCount,
      unmeasuredMiddleMs: Math.max(0, tailStartMs - headEndMs),
    },
    tailVerified: tailCount > 0 && tailEndMs >= totalDurationMs - 1500,
    sampleRate: ANALYSIS_SAMPLE_RATE,
    hopMs: FRAME_MS,
    frameCount: headCount + tailCount,
    rhythmMode,
    estimatedBpm,
    bpmRange,
    beatConfidence,
    meter,
    beatsMs,
    beatBarPhases,
    downbeatsMs,
    phraseBoundariesMs,
    energyValleysMs,
    localTempoCurve,
    rmsDb: concatFloat32(head.rmsDb, tail.rmsDb),
    onsetStrength: concatFloat32(head.onsetStrength, tail.onsetStrength),
    lowFlux: concatFloat32(head.lowFlux, tail.lowFlux),
    phraseNovelty: concatFloat32(head.phraseNovelty, tail.phraseNovelty),
    chroma: concatFloat32(head.chroma, tail.chroma),
  };
}

export interface AnalyzeMusicStructureOptions {
  ffmpegPath?: string;
  signal?: AbortSignal;
  /** 已探测的真实整曲时长（ms）；长曲时据此决定分段实测首尾窗口或如实标记未核尾段。 */
  durationMs?: number;
  /** 期望成片配乐目标时长（ms），用于为长曲计算足够覆盖缩编候选区的首尾窗口宽度。 */
  targetDurationMs?: number;
  /** 单遍全曲分析上限（ms，默认 6 分钟）；超出后改走首尾双段实测。 */
  maxFullAnalyzeMs?: number;
  /** 分段模式下每段（片头/片尾）读取窗口时长（ms，仅用于边界控制与单测）。 */
  segmentWindowMs?: number;
  /** 经归属与摘要核验后的缓存键；未传时绝不按易变路径缓存。 */
  cacheKey?: MusicAnalysisCacheKey;
}

/**
 * 纯本机流式解码音频文件并分析节拍/强拍/乐句/色度/能量谷：
 * - 普通曲目（<= maxFullAnalyzeMs）：全曲单遍流式分析；
 * - 长曲（maxFullAnalyzeMs < durationMs <= MAX_WINDOW_SOURCE_MS）：分段实测真实片头与真实片尾窗口，绝不截断后假冒核过尾段；
 * - 超出 20 分钟来源定位上限或未知总长触及截断上限：如实标记 tailVerified=false 与 partial_head_only，供上游保守留原并提示。
 */
export async function analyzeMusicStructure(
  filePath: string,
  options: AnalyzeMusicStructureOptions = {},
): Promise<MusicStructureAnalysis> {
  const {
    ffmpegPath = "ffmpeg",
    signal,
    durationMs,
    targetDurationMs,
    maxFullAnalyzeMs = DEFAULT_FULL_ANALYZE_LIMIT_MS,
    segmentWindowMs,
    cacheKey,
  } = options;

  const desiredSegWindowMs = segmentWindowMs !== undefined
    ? Math.max(4000, Math.round(segmentWindowMs))
    : clamp(Math.max((targetDurationMs ?? 60_000) + 30_000, DEFAULT_SEGMENT_MIN_MS), DEFAULT_SEGMENT_MIN_MS, DEFAULT_SEGMENT_MAX_MS);

  const storageKey = cacheKey
    ? buildCacheStorageKey(
        cacheKey,
        `${durationMs ?? "auto"}:${maxFullAnalyzeMs}:${durationMs !== undefined && durationMs > maxFullAnalyzeMs ? desiredSegWindowMs : "full"}`,
      )
    : null;

  if (storageKey) {
    const cached = readCachedAnalysis(storageKey);
    if (cached) return cached;
    analysisCacheMisses++;
  }

  let result: MusicStructureAnalysis;

  if (durationMs !== undefined && durationMs > maxFullAnalyzeMs) {
    if (durationMs > MAX_WINDOW_SOURCE_MS) {
      // 超出 20 分钟窗口来源定位上限：仅做有界片头采样，如实声明未核尾段，避免数小时解码或虚假片尾判定
      const headBudgetMs = Math.min(maxFullAnalyzeMs, desiredSegWindowMs);
      const headDecoded = await decodeSegmentToAccumulator(filePath, {
        ffmpegPath,
        startMs: 0,
        maxDurationMs: headBudgetMs,
        ...(signal ? { signal } : {}),
      });
      result = finalizeAnalysis(headDecoded.acc, durationMs, {
        coverage: {
          mode: "partial_head_only",
          headEndMs: headDecoded.decodedMs,
          unmeasuredTailMs: Math.max(0, durationMs - headDecoded.decodedMs),
        },
        tailVerified: false,
      });
    } else {
      // 常规长曲（maxFullAnalyzeMs < durationMs <= 20min）：分段实测真实片头与真实片尾窗口
      const halfDur = Math.floor(durationMs / 2);
      const headSpanMs = Math.min(desiredSegWindowMs, halfDur);
      const tailSpanMs = Math.min(desiredSegWindowMs, durationMs - headSpanMs);
      const tailStartMs = Math.max(headSpanMs, durationMs - tailSpanMs);
      const headDecoded = await decodeSegmentToAccumulator(filePath, {
        ffmpegPath,
        startMs: 0,
        maxDurationMs: headSpanMs,
        ...(signal ? { signal } : {}),
      });
      const tailDecoded = await decodeSegmentToAccumulator(filePath, {
        ffmpegPath,
        startMs: tailStartMs,
        maxDurationMs: tailSpanMs + 2000,
        ...(signal ? { signal } : {}),
      });
      const headAnalysis = finalizeAnalysis(headDecoded.acc, headDecoded.decodedMs, {
        coverage: { mode: "full", startMs: 0, endMs: headDecoded.decodedMs },
        tailVerified: true,
      });
      const tailAnalysis = finalizeAnalysis(tailDecoded.acc, tailDecoded.decodedMs, {
        coverage: { mode: "full", startMs: 0, endMs: tailDecoded.decodedMs },
        tailVerified: true,
      });
      result = mergeHeadTailAnalyses(headAnalysis, tailAnalysis, tailStartMs, durationMs);
    }
  } else {
    // 常规单遍流式解码：多留 5s 余量以准确区分「刚好解完」与「被上限截断」
    const decodeCapMs = maxFullAnalyzeMs + 5000;
    const decoded = await decodeSegmentToAccumulator(filePath, {
      ffmpegPath,
      startMs: 0,
      maxDurationMs: decodeCapMs,
      ...(signal ? { signal } : {}),
    });
    const hitCapWithoutKnownEnd = durationMs === undefined && decoded.decodedMs >= maxFullAnalyzeMs + 4000;
    const shorterThanDeclared = durationMs !== undefined && decoded.decodedMs < durationMs - 1500;
    if (hitCapWithoutKnownEnd || shorterThanDeclared) {
      const reportedDur = durationMs ?? decoded.decodedMs;
      result = finalizeAnalysis(decoded.acc, reportedDur, {
        coverage: {
          mode: "partial_head_only",
          headEndMs: decoded.decodedMs,
          unmeasuredTailMs: Math.max(1, reportedDur - decoded.decodedMs),
        },
        tailVerified: false,
      });
    } else {
      const measuredMs = durationMs ?? decoded.decodedMs;
      result = finalizeAnalysis(decoded.acc, measuredMs, {
        coverage: { mode: "full", startMs: 0, endMs: measuredMs },
        tailVerified: true,
      });
    }
  }

  if (storageKey) writeCachedAnalysis(storageKey, result);
  return result;
}

// —— 编剪规划辅助函数（严格按实测覆盖区间定位帧，严禁把未测后段钳制到前段末尾） ——

/** 将真实曲目毫秒位置映射到已实测帧索引；落在未解码区间时返回 null，绝不静默钳制。 */
export function resolveFrameForMs(ms: number, analysis: MusicStructureAnalysis): number | null {
  if (analysis.frameCount <= 0 || ms < 0) return null;
  const cov = analysis.coverage;
  if (cov.mode === "full") {
    if (ms > cov.endMs + analysis.hopMs) return null;
    return clamp(Math.round(ms / analysis.hopMs), 0, analysis.frameCount - 1);
  }
  if (cov.mode === "partial_head_only") {
    if (ms > cov.headEndMs + analysis.hopMs) return null;
    return clamp(Math.round(ms / analysis.hopMs), 0, analysis.frameCount - 1);
  }
  // head_tail_segments：仅片头 [0, headEndMs] 与片尾 [tailStartMs, tailEndMs] 有效
  if (ms <= cov.headEndMs + analysis.hopMs) {
    if (cov.headFrameCount <= 0) return null;
    return clamp(Math.round(ms / analysis.hopMs), 0, cov.headFrameCount - 1);
  }
  if (ms >= cov.tailStartMs - analysis.hopMs && ms <= cov.tailEndMs + analysis.hopMs) {
    if (cov.tailFrameCount <= 0) return null;
    const localIdx = clamp(Math.round((ms - cov.tailStartMs) / analysis.hopMs), 0, cov.tailFrameCount - 1);
    return cov.headFrameCount + localIdx;
  }
  return null;
}

export function isRangeMeasured(startMs: number, endMs: number, analysis: MusicStructureAnalysis): boolean {
  if (endMs < startMs || startMs < 0) return false;
  const cov = analysis.coverage;
  if (cov.mode === "full") return endMs <= cov.endMs + analysis.hopMs;
  if (cov.mode === "partial_head_only") return endMs <= cov.headEndMs + analysis.hopMs;
  const inHead = endMs <= cov.headEndMs + analysis.hopMs;
  const inTail = startMs >= cov.tailStartMs - analysis.hopMs && endMs <= cov.tailEndMs + analysis.hopMs;
  return inHead || inTail;
}

function msToFrame(ms: number, analysis: MusicStructureAnalysis): number {
  const resolved = resolveFrameForMs(ms, analysis);
  if (resolved === null) {
    throw new Error(`配乐时间戳 ${Math.round(ms)}ms 位于未实测区间，禁止伪造尾段或中段帧数据。`);
  }
  return resolved;
}

function localBeatIntervalMs(analysis: MusicStructureAnalysis, timeMs: number): number {
  const { beatsMs, estimatedBpm } = analysis;
  if (beatsMs.length >= 2) {
    // 二分查找 timeMs 附近相邻拍距
    let lo = 0;
    let hi = beatsMs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (beatsMs[mid]! < timeMs) lo = mid + 1;
      else hi = mid;
    }
    const idx = clamp(lo, 1, beatsMs.length - 1);
    const dt = beatsMs[idx]! - beatsMs[idx - 1]!;
    if (dt >= 280 && dt <= 1250) return dt;
  }
  return estimatedBpm ? 60_000 / estimatedBpm : 600;
}

function nearestBeatInfo(analysis: MusicStructureAnalysis, timeMs: number): {
  index: number;
  beatMs: number;
  distanceMs: number;
  barPhase: number;
  localBeatMs: number;
} | null {
  const { beatsMs, beatBarPhases } = analysis;
  if (!beatsMs.length) return null;
  let lo = 0;
  let hi = beatsMs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (beatsMs[mid]! < timeMs) lo = mid + 1;
    else hi = mid;
  }
  let bestIdx = lo;
  if (lo > 0 && Math.abs(beatsMs[lo - 1]! - timeMs) < Math.abs(beatsMs[lo]! - timeMs)) {
    bestIdx = lo - 1;
  }
  const beatMs = beatsMs[bestIdx]!;
  return {
    index: bestIdx,
    beatMs,
    distanceMs: Math.abs(beatMs - timeMs),
    barPhase: beatBarPhases[bestIdx] ?? 0,
    localBeatMs: localBeatIntervalMs(analysis, beatMs),
  };
}

function meanChromaSimilarityOverCrossfade(
  analysis: MusicStructureAnalysis,
  startAMs: number,
  startBMs: number,
  crossfadeMs: number,
): number {
  const steps = Math.max(4, Math.min(24, Math.round(crossfadeMs / 60)));
  let sum = 0;
  for (let s = 0; s < steps; s++) {
    const offset = (s + 0.5) * (crossfadeMs / steps);
    const fA = msToFrame(startAMs + offset, analysis);
    const fB = msToFrame(startBMs + offset, analysis);
    sum += chromaCosine(analysis.chroma, fA, fB);
  }
  return sum / steps;
}

function rangeMeanRmsDb(analysis: MusicStructureAnalysis, startMs: number, endMs: number): number {
  // 将区间裁剪到各自所属实测覆盖窗口，避免跨越 head_tail_segments 中间未测空洞
  let s = Math.max(0, startMs);
  let e = Math.max(s, endMs);
  const cov = analysis.coverage;
  if (cov.mode === "head_tail_segments") {
    if (s <= cov.headEndMs) {
      e = Math.min(e, cov.headEndMs);
    } else if (e >= cov.tailStartMs) {
      s = Math.max(s, cov.tailStartMs);
      e = Math.min(e, cov.tailEndMs);
    }
  } else if (cov.mode === "partial_head_only") {
    e = Math.min(e, cov.headEndMs);
  }
  const lo = msToFrame(s, analysis);
  const hi = Math.max(lo, msToFrame(e, analysis));
  let power = 0;
  const count = hi - lo + 1;
  for (let f = lo; f <= hi; f++) power += 10 ** (analysis.rmsDb[f]! / 10);
  return Math.max(-90, 10 * Math.log10(Math.max(power / Math.max(1, count), 1e-9)));
}

function localMeanRmsDb(analysis: MusicStructureAnalysis, centerMs: number, halfSpanMs = 350): number {
  return rangeMeanRmsDb(analysis, centerMs - halfSpanMs, centerMs + halfSpanMs);
}

function localEnergyValleyScore(analysis: MusicStructureAnalysis, timeMs: number): number {
  const center = localMeanRmsDb(analysis, timeMs, 200);
  const wider = localMeanRmsDb(analysis, timeMs, 1400);
  // 中心能量低于周边 1.5–8 dB 说明处于乐句呼吸/能量谷
  const dip = wider - center;
  return clamp((dip + 1.0) / 7.0, 0, 1);
}

function localPhraseNoveltyScore(analysis: MusicStructureAnalysis, timeMs: number): number {
  const cov = analysis.coverage;
  let loMs = Math.max(0, timeMs - 300);
  let hiMs = timeMs + 300;
  if (cov.mode === "head_tail_segments") {
    if (timeMs <= cov.headEndMs) hiMs = Math.min(hiMs, cov.headEndMs);
    else {
      loMs = Math.max(loMs, cov.tailStartMs);
      hiMs = Math.min(hiMs, cov.tailEndMs);
    }
  } else if (cov.mode === "partial_head_only") {
    hiMs = Math.min(hiMs, cov.headEndMs);
  } else {
    hiMs = Math.min(hiMs, cov.endMs);
  }
  const lo = msToFrame(loMs, analysis);
  const hi = Math.max(lo, msToFrame(hiMs, analysis));
  let best = 0;
  for (let f = lo; f <= hi; f++) {
    if (analysis.phraseNovelty[f]! > best) best = analysis.phraseNovelty[f]!;
  }
  return best;
}

function localTransientPenalty(analysis: MusicStructureAnalysis, timeMs: number): number {
  const cov = analysis.coverage;
  let loMs = Math.max(0, timeMs - 80);
  let hiMs = timeMs + 80;
  if (cov.mode === "head_tail_segments") {
    if (timeMs <= cov.headEndMs) hiMs = Math.min(hiMs, cov.headEndMs);
    else {
      loMs = Math.max(loMs, cov.tailStartMs);
      hiMs = Math.min(hiMs, cov.tailEndMs);
    }
  } else if (cov.mode === "partial_head_only") {
    hiMs = Math.min(hiMs, cov.headEndMs);
  } else {
    hiMs = Math.min(hiMs, cov.endMs);
  }
  const lo = msToFrame(loMs, analysis);
  const hi = Math.max(lo, msToFrame(hiMs, analysis));
  let peak = 0;
  for (let f = lo; f <= hi; f++) {
    if (analysis.onsetStrength[f]! > peak) peak = analysis.onsetStrength[f]!;
  }
  return clamp(peak / 2.0, 0, 1);
}

function chooseCrossfadeMs(
  analysis: MusicStructureAnalysis,
  atMs: number,
  maxAllowedMs: number,
  removedMs: number,
): number {
  let base: number;
  if (analysis.rhythmMode === "non_steady") {
    base = clamp(Math.round(maxAllowedMs * 0.65), 650, 1800);
  } else {
    const beatMs = localBeatIntervalMs(analysis, atMs);
    // 短拍（快歌）用 2 拍，长拍（慢歌）用 1 拍，避免交叉段过短生硬或过长糊掉和声
    const beats = beatMs <= 560 ? 2 : 1;
    base = clamp(Math.round(beatMs * beats), 350, 2100);
  }
  // 交叉淡化长度不超过删去中段时长（防止同段重叠产生梳状滤波回声），同时保持 >= 220ms 顺滑度
  const capByRemoved = removedMs >= 320 ? Math.min(base, removedMs) : Math.max(180, Math.floor(removedMs * 0.85));
  return Math.max(180, Math.min(maxAllowedMs, capByRemoved));
}

interface SeamScoreDetail {
  score: number;
  tA: number;
  tB: number;
  crossfadeMs: number;
  chromaSimilarity: number;
  rmsDeltaDb: number;
  beatAligned: boolean;
  beatResidualMs: number | null;
  downbeatMatched: boolean;
  localBpmBefore: number | null;
  localBpmAfter: number | null;
}

function evaluateSeamPair(
  analysis: MusicStructureAnalysis,
  tA: number,
  tB: number,
  crossfadeMs: number,
  targetDurationMs: number,
): SeamScoreDetail {
  const chromaSim = meanChromaSimilarityOverCrossfade(analysis, tA, tB, crossfadeMs);
  const preRms = rangeMeanRmsDb(analysis, Math.max(0, tA - 750), tA);
  const postRms = rangeMeanRmsDb(analysis, tB + crossfadeMs, Math.min(analysis.durationMs, tB + crossfadeMs + 750));
  const overlapRmsA = rangeMeanRmsDb(analysis, tA, tA + crossfadeMs);
  const overlapRmsB = rangeMeanRmsDb(analysis, tB, tB + crossfadeMs);
  const boundaryDeltaDb = Math.abs(postRms - preRms);
  const overlapDeltaDb = Math.abs(overlapRmsA - overlapRmsB);
  const rmsDeltaDb = Math.max(boundaryDeltaDb, overlapDeltaDb);
  const rmsContinuity = 0.65 * Math.exp(-boundaryDeltaDb / 6.0) + 0.35 * Math.exp(-overlapDeltaDb / 7.0);
  const valleyScore = 0.5 * (localEnergyValleyScore(analysis, tA) + localEnergyValleyScore(analysis, tB));
  const phraseScore = 0.5 * (localPhraseNoveltyScore(analysis, tA) + localPhraseNoveltyScore(analysis, tB));

  // 首尾比例温和偏好：保护有辨识度的前奏与片尾（约 35%–68% 切出）
  const headRatio = tA / Math.max(1, targetDurationMs);
  const balanceScore = Math.exp(-0.5 * ((headRatio - 0.52) / 0.24) ** 2);

  if (analysis.rhythmMode === "non_steady") {
    const transientPenalty = 0.5 * (localTransientPenalty(analysis, tA) + localTransientPenalty(analysis, tB));
    const score =
      0.34 * chromaSim
      + 0.24 * rmsContinuity
      + 0.20 * valleyScore
      + 0.12 * phraseScore
      + 0.10 * balanceScore
      - 0.10 * transientPenalty;
    return {
      score,
      tA,
      tB,
      crossfadeMs,
      chromaSimilarity: Number(chromaSim.toFixed(3)),
      rmsDeltaDb: Number(rmsDeltaDb.toFixed(2)),
      beatAligned: false,
      beatResidualMs: null,
      downbeatMatched: false,
      localBpmBefore: null,
      localBpmAfter: null,
    };
  }

  const bA = nearestBeatInfo(analysis, tA);
  const bB = nearestBeatInfo(analysis, tB);
  const beatMsA = bA?.localBeatMs ?? 600;
  const beatMsB = bB?.localBeatMs ?? 600;
  const bpmA = 60_000 / beatMsA;
  const bpmB = 60_000 / beatMsB;

  const normDistA = bA ? bA.distanceMs / beatMsA : 0.5;
  const normDistB = bB ? bB.distanceMs / beatMsB : 0.5;
  const alignA = Math.exp(-0.5 * (normDistA / 0.11) ** 2);
  const alignB = Math.exp(-0.5 * (normDistB / 0.11) ** 2);
  const beatResidualMs = bA && bB ? Math.round(bA.distanceMs + bB.distanceMs) : null;
  const beatAligned = Boolean(bA && bB && bA.distanceMs <= Math.min(70, beatMsA * 0.15) && bB.distanceMs <= Math.min(70, beatMsB * 0.15));

  let phaseScore = 0.2;
  let downbeatMatched = false;
  if (beatAligned && bA && bB) {
    if (bA.barPhase === 0 && bB.barPhase === 0) {
      phaseScore = 1.0;
      downbeatMatched = true;
    } else if (bA.barPhase === bB.barPhase) {
      phaseScore = 0.78;
    } else {
      phaseScore = 0.48;
    }
  }
  const tempoCompat = Math.exp(-Math.abs(bpmA - bpmB) / 18);

  const score =
    0.26 * (0.5 * alignA + 0.5 * alignB)
    + 0.14 * phaseScore
    + 0.08 * tempoCompat
    + 0.24 * chromaSim
    + 0.14 * rmsContinuity
    + 0.08 * (0.55 * phraseScore + 0.45 * valleyScore)
    + 0.06 * balanceScore;

  return {
    score,
    tA,
    tB,
    crossfadeMs,
    chromaSimilarity: Number(chromaSim.toFixed(3)),
    rmsDeltaDb: Number(rmsDeltaDb.toFixed(2)),
    beatAligned,
    beatResidualMs,
    downbeatMatched,
    localBpmBefore: Number(bpmA.toFixed(1)),
    localBpmAfter: Number(bpmB.toFixed(1)),
  };
}

/**
 * 根据结构分析结果生成保首尾、从中间乐句缩编的配乐窗口方案。
 * - 不延长短曲、不擅自循环、不改写已有窗口或非零用户选区；
 * - 优先单接缝（头+尾），超长高压缩且单接缝不佳时评估双接缝（头+中+尾）。
 */
export function planMusicArrangement(
  analysis: MusicStructureAnalysis,
  request: MusicArrangementRequest,
): MusicArrangementPlan {
  const sourceStartMs = request.sourceStartMs ?? 0;
  const fullDurationMs = Math.min(analysis.durationMs, request.sourceDurationMs ?? analysis.durationMs);
  const targetDurationMs = Math.round(request.targetDurationMs);
  const timelineStartMs = Math.round(request.timelineStartMs);

  const unchanged = (reason: string, warnings: string[] = []): MusicArrangementPlan => ({
    strategy: "unchanged",
    changed: false,
    rhythmMode: analysis.rhythmMode,
    estimatedBpm: analysis.estimatedBpm,
    beatConfidence: analysis.beatConfidence,
    sourceDurationMs: fullDurationMs,
    playDurationMs: Math.min(fullDurationMs, targetDurationMs),
    targetDurationMs,
    preservedHeadMs: Math.min(fullDurationMs, targetDurationMs),
    preservedTailMs: 0,
    removedMs: 0,
    seams: [],
    warnings,
    reason,
  });

  if (request.existingWindows?.length) {
    return unchanged("配乐已有显式分段窗口，保持原编排不变。");
  }
  if (request.repeat) {
    return unchanged("用户已启用音乐循环，不改写循环方案。");
  }
  if (sourceStartMs > 0) {
    return unchanged("用户已指定非零起播位置，保留精确选区不做中段缩编。");
  }
  if (fullDurationMs <= targetDurationMs + 250) {
    return unchanged("配乐不超过成片目标时长，保留原曲且不擅自延长旋律。");
  }
  if (fullDurationMs > MAX_WINDOW_SOURCE_MS) {
    return unchanged("配乐超过 20 分钟安全窗口定位上限，已保留原起播选区且未强行跨长时轴拼接片尾。", [
      "配乐总长超过 20 分钟安全定位上限，已保留原选区未做跨时轴片尾缩编。",
    ]);
  }
  if (!analysis.tailVerified) {
    return unchanged("长曲尾段未完成实测，无法核验片尾结构，已保留原选区不做中段缩编。", [
      "配乐尾段未完成真实解码核验，已保守保留原选区未做中段缩编。",
    ]);
  }
  if (targetDurationMs < 2400) {
    return unchanged("配乐目标时长过短（<2.4s），不执行中段缩编以免接缝生硬。", [
      "成片配乐目标时长短于 2.4 秒，未进行中段缩编。",
    ]);
  }

  const minHeadMs = Math.max(1000, Math.round(targetDurationMs * 0.25));
  const minTailMs = Math.max(1000, Math.round(targetDurationMs * 0.22));
  const maxHeadMs = Math.max(minHeadMs, targetDurationMs - minTailMs);
  const maxXfade = Math.max(200, Math.min(2200, Math.floor(Math.min(minHeadMs, minTailMs) * 0.7), Math.floor(targetDurationMs * 0.18)));

  // 计算允许使用的片尾余量：仅利用真实静音/极低余韵尾段，绝不截断有声片尾旋律
  const tailSlackFloor = Math.min(fullDurationMs, Math.max(analysis.musicalEndMs, targetDurationMs + 250));
  const candidateOutroEnds = new Set<number>([fullDurationMs]);
  if (tailSlackFloor < fullDurationMs) {
    candidateOutroEnds.add(tailSlackFloor);
  }

  // 若曲目存在静默尾余量，扫描强拍对 (headDownbeat, tailDownbeat) 将 outroEndMs 对齐到完整小节差
  if (analysis.rhythmMode !== "non_steady" && tailSlackFloor < fullDurationMs) {
    const minRemoved = tailSlackFloor - targetDurationMs;
    const maxRemoved = fullDurationMs - targetDurationMs;
    const anchors = analysis.downbeatsMs.length >= 2 ? analysis.downbeatsMs : analysis.beatsMs;
    for (const h of anchors) {
      if (h < minHeadMs || h > maxHeadMs) continue;
      for (const t of anchors) {
        const diff = t - h;
        if (diff >= minRemoved && diff <= maxRemoved) {
          candidateOutroEnds.add(targetDurationMs + diff);
        }
      }
    }
  }

  // 1) 单接缝搜索（头窗 + 尾窗，天然保首尾）
  let bestSingle: { detail: SeamScoreDetail; outroEndMs: number } | null = null;
  const outroList = [...candidateOutroEnds].slice(0, 32);

  for (const outroEndMs of outroList) {
    const removedMs = outroEndMs - targetDurationMs;
    if (removedMs < 200) continue;

    const candidateTAs = new Set<number>();
    if (analysis.rhythmMode !== "non_steady") {
      for (const b of analysis.beatsMs) {
        if (b >= minHeadMs && b <= maxHeadMs) candidateTAs.add(b);
        const mappedHead = b - removedMs;
        if (mappedHead >= minHeadMs && mappedHead <= maxHeadMs) candidateTAs.add(mappedHead);
      }
    }
    for (const p of analysis.phraseBoundariesMs) {
      if (p >= minHeadMs && p <= maxHeadMs) candidateTAs.add(p);
      const mapped = p - removedMs;
      if (mapped >= minHeadMs && mapped <= maxHeadMs) candidateTAs.add(mapped);
    }
    for (const v of analysis.energyValleysMs) {
      if (v >= minHeadMs && v <= maxHeadMs) candidateTAs.add(v);
      const mapped = v - removedMs;
      if (mapped >= minHeadMs && mapped <= maxHeadMs) candidateTAs.add(mapped);
    }
    // 兜底均匀网格确保任意长度/无稳拍/无显著谷值曲目均能找到最优候选
    const gridStep = analysis.rhythmMode === "non_steady" ? 120 : 250;
    for (let t = minHeadMs; t <= maxHeadMs; t += gridStep) {
      candidateTAs.add(t);
    }

    for (const rawTA of candidateTAs) {
      const tA = Math.round(rawTA);
      const tB = tA + removedMs;
      const xfade = chooseCrossfadeMs(analysis, tA, maxXfade, removedMs);
      if (tA < 400 || tA + xfade > targetDurationMs - 400) continue;
      if (tA + xfade > outroEndMs || tB < 0 || outroEndMs - tB <= xfade + 300) continue;
      // 严禁在未实测区间构造接缝（确保首段切出与尾段切入全部基于真实解码帧）
      if (!isRangeMeasured(0, tA + xfade, analysis) || !isRangeMeasured(tB, outroEndMs, analysis)) continue;

      const detail = evaluateSeamPair(analysis, tA, tB, xfade, targetDurationMs);
      // 保留完整片尾轻微加分（避免非必要修剪尾静音）
      const outroBonus = outroEndMs === fullDurationMs ? 0.015 : 0;
      const effectiveScore = detail.score + outroBonus;
      if (!bestSingle || effectiveScore > bestSingle.detail.score + (bestSingle.outroEndMs === fullDurationMs ? 0.015 : 0)) {
        bestSingle = { detail, outroEndMs };
      }
    }
  }

  // 2) 当曲目显著长于成片且单接缝匹配度一般时，尝试双接缝（头 + 中段主旋律 + 尾）对比
  let bestDouble: {
    score: number;
    outroEndMs: number;
    seam1: SeamScoreDetail;
    seam2: SeamScoreDetail;
    windows: [MusicWindow, MusicWindow, MusicWindow];
  } | null = null;

  const shouldTryDouble =
    analysis.coverage.mode === "full"
    && targetDurationMs >= 16_000
    && fullDurationMs >= targetDurationMs * 1.45
    && (!bestSingle || bestSingle.detail.chromaSimilarity < 0.72 || (analysis.rhythmMode !== "non_steady" && !bestSingle.detail.beatAligned));

  if (shouldTryDouble) {
    const outroEndMs = fullDurationMs;
    const totalRemoved = outroEndMs - targetDurationMs;
    const minBlockMs = Math.max(3500, Math.round(targetDurationMs * 0.22));
    const t1Min = minBlockMs;
    const t1Max = Math.round(targetDurationMs * 0.42);
    const t2Min = Math.round(targetDurationMs * 0.58);
    const t2Max = targetDurationMs - minBlockMs;
    if (t1Max > t1Min && t2Max > t2Min) {
      const anchors = analysis.rhythmMode !== "non_steady" && analysis.downbeatsMs.length >= 6
        ? analysis.downbeatsMs
        : analysis.energyValleysMs.length >= 4
          ? analysis.energyValleysMs
          : [];
      const pickPool = (lo: number, hi: number): number[] => {
        const set = new Set<number>();
        for (const a of anchors) if (a >= lo && a <= hi) set.add(Math.round(a));
        const step = Math.max(400, Math.round((hi - lo) / 8));
        for (let x = lo; x <= hi; x += step) set.add(Math.round(x));
        return [...set].slice(0, 14);
      };
      const pool1 = pickPool(t1Min, t1Max);
      const pool2 = pickPool(t2Min, t2Max);
      const splitFracs = [0.35, 0.5, 0.65];

      for (const t1 of pool1) {
        for (const t2 of pool2) {
          const midLen = t2 - t1;
          if (midLen < minBlockMs) continue;
          for (const frac of splitFracs) {
            const rem1 = Math.round(totalRemoved * frac);
            const rem2 = totalRemoved - rem1;
            if (rem1 < 1200 || rem2 < 1200) continue;
            const s1Out = t1;
            const s1In = t1 + rem1;
            const s2OutSource = s1In + midLen;
            const s2In = s2OutSource + rem2;
            const xf1 = chooseCrossfadeMs(analysis, s1Out, Math.min(maxXfade, Math.floor(midLen * 0.35)), rem1);
            const xf2 = chooseCrossfadeMs(analysis, s2OutSource, Math.min(maxXfade, Math.floor(midLen * 0.35)), rem2);
            if (xf1 + xf2 >= midLen - 400) continue; // 严禁三段重叠
            if (s1Out + xf1 > outroEndMs || s2OutSource + xf2 > outroEndMs || outroEndMs - s2In <= xf2 + 300) continue;

            const d1 = evaluateSeamPair(analysis, s1Out, s1In, xf1, targetDurationMs);
            const d2 = evaluateSeamPair(analysis, s2OutSource, s2In, xf2, targetDurationMs);
            const avgScore = 0.5 * (d1.score + d2.score);
            if (!bestDouble || avgScore > bestDouble.score) {
              bestDouble = {
                score: avgScore,
                outroEndMs,
                seam1: d1,
                seam2: d2,
                windows: [
                  { offsetMs: 0, durationMs: s1Out + xf1, timelineStartMs },
                  { offsetMs: s1In, durationMs: midLen + xf2, timelineStartMs: timelineStartMs + t1 },
                  { offsetMs: s2In, durationMs: outroEndMs - s2In, timelineStartMs: timelineStartMs + t2 },
                ],
              };
            }
          }
        }
      }
    }
  }

  // 除非双接缝明显优于单接缝（>= +0.12），否则优先结构更干净的单接缝
  const useDouble = Boolean(bestDouble && (!bestSingle || bestDouble.score >= bestSingle.detail.score + 0.12));

  const strategy: MusicArrangementPlan["strategy"] =
    analysis.rhythmMode === "non_steady"
      ? "energy_valley_fallback"
      : analysis.rhythmMode === "tempo_varying"
        ? "tempo_varying_phrase_trim"
        : "beat_phrase_trim";

  if (useDouble && bestDouble) {
    const warnings = collectArrangementWarnings(analysis, [bestDouble.seam1, bestDouble.seam2], strategy);
    return {
      strategy,
      changed: true,
      rhythmMode: analysis.rhythmMode,
      estimatedBpm: analysis.estimatedBpm,
      beatConfidence: analysis.beatConfidence,
      sourceDurationMs: bestDouble.outroEndMs,
      playDurationMs: bestDouble.outroEndMs,
      targetDurationMs,
      preservedHeadMs: bestDouble.windows[0].durationMs,
      preservedTailMs: bestDouble.windows[2].durationMs,
      removedMs: bestDouble.outroEndMs - targetDurationMs,
      windows: bestDouble.windows,
      seams: [
        toSeamReport(bestDouble.seam1, timelineStartMs + bestDouble.seam1.tA),
        toSeamReport(bestDouble.seam2, bestDouble.windows[2].timelineStartMs),
      ],
      warnings,
      reason: `保留首尾并按${strategyLabel(strategy)}经 2 处等功率交叉淡化缩编至 ${(targetDurationMs / 1000).toFixed(1)}s。`,
    };
  }

  if (!bestSingle) {
    return unchanged("未找到满足首尾保护约束的安全缩编接缝，保留原配乐设定。", [
      "未能为当前配乐找到满足首尾保护约束的安全缩编接缝，已保留原选段。",
    ]);
  }

  const { detail, outroEndMs } = bestSingle;
  const w0: MusicWindow = {
    offsetMs: 0,
    durationMs: detail.tA + detail.crossfadeMs,
    timelineStartMs,
  };
  const w1: MusicWindow = {
    offsetMs: detail.tB,
    durationMs: outroEndMs - detail.tB,
    timelineStartMs: timelineStartMs + detail.tA,
  };
  const warnings = collectArrangementWarnings(analysis, [detail], strategy);

  return {
    strategy,
    changed: true,
    rhythmMode: analysis.rhythmMode,
    estimatedBpm: analysis.estimatedBpm,
    beatConfidence: analysis.beatConfidence,
    sourceDurationMs: outroEndMs,
    playDurationMs: outroEndMs,
    targetDurationMs,
    preservedHeadMs: w0.durationMs,
    preservedTailMs: w1.durationMs,
    removedMs: outroEndMs - targetDurationMs,
    windows: [w0, w1],
    seams: [toSeamReport(detail, w1.timelineStartMs)],
    warnings,
    reason: `保留完整片头（${(w0.durationMs / 1000).toFixed(1)}s）与片尾（${(w1.durationMs / 1000).toFixed(1)}s），按${strategyLabel(strategy)}在 ${(w1.timelineStartMs / 1000).toFixed(1)}s 处做 ${detail.crossfadeMs}ms 等功率交叉淡化缩编。`,
  };
}

function toSeamReport(detail: SeamScoreDetail, timelineStartMs: number): MusicArrangementSeamReport {
  return {
    cutOutMs: detail.tA + detail.crossfadeMs,
    cutInMs: detail.tB,
    timelineStartMs,
    crossfadeMs: detail.crossfadeMs,
    chromaSimilarity: detail.chromaSimilarity,
    rmsDeltaDb: detail.rmsDeltaDb,
    beatAligned: detail.beatAligned,
    beatResidualMs: detail.beatResidualMs,
    downbeatMatched: detail.downbeatMatched,
    localBpmBefore: detail.localBpmBefore,
    localBpmAfter: detail.localBpmAfter,
  };
}

function strategyLabel(strategy: MusicArrangementPlan["strategy"]): string {
  switch (strategy) {
    case "beat_phrase_trim":
      return "局部拍位/强拍与色度乐句";
    case "tempo_varying_phrase_trim":
      return "变速局部拍位与色度乐句";
    case "energy_valley_fallback":
      return "无稳拍能量谷回退";
    default:
      return "原选段";
  }
}

function collectArrangementWarnings(
  analysis: MusicStructureAnalysis,
  seams: readonly SeamScoreDetail[],
  strategy: MusicArrangementPlan["strategy"],
): string[] {
  const warnings: string[] = [];
  for (const seam of seams) {
    if (strategy !== "energy_valley_fallback" && seam.beatResidualMs !== null && seam.beatResidualMs > 90) {
      warnings.push(
        `配乐在 ${(seam.tA / 1000).toFixed(1)}s 处的缩编接缝受目标总时长限制存在约 ${seam.beatResidualMs}ms 拍位偏差，已通过 ${seam.crossfadeMs}ms 等功率交叉淡化平滑衔接。`,
      );
    }
    if (seam.localBpmBefore !== null && seam.localBpmAfter !== null && Math.abs(seam.localBpmBefore - seam.localBpmAfter) > 18) {
      warnings.push(
        `配乐缩编跨越变速段（约 ${seam.localBpmBefore} → ${seam.localBpmAfter} BPM），已在局部拍位处做等功率交叉淡化。`,
      );
    }
    if (seam.chromaSimilarity < 0.45) {
      warnings.push(
        `配乐在 ${(seam.tA / 1000).toFixed(1)}s 处的和声色度相似度偏低（${seam.chromaSimilarity.toFixed(2)}），接缝处可能存在轻微调性过渡感。`,
      );
    }
    if (seam.rmsDeltaDb > 8.5) {
      warnings.push(
        `配乐接缝前后响度差约 ${seam.rmsDeltaDb.toFixed(1)} dB，建议试听确认衔接自然度。`,
      );
    }
  }
  if (analysis.rhythmMode === "non_steady" && !warnings.length && analysis.beatConfidence < 0.15) {
    // 仅在极端低置信且色度匹配差时已由上面提示；无稳拍正常能量谷回退本身不报错，由 reason 记录策略。
  }
  return warnings;
}

/** 将结构编剪结果合并回 MixedConcatMusic（仅改写源区/播放时长与窗口，不改槽位、增益、许可与循环标志）。 */
export function applyMusicArrangementPlan(
  music: MixedConcatMusic,
  plan: MusicArrangementPlan,
): MixedConcatMusic {
  if (!plan.changed || !plan.windows) return music;
  return {
    ...music,
    sourceDurationMs: plan.sourceDurationMs,
    playDurationMs: plan.playDurationMs,
    windows: plan.windows,
  };
}
