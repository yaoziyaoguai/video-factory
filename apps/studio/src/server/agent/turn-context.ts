import { stmt, type AgentDatabase } from "./db.js";
import type { RequestRow } from "./conversation-store.js";
import { projectProposal, productionAudioFacts, type AudioInputs, type ProposalRow } from "./artifact-store.js";
import { parseStoredQuery } from "./material-store.js";
import type { MaterialBatchIndexItem, ProductionSpec } from "../../shared/agent/generated/contracts.js";

import { contextIndexColumns, contextProductionIndex, type ContextIndexRow } from "./production-index.js";
import { enabledStockServices } from "./stock-providers.js";
import { readDirectorContextForTurn, type DirectorWorkView } from "./director/work-memory.js";
import { batchReadProposalAutoEditDetails } from "./director/continuation.js";
import { MAX_SINGLE_RENDER_DURATION_SECONDS } from "./media-outbound-gateway.js";
import { resolveTurnEffectiveInstructionFacts } from "./director/turn-work-scope.js";
import type {
  GenerationExclusionTrack,
  InstructionFactScopeTarget,
  NewerTightenReason,
  TurnRenderWaitDecision,
} from "./instruction-facts.js";

export type { NewerTightenReason };

export const confirmationWorkQuery = `SELECT work_id FROM (
  SELECT work_id FROM work_review_confirmations WHERE subject_scope='work_item' AND source_kind='user_message' AND source_id=@sourceId
  UNION ALL SELECT work_id FROM work_stage_confirmations WHERE source_kind='user_message' AND source_id=@sourceId
) LIMIT 1`;

type ContextMessage = { references_json: string; target_json: string | null; feedback_json: string | null;
  library_selections_json: string | null; review_context_json: string | null; review_confirmation_json: string | null };

export type TurnStopPoint =
  | "none"
  | "delivery_closed"
  | "corrupt_facts_blocked"
  | "newer_stop_or_tightened"
  | "stopped_or_cancelled"
  | "watch_only"
  | "plain_review_approval_pause"
  | "raw_clips_only"
  | "speech_proposal_only"
  | "wait_subtitle_confirmation"
  | "wait_general_confirmation";

/** 写入 [frame-current-state].turnAuthorization 的简短可行动停点与边界摘要（严禁外泄原文、摘要或解析版本）。 */
export interface TurnAuthorizationGuidance {
  stopPoint: TurnStopPoint;
  reason: string | null;
  delegatedFullFilm: boolean;
  requiresSubtitles: boolean;
  requestedDurationSeconds: number | null;
  singleRenderMaxSeconds: typeof MAX_SINGLE_RENDER_DURATION_SECONDS;
  forbidPaid: boolean;
  forbidNewGeneration: boolean;
  excludedGenerationTracks: GenerationExclusionTrack[];
  explicitFlowEdit: boolean;
  tightenedByNewerUnconsumed: boolean;
}

export interface TurnAuthorizationState {
  consumedTexts: string[];
  newerUnconsumedTexts: string[];
  consumedExplicitWorkIds: (string | null)[];
  factsCorrupt: boolean;
  explicitStopOrCancel: boolean;
  rawClipsOnly: boolean;
  watchOnly: boolean;
  renderWaitDecision: TurnRenderWaitDecision;
  newerTightenReason: NewerTightenReason;
  forbidPaid: boolean;
  forbidNewGeneration: boolean;
  excludedGenerationTracks: GenerationExclusionTrack[];
  explicitFlowEdit: boolean;
  allowPureSpeechProposal: boolean;
  guidance: TurnAuthorizationGuidance;
}

const TRACK_LABELS: Record<GenerationExclusionTrack, string> = {
  video: "视频",
  image: "图片",
  speech: "配音",
  music: "配乐",
};

/**
 * 直接消费 resolveTurnEffectiveInstructionFacts 的唯一 SQL 归集与有效指令事实，
 * 仅做停点与指引投影，供工具门控与 Pi [frame-current-state] 共用零漂移边界。
 */
