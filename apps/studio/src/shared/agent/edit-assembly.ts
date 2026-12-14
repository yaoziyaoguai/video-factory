import type {
  EditAssembly,
  EditCandidate,
  EditSource,
  FramingPreset,
} from "./generated/contracts.js";

export const FRAMING_PRESETS: Record<
  FramingPreset,
  { scale: number; anchorX: number; anchorY: number }
> = {
  tight_upper: { scale: 1.30, anchorX: 0.50, anchorY: 0.20 },
  tight_center: { scale: 1.25, anchorX: 0.50, anchorY: 0.50 },
  tight_left: { scale: 1.85, anchorX: 0.10, anchorY: 0.20 },
  tight_right: { scale: 1.85, anchorX: 0.90, anchorY: 0.20 },
};

export const MIN_LCUT_LEAD_MS = 300;
export const MAX_LCUT_LEAD_MS = 1200;
export const MAX_COVER_DURATION_MS = 2500;
export const MAX_COVER_TRIM_START_MS = 600;
export const MAX_COVER_EXTRA_SLACK_MS = 200;
export const MIN_COVERED_TARGET_DURATION_MS = 600;
export const MIN_MAIN_VISUAL_AFTER_LCUT_MS = 750;
export const MIN_NEXT_REMAINING_MS = 1000;
export const MAX_PHYSICAL_SEGMENTS = 24;
export const MAX_COMPILED_DURATION_MS = 120_000;
/** 控制单次成片自动近景数量上限，避免整片过度裁切。 */
export const MAX_SIDE_FRAMINGS = 2;
export const MAX_TOTAL_FRAMINGS = 4;

export interface CompiledEditSegment {
  /** 音频归属原候选 ID（对应 EditDecision.order 中的项）。 */
  candidateId: string;
  /** 音频与字幕基准（直映 MixedConcatSegment.inputSlot / startMs）。 */
  audioSlot: number;
  audioStartMs: number;
  audioEndMs: number;
  /** 实际显示画面来源（无覆盖时等于 audioSlot/audioStartMs；有 L-cut/Cover 时为下镜头部）。 */
  videoSlot: number;
  videoStartMs: number;
  videoEndMs: number;
  /** 仅当画面来自相邻下镜时提供，便于前端标示与跳转。 */
  pictureCandidateId?: string;
  durationMs: number;
  outputStartMs: number;
  outputEndMs: number;
  framing?: FramingPreset;
  craftKind?: "l_cut" | "cover";
  /** 与上一段画面同源连续且同构图（L-cut 桥接进入下镜剩余段时为 true），供播放器不断画切音。 */
  videoContinuesFromPrev?: boolean;
  /** 与上一段音频同源连续（L-cut 主体进入桥接段时为 true），供播放器不断音切画、FFmpeg 合并音流。 */
  audioContinuesFromPrev?: boolean;
}

export interface CompiledEditPlan {
  segments: CompiledEditSegment[];
  /** 成片总长 = sum(segments.durationMs) = sum(kept) - sum(消耗的 Δ)。 */
  totalDurationMs: number;
  /** 经边界与 24 段硬限复核后实际生效的 assembly；无生效项时 undefined。 */
  appliedAssembly?: EditAssembly;
}

type CoverEntry = NonNullable<EditAssembly["covers"]>[number];
type LCutEntry = NonNullable<EditAssembly["lCuts"]>[number];
type FramingEntry = NonNullable<EditAssembly["framings"]>[number];

export function isFramingPreset(value: unknown): value is FramingPreset {
  return value === "tight_upper" || value === "tight_center" || value === "tight_left" || value === "tight_right";
}

export function isSideFramingPreset(value: unknown): value is "tight_left" | "tight_right" {
  return value === "tight_left" || value === "tight_right";
}

