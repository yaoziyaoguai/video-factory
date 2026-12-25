import type { MixedConcatVisualPatch } from "../../../shared/agent/generated/contracts.js";
import { cutClock, frame } from "../cut-clock.js";
import type { FinishingQcReceipt } from "../finishing-qc.js";
import { parseLipSyncConfig } from "../lip-contract.js";
import type { LipSyncOverlayResult } from "../lip-sync.js";
import type { PreparedTrackedOverlay } from "../region-tracker.js";
import { compareWitness, decodePlanes, discardWitness, witnessGrid, type Decoder, type FrameSamples, type WitnessInput } from "./effect-witness.js";

export { attachEffectWitness } from "./effect-witness.js";

type Range = [start: number, end: number];
interface Effect {
  kind: "lip" | "patch";
  index: number;
  requested: Range;
  generated: Range[];
  composited: Range[];
  decoded: Range[];
  fallback: Range[];
  unverified: Range[];
}

export interface EffectVerification {
  totalFrames: number;
  checkedFrames: number;
  unexpected: Range[];
  effects: Effect[];
  semantic: "unverified";
}

interface Input extends WitnessInput, Decoder {
  file: string;
  detail: string;
  lipOverlays: readonly LipSyncOverlayResult[];
  trackedOverlays: ReadonlyMap<number, PreparedTrackedOverlay | null>;
}

interface Box { x: number; y: number; width: number; height: number }
interface Region {
  left: number;
  top: number;
  right: number;
  bottom: number;
  // 预生成叠层按采样位置交错保存 alpha 与亮度。内联贴片没有独立叠层文件。
  pixels?: Buffer;
}

interface Target {
  effect: Effect;
  overlay?: LipSyncOverlayResult | PreparedTrackedOverlay;
  patch?: MixedConcatVisualPatch;
  regions?: (Region | null)[];
}

function add(ranges: Range[], n: number) {
  const last = ranges.at(-1);
  if (last && last[1] === n) last[1]++;
  else ranges.push([n, n + 1]);
}

function isNaturalRestFrame(
  o: LipSyncOverlayResult | PreparedTrackedOverlay | undefined,
  frameOffset: number,
): boolean {
  if (!o || !("persistedAudit" in o) || frameOffset < 0) return false;
  const ranges = o.persistedAudit.naturalRestRanges;
  if (!ranges?.length) return false;
  return ranges.some(([s, e]) => frameOffset >= s && frameOffset < e);
}

function effect(kind: Effect["kind"], index: number, requested: Range): Effect {
  return { kind, index, requested, generated: [], composited: [], decoded: [], fallback: [], unverified: [] };
}

export function requestedEffects(parameters: Input["parameters"]): Effect[] {
  const { fps } = parameters;
  const result: Effect[] = [];
  const config = parseLipSyncConfig(parameters.lipSync);
  if (config) {
    for (const [index, entry] of cutClock(parameters.segments, fps).entries()) {
      if (config.segmentIndices && !config.segmentIndices.includes(index)) continue;
      const start = frame(entry.start, fps);
      result.push(effect("lip", index, [start, start + entry.frames]));
    }
  }
  for (const [index, patch] of (parameters.visualPatches ?? []).entries()) {
    result.push(effect("patch", index, [frame(patch.startMs, fps), frame(patch.endMs, fps)]));
  }
  return result;
}

