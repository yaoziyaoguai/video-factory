import { stmt, type AgentDatabase } from "./db.js";
import { AgentError } from "./errors.js";
import { insertEvent, type EventHub } from "./event-log.js";
import { buildInstructionFacts, type InstructionFacts } from "./instruction-facts.js";
import { canonicalJson, digestOf, newAgentId } from "./util.js";
import { validatorFor } from "./validate.js";
import type { ContentSourceInput, Conversation, MediaOutboundPolicy, Message, MessageReferences, RequestExecution, RequestProgress, RequestReceipt, ReviewConfirmation, ReviewContext, Target } from "../../shared/agent/generated/contracts.js";
import {
  handleRequestStopForContinuations,
  handleUserMessageForContinuations,
  recheckContinuationsAfterRequestTerminal,
  resolveQueuedContinuationForClaim,
} from "./director/continuation.js";

// 会话、请求队列与消息的持久操作。全部为短事务内可调用的同步函数；
// 策略（确认短句、目标绑定、限额）在 AgentService，不在这里。

export const DEFAULT_MEDIA_OUTBOUND_POLICY: MediaOutboundPolicy = "allow_bound_model";

export function isMediaOutboundPolicy(value: unknown): value is MediaOutboundPolicy {
  return value === "allow_bound_model" || value === "local_only";
}

function hasMediaOutboundPolicyColumn(db: AgentDatabase, table: "conversations" | "requests"): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return cols.some(col => col.name === "media_outbound_policy");
}

function requireValidMediaOutboundPolicy(policy: unknown): MediaOutboundPolicy {
  if (!isMediaOutboundPolicy(policy)) {
    throw new AgentError("INVALID_INPUT", "无效的媒体出站隐私策略。");
  }
  return policy;
}

