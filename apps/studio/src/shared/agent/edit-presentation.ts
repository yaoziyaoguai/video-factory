import type {
  ArtifactHead,
  ArtifactRevision,
  EditAssembly,
  EditCandidate,
  EditDecision,
  EditJob,
  EditSource,
  FramingPreset,
  ReviewItem,
  RevisionRef,
  Run,
  Work,
} from "./generated/contracts.js";
import {
  canMergeCompiledPhysicalSegments,
  compileEditPlan,
  FRAMING_PRESETS,
  isEditAssemblyEmpty,
  summarizeEditAssembly,
} from "./edit-assembly.js";

export interface SourceRange {
  startMs: number;
  endMs: number;
}

export interface SlotUnusedCoverage {
  slot: number;
  sourceIndex: number;
  sourceDurationMs: number;
  usedRanges: SourceRange[];
  unusedRanges: SourceRange[];
  usedMs: number;
  unusedMs: number;
}

export interface EditDurationSummary {
  sourceTotalMs: number;
  outputDurationMs: number;
  usedUnionMs: number;
  removedDurationMs: number;
  hasRepeatedCoverage: boolean;
  bySlot: SlotUnusedCoverage[];
}

export interface TimelineSubSegment {
  /** 唯一子段键（L-cut 拆分同一 candidate 时仍保持唯一）。 */
  segmentKey: string;
  /** 在 timeline.subSegments 中的序号（0-based）。 */
  subIndex: number;
  /** 在 decision.order 中的序号（0-based）。 */
  orderIndex: number;
  /** 音频与字幕归属候选。 */
  candidate: EditCandidate;
  sourceIndex: number;
  source: EditSource;
  audioSlot: number;
  audioStartMs: number;
  audioEndMs: number;
  /** 实际显示画面来源（无 L-cut/Cover 时与音频一致）。 */
  videoSlot: number;
  videoSourceIndex: number;
  videoSource: EditSource;
  videoStartMs: number;
  videoEndMs: number;
  pictureCandidate?: EditCandidate | undefined;
  isSplitAV: boolean;
  framing?: FramingPreset | undefined;
  craftKind?: "l_cut" | "cover" | undefined;
  videoContinuesFromPrev?: boolean | undefined;
  audioContinuesFromPrev?: boolean | undefined;
  outputStartMs: number;
  outputEndMs: number;
  durationMs: number;
  fitMode: string;
  audioGain: number;
}

export interface TimelineGroup {
  /** 合并后连续物理段序号（0-based，与渲染混合拼接段一一对应）。 */
  groupIndex: number;
  /** 实际画面素材槽位（无桥接/覆盖时与 audioSlot 一致）。 */
  slot: number;
  sourceIndex: number;
  source: EditSource;
  outputStartMs: number;
  outputEndMs: number;
  /** 实际画面原片起止（ms，无桥接/覆盖时与 audioStartMs/audioEndMs 一致）。 */
  sourceStartMs: number;
  sourceEndMs: number;
  audioSlot: number;
  audioSourceIndex: number;
  audioSource: EditSource;
  audioStartMs: number;
  audioEndMs: number;
  videoSlot: number;
  videoSourceIndex: number;
  videoSource: EditSource;
  videoStartMs: number;
  videoEndMs: number;
  pictureCandidate?: EditCandidate | undefined;
  isSplitAV: boolean;
  framing?: FramingPreset | undefined;
  craftKind?: "l_cut" | "cover" | undefined;
  videoContinuesFromPrev?: boolean | undefined;
  audioContinuesFromPrev?: boolean | undefined;
  durationMs: number;
  fitMode: string;
  audioGain: number;
  subSegments: TimelineSubSegment[];
  hasLocked: boolean;
  hasRisk: boolean;
}

export interface EditTimeline {
  totalDurationMs: number;
  rawDurationMs: number;
  subSegments: TimelineSubSegment[];
  groups: TimelineGroup[];
  appliedAssembly?: EditAssembly | undefined;
  assemblySummary: string;
}

export interface OutputTimeMapping {
  subIndex: number;
  groupIndex: number;
  subSegment: TimelineSubSegment;
  group: TimelineGroup;
  /** 实际画面原片时刻（ms，兼容既有调用方）。 */
  sourceTimeMs: number;
  videoTimeMs: number;
  audioTimeMs: number;
  clampedOutputMs: number;
}

export interface TimelineJumpCut {
  /** 第几处同源前跳切（0-based）。 */
  index: number;
  prevGroupIndex: number;
  nextGroupIndex: number;
  slot: number;
  sourceIndex: number;
  /** 跳切接点在成片中的时刻（ms），即 prevGroup.outputEndMs。 */
  cutOutputMs: number;
  /** 点击预演时的成片起播时刻（ms）：max(prevGroup.outputStartMs, cutOutputMs - 1500)。 */
  previewStartOutputMs: number;
  /** 同素材被向前跳过的原片区间 [prevGroup.sourceEndMs, nextGroup.sourceStartMs]。 */
  skippedStartMs: number;
  skippedEndMs: number;
  skippedDurationMs: number;
  leadInCandidateId: string;
  afterCandidateId: string;
}

export type FinishedVideoResolution =
  | {
      kind: "review_target";
      ref: RevisionRef;
      target: {
        workId: string;
        groupId: string;
        itemId: string;
        artifactId: string;
        revisionId: string;
      };
      revision: ArtifactRevision | null;
      head: ArtifactHead | null;
    }
  | {
      kind: "artifact_revision";
      ref: RevisionRef;
      revision: ArtifactRevision | null;
      head: ArtifactHead | null;
    }
  | {
      kind: "ambiguous";
      candidates: Array<{
        ref: RevisionRef;
        title: string;
        revisionNumber: number | null;
        durationMs: number | null;
        target?: {
          workId: string;
          groupId: string;
          itemId: string;
          artifactId: string;
          revisionId: string;
        };
      }>;
    }
  | {
      kind: "cleaned";
      ref: RevisionRef;
      message: string;
    }
  | {
      kind: "missing";
      message: string;
    }
  | {
      kind: "error";
      message: string;
    };

export function formatSecondsShort(ms: number): string {
  const safe = Math.max(0, ms);
  const seconds = safe / 1000;
  if (Math.abs(seconds - Math.round(seconds)) < 0.005) {
    return String(Math.round(seconds));
  }
  if (Math.abs(seconds * 10 - Math.round(seconds * 10)) < 0.05) {
    return seconds.toFixed(1).replace(/\.0$/, "");
  }
  return seconds.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}

export function formatDurationText(ms: number): string {
  return `${formatSecondsShort(ms)} 秒`;
}

