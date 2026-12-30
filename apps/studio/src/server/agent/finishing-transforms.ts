import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { deflateSync } from "node:zlib";
import type {
  EditRange,
  MixedConcatVisualPatch,
  NormalizedCropBox,
  NormalizedTrackKeyframe,
  SubtitleCue,
  VisualTimeAnchor,
  VisualTimeAnchors,
} from "../../shared/agent/generated/contracts.js";
import { AgentError } from "./errors.js";
import { frame } from "./cut-clock.js";

/** 分段画面重定时约束常量。 */
export const MIN_RETIME_SPEED = 0.25;
export const MAX_RETIME_SPEED = 4;
export const MAX_VISUAL_TIME_ANCHORS = 16;
export const MAX_VISUAL_PATCHES = 32;
export const MAX_PATCH_KEYFRAMES = 32;
export const MAX_SUBTITLE_WINDOWS = 12;
export const MIN_PATCH_BOX_PX = 4;

const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/** 仅允许宿主固定系统字体白名单，杜绝任意外部字体路径注入。 */
const SAFE_BOLD_FONTS = [
  "/System/Library/Fonts/STHeiti Medium.ttc",
  "/System/Library/Fonts/PingFang.ttc",
  "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
  "/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc",
  "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
  "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
  "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
  "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
];

const SAFE_REGULAR_FONTS = [
  "/System/Library/Fonts/STHeiti Light.ttc",
  "/System/Library/Fonts/PingFang.ttc",
  "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
  "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
  "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
  "/System/Library/Fonts/Supplemental/Arial.ttf",
  "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
  "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
];

/** 取分段重定时实际消耗的源画面时长；无锚点时沿用原段时长。 */
export function timeAnchorsSourceSpanMs(
  anchors: readonly VisualTimeAnchor[] | undefined,
  fallbackDurationMs: number,
): number {
  if (!anchors || anchors.length === 0) return fallbackDurationMs;
  return anchors[anchors.length - 1]!.sourceMs;
}

/** 校验分段画面重定时锚点并分配与 cutClock 总帧数严格一致的子段帧预算。 */
export function validateTimeAnchors(
  anchors: readonly VisualTimeAnchor[],
  targetDurationMs: number,
  fps: number,
  options: {
    sourceAvailableMs?: number;
    sourceFps?: number | null;
    segmentStartMs?: number;
    expectedFrames?: number;
    label?: string;
  } = {},
): { sourceSpanMs: number; subFrames: number[] } {
  const prefix = options.label ? `${options.label}：` : "";
  if (!Array.isArray(anchors) || anchors.length < 2 || anchors.length > MAX_VISUAL_TIME_ANCHORS) {
    throw new AgentError("INVALID_INPUT", `${prefix}画面重定时锚点数量必须在 2 到 ${MAX_VISUAL_TIME_ANCHORS} 个之间。`);
  }
  for (const anchor of anchors) {
    if (!Number.isInteger(anchor.sourceMs) || anchor.sourceMs < 0 || !Number.isInteger(anchor.targetMs) || anchor.targetMs < 0) {
      throw new AgentError("INVALID_INPUT", `${prefix}画面重定时锚点必须为非负整数毫秒。`);
    }
  }
  const first = anchors[0]!;
  const last = anchors[anchors.length - 1]!;
  if (first.sourceMs !== 0 || first.targetMs !== 0) {
    throw new AgentError("INVALID_INPUT", `${prefix}画面重定时首锚点必须为 sourceMs=0, targetMs=0。`);
  }
  if (last.targetMs !== targetDurationMs) {
    throw new AgentError("INVALID_INPUT", `${prefix}画面重定时末锚点 targetMs（${last.targetMs}ms）必须严格等于镜头时长（${targetDurationMs}ms）。`);
  }
  if (options.sourceAvailableMs !== undefined && last.sourceMs > options.sourceAvailableMs) {
    throw new AgentError(
      "INVALID_INPUT",
      `${prefix}画面重定时源跨度（${last.sourceMs}ms）超出可用源视频时长（${options.sourceAvailableMs}ms）。`,
    );
  }

  const segStartMs = options.segmentStartMs ?? 0;
  const startFrame = frame(segStartMs, fps);
  const totalFrames = options.expectedFrames ?? Math.max(1, frame(segStartMs + targetDurationMs, fps) - startFrame);
  const minSourceStepMs = options.sourceFps && options.sourceFps > 0
    ? Math.ceil(1000 / options.sourceFps)
    : Math.ceil(1000 / Math.max(fps, 1));

  const bounds: number[] = [0];
  for (let i = 1; i < anchors.length; i++) {
    const prev = anchors[i - 1]!;
    const curr = anchors[i]!;
    const ds = curr.sourceMs - prev.sourceMs;
    const dt = curr.targetMs - prev.targetMs;
    if (ds <= 0 || dt <= 0) {
      throw new AgentError("INVALID_INPUT", `${prefix}画面重定时锚点的 sourceMs 与 targetMs 必须严格单调递增。`);
    }
    // 整数交叉乘法校验局部速率 ∈ [0.25, 4.0]，避免浮点舍入误差。
    if (ds * 4 < dt || ds > dt * 4) {
      throw new AgentError(
        "INVALID_INPUT",
        `${prefix}画面重定时第 ${i} 段速率 ${(ds / dt).toFixed(2)}x 超出受限范围（0.25x–4.00x）。`,
      );
    }
    if (ds < minSourceStepMs) {
      throw new AgentError(
        "INVALID_INPUT",
        `${prefix}画面重定时第 ${i} 段源间隔（${ds}ms）小于单帧步长（${minSourceStepMs}ms），请合并过密锚点。`,
      );
    }
    const boundaryFrame = i === anchors.length - 1
      ? totalFrames
      : frame(segStartMs + curr.targetMs, fps) - startFrame;
    bounds.push(boundaryFrame);
  }

  const subFrames: number[] = [];
  for (let i = 1; i < bounds.length; i++) {
    const count = bounds[i]! - bounds[i - 1]!;
    if (count < 1) {
      throw new AgentError("INVALID_INPUT", `${prefix}画面重定时第 ${i} 段目标间隔在 ${fps}fps 下不足 1 帧，无法无漂移切分。`);
    }
    subFrames.push(count);
  }
  return { sourceSpanMs: last.sourceMs, subFrames };
}

