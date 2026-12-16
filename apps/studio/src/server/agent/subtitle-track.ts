import type {
  RenderParameters,
  SpeechBoundary,
  SubtitleCue,
  SubtitleCues,
  SubtitleLayout,
  SubtitleStyle,
} from "../../shared/agent/generated/contracts.js";
import { AgentError } from "./errors.js";

export type CutParameters = Extract<
  RenderParameters,
  { assembly: "timed_narrated_concat" | "mixed_concat" }
>;
export interface SpeechTiming {
  words: SpeechBoundary[];
  starts: number[];
  ends: number[];
  uncertainMs?: number[];
}
import { clipCue, originalWords } from "../../shared/agent/edit-captions.js";

export function validateCues(
  cues: SubtitleCue[],
  duration: number,
): asserts cues is SubtitleCues {
  if (!cues.length)
    throw new AgentError("INVALID_INPUT", "音轨中没有可用的字幕。");
  const ids = new Set<string>();
  let end = 0;
  for (const cue of cues) {
    if (
      !cue.text.trim() ||
      ids.has(cue.id) ||
      cue.startMs < end ||
      cue.endMs <= cue.startMs ||
      cue.endMs > duration
    )
      throw new AgentError(
        "INVALID_INPUT",
        "字幕须有内容、编号唯一、按时间排列，且在源音轨时长内。",
      );
    ids.add(cue.id);
    end = cue.endMs;
  }
}

export function speechCues(
  timing: SpeechTiming,
  duration: number,
  script?: string,
): SubtitleCues {
  const words = timing.words.filter(
    (w) => w.durationMs > 0 && w.offsetMs < duration,
  );
  const labels =
    script === undefined
      ? words.map((w) => w.text)
      : originalWords(words, script);
  const cues: SubtitleCue[] = [];
  let from = 0,
    label = "";
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!,
      next = words[i + 1];
    const piece = labels[i]!;
    if (
      label &&
      /[\p{Script=Latin}\d]$/u.test(label) &&
      /^[\p{Script=Latin}\d]/u.test(piece)
    )
      label += " ";
    label += piece;
    const end = Math.min(duration, word.offsetMs + word.durationMs);
    if (
      next &&
      next.offsetMs - end < 420 &&
      (!/[。！？.!?][”’"']?\s*$/u.test(piece) ||
        /^(Mr|Ms|Mrs|Dr)\.$/i.test(piece.trim())) &&
      label.length < 66 &&
      end - words[from]!.offsetMs < 5200
    )
      continue;
    const first = words[from]!.offsetMs;
    const nearest = (value: number, edges: number[], other: number) => {
      const matches = edges.filter(
        (e) =>
          Math.abs(e - value) <= 380 &&
          (value <= other ? e < other : e > other),
      );
      return matches.reduce(
        (best, e) => (Math.abs(e - value) < Math.abs(best - value) ? e : best),
        matches[0] ?? value,
      );
    };
    const onset =
      from === 0 &&
      first === 0 &&
      timing.starts[0] !== undefined &&
      timing.starts[0] < end
        ? timing.starts[0]
        : nearest(first, timing.starts, end);
    const start = Math.max(cues.at(-1)?.endMs ?? 0, onset);
    const finish = Math.min(
      duration,
      nearest(end, timing.ends, start),
      next?.offsetMs ?? duration,
    );
    if (finish > start && label.trim())
      cues.push({
        id: `cue-${cues.length + 1}`,
        startMs: start,
        endMs: finish,
        text: label.trim(),
      });
    label = "";
    from = i + 1;
  }
  validateCues(cues, duration);
  return cues;
}