export function formatClockMs(ms: number, round = false): string {
  const safe = Math.max(0, ms);
  const totalSeconds = round ? Math.round(safe / 1000) : Math.floor(safe / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export function formatOutputPointMs(ms: number): string {
  const safe = Math.max(0, ms);
  const minutes = Math.floor(safe / 60_000);
  const secText = formatSecondsShort(safe % 60_000);
  const [whole = "0", frac] = secText.split(".");
  if (Number(whole) >= 60) {
    return `${String(minutes + 1).padStart(2, "0")}:00`;
  }
  return `${String(minutes).padStart(2, "0")}:${whole.padStart(2, "0")}${frac ? `.${frac}` : ""}`;
}

export function formatSourceRangeText(startMs: number, endMs: number): string {
  const safeStart = Math.max(0, startMs);
  const safeEnd = Math.max(safeStart, endMs);
  if (safeEnd > 120_000) {
    return `${formatClockMs(safeStart)}–${formatClockMs(safeEnd)}`;
  }
  return `${formatSecondsShort(safeStart)}–${formatSecondsShort(safeEnd)} 秒`;
}

export function formatCandidateSource(
  candidate: Pick<EditCandidate, "slot" | "startMs" | "endMs">,
  style: "material" | "source" = "material",
): string {
  const index = candidate.slot + 1;
  const range = formatSourceRangeText(candidate.startMs, candidate.endMs);
  return style === "source" ? `来源 ${index} · ${range}` : `素材 ${index}（${range}）`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 仅按本次决策中真实存在的候选 ID 做查表映射，绝不对用户原文、文件名、字幕或任意版本号（如 v2）做全局正则替换。
 */
export function formatCandidateIdsInText(
  text: string,
  candidates: readonly Pick<EditCandidate, "id" | "slot" | "startMs" | "endMs">[],
  style: "material" | "source" = "material",
): string {
  if (!text || candidates.length === 0) return text;
  const byId = new Map<string, Pick<EditCandidate, "id" | "slot" | "startMs" | "endMs">>();
  for (const candidate of candidates) {
    if (candidate.id) byId.set(candidate.id, candidate);
  }
  if (byId.size === 0) return text;
  const ids = [...byId.keys()].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_./-])(${ids.map(escapeRegExp).join("|")})(?![A-Za-z0-9_-]|\\.[A-Za-z0-9]{1,5}\\b)`,
    "g",
  );
  return text.replace(pattern, matched => {
    const candidate = byId.get(matched);
    return candidate ? formatCandidateSource(candidate, style) : matched;
  });
}

/**
 * 读取冻结的历史选段方案稿时按真实候选映射可读来源描述，不覆写原修订，且原样保留首段用户输入目标。
 */
export function formatFrozenPlanMarkdown(
  markdown: string,
  job: Pick<EditJob, "goal" | "sourceGoal">,
  decision: Pick<EditDecision, "items">,
): string {
  if (!markdown || !decision.items.length) return markdown;
  const preservedPrefix = job.goal && markdown.startsWith(`${job.goal}\n\n`)
    ? `${job.goal}\n\n`
    : job.sourceGoal && markdown.startsWith(`${job.sourceGoal}\n\n`)
      ? `${job.sourceGoal}\n\n`
      : "";
  const rest = preservedPrefix ? markdown.slice(preservedPrefix.length) : markdown;
  return preservedPrefix + formatCandidateIdsInText(rest, decision.items, "material");
}

export function mergeIntervals(ranges: readonly SourceRange[]): SourceRange[] {
  const normalized = ranges
    .filter(range => Number.isFinite(range.startMs) && Number.isFinite(range.endMs) && range.endMs > range.startMs)
    .map(range => ({ startMs: range.startMs, endMs: range.endMs }))
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const merged: SourceRange[] = [];
  for (const range of normalized) {
    const previous = merged.at(-1);
    if (previous && range.startMs <= previous.endMs) {
      previous.endMs = Math.max(previous.endMs, range.endMs);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

/**
 * 通过原片区间并集计算真实已用与未用时长，避免重复取段或重叠区间时出现负数或错误差值。
 */
export function computeDurationSummary(
  sources: readonly EditSource[],
  kept: readonly Pick<EditCandidate, "slot" | "startMs" | "endMs">[],
  compiledOutputDurationMs?: number,
): EditDurationSummary {
  const sourceTotalMs = sources.reduce((sum, source) => sum + Math.max(0, source.durationMs), 0);
  const rawOutputDurationMs = kept.reduce((sum, item) => sum + Math.max(0, item.endMs - item.startMs), 0);
  const outputDurationMs = compiledOutputDurationMs ?? rawOutputDurationMs;
  const bySlot: SlotUnusedCoverage[] = sources.map((source, slot) => {
    const duration = Math.max(0, source.durationMs);
    const slotRanges = kept
      .filter(item => item.slot === slot)
      .map(item => ({
        startMs: Math.max(0, Math.min(duration, item.startMs)),
        endMs: Math.max(0, Math.min(duration, item.endMs)),
      }))
      .filter(range => range.endMs > range.startMs);
    const usedRanges = mergeIntervals(slotRanges);
    const unusedRanges: SourceRange[] = [];
    let cursor = 0;
    for (const range of usedRanges) {
      if (range.startMs > cursor) {
        unusedRanges.push({ startMs: cursor, endMs: range.startMs });
      }
      cursor = Math.max(cursor, range.endMs);
    }
    if (cursor < duration) {
      unusedRanges.push({ startMs: cursor, endMs: duration });
    }
    const usedMs = usedRanges.reduce((sum, range) => sum + (range.endMs - range.startMs), 0);
    const unusedMs = unusedRanges.reduce((sum, range) => sum + (range.endMs - range.startMs), 0);
    return {
      slot,
      sourceIndex: slot + 1,
      sourceDurationMs: duration,
      usedRanges,
      unusedRanges,
      usedMs,
      unusedMs,
    };
  });
  const usedUnionMs = bySlot.reduce((sum, entry) => sum + entry.usedMs, 0);
  const removedDurationMs = bySlot.reduce((sum, entry) => sum + entry.unusedMs, 0);
  return {
    sourceTotalMs,
    outputDurationMs,
    usedUnionMs,
    removedDurationMs,
    hasRepeatedCoverage: rawOutputDurationMs > usedUnionMs,
    bySlot,
  };
}

export function summarizeRemovals(
  sources: readonly EditSource[],
  kept: readonly Pick<EditCandidate, "slot" | "startMs" | "endMs">[],
): string {
  const summary = computeDurationSummary(sources, kept);
  if (summary.removedDurationMs <= 0) {
    return "已保留全部原片内容。";
  }
  const phrases: string[] = [];
  for (const entry of summary.bySlot) {
    for (const range of entry.unusedRanges) {
      const length = range.endMs - range.startMs;
      if (length <= 0) continue;
      if (range.startMs === 0 && range.endMs >= entry.sourceDurationMs) {
        phrases.push(`素材 ${entry.sourceIndex} 的 ${formatDurationText(length)}`);
      } else if (range.startMs === 0) {
        phrases.push(`素材 ${entry.sourceIndex} 开头 ${formatDurationText(length)}`);
      } else if (range.endMs >= entry.sourceDurationMs) {
        phrases.push(`素材 ${entry.sourceIndex} 最后 ${formatDurationText(length)}`);
      } else {
        phrases.push(`素材 ${entry.sourceIndex} 的 ${formatSourceRangeText(range.startMs, range.endMs)}`);
      }
    }
  }
  if (phrases.length === 0) return `移除了 ${formatDurationText(summary.removedDurationMs)}。`;
  if (phrases.length === 1) return `去掉了${phrases[0]}。`;
  if (phrases.length === 2) return `去掉了${phrases[0]}，以及${phrases[1]}。`;
  if (phrases.length <= 4) return `去掉了${phrases.slice(0, -1).join("、")}，以及${phrases.at(-1)}。`;
  return `去掉了${phrases.slice(0, 3).join("、")}等共 ${formatDurationText(summary.removedDurationMs)}。`;
}

export function isSummaryConsistentWithOrder(
  summary: string,
  sources: readonly EditSource[],
  kept: readonly EditCandidate[],
): boolean {
  const trimmed = summary.trim();
  if (!trimmed) return false;
  const stats = computeDurationSummary(sources, kept);
  if (stats.removedDurationMs > 0 && /(?:全部保留|保留全部|未删减|一秒未剪)/.test(trimmed)) {
    return false;
  }
  if (stats.removedDurationMs === 0 && /去掉了|已删去|移除了/.test(trimmed)) {
    return false;
  }
  // 检查摘要中点名被去掉的素材是否其实 100% 保留。
  for (const match of trimmed.matchAll(/(?:去掉|删去|移除|未选)[^。；，,]*?(?:素材|来源)\s*(\d+)/g)) {
    const slot = Number(match[1]) - 1;
    const entry = stats.bySlot[slot];
    if (entry && entry.unusedMs === 0) return false;
  }
  return true;
}

export function formatCanvasDisplay(
  canvas: { width: number; height: number } | undefined,
  mode: NonNullable<EditDecision["canvas"]> = "auto",
): { shortLabel: string; technicalDetail: string } | null {
  if (!canvas) return null;
  const ratio = canvas.width / canvas.height;
  const orientation = Math.abs(ratio - 9 / 16) < 0.05
    ? "竖屏 9:16"
    : Math.abs(ratio - 16 / 9) < 0.05
      ? "横屏 16:9"
      : Math.abs(ratio - 1) < 0.05
        ? "方形 1:1"
        : Math.abs(ratio - 4 / 3) < 0.05
          ? "横屏 4:3"
          : Math.abs(ratio - 3 / 4) < 0.05
            ? "竖屏 3:4"
            : canvas.height > canvas.width
              ? "竖屏"
              : "横屏";
  const prefix = mode === "auto" ? "自动 · " : mode === "source" ? "原比例 · " : "";
  return {
    shortLabel: `${prefix}${orientation}`,
    technicalDetail: `${canvas.width} × ${canvas.height} · 等比补边`,
  };
}

export function formatBudgetCapLabel(
  targetMs: number,
  budgetMs?: number,
): { label: string; capMs: number; isDefaultCap: boolean } {
  const capMs = budgetMs ?? targetMs;
  if (capMs === 120_000) {
    return { label: "本版上限 · 最长 2 分钟", capMs, isDefaultCap: true };
  }
  return { label: `本版上限 · ${formatDurationText(capMs)}`, capMs, isDefaultCap: false };
}

/**
 * 仅在实拍（highlights）全范围「画面+对白」联合精选版本上启用自动声画修饰；
 * 手工改选/分割、局部范围精选、仅画面精选、口播剪辑与无 assembly 的历史版本一律不启用。
 */
export function resolveActiveEditAssembly(
  mode: EditJob["mode"],
  decision: Pick<EditDecision, "semantic" | "semanticScope" | "assembly"> | undefined,
): EditAssembly | undefined {
  if (!decision || mode !== "highlights") return undefined;
  if (!decision.semantic || decision.semanticScope !== "visual_and_dialogue") return undefined;
  if (isEditAssemblyEmpty(decision.assembly)) return undefined;
  return decision.assembly;
}

export function formatFramingPresetLabel(preset: FramingPreset | undefined): string {
  if (preset === "tight_upper") return "近景（偏上）";
  if (preset === "tight_center") return "近景（居中）";
  if (preset === "tight_left") return "近景（偏左）";
  if (preset === "tight_right") return "近景（偏右）";
  return "";
}

/**
 * 生成首屏无术语的单行声画衔接反馈，直接解释原片总长、已删整段与编译后成片总长之间的重叠/片头缩短差值，
 * 并仅在此处提示一次手调退回。
 */
export function formatHeroAssemblyFeedback(
  timeline: Pick<EditTimeline, "appliedAssembly" | "rawDurationMs" | "totalDurationMs">,
): string {
  const assembly = timeline.appliedAssembly;
  if (isEditAssemblyEmpty(assembly) || !assembly) return "";
  const hasLCuts = Boolean(assembly.lCuts?.length);
  const hasCovers = Boolean(assembly.covers?.length);
  const hasFramings = Boolean(
    (assembly.framings?.length ?? 0) + (assembly.covers?.filter(c => Boolean(c.framing)).length ?? 0),
  );
  const savedMs = Math.max(0, timeline.rawDurationMs - timeline.totalDurationMs);
  if (hasLCuts || hasCovers) {
    let lead = hasLCuts && hasCovers
      ? "接话与短句提前切到听者反应，保留原声"
      : hasLCuts
        ? "接话提前切到听者，保留原声"
        : "短句切到听者反应，保留原声";
    if (hasFramings) lead += "并收紧近景";
    const savedPart = savedMs > 0 ? ` · 衔接缩短 ${formatDurationText(savedMs)}` : "";
    return `${lead}${savedPart} · 手调后恢复原切点`;
  }
  return hasFramings ? "已收紧主体近景 · 手调后恢复原构图" : "";
}

/** 生效声画修饰已在首屏反馈时，剥离下方模型摘要中由服务端追加的重复术语短句。 */
export function stripDuplicateAssemblySummary(summary: string, hasActiveAssembly: boolean): string {
  if (!hasActiveAssembly || !summary) return summary;
  return summary.replace(/已自动优化[^。！？!?.]*[。！？!?.]?/gu, "").trim();
}

/** 联合精选已按授权外发范围内识音文字（不发原音）时，避免继续沿用初筛「仅保存在本地」造成未发送文字的误解。 */
export function formatDisplayAsrNote(
  asrNote: string | undefined,
  semanticScope: EditDecision["semanticScope"],
): string {
  if (!asrNote) return "";
  if (semanticScope === "visual_and_dialogue" && asrNote.includes("仅保存在本地")) {
    return asrNote.replace("已完成本地对白识别（仅保存在本地）", "已按授权发送范围内识音文字（未发原音）");
  }
  return asrNote;
}

export interface ProjectedFramingTransform {
  scale: number;
  anchorX: number;
  anchorY: number;
  transform: string;
  transformOrigin: string;
  /** 归一化可见窗口 [min, max]（0..1），与 visual-normalize.ts FFmpeg 放大后锚点裁切一致。 */
  visibleX: [number, number];
  visibleY: [number, number];
}

/**
 * 将 FRAMING_PRESETS 投影为与成片画幅等比容器内的 CSS 缩放与锚点：
 * FFmpeg 先把画幅放大到 (W*s, H*s)，再从 cropX=(W*s-W)*anchorX、cropY=(H*s-H)*anchorY 裁出 (W, H)；
 * 等价于在严格等比 (W:H) 且 overflow:hidden 的画框内对 100%×100% 视频节点执行 scale(s) + transform-origin(anchorX, anchorY)。
 */
export function projectFramingTransform(
  preset: FramingPreset | undefined,
): ProjectedFramingTransform | null {
  if (!preset) return null;
  const spec = FRAMING_PRESETS[preset];
  if (!spec) return null;
  const anchorX = Math.max(0, Math.min(1, spec.anchorX));
  const anchorY = Math.max(0, Math.min(1, spec.anchorY));
  const span = 1 / spec.scale;
  const minX = (1 - span) * anchorX;
  const minY = (1 - span) * anchorY;
  const toPct = (ratio: number) => `${Number((ratio * 100).toFixed(4))}%`;
  return {
    scale: spec.scale,
    anchorX,
    anchorY,
    transform: `scale(${spec.scale})`,
    transformOrigin: `${toPct(anchorX)} ${toPct(anchorY)}`,
    visibleX: [minX, minX + span],
    visibleY: [minY, minY + span],
  };
}

export function buildEditTimeline(
  sources: readonly EditSource[],
  items: readonly EditCandidate[],
  order: readonly string[],
  options?: {
    framingOf?: (candidate: EditCandidate) => string;
    audioGainOf?: (candidate: EditCandidate) => number;
    assembly?: EditAssembly | undefined;
    canvas?: { width: number; height: number } | undefined;
  },
): EditTimeline {
  const byId = new Map(items.map(item => [item.id, item]));
  const orderIndexById = new Map<string, number>();
  let rawDurationMs = 0;
  for (let i = 0; i < order.length; i++) {
    const id = order[i]!;
    if (!orderIndexById.has(id)) orderIndexById.set(id, i);
    const candidate = byId.get(id);
    if (candidate && sources[candidate.slot]) {
      rawDurationMs += Math.max(0, candidate.endMs - candidate.startMs);
    }
  }

  const hasAssembly = !isEditAssemblyEmpty(options?.assembly);
  const compiled = hasAssembly
    ? compileEditPlan(sources, items, order, options?.assembly, options?.canvas)
    : null;

  const subSegments: TimelineSubSegment[] = [];
  const groups: TimelineGroup[] = [];

  if (compiled) {
    for (let segIdx = 0; segIdx < compiled.segments.length; segIdx++) {
      const seg = compiled.segments[segIdx]!;
      const candidate = byId.get(seg.candidateId);
      const audioSource = sources[seg.audioSlot];
      const videoSource = sources[seg.videoSlot];
      if (!candidate || !audioSource || !videoSource) continue;
      const pictureCandidate = seg.pictureCandidateId ? byId.get(seg.pictureCandidateId) : undefined;
      const fitMode = options?.framingOf?.(pictureCandidate ?? candidate) ?? "contain";
      const audioGain = options?.audioGainOf?.(candidate) ?? 1;
      const isSplitAV = seg.videoSlot !== seg.audioSlot || seg.videoStartMs !== seg.audioStartMs;
      const sub: TimelineSubSegment = {
        segmentKey: `${segIdx}-${seg.candidateId}-${seg.videoSlot}-${seg.videoStartMs}`,
        subIndex: subSegments.length,
        orderIndex: orderIndexById.get(seg.candidateId) ?? 0,
        candidate,
        sourceIndex: seg.audioSlot + 1,
        source: audioSource,
        audioSlot: seg.audioSlot,
        audioStartMs: seg.audioStartMs,
        audioEndMs: seg.audioEndMs,
        videoSlot: seg.videoSlot,
        videoSourceIndex: seg.videoSlot + 1,
        videoSource,
        videoStartMs: seg.videoStartMs,
        videoEndMs: seg.videoEndMs,
        ...(pictureCandidate ? { pictureCandidate } : {}),
        isSplitAV,
        ...(seg.framing ? { framing: seg.framing } : {}),
        ...(seg.craftKind ? { craftKind: seg.craftKind } : {}),
        ...(seg.videoContinuesFromPrev ? { videoContinuesFromPrev: true } : {}),
        ...(seg.audioContinuesFromPrev ? { audioContinuesFromPrev: true } : {}),
        outputStartMs: seg.outputStartMs,
        outputEndMs: seg.outputEndMs,
        durationMs: seg.durationMs,
        fitMode,
        audioGain,
      };
      subSegments.push(sub);

      const prevGroup = groups.at(-1);
      const prevSub = prevGroup?.subSegments.at(-1);
      const canMerge = Boolean(
        prevGroup
          && prevSub
          && canMergeCompiledPhysicalSegments(
            {
              audioSlot: prevSub.audioSlot,
              audioEndMs: prevSub.audioEndMs,
              videoSlot: prevSub.videoSlot,
              videoEndMs: prevSub.videoEndMs,
              ...(prevSub.framing ? { framing: prevSub.framing } : {}),
            },
            {
              audioSlot: sub.audioSlot,
              audioStartMs: sub.audioStartMs,
              videoSlot: sub.videoSlot,
              videoStartMs: sub.videoStartMs,
              ...(sub.framing ? { framing: sub.framing } : {}),
            },
          )
          && prevSub.fitMode === fitMode
          && prevSub.audioGain === audioGain,
      );
      if (canMerge && prevGroup) {
        prevGroup.subSegments.push(sub);
        prevGroup.outputEndMs = sub.outputEndMs;
        prevGroup.sourceEndMs = sub.videoEndMs;
        prevGroup.videoEndMs = sub.videoEndMs;
        prevGroup.audioEndMs = sub.audioEndMs;
        prevGroup.durationMs += sub.durationMs;
        prevGroup.hasLocked = prevGroup.hasLocked || candidate.locked;
        prevGroup.hasRisk = prevGroup.hasRisk || Boolean(candidate.reviewHint || candidate.risks?.length);
      } else {
        groups.push({
          groupIndex: groups.length,
          slot: sub.videoSlot,
          sourceIndex: sub.videoSourceIndex,
          source: videoSource,
          outputStartMs: sub.outputStartMs,
          outputEndMs: sub.outputEndMs,
          sourceStartMs: sub.videoStartMs,
          sourceEndMs: sub.videoEndMs,
          audioSlot: sub.audioSlot,
          audioSourceIndex: sub.sourceIndex,
          audioSource,
          audioStartMs: sub.audioStartMs,
          audioEndMs: sub.audioEndMs,
          videoSlot: sub.videoSlot,
          videoSourceIndex: sub.videoSourceIndex,
          videoSource,
          videoStartMs: sub.videoStartMs,
          videoEndMs: sub.videoEndMs,
          ...(pictureCandidate ? { pictureCandidate } : {}),
          isSplitAV,
          ...(sub.framing ? { framing: sub.framing } : {}),
          ...(sub.craftKind ? { craftKind: sub.craftKind } : {}),
          ...(sub.videoContinuesFromPrev ? { videoContinuesFromPrev: true } : {}),
          ...(sub.audioContinuesFromPrev ? { audioContinuesFromPrev: true } : {}),
          durationMs: sub.durationMs,
          fitMode,
          audioGain,
          subSegments: [sub],
          hasLocked: candidate.locked,
          hasRisk: Boolean(candidate.reviewHint || candidate.risks?.length),
        });
      }
    }

    return {
      totalDurationMs: compiled.totalDurationMs,
      rawDurationMs,
      subSegments,
      groups,
      ...(compiled.appliedAssembly ? { appliedAssembly: compiled.appliedAssembly } : {}),
      assemblySummary: summarizeEditAssembly(compiled.appliedAssembly),
    };
  }

  let cursorMs = 0;
  for (let orderIndex = 0; orderIndex < order.length; orderIndex++) {
    const id = order[orderIndex]!;
    const candidate = byId.get(id);
    if (!candidate) continue;
    const source = sources[candidate.slot];
    if (!source) continue;
    const durationMs = Math.max(0, candidate.endMs - candidate.startMs);
    const fitMode = options?.framingOf?.(candidate) ?? "contain";
    const audioGain = options?.audioGainOf?.(candidate) ?? 1;
    const sub: TimelineSubSegment = {
      segmentKey: `${subSegments.length}-${candidate.id}-${candidate.slot}-${candidate.startMs}`,
      subIndex: subSegments.length,
      orderIndex,
      candidate,
      sourceIndex: candidate.slot + 1,
      source,
      audioSlot: candidate.slot,
      audioStartMs: candidate.startMs,
      audioEndMs: candidate.endMs,
      videoSlot: candidate.slot,
      videoSourceIndex: candidate.slot + 1,
      videoSource: source,
      videoStartMs: candidate.startMs,
      videoEndMs: candidate.endMs,
      isSplitAV: false,
      outputStartMs: cursorMs,
      outputEndMs: cursorMs + durationMs,
      durationMs,
      fitMode,
      audioGain,
    };
    cursorMs += durationMs;
    subSegments.push(sub);

    const prevGroup = groups.at(-1);
    const prevSub = prevGroup?.subSegments.at(-1);
    const canMerge = Boolean(
      prevGroup
        && prevSub
        && prevSub.candidate.slot === candidate.slot
        && prevSub.candidate.endMs === candidate.startMs
        && prevSub.fitMode === fitMode
        && prevSub.audioGain === audioGain,
    );
    if (canMerge && prevGroup) {
      prevGroup.subSegments.push(sub);
      prevGroup.outputEndMs = sub.outputEndMs;
      prevGroup.sourceEndMs = candidate.endMs;
      prevGroup.videoEndMs = candidate.endMs;
      prevGroup.audioEndMs = candidate.endMs;
      prevGroup.durationMs += durationMs;
      prevGroup.hasLocked = prevGroup.hasLocked || candidate.locked;
      prevGroup.hasRisk = prevGroup.hasRisk || Boolean(candidate.reviewHint || candidate.risks?.length);
    } else {
      groups.push({
        groupIndex: groups.length,
        slot: candidate.slot,
        sourceIndex: candidate.slot + 1,
        source,
        outputStartMs: sub.outputStartMs,
        outputEndMs: sub.outputEndMs,
        sourceStartMs: candidate.startMs,
        sourceEndMs: candidate.endMs,
        audioSlot: candidate.slot,
        audioSourceIndex: candidate.slot + 1,
        audioSource: source,
        audioStartMs: candidate.startMs,
        audioEndMs: candidate.endMs,
        videoSlot: candidate.slot,
        videoSourceIndex: candidate.slot + 1,
        videoSource: source,
        videoStartMs: candidate.startMs,
        videoEndMs: candidate.endMs,
        isSplitAV: false,
        durationMs,
        fitMode,
        audioGain,
        subSegments: [sub],
        hasLocked: candidate.locked,
        hasRisk: Boolean(candidate.reviewHint || candidate.risks?.length),
      });
    }
  }

  return {
    totalDurationMs: cursorMs,
    rawDurationMs: cursorMs,
    subSegments,
    groups,
    assemblySummary: "",
  };
}

export function mapOutputTimeToPosition(timeline: EditTimeline, outputMs: number): OutputTimeMapping | null {
  if (timeline.subSegments.length === 0) return null;
  const clampedOutputMs = Math.max(0, Math.min(timeline.totalDurationMs, outputMs));
  let subIndex = timeline.subSegments.findIndex(
    sub => clampedOutputMs >= sub.outputStartMs && clampedOutputMs < sub.outputEndMs,
  );
  if (subIndex < 0) {
    subIndex = timeline.subSegments.length - 1;
  }
  const subSegment = timeline.subSegments[subIndex]!;
  const groupIndex = timeline.groups.findIndex(group => group.subSegments.includes(subSegment));
  const group = timeline.groups[Math.max(0, groupIndex)]!;
  const offsetInSub = Math.max(0, Math.min(subSegment.durationMs, clampedOutputMs - subSegment.outputStartMs));
  const videoTimeMs = subSegment.videoStartMs + offsetInSub;
  const audioTimeMs = subSegment.audioStartMs + offsetInSub;
  return {
    subIndex,
    groupIndex: Math.max(0, groupIndex),
    subSegment,
    group,
    sourceTimeMs: videoTimeMs,
    videoTimeMs,
    audioTimeMs,
    clampedOutputMs,
  };
}

/**
 * 仅在实拍选段（highlights）的编译后画面序列中，识别前后同一画面素材且向前跳过一段原片（next.videoStartMs > prev.videoEndMs）的相邻镜头接点。
 * 已被下一镜无词反应前导覆盖（cover）的短尾对白段在画面上已切换为下镜连续画面，不再产生该处画面跳切提示；
 * 同源连续、跨源切换、倒序/重放回切与口播剪辑（speech）均不归入。
 */
export function collectSameSourceJumpCuts(
  mode: EditJob["mode"],
  timeline: EditTimeline,
  leadInWindowMs = 1500,
): TimelineJumpCut[] {
  if (mode !== "highlights" || timeline.groups.length < 2) return [];
  const cuts: TimelineJumpCut[] = [];
  for (let i = 1; i < timeline.groups.length; i++) {
    const prev = timeline.groups[i - 1]!;
    const next = timeline.groups[i]!;
    if (prev.videoSlot !== next.videoSlot) continue;
    if (next.videoStartMs <= prev.videoEndMs) continue;
    // 若上镜是由 L-cut/Cover 连续延伸而来的同源画面，允许最多回退 1.5s 到该连续画面流的真实起点（不跨入更早异源镜头）。
    let visualRunStartOutputMs = prev.outputStartMs;
    for (let j = i - 1; j > 0; j--) {
      const curG = timeline.groups[j]!;
      const earlierG = timeline.groups[j - 1]!;
      if (earlierG.videoSlot === curG.videoSlot && earlierG.videoEndMs === curG.videoStartMs) {
        visualRunStartOutputMs = earlierG.outputStartMs;
      } else {
        break;
      }
    }
    const cutOutputMs = prev.outputEndMs;
    const previewStartOutputMs = Math.max(visualRunStartOutputMs, cutOutputMs - Math.max(0, leadInWindowMs));
    const mappedLeadIn = mapOutputTimeToPosition(timeline, previewStartOutputMs);
    const leadInSub = mappedLeadIn
      ? mappedLeadIn.subSegment
      : prev.subSegments.at(-1)!;
    const afterSub = next.subSegments[0]!;
    cuts.push({
      index: cuts.length,
      prevGroupIndex: prev.groupIndex,
      nextGroupIndex: next.groupIndex,
      slot: prev.videoSlot,
      sourceIndex: prev.videoSourceIndex,
      cutOutputMs,
      previewStartOutputMs,
      skippedStartMs: prev.videoEndMs,
      skippedEndMs: next.videoStartMs,
      skippedDurationMs: next.videoStartMs - prev.videoEndMs,
      leadInCandidateId: (leadInSub.pictureCandidate ?? leadInSub.candidate).id,
      afterCandidateId: (afterSub.pictureCandidate ?? afterSub.candidate).id,
    });
  }
  return cuts;
}

export interface EditFinishedVersionInfo {
  revisionNumber: number | null;
  durationMs: number | null;
  /** 可读版本与时长标识，例如「v1 · 37 秒」「v2 · 52 秒」。 */
  versionTag: string;
  /** 当前任务对应成片是否早于本作品视频事项的最新草稿修订。 */
  isOlderThanCurrent: boolean;
  finishedRef: RevisionRef | null;
  currentVideoRef: RevisionRef | null;
  currentRevisionNumber: number | null;
  currentDurationMs: number | null;
  currentVersionTag: string;
}

/**
 * 为已成功出片的剪辑任务提取精确的视频修订号与时长标签，区分同作品多版本成片（如 v1 · 37 秒 vs v2 · 52 秒），
 * 同时判定该任务成片是否已被更新修订替代。
 */
export function describeEditFinishedVersion(
  job: EditJob,
  boundRun: Run | undefined,
  works: readonly Work[],
  artifacts: readonly ArtifactHead[],
  revisions: Readonly<Record<string, ArtifactRevision>>,
  allJobs: readonly EditJob[] = [],
): EditFinishedVersionInfo {
  const work = works.find(w => w.id === job.workId) ?? null;
  const resolved = boundRun && boundRun.state === "succeeded"
    ? resolveRunFinishedVideo(boundRun, work ? [work] : [], artifacts, revisions)
    : null;
  const resolvedRef = resolved && (resolved.kind === "review_target" || resolved.kind === "artifact_revision")
    ? resolved.ref
    : null;
  const resolvedHead = resolved && (resolved.kind === "review_target" || resolved.kind === "artifact_revision")
    ? resolved.head
    : resolvedRef ? (artifacts.find(a => a.id === resolvedRef.artifactId) ?? null) : null;
  const resolvedRev = resolved && (resolved.kind === "review_target" || resolved.kind === "artifact_revision")
    ? resolved.revision
    : resolvedRef ? (revisions[`${resolvedRef.artifactId}:${resolvedRef.revisionId}`] ?? null) : null;
  const resolvedMedia = resolvedRev?.content.format === "media" ? resolvedRev.content : null;

  let revisionNumber: number | null = resolvedRev?.revisionNumber
    ?? (resolvedHead && resolvedRef && resolvedHead.revisionId === resolvedRef.revisionId ? resolvedHead.revisionNumber : null);
  if (revisionNumber === null && allJobs.length > 1) {
    // 同一作品存在多个已提交成片且旧修订尚未缓存时，按创建先后给稳定版本序号，不依赖列表排序方向。
    const sameWorkSubmitted = allJobs
      .filter(candidate => candidate.workId === job.workId && candidate.state === "submitted" && Boolean(candidate.runId))
      .slice()
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id));
    if (sameWorkSubmitted.length > 1) {
      const idx = sameWorkSubmitted.findIndex(candidate => candidate.id === job.id);
      if (idx >= 0) revisionNumber = idx + 1;
    }
  }

  const durationMs = resolvedMedia?.durationMs ?? job.decision?.durationMs ?? null;
  const parts: string[] = [];
  if (revisionNumber !== null) parts.push(`v${revisionNumber}`);
  else if (job.decision) parts.push(`第 ${job.decision.revision} 版`);
  if (durationMs !== null) parts.push(formatDurationText(durationMs));
  const versionTag = parts.join(" · ");

  // 检查同视频事项的当前最新草稿修订，判断是否已是旧版成片
  const currentDraft = resolvedRef && work
    ? work.reviewGroups
        .flatMap(g => g.items)
        .map(i => i.draft)
        .find((d): d is Extract<NonNullable<typeof d>, { kind: "artifact_revision" }> =>
          d?.kind === "artifact_revision" && d.artifactId === resolvedRef.artifactId)
    : undefined;
  const currentVideoRef: RevisionRef | null = currentDraft
    ? { artifactId: currentDraft.artifactId, revisionId: currentDraft.revisionId }
    : resolvedHead && resolvedRef && resolvedHead.revisionId !== resolvedRef.revisionId
      ? { artifactId: resolvedHead.id, revisionId: resolvedHead.revisionId }
      : resolvedRef;
  const isOlderByVideo = Boolean(
    resolvedRef && currentVideoRef
      && currentVideoRef.artifactId === resolvedRef.artifactId
      && currentVideoRef.revisionId !== resolvedRef.revisionId,
  );
  const currentRev = currentVideoRef
    ? (revisions[`${currentVideoRef.artifactId}:${currentVideoRef.revisionId}`] ?? null)
    : null;
  const currentHead = currentVideoRef
    ? (artifacts.find(a => a.id === currentVideoRef.artifactId) ?? resolvedHead)
    : null;
  const currentRevisionNumber = currentRev?.revisionNumber
    ?? (currentHead && currentVideoRef && currentHead.revisionId === currentVideoRef.revisionId ? currentHead.revisionNumber : null);
  const currentDurationMs = currentRev?.content.format === "media" ? currentRev.content.durationMs : null;
  const currentParts: string[] = [];
  if (currentRevisionNumber !== null) currentParts.push(`v${currentRevisionNumber}`);
  if (currentDurationMs !== null) currentParts.push(formatDurationText(currentDurationMs));

  return {
    revisionNumber,
    durationMs,
    versionTag,
    isOlderThanCurrent: isOlderByVideo,
    finishedRef: resolvedRef,
    currentVideoRef,
    currentRevisionNumber,
    currentDurationMs,
    currentVersionTag: currentParts.join(" · "),
  };
}

export interface ReviewCheckEntry {
  candidate: EditCandidate;
  /** 仅真实语音转写/口播依据才可标为 asr_uncertain；实拍边界用 cut_boundary，画面/重复复核用 visual，实拍对白待核对/未保留用 dialogue。 */
  basis: "asr_uncertain" | "speech_risk" | "cut_boundary" | "visual" | "dialogue";
  kept: boolean;
}

export interface ReviewChecksSummary {
  entries: ReviewCheckEntry[];
  asrUncertainCount: number;
  boundaryCount: number;
  visualCount: number;
  dialogueCount: number;
  hasSpeechBasis: boolean;
  heading: string;
  actionPrefix: string;
}

function hasLowConfidenceFlag(candidate: EditCandidate | undefined): boolean {
  if (!candidate) return false;
  return candidate.reviewHint === "low_confidence" || Boolean(candidate.risks?.includes("low_confidence"));
}

function hasNonLowConfFlag(candidate: EditCandidate | undefined): boolean {
  if (!candidate) return false;
  if (candidate.reviewHint && candidate.reviewHint !== "low_confidence") return true;
  return Boolean(candidate.risks?.some(risk => risk !== "low_confidence"));
}

/**
 * 按真实分析依据与成片实际保留剪点汇总待核对项：
 * - 口播/有转写依据时保留完整事实风险与「识音存疑」计数；
 * - 实拍/无转写依据时绝不输出「识音存疑」，不把连续镜头内已合并窗口或已删减素材（如未选 S3）混计进剪点核对数。
 */
export function summarizeReviewChecks(options: {
  mode: EditJob["mode"];
  timeline: EditTimeline;
  kept: readonly EditCandidate[];
  removed: readonly EditCandidate[];
  hasCaptions: boolean;
}): ReviewChecksSummary {
  const hasSpeechBasis = options.mode === "speech"
    || options.hasCaptions
    || options.kept.some(candidate => candidate.kind === "speech");

  if (hasSpeechBasis) {
    const entries: ReviewCheckEntry[] = [];
    const seen = new Set<string>();
    const pushIfFlagged = (candidate: EditCandidate, kept: boolean) => {
      if (seen.has(candidate.id)) return;
      if (!candidate.reviewHint && !candidate.risks?.length) return;
      seen.add(candidate.id);
      entries.push({
        candidate,
        basis: hasLowConfidenceFlag(candidate) ? "asr_uncertain" : "speech_risk",
        kept,
      });
    };
    for (const candidate of options.kept) pushIfFlagged(candidate, true);
    for (const candidate of options.removed) pushIfFlagged(candidate, false);
    const asrUncertainCount = entries.filter(entry => entry.basis === "asr_uncertain").length;
    const heading = asrUncertainCount > 0
      ? `建议核对 ${entries.length} 处，其中 ${asrUncertainCount} 处识音存疑`
      : `建议核对 ${entries.length} 处`;
    return {
      entries,
      asrUncertainCount,
      boundaryCount: 0,
      visualCount: 0,
      dialogueCount: 0,
      hasSpeechBasis: true,
      heading,
      actionPrefix: "回听",
    };
  }

  // 实拍/非口播模式：保留实际保留镜头的裁切边界与画面复核，并补充未保留的独特对白/识音存疑片段以便定位回听和一键恢复。
  const entries: ReviewCheckEntry[] = [];
  const seenIds = new Set<string>();
  for (let gi = 0; gi < options.timeline.groups.length; gi++) {
    const group = options.timeline.groups[gi]!;
    const first = group.subSegments[0]?.candidate;
    const last = group.subSegments.at(-1)?.candidate;
    let audioRunStartMs = group.audioStartMs;
    for (let j = gi; j > 0; j--) {
      const curG = options.timeline.groups[j]!;
      const prevG = options.timeline.groups[j - 1]!;
      if (prevG.audioSlot === curG.audioSlot && prevG.audioEndMs === curG.audioStartMs) {
        audioRunStartMs = prevG.audioStartMs;
      } else {
        break;
      }
    }
    let audioRunEndMs = group.audioEndMs;
    for (let j = gi; j + 1 < options.timeline.groups.length; j++) {
      const curG = options.timeline.groups[j]!;
      const nextG = options.timeline.groups[j + 1]!;
      if (nextG.audioSlot === curG.audioSlot && curG.audioEndMs === nextG.audioStartMs) {
        audioRunEndMs = nextG.audioEndMs;
      } else {
        break;
      }
    }
    const trimmedStart = audioRunStartMs > 0;
    const trimmedEnd = audioRunEndMs < group.audioSource.durationMs;
    let recordedForGroup = false;

    const uncertainDialogueSub = group.subSegments.find(
      sub => sub.candidate.audioState === "speech_unverified"
        && hasLowConfidenceFlag(sub.candidate)
        && (Boolean(sub.candidate.dialogue?.trim()) || sub.candidate.reason.includes("对白")),
    );
    if (uncertainDialogueSub && !seenIds.has(uncertainDialogueSub.candidate.id)) {
      seenIds.add(uncertainDialogueSub.candidate.id);
      entries.push({ candidate: uncertainDialogueSub.candidate, basis: "dialogue", kept: true });
      recordedForGroup = true;
    }

    if (!recordedForGroup && trimmedEnd && last && hasLowConfidenceFlag(last) && !seenIds.has(last.id)) {
      seenIds.add(last.id);
      entries.push({ candidate: last, basis: "cut_boundary", kept: true });
      recordedForGroup = true;
    } else if (!recordedForGroup && trimmedStart && first && hasLowConfidenceFlag(first) && !seenIds.has(first.id)) {
      seenIds.add(first.id);
      entries.push({ candidate: first, basis: "cut_boundary", kept: true });
      recordedForGroup = true;
    }

    if (!recordedForGroup) {
      const visualSub = group.subSegments.find(sub => hasNonLowConfFlag(sub.candidate));
      if (visualSub && !seenIds.has(visualSub.candidate.id)) {
        seenIds.add(visualSub.candidate.id);
        const basis = visualSub.candidate.distinctAudio && (visualSub.candidate.audioState === "speech" || visualSub.candidate.audioState === "speech_unverified")
          ? "dialogue"
          : "visual";
        entries.push({ candidate: visualSub.candidate, basis, kept: true });
      }
    }
  }

  for (const candidate of options.removed) {
    if (seenIds.has(candidate.id)) continue;
    // 无声初筛/无声精选因预算未保留但本地检出独特对白或不同原声时，显式列入可定位、可一键恢复的对白核对项。
    if (
      candidate.reviewHint === "fact"
      && !candidate.duplicateOf
      && (candidate.distinctAudio || candidate.audioState === "speech" || candidate.audioState === "speech_unverified")
    ) {
      seenIds.add(candidate.id);
      entries.push({ candidate, basis: "dialogue", kept: false });
    }
  }

  const boundaryCount = entries.filter(entry => entry.basis === "cut_boundary").length;
  const visualCount = entries.filter(entry => entry.basis === "visual").length;
  const dialogueCount = entries.filter(entry => entry.basis === "dialogue").length;
  const parts: string[] = [];
  if (dialogueCount > 0) parts.push(`${dialogueCount} 处对白待回听核对`);
  if (boundaryCount > 0) parts.push(`${boundaryCount} 处剪点边界待复核`);
  if (visualCount > 0) parts.push(`${visualCount} 处画面复核`);
  const heading = parts.length > 1
    ? `建议核对 ${entries.length} 处（${parts.join("，")}）`
    : dialogueCount > 0
      ? `建议核对 ${entries.length} 处（对白待回听核对）`
      : boundaryCount > 0
        ? `建议核对 ${entries.length} 处（剪点边界待复核）`
        : `建议核对 ${entries.length} 处（画面复核）`;

  return {
    entries,
    asrUncertainCount: 0,
    boundaryCount,
    visualCount,
    dialogueCount,
    hasSpeechBasis: false,
    heading,
    actionPrefix: dialogueCount > 0 && boundaryCount === 0 && visualCount === 0 ? "回听" : "复核",
  };
}

/**
 * 精确判断某个审阅事项草稿是否绑定到当前作品的待剪辑方案。
 * 仅对 work.editJobId 与所选 decision.plan 精确匹配且尚未提交渲染的草稿返回对应任务；
 * 绝不按 role === "plan" 全局拦截其他方案稿。已认可但未渲染的老记录仍允许进入剪辑。
 */
export function matchPendingEditPlan(
  work: Pick<Work, "id" | "editJobId">,
  item: Pick<ReviewItem, "draft">,
  editJobs: readonly EditJob[],
): EditJob | null {
  if (!work.editJobId) return null;
  if (!item.draft || item.draft.kind !== "artifact_revision") return null;
  const job = editJobs.find(candidate => candidate.id === work.editJobId && candidate.workId === work.id);
  if (!job || !job.decision) return null;
  if (
    job.decision.plan.artifactId !== item.draft.artifactId
    || job.decision.plan.revisionId !== item.draft.revisionId
  ) {
    return null;
  }
  if (job.state === "cancelled" || (job.state === "submitted" && job.runId)) return null;
  return job;
}

/**
 * 解析某个已绑定 run 的成片视频播放目标：
 * 只从该 run 的 outputRevisions 与产物种类/修订中选定视频，优先匹配该作品的精确审阅事项；
 * 绝不盲用 index 0、当前最新稿、第一条源片或最近一次制作。多视频无法唯一确定时返回候选列表。
 */
export function resolveRunFinishedVideo(
  run: Run,
  works: readonly Work[],
  artifacts: readonly ArtifactHead[],
  revisions: Readonly<Record<string, ArtifactRevision>>,
  referenceErrors: Readonly<Record<string, string>> = {},
): FinishedVideoResolution {
  if (!run.outputRevisions.length) {
    return { kind: "missing", message: "这次制作尚未生成可播放的视频产出，可查看制作记录核实。" };
  }
  const work = works.find(candidate => candidate.id === run.workId) ?? null;
  const findReviewTarget = (ref: RevisionRef) => {
    if (!work) return undefined;
    const exactVideo: Array<{ workId: string; groupId: string; itemId: string; artifactId: string; revisionId: string }> = [];
    const exactAny: Array<{ workId: string; groupId: string; itemId: string; artifactId: string; revisionId: string }> = [];
    for (const group of work.reviewGroups) {
      for (const item of group.items) {
        const sources = [item.draft, item.approved, item.finalizedSource];
        const hit = sources.some(
          source => source?.kind === "artifact_revision"
            && source.artifactId === ref.artifactId
            && source.revisionId === ref.revisionId,
        );
        if (!hit) continue;
        const target = {
          workId: work.id,
          groupId: group.id,
          itemId: item.id,
          artifactId: ref.artifactId,
          revisionId: ref.revisionId,
        };
        if (item.role === "video") exactVideo.push(target);
        else exactAny.push(target);
      }
    }
    if (exactVideo.length === 1) return exactVideo[0];
    if (exactVideo.length === 0 && exactAny.length === 1) return exactAny[0];
    return undefined;
  };

  let hadReadError = false;
  const videos: Array<{
    ref: RevisionRef;
    head: ArtifactHead | null;
    revision: ArtifactRevision | null;
    target?: { workId: string; groupId: string; itemId: string; artifactId: string; revisionId: string };
  }> = [];

  for (const ref of run.outputRevisions) {
    const head = artifacts.find(item => item.id === ref.artifactId) ?? null;
    const revision = revisions[`${ref.artifactId}:${ref.revisionId}`] ?? null;
    const artErr = referenceErrors[`artifact:${ref.artifactId}`];
    const revErr = referenceErrors[`revision:${ref.artifactId}:${ref.revisionId}`];
    if (artErr || revErr) hadReadError = true;
    const isVideo = head?.kind === "video"
      || (revision?.content.format === "media" && revision.content.mimeType.startsWith("video/"));
    if (!isVideo) continue;
    const target = findReviewTarget(ref);
    videos.push({ ref, head, revision, ...(target ? { target } : {}) });
  }

  if (videos.length === 0) {
    if (hadReadError) {
      return { kind: "error", message: "成片产出信息读取失败，请重试或查看制作记录。" };
    }
    return { kind: "missing", message: "这次制作的输出中未找到成片视频，可查看制作记录。" };
  }

  if (videos.length === 1) {
    const only = videos[0]!;
    if (only.revision?.archivedAt) {
      return {
        kind: "cleaned",
        ref: only.ref,
        message: "该版成片文件已被清理，暂无法播放。可以重试读取或查看制作记录。",
      };
    }
    if (!only.revision && (referenceErrors[`revision:${only.ref.artifactId}:${only.ref.revisionId}`])) {
      return { kind: "error", message: "成片视频修订读取失败，请重试。" };
    }
    if (only.target) {
      return { kind: "review_target", ref: only.ref, target: only.target, revision: only.revision, head: only.head };
    }
    return { kind: "artifact_revision", ref: only.ref, revision: only.revision, head: only.head };
  }

  // 多条视频输出：优先检查是否有唯一匹配的 video 审阅事项；否则列出候选让用户明确选择，绝不盲选第 0 项。
  const targeted = videos.filter(entry => entry.target);
  if (targeted.length === 1) {
    const only = targeted[0]!;
    if (only.revision?.archivedAt) {
      return {
        kind: "cleaned",
        ref: only.ref,
        message: "该版成片文件已被清理，暂无法播放。可以重试读取或查看制作记录。",
      };
    }
    return { kind: "review_target", ref: only.ref, target: only.target!, revision: only.revision, head: only.head };
  }

  return {
    kind: "ambiguous",
    candidates: videos.map((entry, index) => ({
      ref: entry.ref,
      title: entry.head?.title ?? `成片视频 ${index + 1}`,
      revisionNumber: entry.revision?.revisionNumber ?? null,
      durationMs: entry.revision?.content.format === "media" ? entry.revision.content.durationMs : null,
      ...(entry.target ? { target: entry.target } : {}),
    })),
  };
}
