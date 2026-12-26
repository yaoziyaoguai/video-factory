import type {
  RenderFitMode,
  RenderFrameRate,
  StillMotion,
} from "../../shared/agent/generated/contracts.js";

/**
 * mixed_concat FFmpeg 输入与高负载分批规划（纯计算模块）：
 * - 低负荷小片与单段 stream_copy 保持单遍直出（direct），每条 videoRun 独占独立 -an 纯视频 -i，消除隐式 split 帧滞留；
 * - 重编码路径的可听原声段统一开独立 -vn 纯音频 -i，静音/无音轨走 anullsrc，严禁音画绑定同一 -i 导致音频滤镜提前牵引视频帧积压；
 * - 当画面像素、同时解码路数与后置画面层估算峰值超过单进程预算时，按是否存在后置画面层分流：
 *   - 无后置画面层（无口型/贴片/字卡/烧录字幕）优先走更轻量的 staged_copy（分批终稿编码 + 末段 -f concat -c:v copy 单路拼接与原混音）；
 *   - 含后置画面层走 staged_lossless（分批无损中间流归一化 + 末段单路 -reinit_filter 0 -f concat 拼接再按原图覆盖和原混音）；
 * - 保留原容器 start_time、videoOffsetMs 与精确 trim/atrim，绝不加全局 -copyts 或盲目 -ss。
 */

export interface PlannedMixedVideoRun {
  kind: "video" | "image";
  inputSlot: number;
  startMs: number;
  durationMs: number;
  timelineStartMs: number;
  timelineEndMs: number;
  hasTimeAnchors: boolean;
}

export interface PlannedMixedStageVideoRun extends PlannedMixedVideoRun {
  frames: number;
  sourceWidth?: number;
  sourceHeight?: number;
  fitMode?: RenderFitMode;
  kenBurns?: StillMotion;
}

export interface PlannedMixedAudioRun {
  hasAudio: boolean;
  inputSlot: number;
  startMs: number;
  durationMs: number;
  timelineStartMs: number;
  timelineEndMs: number;
  originalGain: number;
}

export interface MixedInputPlanInput {
  fps: RenderFrameRate;
  targetMs: number;
  videoRuns: readonly PlannedMixedVideoRun[];
  audioRuns: readonly PlannedMixedAudioRun[];
  slotPaths: ReadonlyMap<number, string>;
  audioStreamCopy: boolean;
  musicPath?: string | null;
  narrationPath?: string | null;
}

export interface MixedInputPlanResult {
  /** 按输入序号排列的 FFmpeg -i 参数组（每条均为单路输入前缀与文件路径）。 */
  inputArgs: string[][];
  /** 与 videoRuns 一一对应的 FFmpeg 输入序号，确保每条 videoRun 独占独立视频流（扇出 <= 1）。 */
  videoFileIndices: number[];
  /** 与 audioRuns 一一对应的 FFmpeg 输入序号；静音/无音轨段为 -1（不创建音频输入，走 anullsrc）。 */
  audioFileIndices: number[];
  /** 命中 stream_copy 时用于 -map <idx>:a:0 的输入序号；未命中为 null。 */
  streamCopyAudioFileIndex: number | null;
  musicFileIndex: number | null;
  narrationFileIndex: number | null;
}

export type MixedRenderStrategyMode = "direct" | "staged_copy" | "staged_lossless";

export interface MixedRenderStrategyInput {
  width: number;
  height: number;
  fps: RenderFrameRate;
  targetMs: number;
  videoRuns: readonly PlannedMixedStageVideoRun[];
  audioStreamCopy: boolean;
  audibleAudioRunCount: number;
  hasMusic: boolean;
  hasNarration: boolean;
  hasLoudnorm: boolean;
  hasSidechain: boolean;
  lipOverlayCount?: number;
  visualPatchCount: number;
  dataCardCount: number;
  burnInSubtitles: boolean;
  hasSubtitleWindows: boolean;
  budgets?: {
    directMemoryMiB?: number;
    stageBatchMemoryMiB?: number;
    maxRunsPerBatch?: number;
  };
}

