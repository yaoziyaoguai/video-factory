import type {
  LibraryAsset,
  LibraryAssetMediaKind,
  LibraryAssetRef,
  LibraryAssetSourceCategory,
  LibraryAssetVersion,
  MediaContent,
  MediaProvenance,
  ToolListLibraryAssets,
} from "../../shared/agent/generated/contracts.js";
import type { RequestContext } from "../../shared/agent/ports.js";
import { getArtifactRow, getRevisionRow, insertRevision } from "./artifact-store.js";
import { getMessageRow, getRequestRow, nextSeq } from "./conversation-store.js";
import { requireWork } from "./creative-work.js";
import { stmt, type AgentDatabase } from "./db.js";
import { requireLiveContinuation } from "./director/continuation.js";
import {
  inspectMessageWorkBindings,
  inspectStoredWorkBindingJson,
  inspectTargetObjectWorkBinding,
  mergeWorkBindingChecks,
} from "./director/work-binding.js";
import { AgentError, AgentToolError } from "./errors.js";
import { insertEvent } from "./event-log.js";
import { parseAttemptAdditionalOutputs } from "./flow-browser-media.js";
import {
  collectOwnerLibraryIndex,
  inspectOwnerLibraryAssetByRef,
  isTimestampInLibraryWindow,
  matchesLibraryProjectScopeQuery,
  matchesLibrarySubjectQuery,
  normalizeLibraryTitleKey,
  resolveLibraryDateRange,
  verifyLibraryAssetSelection,
  type OwnerLibraryIndexedAsset,
} from "./library-assets.js";
import type { ProductionBlobs } from "./production-blobs.js";
import { newAgentId, type AgentClock } from "./util.js";

// 确定性作品库本地复用服务（零自然语言句法猜测正则）：
// 1) 严格校验 ownerId 归属与当前作品范围，严禁跨账号读取或跨作品静默挪用；
// 2) 完整支持精确 ref（artifact_revision / attempt_output 含同批多输出额外候选 / operation_output）及按标题/条件检索，
//    命中同名资产或多版本真歧义时结构化返回 candidates 供确认，绝不盲猜；
// 3) 通过 revision_blob_links 幂等物化 origin_kind='library_import' 本地引用，共享不可变 production_blobs，
//    100% 零积分、零外部调用、零物理双份拷贝，且始终保持 externalTransferAuthorized: false。

const NATIVE_PICKER_HINT = "请通过精确 ref 或 versionLabel 确认目标素材，或通过输入框旁的「作品库 → 素材」选入。";

export interface LocalLibraryReuseInput {
  ref?: LibraryAssetRef;
  query?: string;
  mediaKind?: LibraryAssetMediaKind;
  sourceCategory?: LibraryAssetSourceCategory;
  dateRange?: ToolListLibraryAssets["dateRange"];
  versionLabel?: string;
  workId?: string | null;
}

export interface LocalLibraryReuseOptions {
  /** 当前回合已显式激活的作品（由 pi-tools 传入）。 */
  activeWorkId?: string | null;
}

export interface LocalLibraryReuseCandidateOption {
  assetId: string;
  title: string;
  mediaKind: LibraryAssetMediaKind;
  sourceCategory: LibraryAssetSourceCategory;
  sourceLabel: string;
  conversationId: string;
  workId: string | null;
  versions: Array<{
    ref: LibraryAssetRef;
    versionLabel: string;
    blobId: string;
    createdAt: string;
    sourceNote: string;
  }>;
}

export interface LocalLibraryReuseResult {
  imported: boolean;
  reusedExisting: boolean;
  inOriginalConversation: boolean;
  /** 当标题或条件匹配命中多条同名资产或同一资产存在多版本且未指明版本时为 true，不执行导入，返回 candidates 供确认。 */
  needsConfirmation?: boolean;
  ambiguityKind?: "multiple_assets" | "multiple_versions";
  candidates?: LocalLibraryReuseCandidateOption[];
  artifactId: string;
  revisionId: string;
  digest: string;
  title: string;
  mediaKind: LibraryAssetMediaKind;
  blobId: string;
  mimeType: MediaContent["mimeType"];
  durationMs: number | null;
  sourceCategory: LibraryAssetSourceCategory;
  sourceLabel: string;
  sourceConversationId: string;
  sourceRef: LibraryAssetRef;
  provenance: MediaProvenance[];
  permissions: {
    localUseOnly: true;
    externalTransferAuthorized: false;
    paidGenerationAuthorized: false;
    flowRawOrigin: boolean;
    originalSourceCategory: LibraryAssetSourceCategory;
  };
  notice: string;
}