export interface ConversationRow {
  id: string;
  owner_id: string;
  title: string;
  revision: number;
  created_seq: number;
  epoch: number;
  pi_session_id: string;
  pi_checkpoint_json: string | null;
  pi_needs_recovery: number;
  media_outbound_policy?: MediaOutboundPolicy;
  archived_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface RequestRow {
  id: string;
  conversation_id: string;
  owner_id: string;
  command_id: string;
  text: string;
  target_json: string | null;
  skill_id: string | null;
  model_id: string | null;
  model_binding_json: string | null;
  media_outbound_policy?: MediaOutboundPolicy;
  mode: "new";
  queue_seq: number;
  state: "queued" | "running" | "completed" | "stopped" | "failed";
  execution_epoch: number | null;
  stop_requested: number;
  delivery_closed: number;
  message_id: string;
  created_at: string;
  updated_at: string;
}

export interface MessageRow {
  id: string;
  conversation_id: string;
  owner_id: string;
  request_id: string | null;
  role: "user" | "assistant" | "system_notice";
  kind: "chat" | "feedback" | "notice";
  state: "queued" | "running" | "completed" | "stopped" | "failed";
  revision: number;
  text: string;
  target_json: string | null;
  references_json: string;
  feedback_json: string | null;
  library_selections_json: string | null;
  uploads_json: string | null;
  review_context_json: string | null;
  review_confirmation_json: string | null;
  execution_json: string | null;
  instruction_facts_json: string | null;
  created_seq: number;
  created_at: string;
  updated_at: string;
}

export function rowToConversation(row: ConversationRow): Conversation {
  return {
    id: row.id,
    title: row.title,
    revision: row.revision,
    updatedAt: row.updated_at,
    ...(isMediaOutboundPolicy(row.media_outbound_policy) ? { mediaOutboundPolicy: row.media_outbound_policy } : {}),
  };
}

export type BoundContinueReviewContext = ReviewContext & {
  intent: "continue";
  itemId: string;
  source: ContentSourceInput;
};

// 唯一消息审阅上下文投影（只解析并用契约 strict 校验一次）：
// - review_context_json 与 review_confirmation_json 互斥，并存或未通过 strict 校验一律返回 null；
// - 合法 review_context_json 原样保留（含普通组上下文、旧版无来源 continue 的只读可见性及精确绑定 continue）；
// - 合法 WorkReviewConfirmation.approve_and_continue：单项投影精确 itemId/source，多项仅留组级 continue；
// - 纯 approve / finalize_video / standalone_artifact / adopt_preview 均返回 null。
function projectMessageReviewContext(
  row: Pick<MessageRow, "review_context_json" | "review_confirmation_json">,
): Exclude<Message["reviewContext"], undefined> {
  if (row.review_context_json && row.review_confirmation_json) return null;
  if (row.review_context_json) {
    const ctx = JSON.parse(row.review_context_json) as unknown;
    return validatorFor("ReviewContext")(ctx).ok ? (ctx as ReviewContext) : null;
  }
  if (!row.review_confirmation_json) return null;
  const confirmation = JSON.parse(row.review_confirmation_json) as unknown;
  if (!validatorFor("ReviewConfirmation")(confirmation).ok) return null;
  const valid = confirmation as ReviewConfirmation;
  if ("kind" in valid || valid.action !== "approve_and_continue") return null;
  if (valid.items.length === 1) {
    const entry = valid.items[0]!;
    return {
      workId: valid.workId,
      groupId: valid.groupId,
      intent: "continue",
      itemId: entry.itemId,
      source: entry.source,
    };
  }
  return { workId: valid.workId, groupId: valid.groupId, intent: "continue" };
}

// 共用单项绑定继续上下文投影：直接基于唯一合法消息投影提取带精确 itemId/source 的 continue。
export function projectBoundContinueContext(
  row: Pick<MessageRow, "review_context_json" | "review_confirmation_json">,
): BoundContinueReviewContext | null {
  const ctx = projectMessageReviewContext(row);
  if (!ctx || ctx.intent !== "continue" || !ctx.itemId || !ctx.source) return null;
  return ctx as BoundContinueReviewContext;
}

export function rowToMessage(row: MessageRow): Message {
  return {
    id: row.id,
    requestId: row.request_id,
    role: row.role,
    text: row.text,
    state: row.state,
    revision: row.revision,
    target: row.target_json ? (JSON.parse(row.target_json) as Target) : null,
    createdAt: row.created_at,
    createdSequence: row.created_seq,
    ...(row.uploads_json ? { uploads: JSON.parse(row.uploads_json) as NonNullable<Message["uploads"]> } : {}),
    references: { ...emptyReferences(), ...JSON.parse(row.references_json) as MessageReferences },
    kind: row.kind,
    execution: row.execution_json ? JSON.parse(row.execution_json) as Exclude<Message["execution"], undefined> : null,
    feedback: row.feedback_json ? (JSON.parse(row.feedback_json) as Message["feedback"]) : null,
    librarySelections: row.library_selections_json ? (JSON.parse(row.library_selections_json) as Message["librarySelections"]) : [],
    reviewContext: projectMessageReviewContext(row),
  };
}

export function emptyReferences(): MessageReferences {
  return { artifacts: [], proposalIds: [], runIds: [], materialBatchIds: [] };
}

export function getConversation(db: AgentDatabase, ownerId: string, conversationId: string): ConversationRow | undefined {
  return stmt(db, "SELECT * FROM conversations WHERE id = ? AND owner_id = ?").get(conversationId, ownerId) as ConversationRow | undefined;
}

export function requireConversation(db: AgentDatabase, ownerId: string, conversationId: string): ConversationRow {
  const row = getConversation(db, ownerId, conversationId);
  // 归属之外的会话一律 404，不泄漏存在性。
  if (!row) throw new AgentError("NOT_FOUND", "没有找到这个会话。");
  return row;
}

// 写操作入口必须确认会话未归档；只读溯源（作品库、历史附件下载等）继续使用 requireConversation。
export function requireActiveConversation(db: AgentDatabase, ownerId: string, conversationId: string): ConversationRow {
  const row = requireConversation(db, ownerId, conversationId);
  if (row.archived_at) throw new AgentError("NOT_FOUND", "没有找到这个会话。");
  return row;
}

export function nextSeq(db: AgentDatabase, table: "messages" | "artifacts" | "proposals" | "conversations", conversationId?: string): number {
  if (table === "conversations") {
    const row = stmt(db, "SELECT COALESCE(MAX(created_seq), 0) AS seq FROM conversations WHERE owner_id = ?").get(conversationId!) as { seq: number };
    return row.seq + 1;
  }
  const row = stmt(db, `SELECT COALESCE(MAX(created_seq), 0) AS seq FROM ${table} WHERE conversation_id = ?`).get(conversationId!) as { seq: number };
  return row.seq + 1;
}

export function insertConversation(
  db: AgentDatabase,
  now: string,
  row: { id: string; ownerId: string; title: string; createdSeq: number; piSessionId: string },
): void {
  stmt(db,
    `INSERT INTO conversations(id, owner_id, title, revision, created_seq, epoch, pi_session_id, created_at, updated_at)
     VALUES (?, ?, ?, 1, ?, 0, ?, ?, ?)`,
  ).run(row.id, row.ownerId, row.title, row.createdSeq, row.piSessionId, now, now);
}

export function renameConversationRow(
  db: AgentDatabase,
  now: string,
  ownerId: string,
  conversationId: string,
  title: string,
  expectedRevision: number,
): ConversationRow {
  const conversation = requireActiveConversation(db, ownerId, conversationId);
  if (conversation.revision !== expectedRevision) {
    throw new AgentError("STALE_REVISION", "会话已更新，请刷新后重试。", { currentRevisionId: null });
  }
  const info = stmt(db, "UPDATE conversations SET title = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ?")
    .run(title, now, conversationId, expectedRevision);
  if (info.changes !== 1) throw new AgentError("STALE_REVISION", "会话已更新，请刷新后重试。", { currentRevisionId: null });
  insertEvent(db, now, {
    conversationId, ownerId, kind: "conversation.changed", entityId: conversationId, entityVersion: expectedRevision + 1,
  });
  return getConversation(db, ownerId, conversationId)!;
}

export function archiveConversationRow(
  db: AgentDatabase,
  now: string,
  ownerId: string,
  conversationId: string,
): ConversationRow {
  const conversation = requireConversation(db, ownerId, conversationId);
  if (conversation.archived_at) return conversation;
  const activeReq = stmt(
    db,
    "SELECT 1 FROM requests WHERE conversation_id = ? AND state IN ('queued', 'running') LIMIT 1",
  ).get(conversationId);
  const activeRun = stmt(
    db,
    "SELECT 1 FROM production_runs WHERE conversation_id = ? AND state NOT IN ('succeeded', 'failed', 'cancelled') LIMIT 1",
  ).get(conversationId);
  const analyzing = stmt(db, "SELECT 1 FROM edit_jobs WHERE conversation_id=? AND state IN ('queued','running') LIMIT 1").get(conversationId);
  if (activeReq || activeRun || analyzing) {
    throw new AgentError("RUN_BUSY", "这个会话还有进行中的请求或制作，请先停止后再删除。");
  }
  stmt(
    db,
    "UPDATE conversations SET archived_at = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND owner_id = ?",
  ).run(now, now, conversationId, ownerId);
  return getConversation(db, ownerId, conversationId)!;
}

export function nameUntitledConversation(db: AgentDatabase, ownerId: string, id: string, text: string): boolean {
  const title = [...text.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, " ").replace(/\s+/gu, " ").trim()].slice(0, 32).join("");
  if (!title || title === "新的会话") return false;
  // 与首次消息或附件同事务，手动改回占位标题也算用户命名。
  return stmt(db, `UPDATE conversations SET title=? WHERE owner_id=? AND id=? AND title='新的会话'
    AND NOT EXISTS (SELECT 1 FROM command_receipts WHERE owner_id=? AND target_id=? AND operation='renameConversation')`)
    .run(title, ownerId, id, ownerId, id).changes === 1;
}

