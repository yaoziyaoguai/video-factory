import type {
  Message,
  OperationSpec,
  ProductionSpec,
  ProposalAutoEditReason,
  ProposalAutoEditState,
  ReviewConfirmation,
  RevisionRef,
  Target,
  WorkReviewConfirmation,
  StandaloneArtifactConfirmation,
} from "../../../shared/agent/generated/contracts.js";
import { sameContentSource } from "../creative-work.js";
import { stmt, type AgentDatabase } from "../db.js";
import { insertEvent } from "../event-log.js";
import {
  emptyReferences,
  getConversation,
  getMessageRow,
  getRequestRow,
  insertMessage,
  insertQueuedRequest,
  nextQueueSeq,
  nextSeq,
  stopQueuedRequest,
  touchConversation,
  type MessageRow,
  type RequestRow,
} from "../conversation-store.js";
import { AgentToolError } from "../errors.js";
import {
  formatFfmpegMemoryGuardResubmitBlockedMessage,
  type FfmpegMemoryGuardReceipt,
} from "../ffmpeg-memory-guard.js";
import { isUnverifiedRecoveryQcReceipt, parseFinishingQcReceipt, type FinishingQcReceipt } from "../finishing-qc.js";
import {
  attemptOutput,
  attemptsFor,
  findRunFfmpegMemoryGuardReceipt,
  iterateFfmpegMemoryGuardRunsForWork,
  operationsFor,
  resolveRunFinalOutput,
  snapshotFor,
  type RunRow,
} from "../production-store.js";
import { findMatchingSucceededAttempt } from "../run-output-locator.js";
import { canonicalJson, digestOf, newAgentId, type AgentClock } from "../util.js";
import { effectiveRequestedDurationSeconds, readInstructionFacts, type InstructionFacts } from "../instruction-facts.js";
import { resolveRealUserLipAuthorization } from "../lip-contract.js";
import {
  evaluateDeliveryQcFrameVerification,
  MAX_QC_INSPECT_FRAMES,
  planDeliveryQcInspectTimes,
  resolveDeliveryQcConstraints,
  type DeliveryQcConstraints,
  type DeliveryQcReport,
  type TimeRangeMs,
} from "../qc/delivery-qc.js";
import { resolveTurnEffectiveInstructionFacts } from "./turn-work-scope.js";
import {
  decisionMatchesMediaTarget,
  mergeShotDecisions,
  normalizeDecisionWindow,
  replaceShotDecisions,
  resolveActiveDecisionByScope,
  sourceWindowsOverlap,
} from "./shot-evidence-scope.js";
import { readWorkDirectorMemoryRow, type DirectorWorkMemoryPatch } from "./work-memory.js";
import { dedupeUnresolvedItems } from "../../../shared/agent/unresolved-dedup.js";

export { dedupeUnresolvedItems };

// 明确全权委托完整成片的持久主动接续状态机。
// 原则：
// 1) 仅绑定真实用户消息中的明确完整成片委托 + 指定作品 + 提案 + 获用户确认受理的运行。
// 2) 唤醒通过既有 requests 队列 + system_notice 触发，Pi 会话内走 custom message，绝不伪造用户发言或确认。
// 3) 有界单次（max_attempts = 1），幂等状态转移（CAS），重启/反复通知均不重复唤醒。
// 4) 接续回合内硬拦截一切付费/外呼/换源/确认工具，只允许基于原结果的免费本地混剪与交付。

export type ContinuationState =
  | "armed_on_proposal"
  | "waiting_for_run"
  | "enqueued"
  | "running"
  | "completed"
  | "cancelled"
  | "expired"
  | "failed";

export interface ContinuationRow {
  id: string;
  owner_id: string;
  conversation_id: string;
  work_id: string;
  source_request_id: string;
  source_message_id: string;
  source_message_seq: number;
  proposal_id: string;
  run_id: string | null;
  authorization_action_id: string | null;
  continuation_request_id: string | null;
  delivery_run_id: string | null;
  state: ContinuationState;
  attempt_count: number;
  max_attempts: number;
  delegation_json: string;
  cancel_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface ContinuationDeliveryQcVersion {
  runId: string;
  artifactId: string | null;
  revisionId: string | null;
  revisionNumber: number | null;
  defectSignature: string;
  actionableCount: number;
  blockingCount: number;
  usable: boolean;
  checkedAt: string;
}

export interface DeliveryDecision {
  verdict: "recommend" | "reject";
  revisionId: string | null;
  reason: string;
  comparedRevisionId?: string;
  unresolved: string[];
}

export interface ContinuationDeliveryQcState {
  decision?: DeliveryDecision;
  active: boolean;
  phase: "waiting_render" | "reviewing" | "waiting_reverify" | "done";
  mode?: "fix_defects" | "visual_review" | "reverify_clean" | "patch_failed_recovery";
  round: number;
  currentRunId: string;
  currentArtifactId: string | null;
  currentRevisionId: string | null;
  currentRevisionNumber: number | null;
  lastUsableVersion: ContinuationDeliveryQcVersion | null;
  runHistory: ContinuationDeliveryQcVersion[];
  checkedRunIds: string[];
  seenDefectSignatures: string[];
  attemptedPatchFingerprints: string[];
  lastFailureCause?: string | null;
  pendingPatchRunId?: string | null;
  visualInspectedRunIds?: string[];
  inspectedFrameTimesByRun?: Record<string, number[]>;
  /** 旧记录仅证明工具准备过帧。新回执由接收事件绑定到实际修订。 */
  receivedRevisionByRun?: Record<string, string>;
  /** 各运行最近一次经 recordReceivedDeliveryFrames 落库的请求 ID，用于限定同请求收图合并。 */
  receivedRequestByRun?: Record<string, string>;
  lastPatchedDefectRanges?: TimeRangeMs[];
  nextInspectTimesMs?: number[];
  supplementRoundsOnRun?: number;
  lastSupplementInspectedKey?: string;
  lastSupplementMissingCount?: number;
  latestReport?: DeliveryQcReport | null;
  status?:
    | "not_recommended"
    | "verified_local_clean"
    | "verified_after_patch"
    | "verified_with_frames"
    | "stopped_no_progress"
    | "stopped_constraint_or_permission"
    | "stopped_by_user"
    | "delivered_with_disclosures";
  stopReason?: string | null;
}

export interface ContinuationDelegationPayload {
  originalText: string;
  /** v1 兼容单次目标时长（<=120 或 null）。 */
  targetDurationSeconds: number | null;
  /** 真实明确目标总长（秒，支持 >120s 如 121/180；旧记录缺省时回退 targetDurationSeconds）。 */
  requestedDurationSeconds?: number | null;
  requiresSubtitles?: boolean;
  proposalTitle: string;
  proposalPurpose: ProductionSpec["purpose"];
  sources: Array<{ kind: string; providerId: string | null; modelId: string | null; operationId: string }>;
  allowedRevisionIds: string[];
  allowedBlobIds: string[];
  deliveryQc?: ContinuationDeliveryQcState;
  /** 纯本地完整自动成片（无付费提案）交付 QC 接续根运行 ID。 */
  localQcRootRunId?: string;
}

export type ContinuationSpeechSubtitleHandoff =
  | {
      kind: "needs_create";
      workId: string;
      source: RevisionRef;
      commandId: string;
      stylePreset: "clean_bottom";
    }
  | {
      kind: "existing_unapproved_draft";
      workId: string;
      source: RevisionRef;
      commandId: string;
      createdByContinuation: boolean;
      subtitle: { artifactId: string; revisionId: string; revisionNumber: number };
    }
  | {
      kind: "already_approved";
      workId: string;
      source: RevisionRef;
    };

export interface ContinuationAllowedRevisionAsset {
  artifactId: string;
  revisionId: string;
  digest: string;
  kind: string;
  title: string;
  blobId?: string;
  mimeType?: string;
  durationMs?: number | null;
}

export interface ContinuationAllowedBlobAsset {
  blobId: string;
  digest: string;
  mimeType: string;
  durationMs: number | null;
  candidateId?: string;
}

export interface ActiveContinuationContext {
  continuationId: string;
  workId: string;
  sourceRequestId: string;
  sourceMessageId: string;
  proposalId: string;
  triggerRunId: string;
  delegation: ContinuationDelegationPayload;
  deliveryQc?: ContinuationDeliveryQcState;
  qcConstraints?: DeliveryQcConstraints;
  allowedAssets?: {
    revisions: ContinuationAllowedRevisionAsset[];
    blobs: ContinuationAllowedBlobAsset[];
  };
}

const PROPOSAL_DISCLOSURE_SUFFIX = "\n原片取回后将自动本地剪成成片（不再重新生成素材，本地剪辑免费，对话模型调用按正常计费）。";

/** 普通自动续剪回合开放的零新增付费本地导演工具白名单（Pi 原生工具集、beforeToolCall 与业务入口共用）。 */
export const CONTINUATION_ACTIVE_TOOLS = [
  "read_run",
  "read_proposal",
  "read_work",
  "read_artifact",
  "inspect_shot_candidates",
  "update_work_memory",
  "create_subtitles",
  "edit_video",
  "render_project",
] as const;

/** 交付前自主回看与局改复校回合独立白名单（严禁继承普通续剪的 render_project / inspect_shot_candidates / update_work_memory / create_subtitles）。 */
export const QC_CONTINUATION_ACTIVE_TOOLS = [
  "read_run",
  "read_proposal",
  "read_work",
  "read_artifact",
  "review_media",
  "edit_video",
] as const;

const CONTINUATION_ACTIVE_TOOL_SET = new Set<string>(CONTINUATION_ACTIVE_TOOLS);
const QC_CONTINUATION_ACTIVE_TOOL_SET = new Set<string>(QC_CONTINUATION_ACTIVE_TOOLS);
const LOCAL_QC_CONT_ID_PREFIX = "lqc_";
const LOCAL_QC_CMD_PREFIX = "qc_cont:";

export function isContinuationActiveToolName(name: string): boolean {
  return CONTINUATION_ACTIVE_TOOL_SET.has(name) || QC_CONTINUATION_ACTIVE_TOOL_SET.has(name);
}

/** 供 executor / pi-tools 判断当前接续是否处于交付前自主回看与局改复校阶段。 */
export function isDeliveryQcContinuation(
  cont: Pick<ContinuationRow, "delegation_json"> | ActiveContinuationContext | null | undefined,
): boolean {
  if (!cont) return false;
  const qc = "delegation" in cont
    ? (cont.deliveryQc ?? cont.delegation?.deliveryQc)
    : parseDelegationPayload(cont.delegation_json)?.deliveryQc;
  return Boolean(qc?.active && (qc.phase === "reviewing" || qc.phase === "waiting_reverify"));
}

export interface ContinuationQcFrameAuth {
  visualAllowed: boolean;
  transcriptAllowed: boolean;
  outboundRestricted: boolean;
  maxFrames: number;
  reason: string;
  constraints: DeliveryQcConstraints;
}

/** 供 executor / pi-tools 核验交付前 QC 阶段是否有权抽取真实视频帧或读取转写（统一消费 resolveTurnEffectiveInstructionFacts，fail-closed）。 */
export function resolveContinuationQcFrameAuth(
  db: AgentDatabase,
  cont: Pick<ContinuationRow, "owner_id" | "conversation_id" | "work_id" | "source_message_id">
    & Partial<Pick<ContinuationRow, "source_request_id" | "source_message_seq" | "delivery_run_id" | "delegation_json" | "continuation_request_id">>,
): ContinuationQcFrameAuth {
  const turnFacts = resolveTurnEffectiveInstructionFacts(
    db,
    { ownerId: cont.owner_id, conversationId: cont.conversation_id },
    { activeContinuation: cont, targetScope: { workId: cont.work_id } },
  );
  if (turnFacts.scopeCorrupt) {
    throw new AgentToolError("TARGET_SCOPE_MISMATCH", "同轮源请求或作品归属记录冲突或损坏，无法核实交付质检切点边界。");
  }
  let explicitVisualReviewRequested = false;
  const candidateRunIds: string[] = [];
  if (cont.delivery_run_id) candidateRunIds.push(cont.delivery_run_id);
  if (cont.delegation_json) {
    try {
      const del = JSON.parse(cont.delegation_json) as ContinuationDelegationPayload;
      if (del.deliveryQc?.currentRunId) candidateRunIds.push(del.deliveryQc.currentRunId);
      if (del.localQcRootRunId) candidateRunIds.push(del.localQcRootRunId);
    } catch { /* 忽略异常载荷 */ }
  }
  for (const candRunId of candidateRunIds) {
    const r = stmt(db, "SELECT id, snapshot_id FROM production_runs WHERE id = ?").get(candRunId) as Pick<RunRow, "id" | "snapshot_id"> | undefined;
    if (!r) continue;
    try {
      const snap = snapshotFor(db, r as RunRow);
      if (snap.kind === "local" && snap.spec.autoQc === true) {
        explicitVisualReviewRequested = true;
        break;
      }
    } catch { /* 忽略异常快照 */ }
  }
  // 媒体出站权限统一消费结构化 media_outbound_policy，锁点消费结构化 director_work_memory / edit_jobs。
  const source = readSourceMessageFacts(db, cont);
  const sourceText = turnFacts.ok && source ? source.sourceMessage.text : "";
  const constraints = resolveDeliveryQcConstraints(
    db,
    { ownerId: cont.owner_id, conversationId: cont.conversation_id, workId: cont.work_id },
    sourceText,
    {
      effectiveFacts: turnFacts.facts,
      ...(cont.source_request_id ? { requestId: cont.source_request_id } : {}),
      ...(explicitVisualReviewRequested ? { explicitVisualReviewRequested: true } : {}),
    },
  );
  const activePolicy = cont.continuation_request_id
    ? getRequestRow(db, cont.owner_id, cont.continuation_request_id)?.media_outbound_policy : undefined;
  if (
    !turnFacts.ok
    || !source
    || turnFacts.facts.factsCorrupt
    || turnFacts.facts.explicitStopOrCancel
    || turnFacts.facts.watchOnly
  ) {
    return {
      visualAllowed: false,
      transcriptAllowed: false,
      outboundRestricted: true,
      maxFrames: 0,
      reason: "无法核实原委托消息或授权已失效，禁止向模型外发画面帧。",
      constraints: {
        ...constraints,
        visualFramesAllowed: false,
        transcriptAllowed: false,
        outboundRestricted: true,
        confirmFirst: true,
        factsCorrupt: Boolean(constraints.factsCorrupt || turnFacts.facts.factsCorrupt),
      },
    };
  }
  if (activePolicy === "local_only") {
    constraints.visualFramesAllowed = false;
    constraints.transcriptAllowed = false;
    constraints.outboundRestricted = true;
    constraints.reason = "本轮仅允许本地处理，未向模型发送画面或转写。";
  }
  return {
    visualAllowed: constraints.visualFramesAllowed && !constraints.outboundRestricted && !constraints.forbidsLocalCheck,
    transcriptAllowed: constraints.transcriptAllowed && !constraints.outboundRestricted && !turnFacts.facts.transcriptOutboundRestricted && !constraints.forbidsLocalCheck,
    outboundRestricted: constraints.outboundRestricted,
    maxFrames: MAX_QC_INSPECT_FRAMES,
    reason: constraints.reason,
    constraints,
  };
}

/**
 * 核实源用户消息归属（owner、会话、role='user'）与冻结指令授权事实（含完整原文摘要绑定）。
 * 归属不符返回 null；归属通过但事实缺失/损坏/摘要不符/未知版本时返回 facts: null，绝不退回原文重算。
 */
function readSourceMessageFacts(
  db: AgentDatabase,
  scope: Pick<ContinuationRow, "owner_id" | "conversation_id" | "source_message_id">,
): { sourceMessage: MessageRow; facts: InstructionFacts | null } | null {
  const sourceMessage = getMessageRow(db, scope.owner_id, scope.source_message_id);
  if (
    !sourceMessage
    || sourceMessage.owner_id !== scope.owner_id
    || sourceMessage.conversation_id !== scope.conversation_id
    || sourceMessage.role !== "user"
  ) {
    return null;
  }
  return { sourceMessage, facts: readInstructionFacts(sourceMessage) };
}

function parseDelegationPayload(raw: string): Partial<ContinuationDelegationPayload> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return parsed as Partial<ContinuationDelegationPayload>;
}

function explicitWorkIdFromMessageRow(message: Pick<MessageRow, "target_json" | "feedback_json" | "review_context_json" | "review_confirmation_json">): string | null {
  const target = message.target_json ? JSON.parse(message.target_json) as Target : null;
  if (target?.workId) return target.workId;
  const reviewContext = message.review_context_json ? JSON.parse(message.review_context_json) as { workId?: string | null } : null;
  if (reviewContext?.workId) return reviewContext.workId;
  const feedback = message.feedback_json ? JSON.parse(message.feedback_json) as { workId?: string | null } : null;
  if (feedback?.workId) return feedback.workId;
  const confirmation = message.review_confirmation_json ? JSON.parse(message.review_confirmation_json) as { workId?: string | null } : null;
  if (confirmation?.workId) return confirmation.workId;
  return null;
}

function touchedWorkIdsForRequest(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  requestId: string | null,
): Set<string> {
  const workIds = new Set<string>();
  if (!requestId) return workIds;
  const revWorks = stmt(db, `
    SELECT DISTINCT a.work_id
    FROM artifact_revisions r
    JOIN artifacts a ON a.id = r.artifact_id
    WHERE r.request_id = ? AND a.owner_id = ? AND a.conversation_id = ? AND a.work_id IS NOT NULL
  `).pluck().all(requestId, ownerId, conversationId) as string[];
  for (const id of revWorks) workIds.add(id);
  const propWorks = stmt(db, `
    SELECT DISTINCT json_extract(p.spec_json, '$.workId') AS work_id
    FROM tool_invocations ti
    JOIN proposals p ON p.id = ti.proposal_id
    WHERE ti.owner_id = ? AND ti.request_id = ? AND p.conversation_id = ?
      AND json_extract(p.spec_json, '$.workId') IS NOT NULL
  `).pluck().all(ownerId, requestId, conversationId) as string[];
  for (const id of propWorks) workIds.add(id);
  const runWorks = stmt(db, `
    SELECT DISTINCT work_id FROM production_runs
    WHERE owner_id = ? AND conversation_id = ? AND source_request_id = ? AND work_id IS NOT NULL
  `).pluck().all(ownerId, conversationId, requestId) as string[];
  for (const id of runWorks) workIds.add(id);
  const toolWorks = stmt(db, `
    SELECT DISTINCT COALESCE(json_extract(result_json, '$.workId'), json_extract(args_json, '$.workId')) AS work_id
    FROM tool_invocations
    WHERE owner_id = ? AND request_id = ? AND state = 'committed'
      AND COALESCE(json_extract(result_json, '$.workId'), json_extract(args_json, '$.workId')) IS NOT NULL
  `).pluck().all(ownerId, requestId) as string[];
  for (const id of toolWorks) {
    const exists = stmt(db, "SELECT 1 FROM works WHERE id = ? AND owner_id = ? AND conversation_id = ?")
      .get(id, ownerId, conversationId);
    if (exists) workIds.add(id);
  }
  return workIds;
}

type StoredUploadItem = { source?: { artifactId?: string; revisionId?: string }; blobId?: string };

function parseUploadItems(raw: string | null): StoredUploadItem[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as StoredUploadItem[]) : [];
  } catch {
    return [];
  }
}

// 仅在当前委托消息未自带上传且显式回指最近上传批次时，沿同会话逆序跳过纯设置/纯进度查询消息，
// 定位最近一条非空用户上传消息；必须能证明同用户、同会话、同作品，且绝不跨无关用户指令或异作品目标。
function collectRecentUserUploadBatch(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  workId: string,
  beforeSeq: number,
): Array<{ artifactId: string; revisionId: string; blobId: string | null }> {
  type PriorUserMsg = Pick<
    MessageRow,
    "id" | "created_seq" | "kind" | "text" | "instruction_facts_json" | "request_id" | "target_json" | "feedback_json" | "review_context_json" | "review_confirmation_json" | "uploads_json"
  > & { req_state: string | null; req_model_binding_json: string | null };

  const priorRows = stmt(db, `
    SELECT m.id, m.created_seq, m.kind, m.text, m.instruction_facts_json, m.request_id,
      m.target_json, m.feedback_json, m.review_context_json, m.review_confirmation_json, m.uploads_json,
      req.state AS req_state, req.model_binding_json AS req_model_binding_json
    FROM messages m
    LEFT JOIN requests req ON req.id = m.request_id
    WHERE m.owner_id = ? AND m.conversation_id = ? AND m.role = 'user' AND m.created_seq < ?
    ORDER BY m.created_seq DESC
    LIMIT 16
  `).all(ownerId, conversationId, beforeSeq) as PriorUserMsg[];

  for (const msg of priorRows) {
    const msgWorkId = explicitWorkIdFromMessageRow(msg);
    if (msgWorkId !== null && msgWorkId !== workId) break;

    const uploads = parseUploadItems(msg.uploads_json);
    if (uploads.length === 0) {
      const isPureLocalSetting = msg.kind === "chat"
        && !msg.review_confirmation_json
        && msg.req_model_binding_json === null
        && msg.req_state === "completed";
      // 冻结事实缺失/损坏时保守视作非纯进度查询，绝不越过不可读消息去抓更早上传。
      const msgFacts = readInstructionFacts(msg);
      const isStatusOnly = msg.kind === "chat"
        && !msg.review_confirmation_json
        && Boolean(msgFacts?.pureStatusInquiry);
      if (isPureLocalSetting || isStatusOnly) continue;
      // 遇到其他实质性用户指令立即停止，不跨过无关任务去抓取更早上传。
      break;
    }

    // 命中最近一条非空上传消息：必须核实全部条目归属同用户/同会话/同作品且未触及其他作品，否则保守拒绝。
    const verified: Array<{ artifactId: string; revisionId: string; blobId: string | null }> = [];
    let hasArtifactBoundToWork = false;
    let hasCrossWorkArtifact = false;
    for (const item of uploads) {
      const artifactId = item.source?.artifactId;
      const revisionId = item.source?.revisionId;
      if (!artifactId || !revisionId) continue;
      const row = stmt(db, `
        SELECT a.id AS artifact_id, r.id AS revision_id, a.work_id, json_extract(r.content_json, '$.blobId') AS blob_id
        FROM artifact_revisions r
        JOIN artifacts a ON a.id = r.artifact_id
        LEFT JOIN production_blobs b ON b.id = json_extract(r.content_json, '$.blobId') AND b.owner_id = a.owner_id
        WHERE a.id = ? AND r.id = ? AND a.owner_id = ? AND a.conversation_id = ?
          AND r.origin_kind = 'user_upload'
          AND (json_extract(r.content_json, '$.blobId') IS NULL OR (b.id IS NOT NULL AND b.purged_at IS NULL))
      `).get(artifactId, revisionId, ownerId, conversationId) as {
        artifact_id: string;
        revision_id: string;
        work_id: string | null;
        blob_id: string | null;
      } | undefined;
      if (!row) continue;
      if (row.work_id !== null && row.work_id !== workId) {
        hasCrossWorkArtifact = true;
        break;
      }
      if (row.work_id === workId) hasArtifactBoundToWork = true;
      verified.push({ artifactId: row.artifact_id, revisionId: row.revision_id, blobId: row.blob_id });
    }
    if (hasCrossWorkArtifact || verified.length === 0) break;

    const touchedWorks = touchedWorkIdsForRequest(db, ownerId, conversationId, msg.request_id);
    if ([...touchedWorks].some(id => id !== workId)) break;

    const convWorkCount = stmt(db, "SELECT COUNT(*) FROM works WHERE owner_id = ? AND conversation_id = ?")
      .pluck().get(ownerId, conversationId) as number;
    const provenSameWork = msgWorkId === workId
      || hasArtifactBoundToWork
      || touchedWorks.has(workId)
      || convWorkCount === 1;
    if (!provenSameWork) break;

    return verified;
  }
  return [];
}

// 精确冻结本委托在准备提案时刻允许复用的素材修订与 blob 白名单：
// 1) 本次提案冻结的 inputSources 与 op.inputs；
// 2) 原委托消息自身附带的上传与引用修订（或跨供应商续做显式回指时的最近同作品用户上传批次）；
// 3) 同作品已认可修订与本作品明确关联的已采用免费素材；
// 严禁把同作品未认可私有草稿、后续新版本、跨作品或他人素材自动放进白名单。
function collectAllowedWorkAssets(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  workId: string,
  sourceMessage: Pick<MessageRow, "created_seq" | "references_json" | "uploads_json">,
  sourceFacts: InstructionFacts | null,
  spec: ProductionSpec,
): { allowedRevisionIds: string[]; allowedBlobIds: string[] } {
  const revisionIds = new Set<string>();
  const blobIds = new Set<string>();
  const addRevision = (artifactId: string, revisionId: string) => {
    const row = stmt(db, `
      SELECT r.id, json_extract(r.content_json, '$.blobId') AS blob_id
      FROM artifact_revisions r
      JOIN artifacts a ON a.id = r.artifact_id
      LEFT JOIN production_blobs b ON b.id = json_extract(r.content_json, '$.blobId') AND b.owner_id = a.owner_id
      WHERE a.id = ? AND r.id = ? AND a.owner_id = ? AND a.conversation_id = ?
        AND (a.work_id IS NULL OR a.work_id = ?)
        AND (json_extract(r.content_json, '$.blobId') IS NULL OR (b.id IS NOT NULL AND b.purged_at IS NULL))
    `).get(artifactId, revisionId, ownerId, conversationId, workId) as { id: string; blob_id: string | null } | undefined;
    if (!row) return;
    revisionIds.add(row.id);
    if (row.blob_id) blobIds.add(row.blob_id);
  };
  const addBlob = (blobId: string) => {
    const row = stmt(db, `
      SELECT id FROM production_blobs
      WHERE id = ? AND owner_id = ? AND conversation_id = ? AND purged_at IS NULL
    `).get(blobId, ownerId, conversationId) as { id: string } | undefined;
    if (row) blobIds.add(row.id);
  };

  for (const source of spec.inputSources) {
    if (source.kind === "artifact_revision") addRevision(source.artifactId, source.revisionId);
  }
  for (const op of spec.operations) {
    for (const input of op.inputs) {
      if (input.kind === "artifact_revision") addRevision(input.artifactId, input.revisionId);
      else if (input.kind === "blob") addBlob(input.blobId);
    }
  }
  const msgRefs = JSON.parse(sourceMessage.references_json) as { artifacts?: { artifactId: string; revisionId: string }[] };
  for (const ref of msgRefs.artifacts ?? []) addRevision(ref.artifactId, ref.revisionId);
  const uploads = parseUploadItems(sourceMessage.uploads_json);
  for (const upload of uploads) {
    if (upload.source?.artifactId && upload.source?.revisionId) addRevision(upload.source.artifactId, upload.source.revisionId);
    if (upload.blobId) addBlob(upload.blobId);
  }
  if (uploads.length === 0) {
    for (const recent of collectRecentUserUploadBatch(db, ownerId, conversationId, workId, sourceMessage.created_seq)) {
      addRevision(recent.artifactId, recent.revisionId);
      if (recent.blobId) addBlob(recent.blobId);
    }
  }
  // 同一作品此前已认可的修订（不含未认可草稿）与本作品显式采用的免费素材
  const confirmed = stmt(db, `
    SELECT json_extract(subject_json, '$.artifactId') AS artifact_id,
      json_extract(subject_json, '$.revisionId') AS revision_id
    FROM work_review_confirmations
    WHERE owner_id = ? AND conversation_id = ? AND work_id = ?
      AND json_extract(subject_json, '$.kind') = 'artifact_revision'
    UNION ALL
    SELECT json_extract(subject_json, '$.artifactId') AS artifact_id,
      json_extract(subject_json, '$.revisionId') AS revision_id
    FROM work_stage_confirmations
    WHERE owner_id = ? AND conversation_id = ? AND work_id = ?
      AND json_extract(subject_json, '$.artifactId') IS NOT NULL
      AND json_extract(subject_json, '$.revisionId') IS NOT NULL
    LIMIT 64
  `).all(ownerId, conversationId, workId, ownerId, conversationId, workId) as { artifact_id: string | null; revision_id: string | null }[];
  for (const row of confirmed) {
    if (row.artifact_id && row.revision_id) addRevision(row.artifact_id, row.revision_id);
  }
  // 同一作品此前经用户明确授权的非 Flow 成功制作产出（排除未认可私有 delivered 草稿，且不扩大跨 run Flow 原片权限）。
  const priorAuthorizedNonFlow = stmt(db, `
    SELECT ar.artifact_id, o.output_revision_id AS revision_id
    FROM production_runs r
    JOIN authorizations auth ON auth.run_id = r.id
    JOIN production_operations o ON o.run_id = r.id
    JOIN artifact_revisions ar ON ar.id = o.output_revision_id
    WHERE r.owner_id = ? AND r.conversation_id = ? AND r.work_id = ?
      AND o.state = 'succeeded' AND o.output_revision_id IS NOT NULL
      AND ar.origin_kind = 'production_output'
      AND COALESCE(json_extract(o.spec_json, '$.model.providerId'), '') <> 'flow-browser'
    ORDER BY r.created_seq DESC, o.rowid DESC
    LIMIT 32
  `).all(ownerId, conversationId, workId) as { artifact_id: string; revision_id: string }[];
  for (const row of priorAuthorizedNonFlow) addRevision(row.artifact_id, row.revision_id);
  const imported = stmt(db, `
    SELECT DISTINCT c.imported_blob_id AS blob_id
    FROM material_candidates c
    JOIN material_search_batches b ON b.id = c.batch_id
    JOIN production_blobs pb ON pb.id = c.imported_blob_id AND pb.owner_id = c.owner_id AND pb.purged_at IS NULL
    WHERE c.owner_id = ? AND c.conversation_id = ? AND c.imported_blob_id IS NOT NULL
      AND b.work_id = ?
    LIMIT 64
  `).all(ownerId, conversationId, workId) as { blob_id: string }[];
  for (const row of imported) addBlob(row.blob_id);

  return { allowedRevisionIds: [...revisionIds], allowedBlobIds: [...blobIds] };
}

/**
 * 在 prepare_production 同一事务内调用：仅当真实用户原消息包含明确完整成片委托、
 * 作品绑定一致且提案不含最终 render 时，落库持久待接续绑定并补充提案披露。
 */
export function armProposalContinuation(
  db: AgentDatabase,
  now: string,
  params: {
    ownerId: string;
    conversationId: string;
    requestId: string;
    actionSourceMessageId: string;
    proposalId: string;
    proposalState: string;
    priceDisclosure: string;
    spec: ProductionSpec;
    replacesProposalId?: string | null;
    /** 聚合回合授权结果（含后到未消费收紧）：为 false 时仅清理被替换提案的旧续剪，绝不再为新提案挂载自动续剪。 */
    allowArm?: boolean;
  },
): { armed: boolean; updatedDisclosure?: string; continuationId?: string } {
  if (params.replacesProposalId) {
    stmt(db, `
      UPDATE director_continuations
      SET state = 'expired', cancel_reason = 'proposal_replaced', updated_at = ?
      WHERE proposal_id = ? AND state = 'armed_on_proposal'
    `).run(now, params.replacesProposalId);
  }
  if (params.allowArm === false) return { armed: false };
  if (params.spec.afterRun !== "auto_edit_draft") return { armed: false };
  if (params.proposalState !== "ready" || !params.spec.workId) return { armed: false };
  const finalOp = params.spec.operations.find(
    op => op.operationId === params.spec.finalOutput.operationId && op.outputSlot === params.spec.finalOutput.outputSlot,
  );
  // 提案最终产出本身已是 render（例如已内联完整混剪）时无需再触发二次自动剪辑。
  if (!finalOp || finalOp.kind === "render") return { armed: false };

  const sourceRequest = getRequestRow(db, params.ownerId, params.requestId);
  if (sourceRequest?.stop_requested) return { armed: false };

  const source = readSourceMessageFacts(db, {
    owner_id: params.ownerId,
    conversation_id: params.conversationId,
    source_message_id: params.actionSourceMessageId,
  });
  if (!source?.facts) {
    return { armed: false };
  }
  const { sourceMessage, facts: sourceFacts } = source;

  // 跨作品保护：如果原消息显式指向另一个作品，绝不为当前提案作品绑定自动接续。
  const explicitMsgWork = explicitWorkIdFromMessageRow(sourceMessage);
  if (explicitMsgWork !== null && explicitMsgWork !== params.spec.workId) {
    return { armed: false };
  }

  // 消费与预检、QC 同一份回合有效指令事实（含归属冲突与结构化保护检查）。
  const turnFacts = resolveTurnEffectiveInstructionFacts(
    db,
    { ownerId: params.ownerId, conversationId: params.conversationId },
    {
      requestId: params.requestId,
      actionSourceMessageId: params.actionSourceMessageId,
      targetScope: { workId: params.spec.workId },
      includeNewerUnconsumed: true,
      allowMissingInitialRow: false,
    },
  );
  if (turnFacts.scopeCorrupt || turnFacts.facts.factsCorrupt) {
    return { armed: false };
  }
  if (turnFacts.ok) {
    if (
      turnFacts.facts.watchOnly
      || turnFacts.facts.explicitStopOrCancel
      || turnFacts.facts.rawClipsOnly
      || turnFacts.facts.renderWaitKind !== "none"
    ) {
      return { armed: false };
    }
  }
  const effectiveRequiresSubtitles = turnFacts.ok
    ? Boolean(
        !turnFacts.facts.subtitleDecision.forbidsSubtitles
        && !turnFacts.facts.subtitleDecision.conflict
        && !turnFacts.facts.subtitleDecision.factsCorrupt,
      )
    : true;
  const effectiveRequestedDuration = turnFacts.ok
    ? (turnFacts.facts.requestedDurationSeconds ?? effectiveRequestedDurationSeconds(sourceFacts))
    : effectiveRequestedDurationSeconds(sourceFacts);

  const assets = collectAllowedWorkAssets(
    db,
    params.ownerId,
    params.conversationId,
    params.spec.workId,
    sourceMessage,
    sourceFacts,
    params.spec,
  );
  // 保留完整用户原话用于展示/上下文（极端超长时保留头尾）。
  const fullText = sourceMessage.text;
  const preservedOriginalText = fullText.length <= 8000
    ? fullText
    : `${fullText.slice(0, 4000)}\n…（中间省略）…\n${fullText.slice(-3600)}`;
  const payload: ContinuationDelegationPayload = {
    originalText: preservedOriginalText,
    targetDurationSeconds: sourceFacts?.targetDurationSeconds ?? null,
    requestedDurationSeconds: effectiveRequestedDuration,
    requiresSubtitles: effectiveRequiresSubtitles,
    proposalTitle: params.spec.title,
    proposalPurpose: params.spec.purpose,
    sources: params.spec.operations.map(op => ({
      kind: op.kind,
      providerId: op.model?.providerId ?? null,
      modelId: op.model?.modelId ?? null,
      operationId: op.operationId,
    })),
    allowedRevisionIds: assets.allowedRevisionIds,
    allowedBlobIds: assets.allowedBlobIds,
  };

  const existing = stmt(db, "SELECT id FROM director_continuations WHERE proposal_id = ?")
    .get(params.proposalId) as { id: string } | undefined;
  const continuationId = existing?.id ?? newAgentId("cnt");
  if (!existing) {
    stmt(db, `
      INSERT INTO director_continuations(
        id, owner_id, conversation_id, work_id, source_request_id, source_message_id, source_message_seq,
        proposal_id, run_id, authorization_action_id, continuation_request_id, delivery_run_id,
        state, attempt_count, max_attempts, delegation_json, cancel_reason, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, 'armed_on_proposal', 0, 1, ?, NULL, ?, ?)
    `).run(
      continuationId,
      params.ownerId,
      params.conversationId,
      params.spec.workId,
      params.requestId,
      sourceMessage.id,
      sourceMessage.created_seq,
      params.proposalId,
      canonicalJson(payload),
      now,
      now,
    );
  }

  // 对绑定明确完整成片委托的主提案补充简短披露（说明用途与计费边界）；前端主标识以结构化 Proposal.autoEdit 为准。
  let updatedDisclosure = params.priceDisclosure;
  if (!updatedDisclosure.includes("自动本地剪成成片")) {
    const candidate = `${updatedDisclosure}${PROPOSAL_DISCLOSURE_SUFFIX}`;
    if ([...candidate].length <= 1500) {
      updatedDisclosure = candidate;
      stmt(db, "UPDATE proposals SET price_disclosure = ? WHERE id = ?").run(updatedDisclosure, params.proposalId);
    }
  }
  return { armed: true, updatedDisclosure, continuationId };
}

