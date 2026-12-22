import type { MediaOutboundPolicy } from "../../shared/agent/generated/contracts.js";
import { DEFAULT_MEDIA_OUTBOUND_POLICY, isMediaOutboundPolicy } from "./conversation-store.js";
import { stmt, type AgentDatabase } from "./db.js";
import { AgentError, AgentToolError } from "./errors.js";

// 唯一确定性媒体出站权限网关（零自然语言猜测正则）：
// 规则 A：local_only 物理零外发（无条件禁止画面与转写外发）。
// 规则 B：allow_bound_model 严守 ownerId/conversationId/boundWorkId 归属边界；
//   当轮已消费消息挂载的 uploads_json、UI 选择器勾选（library_selections_json + references_json 精确匹配）
//   与本会话作品自身产出的非 library_import 修订直接放行；后台跨会话 import_library_asset 未勾选则拒绝。

export interface TimeRangeMs {
  startMs: number;
  endMs: number;
}

export const MAX_SINGLE_RENDER_DURATION_SECONDS = 120 as const;

export interface RequestMediaOutboundPolicyScope {
  ownerId: string;
  conversationId: string;
  requestId?: string | null;
}

export interface MediaOutboundAccessParams extends RequestMediaOutboundPolicyScope {
  artifactId?: string | null;
  revisionId?: string | null;
  boundWorkId?: string | null;
  actionSourceMessageId?: string | null;
}

export type MediaOutboundDenyReason =
  | "local_only_policy"
  | "cross_session_library_import_unconfirmed";

export interface MediaOutboundAccessDecision {
  policy: MediaOutboundPolicy;
  localOnly: boolean;
  visualAllowed: boolean;
  transcriptAllowed: boolean;
  reason?: MediaOutboundDenyReason;
}

interface TargetRevisionRow {
  artifact_id: string;
  revision_id: string;
  owner_id: string;
  conversation_id: string;
  work_id: string | null;
  origin_kind: string;
}

interface ConsumedMessageEvidenceRow {
  uploads_json: string | null;
  library_selections_json: string | null;
  references_json: string;
}

