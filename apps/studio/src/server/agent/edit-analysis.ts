import { spawn } from "node:child_process";
import { speechSelection } from "./speech-selection.js";
import type { EditCraftSignals, EditDecision, SpeechBoundary, SubtitleCue } from "../../shared/agent/generated/contracts.js";
import { cutCount, HIGHLIGHTS_DIALOGUE_ITEM_MAX_CHARS, wantsHighlightsDialogue, wantsTrimStaticTail } from "../../shared/agent/edit-selection.js";
import type { EditCandidate, EditJob, EditSource, ToolEditVideo } from "../../shared/agent/generated/contracts.js";
import { AgentError } from "./errors.js";
import { planDialogueRhythmCuts } from "./finishing-rhythm.js";
import { runInMediaLane } from "./local-media-scheduler.js";
import { speechCues, type SpeechTiming } from "./subtitle-track.js";

export type RequiredRanges = NonNullable<Extract<ToolEditVideo, { action: "suggest" }>["mustKeep"]>;
export type EditChoices = Pick<
  EditDecision,
  "budgetMs" | "coverage" | "complete" | "canvas" | "variant" | "semanticScope" | "asrStatus" | "asrNote" | "assembly"
> & { items: EditCandidate[]; order: string[]; summary: string; semantic: boolean };

interface AudioBucket {
  rms: number;
  zcr: number;
  highRatio: number;
  active: boolean;
}

interface AudioSummary {
  hasAudio: boolean;
  activeRatio: number;
  meanRms: number;
  rmsStd: number;
  meanZcr: number;
  meanHighRatio: number;
  envelope: number[];
  zcrContour: number[];
}

interface SceneSignature {
  id: string;
  slot: number;
  startMs: number;
  endMs: number;
  endpoints: Buffer;
  fivePoint: Buffer[];
  motionCurve: number[];
  meanMotion: number;
  peakMotion: number;
  audio: AudioSummary;
  dialogue?: string;
  audioState: NonNullable<EditCandidate["audioState"]>;
  candidate: EditCandidate;
}

// 与调用方传入的 Map<string, Buffer> 绑定，免改 edit-service 签名即可跨源共享声画局部指纹。
const richSignatureRegistry = new WeakMap<Map<string, Buffer>, Map<string, SceneSignature>>();
function richSignaturesFor(signatures: Map<string, Buffer>): Map<string, SceneSignature> {
  let table = richSignatureRegistry.get(signatures);
  if (!table) {
    table = new Map<string, SceneSignature>();
    richSignatureRegistry.set(signatures, table);
  }
  return table;
}

function formatSec(ms: number): string {
  const sec = ms / 1000;
  return Math.abs(sec - Math.round(sec)) < 0.05 ? String(Math.round(sec)) : sec.toFixed(1);
}

function sourceSpanLabel(slot: number, startMs: number, endMs: number): string {
  return `来源 ${slot + 1} · ${formatSec(startMs)}–${formatSec(endMs)} 秒`;
}

export function endsSentence(label: string) {
  return /[。！？.!?][”’"']?\s*$/u.test(label);
}

const unclearSpeechPattern = /[（(\[]?听不清[）)\]]?|^…+$|^\?+$|^？+$/u;

export function speechChoices(
  slot: number,
  source: EditSource,
  timing: SpeechTiming,
  options?: { tightenPauses?: boolean },
) {
  const cues = speechCues(timing, source.durationMs);
  const items: EditCandidate[] = [];
  const seen = new Set<string>();
  const edges = [...timing.starts.map(ms => ({ ms, start: true })), ...timing.ends.map(ms => ({ ms, start: false }))].sort((a, b) => a.ms - b.ms);
  // 仅当用户显式提出“去停顿/紧凑节奏”时，用词级节奏规划辅助识别 450–799ms 的安静气口；
  // 仍须经过 VAD 安静边界双重核验且只生成可恢复的 pause 建议项，绝不切词、不改写用户锁定或事实整句。
  const rhythmGaps: Array<{ startMs: number; endMs: number }> = [];
  if (options?.tightenPauses && source.durationMs > 0) {
    const plan = planDialogueRhythmCuts({
      durationMs: source.durationMs,
      words: timing.words,
      cues,
      maxPauseMs: 450,
      padBeforeMs: 120,
      padAfterMs: 140,
      maxSegments: 24,
    });
    for (let idx = 0; idx < plan.cuts.length - 1; idx++) {
      const gapStart = plan.cuts[idx]!.endMs;
      const gapEnd = plan.cuts[idx + 1]!.startMs;
      if (gapEnd - gapStart >= 180) rhythmGaps.push({ startMs: gapStart, endMs: gapEnd });
    }
  }
  const minQuietGapMs = options?.tightenPauses ? 450 : 800;
  let edge = 0;
  let at = 0;
  const add = (endMs: number, kind: EditCandidate["kind"], label: string, reason: string, reviewHint?: EditCandidate["reviewHint"]) => {
    if (endMs <= at) return;
    items.push({ id: `s${slot}-${at}`, slot, startMs: at, endMs, kind, label, reason, locked: false, ...(reviewHint ? { reviewHint } : {}) });
    at = endMs;
  };
  const first = cues[0].startMs;
  if (first >= 1200 && timing.starts.length && Math.abs(timing.starts[0]! - first) < 150)
    add(first - 180, "pause", "片头停顿", "首个声音与首词位置吻合，保留起音前 0.18 秒");
  for (const [i, cue] of cues.entries()) {
    const next = cues[i + 1];
    const normalized = cue.text.replace(/[\p{P}\s]/gu, "");
    const repeat = seen.has(normalized) && normalized.length >= 2;
    const doubtful =
      timing.uncertainMs?.some(at => at >= cue.startMs && at < cue.endMs) ||
      /(.{1,4})\1{2}/u.test(normalized) ||
      unclearSpeechPattern.test(cue.text.trim());
    const reviewHint = doubtful ? "low_confidence" : repeat ? "repeat" : /说错|不对|重来|我是说|呃.{0,3}呃/.test(cue.text)
      ? "correction" : /不|没有|别|没|[0-9一二三四五六七八九十百千万亿]|结论|总之/.test(cue.text) ? "fact" : undefined;
    const reason = reviewHint === "low_confidence"
      ? `识音可信度较低（${sourceSpanLabel(slot, cue.startMs, cue.endMs)}），未编造内容，请回听原片并先校字再更新依据`
      : reviewHint === "repeat" ? "疑似重复句，可能是强调，先保留"
      : reviewHint === "correction" ? "可能是口误或自我纠正，请核对"
      : reviewHint === "fact" ? "含否定、数量或结论，注意上下文" : "按识音边界分段，内容待回听";
    const voice = (endMs: number, note = reason) => add(endMs, "speech", cue.text, note, reviewHint);
    seen.add(normalized);
    const gapEnd = next?.startMs ?? source.durationMs;
    const gap = gapEnd - cue.endMs;
    // 两个词边缘都可能有短暂静音，仍须排除夹在中间、没有被转写的声音。
    while (edge < edges.length && edges[edge]!.ms <= cue.endMs - 150) edge++;
    let quiet = false;
    for (let i = edge; gap >= minQuietGapMs && i + 1 < edges.length && edges[i]!.ms < cue.endMs + 150; i++) {
      const nextEdge = edges[i + 1]!;
      if (!edges[i]!.start && nextEdge.start && Math.abs(nextEdge.ms - gapEnd) < 150) { quiet = true; break; }
    }
    const rhythmGap = quiet && gap < 800
      ? rhythmGaps.find(g => g.startMs >= cue.endMs && g.endMs <= gapEnd)
      : undefined;
    if (!next) {
      const tail = timing.ends.at(-1);
      if (gap >= 1200 && tail !== undefined && Math.abs(tail - cue.endMs) < 150) {
        voice(cue.endMs + 300, "片尾 · " + reason);
        add(source.durationMs, "pause", "片尾停顿", "最后一个词结束后未检出新的声音，保留 0.3 秒尾音");
      } else voice(source.durationMs, "片尾 · " + reason);
    } else if (quiet && gap >= 800) {
      voice(cue.endMs + 180);
      add(gapEnd - 180, "pause", "停顿", "词间无语音且音量低，前后各留 0.18 秒，若为刻意留白可恢复");
    } else if (rhythmGap) {
      voice(rhythmGap.startMs);
      add(rhythmGap.endMs, "pause", "紧凑气口停顿", "按去停顿节奏建议切出安静气口（保护完整词句），若需自然留白可恢复");
    } else if (gap >= 800) {
      voice(cue.endMs + 180);
      add(gapEnd - 180, "ambient", "现场声或留白", "没有足够静音依据，保留原声");
    } else voice(cue.endMs + Math.floor(gap / 2));
  }
  return { items, cues };
}

const AUDIO_BUCKET_MS = 100;
const AUDIO_BUCKET_SAMPLES = 800; // 8 kHz × 100 ms
const AUDIO_BUCKET_BYTES = AUDIO_BUCKET_SAMPLES * 2;
const AUDIO_ACTIVE_RMS = 0.012;

// 仅在本地提取 8 kHz 单声道短时包络/过零率特征，用于防误删不同对白与停顿对齐，绝不外发。
async function scanAudioProfile(file: string, signal: AbortSignal): Promise<AudioBucket[]> {
  const child = spawn("ffmpeg", [
    "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-threads", "2",
    "-i", file, "-vn", "-map", "0:a:0?", "-ac", "1", "-ar", "8000", "-f", "s16le", "pipe:1",
  ], { signal, stdio: ["ignore", "pipe", "ignore"] });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  const buckets: AudioBucket[] = [];
  let pending = Buffer.alloc(0);
  const consumeBucket = (buf: Buffer, offset: number, sampleCount: number) => {
    if (sampleCount <= 0) return;
    let sumSq = 0;
    let crossings = 0;
    let diffSum = 0;
    let prev = buf.readInt16LE(offset);
    for (let i = 0; i < sampleCount; i++) {
      const sample = buf.readInt16LE(offset + i * 2);
      const norm = sample / 32768;
      sumSq += norm * norm;
      if (i > 0) {
        if ((prev <= 0 && sample > 0) || (prev >= 0 && sample < 0)) crossings++;
        diffSum += Math.abs(sample - prev) / 32768;
      }
      prev = sample;
    }
    const rms = Math.sqrt(sumSq / sampleCount);
    const zcr = crossings / Math.max(1, sampleCount - 1);
    const highRatio = rms > 1e-5 ? (diffSum / Math.max(1, sampleCount - 1)) / rms : 0;
    buckets.push({ rms, zcr, highRatio, active: rms >= AUDIO_ACTIVE_RMS });
  };
  const readStream = async () => {
    for await (const chunk of child.stdout) {
      pending = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
      let offset = 0;
      while (offset + AUDIO_BUCKET_BYTES <= pending.length) {
        consumeBucket(pending, offset, AUDIO_BUCKET_SAMPLES);
        offset += AUDIO_BUCKET_BYTES;
      }
      if (offset > 0) pending = pending.subarray(offset);
    }
    if (pending.length >= AUDIO_BUCKET_BYTES / 2) consumeBucket(pending, 0, Math.floor(pending.length / 2));
  };
  try {
    const [code] = await Promise.all([closed, readStream()]);
    if (code !== 0) return [];
    applyAdaptiveAudioActivity(buckets);
    return buckets;
  } finally {
    if (child.exitCode === null && !child.killed) child.kill();
  }
}

/**
 * 仅在存在明显环境底噪且有足够动态范围（非恒定纯音/全静默）时抬高活跃门限，
 * 避免室内外平稳底噪把整条素材都判为 active、导致停顿对齐和静尾检测失效。
 */
function applyAdaptiveAudioActivity(buckets: AudioBucket[]): void {
  if (buckets.length < 10) return;
  const sorted = buckets.map(b => b.rms).sort((a, b) => a - b);
  const p15 = sorted[Math.floor((sorted.length - 1) * 0.15)]!;
  const p90 = sorted[Math.floor((sorted.length - 1) * 0.9)]!;
  if (p15 >= AUDIO_ACTIVE_RMS && p90 > p15 * 1.8) {
    const threshold = Math.max(AUDIO_ACTIVE_RMS, p15 * 1.45, p15 + (p90 - p15) * 0.16);
    for (const bucket of buckets) bucket.active = bucket.rms >= threshold;
  }
}

function normalizeDialogueForCompare(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, "");
}