/** 写入时与回查时共用的统一用户消息事实（直接传递冻结指令事实，不再在消费侧重跑正文正则）。 */
export interface ContinuationUserMessageFact {
  kind: MessageRow["kind"];
  instructionFacts: InstructionFacts | null;
  target: Target | null;
  references: { proposalIds: string[]; runIds: string[] };
  requestId?: string | null;
  state?: MessageRow["state"];
  feedback?: { workId?: string | null } | null;
  uploads?: readonly unknown[] | null;
  librarySelections?: readonly unknown[] | null;
  reviewContext?: Message["reviewContext"] | null;
  reviewConfirmation?: ReviewConfirmation | null;
}

export interface ProposalAutoEditProjection {
  autoEdit: ProposalAutoEditState;
  autoEditReason?: ProposalAutoEditReason;
}

export type ContinuationMessageDecision =
  | { effect: "preserve" }
  | { effect: "defer"; requestId: string }
  | {
      effect: "cancel";
      reason:
        | "user_cancelled_or_deferred"
        | "superseded_by_new_instruction"
        | "invalid_instruction_facts"
        | "invalid_source_message"
        | "delegation_invalid";
    };

interface ContinuationFrozenInputs {
  revisionsByArtifact: Map<string, Set<string>>;
  reviewInputByKey: Map<string, ProductionSpec["reviewInputs"][number]>;
  targetGroupId: string | null;
  targetItemId: string | null;
  runOutputRevisions: Set<string>;
}

function explicitWorkIdFromFact(fact: ContinuationUserMessageFact): string | null {
  if (fact.target?.workId) return fact.target.workId;
  if (fact.reviewContext?.workId) return fact.reviewContext.workId;
  if (fact.feedback?.workId) return fact.feedback.workId;
  if (fact.reviewConfirmation && "workId" in fact.reviewConfirmation && fact.reviewConfirmation.workId) {
    return fact.reviewConfirmation.workId;
  }
  return null;
}

function messageRowToContinuationFact(msg: MessageRow): ContinuationUserMessageFact {
  const refs = msg.references_json
    ? (JSON.parse(msg.references_json) as { proposalIds?: string[]; runIds?: string[] })
    : {};
  return {
    kind: msg.kind,
    instructionFacts: readInstructionFacts(msg),
    target: msg.target_json ? (JSON.parse(msg.target_json) as Target) : null,
    references: {
      proposalIds: Array.isArray(refs.proposalIds) ? refs.proposalIds : [],
      runIds: Array.isArray(refs.runIds) ? refs.runIds : [],
    },
    requestId: msg.request_id,
    state: msg.state,
    feedback: msg.feedback_json ? (JSON.parse(msg.feedback_json) as { workId?: string | null }) : null,
    uploads: msg.uploads_json ? (JSON.parse(msg.uploads_json) as unknown[]) : null,
    librarySelections: msg.library_selections_json ? (JSON.parse(msg.library_selections_json) as unknown[]) : null,
    reviewContext: msg.review_context_json ? (JSON.parse(msg.review_context_json) as Message["reviewContext"]) : null,
    reviewConfirmation: msg.review_confirmation_json
      ? (JSON.parse(msg.review_confirmation_json) as ReviewConfirmation)
      : null,
  };
}

/** 按需加载一次本接续冻结的输入与交付目标，在同次消息回查中跨多条消息复用。 */
function loadContinuationFrozenInputs(
  db: AgentDatabase,
  cont: Pick<ContinuationRow, "proposal_id" | "run_id" | "delegation_json">,
): ContinuationFrozenInputs {
  const revisionsByArtifact = new Map<string, Set<string>>();
  const registerRevision = (artifactId: string, revisionId: string) => {
    let set = revisionsByArtifact.get(artifactId);
    if (!set) {
      set = new Set<string>();
      revisionsByArtifact.set(artifactId, set);
    }
    set.add(revisionId);
  };

  const revisionIdsToResolve = new Set<string>();
  if (cont.delegation_json) {
    const delegation = JSON.parse(cont.delegation_json) as Partial<ContinuationDelegationPayload>;
    for (const revId of delegation.allowedRevisionIds ?? []) revisionIdsToResolve.add(revId);
  }

  const pRow = stmt(db, "SELECT spec_json FROM proposals WHERE id = ?")
    .get(cont.proposal_id) as { spec_json?: string | null } | undefined;
  const proposalSpec = pRow?.spec_json ? (JSON.parse(pRow.spec_json) as ProductionSpec) : null;

  const reviewInputByKey = new Map<string, ProductionSpec["reviewInputs"][number]>();
  if (proposalSpec) {
    for (const src of proposalSpec.inputSources ?? []) {
      if (src.kind === "artifact_revision") registerRevision(src.artifactId, src.revisionId);
    }
    for (const op of proposalSpec.operations ?? []) {
      for (const inp of op.inputs ?? []) {
        if (inp.kind === "artifact_revision") registerRevision(inp.artifactId, inp.revisionId);
        else if (inp.kind === "project_revision") {
          registerRevision(inp.projectRevision.artifactId, inp.projectRevision.revisionId);
        }
      }
    }
    for (const ri of proposalSpec.reviewInputs ?? []) {
      reviewInputByKey.set(`${ri.groupId}:${ri.itemId}`, ri);
      if (ri.source.kind === "artifact_revision") registerRevision(ri.source.artifactId, ri.source.revisionId);
    }
  }

  const runOutputRevisions = new Set<string>();
  if (cont.run_id) {
    const outs = stmt(db, `
      SELECT output_revision_id FROM production_operations
      WHERE run_id = ? AND state = 'succeeded' AND output_revision_id IS NOT NULL
    `).pluck().all(cont.run_id) as string[];
    for (const revId of outs) {
      runOutputRevisions.add(revId);
      revisionIdsToResolve.add(revId);
    }
  }

  if (revisionIdsToResolve.size > 0) {
    const rows = stmt(db, `
      SELECT id, artifact_id FROM artifact_revisions
      WHERE id IN (SELECT value FROM json_each(?))
    `).all(JSON.stringify([...revisionIdsToResolve])) as Array<{ id: string; artifact_id: string }>;
    for (const row of rows) registerRevision(row.artifact_id, row.id);
  }

  return {
    revisionsByArtifact,
    reviewInputByKey,
    targetGroupId: proposalSpec?.outputTarget?.group.mode === "existing" ? proposalSpec.outputTarget.group.groupId : null,
    targetItemId: proposalSpec?.outputTarget?.item.mode === "existing" ? proposalSpec.outputTarget.item.itemId : null,
    runOutputRevisions,
  };
}

/**
 * 核实一次纯认可（action === "approve"）是否变更了本接续冻结/依赖的输入或交付目标：
 * 复用已有来源比较（sameContentSource）与冻结修订集合，不重复扫描提案。
 */
function doesPlainApprovalChangeContinuationInputs(
  frozen: ContinuationFrozenInputs,
  confirmation: WorkReviewConfirmation | StandaloneArtifactConfirmation,
): boolean {
  if ("kind" in confirmation) {
    const known = frozen.revisionsByArtifact.get(confirmation.artifactId);
    return Boolean(known && !known.has(confirmation.revisionId));
  }

  for (const item of confirmation.items) {
    if (
      frozen.targetGroupId
      && frozen.targetItemId
      && confirmation.groupId === frozen.targetGroupId
      && item.itemId === frozen.targetItemId
    ) {
      if (item.source.kind !== "artifact_revision" || !frozen.runOutputRevisions.has(item.source.revisionId)) {
        return true;
      }
    }
    const matchedReviewInput = frozen.reviewInputByKey.get(`${confirmation.groupId}:${item.itemId}`);
    if (matchedReviewInput) {
      if (matchedReviewInput.source.kind !== item.source.kind) return true;
      if (matchedReviewInput.source.kind === "artifact_revision" && item.source.kind === "artifact_revision") {
        if (!sameContentSource(matchedReviewInput.source, item.source)) return true;
      } else if (matchedReviewInput.source.kind === "message_text" && item.source.kind === "message_text") {
        if (matchedReviewInput.source.messageId !== item.source.messageId) return true;
      }
    }
    if (item.source.kind === "artifact_revision") {
      const known = frozen.revisionsByArtifact.get(item.source.artifactId);
      if (known && !known.has(item.source.revisionId)) return true;
    }
  }
  return false;
}

/**
 * 核实某条后到用户请求是否为本接续绑定的作品新建了实质替代产出（提案、修订、生产单或剪辑建议任务）：
 * - 全部走 request_id / source_request_id 索引，避免全库扫描；
 * - 同一作品纯认可、纯只读工具、纯文本回复、独立无作品文稿及其他作品的产出均不命中。
 */
function hasWorkSubstantiveOutputForRequest(
  db: AgentDatabase,
  cont: Pick<ContinuationRow, "owner_id" | "conversation_id" | "work_id" | "proposal_id" | "run_id">,
  requestId: string,
): boolean {
  const newProposal = stmt(db, `
    SELECT 1
    FROM tool_invocations ti
    JOIN proposals p ON p.id = ti.proposal_id
    WHERE ti.owner_id = ? AND ti.request_id = ?
      AND p.conversation_id = ? AND p.id <> ?
      AND json_extract(p.spec_json, '$.workId') = ?
    LIMIT 1
  `).get(cont.owner_id, requestId, cont.conversation_id, cont.proposal_id, cont.work_id);
  if (newProposal) return true;

  const newRevision = stmt(db, `
    SELECT 1
    FROM artifact_revisions r
    JOIN artifacts a ON a.id = r.artifact_id
    WHERE r.request_id = ?
      AND a.owner_id = ? AND a.conversation_id = ?
      AND (a.work_id = ? OR json_extract(r.creation_binding_json, '$.workId') = ?)
    LIMIT 1
  `).get(requestId, cont.owner_id, cont.conversation_id, cont.work_id, cont.work_id);
  if (newRevision) return true;

  const newRun = stmt(db, `
    SELECT 1
    FROM production_runs
    WHERE owner_id = ? AND conversation_id = ? AND source_request_id = ? AND work_id = ?
      AND id <> COALESCE(?, '')
    LIMIT 1
  `).get(cont.owner_id, cont.conversation_id, requestId, cont.work_id, cont.run_id);
  if (newRun) return true;

  const newEditJob = stmt(db, `
    SELECT 1
    FROM edit_jobs
    WHERE owner_id = ? AND conversation_id = ? AND request_id = ? AND work_id = ?
    LIMIT 1
  `).get(cont.owner_id, cont.conversation_id, requestId, cont.work_id);
  return Boolean(newEditJob);
}

type ContinuationScopeRow = Pick<
  ContinuationRow,
  "owner_id" | "conversation_id" | "work_id" | "source_request_id" | "source_message_id" | "continuation_request_id" | "proposal_id" | "run_id" | "source_message_seq" | "delegation_json"
>;

/**
 * 统一的用户消息对在途接续影响判定（入库、绑定、排队、队列领取、启动、执行前、请求结束复核与重启回查共用唯一真相）：
 * - 显式指向其他作品的消息跨作品隔离（preserve）；
 * - 结构化审阅确认按按钮动作与实际来源判定（同作品纯认可且未改冻结输入 -> preserve；纯认可文案中的自定义标题不触发停手扫描）；
 * - 精确绑定本单的确认消息豁免（preserve）；
 * - 明确停手/取消/延后 -> cancel(user_cancelled_or_deferred)；
 * - 结构化明确变更（continue/uploads/librarySelections/feedback）与自由文本明确撤回旧素材授权/改指令 -> cancel(superseded_by_new_instruction)；
 * - 其他非明确冲突的自由文本聊天（不再靠白名单枚举）：
 *   关联请求仍在 queued/running 时返回 defer 延后判断；
 *   请求执行完后，仅当该请求为本作品新建了提案、修订或生产单（含剪辑建议）才判 cancel(superseded_by_new_instruction)，否则 preserve。
 */
export function classifyUserMessageForContinuation(
  db: AgentDatabase,
  cont: ContinuationScopeRow,
  fact: ContinuationUserMessageFact,
  getFrozenInputs?: () => ContinuationFrozenInputs,
): ContinuationMessageDecision {
  const explicitWorkId = explicitWorkIdFromFact(fact);
  if (explicitWorkId !== null && explicitWorkId !== cont.work_id) {
    return { effect: "preserve" };
  }

  // 结构化审阅按钮动作直接以结构化字段与实际来源为准，不对其模板文案（可能含自定义标题如“先别剪”）做自由文本取消扫描。
  if (fact.reviewConfirmation) {
    const conf = fact.reviewConfirmation;
    if ("kind" in conf) {
      if (conf.kind === "adopt_preview") {
        return { effect: "cancel", reason: "superseded_by_new_instruction" };
      }
      const frozen = getFrozenInputs ? getFrozenInputs() : loadContinuationFrozenInputs(db, cont);
      return doesPlainApprovalChangeContinuationInputs(frozen, conf)
        ? { effect: "cancel", reason: "superseded_by_new_instruction" }
        : { effect: "preserve" };
    }
    if (conf.action === "approve_and_continue" || conf.action === "finalize_video") {
      return { effect: "cancel", reason: "superseded_by_new_instruction" };
    }
    const frozen = getFrozenInputs ? getFrozenInputs() : loadContinuationFrozenInputs(db, cont);
    return doesPlainApprovalChangeContinuationInputs(frozen, conf)
      ? { effect: "cancel", reason: "superseded_by_new_instruction" }
      : { effect: "preserve" };
  }

  const facts = fact.instructionFacts;
  const isNonAcceptProposalReply = fact.references.proposalIds.includes(cont.proposal_id)
    && !(cont.run_id !== null && fact.references.runIds.includes(cont.run_id));
  const isStructuredChange = fact.reviewContext?.intent === "continue"
    || (fact.uploads && fact.uploads.length > 0)
    || (fact.librarySelections && fact.librarySelections.length > 0)
    || fact.kind === "feedback"
    || isNonAcceptProposalReply;

  // 豁免仅限已绑定 run 且同时引用该 proposalId + runId 的非取消绑定确认消息（acceptMessage 落库产物）；
  // 保持原 !cancelOrDefer 语义，仅在冻结事实有效时放行，避免缺失/坏事实绕过校验。
  if (
    facts !== null
    && !facts.cancelOrDefer
    && cont.run_id !== null
    && fact.references.proposalIds.includes(cont.proposal_id)
    && fact.references.runIds.includes(cont.run_id)
  ) {
    return { effect: "preserve" };
  }

  if (facts?.cancelOrDefer) {
    return { effect: "cancel", reason: "user_cancelled_or_deferred" };
  }

  if (isStructuredChange || facts?.explicitInstructionChange) {
    return { effect: "cancel", reason: "superseded_by_new_instruction" };
  }

  // 冻结事实缺失、损坏、原文摘要不符或版本未知时保守取消，绝不因解析失效放过真实停手或撤回授权。
  if (!facts) {
    return { effect: "cancel", reason: "invalid_instruction_facts" };
  }

  const reqId = fact.requestId ?? null;
  if (!reqId || reqId === cont.source_request_id || reqId === cont.continuation_request_id) {
    return { effect: "preserve" };
  }
  const req = stmt(db, "SELECT state FROM requests WHERE id = ? AND owner_id = ?")
    .get(reqId, cont.owner_id) as { state: RequestRow["state"] } | undefined;
  if (!req) {
    // sendNew/sendReviewConfirmation 事务内先写 messages 再写 requests；未落 requests 行时按消息入库态判断。
    return fact.state === "queued" || fact.state === "running"
      ? { effect: "defer", requestId: reqId }
      : { effect: "preserve" };
  }
  if (req.state === "queued") {
    return { effect: "defer", requestId: reqId };
  }
  if (hasWorkSubstantiveOutputForRequest(db, cont, reqId)) {
    return { effect: "cancel", reason: "superseded_by_new_instruction" };
  }
  if (req.state === "running") {
    return { effect: "defer", requestId: reqId };
  }
  return { effect: "preserve" };
}

/**
 * 统一评估自原委托消息之后的所有用户消息：
 * - 任一消息触发 cancel 时立即返回 cancel（显式停手/改指令/已有同作品产出优先级最高）；
 * - 否则若存在仍在途的待观察普通聊天请求返回 defer（可按 queue_seq 排除排在已运行接续之后的普通排队聊天，防止自锁）；
 * - 全部清白返回 preserve。
 */
export function evaluateLaterUserMessages(
  db: AgentDatabase,
  cont: ContinuationScopeRow,
  options?: { ignoreQueuedAfterSeq?: number },
): ContinuationMessageDecision {
  const source = readSourceMessageFacts(db, cont);
  if (!source?.facts) return { effect: "cancel", reason: "delegation_invalid" };
  if ("source_request_id" in cont && cont.source_request_id) {
    const srcReq = getRequestRow(db, cont.owner_id, cont.source_request_id);
    if (srcReq?.stop_requested) return { effect: "cancel", reason: "user_cancelled_or_deferred" };
  }

  // 统一消费回合范围与归属校验，避免跨作品/损坏元数据绕过保护；不再因正则空壳 delegated=false 误判失效。
  const turnFacts = resolveTurnEffectiveInstructionFacts(
    db,
    { ownerId: cont.owner_id, conversationId: cont.conversation_id },
    { activeContinuation: cont, targetScope: { workId: cont.work_id } },
  );
  if (turnFacts.scopeCorrupt || turnFacts.facts.factsCorrupt) {
    return { effect: "cancel", reason: "invalid_instruction_facts" };
  }
  if (
    !turnFacts.ok
    || turnFacts.facts.watchOnly
    || turnFacts.facts.explicitStopOrCancel
    || turnFacts.facts.rawClipsOnly
    || turnFacts.facts.renderWaitKind !== "none"
  ) {
    return { effect: "cancel", reason: "delegation_invalid" };
  }

  const laterUserMessages = stmt(db, `
    SELECT * FROM messages
    WHERE conversation_id = ? AND owner_id = ? AND role = 'user' AND created_seq > ?
    ORDER BY created_seq ASC
  `).all(cont.conversation_id, cont.owner_id, cont.source_message_seq) as MessageRow[];

  let frozenCache: ContinuationFrozenInputs | null = null;
  const getFrozenInputs = () => {
    if (!frozenCache) frozenCache = loadContinuationFrozenInputs(db, cont);
    return frozenCache;
  };
  let deferredRequestId: string | null = null;
  for (const msg of laterUserMessages) {
    const decision = classifyUserMessageForContinuation(db, cont, messageRowToContinuationFact(msg), getFrozenInputs);
    if (decision.effect === "cancel") return decision;
    if (decision.effect === "defer" && deferredRequestId === null) {
      if (options?.ignoreQueuedAfterSeq !== undefined) {
        const req = stmt(db, "SELECT state, queue_seq FROM requests WHERE id = ? AND owner_id = ?")
          .get(decision.requestId, cont.owner_id) as { state: RequestRow["state"]; queue_seq: number } | undefined;
        if (req && req.state === "queued" && req.queue_seq > options.ignoreQueuedAfterSeq) {
          continue;
        }
      }
      deferredRequestId = decision.requestId;
    }
  }
  return deferredRequestId !== null ? { effect: "defer", requestId: deferredRequestId } : { effect: "preserve" };
}

export type ContinuationFreshnessVerdict =
  | { fresh: true }
  | {
      fresh: false;
      code: "AUTHORIZATION_REQUIRED" | "STALE_REVISION";
      cancelReason: string;
      message: string;
    };

/**
 * 动态复核续剪/交付 QC 的实时基版、停手与归档状态（供延后恢复、领取、启动、工具准入与 QC 局改共用）：
 * 1) 会话已归档或源请求/接续请求已 stop_requested -> 立即取消；
 * 2) 同作品在延后期间出现更新的成片修订、更新的生产运行或更新的就绪/已受理提案（非本接续链自身产物）-> 按 superseded/STALE_REVISION 撤销旧接续/QC，绝不覆盖用户新成果。
 */
export function evaluateContinuationBaseFreshness(
  db: AgentDatabase,
  cont: Pick<
    ContinuationRow,
    "id" | "owner_id" | "conversation_id" | "work_id" | "source_request_id" | "continuation_request_id" | "proposal_id" | "run_id" | "delivery_run_id" | "delegation_json" | "created_at"
  >,
  options?: { incomingRunId?: string },
): ContinuationFreshnessVerdict {
  const conv = getConversation(db, cont.owner_id, cont.conversation_id);
  if (!conv || conv.archived_at) {
    return {
      fresh: false,
      code: "AUTHORIZATION_REQUIRED",
      cancelReason: "conversation_archived",
      message: "当前会话已归档或不存在，自动续剪/交付复校已中止。",
    };
  }
  const sourceReq = getRequestRow(db, cont.owner_id, cont.source_request_id);
  if (!sourceReq || sourceReq.stop_requested) {
    return {
      fresh: false,
      code: "AUTHORIZATION_REQUIRED",
      cancelReason: "source_request_stopped",
      message: "源请求已停止或不存在，自动续剪/交付复校已中止。",
    };
  }
  if (cont.continuation_request_id) {
    const contReq = getRequestRow(db, cont.owner_id, cont.continuation_request_id);
    if (contReq?.stop_requested) {
      return {
        fresh: false,
        code: "AUTHORIZATION_REQUIRED",
        cancelReason: "user_stopped",
        message: "当前自动续剪/交付复校请求已被用户停止，自动续剪/交付复校已中止。",
      };
    }
  }

  const del = parseDelegationPayload(cont.delegation_json);
  const qc = del?.deliveryQc;
  const knownRunIds = new Set<string>(
    [
      cont.run_id,
      cont.delivery_run_id,
      del?.localQcRootRunId,
      qc?.currentRunId,
      qc?.pendingPatchRunId,
      options?.incomingRunId,
      ...(qc?.checkedRunIds ?? []),
      ...(qc?.runHistory?.map(h => h.runId) ?? []),
    ].filter((id): id is string => typeof id === "string" && id.length > 0),
  );
  // 若传入本接续多跳 remix 链上的新到达运行，沿 remix_of_run_id 纳入中间祖先，避免误判链内自身补丁为外部取代。
  const incoming = options?.incomingRunId ?? qc?.pendingPatchRunId;
  if (incoming) {
    let curId: string | null = incoming;
    const seenChain = new Set<string>([incoming]);
    for (let depth = 0; depth < 32 && curId; depth++) {
      const row = stmt(db, "SELECT remix_of_run_id FROM production_runs WHERE id = ?")
        .get(curId) as { remix_of_run_id: string | null } | undefined;
      const parentId = row?.remix_of_run_id ?? null;
      if (!parentId || seenChain.has(parentId)) break;
      seenChain.add(parentId);
      knownRunIds.add(parentId);
      if (parentId === del?.localQcRootRunId || parentId === cont.run_id) break;
      curId = parentId;
    }
  }

  // 1) QC 当前待检成片的 artifact head 若已被非本接续链的新修订取代，必须按 STALE_REVISION 撤回旧 QC。
  if (qc?.currentArtifactId && qc?.currentRevisionId) {
    const artRow = stmt(db, `
      SELECT head_revision_id FROM artifacts
      WHERE id = ? AND owner_id = ? AND conversation_id = ?
    `).get(qc.currentArtifactId, cont.owner_id, cont.conversation_id) as { head_revision_id: string | null } | undefined;
    if (!artRow) {
      return {
        fresh: false,
        code: "STALE_REVISION",
        cancelReason: "superseded_by_new_instruction",
        message: "待复校成片产物已不存在，已安全撤销旧版交付复校。",
      };
    }
    if (artRow.head_revision_id && artRow.head_revision_id !== qc.currentRevisionId) {
      const fromKnownRun = knownRunIds.size > 0 && Boolean(
        stmt(db, `
          SELECT 1 FROM production_operations
          WHERE output_revision_id = ? AND run_id IN (SELECT value FROM json_each(?))
          LIMIT 1
        `).get(artRow.head_revision_id, JSON.stringify([...knownRunIds])),
      );
      if (!fromKnownRun) {
        return {
          fresh: false,
          code: "STALE_REVISION",
          cancelReason: "superseded_by_new_instruction",
          message: "延后期间同作品成片已更新为新版本，已安全撤销旧版交付复校，绝不覆盖用户新成果。",
        };
      }
    }
  }

  // 2) 同作品在锚点运行之后出现非本接续链的新生产/渲染运行（queued/running/succeeded）。
  // 当锚点已是具体成片渲染运行（local-qc 或已进入交付 QC / 已绑定 delivery_run_id）时，
  // 即使是同一 source_request_id 后续发起的新运行（非当前活跃接续请求自身、且不在 knownRunIds 内），也视为已取代旧运行锚点；
  // 尚未产出 delivery_run_id 的普通提案续剪保持原有 source_request_id 兼容语义。
  const anchorRunId = incoming ?? qc?.currentRunId ?? cont.delivery_run_id ?? cont.run_id;
  const strictSameSourceSupersede = isLocalQcContinuationId(cont.id) || Boolean(qc?.active || cont.delivery_run_id);
  if (anchorRunId) {
    const anchorRow = stmt(db, "SELECT rowid, created_at FROM production_runs WHERE id = ?")
      .get(anchorRunId) as { rowid: number; created_at: string } | undefined;
    if (anchorRow) {
      const newerRun = strictSameSourceSupersede
        ? (stmt(db, `
            SELECT id FROM production_runs
            WHERE owner_id = ? AND conversation_id = ? AND work_id = ?
              AND rowid > ?
              AND state IN ('queued', 'running', 'succeeded')
              AND (? = '' OR COALESCE(source_request_id, '') <> ?)
              AND id NOT IN (SELECT value FROM json_each(?))
            LIMIT 1
          `).get(
            cont.owner_id,
            cont.conversation_id,
            cont.work_id,
            anchorRow.rowid,
            cont.continuation_request_id ?? "",
            cont.continuation_request_id ?? "",
            JSON.stringify([...knownRunIds]),
          ) as { id: string } | undefined)
        : (stmt(db, `
            SELECT id FROM production_runs
            WHERE owner_id = ? AND conversation_id = ? AND work_id = ?
              AND rowid > ?
              AND state IN ('queued', 'running', 'succeeded')
              AND COALESCE(source_request_id, '') NOT IN (?, ?)
              AND id NOT IN (SELECT value FROM json_each(?))
            LIMIT 1
          `).get(
            cont.owner_id,
            cont.conversation_id,
            cont.work_id,
            anchorRow.rowid,
            cont.source_request_id,
            cont.continuation_request_id ?? "",
            JSON.stringify([...knownRunIds]),
          ) as { id: string } | undefined);
      if (newerRun) {
        return {
          fresh: false,
          code: "STALE_REVISION",
          cancelReason: "superseded_by_new_instruction",
          message: "延后期间同作品已产生新的渲染/制作运行，已安全撤销旧版自动接续/交付复校。",
        };
      }
    }
  }

  // 3) 同作品出现更新的就绪/已受理提案（非原提案、非原请求创建）。
  if (cont.proposal_id) {
    const anchorProp = stmt(db, "SELECT rowid FROM proposals WHERE id = ?")
      .get(cont.proposal_id) as { rowid: number } | undefined;
    if (anchorProp) {
      const newerProp = stmt(db, `
        SELECT p.id FROM proposals p
        WHERE p.owner_id = ? AND p.conversation_id = ?
          AND p.id <> ?
          AND p.rowid > ?
          AND p.state IN ('ready', 'accepted')
          AND json_extract(p.spec_json, '$.workId') = ?
          AND NOT EXISTS (
            SELECT 1 FROM tool_invocations ti
            WHERE ti.proposal_id = p.id AND ti.request_id = ?
          )
        LIMIT 1
      `).get(
        cont.owner_id,
        cont.conversation_id,
        cont.proposal_id,
        anchorProp.rowid,
        cont.work_id,
        cont.source_request_id,
      ) as { id: string } | undefined;
      if (newerProp) {
        return {
          fresh: false,
          code: "STALE_REVISION",
          cancelReason: "superseded_by_new_instruction",
          message: "延后期间同作品已创建新提案，已安全撤销旧版自动接续/交付复校。",
        };
      }
    }
  } else if (anchorRunId) {
    const anchorRow = stmt(db, "SELECT created_at FROM production_runs WHERE id = ?")
      .get(anchorRunId) as { created_at: string } | undefined;
    if (anchorRow) {
      const newerProp = stmt(db, `
        SELECT p.id FROM proposals p
        WHERE p.owner_id = ? AND p.conversation_id = ?
          AND p.created_at >= ?
          AND p.state IN ('ready', 'accepted')
          AND json_extract(p.spec_json, '$.workId') = ?
          AND NOT EXISTS (
            SELECT 1 FROM tool_invocations ti
            WHERE ti.proposal_id = p.id AND ti.request_id = ?
          )
        LIMIT 1
      `).get(
        cont.owner_id,
        cont.conversation_id,
        anchorRow.created_at,
        cont.work_id,
        cont.source_request_id,
      ) as { id: string } | undefined;
      if (newerProp) {
        return {
          fresh: false,
          code: "STALE_REVISION",
          cancelReason: "superseded_by_new_instruction",
          message: "延后期间同作品已创建新提案，已安全撤销旧版交付复校。",
        };
      }
    }
  }

  return { fresh: true };
}

function continuationRequestQueueSeq(db: AgentDatabase, cont: Pick<ContinuationRow, "owner_id" | "continuation_request_id">): number | undefined {
  if (!cont.continuation_request_id) return undefined;
  const row = stmt(db, "SELECT queue_seq FROM requests WHERE id = ? AND owner_id = ?")
    .get(cont.continuation_request_id, cont.owner_id) as { queue_seq: number } | undefined;
  return row?.queue_seq;
}

/**
 * 在 ProductionService.admit 同一事务内调用：用户确认提案后将待接续记录绑定到获授权的 runId。
 */
export function bindContinuationToRun(
  db: AgentDatabase,
  now: string,
  params: {
    ownerId: string;
    conversationId: string;
    workId: string;
    proposalId: string;
    runId: string;
    actionId: string;
  },
): { bound: boolean; continuationId?: string } {
  const row = stmt(db, `
    SELECT * FROM director_continuations
    WHERE proposal_id = ? AND state = 'armed_on_proposal'
  `).get(params.proposalId) as ContinuationRow | undefined;
  if (!row) return { bound: false };
  if (row.owner_id !== params.ownerId || row.conversation_id !== params.conversationId || row.work_id !== params.workId) {
    stmt(db, "UPDATE director_continuations SET state='cancelled', cancel_reason='scope_mismatch', updated_at=? WHERE id=?")
      .run(now, row.id);
    return { bound: false };
  }
  const sourceRequest = getRequestRow(db, row.owner_id, row.source_request_id);
  if (!sourceRequest || sourceRequest.stop_requested) {
    stmt(db, "UPDATE director_continuations SET state='cancelled', cancel_reason='source_request_stopped', updated_at=? WHERE id=?")
      .run(now, row.id);
    return { bound: false };
  }
  const evaluation = evaluateLaterUserMessages(db, row);
  if (evaluation.effect === "cancel") {
    stmt(db, "UPDATE director_continuations SET state='cancelled', cancel_reason=?, updated_at=? WHERE id=?")
      .run(evaluation.reason, now, row.id);
    return { bound: false };
  }
  const changed = stmt(db, `
    UPDATE director_continuations
    SET state = 'waiting_for_run', run_id = ?, authorization_action_id = ?, updated_at = ?
    WHERE id = ? AND state = 'armed_on_proposal'
  `).run(params.runId, params.actionId, now, row.id);
  return changed.changes === 1 ? { bound: true, continuationId: row.id } : { bound: false };
}

function hasContinuationTable(db: AgentDatabase): boolean {
  // 历史库迁移测试（如 v39 -> v40）在尚未执行 v43 前也会调用 insertMessage 等通用写入口；
  // 仅保留此处建表前跳过检查，不吞运行时正常 SQL 异常。
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'director_continuations'").get());
}

function sameAutoEditProjection(a: ProposalAutoEditProjection, b: ProposalAutoEditProjection): boolean {
  return a.autoEdit === b.autoEdit && a.autoEditReason === b.autoEditReason;
}

/** 将持久化的接续状态与已存原因映射为对外结构化字段（零额外表扫描；无交付单的 completed 映射为中性 completed）。 */
export function mapContinuationToAutoEditDetail(
  row: Pick<ContinuationRow, "state" | "delivery_run_id"> & { cancel_reason?: string | null },
  proposalState?: "ready" | "stale" | "expired" | "accepted",
): ProposalAutoEditProjection {
  if (row.delivery_run_id) return { autoEdit: "submitted" };
  if (row.state === "armed_on_proposal") {
    if (proposalState === "expired" || proposalState === "stale") {
      return { autoEdit: "stopped", autoEditReason: "proposal_expired" };
    }
    return { autoEdit: "planned" };
  }
  if (row.state === "waiting_for_run") return { autoEdit: "waiting" };
  if (row.state === "enqueued" || row.state === "running") return { autoEdit: "processing" };
  if (row.state === "completed") return { autoEdit: "completed" };
  if (row.state === "failed") return { autoEdit: "failed" };
  if (row.state === "expired") return { autoEdit: "stopped", autoEditReason: "proposal_expired" };
  const reason = row.cancel_reason ?? null;
  if (reason === "superseded_by_new_instruction") {
    return { autoEdit: "stopped", autoEditReason: "instruction_changed" };
  }
  if (
    reason === "user_cancelled_or_deferred"
    || reason === "user_stopped"
    || reason === "source_request_stopped"
    || reason === "run_cancelled"
  ) {
    return { autoEdit: "stopped", autoEditReason: "user_stopped" };
  }
  if (
    reason === "run_failed"
    || reason === "run_has_unknown_attempt"
    || reason === "missing_model_binding"
    || reason === "ffmpeg_memory_guard"
  ) {
    return { autoEdit: "failed" };
  }
  if (reason === "proposal_replaced" || reason === "proposal_not_ready") {
    return { autoEdit: "stopped", autoEditReason: "proposal_expired" };
  }
  return { autoEdit: "stopped" };
}

/** 将持久化的接续状态映射为对外结构化字段 Proposal.autoEdit。 */
export function mapContinuationToAutoEdit(
  row: Pick<ContinuationRow, "state" | "delivery_run_id"> & { cancel_reason?: string | null },
  proposalState?: "ready" | "stale" | "expired" | "accepted",
): ProposalAutoEditState {
  return mapContinuationToAutoEditDetail(row, proposalState).autoEdit;
}

/** 单次读取某提案的 autoEdit + autoEditReason 结构化投影（无绑定委托时返回 undefined）。 */
export function readProposalAutoEditDetail(
  db: AgentDatabase,
  proposalId: string,
  proposalState?: "ready" | "stale" | "expired" | "accepted",
): ProposalAutoEditProjection | undefined {
  if (!hasContinuationTable(db)) return undefined;
  const row = stmt(db, "SELECT state, delivery_run_id, cancel_reason FROM director_continuations WHERE proposal_id = ?")
    .get(proposalId) as Pick<ContinuationRow, "state" | "delivery_run_id" | "cancel_reason"> | undefined;
  return row ? mapContinuationToAutoEditDetail(row, proposalState) : undefined;
}

/** 单次读取某提案的 autoEdit 结构化状态（无绑定委托时返回 undefined，不写字段）。 */
export function readProposalAutoEdit(
  db: AgentDatabase,
  proposalId: string,
  proposalState?: "ready" | "stale" | "expired" | "accepted",
): ProposalAutoEditState | undefined {
  return readProposalAutoEditDetail(db, proposalId, proposalState)?.autoEdit;
}

/** 批量读取整页/多条提案的 autoEdit + autoEditReason 结构化投影（单条查询，避免 N+1）。 */
export function batchReadProposalAutoEditDetails(
  db: AgentDatabase,
  proposals: readonly { id: string; state?: "ready" | "stale" | "expired" | "accepted" }[],
): Map<string, ProposalAutoEditProjection> {
  const result = new Map<string, ProposalAutoEditProjection>();
  if (proposals.length === 0 || !hasContinuationTable(db)) return result;
  const stateById = new Map(proposals.map(p => [p.id, p.state]));
  const rows = stmt(db, `
    SELECT proposal_id, state, delivery_run_id, cancel_reason
    FROM director_continuations
    WHERE proposal_id IN (SELECT value FROM json_each(?))
  `).all(JSON.stringify([...stateById.keys()])) as {
    proposal_id: string;
    state: ContinuationState;
    delivery_run_id: string | null;
    cancel_reason: string | null;
  }[];
  for (const row of rows) {
    result.set(row.proposal_id, mapContinuationToAutoEditDetail(row, stateById.get(row.proposal_id)));
  }
  return result;
}