export type UserVersionCue =
  | { status: "none" }
  | { status: "ambiguous" }
  | { status: "explicit"; value: string };

export interface LibraryReuseAuthorizationCheck {
  allowed: boolean;
  reason: string;
  effectiveWorkId: string | null;
  explicitVersionCue: UserVersionCue;
}

function resolveCurrentWorkScope(
  db: AgentDatabase,
  context: Pick<RequestContext, "actorId" | "conversationId" | "requestId" | "actionSourceMessageId" | "target">,
  options?: LocalLibraryReuseOptions,
): { explicitSelectedWorkId: string | null; defaultSingleWorkId: string | null } {
  const scope = { ownerId: context.actorId, conversationId: context.conversationId };
  const requestRow = context.requestId ? getRequestRow(db, context.actorId, context.requestId) : undefined;
  const sourceMsg = context.actionSourceMessageId
    ? getMessageRow(db, context.actorId, context.actionSourceMessageId)
    : undefined;

  const checks = [
    ...(options?.activeWorkId ? [{ status: "bound" as const, workId: options.activeWorkId }] : []),
    inspectTargetObjectWorkBinding(db, scope, context.target),
    inspectStoredWorkBindingJson(db, scope, requestRow?.target_json),
    ...inspectMessageWorkBindings(db, scope, sourceMsg),
  ];
  const merged = mergeWorkBindingChecks(checks);
  if (merged.status === "corrupt_or_conflict") {
    throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前回合的作品绑定存在冲突或损坏，无法确定作品库复用的归属作品。");
  }
  const explicitSelectedWorkId = merged.status === "bound" ? merged.workId : null;

  const works = stmt(db, "SELECT id FROM works WHERE owner_id = ? AND conversation_id = ? ORDER BY rowid ASC LIMIT 2")
    .all(context.actorId, context.conversationId) as { id: string }[];
  const defaultSingleWorkId = works.length === 1 ? works[0]!.id : null;

  return { explicitSelectedWorkId, defaultSingleWorkId };
}

/**
 * 核查底层 blob 是否源自同一账号的 Flow 视频原片运行（含主输出、尝试产出及同批 additionalOutputs 额外候选），
 * 用于在跨会话 library_import 后继续保留“Flow 原片默认不擅自剪辑”的权限边界。
 */
