import type { RequestContext } from "../../../shared/agent/ports.js";
import { getMessageRow, type MessageRow, type RequestRow } from "../conversation-store.js";
import { stmt, type AgentDatabase } from "../db.js";
import type { ContinuationRow } from "./continuation.js";

// 选镜与字幕共用的无循环权威回合用户消息与作品边界检查模块：
// - 统一核验 target / feedback / review_context / review_confirmation、产物归属、旧 run 归属与 segment.runId；
// - 统一按真实请求历史收集已消费用户消息与未消费后续消息，排队未消费插话（state='queued'）绝不能授权；
// - 任何元数据损坏、跨作品冲突、停手请求或非本请求来源均 fail-closed；授权续剪仍按 director_continuations 原源消息。

export type WorkBindingCheck =
  | { status: "none" }
  | { status: "bound"; workId: string }
  | { status: "corrupt_or_conflict" };

function verifyRunTargetWorkId(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  runId: string,
): WorkBindingCheck {
  const runRow = stmt(db, `
    SELECT work_id
    FROM production_runs
    WHERE id = ? AND owner_id = ? AND conversation_id = ?
    LIMIT 1
  `).get(runId, scope.ownerId, scope.conversationId) as { work_id: string | null } | undefined;
  if (!runRow) return { status: "corrupt_or_conflict" };
  return runRow.work_id ? { status: "bound", workId: runRow.work_id } : { status: "none" };
}

export function verifyArtifactTargetWorkId(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  artifactId: string,
  revisionId: string | null,
): WorkBindingCheck {
  const art = stmt(db, `
    SELECT id, work_id, head_revision_id
    FROM artifacts
    WHERE id = ? AND owner_id = ? AND conversation_id = ?
    LIMIT 1
  `).get(artifactId, scope.ownerId, scope.conversationId) as {
    id: string;
    work_id: string | null;
    head_revision_id: string | null;
  } | undefined;
  if (!art) return { status: "corrupt_or_conflict" };

  let runId: string | null = null;
  if (revisionId !== null) {
    const rev = stmt(db, `
      SELECT id, run_id
      FROM artifact_revisions
      WHERE id = ? AND artifact_id = ?
      LIMIT 1
    `).get(revisionId, art.id) as { id: string; run_id: string | null } | undefined;
    if (!rev) return { status: "corrupt_or_conflict" };
    runId = rev.run_id;
  } else if (art.head_revision_id) {
    const rev = stmt(db, `
      SELECT run_id
      FROM artifact_revisions
      WHERE id = ? AND artifact_id = ?
      LIMIT 1
    `).get(art.head_revision_id, art.id) as { run_id: string | null } | undefined;
    runId = rev?.run_id ?? null;
  }

  if (art.work_id) return { status: "bound", workId: art.work_id };
  if (runId) {
    return verifyRunTargetWorkId(db, scope, runId);
  }
  return { status: "none" };
}

function inspectContentSourceWorkBinding(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  rawSource: unknown,
): WorkBindingCheck {
  if (rawSource === null || rawSource === undefined) return { status: "none" };
  if (typeof rawSource !== "object" || Array.isArray(rawSource)) return { status: "corrupt_or_conflict" };
  const source = rawSource as { kind?: unknown; artifactId?: unknown; revisionId?: unknown };
  if (source.kind !== undefined && source.kind !== "artifact_revision") return { status: "none" };
  if (source.kind === undefined && source.artifactId === undefined && source.revisionId === undefined) return { status: "none" };
  if (typeof source.artifactId !== "string" || !source.artifactId) return { status: "corrupt_or_conflict" };
  if (source.revisionId !== undefined && source.revisionId !== null && typeof source.revisionId !== "string") {
    return { status: "corrupt_or_conflict" };
  }
  const revId = typeof source.revisionId === "string" && source.revisionId.length > 0 ? source.revisionId : null;
  return verifyArtifactTargetWorkId(db, scope, source.artifactId, revId);
}