/** 批量读取整页/多条提案的 autoEdit 结构化状态（单条查询，避免 N+1）。 */
export function batchReadProposalAutoEdits(
  db: AgentDatabase,
  proposals: readonly { id: string; state?: "ready" | "stale" | "expired" | "accepted" }[],
): Map<string, ProposalAutoEditState> {
  const result = new Map<string, ProposalAutoEditState>();
  for (const [id, detail] of batchReadProposalAutoEditDetails(db, proposals)) {
    result.set(id, detail.autoEdit);
  }
  return result;
}

function emitProposalAutoEditChanged(db: AgentDatabase, now: string, proposalId: string): void {
  const proposal = stmt(db, "SELECT id, owner_id, conversation_id, revision FROM proposals WHERE id = ?")
    .get(proposalId) as { id: string; owner_id: string; conversation_id: string; revision: number } | undefined;
  if (!proposal) return;
  const nextRevision = proposal.revision + 1;
  stmt(db, "UPDATE proposals SET revision = ?, updated_at = ? WHERE id = ?").run(nextRevision, now, proposalId);
  insertEvent(db, now, {
    ownerId: proposal.owner_id,
    conversationId: proposal.conversation_id,
    kind: "proposal.changed",
    entityId: proposal.id,
    entityVersion: nextRevision,
  });
}

/**
 * 原子清理被覆盖或已终止接续/QC 遗留的 `queued` 排队请求及其对应 `system_notice` 消息：
 * 仅作用于 `state = 'queued'` 的旧请求（不干扰 `running` 或终态请求，也不递归改写 `director_continuations`），
 * 同步更新关联消息状态、递增版本号并写入 `message.changed` 事件，杜绝孤儿排队请求。
 */
function stopPendingQueuedContinuationRequest(
  db: AgentDatabase,
  now: string,
  requestId: string | null | undefined,
): void {
  const trimmed = requestId?.trim();
  if (!trimmed) return;
  const reqRow = stmt(db, `
    SELECT id, conversation_id, owner_id, message_id, state
    FROM requests
    WHERE id = ?
  `).get(trimmed) as {
    id: string;
    conversation_id: string;
    owner_id: string;
    message_id: string;
    state: string;
  } | undefined;
  if (!reqRow || reqRow.state !== "queued") return;
  stmt(db, "UPDATE requests SET state = 'stopped', updated_at = ? WHERE id = ? AND state = 'queued'")
    .run(now, trimmed);
  const queuedMsgs = stmt(db, `
    SELECT id, conversation_id, owner_id
    FROM messages
    WHERE (request_id = ? OR id = ?) AND state = 'queued'
  `).all(trimmed, reqRow.message_id) as Array<{ id: string; conversation_id: string; owner_id: string }>;
  if (queuedMsgs.length > 0) {
    stmt(db, `
      UPDATE messages
      SET state = 'stopped', revision = revision + 1, updated_at = ?
      WHERE (request_id = ? OR id = ?) AND state = 'queued'
    `).run(now, trimmed, reqRow.message_id);
    for (const msg of queuedMsgs) {
      const revRow = stmt(db, "SELECT revision FROM messages WHERE id = ?")
        .get(msg.id) as { revision: number } | undefined;
      if (revRow) {
        insertEvent(db, now, {
          conversationId: msg.conversation_id,
          ownerId: msg.owner_id,
          kind: "message.changed",
          entityId: msg.id,
          entityVersion: revRow.revision,
        });
      }
    }
  }
}

function cancelContinuationRowAndNotify(
  db: AgentDatabase,
  now: string,
  row: Pick<ContinuationRow, "id" | "owner_id" | "proposal_id" | "state" | "delivery_run_id" | "cancel_reason" | "continuation_request_id"> & Partial<Pick<ContinuationRow, "delegation_json" | "run_id">>,
  reason: string,
  overrideDelegationJson?: string,
): void {
  const prev = mapContinuationToAutoEditDetail(row);
  let storedContinuationRequestId: string | null | undefined = row.continuation_request_id;
  const stopQc = (raw: string | undefined): string | undefined => {
    if (!raw) return undefined;
    const del = parseDelegationPayload(raw);
    if (!del?.deliveryQc) return raw;
    return canonicalJson({
      ...del,
      deliveryQc: {
        ...del.deliveryQc,
        active: false,
        phase: "done" as const,
        status: reason === "ffmpeg_memory_guard" ? ("stopped_no_progress" as const) : ("stopped_by_user" as const),
        stopReason: reason,
      },
    });
  };
  if (isLocalQcContinuationId(row.id)) {
    const rootRunId = (row.delegation_json ? parseDelegationPayload(row.delegation_json)?.localQcRootRunId : undefined) ?? row.run_id;
    const full = rootRunId ? readLocalQcContinuationForRoot(db, rootRunId) : undefined;
    if (full) {
      storedContinuationRequestId = full.continuation_request_id;
      updateStoredContinuation(db, now, full, {
        state: "cancelled",
        cancel_reason: reason,
        delegation_json: overrideDelegationJson ?? stopQc(full.delegation_json) ?? full.delegation_json,
      });
    }
  } else {
    const nextDel = overrideDelegationJson ?? (reason === "ffmpeg_memory_guard" ? stopQc(row.delegation_json) : undefined);
    if (nextDel !== undefined) {
      stmt(db, "UPDATE director_continuations SET state='cancelled', cancel_reason=?, delegation_json=?, updated_at=? WHERE id=?")
        .run(reason, nextDel, now, row.id);
    } else {
      stmt(db, "UPDATE director_continuations SET state='cancelled', cancel_reason=?, updated_at=? WHERE id=?")
        .run(reason, now, row.id);
    }
    const next = mapContinuationToAutoEditDetail({
      state: "cancelled",
      delivery_run_id: row.delivery_run_id,
      cancel_reason: reason,
    });
    if (!sameAutoEditProjection(prev, next)) {
      emitProposalAutoEditChanged(db, now, row.proposal_id);
    }
  }
  stopPendingQueuedContinuationRequest(db, now, row.continuation_request_id);
  if (storedContinuationRequestId && storedContinuationRequestId !== row.continuation_request_id) {
    stopPendingQueuedContinuationRequest(db, now, storedContinuationRequestId);
  }
}

export function hasWaitingContinuationForRun(db: AgentDatabase, runId: string): boolean {
  if (!hasContinuationTable(db)) return false;
  return Boolean(
    stmt(db, "SELECT 1 FROM director_continuations WHERE run_id = ? AND state = 'waiting_for_run' LIMIT 1").get(runId),
  );
}

/** 取消绑定到指定 run 的待接续记录；若已入队且尚未开始运行，一并停止对应排队请求。 */
export function cancelContinuationForRun(db: AgentDatabase, now: string, runId: string, reason: string): boolean {
  if (!hasContinuationTable(db)) return false;
  const row = stmt(db, `
    SELECT * FROM director_continuations
    WHERE run_id = ? AND state IN ('waiting_for_run', 'enqueued', 'running')
  `).get(runId) as ContinuationRow | undefined;
  if (!row) return false;
  cancelContinuationRowAndNotify(db, now, row, reason);
  return true;
}

export interface RootUserDelegation {
  sourceRequestId: string;
  sourceMessageId: string;
}

type RequestDelegationResolution =
  | { kind: "resolved"; delegation: RootUserDelegation }
  | { kind: "unresolved_continuation" }
  | { kind: "none" };

function delegationOf(cont: Pick<ContinuationRow, "source_request_id" | "source_message_id">): RootUserDelegation {
  return { sourceRequestId: cont.source_request_id, sourceMessageId: cont.source_message_id };
}

function listActiveContinuationsForScope(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  workId?: string,
): ContinuationRow[] {
  const active = (workId
    ? stmt(db, `SELECT * FROM director_continuations WHERE conversation_id = ? AND owner_id = ? AND work_id = ? AND state IN ('armed_on_proposal', 'waiting_for_run', 'enqueued', 'running')`)
        .all(conversationId, ownerId, workId)
    : stmt(db, `SELECT * FROM director_continuations WHERE conversation_id = ? AND owner_id = ? AND state IN ('armed_on_proposal', 'waiting_for_run', 'enqueued', 'running')`)
        .all(conversationId, ownerId)) as ContinuationRow[];
  const localReqs = stmt(db, `
    SELECT id FROM requests
    WHERE conversation_id = ? AND owner_id = ? AND state IN ('queued', 'running') AND command_id LIKE 'qc_cont:%'
  `).pluck().all(conversationId, ownerId) as string[];
  for (const reqId of localReqs) {
    const localCont = findLocalQcContinuationByRequestId(db, reqId);
    if (
      localCont
      && (!workId || localCont.work_id === workId)
      && (localCont.state === "enqueued" || localCont.state === "running" || localCont.state === "waiting_for_run")
    ) {
      active.push(localCont);
    }
  }
  return active;
}

function resolveRequestDelegation(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  request: { requestId: string; messageId?: string | null },
  visited: Set<string>,
): RequestDelegationResolution {
  if (!request.requestId) return { kind: "none" };
  if (visited.has(`req:${request.requestId}`)) return { kind: "unresolved_continuation" };
  visited.add(`req:${request.requestId}`);

  const activeCont = getContinuationForRequest(db, request.requestId);
  if (activeCont && activeCont.owner_id === scope.ownerId && activeCont.conversation_id === scope.conversationId) {
    return { kind: "resolved", delegation: delegationOf(activeCont) };
  }

  const req = getRequestRow(db, scope.ownerId, request.requestId);
  if (req && req.conversation_id === scope.conversationId) {
    if (req.command_id.startsWith("cont:") || req.command_id.startsWith("cont-qc:")) {
      const contId = req.command_id.startsWith("cont:") ? req.command_id.slice(5) : (req.command_id.split(":")[1] ?? "");
      const row = contId && hasContinuationTable(db)
        ? (stmt(db, "SELECT source_request_id, source_message_id FROM director_continuations WHERE id = ? AND owner_id = ? AND conversation_id = ? LIMIT 1")
            .get(contId, scope.ownerId, scope.conversationId) as Pick<ContinuationRow, "source_request_id" | "source_message_id"> | undefined)
        : undefined;
      return row ? { kind: "resolved", delegation: delegationOf(row) } : { kind: "unresolved_continuation" };
    }
    if (req.command_id.startsWith(LOCAL_QC_CMD_PREFIX)) {
      const rootRunId = req.command_id.split(":")[1];
      const rootRun = rootRunId
        ? (stmt(db, "SELECT * FROM production_runs WHERE id = ? AND owner_id = ? AND conversation_id = ? LIMIT 1")
            .get(rootRunId, scope.ownerId, scope.conversationId) as RunRow | undefined)
        : undefined;
      const origin = rootRun ? resolveRootUserDelegationForRun(db, rootRun, visited) : null;
      return origin ? { kind: "resolved", delegation: origin } : { kind: "unresolved_continuation" };
    }
  }

  const messageId = request.messageId ?? req?.message_id ?? null;
  return messageId
    ? { kind: "resolved", delegation: { sourceRequestId: request.requestId, sourceMessageId: messageId } }
    : { kind: "none" };
}

/** 解析当前请求对应的真实源用户委托；续剪/QC 请求仅回溯真实原委托并做环检，解析失败绝不回退自身。 */
export function resolveRootUserDelegationForRequest(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  request: { requestId: string; messageId?: string | null },
  visited = new Set<string>(),
): RootUserDelegation | null {
  const res = resolveRequestDelegation(db, scope, request, visited);
  return res.kind === "resolved" ? res.delegation : null;
}

/** 复用快照 requestSource 与既有接续绑定解析运行所属真实源用户委托（不沿 remix_of_run_id 跨新轮继承旧委托）。 */
export function resolveRootUserDelegationForRun(
  db: AgentDatabase,
  run: Pick<RunRow, "id" | "owner_id" | "conversation_id" | "work_id" | "snapshot_id" | "proposal_id" | "source_request_id">,
  visited = new Set<string>(),
): RootUserDelegation | null {
  if (visited.has(`run:${run.id}`)) return null;
  visited.add(`run:${run.id}`);

  if (run.proposal_id !== null) {
    const cont = hasContinuationTable(db) ? (getContinuationForRun(db, run.id) ?? getContinuationForProposal(db, run.proposal_id)) : undefined;
    if (cont && cont.owner_id === run.owner_id && cont.conversation_id === run.conversation_id) return delegationOf(cont);
    const inv = stmt(db, "SELECT request_id FROM tool_invocations WHERE owner_id = ? AND proposal_id = ? AND state = 'committed' ORDER BY created_at ASC LIMIT 1")
      .get(run.owner_id, run.proposal_id) as { request_id: string } | undefined;
    return inv ? resolveRootUserDelegationForRequest(db, { ownerId: run.owner_id, conversationId: run.conversation_id }, { requestId: inv.request_id }, visited) : null;
  }

  let reqSource: { requestId?: string; messageId?: string } | undefined;
  try {
    const snap = snapshotFor(db, run as RunRow);
    if (snap.kind === "local") reqSource = snap.spec.requestSource;
  } catch { /* 忽略异常快照，回退 source_request_id */ }
  const reqId = reqSource?.requestId || run.source_request_id;
  if (reqId) {
    const resolved = resolveRootUserDelegationForRequest(
      db,
      { ownerId: run.owner_id, conversationId: run.conversation_id },
      { requestId: reqId, messageId: reqSource?.messageId ?? null },
      visited,
    );
    if (resolved) return resolved;
  }
  const byDelivery = hasContinuationTable(db)
    ? (stmt(db, "SELECT source_request_id, source_message_id FROM director_continuations WHERE delivery_run_id = ? AND owner_id = ? AND conversation_id = ? LIMIT 1")
        .get(run.id, run.owner_id, run.conversation_id) as Pick<ContinuationRow, "source_request_id" | "source_message_id"> | undefined)
    : undefined;
  return byDelivery ? delegationOf(byDelivery) : null;
}

/** 流式逐行核对同作品 + 同一源用户委托是否已发生 Linux 本地 ffmpeg 内存熔断（无 LIMIT 截断、无 LIKE 证据；断链续剪保守阻断）。 */
export function findSameDelegationFfmpegMemoryGuardTrip(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string; workId: string },
  request: { requestId: string; messageId?: string | null },
): { run: RunRow; receipt: FfmpegMemoryGuardReceipt; delegation: RootUserDelegation | null } | null {
  const resolved = resolveRequestDelegation(db, scope, request, new Set<string>());
  if (resolved.kind === "none") return null;
  for (const { run, receipt } of iterateFfmpegMemoryGuardRunsForWork(db, scope)) {
    if (resolved.kind === "unresolved_continuation") return { run, receipt, delegation: null };
    const origin = resolveRootUserDelegationForRun(db, run);
    if (origin && origin.sourceRequestId === resolved.delegation.sourceRequestId && origin.sourceMessageId === resolved.delegation.sourceMessageId) {
      return { run, receipt, delegation: resolved.delegation };
    }
  }
  return null;
}

function hasContinuationMemoryGuardTrip(
  db: AgentDatabase,
  cont: Pick<ContinuationRow, "owner_id" | "conversation_id" | "work_id" | "source_request_id" | "source_message_id">,
): boolean {
  return Boolean(findSameDelegationFfmpegMemoryGuardTrip(
    db,
    { ownerId: cont.owner_id, conversationId: cont.conversation_id, workId: cont.work_id },
    { requestId: cont.source_request_id, messageId: cont.source_message_id },
  ));
}

/** 某运行因 Linux 本地 ffmpeg 内存熔断终结时，复用既有取消步骤中止同作品同源委托下仍活跃的自动续剪/QC。 */
export function cancelContinuationsOnFfmpegMemoryGuard(db: AgentDatabase, now: string, run: RunRow): number {
  if (!hasContinuationTable(db) || run.state !== "failed" || !findRunFfmpegMemoryGuardReceipt(db, run.id)) return 0;
  const origin = resolveRootUserDelegationForRun(db, run);
  let cancelled = 0;
  for (const row of listActiveContinuationsForScope(db, run.owner_id, run.conversation_id, run.work_id)) {
    const matched = row.run_id === run.id
      || row.delivery_run_id === run.id
      || (origin !== null && row.source_request_id === origin.sourceRequestId && row.source_message_id === origin.sourceMessageId);
    if (!matched) continue;
    cancelContinuationRowAndNotify(db, now, row, "ffmpeg_memory_guard");
    cancelled += 1;
  }
  return cancelled;
}

/**
 * 新用户消息落库时（conversation-store.insertMessage 同事务内）调用：
 * 与绑定/排队/启动/执行前/重启回查共用同一份消息事实与 classifyUserMessageForContinuation 判定。
 */
export function handleUserMessageForContinuations(
  db: AgentDatabase,
  now: string,
  input: {
    ownerId: string;
    conversationId: string;
  } & ContinuationUserMessageFact,
): void {
  if (!hasContinuationTable(db)) return;
  const active = listActiveContinuationsForScope(db, input.ownerId, input.conversationId);
  if (active.length === 0) return;

  for (const cont of active) {
    const decision = classifyUserMessageForContinuation(db, cont, input);
    if (decision.effect !== "cancel") continue;
    cancelContinuationRowAndNotify(db, now, cont, decision.reason);
  }
}

/** 停止原委托请求或停止接续请求时，同步取消相关待接续状态。 */
export function handleRequestStopForContinuations(db: AgentDatabase, now: string, requestId: string): void {
  if (!hasContinuationTable(db)) return;
  const localStopped = findLocalQcContinuationByRequestId(db, requestId);
  if (localStopped && (localStopped.state === "enqueued" || localStopped.state === "running")) {
    cancelContinuationRowAndNotify(db, now, localStopped, "user_stopped");
  }
  const affected = stmt(db, `
    SELECT id, proposal_id, state, delivery_run_id, cancel_reason, source_request_id, continuation_request_id
    FROM director_continuations
    WHERE (source_request_id = ? AND state = 'armed_on_proposal')
       OR (continuation_request_id = ? AND state IN ('enqueued', 'running'))
  `).all(requestId, requestId) as Pick<
    ContinuationRow,
    "id" | "proposal_id" | "state" | "delivery_run_id" | "cancel_reason" | "source_request_id" | "continuation_request_id"
  >[];
  if (affected.length === 0) return;
  stmt(db, `
    UPDATE director_continuations
    SET state = 'cancelled', cancel_reason = 'source_request_stopped', updated_at = ?
    WHERE source_request_id = ? AND state = 'armed_on_proposal'
  `).run(now, requestId);
  stmt(db, `
    UPDATE director_continuations
    SET state = 'cancelled', cancel_reason = 'user_stopped', updated_at = ?
    WHERE continuation_request_id = ? AND state IN ('enqueued', 'running')
  `).run(now, requestId);
  for (const row of affected) {
    const reason = row.source_request_id === requestId && row.state === "armed_on_proposal"
      ? "source_request_stopped"
      : "user_stopped";
    if (!sameAutoEditProjection(
      mapContinuationToAutoEditDetail(row),
      mapContinuationToAutoEditDetail({ state: "cancelled", delivery_run_id: row.delivery_run_id, cancel_reason: reason }),
    )) {
      emitProposalAutoEditChanged(db, now, row.proposal_id);
    }
  }
}

export interface EnqueuedContinuation {
  conversationId: string;
  continuationId: string;
  requestId: string;
}

/** 统计批次运行中实际保留的成功产出、失败与未提交项，以及质量检查警告，用于部分失败/质量异常的受控恢复。 */
function inspectRunRecoveryFacts(db: AgentDatabase, runId: string, ownerId: string): {
  succeededCount: number;
  failedCount: number;
  unsubmittedCount: number;
  hasUnknownAttempt: boolean;
  qcWarningCount: number;
} {
  const ops = stmt(db, `
    SELECT o.id, o.state, o.output_blob_id, b.digest AS output_blob_digest, b.purged_at
    FROM production_operations o
    LEFT JOIN production_blobs b ON b.id = o.output_blob_id AND b.owner_id = ?
    WHERE o.run_id = ?
  `).all(ownerId, runId) as Array<{ id: string; state: "pending" | "running" | "succeeded" | "failed" | "cancelled"; output_blob_id: string | null; output_blob_digest: string | null; purged_at: string | null }>;
  const attempts = attemptsFor(db, runId);
  const hasUnknownAttempt = attempts.some(a => a.state === "unknown");
  let succeededCount = 0;
  let failedCount = 0;
  let unsubmittedCount = 0;
  let qcWarningCount = 0;
  for (const op of ops) {
    const opAttempts = attempts.filter(a => a.operation_id === op.id);
    if (op.state === "succeeded" && op.output_blob_id && op.purged_at === null) {
      succeededCount += 1;
      const matched = findMatchingSucceededAttempt({
        runId,
        operationId: op.id,
        operationState: op.state,
        outputBlobId: op.output_blob_id,
        outputBlobDigest: op.output_blob_digest,
        attempts: opAttempts,
        readAttemptOutput: attemptId => attemptOutput(db, attemptId),
      });
      const qc = matched.attemptOutput?.detail ? parseFinishingQcReceipt(matched.attemptOutput.detail) : null;
      if (qc?.warnings?.length) qcWarningCount += qc.warnings.length;
    } else if (op.state === "failed") {
      failedCount += 1;
    } else if (op.state === "cancelled" || op.state === "pending") {
      const submitted = opAttempts.some(a => a.phase !== "prepared");
      if (!submitted) unsubmittedCount += 1;
      else failedCount += 1;
    }
  }
  return { succeededCount, failedCount, unsubmittedCount, hasUnknownAttempt, qcWarningCount };
}

/**
 * 在 ProductionWorker.refresh 将运行提交到终态的同一 SQLite 事务内调用（也可由重启恢复幂等调用）。
 * - cancelled：始终取消待接续（尊重用户停止）。
 * - failed：若存在已保留成功产出或本委托原范围内预先授权的可用素材（且无 unknown 未决尝试），
 *   唤醒单次受控恢复接续回合（仅用已有素材续剪或向用户返回可操作下一步，绝不悄悄重发或填空白）；否则取消待接续。
 * - succeeded：复核全部安全与边界条件后，原子写入 system_notice + 排队请求，状态 CAS 推进到 enqueued。
 */
export function enqueueContinuationOnRunTerminal(
  db: AgentDatabase,
  now: string,
  run: RunRow,
  outputRevisions: readonly RevisionRef[],
): EnqueuedContinuation | null {
  if (!hasContinuationTable(db)) return null;
  if (run.state === "cancelled") {
    cancelContinuationForRun(db, now, run.id, "run_cancelled");
    return null;
  }
  if (run.state === "failed" && findRunFfmpegMemoryGuardReceipt(db, run.id)) {
    cancelContinuationForRun(db, now, run.id, "ffmpeg_memory_guard");
    return null;
  }
  if (run.state !== "succeeded" && run.state !== "failed") {
    cancelContinuationForRun(db, now, run.id, "run_failed");
    return null;
  }
  const cont = stmt(db, `
    SELECT * FROM director_continuations
    WHERE run_id = ? AND state = 'waiting_for_run'
  `).get(run.id) as ContinuationRow | undefined;
  if (!cont) return null;

  const failGuard = (reason: string): null => {
    const updated = stmt(db, "UPDATE director_continuations SET state='cancelled', cancel_reason=?, updated_at=? WHERE id=? AND state='waiting_for_run'")
      .run(reason, now, cont.id);
    if (updated.changes === 1) {
      emitProposalAutoEditChanged(db, now, cont.proposal_id);
    }
    return null;
  };

  if (cont.attempt_count >= cont.max_attempts || cont.continuation_request_id !== null) {
    return null;
  }
  if (cont.owner_id !== run.owner_id || cont.conversation_id !== run.conversation_id || cont.work_id !== run.work_id) {
    return failGuard("scope_mismatch");
  }

  const recoveryFacts = inspectRunRecoveryFacts(db, run.id, cont.owner_id);
  const isPartialFailureRecovery = run.state === "failed";
  if (isPartialFailureRecovery) {
    if (recoveryFacts.hasUnknownAttempt) {
      return failGuard("run_has_unknown_attempt");
    }
    const existingAllowed = readContinuationAllowedAssets(db, cont);
    const hasPreAuthorizedMedia = existingAllowed.revisions.some(r => Boolean(r.blobId)) || existingAllowed.blobs.length > 0;
    if (recoveryFacts.succeededCount === 0 && !hasPreAuthorizedMedia) {
      return failGuard("run_failed");
    }
  }

  const conv = getConversation(db, cont.owner_id, cont.conversation_id);
  if (!conv || conv.archived_at) return failGuard("conversation_archived");

  const sourceRequest = getRequestRow(db, cont.owner_id, cont.source_request_id);
  if (!sourceRequest || sourceRequest.stop_requested || !sourceRequest.model_binding_json) {
    return failGuard(!sourceRequest || sourceRequest.stop_requested ? "source_request_stopped" : "missing_model_binding");
  }
  const source = readSourceMessageFacts(db, cont);
  if (!source?.facts) {
    return failGuard("delegation_invalid");
  }
  const { sourceMessage } = source;
  if (run.proposal_id) {
    const auth = stmt(db, "SELECT 1 FROM authorizations WHERE run_id = ? AND proposal_id = ? LIMIT 1")
      .get(run.id, cont.proposal_id);
    if (!auth) return failGuard("missing_authorization");
  }
  // 仅拦截仍在排队/运行/待用户确认的剪辑建议；历史已 failed 的旧 edit_jobs 不永久阻断后续明确委托。
  const pendingEditJob = stmt(db, `
    SELECT 1 FROM edit_jobs
    WHERE work_id = ? AND state IN ('queued','running','ready')
    LIMIT 1
  `).get(cont.work_id);
  if (pendingEditJob) return failGuard("edit_job_pending");

  const evaluation = evaluateLaterUserMessages(db, cont);
  if (evaluation.effect === "cancel") return failGuard(evaluation.reason);
  // 存在仍在执行的非明确冲突后到普通消息：延后判断，保持 waiting_for_run，待该请求结束后统一复核有无同作品替代产出。
  if (evaluation.effect === "defer") return null;

  const speechSubtitleHandoff = !isPartialFailureRecovery
    ? resolveContinuationSpeechSubtitleTarget(db, cont, { allowWaitingOrEnqueued: true })
    : null;
  const requestId = newAgentId("req");
  const noticeMessageId = newAgentId("msg");
  const noticeText = isPartialFailureRecovery
    ? `“${run.title}”部分未完成（已保留 ${recoveryFacts.succeededCount} 项产出，${recoveryFacts.failedCount} 项失败，${recoveryFacts.unsubmittedCount} 项未提交）；正在按原委托核对已有素材与预先授权候选，不再重发付费生成，也不用空白画面填补。`
    : speechSubtitleHandoff?.kind === "needs_create"
      ? `“${run.title}”配音已完成，正在本地生成同步字幕草稿供你核对认可（不再重新生成配音，本地识音免费）。`
      : speechSubtitleHandoff?.kind === "existing_unapproved_draft"
        ? `“${run.title}”配音与同步字幕草稿已就绪，请核对并认可后继续完成成片。`
        : `“${run.title}”原片已取回，正在自动本地剪成成片（不再重新生成素材，本地剪辑免费，对话模型调用按正常计费）。`;
  // 直接读真实原消息全文，确保尾部强约束不被截断；长目标显式传递真实总长并如实披露单次本地渲染 120s 硬边界。
  const originalRequestText = sourceMessage.text;
  const requestedDurationSeconds = effectiveRequestedDurationSeconds(source.facts);
  const durationGuidanceLines = requestedDurationSeconds === null
    ? []
    : requestedDurationSeconds > 120
      ? [
          `原委托明确目标总长：${requestedDurationSeconds} 秒（注意：单次本地渲染硬上限为 120 秒，单次 render_project 不能超过 120 秒，严禁虚称单次渲染可产出超 120 秒成片；请如实披露单次 120 秒硬边界，按分段产出或待用户确认缩短至 ≤120 秒后再渲染）。`,
        ]
      : [`原委托明确目标总长：${requestedDurationSeconds} 秒。`];
  const promptText = isPartialFailureRecovery
    ? [
        `[frame-system-continuation] 批次运行部分失败/拒单后的受控恢复接续（非用户新发言，不代表新的付费、隐私或内容认可）。`,
        `绑定作品 workId=${cont.work_id}，触发运行 runId=${run.id}（state=failed，已保留 ${recoveryFacts.succeededCount} 项成功产出，${recoveryFacts.failedCount} 项失败，${recoveryFacts.unsubmittedCount} 项未提交），原提案 proposalId=${cont.proposal_id}，原委托消息 sourceMessageId=${cont.source_message_id}。`,
        ...durationGuidanceLines,
        `原委托全文：${originalRequestText}`,
        `请先调用 read_run(runId="${run.id}") 核对 continuity.preservedOutputs、continuity.replaceableGaps（含失败/未提交原因与 sameWorkAlternatives）和本次允许清单 allowedAssets：`,
        `1) 严禁悄悄重发付费生成、严禁调 prepare_production/换源/跨作品，严禁用黑屏或空白画面填补缺口。`,
        `2) 若原范围内已保留原片与预先授权候选足以如实完成当前剪辑目标，可仅用允许清单内素材调用免费本地 render_project 或 edit_video(action="direct") 完成续剪，并向用户清楚说明采用了哪些已有素材、哪些镜头失败/未提交。`,
        `3) 若现有已授权素材不足以如实补齐缺口，不要硬凑空洞成片，直接向用户汇报已保留的原片、失败/未提交原因、现有候选替代方案及可操作的下一步等待用户确认。`,
      ].join("\n")
    : [
        `[frame-system-continuation] 原片获授权完成后由系统发起的受控续剪（非用户新发言，不代表新的付费、隐私或内容认可）。`,
        `绑定作品 workId=${cont.work_id}，触发运行 runId=${run.id}，原提案 proposalId=${cont.proposal_id}，原委托消息 sourceMessageId=${cont.source_message_id}。`,
        ...durationGuidanceLines,
        `原委托全文：${originalRequestText}`,
        `请先调用 read_run(runId="${run.id}")（必要时配合 read_proposal / read_work）核对已产出的真实媒体、准确时长与 continuity.qualityWarnings；如需同步字幕草稿或选镜比选，可在允许清单与出站策略内依次调用 create_subtitles、inspect_shot_candidates、update_work_memory（仅写入有收据的选镜取舍，严禁解锁已有 lockCut: true），再仅使用本次运行产出与本委托冻结的合法素材调用免费本地 render_project 或 edit_video(action="direct") 完成混剪并简短交付。`,
        ...(recoveryFacts.qcWarningCount > 0
          ? [`注意：本次运行存在 ${recoveryFacts.qcWarningCount} 条质量提醒（见 continuity.qualityWarnings），须如实评估并在交付或下一步建议中明确告知用户，严禁隐瞒质量问题、悄悄重发或用空白填补。`]
          : []),
        `若原委托涉及需用户单独确认的正式审阅认可，绝不伪造确认或丢弃要求。严禁调用 prepare_production、import_library_asset、换源、新增费用、confirm_review、publish_project、deliver_artifacts、edit_video(patch/suggest) 或跨作品操作。`,
      ].join("\n");

  // 严格使用 system_notice 作为触发消息，绝不插入 role='user' 的伪造发言。
  insertMessage(db, now, {
    id: noticeMessageId,
    conversationId: cont.conversation_id,
    ownerId: cont.owner_id,
    requestId,
    role: "system_notice",
    kind: "notice",
    state: "queued",
    text: noticeText,
    target: null,
    createdSeq: nextSeq(db, "messages", cont.conversation_id),
    references: {
      ...emptyReferences(),
      proposalIds: [cont.proposal_id],
      runIds: [run.id],
      artifacts: [...outputRevisions],
    },
  });
  insertQueuedRequest(db, now, {
    id: requestId,
    conversationId: cont.conversation_id,
    ownerId: cont.owner_id,
    commandId: `cont:${cont.id}`,
    text: promptText,
    target: null,
    skillId: null,
    modelId: sourceRequest.model_id,
    queueSeq: nextQueueSeq(db, cont.conversation_id),
    messageId: noticeMessageId,
    ...(sourceRequest.media_outbound_policy === "local_only" ? { mediaOutboundPolicy: "local_only" } : {}),
  });
  stmt(db, "UPDATE requests SET model_binding_json = ? WHERE id = ?")
    .run(sourceRequest.model_binding_json, requestId);

  const updated = stmt(db, `
    UPDATE director_continuations
    SET state = 'enqueued', continuation_request_id = ?, attempt_count = attempt_count + 1, updated_at = ?
    WHERE id = ? AND state = 'waiting_for_run'
  `).run(requestId, now, cont.id);
  if (updated.changes !== 1) {
    throw new Error(`director continuation CAS failed for ${cont.id}`);
  }
  touchConversation(db, now, cont.conversation_id);
  emitProposalAutoEditChanged(db, now, cont.proposal_id);
  return { conversationId: cont.conversation_id, continuationId: cont.id, requestId };
}

/** 检查绑定到已终结运行的 waiting_for_run 接续，满足条件时原子入队，返回是否成功入队。 */
function tryEnqueueTerminalWaitingContinuation(
  db: AgentDatabase,
  now: string,
  cont: ContinuationRow,
): EnqueuedContinuation | null {
  if (cont.state !== "waiting_for_run" || !cont.run_id) return null;
  const run = stmt(db, "SELECT * FROM production_runs WHERE id = ?").get(cont.run_id) as RunRow | undefined;
  if (!run) return null;
  if (run.state === "succeeded" || run.state === "failed") {
    const outputs = stmt(db, `
      SELECT r.artifact_id AS artifactId, r.id AS revisionId
      FROM production_operations o
      JOIN artifact_revisions r ON r.id = o.output_revision_id
      WHERE o.run_id = ? AND o.state = 'succeeded'
      ORDER BY o.rowid ASC
    `).all(run.id) as RevisionRef[];
    return enqueueContinuationOnRunTerminal(db, now, run, outputs);
  }
  if (run.state === "cancelled") {
    cancelContinuationForRun(db, now, run.id, "run_cancelled");
  }
  return null;
}

/**
 * 队列领取（claimNextRequest）前复核接续请求：
 * - 非接续请求直接返回 "not_continuation"；
 * - 若已触发取消（停手/改指令/同作品替代产出），同步取消接续并停止该排队请求，返回 "cancelled"；
 * - 若仍有未执行完的待观察普通用户请求，返回 "defer"，由队列将其顺延到队尾先执行用户消息，彻底避免死锁；
 * - 无冲突返回 "ready"。
 */
export function resolveQueuedContinuationForClaim(
  db: AgentDatabase,
  now: string,
  requestId: string,
): "not_continuation" | "ready" | "defer" | "cancelled" {
  const cont = getContinuationForRequest(db, requestId);
  if (!cont) return "not_continuation";
  if (cont.state !== "enqueued") {
    const req = getRequestRow(db, cont.owner_id, requestId);
    if (req && req.state === "queued") stopQueuedRequest(db, now, req, false);
    return "cancelled";
  }
  const freshness = evaluateContinuationBaseFreshness(db, cont);
  if (!freshness.fresh) {
    cancelContinuationRowAndNotify(db, now, cont, freshness.cancelReason);
    return "cancelled";
  }
  const evaluation = evaluateLaterUserMessages(db, cont);
  if (evaluation.effect === "cancel") {
    cancelContinuationRowAndNotify(db, now, cont, evaluation.reason);
    return "cancelled";
  }
  if (hasContinuationMemoryGuardTrip(db, cont)) {
    cancelContinuationRowAndNotify(db, now, cont, "ffmpeg_memory_guard");
    return "cancelled";
  }
  if (evaluation.effect === "defer") {
    return "defer";
  }
  return "ready";
}