function targets(input: Input, receipt: FinishingQcReceipt): Target[] {
  const { parameters, trackedOverlays, lipOverlays } = input;
  return requestedEffects(parameters).map(item => {
    const { index, requested: [start, end] } = item;
    const target: Target = { effect: item };
    if (item.kind === "lip") {
      const audit = receipt.lipSync?.segments.find(s => s.segmentIndex === index);
      const overlay = lipOverlays.find(s => s.segmentIndex === index);
      if (audit?.status === "skipped" || audit?.status === "fallback_original") {
        item.fallback.push(item.requested);
      } else if (receipt.lipSync?.authorized && receipt.lipSync.identityConstraint !== "unverified_blocked"
        && overlay && audit && overlay.startFrame >= start && overlay.endFrame <= end
        && overlay.startFrame === frame(audit.startMs, parameters.fps) && overlay.endFrame === frame(audit.endMs, parameters.fps)) {
        target.overlay = overlay;
      }
    } else {
      target.patch = parameters.visualPatches![index]!;
      if (target.patch.trackRegion) {
        const overlay = trackedOverlays.get(index);
        if (overlay === null) item.fallback.push(item.requested);
        else if (overlay) target.overlay = overlay;
      }
    }
    return target;
  });
}

function validRange(r: Range, [start, end]: Range) {
  return Array.isArray(r) && r.length === 2 && r.every(Number.isSafeInteger)
    && r[0] >= start && r[1] <= end && r[0] < r[1];
}

export function validEffectVerification(v: EffectVerification, count: number | null | undefined): boolean {
  if (!v || v.semantic !== "unverified" || !Number.isSafeInteger(v.totalFrames) || v.totalFrames <= 0
    || v.totalFrames !== count || (v.checkedFrames !== 0 && v.checkedFrames !== count)) return false;
  const full: Range = [0, v.totalFrames];
  return Array.isArray(v.unexpected) && v.unexpected.every(r => validRange(r, full))
    && Array.isArray(v.effects) && v.effects.every(e => e && (e.kind === "lip" || e.kind === "patch")
      && Number.isSafeInteger(e.index) && e.index >= 0 && validRange(e.requested, full)
      && [e.generated, e.composited, e.decoded, e.fallback, e.unverified].every(ranges =>
        Array.isArray(ranges) && ranges.every((r, i) => validRange(r, e.requested) && (!i || ranges[i - 1]![1] <= r[0]))));
}

export function verifiedCoverage(v: EffectVerification | undefined, expected: Pick<Effect, "index" | "kind" | "requested">) {
  if (!v || v.checkedFrames !== v.totalFrames || v.unexpected.length) return false;
  const matches = v.effects.filter(e => e.kind === expected.kind && e.index === expected.index);
  const e = matches[0];
  const [start, end] = expected.requested;
  return matches.length === 1 && e !== undefined && !e.unverified.length && !e.fallback.length
    && e.requested[0] === start && e.requested[1] === end
    && [e.generated, e.composited, e.decoded].every(r => r.length === 1 && r[0]![0] === start && r[0]![1] === end);
}

