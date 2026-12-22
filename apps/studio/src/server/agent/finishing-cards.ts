import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import type { MixedConcatDataCards, RenderFrameRate, TimedDataCard } from "../../shared/agent/generated/contracts.js";
import { AgentError } from "./errors.js";
import type { SubtitleSafeBox } from "./subtitle-track.js";

const runExecFile = promisify(execFile);

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PlacedDataCard {
  card: TimedDataCard;
  rect: Rect;
  resolvedPlacement: Exclude<NonNullable<TimedDataCard["placement"]>, "auto">;
}

export interface DataCardValidationOptions {
  durationMs: number;
  fps?: RenderFrameRate;
}

export function rectsOverlap(a: Rect, b: Rect, paddingPx = 0): boolean {
  return (
    a.x - paddingPx < b.x + b.width
    && a.x + a.width + paddingPx > b.x
    && a.y - paddingPx < b.y + b.height
    && a.y + a.height + paddingPx > b.y
  );
}

/** 校验时间段数据字卡的编号、文案与时间边界；可在受理或编译剪辑意图时先行执行。 */
export function validateDataCardsTiming(
  cards: readonly TimedDataCard[],
  options: DataCardValidationOptions,
): void {
  const { durationMs, fps } = options;
  const minSpanMs = fps ? Math.max(1, Math.ceil(1000 / fps)) : 1;
  const seen = new Set<string>();
  for (const card of cards) {
    if (seen.has(card.id)) {
      throw new AgentError("INVALID_INPUT", `数据字卡编号「${card.id}」重复，请保持每张字卡编号唯一。`);
    }
    seen.add(card.id);
    if (!card.label.trim() || !card.value.trim()) {
      throw new AgentError("INVALID_INPUT", `数据字卡「${card.id}」的标题与数值不能为空。`);
    }
    if (card.unit !== undefined && !card.unit.trim()) {
      throw new AgentError("INVALID_INPUT", `数据字卡「${card.id}」的单位不能是空白字符。`);
    }
    const rangeText = `（${card.startMs}–${card.endMs} ms）`;
    if (!Number.isFinite(card.startMs) || !Number.isFinite(card.endMs)) {
      throw new AgentError("INVALID_INPUT", `数据字卡「${card.id}」${rangeText}时间区间无效，起止时间必须是有效数字。`);
    }
    if (card.startMs < 0 || card.endMs < 0) {
      throw new AgentError("INVALID_INPUT", `数据字卡「${card.id}」${rangeText}起止时间不能小于 0 ms。`);
    }
    if (card.endMs < card.startMs) {
      throw new AgentError(
        "INVALID_INPUT",
        `数据字卡「${card.id}」${rangeText}时间区间逆序，结束时间必须大于开始时间。`,
      );
    }
    if (card.endMs === card.startMs) {
      throw new AgentError(
        "INVALID_INPUT",
        `数据字卡「${card.id}」${rangeText}展示时长为 0 ms（起止时间相同），结束时间必须大于开始时间。`,
      );
    }
    if (card.startMs >= durationMs || card.endMs > durationMs) {
      throw new AgentError(
        "INVALID_INPUT",
        `数据字卡「${card.id}」${rangeText}超出成片总时长 ${durationMs} ms。`,
      );
    }
    const spanMs = card.endMs - card.startMs;
    if (spanMs < minSpanMs) {
      throw new AgentError(
        "INVALID_INPUT",
        `数据字卡「${card.id}」${rangeText}展示时长仅 ${spanMs} ms，不足一帧（${fps ? `${fps} fps 至少需要 ${minSpanMs} ms` : `至少需要 ${minSpanMs} ms`}），请延长展示时间。`,
      );
    }
  }
}