function dialogueSimilarity(a: string, b: string): number {
  const na = normalizeDialogueForCompare(a);
  const nb = normalizeDialogueForCompare(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const grams = (s: string) => {
    const out = new Set<string>();
    if (s.length < 2) {
      out.add(s);
      return out;
    }
    for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
    return out;
  };
  const ga = grams(na);
  const gb = grams(nb);
  let overlap = 0;
  for (const g of ga) if (gb.has(g)) overlap++;
  const union = ga.size + gb.size - overlap;
  return union > 0 ? overlap / union : 0;
}

function formatDialogueExcerpt(cues: readonly SubtitleCue[]): string | undefined {
  let joined = "";
  for (const cue of cues) {
    const piece = cue.text.trim().replace(/\s+/g, " ");
    if (!piece) continue;
    if (!joined) joined = piece;
    else if (/[。！？；，、：…]$/.test(joined)) joined += piece;
    else joined += " " + piece;
  }
  const clean = joined.trim();
  if (!clean) return undefined;
  const chars = [...clean];
  if (chars.length <= HIGHLIGHTS_DIALOGUE_ITEM_MAX_CHARS) return clean;
  return chars.slice(0, HIGHLIGHTS_DIALOGUE_ITEM_MAX_CHARS - 1).join("") + "…";
}

function projectDialogueForRange(
  timing: SpeechTiming,
  startMs: number,
  endMs: number,
  parentEndMs: number,
  sourceDurationMs: number,
): { dialogue?: string; uncertain: boolean; straddling: boolean } {
  const usable = timing.words.filter(w => w.durationMs > 0 && w.offsetMs < sourceDurationMs && w.text.trim());
  let straddling = false;
  const selected: SpeechBoundary[] = [];
  for (const word of usable) {
    const wStart = word.offsetMs;
    const wEnd = Math.min(sourceDurationMs, word.offsetMs + word.durationMs);
    if (wEnd <= startMs || wStart >= endMs) continue;
    // 任一词明显横跨子段边界时不把大跨度整句抄入半段，防子段串字并标待核对。
    const crossesStart = wStart + 40 < startMs && wEnd - 40 > startMs;
    const crossesEnd = wStart + 40 < endMs && wEnd - 40 > endMs;
    if (crossesStart || crossesEnd) straddling = true;
    if (wStart < startMs - 250 || wEnd > endMs + 250) continue;
    const wMid = (wStart + wEnd) / 2;
    const inHalfOpen = wMid >= startMs && (wMid < endMs || (endMs === parentEndMs && wMid <= endMs));
    if (inHalfOpen) selected.push(word);
  }
  let joined = "";
  for (const word of selected) {
    const piece = word.text.trim();
    if (!piece) continue;
    if (
      joined
      && /[\p{Script=Latin}\d]$/u.test(joined)
      && /^[\p{Script=Latin}\d]/u.test(piece)
    ) {
      joined += " ";
    }
    joined += piece;
  }
  const clean = joined.trim().replace(/\s+/g, " ");
  let dialogue: string | undefined;
  if (clean) {
    const chars = [...clean];
    dialogue = chars.length <= HIGHLIGHTS_DIALOGUE_ITEM_MAX_CHARS
      ? clean
      : chars.slice(0, HIGHLIGHTS_DIALOGUE_ITEM_MAX_CHARS - 1).join("") + "…";
  }
  const uncertain = Boolean(
    straddling
    || timing.uncertainMs?.some(at => at >= startMs && at < endMs)
    || selected.some(w => unclearSpeechPattern.test(w.text.trim())),
  );
  return { ...(dialogue ? { dialogue } : {}), uncertain, straddling };
}

function resampleBins(values: readonly number[], bins: number): number[] {
  if (!values.length) return new Array<number>(bins).fill(0);
  const out: number[] = [];
  for (let b = 0; b < bins; b++) {
    const from = Math.floor((b * values.length) / bins);
    const to = Math.max(from + 1, Math.floor(((b + 1) * values.length) / bins));
    let sum = 0;
    for (let i = from; i < Math.min(values.length, to); i++) sum += values[i]!;
    out.push(sum / Math.max(1, Math.min(values.length, to) - from));
  }
  return out;
}

function summarizeAudioSegment(buckets: readonly AudioBucket[], startMs: number, endMs: number): AudioSummary {
  const from = Math.max(0, Math.floor(startMs / AUDIO_BUCKET_MS));
  const to = Math.min(buckets.length, Math.max(from + 1, Math.ceil(endMs / AUDIO_BUCKET_MS)));
  const slice = buckets.slice(from, to);
  if (!slice.length) {
    return {
      hasAudio: false,
      activeRatio: 0,
      meanRms: 0,
      rmsStd: 0,
      meanZcr: 0,
      meanHighRatio: 0,
      envelope: new Array<number>(8).fill(0),
      zcrContour: new Array<number>(8).fill(0),
    };
  }
  const active = slice.filter(b => b.active);
  const activeRatio = active.length / slice.length;
  const meanRms = slice.reduce((sum, b) => sum + b.rms, 0) / slice.length;
  const rmsStd = Math.sqrt(slice.reduce((sum, b) => sum + (b.rms - meanRms) ** 2, 0) / slice.length);
  const voiceSet = active.length ? active : slice;
  const meanZcr = voiceSet.reduce((sum, b) => sum + b.zcr, 0) / voiceSet.length;
  const meanHighRatio = voiceSet.reduce((sum, b) => sum + b.highRatio, 0) / voiceSet.length;
  const rawEnvelope = resampleBins(slice.map(b => b.rms), 8);
  const peakEnv = Math.max(0.01, ...rawEnvelope);
  const envelope = rawEnvelope.map(v => v / peakEnv);
  const zcrContour = resampleBins(slice.map(b => (b.active ? b.zcr : 0)), 8);
  return { hasAudio: true, activeRatio, meanRms, rmsStd, meanZcr, meanHighRatio, envelope, zcrContour };
}

function audioSignificantlyDiffers(a: AudioSummary, b: AudioSummary): boolean {
  if (!a.hasAudio && !b.hasAudio) return false;
  if (a.hasAudio !== b.hasAudio) return true;
  if (Math.abs(a.activeRatio - b.activeRatio) > 0.25) return true;
  if (a.activeRatio < 0.08 && b.activeRatio < 0.08) return false;
  if (Math.abs(a.meanZcr - b.meanZcr) > 0.02) return true;
  if (Math.abs(a.meanHighRatio - b.meanHighRatio) > 0.12) return true;
  if (Math.abs(a.rmsStd - b.rmsStd) > 0.025) return true;
  const rmsMax = Math.max(a.meanRms, b.meanRms);
  const rmsMin = Math.min(a.meanRms, b.meanRms);
  if (Math.abs(a.meanRms - b.meanRms) > 0.05 && rmsMax > rmsMin * 1.6) return true;
  const envDiff = a.envelope.reduce((sum, v, i) => sum + Math.abs(v - b.envelope[i]!), 0) / a.envelope.length;
  if (envDiff > 0.22) return true;
  const zcrDiff = a.zcrContour.reduce((sum, v, i) => sum + Math.abs(v - b.zcrContour[i]!), 0) / a.zcrContour.length;
  return zcrDiff > 0.022;
}

function frameDifference(a: Buffer, b: Buffer): number {
  let total = 0;
  for (let i = 0; i < a.length; i++) total += Math.abs(a[i]! - b[i]!);
  return total / a.length;
}

function frameEdgeStats(frame: Buffer): { density: number; peak: number } {
  const width = 32, height = 18;
  let sum = 0, count = 0, peak = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const v = frame[y * width + x]!;
      if (x + 1 < width) {
        const d = Math.abs(v - frame[y * width + x + 1]!);
        sum += d; count++; if (d > peak) peak = d;
      }
      if (y + 1 < height) {
        const d = Math.abs(v - frame[(y + 1) * width + x]!);
        sum += d; count++; if (d > peak) peak = d;
      }
    }
  }
  return { density: sum / Math.max(1, count), peak };
}