/**
 * 核验镜头是否满足受控近景构图条件：
 * - 全部近景预设均要求源短边 >= 720px 且与成片画幅比例接近（|ln(srcRatio/outRatio)| <= 0.25），
 *   过小分辨率或跨画幅差异大一律禁止；
 * - tight_left / tight_right（1.85× 侧向单人特写）：额外限定竖屏原片（height > width）且输出为竖屏，
 *   配合视觉模型确认单侧平稳主体与数量/防反复切限制使用；
 * - 当提供目标画幅与具体预设时，按默认 contain_pad 缩放与预设裁切窗口做精确几何校验：
 *   若裁切窗口仍会覆盖左右或上下填充区（如窄长竖屏侧裁带入黑边），直接不采用该自动近景。
 */
export function framingAllowedForSource(
  source: Pick<EditSource, "width" | "height"> | undefined,
  canvas?: { width: number; height: number },
  preset?: FramingPreset,
): boolean {
  if (!source || !source.width || !source.height) return false;
  const shortSide = Math.min(source.width, source.height);
  if (shortSide < 720) return false;
  if (isSideFramingPreset(preset) && source.height <= source.width) return false;
  if (canvas && canvas.width > 0 && canvas.height > 0) {
    const srcRatio = source.width / source.height;
    const outRatio = canvas.width / canvas.height;
    if (Math.abs(Math.log(srcRatio / outRatio)) > 0.25) return false;
    if (isSideFramingPreset(preset) && canvas.height <= canvas.width) return false;
    if (preset) {
      const spec = FRAMING_PRESETS[preset];
      const { width, height } = canvas;
      // 与 visual-normalize.ts 默认 contain_pad + crop 口径保持一致。
      const frameW = Math.max(width + 2, Math.round((width * spec.scale) / 2) * 2);
      const frameH = Math.max(height + 2, Math.round((height * spec.scale) / 2) * 2);
      let scaledW: number;
      let scaledH: number;
      if (source.width * frameH <= source.height * frameW) {
        scaledH = Math.max(2, Math.floor(frameH / 2) * 2);
        scaledW = Math.min(frameW, Math.max(2, Math.floor(((scaledH * source.width) / source.height + 1e-9) / 2) * 2));
      } else {
        scaledW = Math.max(2, Math.floor(frameW / 2) * 2);
        scaledH = Math.min(frameH, Math.max(2, Math.floor(((scaledW * source.height) / source.width + 1e-9) / 2) * 2));
      }
      const padX = Math.floor((frameW - scaledW) / 2);
      const padY = Math.floor((frameH - scaledH) / 2);
      // YUV420p 下 FFmpeg pad 会将奇数偏移向下对齐到偶数，右侧/底部多 1px 填充，取交集确保零黑边。
      const safeLeft = Math.ceil((frameW - scaledW) / 2);
      const safeRight = padX - (padX % 2) + scaledW;
      const safeTop = Math.ceil((frameH - scaledH) / 2);
      const safeBottom = padY - (padY % 2) + scaledH;
      const cropX = Math.min(frameW - width, Math.max(0, Math.round(((frameW - width) * spec.anchorX) / 2) * 2));
      const cropY = Math.min(frameH - height, Math.max(0, Math.round(((frameH - height) * spec.anchorY) / 2) * 2));
      if (
        cropX < safeLeft
        || cropX + width > safeRight
        || cropY < safeTop
        || cropY + height > safeBottom
      ) {
        return false;
      }
    }
  }
  return true;
}

/** 与 source-edit.ts assemble() 同口径：仅音频、画面均同源首尾相接且构图相同时合并为同一物理段。 */
export function canMergeCompiledPhysicalSegments(
  prev: Pick<CompiledEditSegment, "audioSlot" | "audioEndMs" | "videoSlot" | "videoEndMs" | "framing">,
  cur: Pick<CompiledEditSegment, "audioSlot" | "audioStartMs" | "videoSlot" | "videoStartMs" | "framing">,
): boolean {
  return (
    prev.audioSlot === cur.audioSlot
    && prev.audioEndMs === cur.audioStartMs
    && prev.videoSlot === cur.videoSlot
    && prev.videoEndMs === cur.videoStartMs
    && (prev.framing ?? undefined) === (cur.framing ?? undefined)
  );
}