function parseJsonSafely(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function matchesRef(candidate: unknown, artifactId: string, revisionId: string): boolean {
  if (!candidate || typeof candidate !== "object") return false;
  const ref = candidate as { artifactId?: unknown; revisionId?: unknown };
  return ref.artifactId === artifactId && ref.revisionId === revisionId;
}

function hasExactUploadMount(uploadsJson: string | null, artifactId: string, revisionId: string): boolean {
  const parsed = parseJsonSafely(uploadsJson);
  return Array.isArray(parsed)
    && parsed.some(item => item && typeof item === "object" && matchesRef((item as { source?: unknown }).source, artifactId, revisionId));
}

function hasExactUiLibrarySelection(
  librarySelectionsJson: string | null,
  referencesJson: string,
  artifactId: string,
  revisionId: string,
): boolean {
  const selections = parseJsonSafely(librarySelectionsJson);
  if (!Array.isArray(selections) || selections.length === 0) return false;
  const refs = parseJsonSafely(referencesJson);
  const artifacts = refs && typeof refs === "object" && !Array.isArray(refs)
    ? (refs as { artifacts?: unknown }).artifacts
    : null;
  return Array.isArray(artifacts) && artifacts.some(entry => matchesRef(entry, artifactId, revisionId));
}

function resolveTargetRevision(
  db: AgentDatabase,
  params: Pick<MediaOutboundAccessParams, "ownerId" | "conversationId" | "artifactId" | "revisionId" | "boundWorkId">,
): TargetRevisionRow {
  let row: TargetRevisionRow | undefined;
  if (params.revisionId) {
    row = stmt(
      db,
      `SELECT a.id AS artifact_id, r.id AS revision_id, a.owner_id, a.conversation_id, a.work_id, r.origin_kind
       FROM artifact_revisions r JOIN artifacts a ON a.id = r.artifact_id WHERE r.id = ?`,
    ).get(params.revisionId) as TargetRevisionRow | undefined;
    if (row && params.artifactId && row.artifact_id !== params.artifactId) row = undefined;
  } else if (params.artifactId) {
    row = stmt(
      db,
      `SELECT a.id AS artifact_id, r.id AS revision_id, a.owner_id, a.conversation_id, a.work_id, r.origin_kind
       FROM artifacts a JOIN artifact_revisions r ON r.id = a.head_revision_id AND r.artifact_id = a.id WHERE a.id = ?`,
    ).get(params.artifactId) as TargetRevisionRow | undefined;
  }
  // 跨账号或不存在统一返回 NOT_FOUND，绝不泄漏存在性。
  if (!row || row.owner_id !== params.ownerId) {
    throw new AgentError("NOT_FOUND", "没有找到目标素材或修订。");
  }
  if (row.conversation_id !== params.conversationId) {
    throw new AgentToolError("TARGET_SCOPE_MISMATCH", "目标素材不属于当前会话，不能越界访问。");
  }
  if (params.boundWorkId && row.work_id !== null && row.work_id !== params.boundWorkId) {
    throw new AgentToolError("TARGET_SCOPE_MISMATCH", "目标素材归属于其他作品，不能跨作品外发或读取。");
  }
  return row;
}

function loadConsumedRequestMessages(
  db: AgentDatabase,
  params: Pick<MediaOutboundAccessParams, "ownerId" | "conversationId" | "requestId" | "actionSourceMessageId">,
): ConsumedMessageEvidenceRow[] {
  if (!params.requestId) return [];
  let maxSeq: number | null = null;
  if (params.actionSourceMessageId) {
    const actionMsg = stmt(
      db,
      "SELECT created_seq, state, role, request_id, conversation_id FROM messages WHERE id = ? AND owner_id = ?",
    ).get(params.actionSourceMessageId, params.ownerId) as
      | { created_seq: number; state: string; role: string; request_id: string | null; conversation_id: string }
      | undefined;
    if (
      !actionMsg || actionMsg.conversation_id !== params.conversationId
      || actionMsg.request_id !== params.requestId || actionMsg.role !== "user" || actionMsg.state === "queued"
    ) {
      return [];
    }
    maxSeq = actionMsg.created_seq;
  }
  const sql = maxSeq === null
    ? `SELECT uploads_json, library_selections_json, references_json FROM messages
       WHERE owner_id = ? AND conversation_id = ? AND request_id = ? AND role = 'user' AND state <> 'queued'
       ORDER BY created_seq ASC, rowid ASC`
    : `SELECT uploads_json, library_selections_json, references_json FROM messages
       WHERE owner_id = ? AND conversation_id = ? AND request_id = ? AND role = 'user' AND state <> 'queued' AND created_seq <= ?
       ORDER BY created_seq ASC, rowid ASC`;
  return (maxSeq === null
    ? stmt(db, sql).all(params.ownerId, params.conversationId, params.requestId)
    : stmt(db, sql).all(params.ownerId, params.conversationId, params.requestId, maxSeq)) as ConsumedMessageEvidenceRow[];
}

export function resolveRequestMediaOutboundPolicy(
  db: AgentDatabase,
  scope: RequestMediaOutboundPolicyScope,
): MediaOutboundPolicy {
  const conv = stmt(db, "SELECT media_outbound_policy FROM conversations WHERE id = ? AND owner_id = ?")
    .get(scope.conversationId, scope.ownerId) as { media_outbound_policy?: unknown } | undefined;
  if (!conv) throw new AgentError("NOT_FOUND", "没有找到这个会话。");
  if (scope.requestId) {
    const req = stmt(db, "SELECT conversation_id, media_outbound_policy FROM requests WHERE id = ? AND owner_id = ?")
      .get(scope.requestId, scope.ownerId) as { conversation_id: string; media_outbound_policy?: unknown } | undefined;
    if (!req) throw new AgentError("NOT_FOUND", "没有找到当前请求。");
    if (req.conversation_id !== scope.conversationId) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "请求与当前会话不匹配。");
    }
    return isMediaOutboundPolicy(req.media_outbound_policy) ? req.media_outbound_policy : DEFAULT_MEDIA_OUTBOUND_POLICY;
  }
  return isMediaOutboundPolicy(conv.media_outbound_policy) ? conv.media_outbound_policy : DEFAULT_MEDIA_OUTBOUND_POLICY;
}

export function checkMediaOutboundAccess(
  db: AgentDatabase,
  params: MediaOutboundAccessParams,
): MediaOutboundAccessDecision {
  const policy = resolveRequestMediaOutboundPolicy(db, params);
  const target = params.artifactId || params.revisionId ? resolveTargetRevision(db, params) : null;
  if (policy === "local_only") {
    return { policy, localOnly: true, visualAllowed: false, transcriptAllowed: false, reason: "local_only_policy" };
  }
  if (!target || target.origin_kind !== "library_import") {
    return { policy, localOnly: false, visualAllowed: true, transcriptAllowed: true };
  }
  for (const msg of loadConsumedRequestMessages(db, params)) {
    if (
      hasExactUploadMount(msg.uploads_json, target.artifact_id, target.revision_id)
      || hasExactUiLibrarySelection(msg.library_selections_json, msg.references_json, target.artifact_id, target.revision_id)
    ) {
      return { policy, localOnly: false, visualAllowed: true, transcriptAllowed: true };
    }
  }
  return {
    policy,
    localOnly: false,
    visualAllowed: false,
    transcriptAllowed: false,
    reason: "cross_session_library_import_unconfirmed",
  };
}
