import type {
  MixedConcatSegments,
  ToolRenderProject,
} from "../../shared/agent/generated/contracts.js";
import { AgentToolError } from "./errors.js";
import { timeAnchorsSourceSpanMs } from "./finishing-transforms.js";

// 纯结构化剪辑锁点数据结构与物理区间/操作校验（零自然语言抠切点正则）：
// 真实锁点统一由工作台 UI 硬锁、work-memory 的 lockCut: true 与 edit_video(patch) 未点名片段物理冻结承接；
// 本模块仅保留结构化约束类型、物理重叠与源入出点校验，以及过渡期无副作用空默认聚合入口。

/** 单条显式段级源入出点锁（sourceStartMs / sourceEndMs 严格位于源素材时间轴）。 */
export interface ExplicitShotCutLock {
  shotIndex: number | null;
  sourceStartMs: number;
  sourceEndMs: number;
  reason: string;
  explicitCorrection?: boolean;
}

export interface ExplicitTimeRangeConstraint {
  startMs: number;
  endMs: number;
  reason: string;
}

export interface InvalidCutConstraintSpec {
  shotIndex: number | null;
  raw: string;
  reason: string;
}

export interface ExplicitCutConstraints {
  lockAllSegments: boolean;
  hasExplicitCutPoints: boolean;
  shotLocks: ExplicitShotCutLock[];
  lockedShotIndices: number[];
  forbidsAutoWindow: boolean;
  unscopedSourceRangesMs: ExplicitTimeRangeConstraint[];
  timelineLockedRangesMs: ExplicitTimeRangeConstraint[];
  invalidCutSpecs: InvalidCutConstraintSpec[];
}

export function emptyExplicitCutConstraints(): ExplicitCutConstraints {
  return {
    lockAllSegments: false,
    hasExplicitCutPoints: false,
    shotLocks: [],
    lockedShotIndices: [],
    forbidsAutoWindow: false,
    unscopedSourceRangesMs: [],
    timelineLockedRangesMs: [],
    invalidCutSpecs: [],
  };
}

/** 物理半开时间区间 [aStart, aEnd) 与 [bStart, bEnd) 是否存在正重叠。 */
export function timeRangesOverlapMs(
  aStartMs: number,
  aEndMs: number,
  bStartMs: number,
  bEndMs: number,
): boolean {
  return Math.min(aEndMs, bEndMs) > Math.max(aStartMs, bStartMs);
}

/** 校验成片时间窗 [startMs, endMs) 是否命中结构化时间轴锁定区间。 */
export function overlapsLockedTimelineRange(
  constraints: Pick<ExplicitCutConstraints, "timelineLockedRangesMs">,
  startMs: number,
  endMs: number,
): ExplicitTimeRangeConstraint | null {
  for (const locked of constraints.timelineLockedRangesMs) {
    if (timeRangesOverlapMs(startMs, endMs, locked.startMs, locked.endMs)) {
      return locked;
    }
  }
  return null;
}

/** 判定 0-based 段下标是否被结构化切点约束锁定。 */
export function isSegmentLockedByExplicitConstraints(
  constraints: ExplicitCutConstraints,
  segmentIndex0Based: number,
): boolean {
  if (constraints.lockAllSegments) return true;
  return constraints.lockedShotIndices.includes(segmentIndex0Based + 1);
}

// 过渡期兼容入口：不再对聊天原文跑正则抠锁点，统一返回空结构化约束。
export function stripSingleLineScriptDeclarationsForInstruction(text: string): string {
  return text.trim();
}

export function sanitizeInstructionForCutConstraints(rawText: string | undefined): string {
  return rawText?.trim() ?? "";
}

export function extractMessageCutConstraints(_rawText: string | undefined): ExplicitCutConstraints {
  return emptyExplicitCutConstraints();
}

export function aggregateExplicitCutConstraints(
  _consumedTexts: readonly string[],
  _newerUnconsumedTexts: readonly string[] = [],
): ExplicitCutConstraints {
  return emptyExplicitCutConstraints();
}

export function hasUserExplicitCutPoints(_text: string | undefined): boolean {
  return false;
}

export function userForbidsAutoWindowAdjust(_text: string | undefined): boolean {
  return false;
}

function formatMsShort(ms: number): string {
  const totalSec = ms / 1000;
  const mins = Math.floor(totalSec / 60);
  const rem = totalSec - mins * 60;
  const secStr = Number.isInteger(rem) ? String(rem).padStart(2, "0") : rem.toFixed(2).padStart(5, "0");
  return `${mins}:${secStr}`;
}

/**
 * 识别两步叠层/终混工程中“仅引用单一上游 mixed_concat 输出（operation_output）”的下游叠层操作。
 */