export interface MixedVideoStageBatch {
  runIndices: number[];
  totalFrames: number;
  totalDurationMs: number;
  estimatedPeakMiB: number;
}

export interface MixedRenderStrategyResult {
  mode: MixedRenderStrategyMode;
  reason: string;
  hasPostConcatVisualLayers: boolean;
  estimatedDirectPeakMiB: number;
  estimatedStagePeakMiB: number;
  batches: MixedVideoStageBatch[];
  estimatedStageTempBytes: number;
  estimatedOutputBytes: number;
}

export interface StagedAssemblyInputsInput {
  mode: Exclude<MixedRenderStrategyMode, "direct">;
  concatListPath: string;
  audioRuns: readonly PlannedMixedAudioRun[];
  slotPaths: ReadonlyMap<number, string>;
  audioStreamCopy: boolean;
  musicPath?: string | null;
  narrationPath?: string | null;
}

export interface StagedAssemblyInputsResult {
  inputArgs: string[][];
  concatVideoFileIndex: number;
  audioFileIndices: number[];
  streamCopyAudioFileIndex: number | null;
  musicFileIndex: number | null;
  narrationFileIndex: number | null;
}

const REF_1080P_PIXELS = 1920 * 1080;
const MIB = 1024 * 1024;
const DEFAULT_DIRECT_MEMORY_BUDGET_MIB = 800;
const DEFAULT_STAGE_BATCH_MEMORY_BUDGET_MIB = 460;
const DEFAULT_MAX_RUNS_PER_BATCH = 4;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function appendMixedAudioInputs(
  inputArgs: string[][],
  options: {
    audioRuns: readonly PlannedMixedAudioRun[];
    slotPaths: ReadonlyMap<number, string>;
    audioStreamCopy: boolean;
    pairedVideo0Index: number | null;
    musicPath?: string | null | undefined;
    narrationPath?: string | null | undefined;
  },
): {
  audioFileIndices: number[];
  streamCopyAudioFileIndex: number | null;
  musicFileIndex: number | null;
  narrationFileIndex: number | null;
} {
  const audioFileIndices: number[] = [];
  const copyRun0 = options.audioStreamCopy ? options.audioRuns[0] : undefined;
  let streamCopyAudioFileIndex: number | null = null;

  if (options.audioStreamCopy && copyRun0) {
    if (options.pairedVideo0Index !== null) {
      streamCopyAudioFileIndex = options.pairedVideo0Index;
    } else {
      const filePath = options.slotPaths.get(copyRun0.inputSlot);
      if (!filePath) throw new Error(`缺少原声流复制槽位 ${copyRun0.inputSlot} 的输入文件路径。`);
      streamCopyAudioFileIndex = inputArgs.length;
      // 独立原声复制输入关闭视频流（-vn），不开多余视频解码器。
      inputArgs.push(["-vn", "-threads", "1", "-i", filePath]);
    }
    audioFileIndices.push(streamCopyAudioFileIndex);
  } else {
    for (let aIdx = 0; aIdx < options.audioRuns.length; aIdx++) {
      const a = options.audioRuns[aIdx]!;
      if (!a.hasAudio || a.originalGain <= 0) {
        audioFileIndices.push(-1);
        continue;
      }
      const filePath = options.slotPaths.get(a.inputSlot);
      if (!filePath) throw new Error(`缺少原声槽位 ${a.inputSlot} 的输入文件路径。`);
      const idx = inputArgs.length;
      // 重编码路径可听原声统一独立 -vn 纯音频输入，零额外视频解码器且绝不牵引任何视频输入解码。
      inputArgs.push(["-vn", "-threads", "1", "-i", filePath]);
      audioFileIndices.push(idx);
    }
  }

  let musicFileIndex: number | null = null;
  if (options.musicPath && !options.audioStreamCopy) {
    musicFileIndex = inputArgs.length;
    inputArgs.push(["-vn", "-threads", "1", "-i", options.musicPath]);
  }

  let narrationFileIndex: number | null = null;
  if (options.narrationPath && !options.audioStreamCopy) {
    narrationFileIndex = inputArgs.length;
    inputArgs.push(["-vn", "-threads", "1", "-i", options.narrationPath]);
  }

  return {
    audioFileIndices,
    streamCopyAudioFileIndex,
    musicFileIndex,
    narrationFileIndex,
  };
}

