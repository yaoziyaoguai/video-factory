import type {
  MixedConcatAudioMix,
  SpeechBoundary,
  SubtitleCue,
} from "../../shared/agent/generated/contracts.js";
import { AgentError } from "./errors.js";
import type { SignalInterval } from "./media-probe.js";

export interface ResolvedAudioMixConfig {
  preset: NonNullable<MixedConcatAudioMix["preset"]>;
  duckMusicUnderOriginal: boolean;
  duckThreshold: number;
  duckRatio: number;
  duckAttackMs: number;
  duckReleaseMs: number;
  dialogueEnhance: boolean;
  cutCrossfadeMs: number;
  targetLufs: number | null;
}

const PRESET_DEFAULTS: Record<NonNullable<MixedConcatAudioMix["preset"]>, Omit<ResolvedAudioMixConfig, "preset">> = {
  balanced: {
    duckMusicUnderOriginal: false,
    duckThreshold: 0.045,
    duckRatio: 3.5,
    duckAttackMs: 18,
    duckReleaseMs: 620,
    dialogueEnhance: false,
    cutCrossfadeMs: 0,
    targetLufs: null,
  },
  dialogue_first: {
    duckMusicUnderOriginal: true,
    duckThreshold: 0.015,
    duckRatio: 10,
    duckAttackMs: 8,
    duckReleaseMs: 260,
    dialogueEnhance: true,
    cutCrossfadeMs: 18,
    targetLufs: -16,
  },
  rhythm_punch: {
    duckMusicUnderOriginal: true,
    duckThreshold: 0.022,
    duckRatio: 6,
    duckAttackMs: 6,
    duckReleaseMs: 160,
    dialogueEnhance: true,
    cutCrossfadeMs: 12,
    targetLufs: -14,
  },
  cinematic: {
    duckMusicUnderOriginal: true,
    duckThreshold: 0.025,
    duckRatio: 5,
    duckAttackMs: 18,
    duckReleaseMs: 360,
    dialogueEnhance: false,
    cutCrossfadeMs: 25,
    targetLufs: -18,
  },
};

/** 将混音预设与显式覆写折叠为受控的 FFmpeg DSP 参数；未传 audioMix 时严格维持历史行为。 */
export function resolveAudioMixConfig(audioMix?: MixedConcatAudioMix): ResolvedAudioMixConfig {
  if (!audioMix) {
    return { preset: "balanced", ...PRESET_DEFAULTS.balanced };
  }
  const preset = audioMix.preset ?? "balanced";
  const base = PRESET_DEFAULTS[preset];
  const depthDb = audioMix.duckDepthDb;
  // 2–18 dB 避让提示映射为受控 sidechaincompress 参数，防止过压导致抽吸感。
  const duckRatio = depthDb !== undefined
    ? Number(Math.min(16, Math.max(2, 1.5 + depthDb * 0.7)).toFixed(2))
    : base.duckRatio;
  const duckThreshold = depthDb !== undefined
    ? Number(Math.max(0.008, Math.min(0.05, 0.032 - (depthDb - 2) * 0.0013)).toFixed(4))
    : base.duckThreshold;
  return {
    preset,
    duckMusicUnderOriginal: audioMix.duckMusicUnderOriginal ?? base.duckMusicUnderOriginal,
    duckThreshold,
    duckRatio,
    duckAttackMs: base.duckAttackMs,
    duckReleaseMs: base.duckReleaseMs,
    dialogueEnhance: audioMix.dialogueEnhance ?? base.dialogueEnhance,
    cutCrossfadeMs: audioMix.cutCrossfadeMs ?? base.cutCrossfadeMs,
    targetLufs: audioMix.targetLufs ?? base.targetLufs,
  };
}

export interface RhythmCutRange {
  startMs: number;
  endMs: number;
}

