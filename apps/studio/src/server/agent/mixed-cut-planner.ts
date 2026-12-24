import { spawn } from "node:child_process";
import type {
  FramingPreset,
  InputRef,
  MixedConcatAudioMix,
  MixedConcatDataCards,
  MixedConcatNarration,
  MixedConcatSegments,
  MixedConcatVisualPatch,
  MixedConcatVisualPatches,
  RenderFrameRate,
  RenderInputParameters,
  RenderParameters,
  RenderSubtitles,
  RevisionRef,
  SpeechBoundary,
  StillMotion,
  ToolRenderProject,
  VisualTimeAnchor,
  VisualTimeAnchors,
} from "../../shared/agent/generated/contracts.js";
import type { AgentDatabase } from "./db.js";
import type { ProductionBlobs } from "./production-blobs.js";
import type { RenderFileProbe } from "./artifact-store.js";
import { getArtifactRow, getRevisionRow, rowToArtifactRevision } from "./artifact-store.js";
import { requireWork } from "./creative-work.js";
import { parseLipSyncConfig, projectLipSync } from "./lip-contract.js";
import { cutClock } from "./cut-clock.js";
import {
  aggregateExplicitCutConstraints,
  hasUserExplicitCutPoints,
  isSegmentLockedByExplicitConstraints,
  userForbidsAutoWindowAdjust,
  validateExplicitCutConstraintsForRenderOp,
  validateExplicitCutConstraintsForSegments,
  type ExplicitCutConstraints,
} from "./cut-point-constraints.js";
import {
  computeVisualDelta,
  decodeScanFrames,
  detectHardCuts,
  grayFrameMad,
  grayMeanLuma,
  type CutBoundaryDetail,
  type DecodedScanFrame,
} from "./director/cut-boundaries.js";
import {
  decisionMatchesBaselineScope,
  decisionMatchesMediaTarget,
  hasVerifiablePersistedVisualEvidence,
  isFrameTimeWithinReceiptAuth,
  isReceiptEligibleForShotSelection,
  isTimeInDeclaredDecisionWindow,
  normalizeDecisionWindow,
  normalizeShotTimeRanges,
  normalizeShotUsage,
  resolveActiveDecisionByScope,
  resolveEffectiveVisualAuthMode,
  sourceWindowsOverlap,
  type DirectorShotTimeRangeMs,
  type DirectorShotUsagePurpose,
} from "./director/shot-evidence-scope.js";
import { resolveWorkSelectionBaseline } from "./director/shot-selection.js";
import { readWorkDirectorMemoryRow } from "./director/work-memory.js";
import { AgentError, AgentToolError } from "./errors.js";
import type { AggregatedSubtitleDecision } from "./instruction-facts.js";
import { renderSlotRole, validateOperationDag } from "./render-inputs.js";
import type { VerifiedRenderMediaIndex } from "./render-precheck.js";
import {
  MAX_VISUAL_TIME_ANCHORS,
  sliceTimeAnchors,
  timeAnchorsSourceSpanMs,
  validateTimeAnchors,
} from "./finishing-transforms.js";
import {
  createAbortError,
  createExecutionSignal,
  LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
  LOCAL_AV_MEDIA_FORMATS,
  runInMediaLane,
} from "./local-media-scheduler.js";
import { probeAudioOutputFile, probeImageFile, probeVideoFile } from "./media-probe.js";
import {
  findWorkSubtitleStatusForSourceBlob,
  renderedCues,
  type WorkSourceSubtitleStatus,
} from "./subtitle-service.js";
import { speechCues } from "./subtitle-track.js";
import {
  applyMusicArrangementPlan,
  analyzeMusicStructure,
  planMusicArrangement,
  type MusicArrangementPlan,
} from "./music-structure.js";
import { validateMusicTiming } from "./music-timeline.js";

/**
 * 本地混剪（mixed_concat）口型/声画节奏对齐、同源硬跳剪修复、短尾镜防护与字幕绑定规划模块。
 * 原则：
 * 1) 全程本机按需信号测量（20ms 音频 RMS 包络 + 32×18 本地像素跳变检测），绝不向模型外发任何画面像素或未授权转写原文；
 * 2) 仅基于源音与配音词界/包络计算有证据的入点、timeAnchors 与淡入淡出，明确披露 lipSyncCertified=false（不声称音素同步）；
 * 3) 自动精修（render_project）仅限明确委托精剪/旁白口播成片改片或 activeContinuation，不干扰普通拼接、有声原音、片尾 logo/图卡/叠加尾镜与用户显式切点；
 * 4) 同源硬跳剪遮剪仅采用 Pi 显式选定的授权 cutawayInputs，绝不把任意无声输入槽盲目当成语义相关 B-roll；
 * 5) 严禁改动已认可或用户手改的字幕轨、严禁裁切或加速配音、严禁凭空造片；plan_mixed_cut 输出送 render_project 时严格无状态幂等。
 */

const SAMPLE_RATE = 8000;
const HOP_MS = 20;
const HOP_SAMPLES = (SAMPLE_RATE * HOP_MS) / 1000; // 160 samples = 20ms
const HOP_BYTES = HOP_SAMPLES * 2;
const ANALYSIS_TIMEOUT_MS = 60_000;

const MIN_SPEECH_ISLAND_MS = 80;
const MIN_PAUSE_GAP_MS = 160;
const SIGNIFICANT_OFFSET_MS = 140;
const MIN_RETIME_GAIN_MS = 60;

// 说话片段与静默停顿的受控自然倍速范围（比底层 0.25x–4.0x 更克制，避免机械变速观感）
const ACTIVE_MIN_SPEED = 0.72;
const ACTIVE_MAX_SPEED = 1.38;
const PAUSE_MIN_SPEED = 0.55;
const PAUSE_MAX_SPEED = 1.65;
const TAIL_MIN_SPEED = 0.68;
const TAIL_MAX_SPEED = 1.40;
const MIN_ANCHOR_SPAN_MS = 180;

// 同机位硬跳剪的 32×18 RGB 综合像素差阈值（实测同机位口播约 2–12，跨景别空镜约 40–60）
const SAME_CAMERA_JUMP_DELTA_MAX = 22;
const MIN_JUMP_GAP_MS = 120;
const MIN_REMAINING_AFTER_BRIDGE_MS = 1200;
const DEFAULT_BRIDGE_MS = 1500;
const MAX_MIXED_SEGMENTS = 24;

// 无意义短尾镜阈值：仅在多镜旁白成片（>= 4.5s）末段为无声无叠加视频且 < 1000ms 时介入
const SHORT_TAIL_MAX_MS = 1000;
const SHORT_TAIL_MIN_FILM_MS = 4500;
const SHORT_TAIL_MIN_PREV_MS = 1500;
const TARGET_BORROWED_TAIL_MS = 1500;

// 识别并拦阻模型把全片配音字幕拆成多条底部 text_patch 叠加
const BULK_SUBTITLE_TEXT_PATCH_MIN_COUNT = 6;
const BULK_SUBTITLE_TEXT_PATCH_MIN_COVERAGE = 0.4;

// 静音空镜非零有效窗选点阈值（纯本机 32×18 低清时序测量，无把握绝不移动正常静景或有意慢镜）
const MIN_BROLL_HEADROOM_MS = 400;
const BROLL_MIN_SHIFT_MS = 200;
const BROLL_BLACK_MEAN_LUMA_MAX = 8;
const BROLL_BLACK_MAX_LUMA_MAX = 18;
const BROLL_FREEZE_LUMA_MAD_MAX = 0.35;
const BROLL_FREEZE_RGB_MAD_MAX = 0.5;
const BROLL_FREEZE_MIN_MS = 400;
const BROLL_ACTIVE_MOTION_P75_MIN = 2.0;
const BROLL_ACTIVE_SPAN_MIN_MS = 1000;
const BROLL_ACTIVE_SPAN_MEAN_MAD_MIN = 1.8;
const BROLL_CUT_EDGE_MARGIN_MS = 120;
const MAX_BROLL_PROFILE_CACHE = 64;

export type SpeechConfidence = "high" | "medium" | "low" | "silent";

export interface SpeechIntervalMs {
  startMs: number;
  endMs: number;
}

export interface SpeechPauseMs {
  startMs: number;
  endMs: number;
  durationMs: number;
}

export interface AudioSpeechActivity {
  durationMs: number;
  peakDb: number;
  noiseFloorDb: number;
  dynamicRangeDb: number;
  speechConfidence: SpeechConfidence;
  firstOnsetMs: number | null;
  intervals: SpeechIntervalMs[];
  pauses: SpeechPauseMs[];
}

export interface DubSpeechProfile {
  durationMs: number;
  sourceKind: "word_boundaries_plus_envelope" | "envelope_only" | "word_boundaries_only" | "none";
  confidence: SpeechConfidence;
  firstOnsetMs: number | null;
  phrases: SpeechIntervalMs[];
  pauses: SpeechPauseMs[];
}

export type MixedVideoSegment = Extract<MixedConcatSegments[number], { kind: "video" }>;
export type MixedSegment = MixedConcatSegments[number];

export interface SegmentAlignmentReport {
  segmentIndex: number;
  inputSlot: number;
  status:
    | "aligned_with_anchors"
    | "aligned_inpoint"
    | "already_aligned"
    | "preserved_existing"
    | "keeps_original_audio"
    | "silent_source"
    | "insufficient_evidence"
    | "no_dub_speech_in_window";
  sourceSpeechConfidence: SpeechConfidence;
  sourceFirstOnsetMs: number | null;
  dubFirstOnsetMs: number | null;
  beforeOffsetMs: number | null;
  afterOffsetMs: number | null;
  appliedStartMs: number;
  anchorCount: number;
  reason: string;
  alternatives?: string[];
}

export interface JumpCutReport {
  betweenSegments: [number, number];
  cutTimelineMs: number;
  sourceInputSlot: number;
  sourceJumpMs: number;
  visualDeltaScore: number;
  repaired: boolean;
  bridgeInputSlot?: number;
  bridgeDurationMs?: number;
  reason: string;
  alternatives?: string[];
}

export interface TailShotReport {
  detected: boolean;
  originalTailDurationMs: number;
  repaired: boolean;
  strategy:
    | "none"
    | "absorbed_into_previous"
    | "extended_from_previous"
    | "preserved_locked"
    | "preserved_intentional"
    | "insufficient_source";
  finalTailDurationMs: number;
  reason: string;
  alternatives?: string[];
}

export interface SubtitlePlanReport {
  status: "already_bound" | "approved_ready" | "draft_pending_approval" | "needs_create_subtitles" | "no_narration";
  timelineOffsetMs: number;
  approvedTrackRef?: RevisionRef;
  draftTrackRef?: RevisionRef;
  manualEdited?: boolean;
  cueCount?: number;
  firstCueStartMs?: number;
  lastCueEndMs?: number;
  maxCueDurationMs?: number;
  bulkTextPatchesReplaced?: number;
  note: string;
}

export interface SilentBrollVisualInterval {
  startMs: number;
  endMs: number;
  durationMs: number;
}

export interface SilentBrollVisualProfile {
  evidenceStatus: "available" | "unavailable";
  unavailableReason?: string;
  durationMs: number;
  scannedEndMs: number;
  frameStepMs: number;
  activeMotionP75: number;
  blackIntervals: SilentBrollVisualInterval[];
  frozenIntervals: SilentBrollVisualInterval[];
  hardCuts: CutBoundaryDetail[];
}

export interface SilentBrollWindowReport {
  segmentIndex: number;
  inputSlot: number;
  status:
    | "shifted"
    | "kept_zero_clean"
    | "kept_weak_evidence"
    | "evidence_unavailable"
    | "preserved_constraint"
    | "insufficient_headroom";
  originalStartMs: number;
  appliedStartMs: number;
  durationMs: number;
  sourceDurationMs: number;
  reason: string;
  defectsAvoided?: string[];
}

export interface PlanMixedCutInput {
  workId: string;
  inputs: InputRef[];
  /** Pi 为遮剪同源跳剪显式提供的额外授权空镜/B-roll 列表（按 Pi 选定语义顺序优先采用，按需追加到 recommendedInputs 尾部）。 */
  cutawayInputs?: InputRef[];
  segments: Array<
    | {
        kind: "video";
        inputSlot: number;
        startMs: number;
        durationMs: number;
        originalGain?: number;
        fitMode?: "cover_crop" | "contain_pad" | "blur_backdrop";
        pictureSource?: { inputSlot: number; startMs: number };
        framing?: FramingPreset;
        timeAnchors?: VisualTimeAnchors;
        flipHorizontal?: boolean;
        /** 用户明确锁定精确切点时传 true，服务端绝不移动该段入点或时长。 */
        lockCut?: boolean;
      }
    | {
        kind: "image";
        inputSlot: number;
        durationMs: number;
        fitMode?: "cover_crop" | "contain_pad" | "blur_backdrop";
        kenBurns?: StillMotion;
        flipHorizontal?: boolean;
        lockCut?: boolean;
      }
  >;
  segmentIds?: string[];
  narration?: MixedConcatNarration;
  music?: Extract<RenderParameters, { assembly: "mixed_concat" }>["music"];
  audioMix?: MixedConcatAudioMix;
  subtitles?: RenderSubtitles;
  visualPatches?: MixedConcatVisualPatches;
  dataCards?: MixedConcatDataCards;
  fps?: RenderFrameRate;
  width?: number;
  height?: number;
  fitMode?: "cover_crop" | "contain_pad" | "blur_backdrop";
}

export interface PlanMixedCutResult {
  workId: string;
  lipSyncCertified: false;
  framesSentToModel: false;
  transcriptExposed: false;
  totalDurationMs: number;
  narrationStartMs: number | null;
  narrationDurationMs: number | null;
  recommendedInputs: InputRef[];
  recommendedParameters: Extract<RenderInputParameters, { assembly: "mixed_concat" }>;
  segmentAlignments: SegmentAlignmentReport[];
  jumpCuts: JumpCutReport[];
  tailShot: TailShotReport;
  subtitlePlan: SubtitlePlanReport;
  musicPlan?: MusicArrangementPlan;
  brollWindows?: SilentBrollWindowReport[];
  evidenceSummary: {
    alignedTalkingSegments: number;
    insufficientEvidenceSegments: number;
    jumpCutsDetected: number;
    jumpCutsRepaired: number;
    shortTailRepaired: boolean;
    meanBeforeOffsetMs: number | null;
    meanAfterOffsetMs: number | null;
    note: string;
  };
}

export { hasUserExplicitCutPoints, userForbidsAutoWindowAdjust };

/**
 * 纯结构化自动精剪启用判断（零自然语言关键词猜测）：
 * 只要结构化 cutConstraints 未禁止自动调窗（forbidsAutoWindow=false），即交由后续物理信号与参数门控决定。
 */
export function wantsNarratedAutoPolish(
  _text: string | undefined,
  cutConstraints?: Pick<ExplicitCutConstraints, "forbidsAutoWindow">,
): boolean {
  return !(cutConstraints?.forbidsAutoWindow ?? false);
}

/** 复用结构化字幕轴决策（零自然语言重扫）。 */
function resolvePlannerSubtitleDecision(
  subtitleDecision: AggregatedSubtitleDecision | undefined,
  _requestText: string | undefined,
): AggregatedSubtitleDecision {
  return subtitleDecision ?? {
    mode: "unspecified",
    requiresSubtitles: false,
    forbidsSubtitles: false,
    conflict: false,
    factsCorrupt: false,
  };
}

/** 过渡兼容导出：配乐编剪/选区/闪避由模型显式提交的结构化 music/audioMix 参数决定，不再重扫聊天原文。 */
export function userForbidsMusicArrangement(_text: string | undefined): boolean {
  return false;
}

export function hasUserExplicitMusicSelection(_text: string | undefined): boolean {
  return false;
}

export function userForbidsMusicDucking(_text: string | undefined): boolean {
  return false;
}

/** 纯本机 20ms RMS 音频包络分析（仅返回数值区间，绝不泄漏原声或转写文本）。 */
export async function measureAudioSpeechActivity(
  file: string,
  signal?: AbortSignal,
): Promise<AudioSpeechActivity> {
  const binsDb: number[] = await runInMediaLane("ffmpeg", async () => {
    const execScope = createExecutionSignal(signal, ANALYSIS_TIMEOUT_MS);
    const child = spawn("ffmpeg", [
      "-nostdin",
      "-v", "error",
      ...LOCAL_AV_MEDIA_FORMATS,
      ...LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
      "-i", file,
      "-vn",
      "-map", "0:a:0?",
      "-ac", "1",
      "-ar", String(SAMPLE_RATE),
      "-f", "s16le",
      "pipe:1",
    ], { signal: execScope.signal, stdio: ["ignore", "pipe", "ignore"] });

    const closed = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });

    const outDb: number[] = [];
    let pending = Buffer.alloc(0);
    const pushHop = (buf: Buffer, offset: number, sampleCount: number) => {
      if (sampleCount <= 0) return;
      let sumSq = 0;
      for (let i = 0; i < sampleCount; i++) {
        const s = buf.readInt16LE(offset + i * 2) / 32768;
        sumSq += s * s;
      }
      const rms = Math.sqrt(sumSq / sampleCount);
      outDb.push(Math.max(-90, 20 * Math.log10(Math.max(rms, 1e-6))));
    };

    const readAudio = async () => {
      for await (const chunk of child.stdout) {
        pending = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
        let offset = 0;
        while (offset + HOP_BYTES <= pending.length) {
          pushHop(pending, offset, HOP_SAMPLES);
          offset += HOP_BYTES;
        }
        if (offset > 0) pending = pending.subarray(offset);
      }
      if (pending.length >= HOP_BYTES / 2) {
        pushHop(pending, 0, Math.floor(pending.length / 2));
      }
    };

    try {
      const [code] = await Promise.all([closed, readAudio()]);
      if (signal?.aborted) throw createAbortError(signal);
      if (execScope.timedOut()) throw execScope.signal.reason;
      return code === 0 ? outDb : [];
    } catch (error) {
      if (signal?.aborted) throw createAbortError(signal);
      throw error;
    } finally {
      execScope.cleanup();
      if (child.exitCode === null && !child.killed) child.kill();
    }
  }, signal);

  return analyzeSpeechBinsDb(binsDb);
}

/** 从 20ms dB 包络数组提取有效发声区间、停顿与语音置信度（纯函数便于精确单测）。 */
export function analyzeSpeechBinsDb(binsDb: readonly number[]): AudioSpeechActivity {
  const durationMs = binsDb.length * HOP_MS;
  if (binsDb.length === 0) {
    return {
      durationMs: 0,
      peakDb: -90,
      noiseFloorDb: -90,
      dynamicRangeDb: 0,
      speechConfidence: "silent",
      firstOnsetMs: null,
      intervals: [],
      pauses: [],
    };
  }
  const sorted = [...binsDb].sort((a, b) => a - b);
  const peakDb = sorted[sorted.length - 1]!;
  const noiseFloorDb = sorted[Math.floor(sorted.length * 0.15)]!;
  const dynamicRangeDb = Number((peakDb - noiseFloorDb).toFixed(1));
  if (peakDb < -45) {
    return {
      durationMs,
      peakDb: Number(peakDb.toFixed(1)),
      noiseFloorDb: Number(noiseFloorDb.toFixed(1)),
      dynamicRangeDb,
      speechConfidence: "silent",
      firstOnsetMs: null,
      intervals: [],
      pauses: [],
    };
  }
  // 有声但动态范围极窄（< 6 dB，如恒定纯音、持续机械底噪或压缩过度的稳态背景乐）：标为 low，绝不误判为静音或口播人声
  if (dynamicRangeDb < 6) {
    return {
      durationMs,
      peakDb: Number(peakDb.toFixed(1)),
      noiseFloorDb: Number(noiseFloorDb.toFixed(1)),
      dynamicRangeDb,
      speechConfidence: "low",
      firstOnsetMs: null,
      intervals: [],
      pauses: [],
    };
  }

  let threshDb = Math.max(-42, Math.min(-22, peakDb - 24));
  if (noiseFloorDb > -50) {
    threshDb = Math.max(threshDb, noiseFloorDb + 6);
  }
  const active = binsDb.map(db => db >= threshDb);

  // 合并短于 160ms 的字内气口凹陷，避免把单个连续词切碎
  const minPauseBins = Math.max(1, Math.round(MIN_PAUSE_GAP_MS / HOP_MS));
  for (let i = 0; i < active.length; ) {
    if (!active[i]) {
      let j = i;
      while (j < active.length && !active[j]) j++;
      if (i > 0 && j < active.length && j - i < minPauseBins) {
        for (let k = i; k < j; k++) active[k] = true;
      }
      i = j;
    } else {
      i++;
    }
  }

  const intervals: SpeechIntervalMs[] = [];
  for (let i = 0; i < active.length; ) {
    if (active[i]) {
      let j = i;
      while (j < active.length && active[j]) j++;
      const startMs = i * HOP_MS;
      const endMs = j * HOP_MS;
      if (endMs - startMs >= MIN_SPEECH_ISLAND_MS) {
        intervals.push({ startMs, endMs });
      }
      i = j;
    } else {
      i++;
    }
  }

  const pauses: SpeechPauseMs[] = [];
  for (let i = 1; i < intervals.length; i++) {
    const startMs = intervals[i - 1]!.endMs;
    const endMs = intervals[i]!.startMs;
    if (endMs - startMs >= MIN_PAUSE_GAP_MS) {
      pauses.push({ startMs, endMs, durationMs: endMs - startMs });
    }
  }

  const activeMs = intervals.reduce((sum, iv) => sum + (iv.endMs - iv.startMs), 0);
  const activeRatio = durationMs > 0 ? activeMs / durationMs : 0;
  const firstOnsetMs = intervals[0]?.startMs ?? null;

  // 恒定音乐/持续底噪（动态范围小且无停顿调制）标为 low，绝不当作人声口播对齐
  let speechConfidence: SpeechConfidence;
  if (intervals.length === 0) {
    speechConfidence = "silent";
  } else if (dynamicRangeDb < 8 && activeRatio > 0.92 && pauses.length === 0) {
    speechConfidence = "low";
  } else if (dynamicRangeDb >= 12 && (pauses.length >= 1 || (firstOnsetMs !== null && firstOnsetMs >= 140) || activeRatio < 0.92)) {
    speechConfidence = "high";
  } else if (dynamicRangeDb >= 8 && activeRatio < 0.96) {
    speechConfidence = "medium";
  } else {
    speechConfidence = "low";
  }

  return {
    durationMs,
    peakDb: Number(peakDb.toFixed(1)),
    noiseFloorDb: Number(noiseFloorDb.toFixed(1)),
    dynamicRangeDb,
    speechConfidence,
    firstOnsetMs,
    intervals,
    pauses,
  };
}

/** 结合配音词边界与本机声学包络构造精确语流分句与停顿轮廓。 */
export function buildDubSpeechProfile(
  durationMs: number,
  envelope: AudioSpeechActivity | null,
  words?: readonly SpeechBoundary[],
): DubSpeechProfile {
  const usableWords = (words ?? []).filter(w => w.durationMs > 0 && w.offsetMs >= 0 && w.offsetMs < durationMs);
  if (usableWords.length > 0) {
    const sortedWords = [...usableWords].sort((a, b) => a.offsetMs - b.offsetMs);
    const rawPhrases: SpeechIntervalMs[] = [];
    let curStart = sortedWords[0]!.offsetMs;
    let curEnd = Math.min(durationMs, sortedWords[0]!.offsetMs + sortedWords[0]!.durationMs);
    for (let i = 1; i < sortedWords.length; i++) {
      const w = sortedWords[i]!;
      const wEnd = Math.min(durationMs, w.offsetMs + w.durationMs);
      if (w.offsetMs - curEnd >= MIN_PAUSE_GAP_MS) {
        rawPhrases.push({ startMs: curStart, endMs: curEnd });
        curStart = w.offsetMs;
        curEnd = wEnd;
      } else {
        curEnd = Math.max(curEnd, wEnd);
      }
    }
    rawPhrases.push({ startMs: curStart, endMs: curEnd });

    // 用真实声学包络修正 TTS 词边界常见前导静音（如 offsetMs=95ms 实际起声在 200ms）
    const envIntervals = envelope?.speechConfidence === "high" || envelope?.speechConfidence === "medium"
      ? envelope.intervals
      : [];
    const refined = rawPhrases.map(phrase => {
      if (!envIntervals.length) return phrase;
      const overlapping = envIntervals.filter(iv => iv.endMs > phrase.startMs && iv.startMs < phrase.endMs);
      if (!overlapping.length) return phrase;
      const firstEnvStart = overlapping[0]!.startMs;
      const lastEnvEnd = overlapping[overlapping.length - 1]!.endMs;
      const refinedStart = firstEnvStart > phrase.startMs && firstEnvStart - phrase.startMs <= 280
        ? firstEnvStart
        : phrase.startMs;
      const refinedEnd = lastEnvEnd < phrase.endMs && phrase.endMs - lastEnvEnd <= 240
        ? Math.max(refinedStart + 80, lastEnvEnd)
        : phrase.endMs;
      return { startMs: refinedStart, endMs: refinedEnd };
    });

    const pauses: SpeechPauseMs[] = [];
    for (let i = 1; i < refined.length; i++) {
      const s = refined[i - 1]!.endMs;
      const e = refined[i]!.startMs;
      if (e - s >= MIN_PAUSE_GAP_MS) pauses.push({ startMs: s, endMs: e, durationMs: e - s });
    }
    return {
      durationMs,
      sourceKind: envIntervals.length ? "word_boundaries_plus_envelope" : "word_boundaries_only",
      confidence: "high",
      firstOnsetMs: refined[0]?.startMs ?? null,
      phrases: refined,
      pauses,
    };
  }

  if (envelope && (envelope.speechConfidence === "high" || envelope.speechConfidence === "medium")) {
    return {
      durationMs,
      sourceKind: "envelope_only",
      confidence: envelope.speechConfidence,
      firstOnsetMs: envelope.firstOnsetMs,
      phrases: envelope.intervals,
      pauses: envelope.pauses,
    };
  }

  return {
    durationMs,
    sourceKind: "none",
    confidence: envelope?.speechConfidence ?? "silent",
    firstOnsetMs: null,
    phrases: [],
    pauses: [],
  };
}