export function collectTurnAuthorizationState(
  db: AgentDatabase,
  request: Pick<RequestRow, "id" | "owner_id" | "conversation_id" | "message_id" | "text" | "target_json" | "delivery_closed">,
  actionSourceMessageId: string | null | undefined,
  options?: { includeNewerUnconsumed?: boolean; targetScope?: InstructionFactScopeTarget },
): TurnAuthorizationState {
  const resolved = resolveTurnEffectiveInstructionFacts(
    db,
    { ownerId: request.owner_id, conversationId: request.conversation_id },
    {
      requestId: request.id,
      ...(actionSourceMessageId ? { actionSourceMessageId } : {}),
      ...(options?.targetScope ? { targetScope: options.targetScope } : {}),
      ...(options?.includeNewerUnconsumed !== undefined ? { includeNewerUnconsumed: options.includeNewerUnconsumed } : {}),
      allowMissingInitialRow: true,
      requestFallback: request,
    },
  );
  const f = resolved.facts;
  const {
    factsCorrupt,
    explicitStopOrCancel,
    rawClipsOnly,
    watchOnly,
    renderWaitDecision,
    newerTightenReason,
    forbidPaid,
    forbidNewGeneration,
    excludedGenerationTracks: excludedList,
    explicitFlowEdit,
    allowPureSpeechProposal,
    delegatedFullFilm,
    requiresSubtitles,
    requestedDurationSeconds,
    plainReviewApprovalPause: plainApprovePause,
  } = f;

  const deliveryClosed = request.delivery_closed === 1;
  const durationLimitNote = requestedDurationSeconds !== null && requestedDurationSeconds > MAX_SINGLE_RENDER_DURATION_SECONDS
    ? ` 目标总长 ${requestedDurationSeconds} 秒超出单次本地渲染 ${MAX_SINGLE_RENDER_DURATION_SECONDS} 秒硬上限，严禁虚称单次渲染可超过 ${MAX_SINGLE_RENDER_DURATION_SECONDS} 秒（须如实说明硬边界并分段产出或待用户确认缩短至 ≤${MAX_SINGLE_RENDER_DURATION_SECONDS} 秒）。`
    : "";

  const canDoPureSpeechOnly =
    watchOnly && allowPureSpeechProposal && !forbidNewGeneration && !excludedList.includes("speech");
  let stopPoint: TurnStopPoint = "none";
  let reason: string | null = null;
  if (deliveryClosed) {
    stopPoint = "delivery_closed";
    reason = "本请求已完成正式交付，写入、渲染与提案入口已关闭，请等待用户新消息。";
  } else if (factsCorrupt) {
    stopPoint = "corrupt_facts_blocked";
    reason = "用户指令授权事实损坏或不可验证，已保守阻止写入、渲染与提案，严禁按历史文本重算放权。";
  } else if (newerTightenReason === "stop_or_cancel" || newerTightenReason === "watch_only") {
    stopPoint = "newer_stop_or_tightened";
    reason = newerTightenReason === "watch_only"
      ? "收到新补充要求只看或先别修改，已收紧渲染与提案权限，请先汇报结论并等待授权。"
      : "收到新补充的停止或取消指令，已暂停写入、渲染与制作，请按最新消息处理。";
  } else if (explicitStopOrCancel) {
    stopPoint = "stopped_or_cancelled";
    reason = "本轮用户明确要求停止、取消或暂缓当前操作，已暂停写入、渲染与制作提案，请先停手并等待用户新回合指令。";
  } else if (newerTightenReason === "raw_clips_only") {
    stopPoint = "raw_clips_only";
    reason = "收到新补充要求只出原片、不做自动剪辑成片，已暂缓本地渲染；请仅准备或交付原片后停等后续剪辑指令。";
  } else if (newerTightenReason === "wait_general" && canDoPureSpeechOnly) {
    stopPoint = "speech_proposal_only";
    reason = `收到新补充要求暂缓渲染，本轮仅允许先准备配音提案（prepare_production kind="speech"），严禁本地渲染或剪辑。${durationLimitNote}`.trim();
  } else if (newerTightenReason !== null) {
    stopPoint = "newer_stop_or_tightened";
    reason = newerTightenReason === "wait_subtitle"
      ? "收到新补充要求先确认字幕，已暂缓本地渲染，请先展示最新字幕等待重新确认。"
      : "收到新补充要求先确认方案或暂不出片，已暂缓本地渲染，请先汇报方案等待确认。";
  } else if (plainApprovePause) {
    stopPoint = "plain_review_approval_pause";
    reason = "本轮仅为普通认可，不新增制作或渲染授权，记录认可后请暂停等待用户明确指示下一步。";
  } else if (canDoPureSpeechOnly) {
    stopPoint = "speech_proposal_only";
    reason = `本轮先做配音提案并暂缓本地渲染：请直接用 prepare_production 提交 kind="speech" 提案（勿先调 deliver_artifacts 关窗），严禁本地渲染或剪辑。${durationLimitNote}`.trim();
  } else if (watchOnly) {
    stopPoint = "watch_only";
    reason = "本轮明确只看、仅诊断或先别修改，禁止渲染、剪辑草稿、封存或准备制作提案，请先汇报结论并等待授权。";
  } else if (rawClipsOnly) {
    stopPoint = "raw_clips_only";
    reason = "本轮明确只要原片、不做自动剪辑成片，请仅交付或准备原片后停等后续剪辑指令。";
  } else if (renderWaitDecision.kind === "general") {
    stopPoint = "wait_general_confirmation";
    reason = "本轮明确要求先确认方案或暂不出片，禁止立即本地渲染或生成剪辑草稿，请先汇报切点与方案等待确认。";
  } else if (renderWaitDecision.kind === "subtitle_only") {
    stopPoint = "wait_subtitle_confirmation";
    reason = renderWaitDecision.renderContinuationAuthorized
      ? `本轮需先确认字幕，字幕经工作台认可后已授权继续本地渲染交付；未认可前请暂停渲染并展示待审字幕。${durationLimitNote}`.trim()
      : "本轮需先向用户展示待审字幕等待确认，暂缓本地渲染；普通认可不新增渲染授权。";
  } else if (delegatedFullFilm) {
    reason = `已获完整成片明确委托，材料齐全时直接推进当前已授权步骤，勿重复索要已授权限或先发空计划。${durationLimitNote}`.trim();
  } else if (forbidNewGeneration) {
    reason = `本轮明确仅剪旧片或禁止新生成，请优先复用已有素材本地剪辑，禁止提交新生成提案。${durationLimitNote}`.trim();
  } else if (forbidPaid) {
    reason = `本轮明确禁止追加付费或消耗额外积分，禁止提交付费/积分提案。${durationLimitNote}`.trim();
  } else if (excludedList.length > 0) {
    reason = `本轮仅排除生成${excludedList.map(t => TRACK_LABELS[t]).join("、")}轨，其他已授权轨道与本地剪辑不受影响。${durationLimitNote}`.trim();
  } else if (durationLimitNote) {
    reason = durationLimitNote.trim();
  }

  return {
    consumedTexts: resolved.consumedTexts,
    newerUnconsumedTexts: resolved.newerUnconsumedTexts,
    consumedExplicitWorkIds: f.inScopeConsumedExplicitWorkIds,
    factsCorrupt,
    explicitStopOrCancel,
    rawClipsOnly,
    watchOnly,
    renderWaitDecision,
    newerTightenReason,
    forbidPaid,
    forbidNewGeneration,
    excludedGenerationTracks: excludedList,
    explicitFlowEdit,
    allowPureSpeechProposal,
    guidance: {
      stopPoint,
      reason,
      delegatedFullFilm,
      requiresSubtitles,
      requestedDurationSeconds,
      singleRenderMaxSeconds: MAX_SINGLE_RENDER_DURATION_SECONDS,
      forbidPaid,
      forbidNewGeneration,
      excludedGenerationTracks: excludedList,
      explicitFlowEdit,
      tightenedByNewerUnconsumed: newerTightenReason !== null,
    },
  };
}