function motionSignificantlyDiffers(a: SceneSignature, b: SceneSignature): boolean {
  if (Math.abs(a.meanMotion - b.meanMotion) > 4) return true;
  if (Math.abs(a.peakMotion - b.peakMotion) > 10) return true;
  const curveDiff = a.motionCurve.reduce((sum, v, i) => sum + Math.abs(v - b.motionCurve[i]!), 0) / a.motionCurve.length;
  if (curveDiff > 3.5) return true;
  for (let i = 0; i < Math.min(a.fivePoint.length, b.fivePoint.length); i++) {
    if (frameDifference(a.fivePoint[i]!, b.fivePoint[i]!) > 7) return true;
  }
  return false;
}

function hasActiveAudioNear(buckets: readonly AudioBucket[], ms: number, radiusMs: number): boolean {
  if (!buckets.length) return false;
  const from = Math.max(0, Math.floor((ms - radiusMs) / AUDIO_BUCKET_MS));
  const to = Math.min(buckets.length, Math.ceil((ms + radiusMs) / AUDIO_BUCKET_MS));
  for (let i = from; i < to; i++) if (buckets[i]!.active) return true;
  return false;
}

function hasLoudBurstNear(buckets: readonly AudioBucket[], ms: number, radiusMs: number, noiseFloor: number): boolean {
  if (!buckets.length) return false;
  const floor = Math.max(AUDIO_ACTIVE_RMS * 3, noiseFloor * 2.5);
  const from = Math.max(0, Math.floor((ms - radiusMs) / AUDIO_BUCKET_MS));
  const to = Math.min(buckets.length, Math.ceil((ms + radiusMs) / AUDIO_BUCKET_MS));
  for (let i = from; i < to; i++) {
    const b = buckets[i]!;
    if (b.active && b.rms >= floor) return true;
  }
  return false;
}

function findPauseCutMs(buckets: readonly AudioBucket[], minMs: number, maxMs: number, targetMs: number): number | null {
  if (!buckets.length || maxMs <= minMs) return null;
  const from = Math.max(0, Math.floor(minMs / AUDIO_BUCKET_MS));
  const to = Math.min(buckets.length, Math.ceil(maxMs / AUDIO_BUCKET_MS));
  const candidates: number[] = [];
  let runStart = -1;
  for (let i = from; i <= to; i++) {
    const quiet = i < to && !buckets[i]!.active;
    if (quiet && runStart < 0) runStart = i;
    else if (!quiet && runStart >= 0) {
      if (i - runStart >= 2) {
        const midMs = Math.round((((runStart + i) / 2) * AUDIO_BUCKET_MS) / 250) * 250;
        if (midMs >= minMs && midMs <= maxMs) candidates.push(midMs);
      }
      runStart = -1;
    }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    const da = Math.abs(a - targetMs) - (a >= targetMs ? 125 : 0);
    const db = Math.abs(b - targetMs) - (b >= targetMs ? 125 : 0);
    return da - db || a - b;
  });
  return candidates[0]!;
}

const DEFAULT_SCENE_SOFT_WINDOW_MS = 6000;
const MIN_ADAPTIVE_SOFT_WINDOW_MS = 3000;
const MAX_ADAPTIVE_CANDIDATE_ESTIMATE = 24;

// 仅用于区分“明确不要旁白/对白的视觉任务”与真实对白需求，不影响既有本地 ASR 触发口径。
const NEGATED_DIALOGUE_PHRASE =
  /(?:不加|不要|不用|别加|别配|无需|不需要|免|无|没有)(?:[^，。！？；,.!?;]{0,12}?(?:旁白|对白|台词|口播|人声|语音))+/gu;

export function hasEffectiveHighlightsDialogueIntent(goal: string, sourceGoal?: string): boolean {
  const cleanGoal = goal.replace(NEGATED_DIALOGUE_PHRASE, "");
  const cleanSourceGoal = sourceGoal?.replace(NEGATED_DIALOGUE_PHRASE, "");
  return wantsHighlightsDialogue(cleanGoal, cleanSourceGoal);
}

/**
 * 仅针对多源无对白短片（highlights 非对白意图或本地 ASR 全量证实无词无存疑）自适应缩小软窗，使 12s 等短目标可容纳多镜（如 A-B-A）：
 * - 软窗 = clamp(3000, 6000, floor_250(targetMs / max(3, min(4, sources.length))))；
 * - 仅在至少一个来源长于 6000ms 时生效（本身 <=6s 的短镜头不强行劈碎）；
 * - 若按该软窗估算总候选数超过 24，回落 6000ms 以避免长片候选膨胀；
 * - 单源、非 highlights、存在未证无对白的对白意图或已有本地 ASR 对白/存疑时一律保持 6000ms。
 */
export function resolveVisualSoftWindowMs(params: {
  mode: EditJob["mode"];
  sources: ReadonlyArray<Pick<EditSource, "durationMs">>;
  targetMs: number;
  dialogueIntent: boolean;
  hasAsrDialogue?: boolean;
}): number {
  const { mode, sources, targetMs, dialogueIntent, hasAsrDialogue = false } = params;
  if (mode !== "highlights" || sources.length < 2 || dialogueIntent || hasAsrDialogue) {
    return DEFAULT_SCENE_SOFT_WINDOW_MS;
  }
  if (!Number.isFinite(targetMs) || targetMs <= 0) {
    return DEFAULT_SCENE_SOFT_WINDOW_MS;
  }
  if (!sources.some(source => source.durationMs > DEFAULT_SCENE_SOFT_WINDOW_MS)) {
    return DEFAULT_SCENE_SOFT_WINDOW_MS;
  }
  const slots = Math.max(3, Math.min(4, sources.length));
  const aligned = Math.floor(targetMs / slots / 250) * 250;
  const windowMs = Math.max(MIN_ADAPTIVE_SOFT_WINDOW_MS, Math.min(DEFAULT_SCENE_SOFT_WINDOW_MS, aligned));
  if (windowMs >= DEFAULT_SCENE_SOFT_WINDOW_MS) {
    return DEFAULT_SCENE_SOFT_WINDOW_MS;
  }
  const estimatedCandidates = sources.reduce(
    (sum, source) => sum + Math.max(1, Math.ceil(Math.max(0, source.durationMs) / windowMs)),
    0,
  );
  return estimatedCandidates > MAX_ADAPTIVE_CANDIDATE_ESTIMATE ? DEFAULT_SCENE_SOFT_WINDOW_MS : windowMs;
}

export interface SceneChoicesOptions {
  /**
   * 仅多段剧情实拍最后来源且未明确要求立即结束/去掉退场时启用：
   * 若末个带对白切点过紧（末词后 <300ms）且紧邻同源长无词自然动作段、无安全风险，
   * 仅将该单个切点顺延至末词后约 0.6–0.8s，不改动全片其他边界并保持动作段可单独选。
   */
  finalDialogueBreath?: {
    maxSegmentDurationMs?: number;
    protectedRanges?: ReadonlyArray<{ startMs: number; endMs: number }>;
  };
  /** 仅多源无对白短片使用的自适应软窗（3000–6000ms，250ms 对齐）；缺省或本源含本地对白时保持 6000ms。 */
  softWindowMs?: number;
}