/** 截取落在指定段成片窗口内的配音语流区间（转换为段内相对毫秒 0..durationMs）。 */
function clipDubPhrasesToSegment(
  dubProfile: DubSpeechProfile,
  segTimelineStartMs: number,
  segDurationMs: number,
  narrationStartMs: number,
): SpeechIntervalMs[] {
  const winStart = segTimelineStartMs - narrationStartMs;
  const winEnd = winStart + segDurationMs;
  const out: SpeechIntervalMs[] = [];
  for (const phrase of dubProfile.phrases) {
    const overlapStart = Math.max(phrase.startMs, winStart);
    const overlapEnd = Math.min(phrase.endMs, winEnd);
    if (overlapEnd - overlapStart >= MIN_SPEECH_ISLAND_MS) {
      out.push({
        startMs: Math.round(overlapStart - winStart),
        endMs: Math.round(overlapEnd - winStart),
      });
    }
  }
  return out;
}

/** 在分段重定时锚点上对目标相对毫秒做线性插值（用于计算对齐后残差）。 */
function mapTargetToSource(anchors: readonly VisualTimeAnchor[], targetMs: number): number {
  const first = anchors[0]!;
  const last = anchors[anchors.length - 1]!;
  if (targetMs <= first.targetMs) return first.sourceMs;
  if (targetMs >= last.targetMs) return last.sourceMs;
  for (let i = 1; i < anchors.length; i++) {
    const a = anchors[i - 1]!;
    const b = anchors[i]!;
    if (targetMs <= b.targetMs) {
      const ratio = (targetMs - a.targetMs) / (b.targetMs - a.targetMs);
      return a.sourceMs + (b.sourceMs - a.sourceMs) * ratio;
    }
  }
  return last.sourceMs;
}

export interface AlignSegmentOptions {
  segmentIndex: number;
  segment: MixedVideoSegment;
  timelineStartMs: number;
  narrationStartMs: number;
  sourceDurationMs: number;
  sourceFps: number;
  targetFps: number;
  sourceActivity: AudioSpeechActivity | null;
  dubProfile: DubSpeechProfile;
  locked: boolean;
}

/**
 * 基于源视频实测语音包络与配音语流轮廓，为单段静音口播镜头计算有证据的入点与分段 timeAnchors。
 * - 不修改 durationMs、不修改配音、不越过源视频可用边界；
 * - 严格按 validateTimeAnchors 约束校验并限制自然人声倍速；
 * - 缺证据时保守不硬改并返回可执行替代方案。
 */
export function alignTalkingSegmentToDub(options: AlignSegmentOptions): {
  segment: MixedVideoSegment;
  report: SegmentAlignmentReport;
} {
  const {
    segmentIndex,
    segment,
    timelineStartMs,
    narrationStartMs,
    sourceDurationMs,
    sourceFps,
    targetFps,
    sourceActivity,
    dubProfile,
    locked,
  } = options;
  const visSlot = segment.pictureSource?.inputSlot ?? segment.inputSlot;
  const requestedStartMs = segment.pictureSource?.startMs ?? segment.startMs;

  const baseReport = (
    status: SegmentAlignmentReport["status"],
    reason: string,
    extra: Partial<SegmentAlignmentReport> = {},
  ): SegmentAlignmentReport => ({
    segmentIndex,
    inputSlot: visSlot,
    status,
    sourceSpeechConfidence: sourceActivity?.speechConfidence ?? "silent",
    sourceFirstOnsetMs: sourceActivity?.firstOnsetMs ?? null,
    dubFirstOnsetMs: null,
    beforeOffsetMs: null,
    afterOffsetMs: null,
    appliedStartMs: requestedStartMs,
    anchorCount: segment.timeAnchors?.length ?? 0,
    reason,
    ...extra,
  });

  if (locked || (segment.timeAnchors && segment.timeAnchors.length >= 2)) {
    return {
      segment,
      report: baseReport(
        "preserved_existing",
        locked ? "该段已被用户或参数锁定切点，保留原入点与时序。" : "该段已显式提供 timeAnchors，原样保留。",
      ),
    };
  }
  if ((segment.originalGain ?? 1) > 0) {
    return {
      segment,
      report: baseReport("keeps_original_audio", "该段保留原声（originalGain > 0），不重定时画面以免与原声脱节。"),
    };
  }
  if (!sourceActivity || sourceActivity.speechConfidence === "silent") {
    return {
      segment,
      report: baseReport("silent_source", "源视频无有效人声轨（空镜或无声画面），按原 1x 节奏保留。", {
        alternatives: ["将该段作为空镜/B-roll 使用，或更换带有可测原声的口播原片进行节奏对齐。"],
      }),
    };
  }
  if (sourceActivity.speechConfidence === "low") {
    return {
      segment,
      report: baseReport("insufficient_evidence", "源音频缺乏清晰语音停顿起伏（疑似纯配乐或连续环境噪），不强行生成 timeAnchors。", {
        alternatives: [
          "保持原 1x 画面并依靠自然停顿切入空镜；",
          "若该镜头确为口播且无原声起伏，可结合获授权抽帧人工确认起止并显式传入 timeAnchors。",
        ],
      }),
    };
  }
  if (dubProfile.confidence === "silent" || dubProfile.confidence === "low" || dubProfile.phrases.length === 0) {
    return {
      segment,
      report: baseReport("insufficient_evidence", "配音轨缺少可用词界或清晰发声包络，无法计算有证据的对齐锚点。", {
        alternatives: ["先通过配音词界或清晰旁白生成字幕边界，再重新规划口型节奏。"],
      }),
    };
  }

  const dubPhrases = clipDubPhrasesToSegment(dubProfile, timelineStartMs, segment.durationMs, narrationStartMs);
  if (dubPhrases.length === 0) {
    return {
      segment,
      report: baseReport("no_dub_speech_in_window", "该镜头对应时间段内无配音发声（处于留白/停顿），无需重定时。"),
    };
  }

  const firstDub = dubPhrases[0]!;
  // 在请求入点局部邻域内找对应有效发声段（要求单段发声持续 >120ms 且优先匹配距离 requestedStartMs + firstDub.startMs 最近者，保证不动点幂等）
  const searchMinMs = requestedStartMs === 0 ? 0 : Math.max(0, requestedStartMs - 900);
  const searchMaxMs = requestedStartMs === 0
    ? Math.min(sourceDurationMs, Math.max(3200, firstDub.startMs + 900))
    : Math.min(sourceDurationMs, Math.max(requestedStartMs + 2200, requestedStartMs + firstDub.startMs + 900));
  const candidateSrcPhrases = sourceActivity.intervals.filter(
    iv => iv.endMs - iv.startMs > 120 && iv.endMs > requestedStartMs + 120 && iv.startMs >= searchMinMs && iv.startMs <= searchMaxMs,
  );
  if (candidateSrcPhrases.length === 0) {
    return {
      segment,
      report: baseReport(
        "insufficient_evidence",
        `源视频在入点邻域（${searchMinMs}–${searchMaxMs}ms）未检测到清晰发声起点，未强行改写入点或锚点。`,
        {
          dubFirstOnsetMs: firstDub.startMs,
          alternatives: [
            `核对源素材实际发声区间（首个发声在 ${sourceActivity.firstOnsetMs ?? "未知"}ms）并调整 startMs；`,
            "或将该句切换至已授权空镜/B-roll，避免错句硬对口型。",
          ],
        },
      ),
    };
  }

  const effectiveStartOf = (iv: { startMs: number; endMs: number }): number =>
    firstDub.startMs === 0 && iv.startMs < requestedStartMs && iv.endMs > requestedStartMs + 120
      ? requestedStartMs
      : iv.startMs;
  const targetOnsetMs = requestedStartMs + firstDub.startMs;
  let firstSrc = candidateSrcPhrases[0]!;
  let bestDist = Math.abs(effectiveStartOf(firstSrc) - targetOnsetMs);
  for (let i = 1; i < candidateSrcPhrases.length; i++) {
    const cand = candidateSrcPhrases[i]!;
    const dist = Math.abs(effectiveStartOf(cand) - targetOnsetMs);
    if (dist < bestDist) {
      firstSrc = cand;
      bestDist = dist;
    }
  }
  const effectiveFirstSrcStart = effectiveStartOf(firstSrc);
  const beforeOffsetMs = Math.round(Math.abs((effectiveFirstSrcStart - requestedStartMs) - firstDub.startMs));

  const rawAlignedStartMs = Math.round(effectiveFirstSrcStart - firstDub.startMs);
  const minNeededSourceSpan = Math.round(segment.durationMs * ACTIVE_MIN_SPEED);
  const maxAllowedStartMs = Math.max(0, sourceDurationMs - minNeededSourceSpan);
  if (rawAlignedStartMs > maxAllowedStartMs) {
    return {
      segment,
      report: baseReport(
        "insufficient_evidence",
        `对齐首声需从 ${rawAlignedStartMs}ms 起切，但源素材剩余时长不足以覆盖本段 ${segment.durationMs}ms。`,
        {
          sourceFirstOnsetMs: firstSrc.startMs,
          dubFirstOnsetMs: firstDub.startMs,
          beforeOffsetMs,
          alternatives: [
            "缩短该口播镜头时长并在停顿处切入已授权空镜/B-roll；",
            "或更换更长的同角色口播备选镜头。",
          ],
        },
      ),
    };
  }

  const alignedStartMs = Math.max(0, rawAlignedStartMs);
  const availableSourceMs = sourceDurationMs - alignedStartMs;
  const minStepTargetMs = Math.max(MIN_ANCHOR_SPAN_MS, Math.ceil(2000 / Math.max(targetFps, 1)));
  const minStepSourceMs = Math.max(MIN_ANCHOR_SPAN_MS, Math.ceil(2000 / Math.max(sourceFps, 1)));

  const srcTailPhrases = sourceActivity.intervals
    .filter(iv => iv.endMs > alignedStartMs + 120 && iv.startMs - alignedStartMs <= Math.round(segment.durationMs * ACTIVE_MAX_SPEED))
    .map(iv => ({
      startMs: Math.max(iv.startMs, alignedStartMs),
      endMs: iv.endMs,
    }));
  const pairCount = Math.min(srcTailPhrases.length, dubPhrases.length);

  type AnchorCandidate = { sourceMs: number; targetMs: number; isActivePhraseEnd: boolean };
  const rawControlPoints: AnchorCandidate[] = [];
  for (let k = 0; k < pairCount; k++) {
    const sp = srcTailPhrases[k]!;
    const dp = dubPhrases[k]!;
    const relSrcStart = Math.round(sp.startMs - alignedStartMs);
    const relSrcEnd = Math.round(sp.endMs - alignedStartMs);
    if (dp.startMs > 0 && dp.startMs < segment.durationMs && relSrcStart > 0 && relSrcStart < availableSourceMs) {
      rawControlPoints.push({ sourceMs: relSrcStart, targetMs: dp.startMs, isActivePhraseEnd: false });
    }
    if (dp.endMs > 0 && dp.endMs < segment.durationMs && relSrcEnd > 0 && relSrcEnd < availableSourceMs) {
      rawControlPoints.push({ sourceMs: relSrcEnd, targetMs: dp.endMs, isActivePhraseEnd: true });
    }
  }

  const accepted: VisualTimeAnchor[] = [{ sourceMs: 0, targetMs: 0 }];
  for (const pt of rawControlPoints) {
    if (accepted.length >= MAX_VISUAL_TIME_ANCHORS - 1) break;
    const prev = accepted[accepted.length - 1]!;
    const ds = pt.sourceMs - prev.sourceMs;
    const dt = pt.targetMs - prev.targetMs;
    if (ds < minStepSourceMs || dt < minStepTargetMs) continue;
    const remDt = segment.durationMs - pt.targetMs;
    const remAvailableSrc = availableSourceMs - pt.sourceMs;
    if (remDt < minStepTargetMs || remAvailableSrc < Math.round(remDt * TAIL_MIN_SPEED)) continue;
    const speed = ds / dt;
    const minSpd = pt.isActivePhraseEnd ? ACTIVE_MIN_SPEED : PAUSE_MIN_SPEED;
    const maxSpd = pt.isActivePhraseEnd ? ACTIVE_MAX_SPEED : PAUSE_MAX_SPEED;
    if (speed < minSpd || speed > maxSpd) continue;
    accepted.push({ sourceMs: pt.sourceMs, targetMs: pt.targetMs });
  }

  const lastAccepted = accepted[accepted.length - 1]!;
  const tailDt = segment.durationMs - lastAccepted.targetMs;
  const idealTailDs = Math.min(
    availableSourceMs - lastAccepted.sourceMs,
    Math.max(Math.round(tailDt * TAIL_MIN_SPEED), Math.min(tailDt, Math.round(tailDt * TAIL_MAX_SPEED))),
  );
  let candidateAnchors: VisualTimeAnchor[] | null = null;
  if (tailDt >= minStepTargetMs && idealTailDs >= minStepSourceMs && idealTailDs / tailDt >= TAIL_MIN_SPEED && idealTailDs / tailDt <= TAIL_MAX_SPEED) {
    const finalAnchors: VisualTimeAnchor[] = [
      ...accepted,
      { sourceMs: lastAccepted.sourceMs + idealTailDs, targetMs: segment.durationMs },
    ];
    try {
      validateTimeAnchors(finalAnchors, segment.durationMs, targetFps, {
        sourceAvailableMs: availableSourceMs,
        sourceFps,
        segmentStartMs: timelineStartMs,
      });
      candidateAnchors = finalAnchors;
    } catch {
      candidateAnchors = null;
    }
  }

  const evalMeanError = (startMs: number, anchors: readonly VisualTimeAnchor[] | null): number => {
    if (pairCount === 0) return beforeOffsetMs;
    let sum = 0;
    let cnt = 0;
    for (let k = 0; k < pairCount; k++) {
      const sp = srcTailPhrases[k]!;
      const dp = dubPhrases[k]!;
      const mappedStart = anchors ? startMs + mapTargetToSource(anchors, dp.startMs) : startMs + dp.startMs;
      sum += Math.abs(mappedStart - sp.startMs);
      cnt++;
      if (dp.endMs < segment.durationMs) {
        const mappedEnd = anchors ? startMs + mapTargetToSource(anchors, dp.endMs) : startMs + dp.endMs;
        sum += Math.abs(mappedEnd - sp.endMs);
        cnt++;
      }
    }
    return Math.round(sum / Math.max(1, cnt));
  };

  const beforeMeanErr = evalMeanError(requestedStartMs, null);
  const canUsePlainAligned = alignedStartMs + segment.durationMs <= sourceDurationMs;
  const plainAlignedErr = canUsePlainAligned ? evalMeanError(alignedStartMs, null) : Infinity;
  const anchoredErr = candidateAnchors ? evalMeanError(alignedStartMs, candidateAnchors) : Infinity;

  const isNonIdentityAnchors = Boolean(
    candidateAnchors
    && (candidateAnchors.length > 2 || candidateAnchors[1]!.sourceMs !== candidateAnchors[1]!.targetMs),
  );

  if (
    candidateAnchors
    && isNonIdentityAnchors
    && anchoredErr <= 900
    && (anchoredErr + MIN_RETIME_GAIN_MS <= plainAlignedErr || !canUsePlainAligned)
    && (anchoredErr + 80 < beforeMeanErr || (alignedStartMs !== requestedStartMs && anchoredErr <= beforeMeanErr))
  ) {
    const updated: MixedVideoSegment = segment.pictureSource
      ? { ...segment, pictureSource: { ...segment.pictureSource, startMs: alignedStartMs }, timeAnchors: candidateAnchors as VisualTimeAnchors }
      : { ...segment, startMs: alignedStartMs, timeAnchors: candidateAnchors as VisualTimeAnchors };
    return {
      segment: updated,
      report: baseReport(
        "aligned_with_anchors",
        `已依据源音与配音语流包络对齐入点至 ${alignedStartMs}ms 并生成 ${candidateAnchors.length} 组相对时间锚点（平均起止偏差 ${beforeMeanErr}ms → ${anchoredErr}ms；仅重定时画面节奏，非音素口型认证）。`,
        {
          sourceFirstOnsetMs: firstSrc.startMs,
          dubFirstOnsetMs: firstDub.startMs,
          beforeOffsetMs: beforeMeanErr,
          afterOffsetMs: anchoredErr,
          appliedStartMs: alignedStartMs,
          anchorCount: candidateAnchors.length,
        },
      ),
    };
  }

  if (
    canUsePlainAligned
    && plainAlignedErr <= 900
    && Math.abs(alignedStartMs - requestedStartMs) >= SIGNIFICANT_OFFSET_MS
    && plainAlignedErr + 80 < beforeMeanErr
  ) {
    const updated: MixedVideoSegment = segment.pictureSource
      ? { ...segment, pictureSource: { ...segment.pictureSource, startMs: alignedStartMs } }
      : { ...segment, startMs: alignedStartMs };
    return {
      segment: updated,
      report: baseReport(
        "aligned_inpoint",
        `已依据源音首声（${firstSrc.startMs}ms）与配音起声（${firstDub.startMs}ms）将入点调整为 ${alignedStartMs}ms（平均偏差 ${beforeMeanErr}ms → ${plainAlignedErr}ms）。`,
        {
          sourceFirstOnsetMs: firstSrc.startMs,
          dubFirstOnsetMs: firstDub.startMs,
          beforeOffsetMs: beforeMeanErr,
          afterOffsetMs: plainAlignedErr,
          appliedStartMs: alignedStartMs,
          anchorCount: 0,
        },
      ),
    };
  }

  if (beforeOffsetMs < SIGNIFICANT_OFFSET_MS) {
    return {
      segment,
      report: baseReport("already_aligned", `源音与配音首声偏差仅 ${beforeOffsetMs}ms，保持原入点与 1x 播放。`, {
        sourceFirstOnsetMs: firstSrc.startMs,
        dubFirstOnsetMs: firstDub.startMs,
        beforeOffsetMs: beforeMeanErr,
        afterOffsetMs: beforeMeanErr,
        appliedStartMs: requestedStartMs,
      }),
    };
  }

  return {
    segment,
    report: baseReport(
      "insufficient_evidence",
      `源音与配音语速差超出自然口播重定时范围（${ACTIVE_MIN_SPEED}x–${ACTIVE_MAX_SPEED}x）或源余量不足，保持原片段不强行拉扯。`,
      {
        sourceFirstOnsetMs: firstSrc.startMs,
        dubFirstOnsetMs: firstDub.startMs,
        beforeOffsetMs: beforeMeanErr,
        afterOffsetMs: beforeMeanErr,
        appliedStartMs: requestedStartMs,
        alternatives: [
          "按配音停顿拆段并在错位句切入已授权空镜/B-roll；",
          "或调整该口播镜头在时间线上的覆盖时长以匹配源音句长。",
        ],
      },
    ),
  };
}

/** 标准化字幕/配音文本用于本机内容重合度核验（去除空白与标点，绝不外发或记录原文）。 */
function normalizeTextForSubtitleMatch(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, "");
}

/** 核验单条底部 text_patch 文案是否实质对应真实配音原稿、词界或已有字幕轨（用于区分模拟字幕与底部数据卡/产品说明）。 */
function patchTextMatchesNarration(patchText: string, normalizedRefs: readonly string[]): boolean {
  const normPatch = normalizeTextForSubtitleMatch(patchText);
  const chars = [...normPatch];
  if (chars.length < 2) return false;
  for (const ref of normalizedRefs) {
    if (ref.includes(normPatch)) return true;
  }
  if (chars.length < 3) return false;
  let matchedBigrams = 0;
  const totalBigrams = chars.length - 1;
  for (let i = 0; i < totalBigrams; i++) {
    const bg = `${chars[i]!}${chars[i + 1]!}`;
    if (normalizedRefs.some(ref => ref.includes(bg))) matchedBigrams++;
  }
  return matchedBigrams / totalBigrams >= 0.55;
}

/** 识别模拟全片底部字幕的 text_patch（保留角标、标题、局改硬字幕恢复等合理贴片）。 */
export function isSubtitleLikeBottomTextPatch(patch: MixedConcatVisualPatch): boolean {
  if (patch.kind !== "text_patch") return false;
  if (patch.endMs - patch.startMs > 8500) return false;
  if (!patch.keyframes.length) return false;
  return patch.keyframes.every(kf => kf.y >= 0.72 && kf.width >= 0.35 && kf.height <= 0.24);
}

/**
 * 仅在存在真实配音文本证据（配音原稿/词界/本作品已有字幕轨）且多条底部 text_patch 的文案与配音内容实质吻合时，
 * 才判定为批量底部模拟字幕；文案不相符的底部数据卡、产品参数或说明条一律原样保留，绝不仅凭几何位置误删。
 */
export function detectBulkSubtitleTextPatches(
  patches: readonly MixedConcatVisualPatch[] | undefined,
  totalDurationMs: number,
  narrationReferenceTexts: readonly string[] = [],
): { isBulkEmulation: boolean; indices: Set<number>; coverageRatio: number } {
  const indices = new Set<number>();
  if (!patches?.length || totalDurationMs <= 0) {
    return { isBulkEmulation: false, indices, coverageRatio: 0 };
  }
  const normalizedRefs = narrationReferenceTexts
    .map(normalizeTextForSubtitleMatch)
    .filter(text => [...text].length >= 4);
  if (normalizedRefs.length === 0) {
    return { isBulkEmulation: false, indices, coverageRatio: 0 };
  }
  const matchedBottomDialogues: Array<{ idx: number; startMs: number; endMs: number }> = [];
  for (const [idx, patch] of patches.entries()) {
    if (
      patch.kind === "text_patch"
      && typeof patch.text === "string"
      && isSubtitleLikeBottomTextPatch(patch)
      && patchTextMatchesNarration(patch.text, normalizedRefs)
    ) {
      matchedBottomDialogues.push({ idx, startMs: patch.startMs, endMs: patch.endMs });
    }
  }
  if (matchedBottomDialogues.length < BULK_SUBTITLE_TEXT_PATCH_MIN_COUNT) {
    return { isBulkEmulation: false, indices, coverageRatio: 0 };
  }
  matchedBottomDialogues.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  let coveredMs = 0;
  let lastEnd = 0;
  let sequentialCount = 0;
  for (const item of matchedBottomDialogues) {
    if (item.startMs >= lastEnd - 250) sequentialCount++;
    const effectiveStart = Math.max(item.startMs, lastEnd);
    if (item.endMs > effectiveStart) coveredMs += item.endMs - effectiveStart;
    lastEnd = Math.max(lastEnd, item.endMs);
  }
  const coverageRatio = coveredMs / totalDurationMs;
  const isBulkEmulation =
    sequentialCount >= BULK_SUBTITLE_TEXT_PATCH_MIN_COUNT - 1
    && coverageRatio >= BULK_SUBTITLE_TEXT_PATCH_MIN_COVERAGE;
  if (isBulkEmulation) {
    for (const item of matchedBottomDialogues) indices.add(item.idx);
  }
  return { isBulkEmulation, indices, coverageRatio };
}

interface VerifiedSlotRef {
  slot: number;
  blobId: string;
  digest: string;
  /** 仅针对已核 artifact_revision 记录修订摘要，用于保留历史同修订物理锁（绝不用于视觉证据授权）。 */
  revisionDigest?: string;
  contentVersionKey: string;
  mimeType: string;
  filePath: string;
  dub?: { text: string; boundaries: SpeechBoundary[] };
}

