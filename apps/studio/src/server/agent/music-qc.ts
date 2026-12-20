import { spawn } from "node:child_process";
import type { MixedConcatMusic } from "../../shared/agent/generated/contracts.js";
import {
  createAbortError,
  createExecutionSignal,
  LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
  LOCAL_AV_MEDIA_FORMATS,
  runInMediaLane,
} from "./local-media-scheduler.js";
import { musicSeamCrossfades, type MusicSeamCrossfade } from "./music-timeline.js";

/**
 * 纯本地混音成片配乐质量检测模块（单遍 48kHz 立体声流式 PCM）：
 * - 检测接缝跌落/跳变/接缝爆音；
 * - 检测全片硬削波（clipping）与脉冲爆音（clicks/pops）；
 * - 检测 BS.1770-4 K 加权综合响度（LUFS）、真峰值近似与过响/过轻问题；
 * - 不足时如实给出非阻断中文警告，绝不静默掩盖失败。
 */

const QC_SAMPLE_RATE = 48_000;
const QC_CHANNELS = 2;
const QC_TIMEOUT_MS = 60_000;
const BIN_MS = 10;
const BIN_SAMPLES = (QC_SAMPLE_RATE * BIN_MS) / 1000; // 480 frames = 10ms
const BLOCK_100MS_SAMPLES = QC_SAMPLE_RATE / 10; // 4800 frames = 100ms

// ITU-R BS.1770-4 48kHz 标准双二阶系数（第一级高架预滤波 + 第二级 RLB 高通）
const K_STAGE1 = {
  b0: 1.53512485958697,
  b1: -2.69169618940638,
  b2: 1.19839281085285,
  a1: -1.69065929318241,
  a2: 0.73248077421585,
};
const K_STAGE2 = {
  b0: 1.0,
  b1: -2.0,
  b2: 1.0,
  a1: -1.99004745483398,
  a2: 0.99007225036621,
};

interface BiquadState {
  x1: number;
  x2: number;
  y1: number;
  y2: number;
}

function stepBiquad(
  s: BiquadState,
  x: number,
  c: { b0: number; b1: number; b2: number; a1: number; a2: number },
): number {
  const y = c.b0 * x + c.b1 * s.x1 + c.b2 * s.x2 - c.a1 * s.y1 - c.a2 * s.y2;
  s.x2 = s.x1;
  s.x1 = x;
  s.y2 = s.y1;
  s.y1 = y;
  return y;
}

export interface MusicClickEvent {
  timeMs: number;
  step: number;
  ratio: number;
  nearSeam: boolean;
}

export interface MusicSeamQcReport {
  index: number;
  kind: "crossfade" | "hard_cut";
  timelineStartMs: number;
  timelineEndMs: number;
  overlapMs: number;
  beforeRmsDb: number | null;
  seamRmsDb: number | null;
  afterRmsDb: number | null;
  dipDb: number;
  jumpDb: number;
  clickDetected: boolean;
  ok: boolean;
}

export interface MixedMusicQcContext {
  music?: MixedConcatMusic;
  seams?: readonly MusicSeamCrossfade[];
  musicGain?: number;
  hasDialogue?: boolean;
  targetLufs?: number | null;
  expectedDurationMs?: number;
}

export interface MixedMusicQcReport {
  ok: boolean;
  measured: boolean;
  durationMs: number;
  peakLinear: number;
  peakDbfs: number;
  integratedLufs: number | null;
  activeRmsDbfs: number;
  clippedSampleCount: number;
  clippedBurstCount: number;
  clicks: MusicClickEvent[];
  seams: MusicSeamQcReport[];
  warnings: string[];
}

class StreamingMixedAudioAnalyzer {
  private readonly seams: readonly MusicSeamCrossfade[];
  private totalFrames = 0;
  private peakLinear = 0;
  private clippedSamples = 0;
  private clippedBursts = 0;
  private clipRunL = 0;
  private clipRunR = 0;

  // 每 10ms 能量分箱（用于接缝前后 RMS 与全片有效 RMS 统计）
  private readonly binRmsDb: number[] = [];
  private binSqSum = 0;
  private binFrames = 0;

  // 爆音检测状态（单通道前两帧 + 10ms 阶跃均方平滑）
  private prev1L = 0;
  private prev2L = 0;
  private prev1R = 0;
  private prev2R = 0;
  private stepVarEma = 1e-6;
  private lastClickFrame = -QC_SAMPLE_RATE;
  private readonly clicks: MusicClickEvent[] = [];