/** 在分段线性重定时锚点上将目标相对时间映射到源相对时间。 */
export function mapTargetMsToSourceMs(anchors: readonly VisualTimeAnchor[], targetMs: number): number {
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

/** 切分已重定时镜头时按目标子区间 [sliceStartMs, sliceEndMs) 精确投影源起点与子锚点。 */
export function sliceTimeAnchors(
  anchors: readonly VisualTimeAnchor[] | undefined,
  sliceStartMs: number,
  sliceEndMs: number,
  baseSourceStartMs: number,
): { sourceStartMs: number; timeAnchors?: VisualTimeAnchors } {
  if (!anchors || anchors.length < 2) {
    return { sourceStartMs: baseSourceStartMs + sliceStartMs };
  }
  const sStart = Math.round(mapTargetMsToSourceMs(anchors, sliceStartMs));
  const sEnd = Math.round(mapTargetMsToSourceMs(anchors, sliceEndMs));
  const outDuration = sliceEndMs - sliceStartMs;
  const outSourceSpan = sEnd - sStart;
  if (outDuration <= 0 || outSourceSpan <= 0) {
    throw new AgentError("INVALID_INPUT", "重剪子区间在分段重定时映射下源跨度不足 1ms。");
  }
  const projected: VisualTimeAnchor[] = [{ sourceMs: 0, targetMs: 0 }];
  for (const anchor of anchors) {
    if (anchor.targetMs <= sliceStartMs || anchor.targetMs >= sliceEndMs) continue;
    const relSource = anchor.sourceMs - sStart;
    const relTarget = anchor.targetMs - sliceStartMs;
    const prev = projected[projected.length - 1]!;
    if (relSource > prev.sourceMs && relSource < outSourceSpan && relTarget > prev.targetMs && relTarget < outDuration) {
      projected.push({ sourceMs: relSource, targetMs: relTarget });
    }
  }
  projected.push({ sourceMs: outSourceSpan, targetMs: outDuration });
  const isIdentity = projected.length === 2 && projected[1]!.sourceMs === projected[1]!.targetMs;
  return {
    sourceStartMs: baseSourceStartMs + sStart,
    ...(isIdentity ? {} : { timeAnchors: projected as VisualTimeAnchors }),
  };
}

/** 构造纯算术分段线性源秒到目标秒的 FFmpeg setpts 表达式（单条流零 split 缓存，所有系数为已校验有限数）。 */
function buildRetimedPtsExpr(anchors: readonly VisualTimeAnchor[]): string {
  const segmentCount = anchors.length - 1;
  const lastA = anchors[segmentCount - 1]!;
  const lastB = anchors[segmentCount]!;
  const lastFactor = ((lastB.targetMs - lastA.targetMs) / (lastB.sourceMs - lastA.sourceMs)).toFixed(8);
  let expr = `(${(lastA.targetMs / 1000).toFixed(6)}+(T-${(lastA.sourceMs / 1000).toFixed(6)})*${lastFactor})`;
  for (let i = segmentCount - 2; i >= 0; i--) {
    const a = anchors[i]!;
    const b = anchors[i + 1]!;
    const factor = ((b.targetMs - a.targetMs) / (b.sourceMs - a.sourceMs)).toFixed(8);
    const segExpr = `(${(a.targetMs / 1000).toFixed(6)}+(T-${(a.sourceMs / 1000).toFixed(6)})*${factor})`;
    expr = `if(lt(T,${(b.sourceMs / 1000).toFixed(6)}),${segExpr},${expr})`;
  }
  return expr;
}

/** 生成分段线性画面重定时 FFmpeg 滤镜链：单条流水线零 split 全片缓冲，保证输出精确等于 sum(subFrames) 且时间戳连续。 */
export function buildRetimedSourceFilter(
  inputIndex: number,
  outputLabel: string,
  visualStartMs: number,
  anchors: readonly VisualTimeAnchor[],
  subFrames: readonly number[],
  fps: number,
): string {
  const sourceSpanMs = anchors[anchors.length - 1]!.sourceMs;
  const outerStart = visualStartMs / 1000;
  const outerEnd = (visualStartMs + sourceSpanMs) / 1000;
  const totalFrames = subFrames.reduce((sum, count) => sum + count, 0);
  if (anchors.length === 2) {
    const ds = anchors[1]!.sourceMs;
    const dt = anchors[1]!.targetMs;
    const factor = (dt / ds).toFixed(8);
    return `[${inputIndex}:v]trim=start=${outerStart}:end=${outerEnd},setpts=(PTS-STARTPTS)*${factor},fps=${fps}:start_time=0:eof_action=pass,tpad=stop_mode=clone:stop=${totalFrames},trim=end_frame=${totalFrames},settb=1/${fps},setpts=N[${outputLabel}]`;
  }
  const ptsExpr = buildRetimedPtsExpr(anchors);
  return `[${inputIndex}:v]trim=start=${outerStart}:end=${outerEnd},setpts=PTS-STARTPTS,setpts='${ptsExpr}/TB',fps=${fps}:start_time=0:eof_action=pass,tpad=stop_mode=clone:stop=${totalFrames},trim=end_frame=${totalFrames},settb=1/${fps},setpts=N[${outputLabel}]`;
}

/** 收集所有 image_patch 引用的输入槽位。 */
export function collectVisualPatchSlots(patches: readonly MixedConcatVisualPatch[] | undefined): Set<number> {
  const slots = new Set<number>();
  if (!patches) return slots;
  for (const patch of patches) {
    if (patch.kind === "image_patch" && typeof patch.inputSlot === "number") slots.add(patch.inputSlot);
  }
  return slots;
}

/** 校验时间线贴片参数、归一化几何边界、安全文字与槽位引用。 */
export function validateVisualPatches(
  patches: readonly MixedConcatVisualPatch[],
  canvasWidth: number,
  canvasHeight: number,
  totalDurationMs: number,
  options: { availableImageSlots?: ReadonlySet<number>; fps?: number; maxInputSlot?: number } = {},
): void {
  const derivedMaxSlot =
    options.availableImageSlots && options.availableImageSlots.size > 0
      ? Math.max(23, Math.min(35, ...options.availableImageSlots))
      : 23;
  const maxInputSlot = options.maxInputSlot ?? derivedMaxSlot;
  if (!Array.isArray(patches) || patches.length === 0 || patches.length > MAX_VISUAL_PATCHES) {
    throw new AgentError("INVALID_INPUT", `画面贴片数量必须在 1 到 ${MAX_VISUAL_PATCHES} 之间。`);
  }
  for (const [index, patch] of patches.entries()) {
    const label = `画面贴片 #${index + 1}`;
    if (!Number.isInteger(patch.startMs) || !Number.isInteger(patch.endMs) || patch.startMs < 0 || patch.endMs <= patch.startMs) {
      throw new AgentError("INVALID_INPUT", `${label}时间段无效，要求 0 <= startMs < endMs。`);
    }
    if (patch.endMs > totalDurationMs) {
      throw new AgentError("INVALID_INPUT", `${label}结束时间（${patch.endMs}ms）超出成片总时长（${totalDurationMs}ms）。`);
    }
    if (options.fps !== undefined && frame(patch.endMs, options.fps) <= frame(patch.startMs, options.fps)) {
      throw new AgentError("INVALID_INPUT", `${label}时间区间（${patch.startMs}–${patch.endMs}ms）在 ${options.fps}fps 下不足 1 帧。`);
    }
    if (patch.opacity !== undefined && (!Number.isFinite(patch.opacity) || patch.opacity < 0 || patch.opacity > 1)) {
      throw new AgentError("INVALID_INPUT", `${label}透明度必须在 0 到 1 之间。`);
    }
    if (!Array.isArray(patch.keyframes) || patch.keyframes.length === 0 || patch.keyframes.length > MAX_PATCH_KEYFRAMES) {
      throw new AgentError("INVALID_INPUT", `${label}关键帧数量必须在 1 到 ${MAX_PATCH_KEYFRAMES} 之间。`);
    }
    let prevTime = -1;
    for (const [kfIdx, kf] of patch.keyframes.entries()) {
      if (!Number.isInteger(kf.timeMs) || kf.timeMs < patch.startMs || kf.timeMs > patch.endMs) {
        throw new AgentError("INVALID_INPUT", `${label}第 ${kfIdx + 1} 个关键帧时间超出贴片有效区间 [${patch.startMs}, ${patch.endMs}]ms。`);
      }
      if (kf.timeMs <= prevTime) {
        throw new AgentError("INVALID_INPUT", `${label}关键帧时间必须严格递增。`);
      }
      prevTime = kf.timeMs;
      const finite = [kf.x, kf.y, kf.width, kf.height].every(Number.isFinite);
      if (!finite || kf.x < 0 || kf.y < 0 || kf.width <= 0 || kf.height <= 0 || kf.x + kf.width > 1 + 1e-6 || kf.y + kf.height > 1 + 1e-6) {
        throw new AgentError("INVALID_INPUT", `${label}第 ${kfIdx + 1} 个关键帧归一化坐标越界（须满足 0<=x,y 且 x+width<=1, y+height<=1）。`);
      }
      if (Math.round(kf.width * canvasWidth) < MIN_PATCH_BOX_PX || Math.round(kf.height * canvasHeight) < MIN_PATCH_BOX_PX) {
        throw new AgentError("INVALID_INPUT", `${label}第 ${kfIdx + 1} 个关键帧像素尺寸过小（宽和高至少 ${MIN_PATCH_BOX_PX}px）。`);
      }
      if (kf.rotationDeg !== undefined && (!Number.isFinite(kf.rotationDeg) || kf.rotationDeg < -45 || kf.rotationDeg > 45)) {
        throw new AgentError("INVALID_INPUT", `${label}第 ${kfIdx + 1} 个关键帧旋转角必须在 -45 到 45 度之间。`);
      }
    }
    if (patch.kind === "blur_mask") {
      if (
        patch.text !== undefined
        || patch.textColor !== undefined
        || patch.backgroundColor !== undefined
        || patch.backgroundOpacity !== undefined
        || patch.backdropBlur !== undefined
        || patch.fontWeight !== undefined
        || patch.fontSize !== undefined
        || patch.outlineColor !== undefined
        || patch.outlineWidth !== undefined
        || patch.shadow !== undefined
        || patch.align !== undefined
        || patch.inputSlot !== undefined
        || patch.fitMode !== undefined
        || patch.sourceCrop !== undefined
        || patch.trackRegion !== undefined
      ) {
        throw new AgentError("INVALID_INPUT", `${label}为柔化遮罩（blur_mask），不接受文字或图片贴片专属字段。`);
      }
      if (patch.blurStrength !== undefined && (!Number.isFinite(patch.blurStrength) || patch.blurStrength < 1 || patch.blurStrength > 40)) {
        throw new AgentError("INVALID_INPUT", `${label}模糊强度必须在 1 到 40 之间。`);
      }
      if (patch.feather !== undefined && (!Number.isFinite(patch.feather) || patch.feather < 0 || patch.feather > 0.45)) {
        throw new AgentError("INVALID_INPUT", `${label}羽化比例必须在 0 到 0.45 之间。`);
      }
    } else if (patch.kind === "delogo_mask") {
      if (
        patch.blurStrength !== undefined
        || patch.feather !== undefined
        || patch.opacity !== undefined
        || patch.text !== undefined
        || patch.textColor !== undefined
        || patch.backgroundColor !== undefined
        || patch.backgroundOpacity !== undefined
        || patch.backdropBlur !== undefined
        || patch.fontWeight !== undefined
        || patch.fontSize !== undefined
        || patch.outlineColor !== undefined
        || patch.outlineWidth !== undefined
        || patch.shadow !== undefined
        || patch.align !== undefined
        || patch.inputSlot !== undefined
        || patch.fitMode !== undefined
        || patch.sourceCrop !== undefined
        || patch.trackRegion !== undefined
      ) {
        throw new AgentError("INVALID_INPUT", `${label}为无痕去水印遮罩（delogo_mask），不接受模糊、羽化、透明度、文字或图片贴片专属字段。`);
      }
      if (patch.keyframes.some((kf: NormalizedTrackKeyframe) => kf.rotationDeg !== undefined && Math.abs(kf.rotationDeg) > 1e-4)) {
        throw new AgentError("INVALID_INPUT", `${label}为无痕去水印遮罩（delogo_mask），不支持旋转角 rotationDeg。`);
      }
      if (canvasWidth < 8 || canvasHeight < 8) {
        throw new AgentError("INVALID_INPUT", `${label}所在画布尺寸过小（至少 8×8px），无法执行 delogo_mask 边缘插值。`);
      }
    } else if (patch.kind === "text_patch") {
      if (
        patch.blurStrength !== undefined
        || patch.inputSlot !== undefined
        || patch.fitMode !== undefined
        || patch.sourceCrop !== undefined
        || patch.trackRegion !== undefined
      ) {
        throw new AgentError("INVALID_INPUT", `${label}为文字贴片（text_patch），不接受 blurStrength、inputSlot、fitMode、sourceCrop 或 trackRegion（背景柔化请用 backdropBlur）。`);
      }
      if (typeof patch.text !== "string") {
        throw new AgentError("INVALID_INPUT", `${label}为文字贴片，必须提供 text。`);
      }
      const trimmed = patch.text.trim();
      if (!trimmed || patch.text.length > 80 || CONTROL_CHAR_RE.test(patch.text)) {
        throw new AgentError("INVALID_INPUT", `${label}文字必须为 1–80 字单行纯文本，不含控制字符。`);
      }
      if (patch.textColor !== undefined && !HEX_COLOR_RE.test(patch.textColor)) {
        throw new AgentError("INVALID_INPUT", `${label}文字颜色必须为 #RRGGBB 格式。`);
      }
      if (patch.backgroundColor !== undefined && !HEX_COLOR_RE.test(patch.backgroundColor)) {
        throw new AgentError("INVALID_INPUT", `${label}底色必须为 #RRGGBB 格式。`);
      }
      if (patch.backgroundOpacity !== undefined && (!Number.isFinite(patch.backgroundOpacity) || patch.backgroundOpacity < 0 || patch.backgroundOpacity > 1)) {
        throw new AgentError("INVALID_INPUT", `${label}底色透明度必须在 0 到 1 之间。`);
      }
      if (patch.fontSize !== undefined && (!Number.isInteger(patch.fontSize) || patch.fontSize < 12 || patch.fontSize > 120)) {
        throw new AgentError("INVALID_INPUT", `${label}字号必须为 12 到 120 之间的整数像素。`);
      }
      if (patch.outlineColor !== undefined && !HEX_COLOR_RE.test(patch.outlineColor)) {
        throw new AgentError("INVALID_INPUT", `${label}描边颜色必须为 #RRGGBB 格式。`);
      }
      if (patch.outlineWidth !== undefined && (!Number.isFinite(patch.outlineWidth) || patch.outlineWidth < 0 || patch.outlineWidth > 8)) {
        throw new AgentError("INVALID_INPUT", `${label}描边宽度必须在 0 到 8 之间。`);
      }
      if (patch.align !== undefined && !["left", "center", "right"].includes(patch.align)) {
        throw new AgentError("INVALID_INPUT", `${label}对齐方式仅支持 left、center 或 right。`);
      }
      if (patch.backdropBlur !== undefined && (!Number.isFinite(patch.backdropBlur) || patch.backdropBlur < 0 || patch.backdropBlur > 40)) {
        throw new AgentError("INVALID_INPUT", `${label}背景模糊强度必须在 0 到 40 之间。`);
      }
      if (patch.feather !== undefined && (!Number.isFinite(patch.feather) || patch.feather < 0 || patch.feather > 0.45)) {
        throw new AgentError("INVALID_INPUT", `${label}羽化比例必须在 0 到 0.45 之间。`);
      }
    } else if (patch.kind === "image_patch") {
      if (
        patch.blurStrength !== undefined
        || patch.text !== undefined
        || patch.textColor !== undefined
        || patch.backgroundColor !== undefined
        || patch.backgroundOpacity !== undefined
        || patch.fontWeight !== undefined
        || patch.fontSize !== undefined
        || patch.outlineColor !== undefined
        || patch.outlineWidth !== undefined
        || patch.shadow !== undefined
        || patch.align !== undefined
      ) {
        throw new AgentError("INVALID_INPUT", `${label}为图片贴片（image_patch），不接受文字或 blurStrength 专属字段（背景柔化请用 backdropBlur）。`);
      }
      if (!Number.isInteger(patch.inputSlot) || patch.inputSlot! < 0 || patch.inputSlot! > maxInputSlot) {
        throw new AgentError("INVALID_INPUT", `${label}为图片贴片，必须指定有效的图片输入槽位 inputSlot。`);
      }
      if (options.availableImageSlots && !options.availableImageSlots.has(patch.inputSlot!)) {
        throw new AgentError("INVALID_INPUT", `${label}引用的图片输入槽位 ${patch.inputSlot} 不存在或不是有效图片。`);
      }
      if (patch.backdropBlur !== undefined && (!Number.isFinite(patch.backdropBlur) || patch.backdropBlur < 0 || patch.backdropBlur > 40)) {
        throw new AgentError("INVALID_INPUT", `${label}背景模糊强度必须在 0 到 40 之间。`);
      }
      if (patch.feather !== undefined && (!Number.isFinite(patch.feather) || patch.feather < 0 || patch.feather > 0.45)) {
        throw new AgentError("INVALID_INPUT", `${label}羽化比例必须在 0 到 0.45 之间。`);
      }
      if (patch.sourceCrop !== undefined) {
        const sc: NormalizedCropBox = patch.sourceCrop;
        const ok = [sc.x, sc.y, sc.width, sc.height].every(Number.isFinite)
          && sc.x >= 0
          && sc.y >= 0
          && sc.width > 0
          && sc.height > 0
          && sc.x + sc.width <= 1 + 1e-6
          && sc.y + sc.height <= 1 + 1e-6;
        if (!ok) {
          throw new AgentError("INVALID_INPUT", `${label}源图裁切框 sourceCrop 归一化坐标越界（须满足 0<=x,y、width,height>0 且 x+width<=1, y+height<=1）。`);
        }
      }
      if (patch.trackRegion !== undefined && typeof patch.trackRegion !== "boolean") {
        throw new AgentError("INVALID_INPUT", `${label}局部跟踪开关 trackRegion 必须为布尔值。`);
      }
    } else {
      throw new AgentError("INVALID_INPUT", `${label}类型不受支持。`);
    }
  }
}

function interpolateKeyframe(keyframes: readonly NormalizedTrackKeyframe[], timeMs: number): NormalizedTrackKeyframe {
  const first = keyframes[0]!;
  const last = keyframes[keyframes.length - 1]!;
  if (timeMs <= first.timeMs) return { ...first, timeMs };
  if (timeMs >= last.timeMs) return { ...last, timeMs };
  for (let i = 1; i < keyframes.length; i++) {
    const a = keyframes[i - 1]!;
    const b = keyframes[i]!;
    if (timeMs <= b.timeMs) {
      const ratio = (timeMs - a.timeMs) / (b.timeMs - a.timeMs);
      const rotA = a.rotationDeg ?? 0;
      const rotB = b.rotationDeg ?? 0;
      const rotationDeg = rotA + (rotB - rotA) * ratio;
      return {
        timeMs,
        x: a.x + (b.x - a.x) * ratio,
        y: a.y + (b.y - a.y) * ratio,
        width: a.width + (b.width - a.width) * ratio,
        height: a.height + (b.height - a.height) * ratio,
        ...(Math.abs(rotationDeg) > 1e-4 ? { rotationDeg } : {}),
      };
    }
  }
  return { ...last, timeMs };
}

function sliceKeyframes(
  keyframes: readonly NormalizedTrackKeyframe[],
  sliceStartMs: number,
  sliceEndMs: number,
  outputOffsetMs: number,
): [NormalizedTrackKeyframe, ...NormalizedTrackKeyframe[]] {
  const first = keyframes[0]!;
  const last = keyframes[keyframes.length - 1]!;
  const result = keyframes.filter(kf => kf.timeMs >= sliceStartMs && kf.timeMs <= sliceEndMs);
  // 只为截断的线性区间插值。两侧沿用端值，无需补点挤掉原锚；每个插值必然对应至少一个被裁掉的点。
  if (first.timeMs < sliceStartMs && result[0]?.timeMs !== sliceStartMs) {
    result.unshift(interpolateKeyframe(keyframes, sliceStartMs));
  }
  if (last.timeMs > sliceEndMs && result.at(-1)?.timeMs !== sliceEndMs) {
    result.push(interpolateKeyframe(keyframes, sliceEndMs));
  }
  return result.map(kf => ({ ...kf, timeMs: outputOffsetMs + (kf.timeMs - sliceStartMs) })) as [NormalizedTrackKeyframe, ...NormalizedTrackKeyframe[]];
}

/** 在 recut 重剪时按保留区间与开头恢复偏移投影画面贴片，不丢弃仍落入保留段的有效贴片。 */
export function projectVisualPatchesOnRecut(
  patches: readonly MixedConcatVisualPatch[] | undefined,
  keepRanges: readonly EditRange[],
  headShiftMs = 0,
): MixedConcatVisualPatch[] | undefined {
  if (!patches?.length) return undefined;
  const projected: MixedConcatVisualPatch[] = [];
  // 相邻保留段之间没有删帧，拆开投影会在原画连续处凭空增加跟踪起点。
  const ranges: EditRange[] = [];
  for (const range of keepRanges) {
    const previous = ranges.at(-1);
    if (previous?.endMs === range.startMs) previous.endMs = range.endMs;
    else ranges.push({ ...range });
  }
  let cursor = headShiftMs;
  for (const range of ranges) {
    for (const patch of patches) {
      const start = Math.max(patch.startMs, range.startMs);
      const end = Math.min(patch.endMs, range.endMs);
      if (end <= start) continue;
      const outStart = cursor + (start - range.startMs);
      const outEnd = cursor + (end - range.startMs);
      projected.push({
        ...patch,
        startMs: outStart,
        endMs: outEnd,
        keyframes: sliceKeyframes(patch.keyframes, start, end, outStart),
      });
    }
    cursor += range.endMs - range.startMs;
  }
  if (!projected.length) return undefined;
  if (projected.length > MAX_VISUAL_PATCHES) {
    throw new AgentError("INVALID_INPUT", `重剪后投影产生的画面贴片数量（${projected.length}）超出上限 ${MAX_VISUAL_PATCHES}，请先精简贴片。`);
  }
  return projected;
}

/** 在 remix 缩短成片时长时裁剪画面贴片到 [0, maxDurationMs]，丢弃完全落出范围的贴片。 */
export function clampVisualPatchesToDuration(
  patches: readonly MixedConcatVisualPatch[] | undefined,
  maxDurationMs: number,
): MixedConcatVisualPatch[] | undefined {
  if (!patches?.length) return undefined;
  const kept: MixedConcatVisualPatch[] = [];
  for (const patch of patches) {
    if (patch.startMs >= maxDurationMs) continue;
    const endMs = Math.min(patch.endMs, maxDurationMs);
    if (endMs <= patch.startMs) continue;
    kept.push({
      ...patch,
      endMs,
      keyframes: sliceKeyframes(patch.keyframes, patch.startMs, endMs, patch.startMs),
    });
  }
  return kept.length ? kept : undefined;
}

/** 构造纯算术分段线性 FFmpeg 时间表达式（所有值均为已验证有限数字，零字符串注入）。 */
export function buildPiecewiseTrackExpr(points: readonly { timeSec: number; value: number }[]): string {
  if (points.length === 0) return "0";
  const firstVal = points[0]!.value;
  if (points.every(point => Math.abs(point.value - firstVal) <= 1e-5)) {
    return firstVal.toFixed(4);
  }
  let expr = points[points.length - 1]!.value.toFixed(4);
  for (let i = points.length - 2; i >= 0; i--) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const dt = b.timeSec - a.timeSec;
    const segExpr = dt <= 1e-6 || Math.abs(b.value - a.value) <= 1e-5
      ? a.value.toFixed(4)
      : `(${a.value.toFixed(4)}+(${(b.value - a.value).toFixed(4)})*(t-${a.timeSec.toFixed(4)})/${dt.toFixed(4)})`;
    expr = `if(lt(t,${b.timeSec.toFixed(4)}),${segExpr},${expr})`;
  }
  const t0 = points[0]!.timeSec;
  return `if(lt(t,${t0.toFixed(4)}),${firstVal.toFixed(4)},${expr})`;
}