// 低分辨率逐窗扫描配合本地音量/停顿及可选本地识音特征；绝不将对白原文写入 label 或 reason。
export async function sceneChoices(
  file: string,
  slot: number,
  source: EditSource,
  signatures: Map<string, Buffer>,
  signal: AbortSignal,
  progress: (ms: number) => void,
  speechTiming?: SpeechTiming,
  options?: SceneChoicesOptions,
) {
  // 视频抽帧与音频包络扫描分阶段串行进入统一 ffmpeg 媒体通道，避免单次分析并发拉起两个 FFmpeg 进程争抢内存与 CPU。
  const allFrames: Buffer[] = [];
  await runInMediaLane("ffmpeg", async () => {
    const child = spawn("ffmpeg", ["-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file,pipe", "-threads", "2", "-i", file,
      "-an", "-vf", "fps=4,scale=32:18:flags=area,format=gray", "-f", "rawvideo", "pipe:1"], { signal, stdio: ["ignore", "pipe", "ignore"] });
    const closed = new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
    let pending = Buffer.alloc(0);
    const scanFrames = async () => {
      for await (const chunk of child.stdout) {
        pending = Buffer.concat([pending, chunk]);
        while (pending.length >= 576) {
          const current = pending.subarray(0, 576);
          pending = pending.subarray(576);
          const ms = allFrames.length * 250;
          if (ms >= source.durationMs) break;
          allFrames.push(Buffer.from(current));
          if (allFrames.length % 40 === 0) progress(ms);
          if (allFrames.length > 48_000) throw new AgentError("INVALID_INPUT", "镜头过多，请按事件拆分原片再分析。");
        }
      }
    };
    try {
      const [code] = await Promise.all([closed, scanFrames()]);
      if (code !== 0 || pending.length) throw new AgentError("INVALID_INPUT", "镜头扫描没有完整结束，请核对原片。");
    } finally { if (child.exitCode === null && !child.killed) child.kill(); }
  }, signal);

  const audioBuckets: AudioBucket[] = source.hasAudio
    ? await runInMediaLane("ffmpeg", () => scanAudioProfile(file, signal), signal)
    : [];

  if (!allFrames.length) throw new AgentError("INVALID_INPUT", `第 ${slot + 1} 个视频没有可分析的画面。`);

  const hasAsr = speechTiming !== undefined;
  const usableWords = speechTiming?.words.filter(w => w.durationMs > 0 && w.offsetMs < source.durationMs && w.text.trim()) ?? [];
  const dialogueCues: SubtitleCue[] = usableWords.length ? speechCues(speechTiming!, source.durationMs) : [];
  const hasSpokenWordNear = (ms: number, radiusMs: number) =>
    usableWords.some(w => w.offsetMs <= ms + radiusMs && w.offsetMs + w.durationMs >= ms - radiusMs)
    || dialogueCues.some(c => c.startMs <= ms + radiusMs && c.endMs >= ms - radiusMs);
  const cueContaining = (ms: number) => dialogueCues.find(c => c.startMs + 80 < ms && ms < c.endMs - 80);
  const audioNoiseFloor = audioBuckets.length
    ? [...audioBuckets.map(b => b.rms)].sort((a, b) => a - b)[Math.floor((audioBuckets.length - 1) * 0.15)]!
    : 0;
  // 本源有效语音参考能量：供首词前导核验区分环境底噪/短瞬态碰撞与持续未转写人声。
  const sourceSpeechRefRms = (() => {
    if (!audioBuckets.length || !usableWords.length) return 0;
    const samples: number[] = [];
    for (const w of usableWords) {
      const from = Math.max(0, Math.floor(w.offsetMs / AUDIO_BUCKET_MS));
      const to = Math.min(audioBuckets.length, Math.max(from + 1, Math.ceil((w.offsetMs + w.durationMs) / AUDIO_BUCKET_MS)));
      for (let i = from; i < to; i++) samples.push(audioBuckets[i]!.rms);
    }
    if (!samples.length) return 0;
    samples.sort((a, b) => a - b);
    return samples[Math.floor((samples.length - 1) * 0.5)]!;
  })();

  const classifyWindowMotion = (fromMs: number, toMs: number): "still" | "gentle" | "active" => {
    if (toMs <= fromMs || frameDiffs.length <= 1) return "still";
    const fromIdx = Math.max(1, Math.floor(fromMs / 250) + 1);
    const toIdx = Math.min(frameDiffs.length, Math.max(fromIdx, Math.ceil(toMs / 250)));
    const slice = frameDiffs.slice(fromIdx, toIdx);
    if (!slice.length) return "still";
    const mean = slice.reduce((sum, d) => sum + d, 0) / slice.length;
    const peak = Math.max(...slice);
    const highCount = slice.filter(d => d >= 3.0).length;
    if (peak >= 5.5 && (mean >= 2.2 || highCount >= 2)) return "active";
    if (peak >= 1.6 || mean >= 0.9) return "gentle";
    return "still";
  };

  /**
   * 联合 ASR 词界与相对人声能量计算段首安全前导时长（已扣 >=150ms 护词余量）：
   * - 容忍环境底噪、早起 VAD 和 <=200ms 短碰撞声；
   * - 拦截跨入段首的词、首词前 150ms 护词区、以及 >=300ms 持续达到人声能级的未转写声音；
   * - 有音轨但无本地 ASR 时不虚报前导（返回 undefined）。
   */
  const computeSpeechLeadInMs = (
    segStart: number,
    segEnd: number,
    segWords: readonly SpeechBoundary[],
  ): number | undefined => {
    if (!source.hasAudio) return segEnd - segStart;
    if (!hasAsr) return undefined;
    // 若有词从段前横跨进段首，段首即在说话，不可作前导。
    if (segWords.some(w => w.offsetMs < segStart && w.offsetMs + w.durationMs > segStart + 40)) {
      return 0;
    }
    const inSegWords = segWords.filter(w => w.offsetMs >= segStart);
    let wordCapMs = inSegWords.length > 0
      ? Math.max(segStart, Math.min(...inSegWords.map(w => w.offsetMs)) - 150)
      : segEnd;
    // 若存疑时间戳落在首词之前且位于段内，同样保守停在其前 150ms。
    for (const at of speechTiming?.uncertainMs ?? []) {
      if (at >= segStart && at < wordCapMs) {
        wordCapMs = Math.max(segStart, at - 150);
      }
    }
    if (wordCapMs <= segStart) return 0;

    let safeEndMs = wordCapMs;
    if (audioBuckets.length > 0) {
      let segSpeechRms = sourceSpeechRefRms;
      if (inSegWords.length > 0) {
        const segSamples: number[] = [];
        for (const w of inSegWords) {
          const from = Math.max(0, Math.floor(w.offsetMs / AUDIO_BUCKET_MS));
          const to = Math.min(audioBuckets.length, Math.max(from + 1, Math.ceil((w.offsetMs + w.durationMs) / AUDIO_BUCKET_MS)));
          for (let i = from; i < to; i++) segSamples.push(audioBuckets[i]!.rms);
        }
        if (segSamples.length) {
          segSamples.sort((a, b) => a - b);
          segSpeechRms = Math.max(segSamples[Math.floor((segSamples.length - 1) * 0.5)]!, sourceSpeechRefRms * 0.7);
        }
      }
      const vocalThreshold = Math.max(
        AUDIO_ACTIVE_RMS * 1.8,
        audioNoiseFloor * 2.2,
        segSpeechRms > 0 ? segSpeechRms * 0.42 : AUDIO_ACTIVE_RMS * 3,
      );
      const fromBucket = Math.max(0, Math.floor(segStart / AUDIO_BUCKET_MS));
      const toBucket = Math.min(audioBuckets.length, Math.floor(wordCapMs / AUDIO_BUCKET_MS));
      let consecVocal = 0;
      for (let b = fromBucket; b < toBucket; b++) {
        if (audioBuckets[b]!.rms >= vocalThreshold) {
          consecVocal++;
          // 连续 >=3 桶（>=300ms）达到人声能级视为持续未转写语音/呼喊；1-2 桶短碰撞/底噪放行。
          if (consecVocal >= 3) {
            const burstStartMs = (b - 2) * AUDIO_BUCKET_MS;
            safeEndMs = Math.min(safeEndMs, Math.max(segStart, burstStartMs - 100));
            break;
          }
        } else {
          consecVocal = 0;
        }
      }
    }
    return Math.max(0, Math.floor(safeEndMs - segStart));
  };

  // 检测活跃内容后的长静止空尾：
  // - 有本地 ASR 时采用 1 秒（4 帧）保守运动窗口容许手持微抖（如均差 0.8–1.6、偶发单帧 >=1.5），
  //   并与无词 + 低声能共同核验；退场实动（单帧 >=3.0 或窗口均差 >=1.8 或持续高帧差）与末尾短词均完整保护。
  // - 无 ASR 沿用原逐帧阈值，不影响非 ASR 既定切点。
  const frameDiffs = allFrames.map((f, i) => (i === 0 ? 0 : frameDifference(f, allFrames[i - 1]!)));
  let tailSplitMs: number | null = null;
  if (source.durationMs >= 4000 && allFrames.length >= 16) {
    let lastActiveIdx = allFrames.length - 1;
    while (lastActiveIdx > 0) {
      const ms = lastActiveIdx * 250;
      let moving: boolean;
      if (hasAsr) {
        const winEnd = Math.min(frameDiffs.length, lastActiveIdx + 4);
        const winStart = Math.max(1, winEnd - 4);
        const win = frameDiffs.slice(winStart, winEnd);
        const winMean = win.reduce((sum, d) => sum + d, 0) / Math.max(1, win.length);
        const sustainedHigh = win.filter(d => d >= 1.65).length >= 3;
        moving = frameDiffs[lastActiveIdx]! >= 3.0 || winMean >= 1.8 || sustainedHigh;
      } else {
        moving = frameDiffs[lastActiveIdx]! >= 1.5;
      }
      const sounding = hasAsr
        ? hasSpokenWordNear(ms, 250) || (audioBuckets.length > 0 && hasLoudBurstNear(audioBuckets, ms, 125, audioNoiseFloor))
        : audioBuckets.length > 0 && hasActiveAudioNear(audioBuckets, ms, 125);
      if (moving || sounding) break;
      lastActiveIdx--;
    }
    const quietTailStartMs = (lastActiveIdx + 1) * 250;
    const hadPriorActivity =
      frameDiffs.slice(1, lastActiveIdx + 1).some(d => d >= 3.0) ||
      dialogueCues.some(c => c.endMs <= quietTailStartMs + 250) ||
      (audioBuckets.length > 0 && summarizeAudioSegment(audioBuckets, 0, quietTailStartMs).activeRatio >= 0.15);
    if (hadPriorActivity && source.durationMs - quietTailStartMs >= 2000) {
      const candidateTail = Math.min(source.durationMs - 1500, Math.round((quietTailStartMs + 250) / 250) * 250);
      const tailAudioQuiet = !hasAsr || !audioBuckets.length
        || summarizeAudioSegment(audioBuckets, candidateTail, source.durationMs).meanRms
          <= Math.max(AUDIO_ACTIVE_RMS * 2.5, audioNoiseFloor * 2.0);
      if (
        candidateTail >= 750
        && source.durationMs - candidateTail >= 1500
        && !hasSpokenWordNear(candidateTail, 150)
        && tailAudioQuiet
      ) {
        tailSplitMs = candidateTail;
      }
    }
  }

  const richTable = richSignaturesFor(signatures);
  const items: EditCandidate[] = [];
  const cuts: Array<{ startMs: number; endMs: number; crossedAudioStart: boolean; crossedAudioEnd: boolean; staticTail: boolean }> = [];

  let startMs = 0;
  let prevCrossedAudio = false;
  const activeLimitMs = tailSplitMs ?? source.durationMs;

  const findCueGapCutMs = (minMs: number, maxMs: number, targetMs: number): number | null => {
    if (!dialogueCues.length || maxMs <= minMs) return null;
    const candidates: number[] = [];
    for (let idx = 0; idx < dialogueCues.length; idx++) {
      const cue = dialogueCues[idx]!;
      const next = dialogueCues[idx + 1];
      const maxEdge = next ? Math.max(cue.endMs, next.startMs - 100) : activeLimitMs;
      const snapped = Math.min(maxEdge, Math.round((cue.endMs + 180) / 250) * 250);
      if (snapped >= minMs && snapped <= maxMs && !cueContaining(snapped)) {
        candidates.push(snapped);
      }
    }
    if (!candidates.length) return null;
    candidates.sort((a, b) => Math.abs(a - targetMs) - Math.abs(b - targetMs) || a - b);
    return candidates[0]!;
  };

  // 仅在无本地对白且无存疑语音时间戳时采用调用方传入的短片自适应软窗；含对白或存疑语音一律保持 6000ms 与既有停顿半径。
  const hasUncertainSpeech = Boolean(speechTiming?.uncertainMs?.length);
  const softWindowMs =
    dialogueCues.length === 0 && !hasUncertainSpeech && options?.softWindowMs !== undefined && Number.isFinite(options.softWindowMs)
      ? Math.max(
        MIN_ADAPTIVE_SOFT_WINDOW_MS,
        Math.min(DEFAULT_SCENE_SOFT_WINDOW_MS, Math.floor(options.softWindowMs / 250) * 250),
      )
      : DEFAULT_SCENE_SOFT_WINDOW_MS;
  const pauseSearchRadiusMs =
    softWindowMs === DEFAULT_SCENE_SOFT_WINDOW_MS
      ? 1750
      : Math.floor((softWindowMs * 0.25) / 250) * 250;

  while (startMs < activeLimitMs) {
    const startIdx = Math.min(allFrames.length - 1, Math.floor(startMs / 250));
    let cutMs = activeLimitMs;
    let crossedAudio = false;

    // 1. 先检查画面突变切点（>42），并跳过单帧 250ms 闪白/快速转场帧。
    const softMaxMs = Math.min(activeLimitMs, startMs + softWindowMs + pauseSearchRadiusMs);
    for (let i = startIdx + 1; i < allFrames.length; i++) {
      const ms = i * 250;
      if (ms >= activeLimitMs) break;
      if (ms - startMs < 750) continue;
      if (activeLimitMs - ms < 500) break;
      if (frameDiffs[i]! > 42) {
        let settledMs = ms;
        if (i + 1 < allFrames.length && (i + 1) * 250 <= activeLimitMs - 500 && frameDiffs[i + 1]! > 42) {
          settledMs = (i + 1) * 250;
        }
        cutMs = settledMs;
        if (dialogueCues.length > 0 && cueContaining(settledMs)) crossedAudio = true;
        break;
      }
      if (ms - startMs >= softWindowMs) {
        // 2. 软窗：有本地对白时恒为 6 秒并优先避开句内硬切（最多放宽到 10 秒以保全完整句），再回退到停顿对齐。
        if (dialogueCues.length > 0) {
          const activeCue = cueContaining(ms);
          if (activeCue) {
            const cueIndex = dialogueCues.indexOf(activeCue);
            const nextCue = dialogueCues[cueIndex + 1];
            const afterCap = nextCue ? Math.max(activeCue.endMs, nextCue.startMs - 80) : activeLimitMs;
            const after = Math.min(activeLimitMs, afterCap, Math.round((activeCue.endMs + 180) / 250) * 250);
            const before = Math.max(startMs + 1500, Math.round((activeCue.startMs - 150) / 250) * 250);
            if (
              after - startMs <= 10_000
              && after - startMs >= 750
              && (activeLimitMs - after === 0 || activeLimitMs - after >= 500)
              && !cueContaining(after)
            ) {
              cutMs = after;
            } else if (before < ms && before - startMs >= 1500 && !cueContaining(before)) {
              cutMs = before;
            } else {
              cutMs = ms;
              crossedAudio = true;
            }
            break;
          }
          const cueGap = findCueGapCutMs(startMs + 4250, Math.min(activeLimitMs - 500, softMaxMs), startMs + 6000);
          if (cueGap !== null) {
            cutMs = cueGap;
            break;
          }
        }
        if (audioBuckets.length > 0 && hasActiveAudioNear(audioBuckets, ms, 200)) {
          const snapped = findPauseCutMs(
            audioBuckets,
            Math.max(startMs + 1500, startMs + softWindowMs - pauseSearchRadiusMs),
            Math.min(activeLimitMs - 500, softMaxMs),
            startMs + softWindowMs,
          );
          if (snapped !== null && (!dialogueCues.length || !cueContaining(snapped))) {
            cutMs = snapped;
          } else {
            cutMs = ms;
            // 仅对切点附近存在明显幅度起伏的动态连续音频标待核对；纯音/平稳底噪不误报边界风险。
            const localAudio = summarizeAudioSegment(audioBuckets, Math.max(startMs, ms - 1000), Math.min(activeLimitMs, ms + 1000));
            const relativeModulation = localAudio.rmsStd / Math.max(localAudio.meanRms, 1e-4);
            if (localAudio.activeRatio >= 0.6 && localAudio.rmsStd >= 0.015 && relativeModulation >= 0.08) {
              crossedAudio = true;
            }
          }
        } else {
          cutMs = ms;
        }
        break;
      }
    }

    cuts.push({
      startMs,
      endMs: cutMs,
      crossedAudioStart: prevCrossedAudio,
      crossedAudioEnd: crossedAudio,
      staticTail: false,
    });
    prevCrossedAudio = crossedAudio;
    startMs = cutMs;
    if (cuts.length > 2000) throw new AgentError("INVALID_INPUT", "镜头过多，请按事件拆分原片再分析。");
  }

  if (tailSplitMs !== null && tailSplitMs < source.durationMs) {
    cuts.push({
      startMs: tailSplitMs,
      endMs: source.durationMs,
      crossedAudioStart: false,
      crossedAudioEnd: false,
      staticTail: true,
    });
  }

  // 在已有较长对白候选（>=5s）内部，至多针对 1 处间隔补留可选边界（两侧及孤立动作段均 >=1.5s），方便模型/用户保留对白同时删去无词/重复动作；不普遍碎切：
  // 1) 短/中句隙（220ms–1.8s）：沿用低声能句隙中点 + 句隙后明显动作上升；
  // 2) 长无词间隙（>=1.8s，含末句后至段尾）：用可靠句尾留白作左边界（不盲取中点），核验音量显著下降、全程无词且后段存在真实持续动作（动作可早于句尾开始）；
  //    若下一句也落在当前初切段内且下句前安全留白可满足两侧/动作段均 >=1.5s 且安全避开词/句/声能，则在同一次长间隔补右边界将中间动作单独分段；否则保守不切右边界。
  const refinedCuts: typeof cuts = [];
  for (const segment of cuts) {
    if (segment.staticTail || !hasAsr || dialogueCues.length === 0 || segment.endMs - segment.startMs < 5000) {
      refinedCuts.push(segment);
      continue;
    }
    let bestSplits: number[] | null = null;
    let bestScore = 0;

    // 路径 1：短/中句隙（保持原有行为，避免破坏已验证的短停顿动作上升切点）。
    for (let idx = 0; idx < dialogueCues.length - 1; idx++) {
      const prevCue = dialogueCues[idx]!;
      const nextCue = dialogueCues[idx + 1]!;
      const gapStart = prevCue.endMs;
      const gapEnd = nextCue.startMs;
      const gapMs = gapEnd - gapStart;
      if (gapMs < 220 || gapMs >= 1800) continue;
      const gapMid = Math.round((gapStart + gapEnd) / 2);
      const snapped = Math.round(gapMid / 250) * 250;
      const candidateMs = snapped >= gapStart && snapped <= gapEnd ? snapped : gapMid;
      if (candidateMs - segment.startMs < 1500 || segment.endMs - candidateMs < 1500) continue;
      if (cueContaining(candidateMs)) continue;

      // 核验句隙处确实存在低声能谷值（或足够长停顿）。
      let lowEnergyGap = gapMs >= 320;
      if (audioBuckets.length > 0) {
        const prevAudio = summarizeAudioSegment(audioBuckets, Math.max(segment.startMs, gapStart - 1200), gapStart);
        const gapAudio = summarizeAudioSegment(audioBuckets, gapStart, gapEnd);
        if (gapAudio.activeRatio <= 0.5 || (prevAudio.meanRms > 1e-4 && gapAudio.meanRms <= prevAudio.meanRms * 0.65)) {
          lowEnergyGap = true;
        }
      }
      if (!lowEnergyGap) continue;

      // 核验句隙之后 2.25 秒内出现明显动作上升（远超轻微相机抖动）。
      const preFrom = Math.max(1, Math.floor(Math.max(segment.startMs, candidateMs - 2000) / 250));
      const preTo = Math.min(frameDiffs.length, Math.max(preFrom + 1, Math.floor(candidateMs / 250)));
      const postFrom = Math.min(frameDiffs.length - 1, Math.max(1, Math.ceil(candidateMs / 250)));
      const postTo = Math.min(frameDiffs.length, Math.max(postFrom + 1, Math.ceil(Math.min(segment.endMs, candidateMs + 2250) / 250)));
      const preSlice = frameDiffs.slice(preFrom, preTo);
      const postSlice = frameDiffs.slice(postFrom, postTo);
      if (!preSlice.length || !postSlice.length) continue;
      const preMean = preSlice.reduce((sum, d) => sum + d, 0) / preSlice.length;
      const postMean = postSlice.reduce((sum, d) => sum + d, 0) / postSlice.length;
      const postPeak = Math.max(...postSlice);
      const clearMotionRise = postPeak >= 8 && (postMean >= preMean + 2.5 || postPeak >= Math.max(8, preMean * 2.2));
      if (!clearMotionRise) continue;

      const score = postPeak - preMean + Math.max(0, postMean - preMean);
      if (score > bestScore) {
        bestScore = score;
        bestSplits = [candidateMs];
      }
    }

    // 路径 2：长无词间隙句尾留白边界（每段至多选 1 组长间隔；仅在有音轨且能核验音量显著下降 + 无词 + 后段真实持续动作时触发）。
    if (bestSplits === null && source.hasAudio && audioBuckets.length > 0) {
      for (let idx = 0; idx < dialogueCues.length; idx++) {
        const prevCue = dialogueCues[idx]!;
        if (prevCue.endMs <= segment.startMs || prevCue.startMs >= segment.endMs) continue;
        // 仅对起点完整落在本段内的句子建立句尾边界，避免误用前段拖入的尾音。
        if (prevCue.startMs < segment.startMs - 150) continue;
        const nextCue = dialogueCues[idx + 1];
        const gapStart = prevCue.endMs;
        const gapEnd = nextCue ? nextCue.startMs : source.durationMs;
        const gapMs = gapEnd - gapStart;
        if (gapMs < 1800) continue;

        const cueWords = usableWords.filter(w => {
          const wMid = w.offsetMs + w.durationMs / 2;
          return wMid >= prevCue.startMs - 50 && wMid <= prevCue.endMs + 50;
        });
        const firstWordStartMs = cueWords.length > 0
          ? Math.min(...cueWords.map(w => w.offsetMs))
          : prevCue.startMs;
        const lastWordEndMs = cueWords.length > 0
          ? Math.max(...cueWords.map(w => Math.min(source.durationMs, w.offsetMs + w.durationMs)))
          : prevCue.endMs;

        // 锚定在末词后 >=150ms 且 VAD cue 结束后 >100ms（避免被 hasSpokenWordNear(100) 包含式拦截）的 250ms 帧网格上。
        const rawAnchor = Math.max(lastWordEndMs + 150, prevCue.endMs + 101);
        const candidateMs = Math.ceil(rawAnchor / 250) * 250;
        const postGapEnd = Math.min(segment.endMs, gapEnd);

        // postGapEnd = min(segment.endMs, gapEnd)，故 postGapEnd - candidateMs >= 1500 同时保证右侧与距下句起音均充足。
        if (candidateMs - segment.startMs < 1500 || postGapEnd - candidateMs < 1500) continue;
        if (cueContaining(candidateMs) || hasSpokenWordNear(candidateMs, 100)) continue;

        // 当下一句也落在当前初切段内时，尝试在下句前安全留白处补右边界，把中间动作单独分段；不安全或尾句过短则保守不切右边界。
        let rightCutMs: number | null = null;
        if (nextCue && nextCue.startMs < segment.endMs) {
          const nextCueWords = usableWords.filter(w => {
            const wMid = w.offsetMs + w.durationMs / 2;
            return wMid >= nextCue.startMs - 50 && wMid <= nextCue.endMs + 50;
          });
          const nextFirstWordStartMs = nextCueWords.length > 0
            ? Math.min(...nextCueWords.map(w => w.offsetMs))
            : nextCue.startMs;
          const rawRightAnchor = Math.min(nextFirstWordStartMs - 150, nextCue.startMs - 101);
          const rightCandidateMs = Math.floor(rawRightAnchor / 250) * 250;
          if (
            rightCandidateMs - candidateMs >= 1500
            && segment.endMs - rightCandidateMs >= 1500
            && !cueContaining(rightCandidateMs)
            && !hasSpokenWordNear(rightCandidateMs, 100)
          ) {
            rightCutMs = rightCandidateMs;
          }
        }

        if (usableWords.some(w => w.offsetMs + w.durationMs > candidateMs + 50 && w.offsetMs < postGapEnd - 50)) continue;

        // 用真实词区间衡量前句音量，并核验切点及整个无词段音量显著下降，拦截连续高能量无词/ASR 漏词。
        const speechStartMs = Math.max(segment.startMs, firstWordStartMs);
        const speechEndMs = Math.max(speechStartMs + 200, Math.min(candidateMs, lastWordEndMs));
        const prevAudio = summarizeAudioSegment(audioBuckets, speechStartMs, speechEndMs);
        if (prevAudio.meanRms < AUDIO_ACTIVE_RMS) continue;
        const postAudio = summarizeAudioSegment(audioBuckets, candidateMs, postGapEnd);
        const edgeAudio = summarizeAudioSegment(audioBuckets, candidateMs, Math.min(postGapEnd, candidateMs + 600));
        const bucketFrom = Math.max(0, Math.floor(candidateMs / AUDIO_BUCKET_MS));
        const bucketTo = Math.min(audioBuckets.length, Math.ceil(postGapEnd / AUDIO_BUCKET_MS));
        const loudBuckets = audioBuckets
          .slice(bucketFrom, bucketTo)
          .filter(b => b.rms >= prevAudio.meanRms * 0.55).length;
        const clearVolumeDrop =
          postAudio.meanRms <= prevAudio.meanRms * 0.45
          && postAudio.activeRatio <= 0.30
          && edgeAudio.meanRms <= prevAudio.meanRms * 0.55
          && edgeAudio.activeRatio <= 0.35
          && loudBuckets < 3;
        if (!clearVolumeDrop) continue;

        if (rightCutMs !== null && nextCue) {
          // 补右边界前额外确认右切点前 600ms 同样安静，不切进下句提前起音/吸气声。
          const rightEdgeAudio = summarizeAudioSegment(audioBuckets, Math.max(candidateMs, rightCutMs - 600), rightCutMs);
          const nextSpeechEnd = Math.min(segment.endMs, Math.max(nextCue.startMs + 200, nextCue.endMs));
          const nextAudio = summarizeAudioSegment(audioBuckets, nextCue.startMs, nextSpeechEnd);
          const rightEdgeQuiet =
            rightEdgeAudio.meanRms <= prevAudio.meanRms * 0.55
            && rightEdgeAudio.activeRatio <= 0.35
            && (nextAudio.meanRms < AUDIO_ACTIVE_RMS || rightEdgeAudio.meanRms <= nextAudio.meanRms * 0.55);
          if (!rightEdgeQuiet) rightCutMs = null;
        }

        // 严格检测切点之后的无词区间是否存在真实持续动作：至少 3 个帧差 >=3.0 且峰值 >=6.0，彻底排除微抖与单帧亮闪（至多产生 2 个高差值）。
        const motionEndMs = rightCutMs ?? postGapEnd;
        const postFrom = Math.min(frameDiffs.length - 1, Math.max(1, Math.floor(candidateMs / 250) + 1));
        const postTo = Math.min(frameDiffs.length, Math.max(postFrom, Math.floor(motionEndMs / 250)));
        const postSlice = frameDiffs.slice(postFrom, postTo);
        if (postSlice.length < 4) continue;
        const postMean = postSlice.reduce((sum, d) => sum + d, 0) / postSlice.length;
        const postPeak = Math.max(...postSlice);
        const activeMotionFrames = postSlice.filter(d => d >= 3.0).length;
        const hasRealAction = postPeak >= 6.0 && activeMotionFrames >= 3;
        if (!hasRealAction) continue;

        const score = postPeak + postMean + (motionEndMs - candidateMs) / 1000;
        if (score > bestScore) {
          bestScore = score;
          bestSplits = rightCutMs !== null ? [candidateMs, rightCutMs] : [candidateMs];
        }
      }
    }
    if (bestSplits !== null) {
      const points = [segment.startMs, ...bestSplits, segment.endMs];
      for (let i = 0; i < points.length - 1; i++) {
        refinedCuts.push({
          startMs: points[i]!,
          endMs: points[i + 1]!,
          crossedAudioStart: i === 0 ? segment.crossedAudioStart : false,
          crossedAudioEnd: i === points.length - 2 ? segment.crossedAudioEnd : false,
          staticTail: false,
        });
      }
    } else {
      refinedCuts.push(segment);
    }
  }

  const overlappingCuesFor = (segment: { startMs: number; endMs: number }) =>
    dialogueCues.filter(cue => {
      const overlap = Math.min(segment.endMs, cue.endMs) - Math.max(segment.startMs, cue.startMs);
      const midCue = (cue.startMs + cue.endMs) / 2;
      return overlap >= Math.min(200, Math.max(1, (cue.endMs - cue.startMs) * 0.5)) || (midCue >= segment.startMs && midCue < segment.endMs);
    });

  // 仅多段剧情实拍最后来源：若末个带对白切点过紧（末词后 0..299ms）且紧邻同源长无词自然动作段，
  // 在约束投影与模型判断前顺延该单个切点约 0.6–0.8s 自然收尾，同时保持动作段独立可选且绝不改动其他边界。
  const applyFinalDialogueBreath = () => {
    const breath = options?.finalDialogueBreath;
    if (!breath || !hasAsr || dialogueCues.length === 0 || refinedCuts.length < 2) return;
    // 用户已在本来源指定精确必留区间时保守保持原切点，避免扰动必留切分或在窄预算下挤占同源无声必留时长。
    if (breath.protectedRanges?.length) return;
    let lastSpokenIdx = -1;
    let sameSourcePriorSpokenMs = 0;
    const hasDialogueByCut = refinedCuts.map(seg => Boolean(formatDialogueExcerpt(overlappingCuesFor(seg))));
    for (let i = 0; i < hasDialogueByCut.length; i++) {
      if (hasDialogueByCut[i]) lastSpokenIdx = i;
    }
    if (lastSpokenIdx < 0 || lastSpokenIdx + 1 >= refinedCuts.length) return;
    for (let i = 0; i < lastSpokenIdx; i++) {
      if (hasDialogueByCut[i]) sameSourcePriorSpokenMs += refinedCuts[i]!.endMs - refinedCuts[i]!.startMs;
    }

    const spokenSeg = refinedCuts[lastSpokenIdx]!;
    const nextSeg = refinedCuts[lastSpokenIdx + 1]!;
    if (spokenSeg.staticTail || nextSeg.staticTail || nextSeg.startMs !== spokenSeg.endMs) return;
    const hasLaterWords = usableWords.some(w => w.offsetMs >= spokenSeg.endMs - 40)
      || dialogueCues.some(c => c.startMs >= spokenSeg.endMs - 40);
    if (hasLaterWords) return;

    const segWords = usableWords.filter(w => w.offsetMs + w.durationMs > spokenSeg.startMs && w.offsetMs < spokenSeg.endMs);
    if (!segWords.length) return;
    const lastWordEndMs = Math.max(...segWords.map(w => Math.min(source.durationMs, w.offsetMs + w.durationMs)));
    const currentTailMs = spokenSeg.endMs - lastWordEndMs;
    // currentTailMs < 0 说明词界已跨过原切点（异常重叠），保守不顺延；>= 300ms 已有足够收气，无需移动。
    if (currentTailMs < 0 || currentTailMs >= 300) return;

    const desiredEnd = Math.round((lastWordEndMs + 700) / 250) * 250;
    const budgetLimit = breath.maxSegmentDurationMs !== undefined
      ? spokenSeg.startMs + Math.max(0, breath.maxSegmentDurationMs - sameSourcePriorSpokenMs)
      : activeLimitMs;
    const maxAllowedEnd = Math.min(activeLimitMs, source.durationMs, nextSeg.endMs - 1500, budgetLimit);
    const cappedEnd = Math.min(desiredEnd, Math.floor(maxAllowedEnd / 250) * 250);
    if (cappedEnd <= spokenSeg.endMs) return;
    if (speechTiming?.uncertainMs?.some(at => at >= spokenSeg.endMs && at <= cappedEnd)) return;

    // 从原切点帧（含原点）扫描至新切点，避免跳过刚好落在原切点的画面硬切（>42）。
    const shiftStartFrame = Math.max(1, Math.floor(spokenSeg.endMs / 250));
    const shiftEndFrame = Math.min(frameDiffs.length - 1, Math.ceil(cappedEnd / 250));
    for (let f = shiftStartFrame; f <= shiftEndFrame; f++) {
      if (frameDiffs[f]! > 42) return;
    }

    // 核验顺延窗口末段未出现新的持续未转写人声（容许紧随末词后的短暂自然余音衰减）。
    if (audioBuckets.length > 0) {
      const vocalThreshold = Math.max(
        AUDIO_ACTIVE_RMS * 1.8,
        audioNoiseFloor * 2.2,
        sourceSpeechRefRms > 0 ? sourceSpeechRefRms * 0.42 : AUDIO_ACTIVE_RMS * 3,
      );
      const scanFrom = Math.max(0, Math.floor(Math.max(spokenSeg.endMs, lastWordEndMs + 250) / AUDIO_BUCKET_MS));
      const scanTo = Math.min(audioBuckets.length, Math.ceil(cappedEnd / AUDIO_BUCKET_MS));
      let consecVocal = 0;
      for (let b = scanFrom; b < scanTo; b++) {
        if (audioBuckets[b]!.rms >= vocalThreshold) {
          consecVocal++;
          if (consecVocal >= 3) return;
        } else {
          consecVocal = 0;
        }
      }
    }

    // 复用既有 frameDiffs 核验顺延后的剩余动作段仍非空且具真实自然动作，维持可独立选中。
    const remDiffFrom = Math.max(1, Math.floor(cappedEnd / 250) + 1);
    const remDiffTo = Math.min(frameDiffs.length, Math.ceil(nextSeg.endMs / 250));
    const remDiffs = frameDiffs.slice(remDiffFrom, remDiffTo);
    const remMotion = remDiffs.reduce((sum, d) => sum + d, 0) / Math.max(1, remDiffs.length);
    const remPeakMotion = remDiffs.length ? Math.max(...remDiffs) : 0;
    const remMid = allFrames[Math.min(allFrames.length - 1, Math.floor(((cappedEnd + nextSeg.endMs) / 2) / 250))]!;
    const remMean = remMid.reduce((sum, b) => sum + b, 0) / remMid.length;
    const remContrast = Math.sqrt(remMid.reduce((sum, b) => sum + (b - remMean) ** 2, 0) / remMid.length);
    const remEdges = frameEdgeStats(remMid);
    const remHasAction = (remPeakMotion >= 1.2 || remMotion >= 0.7)
      && (remEdges.peak >= 10 || remEdges.density >= 1.2 || remMotion >= 2.0 || remContrast >= 8);
    if (!remHasAction) return;

    spokenSeg.endMs = cappedEnd;
    spokenSeg.crossedAudioEnd = false;
    nextSeg.startMs = cappedEnd;
    nextSeg.crossedAudioStart = false;
  };
  applyFinalDialogueBreath();

  const cutOverlappingCues = refinedCuts.map(overlappingCuesFor);
  const cutHasDialogue = cutOverlappingCues.map(cues => Boolean(formatDialogueExcerpt(cues)));

  for (let segIdx = 0; segIdx < refinedCuts.length; segIdx++) {
    const segment = refinedCuts[segIdx]!;
    const { startMs: segStart, endMs: segEnd, crossedAudioStart, crossedAudioEnd, staticTail } = segment;
    const fromIdx = Math.min(allFrames.length - 1, Math.floor(segStart / 250));
    const toIdx = Math.min(allFrames.length, Math.max(fromIdx + 1, Math.ceil(segEnd / 250)));
    const frames = allFrames.slice(fromIdx, toIdx);
    const mid = frames[Math.floor(frames.length / 2)]!;
    const mean = mid.reduce((sum, b) => sum + b, 0) / mid.length;
    const contrast = Math.sqrt(mid.reduce((sum, b) => sum + (b - mean) ** 2, 0) / mid.length);
    const segDiffs = frames.slice(1).map((f, i) => frameDifference(f, frames[i]!));
    const motion = segDiffs.reduce((sum, d) => sum + d, 0) / Math.max(1, segDiffs.length);
    const peakMotion = segDiffs.length ? Math.max(...segDiffs) : 0;
    const edges = frameEdgeStats(mid);
    const audio = summarizeAudioSegment(audioBuckets, segStart, segEnd);
    const overlappingCues = cutOverlappingCues[segIdx]!;
    const segDialogue = formatDialogueExcerpt(overlappingCues);
    const dialogueUncertain = Boolean(
      hasAsr && (
        speechTiming?.uncertainMs?.some(at => at >= segStart && at < segEnd)
        || overlappingCues.some(c => unclearSpeechPattern.test(c.text.trim()))
      ),
    );
    const relativeModulation = audio.rmsStd / Math.max(audio.meanRms, 1e-4);
    const hasModulatedAudio = audio.activeRatio >= 0.15 && audio.rmsStd >= 0.015 && relativeModulation >= 0.08;
    const audioState: NonNullable<EditCandidate["audioState"]> = !source.hasAudio
      ? "silent"
      : segDialogue
        ? (dialogueUncertain ? "speech_unverified" : "speech")
        : hasAsr
          ? (audio.activeRatio >= 0.12 ? "ambient" : "silent")
          : hasModulatedAudio
            ? "speech_unverified"
            : audio.activeRatio >= 0.08
              ? "ambient"
              : "silent";
    const hasValidInfo = edges.peak >= 10 || edges.density >= 1.2 || motion >= 2.0 || audio.activeRatio >= 0.2 || Boolean(segDialogue);
    const isEmptyBlank = contrast < 5 && !hasValidInfo;
    const lowContrastWithInfo = contrast < 14 && hasValidInfo;

    let quality = Math.round(Math.max(0, Math.min(100, 55 + Math.min(45, contrast) - Math.abs(mean - 128) / 3 - Math.max(0, motion - 25))));
    if (lowContrastWithInfo) quality = Math.max(quality, audio.activeRatio >= 0.2 || segDialogue ? 68 : 66);
    if (isEmptyBlank) quality = Math.min(quality, 34);
    if (staticTail) quality = Math.min(quality, 28);

    const id = `v${slot}-${segStart}`;
    const endpoints = Buffer.concat([frames[0]!, mid, frames.at(-1)!]);
    const fivePoint = [0, 0.25, 0.5, 0.75, 1].map(ratio => frames[Math.min(frames.length - 1, Math.floor(ratio * (frames.length - 1)))]!);

    let duplicateOf: string | undefined;
    let visualSimilarNote: string | undefined;
    let reviewHint: EditCandidate["reviewHint"] | undefined;
    let distinctAudio = false;
    for (const [candidateId, otherBuf] of signatures) {
      let distance = 0;
      for (let i = 0; i < otherBuf.length && distance < 5 * otherBuf.length; i++) {
        distance += Math.abs(otherBuf[i]! - endpoints[i]!);
      }
      if (distance >= 5 * otherBuf.length) continue;
      const other = richTable.get(candidateId);
      const refSpan = other ? sourceSpanLabel(other.slot, other.startMs, other.endMs) : candidateId;
      if (other && segDialogue && other.dialogue) {
        const similarity = dialogueSimilarity(segDialogue, other.dialogue);
        const minLen = Math.min(normalizeDialogueForCompare(segDialogue).length, normalizeDialogueForCompare(other.dialogue).length);
        if (similarity < 0.45) {
          // 动作/构图近似但对白文本不同：回标双方 distinctAudio，避免无声路径误删前段铺垫或后段接话。
          distinctAudio = true;
          other.candidate.distinctAudio = true;
          visualSimilarNote = `与${refSpan}动作近似但对白不同，不按重复自动删去`;
          continue;
        }
        if (similarity >= 0.65 && minLen >= 4) {
          duplicateOf = candidateId;
          reviewHint = "repeat";
          visualSimilarNote = `与${refSpan}动作和对白均高度重复，待核对`;
          break;
        }
        distinctAudio = true;
        other.candidate.distinctAudio = true;
        reviewHint = "repeat";
        visualSimilarNote = `与${refSpan}画面近似且对白部分相近，请回听核对`;
        continue;
      }
      if (other && Boolean(segDialogue) !== Boolean(other.dialogue)) {
        distinctAudio = true;
        other.candidate.distinctAudio = true;
        visualSimilarNote = `与${refSpan}画面近似但对白有无不同，不按重复自动删去`;
        continue;
      }
      if (other && audioSignificantlyDiffers(audio, other.audio)) {
        // 固定机位但台词/声音显著不同，绝不凭画面相似自动删整段；用中性事实措辞避免后续淘汰时与「查看删减」矛盾。
        distinctAudio = true;
        other.candidate.distinctAudio = true;
        visualSimilarNote = `与${refSpan}画面近似但声音不同，不按重复自动删去`;
        continue;
      }
      if (other && motionSignificantlyDiffers({
        id, slot, startMs: segStart, endMs: segEnd, endpoints, fivePoint,
        motionCurve: resampleBins(segDiffs, 8), meanMotion: motion, peakMotion, audio,
        ...(segDialogue ? { dialogue: segDialogue } : {}), audioState,
        candidate: null as unknown as EditCandidate,
      }, other)) {
        visualSimilarNote = `与${refSpan}构图接近但动作变化不同，不按重复自动删去`;
        continue;
      }
      if (other && other.slot !== slot) {
        // 不同源同场景：画面与声画接近仅作待核对线索，标明参考来源。
        duplicateOf = candidateId;
        reviewHint = "repeat";
        visualSimilarNote = `与${refSpan}画面接近，可能重复，待核对`;
        break;
      }
      duplicateOf = candidateId;
      reviewHint = "repeat";
      visualSimilarNote = `可能重复，待核对（参考${refSpan}）`;
      break;
    }

    const evidence: string[] = [];
    if (staticTail) {
      reviewHint ??= "low_confidence";
      evidence.push(`长静止尾镜（无明显动作与原声），待核对（${sourceSpanLabel(slot, segStart, segEnd)}）`);
    } else {
      if (isEmptyBlank) evidence.push("低细节且无明显声画变化，可能是空镜");
      else if (lowContrastWithInfo && (contrast < 5 || mean < 45 || mean > 200)) evidence.push("低反差但含有效画面细节或原声");
      else if (mean < 38) evidence.push("偏暗");
      else if (mean > 222) evidence.push("过亮");
      else evidence.push("曝光正常");
      evidence.push(motion > 20 ? "运动明显" : "相对平稳");
      if (!source.hasAudio) evidence.push("无音轨");
      if (segDialogue) {
        if (dialogueUncertain) {
          reviewHint ??= "low_confidence";
          evidence.push("本地检出对白但部分识音存疑，请回听核对");
        } else {
          evidence.push("本地检出对白");
        }
      }
    }
    if (visualSimilarNote) evidence.push(visualSimilarNote);
    if (crossedAudioStart || crossedAudioEnd) {
      reviewHint ??= "low_confidence";
      evidence.push(`${dialogueCues.length > 0 ? "对白或音频连续" : "音频连续"}，切点待核对（${sourceSpanLabel(slot, segStart, segEnd)}）`);
    }

    const segWords = usableWords.filter(w => w.offsetMs + w.durationMs > segStart && w.offsetMs < segEnd);
    const speechLeadInMs = computeSpeechLeadInMs(segStart, segEnd, segWords);
    const speechTailMs = hasAsr && segWords.length > 0
      ? Math.max(0, Math.round(segEnd - Math.max(...segWords.map(w => Math.min(source.durationMs, w.offsetMs + w.durationMs)))))
      : undefined;
    const headMotion = classifyWindowMotion(segStart, Math.min(segEnd, segStart + 1500));
    const tailMotion = classifyWindowMotion(Math.max(segStart, segEnd - 1500), segEnd);
    // 仅源尾无词非长静止段、前有同源对白且其后无同源对白时标为 postDialogueExit（中段间隙绝不标）。
    const hasEarlierDialogue = cutHasDialogue.slice(0, segIdx).some(Boolean);
    const hasLaterDialogue = cutHasDialogue.slice(segIdx + 1).some(Boolean);
    const postDialogueExit = Boolean(
      !staticTail
      && !segDialogue
      && !duplicateOf
      && !isEmptyBlank
      && hasEarlierDialogue
      && !hasLaterDialogue
      && segEnd - segStart >= 1000
      && (peakMotion >= 1.2 || motion >= 0.7),
    );
    const craftSignals: EditCraftSignals = {
      ...(speechLeadInMs !== undefined ? { speechLeadInMs } : {}),
      ...(speechTailMs !== undefined ? { speechTailMs } : {}),
      headMotion,
      tailMotion,
      ...(postDialogueExit ? { postDialogueExit: true } : {}),
    };

    const candidate: EditCandidate = {
      id,
      slot,
      startMs: segStart,
      endMs: segEnd,
      kind: "scene",
      label: staticTail ? `尾镜 ${items.length + 1}` : `镜头 ${items.length + 1}`,
      reason: evidence.join("，").slice(0, 500),
      quality,
      audioState,
      craftSignals,
      ...(segDialogue ? { dialogue: segDialogue } : {}),
      ...(distinctAudio ? { distinctAudio: true } : {}),
      ...(duplicateOf ? { duplicateOf } : {}),
      ...(reviewHint ? { reviewHint } : {}),
      frameMs: Math.floor((segStart + segEnd) / 2),
      locked: false,
    };
    items.push(candidate);

    if (!duplicateOf) {
      signatures.set(id, endpoints);
      richTable.set(id, {
        id,
        slot,
        startMs: segStart,
        endMs: segEnd,
        endpoints,
        fivePoint,
        motionCurve: resampleBins(segDiffs, 8),
        meanMotion: motion,
        peakMotion,
        audio,
        ...(segDialogue ? { dialogue: segDialogue } : {}),
        audioState,
        candidate,
      });
    }
  }

  return items;
}