export function isBlobFromFlowRawRun(
  db: AgentDatabase,
  ownerId: string,
  blobId: string,
): { fromFlow: boolean; sourceRunIds: string[] } {
  const rows = stmt(db, `
    SELECT DISTINCT run_id FROM (
      SELECT r.id AS run_id
      FROM production_runs r
      JOIN production_operations o ON o.run_id = r.id
      WHERE r.owner_id = ?
        AND r.proposal_id IS NOT NULL
        AND o.output_blob_id = ?
        AND json_extract(o.spec_json, '$.kind') = 'video'
        AND json_extract(o.spec_json, '$.model.providerId') = 'flow-browser'
      UNION
      SELECT r.id AS run_id
      FROM production_attempt_outputs ao
      JOIN production_attempts a ON a.id = ao.attempt_id
      JOIN production_operations o ON o.run_id = a.run_id AND o.id = a.operation_id
      JOIN production_runs r ON r.id = a.run_id
      WHERE r.owner_id = ?
        AND r.proposal_id IS NOT NULL
        AND ao.blob_id = ?
        AND json_extract(o.spec_json, '$.kind') = 'video'
        AND json_extract(o.spec_json, '$.model.providerId') = 'flow-browser'
      UNION
      SELECT r.id AS run_id
      FROM artifact_revisions ar
      JOIN artifacts a ON a.id = ar.artifact_id
      JOIN production_runs r ON r.id = ar.run_id
      JOIN production_operations o ON o.run_id = r.id
      WHERE a.owner_id = ?
        AND r.owner_id = ?
        AND r.proposal_id IS NOT NULL
        AND json_extract(ar.content_json, '$.format') = 'media'
        AND json_extract(ar.content_json, '$.blobId') = ?
        AND json_extract(o.spec_json, '$.kind') = 'video'
        AND json_extract(o.spec_json, '$.model.providerId') = 'flow-browser'
    )
    LIMIT 16
  `).all(ownerId, blobId, ownerId, blobId, ownerId, ownerId, blobId) as { run_id: string }[];

  const runIds = new Set(rows.map(r => r.run_id));
  if (runIds.size === 0) {
    const detailRows = stmt(db, `
      SELECT r.id AS run_id, ao.detail
      FROM production_attempt_outputs ao
      JOIN production_attempts a ON a.id = ao.attempt_id
      JOIN production_operations o ON o.run_id = a.run_id AND o.id = a.operation_id
      JOIN production_runs r ON r.id = a.run_id
      WHERE r.owner_id = ?
        AND r.proposal_id IS NOT NULL
        AND ao.detail IS NOT NULL
        AND json_extract(o.spec_json, '$.kind') = 'video'
        AND json_extract(o.spec_json, '$.model.providerId') = 'flow-browser'
    `).all(ownerId) as Array<{ run_id: string; detail: string }>;
    for (const row of detailRows) {
      if (parseAttemptAdditionalOutputs(row.detail).some(extra => extra.blobId === blobId)) {
        runIds.add(row.run_id);
        if (runIds.size >= 16) break;
      }
    }
  }
  return { fromFlow: runIds.size > 0, sourceRunIds: [...runIds] };
}

/** 纯只读确定性预检：核查自动接续禁令、请求状态与作品范围一致性（不含自然语言句法正则）。 */
export function evaluateLibraryReuseAuthorization(
  db: AgentDatabase,
  context: Pick<RequestContext, "actorId" | "conversationId" | "requestId" | "actionSourceMessageId" | "target">,
  workId?: string | null,
  options?: LocalLibraryReuseOptions,
): LibraryReuseAuthorizationCheck {
  if (requireLiveContinuation(db, context.requestId)) {
    return {
      allowed: false,
      reason: "自动接续阶段禁止引入新的作品库素材，仅能使用本委托冻结的允许清单。",
      effectiveWorkId: null,
      explicitVersionCue: { status: "none" },
    };
  }
  const requestRow = context.requestId ? getRequestRow(db, context.actorId, context.requestId) : undefined;
  if (requestRow && (requestRow.conversation_id !== context.conversationId || requestRow.stop_requested !== 0)) {
    return {
      allowed: false,
      reason: "当前请求已停止或与会话不匹配，不能引入作品库素材。",
      effectiveWorkId: null,
      explicitVersionCue: { status: "none" },
    };
  }
  const { explicitSelectedWorkId, defaultSingleWorkId } = resolveCurrentWorkScope(db, context, options);
  if (workId && explicitSelectedWorkId && workId !== explicitSelectedWorkId) {
    return {
      allowed: false,
      reason: "当前消息或已选工作区明确绑定了另一件作品，不能跨作品导入素材。",
      effectiveWorkId: explicitSelectedWorkId,
      explicitVersionCue: { status: "none" },
    };
  }
  return {
    allowed: true,
    reason: "",
    effectiveWorkId: workId ?? explicitSelectedWorkId ?? defaultSingleWorkId,
    explicitVersionCue: { status: "none" },
  };
}

function toCandidateOption(entry: OwnerLibraryIndexedAsset): LocalLibraryReuseCandidateOption {
  return {
    assetId: entry.asset.id,
    title: entry.asset.title,
    mediaKind: entry.asset.mediaKind,
    sourceCategory: entry.asset.sourceCategory,
    sourceLabel: entry.asset.sourceLabel,
    conversationId: entry.asset.conversationId,
    workId: entry.workId,
    versions: entry.asset.versions.slice(0, 16).map(v => ({
      ref: v.ref,
      versionLabel: v.versionLabel,
      blobId: v.blobId,
      createdAt: v.createdAt,
      sourceNote: v.sourceNote,
    })),
  };
}

