import {
  detectFullFilmDelegation,
  hasExplicitRecentUploadBackReference,
  hasExplicitSubtitleDelegation,
  isContinuationCancelOrDefer,
  isExplicitInstructionChange,
  isPureStatusInquiry,
} from "./director/delegation-intent.js";
import { classifySubtitleGoal, type SubtitleGoal } from "./subtitle-delivery-finish.js";
import { digestOf } from "./util.js";

// 用户指令授权事实（入库时一次冻结，消费方仅读取冻结值，不得按更新规则重算历史授权）。
// 仅承载结构化布尔/枚举/时长与完整原文摘要，绝不写进对外事件、工作台快照或 Pi 上下文。

export const INSTRUCTION_FACTS_PARSER_VERSION = 1 as const;

export interface InstructionFactsV1 {
  parserVersion: 1;
  textDigest: string;
  delegated: boolean;
  targetDurationSeconds: number | null;
  requiresSubtitles: boolean;
  recentUploadBackReference: boolean;
  cancelOrDefer: boolean;
  explicitInstructionChange: boolean;
  pureStatusInquiry: boolean;
  subtitleGoal: SubtitleGoal;
}

export type InstructionFacts = InstructionFactsV1;

function isSubtitleGoal(value: unknown): value is SubtitleGoal {
  return value === "positive" || value === "compatible" || value === "blocked";
}

function isValidTargetDurationSeconds(value: unknown): value is number | null {
  if (value === null) return true;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 120;
}

/** 按 v1 规则一次性构建当前用户消息的冻结授权事实；textDigest 仅用于绑定完整原文，不作权限证明。 */
export function buildInstructionFacts(text: string): InstructionFacts {
  const delegation = detectFullFilmDelegation(text);
  return {
    parserVersion: INSTRUCTION_FACTS_PARSER_VERSION,
    textDigest: digestOf(text),
    delegated: delegation.delegated,
    targetDurationSeconds: delegation.targetDurationSeconds,
    requiresSubtitles: hasExplicitSubtitleDelegation(text),
    recentUploadBackReference: hasExplicitRecentUploadBackReference(text),
    cancelOrDefer: isContinuationCancelOrDefer(text),
    explicitInstructionChange: isExplicitInstructionChange(text),
    pureStatusInquiry: isPureStatusInquiry(text),
    subtitleGoal: classifySubtitleGoal(text),
  };
}

// 后续升级解析版本时须明确保留旧版本读取分支，避免历史冻结行失效或被新规则重写语义。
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
  return {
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