  // BS.1770-4 K 加权滤波状态 + 每 100ms 块均方能量
  private readonly k1L: BiquadState = { x1: 0, x2: 0, y1: 0, y2: 0 };
  private readonly k2L: BiquadState = { x1: 0, x2: 0, y1: 0, y2: 0 };
  private readonly k1R: BiquadState = { x1: 0, x2: 0, y1: 0, y2: 0 };
  private readonly k2R: BiquadState = { x1: 0, x2: 0, y1: 0, y2: 0 };
  private readonly blockEnergy100ms: number[] = [];
  private blockSqL = 0;
  private blockSqR = 0;
  private blockFrames = 0;

  constructor(seams: readonly MusicSeamCrossfade[]) {
    this.seams = seams;
  }

  private isNearSeam(timeMs: number): boolean {
    for (const seam of this.seams) {
      if (Math.abs(timeMs - seam.timelineStartMs) <= 45 || Math.abs(timeMs - seam.timelineEndMs) <= 45) {
        return true;
      }
    }
    return false;
  }

  pushInterleavedStereo(samples: Float32Array): void {
    const frames = Math.floor(samples.length / 2);
    const emaAlpha = 0.004; // ~5ms 时间常数
    for (let i = 0; i < frames; i++) {
      const l = samples[i * 2]!;
      const r = samples[i * 2 + 1]!;
      const absL = Math.abs(l);
      const absR = Math.abs(r);
      if (absL > this.peakLinear) this.peakLinear = absL;
      if (absR > this.peakLinear) this.peakLinear = absR;

      if (absL >= 0.998) {
        this.clippedSamples++;
        this.clipRunL++;
        if (this.clipRunL === 3) this.clippedBursts++;
      } else {
        this.clipRunL = 0;
      }
      if (absR >= 0.998) {
        this.clippedSamples++;
        this.clipRunR++;
        if (this.clipRunR === 3) this.clippedBursts++;
      } else {
        this.clipRunR = 0;
      }

      // 爆音脉冲检测（跳过首两帧启动瞬态）
      if (this.totalFrames >= 2) {
        const d1L = Math.abs(l - this.prev1L);
        const d1R = Math.abs(r - this.prev1R);
        const d2L = Math.abs(l - 2 * this.prev1L + this.prev2L);
        const d2R = Math.abs(r - 2 * this.prev1R + this.prev2R);
        const step = Math.max(d1L, d1R);
        const secondDiff = Math.max(d2L, d2R);
        const localStepRms = Math.sqrt(this.stepVarEma);
        const ratio = step / Math.max(localStepRms, 0.004);
        const timeMs = (this.totalFrames * 1000) / QC_SAMPLE_RATE;
        const nearSeam = this.isNearSeam(timeMs);
        const stepLimit = nearSeam ? 0.28 : 0.48;
        const d2Limit = nearSeam ? 0.30 : 0.52;
        const ratioLimit = nearSeam ? 11 : 16;
        if (
          step >= stepLimit
          && secondDiff >= d2Limit
          && ratio >= ratioLimit
          && this.totalFrames - this.lastClickFrame >= Math.round(QC_SAMPLE_RATE * 0.08)
        ) {
          this.clicks.push({
            timeMs: Math.round(timeMs),
            step: Number(step.toFixed(3)),
            ratio: Number(ratio.toFixed(1)),
            nearSeam,
          });
          this.lastClickFrame = this.totalFrames;
        }
        // 使用截幅步长更新本地基线，防止单次爆音拉高基线掩盖邻近爆音
        const clampedStep = Math.min(step, 0.2);
        this.stepVarEma = (1 - emaAlpha) * this.stepVarEma + emaAlpha * clampedStep * clampedStep;
      }
      this.prev2L = this.prev1L;
      this.prev1L = l;
      this.prev2R = this.prev1R;
      this.prev1R = r;

      // 10ms 分箱 RMS
      this.binSqSum += 0.5 * (l * l + r * r);
      this.binFrames++;
      if (this.binFrames === BIN_SAMPLES) {
        const rms = Math.sqrt(this.binSqSum / BIN_SAMPLES);
        this.binRmsDb.push(Math.max(-90, 20 * Math.log10(Math.max(rms, 1e-6))));
        this.binSqSum = 0;
        this.binFrames = 0;
      }

      // BS.1770 K 加权滤波
      const kl = stepBiquad(this.k2L, stepBiquad(this.k1L, l, K_STAGE1), K_STAGE2);
      const kr = stepBiquad(this.k2R, stepBiquad(this.k1R, r, K_STAGE1), K_STAGE2);
      this.blockSqL += kl * kl;
      this.blockSqR += kr * kr;
      this.blockFrames++;
      if (this.blockFrames === BLOCK_100MS_SAMPLES) {
        const meanPower = (this.blockSqL + this.blockSqR) / BLOCK_100MS_SAMPLES;
        this.blockEnergy100ms.push(meanPower);
        this.blockSqL = 0;
        this.blockSqR = 0;
        this.blockFrames = 0;
      }

      this.totalFrames++;
    }
  }