function insertDeliveryNotice(
  db: AgentDatabase, now: string, cont: ContinuationRow, runId: string, outputs: readonly RevisionRef[], text: string,
): void {
  insertMessage(db, now, {
    id: newAgentId("msg"), ownerId: cont.owner_id, conversationId: cont.conversation_id, requestId: null,
    role: "system_notice", kind: "notice", state: "completed", text, target: null,
    createdSeq: nextSeq(db, "messages", cont.conversation_id),
    references: { ...emptyReferences(), runIds: [runId], artifacts: [...outputs] },
  });
}

function tryResumeDeferredDeliveryQc(
  db: AgentDatabase,
  now: string,
  cont: ContinuationRow,
  sourceModelHasImages?: boolean,
): boolean {
  if (!cont.delivery_run_id) return false;
  const del = parseDelegationPayload(cont.delegation_json);
  const qc = del?.deliveryQc;
  if (qc?.phase === "done" || qc?.checkedRunIds?.includes(cont.delivery_run_id)) return false;
  const dRun = stmt(db, "SELECT * FROM production_runs WHERE id = ?")
    .get(cont.delivery_run_id) as RunRow | undefined;
  if (!dRun || (dRun.state !== "succeeded" && dRun.state !== "failed" && dRun.state !== "cancelled")) {
    return false;
  }
  const outputs = stmt(db, `
    SELECT r.artifact_id AS artifactId, r.id AS revisionId
    FROM production_operations o
    JOIN artifact_revisions r ON r.id = o.output_revision_id
    WHERE o.run_id = ? AND o.state = 'succeeded'
    ORDER BY o.rowid ASC
  `).all(dRun.id) as RevisionRef[];
  const qcOutcome = enqueueDeliveryQcOnRunTerminal(db, now, dRun, outputs, sourceModelHasImages);
  if (!qcOutcome.enqueued && qcOutcome.deliveryNotice) {
    insertDeliveryNotice(db, now, cont, dRun.id, outputs, qcOutcome.deliveryNotice);
  }
  return Boolean(qcOutcome.enqueued);
}

function listLocalQcContinuations(
  db: AgentDatabase,
  scope?: { ownerId: string; conversationId: string },
): ContinuationRow[] {
  const rows = scope
    ? (stmt(db, `
        SELECT pao.detail
        FROM production_runs r
        JOIN production_operations o ON o.run_id = r.id AND o.state = 'succeeded'
        JOIN production_attempts pa ON pa.operation_id = o.id AND pa.state = 'succeeded'
        JOIN production_attempt_outputs pao ON pao.attempt_id = pa.id
        WHERE r.owner_id = ? AND r.conversation_id = ? AND r.proposal_id IS NULL
          AND pao.detail LIKE '%localQcContinuation%'
        ORDER BY r.rowid DESC
      `).all(scope.ownerId, scope.conversationId) as { detail: string }[])
    : (stmt(db, `
        SELECT pao.detail
        FROM production_runs r
        JOIN production_operations o ON o.run_id = r.id AND o.state = 'succeeded'
        JOIN production_attempts pa ON pa.operation_id = o.id AND pa.state = 'succeeded'
        JOIN production_attempt_outputs pao ON pao.attempt_id = pa.id
        WHERE r.proposal_id IS NULL
          AND pao.detail LIKE '%localQcContinuation%'
        ORDER BY r.rowid DESC
      `).all() as { detail: string }[]);
  const seen = new Set<string>();
  const result: ContinuationRow[] = [];
  for (const row of rows) {
    const receipt = parseFinishingQcReceipt(row.detail);
    const stored = receipt?.localQcContinuation as Partial<ContinuationRow> | undefined;
    if (!stored || typeof stored.id !== "string" || !isLocalQcContinuationId(stored.id) || seen.has(stored.id)) {
      continue;
    }
    seen.add(stored.id);
    result.push(stored as ContinuationRow);
  }
  return result;
}

/**
 * 在任一普通请求进入终态（finalizeTurn / stopQueuedRequest）同一事务内复核同会话活跃与延后接续/交付 QC：
 * - 若源请求/会话已停手归档、或基版已被同作品新版本/新运行/新提案取代、或存在更早取消信号，立即安全撤销；
 * - 若无冲突且阻塞已清，恢复延后的普通续剪、提案交付 QC 或纯本地交付 QC；
 * - 返回是否新入队了接续/QC 请求（便于调用方按需唤醒 runner）。
 */
export function recheckContinuationsAfterRequestTerminal(
  db: AgentDatabase,
  now: string,
  conversationId: string,
  ownerId: string,
  finishedRequestId: string,
  modelHasImages?: boolean,
): boolean {
  if (!hasContinuationTable(db)) return false;
  const rows = stmt(db, `
    SELECT * FROM director_continuations
    WHERE conversation_id = ? AND owner_id = ?
      AND (
        state IN ('armed_on_proposal', 'waiting_for_run', 'enqueued')
        OR (state = 'completed' AND delivery_run_id IS NOT NULL)
      )
      AND (COALESCE(continuation_request_id, '') <> ? OR (delivery_run_id IS NOT NULL AND state IN ('waiting_for_run','completed')))
  `).all(conversationId, ownerId, finishedRequestId) as ContinuationRow[];
  let enqueuedAny = false;
  for (const cont of rows) {
    const del = parseDelegationPayload(cont.delegation_json);
    const hasUncheckedDeliveryQc = Boolean(
      cont.delivery_run_id && (!del?.deliveryQc || !del.deliveryQc.checkedRunIds?.includes(cont.delivery_run_id)),
    );
    if (cont.state === "completed" && !hasUncheckedDeliveryQc) continue;

    const freshness = evaluateContinuationBaseFreshness(db, cont);
    if (!freshness.fresh) {
      cancelContinuationRowAndNotify(db, now, cont, freshness.cancelReason);
      continue;
    }
    const evaluation = evaluateLaterUserMessages(db, cont);
    if (evaluation.effect === "cancel") {
      cancelContinuationRowAndNotify(db, now, cont, evaluation.reason);
      continue;
    }
    if (evaluation.effect === "defer") continue;
    if (hasUncheckedDeliveryQc) {
      if (tryResumeDeferredDeliveryQc(db, now, cont,
        cont.continuation_request_id === finishedRequestId ? modelHasImages : undefined)) {
        enqueuedAny = true;
      }
      continue;
    }
    if (cont.state === "waiting_for_run") {
      if (tryEnqueueTerminalWaitingContinuation(db, now, cont)) {
        enqueuedAny = true;
      }
    }
  }

  // 同步复核延后的纯本地交付 QC（lqc_*）：动态重查停手/归档/基版取代后决定取消或恢复入队。
  for (const stored of listLocalQcContinuations(db, { ownerId, conversationId })) {
    const localCont = resumeLocalDeliveryPatch(db, now, stored);
    if (localCont.state !== "waiting_for_run" && localCont.state !== "enqueued") continue;
    const del = parseDelegationPayload(localCont.delegation_json);
    const hasUncheckedDelivery = Boolean(
      localCont.delivery_run_id
      && (!del?.deliveryQc || !del.deliveryQc.checkedRunIds?.includes(localCont.delivery_run_id)),
    );
    const freshness = evaluateContinuationBaseFreshness(db, localCont);
    if (!freshness.fresh) {
      cancelContinuationRowAndNotify(db, now, localCont, freshness.cancelReason);
      continue;
    }
    const evaluation = evaluateLaterUserMessages(db, localCont);
    if (evaluation.effect === "cancel") {
      cancelContinuationRowAndNotify(db, now, localCont, evaluation.reason);
      continue;
    }
    if (evaluation.effect === "defer") continue;
    if (hasUncheckedDelivery && tryResumeDeferredDeliveryQc(db, now, localCont,
      (localCont.continuation_request_id ?? localCont.source_request_id) === finishedRequestId ? modelHasImages : undefined)) {
      enqueuedAny = true;
    }
  }
  return enqueuedAny;
}

/** 阻塞请求结束后恢复延后接续/QC 的语义别名（与 recheckContinuationsAfterRequestTerminal 共用同一实现）。 */
export const enqueueContinuationAfterBlocker = recheckContinuationsAfterRequestTerminal;

/** 启动/重启恢复：清理过期/已终结运行的接续，回查在途消息，并补唤醒崩溃窗口内尚未入队的已完成运行。 */
export function reconcileDirectorContinuations(db: AgentDatabase, clock: AgentClock): string[] {
  if (!hasContinuationTable(db)) return [];
  const toKick = new Set<string>();
  const now = clock();
  db.transaction(() => {
    const expiring = stmt(db, `
      SELECT id, proposal_id FROM director_continuations
      WHERE state = 'armed_on_proposal'
        AND EXISTS (SELECT 1 FROM proposals p WHERE p.id = director_continuations.proposal_id AND p.state IN ('stale','expired'))
    `).all() as { id: string; proposal_id: string }[];
    if (expiring.length > 0) {
      stmt(db, `
        UPDATE director_continuations
        SET state = 'expired', cancel_reason = 'proposal_not_ready', updated_at = ?
        WHERE state = 'armed_on_proposal'
          AND EXISTS (SELECT 1 FROM proposals p WHERE p.id = director_continuations.proposal_id AND p.state IN ('stale','expired'))
      `).run(now);
      for (const row of expiring) emitProposalAutoEditChanged(db, now, row.proposal_id);
    }

    const armed = stmt(db, "SELECT * FROM director_continuations WHERE state = 'armed_on_proposal'")
      .all() as ContinuationRow[];
    for (const cont of armed) {
      const freshness = evaluateContinuationBaseFreshness(db, cont);
      if (!freshness.fresh) {
        cancelContinuationRowAndNotify(db, now, cont, freshness.cancelReason);
        continue;
      }
      const evaluation = evaluateLaterUserMessages(db, cont);
      if (evaluation.effect === "cancel") cancelContinuationRowAndNotify(db, now, cont, evaluation.reason);
    }

    const waiting = stmt(db, `
      SELECT * FROM director_continuations
      WHERE (state = 'waiting_for_run' AND run_id IS NOT NULL)
         OR (state = 'completed' AND delivery_run_id IS NOT NULL)
         OR (state = 'failed' AND cancel_reason = 'turn_failed' AND delivery_run_id IS NOT NULL)
    `).all() as ContinuationRow[];
    for (const stored of waiting) {
      const cont = recoverSubmittedDelivery(db, now, stored);
      if (cont.state === "failed") continue;
      const del = parseDelegationPayload(cont.delegation_json);
      const hasUncheckedDelivery = Boolean(
        cont.delivery_run_id && (!del?.deliveryQc || !del.deliveryQc.checkedRunIds?.includes(cont.delivery_run_id)),
      );
      if (cont.state === "completed" && !hasUncheckedDelivery) continue;

      const freshness = evaluateContinuationBaseFreshness(db, cont);
      if (!freshness.fresh) {
        cancelContinuationRowAndNotify(db, now, cont, freshness.cancelReason);
        continue;
      }
      const evaluation = evaluateLaterUserMessages(db, cont);
      if (evaluation.effect === "cancel") {
        cancelContinuationRowAndNotify(db, now, cont, evaluation.reason);
        continue;
      }
      // 存在排队中的普通聊天请求时暂不抢跑入队，待该请求跑完由 finalizeTurn 统一复核并唤醒。
      if (evaluation.effect === "defer") continue;
      if (hasUncheckedDelivery) {
        if (tryResumeDeferredDeliveryQc(db, now, cont)) toKick.add(cont.conversation_id);
        continue;
      }
      const enqueued = tryEnqueueTerminalWaitingContinuation(db, now, cont);
      if (enqueued) toKick.add(enqueued.conversationId);
    }

    const queued = stmt(db, `
      SELECT c.*
      FROM director_continuations c
      JOIN requests r ON r.id = c.continuation_request_id
      WHERE c.state = 'enqueued' AND r.state = 'queued'
    `).all() as ContinuationRow[];
    for (const cont of queued) {
      const freshness = evaluateContinuationBaseFreshness(db, cont);
      if (!freshness.fresh) {
        cancelContinuationRowAndNotify(db, now, cont, freshness.cancelReason);
        continue;
      }
      const evaluation = evaluateLaterUserMessages(db, cont);
      if (evaluation.effect === "cancel") {
        cancelContinuationRowAndNotify(db, now, cont, evaluation.reason);
        continue;
      }
      if (hasContinuationMemoryGuardTrip(db, cont)) {
        cancelContinuationRowAndNotify(db, now, cont, "ffmpeg_memory_guard");
        continue;
      }
      // 即便存在 defer，也唤醒队列：claimNextRequest 会把该接续顺延到待执行普通用户请求之后，绝不死锁。
      toKick.add(cont.conversation_id);
    }
    // 同步恢复纯本地交付 QC 排队或延后等待中的记录
    const queuedLocalReqs = stmt(db, `
      SELECT id FROM requests
      WHERE state = 'queued' AND command_id LIKE 'qc_cont:%'
    `).pluck().all() as string[];
    const handledLocalIds = new Set<string>();
    for (const reqId of queuedLocalReqs) {
      const cont = findLocalQcContinuationByRequestId(db, reqId);
      if (!cont) continue;
      handledLocalIds.add(cont.id);
      const freshness = evaluateContinuationBaseFreshness(db, cont);
      if (!freshness.fresh) {
        cancelContinuationRowAndNotify(db, now, cont, freshness.cancelReason);
        continue;
      }
      const evaluation = evaluateLaterUserMessages(db, cont);
      if (evaluation.effect === "cancel") {
        cancelContinuationRowAndNotify(db, now, cont, evaluation.reason);
        continue;
      }
      if (hasContinuationMemoryGuardTrip(db, cont)) {
        cancelContinuationRowAndNotify(db, now, cont, "ffmpeg_memory_guard");
        continue;
      }
      toKick.add(cont.conversation_id);
    }
    for (const stored of listLocalQcContinuations(db)) {
      if (handledLocalIds.has(stored.id)) continue;
      const localCont = resumeLocalDeliveryPatch(db, now, recoverSubmittedDelivery(db, now, stored));
      if (localCont.state !== "waiting_for_run") continue;
      const freshness = evaluateContinuationBaseFreshness(db, localCont);
      if (!freshness.fresh) {
        cancelContinuationRowAndNotify(db, now, localCont, freshness.cancelReason);
        continue;
      }
      const evaluation = evaluateLaterUserMessages(db, localCont);
      if (evaluation.effect === "cancel") {
        cancelContinuationRowAndNotify(db, now, localCont, evaluation.reason);
        continue;
      }
      if (evaluation.effect === "defer") continue;
      if (tryResumeDeferredDeliveryQc(db, now, localCont)) {
        toKick.add(localCont.conversation_id);
      }
    }
  }).immediate();
  return [...toKick];
}

export function getContinuationForRequest(db: AgentDatabase, requestId: string): ContinuationRow | undefined {
  if (!hasContinuationTable(db)) return undefined;
  const direct = stmt(db, "SELECT * FROM director_continuations WHERE continuation_request_id = ?")
    .get(requestId) as ContinuationRow | undefined;
  if (direct) return direct;
  return findLocalQcContinuationByRequestId(db, requestId);
}

export function toActiveContinuationContext(row: ContinuationRow): ActiveContinuationContext {
  const rawDelegation = JSON.parse(row.delegation_json) as ContinuationDelegationPayload;
  const delegation: ContinuationDelegationPayload = {
    ...rawDelegation,
    requestedDurationSeconds: rawDelegation.requestedDurationSeconds ?? rawDelegation.targetDurationSeconds ?? null,
  };
  return {
    continuationId: row.id,
    workId: row.work_id,
    sourceRequestId: row.source_request_id,
    sourceMessageId: row.source_message_id,
    proposalId: row.proposal_id,
    triggerRunId: row.run_id!,
    delegation,
    ...(delegation.deliveryQc ? { deliveryQc: delegation.deliveryQc } : {}),
  };
}

/** ConversationRunner 领取接续请求后进入 running；若期间已被取消/归档/基版取代则拒绝执行，若存在更早的在途待观察用户请求则保持 enqueued 延后。 */
export function startContinuationTurn(db: AgentDatabase, now: string, requestId: string): ContinuationRow | null {
  const row = getContinuationForRequest(db, requestId);
  if (!row) return null;
  if (row.state !== "enqueued") return null;
  const freshness = evaluateContinuationBaseFreshness(db, row);
  if (!freshness.fresh) {
    cancelContinuationRowAndNotify(db, now, row, freshness.cancelReason);
    return null;
  }
  const contSeq = continuationRequestQueueSeq(db, row);
  const evaluation = evaluateLaterUserMessages(db, row, contSeq !== undefined ? { ignoreQueuedAfterSeq: contSeq } : undefined);
  if (evaluation.effect === "cancel") {
    cancelContinuationRowAndNotify(db, now, row, evaluation.reason);
    return null;
  }
  if (hasContinuationMemoryGuardTrip(db, row)) {
    cancelContinuationRowAndNotify(db, now, row, "ffmpeg_memory_guard");
    return null;
  }
  if (evaluation.effect === "defer") {
    return null;
  }
  if (isLocalQcContinuationId(row.id)) {
    return updateStoredContinuation(db, now, row, { state: "running" });
  }
  const changed = stmt(db, `
    UPDATE director_continuations
    SET state = 'running', updated_at = ?
    WHERE id = ? AND state = 'enqueued'
  `).run(now, row.id);
  return changed.changes === 1 ? { ...row, state: "running", updated_at: now } : null;
}

// 受理后模型回合和渲染可按任意顺序结束。只等待本次请求已落库且尚未复查的运行。
function hasSubmittedDelivery(db: AgentDatabase, row: ContinuationRow, qc: ContinuationDeliveryQcState | undefined): boolean {
  const runId = row.delivery_run_id;
  if (!runId || !qc?.active || qc.decision || (qc.phase !== "waiting_render" && qc.phase !== "waiting_reverify")
    || (qc.pendingPatchRunId ?? qc.currentRunId) !== runId || qc.checkedRunIds.includes(runId)) return false;
  return Boolean(stmt(db, `
    SELECT 1 FROM production_runs r JOIN requests q ON q.id = r.source_request_id
    WHERE r.id = ? AND r.owner_id = ? AND r.conversation_id = ? AND r.work_id = ? AND r.proposal_id IS NULL
      AND q.id = ? AND q.owner_id = r.owner_id AND q.conversation_id = r.conversation_id
      AND q.stop_requested = 0 AND q.delivery_closed = 0 AND q.state <> 'stopped'
      AND (? <> 'failed' OR q.state = 'failed')
  `).get(runId, row.owner_id, row.conversation_id, row.work_id, row.continuation_request_id, row.state));
}

// 兼容旧版把已受理返修的观察状态一起写成 turn_failed 的记录。恢复后仍须通过常规停手和时效复核。
function recoverSubmittedDelivery(db: AgentDatabase, now: string, row: ContinuationRow): ContinuationRow {
  if (row.state !== "failed" || row.cancel_reason !== "turn_failed") return row;
  const qc = parseDelegationPayload(row.delegation_json)?.deliveryQc;
  if (qc?.phase !== "waiting_reverify" || !hasSubmittedDelivery(db, row, qc)) return row;
  return updateStoredContinuation(db, now, row, { state: "waiting_for_run", cancel_reason: null });
}

export function finishContinuationTurn(
  db: AgentDatabase,
  now: string,
  requestId: string,
  outcome: "completed" | "stopped" | "failed",
  reason?: string,
): void {
  const row = getContinuationForRequest(db, requestId);
  if (!row) return;
  if (row.state !== "running" && row.state !== "enqueued") return;
  const prev = mapContinuationToAutoEditDetail(row);
  const del = parseDelegationPayload(row.delegation_json);
  if (outcome !== "stopped" && (outcome === "failed" || del?.deliveryQc?.phase === "waiting_reverify")
    && hasSubmittedDelivery(db, row, del?.deliveryQc)) {
    updateStoredContinuation(db, now, row, { state: "waiting_for_run" });
    return;
  }

  let nextState: ContinuationState = outcome === "completed" ? "completed" : outcome === "stopped" ? "cancelled" : "failed";
  let cancelReason: string | null = outcome === "completed" ? null : (reason ?? (outcome === "stopped" ? "user_stopped" : "turn_failed"));
  if (outcome === "completed" && row.delivery_run_id === null) {
    const contSeq = continuationRequestQueueSeq(db, row);
    const evaluation = evaluateLaterUserMessages(db, row, contSeq !== undefined ? { ignoreQueuedAfterSeq: contSeq } : undefined);
    if (evaluation.effect === "cancel") {
      nextState = "cancelled";
      cancelReason = evaluation.reason;
    }
  }
  if (del?.deliveryQc?.phase === "reviewing") {
    const curRunId = del.deliveryQc.currentRunId;
    const curRunRow = curRunId
      ? (stmt(db, "SELECT * FROM production_runs WHERE id = ?").get(curRunId) as RunRow | undefined)
      : undefined;
    const curFinalRes = curRunRow ? resolveRunFinalOutput(db, curRunRow) : null;
    const curReceipt = curFinalRes?.ok && curFinalRes.succeeded && curFinalRes.opSpec?.kind === "render" && curFinalRes.attemptOutput?.detail
      ? parseFinishingQcReceipt(curFinalRes.attemptOutput.detail)
      : null;
    const receiptIssue = deliveryReceiptIssue(curReceipt, curRunId, Boolean(
      curFinalRes?.receiptVerified && curFinalRes.outputRevision
      && curFinalRes.outputRevision.artifactId === del.deliveryQc.currentArtifactId
      && curFinalRes.outputRevision.revisionId === del.deliveryQc.currentRevisionId,
    ));
    const unresolved = receiptIssue ?? (curReceipt?.deliveryQc?.actionableDefects.some(
      d => d.code !== "subject_identity_review" && d.code !== "lip_sync_visual_review",
    ) ? "unresolved_defects" : undefined);
    let frameEval: ReturnType<typeof evaluateDeliveryQcFrameVerification> | null = null;
    let frameAuth: ContinuationQcFrameAuth | null = null;
    let constraintErrorReason: string | undefined;
    if (outcome === "completed" && (del.deliveryQc.mode === "reverify_clean" || del.deliveryQc.mode === "visual_review")) {
      try {
        frameAuth = resolveContinuationQcFrameAuth(db, row);
        const effectiveConstraints = resolveEffectiveQcConstraintsForRun(db, curRunId, frameAuth.constraints);
        frameEval = evaluateDeliveryQcFrameVerification({
          report: curReceipt?.deliveryQc,
          currentRunId: curRunId,
          visualInspectedRunIds: del.deliveryQc.visualInspectedRunIds,
          inspectedFrameTimesMs: receivedFrameTimes(del.deliveryQc),
          constraints: effectiveConstraints,
          ...(del.deliveryQc.lastPatchedDefectRanges?.length
            ? { priorPatchedDefectRanges: del.deliveryQc.lastPatchedDefectRanges }
            : {}),
        });
      } catch {
        // 坏锁/损坏约束记录在终态绝不抛错卡死 running 状态，严格失败关闭：不得标 verified、不得放宽授权。
        constraintErrorReason = "constraint_verification_failed";
      }
    }
    if (
      outcome === "completed"
      && nextState === "completed"
      && !unresolved
      && frameAuth?.visualAllowed
      && frameEval
      && !frameEval.verified
      && tryEnqueueQcSupplementTurn(db, now, row, del as ContinuationDelegationPayload, frameAuth, frameEval)
    ) {
      return;
    }
    const hasFactsCorrupt = Boolean(frameAuth?.constraints.factsCorrupt);
    const nextStatus: ContinuationDeliveryQcState["status"] = outcome === "stopped"
      ? "stopped_by_user"
      : (!unresolved && !hasFactsCorrupt && frameEval?.verified)
        ? "verified_with_frames"
        : "delivered_with_disclosures";
    const resolvedStopReason = cancelReason
      ?? constraintErrorReason
      ?? (hasFactsCorrupt ? "constraint_verification_failed" : undefined)
      ?? unresolved
      ?? (frameEval && !frameEval.verified ? frameEval.reason : undefined);
    const nextQc: ContinuationDeliveryQcState = {
      ...del.deliveryQc,
      active: false,
      phase: "done",
      status: nextStatus,
      ...(resolvedStopReason ? { stopReason: resolvedStopReason } : {}),
    };
    const nextDelegation: ContinuationDelegationPayload = {
      ...(del as ContinuationDelegationPayload),
      deliveryQc: nextQc,
    };
    updateStoredContinuation(db, now, row, {
      state: nextState,
      cancel_reason: row.cancel_reason ?? cancelReason,
      delegation_json: canonicalJson(nextDelegation),
    });
    if (!isLocalQcContinuationId(row.id) && row.proposal_id) {
      const next = mapContinuationToAutoEditDetail({
        state: nextState,
        delivery_run_id: row.delivery_run_id,
        cancel_reason: row.cancel_reason ?? cancelReason,
      });
      if (!sameAutoEditProjection(prev, next)) {
        emitProposalAutoEditChanged(db, now, row.proposal_id);
      }
    }
    return;
  }
  if (isLocalQcContinuationId(row.id)) {
    updateStoredContinuation(db, now, row, {
      state: nextState,
      cancel_reason: row.cancel_reason ?? cancelReason,
    });
    return;
  }
  const changed = stmt(db, `
    UPDATE director_continuations
    SET state = ?, cancel_reason = COALESCE(cancel_reason, ?), updated_at = ?
    WHERE id = ? AND state IN ('enqueued', 'running')
  `).run(nextState, cancelReason, now, row.id);
  if (changed.changes === 1) {
    const next = mapContinuationToAutoEditDetail({
      state: nextState,
      delivery_run_id: row.delivery_run_id,
      cancel_reason: row.cancel_reason ?? cancelReason,
    });
    if (!sameAutoEditProjection(prev, next)) {
      emitProposalAutoEditChanged(db, now, row.proposal_id);
    }
  }
}

export function markInterruptedContinuation(db: AgentDatabase, now: string, requestId: string): void {
  if (!hasContinuationTable(db)) return;
  const row = getContinuationForRequest(db, requestId);
  if (!row || (row.state !== "enqueued" && row.state !== "running")) return;
  // 渲染已受理但尚未审片时，重启只恢复对该运行的等待，不重放模型操作。
  const del = parseDelegationPayload(row.delegation_json);
  if (hasSubmittedDelivery(db, row, del?.deliveryQc)) {
    updateStoredContinuation(db, now, row, { state: "waiting_for_run" });
    return;
  }
  const prev = mapContinuationToAutoEditDetail(row);
  const nextDelJson = del?.deliveryQc
    ? canonicalJson({ ...del, deliveryQc: { ...del.deliveryQc, active: false, phase: "done", stopReason: "interrupted_on_restart" } })
    : row.delegation_json;
  const updated = updateStoredContinuation(db, now, row, {
    state: "failed", cancel_reason: "interrupted_on_restart", delegation_json: nextDelJson,
  });
  if (row.proposal_id && !sameAutoEditProjection(prev, mapContinuationToAutoEditDetail(updated))) {
    emitProposalAutoEditChanged(db, now, row.proposal_id);
  }
}

/** 同轮主请求提交局改时，父版让出复查权，等待已受理的后继运行。 */
export function recordLocalDeliveryPatch(
  db: AgentDatabase, now: string, requestId: string, parentId: string, deliveryRunId: string,
): void {
  const cont = findDeliveryQcContinuationForRun(db, parentId, true);
  if (!cont || !isLocalQcContinuationId(cont.id) || cont.source_request_id !== requestId
    || cont.state !== "waiting_for_run" || cont.delivery_run_id !== parentId) return;
  const child = stmt(db, `
    SELECT 1 FROM production_runs WHERE id = ? AND remix_of_run_id = ? AND source_request_id = ?
      AND owner_id = ? AND conversation_id = ? AND work_id = ? AND proposal_id IS NULL
  `).get(deliveryRunId, parentId, requestId, cont.owner_id, cont.conversation_id, cont.work_id);
  if (!child) throw new AgentToolError("TARGET_SCOPE_MISMATCH", "局改运行与当前委托或父版不匹配。");
  const del = JSON.parse(cont.delegation_json) as ContinuationDelegationPayload;
  const qc = del.deliveryQc;
  if (!qc?.active || qc.phase === "done" || qc.currentRunId !== parentId || qc.pendingPatchRunId) return;
  markPendingPatch(qc, deliveryRunId);
  updateStoredContinuation(db, now, cont, { delivery_run_id: deliveryRunId, delegation_json: canonicalJson(del) });
}

// 在途运行单独绑定，直到成功才同时切换当前运行、修订和报告。
function markPendingPatch(qc: ContinuationDeliveryQcState, deliveryRunId: string): void {
  qc.pendingPatchRunId = deliveryRunId;
  qc.phase = "waiting_reverify";
  const ranges = (qc.latestReport?.actionableDefects ?? [])
    .filter(d => d.code !== "subject_identity_review" && d.code !== "lip_sync_visual_review")
    .map(d => ({ startMs: d.startMs, endMs: d.endMs }));
  if (ranges.length) qc.lastPatchedDefectRanges = ranges;
}

// 兼容旧记录在返修受理后、主回合结束前中断的窗口。只接管同一请求的唯一直接后继。
function resumeLocalDeliveryPatch(db: AgentDatabase, now: string, row: ContinuationRow): ContinuationRow {
  if (row.state !== "waiting_for_run" || !row.delivery_run_id || row.continuation_request_id) return row;
  const children = stmt(db, `
    SELECT id FROM production_runs WHERE remix_of_run_id = ? AND source_request_id = ?
      AND owner_id = ? AND conversation_id = ? AND work_id = ? AND proposal_id IS NULL LIMIT 2
  `).pluck().all(row.delivery_run_id, row.source_request_id, row.owner_id, row.conversation_id, row.work_id) as string[];
  if (children.length !== 1) return row;
  recordLocalDeliveryPatch(db, now, row.source_request_id, row.delivery_run_id, children[0]!);
  return findDeliveryQcContinuationForRun(db, row.delivery_run_id, true) ?? row;
}

export function recordContinuationDeliveryRun(db: AgentDatabase, now: string, continuationId: string, deliveryRunId: string): void {
  const row = isLocalQcContinuationId(continuationId)
    ? readLocalQcContinuationForRoot(db, continuationId.slice(LOCAL_QC_CONT_ID_PREFIX.length))
    : stmt(db, "SELECT * FROM director_continuations WHERE id = ?").get(continuationId) as ContinuationRow | undefined;
  if (!row || row.state !== "running") return;
  const del = JSON.parse(row.delegation_json) as ContinuationDelegationPayload;
  if (!row.delivery_run_id) {
    del.deliveryQc = del.deliveryQc ?? initialDeliveryQcState(deliveryRunId);
    const changed = stmt(db, `
      UPDATE director_continuations
      SET delivery_run_id = ?, delegation_json = ?, updated_at = ?
      WHERE id = ? AND delivery_run_id IS NULL
    `).run(deliveryRunId, canonicalJson(del), now, continuationId);
    if (changed.changes === 1) {
      emitProposalAutoEditChanged(db, now, row.proposal_id);
    }
    return;
  }
  // 交付前 QC 复查回合提交了新局改渲染：推进 delivery_run_id 并切至 waiting_reverify，等待真实解码复校。
  if (del.deliveryQc?.active && del.deliveryQc.phase === "reviewing" && !del.deliveryQc.pendingPatchRunId) {
    markPendingPatch(del.deliveryQc, deliveryRunId);
    updateStoredContinuation(db, now, row, {
      delivery_run_id: deliveryRunId,
      delegation_json: canonicalJson(del),
    });
  }
}

export function listActiveContinuationsForConversation(db: AgentDatabase, ownerId: string, conversationId: string): {
  id: string;
  workId: string;
  proposalId: string;
  runId: string | null;
  state: ContinuationState;
  targetDurationSeconds: number | null;
  requestedDurationSeconds: number | null;
}[] {
  if (!hasContinuationTable(db)) return [];
  const rows = stmt(db, `
    SELECT id, work_id, proposal_id, run_id, state, delegation_json
    FROM director_continuations
    WHERE owner_id = ? AND conversation_id = ?
      AND state IN ('armed_on_proposal', 'waiting_for_run', 'enqueued', 'running')
    ORDER BY created_at DESC
    LIMIT 10
  `).all(ownerId, conversationId) as Pick<ContinuationRow, "id" | "work_id" | "proposal_id" | "run_id" | "state" | "delegation_json">[];
  return rows.map(row => {
    const delegation = JSON.parse(row.delegation_json) as ContinuationDelegationPayload;
    const targetDurationSeconds = delegation.targetDurationSeconds ?? null;
    return {
      id: row.id,
      workId: row.work_id,
      proposalId: row.proposal_id,
      runId: row.run_id,
      state: row.state,
      targetDurationSeconds,
      requestedDurationSeconds: delegation.requestedDurationSeconds ?? targetDurationSeconds,
    };
  });
}

/**
 * 接续回合内的硬边界校验（在 BusinessTools 各工具入口的 SQLite 事务内调用）：
 * 1) 实时复核接续仍处于 running 且未被用户新消息/停止撤销；
 * 2) 封禁一切付费、外呼、换源、审批、新建作品工具；
 * 3) 限制本地混剪/交付严格限定在原绑定 workId、单次交付且不跨作品引用素材。
 */
export function requireLiveContinuation(
  db: AgentDatabase,
  requestId: string,
): ContinuationRow | null {
  const row = getContinuationForRequest(db, requestId);
  if (!row) return null;
  if (row.state !== "running") {
    throw new AgentToolError(
      "AUTHORIZATION_REQUIRED",
      row.cancel_reason === "ffmpeg_memory_guard"
        ? formatFfmpegMemoryGuardResubmitBlockedMessage()
        : "自动接续已被取消或已结束，不能继续执行。",
    );
  }
  const freshness = evaluateContinuationBaseFreshness(db, row);
  if (!freshness.fresh) {
    const del = parseDelegationPayload(row.delegation_json);
    const nextDelJson = del?.deliveryQc
      ? canonicalJson({
          ...del,
          deliveryQc: {
            ...del.deliveryQc,
            active: false,
            phase: "done",
            status: "stopped_by_user",
            stopReason: freshness.cancelReason,
          },
        })
      : row.delegation_json;
    updateStoredContinuation(db, row.updated_at, row, {
      state: "cancelled",
      cancel_reason: freshness.cancelReason,
      delegation_json: nextDelJson,
    });
    throw new AgentToolError(freshness.code, freshness.message);
  }
  const contSeq = continuationRequestQueueSeq(db, row);
  const evaluation = evaluateLaterUserMessages(db, row, contSeq !== undefined ? { ignoreQueuedAfterSeq: contSeq } : undefined);
  if (evaluation.effect === "cancel") {
    updateStoredContinuation(db, row.updated_at, row, { state: "cancelled", cancel_reason: evaluation.reason });
    throw new AgentToolError("AUTHORIZATION_REQUIRED", "用户已发出取消或新指令，自动接续已中止。");
  }
  return row;
}

