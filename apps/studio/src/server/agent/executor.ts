import { imagesForUploads } from "./conversation-uploads.js";
import type { ProductionBlobs } from "./production-blobs.js";
import type { AgentSession, AgentSessionEvent, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { ArtifactDraftStream } from "./artifact-drafts.js";
import { AgentError, AgentToolError, type AgentErrorCode } from "./errors.js";
import type { AgentDatabase } from "./db.js";
import { splitUtf16Safe, type EventHub } from "./event-log.js";
import type { PiModelSelection, PiRuntimeHost, ConversationSession } from "./pi-runtime.js";
import { buildTextDraftDeliveryTool, type ActiveRequestContext, type CrashPointHook } from "./pi-tools.js";
import type {
  ContextStatus, RequestProgress, RequestProgressStep, SubtitleReceipt, Target, ModelBinding, ModelEntry, FeedbackNote, LibrarySelection, ReviewConfirmation, ReviewContext, UploadAttachment,
} from "../../shared/agent/generated/contracts.js";
import {
  claimNextRequest, emptyReferences, finalizeRequestMessages, getConversation, getMessageRow, insertMessage,
  markRequestTerminal, nextSeq, projectBoundContinueContext, touchConversation, saveAssistantMessage, recordRequestProgress, type RequestRow,
} from "./conversation-store.js";
import { batchReadRevisionDigests } from "./artifact-store.js";
import { getWorkRow, listWorkRows, relatedWorkFeedback, batchWorkProjections, requireWork, verifyMessageContinueBindings } from "./creative-work.js";
import {
  createSubtitle,
  formatSubtitleDeliveryReply,
  inspectSubtitleDeliveryStatus,
  type SubtitleDeliveryStatus,
} from "./subtitle-service.js";
import { syncSubtitleDeliveryMemory } from "./director/work-memory.js";
import { readInstructionFacts } from "./instruction-facts.js";
import { isSubtitleGoalSequenceEligible } from "./subtitle-delivery-finish.js";
import { CREATIVE_TOOL_NAMES, type CreativeSkill, type CreativeToolContext } from "./creative-runner.js";
import { confirmationWorkQuery, readTurnDirectorContext, readTurnEnvelope, referencedTurnProposals } from "./turn-context.js";
import {
  assertContinuationToolAllowed,
  CONTINUATION_ACTIVE_TOOLS,
  QC_CONTINUATION_ACTIVE_TOOLS,
  finishContinuationTurn,
  getContinuationForRequest,
  isDeliveryQcContinuation,
  listActiveContinuationsForConversation,
  markInterruptedContinuation,
  readContinuationAllowedAssets,
  recheckContinuationsAfterRequestTerminal,
  requireLiveContinuation,
  resolveContinuationQcFrameAuth,
  resolveContinuationSpeechSubtitleTarget,
  startContinuationTurn,
  toActiveContinuationContext,
  type ContinuationDelegationPayload,
} from "./director/continuation.js";
import { runLocalMediaReview, type ReviewMediaInput } from "./director/media-review.js";
import type { RequestContext } from "../../shared/agent/ports.js";
import { digestOf, type AgentClock } from "./util.js";
import {
  recommendCrossProviderTextModel,
  recommendRateLimitFallbackTextModel,
  type RecommendationContext,
} from "./chat-model-selection.js";
import {
  activeCooldownForRoute,
  assessDbConversationOutboundRisk,
  assessLivePiBranchOutboundRisk,
  clearRouteCooldownOnSuccess,
  describeCooldownReason,
  formatCompletedFailoverNotice,
  formatSafeModelDisclosure,
  listActiveTextRoutes,
  readRequestFailoverPlan,
  recordRequestFailoverSwitch,
  recordRouteCooldown,
  resolveFrozenBindingDomain,
  selectNextFailoverCandidate,
  type ActiveTextRoute,
  type FailoverSwitchRecord,
  type TextRouteCooldownReason,
} from "./text-failover.js";
import {
  publishTurnDiagnostic,
  NativeTurnTiming,
  saveServerTurnDiagnostic,
  type ProviderFailureCategory,
  type TurnModelDiagnostic,
} from "./turn-diagnostics.js";
import {
  DOWNLOAD_PROGRESS_TOOL_NAMES,
  formatDownloadProgressLabel,
  formatRenderDeliveryReply,
  inspectRenderDeliveryStatus,
  inspectRequestLocalRenderStatuses,
  parseVerifiedDownloadProgress,
  SHORTCUT_ONLY_TOOL_NAMES,
  shouldEmitDownloadProgress,
  SUBTITLE_SHORTCUT_TOOLS,
  verifyLocalRenderRunForFastFinish,
  type DownloadProgressThrottleState,
} from "./fast-turn-controls.js";
import {
  COMPOSE_SUBTITLED_AUDIO_TOOL_NAME,
  resolveApprovedSubtitleContinueButton,
  resolveSubtitleShortcut,
  SUBTITLE_FROM_UPLOAD_TOOL_NAME,
  type SubtitleShortcutResolution,
} from "./subtitle-shortcut.js";
import {
  buildCompactTextFrameContext,
  DELIVER_TEXT_DRAFT_TOOL_NAME,
  formatTextDeliveryReply,
  inspectTextDeliveryStatus,
  isTextCreationCandidateMessage,
  resolveTextCreationDomain,
  TEXT_CREATION_TOOLS,
  type TextCreationResolution,
} from "./text-creation-domain.js";
import {
  buildCompactOrderedCutContext,
  EXECUTE_ORDERED_CUT_PLAN_TOOL_NAME,
  formatOrderedCutDeliveryReply,
  formatOrderedCutPlanReply,
  ORDERED_CUT_TOOLS,
  orderedCutSourceKey,
  resolveOrderedCutDomain,
  SAVE_ORDERED_CUT_PLAN_TOOL_NAME,
  verifyOrderedCutRunForFastFinish,
  verifyPersistedOrderedCutPlanForFastFinish,
  type InspectedOrderedCutSource,
  type OrderedCutResolution,
} from "./ordered-cut-plan-domain.js";

// 每会话一个 runner：串行领取队列（单前台写入者），持有一个 Pi 会话。
// steer/stop 都先在事务里验证再作用到内存状态；current 在 prompt 返回后同步清空，
// 防止“旧 steer 留给下个话题”（SDK 的 steer 在非流式时会排入下一次回合）。
// 模型按每条请求的冻结绑定解析：编辑配置不影响已接收请求，缺版本如实失败。

export interface TransientRetryPolicy {
  maxRetries: number;
  delaysMs: readonly number[];
}

const DEFAULT_TRANSIENT_RETRY: TransientRetryPolicy = {
  maxRetries: 3,
  delaysMs: [1500, 3000, 5000],
};

export interface ExecutorOptions {
  blobs?: ProductionBlobs;
  db: AgentDatabase;
  clock: AgentClock;
  hub: EventHub;
  host: PiRuntimeHost;
  /** 每回合 context 构造时读取当前媒体目录；不提供时媒体不出现在回合上下文。 */
  mediaModels?: () => ModelEntry[];
  productionAvailable?: boolean;
  toolFactory: (holder: { current: ActiveRequestContext | null }) => ToolDefinition[];
  /** 可选顺序硬切受限域内部工具工厂（仅装配了 blobs + production 时注册，默认非活跃）。 */
  orderedCutToolsFactory?: (holder: { current: ActiveRequestContext | null }) => ToolDefinition[];
  /** 隔离创作环境的 Skill 资源目录；提供时原生创作工具按当前明确作品绑定工作区。 */
  creativeSkills?: () => CreativeSkill[];
  /** 作品库选材输入准备（§11.7 来源6/7）：回合开始且动作来源消息明确指向作品时触发；不提供时无输入准备。 */
  prepareLibraryInputs?: (ownerId: string, conversationId: string, workId: string) => Promise<void>;
  limits?: { turnMs?: number; maxToolCalls?: number };
  /** 上游零输出瞬时 5xx / 限流自动退避策略；仅在零工具调用、零输出文本时触发。 */
  transientRetry?: TransientRetryPolicy;
  /** 实例级单行脱敏诊断日志出口（生产入口注入 console.info；测试按需注入，默认静默）。 */
  diagnosticLog?: (line: string) => void;
  /** 崩溃窗口注入（SIGKILL 测试）；after-claim / before-finalize 等点位见 runTurn。 */
  crashPoint?: CrashPointHook;
}

type AbortReason = "timeout" | "tool_limit" | "tool_loop" | "stopped_pending" | "stale_continue" | null;

// 同因无进展防重试保护：仅对“同一操作 + 同一实质参数 + 同一失败原因”反复达到 3 次且无新进展时中止，
// 绝不限制正常长回合、轮询等待、参数/版本变化或有实际进展的调用。
const SAME_CAUSE_RETRY_LIMIT = 3;

// 同回合若已执行下列写入/制作/确认类工具，说明本轮属于复合工作流，create_subtitles 成功后不走单目标快收尾。
const COMPOSITE_WORKFLOW_TOOLS = new Set([
  "deliver_artifacts",
  DELIVER_TEXT_DRAFT_TOOL_NAME,
  SAVE_ORDERED_CUT_PLAN_TOOL_NAME,
  EXECUTE_ORDERED_CUT_PLAN_TOOL_NAME,
  "prepare_production",
  "edit_video",
  "render_project",
  "compose_subtitled_audio",
  "publish_project",
  "confirm_review",
  "record_work_feedback",
  "dub_free",
  "write",
  "edit",
  "bash",
]);

// 同回合若已先执行下列其他交付/制作/确认/编辑类工具，说明本轮含多步骤或多任务，
// 后续 render_project / compose_subtitled_audio 成功后不提前程序收尾，交回模型统一说明。
const RENDER_INCOMPATIBLE_PRIOR_TOOLS = new Set([
  "deliver_artifacts",
  DELIVER_TEXT_DRAFT_TOOL_NAME,
  SAVE_ORDERED_CUT_PLAN_TOOL_NAME,
  EXECUTE_ORDERED_CUT_PLAN_TOOL_NAME,
  "prepare_production",
  "edit_video",
  "render_project",
  "compose_subtitled_audio",
  "confirm_review",
  "record_work_feedback",
  "dub_free",
  "create_subtitles",
  "subtitle_from_upload",
]);

function isRenderFastFinishBatch(toolNames: readonly string[]): boolean {
  if (toolNames.length === 1) {
    return toolNames[0] === "render_project" || toolNames[0] === "compose_subtitled_audio";
  }
  if (toolNames.length === 2) {
    const renderCount = toolNames.filter(name => name === "render_project" || name === "compose_subtitled_audio").length;
    const memoryCount = toolNames.filter(name => name === "update_work_memory").length;
    return renderCount === 1 && memoryCount === 1;
  }
  return false;
}
const DETERMINISTIC_LOOP_ERROR_CODES = new Set<AgentErrorCode>([
  "INVALID_INPUT",
  "AUTHORIZATION_REQUIRED",
  "TARGET_SCOPE_MISMATCH",
  "FORBIDDEN",
  "NOT_FOUND",
  "STALE_REVISION",
  "DELIVERY_CLOSED",
  "CAPABILITY_UNAVAILABLE",
  "MEDIA_ARCHIVED",
  "BUDGET_LIMIT_EXCEEDED",
  "BUDGET_INSUFFICIENT",
  "PROPOSAL_STALE",
  "IDEMPOTENCY_CONFLICT",
]);

const NON_SUBSTANTIVE_ARG_KEYS = new Set([
  "commandId",
  "command_id",
  "callId",
  "call_id",
  "toolCallId",
  "tool_call_id",
  "clientRequestId",
  "requestId",
  "nonce",
  "idempotencyKey",
  "idempotency_key",
]);

// 纯只读查询工具（含原生创作 read）：重复读到完全相同的状态摘要不算产生新进展，不能让同因失败计数无限清零；
// 一旦读到新状态（结果摘要变化）或执行写入类工具成功，即视为真实进展并清零失败计数。
const PURE_READ_TOOL_NAMES = new Set<string>([
  "read",
  "read_run",
  "read_proposal",
  "read_work",
  "read_artifact",
  "read_material_batch",
  "read_trends",
  "read_skill_file",
  "list_production",
  "list_library_assets",
  "search_materials",
  "review_media",
  "inspect_shot_candidates",
]);

const NATIVE_CREATIVE_TOOL_NAMES = new Set<string>(CREATIVE_TOOL_NAMES);
const NATIVE_TRANSIENT_ERROR_RE = /创作宿主返回了不完整的结果|^\s*aborted\s*$|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|timed?\s*out/i;
const PI_VALIDATION_FAILED_PREFIX_RE = /^Validation failed for tool "([^"]+)":\s*/;
const PI_VALIDATION_RECEIVED_ARGS_RE = /(?:^|\r?\n)\s*Received arguments:[\s\S]*$/i;

export interface ToolLoopAbortContext {
  toolLabel: string;
  reasonSummary: string;
  recoveryHint: string;
}

interface PendingPreValidationCall {
  toolName: string;
  argsHash: string;
  sourceMessageId: string;
}

interface ToolRetryGuardState {
  failureCounts: Map<string, number>;
  lastReadResultDigests: Map<string, string>;
  /** 仅记录尚未进入 wrapGuardedTool 的工具调用去动态参数哈希；进入 wrapper 或结束时立即删除，避免双重计数。 */
  pendingValidationCalls: Map<string, PendingPreValidationCall>;
  lastSourceMessageId: string;
  abortContext: ToolLoopAbortContext | null;
  /** 本回合已观测到的真实进展序号（实质写入、首次不同参数纯读、或纯读观测到状态变化时递增），仅用于重置无进展期间的跨步恢复预算。 */
  recoveryProgressSeq: number;
}

interface OrderedCutPlanSourceTag {
  tag: string;
  artifactId: string;
  revisionId: string;
  digest: string;
}

interface OrderedCutPlanEvidenceScope {
  requestId: string;
  executionEpoch: number;
  actorId: string;
  conversationId: string;
  messageId: string;
  sourceTags: ReadonlyMap<string, OrderedCutPlanSourceTag>;
  /** 仅记录本身份下经 read_artifact 真实核验并返回帧的调用快照（toolCallId -> 来源），退出域或新轮即清空。 */
  inspectedByToolCallId: Map<string, InspectedOrderedCutSource>;
}

export function stripNonSubstantiveToolArgs(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripNonSubstantiveToolArgs);
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (NON_SUBSTANTIVE_ARG_KEYS.has(key) || item === undefined) continue;
    out[key] = stripNonSubstantiveToolArgs(item);
  }
  return out;
}

function isPureReadToolCall(toolName: string, rawArgs: unknown): boolean {
  const rec = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
    ? (rawArgs as Record<string, unknown>) : null;
  if (toolName === "read_work") return rec?.activate !== true;
  if (toolName === "edit_video") return rec?.action === "read";
  return PURE_READ_TOOL_NAMES.has(toolName);
}

function describeSafeToolLoopCause(toolName: string, code: AgentErrorCode, normalizedReason: string): ToolLoopAbortContext {
  const toolLabel = Object.hasOwn(TOOL_PROGRESS_LABELS, toolName)
    ? TOOL_PROGRESS_LABELS[toolName]!
    : "当前工具操作";
  switch (code) {
    case "AUTHORIZATION_REQUIRED":
    case "FORBIDDEN":
      if (/字幕|认可|审阅/.test(normalizedReason)) {
        return {
          toolLabel,
          reasonSummary: "缺少用户审阅或字幕认可",
          recoveryHint: "请先在工作台核对并认可对应草稿或字幕后再继续。",
        };
      }
      if (/确认|等待|暂不/.test(normalizedReason)) {
        return {
          toolLabel,
          reasonSummary: "当前步骤需要等待用户明确确认",
          recoveryHint: "请先回复确认方案或明确指示继续执行。",
        };
      }
      return {
        toolLabel,
        reasonSummary: "缺少当前操作所需授权",
        recoveryHint: "请明确授权该操作范围，或在工作台完成对应确认后重试。",
      };
    case "TARGET_SCOPE_MISMATCH":
      return {
        toolLabel,
        reasonSummary: "引用素材或目标不在当前作品与会话允许范围内",
        recoveryHint: "请核对所选作品与素材范围，或明确指定要使用的素材后重试。",
      };
    case "NOT_FOUND":
    case "MEDIA_ARCHIVED":
      return {
        toolLabel,
        reasonSummary: "目标记录或媒体素材不存在或已归档",
        recoveryHint: "请刷新查看当前可用的作品、提案或素材后重新发起请求。",
      };
    case "STALE_REVISION":
    case "PROPOSAL_STALE":
      return {
        toolLabel,
        reasonSummary: "目标版本或提案已过期",
        recoveryHint: "请刷新当前最新版本或重新准备提案后再继续。",
      };
    case "CAPABILITY_UNAVAILABLE":
      return {
        toolLabel,
        reasonSummary: "对应模型或本地服务能力当前未启用或不可用",
        recoveryHint: "请前往模型配置检查对应通道启用状态与凭据，或改用其他可用能力。",
      };
    case "BUDGET_LIMIT_EXCEEDED":
    case "BUDGET_INSUFFICIENT":
      return {
        toolLabel,
        reasonSummary: "超出当前费用预算或额度限制",
        recoveryHint: "请调整制作方案降低费用，或更新预算设置后再试。",
      };
    case "DELIVERY_CLOSED":
      return {
        toolLabel,
        reasonSummary: "本轮请求已完成正式交付，不能继续写入",
        recoveryHint: "请发送新消息发起下一轮修改或制作。",
      };
    case "IDEMPOTENCY_CONFLICT":
      return {
        toolLabel,
        reasonSummary: "重复提交了参数不一致的同名操作",
        recoveryHint: "请重新发送清晰指令以发起新的操作。",
      };
    case "INVALID_INPUT":
    default:
      if (/字幕.*认可|尚未认可/.test(normalizedReason)) {
        return {
          toolLabel,
          reasonSummary: "所引用的字幕修订尚未认可",
          recoveryHint: "请先在工作台校对并认可该版字幕，再继续合成。",
        };
      }
      return {
        toolLabel,
        reasonSummary: "调用参数不符合当前工具校验要求",
        recoveryHint: "请补充或调整具体要求，或切换文本模型后重试。",
      };
  }
}

function extractToolResultText(result: unknown): string | null {
  if (typeof result === "string") return result;
  if (result instanceof Error) return result.message;
  if (!result || typeof result !== "object") return null;
  const rec = result as { content?: unknown };
  if (typeof rec.content === "string") return rec.content;
  if (Array.isArray(rec.content)) {
    const text = rec.content
      .filter((block): block is { type: "text"; text: string } =>
        typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string")
      .map(block => block.text)
      .join("\n");
    if (text) return text;
  }
  return null;
}

function extractToolResultErrorMessage(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  if ((result as { isError?: unknown }).isError !== true) return null;
  return extractToolResultText(result) ?? "tool returned error";
}

// 仅识别 Pi 在进入 tool.execute 前触发的明确 schema 校验拒绝（Validation failed for tool "..."）：
// 剥离 Received arguments 原文与动态/私密片段后再哈希归因，其他瞬时/SIG/未知或已进入包装器的错误一律不处理。
export function classifyPreExecutionValidationFailure(toolName: string, result: unknown): {
  code: AgentErrorCode;
  causeHash: string;
  context: ToolLoopAbortContext;
} | null {
  const rawText = extractToolResultText(result);
  if (!rawText) return null;
  const trimmed = rawText.trim();
  const prefixMatch = PI_VALIDATION_FAILED_PREFIX_RE.exec(trimmed);
  if (!prefixMatch || prefixMatch[1] !== toolName) return null;
  const reasonBody = trimmed.slice(prefixMatch[0].length).replace(PI_VALIDATION_RECEIVED_ARGS_RE, "");
  const normalizedReason = reasonBody
    .replace(/\b(?:cmd|req|tc|call|attempt)[-_][A-Za-z0-9_-]{4,}\b/gi, "<id>")
    .replace(/\b(?:sk|pk|tok|key|token|bearer)[-_][A-Za-z0-9._-]{6,}\b/gi, "<secret>")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalizedReason) return null;
  return {
    code: "INVALID_INPUT",
    causeHash: digestOf({ validation: true, tool: toolName, reason: normalizedReason }),
    context: describeSafeToolLoopCause(toolName, "INVALID_INPUT", ""),
  };
}

export function classifyToolFailureCause(toolName: string, error: unknown): {
  code: AgentErrorCode;
  causeHash: string;
  context: ToolLoopAbortContext;
} | null {
  const code = error instanceof AgentToolError || error instanceof AgentError ? error.code : null;
  if (code) {
    if (!DETERMINISTIC_LOOP_ERROR_CODES.has(code)) return null;
    const rawMsg = error instanceof Error ? error.message : "";
    // 剔除动态命令/请求/调用 ID 后取 SHA-256 指纹以区分同错误码下的不同业务原因，绝不外显原始错误正文。
    const normalizedReason = rawMsg
      .replace(/\b(?:cmd|req|tc|call|attempt)[-_][A-Za-z0-9_-]{4,}\b/gi, "<id>")
      .replace(/\s+/g, " ")
      .trim();
    return {
      code,
      causeHash: digestOf({ code, reason: normalizedReason }),
      context: describeSafeToolLoopCause(toolName, code, normalizedReason),
    };
  }
  // 原生创作工具（read/write/edit/bash）的非瞬时确定性错误同样参与三次同因止，但仅做哈希归因、固定脱敏文案绝不外显脚本或路径原文。
  if (error instanceof Error && NATIVE_CREATIVE_TOOL_NAMES.has(toolName) && !NATIVE_TRANSIENT_ERROR_RE.test(error.message)) {
    const normalizedReason = error.message.replace(/\s+/g, " ").trim();
    const toolLabel = Object.hasOwn(TOOL_PROGRESS_LABELS, toolName) ? TOOL_PROGRESS_LABELS[toolName]! : "执行创作步骤";
    return {
      code: "INVALID_INPUT",
      causeHash: digestOf({ native: true, tool: toolName, reason: normalizedReason }),
      context: toolName === "read"
        ? {
            toolLabel,
            reasonSummary: "目标创作文件无法读取或不存在",
            recoveryHint: "请核对工作区或技能目录中的实际文件路径后重试。",
          }
        : {
            toolLabel,
            reasonSummary: "创作环境执行该操作持续失败",
            recoveryHint: "请核对创作文件路径或脚本内容并调整方案后重试。",
          },
    };
  }
  return null;
}

interface CurrentTurn {
  requestId: string;
  epoch: number;
  abortReason: AbortReason;
}

const TOOL_NAMES = [
  "read_artifact", "deliver_artifacts", "prepare_production", "publish_project", "render_project", "edit_video",
  "read_proposal", "read_run", "list_production", "list_library_assets", "import_library_asset",
  "search_materials", "read_material_batch", "read_trends", "import_material", "dub_free", "create_subtitles",
  "subtitle_from_upload", "compose_subtitled_audio",
  "start_work", "read_work", "confirm_review", "record_work_feedback", "update_work_memory", "capture_video_frame", "review_media", "inspect_shot_candidates", "read_skill_file",
] as const;

const TOOL_PROGRESS_LABELS: Record<string, string> = {
  search_materials: "搜索素材", read_material_batch: "核对素材", import_material: "导入素材",
  read_trends: "读取选题参考", read_artifact: "查看作品内容", deliver_artifacts: "交付新版本", [DELIVER_TEXT_DRAFT_TOOL_NAME]: "交付文字草稿",
  [SAVE_ORDERED_CUT_PLAN_TOOL_NAME]: "保存剪辑方案", [EXECUTE_ORDERED_CUT_PLAN_TOOL_NAME]: "按方案本地剪辑",
  edit_video: "处理剪辑请求", publish_project: "保存制作工程", render_project: "提交视频渲染", prepare_production: "准备制作提案",
  read_run: "检查制作进展", list_production: "检查制作记录", list_library_assets: "查找作品库素材", import_library_asset: "本地复用作品库素材", read_proposal: "核对制作提案",
  dub_free: "生成配音", create_subtitles: "识别音轨并生成字幕", subtitle_from_upload: "识别音轨并生成字幕", compose_subtitled_audio: "导入素材并合成成片",
  start_work: "准备作品", read_work: "核对作品版本",
  confirm_review: "记录认可", record_work_feedback: "记录修改意见", update_work_memory: "更新作品创作记忆", capture_video_frame: "截取视频静态帧", review_media: "本机核对画面和声音", inspect_shot_candidates: "实测选镜与核对关键帧", read_skill_file: "读取创作方法",
  read: "读取创作文件", write: "编写创作文件", edit: "修改创作文件", bash: "执行创作步骤",
};

export class ConversationRunner {
  current: CurrentTurn | null = null;
  private sessionHandle: ConversationSession | null = null;
  private normalActiveToolNames: string[] | null = null;
  private loopPromise: Promise<void> | null = null;
  private subscribed = false;
  private closing = false;
  private kickPending = false;
  private pendingSkillReload = false;
  private pendingSessionInvalidate = false;
  private reloadingSkills: Promise<void> | null = null;
  private readonly steering = new Map<string, Promise<"applied" | "not_running">>();

  constructor(
    readonly conversationId: string,
    private readonly options: ExecutorOptions,
    private readonly holder: { current: ActiveRequestContext | null },
  ) {}

