import type { FramingPreset, RenderFitMode, RenderFrameRate, StillMotion } from "../../shared/agent/generated/contracts.js";
import { FRAMING_PRESETS, isFramingPreset } from "../../shared/agent/edit-assembly.js";
import { AgentError } from "./errors.js";

type Target = { width: number; height: number; fps: RenderFrameRate; fitMode?: RenderFitMode };
type SegmentStyle = {
  fitMode?: RenderFitMode;
  kenBurns?: StillMotion;
  framing?: FramingPreset;
  durationMs?: number;
  frames?: number;
  flipHorizontal?: boolean;
  /** true 时上游分段重定时已完成 fps 与精确帧预算锁定，本层只做画幅归一化与镜像。 */
  preTimed?: boolean;
};

// 使用方传入内部 FFmpeg 流标签和已经冻结的毫秒裁切。外部输入的样式仅能选择契约枚举。
export function buildVisualNormalizeFilter(input: string, output: string, trim: string, target: Target, segment: SegmentStyle = {}): string {
  const { width, height, fps } = target;
  const fit = segment.fitMode ?? target.fitMode ?? "contain_pad";
  if (segment.framing !== undefined && !isFramingPreset(segment.framing)) {
    throw new AgentError("INVALID_INPUT", "视频构图预设不受支持。");
  }
  const preset = segment.framing ? FRAMING_PRESETS[segment.framing] : undefined;
  // 固定近景直接按预设放大目标画幅后从安全锚点裁回目标尺寸，单次缩放避免二次重采样且与前端 CSS 预览一致。
  const frameW = preset ? Math.max(width + 2, Math.round((width * preset.scale) / 2) * 2) : width;
  const frameH = preset ? Math.max(height + 2, Math.round((height * preset.scale) / 2) * 2) : height;
  const budget = segment.frames === undefined ? "" :
    `:start_time=0:eof_action=pass,tpad=stop_mode=clone:stop=${segment.frames},trim=end_frame=${segment.frames},settb=1/${fps},setpts=N`;
  const timingPrefix = segment.preTimed
    ? (trim ? `${trim},` : "")
    : `${trim},fps=${fps}${budget},`;
  const base = `[${input}]${timingPrefix}scale=w='max(2,trunc(iw*if(gt(sar,0),sar,1)/2)*2)':h=ih,setsar=1`;
  const scale = (w: number, h: number, how: "increase" | "decrease") =>
    `scale=${w}:${h}:force_original_aspect_ratio=${how}:force_divisible_by=2:out_color_matrix=bt709:out_range=tv`;
  const front = scale(frameW, frameH, "decrease");
  let graph: string;
  if (fit === "blur_backdrop") {
    // 模糊层无高频细节，先在小画布模糊再放大，前景保留成片清晰度。
    const w = Math.max(2, Math.round(frameW / 16) * 2), h = Math.max(2, Math.round(frameH / 16) * 2);
    graph = `${base},split[${output}bg][${output}fg];[${output}bg]${scale(w, h, "increase")},crop=${w}:${h},boxblur=5:2,scale=${frameW}:${frameH},setsar=1[${output}back];[${output}fg]${front},setsar=1[${output}front];[${output}back][${output}front]overlay=(W-w)/2:(H-h)/2`;
  } else {
    graph = fit === "cover_crop" ? `${base},${scale(frameW, frameH, "increase")},crop=${frameW}:${frameH}`
      : `${base},${front},pad=${frameW}:${frameH}:(ow-iw)/2:(oh-ih)/2`;
  }
  if (preset) {
    const cropX = Math.min(frameW - width, Math.max(0, Math.round(((frameW - width) * preset.anchorX) / 2) * 2));
    const cropY = Math.min(frameH - height, Math.max(0, Math.round(((frameH - height) * preset.anchorY) / 2) * 2));
    graph += `,crop=${width}:${height}:${cropX}:${cropY}`;
  }
  if (segment.kenBurns && segment.kenBurns !== "none") {
    const lastFrame = Math.max(1, segment.frames! - 1);
    const progress = `min(on/${lastFrame},1)`;
    const z = segment.kenBurns === "zoom_in" ? `1+0.12*${progress}` : segment.kenBurns === "zoom_out" ? `1.12-0.12*${progress}` : "1.12";
    const x = segment.kenBurns === "pan" ? `(iw-iw/zoom)*${progress}` : "(iw-iw/zoom)/2";
    graph += `,zoompan=z='${z}':x='${x}':y='(ih-ih/zoom)/2':d=1:s=${width}x${height}:fps=${fps}`;
  }
  // 水平镜像放在画幅/构图之后、贴片/字卡/字幕之前，确保贴片与字幕按最终正方向可读叠加。
  if (segment.flipHorizontal) {
    graph += ",hflip";
  }
  const timebaseTail = segment.preTimed ? `,settb=1/${fps},setpts=N` : "";
  return `${graph},setsar=1${timebaseTail},format=yuv420p[${output}]`;
}