// 与主滤镜共用 YUVA420P 的坐标和亮度空间，仅读取本层文件，保留透明孔洞。
async function measureOverlay(input: Input, target: Target, budget: { remaining: number }) {
  const o = target.overlay;
  if (!o?.overlayFile) return;
  const [start, end] = "startFrame" in o ? [o.startFrame, o.endFrame] : target.effect.requested;
  const { step, center, at } = witnessGrid(input);
  const { roiX, roiY, roiW, roiH } = o;
  if (![roiX, roiY, roiW, roiH].every(n => Number.isSafeInteger(n) && n >= 0 && n % 2 === 0)
    || !roiW || !roiH || roiX + roiW > input.parameters.width || roiY + roiH > input.parameters.height) {
    throw new Error("叠层坐标或尺寸无效");
  }
  const regions: (Region | null)[] = [];
  const area = roiW * roiH;
  const filter = "format=yuva420p,extractplanes=y+a[y][a];[y][a]vstack";
  let bytes = 0;
  await decodePlanes(input, o.overlayFile, filter, area * 2, end - start, (plane, i) => {
    let left = Infinity, top = Infinity, right = 0, bottom = 0;
    let opaque = true;
    for (let y = at(roiY); y < at(roiY + roiH); y++) {
      const row = (y * step + center - roiY) * roiW;
      for (let x = at(roiX); x < at(roiX + roiW); x++) {
        const alpha = plane[area + row + x * step + center - roiX]!;
        if (alpha < 255) opaque = false;
        if (!alpha) continue;
        left = Math.min(left, x);
        right = Math.max(right, x + 1);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y + 1);
      }
    }
    if (opaque) throw new Error("缺少透明背景");
    const visible = right > left;
    if ("trackResult" in o) {
      const state = o.trackResult.frames[i];
      if (!state || state.timelineFrame !== start + i || state.frameOffset !== i) throw new Error("跟踪时钟错位");
      const anchor = target.patch!.keyframes[0]!;
      const anchorFrame = Math.max(start, Math.min(end - 1, frame(anchor.timeMs, input.parameters.fps)));
      if (state.timelineFrame === anchorFrame && (Math.abs(state.cx / input.parameters.width - anchor.x - anchor.width / 2) > anchor.width / 2
        || Math.abs(state.cy / input.parameters.height - anchor.y - anchor.height / 2) > anchor.height / 2)) {
        throw new Error("跟踪位置偏离原始锚点");
      }
      if (state.status !== "tracked" || !(state.weight > 0)) {
        if (visible) throw new Error("失锁帧仍有叠层");
      } else if (visible && (state.cx < left * step || state.cx >= right * step
        || state.cy < top * step || state.cy >= bottom * step)) throw new Error("叠层偏离跟踪位置");
    }
    if (!visible) {
      regions.push(null);
      return;
    }
    const size = (right - left) * (bottom - top) * 2;
    bytes += size;
    if (bytes > budget.remaining) throw new Error("叠层采样超出内存预算");
    const pixels = Buffer.allocUnsafe(size);
    let pos = 0;
    for (let y = top; y < bottom; y++) {
      const row = (y * step + center - roiY) * roiW;
      for (let x = left; x < right; x++) {
        const p = row + x * step + center - roiX;
        pixels[pos++] = plane[area + p]!;
        pixels[pos++] = plane[p]!;
      }
    }
    regions.push({ left, top, right, bottom, pixels });
  });
  budget.remaining -= bytes;
  // 只有保护计数与非自然静息的真实透明帧一致时才定位局部回退。其余无信号帧保留待核。
  const nonRestNulls = regions.filter((r, i) => !r && !isNaturalRestFrame(o, i)).length;
  const protectedLip = "persistedAudit" in o && o.persistedAudit.status === "partial_fallback"
    && o.persistedAudit.protectedFrames === nonRestNulls;
  target.regions = regions;
  for (const [i, region] of regions.entries()) {
    if (region || isNaturalRestFrame(o, i)) add(target.effect.generated, start + i);
    else if (protectedLip || ("trackResult" in o && o.trackResult.frames[i]!.status !== "tracked")) add(target.effect.fallback, start + i);
  }
}

// 非跟踪贴片按冻结关键帧在成片时钟插值，取旋转后的外接框。
function patchBox(patch: MixedConcatVisualPatch, n: number, { width, height, fps }: Input["parameters"]): Box {
  const ms = n * 1000 / fps;
  const keys = patch.keyframes;
  const i = keys.findIndex(k => k.timeMs >= ms);
  const b = i < 0 ? keys.at(-1)! : keys[i]!;
  const a = i <= 0 ? b : keys[i - 1]!;
  const t = a === b ? 0 : (ms - a.timeMs) / (b.timeMs - a.timeMs);
  const lerp = (v: number, w: number) => v + t * (w - v);
  const w = width * lerp(a.width, b.width), h = height * lerp(a.height, b.height);
  const angle = lerp(a.rotationDeg ?? 0, b.rotationDeg ?? 0) * Math.PI / 180;
  const c = Math.abs(Math.cos(angle)), s = Math.abs(Math.sin(angle));
  const rw = c * w + s * h, rh = s * w + c * h;
  return { x: width * lerp(a.x, b.x) + (w - rw) / 2, y: height * lerp(a.y, b.y) + (h - rh) / 2, width: rw, height: rh };
}