export function inspectTargetObjectWorkBinding(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  obj: unknown,
  options?: { requireWorkId?: boolean },
): WorkBindingCheck {
  if (obj === null || obj === undefined) {
    return options?.requireWorkId ? { status: "corrupt_or_conflict" } : { status: "none" };
  }
  if (typeof obj !== "object" || Array.isArray(obj)) return { status: "corrupt_or_conflict" };
  const record = obj as {
    workId?: unknown;
    artifactId?: unknown;
    revisionId?: unknown;
    segment?: unknown;
    contentSource?: unknown;
    source?: unknown;
  };

  if (record.workId !== undefined && record.workId !== null && typeof record.workId !== "string") {
    return { status: "corrupt_or_conflict" };
  }
  if (record.artifactId !== undefined && record.artifactId !== null && typeof record.artifactId !== "string") {
    return { status: "corrupt_or_conflict" };
  }
  if (record.revisionId !== undefined && record.revisionId !== null && typeof record.revisionId !== "string") {
    return { status: "corrupt_or_conflict" };
  }

  const explicitWorkId = typeof record.workId === "string" && record.workId.length > 0 ? record.workId : null;
  if (options?.requireWorkId && !explicitWorkId) return { status: "corrupt_or_conflict" };

  const artifactId = typeof record.artifactId === "string" && record.artifactId.length > 0 ? record.artifactId : null;
  const revisionId = typeof record.revisionId === "string" && record.revisionId.length > 0 ? record.revisionId : null;
  if (revisionId && !artifactId) return { status: "corrupt_or_conflict" };

  const resolvedWorkIds: string[] = [];
  if (explicitWorkId) resolvedWorkIds.push(explicitWorkId);

  if (artifactId) {
    const artCheck = verifyArtifactTargetWorkId(db, scope, artifactId, revisionId);
    if (artCheck.status === "corrupt_or_conflict") return artCheck;
    if (artCheck.status === "bound") resolvedWorkIds.push(artCheck.workId);
  }

  if (record.segment !== undefined && record.segment !== null) {
    if (typeof record.segment !== "object" || Array.isArray(record.segment)) {
      return { status: "corrupt_or_conflict" };
    }
    const segRunId = (record.segment as { runId?: unknown }).runId;
    if (segRunId !== undefined && segRunId !== null && typeof segRunId !== "string") {
      return { status: "corrupt_or_conflict" };
    }
    if (typeof segRunId === "string" && segRunId.length > 0) {
      const segCheck = verifyRunTargetWorkId(db, scope, segRunId);
      if (segCheck.status === "corrupt_or_conflict") return segCheck;
      if (segCheck.status === "bound") resolvedWorkIds.push(segCheck.workId);
    }
  }

  for (const rawSource of [record.contentSource, record.source]) {
    const srcCheck = inspectContentSourceWorkBinding(db, scope, rawSource);
    if (srcCheck.status === "corrupt_or_conflict") return srcCheck;
    if (srcCheck.status === "bound") resolvedWorkIds.push(srcCheck.workId);
  }

  if (resolvedWorkIds.length === 0) return { status: "none" };
  const first = resolvedWorkIds[0]!;
  if (resolvedWorkIds.some((id) => id !== first)) return { status: "corrupt_or_conflict" };
  return { status: "bound", workId: first };
}

export function inspectStoredWorkBindingJson(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  rawJson: string | null | undefined,
  options?: { requireWorkId?: boolean },
): WorkBindingCheck {
  if (rawJson === null || rawJson === undefined || rawJson === "") return { status: "none" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { status: "corrupt_or_conflict" };
  }
  return inspectTargetObjectWorkBinding(db, scope, parsed, options);
}

function inspectReviewConfirmationWorkBindingJson(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  rawJson: string | null | undefined,
): WorkBindingCheck {
  if (rawJson === null || rawJson === undefined || rawJson === "") return { status: "none" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { status: "corrupt_or_conflict" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "corrupt_or_conflict" };
  }
  const kind = (parsed as { kind?: unknown }).kind;
  if (kind === "standalone_artifact") {
    const rec = parsed as { artifactId?: unknown; revisionId?: unknown };
    if (typeof rec.artifactId !== "string" || !rec.artifactId || typeof rec.revisionId !== "string" || !rec.revisionId) {
      return { status: "corrupt_or_conflict" };
    }
    return inspectTargetObjectWorkBinding(db, scope, parsed);
  }
  return inspectTargetObjectWorkBinding(db, scope, parsed, { requireWorkId: true });
}

