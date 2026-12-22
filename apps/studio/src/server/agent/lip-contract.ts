import type { RenderParameters } from "../../shared/agent/generated/contracts.js";
import { getMessageRow, getRequestRow } from "./conversation-store.js";
import { cutClock, frame } from "./cut-clock.js";
import type { AgentDatabase } from "./db.js";
import { getContinuationForRequest } from "./director/continuation.js";
import { AgentToolError } from "./errors.js";
import type { ProductionBlobs } from "./production-blobs.js";
import type { RunRow } from "./production-store.js";

// 纯结构化同人口型同步契约与物理约束（零自然语言句法穷举正则）：
// 1) 口型启用严格依赖显式结构化 lipSync 参数（或生产快照中的结构化 lipSync 声明），并查库核验 owner/会话/非停手/真实 user 来源；
// 2) 同人身份约束仅采信精确 (artifactId, revisionId) 参考图/修订证据（含跨会话同主人 library_import），拒绝凭标题猜人、跨作品与多图歧义；
// 3) 启用同人口型同步的静音目标段严禁 originalGain > 0 串音，且禁止与 copy_if_compatible 或无配音冲突。

export interface ExactRevisionRef {
  artifactId: string;
  revisionId: string;
}

export interface LipSyncRequestConfig {
  enabled: boolean;
  speakerName?: string;
  identityReference?: ExactRevisionRef;
  segmentIndices?: readonly number[];
}

export interface LipSyncDirective {
  segmentIndex: number;
  inputSlot: number;
  corpusFilePath: string;
  corpusCenterMs: number;
  identityReferencePath?: string;
  startFrame: number;
  endFrame: number;
  startMs: number;
  endMs: number;
  activeFrames: number;
  narrationFilePath: string;
  narrationSliceStartMs: number;
  narrationSliceDurationMs: number;
  sourceMessageIds: readonly string[];
}

export interface LipSyncAuthorizationResult {
  authorized: boolean;
  mode: "turn" | "continuation" | "none";
  sourceMessageIds: string[];
  namedSubjectCue?: string;
  identityReference?: ExactRevisionRef;
  segmentIndices?: readonly number[];
  blockedReason?: string;
}

export type LipIdentityConstraintMode =
  | "reference_image"
  | "matched_slot_anchor"
  | "single_slot"
  | "unverified_blocked"
  | "none";

export interface AuthorizedSpeakerEvidence {
  constraintMode: LipIdentityConstraintMode;
  identityReferencePath?: string;
  allowedBlobIds?: ReadonlySet<string>;
  blockedReasonCode?:
    | "SPEAKER_IDENTITY_UNVERIFIED"
    | "SPEAKER_IDENTITY_AMBIGUOUS"
    | "MULTI_SPEAKER_SLOT_UNVERIFIED";
  blockedMessage?: string;
}

export interface LipSyncSkippedSegment {
  segmentIndex: number;
  startMs: number;
  endMs: number;
  protectedFrames: number;
  code:
    | "NON_VIDEO"
    | "ORIGINAL_AUDIO_PRESERVED"
    | "PICTURE_REPLACEMENT_SOURCE"
    | "NO_NARRATION_OVERLAP"
    | "AUDIO_PROTECTION_ACTIVE"
    | "MISSING_SOURCE_FILE"
    | "SPEAKER_IDENTITY_UNVERIFIED"
    | "SPEAKER_IDENTITY_AMBIGUOUS"
    | "MULTI_SPEAKER_SLOT_UNVERIFIED";
  message: string;
}

export interface LipSyncPlanResult {
  directives: LipSyncDirective[];
  skipped: LipSyncSkippedSegment[];
  warnings: string[];
  identityConstraint: LipIdentityConstraintMode;
}