function collectDeliveryQcSameArtifactLineageRunIds(
  db: AgentDatabase,
  cont: Pick<ContinuationRow, "run_id" | "delivery_run_id" | "delegation_json">
    & Partial<Pick<ContinuationRow, "owner_id" | "conversation_id" | "work_id">>,
  delegation: ContinuationDelegationPayload,
): Set<string> {
  const lineageRunIds = new Set<string>();
  const seeds = new Set<string>();
  if (cont.delivery_run_id) seeds.add(cont.delivery_run_id);
  if (delegation.deliveryQc?.currentRunId) seeds.add(delegation.deliveryQc.currentRunId);
  if (delegation.localQcRootRunId) seeds.add(delegation.localQcRootRunId);
  for (const h of delegation.deliveryQc?.runHistory ?? []) {
    if (h.runId) seeds.add(h.runId);
  }
  for (const rid of delegation.deliveryQc?.checkedRunIds ?? []) {
    if (rid) seeds.add(rid);
  }
  if (cont.run_id) seeds.add(cont.run_id);

  const runSeeds = new Set<string>(seeds);

  // 同步沿同构件 artifact_revisions.base_revision_id 追溯 render 成功历史版（打通 render_project 迭代血缘）。
  const currentArtifactId = delegation.deliveryQc?.currentArtifactId;
  if (currentArtifactId) {
    const revSeeds = new Set<string>();
    if (delegation.deliveryQc?.currentRevisionId) revSeeds.add(delegation.deliveryQc.currentRevisionId);
    if (
      delegation.deliveryQc?.lastUsableVersion?.artifactId === currentArtifactId
      && delegation.deliveryQc.lastUsableVersion.revisionId
    ) {
      revSeeds.add(delegation.deliveryQc.lastUsableVersion.revisionId);
    }
    for (const h of delegation.deliveryQc?.runHistory ?? []) {
      if (h.artifactId === currentArtifactId && h.revisionId) revSeeds.add(h.revisionId);
    }
    for (const seedRevId of revSeeds) {
      let curRevId: string | null = seedRevId;
      const seenRevs = new Set<string>();
      for (let depth = 0; depth < 32 && curRevId && !seenRevs.has(curRevId); depth++) {
        seenRevs.add(curRevId);
        const revRow = stmt(db, `
          SELECT r.id, r.base_revision_id, r.run_id, a.owner_id, a.conversation_id, a.work_id
          FROM artifact_revisions r
          JOIN artifacts a ON a.id = r.artifact_id
          WHERE r.id = ? AND r.artifact_id = ?
        `).get(curRevId, currentArtifactId) as {
          id: string;
          base_revision_id: string | null;
          run_id: string | null;
          owner_id: string;
          conversation_id: string;
          work_id: string | null;
        } | undefined;
        if (!revRow) break;
        if (
          (cont.owner_id && revRow.owner_id !== cont.owner_id)
          || (cont.conversation_id && revRow.conversation_id !== cont.conversation_id)
          || (cont.work_id && revRow.work_id !== null && revRow.work_id !== cont.work_id)
        ) {
          break;
        }
        if (revRow.run_id) {
          const renderRunHit = stmt(db, `
            SELECT r.id
            FROM production_runs r
            WHERE r.id = ? AND r.state = 'succeeded'
              AND EXISTS (
                SELECT 1 FROM production_operations o
                WHERE o.run_id = r.id AND o.state = 'succeeded'
                  AND json_extract(o.spec_json, '$.kind') = 'render'
              )
          `).get(revRow.run_id) as { id: string } | undefined;
          if (renderRunHit?.id) {
            runSeeds.add(renderRunHit.id);
          }
        }
        curRevId = revRow.base_revision_id ?? null;
      }
    }
  }

  for (const seedId of runSeeds) {
    let curId: string | null = seedId;
    const seen = new Set<string>();
    for (let depth = 0; depth < 32 && curId && !seen.has(curId); depth++) {
      seen.add(curId);
      const row = stmt(db, `
        SELECT id, owner_id, conversation_id, work_id, state, remix_of_run_id
        FROM production_runs
        WHERE id = ?
      `).get(curId) as {
        id: string;
        owner_id: string;
        conversation_id: string;
        work_id: string;
        state: string;
        remix_of_run_id: string | null;
      } | undefined;
      if (!row) break;
      if (
        (cont.owner_id && row.owner_id !== cont.owner_id)
        || (cont.conversation_id && row.conversation_id !== cont.conversation_id)
        || (cont.work_id && row.work_id !== cont.work_id)
      ) {
        break;
      }
      if (row.state === "succeeded") {
        lineageRunIds.add(row.id);
      }
      curId = row.remix_of_run_id ?? null;
    }
  }
  return lineageRunIds;
}

export function resolveContinuationAllowSet(
  db: AgentDatabase,
  cont: Pick<ContinuationRow, "run_id" | "delivery_run_id" | "delegation_json">
    & Partial<Pick<ContinuationRow, "id" | "owner_id" | "conversation_id" | "work_id" | "continuation_request_id">>,
  includeDeliveryRun: boolean,
): { allowedRevisions: Set<string>; allowedBlobs: Set<string> } {
  const delegation = JSON.parse(cont.delegation_json) as ContinuationDelegationPayload;
  const allowedRevisions = new Set<string>(delegation.allowedRevisionIds ?? []);
  const allowedBlobs = new Set<string>(delegation.allowedBlobIds ?? []);
  const runIdSet = new Set<string>();
  const deliveryRunIds = new Set<string>();
  if (cont.run_id) runIdSet.add(cont.run_id);
  if (includeDeliveryRun && cont.delivery_run_id) {
    runIdSet.add(cont.delivery_run_id);
    deliveryRunIds.add(cont.delivery_run_id);
  }
  if (includeDeliveryRun && delegation.deliveryQc) {
    for (const h of delegation.deliveryQc.runHistory ?? []) {
      runIdSet.add(h.runId);
      deliveryRunIds.add(h.runId);
    }
    for (const rid of delegation.deliveryQc.checkedRunIds ?? []) {
      runIdSet.add(rid);
      deliveryRunIds.add(rid);
    }
  }
  for (const runId of runIdSet) {
    const runOutputs = stmt(db, `
      SELECT output_revision_id, output_blob_id
      FROM production_operations
      WHERE run_id = ? AND state = 'succeeded'
    `).all(runId) as { output_revision_id: string | null; output_blob_id: string | null }[];
    for (const out of runOutputs) {
      if (out.output_revision_id) allowedRevisions.add(out.output_revision_id);
      if (out.output_blob_id) allowedBlobs.add(out.output_blob_id);
    }
  }
  // 本接续链内（含普通续剪回合及其后进入的 delivery_qc 回合）经 create_subtitles 基于允许清单音源生成的同步字幕草稿自动纳入允许清单，
  // 供同回合 render_project 绑定直出初剪草稿及后续 delivery_qc edit_video(patch) 完整保留字幕轨。
  if (cont.owner_id && cont.conversation_id && cont.work_id && allowedRevisions.size > 0) {
    const contRequestIds = new Set<string>();
    if (cont.continuation_request_id) contRequestIds.add(cont.continuation_request_id);
    if (cont.id && !isLocalQcContinuationId(cont.id)) {
      const ownReqIds = stmt(db, `
        SELECT id FROM requests
        WHERE owner_id = ? AND conversation_id = ? AND command_id = ?
      `).pluck().all(cont.owner_id, cont.conversation_id, `cont:${cont.id}`) as string[];
      for (const reqId of ownReqIds) contRequestIds.add(reqId);
    }
    if (contRequestIds.size > 0) {
      const contSubRows = stmt(db, `
        SELECT r.id AS revision_id, json_extract(r.content_json, '$.source.revisionId') AS source_revision_id
        FROM artifact_revisions r
        JOIN artifacts a ON a.id = r.artifact_id
        WHERE r.request_id IN (SELECT value FROM json_each(?))
          AND a.owner_id = ? AND a.conversation_id = ? AND a.work_id = ?
          AND json_extract(r.content_json, '$.format') = 'subtitles'
      `).all(JSON.stringify([...contRequestIds]), cont.owner_id, cont.conversation_id, cont.work_id) as Array<{
        revision_id: string;
        source_revision_id: string | null;
      }>;
      for (const sub of contSubRows) {
        if (sub.source_revision_id && allowedRevisions.has(sub.source_revision_id)) {
          allowedRevisions.add(sub.revision_id);
        }
      }
    }
    // 交付前 QC 阶段保留既有待检成片运行自身已合法绑定的同作品字幕轨（例如纯本地 QC 续版保留 v1 字幕）。
    if (includeDeliveryRun && deliveryRunIds.size > 0) {
      const candidateSubRevIds = new Set<string>();
      for (const runId of deliveryRunIds) {
        const specs = stmt(db, "SELECT spec_json FROM production_operations WHERE run_id = ?").pluck().all(runId) as string[];
        for (const rawSpec of specs) {
          try {
            const parsed = JSON.parse(rawSpec) as {
              parameters?: { subtitles?: { track?: { revisionId?: string }; otherTracks?: Array<{ revisionId?: string }> } };
            };
            const subs = parsed.parameters?.subtitles;
            if (subs?.track?.revisionId) candidateSubRevIds.add(subs.track.revisionId);
            for (const other of subs?.otherTracks ?? []) {
              if (other.revisionId) candidateSubRevIds.add(other.revisionId);
            }
          } catch {
            // 忽略异常 spec_json，绝不放宽校验
          }
        }
      }
      if (candidateSubRevIds.size > 0) {
        const verifiedSubs = stmt(db, `
          SELECT r.id AS revision_id
          FROM artifact_revisions r
          JOIN artifacts a ON a.id = r.artifact_id
          WHERE r.id IN (SELECT value FROM json_each(?))
            AND a.owner_id = ? AND a.conversation_id = ? AND a.work_id = ?
            AND json_extract(r.content_json, '$.format') = 'subtitles'
        `).pluck().all(JSON.stringify([...candidateSubRevIds]), cont.owner_id, cont.conversation_id, cont.work_id) as string[];
        for (const subRevId of verifiedSubs) allowedRevisions.add(subRevId);
      }
    }
    // 交付前 QC 阶段放行同一 currentArtifactId 下归属本作品且位于同交付链（runHistory / source_run_id / remix_of_run_id 祖先链）
    // 的已成功历史成片修订，支持改前/改后同镜抽帧或故事板 A/B 对比；严禁借此放行不同 artifactId 的上游原片。
    if (includeDeliveryRun && isDeliveryQcContinuation(cont) && delegation.deliveryQc?.currentArtifactId) {
      const lineageRunIds = collectDeliveryQcSameArtifactLineageRunIds(db, cont, delegation);
      if (lineageRunIds.size > 0) {
        const sameArtRevs = stmt(db, `
          SELECT r.id AS revision_id
          FROM artifact_revisions r
          JOIN artifacts a ON a.id = r.artifact_id
          JOIN production_runs pr ON pr.id = r.run_id
          WHERE r.artifact_id = ?
            AND a.owner_id = ? AND a.conversation_id = ? AND a.work_id = ?
            AND pr.owner_id = ? AND pr.conversation_id = ? AND pr.work_id = ?
            AND pr.state = 'succeeded'
            AND r.run_id IN (SELECT value FROM json_each(?))
        `).pluck().all(
          delegation.deliveryQc.currentArtifactId,
          cont.owner_id,
          cont.conversation_id,
          cont.work_id,
          cont.owner_id,
          cont.conversation_id,
          cont.work_id,
          JSON.stringify([...lineageRunIds]),
        ) as string[];
        for (const revId of sameArtRevs) {
          allowedRevisions.add(revId);
        }
      }
    }
  }
  if (allowedRevisions.size > 0) {
    const linkedBlobs = stmt(db, `
      SELECT blob_id FROM revision_blob_links
      WHERE revision_id IN (SELECT value FROM json_each(?))
    `).pluck().all(JSON.stringify([...allowedRevisions])) as string[];
    for (const id of linkedBlobs) allowedBlobs.add(id);
  }
  return { allowedRevisions, allowedBlobs };
}

/** 仅在接续回合上下文读取本次允许清单内素材的精确摘要与时长，确保不借助全会话列表即可定位输入。 */
export function readContinuationAllowedAssets(
  db: AgentDatabase,
  cont: Pick<ContinuationRow, "owner_id" | "conversation_id" | "work_id" | "run_id" | "delivery_run_id" | "delegation_json">,
): { revisions: ContinuationAllowedRevisionAsset[]; blobs: ContinuationAllowedBlobAsset[] } {
  const { allowedRevisions, allowedBlobs } = resolveContinuationAllowSet(db, cont, false);
  const revisions: ContinuationAllowedRevisionAsset[] = [];
  if (allowedRevisions.size > 0) {
    const rows = stmt(db, `
      SELECT a.id AS artifact_id, r.id AS revision_id, r.digest, a.kind, a.title, r.content_json
      FROM artifact_revisions r
      JOIN artifacts a ON a.id = r.artifact_id
      WHERE r.id IN (SELECT value FROM json_each(?))
        AND a.owner_id = ? AND a.conversation_id = ?
        AND (a.work_id IS NULL OR a.work_id = ?)
        AND a.kind <> 'project'
      ORDER BY r.rowid ASC
    `).all(JSON.stringify([...allowedRevisions]), cont.owner_id, cont.conversation_id, cont.work_id) as {
      artifact_id: string;
      revision_id: string;
      digest: string;
      kind: string;
      title: string;
      content_json: string;
    }[];
    for (const row of rows) {
      const content = JSON.parse(row.content_json) as { format?: string; blobId?: string; mimeType?: string; durationMs?: number | null };
      if (content.format === "project" || content.format === "file") continue;
      revisions.push({
        artifactId: row.artifact_id,
        revisionId: row.revision_id,
        digest: row.digest,
        kind: row.kind,
        title: row.title,
        ...(typeof content.blobId === "string" ? { blobId: content.blobId } : {}),
        ...(typeof content.mimeType === "string" ? { mimeType: content.mimeType } : {}),
        ...(content.durationMs !== undefined ? { durationMs: content.durationMs } : {}),
      });
    }
  }
  const blobs: ContinuationAllowedBlobAsset[] = [];
  if (allowedBlobs.size > 0) {
    // 仅允许同会话活体 blob，或经本会话允许清单中 library_import 修订显式链接的同账号活体 blob。
    const blobRows = stmt(db, `
      SELECT b.id, b.digest, b.mime_type, b.duration_ms
      FROM production_blobs b
      WHERE b.id IN (SELECT value FROM json_each(?))
        AND b.owner_id = ?
        AND b.purged_at IS NULL
        AND (
          b.conversation_id = ?
          OR EXISTS (
            SELECT 1 FROM revision_blob_links l
            JOIN artifact_revisions r ON r.id = l.revision_id
            JOIN artifacts a ON a.id = r.artifact_id
            WHERE l.blob_id = b.id
              AND r.origin_kind = 'library_import'
              AND r.id IN (SELECT value FROM json_each(?))
              AND a.owner_id = ? AND a.conversation_id = ?
              AND (a.work_id IS NULL OR a.work_id = ?)
          )
        )
      ORDER BY b.rowid ASC
    `).all(
      JSON.stringify([...allowedBlobs]),
      cont.owner_id,
      cont.conversation_id,
      JSON.stringify([...allowedRevisions]),
      cont.owner_id,
      cont.conversation_id,
      cont.work_id,
    ) as {
      id: string;
      digest: string;
      mime_type: string;
      duration_ms: number | null;
    }[];
    const candidateByBlob = new Map<string, string>();
    const candRows = stmt(db, `
      SELECT c.id, c.imported_blob_id
      FROM material_candidates c
      JOIN material_search_batches b ON b.id = c.batch_id
      WHERE c.owner_id = ? AND c.conversation_id = ? AND b.work_id = ?
        AND c.imported_blob_id IN (SELECT value FROM json_each(?))
    `).all(cont.owner_id, cont.conversation_id, cont.work_id, JSON.stringify([...allowedBlobs])) as {
      id: string;
      imported_blob_id: string;
    }[];
    for (const cand of candRows) {
      if (!candidateByBlob.has(cand.imported_blob_id)) candidateByBlob.set(cand.imported_blob_id, cand.id);
    }
    for (const blob of blobRows) {
      const candidateId = candidateByBlob.get(blob.id);
      blobs.push({
        blobId: blob.id,
        digest: blob.digest,
        mimeType: blob.mime_type,
        durationMs: blob.duration_ms,
        ...(candidateId ? { candidateId } : {}),
      });
    }
  }
  return { revisions, blobs };
}

export function continuationSubtitleCommandId(
  continuationId: string,
  runId: string,
  source: RevisionRef,
): string {
  return digestOf(["cont-subtitle", continuationId, runId, source.artifactId, source.revisionId]);
}

/**
 * 核实当前受控接续是否满足“本轮真实委托明确要求同步字幕 + 触发运行成功产出唯一配音修订”条件，
 * 并检查该配音修订在本作品内是否已有已认可字幕或未认可字幕草稿（严格同源、同作品、不覆盖已认可、至多一次幂等）。
 */
export function resolveContinuationSpeechSubtitleTarget(
  db: AgentDatabase,
  cont: Pick<
    ContinuationRow,
    "id" | "owner_id" | "conversation_id" | "work_id" | "source_request_id" | "continuation_request_id" | "source_message_id" | "source_message_seq" | "proposal_id" | "run_id" | "delivery_run_id" | "state" | "delegation_json"
  >,
  options?: { allowWaitingOrEnqueued?: boolean },
): ContinuationSpeechSubtitleHandoff | null {
  const validState = options?.allowWaitingOrEnqueued
    ? cont.state === "waiting_for_run" || cont.state === "enqueued" || cont.state === "running"
    : cont.state === "running";
  if (!validState || !cont.run_id || cont.delivery_run_id !== null) return null;
  const contSeq = continuationRequestQueueSeq(db, cont);
  const evaluation = evaluateLaterUserMessages(db, cont, contSeq !== undefined ? { ignoreQueuedAfterSeq: contSeq } : undefined);
  if (evaluation.effect === "cancel") return null;

  const delegation = parseDelegationPayload(cont.delegation_json);
  // 历史显式标记 requiresSubtitles === false 时保守拒绝；afterRun="auto_edit_draft" 挂载的接续默认允许对唯一配音修订生成同步字幕草稿。
  if (!delegation || delegation.requiresSubtitles !== true) return null;
  const turnFacts = resolveTurnEffectiveInstructionFacts(
    db,
    { ownerId: cont.owner_id, conversationId: cont.conversation_id },
    { activeContinuation: cont, targetScope: { workId: cont.work_id } },
  );
  if (
    !turnFacts.ok
    || turnFacts.scopeCorrupt
    || turnFacts.facts.factsCorrupt
    || turnFacts.facts.watchOnly
    || turnFacts.facts.explicitStopOrCancel
    || turnFacts.facts.subtitleDecision.forbidsSubtitles
    || turnFacts.facts.subtitleDecision.conflict
  ) {
    return null;
  }

  const run = stmt(db, `
    SELECT id, owner_id, conversation_id, work_id, proposal_id, state
    FROM production_runs WHERE id = ?
  `).get(cont.run_id) as {
    id: string;
    owner_id: string;
    conversation_id: string;
    work_id: string | null;
    proposal_id: string | null;
    state: string;
  } | undefined;
  if (
    !run
    || run.state !== "succeeded"
    || run.owner_id !== cont.owner_id
    || run.conversation_id !== cont.conversation_id
    || run.work_id !== cont.work_id
  ) {
    return null;
  }
  if (run.proposal_id) {
    const auth = stmt(db, "SELECT 1 FROM authorizations WHERE run_id = ? AND proposal_id = ? LIMIT 1")
      .get(run.id, cont.proposal_id);
    if (!auth) return null;
  }

  const succeededOps = stmt(db, `
    SELECT o.spec_json, o.output_revision_id, o.output_blob_id,
      ar.artifact_id, ar.content_json, a.owner_id, a.conversation_id, a.work_id, pb.purged_at
    FROM production_operations o
    JOIN artifact_revisions ar ON ar.id = o.output_revision_id
    JOIN artifacts a ON a.id = ar.artifact_id
    JOIN production_blobs pb ON pb.id = o.output_blob_id AND pb.owner_id = a.owner_id
    WHERE o.run_id = ? AND o.state = 'succeeded'
      AND o.output_revision_id IS NOT NULL AND o.output_blob_id IS NOT NULL
  `).all(run.id) as Array<{
    spec_json: string;
    output_revision_id: string;
    output_blob_id: string;
    artifact_id: string;
    content_json: string;
    owner_id: string;
    conversation_id: string;
    work_id: string | null;
    purged_at: string | null;
  }>;

  const speechOutputs: RevisionRef[] = [];
  let hasVideoOutput = false;
  for (const op of succeededOps) {
    const spec = JSON.parse(op.spec_json) as { kind?: string };
    if (spec.kind === "video") {
      hasVideoOutput = true;
      continue;
    }
    if (spec.kind !== "speech") continue;
    if (
      op.owner_id !== cont.owner_id
      || op.conversation_id !== cont.conversation_id
      || (op.work_id !== null && op.work_id !== cont.work_id)
      || op.purged_at !== null
    ) {
      continue;
    }
    const content = JSON.parse(op.content_json) as { format?: string; mimeType?: string; durationMs?: number | null };
    if (content.format !== "media" || !content.mimeType?.startsWith("audio/") || content.durationMs == null) continue;
    speechOutputs.push({ artifactId: op.artifact_id, revisionId: op.output_revision_id });
  }
  // 仅在纯配音触发运行（无视频原片产出）且产出唯一可证语音修订时走原生零模型同步字幕短路；
  // 多模态视频+配音整片运行返回 null，交由 Pi 续剪回合自主依次执行 create_subtitles -> inspect_shot_candidates -> update_work_memory -> render_project。
  if (hasVideoOutput || speechOutputs.length !== 1) return null;
  const source = speechOutputs[0]!;
  const commandId = continuationSubtitleCommandId(cont.id, run.id, source);

  const existingSubtitles = stmt(db, `
    SELECT a.id AS artifact_id, r.id AS revision_id, r.revision_number, r.digest
    FROM artifact_revisions r
    JOIN artifacts a ON a.id = r.artifact_id
    WHERE a.owner_id = ? AND a.conversation_id = ? AND a.work_id = ?
      AND json_extract(r.content_json, '$.format') = 'subtitles'
      AND json_extract(r.content_json, '$.source.artifactId') = ?
      AND json_extract(r.content_json, '$.source.revisionId') = ?
    ORDER BY r.rowid DESC
  `).all(cont.owner_id, cont.conversation_id, cont.work_id, source.artifactId, source.revisionId) as Array<{
    artifact_id: string;
    revision_id: string;
    revision_number: number;
    digest: string;
  }>;

  for (const sub of existingSubtitles) {
    const approved = stmt(db, `
      SELECT 1 FROM work_review_confirmations
      WHERE owner_id = ? AND conversation_id = ? AND work_id = ?
        AND action IN ('approve', 'approve_and_continue')
        AND json_extract(subject_json, '$.kind') = 'artifact_revision'
        AND json_extract(subject_json, '$.artifactId') = ?
        AND json_extract(subject_json, '$.revisionId') = ?
      LIMIT 1
    `).get(cont.owner_id, cont.conversation_id, cont.work_id, sub.artifact_id, sub.revision_id);
    if (approved) {
      return { kind: "already_approved", workId: cont.work_id, source };
    }
  }

  if (existingSubtitles.length > 0) {
    const latest = existingSubtitles[0]!;
    const receiptRow = stmt(db, `
      SELECT 1 FROM command_receipts
      WHERE owner_id = ? AND operation = 'createSubtitleTrack' AND target_id = ? AND command_id = ?
      LIMIT 1
    `).get(cont.owner_id, cont.work_id, commandId);
    return {
      kind: "existing_unapproved_draft",
      workId: cont.work_id,
      source,
      commandId,
      createdByContinuation: Boolean(receiptRow),
      subtitle: {
        artifactId: latest.artifact_id,
        revisionId: latest.revision_id,
        revisionNumber: latest.revision_number,
      },
    };
  }

  return {
    kind: "needs_create",
    workId: cont.work_id,
    source,
    commandId,
    stylePreset: "clean_bottom",
  };
}

function assertContinuationAssetRefsAllowed(
  db: AgentDatabase,
  cont: ContinuationRow,
  includeDeliveryRun: boolean,
  options: {
    inputRevisionIds?: readonly string[];
    inputBlobIds?: readonly string[];
    musicCandidateIds?: readonly string[];
  },
): void {
  if (!options.inputRevisionIds?.length && !options.inputBlobIds?.length && !options.musicCandidateIds?.length) {
    return;
  }
  const { allowedRevisions, allowedBlobs } = resolveContinuationAllowSet(db, cont, includeDeliveryRun);

  for (const revisionId of options.inputRevisionIds ?? []) {
    const revRow = stmt(db, `
      SELECT a.owner_id, a.conversation_id, a.work_id
      FROM artifact_revisions r
      JOIN artifacts a ON a.id = r.artifact_id
      WHERE r.id = ?
    `).get(revisionId) as { owner_id: string; conversation_id: string; work_id: string | null } | undefined;
    if (!revRow || revRow.owner_id !== cont.owner_id || revRow.conversation_id !== cont.conversation_id) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "自动接续不能引用他人或其他会话的素材修订。");
    }
    if (revRow.work_id !== null && revRow.work_id !== cont.work_id) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "自动接续不能混入其他作品的素材修订。");
    }
    if (!allowedRevisions.has(revisionId)) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "该素材修订不在本次委托与获授权产出的允许清单内，不能在自动接续中混入未授权的新旧版或私有草稿。");
    }
  }

  for (const blobId of options.inputBlobIds ?? []) {
    const blobRow = stmt(db, `
      SELECT owner_id, conversation_id, purged_at FROM production_blobs WHERE id = ?
    `).get(blobId) as { owner_id: string; conversation_id: string; purged_at: string | null } | undefined;
    if (!blobRow || blobRow.owner_id !== cont.owner_id || blobRow.purged_at !== null) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "自动接续不能引用他人、已清理或不存在的媒体文件。");
    }
    if (blobRow.conversation_id !== cont.conversation_id) {
      // 跨会话同账号 blob 仅允许经由本次允许清单内的 library_import 修订合法引入；裸跨会话 blob 仍严格拦截。
      const viaAllowedImport = allowedRevisions.size > 0 && Boolean(
        stmt(db, `
          SELECT 1 FROM revision_blob_links l
          JOIN artifact_revisions r ON r.id = l.revision_id
          JOIN artifacts a ON a.id = r.artifact_id
          WHERE l.blob_id = ?
            AND r.origin_kind = 'library_import'
            AND r.id IN (SELECT value FROM json_each(?))
            AND a.owner_id = ? AND a.conversation_id = ?
            AND (a.work_id IS NULL OR a.work_id = ?)
          LIMIT 1
        `).get(blobId, JSON.stringify([...allowedRevisions]), cont.owner_id, cont.conversation_id, cont.work_id),
      );
      if (!viaAllowedImport) {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", "自动接续不能引用他人或其他会话的媒体文件。");
      }
    }
    const crossWorkBlob = stmt(db, `
      SELECT r.work_id FROM production_operations o
      JOIN production_runs r ON r.id = o.run_id
      WHERE o.output_blob_id = ? AND r.conversation_id = ? AND r.work_id <> ?
      LIMIT 1
    `).get(blobId, cont.conversation_id, cont.work_id) as { work_id: string } | undefined;
    if (crossWorkBlob) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "自动接续不能混入其他作品的生产输出。");
    }
    if (!allowedBlobs.has(blobId)) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "该媒体文件不在本次委托与获授权产出的允许清单内，不能在自动接续中混入未授权素材。");
    }
  }

  for (const candidateId of options.musicCandidateIds ?? []) {
    const candRow = stmt(db, `
      SELECT c.owner_id, c.conversation_id, c.imported_blob_id, b.work_id
      FROM material_candidates c
      JOIN material_search_batches b ON b.id = c.batch_id
      WHERE c.id = ?
    `).get(candidateId) as { owner_id: string; conversation_id: string; imported_blob_id: string | null; work_id: string | null } | undefined;
    if (!candRow || candRow.owner_id !== cont.owner_id || candRow.conversation_id !== cont.conversation_id || candRow.work_id !== cont.work_id) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "自动接续不能引用其他作品或未绑定的音乐候选署名。");
    }
    if (!candRow.imported_blob_id || !allowedBlobs.has(candRow.imported_blob_id)) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "该音乐候选不在本次委托冻结的允许素材清单内。");
    }
  }
}

/**
 * 校验普通自动续剪中 update_work_memory 补丁边界：
 * 1) 交付前 QC 阶段一律禁止；
 * 2) 严格绑定 cont.work_id，禁止跨作品写入；
 * 3) 严禁替用户伪造 referenceSamples.status="approved" 或 replace 清空未批准小样；
 * 4) 严禁通过 merge / replace 解锁、删除、覆盖或改判已有结构化锁段（lockCut: true）；
 * 5) 新增/更新的 shotDecisions 引用修订与媒体文件必须属于本次允许清单（或保留已有记忆记录）。
 */
export function assertContinuationWorkMemoryPatchAllowed(
  db: AgentDatabase,
  cont: ContinuationRow,
  patch: DirectorWorkMemoryPatch,
): void {
  if (isDeliveryQcContinuation(cont)) {
    throw new AgentToolError("AUTHORIZATION_REQUIRED", "交付前质检阶段禁止调用 update_work_memory 修改作品记忆。");
  }
  if (!patch.workId || patch.workId !== cont.work_id) {
    throw new AgentToolError("TARGET_SCOPE_MISMATCH", "自动接续严格绑定原作品，禁止跨作品修改创作记忆。");
  }

  const existingMem = readWorkDirectorMemoryRow(db, cont.owner_id, cont.conversation_id, cont.work_id)?.memory;
  const existingSamples = existingMem?.referenceSamples ?? [];
  if (patch.referenceSamples?.some(s => s.status === "approved")) {
    throw new AgentToolError("AUTHORIZATION_REQUIRED", "后台自动续剪禁止替用户伪造参考图小样审批（status=\"approved\"）。");
  }
  if (patch.mode === "replace" && existingSamples.length > 0) {
    const nextSamples = patch.referenceSamples ?? [];
    for (const prior of existingSamples) {
      if (prior.status === "approved") continue;
      const kept = nextSamples.find(s => s.referenceKey === prior.referenceKey && s.status !== "approved");
      if (!kept) {
        throw new AgentToolError("AUTHORIZATION_REQUIRED", "后台自动续剪禁止通过 replace 清空或改写已有待审参考图小样记录。");
      }
    }
  }

  const existingDecisions = existingMem?.shotDecisions ?? [];
  const existingActive = resolveActiveDecisionByScope(existingDecisions);
  const lockedEntries = [...existingActive.activeByScope.entries()].filter(
    ([, entry]) => entry.decision.verdict === "selected" && entry.decision.lockCut === true,
  );
  if (lockedEntries.length > 0) {
    const incoming = patch.shotDecisions ?? [];
    if (patch.mode === "replace") {
      for (const [scopeKey, locked] of lockedEntries) {
        const lockedWindow = normalizeDecisionWindow(locked.decision);
        const explicitlyRetained = incoming.some(d => {
          if (d.verdict !== "selected" || d.lockCut === false) return false;
          if (!decisionMatchesMediaTarget(locked.decision, {
            revisionId: d.revisionId ?? null,
            blobId: d.blobId ?? null,
            blobDigest: d.digest,
          })) {
            return false;
          }
          const incomingWindow = normalizeDecisionWindow(d);
          return incomingWindow.startMs === lockedWindow.startMs && incomingWindow.endMs === lockedWindow.endMs;
        });
        if (!explicitlyRetained) {
          throw new AgentToolError(
            "AUTHORIZATION_REQUIRED",
            `后台自动续剪禁止通过 replace 清空、删除或改写已有结构化锁段（${locked.decision.shotLabel || scopeKey}，lockCut: true）。`,
          );
        }
      }
    }
    const simulated = patch.mode === "replace"
      ? replaceShotDecisions(existingDecisions, incoming)
      : mergeShotDecisions(existingDecisions, incoming);
    const nextActive = resolveActiveDecisionByScope(simulated);
    for (const [scopeKey, locked] of lockedEntries) {
      const nextEntry = nextActive.activeByScope.get(scopeKey);
      if (!nextEntry || nextEntry.decision.verdict !== "selected" || nextEntry.decision.lockCut !== true) {
        throw new AgentToolError(
          "AUTHORIZATION_REQUIRED",
          `后台自动续剪禁止删除、解锁或改判已有结构化锁段（${locked.decision.shotLabel || scopeKey}，lockCut: true）。`,
        );
      }
    }
    // 防跨标签或缩窗绕过：若新写入决定命中同一素材且源窗重叠已有锁段，却试图改判非 selected 或取消 lockCut，同样硬拦。
    for (const d of incoming) {
      for (const [, locked] of lockedEntries) {
        const sameTarget = decisionMatchesMediaTarget(locked.decision, {
          revisionId: d.revisionId ?? null,
          blobId: d.blobId ?? null,
          blobDigest: d.digest,
        });
        if (!sameTarget) continue;
        const incomingWindow = normalizeDecisionWindow(d);
        if (
          incomingWindow.startMs !== undefined
          && incomingWindow.endMs !== undefined
          && !sourceWindowsOverlap(locked.decision, { startMs: incomingWindow.startMs, endMs: incomingWindow.endMs })
        ) {
          continue;
        }
        if (d.verdict !== "selected" || d.lockCut === false) {
          throw new AgentToolError(
            "AUTHORIZATION_REQUIRED",
            `后台自动续剪禁止跨标签或重叠窗口解锁、覆盖已有结构化锁段（${locked.decision.shotLabel || locked.decision.digest}，lockCut: true）。`,
          );
        }
      }
    }
  }

  if (patch.shotDecisions?.length) {
    const existingRevisionIds = new Set(existingDecisions.map(d => d.revisionId).filter((v): v is string => Boolean(v)));
    const existingBlobIds = new Set(existingDecisions.map(d => d.blobId).filter((v): v is string => Boolean(v)));
    const extraRevs = [...new Set(
      patch.shotDecisions
        .map(d => d.revisionId)
        .filter((id): id is string => typeof id === "string" && id.length > 0 && !existingRevisionIds.has(id)),
    )];
    const extraBlobs = [...new Set(
      patch.shotDecisions
        .map(d => d.blobId)
        .filter((id): id is string => typeof id === "string" && id.length > 0 && !existingBlobIds.has(id)),
    )];
    if (extraRevs.length > 0 || extraBlobs.length > 0) {
      assertContinuationAssetRefsAllowed(db, cont, false, {
        inputRevisionIds: extraRevs,
        inputBlobIds: extraBlobs,
      });
    }
  }
}