export function inspectMessageWorkBindings(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  msg:
    | Pick<
        MessageRow,
        "target_json" | "feedback_json" | "review_context_json" | "review_confirmation_json"
      >
    | undefined,
): WorkBindingCheck[] {
  if (!msg) return [];
  return [
    inspectStoredWorkBindingJson(db, scope, msg.target_json),
    inspectStoredWorkBindingJson(db, scope, msg.feedback_json),
    inspectStoredWorkBindingJson(db, scope, msg.review_context_json, { requireWorkId: true }),
    inspectReviewConfirmationWorkBindingJson(db, scope, msg.review_confirmation_json),
  ];
}

export function mergeWorkBindingChecks(checks: readonly WorkBindingCheck[]): WorkBindingCheck {
  let boundWorkId: string | null = null;
  for (const check of checks) {
    if (check.status === "corrupt_or_conflict") return check;
    if (check.status === "bound") {
      if (boundWorkId !== null && boundWorkId !== check.workId) {
        return { status: "corrupt_or_conflict" };
      }
      boundWorkId = check.workId;
    }
  }
  return boundWorkId !== null ? { status: "bound", workId: boundWorkId } : { status: "none" };
}

export function hasCorruptOrConflictingWorkBinding(
  workId: string,
  checks: readonly WorkBindingCheck[],
): boolean {
  const merged = mergeWorkBindingChecks(checks);
  return merged.status === "corrupt_or_conflict" || (merged.status === "bound" && merged.workId !== workId);
}

export type AuthoritativeTurnRequestSummary = Pick<
  RequestRow,
  "id" | "owner_id" | "conversation_id" | "message_id" | "text" | "target_json" | "state" | "stop_requested" | "delivery_closed"
>;

export interface AuthoritativeTurnMessagesOptions {
  requestId?: string;
  actionSourceMessageId?: string;
  target?: RequestContext["target"];
  activeContinuation?: ContinuationRow | null;
  /** 无显式 requestId 时是否回退查找当前会话最新运行中的请求。 */
  fallbackToRunningRequest?: boolean;
}

export interface AuthoritativeTurnMessagesResult {
  ok: boolean;
  isContinuation: boolean;
  request: AuthoritativeTurnRequestSummary | null;
  messages: MessageRow[];
  newerUnconsumed: MessageRow[];
}

const FAIL_CLOSED_RESULT: AuthoritativeTurnMessagesResult = {
  ok: false,
  isContinuation: false,
  request: null,
  messages: [],
  newerUnconsumed: [],
};