export interface PersistedLipMouthRoi {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PersistedLipSyncSegmentAudit {
  segmentIndex: number;
  status: "applied" | "partial_fallback" | "fallback_original" | "skipped";
  startMs: number;
  endMs: number;
  activeFrames: number;
  protectedFrames: number;
  multiFaceFrames?: number;
  occludedFrames?: number;
  reasonCode?: string;
  meanSeamL1?: number;
  meanOpenVoicedPx?: number;
  meanOpenSilentPx?: number;
  mouthRoi?: PersistedLipMouthRoi;
}

export interface PersistedLipSyncAudit {
  authorized: boolean;
  authMode: "turn" | "continuation" | "none";
  sourceMessageCount: number;
  identityConstraint: LipIdentityConstraintMode;
  segments: PersistedLipSyncSegmentAudit[];
}

/** 校验成片像素坐标下的嘴部 ROI 框，仅在坐标非负、宽高为正整数且未越界时返回纯 4 字段对象。 */
export function sanitizePersistedMouthRoi(
  roi: unknown,
  frameWidth?: number,
  frameHeight?: number,
): PersistedLipMouthRoi | undefined {
  if (!roi || typeof roi !== "object") return undefined;
  const { x, y, width, height } = roi as Record<string, unknown>;
  if (
    typeof x !== "number" || !Number.isInteger(x)
    || typeof y !== "number" || !Number.isInteger(y)
    || typeof width !== "number" || !Number.isInteger(width)
    || typeof height !== "number" || !Number.isInteger(height)
  ) {
    return undefined;
  }
  if (x < 0 || y < 0 || width <= 0 || height <= 0) return undefined;
  if (frameWidth !== undefined || frameHeight !== undefined) {
    if (
      typeof frameWidth !== "number" || !Number.isFinite(frameWidth) || frameWidth <= 0
      || typeof frameHeight !== "number" || !Number.isFinite(frameHeight) || frameHeight <= 0
    ) {
      return undefined;
    }
    if (x + width > frameWidth || y + height > frameHeight) return undefined;
  }
  return { x, y, width, height };
}

/** 规范化显式结构化 lipSync 字段（接受布尔或结构化对象，忽略非法值）。 */
export function parseLipSyncConfig(raw: unknown): LipSyncRequestConfig | null {
  if (raw === true) return { enabled: true };
  if (raw === false || !raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (rec.enabled !== true) return null;
  const speakerName = typeof rec.speakerName === "string" && rec.speakerName.trim().length > 0
    ? rec.speakerName.trim()
    : undefined;
  let identityReference: ExactRevisionRef | undefined;
  if (rec.identityReference && typeof rec.identityReference === "object" && !Array.isArray(rec.identityReference)) {
    const ref = rec.identityReference as Record<string, unknown>;
    if (typeof ref.artifactId === "string" && ref.artifactId && typeof ref.revisionId === "string" && ref.revisionId) {
      identityReference = { artifactId: ref.artifactId, revisionId: ref.revisionId };
    }
  }
  let segmentIndices: number[] | undefined;
  if (Array.isArray(rec.segmentIndices)) {
    const valid = rec.segmentIndices.filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0);
    if (valid.length > 0) segmentIndices = [...new Set(valid)].sort((a, b) => a - b);
  }
  return {
    enabled: true,
    ...(speakerName ? { speakerName } : {}),
    ...(identityReference ? { identityReference } : {}),
    ...(segmentIndices ? { segmentIndices } : {}),
  };
}

function readSnapshotLipSyncConfig(db: AgentDatabase, snapshotId: string | null | undefined): LipSyncRequestConfig | null {
  if (!snapshotId) return null;
  const row = db.prepare("SELECT spec_json FROM production_snapshots WHERE id = ?").get(snapshotId) as
    | { spec_json: string }
    | undefined;
  if (!row?.spec_json) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.spec_json);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const spec = parsed as { lipSync?: unknown; operations?: unknown };
  const topLevel = parseLipSyncConfig(spec.lipSync);
  if (topLevel) return topLevel;
  if (Array.isArray(spec.operations)) {
    for (const op of spec.operations) {
      if (!op || typeof op !== "object") continue;
      const params = (op as { parameters?: unknown }).parameters;
      if (!params || typeof params !== "object") continue;
      const opLip = parseLipSyncConfig((params as { lipSync?: unknown }).lipSync);
      if (opLip) return opLip;
    }
  }
  return null;
}

// 兼容导出签名（零自然语言正则猜测）：口型启用已完全迁移至结构化 lipSync 参数。
export function extractNamedSubjectCue(_userTexts: readonly string[]): string | undefined {
  return undefined;
}

export function evaluateLipSyncUserTexts(_userTexts: readonly string[]): {
  authorized: boolean;
  namedSubjectCue?: string;
  blockedReason?: string;
} {
  return { authorized: false };
}

/**
 * 确定性结构化口型同步归属与启用核验：
 * - 仅接受显式结构化 lipSync 配置（options.lipSync 或 production_snapshots.spec_json 内结构化 lipSync）；
 * - 严格通过 run.source_request_id 核验同 owner、同会话、未停手、真实 role='user' 请求（及续剪 source_message_id），绝不放行伪造或越权。
 */