export function readTurnEnvelope(db: AgentDatabase, requestId: string, sourceId: string, epoch: number) {
  const row = stmt(db, `SELECT r.id,r.owner_id,r.conversation_id,r.message_id,r.text AS request_text,r.target_json AS request_target,r.delivery_closed,
      m.references_json,m.target_json,m.feedback_json,m.library_selections_json,m.review_context_json,m.review_confirmation_json,${contextIndexColumns},
      (SELECT json_group_array(json_object('id',service_id,'enabled',json_extract(config_json,'$.enabled'),'configured',api_key IS NOT NULL))
        FROM free_service_settings) AS services,
      (${confirmationWorkQuery}) AS confirmed_work,
      (SELECT json_group_array(DISTINCT proposal_id) FROM tool_invocations
        WHERE request_id=r.id AND proposal_id IS NOT NULL) AS prepared,
      (SELECT json_group_array(DISTINCT l.artifact_id) FROM production_input_locks l
        JOIN production_runs run ON run.id=l.run_id WHERE run.conversation_id=r.conversation_id) AS locks,
      (SELECT json_group_array(json_object('work',p.work_id,'source_key',p.source_key,'path',p.path))
        FROM library_input_preparations p JOIN works w ON w.id=p.work_id WHERE w.conversation_id=r.conversation_id) AS inputs,
      (SELECT json_group_array(json_object('batchId',id,'requestId',request_id,'messageId',message_id,
        'query',query_json,'retrievedAt',retrieved_at,'resultCount',json_array_length(results_json))) FROM
        (SELECT id,request_id,message_id,query_json,retrieved_at,results_json FROM material_search_batches
         WHERE conversation_id=r.conversation_id ORDER BY created_at DESC,rowid DESC LIMIT 100)) AS batches,
      (SELECT json_group_array(json_object('id',id,'workId',work_id,'proposalId',proposal_id,'runId',run_id,'state',state,'delegationJson',delegation_json)) FROM
        (SELECT id,work_id,proposal_id,run_id,state,delegation_json FROM director_continuations
         WHERE owner_id=r.owner_id AND conversation_id=r.conversation_id
           AND state IN ('armed_on_proposal','waiting_for_run','enqueued','running')
         ORDER BY created_at DESC LIMIT 10)) AS active_continuations,
      (EXISTS (SELECT 1 FROM director_work_memory WHERE owner_id=r.owner_id AND conversation_id=r.conversation_id)
       OR EXISTS (SELECT 1 FROM production_runs WHERE owner_id=r.owner_id AND conversation_id=r.conversation_id AND state='succeeded')
       OR EXISTS (SELECT 1 FROM artifacts a JOIN artifact_revisions ar ON ar.id=a.head_revision_id
         WHERE a.owner_id=r.owner_id AND a.conversation_id=r.conversation_id
           AND ar.origin_kind IN ('user_upload','library_import') AND json_extract(ar.content_json,'$.format')='media')
       OR EXISTS (SELECT 1 FROM material_search_batches WHERE owner_id=r.owner_id AND conversation_id=r.conversation_id)) AS has_director_data
    FROM requests r JOIN messages m ON m.id=@sourceId AND m.conversation_id=r.conversation_id
    WHERE r.id=@requestId AND r.execution_epoch=@epoch AND r.state='running' AND r.stop_requested=0`)
    .get({ requestId, sourceId, epoch }) as (ContextMessage & ContextIndexRow & Pick<RequestRow, "id" | "owner_id" | "message_id" | "delivery_closed"> &
      { conversation_id: string; services: string; request_text: string; request_target: string | null; confirmed_work: string | null; prepared: string; locks: string; inputs: string; batches: string; active_continuations: string; has_director_data: number }) | undefined;
  if (!row) return null;
  const activeContinuations = (JSON.parse(row.active_continuations) as {
    id: string; workId: string; proposalId: string; runId: string | null;
    state: "armed_on_proposal" | "waiting_for_run" | "enqueued" | "running"; delegationJson: string;
  }[]).map(item => {
    const parsedDelegation = JSON.parse(item.delegationJson) as {
      targetDurationSeconds?: number | null;
      requestedDurationSeconds?: number | null;
    };
    const targetDurationSeconds = parsedDelegation.targetDurationSeconds ?? null;
    return {
      id: item.id,
      workId: item.workId,
      proposalId: item.proposalId,
      runId: item.runId,
      state: item.state,
      targetDurationSeconds,
      requestedDurationSeconds: parsedDelegation.requestedDurationSeconds ?? targetDurationSeconds,
    };
  });
  const turnAuthorization = collectTurnAuthorizationState(
    db,
    {
      id: row.id,
      owner_id: row.owner_id,
      conversation_id: row.conversation_id,
      message_id: row.message_id,
      text: row.request_text,
      target_json: row.request_target,
      delivery_closed: row.delivery_closed,
    },
    sourceId,
  );
  return {
    request: { ...row, target_json: row.request_target }, message: row,
    productionIndex: contextProductionIndex(row, row.conversation_id),
    services: enabledStockServices(JSON.parse(row.services) as { id: string; enabled: boolean; configured: boolean }[]),
    confirmedWork: row.confirmed_work, prepared: JSON.parse(row.prepared) as string[], locks: JSON.parse(row.locks) as string[],
    inputs: JSON.parse(row.inputs) as { work: string; source_key: string; path: string }[],
    activeContinuations,
    turnAuthorization,
    hasDirectorData: Boolean(row.has_director_data),
    batches: (JSON.parse(row.batches) as (Omit<MaterialBatchIndexItem, "query"> & { query: string })[])
      .map(batch => ({ ...batch, query: parseStoredQuery(batch.query) })),
  };
}

