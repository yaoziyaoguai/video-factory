import { stmt, type AgentDatabase } from "../db.js";

// 无副作用的作品归属校验叶子模块（零循环依赖）：
// 供 conversation-store（入库冻结按需查证）与 director/turn-work-scope（读时权威作用域归并）共用唯一实现，
// 统一覆盖 target / feedback / review_context / review_confirmation、artifact/revision、segment.runId 与 contentSource/source。

export type WorkBindingCheck =
  | { status: "none" }
  | { status: "bound"; workId: string }
  | { status: "corrupt_or_conflict" };

export interface StoredMessageWorkBindingFields {
  target_json: string | null;
  feedback_json: string | null;
  review_context_json: string | null;
  review_confirmation_json: string | null;
}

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
  msg: StoredMessageWorkBindingFields | undefined,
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
