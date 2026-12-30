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

const MAX_CUE_MS = 5200;
const MAX_CUE_CHARS = 66;
const PAUSE_BREAK_MS = 420;
const EDGE_SNAP_MS = 380;
// 带原稿逐词字幕的适读断句阈值：
// 1) 在逗号/分号/冒号/破折号/顿号伴随真实停顿（>=180ms）且整句较长、左右均饱满时按自然语意拆句，
//    保护“每天，”“接下来，”等短引导语与末尾极短尾词；
// 2) 无停顿超宽长句以 24 视觉单位（约 24 个汉字或 48 个拉丁字母数字）为单行适读上限均衡拆行。
const SCRIPT_CLAUSE_PAUSE_GAP_MS = 180;
const SCRIPT_SPLIT_MIN_SPAN_UNITS = 18;
const SCRIPT_SPLIT_MIN_SPAN_MS = 3600;
const SCRIPT_SPLIT_MIN_LEFT_UNITS = 5.5;
const SCRIPT_SPLIT_MIN_LEFT_MS = 950;
const SCRIPT_SPLIT_MIN_RIGHT_UNITS = 5.5;
const SCRIPT_SPLIT_MIN_RIGHT_MS = 850;
const SCRIPT_MAX_READABLE_UNITS = 24;
// 无原稿子句标点处的停顿分句阈值：仅在逗号/分号/冒号/破折号伴随真实停顿时拆句，
// 保护无停顿连读、首个短语（如时间/地点引入语）与末尾极短尾词。
const CLAUSE_PAUSE_WORD_GAP_MS = 260;
const CLAUSE_PAUSE_BREATH_WORD_GAP_MS = 180;
const CLAUSE_PAUSE_BREATH_SILENCE_MS = 180;
const MIN_CLAUSE_CUE_UNITS = 7;
const MIN_CLAUSE_CUE_MS = 1200;
const MIN_CLAUSE_TAIL_UNITS = 3.5;
const MIN_CLAUSE_TAIL_MS = 700;

