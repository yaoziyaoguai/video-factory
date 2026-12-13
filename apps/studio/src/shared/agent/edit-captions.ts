import type { EditCandidate, SpeechBoundary, SubtitleCue, SubtitleTrack } from "./generated/contracts.js";

const tokenChars = /[\p{L}\p{N}]/u;
const key = (text: string) =>
  Array.from(text.normalize("NFKC").toLowerCase())
    .filter((char) => tokenChars.test(char))
    .join("");

// 保留配音原稿中的标点、空格和大小写，时间只取服务返回的边界。
export function originalWords(words: SpeechBoundary[], script: string): string[] {
  const chars = Array.from(script);
  const positions: number[] = [];
  let normalized = "";
  chars.forEach((c, i) => {
    const part = key(c);
    normalized += part;
    for (let n = 0; n < part.length; n++) positions.push(i);
  });
  // 用可逐字定位的词作锚点。数字、缩写被语音服务口语化时，中间仍取用户原稿。
  const starts = new Map<number, number>([
    [0, 0],
    [words.length, chars.length],
  ]);
  let cursor = 0;
  for (const [i, word] of words.entries()) {
    const token = key(word.text),
      found = token ? normalized.indexOf(token, cursor) : -1;
    if (found < 0) continue;
    if (i > 0) starts.set(i, positions[found]!);
    cursor = found + token.length;
    if (i + 1 < words.length && !starts.has(i + 1))
      starts.set(i + 1, positions[cursor] ?? chars.length);
  }
  const aligned = Array<string>(words.length).fill("");
  const anchors = [...starts.entries()].sort(([a], [b]) => a - b);
  for (let i = 0; i < anchors.length - 1; i++) {
    const [word, from] = anchors[i]!,
      to = anchors[i + 1]![1];
    aligned[word] = chars.slice(from, to).join("");
  }
  return aligned;
}

// null 表示没有可拆的锚。空串则有锚，但当前区间里没有独立词。
export function clipCue(cue: SubtitleCue, words: SpeechBoundary[], start: number, end: number): string | null {
  if (start >= cue.endMs || end <= cue.startMs) return "";
  if (start <= cue.startMs && end >= cue.endMs) return cue.text;
  const tokens = words.filter(w => w.offsetMs < cue.endMs && w.offsetMs + w.durationMs > cue.startMs);
  if (!tokens.length) return null;
  const labels = originalWords(tokens, cue.text);
  if (labels.some(label => !label.trim())) return null;
  return labels.filter((_, i) => {
    const w = tokens[i]!;
    const midpoint = w.offsetMs + w.durationMs / 2;
    return midpoint >= start && midpoint < end;
  }).join("").trim();
}

export type CueTrack = Pick<SubtitleTrack, "cues" | "words">;
export function captionRows(items: EditCandidate[], tracks: readonly (CueTrack | undefined)[]) {
  const cursors = new Map<number, number>();
  const unanchored = new Map<SubtitleCue, EditCandidate>();
  let issue: string | null = null;
  const rows = items.map(item => {
    const track = tracks[item.slot];
    if (!track) return item;
    const row = { ...item };
    delete row.sentence;
    let i = cursors.get(row.slot) ?? 0;
    while (track.cues[i] && track.cues[i]!.endMs <= row.startMs) i++;
    cursors.set(row.slot, i);
    const labels: string[] = [];
    for (; i < track.cues.length; i++) {
      const cue = track.cues[i]!;
      if (cue.startMs >= row.endMs) break;
      const text = clipCue(cue, track.words ?? [], row.startMs, row.endMs);
      if (text !== null) {
        if (text) labels.push(text);
        continue;
      }
      const first = unanchored.get(cue);
      if (!first) {
        if (cue.startMs < row.startMs) issue = `第 ${row.slot + 1} 份原片 ${cue.startMs}–${cue.endMs} ms 的字幕跨过范围，请扩大范围或先拆句校对。`;
        unanchored.set(cue, row);
        row.sentence ??= row.id;
        labels.push(cue.text);
      } else row.sentence = first.sentence!;
    }
    if (labels.length || row.kind === "speech" || row.sentence) {
      const nextLabel = labels.join(" ") || (row.sentence ? "同句尾音，无独立词" : "无独立词");
      // 用户先校字后，原低可信度文字被改成清晰正文时清除过期的低可信标记，保留风险重算。
      if (
        labels.length &&
        nextLabel !== item.label &&
        row.reviewHint === "low_confidence" &&
        !/[（(\[]?听不清[）)\]]?|^…+$|^\?+$|^？+$/u.test(nextLabel.trim())
      ) {
        delete row.reviewHint;
      }
      row.label = nextLabel;
      if (labels.length) row.kind = "speech";
    }
    return row;
  });
  const ends = new Map(rows.map(c => [c.slot, c.endMs]));
  for (const [cue, first] of unanchored) {
    if (cue.endMs > ends.get(first.slot)!) issue = `第 ${first.slot + 1} 份原片 ${cue.startMs}–${cue.endMs} ms 的字幕跨过范围，请扩大范围或先拆句校对。`;
  }
  return { rows, issue };
}

export function sentenceIssue(items: EditCandidate[], order: readonly string[]) {
  const index = new Map(order.map((id, i) => [id, i]));
  const previous = new Map<string, EditCandidate>();
  for (const item of items) {
    if (!item.sentence) continue;
    const prev = previous.get(item.sentence);
    previous.set(item.sentence, item);
    if (!prev) continue;
    const a = index.get(prev.id), b = index.get(item.id);
    if (a === undefined ? b !== undefined : b !== a + 1 || item.slot !== prev.slot || prev.endMs !== item.startMs)
      return `原片 ${prev.startMs / 1000} 秒附近的字幕跨过剪点，请整句操作或先拆句校对。`;
  }
  return null;
}
