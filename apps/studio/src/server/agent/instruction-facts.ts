import type { ExplicitCutConstraints } from "./cut-point-constraints.js";
import { digestOf } from "./util.js";

// 阶段 1B 零正则历史列兼容空壳：保 db.ts backfill、旧库回读与过渡类型签名，永不触发 factsCorrupt。
export const INSTRUCTION_FACTS_PARSER_VERSION = 1 as const;
export const INSTRUCTION_FACTS_EXT_VERSION = 1 as const;
export const INSTRUCTION_FACTS_NARRATION_POLICY_VERSION = 1 as const;

export type GenerationExclusionTrack = "video" | "image" | "speech" | "music";
export type ProposalExceptionSignal = "allow" | "neutral" | "block";
export type RenderWaitKind = "none" | "subtitle_only" | "general";
export type SubtitleGoal = "positive" | "compatible" | "blocked";
export type NarrationAudioPolicy = "unspecified" | "full_replace" | "partial" | "mix" | "preserve" | "conflict";
export type SubtitlePolicy = "unspecified" | "require" | "forbid" | "conflict";
export type SubtitleDisposition = "none" | "forbid" | "conflict";
export type NewerTightenReason = "corrupt_facts" | "stop_or_cancel" | "watch_only" | "raw_clips_only" | "wait_general" | "wait_subtitle" | null;
export type TurnRenderWaitDecision =
  | { kind: "none" }
  | { kind: "general" }
  | { kind: "subtitle_only"; waitMessageId: string; waitMessageSeq: number; renderContinuationAuthorized: boolean; authorizationSource: "initial_delegation" | "consumed_steer" | null };

export interface AggregatedNarrationAudioDecision {
  mode: NarrationAudioPolicy; explicitFullReplace: boolean; hasAmbientOrMix: boolean;
  hasPartialNarration: boolean; hasPreserveOriginal: boolean; conflict: boolean; factsCorrupt: boolean;
}
export interface AggregatedSubtitleDecision {
  mode: SubtitlePolicy; requiresSubtitles: boolean; forbidsSubtitles: boolean; conflict: boolean; factsCorrupt: boolean;
}
export interface InstructionFactScopeTarget { workId?: string | null; revisionId?: string | null; revisionNumber?: number | null; }
export interface ScopedInstructionFactRow {
  id?: string; createdSeq?: number; text: string; instruction_facts_json: string | null;
  workId?: string | null; revisionId?: string | null;
  reviewConfirmationAction?: "approve" | "approve_and_continue" | "finalize_video" | null; priorProtectiveOnly?: boolean;
}
export interface AggregatedTurnRenderInstructionFacts {
  audioDecision: AggregatedNarrationAudioDecision; subtitleDecision: AggregatedSubtitleDecision;
  delegatedFullFilm: boolean; requiresSubtitles: boolean; factsCorrupt: boolean; cutConstraints: ExplicitCutConstraints;
}
export interface EffectiveInstructionFacts extends AggregatedTurnRenderInstructionFacts {
  preserveOriginalAudio: boolean; outboundRestricted: boolean; transcriptOutboundRestricted: boolean; forbidsLocalCheck: boolean;
  watchOnly: boolean; explicitStopOrCancel: boolean; rawClipsOnly: boolean; renderWaitKind: RenderWaitKind;
  renderWaitDecision: TurnRenderWaitDecision; forbidPaid: boolean; forbidNewGeneration: boolean;
  excludedGenerationTracks: GenerationExclusionTrack[]; explicitFlowEdit: boolean; allowPureSpeechProposal: boolean;
  newerTightenReason: NewerTightenReason; plainReviewApprovalPause: boolean; requestedDurationSeconds: number | null;
  tightenedByNewerUnconsumed: boolean; inScopeConsumedTexts: string[]; inScopeNewerUnconsumedTexts: string[];
  inScopeConsumedExplicitWorkIds: (string | null)[];
}
export interface InstructionFactsV1Legacy {
  parserVersion: 1; textDigest: string; delegated: boolean; targetDurationSeconds: number | null;
  requiresSubtitles: boolean; recentUploadBackReference: boolean; cancelOrDefer: boolean;
  explicitInstructionChange: boolean; pureStatusInquiry: boolean; subtitleGoal: SubtitleGoal; extVersion?: undefined;
}
export interface InstructionFactsV1Extended extends Omit<InstructionFactsV1Legacy, "extVersion"> {
  extVersion: 1; requestedDurationSeconds: number | null; watchOnly: boolean; renderWaitKind: RenderWaitKind;
  delegatesRenderAfterSubtitle: boolean; explicitResumeRenderAfterSubtitle: boolean; forbidPaid: boolean;
  forbidNewGeneration: boolean; excludedGenerationTracks: GenerationExclusionTrack[]; explicitFlowEdit: boolean;
  rawClipsOnly: boolean; explicitStopOrCancel: boolean; speechDeferralProposal: ProposalExceptionSignal;
  narrationAudioPolicyVersion?: typeof INSTRUCTION_FACTS_NARRATION_POLICY_VERSION; narrationAudioPolicy?: NarrationAudioPolicy;
  subtitleDisposition?: SubtitleDisposition; negatedPreserveOriginal?: boolean;
  versionScopes?: { global: Record<string, unknown> | null; byVersion: Array<{ version: number; slice: Record<string, unknown> }> };
  outboundRestricted?: boolean; transcriptOutboundRestricted?: boolean; forbidsLocalCheck?: boolean;
}
export type InstructionFactsV1ExtendedWithAudio = InstructionFactsV1Extended & {
  narrationAudioPolicyVersion: typeof INSTRUCTION_FACTS_NARRATION_POLICY_VERSION; narrationAudioPolicy: NarrationAudioPolicy;
  subtitleDisposition: SubtitleDisposition; negatedPreserveOriginal: boolean;
  outboundRestricted: boolean; transcriptOutboundRestricted: boolean; forbidsLocalCheck: boolean;
};
export type InstructionFacts = InstructionFactsV1Legacy | InstructionFactsV1Extended;