function buildAmbiguityResult(
  context: Pick<RequestContext, "conversationId">,
  ambiguityKind: "multiple_assets" | "multiple_versions",
  entries: readonly OwnerLibraryIndexedAsset[],
  notice: string,
): LocalLibraryReuseResult {
  const first = entries[0]!;
  return {
    imported: false,
    reusedExisting: false,
    inOriginalConversation: false,
    needsConfirmation: true,
    ambiguityKind,
    candidates: entries.slice(0, 10).map(toCandidateOption),
    artifactId: "",
    revisionId: "",
    digest: "",
    title: first.asset.title,
    mediaKind: first.asset.mediaKind,
    blobId: "",
    mimeType: first.asset.latestVersion.mimeType as MediaContent["mimeType"],
    durationMs: null,
    sourceCategory: first.asset.sourceCategory,
    sourceLabel: first.asset.sourceLabel,
    sourceConversationId: context.conversationId,
    sourceRef: first.asset.latestVersion.ref,
    provenance: [],
    permissions: {
      localUseOnly: true,
      externalTransferAuthorized: false,
      paidGenerationAuthorized: false,
      flowRawOrigin: false,
      originalSourceCategory: first.asset.sourceCategory,
    },
    notice,
  };
}

function matchVersionByLabel(
  versions: readonly LibraryAssetVersion[],
  rawLabel: string,
): LibraryAssetVersion[] {
  const cleaned = rawLabel.normalize("NFKC").trim();
  if (!cleaned) return [];
  const lower = cleaned.toLowerCase();
  if (lower === "latest" || lower === "最新" || lower === "最新版") {
    return versions.length > 0 ? [versions[0]!] : [];
  }
  const exact = versions.filter(v => v.versionLabel.normalize("NFKC").trim().toLowerCase() === lower);
  if (exact.length > 0) return exact;

  const compactTarget = normalizeLibraryTitleKey(cleaned);
  const compactMatches = versions.filter(v => {
    const labelKey = normalizeLibraryTitleKey(v.versionLabel);
    return labelKey === compactTarget || (compactTarget.length >= 2 && labelKey.includes(compactTarget));
  });
  if (compactMatches.length > 0) return compactMatches;

  const revNumMatch = /^v(\d+)$/i.exec(cleaned) ?? /^第\s*(\d+)\s*版$/u.exec(cleaned);
  if (revNumMatch) {
    const num = Number(revNumMatch[1]);
    return versions.filter(v => v.revisionNumber === num);
  }
  return [];
}

function matchesEntryQuery(entry: OwnerLibraryIndexedAsset, rawQuery: string): boolean {
  if (matchesLibrarySubjectQuery(entry.subjectSearch, entry.subjectCompact, rawQuery)) return true;
  if (matchesLibraryProjectScopeQuery(entry.sourceScopeSearch, entry.sourceScopeCompact, rawQuery)) return true;
  const lower = rawQuery.normalize("NFKC").toLowerCase();
  return entry.asset.versions.some(
    v => v.versionLabel.toLowerCase().includes(lower) || v.sourceNote.toLowerCase().includes(lower),
  );
}

/**
 * 确定性本地作品库素材复用：
 * 严守 ownerId 与作品归属边界，完整支持精确 ref（含同批多输出额外候选）与标题/条件检索，
 * 真歧义返回结构化 candidates 供确认，通过 revision_blob_links 幂等创建 library_import（零积分、零拷贝、禁外发）。
 */