function inspectFrame(samples: FrameSamples, n: number, input: Input, layers: Target[], mask: Uint8Array) {
  const { width, height, before, after, encodedInput, decoded } = samples;
  const { at } = witnessGrid(input);
  mask.fill(0);
  const regions: Array<{ effect: Effect; naturalRest: boolean } & Region> = [];
  const naturalRestTransparentEffects: Effect[] = [];
  for (const target of layers) {
    const { effect, patch, overlay } = target;
    const [start, end] = effect.requested;
    if (n < start || n >= end) continue;
    const offset = overlay && "startFrame" in overlay ? overlay.startFrame : start;
    const frameOffset = n - offset;
    const naturalRest = Boolean(effect.kind === "lip" && overlay && isNaturalRestFrame(overlay, frameOffset));
    let region = target.regions?.[frameOffset];
    if (patch && !patch.trackRegion) {
      const box = patchBox(patch, n, input.parameters);
      region = {
        left: Math.max(0, at(box.x - 2)), top: Math.max(0, at(box.y - 2)),
        right: Math.min(width, at(box.x + box.width + 2)), bottom: Math.min(height, at(box.y + box.height + 2)),
      };
    }
    if (!region) {
      if (naturalRest && target.regions && frameOffset >= 0 && frameOffset < target.regions.length) {
        naturalRestTransparentEffects.push(effect);
      }
      continue;
    }
    const { left, top, right, bottom, pixels } = region;
    let i = 0;
    for (let y = top; y < bottom; y++) {
      for (let x = left; x < right; x++, i += 2) {
        if (!pixels || pixels[i]) mask[y * width + x]!++;
      }
    }
    regions.push({ effect, naturalRest, ...region });
  }
  // 严格保留口外像素零污染红线：任一口外篡改或解码异常直接判帧异常，绝不放行自然静息帧或普通帧。
  let stray = 0;
  for (let p = 0; p < mask.length; p++) {
    if (mask[p]) continue;
    if (before[p] !== after[p] || (Math.abs(decoded[p]! - encodedInput[p]!) > 32 && ++stray >= 4)) return false;
  }
  for (const effect of naturalRestTransparentEffects) {
    add(effect.composited, n);
    add(effect.decoded, n);
  }
  for (const { effect, naturalRest, pixels, left, top, right, bottom } of regions) {
    let expected = 0, changed = 0, retained = 0;
    let restTotal = 0, restComposited = 0, restDecoded = 0, restExpectedMatch = 0;
    let i = 0;
    for (let y = top; y < bottom; y++) {
      for (let x = left; x < right; x++, i += 2) {
        const p = y * width + x;
        // 排除重叠区，也要排除只有其他效果覆盖的本层透明区。
        if (mask[p] !== 1 || (pixels && !pixels[i])) continue;
        const base = before[p]!;
        const predicted = pixels ? base + pixels[i]! / 255 * (pixels[i + 1]! - base) : after[p]!;
        const strongExpected = Math.abs(predicted - base) >= 6;
        if (naturalRest && pixels) {
          restTotal++;
          if (Math.abs(after[p]! - predicted) <= 2) {
            restComposited++;
            if (strongExpected) restExpectedMatch++;
            if (encodedInput[p] === after[p] && Math.abs(decoded[p]! - after[p]!) <= 12) {
              restDecoded++;
            }
          }
        }
        if (!strongExpected) continue;
        expected++;
        // 允许 YUV 整数混合取整，不将位置恰好相同的其他变化当成当前效果。
        const delta = Math.abs(after[p]! - base);
        if (delta < 6 || Math.abs(after[p]! - predicted) > 2) continue;
        changed++;
        if (Math.abs(decoded[p]! - after[p]!) < delta / 2 && encodedInput[p] === after[p]) retained++;
      }
    }
    if (changed >= 4 && changed >= expected * 0.8) {
      if (!pixels) add(effect.generated, n);
      add(effect.composited, n);
      if (retained >= 4 && retained >= expected * 0.8) add(effect.decoded, n);
      continue;
    }
    // 静音回归余弦斜坡过渡帧（0 < fw < 1）：原片与闭唇供体高度一致致 expected < 4 或 changed < 4 时，
    // 按预测值与编码容差逐点核验，且仍保证有显著预期差异的像素确实完成合成。
    if (
      naturalRest
      && pixels
      && (expected < 4 || changed < 4)
      && restTotal > 0
      && (expected === 0 || restExpectedMatch >= expected * 0.8)
      && restComposited >= restTotal * 0.9
    ) {
      add(effect.composited, n);
      if (restDecoded >= restTotal * 0.9) add(effect.decoded, n);
    }
  }
  return true;
}