function splitScenes(
  items: EditCandidate[],
  required: RequiredRanges,
  targetMs: number,
  sources: readonly EditSource[],
  speechTimings?: ReadonlyMap<number, SpeechTiming>,
) {
  return items.flatMap(item => {
    const points = new Set([item.startMs, item.endMs]);
    for (const r of required) if (r.slot === item.slot) {
      for (const t of [r.startMs, r.endMs]) if (t > item.startMs && t < item.endMs) points.add(t);
    }
    if (points.size === 2 && item.endMs - item.startMs <= targetMs) return [item];
    // 不丢弃未入选部分。短目标/片内必留切分时，若有首轮内存词时间则按子段原片边界重投影（防串字）；无词时间绝不猜测回填。
    const edges = [...points].sort((a, b) => a - b);
    const timing = speechTimings?.get(item.slot);
    const sourceDurationMs = sources[item.slot]?.durationMs ?? item.endMs;
    const hadDialogueText = Boolean(item.dialogue?.trim());
    const hadDialogueChars = item.dialogue?.trim().length ?? 0;
    return edges.slice(1).flatMap((end, index) => {
      const begin = edges[index]!;
      const count = Math.ceil((end - begin) / Math.max(250, targetMs));
      const boundary = (i: number) => begin + Math.round((end - begin) * i / count);
      return Array.from({ length: count }, (_, i) => {
        const startMs = boundary(i), endMs = boundary(i + 1);
        const { dialogue: _hadDialogue, craftSignals: _staleCraftSignals, ...rest } = item;
        if (timing) {
          const projected = projectDialogueForRange(timing, startMs, endMs, item.endMs, sourceDurationMs);
          const nextAudioState: EditCandidate["audioState"] = projected.dialogue
            ? (projected.uncertain ? "speech_unverified" : "speech")
            : projected.straddling
              ? "speech_unverified"
              : item.audioState === "silent"
                ? "silent"
                : "ambient";
          const nextReviewHint = projected.uncertain ? (rest.reviewHint ?? "low_confidence") : rest.reviewHint;
          const nextReason = projected.straddling && !projected.dialogue
            ? `${rest.reason}；切分边界横跨对白，当前子段未附对白摘录，请回听核对`.slice(0, 500)
            : projected.straddling
              ? `${rest.reason}；切分边界贴近词尾，请回听核对衔接`.slice(0, 500)
              : rest.reason;
          return {
            ...rest,
            audioState: nextAudioState,
            ...(projected.dialogue ? { dialogue: projected.dialogue } : {}),
            ...(nextReviewHint ? { reviewHint: nextReviewHint } : {}),
            reason: nextReason,
            id: `v${item.slot}-${startMs}`,
            startMs,
            endMs,
            frameMs: Math.floor((startMs + endMs) / 2),
          };
        }
        return {
          ...rest,
          ...(hadDialogueText ? {
            audioState: "speech_unverified" as const,
            reviewHint: "low_confidence" as const,
            reason: `${rest.reason}；原段含 ${hadDialogueChars} 字本地对白，切分后未附对白摘录，请回听核对`.slice(0, 500),
          } : {}),
          id: `v${item.slot}-${startMs}`,
          startMs,
          endMs,
          frameMs: Math.floor((startMs + endMs) / 2),
        };
      });
    });
  });
}