export function planMixedRenderInputs(input: MixedInputPlanInput): MixedInputPlanResult {
  const inputArgs: string[][] = [];
  const videoFileIndices: number[] = [];

  const copyRun0 = input.audioStreamCopy ? input.audioRuns[0] : undefined;
  const pairStreamCopyWithVideo0 = Boolean(
    input.audioStreamCopy
    && copyRun0
    && input.videoRuns.length === 1
    && input.videoRuns[0]!.kind === "video"
    && !input.videoRuns[0]!.hasTimeAnchors
    && input.videoRuns[0]!.inputSlot === copyRun0.inputSlot
    && input.videoRuns[0]!.startMs === 0
    && input.videoRuns[0]!.durationMs === input.targetMs,
  );

  for (let vIdx = 0; vIdx < input.videoRuns.length; vIdx++) {
    const v = input.videoRuns[vIdx]!;
    const filePath = input.slotPaths.get(v.inputSlot);
    if (!filePath) throw new Error(`缺少画面槽位 ${v.inputSlot} 的输入文件路径。`);
    const idx = inputArgs.length;
    if (v.kind === "image") {
      inputArgs.push(["-threads", "1", "-loop", "1", "-framerate", String(input.fps), "-i", filePath]);
    } else if (pairStreamCopyWithVideo0 && vIdx === 0) {
      // 单一整段 stream_copy 不经过音频滤镜图，直接 -map 0:a:0 -c:a copy，保留单路复用。
      inputArgs.push(["-threads", "1", "-i", filePath]);
    } else {
      // 所有重编码视频输入均关闭音频流（-an），彻底阻断音频滤镜图提前牵引视频解码帧滞留，且保持源容器 start_time/PTS 语义不变。
      inputArgs.push(["-an", "-threads", "1", "-i", filePath]);
    }
    videoFileIndices.push(idx);
  }

  const audio = appendMixedAudioInputs(inputArgs, {
    audioRuns: input.audioRuns,
    slotPaths: input.slotPaths,
    audioStreamCopy: input.audioStreamCopy,
    pairedVideo0Index: pairStreamCopyWithVideo0 ? videoFileIndices[0]! : null,
    musicPath: input.musicPath,
    narrationPath: input.narrationPath,
  });

  return {
    inputArgs,
    videoFileIndices,
    ...audio,
  };
}

export function planStagedAssemblyInputs(input: StagedAssemblyInputsInput): StagedAssemblyInputsResult {
  const inputArgs: string[][] = [];
  // staged_lossless 经由 filter_complex 叠层与重编，必须关闭跨块滤镜重初始化，保证 N 与 between(n, ...) 帧序号全程单调不归零。
  if (input.mode === "staged_lossless") {
    inputArgs.push(["-an", "-threads", "1", "-reinit_filter", "0", "-f", "concat", "-i", input.concatListPath]);
  } else {
    inputArgs.push(["-an", "-threads", "1", "-f", "concat", "-i", input.concatListPath]);
  }

  const audio = appendMixedAudioInputs(inputArgs, {
    audioRuns: input.audioRuns,
    slotPaths: input.slotPaths,
    audioStreamCopy: input.audioStreamCopy,
    pairedVideo0Index: null,
    musicPath: input.musicPath,
    narrationPath: input.narrationPath,
  });

  return {
    inputArgs,
    concatVideoFileIndex: 0,
    ...audio,
  };
}

