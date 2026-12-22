import type { RequestContext } from "../../../shared/agent/ports.js";
import { getMessageRow, type MessageRow, type RequestRow } from "../conversation-store.js";
import { stmt, type AgentDatabase } from "../db.js";
import {
  resolveEffectiveInstructionFacts,
  type EffectiveInstructionFacts,
  type InstructionFactScopeTarget,
  type ScopedInstructionFactRow,
} from "../instruction-facts.js";
import type { ContinuationRow } from "./continuation.js";
import {
  hasCorruptOrConflictingWorkBinding,
  inspectMessageWorkBindings,
  inspectStoredWorkBindingJson,
  inspectTargetObjectWorkBinding,
  mergeWorkBindingChecks,
  verifyArtifactTargetWorkId,
  type WorkBindingCheck,
} from "./work-binding.js";

export {
  hasCorruptOrConflictingWorkBinding,
  inspectMessageWorkBindings,
  inspectStoredWorkBindingJson,
  inspectTargetObjectWorkBinding,
  mergeWorkBindingChecks,
  verifyArtifactTargetWorkId,
  type WorkBindingCheck,
};

// 纯结构化权威回合用户消息与作品/修订边界核验模块（零自然语言文本版本号追踪与正则）：
// - 仅依据结构化字段（work-binding 的 target_json / feedback_json / review_context_json / review_confirmation_json / request_id / created_seq）归集；
// - 严格区分已消费用户消息（state <> 'queued'）与未消费排队消息（state = 'queued'）；
// - 任何元数据损坏、跨作品/跨修订冲突、停手请求或非法来源均 fail-closed。

export type AuthoritativeTurnRequestSummary = Pick<
  RequestRow,
  "id" | "owner_id" | "conversation_id" | "message_id" | "text" | "target_json" | "state" | "stop_requested" | "delivery_closed"
>;