/** 在 recut 裁剪成片区间后重映射数据字卡时间，完全被裁掉的字卡自动移除。 */
export function projectDataCardsOnRecut(
  cards: readonly TimedDataCard[] | undefined,
  keep: readonly { startMs: number; endMs: number }[],
  restoreHeadMs: number,
): MixedConcatDataCards | undefined {
  if (!cards?.length) return undefined;
  const projected: TimedDataCard[] = [];
  for (const card of cards) {
    let at = restoreHeadMs;
    let sliceIndex = 0;
    for (const cut of keep) {
      const from = Math.max(card.startMs, cut.startMs);
      const to = Math.min(card.endMs, cut.endMs);
      if (to > from) {
        sliceIndex += 1;
        const startMs = at + (from - cut.startMs);
        const endMs = at + (to - cut.startMs);
        const id = sliceIndex === 1 ? card.id : `${card.id.slice(0, 86)}-p${sliceIndex}`;
        projected.push({ ...card, id, startMs, endMs });
      }
      at += cut.endMs - cut.startMs;
    }
  }
  if (!projected.length) return undefined;
  if (projected.length > 24) {
    throw new AgentError("INVALID_INPUT", "裁剪后数据字卡数量超过 24 张上限，请精简字卡。");
  }
  return projected as MixedConcatDataCards;
}

/** 在 remix 调整成片总时长后保留仍在成片范围内的字卡，并截齐末尾越界。 */
export function clampDataCardsToDuration(
  cards: readonly TimedDataCard[] | undefined,
  durationMs: number,
): MixedConcatDataCards | undefined {
  if (!cards?.length) return undefined;
  const kept: TimedDataCard[] = [];
  for (const card of cards) {
    if (card.startMs >= durationMs) continue;
    const endMs = Math.min(card.endMs, durationMs);
    if (endMs <= card.startMs) continue;
    kept.push({ ...card, endMs });
  }
  return kept.length ? (kept as MixedConcatDataCards) : undefined;
}

function estimateTextColumns(text: string): number {
  let cols = 0;
  for (const ch of text) {
    cols += /^[\x00-\x7F]$/.test(ch) ? 0.62 : 1.05;
  }
  return cols;
}

function cardDimensions(card: TimedDataCard, canvasW: number, canvasH: number): { width: number; height: number } {
  const shortSide = Math.min(canvasW, canvasH);
  const labelSize = Math.max(13, Math.round(shortSide * 0.028));
  const valueSize = Math.max(18, Math.round(shortSide * 0.048));
  const unitSize = Math.max(12, Math.round(shortSide * 0.025));
  const padX = Math.max(14, Math.round(shortSide * 0.032));
  const padY = Math.max(10, Math.round(shortSide * 0.024));
  const accentW = Math.max(4, Math.round(shortSide * 0.01));
  const maxWidth = Math.max(180, Math.round(canvasW * (canvasH > canvasW ? 0.62 : 0.36)));
  const minWidth = Math.min(maxWidth, Math.max(150, Math.round(canvasW * (canvasH > canvasW ? 0.34 : 0.22))));
  const valueText = card.unit ? `${card.value} ${card.unit}` : card.value;
  const contentW = Math.max(
    estimateTextColumns(card.label) * labelSize,
    estimateTextColumns(card.value) * valueSize + (card.unit ? estimateTextColumns(` ${card.unit}`) * unitSize : 0),
    estimateTextColumns(valueText) * valueSize * 0.85,
  );
  const width = Math.min(maxWidth, Math.max(minWidth, Math.round(contentW + padX * 2 + accentW + 8)));
  const height = Math.max(54, Math.round(padY * 2 + labelSize * 1.35 + valueSize * 1.32 + 6));
  // 保持偶数像素尺寸，便于 FFmpeg 叠加与对齐。
  return {
    width: Math.min(canvasW - 16, Math.round(width / 2) * 2),
    height: Math.min(Math.floor(canvasH * 0.3), Math.round(height / 2) * 2),
  };
}

function slotCoordinates(
  placement: Exclude<NonNullable<TimedDataCard["placement"]>, "auto">,
  cardW: number,
  cardH: number,
  canvasW: number,
  canvasH: number,
): Rect {
  const portrait = canvasH > canvasW;
  const marginX = Math.max(16, Math.round(canvasW * 0.05));
  const rightMarginX = Math.max(marginX, Math.round(canvasW * (portrait ? 0.12 : 0.05)));
  const topY = Math.max(16, Math.round(canvasH * (portrait ? 0.08 : 0.06)));
  const upperY = Math.max(topY + 8, Math.round(canvasH * (portrait ? 0.19 : 0.17)));
  const bottomY = Math.max(topY, canvasH - cardH - Math.round(canvasH * (portrait ? 0.16 : 0.07)));
  const leftX = marginX;
  const rightX = Math.max(marginX, canvasW - rightMarginX - cardW);
  const centerX = Math.max(marginX, Math.round((canvasW - cardW) / 2));

  switch (placement) {
    case "top_left":
      return { x: leftX, y: topY, width: cardW, height: cardH };
    case "top_right":
      return { x: rightX, y: topY, width: cardW, height: cardH };
    case "top_center":
      return { x: centerX, y: topY, width: cardW, height: cardH };
    case "upper_left":
      return { x: leftX, y: upperY, width: cardW, height: cardH };
    case "upper_right":
      return { x: rightX, y: upperY, width: cardW, height: cardH };
    case "bottom_left":
      return { x: leftX, y: bottomY, width: cardW, height: cardH };
    case "bottom_right":
      return { x: rightX, y: bottomY, width: cardW, height: cardH };
  }
}