export function resolveDownstreamOverlaySourceMixedOp(
  op: ToolRenderProject["operations"][number],
  allOperations: readonly ToolRenderProject["operations"][number][],
): ToolRenderProject["operations"][number] | null {
  if (op.parameters.assembly !== "mixed_concat") return null;
  const segs = op.parameters.segments;
  if (segs.length === 0) return null;
  const mixedById = new Map<string, ToolRenderProject["operations"][number]>();
  for (const candidate of allOperations) {
    if (candidate.operationId !== op.operationId && candidate.parameters.assembly === "mixed_concat") {
      mixedById.set(candidate.operationId, candidate);
    }
  }
  if (mixedById.size === 0) return null;
  let producerId: string | null = null;
  for (const seg of segs) {
    const mainRef = op.inputs[seg.inputSlot];
    if (!mainRef || mainRef.kind !== "operation_output" || !mixedById.has(mainRef.producerOperationId)) {
      return null;
    }
    if (seg.kind === "video" && seg.pictureSource) {
      const picRef = op.inputs[seg.pictureSource.inputSlot];
      if (!picRef || picRef.kind !== "operation_output" || !mixedById.has(picRef.producerOperationId)) {
        return null;
      }
    }
    if (producerId === null) producerId = mainRef.producerOperationId;
    else if (producerId !== mainRef.producerOperationId) return null;
  }
  return producerId ? (mixedById.get(producerId) ?? null) : null;
}

/**
 * 校验单条源剪辑步骤或下游全长叠层操作对结构化源入出点锁的保持。
 */
export function validateExplicitCutConstraintsForRenderOp(
  constraints: ExplicitCutConstraints,
  op: ToolRenderProject["operations"][number],
  allOperations: readonly ToolRenderProject["operations"][number][],
): void {
  if (op.parameters.assembly !== "mixed_concat") return;
  if (constraints.invalidCutSpecs.length > 0) {
    throw new AgentToolError(
      "INVALID_INPUT",
      `结构化切点约束存在无效或冲突定义：${constraints.invalidCutSpecs[0]!.reason}`,
    );
  }
  if (constraints.shotLocks.length === 0) return;

  const upstream = resolveDownstreamOverlaySourceMixedOp(op, allOperations);
  if (!upstream) {
    validateExplicitCutConstraintsForSegments(constraints, op.parameters.segments);
    return;
  }
  if (upstream.parameters.assembly !== "mixed_concat") return;
  const upstreamTotalMs = upstream.parameters.segments.reduce((sum, s) => sum + s.durationMs, 0);
  const segs = op.parameters.segments;
  if (
    segs.length === 1
    && segs[0]!.kind === "video"
    && segs[0]!.startMs === 0
    && segs[0]!.durationMs === upstreamTotalMs
    && (!segs[0]!.timeAnchors || segs[0]!.timeAnchors.length === 0)
  ) {
    return;
  }
  throw new AgentToolError(
    "INVALID_INPUT",
    `下游叠层步骤（${op.operationId}）对上游已锁切点成片（${upstream.operationId}，总长 ${upstreamTotalMs}ms）进行了非全长偏移或二次裁切；下游叠层必须以 startMs=0、全长 ${upstreamTotalMs}ms 原样承接。`,
  );
}

/**
 * 严格核验结构化段级源入出点锁是否被真实满足。
 */
export function validateExplicitCutConstraintsForSegments(
  constraints: ExplicitCutConstraints,
  segments: readonly MixedConcatSegments[number][],
): void {
  if (constraints.invalidCutSpecs.length > 0) {
    throw new AgentToolError(
      "INVALID_INPUT",
      `结构化切点约束存在无效或冲突定义：${constraints.invalidCutSpecs[0]!.reason}`,
    );
  }
  for (const lock of constraints.shotLocks) {
    if (lock.shotIndex === null) continue;
    const idx = lock.shotIndex - 1;
    const expectedStartMs = lock.sourceStartMs;
    const expectedEndMs = lock.sourceEndMs;
    const expectedDurationMs = expectedEndMs - expectedStartMs;
    if (idx < 0 || idx >= segments.length) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `结构化锁点要求第 ${lock.shotIndex} 段源入出点为 ${formatMsShort(expectedStartMs)}–${formatMsShort(expectedEndMs)}（${expectedStartMs}–${expectedEndMs}ms），但当前时间线仅包含 ${segments.length} 段。`,
      );
    }
    const seg = segments[idx]!;
    if (seg.kind !== "video") {
      throw new AgentToolError(
        "INVALID_INPUT",
        `结构化锁点要求第 ${lock.shotIndex} 段为视频源片段（${formatMsShort(expectedStartMs)}–${formatMsShort(expectedEndMs)}），但当前段不是视频片段。`,
      );
    }
    const actualStartMs = seg.pictureSource ? seg.pictureSource.startMs : seg.startMs;
    const actualSourceSpanMs = seg.timeAnchors?.length
      ? timeAnchorsSourceSpanMs(seg.timeAnchors, seg.durationMs)
      : seg.durationMs;
    const actualEndMs = actualStartMs + actualSourceSpanMs;
    if (
      actualStartMs !== expectedStartMs
      || actualEndMs !== expectedEndMs
      || seg.durationMs !== expectedDurationMs
    ) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `结构化锁点要求第 ${lock.shotIndex} 段取源时间 ${formatMsShort(expectedStartMs)}–${formatMsShort(expectedEndMs)}（startMs=${expectedStartMs}、endMs=${expectedEndMs}、durationMs=${expectedDurationMs}），但实际为 startMs=${actualStartMs}、endMs=${actualEndMs}、durationMs=${seg.durationMs}。`,
      );
    }
  }
}
