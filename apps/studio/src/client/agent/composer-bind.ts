import type { Proposal } from "../../shared/agent/generated/contracts.js";
import type { StageChatTarget } from "./WorkStagePanel.js";
import { formatPlaybackTimestamp, type StageComposeAction } from "./work-workbench-model.js";
import type { DraftState } from "./workspace-state.js";

/** 与 DraftState 对齐的显式目标绑定字段；单源构造与比对，避免各入口重复铺开字段。 */
export type DraftTargetFields = Pick<
  DraftState,
  | "targetArtifactId"
  | "targetRevisionId"
  | "targetWorkId"
  | "targetSegment"
  | "targetLabel"
  | "targetTimeSec"
  | "proposalId"
  | "proposalDigest"
>;

export const EMPTY_DRAFT_TARGET: DraftTargetFields = {
  targetArtifactId: null,
  targetRevisionId: null,
  targetWorkId: null,
  targetSegment: null,
  targetLabel: null,
  targetTimeSec: null,
  proposalId: null,
  proposalDigest: null,
};

export interface NormalizedComposerBind {
  target: DraftTargetFields;
  /** replace: 替换型快捷模板；merge: 保留并合并意见；none: 仅绑定目标不动正文。 */
  textMode: "replace" | "merge" | "none";
  incomingText: string;
  /** 仅当真正切换到提案回复时清理 Skill，冲突或其他目标绝不误清。 */
  clearSkill: boolean;
  /** 写入后该正文是否属于本次确切预填且尚未编辑的模板。 */
  marksPrefill: boolean;
}

export interface ComposerBindPrefillFact {
  draftId: string;
  text: string;
}

export interface ComposerBindConflictSnapshot {
  draftId: string;
  text: string;
  draftSendId: string | undefined;
}

export type ComposerBindDecision =
  | {
      outcome: "apply";
      patch: Partial<DraftState>;
      clearSkill: boolean;
      nextPrefillText: string | null;
    }
  | { outcome: "conflict" };

const INLINE_PAUSED_REF_RE = /\[定位引用：([^\n\]]+)\]/;

export function extractInlinePausedRef(text: string): string | null {
  const match = INLINE_PAUSED_REF_RE.exec(text);
  return match ? match[1]!.trim() : null;
}

export function normalizeTargetTimeClock(sec: number | null | undefined): string | null {
  return sec != null && Number.isFinite(sec) ? formatPlaybackTimestamp(sec).clock : null;
}

function sameSegment(
  left: DraftState["targetSegment"],
  right: DraftState["targetSegment"],
): boolean {
  return (left?.runId ?? null) === (right?.runId ?? null)
    && (left?.segmentId ?? null) === (right?.segmentId ?? null);
}

/** 单一目标范围比对：覆盖作品、产物、修订、片段、时点、只读标签以及提案 id + digest。 */
export function sameDraftTarget(left: DraftTargetFields, right: DraftTargetFields): boolean {
  return (left.proposalId ?? null) === (right.proposalId ?? null)
    && (left.proposalDigest ?? null) === (right.proposalDigest ?? null)
    && (left.targetArtifactId ?? null) === (right.targetArtifactId ?? null)
    && (left.targetRevisionId ?? null) === (right.targetRevisionId ?? null)
    && (left.targetWorkId ?? null) === (right.targetWorkId ?? null)
    && sameSegment(left.targetSegment, right.targetSegment)
    && normalizeTargetTimeClock(left.targetTimeSec) === normalizeTargetTimeClock(right.targetTimeSec)
    && (left.targetLabel ?? null) === (right.targetLabel ?? null);
}

export function hasExplicitDraftScope(draft: DraftState): boolean {
  return !sameDraftTarget(draft, EMPTY_DRAFT_TARGET) || extractInlinePausedRef(draft.text) !== null;
}

export function stageTargetBind(
  target: StageChatTarget | {
    artifactId: string;
    revisionId: string;
    workId: string | null;
    segment?: { runId: string; segmentId: string } | null;
    feedbackText?: string | null;
  },
): NormalizedComposerBind {
  const incomingText = target.feedbackText?.trim() ?? "";
  return {
    target: {
      ...EMPTY_DRAFT_TARGET,
      targetArtifactId: target.artifactId,
      targetRevisionId: target.revisionId,
      targetWorkId: target.workId ?? null,
      targetSegment: target.segment ?? null,
    },
    textMode: incomingText ? "merge" : "none",
    incomingText,
    clearSkill: false,
    marksPrefill: false,
  };
}

