import { spawn } from "node:child_process";
import { speechSelection } from "./speech-selection.js";
import type { EditDecision } from "../../shared/agent/generated/contracts.js";
import { cutCount } from "../../shared/agent/edit-selection.js";
import type { EditCandidate, EditJob, EditSource, ToolEditVideo } from "../../shared/agent/generated/contracts.js";
import { AgentError } from "./errors.js";
import { speechCues, type SpeechTiming } from "./subtitle-track.js";

export type RequiredRanges = NonNullable<Extract<ToolEditVideo, { action: "suggest" }>["mustKeep"]>;
export type EditChoices = Pick<EditDecision, "budgetMs" | "coverage" | "complete" | "canvas" | "variant"> & { items: EditCandidate[]; order: string[]; summary: string; semantic: boolean };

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

export function speechChoices(slot: number, source: EditSource, timing: SpeechTiming) {
  const cues = speechCues(timing, source.durationMs);
  const items: EditCandidate[] = [];
  const seen = new Set<string>();
  const edges = [...timing.starts.map(ms => ({ ms, start: true })), ...timing.ends.map(ms => ({ ms, start: false }))].sort((a, b) => a.ms - b.ms);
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
    for (let i = edge; gap >= 800 && i + 1 < edges.length && edges[i]!.ms < cue.endMs + 150; i++) {
      const nextEdge = edges[i + 1]!;
      if (!edges[i]!.start && nextEdge.start && Math.abs(nextEdge.ms - gapEnd) < 150) { quiet = true; break; }
    }
    if (!next) {
      const tail = timing.ends.at(-1);
      if (gap >= 1200 && tail !== undefined && Math.abs(tail - cue.endMs) < 150) {
        voice(cue.endMs + 300, "片尾 · " + reason);
        add(source.durationMs, "pause", "片尾停顿", "最后一个词结束后未检出新的声音，保留 0.3 秒尾音");
      } else voice(source.durationMs, "片尾 · " + reason);
    } else if (quiet) {
      voice(cue.endMs + 180);
      add(gapEnd - 180, "pause", "停顿", "词间无语音且音量低，前后各留 0.18 秒，若为刻意留白可恢复");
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
    return buckets;
  } finally {
    if (child.exitCode === null && !child.killed) child.kill();
  }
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

// 低分辨率逐窗扫描配合本地音量/停顿特征，只提供镜头、停顿与相似度线索；不声称已经听清对白或判断主体动作。
export async function sceneChoices(file: string, slot: number, source: EditSource, signatures: Map<string, Buffer>, signal: AbortSignal, progress: (ms: number) => void) {
  const child = spawn("ffmpeg", ["-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file,pipe", "-threads", "2", "-i", file,
    "-an", "-vf", "fps=4,scale=32:18:flags=area,format=gray", "-f", "rawvideo", "pipe:1"], { signal, stdio: ["ignore", "pipe", "ignore"] });
  const closed = new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  const allFrames: Buffer[] = [];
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
  let audioBuckets: AudioBucket[] = [];
  try {
    const [code, , scannedAudio] = await Promise.all([
      closed,
      scanFrames(),
      source.hasAudio ? scanAudioProfile(file, signal) : Promise.resolve<AudioBucket[]>([]),
    ]);
    if (code !== 0 || pending.length) throw new AgentError("INVALID_INPUT", "镜头扫描没有完整结束，请核对原片。");
    audioBuckets = scannedAudio;
  } finally { if (child.exitCode === null && !child.killed) child.kill(); }

  if (!allFrames.length) throw new AgentError("INVALID_INPUT", `第 ${slot + 1} 个视频没有可分析的画面。`);

  // 检测活跃内容后的长静止静默尾镜（至少 2 秒低动作且无声），避免尾镜拉低前段质量或混入有效画面。
  const frameDiffs = allFrames.map((f, i) => (i === 0 ? 0 : frameDifference(f, allFrames[i - 1]!)));
  let tailSplitMs: number | null = null;
  if (source.durationMs >= 4000 && allFrames.length >= 16) {
    let lastActiveIdx = allFrames.length - 1;
    while (lastActiveIdx > 0) {
      const ms = lastActiveIdx * 250;
      const moving = frameDiffs[lastActiveIdx]! >= 1.5;
      const sounding = audioBuckets.length > 0 && hasActiveAudioNear(audioBuckets, ms, 125);
      if (moving || sounding) break;
      lastActiveIdx--;
    }
    const quietTailStartMs = (lastActiveIdx + 1) * 250;
    const hadPriorActivity =
      frameDiffs.slice(1, lastActiveIdx + 1).some(d => d >= 3.0) ||
      (audioBuckets.length > 0 && summarizeAudioSegment(audioBuckets, 0, quietTailStartMs).activeRatio >= 0.15);
    if (hadPriorActivity && source.durationMs - quietTailStartMs >= 2000) {
      const candidateTail = Math.min(source.durationMs - 1500, Math.round((quietTailStartMs + 250) / 250) * 250);
      if (candidateTail >= 750 && source.durationMs - candidateTail >= 1500) {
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

  while (startMs < activeLimitMs) {
    const startIdx = Math.min(allFrames.length - 1, Math.floor(startMs / 250));
    let cutMs = activeLimitMs;
    let crossedAudio = false;

    // 1. 先检查画面突变切点（>42），并跳过单帧 250ms 闪白/快速转场帧。
    const softMaxMs = Math.min(activeLimitMs, startMs + 7750);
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
        break;
      }
      if (ms - startMs >= 6000) {
        // 2. 6 秒软窗：若切点处正在发声，优先向 [4.25s, 7.75s] 内的真实停顿对齐，避免截断连续表达。
        if (audioBuckets.length > 0 && hasActiveAudioNear(audioBuckets, ms, 200)) {
          const snapped = findPauseCutMs(
            audioBuckets,
            startMs + 4250,
            Math.min(activeLimitMs - 500, softMaxMs),
            startMs + 6000,
          );
          if (snapped !== null) {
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

  for (const segment of cuts) {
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
    const hasValidInfo = edges.peak >= 10 || edges.density >= 1.2 || motion >= 2.0 || audio.activeRatio >= 0.2;
    const isEmptyBlank = contrast < 5 && !hasValidInfo;
    const lowContrastWithInfo = contrast < 14 && hasValidInfo;

    let quality = Math.round(Math.max(0, Math.min(100, 55 + Math.min(45, contrast) - Math.abs(mean - 128) / 3 - Math.max(0, motion - 25))));
    if (lowContrastWithInfo) quality = Math.max(quality, audio.activeRatio >= 0.2 ? 68 : 66);
    if (isEmptyBlank) quality = Math.min(quality, 34);
    if (staticTail) quality = Math.min(quality, 28);

    const id = `v${slot}-${segStart}`;
    const endpoints = Buffer.concat([frames[0]!, mid, frames.at(-1)!]);
    const fivePoint = [0, 0.25, 0.5, 0.75, 1].map(ratio => frames[Math.min(frames.length - 1, Math.floor(ratio * (frames.length - 1)))]!);
    const signature: SceneSignature = {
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
    };

    let duplicateOf: string | undefined;
    let visualSimilarNote: string | undefined;
    let reviewHint: EditCandidate["reviewHint"] | undefined;
    for (const [candidateId, otherBuf] of signatures) {
      let distance = 0;
      for (let i = 0; i < otherBuf.length && distance < 5 * otherBuf.length; i++) {
        distance += Math.abs(otherBuf[i]! - endpoints[i]!);
      }
      if (distance >= 5 * otherBuf.length) continue;
      const other = richTable.get(candidateId);
      const refSpan = other ? sourceSpanLabel(other.slot, other.startMs, other.endMs) : candidateId;
      if (other && audioSignificantlyDiffers(signature.audio, other.audio)) {
        // 固定机位但台词/声音显著不同，绝不凭画面相似自动删整段；用中性事实措辞避免后续淘汰时与「查看删减」矛盾。
        visualSimilarNote = `与${refSpan}画面近似但声音不同，不按重复自动删去`;
        continue;
      }
      if (other && motionSignificantlyDiffers(signature, other)) {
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
    if (!duplicateOf) {
      signatures.set(id, endpoints);
      richTable.set(id, signature);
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
    }
    if (visualSimilarNote) evidence.push(visualSimilarNote);
    if (crossedAudioStart || crossedAudioEnd) {
      reviewHint ??= "low_confidence";
      evidence.push(`音频连续，切点待核对（${sourceSpanLabel(slot, segStart, segEnd)}）`);
    }

    items.push({
      id,
      slot,
      startMs: segStart,
      endMs: segEnd,
      kind: "scene",
      label: staticTail ? `尾镜 ${items.length + 1}` : `镜头 ${items.length + 1}`,
      reason: evidence.join("，").slice(0, 500),
      quality,
      ...(duplicateOf ? { duplicateOf } : {}),
      ...(reviewHint ? { reviewHint } : {}),
      frameMs: Math.floor((segStart + segEnd) / 2),
      locked: false,
    });
  }

  return items;
}

function splitScenes(items: EditCandidate[], required: RequiredRanges, targetMs: number) {
  return items.flatMap(item => {
    const points = new Set([item.startMs, item.endMs]);
    for (const r of required) if (r.slot === item.slot) {
      for (const t of [r.startMs, r.endMs]) if (t > item.startMs && t < item.endMs) points.add(t);
    }
    if (points.size === 2 && item.endMs - item.startMs <= targetMs) return [item];
    // 不丢弃未入选部分。短目标也能回看原镜头，精确必留不会锁住整段。
    const edges = [...points].sort((a, b) => a - b);
    return edges.slice(1).flatMap((end, index) => {
      const begin = edges[index]!;
      const count = Math.ceil((end - begin) / Math.max(250, targetMs));
      const boundary = (i: number) => begin + Math.round((end - begin) * i / count);
      return Array.from({ length: count }, (_, i) => {
        const startMs = boundary(i), endMs = boundary(i + 1);
        return { ...item, id: `v${item.slot}-${startMs}`, startMs, endMs, frameMs: Math.floor((startMs + endMs) / 2) };
      });
    });
  });
}

export function localChoices(job: EditJob, items: EditCandidate[], required: RequiredRanges): EditChoices {
  if (job.mode === "highlights") items = splitScenes(items, required, job.targetMs);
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
    // 全局画质排序会让同一高对比镜头的相邻窗口占满时长。先选不同来源，再补同源窗口；长静止尾镜排在有效镜头之后。
    const isStaticTail = (c: EditCandidate) => c.reason.includes("长静止尾镜");
    const ranked = [...items].sort((a, b) => Number(isStaticTail(a)) - Number(isStaticTail(b)) || b.quality! - a.quality!);
    const represented = new Set(items.filter(c => c.locked).map(c => c.slot));
    for (const distinct of [true, false]) for (const item of ranked) {
      if (keep.has(item.id) || item.duplicateOf || used + weight(item) > job.targetMs) continue;
      if (distinct && represented.has(item.slot)) continue;
      const start = `${item.slot}/${item.startMs}`, end = `${item.slot}/${item.endMs}`;
      const count = cuts + 1 - Number(ends.has(start)) - Number(starts.has(end));
      if (count > 24) continue;
      starts.add(start); ends.add(end); cuts = count;
      keep.add(item.id); represented.add(item.slot); used += weight(item);
    }
    for (const item of items) if (!keep.has(item.id) && !item.duplicateOf)
      item.reason += "；为其他镜头留出时长，可替换";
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
  return { items, order: items.filter(c => keep.has(c.id)).map(c => c.id), semantic: false, summary };
}