export interface DialogueRhythmPlanOptions {
  durationMs: number;
  /** 词级时间边界（TTS 或本地 ASR），优先级高于静音扫描，确保绝不从词中下刀。 */
  words?: readonly SpeechBoundary[];
  /** 字幕句级边界（无词边界时作为语义保护区）。 */
  cues?: readonly SubtitleCue[];
  /** FFmpeg silencedetect 返回的静音区间。 */
  silences?: readonly SignalInterval[];
  /** 允许保留的最大自然停顿（毫秒，默认 450）。 */
  maxPauseMs?: number;
  /** 每段话前保留的自然气口（毫秒，默认 100）。 */
  padBeforeMs?: number;
  /** 每段话后保留的自然余韵（毫秒，默认 120）。 */
  padAfterMs?: number;
  /** 最小保留片段时长（毫秒，默认 240），防止切出碎片噪声。 */
  minClipMs?: number;
  /** 最多输出段数（默认 24，匹配 mixed_concat 契约上限）。 */
  maxSegments?: number;
  /** 可选目标总时长（毫秒）；达到后优先保留前序高密对白并截停。 */
  targetDurationMs?: number;
}

/** 识别用户是否明确要求口播选段紧凑节奏/剪掉停顿气口（显式否定如“不要去停顿/保留留白”时关闭）。 */
export function wantsTightenSpeechPauses(goal?: string, sourceGoal?: string): boolean {
  const combined = [goal ?? "", sourceGoal ?? ""].join(" ");
  if (!combined.trim()) return false;
  if (/(?:不要|别|勿|无需|不用).{0,6}(?:去|剪|删|裁|压缩|收紧).{0,6}(?:停顿|气口|留白|空白|静音)|保留(?:停顿|气口|留白)/u.test(combined)) {
    return false;
  }
  return /(?:(?:去|剪|删|裁|剔除|收紧|压缩)(?:掉)?(?:长)?(?:停顿|气口|死空气|空白|静音)|(?:停顿|气口|死空气|空白|留白).{0,6}(?:剪|去|删|裁|收紧|压缩|紧凑)|节奏(?:更)?紧凑|紧凑(?:节奏|口播)|tighten\s+pauses?|trim\s+pauses?)/iu.test(combined);
}

export interface DialogueRhythmPlan {
  cuts: RhythmCutRange[];
  keptMs: number;
  removedPauseMs: number;
  speechProtected: boolean;
}

function mergeRanges(ranges: readonly RhythmCutRange[], maxGapMs: number): RhythmCutRange[] {
  const sorted = ranges
    .filter(r => r.endMs > r.startMs)
    .map(r => ({ startMs: r.startMs, endMs: r.endMs }))
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const merged: RhythmCutRange[] = [];
  for (const item of sorted) {
    const prev = merged.at(-1);
    if (prev && item.startMs <= prev.endMs + maxGapMs) {
      prev.endMs = Math.max(prev.endMs, item.endMs);
    } else {
      merged.push(item);
    }
  }
  return merged;
}

/**
 * 节奏/对白去停顿剪辑规划：
 * - 优先依据词级/字幕边界构建语义保护岛，绝不在词内或句中强切；
 * - 仅有音频静音检测时，按静音区间裁掉超过 maxPauseMs 的死空气并留出自然气口；
 * - 严格限制总段数 <= maxSegments（默认 24）。
 */
