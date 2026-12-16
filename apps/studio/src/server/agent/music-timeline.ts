import type { MixedConcatMusic } from "../../shared/agent/generated/contracts.js";
import { AgentError } from "./errors.js";

type Window = NonNullable<MixedConcatMusic["windows"]>[number];

export function musicWindows(music: MixedConcatMusic): Window[] {
  return music.windows ?? [{ offsetMs: 0, timelineStartMs: music.timelineStartMs, durationMs: music.playDurationMs }];
}

export function validateMusicTiming(music: MixedConcatMusic, duration: number) {
  if (!music.repeat && music.playDurationMs > music.sourceDurationMs)
    throw new AgentError("INVALID_INPUT", "音乐播放超出选区或画面时长；不足时请明确是否循环，不自动循环或延长画面。");
  if (music.fadeInMs + music.fadeOutMs > music.playDurationMs)
    throw new AgentError("INVALID_INPUT", "音乐淡入与淡出总长不能超过播放时长。");
  let end = music.timelineStartMs;
  for (const [i, w] of musicWindows(music).entries()) {
    if ((!i && end !== w.timelineStartMs) || w.timelineStartMs < end || w.offsetMs + w.durationMs > music.playDurationMs)
      throw new AgentError("INVALID_INPUT", "配乐剪点重叠或超出原配乐播放范围。");
    end = w.timelineStartMs + w.durationMs;
  }
  if (end > duration) throw new AgentError("INVALID_INPUT", "音乐播放超出选区或画面时长。");
}

// 窗口的偏移量相对于原配乐处理完循环和淡入淡出后的时间，不随二次剪辑重新从零起播。
export function recutMusic(music: MixedConcatMusic, keep: { startMs: number; endMs: number }[], restoreHeadMs: number) {
  const windows: Window[] = [];
  let at = restoreHeadMs;
  for (const cut of keep) {
    for (const w of musicWindows(music)) {
      const from = Math.max(cut.startMs, w.timelineStartMs);
      const durationMs = Math.min(cut.endMs, w.timelineStartMs + w.durationMs) - from;
      if (durationMs <= 0) continue;
      const timelineStartMs = at + from - cut.startMs;
      const offsetMs = w.offsetMs + from - w.timelineStartMs;
      const prev = windows.at(-1);
      if (prev && prev.offsetMs + prev.durationMs === offsetMs && prev.timelineStartMs + prev.durationMs === timelineStartMs)
        prev.durationMs += durationMs;
      else windows.push({ offsetMs, durationMs, timelineStartMs });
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

// 渲染与交接工程共用同一条播放轴。先应用增益和包络，再从处理后的音轨取窗。
export function musicFilters(plan: MixedConcatMusic, index: number, targetSeconds: number) {
  const filters: string[] = [];
  const effects = [
    "aresample=48000", "aformat=sample_rates=48000:sample_fmts=fltp:channel_layouts=stereo",
    `atrim=start=${plan.sourceStartMs / 1000}:duration=${plan.sourceDurationMs / 1000}`, "asetpts=PTS-STARTPTS",
  ];
  // aloop 的 size 是重采样后的每声道样本数；只缓存选区，不循环整份源文件。
  if (plan.repeat) effects.push(`aloop=loop=-1:size=${plan.sourceDurationMs * 48}:start=0`);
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
    filters.push(`${bed},asplit=${windows.length}${windows.map((_, i) => `[bed${i}]`).join("")}`);
    for (const [i, w] of windows.entries())
      filters.push(`[bed${i}]atrim=start_sample=${w.offsetMs * 48}:end_sample=${(w.offsetMs + w.durationMs) * 48},asetpts=N/SR/TB,${place(w.timelineStartMs)}[part${i}]`);
    filters.push(`${windows.map((_, i) => `[part${i}]`).join("")}amix=inputs=${windows.length}:duration=first:normalize=0,apad=whole_len=${totalSamples},atrim=end_sample=${totalSamples},asetpts=N/SR/TB,asetnsamples=n=1024:p=0[music]`);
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