  get session(): AgentSession | null {
    return this.sessionHandle?.session ?? null;
  }

  /** 本轮执行中（含领取循环未退出或正在刷新技能）的 Runner 不参与空闲回收。 */
  get busy(): boolean {
    return this.current !== null || this.loopPromise !== null || this.reloadingSkills !== null;
  }

  kick(): void {
    if (this.closing) return;
    if (this.loopPromise) { this.kickPending = true; return; }
    this.loopPromise = this.loop()
      .catch(error => {
        process.emitWarning(`agent runner ${this.conversationId} 异常退出: ${String(error)}`);
      })
      .finally(() => {
        this.loopPromise = null;
        if (this.kickPending && !this.closing) { this.kickPending = false; this.kick(); }
      });
  }

  private async loop(): Promise<void> {
    while (!this.closing) {
      if (this.reloadingSkills) await this.reloadingSkills;
      await this.applyDeferredSessionUpdates();
      const claimedAt = this.options.clock();
      const claimed = this.options.db.transaction(() =>
        claimNextRequest(this.options.db, claimedAt, this.conversationId))();
      if (!claimed) return;
      const claimPerfNow = performance.now();
      // 崩溃窗口：领取已提交、检查点尚未写入。
      this.options.crashPoint?.("after-claim");
      await this.runTurn(claimed.row, claimed.epoch, claimedAt, claimPerfNow);
      await this.applyDeferredSessionUpdates();
    }
  }

  private disposeSessionHandle(): void {
    this.sessionHandle?.session.dispose();
    this.sessionHandle = null;
    this.normalActiveToolNames = null;
    this.subscribed = false;
    this.orderedCutPlanScope = null;
  }

  private clearOrderedCutPlanState(): void {
    this.orderedCutPlanScope = null;
    if (this.holder.current) {
      delete this.holder.current.orderedCutPlanSourceTags;
      delete this.holder.current.orderedCutInspectedSources;
    }
  }

  private recordOrderedCutPlanInspection(toolCallId: string, result: unknown): void {
    const scope = this.orderedCutPlanScope;
    const active = this.holder.current;
    if (
      !scope
      || !active
      || this.activeOrderedCut?.domain !== "ordered_cut_plan"
      || active.requestId !== scope.requestId
      || active.executionEpoch !== scope.executionEpoch
      || active.actorId !== scope.actorId
      || active.conversationId !== scope.conversationId
      || active.actionSourceMessageId !== scope.messageId
    ) {
      return;
    }
    const details = (result as { details?: unknown } | null)?.details as {
      artifactId?: unknown;
      revisionId?: unknown;
      sourceTag?: unknown;
    } | undefined;
    if (
      !details
      || typeof details.artifactId !== "string"
      || typeof details.revisionId !== "string"
      || typeof details.sourceTag !== "string"
    ) {
      return;
    }
    const sourceKey = orderedCutSourceKey(details.artifactId, details.revisionId);
    const bound = scope.sourceTags.get(sourceKey);
    const inspected = active.orderedCutInspectedSources?.get(sourceKey);
    if (
      !bound
      || !inspected
      || bound.tag !== details.sourceTag
      || inspected.tag !== bound.tag
      || inspected.artifactId !== bound.artifactId
      || inspected.revisionId !== bound.revisionId
      || inspected.digest !== bound.digest
      || inspected.frameCount <= 0
    ) {
      return;
    }
    const content = (result as { content?: unknown } | null)?.content;
    const blocks = Array.isArray(content) ? content : [];
    const expectedHeader = orderedCutSourceHeader(bound);
    const hasVerifiedHeader = blocks.some(block =>
      typeof block === "object"
      && block !== null
      && (block as { type?: unknown }).type === "text"
      && (block as { text?: unknown }).text === expectedHeader,
    );
    if (!hasVerifiedHeader) return;
    const imageCount = blocks.filter(block =>
      typeof block === "object" && block !== null && (block as { type?: unknown }).type === "image",
    ).length;
    scope.inspectedByToolCallId.set(toolCallId, {
      tag: bound.tag,
      artifactId: bound.artifactId,
      revisionId: bound.revisionId,
      digest: bound.digest,
      frameCount: imageCount > 0 ? imageCount : inspected.frameCount,
    });
  }

  private applyTurnToolPolicy(
    session: AgentSession,
    isContinuation: boolean,
    shortcut: SubtitleShortcutResolution | null = null,
    isDeliveryQc = false,
    textCreation: TextCreationResolution | null = null,
    orderedCut: OrderedCutResolution | null = null,
    rewindPreserve?: { leafBeforePrompt: string | null },
  ): void {
    const prevOrderedCutScope = rewindPreserve ? this.orderedCutPlanScope : null;
    const baseline = (this.normalActiveToolNames ?? session.getActiveToolNames())
      .filter(name => !SHORTCUT_ONLY_TOOL_NAMES.has(name));
    this.normalActiveToolNames = baseline;
    this.activeShortcut = null;
    this.activeTextCreation = null;
    this.activeOrderedCut = null;
    this.clearOrderedCutPlanState();

    let target: readonly string[] = baseline;
    let selectedMode: "baseline" | "continuation" | "shortcut" | "text_creation" | "ordered_cut" = "baseline";
    if (isContinuation) {
      // 普通续剪严格保留原 6 工具白名单；仅交付前 QC 阶段额外开放本机 review_media。
      const allowed = isDeliveryQc ? QC_CONTINUATION_ACTIVE_TOOLS : CONTINUATION_ACTIVE_TOOLS;
      target = allowed.filter(name => baseline.includes(name));
      selectedMode = "continuation";
    } else if (shortcut) {
      const registered = new Set(session.getAllTools().map(tool => tool.name));
      const required = SUBTITLE_SHORTCUT_TOOLS[shortcut.kind];
      if (required.every(name => registered.has(name))) {
        target = required;
        selectedMode = "shortcut";
      }
    } else if (textCreation) {
      const registered = new Set(session.getAllTools().map(tool => tool.name));
      const required = TEXT_CREATION_TOOLS[textCreation.domain];
      if (required.every(name => registered.has(name))) {
        target = required;
        selectedMode = "text_creation";
      }
    } else if (orderedCut) {
      const registered = new Set(session.getAllTools().map(tool => tool.name));
      const required = orderedCut.domain === "ordered_cut_execute" && !orderedCut.canExecute
        ? ([] as readonly string[])
        : ORDERED_CUT_TOOLS[orderedCut.domain];
      if (required.every(name => registered.has(name))) {
        target = required;
        selectedMode = "ordered_cut";
      }
    }

    const current = session.getActiveToolNames();
    if (current.length !== target.length || current.some((name, index) => name !== target[index])) {
      session.setActiveToolsByName([...target]);
    }
    if (selectedMode === "shortcut" && shortcut) {
      const activeAfter = session.getActiveToolNames();
      const matched = activeAfter.length === target.length && target.every((name, index) => activeAfter[index] === name);
      if (matched) {
        this.activeShortcut = shortcut;
      } else {
        session.setActiveToolsByName([...baseline]);
      }
    } else if (selectedMode === "text_creation" && textCreation) {
      const activeAfter = session.getActiveToolNames();
      const matched = activeAfter.length === target.length && target.every((name, index) => activeAfter[index] === name);
      if (matched) {
        this.activeTextCreation = textCreation;
      } else {
        session.setActiveToolsByName([...baseline]);
      }
    } else if (selectedMode === "ordered_cut" && orderedCut) {
      const activeAfter = session.getActiveToolNames();
      const matched = activeAfter.length === target.length && target.every((name, index) => activeAfter[index] === name);
      if (matched) {
        this.activeOrderedCut = orderedCut;
        if (orderedCut.domain === "ordered_cut_plan" && this.holder.current) {
          const active = this.holder.current;
          const nextSourceTags = new Map<string, OrderedCutPlanSourceTag>(
            orderedCut.uploads.map(u => [
              orderedCutSourceKey(u.artifactId, u.revisionId),
              { tag: u.tag, artifactId: u.artifactId, revisionId: u.revisionId, digest: u.digest },
            ]),
          );
          const canPreserveOnRewind = Boolean(
            rewindPreserve
            && prevOrderedCutScope
            && this.current?.requestId === orderedCut.requestId
            && !this.current.abortReason
            && active.requestId === orderedCut.requestId
            && active.requestId === prevOrderedCutScope.requestId
            && active.executionEpoch === prevOrderedCutScope.executionEpoch
            && active.actorId === prevOrderedCutScope.actorId
            && active.conversationId === prevOrderedCutScope.conversationId
            && active.actionSourceMessageId === orderedCut.messageId
            && active.actionSourceMessageId === prevOrderedCutScope.messageId
            && sameOrderedCutPlanSourceTags(prevOrderedCutScope.sourceTags, nextSourceTags),
          );
          const preserved = canPreserveOnRewind && rewindPreserve && prevOrderedCutScope
            ? collectSurvivingOrderedCutInspectedSources(
                session,
                rewindPreserve.leafBeforePrompt,
                prevOrderedCutScope.inspectedByToolCallId,
                nextSourceTags,
              )
            : {
                inspectedSources: new Map<string, InspectedOrderedCutSource>(),
                survivingByToolCallId: new Map<string, InspectedOrderedCutSource>(),
              };
          active.orderedCutPlanSourceTags = nextSourceTags;
          active.orderedCutInspectedSources = preserved.inspectedSources;
          this.orderedCutPlanScope = {
            requestId: orderedCut.requestId,
            executionEpoch: active.executionEpoch,
            actorId: active.actorId,
            conversationId: active.conversationId,
            messageId: orderedCut.messageId,
            sourceTags: nextSourceTags,
            inspectedByToolCallId: preserved.survivingByToolCallId,
          };
        }
      } else {
        session.setActiveToolsByName([...baseline]);
      }
    }
  }

  private restoreNormalTools(): void {
    const session = this.session;
    if (!session || !this.normalActiveToolNames) return;
    const current = session.getActiveToolNames();
    const baseline = this.normalActiveToolNames;
    if (current.length !== baseline.length || current.some((name, index) => name !== baseline[index])) {
      session.setActiveToolsByName([...baseline]);
    }
  }

  private async performSkillReload(): Promise<void> {
    const session = this.session;
    if (!session) return;
    // 就地暂存原生会话当前的模型与档位：reload 会清除 applyOverrides，恢复后下一条请求
    // 再按自己的冻结绑定解析；不新增 runner 长期配置缓存，也不读当前默认。
    const selection = session.model ? { model: session.model, thinkingLevel: session.thinkingLevel } : null;
    await session.reload();
    if (selection) await this.options.host.applySessionModel(session, selection);
    this.normalActiveToolNames = session.getActiveToolNames().filter(name => !SHORTCUT_ONLY_TOOL_NAMES.has(name));
    this.restoreNormalTools();
  }

  private async applyDeferredSessionUpdates(): Promise<void> {
    if (this.pendingSessionInvalidate) {
      this.pendingSessionInvalidate = false;
      this.pendingSkillReload = false;
      this.disposeSessionHandle();
      return;
    }
    if (this.pendingSkillReload) {
      this.pendingSkillReload = false;
      try {
        await this.performSkillReload();
      } catch (error) {
        process.emitWarning(`agent runner ${this.conversationId} 延迟刷新 Skill 失败: ${String(error)}`);
        this.disposeSessionHandle();
      }
    }
  }

  private getOrCreateToolRetryGuard(requestId: string, sourceMessageId: string): ToolRetryGuardState {
    const existing = this.toolRetryGuards.get(requestId);
    if (existing && existing.lastSourceMessageId === sourceMessageId) return existing;
    const guard: ToolRetryGuardState = {
      failureCounts: new Map(),
      lastReadResultDigests: new Map(),
      pendingValidationCalls: existing?.pendingValidationCalls ?? new Map(),
      lastSourceMessageId: sourceMessageId,
      abortContext: null,
      recoveryProgressSeq: existing?.recoveryProgressSeq ?? 0,
    };
    this.toolRetryGuards.set(requestId, guard);
    return guard;
  }

  private recordToolLoopFailure(
    requestId: string,
    guard: ToolRetryGuardState,
    failureKey: string,
    context: ToolLoopAbortContext,
  ): boolean {
    if (this.current?.requestId !== requestId || this.current.abortReason) return false;
    const nextCount = (guard.failureCounts.get(failureKey) ?? 0) + 1;
    guard.failureCounts.set(failureKey, nextCount);
    if (nextCount >= SAME_CAUSE_RETRY_LIMIT) {
      guard.abortContext = context;
      this.endEarly("tool_loop");
      return true;
    }
    return false;
  }

  // 业务工具与原生创作工具共用同一守卫包装（各仅包装一次不重复计数）：
  // 统一记录调用计数、显式 maxToolCalls、同因三次止与跨步恢复进度；仅业务工具触发 hub.notifyCommitted。
  private wrapGuardedTool(tool: ToolDefinition, kind: "business" | "native"): ToolDefinition {
    return {
      ...tool,
      execute: async (...args) => {
        const current = this.current;
        const toolCallId = typeof args[0] === "string" ? args[0] : "";
        // 进入包装器即已通过 Pi 执行前参数校验，立刻移除待验登记，确保后续 tool_execution_end 绝不双重计数。
        if (current && toolCallId) {
          this.toolRetryGuards.get(current.requestId)?.pendingValidationCalls.delete(toolCallId);
        }
        if (!current || current.abortReason || !this.holder.current) throw new AgentToolError("REQUEST_NOT_RUNNING", "本回合已结束。");
        const count = this.toolCallCounts.get(current.requestId) ?? 0;
        const maxToolCalls = this.options.limits?.maxToolCalls;
        if (maxToolCalls !== undefined && count >= maxToolCalls) {
          this.endEarly("tool_limit");
          throw new AgentToolError("REQUEST_NOT_RUNNING", "本回合达到工具调用上限。");
        }
        const sourceMessageId = this.holder.current.actionSourceMessageId;
        const substantiveArgs = stripNonSubstantiveToolArgs(args[1] ?? null);
        const pureRead = isPureReadToolCall(tool.name, args[1]);
        const guard = this.getOrCreateToolRetryGuard(current.requestId, sourceMessageId);
        const recordDeterministicFailure = (err: unknown): boolean => {
          if (this.current?.requestId !== current.requestId || this.current.abortReason) return false;
          const classified = classifyToolFailureCause(tool.name, err);
          if (!classified) return false;
          const failureKey = digestOf({
            tool: tool.name,
            args: substantiveArgs,
            causeHash: classified.causeHash,
            source: sourceMessageId,
          });
          return this.recordToolLoopFailure(current.requestId, guard, failureKey, classified.context);
        };
        this.toolCallCounts.set(current.requestId, count + 1);
        try {
          // 产生副作用前统一复核绑定继续来源：若外部已换稿，立即停止已过时请求，不让旧命令反复重试。
          if (!pureRead) {
            const liveReq = this.freshRequest(current.requestId);
            if (liveReq && sourceMessageId === liveReq.message_id) {
              const initialMsg = getMessageRow(this.options.db, liveReq.owner_id, liveReq.message_id);
              try {
                verifyMessageContinueBindings(this.options.db, {
                  ownerId: liveReq.owner_id,
                  conversationId: this.conversationId,
                }, initialMsg);
              } catch (error) {
                if (error instanceof AgentError && (error.code === "STALE_REVISION" || error.code === "NOT_FOUND")) {
                  this.endEarly("stale_continue");
                  throw new AgentToolError(error.code, error.message, error.currentRevisionId);
                }
                throw error;
              }
            }
          }
          // 交付前 QC 阶段受控桥接（绝不放宽普通续剪或普通对话）：
          // 1) review_media：以真实源用户消息为权限依据执行本机审片诊断；
          // 2) edit_video(patch) 统一收口到 BusinessTools.editVideo（按真实基版修订取时间轴、准入事务内动态复核并记录指纹），此处不再重复校验。
          const activeQcCont = kind === "business" && this.holder.current?.continuation && isDeliveryQcContinuation(this.holder.current.continuation)
            ? getContinuationForRequest(this.options.db, current.requestId)
            : undefined;
          let result: Awaited<ReturnType<ToolDefinition["execute"]>>;
          if (activeQcCont && tool.name === "review_media" && this.options.blobs) {
            const reviewArgs = (args[1] ?? {}) as ReviewMediaInput;
            const sig = args[2] instanceof AbortSignal ? args[2] : undefined;
            assertContinuationToolAllowed(this.options.db, current.requestId, "review_media", {
              workId: reviewArgs.workId ?? null,
              targetArtifactId: reviewArgs.artifactId,
              targetRevisionId: reviewArgs.revisionId,
            });
            const reviewCtx = {
              actorId: activeQcCont.owner_id,
              conversationId: activeQcCont.conversation_id,
              requestId: current.requestId,
              executionEpoch: current.epoch,
              toolCallId,
              target: this.holder.current.target,
              actionSourceMessageId: activeQcCont.source_message_id,
            } as RequestContext;
            const reviewed = await runLocalMediaReview(
              this.options.db,
              this.options.blobs,
              reviewCtx,
              { ...reviewArgs, workId: reviewArgs.workId ?? activeQcCont.work_id },
              { ...(sig ? { signal: sig } : {}) },
            );
            result = {
              content: [{ type: "text" as const, text: JSON.stringify(reviewed.result) }],
              details: {
                privateEditMedia: reviewed.privateEditMedia,
                artifactId: reviewed.result.artifactId,
                revisionId: reviewed.result.revisionId,
              },
            };
          } else {
            result = await tool.execute(...args);
          }
          const resultError = extractToolResultErrorMessage(result);
          if (resultError !== null) {
            if (!pureRead) this.priorWriteToolFailedInTurn = true;
            // 如原生 bash 非零退出以 isError:true 返回：按失败计入同因守卫，绝不视作成功进展。
            if (recordDeterministicFailure(new Error(resultError))) {
              throw new AgentToolError("REQUEST_NOT_RUNNING", "本回合因同一操作反复以同一原因失败且无新进展已中止。");
            }
            return result;
          }
          if (this.current?.requestId === current.requestId && !this.current.abortReason) {
            if (!pureRead) {
              // 写入/推进类操作成功视为真实进展，清零同因失败累计、旧只读快照并推进跨步恢复进度。
              guard.failureCounts.clear();
              guard.lastReadResultDigests.clear();
              guard.recoveryProgressSeq += 1;
            } else {
              const readKey = digestOf({ tool: tool.name, args: substantiveArgs });
              const resultDigest = digestOf(result);
              const prevDigest = guard.lastReadResultDigests.get(readKey);
              guard.lastReadResultDigests.set(readKey, resultDigest);
              if (prevDigest === undefined) {
                // 首次不同素材/参数的有效纯读仅推进跨步恢复进度，不可清理既有确定性工具失败计数。
                guard.recoveryProgressSeq += 1;
              } else if (prevDigest !== resultDigest) {
                // 同一纯读参数观测到真实新状态变化：既清零确定性失败累计，也推进跨步恢复进度。
                guard.failureCounts.clear();
                guard.recoveryProgressSeq += 1;
              }
            }
          }
          if (kind === "business") {
            if (
              this.orderedCutPlanScope !== null
              && tool.name === "read_artifact"
              && toolCallId
              && this.current?.requestId === current.requestId
              && !this.current.abortReason
            ) {
              this.recordOrderedCutPlanInspection(toolCallId, result);
            }
            this.options.hub.notifyCommitted(this.conversationId);
          }
          if (COMPOSITE_WORKFLOW_TOOLS.has(tool.name)) {
            this.priorCompositeToolInTurn = true;
          }
          let terminateResult: typeof result | null = null;
          if (
            kind === "business"
            && (tool.name === "create_subtitles" || tool.name === SUBTITLE_FROM_UPLOAD_TOOL_NAME)
            && this.current?.requestId === current.requestId
            && !this.current.abortReason
          ) {
            const candidate = this.resolveSubtitleFastFinishCandidate(current.requestId, current.epoch, toolCallId, result);
            if (candidate) {
              this.subtitleFastFinish = candidate;
              // 复用 Pi 原生工具批终止语义：同批仅此工具且无后续 steer 时，持久化 toolResult 后直接结束，不再发起二次模型请求。
              terminateResult = { ...result, terminate: true };
            }
          } else if (
            kind === "business"
            && (tool.name === "render_project" || tool.name === COMPOSE_SUBTITLED_AUDIO_TOOL_NAME)
            && this.current?.requestId === current.requestId
            && !this.current.abortReason
          ) {
            const runId = (result as { details?: { runId?: unknown } } | null)?.details?.runId;
            if (typeof runId === "string" && runId) {
              this.localRenderRunIdsInTurn.push(runId);
            }
            const candidate = this.resolveRenderFastFinishCandidate(current.requestId, current.epoch, toolCallId, tool.name, result);
            if (candidate) {
              this.renderFastFinish = candidate;
              terminateResult = { ...result, terminate: true };
            }
          } else if (
            kind === "business"
            && tool.name === DELIVER_TEXT_DRAFT_TOOL_NAME
            && this.current?.requestId === current.requestId
            && !this.current.abortReason
          ) {
            const candidate = this.resolveTextDeliveryFastFinishCandidate(current.requestId, current.epoch, toolCallId, result);
            if (candidate) {
              this.textDeliveryFastFinish = candidate;
              // 复用 Pi 原生工具批终止语义：确有合法单一交付回执且无额外问题/插话时直接收尾，免去二次模型往返。
              terminateResult = { ...result, terminate: true };
            }
          } else if (
            kind === "business"
            && tool.name === SAVE_ORDERED_CUT_PLAN_TOOL_NAME
            && this.current?.requestId === current.requestId
            && !this.current.abortReason
          ) {
            const candidate = this.resolveOrderedCutPlanFastFinishCandidate(current.requestId, current.epoch, toolCallId, result);
            if (candidate) {
              this.orderedCutPlanFastFinish = candidate;
              // 严格按同一持久化方案序列生成用户可见建议并立即停手等确认，杜绝口头与落库脱节。
              terminateResult = { ...result, terminate: true };
            }
          } else if (
            kind === "business"
            && tool.name === EXECUTE_ORDERED_CUT_PLAN_TOOL_NAME
            && this.current?.requestId === current.requestId
            && !this.current.abortReason
          ) {
            const runId = (result as { details?: { runId?: unknown } } | null)?.details?.runId;
            if (typeof runId === "string" && runId) {
              this.localRenderRunIdsInTurn.push(runId);
            }
            const candidate = this.resolveOrderedCutExecuteFastFinishCandidate(current.requestId, current.epoch, toolCallId, result);
            if (candidate) {
              this.orderedCutExecuteFastFinish = candidate;
              terminateResult = { ...result, terminate: true };
            }
          } else if (
            kind === "business"
            && tool.name === "update_work_memory"
            && this.current?.requestId === current.requestId
            && !this.current.abortReason
            && this.lastAssistantToolCallNames.length === 2
            && isRenderFastFinishBatch(this.lastAssistantToolCallNames)
            && this.resolveRenderFastFinishWorkId(current.requestId, current.epoch) !== null
          ) {
            // Pi 的 shouldTerminateToolBatch 要求同批所有工具均返回 terminate:true；
            // 同批配对的 render_project / compose_subtitled_audio 若失败、非 production、作品不一致或不满足条件则不设 terminate，绝不误停。
            terminateResult = { ...result, terminate: true };
          }
          if (RENDER_INCOMPATIBLE_PRIOR_TOOLS.has(tool.name) && toolCallId) {
            this.completedRenderIncompatibleCallIds.add(toolCallId);
          }
          return terminateResult ?? result;
        } catch (error) {
          if (!pureRead) this.priorWriteToolFailedInTurn = true;
          if (recordDeterministicFailure(error)) {
            throw new AgentToolError("REQUEST_NOT_RUNNING", "本回合因同一操作反复以同一原因失败且无新进展已中止。");
          }
          throw error;
        }
      },
    };
  }

  private async ensureSession(piSessionId: string, recoveryCheckpoint: string | undefined, selection: PiModelSelection): Promise<AgentSession> {
    if (this.sessionHandle) {
      // 已有会话空闲时切换到本请求的冻结模型与推理档位；同一模型也要应用本请求档位。
      await this.options.host.applySessionModel(this.sessionHandle.session, selection);
      return this.sessionHandle.session;
    }
    const baseTools = this.options.toolFactory(this.holder);
    // 独立内部纯文字交付工具与顺序硬切工具仅在 Pi 会话注册处追加（默认非活跃，不进入 buildAgentTools 普通白名单）。
    const internalTextTools = baseTools.some(tool => tool.name === "deliver_artifacts")
      && !baseTools.some(tool => tool.name === DELIVER_TEXT_DRAFT_TOOL_NAME)
      ? [buildTextDraftDeliveryTool(
        this.holder,
        this.options.db,
        this.options.clock,
        this.options.crashPoint,
        () => this.currentActiveTextContinueResolution(),
      )]
      : [];
    const internalOrderedCutTools = this.options.orderedCutToolsFactory
      ? this.options.orderedCutToolsFactory(this.holder).filter(
          tool => !baseTools.some(existing => existing.name === tool.name),
        )
      : [];
    const internalTools = [...internalTextTools, ...internalOrderedCutTools];
    const handle = await this.options.host.openConversationSession(
      this.conversationId,
      piSessionId,
      [...baseTools, ...internalTools].map(tool => this.wrapGuardedTool(tool, "business")),
      [...TOOL_NAMES, ...internalTools.map(tool => tool.name)],
      selection,
      recoveryCheckpoint,
      () => this.currentContext(),
      () => this.currentCreativeContext(),
      {
        onContextReady: () => this.nativeTiming?.onContextReady(),
        onProviderRequest: () => this.nativeTiming?.onProviderRequest(),
        onProviderResponse: status => this.nativeTiming?.onProviderResponse(status),
        isContinuationTurn: () => Boolean(this.holder.current?.continuation),
        isDeliveryQcTurn: () => isDeliveryQcContinuation(this.holder.current?.continuation),
        activeShortcutKind: () => this.activeShortcut?.kind ?? null,
        activeTextCreationDomain: () => this.activeTextCreation?.domain ?? null,
        activeOrderedCutDomain: () => this.activeOrderedCut
          ? {
              domain: this.activeOrderedCut.domain,
              canExecute: this.activeOrderedCut.domain === "ordered_cut_execute"
                ? this.activeOrderedCut.canExecute
                : true,
            }
          : null,
        wrapTool: tool => this.wrapGuardedTool(tool, "native"),
      },
    );
    if (!this.subscribed) {
      handle.session.subscribe(event => this.onSessionEvent(event));
      this.subscribed = true;
    }
    this.sessionHandle = handle;
    this.normalActiveToolNames = handle.session.getActiveToolNames().filter(name => !SHORTCUT_ONLY_TOOL_NAMES.has(name));
    this.restoreNormalTools();
    return handle.session;
  }