export function compiledPhysicalSegmentCount(segments: readonly CompiledEditSegment[]): number {
  let count = 0;
  for (let i = 0; i < segments.length; i++) {
    const prev = segments[i - 1];
    const cur = segments[i]!;
    if (!prev || !canMergeCompiledPhysicalSegments(prev, cur)) count++;
  }
  return count;
}

export function isEditAssemblyEmpty(assembly: EditAssembly | undefined): boolean {
  if (!assembly) return true;
  return (
    (!assembly.lCuts || assembly.lCuts.length === 0)
    && (!assembly.covers || assembly.covers.length === 0)
    && (!assembly.framings || assembly.framings.length === 0)
  );
}

/** 规范化比较两份 EditAssembly 是否完全一致，用于冻结确认端拦截重新编译漂移。 */
export function normalizeEditAssemblyForCompare(assembly: EditAssembly | undefined): EditAssembly | null {
  if (isEditAssemblyEmpty(assembly)) return null;
  const out: EditAssembly = {};
  if (assembly?.lCuts?.length) {
    out.lCuts = assembly.lCuts.map(c => ({ fromId: c.fromId, toId: c.toId, leadMs: c.leadMs }));
  }
  if (assembly?.covers?.length) {
    out.covers = assembly.covers.map(c => ({
      targetId: c.targetId,
      coverId: c.coverId,
      ...(c.framing ? { framing: c.framing } : {}),
      ...(c.trimStartMs ? { trimStartMs: c.trimStartMs } : {}),
      ...(c.coverOffsetMs ? { coverOffsetMs: c.coverOffsetMs } : {}),
    }));
  }
  if (assembly?.framings?.length) {
    out.framings = assembly.framings.map(f => ({ candidateId: f.candidateId, preset: f.preset }));
  }
  return out;
}

export function sameEditAssembly(a: EditAssembly | undefined, b: EditAssembly | undefined): boolean {
  return JSON.stringify(normalizeEditAssemblyForCompare(a)) === JSON.stringify(normalizeEditAssemblyForCompare(b));
}

/** 服务端确认/发布端严格核对 order 完整性：拒绝重复 id、缺失候选、缺失原片或非正时长，绝不静默跳过。 */
export function editOrderIntegrityIssue(
  sources: readonly EditSource[],
  items: readonly EditCandidate[],
  order: readonly string[],
): string | null {
  if (!order.length) return "还没有合适的完整片段，请从未选中区间恢复。";
  const byId = new Map(items.map(item => [item.id, item]));
  const seen = new Set<string>();
  for (const id of order) {
    if (seen.has(id)) return "选段顺序包含重复片段，请刷新核对后再确认。";
    seen.add(id);
    const candidate = byId.get(id);
    if (!candidate) return "选段引用了不存在的片段，请刷新核对后再确认。";
    const source = sources[candidate.slot];
    if (!source) return "选段引用的原片素材缺失，无法继续。";
    if (candidate.endMs <= candidate.startMs || candidate.endMs > source.durationMs) {
      return "选段区间超出原片有效范围，请刷新核对后再确认。";
    }
  }
  return null;
}

/** 生成中性、不含对白原文的声画修饰摘要短句，供服务端摘要与界面提示复用。 */
export function summarizeEditAssembly(assembly: EditAssembly | undefined): string {
  if (isEditAssemblyEmpty(assembly)) return "";
  const parts: string[] = [];
  if (assembly?.lCuts?.length) parts.push(`${assembly.lCuts.length} 处声画提前切镜`);
  if (assembly?.covers?.length) parts.push(`${assembly.covers.length} 处反应镜头覆盖`);
  // 同候选 Cover 与紧随其后的同预设构图属同一连续近景，按 candidateId+preset 去重计数。
  const framingKeys = new Set<string>();
  for (const f of assembly?.framings ?? []) {
    framingKeys.add(`${f.candidateId}:${f.preset}`);
  }
  for (const c of assembly?.covers ?? []) {
    if (c.framing) framingKeys.add(`${c.coverId}:${c.framing}`);
  }
  if (framingKeys.size > 0) parts.push(`${framingKeys.size} 处近景构图`);
  return parts.length ? `已自动优化${parts.join("、")}` : "";
}