function insideCanvas(rect: Rect, width: number, height: number): boolean {
  return rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= width && rect.y + rect.height <= height;
}

/**
 * 解析时间段数据字卡的像素位置，确保：
 * 1) 时间区间落在 [0, durationMs]；
 * 2) 所有字卡完全位于画幅内；
 * 3) 与活动字幕安全区零重叠（auto 自动避让，显式位置若碰撞则直接拒绝）；
 * 4) 同屏并发字卡彼此不重叠。
 */
export function resolveDataCardLayout(
  cards: readonly TimedDataCard[],
  canvasWidth: number,
  canvasHeight: number,
  durationMs: number,
  fps: RenderFrameRate,
  subtitleBox?: SubtitleSafeBox,
): PlacedDataCard[] {
  validateDataCardsTiming(cards, { durationMs, fps });
  const padPx = Math.max(8, Math.round(Math.min(canvasWidth, canvasHeight) * 0.015));
  const subtitleExclusion: Rect | null = subtitleBox
    ? { x: subtitleBox.x, y: subtitleBox.y, width: subtitleBox.width, height: subtitleBox.height }
    : null;
  const autoCandidates: Exclude<NonNullable<TimedDataCard["placement"]>, "auto">[] =
    subtitleBox?.position === "top"
      ? ["bottom_left", "bottom_right", "upper_left", "upper_right"]
      : ["top_left", "top_right", "upper_left", "upper_right", "top_center"];

  const placed: PlacedDataCard[] = [];
  const sorted = [...cards].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

  for (const card of sorted) {
    const { width: cardW, height: cardH } = cardDimensions(card, canvasWidth, canvasHeight);
    const activePeers = placed.filter(
      existing => existing.card.startMs < card.endMs && existing.card.endMs > card.startMs,
    );
    const requested = card.placement ?? "auto";

    if (requested !== "auto") {
      const rect = slotCoordinates(requested, cardW, cardH, canvasWidth, canvasHeight);
      if (!insideCanvas(rect, canvasWidth, canvasHeight)) {
        throw new AgentError("INVALID_INPUT", `数据字卡「${card.id}」超出成片画幅边界。`);
      }
      if (subtitleExclusion && rectsOverlap(rect, subtitleExclusion, padPx)) {
        throw new AgentError(
          "INVALID_INPUT",
          `数据字卡「${card.id}」的位置（${requested}）与字幕安全区重叠，请改用 auto 或避开字幕的位置。`,
        );
      }
      if (activePeers.some(peer => rectsOverlap(rect, peer.rect, padPx))) {
        throw new AgentError(
          "INVALID_INPUT",
          `数据字卡「${card.id}」在 ${card.startMs}–${card.endMs} ms 与同屏另一张字卡位置重叠，请调整时间或位置。`,
        );
      }
      placed.push({ card, rect, resolvedPlacement: requested });
      continue;
    }

    // auto 模式：先按候选安全槽挑第一个不撞字幕也不撞同屏字卡的位置，再尝试向下微调堆叠。
    let chosen: PlacedDataCard | null = null;
    for (const candidate of autoCandidates) {
      const rect = slotCoordinates(candidate, cardW, cardH, canvasWidth, canvasHeight);
      if (!insideCanvas(rect, canvasWidth, canvasHeight)) continue;
      if (subtitleExclusion && rectsOverlap(rect, subtitleExclusion, padPx)) continue;
      if (activePeers.some(peer => rectsOverlap(rect, peer.rect, padPx))) continue;
      chosen = { card, rect, resolvedPlacement: candidate };
      break;
    }
    if (!chosen) {
      // 兜底在首选锚点竖向堆叠（严守画幅与字幕避让）。
      const anchor = autoCandidates[0]!;
      const base = slotCoordinates(anchor, cardW, cardH, canvasWidth, canvasHeight);
      const step = cardH + padPx;
      const direction = subtitleBox?.position === "top" ? -1 : 1;
      for (let level = 1; level <= 4; level++) {
        const rect: Rect = { ...base, y: base.y + direction * step * level };
        if (!insideCanvas(rect, canvasWidth, canvasHeight)) break;
        if (subtitleExclusion && rectsOverlap(rect, subtitleExclusion, padPx)) continue;
        if (activePeers.some(peer => rectsOverlap(rect, peer.rect, padPx))) continue;
        chosen = { card, rect, resolvedPlacement: anchor };
        break;
      }
    }
    if (!chosen) {
      throw new AgentError(
        "INVALID_INPUT",
        `数据字卡「${card.id}」在 ${card.startMs}–${card.endMs} ms 找不到不遮挡字幕且不重叠的安全位置，请减少同时出现的字卡数量。`,
      );
    }
    placed.push(chosen);
  }

  return placed;
}

