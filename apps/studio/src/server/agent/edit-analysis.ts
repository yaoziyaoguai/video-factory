import { spawn } from "node:child_process";
import { speechSelection } from "./speech-selection.js";
import type { EditDecision } from "../../shared/agent/generated/contracts.js";
import { cutCount } from "../../shared/agent/edit-selection.js";
import type { EditCandidate, EditJob, EditSource, ToolEditVideo } from "../../shared/agent/generated/contracts.js";
import { AgentError } from "./errors.js";
import { speechCues, type SpeechTiming } from "./subtitle-track.js";

export type RequiredRanges = NonNullable<Extract<ToolEditVideo, { action: "suggest" }>["mustKeep"]>;
export type EditChoices = Pick<EditDecision, "budgetMs" | "coverage" | "complete" | "canvas" | "variant"> & { items: EditCandidate[]; order: string[]; summary: string; semantic: boolean };

export function endsSentence(label: string) {
  return /[。！？.!?][”’"']?\s*$/u.test(label);
}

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
    const doubtful = timing.uncertainMs?.some(at => at >= cue.startMs && at < cue.endMs) || /(.{1,4})\1{2}/u.test(normalized);
    const reviewHint = doubtful ? "low_confidence" : repeat ? "repeat" : /说错|不对|重来|我是说|呃.{0,3}呃/.test(cue.text)
      ? "correction" : /不|没有|别|没|[0-9一二三四五六七八九十百千万亿]|结论|总之/.test(cue.text) ? "fact" : undefined;
    const reason = reviewHint === "low_confidence" ? "识音可信度较低，请回听原片并校对数字与用词"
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

// 低分辨率逐窗扫描只产生镜头与画质证据；不声称已经判断主体和动作。
export async function sceneChoices(file: string, slot: number, source: EditSource, signatures: Map<string, Buffer>, signal: AbortSignal, progress: (ms: number) => void) {
  const child = spawn("ffmpeg", ["-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file,pipe", "-threads", "2", "-i", file,
    "-an", "-vf", "fps=4,scale=32:18:flags=area,format=gray", "-f", "rawvideo", "pipe:1"], { signal, stdio: ["ignore", "pipe", "ignore"] });
  const closed = new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  const items: EditCandidate[] = [];
  let start = 0, n = 0, pending = Buffer.alloc(0);
  const frames: Buffer[] = [];
  const difference = (a: Buffer, b: Buffer) => {
    let total = 0;
    for (let i = 0; i < a.length; i++) total += Math.abs(a[i]! - b[i]!);
    return total / a.length;
  };
  const finish = (endMs: number) => {
    if (!frames.length) throw new AgentError("INVALID_INPUT", `第 ${slot + 1} 个视频没有可分析的画面。`);
    const mid = frames[Math.floor(frames.length / 2)]!;
    const mean = mid.reduce((sum, b) => sum + b, 0) / mid.length;
    const contrast = Math.sqrt(mid.reduce((sum, b) => sum + (b - mean) ** 2, 0) / mid.length);
    const motion = frames.slice(1).reduce((sum, f, i) => sum + difference(f, frames[i]!), 0) / Math.max(1, frames.length - 1);
    const quality = Math.round(Math.max(0, Math.min(100, 55 + Math.min(45, contrast) - Math.abs(mean - 128) / 3 - Math.max(0, motion - 25))));
    const id = `v${slot}-${start}`;
    const fingerprint = Buffer.concat([frames[0]!, mid, frames.at(-1)!]);
    let duplicateOf: string | undefined;
    for (const [candidate, other] of signatures) {
      let distance = 0;
      for (let i = 0; i < other.length && distance < 5 * other.length; i++) distance += Math.abs(other[i]! - fingerprint[i]!);
      if (distance < 5 * other.length) { duplicateOf = candidate; break; }
    }
    if (!duplicateOf) signatures.set(id, fingerprint);
    const evidence = [contrast < 5 ? "低细节，可能是空镜" : mean < 38 ? "偏暗" : mean > 222 ? "过亮" : "曝光正常",
      motion > 20 ? "运动明显" : "相对平稳", ...(duplicateOf ? ["与另一段画面近似"] : [])];
    items.push({ id, slot, startMs: start, endMs, kind: "scene", label: `镜头 ${items.length + 1}`, reason: evidence.join("，"), quality,
      ...(duplicateOf ? { duplicateOf } : {}), frameMs: Math.floor((start + endMs) / 2), locked: false });
    frames.length = 0;
    start = endMs;
  };
  const scan = async () => {
    for await (const chunk of child.stdout) {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 576) {
        const current = pending.subarray(0, 576);
        pending = pending.subarray(576);
        const ms = n++ * 250;
        if (ms >= source.durationMs) break;
        if (ms - start >= 750 && source.durationMs - ms >= 500 && (ms - start >= 6000 || difference(current, frames.at(-1)!) > 42)) finish(ms);
        frames.push(Buffer.from(current));
        if (n % 40 === 0) progress(ms);
        if (items.length > 2000) throw new AgentError("INVALID_INPUT", "镜头过多，请按事件拆分原片再分析。");
      }
    }
  };
  try {
    const [code] = await Promise.all([closed, scan()]);
    if (code !== 0 || pending.length) throw new AgentError("INVALID_INPUT", "镜头扫描没有完整结束，请核对原片。");
    finish(source.durationMs);
    return items;
  } finally { if (child.exitCode === null && !child.killed) child.kill(); }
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
  let summary = "画质初筛，尚未核对主体和动作。请按目标精选或手动改选，留意跨源音量差异。";
  {
    let cuts = cutCount(items.filter(c => c.locked));
    const starts = new Set(items.filter(c => c.locked).map(c => `${c.slot}/${c.startMs}`));
    const ends = new Set(items.filter(c => c.locked).map(c => `${c.slot}/${c.endMs}`));
    let used = items.reduce((ms, c) => ms + (c.locked ? weight(c) : 0), 0);
    // 全局画质排序会让同一高对比镜头的相邻窗口占满时长。先选不同来源，再补同源窗口。
    const ranked = [...items].sort((a, b) => b.quality! - a.quality!);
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
  if (keep.size === 0) summary = "没有适合目标时长的完整片段，请恢复要保留的内容或调整时长。";
  return { items, order: items.filter(c => keep.has(c.id)).map(c => c.id), semantic: false, summary };
}