export function stageComposeBind(action: StageComposeAction): NormalizedComposerBind {
  return {
    target: {
      ...EMPTY_DRAFT_TARGET,
      targetArtifactId: action.target?.artifactId ?? null,
      targetRevisionId: action.target?.revisionId ?? null,
      targetWorkId: action.target?.workId ?? null,
      targetSegment: action.target?.segment ?? null,
      targetLabel: action.targetLabel ?? null,
      targetTimeSec: action.targetTimeSec ?? null,
    },
    textMode: "replace",
    incomingText: action.text,
    clearSkill: false,
    marksPrefill: true,
  };
}

export function proposalReplyBind(proposal: Proposal): NormalizedComposerBind {
  return {
    target: {
      ...EMPTY_DRAFT_TARGET,
      proposalId: proposal.id,
      proposalDigest: proposal.digest,
    },
    textMode: "none",
    incomingText: "",
    clearSkill: true,
    marksPrefill: false,
  };
}

export function isUneditedPrefillDraft(
  draft: Pick<DraftState, "text">,
  draftId: string,
  prefillFact: ComposerBindPrefillFact | null,
): boolean {
  return Boolean(
    prefillFact
    && prefillFact.draftId === draftId
    && prefillFact.text.length > 0
    && draft.text === prefillFact.text,
  );
}

export function hasUserDraftContent(
  draft: Pick<DraftState, "text">,
  draftId: string,
  prefillFact: ComposerBindPrefillFact | null,
): boolean {
  return Boolean(draft.text.trim()) && !isUneditedPrefillDraft(draft, draftId, prefillFact);
}

export function isConflictSnapshotCurrent(
  snapshot: ComposerBindConflictSnapshot,
  draftId: string,
  draft: Pick<DraftState, "text" | "draftSendId">,
): boolean {
  return snapshot.draftId === draftId
    && snapshot.text === draft.text
    && snapshot.draftSendId === draft.draftSendId;
}

function hasExactLineBlock(existingRaw: string, incoming: string): boolean {
  const existingLines = existingRaw.replace(/\r\n/g, "\n").split("\n").map(line => line.trim());
  const incomingLines = incoming.replace(/\r\n/g, "\n").split("\n").map(line => line.trim());
  if (incomingLines.length === 0 || incomingLines.length > existingLines.length) return false;
  for (let start = 0; start <= existingLines.length - incomingLines.length; start++) {
    if (incomingLines.every((line, offset) => existingLines[start + offset] === line)) return true;
  }
  return false;
}

function mergeFeedbackText(existingRaw: string, incoming: string): string {
  const existing = existingRaw.trim();
  if (!incoming) return existingRaw;
  if (!existing) return incoming;
  // 仅完整行或完整多行块相同时去重，不用子串匹配，避免把“不要加字幕”里的“加字幕”吞掉。
  if (existing === incoming || hasExactLineBlock(existingRaw, incoming)) return existingRaw;
  return `${existingRaw.trimEnd()}\n${incoming}`;
}

export function evaluateComposerBind(params: {
  draft: DraftState;
  draftId: string;
  bind: NormalizedComposerBind;
  prefillFact: ComposerBindPrefillFact | null;
  forceReplace?: boolean;
}): ComposerBindDecision {
  const { draft, draftId, bind, prefillFact, forceReplace = false } = params;
  const userContent = hasUserDraftContent(draft, draftId, prefillFact);

  // 空草稿、本次确切预填且未编辑模板或用户确认替换：直接应用完整目标 patch。
  if (forceReplace || !userContent) {
    const nextText = bind.textMode === "none" ? "" : bind.incomingText;
    return {
      outcome: "apply",
      patch: { ...bind.target, text: nextText },
      clearSkill: bind.clearSkill,
      nextPrefillText: bind.marksPrefill ? nextText : null,
    };
  }

  const scoped = hasExplicitDraftScope(draft);
  const exactSameTarget = scoped
    && extractInlinePausedRef(draft.text) === null
    && sameDraftTarget(draft, bind.target);

  if (exactSameTarget) {
    if (bind.textMode === "merge") {
      const merged = mergeFeedbackText(draft.text, bind.incomingText);
      return {
        outcome: "apply",
        patch: merged === draft.text ? {} : { text: merged },
        clearSkill: bind.clearSkill,
        nextPrefillText: null,
      };
    }
    return {
      outcome: "apply",
      patch: {},
      clearSkill: bind.clearSkill,
      nextPrefillText: null,
    };
  }

  // 未绑定普通聊天文字允许补充绑定目标或合并意见，但替换型舞台模板绝不拼到别的旧版/时点上。
  if (!scoped && bind.textMode !== "replace") {
    const nextText = bind.textMode === "merge"
      ? mergeFeedbackText(draft.text, bind.incomingText)
      : draft.text;
    return {
      outcome: "apply",
      patch: { ...bind.target, ...(nextText === draft.text ? {} : { text: nextText }) },
      clearSkill: bind.clearSkill,
      nextPrefillText: null,
    };
  }

  return { outcome: "conflict" };
}