const CARD_RENDER_PYTHON = `
import json, os, sys
from PIL import Image, ImageDraw, ImageFont

FONT_CANDIDATES = [
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Medium.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
    "/System/Library/Fonts/STHeiti Medium.ttc",
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/System/Library/Fonts/PingFang.ttc",
    "/System/Library/Fonts/HelveticaNeue.ttc",
    "/System/Library/Fonts/Helvetica.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
]

def load_font(size):
    for fp in FONT_CANDIDATES:
        if os.path.isfile(fp):
            try:
                return ImageFont.truetype(fp, size)
            except Exception:
                pass
    return ImageFont.load_default()

def fit_font(draw, text, start_size, min_size, max_width):
    size = start_size
    while size >= min_size:
        font = load_font(size)
        bbox = draw.textbbox((0, 0), text, font=font)
        if (bbox[2] - bbox[0]) <= max_width:
            return font, bbox
        size -= 2
    font = load_font(min_size)
    return font, draw.textbbox((0, 0), text, font=font)

THEMES = {
    "dark":   {"bg": (15, 20, 28, 214), "border": (255, 255, 255, 48), "accent": (90, 200, 250, 255), "label": (195, 208, 224, 240), "value": (255, 255, 255, 255), "unit": (180, 198, 218, 235)},
    "light":  {"bg": (248, 250, 252, 230), "border": (15, 23, 42, 42), "accent": (29, 78, 216, 255), "label": (71, 85, 105, 245), "value": (15, 23, 42, 255), "unit": (51, 65, 85, 235)},
    "accent": {"bg": (22, 16, 12, 222), "border": (251, 191, 36, 110), "accent": (245, 158, 11, 255), "label": (253, 230, 138, 245), "value": (255, 255, 255, 255), "unit": (254, 243, 199, 235)},
}

def render_card(spec):
    w, h = int(spec["width"]), int(spec["height"])
    theme = THEMES.get(spec.get("tone") or "dark", THEMES["dark"])
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    radius = max(8, min(18, h // 5))
    draw.rounded_rectangle([(0, 0), (w - 1, h - 1)], radius=radius, fill=theme["bg"], outline=theme["border"], width=2)
    accent_w = max(4, min(8, h // 11))
    pad_x = max(12, h // 5)
    pad_y = max(8, h // 7)
    draw.rounded_rectangle([(pad_x // 2, pad_y), (pad_x // 2 + accent_w, h - pad_y)], radius=max(2, accent_w // 2), fill=theme["accent"])
    text_x = pad_x // 2 + accent_w + max(10, h // 6)
    avail_w = max(24, w - text_x - pad_x)
    label_start = max(12, int(h * 0.24))
    value_start = max(16, int(h * 0.40))
    label_font, lb = fit_font(draw, spec["label"], label_start, 10, avail_w)
    value_text = spec["value"] + ((" " + spec["unit"]) if spec.get("unit") else "")
    value_font, vb = fit_font(draw, value_text, value_start, 12, avail_w)
    label_h = max(1, lb[3] - lb[1])
    value_h = max(1, vb[3] - vb[1])
    gap = max(4, int(h * 0.08))
    total_h = label_h + gap + value_h
    top = max(pad_y, (h - total_h) // 2)
    draw.text((text_x, top - lb[1]), spec["label"], font=label_font, fill=theme["label"])
    draw.text((text_x, top + label_h + gap - vb[1]), value_text, font=value_font, fill=theme["value"])
    img.save(spec["output"], format="PNG")

payload = json.loads(sys.stdin.read())
for item in payload["cards"]:
    render_card(item)
`;

