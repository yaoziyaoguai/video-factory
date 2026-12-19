import type {
  Message,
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
import { parseFinishingQcReceipt } from "../finishing-qc.js";
import { attemptOutput, attemptsFor, type RunRow } from "../production-store.js";
import { canonicalJson, digestOf, newAgentId, type AgentClock } from "../util.js";
import { readInstructionFacts, type InstructionFacts } from "../instruction-facts.js";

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

export interface ContinuationDelegationPayload {
  originalText: string;
  targetDurationSeconds: number | null;
  requiresSubtitles?: boolean;
  proposalTitle: string;
  proposalPurpose: ProductionSpec["purpose"];
  sources: Array<{ kind: string; providerId: string | null; modelId: string | null; operationId: string }>;
  allowedRevisionIds: string[];
  allowedBlobIds: string[];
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
  allowedAssets?: {
    revisions: ContinuationAllowedRevisionAsset[];
    blobs: ContinuationAllowedBlobAsset[];
  };
}

const PROPOSAL_DISCLOSURE_SUFFIX = "\n原片取回后将自动本地剪成成片（不再重新生成素材，本地剪辑免费，对话模型调用按正常计费）。";

/** 自动接续回合默认仅开放的最小本地工具白名单（Pi 原生工具集与业务入口共用）。 */
export const CONTINUATION_ACTIVE_TOOLS = [
  "read_run",
  "read_proposal",
  "read_work",
  "read_artifact",
  "edit_video",
  "render_project",
] as const;

const CONTINUATION_ACTIVE_TOOL_SET = new Set<string>(CONTINUATION_ACTIVE_TOOLS);

export function isContinuationActiveToolName(name: string): boolean {
  return CONTINUATION_ACTIVE_TOOL_SET.has(name);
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
  sourceFacts: InstructionFacts,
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
  if (uploads.length === 0 && sourceFacts.recentUploadBackReference) {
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
  },
): { armed: boolean; updatedDisclosure?: string; continuationId?: string } {
  if (params.replacesProposalId) {
    stmt(db, `
      UPDATE director_continuations
      SET state = 'expired', cancel_reason = 'proposal_replaced', updated_at = ?
      WHERE proposal_id = ? AND state = 'armed_on_proposal'
    `).run(now, params.replacesProposalId);
  }
  if (params.proposalState !== "ready" || !params.spec.workId) return { armed: false };
  const finalOp = params.spec.operations.find(
    op => op.operationId === params.spec.finalOutput.operationId && op.outputSlot === params.spec.finalOutput.outputSlot,
  );
  // 提案最终产出本身已是 render（例如已内联完整混剪）时无需再触发二次自动剪辑。
  if (!finalOp || finalOp.kind === "render") return { armed: false };

  const source = readSourceMessageFacts(db, {
    owner_id: params.ownerId,
    conversation_id: params.conversationId,
    source_message_id: params.actionSourceMessageId,
  });
  if (!source?.facts?.delegated) {
    return { armed: false };
  }
  const { sourceMessage, facts: sourceFacts } = source;

  // 跨作品保护：如果原消息显式指向另一个作品，绝不为当前提案作品绑定自动接续。
  const explicitMsgWork = explicitWorkIdFromMessageRow(sourceMessage);
  if (explicitMsgWork !== null && explicitMsgWork !== params.spec.workId) {
    return { armed: false };
  }

  const assets = collectAllowedWorkAssets(
    db,
    params.ownerId,
    params.conversationId,
    params.spec.workId,
    sourceMessage,
    sourceFacts,
    params.spec,
  );
  // 保留完整用户原话用于展示/上下文（极端超长时保留头尾）；所有授权判断一律读取冻结事实并核验源消息全文摘要，绝不依赖截断后的 originalText。
  const fullText = sourceMessage.text;
  const preservedOriginalText = fullText.length <= 8000
    ? fullText
    : `${fullText.slice(0, 4000)}\n…（中间省略）…\n${fullText.slice(-3600)}`;
  const payload: ContinuationDelegationPayload = {
    originalText: preservedOriginalText,
    targetDurationSeconds: sourceFacts.targetDurationSeconds,
    requiresSubtitles: sourceFacts.requiresSubtitles,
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
  const isStructuredChange = fact.reviewContext?.intent === "continue"
    || (fact.uploads && fact.uploads.length > 0)
    || (fact.librarySelections && fact.librarySelections.length > 0)
    || fact.kind === "feedback";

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
  if (!source) return { effect: "cancel", reason: "invalid_source_message" };
  if (!source.facts?.delegated) return { effect: "cancel", reason: "delegation_invalid" };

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

function cancelContinuationRowAndNotify(
  db: AgentDatabase,
  now: string,
  row: Pick<ContinuationRow, "id" | "owner_id" | "proposal_id" | "state" | "delivery_run_id" | "cancel_reason" | "continuation_request_id">,
  reason: string,
): void {
  const prev = mapContinuationToAutoEditDetail(row);
  stmt(db, "UPDATE director_continuations SET state='cancelled', cancel_reason=?, updated_at=? WHERE id=?")
    .run(reason, now, row.id);
  const next = mapContinuationToAutoEditDetail({
    state: "cancelled",
    delivery_run_id: row.delivery_run_id,
    cancel_reason: reason,
  });
  if (!sameAutoEditProjection(prev, next)) {
    emitProposalAutoEditChanged(db, now, row.proposal_id);
  }
  if (row.continuation_request_id) {
    const req = getRequestRow(db, row.owner_id, row.continuation_request_id);
    if (req && req.state === "queued") {
      stopQueuedRequest(db, now, req, false);
    }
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
  const active = stmt(db, `
    SELECT * FROM director_continuations
    WHERE conversation_id = ? AND owner_id = ?
      AND state IN ('armed_on_proposal', 'waiting_for_run', 'enqueued', 'running')
  `).all(input.conversationId, input.ownerId) as ContinuationRow[];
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
    SELECT o.id, o.state, o.output_blob_id, b.purged_at
    FROM production_operations o
    LEFT JOIN production_blobs b ON b.id = o.output_blob_id AND b.owner_id = ?
    WHERE o.run_id = ?
  `).all(ownerId, runId) as Array<{ id: string; state: string; output_blob_id: string | null; purged_at: string | null }>;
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
      const latest = opAttempts.at(-1);
      const receipt = latest ? attemptOutput(db, latest.id) : undefined;
      const qc = receipt?.detail ? parseFinishingQcReceipt(receipt.detail) : null;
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
  if (!source) {
    return failGuard("invalid_source_message");
  }
  if (!source.facts?.delegated) {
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
  // 直接读真实原消息全文，确保尾部强约束不被截断。
  const originalRequestText = sourceMessage.text;
  const promptText = isPartialFailureRecovery
    ? [
        `[frame-system-continuation] 批次运行部分失败/拒单后的受控恢复接续（非用户新发言，不代表新的付费、隐私或内容认可）。`,
        `绑定作品 workId=${cont.work_id}，触发运行 runId=${run.id}（state=failed，已保留 ${recoveryFacts.succeededCount} 项成功产出，${recoveryFacts.failedCount} 项失败，${recoveryFacts.unsubmittedCount} 项未提交），原提案 proposalId=${cont.proposal_id}，原委托消息 sourceMessageId=${cont.source_message_id}。`,
        `原委托全文：${originalRequestText}`,
        `请先调用 read_run(runId="${run.id}") 核对 continuity.preservedOutputs、continuity.replaceableGaps（含失败/未提交原因与 sameWorkAlternatives）和本次允许清单 allowedAssets：`,
        `1) 严禁悄悄重发付费生成、严禁调 prepare_production/换源/跨作品，严禁用黑屏或空白画面填补缺口。`,
        `2) 若原范围内已保留原片与预先授权候选足以如实完成当前剪辑目标，可仅用允许清单内素材调用免费本地 render_project 或 edit_video(action="direct") 完成续剪，并向用户清楚说明采用了哪些已有素材、哪些镜头失败/未提交。`,
        `3) 若现有已授权素材不足以如实补齐缺口，不要硬凑空洞成片，直接向用户汇报已保留的原片、失败/未提交原因、现有候选替代方案及可操作的下一步等待用户确认。`,
      ].join("\n")
    : [
        `[frame-system-continuation] 原片获授权完成后由系统发起的受控续剪（非用户新发言，不代表新的付费、隐私或内容认可）。`,
        `绑定作品 workId=${cont.work_id}，触发运行 runId=${run.id}，原提案 proposalId=${cont.proposal_id}，原委托消息 sourceMessageId=${cont.source_message_id}。`,
        `原委托全文：${originalRequestText}`,
        `请先调用 read_run(runId="${run.id}")（必要时配合 read_proposal / read_work）核对已产出的真实媒体、准确时长与 continuity.qualityWarnings，仅使用本次运行产出与本委托冻结的合法素材，调用免费本地 render_project 或 edit_video(action="direct") 完成混剪并简短交付。`,
        ...(recoveryFacts.qcWarningCount > 0
          ? [`注意：本次运行存在 ${recoveryFacts.qcWarningCount} 条质量提醒（见 continuity.qualityWarnings），须如实评估并在交付或下一步建议中明确告知用户，严禁隐瞒质量问题、悄悄重发或用空白填补。`]
          : []),
        `若原委托涉及需用户单独确认的配音/字幕或正式审阅认可，绝不伪造确认或丢弃要求：保留已就绪素材并向用户给出清晰可恢复的下一步。严禁调用 prepare_production、换源、新增费用、confirm_review、edit_video(patch/suggest) 或跨作品操作。`,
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
  const evaluation = evaluateLaterUserMessages(db, cont);
  if (evaluation.effect === "cancel") {
    cancelContinuationRowAndNotify(db, now, cont, evaluation.reason);
    return "cancelled";
  }
  if (evaluation.effect === "defer") {
    return "defer";
  }
  return "ready";
}

/**
 * 在任一普通请求进入终态（finalizeTurn / stopQueuedRequest）同一事务内复核同会话活跃接续：
 * - 若该请求给某接续绑定的作品新建了提案、修订或生产单（或存在更早取消信号），立即撤销该接续并推 proposal.changed；
 * - 若该请求无同作品产出、且队列中已无其他待观察普通用户请求，且某 waiting_for_run 接续的触发运行已终结，立即补入队；
 * - 返回是否新入队了接续请求（便于调用方在循环外按需唤醒 runner）。
 */
export function recheckContinuationsAfterRequestTerminal(
  db: AgentDatabase,
  now: string,
  conversationId: string,
  ownerId: string,
  finishedRequestId: string,
): boolean {
  if (!hasContinuationTable(db)) return false;
  const rows = stmt(db, `
    SELECT * FROM director_continuations
    WHERE conversation_id = ? AND owner_id = ?
      AND state IN ('armed_on_proposal', 'waiting_for_run', 'enqueued')
      AND COALESCE(continuation_request_id, '') <> ?
  `).all(conversationId, ownerId, finishedRequestId) as ContinuationRow[];
  let enqueuedAny = false;
  for (const cont of rows) {
    const evaluation = evaluateLaterUserMessages(db, cont);
    if (evaluation.effect === "cancel") {
      cancelContinuationRowAndNotify(db, now, cont, evaluation.reason);
      continue;
    }
    if (evaluation.effect === "defer") continue;
    if (cont.state === "waiting_for_run") {
      if (tryEnqueueTerminalWaitingContinuation(db, now, cont)) {
        enqueuedAny = true;
      }
    }
  }
  return enqueuedAny;
}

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
      const evaluation = evaluateLaterUserMessages(db, cont);
      if (evaluation.effect === "cancel") cancelContinuationRowAndNotify(db, now, cont, evaluation.reason);
    }

    const waiting = stmt(db, "SELECT * FROM director_continuations WHERE state = 'waiting_for_run' AND run_id IS NOT NULL")
      .all() as ContinuationRow[];
    for (const cont of waiting) {
      const evaluation = evaluateLaterUserMessages(db, cont);
      if (evaluation.effect === "cancel") {
        cancelContinuationRowAndNotify(db, now, cont, evaluation.reason);
        continue;
      }
      // 存在排队中的普通聊天请求时暂不抢跑入队，待该请求跑完由 finalizeTurn 统一复核并唤醒。
      if (evaluation.effect === "defer") continue;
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
      const evaluation = evaluateLaterUserMessages(db, cont);
      if (evaluation.effect === "cancel") {
        cancelContinuationRowAndNotify(db, now, cont, evaluation.reason);
        continue;
      }
      // 即便存在 defer，也唤醒队列：claimNextRequest 会把该接续顺延到待执行普通用户请求之后，绝不死锁。
      toKick.add(cont.conversation_id);
    }
  }).immediate();
  return [...toKick];
}

export function getContinuationForRequest(db: AgentDatabase, requestId: string): ContinuationRow | undefined {
  if (!hasContinuationTable(db)) return undefined;
  return stmt(db, "SELECT * FROM director_continuations WHERE continuation_request_id = ?")
    .get(requestId) as ContinuationRow | undefined;
}

export function toActiveContinuationContext(row: ContinuationRow): ActiveContinuationContext {
  return {
    continuationId: row.id,
    workId: row.work_id,
    sourceRequestId: row.source_request_id,
    sourceMessageId: row.source_message_id,
    proposalId: row.proposal_id,
    triggerRunId: row.run_id!,
    delegation: JSON.parse(row.delegation_json) as ContinuationDelegationPayload,
  };
}

/** ConversationRunner 领取接续请求后进入 running；若期间已被取消则拒绝执行，若存在更早的在途待观察用户请求则保持 enqueued 延后。 */
export function startContinuationTurn(db: AgentDatabase, now: string, requestId: string): ContinuationRow | null {
  const row = getContinuationForRequest(db, requestId);
  if (!row) return null;
  if (row.state !== "enqueued") return null;
  const contSeq = continuationRequestQueueSeq(db, row);
  const evaluation = evaluateLaterUserMessages(db, row, contSeq !== undefined ? { ignoreQueuedAfterSeq: contSeq } : undefined);
  if (evaluation.effect === "cancel") {
    const changed = stmt(db, "UPDATE director_continuations SET state='cancelled', cancel_reason=?, updated_at=? WHERE id=? AND state='enqueued'")
      .run(evaluation.reason, now, row.id);
    if (changed.changes === 1) emitProposalAutoEditChanged(db, now, row.proposal_id);
    return null;
  }
  if (evaluation.effect === "defer") {
    return null;
  }
  const changed = stmt(db, `
    UPDATE director_continuations
    SET state = 'running', updated_at = ?
    WHERE id = ? AND state = 'enqueued'
  `).run(now, row.id);
  return changed.changes === 1 ? { ...row, state: "running", updated_at: now } : null;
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
  const row = stmt(db, `
    SELECT id, proposal_id, state, delivery_run_id, cancel_reason FROM director_continuations
    WHERE continuation_request_id = ? AND state IN ('enqueued', 'running')
  `).get(requestId) as Pick<ContinuationRow, "id" | "proposal_id" | "state" | "delivery_run_id" | "cancel_reason"> | undefined;
  if (!row) return;
  const prev = mapContinuationToAutoEditDetail(row);
  const changed = stmt(db, `
    UPDATE director_continuations
    SET state = 'failed', cancel_reason = 'interrupted_on_restart', updated_at = ?
    WHERE id = ? AND state IN ('enqueued', 'running')
  `).run(now, row.id);
  if (changed.changes === 1) {
    const next = mapContinuationToAutoEditDetail({
      state: "failed",
      delivery_run_id: row.delivery_run_id,
      cancel_reason: "interrupted_on_restart",
    });
    if (!sameAutoEditProjection(prev, next)) {
      emitProposalAutoEditChanged(db, now, row.proposal_id);
    }
  }
}

export function recordContinuationDeliveryRun(db: AgentDatabase, now: string, continuationId: string, deliveryRunId: string): void {
  const row = stmt(db, "SELECT proposal_id, state, delivery_run_id FROM director_continuations WHERE id = ?")
    .get(continuationId) as Pick<ContinuationRow, "proposal_id" | "state" | "delivery_run_id"> | undefined;
  if (!row || row.delivery_run_id) return;
  const changed = stmt(db, `
    UPDATE director_continuations
    SET delivery_run_id = ?, updated_at = ?
    WHERE id = ? AND delivery_run_id IS NULL
  `).run(deliveryRunId, now, continuationId);
  if (changed.changes === 1) {
    emitProposalAutoEditChanged(db, now, row.proposal_id);
  }
}

export function listActiveContinuationsForConversation(db: AgentDatabase, ownerId: string, conversationId: string): {
  id: string;
  workId: string;
  proposalId: string;
  runId: string | null;
  state: ContinuationState;
  targetDurationSeconds: number | null;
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
  return rows.map(row => ({
    id: row.id,
    workId: row.work_id,
    proposalId: row.proposal_id,
    runId: row.run_id,
    state: row.state,
    targetDurationSeconds: (JSON.parse(row.delegation_json) as ContinuationDelegationPayload).targetDurationSeconds,
  }));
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
    throw new AgentToolError("AUTHORIZATION_REQUIRED", "自动接续已被取消或已结束，不能继续执行。");
  }
  const contSeq = continuationRequestQueueSeq(db, row);
  const evaluation = evaluateLaterUserMessages(db, row, contSeq !== undefined ? { ignoreQueuedAfterSeq: contSeq } : undefined);
  if (evaluation.effect === "cancel") {
    stmt(db, "UPDATE director_continuations SET state='cancelled', cancel_reason=? WHERE id=? AND state='running'")
      .run(evaluation.reason, row.id);
    throw new AgentToolError("AUTHORIZATION_REQUIRED", "用户已发出取消或新指令，自动接续已中止。");
  }
  return row;
}

function resolveContinuationAllowSet(
  db: AgentDatabase,
  cont: Pick<ContinuationRow, "run_id" | "delivery_run_id" | "delegation_json">,
  includeDeliveryRun: boolean,
): { allowedRevisions: Set<string>; allowedBlobs: Set<string> } {
  const delegation = JSON.parse(cont.delegation_json) as ContinuationDelegationPayload;
  const allowedRevisions = new Set<string>(delegation.allowedRevisionIds ?? []);
  const allowedBlobs = new Set<string>(delegation.allowedBlobIds ?? []);
  const runIds = [
    ...(cont.run_id ? [cont.run_id] : []),
    ...(includeDeliveryRun && cont.delivery_run_id ? [cont.delivery_run_id] : []),
  ];
  for (const runId of runIds) {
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
  // 历史未显式记录 requiresSubtitles 或显式为 false 一律保守拒绝，缺省绝不新增字幕授权。
  if (!delegation || delegation.requiresSubtitles !== true) return null;
  const sourceMsg = readSourceMessageFacts(db, cont);
  if (!sourceMsg?.facts?.delegated || !sourceMsg.facts.requiresSubtitles) {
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
  for (const op of succeededOps) {
    const spec = JSON.parse(op.spec_json) as { kind?: string };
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
  // 仅在触发运行产出唯一可证语音修订时启用；多条歧义或无语音产出保守返回 null。
  if (speechOutputs.length !== 1) return null;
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
    subtitleSource?: RevisionRef;
    activate?: boolean;
    editAction?: "read" | "suggest" | "revise" | "direct" | "recut" | "patch";
    isLocalRenderAdmission?: boolean;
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

  // 受控例外：仅当本轮真实委托明确要求同步字幕且触发运行成功产出唯一配音修订时，
  // 准许对触发运行的该确切语音修订复用本地 create_subtitles（至多一次幂等，未确认，绝不扩大其他工具或素材范围）。
  if (toolName === "create_subtitles") {
    if (!options?.workId || options.workId !== cont.work_id) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "自动接续生成同步字幕严格绑定原作品，不能跨作品操作。");
    }
    const handoff = resolveContinuationSpeechSubtitleTarget(db, cont);
    if (!handoff) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "本次自动接续未获同步字幕授权或触发运行无唯一成功配音修订，禁止调用字幕生成。");
    }
    const src = options.subtitleSource;
    if (!src || src.artifactId !== handoff.source.artifactId || src.revisionId !== handoff.source.revisionId) {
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

  // Fail-closed 白名单：凡不在接续最小工具集内的业务工具（含付费、封存、交付草稿、跨会话检索、审批、外呼等）一律硬拦。
  if (!CONTINUATION_ACTIVE_TOOL_SET.has(toolName)) {
    throw new AgentToolError(
      "AUTHORIZATION_REQUIRED",
      toolName === "prepare_production"
        ? "自动接续阶段仅允许基于已有产出做本地免费混剪与交付，不能重新发起付费提案、换源或新增费用。"
        : toolName === "confirm_review" || toolName === "record_work_feedback"
          ? "自动接续不能伪造用户审阅认可、定稿或反馈。"
          : toolName === "publish_project"
            ? "自动接续阶段仅允许本地免费音视频混剪，禁止封存或修改代码工程。"
            : toolName === "deliver_artifacts"
              ? "自动接续只能通过免费本地混剪（render_project / edit_video direct）交付成片，不能使用 deliver_artifacts 写入或覆盖草稿。"
              : "自动接续阶段仅允许读取本次绑定运行/提案/作品与允许清单内素材，并在原作品内完成本地免费混剪与交付，禁止该操作。",
    );
  }

  if (toolName === "read_run") {
    const runId = options?.runId;
    const allowedRun = runId !== undefined && (runId === cont.run_id || (cont.delivery_run_id !== null && runId === cont.delivery_run_id));
    if (!allowedRun) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "自动接续仅允许读取本次绑定的运行记录，不能读取其他运行或跨作品记录。");
    }
    return cont;
  }

  if (toolName === "read_proposal") {
    if (!options?.proposalId || options.proposalId !== cont.proposal_id) {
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
    return cont;
  }

  // render_project 强约束：仅限本作品、draft 新建剪辑草稿、无 reviewInputs、非 code_project、不覆盖既有草稿、单次交付、全部输入严格落入白名单。
  if (!options?.workId || options.workId !== cont.work_id) {
    throw new AgentToolError("TARGET_SCOPE_MISMATCH", "自动接续严格绑定原作品，不能跨作品操作。");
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
  if (options.overwritesExistingDraft) {
    throw new AgentToolError("AUTHORIZATION_REQUIRED", "自动接续必须新建剪辑草稿，禁止覆盖已有或未受理草稿修订。");
  }
  if (options.hasParentRun) {
    throw new AgentToolError("AUTHORIZATION_REQUIRED", "自动接续不能改写或继承既有成片运行。");
  }
  if (options.isLocalRenderAdmission && cont.delivery_run_id !== null) {
    throw new AgentToolError("RUN_BUSY", "本次自动接续已提交过本地成片混剪，不能重复发起多次渲染。");
  }

  // 严格资产白名单校验：仅允许本次获授权触发运行的产出 + 委托冻结时登记的同 owner/同会话/本作品合法修订与 blob；
  // 杜绝跨作品、跨账号、同作品未授权新旧版/私有草稿串入接续混剪。
  if (options.inputRevisionIds?.length || options.inputBlobIds?.length || options.musicCandidateIds?.length) {
    const { allowedRevisions, allowedBlobs } = resolveContinuationAllowSet(db, cont, false);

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

  return cont;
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
