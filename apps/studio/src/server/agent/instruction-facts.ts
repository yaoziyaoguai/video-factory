import {
  detectFullFilmDelegation,
  extractRequestedDurationSeconds,
  hasExplicitRecentUploadBackReference,
  hasExplicitSubtitleDelegation,
  isContinuationCancelOrDefer,
  isExplicitInstructionChange,
  isExplicitStopOrCancel,
  isPureStatusInquiry,
  isRawClipsOnlyIntent,
  MAX_SINGLE_RENDER_DURATION_SECONDS,
} from "./director/delegation-intent.js";
import {
  assessGenerationProhibitions,
  classifySpeechDeferralProposalForMessage,
  isWatchOnlyInstruction,
  type GenerationExclusionTrack,
  type ProposalExceptionSignal,
} from "./director/review-intent.js";
import { hasExplicitFlowEditInstruction } from "./flow-edit-intent.js";
import {
  classifyRenderWaitIntent,
  isExplicitResumeRenderAfterSubtitle,
  type RenderWaitKind,
} from "./render-wait-intent.js";
import { classifySubtitleGoal, type SubtitleGoal } from "./subtitle-delivery-finish.js";
import { digestOf } from "./util.js";

// 用户指令授权事实（入库时一次冻结，消费方仅读取冻结值，不得按更新规则重算历史授权）。
// 仅承载结构化布尔/枚举/时长与完整原文摘要，绝不写进对外事件、工作台快照或 Pi 上下文。

export const INSTRUCTION_FACTS_PARSER_VERSION = 1 as const;
export const INSTRUCTION_FACTS_EXT_VERSION = 1 as const;

export type { GenerationExclusionTrack, ProposalExceptionSignal };

export interface InstructionFactsV1Legacy {
  parserVersion: 1;
  textDigest: string;
  delegated: boolean;
  /** v1 兼容单次渲染目标时长（仅 delegated=true 且 <=120 时有值，否则 null，保持旧读 v1 回滚兼容）。 */
  targetDurationSeconds: number | null;
  requiresSubtitles: boolean;
  recentUploadBackReference: boolean;
  cancelOrDefer: boolean;
  explicitInstructionChange: boolean;
  pureStatusInquiry: boolean;
  subtitleGoal: SubtitleGoal;
  extVersion?: undefined;
}

export interface InstructionFactsV1Extended extends Omit<InstructionFactsV1Legacy, "extVersion"> {
  extVersion: 1;
  /** 真实明确目标总长（正安全整数秒，支持 >120s 如 121/180；单次渲染物理边界仍为 120s）。 */
  requestedDurationSeconds: number | null;
  watchOnly: boolean;
  renderWaitKind: RenderWaitKind;
  delegatesRenderAfterSubtitle: boolean;
  explicitResumeRenderAfterSubtitle: boolean;
  forbidPaid: boolean;
  forbidNewGeneration: boolean;
  excludedGenerationTracks: GenerationExclusionTrack[];
  explicitFlowEdit: boolean;
  rawClipsOnly: boolean;
  /** 明确全面停手/取消当前制作（独立于仅暂缓剪辑或只要原片，初始/已消费/未消费对称生效）。 */
  explicitStopOrCancel: boolean;
  speechDeferralProposal: ProposalExceptionSignal;
}

export type InstructionFactsV1 = InstructionFactsV1Legacy | InstructionFactsV1Extended;
export type InstructionFacts = InstructionFactsV1;

const EXT_KEYS: ReadonlyArray<Exclude<keyof InstructionFactsV1Extended, keyof InstructionFactsV1Legacy> | "extVersion"> = [
  "extVersion",
  "requestedDurationSeconds",
  "watchOnly",
  "renderWaitKind",
  "delegatesRenderAfterSubtitle",
  "explicitResumeRenderAfterSubtitle",
  "forbidPaid",
  "forbidNewGeneration",
  "excludedGenerationTracks",
  "explicitFlowEdit",
  "rawClipsOnly",
  "explicitStopOrCancel",
  "speechDeferralProposal",
];

const VALID_EXCLUSION_TRACKS = new Set<string>(["video", "image", "speech", "music"]);

export function hasExtendedInstructionFacts(facts: InstructionFacts): facts is InstructionFactsV1Extended {
  return facts.extVersion === INSTRUCTION_FACTS_EXT_VERSION;
}