export function planDialogueRhythmCuts(options: DialogueRhythmPlanOptions): DialogueRhythmPlan {
  const {
    durationMs,
    words,
    cues,
    silences,
    maxPauseMs = 450,
    padBeforeMs = 100,
    padAfterMs = 120,
    minClipMs = 240,
    maxSegments = 24,
    targetDurationMs,
  } = options;
  if (!Number.isInteger(durationMs) || durationMs <= 0) {
    throw new AgentError("INVALID_INPUT", "源素材时长无效，无法规划节奏与对白剪辑。");
  }
  if (maxSegments < 1 || maxSegments > 24) {
    throw new AgentError("INVALID_INPUT", "节奏剪辑段数上限须在 1–24 之间。");
  }

  const protectedSpans: RhythmCutRange[] = [];
  let speechProtected = false;
  if (words?.length) {
    speechProtected = true;
    for (const w of words) {
      if (w.durationMs <= 0 || w.offsetMs >= durationMs) continue;
      const startMs = Math.max(0, w.offsetMs);
      const endMs = Math.min(durationMs, w.offsetMs + w.durationMs);
      if (endMs > startMs) protectedSpans.push({ startMs, endMs });
    }
  } else if (cues?.length) {
    speechProtected = true;
    for (const c of cues) {
      const startMs = Math.max(0, c.startMs);
      const endMs = Math.min(durationMs, c.endMs);
      if (endMs > startMs) protectedSpans.push({ startMs, endMs });
    }
  }

  let islands: RhythmCutRange[];
  if (protectedSpans.length) {
    // 为词/句边界添加前后气口，并合并间隙不超过 maxPauseMs 的连续语流。
    const padded = protectedSpans.map(s => ({
      startMs: Math.max(0, s.startMs - padBeforeMs),
      endMs: Math.min(durationMs, s.endMs + padAfterMs),
    }));
    islands = mergeRanges(padded, Math.max(0, maxPauseMs - padBeforeMs - padAfterMs));
  } else if (silences?.length) {
    // 无词/字幕边界时，以 FFmpeg silencedetect 区间为基础仅裁掉超过 maxPauseMs 的长停顿。
    const longSilences = mergeRanges(
      silences
        .map(s => ({ startMs: Math.max(0, s.startMs), endMs: Math.min(durationMs, s.endMs) }))
        .filter(s => s.endMs - s.startMs > maxPauseMs),
      0,
    );
    islands = [];
    let cursor = 0;
    for (const gap of longSilences) {
      const keepEnd = Math.min(durationMs, gap.startMs + padAfterMs);
      if (keepEnd - cursor >= minClipMs) {
        islands.push({ startMs: cursor, endMs: keepEnd });
      }
      cursor = Math.max(keepEnd, gap.endMs - padBeforeMs);
    }
    if (durationMs - cursor >= minClipMs) {
      islands.push({ startMs: cursor, endMs: durationMs });
    }
    if (!islands.length) {
      islands = [{ startMs: 0, endMs: durationMs }];
    }
  } else {
    islands = [{ startMs: 0, endMs: durationMs }];
  }

  // 过滤过短碎片（除非被词/字幕显式保护）。
  if (!speechProtected) {
    const filtered = islands.filter(seg => seg.endMs - seg.startMs >= minClipMs);
    if (filtered.length) islands = filtered;
  }

  // 若段数超出上限，优先合并最短的停顿间隙，保留语流连贯。
  while (islands.length > maxSegments) {
    let bestIdx = 0;
    let smallestGap = Infinity;
    for (let i = 0; i < islands.length - 1; i++) {
      const gap = islands[i + 1]!.startMs - islands[i]!.endMs;
      if (gap < smallestGap) {
        smallestGap = gap;
        bestIdx = i;
      }
    }
    islands.splice(bestIdx, 2, {
      startMs: islands[bestIdx]!.startMs,
      endMs: islands[bestIdx + 1]!.endMs,
    });
  }

  // 可选目标时长收敛：按序收齐，不截断已保护词句。
  if (targetDurationMs !== undefined && targetDurationMs > 0) {
    const trimmed: RhythmCutRange[] = [];
    let total = 0;
    for (const seg of islands) {
      const len = seg.endMs - seg.startMs;
      if (total + len <= targetDurationMs) {
        trimmed.push(seg);
        total += len;
        continue;
      }
      const remaining = targetDurationMs - total;
      if (remaining >= minClipMs && !speechProtected) {
        trimmed.push({ startMs: seg.startMs, endMs: seg.startMs + remaining });
        total += remaining;
      }
      break;
    }
    if (trimmed.length) islands = trimmed;
  }

  const keptMs = islands.reduce((sum, seg) => sum + (seg.endMs - seg.startMs), 0);
  return {
    cuts: islands,
    keptMs,
    removedPauseMs: Math.max(0, durationMs - keptMs),
    speechProtected,
  };
}