const HARD_END_RE = /[。！？.!?][”’"'）)》】」』]?\s*$/u;
const CLAUSE_END_RE = /[，,；;：:—–][”’"'）)》】」』]?\s*$/u;
const SCRIPT_PAUSE_CLAUSE_END_RE = /[，,；;：:—–、][”’"'）)》】」』]?\s*$/u;
const ABBREV_END_RE =
  /(?:^|[\s(（“"'「『【《])(?:Mr|Ms|Mrs|Dr|Prof|Sr|Jr|St|vs|No|Fig|Inc|Ltd|Co|etc|e\.g|i\.e|a\.m|p\.m|(?:[A-Za-z]\.)+[A-Za-z])\.$/i;
const INITIAL_DOT_RE = /(?:^|[\s(（“"'「『【《])[A-Za-z]\.$/;
const NUMBER_TAIL_RE = /(?:\d|%|‰|[零一二两三四五六七八九十百千万亿])\s*$/u;
const UNIT_HEAD_RE =
  /^(?:[年月天日周时分秒度米元块件台个家种步层批段句名位项次倍套座条栋间辆架艘棵株支根张片颗粒箱袋瓶杯克斤吨升亩顷瓦伏安赫兹万亿千百%‰]|公里|千米|厘米|毫米|微米|纳米|平米|平方米|平方公里|毫秒|分钟|小时|周年|余年|余座|余条|余家|余名|余万|以上|以下|以内|左右|(?:km|cm|mm|kg|mg|ml|gb|mb|kb|hz|khz|mhz|ghz|fps|ms|px)\b)/iu;

const needsJoinSpace = (left: string, right: string) =>
  Boolean(left && right && /[\p{Script=Latin}\d]$/u.test(left) && /^[\p{Script=Latin}\d]/u.test(right));

function isAbbrevEnd(piece: string, prev: string, next: string): boolean {
  const t = piece.trim();
  if (!t.endsWith(".")) return false;
  if (ABBREV_END_RE.test(t)) return true;
  if (!INITIAL_DOT_RE.test(t)) return false;
  const nt = next.trim();
  return /^[A-Za-z]\./.test(nt) || (INITIAL_DOT_RE.test(prev.trim()) && /^[a-z\p{Script=Han}]/u.test(nt));
}

function isHardSentenceEnd(piece: string, prev: string, next: string): boolean {
  return (
    HARD_END_RE.test(piece)
    && !isAbbrevEnd(piece, prev, next)
    && !(/\d\.\s*$/u.test(piece) && /^\s*\d/u.test(next))
  );
}

function contentVisualUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    if (/[A-Za-z0-9]/.test(ch)) units += 0.5;
    else if (/[\p{L}\p{N}]/u.test(ch)) units += 1;
  }
  return units;
}

// 仅用于带原稿单行适读宽度估算：全角表意文字计 1.0，拉丁/数字按比例字宽计 0.4（66 英文字符约 22–23 单位，24 汉字为 24 单位）。
function readableLineUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    if (/[A-Za-z0-9]/.test(ch)) units += 0.4;
    else if (/[\p{L}\p{N}]/u.test(ch)) units += 1;
  }
  return units;
}

function hasAcousticPauseBetween(
  endMs: number,
  nextStartMs: number,
  starts: readonly number[],
  ends: readonly number[],
): boolean {
  if (!starts.length || !ends.length || nextStartMs <= endMs) return false;
  let endEdge: number | null = null;
  let bestEndDist = Infinity;
  for (const e of ends) {
    if (e > nextStartMs) continue;
    const dist = Math.abs(e - endMs);
    if (dist <= EDGE_SNAP_MS && dist < bestEndDist) {
      bestEndDist = dist;
      endEdge = e;
    }
  }
  if (endEdge === null) return false;
  let nextStartEdge: number | null = null;
  for (const s of starts) {
    if (s <= endEdge) continue;
    if (nextStartEdge === null || s < nextStartEdge) nextStartEdge = s;
  }
  return (
    nextStartEdge !== null
    && nextStartEdge >= endMs
    && Math.abs(nextStartEdge - nextStartMs) <= EDGE_SNAP_MS
    && nextStartEdge - endEdge >= CLAUSE_PAUSE_BREATH_SILENCE_MS
  );
}

function hasSufficientUnscriptedTail(
  words: readonly SpeechBoundary[],
  nextIndex: number,
  duration: number,
): boolean {
  const tailStart = words[nextIndex]!.offsetMs;
  let units = 0;
  let prevNonEmpty = "";
  for (let j = nextIndex; j < words.length; j++) {
    const w = words[j]!;
    const wEnd = Math.min(duration, w.offsetMs + w.durationMs);
    units += contentVisualUnits(w.text);
    if (units >= MIN_CLAUSE_TAIL_UNITS || wEnd - tailStart >= MIN_CLAUSE_TAIL_MS) return true;
    const following = words[j + 1];
    if (!following) break;
    if (following.offsetMs - wEnd >= PAUSE_BREAK_MS) break;
    if (isHardSentenceEnd(w.text, prevNonEmpty, following.text)) break;
    if (w.text.trim()) prevNonEmpty = w.text;
  }
  return false;
}

function isAtomicBoundary(left: string, prev: string, right: string): boolean {
  const rt = right.trim();
  return (
    (NUMBER_TAIL_RE.test(left) && UNIT_HEAD_RE.test(rt)) ||
    (/\d[.,]?\s*$/u.test(left) && /^[.,]?\d/u.test(rt)) ||
    /[“‘（(《【「『\[]\s*$/u.test(left) ||
    isAbbrevEnd(left, prev, right)
  );
}

export function speechCues(
  timing: SpeechTiming,
  duration: number,
  script?: string,
): SubtitleCues {
  const words = timing.words.filter((w) => w.durationMs > 0 && w.offsetMs < duration);
  const cues: SubtitleCue[] = [];
  const nearest = (value: number, edges: number[], other: number) => {
    const matches = edges.filter(
      (e) => Math.abs(e - value) <= EDGE_SNAP_MS && (value <= other ? e < other : e > other),
    );
    return matches.reduce(
      (best, e) => (Math.abs(e - value) < Math.abs(best - value) ? e : best),
      matches[0] ?? value,
    );
  };
  const emitCue = (from: number, to: number, text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const first = words[from]!.offsetMs;
    const end = Math.min(duration, words[to]!.offsetMs + words[to]!.durationMs);
    const onset =
      from === 0 && first === 0 && timing.starts[0] !== undefined && timing.starts[0] < end
        ? timing.starts[0]
        : nearest(first, timing.starts, end);
    const start = Math.max(cues.at(-1)?.endMs ?? 0, onset);
    const finish = Math.min(duration, nearest(end, timing.ends, start), words[to + 1]?.offsetMs ?? duration);
    if (finish > start) cues.push({ id: `cue-${cues.length + 1}`, startMs: start, endMs: finish, text: trimmed });
  };

  if (script === undefined) {
    let from = 0, label = "", prevNonEmpty = "";
    for (let i = 0; i < words.length; i++) {
      const word = words[i]!, next = words[i + 1], piece = word.text;
      if (needsJoinSpace(label, piece)) label += " ";
      label += piece;
      const end = Math.min(duration, word.offsetMs + word.durationMs);
      const nextText = next?.text ?? "";
      const wordGapMs = next ? next.offsetMs - end : Infinity;
      const cueDurMs = end - words[from]!.offsetMs;
      const hardEnd = next ? isHardSentenceEnd(piece, prevNonEmpty, nextText) : true;
      const clausePauseBreak = Boolean(
        next
        && !hardEnd
        && CLAUSE_END_RE.test(piece)
        && !(/\d,\s*$/u.test(piece) && /^\s*\d/u.test(nextText))
        && (
          wordGapMs >= CLAUSE_PAUSE_WORD_GAP_MS
          || (
            wordGapMs >= CLAUSE_PAUSE_BREATH_WORD_GAP_MS
            && hasAcousticPauseBetween(end, next.offsetMs, timing.starts, timing.ends)
          )
        )
        && (() => {
          const leftUnits = contentVisualUnits(label);
          const leftReady = from === 0
            ? leftUnits >= MIN_CLAUSE_CUE_UNITS
            : leftUnits >= MIN_CLAUSE_CUE_UNITS || (leftUnits >= 4 && cueDurMs >= MIN_CLAUSE_CUE_MS);
          return leftReady && hasSufficientUnscriptedTail(words, i + 1, duration);
        })(),
      );
      if (piece.trim()) prevNonEmpty = piece;
      if (
        next &&
        wordGapMs < PAUSE_BREAK_MS &&
        !hardEnd &&
        !clausePauseBreak &&
        label.length < MAX_CUE_CHARS &&
        cueDurMs < MAX_CUE_MS
      )
        continue;
      emitCue(from, i, label);
      label = "";
      prevNonEmpty = "";
      from = i + 1;
    }
    validateCues(cues, duration);
    return cues;
  }

  // 带原稿时按强句末和真实停顿分自然句段，超长句做线性无递归的均衡切分（优先句内自然标点）。
  const labels = originalWords(words, script);
  let spanStart = 0, prevNonEmpty = "", pendingHardEnd = false;
  for (let i = 0; i < words.length; i++) {
    const next = words[i + 1], piece = labels[i]!, nextPiece = labels[i + 1] ?? "";
    const end = Math.min(duration, words[i]!.offsetMs + words[i]!.durationMs);
    const realPause = Boolean(next && next.offsetMs - end >= PAUSE_BREAK_MS);
    if (isHardSentenceEnd(piece, prevNonEmpty, nextPiece)) {
      pendingHardEnd = true;
    }
    if (piece.trim()) prevNonEmpty = piece;
    if (!next || realPause || (pendingHardEnd && Boolean(nextPiece.trim()))) {
      emitScriptSpan(words, labels, spanStart, i, duration, emitCue);
      spanStart = i + 1;
      prevNonEmpty = "";
      pendingHardEnd = false;
    }
  }
  validateCues(cues, duration);
  return cues;
}

function emitScriptSpan(
  words: readonly SpeechBoundary[],
  labels: readonly string[],
  spanStart: number,
  spanEnd: number,
  duration: number,
  emitCue: (from: number, to: number, text: string) => void,
) {
  // 折叠 originalWords 的空续延词进非空词块，保护多词口语数字时长，并使单窗口上限<=65项保证 O(N)。
  const units: Array<{ startIdx: number; endIdx: number; offsetMs: number; endMs: number; text: string; chars: number }> = [];
  let leadEmpty: number | null = null;
  for (let i = spanStart; i <= spanEnd; i++) {
    const piece = labels[i]!, endMs = Math.min(duration, words[i]!.offsetMs + words[i]!.durationMs);
    if (!piece.trim()) {
      const prev = units.at(-1);
      if (prev) {
        prev.endIdx = i;
        prev.endMs = Math.max(prev.endMs, endMs);
        prev.text += piece;
      } else if (leadEmpty === null) leadEmpty = i;
      continue;
    }
    const startIdx = leadEmpty ?? i;
    const text = (leadEmpty === null ? "" : labels.slice(leadEmpty, i).join("")) + piece;
    leadEmpty = null;
    units.push({ startIdx, endIdx: i, offsetMs: words[startIdx]!.offsetMs, endMs, text, chars: text.replace(/[^\p{L}\p{N}]/gu, "").length });
  }
  if (!units.length) return;

  const count = units.length;
  const spaceBefore = new Uint8Array(count);
  const prefLen = new Int32Array(count + 1);
  const prefChars = new Int32Array(count + 1);
  const prefVisual = new Float64Array(count + 1);
  const leadWs = new Int32Array(count);
  const trailWs = new Int32Array(count);
  for (let u = 0; u < count; u++) {
    const text = units[u]!.text;
    const sp = u > 0 && needsJoinSpace(units[u - 1]!.text, text) ? 1 : 0;
    spaceBefore[u] = sp;
    prefLen[u + 1] = prefLen[u]! + sp + text.length;
    prefChars[u + 1] = prefChars[u]! + units[u]!.chars;
    prefVisual[u + 1] = prefVisual[u]! + readableLineUnits(text);
    leadWs[u] = text.length - text.trimStart().length;
    trailWs[u] = text.length - text.trimEnd().length;
  }
  const spanLen = (a: number, b: number) =>
    prefLen[b + 1]! - prefLen[a]! - spaceBefore[a]! - leadWs[a]! - trailWs[b]!;
  const spanChars = (a: number, b: number) => prefChars[b + 1]! - prefChars[a]!;
  const spanVisual = (a: number, b: number) => prefVisual[b + 1]! - prefVisual[a]!;
  const spanDur = (a: number, b: number) => units[b]!.endMs - units[a]!.offsetMs;
  const emitUnits = (a: number, b: number) => {
    let text = "";
    for (let u = a; u <= b; u++) {
      if (needsJoinSpace(text, units[u]!.text)) text += " ";
      text += units[u]!.text;
    }
    emitCue(units[a]!.startIdx, units[b]!.endIdx, text);
  };

  // 先按真实词界停顿 + 句内标点（逗号/分号/冒号/顿号等）拆出自然子句段；
  // 仅当剩余跨度较长且左右两侧均有足够视觉宽度与时长时拆开，避免拆碎短引导词或极短尾词。
  const subSpans: Array<[number, number]> = [];
  let subStart = 0;
  const last = count - 1;
  for (let k = 0; k < last; k++) {
    const remUnits = spanVisual(subStart, last);
    const remDur = spanDur(subStart, last);
    if (remUnits < SCRIPT_SPLIT_MIN_SPAN_UNITS && remDur < SCRIPT_SPLIT_MIN_SPAN_MS) break;
    const leftUnit = units[k]!;
    const rightUnit = units[k + 1]!;
    const wordGapMs = rightUnit.offsetMs - leftUnit.endMs;
    if (wordGapMs < SCRIPT_CLAUSE_PAUSE_GAP_MS) continue;
    const leftText = leftUnit.text;
    const rightText = rightUnit.text;
    if (!SCRIPT_PAUSE_CLAUSE_END_RE.test(leftText)) continue;
    if (/\d,\s*$/u.test(leftText) && /^\s*\d/u.test(rightText)) continue;
    if (isAtomicBoundary(leftText, k > subStart ? units[k - 1]!.text : "", rightText)) continue;
    const leftUnits = spanVisual(subStart, k);
    const leftDur = spanDur(subStart, k);
    const rightUnits = spanVisual(k + 1, last);
    const rightDur = spanDur(k + 1, last);
    if (
      leftUnits >= SCRIPT_SPLIT_MIN_LEFT_UNITS
      && leftDur >= SCRIPT_SPLIT_MIN_LEFT_MS
      && rightUnits >= SCRIPT_SPLIT_MIN_RIGHT_UNITS
      && rightDur >= SCRIPT_SPLIT_MIN_RIGHT_MS
    ) {
      subSpans.push([subStart, k]);
      subStart = k + 1;
    }
  }
  subSpans.push([subStart, last]);

  for (const [chunkStart, chunkEnd] of subSpans) {
    for (let cur = chunkStart; cur <= chunkEnd; ) {
      const remDur = spanDur(cur, chunkEnd);
      const remLen = spanLen(cur, chunkEnd);
      const remUnits = spanVisual(cur, chunkEnd);
      if (
        cur === chunkEnd
        || (remDur < MAX_CUE_MS && remLen < MAX_CUE_CHARS && remUnits <= SCRIPT_MAX_READABLE_UNITS)
        || (spanChars(cur, chunkEnd) <= 5 && remLen <= MAX_CUE_CHARS)
      ) {
        emitUnits(cur, chunkEnd);
        break;
      }
      let maxCut = cur - 1, strictMaxCut = cur - 1;
      while (
        maxCut + 1 < chunkEnd
        && spanDur(cur, maxCut + 1) < MAX_CUE_MS
        && spanLen(cur, maxCut + 1) <= MAX_CUE_CHARS
        && (maxCut < cur || spanVisual(cur, maxCut + 1) <= SCRIPT_MAX_READABLE_UNITS)
      ) {
        maxCut++;
        if (spanLen(cur, maxCut) < MAX_CUE_CHARS) strictMaxCut = maxCut;
      }
      if (maxCut < cur) {
        emitUnits(cur, cur);
        cur++;
        continue;
      }

      const pieces = Math.max(
        2,
        Math.ceil(remDur / (MAX_CUE_MS - 1)),
        Math.ceil(remLen / (MAX_CUE_CHARS - 1)),
        Math.ceil(remUnits / SCRIPT_MAX_READABLE_UNITS),
      );
      const durRatio = remDur / MAX_CUE_MS;
      const lenRatio = remLen / MAX_CUE_CHARS;
      const unitRatio = remUnits / SCRIPT_MAX_READABLE_UNITS;
      const mode: "dur" | "len" | "unit" = durRatio >= lenRatio && durRatio >= unitRatio
        ? "dur"
        : lenRatio >= unitRatio
          ? "len"
          : "unit";
      const target = (mode === "dur" ? remDur : mode === "len" ? remLen : remUnits) / pieces;
      const curStartMs = units[cur]!.offsetMs;

      let bestPunct = -1, bestPunctScore = Infinity;
      let bestPlain = -1, bestPlainScore = Infinity;
      let bestSafe = -1, bestSafeScore = Infinity;
      for (let k = cur; k <= maxCut; k++) {
        const nextUnit = units[k + 1]!;
        if (nextUnit.offsetMs <= curStartMs) continue;
        const leftText = units[k]!.text, rightText = nextUnit.text;
        if (isAtomicBoundary(leftText, k > cur ? units[k - 1]!.text : "", rightText)) continue;

        const leftLen = spanLen(cur, k);
        const metric = mode === "dur" ? spanDur(cur, k) : mode === "len" ? leftLen : spanVisual(cur, k);
        const score = Math.abs(metric - target);
        if (leftLen < MAX_CUE_CHARS && score < bestSafeScore) { bestSafeScore = score; bestSafe = k; }

        const leftChars = spanChars(cur, k), rightChars = spanChars(k + 1, chunkEnd), rightDur = spanDur(k + 1, chunkEnd);
        if (leftChars < 3 || rightChars < 3 || (rightDur < 450 && rightChars <= 3)) continue;

        const isClause = CLAUSE_END_RE.test(leftText) && !(/\d,\s*$/u.test(leftText) && /^\s*\d/u.test(rightText));
        if (isClause) {
          // 允许自然标点断点恰好落在 66 字符处，避免错过句内逗号。
          if (score < bestPunctScore) { bestPunctScore = score; bestPunct = k; }
        } else if (leftLen < MAX_CUE_CHARS && score < bestPlainScore) {
          bestPlainScore = score;
          bestPlain = k;
        }
      }
      const fallbackCut = strictMaxCut >= cur ? strictMaxCut : maxCut;
      const chosen = bestPunct >= 0 ? bestPunct : bestPlain >= 0 ? bestPlain : bestSafe >= 0 ? bestSafe : fallbackCut;
      emitUnits(cur, chosen);
      cur = chosen + 1;
    }
  }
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

function lrcTimestamp(ms: number): string {
  const clamped = Math.max(0, Math.floor(ms));
  const minutes = Math.floor(clamped / 60_000);
  const seconds = Math.floor((clamped % 60_000) / 1000);
  const centiseconds = Math.floor((clamped % 1000) / 10);
  return `[${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(centiseconds).padStart(2, "0")}]`;
}

function sanitizeLrcTagValue(raw: string): string {
  return raw.replace(/[\r\n\]]+/g, " ").replace(/\s{2,}/g, " ").trim();
}

export interface SubtitleTextMetadata {
  title?: string;
  artist?: string;
}

export function subtitleText(
  cues: SubtitleCue[],
  format: "srt" | "vtt" | "lrc",
  metadata?: SubtitleTextMetadata,
): string {
  if (format === "lrc") {
    const lines: string[] = [];
    const cleanTitle = metadata?.title ? sanitizeLrcTagValue(metadata.title) : "";
    const cleanArtist = metadata?.artist ? sanitizeLrcTagValue(metadata.artist) : "";
    if (cleanTitle) lines.push(`[ti:${cleanTitle}]`);
    if (cleanArtist) lines.push(`[ar:${cleanArtist}]`);
    for (const cue of cues) {
      const body = cue.speaker ? `${cue.speaker}：${cue.text}` : cue.text;
      const flat = body.replace(/\s*\r?\n\s*/g, " ").replace(/\s{2,}/g, " ").trim();
      if (!flat) continue;
      lines.push(`${lrcTimestamp(cue.startMs)}${flat}`);
    }
    return lines.length > 0 ? `${lines.join("\n")}\n` : "";
  }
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

export interface PodcastChapterInput {
  offsetMs: number;
  title: string;
  speaker?: string | null;
}

export interface PodcastShownotesInput {
  summary?: string | null;
  chapters: readonly PodcastChapterInput[];
  highlights?: readonly string[];
}

export interface PodcastShownotesOutput {
  markdown: string;
  html: string;
}

function escapePodcastHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function formatPodcastChapterTimestamp(offsetMs: number): string {
  const totalSec = Math.floor(Math.max(0, Number.isFinite(offsetMs) ? offsetMs : 0) / 1000);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  if (totalSec >= 3600) {
    const hours = Math.floor(totalSec / 3600);
    const minutes = Math.floor((totalSec % 3600) / 60);
    const seconds = totalSec % 60;
    return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;
  }
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  return `${pad2(minutes)}:${pad2(seconds)}`;
}

/**
 * 生成小宇宙 / 喜马拉雅 / Apple Podcasts 100% 自动识别点击跳转的零漂移章节时间轴 Shownotes：
 * - `< 1 小时` 使用 `MM:SS 标题`，`>= 1 小时` 使用 `HH:MM:SS 标题`，首章固定 `00:00` 起步以激活各客户端章节跳转解析器；
 * - 同时产出干净 Markdown（供抽屉编辑与闭环播客 Web 后台预填）与转义安全的语义化 HTML（供 Podcast RSS `<content:encoded>` 直出）。
 */
export function buildPodcastShownotes(input: PodcastShownotesInput): PodcastShownotesOutput {
  const normalizedChapters = input.chapters
    .map((ch, index) => ({
      offsetMs: Math.max(0, Number.isFinite(ch.offsetMs) ? Math.floor(ch.offsetMs) : 0),
      title: ch.title.replace(/\s+/g, " ").trim(),
      speaker: ch.speaker ? ch.speaker.replace(/\s+/g, " ").trim() : "",
      index,
    }))
    .filter(ch => ch.title.length > 0)
    .sort((a, b) => a.offsetMs - b.offsetMs || a.index - b.index);

  if (normalizedChapters.length > 0 && Math.floor(normalizedChapters[0]!.offsetMs / 1000) > 0) {
    normalizedChapters.unshift({
      offsetMs: 0,
      title: "开场导览",
      speaker: "",
      index: -1,
    });
  }

  const chapterLines = normalizedChapters.map(ch => {
    const timeLabel = formatPodcastChapterTimestamp(ch.offsetMs);
    const label = ch.speaker ? `${ch.title}（${ch.speaker}）` : ch.title;
    return `${timeLabel} ${label}`;
  });

  const cleanSummary = (input.summary ?? "").replace(/\r\n?/g, "\n").trim();
  const cleanHighlights = (input.highlights ?? [])
    .map(item => item.replace(/\s+/g, " ").trim())
    .filter(item => item.length > 0);

  const mdBlocks: string[] = [];
  const htmlBlocks: string[] = [];

  if (cleanSummary) {
    mdBlocks.push(cleanSummary);
    const paragraphs = cleanSummary
      .split(/\n{2,}/)
      .map(p => p.trim())
      .filter(Boolean)
      .map(p => `<p>${escapePodcastHtml(p).replaceAll("\n", "<br />")}</p>`)
      .join("\n");
    if (paragraphs) htmlBlocks.push(paragraphs);
  }

  if (cleanHighlights.length > 0) {
    mdBlocks.push(["### 本期要点", ...cleanHighlights.map(item => `- ${item}`)].join("\n"));
    htmlBlocks.push(
      `<h3>本期要点</h3>\n<ul>\n${cleanHighlights.map(item => `  <li>${escapePodcastHtml(item)}</li>`).join("\n")}\n</ul>`,
    );
  }

  if (chapterLines.length > 0) {
    mdBlocks.push(["### 章节时间轴", ...chapterLines].join("\n"));
    htmlBlocks.push(
      `<h3>章节时间轴</h3>\n<ul>\n${chapterLines.map(line => `  <li>${escapePodcastHtml(line)}</li>`).join("\n")}\n</ul>`,
    );
  }

  return {
    markdown: mdBlocks.join("\n\n"),
    html: htmlBlocks.join("\n"),
  };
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
