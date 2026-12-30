import type { MixedConcatMusic } from "../../shared/agent/generated/contracts.js";
import { AgentError } from "./errors.js";

export type MusicWindow = NonNullable<MixedConcatMusic["windows"]>[number];

/** 循环配乐的时间轴与单次循环选区上限（120 秒），严防 repeat+aloop 缓存或解码数小时音频。 */
export const MAX_TIMELINE_MUSIC_MS = 120_000;
export const MAX_REPEAT_SOURCE_MS = 120_000;
/** 非循环配乐在 mixed_concat 长片时间轴上的落点上限（30 分钟）。 */
export const MAX_MIXED_TIMELINE_DURATION_MS = 1_800_000;
/** 非循环分段定位来源上限（20 分钟），覆盖常规完整主题曲保首尾缩编而不放开 24 小时解码。 */
export const MAX_WINDOW_SOURCE_MS = 1_200_000;

export interface MusicSeamCrossfade {
  /** 接缝位于 windows[index] 与 windows[index + 1] 之间。 */
  index: number;
  kind: "crossfade" | "hard_cut";
  timelineStartMs: number;
  timelineEndMs: number;
  overlapMs: number;
  prevOffsetEndMs: number;
  nextOffsetStartMs: number;
}

export function musicWindows(music: MixedConcatMusic): MusicWindow[] {
  return music.windows ?? [{ offsetMs: 0, timelineStartMs: music.timelineStartMs, durationMs: music.playDurationMs }];
}

/** 提取配乐窗口间全部接缝（包含等功率交叉淡化重叠段与相邻硬切段），供渲染与混音质检共用。 */
export function musicSeamCrossfades(music: MixedConcatMusic): MusicSeamCrossfade[] {
  const windows = musicWindows(music);
  const seams: MusicSeamCrossfade[] = [];
  for (let i = 0; i + 1 < windows.length; i++) {
    const prev = windows[i]!;
    const next = windows[i + 1]!;
    const prevEnd = prev.timelineStartMs + prev.durationMs;
    const prevOffsetEndMs = prev.offsetMs + prev.durationMs;
    if (next.timelineStartMs < prevEnd) {
      seams.push({
        index: i,
        kind: "crossfade",
        timelineStartMs: next.timelineStartMs,
        timelineEndMs: prevEnd,
        overlapMs: prevEnd - next.timelineStartMs,
        prevOffsetEndMs,
        nextOffsetStartMs: next.offsetMs,
      });
    } else if (next.timelineStartMs === prevEnd && prevOffsetEndMs !== next.offsetMs) {
      seams.push({
        index: i,
        kind: "hard_cut",
        timelineStartMs: prevEnd,
        timelineEndMs: prevEnd,
        overlapMs: 0,
        prevOffsetEndMs,
        nextOffsetStartMs: next.offsetMs,
      });
    }
  }
  return seams;
}