export function assertContinuationToolAllowed(
  db: AgentDatabase,
  requestId: string,
  toolName: string,
  options?: {
    workId?: string | null;
    runId?: string;
    proposalId?: string;
    artifactId?: string;
    revisionId?: string;
    targetArtifactId?: string;
    targetRevisionId?: string;
    patchRunId?: string;
    patchBaseRevisionId?: string;
    selectArtifactId?: string;
    selectRevisionId?: string;
    subtitleSource?: RevisionRef;
    activate?: boolean;
    editAction?: "read" | "suggest" | "revise" | "direct" | "recut" | "patch" | "select_revision";
    isLocalRenderAdmission?: boolean;
    /** 仅限 BusinessTools.editVideo(action="patch") 在 delivery_qc 内部执行已验局部补丁渲染时透传，外部/模型直接调 render_project 绝不可置 true。 */
    viaQcEditPatch?: boolean;
    renderPurpose?: ProductionSpec["purpose"];
    hasReviewInputs?: boolean;
    hasCodeProject?: boolean;
    overwritesExistingDraft?: boolean;
    hasParentRun?: boolean;
    inputRevisionIds?: readonly string[];
    inputBlobIds?: readonly string[];
    musicCandidateIds?: readonly string[];
  },
): ContinuationRow | null {
  const cont = requireLiveContinuation(db, requestId);
  if (!cont) return null;
  const inDeliveryQc = isDeliveryQcContinuation(cont);
  const delegation = JSON.parse(cont.delegation_json) as ContinuationDelegationPayload;
  const deliveryQc = delegation.deliveryQc;

  // 严格分权：delivery_qc 绝不继承普通续剪的 render_project / inspect_shot_candidates / update_work_memory / create_subtitles；
  // 普通续剪绝不继承 delivery_qc 的 review_media 与 edit_video(patch/read)。
  if (inDeliveryQc) {
    const allowedInQc = QC_CONTINUATION_ACTIVE_TOOL_SET.has(toolName)
      || (toolName === "render_project" && options?.viaQcEditPatch === true);
    if (!allowedInQc) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        toolName === "render_project"
          ? "交付前质检阶段禁止直接调用 render_project 重排成片，仅允许对问题段调用 edit_video(action=\"patch\")。"
          : toolName === "update_work_memory"
            ? "交付前质检阶段禁止调用 update_work_memory 修改作品记忆。"
            : toolName === "inspect_shot_candidates"
              ? "交付前质检阶段禁止调用 inspect_shot_candidates，请仅使用 review_media 或有权 read_artifact 核查当前待检成片。"
              : toolName === "create_subtitles"
                ? "交付前质检阶段禁止调用 create_subtitles。"
                : toolName === "prepare_production"
                  ? "交付前质检阶段仅允许基于已有产出做本地免费局改与复校，禁止发起新的付费提案或新增费用。"
                  : "交付前质检阶段仅开放最小本地审片与局部修补工具集，禁止该操作。",
      );
    }
  } else {
    if (!CONTINUATION_ACTIVE_TOOL_SET.has(toolName)) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        toolName === "review_media"
          ? "普通自动续剪阶段不开放 review_media，仅交付前成片回看复校阶段允许调用。"
          : toolName === "prepare_production"
            ? "自动接续阶段仅允许基于已有产出做本地免费混剪与交付，不能重新发起付费提案、换源或新增费用。"
            : toolName === "import_library_asset"
              ? "自动接续阶段禁止跨会话检索或导入作品库素材。"
              : toolName === "confirm_review" || toolName === "record_work_feedback"
                ? "自动接续不能伪造用户审阅认可、定稿或反馈。"
                : toolName === "publish_project"
                  ? "自动接续阶段仅允许本地免费音视频混剪，禁止封存或修改代码工程。"
                  : toolName === "deliver_artifacts"
                    ? "自动接续只能通过免费本地混剪（render_project / edit_video direct）交付成片，不能使用 deliver_artifacts 写入或覆盖草稿。"
                    : "自动接续阶段仅允许读取本次绑定运行/提案/作品与允许清单内素材，并在原作品内完成本地免费导演编排与混剪，禁止该操作。",
      );
    }
  }

  // 普通续剪同步字幕草稿（支持纯配音受控移交 + 多模态视频+配音整片闭环中基于允许清单音源生成待审字幕草稿）。
  if (toolName === "create_subtitles") {
    if (!options?.workId || options.workId !== cont.work_id) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "自动接续生成同步字幕严格绑定原作品，不能跨作品操作。");
    }
    const src = options.subtitleSource;
    if (!src?.artifactId || !src?.revisionId) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "自动接续生成同步字幕必须指定允许清单内的确切音源修订。");
    }
    const handoff = resolveContinuationSpeechSubtitleTarget(db, cont);
    if (handoff) {
      if (src.artifactId !== handoff.source.artifactId || src.revisionId !== handoff.source.revisionId) {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", "自动接续仅允许基于本次触发运行产出的确切配音修订生成同步字幕，禁止使用其他素材或修订。");
      }
      if (handoff.kind === "already_approved") {
        throw new AgentToolError("AUTHORIZATION_REQUIRED", "该配音已存在已认可的同步字幕，自动接续禁止覆盖或重复生成。");
      }
      if (handoff.kind === "existing_unapproved_draft" && !handoff.createdByContinuation) {
        throw new AgentToolError("AUTHORIZATION_REQUIRED", "该配音已存在待认可的同步字幕草稿，请先等待用户在工作台核对并认可。");
      }
      return cont;
    }
    // 多模态整片闭环：历史缺省或显式 requiresSubtitles !== true 一律保守拒绝；仅明确授权且未禁字幕时放行。
    if (delegation.requiresSubtitles !== true) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "原委托未授权或禁止自动生成同步字幕。");
    }
    const turnFacts = resolveTurnEffectiveInstructionFacts(
      db,
      { ownerId: cont.owner_id, conversationId: cont.conversation_id },
      { activeContinuation: cont, targetScope: { workId: cont.work_id } },
    );
    if (
      !turnFacts.ok
      || turnFacts.scopeCorrupt
      || turnFacts.facts.factsCorrupt
      || turnFacts.facts.watchOnly
      || turnFacts.facts.explicitStopOrCancel
      || turnFacts.facts.subtitleDecision.forbidsSubtitles
      || turnFacts.facts.subtitleDecision.conflict
    ) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "当前委托指令禁止或不支持自动生成同步字幕。");
    }
    assertContinuationAssetRefsAllowed(db, cont, false, { inputRevisionIds: [src.revisionId] });
    const srcRow = stmt(db, `
      SELECT a.id AS artifact_id, a.owner_id, a.conversation_id, a.work_id, r.content_json
      FROM artifact_revisions r
      JOIN artifacts a ON a.id = r.artifact_id
      WHERE r.id = ?
    `).get(src.revisionId) as {
      artifact_id: string;
      owner_id: string;
      conversation_id: string;
      work_id: string | null;
      content_json: string;
    } | undefined;
    if (!srcRow || srcRow.artifact_id !== src.artifactId || srcRow.owner_id !== cont.owner_id || srcRow.conversation_id !== cont.conversation_id) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "目标音源修订不存在或不属于当前会话。");
    }
    const srcContent = JSON.parse(srcRow.content_json) as { format?: string; mimeType?: string };
    if (srcContent.format !== "media" || (!srcContent.mimeType?.startsWith("audio/") && !srcContent.mimeType?.startsWith("video/"))) {
      throw new AgentToolError("INVALID_INPUT", "同步字幕来源必须为允许清单内的有效音频或视频修订。");
    }
    const existingApprovedSub = stmt(db, `
      SELECT 1 FROM artifact_revisions r
      JOIN artifacts a ON a.id = r.artifact_id
      JOIN work_review_confirmations c
        ON c.owner_id = a.owner_id
       AND c.conversation_id = a.conversation_id
       AND c.work_id = a.work_id
       AND c.action IN ('approve', 'approve_and_continue')
       AND json_extract(c.subject_json, '$.kind') = 'artifact_revision'
       AND json_extract(c.subject_json, '$.artifactId') = a.id
       AND json_extract(c.subject_json, '$.revisionId') = r.id
      WHERE a.owner_id = ? AND a.conversation_id = ? AND a.work_id = ?
        AND json_extract(r.content_json, '$.format') = 'subtitles'
        AND json_extract(r.content_json, '$.source.artifactId') = ?
        AND json_extract(r.content_json, '$.source.revisionId') = ?
      LIMIT 1
    `).get(cont.owner_id, cont.conversation_id, cont.work_id, src.artifactId, src.revisionId);
    if (existingApprovedSub) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "该音源已存在已认可的同步字幕，自动接续禁止覆盖或重复生成。");
    }
    return cont;
  }

  // 交付前 QC 复查阶段受控放行本机 review_media（严格限定原作品与允许清单）。
  if (toolName === "review_media") {
    if (options?.workId && options.workId !== cont.work_id) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "交付前复查严格绑定原作品，禁止跨作品审片。");
    }
    if (options?.targetRevisionId) {
      const { allowedRevisions } = resolveContinuationAllowSet(db, cont, true);
      if (!allowedRevisions.has(options.targetRevisionId)) {
        throw new AgentToolError("AUTHORIZATION_REQUIRED", "交付前复查仅允许诊断本委托允许清单及当前待复校成片修订。");
      }
    }
    return cont;
  }

  // 普通续剪多候选选镜抽帧核验：严格绑定 cont.work_id 且全部候选/参考必须属于允许清单。
  if (toolName === "inspect_shot_candidates") {
    if (!options?.workId || options.workId !== cont.work_id) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "自动接续选镜核验严格绑定原作品，禁止跨作品核验。");
    }
    assertContinuationAssetRefsAllowed(db, cont, false, {
      ...(options.inputRevisionIds ? { inputRevisionIds: options.inputRevisionIds } : {}),
      ...(options.inputBlobIds ? { inputBlobIds: options.inputBlobIds } : {}),
    });
    return cont;
  }

  // 普通续剪导演记忆/选镜取舍落库：严格绑定 cont.work_id（详细锁段与防伪审批保护由 assertContinuationWorkMemoryPatchAllowed 执行）。
  if (toolName === "update_work_memory") {
    if (!options?.workId || options.workId !== cont.work_id) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "自动接续更新作品记忆严格绑定原作品，禁止跨作品修改。");
    }
    return cont;
  }

  if (toolName === "read_run") {
    const runId = options?.runId;
    const qcRunIds = new Set<string>([
      ...(deliveryQc?.checkedRunIds ?? []),
      ...(deliveryQc?.runHistory?.map(h => h.runId) ?? []),
      ...(deliveryQc?.currentRunId ? [deliveryQc.currentRunId] : []),
      ...(deliveryQc?.pendingPatchRunId ? [deliveryQc.pendingPatchRunId] : []),
    ]);
    const allowedRun = runId !== undefined && (
      runId === cont.run_id
      || (cont.delivery_run_id !== null && runId === cont.delivery_run_id)
      || (inDeliveryQc && qcRunIds.has(runId))
    );
    if (!allowedRun) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "自动接续仅允许读取本次绑定的运行记录，不能读取其他运行或跨作品记录。");
    }
    return cont;
  }

  if (toolName === "read_proposal") {
    if (!cont.proposal_id || !options?.proposalId || options.proposalId !== cont.proposal_id) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "自动接续仅允许读取本次绑定的提案记录，不能读取其他提案。");
    }
    return cont;
  }

  if (toolName === "read_work") {
    if (!options?.workId || options.workId !== cont.work_id) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "自动接续严格绑定原作品，不能跨作品读取。");
    }
    if (options.activate) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "自动接续阶段不允许激活或切换创作工作区。");
    }
    return cont;
  }

  if (toolName === "read_artifact") {
    const artifactId = options?.artifactId;
    const revisionId = options?.revisionId;
    if (!artifactId || !revisionId) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "自动接续读取产物必须指定本次允许清单内的准确修订。");
    }
    const revRow = stmt(db, `
      SELECT a.id AS artifact_id, a.owner_id, a.conversation_id, a.work_id, a.kind, r.content_json
      FROM artifact_revisions r
      JOIN artifacts a ON a.id = r.artifact_id
      WHERE r.id = ?
    `).get(revisionId) as {
      artifact_id: string;
      owner_id: string;
      conversation_id: string;
      work_id: string | null;
      kind: string;
      content_json: string;
    } | undefined;
    if (!revRow || revRow.artifact_id !== artifactId || revRow.owner_id !== cont.owner_id || revRow.conversation_id !== cont.conversation_id) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "自动接续不能读取他人或其他会话的产物修订。");
    }
    if (revRow.work_id !== null && revRow.work_id !== cont.work_id) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "自动接续不能读取其他作品的产物修订。");
    }
    const contentFormat = (JSON.parse(revRow.content_json) as { format?: string }).format;
    if (revRow.kind === "project" || contentFormat === "project" || contentFormat === "file") {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "自动接续阶段禁止读取代码工程或作品库文件。");
    }
    const { allowedRevisions } = resolveContinuationAllowSet(db, cont, true);
    if (!allowedRevisions.has(revisionId)) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "该产物修订不在本次委托与获授权产出的允许清单内，自动接续禁止读取未绑定或未授权草稿。");
    }
    return cont;
  }

  if (toolName === "edit_video") {
    const action = options?.editAction;
    if (inDeliveryQc) {
      if (action === "read") {
        if (options?.workId && options.workId !== cont.work_id) {
          throw new AgentToolError("TARGET_SCOPE_MISMATCH", "交付前质检读取剪辑记录严格绑定原作品，不能跨作品读取。");
        }
        return cont;
      }
      if (action === "patch") {
        if (options?.workId && options.workId !== cont.work_id) {
          throw new AgentToolError("TARGET_SCOPE_MISMATCH", "交付前局部修复严格绑定原作品，不能跨作品操作。");
        }
        if (options?.patchRunId && deliveryQc?.currentRunId && options.patchRunId !== deliveryQc.currentRunId) {
          throw new AgentToolError("TARGET_SCOPE_MISMATCH", "交付前局部修复仅允许作用于当前待复校成片运行。");
        }
        if (deliveryQc?.pendingPatchRunId || deliveryQc?.phase === "waiting_reverify") {
          throw new AgentToolError("RUN_BUSY", "本轮交付前复查已提交过一次局部修复渲染，请等待新版本渲染并完成复校后再决定下一步。");
        }
        if (hasContinuationMemoryGuardTrip(db, cont)) {
          throw new AgentToolError("AUTHORIZATION_REQUIRED", formatFfmpegMemoryGuardResubmitBlockedMessage());
        }
        return cont;
      }
      if (action === "select_revision") {
        if (options?.workId && options.workId !== cont.work_id) {
          throw new AgentToolError("TARGET_SCOPE_MISMATCH", "交付前质检版本择优严格绑定原作品，不能跨作品操作。");
        }
        if (
          options?.selectArtifactId
          && deliveryQc?.currentArtifactId
          && options.selectArtifactId !== deliveryQc.currentArtifactId
        ) {
          throw new AgentToolError("TARGET_SCOPE_MISMATCH", "交付前质检仅允许在同一交付成片构件的已成功修订间择优。");
        }
        if (deliveryQc?.pendingPatchRunId) {
          throw new AgentToolError("RUN_BUSY", "本轮交付前复查已有局部修复渲染在途，请等待在途渲染终结后再比较与选定版本。");
        }
        return cont;
      }
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        "交付前质检阶段 edit_video 仅允许 read、针对当前待复校成片的局部 patch 或同构件修订择优 select_revision，严禁 direct / recut / suggest / revise 推倒重排全片。",
      );
    }
    if (action !== "direct") {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        action === "patch"
          ? "自动接续仅按原委托完成本地免费直剪/混剪成片，不能借委托擅自改写既有成片或原片。"
          : "自动接续阶段仅支持基于本次原片与冻结素材的本地免费直剪（direct），禁止其他剪辑或查询操作。",
      );
    }
    if (!options?.workId || options.workId !== cont.work_id) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "自动接续严格绑定原作品，不能跨作品操作。");
    }
    if (hasContinuationMemoryGuardTrip(db, cont)) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", formatFfmpegMemoryGuardResubmitBlockedMessage());
    }
    return cont;
  }

  // render_project 强约束（普通续剪直出初剪草稿，或 delivery_qc 内部经已验 edit_video(patch) 受理局部续版）。
  if (!options?.workId || options.workId !== cont.work_id) {
    throw new AgentToolError("TARGET_SCOPE_MISMATCH", "自动接续严格绑定原作品，不能跨作品操作。");
  }
  if (hasContinuationMemoryGuardTrip(db, cont)) {
    throw new AgentToolError("AUTHORIZATION_REQUIRED", formatFfmpegMemoryGuardResubmitBlockedMessage());
  }
  if (options.renderPurpose !== "draft") {
    throw new AgentToolError("AUTHORIZATION_REQUIRED", "自动接续仅允许生成本地剪辑草稿（purpose=\"draft\"），不能绕过正式审阅认可。");
  }
  if (options.hasReviewInputs) {
    throw new AgentToolError("AUTHORIZATION_REQUIRED", "自动接续不能引用或消费用户审阅认可依据。");
  }
  if (options.hasCodeProject) {
    throw new AgentToolError("AUTHORIZATION_REQUIRED", "自动接续仅允许本地免费音视频拼接与混剪，禁止代码工程（code_project）渲染。");
  }
  if (inDeliveryQc) {
    if (options.overwritesExistingDraft && !options.hasParentRun) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "交付前局部修复必须沿当前待复校成片运行续版（保留既有版本），禁止直接覆盖无关草稿。");
    }
    if (options.isLocalRenderAdmission && deliveryQc?.pendingPatchRunId) {
      throw new AgentToolError("RUN_BUSY", "本轮交付前复查已提交过局部修复渲染，不能在同一复查回合内重复发起多次渲染。");
    }
  } else {
    if (options.overwritesExistingDraft) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "自动接续必须新建剪辑草稿，禁止覆盖已有或未受理草稿修订。");
    }
    if (options.hasParentRun) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "自动接续不能改写或继承既有成片运行。");
    }
    if (options.isLocalRenderAdmission && cont.delivery_run_id !== null) {
      throw new AgentToolError("RUN_BUSY", "本次自动接续已提交过本地成片混剪，不能重复发起多次渲染。");
    }
  }

  // 严格资产白名单校验：仅允许本次获授权触发运行的产出 + 委托冻结合法修订与 blob + 本续剪回合生成的同源同步字幕草稿；
  // 交付前 QC 阶段额外包含本接续自身历史交付运行产出，供 edit_video(patch) 续版保留原版。
  assertContinuationAssetRefsAllowed(db, cont, inDeliveryQc, {
    ...(options.inputRevisionIds ? { inputRevisionIds: options.inputRevisionIds } : {}),
    ...(options.inputBlobIds ? { inputBlobIds: options.inputBlobIds } : {}),
    ...(options.musicCandidateIds ? { musicCandidateIds: options.musicCandidateIds } : {}),
  });

  return cont;
}

function hasPendingEdit(db: AgentDatabase, workId: string): boolean {
  return Boolean(stmt(db, "SELECT 1 FROM edit_jobs WHERE work_id = ? AND state IN ('queued','running','ready') LIMIT 1").get(workId));
}

// 收据与成片匹配只说明实测可信。实测明确不通过时，问题在成片，不能报成缺失收据。
function deliveryReceiptIssue(receipt: FinishingQcReceipt | null, runId: string, matched: boolean) {
  if (isUnverifiedRecoveryQcReceipt(receipt)) return "recovery_evidence_unverified";
  if (!matched || receipt?.deliveryQc?.runId !== runId || !Array.isArray(receipt.blockingCodes)
    || typeof receipt.faststart !== "boolean" || !(Number.isFinite(receipt.durationMs) && (receipt.durationMs ?? 0) > 0)) {
    return "receipt_evidence_unverified";
  }
  if (!receipt.ok || !receipt.faststart || receipt.blockingCodes.length
    || receipt.deliveryQc.actionableDefects.some(d => d.severity === "blocking")
    || receipt.deliveryQc.blockedDefects.some(d => d.severity === "blocking")) return "unresolved_defects";
  return undefined;
}

function verifiedDeliveryCut(
  db: AgentDatabase, cont: ContinuationRow, lineage: Set<string>, artifactId: string, revisionId: string,
) {
  const revision = stmt(db, `
    SELECT revision_number, run_id FROM artifact_revisions WHERE artifact_id = ? AND id = ?
  `).get(artifactId, revisionId) as { revision_number: number; run_id: string } | undefined;
  const run = revision && lineage.has(revision.run_id)
    ? stmt(db, "SELECT * FROM production_runs WHERE id = ?").get(revision.run_id) as RunRow | undefined
    : undefined;
  if (!run || run.owner_id !== cont.owner_id || run.conversation_id !== cont.conversation_id
    || run.work_id !== cont.work_id || run.state !== "succeeded" || !revision) {
    throw new AgentToolError("TARGET_SCOPE_MISMATCH", "只能在同一交付链内选择已成功的成片修订。");
  }
  const final = resolveRunFinalOutput(db, run);
  const receipt = final.ok && final.succeeded && final.opSpec?.kind === "render" && final.receiptVerified
    && final.outputRevision?.artifactId === artifactId && final.outputRevision.revisionId === revisionId
    ? parseFinishingQcReceipt(final.attemptOutput?.detail) : null;
  if (!receipt || isUnverifiedRecoveryQcReceipt(receipt) || receipt.deliveryQc?.runId !== run.id
    || attemptsFor(db, run.id).some(a => a.state === "unknown")) {
    throw new AgentToolError("INVALID_INPUT", "目标修订缺少匹配的本机实测 QC 报告，不能盲目选版。");
  }
  return {
    runId: run.id, revisionId, revisionNumber: revision.revision_number, report: receipt.deliveryQc,
    canRecommend: !deliveryReceiptIssue(receipt, run.id, final.receiptVerified),
  };
}

// 旧工具只移动草稿指针，不推断模型做过版本比较。
export function syncDeliveryQcSelectedRevision(
  db: AgentDatabase, now: string, requestId: string,
  selected: { artifactId: string; revisionId: string; revisionNumber: number; runId: string | null },
): void {
  const cont = requireLiveContinuation(db, requestId);
  if (!cont || !isDeliveryQcContinuation(cont)) throw new AgentToolError("AUTHORIZATION_REQUIRED", "交付复查未激活。");
  const delegation = JSON.parse(cont.delegation_json) as ContinuationDelegationPayload;
  const qc = delegation.deliveryQc!;
  if (qc.pendingPatchRunId) throw new AgentToolError("RUN_BUSY", "局部修复渲染仍在进行。");
  if (selected.artifactId !== qc.currentArtifactId) throw new AgentToolError("TARGET_SCOPE_MISMATCH", "不能跨构件选版。");
  const target = verifiedDeliveryCut(db, cont, collectDeliveryQcSameArtifactLineageRunIds(db, cont, delegation),
    selected.artifactId, selected.revisionId);
  if (target.runId !== selected.runId || target.revisionNumber !== selected.revisionNumber) {
    throw new AgentToolError("TARGET_SCOPE_MISMATCH", "目标运行与修订不匹配。");
  }
  if (target.runId !== qc.currentRunId) {
    delete qc.lastPatchedDefectRanges;
    if (qc.mode === "fix_defects" && !target.report.actionableDefects.some(
      d => d.code !== "subject_identity_review" && d.code !== "lip_sync_visual_review",
    )) qc.mode = "reverify_clean";
  }
  qc.currentRunId = target.runId;
  qc.currentRevisionId = target.revisionId;
  qc.currentRevisionNumber = target.revisionNumber;
  qc.latestReport = target.report;
  syncReceivedFrameBoundary(qc);
  updateStoredContinuation(db, now, cont, { delivery_run_id: target.runId, delegation_json: canonicalJson(delegation) });
}

function ownsDeliveryReview(cont: ContinuationRow, requestId: string): boolean {
  return cont.state === "running" ? cont.continuation_request_id === requestId
    : cont.state === "waiting_for_run" && cont.source_request_id === requestId && !cont.continuation_request_id;
}

/** 与选定草稿同一事务。拒绝时保留当前草稿，不产生推荐版本。 */
export function recordDeliveryDecision(
  db: AgentDatabase, now: string, requestId: string,
  input: RevisionRef & {
    verdict?: DeliveryDecision["verdict"]; reason?: string; comparedRevisionId?: string; unresolved?: readonly string[];
  },
  receivedRevisionIds: readonly string[] = [],
): DeliveryDecision | null {
  const active = requireLiveContinuation(db, requestId);
  const head = stmt(db, `
    SELECT r.id, r.run_id FROM artifacts a JOIN artifact_revisions r ON r.id = a.head_revision_id AND r.artifact_id = a.id
    JOIN requests q ON q.id = ? AND q.owner_id = a.owner_id AND q.conversation_id = a.conversation_id
    WHERE a.id = ? AND a.kind = 'video'
  `).get(requestId, input.artifactId) as { id: string; run_id: string } | undefined;
  const local = !active && head?.run_id ? findDeliveryQcContinuationForRun(db, head.run_id, true) : null;
  const cont = active ?? (local?.source_request_id === requestId ? local : null);
  const explicit = input.verdict !== undefined || input.comparedRevisionId !== undefined || input.unresolved !== undefined;
  if (!cont) {
    if (!explicit) return null;
    throw new AgentToolError("AUTHORIZATION_REQUIRED", "未找到本轮待审成片，不能记录交付判断。");
  }
  const del = JSON.parse(cont.delegation_json) as ContinuationDelegationPayload;
  const qc = del.deliveryQc;
  if (!qc?.active || qc.phase === "done" || !ownsDeliveryReview(cont, requestId)) {
    throw new AgentToolError("DELIVERY_CLOSED", "该交付链已结束或已交给其他请求。");
  }
  if (qc.pendingPatchRunId) throw new AgentToolError("RUN_BUSY", "局部修复渲染仍在进行。");
  if (!head || head.run_id !== qc.currentRunId || head.run_id !== cont.delivery_run_id
    || head.id !== qc.currentRevisionId
    || (qc.currentArtifactId && input.artifactId !== qc.currentArtifactId)) {
    throw new AgentToolError("STALE_REVISION", "当前修订已变化，请以本轮待审版本为准。");
  }
  const req = getRequestRow(db, cont.owner_id, requestId);
  const fresh = evaluateContinuationBaseFreshness(db, cont);
  if (!fresh.fresh) throw new AgentToolError(fresh.code, fresh.message);
  const { constraints, visualAllowed } = resolveContinuationQcFrameAuth(db, cont);
  if (!req || req.state !== "running" || req.stop_requested || req.delivery_closed
    || constraints.factsCorrupt || constraints.watchOnly || constraints.confirmFirst || constraints.forbidsLocalCheck
    || hasPendingEdit(db, cont.work_id) || evaluateLaterUserMessages(db, cont).effect !== "preserve") {
    throw new AgentToolError("AUTHORIZATION_REQUIRED", "原委托已变更、暂停或未获选版授权。");
  }
  const lineage = collectDeliveryQcSameArtifactLineageRunIds(db, cont, del);
  const cut = (id: string) => verifiedDeliveryCut(db, cont, lineage, input.artifactId, id);
  const current = cut(head.id);
  const target = input.revisionId === head.id ? current : cut(input.revisionId);
  const verdict = input.verdict ?? "recommend";
  if (verdict === "reject" && target !== current) {
    throw new AgentToolError("INVALID_INPUT", "不推荐时请指定当前修订。");
  }
  if (verdict === "recommend" && !target.canRecommend) {
    throw new AgentToolError("INVALID_INPUT", "该修订仍有阻断问题或终剪未通过，不能推荐。请核对实测报告、局改或如实说明无法推荐的原因。");
  }
  const reason = input.reason?.trim();
  if (!reason) throw new AgentToolError("INVALID_INPUT", "请说明选版依据或不能推荐的原因。");
  const compared = input.comparedRevisionId;
  if (target !== current && !explicit && active && qc.phase === "reviewing"
    && qc.receivedRevisionByRun?.[target.runId] === target.revisionId && qc.inspectedFrameTimesByRun?.[target.runId]?.length) {
    syncDeliveryQcSelectedRevision(db, now, requestId, { artifactId: input.artifactId, ...target });
    return null;
  }
  const visualReceiptAllowed = req.media_outbound_policy === "allow_bound_model" && visualAllowed
    && !constraints.ambiguousVisualTime;
  const hasPersistedRevisionImage = (revId: string): boolean => {
    if (!qc.receivedRevisionByRun || !qc.inspectedFrameTimesByRun) return false;
    for (const [runId, storedRevId] of Object.entries(qc.receivedRevisionByRun)) {
      if (storedRevId !== revId) continue;
      if ((qc.inspectedFrameTimesByRun[runId]?.length ?? 0) === 0) continue;
      const storedReqId = qc.receivedRequestByRun?.[runId];
      if (!storedReqId || storedReqId !== requestId) continue;
      return true;
    }
    return false;
  };
  const hasRevisionImage = (revId: string): boolean =>
    visualReceiptAllowed && (receivedRevisionIds.includes(revId) || hasPersistedRevisionImage(revId));
  const hasImage = hasRevisionImage(target.revisionId);
  if (verdict === "recommend" && !hasImage) {
    throw new AgentToolError("INVALID_INPUT", "尚无该修订的授权画面接收证据，不能推荐。可按授权核看，或说明无法核实的范围。");
  }
  const currentRun = stmt(db, "SELECT * FROM production_runs WHERE id = ?").get(current.runId) as RunRow;
  const parent = findParentDeliveryCutRevisionId(db, qc, currentRun, input.artifactId, current.revisionId);
  if ((target !== current && compared !== current.revisionId)
    || (verdict === "recommend" && target === current && parent && compared !== parent)) {
    throw new AgentToolError("INVALID_INPUT", "返修选版须核对另一版并提供对应的 comparedRevisionId。");
  }
  if (compared !== undefined) {
    if (!hasImage || compared === target.revisionId || !hasRevisionImage(compared)) {
      throw new AgentToolError("INVALID_INPUT", "比较须有本次请求中两个不同修订的画面接收证据。");
    }
    if (compared !== current.revisionId) cut(compared);
  }
  const rawUnresolved: string[] = [...(input.unresolved ?? [])];
  if (!hasImage) rawUnresolved.push("本轮未取得该版画面接收证据");
  if (!target.canRecommend) rawUnresolved.push("本机终剪检查未通过");
  let hasConcreteBlockingDefects = false;
  for (const issue of [...target.report.actionableDefects, ...target.report.blockedDefects]) {
    if (issue.severity === "blocking" || issue.blockedReason) {
      hasConcreteBlockingDefects = true;
      rawUnresolved.push(issue.message);
    }
  }
  for (const check of target.report.unverifiedChecks) rawUnresolved.push(check.reason);
  const unresolved = dedupeUnresolvedItems(rawUnresolved, { hasConcreteBlockingDefects });
  const decision: DeliveryDecision = {
    verdict, revisionId: verdict === "reject" ? null : target.revisionId, reason,
    ...(compared ? { comparedRevisionId: compared } : {}), unresolved,
  };
  del.deliveryQc = {
    ...qc, active: false, phase: "done", decision,
    status: verdict === "reject" ? "not_recommended" : "delivered_with_disclosures",
    currentRunId: target.runId, currentArtifactId: input.artifactId, currentRevisionId: target.revisionId,
    currentRevisionNumber: target.revisionNumber, latestReport: target.report,
    checkedRunIds: [...new Set([...qc.checkedRunIds, current.runId, target.runId])],
  };
  syncReceivedFrameBoundary(del.deliveryQc);
  updateStoredContinuation(db, now, cont, {
    state: "completed", delivery_run_id: target.runId, delegation_json: canonicalJson(del),
  });
  stmt(db, "UPDATE requests SET delivery_closed = 1, updated_at = ? WHERE id = ?").run(now, requestId);
  const label = verdict === "reject" ? "暂无推荐版本，已保留原稿" : `推荐 v${target.revisionNumber}`;
  const cleanReason = reason.replace(/[。；;]+$/u, "");
  const noticeText = decision.unresolved.length
    ? `${label}。${cleanReason}。\n仍待核实（${decision.unresolved.length} 项）：\n${decision.unresolved.map(item => `- ${item.replace(/[。；;]+$/u, "")}`).join("\n")}`
    : `${label}。${reason}`;
  insertDeliveryNotice(db, now, cont, target.runId, [{ artifactId: input.artifactId, revisionId: target.revisionId }], noticeText);
  return decision;
}

/**
 * 校验 Flow 原片是否可在本接续回合内本地混剪：
 * 仅放行与当前活跃接续精确绑定的已授权 runId + workId；绝不放行普通 20s Flow 或其他运行。
 */
export function isFlowRunAuthorizedByContinuation(
  db: AgentDatabase,
  request: RequestRow,
  flowRuns: readonly RunRow[],
): boolean {
  if (flowRuns.length === 0) return false;
  const cont = getContinuationForRequest(db, request.id);
  if (!cont || cont.state !== "running" || !cont.run_id) return false;
  if (cont.owner_id !== request.owner_id || cont.conversation_id !== request.conversation_id) return false;
  const contSeq = continuationRequestQueueSeq(db, cont);
  if (evaluateLaterUserMessages(db, cont, contSeq !== undefined ? { ignoreQueuedAfterSeq: contSeq } : undefined).effect === "cancel") {
    return false;
  }

  // evaluateLaterUserMessages 已核实源消息归属/原文摘要/原委托及全部后到消息。
  // 涉及的每一条 Flow 原片运行都必须精确等于本次接续绑定的已获授权 run，且同属绑定作品（允许部分失败批次中保留的已成功原片）。
  return flowRuns.every(run =>
    run.id === cont.run_id
    && run.work_id === cont.work_id
    && (run.state === "succeeded" || run.state === "failed"),
  );
}

/** 仅用于测试或诊断读取某提案的接续记录。 */
export function getContinuationForProposal(db: AgentDatabase, proposalId: string): ContinuationRow | undefined {
  return stmt(db, "SELECT * FROM director_continuations WHERE proposal_id = ?")
    .get(proposalId) as ContinuationRow | undefined;
}

export function getContinuationForRun(db: AgentDatabase, runId: string): ContinuationRow | undefined {
  return stmt(db, "SELECT * FROM director_continuations WHERE run_id = ?")
    .get(runId) as ContinuationRow | undefined;
}

// —— 纯本地完整自动剪片（无付费提案）交付 QC 接续持久读写（复用 production_attempt_outputs.detail，不改表结构） ——

function isLocalQcContinuationId(id: string): boolean {
  return id.startsWith(LOCAL_QC_CONT_ID_PREFIX);
}

function resolveRootLocalRenderRun(db: AgentDatabase, run: RunRow): RunRow {
  let cur = run;
  const seen = new Set<string>([cur.id]);
  for (let depth = 0; depth < 32 && cur.remix_of_run_id; depth++) {
    if (seen.has(cur.remix_of_run_id)) break;
    const parent = stmt(db, "SELECT * FROM production_runs WHERE id = ?").get(cur.remix_of_run_id) as RunRow | undefined;
    if (!parent || parent.owner_id !== run.owner_id || parent.conversation_id !== run.conversation_id || parent.work_id !== run.work_id) {
      break;
    }
    if (parent.proposal_id !== null) break;
    // 新用户回合的局改沿用旧素材，但不继承上轮委托、停手状态或推荐。
    if (cur.source_request_id && cur.source_request_id !== parent.source_request_id) {
      const req = getRequestRow(db, cur.owner_id, cur.source_request_id);
      if (!req?.command_id.startsWith(LOCAL_QC_CMD_PREFIX) && !req?.command_id.startsWith("cont-qc:")) break;
    }
    seen.add(parent.id);
    cur = parent;
  }
  return cur;
}

function getSucceededRenderAttemptId(db: AgentDatabase, runId: string): string | null {
  const run = stmt(db, "SELECT * FROM production_runs WHERE id = ?").get(runId) as RunRow | undefined;
  if (!run) return null;
  const resolved = resolveRunFinalOutput(db, run);
  if (!resolved.ok || !resolved.succeeded || resolved.opSpec?.kind !== "render" || !resolved.attempt) {
    return null;
  }
  return resolved.attempt.id;
}

function readLocalQcContinuationForRoot(db: AgentDatabase, rootRunId: string): ContinuationRow | undefined {
  const attemptId = getSucceededRenderAttemptId(db, rootRunId);
  if (!attemptId) return undefined;
  const output = attemptOutput(db, attemptId);
  const receipt = parseFinishingQcReceipt(output?.detail);
  const stored = receipt?.localQcContinuation as Partial<ContinuationRow> | undefined;
  if (!stored || typeof stored.id !== "string" || !isLocalQcContinuationId(stored.id)) return undefined;
  return stored as ContinuationRow;
}

function saveLocalQcContinuationForRoot(db: AgentDatabase, rootRunId: string, row: ContinuationRow): void {
  const attemptId = getSucceededRenderAttemptId(db, rootRunId);
  if (!attemptId) throw new AgentToolError("INVALID_INPUT", "找不到本地根运行的成功输出，不能写入审片状态。");
  const output = attemptOutput(db, attemptId);
  const existing = parseFinishingQcReceipt(output?.detail);
  if (!output || !existing) throw new AgentToolError("INVALID_INPUT", "缺少本地根运行的终剪收据，不能写入审片状态。");
  const nextReceipt = { ...existing, localQcContinuation: row };
  stmt(db, "UPDATE production_attempt_outputs SET detail = ? WHERE attempt_id = ?")
    .run(JSON.stringify(nextReceipt), attemptId);
}

function updateStoredContinuation(
  db: AgentDatabase,
  now: string,
  row: ContinuationRow,
  patch: Partial<Pick<ContinuationRow, "state" | "continuation_request_id" | "delivery_run_id" | "cancel_reason" | "delegation_json">>,
): ContinuationRow {
  const updated: ContinuationRow = {
    ...row,
    ...patch,
    updated_at: now,
  };
  if (isLocalQcContinuationId(row.id)) {
    const delegation = parseDelegationPayload(updated.delegation_json);
    const rootRunId = delegation?.localQcRootRunId ?? row.run_id;
    if (rootRunId) saveLocalQcContinuationForRoot(db, rootRunId, updated);
    return updated;
  }
  stmt(db, `
    UPDATE director_continuations
    SET state = ?, continuation_request_id = ?, delivery_run_id = ?, cancel_reason = ?, delegation_json = ?, updated_at = ?
    WHERE id = ?
  `).run(
    updated.state,
    updated.continuation_request_id,
    updated.delivery_run_id,
    updated.cancel_reason,
    updated.delegation_json,
    now,
    row.id,
  );
  return updated;
}

function findLocalQcContinuationByRequestId(db: AgentDatabase, requestId: string): ContinuationRow | undefined {
  const req = stmt(db, "SELECT command_id FROM requests WHERE id = ?").get(requestId) as { command_id: string } | undefined;
  if (!req?.command_id?.startsWith(LOCAL_QC_CMD_PREFIX)) return undefined;
  const parts = req.command_id.split(":");
  const rootRunId = parts[1];
  if (!rootRunId) return undefined;
  const stored = readLocalQcContinuationForRoot(db, rootRunId);
  if (!stored || stored.continuation_request_id !== requestId) return undefined;
  return stored;
}