export function resolveRealUserLipAuthorization(
  db: AgentDatabase,
  run: Pick<RunRow, "owner_id" | "conversation_id" | "source_request_id"> & { snapshot_id?: string | null },
  options?: { lipSync?: LipSyncRequestConfig | boolean | null },
): LipSyncAuthorizationResult {
  const sourceRequestId = run.source_request_id?.trim();
  if (!sourceRequestId) {
    return { authorized: false, mode: "none", sourceMessageIds: [] };
  }

  const lipConfig = options?.lipSync !== undefined
    ? parseLipSyncConfig(options.lipSync)
    : readSnapshotLipSyncConfig(db, run.snapshot_id);
  if (!lipConfig?.enabled) {
    return { authorized: false, mode: "none", sourceMessageIds: [] };
  }

  const continuation = getContinuationForRequest(db, sourceRequestId);
  if (continuation) {
    if (
      continuation.owner_id !== run.owner_id
      || continuation.conversation_id !== run.conversation_id
      || continuation.state === "cancelled"
      || continuation.state === "expired"
      || continuation.state === "failed"
    ) {
      return {
        authorized: false,
        mode: "continuation",
        sourceMessageIds: [],
        blockedReason: "续剪归属或状态不满足口型同步核验要求，已保留原画面。",
      };
    }
    const sourceReq = getRequestRow(db, run.owner_id, continuation.source_request_id);
    if (sourceReq && (sourceReq.stop_requested > 0 || sourceReq.state === "stopped")) {
      return {
        authorized: false,
        mode: "continuation",
        sourceMessageIds: [],
        blockedReason: "原请求已停手或终止，已取消口型替换并保留原画面。",
      };
    }
    const sourceMsg = getMessageRow(db, continuation.owner_id, continuation.source_message_id);
    if (
      !sourceMsg
      || sourceMsg.owner_id !== run.owner_id
      || sourceMsg.conversation_id !== run.conversation_id
      || sourceMsg.role !== "user"
    ) {
      return {
        authorized: false,
        mode: "continuation",
        sourceMessageIds: [],
        blockedReason: "续剪源用户消息缺失或归属不符，已关闭口型替换。",
      };
    }
    return {
      authorized: true,
      mode: "continuation",
      sourceMessageIds: [sourceMsg.id],
      ...(lipConfig.speakerName ? { namedSubjectCue: lipConfig.speakerName } : {}),
      ...(lipConfig.identityReference ? { identityReference: lipConfig.identityReference } : {}),
      ...(lipConfig.segmentIndices ? { segmentIndices: lipConfig.segmentIndices } : {}),
    };
  }

  const req = getRequestRow(db, run.owner_id, sourceRequestId);
  if (!req || req.owner_id !== run.owner_id || req.conversation_id !== run.conversation_id) {
    return { authorized: false, mode: "none", sourceMessageIds: [] };
  }
  if (req.stop_requested > 0 || req.state === "stopped") {
    return {
      authorized: false,
      mode: "turn",
      sourceMessageIds: [],
      blockedReason: "本轮请求已收到停手指令，已关闭口型替换。",
    };
  }

  const messageIds = new Set<string>();
  const primary = getMessageRow(db, run.owner_id, req.message_id);
  if (primary && primary.owner_id === run.owner_id && primary.conversation_id === run.conversation_id && primary.role === "user") {
    messageIds.add(primary.id);
  }
  const turnRows = db.prepare(
    `SELECT id FROM messages
     WHERE request_id = ? AND owner_id = ? AND conversation_id = ? AND role = 'user'
     ORDER BY created_seq ASC, rowid ASC`,
  ).all(req.id, run.owner_id, run.conversation_id) as { id: string }[];
  for (const row of turnRows) messageIds.add(row.id);

  if (messageIds.size === 0) {
    return { authorized: false, mode: "turn", sourceMessageIds: [] };
  }
  return {
    authorized: true,
    mode: "turn",
    sourceMessageIds: [...messageIds],
    ...(lipConfig.speakerName ? { namedSubjectCue: lipConfig.speakerName } : {}),
    ...(lipConfig.identityReference ? { identityReference: lipConfig.identityReference } : {}),
    ...(lipConfig.segmentIndices ? { segmentIndices: lipConfig.segmentIndices } : {}),
  };
}

interface ResolvedMediaRef {
  kind: "image" | "video";
  blobId: string;
  digest: string;
  label: string;
  source: "explicit_ref" | "message_ref" | "message_upload" | "work_library_import";
}

function parseMessageReferencesObject(raw: string | null | undefined): ExactRevisionRef[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    const artifacts = (parsed as { artifacts?: unknown }).artifacts;
    if (!Array.isArray(artifacts)) return [];
    const out: ExactRevisionRef[] = [];
    for (const item of artifacts) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.artifactId === "string" && rec.artifactId && typeof rec.revisionId === "string" && rec.revisionId) {
        out.push({ artifactId: rec.artifactId, revisionId: rec.revisionId });
      }
    }
    return out;
  } catch {
    return [];
  }
}

interface ParsedUploadRef {
  source?: ExactRevisionRef;
  blobId?: string;
  mimeType?: string;
  fileName?: string;
}