export function validateMusicTiming(music: MixedConcatMusic, duration: number) {
  if (!music.repeat && music.playDurationMs > music.sourceDurationMs)
    throw new AgentError("INVALID_INPUT", "音乐播放超出选区或画面时长；不足时请明确是否循环，不自动循环或延长画面。");
  if (music.repeat) {
    if (music.sourceDurationMs > MAX_REPEAT_SOURCE_MS) {
      throw new AgentError("INVALID_INPUT", "循环配乐的单次循环选区不能超过 120 秒。");
    }
    if (music.playDurationMs > MAX_TIMELINE_MUSIC_MS) {
      throw new AgentError("INVALID_INPUT", "循环配乐的播放总长不能超过 120 秒成片边界。");
    }
  } else {
    const maxPlayMs = music.windows ? MAX_WINDOW_SOURCE_MS : MAX_MIXED_TIMELINE_DURATION_MS;
    if (music.playDurationMs > maxPlayMs) {
      throw new AgentError(
        "INVALID_INPUT",
        music.windows ? "配乐来源窗口定位超出 20 分钟安全上限。" : "音乐播放超出 30 分钟安全上限。",
      );
    }
  }
  if (music.fadeInMs + music.fadeOutMs > music.playDurationMs)
    throw new AgentError("INVALID_INPUT", "音乐淡入与淡出总长不能超过播放时长。");
  const maxTimelineEnd = Math.min(duration, music.repeat ? MAX_TIMELINE_MUSIC_MS : MAX_MIXED_TIMELINE_DURATION_MS);
  const windows = musicWindows(music);
  let maxEnd = music.timelineStartMs;
  for (const [i, w] of windows.entries()) {
    if (w.durationMs <= 0 || w.offsetMs < 0 || w.timelineStartMs < 0) {
      throw new AgentError("INVALID_INPUT", "配乐剪点重叠或超出原配乐播放范围。");
    }
    if ((!i && music.timelineStartMs !== w.timelineStartMs) || w.offsetMs + w.durationMs > music.playDurationMs) {
      throw new AgentError("INVALID_INPUT", "配乐剪点重叠或超出原配乐播放范围。");
    }
    const currEnd = w.timelineStartMs + w.durationMs;
    if (i > 0) {
      const prev = windows[i - 1]!;
      const prevEnd = prev.timelineStartMs + prev.durationMs;
      // 允许相邻两段成对重叠用于等功率交叉淡化，但禁止倒序、起点重合、完全包含或三段同时重叠。
      if (w.timelineStartMs <= prev.timelineStartMs || currEnd <= prevEnd) {
        throw new AgentError("INVALID_INPUT", "配乐剪点重叠或超出原配乐播放范围。");
      }
      if (i >= 2) {
        const prev2 = windows[i - 2]!;
        const prev2End = prev2.timelineStartMs + prev2.durationMs;
        if (w.timelineStartMs < prev2End) {
          throw new AgentError("INVALID_INPUT", "配乐交叉淡化窗口不能三段同时重叠。");
        }
      }
      const prevInOverlap = i >= 2
        ? Math.max(0, windows[i - 2]!.timelineStartMs + windows[i - 2]!.durationMs - prev.timelineStartMs)
        : 0;
      const prevOutOverlap = Math.max(0, prevEnd - w.timelineStartMs);
      if (prevInOverlap + prevOutOverlap > prev.durationMs) {
        throw new AgentError("INVALID_INPUT", "配乐交叉淡化总长不能超过所在窗口时长。");
      }
    }
    if (currEnd > maxEnd) maxEnd = currEnd;
  }
  if (maxEnd > maxTimelineEnd) throw new AgentError("INVALID_INPUT", "音乐播放超出选区或画面时长。");
}