export function touchConversation(db: AgentDatabase, now: string, conversationId: string): void {
  stmt(db, "UPDATE conversations SET updated_at = ? WHERE id = ?").run(now, conversationId);
}

export function listConversations(db: AgentDatabase, ownerId: string, limit: number, beforeSeq?: number): ConversationRow[] {
  const sql = beforeSeq === undefined
    ? "SELECT * FROM conversations WHERE owner_id = ? AND archived_at IS NULL ORDER BY created_seq DESC LIMIT ?"
    : "SELECT * FROM conversations WHERE owner_id = ? AND archived_at IS NULL AND created_seq < ? ORDER BY created_seq DESC LIMIT ?";
  return (beforeSeq === undefined
    ? stmt(db, sql).all(ownerId, limit)
    : stmt(db, sql).all(ownerId, beforeSeq, limit)) as ConversationRow[];
}

// created_seq 受全表 UNIQUE(owner_id, created_seq) 约束，分配新序号与分页水位必须覆盖已归档行，防止归档最新会话后新建冲突。
export function maxConversationSeq(db: AgentDatabase, ownerId: string): number {
  const row = stmt(db, "SELECT COALESCE(MAX(created_seq), 0) AS seq FROM conversations WHERE owner_id = ?").get(ownerId) as { seq: number };
  return row.seq;
}

// —— 请求队列 ——

export function pendingRequestCount(db: AgentDatabase, conversationId: string): number {
  const row = stmt(db, "SELECT COUNT(*) AS count FROM requests WHERE conversation_id = ? AND state = 'queued'").get(conversationId) as { count: number };
  return row.count;
}

// 只合并显式继续意图；带组归属的普通消息仍是独立的新指令。
export function pendingReviewRequest(db: AgentDatabase, ownerId: string, conversationId: string, workId: string, groupId: string): RequestRow | undefined {
  return stmt(db, `SELECT r.* FROM requests r JOIN messages m ON m.id=r.message_id
    WHERE r.owner_id=? AND r.conversation_id=? AND r.state IN ('queued','running') AND (
      (json_extract(m.review_context_json,'$.intent')='continue'
        AND json_extract(m.review_context_json,'$.workId')=? AND json_extract(m.review_context_json,'$.groupId')=?)
      OR (json_extract(m.review_confirmation_json,'$.action')='approve_and_continue'
        AND json_extract(m.review_confirmation_json,'$.workId')=? AND json_extract(m.review_confirmation_json,'$.groupId')=?))
    ORDER BY r.queue_seq LIMIT 1`).get(ownerId, conversationId, workId, groupId, workId, groupId) as RequestRow | undefined;
}