// —— 纯 Node.js PNG 编码（零外部 Pillow 依赖，用于柔化遮罩与安全文字底板） ——

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const tag = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([tag, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(width: number, height: number, colorType: 0 | 6, rawRows: Buffer): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = deflateSync(rawRows, { level: 6 });
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", Buffer.alloc(0))]);
}

function smoothstep(u: number): number {
  const c = Math.max(0, Math.min(1, u));
  return c * c * (3 - 2 * c);
}

function featherAlpha(x: number, y: number, w: number, h: number, feather: number): number {
  if (feather <= 1e-4) return 1;
  // 按短边计算统一像素羽化带，避免宽条状字幕底板在左右边缘被过度拉宽羽化。
  const edgePx = Math.max(1, feather * Math.min(w, h));
  const dx = Math.min(x + 0.5, w - x - 0.5) / edgePx;
  const dy = Math.min(y + 0.5, h - y - 0.5) / edgePx;
  return smoothstep(dx) * smoothstep(dy);
}

/** 写入 8-bit 灰度柔化遮罩 PNG（白色区域代表被模糊/遮挡权重，外缘平滑过渡至 0）。 */
async function writeFeatheredMaskPng(
  filePath: string,
  feather: number,
  opacity: number,
  width = 128,
  height = 128,
): Promise<void> {
  const w = Math.max(2, Math.round(width));
  const h = Math.max(2, Math.round(height));
  const raw = Buffer.alloc(h * (w + 1));
  for (let y = 0; y < h; y++) {
    const rowOff = y * (w + 1);
    raw[rowOff] = 0; // filter None
    for (let x = 0; x < w; x++) {
      const a = featherAlpha(x, y, w, h, feather) * opacity;
      raw[rowOff + 1 + x] = Math.max(0, Math.min(255, Math.round(a * 255)));
    }
  }
  await writeFile(filePath, encodePng(w, h, 0, raw));
}

function parseHexRgb(hex: string): [number, number, number] {
  const v = Number.parseInt(hex.slice(1), 16);
  return [(v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff];
}

/** 写入安全文字贴片 RGBA 底板 PNG（无底色时完全透明，有底色时带平滑羽化边）。 */
async function writeTextPlatePng(
  filePath: string,
  width: number,
  height: number,
  options: { backgroundColor?: string; backgroundOpacity: number; feather: number },
): Promise<void> {
  const raw = Buffer.alloc(height * (width * 4 + 1));
  const hasBg = Boolean(options.backgroundColor && options.backgroundOpacity > 0);
  const [r, g, b] = hasBg ? parseHexRgb(options.backgroundColor!) : [0, 0, 0];
  for (let y = 0; y < height; y++) {
    const rowOff = y * (width * 4 + 1);
    raw[rowOff] = 0;
    if (!hasBg) continue;
    for (let x = 0; x < width; x++) {
      const px = rowOff + 1 + x * 4;
      const a = featherAlpha(x, y, width, height, options.feather) * options.backgroundOpacity;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = Math.max(0, Math.min(255, Math.round(a * 255)));
    }
  }
  await writeFile(filePath, encodePng(width, height, 6, raw));
}

function resolveSafeFont(weight: "regular" | "bold"): string {
  const candidates = weight === "regular" ? SAFE_REGULAR_FONTS : SAFE_BOLD_FONTS;
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new AgentError("CAPABILITY_UNAVAILABLE", "当前环境未找到可用的系统安全字体，无法渲染文字贴片。");
}

function escapeFfmpegOptionPath(filePath: string): string {
  return filePath.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'");
}

function estimateTextFontSize(text: string, boxW: number, boxH: number): number {
  let cols = 0;
  for (const ch of text) {
    cols += ch.codePointAt(0)! > 0x7f ? 1.05 : 0.62;
  }
  const padX = Math.max(4, Math.round(boxW * 0.1));
  const padY = Math.max(2, Math.round(boxH * 0.14));
  const availW = Math.max(8, boxW - padX * 2);
  const availH = Math.max(8, boxH - padY * 2);
  return Math.max(10, Math.min(Math.floor(availH * 0.8), Math.floor(availW / Math.max(1, cols))));
}

function evenCeil(value: number, minVal = 4): number {
  const n = Math.max(minVal, Math.ceil(value));
  return n % 2 === 0 ? n : n + 1;
}

/** 延时叠层只用本地帧数和 PTS 控制 [start,end)，FFmpeg 5 的双流 overlay 中 n 并非主轨帧号。 */
export function timedOverlayInput(startFrame: number, endFrame: number, fps: number): string {
  if (!Number.isSafeInteger(startFrame) || !Number.isSafeInteger(endFrame) || startFrame < 0 || endFrame <= startFrame) {
    throw new AgentError("INVALID_INPUT", "叠层帧区间无效。");
  }
  return `trim=end_frame=${endFrame - startFrame},settb=1/${fps},setpts=N+${startFrame},format=yuva420p`;
}

export interface PrecomputedTrackedImageOverlay {
  inputIndex: number;
  roiX: number;
  roiY: number;
  roiW: number;
  roiH: number;
}

export interface VisualPatchRenderContext {
  width: number;
  height: number;
  fps: number;
  totalDurationMs: number;
  totalFrames: number;
  attemptDir: string;
  /** 将生成的本地 PNG 登记为 FFmpeg 输入并返回对应 inputIndex。 */
  addImageInput: (filePath: string) => number;
  /** 按槽位解析已绑定的会话图片输入索引。 */
  imageSlotToInputIndex: (inputSlot: number) => number;
  /** 可选：已由本地跟踪器生成好的 trackRegion 逐帧局部羽化叠层（null 表示低置信度/全程遮挡保守跳过）。 */
  trackedImageOverlays?: ReadonlyMap<number, PrecomputedTrackedImageOverlay | null>;
}

/**
 * 准备贴片辅助素材并构建在 concat 之后、dataCards/subtitles 之前执行的 FFmpeg 滤镜链。
 * 所有用户文字严格走 textfile + expansion=none，禁止任何滤镜表达式注入。
 * 性能约束：局部 ROI 模糊、单帧静态贴片预转 yuva420p + eof_action=repeat（避免全长 loop 与重复 swscale），
 * 动态贴片仅在生效帧区间生成局部遮罩/缩放，保持与旧渲染画质帧级一致。
 */
/**
 * 将 delogo 框像素坐标严格内缩至 [2, canvasW - 2] × [2, canvasH - 2]：
 * FFmpeg vf_delogo 在 yuv420p 的亮度及 2×2 色度平面均需外圈 1 样本采样环，
 * 贴边坐标（如 x+w=1.0 的右下角水印）内缩 2px 可杜绝 "Logo area is outside of the frame" 致命退出。
 */
export function clampDelogoBoxPx(
  rawX: number,
  rawY: number,
  rawW: number,
  rawH: number,
  canvasW: number,
  canvasH: number,
): { dx: number; dy: number; dw: number; dh: number } {
  const x0 = Math.max(2, Math.min(canvasW - 6, Math.round(rawX)));
  const y0 = Math.max(2, Math.min(canvasH - 6, Math.round(rawY)));
  const x1 = Math.max(x0 + 4, Math.min(canvasW - 2, Math.round(rawX + rawW)));
  const y1 = Math.max(y0 + 4, Math.min(canvasH - 2, Math.round(rawY + rawH)));
  return { dx: x0, dy: y0, dw: x1 - x0, dh: y1 - y0 };
}

export async function buildVisualPatchOverlayFilters(
  baseLabel: string,
  patches: readonly MixedConcatVisualPatch[],
  outputLabel: string,
  ctx: VisualPatchRenderContext,
): Promise<string[]> {
  if (!patches.length) return [];
  const filters: string[] = [];
  // 主视频流保持 yuv420p（3.1MB/帧）而非整片强转 rgba（8.3MB/帧），显著降低长片贴片内存与带宽开销。
  let current = `${baseLabel}_vp_in`;
  filters.push(`[${baseLabel}]format=yuv420p[${current}]`);

  for (const [index, patch] of patches.entries()) {
    const startFrame = frame(patch.startMs, ctx.fps);
    const endFrame = frame(patch.endMs, ctx.fps);
    if (endFrame <= startFrame) {
      throw new AgentError("INVALID_INPUT", `画面贴片 #${index + 1}（${patch.startMs}–${patch.endMs}ms）在 ${ctx.fps}fps 下不足 1 帧。`);
    }
    const activeFrames = endFrame - startFrame;
    const activeDurSec = (activeFrames / ctx.fps).toFixed(4);
    const enableExpr = `between(n,${startFrame},${endFrame - 1})`;
    if (patch.kind === "image_patch" && patch.trackRegion) {
      const tracked = ctx.trackedImageOverlays?.get(index);
      if (tracked === undefined) throw new AgentError("INVALID_INPUT", `画面贴片 #${index + 1} 缺少跟踪结果。`);
      if (!tracked) continue;
      const { inputIndex, roiX, roiY, roiW, roiH } = tracked;
      const label = `vp_${index}`;
      const place = `overlay=x=${roiX}:y=${roiY}:eval=init:eof_action=pass`;
      const stream = `[${inputIndex}:v]${timedOverlayInput(startFrame, endFrame, ctx.fps)}`;
      if (patch.backdropBlur) {
        // 背景柔化必须随同一透明通道移动，不能在遮挡、跨镜或失锁时留下固定模糊块。
        filters.push(`${stream},split[${label}_trk][${label}_alpha]`);
        filters.push(`[${label}_alpha]alphaextract[${label}_mask]`);
        filters.push(`[${current}]split[${label}_base][${label}_src]`);
        filters.push(`[${label}_src]crop=${roiW}:${roiH}:${roiX}:${roiY},gblur=sigma=${patch.backdropBlur}:enable='${enableExpr}'[${label}_blur]`);
        filters.push(`[${label}_blur][${label}_mask]alphamerge=eof_action=pass[${label}_masked]`);
        filters.push(`[${label}_base][${label}_masked]${place}:enable='${enableExpr}'[${label}_bg]`);
        current = `${label}_bg`;
      } else {
        filters.push(`${stream}[${label}_trk]`);
      }
      filters.push(`[${current}][${label}_trk]${place}[${label}_afterimg]`);
      current = `${label}_afterimg`;
      continue;
    }

    const cxPoints = patch.keyframes.map(kf => ({ timeSec: kf.timeMs / 1000, value: (kf.x + kf.width / 2) * ctx.width }));
    const cyPoints = patch.keyframes.map(kf => ({ timeSec: kf.timeMs / 1000, value: (kf.y + kf.height / 2) * ctx.height }));
    const wPoints = patch.keyframes.map(kf => ({ timeSec: kf.timeMs / 1000, value: kf.width * ctx.width }));
    const hPoints = patch.keyframes.map(kf => ({ timeSec: kf.timeMs / 1000, value: kf.height * ctx.height }));
    const rotPoints = patch.keyframes.map(kf => ({ timeSec: kf.timeMs / 1000, value: ((kf.rotationDeg ?? 0) * Math.PI) / 180 }));

    const cxExpr = buildPiecewiseTrackExpr(cxPoints);
    const cyExpr = buildPiecewiseTrackExpr(cyPoints);
    const wExpr = buildPiecewiseTrackExpr(wPoints);
    const hExpr = buildPiecewiseTrackExpr(hPoints);
    const hasMotion = cxPoints.some(p => Math.abs(p.value - cxPoints[0]!.value) > 0.5)
      || cyPoints.some(p => Math.abs(p.value - cyPoints[0]!.value) > 0.5);
    const hasVariableSize = wPoints.some(p => Math.abs(p.value - wPoints[0]!.value) > 0.5)
      || hPoints.some(p => Math.abs(p.value - hPoints[0]!.value) > 0.5);
    const hasRotation = rotPoints.some(p => Math.abs(p.value) > 1e-4);
    const rotExpr = hasRotation ? buildPiecewiseTrackExpr(rotPoints) : "";
    const maxW = evenCeil(Math.max(...wPoints.map(p => p.value)), MIN_PATCH_BOX_PX);
    const maxH = evenCeil(Math.max(...hPoints.map(p => p.value)), MIN_PATCH_BOX_PX);
    const constW = evenCeil(wPoints[0]!.value, MIN_PATCH_BOX_PX);
    const constH = evenCeil(hPoints[0]!.value, MIN_PATCH_BOX_PX);

    if (patch.kind === "delogo_mask") {
      if (!hasMotion && !hasVariableSize) {
        const kf = patch.keyframes[0]!;
        const { dx, dy, dw, dh } = clampDelogoBoxPx(
          kf.x * ctx.width,
          kf.y * ctx.height,
          kf.width * ctx.width,
          kf.height * ctx.height,
          ctx.width,
          ctx.height,
        );
        const afterDelogo = `vp_${index}_delogo`;
        filters.push(`[${current}]delogo=x=${dx}:y=${dy}:w=${dw}:h=${dh}:enable='${enableExpr}'[${afterDelogo}]`);
        current = afterDelogo;
      } else {
        // 标准 FFmpeg vf_delogo 坐标参数为初始化常量，按时间区间最多切分 32 段非重叠阶梯框以全版本兼容。
        const stepCount = Math.max(1, Math.min(32, activeFrames));
        const segments: Array<{ f0: number; f1: number; dx: number; dy: number; dw: number; dh: number }> = [];
        for (let stepIdx = 0; stepIdx < stepCount; stepIdx++) {
          const f0 = startFrame + Math.floor((stepIdx * activeFrames) / stepCount);
          const f1 = stepIdx === stepCount - 1
            ? endFrame
            : startFrame + Math.floor(((stepIdx + 1) * activeFrames) / stepCount);
          if (f1 <= f0) continue;
          const midFrame = (f0 + f1 - 1) / 2;
          const midMs = Math.round((midFrame * 1000) / ctx.fps);
          const kf = interpolateKeyframe(patch.keyframes, midMs);
          const box = clampDelogoBoxPx(
            kf.x * ctx.width,
            kf.y * ctx.height,
            kf.width * ctx.width,
            kf.height * ctx.height,
            ctx.width,
            ctx.height,
          );
          const prev = segments.at(-1);
          if (prev && prev.dx === box.dx && prev.dy === box.dy && prev.dw === box.dw && prev.dh === box.dh && prev.f1 === f0) {
            prev.f1 = f1;
          } else {
            segments.push({ f0, f1, ...box });
          }
        }
        for (const [segIdx, seg] of segments.entries()) {
          const afterDelogo = `vp_${index}_delogo_${segIdx}`;
          filters.push(
            `[${current}]delogo=x=${seg.dx}:y=${seg.dy}:w=${seg.dw}:h=${seg.dh}:enable='between(n,${seg.f0},${seg.f1 - 1})'[${afterDelogo}]`,
          );
          current = afterDelogo;
        }
      }
      continue;
    }

    const patchOpacity = patch.opacity ?? 1;
    const blurSigma = patch.kind === "blur_mask"
      ? (patch.blurStrength ?? 14)
      : (patch.backdropBlur ?? 0);
    const feather = patch.feather ?? (patch.kind === "blur_mask" ? 0.18 : patch.kind === "text_patch" ? 0.14 : 0.12);

    // 1. 柔化遮罩（blur_mask 主体，或 text_patch / image_patch 可选的 backdropBlur 背景去字遮罩）。
    // 仅裁取含 3*sigma 边界缓冲的局部 ROI 执行 gblur 与遮罩合成，彻底消除全屏 1080p 模糊与非生效帧全长遮罩计算。
    if (blurSigma > 0) {
      const baseSplit = `vp_${index}_bbase`;
      const blurSrc = `vp_${index}_bsrc`;
      const blurred = `vp_${index}_blur`;
      const afterBlur = `vp_${index}_afterblur`;
      const maskOpacity = patch.kind === "blur_mask" ? patchOpacity : 1;
      // yuv420p 色度平面为 2x2 下采样，gblur 的 sigma 在色度平面等效 2 倍亮度半径，取 6*sigma 消除边缘截断误差且 ROI 仍远小于整帧。
      const blurPad = evenCeil(Math.ceil(blurSigma * 6), 4);

      if (!hasMotion && !hasVariableSize && !hasRotation) {
        // 静态无旋转遮罩：仅在局部 ROI 做 gblur；起点按 yuv420p 2px 对齐并与旧 overlay 保持相同 constW×constH 覆盖尺寸（避免下/右边缘多拓或收缩）。
        const rawX = Math.trunc(cxPoints[0]!.value - constW / 2);
        const rawY = Math.trunc(cyPoints[0]!.value - constH / 2);
        const alignedX = Math.floor(rawX / 2) * 2;
        const alignedY = Math.floor(rawY / 2) * 2;
        const bx0 = Math.max(0, Math.min(ctx.width - 2, alignedX));
        const by0 = Math.max(0, Math.min(ctx.height - 2, alignedY));
        const bx1 = Math.max(bx0 + 2, Math.min(ctx.width, alignedX + constW));
        const by1 = Math.max(by0 + 2, Math.min(ctx.height, alignedY + constH));
        const bw = bx1 - bx0;
        const bh = by1 - by0;
        const rx = Math.max(0, Math.floor((bx0 - blurPad) / 2) * 2);
        const ry = Math.max(0, Math.floor((by0 - blurPad) / 2) * 2);
        const rx2 = Math.min(ctx.width, evenCeil(bx1 + blurPad, 2));
        const ry2 = Math.min(ctx.height, evenCeil(by1 + blurPad, 2));
        const rw = Math.max(2, rx2 - rx);
        const rh = Math.max(2, ry2 - ry);
        const ox = bx0 - rx;
        const oy = by0 - ry;

        filters.push(`[${current}]split=2[${baseSplit}][${blurSrc}]`);
        filters.push(
          `[${blurSrc}]crop=${rw}:${rh}:${rx}:${ry},gblur=sigma=${blurSigma.toFixed(2)}:enable='${enableExpr}',crop=${bw}:${bh}:${ox}:${oy},format=yuv420p[${blurred}]`,
        );
        if (feather <= 1e-4 && maskOpacity >= 1 - 1e-4) {
          filters.push(
            `[${baseSplit}][${blurred}]overlay=x=${bx0}:y=${by0}:eval=init:shortest=1:enable='${enableExpr}'[${afterBlur}]`,
          );
        } else {
          const maskFile = path.join(ctx.attemptDir, `vpatch-mask-${index}.png`);
          await writeFeatheredMaskPng(maskFile, feather, maskOpacity, bw, bh);
          const maskIdx = ctx.addImageInput(maskFile);
          const amask = `vp_${index}_amask`;
          const bmasked = `vp_${index}_bmasked`;
          filters.push(`[${maskIdx}:v]trim=end_frame=1,format=gray[${amask}]`);
          filters.push(`[${blurred}][${amask}]alphamerge=eof_action=repeat:enable='${enableExpr}'[${bmasked}]`);
          filters.push(
            `[${baseSplit}][${bmasked}]overlay=x=${bx0}:y=${by0}:eval=init:shortest=1:enable='${enableExpr}'[${afterBlur}]`,
          );
        }
        current = afterBlur;
      } else {
        // 移动/缩放/旋转遮罩：只裁取全部关键帧包络的联合局部 ROI（含 3*sigma 边界），并仅在生效帧区间生成局部 gray 遮罩。
        let minBoxX = ctx.width;
        let minBoxY = ctx.height;
        let maxBoxX = 0;
        let maxBoxY = 0;
        for (let i = 0; i < cxPoints.length; i++) {
          const cx = cxPoints[i]!.value;
          const cy = cyPoints[i]!.value;
          const halfW = hasRotation ? Math.hypot(wPoints[i]!.value, hPoints[i]!.value) / 2 : wPoints[i]!.value / 2;
          const halfH = hasRotation ? Math.hypot(wPoints[i]!.value, hPoints[i]!.value) / 2 : hPoints[i]!.value / 2;
          minBoxX = Math.min(minBoxX, cx - halfW);
          minBoxY = Math.min(minBoxY, cy - halfH);
          maxBoxX = Math.max(maxBoxX, cx + halfW);
          maxBoxY = Math.max(maxBoxY, cy + halfH);
        }
        const rx = Math.max(0, Math.floor((minBoxX - blurPad) / 2) * 2);
        const ry = Math.max(0, Math.floor((minBoxY - blurPad) / 2) * 2);
        const rx2 = Math.min(ctx.width, evenCeil(maxBoxX + blurPad, 2));
        const ry2 = Math.min(ctx.height, evenCeil(maxBoxY + blurPad, 2));
        const rw = Math.max(4, rx2 - rx);
        const rh = Math.max(4, ry2 - ry);

        const localCxExpr = buildPiecewiseTrackExpr(cxPoints.map(p => ({ timeSec: p.timeSec, value: p.value - rx })));
        const localCyExpr = buildPiecewiseTrackExpr(cyPoints.map(p => ({ timeSec: p.timeSec, value: p.value - ry })));

        const maskFile = path.join(ctx.attemptDir, `vpatch-mask-${index}.png`);
        await writeFeatheredMaskPng(maskFile, feather, maskOpacity);
        const maskIdx = ctx.addImageInput(maskFile);

        const acanvas = `vp_${index}_acanvas`;
        const rmask = `vp_${index}_rmask`;
        const amask = `vp_${index}_amask`;
        const bmasked = `vp_${index}_bmasked`;

        const preLoopScale = !hasVariableSize ? `,scale=${constW}:${constH}` : "";
        const postLoopScale = hasVariableSize
          ? `,scale=w='max(4,trunc((${wExpr})/2)*2)':h='max(4,trunc((${hExpr})/2)*2)':eval=frame`
          : "";
        const rotateMask = hasRotation
          ? `,rotate=a='${rotExpr}':ow='hypot(iw,ih)':oh='hypot(iw,ih)':fillcolor=black@0`
          : "";

        filters.push(`[${current}]split=2[${baseSplit}][${blurSrc}]`);
        filters.push(`[${blurSrc}]crop=${rw}:${rh}:${rx}:${ry},gblur=sigma=${blurSigma.toFixed(2)}:enable='${enableExpr}',format=yuv420p[${blurred}]`);
        filters.push(`color=c=black:s=${rw}x${rh}:r=${ctx.fps}:d=${activeDurSec},settb=1/${ctx.fps},trim=end_frame=${activeFrames},setpts=N+${startFrame},format=gray[${acanvas}]`);
        filters.push(`[${maskIdx}:v]trim=end_frame=1,format=rgba${preLoopScale},loop=-1:1:0,settb=1/${ctx.fps},trim=end_frame=${activeFrames},setpts=N+${startFrame}${postLoopScale}${rotateMask}[${rmask}]`);
        filters.push(`[${acanvas}][${rmask}]overlay=x='(${localCxExpr})-overlay_w/2':y='(${localCyExpr})-overlay_h/2':shortest=1,format=gray[${amask}]`);
        filters.push(`[${blurred}][${amask}]alphamerge=eof_action=pass[${bmasked}]`);
        filters.push(`[${baseSplit}][${bmasked}]overlay=x=${rx}:y=${ry}:eval=init:eof_action=pass:enable='${enableExpr}'[${afterBlur}]`);
        current = afterBlur;
      }
    }

    // 2. 安全文字贴片或已绑定图片贴片。
    if (patch.kind === "text_patch") {
      const renderScale = maxH < 64 ? 2 : 1;
      const plateW = maxW * renderScale;
      const plateH = maxH * renderScale;
      const plateFile = path.join(ctx.attemptDir, `vpatch-plate-${index}.png`);
      const textFile = path.join(ctx.attemptDir, `vpatch-text-${index}.txt`);
      const bgOpacity = patch.backgroundColor ? (patch.backgroundOpacity ?? 0.85) : 0;
      await writeTextPlatePng(plateFile, plateW, plateH, {
        ...(patch.backgroundColor ? { backgroundColor: patch.backgroundColor } : {}),
        backgroundOpacity: bgOpacity,
        feather,
      });
      await writeFile(textFile, patch.text!.trim(), "utf8");
      const plateIdx = ctx.addImageInput(plateFile);
      const fontFile = resolveSafeFont(patch.fontWeight ?? "bold");
      if (patch.fontSize !== undefined && patch.fontSize > maxH) {
        throw new AgentError(
          "INVALID_INPUT",
          `画面贴片 #${index + 1} 指定字号（${patch.fontSize}px）超过贴片框像素高度（${maxH}px），请增大贴片框高度或减小字号。`,
        );
      }
      const fontSize = patch.fontSize !== undefined
        ? Math.round(patch.fontSize * renderScale)
        : estimateTextFontSize(patch.text!.trim(), plateW, plateH);
      const textColor = patch.textColor ?? "#FFFFFF";
      const padX = Math.max(4, Math.round(plateW * 0.05));
      const alignX = patch.align === "left"
        ? String(padX)
        : patch.align === "right"
          ? `w-text_w-${padX}`
          : "(w-text_w)/2";
      const outlineW = patch.outlineWidth ?? (patch.outlineColor ? 2 : 0);
      const outlineOpts = outlineW > 0
        ? `:borderw=${(outlineW * renderScale).toFixed(1)}:bordercolor=${patch.outlineColor ?? "#000000"}`
        : "";
      const shadowOpts = patch.shadow
        ? `:shadowx=${2 * renderScale}:shadowy=${2 * renderScale}:shadowcolor=black@0.65`
        : "";
      const opacityStage = patchOpacity < 1 ? `,colorchannelmixer=aa=${patchOpacity.toFixed(4)}` : "";
      const preLoopScale = !hasVariableSize && renderScale > 1 ? `,scale=${constW}:${constH}` : "";
      const tpatch = `vp_${index}_txt`;
      const afterText = `vp_${index}_aftertxt`;

      if (!hasVariableSize && !hasRotation) {
        // 固定尺寸无旋转文字贴片：单帧绘制并一次性预转 yuva420p，直接 eof_action=repeat 叠加（零全长 loop 与重复 swscale）。
        filters.push(
          `[${plateIdx}:v]trim=end_frame=1,format=rgba,drawtext=fontfile='${escapeFfmpegOptionPath(fontFile)}':textfile='${escapeFfmpegOptionPath(textFile)}':expansion=none:fontsize=${fontSize}:fontcolor=${textColor}${outlineOpts}${shadowOpts}:x=${alignX}:y=(h-text_h)/2${opacityStage}${preLoopScale},format=yuva420p[${tpatch}]`,
        );
        if (!hasMotion) {
          const xInt = Math.trunc(cxPoints[0]!.value - constW / 2);
          const yInt = Math.trunc(cyPoints[0]!.value - constH / 2);
          filters.push(
            `[${current}][${tpatch}]overlay=x=${xInt}:y=${yInt}:eval=init:eof_action=repeat:enable='${enableExpr}'[${afterText}]`,
          );
        } else {
          filters.push(
            `[${current}][${tpatch}]overlay=x='(${cxExpr})-overlay_w/2':y='(${cyExpr})-overlay_h/2':eof_action=repeat:enable='${enableExpr}'[${afterText}]`,
          );
        }
      } else {
        const postLoopScale = hasVariableSize
          ? `,scale=w='max(4,trunc((${wExpr})/2)*2)':h='max(4,trunc((${hExpr})/2)*2)':eval=frame`
          : "";
        const rotateStage = hasRotation
          ? `,rotate=a='${rotExpr}':ow='hypot(iw,ih)':oh='hypot(iw,ih)':fillcolor=black@0`
          : "";
        filters.push(
          `[${plateIdx}:v]trim=end_frame=1,format=rgba,drawtext=fontfile='${escapeFfmpegOptionPath(fontFile)}':textfile='${escapeFfmpegOptionPath(textFile)}':expansion=none:fontsize=${fontSize}:fontcolor=${textColor}${outlineOpts}${shadowOpts}:x=${alignX}:y=(h-text_h)/2${opacityStage}${preLoopScale},loop=-1:1:0,settb=1/${ctx.fps},trim=end_frame=${activeFrames},setpts=N+${startFrame}${postLoopScale}${rotateStage},format=yuva420p[${tpatch}]`,
        );
        filters.push(
          `[${current}][${tpatch}]overlay=x='(${cxExpr})-overlay_w/2':y='(${cyExpr})-overlay_h/2':eof_action=pass[${afterText}]`,
        );
      }
      current = afterText;
    } else if (patch.kind === "image_patch") {
      const imgIdx = ctx.imageSlotToInputIndex(patch.inputSlot!);
      const sourceCropStage = patch.sourceCrop
        ? `crop=w='max(2,round(iw*${patch.sourceCrop.width.toFixed(6)}))':h='max(2,round(ih*${patch.sourceCrop.height.toFixed(6)}))':x='min(iw-2,round(iw*${patch.sourceCrop.x.toFixed(6)}))':y='min(ih-2,round(ih*${patch.sourceCrop.y.toFixed(6)}))',`
        : "";
      const fitMode = patch.fitMode ?? "contain";
      const fitStage = fitMode === "cover"
        ? `scale=${maxW}:${maxH}:force_original_aspect_ratio=increase,crop=${maxW}:${maxH}`
        : fitMode === "stretch"
          ? `scale=${maxW}:${maxH}`
          : `scale=${maxW}:${maxH}:force_original_aspect_ratio=decrease,pad=${maxW}:${maxH}:(ow-iw)/2:(oh-ih)/2:color=black@0`;
      const opacityStage = patchOpacity < 1 ? `,colorchannelmixer=aa=${patchOpacity.toFixed(4)}` : "";
      const ipatch = `vp_${index}_img`;
      const afterImg = `vp_${index}_afterimg`;

      // 保持旧 image_patch 默认硬边行为不变；仅当调用方显式指定 feather > 0 时应用边缘羽化遮罩。
      const explicitImgFeather = patch.feather !== undefined && patch.feather > 1e-4 ? patch.feather : 0;
      let preparedImgLabel = `vp_${index}_imgraw`;
      if (explicitImgFeather > 0) {
        const maskFile = path.join(ctx.attemptDir, `vpatch-imgmask-${index}.png`);
        await writeFeatheredMaskPng(maskFile, explicitImgFeather, patchOpacity, maxW, maxH);
        const maskIdx = ctx.addImageInput(maskFile);
        const imask = `vp_${index}_imask`;
        filters.push(`[${imgIdx}:v]trim=end_frame=1,format=rgba,${sourceCropStage}${fitStage}[${preparedImgLabel}_rgb]`);
        filters.push(`[${maskIdx}:v]trim=end_frame=1,format=gray[${imask}]`);
        filters.push(`[${preparedImgLabel}_rgb][${imask}]alphamerge=eof_action=repeat[${preparedImgLabel}]`);
      } else {
        filters.push(`[${imgIdx}:v]trim=end_frame=1,format=rgba,${sourceCropStage}${fitStage}${opacityStage}[${preparedImgLabel}]`);
      }

      if (!hasVariableSize && !hasRotation) {
        filters.push(`[${preparedImgLabel}]format=yuva420p[${ipatch}]`);
        if (!hasMotion) {
          const xInt = Math.trunc(cxPoints[0]!.value - constW / 2);
          const yInt = Math.trunc(cyPoints[0]!.value - constH / 2);
          filters.push(
            `[${current}][${ipatch}]overlay=x=${xInt}:y=${yInt}:eval=init:eof_action=repeat:enable='${enableExpr}'[${afterImg}]`,
          );
        } else {
          filters.push(
            `[${current}][${ipatch}]overlay=x='(${cxExpr})-overlay_w/2':y='(${cyExpr})-overlay_h/2':eof_action=repeat:enable='${enableExpr}'[${afterImg}]`,
          );
        }
      } else {
        const scaleStage = hasVariableSize
          ? `,scale=w='max(4,trunc((${wExpr})/2)*2)':h='max(4,trunc((${hExpr})/2)*2)':eval=frame`
          : "";
        const rotateStage = hasRotation
          ? `,rotate=a='${rotExpr}':ow='hypot(iw,ih)':oh='hypot(iw,ih)':fillcolor=black@0`
          : "";
        filters.push(
          `[${preparedImgLabel}]loop=-1:1:0,settb=1/${ctx.fps},trim=end_frame=${activeFrames},setpts=N+${startFrame}${scaleStage}${rotateStage},format=yuva420p[${ipatch}]`,
        );
        filters.push(
          `[${current}][${ipatch}]overlay=x='(${cxExpr})-overlay_w/2':y='(${cyExpr})-overlay_h/2':eof_action=pass[${afterImg}]`,
        );
      }
      current = afterImg;
    }
  }

  filters.push(`[${current}]format=yuv420p[${outputLabel}]`);
  return filters;
}

// —— 可选仅替换区间同源字幕窗口工具（绝不跨源自动按时长配字幕） ——

/** 校验字幕窗口列表：有序、互不重叠、落在 [0, totalDurationMs] 内且每窗至少占 1 个输出帧。 */
export function validateSubtitleWindows(
  windows: readonly EditRange[],
  totalDurationMs: number,
  fps?: number,
): void {
  if (!Array.isArray(windows) || windows.length === 0 || windows.length > MAX_SUBTITLE_WINDOWS) {
    throw new AgentError("INVALID_INPUT", `字幕窗口数量必须在 1 到 ${MAX_SUBTITLE_WINDOWS} 个之间。`);
  }
  let prevEnd = -1;
  for (const [idx, w] of windows.entries()) {
    if (!Number.isInteger(w.startMs) || !Number.isInteger(w.endMs) || w.startMs < 0 || w.endMs <= w.startMs) {
      throw new AgentError("INVALID_INPUT", `第 ${idx + 1} 个字幕窗口区间无效。`);
    }
    if (w.endMs > totalDurationMs) {
      throw new AgentError("INVALID_INPUT", `第 ${idx + 1} 个字幕窗口（${w.startMs}–${w.endMs}ms）超出成片总时长（${totalDurationMs}ms）。`);
    }
    if (w.startMs < prevEnd) {
      throw new AgentError("INVALID_INPUT", "字幕窗口必须按时间递增且互不重叠。");
    }
    if (fps !== undefined && frame(w.endMs, fps) <= frame(w.startMs, fps)) {
      throw new AgentError("INVALID_INPUT", `第 ${idx + 1} 个字幕窗口在 ${fps}fps 下不足 1 帧。`);
    }
    prevEnd = w.endMs;
  }
}

/** 仅保留并裁齐落在指定窗口内的同源字幕句，未在窗口内的未换画区间一律不叠字。 */
export function clipCuesToWindows(
  cues: readonly SubtitleCue[],
  windows: readonly EditRange[],
): SubtitleCue[] {
  const clipped: SubtitleCue[] = [];
  for (const w of windows) {
    for (const cue of cues) {
      const startMs = Math.max(cue.startMs, w.startMs);
      const endMs = Math.min(cue.endMs, w.endMs);
      if (endMs <= startMs) continue;
      clipped.push({
        id: clipped.some(existing => existing.id === cue.id) ? `${cue.id}-w${w.startMs}` : cue.id,
        startMs,
        endMs,
        text: cue.text,
      });
    }
  }
  if (!clipped.length) {
    throw new AgentError("INVALID_INPUT", "指定的字幕窗口内没有对应的同源字幕句，未生成叠字。");
  }
  return clipped;
}

/** 构造 cutClock 精确帧序号门控表达式（用于 burn_in 窗口烧录，杜绝 ASS 厘秒取整越界错帧）。 */
export function buildFrameWindowEnableExpr(windows: readonly EditRange[], fps: number): string {
  return windows
    .map(w => {
      const s = frame(w.startMs, fps);
      const e = frame(w.endMs, fps);
      if (e <= s) throw new AgentError("INVALID_INPUT", `字幕窗口（${w.startMs}–${w.endMs}ms）在 ${fps}fps 下不足 1 帧。`);
      return `between(n,${s},${e - 1})`;
    })
    .join("+");
}

/** 重剪时按保留区间投影字幕窗口。 */
export function projectSubtitleWindowsOnRecut(
  windows: readonly EditRange[] | undefined,
  keepRanges: readonly EditRange[],
  headShiftMs = 0,
): [EditRange, ...EditRange[]] | undefined {
  if (!windows?.length) return undefined;
  const projected: EditRange[] = [];
  let cursor = headShiftMs;
  for (const range of keepRanges) {
    for (const w of windows) {
      const start = Math.max(w.startMs, range.startMs);
      const end = Math.min(w.endMs, range.endMs);
      if (end <= start) continue;
      projected.push({ startMs: cursor + (start - range.startMs), endMs: cursor + (end - range.startMs) });
    }
    cursor += range.endMs - range.startMs;
  }
  if (!projected.length) return undefined;
  if (projected.length > MAX_SUBTITLE_WINDOWS) {
    throw new AgentError("INVALID_INPUT", `重剪后投影产生的字幕窗口数量超出上限 ${MAX_SUBTITLE_WINDOWS}。`);
  }
  return projected as [EditRange, ...EditRange[]];
}

/** 缩短成片时长时裁剪字幕窗口。 */
export function clampSubtitleWindowsToDuration(
  windows: readonly EditRange[] | undefined,
  maxDurationMs: number,
): [EditRange, ...EditRange[]] | undefined {
  if (!windows?.length) return undefined;
  const kept: EditRange[] = [];
  for (const w of windows) {
    if (w.startMs >= maxDurationMs) continue;
    const endMs = Math.min(w.endMs, maxDurationMs);
    if (endMs <= w.startMs) continue;
    kept.push({ startMs: w.startMs, endMs });
  }
  return kept.length ? (kept as [EditRange, ...EditRange[]]) : undefined;
}