// 窗口的偏移量相对于原配乐处理完循环和淡入淡出后的时间，不随二次剪辑重新从零起播。
export function recutMusic(music: MixedConcatMusic, keep: { startMs: number; endMs: number }[], restoreHeadMs: number) {
  const windows: MusicWindow[] = [];
  let at = restoreHeadMs;
  for (const cut of keep) {
    for (const w of musicWindows(music)) {
      const from = Math.max(cut.startMs, w.timelineStartMs);
      const rawDurationMs = Math.min(cut.endMs, w.timelineStartMs + w.durationMs) - from;
      if (rawDurationMs <= 0) continue;
      let timelineStartMs = at + from - cut.startMs;
      let offsetMs = w.offsetMs + from - w.timelineStartMs;
      let durationMs = rawDurationMs;
      const prev = windows.at(-1);
      if (prev && prev.offsetMs + prev.durationMs === offsetMs && prev.timelineStartMs + prev.durationMs === timelineStartMs) {
        prev.durationMs += durationMs;
        continue;
      }
      if (prev) {
        const prevEnd = prev.timelineStartMs + prev.durationMs;
        const currEnd = timelineStartMs + durationMs;
        // 裁切边界落在原交叉淡化区内部时，剔除被前段完整覆盖的尾残片，或保留覆盖更长的起段。
        if (timelineStartMs === prev.timelineStartMs) {
          if (currEnd > prevEnd) windows[windows.length - 1] = { offsetMs, durationMs, timelineStartMs };
          continue;
        }
        if (timelineStartMs < prev.timelineStartMs || currEnd <= prevEnd) continue;
        const prev2 = windows.length >= 2 ? windows[windows.length - 2] : undefined;
        const prev2End = prev2 ? prev2.timelineStartMs + prev2.durationMs : 0;
        const prevInOverlap = prev2 ? Math.max(0, prev2End - prev.timelineStartMs) : 0;
        const minCurrStart = Math.max(prev2End, prev.timelineStartMs + prevInOverlap);
        if (timelineStartMs < minCurrStart) {
          const trim = minCurrStart - timelineStartMs;
          offsetMs += trim;
          timelineStartMs += trim;
          durationMs -= trim;
          if (durationMs <= 0 || timelineStartMs + durationMs <= prevEnd) continue;
        }
      }
      windows.push({ offsetMs, durationMs, timelineStartMs });
    }
    at += cut.endMs - cut.startMs;
  }
  if (!windows.length) return null;
  if (windows.length > 24) throw new AgentError("INVALID_INPUT", "配乐超过 24 个连续区间，请减少剪点。");
  const first = windows[0]!;
  const plan = { ...music, timelineStartMs: first.timelineStartMs };
  if (windows.length === 1 && !music.repeat && !music.fadeInMs && !music.fadeOutMs) {
    delete plan.windows;
    plan.sourceStartMs += first.offsetMs;
    plan.sourceDurationMs = plan.playDurationMs = first.durationMs;
  } else plan.windows = windows as NonNullable<MixedConcatMusic["windows"]>;
  return plan;
}