export function nextQueueSeq(db: AgentDatabase, conversationId: string): number {
  const row = stmt(db, "SELECT COALESCE(MAX(queue_seq), 0) AS seq FROM requests WHERE conversation_id = ?").get(conversationId) as { seq: number };
  return row.seq + 1;
}

export function insertQueuedRequest(
  db: AgentDatabase,
  now: string,
  input: {
    id: string; conversationId: string; ownerId: string; commandId: string; text: string;
    target: Target | null; skillId: string | null; modelId: string | null; queueSeq: number;
    messageId: string;
    mediaOutboundPolicy?: MediaOutboundPolicy;
  },
): void {
  const hasPolicyColumns = hasMediaOutboundPolicyColumn(db, "requests") && hasMediaOutboundPolicyColumn(db, "conversations");
  if (!hasPolicyColumns) {
    if (input.mediaOutboundPolicy !== undefined) {
      throw new AgentError("INVALID_INPUT", "当前数据库架构尚未迁移至支持 media_outbound_policy。");
    }
    stmt(db,
      `INSERT INTO requests(id, conversation_id, owner_id, command_id, text, target_json, skill_id, model_id, mode,
        queue_seq, state, execution_epoch, stop_requested, delivery_closed, message_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, 'queued', NULL, 0, 0, ?, ?, ?)`,
    ).run(input.id, input.conversationId, input.ownerId, input.commandId, input.text,
      input.target ? JSON.stringify(input.target) : null, input.skillId, input.modelId, input.queueSeq, input.messageId, now, now);
    return;
  }

  let effectivePolicy: MediaOutboundPolicy;
  if (input.mediaOutboundPolicy !== undefined) {
    effectivePolicy = requireValidMediaOutboundPolicy(input.mediaOutboundPolicy);
    stmt(db, "UPDATE conversations SET media_outbound_policy = ?, updated_at = ? WHERE id = ? AND owner_id = ?")
      .run(effectivePolicy, now, input.conversationId, input.ownerId);
  } else {
    const convRow = stmt(
      db,
      "SELECT media_outbound_policy FROM conversations WHERE id = ? AND owner_id = ?",
    ).get(input.conversationId, input.ownerId) as { media_outbound_policy?: unknown } | undefined;
    effectivePolicy = isMediaOutboundPolicy(convRow?.media_outbound_policy)
      ? convRow.media_outbound_policy
      : DEFAULT_MEDIA_OUTBOUND_POLICY;
  }

  stmt(db,
    `INSERT INTO requests(id, conversation_id, owner_id, command_id, text, target_json, skill_id, model_id, media_outbound_policy, mode,
      queue_seq, state, execution_epoch, stop_requested, delivery_closed, message_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, 'queued', NULL, 0, 0, ?, ?, ?)`,
  ).run(input.id, input.conversationId, input.ownerId, input.commandId, input.text,
    input.target ? JSON.stringify(input.target) : null, input.skillId, input.modelId, effectivePolicy,
    input.queueSeq, input.messageId, now, now);
}

/**
 * 在途 steer 媒体出站策略单向收紧：
 * - 允许将在途 request 从 allow_bound_model 单向收紧为 local_only，并同步更新会话默认值；
 * - 严禁将在途已处于 local_only 的请求放宽为 allow_bound_model（保持冻结限制并拒单）。
 */
export function applySteerMediaOutboundPolicy(
  db: AgentDatabase,
  now: string,
  input: {
    ownerId: string;
    conversationId: string;
    requestId: string;
    mediaOutboundPolicy: MediaOutboundPolicy;
  },
): MediaOutboundPolicy {
  const requested = requireValidMediaOutboundPolicy(input.mediaOutboundPolicy);
  const req = stmt(
    db,
    "SELECT id, state, media_outbound_policy FROM requests WHERE id = ? AND owner_id = ? AND conversation_id = ?",
  ).get(input.requestId, input.ownerId, input.conversationId) as
    | { id: string; state: RequestRow["state"]; media_outbound_policy?: unknown }
    | undefined;
  if (!req) throw new AgentError("NOT_FOUND", "没有找到要干预的请求。");
  if (req.state !== "running" && req.state !== "queued") {
    throw new AgentError("REQUEST_NOT_RUNNING", "请求已结束，不能修改该请求的媒体出站策略。");
  }
  const current = isMediaOutboundPolicy(req.media_outbound_policy)
    ? req.media_outbound_policy
    : DEFAULT_MEDIA_OUTBOUND_POLICY;

  if (requested === "local_only") {
    if (current !== "local_only") {
      stmt(db, "UPDATE requests SET media_outbound_policy = 'local_only', updated_at = ? WHERE id = ? AND owner_id = ? AND conversation_id = ?")
        .run(now, input.requestId, input.ownerId, input.conversationId);
    }
    stmt(db, "UPDATE conversations SET media_outbound_policy = 'local_only', updated_at = ? WHERE id = ? AND owner_id = ?")
      .run(now, input.conversationId, input.ownerId);
    return "local_only";
  }

  // requested === "allow_bound_model"：已处于 local_only 的在途请求绝不允许放宽。
  if (current === "local_only") {
    throw new AgentError("INVALID_INPUT", "当前运行中的请求已处于仅本地模式，不能在途放宽为允许外发；请等本轮结束后发送新消息。");
  }
  return current;
}