  finalize(context: MixedMusicQcContext): MixedMusicQcReport {
    if (this.binFrames > 0) {
      const rms = Math.sqrt(this.binSqSum / this.binFrames);
      this.binRmsDb.push(Math.max(-90, 20 * Math.log10(Math.max(rms, 1e-6))));
    }
    if (this.blockFrames >= BLOCK_100MS_SAMPLES / 2) {
      this.blockEnergy100ms.push((this.blockSqL + this.blockSqR) / this.blockFrames);
    }

    const durationMs = Math.round((this.totalFrames / QC_SAMPLE_RATE) * 1000);
    const peakDbfs = Number(Math.max(-96, 20 * Math.log10(Math.max(this.peakLinear, 1e-6))).toFixed(2));
    const integratedLufs = computeBs1770IntegratedLufs(this.blockEnergy100ms);
    const activeBins = this.binRmsDb.filter(v => v > -62);
    const activeRmsDbfs = activeBins.length
      ? Number((activeBins.reduce((s, v) => s + v, 0) / activeBins.length).toFixed(2))
      : -90;

    const meanBinDb = (startMs: number, endMs: number): number | null => {
      if (endMs <= startMs || !this.binRmsDb.length) return null;
      const lo = Math.max(0, Math.floor(startMs / BIN_MS));
      const hi = Math.min(this.binRmsDb.length, Math.ceil(endMs / BIN_MS));
      if (hi <= lo) return null;
      let linPower = 0;
      for (let i = lo; i < hi; i++) {
        linPower += 10 ** (this.binRmsDb[i]! / 10);
      }
      const avgPower = linPower / (hi - lo);
      return Number(Math.max(-90, 10 * Math.log10(Math.max(avgPower, 1e-9))).toFixed(2));
    };

    const seamReports: MusicSeamQcReport[] = [];
    const warnings: string[] = [];

    for (const seam of this.seams) {
      // 用 750ms（约 1–2 拍）窗口衡量接缝前后稳态响度，避免把单个短休止拍误报成大幅响度跳变
      const beforeRmsDb = meanBinDb(Math.max(0, seam.timelineStartMs - 750), seam.timelineStartMs);
      const afterRmsDb = meanBinDb(seam.timelineEndMs, Math.min(durationMs, seam.timelineEndMs + 750));
      const seamRmsDb = seam.overlapMs >= 40
        ? meanBinDb(seam.timelineStartMs, seam.timelineEndMs)
        : meanBinDb(Math.max(0, seam.timelineStartMs - 30), Math.min(durationMs, seam.timelineEndMs + 30));

      const bothAudible = beforeRmsDb !== null && afterRmsDb !== null && beforeRmsDb > -42 && afterRmsDb > -42;
      const minNeighbor = beforeRmsDb !== null && afterRmsDb !== null ? Math.min(beforeRmsDb, afterRmsDb) : -90;
      const dipDb = bothAudible && seamRmsDb !== null ? Number(Math.max(0, minNeighbor - seamRmsDb).toFixed(2)) : 0;
      const jumpDb = bothAudible ? Number(Math.abs(afterRmsDb! - beforeRmsDb!).toFixed(2)) : 0;
      const clickDetected = this.clicks.some(
        c => Math.abs(c.timeMs - seam.timelineStartMs) <= 50 || Math.abs(c.timeMs - seam.timelineEndMs) <= 50,
      );
      const seamIssues: string[] = [];
      if (clickDetected) seamIssues.push("疑似爆音脉冲");
      if (dipDb > 6.0) seamIssues.push(`交叉段能量跌落 ${dipDb.toFixed(1)} dB`);
      if (jumpDb > 9.5) seamIssues.push(`前后响度跳变 ${jumpDb.toFixed(1)} dB`);
      const seamOk = seamIssues.length === 0;
      if (!seamOk) {
        warnings.push(
          `配乐接缝（${(seam.timelineStartMs / 1000).toFixed(2)}s）检测到异常：${seamIssues.join("、")}。`,
        );
      }
      seamReports.push({
        index: seam.index,
        kind: seam.kind,
        timelineStartMs: seam.timelineStartMs,
        timelineEndMs: seam.timelineEndMs,
        overlapMs: seam.overlapMs,
        beforeRmsDb,
        seamRmsDb,
        afterRmsDb,
        dipDb,
        jumpDb,
        clickDetected,
        ok: seamOk,
      });
    }

    // 削波警告
    if (this.clippedBursts > 0 || (peakDbfs >= -0.15 && this.clippedSamples >= 8)) {
      warnings.push(
        `混音输出检测到音频削波（峰值 ${peakDbfs.toFixed(1)} dBFS，连续削波段 ${this.clippedBursts} 处），建议降低配乐或总轨增益。`,
      );
    }

    // 非接缝区爆音警告
    const nonSeamClicks = this.clicks.filter(c => !c.nearSeam);
    if (nonSeamClicks.length > 0) {
      const sampleTimes = nonSeamClicks.slice(0, 3).map(c => `${(c.timeMs / 1000).toFixed(2)}s`).join("、");
      warnings.push(
        `混音输出检测到 ${nonSeamClicks.length} 处瞬态爆音脉冲（位于 ${sampleTimes}${nonSeamClicks.length > 3 ? " 等" : ""}）。`,
      );
    }

    // 音量/响度警告
    const musicGain = context.musicGain ?? context.music?.gain ?? 0;
    if (integratedLufs !== null) {
      if (integratedLufs > -9.5) {
        warnings.push(
          `混音综合响度偏高（约 ${integratedLufs.toFixed(1)} LUFS，峰值 ${peakDbfs.toFixed(1)} dBFS），可能产生听感压迫或失真。`,
        );
      } else if (musicGain >= 0.15 && durationMs >= 2500 && integratedLufs < -38 && activeRmsDbfs < -40) {
        warnings.push(
          `混音综合响度偏低（约 ${integratedLufs.toFixed(1)} LUFS），配乐或成片音量可能过轻。`,
        );
      }
      if (
        typeof context.targetLufs === "number"
        && Number.isFinite(context.targetLufs)
        && durationMs >= 3000
        && Math.abs(integratedLufs - context.targetLufs) > 6.5
      ) {
        warnings.push(
          `混音实测响度约 ${integratedLufs.toFixed(1)} LUFS，偏离目标 ${context.targetLufs.toFixed(1)} LUFS 超过 6.5 LU。`,
        );
      }
    } else if (musicGain >= 0.15 && durationMs >= 2000) {
      warnings.push("混音输出未检测到可听响度信号，配乐可能静音或增益过低。");
    }

    return {
      ok: warnings.length === 0,
      measured: true,
      durationMs,
      peakLinear: Number(this.peakLinear.toFixed(4)),
      peakDbfs,
      integratedLufs,
      activeRmsDbfs,
      clippedSampleCount: this.clippedSamples,
      clippedBurstCount: this.clippedBursts,
      clicks: this.clicks,
      seams: seamReports,
      warnings,
    };
  }
}