// 只沿冻结提案实际用到的输入和更早的生产记录取声音证据。SQLite 在一次读取中递归，
// 后面的声音判断与制作索引、作品库共用 productionAudioFacts。
function batchAudioInputs(db: AgentDatabase, ownerId: string, conversationId: string, proposalIds: string[]): AudioInputs {
  const results = stmt(db, `WITH RECURSIVE specs(spec,ord) AS (
    SELECT p.spec_json,coalesce(r.rowid,9007199254740991) FROM json_each(@ids) k JOIN proposals p ON p.id=k.value
      LEFT JOIN production_runs r ON r.id=p.accepted_run_id WHERE p.conversation_id=@conversationId AND p.owner_id=@ownerId
    UNION
    SELECT s.spec_json,r.rowid FROM specs f JOIN json_each(f.spec,'$.operations') op JOIN json_each(op.value,'$.inputs') i
      LEFT JOIN artifact_revisions a ON a.id=json_extract(i.value,'$.revisionId') AND a.artifact_id=json_extract(i.value,'$.artifactId')
      JOIN production_operations o ON o.output_blob_id=coalesce(json_extract(i.value,'$.blobId'),json_extract(a.content_json,'$.blobId'))
      JOIN production_runs r ON r.id=o.run_id AND r.rowid<f.ord AND (a.run_id IS NULL OR r.id=a.run_id)
      JOIN production_snapshots s ON s.id=r.snapshot_id WHERE r.owner_id=@ownerId
  ), inputs AS MATERIALIZED (
    SELECT DISTINCT json_extract(i.value,'$.blobId') AS blob,a.id AS rev,a.artifact_id,a.content_json,a.run_id
      FROM specs f JOIN json_each(f.spec,'$.operations') op JOIN json_each(op.value,'$.inputs') i
      LEFT JOIN artifact_revisions a ON a.id=json_extract(i.value,'$.revisionId') AND a.artifact_id=json_extract(i.value,'$.artifactId')
  ), blobs AS (SELECT coalesce(blob,json_extract(content_json,'$.blobId')) AS id FROM inputs)
  SELECT DISTINCT 'revision' AS kind,rev AS id,artifact_id AS parent,content_json AS value,run_id AS run,NULL AS ord FROM inputs WHERE rev IS NOT NULL
  UNION ALL SELECT 'duration',b.id,NULL,NULL,NULL,b.duration_ms FROM production_blobs b WHERE b.id IN (SELECT id FROM blobs)
  UNION ALL SELECT DISTINCT 'producer',o.id,o.output_blob_id,s.spec_json,r.id,r.rowid FROM specs f JOIN production_runs r ON r.rowid=f.ord
    JOIN production_snapshots s ON s.id=r.snapshot_id JOIN production_operations o ON o.run_id=r.id
    WHERE o.output_blob_id IN (SELECT id FROM blobs)`)
    .all({ ids: JSON.stringify(proposalIds), ownerId, conversationId }) as
      { kind: string; id: string; parent: string; value: string; run: string | null; ord: number | null }[];
  const revisions = new Map<string, { artifactId: string; content_json: string; run_id: string | null }>();
  const durations = new Map<string, number | null>();
  const producers = new Map<string, { id: string; run_id: string; run_order: number; spec_json: string }[]>();
  for (const row of results) {
    if (row.kind === "revision") revisions.set(row.id, { artifactId: row.parent, content_json: row.value, run_id: row.run });
    if (row.kind === "duration") durations.set(row.id, row.ord);
    if (row.kind === "producer") {
      const list = producers.get(row.parent) ?? [];
      list.push({ id: row.id, run_id: row.run!, run_order: row.ord!, spec_json: row.value });
      producers.set(row.parent, list);
    }
  }
  return {
    revision: (artifactId, revisionId) => { const row = revisions.get(revisionId); return row?.artifactId === artifactId ? row : undefined; },
    duration: blobId => durations.get(blobId) ?? null,
    producers: (blobId, before, runId) => (producers.get(blobId) ?? []).filter(p => p.run_order < before && (runId === null || p.run_id === runId)),
  };
}