// 领取下一个排队请求并建立 executionEpoch；同一会话同一时刻至多一个 running。
export interface ClaimedRequest {
  row: RequestRow;
  epoch: number;
}

export function claimNextRequest(db: AgentDatabase, now: string, conversationId: string): ClaimedRequest | null {
  const visited = new Set<string>();
  let next: RequestRow | undefined;
  for (;;) {
    const queued = stmt(db,
      "SELECT * FROM requests WHERE conversation_id = ? AND state = 'queued' ORDER BY queue_seq ASC",
    ).all(conversationId) as RequestRow[];
    const candidate = queued.find(row => !visited.has(row.id));
    if (!candidate) return null;
    visited.add(candidate.id);
    const verdict = resolveQueuedContinuationForClaim(db, now, candidate.id);
    if (verdict === "cancelled") continue;
    if (verdict === "defer") {
      // 仍有未执行完的待观察普通用户请求：若队里还有其他待执行请求，将接续顺延至队尾先跑用户请求，彻底避免死锁。
      if (queued.some(row => row.id !== candidate.id && !visited.has(row.id))) {
        const tailSeq = nextQueueSeq(db, conversationId);
        stmt(db, "UPDATE requests SET queue_seq = ?, updated_at = ? WHERE id = ? AND state = 'queued'")
          .run(tailSeq, now, candidate.id);
        continue;
      }
      return null;
    }
    next = candidate;
    break;
  }
  const epoch = bumpEpoch(db, conversationId);
  stmt(db, "UPDATE requests SET state = 'running', execution_epoch = ?, updated_at = ? WHERE id = ? AND state = 'queued'")
    .run(epoch, now, next.id);
  stmt(db, "UPDATE messages SET state = 'running', revision = revision + 1, updated_at = ? WHERE id = ?").run(now, next.message_id);
  insertEvent(db, now, {
    conversationId, ownerId: next.owner_id, kind: "message.changed", entityId: next.message_id,
    entityVersion: messageRevision(db, next.message_id),
  });
  return { row: { ...next, state: "running", execution_epoch: epoch }, epoch };
}

function messageRevision(db: AgentDatabase, messageId: string): number {
  const row = stmt(db, "SELECT revision FROM messages WHERE id = ?").get(messageId) as { revision: number };
  return row.revision;
}

export function bumpEpoch(db: AgentDatabase, conversationId: string): number {
  stmt(db, "UPDATE conversations SET epoch = epoch + 1 WHERE id = ?").run(conversationId);
  return (stmt(db, "SELECT epoch FROM conversations WHERE id = ?").get(conversationId) as { epoch: number }).epoch;
}

export function getRequestRow(db: AgentDatabase, ownerId: string, requestId: string): RequestRow | undefined {
  return stmt(db, "SELECT * FROM requests WHERE id = ? AND owner_id = ?").get(requestId, ownerId) as RequestRow | undefined;
}

export function runningRequest(db: AgentDatabase, conversationId: string): RequestRow | undefined {
  return stmt(db, "SELECT * FROM requests WHERE conversation_id = ? AND state = 'running' ORDER BY queue_seq DESC LIMIT 1")
    .get(conversationId) as RequestRow | undefined;
}

export function activeRequestId(db: AgentDatabase, conversationId: string): string | null {
  return runningRequest(db, conversationId)?.id ?? null;
}

export function markStopRequested(db: AgentDatabase, now: string, requestId: string): void {
  stmt(db, "UPDATE requests SET stop_requested = 1, updated_at = ? WHERE id = ?").run(now, requestId);
  handleRequestStopForContinuations(db, now, requestId);
}

export function stopQueuedRequest(
  db: AgentDatabase,
  now: string,
  request: RequestRow,
  recheckContinuations = true,
): boolean {
  stmt(db, "UPDATE requests SET state = 'stopped', updated_at = ? WHERE id = ?").run(now, request.id);
  stmt(db, "UPDATE messages SET state = 'stopped', revision = revision + 1, updated_at = ? WHERE id = ?").run(now, request.message_id);
  handleRequestStopForContinuations(db, now, request.id);
  insertEvent(db, now, {
    conversationId: request.conversation_id, ownerId: request.owner_id, kind: "message.changed",
    entityId: request.message_id, entityVersion: messageRevision(db, request.message_id),
  });
  return recheckContinuations
    ? recheckContinuationsAfterRequestTerminal(db, now, request.conversation_id, request.owner_id, request.id)
    : false;
}

