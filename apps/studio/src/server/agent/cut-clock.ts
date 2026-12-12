import { AgentError } from "./errors.js";

export const frame = (ms: number, fps: number) => Math.round(ms * fps / 1000);

// 只量化累计边界。对每段独立取整会把舍入误差带到后续所有切点。
export function cutClock(segments: readonly { durationMs: number }[], fps: number) {
  let at = 0;
  return segments.map(({ durationMs }, i) => {
    const start = at;
    at += durationMs;
    const frames = frame(at, fps) - frame(start, fps);
    if (frames < 1) throw new AgentError("INVALID_INPUT", `第 ${i + 1} 段不足一个输出帧，请延长或合并相邻片段。`);
    return { start, frames, samples: 48 * at - 48 * start };
  });
}