function estimateVideoRunMemoryMiB(
  run: PlannedMixedStageVideoRun,
  outPixels: number,
  outScale: number,
): number {
  const srcPixels = run.sourceWidth && run.sourceHeight && run.sourceWidth > 0 && run.sourceHeight > 0
    ? run.sourceWidth * run.sourceHeight
    : outPixels;
  const srcScale = srcPixels / REF_1080P_PIXELS;
  if (run.kind === "image") {
    const kenBurnsMiB = run.kenBurns && run.kenBurns !== "none" ? 12 * outScale : 0;
    const blurMiB = run.fitMode === "blur_backdrop" ? 12 * outScale : 0;
    return 4 + 8 * srcScale + 14 * outScale + kenBurnsMiB + blurMiB;
  }
  const decodeMiB = 8 + 56 * srcScale;
  const filterMiB = 4 + 16 * srcScale + 18 * outScale;
  const blurMiB = run.fitMode === "blur_backdrop" ? 14 * outScale : 0;
  const retimeMiB = run.hasTimeAnchors ? 18 * srcScale : 0;
  return decodeMiB + filterMiB + blurMiB + retimeMiB;
}

/**
 * 按实际画面层、源/目标像素面积、同时解码路数与音轨复杂度评估单遍峰值内存并决定执行路径：
 * - 单段或估算直出峰值 <= 预算时走 direct（保留小片与单段 stream_copy 零临时文件快路）；
 * - 超过预算时优先按是否存在后置画面层分流为 staged_copy（更轻量、低磁盘、单代编码）或 staged_lossless（bit-exact 无损中间流）。
 */