export function interruptedRunningRequests(db: AgentDatabase): RequestRow[] {
  return stmt(db, "SELECT * FROM requests WHERE state = 'running' ORDER BY queue_seq ASC").all() as RequestRow[];
}

export function markRequestTerminal(
  db: AgentDatabase,
  now: string,
  request: RequestRow,
  state: "completed" | "stopped" | "failed",
  completionReason?: RequestExecution["completionReason"],
): void {
  stmt(db, "UPDATE requests SET state = ?, updated_at = ? WHERE id = ?").run(state, now, request.id);
  stmt(db, "UPDATE messages SET execution_json = json_patch(execution_json, ?) WHERE id = ? AND execution_json IS NOT NULL")
    .run(canonicalJson({ endedAt: now, completionReason: completionReason ?? null }), request.message_id);
}

// 活动流不推进业务游标；同一份受控摘要随原始用户消息持久化，终态由正常消息事件发布。
// SQL 同时核对执行代次，失去请求所有权的迟到工具回调不能覆盖新记录。
export function recordRequestProgress(db: AgentDatabase, requestId: string, epoch: number, progress: RequestProgress): void {
  stmt(db, `UPDATE messages SET execution_json = json_object(
      'startedAt', COALESCE(json_extract(execution_json, '$.startedAt'), ?),
      'endedAt', NULL, 'progress', json(?))
    WHERE id = (SELECT message_id FROM requests WHERE id = ? AND state = 'running' AND execution_epoch = ?)
      AND role = 'user'`)
    .run(progress.updatedAt, canonicalJson(progress), requestId, epoch);
}

// —— 消息 ——