interface ResolvedSlotMedia extends VerifiedSlotRef {
  kind: "video" | "audio" | "image";
  durationMs: number;
  hasAudio: boolean;
  fps: number;
  activity?: AudioSpeechActivity | null;
}

/**
 * 核实全部输入槽的归属边界（owner / conversation / work / revision digest），不触发任何 FFmpeg 解码。
 * 跨账号、跨会话、跨作品专属产物或过期 digest 一律立即拒绝。
 * 仅当同工程多操作渲染已验证某视频槽指向前置视频输出（futureVideoSlots）时放行该未来槽，绝不当真实素材探测或伪造收据；
 * 单调 plan_mixed_cut 不传 futureVideoSlots，继续严格拒绝未生成输入。
 */
function verifyInputSlots(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  scope: { ownerId: string; conversationId: string },
  workId: string,
  inputs: readonly InputRef[],
  futureVideoSlots?: ReadonlySet<number>,
): Map<number, VerifiedSlotRef> {
  const verified = new Map<number, VerifiedSlotRef>();
  for (const [slot, ref] of inputs.entries()) {
    let blobId: string;
    let dub: VerifiedSlotRef["dub"] | undefined;
    if (ref.kind === "blob") {
      blobId = ref.blobId;
      const blob = blobs.get(scope.ownerId, blobId);
      if (blob.conversation_id !== scope.conversationId) {
        throw new AgentToolError("NOT_FOUND", `第 ${slot + 1} 个素材文件不属于当前会话。`);
      }
      if (ref.digest !== blob.digest) {
        throw new AgentToolError("STALE_REVISION", `第 ${slot + 1} 个素材文件摘要不匹配，请使用最新核实的文件引用。`);
      }
      // 严禁借裸 blobId 跨作品引用仅属于本会话另一作品的专属产物（覆盖 artifacts 与 production_operations 两条落库来源）
      const ownerWorks = db.prepare(
        `SELECT DISTINCT work_id FROM (
           SELECT a.work_id AS work_id
           FROM artifact_revisions r
           JOIN artifacts a ON a.id = r.artifact_id
           WHERE a.owner_id = ? AND a.conversation_id = ?
             AND json_extract(r.content_json, '$.format') = 'media'
             AND json_extract(r.content_json, '$.blobId') = ?
           UNION
           SELECT pr.work_id AS work_id
           FROM production_operations po
           JOIN production_runs pr ON pr.id = po.run_id
           WHERE pr.owner_id = ? AND pr.conversation_id = ?
             AND po.output_blob_id = ?
         )`,
      ).pluck().all(
        scope.ownerId, scope.conversationId, blobId,
        scope.ownerId, scope.conversationId, blobId,
      ) as Array<string | null>;
      if (
        ownerWorks.length > 0
        && !ownerWorks.includes(null)
        && !ownerWorks.includes(workId)
      ) {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", `第 ${slot + 1} 个素材归属其他作品，不能跨作品混剪。`);
      }
      blobs.verify(blob);
      verified.set(slot, {
        slot,
        blobId,
        digest: blob.digest,
        contentVersionKey: `blob:${blobId}:${blob.digest}`,
        mimeType: blob.mime_type,
        filePath: blobs.filePath(blob.digest),
      });
    } else if (ref.kind === "artifact_revision") {
      const art = getArtifactRow(db, scope.ownerId, ref.artifactId);
      if (!art || art.conversation_id !== scope.conversationId) {
        throw new AgentToolError("NOT_FOUND", `第 ${slot + 1} 个素材修订不存在或不属于当前会话。`);
      }
      const rev = getRevisionRow(db, ref.artifactId, ref.revisionId);
      if (!rev) throw new AgentToolError("NOT_FOUND", `第 ${slot + 1} 个素材修订不存在。`);
      let effectiveWorkId = art.work_id;
      if (effectiveWorkId === null && rev.run_id) {
        const runRow = db.prepare("SELECT work_id FROM production_runs WHERE id = ? AND owner_id = ?")
          .get(rev.run_id, scope.ownerId) as { work_id: string | null } | undefined;
        effectiveWorkId = runRow?.work_id ?? null;
      }
      if (effectiveWorkId !== null && effectiveWorkId !== workId) {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", `第 ${slot + 1} 个素材属于其他作品，不能跨作品混剪。`);
      }
      if (rev.digest !== ref.digest) {
        throw new AgentToolError("STALE_REVISION", `第 ${slot + 1} 个素材修订摘要不匹配，请使用最新核实的修订。`);
      }
      const content = rowToArtifactRevision(rev).content;
      if (content.format !== "media") {
        throw new AgentToolError("INVALID_INPUT", `第 ${slot + 1} 个输入不是可混剪的音视频或图片素材。`);
      }
      blobId = content.blobId;
      if (content.dub?.boundaries.length) {
        dub = { text: content.dub.text, boundaries: content.dub.boundaries };
      }
      const blob = blobs.get(scope.ownerId, blobId);
      if (blob.conversation_id !== scope.conversationId) {
        const linked = db.prepare("SELECT 1 FROM revision_blob_links WHERE revision_id=? AND blob_id=? LIMIT 1")
          .get(ref.revisionId, blob.id);
        if (!linked) throw new AgentToolError("NOT_FOUND", `第 ${slot + 1} 个素材文件不属于当前会话。`);
      }
      blobs.verify(blob);
      verified.set(slot, {
        slot,
        blobId,
        digest: blob.digest,
        revisionDigest: rev.digest,
        contentVersionKey: `rev:${ref.artifactId}:${ref.revisionId}:${blob.digest}`,
        mimeType: blob.mime_type,
        filePath: blobs.filePath(blob.digest),
        ...(dub ? { dub } : {}),
      });
    } else if (ref.kind === "operation_output" && futureVideoSlots?.has(slot)) {
      // 已验证存在的同工程前置视频输出：不落入 verified（绝不触发探测或伪造收据），未来槽由上层锁定不可调整。
      continue;
    } else {
      throw new AgentToolError("INVALID_INPUT", `第 ${slot + 1} 个输入类型不受混剪规划支持。`);
    }
  }
  return verified;
}

function resolveRefBlobIdForPlanner(
  ref: InputRef | undefined,
  mediaIndex: VerifiedRenderMediaIndex | undefined,
  db: AgentDatabase,
): string | null {
  if (!ref) return null;
  if (ref.kind === "blob") return ref.blobId;
  if (ref.kind === "artifact_revision") {
    if (mediaIndex) {
      return mediaIndex.blobIdByRefKey.get(`rev:${ref.artifactId}:${ref.revisionId}`) ?? null;
    }
    const rev = getRevisionRow(db, ref.artifactId, ref.revisionId);
    const content = rev ? rowToArtifactRevision(rev).content : null;
    return content?.format === "media" ? content.blobId : null;
  }
  return null;
}

/**
 * 复用权威 validateOperationDag / renderSlotRole / renderedCues 在整批优化前一次性校验多操作 mixed_concat 的 operation_output：
 * - 不复制 DFS、不另建槽位角色表；提交受理时仍由 artifact-store.normalizeOperationInputs 二次复核；
 * - 仅放行已验证存在的同工程前置视频渲染输出（绝不放开单调 plan_mixed_cut）；
 * - 对不支持的拆步组合（非视频槽、code_project、下游绑上游音源字幕、两步重复叠乐）在优化 op0 前即精准引导合成单操作。
 */
function resolveProjectFutureVideoSlots(
  projectOperations: ToolRenderProject["operations"],
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  workId: string,
  mediaIndex?: VerifiedRenderMediaIndex,
): Map<string, ReadonlySet<number>> {
  const result = new Map<string, ReadonlySet<number>>();
  if (!projectOperations.some(op => op.parameters.assembly === "mixed_concat" && op.inputs.some(ref => ref.kind === "operation_output"))) {
    return result;
  }

  let dag: ReturnType<typeof validateOperationDag<ToolRenderProject["operations"][number]>>;
  try {
    dag = validateOperationDag(projectOperations);
  } catch (error) {
    if (error instanceof AgentError) throw new AgentToolError(error.code, error.message);
    throw error;
  }

  const hasAudibleMusicUpstream = (id: string, seen = new Set<string>()): boolean => {
    if (seen.has(id)) return false;
    seen.add(id);
    const cur = dag.byId.get(id);
    if (!cur || cur.parameters.assembly !== "mixed_concat") return false;
    if (cur.parameters.music && cur.parameters.music.gain > 0) return true;
    for (const seg of cur.parameters.segments) {
      if (seg.kind !== "video" || (seg.originalGain ?? 1) <= 0) continue;
      const inp = cur.inputs[seg.inputSlot];
      if (inp?.kind === "operation_output" && hasAudibleMusicUpstream(inp.producerOperationId, seen)) {
        return true;
      }
    }
    return false;
  };

  for (const [opIndex, op] of projectOperations.entries()) {
    if (op.parameters.assembly !== "mixed_concat") continue;
    if (!op.inputs.some(ref => ref.kind === "operation_output")) continue;
    const params = op.parameters;
    const futureVideoSlots = new Set<number>();

    for (const [slot, ref] of op.inputs.entries()) {
      if (ref.kind !== "operation_output") continue;
      const producer = dag.byId.get(ref.producerOperationId)!;
      const producerIdx = dag.indexById.get(ref.producerOperationId)!;
      if (producerIdx >= opIndex) {
        throw new AgentToolError(
          "INVALID_INPUT",
          `操作「${op.operationId}」第 ${slot + 1} 个输入引用的「${ref.producerOperationId}」不是同工程前置操作；请按顺序编排前置操作，或合并为单个 mixed_concat 操作直接引用真实素材。`,
        );
      }
      const role = renderSlotRole(params, slot);
      if (role !== "video") {
        throw new AgentToolError(
          "INVALID_INPUT",
          `操作「${op.operationId}」不能将前置渲染视频输出（${ref.producerOperationId}.${ref.outputSlot}）放入 ${role} 槽；本地渲染输出仅支持作为 video 槽输入。请合并为单个 mixed_concat 操作，直接引用真实音视频/图片素材与音乐/字幕。`,
        );
      }
      if (producer.parameters.assembly === "code_project") {
        throw new AgentToolError(
          "INVALID_INPUT",
          `操作「${op.operationId}」把 code_project 输出（${ref.producerOperationId}.${ref.outputSlot}）接入同批次 mixed_concat 缺少静态视频时长或非视频输出，当前组合不受支持；请先单独完成前置工程渲染，或合并为单个操作直接渲染。`,
        );
      }
      const keepsProducerAudio = params.segments.some(
        seg => seg.kind === "video" && seg.inputSlot === slot && (seg.originalGain ?? 1) > 0,
      );
      if (params.music && params.music.gain > 0 && keepsProducerAudio && hasAudibleMusicUpstream(producer.operationId)) {
        throw new AgentToolError(
          "INVALID_INPUT",
          `操作「${op.operationId}」在前置操作「${producer.operationId}」已混入音乐的基础上再次叠加音乐，当前拆步组合不受支持；请合并为单个 mixed_concat 操作，在同一操作内一次性完成拼接、配音、配乐与字卡。`,
        );
      }
      futureVideoSlots.add(slot);
    }

    if (futureVideoSlots.size > 0 && params.subtitles) {
      const realSlots = new Map<number, string>();
      for (const [slot, ref] of op.inputs.entries()) {
        const blobId = resolveRefBlobIdForPlanner(ref, mediaIndex, db);
        if (blobId) realSlots.set(slot, blobId);
      }
      try {
        renderedCues(db, scope, workId, params, realSlots, { allowUnapprovedHeadDraft: true });
      } catch (error) {
        if (error instanceof AgentError && error.message.includes("字幕音源不在这版剪辑的旁白或原声片段中")) {
          throw new AgentToolError(
            "INVALID_INPUT",
            `操作「${op.operationId}」以 operation_output 消费前置视频，无法把上游操作的配音或原片字幕轨直接投影到下游操作；请合并为单个 mixed_concat 操作（同一步放入视频片段、配音、字幕、音乐与字卡），或将 subtitles 直接绑定到包含真实音源的前置操作上。`,
          );
        }
      }
    }

    result.set(op.operationId, futureVideoSlots);
  }
  return result;
}

/** 按需探测单个已核验输入槽的媒体元数据（命中现成 probes 时零 ffprobe 调用）。 */
async function probeSlotOnDemand(
  slot: number,
  verified: ReadonlyMap<number, VerifiedSlotRef>,
  cache: Map<number, ResolvedSlotMedia>,
  fps: number,
  probes?: ReadonlyMap<string, RenderFileProbe>,
  signal?: AbortSignal,
): Promise<ResolvedSlotMedia | null> {
  const existing = cache.get(slot);
  if (existing) return existing;
  const info = verified.get(slot);
  if (!info) return null;

  const probe = probes?.get(info.blobId);
  if (probe && probe.ok) {
    const resolved: ResolvedSlotMedia = probe.kind === "video"
      ? { ...info, kind: "video", durationMs: probe.videoDurationMs, hasAudio: probe.hasAudio, fps }
      : probe.kind === "audio"
        ? { ...info, kind: "audio", durationMs: probe.durationMs, hasAudio: true, fps }
        : { ...info, kind: "image", durationMs: 0, hasAudio: false, fps };
    cache.set(slot, resolved);
    return resolved;
  }

  let resolved: ResolvedSlotMedia;
  if (info.mimeType.startsWith("video/")) {
    const facts = await probeVideoFile(info.filePath, undefined, signal);
    resolved = {
      ...info,
      kind: "video",
      durationMs: facts.videoDurationMs,
      hasAudio: facts.hasAudio,
      fps: facts.nominalFrameRate ?? facts.frameRate ?? fps,
    };
  } else if (info.mimeType.startsWith("audio/")) {
    const facts = await probeAudioOutputFile(info.filePath, signal);
    resolved = {
      ...info,
      kind: "audio",
      durationMs: facts.durationMs,
      hasAudio: true,
      fps,
    };
  } else if (info.mimeType.startsWith("image/")) {
    await probeImageFile(info.filePath, signal);
    resolved = {
      ...info,
      kind: "image",
      durationMs: 0,
      hasAudio: false,
      fps,
    };
  } else {
    return null;
  }
  cache.set(slot, resolved);
  return resolved;
}

async function ensureActivity(
  media: ResolvedSlotMedia,
  cacheByBlob: Map<string, AudioSpeechActivity>,
  signal?: AbortSignal,
): Promise<AudioSpeechActivity> {
  const cached = cacheByBlob.get(media.blobId);
  if (cached) {
    media.activity = cached;
    return cached;
  }
  if (!media.hasAudio) {
    const silent: AudioSpeechActivity = {
      durationMs: media.durationMs,
      peakDb: -90,
      noiseFloorDb: -90,
      dynamicRangeDb: 0,
      speechConfidence: "silent",
      firstOnsetMs: null,
      intervals: [],
      pauses: [],
    };
    cacheByBlob.set(media.blobId, silent);
    media.activity = silent;
    return silent;
  }
  const measured = await measureAudioSpeechActivity(media.filePath, signal);
  cacheByBlob.set(media.blobId, measured);
  media.activity = measured;
  return measured;
}

/** 测量同源非连续相邻两段在切点处的本地 32×18 RGB 视觉差异（绝不向模型暴露任何帧图像）。 */
async function measureJumpCutVisualDelta(
  filePath: string,
  prevEndMs: number,
  nextStartMs: number,
  sourceDurationMs: number,
  signal?: AbortSignal,
): Promise<number | null> {
  const t1 = Math.max(0, Math.min(sourceDurationMs - 100, prevEndMs - 80));
  const t2 = Math.max(0, Math.min(sourceDurationMs - 100, nextStartMs));
  try {
    const f1 = await decodeScanFrames(filePath, { startMs: t1, endMs: Math.min(sourceDurationMs, t1 + 180) }, {
      mode: "exact",
      maxFrames: 6,
      ...(signal ? { signal } : {}),
    });
    const f2 = await decodeScanFrames(filePath, { startMs: t2, endMs: Math.min(sourceDurationMs, t2 + 180) }, {
      mode: "exact",
      maxFrames: 6,
      ...(signal ? { signal } : {}),
    });
    if (!f1.length || !f2.length) return null;
    return Number(computeVisualDelta(f1[0]!.rgb, f2[0]!.rgb).score.toFixed(1));
  } catch (error) {
    if (signal?.aborted) throw createAbortError(signal);
    return null;
  }
}

const brollVisualProfileCache = new Map<string, SilentBrollVisualProfile>();

function overlapIntervalsMs(
  intervals: ReadonlyArray<{ startMs: number; endMs: number }>,
  startMs: number,
  endMs: number,
): number {
  let sum = 0;
  for (const iv of intervals) {
    const ov = Math.min(endMs, iv.endMs) - Math.max(startMs, iv.startMs);
    if (ov > 0) sum += ov;
  }
  return sum;
}

function overlapTuplesMs(
  ranges: ReadonlyArray<readonly [number, number]>,
  startMs: number,
  endMs: number,
): number {
  let sum = 0;
  for (const [a, b] of ranges) {
    const ov = Math.min(endMs, b) - Math.max(startMs, a);
    if (ov > 0) sum += ov;
  }
  return sum;
}

function percentileOf(values: readonly number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx]!;
}

/**
 * 基于本机 32×18 低清解码帧序列提取静音空镜时序证据（黑帧、有效对照下的静止/冻结段、窗内硬切突跳）。
 * 纯函数便于精确单测；
 * - 解码帧不足或首帧缺失时明确标为 unavailable（绝不伪装成无瑕画像）；
 * - 长源受 maxFrames 截断时准确记录 scannedEndMs，严禁把未解码后半段当有效区；
 * - 整段属于正常静景或柔和慢镜（无显著活跃运动对比）时绝不把静态帧误判为冻结缺陷。
 */