/** 将已布局的数据字卡批量渲染为本地透明底 RGBA PNG（供 FFmpeg overlay 按时间段叠加）。 */
export async function renderDataCardImages(
  placedCards: readonly PlacedDataCard[],
  dir: string,
  signal?: AbortSignal,
): Promise<{ placed: PlacedDataCard; file: string }[]> {
  if (!placedCards.length) return [];
  const specs = placedCards.map((placed, index) => ({
    output: path.join(dir, `card-${index}.png`),
    width: placed.rect.width,
    height: placed.rect.height,
    label: placed.card.label.trim(),
    value: placed.card.value.trim(),
    unit: placed.card.unit?.trim() || "",
    tone: placed.card.tone ?? "dark",
  }));
  const payload = JSON.stringify({ cards: specs });
  // 优先用系统隔离 python3（生产镜像内置 python3-pil）；本机开发若 Pillow 在用户 site-packages 则回退 -E（兼容 Python 3.9+ 且忽略 PYTHONPATH）。
  const candidates: [string, string[]][] = [
    ...(process.env.FRAME_PYTHON_BIN ? [[process.env.FRAME_PYTHON_BIN, ["-I", "-c", CARD_RENDER_PYTHON]] as [string, string[]]] : []),
    ["/usr/bin/python3", ["-I", "-c", CARD_RENDER_PYTHON]],
    ["/usr/bin/python3", ["-E", "-c", CARD_RENDER_PYTHON]],
    ["/opt/homebrew/bin/python3", ["-E", "-c", CARD_RENDER_PYTHON]],
    ["python3", ["-I", "-c", CARD_RENDER_PYTHON]],
  ];
  let lastError = "";
  for (const [bin, args] of candidates) {
    try {
      const pending = runExecFile(bin, args, {
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
        ...(signal ? { signal } : {}),
      });
      pending.child.stdin?.on("error", () => {});
      pending.child.stdin?.end(payload);
      await pending;
      return placedCards.map((placed, index) => ({ placed, file: specs[index]!.output }));
    } catch (error) {
      if (signal?.aborted) throw error;
      const stderr = ((error as { stderr?: string | Buffer }).stderr ?? "").toString().trim();
      lastError = (stderr || (error instanceof Error ? error.message : String(error))).slice(-300);
    }
  }
  throw new AgentError(
    "CAPABILITY_UNAVAILABLE",
    `时间段数据字卡渲染失败（需要本机 python3 与 Pillow）：${lastError}`,
  );
}

/** 生成 FFmpeg overlay 滤镜链，将字卡 PNG 按 [startMs, endMs) 精确叠加到视频流上。 */
export function buildDataCardOverlayFilters(
  baseLabel: string,
  renderedCards: readonly { placed: PlacedDataCard; inputIndex: number }[],
  outputLabel: string,
): string[] {
  if (!renderedCards.length) return [];
  const filters: string[] = [];
  let current = baseLabel;
  for (const [i, item] of renderedCards.entries()) {
    const next = i === renderedCards.length - 1 ? outputLabel : `vcard${i}`;
    const startSec = (item.placed.card.startMs / 1000).toFixed(3);
    // 左闭右开毫秒区间，结尾缩半毫秒防止落在边界后的首帧多显示一帧。
    const endSec = Math.max(item.placed.card.startMs / 1000, (item.placed.card.endMs - 0.5) / 1000).toFixed(3);
    filters.push(
      `[${current}][${item.inputIndex}:v]overlay=x=${item.placed.rect.x}:y=${item.placed.rect.y}:eof_action=repeat:enable='between(t,${startSec},${endSec})'[${next}]`,
    );
    current = next;
  }
  return filters;
}