export interface AuthoritativeTurnMessagesOptions {
  requestId?: string;
  actionSourceMessageId?: string;
  target?: RequestContext["target"];
  activeContinuation?: ContinuationRow | null;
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

function collectConsumedTurnMessages(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  req: Pick<RequestRow, "id" | "owner_id" | "conversation_id" | "message_id" | "target_json">,
  actionSourceMessageId: string | undefined,
  options: { allowMissingInitialRow: boolean },
): {
  ok: boolean;
  missingInitialRow: boolean;
  scopedActionMsg: MessageRow | undefined;
  initInScope: MessageRow | undefined;
  consumedMsgs: MessageRow[];
  seenMsgIds: Set<string>;
} {
  const actionMsg = actionSourceMessageId ? getMessageRow(db, scope.ownerId, actionSourceMessageId) : undefined;
  let scopedActionMsg: MessageRow | undefined;
  if (actionSourceMessageId) {
    if (actionMsg) {
      if (
        actionMsg.conversation_id !== scope.conversationId
        || actionMsg.role !== "user"
        || actionMsg.request_id !== req.id
        || actionMsg.state === "queued"
      ) {
        return { ok: false, missingInitialRow: false, scopedActionMsg: undefined, initInScope: undefined, consumedMsgs: [], seenMsgIds: new Set() };
      }
      scopedActionMsg = actionMsg;
    } else if (!options.allowMissingInitialRow || actionSourceMessageId !== req.message_id) {
      return { ok: false, missingInitialRow: false, scopedActionMsg: undefined, initInScope: undefined, consumedMsgs: [], seenMsgIds: new Set() };
    }
  }

  const initMsg = getMessageRow(db, scope.ownerId, req.message_id);
  const missingInitialRow = initMsg === undefined;
  const initInScope =
    initMsg && initMsg.conversation_id === scope.conversationId && initMsg.role === "user" && initMsg.request_id === req.id
      ? initMsg
      : undefined;
  const scopedInitMsg = initInScope && initInScope.state !== "queued" ? initInScope : undefined;

  const consumedMsgs: MessageRow[] = [];
  const seenMsgIds = new Set<string>();
  if (scopedInitMsg) {
    seenMsgIds.add(scopedInitMsg.id);
    consumedMsgs.push(scopedInitMsg);
  }
  if (scopedActionMsg && scopedActionMsg.id !== req.message_id) {
    const steerRows = stmt(db, `
      SELECT * FROM messages
      WHERE request_id = ? AND owner_id = ? AND conversation_id = ? AND role = 'user'
        AND id <> ? AND created_seq <= ? AND state <> 'queued'
      ORDER BY created_seq ASC, rowid ASC
    `).all(req.id, scope.ownerId, scope.conversationId, req.message_id, scopedActionMsg.created_seq) as MessageRow[];
    for (const row of steerRows) {
      if (seenMsgIds.has(row.id)) continue;
      seenMsgIds.add(row.id);
      consumedMsgs.push(row);
    }
  } else if (!actionSourceMessageId) {
    const extraRows = stmt(db, `
      SELECT * FROM messages
      WHERE request_id = ? AND owner_id = ? AND conversation_id = ? AND role = 'user' AND state <> 'queued'
      ORDER BY created_seq ASC, rowid ASC
    `).all(req.id, scope.ownerId, scope.conversationId) as MessageRow[];
    for (const row of extraRows) {
      if (seenMsgIds.has(row.id)) continue;
      seenMsgIds.add(row.id);
      consumedMsgs.push(row);
    }
  }

  return { ok: true, missingInitialRow, scopedActionMsg, initInScope, consumedMsgs, seenMsgIds };
}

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
  const base = collectConsumedTurnMessages(db, scope, req, actionSourceMessageId, options);
  if (!base.ok) {
    return { ok: false, missingInitialRow: false, bindingChecks: [], consumedMsgs: [], seenMsgIds: new Set() };
  }
  const bindingChecks: WorkBindingCheck[] = [inspectStoredWorkBindingJson(db, scope, req.target_json)];
  const checkedIds = new Set<string>();
  const inspectOnce = (row: MessageRow | undefined) => {
    if (!row || checkedIds.has(row.id)) return;
    checkedIds.add(row.id);
    bindingChecks.push(...inspectMessageWorkBindings(db, scope, row));
  };
  inspectOnce(base.scopedActionMsg);
  inspectOnce(base.initInScope);
  for (const row of base.consumedMsgs) inspectOnce(row);
  return { ok: true, missingInitialRow: base.missingInitialRow, bindingChecks, consumedMsgs: base.consumedMsgs, seenMsgIds: base.seenMsgIds };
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
    SELECT * FROM messages
    WHERE request_id = ? AND owner_id = ? AND conversation_id = ? AND role = 'user'
      AND (created_seq > ? OR state = 'queued')
    ORDER BY created_seq ASC, rowid ASC
  `).all(requestId, scope.ownerId, scope.conversationId, lastConsumedSeq) as MessageRow[])
    .filter(row => !seenMsgIds.has(row.id));
}

export interface RequestTurnUserMessagesResult {
  ok: boolean;
  missingInitialRow: boolean;
  consumed: MessageRow[];
  newerUnconsumed: MessageRow[];
}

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
  const collected = collectConsumedTurnMessages(db, scope, req, actionSourceMessageId, {
    allowMissingInitialRow: options.allowMissingInitialRow ?? false,
  });
  if (!collected.ok) {
    const allUserRows = stmt(db, `
      SELECT * FROM messages
      WHERE request_id = ? AND owner_id = ? AND conversation_id = ? AND role = 'user'
      ORDER BY created_seq ASC, rowid ASC
    `).all(req.id, scope.ownerId, scope.conversationId) as MessageRow[];
    return { ok: false, missingInitialRow: false, consumed: [], newerUnconsumed: allUserRows };
  }
  return {
    ok: true,
    missingInitialRow: collected.missingInitialRow,
    consumed: collected.consumedMsgs,
    newerUnconsumed: queryNewerUnconsumedTurnMessages(db, scope, req.id, collected.consumedMsgs, collected.seenMsgIds),
  };
}

export interface TurnMessageScopeBinding {
  workId: string | null;
  revisionId: string | null;
  hasExplicitArtifactRef: boolean;
  corruptOrConflict: boolean;
}

function inspectRawJsonArtifactAndRevisionRef(
  rawJson: string | null | undefined,
): { revisionId: string | null; hasArtifactRef: boolean } {
  if (!rawJson) return { revisionId: null, hasArtifactRef: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { revisionId: null, hasArtifactRef: false };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { revisionId: null, hasArtifactRef: false };
  }
  const rec = parsed as { artifactId?: unknown; revisionId?: unknown; contentSource?: unknown; source?: unknown };
  let revisionId: string | null = typeof rec.revisionId === "string" && rec.revisionId.length > 0 ? rec.revisionId : null;
  let hasArtifactRef = typeof rec.artifactId === "string" && rec.artifactId.length > 0;
  for (const nested of [rec.contentSource, rec.source]) {
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const n = nested as { artifactId?: unknown; revisionId?: unknown };
      if (!revisionId && typeof n.revisionId === "string" && n.revisionId.length > 0) revisionId = n.revisionId;
      if (typeof n.artifactId === "string" && n.artifactId.length > 0) hasArtifactRef = true;
    }
  }
  return { revisionId, hasArtifactRef };
}

export function extractMessageWorkAndRevisionBinding(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  msg: Pick<MessageRow, "target_json" | "feedback_json" | "review_context_json" | "review_confirmation_json"> | undefined,
  fallbackTargetJson?: string | null,
): TurnMessageScopeBinding {
  const checks: WorkBindingCheck[] = [];
  if (msg) checks.push(...inspectMessageWorkBindings(db, scope, msg));
  if (fallbackTargetJson && !msg?.target_json) {
    checks.push(inspectStoredWorkBindingJson(db, scope, fallbackTargetJson));
  }
  const merged = mergeWorkBindingChecks(checks);
  const revIds = new Set<string>();
  let hasExplicitArtifactRef = false;
  for (const raw of [msg?.target_json ?? fallbackTargetJson, msg?.feedback_json, msg?.review_context_json, msg?.review_confirmation_json]) {
    const info = inspectRawJsonArtifactAndRevisionRef(raw);
    if (info.revisionId) revIds.add(info.revisionId);
    if (info.hasArtifactRef) hasExplicitArtifactRef = true;
  }
  if (merged.status === "corrupt_or_conflict" || revIds.size > 1) {
    return { workId: null, revisionId: null, hasExplicitArtifactRef, corruptOrConflict: true };
  }
  return {
    workId: merged.status === "bound" ? merged.workId : null,
    revisionId: revIds.size === 1 ? [...revIds][0]! : null,
    hasExplicitArtifactRef,
    corruptOrConflict: false,
  };
}

interface BoundConsumedEntry {
  id: string;
  createdSeq: number;
  text: string;
  instruction_facts_json: string | null;
  reviewConfirmationAction: "approve" | "approve_and_continue" | "finalize_video" | null;
  binding: TurnMessageScopeBinding;
}

function reviewConfirmationActionOf(
  raw: string | null | undefined,
): "approve" | "approve_and_continue" | "finalize_video" | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { action?: unknown };
    if (parsed?.action === "approve" || parsed?.action === "approve_and_continue" || parsed?.action === "finalize_video") {
      return parsed.action;
    }
  } catch {
    // 损坏 JSON 交由 work-binding fail-closed
  }
  return null;
}

function toBoundConsumedEntry(row: MessageRow, binding: TurnMessageScopeBinding): BoundConsumedEntry {
  return {
    id: row.id,
    createdSeq: row.created_seq,
    text: row.text,
    instruction_facts_json: row.instruction_facts_json,
    reviewConfirmationAction: reviewConfirmationActionOf(row.review_confirmation_json),
    binding,
  };
}

function trackSameWorkRevisions(
  consumedEntries: readonly BoundConsumedEntry[],
  targetWork: string | null,
  reqBinding: TurnMessageScopeBinding | null,
  turnWorkId: string | null,
  preserveEntryId?: string,
): {
  currentWorkRevId: string | null;
  tracked: Array<{ entry: BoundConsumedEntry; effectiveRevisionId: string | null }>;
} {
  let currentWorkRevId: string | null =
    reqBinding && !reqBinding.corruptOrConflict && reqBinding.revisionId !== null
    && (targetWork === null || reqBinding.workId === null || reqBinding.workId === targetWork)
      ? reqBinding.revisionId
      : null;

  const tracked: Array<{ entry: BoundConsumedEntry; effectiveRevisionId: string | null }> = [];
  for (const entry of consumedEntries) {
    const b = entry.binding;
    if (b.corruptOrConflict) continue;
    if (targetWork !== null && b.workId !== null && b.workId !== targetWork) {
      tracked.push({ entry, effectiveRevisionId: b.revisionId });
      continue;
    }
    if (entry.id !== preserveEntryId && turnWorkId !== null && b.workId === null && (b.revisionId !== null || b.hasExplicitArtifactRef)) {
      continue;
    }
    if (b.revisionId !== null) currentWorkRevId = b.revisionId;
    tracked.push({ entry, effectiveRevisionId: b.revisionId ?? currentWorkRevId });
  }
  return { currentWorkRevId, tracked };
}

type ContinuationTurnRowsResult =
  | { status: "ok"; sourceEntry: BoundConsumedEntry; entries: BoundConsumedEntry[]; reqBinding: TurnMessageScopeBinding | null }
  | { status: "invalid_source" }
  | { status: "corrupt" };

function collectContinuationTurnRows(
  db: AgentDatabase,
  cont: Pick<ContinuationRow, "owner_id" | "conversation_id" | "work_id" | "source_message_id">
    & Partial<Pick<ContinuationRow, "source_request_id" | "source_message_seq">>,
): ContinuationTurnRowsResult {
  const scope = { ownerId: cont.owner_id, conversationId: cont.conversation_id };
  const source = getMessageRow(db, cont.owner_id, cont.source_message_id);
  if (!source || source.owner_id !== cont.owner_id || source.conversation_id !== cont.conversation_id || source.role !== "user" || source.state === "queued") {
    return { status: "invalid_source" };
  }
  const sourceBinding = extractMessageWorkAndRevisionBinding(db, scope, source, null);
  if (sourceBinding.corruptOrConflict || (sourceBinding.workId !== null && sourceBinding.workId !== cont.work_id)) {
    return { status: "corrupt" };
  }

  const explicitRequestId = typeof cont.source_request_id === "string" && cont.source_request_id.length > 0 ? cont.source_request_id : null;
  const legacyNullSourceRequest = explicitRequestId !== null && source.request_id === null;
  if (explicitRequestId !== null && source.request_id !== null && source.request_id !== explicitRequestId) {
    return { status: "corrupt" };
  }
  const effectiveRequestId = explicitRequestId ?? source.request_id ?? null;
  if (!effectiveRequestId) {
    const sourceEntry = toBoundConsumedEntry(source, sourceBinding);
    return { status: "ok", sourceEntry, entries: [sourceEntry], reqBinding: null };
  }
  const sourceReq = stmt(db, `
    SELECT id, owner_id, conversation_id, message_id, text, target_json, state, stop_requested, delivery_closed
    FROM requests WHERE id = ? LIMIT 1
  `).get(effectiveRequestId) as AuthoritativeTurnRequestSummary | undefined;
  if (!sourceReq) {
    if (legacyNullSourceRequest) return { status: "corrupt" };
    const sourceEntry = toBoundConsumedEntry(source, sourceBinding);
    return { status: "ok", sourceEntry, entries: [sourceEntry], reqBinding: null };
  }
  if (sourceReq.owner_id !== scope.ownerId || sourceReq.conversation_id !== scope.conversationId) {
    return { status: "corrupt" };
  }
  const reqBinding = sourceReq.target_json ? extractMessageWorkAndRevisionBinding(db, scope, undefined, sourceReq.target_json) : null;
  if (reqBinding?.corruptOrConflict || (reqBinding?.workId !== null && reqBinding?.workId !== undefined && reqBinding.workId !== cont.work_id)) {
    return { status: "corrupt" };
  }
  const resolvedSourceBinding = source.id === sourceReq.message_id && sourceReq.target_json && !source.target_json
    ? extractMessageWorkAndRevisionBinding(db, scope, source, sourceReq.target_json)
    : sourceBinding;
  if (resolvedSourceBinding.corruptOrConflict || (resolvedSourceBinding.workId !== null && resolvedSourceBinding.workId !== cont.work_id)) {
    return { status: "corrupt" };
  }
  const sourceEntry = toBoundConsumedEntry(source, resolvedSourceBinding);
  if (legacyNullSourceRequest) {
    return sourceReq.message_id === source.id ? { status: "ok", sourceEntry, entries: [sourceEntry], reqBinding } : { status: "corrupt" };
  }

  const collected = collectRequestTurnUserMessages(db, scope, sourceReq, source.id, { allowMissingInitialRow: true });
  if (!collected.ok) return { status: "corrupt" };
  const cutoffSeq = typeof cont.source_message_seq === "number" && Number.isFinite(cont.source_message_seq)
    ? Math.min(source.created_seq, cont.source_message_seq)
    : source.created_seq;

  const entries: BoundConsumedEntry[] = [];
  if (collected.missingInitialRow && source.id !== sourceReq.message_id && sourceReq.text.trim().length > 0) {
    entries.push({
      id: sourceReq.message_id, createdSeq: 0, text: sourceReq.text, instruction_facts_json: null, reviewConfirmationAction: null,
      binding: reqBinding ?? { workId: null, revisionId: null, hasExplicitArtifactRef: false, corruptOrConflict: false },
    });
  }
  let sawSource = false;
  for (const row of collected.consumed) {
    if (row.id === source.id) {
      sawSource = true;
      entries.push(sourceEntry);
      continue;
    }
    if (row.created_seq > cutoffSeq) continue;
    const binding = extractMessageWorkAndRevisionBinding(db, scope, row, row.id === sourceReq.message_id ? sourceReq.target_json : null);
    if (binding.corruptOrConflict) return { status: "corrupt" };
    if (binding.workId !== null && binding.workId !== cont.work_id) continue;
    entries.push(toBoundConsumedEntry(row, binding));
  }
  if (!sawSource) entries.push(sourceEntry);
  return { status: "ok", sourceEntry, entries, reqBinding };
}

export function resolveAuthoritativeTurnBoundWork(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  options: { requestId?: string; actionSourceMessageId?: string; target?: RequestContext["target"]; activatedWorkId?: string | null } = {},
): WorkBindingCheck {
  const checks: WorkBindingCheck[] = [inspectTargetObjectWorkBinding(db, scope, options.target)];
  if (options.activatedWorkId !== undefined && options.activatedWorkId !== null) {
    if (typeof options.activatedWorkId !== "string") return { status: "corrupt_or_conflict" };
    if (options.activatedWorkId.length > 0) checks.push({ status: "bound", workId: options.activatedWorkId });
  }
  const req = options.requestId
    ? (stmt(db, `
        SELECT id, owner_id, conversation_id, message_id, text, target_json, state, stop_requested, delivery_closed
        FROM requests WHERE id = ? AND owner_id = ? AND conversation_id = ? LIMIT 1
      `).get(options.requestId, scope.ownerId, scope.conversationId) as AuthoritativeTurnRequestSummary | undefined)
    : undefined;
  if (req) {
    const collected = collectConsumedTurnMessagesAndBindings(db, scope, req, options.actionSourceMessageId, { allowMissingInitialRow: true });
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
    if (cont.owner_id !== scope.ownerId || cont.conversation_id !== scope.conversationId || cont.work_id !== workId) {
      return { ok: false, isContinuation: true, request, messages: [], newerUnconsumed: [] };
    }
    const source = getMessageRow(db, cont.owner_id, cont.source_message_id);
    if (!source || source.owner_id !== scope.ownerId || source.conversation_id !== scope.conversationId || source.role !== "user" || source.state === "queued") {
      return { ok: false, isContinuation: true, request, messages: [], newerUnconsumed: [] };
    }
    if (hasCorruptOrConflictingWorkBinding(workId, inspectMessageWorkBindings(db, scope, source))) {
      return { ok: false, isContinuation: true, request, messages: [], newerUnconsumed: [] };
    }
    return { ok: true, isContinuation: true, request, messages: [source], newerUnconsumed: [] };
  };

  if (options.activeContinuation) return resolveContinuationSource(options.activeContinuation, null);
  if (hasCorruptOrConflictingWorkBinding(workId, [inspectTargetObjectWorkBinding(db, scope, options.target)])) {
    return FAIL_CLOSED_RESULT;
  }

  const req = options.requestId
    ? (stmt(db, `
        SELECT id, owner_id, conversation_id, message_id, text, target_json, state, stop_requested, delivery_closed
        FROM requests WHERE id = ? AND owner_id = ? AND conversation_id = ? LIMIT 1
      `).get(options.requestId, scope.ownerId, scope.conversationId) as AuthoritativeTurnRequestSummary | undefined)
    : options.fallbackToRunningRequest
      ? (stmt(db, `
          SELECT id, owner_id, conversation_id, message_id, text, target_json, state, stop_requested, delivery_closed
          FROM requests WHERE owner_id = ? AND conversation_id = ? AND state = 'running'
          ORDER BY queue_seq DESC LIMIT 1
        `).get(scope.ownerId, scope.conversationId) as AuthoritativeTurnRequestSummary | undefined)
      : undefined;
  if (!req) return { ok: true, isContinuation: false, request: null, messages: [], newerUnconsumed: [] };

  const contRow = stmt(db, `
    SELECT owner_id, conversation_id, work_id, source_message_id
    FROM director_continuations WHERE continuation_request_id = ? AND owner_id = ? AND conversation_id = ? LIMIT 1
  `).get(req.id, scope.ownerId, scope.conversationId) as { owner_id: string; conversation_id: string; work_id: string; source_message_id: string } | undefined;
  if (contRow) return resolveContinuationSource(contRow, req);
  if (req.stop_requested !== 0) return { ok: false, isContinuation: false, request: req, messages: [], newerUnconsumed: [] };

  const collected = collectConsumedTurnMessagesAndBindings(db, scope, req, options.actionSourceMessageId, { allowMissingInitialRow: false });
  if (!collected.ok || hasCorruptOrConflictingWorkBinding(workId, collected.bindingChecks)) {
    return { ok: false, isContinuation: false, request: req, messages: [], newerUnconsumed: [] };
  }
  return {
    ok: true,
    isContinuation: false,
    request: req,
    messages: collected.consumedMsgs,
    newerUnconsumed: queryNewerUnconsumedTurnMessages(db, scope, req.id, collected.consumedMsgs, collected.seenMsgIds),
  };
}

export interface ResolveTurnEffectiveInstructionFactsOptions {
  requestId?: string;
  actionSourceMessageId?: string;
  activeContinuation?: (
    Pick<ContinuationRow, "owner_id" | "conversation_id" | "work_id" | "source_message_id">
    & Partial<Pick<ContinuationRow, "source_request_id" | "source_message_seq">>
  ) | null;
  targetScope?: InstructionFactScopeTarget;
  includeNewerUnconsumed?: boolean;
  allowMissingInitialRow?: boolean;
  requestFallback?: Pick<RequestRow, "id" | "owner_id" | "conversation_id" | "message_id" | "text" | "target_json">;
}

export interface TurnEffectiveInstructionFactsResult {
  ok: boolean;
  isContinuation: boolean;
  scopeCorrupt: boolean;
  facts: EffectiveInstructionFacts;
  consumedTexts: string[];
  newerUnconsumedTexts: string[];
}

function lookupRevisionWorkId(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  revisionId: string,
): { found: boolean; workId: string | null } {
  const row = stmt(db, `
    SELECT a.work_id FROM artifact_revisions ar
    JOIN artifacts a ON a.id = ar.artifact_id
    WHERE ar.id = ? AND a.owner_id = ? AND a.conversation_id = ? LIMIT 1
  `).get(revisionId, scope.ownerId, scope.conversationId) as { work_id: string | null } | undefined;
  return row ? { found: true, workId: row.work_id } : { found: false, workId: null };
}

function resolveFieldMergedTargetScope(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  explicit: InstructionFactScopeTarget | undefined,
  authoritative: { workId: string | null; revisionId: string | null; revisionWorkId: string | null },
): { ok: true; targetScope: InstructionFactScopeTarget | undefined } | { ok: false } {
  const explicitWorkId = explicit?.workId ?? null;
  const explicitRevisionId = explicit?.revisionId ?? null;
  const explicitRevisionNumber = explicit?.revisionNumber ?? null;
  if (explicitWorkId !== null && authoritative.workId !== null && explicitWorkId !== authoritative.workId) return { ok: false };
  let resolvedWorkId = explicitWorkId ?? authoritative.workId;

  if (explicitRevisionId !== null) {
    const revLookup = lookupRevisionWorkId(db, scope, explicitRevisionId);
    if (revLookup.found && revLookup.workId !== null) {
      if (resolvedWorkId !== null && revLookup.workId !== resolvedWorkId) return { ok: false };
      if (resolvedWorkId === null) resolvedWorkId = revLookup.workId;
    }
  }
  const sameWorkAuthRev =
    authoritative.revisionId !== null
    && (resolvedWorkId === null || authoritative.revisionWorkId === null || resolvedWorkId === authoritative.revisionWorkId)
      ? authoritative.revisionId
      : null;
  if (explicitRevisionId !== null && sameWorkAuthRev !== null && explicitRevisionId !== sameWorkAuthRev) return { ok: false };
  const resolvedRevisionId = explicitRevisionId ?? sameWorkAuthRev;

  if (resolvedWorkId === null && resolvedRevisionId === null && explicitRevisionNumber === null) {
    return { ok: true, targetScope: undefined };
  }
  return {
    ok: true,
    targetScope: {
      ...(resolvedWorkId !== null ? { workId: resolvedWorkId } : {}),
      ...(resolvedRevisionId !== null ? { revisionId: resolvedRevisionId } : {}),
      ...(explicitRevisionNumber !== null ? { revisionNumber: explicitRevisionNumber } : {}),
    },
  };
}

function scopeCorruptFacts(base: EffectiveInstructionFacts): EffectiveInstructionFacts {
  return {
    ...base,
    factsCorrupt: true,
    delegatedFullFilm: false,
    requiresSubtitles: false,
    outboundRestricted: true,
    transcriptOutboundRestricted: true,
    watchOnly: true,
    forbidPaid: true,
    forbidNewGeneration: true,
    explicitFlowEdit: false,
    allowPureSpeechProposal: false,
    audioDecision: { ...base.audioDecision, explicitFullReplace: false, factsCorrupt: true },
    subtitleDecision: { ...base.subtitleDecision, requiresSubtitles: false, factsCorrupt: true },
  };
}

/** 纯结构化权威作品/修订作用域归集入口：仅凭 DB 绑定与消息顺序归集，零自然语言文本版本号追踪。 */
export function resolveTurnEffectiveInstructionFacts(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  options: ResolveTurnEffectiveInstructionFactsOptions = {},
): TurnEffectiveInstructionFactsResult {
  if (options.activeContinuation) {
    const cont = options.activeContinuation;
    if (cont.owner_id !== scope.ownerId || cont.conversation_id !== scope.conversationId) {
      return { ok: false, isContinuation: true, scopeCorrupt: false, facts: resolveEffectiveInstructionFacts([], [], options.targetScope), consumedTexts: [], newerUnconsumedTexts: [] };
    }
    const collectedCont = collectContinuationTurnRows(db, cont);
    if (collectedCont.status === "corrupt") {
      return { ok: false, isContinuation: true, scopeCorrupt: true, facts: scopeCorruptFacts(resolveEffectiveInstructionFacts([], [], options.targetScope)), consumedTexts: [], newerUnconsumedTexts: [] };
    }
    if (collectedCont.status !== "ok") {
      return { ok: false, isContinuation: true, scopeCorrupt: false, facts: resolveEffectiveInstructionFacts([], [], options.targetScope), consumedTexts: [], newerUnconsumedTexts: [] };
    }
    const { currentWorkRevId, tracked } = trackSameWorkRevisions(collectedCont.entries, cont.work_id, collectedCont.reqBinding, cont.work_id, collectedCont.sourceEntry.id);
    const mergedContScope = resolveFieldMergedTargetScope(db, scope, options.targetScope, { workId: cont.work_id, revisionId: currentWorkRevId, revisionWorkId: cont.work_id });
    if (!mergedContScope.ok) {
      return { ok: false, isContinuation: true, scopeCorrupt: true, facts: scopeCorruptFacts(resolveEffectiveInstructionFacts([], [], options.targetScope)), consumedTexts: [], newerUnconsumedTexts: [] };
    }
    const scopedConsumed: ScopedInstructionFactRow[] = tracked.map(({ entry, effectiveRevisionId }) => ({
      id: entry.id,
      createdSeq: entry.createdSeq,
      text: entry.text,
      instruction_facts_json: entry.instruction_facts_json,
      workId: entry.binding.workId,
      revisionId: effectiveRevisionId,
      reviewConfirmationAction: entry.reviewConfirmationAction,
      ...(entry.id !== collectedCont.sourceEntry.id ? { priorProtectiveOnly: true } : {}),
    }));
    const facts = resolveEffectiveInstructionFacts(scopedConsumed, [], mergedContScope.targetScope);
    return { ok: true, isContinuation: true, scopeCorrupt: false, facts, consumedTexts: facts.inScopeConsumedTexts, newerUnconsumedTexts: [] };
  }

  const req = options.requestFallback
    ? (options.requestFallback.owner_id === scope.ownerId && options.requestFallback.conversation_id === scope.conversationId ? options.requestFallback : undefined)
    : options.requestId
      ? (stmt(db, `
          SELECT id, owner_id, conversation_id, message_id, text, target_json, state, stop_requested, delivery_closed
          FROM requests WHERE id = ? AND owner_id = ? AND conversation_id = ? LIMIT 1
        `).get(options.requestId, scope.ownerId, scope.conversationId) as AuthoritativeTurnRequestSummary | undefined)
      : undefined;
  if (!req) {
    return { ok: false, isContinuation: false, scopeCorrupt: false, facts: resolveEffectiveInstructionFacts([], [], options.targetScope), consumedTexts: [], newerUnconsumedTexts: [] };
  }

  const collected = collectRequestTurnUserMessages(db, scope, req, options.actionSourceMessageId, { allowMissingInitialRow: options.allowMissingInitialRow ?? true });
  const reqBinding = req.target_json ? extractMessageWorkAndRevisionBinding(db, scope, undefined, req.target_json) : null;
  let bindingCorrupt = Boolean(reqBinding?.corruptOrConflict);

  const consumedEntries: BoundConsumedEntry[] = [];
  if (collected.ok) {
    if (collected.missingInitialRow) {
      consumedEntries.push({
        id: req.message_id, createdSeq: 0, text: req.text, instruction_facts_json: null, reviewConfirmationAction: null,
        binding: reqBinding ?? { workId: null, revisionId: null, hasExplicitArtifactRef: false, corruptOrConflict: false },
      });
    }
    for (const row of collected.consumed) {
      const binding = extractMessageWorkAndRevisionBinding(db, scope, row, row.id === req.message_id ? req.target_json : null);
      if (binding.corruptOrConflict) bindingCorrupt = true;
      consumedEntries.push(toBoundConsumedEntry(row, binding));
    }
  }

  const newerEntries = (options.includeNewerUnconsumed === false ? [] : collected.newerUnconsumed).map(row => {
    const binding = extractMessageWorkAndRevisionBinding(db, scope, row, null);
    if (binding.corruptOrConflict) bindingCorrupt = true;
    return { row, binding };
  });

  const reqWorkId = reqBinding && !reqBinding.corruptOrConflict ? reqBinding.workId : null;
  const actionEntry = options.actionSourceMessageId ? consumedEntries.find(e => e.id === options.actionSourceMessageId) : consumedEntries.at(-1);
  const actionWorkId = actionEntry && !actionEntry.binding.corruptOrConflict ? actionEntry.binding.workId : null;
  if (reqWorkId !== null && actionWorkId !== null && reqWorkId !== actionWorkId) bindingCorrupt = true;

  const distinctWorks = new Set<string>();
  for (const e of consumedEntries) if (!e.binding.corruptOrConflict && e.binding.workId !== null) distinctWorks.add(e.binding.workId);
  let turnWorkId: string | null = actionWorkId ?? reqWorkId;
  if (turnWorkId === null) {
    if (distinctWorks.size === 1) turnWorkId = [...distinctWorks][0]!;
    else if (distinctWorks.size > 1) bindingCorrupt = true;
  }

  const targetWorkForTracking = (options.targetScope?.workId ?? null) ?? turnWorkId;
  const { currentWorkRevId, tracked: trackedConsumed } = trackSameWorkRevisions(consumedEntries, targetWorkForTracking, reqBinding, turnWorkId);
  const mergedScope = resolveFieldMergedTargetScope(db, scope, options.targetScope, { workId: turnWorkId, revisionId: currentWorkRevId, revisionWorkId: targetWorkForTracking });
  const effectiveTargetScope = mergedScope.ok ? mergedScope.targetScope : options.targetScope;

  const scopedNewer: ScopedInstructionFactRow[] = [];
  for (const { row, binding } of newerEntries) {
    if (turnWorkId !== null && !binding.corruptOrConflict && binding.workId === null && (binding.revisionId !== null || binding.hasExplicitArtifactRef)) continue;
    scopedNewer.push({
      id: row.id, createdSeq: row.created_seq, text: row.text, instruction_facts_json: row.instruction_facts_json,
      workId: binding.workId, revisionId: binding.revisionId, reviewConfirmationAction: reviewConfirmationActionOf(row.review_confirmation_json),
    });
  }

  if (!collected.ok || !mergedScope.ok || bindingCorrupt) {
    const narrowed = resolveEffectiveInstructionFacts([], scopedNewer, effectiveTargetScope);
    return { ok: false, isContinuation: false, scopeCorrupt: true, facts: scopeCorruptFacts(narrowed), consumedTexts: [], newerUnconsumedTexts: narrowed.inScopeNewerUnconsumedTexts };
  }

  const scopedConsumed: ScopedInstructionFactRow[] = trackedConsumed.map(({ entry, effectiveRevisionId }) => ({
    id: entry.id, createdSeq: entry.createdSeq, text: entry.text, instruction_facts_json: entry.instruction_facts_json,
    workId: entry.binding.workId, revisionId: effectiveRevisionId, reviewConfirmationAction: entry.reviewConfirmationAction,
  }));
  const facts = resolveEffectiveInstructionFacts(scopedConsumed, scopedNewer, effectiveTargetScope);
  return { ok: true, isContinuation: false, scopeCorrupt: false, facts, consumedTexts: facts.inScopeConsumedTexts, newerUnconsumedTexts: facts.inScopeNewerUnconsumedTexts };
}