export function planMixedRenderStrategy(input: MixedRenderStrategyInput): MixedRenderStrategyResult {
  const outPixels = Math.max(1, input.width * input.height);
  const outScale = outPixels / REF_1080P_PIXELS;
  const fpsFactor = input.fps > 30 ? 1.25 : 1.0;

  const runCosts = input.videoRuns.map(run => estimateVideoRunMemoryMiB(run, outPixels, outScale));
  const totalVideoRunMiB = runCosts.reduce((sum, v) => sum + v, 0);
  const finalEncoderMiB = (36 + 165 * outScale) * fpsFactor;
  const losslessEncoderMiB = (28 + 70 * outScale) * fpsFactor;

  const lipOverlayCount = input.lipOverlayCount ?? 0;
  const layersMiB =
    input.dataCardCount * (3 + 5 * outScale)
    + input.visualPatchCount * (6 + 12 * outScale)
    + lipOverlayCount * (10 + 18 * outScale)
    + (input.burnInSubtitles ? 12 + (input.hasSubtitleWindows ? 22 : 8) * outScale : 0);

  const audioMiB = input.audioStreamCopy
    ? 6
    : input.audibleAudioRunCount * 5
      + (input.hasMusic ? 16 : 0)
      + (input.hasNarration ? 10 : 0)
      + (input.hasLoudnorm ? 28 : 0)
      + (input.hasSidechain ? 12 : 0);

  const hasPostConcatVisualLayers =
    lipOverlayCount > 0
    || input.visualPatchCount > 0
    || input.dataCardCount > 0
    || input.burnInSubtitles;

  const estimatedDirectPeakMiB = Math.round(totalVideoRunMiB + finalEncoderMiB + layersMiB + audioMiB);

  const rawFrameBytes = outPixels * 1.5;
  const durationSec = Math.max(0.5, input.targetMs / 1000);
  const estimatedOutputBytes = Math.ceil(
    durationSec * clamp(rawFrameBytes * input.fps * 0.03, 256 * 1024, 6 * MIB),
  );

  const directBudgetMiB = input.budgets?.directMemoryMiB ?? DEFAULT_DIRECT_MEMORY_BUDGET_MIB;
  const stageBatchBudgetMiB = input.budgets?.stageBatchMemoryMiB ?? DEFAULT_STAGE_BATCH_MEMORY_BUDGET_MIB;
  const maxRunsPerBatch = Math.max(1, input.budgets?.maxRunsPerBatch ?? DEFAULT_MAX_RUNS_PER_BATCH);

  if (input.videoRuns.length <= 1 || estimatedDirectPeakMiB <= directBudgetMiB) {
    return {
      mode: "direct",
      reason: input.videoRuns.length <= 1
        ? "单条画面流保留直出快路"
        : `估算直出峰值 ${estimatedDirectPeakMiB} MiB 未超过阈值 ${directBudgetMiB} MiB`,
      hasPostConcatVisualLayers,
      estimatedDirectPeakMiB,
      estimatedStagePeakMiB: estimatedDirectPeakMiB,
      batches: [],
      estimatedStageTempBytes: 0,
      estimatedOutputBytes,
    };
  }

  const mode: Exclude<MixedRenderStrategyMode, "direct"> = hasPostConcatVisualLayers
    ? "staged_lossless"
    : "staged_copy";
  const stageEncoderMiB = mode === "staged_lossless" ? losslessEncoderMiB : finalEncoderMiB;

  const batches: MixedVideoStageBatch[] = [];
  let currentIndices: number[] = [];
  let currentRunMiB = 0;
  let currentFrames = 0;
  let currentDurationMs = 0;

  const flushBatch = () => {
    if (!currentIndices.length) return;
    batches.push({
      runIndices: currentIndices,
      totalFrames: currentFrames,
      totalDurationMs: currentDurationMs,
      estimatedPeakMiB: Math.round(stageEncoderMiB + currentRunMiB),
    });
    currentIndices = [];
    currentRunMiB = 0;
    currentFrames = 0;
    currentDurationMs = 0;
  };

  for (let i = 0; i < input.videoRuns.length; i++) {
    const run = input.videoRuns[i]!;
    const cost = runCosts[i]!;
    if (
      currentIndices.length > 0
      && (currentIndices.length >= maxRunsPerBatch || stageEncoderMiB + currentRunMiB + cost > stageBatchBudgetMiB)
    ) {
      flushBatch();
    }
    currentIndices.push(i);
    currentRunMiB += cost;
    currentFrames += run.frames;
    currentDurationMs += run.durationMs;
  }
  flushBatch();

  // 若分批预算恰好把多段全装进 1 批，强制均分为 2 批以确保实际降低同时解码路数。
  if (batches.length === 1 && input.videoRuns.length > 1) {
    const mid = Math.ceil(input.videoRuns.length / 2);
    const buildSlice = (from: number, to: number): MixedVideoStageBatch => {
      const runIndices: number[] = [];
      let sumMiB = 0;
      let totalFrames = 0;
      let totalDurationMs = 0;
      for (let i = from; i < to; i++) {
        runIndices.push(i);
        sumMiB += runCosts[i]!;
        totalFrames += input.videoRuns[i]!.frames;
        totalDurationMs += input.videoRuns[i]!.durationMs;
      }
      return {
        runIndices,
        totalFrames,
        totalDurationMs,
        estimatedPeakMiB: Math.round(stageEncoderMiB + sumMiB),
      };
    };
    batches.splice(0, 1, buildSlice(0, mid), buildSlice(mid, input.videoRuns.length));
  }

  const stage2PeakMiB = mode === "staged_lossless"
    ? Math.round((4 + 36 * outScale) + finalEncoderMiB + layersMiB + audioMiB)
    : Math.round(28 + audioMiB);

  const estimatedStagePeakMiB = Math.max(stage2PeakMiB, ...batches.map(b => b.estimatedPeakMiB));

  const tempBytesPerSec = mode === "staged_lossless"
    ? clamp(rawFrameBytes * input.fps * 0.16, 1.5 * MIB, 32 * MIB)
    : clamp(rawFrameBytes * input.fps * 0.045, 512 * 1024, 8 * MIB);
  const estimatedStageTempBytes = Math.ceil(durationSec * tempBytesPerSec);

  return {
    mode,
    reason: mode === "staged_copy"
      ? `估算直出峰值 ${estimatedDirectPeakMiB} MiB 超限且无后置画面层，分 ${batches.length} 批直出终稿流后单路 copy 拼接`
      : `估算直出峰值 ${estimatedDirectPeakMiB} MiB 超限且含后置画面层，分 ${batches.length} 批无损归一后单路拼接叠层`,
    hasPostConcatVisualLayers,
    estimatedDirectPeakMiB,
    estimatedStagePeakMiB,
    batches,
    estimatedStageTempBytes,
    estimatedOutputBytes,
  };
}