  private onSessionEvent(event: AgentSessionEvent): void {
    const current = this.current;
    if (!current) return;
    const { requestId } = current;
    const toolLabel = event.type === "tool_execution_start" || event.type === "tool_execution_end"
      ? (Object.hasOwn(TOOL_PROGRESS_LABELS, event.toolName) ? TOOL_PROGRESS_LABELS[event.toolName] : "处理创作步骤") : undefined;
    this.nativeTiming?.observe(event, toolLabel);
    // 最近事件仅用于告警定位；turn_end 等收尾事件无法确定失败发生在哪一层。
    if (event.type === "turn_start" || event.type === "turn_end" || event.type === "message_start"
      || event.type === "message_end" || event.type === "tool_execution_start" || event.type === "tool_execution_end"
      || event.type === "compaction_start" || event.type === "compaction_end") {
      const role = event.type === "message_start" || event.type === "message_end" ? `:${event.message.role}` : "";
      this.lastNativeBoundary = { type: `${event.type}${role}`, at: performance.now() };
    }
    // steering 的真实来源只在 Pi 原生接收这条用户消息时绑定；未被接收的 steer 不冒用。
    if (event.type === "message_start" && event.message.role === "user" && this.holder.current) {
      const text = userMessageText(event.message);
      const index = this.pendingSteerSources.findIndex(entry => entry.text === text);
      if (index !== -1) {
        const [entry] = this.pendingSteerSources.splice(index, 1);
        const messageId = entry!.accept();
        this.subtitleFastFinish = null;
        this.renderFastFinish = null;
        this.textDeliveryFastFinish = null;
        this.orderedCutPlanFastFinish = null;
        this.orderedCutExecuteFastFinish = null;
        this.clearOrderedCutPlanState();
        if (this.activeShortcut || this.activeTextCreation || this.activeOrderedCut) {
          this.activeShortcut = null;
          this.activeTextCreation = null;
          this.activeOrderedCut = null;
          this.restoreNormalTools();
        }
        this.holder.current.actionSourceMessageId = messageId;
        // 新消息带明确作品时按它重新明确：本回合先前的激活让位（§11.6 S7）；
        // 无明确指向时保留当前激活，也不经旧 request target 拉回旧目标。
        const request = this.freshRequest(current.requestId);
        const message = this.options.db.open
          ? this.options.db.prepare("SELECT target_json, feedback_json, review_context_json FROM messages WHERE id=?")
              .get(messageId) as { target_json: string | null; feedback_json: string | null; review_context_json: string | null } | undefined
          : undefined;
        if (message && request && this.explicitWorkId(request, message, messageId) !== null) {
          delete this.holder.current.activatedWorkId;
        }
      }
    }
    if (!current.abortReason) this.draftStream?.accept(event);
    if (event.type === "turn_start") {
      this.modelProgressLabel = null;
      this.reportModelProgress("等待模型响应");
    }
    if (event.type === "message_start" && event.message.role === "assistant") {
      this.subtitleFastFinish = null;
      this.renderFastFinish = null;
      this.textDeliveryFastFinish = null;
      this.orderedCutPlanFastFinish = null;
      this.orderedCutExecuteFastFinish = null;
      this.replaceDelta = true;
      this.stepStreamedText = false;
      this.stepToolCalls = 0;
    }
    if (event.type === "message_update" && !current.abortReason) {
      const delta = event.assistantMessageEvent;
      if (delta.type === "thinking_start") this.reportModelProgress("分析下一步");
      if (delta.type === "text_start") this.reportModelProgress("生成回复");
      if (delta.type === "toolcall_start" || delta.type === "toolcall_delta" || delta.type === "toolcall_end") {
        // 一旦流内出现工具调用片段（含 deliver_artifacts / deliver_text_draft 半截草稿参数），
        // 即便异常 message_end 未产出完整 toolCall，也禁止跨供应商重发；不影响普通同线路既有重试策略。
        this.streamedToolCallOrDraft = true;
      }
      if (delta.type === "toolcall_start") this.reportModelProgress("准备工具操作");
    }
    if (event.type === "tool_execution_start" && !current.abortReason && this.holder.current && event.toolCallId) {
      if (this.subtitleFastFinish && event.toolCallId !== this.subtitleFastFinish.toolCallId) {
        this.subtitleFastFinish = null;
      }
      if (this.renderFastFinish && !this.lastAssistantToolCallIds.has(event.toolCallId)) {
        this.renderFastFinish = null;
      }
      if (this.textDeliveryFastFinish && event.toolCallId !== this.textDeliveryFastFinish.toolCallId) {
        this.textDeliveryFastFinish = null;
      }
      if (this.orderedCutPlanFastFinish && event.toolCallId !== this.orderedCutPlanFastFinish.toolCallId) {
        this.orderedCutPlanFastFinish = null;
      }
      if (this.orderedCutExecuteFastFinish && event.toolCallId !== this.orderedCutExecuteFastFinish.toolCallId) {
        this.orderedCutExecuteFastFinish = null;
      }
      const sourceMessageId = this.holder.current.actionSourceMessageId;
      const guard = this.getOrCreateToolRetryGuard(requestId, sourceMessageId);
      // 仅记录去动态参数后的哈希供执行前 schema 校验失败复用同因计数；正常进入 wrapGuardedTool 后立即删除。
      guard.pendingValidationCalls.set(event.toolCallId, {
        toolName: event.toolName,
        argsHash: digestOf(stripNonSubstantiveToolArgs(event.args ?? null)),
        sourceMessageId,
      });
    }
    if (
      event.type === "tool_execution_update"
      && !current.abortReason
      && event.toolCallId
      && DOWNLOAD_PROGRESS_TOOL_NAMES.has(event.toolName)
    ) {
      const parsed = parseVerifiedDownloadProgress(event.partialResult);
      if (parsed) {
        const prior = this.progressSteps.find(step => step.id === event.toolCallId);
        if (prior && prior.state === "running") {
          const label = formatDownloadProgressLabel(event.toolName, parsed);
          const nowMs = performance.now();
          const prevState = this.downloadProgressStates.get(event.toolCallId);
          if (shouldEmitDownloadProgress(prevState, parsed, label, nowMs)) {
            this.downloadProgressStates.set(event.toolCallId, {
              lastEmittedAtMs: nowMs,
              lastReceivedBytes: parsed.receivedBytes,
              lastPercent: parsed.percent,
              lastLabel: label,
            });
            const updatedStep: RequestProgressStep = {
              ...prior,
              label,
              updatedAt: this.options.clock(),
            };
            this.progressSteps = [...this.progressSteps.filter(item => item.id !== event.toolCallId), updatedStep].slice(-8);
            this.reportProgress("tool_running", label, prior.workId);
          }
        }
      }
    }
    if (event.type === "tool_execution_end" && event.toolCallId) {
      this.downloadProgressStates.delete(event.toolCallId);
      if (event.isError === true) {
        this.subtitleFastFinish = null;
        this.renderFastFinish = null;
        this.textDeliveryFastFinish = null;
        this.orderedCutPlanFastFinish = null;
        this.orderedCutExecuteFastFinish = null;
      }
      const existingGuard = this.toolRetryGuards.get(requestId);
      const pending = existingGuard?.pendingValidationCalls.get(event.toolCallId);
      if (pending) existingGuard!.pendingValidationCalls.delete(event.toolCallId);
      if (pending && event.isError === true && !current.abortReason && this.holder.current) {
        const sourceMessageId = this.holder.current.actionSourceMessageId;
        if (pending.toolName === event.toolName && pending.sourceMessageId === sourceMessageId) {
          const classified = classifyPreExecutionValidationFailure(event.toolName, event.result);
          if (classified) {
            const guard = this.getOrCreateToolRetryGuard(requestId, sourceMessageId);
            const failureKey = digestOf({
              tool: event.toolName,
              argsHash: pending.argsHash,
              causeHash: classified.causeHash,
              source: sourceMessageId,
            });
            this.recordToolLoopFailure(requestId, guard, failureKey, classified.context);
          }
        }
      }
    }
    if (!current.abortReason && (event.type === "tool_execution_start" || event.type === "tool_execution_end")) {
      if (event.type === "tool_execution_start") this.stepToolCalls += 1;
      const label = toolLabel!;
      const prior = this.progressSteps.find(step => step.id === event.toolCallId);
      const candidate: unknown = event.type === "tool_execution_start"
        ? event.args?.workId
          ?? (["read", "write", "edit", "bash"].includes(event.toolName) ? this.currentCreativeContext()?.workId : undefined)
          ?? (event.toolName === "compose_subtitled_audio" || event.toolName === "subtitle_from_upload" ? this.currentTurnWorkId() : undefined)
        : prior?.workId ?? ((event.toolName === "start_work" || event.toolName === "subtitle_from_upload" || event.toolName === "compose_subtitled_audio" || event.toolName === EXECUTE_ORDERED_CUT_PLAN_TOOL_NAME) && !event.isError
          ? event.result?.details?.workId
          : event.toolName === DELIVER_TEXT_DRAFT_TOOL_NAME && !event.isError
            ? event.result?.details?.reviewTargets?.[0]?.workId
            : undefined);
      const work = typeof candidate === "string" && this.holder.current && this.options.db.open
        ? getWorkRow(this.options.db, this.holder.current.actorId, candidate) : undefined;
      const workId = work?.conversation_id === this.conversationId ? work.id : undefined;
      const step: RequestProgressStep = { id: event.toolCallId, label,
        state: event.type === "tool_execution_start" ? "running" : event.isError ? "failed" : "completed",
        updatedAt: this.options.clock(), ...(workId ? { workId } : {}) };
      // 只保留最近八步；不从工具参数、输出或思考内容推测未发生的步骤。
      this.progressSteps = [...this.progressSteps.filter(item => item.id !== step.id), step].slice(-8);
      this.reportProgress(event.type === "tool_execution_start" ? "tool_running" : event.isError ? "tool_failed" : "tool_completed", label, workId);
    }
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta" && !current.abortReason) {
      const rawDelta = event.assistantMessageEvent.delta;
      if (rawDelta.length === 0) return;
      this.streamedText = true;
      this.stepStreamedText = true;
      const chunks = splitUtf16Safe(rawDelta, 16_000);
      let seq = this.deltaSequences.get(requestId) ?? 0;
      for (const chunk of chunks) {
        this.nativeTiming?.recordDelta(chunk.length);
        this.options.hub.emitDelta(this.conversationId, {
          requestId,
          messageId: `msg-${requestId.slice(4)}`,
          sequence: seq,
          text: chunk,
          ...(this.replaceDelta ? { replace: true } : {}),
        });
        this.replaceDelta = false;
        seq += 1;
      }
      this.deltaSequences.set(requestId, seq);
    }
    if (event.type === "message_end" && event.message.role === "assistant") {
      const toolCalls = event.message.content.filter(block => block.type === "toolCall");
      this.lastAssistantToolCallCount = toolCalls.length;
      this.lastAssistantToolCallNames = toolCalls.map(block => block.name);
      this.lastAssistantToolCallIds = new Set(toolCalls.map(block => block.id));
      const text = event.message.content.filter(block => block.type === "text").map(block => block.text).join("");
      // durationMs/timestamp 是 pi-ai 在消息体上原生携带的单次请求时长（单调钟）；缺失就不猜。
      const timing = event.message as { durationMs?: unknown };
      this.assistantEnd = { text: text.trim() ? text : this.assistantEnd?.text ?? "",
        stopReason: event.message.stopReason,
        ...(event.message.errorMessage !== undefined ? { errorMessage: event.message.errorMessage } : {}),
        ...(typeof timing.durationMs === "number" ? { durationMs: timing.durationMs } : {}) };
    }
    if ((event.type === "compaction_start" || event.type === "compaction_end") && event.reason !== "manual") {
      const status: ContextStatus = event.type === "compaction_start"
        ? { requestId, sequence: this.contextSequence++, phase: "compacting", reason: event.reason, willRetry: null }
        : { requestId, sequence: this.contextSequence++, phase: event.aborted ? "cancelled" : event.result ? "compacted" : "failed",
          reason: event.reason, willRetry: event.willRetry };
      this.options.hub.emitContextStatus(this.conversationId, status);
      if (event.type === "compaction_end") {
        this.compactionFailed = status.phase === "failed";
        // 只有 SDK 明确进入本请求的 compact-and-retry 时，才允许同参数提案回放。
        if (event.reason === "overflow" && event.willRetry && event.result && this.holder.current) {
          this.holder.current.nativeRecovery = true;
        }
        if (event.result) this.options.crashPoint?.("after-auto-compaction");
      }
    }
  }

  private draftStream: ArtifactDraftStream | null = null;
  private contextSequence = 0;
  private progressSequence = 0;
  private progressSteps: RequestProgressStep[] = [];
  private replaceDelta = true;
  private modelProgressLabel: string | null = null;
  private reportModelProgress(label: string): void {
    if (this.current?.abortReason || this.modelProgressLabel === label) return;
    this.modelProgressLabel = label;
    this.reportProgress("thinking", label, this.currentCreativeContext()?.workId ?? undefined);
  }
  private reportProgress(phase: RequestProgress["phase"], label: string, workId?: string): void {
    if (!this.current || !this.options.db.open) return;
    const progress: RequestProgress = {
      requestId: this.current.requestId, sequence: this.progressSequence++, phase, label, updatedAt: this.options.clock(),
      steps: this.progressSteps, ...(workId ? { workId } : {}),
    };
    recordRequestProgress(this.options.db, this.current.requestId, this.current.epoch, progress);
    this.options.hub.emitProgress(this.conversationId, progress);
  }
  private compactionFailed = false;
  private streamedText = false;
  private streamedToolCallOrDraft = false;
  private stepStreamedText = false;
  private stepToolCalls = 0;
  private lastAssistantToolCallCount = 0;
  private lastAssistantToolCallNames: string[] = [];
  private lastAssistantToolCallIds = new Set<string>();
  private priorCompositeToolInTurn = false;
  private readonly completedRenderIncompatibleCallIds = new Set<string>();
  private readonly localRenderRunIdsInTurn: string[] = [];
  private priorWriteToolFailedInTurn = false;
  private activeShortcut: SubtitleShortcutResolution | null = null;
  private activeTextCreation: TextCreationResolution | null = null;
  private activeOrderedCut: OrderedCutResolution | null = null;
  private orderedCutPlanScope: OrderedCutPlanEvidenceScope | null = null;
  private subtitleFastFinish: { receipt: SubtitleReceipt; workId: string; toolCallId: string } | null = null;
  private renderFastFinish: { runId: string; workId: string; toolCallId: string; toolName: "render_project" | "compose_subtitled_audio" } | null = null;
  private textDeliveryFastFinish: { receiptId: string; toolCallId: string } | null = null;
  private orderedCutPlanFastFinish: { planId: string; toolCallId: string } | null = null;
  private orderedCutExecuteFastFinish: { planId: string; workId: string; runId: string; toolCallId: string } | null = null;
  private readonly downloadProgressStates = new Map<string, DownloadProgressThrottleState>();
  private assistantEnd: { text: string; stopReason: string; errorMessage?: string; durationMs?: number } | null = null;
  /** 本回合最近一次原生边界事件（失败归因用；见 onSessionEvent 顶部说明）。 */
  private lastNativeBoundary: { type: string; at: number } | null = null;
  private nativeTiming: NativeTurnTiming | null = null;
  private readonly deltaSequences = new Map<string, number>();
  private readonly toolCallCounts = new Map<string, number>();
  private readonly toolRetryGuards = new Map<string, ToolRetryGuardState>();
  private retryAbort: AbortController | null = null;
  private nativeContinuationAbort: AbortController | null = null;
  /** 本回合在途的 read_run 有界事件等待唤醒集合（pause/stop/steer/lease 丢失立即唤醒，零轮询）。 */
  private readonly runWaitWakers = new Set<(reason: "steer" | "stopped" | "lease_lost") => void>();
  /** Pi 可能在 steer 的 Promise 返回前消费消息，以同一受理动作绑定确切的用户来源。 */
  private readonly pendingSteerSources: { text: string; accept: () => string }[] = [];

  private wakeRunWaiters(reason: "steer" | "stopped" | "lease_lost"): void {
    for (const wake of [...this.runWaitWakers]) wake(reason);
  }

  private hasPendingSteer(): boolean {
    return this.pendingSteerSources.length > 0
      || this.steering.size > 0
      || (this.session?.pendingMessageCount ?? 0) > 0
      || Boolean(this.session?.agent.hasQueuedMessages());
  }

  /**
   * 仅对本轮自己已受理且仍未完成的本地渲染，在重复未变 read_run 时提供基于既有 EventHub 的有界短等：
   * - 不新增轮询器（零 setInterval），仅订阅既有 hub 提交广播、回合中断/steer 唤醒与单一有界超时；
   * - 在新进度/终态、暂停/stop、steer 或请求/渲染租约丢失时立即唤醒，交由调用方重新校验授权与最新快照。
   */
  private waitForLocalRenderRunChange(
    requestId: string,
    epoch: number,
    options: {
      runId: string;
      hasChanged: () => boolean;
      signal?: AbortSignal;
      maxWaitMs?: number;
    },
  ): Promise<{ wokeBy: "changed" | "steer" | "stopped" | "lease_lost" | "timeout" | "ineligible"; waitedMs: number }> {
    const startedAt = Date.now();
    const readRunMeta = () => {
      if (!this.options.db.open) return null;
      return this.options.db.prepare(
        `SELECT state, proposal_id, source_request_id, owner_id, conversation_id, lease_owner, execution_epoch, lease_until
         FROM production_runs WHERE id = ?`,
      ).get(options.runId) as {
        state: string;
        proposal_id: string | null;
        source_request_id: string | null;
        owner_id: string;
        conversation_id: string;
        lease_owner: string | null;
        execution_epoch: number;
        lease_until: string | null;
      } | undefined ?? null;
    };

    const active = this.holder.current;
    if (
      !this.options.db.open
      || !active
      || this.current?.requestId !== requestId
      || this.current.epoch !== epoch
      || this.current.abortReason !== null
    ) {
      return Promise.resolve({ wokeBy: "lease_lost", waitedMs: 0 });
    }
    const initialRow = readRunMeta();
    if (
      !initialRow
      || initialRow.proposal_id !== null
      || initialRow.source_request_id !== requestId
      || initialRow.owner_id !== active.actorId
      || initialRow.conversation_id !== this.conversationId
      || (initialRow.state !== "queued" && initialRow.state !== "running")
    ) {
      return Promise.resolve({ wokeBy: "ineligible", waitedMs: 0 });
    }
    if (options.signal?.aborted) {
      return Promise.resolve({ wokeBy: "stopped", waitedMs: 0 });
    }
    if (this.hasPendingSteer()) {
      return Promise.resolve({ wokeBy: "steer", waitedMs: 0 });
    }

    const initialLeaseOwner = initialRow.lease_owner;
    const initialRunEpoch = initialRow.execution_epoch;
    let boundedMs = Math.max(0, options.maxWaitMs ?? 4_000);
    if (initialRow.lease_until) {
      const leaseMsLeft = Date.parse(initialRow.lease_until) - Date.parse(this.options.clock());
      if (Number.isFinite(leaseMsLeft)) {
        if (initialLeaseOwner !== null && leaseMsLeft <= 0) {
          return Promise.resolve({ wokeBy: "lease_lost", waitedMs: 0 });
        }
        if (leaseMsLeft > 0) {
          boundedMs = Math.min(boundedMs, leaseMsLeft);
        }
      }
    }
    const turnMs = this.options.limits?.turnMs;
    if (turnMs !== undefined && turnMs > 0) {
      boundedMs = Math.min(boundedMs, Math.max(200, Math.floor(turnMs / 4)));
    }
    if (boundedMs <= 0) {
      return Promise.resolve({ wokeBy: "timeout", waitedMs: 0 });
    }

    return new Promise(resolve => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let unsubHub: (() => void) | null = null;

      const finish = (wokeBy: "changed" | "steer" | "stopped" | "lease_lost" | "timeout") => {
        if (settled) return;
        settled = true;
        if (timer !== null) { clearTimeout(timer); timer = null; }
        unsubHub?.();
        unsubHub = null;
        this.runWaitWakers.delete(onTurnWake);
        options.signal?.removeEventListener("abort", onAbort);
        resolve({ wokeBy, waitedMs: Math.max(0, Date.now() - startedAt) });
      };

      const onTurnWake = (reason: "steer" | "stopped" | "lease_lost") => finish(reason);
      const onAbort = () => finish("stopped");

      const evaluate = (trigger: "init" | "hub" | "timer") => {
        if (settled) return;
        if (options.signal?.aborted) { finish("stopped"); return; }
        if (!this.options.db.open) { finish("lease_lost"); return; }
        if (!this.current || this.current.requestId !== requestId || this.current.epoch !== epoch || !this.holder.current) {
          finish("lease_lost");
          return;
        }
        if (this.current.abortReason !== null) {
          finish(this.current.abortReason === "stopped_pending" ? "stopped" : "lease_lost");
          return;
        }
        if (this.hasPendingSteer()) { finish("steer"); return; }
        const liveReq = this.freshRequest(requestId);
        if (!liveReq || liveReq.state !== "running" || liveReq.execution_epoch !== epoch) {
          finish("lease_lost");
          return;
        }
        if (liveReq.stop_requested) { finish("stopped"); return; }
        if (options.hasChanged()) { finish("changed"); return; }

        const row = readRunMeta();
        if (!row || (row.state !== "queued" && row.state !== "running")) {
          finish("changed");
          return;
        }
        const nowIso = this.options.clock();
        const leaseExpired = row.lease_until !== null && row.lease_until <= nowIso;
        if (
          (initialLeaseOwner !== null && (row.lease_owner !== initialLeaseOwner || row.execution_epoch !== initialRunEpoch || leaseExpired))
          || (row.state === "running" && row.lease_owner === null && leaseExpired)
        ) {
          finish("lease_lost");
          return;
        }
        if (trigger === "timer") {
          finish("timeout");
        }
      };

      // 先挂监听再初检，避免初始读取与订阅窗口之间丢失唤醒。
      this.runWaitWakers.add(onTurnWake);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      unsubHub = this.options.hub.subscribe(this.conversationId, () => evaluate("hub"));
      timer = setTimeout(() => evaluate("timer"), boundedMs);
      evaluate("init");
    });
  }

  private endEarly(reason: Exclude<AbortReason, null>): void {
    if (!this.current || this.current.abortReason) return;
    this.current.abortReason = reason;
    this.nativeTiming?.markAborted();
    this.draftStream?.close();
    this.orderedCutPlanScope = null;
    this.holder.current = null;
    this.wakeRunWaiters(reason === "stopped_pending" ? "stopped" : "lease_lost");
    this.retryAbort?.abort();
    this.nativeContinuationAbort?.abort();
    void this.abortSession();
  }

  private currentAbortReason(): AbortReason {
    return this.current?.abortReason ?? null;
  }

  private sleepRetry(delayMs: number): Promise<boolean> {
    if (this.currentAbortReason()) return Promise.resolve(false);
    if (delayMs <= 0) return Promise.resolve(true);
    return new Promise(resolve => {
      const controller = new AbortController();
      this.retryAbort = controller;
      const done = (completed: boolean) => {
        if (this.retryAbort === controller) this.retryAbort = null;
        resolve(completed);
      };
      const timer = setTimeout(() => done(true), delayMs);
      controller.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        done(false);
      }, { once: true });
    });
  }

  private async abortSession(): Promise<void> {
    try {
      await this.session?.abort();
    } catch {
      // 回合结束路径在 finalize 兜底；abort 失败只影响能否提前中断。
    }
  }

  // 用户消息直接指向的作品：新组模型认可、旧阶段确认（历史行）与消息声明的
  // reviewContext（C2/F05，继续按钮随消息指向作品与组）都是真实用户表达。
  // 原消息 target 只负责初始化：steering 被原生接收后按 steering 行的指向解析，
  // 无明确指向时不回退原消息 target 拉回旧目标（§11.6 S7）。
  private explicitWorkId(request: Pick<RequestRow, "target_json" | "message_id">, message: { target_json: string | null; feedback_json: string | null; review_context_json: string | null }, actionSourceMessageId: string, confirmedWork?: string | null): string | null {
    const note = message.feedback_json ? JSON.parse(message.feedback_json) as FeedbackNote : null;
    const messageTarget = message.target_json ? JSON.parse(message.target_json) as Target : null;
    const reviewContext = message.review_context_json ? JSON.parse(message.review_context_json) as ReviewContext : null;
    const initialTarget = actionSourceMessageId === request.message_id && request.target_json
      ? JSON.parse(request.target_json) as Target : null;
    const feedbackTarget = note ? messageTarget : messageTarget ?? initialTarget;
    const explicit = note?.workId ?? feedbackTarget?.workId ?? reviewContext?.workId;
    if (explicit) return explicit;
    if (confirmedWork !== undefined) return confirmedWork;
    const result = this.options.db.prepare(confirmationWorkQuery).pluck().get({ sourceId: actionSourceMessageId }) as string | undefined;
    return result ?? null;
  }

  private effectiveEditWorkId(request: RequestRow, message: { target_json: string | null; feedback_json: string | null; review_context_json: string | null }, actionSourceMessageId: string): string | null {
    const explicit = this.holder.current?.activatedWorkId ?? this.explicitWorkId(request, message, actionSourceMessageId);
    if (explicit) return explicit;
    const works = listWorkRows(this.options.db, this.conversationId, 2);
    return works.length === 1 ? works[0]!.id : null;
  }

  // 原生创作工具的工作区上下文：有效作品 = 本回合最近一次成功显式激活
  // （start_work / read_work activate），其次当前动作来源消息的明确指向，
  // 再次会话唯一作品。原消息 target 只负责初始化——成功激活后不能在每次
  // 原生调用时被它重新覆盖；不明确时只读 Skill 资源，不进入工程。每次原生
  // 调用重新解析，不捕获首次的作品闭包；无指向的后续调用不覆盖激活（§11.6 S7）。
  private currentTurnWorkId(): string | undefined {
    const current = this.current;
    if (!current || !this.holder.current || !this.options.db.open) return undefined;
    if (this.activeShortcut?.kind === "continue") return this.activeShortcut.workId;
    if (this.holder.current.activatedWorkId) return this.holder.current.activatedWorkId;
    const request = this.freshRequest(current.requestId);
    if (!request) return undefined;
    const message = this.options.db.prepare("SELECT target_json, feedback_json, review_context_json FROM messages WHERE id=?")
      .get(this.holder.current.actionSourceMessageId) as { target_json: string | null; feedback_json: string | null; review_context_json: string | null } | undefined;
    if (!message) return undefined;
    return this.explicitWorkId(request, message, this.holder.current.actionSourceMessageId) ?? undefined;
  }

  private currentCreativeContext(): CreativeToolContext | null {
    const current = this.current;
    if (!current || current.abortReason || !this.holder.current || this.holder.current.continuation || this.activeShortcut || this.activeTextCreation || this.activeOrderedCut) return null;
    const request = this.freshRequest(current.requestId);
    if (!request || request.state !== "running" || request.execution_epoch !== current.epoch || request.stop_requested) return null;
    const message = this.options.db.prepare("SELECT target_json, feedback_json, review_context_json FROM messages WHERE id=?")
      .get(this.holder.current.actionSourceMessageId) as { target_json: string | null; feedback_json: string | null; review_context_json: string | null } | undefined;
    if (!message) return null;
    const workId = this.effectiveEditWorkId(request, message, this.holder.current.actionSourceMessageId);
    return {
      conversationId: this.conversationId, workId, executionId: "project",
      deliveryClosed: request.delivery_closed === 1,
      ...(workId === null ? { readOnly: true } : {}),
      skills: this.options.creativeSkills?.() ?? [],
    };
  }

  private currentContext(): string | null {
    const current = this.current;
    if (!current || current.abortReason || !this.holder.current || !this.options.db.open) return null;
    const sourceId = this.holder.current.actionSourceMessageId;
    const envelope = readTurnEnvelope(this.options.db, current.requestId, sourceId, current.epoch);
    if (!envelope) return null;
    const { request, message } = envelope;
    const artifacts = batchReadRevisionDigests(this.options.db, this.conversationId, request.owner_id, 50);
    const works = batchWorkProjections(this.options.db, request.owner_id, this.conversationId, 50);
    const references = JSON.parse(message.references_json) as { proposalIds: string[]; artifacts: { artifactId: string }[] };
    // 消息声明的组审阅指向（C2/F05）：与 target 互斥，双作品会话里随消息明确当前对象。
    const reviewContext = message.review_context_json ? JSON.parse(message.review_context_json) as ReviewContext : null;
    const note = message.feedback_json ? JSON.parse(message.feedback_json) as FeedbackNote : null;
    const messageTarget = message.target_json ? JSON.parse(message.target_json) as Target : null;
    const target = messageTarget ?? (this.holder.current.actionSourceMessageId === request.message_id && request.target_json
      ? JSON.parse(request.target_json) as Target : null);
    const feedbackTarget = note ? messageTarget : target;
    const explicitWorkId = this.explicitWorkId(request, message, sourceId, envelope.confirmedWork);
    const editingWorkId = this.holder.current.activatedWorkId ?? explicitWorkId ?? (works.length === 1 ? works[0]!.id : null);
    const artifactIds = new Set(references.artifacts.map(item => item.artifactId));
    if (feedbackTarget) artifactIds.add(feedbackTarget.artifactId);
    // 明确的意见归属优先；采用的独立稿没有 artifacts.work_id，按事项的真实来源识别。
    const referencedWorkIds = works.filter(work => explicitWorkId ? work.id === explicitWorkId :
      artifacts.some(artifact => artifact.workId === work.id && artifactIds.has(artifact.artifactId)) ||
      work.reviewGroups.some(group => group.items.some(item => [item.draft, item.approved].some(source =>
        source?.kind === "artifact_revision" && artifactIds.has(source.artifactId)))))
      .map(work => work.id);
    for (const work of works.filter(item => referencedWorkIds.includes(item.id))) {
      for (const group of work.reviewGroups) {
        for (const item of group.items) {
          for (const source of [item.draft, item.approved]) {
            if (source?.kind === "artifact_revision") artifactIds.add(source.artifactId);
          }
        }
      }
    }
    const feedback = relatedWorkFeedback(this.options.db, this.conversationId,
      { workIds: referencedWorkIds, artifactIds: [...artifactIds] });
    const activeCont = this.holder.current.continuation;
    const activeTextCreation = this.activeTextCreation
      && !activeCont
      && this.activeTextCreation.requestId === request.id
      && this.activeTextCreation.messageId === this.holder.current.actionSourceMessageId
      ? this.activeTextCreation
      : null;
    if (activeTextCreation) {
      const compactContext = buildCompactTextFrameContext({
        conversationId: this.conversationId,
        requestId: request.id,
        actionSourceMessageId: this.holder.current.actionSourceMessageId,
        deliveryClosed: request.delivery_closed === 1,
        turnAuthorization: envelope.turnAuthorization.guidance,
        editingWorkId,
        target,
        reviewConfirmation: message.review_confirmation_json ? JSON.parse(message.review_confirmation_json) as ReviewConfirmation : null,
        reviewContext,
        feedback,
        works,
        referencedWorkIds,
        artifacts,
        lockedArtifactIds: envelope.locks,
      });
      const turnAuthGuidance = envelope.turnAuthorization.guidance;
      const turnAuthNotice = turnAuthGuidance.reason
        ? `\n[frame-turn-authorization] stopPoint=${turnAuthGuidance.stopPoint}：${turnAuthGuidance.reason}`
        : "";
      return `[frame-current-state]${JSON.stringify(compactContext)}\n这是本请求的当前业务状态，历史状态记录不代表当前事实；业务工具仍以数据库校验为准，模型输出不是制作授权。${turnAuthNotice}\n[frame-turn-guidance]\n${activeTextCreation.hint}`;
    }
    const activeOrderedCut = this.activeOrderedCut
      && !activeCont
      && this.activeOrderedCut.requestId === request.id
      && this.activeOrderedCut.messageId === this.holder.current.actionSourceMessageId
      ? this.activeOrderedCut
      : null;
    if (activeOrderedCut) {
      const compactContext = buildCompactOrderedCutContext({
        conversationId: this.conversationId,
        requestId: request.id,
        actionSourceMessageId: this.holder.current.actionSourceMessageId,
        deliveryClosed: request.delivery_closed === 1,
        turnAuthorization: envelope.turnAuthorization.guidance,
        resolution: activeOrderedCut,
      });
      const turnAuthGuidance = envelope.turnAuthorization.guidance;
      const turnAuthNotice = turnAuthGuidance.reason
        ? `\n[frame-turn-authorization] stopPoint=${turnAuthGuidance.stopPoint}：${turnAuthGuidance.reason}`
        : "";
      return `[frame-current-state]${JSON.stringify(compactContext)}\n这是本请求的当前业务状态，历史状态记录不代表当前事实；业务工具仍以数据库校验为准，模型输出不是制作授权。${turnAuthNotice}\n[frame-turn-guidance]\n${activeOrderedCut.hint}`;
    }
    const referencedProposals = referencedTurnProposals(this.options.db, request.owner_id, this.conversationId, references.proposalIds);
    const activeContinuations = envelope.activeContinuations;
    const enabledFreeKinds = [...new Set(envelope.services.flatMap(service => service.kinds))];
    const directorContext = envelope.hasDirectorData
      ? readTurnDirectorContext(this.options.db, request.owner_id, this.conversationId, editingWorkId, enabledFreeKinds, this.session?.model?.contextWindow)
      : null;
    const contRow = activeCont ? getContinuationForRequest(this.options.db, request.id) : undefined;
    const allowedAssets = contRow ? readContinuationAllowedAssets(this.options.db, contRow) : undefined;
    const qcConstraints = contRow && isDeliveryQcContinuation(contRow)
      ? resolveContinuationQcFrameAuth(this.options.db, contRow).constraints
      : undefined;
    const liveDeliveryQc = contRow
      ? (JSON.parse(contRow.delegation_json) as ContinuationDelegationPayload).deliveryQc
      : activeCont?.deliveryQc;
    const allowedRevisionSet = allowedAssets ? new Set(allowedAssets.revisions.map(item => item.revisionId)) : null;
    if (allowedRevisionSet && liveDeliveryQc?.currentRevisionId) {
      allowedRevisionSet.add(liveDeliveryQc.currentRevisionId);
    }
    const scopedWorks = activeCont ? works.filter(work => work.id === activeCont.workId) : works;
    const scopedArtifacts = activeCont && allowedRevisionSet
      ? artifacts.filter(artifact => artifact.headRevisionId !== null && allowedRevisionSet.has(artifact.headRevisionId))
      : artifacts;
    const qcRunIds = new Set<string>([
      ...(liveDeliveryQc?.checkedRunIds ?? []),
      ...(liveDeliveryQc?.runHistory?.map(h => h.runId) ?? []),
      ...(liveDeliveryQc?.currentRunId ? [liveDeliveryQc.currentRunId] : []),
    ]);
    const scopedProductionIndex = activeCont
      ? {
          proposals: {
            items: envelope.productionIndex.proposals.items.filter(item => item.id === activeCont.proposalId),
            nextCursor: null,
          },
          runs: {
            items: envelope.productionIndex.runs.items.filter(item =>
              item.id === activeCont.triggerRunId
              || (contRow?.delivery_run_id !== null && item.id === contRow?.delivery_run_id)
              || qcRunIds.has(item.id)),
            nextCursor: null,
          },
        }
      : envelope.productionIndex;
    const currentRequestLocalRuns = !activeCont && this.localRenderRunIdsInTurn.length > 0
      ? inspectRequestLocalRenderStatuses(this.options.db, {
          ownerId: request.owner_id,
          conversationId: this.conversationId,
          requestId: request.id,
        }, this.localRenderRunIdsInTurn)
      : [];
    const context = {
      conversationId: this.conversationId,
      requestId: request.id,
      actionSourceMessageId: this.holder.current.actionSourceMessageId,
      reviewConfirmation: message.review_confirmation_json ? JSON.parse(message.review_confirmation_json) as ReviewConfirmation : null,
      target,
      editingWorkId,
      reviewContext,
      feedback,
      // G4-2：本条消息带入的作品库选材（来源定稿视频与准确素材/工程文件）；
      // 物化后的会话内修订已在 references.artifacts 与 artifacts 清单里，可直接 read_artifact。
      librarySelections: activeCont ? [] : (message.library_selections_json ? JSON.parse(message.library_selections_json) as LibrarySelection[] : []),
      // §11.7 来源7：当前明确作品已准备的选材输入位置（inputs/library/ 下，原字节），
      // 由持久行重新解析，不靠客户端临时 state；未准备或只读回退时为空。
      libraryInputs: activeCont ? [] : envelope.inputs.filter(input => input.work === editingWorkId).map(({ source_key, path }) => ({ source_key, path })),
      referencedProposals: activeCont ? referencedProposals.filter(item => item.id === activeCont.proposalId) : referencedProposals,
      works: scopedWorks,
      referencedWorkIds: activeCont ? [activeCont.workId] : referencedWorkIds,
      materialBatches: activeCont ? [] : envelope.batches,
      // 当前实际可用（已启用且凭据齐全）的素材来源与各自支持的类型；未启用的来源不出现在能力里。
      materialServices: activeCont ? [] : envelope.services,
      mediaModels: activeCont ? [] : (this.options.mediaModels?.() ?? []),
      productionAvailable: this.options.productionAvailable ?? false,
      productionIndex: scopedProductionIndex,
      lockedArtifactIds: envelope.locks,
      artifacts: scopedArtifacts,
      proposalsPreparedThisRequest: envelope.prepared,
      deliveryClosed: request.delivery_closed === 1,
      ...(!activeCont ? { turnAuthorization: envelope.turnAuthorization.guidance } : {}),
      ...(currentRequestLocalRuns.length > 0 ? { currentRequestLocalRuns } : {}),
      ...(activeCont
        ? {
            activeContinuation: {
              ...activeCont,
              ...(liveDeliveryQc ? { deliveryQc: liveDeliveryQc } : {}),
              ...(qcConstraints ? { qcConstraints } : {}),
              ...(allowedAssets ? { allowedAssets } : {}),
            },
          }
        : {}),
      ...(activeContinuations.length > 0 ? { activeContinuations } : {}),
      ...(directorContext ? { directorContext } : {}),
    };
    const activeShortcut = this.activeShortcut
      && !activeCont
      && this.activeShortcut.requestId === request.id
      && this.activeShortcut.messageId === this.holder.current.actionSourceMessageId
      ? this.activeShortcut
      : null;
    const shortcutNotice = activeShortcut
      ? `\n[frame-turn-guidance]\n${activeShortcut.hint}`
      : "";
    const turnAuthGuidance = !activeCont ? envelope.turnAuthorization.guidance : null;
    const turnAuthNotice = turnAuthGuidance?.reason
      ? `\n[frame-turn-authorization] stopPoint=${turnAuthGuidance.stopPoint}：${turnAuthGuidance.reason}`
      : "";
    const contRequestedDurationSeconds = activeCont
      ? (activeCont.delegation.requestedDurationSeconds ?? activeCont.delegation.targetDurationSeconds ?? null)
      : null;
    const contDurationNotice = contRequestedDurationSeconds !== null && contRequestedDurationSeconds > 120
      ? `\n[frame-duration-boundary] 原委托明确目标总长 ${contRequestedDurationSeconds} 秒，超出单次本地渲染 120 秒硬上限；严禁虚称单次渲染可超过 120 秒，请如实披露硬边界并分段产出或待用户确认缩短至 ≤120 秒。`
      : "";
    const localRunNotice = currentRequestLocalRuns.length > 0
      ? "\n本请求已受理的本地渲染实时状态见 currentRequestLocalRuns；回复时请严格依据该实时状态与真实产物，未终结时仅陈述不含时态的已提交事实并引导查看工作台实时状态卡，不得凭旧 queued 回执催等或误称成功。"
      : "";
    return `[frame-current-state]${JSON.stringify(context)}\n这是本请求的当前业务状态，历史状态记录不代表当前事实；业务工具仍以数据库校验为准，模型输出不是制作授权。${turnAuthNotice}${contDurationNotice}${shortcutNotice}${localRunNotice}`;
  }

  private async runTurn(request: RequestRow, epoch: number, claimedAt: string, claimPerfNow = performance.now()): Promise<void> {
    const conversation = getConversation(this.options.db, request.owner_id, this.conversationId)!;
    this.current = { requestId: request.id, epoch, abortReason: null };
    this.assistantEnd = null; this.contextSequence = 0; this.compactionFailed = false; this.streamedText = false;
    this.streamedToolCallOrDraft = false;
    this.stepStreamedText = false; this.stepToolCalls = 0;
    this.lastAssistantToolCallCount = 0; this.lastAssistantToolCallNames = []; this.lastAssistantToolCallIds = new Set();
    this.priorCompositeToolInTurn = false; this.completedRenderIncompatibleCallIds.clear(); this.localRenderRunIdsInTurn.length = 0; this.priorWriteToolFailedInTurn = false;
    this.activeShortcut = null; this.activeTextCreation = null; this.activeOrderedCut = null;
    this.subtitleFastFinish = null; this.renderFastFinish = null; this.textDeliveryFastFinish = null;
    this.orderedCutPlanFastFinish = null; this.orderedCutExecuteFastFinish = null;
    this.downloadProgressStates.clear();
    this.progressSequence = 0; this.progressSteps = []; this.replaceDelta = true;
    this.lastNativeBoundary = null;
    const timing = this.nativeTiming = new NativeTurnTiming(
      claimPerfNow,
      this.options.clock,
      (rawError, responseStatus) => classifyProviderFailure(rawError, responseStatus)?.category ?? null,
    );
    let outcome: "completed" | "stopped" | "failed" = "completed";
    let assistantText = "";
    let abortReason: AbortReason = null;
    // 仅接收本应用在解析冻结配置时明确构造的错误说明；供应商未知正文仍走通用失败出口。
    let failureNotice: string | null = null;
    let turnElapsedMs: number | null = null;
    let finalRawError: string | undefined;
    let finalStopReason: string | undefined;
    let finalRouteModelId: string | null = null;
    const routeSwitches: FailoverSwitchRecord[] = [];
    const attemptedDomains = new Set<string>();
    const attemptedRevisionIds = new Set<string>();
    try {
      this.reportProgress("thinking", "准备请求");
      this.draftStream = new ArtifactDraftStream(request.id, draft => {
        this.streamedToolCallOrDraft = true;
        this.options.hub.emitDraft(this.conversationId, draft);
      });
      const pendingContinuation = getContinuationForRequest(this.options.db, request.id);
      const startedContinuation = pendingContinuation
        ? this.options.db.transaction(() => startContinuationTurn(this.options.db, claimedAt, request.id))()
        : null;
      if (pendingContinuation && !startedContinuation) {
        outcome = "stopped";
        return;
      }
      // 领取后再次核对明确继续绑定的审阅来源，防止排队期间换稿或改版后仍继续执行旧版。
      let initialMessageForShortcut: ReturnType<typeof getMessageRow> | undefined;
      if (!startedContinuation) {
        const initialMessage = getMessageRow(this.options.db, request.owner_id, request.message_id);
        initialMessageForShortcut = initialMessage;
        try {
          verifyMessageContinueBindings(this.options.db, {
            ownerId: request.owner_id,
            conversationId: this.conversationId,
          }, initialMessage);
        } catch (error) {
          if (error instanceof AgentError && (error.code === "STALE_REVISION" || error.code === "NOT_FOUND")) {
            outcome = "stopped";
            failureNotice = "排队期间该审阅项已更新或认可版本已变化，已停止按旧版继续；请刷新工作台查看最新版本后再决定是否继续。";
            return;
          }
          throw error;
        }
      }
      this.holder.current = {
        actorId: request.owner_id,
        conversationId: this.conversationId,
        requestId: request.id,
        executionEpoch: epoch,
        target: request.target_json ? (JSON.parse(request.target_json) as Target) : null,
        actionSourceMessageId: request.message_id,
        waitForLocalRenderRunChange: options => this.waitForLocalRenderRunChange(request.id, epoch, options),
        ...(startedContinuation ? {
          activatedWorkId: startedContinuation.work_id,
          continuation: toActiveContinuationContext(startedContinuation),
        } : {}),
      };
      this.pendingSteerSources.length = 0;

      // 原生同源受控接续：当本轮真实委托明确含同步字幕且触发运行成功产出唯一配音修订时，
      // 直接调用既有本地字幕服务生成待认可草稿，不扩大 Pi 工具集、不外发 ASR 原词、不伪造确认。
      const speechSubtitleHandoff = startedContinuation
        ? resolveContinuationSpeechSubtitleTarget(this.options.db, startedContinuation)
        : null;
      if (startedContinuation && speechSubtitleHandoff && speechSubtitleHandoff.kind !== "already_approved") {
        const beforeNative = this.freshRequest(request.id);
        if (!beforeNative || beforeNative.state !== "running" || beforeNative.execution_epoch !== epoch || beforeNative.stop_requested) {
          outcome = "stopped";
          return;
        }
        if (speechSubtitleHandoff.kind === "existing_unapproved_draft") {
          const existingReceipt: SubtitleReceipt = {
            artifact: {
              artifactId: speechSubtitleHandoff.subtitle.artifactId,
              revisionId: speechSubtitleHandoff.subtitle.revisionId,
            },
            revisionNumber: speechSubtitleHandoff.subtitle.revisionNumber,
            workId: speechSubtitleHandoff.workId,
          };
          const liveStatus = inspectSubtitleDeliveryStatus(
            this.options.db,
            { ownerId: request.owner_id, conversationId: this.conversationId },
            existingReceipt,
          );
          const memoryNotice = this.syncSubtitleMemoryWithVisibility(request.owner_id, speechSubtitleHandoff.workId, liveStatus);
          if (memoryNotice) failureNotice = memoryNotice;
          assistantText = formatSubtitleDeliveryReply(liveStatus, { mode: "continuation", existingDraft: true });
          outcome = "completed";
          return;
        }
        if (!this.options.blobs) {
          outcome = "failed";
          failureNotice = "配音已完成，但本地字幕素材存储未装配，无法自动生成同步字幕；已保留本次配音。";
          return;
        }
        const work = requireWork(this.options.db, request.owner_id, this.conversationId, speechSubtitleHandoff.workId);
        const controller = new AbortController();
        this.nativeContinuationAbort = controller;
        const turnMs = this.options.limits?.turnMs;
        const timer = turnMs !== undefined ? setTimeout(() => {
          if (this.current?.requestId === request.id && this.current.abortReason === null) {
            this.endEarly("timeout");
          }
        }, turnMs) : undefined;
        const startedAt = performance.now();
        try {
          this.reportProgress("tool_running", "识别音轨并生成字幕", speechSubtitleHandoff.workId);
          const check = () => {
            const liveReq = this.freshRequest(request.id);
            if (!liveReq || liveReq.state !== "running" || liveReq.execution_epoch !== epoch || liveReq.stop_requested || liveReq.delivery_closed) {
              throw new AgentError("REQUEST_NOT_RUNNING", "自动接续请求已结束或被停止。");
            }
            requireLiveContinuation(this.options.db, request.id);
          };
          const receipt = await createSubtitle(
            this.options.db,
            this.options.blobs,
            this.options.clock,
            request.owner_id,
            work.id,
            {
              commandId: speechSubtitleHandoff.commandId,
              expectedRevision: work.revision,
              source: speechSubtitleHandoff.source,
              stylePreset: speechSubtitleHandoff.stylePreset,
            },
            { id: request.id, check },
            controller.signal,
          );
          this.reportProgress("tool_completed", "识别音轨并生成字幕", speechSubtitleHandoff.workId);
          const afterNative = this.freshRequest(request.id);
          if (!afterNative || afterNative.state !== "running" || afterNative.execution_epoch !== epoch || afterNative.stop_requested) {
            outcome = "stopped";
            return;
          }
          const liveStatus = inspectSubtitleDeliveryStatus(
            this.options.db,
            { ownerId: request.owner_id, conversationId: this.conversationId },
            receipt,
          );
          const memoryNotice = this.syncSubtitleMemoryWithVisibility(request.owner_id, speechSubtitleHandoff.workId, liveStatus);
          if (memoryNotice) failureNotice = memoryNotice;
          assistantText = formatSubtitleDeliveryReply(liveStatus, { mode: "continuation", existingDraft: false });
          outcome = "completed";
          return;
        } catch (error) {
          abortReason = this.current?.requestId === request.id ? this.current.abortReason : null;
          const after = this.freshRequest(request.id);
          if (after?.stop_requested || abortReason === "stopped_pending" || controller.signal.aborted) {
            outcome = abortReason === "timeout" ? "failed" : "stopped";
            if (abortReason === "timeout") {
              failureNotice = "配音已完成，但本地生成同步字幕超过时间上限；已保留本次配音，请稍后在工作台重新生成字幕。";
            }
            return;
          }
          outcome = "failed";
          failureNotice = error instanceof AgentError
            ? `配音已完成，但自动生成同步字幕未完成：${error.message}已保留本次配音，请稍后在工作台重新生成字幕。`
            : "配音已完成，但自动生成同步字幕未完成；已保留本次配音，请稍后重试。";
          return;
        } finally {
          clearTimeout(timer);
          if (this.nativeContinuationAbort === controller) this.nativeContinuationAbort = null;
          turnElapsedMs = Math.round(performance.now() - startedAt);
        }
      }

      // §11.7 来源7：动作来源消息明确指向作品时，回合开始即补齐该作品的选材输入
      // （覆盖“先发送选材、之后回合才明确作品”）；无明确指向的只读回退不写入任何作品。
      // 准备失败如实告警并继续：上下文只披露实际已准备的输入，需要工作区的操作会在自身边界失败。
      if (this.options.prepareLibraryInputs) {
        const message = this.options.db.prepare("SELECT target_json, feedback_json, review_context_json FROM messages WHERE id=?")
          .get(request.message_id) as { target_json: string | null; feedback_json: string | null; review_context_json: string | null } | undefined;
        const workId = message ? this.explicitWorkId(request, message, request.message_id) : null;
        if (workId) {
          try {
            await this.options.prepareLibraryInputs(request.owner_id, this.conversationId, workId);
          } catch (error) {
            process.emitWarning(`agent turn ${request.id} 作品库输入准备失败（work ${workId}）: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }

      // 领取后按请求冻结绑定解析模型与推理档位；绑定缺失或版本不存在都如实失败，不猜默认、不暗换当前配置。
      const binding = request.model_binding_json ? JSON.parse(request.model_binding_json) as ModelBinding : null;
      if (!binding) throw new Error("请求缺少冻结的模型绑定，不能执行；请重新发送消息。");
      const requestFailoverPlan = readRequestFailoverPlan(this.options.db, request.id);
      let activeBinding: ModelBinding = binding;
      let selection = await this.options.host.modelForBinding(activeBinding);
      let activeModelDiag: TurnModelDiagnostic = {
        providerId: activeBinding.providerId,
        connectionId: activeBinding.connectionId,
        modelId: activeBinding.modelId,
        api: selection.model.api,
        thinkingLevel: selection.thinkingLevel,
      };
      finalRouteModelId = activeBinding.modelId;
      let activeDomain = resolveFrozenBindingDomain(this.options.db, activeBinding);
      if (activeDomain) attemptedDomains.add(activeDomain);
      attemptedRevisionIds.add(activeBinding.configurationRevisionId);
      timing.setModel(activeModelDiag);
      let recovery: string | undefined;
      if (conversation.pi_needs_recovery) {
        if (!conversation.pi_checkpoint_json) throw new Error("中断会话缺少安全续接位置，请新建会话；已有产物仍可读取。");
        // 归属核对：保存检查点的回合必须已终结（崩溃回合已被恢复流程标记 failed），
        // 且属于本会话；不匹配就不续接，原始记录保留。
        const saved = JSON.parse(conversation.pi_checkpoint_json) as { requestId?: unknown; conversationId?: unknown; sessionSeq?: unknown; executionEpoch?: unknown; queueSeq?: unknown };
        const owner = typeof saved.requestId === "string"
          ? this.options.db.prepare("SELECT conversation_id, state, execution_epoch, queue_seq FROM requests WHERE id = ?").get(saved.requestId) as { conversation_id: string; state: string; execution_epoch: number; queue_seq: number } | undefined
          : undefined;
        if (saved.conversationId !== this.conversationId || typeof saved.requestId !== "string"
          || !owner || owner.conversation_id !== this.conversationId || owner.state === "queued" || owner.state === "running"
          || saved.sessionSeq !== conversation.pi_session_id || saved.queueSeq !== owner.queue_seq || saved.executionEpoch !== owner.execution_epoch) {
          throw new Error("Pi 安全续接位置与中断回合不匹配；原始记录保留，请新建会话继续。");
        }
        recovery = conversation.pi_checkpoint_json;
      }
      const session = await this.ensureSession(conversation.pi_session_id, recovery, selection);
      const hasShortcutTrigger = Boolean(
        initialMessageForShortcut
        && (
          (initialMessageForShortcut.uploads_json !== null && initialMessageForShortcut.uploads_json !== "[]")
          || projectBoundContinueContext(initialMessageForShortcut) !== null
        ),
      );
      const shortcut = !startedContinuation
        && hasShortcutTrigger
        && request.skill_id === null
        && this.pendingSteerSources.length === 0
        && this.steering.size === 0
        ? resolveSubtitleShortcut(this.options.db, request.id, request.message_id)
        : null;
      const hasTextCreationTrigger = Boolean(
        initialMessageForShortcut && isTextCreationCandidateMessage(initialMessageForShortcut),
      );
      const textCreation = !startedContinuation
        && !shortcut
        && hasTextCreationTrigger
        && request.skill_id === null
        && this.pendingSteerSources.length === 0
        && this.steering.size === 0
        ? resolveTextCreationDomain(this.options.db, request.id, request.message_id)
        : null;
      const orderedCut = !startedContinuation
        && !shortcut
        && !textCreation
        && Boolean(this.options.orderedCutToolsFactory)
        && request.skill_id === null
        && this.pendingSteerSources.length === 0
        && this.steering.size === 0
        ? resolveOrderedCutDomain(this.options.db, request.id, request.message_id, initialMessageForShortcut)
        : null;
      this.applyTurnToolPolicy(session, Boolean(startedContinuation), shortcut, isDeliveryQcContinuation(startedContinuation), textCreation, orderedCut);
      const before = this.freshRequest(request.id);
      if (!before || before.state !== "running" || before.execution_epoch !== epoch || before.stop_requested) {
        outcome = "stopped";
      } else {
        // 正常对话交给 Pi 与各 I/O 自身的超时；不因工具等待超过两分钟取消整轮。
        // 显式注入的期限只供有意设置了回合预算的调用方使用。
        const turnMs = this.options.limits?.turnMs;
        const timer = turnMs !== undefined ? setTimeout(() => {
          if (this.current?.requestId === request.id && this.current.abortReason === null) {
            this.endEarly("timeout");
          }
        }, turnMs) : undefined;
        let thrownErrorMessage: string | undefined;
        let preOutputRetryTimedOut = false;
        let preOutputRetryError: string | undefined;
        try {
          const skill = before.skill_id ? (await this.options.host.listSkills()).find(item => item.id === before.skill_id) : null;
          if (before.skill_id && !skill) throw new Error("指定 Skill 已不可用");
          const ready = this.freshRequest(request.id);
          if (!ready || ready.state !== "running" || ready.execution_epoch !== epoch || ready.stop_requested) {
            outcome = "stopped";
          } else if (!this.current?.abortReason) {
            const message = this.options.db.prepare("SELECT uploads_json FROM messages WHERE id=?").get(ready.message_id) as { uploads_json: string | null };
            const uploads: UploadAttachment[] = message.uploads_json ? JSON.parse(message.uploads_json) : [];
            const prompt = uploads.length ? `${ready.text}\n[本条消息附带的创作者素材] ${JSON.stringify(uploads)}` : ready.text;
            if (uploads.length && !this.options.blobs) throw new Error("上传素材存储未装配。");
            const images = uploads.length ? await imagesForUploads(this.options.blobs!, ready.owner_id, uploads) : [];
            if (this.current?.abortReason) throw new AgentError("REQUEST_NOT_RUNNING", "该请求已停止。");
            const leafBeforePrompt = session.sessionManager.getLeafId();
            const promptText = skill ? `/skill:${skill.name} ${prompt}` : prompt;
            const promptOptions = images.length ? { images } : undefined;
            const retryPolicy = this.options.transientRetry ?? DEFAULT_TRANSIENT_RETRY;
            const hasSessionQueuedSteer = () =>
              (session.pendingMessageCount ?? 0) > 0
              || (typeof session.agent?.hasQueuedMessages === "function" && session.agent.hasQueuedMessages());
            const isFailoverGuardClear = () =>
              !this.currentAbortReason()
              && !this.freshRequest(request.id)?.stop_requested
              && this.pendingSteerSources.length === 0
              && this.steering.size === 0
              && !hasSessionQueuedSteer()
              && this.holder.current?.actionSourceMessageId === request.message_id;
            const isTurnAbortingOrStopped = () =>
              Boolean(this.currentAbortReason()) || Boolean(this.freshRequest(request.id)?.stop_requested);
            // session.navigateTree 内部调用 _restoreToolsFromTranscript() 会将未在 system 提及的 customTools 重新激活；
            // 回卷后复用既有 applyTurnToolPolicy 重申当前真实策略，尊重停止状态与 steer 已恢复的普通工具集。
            // 仅同轮步骤回卷（保留本轮已读 toolResult）时允许按分支存活结果保留 ordered_cut_plan 已看帧证据。
            const reapplyTurnToolPolicyAfterRewind = (preserveMidTurnEvidence: boolean) => {
              if (isTurnAbortingOrStopped()) {
                this.clearOrderedCutPlanState();
                return;
              }
              const steerActiveOrApplied = this.pendingSteerSources.length > 0
                || this.steering.size > 0
                || hasSessionQueuedSteer()
                || this.holder.current?.actionSourceMessageId !== request.message_id;
              this.applyTurnToolPolicy(
                session,
                Boolean(startedContinuation),
                steerActiveOrApplied ? null : this.activeShortcut,
                isDeliveryQcContinuation(startedContinuation),
                steerActiveOrApplied ? null : this.activeTextCreation,
                steerActiveOrApplied ? null : this.activeOrderedCut,
                !steerActiveOrApplied && preserveMidTurnEvidence ? { leafBeforePrompt } : undefined,
              );
            };

            // 共用会话模型切换与严格回滚逻辑（冷却规避与同请求故障切换同源）：
            // - 一旦发起 applySessionModel（setModel 可能已生效后再抛错），只要最终未持久化成功，必须恢复原冻结模型；
            // - 若恢复原冻结模型失败且本回合未停止，严禁吞异常或继续按错误模型外发，标记会话失效并显式抛错走既有失败清理路径；
            // - 在 await modelForBinding/applySessionModel 之后、落库事务内完成最终有效性核验（防并发停用/换 Key）。
            const restoreFrozenSessionModel = async (reasonTag: string): Promise<void> => {
              try {
                await this.options.host.applySessionModel(session, selection);
              } catch (rollbackError) {
                this.pendingSessionInvalidate = true;
                process.emitWarning(
                  `agent turn ${request.id} 切换回滚原冻结线路失败 [${reasonTag}]: ${rollbackError instanceof Error ? rollbackError.name : "unknown"}`,
                );
                if (!isTurnAbortingOrStopped()) {
                  throw new AgentError(
                    "TEMPORARILY_UNAVAILABLE",
                    "文本模型自动切换未完成且未能恢复原冻结线路，已中止本回合以避免按错误模型发送；请重试。",
                  );
                }
              }
            };

            const trySwitchSessionRoute = async (
              candidate: ActiveTextRoute,
              meta: {
                kind: "cooldown_avoidance" | "provider_failover";
                reason: TextRouteCooldownReason;
                responseStatus: number | null;
              },
            ): Promise<"switched" | "skipped" | "aborted"> => {
              const switchStart = performance.now();
              let nextSelection: PiModelSelection;
              try {
                nextSelection = await this.options.host.modelForBinding(candidate.binding);
              } catch (error) {
                process.emitWarning(
                  `agent turn ${request.id} 备选模型解析失败，跳过该域: ${error instanceof Error ? error.name : "unknown"}`,
                );
                return "skipped";
              }
              if (!isFailoverGuardClear()) return "aborted";

              try {
                await this.options.host.applySessionModel(session, nextSelection);
              } catch (error) {
                process.emitWarning(
                  `agent turn ${request.id} 会话模型切换失败，正在回滚原冻结线路: ${error instanceof Error ? error.name : "unknown"}`,
                );
                await restoreFrozenSessionModel("apply_failed");
                return isTurnAbortingOrStopped() ? "aborted" : "skipped";
              }

              let guardClear: boolean;
              let switchEvent: FailoverSwitchRecord | null = null;
              let persisted = false;
              try {
                guardClear = isFailoverGuardClear();
                if (guardClear) {
                  const switchedAt = this.options.clock();
                  switchEvent = {
                    kind: meta.kind,
                    fromBinding: activeBinding,
                    toBinding: candidate.binding,
                    fromDomain: activeDomain,
                    toDomain: candidate.domainIdentity,
                    reason: meta.reason,
                    responseStatus: meta.responseStatus,
                    at: switchedAt,
                  };
                  persisted = recordRequestFailoverSwitch(this.options.db, switchedAt, {
                    requestId: request.id,
                    epoch,
                    ownerId: request.owner_id,
                    candidate,
                    nextBinding: candidate.binding,
                    event: switchEvent,
                  });
                }
              } catch (persistError) {
                this.pendingSessionInvalidate = true;
                await restoreFrozenSessionModel("persist_failed");
                throw persistError;
              }

              if (!guardClear) {
                await restoreFrozenSessionModel("guard_changed");
                return "aborted";
              }
              if (!persisted || !switchEvent) {
                await restoreFrozenSessionModel("persist_rejected");
                return isTurnAbortingOrStopped() ? "aborted" : "skipped";
              }

              const nextModelDiag: TurnModelDiagnostic = {
                providerId: candidate.binding.providerId,
                connectionId: candidate.binding.connectionId,
                modelId: candidate.binding.modelId,
                api: nextSelection.model.api,
                thinkingLevel: nextSelection.thinkingLevel,
              };
              timing.recordRouteSwitch({
                kind: meta.kind,
                reason: meta.reason,
                fromModel: activeModelDiag,
                toModel: nextModelDiag,
                responseStatus: meta.responseStatus,
                switchDurationMs: performance.now() - switchStart,
              });
              timing.setModel(nextModelDiag);
              activeBinding = candidate.binding;
              selection = nextSelection;
              activeModelDiag = nextModelDiag;
              activeDomain = candidate.domainIdentity;
              finalRouteModelId = candidate.binding.modelId;
              attemptedDomains.add(candidate.domainIdentity);
              attemptedRevisionIds.add(candidate.configurationRevisionId);
              routeSwitches.push(switchEvent);
              const safeLabel = formatSafeModelDisclosure(candidate.modelId);
              this.modelProgressLabel = null;
              if (meta.kind === "cooldown_avoidance") {
                this.reportModelProgress(`默认文本线路冷却中，已自动改用${safeLabel}`);
                process.emitWarning(`agent turn ${request.id} 冷却规避切换 [reason=${meta.reason}] -> ${safeLabel}`);
              } else {
                this.reportModelProgress(`原文本线路${describeCooldownReason(meta.reason)}，已自动切换到${safeLabel}`);
                process.emitWarning(`agent turn ${request.id} 跨供应商自动恢复 [reason=${meta.reason}] -> ${safeLabel}`);
              }
              return "switched";
            };

            // 执行前冷却规避：仅当默认线路处于本用户短期冷却、且复核当前 DB 范围与已装载 Pi 有效分支均无外发风险时，
            // 才在首次调用前自动改用原授权池中健康的异域线路（风险无法判断则不切、不盲发）。
            if (
              requestFailoverPlan?.selectionMode === "default"
              && requestFailoverPlan.failoverEligible
              && !startedContinuation
              && !shortcut
              && ready.skill_id === null
              && uploads.length === 0
              && activeDomain
              && isFailoverGuardClear()
            ) {
              let liveRoutes = listActiveTextRoutes(this.options.db);
              const activeRoute = liveRoutes.find(
                route => route.configurationRevisionId === activeBinding.configurationRevisionId
                  && route.domainIdentity === activeDomain,
              );
              const activeCooldown = activeRoute
                ? activeCooldownForRoute(this.options.db, request.owner_id, activeRoute, liveRoutes, this.options.clock())
                : null;
              if (activeCooldown !== null) {
                const dbRisk = assessDbConversationOutboundRisk(this.options.db, request.owner_id, this.conversationId);
                const piRisk = dbRisk === null ? assessLivePiBranchOutboundRisk(session) : dbRisk;
                if (piRisk === null) {
                  const avoidTriedDomains = new Set<string>(attemptedDomains);
                  for (;;) {
                    const candidate = selectNextFailoverCandidate(this.options.db, {
                      ownerId: request.owner_id,
                      conversationId: this.conversationId,
                      now: this.options.clock(),
                      authorizedRoutes: requestFailoverPlan.authorizedRoutes,
                      attemptedDomains: avoidTriedDomains,
                      liveRoutes,
                    });
                    if (!candidate) break;
                    const switchOutcome = await trySwitchSessionRoute(candidate, {
                      kind: "cooldown_avoidance",
                      reason: activeCooldown.reason,
                      responseStatus: null,
                    });
                    if (switchOutcome === "switched" || switchOutcome === "aborted") break;
                    avoidTriedDomains.add(candidate.domainIdentity);
                    liveRoutes = listActiveTextRoutes(this.options.db);
                  }
                }
              }
            }

            if (!isFailoverGuardClear()) {
              outcome = "stopped";
            } else {
              this.options.db.prepare("UPDATE conversations SET pi_checkpoint_json=?, pi_needs_recovery=0 WHERE id=?")
                .run(JSON.stringify({
                  leafId: leafBeforePrompt,
                  requestId: request.id, executionEpoch: epoch, conversationId: this.conversationId,
                  sessionSeq: conversation.pi_session_id, queueSeq: request.queue_seq,
                }), this.conversationId);
              const promptStarted = performance.now();
              timing.startPrompt(promptStarted);
              try {
                let useContinuation = false;
                let stepRetryCount = 0;
                let lastStepToolCount = 0;
                // 跨步恢复上限仅约束连续无实质进展期间，避免长任务在多次真实进展后提前耗尽恢复机会。
                let stalledRecoveries = 0;
                let lastRecoveryProgressSeq = 0;
                const maxStalledRecoveries = retryPolicy.maxRetries + 3;
                for (;;) {
                  thrownErrorMessage = undefined;
                  let thrownError: unknown = null;
                  this.stepStreamedText = false;
                  this.stepToolCalls = 0;
                  try {
                    if (useContinuation) {
                      await session.agent.continue();
                    } else if (startedContinuation) {
                      // 主动接续以 custom_message 触发 Pi 回合，绝不在原生会话树里伪造 user 发言。
                      await session.sendCustomMessage(
                        {
                          customType: "frame_continuation",
                          content: promptText,
                          display: false,
                          details: {
                            continuationId: startedContinuation.id,
                            workId: startedContinuation.work_id,
                            triggerRunId: startedContinuation.run_id,
                            proposalId: startedContinuation.proposal_id,
                          },
                        },
                        { triggerTurn: true },
                      );
                    } else {
                      await session.prompt(promptText, promptOptions);
                    }
                  } catch (error) {
                    thrownError = error;
                    thrownErrorMessage = error instanceof Error ? error.message : undefined;
                    const abortedNow = (this.current?.requestId === request.id && this.current.abortReason !== null)
                      || Boolean(this.freshRequest(request.id)?.stop_requested);
                    timing.closeOpenUpstreamOnThrow(thrownErrorMessage, abortedNow);
                  }
                  const currentToolCount = this.toolCallCounts.get(request.id) ?? 0;
                  if (currentToolCount > lastStepToolCount) {
                    lastStepToolCount = currentToolCount;
                    stepRetryCount = 0;
                  }
                  const currentRecoveryProgressSeq = this.toolRetryGuards.get(request.id)?.recoveryProgressSeq ?? 0;
                  if (currentRecoveryProgressSeq > lastRecoveryProgressSeq) {
                    lastRecoveryProgressSeq = currentRecoveryProgressSeq;
                    stalledRecoveries = 0;
                  }
                  const end = this.assistantEnd as { text: string; stopReason: string; errorMessage?: string; durationMs?: number } | null;
                  const selfAborted = this.current?.requestId === request.id && this.current.abortReason !== null;
                  const stopRequested = Boolean(this.freshRequest(request.id)?.stop_requested);
                  const noPendingSteer = this.pendingSteerSources.length === 0
                    && this.steering.size === 0
                    && this.holder.current?.actionSourceMessageId === request.message_id;
                  const hadSideEffects = currentToolCount > 0
                    || this.streamedText
                    || Boolean(end?.text.trim())
                    || !noPendingSteer;
                  const hasFailoverSideEffects = hadSideEffects
                    || this.lastAssistantToolCallCount > 0
                    || this.streamedToolCallOrDraft
                    || hasSessionQueuedSteer();
                  const stepHadNoOutput = this.stepToolCalls === 0 && !this.stepStreamedText;
                  const rawError = end?.stopReason === "error" ? end.errorMessage : thrownErrorMessage;
                  const responseStatus = timing.lastResponseStatus;
                  const classifiedFailure = !selfAborted && !stopRequested
                    ? classifyProviderFailure(rawError, responseStatus)
                    : null;
                  const failureCategory = classifiedFailure?.category;

                  // 成功完成本步时立即解除当前用户/真实域/有效版本的冷却（恢复可用）。
                  if (!selfAborted && !stopRequested && thrownError === null && end && end.stopReason !== "error") {
                    if (activeDomain) {
                      clearRouteCooldownOnSuccess(this.options.db, {
                        ownerId: request.owner_id,
                        domainIdentity: activeDomain,
                        configurationRevisionId: activeBinding.configurationRevisionId,
                      });
                    }
                    break;
                  }

                  const cooldownReason: TextRouteCooldownReason | null = classifiedFailure?.balanceExhausted
                    ? "balance_exhausted"
                    : failureCategory === "quota_exceeded"
                      ? "quota_exceeded"
                      : failureCategory === "rate_limited"
                        ? "rate_limited"
                        : failureCategory === "upstream_unavailable"
                          ? "upstream_unavailable"
                          : null;

                  let liveRoutesForFailure: ActiveTextRoute[] | undefined;
                  // 明确 429 / 配额 / 402 余额不足立即记录短期冷却（不覆盖已换 Key 的新版本）。
                  if (
                    activeDomain
                    && (cooldownReason === "balance_exhausted"
                      || cooldownReason === "quota_exceeded"
                      || cooldownReason === "rate_limited")
                  ) {
                    liveRoutesForFailure = listActiveTextRoutes(this.options.db);
                    recordRouteCooldown(this.options.db, {
                      ownerId: request.owner_id,
                      now: this.options.clock(),
                      domainIdentity: activeDomain,
                      configurationRevisionId: activeBinding.configurationRevisionId,
                      reason: cooldownReason,
                      activeRoutes: liveRoutesForFailure,
                    });
                  }

                  const isRecoverableCategory = failureCategory === "upstream_unavailable"
                    || failureCategory === "rate_limited"
                    || failureCategory === "network_interrupted"
                    || failureCategory === "malformed_tool_call";
                  const maxStepRetries = failureCategory === "malformed_tool_call"
                    ? Math.min(2, retryPolicy.maxRetries)
                    : retryPolicy.maxRetries;

                  // 明确 429 / 配额 / 402 余额不足优先立即跨已启用异域恢复（不等三次）；
                  // 5xx 在同供应商瞬态重试耗尽且仍零输出零副作用时再尝试异域备选。
                  const isImmediateFailover = cooldownReason === "balance_exhausted"
                    || cooldownReason === "quota_exceeded"
                    || cooldownReason === "rate_limited";
                  const isExhausted5xxFailover = cooldownReason === "upstream_unavailable"
                    && stepRetryCount >= maxStepRetries;
                  const canConsiderFailover = Boolean(
                    (isImmediateFailover || isExhausted5xxFailover)
                    && !selfAborted
                    && !stopRequested
                    && !hasFailoverSideEffects
                    && !startedContinuation
                    && !shortcut
                    && ready.skill_id === null
                    && uploads.length === 0
                    && requestFailoverPlan?.selectionMode === "default"
                    && requestFailoverPlan.failoverEligible
                    && this.freshRequest(request.id)?.delivery_closed === 0,
                  );

                  if (canConsiderFailover && cooldownReason) {
                    if (isExhausted5xxFailover && activeDomain) {
                      liveRoutesForFailure ??= listActiveTextRoutes(this.options.db);
                      recordRouteCooldown(this.options.db, {
                        ownerId: request.owner_id,
                        now: this.options.clock(),
                        domainIdentity: activeDomain,
                        configurationRevisionId: activeBinding.configurationRevisionId,
                        reason: "upstream_unavailable",
                        activeRoutes: liveRoutesForFailure,
                      });
                    }
                    const dbRisk = assessDbConversationOutboundRisk(this.options.db, request.owner_id, this.conversationId);
                    const piRisk = dbRisk === null ? assessLivePiBranchOutboundRisk(session) : dbRisk;
                    if (piRisk === null) {
                      liveRoutesForFailure ??= listActiveTextRoutes(this.options.db);
                      let switched = false;
                      let rewoundForFailover = false;
                      for (;;) {
                        const nextCandidate = selectNextFailoverCandidate(this.options.db, {
                          ownerId: request.owner_id,
                          conversationId: this.conversationId,
                          now: this.options.clock(),
                          authorizedRoutes: requestFailoverPlan!.authorizedRoutes,
                          attemptedDomains,
                          liveRoutes: liveRoutesForFailure,
                        });
                        if (!nextCandidate) break;

                        if (!rewoundForFailover) {
                          const rewound = await rewindPreOutputAttempt(session, leafBeforePrompt);
                          this.options.hub.clearDeltas(this.conversationId, request.id);
                          this.deltaSequences.delete(request.id);
                          if (this.currentAbortReason() === "timeout") {
                            preOutputRetryTimedOut = true;
                            preOutputRetryError = rawError;
                            break;
                          }
                          if (!rewound) break;
                          reapplyTurnToolPolicyAfterRewind(false);
                          rewoundForFailover = true;
                        }
                        if (!isFailoverGuardClear()) break;

                        const switchOutcome = await trySwitchSessionRoute(nextCandidate, {
                          kind: "provider_failover",
                          reason: cooldownReason,
                          responseStatus,
                        });
                        if (switchOutcome === "aborted") break;
                        if (switchOutcome === "skipped") {
                          attemptedDomains.add(nextCandidate.domainIdentity);
                          liveRoutesForFailure = listActiveTextRoutes(this.options.db);
                          continue;
                        }

                        this.assistantEnd = null;
                        this.streamedText = false;
                        this.streamedToolCallOrDraft = false;
                        this.stepStreamedText = false;
                        this.lastAssistantToolCallCount = 0;
                        this.lastAssistantToolCallNames = [];
                        this.lastAssistantToolCallIds = new Set();
                        this.replaceDelta = true;
                        stepRetryCount = 0;
                        useContinuation = false;
                        switched = true;
                        break;
                      }
                      if (preOutputRetryTimedOut) break;
                      if (switched) continue;
                    }
                  }

                  const canRetryPreOutput = !hadSideEffects && isRecoverableCategory;
                  const canContinueMidTurn = hadSideEffects
                    && noPendingSteer
                    && stepHadNoOutput
                    && isRecoverableCategory
                    && (
                      failureCategory === "malformed_tool_call"
                      || failureCategory === "network_interrupted"
                      || ((failureCategory === "upstream_unavailable" || failureCategory === "rate_limited")
                        && this.freshRequest(request.id)?.delivery_closed === 0)
                    );
                  if (canRetryPreOutput || canContinueMidTurn) {
                    const rewound = canRetryPreOutput
                      ? await rewindPreOutputAttempt(session, leafBeforePrompt)
                      : await rewindTrailingFailedStep(session, leafBeforePrompt);
                    if (canRetryPreOutput) {
                      this.options.hub.clearDeltas(this.conversationId, request.id);
                      this.deltaSequences.delete(request.id);
                    }
                    if (this.currentAbortReason() === "timeout") {
                      preOutputRetryTimedOut = true;
                      preOutputRetryError = rawError;
                      break;
                    }
                    if (rewound) reapplyTurnToolPolicyAfterRewind(canContinueMidTurn && !canRetryPreOutput);
                    if (rewound && stepRetryCount < maxStepRetries && stalledRecoveries < maxStalledRecoveries) {
                      const baseDelayMs = retryPolicy.delaysMs[Math.min(stepRetryCount, retryPolicy.delaysMs.length - 1)] ?? 2000;
                      const delayMs = failureCategory === "malformed_tool_call" ? Math.min(baseDelayMs, 800) : baseDelayMs;
                      stepRetryCount += 1;
                      stalledRecoveries += 1;
                      const waitSec = Math.max(1, Math.round(delayMs / 1000));
                      const reasonLabel = failureCategory === "malformed_tool_call"
                        ? "模型工具调用格式异常"
                        : failureCategory === "network_interrupted"
                          ? "文本模型连接中途断开"
                          : failureCategory === "rate_limited"
                            ? "文本模型触发限流"
                            : "文本模型上游繁忙";
                      const actionLabel = canContinueMidTurn ? "自动继续" : "自动重试";
                      this.modelProgressLabel = null;
                      this.reportModelProgress(
                        delayMs >= 1000
                          ? `${reasonLabel}，${waitSec} 秒后${actionLabel}（第 ${stepRetryCount}/${maxStepRetries} 次）`
                          : `${reasonLabel}，正在${actionLabel}（第 ${stepRetryCount}/${maxStepRetries} 次）`,
                      );
                      process.emitWarning(`agent turn ${request.id} ${canContinueMidTurn ? "步骤" : "上游"}瞬时异常 [category=${failureCategory}]，${delayMs}ms 后${actionLabel} (${stepRetryCount}/${maxStepRetries})`);
                      const pendingRetry = timing.beginRetry({
                        kind: canContinueMidTurn ? "mid_turn_continue" : "pre_output_retry",
                        attempt: stepRetryCount,
                        maxAttempts: maxStepRetries,
                        failureCategory: failureCategory!,
                        plannedDelayMs: delayMs,
                      });
                      const waited = await this.sleepRetry(delayMs);
                      const abortedAfterWait = !waited || Boolean(this.currentAbortReason()) || Boolean(this.freshRequest(request.id)?.stop_requested);
                      timing.endRetry(pendingRetry, !abortedAfterWait);
                      if (abortedAfterWait) {
                        if (this.currentAbortReason() === "timeout") {
                          preOutputRetryTimedOut = true;
                          preOutputRetryError = rawError;
                        }
                        break;
                      }
                      if (canContinueMidTurn) {
                        const priorText = end?.text ?? "";
                        this.assistantEnd = priorText ? { text: priorText, stopReason: "toolUse" } : null;
                        useContinuation = true;
                      } else {
                        this.assistantEnd = null;
                        this.streamedText = false;
                        useContinuation = false;
                      }
                      this.replaceDelta = true;
                      this.modelProgressLabel = null;
                      this.reportModelProgress(`正在${actionLabel}（第 ${stepRetryCount}/${maxStepRetries} 次）`);
                      continue;
                    }
                  }
                  if (thrownError !== null) throw thrownError;
                  break;
                }
              } finally {
                turnElapsedMs = Math.round(performance.now() - promptStarted);
              }
            }
          }
          // 答案以 message_end 事件为准：压缩会重建 Pi 会话消息数组，
          // 事后切片取不到正确窗口；最后一条 assistant 消息胜出。
          const end = this.assistantEnd as { text: string; stopReason: string; errorMessage?: string; durationMs?: number } | null;
          // 自身超限/停止引发的中止可能以 error stopReason 收尾，不算供应商失败；结局由下方 abortReason 归类。
          const selfAborted = this.current?.requestId === request.id && this.current.abortReason !== null;
          const fastFinish = this.subtitleFastFinish as { receipt: SubtitleReceipt; workId: string; toolCallId: string } | null;
          const renderFinish = this.renderFastFinish as { runId: string; workId: string; toolCallId: string; toolName: "render_project" | "compose_subtitled_audio" } | null;
          const textFinish = this.textDeliveryFastFinish as { receiptId: string; toolCallId: string } | null;
          const orderedPlanFinish = this.orderedCutPlanFastFinish as { planId: string; toolCallId: string } | null;
          const orderedExecFinish = this.orderedCutExecuteFastFinish as { planId: string; workId: string; runId: string; toolCallId: string } | null;
          const liveBeforeFastFinish = (fastFinish || renderFinish || textFinish || orderedPlanFinish || orderedExecFinish)
            ? this.freshRequest(request.id)
            : undefined;
          const canCommitDeterministicFinish = Boolean(
            this.options.db.open
            && !preOutputRetryTimedOut
            && !selfAborted
            && outcome === "completed"
            && liveBeforeFastFinish?.state === "running"
            && liveBeforeFastFinish.execution_epoch === epoch
            && !liveBeforeFastFinish.stop_requested
            && this.pendingSteerSources.length === 0
            && session.pendingMessageCount === 0
            && !session.agent.hasQueuedMessages(),
          );
          const verifiedTextStatus = canCommitDeterministicFinish && textFinish
            ? inspectTextDeliveryStatus(
                this.options.db,
                { ownerId: request.owner_id, conversationId: this.conversationId },
                request.id,
                textFinish.receiptId,
              )
            : null;
          const verifiedOrderedCutPlan = canCommitDeterministicFinish && orderedPlanFinish
            ? verifyPersistedOrderedCutPlanForFastFinish(
                this.options.db,
                { ownerId: request.owner_id, conversationId: this.conversationId },
                request.id,
                orderedPlanFinish.planId,
              )
            : null;
          const verifiedOrderedCutRun = canCommitDeterministicFinish && orderedExecFinish
            ? verifyOrderedCutRunForFastFinish(
                this.options.db,
                { ownerId: request.owner_id, conversationId: this.conversationId, requestId: request.id },
                orderedExecFinish.runId,
                orderedExecFinish.workId,
                orderedExecFinish.planId,
              )
            : null;
          if (canCommitDeterministicFinish && fastFinish) {
            // 收尾前重读数据库实时状态，捕获用户在收尾前刚保存 v2 或已认可等并发变化。
            const liveStatus = inspectSubtitleDeliveryStatus(
              this.options.db,
              { ownerId: request.owner_id, conversationId: this.conversationId },
              fastFinish.receipt,
            );
            const memoryNotice = this.syncSubtitleMemoryWithVisibility(request.owner_id, fastFinish.workId, liveStatus);
            if (memoryNotice) failureNotice = memoryNotice;
            assistantText = formatSubtitleDeliveryReply(liveStatus, { mode: "direct", includeReviewNotice: true });
            const piHistoryText = formatSubtitleDeliveryReply(liveStatus, { mode: "direct", includeReviewNotice: false });
            this.appendDeterministicAssistantHistory(session, selection, piHistoryText);
          } else if (canCommitDeterministicFinish && renderFinish) {
            // 收尾前重读数据库实时 run 状态与真实产物，绝不凭旧 queued 工具回执催等或误称成功。
            const liveRenderStatus = inspectRenderDeliveryStatus(
              this.options.db,
              { ownerId: request.owner_id, conversationId: this.conversationId },
              renderFinish.runId,
            );
            assistantText = liveRenderStatus
              ? formatRenderDeliveryReply(liveRenderStatus)
              : "已提交本地渲染任务；实时进度与成片结果请以当前作品工作台状态卡为准。";
            this.appendDeterministicAssistantHistory(session, selection, assistantText);
          } else if (verifiedTextStatus) {
            // 仅在数据库实证核验单一正式文字交付回执完整落库后确定性收尾。
            assistantText = formatTextDeliveryReply(verifiedTextStatus);
            this.appendDeterministicAssistantHistory(session, selection, assistantText);
          } else if (verifiedOrderedCutPlan) {
            // 严格按同一持久化顺序生成用户可见方案并停等确认，本轮 0 渲染。
            assistantText = formatOrderedCutPlanReply(verifiedOrderedCutPlan);
            this.appendDeterministicAssistantHistory(session, selection, assistantText);
          } else if (verifiedOrderedCutRun) {
            // 次轮确认后直剪：读取实时 run 状态，直接展示结果，不再二次索要确认。
            const liveOrderedStatus = inspectRenderDeliveryStatus(
              this.options.db,
              { ownerId: request.owner_id, conversationId: this.conversationId },
              verifiedOrderedCutRun.runId,
            );
            assistantText = formatOrderedCutDeliveryReply(verifiedOrderedCutRun.plan, liveOrderedStatus);
            this.appendDeterministicAssistantHistory(session, selection, assistantText);
          } else if (preOutputRetryTimedOut) {
            // 零输出瞬时上游失败后在回卷/退避窗口内触达超时：如实落 failed 并保留上游失败提示，不可误判 completed。
            outcome = "failed";
            finalRawError = preOutputRetryError;
            finalStopReason = "error";
            failureNotice = noticeFor("failed", null, preOutputRetryError, undefined, timing.lastResponseStatus);
          } else if (end) {
            assistantText = end.text;
            if (!selfAborted && (end.stopReason === "error" || end.stopReason === "length")) {
              outcome = "failed";
              finalRawError = end.errorMessage;
              finalStopReason = end.stopReason;
              // stopReason=error 可能来自模型、运行时或回调。只记录 SDK 固定文本或脱敏分类标签。
              process.emitWarning(`agent turn ${request.id} 失败: ${end.stopReason === "length" ? "输出长度超限" : safeErrorText(end.errorMessage, timing.lastResponseStatus)}${turnFailureDetail(epoch, turnElapsedMs, this.lastNativeBoundary, end.durationMs)}`);
            }
          }
        } catch (error) {
          // prompt 抛出时上面的赋值未到达，这里按当前回合状态直接判定。
          assistantText = (this.assistantEnd as { text: string } | null)?.text ?? "";
          thrownErrorMessage = error instanceof Error ? error.message : undefined;
          const aborted = this.current?.requestId === request.id && this.current.abortReason !== null;
          if (!aborted) {
            outcome = "failed";
            finalRawError = thrownErrorMessage;
            finalStopReason = "error";
            if (error instanceof AgentError && failureNotice === null) {
              failureNotice = error.message;
            }
            process.emitWarning(`agent turn ${request.id} 失败: ${safeErrorText(thrownErrorMessage, timing.lastResponseStatus)}${turnFailureDetail(epoch, turnElapsedMs, this.lastNativeBoundary, undefined, error)}`);
          }
        } finally {
          clearTimeout(timer);
        }
        abortReason = this.current?.requestId === request.id ? this.current.abortReason : null;
        const after = this.freshRequest(request.id);
        if (after?.stop_requested || abortReason === "stopped_pending" || abortReason === "stale_continue") outcome = "stopped";
        else if (abortReason === "tool_loop") outcome = "failed";
        else if (outcome !== "failed" && (abortReason === "timeout" || abortReason === "tool_limit")) {
          // 超限保存已发生事实并结束本回合；不自动新开回合补做。
          outcome = "completed";
        }
        const finalEnd = this.assistantEnd as { errorMessage?: string } | null;
        if (outcome === "failed" && failureNotice === null && abortReason !== "tool_loop" && !finalEnd?.errorMessage && thrownErrorMessage) {
          failureNotice = noticeFor(outcome, abortReason, thrownErrorMessage, undefined, timing.lastResponseStatus);
        }
      }
    } catch (error) {
      outcome = "failed";
      if (error instanceof AgentError) failureNotice = error.message;
      process.emitWarning(`agent turn ${request.id} 初始化失败: ${String(error)}`);
    } finally {
      await Promise.allSettled(this.steering.values());
      this.session?.clearQueue();
      this.restoreNormalTools();
      this.pendingSteerSources.length = 0;
      this.activeShortcut = null;
      this.activeTextCreation = null;
      this.activeOrderedCut = null;
      this.clearOrderedCutPlanState();
      this.subtitleFastFinish = null;
      this.renderFastFinish = null;
      this.textDeliveryFastFinish = null;
      this.orderedCutPlanFastFinish = null;
      this.orderedCutExecuteFastFinish = null;
      this.priorCompositeToolInTurn = false;
      this.completedRenderIncompatibleCallIds.clear();
      this.localRenderRunIdsInTurn.length = 0;
      this.priorWriteToolFailedInTurn = false;
      this.lastAssistantToolCallCount = 0;
      this.lastAssistantToolCallNames = [];
      this.lastAssistantToolCallIds = new Set();
      this.downloadProgressStates.clear();
      // 同步摘除当前回合上下文：之后的 steer 不可能落进本回合，工具调用立刻失去上下文。
      if (this.current?.requestId === request.id) this.current = null;
      this.nativeTiming = null;
      this.holder.current = null;
      this.wakeRunWaiters("lease_lost");
      this.draftStream?.close(); this.draftStream = null;
      const toolLoopContext = this.toolRetryGuards.get(request.id)?.abortContext ?? null;
      this.deltaSequences.delete(request.id);
      this.toolCallCounts.delete(request.id);
      this.toolRetryGuards.delete(request.id);
      this.options.hub.clearProgress(this.conversationId, request.id);

      // 崩溃窗口：回合事实已产生、finalize 事务尚未执行。
      this.options.crashPoint?.("before-finalize");
      const finalizedAt = this.finalizeTurn(
        request,
        epoch,
        outcome,
        assistantText,
        abortReason,
        failureNotice,
        timing.lastResponseStatus,
        toolLoopContext,
        {
          routeSwitches,
          finalModelId: finalRouteModelId,
          attemptedDomains,
          attemptedRevisionIds,
        },
      );
      if (!finalizedAt) {
        this.options.hub.clearDeltas(this.conversationId, request.id);
      } else if (this.options.db.open) {
        const rawDiagnostic = timing.buildDiagnostic({
          requestId: request.id,
          conversationId: this.conversationId,
          messageId: request.message_id,
          epoch,
          acceptedAt: request.created_at,
          claimedAt,
          finalizedAt,
          finalizedPerfMs: performance.now(),
          turnElapsedMs,
          outcome,
          abortReason,
          finalRawError,
          finalStopReason,
        });
        const mergedDiagnostic = saveServerTurnDiagnostic(this.options.db, finalizedAt, request.owner_id, rawDiagnostic);
        publishTurnDiagnostic(mergedDiagnostic, "finalized", this.options.diagnosticLog);
      }
    }
  }

  private freshRequest(requestId: string): RequestRow | undefined {
    if (!this.options.db.open) return undefined;
    return this.options.db.prepare("SELECT * FROM requests WHERE id = ?").get(requestId) as RequestRow | undefined;
  }

  private appendDeterministicAssistantHistory(session: AgentSession, selection: PiModelSelection, text: string): void {
    // 将不含私密转写摘录的确定性答复写入 Pi 会话树，保持 toolResult -> assistant -> 下轮 user 的跨供应商合法交替角色。
    session.sessionManager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text }],
      api: selection.model.api,
      provider: selection.model.provider,
      model: selection.model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    });
    session.agent.state.messages = session.sessionManager.buildSessionProjection().messages;
  }

  private hasPriorRenderIncompatibleTool(): boolean {
    for (const callId of this.completedRenderIncompatibleCallIds) {
      if (!this.lastAssistantToolCallIds.has(callId)) return true;
    }
    return false;
  }

  private resolveRenderFastFinishWorkId(requestId: string, epoch: number): string | null {
    if (!this.options.db.open) return null;
    const active = this.holder.current;
    if (
      !active
      || active.continuation
      || active.conversationId !== this.conversationId
      || active.requestId !== requestId
      || active.executionEpoch !== epoch
    ) {
      return null;
    }
    if (this.hasPriorRenderIncompatibleTool() || this.priorWriteToolFailedInTurn) return null;
    if (!isRenderFastFinishBatch(this.lastAssistantToolCallNames)) return null;
    if (this.pendingSteerSources.length > 0 || (this.session?.pendingMessageCount ?? 0) > 0 || this.session?.agent.hasQueuedMessages()) return null;
    const liveReq = this.freshRequest(requestId);
    if (
      !liveReq
      || liveReq.owner_id !== active.actorId
      || liveReq.conversation_id !== this.conversationId
      || liveReq.state !== "running"
      || liveReq.execution_epoch !== epoch
      || liveReq.stop_requested
      || liveReq.delivery_closed
      || liveReq.skill_id !== null
      || active.actionSourceMessageId !== liveReq.message_id
    ) {
      return null;
    }
    // 仅允许精确字幕继续按钮（含一步「认可并继续」与原两步继续）对应的单目标续作触发 terminate；
    // 任何夹带其他任务/自由文本或非字幕继续的请求均走完整 Pi + 实时状态投影。
    if (
      this.activeShortcut?.kind === "continue"
      && this.activeShortcut.requestId === requestId
      && this.activeShortcut.messageId === liveReq.message_id
    ) {
      return this.activeShortcut.workId;
    }
    const userRowIds = this.options.db.prepare(`
      SELECT id FROM messages
      WHERE conversation_id = ? AND owner_id = ? AND request_id = ? AND role = 'user'
      ORDER BY created_seq ASC, rowid ASC
    `).all(this.conversationId, liveReq.owner_id, requestId) as Array<{ id: string }>;
    if (userRowIds.length !== 1 || userRowIds[0]?.id !== liveReq.message_id) return null;
    const userRow = getMessageRow(this.options.db, liveReq.owner_id, liveReq.message_id);
    if (
      !userRow
      || userRow.conversation_id !== this.conversationId
      || userRow.request_id !== requestId
      || userRow.role !== "user"
      || userRow.kind !== "chat"
      || userRow.target_json !== null
      || userRow.feedback_json !== null
      || (userRow.library_selections_json !== null && userRow.library_selections_json !== "[]")
      || (userRow.uploads_json !== null && userRow.uploads_json !== "[]")
    ) {
      return null;
    }
    const approved = resolveApprovedSubtitleContinueButton(
      this.options.db,
      { ownerId: liveReq.owner_id, conversationId: this.conversationId },
      userRow,
    );
    return approved ? approved.work.id : null;
  }

  private resolveRenderFastFinishCandidate(
    requestId: string,
    epoch: number,
    toolCallId: string,
    toolName: "render_project" | "compose_subtitled_audio",
    toolResult: unknown,
  ): { runId: string; workId: string; toolCallId: string; toolName: "render_project" | "compose_subtitled_audio" } | null {
    const expectedWorkId = this.resolveRenderFastFinishWorkId(requestId, epoch);
    if (!expectedWorkId) return null;
    const active = this.holder.current;
    if (!active) return null;
    const details = (toolResult as { details?: unknown } | null)?.details as { runId?: unknown } | undefined;
    if (!details || typeof details.runId !== "string" || !details.runId) return null;
    const verified = verifyLocalRenderRunForFastFinish(
      this.options.db,
      { ownerId: active.actorId, conversationId: this.conversationId, requestId },
      details.runId,
      expectedWorkId,
    );
    if (!verified) return null;
    return {
      runId: verified.runId,
      workId: verified.workId,
      toolCallId,
      toolName,
    };
  }

  private resolveSubtitleFastFinishCandidate(
    requestId: string,
    epoch: number,
    toolCallId: string,
    toolResult: unknown,
  ): { receipt: SubtitleReceipt; workId: string; toolCallId: string } | null {
    if (!this.options.db.open) return null;
    const active = this.holder.current;
    if (
      !active
      || active.continuation
      || active.conversationId !== this.conversationId
      || active.requestId !== requestId
      || active.executionEpoch !== epoch
    ) {
      return null;
    }
    if (this.priorCompositeToolInTurn) return null;
    if (this.lastAssistantToolCallCount !== 1) return null;
    if (this.pendingSteerSources.length > 0 || (this.session?.pendingMessageCount ?? 0) > 0 || this.session?.agent.hasQueuedMessages()) return null;
    const liveReq = this.freshRequest(requestId);
    if (
      !liveReq
      || liveReq.owner_id !== active.actorId
      || liveReq.conversation_id !== this.conversationId
      || liveReq.state !== "running"
      || liveReq.execution_epoch !== epoch
      || liveReq.stop_requested
      || liveReq.delivery_closed
      || liveReq.skill_id !== null
    ) {
      return null;
    }
    const details = (toolResult as { details?: unknown } | null)?.details as Partial<SubtitleReceipt> | undefined;
    if (
      !details
      || typeof details.workId !== "string"
      || !details.workId
      || !details.artifact
      || typeof details.artifact.artifactId !== "string"
      || typeof details.artifact.revisionId !== "string"
      || typeof details.revisionNumber !== "number"
    ) {
      return null;
    }
    // 仅从本请求已入库 user/chat 消息读取冻结授权事实，绝不重算原文；
    // 任一消息缺失、损坏、版本未知或摘要不符均交回 Pi 正常推进。
    const userRows = this.options.db.prepare(`
      SELECT id, text, instruction_facts_json FROM messages
      WHERE conversation_id = ? AND owner_id = ? AND request_id = ? AND role = 'user' AND kind = 'chat'
      ORDER BY created_seq ASC
    `).all(this.conversationId, liveReq.owner_id, requestId) as Array<{
      id: string;
      text: string;
      instruction_facts_json: string | null;
    }>;
    if (userRows.length === 0 || !userRows.some(row => row.id === liveReq.message_id)) return null;
    const goals = userRows.map(row => readInstructionFacts(row)?.subtitleGoal ?? null);
    if (!isSubtitleGoalSequenceEligible(goals)) return null;
    return {
      receipt: details as SubtitleReceipt,
      workId: details.workId,
      toolCallId,
    };
  }

  /** 仅在当前回合处于活跃内部 text_continue 且无中止/插话排队时暴露给 deliver_text_draft 核验唯一认可绑定。 */
  private currentActiveTextContinueResolution(): TextCreationResolution | null {
    const active = this.holder.current;
    const textCreation = this.activeTextCreation;
    if (
      !active
      || active.continuation
      || !this.current
      || this.current.abortReason !== null
      || !textCreation
      || textCreation.domain !== "text_continue"
      || textCreation.approvedBinding === null
      || textCreation.requestId !== active.requestId
      || textCreation.messageId !== active.actionSourceMessageId
      || this.pendingSteerSources.length > 0
      || this.steering.size > 0
      || (this.session?.pendingMessageCount ?? 0) > 0
      || this.session?.agent.hasQueuedMessages()
    ) {
      return null;
    }
    return textCreation;
  }

  private resolveTextDeliveryFastFinishCandidate(
    requestId: string,
    epoch: number,
    toolCallId: string,
    toolResult: unknown,
  ): { receiptId: string; toolCallId: string } | null {
    if (!this.options.db.open) return null;
    const active = this.holder.current;
    const textCreation = this.activeTextCreation;
    if (
      !active
      || active.continuation
      || active.conversationId !== this.conversationId
      || active.requestId !== requestId
      || active.executionEpoch !== epoch
      || !textCreation
      || !textCreation.fastFinishEligible
      || textCreation.requestId !== requestId
      || textCreation.messageId !== active.actionSourceMessageId
    ) {
      return null;
    }
    if (this.priorWriteToolFailedInTurn) return null;
    if (this.lastAssistantToolCallCount !== 1) return null;
    if (
      this.pendingSteerSources.length > 0
      || (this.session?.pendingMessageCount ?? 0) > 0
      || this.session?.agent.hasQueuedMessages()
    ) {
      return null;
    }
    const liveReq = this.freshRequest(requestId);
    if (
      !liveReq
      || liveReq.owner_id !== active.actorId
      || liveReq.conversation_id !== this.conversationId
      || liveReq.state !== "running"
      || liveReq.execution_epoch !== epoch
      || liveReq.stop_requested
      || liveReq.delivery_closed !== 1
      || liveReq.skill_id !== null
      || active.actionSourceMessageId !== liveReq.message_id
    ) {
      return null;
    }
    const details = (toolResult as { details?: unknown } | null)?.details as {
      receiptId?: unknown;
      requestId?: unknown;
      deliveryClosed?: unknown;
      revisions?: unknown;
    } | undefined;
    if (
      !details
      || typeof details.receiptId !== "string"
      || !details.receiptId
      || details.requestId !== requestId
      || details.deliveryClosed !== true
      || !Array.isArray(details.revisions)
      || details.revisions.length === 0
    ) {
      return null;
    }
    // 实证核对数据库真实交付表、修订内容与审阅组绑定均完整有效，才允许提前收尾。
    const verified = inspectTextDeliveryStatus(
      this.options.db,
      { ownerId: active.actorId, conversationId: this.conversationId },
      requestId,
      details.receiptId,
    );
    if (!verified) return null;
    return {
      receiptId: verified.receiptId,
      toolCallId,
    };
  }

  private resolveOrderedCutPlanFastFinishCandidate(
    requestId: string,
    epoch: number,
    toolCallId: string,
    toolResult: unknown,
  ): { planId: string; toolCallId: string } | null {
    if (!this.options.db.open) return null;
    const active = this.holder.current;
    const orderedCut = this.activeOrderedCut;
    if (
      !active
      || active.continuation
      || active.conversationId !== this.conversationId
      || active.requestId !== requestId
      || active.executionEpoch !== epoch
      || !orderedCut
      || orderedCut.domain !== "ordered_cut_plan"
      || !orderedCut.fastFinishEligible
      || orderedCut.requestId !== requestId
      || orderedCut.messageId !== active.actionSourceMessageId
    ) {
      return null;
    }
    if (this.lastAssistantToolCallCount !== 1) return null;
    if (
      this.pendingSteerSources.length > 0
      || (this.session?.pendingMessageCount ?? 0) > 0
      || this.session?.agent.hasQueuedMessages()
    ) {
      return null;
    }
    const liveReq = this.freshRequest(requestId);
    if (
      !liveReq
      || liveReq.owner_id !== active.actorId
      || liveReq.conversation_id !== this.conversationId
      || liveReq.state !== "running"
      || liveReq.execution_epoch !== epoch
      || liveReq.stop_requested
      || liveReq.delivery_closed
      || liveReq.skill_id !== null
      || active.actionSourceMessageId !== liveReq.message_id
    ) {
      return null;
    }
    const details = (toolResult as { details?: unknown } | null)?.details as { planId?: unknown } | undefined;
    if (!details || typeof details.planId !== "string" || !details.planId) return null;
    const verified = verifyPersistedOrderedCutPlanForFastFinish(
      this.options.db,
      { ownerId: active.actorId, conversationId: this.conversationId },
      requestId,
      details.planId,
    );
    return verified ? { planId: verified.planId, toolCallId } : null;
  }

  private resolveOrderedCutExecuteFastFinishCandidate(
    requestId: string,
    epoch: number,
    toolCallId: string,
    toolResult: unknown,
  ): { planId: string; workId: string; runId: string; toolCallId: string } | null {
    if (!this.options.db.open) return null;
    const active = this.holder.current;
    const orderedCut = this.activeOrderedCut;
    if (
      !active
      || active.continuation
      || active.conversationId !== this.conversationId
      || active.requestId !== requestId
      || active.executionEpoch !== epoch
      || !orderedCut
      || orderedCut.domain !== "ordered_cut_execute"
      || !orderedCut.canExecute
      || !orderedCut.fastFinishEligible
      || orderedCut.requestId !== requestId
      || orderedCut.messageId !== active.actionSourceMessageId
    ) {
      return null;
    }
    if (this.lastAssistantToolCallCount !== 1) return null;
    if (
      this.pendingSteerSources.length > 0
      || (this.session?.pendingMessageCount ?? 0) > 0
      || this.session?.agent.hasQueuedMessages()
    ) {
      return null;
    }
    const liveReq = this.freshRequest(requestId);
    if (
      !liveReq
      || liveReq.owner_id !== active.actorId
      || liveReq.conversation_id !== this.conversationId
      || liveReq.state !== "running"
      || liveReq.execution_epoch !== epoch
      || liveReq.stop_requested
      || liveReq.delivery_closed
      || liveReq.skill_id !== null
      || active.actionSourceMessageId !== liveReq.message_id
    ) {
      return null;
    }
    const details = (toolResult as { details?: unknown } | null)?.details as {
      planId?: unknown;
      workId?: unknown;
      runId?: unknown;
    } | undefined;
    if (
      !details
      || typeof details.planId !== "string"
      || typeof details.workId !== "string"
      || typeof details.runId !== "string"
      || details.planId !== orderedCut.plan.planId
    ) {
      return null;
    }
    const verified = verifyOrderedCutRunForFastFinish(
      this.options.db,
      { ownerId: active.actorId, conversationId: this.conversationId, requestId },
      details.runId,
      details.workId,
      details.planId,
    );
    return verified
      ? { planId: verified.plan.planId, workId: verified.workId, runId: verified.runId, toolCallId }
      : null;
  }

  private syncSubtitleMemoryWithVisibility(
    ownerId: string,
    workId: string,
    status: SubtitleDeliveryStatus,
  ): string | null {
    if (status.currentCueCount === null) return null;
    try {
      syncSubtitleDeliveryMemory(
        this.options.db,
        this.options.clock(),
        { ownerId, conversationId: this.conversationId, workId },
        {
          artifactId: status.artifactId,
          revisionId: status.currentRevisionId,
          revisionNumber: status.currentRevisionNumber,
          cueCount: status.currentCueCount,
          ...(status.alignment ? { alignment: status.alignment } : {}),
          ...(status.source ? { sourceArtifactId: status.source.artifactId, sourceRevisionId: status.source.revisionId } : {}),
        },
      );
      return null;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      process.emitWarning(`agent turn 同步字幕派生记忆失败（work ${workId}, revision ${status.currentRevisionId}）: ${detail}`);
      return "字幕草稿已保存，但同步作品派生记忆未完成；不影响当前字幕审阅与校对。";
    }
  }

  private finalizeTurn(
    request: RequestRow, epoch: number,
    outcome: "completed" | "stopped" | "failed", assistantText: string, abortReason: AbortReason,
    failureNotice: string | null = null,
    responseStatus: number | null = null,
    toolLoopContext: ToolLoopAbortContext | null = null,
    routingSummary?: {
      routeSwitches: readonly FailoverSwitchRecord[];
      finalModelId: string | null;
      attemptedDomains: ReadonlySet<string>;
      attemptedRevisionIds: ReadonlySet<string>;
    },
  ): string | undefined {
    if (!this.options.db.open) return undefined;
    const now = this.options.clock();
    const committed = this.options.db.transaction(() => {
      const fresh = this.freshRequest(request.id);
      if (!fresh || fresh.state !== "running" || fresh.execution_epoch !== epoch) return false;
      const completionReason = outcome === "completed"
        ? abortReason === "timeout" || abortReason === "tool_limit" ? abortReason : "finished"
        : undefined;
      saveAssistantMessage(this.options.db, now, request, assistantText, outcome);
      markRequestTerminal(this.options.db, now, request, outcome, completionReason);
      finalizeRequestMessages(this.options.db, now, request, outcome);
      finishContinuationTurn(this.options.db, now, request.id, outcome, abortReason ?? undefined);
      recheckContinuationsAfterRequestTerminal(this.options.db, now, this.conversationId, request.owner_id, request.id);
      const baseNotice = failureNotice ?? noticeFor(outcome, abortReason, this.assistantEnd?.errorMessage, this.assistantEnd?.stopReason, responseStatus, toolLoopContext) ?? (this.compactionFailed ? "上下文整理未完成；本回合已完成的答复和成果保留，可以继续讨论。" : null);
      const switches = routingSummary?.routeSwitches ?? [];
      const recommendContext: RecommendationContext = {
        ownerId: request.owner_id,
        now,
        ...(routingSummary && (routingSummary.attemptedDomains.size > 1 || baseNotice === PROVIDER_BALANCE_EXHAUSTED_NOTICE)
          ? { excludedDomains: routingSummary.attemptedDomains }
          : {}),
        ...(routingSummary && routingSummary.attemptedRevisionIds.size > 0
          ? { excludedRevisionIds: routingSummary.attemptedRevisionIds }
          : {}),
      };
      let notice = baseNotice === PROVIDER_BALANCE_EXHAUSTED_NOTICE
        ? formatBalanceExhaustedNotice(this.options.db, fresh.model_binding_json, recommendContext)
        : (baseNotice === RATE_LIMITED_NOTICE || baseNotice === FREE_TIER_OR_QUOTA_429_NOTICE)
          ? formatRateLimitedRecoveryNotice(this.options.db, fresh.model_binding_json, baseNotice, recommendContext)
          : baseNotice;
      if (outcome === "completed" && switches.length > 0 && routingSummary?.finalModelId) {
        const switchDisclosure = formatCompletedFailoverNotice({
          finalModelId: routingSummary.finalModelId,
          switches,
        });
        if (switchDisclosure) {
          notice = notice ? `${switchDisclosure}${notice}` : switchDisclosure;
        }
      } else if (outcome === "failed" && switches.length > 0 && notice) {
        const hadProviderFailover = switches.some(sw => sw.kind === "provider_failover");
        const prefix = hadProviderFailover
          ? "已自动尝试其他可用异域文本线路均未成功。"
          : "已自动避开冷却中的默认线路，但改用的备选线路也未成功。";
        notice = `${prefix}${notice}`;
      }
      if (notice) {
        insertMessage(this.options.db, now, {
          id: `ntc-${request.id.slice(4)}`, conversationId: this.conversationId, ownerId: request.owner_id,
          requestId: request.id, role: "system_notice", kind: "notice", state: "completed",
          text: notice, target: null, createdSeq: nextSeq(this.options.db, "messages", this.conversationId),
          references: emptyReferences(),
        });
      }
      touchConversation(this.options.db, now, this.conversationId);
      return true;
    })();
    if (committed) {
      this.options.hub.clearDeltas(this.conversationId, request.id);
    }
    this.options.hub.notifyCommitted(this.conversationId);
    return committed ? now : undefined;
  }

  // steer：只在会话确实流式时生效；否则返回未运行且不落任何消息。
  // 同步检查与调用之间没有 await，状态不会漂移。来源消息ID只在 Pi 原生 message_start 接收后绑定。
  async steerActive(requestId: string, commandId: string, text: string, persist: () => string, replay: () => boolean): Promise<"applied" | "not_running"> {
    const prior = this.steering.get(commandId);
    if (prior) {
      await prior;
      return replay() ? "applied" : "not_running";
    }
    const session = this.session;
    const live = () => this.current?.requestId === requestId && !this.current.abortReason
      && (session?.isStreaming === true || session?.agent.state.isStreaming === true);
    if (!session || !live()) return "not_running";
    const admit = async (): Promise<"applied" | "not_running"> => {
      let messageId: string | undefined;
      const source = { text, accept: () => {
        if (messageId === undefined) messageId = persist();
        return messageId;
      } };
      this.pendingSteerSources.push(source);
      let accepted = false;
      try {
        const disposition = await session.steer(text);
        if (disposition !== "queued" || (messageId === undefined && !live())) return "not_running";
        source.accept();
        accepted = true;
        this.wakeRunWaiters("steer");
        this.subtitleFastFinish = null;
        this.renderFastFinish = null;
        this.textDeliveryFastFinish = null;
        this.orderedCutPlanFastFinish = null;
        this.orderedCutExecuteFastFinish = null;
        // 捷径或受限域一旦受理中途插话，立刻恢复普通活动工具集，确保 Pi prepareNextTurn 向模型声明完整能力。
        this.clearOrderedCutPlanState();
        if (this.activeShortcut || this.activeTextCreation || this.activeOrderedCut) {
          this.activeShortcut = null;
          this.activeTextCreation = null;
          this.activeOrderedCut = null;
          this.restoreNormalTools();
        }
        return "applied";
      } finally {
        const index = this.pendingSteerSources.indexOf(source);
        if (!accepted && index >= 0) this.pendingSteerSources.splice(index, 1);
      }
    };
    const pending = admit();
    this.steering.set(commandId, pending);
    try { return await pending; }
    finally { this.steering.delete(commandId); }
  }

  stopIfRunning(requestId: string): void {
    if (this.current?.requestId === requestId) {
      this.endEarly("stopped_pending");
    }
  }

  async reloadSkills(): Promise<void> {
    if (this.current !== null || this.loopPromise !== null) {
      this.pendingSkillReload = true;
      return;
    }
    if (this.reloadingSkills) {
      await this.reloadingSkills;
      return;
    }
    if (!this.session) return;
    const task = this.performSkillReload().finally(() => {
      if (this.reloadingSkills === task) this.reloadingSkills = null;
    });
    this.reloadingSkills = task;
    await task;
  }

  invalidateSession(): void {
    if (this.current !== null || this.loopPromise !== null || this.reloadingSkills !== null) {
      this.pendingSessionInvalidate = true;
      return;
    }
    this.disposeSessionHandle();
  }

  async dispose(): Promise<void> {
    this.closing = true;
    if (this.current) this.endEarly("stopped_pending");
    await this.loopPromise;
    const session = this.session;
    this.sessionHandle = null;
    if (session) session.dispose();
  }
}

// 零输出且零工具调用的瞬时上游失败后，将本轮追加的 user -> assistant(error) 分支回卷到 prompt 前的叶节点。
async function rewindPreOutputAttempt(session: AgentSession, leafBeforePrompt: string | null): Promise<boolean> {
  if (session.isStreaming || session.isCompacting) return false;
  const branch = session.sessionManager.getBranch();
  const startIdx = leafBeforePrompt === null
    ? 0
    : branch.findIndex(entry => entry.id === leafBeforePrompt) + 1;
  if (leafBeforePrompt !== null && startIdx === 0) return false;
  const delta = branch.slice(startIdx);
  if (delta.length === 0) {
    return session.sessionManager.getLeafId() === leafBeforePrompt;
  }
  const addedUser = delta.find(entry =>
    (entry.type === "message" && entry.message.role === "user")
    || (entry.type === "custom_message" && entry.customType === "frame_continuation"),
  );
  if (!addedUser) {
    // 前次失败尝试已完成回卷（或尚未写入本轮用户消息）：navigateTree(addedUser) 会停在 user 的父节点
    // （首次会话含 Pi 声明的 system 节点），随后候选切换/回滚或冷却规避仅追加 model_change / thinking_level_change；
    // 确认无任何 user/assistant/toolResult 等对话或压缩节点且内存消息与投影一致，即可安全继续尝试后续异域候选。
    const isPreAttemptMetaOnly = delta.every(
      entry => entry.type === "model_change"
        || entry.type === "thinking_level_change"
        || (entry.type === "message" && entry.message.role === "system"),
    );
    if (!isPreAttemptMetaOnly) return false;
    return session.agent.state.messages.length === session.sessionManager.buildSessionProjection().messages.length;
  }
  const result = await session.navigateTree(addedUser.id);
  return !result.cancelled && !result.aborted;
}

// 工具续轮中某次模型调用在零输出、零新工具调用时失败（如 MALFORMED_FUNCTION_CALL / 流中断 / 503）：
// 仅回卷末尾这条失败的 assistant(error) 节点到紧邻的 toolResult，绝不重跑已提交的前序工具。
async function rewindTrailingFailedStep(session: AgentSession, leafBeforePrompt: string | null): Promise<boolean> {
  if (session.isStreaming || session.agent.state.isStreaming || session.isCompacting) return false;
  const branch = session.sessionManager.getBranch();
  const startIdx = leafBeforePrompt === null
    ? 0
    : branch.findIndex(entry => entry.id === leafBeforePrompt) + 1;
  if (leafBeforePrompt !== null && startIdx === 0) return false;
  if (branch.length <= startIdx) return false;
  const leaf = branch[branch.length - 1];
  if (!leaf || leaf.type !== "message" || leaf.message.role !== "assistant" || leaf.message.stopReason !== "error") return false;
  const hasVisibleOutputOrTool = leaf.message.content.some(block =>
    block.type === "toolCall" || (block.type === "text" && block.text.trim().length > 0),
  );
  if (hasVisibleOutputOrTool || !leaf.parentId) return false;
  const parent = session.sessionManager.getEntry(leaf.parentId);
  if (!parent || parent.type !== "message" || parent.message.role !== "toolResult") return false;
  const result = await session.navigateTree(parent.id);
  return !result.cancelled;
}

function orderedCutSourceHeader(source: OrderedCutPlanSourceTag): string {
  return `[sourceTag=${source.tag} artifactId=${source.artifactId} revisionId=${source.revisionId} digest=${source.digest.slice(0, 12)}]`;
}

function sameOrderedCutPlanSourceTags(
  left: ReadonlyMap<string, OrderedCutPlanSourceTag>,
  right: ReadonlyMap<string, OrderedCutPlanSourceTag>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [key, a] of left) {
    const b = right.get(key);
    if (
      !b
      || a.tag !== b.tag
      || a.artifactId !== b.artifactId
      || a.revisionId !== b.revisionId
      || a.digest !== b.digest
    ) {
      return false;
    }
  }
  return true;
}

// 复用 Pi 原生分支与会话投影：仅保留严格位于本轮首条 user 之后、未经历 steer/分支摘要/压缩抹除、
// 且对应 assistant toolCall 与已核验 read_artifact toolResult 均仍存活的已看帧证据。
function collectSurvivingOrderedCutInspectedSources(
  session: AgentSession,
  leafBeforePrompt: string | null,
  recordedByToolCallId: ReadonlyMap<string, InspectedOrderedCutSource>,
  sourceTags: ReadonlyMap<string, OrderedCutPlanSourceTag>,
): {
  inspectedSources: Map<string, InspectedOrderedCutSource>;
  survivingByToolCallId: Map<string, InspectedOrderedCutSource>;
} {
  const inspectedSources = new Map<string, InspectedOrderedCutSource>();
  const survivingByToolCallId = new Map<string, InspectedOrderedCutSource>();
  if (recordedByToolCallId.size === 0 || sourceTags.size === 0) {
    return { inspectedSources, survivingByToolCallId };
  }
  const branch = session.sessionManager.getBranch();
  const startIdx = leafBeforePrompt === null
    ? 0
    : branch.findIndex(entry => entry.id === leafBeforePrompt) + 1;
  if (leafBeforePrompt !== null && startIdx === 0) {
    return { inspectedSources, survivingByToolCallId };
  }
  const turnBranch = branch.slice(startIdx);
  const firstUserIdx = turnBranch.findIndex(entry => entry.type === "message" && entry.message.role === "user");
  if (firstUserIdx < 0) {
    return { inspectedSources, survivingByToolCallId };
  }
  const afterUserEntries = turnBranch.slice(firstUserIdx + 1);
  if (afterUserEntries.some(entry =>
    (entry.type === "message" && entry.message.role === "user")
    || entry.type === "branch_summary",
  )) {
    return { inspectedSources, survivingByToolCallId };
  }
  const turnEntryIds = new Set(afterUserEntries.map(entry => entry.id));
  const projection = session.sessionManager.buildSessionProjection();
  const validReadToolCallIds = new Set<string>();
  const sourcesWithLiveImage = new Set<string>();

  for (const projected of projection.entries) {
    if (!turnEntryIds.has(projected.sourceEntry.id)) continue;
    for (const msg of projected.messages) {
      if (msg.role === "assistant") {
        if (msg.stopReason === "error" || msg.stopReason === "aborted") continue;
        if (!Array.isArray(msg.content)) continue;
        for (const block of msg.content) {
          if (
            typeof block === "object"
            && block !== null
            && (block as { type?: unknown }).type === "toolCall"
            && (block as { name?: unknown }).name === "read_artifact"
            && typeof (block as { id?: unknown }).id === "string"
            && (block as { id: string }).id
          ) {
            validReadToolCallIds.add((block as { id: string }).id);
          }
        }
        continue;
      }
      if (
        msg.role !== "toolResult"
        || msg.toolName !== "read_artifact"
        || msg.isError
        || typeof msg.toolCallId !== "string"
        || !validReadToolCallIds.has(msg.toolCallId)
      ) {
        continue;
      }
      const recorded = recordedByToolCallId.get(msg.toolCallId);
      if (!recorded || recorded.frameCount <= 0) continue;
      const details = msg.details as {
        artifactId?: unknown;
        revisionId?: unknown;
        sourceTag?: unknown;
      } | undefined;
      if (
        !details
        || details.artifactId !== recorded.artifactId
        || details.revisionId !== recorded.revisionId
        || details.sourceTag !== recorded.tag
      ) {
        continue;
      }
      const sourceKey = orderedCutSourceKey(recorded.artifactId, recorded.revisionId);
      const bound = sourceTags.get(sourceKey);
      if (
        !bound
        || bound.tag !== recorded.tag
        || bound.artifactId !== recorded.artifactId
        || bound.revisionId !== recorded.revisionId
        || bound.digest !== recorded.digest
      ) {
        continue;
      }
      const expectedHeader = orderedCutSourceHeader(bound);
      const content = Array.isArray(msg.content) ? msg.content : [];
      const hasVerifiedHeader = content.some(block =>
        typeof block === "object"
        && block !== null
        && (block as { type?: unknown }).type === "text"
        && (block as { text?: unknown }).text === expectedHeader,
      );
      if (!hasVerifiedHeader) continue;
      const hasImageBlock = content.some(block =>
        typeof block === "object"
        && block !== null
        && (block as { type?: unknown }).type === "image",
      );
      if (hasImageBlock) {
        sourcesWithLiveImage.add(sourceKey);
      } else if (!sourcesWithLiveImage.has(sourceKey)) {
        continue;
      }
      survivingByToolCallId.set(msg.toolCallId, { ...recorded });
      const prev = inspectedSources.get(sourceKey);
      inspectedSources.set(sourceKey, {
        tag: recorded.tag,
        artifactId: recorded.artifactId,
        revisionId: recorded.revisionId,
        digest: recorded.digest,
        frameCount: Math.max(prev?.frameCount ?? 0, recorded.frameCount),
      });
    }
  }
  return { inspectedSources, survivingByToolCallId };
}

// 原生用户消息的文本形状（string 或内容块）；只用于把 steering 文本匹配回已持久化消息。
function userMessageText(message: { content: unknown }): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((block): block is { type: "text"; text: string } =>
    typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text")
    .map(block => block.text).join("");
}

export interface ClassifiedProviderFailure {
  category: ProviderFailureCategory;
  notice: string;
  /** 仅当确认属于当前供应商账户余额/点数耗尽或 HTTP 402 时为 true（与免费层/当日限额 429 严格区分）。 */
  balanceExhausted?: true;
}

// 供应商正文和回调错误都可能回显凭据或私有内容。日志只放行 SDK 固定错误文本或脱敏分类标签。
const SAFE_ERROR_TEXTS = new Set(["Request timed out.", "Connection error.", "Request was aborted."]);

// 仅在缺失真实 HTTP 状态码时匹配正文中的显式 HTTP 402 状态语义，禁止把普通数字 402（如 "in 402 seconds"、"by 402 tokens"、"request 402"）误认作欠费。
// 仅接受明确的 HTTP 状态码语境（SDK 开头错误码、pi-ai "<provider> API error (NNN):"、HTTP/status 标注或 JSON status/code 字段），
// 严格避免正文数字（如 "in 402 seconds" / "by 402 tokens" / "(request 402)"）或 URL 里的数字被误判为状态码。
function buildHttpStatusInTextRe(codes: string, extraLabel?: string): RegExp {
  const labelPart = extraLabel ? `http(?:\\s+status)?|status(?:\\s+code)?|${extraLabel}` : "http(?:\\s+status)?|status(?:\\s+code)?";
  return new RegExp(
    [
      `^(?:(?:[A-Za-z0-9_]*Error):\\s*)?(?:http\\/[\\d.]+\\s+)?(?:http\\s+|status(?:\\s+code)?[:=\\s]+|error\\s+)?(?:${codes})(?:\\b|$)`,
      `^(?:[^\\s\\n:()<>][^\\n:()<>]{0,79}\\s+)?API\\s+error\\s*\\((?:${codes})\\)\\s*:`,
      `\\b(?:${labelPart})\\s*[:=]?\\s*(?:${codes})\\b`,
      `["'](?:status|statusCode|status_code|code)["']\\s*:\\s*(?:${codes})\\b`,
    ].join("|"),
    "i",
  );
}

const HTTP_402_STATUS_IN_TEXT_RE = buildHttpStatusInTextRe("402");
const HTTP_429_STATUS_IN_TEXT_RE = buildHttpStatusInTextRe("429", "rate[\\s_-]?limit");
const HTTP_401_403_STATUS_IN_TEXT_RE = buildHttpStatusInTextRe("401|403");
const HTTP_404_STATUS_IN_TEXT_RE = buildHttpStatusInTextRe("404");
const HTTP_413_STATUS_IN_TEXT_RE = buildHttpStatusInTextRe("413");
const HTTP_400_STATUS_IN_TEXT_RE = buildHttpStatusInTextRe("400");
const HTTP_5XX_STATUS_IN_TEXT_RE = buildHttpStatusInTextRe("500|502|503|504");
const URL_IN_ERROR_TEXT_RE = /https?:\/\/[^\s"'<>)\]]+/gi;

// 单模型免费层、按日/按周期限额或模型配额：即使出现“额度已用完”也不得当成供应商账户余额不足/欠费。
const FREE_TIER_OR_PERIODIC_QUOTA_RE = new RegExp(
  [
    "free[\\s_-]?tier",
    "model[\\s_-]?allowance",
    "(?:daily|hourly|monthly|per[\\s_-]?day|per[\\s_-]?minute)[\\s_-]?(?:quota|limit|allowance|cap)",
    "quotaId[\"']?\\s*[:=]\\s*[\"']?FreeTier",
    "exceeded\\s+your\\s+current\\s+quota",
    "insufficient[\\s_-]?quota",
    "limit:\\s*0\\b",
    "(?:今日|当日|今天|每日|单日|每天|免费(?:层|版)?)[\\s\\S]{0,12}(?:额度|配额|次数)",
    "(?:请)?明天(?:再|重)试|resets?\\s+(?:tomorrow|daily|at\\s+midnight)|try\\s+again\\s+tomorrow",
  ].join("|"),
  "i",
);

// 供应商账户余额/点数耗尽：要求明确的账余额、credits 耗尽或欠费措辞，不含孤立 402 与宽泛“额度已用完”。
const PROVIDER_BALANCE_EXHAUSTED_TEXT_RE = new RegExp(
  [
    "payment[\\s_-]?required",
    "no\\s+credits?\\s+remaining",
    "out\\s+of\\s+credits?",
    "add\\s+credits?\\s+to\\s+continue",
    "credits?\\s+(?:have\\s+)?(?:been\\s+)?(?:exhausted|depleted|used\\s+up|run\\s+out)",
    "credit[\\s_-]?balance(?:\\s+is)?\\s+too\\s+low",
    "insufficient[\\s_-]?(?:balance|credits?|funds)",
    "(?:account[\\s_-]?)?balance(?:\\s+is)?\\s+(?:insufficient|exhausted|too\\s+low|not\\s+enough|depleted|zero|0(?![.\\d]))",
    "billing[\\s_-]?hard[\\s_-]?limit",
    "hard\\s+limit\\s+has\\s+been\\s+reached",
    "(?:account|billing)[\\s_-]?(?:is\\s+)?(?:in\\s+arrears|overdue|arrearage)",
    "(?:账户|账号|接口|api)?\\s*余额不足|账户欠费|账号欠费|欠费停服|欠费|(?:账户|账号|充值|计费|付费)额度已用完",
  ].join("|"),
  "i",
);

const CONTEXT_TOO_LONG_TEXT_RE =
  /context[_\s-]?(?:length|window)[_\s-]?(?:exceeded|error|limit|overflow)|context[_\s-]?length\b[^\n]{0,40}(?:exceed|error|limit|reduce|too\s+long)|maximum context length|too many tokens|token count exceeds|payload too large/i;

const CONTENT_FILTERED_TEXT_RE =
  /content[_\s-]?filter|PROHIBITED_CONTENT|content[_\s-]?policy|finish_reason:\s*content_filter|stopped with:\s*(?:SAFETY|PROHIBITED_CONTENT|BLOCKLIST)/i;

const MALFORMED_TOOL_CALL_TEXT_RE = /MALFORMED_FUNCTION_CALL|UNEXPECTED_TOOL_CALL|TOO_MANY_TOOL_CALLS/i;

const PROVIDER_BALANCE_EXHAUSTED_NOTICE =
  "本回合执行失败（当前供应商 API 余额不足），已提交的内容保持不变；同一供应商下切换其他型号不会恢复额度，请为当前供应商充值，或直接在当前对话中点名切换到另一家已配置供应商的文本模型后继续。";

const FREE_TIER_OR_QUOTA_429_NOTICE =
  "本回合执行失败（当前文本模型配额耗尽或仍处于免费层 HTTP 429），已提交的内容保持不变；请在供应商后台绑定计费额度，或在模型配置中切换文本模型。";
const RATE_LIMITED_NOTICE =
  "本回合执行失败（文本模型触发请求速率限制 HTTP 429），已提交的内容保持不变；请稍后重试，或在模型配置中切换备选模型。";
const AUTH_FAILED_NOTICE =
  "本回合执行失败（文本模型鉴权未通过 HTTP 401/403），已提交的内容保持不变；请前往模型配置检查 API Key 或服务权限。";
const MODEL_NOT_FOUND_NOTICE =
  "本回合执行失败（文本模型不存在或当前账号不可用 HTTP 404），已提交的内容保持不变；请前往模型配置核对型号。";
const CONTEXT_TOO_LONG_NOTICE =
  "本回合执行失败（会话上下文超出文本模型上限），已提交的内容保持不变；请新建会话或切换更大窗口的文本模型。";
const CONTENT_FILTERED_NOTICE =
  "本回合执行失败（内容触发上游模型安全策略拦截），已提交的内容保持不变；请调整表述后重试。";
const MALFORMED_TOOL_CALL_NOTICE =
  "本回合执行失败（文本模型生成的工具调用格式异常），已提交的内容保持不变；请重试本轮或切换备选文本模型。";
const THOUGHT_SIGNATURE_NOTICE =
  "本回合执行失败（文本模型工具调用缺少推理签名 HTTP 400），已提交的内容保持不变；请重试或切换文本模型。";
const BAD_REQUEST_NOTICE =
  "本回合执行失败（文本模型拒绝了当前请求参数 HTTP 400），已提交的内容保持不变；请重试或切换备选文本模型。";
const UPSTREAM_UNAVAILABLE_NOTICE =
  "本回合执行失败（文本模型上游服务暂时不可用 HTTP 5xx），已提交的内容保持不变；请稍后重试或切换备选模型。";
const NETWORK_INTERRUPTED_NOTICE =
  "本回合执行失败（文本模型流式连接中途断开），已提交的内容保持不变；请稍后重试。";

/**
 * 仅针对余额不足固定脱敏通知，按本次请求冻结的 model_binding_json 与当前有效文本投影安全追加独立尾句「可改用「MODEL_ID」。」；
 * 无法安全确认或查询异常时原样保留固定报错，绝不影响故障降级与请求收尾清理。
 */
export function formatBalanceExhaustedNotice(
  db: AgentDatabase,
  modelBindingJson: string | null,
  context?: RecommendationContext,
): string {
  if (!modelBindingJson) return PROVIDER_BALANCE_EXHAUSTED_NOTICE;
  try {
    const binding = JSON.parse(modelBindingJson) as ModelBinding;
    const recommended = recommendCrossProviderTextModel(db, binding, context);
    if (!recommended) return PROVIDER_BALANCE_EXHAUSTED_NOTICE;
    return `${PROVIDER_BALANCE_EXHAUSTED_NOTICE}可改用「${recommended}」。`;
  } catch {
    return PROVIDER_BALANCE_EXHAUSTED_NOTICE;
  }
}

/**
 * 针对 HTTP 429（速率限制与免费层/单模型配额）脱敏通知，按冻结绑定安全追加独立尾句「备选模型「MODEL_ID」。」；
 * 与余额不足的跨供应商换家尾句严格区分，绝不泄露凭据/URL/别名或污染默认，异常时维持原固定报错。
 */
export function formatRateLimitedRecoveryNotice(
  db: AgentDatabase,
  modelBindingJson: string | null,
  baseNotice: string,
  context?: RecommendationContext,
): string {
  if (!modelBindingJson || (baseNotice !== RATE_LIMITED_NOTICE && baseNotice !== FREE_TIER_OR_QUOTA_429_NOTICE)) {
    return baseNotice;
  }
  try {
    const binding = JSON.parse(modelBindingJson) as ModelBinding;
    const recommended = recommendRateLimitFallbackTextModel(db, binding, context);
    if (!recommended) return baseNotice;
    return `${baseNotice}备选模型「${recommended}」。`;
  } catch {
    return baseNotice;
  }
}

// 脱敏分类上游文本模型失败原因：不回显任何原文、凭据、URL 或提示词，只映射为固定分类与可操作提示。
// 优先尊重真实 HTTP 状态码与明确账户余额/欠费语义，避免孤立数字 402、免费层/当日限额误报为供应商余额不足。
export function classifyProviderFailure(
  providerError: string | undefined,
  responseStatus?: number | null,
): ClassifiedProviderFailure | null {
  const text = providerError?.trim() ?? "";
  if (text && SAFE_ERROR_TEXTS.has(text)) return null;

  // 1) 确凿 HTTP 402：归入供应商账户余额不足。
  if (responseStatus === 402) {
    return { category: "quota_exceeded", notice: PROVIDER_BALANCE_EXHAUSTED_NOTICE, balanceExhausted: true };
  }

  // 2) 优先按明确的非 402 HTTP 状态码分流，防止正文里的随机数字或无关词反向劫持分类。
  if (responseStatus === 401) {
    return { category: "auth_failed", notice: AUTH_FAILED_NOTICE };
  }
  if (responseStatus === 404) {
    return { category: "model_not_found", notice: MODEL_NOT_FOUND_NOTICE };
  }
  if (responseStatus === 413) {
    return { category: "context_too_long", notice: CONTEXT_TOO_LONG_NOTICE };
  }
  if (responseStatus === 500 || responseStatus === 502 || responseStatus === 503 || responseStatus === 504) {
    return { category: "upstream_unavailable", notice: UPSTREAM_UNAVAILABLE_NOTICE };
  }

  // 剥离 URL 再做正文兜底匹配，避免 URL 查询参数或路径片段中的数字/词（如 ?status=402 或 /payment-required）误触发状态码分类。
  const scanText = text ? text.replace(URL_IN_ERROR_TEXT_RE, "<url>") : "";

  const isFreeOrPeriodicQuota = Boolean(scanText && FREE_TIER_OR_PERIODIC_QUOTA_RE.test(scanText));
  const hasExplicitBalanceText = Boolean(scanText && PROVIDER_BALANCE_EXHAUSTED_TEXT_RE.test(scanText));
  const hasExplicitHttp402Text = responseStatus == null && Boolean(scanText && HTTP_402_STATUS_IN_TEXT_RE.test(scanText));

  // 3) 明确的账户余额/credits 耗尽（覆盖 HTTP 200 SSE 欠费帧、Anthropic HTTP 400 credit balance too low、无状态码时的显式 HTTP 402）；
  //    但免费层/当日额度提示（如 "free tier model allowance: 额度已用完，请明天再试"）绝不误判为欠费。
  if (hasExplicitHttp402Text || (!isFreeOrPeriodicQuota && hasExplicitBalanceText)) {
    return { category: "quota_exceeded", notice: PROVIDER_BALANCE_EXHAUSTED_NOTICE, balanceExhausted: true };
  }

  if (responseStatus === 429) {
    if (isFreeOrPeriodicQuota || (scanText && /billing|额度已用完|配额已用完/i.test(scanText))) {
      return { category: "quota_exceeded", notice: FREE_TIER_OR_QUOTA_429_NOTICE };
    }
    return { category: "rate_limited", notice: RATE_LIMITED_NOTICE };
  }

  if (responseStatus === 403) {
    if (scanText && CONTENT_FILTERED_TEXT_RE.test(scanText)) {
      return { category: "content_filtered", notice: CONTENT_FILTERED_NOTICE };
    }
    return { category: "auth_failed", notice: AUTH_FAILED_NOTICE };
  }

  if (responseStatus === 400) {
    if (scanText && CONTEXT_TOO_LONG_TEXT_RE.test(scanText)) {
      return { category: "context_too_long", notice: CONTEXT_TOO_LONG_NOTICE };
    }
    if (scanText && CONTENT_FILTERED_TEXT_RE.test(scanText)) {
      return { category: "content_filtered", notice: CONTENT_FILTERED_NOTICE };
    }
    if (scanText && MALFORMED_TOOL_CALL_TEXT_RE.test(scanText)) {
      return { category: "malformed_tool_call", notice: MALFORMED_TOOL_CALL_NOTICE };
    }
    if (scanText && /thought_signature/i.test(scanText)) {
      return { category: "bad_request", notice: THOUGHT_SIGNATURE_NOTICE };
    }
    return { category: "bad_request", notice: BAD_REQUEST_NOTICE };
  }

  if (!scanText) return null;

  // 4) 缺失 HTTP 状态码或 HTTP 200 载荷报错时的文本兜底分类（所有数字状态码均要求显式 HTTP/status/code/SDK 错误头语境）。
  if (isFreeOrPeriodicQuota || HTTP_429_STATUS_IN_TEXT_RE.test(scanText) || /RESOURCE_EXHAUSTED|rate[_\s-]?limit|too many requests|quota/i.test(scanText)) {
    if (isFreeOrPeriodicQuota || /billing|额度已用完|配额已用完/i.test(scanText)) {
      return { category: "quota_exceeded", notice: FREE_TIER_OR_QUOTA_429_NOTICE };
    }
    return { category: "rate_limited", notice: RATE_LIMITED_NOTICE };
  }
  if (HTTP_401_403_STATUS_IN_TEXT_RE.test(scanText) || /UNAUTHENTICATED|PERMISSION_DENIED|invalid[_\s-]?api[_\s-]?key|API key not valid|authentication failed|incorrect api key/i.test(scanText)) {
    return { category: "auth_failed", notice: AUTH_FAILED_NOTICE };
  }
  if (HTTP_404_STATUS_IN_TEXT_RE.test(scanText) || /NOT_FOUND|model[_\s-]?not[_\s-]?found|does not exist|not found for API version/i.test(scanText)) {
    return { category: "model_not_found", notice: MODEL_NOT_FOUND_NOTICE };
  }
  if (HTTP_413_STATUS_IN_TEXT_RE.test(scanText) || CONTEXT_TOO_LONG_TEXT_RE.test(scanText)) {
    return { category: "context_too_long", notice: CONTEXT_TOO_LONG_NOTICE };
  }
  if (CONTENT_FILTERED_TEXT_RE.test(scanText)) {
    return { category: "content_filtered", notice: CONTENT_FILTERED_NOTICE };
  }
  if (MALFORMED_TOOL_CALL_TEXT_RE.test(scanText)) {
    return { category: "malformed_tool_call", notice: MALFORMED_TOOL_CALL_NOTICE };
  }
  if (HTTP_400_STATUS_IN_TEXT_RE.test(scanText) || /INVALID_ARGUMENT|invalid[_\s-]?request|bad[_\s-]?request|thought_signature|reasoning_content/i.test(scanText)) {
    if (/thought_signature/i.test(scanText)) {
      return { category: "bad_request", notice: THOUGHT_SIGNATURE_NOTICE };
    }
    return { category: "bad_request", notice: BAD_REQUEST_NOTICE };
  }
  if (HTTP_5XX_STATUS_IN_TEXT_RE.test(scanText) || /UNAVAILABLE|overloaded|high demand|at capacity|server_busy|internal error|bad gateway|service unavailable/i.test(scanText)) {
    return { category: "upstream_unavailable", notice: UPSTREAM_UNAVAILABLE_NOTICE };
  }
  if (/ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|fetch failed|ended before message_stop|ended without a finish reason|finish_reason:\s*network_error|other side closed/i.test(scanText)) {
    return { category: "network_interrupted", notice: NETWORK_INTERRUPTED_NOTICE };
  }
  return null;
}

export function noticeFor(
  outcome: "completed" | "stopped" | "failed",
  abortReason: AbortReason,
  providerError: string | undefined,
  stopReason?: string,
  responseStatus?: number | null,
  toolLoop?: ToolLoopAbortContext | null,
): string | null {
  if (abortReason === "stale_continue") return "执行期间该审阅项已更新或认可版本已变化，已停止按旧版继续；请刷新工作台查看最新版本后再决定是否继续。";
  if (outcome === "stopped") return "本回合已停止；停止前已完成的事实保持不变。";
  if (abortReason === "tool_limit") return "本回合达到工具调用上限，已提前结束；已完成的交付与提案保持不变，可继续发起新请求。";
  if (abortReason === "timeout") return "本回合超过时间上限，已提前结束；已完成的交付与提案保持不变，可继续发起新请求。";
  if (abortReason === "tool_loop") {
    if (toolLoop) {
      return `本回合因「${toolLoop.toolLabel}」连续多次因同一原因（${toolLoop.reasonSummary}）失败且无新进展已中止，已提交的内容保持不变；${toolLoop.recoveryHint}`;
    }
    return "本回合因同一操作连续多次因同一原因失败且无新进展已中止，已提交的内容保持不变；请调整指令或切换模型后重试。";
  }
  if (outcome === "failed" && stopReason === "length") return "本回合输出长度达到上限，已提交的内容保持不变；请拆分任务或调大最大输出长度后重试。";
  if (outcome === "failed" && providerError === "Request timed out.") return "文本模型请求超时，消息已保留；请稍后重试，或检查网络与代理。";
  if (outcome === "failed") {
    if (providerError === "Connection error.") return "暂时无法连接文本模型，消息已保留；请稍后重试。";
    const classified = classifyProviderFailure(providerError, responseStatus);
    if (classified) return classified.notice;
    return "本回合执行失败，已提交的内容保持不变；请稍后重试。";
  }
  return null;
}

export function safeErrorText(message: string | undefined, responseStatus?: number | null): string {
  if (message !== undefined && SAFE_ERROR_TEXTS.has(message)) return message;
  const classified = classifyProviderFailure(message, responseStatus);
  return classified ? `本回合执行失败 [category=${classified.category}]` : "本回合执行失败";
}

function turnFailureDetail(epoch: number, turnElapsedMs: number | null, lastBoundary: { type: string; at: number } | null, assistantDurationMs?: number, error?: unknown): string {
  const parts = [`epoch=${epoch}`, `turnElapsedMs=${turnElapsedMs ?? "unknown"}`];
  if (lastBoundary) parts.push(`lastEvent=${lastBoundary.type}`, `sinceLastEventMs=${Math.round(performance.now() - lastBoundary.at)}`);
  if (assistantDurationMs !== undefined) parts.push(`assistantDurationMs=${assistantDurationMs}`);
  if (error instanceof Error) {
    parts.push(`errorName=${error.constructor.name}`);
    if (error.cause instanceof Error) {
      parts.push(`cause=${error.cause.constructor.name}`);
      if (error.cause.cause instanceof Error) parts.push(`cause2=${error.cause.cause.constructor.name}`);
    }
  }
  return ` (${parts.join(" ")})`;
}

export interface RunnerRecyclingOptions {
  /** 闲置多久后释放会话内存句柄；默认 10 分钟（审计第二阶段）。 */
  idleMs?: number;
  /** 空闲扫描周期，默认 60 秒；测试注入假时钟后可直接调用 sweepIdle()。 */
  sweepIntervalMs?: number;
  nowMs?: () => number;
}

export class ConversationRunnerRegistry {
  private readonly runners = new Map<string, ConversationRunner>();
  private readonly lastActivity = new Map<ConversationRunner, number>();
  private readonly recycling: Required<RunnerRecyclingOptions>;
  private readonly sweepTimer: NodeJS.Timeout;

  constructor(private readonly options: ExecutorOptions, recycling: RunnerRecyclingOptions = {}) {
    this.recycling = {
      idleMs: recycling.idleMs ?? 10 * 60_000,
      sweepIntervalMs: recycling.sweepIntervalMs ?? 60_000,
      nowMs: recycling.nowMs ?? (() => Date.now()),
    };
    // 闲置 Runner 只驻留 Pi AgentSession 内存句柄；持久状态都在数据库检查点里，
    // 回收后下一次请求照常从检查点重建会话（与服务重启同一恢复路径）。
    this.sweepTimer = setInterval(() => this.sweepIdle(), this.recycling.sweepIntervalMs);
    this.sweepTimer.unref();
  }

  for(conversationId: string): ConversationRunner {
    const existing = this.runners.get(conversationId);
    if (existing) return existing;
    const runner = new ConversationRunner(conversationId, this.options, { current: null });
    this.runners.set(conversationId, runner);
    this.lastActivity.set(runner, this.recycling.nowMs());
    return runner;
  }

  kick(conversationId: string): void {
    const runner = this.for(conversationId);
    this.lastActivity.set(runner, this.recycling.nowMs());
    runner.kick();
  }

  /** 释放闲置超时的会话 Runner，返回本次回收数量；忙碌中的 Runner 只刷新活跃时间。 */
  sweepIdle(): number {
    let disposed = 0;
    for (const [conversationId, runner] of this.runners) {
      if (runner.busy) { this.lastActivity.set(runner, this.recycling.nowMs()); continue; }
      if (this.recycling.nowMs() - (this.lastActivity.get(runner) ?? 0) < this.recycling.idleMs) continue;
      // 先摘除映射再释放：并发的 for() 会直接建新 Runner，不会把请求路由进正在关闭的实例。
      this.runners.delete(conversationId);
      this.lastActivity.delete(runner);
      void runner.dispose().catch(error => {
        process.emitWarning(`agent runner ${conversationId} 空闲回收异常: ${String(error)}`);
      });
      disposed += 1;
    }
    return disposed;
  }

  kickAllWithQueued(): void {
    const rows = this.options.db.prepare(
      "SELECT DISTINCT conversation_id FROM requests WHERE state = 'queued'",
    ).all() as { conversation_id: string }[];
    for (const row of rows) this.kick(row.conversation_id);
  }

  /** 归档会话后及时释放闲置 Runner，避免已归档会话长期占住 Pi 内存句柄。 */
  evictIfIdle(conversationId: string): void {
    const runner = this.runners.get(conversationId);
    if (!runner || runner.busy) return;
    this.runners.delete(conversationId);
    this.lastActivity.delete(runner);
    void runner.dispose().catch(error => {
      process.emitWarning(`agent runner ${conversationId} 归档释放异常: ${String(error)}`);
    });
  }

  async reloadIdleSkills(): Promise<void> {
    for (const runner of this.runners.values()) await runner.reloadSkills();
  }

  invalidateIdleSessions(): void {
    for (const runner of this.runners.values()) runner.invalidateSession();
  }

  async close(): Promise<void> {
    clearInterval(this.sweepTimer);
    await Promise.all([...this.runners.values()].map(runner => runner.dispose()));
    this.runners.clear();
    this.lastActivity.clear();
  }
}

// 服务重启后的诚实中断：running@crash 的请求标记 failed + 系统通知 + Pi 安全分支；
// queued 请求保留，由 kickAllWithQueued 继续执行。
export function recoverInterruptedRequests(db: AgentDatabase, clock: AgentClock): string[] {
  const interrupted: string[] = [];
  const rows = db.prepare("SELECT * FROM requests WHERE state = 'running' ORDER BY queue_seq ASC").all() as RequestRow[];
  for (const request of rows) {
    db.transaction(() => {
      const fresh = db.prepare("SELECT * FROM requests WHERE id = ?").get(request.id) as RequestRow | undefined;
      if (!fresh || fresh.state !== "running") return;
      markRequestTerminal(db, clock(), fresh, "failed");
      finalizeRequestMessages(db, clock(), fresh, "failed");
      markInterruptedContinuation(db, clock(), fresh.id);
      // 不伪造 toolResult，也不丢掉整条会话。下次显式请求在 Pi 原生树上从本轮开始前分支。
      const conversation = getConversation(db, fresh.owner_id, fresh.conversation_id)!;
      const checkpoint = conversation.pi_checkpoint_json ? JSON.parse(conversation.pi_checkpoint_json) as { requestId?: string; conversationId?: string; queueSeq?: number } : null;
      // 新格式的上轮检查点证明本轮尚未进入 prompt（写当前检查点是第一项历史变更之前的动作）。
      // 旧格式无法证明归属，保留恢复标记，下一请求会明确报告不能安全续接。
      const beforePrompt = checkpoint === null || (checkpoint.conversationId === fresh.conversation_id
        && checkpoint.requestId !== fresh.id && typeof checkpoint.queueSeq === "number" && checkpoint.queueSeq < fresh.queue_seq);
      db.prepare("UPDATE conversations SET pi_needs_recovery=? WHERE id=?").run(beforePrompt ? conversation.pi_needs_recovery : 1, fresh.conversation_id);
      insertMessage(db, clock(), {
        id: `ntc-${fresh.id.slice(4)}`, conversationId: fresh.conversation_id, ownerId: fresh.owner_id,
        requestId: fresh.id, role: "system_notice", kind: "notice", state: "completed",
        text: "服务重启导致本回合中断；已提交的成果保留。下一条请求会保留此前对话，从中断前的安全位置继续。",
        target: null, createdSeq: nextSeq(db, "messages", fresh.conversation_id), references: emptyReferences(),
      });
      interrupted.push(fresh.id);
    })();
  }
  return interrupted;
}