function parseMessageUploads(raw: string | null | undefined): ParsedUploadRef[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: ParsedUploadRef[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const src = rec.source && typeof rec.source === "object" ? (rec.source as Record<string, unknown>) : null;
      const facts = rec.facts && typeof rec.facts === "object" ? (rec.facts as Record<string, unknown>) : null;
      out.push({
        ...(src && typeof src.artifactId === "string" && typeof src.revisionId === "string"
          ? { source: { artifactId: src.artifactId, revisionId: src.revisionId } }
          : {}),
        ...(typeof rec.blobId === "string" && rec.blobId ? { blobId: rec.blobId } : {}),
        ...(typeof rec.mimeType === "string" && rec.mimeType ? { mimeType: rec.mimeType } : {}),
        ...(facts && typeof facts.fileName === "string" && facts.fileName ? { fileName: facts.fileName } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

function resolveExactRevisionMedia(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  workId: string,
  ref: ExactRevisionRef,
  source: ResolvedMediaRef["source"],
  labelFallback?: string,
): ResolvedMediaRef | null {
  const row = db.prepare(
    `SELECT a.kind, a.title, a.work_id, b.id AS blob_id, b.digest, b.mime_type
     FROM artifacts a
     JOIN artifact_revisions r ON r.id = ? AND r.artifact_id = a.id
     JOIN revision_blob_links l ON l.revision_id = r.id
     JOIN production_blobs b ON b.id = l.blob_id AND b.owner_id = ?
     WHERE a.id = ? AND a.owner_id = ? AND a.conversation_id = ?
       AND (a.work_id IS NULL OR a.work_id = ?)`,
  ).get(ref.revisionId, ownerId, ref.artifactId, ownerId, conversationId, workId) as
    | { kind: string; title: string; work_id: string | null; blob_id: string; digest: string; mime_type: string }
    | undefined;
  if (!row) return null;
  if (row.kind === "image" || row.mime_type.startsWith("image/")) {
    return { kind: "image", blobId: row.blob_id, digest: row.digest, label: labelFallback || row.title, source };
  }
  if (row.kind === "video" || row.mime_type.startsWith("video/")) {
    return { kind: "video", blobId: row.blob_id, digest: row.digest, label: labelFallback || row.title, source };
  }
  return null;
}

/**
 * 物理硬约束校验：启用结构化同人口型同步时，校验同人参考合法性、禁止与原声保护互斥、
 * 且对应口型目标段严禁 originalGain > 0（防止原声与新配音串音）。
 */
export function validateMixedConcatLipSyncContract(args: {
  db: AgentDatabase;
  scope: { ownerId: string; conversationId: string; workId: string };
  parameters: Pick<
    Extract<RenderParameters, { assembly: "mixed_concat" }>,
    "assembly" | "segments" | "narration" | "audioProtection"
  > & { fps?: number };
  lipSync: LipSyncRequestConfig;
  narrationDurationMs: number;
  segmentHasAudio?: (segmentIndex: number) => boolean;
}): void {
  const { db, scope, parameters, lipSync, narrationDurationMs, segmentHasAudio } = args;
  if (!lipSync.enabled) return;

  if (parameters.audioProtection === "copy_if_compatible") {
    throw new AgentToolError(
      "INVALID_INPUT",
      "启用同人口型同步时不能同时开启原声无损保护（audioProtection='copy_if_compatible'），二者物理互斥。",
    );
  }
  if (!parameters.narration || parameters.narration.gain <= 0 || narrationDurationMs <= 0) {
    throw new AgentToolError(
      "INVALID_INPUT",
      "启用同人口型同步必须提供有效的可听独立配音轨（narration.gain > 0）。",
    );
  }

  if (lipSync.identityReference) {
    const resolved = resolveExactRevisionMedia(
      db,
      scope.ownerId,
      scope.conversationId,
      scope.workId,
      lipSync.identityReference,
      "explicit_ref",
    );
    if (!resolved || resolved.kind !== "image") {
      throw new AgentToolError(
        "TARGET_SCOPE_MISMATCH",
        "同人口型同步指定的参考图不存在、非图片素材，或不属于当前账号/会话/作品。",
      );
    }
  }

  const clock = cutClock(parameters.segments, parameters.fps ?? 24);
  const narStartMs = parameters.narration.timelineStartMs;
  const narEndMs = narStartMs + narrationDurationMs;
  const explicitSet = lipSync.segmentIndices ? new Set(lipSync.segmentIndices) : null;

  for (const [idx, seg] of parameters.segments.entries()) {
    if (explicitSet && !explicitSet.has(idx)) continue;
    if (seg.kind !== "video") {
      if (explicitSet) {
        throw new AgentToolError("INVALID_INPUT", `口型同步指定的第 ${idx + 1} 段不是视频片段。`);
      }
      continue;
    }
    const segStartMs = clock[idx]!.start;
    const segEndMs = segStartMs + seg.durationMs;
    const overlapMs = Math.min(segEndMs, narEndMs) - Math.max(segStartMs, narStartMs);
    if (!explicitSet && overlapMs < 250) continue;

    const effectiveOriginalGain = seg.originalGain ?? 1;
    const hasSourceAudio = segmentHasAudio ? segmentHasAudio(idx) : true;
    if (effectiveOriginalGain > 0 && hasSourceAudio) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `启用同人口型同步的第 ${idx + 1} 段原声增益 originalGain=${effectiveOriginalGain} (> 0) 会导致原声与新配音串音；请为该口型段显式设置 originalGain: 0。`,
      );
    }
  }
}

/**
 * 严格使用真实关联的精确参考图/精确修订证据约束授权说话人身份（零自然语言正则）：
 * - 优先采信结构化 auth.identityReference 精确修订；
 * - 否则核查本轮消息 references_json / uploads_json 与当前作品显式 library_import 图片修订；
 * - 严禁跨无关作品、错版 head、凭标题猜人或多图歧义放行。
 */
export function resolveAuthorizedSpeakerEvidence(args: {
  db: AgentDatabase;
  blobs: Pick<ProductionBlobs, "filePath">;
  run: Pick<RunRow, "owner_id" | "conversation_id" | "work_id">;
  auth: LipSyncAuthorizationResult;
  candidateSlots: ReadonlyArray<{ slot: number; blobId: string; digest: string; filePath: string }>;
}): AuthorizedSpeakerEvidence {
  const { db, blobs, run, auth, candidateSlots } = args;
  if (!auth.authorized || candidateSlots.length === 0) {
    return { constraintMode: "none" };
  }

  // 0) 显式结构化参考图坐标优先核验（精准零歧义）
  if (auth.identityReference) {
    const explicit = resolveExactRevisionMedia(
      db,
      run.owner_id,
      run.conversation_id,
      run.work_id,
      auth.identityReference,
      "explicit_ref",
    );
    if (!explicit || explicit.kind !== "image") {
      return {
        constraintMode: "unverified_blocked",
        blockedReasonCode: "SPEAKER_IDENTITY_UNVERIFIED",
        blockedMessage: "显式指定的同人参考图不存在、非图片或不属于当前作品，已保守跳过口型替换并保留原画面。",
      };
    }
    return {
      constraintMode: "reference_image",
      identityReferencePath: blobs.filePath(explicit.digest),
    };
  }

  const uniqueSlots = [...new Set(candidateSlots.map(s => s.slot))];
  const candidateBlobIdSet = new Set(candidateSlots.map(s => s.blobId));
  const cue = auth.namedSubjectCue?.trim();
  const cueLower = cue?.toLowerCase();

  const refImagesByBlob = new Map<string, ResolvedMediaRef>();
  const refVideosByBlob = new Map<string, ResolvedMediaRef>();
  const recordMedia = (media: ResolvedMediaRef | null) => {
    if (!media) return;
    if (media.kind === "image" && !refImagesByBlob.has(media.blobId)) refImagesByBlob.set(media.blobId, media);
    if (media.kind === "video" && !refVideosByBlob.has(media.blobId)) refVideosByBlob.set(media.blobId, media);
  };

  for (const msgId of auth.sourceMessageIds) {
    const row = getMessageRow(db, run.owner_id, msgId);
    if (!row || row.owner_id !== run.owner_id || row.conversation_id !== run.conversation_id) continue;
    for (const ref of parseMessageReferencesObject(row.references_json)) {
      recordMedia(resolveExactRevisionMedia(db, run.owner_id, run.conversation_id, run.work_id, ref, "message_ref"));
    }
    for (const up of parseMessageUploads(row.uploads_json)) {
      let resolved: ResolvedMediaRef | null = up.source
        ? resolveExactRevisionMedia(db, run.owner_id, run.conversation_id, run.work_id, up.source, "message_upload", up.fileName)
        : null;
      if (!resolved && up.blobId) {
        const blobRow = db.prepare("SELECT id, digest, mime_type FROM production_blobs WHERE id = ? AND owner_id = ?")
          .get(up.blobId, run.owner_id) as { id: string; digest: string; mime_type: string } | undefined;
        if (blobRow) {
          const mime = up.mimeType ?? blobRow.mime_type;
          if (mime.startsWith("image/")) {
            resolved = { kind: "image", blobId: blobRow.id, digest: blobRow.digest, label: up.fileName ?? "", source: "message_upload" };
          } else if (mime.startsWith("video/")) {
            resolved = { kind: "video", blobId: blobRow.id, digest: blobRow.digest, label: up.fileName ?? "", source: "message_upload" };
          }
        }
      }
      recordMedia(resolved);
    }
  }

  if (run.work_id) {
    const workImportImgs = db.prepare(
      `SELECT a.title, b.id AS blob_id, b.digest
       FROM artifacts a
       JOIN artifact_revisions r ON r.id = a.head_revision_id AND r.artifact_id = a.id
       JOIN revision_blob_links l ON l.revision_id = r.id
       JOIN production_blobs b ON b.id = l.blob_id AND b.owner_id = ?
       WHERE a.owner_id = ? AND a.conversation_id = ? AND a.work_id = ?
         AND a.kind = 'image' AND r.origin_kind = 'library_import'
       ORDER BY a.created_seq ASC`,
    ).all(run.owner_id, run.owner_id, run.conversation_id, run.work_id) as Array<{ title: string; blob_id: string; digest: string }>;
    for (const img of workImportImgs) {
      recordMedia({ kind: "image", blobId: img.blob_id, digest: img.digest, label: img.title, source: "work_library_import" });
    }
  }

  const allRefImages = [...refImagesByBlob.values()];
  if (allRefImages.length > 0) {
    let selectedImg: ResolvedMediaRef | null = null;
    if (allRefImages.length === 1) {
      const only = allRefImages[0]!;
      if (cueLower && only.source === "work_library_import") {
        if (only.label.toLowerCase().includes(cueLower)) selectedImg = only;
      } else {
        selectedImg = only;
      }
    } else if (cueLower) {
      const matched = allRefImages.filter(img => img.label.toLowerCase().includes(cueLower));
      if (matched.length === 1) {
        selectedImg = matched[0]!;
      } else {
        return {
          constraintMode: "unverified_blocked",
          blockedReasonCode: "SPEAKER_IDENTITY_AMBIGUOUS",
          blockedMessage: `本轮/当前作品关联了 ${allRefImages.length} 张参考图且无法唯一确定授权人物（命中 ${matched.length} 张），为防止误改他人已保守跳过并保留原画面。`,
        };
      }
    } else {
      return {
        constraintMode: "unverified_blocked",
        blockedReasonCode: "SPEAKER_IDENTITY_AMBIGUOUS",
        blockedMessage: `本轮/当前作品关联了 ${allRefImages.length} 张参考图，存在多人物/多物体歧义，为防止误改他人已保守跳过并保留原画面。`,
      };
    }
    if (selectedImg) {
      return { constraintMode: "reference_image", identityReferencePath: blobs.filePath(selectedImg.digest) };
    }
  }

  const matchedMsgVideos = [...refVideosByBlob.values()].filter(v => candidateBlobIdSet.has(v.blobId));
  if (matchedMsgVideos.length === 1) {
    const onlyVid = matchedMsgVideos[0]!;
    const slotMatch = candidateSlots.find(s => s.blobId === onlyVid.blobId);
    return {
      constraintMode: "matched_slot_anchor",
      allowedBlobIds: new Set([onlyVid.blobId]),
      ...(slotMatch ? { identityReferencePath: slotMatch.filePath } : {}),
    };
  }
  if (matchedMsgVideos.length > 1) {
    return {
      constraintMode: "unverified_blocked",
      blockedReasonCode: "SPEAKER_IDENTITY_AMBIGUOUS",
      blockedMessage: `关联了 ${matchedMsgVideos.length} 条不同候选视频且无唯一参考图锚定，已保守跳过并保留原画面。`,
    };
  }
  if (cue) {
    return {
      constraintMode: "unverified_blocked",
      blockedReasonCode: "SPEAKER_IDENTITY_UNVERIFIED",
      blockedMessage: "指定了特定人物，但未找到唯一精确关联的参考图证据，为防止误改他人已保守跳过并保留原画面。",
    };
  }
  if (uniqueSlots.length > 1) {
    return {
      constraintMode: "unverified_blocked",
      blockedReasonCode: "MULTI_SPEAKER_SLOT_UNVERIFIED",
      blockedMessage: "当前成片包含多条不同视频源且缺少唯一参考图绑定身份，已保守跳过并保留原画面。",
    };
  }
  return { constraintMode: "single_slot" };
}

/** 按最终 cutClock 与静音原片/新配音重叠范围规划内部 LipSyncDirective。 */
export function planMixedConcatLipDirectives(args: {
  parameters: Extract<RenderParameters, { assembly: "mixed_concat" }>;
  auth: LipSyncAuthorizationResult;
  videoFilePathsBySlot: ReadonlyMap<number, string>;
  videoBlobIdsBySlot?: ReadonlyMap<number, string>;
  speakerEvidence?: AuthorizedSpeakerEvidence;
  narrationFilePath: string | null;
  narrationDurationMs: number;
}): LipSyncPlanResult {
  const { parameters, auth, videoFilePathsBySlot, videoBlobIdsBySlot, speakerEvidence, narrationFilePath, narrationDurationMs } = args;
  const clock = cutClock(parameters.segments, parameters.fps);
  const identityConstraint: LipIdentityConstraintMode = speakerEvidence?.constraintMode ?? "none";

  if (!auth.authorized) {
    return { directives: [], skipped: [], warnings: auth.blockedReason ? [auth.blockedReason] : [], identityConstraint: "none" };
  }

  const warnings: string[] = [];
  const skipped: LipSyncSkippedSegment[] = [];
  const directives: LipSyncDirective[] = [];

  if (parameters.audioProtection === "copy_if_compatible") {
    warnings.push("当前成片启用了原声无损保护（copy_if_compatible），为保护原声已跳过真口型替换并保留原画面。");
    return {
      directives: [],
      skipped: parameters.segments.map((seg, segmentIndex) => ({
        segmentIndex,
        startMs: clock[segmentIndex]!.start,
        endMs: clock[segmentIndex]!.start + seg.durationMs,
        protectedFrames: clock[segmentIndex]!.frames,
        code: "AUDIO_PROTECTION_ACTIVE",
        message: "启用了原声保护，跳过口型替换。",
      })),
      warnings,
      identityConstraint,
    };
  }

  if (!parameters.narration || !narrationFilePath || parameters.narration.gain <= 0 || narrationDurationMs <= 0) {
    warnings.push("当前成片未包含可听新配音（narration），真口型替换未启用，已保留原画面。");
    return { directives: [], skipped: [], warnings, identityConstraint };
  }

  if (speakerEvidence?.blockedReasonCode && speakerEvidence.blockedMessage) {
    warnings.push(speakerEvidence.blockedMessage);
    for (const [segmentIndex, segment] of parameters.segments.entries()) {
      if (segment.kind !== "video" || segment.originalGain !== 0) continue;
      const entry = clock[segmentIndex]!;
      skipped.push({
        segmentIndex,
        startMs: entry.start,
        endMs: entry.start + segment.durationMs,
        protectedFrames: entry.frames,
        code: speakerEvidence.blockedReasonCode,
        message: speakerEvidence.blockedMessage,
      });
    }
    return { directives: [], skipped, warnings, identityConstraint };
  }

  const narStartMs = parameters.narration.timelineStartMs;
  const narEndMs = narStartMs + narrationDurationMs;
  const explicitSet = auth.segmentIndices ? new Set(auth.segmentIndices) : null;

  for (const [segmentIndex, segment] of parameters.segments.entries()) {
    if (explicitSet && !explicitSet.has(segmentIndex)) continue;
    const entry = clock[segmentIndex]!;
    const segStartMs = entry.start;
    const segEndMs = segStartMs + segment.durationMs;

    if (segment.kind !== "video") {
      skipped.push({ segmentIndex, startMs: segStartMs, endMs: segEndMs, protectedFrames: entry.frames, code: "NON_VIDEO", message: `第 ${segmentIndex + 1} 段为图片素材，跳过口型替换。` });
      continue;
    }
    if (segment.originalGain !== 0) {
      skipped.push({ segmentIndex, startMs: segStartMs, endMs: segEndMs, protectedFrames: entry.frames, code: "ORIGINAL_AUDIO_PRESERVED", message: `第 ${segmentIndex + 1} 段保留原声（originalGain=${segment.originalGain ?? 1}），已保护原口型不变。` });
      continue;
    }
    if (segment.pictureSource) {
      skipped.push({ segmentIndex, startMs: segStartMs, endMs: segEndMs, protectedFrames: entry.frames, code: "PICTURE_REPLACEMENT_SOURCE", message: `第 ${segmentIndex + 1} 段使用了独立覆盖画面源（pictureSource），已跳过口型替换。` });
      continue;
    }
    const overlapStartMs = Math.max(segStartMs, narStartMs);
    const overlapEndMs = Math.min(segEndMs, narEndMs);
    if (overlapEndMs - overlapStartMs < 250) {
      skipped.push({ segmentIndex, startMs: segStartMs, endMs: segEndMs, protectedFrames: entry.frames, code: "NO_NARRATION_OVERLAP", message: `第 ${segmentIndex + 1} 段与新配音有效重叠不足 250ms，跳过口型替换。` });
      continue;
    }
    const corpusFilePath = videoFilePathsBySlot.get(segment.inputSlot);
    if (!corpusFilePath) {
      skipped.push({ segmentIndex, startMs: segStartMs, endMs: segEndMs, protectedFrames: entry.frames, code: "MISSING_SOURCE_FILE", message: `第 ${segmentIndex + 1} 段源视频文件不可用，跳过口型替换。` });
      continue;
    }
    if (speakerEvidence?.allowedBlobIds && videoBlobIdsBySlot) {
      const bid = videoBlobIdsBySlot.get(segment.inputSlot);
      if (!bid || !speakerEvidence.allowedBlobIds.has(bid)) {
        const msg = `第 ${segmentIndex + 1} 段未命中授权人物素材归属证据，已跳过口型替换。`;
        skipped.push({ segmentIndex, startMs: segStartMs, endMs: segEndMs, protectedFrames: entry.frames, code: "SPEAKER_IDENTITY_UNVERIFIED", message: msg });
        warnings.push(msg);
        continue;
      }
    }

    const segStartFrame = frame(segStartMs, parameters.fps);
    const segEndFrame = segStartFrame + entry.frames;
    const startFrame = Math.max(segStartFrame, frame(overlapStartMs, parameters.fps));
    const endFrame = Math.min(segEndFrame, frame(overlapEndMs, parameters.fps));
    const activeFrames = endFrame - startFrame;
    if (activeFrames < 4) {
      skipped.push({ segmentIndex, startMs: segStartMs, endMs: segEndMs, protectedFrames: entry.frames, code: "NO_NARRATION_OVERLAP", message: `第 ${segmentIndex + 1} 段与新配音重叠不足 4 帧，跳过口型替换。` });
      continue;
    }

    directives.push({
      segmentIndex,
      inputSlot: segment.inputSlot,
      corpusFilePath,
      corpusCenterMs: segment.startMs + Math.round(segment.durationMs / 2),
      ...(speakerEvidence?.identityReferencePath ? { identityReferencePath: speakerEvidence.identityReferencePath } : {}),
      startFrame,
      endFrame,
      startMs: Math.round((startFrame * 1000) / parameters.fps),
      endMs: Math.round((endFrame * 1000) / parameters.fps),
      activeFrames,
      narrationFilePath,
      narrationSliceStartMs: Math.max(0, (startFrame * 1000) / parameters.fps - narStartMs),
      narrationSliceDurationMs: (activeFrames * 1000) / parameters.fps,
      sourceMessageIds: auth.sourceMessageIds,
    });
  }

  if (directives.length === 0 && warnings.length === 0) {
    const reasons = skipped.filter(s => s.code !== "NON_VIDEO").map(s => s.message).slice(0, 3);
    warnings.push(
      reasons.length > 0
        ? `已启用真口型同步，但无可替换的静音单人口播视频段：${reasons.join(" ")}`
        : "已启用真口型同步，但当前成片不含可替换的静音口播视频段，已保留原画面。",
    );
  }
  return { directives, skipped, warnings, identityConstraint };
}

/** 将真口型分段审查摘要与额外告警安全合并到原 finishing_qc 回执 JSON 中。 */
export function enrichFinishingQcReceiptJson(
  baseReceiptJson: string,
  extraWarnings: readonly string[],
  lipAudit?: PersistedLipSyncAudit,
): string {
  const hasExtraWarnings = extraWarnings.length > 0;
  const hasLipAudit = Boolean(lipAudit && (lipAudit.authorized || lipAudit.segments.length > 0));
  if (!hasExtraWarnings && !hasLipAudit) return baseReceiptJson;
  try {
    const parsed = JSON.parse(baseReceiptJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || parsed.kind !== "finishing_qc") return baseReceiptJson;
    const prevWarnings = Array.isArray(parsed.warnings)
      ? parsed.warnings.filter((item): item is string => typeof item === "string")
      : [];
    const mergedWarnings = [...prevWarnings];
    for (const w of extraWarnings) if (w && !mergedWarnings.includes(w)) mergedWarnings.push(w);
    parsed.warnings = mergedWarnings;
    if (hasLipAudit && lipAudit) {
      const facts = parsed.facts && typeof parsed.facts === "object" ? (parsed.facts as Record<string, unknown>) : null;
      const frameWidth = typeof facts?.width === "number" && Number.isFinite(facts.width) && facts.width > 0 ? facts.width : undefined;
      const frameHeight = typeof facts?.height === "number" && Number.isFinite(facts.height) && facts.height > 0 ? facts.height : undefined;
      parsed.lipSync = {
        authorized: lipAudit.authorized,
        authMode: lipAudit.authMode,
        sourceMessageCount: lipAudit.sourceMessageCount,
        identityConstraint: lipAudit.identityConstraint,
        segments: lipAudit.segments.map(seg => {
          const mouthRoi = sanitizePersistedMouthRoi(seg.mouthRoi, frameWidth, frameHeight);
          return {
            segmentIndex: seg.segmentIndex,
            status: seg.status,
            startMs: seg.startMs,
            endMs: seg.endMs,
            activeFrames: seg.activeFrames,
            protectedFrames: seg.protectedFrames,
            ...(seg.multiFaceFrames !== undefined ? { multiFaceFrames: seg.multiFaceFrames } : {}),
            ...(seg.occludedFrames !== undefined ? { occludedFrames: seg.occludedFrames } : {}),
            ...(seg.reasonCode ? { reasonCode: seg.reasonCode } : {}),
            ...(seg.meanSeamL1 !== undefined ? { meanSeamL1: seg.meanSeamL1 } : {}),
            ...(seg.meanOpenVoicedPx !== undefined ? { meanOpenVoicedPx: seg.meanOpenVoicedPx } : {}),
            ...(seg.meanOpenSilentPx !== undefined ? { meanOpenSilentPx: seg.meanOpenSilentPx } : {}),
            ...(mouthRoi ? { mouthRoi } : {}),
          };
        }),
      };
    }
    return JSON.stringify(parsed);
  } catch {
    return baseReceiptJson;
  }
}