/** 按 ITU-R BS.1770-4 双门限（-70 LUFS 绝对门 + -10 LU 相对门）计算 400ms 滑动窗综合响度。 */
function computeBs1770IntegratedLufs(block100ms: readonly number[]): number | null {
  if (!block100ms.length) return null;
  const blocks400ms: number[] = [];
  if (block100ms.length < 4) {
    const mean = block100ms.reduce((s, v) => s + v, 0) / block100ms.length;
    blocks400ms.push(mean);
  } else {
    for (let i = 0; i + 4 <= block100ms.length; i++) {
      const mean = 0.25 * (block100ms[i]! + block100ms[i + 1]! + block100ms[i + 2]! + block100ms[i + 3]!);
      blocks400ms.push(mean);
    }
  }
  const absGate = 10 ** ((-70 + 0.691) / 10);
  const aboveAbs = blocks400ms.filter(z => z > absGate);
  if (!aboveAbs.length) return null;
  const meanAbs = aboveAbs.reduce((s, z) => s + z, 0) / aboveAbs.length;
  const relGateLufs = -0.691 + 10 * Math.log10(meanAbs) - 10;
  const relGate = 10 ** ((relGateLufs + 0.691) / 10);
  const aboveRel = aboveAbs.filter(z => z > relGate);
  const finalPool = aboveRel.length ? aboveRel : aboveAbs;
  const meanFinal = finalPool.reduce((s, z) => s + z, 0) / finalPool.length;
  return Number((-0.691 + 10 * Math.log10(Math.max(meanFinal, 1e-12))).toFixed(2));
}