function neutralShell(text: string): InstructionFactsV1ExtendedWithAudio {
  return {
    parserVersion: 1, textDigest: digestOf(text), delegated: false, targetDurationSeconds: null,
    requiresSubtitles: false, recentUploadBackReference: false, cancelOrDefer: false,
    explicitInstructionChange: false, pureStatusInquiry: false, subtitleGoal: "compatible",
    extVersion: 1, requestedDurationSeconds: null, watchOnly: false, renderWaitKind: "none",
    delegatesRenderAfterSubtitle: false, explicitResumeRenderAfterSubtitle: false,
    forbidPaid: false, forbidNewGeneration: false, excludedGenerationTracks: [],
    explicitFlowEdit: false, rawClipsOnly: false, explicitStopOrCancel: false,
    speechDeferralProposal: "neutral", narrationAudioPolicyVersion: 1, narrationAudioPolicy: "unspecified",
    subtitleDisposition: "none", negatedPreserveOriginal: false,
    outboundRestricted: false, transcriptOutboundRestricted: false, forbidsLocalCheck: false,
  };
}

export const hasExtendedInstructionFacts = (facts: InstructionFacts): facts is InstructionFactsV1Extended =>
  facts.extVersion === INSTRUCTION_FACTS_EXT_VERSION;
export const effectiveRequestedDurationSeconds = (facts: InstructionFacts | null | undefined): number | null =>
  !facts ? null : (hasExtendedInstructionFacts(facts) ? facts.requestedDurationSeconds : facts.targetDurationSeconds);
export const buildInstructionFacts = (text: string, _versionOptions?: unknown): InstructionFactsV1ExtendedWithAudio =>
  neutralShell(text);
export const readInstructionFacts = (row: { text: string; instruction_facts_json: string | null }): InstructionFacts | null =>
  neutralShell(typeof row.text === "string" ? row.text : "");

const matchesScope = (row: ScopedInstructionFactRow, target?: InstructionFactScopeTarget): boolean =>
  !target || ((!target.workId || !row.workId || row.workId === target.workId) && (!target.revisionId || !row.revisionId || row.revisionId === target.revisionId));

export function resolveEffectiveInstructionFacts(
  consumedRows: ReadonlyArray<ScopedInstructionFactRow>,
  newerUnconsumedRows: ReadonlyArray<ScopedInstructionFactRow> = [],
  targetScope?: InstructionFactScopeTarget,
): EffectiveInstructionFacts {
  const inScopeConsumedTexts: string[] = [];
  const inScopeConsumedExplicitWorkIds: (string | null)[] = [];
  for (const row of consumedRows) {
    if (!matchesScope(row, targetScope) || row.priorProtectiveOnly) continue;
    inScopeConsumedTexts.push(row.text);
    inScopeConsumedExplicitWorkIds.push(row.workId ?? null);
  }
  const inScopeNewerUnconsumedTexts = newerUnconsumedRows.filter(r => matchesScope(r, targetScope)).map(r => r.text);
  return {
    audioDecision: { mode: "unspecified", explicitFullReplace: false, hasAmbientOrMix: false, hasPartialNarration: false, hasPreserveOriginal: false, conflict: false, factsCorrupt: false },
    subtitleDecision: { mode: "unspecified", requiresSubtitles: false, forbidsSubtitles: false, conflict: false, factsCorrupt: false },
    delegatedFullFilm: false, requiresSubtitles: false, factsCorrupt: false,
    cutConstraints: { lockAllSegments: false, hasExplicitCutPoints: false, shotLocks: [], lockedShotIndices: [], forbidsAutoWindow: false, unscopedSourceRangesMs: [], timelineLockedRangesMs: [], invalidCutSpecs: [] },
    preserveOriginalAudio: false, outboundRestricted: false, transcriptOutboundRestricted: false, forbidsLocalCheck: false,
    watchOnly: false, explicitStopOrCancel: false, rawClipsOnly: false, renderWaitKind: "none",
    renderWaitDecision: { kind: "none" }, forbidPaid: false, forbidNewGeneration: false,
    excludedGenerationTracks: [], explicitFlowEdit: false, allowPureSpeechProposal: false,
    newerTightenReason: null, plainReviewApprovalPause: false, requestedDurationSeconds: null,
    tightenedByNewerUnconsumed: false, inScopeConsumedTexts, inScopeNewerUnconsumedTexts, inScopeConsumedExplicitWorkIds,
  };
}
export const aggregateTurnRenderInstructionFacts = resolveEffectiveInstructionFacts;