function collectAllowedAssetsForLocalRender(
  db: AgentDatabase,
  run: RunRow,
  sourceMessage: Pick<MessageRow, "created_seq" | "references_json" | "uploads_json">,
  sourceFacts: InstructionFacts | null,
): { allowedRevisionIds: string[]; allowedBlobIds: string[] } {
  const revisionIds = new Set<string>();
  const blobIds = new Set<string>();
  const addRevision = (artifactId: string, revisionId: string) => {
    const row = stmt(db, `
      SELECT r.id, json_extract(r.content_json, '$.blobId') AS blob_id
      FROM artifact_revisions r
      JOIN artifacts a ON a.id = r.artifact_id
      LEFT JOIN production_blobs b ON b.id = json_extract(r.content_json, '$.blobId') AND b.owner_id = a.owner_id
      WHERE a.id = ? AND r.id = ? AND a.owner_id = ? AND a.conversation_id = ?
        AND (a.work_id IS NULL OR a.work_id = ?)
        AND (json_extract(r.content_json, '$.blobId') IS NULL OR (b.id IS NOT NULL AND b.purged_at IS NULL))
    `).get(artifactId, revisionId, run.owner_id, run.conversation_id, run.work_id) as { id: string; blob_id: string | null } | undefined;
    if (!row) return;
    revisionIds.add(row.id);
    if (row.blob_id) blobIds.add(row.blob_id);
  };
  const addBlob = (blobId: string) => {
    const row = stmt(db, `
      SELECT id FROM production_blobs
      WHERE id = ? AND owner_id = ? AND conversation_id = ? AND purged_at IS NULL
    `).get(blobId, run.owner_id, run.conversation_id) as { id: string } | undefined;
    if (row) blobIds.add(row.id);
  };
  for (const opRow of operationsFor(db, run.id)) {
    const spec = JSON.parse(opRow.spec_json) as OperationSpec;
    for (const inp of spec.inputs) {
      if (inp.kind === "artifact_revision") addRevision(inp.artifactId, inp.revisionId);
      else if (inp.kind === "blob") addBlob(inp.blobId);
    }
    if (spec.kind === "render" && (spec.parameters.assembly === "mixed_concat" || spec.parameters.assembly === "timed_narrated_concat") && spec.parameters.subtitles) {
      addRevision(spec.parameters.subtitles.track.artifactId, spec.parameters.subtitles.track.revisionId);
    }
  }
  const msgRefs = JSON.parse(sourceMessage.references_json) as { artifacts?: { artifactId: string; revisionId: string }[] };
  for (const ref of msgRefs.artifacts ?? []) addRevision(ref.artifactId, ref.revisionId);
  const uploads = parseUploadItems(sourceMessage.uploads_json);
  for (const upload of uploads) {
    if (upload.source?.artifactId && upload.source?.revisionId) addRevision(upload.source.artifactId, upload.source.revisionId);
    if (upload.blobId) addBlob(upload.blobId);
  }
  if (uploads.length === 0) {
    for (const recent of collectRecentUserUploadBatch(db, run.owner_id, run.conversation_id, run.work_id, sourceMessage.created_seq)) {
      addRevision(recent.artifactId, recent.revisionId);
      if (recent.blobId) addBlob(recent.blobId);
    }
  }
  const confirmed = stmt(db, `
    SELECT json_extract(subject_json, '$.artifactId') AS artifact_id,
      json_extract(subject_json, '$.revisionId') AS revision_id
    FROM work_review_confirmations
    WHERE owner_id = ? AND conversation_id = ? AND work_id = ?
      AND json_extract(subject_json, '$.kind') = 'artifact_revision'
    LIMIT 64
  `).all(run.owner_id, run.conversation_id, run.work_id) as { artifact_id: string | null; revision_id: string | null }[];
  for (const c of confirmed) {
    if (c.artifact_id && c.revision_id) addRevision(c.artifact_id, c.revision_id);
  }
  const imported = stmt(db, `
    SELECT DISTINCT c.imported_blob_id AS blob_id
    FROM material_candidates c
    JOIN material_search_batches b ON b.id = c.batch_id
    JOIN production_blobs pb ON pb.id = c.imported_blob_id AND pb.owner_id = c.owner_id AND pb.purged_at IS NULL
    WHERE c.owner_id = ? AND c.conversation_id = ? AND c.imported_blob_id IS NOT NULL AND b.work_id = ?
    LIMIT 64
  `).all(run.owner_id, run.conversation_id, run.work_id) as { blob_id: string }[];
  for (const imp of imported) addBlob(imp.blob_id);
  return { allowedRevisionIds: [...revisionIds], allowedBlobIds: [...blobIds] };
}

/**
 * 定位与指定本地成片运行关联的交付前 QC 接续上下文：
 * 1) 优先命中已落库的 director_continuations（含付费原片自动接续后的本地成片及后续局改续版）；
 * 2) 若为无付费提案的纯本地完整初剪且根运行快照显式开启 autoQc === true（且归属有效、未停手、未归档），返回或初始化本地交付 QC 上下文；
 * 3) 普通手动单次剪辑（autoQc 缺省/false）一律返回 null，绝不擅自进入自主回看局改循环。
 */
export function findDeliveryQcContinuationForRun(
  db: AgentDatabase,
  runId: string,
  storedOnly = false,
): ContinuationRow | null {
  if (!hasContinuationTable(db)) return null;
  const direct = stmt(db, "SELECT * FROM director_continuations WHERE delivery_run_id = ?")
    .get(runId) as ContinuationRow | undefined;
  if (direct) return direct;

  const run = stmt(db, "SELECT * FROM production_runs WHERE id = ?").get(runId) as RunRow | undefined;
  if (!run || run.proposal_id !== null) return null;

  // 沿 remix_of_run_id 回溯：若任一祖先本地运行已绑定 director_continuations，优先沿用该记录。
  const rootRun = resolveRootLocalRenderRun(db, run);
  if (rootRun.id !== run.id) {
    let ancId = run.remix_of_run_id;
    const seenAnc = new Set<string>([run.id]);
    for (let depth = 0; depth < 32 && ancId; depth++) {
      if (seenAnc.has(ancId)) break;
      seenAnc.add(ancId);
      const viaAncestor = stmt(db, "SELECT * FROM director_continuations WHERE delivery_run_id = ?")
        .get(ancId) as ContinuationRow | undefined;
      if (viaAncestor) return viaAncestor;
      if (ancId === rootRun.id) break;
      const ancRow = stmt(db, "SELECT remix_of_run_id FROM production_runs WHERE id = ?")
        .get(ancId) as { remix_of_run_id: string | null } | undefined;
      ancId = ancRow?.remix_of_run_id ?? null;
    }
  }

  // rootRun 已由 resolveRootLocalRenderRun 沿 remix_of_run_id 唯一确定，整条多跳补丁链共享同一 local-qc 记录。
  const existingLocal = readLocalQcContinuationForRoot(db, rootRun.id);
  if (existingLocal || storedOnly) return existingLocal ?? null;

  // 仅当无付费提案的纯本地根运行显式开启结构化 autoQc === true，且作品/会话/源请求未停手未归档时才激活 Path B 本地交付 QC。
  if (!rootRun.work_id) return null;
  let snap;
  try {
    snap = snapshotFor(db, rootRun);
  } catch {
    return null;
  }
  if (snap.kind !== "local" || snap.spec.autoQc !== true) return null;
  const reqSource = snap.spec.requestSource;
  if (!reqSource?.requestId || !reqSource?.messageId) return null;
  const conv = getConversation(db, rootRun.owner_id, rootRun.conversation_id);
  if (!conv || conv.archived_at) return null;
  const sourceRequest = getRequestRow(db, rootRun.owner_id, reqSource.requestId);
  if (!sourceRequest || sourceRequest.stop_requested || !sourceRequest.model_binding_json) return null;
  const source = readSourceMessageFacts(db, {
    owner_id: rootRun.owner_id,
    conversation_id: rootRun.conversation_id,
    source_message_id: reqSource.messageId,
  });
  if (!source?.facts) return null;
  const explicitMsgWork = explicitWorkIdFromMessageRow(source.sourceMessage);
  if (explicitMsgWork !== null && explicitMsgWork !== rootRun.work_id) return null;
  const contProbe = {
    owner_id: rootRun.owner_id,
    conversation_id: rootRun.conversation_id,
    work_id: rootRun.work_id,
    source_request_id: reqSource.requestId,
    source_message_id: reqSource.messageId,
    source_message_seq: source.sourceMessage.created_seq,
  };
  const turnFacts = resolveTurnEffectiveInstructionFacts(
    db,
    { ownerId: rootRun.owner_id, conversationId: rootRun.conversation_id },
    { activeContinuation: contProbe, targetScope: { workId: rootRun.work_id } },
  );
  if (
    !turnFacts.ok
    || turnFacts.scopeCorrupt
    || turnFacts.facts.factsCorrupt
    || turnFacts.facts.explicitStopOrCancel
    || turnFacts.facts.rawClipsOnly
  ) {
    return null;
  }
  const constraints = resolveDeliveryQcConstraints(
    db,
    { ownerId: rootRun.owner_id, conversationId: rootRun.conversation_id, workId: rootRun.work_id },
    source.sourceMessage.text,
    { effectiveFacts: turnFacts.facts, requestId: reqSource.requestId },
  );
  if (constraints.watchOnly || constraints.confirmFirst || constraints.forbidsLocalCheck) return null;

  const assets = collectAllowedAssetsForLocalRender(db, rootRun, source.sourceMessage, source.facts);
  const payload: ContinuationDelegationPayload = {
    originalText: source.sourceMessage.text.slice(0, 8000),
    targetDurationSeconds: source.facts?.targetDurationSeconds ?? null,
    requestedDurationSeconds: turnFacts.facts.requestedDurationSeconds ?? effectiveRequestedDurationSeconds(source.facts),
    requiresSubtitles: Boolean(
      !turnFacts.facts.subtitleDecision.forbidsSubtitles
      && !turnFacts.facts.subtitleDecision.conflict,
    ),
    proposalTitle: rootRun.title,
    proposalPurpose: "draft",
    sources: [],
    allowedRevisionIds: assets.allowedRevisionIds,
    allowedBlobIds: assets.allowedBlobIds,
    localQcRootRunId: rootRun.id,
    deliveryQc: initialDeliveryQcState(run.id),
  };
  return {
    id: `${LOCAL_QC_CONT_ID_PREFIX}${rootRun.id}`,
    owner_id: rootRun.owner_id,
    conversation_id: rootRun.conversation_id,
    work_id: rootRun.work_id,
    source_request_id: reqSource.requestId,
    source_message_id: reqSource.messageId,
    source_message_seq: source.sourceMessage.created_seq,
    proposal_id: "",
    run_id: rootRun.id,
    authorization_action_id: null,
    continuation_request_id: null,
    delivery_run_id: run.id,
    state: "waiting_for_run",
    attempt_count: 0,
    max_attempts: 1,
    delegation_json: canonicalJson(payload),
    cancel_reason: null,
    created_at: rootRun.created_at,
    updated_at: rootRun.updated_at,
  };
}

export function readDeliveryReview(db: AgentDatabase, runId: string) {
  const row = findDeliveryQcContinuationForRun(db, runId, true);
  const qc = row && parseDelegationPayload(row.delegation_json)?.deliveryQc;
  if (!row || !qc || (qc.currentRunId !== runId && !qc.checkedRunIds.includes(runId))) return null;
  const run = qc.active && qc.currentRunId === runId
    ? stmt(db, "SELECT * FROM production_runs WHERE id = ?").get(runId) as RunRow | undefined
    : undefined;
  const parentRevisionId = run && qc.currentArtifactId
    ? findParentDeliveryCutRevisionId(db, qc, run, qc.currentArtifactId, qc.currentRevisionId) : null;
  return {
    phase: run?.state === "succeeded" && !qc.pendingPatchRunId && (qc.phase === "waiting_render" || qc.phase === "waiting_reverify")
      ? "awaiting_review" : qc.phase,
    state: row.state, runId: qc.currentRunId,
    ...(parentRevisionId ? { parentRevisionId } : {}),
    artifactId: qc.currentArtifactId, revisionId: qc.currentRevisionId,
    ...(qc.status ? { status: qc.status } : {}),
    ...(qc.decision ? { decision: qc.decision } : {}),
  };
}

function deliveryVersion(
  runId: string, outRef: RevisionRef, revisionNumber: number | null, receipt: FinishingQcReceipt | null, report: DeliveryQcReport,
): ContinuationDeliveryQcVersion {
  const blockingCount = report.actionableDefects.filter(d => d.severity === "blocking").length;
  // 崩溃恢复缺失原终剪旁路收据或收据未精确核验输出 blob/digest 时，绝不得视为已证实可用版本。
  const technicallyPlayable = Boolean(
    receipt
    && receipt.blockingCodes.length === 0
    && receipt.faststart
    && (receipt.durationMs ?? 0) > 0,
  );
  return {
    runId,
    artifactId: outRef.artifactId,
    revisionId: outRef.revisionId,
    revisionNumber,
    defectSignature: report.defectSignature,
    actionableCount: report.actionableDefects.length,
    blockingCount,
    usable: technicallyPlayable,
    checkedAt: report.checkedAt,
  };
}

function initialDeliveryQcState(runId: string): ContinuationDeliveryQcState {
  return {
    active: true,
    phase: "waiting_render",
    round: 0,
    currentRunId: runId,
    currentArtifactId: null,
    currentRevisionId: null,
    currentRevisionNumber: null,
    lastUsableVersion: null,
    runHistory: [],
    checkedRunIds: [],
    seenDefectSignatures: [],
    attemptedPatchFingerprints: [],
    visualInspectedRunIds: [],
    inspectedFrameTimesByRun: {},
    latestReport: null,
  };
}

/** 记录本轮交付前 QC 尝试过的局部修改指纹（供同因重复局改硬拦截）。 */
export function recordContinuationQcPatchAttempt(
  db: AgentDatabase,
  now: string,
  cont: ContinuationRow,
  patchFingerprint: string,
): void {
  const delegation = JSON.parse(cont.delegation_json) as ContinuationDelegationPayload;
  const qc = delegation.deliveryQc ?? initialDeliveryQcState(cont.delivery_run_id ?? cont.run_id ?? "");
  if (!qc.attemptedPatchFingerprints.includes(patchFingerprint)) {
    qc.attemptedPatchFingerprints = [...qc.attemptedPatchFingerprints, patchFingerprint];
  }
  delegation.deliveryQc = qc;
  updateStoredContinuation(db, now, cont, { delegation_json: canonicalJson(delegation) });
}

function receivedFrameTimes(qc: ContinuationDeliveryQcState, runId = qc.currentRunId, revisionId = qc.currentRevisionId): number[] {
  return revisionId && qc.receivedRevisionByRun?.[runId] === revisionId
    ? qc.inspectedFrameTimesByRun?.[runId] ?? [] : [];
}

// 终剪收据只记录本机检查，切回任一修订时都要按版重建后续看帧事实。
function syncReceivedFrameBoundary(qc: ContinuationDeliveryQcState): void {
  const report = qc.latestReport;
  const times = receivedFrameTimes(qc);
  if (!report || report.runId !== qc.currentRunId || !times.length) return;
  report.verificationBoundary = { ...report.verificationBoundary, framesSentToModel: true, inspectedFrameTimesMs: times };
}

/** 只接受 Pi 成功响应的真实收图回调。事务内重读，晚到的回执不能改写已收口或已换版的决定。 */
export function recordReceivedDeliveryFrames(
  db: AgentDatabase, now: string, requestId: string, revisionId: string, timesMs: readonly number[],
): void {
  if (!timesMs.length) return;
  db.transaction(() => {
    // 待审请求由当前草稿定位，实际收到的画面可以来自同构件的历史成片。
    const head = stmt(db, `
      SELECT h.id, h.run_id, h.artifact_id FROM artifact_revisions r
      JOIN artifacts a ON a.id = r.artifact_id AND a.kind = 'video'
      JOIN artifact_revisions h ON h.id = a.head_revision_id AND h.artifact_id = a.id
      JOIN requests q ON q.owner_id = a.owner_id AND q.conversation_id = a.conversation_id
      WHERE r.id = ? AND q.id = ? AND q.state = 'running' AND q.stop_requested = 0 AND q.delivery_closed = 0
        AND q.media_outbound_policy = 'allow_bound_model'
    `).get(revisionId, requestId) as { id: string; run_id: string | null; artifact_id: string } | undefined;
    if (!head?.run_id) return;
    const cont = findDeliveryQcContinuationForRun(db, head.run_id, true);
    if (!cont || cont.delivery_run_id !== head.run_id) return;
    if (!ownsDeliveryReview(cont, requestId) || !evaluateContinuationBaseFreshness(db, cont).fresh
      || evaluateLaterUserMessages(db, cont).effect !== "preserve") return;
    const delegation = JSON.parse(cont.delegation_json) as ContinuationDelegationPayload;
    const qc = delegation.deliveryQc;
    if (!qc?.active || qc.phase === "done" || qc.decision || qc.pendingPatchRunId
      || qc.currentRevisionId !== head.id || qc.currentArtifactId !== head.artifact_id
      || qc.currentRunId !== head.run_id || qc.latestReport?.runId !== head.run_id) return;
    const { visualAllowed, constraints } = resolveContinuationQcFrameAuth(db, cont);
    if (!visualAllowed || constraints.ambiguousVisualTime || constraints.confirmFirst || constraints.watchOnly
      || hasPendingEdit(db, cont.work_id)) return;
    let cut;
    try {
      cut = verifiedDeliveryCut(db, cont, collectDeliveryQcSameArtifactLineageRunIds(db, cont, delegation),
        head.artifact_id, revisionId);
    } catch (error) {
      // 同构件也可能有非本次交付的普通草稿。忽略无匹配报告的读图，不影响工具本身。
      if (error instanceof AgentToolError && (error.code === "TARGET_SCOPE_MISMATCH" || error.code === "INVALID_INPUT")) return;
      throw error;
    }
    const allowed = timesMs.filter(t => Number.isSafeInteger(t) && t >= 0 && t < cut.report.durationMs
      && ((!constraints.allowedFrameTimesMs.length && !constraints.allowedFrameRangesMs.length)
        || constraints.allowedFrameTimesMs.includes(t)
        || constraints.allowedFrameRangesMs.some(r => t >= r.startMs && t < r.endMs)));
    if (!allowed.length) return;
    const { runId } = cut;
    const previous = receivedFrameTimes(qc, runId, revisionId);
    qc.visualInspectedRunIds = [...new Set([...(qc.visualInspectedRunIds ?? []), runId])];
    qc.receivedRevisionByRun = { ...qc.receivedRevisionByRun, [runId]: revisionId };
    qc.receivedRequestByRun = { ...qc.receivedRequestByRun, [runId]: requestId };
    qc.inspectedFrameTimesByRun = {
      ...qc.inspectedFrameTimesByRun, [runId]: [...new Set([...previous, ...allowed])].sort((a, b) => a - b),
    };
    // 各版实测报告保留在各自的终剪收据里。只有当前版可更新审片报告，选版后再按目标版恢复。
    if (revisionId === qc.currentRevisionId) syncReceivedFrameBoundary(qc);
    updateStoredContinuation(db, now, cont, { delegation_json: canonicalJson(delegation) });
  }).immediate();
}

export function recordContinuationQcFramesInspected(
  db: AgentDatabase, now: string, cont: ContinuationRow, runId: string, timesMs: readonly number[],
): void {
  const qc = parseDelegationPayload(cont.delegation_json)?.deliveryQc;
  if (cont.continuation_request_id && qc?.currentRunId === runId && qc.currentRevisionId) {
    recordReceivedDeliveryFrames(db, now, cont.continuation_request_id, qc.currentRevisionId, timesMs);
  }
}

export interface DeliveryQcTerminalOutcome {
  enqueued: EnqueuedContinuation | null;
  deliveryNotice?: string;
  suppressCompletion?: boolean;
}

function formatPreservedVersionHint(ver: ContinuationDeliveryQcVersion | null): string {
  if (!ver || !ver.revisionNumber) return "";
  return `已保留可播放版本（修订 #${ver.revisionNumber}）。`;
}

function resolveEffectiveQcConstraintsForRun(
  db: AgentDatabase,
  runId: string | null | undefined,
  baseConstraints: DeliveryQcConstraints,
): DeliveryQcConstraints {
  const runRow = runId
    ? (stmt(db, "SELECT id, owner_id, conversation_id, source_request_id, snapshot_id FROM production_runs WHERE id = ?")
        .get(runId) as Pick<RunRow, "id" | "owner_id" | "conversation_id" | "source_request_id" | "snapshot_id"> | undefined)
    : undefined;
  const snap = runRow ? snapshotFor(db, runRow as RunRow) : null;
  const autoQcRequested = Boolean(snap?.kind === "local" && snap.spec.autoQc === true);
  const explicitVisualReviewRequested = baseConstraints.explicitVisualReviewRequested
    || (baseConstraints.visualFramesAllowed && autoQcRequested);
  const lipAuth = runRow ? resolveRealUserLipAuthorization(db, runRow) : null;
  return {
    ...baseConstraints,
    explicitVisualReviewRequested,
    ...(lipAuth
      ? {
          explicitLipSyncRequested: !baseConstraints.factsCorrupt && !baseConstraints.forbidsLocalCheck && lipAuth.authorized,
          ...(lipAuth.blockedReason ? { lipSyncBlockedReason: lipAuth.blockedReason } : {}),
        }
      : {}),
  };
}

function formatQcRangesList(ranges: readonly TimeRangeMs[]): string {
  return ranges
    .slice(0, 4)
    .map(r => `${(r.startMs / 1000).toFixed(2)}–${(r.endMs / 1000).toFixed(2)}s`)
    .join("、");
}

function formatQcLockGuidance(constraints: DeliveryQcConstraints): string[] {
  const parts: string[] = [];
  if (constraints.lockedShotIndices.length > 0) {
    parts.push(`第 ${constraints.lockedShotIndices.join("、")} 镜`);
  }
  if (constraints.lockedRangesMs.length > 0) {
    parts.push(formatQcRangesList(constraints.lockedRangesMs));
  }
  if (parts.length === 0) return [];
  return [`手工锁点边界：${parts.join("、")}（严禁改动或扩改已锁定镜段）。`];
}

function formatUnverifiedDisclosure(report: DeliveryQcReport | null | undefined): string {
  if (!report || report.unverifiedChecks.length === 0) return "";
  const items = report.unverifiedChecks.map(u => u.reason.replace(/[。；;]+$/u, "")).slice(0, 5);
  return `未核范围披露：${items.join("；")}。`;
}

function formatRecoveryPendingItems(receipt: FinishingQcReceipt | null | undefined): string {
  const items = new Set(receipt?.recoveryEvidence?.unverifiedEvidence ?? ["finishing_qc", "lip_sync", "music"]);
  const hasLip = items.has("lip_sync");
  const hasMusic = items.has("music");
  if (hasLip && hasMusic) return "口型和配乐";
  if (hasLip) return "口型和终剪细节";
  if (hasMusic) return "配乐和终剪细节";
  return "终剪细节";
}

function formatRecoveryPendingNotice(
  title: string,
  revisionNumber: number | null,
  receipt: FinishingQcReceipt | null | undefined,
  lastUsable: ContinuationDeliveryQcVersion | null,
): string {
  const pendingItems = formatRecoveryPendingItems(receipt);
  const blockingNote = receipt && receipt.blockingCodes.length > 0 ? "，且基础检查存在阻断项" : "";
  const preserved = lastUsable
    ? `此前可用版本（修订 #${lastUsable.revisionNumber ?? 1}）已保留。`
    : "";
  return `“${title}”已找回修订 #${revisionNumber ?? 1}，因缺少原质检收据，${pendingItems}仍待核${blockingNote}。${preserved}`;
}

function formatRecoveryUnverifiedDisclosure(
  receipt: FinishingQcReceipt | null | undefined,
  report: DeliveryQcReport | null | undefined,
): string {
  if (!isUnverifiedRecoveryQcReceipt(receipt)) {
    return formatUnverifiedDisclosure(report);
  }
  return `因缺少原质检收据，${formatRecoveryPendingItems(receipt)}仍待核。${formatUnverifiedDisclosure(report)}`;
}

/**
 * 交付前成片渲染终态钩子（由 ProductionWorker.refresh 在运行落入终态的同一 SQLite 事务内调用）：
 * - 读取真实解码回看报告（FinishingQcReceipt.deliveryQc）；
 * - 干净初剪直接放行不额外唤醒；
 * - 检出缺陷或需有权视觉核查时，通过既有 requests 队列 + system_notice 唤醒现有 Pi 局改并复校（不设正常总轮次上限）；
 * - 同因无进展/振荡、受锁点/原声/权限阻断、用户取消或 unknown 时立刻停止并如实披露，保留可用版本，绝不重复扣费。
 */