export function analyzeSilentBrollFrames(
  frames: readonly DecodedScanFrame[],
  durationMs: number,
): SilentBrollVisualProfile {
  if (frames.length < 3 || durationMs <= 0) {
    return {
      evidenceStatus: "unavailable",
      unavailableReason: "低清时序扫描解码帧不足（< 3 帧），视觉证据不可用，保持原起点。",
      durationMs,
      scannedEndMs: 0,
      frameStepMs: 200,
      activeMotionP75: 0,
      blackIntervals: [],
      frozenIntervals: [],
      hardCuts: [],
    };
  }

  const steps: number[] = [];
  for (let i = 1; i < frames.length; i++) {
    const dt = frames[i]!.timeMs - frames[i - 1]!.timeMs;
    if (dt > 0 && dt <= 2000) steps.push(dt);
  }
  const frameStepMs = steps.length ? Math.round(percentileOf(steps, 0.5)) : 200;
  const firstFrameMs = frames[0]!.timeMs;
  const lastFrameMs = frames[frames.length - 1]!.timeMs;
  if (firstFrameMs > Math.max(1000, frameStepMs * 3)) {
    return {
      evidenceStatus: "unavailable",
      unavailableReason: `低清时序扫描首帧滞后至 ${firstFrameMs}ms，片头视觉证据缺失，保持原起点。`,
      durationMs,
      scannedEndMs: 0,
      frameStepMs,
      activeMotionP75: 0,
      blackIntervals: [],
      frozenIntervals: [],
      hardCuts: [],
    };
  }
  const scannedEndMs = lastFrameMs + frameStepMs * 2 >= durationMs
    ? durationMs
    : Math.min(durationMs, lastFrameMs);

  const isBlack = frames.map(f => {
    const mean = grayMeanLuma(f.luma);
    if (mean > BROLL_BLACK_MEAN_LUMA_MAX) return false;
    let maxLuma = 0;
    for (let p = 0; p < f.luma.length; p++) {
      const v = f.luma[p]!;
      if (v > maxLuma) maxLuma = v;
    }
    return maxLuma <= BROLL_BLACK_MAX_LUMA_MAX;
  });

  const blackIntervals: SilentBrollVisualInterval[] = [];
  for (let i = 0; i < frames.length; ) {
    if (!isBlack[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < frames.length && isBlack[j + 1]) j++;
    const startMs = Math.max(0, frames[i]!.timeMs);
    const endMs = Math.min(scannedEndMs, frames[j + 1]?.timeMs ?? Math.min(scannedEndMs, frames[j]!.timeMs + frameStepMs));
    if (endMs - startMs >= Math.min(200, frameStepMs)) {
      blackIntervals.push({ startMs, endMs, durationMs: endMs - startMs });
    }
    i = j + 1;
  }

  const lumaMads = new Float64Array(frames.length);
  const isStaticPair = new Uint8Array(frames.length);
  const nonBlackMads: number[] = [];
  for (let i = 1; i < frames.length; i++) {
    const mad = grayFrameMad(frames[i - 1]!.luma, frames[i]!.luma);
    lumaMads[i] = mad;
    if (!isBlack[i - 1] && !isBlack[i]) {
      nonBlackMads.push(mad);
      if (mad <= BROLL_FREEZE_LUMA_MAD_MAX) {
        const delta = computeVisualDelta(frames[i - 1]!.rgb, frames[i]!.rgb);
        if (delta.pixelMad <= BROLL_FREEZE_RGB_MAD_MAX) {
          isStaticPair[i] = 1;
        }
      }
    }
  }

  const activeMotionP75 = Number(percentileOf(nonBlackMads, 0.75).toFixed(2));
  const rawFrozen: SilentBrollVisualInterval[] = [];
  for (let i = 1; i < frames.length; ) {
    if (!isStaticPair[i]) {
      i++;
      continue;
    }
    const runStartFrame = i - 1;
    let j = i;
    while (j + 1 < frames.length && isStaticPair[j + 1]) j++;
    const startMs = Math.max(0, frames[runStartFrame]!.timeMs);
    // 以实际测得的连续静止帧跨度判定是否达到冻结时长阈值，避免单步短停顿被相邻帧步长放大误报。
    const verifiedStaticSpanMs = frames[j]!.timeMs - frames[runStartFrame]!.timeMs;
    const endMs = Math.min(scannedEndMs, frames[j + 1]?.timeMs ?? scannedEndMs);
    if (verifiedStaticSpanMs >= BROLL_FREEZE_MIN_MS && endMs > startMs) {
      rawFrozen.push({ startMs, endMs, durationMs: endMs - startMs });
    }
    i = j + 1;
  }

  // 严格保护正常静景与有意慢镜：仅当片内其余区间存在明确连续动态（p75 >= 2.0 且至少有一段 >= 1s 的有效运动区间），
  // 且静态总占比 < 80% 时，才把静止段认定为片头/片尾冻结缺陷。
  let hasClearActiveSpan = false;
  if (activeMotionP75 >= BROLL_ACTIVE_MOTION_P75_MIN && rawFrozen.length > 0) {
    let spanStart = -1;
    let madSum = 0;
    let madCnt = 0;
    const flushSpan = (endIdx: number) => {
      if (spanStart >= 0 && madCnt > 0) {
        const spanMs = (frames[endIdx]?.timeMs ?? scannedEndMs) - frames[spanStart]!.timeMs;
        if (spanMs >= BROLL_ACTIVE_SPAN_MIN_MS && madSum / madCnt >= BROLL_ACTIVE_SPAN_MEAN_MAD_MIN) {
          hasClearActiveSpan = true;
        }
      }
      spanStart = -1;
      madSum = 0;
      madCnt = 0;
    };
    for (let i = 1; i < frames.length; i++) {
      if (!isBlack[i - 1] && !isBlack[i] && !isStaticPair[i]) {
        if (spanStart < 0) spanStart = i - 1;
        madSum += lumaMads[i]!;
        madCnt++;
      } else {
        flushSpan(i - 1);
      }
    }
    flushSpan(frames.length - 1);
  }

  const totalFrozenMs = rawFrozen.reduce((sum, iv) => sum + iv.durationMs, 0);
  const frozenIntervals = hasClearActiveSpan && totalFrozenMs < scannedEndMs * 0.8 ? rawFrozen : [];
  const hardCuts = detectHardCuts(frames, { startMs: 0, endMs: scannedEndMs }, "coarse_scan");

  return {
    evidenceStatus: "available",
    durationMs,
    scannedEndMs,
    frameStepMs,
    activeMotionP75,
    blackIntervals,
    frozenIntervals,
    hardCuts,
  };
}

/**
 * 仅识别本机媒体扫描内部超时（createExecutionSignal 产出的 TimeoutError，或 Node spawn 包装的 AbortError.cause=TimeoutError）。
 * 外部 AbortSignal 已取消时一律返回 false 以确保外部取消原样上抛；其余异常一律返回 false 不吞错。
 */
export function isInternalMediaScanTimeoutError(
  error: unknown,
  externalSignal?: AbortSignal,
): boolean {
  if (externalSignal?.aborted) return false;
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError") return true;
  if (error.name === "AbortError") {
    const cause = (error as { cause?: unknown }).cause;
    if (cause instanceof Error && cause.name === "TimeoutError") return true;
  }
  return false;
}

/** 单遍低清本机 FFmpeg 扫描静音空镜的视觉时序轮廓（仅对确证内部超时降级 unavailable 且不缓存；外部取消与其他异常原样上抛）。 */
export async function scanSilentBrollVisualProfile(
  media: { filePath: string; digest: string; durationMs: number },
  options: {
    signal?: AbortSignal;
    decodeFrames?: typeof decodeScanFrames;
  } = {},
): Promise<SilentBrollVisualProfile> {
  const { signal, decodeFrames = decodeScanFrames } = options;
  const key = `${media.digest}:${media.durationMs}`;
  const cached = brollVisualProfileCache.get(key);
  if (cached) {
    brollVisualProfileCache.delete(key);
    brollVisualProfileCache.set(key, cached);
    return cached;
  }
  const durationSec = Math.max(1, media.durationMs / 1000);
  const fps = durationSec <= 45 ? 5 : Math.max(1, Math.min(5, Math.floor(240 / durationSec)));
  let frames: DecodedScanFrame[];
  try {
    frames = await decodeFrames(
      media.filePath,
      { startMs: 0, endMs: media.durationMs },
      {
        mode: "coarse",
        fps,
        maxFrames: 260,
        ...(signal ? { signal } : {}),
      },
    );
  } catch (error) {
    if (isInternalMediaScanTimeoutError(error, signal)) {
      return {
        evidenceStatus: "unavailable",
        unavailableReason: `低清时序扫描内部超时（${error instanceof Error ? error.message : "TimeoutError"}），视觉证据不可用，已保守保留原切点。`,
        durationMs: media.durationMs,
        scannedEndMs: 0,
        frameStepMs: Math.round(1000 / fps),
        activeMotionP75: 0,
        blackIntervals: [],
        frozenIntervals: [],
        hardCuts: [],
      };
    }
    throw error;
  }
  const profile = analyzeSilentBrollFrames(frames, media.durationMs);
  if (profile.evidenceStatus === "available") {
    brollVisualProfileCache.set(key, profile);
    while (brollVisualProfileCache.size > MAX_BROLL_PROFILE_CACHE) {
      const oldest = brollVisualProfileCache.keys().next().value;
      if (!oldest) break;
      brollVisualProfileCache.delete(oldest);
    }
  }
  return profile;
}

/**
 * 根据静音空镜的低清时序证据选择更干净的起始点：
 * - 证据不可用或未覆盖完整候选窗（含长源 maxFrames 截断后半段）时返回 null，严禁把未解码区当有效区；
 * - 当前窗无明确黑帧/冻结/窗内突跳缺陷时返回 null（绝不无故移动）；
 * - 严格保留已审点（requiredCheckedTimesMs）且不越出已授权抽帧包络（inspectedTimesMs）；
 * - 仅在候选窗显著消除/大幅降低真实缺陷时才返回新起点，保留总时长与原有语义不变。
 */
export function chooseSilentBrollStartMs(options: {
  sourceDurationMs: number;
  requestedDurationMs: number;
  profile: SilentBrollVisualProfile;
  currentStartMs?: number;
  usedRanges?: ReadonlyArray<readonly [number, number]>;
  requiredCheckedTimesMs?: readonly number[];
  inspectedTimesMs?: readonly number[];
  rejectedRanges?: readonly DirectorShotTimeRangeMs[];
  restrictedAuthRangesMs?: readonly DirectorShotTimeRangeMs[];
  /** true 表示该素材仅有离散单点视觉授权、无全片或连续区间授权，严禁以单点包络冒充已审连续区间自动移窗。 */
  hasPointOnlyVisualAuth?: boolean;
}): {
  startMs: number;
  defectsAvoided: string[];
  beforeScore: number;
  afterScore: number;
} | null {
  const {
    sourceDurationMs,
    requestedDurationMs,
    profile,
    currentStartMs = 0,
    usedRanges = [],
    requiredCheckedTimesMs = [],
    inspectedTimesMs = [],
    rejectedRanges = [],
    restrictedAuthRangesMs = [],
    hasPointOnlyVisualAuth = false,
  } = options;
  if (hasPointOnlyVisualAuth && restrictedAuthRangesMs.length === 0) return null;
  if (profile.evidenceStatus !== "available" || requestedDurationMs <= 0) return null;
  const effectiveEndMs = Math.min(sourceDurationMs, profile.scannedEndMs);
  const maxStartMs = effectiveEndMs - requestedDurationMs;
  if (maxStartMs < MIN_BROLL_HEADROOM_MS) return null;
  if (currentStartMs < 0 || currentStartMs + requestedDurationMs > effectiveEndMs) return null;

  const evalWindow = (startMs: number) => {
    const endMs = startMs + requestedDurationMs;
    const blackMs = overlapIntervalsMs(profile.blackIntervals, startMs, endMs);
    const frozenMs = overlapIntervalsMs(profile.frozenIntervals, startMs, endMs);
    let interiorCuts = 0;
    let edgeFlashCuts = 0;
    for (const cut of profile.hardCuts) {
      if (cut.atMs > startMs + BROLL_CUT_EDGE_MARGIN_MS && cut.atMs < endMs - BROLL_CUT_EDGE_MARGIN_MS) {
        interiorCuts++;
      } else if (
        (cut.atMs > startMs && cut.atMs <= startMs + BROLL_CUT_EDGE_MARGIN_MS)
        || (cut.atMs >= endMs - BROLL_CUT_EDGE_MARGIN_MS && cut.atMs < endMs)
      ) {
        edgeFlashCuts++;
      }
    }
    const defectScore = blackMs * 10 + interiorCuts * 6000 + edgeFlashCuts * 3000 + frozenMs * 3;
    let clearance = Math.min(200, profile.frameStepMs);
    for (const iv of [...profile.blackIntervals, ...profile.frozenIntervals]) {
      if (iv.endMs <= startMs) clearance = Math.min(clearance, startMs - iv.endMs);
      if (iv.startMs >= endMs) clearance = Math.min(clearance, iv.startMs - endMs);
    }
    for (const cut of profile.hardCuts) {
      if (cut.atMs <= startMs) clearance = Math.min(clearance, startMs - cut.atMs);
      if (cut.atMs >= endMs) clearance = Math.min(clearance, cut.atMs - endMs);
    }
    const usedOverlapMs = usedRanges.length ? overlapTuplesMs(usedRanges, startMs, endMs) : 0;
    return { startMs, endMs, blackMs, frozenMs, interiorCuts, edgeFlashCuts, defectScore, clearance, usedOverlapMs };
  };

  const base = evalWindow(currentStartMs);
  const hasConcreteDefect =
    base.blackMs >= 200
    || base.frozenMs >= BROLL_FREEZE_MIN_MS
    || base.interiorCuts >= 1
    || base.edgeFlashCuts >= 1;
  if (!hasConcreteDefect || base.defectScore <= 0) return null;

  const pad = Math.min(200, Math.max(100, profile.frameStepMs));
  const rawStarts = new Set<number>([0, maxStartMs]);
  const push = (t: number) => {
    const clamped = Math.round(Math.max(0, Math.min(maxStartMs, t)));
    rawStarts.add(clamped);
  };
  for (const iv of [...profile.blackIntervals, ...profile.frozenIntervals]) {
    push(iv.endMs);
    push(iv.endMs + pad);
    push(iv.startMs - requestedDurationMs);
    push(iv.startMs - requestedDurationMs - pad);
  }
  for (const cut of profile.hardCuts) {
    push(cut.atMs);
    push(cut.atMs + pad);
    push(cut.beforeMs - requestedDurationMs);
    push(cut.atMs - requestedDurationMs - pad);
  }
  for (const rej of rejectedRanges) {
    push(rej.endMs);
    push(rej.endMs + pad);
    push(rej.startMs - requestedDurationMs);
  }
  const gridStep = Math.max(200, Math.floor(maxStartMs / 24));
  for (let t = gridStep; t < maxStartMs; t += gridStep) push(t);

  // 已审选镜点保护：原窗采用半开 [startMs, endMs) 口径，尾帧不误锁，窗内已审点绝不因滑窗被丢弃。
  const baseRequiredChecked = requiredCheckedTimesMs.filter(t => isTimeInDeclaredDecisionWindow(t, base));
  const sortedInspected = [...inspectedTimesMs].sort((a, b) => a - b);
  let inspectedEnvelopeMin = 0;
  let inspectedEnvelopeMax = effectiveEndMs;
  if (sortedInspected.length > 0) {
    let maxGap = 1000;
    for (let i = 1; i < sortedInspected.length; i++) {
      maxGap = Math.max(maxGap, sortedInspected[i]! - sortedInspected[i - 1]!);
    }
    const margin = Math.max(1000, maxGap);
    inspectedEnvelopeMin = Math.max(0, sortedInspected[0]! - margin);
    inspectedEnvelopeMax = Math.min(effectiveEndMs, sortedInspected[sortedInspected.length - 1]! + margin);
  }

  let best: ReturnType<typeof evalWindow> | null = null;
  for (const candStart of [...rawStarts].sort((a, b) => a - b)) {
    if (Math.abs(candStart - base.startMs) < BROLL_MIN_SHIFT_MS) continue;
    const candEnd = candStart + requestedDurationMs;
    if (candEnd > effectiveEndMs) continue;
    // 绝不将空镜窗口滑入已被淘汰的源窗区间
    if (rejectedRanges.some(r => candStart < r.endMs && candEnd > r.startMs)) {
      continue;
    }
    // 仅具受限视觉授权范围时，候选窗不得越出授权区间
    if (
      restrictedAuthRangesMs.length > 0
      && !restrictedAuthRangesMs.some(r => candStart >= r.startMs && candEnd <= r.endMs)
    ) {
      continue;
    }
    const candWindow = { startMs: candStart, endMs: candEnd };
    if (baseRequiredChecked.length > 0 && baseRequiredChecked.some(t => !isTimeInDeclaredDecisionWindow(t, candWindow))) {
      continue;
    }
    if (sortedInspected.length > 0) {
      const coversInspected = sortedInspected.some(t => isTimeInDeclaredDecisionWindow(t, candWindow));
      if (!coversInspected || candStart < inspectedEnvelopeMin || candEnd > inspectedEnvelopeMax) {
        continue;
      }
    }
    const ev = evalWindow(candStart);
    const reducesBlack = base.blackMs >= 200 && ev.blackMs + 200 <= base.blackMs
      && ev.interiorCuts + ev.edgeFlashCuts <= base.interiorCuts + base.edgeFlashCuts;
    const reducesCuts = (base.interiorCuts + base.edgeFlashCuts) >= 1
      && (ev.interiorCuts + ev.edgeFlashCuts) < (base.interiorCuts + base.edgeFlashCuts)
      && ev.blackMs <= base.blackMs;
    const reducesFrozen = base.frozenMs >= BROLL_FREEZE_MIN_MS && ev.frozenMs + BROLL_FREEZE_MIN_MS <= base.frozenMs
      && ev.blackMs <= base.blackMs
      && ev.interiorCuts + ev.edgeFlashCuts <= base.interiorCuts + base.edgeFlashCuts;
    if (!reducesBlack && !reducesCuts && !reducesFrozen) continue;
    if (!(ev.defectScore === 0 || (ev.defectScore <= base.defectScore * 0.5 && ev.defectScore + 1000 <= base.defectScore))) {
      continue;
    }

    if (
      best === null
      || ev.defectScore < best.defectScore
      || (ev.defectScore === best.defectScore && (
        ev.usedOverlapMs < best.usedOverlapMs
        || (ev.usedOverlapMs === best.usedOverlapMs && (
          ev.clearance > best.clearance
          || (ev.clearance === best.clearance && ev.startMs < best.startMs)
        ))
      ))
    ) {
      best = ev;
    }
  }

  if (!best) return null;
  const defectsAvoided: string[] = [];
  if (best.blackMs < base.blackMs) defectsAvoided.push(`黑帧(${base.blackMs}ms→${best.blackMs}ms)`);
  if (best.frozenMs < base.frozenMs) defectsAvoided.push(`静止/冻结(${base.frozenMs}ms→${best.frozenMs}ms)`);
  if (best.interiorCuts + best.edgeFlashCuts < base.interiorCuts + base.edgeFlashCuts) {
    defectsAvoided.push(`窗内突跳(${base.interiorCuts + base.edgeFlashCuts}→${best.interiorCuts + best.edgeFlashCuts})`);
  }
  return {
    startMs: best.startMs,
    defectsAvoided,
    beforeScore: base.defectScore,
    afterScore: best.defectScore,
  };
}

/** 从一段视频中找一段尽量未重复使用且长度 >= neededMs 的安全区间起点。 */
function findUnusedSourceWindow(
  usedRanges: ReadonlyArray<readonly [number, number]>,
  sourceDurationMs: number,
  neededMs: number,
): number | null {
  if (sourceDurationMs < neededMs) return null;
  if (usedRanges.length === 0) return 0;
  const sorted = [...usedRanges].sort((a, b) => a[0] - b[0]);
  let cursor = 0;
  for (const [s, e] of sorted) {
    if (s - cursor >= neededMs) return cursor;
    cursor = Math.max(cursor, e);
  }
  if (sourceDurationMs - cursor >= neededMs) return cursor;
  return 0;
}

function trimVideoSegmentTail(
  seg: MixedVideoSegment,
  trimMs: number,
  targetFps: number,
  sourceFps: number,
): MixedVideoSegment | null {
  const nextDur = seg.durationMs - trimMs;
  if (nextDur < MIN_REMAINING_AFTER_BRIDGE_MS) return null;
  if (!seg.timeAnchors) {
    return { ...seg, durationMs: nextDur };
  }
  const baseStart = seg.pictureSource?.startMs ?? seg.startMs;
  try {
    const sliced = sliceTimeAnchors(seg.timeAnchors, 0, nextDur, baseStart);
    if (sliced.timeAnchors) {
      validateTimeAnchors(sliced.timeAnchors, nextDur, targetFps, { sourceFps });
    }
    const { timeAnchors: _old, ...rest } = seg;
    return {
      ...rest,
      durationMs: nextDur,
      ...(seg.pictureSource
        ? { pictureSource: { ...seg.pictureSource, startMs: sliced.sourceStartMs } }
        : { startMs: sliced.sourceStartMs }),
      ...(sliced.timeAnchors ? { timeAnchors: sliced.timeAnchors } : {}),
    };
  } catch {
    return null;
  }
}

function trimVideoSegmentHead(
  seg: MixedVideoSegment,
  trimMs: number,
  targetFps: number,
  sourceFps: number,
): MixedVideoSegment | null {
  const nextDur = seg.durationMs - trimMs;
  if (nextDur < MIN_REMAINING_AFTER_BRIDGE_MS) return null;
  if (!seg.timeAnchors) {
    return seg.pictureSource
      ? {
          ...seg,
          startMs: seg.startMs + trimMs,
          durationMs: nextDur,
          pictureSource: { ...seg.pictureSource, startMs: seg.pictureSource.startMs + trimMs },
        }
      : { ...seg, startMs: seg.startMs + trimMs, durationMs: nextDur };
  }
  const baseStart = seg.pictureSource?.startMs ?? seg.startMs;
  try {
    const sliced = sliceTimeAnchors(seg.timeAnchors, trimMs, seg.durationMs, baseStart);
    if (sliced.timeAnchors) {
      validateTimeAnchors(sliced.timeAnchors, nextDur, targetFps, { sourceFps });
    }
    const { timeAnchors: _old, ...rest } = seg;
    return {
      ...rest,
      durationMs: nextDur,
      ...(seg.pictureSource
        ? {
            startMs: seg.startMs + trimMs,
            pictureSource: { ...seg.pictureSource, startMs: sliced.sourceStartMs },
          }
        : { startMs: sliced.sourceStartMs }),
      ...(sliced.timeAnchors ? { timeAnchors: sliced.timeAnchors } : {}),
    };
  } catch {
    return null;
  }
}

function extendVideoSegmentTail(
  seg: MixedVideoSegment,
  extraMs: number,
  visualSourceDurationMs: number,
  audioSourceDurationMs: number,
  targetFps: number,
  sourceFps: number,
): MixedVideoSegment | null {
  const nextDur = seg.durationMs + extraMs;
  const visStart = seg.pictureSource?.startMs ?? seg.startMs;
  const usedSrcSpan = timeAnchorsSourceSpanMs(seg.timeAnchors, seg.durationMs);
  if (visStart + usedSrcSpan + extraMs > visualSourceDurationMs) return null;
  if ((seg.originalGain ?? 1) > 0 && seg.startMs + nextDur > audioSourceDurationMs) return null;
  if (!seg.timeAnchors) {
    return { ...seg, durationMs: nextDur };
  }
  const nextAnchors: VisualTimeAnchor[] = seg.timeAnchors.length < MAX_VISUAL_TIME_ANCHORS
    ? [...seg.timeAnchors, { sourceMs: usedSrcSpan + extraMs, targetMs: nextDur }]
    : [
        ...seg.timeAnchors.slice(0, -1),
        { sourceMs: usedSrcSpan + extraMs, targetMs: nextDur },
      ];
  try {
    validateTimeAnchors(nextAnchors, nextDur, targetFps, {
      sourceAvailableMs: visualSourceDurationMs - visStart,
      sourceFps,
    });
    return { ...seg, durationMs: nextDur, timeAnchors: nextAnchors as VisualTimeAnchors };
  } catch {
    return null;
  }
}

/** 判断末段是否有专门落在该尾段内的视觉贴片（如片尾 logo/文字标）或数据字卡。 */
function hasTailAnchoredOverlay(
  tailTimelineStartMs: number,
  visualPatches: readonly MixedConcatVisualPatch[] | undefined,
  dataCards: MixedConcatDataCards | undefined,
): boolean {
  if (visualPatches?.some(p => p.startMs >= tailTimelineStartMs - 100 && p.endMs > tailTimelineStartMs)) {
    return true;
  }
  if (dataCards?.some(c => c.startMs >= tailTimelineStartMs - 100 && c.endMs > tailTimelineStartMs)) {
    return true;
  }
  return false;
}

function isCausallyCreatedDraftSubtitle(
  db: AgentDatabase,
  workSubStatus: WorkSourceSubtitleStatus,
  options: {
    purpose?: ToolRenderProject["purpose"] | undefined;
    requestId?: string | undefined;
    continuationTriggerRunId?: string | null | undefined;
    allowedSubtitleRevisionIds?: ReadonlySet<string> | undefined;
  },
): boolean {
  if (options.purpose !== "draft") return false;
  if (workSubStatus.status !== "draft_pending_approval" || workSubStatus.manualEdited) return false;
  if (
    options.allowedSubtitleRevisionIds
    && !options.allowedSubtitleRevisionIds.has(workSubStatus.trackRef.revisionId)
  ) {
    return false;
  }
  const hasRequestId = typeof options.requestId === "string" && options.requestId.length > 0;
  const hasTriggerRunId =
    typeof options.continuationTriggerRunId === "string" && options.continuationTriggerRunId.length > 0;
  if (!hasRequestId && !hasTriggerRunId) return false;
  const subtitleRev = getRevisionRow(db, workSubStatus.trackRef.artifactId, workSubStatus.trackRef.revisionId);
  if (!subtitleRev) return false;
  return (
    (hasRequestId && subtitleRev.request_id === options.requestId)
    || (hasTriggerRunId && subtitleRev.run_id === options.continuationTriggerRunId)
  );
}

interface CorePlanContext {
  db: AgentDatabase;
  blobs: ProductionBlobs;
  scope: { ownerId: string; conversationId: string };
  workId: string;
  purpose?: ToolRenderProject["purpose"];
  requestId?: string;
  continuationTriggerRunId?: string | null;
  requestText?: string;
  cutConstraints?: ExplicitCutConstraints;
  inputs: InputRef[];
  /** 显式由 Pi 选定传入的授权遮剪 B-roll 起始槽位；仅该范围槽位可自动插入修同源硬跳剪，绝不盲抓 inputs 内无关无声槽。 */
  explicitCutawaySlotStart?: number;
  segments: MixedSegment[];
  segmentIds: string[];
  lockedSegments: ReadonlySet<number>;
  lipSync?: Extract<RenderParameters, { assembly: "mixed_concat" }>["lipSync"];
  narration?: MixedConcatNarration;
  music?: Extract<RenderParameters, { assembly: "mixed_concat" }>["music"];
  audioMix?: MixedConcatAudioMix;
  audioProtection?: "copy_if_compatible" | "reencode";
  subtitles?: RenderSubtitles;
  visualPatches?: MixedConcatVisualPatches;
  dataCards?: MixedConcatDataCards;
  fps: number;
  width: number;
  height: number;
  fitMode?: "cover_crop" | "contain_pad" | "blur_backdrop";
  probes?: ReadonlyMap<string, RenderFileProbe>;
  allowSegmentOptimization: boolean;
  allowSilentBrollWindowing?: boolean;
  allowMusicOptimization?: boolean;
  enforceBulkTextPatchGuard: boolean;
  /** 同工程多操作渲染中已验证的前置视频输出槽（绝不当真实素材探测，且关联段全程锁定不可调整）。 */
  futureVideoSlots?: ReadonlySet<number>;
  /** 自动续剪阶段传入允许自动绑定的已冻结字幕修订集合；未传表示普通回合不额外受冻结白名单限制。 */
  allowedSubtitleRevisionIds?: ReadonlySet<string>;
  /** 优先消费本回合已冻结字幕轴决策，避免重读拼接文本。 */
  subtitleDecision?: AggregatedSubtitleDecision;
  signal?: AbortSignal;
}

async function runMixedCutOptimization(ctx: CorePlanContext): Promise<{
  inputs: InputRef[];
  segments: MixedSegment[];
  segmentIds: string[];
  narration?: MixedConcatNarration;
  music?: Extract<RenderParameters, { assembly: "mixed_concat" }>["music"];
  audioMix?: MixedConcatAudioMix;
  subtitles?: RenderSubtitles;
  visualPatches?: MixedConcatVisualPatches;
  segmentAlignments: SegmentAlignmentReport[];
  jumpCuts: JumpCutReport[];
  tailShot: TailShotReport;
  subtitlePlan: SubtitlePlanReport;
  musicPlan?: MusicArrangementPlan;
  brollWindows: SilentBrollWindowReport[];
  narrationDurationMs: number | null;
  changed: boolean;
}> {
  const futureVideoSlots = ctx.futureVideoSlots ?? new Set<number>();
  const verifiedSlots = verifyInputSlots(ctx.db, ctx.blobs, ctx.scope, ctx.workId, ctx.inputs, futureVideoSlots);
  const slotCache = new Map<number, ResolvedSlotMedia>();
  const getSlotMedia = (slot: number) =>
    probeSlotOnDemand(slot, verifiedSlots, slotCache, ctx.fps, ctx.probes, ctx.signal);

  const activityCache = new Map<string, AudioSpeechActivity>();
  const cutConstraints = ctx.cutConstraints ?? aggregateExplicitCutConstraints(ctx.requestText ? [ctx.requestText] : []);
  const forbidsAutoWindow = cutConstraints.lockAllSegments || cutConstraints.forbidsAutoWindow;
  const inputs = [...ctx.inputs];
  let segments: MixedSegment[] = ctx.segments.map(seg => structuredClone(seg));
  let segmentIds: string[] = [...ctx.segmentIds];
  const lockedFlags: boolean[] = segments.map((seg, idx) =>
    ctx.lockedSegments.has(idx)
    || (seg.kind === "video" && (
      futureVideoSlots.has(seg.inputSlot)
      || (seg.pictureSource !== undefined && futureVideoSlots.has(seg.pictureSource.inputSlot))
    )),
  );
  const isLockedIndex = (index: number) =>
    Boolean(lockedFlags[index]) || isSegmentLockedByExplicitConstraints(cutConstraints, index);
  let changed = false;

  // 只读本作品记忆中的选镜决定与已授权取帧收据，复用 director/shot-evidence-scope 统一归并、基线与可核真帧校验。
  const workMemory = readWorkDirectorMemoryRow(ctx.db, ctx.scope.ownerId, ctx.scope.conversationId, ctx.workId)?.memory;
  const hasMemoryDecisionsOrReceipts = Boolean(
    (workMemory?.shotDecisions?.length ?? 0) > 0 || (workMemory?.evidenceReceipts?.length ?? 0) > 0,
  );
  const workBaselineScope = hasMemoryDecisionsOrReceipts
    ? (() => {
        const baseline = resolveWorkSelectionBaseline(
          ctx.db,
          ctx.blobs,
          ctx.scope,
          ctx.workId,
          ctx.requestText !== undefined ? { userText: ctx.requestText } : {},
        );
        return {
          scriptDigest: baseline.script.scriptDigest,
          referenceDigests: baseline.referenceDigests,
        };
      })()
    : { scriptDigest: null, referenceDigests: [] as string[] };
  const activeDecisions = hasMemoryDecisionsOrReceipts
    ? [...resolveActiveDecisionByScope(workMemory?.shotDecisions ?? []).activeByScope.values()].map(e => e.decision)
    : [];
  const matchesPhysicalCutLock = (
    d: (typeof activeDecisions)[number],
    mediaTarget: { revisionId: string | null; blobId: string; blobDigest: string },
    revisionDigest: string | undefined,
    segWindow: DirectorShotTimeRangeMs,
    allowedUsages: ReadonlySet<DirectorShotUsagePurpose>,
  ): boolean => {
    if (d.verdict !== "selected" || d.lockCut !== true) return false;
    if (!usageAllowed(d.usage, allowedUsages)) return false;
    if (!sourceWindowsOverlap(d, segWindow)) return false;
    if (d.blobId && d.blobId !== mediaTarget.blobId) return false;
    if (d.revisionId && mediaTarget.revisionId && d.revisionId !== mediaTarget.revisionId) return false;
    if (decisionMatchesMediaTarget(d, mediaTarget)) return true;
    // 兼容历史人工物理锁（digest 记录为 revision.digest）：仅保护同修订同素材切点不漂移，
    // 不因脚本/参考基线变更或缺少 evidenceReceipts 失效，且绝不用于视觉授权。
    return (
      Boolean(mediaTarget.revisionId && d.revisionId === mediaTarget.revisionId)
      && Boolean(d.blobId && d.blobId === mediaTarget.blobId)
      && revisionDigest !== undefined
      && d.digest === revisionDigest
    );
  };
  const usageAllowed = (usage: DirectorShotUsagePurpose | undefined, allowedUsages: ReadonlySet<DirectorShotUsagePurpose>) =>
    allowedUsages.has(normalizeShotUsage(usage));
  // 复用既有选镜收据准入规则，额外仅放行当前槽允许的 cutaway，防止 reference / qc_review 等非选镜收据干扰选窗。
  const receiptAllowedForWindow = (
    receiptUsage: DirectorShotUsagePurpose | undefined,
    allowedUsages: ReadonlySet<DirectorShotUsagePurpose>,
  ): boolean =>
    isReceiptEligibleForShotSelection(receiptUsage)
    || (receiptUsage === "cutaway" && allowedUsages.has("cutaway"));
  const MAIN_SHOT_USAGES = new Set<DirectorShotUsagePurpose>(["shot_selection"]);
  const CUTAWAY_SHOT_USAGES = new Set<DirectorShotUsagePurpose>(["cutaway", "shot_selection"]);

  const isSlotPhysicallyLockedByWorkMemory = (slot: number, segWindow: DirectorShotTimeRangeMs): boolean => {
    const info = verifiedSlots.get(slot);
    if (!info || activeDecisions.length === 0) return false;
    const ref = inputs[slot];
    const refRevId = ref?.kind === "artifact_revision" ? ref.revisionId : null;
    const mediaTarget = { revisionId: refRevId, blobId: info.blobId, blobDigest: info.digest };
    return activeDecisions.some(d => {
      if (matchesPhysicalCutLock(d, mediaTarget, info.revisionDigest, segWindow, MAIN_SHOT_USAGES)) {
        return true;
      }
      if (d.verdict !== "selected") return false;
      if (!usageAllowed(d.usage, MAIN_SHOT_USAGES)) return false;
      if (!decisionMatchesBaselineScope(d, workBaselineScope, "select_or_gap")) return false;
      if (!decisionMatchesMediaTarget(d, mediaTarget)) return false;
      if (!sourceWindowsOverlap(d, segWindow)) return false;
      const selectedWin = normalizeDecisionWindow(d);
      return selectedWin.startMs !== undefined || selectedWin.endMs !== undefined;
    });
  };
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg.kind !== "video" || lockedFlags[i]) continue;
    const visSlot = seg.pictureSource?.inputSlot ?? seg.inputSlot;
    const visStart = seg.pictureSource?.startMs ?? seg.startMs;
    const visEnd = visStart + timeAnchorsSourceSpanMs(seg.timeAnchors, seg.durationMs);
    if (isSlotPhysicallyLockedByWorkMemory(visSlot, { startMs: visStart, endMs: visEnd })) {
      lockedFlags[i] = true;
    }
  }
  const resolveClipMemoryConstraints = (
    slot: number,
    media: ResolvedSlotMedia,
    segWindow: DirectorShotTimeRangeMs,
    allowedUsages: ReadonlySet<DirectorShotUsagePurpose>,
  ): {
    lockedByDecision: boolean;
    dialogueVerified: boolean;
    rejectedFullClip: boolean;
    rejectedRanges: DirectorShotTimeRangeMs[];
    requiredCheckedTimesMs: number[];
    inspectedTimesMs: number[];
    restrictedAuthRangesMs: DirectorShotTimeRangeMs[];
    hasPointOnlyVisualAuth: boolean;
  } => {
    if (!workMemory) {
      return {
        lockedByDecision: false,
        dialogueVerified: false,
        rejectedFullClip: false,
        rejectedRanges: [],
        requiredCheckedTimesMs: [],
        inspectedTimesMs: [],
        restrictedAuthRangesMs: [],
        hasPointOnlyVisualAuth: false,
      };
    }
    const ref = inputs[slot];
    const refRevId = ref?.kind === "artifact_revision" ? ref.revisionId : null;
    const mediaTarget = { revisionId: refRevId, blobId: media.blobId, blobDigest: media.digest };
    let lockedByDecision = false;
    let dialogueVerified = false;
    let rejectedFullClip = false;
    const rejectedRanges: DirectorShotTimeRangeMs[] = [];
    const requiredChecked = new Set<number>();
    const inspected = new Set<number>();
    let hasFullVisualReceipt = false;
    let hasPointVisualReceipt = false;
    const restrictedAuthRanges: DirectorShotTimeRangeMs[] = [];

    for (const d of activeDecisions) {
      if (matchesPhysicalCutLock(d, mediaTarget, media.revisionDigest, segWindow, allowedUsages)) {
        lockedByDecision = true;
        continue;
      }
      if (!usageAllowed(d.usage, allowedUsages)) continue;
      if (!decisionMatchesBaselineScope(d, workBaselineScope, d.verdict === "rejected" ? "reject" : "select_or_gap")) {
        continue;
      }
      if (!decisionMatchesMediaTarget(d, mediaTarget)) continue;
      if (d.verdict === "rejected") {
        const normWin = normalizeDecisionWindow(d);
        if (normWin.startMs !== undefined && normWin.endMs !== undefined) {
          rejectedRanges.push({ startMs: normWin.startMs, endMs: normWin.endMs });
        } else if (normWin.startMs !== undefined) {
          // 仅给 startMs 表示半开淘汰窗 [startMs, +∞)：按已核媒体 durationMs 闭合，与显式 endMs=durationMs 保持一致。
          if (normWin.startMs === 0) {
            rejectedFullClip = true;
          } else if (media.durationMs > normWin.startMs) {
            rejectedRanges.push({ startMs: normWin.startMs, endMs: media.durationMs });
          }
        } else if (d.startMs === undefined && d.endMs === undefined) {
          rejectedFullClip = true;
        }
        continue;
      }
      if (!sourceWindowsOverlap(d, segWindow)) continue;
      const selectedWin = normalizeDecisionWindow(d);
      if (selectedWin.startMs !== undefined || selectedWin.endMs !== undefined) {
        lockedByDecision = true;
      }
      for (const t of d.checkedTimesMs ?? []) {
        if (Number.isFinite(t) && t >= 0) {
          requiredChecked.add(t);
        }
      }
    }
    for (const r of workMemory.evidenceReceipts ?? []) {
      if (!receiptAllowedForWindow(r.usage, allowedUsages)) continue;
      const matched = decisionMatchesMediaTarget(
        { revisionId: r.revisionId, blobId: r.blobId, digest: r.blobDigest },
        mediaTarget,
      );
      if (!matched) continue;
      if (!decisionMatchesBaselineScope(r, workBaselineScope, "select_or_gap")) continue;
      const receiptOverlapsWindow = !r.sourceWindowMs || sourceWindowsOverlap(r.sourceWindowMs, segWindow);
      if (
        receiptOverlapsWindow
        && (
          r.dialogueStatus === "verified_match"
          || r.dialogueStatus === "stale_script_match"
          || r.dialogueStatus === "mismatch"
        )
      ) {
        dialogueVerified = true;
      }
      // 严守可核持久化视觉证据边界：缺 frames/sentAt/visualAuthMode 或过期基线的历史旧收据绝不假装真帧或扩权；
      // 复用 resolveEffectiveVisualAuthMode 严格区分 full / ranges / points，离散单点绝不合并成 [] 等同 full。
      if (!hasVerifiablePersistedVisualEvidence(r)) continue;
      const effectiveMode = resolveEffectiveVisualAuthMode(r.visualSentToModel, r);
      if (effectiveMode === "full") {
        hasFullVisualReceipt = true;
      } else if (effectiveMode === "ranges") {
        for (const rng of normalizeShotTimeRanges(r.authorizedRangesMs) ?? []) {
          restrictedAuthRanges.push(rng);
        }
      } else if (effectiveMode === "points") {
        hasPointVisualReceipt = true;
      }
      for (const f of r.frames ?? []) {
        if (f.sentAt?.trim() && f.frameDigest.trim() && isFrameTimeWithinReceiptAuth(f.timeMs, r)) {
          inspected.add(f.timeMs);
        }
      }
    }
    return {
      lockedByDecision,
      dialogueVerified,
      rejectedFullClip,
      rejectedRanges,
      requiredCheckedTimesMs: [...requiredChecked].sort((a, b) => a - b),
      inspectedTimesMs: [...inspected].sort((a, b) => a - b),
      restrictedAuthRangesMs: hasFullVisualReceipt ? [] : restrictedAuthRanges,
      hasPointOnlyVisualAuth: !hasFullVisualReceipt && restrictedAuthRanges.length === 0 && hasPointVisualReceipt,
    };
  };

  const brollWindows: SilentBrollWindowReport[] = [];
  const cutawayHandledSegmentIds = new Set<string>();

  let narration = ctx.narration ? { ...ctx.narration } : undefined;
  let music = ctx.music ? structuredClone(ctx.music) : undefined;
  let audioMix = ctx.audioMix ? { ...ctx.audioMix } : undefined;
  let musicPlan: MusicArrangementPlan | undefined;
  let subtitles = ctx.subtitles ? structuredClone(ctx.subtitles) : undefined;
  let visualPatches = ctx.visualPatches ? structuredClone(ctx.visualPatches) : undefined;

  const totalDurationMs = segments.reduce((sum, seg) => sum + seg.durationMs, 0);

  // 1) 按需解析独立配音或原声视频对应的同作品字幕状态（复用已验证事实，不跳过原声字幕决策）
  const narrationVerified = narration ? verifiedSlots.get(narration.inputSlot) : undefined;
  let narrationMedia: ResolvedSlotMedia | null = null;
  let narrationDurationMs: number | null = null;
  let workSubStatus: WorkSourceSubtitleStatus = { status: "none" };
  let workSubFromOriginalAudio = false;
  let dubProfile: DubSpeechProfile = {
    durationMs: 0,
    sourceKind: "none",
    confidence: "silent",
    firstOnsetMs: null,
    phrases: [],
    pauses: [],
  };

  if (narration && narrationVerified && narration.gain > 0) {
    workSubStatus = findWorkSubtitleStatusForSourceBlob(ctx.db, ctx.scope, ctx.workId, narrationVerified.blobId);
  } else if (!narration) {
    const audibleBlobIds = new Set<string>();
    for (const seg of segments) {
      if (seg.kind !== "video" || (seg.originalGain ?? 1) <= 0) continue;
      const info = verifiedSlots.get(seg.inputSlot);
      if (!info) continue;
      const probe = ctx.probes?.get(info.blobId);
      if (probe && probe.ok && probe.kind === "video" && !probe.hasAudio) continue;
      audibleBlobIds.add(info.blobId);
    }
    const approvedMatches: Array<Extract<WorkSourceSubtitleStatus, { status: "approved" }>> = [];
    const draftMatches: Array<Extract<WorkSourceSubtitleStatus, { status: "draft_pending_approval" }>> = [];
    for (const blobId of audibleBlobIds) {
      const st = findWorkSubtitleStatusForSourceBlob(ctx.db, ctx.scope, ctx.workId, blobId);
      if (st.status === "approved") approvedMatches.push(st);
      else if (st.status === "draft_pending_approval") draftMatches.push(st);
    }
    if (approvedMatches.length === 1) {
      workSubStatus = approvedMatches[0]!;
      workSubFromOriginalAudio = true;
    } else if (approvedMatches.length === 0 && draftMatches.length === 1) {
      workSubStatus = draftMatches[0]!;
      workSubFromOriginalAudio = true;
    }
  }

  const segmentAlignments: SegmentAlignmentReport[] = [];
  const jumpCuts: JumpCutReport[] = [];
  const lastSegInitial = segments[segments.length - 1];
  let tailShot: TailShotReport = {
    detected: false,
    originalTailDurationMs: lastSegInitial?.durationMs ?? 0,
    repaired: false,
    strategy: "none",
    finalTailDurationMs: lastSegInitial?.durationMs ?? 0,
    reason: "收尾镜头时长正常或未启用自动节奏调整。",
  };

  const ensureDubProfile = async (): Promise<DubSpeechProfile> => {
    if (dubProfile.sourceKind !== "none" || !narration || narration.gain <= 0) return dubProfile;
    narrationMedia ??= await getSlotMedia(narration.inputSlot);
    if (!narrationMedia || narrationMedia.kind !== "audio") return dubProfile;
    narrationDurationMs = narrationMedia.durationMs;
    const dubEnvelope = await ensureActivity(narrationMedia, activityCache, ctx.signal);
    const words = narrationMedia.dub?.boundaries.length
      ? narrationMedia.dub.boundaries
      : workSubStatus.status === "approved" && workSubStatus.words.length
        ? workSubStatus.words
        : undefined;
    dubProfile = buildDubSpeechProfile(narrationMedia.durationMs, dubEnvelope, words);
    return dubProfile;
  };

  if (ctx.allowSegmentOptimization) {
    // 2) 首段气口留白（仅在首段 startMs===0、静音、无 pictureSource/timeAnchors、配音从 0 起播且有余量时微调，天然幂等）
    if (
      narration
      && narration.gain > 0
      && narration.timelineStartMs === 0
      && !isLockedIndex(0)
      && segments[0]?.kind === "video"
      && segments[0].startMs === 0
      && !segments[0].pictureSource
      && !segments[0].timeAnchors
      && (segments[0].originalGain ?? 1) === 0
    ) {
      const seg0 = segments[0];
      const vis0 = await getSlotMedia(seg0.inputSlot);
      if (vis0?.kind === "video" && vis0.hasAudio) {
        const profile = await ensureDubProfile();
        if (narrationDurationMs !== null && profile.firstOnsetMs !== null) {
          const act0 = await ensureActivity(vis0, activityCache, ctx.signal);
          // 预留 20ms 容器封装余量，保证偏移后的配音严格满足 timelineStartMs + narrationDurationMs <= totalDurationMs
          const headroomMs = totalDurationMs - narrationDurationMs - 20;
          if (
            (act0.speechConfidence === "high" || act0.speechConfidence === "medium")
            && act0.firstOnsetMs !== null
            && act0.firstOnsetMs > profile.firstOnsetMs + 140
            && headroomMs >= 160
          ) {
            const desiredLead = Math.min(380, headroomMs, act0.firstOnsetMs - profile.firstOnsetMs);
            const maxCueEnd = workSubStatus.status === "approved"
              ? Math.max(0, ...workSubStatus.cues.map(c => c.endMs))
              : narrationDurationMs;
            if (desiredLead >= 140 && desiredLead + Math.max(narrationDurationMs, maxCueEnd) <= totalDurationMs) {
              narration = { ...narration, timelineStartMs: Math.round(desiredLead) };
              changed = true;
            }
          }
        }
      }
    }

    // 3) 仅按需测算静音且带原声的口播视频段，绝不对无声素材/保留原声段/非相关输入整条解音
    let cursorMs = 0;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      if (seg.kind === "video" && narration && narration.gain > 0) {
        const visSlot = seg.pictureSource?.inputSlot ?? seg.inputSlot;
        const locked = isLockedIndex(i);
        const keepsOrigAudio = (seg.originalGain ?? 1) > 0;
        const hasExistingAnchors = Boolean(seg.timeAnchors && seg.timeAnchors.length >= 2);
        if (locked || hasExistingAnchors || keepsOrigAudio) {
          segmentAlignments.push({
            segmentIndex: i,
            inputSlot: visSlot,
            status: keepsOrigAudio ? "keeps_original_audio" : "preserved_existing",
            sourceSpeechConfidence: "silent",
            sourceFirstOnsetMs: null,
            dubFirstOnsetMs: null,
            beforeOffsetMs: null,
            afterOffsetMs: null,
            appliedStartMs: seg.pictureSource?.startMs ?? seg.startMs,
            anchorCount: seg.timeAnchors?.length ?? 0,
            reason: keepsOrigAudio
              ? "该段保留原声（originalGain > 0），不重定时画面以免与原声脱节。"
              : locked
                ? "该段已被用户或参数锁定切点，保留原入点与时序。"
                : "该段已显式提供 timeAnchors，原样保留。",
          });
        } else {
          const visMedia = await getSlotMedia(visSlot);
          if (visMedia?.kind === "video") {
            if (!visMedia.hasAudio) {
              segmentAlignments.push({
                segmentIndex: i,
                inputSlot: visSlot,
                status: "silent_source",
                sourceSpeechConfidence: "silent",
                sourceFirstOnsetMs: null,
                dubFirstOnsetMs: null,
                beforeOffsetMs: null,
                afterOffsetMs: null,
                appliedStartMs: seg.pictureSource?.startMs ?? seg.startMs,
                anchorCount: 0,
                reason: "源视频无有效人声轨（空镜或无声画面），按原 1x 节奏保留。",
                alternatives: ["将该段作为空镜/B-roll 使用，或更换带有可测原声的口播原片进行节奏对齐。"],
              });
            } else {
              const profile = await ensureDubProfile();
              const act = await ensureActivity(visMedia, activityCache, ctx.signal);
              const aligned = alignTalkingSegmentToDub({
                segmentIndex: i,
                segment: seg,
                timelineStartMs: cursorMs,
                narrationStartMs: narration.timelineStartMs,
                sourceDurationMs: visMedia.durationMs,
                sourceFps: visMedia.fps,
                targetFps: ctx.fps,
                sourceActivity: act,
                dubProfile: profile,
                locked: false,
              });
              if (aligned.segment !== seg) {
                segments[i] = aligned.segment;
                changed = true;
              }
              segmentAlignments.push(aligned.report);
            }
          }
        }
      }
      cursorMs += seg.durationMs;
    }

    // 4) 同源同机位硬跳剪检测：仅在相邻两段指向同一视频 blob 且源时间跳变时按需解码 2 帧；
    //    遮剪严格仅使用 Pi 显式传入的 cutawayInputs（explicitCutawaySlotStart..），绝不盲抓 inputs 里无关无声槽。
    const usedRangesByBlob = new Map<string, Array<[number, number]>>();
    const recordUsed = (blobId: string, startMs: number, endMs: number) => {
      const list = usedRangesByBlob.get(blobId) ?? [];
      list.push([startMs, endMs]);
      usedRangesByBlob.set(blobId, list);
    };
    const recordAllCurrentUsed = () => {
      usedRangesByBlob.clear();
      for (const seg of segments) {
        if (seg.kind !== "video") continue;
        const vs = seg.pictureSource?.inputSlot ?? seg.inputSlot;
        const info = verifiedSlots.get(vs);
        if (!info) continue;
        const vStart = seg.pictureSource?.startMs ?? seg.startMs;
        recordUsed(info.blobId, vStart, vStart + timeAnchorsSourceSpanMs(seg.timeAnchors, seg.durationMs));
      }
    };

    let explicitCutawaysResolved: number[] | null = null;
    const getExplicitCutawaySlots = async (): Promise<number[]> => {
      if (explicitCutawaysResolved !== null) return explicitCutawaysResolved;
      explicitCutawaysResolved = [];
      if (ctx.explicitCutawaySlotStart === undefined) return explicitCutawaysResolved;
      for (let slot = ctx.explicitCutawaySlotStart; slot < inputs.length; slot++) {
        const m = await getSlotMedia(slot);
        if (!m || m.kind !== "video" || m.durationMs < 1000) continue;
        // 尊重 Pi 显式选定传入的授权空镜/B-roll（Flow 等通道空镜常自带环境音轨，插入遮剪时原声静音不混入）
        explicitCutawaysResolved.push(slot);
      }
      return explicitCutawaysResolved;
    };

    let cutCursorMs = 0;
    let recordedInitialUsed = false;
    for (let i = 0; i < segments.length - 1; i++) {
      const left = segments[i]!;
      const right = segments[i + 1]!;
      cutCursorMs += left.durationMs;
      if (left.kind !== "video" || right.kind !== "video") continue;

      const leftVisSlot = left.pictureSource?.inputSlot ?? left.inputSlot;
      const rightVisSlot = right.pictureSource?.inputSlot ?? right.inputSlot;
      const leftInfo = verifiedSlots.get(leftVisSlot);
      const rightInfo = verifiedSlots.get(rightVisSlot);
      if (!leftInfo || !rightInfo || leftInfo.blobId !== rightInfo.blobId) continue;

      const leftVisStart = left.pictureSource?.startMs ?? left.startMs;
      const leftVisEnd = leftVisStart + timeAnchorsSourceSpanMs(left.timeAnchors, left.durationMs);
      const rightVisStart = right.pictureSource?.startMs ?? right.startMs;
      const sourceJumpMs = Math.abs(rightVisStart - leftVisEnd);
      if (sourceJumpMs <= MIN_JUMP_GAP_MS) continue;
      if (left.framing !== right.framing || Boolean(left.flipHorizontal) !== Boolean(right.flipHorizontal)) continue;

      const leftVisMedia = await getSlotMedia(leftVisSlot);
      if (!leftVisMedia || leftVisMedia.kind !== "video") continue;
      const deltaScore = await measureJumpCutVisualDelta(
        leftVisMedia.filePath,
        leftVisEnd,
        rightVisStart,
        leftVisMedia.durationMs,
        ctx.signal,
      );
      if (deltaScore === null || deltaScore > SAME_CAMERA_JUMP_DELTA_MAX) continue;

      const shiftsLaterExplicitShotLock = cutConstraints.lockedShotIndices.some(shotIdx => shotIdx - 1 > i);
      const lockedJump = isLockedIndex(i) || isLockedIndex(i + 1) || shiftsLaterExplicitShotLock;
      if (lockedJump) {
        jumpCuts.push({
          betweenSegments: [i, i + 1],
          cutTimelineMs: cutCursorMs,
          sourceInputSlot: leftVisSlot,
          sourceJumpMs,
          visualDeltaScore: deltaScore,
          repaired: false,
          reason: "检测到同源同机位硬跳剪，但用户锁定了切点，保留原切法。",
          alternatives: ["如允许调整切点，可在跳剪处提供语义匹配的授权空镜（cutawayInputs）做 1.2–2.0s 遮剪过渡，或对后段启用 framing='tight_upper' 切换景别。"],
        });
        continue;
      }

      const explicitCutaways = await getExplicitCutawaySlots();
      const brollSlot = explicitCutaways.find(slot => {
        const info = verifiedSlots.get(slot);
        return info && info.blobId !== leftVisMedia.blobId;
      });
      const leftAudioMedia = (left.originalGain ?? 1) > 0 ? await getSlotMedia(left.inputSlot) : null;
      const rightAudioMedia = (right.originalGain ?? 1) > 0 ? await getSlotMedia(right.inputSlot) : null;
      const leftHasOriginalAudio = Boolean(leftAudioMedia?.hasAudio && (left.originalGain ?? 1) > 0);
      const rightHasOriginalAudio = Boolean(rightAudioMedia?.hasAudio && (right.originalGain ?? 1) > 0);
      const neededExtraSlots = leftHasOriginalAudio || rightHasOriginalAudio ? 2 : 1;

      if (brollSlot === undefined || segments.length + neededExtraSlots > MAX_MIXED_SEGMENTS) {
        jumpCuts.push({
          betweenSegments: [i, i + 1],
          cutTimelineMs: cutCursorMs,
          sourceInputSlot: leftVisSlot,
          sourceJumpMs,
          visualDeltaScore: deltaScore,
          repaired: false,
          reason: brollSlot === undefined
            ? `检测到第 ${i + 1}→${i + 2} 段同源同机位硬跳剪（源跳变 ${sourceJumpMs}ms，画面差 ${deltaScore}），未提供显式语义空镜（cutawayInputs），不盲选无关无声素材。`
            : `检测到同源同机位硬跳剪，但镜头数已接近 ${MAX_MIXED_SEGMENTS} 段上限，未自动插入遮剪段。`,
          alternatives: [
            "在 plan_mixed_cut.cutawayInputs 中显式传入语义匹配且已授权的空镜/B-roll（时长 >= 1.2s），自动在声画停顿处遮剪；",
            "或调用 search_materials / import_material 引入语义相关免费空镜后再规划；",
            "或对后段设置 framing='tight_upper' 通过景别切换缓解跳剪。",
          ],
        });
        continue;
      }

      const brollMedia = (await getSlotMedia(brollSlot))!;
      const maxBorrowLeft = Math.max(0, left.durationMs - MIN_REMAINING_AFTER_BRIDGE_MS);
      const maxBorrowRight = Math.max(0, right.durationMs - MIN_REMAINING_AFTER_BRIDGE_MS);
      const maxBridge = Math.min(2200, brollMedia.durationMs, maxBorrowLeft + maxBorrowRight);
      if (maxBridge < 1000) {
        jumpCuts.push({
          betweenSegments: [i, i + 1],
          cutTimelineMs: cutCursorMs,
          sourceInputSlot: leftVisSlot,
          sourceJumpMs,
          visualDeltaScore: deltaScore,
          repaired: false,
          reason: "检测到同源同机位硬跳剪，但相邻两段时长过短，插入遮剪会导致前后镜头不足 1.2s。",
          alternatives: ["对后段设置 framing='tight_upper' 切换景别，或合入更长空镜覆盖其中一句。"],
        });
        continue;
      }

      let borrowLeft = Math.min(maxBorrowLeft, Math.round(Math.min(DEFAULT_BRIDGE_MS, maxBridge) * 0.45));
      let borrowRight = Math.min(maxBorrowRight, Math.min(DEFAULT_BRIDGE_MS, maxBridge) - borrowLeft);
      if (borrowLeft + borrowRight < 1000) borrowLeft = Math.min(maxBorrowLeft, 1000 - borrowRight);
      if (borrowLeft + borrowRight < 1000) borrowRight = Math.min(maxBorrowRight, 1000 - borrowLeft);

      if (narration && narration.gain > 0) {
        const profile = await ensureDubProfile();
        for (const pause of profile.pauses) {
          const pMid = Math.round((pause.startMs + pause.endMs) / 2) + narration.timelineStartMs;
          if (Math.abs(pMid - (cutCursorMs - borrowLeft)) <= 350 && cutCursorMs - pMid >= 200 && cutCursorMs - pMid <= maxBorrowLeft) {
            borrowLeft = cutCursorMs - pMid;
          }
          if (Math.abs(pMid - (cutCursorMs + borrowRight)) <= 350 && pMid - cutCursorMs >= 200 && pMid - cutCursorMs <= maxBorrowRight) {
            borrowRight = pMid - cutCursorMs;
          }
        }
      }

      const bridgeMs = borrowLeft + borrowRight;
      if (bridgeMs < 1000 || bridgeMs > brollMedia.durationMs) {
        jumpCuts.push({
          betweenSegments: [i, i + 1],
          cutTimelineMs: cutCursorMs,
          sourceInputSlot: leftVisSlot,
          sourceJumpMs,
          visualDeltaScore: deltaScore,
          repaired: false,
          reason: "检测到同源同机位硬跳剪，但可用过渡窗口不足 1.0s。",
          alternatives: ["提供更长空镜或对后段设置 framing='tight_upper' 切换景别。"],
        });
        continue;
      }

      if (!recordedInitialUsed) {
        recordAllCurrentUsed();
        recordedInitialUsed = true;
      }
      const brollUsedRanges = usedRangesByBlob.get(brollMedia.blobId) ?? [];
      let brollStart = findUnusedSourceWindow(brollUsedRanges, brollMedia.durationMs, bridgeMs);
      if (brollStart === null) continue;
      if ((ctx.allowSilentBrollWindowing ?? true) && !forbidsAutoWindow && brollMedia.durationMs - bridgeMs >= MIN_BROLL_HEADROOM_MS) {
        const memConstraint = resolveClipMemoryConstraints(brollSlot, brollMedia, {
          startMs: brollStart,
          endMs: brollStart + bridgeMs,
        }, CUTAWAY_SHOT_USAGES);
        if (
          !memConstraint.lockedByDecision
          && !memConstraint.dialogueVerified
          && !memConstraint.rejectedFullClip
          && !memConstraint.hasPointOnlyVisualAuth
        ) {
          const brollProfile = await scanSilentBrollVisualProfile(brollMedia, {
            ...(ctx.signal ? { signal: ctx.signal } : {}),
          });
          const brollChoice = chooseSilentBrollStartMs({
            sourceDurationMs: brollMedia.durationMs,
            requestedDurationMs: bridgeMs,
            profile: brollProfile,
            currentStartMs: brollStart,
            usedRanges: brollUsedRanges,
            requiredCheckedTimesMs: memConstraint.requiredCheckedTimesMs,
            inspectedTimesMs: memConstraint.inspectedTimesMs,
            rejectedRanges: memConstraint.rejectedRanges,
            restrictedAuthRangesMs: memConstraint.restrictedAuthRangesMs,
            hasPointOnlyVisualAuth: memConstraint.hasPointOnlyVisualAuth,
          });
          if (brollChoice) brollStart = brollChoice.startMs;
        }
      }

      const trimmedLeft = borrowLeft > 0 ? trimVideoSegmentTail(left, borrowLeft, ctx.fps, leftVisMedia.fps) : left;
      const trimmedRight = borrowRight > 0 ? trimVideoSegmentHead(right, borrowRight, ctx.fps, leftVisMedia.fps) : right;
      if (!trimmedLeft || !trimmedRight) {
        jumpCuts.push({
          betweenSegments: [i, i + 1],
          cutTimelineMs: cutCursorMs,
          sourceInputSlot: leftVisSlot,
          sourceJumpMs,
          visualDeltaScore: deltaScore,
          repaired: false,
          reason: "检测到同源同机位硬跳剪，但重定时锚点无法无损拆分，未强行插入遮剪。",
          alternatives: ["提供更宽松的切点窗口后重跑规划，或对后段设置 framing='tight_upper' 切换景别。"],
        });
        continue;
      }

      const insertedSegments: MixedVideoSegment[] = [];
      const insertedIds: string[] = [];
      if (!leftHasOriginalAudio && !rightHasOriginalAudio) {
        insertedSegments.push({
          kind: "video",
          inputSlot: brollSlot,
          startMs: brollStart,
          durationMs: bridgeMs,
          originalGain: 0,
        });
        insertedIds.push(`cutaway-${i + 1}`);
      } else {
        let brollOffset = brollStart;
        if (borrowLeft > 0) {
          insertedSegments.push({
            kind: "video",
            inputSlot: left.inputSlot,
            startMs: left.startMs + trimmedLeft.durationMs,
            durationMs: borrowLeft,
            originalGain: left.originalGain ?? 1,
            pictureSource: { inputSlot: brollSlot, startMs: brollOffset },
          });
          insertedIds.push(`cutaway-${i + 1}a`);
          brollOffset += borrowLeft;
        }
        if (borrowRight > 0) {
          insertedSegments.push({
            kind: "video",
            inputSlot: right.inputSlot,
            startMs: right.startMs,
            durationMs: borrowRight,
            originalGain: right.originalGain ?? 1,
            pictureSource: { inputSlot: brollSlot, startMs: brollOffset },
          });
          insertedIds.push(`cutaway-${i + 1}b`);
        }
      }

      // 不占用后续原镜头的身份，避免口型或手工锁点随重名迁移到空镜。
      for (const [index, id] of insertedIds.entries()) {
        let suffix = 2;
        while (segmentIds.includes(insertedIds[index]!)) insertedIds[index] = `${id}-${suffix++}`;
      }
      segments.splice(i, 2, trimmedLeft, ...insertedSegments, trimmedRight);
      segmentIds.splice(i, 2, segmentIds[i]!, ...insertedIds, segmentIds[i + 1]!);
      lockedFlags.splice(i, 2, Boolean(lockedFlags[i]), ...insertedIds.map(() => false), Boolean(lockedFlags[i + 1]));
      for (const insertedId of insertedIds) cutawayHandledSegmentIds.add(insertedId);
      recordUsed(brollMedia.blobId, brollStart, brollStart + bridgeMs);
      changed = true;
      jumpCuts.push({
        betweenSegments: [i, i + 1],
        cutTimelineMs: cutCursorMs,
        sourceInputSlot: leftVisSlot,
        sourceJumpMs,
        visualDeltaScore: deltaScore,
        repaired: true,
        bridgeInputSlot: brollSlot,
        bridgeDurationMs: bridgeMs,
        reason: `已在同源同机位硬跳剪处（${cutCursorMs}ms，画面差 ${deltaScore}）插入 Pi 选定的 ${bridgeMs}ms 授权空镜（槽位 ${brollSlot}）完成遮剪，保持总时长与配音不变。`,
      });
      cutCursorMs = cutCursorMs - borrowLeft + bridgeMs;
      i += insertedSegments.length;
    }

    // 5) 防止不足 1 秒的无意义尾镜（严格保护图片片尾/logo、有声尾镜、带尾段贴片或字卡的尾镜及锁定切点）
    const lastIdx = segments.length - 1;
    const tailSeg = segments[lastIdx];
    const tailTimelineStartMs = tailSeg ? totalDurationMs - tailSeg.durationMs : 0;
    if (
      segments.length >= 2
      && totalDurationMs >= SHORT_TAIL_MIN_FILM_MS
      && tailSeg
      && tailSeg.durationMs < SHORT_TAIL_MAX_MS
      && segments[lastIdx - 1]!.durationMs >= SHORT_TAIL_MIN_PREV_MS
    ) {
      const prevIdx = lastIdx - 1;
      const prevSeg = segments[prevIdx]!;
      const tailHasOverlay = hasTailAnchoredOverlay(tailTimelineStartMs, visualPatches, ctx.dataCards);
      const tailMedia = tailSeg.kind === "video" ? await getSlotMedia(tailSeg.inputSlot) : null;
      const tailIsAudible = tailSeg.kind === "video" && (tailSeg.originalGain ?? 1) > 0 && Boolean(tailMedia?.hasAudio);

      const lip = parseLipSyncConfig(ctx.lipSync);
      const tailHasLip = lip && (lip.segmentIndices
        ? lip.segmentIndices.some(i => ctx.segmentIds[i] === segmentIds[lastIdx])
        : tailSeg.kind === "video" && tailSeg.originalGain === 0 && !tailSeg.pictureSource);
      if (tailSeg.kind === "image" || tailIsAudible || tailHasOverlay || tailHasLip) {
        tailShot = {
          detected: true,
          originalTailDurationMs: tailSeg.durationMs,
          repaired: false,
          strategy: "preserved_intentional",
          finalTailDurationMs: tailSeg.durationMs,
          reason: tailSeg.kind === "image"
            ? `末尾 ${tailSeg.durationMs}ms 为独立图片片尾/Logo，完整保留不吸收。`
            : tailIsAudible
              ? `末尾 ${tailSeg.durationMs}ms 含有效原声（originalGain > 0），完整保留不吸收。`
              : tailHasLip
                ? "末镜承担口型同步，保留原镜头。"
                : `末尾 ${tailSeg.durationMs}ms 带有专属贴片/字幕标或字卡，完整保留不吸收。`,
        };
      } else if (isLockedIndex(lastIdx) || isLockedIndex(prevIdx)) {
        tailShot = {
          detected: true,
          originalTailDurationMs: tailSeg.durationMs,
          repaired: false,
          strategy: "preserved_locked",
          finalTailDurationMs: tailSeg.durationMs,
          reason: `末尾镜头仅 ${tailSeg.durationMs}ms（< 1s），但用户已锁定切点，按原样保留。`,
          alternatives: ["若允许调整收尾，可将前一段延长吸收该短尾镜以自然收口。"],
        };
      } else {
        let absorbed: MixedSegment | null = null;
        if (prevSeg.kind === "image") {
          absorbed = { ...prevSeg, durationMs: prevSeg.durationMs + tailSeg.durationMs };
        } else {
          const prevVisSlot = prevSeg.pictureSource?.inputSlot ?? prevSeg.inputSlot;
          const prevVisMedia = await getSlotMedia(prevVisSlot);
          const prevAudioMedia = await getSlotMedia(prevSeg.inputSlot);
          if (prevVisMedia?.kind === "video" && prevAudioMedia) {
            absorbed = extendVideoSegmentTail(
              prevSeg,
              tailSeg.durationMs,
              prevVisMedia.durationMs,
              prevAudioMedia.durationMs,
              ctx.fps,
              prevVisMedia.fps,
            );
          }
        }

        if (absorbed) {
          segments.splice(prevIdx, 2, absorbed);
          segmentIds.splice(prevIdx, 2, segmentIds[prevIdx]!);
          lockedFlags.splice(prevIdx, 2, Boolean(lockedFlags[prevIdx]));
          changed = true;
          tailShot = {
            detected: true,
            originalTailDurationMs: tailSeg.durationMs,
            repaired: true,
            strategy: "absorbed_into_previous",
            finalTailDurationMs: absorbed.durationMs,
            reason: `已将末尾不足 1 秒的无声补齐尾镜（${tailSeg.durationMs}ms）由前一段真实余量自然吸收，末段收口延长至 ${absorbed.durationMs}ms，总时长与配音不变。`,
          };
        } else {
          const needBorrow = TARGET_BORROWED_TAIL_MS - tailSeg.durationMs;
          let borrowedOk = false;
          if (prevSeg.durationMs - needBorrow >= MIN_REMAINING_AFTER_BRIDGE_MS) {
            const prevTrimmed = prevSeg.kind === "image"
              ? { ...prevSeg, durationMs: prevSeg.durationMs - needBorrow }
              : await (async () => {
                  const pm = await getSlotMedia(prevSeg.pictureSource?.inputSlot ?? prevSeg.inputSlot);
                  return pm ? trimVideoSegmentTail(prevSeg, needBorrow, ctx.fps, pm.fps) : null;
                })();
            let tailExtended: MixedSegment | null = null;
            if (prevTrimmed) {
              const tm = await getSlotMedia(tailSeg.pictureSource?.inputSlot ?? tailSeg.inputSlot);
              const tam = await getSlotMedia(tailSeg.inputSlot);
              if (tm?.kind === "video" && tam) {
                const directExt = extendVideoSegmentTail(tailSeg, needBorrow, tm.durationMs, tam.durationMs, ctx.fps, tm.fps);
                if (directExt) {
                  tailExtended = directExt;
                } else if (!tailSeg.timeAnchors && tailSeg.startMs >= needBorrow) {
                  tailExtended = tailSeg.pictureSource
                    ? tailSeg.pictureSource.startMs >= needBorrow
                      ? {
                          ...tailSeg,
                          startMs: tailSeg.startMs - needBorrow,
                          durationMs: tailSeg.durationMs + needBorrow,
                          pictureSource: { ...tailSeg.pictureSource, startMs: tailSeg.pictureSource.startMs - needBorrow },
                        }
                      : null
                    : { ...tailSeg, startMs: tailSeg.startMs - needBorrow, durationMs: tailSeg.durationMs + needBorrow };
                }
              }
            }
            if (prevTrimmed && tailExtended) {
              segments[prevIdx] = prevTrimmed;
              segments[lastIdx] = tailExtended;
              changed = true;
              borrowedOk = true;
              tailShot = {
                detected: true,
                originalTailDurationMs: tailSeg.durationMs,
                repaired: true,
                strategy: "extended_from_previous",
                finalTailDurationMs: tailExtended.durationMs,
                reason: `前段源余量不足以直接吸收，已安全重分配前段边界使尾镜延长至 ${tailExtended.durationMs}ms，消除不足 1 秒的闪现尾镜。`,
              };
            }
          }
          if (!borrowedOk) {
            tailShot = {
              detected: true,
              originalTailDurationMs: tailSeg.durationMs,
              repaired: false,
              strategy: "insufficient_source",
              finalTailDurationMs: tailSeg.durationMs,
              reason: `末尾镜头仅 ${tailSeg.durationMs}ms（< 1s），且前后源素材余量均不足以无损吸收或延展，未凭空补帧。`,
              alternatives: ["请更换余量更充足的收尾镜头，或把倒数第二镜替换为时长更长的素材自然收口。"],
            };
          }
        }
      }
    }

    // 6) 混音防爆音微淡入淡出：仅在未显式指定 audioMix 且未启用音频直拷贝保护时，给多段有声拼接补轻柔 18ms 交叉淡化
    if (!audioMix && ctx.audioProtection !== "copy_if_compatible") {
      let audibleOriginalSegments = 0;
      for (const seg of segments) {
        if (seg.kind === "video" && (seg.originalGain ?? 1) > 0) {
          const m = await getSlotMedia(seg.inputSlot);
          if (m?.hasAudio) audibleOriginalSegments++;
        }
      }
      if (audibleOriginalSegments >= 2) {
        audioMix = { preset: "balanced", cutCrossfadeMs: 18 };
        changed = true;
      }
    }
  }

  // 7) 纯结构化语音字幕绑定、偏移、待审草稿直出与反批量 text_patch 护栏
  const timelineOffsetMs = narration?.timelineStartMs ?? 0;
  const subtitleDecision = resolvePlannerSubtitleDecision(ctx.subtitleDecision, ctx.requestText);
  const requestsSubsByTurn =
    subtitleDecision.requiresSubtitles
    && !subtitleDecision.forbidsSubtitles
    && !subtitleDecision.conflict
    && !subtitleDecision.factsCorrupt;
  const forbidsSubs =
    subtitleDecision.forbidsSubtitles
    || subtitleDecision.conflict
    || subtitleDecision.factsCorrupt;
  const narrationRefTexts: string[] = [];
  if (narration && narration.gain > 0 && narrationVerified) {
    if (narrationVerified.dub?.text) narrationRefTexts.push(narrationVerified.dub.text);
    if (narrationVerified.dub?.boundaries.length) {
      narrationRefTexts.push(narrationVerified.dub.boundaries.map(b => b.text).join(""));
    }
  }
  if ((workSubStatus.status === "approved" || workSubStatus.status === "draft_pending_approval") && workSubStatus.cues.length) {
    narrationRefTexts.push(workSubStatus.cues.map(c => c.text).join(""));
  }
  const bulkTextPatches = detectBulkSubtitleTextPatches(visualPatches, totalDurationMs, narrationRefTexts);
  let subtitlePlan: SubtitlePlanReport;

  if (subtitles) {
    // 保护作品下已认可或用户手改同源字幕不被未审/旧版静默覆盖；同源新待审草稿允许直接绑定直出初剪草稿（保持草稿态，绝不伪造 approved）。
    if (
      (workSubStatus.status === "approved" || (workSubStatus.status === "draft_pending_approval" && workSubStatus.manualEdited))
      && workSubStatus.trackRef.revisionId !== subtitles.track.revisionId
    ) {
      const label = workSubStatus.status === "approved" ? "已认可字幕轨" : "用户手改字幕草稿";
      throw new AgentToolError(
        "INVALID_INPUT",
        `当前作品同音源已存在${label} v${workSubStatus.revisionNumber}（artifactId="${workSubStatus.trackRef.artifactId}", revisionId="${workSubStatus.trackRef.revisionId}"），禁止用其他未审草稿或旧版（${subtitles.track.revisionId}）静默覆盖。`,
      );
    }
    if (workSubStatus.status === "draft_pending_approval" && workSubStatus.trackRef.revisionId === subtitles.track.revisionId) {
      const firstCueStartMs = workSubStatus.cues.length ? workSubStatus.cues[0]!.startMs + timelineOffsetMs : undefined;
      const lastCueEndMs = workSubStatus.cues.length ? workSubStatus.cues[workSubStatus.cues.length - 1]!.endMs + timelineOffsetMs : undefined;
      subtitlePlan = {
        status: "already_bound",
        timelineOffsetMs,
        draftTrackRef: subtitles.track,
        manualEdited: workSubStatus.manualEdited,
        cueCount: workSubStatus.cueCount,
        ...(firstCueStartMs !== undefined ? { firstCueStartMs } : {}),
        ...(lastCueEndMs !== undefined ? { lastCueEndMs } : {}),
        note: `已绑定同源待审字幕草稿 v${workSubStatus.revisionNumber} 用于初剪成片草稿（自动偏移 +${timelineOffsetMs}ms，保持草稿态，未伪造认可记录）。`,
      };
    } else {
      const cueCount = workSubStatus.status === "approved" ? workSubStatus.cueCount : undefined;
      const firstCueStartMs = workSubStatus.status === "approved" && workSubStatus.cues.length
        ? workSubStatus.cues[0]!.startMs + timelineOffsetMs
        : undefined;
      const lastCueEndMs = workSubStatus.status === "approved" && workSubStatus.cues.length
        ? workSubStatus.cues[workSubStatus.cues.length - 1]!.endMs + timelineOffsetMs
        : undefined;
      subtitlePlan = {
        status: "already_bound",
        timelineOffsetMs,
        approvedTrackRef: subtitles.track,
        ...(cueCount !== undefined ? { cueCount } : {}),
        ...(firstCueStartMs !== undefined ? { firstCueStartMs } : {}),
        ...(lastCueEndMs !== undefined ? { lastCueEndMs } : {}),
        note: `已绑定作品内字幕轨（成片自动偏移 +${timelineOffsetMs}ms），原样保留已校对内容，勿再手填 text_patch。`,
      };
    }
  } else if ((!narration || !narrationVerified) && !workSubFromOriginalAudio) {
    subtitlePlan = {
      status: "no_narration",
      timelineOffsetMs: 0,
      note: "当前方案无独立配音轨；若需原声字幕请先调用 create_subtitles 生成字幕轨后绑定 subtitles。",
    };
  } else if (forbidsSubs) {
    if (ctx.enforceBulkTextPatchGuard && bulkTextPatches.isBulkEmulation) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `当前字幕策略已禁止字幕，请移除 ${bulkTextPatches.indices.size} 条与配音相符的底部模拟字幕 text_patch 后重试（非字幕类数据卡或角标不受影响）。`,
      );
    }
    subtitlePlan = {
      status: workSubStatus.status === "approved" ? "approved_ready" : workSubStatus.status === "draft_pending_approval" ? "draft_pending_approval" : "needs_create_subtitles",
      timelineOffsetMs,
      ...(workSubStatus.status === "approved" ? { approvedTrackRef: workSubStatus.trackRef, cueCount: workSubStatus.cueCount } : {}),
      ...(workSubStatus.status === "draft_pending_approval" ? { draftTrackRef: workSubStatus.trackRef, cueCount: workSubStatus.cueCount } : {}),
      note: "当前字幕策略明确要求无字幕，未自动绑定字幕轨。",
    };
  } else if (workSubStatus.status === "approved") {
    const allowedByFreeze =
      !ctx.allowedSubtitleRevisionIds || ctx.allowedSubtitleRevisionIds.has(workSubStatus.trackRef.revisionId);
    if (ctx.enforceBulkTextPatchGuard && bulkTextPatches.isBulkEmulation && !allowedByFreeze) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `不要用 ${bulkTextPatches.indices.size} 条底部 text_patch 模拟全片配音字幕；当前自动续剪的冻结清单未包含该字幕修订，不能越权自动绑定。`,
      );
    }
    const shouldBindApproved =
      allowedByFreeze
      && (
        bulkTextPatches.isBulkEmulation
        || !ctx.enforceBulkTextPatchGuard
        || (ctx.allowSegmentOptimization && requestsSubsByTurn)
      );
    let canProjectOriginalSub = true;
    if (shouldBindApproved && workSubFromOriginalAudio) {
      const realSlots = new Map<number, string>();
      for (const [slot, info] of verifiedSlots.entries()) realSlots.set(slot, info.blobId);
      try {
        renderedCues(ctx.db, ctx.scope, ctx.workId, {
          assembly: "mixed_concat",
          segments: segments as MixedConcatSegments,
          subtitles: { track: workSubStatus.trackRef, mode: "burn_in" },
        }, realSlots, { allowUnapprovedHeadDraft: true });
      } catch {
        canProjectOriginalSub = false;
      }
    }
    let replacedCount = 0;
    if (shouldBindApproved && canProjectOriginalSub) {
      subtitles = { track: workSubStatus.trackRef, mode: "burn_in" };
      changed = true;
      if (bulkTextPatches.isBulkEmulation && visualPatches) {
        replacedCount = bulkTextPatches.indices.size;
        const kept = visualPatches.filter((_, idx) => !bulkTextPatches.indices.has(idx));
        visualPatches = kept.length > 0 ? (kept as MixedConcatVisualPatches) : undefined;
      }
    }
    const firstCueStartMs = workSubStatus.cues[0] ? workSubStatus.cues[0]!.startMs + timelineOffsetMs : 0;
    const lastCueEndMs = workSubStatus.cues.at(-1) ? workSubStatus.cues.at(-1)!.endMs + timelineOffsetMs : 0;
    const maxCueDurationMs = Math.max(0, ...workSubStatus.cues.map(c => c.endMs - c.startMs));
    subtitlePlan = {
      status: "approved_ready",
      timelineOffsetMs,
      approvedTrackRef: workSubStatus.trackRef,
      manualEdited: workSubStatus.manualEdited,
      cueCount: workSubStatus.cueCount,
      firstCueStartMs,
      lastCueEndMs,
      maxCueDurationMs,
      ...(replacedCount > 0 ? { bulkTextPatchesReplaced: replacedCount } : {}),
      note: replacedCount > 0
        ? `检测到 ${replacedCount} 条与配音文案相符的底部模拟字幕 text_patch，已自动改绑本作品已认可字幕轨 v${workSubStatus.revisionNumber}（${workSubStatus.cueCount} 条，自动偏移 +${timelineOffsetMs}ms，零改动已校对文案）并保留其余角标/数据卡贴片。`
        : `本作品已有已认可字幕轨 v${workSubStatus.revisionNumber}（${workSubStatus.cueCount} 条，成片自动偏移 +${timelineOffsetMs}ms），直接绑定 parameters.subtitles 即可，绝不改写已校对轨、绝不用 text_patch 手填字幕。`,
    };
  } else if (workSubStatus.status === "draft_pending_approval") {
    // 禁止用批量底部 text_patch 偷渡模拟全片字幕；应显式通过 parameters.subtitles 绑定待审字幕草稿或认可后再渲染。
    if (ctx.enforceBulkTextPatchGuard && bulkTextPatches.isBulkEmulation) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `当前作品已有待审字幕草稿 v${workSubStatus.revisionNumber}（${workSubStatus.cueCount} 条${workSubStatus.manualEdited ? "，含用户手改" : ""}），请直接通过 parameters.subtitles 绑定该待审字幕草稿渲染初剪草稿（或认可后再渲染），不要用 ${bulkTextPatches.indices.size} 条底部 text_patch 模拟全片字幕。`,
      );
    }
    // 解除旧阻断：允许 plan_mixed_cut、已委托优化或同轮/续剪纯结构化因果产出的待审头版字幕草稿直出初剪成片草稿（保持草稿态，绝不伪造 approved）。
    const allowedByFreeze =
      !ctx.allowedSubtitleRevisionIds || ctx.allowedSubtitleRevisionIds.has(workSubStatus.trackRef.revisionId);
    const causallyCreatedDraftSubtitle = isCausallyCreatedDraftSubtitle(ctx.db, workSubStatus, {
      purpose: ctx.purpose,
      requestId: ctx.requestId,
      continuationTriggerRunId: ctx.continuationTriggerRunId,
      allowedSubtitleRevisionIds: ctx.allowedSubtitleRevisionIds,
    });
    const shouldBindDraft =
      allowedByFreeze
      && (
        !ctx.enforceBulkTextPatchGuard
        || (ctx.allowSegmentOptimization && requestsSubsByTurn)
        || causallyCreatedDraftSubtitle
      );
    let canProjectOriginalDraft = true;
    if (shouldBindDraft && workSubFromOriginalAudio) {
      const realSlots = new Map<number, string>();
      for (const [slot, info] of verifiedSlots.entries()) realSlots.set(slot, info.blobId);
      try {
        renderedCues(ctx.db, ctx.scope, ctx.workId, {
          assembly: "mixed_concat",
          segments: segments as MixedConcatSegments,
          subtitles: { track: workSubStatus.trackRef, mode: "burn_in" },
        }, realSlots, { allowUnapprovedHeadDraft: true });
      } catch {
        canProjectOriginalDraft = false;
      }
    }
    if (shouldBindDraft && canProjectOriginalDraft) {
      subtitles = { track: workSubStatus.trackRef, mode: "burn_in" };
      changed = true;
    }
    const firstCueStartMs = workSubStatus.cues[0] ? workSubStatus.cues[0]!.startMs + timelineOffsetMs : 0;
    const lastCueEndMs = workSubStatus.cues.at(-1) ? workSubStatus.cues.at(-1)!.endMs + timelineOffsetMs : 0;
    const maxCueDurationMs = Math.max(0, ...workSubStatus.cues.map(c => c.endMs - c.startMs));
    subtitlePlan = {
      status: "draft_pending_approval",
      timelineOffsetMs,
      draftTrackRef: workSubStatus.trackRef,
      manualEdited: workSubStatus.manualEdited,
      cueCount: workSubStatus.cueCount,
      firstCueStartMs,
      lastCueEndMs,
      maxCueDurationMs,
      note: shouldBindDraft && canProjectOriginalDraft
        ? `已直接绑定本作品同源待审字幕草稿 v${workSubStatus.revisionNumber}（${workSubStatus.cueCount} 条${workSubStatus.manualEdited ? "，保留用户手改" : ""}，自动偏移 +${timelineOffsetMs}ms）用于初剪成片草稿，保持草稿态供用户审阅（未伪造认可记录）。`
        : `本作品已有同源待审字幕草稿 v${workSubStatus.revisionNumber}（${workSubStatus.cueCount} 条${workSubStatus.manualEdited ? "，保留用户手改" : ""}），可直接绑定 parameters.subtitles 渲染初剪成片草稿（保持草稿态，绝不伪造认可记录）。`,
    };
  } else {
    if (ctx.enforceBulkTextPatchGuard && bulkTextPatches.isBulkEmulation) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `不要用 ${bulkTextPatches.indices.size} 条底部 text_patch 模拟全片配音字幕；请先对配音修订调用 create_subtitles 生成按词界与语意断句的同步字幕轨，再经 parameters.subtitles 自动偏移渲染（text_patch 仅用于角标、数据卡或单镜硬字幕恢复）。`,
      );
    }
    let previewCount: number | undefined;
    let previewFirst: number | undefined;
    let previewLast: number | undefined;
    let previewMaxDur: number | undefined;
    if (narration && narrationVerified?.dub?.boundaries.length) {
      narrationMedia ??= await getSlotMedia(narration.inputSlot);
      if (narrationMedia?.kind === "audio") {
        narrationDurationMs = narrationMedia.durationMs;
        const previewCues = speechCues(
          { words: narrationVerified.dub.boundaries, starts: [], ends: [] },
          narrationMedia.durationMs,
          narrationVerified.dub.text,
        );
        previewCount = previewCues.length;
        previewFirst = previewCues[0] ? previewCues[0]!.startMs + timelineOffsetMs : undefined;
        previewLast = previewCues.at(-1) ? previewCues.at(-1)!.endMs + timelineOffsetMs : undefined;
        previewMaxDur = Math.max(0, ...previewCues.map(c => c.endMs - c.startMs));
      }
    }
    subtitlePlan = {
      status: "needs_create_subtitles",
      timelineOffsetMs,
      ...(previewCount !== undefined ? { cueCount: previewCount } : {}),
      ...(previewFirst !== undefined ? { firstCueStartMs: previewFirst } : {}),
      ...(previewLast !== undefined ? { lastCueEndMs: previewLast } : {}),
      ...(previewMaxDur !== undefined ? { maxCueDurationMs: previewMaxDur } : {}),
      note: previewCount !== undefined
        ? `配音自带词级边界，调用 create_subtitles 可直接产出约 ${previewCount} 条适读字幕草稿（成片将自动偏移 +${timelineOffsetMs}ms），随后绑定 parameters.subtitles 渲染初剪草稿，请勿手填批量 text_patch。`
        : "当前配音尚未生成字幕轨；若需同步字幕，请先调用 create_subtitles 生成字幕草稿后绑定 parameters.subtitles，请勿手填批量 text_patch。",
    };
  }

  // 7b) 统一静音空镜非零有效窗选择（旁白与无旁白精剪共用此唯一入口，位于遮剪/尾镜/伪字幕清理之后，确保段索引与视觉贴片一致）：
  //     仅处理原生无音轨（!hasAudio）且 0 起点、有余量、无跟踪/视觉贴片、无口播/已审点锁定的可调静音空镜。
  if (ctx.allowSilentBrollWindowing && !forbidsAutoWindow) {
    const usedBrollRangesByBlob = new Map<string, Array<[number, number]>>();
    for (const seg of segments) {
      if (seg.kind !== "video") continue;
      const vs = seg.pictureSource?.inputSlot ?? seg.inputSlot;
      const info = verifiedSlots.get(vs);
      const vStart = seg.pictureSource?.startMs ?? seg.startMs;
      if (info && vStart > 0) {
        const list = usedBrollRangesByBlob.get(info.blobId) ?? [];
        list.push([vStart, vStart + timeAnchorsSourceSpanMs(seg.timeAnchors, seg.durationMs)]);
        usedBrollRangesByBlob.set(info.blobId, list);
      }
    }
    let segTimelineCursorMs = 0;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      const segTimelineStartMs = segTimelineCursorMs;
      const segTimelineEndMs = segTimelineCursorMs + seg.durationMs;
      segTimelineCursorMs = segTimelineEndMs;

      if (seg.kind !== "video") continue;
      // 显式指定正值原声增益的片段按原声保护跳过；省略 originalGain 的原生无音轨空镜交由下方 !visMedia.hasAudio 核验
      if (seg.originalGain !== undefined && seg.originalGain > 0) continue;
      if (seg.pictureSource || (seg.timeAnchors && seg.timeAnchors.length >= 2)) continue;
      if (cutawayHandledSegmentIds.has(segmentIds[i] ?? "")) continue;
      if (seg.startMs !== 0) continue;
      if (isLockedIndex(i)) {
        brollWindows.push({
          segmentIndex: i,
          inputSlot: seg.inputSlot,
          status: "preserved_constraint",
          originalStartMs: 0,
          appliedStartMs: 0,
          durationMs: seg.durationMs,
          sourceDurationMs: seg.durationMs,
          reason: "用户或参数锁定切点，保留原 0 起点。",
        });
        continue;
      }
      // 严禁移动承载局部/跟踪视觉贴片（blur/mask/image/text patch）的镜头，避免贴片关键帧错位。
      const hasOverlappingVisualPatch = Boolean(
        visualPatches?.some(p => p.startMs < segTimelineEndMs && p.endMs > segTimelineStartMs),
      );
      if (hasOverlappingVisualPatch) {
        brollWindows.push({
          segmentIndex: i,
          inputSlot: seg.inputSlot,
          status: "preserved_constraint",
          originalStartMs: 0,
          appliedStartMs: 0,
          durationMs: seg.durationMs,
          sourceDurationMs: seg.durationMs,
          reason: "该段存在画面视觉/跟踪贴片叠加，保留原 0 起点以免贴片错位。",
        });
        continue;
      }
      const visMedia = await getSlotMedia(seg.inputSlot);
      if (!visMedia || visMedia.kind !== "video") continue;
      // 仅静音（originalGain=0）或带静音音轨不等于空镜：常规镜段严格要求原生无音轨真静音证据，绝不误移口播或静音轨源片。
      if (visMedia.hasAudio) continue;
      if (visMedia.durationMs - seg.durationMs < MIN_BROLL_HEADROOM_MS) {
        brollWindows.push({
          segmentIndex: i,
          inputSlot: seg.inputSlot,
          status: "insufficient_headroom",
          originalStartMs: 0,
          appliedStartMs: 0,
          durationMs: seg.durationMs,
          sourceDurationMs: visMedia.durationMs,
          reason: `静音空镜可用余量不足 ${MIN_BROLL_HEADROOM_MS}ms（总长 ${visMedia.durationMs}ms，请求 ${seg.durationMs}ms），保持原 0 起点。`,
        });
        continue;
      }
      const memConstraint = resolveClipMemoryConstraints(seg.inputSlot, visMedia, {
        startMs: 0,
        endMs: seg.durationMs,
      }, MAIN_SHOT_USAGES);
      if (
        memConstraint.lockedByDecision
        || memConstraint.dialogueVerified
        || memConstraint.rejectedFullClip
        || memConstraint.hasPointOnlyVisualAuth
      ) {
        brollWindows.push({
          segmentIndex: i,
          inputSlot: seg.inputSlot,
          status: "preserved_constraint",
          originalStartMs: 0,
          appliedStartMs: 0,
          durationMs: seg.durationMs,
          sourceDurationMs: visMedia.durationMs,
          reason: memConstraint.dialogueVerified
            ? "该素材存在对白核验记录，不视作静音空镜，保留原 0 起点。"
            : memConstraint.rejectedFullClip
              ? "该素材整条已被淘汰，不自动调整入点。"
              : memConstraint.hasPointOnlyVisualAuth
                ? "该素材仅有离散单点视觉授权，无可证明的连续区间覆盖，保守保留原 0 起点。"
                : "已存在明确的选镜窗口或锁点记录，保留原 0 起点。",
        });
        continue;
      }
      const profile = await scanSilentBrollVisualProfile(visMedia, {
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
      if (profile.evidenceStatus !== "available" || profile.scannedEndMs - seg.durationMs < MIN_BROLL_HEADROOM_MS) {
        brollWindows.push({
          segmentIndex: i,
          inputSlot: seg.inputSlot,
          status: "evidence_unavailable",
          originalStartMs: 0,
          appliedStartMs: 0,
          durationMs: seg.durationMs,
          sourceDurationMs: visMedia.durationMs,
          reason: profile.unavailableReason
            ?? `低清时序扫描有效覆盖至 ${profile.scannedEndMs}ms，不足以安全评估滑窗（请求 ${seg.durationMs}ms），保守保留原 0 起点。`,
        });
        continue;
      }
      const choice = chooseSilentBrollStartMs({
        sourceDurationMs: visMedia.durationMs,
        requestedDurationMs: seg.durationMs,
        profile,
        currentStartMs: 0,
        usedRanges: usedBrollRangesByBlob.get(visMedia.blobId) ?? [],
        requiredCheckedTimesMs: memConstraint.requiredCheckedTimesMs,
        inspectedTimesMs: memConstraint.inspectedTimesMs,
        rejectedRanges: memConstraint.rejectedRanges,
        restrictedAuthRangesMs: memConstraint.restrictedAuthRangesMs,
        hasPointOnlyVisualAuth: memConstraint.hasPointOnlyVisualAuth,
      });
      if (!choice) {
        const hadAnyDefectSignal =
          profile.blackIntervals.length > 0 || profile.frozenIntervals.length > 0 || profile.hardCuts.length > 0;
        brollWindows.push({
          segmentIndex: i,
          inputSlot: seg.inputSlot,
          status: hadAnyDefectSignal ? "kept_weak_evidence" : "kept_zero_clean",
          originalStartMs: 0,
          appliedStartMs: 0,
          durationMs: seg.durationMs,
          sourceDurationMs: visMedia.durationMs,
          reason: hadAnyDefectSignal
            ? "静音空镜现有 0 起点已避开明显缺陷，或受已审点/授权帧范围/扫描边界限制未找到显著更优窗口，保守保留 0 起点。"
            : "静音空镜 0 起点画面连续正常（含静景/慢镜保守保护），保留 0 起点。",
        });
        continue;
      }
      segments[i] = { ...seg, startMs: choice.startMs };
      changed = true;
      const usedList = usedBrollRangesByBlob.get(visMedia.blobId) ?? [];
      usedList.push([choice.startMs, choice.startMs + seg.durationMs]);
      usedBrollRangesByBlob.set(visMedia.blobId, usedList);

      const alignReport = segmentAlignments.find(r => r.segmentIndex === i && r.status === "silent_source");
      if (alignReport) {
        alignReport.appliedStartMs = choice.startMs;
        alignReport.reason = `静音空镜已依据本机低清时序证据将入点由 0ms 移至 ${choice.startMs}ms（避开${choice.defectsAvoided.join("、")}），保持 1x 节奏与总时长不变。`;
      }
      brollWindows.push({
        segmentIndex: i,
        inputSlot: seg.inputSlot,
        status: "shifted",
        originalStartMs: 0,
        appliedStartMs: choice.startMs,
        durationMs: seg.durationMs,
        sourceDurationMs: visMedia.durationMs,
        defectsAvoided: choice.defectsAvoided,
        reason: `依据本机低清时序证据避开${choice.defectsAvoided.join("、")}，入点由 0ms 移至 ${choice.startMs}ms（总时长与配音不变）。`,
      });
    }
  }

  // 6) 纯本地自动配乐编剪（保首尾、中段乐句缩编、等功率交叉淡化）与真实对白避让
  if (
    ctx.allowMusicOptimization
    && music
    && music.gain > 0
    && ctx.audioProtection !== "copy_if_compatible"
  ) {
    const remainingTimelineMs = Math.max(0, totalDurationMs - music.timelineStartMs);
    const eligibleForArrange =
      !music.windows
      && !music.repeat
      && music.sourceStartMs === 0
      && !userForbidsMusicArrangement(ctx.requestText)
      && !hasUserExplicitMusicSelection(ctx.requestText)
      && Math.abs(music.playDurationMs - remainingTimelineMs) <= 250
      && music.sourceDurationMs >= music.playDurationMs - 250;

    if (eligibleForArrange) {
      const musicMedia = await getSlotMedia(music.inputSlot);
      if (musicMedia && musicMedia.kind === "audio") {
        // 识别截头默认选区（sourceDurationMs≈playDurationMs）或整曲选区，从完整授权曲目保首尾缩编；
        // 若用户显式限定了介于两者之间的片段，仅在该片段内部评估而不越界。
        const looksLikeFullTrackOrHeadCrop =
          Math.abs(music.sourceDurationMs - music.playDurationMs) <= 250
          || music.sourceDurationMs >= musicMedia.durationMs - 500;
        const effectiveSourceDurationMs = looksLikeFullTrackOrHeadCrop
          ? musicMedia.durationMs
          : Math.min(musicMedia.durationMs, music.sourceDurationMs);

        if (effectiveSourceDurationMs > music.playDurationMs + 1000) {
          const structure = await analyzeMusicStructure(musicMedia.filePath, {
            ...(ctx.signal ? { signal: ctx.signal } : {}),
            durationMs: musicMedia.durationMs,
            targetDurationMs: music.playDurationMs,
            cacheKey: {
              ownerId: ctx.scope.ownerId,
              conversationId: ctx.scope.conversationId,
              workId: ctx.workId,
              contentDigest: musicMedia.digest,
              contentVersionKey: musicMedia.contentVersionKey,
            },
          });
          const plan = planMusicArrangement(structure, {
            targetDurationMs: music.playDurationMs,
            timelineStartMs: music.timelineStartMs,
            sourceStartMs: music.sourceStartMs,
            sourceDurationMs: effectiveSourceDurationMs,
            fadeInMs: music.fadeInMs,
            fadeOutMs: music.fadeOutMs,
            repeat: music.repeat,
            ...(music.windows ? { existingWindows: music.windows } : {}),
          });
          musicPlan = plan;
          if (plan.changed && plan.windows) {
            const arranged = applyMusicArrangementPlan(music, plan);
            validateMusicTiming(arranged, totalDurationMs);
            music = arranged;
            changed = true;
          }
        }
      }
    }

    // 按真实对白信号启用配乐避让（不改变用户显式禁用项或负向指令）
    if (!userForbidsMusicDucking(ctx.requestText)) {
      if (narration && narration.gain > 0 && !music.duckUnderNarration) {
        const profile = await ensureDubProfile();
        if (profile.confidence !== "silent" || profile.phrases.length > 0) {
          music = { ...music, duckUnderNarration: true };
          changed = true;
        }
      }
      if (audioMix?.duckMusicUnderOriginal === undefined) {
        let detectedOriginalDialogue = false;
        for (const seg of segments) {
          if (seg.kind !== "video" || (seg.originalGain ?? 1) <= 0) continue;
          const vis = await getSlotMedia(seg.inputSlot);
          if (!vis || vis.kind !== "video" || !vis.hasAudio) continue;
          const act = await ensureActivity(vis, activityCache, ctx.signal);
          if (act.speechConfidence !== "high" && act.speechConfidence !== "medium") continue;
          const segStart = seg.startMs;
          const segEnd = seg.startMs + seg.durationMs;
          let speechOverlapMs = 0;
          for (const interval of act.intervals) {
            const overlap = Math.min(segEnd, interval.endMs) - Math.max(segStart, interval.startMs);
            if (overlap > 0) speechOverlapMs += overlap;
          }
          if (speechOverlapMs >= 300) {
            detectedOriginalDialogue = true;
            break;
          }
        }
        if (detectedOriginalDialogue) {
          audioMix = { ...audioMix, duckMusicUnderOriginal: true };
          changed = true;
        }
      }
    }
  }

  // 保障 segmentIds 唯一且长度与 segments 严格一致
  const finalIds = segmentIds.map((id, idx) => id || `seg-${idx + 1}`);
  const seenIds = new Set<string>();
  const uniqueIds = finalIds.map(id => {
    let candidate = id;
    let suffix = 2;
    while (seenIds.has(candidate)) {
      candidate = `${id}-${suffix++}`;
    }
    seenIds.add(candidate);
    return candidate;
  });

  // 仅在实际改动过时间线时复核总时长、cutClock 与 timeAnchors 合法性
  if (changed) {
    const finalTotalMs = segments.reduce((sum, seg) => sum + seg.durationMs, 0);
    if (finalTotalMs !== totalDurationMs) {
      throw new Error("混剪规划总时长校验不一致，已中止改写以保护原时间线。");
    }
    const clock = cutClock(segments, ctx.fps);
    for (const [idx, seg] of segments.entries()) {
      if (seg.kind !== "video" || !seg.timeAnchors) continue;
      const visMedia = await getSlotMedia(seg.pictureSource?.inputSlot ?? seg.inputSlot);
      if (!visMedia) continue;
      const visStart = seg.pictureSource?.startMs ?? seg.startMs;
      validateTimeAnchors(seg.timeAnchors, seg.durationMs, ctx.fps, {
        sourceAvailableMs: Math.max(0, visMedia.durationMs - visStart),
        sourceFps: visMedia.fps,
        segmentStartMs: clock[idx]!.start,
        expectedFrames: clock[idx]!.frames,
        label: `第 ${idx + 1} 段`,
      });
    }
  }

  return {
    inputs,
    segments,
    segmentIds: uniqueIds,
    ...(narration ? { narration } : {}),
    ...(music ? { music } : {}),
    ...(audioMix ? { audioMix } : {}),
    ...(subtitles ? { subtitles } : {}),
    ...(visualPatches ? { visualPatches } : {}),
    segmentAlignments,
    jumpCuts,
    tailShot,
    subtitlePlan,
    ...(musicPlan ? { musicPlan } : {}),
    brollWindows,
    narrationDurationMs,
    changed,
  };
}