export function projectCues(
  cues: SubtitleCue[],
  sourceBlob: string,
  parameters: Pick<CutParameters, "segments" | "assembly"> & {
    narrationInputSlot?: number;
    narration?: { inputSlot: number; timelineStartMs: number };
  },
  slots: ReadonlyMap<number, string>,
  words: SpeechBoundary[] = [],
): SubtitleCue[] {
  const narrator =
    parameters.assembly === "timed_narrated_concat"
      ? { inputSlot: parameters.narrationInputSlot!, timelineStartMs: 0 }
      : parameters.narration;
  if (narrator && slots.get(narrator.inputSlot) === sourceBlob)
    return cues.map((c) => ({
      ...c,
      startMs: c.startMs + narrator.timelineStartMs,
      endMs: c.endMs + narrator.timelineStartMs,
    }));
  let offset = 0,
    used = false;
  const projected: SubtitleCue[] = [];
  // 声画分离（pictureSource）造成的同源连续分段不切断原声，合并后再投影字幕，避免无词边界的旧字幕因中段换画面误报跨剪点。
  type AudioSpan = {
    index: number;
    inputSlot: number;
    startMs: number;
    durationMs: number;
    offsetMs: number;
    hasPictureOverride: boolean;
  };
  const spans: AudioSpan[] = [];
  for (const [i, segment] of parameters.segments.entries()) {
    if (segment.kind === "video" && slots.get(segment.inputSlot) === sourceBlob) {
      used = true;
      const hasPictureOverride = "pictureSource" in segment && Boolean(segment.pictureSource);
      const prev = spans.at(-1);
      // 有词边界时保持逐段按词切分（兼容既有 L-cut 分句行为）；仅在无词边界时合并纯换画面（pictureSource）造成的同源连续原声段，避免误报跨剪点。
      if (
        !words.length
        && prev
        && prev.inputSlot === segment.inputSlot
        && prev.startMs + prev.durationMs === segment.startMs
        && prev.offsetMs + prev.durationMs === offset
        && (prev.hasPictureOverride || hasPictureOverride)
      ) {
        prev.durationMs += segment.durationMs;
        prev.hasPictureOverride = prev.hasPictureOverride || hasPictureOverride;
      } else {
        spans.push({
          index: i,
          inputSlot: segment.inputSlot,
          startMs: segment.startMs,
          durationMs: segment.durationMs,
          offsetMs: offset,
          hasPictureOverride,
        });
      }
    }
    offset += segment.durationMs;
  }
  for (const span of spans) {
    for (const cue of cues) {
      const start = Math.max(cue.startMs, span.startMs),
        end = Math.min(cue.endMs, span.startMs + span.durationMs);
      if (end <= start) continue;
      const text = clipCue(cue, words, start, end);
      if (text === null) throw new AgentError("INVALID_INPUT", `原片 ${cue.startMs}–${cue.endMs} ms 的字幕跨过剪点，请先拆句校对。`);
      if (!text) continue;
      projected.push({
        ...cue,
        text,
        id: `s${span.index}-${cue.id}`,
        startMs: span.offsetMs + start - span.startMs,
        endMs: span.offsetMs + end - span.startMs,
      });
    }
  }
  if (!used)
    throw new AgentError(
      "INVALID_INPUT",
      "字幕音源不在这版剪辑的旁白或原声片段中。",
    );
  return projected;
}