export function enqueueDeliveryQcOnRunTerminal(
  db: AgentDatabase,
  now: string,
  run: RunRow,
  outputRevisions: readonly RevisionRef[],
  sourceModelHasImages?: boolean,
): DeliveryQcTerminalOutcome {
  if (!hasContinuationTable(db)) return { enqueued: null };
  // unknown 状态绝不重发或自动触发续校；用户主动停止已收敛为 cancelled 时不压制终态与待对账通知，
  // 仍向下清理可能关联的待接续；非 cancelled 终态若存在未决 unknown 尝试则继续压制完成通知。
  if (run.state === "unknown") return { enqueued: null };
  const attempts = attemptsFor(db, run.id);
  if (run.state !== "cancelled" && attempts.some(a => a.state === "unknown")) {
    return { enqueued: null, suppressCompletion: true };
  }

  const cont = findDeliveryQcContinuationForRun(db, run.id);
  if (!cont) return { enqueued: null };

  const delegation = JSON.parse(cont.delegation_json) as ContinuationDelegationPayload;
  const qc: ContinuationDeliveryQcState = delegation.deliveryQc
    ? {
        ...delegation.deliveryQc,
        runHistory: [...(delegation.deliveryQc.runHistory ?? [])],
        checkedRunIds: [...(delegation.deliveryQc.checkedRunIds ?? [])],
        seenDefectSignatures: [...(delegation.deliveryQc.seenDefectSignatures ?? [])],
        attemptedPatchFingerprints: [...(delegation.deliveryQc.attemptedPatchFingerprints ?? [])],
        visualInspectedRunIds: [...(delegation.deliveryQc.visualInspectedRunIds ?? [])],
        inspectedFrameTimesByRun: { ...(delegation.deliveryQc.inspectedFrameTimesByRun ?? {}) },
      }
    : initialDeliveryQcState(run.id);

  // 幂等保护：同一成片运行已复校过绝不重复触发（兼容重启/重复 pollOnce）。
  if ((qc.pendingPatchRunId && qc.pendingPatchRunId !== run.id)
    || (!qc.pendingPatchRunId && qc.currentRunId !== run.id && collectDeliveryQcSameArtifactLineageRunIds(db, cont, delegation).has(run.id))
    || qc.decision || (qc.phase === "done" && cont.state !== "waiting_for_run") || qc.checkedRunIds.includes(run.id)
    || cont.state === "cancelled" || cont.state === "expired" || cont.state === "failed") {
    return { enqueued: null, suppressCompletion: run.state === "succeeded" };
  }
  if (delegation.localQcRootRunId) {
    const attemptId = getSucceededRenderAttemptId(db, delegation.localQcRootRunId);
    if (!attemptId || !parseFinishingQcReceipt(attemptOutput(db, attemptId)?.detail)) {
      return {
        enqueued: null,
        ...(run.state === "succeeded" ? { deliveryNotice: `“${run.title}”缺少终剪收据，无法核实成片，已停止自动复查。` } : {}),
      };
    }
  }

  const persistQc = (
    state: ContinuationState,
    opts?: { cancelReason?: string | null; requestId?: string | null },
  ) => {
    if (state === "cancelled" || state === "completed") {
      stopPendingQueuedContinuationRequest(db, now, cont.continuation_request_id);
    }
    delegation.deliveryQc = qc;
    updateStoredContinuation(db, now, cont, {
      state,
      ...(qc.currentRunId === run.id ? { delivery_run_id: run.id } : {}),
      delegation_json: canonicalJson(delegation),
      ...(opts?.cancelReason !== undefined ? { cancel_reason: opts.cancelReason } : {}),
      ...(opts?.requestId !== undefined ? { continuation_request_id: opts.requestId } : {}),
    });
  };

  if (run.state === "cancelled") {
    qc.active = false;
    qc.phase = "done";
    qc.status = "stopped_by_user";
    qc.stopReason = "run_cancelled";
    qc.checkedRunIds.push(run.id);
    persistQc("cancelled", { cancelReason: "run_cancelled" });
    return { enqueued: null };
  }

  if (run.state === "failed") {
    const memoryGuardReceipt = findRunFfmpegMemoryGuardReceipt(db, run.id);
    if (memoryGuardReceipt) {
      qc.active = false;
      qc.phase = "done";
      qc.status = "stopped_no_progress";
      qc.stopReason = "ffmpeg_memory_guard";
      qc.checkedRunIds.push(run.id);
      delegation.deliveryQc = qc;
      cancelContinuationRowAndNotify(db, now, cont, "ffmpeg_memory_guard", canonicalJson(delegation));
      const preserved = formatPreservedVersionHint(qc.lastUsableVersion);
      return {
        enqueued: null,
        deliveryNotice: preserved
          ? `“${run.title}”局部修复渲染因宿主内存持续危急已停止（本轮禁止自动重试）。${preserved}请精简素材规模或稍后在新消息中重新发起。`
          : `“${run.title}”未完成：${memoryGuardReceipt.userMessage}`,
      };
    }
  }

  const conv = getConversation(db, cont.owner_id, cont.conversation_id);
  const sourceRequest = getRequestRow(db, cont.owner_id, cont.source_request_id);
  const source = readSourceMessageFacts(db, cont);
  if (
    !conv || conv.archived_at
    || !sourceRequest || sourceRequest.stop_requested || !sourceRequest.model_binding_json
    || !source?.facts
  ) {
    qc.active = false;
    qc.phase = "done";
    qc.status = "stopped_by_user";
    qc.stopReason = "source_unavailable_or_stopped";
    qc.checkedRunIds.push(run.id);
    persistQc("cancelled", { cancelReason: sourceRequest?.stop_requested ? "source_request_stopped" : "delegation_invalid" });
    return { enqueued: null };
  }

  // 动态复核基版/停手/归档：若源请求/会话已停手归档或延后期间同作品已有更新版本/提案/运行，立即安全撤销旧 QC。
  const freshness = evaluateContinuationBaseFreshness(db, cont, { incomingRunId: run.id });
  if (!freshness.fresh) {
    qc.active = false;
    qc.phase = "done";
    qc.status = "stopped_by_user";
    qc.stopReason = freshness.cancelReason;
    qc.checkedRunIds.push(run.id);
    persistQc("cancelled", { cancelReason: freshness.cancelReason });
    return { enqueued: null };
  }

  // 核查自原委托后的所有用户消息：若用户停手、取消或发新指令，立即终止自主回看/局改。
  const contSeq = continuationRequestQueueSeq(db, cont);
  const evaluation = evaluateLaterUserMessages(
    db,
    cont,
    contSeq !== undefined ? { ignoreQueuedAfterSeq: contSeq } : undefined,
  );
  if (evaluation.effect === "cancel") {
    qc.active = false;
    qc.phase = "done";
    const isConstraintFailure = evaluation.reason === "invalid_instruction_facts";
    qc.status = isConstraintFailure ? "stopped_constraint_or_permission" : "stopped_by_user";
    qc.stopReason = isConstraintFailure ? "constraint_verification_failed" : evaluation.reason;
    qc.checkedRunIds.push(run.id);
    persistQc(isConstraintFailure ? "completed" : "cancelled", {
      ...(isConstraintFailure ? {} : { cancelReason: evaluation.reason }),
    });
    return {
      enqueued: null,
      ...(isConstraintFailure
        ? { deliveryNotice: `“${run.title}”同轮指令事实或归属约束校验失败，已按安全策略停止自动复校并保留成片，不得放宽保护或标为已验证。` }
        : {}),
    };
  }
  // 活跃请求仍可看成片或直接选版。只记录交接点，不抢占请求、不提前宣布交付。
  const activeTurn = cont.state === "running" && cont.continuation_request_id
    ? getRequestRow(db, cont.owner_id, cont.continuation_request_id)
    : undefined;
  if (evaluation.effect === "defer" || hasPendingEdit(db, cont.work_id) || sourceRequest.state === "running"
    || sourceRequest.state === "queued" || activeTurn?.state === "running") {
    if (run.state === "succeeded") {
      qc.currentRunId = run.id;
      const final = resolveRunFinalOutput(db, run, { attempts });
      if (final.ok && final.succeeded && final.outputRevision) {
        qc.currentArtifactId = final.outputRevision.artifactId;
        qc.currentRevisionId = final.outputRevision.revisionId;
        qc.currentRevisionNumber = stmt(db, "SELECT revision_number FROM artifact_revisions WHERE id = ?")
          .pluck().get(qc.currentRevisionId) as number;
        const receipt = final.receiptVerified ? parseFinishingQcReceipt(final.attemptOutput?.detail) : null;
        qc.latestReport = receipt?.deliveryQc?.runId === run.id && !isUnverifiedRecoveryQcReceipt(receipt)
          ? receipt.deliveryQc : null;
        if (receipt && qc.latestReport) {
          if (qc.pendingPatchRunId === run.id) qc.pendingPatchRunId = null;
          const version = deliveryVersion(run.id, final.outputRevision, qc.currentRevisionNumber, receipt, qc.latestReport);
          if (version.usable) qc.lastUsableVersion = version;
        }
      }
    }
    persistQc(activeTurn?.state === "running" ? "running" : "waiting_for_run");
    return { enqueued: null, suppressCompletion: true };
  }

  let frameAuth: ContinuationQcFrameAuth;
  try {
    frameAuth = resolveContinuationQcFrameAuth(db, cont);
  } catch {
    qc.active = false;
    qc.phase = "done";
    qc.status = "stopped_constraint_or_permission";
    qc.stopReason = "constraint_verification_failed";
    qc.checkedRunIds.push(run.id);
    persistQc("completed");
    return {
      enqueued: null,
      deliveryNotice: `“${run.title}”作品锁点/约束记录校验失败，已按安全策略停止自动复校并保留成片，不得放宽锁定保护或标为已验证。`,
    };
  }
  if (frameAuth.constraints.factsCorrupt) {
    qc.active = false;
    qc.phase = "done";
    qc.status = "stopped_constraint_or_permission";
    qc.stopReason = "constraint_verification_failed";
    qc.checkedRunIds.push(run.id);
    persistQc("completed");
    return {
      enqueued: null,
      deliveryNotice: `“${run.title}”同轮指令事实校验失败，已按安全策略停止自动复校并保留成片，不得放宽保护或标为已验证。`,
    };
  }
  if (frameAuth.constraints.watchOnly || frameAuth.constraints.confirmFirst || frameAuth.constraints.forbidsLocalCheck) {
    qc.active = false;
    qc.phase = "done";
    qc.status = "stopped_constraint_or_permission";
    qc.stopReason = "watch_only_or_forbidden";
    qc.checkedRunIds.push(run.id);
    persistQc("completed");
    return { enqueued: null };
  }

  // —— 失败分支：局改渲染失败时保留既有可用版本；同因失败立刻停止 ——
  if (run.state === "failed") {
    qc.checkedRunIds.push(run.id);
    const failureCause = run.issue_json ?? "render_failed";
    const retained = qc.lastUsableVersion;
    if (!retained?.revisionId || !retained.artifactId || qc.lastFailureCause === failureCause) {
      qc.active = false;
      qc.phase = "done";
      qc.status = "stopped_no_progress";
      qc.stopReason = qc.lastFailureCause === failureCause ? "same_cause_render_failed" : "initial_render_failed";
      persistQc("completed");
      const preserved = formatPreservedVersionHint(qc.lastUsableVersion);
      return {
        enqueued: null,
        ...(preserved
          ? { deliveryNotice: `“${run.title}”局部修复渲染未成功（同因无新进展，已停止自动重试）。${preserved}未触发任何额外付费生成。` }
          : {}),
      };
    }
    // 失败运行只作故障证据。读图、重试、选版都绑定同一可编辑的保留版。
    let base;
    try {
      base = verifiedDeliveryCut(db, cont, collectDeliveryQcSameArtifactLineageRunIds(db, cont, delegation),
        retained.artifactId, retained.revisionId);
    } catch (error) {
      if (!(error instanceof AgentToolError)) throw error;
      qc.active = false;
      qc.phase = "done";
      qc.status = "delivered_with_disclosures";
      qc.stopReason = "receipt_evidence_unverified";
      persistQc("completed");
      return { enqueued: null, deliveryNotice: `“${run.title}”局改未成功，保留版本的实测依据无法核实，已停止自动修复。` };
    }
    qc.currentRunId = base.runId;
    qc.currentRevisionId = base.revisionId;
    qc.currentRevisionNumber = base.revisionNumber;
    qc.currentArtifactId = retained.artifactId;
    qc.latestReport = base.report;
    qc.lastFailureCause = failureCause;
    qc.round += 1;
    qc.phase = "reviewing";
    qc.mode = "patch_failed_recovery";
    qc.pendingPatchRunId = null;
    const enq = enqueueQcTurnRequest(db, now, cont, delegation, qc, sourceRequest, source.sourceMessage.text, run, outputRevisions, frameAuth, {
      noticeText: `“${run.title}”本轮局部修复渲染未成功，正在按保留的可用版本核查原因并决定是否更换本地修复方案或直接汇报（不新增付费生成）。`,
      promptHeader: `[frame-system-continuation] 交付前局部修复渲染失败后的受控复查（非用户新发言，不代表新的付费、隐私或内容认可）。`,
      extraLines: [
        `失败运行 runId=${run.id}，原因：${failureCause}。`,
        `此前保留的可用版本：runId=${retained.runId}，artifactId=${retained.artifactId}，revisionId=${retained.revisionId}。`,
        `请核实失败原因：若可在既有免费编辑能力内换用不同方案仅改问题段且不触碰锁点/原声，可提交一次 edit_video(patch)；否则直接向用户如实汇报保留的可用版本与未解决疑点，不要重复同一失败参数。`,
      ],
    });
    return {
      enqueued: enq,
      deliveryNotice: `“${run.title}”本轮局部修复渲染未成功，正在核查并保留此前可用版本（修订 #${retained.revisionNumber ?? 1}），不新增付费生成。`,
    };
  }

  if (run.state !== "succeeded") return { enqueued: null };

  // 按 spec.finalOutput 精准定位真实最终操作、成功 attempt、输出修订与收据；绝不宽吞 DB 异常，仅坏快照显式保守返回。
  const finalResolved = resolveRunFinalOutput(db, run, { attempts });
  const missingReport = (): DeliveryQcTerminalOutcome => {
    qc.active = false;
    qc.phase = "done";
    qc.status = "delivered_with_disclosures";
    qc.stopReason = "missing_qc_report";
    qc.checkedRunIds.push(run.id);
    persistQc("completed");
    return { enqueued: null, deliveryNotice: `“${run.title}”缺少与成片匹配的实测报告，无法核实，已保留历史版本并停止自动复查。` };
  };
  if (!finalResolved.ok || !finalResolved.succeeded) return missingReport();

  const succeededAttempt = finalResolved.attempt;
  const matchedOutput = finalResolved.attemptOutput;
  const receipt = matchedOutput?.detail ? parseFinishingQcReceipt(matchedOutput.detail) : null;
  const unverifiedRecovery = isUnverifiedRecoveryQcReceipt(receipt);
  const receiptIssue = deliveryReceiptIssue(receipt, run.id, finalResolved.receiptVerified);
  const report = receipt?.deliveryQc ?? null;
  const outRef = finalResolved.outputRevision;
  const noticeRevisions: readonly RevisionRef[] = outRef ? [outRef] : outputRevisions;
  if (!report) {
    if (unverifiedRecovery) {
      let revNo: number | null = null;
      if (outRef) {
        const revRow = stmt(db, "SELECT revision_number FROM artifact_revisions WHERE id = ?")
          .get(outRef.revisionId) as { revision_number: number } | undefined;
        revNo = revRow?.revision_number ?? null;
      }
      qc.active = false;
      qc.phase = "done";
      qc.status = "delivered_with_disclosures";
      qc.stopReason = "recovery_evidence_unverified";
      qc.checkedRunIds.push(run.id);
      qc.currentRunId = run.id;
      qc.currentArtifactId = outRef?.artifactId ?? null;
      qc.currentRevisionId = outRef?.revisionId ?? null;
      qc.currentRevisionNumber = revNo;
      qc.pendingPatchRunId = null;
      persistQc("completed");
      return {
        enqueued: null,
        deliveryNotice: formatRecoveryPendingNotice(run.title, revNo, receipt, qc.lastUsableVersion),
      };
    }
    return missingReport();
  }
  if (!outRef || report.runId !== run.id) return missingReport();

  let revisionNumber: number | null = null;
  if (outRef) {
    const revRow = stmt(db, "SELECT revision_number FROM artifact_revisions WHERE id = ?")
      .get(outRef.revisionId) as { revision_number: number } | undefined;
    revisionNumber = revRow?.revision_number ?? null;
  }

  const ver = deliveryVersion(run.id, outRef, revisionNumber, finalResolved.receiptVerified && !unverifiedRecovery ? receipt : null, report);
  qc.checkedRunIds.push(run.id);
  qc.runHistory.push(ver);
  qc.currentRunId = run.id;
  qc.currentArtifactId = ver.artifactId;
  qc.currentRevisionId = ver.revisionId;
  qc.currentRevisionNumber = ver.revisionNumber;
  qc.latestReport = report;
  qc.pendingPatchRunId = null;
  qc.supplementRoundsOnRun = 0;
  delete qc.lastSupplementInspectedKey;
  delete qc.lastSupplementMissingCount;
  delete qc.nextInspectTimesMs;

  // 仅供渲染失败时定位最近可播放资产，告警数不代表版本偏好。
  if (ver.usable) qc.lastUsableVersion = ver;

  const effectiveConstraints = resolveEffectiveQcConstraintsForRun(db, run.id, frameAuth.constraints);
  const currentRunInspectedTimes = sourceRequest.state === "completed" ? receivedFrameTimes(qc) : [];
  if (currentRunInspectedTimes.length) syncReceivedFrameBoundary(qc);
  const currentFrameEval = evaluateDeliveryQcFrameVerification({
    report,
    currentRunId: run.id,
    visualInspectedRunIds: qc.visualInspectedRunIds,
    inspectedFrameTimesMs: currentRunInspectedTimes,
    constraints: effectiveConstraints,
    ...(qc.lastPatchedDefectRanges?.length ? { priorPatchedDefectRanges: qc.lastPatchedDefectRanges } : {}),
  });
  const inspectPlan = planDeliveryQcInspectTimes({
    report,
    constraints: effectiveConstraints,
    ...(qc.lastPatchedDefectRanges?.length ? { priorPatchedDefectRanges: qc.lastPatchedDefectRanges } : {}),
    alreadyInspectedTimesMs: currentRunInspectedTimes,
  });
  const lockGuidanceLines = formatQcLockGuidance(effectiveConstraints);
  const planDisclosureLines: string[] = [
    ...(inspectPlan.remainingGapSummary.length > 0
      ? [`本轮视觉复核须覆盖以下真实缺口：${inspectPlan.remainingGapSummary.slice(0, 6).join("；")}。`]
      : []),
    ...(inspectPlan.blockedByWindowRanges.length > 0
      ? [`以下目标时段落在用户允许看帧时窗之外（${formatQcRangesList(inspectPlan.blockedByWindowRanges)}），严禁越界抽帧，交付时须如实披露该时段未作视觉复核。`]
      : []),
    ...(inspectPlan.uncoveredAfterBudget
      ? [`单次抽帧上限保持 ${MAX_QC_INSPECT_FRAMES} 帧（不盲目加总上限）；完成本批后如仍有未覆盖缺口，可对同一修订再补采一次 read_artifact，勿无故重渲染。`]
      : []),
    ...lockGuidanceLines,
  ];

  const parentRevisionId = findParentDeliveryCutRevisionId(db, qc, run, ver.artifactId, ver.revisionId);
  const reviewOptions = [
    ...(parentRevisionId && frameAuth.visualAllowed
      ? [`同构件 parentRevisionId="${parentRevisionId}"。可用 read_artifact(viewMode="storyboard") 核对父子版对应区间，比较时标明 comparedRevisionId。`]
      : []),
    `根据证据用 edit_video(action="select_revision") 推荐合适版本或拒绝，披露疑点与未核范围。需免费局改时参考 read_run 的时间线，仅 patch 问题段，保护锁点、原声与已认可内容。`,
  ];

  // 仅剩看帧时，失败的源请求和纯文本模型都不能提供本轮视觉核实。
  const visualDisclosure = sourceRequest.state === "failed" ? "请求未成功，未完成画面核实。"
    : sourceModelHasImages === false ? "当前模型不支持图片，未完成画面核实。"
    : !frameAuth.visualAllowed ? frameAuth.reason : undefined;
  const visualStopReason = !frameAuth.visualAllowed ? "outbound_or_visual_not_allowed"
    : visualDisclosure !== undefined ? "visual_review_unavailable" : currentFrameEval.reason ?? "blocked_by_frame_window";

  // 1) 无可操作缺陷
  if (report.actionableDefects.length === 0) {
    // 1a) 若全部问题仅剩受用户约束/已认可轨阻断项 -> 不自动改，直接如实披露
    if (report.blockedDefects.length > 0) {
      qc.active = false;
      qc.phase = "done";
      qc.status = "stopped_constraint_or_permission";
      qc.stopReason = "blocked_by_user_constraint";
      persistQc("completed");
      const blockedSummary = report.blockedDefects.slice(0, 3).map(d => `${d.message}${d.blockedReason ? `（${d.blockedReason}）` : ""}`).join("；");
      return {
        enqueued: null,
        deliveryNotice: `“${run.title}”成片已生成并完成交付前本机解码回看，但检测到受用户锁点/已认可内容约束未自动改动的问题：${blockedSummary}。${formatPreservedVersionHint(qc.lastUsableVersion)}${formatRecoveryUnverifiedDisclosure(receipt, report)}`,
      };
    }

    // 1a-recovery) 崩溃恢复缺失原终剪旁路收据或收据缺少精确 blob/digest 佐证：
    // 绝不得标 verified_local_clean / verified_after_patch / verified_with_frames，不得覆盖前版、不得自动局改。
    if (receiptIssue) {
      qc.active = false;
      qc.phase = "done";
      qc.status = "delivered_with_disclosures";
      qc.stopReason = receiptIssue;
      persistQc("completed");
      return {
        enqueued: null,
        deliveryNotice: unverifiedRecovery
          ? formatRecoveryPendingNotice(run.title, ver.revisionNumber, receipt, qc.lastUsableVersion)
          : receiptIssue === "unresolved_defects"
            ? `“${run.title}”成片已生成，终剪检查仍有未解决的问题，已保留历史版本。${formatUnverifiedDisclosure(report)}`
            : `“${run.title}”成片已生成，但终剪收据缺少与当前输出精确一致的校验佐证，已保留历史版本且未标为已验证。${formatPreservedVersionHint(qc.lastUsableVersion)}`,
      };
    }

    // 1b) 局改后的复校通过：若此前涉及视觉缺陷且获看帧授权 -> 按联合帧核验结果判断是否仍需抽帧；
    //     补采已够直接标 verified_with_frames（避免无效多轮），缺口全受限时段阻断则不扩范围直接如实披露。
    const priorHadVisualDefect = qc.round >= 1 && qc.runHistory.slice(0, -1).some(h => h.actionableCount > 0);
    if (
      priorHadVisualDefect
      && (!report.lipSyncAudit?.active || report.lipSyncAudit.canVerifyWithFrames)
    ) {
      if (visualDisclosure === undefined && currentFrameEval.verified && !receiptIssue) {
        qc.active = false;
        qc.phase = "done";
        qc.status = "verified_with_frames";
        persistQc("completed");
        const prevUsable = qc.runHistory.find(h => h.runId !== run.id && h.usable) ?? null;
        return {
          enqueued: null,
          deliveryNotice: `“${run.title}”局改版已完成本机解码和授权范围内的抽帧检查。${prevUsable ? `此前版本（修订 #${prevUsable.revisionNumber ?? 1}）完整保留。` : ""}${formatUnverifiedDisclosure(report)}`,
        };
      }
      if (visualDisclosure !== undefined || inspectPlan.recommendedTimesMs.length === 0) {
        qc.active = false;
        qc.phase = "done";
        qc.status = "delivered_with_disclosures";
        qc.stopReason = visualStopReason;
        persistQc("completed");
        return {
          enqueued: null,
          deliveryNotice: `“${run.title}”局部修复版本已完成本机解码复校；${visualDisclosure ?? currentFrameEval.detail ?? "受用户允许看帧时窗限制未能抽取全部复核帧，已严守范围不越界抽帧。"} ${formatPreservedVersionHint(qc.lastUsableVersion)}${formatUnverifiedDisclosure(report)}`,
        };
      }
      qc.round += 1;
      qc.phase = "reviewing";
      qc.mode = "reverify_clean";
      qc.nextInspectTimesMs = inspectPlan.recommendedTimesMs;
      const enq = enqueueQcTurnRequest(db, now, cont, delegation, qc, sourceRequest, source.sourceMessage.text, run, noticeRevisions, frameAuth, {
        noticeText: `“${run.title}”局部修复版本已渲染且本机解码校验通过，正在按原授权抽取关键帧复查确认后正式交付（保留此前可用版本，不新增付费生成）。`,
        promptHeader: `[frame-system-continuation] 交付前局部修复成片的最终有权帧复查（非用户新发言，不代表新的付费、隐私或内容认可）。`,
        extraLines: [
          `本机解码核验已无技术或可局改缺陷（runId=${run.id}，artifactId=${ver.artifactId ?? "未知"}，revisionId=${ver.revisionId ?? "未知"}）。`,
          ...planDisclosureLines,
          ...reviewOptions,
        ],
      });
      return {
        enqueued: enq,
        deliveryNotice: `“${run.title}”局改版本本机解码复检通过，正在抽取有权帧最终复查后交付（不新增付费生成）。`,
      };
    }

    // 1c) 真实口型任务在未获视觉看帧授权/受限或仅完成本机口型回执核验时，绝不静默标为 verified_local_clean，必须显式披露
    if (report.lipSyncAudit?.active && (!frameAuth.visualAllowed || !report.lipSyncAudit.canVerifyWithFrames)) {
      qc.active = false;
      qc.phase = "done";
      qc.status = "delivered_with_disclosures";
      qc.stopReason = report.lipSyncAudit.status;
      persistQc("completed");
      return {
        enqueued: null,
        deliveryNotice: `“${run.title}”成片已生成并完成本机解码与口型回执核查：${report.lipSyncAudit.disclosureNote}${formatPreservedVersionHint(qc.lastUsableVersion)}${formatUnverifiedDisclosure(report)}`,
      };
    }

    // 1d) 干净初剪或局改本机复校通过
    qc.active = false;
    qc.phase = "done";
    qc.status = qc.round >= 1 ? "verified_after_patch" : "verified_local_clean";
    persistQc("completed");
    if (qc.round >= 1) {
      const prevUsable = qc.runHistory.find(h => h.runId !== run.id && h.usable) ?? null;
      return {
        enqueued: null,
        deliveryNotice: `“${run.title}”局改版已通过本机解码检查，未作版本比较。${prevUsable ? `此前版本（修订 #${prevUsable.revisionNumber ?? 1}）完整保留。` : ""}${formatUnverifiedDisclosure(report)}`,
      };
    }
    return { enqueued: null };
  }

  // 2) 缺精确收据佐证时绝不自动触发局改，保留既有历史版本并如实披露。
  if (!finalResolved.receiptVerified || receiptIssue === "receipt_evidence_unverified") {
    qc.active = false;
    qc.phase = "done";
    qc.status = "delivered_with_disclosures";
    qc.stopReason = "receipt_evidence_unverified";
    persistQc("completed");
    return {
      enqueued: null,
      deliveryNotice: `“${run.title}”终剪收据缺少与当前输出精确一致的校验佐证，已停止自动局改并保留此前可用版本。${formatPreservedVersionHint(qc.lastUsableVersion)}`,
    };
  }

  // 2b) 恢复缺失原旁路收据时，若可操作项仅来自视觉复核或因缺少原收据导致的 lip_sync_receipt_missing（非真实音画损坏/黑帧/静音缺陷），
  // 绝不因缺收据反复发新单、绝不标 verified_with_frames、不误判同因停机、不覆盖前版，直接输出简明待核通知；真实音画缺陷仍照常检出。
  const onlyMissingRecoveryOrVisualEvidence = unverifiedRecovery && report.actionableDefects.every(
    d => d.code === "subject_identity_review"
      || d.code === "lip_sync_visual_review"
      || (d.code === "lip_sync_risk" && d.evidence === "lip_sync_receipt_missing"),
  );
  if (onlyMissingRecoveryOrVisualEvidence) {
    qc.active = false;
    qc.phase = "done";
    qc.status = "delivered_with_disclosures";
    qc.stopReason = "recovery_evidence_unverified";
    persistQc("completed");
    return {
      enqueued: null,
      deliveryNotice: formatRecoveryPendingNotice(run.title, ver.revisionNumber, receipt, qc.lastUsableVersion),
    };
  }

  // 3) 存在可操作缺陷：检测同因无进展 / 振荡停止
  // 注意：subject_identity_review 不计入 defectSignature，因此修错人后的新版（sig === ""）不会被误判同因，
  // 会先让新版抽帧复核；仅当客观缺陷签名重复，或新版与此前已视觉复核版本媒体字节完全相同（无实质变化）时才判同因停止。
  const sig = report.defectSignature;
  const outputBlobDigest = finalResolved.outputBlobDigest ?? (succeededAttempt ? matchedOutput?.digest ?? null : null);
  const priorSameDigestReviewed = Boolean(
    outputBlobDigest
    && qc.round >= 1
    && (qc.visualInspectedRunIds ?? []).some(prevRunId => {
      if (prevRunId === run.id || !qc.receivedRevisionByRun?.[prevRunId]) return false;
      const prevRun = stmt(db, "SELECT * FROM production_runs WHERE id = ?").get(prevRunId) as RunRow | undefined;
      if (!prevRun) return false;
      const prevRes = resolveRunFinalOutput(db, prevRun);
      const prevDigest = prevRes.ok && prevRes.succeeded ? (prevRes.outputBlobDigest ?? prevRes.attemptOutput?.digest ?? null) : null;
      return prevDigest === outputBlobDigest;
    }),
  );
  if (qc.round >= 1 && ((sig !== "" && qc.seenDefectSignatures.includes(sig)) || (sig === "" && priorSameDigestReviewed))) {
    qc.active = false;
    qc.phase = "done";
    qc.status = "stopped_no_progress";
    qc.stopReason = "same_cause_no_progress";
    persistQc("completed");
    const defectSummary = report.actionableDefects.slice(0, 3).map(d => d.message).join("；");
    return {
      enqueued: null,
      deliveryNotice: `“${run.title}”交付前复校检测到同因缺陷无新进展，已停止自动局改：${defectSummary}。${formatPreservedVersionHint(qc.lastUsableVersion)}${formatRecoveryUnverifiedDisclosure(receipt, report)}未触发任何额外付费生成。`,
    };
  }

  // 4) 有真实新缺陷或首次检出缺陷 -> 唤醒现有 Pi 自主回看与局部修复（不设正常总轮次上限）
  const onlyVisualReview = report.actionableDefects.every(
    d => d.code === "subject_identity_review" || d.code === "lip_sync_visual_review",
  );
  if (onlyVisualReview) {
    // 补采已够：当前版已完成全部必需真帧核验，直接交付不再触发无效多轮。
    if (visualDisclosure === undefined && currentFrameEval.verified && !receiptIssue) {
      qc.active = false;
      qc.phase = "done";
      qc.status = "verified_with_frames";
      persistQc("completed");
      return {
        enqueued: null,
        deliveryNotice: `“${run.title}”成片已完成本机解码和授权范围内的抽帧检查，未作口型或音素认证。${formatPreservedVersionHint(qc.lastUsableVersion)}${formatUnverifiedDisclosure(report)}`,
      };
    }
    // 审核无权 / 禁外发 / 全部视觉目标落在允许时窗外：不扩范围、不空唤醒无效轮次，直接如实披露。
    if (visualDisclosure !== undefined || inspectPlan.recommendedTimesMs.length === 0) {
      qc.active = false;
      qc.phase = "done";
      qc.status = "delivered_with_disclosures";
      qc.stopReason = visualStopReason;
      persistQc("completed");
      return {
        enqueued: null,
        deliveryNotice: `“${run.title}”成片已完成本机解码回看；${visualDisclosure ?? currentFrameEval.detail ?? "待复查帧超出允许看帧范围，已严守约束不越界抽帧。"} ${formatPreservedVersionHint(qc.lastUsableVersion)}${formatUnverifiedDisclosure(report)}`,
      };
    }
  }

  if (sig !== "") qc.seenDefectSignatures.push(sig);
  qc.round += 1;
  qc.phase = "reviewing";
  if (inspectPlan.recommendedTimesMs.length > 0) qc.nextInspectTimesMs = inspectPlan.recommendedTimesMs;
  const hasLipVisualReviewOnly = onlyVisualReview
    && report.actionableDefects.some(d => d.code === "lip_sync_visual_review");
  qc.mode = onlyVisualReview
    ? (qc.round >= 2 || hasLipVisualReviewOnly ? "reverify_clean" : "visual_review")
    : "fix_defects";

  const defectLines = report.actionableDefects.slice(0, 6).map((d, idx) =>
    `${idx + 1}. [${d.code}/${d.severity}/${d.confidence}] ${(d.startMs / 1000).toFixed(2)}-${(d.endMs / 1000).toFixed(2)}s${d.shotIndex ? `（第 ${d.shotIndex} 镜${d.segmentId ? `/${d.segmentId}` : ""}）` : ""}：${d.message}${d.suggestedAction ? ` 建议：${d.suggestedAction}` : ""}`,
  );
  const blockedLines = report.blockedDefects.slice(0, 4).map(d =>
    `- [受限不自动改/${d.code}] ${(d.startMs / 1000).toFixed(2)}-${(d.endMs / 1000).toFixed(2)}s：${d.message}${d.blockedReason ? `（${d.blockedReason}）` : ""}`,
  );
  const unverifiedLines = report.unverifiedChecks.map(u => `- ${u.item}：${u.reason}`);
  const lipAuditLines = report.lipSyncAudit?.active
    ? [
        `口型执行回执与本机解码嘴部摘要（status=${report.lipSyncAudit.status}，applied=${report.lipSyncAudit.appliedSegments}/${report.lipSyncAudit.totalSegments}）：${report.lipSyncAudit.disclosureNote}`,
        `口型核验铁律：禁止仅凭元数据或模型自称宣称口型已认证或通过；回退/未启用/缺覆盖/未解决缺陷必须如实披露具体时段；绝不承诺音素级认证。`,
      ]
    : [];

  const briefIssues = report.actionableDefects.slice(0, 2).map(d => d.message.replace(/[。；;]+$/u, "")).join("；");
  const visualPromptLines = frameAuth.visualAllowed
    ? (inspectPlan.recommendedTimesMs.length > 0
        ? [
            ...planDisclosureLines,
            `当前已获画面核查授权：请调用 read_artifact(artifactId="${ver.artifactId ?? ""}", revisionId="${ver.revisionId ?? ""}", frameTimesMs=${JSON.stringify(inspectPlan.recommendedTimesMs)}) 查看真实缺口对应帧（参考图可按允许清单对照；若需查看允许清单或本批成功备选原片视频，须显式传入备选源时刻 frameTimesMs 并严格按原委托授权查看，严禁超出授权范围），判断是否存在错人、服装漂移、损坏画面或口型异常。`,
          ]
        : [
            ...planDisclosureLines,
            `当前允许看帧范围内无更多可抽取目标帧：严禁越界抽帧，仅依据本机解码证据处理，并在交付时如实披露未视觉核验时段。`,
          ])
    : [
        ...lockGuidanceLines,
        `当前未获向模型外发画面帧授权（${frameAuth.reason}）：严禁假装已看画面，必须以本机解码证据与未核项披露为准。`,
      ];

  const enq = enqueueQcTurnRequest(db, now, cont, delegation, qc, sourceRequest, source.sourceMessage.text, run, noticeRevisions, frameAuth, {
    noticeText: `“${run.title}”成片交付前自动回看检测到需核查/修复的疑点（${briefIssues}），正在按原委托自动复查并仅局部修复问题段（保留既有版本，不新增付费生成）。`,
    promptHeader: `[frame-system-continuation] 交付前基于真实解码成片的自主回看、局部修复与复校（非用户新发言，不代表新的付费、隐私或内容认可）。`,
    extraLines: [
      `当前待复校成片：runId=${run.id}，artifactId=${ver.artifactId ?? "未知"}，revisionId=${ver.revisionId ?? "未知"}，时长=${report.durationMs}ms，第 ${qc.round} 轮复校。`,
      `本机真实解码定位到以下疑点：`,
      ...defectLines,
      ...lipAuditLines,
      ...(blockedLines.length ? ["受用户约束/已认可轨限制、禁止自动改动的项目：", ...blockedLines] : []),
      ...visualPromptLines,
      ...reviewOptions,
      ...(unverifiedLines.length ? ["未核范围（交付汇报必须如实披露，不得宣称已全面核验或口型已认证）：", ...unverifiedLines] : []),
    ],
  });
  return {
    enqueued: enq,
    deliveryNotice: `“${run.title}”成片渲染完成，交付前自动回看检测到疑点（${briefIssues}），正在自动复查并仅局部修复问题段（保留既有版本，不新增付费生成）。`,
  };
}

/**
 * 视觉复查回合结束但当前版仍有可采缺口时，为 Pi 排一次同版补采回合（不重渲染、不盲加单次 6 帧上限、不设人为轮次上限）：
 * - 任一缺口受窗阻断、未获看帧授权或用户停手/发新指令时立刻停止；
 * - 严格要求同一版真实未覆盖项数量递减且较上一批采样有新增合法帧（首轮须命中本批建议或满 6 帧），无新增或无收敛立停，天然有限收敛。
 */
function tryEnqueueQcSupplementTurn(
  db: AgentDatabase,
  now: string,
  cont: ContinuationRow,
  delegation: ContinuationDelegationPayload,
  frameAuth: ContinuationQcFrameAuth,
  frameEval: ReturnType<typeof evaluateDeliveryQcFrameVerification>,
): boolean {
  const qc = delegation.deliveryQc;
  if (!qc || !frameAuth.visualAllowed || frameEval.blockedRanges?.length) return false;
  const missingTimes = frameEval.suggestedMissingTimesMs ?? [];
  const validFrames = frameEval.validInspectedTimesMs ?? [];
  const missingCount = frameEval.missingRanges?.length ?? missingTimes.length;
  if (missingTimes.length === 0 || validFrames.length === 0 || missingCount <= 0) return false;

  const prevAttempts = qc.supplementRoundsOnRun ?? 0;
  const inspectedKey = validFrames.join(",");
  if (qc.lastSupplementInspectedKey === inspectedKey) return false;
  if (qc.lastSupplementMissingCount !== undefined && missingCount >= qc.lastSupplementMissingCount) {
    return false;
  }
  if (prevAttempts === 0) {
    const prevRec = qc.nextInspectTimesMs ?? [];
    const matchedRec = validFrames.some(t => prevRec.some(r => Math.abs(t - r) <= 100));
    if (!matchedRec && validFrames.length < MAX_QC_INSPECT_FRAMES) return false;
  }

  const conv = getConversation(db, cont.owner_id, cont.conversation_id);
  const sourceRequest = getRequestRow(db, cont.owner_id, cont.source_request_id);
  const source = readSourceMessageFacts(db, cont);
  if (!conv || conv.archived_at || !sourceRequest || sourceRequest.stop_requested || !sourceRequest.model_binding_json || !source?.facts) {
    return false;
  }
  const contSeq = continuationRequestQueueSeq(db, cont);
  const laterEval = evaluateLaterUserMessages(db, cont, contSeq !== undefined ? { ignoreQueuedAfterSeq: contSeq } : undefined);
  if (laterEval.effect !== "preserve") return false;
  const pendingEditJob = stmt(db, "SELECT 1 FROM edit_jobs WHERE work_id = ? AND state IN ('queued','running','ready') LIMIT 1").get(cont.work_id);
  if (pendingEditJob) return false;

  const curRun = stmt(db, "SELECT * FROM production_runs WHERE id = ?").get(qc.currentRunId) as RunRow | undefined;
  if (!curRun) return false;
  const outputs: RevisionRef[] = qc.currentArtifactId && qc.currentRevisionId
    ? [{ artifactId: qc.currentArtifactId, revisionId: qc.currentRevisionId }]
    : [];

  const nextAttempt = prevAttempts + 1;
  const nextQc: ContinuationDeliveryQcState = {
    ...qc,
    active: true,
    phase: "reviewing",
    mode: "reverify_clean",
    supplementRoundsOnRun: nextAttempt,
    lastSupplementInspectedKey: inspectedKey,
    lastSupplementMissingCount: missingCount,
    nextInspectTimesMs: missingTimes,
  };
  enqueueQcTurnRequest(db, now, cont, delegation, nextQc, sourceRequest, source.sourceMessage.text, curRun, outputs, frameAuth, {
    commandSuffix: `:sup:${nextAttempt}`,
    noticeText: `“${curRun.title}”当前修订仍有未覆盖的视觉核验缺口，正在同一版本补采缺失帧后完成交付（不重渲染、不新增付费）。`,
    promptHeader: `[frame-system-continuation] 交付前同一修订版本的同版补采核验（第 ${nextAttempt} 次补采，不重渲染、不代表新的付费或隐私授权）。`,
    extraLines: [
      `当前修订（runId=${curRun.id}，artifactId=${qc.currentArtifactId ?? "未知"}，revisionId=${qc.currentRevisionId ?? "未知"}）已核对帧：${JSON.stringify(validFrames)}。`,
      `剩余缺口：${frameEval.detail ?? "仍有未覆盖的必需视觉代表帧。"}`,
      `请直接调用 read_artifact(artifactId="${qc.currentArtifactId ?? ""}", revisionId="${qc.currentRevisionId ?? ""}", frameTimesMs=${JSON.stringify(missingTimes)}) 补采缺失真帧（不盲加单次 ${MAX_QC_INSPECT_FRAMES} 帧上限，不越过允许看帧窗口），确认无误后如实披露并交付；切勿重复采样已核对帧。`,
    ],
  });
  return true;
}

function findParentDeliveryCutRevisionId(
  db: AgentDatabase,
  qc: ContinuationDeliveryQcState,
  run: RunRow,
  currentArtifactId: string | null,
  currentRevisionId: string | null,
): string | null {
  if (!currentArtifactId) return null;
  if (run.remix_of_run_id) {
    const parentRev = stmt(db, `
      SELECT id FROM artifact_revisions
      WHERE artifact_id = ? AND run_id = ? AND (? IS NULL OR id <> ?)
      ORDER BY revision_number DESC
      LIMIT 1
    `).get(currentArtifactId, run.remix_of_run_id, currentRevisionId, currentRevisionId) as { id: string } | undefined;
    if (parentRev?.id) return parentRev.id;
  }
  for (let i = qc.runHistory.length - 1; i >= 0; i--) {
    const h = qc.runHistory[i]!;
    if (h.runId !== run.id && h.artifactId === currentArtifactId && h.revisionId && h.revisionId !== currentRevisionId) {
      return h.revisionId;
    }
  }
  if (currentRevisionId) {
    let curRevId: string | null = currentRevisionId;
    const seen = new Set<string>();
    for (let depth = 0; depth < 32 && curRevId && !seen.has(curRevId); depth++) {
      seen.add(curRevId);
      const rev = stmt(db, `
        SELECT base_revision_id
        FROM artifact_revisions
        WHERE id = ? AND artifact_id = ?
      `).get(curRevId, currentArtifactId) as { base_revision_id: string | null } | undefined;
      const baseRevId = rev?.base_revision_id ?? null;
      if (!baseRevId) break;
      const baseRow = stmt(db, `
        SELECT r.id, r.run_id
        FROM artifact_revisions r
        JOIN production_runs pr ON pr.id = r.run_id
        WHERE r.id = ? AND r.artifact_id = ?
          AND pr.owner_id = ? AND pr.conversation_id = ? AND pr.work_id = ?
          AND pr.state = 'succeeded'
          AND pr.id <> ?
          AND EXISTS (
            SELECT 1 FROM production_operations o
            WHERE o.run_id = pr.id AND o.state = 'succeeded'
              AND json_extract(o.spec_json, '$.kind') = 'render'
          )
      `).get(baseRevId, currentArtifactId, run.owner_id, run.conversation_id, run.work_id, run.id) as {
        id: string;
        run_id: string | null;
      } | undefined;
      if (baseRow?.id) return baseRow.id;
      curRevId = baseRevId;
    }
  }
  return null;
}

function enqueueQcTurnRequest(
  db: AgentDatabase,
  now: string,
  cont: ContinuationRow,
  delegation: ContinuationDelegationPayload,
  qc: ContinuationDeliveryQcState,
  sourceRequest: RequestRow,
  originalRequestText: string,
  run: RunRow,
  outputRevisions: readonly RevisionRef[],
  frameAuth: ContinuationQcFrameAuth,
  texts: {
    noticeText: string;
    promptHeader: string;
    extraLines: string[];
    commandSuffix?: string;
  },
): EnqueuedContinuation {
  const requestId = newAgentId("req");
  const noticeMessageId = newAgentId("msg");
  const isLocal = isLocalQcContinuationId(cont.id);
  const rootRunId = delegation.localQcRootRunId ?? cont.run_id ?? run.id;
  const suffix = texts.commandSuffix ?? "";
  const commandId = isLocal
    ? `${LOCAL_QC_CMD_PREFIX}${rootRunId}:${run.id}${suffix}`
    : `cont-qc:${cont.id}:${run.id}${suffix}`;

  // 覆盖写入新 continuation_request_id 前，将仍处于 queued 的旧排队请求及其消息原子置为 stopped，杜绝孤儿排队请求。
  if (cont.continuation_request_id && cont.continuation_request_id !== requestId) {
    stopPendingQueuedContinuationRequest(db, now, cont.continuation_request_id);
  }

  const promptText = [
    texts.promptHeader,
    `绑定作品 workId=${cont.work_id}，原委托消息 sourceMessageId=${cont.source_message_id}${cont.proposal_id ? `，原提案 proposalId=${cont.proposal_id}` : ""}。`,
    `原委托全文：${originalRequestText}`,
    ...texts.extraLines,
    `严禁调用 render_project、update_work_memory、inspect_shot_candidates、create_subtitles、prepare_production、import_library_asset、换源、新增费用、confirm_review、deliver_artifacts 或跨作品操作；不得使用不在允许清单内的无关素材。`,
  ].join("\n");

  insertMessage(db, now, {
    id: noticeMessageId,
    conversationId: cont.conversation_id,
    ownerId: cont.owner_id,
    requestId,
    role: "system_notice",
    kind: "notice",
    state: "queued",
    text: texts.noticeText,
    target: null,
    createdSeq: nextSeq(db, "messages", cont.conversation_id),
    references: {
      ...emptyReferences(),
      ...(cont.proposal_id ? { proposalIds: [cont.proposal_id] } : {}),
      runIds: [run.id],
      artifacts: [...outputRevisions],
    },
  });
  insertQueuedRequest(db, now, {
    id: requestId,
    conversationId: cont.conversation_id,
    ownerId: cont.owner_id,
    commandId,
    text: promptText,
    target: null,
    skillId: null,
    modelId: sourceRequest.model_id,
    queueSeq: nextQueueSeq(db, cont.conversation_id),
    messageId: noticeMessageId,
    ...(sourceRequest.media_outbound_policy === "local_only" ? { mediaOutboundPolicy: "local_only" } : {}),
  });
  stmt(db, "UPDATE requests SET model_binding_json = ? WHERE id = ?")
    .run(sourceRequest.model_binding_json, requestId);

  delegation.deliveryQc = qc;
  updateStoredContinuation(db, now, cont, {
    state: "enqueued",
    continuation_request_id: requestId,
    delivery_run_id: qc.currentRunId,
    delegation_json: canonicalJson(delegation),
  });
  touchConversation(db, now, cont.conversation_id);
  if (cont.proposal_id && !isLocal) {
    emitProposalAutoEditChanged(db, now, cont.proposal_id);
  }
  void frameAuth;
  return { conversationId: cont.conversation_id, continuationId: cont.id, requestId };
}