/**
 * 裁剪未被任何段、旁白、音乐或图片贴片引用的输入槽，并同步重映射所有槽号引用。
 * 保证输出满足 artifact-store 的严格约束（usedSlots.size === inputs.length）。
 */
function compactMixedInputsAndRemap(params: {
  inputs: readonly InputRef[];
  segments: readonly MixedSegment[];
  narration?: MixedConcatNarration | undefined;
  music?: Extract<RenderParameters, { assembly: "mixed_concat" }>["music"] | undefined;
  visualPatches?: MixedConcatVisualPatches | undefined;
}): {
  inputs: InputRef[];
  segments: MixedConcatSegments;
  narration?: MixedConcatNarration;
  music?: Extract<RenderParameters, { assembly: "mixed_concat" }>["music"];
  visualPatches?: MixedConcatVisualPatches;
} {
  const usedSlots = new Set<number>();
  for (const seg of params.segments) {
    usedSlots.add(seg.inputSlot);
    if (seg.kind === "video" && seg.pictureSource) usedSlots.add(seg.pictureSource.inputSlot);
  }
  if (params.narration) usedSlots.add(params.narration.inputSlot);
  if (params.music) usedSlots.add(params.music.inputSlot);
  for (const patch of params.visualPatches ?? []) {
    if (patch.kind === "image_patch" && patch.inputSlot !== undefined) usedSlots.add(patch.inputSlot);
  }

  const slotRemap = new Map<number, number>();
  const compactInputs: InputRef[] = [];
  for (const [oldSlot, ref] of params.inputs.entries()) {
    if (usedSlots.has(oldSlot)) {
      slotRemap.set(oldSlot, compactInputs.length);
      compactInputs.push(ref);
    }
  }
  const remapSlot = (slot: number) => slotRemap.get(slot) ?? slot;
  const compactSegments = params.segments.map(seg =>
    seg.kind === "image"
      ? { ...seg, inputSlot: remapSlot(seg.inputSlot) }
      : {
          ...seg,
          inputSlot: remapSlot(seg.inputSlot),
          ...(seg.pictureSource
            ? { pictureSource: { ...seg.pictureSource, inputSlot: remapSlot(seg.pictureSource.inputSlot) } }
            : {}),
        },
  ) as MixedConcatSegments;
  const compactNarration = params.narration
    ? { ...params.narration, inputSlot: remapSlot(params.narration.inputSlot) }
    : undefined;
  const compactMusic = params.music
    ? { ...params.music, inputSlot: remapSlot(params.music.inputSlot) }
    : undefined;
  const compactPatches = params.visualPatches?.map(patch =>
    patch.kind === "image_patch" && patch.inputSlot !== undefined
      ? { ...patch, inputSlot: remapSlot(patch.inputSlot) }
      : patch,
  ) as MixedConcatVisualPatches | undefined;

  return {
    inputs: compactInputs,
    segments: compactSegments,
    ...(compactNarration ? { narration: compactNarration } : {}),
    ...(compactMusic ? { music: compactMusic } : {}),
    ...(compactPatches ? { visualPatches: compactPatches } : {}),
  };
}