function collectConsumedTurnMessagesAndBindings(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  req: Pick<RequestRow, "id" | "owner_id" | "conversation_id" | "message_id" | "target_json">,
  actionSourceMessageId: string | undefined,
  options: { allowMissingInitialRow: boolean },
): {
  ok: boolean;
  missingInitialRow: boolean;
  bindingChecks: WorkBindingCheck[];
  consumedMsgs: MessageRow[];
  seenMsgIds: Set<string>;
} {
  const actionMsg = actionSourceMessageId
    ? getMessageRow(db, scope.ownerId, actionSourceMessageId)
    : undefined;
  let scopedActionMsg: MessageRow | undefined;
  if (actionSourceMessageId) {
    if (actionMsg) {
      if (
        actionMsg.conversation_id !== scope.conversationId
        || actionMsg.role !== "user"
        || actionMsg.request_id !== req.id
        || actionMsg.state === "queued"
      ) {
        return { ok: false, missingInitialRow: false, bindingChecks: [], consumedMsgs: [], seenMsgIds: new Set() };
      }
      scopedActionMsg = actionMsg;
    } else if (!options.allowMissingInitialRow || actionSourceMessageId !== req.message_id) {
      return { ok: false, missingInitialRow: false, bindingChecks: [], consumedMsgs: [], seenMsgIds: new Set() };
    }
  }

  const initMsg = getMessageRow(db, scope.ownerId, req.message_id);
  const missingInitialRow = initMsg === undefined;
  const initInScope =
    initMsg
    && initMsg.conversation_id === scope.conversationId
    && initMsg.role === "user"
    && initMsg.request_id === req.id
      ? initMsg
      : undefined;
  const scopedInitMsg = initInScope && initInScope.state !== "queued" ? initInScope : undefined;

  const bindingChecks: WorkBindingCheck[] = [
    inspectStoredWorkBindingJson(db, scope, req.target_json),
    ...inspectMessageWorkBindings(db, scope, scopedActionMsg),
    ...inspectMessageWorkBindings(db, scope, initInScope),
  ];

  const consumedMsgs: MessageRow[] = [];
  const seenMsgIds = new Set<string>();
  if (scopedInitMsg) {
    seenMsgIds.add(scopedInitMsg.id);
    consumedMsgs.push(scopedInitMsg);
  }
  if (scopedActionMsg && scopedActionMsg.id !== req.message_id) {
    const steerRows = stmt(db, `
      SELECT *
      FROM messages
      WHERE request_id = ? AND owner_id = ? AND conversation_id = ? AND role = 'user'
        AND id <> ? AND created_seq <= ? AND state <> 'queued'
      ORDER BY created_seq ASC, rowid ASC
    `).all(
      req.id,
      scope.ownerId,
      scope.conversationId,
      req.message_id,
      scopedActionMsg.created_seq,
    ) as MessageRow[];
    for (const row of steerRows) {
      if (seenMsgIds.has(row.id)) continue;
      seenMsgIds.add(row.id);
      consumedMsgs.push(row);
      bindingChecks.push(...inspectMessageWorkBindings(db, scope, row));
    }
  } else if (!actionSourceMessageId) {
    const extraRows = stmt(db, `
      SELECT *
      FROM messages
      WHERE request_id = ? AND owner_id = ? AND conversation_id = ? AND role = 'user'
        AND state <> 'queued'
      ORDER BY created_seq ASC, rowid ASC
    `).all(req.id, scope.ownerId, scope.conversationId) as MessageRow[];
    for (const row of extraRows) {
      if (seenMsgIds.has(row.id)) continue;
      seenMsgIds.add(row.id);
      consumedMsgs.push(row);
      bindingChecks.push(...inspectMessageWorkBindings(db, scope, row));
    }
  }

  return { ok: true, missingInitialRow, bindingChecks, consumedMsgs, seenMsgIds };
}

function queryNewerUnconsumedTurnMessages(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  requestId: string,
  consumedMsgs: readonly MessageRow[],
  seenMsgIds: ReadonlySet<string>,
): MessageRow[] {
  const lastConsumedSeq = consumedMsgs.reduce((max, row) => Math.max(max, row.created_seq), 0);
  return (stmt(db, `
    SELECT *
    FROM messages
    WHERE request_id = ? AND owner_id = ? AND conversation_id = ? AND role = 'user'
      AND (created_seq > ? OR state = 'queued')
    ORDER BY created_seq ASC, rowid ASC
  `).all(requestId, scope.ownerId, scope.conversationId, lastConsumedSeq) as MessageRow[])
    .filter((row) => !seenMsgIds.has(row.id));
}

export interface RequestTurnUserMessagesResult {
  ok: boolean;
  /** 仅当 requests.message_id 在 messages 表中缺失行时为 true（兼容合法旧请求）；若该行存在但为 queued/非 user/异请求则绝不为 true。 */
  missingInitialRow: boolean;
  consumed: MessageRow[];
  newerUnconsumed: MessageRow[];
}

/**
 * 统一收集单个请求的已消费用户消息（严格排除 state='queued'）与未消费/排队后续消息，
 * 供普通渲染与续剪切点回溯共用，避免各处重复拼 SQL 漂移。
 */