export function localChoices(
  job: EditJob,
  items: EditCandidate[],
  required: RequiredRanges,
  speechTimings?: ReadonlyMap<number, SpeechTiming>,
): EditChoices {
  if (job.mode === "highlights") items = splitScenes(items, required, job.targetMs, job.sources, speechTimings);
  if (!items.length || items.length > 10000) throw new AgentError("INVALID_INPUT", "没有候选或候选过多，请按主题分批选择。");
  for (const item of items) {
    item.locked = required.some(range => range.slot === item.slot && range.startMs < item.endMs && range.endMs > item.startMs);
    if (item.locked) item.requiredRange = true;
    if (item.locked) item.reason = "指定保留 · " + item.reason;
  }
  const keep = new Set(items.filter(c => c.locked).map(c => c.id));
  const weight = (c: EditCandidate) => c.endMs - c.startMs;
  if (job.mode === "speech") return speechSelection(job, items);
  let summary = "画质与原声初筛，尚未核对主体和动作。请按目标精选或手动改选，留意跨源音量差异。";
  {
    let cuts = cutCount(items.filter(c => c.locked));
    const starts = new Set(items.filter(c => c.locked).map(c => `${c.slot}/${c.startMs}`));
    const ends = new Set(items.filter(c => c.locked).map(c => `${c.slot}/${c.endMs}`));
    let used = items.reduce((ms, c) => ms + (c.locked ? weight(c) : 0), 0);
    // 全局画质排序会让同一高对比镜头的相邻窗口占满时长。先选不同来源，再补同源窗口；长静止尾镜排在有效镜头之后，有本地对白的镜头优先于静默空镜。
    const isStaticTail = (c: EditCandidate) => c.reason.includes("长静止尾镜");
    const hasDialogue = (c: EditCandidate) => Boolean(c.dialogue);
    const trimStaticTail = wantsTrimStaticTail(job.goal, job.sourceGoal) && items.some(c => !isStaticTail(c));
    const ranked = [...items].sort((a, b) =>
      Number(isStaticTail(a)) - Number(isStaticTail(b))
      || Number(hasDialogue(b)) - Number(hasDialogue(a))
      || b.quality! - a.quality!,
    );
    const represented = new Set(items.filter(c => c.locked).map(c => c.slot));
    for (const distinct of [true, false]) for (const item of ranked) {
      if (keep.has(item.id) || item.duplicateOf || used + weight(item) > job.targetMs) continue;
      if (trimStaticTail && isStaticTail(item) && !item.locked) continue;
      if (distinct && represented.has(item.slot)) continue;
      const start = `${item.slot}/${item.startMs}`, end = `${item.slot}/${item.endMs}`;
      const count = cuts + 1 - Number(ends.has(start)) - Number(starts.has(end));
      if (count > 24) continue;
      starts.add(start); ends.add(end); cuts = count;
      keep.add(item.id); represented.add(item.slot); used += weight(item);
    }
    for (const item of items) if (!keep.has(item.id) && !item.duplicateOf) {
      if (trimStaticTail && isStaticTail(item)) {
        item.reason += "；按去片尾空等要求初筛未选，可在「查看删减」一键恢复";
        continue;
      }
      if (item.dialogue || (item.distinctAudio && item.audioState === "speech_unverified")) {
        item.reviewHint ??= "fact";
      }
      item.reason += "；为其他镜头留出时长，可替换";
    }
  }
  if (keep.size === 0) {
    summary = "没有适合目标时长的完整片段，请恢复要保留的内容或调整时长。";
  } else if (keep.size === items.length) {
    summary = items.some(item => item.reviewHint === "low_confidence" || item.reviewHint === "repeat")
      ? "初筛全部保留，部分镜头可能重复或切点音频连续，待核对。"
      : "初筛全部保留，没有足够删减依据；请按目标精选或手动调整。";
  } else if (items.some(item => item.duplicateOf || item.reviewHint === "repeat")) {
    summary = "画质与原声初筛：部分镜头可能重复，待核对；尚未核对主体和动作，可恢复或按目标精选。";
  }
  return { items, order: items.filter(c => keep.has(c.id)).map(c => c.id), semantic: false, semanticScope: "none", summary };
}