/**
 * Pi 显式规划工具（plan_mixed_cut）实现：
 * - 核实 owner / conversation / work / 全部输入与字幕归属边界；
 * - Pi 选定主体镜头顺序、配音与语义匹配的授权空镜（cutawayInputs），本工具按需本地测算并输出可直接送入 render_project 的参数与量化证据；
 * - 零落库、零外发、零帧图像暴露、零未授权转写泄露。
 */
export async function planMixedCut(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  scope: { ownerId: string; conversationId: string },
  input: PlanMixedCutInput,
  options: {
    requestText?: string;
    subtitleDecision?: AggregatedSubtitleDecision;
    cutConstraints?: ExplicitCutConstraints;
    signal?: AbortSignal;
  } = {},
): Promise<PlanMixedCutResult> {
  requireWork(db, scope.ownerId, scope.conversationId, input.workId);
  if (!input.segments.length || input.segments.length > MAX_MIXED_SEGMENTS) {
    throw new AgentToolError("INVALID_INPUT", `镜头段数须在 1–${MAX_MIXED_SEGMENTS} 之间。`);
  }
  if (input.subtitles) {
    const tracks = [input.subtitles.track, ...(input.subtitles.otherTracks ?? [])];
    for (const track of tracks) {
      const subArt = getArtifactRow(db, scope.ownerId, track.artifactId);
      if (!subArt || subArt.conversation_id !== scope.conversationId) {
        throw new AgentToolError("NOT_FOUND", "指定的字幕轨不存在或不属于当前会话。");
      }
      if (subArt.work_id !== input.workId) {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", "指定的字幕轨不属于当前作品，不能跨作品规划。");
      }
      const subRev = getRevisionRow(db, track.artifactId, track.revisionId);
      if (!subRev) {
        throw new AgentToolError("NOT_FOUND", "指定的字幕修订不存在。");
      }
    }
  }

  const extraCutaways = input.cutawayInputs ?? [];
  const mergedInputs: InputRef[] = [...input.inputs];
  const extraStart = mergedInputs.length;
  for (const ref of extraCutaways) {
    if (mergedInputs.length >= MAX_MIXED_SEGMENTS) break;
    mergedInputs.push(ref);
  }

  const lockedSegments = new Set<number>();
  const cleanSegments: MixedSegment[] = input.segments.map((seg, idx) => {
    if (seg.lockCut) lockedSegments.add(idx);
    if (seg.kind === "image") {
      return {
        kind: "image",
        inputSlot: seg.inputSlot,
        durationMs: seg.durationMs,
        ...(seg.fitMode ? { fitMode: seg.fitMode } : {}),
        ...(seg.kenBurns ? { kenBurns: seg.kenBurns } : {}),
        ...(seg.flipHorizontal ? { flipHorizontal: true } : {}),
      };
    }
    return {
      kind: "video",
      inputSlot: seg.inputSlot,
      startMs: seg.startMs,
      durationMs: seg.durationMs,
      ...(seg.originalGain !== undefined ? { originalGain: seg.originalGain } : {}),
      ...(seg.fitMode ? { fitMode: seg.fitMode } : {}),
      ...(seg.pictureSource ? { pictureSource: seg.pictureSource } : {}),
      ...(seg.framing ? { framing: seg.framing } : {}),
      ...(seg.timeAnchors ? { timeAnchors: seg.timeAnchors } : {}),
      ...(seg.flipHorizontal ? { flipHorizontal: true } : {}),
    };
  });

  const segmentIds = input.segmentIds && input.segmentIds.length === cleanSegments.length
    ? [...input.segmentIds]
    : cleanSegments.map((_, idx) => `shot-${idx + 1}`);

  const fps: RenderFrameRate =
    input.fps === 25 || input.fps === 30 || input.fps === 60 ? input.fps : 24;
  const width = input.width ?? 1920;
  const height = input.height ?? 1080;
  const cutConstraints = options.cutConstraints ?? aggregateExplicitCutConstraints(options.requestText ? [options.requestText] : []);
  // 优化前严格校验段号明确且源时间确切的锁点（错则清晰拒绝，绝不猜测或偏移）
  validateExplicitCutConstraintsForSegments(cutConstraints, cleanSegments);

  const result = await runMixedCutOptimization({
    db,
    blobs,
    scope,
    workId: input.workId,
    ...(options.requestText !== undefined ? { requestText: options.requestText } : {}),
    ...(options.subtitleDecision !== undefined ? { subtitleDecision: options.subtitleDecision } : {}),
    cutConstraints,
    inputs: mergedInputs,
    ...(extraCutaways.length ? { explicitCutawaySlotStart: extraStart } : {}),
    segments: cleanSegments,
    segmentIds,
    lockedSegments,
    ...(input.narration ? { narration: input.narration } : {}),
    ...(input.music ? { music: input.music } : {}),
    ...(input.audioMix ? { audioMix: input.audioMix } : {}),
    ...(input.subtitles ? { subtitles: input.subtitles } : {}),
    ...(input.visualPatches ? { visualPatches: input.visualPatches } : {}),
    ...(input.dataCards ? { dataCards: input.dataCards } : {}),
    fps,
    width,
    height,
    ...(input.fitMode ? { fitMode: input.fitMode } : {}),
    allowSegmentOptimization: !cutConstraints.forbidsAutoWindow && !cutConstraints.lockAllSegments,
    allowSilentBrollWindowing: !cutConstraints.forbidsAutoWindow && !cutConstraints.lockAllSegments,
    allowMusicOptimization: true,
    enforceBulkTextPatchGuard: false,
    ...(options.signal ? { signal: options.signal } : {}),
  });

  // 裁剪所有未被段、旁白、音乐或图片贴片引用的冗余/被吸收槽位，保证满足 render_project 的全槽位覆盖校验
  const compacted = compactMixedInputsAndRemap({
    inputs: result.inputs,
    segments: result.segments,
    narration: result.narration,
    music: result.music ?? input.music,
    visualPatches: result.visualPatches,
  });
  // 优化后复核真实源入出点未被任何优化步骤偏移
  validateExplicitCutConstraintsForSegments(cutConstraints, compacted.segments);

  const alignedReports = result.segmentAlignments.filter(
    r => r.status === "aligned_with_anchors" || r.status === "aligned_inpoint" || r.status === "already_aligned",
  );
  const beforeVals = alignedReports.map(r => r.beforeOffsetMs).filter((v): v is number => v !== null);
  const afterVals = alignedReports.map(r => r.afterOffsetMs).filter((v): v is number => v !== null);
  const meanBeforeOffsetMs = beforeVals.length ? Math.round(beforeVals.reduce((a, b) => a + b, 0) / beforeVals.length) : null;
  const meanAfterOffsetMs = afterVals.length ? Math.round(afterVals.reduce((a, b) => a + b, 0) / afterVals.length) : null;
  const totalDurationMs = compacted.segments.reduce((sum, s) => sum + s.durationMs, 0);

  return {
    workId: input.workId,
    lipSyncCertified: false,
    framesSentToModel: false,
    transcriptExposed: false,
    totalDurationMs,
    narrationStartMs: compacted.narration?.timelineStartMs ?? null,
    narrationDurationMs: result.narrationDurationMs,
    recommendedInputs: compacted.inputs,
    recommendedParameters: {
      assembly: "mixed_concat",
      format: "mp4",
      width,
      height,
      fps,
      segmentIds: result.segmentIds as [string, ...string[]],
      segments: compacted.segments,
      ...(compacted.narration ? { narration: compacted.narration } : {}),
      ...(compacted.music ? { music: compacted.music } : {}),
      ...(result.audioMix ? { audioMix: result.audioMix } : {}),
      ...(result.subtitles ? { subtitles: result.subtitles } : {}),
      ...(compacted.visualPatches ? { visualPatches: compacted.visualPatches } : {}),
      ...(input.dataCards ? { dataCards: input.dataCards } : {}),
      ...(input.fitMode ? { fitMode: input.fitMode } : {}),
    },
    segmentAlignments: result.segmentAlignments,
    jumpCuts: result.jumpCuts,
    tailShot: result.tailShot,
    subtitlePlan: result.subtitlePlan,
    ...(result.musicPlan ? { musicPlan: result.musicPlan } : {}),
    ...(result.brollWindows.length ? { brollWindows: result.brollWindows } : {}),
    evidenceSummary: {
      alignedTalkingSegments: result.segmentAlignments.filter(r => r.status === "aligned_with_anchors" || r.status === "aligned_inpoint").length,
      insufficientEvidenceSegments: result.segmentAlignments.filter(r => r.status === "insufficient_evidence").length,
      jumpCutsDetected: result.jumpCuts.length,
      jumpCutsRepaired: result.jumpCuts.filter(j => j.repaired).length,
      shortTailRepaired: result.tailShot.repaired,
      meanBeforeOffsetMs,
      meanAfterOffsetMs,
      note: "本规划基于本机源音与配音词界/包络及 32×18 本地画面跳变测量，仅重定时画面与采用显式授权空镜遮剪，绝不裁切配音或改动已校对字幕，不构成音素级口型认证。",
    },
  };
}