export function collectRequestTurnUserMessages(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  req: Pick<RequestRow, "id" | "owner_id" | "conversation_id" | "message_id" | "target_json">,
  actionSourceMessageId?: string,
  options: { allowMissingInitialRow?: boolean } = {},
): RequestTurnUserMessagesResult {
  if (req.owner_id !== scope.ownerId || req.conversation_id !== scope.conversationId) {
    return { ok: false, missingInitialRow: false, consumed: [], newerUnconsumed: [] };
  }
  const collected = collectConsumedTurnMessagesAndBindings(
    db,
    scope,
    req,
    actionSourceMessageId,
    { allowMissingInitialRow: options.allowMissingInitialRow ?? false },
  );
  if (!collected.ok) {
    // 来源消息不合法（如指向 queued 或跨请求）时零已消费授权，仍返回本请求用户消息作只收窄集合。
    const allUserRows = stmt(db, `
      SELECT *
      FROM messages
      WHERE request_id = ? AND owner_id = ? AND conversation_id = ? AND role = 'user'
      ORDER BY created_seq ASC, rowid ASC
    `).all(req.id, scope.ownerId, scope.conversationId) as MessageRow[];
    return { ok: false, missingInitialRow: false, consumed: [], newerUnconsumed: allUserRows };
  }
  return {
    ok: true,
    missingInitialRow: collected.missingInitialRow,
    consumed: collected.consumedMsgs,
    newerUnconsumed: queryNewerUnconsumedTurnMessages(
      db,
      scope,
      req.id,
      collected.consumedMsgs,
      collected.seenMsgIds,
    ),
  };
}

export type ContinuationCutConstraintTextsResult =
  | { status: "ok"; texts: string[] }
  | { status: "invalid_source" }
  | { status: "corrupt" };

/**
 * 仅用于续剪与交付前 QC 继承同轮前序切点/禁自动调窗限制：
 * - 严格基于真实源请求（source_request_id）与源委托消息序号截止点，收集同用户/同会话/同请求、非 queued、role='user'、非异作的已消费文本；
 * - 返回文本仅喂给 aggregateExplicitCutConstraints，绝不用于扩大付费、外发、换音、口型、隐私或委托授权。
 */
export function resolveContinuationCutConstraintTexts(
  db: AgentDatabase,
  cont: Pick<ContinuationRow, "owner_id" | "conversation_id" | "work_id" | "source_message_id">
    & Partial<Pick<ContinuationRow, "source_request_id" | "source_message_seq">>,
): ContinuationCutConstraintTextsResult {
  const scope = { ownerId: cont.owner_id, conversationId: cont.conversation_id };
  const source = getMessageRow(db, cont.owner_id, cont.source_message_id);
  if (
    !source
    || source.owner_id !== cont.owner_id
    || source.conversation_id !== cont.conversation_id
    || source.role !== "user"
    || source.state === "queued"
  ) {
    return { status: "invalid_source" };
  }
  const sourceBinding = mergeWorkBindingChecks(inspectMessageWorkBindings(db, scope, source));
  if (sourceBinding.status === "corrupt_or_conflict") return { status: "corrupt" };
  if (sourceBinding.status === "bound" && sourceBinding.workId !== cont.work_id) {
    return { status: "corrupt" };
  }

  // 区分合法旧单（未提供 source_request_id 且源消息无 request_id，或 source.request_id 为 NULL 但可沿 requests.id 严格反查回本条源消息）与真实矛盾。
  const explicitRequestId = typeof cont.source_request_id === "string" && cont.source_request_id.length > 0
    ? cont.source_request_id
    : null;
  const legacyNullSourceRequest = explicitRequestId !== null && source.request_id === null;
  if (explicitRequestId !== null && source.request_id !== null && source.request_id !== explicitRequestId) {
    return { status: "corrupt" };
  }
  const effectiveRequestId = explicitRequestId ?? source.request_id ?? null;
  if (!effectiveRequestId) {
    return { status: "ok", texts: [source.text] };
  }
  const sourceReq = stmt(db, `
    SELECT id, owner_id, conversation_id, message_id, text, target_json, state, stop_requested, delivery_closed
    FROM requests
    WHERE id = ?
    LIMIT 1
  `).get(effectiveRequestId) as AuthoritativeTurnRequestSummary | undefined;
  if (!sourceReq) {
    return legacyNullSourceRequest ? { status: "corrupt" } : { status: "ok", texts: [source.text] };
  }
  if (sourceReq.owner_id !== scope.ownerId || sourceReq.conversation_id !== scope.conversationId) {
    return { status: "corrupt" };
  }
  const reqTargetBinding = inspectStoredWorkBindingJson(db, scope, sourceReq.target_json);
  if (reqTargetBinding.status === "corrupt_or_conflict") return { status: "corrupt" };
  if (reqTargetBinding.status === "bound" && reqTargetBinding.workId !== cont.work_id) {
    return { status: "corrupt" };
  }
  if (legacyNullSourceRequest) {
    if (sourceReq.message_id !== source.id) {
      return { status: "corrupt" };
    }
    return { status: "ok", texts: [source.text] };
  }

  const collected = collectRequestTurnUserMessages(db, scope, sourceReq, source.id, { allowMissingInitialRow: true });
  if (!collected.ok) return { status: "corrupt" };

  const cutoffSeq =
    typeof cont.source_message_seq === "number" && Number.isFinite(cont.source_message_seq)
      ? Math.min(source.created_seq, cont.source_message_seq)
      : source.created_seq;

  const texts: string[] = [];
  if (collected.missingInitialRow && source.id !== sourceReq.message_id && sourceReq.text.trim().length > 0) {
    texts.push(sourceReq.text);
  }
  let sawSource = false;
  for (const row of collected.consumed) {
    if (row.id === source.id) {
      sawSource = true;
      texts.push(row.text);
      continue;
    }
    if (row.created_seq > cutoffSeq) continue;
    const binding = mergeWorkBindingChecks(inspectMessageWorkBindings(db, scope, row));
    if (binding.status === "corrupt_or_conflict") return { status: "corrupt" };
    if (binding.status === "bound" && binding.workId !== cont.work_id) continue;
    texts.push(row.text);
  }
  if (!sawSource) texts.push(source.text);
  return { status: "ok", texts };
}