export function insertMessage(
  db: AgentDatabase,
  now: string,
  input: {
    id: string; conversationId: string; ownerId: string; requestId: string | null;
    role: MessageRow["role"]; kind: MessageRow["kind"]; state: MessageRow["state"];
    text: string; target: Target | null; references: MessageReferences; createdSeq: number;
    feedback?: Message["feedback"];
    librarySelections?: Message["librarySelections"];
    uploads?: Message["uploads"];
    reviewContext?: Message["reviewContext"];
    reviewConfirmation?: ReviewConfirmation;
    mediaOutboundPolicy?: MediaOutboundPolicy;
  },
): void {
  const targetJson = input.target ? JSON.stringify(input.target) : null;
  const feedbackJson = input.feedback ? JSON.stringify(input.feedback) : null;
  const reviewContextJson = input.reviewContext ? JSON.stringify(input.reviewContext) : null;
  const reviewConfirmationJson = input.reviewConfirmation ? JSON.stringify(input.reviewConfirmation) : null;
  // 若为挂载到既有请求上的用户消息（如运行中 steer）且携带 mediaOutboundPolicy，先执行单向收紧校验（禁放宽）。
  if (input.role === "user" && input.requestId && input.mediaOutboundPolicy !== undefined) {
    const existingReq = stmt(
      db,
      "SELECT 1 FROM requests WHERE id = ? AND owner_id = ? AND conversation_id = ?",
    ).get(input.requestId, input.ownerId, input.conversationId);
    if (existingReq) {
      applySteerMediaOutboundPolicy(db, now, {
        ownerId: input.ownerId,
        conversationId: input.conversationId,
        requestId: input.requestId,
        mediaOutboundPolicy: input.mediaOutboundPolicy,
      });
    }
  }
  // 写入极简 v1 兼容静态壳（零自然语言正则猜测、零额外 SQL），保旧库回退读取永不损坏。
  const instructionFacts: InstructionFacts | null = input.role === "user"
    ? buildInstructionFacts(input.text)
    : null;
  const instructionFactsJson = instructionFacts ? JSON.stringify(instructionFacts) : null;
  stmt(db,
    `INSERT INTO messages(id, conversation_id, owner_id, request_id, role, kind, state, revision, text, target_json,
      references_json, feedback_json, library_selections_json, review_context_json, review_confirmation_json, uploads_json, instruction_facts_json, created_seq, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(input.id, input.conversationId, input.ownerId, input.requestId, input.role, input.kind, input.state,
    input.text, targetJson, JSON.stringify(input.references),
    feedbackJson,
    input.librarySelections ? JSON.stringify(input.librarySelections) : null,
    reviewContextJson,
    reviewConfirmationJson,
    input.uploads ? JSON.stringify(input.uploads) : null,
    instructionFactsJson,
    input.createdSeq, now, now);
  insertEvent(db, now, {
    conversationId: input.conversationId, ownerId: input.ownerId, kind: "message.changed",
    entityId: input.id, entityVersion: 1,
  });
  if (input.role === "user") {
    handleUserMessageForContinuations(db, now, {
      ownerId: input.ownerId,
      conversationId: input.conversationId,
      kind: input.kind,
      instructionFacts,
      target: input.target,
      references: { proposalIds: input.references.proposalIds, runIds: input.references.runIds },
      requestId: input.requestId,
      state: input.state,
      feedback: input.feedback && "workId" in input.feedback ? { workId: (input.feedback as { workId?: string | null }).workId ?? null } : null,
      uploads: input.uploads ?? null,
      librarySelections: input.librarySelections ?? null,
      reviewContext: input.reviewContext ?? null,
      reviewConfirmation: input.reviewConfirmation ?? null,
    });
  }
}

export function getMessageRow(db: AgentDatabase, ownerId: string, messageId: string): MessageRow | undefined {
  return stmt(db, "SELECT * FROM messages WHERE id = ? AND owner_id = ?").get(messageId, ownerId) as MessageRow | undefined;
}

export function listMessageRows(db: AgentDatabase, conversationId: string, limit: number, beforeSeq?: number): MessageRow[] {
  const sql = beforeSeq === undefined
    ? "SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_seq DESC LIMIT ?"
    : "SELECT * FROM messages WHERE conversation_id = ? AND created_seq < ? ORDER BY created_seq DESC LIMIT ?";
  return (beforeSeq === undefined
    ? stmt(db, sql).all(conversationId, limit)
    : stmt(db, sql).all(conversationId, beforeSeq, limit)) as MessageRow[];
}

// 定位窗口：锚点消息及其之前最近的消息（含锚点本身），页大小由调用方约束。
export function listMessageRowsThrough(db: AgentDatabase, conversationId: string, anchorSeq: number, limit: number): MessageRow[] {
  return stmt(db, "SELECT * FROM messages WHERE conversation_id = ? AND created_seq <= ? ORDER BY created_seq DESC LIMIT ?")
    .all(conversationId, anchorSeq, limit) as MessageRow[];
}

export function maxMessageSeq(db: AgentDatabase, conversationId: string): number {
  const row = stmt(db, "SELECT COALESCE(MAX(created_seq), 0) AS seq FROM messages WHERE conversation_id = ?").get(conversationId) as { seq: number };
  return row.seq;
}

export function finalizeRequestMessages(
  db: AgentDatabase,
  now: string,
  request: RequestRow,
  state: "completed" | "stopped" | "failed",
): void {
  stmt(db, "UPDATE messages SET state = ?, revision = revision + 1, updated_at = ? WHERE request_id = ? AND state IN ('queued','running')")
    .run(state, now, request.id);
  for (const row of stmt(db, "SELECT id, revision FROM messages WHERE request_id = ?").all(request.id) as { id: string; revision: number }[]) {
    insertEvent(db, now, {
      conversationId: request.conversation_id, ownerId: request.owner_id, kind: "message.changed",
      entityId: row.id, entityVersion: row.revision,
    });
  }
}

export function requestReceipt(row: RequestRow, replayed: boolean, runId: string | null = null): RequestReceipt {
  return {
    receiptId: `rcp-${row.id.slice(row.id.indexOf("-") + 1)}`,
    requestId: row.id,
    messageId: row.message_id,
    state: row.state,
    replayed,
    runId,
    ...(isMediaOutboundPolicy(row.media_outbound_policy) ? { mediaOutboundPolicy: row.media_outbound_policy } : {}),
  };
}

export function afterCommit(hub: EventHub, conversationIds: Iterable<string>): void {
  for (const conversationId of conversationIds) hub.notifyCommitted(conversationId);
}

// —— 命令回执：唯一键 (owner, operation, target, commandId)，正文为规范化摘要 ——

export const SUPERSEDED_COMMAND_DIGEST = "superseded";

export type ReplayOutcome<T> = { kind: "replay"; receipt: T } | { kind: "new" };

export type CommandReceiptLookup<T> =
  | { kind: "none" }
  | { kind: "superseded"; supersededByCommandId: string | null; supersededByRequestId: string | null }
  | { kind: "accepted"; bodyDigest: string; receipt: T };

export function lookupCommandReceipt<T>(
  db: AgentDatabase,
  key: { ownerId: string; operation: string; targetId: string; commandId: string },
): CommandReceiptLookup<T> {
  const row = stmt(db,
    "SELECT body_digest, receipt_json FROM command_receipts WHERE owner_id = ? AND operation = ? AND target_id = ? AND command_id = ?",
  ).get(key.ownerId, key.operation, key.targetId, key.commandId) as { body_digest: string; receipt_json: string } | undefined;
  if (!row) return { kind: "none" };
  if (row.body_digest === SUPERSEDED_COMMAND_DIGEST) {
    const meta = JSON.parse(row.receipt_json) as { supersededByCommandId?: string; supersededByRequestId?: string };
    return {
      kind: "superseded",
      supersededByCommandId: meta.supersededByCommandId ?? null,
      supersededByRequestId: meta.supersededByRequestId ?? null,
    };
  }
  return { kind: "accepted", bodyDigest: row.body_digest, receipt: JSON.parse(row.receipt_json) as T };
}

// 在事务内调用：相同键相同正文回放原回执；不同正文返回幂等冲突；已被新版取代则拒绝迟到命令。
export function checkCommandReceipt<T>(
  db: AgentDatabase,
  key: { ownerId: string; operation: string; targetId: string; commandId: string },
  body: unknown,
): ReplayOutcome<T> {
  const found = lookupCommandReceipt<T>(db, key);
  if (found.kind === "none") return { kind: "new" };
  if (found.kind === "superseded") {
    throw new AgentError("STALE_REVISION", "上次继续命令已被新版请求取代，未重复执行。", { retryAction: "reload" });
  }
  if (found.bodyDigest !== digestOf(body)) {
    throw new AgentError("IDEMPOTENCY_CONFLICT", "同一命令 ID 已绑定不同请求内容。");
  }
  return { kind: "replay", receipt: found.receipt };
}

export function storeCommandReceipt(
  db: AgentDatabase,
  now: string,
  key: { ownerId: string; operation: string; targetId: string; commandId: string },
  body: unknown,
  receipt: unknown,
): void {
  stmt(db,
    `INSERT INTO command_receipts(owner_id, operation, target_id, command_id, body_digest, receipt_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(key.ownerId, key.operation, key.targetId, key.commandId, digestOf(body), canonicalJson(receipt), now);
}

// 在同一事务内标记旧的未受理继续命令已被新版取代，防止旧 POST 迟到后被再次受理。
export function storeSupersededCommand(
  db: AgentDatabase,
  now: string,
  key: { ownerId: string; operation: string; targetId: string; commandId: string },
  meta: { supersededByCommandId: string; supersededByRequestId: string },
): void {
  stmt(db,
    `INSERT OR IGNORE INTO command_receipts(owner_id, operation, target_id, command_id, body_digest, receipt_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(key.ownerId, key.operation, key.targetId, key.commandId, SUPERSEDED_COMMAND_DIGEST, canonicalJson({ superseded: true, ...meta }), now);
}

// 与交付/提案回执共用事务：即使 Pi 尚未收到 toolResult，网页也能找到正式成果。
export function saveAssistantMessage(
  db: AgentDatabase, now: string, request: RequestRow, text: string, state: MessageRow["state"],
  deliveryDecision = false,
): void {
  // 选版事务已发布唯一结论。不用工具前言或默认文案再创建一条相反回复。
  if (deliveryDecision && request.delivery_closed) return;
  const id = `msg-${request.id.slice(4)}`;
  const prior = getMessageRow(db, request.owner_id, id);
  const artifacts = stmt(db, `SELECT artifact_id AS artifactId, id AS revisionId FROM artifact_revisions
    WHERE request_id = ? AND origin_kind IN ('delivered','production_output') ORDER BY rowid`).all(request.id) as MessageReferences["artifacts"];
  const proposals = stmt(db, "SELECT DISTINCT proposal_id FROM tool_invocations WHERE request_id = ? AND proposal_id IS NOT NULL").all(request.id) as { proposal_id: string }[];
  const batches = stmt(db, "SELECT id FROM material_search_batches WHERE request_id = ? ORDER BY created_at ASC, rowid ASC").all(request.id) as { id: string }[];
  const references = {
    artifacts, proposalIds: proposals.map(row => row.proposal_id), runIds: [],
    materialBatchIds: batches.map(row => row.id),
  };
  if (!text && !prior && artifacts.length === 0 && proposals.length === 0 && batches.length === 0) return;
  const body = text || prior?.text || "已保存本次成果。";
  // 批次与展示它的助手消息同事务关联，读取方不按最近时间猜。
  stmt(db, "UPDATE material_search_batches SET message_id = ? WHERE request_id = ?").run(id, request.id);
  if (prior) {
    stmt(db, "UPDATE messages SET text=?, state=?, references_json=?, revision=revision+1, updated_at=? WHERE id=?")
      .run(body, state, JSON.stringify(references), now, id);
    insertEvent(db, now, { conversationId: request.conversation_id, ownerId: request.owner_id, kind: "message.changed", entityId: id, entityVersion: prior.revision + 1 });
  } else {
    insertMessage(db, now, { id, conversationId: request.conversation_id, ownerId: request.owner_id, requestId: request.id,
      role: "assistant", kind: "chat", state, text: body, target: request.target_json ? JSON.parse(request.target_json) as Target : null,
      references, createdSeq: nextSeq(db, "messages", request.conversation_id) });
  }
}