/**
 * 接入用户实际 render_project(mixed_concat) 正式路径的受控优化与护栏：
 * - 普通拼接、局部 patch/recut（有 parent）、无旁白或全有声原音拼接、用户显式切点/负向约束（保留切点/不要自动/不要字幕）、以及已由 plan_mixed_cut 产出的推荐结果均不重复修剪、不额外解音；
 * - 仅当已核实的真实用户原话明确委托精剪/口播成片改片（且无显式切点与负向禁令），并存在独立配音 + 静音口播镜头时，才按需对齐口播入点/timeAnchors 与吸收无声无叠加短尾镜；
 * - 绝不把续剪系统提示词当成用户原话重算授权，也绝不盲选 inputs 里无关无声素材做跳剪遮剪（语义空镜由 Pi 经 plan_mixed_cut.cutawayInputs 指定）；
 * - 始终轻量化拦截/替换批量底部模拟字幕 text_patch（零额外音频解码）。
 */
export async function refineMixedConcatForRender(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  scope: { ownerId: string; conversationId: string },
  input: ToolRenderProject,
  probes: ReadonlyMap<string, RenderFileProbe>,
  options: {
    requestText?: string;
    requestId?: string;
    continuationTriggerRunId?: string | null;
    subtitleDecision?: AggregatedSubtitleDecision;
    cutConstraints?: ExplicitCutConstraints;
    parent?: string;
    mediaIndex?: VerifiedRenderMediaIndex;
    allowedSubtitleRevisionIds?: ReadonlySet<string>;
    signal?: AbortSignal;
  } = {},
): Promise<ToolRenderProject> {
  if (options.parent) return input;

  const cutConstraints = options.cutConstraints ?? aggregateExplicitCutConstraints(options.requestText ? [options.requestText] : []);
  const subtitleDecision = resolvePlannerSubtitleDecision(options.subtitleDecision, options.requestText);
  const forbidsSubs =
    subtitleDecision.forbidsSubtitles
    || subtitleDecision.conflict
    || subtitleDecision.factsCorrupt;
  const requestsSubsByTurn =
    subtitleDecision.requiresSubtitles
    && !forbidsSubs;

  // 在优化任意前置操作前先按权威图校验一次性核验整批多操作 operation_output 合法性与不支持组合，避免先耗资源分析前置 op 再报错。
  const futureSlotsByOpId = resolveProjectFutureVideoSlots(
    input.operations,
    db,
    scope,
    input.workId,
    options.mediaIndex,
  );

  let anyChanged = false;
  const nextOps: Array<ToolRenderProject["operations"][number]> = [];

  for (const op of input.operations) {
    if (op.parameters.assembly !== "mixed_concat") {
      nextOps.push(op);
      continue;
    }
    const params = op.parameters;
    // 无论是否命中 audioProtection 快路径，首次渲染优化前均须严格校验真正源步（不拿原片切点误校验两步叠层全长 operation_output）
    validateExplicitCutConstraintsForRenderOp(cutConstraints, op, input.operations);
    const futureVideoSlots = futureSlotsByOpId.get(op.operationId) ?? new Set<number>();
    if (params.audioProtection === "copy_if_compatible") {
      nextOps.push(op);
      continue;
    }

    const opFps = params.fps ?? 24;
    const opWidth = params.width ?? 1920;
    const opHeight = params.height ?? 1080;
    const totalDurationMs = params.segments.reduce((sum, s) => sum + s.durationMs, 0);

    const probeOfSlot = (slot: number): RenderFileProbe | undefined => {
      if (futureVideoSlots.has(slot)) return undefined;
      const blobId = resolveRefBlobIdForPlanner(op.inputs[slot], options.mediaIndex, db);
      return blobId ? probes.get(blobId) : undefined;
    };
    const isProbedSilentVideo = (slot: number): boolean => {
      const p = probeOfSlot(slot);
      return Boolean(p && p.ok && p.kind === "video" && !p.hasAudio);
    };
    const isEffectivelySilentVideo = (seg: MixedSegment): boolean =>
      seg.kind === "video"
      && !futureVideoSlots.has(seg.inputSlot)
      && (seg.originalGain === 0 || (seg.originalGain === undefined && isProbedSilentVideo(seg.inputSlot)));
    const isAudibleOriginalVideo = (seg: MixedSegment): boolean => {
      if (seg.kind !== "video" || (seg.originalGain ?? 1) <= 0 || futureVideoSlots.has(seg.inputSlot)) return false;
      const p = probeOfSlot(seg.inputSlot);
      return !p || (p.ok && p.kind === "video" && p.hasAudio);
    };

    const hasAudibleNarration = Boolean(params.narration && params.narration.gain > 0);
    const hasMutedVideoForDub = params.segments.some(
      s => s.kind === "video" && !futureVideoSlots.has(s.inputSlot) && s.originalGain === 0,
    );
    const audibleOriginalCount = params.segments.filter(isAudibleOriginalVideo).length;
    const lastSeg = params.segments[params.segments.length - 1];
    const prevSeg = params.segments.length >= 2 ? params.segments[params.segments.length - 2] : undefined;
    const hasShortSilentTailCandidate = Boolean(
      lastSeg
      && prevSeg
      && totalDurationMs >= SHORT_TAIL_MIN_FILM_MS
      && lastSeg.durationMs < SHORT_TAIL_MAX_MS
      && prevSeg.durationMs >= SHORT_TAIL_MIN_PREV_MS
      && isEffectivelySilentVideo(lastSeg)
      && !hasTailAnchoredOverlay(totalDurationMs - lastSeg.durationMs, params.visualPatches, params.dataCards),
    );
    const hasCrossfadeCandidate =
      !params.audioMix
      && audibleOriginalCount >= 2;
    const hasSubtitleBindCandidate =
      !params.subtitles
      && requestsSubsByTurn
      && (hasAudibleNarration || audibleOriginalCount > 0);
    const hasZeroStartSilentBrollCandidate = params.segments.some(s => {
      if (s.kind !== "video" || futureVideoSlots.has(s.inputSlot)) return false;
      if (s.startMs !== 0 || s.pictureSource || s.timeAnchors) return false;
      if (s.originalGain !== undefined && s.originalGain > 0) return false;
      const p = probeOfSlot(s.inputSlot);
      return p ? (p.ok && p.kind === "video" && !p.hasAudio) : s.originalGain === 0;
    });
    // 编译严格无状态幂等，直接消费冻结的 cutConstraints，不重复重判禁自动调窗
    const autoPolishAuthorized =
      wantsNarratedAutoPolish(options.requestText, cutConstraints)
      && !cutConstraints.hasExplicitCutPoints;
    const allowSegmentOptimization =
      autoPolishAuthorized
      && (
        (hasAudibleNarration && hasMutedVideoForDub)
        || hasShortSilentTailCandidate
        || hasCrossfadeCandidate
        || hasSubtitleBindCandidate
      );
    const allowSilentBrollWindowing = autoPolishAuthorized && hasZeroStartSilentBrollCandidate;

    // 零成本快路径：同时检查段级精修、批量底部 text_patch 与可自动编剪/避让的配乐
    const bottomCandidateCount = (hasAudibleNarration || audibleOriginalCount > 0) && params.visualPatches
      ? params.visualPatches.filter(isSubtitleLikeBottomTextPatch).length
      : 0;
    const allowMusicOptimization = (() => {
      const m = params.music;
      if (!m || m.gain <= 0) return false;
      const musicProbe = probeOfSlot(m.inputSlot);
      const probedMusicMs = musicProbe && musicProbe.ok && musicProbe.kind === "audio" ? musicProbe.durationMs : null;
      const remainingTimelineMs = Math.max(0, totalDurationMs - m.timelineStartMs);
      const canArrangeMusic =
        !m.windows
        && !m.repeat
        && m.sourceStartMs === 0
        && !userForbidsMusicArrangement(options.requestText)
        && !hasUserExplicitMusicSelection(options.requestText)
        && Math.abs(m.playDurationMs - remainingTimelineMs) <= 250
        && m.sourceDurationMs >= m.playDurationMs - 250
        && (probedMusicMs === null || probedMusicMs > m.playDurationMs + 1000);

      const hasAudibleOriginalCandidate = audibleOriginalCount > 0;
      const canDuckMusic =
        !userForbidsMusicDucking(options.requestText)
        && (
          (hasAudibleNarration && !m.duckUnderNarration)
          || (hasAudibleOriginalCandidate && params.audioMix?.duckMusicUnderOriginal === undefined)
        );
      return canArrangeMusic || canDuckMusic;
    })();
    // 纯结构化因果待审头版字幕自动绑定候选：仅当草稿渲染未绑字幕、未禁字幕且存在同轮请求或触发续剪配音运行刚产出的未手改待审头版字幕草稿时进入精修绑定，
    // 即使显式锁切点（allowSegmentOptimization === false）也绝不改切点、仅无损绑定字幕轨。
    const hasCausalSubtitleBindCandidate = (() => {
      if (
        input.purpose !== "draft"
        || params.subtitles
        || forbidsSubs
        || !(options.requestId || options.continuationTriggerRunId)
      ) {
        return false;
      }
      const causalOpts = {
        purpose: input.purpose,
        requestId: options.requestId,
        continuationTriggerRunId: options.continuationTriggerRunId,
        allowedSubtitleRevisionIds: options.allowedSubtitleRevisionIds,
      };
      if (hasAudibleNarration && params.narration) {
        const narBlobId = resolveRefBlobIdForPlanner(op.inputs[params.narration.inputSlot], options.mediaIndex, db);
        if (!narBlobId) return false;
        return isCausallyCreatedDraftSubtitle(
          db,
          findWorkSubtitleStatusForSourceBlob(db, scope, input.workId, narBlobId),
          causalOpts,
        );
      }
      if (!params.narration && audibleOriginalCount > 0) {
        const audibleBlobIds = new Set<string>();
        for (const seg of params.segments) {
          if (!isAudibleOriginalVideo(seg)) continue;
          const blobId = resolveRefBlobIdForPlanner(op.inputs[seg.inputSlot], options.mediaIndex, db);
          if (blobId) audibleBlobIds.add(blobId);
        }
        let approvedCount = 0;
        const draftMatches: WorkSourceSubtitleStatus[] = [];
        for (const blobId of audibleBlobIds) {
          const st = findWorkSubtitleStatusForSourceBlob(db, scope, input.workId, blobId);
          if (st.status === "approved") approvedCount += 1;
          else if (st.status === "draft_pending_approval") draftMatches.push(st);
        }
        return approvedCount === 0
          && draftMatches.length === 1
          && isCausallyCreatedDraftSubtitle(db, draftMatches[0]!, causalOpts);
      }
      return false;
    })();
    if (
      !allowSegmentOptimization
      && !allowSilentBrollWindowing
      && !allowMusicOptimization
      && !hasCausalSubtitleBindCandidate
      && bottomCandidateCount < BULK_SUBTITLE_TEXT_PATCH_MIN_COUNT
    ) {
      nextOps.push(op);
      continue;
    }

    const optimized = await runMixedCutOptimization({
      db,
      blobs,
      scope,
      workId: input.workId,
      purpose: input.purpose,
      ...(options.requestId !== undefined ? { requestId: options.requestId } : {}),
      ...(options.continuationTriggerRunId !== undefined ? { continuationTriggerRunId: options.continuationTriggerRunId } : {}),
      ...(options.requestText !== undefined ? { requestText: options.requestText } : {}),
      subtitleDecision,
      cutConstraints,
      inputs: op.inputs,
      segments: params.segments,
      segmentIds: params.segmentIds,
      lockedSegments: new Set<number>(),
      ...(params.lipSync !== undefined ? { lipSync: params.lipSync } : {}),
      ...(futureVideoSlots.size > 0 ? { futureVideoSlots } : {}),
      ...(params.narration ? { narration: params.narration } : {}),
      ...(params.music ? { music: params.music } : {}),
      ...(params.audioMix ? { audioMix: params.audioMix } : {}),
      ...(params.audioProtection ? { audioProtection: params.audioProtection } : {}),
      ...(params.subtitles ? { subtitles: params.subtitles } : {}),
      ...(params.visualPatches ? { visualPatches: params.visualPatches } : {}),
      ...(params.dataCards ? { dataCards: params.dataCards } : {}),
      fps: opFps,
      width: opWidth,
      height: opHeight,
      ...(params.fitMode ? { fitMode: params.fitMode } : {}),
      probes,
      allowSegmentOptimization,
      allowSilentBrollWindowing,
      allowMusicOptimization,
      enforceBulkTextPatchGuard: true,
      ...(options.allowedSubtitleRevisionIds ? { allowedSubtitleRevisionIds: options.allowedSubtitleRevisionIds } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });

    if (!optimized.changed) {
      nextOps.push(op);
      continue;
    }
    anyChanged = true;
    const compacted = compactMixedInputsAndRemap({
      inputs: optimized.inputs,
      segments: optimized.segments,
      narration: optimized.narration,
      music: optimized.music ?? params.music,
      visualPatches: optimized.visualPatches,
    });
    const {
      narration: _oldNarration,
      music: _oldMusic,
      audioMix: _oldMix,
      subtitles: _oldSubtitles,
      visualPatches: _oldPatches,
      ...restParams
    } = params;
    const lipSync = projectLipSync(params, optimized.segmentIds);
    const nextOp: ToolRenderProject["operations"][number] = {
      ...op,
      inputs: compacted.inputs,
      parameters: {
        ...restParams,
        ...(lipSync !== undefined ? { lipSync } : {}),
        segmentIds: optimized.segmentIds as [string, ...string[]],
        segments: compacted.segments,
        ...(compacted.narration ? { narration: compacted.narration } : {}),
        ...(compacted.music ? { music: compacted.music } : {}),
        ...(optimized.audioMix ? { audioMix: optimized.audioMix } : {}),
        ...(optimized.subtitles ? { subtitles: optimized.subtitles } : {}),
        ...(compacted.visualPatches ? { visualPatches: compacted.visualPatches } : {}),
      },
    };
    // 优化后再次复核真正源步的明确源入出点未被偏移
    validateExplicitCutConstraintsForRenderOp(cutConstraints, nextOp, input.operations);
    nextOps.push(nextOp);
  }

  if (!anyChanged) return input;
  // 若短尾吸收释放了不再被任何操作引用的 artifact_revision，同步清理 inputSources 避免触发 hasUnusedRevisions 拒单
  const remainingRevKeys = new Set<string>();
  for (const op of nextOps) {
    for (const ref of op.inputs) {
      if (ref.kind === "artifact_revision") remainingRevKeys.add(`${ref.artifactId}:${ref.revisionId}`);
    }
    if (op.parameters.assembly === "mixed_concat" && op.parameters.subtitles) {
      for (const t of [op.parameters.subtitles.track, ...(op.parameters.subtitles.otherTracks ?? [])]) {
        remainingRevKeys.add(`${t.artifactId}:${t.revisionId}`);
      }
    }
  }
  const nextInputSources = input.inputSources.filter(src =>
    src.kind !== "artifact_revision" || remainingRevKeys.has(`${src.artifactId}:${src.revisionId}`),
  );
  return { ...input, inputSources: nextInputSources, operations: nextOps as ToolRenderProject["operations"] };
}
