import type {
  ExecutionObservation,
  Finance,
  InputRef,
  LocalCreationSpec,
  OperationSpec,
  ProductionSpec,
  ProposalAutoEditState,
} from "../../../shared/agent/generated/contracts.js";
import { stmt, type AgentDatabase } from "../db.js";
import { AgentError } from "../errors.js";
import { isSingleShotCandidatePlan } from "../flow-video-plan.js";
import {
  attemptOutput,
  attemptsFor,
  finances,
  operationsFor,
  type AttemptRow,
  type OperationRow,
  type RunRow,
} from "../production-store.js";
import { mapContinuationToAutoEdit, type ContinuationState } from "./continuation.js";

// 同作品只读投影共享层：供 directorContext（work-memory.ts）与 read_run（run-continuity.ts）复用。
// 设计原则：
// 1) 严格按 (ownerId, conversationId, workId) 隔离，所有查询有界且避免重复扫描。
// 2) directorContext 仅按需读取最新 1 版成片与轻量授权摘要；完整财务明细、历史版本与逐操作详情留给 read_run / list_production 按需读取。
// 3) 仅按真实内容身份（blobId / digest）去重，绝不因相同 artifactId 丢弃不同原始 revision；20+ 素材与多次渲染不得挤走原片。

export type AssetUsageStatus = "used" | "unused" | "unknown";

export type OperationSubmissionStatus =
  | "not_submitted"
  | "submitted_in_flight"
  | "submitted_unknown"
  | "succeeded"
  | "failed"
  | "cancelled_unsubmitted"
  | "cancelled_after_submit";

export interface WorkTimelineSegmentSummary {
  shotIndex: number;
  segmentId: string;
  label: string;
  kind: "video" | "image";
  timelineStartMs: number;
  timelineEndMs: number;
  durationMs: number;
  sourceStartMs: number;
  sourceArtifactId: string | null;
  sourceRevisionId: string | null;
  sourceBlobId: string | null;
  pictureSourceBlobId?: string | null;
}

export interface WorkEditableVersionSummary {
  runId: string;
  artifactId: string | null;
  revisionId: string | null;
  revisionNumber: number | null;
  title: string;
  assembly: string;
  editable: boolean;
  reason?: string;
  totalDurationMs: number | null;
  finalized: boolean;
  adopted: boolean;
  remixOfRunId: string | null;
  segments: WorkTimelineSegmentSummary[];
}

export interface WorkUsageIndex {
  hasRenderCut: boolean;
  lineageInspectable: boolean;
  latestCutRunId: string | null;
  latestCutRevisionId: string | null;
  latestCutBlobId: string | null;
  usedArtifactIds: Set<string>;
  usedRevisionIds: Set<string>;
  usedBlobIds: Set<string>;
  usedDigests: Set<string>;
}

/** 轻量授权摘要：供 directorContext 单次 SQL 返回，不触发逐单财务/尝试 N+1 循环。 */
export interface WorkAuthorizationDigest {
  proposalId: string;
  authorizationId: string | null;
  runId: string;
  runState: RunRow["state"];
  title: string;
  maxMinor: number;
  operationCounts: {
    total: number;
    succeeded: number;
    failed: number;
    cancelled: number;
    unknown: number;
    inFlight: number;
  };
  autoContinuation: {
    id: string;
    state: ContinuationState;
    autoEdit: ProposalAutoEditState;
    cancelReason: string | null;
    deliveryRunId: string | null;
  } | null;
}

/** 完整运行授权与财务明细：仅供 read_run 按单条 runId 按需读取。 */
export interface WorkAuthorizationSummary {
  proposalId: string;
  authorizationId: string | null;
  runId: string;
  runState: RunRow["state"];
  title: string;
  actionSource: string | null;
  maxMinor: number;
  settledMinor: number;
  financeState: Finance["state"];
  operationCounts: {
    total: number;
    succeeded: number;
    failed: number;
    cancelledUnsubmitted: number;
    cancelledAfterSubmit: number;
    unknown: number;
    inFlight: number;
  };
  autoContinuation: {
    id: string;
    state: ContinuationState;
    autoEdit: ProposalAutoEditState;
    cancelReason: string | null;
    deliveryRunId: string | null;
  } | null;
}

export interface WorkConfirmationSummary {
  adoptedRevisionIds: string[];
  finalizedRevisionIds: string[];
  adoptedSet: Set<string>;
  finalizedSet: Set<string>;
}

export interface WorkReadySourceItem {
  sourceKind: "user_upload" | "library_import" | "free_stock" | "production_output";
  mediaKind: "video" | "image" | "audio";
  provider: string | null;
  artifactId: string | null;
  revisionId: string | null;
  blobId: string;
  durationMs: number | null;
  title: string;
  runId?: string | null;
  assetRole?: "raw_clip" | "candidate" | "rendered_cut" | "uploaded_media" | "library_import" | "free_stock" | "audio" | "image";
  usageStatus?: AssetUsageStatus;
  operationId?: string | null;
  modelId?: string | null;
  runState?: string | null;
  preservedFromIncompleteRun?: boolean;
  finalized?: boolean;
  adopted?: boolean;
  duplicateCount?: number;
}

export interface WorkAlternativeCandidate {
  sourceKind: "production_output" | "user_upload" | "library_import" | "free_stock";
  mediaKind: "video" | "image" | "audio";
  provider: string | null;
  title: string;
  artifactId: string | null;
  revisionId: string | null;
  blobId: string;
  durationMs: number | null;
  usageStatus: AssetUsageStatus;
  runId?: string | null;
  operationId?: string | null;
  preservedFromIncompleteRun?: boolean;
}

export interface OperationGapAssessment {
  submissionStatus: OperationSubmissionStatus;
  replaceable: boolean;
  issueCode: string | null;
  issueMessage: string | null;
  requestedDurationSeconds: number | null;
  providerId: string | null;
  modelId: string | null;
  sourceCategory: "flow" | "colab" | "generated" | "local_render" | "unknown";
}

export interface LatestRenderCutRow {
  run_id: string;
  run_title: string;
  remix_of_run_id: string | null;
  spec_json: string;
  op_id: string;
  op_spec_json: string;
  revision_id: string | null;
  blob_id: string;
  artifact_id: string | null;
  revision_number: number | null;
  artifact_title: string | null;
  duration_ms: number | null;
  digest: string;
  mime_type: string;
  total_cuts: number;
}