function missing(item: Effect) {
  const ranges = [...item.decoded, ...item.fallback].sort((a, b) => a[0] - b[0]);
  let [at, end] = item.requested;
  for (const [start, stop] of ranges) {
    if (start > at) item.unverified.push([at, start]);
    at = stop;
  }
  if (at < end) item.unverified.push([at, end]);
}

export async function verifyRenderedEffects(input: Input): Promise<string> {
  const receipt: FinishingQcReceipt = JSON.parse(input.detail);
  const layers = targets(input, receipt);
  if (!layers.length && !input.lipOverlays.length && !input.trackedOverlays.size) return input.detail;
  const result: EffectVerification = {
    totalFrames: input.totalFrames, checkedFrames: 0, effects: layers.map(t => t.effect), unexpected: [], semantic: "unverified",
  };
  const warnings = new Set(receipt.warnings);
  const budget = { remaining: 32 * 1024 ** 2 };
  try {
    for (const target of layers) {
      if (input.signal?.aborted) return input.detail;
      try {
        await measureOverlay(input, target, budget);
      } catch {
        warnings.add("部分口型或跟踪叠层缺少可信透明度、位置或帧序列，相关时段待核。");
      }
    }
    let mask: Uint8Array | undefined;
    await compareWitness(input, (samples, n) => {
      mask ??= new Uint8Array(samples.before.length);
      if (!inspectFrame(samples, n, input, layers, mask)) add(result.unexpected, n);
    });
    result.checkedFrames = input.totalFrames;
  } catch {
    if (input.signal?.aborted) return input.detail;
    for (const target of layers) {
      target.effect.decoded = [];
      target.effect.composited = [];
      if (!target.overlay) target.effect.generated = [];
    }
    result.unexpected = [];
    warnings.add("合成旁路或成片解码证据不完整，效果覆盖与边界待核。");
  } finally {
    try {
      await discardWitness(input);
    } catch {
      process.emitWarning("本地效果核验临时采样清理失败。");
    }
  }
  if (result.unexpected.length) warnings.add("检测到效果时段或目标区域外的画面变化，成片待核。");
  for (const item of result.effects) missing(item);
  if (result.effects.some(e => e.unverified.length || e.fallback.length)) {
    warnings.add("部分口型或贴片帧已回退或缺少持续合成证据，详见效果核验区间。");
  }
  // 交错失锁可能使区间数量随帧数增长。旁路收据有 512 KiB 上限，超出时保留请求并降为待核。
  if (Buffer.byteLength(JSON.stringify(result)) > 256 * 1024) {
    result.checkedFrames = 0;
    result.unexpected = [];
    result.effects = requestedEffects(input.parameters);
    for (const item of result.effects) missing(item);
    warnings.add("效果证据区间过多，无法完整写入旁路收据，保留请求范围待核。");
  }
  receipt.effectVerification = result;
  receipt.warnings = [...warnings];
  return JSON.stringify(receipt);
}