/** 读取单条冻结事实中的真实目标总长（扩展行优先 requestedDurationSeconds，旧 v1 自动回退 targetDurationSeconds）。 */
export function effectiveRequestedDurationSeconds(facts: InstructionFacts | null | undefined): number | null {
  if (!facts) return null;
  return hasExtendedInstructionFacts(facts) ? facts.requestedDurationSeconds : facts.targetDurationSeconds;
}

function isSubtitleGoal(value: unknown): value is SubtitleGoal {
  return value === "positive" || value === "compatible" || value === "blocked";
}

function isRenderWaitKind(value: unknown): value is RenderWaitKind {
  return value === "none" || value === "subtitle_only" || value === "general";
}

function isProposalExceptionSignal(value: unknown): value is ProposalExceptionSignal {
  return value === "allow" || value === "neutral" || value === "block";
}

function isValidTargetDurationSeconds(value: unknown): value is number | null {
  if (value === null) return true;
  return (
    typeof value === "number"
    && Number.isSafeInteger(value)
    && value >= 1
    && value <= MAX_SINGLE_RENDER_DURATION_SECONDS
  );
}

function isValidRequestedDurationSeconds(value: unknown): value is number | null {
  if (value === null) return true;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function parseUniqueTrackArray(value: unknown): GenerationExclusionTrack[] | null {
  if (!Array.isArray(value)) return null;
  const seen = new Set<GenerationExclusionTrack>();
  const out: GenerationExclusionTrack[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !VALID_EXCLUSION_TRACKS.has(item)) return null;
    const track = item as GenerationExclusionTrack;
    if (seen.has(track)) return null;
    seen.add(track);
    out.push(track);
  }
  return out;
}

/** 按 v1 + 兼容扩展规则一次性构建当前用户消息的冻结授权事实；textDigest 仅用于绑定完整原文，不作权限证明。 */
export function buildInstructionFacts(text: string): InstructionFactsV1Extended {
  const delegation = detectFullFilmDelegation(text);
  const requestedDurationSeconds = delegation.delegated
    ? delegation.requestedDurationSeconds
    : extractRequestedDurationSeconds(text);
  const renderWait = classifyRenderWaitIntent(text);
  const prohibitions = assessGenerationProhibitions(text);
  const watchOnly = isWatchOnlyInstruction(text);
  const explicitStopOrCancel = isExplicitStopOrCancel(text);
  return {
    parserVersion: INSTRUCTION_FACTS_PARSER_VERSION,
    textDigest: digestOf(text),
    delegated: delegation.delegated,
    targetDurationSeconds: delegation.targetDurationSeconds,
    requiresSubtitles: hasExplicitSubtitleDelegation(text),
    recentUploadBackReference: hasExplicitRecentUploadBackReference(text),
    cancelOrDefer: explicitStopOrCancel || isContinuationCancelOrDefer(text),
    explicitInstructionChange: isExplicitInstructionChange(text),
    pureStatusInquiry: isPureStatusInquiry(text),
    subtitleGoal: classifySubtitleGoal(text),
    extVersion: INSTRUCTION_FACTS_EXT_VERSION,
    requestedDurationSeconds,
    watchOnly,
    renderWaitKind: renderWait.kind,
    delegatesRenderAfterSubtitle: renderWait.kind === "subtitle_only" && renderWait.delegatesRenderAfterSubtitle,
    explicitResumeRenderAfterSubtitle: renderWait.kind === "none" && isExplicitResumeRenderAfterSubtitle(text),
    forbidPaid: prohibitions.forbidPaid,
    forbidNewGeneration: prohibitions.forbidNewGeneration,
    excludedGenerationTracks: prohibitions.excludedTracks,
    explicitFlowEdit: !watchOnly && !explicitStopOrCancel && hasExplicitFlowEditInstruction(text),
    rawClipsOnly: !delegation.delegated && isRawClipsOnlyIntent(text),
    explicitStopOrCancel,
    speechDeferralProposal: classifySpeechDeferralProposalForMessage(text),
  };
}