export function referencedTurnProposals(db: AgentDatabase, ownerId: string, conversationId: string, ids: string[]) {
  if (ids.length === 0) return [];
  const rows = stmt(db, `SELECT p.*,r.rowid AS accepted_ordinal FROM json_each(?) k JOIN proposals p ON p.id=k.value
    LEFT JOIN production_runs r ON r.id=p.accepted_run_id WHERE p.owner_id=? AND p.conversation_id=? ORDER BY k.key`)
    .all(JSON.stringify(ids), ownerId, conversationId) as (ProposalRow & { accepted_ordinal: number | null })[];
  const proposals = rows.map(row => {
    const spec = JSON.parse(row.spec_json) as ProductionSpec;
    const final = spec.operations.find(op => op.operationId === spec.finalOutput.operationId);
    return { row, spec, mixed: final?.kind === "render" && final.parameters.assembly === "mixed_concat" };
  });
  const mixedIds = proposals.filter(p => p.mixed).map(p => p.row.id);
  const audio = mixedIds.length ? batchAudioInputs(db, ownerId, conversationId, mixedIds) : undefined;
  const autoEdits = batchReadProposalAutoEditDetails(db, proposals.map(p => ({ id: p.row.id, state: p.row.state })));
  return proposals.map(({ row, spec, mixed }) => projectProposal(row, spec,
    mixed ? productionAudioFacts(db, spec, row.accepted_ordinal ?? Number.MAX_SAFE_INTEGER, audio).audioSummary : undefined, null, autoEdits.get(row.id)));
}

export function readTurnDirectorContext(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  editingWorkId: string | null,
  enabledFreeKinds: readonly string[] = [],
  contextWindow?: number,
): { activeWork: DirectorWorkView } | null {
  return readDirectorContextForTurn(db, ownerId, conversationId, editingWorkId, enabledFreeKinds, contextWindow);
}