/** 直接对 48kHz 立体声交错 PCM 做混音质量分析（用于单测或纯信号验证）。 */
export function analyzeMixedAudioPcm(
  interleavedStereo: Float32Array,
  sampleRate = QC_SAMPLE_RATE,
  context: MixedMusicQcContext = {},
): MixedMusicQcReport {
  let stereo = interleavedStereo;
  if (sampleRate !== QC_SAMPLE_RATE && interleavedStereo.length >= 4) {
    const inFrames = Math.floor(interleavedStereo.length / 2);
    const ratio = sampleRate / QC_SAMPLE_RATE;
    const outFrames = Math.max(1, Math.floor(inFrames / ratio));
    const resampled = new Float32Array(outFrames * 2);
    for (let i = 0; i < outFrames; i++) {
      const pos = i * ratio;
      const lo = Math.floor(pos);
      const hi = Math.min(inFrames - 1, lo + 1);
      const frac = pos - lo;
      resampled[i * 2] = interleavedStereo[lo * 2]! * (1 - frac) + interleavedStereo[hi * 2]! * frac;
      resampled[i * 2 + 1] = interleavedStereo[lo * 2 + 1]! * (1 - frac) + interleavedStereo[hi * 2 + 1]! * frac;
    }
    stereo = resampled;
  }
  const seams = context.seams ?? (context.music ? musicSeamCrossfades(context.music) : []);
  const analyzer = new StreamingMixedAudioAnalyzer(seams);
  analyzer.pushInterleavedStereo(stereo);
  return analyzer.finalize(context);
}

/** 对渲染后的真实媒体文件执行单遍流式混音配乐质检（检测接缝、削波/爆音与响度）。 */
export async function inspectMixedMusicOutput(
  filePath: string,
  context: MixedMusicQcContext = {},
  options: { ffmpegPath?: string; signal?: AbortSignal } = {},
): Promise<MixedMusicQcReport> {
  const { ffmpegPath = "ffmpeg", signal } = options;
  const seams = context.seams ?? (context.music ? musicSeamCrossfades(context.music) : []);
  const analyzer = new StreamingMixedAudioAnalyzer(seams);

  try {
    await runInMediaLane("ffmpeg", async () => {
      const execScope = createExecutionSignal(signal, QC_TIMEOUT_MS);
      const child = spawn(
        ffmpegPath,
        [
          "-nostdin",
          "-v", "error",
          ...LOCAL_AV_MEDIA_FORMATS,
          ...LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
          "-i", filePath,
          "-vn",
          "-map", "0:a:0",
          "-ac", String(QC_CHANNELS),
          "-ar", String(QC_SAMPLE_RATE),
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

      let byteCarry: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      try {
        for await (const rawChunk of child.stdout) {
          const buf: Buffer<ArrayBufferLike> = byteCarry.length
            ? Buffer.concat([byteCarry, rawChunk as Buffer])
            : (rawChunk as Buffer);
          // 立体声 f32le 每帧 8 字节（L 4B + R 4B）
          const usableBytes = buf.length - (buf.length % 8);
          if (usableBytes > 0) {
            const aligned = Buffer.allocUnsafe(usableBytes);
            buf.copy(aligned, 0, 0, usableBytes);
            const floats = new Float32Array(aligned.buffer, aligned.byteOffset, usableBytes / 4);
            analyzer.pushInterleavedStereo(floats);
          }
          byteCarry = usableBytes < buf.length ? Buffer.from(buf.subarray(usableBytes)) : Buffer.alloc(0);
        }
        const code = await closed;
        if (execScope.signal.aborted) {
          throw createAbortError(execScope.signal);
        }
        if (code !== 0) {
          throw new Error(`混音音频解码失败（exit=${code ?? "null"}）：${stderrTail.trim() || "未知错误"}`);
        }
      } finally {
        execScope.cleanup();
      }
    }, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      measured: false,
      durationMs: 0,
      peakLinear: 0,
      peakDbfs: -96,
      integratedLufs: null,
      activeRmsDbfs: -90,
      clippedSampleCount: 0,
      clippedBurstCount: 0,
      clicks: [],
      seams: [],
      warnings: [`混音后配乐质检未完成，无法核实接缝/削波/响度：${detail}`],
    };
  }

  return analyzer.finalize(context);
}