// 保留 v1 完整读取分支：纯旧版 v1（无扩展键）照读；含任意扩展键时严格校验 extVersion=1 与全部扩展字段及不变量。
function parseInstructionFactsV1(raw: Record<string, unknown>, expectedTextDigest: string): InstructionFactsV1 | null {
  if (typeof raw.textDigest !== "string" || raw.textDigest !== expectedTextDigest) return null;
  if (typeof raw.delegated !== "boolean") return null;
  if (!isValidTargetDurationSeconds(raw.targetDurationSeconds)) return null;
  if (!raw.delegated && raw.targetDurationSeconds !== null) return null;
  if (typeof raw.requiresSubtitles !== "boolean") return null;
  if (typeof raw.recentUploadBackReference !== "boolean") return null;
  if (typeof raw.cancelOrDefer !== "boolean") return null;
  if (typeof raw.explicitInstructionChange !== "boolean") return null;
  if (typeof raw.pureStatusInquiry !== "boolean") return null;
  if (raw.cancelOrDefer && raw.pureStatusInquiry) return null;
  if (!isSubtitleGoal(raw.subtitleGoal)) return null;

  const base: InstructionFactsV1Legacy = {
    parserVersion: 1,
    textDigest: raw.textDigest,
    delegated: raw.delegated,
    targetDurationSeconds: raw.targetDurationSeconds,
    requiresSubtitles: raw.requiresSubtitles,
    recentUploadBackReference: raw.recentUploadBackReference,
    cancelOrDefer: raw.cancelOrDefer,
    explicitInstructionChange: raw.explicitInstructionChange,
    pureStatusInquiry: raw.pureStatusInquiry,
    subtitleGoal: raw.subtitleGoal,
  };

  if (!EXT_KEYS.some(key => Object.hasOwn(raw, key))) {
    return base;
  }

  if (raw.extVersion !== INSTRUCTION_FACTS_EXT_VERSION) return null;
  if (!isValidRequestedDurationSeconds(raw.requestedDurationSeconds)) return null;
  if (typeof raw.watchOnly !== "boolean") return null;
  if (!isRenderWaitKind(raw.renderWaitKind)) return null;
  if (typeof raw.delegatesRenderAfterSubtitle !== "boolean") return null;
  if (raw.renderWaitKind !== "subtitle_only" && raw.delegatesRenderAfterSubtitle) return null;
  if (typeof raw.explicitResumeRenderAfterSubtitle !== "boolean") return null;
  if (raw.renderWaitKind !== "none" && raw.explicitResumeRenderAfterSubtitle) return null;
  if (typeof raw.forbidPaid !== "boolean") return null;
  if (typeof raw.forbidNewGeneration !== "boolean") return null;
  const excludedGenerationTracks = parseUniqueTrackArray(raw.excludedGenerationTracks);
  if (!excludedGenerationTracks) return null;
  if (typeof raw.explicitFlowEdit !== "boolean") return null;
  if (raw.watchOnly && raw.explicitFlowEdit) return null;
  if (typeof raw.rawClipsOnly !== "boolean") return null;
  if (raw.delegated && raw.rawClipsOnly) return null;
  if (typeof raw.explicitStopOrCancel !== "boolean") return null;
  if (raw.explicitStopOrCancel && (!raw.cancelOrDefer || raw.delegated || raw.explicitFlowEdit)) return null;
  if (!isProposalExceptionSignal(raw.speechDeferralProposal)) return null;

  return {
    ...base,
    extVersion: 1,
    requestedDurationSeconds: raw.requestedDurationSeconds,
    watchOnly: raw.watchOnly,
    renderWaitKind: raw.renderWaitKind,
    delegatesRenderAfterSubtitle: raw.delegatesRenderAfterSubtitle,
    explicitResumeRenderAfterSubtitle: raw.explicitResumeRenderAfterSubtitle,
    forbidPaid: raw.forbidPaid,
    forbidNewGeneration: raw.forbidNewGeneration,
    excludedGenerationTracks,
    explicitFlowEdit: raw.explicitFlowEdit,
    rawClipsOnly: raw.rawClipsOnly,
    explicitStopOrCancel: raw.explicitStopOrCancel,
    speechDeferralProposal: raw.speechDeferralProposal,
  };
}

/**
 * 严格读取已冻结的用户指令授权事实。
 * 缺列/空值、JSON 损坏、版本未知、字段缺失或类型不符、完整原文摘要不一致均返回 null，
 * 由调用方保守拒绝，绝不靠默认值、猜测或重新解析原文放行。
 */
export function readInstructionFacts(row: {
  text: string;
  instruction_facts_json: string | null;
}): InstructionFacts | null {
  if (typeof row.text !== "string") return null;
  if (typeof row.instruction_facts_json !== "string" || row.instruction_facts_json.trim().length === 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.instruction_facts_json);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const raw = parsed as Record<string, unknown>;
  const expectedTextDigest = digestOf(row.text);
  switch (raw.parserVersion) {
    case 1:
      return parseInstructionFactsV1(raw, expectedTextDigest);
    default:
      return null;
  }
}