/**
 * 汇总本回合（context.target、activatedWorkId、请求 target、首条与全部已消费 steer 的 target/feedback/review）的唯一权威绑定作品：
 * - 任一记录损坏、指向缺失产物/运行、或跨消息/跨字段指向不同作品，均返回 corrupt_or_conflict（fail-closed）；
 * - 首条/请求绑甲而后续已消费无 target steer 时仍保留甲绑定，绝不漏放为无绑定。
 */
export function resolveAuthoritativeTurnBoundWork(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  options: {
    requestId?: string;
    actionSourceMessageId?: string;
    target?: RequestContext["target"];
    activatedWorkId?: string | null;
  } = {},
): WorkBindingCheck {
  const checks: WorkBindingCheck[] = [
    inspectTargetObjectWorkBinding(db, scope, options.target),
  ];
  if (options.activatedWorkId !== undefined && options.activatedWorkId !== null) {
    if (typeof options.activatedWorkId !== "string") return { status: "corrupt_or_conflict" };
    if (options.activatedWorkId.length > 0) {
      checks.push({ status: "bound", workId: options.activatedWorkId });
    }
  }

  const req = options.requestId
    ? (stmt(db, `
        SELECT id, owner_id, conversation_id, message_id, text, target_json, state, stop_requested, delivery_closed
        FROM requests
        WHERE id = ? AND owner_id = ? AND conversation_id = ?
        LIMIT 1
      `).get(options.requestId, scope.ownerId, scope.conversationId) as AuthoritativeTurnRequestSummary | undefined)
    : undefined;

  if (req) {
    const collected = collectConsumedTurnMessagesAndBindings(
      db,
      scope,
      req,
      options.actionSourceMessageId,
      { allowMissingInitialRow: true },
    );
    if (!collected.ok) return { status: "corrupt_or_conflict" };
    checks.push(...collected.bindingChecks);
  } else if (options.actionSourceMessageId) {
    const msg = getMessageRow(db, scope.ownerId, options.actionSourceMessageId);
    if (msg) {
      if (msg.conversation_id !== scope.conversationId || msg.role !== "user" || msg.state === "queued") {
        return { status: "corrupt_or_conflict" };
      }
      checks.push(...inspectMessageWorkBindings(db, scope, msg));
    }
  }

  return mergeWorkBindingChecks(checks);
}

/**
 * 核实同作品本回合（含授权续剪源消息）的真实已消费用户消息历史：
 * - 授权续剪仅读取同作品 continuation.source_message_id 对应已消费 user 行；
 * - 排队未消费插话（state='queued'）与超出 actionSourceMessageId 的更新消息绝不混入已消费列表；
 * - 逐条核对 target/feedback/review_context/review_confirmation 与产物/旧 run 归属，冲突或损坏均 fail-closed。
 */