function parseRequiredJsonObject<T extends object>(raw: string | null | undefined, label: string): T {
  if (raw === null || raw === undefined || raw.trim() === "") {
    throw new AgentError("TEMPORARILY_UNAVAILABLE", `缺少有效的${label}，无法核实作品状态与授权信息。`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AgentError("TEMPORARILY_UNAVAILABLE", `${label}数据损坏，无法核实作品状态与授权信息。`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AgentError("TEMPORARILY_UNAVAILABLE", `${label}结构异常，无法核实作品状态与授权信息。`);
  }
  return parsed as T;
}

function parseOptionalJsonObject<T extends object>(raw: string | null | undefined, label: string): T | null {
  if (raw === null || raw === undefined) return null;
  return parseRequiredJsonObject<T>(raw, label);
}

function clampText(text: string | null | undefined, maxLen: number): string | null {
  const cleaned = (text ?? "").replace(/\s+/gu, " ").trim();
  if (!cleaned) return null;
  const chars = [...cleaned];
  return chars.length > maxLen ? `${chars.slice(0, maxLen - 1).join("")}…` : cleaned;
}

export function sourceCategoryForOperation(
  spec: OperationSpec | undefined,
): "flow" | "colab" | "generated" | "local_render" | "unknown" {
  if (!spec) return "unknown";
  if (spec.kind === "render") return "local_render";
  const providerId = spec.model?.providerId ?? null;
  if (providerId === "flow-browser") return "flow";
  if (providerId === "colab" || providerId === "colab-ltx") return "colab";
  return "generated";
}

export function requestedDurationForOperation(spec: OperationSpec | undefined): number | null {
  if (!spec) return null;
  if (spec.kind === "video") return spec.parameters.durationSeconds;
  if (spec.kind === "music" && "durationSeconds" in spec.parameters && typeof spec.parameters.durationSeconds === "number") {
    return spec.parameters.durationSeconds;
  }
  return null;
}

/** 核对同一作品内已认可与已定稿修订集合（严格限定 ownerId + conversationId + workId）。 */
export function readWorkConfirmations(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  workId: string,
): WorkConfirmationSummary {
  const adoptedList: string[] = [];
  const finalizedList: string[] = [];
  const adoptedSet = new Set<string>();
  const finalizedSet = new Set<string>();
  const rows = stmt(db, `
    SELECT action, json_extract(subject_json, '$.revisionId') AS rev_id, created_at
    FROM work_review_confirmations
    WHERE owner_id = ? AND conversation_id = ? AND work_id = ?
      AND json_extract(subject_json, '$.revisionId') IS NOT NULL
    UNION ALL
    SELECT action, json_extract(subject_json, '$.revisionId') AS rev_id, created_at
    FROM work_stage_confirmations
    WHERE owner_id = ? AND conversation_id = ? AND work_id = ?
      AND json_extract(subject_json, '$.revisionId') IS NOT NULL
    ORDER BY created_at DESC
    LIMIT 64
  `).all(ownerId, conversationId, workId, ownerId, conversationId, workId) as {
    action: string;
    rev_id: string | null;
  }[];
  for (const row of rows) {
    if (!row.rev_id) continue;
    if (!adoptedSet.has(row.rev_id)) {
      adoptedSet.add(row.rev_id);
      if (adoptedList.length < 16) adoptedList.push(row.rev_id);
    }
    if (row.action === "finalize_video" && !finalizedSet.has(row.rev_id)) {
      finalizedSet.add(row.rev_id);
      if (finalizedList.length < 16) finalizedList.push(row.rev_id);
    }
  }
  return { adoptedRevisionIds: adoptedList, finalizedRevisionIds: finalizedList, adoptedSet, finalizedSet };
}

interface ResolvedInputInfo {
  artifactId: string | null;
  revisionId: string | null;
  blobId: string | null;
  digest: string | null;
  live: boolean;
  title: string | null;
}

function resolveInputRefForProjection(
  db: AgentDatabase,
  ownerId: string,
  ref: InputRef | undefined,
): ResolvedInputInfo {
  if (!ref) {
    return { artifactId: null, revisionId: null, blobId: null, digest: null, live: false, title: null };
  }
  if (ref.kind === "artifact_revision") {
    const row = stmt(db, `
      SELECT a.title, b.id AS blob_id, b.digest, b.purged_at
      FROM artifact_revisions r
      JOIN artifacts a ON a.id = r.artifact_id
      LEFT JOIN production_blobs b ON b.id = json_extract(r.content_json, '$.blobId') AND b.owner_id = a.owner_id
      WHERE a.id = ? AND r.id = ? AND a.owner_id = ?
    `).get(ref.artifactId, ref.revisionId, ownerId) as {
      title: string;
      blob_id: string | null;
      digest: string | null;
      purged_at: string | null;
    } | undefined;
    if (!row) {
      return { artifactId: ref.artifactId, revisionId: ref.revisionId, blobId: null, digest: null, live: false, title: null };
    }
    return {
      artifactId: ref.artifactId,
      revisionId: ref.revisionId,
      blobId: row.blob_id,
      digest: row.digest,
      live: Boolean(row.blob_id && row.purged_at === null),
      title: row.title,
    };
  }
  if (ref.kind === "blob") {
    const row = stmt(db, `
      SELECT id, digest, purged_at FROM production_blobs WHERE id = ? AND owner_id = ?
    `).get(ref.blobId, ownerId) as { id: string; digest: string; purged_at: string | null } | undefined;
    return {
      artifactId: null,
      revisionId: null,
      blobId: ref.blobId,
      digest: row?.digest ?? null,
      live: Boolean(row && row.purged_at === null),
      title: null,
    };
  }
  return { artifactId: null, revisionId: null, blobId: null, digest: null, live: false, title: null };
}

/**
 * 轻量投影当前作品的最新成片版本、真实时间段与素材使用状态：
 * 单次 SQL 仅取最新 2 条成片并用窗口函数计数，只展开最新 1 版成片的片段引用，
 * 绝不在每次普通聊天回合扫描 24 个历史渲染版本；旧版可通过 list_production / read_run 按需恢复。
 */
export function projectLatestWorkCut(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  workId: string,
  confirmations: WorkConfirmationSummary,
): {
  latestEditableVersion: WorkEditableVersionSummary | null;
  latestCutRows: LatestRenderCutRow[];
  totalEditableVersions: number;
  usage: WorkUsageIndex;
} {
  const usedArtifactIds = new Set<string>();
  const usedRevisionIds = new Set<string>();
  const usedBlobIds = new Set<string>();
  const usedDigests = new Set<string>();

  const rows = stmt(db, `
    SELECT
      r.id AS run_id,
      r.title AS run_title,
      r.remix_of_run_id,
      s.spec_json,
      o.id AS op_id,
      o.spec_json AS op_spec_json,
      o.output_revision_id AS revision_id,
      o.output_blob_id AS blob_id,
      ar.artifact_id,
      ar.revision_number,
      a.title AS artifact_title,
      b.duration_ms,
      b.digest,
      b.mime_type,
      COUNT(*) OVER () AS total_cuts
    FROM production_runs r
    JOIN production_snapshots s ON s.id = r.snapshot_id
    JOIN production_operations o ON o.run_id = r.id
    JOIN production_blobs b ON b.id = o.output_blob_id AND b.owner_id = r.owner_id AND b.purged_at IS NULL
    LEFT JOIN artifact_revisions ar ON ar.id = o.output_revision_id
    LEFT JOIN artifacts a ON a.id = ar.artifact_id
    WHERE r.owner_id = ? AND r.conversation_id = ? AND r.work_id = ?
      AND r.state = 'succeeded'
      AND o.state = 'succeeded'
      AND json_extract(o.spec_json, '$.kind') = 'render'
      AND b.mime_type LIKE 'video/%'
      AND (json_extract(s.spec_json, '$.finalOutput.operationId') IS NULL
        OR json_extract(s.spec_json, '$.finalOutput.operationId') = o.id)
    ORDER BY r.created_seq DESC, o.rowid DESC
    LIMIT 2
  `).all(ownerId, conversationId, workId) as LatestRenderCutRow[];

  const totalEditableVersions = rows[0]?.total_cuts ?? 0;
  const latest = rows[0];
  if (!latest) {
    return {
      latestEditableVersion: null,
      latestCutRows: [],
      totalEditableVersions: 0,
      usage: {
        hasRenderCut: false,
        lineageInspectable: false,
        latestCutRunId: null,
        latestCutRevisionId: null,
        latestCutBlobId: null,
        usedArtifactIds,
        usedRevisionIds,
        usedBlobIds,
        usedDigests,
      },
    };
  }

  const recordUsed = (info: ResolvedInputInfo) => {
    if (info.artifactId) usedArtifactIds.add(info.artifactId);
    if (info.revisionId) usedRevisionIds.add(info.revisionId);
    if (info.blobId) usedBlobIds.add(info.blobId);
    if (info.digest) usedDigests.add(info.digest);
  };

  const opSpec = parseRequiredJsonObject<Extract<OperationSpec, { kind: "render" }>>(latest.op_spec_json, "渲染操作规格");
  let lineageInspectable = false;
  let editable = false;
  let reason: string | undefined;
  let totalDurationMs = latest.duration_ms;
  const segments: WorkTimelineSegmentSummary[] = [];
  const assembly = opSpec?.kind === "render" ? opSpec.parameters.assembly : "unknown";

  if (
    opSpec?.kind === "render"
    && (opSpec.parameters.assembly === "mixed_concat" || opSpec.parameters.assembly === "timed_narrated_concat")
  ) {
    const params = opSpec.parameters;
    let cursorMs = 0;
    let allLive = Boolean(latest.revision_id);
    const rawSegs = params.segments ?? [];
    for (let i = 0; i < rawSegs.length; i++) {
      const seg = rawSegs[i]!;
      const startMs = cursorMs;
      const endMs = cursorMs + seg.durationMs;
      cursorMs = endMs;
      const srcInfo = resolveInputRefForProjection(db, ownerId, opSpec.inputs[seg.inputSlot]);
      if (!srcInfo.live) allLive = false;
      recordUsed(srcInfo);
      let pictureBlobId: string | null | undefined;
      if (seg.kind === "video" && "pictureSource" in seg && seg.pictureSource) {
        const picInfo = resolveInputRefForProjection(db, ownerId, opSpec.inputs[seg.pictureSource.inputSlot]);
        if (!picInfo.live) allLive = false;
        pictureBlobId = picInfo.blobId;
        recordUsed(picInfo);
      }
      const maxProjectedSegments = params.assembly === "mixed_concat" ? 36 : 24;
      if (segments.length < maxProjectedSegments) {
        segments.push({
          shotIndex: i + 1,
          segmentId: `seg-${i + 1}`,
          label: srcInfo.title ? clampText(srcInfo.title, 60) ?? `镜头 ${i + 1}` : `镜头 ${i + 1}`,
          kind: seg.kind,
          timelineStartMs: startMs,
          timelineEndMs: endMs,
          durationMs: seg.durationMs,
          sourceStartMs: seg.kind === "video" ? seg.startMs : 0,
          sourceArtifactId: srcInfo.artifactId,
          sourceRevisionId: srcInfo.revisionId,
          sourceBlobId: srcInfo.blobId,
          ...(pictureBlobId !== undefined ? { pictureSourceBlobId: pictureBlobId } : {}),
        });
      }
    }
    if ("narration" in params && params.narration) {
      const narInfo = resolveInputRefForProjection(db, ownerId, opSpec.inputs[params.narration.inputSlot]);
      if (!narInfo.live) allLive = false;
      recordUsed(narInfo);
    }
    if ("music" in params && params.music) {
      const musInfo = resolveInputRefForProjection(db, ownerId, opSpec.inputs[params.music.inputSlot]);
      if (!musInfo.live) allLive = false;
      if (params.music.gain > 0) recordUsed(musInfo);
    }
    if (params.subtitles) {
      for (const subRef of [params.subtitles.track, ...(params.subtitles.otherTracks ?? [])]) {
        usedArtifactIds.add(subRef.artifactId);
        usedRevisionIds.add(subRef.revisionId);
      }
    }
    // 兼容新契约 visualPatches（如 image_patch）：仅更新素材使用索引与存活判定，不向 directorContext 展开补丁详情。
    const rawPatches = (params as Record<string, unknown>).visualPatches;
    if (Array.isArray(rawPatches)) {
      for (const patch of rawPatches) {
        if (!patch || typeof patch !== "object") continue;
        const slot = (patch as { inputSlot?: unknown }).inputSlot;
        if (typeof slot === "number" && Number.isInteger(slot) && slot >= 0) {
          const patchInfo = resolveInputRefForProjection(db, ownerId, opSpec.inputs[slot]);
          if (!patchInfo.live) allLive = false;
          recordUsed(patchInfo);
        }
      }
    }
    editable = allLive && segments.length > 0;
    if (!editable) {
      reason = segments.length === 0 ? "时间线不含可编辑镜头段" : "部分原素材已清理或缺失，无法直接续改";
    }
    totalDurationMs = latest.duration_ms ?? cursorMs;
    lineageInspectable = true;
  } else if (opSpec?.kind === "render" && (assembly === "ordered_concat" || assembly === "narrated_concat")) {
    editable = false;
    reason = `${assembly} 成片不含多轨局部修改底稿，可用 edit_video(patch, sourceVideo) 按时码换画保声`;
    lineageInspectable = true;
    for (const inp of opSpec.inputs) {
      recordUsed(resolveInputRefForProjection(db, ownerId, inp));
    }
  } else {
    // code_project 等脚本渲染无法仅靠输入槽证明每件素材是否进入最终成片，使用状态如实标 unknown。
    editable = false;
    reason = `${assembly} 渲染不具备直接片段级局部修改时间线`;
    lineageInspectable = false;
  }

  return {
    latestEditableVersion: {
      runId: latest.run_id,
      artifactId: latest.artifact_id,
      revisionId: latest.revision_id,
      revisionNumber: latest.revision_number,
      title: latest.artifact_title ?? latest.run_title,
      assembly,
      editable,
      ...(reason ? { reason } : {}),
      totalDurationMs,
      finalized: latest.revision_id ? confirmations.finalizedSet.has(latest.revision_id) : false,
      adopted: latest.revision_id ? confirmations.adoptedSet.has(latest.revision_id) : false,
      remixOfRunId: latest.remix_of_run_id,
      segments,
    },
    latestCutRows: rows,
    totalEditableVersions,
    usage: {
      hasRenderCut: true,
      lineageInspectable,
      latestCutRunId: latest.run_id,
      latestCutRevisionId: latest.revision_id,
      latestCutBlobId: latest.blob_id,
      usedArtifactIds,
      usedRevisionIds,
      usedBlobIds,
      usedDigests,
    },
  };
}

export function classifyAssetUsageStatus(
  usage: WorkUsageIndex,
  item: {
    revisionId: string | null;
    blobId: string | null;
    digest?: string | null;
    isRenderedCut: boolean;
  },
): AssetUsageStatus {
  if (item.isRenderedCut) {
    if (!usage.hasRenderCut) return "unused";
    if (
      (item.revisionId && item.revisionId === usage.latestCutRevisionId)
      || (item.blobId && item.blobId === usage.latestCutBlobId)
    ) {
      return "used";
    }
    return "unused";
  }
  if (!usage.hasRenderCut) return "unused";
  if (!usage.lineageInspectable) return "unknown";
  if (
    (item.revisionId && usage.usedRevisionIds.has(item.revisionId))
    || (item.blobId && usage.usedBlobIds.has(item.blobId))
    || (item.digest && usage.usedDigests.has(item.digest))
  ) {
    return "used";
  }
  return "unused";
}

function collectWorkScopedUsage(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  workId: string,
): {
  conversationWorkCount: number;
  usedByCurrentArtifacts: Set<string>;
  usedByCurrentBlobs: Set<string>;
  usedByOtherArtifacts: Set<string>;
  usedByOtherBlobs: Set<string>;
} {
  const conversationWorkCount = stmt(
    db,
    "SELECT COUNT(*) FROM works WHERE owner_id = ? AND conversation_id = ?",
  ).pluck().get(ownerId, conversationId) as number;

  const usedByCurrentArtifacts = new Set<string>();
  const usedByCurrentBlobs = new Set<string>();
  const usedByOtherArtifacts = new Set<string>();
  const usedByOtherBlobs = new Set<string>();

  // 单作品会话无需扫描跨作品引用表，直接省去两次历史扫描查询。
  if (conversationWorkCount <= 1) {
    return { conversationWorkCount, usedByCurrentArtifacts, usedByCurrentBlobs, usedByOtherArtifacts, usedByOtherBlobs };
  }

  const recordSpec = (targetWorkId: string, specJson: string) => {
    const artSet = targetWorkId === workId ? usedByCurrentArtifacts : usedByOtherArtifacts;
    const blobSet = targetWorkId === workId ? usedByCurrentBlobs : usedByOtherBlobs;
    const parsed = parseRequiredJsonObject<{
      inputSources?: { artifactId?: string; blobId?: string }[];
      operations?: { inputs?: { artifactId?: string; blobId?: string }[] }[];
    }>(specJson, "提案规格");
    for (const src of parsed?.inputSources ?? []) {
      if (src.artifactId) artSet.add(src.artifactId);
      if (src.blobId) blobSet.add(src.blobId);
    }
    for (const op of parsed?.operations ?? []) {
      for (const inp of op.inputs ?? []) {
        if (inp.artifactId) artSet.add(inp.artifactId);
        if (inp.blobId) blobSet.add(inp.blobId);
      }
    }
  };

  const runRows = stmt(db, `
    SELECT r.work_id, o.spec_json
    FROM production_runs r
    JOIN production_operations o ON o.run_id = r.id
    WHERE r.owner_id = ? AND r.conversation_id = ? AND r.work_id IS NOT NULL
    ORDER BY r.created_seq DESC, o.rowid DESC LIMIT 96
  `).all(ownerId, conversationId) as { work_id: string; spec_json: string }[];
  for (const row of runRows) {
    const op = parseRequiredJsonObject<{ inputs?: { artifactId?: string; blobId?: string }[] }>(row.spec_json, "生产操作规格");
    const artSet = row.work_id === workId ? usedByCurrentArtifacts : usedByOtherArtifacts;
    const blobSet = row.work_id === workId ? usedByCurrentBlobs : usedByOtherBlobs;
    for (const inp of op?.inputs ?? []) {
      if (inp.artifactId) artSet.add(inp.artifactId);
      if (inp.blobId) blobSet.add(inp.blobId);
    }
  }

  const propRows = stmt(db, `
    SELECT json_extract(spec_json, '$.workId') AS work_id, spec_json
    FROM proposals
    WHERE owner_id = ? AND conversation_id = ? AND json_extract(spec_json, '$.workId') IS NOT NULL
    ORDER BY created_seq DESC LIMIT 48
  `).all(ownerId, conversationId) as { work_id: string; spec_json: string }[];
  for (const row of propRows) {
    recordSpec(row.work_id, row.spec_json);
  }

  return { conversationWorkCount, usedByCurrentArtifacts, usedByCurrentBlobs, usedByOtherArtifacts, usedByOtherBlobs };
}

/**
 * 统一收集当前作品全部就绪素材与备选（work-memory 与 run-continuity 共用同一数据源，消除重复查询）：
 * - 非 render 产出独立查询，避免多次重复渲染挤走原片。
 * - 仅按 blobId 与内容 digest 去重，绝不按 artifactId 丢弃同一 artifact 下不同内容的原始 revision。
 */
export function collectWorkReadySources(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  workId: string,
  usageIndex: WorkUsageIndex,
  confirmations: WorkConfirmationSummary,
  latestCutRows: readonly LatestRenderCutRow[] = [],
): {
  readySources: WorkReadySourceItem[];
  unscopedSessionSources: WorkReadySourceItem[];
  sourceKinds: Set<string>;
  rawVideoMs: number;
  latestRenderedVideoMs: number;
  deduplicatedAlternatives: number;
  conversationWorkCount: number;
} {
  const readySources: WorkReadySourceItem[] = [];
  const unscopedSessionSources: WorkReadySourceItem[] = [];
  const seenBlobs = new Map<string, WorkReadySourceItem>();
  const seenDigests = new Map<string, WorkReadySourceItem>();
  const sourceKinds = new Set<string>();
  let deduplicatedAlternatives = 0;
  let rawVideoMs = 0;
  let latestRenderedVideoMs = 0;

  const usage = collectWorkScopedUsage(db, ownerId, conversationId, workId);

  const markDuplicate = (existing: WorkReadySourceItem) => {
    existing.duplicateCount = (existing.duplicateCount ?? 0) + 1;
    deduplicatedAlternatives += 1;
  };

  // 1) 非 render 生产操作产出（原片、多候选、配音、音乐、图片，含部分失败批次保留原片）；与本地渲染分离，防止多次渲染挤走原片。
  const opOutputs = stmt(db, `
    SELECT r.id AS run_id, r.state AS run_state, s.spec_json AS snap_spec_json,
      o.id AS op_id, o.spec_json, o.output_blob_id AS blob_id, o.output_revision_id AS revision_id,
      ar.artifact_id, a.title, b.mime_type, b.duration_ms, b.digest
    FROM production_runs r
    JOIN production_snapshots s ON s.id = r.snapshot_id
    JOIN production_operations o ON o.run_id = r.id
    JOIN production_blobs b ON b.id = o.output_blob_id AND b.owner_id = r.owner_id AND b.purged_at IS NULL
    LEFT JOIN artifact_revisions ar ON ar.id = o.output_revision_id
    LEFT JOIN artifacts a ON a.id = ar.artifact_id
    WHERE r.owner_id = ? AND r.conversation_id = ? AND r.work_id = ?
      AND o.state = 'succeeded' AND o.output_blob_id IS NOT NULL
      AND json_extract(o.spec_json, '$.kind') != 'render'
    ORDER BY r.created_seq DESC, o.rowid DESC
    LIMIT 48
  `).all(ownerId, conversationId, workId) as Array<{
    run_id: string; run_state: string; snap_spec_json: string; op_id: string; spec_json: string;
    blob_id: string; revision_id: string | null; artifact_id: string | null; title: string | null;
    mime_type: string; duration_ms: number | null; digest: string;
  }>;

  const candidateRunCache = new Map<string, boolean>();
  for (const row of opOutputs) {
    // 严格仅按 blobId 与内容 digest 去重：同一 artifactId 下不同原始 revision（内容不同）一律保留。
    const existing = seenBlobs.get(row.blob_id) ?? seenDigests.get(row.digest);
    if (existing) {
      markDuplicate(existing);
      continue;
    }
    const op = parseRequiredJsonObject<{ kind: string; model?: { providerId?: string; modelId?: string } | null }>(row.spec_json, "生产操作规格");
    const mediaKind: "video" | "image" | "audio" = row.mime_type.startsWith("audio/")
      ? "audio"
      : row.mime_type.startsWith("image/")
        ? "image"
        : "video";
    const provider = op.model?.providerId ?? op.kind ?? "generated";
    let isCandidateRun = candidateRunCache.get(row.run_id);
    if (isCandidateRun === undefined) {
      const snap = parseRequiredJsonObject<Record<string, unknown>>(row.snap_spec_json, "生产运行快照");
      isCandidateRun = Boolean(
        "scope" in snap && snap.type !== "local_creation"
        && isSingleShotCandidatePlan(snap as unknown as ProductionSpec),
      );
      candidateRunCache.set(row.run_id, isCandidateRun);
    }
    const assetRole: WorkReadySourceItem["assetRole"] = mediaKind === "audio"
      ? "audio"
      : mediaKind === "image"
        ? "image"
        : isCandidateRun
          ? "candidate"
          : "raw_clip";
    const entry: WorkReadySourceItem = {
      sourceKind: "production_output",
      mediaKind,
      provider,
      artifactId: row.artifact_id,
      revisionId: row.revision_id,
      blobId: row.blob_id,
      durationMs: row.duration_ms,
      title: row.title ?? provider,
      runId: row.run_id,
      assetRole,
      usageStatus: classifyAssetUsageStatus(usageIndex, {
        revisionId: row.revision_id,
        blobId: row.blob_id,
        digest: row.digest,
        isRenderedCut: false,
      }),
      operationId: row.op_id,
      modelId: op?.model?.modelId ?? null,
      runState: row.run_state,
      ...(row.run_state !== "succeeded" ? { preservedFromIncompleteRun: true } : {}),
      ...(row.revision_id && confirmations.finalizedSet.has(row.revision_id) ? { finalized: true } : {}),
      ...(row.revision_id && confirmations.adoptedSet.has(row.revision_id) ? { adopted: true } : {}),
    };
    seenBlobs.set(row.blob_id, entry);
    seenDigests.set(row.digest, entry);
    readySources.push(entry);
    sourceKinds.add(provider);
    if (mediaKind === "video" && row.duration_ms) rawVideoMs += row.duration_ms;
  }

  // 2) 最新成片渲染产出（至多 1-2 版，直接复用 projectLatestWorkCut 查询结果，不把历次重渲染全塞进素材清单）。
  for (const cut of latestCutRows.slice(0, 2)) {
    const existing = seenBlobs.get(cut.blob_id) ?? seenDigests.get(cut.digest);
    if (existing) {
      markDuplicate(existing);
      continue;
    }
    const entry: WorkReadySourceItem = {
      sourceKind: "production_output",
      mediaKind: "video",
      provider: "local_render",
      artifactId: cut.artifact_id,
      revisionId: cut.revision_id,
      blobId: cut.blob_id,
      durationMs: cut.duration_ms,
      title: cut.artifact_title ?? cut.run_title,
      runId: cut.run_id,
      assetRole: "rendered_cut",
      usageStatus: classifyAssetUsageStatus(usageIndex, {
        revisionId: cut.revision_id,
        blobId: cut.blob_id,
        digest: cut.digest,
        isRenderedCut: true,
      }),
      operationId: cut.op_id,
      modelId: null,
      runState: "succeeded",
      ...(cut.revision_id && confirmations.finalizedSet.has(cut.revision_id) ? { finalized: true } : {}),
      ...(cut.revision_id && confirmations.adoptedSet.has(cut.revision_id) ? { adopted: true } : {}),
    };
    seenBlobs.set(cut.blob_id, entry);
    seenDigests.set(cut.digest, entry);
    readySources.push(entry);
    sourceKinds.add("local_render");
    if (latestRenderedVideoMs === 0 && cut.duration_ms) latestRenderedVideoMs = cut.duration_ms;
  }

  // 3) 上传 / 库导入素材：读取所有原始 revision（不仅 head），同 artifact 不同 blob/digest 修订全部保留，仅同内容去重。
  const uploads = stmt(db, `
    SELECT a.id AS artifact_id, a.work_id, r.id AS revision_id, a.title, r.origin_kind,
      b.id AS blob_id, b.mime_type, COALESCE(json_extract(r.content_json, '$.durationMs'), b.duration_ms) AS duration_ms, b.digest
    FROM artifacts a
    JOIN artifact_revisions r ON r.artifact_id = a.id
    JOIN production_blobs b
      ON b.id = json_extract(r.content_json, '$.blobId')
     AND b.owner_id = a.owner_id
     AND b.purged_at IS NULL
    WHERE a.owner_id = ? AND a.conversation_id = ?
      AND (a.work_id = ? OR a.work_id IS NULL)
      AND r.origin_kind IN ('user_upload', 'library_import')
      AND json_extract(r.content_json, '$.format') = 'media'
    ORDER BY r.created_at DESC, r.revision_number DESC
    LIMIT 48
  `).all(ownerId, conversationId, workId) as Array<{
    artifact_id: string; work_id: string | null; revision_id: string; title: string; origin_kind: "user_upload" | "library_import";
    blob_id: string; mime_type: string; duration_ms: number | null; digest: string;
  }>;

  for (const row of uploads) {
    const existing = seenBlobs.get(row.blob_id) ?? seenDigests.get(row.digest);
    if (existing) {
      markDuplicate(existing);
      continue;
    }
    const mediaKind: "video" | "image" | "audio" = row.mime_type.startsWith("audio/")
      ? "audio"
      : row.mime_type.startsWith("image/")
        ? "image"
        : "video";
    const entry: WorkReadySourceItem = {
      sourceKind: row.origin_kind,
      mediaKind,
      provider: row.origin_kind,
      artifactId: row.artifact_id,
      revisionId: row.revision_id,
      blobId: row.blob_id,
      durationMs: row.duration_ms,
      title: row.title,
      assetRole: row.origin_kind === "library_import" ? "library_import" : "uploaded_media",
      usageStatus: classifyAssetUsageStatus(usageIndex, {
        revisionId: row.revision_id,
        blobId: row.blob_id,
        digest: row.digest,
        isRenderedCut: false,
      }),
      ...(confirmations.adoptedSet.has(row.revision_id) ? { adopted: true } : {}),
    };
    const belongsToCurrent = row.work_id === workId
      || usage.usedByCurrentArtifacts.has(row.artifact_id)
      || usage.usedByCurrentBlobs.has(row.blob_id)
      || (row.work_id === null && usage.conversationWorkCount <= 1
        && !usage.usedByOtherArtifacts.has(row.artifact_id)
        && !usage.usedByOtherBlobs.has(row.blob_id));
    if (belongsToCurrent) {
      seenBlobs.set(row.blob_id, entry);
      seenDigests.set(row.digest, entry);
      readySources.push(entry);
      sourceKinds.add(row.origin_kind);
      if (mediaKind === "video" && row.duration_ms) rawVideoMs += row.duration_ms;
    } else if (
      row.work_id === null
      && !usage.usedByOtherArtifacts.has(row.artifact_id)
      && !usage.usedByOtherBlobs.has(row.blob_id)
    ) {
      unscopedSessionSources.push(entry);
    }
  }

  // 4) 已采用免费素材：按作品隔离并按同内容去重。
  const adopted = stmt(db, `
    SELECT c.imported_blob_id AS blob_id, c.kind, c.metadata_json, b.duration_ms, b.digest,
      sb.work_id, json_extract(sb.query_json, '$.provider') AS provider
    FROM material_candidates c
    JOIN production_blobs b ON b.id = c.imported_blob_id AND b.owner_id = c.owner_id AND b.purged_at IS NULL
    LEFT JOIN material_search_batches sb ON sb.id = c.batch_id
    WHERE c.owner_id = ? AND c.conversation_id = ? AND c.imported_blob_id IS NOT NULL
      AND (sb.work_id = ? OR sb.work_id IS NULL)
    ORDER BY c.rowid DESC LIMIT 48
  `).all(ownerId, conversationId, workId) as Array<{
    blob_id: string; kind: "video" | "image" | "audio"; metadata_json: string; duration_ms: number | null;
    digest: string; work_id: string | null; provider: string | null;
  }>;

  for (const row of adopted) {
    const existing = seenBlobs.get(row.blob_id) ?? seenDigests.get(row.digest);
    if (existing) {
      markDuplicate(existing);
      continue;
    }
    const meta = parseOptionalJsonObject<{ title?: string; provider?: string }>(row.metadata_json, "已采用免费素材元数据");
    const entry: WorkReadySourceItem = {
      sourceKind: "free_stock",
      mediaKind: row.kind,
      provider: row.provider ?? meta?.provider ?? "free_stock",
      artifactId: null,
      revisionId: null,
      blobId: row.blob_id,
      durationMs: row.duration_ms,
      title: meta?.title ?? "免费素材",
      assetRole: "free_stock",
      usageStatus: classifyAssetUsageStatus(usageIndex, {
        revisionId: null,
        blobId: row.blob_id,
        digest: row.digest,
        isRenderedCut: false,
      }),
    };
    const belongsToCurrent = row.work_id === workId
      || usage.usedByCurrentBlobs.has(row.blob_id)
      || (row.work_id === null && usage.conversationWorkCount <= 1 && !usage.usedByOtherBlobs.has(row.blob_id));
    if (belongsToCurrent) {
      seenBlobs.set(row.blob_id, entry);
      seenDigests.set(row.digest, entry);
      readySources.push(entry);
      sourceKinds.add("free_stock");
      if (row.kind === "video" && row.duration_ms) rawVideoMs += row.duration_ms;
    } else if (row.work_id === null && !usage.usedByOtherBlobs.has(row.blob_id)) {
      unscopedSessionSources.push(entry);
    }
  }

  return {
    readySources,
    unscopedSessionSources,
    sourceKinds,
    rawVideoMs,
    latestRenderedVideoMs,
    deduplicatedAlternatives,
    conversationWorkCount: usage.conversationWorkCount,
  };
}

/**
 * 分层预算截断：保护原片/候选与最新成片，确保 20+ 图片/免费素材或多次渲染不会把原片挤出 directorContext。
 */
export function capWorkReadySources(
  allSources: readonly WorkReadySourceItem[],
  maxItems = 24,
): WorkReadySourceItem[] {
  if (allSources.length <= maxItems) return [...allSources];
  const rawOrCandidate = allSources.filter(s => s.assetRole === "raw_clip" || s.assetRole === "candidate");
  const renderedCuts = allSources.filter(s => s.assetRole === "rendered_cut");
  const otherVideosAndAudio = allSources.filter(
    s => s.assetRole !== "raw_clip" && s.assetRole !== "candidate" && s.assetRole !== "rendered_cut" && s.mediaKind !== "image",
  );
  const otherImages = allSources.filter(
    s => s.assetRole !== "raw_clip" && s.assetRole !== "candidate" && s.assetRole !== "rendered_cut" && s.mediaKind === "image",
  );

  // 为原片/候选保底预留最多 14 槽，最新成片至多占 2 槽，其余按 视频/音频 > 图片 填满；若仍有空余再补足额外原片。
  const picked: WorkReadySourceItem[] = [];
  const rawReserve = rawOrCandidate.slice(0, Math.min(14, maxItems));
  picked.push(...rawReserve);
  const cutReserve = renderedCuts.slice(0, Math.min(2, Math.max(0, maxItems - picked.length)));
  picked.push(...cutReserve);

  const remainingAfterReserve = maxItems - picked.length;
  const secondary = [...otherVideosAndAudio, ...otherImages];
  picked.push(...secondary.slice(0, remainingAfterReserve));

  if (picked.length < maxItems && rawOrCandidate.length > rawReserve.length) {
    picked.push(...rawOrCandidate.slice(rawReserve.length, rawReserve.length + (maxItems - picked.length)));
  }
  return picked.slice(0, maxItems);
}

export function toAlternativePool(readySources: readonly WorkReadySourceItem[]): WorkAlternativeCandidate[] {
  return readySources
    .filter(item => item.assetRole !== "rendered_cut")
    .map(item => ({
      sourceKind: item.sourceKind,
      mediaKind: item.mediaKind,
      provider: item.provider,
      title: item.title,
      artifactId: item.artifactId,
      revisionId: item.revisionId,
      blobId: item.blobId,
      durationMs: item.durationMs,
      usageStatus: item.usageStatus ?? "unknown",
      runId: item.runId ?? null,
      operationId: item.operationId ?? null,
      ...(item.preservedFromIncompleteRun ? { preservedFromIncompleteRun: true } : {}),
    }));
}

function readLatestAttemptObservation(
  db: AgentDatabase,
  attemptId: string,
): ExecutionObservation | null {
  const row = stmt(db, `
    SELECT observation_json FROM ledger_observations
    WHERE attempt_id = ?
    ORDER BY id DESC LIMIT 1
  `).get(attemptId) as { observation_json: string } | undefined;
  return row ? parseRequiredJsonObject<ExecutionObservation>(row.observation_json, "执行观测记录") : null;
}

/** 精确判断单条操作的提交状态、失败原因与是否允许替换缺口（绝不把 unknown / 在途误判为可替换）。 */
export function assessOperationStatus(
  db: AgentDatabase,
  opRow: OperationRow,
  spec: OperationSpec | undefined,
  opAttempts: readonly AttemptRow[],
  runIssueRaw: string | null,
): OperationGapAssessment {
  const providerId = spec && spec.kind !== "render" ? spec.model?.providerId ?? null : (spec?.kind === "render" ? "local_render" : null);
  const modelId = spec && spec.kind !== "render" ? spec.model?.modelId ?? null : null;
  const sourceCategory = sourceCategoryForOperation(spec);
  const requestedDurationSeconds = requestedDurationForOperation(spec);
  const latestAttempt = opAttempts.at(-1);
  const hasSubmittedAttempt = opAttempts.some(a => a.phase !== "prepared");
  const hasUnknownAttempt = opAttempts.some(a => a.state === "unknown");

  let submissionStatus: OperationSubmissionStatus;
  if (opRow.state === "succeeded") {
    submissionStatus = "succeeded";
  } else if (hasUnknownAttempt) {
    submissionStatus = "submitted_unknown";
  } else if (opRow.state === "running") {
    submissionStatus = "submitted_in_flight";
  } else if (opRow.state === "failed") {
    submissionStatus = "failed";
  } else if (opRow.state === "cancelled") {
    submissionStatus = hasSubmittedAttempt ? "cancelled_after_submit" : "cancelled_unsubmitted";
  } else {
    submissionStatus = hasSubmittedAttempt ? "submitted_in_flight" : "not_submitted";
  }

  let issueCode: string | null = null;
  let issueMessage: string | null = null;
  if (submissionStatus !== "succeeded" && submissionStatus !== "not_submitted") {
    const failedOrUnknown = [...opAttempts].reverse().find(a => a.state === "failed" || a.state === "unknown" || a.state === "cancelled") ?? latestAttempt;
    const runIssue = parseOptionalJsonObject<{ code?: string; message?: string }>(runIssueRaw, "运行异常记录");
    if (failedOrUnknown) {
      const obs = readLatestAttemptObservation(db, failedOrUnknown.id);
      if (obs) issueMessage = clampText(obs.message, 220);
      if (runIssue?.code && (submissionStatus === "failed" || submissionStatus === "submitted_unknown")) {
        issueCode = runIssue.code;
      }
      if (!issueMessage) {
        const rec = attemptOutput(db, failedOrUnknown.id);
        if (rec?.detail) {
          const trimmed = rec.detail.trim();
          if (trimmed && !trimmed.startsWith("{")) issueMessage = clampText(trimmed, 220);
        }
      }
      if (!issueMessage && submissionStatus === "failed" && runIssue?.message) {
        issueMessage = clampText(runIssue.message, 220);
      }
    }
    if (!issueCode && !issueMessage && submissionStatus === "failed" && runIssue) {
      issueCode = runIssue.code ?? null;
      issueMessage = clampText(runIssue.message, 220);
    }
    if (submissionStatus === "cancelled_unsubmitted" && !issueMessage) {
      issueMessage = "前序操作失败或停止，本操作尚未提交给供应商，未产生扣费。";
    }
  }

  // 仅明确失败、未提交即取消或尚未提交的操作才标记可替换；unknown / 已提交后取消 / 在途不得擅自替换或重发。
  const replaceable =
    submissionStatus === "failed"
    || submissionStatus === "cancelled_unsubmitted"
    || submissionStatus === "not_submitted";

  return {
    submissionStatus,
    replaceable,
    issueCode,
    issueMessage,
    requestedDurationSeconds,
    providerId,
    modelId,
    sourceCategory,
  };
}

/** 单次 SQL 读取同作品近期关联授权摘要（供 directorContext 使用，不触发逐运行财务与观测 N+1 查询）。 */
export function readWorkAuthorizationDigests(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  workId: string,
  limit = 5,
): WorkAuthorizationDigest[] {
  const hasContTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'director_continuations'").get(),
  );
  const rows = stmt(db, hasContTable
    ? `
      SELECT
        r.id AS run_id,
        r.proposal_id,
        r.state AS run_state,
        r.title,
        auth.id AS auth_id,
        COALESCE(auth.max_minor, CAST(json_extract(s.spec_json, '$.maxSpend.amountMinor') AS INTEGER), 0) AS max_minor,
        p.state AS proposal_state,
        (SELECT COUNT(*) FROM production_operations o WHERE o.run_id = r.id) AS total_ops,
        (SELECT COUNT(*) FROM production_operations o WHERE o.run_id = r.id AND o.state = 'succeeded') AS succeeded_ops,
        (SELECT COUNT(*) FROM production_operations o WHERE o.run_id = r.id AND o.state = 'failed') AS failed_ops,
        (SELECT COUNT(*) FROM production_operations o WHERE o.run_id = r.id AND o.state = 'cancelled') AS cancelled_ops,
        (SELECT COUNT(DISTINCT a.operation_id) FROM production_attempts a WHERE a.run_id = r.id AND a.state = 'unknown') AS unknown_ops,
        (SELECT dc.id FROM director_continuations dc WHERE dc.run_id = r.id OR dc.proposal_id = r.proposal_id ORDER BY CASE WHEN dc.run_id = r.id THEN 0 ELSE 1 END, dc.created_at DESC LIMIT 1) AS cont_id,
        (SELECT dc.state FROM director_continuations dc WHERE dc.run_id = r.id OR dc.proposal_id = r.proposal_id ORDER BY CASE WHEN dc.run_id = r.id THEN 0 ELSE 1 END, dc.created_at DESC LIMIT 1) AS cont_state,
        (SELECT dc.cancel_reason FROM director_continuations dc WHERE dc.run_id = r.id OR dc.proposal_id = r.proposal_id ORDER BY CASE WHEN dc.run_id = r.id THEN 0 ELSE 1 END, dc.created_at DESC LIMIT 1) AS cont_cancel_reason,
        (SELECT dc.delivery_run_id FROM director_continuations dc WHERE dc.run_id = r.id OR dc.proposal_id = r.proposal_id ORDER BY CASE WHEN dc.run_id = r.id THEN 0 ELSE 1 END, dc.created_at DESC LIMIT 1) AS cont_delivery_run_id
      FROM production_runs r
      JOIN production_snapshots s ON s.id = r.snapshot_id
      LEFT JOIN authorizations auth ON auth.run_id = r.id AND auth.proposal_id = r.proposal_id
      LEFT JOIN proposals p ON p.id = r.proposal_id
      WHERE r.owner_id = ? AND r.conversation_id = ? AND r.work_id = ? AND r.proposal_id IS NOT NULL
      ORDER BY r.created_seq DESC
      LIMIT ?
    `
    : `
      SELECT
        r.id AS run_id,
        r.proposal_id,
        r.state AS run_state,
        r.title,
        auth.id AS auth_id,
        COALESCE(auth.max_minor, CAST(json_extract(s.spec_json, '$.maxSpend.amountMinor') AS INTEGER), 0) AS max_minor,
        p.state AS proposal_state,
        (SELECT COUNT(*) FROM production_operations o WHERE o.run_id = r.id) AS total_ops,
        (SELECT COUNT(*) FROM production_operations o WHERE o.run_id = r.id AND o.state = 'succeeded') AS succeeded_ops,
        (SELECT COUNT(*) FROM production_operations o WHERE o.run_id = r.id AND o.state = 'failed') AS failed_ops,
        (SELECT COUNT(*) FROM production_operations o WHERE o.run_id = r.id AND o.state = 'cancelled') AS cancelled_ops,
        (SELECT COUNT(DISTINCT a.operation_id) FROM production_attempts a WHERE a.run_id = r.id AND a.state = 'unknown') AS unknown_ops,
        NULL AS cont_id,
        NULL AS cont_state,
        NULL AS cont_cancel_reason,
        NULL AS cont_delivery_run_id
      FROM production_runs r
      JOIN production_snapshots s ON s.id = r.snapshot_id
      LEFT JOIN authorizations auth ON auth.run_id = r.id AND auth.proposal_id = r.proposal_id
      LEFT JOIN proposals p ON p.id = r.proposal_id
      WHERE r.owner_id = ? AND r.conversation_id = ? AND r.work_id = ? AND r.proposal_id IS NOT NULL
      ORDER BY r.created_seq DESC
      LIMIT ?
    `,
  ).all(ownerId, conversationId, workId, limit) as Array<{
    run_id: string;
    proposal_id: string;
    run_state: RunRow["state"];
    title: string;
    auth_id: string | null;
    max_minor: number;
    proposal_state: "ready" | "stale" | "expired" | "accepted" | null;
    total_ops: number;
    succeeded_ops: number;
    failed_ops: number;
    cancelled_ops: number;
    unknown_ops: number;
    cont_id: string | null;
    cont_state: ContinuationState | null;
    cont_cancel_reason: string | null;
    cont_delivery_run_id: string | null;
  }>;

  return rows.map(row => {
    const inFlight = Math.max(0, row.total_ops - row.succeeded_ops - row.failed_ops - row.cancelled_ops - row.unknown_ops);
    const autoContinuation = row.cont_id && row.cont_state
      ? {
          id: row.cont_id,
          state: row.cont_state,
          autoEdit: mapContinuationToAutoEdit(
            { state: row.cont_state, delivery_run_id: row.cont_delivery_run_id, cancel_reason: row.cont_cancel_reason },
            row.proposal_state ?? undefined,
          ),
          cancelReason: row.cont_cancel_reason,
          deliveryRunId: row.cont_delivery_run_id,
        }
      : null;
    return {
      proposalId: row.proposal_id,
      authorizationId: row.auth_id,
      runId: row.run_id,
      runState: row.run_state,
      title: row.title,
      maxMinor: row.max_minor,
      operationCounts: {
        total: row.total_ops,
        succeeded: row.succeeded_ops,
        failed: row.failed_ops,
        cancelled: row.cancelled_ops,
        unknown: row.unknown_ops,
        inFlight,
      },
      autoContinuation,
    };
  });
}

/** 汇总单条付费运行的关联授权、详细账务与自动接续状态（仅供 read_run 按需调用，免费本地渲染返回 null）。 */
export function readRunAuthorizationSummary(
  db: AgentDatabase,
  run: RunRow,
  preloadedOps?: readonly OperationRow[],
  preloadedAttempts?: readonly AttemptRow[],
): WorkAuthorizationSummary | null {
  if (!run.proposal_id) return null;
  const authRow = stmt(db, `
    SELECT auth.id AS auth_id, auth.max_minor, act.source AS action_source,
      p.state AS proposal_state, s.spec_json
    FROM production_snapshots s
    LEFT JOIN authorizations auth ON auth.run_id = ? AND auth.proposal_id = ?
    LEFT JOIN user_actions act ON act.id = auth.action_id
    LEFT JOIN proposals p ON p.id = ?
    WHERE s.id = ?
  `).get(run.id, run.proposal_id, run.proposal_id, run.snapshot_id) as {
    auth_id: string | null;
    max_minor: number | null;
    action_source: string | null;
    proposal_state: "ready" | "stale" | "expired" | "accepted" | null;
    spec_json: string;
  } | undefined;
  const spec = parseRequiredJsonObject<ProductionSpec>(authRow?.spec_json, "运行授权快照");
  const ops = preloadedOps ?? operationsFor(db, run.id);
  const attempts = preloadedAttempts ?? attemptsFor(db, run.id);
  const finance = finances(db, run, spec, attempts);

  let succeeded = 0;
  let failed = 0;
  let cancelledUnsubmitted = 0;
  let cancelledAfterSubmit = 0;
  let unknown = 0;
  let inFlight = 0;
  const specById = new Map((spec?.operations ?? []).map(op => [op.operationId, op]));
  for (const op of ops) {
    const opAttempts = attempts.filter(a => a.operation_id === op.id);
    const status = assessOperationStatus(db, op, specById.get(op.id), opAttempts, run.issue_json).submissionStatus;
    if (status === "succeeded") succeeded++;
    else if (status === "failed") failed++;
    else if (status === "cancelled_unsubmitted") cancelledUnsubmitted++;
    else if (status === "cancelled_after_submit") cancelledAfterSubmit++;
    else if (status === "submitted_unknown") unknown++;
    else inFlight++;
  }

  let autoContinuation: WorkAuthorizationSummary["autoContinuation"] = null;
  const hasContTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'director_continuations'").get(),
  );
  if (hasContTable) {
    const contRow = stmt(db, `
      SELECT id, state, cancel_reason, delivery_run_id
      FROM director_continuations
      WHERE run_id = ? OR proposal_id = ?
      ORDER BY CASE WHEN run_id = ? THEN 0 ELSE 1 END, created_at DESC
      LIMIT 1
    `).get(run.id, run.proposal_id, run.id) as {
      id: string;
      state: ContinuationState;
      cancel_reason: string | null;
      delivery_run_id: string | null;
    } | undefined;
    if (contRow) {
      autoContinuation = {
        id: contRow.id,
        state: contRow.state,
        autoEdit: mapContinuationToAutoEdit(contRow, authRow?.proposal_state ?? undefined),
        cancelReason: contRow.cancel_reason,
        deliveryRunId: contRow.delivery_run_id,
      };
    }
  }

  return {
    proposalId: run.proposal_id,
    authorizationId: authRow?.auth_id ?? null,
    runId: run.id,
    runState: run.state,
    title: run.title,
    actionSource: authRow?.action_source ?? null,
    maxMinor: authRow?.max_minor ?? spec?.maxSpend.amountMinor ?? 0,
    settledMinor: finance.settledMinor,
    financeState: finance.state,
    operationCounts: {
      total: ops.length,
      succeeded,
      failed,
      cancelledUnsubmitted,
      cancelledAfterSubmit,
      unknown,
      inFlight,
    },
    autoContinuation,
  };
}

/** 从同作品就绪素材中按类型挑选去重后的可替换候选（优先未使用原片/候选/上传/已采用免费素材，严禁跨作品）。 */
export function selectSameWorkReplacementCandidates(
  candidates: readonly WorkAlternativeCandidate[],
  targetMediaKind: "video" | "image" | "audio",
  excludeOperationId?: string | null,
  excludeRunId?: string | null,
  limit = 5,
): WorkAlternativeCandidate[] {
  const seenBlobs = new Set<string>();
  const filtered: WorkAlternativeCandidate[] = [];
  for (const item of candidates) {
    if (item.mediaKind !== targetMediaKind) continue;
    if (excludeRunId && excludeOperationId && item.runId === excludeRunId && item.operationId === excludeOperationId) {
      continue;
    }
    if (seenBlobs.has(item.blobId)) continue;
    seenBlobs.add(item.blobId);
    filtered.push(item);
  }
  // 优先：未使用（unused）> 未知（unknown）> 已使用（used）。
  const rankUsage = (status: AssetUsageStatus) => (status === "unused" ? 0 : status === "unknown" ? 1 : 2);
  filtered.sort((a, b) => rankUsage(a.usageStatus) - rankUsage(b.usageStatus));
  return filtered.slice(0, limit);
}