function hasDialogueSpeechTarget(candidate: EditCandidate): boolean {
  return Boolean(
    candidate.dialogue?.trim()
    || candidate.audioState === "speech"
    || candidate.audioState === "speech_unverified",
  );
}

/**
 * 核验相邻下镜头部是否可安全切入（不掐词、不叠词）：
 * - 有本地 craftSignals.speechLeadInMs 时，直接核验其满足 requiredMs（已扣 >=150ms 护词余量）；
 * - 缺少本地 lead 信号时，仅允许明确无音轨或明确 audioState="silent" 且无对白文本，
 *   对 unknown / ambient / speech / speech_unverified 一律拒绝。
 */
export function hasSafeHeadLeadIn(
  next: EditCandidate,
  nextSource: Pick<EditSource, "hasAudio">,
  requiredMs: number,
): boolean {
  if (requiredMs <= 0) return false;
  const leadIn = next.craftSignals?.speechLeadInMs;
  if (leadIn !== undefined) {
    return Number.isFinite(leadIn) && leadIn >= requiredMs;
  }
  if (!nextSource.hasAudio) return !next.dialogue?.trim();
  return next.audioState === "silent" && !next.dialogue?.trim();
}

function materializeCompiledSegments(
  kept: readonly EditCandidate[],
  coversByIndex: ReadonlyMap<number, CoverEntry>,
  lCutsByIndex: ReadonlyMap<number, LCutEntry>,
  framingsById: ReadonlyMap<string, FramingPreset>,
): CompiledEditSegment[] {
  const raw: Omit<CompiledEditSegment, "outputStartMs" | "outputEndMs" | "videoContinuesFromPrev" | "audioContinuesFromPrev">[] = [];
  for (let i = 0; i < kept.length; i++) {
    const cur = kept[i]!;
    const prev = kept[i - 1];
    const next = kept[i + 1];
    const prevCover = coversByIndex.get(i - 1);
    const prevLCut = lCutsByIndex.get(i - 1);
    const headConsumedMs = prevCover && prev
      ? (prevCover.coverOffsetMs ?? prevCover.trimStartMs ?? 0) + ((prev.endMs - prev.startMs) - (prevCover.trimStartMs ?? 0))
      : prevLCut
        ? prevLCut.leadMs
        : 0;
    const effStartMs = cur.startMs + headConsumedMs;
    const effEndMs = cur.endMs;
    const effDur = effEndMs - effStartMs;
    if (effDur <= 0) continue;

    const cover = coversByIndex.get(i);
    if (cover && next && headConsumedMs === 0) {
      const trimStartMs = cover.trimStartMs ?? 0;
      const coverOffsetMs = cover.coverOffsetMs ?? trimStartMs;
      const coveredDur = effDur - trimStartMs;
      raw.push({
        candidateId: cur.id,
        audioSlot: cur.slot,
        audioStartMs: cur.startMs + trimStartMs,
        audioEndMs: cur.endMs,
        videoSlot: next.slot,
        videoStartMs: next.startMs + coverOffsetMs,
        videoEndMs: next.startMs + coverOffsetMs + coveredDur,
        pictureCandidateId: next.id,
        durationMs: coveredDur,
        ...(cover.framing ? { framing: cover.framing } : {}),
        craftKind: "cover",
      });
      continue;
    }

    const lCut = lCutsByIndex.get(i);
    if (lCut && next && effDur > lCut.leadMs) {
      const mainDur = effDur - lCut.leadMs;
      const splitAudioMs = effStartMs + mainDur;
      const curFraming = framingsById.get(cur.id);
      const nextFraming = framingsById.get(next.id);
      raw.push({
        candidateId: cur.id,
        audioSlot: cur.slot,
        audioStartMs: effStartMs,
        audioEndMs: splitAudioMs,
        videoSlot: cur.slot,
        videoStartMs: effStartMs,
        videoEndMs: splitAudioMs,
        durationMs: mainDur,
        ...(curFraming ? { framing: curFraming } : {}),
      });
      raw.push({
        candidateId: cur.id,
        audioSlot: cur.slot,
        audioStartMs: splitAudioMs,
        audioEndMs: effEndMs,
        videoSlot: next.slot,
        videoStartMs: next.startMs,
        videoEndMs: next.startMs + lCut.leadMs,
        pictureCandidateId: next.id,
        durationMs: lCut.leadMs,
        ...(nextFraming ? { framing: nextFraming } : {}),
        craftKind: "l_cut",
      });
      continue;
    }

    const framing = framingsById.get(cur.id);
    raw.push({
      candidateId: cur.id,
      audioSlot: cur.slot,
      audioStartMs: effStartMs,
      audioEndMs: effEndMs,
      videoSlot: cur.slot,
      videoStartMs: effStartMs,
      videoEndMs: effEndMs,
      durationMs: effDur,
      ...(framing ? { framing } : {}),
    });
  }

  const segments: CompiledEditSegment[] = [];
  let cursorMs = 0;
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]!;
    const prev = segments[i - 1];
    const videoContinuesFromPrev = Boolean(
      prev
        && prev.videoSlot === item.videoSlot
        && prev.videoEndMs === item.videoStartMs
        && (prev.framing ?? undefined) === (item.framing ?? undefined),
    );
    const audioContinuesFromPrev = Boolean(
      prev
        && prev.audioSlot === item.audioSlot
        && prev.audioEndMs === item.audioStartMs,
    );
    segments.push({
      ...item,
      outputStartMs: cursorMs,
      outputEndMs: cursorMs + item.durationMs,
      ...(videoContinuesFromPrev ? { videoContinuesFromPrev: true } : {}),
      ...(audioContinuesFromPrev ? { audioContinuesFromPrev: true } : {}),
    });
    cursorMs += item.durationMs;
  }
  return segments;
}