export function resolveAuthoritativeTurnUserMessages(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  workId: string,
  options: AuthoritativeTurnMessagesOptions = {},
): AuthoritativeTurnMessagesResult {
  const resolveContinuationSource = (
    cont: Pick<ContinuationRow, "owner_id" | "conversation_id" | "work_id" | "source_message_id">,
    request: AuthoritativeTurnRequestSummary | null,
  ): AuthoritativeTurnMessagesResult => {
    if (
      cont.owner_id !== scope.ownerId
      || cont.conversation_id !== scope.conversationId
      || cont.work_id !== workId
    ) {
      return { ok: false, isContinuation: true, request, messages: [], newerUnconsumed: [] };
    }
    const source = getMessageRow(db, cont.owner_id, cont.source_message_id);
    if (
      !source
      || source.owner_id !== scope.ownerId
      || source.conversation_id !== scope.conversationId
      || source.role !== "user"
      || source.state === "queued"
    ) {
      return { ok: false, isContinuation: true, request, messages: [], newerUnconsumed: [] };
    }
    if (hasCorruptOrConflictingWorkBinding(workId, inspectMessageWorkBindings(db, scope, source))) {
      return { ok: false, isContinuation: true, request, messages: [], newerUnconsumed: [] };
    }
    return { ok: true, isContinuation: true, request, messages: [source], newerUnconsumed: [] };
  };

  if (options.activeContinuation) {
    return resolveContinuationSource(options.activeContinuation, null);
  }

  const contextCheck = inspectTargetObjectWorkBinding(db, scope, options.target);
  if (hasCorruptOrConflictingWorkBinding(workId, [contextCheck])) {
    return FAIL_CLOSED_RESULT;
  }

  const req = options.requestId
    ? (stmt(db, `
        SELECT id, owner_id, conversation_id, message_id, text, target_json, state, stop_requested, delivery_closed
        FROM requests
        WHERE id = ? AND owner_id = ? AND conversation_id = ?
        LIMIT 1
      `).get(options.requestId, scope.ownerId, scope.conversationId) as AuthoritativeTurnRequestSummary | undefined)
    : options.fallbackToRunningRequest
      ? (stmt(db, `
          SELECT id, owner_id, conversation_id, message_id, text, target_json, state, stop_requested, delivery_closed
          FROM requests
          WHERE owner_id = ? AND conversation_id = ? AND state = 'running'
          ORDER BY queue_seq DESC
          LIMIT 1
        `).get(scope.ownerId, scope.conversationId) as AuthoritativeTurnRequestSummary | undefined)
      : undefined;

  if (!req) {
    return { ok: true, isContinuation: false, request: null, messages: [], newerUnconsumed: [] };
  }

  const contRow = stmt(db, `
    SELECT owner_id, conversation_id, work_id, source_message_id
    FROM director_continuations
    WHERE continuation_request_id = ? AND owner_id = ? AND conversation_id = ?
    LIMIT 1
  `).get(req.id, scope.ownerId, scope.conversationId) as {
    owner_id: string;
    conversation_id: string;
    work_id: string;
    source_message_id: string;
  } | undefined;
  if (contRow) {
    return resolveContinuationSource(contRow, req);
  }

  if (req.stop_requested !== 0) {
    return { ok: false, isContinuation: false, request: req, messages: [], newerUnconsumed: [] };
  }

  const collected = collectConsumedTurnMessagesAndBindings(
    db,
    scope,
    req,
    options.actionSourceMessageId,
    { allowMissingInitialRow: false },
  );
  if (!collected.ok || hasCorruptOrConflictingWorkBinding(workId, collected.bindingChecks)) {
    return { ok: false, isContinuation: false, request: req, messages: [], newerUnconsumed: [] };
  }

  const { consumedMsgs, seenMsgIds } = collected;
  const newerUnconsumed = queryNewerUnconsumedTurnMessages(db, scope, req.id, consumedMsgs, seenMsgIds);

  return {
    ok: true,
    isContinuation: false,
    request: req,
    messages: consumedMsgs,
    newerUnconsumed,
  };
}