export function importLibraryAssetLocally(
  db: AgentDatabase,
  blobs: ProductionBlobs | undefined,
  clock: AgentClock,
  context: RequestContext,
  input: LocalLibraryReuseInput,
  options?: LocalLibraryReuseOptions,
): LocalLibraryReuseResult {
  if (requireLiveContinuation(db, context.requestId)) {
    throw new AgentToolError("AUTHORIZATION_REQUIRED", "自动接续阶段禁止跨会话导入或引入新的作品库素材，仅能使用本委托冻结的允许清单。");
  }
  const requestRow = context.requestId ? getRequestRow(db, context.actorId, context.requestId) : undefined;
  if (requestRow) {
    if (requestRow.conversation_id !== context.conversationId) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前请求不属于本会话，不能复用作品库素材。");
    }
    if (requestRow.stop_requested !== 0) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "当前请求已请求停止，已中止作品库素材复用。");
    }
  }

  // 1) 优先校验显式 ref 的 owner 归属、未清理状态与物理文件完整性（跨账号/损坏立即拒绝）。
  if (input.ref) {
    verifyLibraryAssetSelection(db, blobs, context.actorId, input.ref);
  }

  // 2) 解析并核验目标作品范围。
  const { explicitSelectedWorkId, defaultSingleWorkId } = resolveCurrentWorkScope(db, context, options);
  if (input.workId && explicitSelectedWorkId && input.workId !== explicitSelectedWorkId) {
    throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前消息或已选工作区已绑定另一件作品，不能跨作品导入素材。");
  }
  const effectiveWorkId = input.workId ?? explicitSelectedWorkId ?? defaultSingleWorkId;
  if (effectiveWorkId) {
    requireWork(db, context.actorId, context.conversationId, effectiveWorkId);
  }

  const now = clock();
  let resolvedAsset: LibraryAsset;
  let pickedVersion: LibraryAssetVersion;

  if (input.ref) {
    const inspected = inspectOwnerLibraryAssetByRef(db, blobs, context.actorId, input.ref);
    if (!inspected) {
      throw new AgentError("NOT_FOUND", "没有找到这件作品库素材或版本。");
    }
    if (input.versionLabel?.trim()) {
      const matched = matchVersionByLabel([inspected.version], input.versionLabel);
      if (matched.length === 0) {
        throw new AgentToolError(
          "INVALID_INPUT",
          `传入的 versionLabel「${input.versionLabel.trim()}」与指定 ref 的版本「${inspected.version.versionLabel}」不一致。`,
        );
      }
    }
    resolvedAsset = inspected.asset;
    pickedVersion = inspected.version;
  } else {
    const queryText = input.query?.trim() ?? "";
    const hasFilter = Boolean(
      queryText
      || input.mediaKind
      || input.sourceCategory
      || (input.dateRange && input.dateRange !== "all"),
    );
    if (!hasFilter) {
      throw new AgentToolError("INVALID_INPUT", "复用作品库素材必须指定精确引用（ref）或明确的标题/筛选条件。");
    }

    const dateWindow = resolveLibraryDateRange(now, input.dateRange);
    const allAssets = collectOwnerLibraryIndex(db, blobs, context.actorId);
    let pool = allAssets.filter(entry => {
      if (input.mediaKind && entry.asset.mediaKind !== input.mediaKind) return false;
      if (input.sourceCategory && entry.asset.sourceCategory !== input.sourceCategory) return false;
      if (dateWindow && !entry.asset.versions.some(v => isTimestampInLibraryWindow(v.createdAt, dateWindow))) {
        return false;
      }
      if (queryText && !matchesEntryQuery(entry, queryText)) return false;
      return true;
    });

    // 若模糊检索命中多条，检查是否存在完全同标题的精确收窄；多条同名真歧义绝不盲猜。
    if (pool.length > 1 && queryText) {
      const targetTitleKey = normalizeLibraryTitleKey(queryText);
      const exactTitlePool = pool.filter(entry => entry.titleKey === targetTitleKey);
      if (exactTitlePool.length > 0) {
        pool = exactTitlePool;
      }
    }

    if (pool.length === 0) {
      throw new AgentToolError("NOT_FOUND", `当前账号作品库中没有找到匹配的素材；${NATIVE_PICKER_HINT}`);
    }
    if (pool.length > 1) {
      return buildAmbiguityResult(
        context,
        "multiple_assets",
        pool,
        `作品库命中 ${pool.length} 条同名或相近素材，存在歧义，未自动导入；请先向用户确认具体条目标题与版本后传精确 ref，或引导用户从「作品库 → 素材」选入。`,
      );
    }

    const singleEntry = pool[0]!;
    resolvedAsset = singleEntry.asset;
    const versions = resolvedAsset.versions;
    if (input.versionLabel?.trim()) {
      const matchedVersions = matchVersionByLabel(versions, input.versionLabel);
      if (matchedVersions.length !== 1) {
        return buildAmbiguityResult(
          context,
          "multiple_versions",
          [singleEntry],
          `素材「${resolvedAsset.title}」未能按版本「${input.versionLabel.trim()}」唯一命中（共 ${versions.length} 个版本），请确认具体版本 ref。`,
        );
      }
      pickedVersion = matchedVersions[0]!;
    } else if (versions.length > 1) {
      return buildAmbiguityResult(
        context,
        "multiple_versions",
        [singleEntry],
        `素材「${resolvedAsset.title}」包含 ${versions.length} 个版本/候选，存在多版本歧义，未自动导入；请确认具体版本 ref 或 versionLabel 后再复用。`,
      );
    } else {
      pickedVersion = versions[0]!;
    }
  }

  const chosenRef = pickedVersion.ref;
  const sourceCategory = resolvedAsset.sourceCategory;
  const sourceLabel = resolvedAsset.sourceLabel;
  const sourceConversationId = resolvedAsset.conversationId;

  // 3) 排他写事务内二次核验并幂等物化，确保零积分、零外部调用、零物理双份拷贝。
  return db.transaction((): LocalLibraryReuseResult => {
    const verified = verifyLibraryAssetSelection(db, blobs, context.actorId, chosenRef);
    if (verified.content.format !== "media") {
      throw new AgentToolError("INVALID_INPUT", "所选素材不是可复用的音视频或图片文件。");
    }
    const mediaContent = verified.content;
    const flowOrigin = isBlobFromFlowRawRun(db, context.actorId, mediaContent.blobId);
    const provenance: MediaProvenance[] = mediaContent.sources ? [...mediaContent.sources] : [];

    // A) 目标本身已在当前会话：检查当前所选作品隔离边界后直接返回，不重复创建副本。
    if (chosenRef.kind === "artifact_revision" && sourceConversationId === context.conversationId) {
      const artRow = getArtifactRow(db, context.actorId, chosenRef.artifactId);
      const revRow = artRow ? getRevisionRow(db, chosenRef.artifactId, chosenRef.revisionId) : undefined;
      if (!artRow || !revRow) throw new AgentError("NOT_FOUND", "没有找到这件同会话素材。");
      if (effectiveWorkId && artRow.work_id !== null && artRow.work_id !== effectiveWorkId) {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", "该素材已归属当前会话的另一件作品，不能跨作品静默挪用。");
      }
      return {
        imported: false,
        reusedExisting: true,
        inOriginalConversation: true,
        artifactId: artRow.id,
        revisionId: revRow.id,
        digest: revRow.digest,
        title: artRow.title,
        mediaKind: verified.kind,
        blobId: mediaContent.blobId,
        mimeType: mediaContent.mimeType,
        durationMs: mediaContent.durationMs ?? null,
        sourceCategory,
        sourceLabel,
        sourceConversationId,
        sourceRef: chosenRef,
        provenance,
        permissions: {
          localUseOnly: true,
          externalTransferAuthorized: false,
          paidGenerationAuthorized: false,
          flowRawOrigin: flowOrigin.fromFlow,
          originalSourceCategory: sourceCategory,
        },
        notice: "该素材已在当前会话中，已直接返回原修订引用（零积分复用，未授予额外外发或付费权限）。",
      };
    }

    // B) 幂等复用：当前会话/当前有效作品若已有同一 blob 的 library_import 修订，直接复用现有修订。
    const existingImport = stmt(db, effectiveWorkId
      ? `SELECT a.id AS artifact_id, a.title, r.id AS revision_id, r.digest
         FROM artifacts a
         JOIN artifact_revisions r ON r.id = a.head_revision_id
         WHERE a.owner_id = ? AND a.conversation_id = ? AND a.work_id = ?
           AND r.origin_kind = 'library_import'
           AND json_extract(r.content_json, '$.format') = 'media'
           AND json_extract(r.content_json, '$.blobId') = ?
         ORDER BY a.created_seq DESC
         LIMIT 1`
      : `SELECT a.id AS artifact_id, a.title, r.id AS revision_id, r.digest
         FROM artifacts a
         JOIN artifact_revisions r ON r.id = a.head_revision_id
         WHERE a.owner_id = ? AND a.conversation_id = ? AND a.work_id IS NULL
           AND r.origin_kind = 'library_import'
           AND json_extract(r.content_json, '$.format') = 'media'
           AND json_extract(r.content_json, '$.blobId') = ?
         ORDER BY a.created_seq DESC
         LIMIT 1`,
    ).get(
      ...(effectiveWorkId
        ? [context.actorId, context.conversationId, effectiveWorkId, mediaContent.blobId]
        : [context.actorId, context.conversationId, mediaContent.blobId]),
    ) as { artifact_id: string; title: string; revision_id: string; digest: string } | undefined;

    if (existingImport) {
      return {
        imported: false,
        reusedExisting: true,
        inOriginalConversation: false,
        artifactId: existingImport.artifact_id,
        revisionId: existingImport.revision_id,
        digest: existingImport.digest,
        title: existingImport.title,
        mediaKind: verified.kind,
        blobId: mediaContent.blobId,
        mimeType: mediaContent.mimeType,
        durationMs: mediaContent.durationMs ?? null,
        sourceCategory,
        sourceLabel,
        sourceConversationId,
        sourceRef: chosenRef,
        provenance,
        permissions: {
          localUseOnly: true,
          externalTransferAuthorized: false,
          paidGenerationAuthorized: false,
          flowRawOrigin: flowOrigin.fromFlow,
          originalSourceCategory: sourceCategory,
        },
        notice: "该历史素材此前已在本会话以 library_import 本地引入，已幂等复用现有修订（零积分，未授予外发或付费权限）。",
      };
    }

    // C) 物化 library_import 修订（共享同一不可变 production_blobs，insertRevision 自动写入 revision_blob_links）。
    const artifactId = newAgentId("art");
    stmt(db, `
      INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?)
    `).run(
      artifactId,
      context.conversationId,
      context.actorId,
      verified.title,
      verified.kind,
      effectiveWorkId,
      nextSeq(db, "artifacts", context.conversationId),
      now,
      now,
    );
    const createdArt = getArtifactRow(db, context.actorId, artifactId)!;
    const revision = insertRevision(
      db,
      now,
      createdArt,
      null,
      { title: verified.title, kind: verified.kind, content: mediaContent },
      context.requestId,
      "library_import",
    );
    insertEvent(db, now, {
      ownerId: context.actorId,
      conversationId: context.conversationId,
      kind: "artifact.delivered",
      entityId: artifactId,
      entityVersion: revision.revision_number,
      notification: "new_output",
    });

    return {
      imported: true,
      reusedExisting: false,
      inOriginalConversation: false,
      artifactId,
      revisionId: revision.id,
      digest: revision.digest,
      title: verified.title,
      mediaKind: verified.kind,
      blobId: mediaContent.blobId,
      mimeType: mediaContent.mimeType,
      durationMs: mediaContent.durationMs ?? null,
      sourceCategory,
      sourceLabel,
      sourceConversationId,
      sourceRef: chosenRef,
      provenance,
      permissions: {
        localUseOnly: true,
        externalTransferAuthorized: false,
        paidGenerationAuthorized: false,
        flowRawOrigin: flowOrigin.fromFlow,
        originalSourceCategory: sourceCategory,
      },
      notice: flowOrigin.fromFlow
        ? "已将该历史 Flow 原片以 library_import 本地引入当前会话（零积分共享原文件，保留 Flow 原片剪辑边界，未授予外发或付费生成权限）。"
        : "已将该历史素材以 library_import 本地引入当前会话（零积分共享原文件，保留原来源与署名，未授予外发画面/音频或付费生成权限）。",
    };
  }).immediate();
}