// 渲染与交接工程共用同一条播放轴。先应用增益和首尾包络，再按窗口取段并对相邻重叠施加等功率（qsin）交叉淡入淡出。
export function musicFilters(plan: MixedConcatMusic, index: number, targetSeconds: number) {
  if (plan.repeat && (plan.sourceDurationMs > MAX_REPEAT_SOURCE_MS || plan.playDurationMs > MAX_TIMELINE_MUSIC_MS)) {
    throw new AgentError("INVALID_INPUT", "循环配乐超出 120 秒安全缓存上限，已阻止生成 aloop 滤镜。");
  }
  const maxPlayMs = plan.windows ? MAX_WINDOW_SOURCE_MS : MAX_MIXED_TIMELINE_DURATION_MS;
  if (!plan.repeat && plan.playDurationMs > maxPlayMs) {
    throw new AgentError(
      "INVALID_INPUT",
      plan.windows ? "配乐来源定位超出 20 分钟安全上限。" : "音乐播放超出 30 分钟安全上限。",
    );
  }
  const filters: string[] = [];
  const effects = [
    "aresample=48000", "aformat=sample_rates=48000:sample_fmts=fltp:channel_layouts=stereo",
    `atrim=start=${plan.sourceStartMs / 1000}:duration=${plan.sourceDurationMs / 1000}`, "asetpts=PTS-STARTPTS",
  ];
  // aloop 的 size 是重采样后的每声道样本数；仅限 <=120s 选区缓存，绝不循环整份长源文件。
  if (plan.repeat) effects.push(`aloop=loop=-1:size=${Math.round(plan.sourceDurationMs * 48)}:start=0`);
  effects.push(`atrim=duration=${plan.playDurationMs / 1000}`, "asetpts=N/SR/TB", `volume=${plan.gain}`);
  if (plan.fadeInMs > 0) effects.push(`afade=t=in:st=0:d=${plan.fadeInMs / 1000}`);
  if (plan.fadeOutMs > 0) effects.push(`afade=t=out:st=${(plan.playDurationMs - plan.fadeOutMs) / 1000}:d=${plan.fadeOutMs / 1000}`);
  // 延迟后的首个静音帧可能没有 PTS；显式锁定 48kHz 后按精确样本数与固定帧长重建时间戳，避免下游协商或侧链在尾部产生竞态。
  const totalSamples = Math.round(targetSeconds * 48_000);
  const place = (ms: number) =>
    `adelay=delays=${ms}:all=1,aformat=sample_rates=48000:sample_fmts=fltp:channel_layouts=stereo,asetpts=N/SR/TB,apad=whole_len=${totalSamples},atrim=end_sample=${totalSamples},asetpts=N/SR/TB,asetnsamples=n=1024:p=0`;
  const bed = `[${index}:a]${effects.join(",")}`;
  if (plan.windows) {
    const windows = plan.windows;
    if (windows.length === 1) {
      const w = windows[0]!;
      const startSample = Math.round(w.offsetMs * 48);
      const endSample = startSample + Math.round(w.durationMs * 48);
      filters.push(`${bed},atrim=start_sample=${startSample}:end_sample=${endSample},asetpts=N/SR/TB,${place(w.timelineStartMs)}[music]`);
    } else {
      filters.push(`${bed},asplit=${windows.length}${windows.map((_, i) => `[bed${i}]`).join("")}`);
      for (const [i, w] of windows.entries()) {
        const startSample = Math.round(w.offsetMs * 48);
        const durSamples = Math.round(w.durationMs * 48);
        const endSample = startSample + durSamples;
        const inOverlapMs = i > 0
          ? Math.max(0, windows[i - 1]!.timelineStartMs + windows[i - 1]!.durationMs - w.timelineStartMs)
          : 0;
        const outOverlapMs = i + 1 < windows.length
          ? Math.max(0, w.timelineStartMs + w.durationMs - windows[i + 1]!.timelineStartMs)
          : 0;
        const crossfades: string[] = [];
        // qsin（四分之一正弦）淡出 cos(u*pi/2) 与淡入 sin(u*pi/2) 满足 cos^2 + sin^2 = 1，实现精确等功率交叉淡化。
        if (inOverlapMs > 0) {
          const inSamples = Math.min(durSamples, Math.round(inOverlapMs * 48));
          if (inSamples > 0) crossfades.push(`afade=t=in:ss=0:ns=${inSamples}:curve=qsin`);
        }
        if (outOverlapMs > 0) {
          const outSamples = Math.min(durSamples, Math.round(outOverlapMs * 48));
          const outStart = Math.max(0, durSamples - outSamples);
          if (outSamples > 0) crossfades.push(`afade=t=out:ss=${outStart}:ns=${outSamples}:curve=qsin`);
        }
        const fadeChain = crossfades.length ? `,${crossfades.join(",")}` : "";
        filters.push(`[bed${i}]atrim=start_sample=${startSample}:end_sample=${endSample},asetpts=N/SR/TB${fadeChain},${place(w.timelineStartMs)}[part${i}]`);
      }
      filters.push(`${windows.map((_, i) => `[part${i}]`).join("")}amix=inputs=${windows.length}:duration=first:normalize=0,apad=whole_len=${totalSamples},atrim=end_sample=${totalSamples},asetpts=N/SR/TB,asetnsamples=n=1024:p=0[music]`);
    }
  } else filters.push(`${bed},${place(plan.timelineStartMs)}[music]`);
  return filters;
}

export function musicEnvelope(plan: MixedConcatMusic, from: number, length: number) {
  const end = from + length, fadeOut = plan.playDurationMs - plan.fadeOutMs;
  const points = new Set([from, end, plan.fadeInMs, fadeOut]);
  return [...points].filter(t => t >= from && t <= end).sort((a,b) => a-b).map(t => ({
    atMs: t - from,
    gain: plan.gain * (t < plan.fadeInMs ? t / plan.fadeInMs : t > fadeOut ? (plan.playDurationMs - t) / plan.fadeOutMs : 1),
  }));
}