function timestamp(ms: number, sep: string) {
  const pad = (n: number, size = 2) => String(n).padStart(size, "0");
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}${sep}${pad(ms % 1000, 3)}`;
}

export function subtitleText(
  cues: SubtitleCue[],
  format: "srt" | "vtt",
): string {
  const vtt = format === "vtt",
    sep = vtt ? "." : ",";
  const text = (s: string) =>
    s
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replace(/\r\n?/g, "\n")
      .replace(/\n{2,}/g, "\n");
  return (
    (vtt ? "WEBVTT\n\n" : "") +
    cues
      .map(
        (c, i) =>
          `${i + 1}\n${timestamp(c.startMs, sep)} --> ${timestamp(c.endMs, sep)}\n${text(c.speaker ? c.speaker + "：" + c.text : c.text)}\n`,
      )
      .join("\n")
  );
}

export interface SubtitleSafeBox {
  x: number;
  y: number;
  width: number;
  height: number;
  marginLeft: number;
  marginRight: number;
  marginV: number;
  alignment: 2 | 5 | 8;
  fontSize: number;
  maxLines: number;
  position: "bottom" | "lower_third" | "center" | "top";
  safeArea: "standard" | "mobile_vertical" | "cinema";
  backgroundBox: boolean;
}

export interface SubtitleLayoutIssue {
  code: "EMPTY_TEXT" | "TIME_OUT_OF_BOUNDS" | "TIME_OVERLAP" | "LAYOUT_OVERFLOW";
  message: string;
  cueId?: string;
}

export interface SubtitleLayoutReport {
  ok: boolean;
  issues: SubtitleLayoutIssue[];
  safeBox: SubtitleSafeBox;
  maxRenderedLines: number;
}

export function computeSubtitleSafeBox(
  style: SubtitleStyle,
  layout: SubtitleLayout | undefined,
  width: number,
  height: number,
): SubtitleSafeBox {
  const safeArea = layout?.safeArea ?? "standard";
  const position = layout?.position ?? (style === "social_pop_center" ? "center" : "bottom");
  const fontScale = layout?.fontScale ?? 1;
  const maxLines = layout?.maxLines ?? (style === "cinema_bilingual" ? 2 : 3);
  const backgroundBox = layout?.backgroundBox ?? false;
  const baseRatio = style === "social_pop_center" ? 0.064 : 0.052;
  const fontSize = Math.max(14, Math.round(Math.min(width, height) * baseRatio * fontScale));
  const marginLeft = Math.round(width * (safeArea === "cinema" ? 0.09 : 0.075));
  const marginRight = Math.round(width * (safeArea === "mobile_vertical" ? 0.14 : safeArea === "cinema" ? 0.09 : 0.075));
  const baseVertical = Math.round(height * (safeArea === "mobile_vertical" ? 0.16 : safeArea === "cinema" ? 0.055 : 0.07));
  const marginV = position === "lower_third"
    ? Math.max(baseVertical, Math.round(height * 0.19))
    : position === "top"
      ? Math.max(baseVertical, Math.round(height * 0.08))
      : baseVertical;
  const alignment: 2 | 5 | 8 = position === "center" ? 5 : position === "top" ? 8 : 2;
  const boxWidth = Math.max(64, width - marginLeft - marginRight);
  const bandHeight = Math.min(
    Math.max(fontSize * 2, Math.round(fontSize * 1.45 * maxLines + fontSize * 0.5)),
    Math.max(fontSize * 2, height - 2 * Math.min(marginV, Math.floor(height / 4))),
  );
  const y = position === "top"
    ? marginV
    : position === "center"
      ? Math.max(0, Math.round((height - bandHeight) / 2))
      : Math.max(0, height - marginV - bandHeight);
  return {
    x: marginLeft,
    y,
    width: boxWidth,
    height: bandHeight,
    marginLeft,
    marginRight,
    marginV,
    alignment,
    fontSize,
    maxLines,
    position,
    safeArea,
    backgroundBox,
  };
}

function measureGraphemeWidth(text: string): number {
  let width = 0;
  for (const { segment } of new Intl.Segmenter("zh", { granularity: "grapheme" }).segment(text)) {
    width += /^[\x00-\x7F]$/.test(segment) ? 0.63 : 1.04;
  }
  return width;
}

const NO_LINE_START_PUNCT = /^[，。！？、；：）》】」』”’,.!?;:)\]]$/;

function wrapAss(text: string, columns: number): string[] {
  const safeCols = Math.max(4, columns);
  const lines: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const tokens = Array.from(new Intl.Segmenter("zh", { granularity: "grapheme" }).segment(raw), s => s.segment);
    let line = "",
      width = 0;
    for (let i = 0; i < tokens.length; i++) {
      const segment = tokens[i]!;
      const units = /^[\x00-\x7F]$/.test(segment) ? 0.63 : 1.04;
      if (width + units > safeCols && line) {
        // 避免标点落在新行首，若当前为行尾标点且溢出极小则并入当前行；英文词尽量按空格折行。
        if (NO_LINE_START_PUNCT.test(segment) && width + units <= safeCols + 1.1) {
          line += segment;
          lines.push(line.trimEnd());
          line = "";
          width = 0;
          continue;
        }
        const lastSpace = line.lastIndexOf(" ");
        if (/^[A-Za-z0-9]$/.test(segment) && lastSpace > Math.floor(line.length * 0.45)) {
          const head = line.slice(0, lastSpace).trimEnd();
          const tail = line.slice(lastSpace + 1);
          if (head) {
            lines.push(head);
            line = tail + segment;
            width = measureGraphemeWidth(line);
            continue;
          }
        }
        lines.push(line.trimEnd());
        line = "";
        width = 0;
      }
      if (!line && segment === " ") continue;
      line += segment;
      width += units;
    }
    if (line.trim()) lines.push(line.trim());
  }
  return lines;
}

function fitCueLines(
  text: string,
  box: SubtitleSafeBox,
  explicitMaxLines: boolean,
): { lines: string[]; fontSize: number; overflows: boolean } {
  const minFontSize = Math.max(12, Math.round(box.fontSize * 0.55));
  let fontSize = box.fontSize;
  let lines = wrapAss(text, box.width / fontSize);
  // 显式要求 maxLines 时逐步缩小字号以在不越界前提下满足行数限制。
  while (explicitMaxLines && lines.length > box.maxLines && fontSize > minFontSize) {
    fontSize = Math.max(minFontSize, fontSize - 2);
    lines = wrapAss(text, box.width / fontSize);
  }
  const heightCapSize = Math.floor((box.height + box.marginV * 0.5) / (1.55 * Math.max(1, lines.length)));
  const canvasCapSize = Math.floor((box.y + box.height + box.marginV - 2 * Math.min(box.marginV, 40)) / (1.65 * Math.max(1, lines.length)));
  const resize = Math.min(fontSize, Math.max(minFontSize, Math.min(heightCapSize, canvasCapSize)));
  if (resize < fontSize) {
    fontSize = resize;
    lines = wrapAss(text, box.width / fontSize);
  }
  const overflows = lines.some(line => measureGraphemeWidth(line) * fontSize > box.width * 1.15)
    || (explicitMaxLines && lines.length > box.maxLines && fontSize <= minFontSize);
  return { lines, fontSize, overflows };
}

export function inspectSubtitleLayout(
  cues: SubtitleCue[],
  style: SubtitleStyle,
  layout: SubtitleLayout | undefined,
  width: number,
  height: number,
  durationMs: number,
): SubtitleLayoutReport {
  const safeBox = computeSubtitleSafeBox(style, layout, width, height);
  const issues: SubtitleLayoutIssue[] = [];
  let prevEnd = 0;
  let maxRenderedLines = 0;
  for (const cue of cues) {
    const fullText = cue.speaker ? `${cue.speaker}：${cue.text}` : cue.text;
    if (!cue.text.trim()) {
      issues.push({ code: "EMPTY_TEXT", cueId: cue.id, message: `字幕 ${cue.id} 内容为空。` });
      continue;
    }
    if (cue.startMs < 0 || cue.endMs <= cue.startMs || cue.endMs > durationMs) {
      issues.push({
        code: "TIME_OUT_OF_BOUNDS",
        cueId: cue.id,
        message: `字幕 ${cue.id}（${cue.startMs}–${cue.endMs} ms）超出成片时长 ${durationMs} ms。`,
      });
    }
    if (cue.startMs < prevEnd) {
      issues.push({
        code: "TIME_OVERLAP",
        cueId: cue.id,
        message: `字幕 ${cue.id} 起点 ${cue.startMs} ms 与上一条终点 ${prevEnd} ms 重叠。`,
      });
    }
    prevEnd = Math.max(prevEnd, cue.endMs);
    const fitted = fitCueLines(fullText, safeBox, layout?.maxLines !== undefined);
    maxRenderedLines = Math.max(maxRenderedLines, fitted.lines.length);
    if (fitted.overflows) {
      issues.push({
        code: "LAYOUT_OVERFLOW",
        cueId: cue.id,
        message: `字幕 ${cue.id} 在当前布局（${width}×${height}，最多 ${safeBox.maxLines} 行）下仍超出安全区。`,
      });
    }
  }
  return { ok: issues.length === 0, issues, safeBox, maxRenderedLines };
}

export function subtitleAss(
  cues: SubtitleCue[],
  style: SubtitleStyle,
  width: number,
  height: number,
  layout?: SubtitleLayout,
): string {
  const box = computeSubtitleSafeBox(style, layout, width, height);
  const size = box.fontSize;
  const mid = style === "social_pop_center",
    cinema = style === "cinema_bilingual";
  const borderStyle = box.backgroundBox ? 3 : 1;
  const backColour = box.backgroundBox ? "&H66101010" : "&H80000000";
  const outline = box.backgroundBox ? 8 : cinema ? 2 : 3;
  const shadow = box.backgroundBox ? 0 : 1;
  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
WrapStyle: 2
ScaledBorderAndShadow: yes
[V4+ Styles]
Format: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding
Style: Frame,Noto Sans CJK SC,${size},${mid ? "&H005AEBFF" : "&H00FFFFFF"},&H00FFFFFF,&H00101010,${backColour},${mid ? -1 : 0},0,0,0,100,100,0,0,${borderStyle},${outline},${shadow},${box.alignment},${box.marginLeft},${box.marginRight},${box.marginV},1
[Events]
Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text
`;
  const stamp = (n: number) => timestamp(n, ".").slice(1, -1);
  return (
    header +
    cues
      .map((c) => {
        const fitted = fitCueLines(
          c.speaker ? c.speaker + "：" + c.text : c.text,
          box,
          layout?.maxLines !== undefined,
        );
        const lines = fitted.lines;
        const resize = Math.min(
          fitted.fontSize,
          Math.floor(
            (height - 2 * box.marginV) / (1.65 * Math.max(1, lines.length)),
          ),
        );
        // 全角括号隔离 ASS 覆盖指令；反斜线与下一字符分隔以保留原文显示。
        const escaped = lines
          .map((s) =>
            s
              .replaceAll("\\", "\\\u2060")
              .replaceAll("{", "\\{")
              .replaceAll("}", "\\}"),
          )
          .join("\\N");
        return `Dialogue: 0,${stamp(c.startMs)},${stamp(c.endMs)},Frame,,0,0,0,,${resize < size ? "{\\fs" + resize + "}" : ""}${escaped}`;
      })
      .join("\n") +
    "\n"
  );
}