function normalizeAppliedAssembly(
  covers: CoverEntry[],
  lCuts: LCutEntry[],
  framings: FramingEntry[],
): EditAssembly | undefined {
  const out: EditAssembly = {};
  if (lCuts.length) out.lCuts = lCuts;
  if (covers.length) out.covers = covers;
  if (framings.length) out.framings = framings;
  return isEditAssemblyEmpty(out) ? undefined : out;
}

/**
 * 共享纯编译器（source-edit / edit-service / edit-presentation 共用唯一事实口径）：
 * - 输入纯原片顺序 `order` 与可选 `assembly`，输出逐候选声画子段 `segments`（可能因 L-cut 拆开，非最终合并物理段）；
 * - 严格核验同源前跳 Cover 条件、跨源、未锁、仅消耗相邻下镜无词前导、无相邻覆盖链冲突、画幅/分辨率及双连续同构图合并后物理段 <= 24；
 * - 若 order 存在缺失/重复项，不静默去重且停用所有 assembly 修饰（确认端另用 editOrderIntegrityIssue 显式拒绝）。
 */
export function compileEditPlan(
  sources: readonly EditSource[],
  items: readonly EditCandidate[],
  order: readonly string[],
  assembly?: EditAssembly,
  canvas?: { width: number; height: number },
): CompiledEditPlan {
  const byId = new Map<string, EditCandidate>();
  for (const item of items) byId.set(item.id, item);

  const kept: EditCandidate[] = [];
  const indexById = new Map<string, number>();
  let orderHasAnomaly = false;
  for (const id of order) {
    const candidate = byId.get(id);
    if (!candidate) {
      orderHasAnomaly = true;
      continue;
    }
    const source = sources[candidate.slot];
    if (!source || candidate.endMs <= candidate.startMs) {
      orderHasAnomaly = true;
      continue;
    }
    if (indexById.has(id)) {
      orderHasAnomaly = true;
    } else {
      indexById.set(id, kept.length);
    }
    kept.push(candidate);
  }

  if (kept.length === 0) {
    return { segments: [], totalDurationMs: 0 };
  }

  if (orderHasAnomaly || isEditAssemblyEmpty(assembly)) {
    const segments = materializeCompiledSegments(kept, new Map(), new Map(), new Map());
    const totalDurationMs = segments.reduce((sum, seg) => sum + seg.durationMs, 0);
    return { segments, totalDurationMs };
  }

  // 1. 按顺序校验 Cover：仅允许「真实同源前跳 + 短对白目标 + 跨源相邻下镜安全前导」，且禁止相邻覆盖链争用同一窗口。
  const validCoversByIndex = new Map<number, CoverEntry>();
  const headConsumedByIndex = new Map<number, number>();
  let sideFramingCount = 0;
  let totalFramingCount = 0;
  const lastSideFramingBySlot = new Map<number, "tight_left" | "tight_right">();
  const coverFramingByCandidateId = new Map<string, FramingPreset>();
  const orderedCovers = [...(assembly?.covers ?? [])]
    .map(entry => ({ entry, idx: indexById.get(entry.targetId) }))
    .filter((row): row is { entry: CoverEntry; idx: number } => row.idx !== undefined)
    .sort((a, b) => a.idx - b.idx);

  for (const { entry, idx } of orderedCovers) {
    if (idx < 1 || idx + 1 >= kept.length) continue;
    if (
      validCoversByIndex.has(idx)
      || validCoversByIndex.has(idx - 1)
      || validCoversByIndex.has(idx + 1)
      || headConsumedByIndex.has(idx)
      || headConsumedByIndex.has(idx + 1)
    ) continue;
    const prev = kept[idx - 1]!;
    const target = kept[idx]!;
    const cover = kept[idx + 1]!;
    if (cover.id !== entry.coverId) continue;
    // 必须是同源向前跳切后的短对白目标，绝不接受任意相邻画面覆盖。
    if (prev.slot !== target.slot || target.startMs <= prev.endMs) continue;
    if (!hasDialogueSpeechTarget(target)) continue;
    if (target.slot === cover.slot) continue;
    if (target.locked || target.requiredRange || cover.locked || cover.requiredRange) continue;
    const targetSource = sources[target.slot]!;
    const coverSource = sources[cover.slot]!;
    if (!targetSource.hasAudio) continue;
    const targetDur = target.endMs - target.startMs;
    const coverDur = cover.endMs - cover.startMs;
    if (targetDur < 250 || targetDur > MAX_COVER_DURATION_MS) continue;
    // 可选紧贴偏移（trimStartMs + coverOffsetMs）：仅当两侧均有可靠 speechLeadInMs 时生效，
    // 压去目标短句开头无词死空白并贴近下镜第一句前反应窗；不合法时退回无偏移核验。
    let trimStartMs = 0;
    let coverOffsetMs = 0;
    const rawTrim = entry.trimStartMs ?? 0;
    const rawOffset = entry.coverOffsetMs ?? rawTrim;
    if (rawTrim > 0 || rawOffset > 0) {
      const targetLead = target.craftSignals?.speechLeadInMs;
      const coverLead = cover.craftSignals?.speechLeadInMs;
      const qTrim = Math.floor(rawTrim / 50) * 50;
      const qOffset = Math.floor(rawOffset / 50) * 50;
      const extraSlack = qOffset - qTrim;
      const coveredDur = targetDur - qTrim;
      const coverEndOffset = qOffset + coveredDur;
      if (
        targetLead === undefined
        || coverLead === undefined
        || !Number.isFinite(rawTrim)
        || !Number.isFinite(rawOffset)
        || qTrim < 0
        || qTrim > MAX_COVER_TRIM_START_MS
        || qTrim > targetLead
        || coveredDur < MIN_COVERED_TARGET_DURATION_MS
        || extraSlack < 0
        || extraSlack > MAX_COVER_EXTRA_SLACK_MS
        || coverEndOffset > coverLead
        || coverDur - coverEndOffset < MIN_NEXT_REMAINING_MS
        || cover.startMs + coverEndOffset > coverSource.durationMs
      ) {
        continue;
      }
      trimStartMs = qTrim;
      coverOffsetMs = qOffset;
    }
    const coveredDur = targetDur - trimStartMs;
    const coverEndOffset = coverOffsetMs + coveredDur;
    if (coverDur - coverEndOffset < MIN_NEXT_REMAINING_MS) continue;
    if (target.endMs > targetSource.durationMs || cover.startMs + coverEndOffset > coverSource.durationMs) continue;
    if (!hasSafeHeadLeadIn(cover, coverSource, coverEndOffset)) continue;
    const prevCoverSlotSide = isSideFramingPreset(entry.framing) ? lastSideFramingBySlot.get(cover.slot) : undefined;
    const framingFitsCap = Boolean(
      isFramingPreset(entry.framing)
      && totalFramingCount < MAX_TOTAL_FRAMINGS
      && (
        !isSideFramingPreset(entry.framing)
        || (sideFramingCount < MAX_SIDE_FRAMINGS && (!prevCoverSlotSide || prevCoverSlotSide === entry.framing))
      )
      && framingAllowedForSource(coverSource, canvas, entry.framing),
    );
    const safeFraming = framingFitsCap ? entry.framing : undefined;
    if (safeFraming) {
      totalFramingCount++;
      coverFramingByCandidateId.set(cover.id, safeFraming);
      if (isSideFramingPreset(safeFraming)) {
        sideFramingCount++;
        lastSideFramingBySlot.set(cover.slot, safeFraming);
      }
    }
    validCoversByIndex.set(idx, {
      targetId: target.id,
      coverId: cover.id,
      ...(safeFraming ? { framing: safeFraming } : {}),
      ...(trimStartMs > 0 ? { trimStartMs } : {}),
      ...(coverOffsetMs > 0 ? { coverOffsetMs } : {}),
    });
    headConsumedByIndex.set(idx + 1, coverEndOffset);
  }

  // 2. 按时间顺序校验 L-cut（消耗相邻下镜无词前导，保前镜尾音）。
  const validLCutsByIndex = new Map<number, LCutEntry>();
  const orderedLCuts = [...(assembly?.lCuts ?? [])]
    .map(entry => ({ entry, idx: indexById.get(entry.fromId) }))
    .filter((row): row is { entry: LCutEntry; idx: number } => row.idx !== undefined)
    .sort((a, b) => a.idx - b.idx);

  for (const { entry, idx } of orderedLCuts) {
    if (idx + 1 >= kept.length) continue;
    if (
      validCoversByIndex.has(idx)
      || validCoversByIndex.has(idx + 1)
      || validLCutsByIndex.has(idx)
      || headConsumedByIndex.has(idx + 1)
    ) continue;
    const from = kept[idx]!;
    const to = kept[idx + 1]!;
    if (to.id !== entry.toId) continue;
    if (from.slot === to.slot) continue;
    if (from.locked || from.requiredRange || to.locked || to.requiredRange) continue;
    const fromSource = sources[from.slot]!;
    const toSource = sources[to.slot]!;
    if (!fromSource.hasAudio) continue;
    if (from.audioState === "silent" && !from.dialogue?.trim()) continue;
    if (!Number.isFinite(entry.leadMs)) continue;
    const leadMs = Math.round(entry.leadMs / 50) * 50;
    if (leadMs < MIN_LCUT_LEAD_MS || leadMs > MAX_LCUT_LEAD_MS) continue;
    const fromConsumed = headConsumedByIndex.get(idx) ?? 0;
    const fromAvailDur = (from.endMs - from.startMs) - fromConsumed;
    const toDur = to.endMs - to.startMs;
    if (fromAvailDur - leadMs < MIN_MAIN_VISUAL_AFTER_LCUT_MS) continue;
    if (toDur - leadMs < MIN_NEXT_REMAINING_MS) continue;
    if (from.endMs > fromSource.durationMs || to.startMs + leadMs > toSource.durationMs) continue;
    if (!hasSafeHeadLeadIn(to, toSource, leadMs)) continue;
    validLCutsByIndex.set(idx, { fromId: from.id, toId: to.id, leadMs });
    headConsumedByIndex.set(idx + 1, leadMs);
  }

  // 3. 校验近景构图（被完全覆盖的候选跳过自身 framing；紧接自身同预设 Cover 的连续构图复用额度不重复计数，禁止同源左右反复切）。
  const coveredTargetIds = new Set(Array.from(validCoversByIndex.values(), c => c.targetId));
  const validFramingsById = new Map<string, FramingPreset>();
  const orderedFramings = [...(assembly?.framings ?? [])]
    .map(entry => ({ entry, idx: indexById.get(entry.candidateId) }))
    .filter((row): row is { entry: FramingEntry; idx: number } => row.idx !== undefined)
    .sort((a, b) => a.idx - b.idx);
  for (const { entry, idx } of orderedFramings) {
    if (validFramingsById.has(entry.candidateId) || coveredTargetIds.has(entry.candidateId)) continue;
    const candidate = kept[idx]!;
    if (candidate.locked || candidate.requiredRange) continue;
    if (!isFramingPreset(entry.preset)) continue;
    const continuesCoverFraming = coverFramingByCandidateId.get(entry.candidateId) === entry.preset;
    if (!continuesCoverFraming && totalFramingCount >= MAX_TOTAL_FRAMINGS) continue;
    if (isSideFramingPreset(entry.preset)) {
      if (!continuesCoverFraming && sideFramingCount >= MAX_SIDE_FRAMINGS) continue;
      const prevSlotSide = lastSideFramingBySlot.get(candidate.slot);
      if (prevSlotSide && prevSlotSide !== entry.preset) continue;
    }
    const source = sources[candidate.slot];
    if (!framingAllowedForSource(source, canvas, entry.preset)) continue;
    validFramingsById.set(candidate.id, entry.preset);
    if (!continuesCoverFraming) {
      totalFramingCount++;
      if (isSideFramingPreset(entry.preset)) {
        sideFramingCount++;
        lastSideFramingBySlot.set(candidate.slot, entry.preset);
      }
    }
  }

  // 4. 按物理段 <= 24 上限裁剪（先退 L-cut，再退拆分连续段的 framing，最后退 cover）。
  const activeCovers = new Map(validCoversByIndex);
  const activeLCuts = new Map(validLCutsByIndex);
  const activeFramings = new Map(validFramingsById);

  let segments = materializeCompiledSegments(kept, activeCovers, activeLCuts, activeFramings);
  while (compiledPhysicalSegmentCount(segments) > MAX_PHYSICAL_SEGMENTS) {
    if (activeLCuts.size > 0) {
      const lastKey = [...activeLCuts.keys()].sort((a, b) => b - a)[0]!;
      activeLCuts.delete(lastKey);
    } else if (activeFramings.size > 0) {
      const lastKey = [...activeFramings.keys()].at(-1)!;
      activeFramings.delete(lastKey);
    } else if (activeCovers.size > 0) {
      const lastKey = [...activeCovers.keys()].sort((a, b) => b - a)[0]!;
      activeCovers.delete(lastKey);
    } else {
      break;
    }
    segments = materializeCompiledSegments(kept, activeCovers, activeLCuts, activeFramings);
  }

  const coversList = [...activeCovers.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  const lCutsList = [...activeLCuts.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  const framingsList = kept
    .filter(c => activeFramings.has(c.id))
    .map(c => ({ candidateId: c.id, preset: activeFramings.get(c.id)! }));

  const totalDurationMs = segments.reduce((sum, seg) => sum + seg.durationMs, 0);
  const appliedAssembly = normalizeAppliedAssembly(coversList, lCutsList, framingsList);

  return {
    segments,
    totalDurationMs,
    ...(appliedAssembly ? { appliedAssembly } : {}),
  };
}
