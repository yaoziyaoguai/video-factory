import type {
  ContentSource,
  MaterialProvider,
  MediaContent,
  MessageReferences,
  RevisionRef,
  SubtitleStyle,
  UploadAttachment,
} from "../../shared/agent/generated/contracts.js";
import { getArtifactRow, getRevisionRow, rowToArtifactRevision } from "./artifact-store.js";
import { getConversation, projectBoundContinueContext, type MessageRow, type RequestRow } from "./conversation-store.js";
import {
  getWorkRow,
  isSourceBoundContinueContext,
  listWorkRows,
  parseCreationState,
  relatedWorkFeedback,
  sameContentSource,
  verifyBoundContinueSource,
  workInFlight,
} from "./creative-work.js";
import { stmt, type AgentDatabase } from "./db.js";
import { classifyRenderWaitIntent } from "./render-wait-intent.js";
import { isWatchOnlyInstruction } from "./director/review-intent.js";
import { readWorkDirectorMemoryRow, type DirectorWorkMemory } from "./director/work-memory.js";
import { AgentError } from "./errors.js";
import { captureStockConfigs } from "./free-service-settings.js";
import { hasExtendedInstructionFacts, readInstructionFacts } from "./instruction-facts.js";
import { StockClient } from "./stock-providers.js";
import { resolvedSubtitle } from "./subtitle-service.js";

export const SUBTITLE_FROM_UPLOAD_TOOL_NAME = "subtitle_from_upload" as const;
export const COMPOSE_SUBTITLED_AUDIO_TOOL_NAME = "compose_subtitled_audio" as const;

/** mixed_concat 本地合成总时长上限（与 artifact-store 一致）。 */
export const MAX_SUBTITLE_SHORTCUT_RENDER_MS = 120_000;

/**
 * 与契约 ProjectRenderRequestOperation.inputs / LocalRenderOperation.inputs / MixedConcatSegments 上限 24
 * 及 MixedConcatNarration.inputSlot（0..23）保持单一来源一致：原上传音频占 1 槽，视频候选上限为 23。
 */
export const MAX_RENDER_OPERATION_INPUTS = 24;
export const MAX_COMPOSE_SUBTITLED_AUDIO_CANDIDATES = MAX_RENDER_OPERATION_INPUTS - 1;

/** 匀速拼接单段最短时长（ms），保证在 24fps 下每段至少包含完整帧而不人为限制合理多段。 */
const MIN_UNIFORM_SEGMENT_MS = 100;

export interface SubtitleUploadShortcut {
  kind: "upload";
  hint: string;
  ownerId: string;
  conversationId: string;
  requestId: string;
  messageId: string;
  source: RevisionRef;
  blobId: string;
  mimeType: MediaContent["mimeType"];
  fileName: string;
  durationMs: number;
  defaultTitle: string;
}

export interface SubtitleContinueShortcut {
  kind: "continue";
  hint: string;
  ownerId: string;
  conversationId: string;
  requestId: string;
  messageId: string;
  workId: string;
  workTitle: string;
  groupId: string;
  itemId: string;
  itemLabel: string;
  confirmationId: string;
  subtitleSource: Extract<ContentSource, { kind: "artifact_revision" }>;
  subtitleRevisionNumber: number;
  subtitleCueCount: number;
  subtitleStylePreset: SubtitleStyle;
  audioSource: Extract<ContentSource, { kind: "artifact_revision" }>;
  audioBlobId: string;
  audioMimeType: MediaContent["mimeType"];
  audioDurationMs: number;
  audioFileName: string | null;
  enabledVideoProviders: MaterialProvider[];
}

export type SubtitleShortcutResolution = SubtitleUploadShortcut | SubtitleContinueShortcut;

/** 与前端 WorkStagePanel 字幕普通「用这版字幕继续制作」按钮文案精确对齐，不引入自由文本分类器。 */
export function buildSubtitleContinueButtonText(itemLabel: string, revisionNumber: number): string {
  return `已认可「${itemLabel}」v${revisionNumber} 这版字幕，请用这版字幕继续制作。`;
}

function sanitizeDisplayText(raw: string, maxChars: number): string {
  return [...raw.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, " ").replace(/\s+/gu, " ").trim()]
    .slice(0, maxChars)
    .join("");
}

function defaultWorkTitleFromUpload(fileName: string, mimeType: MediaContent["mimeType"]): string {
  const withoutExt = fileName.replace(/\.[^./\\]{1,12}$/u, "");
  const clean = sanitizeDisplayText(withoutExt, 40);
  if (clean) return clean;
  return mimeType.startsWith("video/") ? "上传视频字幕" : "上传音频字幕";
}

/** 核对 director_continuations 真实在途状态（与 schema 约束一致：armed_on_proposal / waiting_for_run / enqueued / running）。 */
function hasActiveContinuation(db: AgentDatabase, ownerId: string, conversationId: string, requestId: string): boolean {
  return Boolean(
    stmt(db, `
      SELECT 1 FROM director_continuations
      WHERE continuation_request_id = ?
         OR (owner_id = ? AND conversation_id = ? AND state IN ('armed_on_proposal', 'waiting_for_run', 'enqueued', 'running'))
      LIMIT 1
    `).get(requestId, ownerId, conversationId),
  );
}

function hasConversationBusyWork(db: AgentDatabase, conversationId: string): boolean {
  const inFlightRun = stmt(db, `
    SELECT 1 FROM production_runs
    WHERE conversation_id = ? AND state IN ('queued', 'running', 'unknown', 'cancel_requested')
    LIMIT 1
  `).get(conversationId);
  if (inFlightRun) return true;
  const readyProposal = stmt(db, `
    SELECT 1 FROM proposals
    WHERE conversation_id = ? AND state = 'ready'
    LIMIT 1
  `).get(conversationId);
  if (readyProposal) return true;
  const activeEditJob = stmt(db, `
    SELECT 1 FROM edit_jobs
    WHERE conversation_id = ? AND state IN ('queued', 'running', 'ready')
    LIMIT 1
  `).get(conversationId);
  return Boolean(activeEditJob);
}

function blobActive(db: AgentDatabase, ownerId: string, blobId: string): boolean {
  return Boolean(
    stmt(db, "SELECT 1 FROM production_blobs WHERE id = ? AND owner_id = ? AND purged_at IS NULL").get(blobId, ownerId),
  );
}

function revisionOriginKind(db: AgentDatabase, revisionId: string): string | null {
  const value = stmt(db, "SELECT origin_kind FROM artifact_revisions WHERE id = ?").pluck().get(revisionId);
  return typeof value === "string" ? value : null;
}

function hasDirectorPreferenceConflict(memory: DirectorWorkMemory): boolean {
  const goal = memory.goal;
  if (
    goal
    && (
      goal.targetDurationSeconds != null
      || goal.aspectRatio != null
      || (typeof goal.audioPreference === "string" && goal.audioPreference.trim().length > 0)
      || (typeof goal.notes === "string" && goal.notes.trim().length > 0)
    )
  ) {
    return true;
  }
  return (
    memory.characters.length > 0
    || memory.dialogues.length > 0
    || memory.shots.length > 0
    || memory.constraints.length > 0
    || memory.referenceSamples.length > 0
  );
}

export interface UniformVideoClip {
  inputSlot: number;
  videoDurationMs: number;
}

export interface UniformVideoSegmentAllocation {
  inputSlot: number;
  startMs: 0;
  durationMs: number;
}

/**
 * 为已核实的免费视频片段按正常 1x 匀速分配覆盖整段原声的时间线区间（不加速、不循环、不丢弃任何已选片段）。
 * 总可用时长不足或均分后出现过短片段时返回明确不足信息，供模型重选或补充候选。
 */
export function allocateUniformVideoSegments(
  clips: readonly UniformVideoClip[],
  targetDurationMs: number,
):
  | { ok: true; segments: UniformVideoSegmentAllocation[] }
  | { ok: false; reason: "insufficient_duration" | "too_many_clips"; totalAvailableMs: number; targetDurationMs: number } {
  const totalAvailableMs = clips.reduce((sum, clip) => sum + Math.max(0, Math.floor(clip.videoDurationMs)), 0);
  const target = Math.ceil(targetDurationMs);
  if (clips.length === 0 || target <= 0 || totalAvailableMs < target) {
    return { ok: false, reason: "insufficient_duration", totalAvailableMs, targetDurationMs: target };
  }
  if (clips.length > 1 && Math.floor(target / clips.length) < MIN_UNIFORM_SEGMENT_MS) {
    return { ok: false, reason: "too_many_clips", totalAvailableMs, targetDurationMs: target };
  }

  const capacities = clips.map(clip => Math.floor(clip.videoDurationMs));
  const allocated = new Array<number>(clips.length).fill(0);
  const active = new Set<number>(clips.map((_, index) => index));
  let remaining = target;

  // 注水均分：短片段用满可用时长，余量均匀分配给仍有富余的片段，确保每段均 <= 自身真实时长且总和严格等于 target。
  while (remaining > 0 && active.size > 0) {
    const share = Math.floor(remaining / active.size);
    let cappedAny = false;
    if (share === 0) {
      for (const index of active) {
        if (remaining === 0) break;
        if (allocated[index]! < capacities[index]!) {
          allocated[index]! += 1;
          remaining -= 1;
        }
      }
      break;
    }
    for (const index of [...active]) {
      const spare = capacities[index]! - allocated[index]!;
      if (spare <= share) {
        allocated[index]! += spare;
        remaining -= spare;
        active.delete(index);
        cappedAny = true;
      }
    }
    if (!cappedAny) {
      let extra = remaining - share * active.size;
      for (const index of active) {
        const add = share + (extra > 0 ? 1 : 0);
        if (extra > 0) extra -= 1;
        allocated[index]! += add;
        remaining -= add;
      }
    }
  }

  if (remaining !== 0 || allocated.some(ms => ms <= 0)) {
    return { ok: false, reason: "insufficient_duration", totalAvailableMs, targetDurationMs: target };
  }
  return {
    ok: true,
    segments: clips.map((clip, index) => ({
      inputSlot: clip.inputSlot,
      startMs: 0,
      durationMs: allocated[index]!,
    })),
  };
}

function resolveUploadBranch(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  request: RequestRow,
  message: MessageRow,
  refArtifacts: readonly RevisionRef[],
  facts: NonNullable<ReturnType<typeof readInstructionFacts>>,
  uploads: readonly UploadAttachment[],
  reusableWorkId?: string,
): SubtitleUploadShortcut | null {
  if (uploads.length !== 1) return null;
  if (facts.subtitleGoal !== "positive") return null;

  // 默认要求当前会话 0 既有作品以消除归属歧义；仅当同请求首次建作品后重试时，允许复用本请求建出的唯一空作品。
  const works = listWorkRows(db, scope.conversationId, 2);
  if (reusableWorkId) {
    if (
      works.length !== 1
      || works[0]!.id !== reusableWorkId
      || workInFlight(db, reusableWorkId)
      || parseCreationState(works[0]!).groups.length > 0
    ) {
      return null;
    }
  } else if (works.length > 0) {
    return null;
  }

  const upload = uploads[0]!;
  if (
    !upload?.source?.artifactId
    || !upload.source.revisionId
    || typeof upload.blobId !== "string"
    || typeof upload.mimeType !== "string"
    || (!upload.mimeType.startsWith("audio/") && !upload.mimeType.startsWith("video/"))
    || (upload.mimeType.startsWith("video/") && upload.facts?.hasAudio === false)
    || upload.durationMs === null
    || !Number.isFinite(upload.durationMs)
    || upload.durationMs <= 0
  ) {
    return null;
  }

  if (
    refArtifacts.some(
      ref => ref.artifactId !== upload.source.artifactId || ref.revisionId !== upload.source.revisionId,
    )
  ) {
    return null;
  }

  const artifact = getArtifactRow(db, scope.ownerId, upload.source.artifactId);
  const rev = artifact && artifact.conversation_id === scope.conversationId
    ? getRevisionRow(db, upload.source.artifactId, upload.source.revisionId)
    : undefined;
  if (
    !artifact
    || !rev
    || artifact.work_id !== null
    || artifact.head_revision_id !== rev.id
    || revisionOriginKind(db, rev.id) !== "user_upload"
  ) {
    return null;
  }
  const content = rowToArtifactRevision(rev).content;
  if (
    content.format !== "media"
    || content.blobId !== upload.blobId
    || content.mimeType !== upload.mimeType
    || content.dub !== undefined
    || content.durationMs === null
    || !Number.isFinite(content.durationMs)
    || content.durationMs <= 0
  ) {
    return null;
  }
  if (!blobActive(db, scope.ownerId, content.blobId)) return null;

  // 若消息带“刚才/之前上传”回指且会话里还存在其他上传媒体，交回完整 Pi 自行消歧。
  if (facts.recentUploadBackReference) {
    const otherUploads = stmt(db, `
      SELECT 1 FROM artifacts a
      WHERE a.owner_id = ? AND a.conversation_id = ? AND a.id != ?
        AND EXISTS (SELECT 1 FROM artifact_revisions r WHERE r.artifact_id = a.id AND r.origin_kind = 'user_upload')
      LIMIT 1
    `).get(scope.ownerId, scope.conversationId, artifact.id);
    if (otherUploads) return null;
  }

  const safeFileName = sanitizeDisplayText(upload.facts?.fileName || artifact.title || "上传媒体", 80) || "上传媒体";
  const defaultTitle = defaultWorkTitleFromUpload(safeFileName, content.mimeType);
  const mediaKindLabel = content.mimeType.startsWith("video/") ? "有声视频" : "音频";
  const durationSec = (content.durationMs / 1000).toFixed(1);
  // 严禁将文件名等用户可控不可信文本拼进系统指令 hint，仅保留受控元数据（用户原消息已含文件名）。
  const hint = [
    "系统快捷策略（仅受控元数据，不含用户可控文本）：",
    `meta={kind:upload,mediaType:${content.mimeType},durationMs:${content.durationMs},durationSec:${durationSec}}。`,
    `本轮为单份上传${mediaKindLabel}的纯字幕草稿场景，请直接调用一次 subtitle_from_upload 为本轮上传媒体创建作品并生成带时间码字幕草稿交给用户在工作台校对；`,
    "上传源已由服务端绑定，不要猜测正文或重复调用。",
  ].join("");

  return {
    kind: "upload",
    hint,
    ownerId: scope.ownerId,
    conversationId: scope.conversationId,
    requestId: request.id,
    messageId: message.id,
    source: { artifactId: artifact.id, revisionId: rev.id },
    blobId: content.blobId,
    mimeType: content.mimeType,
    fileName: safeFileName,
    durationMs: content.durationMs,
    defaultTitle,
  };
}

function loadCommonShortcutBase(db: AgentDatabase, requestId: string, messageId: string) {
  if (!requestId || !messageId) return null;

  const request = stmt(db, "SELECT * FROM requests WHERE id = ?").get(requestId) as RequestRow | undefined;
  if (
    !request
    || (request.state !== "queued" && request.state !== "running")
    || request.stop_requested !== 0
    || request.delivery_closed !== 0
    || request.skill_id !== null
    || request.target_json !== null
    || request.message_id !== messageId
  ) {
    return null;
  }

  const conversation = getConversation(db, request.owner_id, request.conversation_id);
  if (!conversation || conversation.archived_at) return null;

  const scope = { ownerId: request.owner_id, conversationId: request.conversation_id };
  if (hasActiveContinuation(db, scope.ownerId, scope.conversationId, request.id)) return null;
  if (hasConversationBusyWork(db, scope.conversationId)) return null;

  // 同请求只能包含当前这一条用户消息；一旦出现 steering 插话立即退出快捷路径。
  const requestUserRows = stmt(db, `
    SELECT id FROM messages
    WHERE conversation_id = ? AND owner_id = ? AND request_id = ? AND role = 'user'
    ORDER BY created_seq ASC, rowid ASC
  `).all(scope.conversationId, scope.ownerId, request.id) as { id: string }[];
  if (requestUserRows.length !== 1 || requestUserRows[0]?.id !== messageId) return null;

  const message = stmt(db, "SELECT * FROM messages WHERE id = ? AND owner_id = ?")
    .get(messageId, scope.ownerId) as MessageRow | undefined;
  if (
    !message
    || message.conversation_id !== scope.conversationId
    || message.request_id !== request.id
    || message.role !== "user"
    || message.kind !== "chat"
    || message.target_json !== null
    || message.feedback_json !== null
    || (message.review_context_json !== null && message.review_confirmation_json !== null)
  ) {
    return null;
  }

  const librarySelections = message.library_selections_json
    ? (JSON.parse(message.library_selections_json) as unknown[])
    : [];
  if (!Array.isArray(librarySelections) || librarySelections.length > 0) return null;

  const references = JSON.parse(message.references_json) as Partial<MessageReferences>;
  if (
    (references.proposalIds?.length ?? 0) > 0
    || (references.runIds?.length ?? 0) > 0
    || (references.materialBatchIds?.length ?? 0) > 0
  ) {
    return null;
  }
  const refArtifacts = Array.isArray(references.artifacts) ? references.artifacts : [];

  // 严格读取入库冻结事实，绝不按原文补算缺失/篡改的授权。
  const facts = readInstructionFacts(message);
  if (!facts || facts.delegated || facts.pureStatusInquiry) return null;
  if (hasExtendedInstructionFacts(facts) ? facts.watchOnly : isWatchOnlyInstruction(message.text)) return null;

  const uploads = message.uploads_json ? (JSON.parse(message.uploads_json) as UploadAttachment[]) : [];
  if (!Array.isArray(uploads)) return null;

  return { request, scope, message, refArtifacts, facts, uploads };
}

/** 仅供 subtitle_from_upload 工具执行期复核；支持在同请求重试时安全复用本请求先前创建的唯一正常作品。 */
export function resolveSubtitleUploadShortcut(
  db: AgentDatabase,
  requestId: string,
  messageId: string,
  options?: { reusableWorkId?: string },
): SubtitleUploadShortcut | null {
  const base = loadCommonShortcutBase(db, requestId, messageId);
  if (
    !base
    || base.uploads.length === 0
    || base.message.review_context_json !== null
    || base.message.review_confirmation_json !== null
  ) {
    return null;
  }
  return resolveUploadBranch(
    db,
    base.scope,
    base.request,
    base.message,
    base.refArtifacts,
    base.facts,
    base.uploads,
    options?.reusableWorkId,
  );
}

/**
 * 仅对两类最小无歧义字幕高频场景返回收窄快捷策略，依赖冻结授权事实与数据库实时核验：
 * 1) upload：当轮唯一上传音频/有声视频、冻结事实为纯字幕正向、会话无既有作品与其他任务歧义；
 * 2) continue：明确普通「用这版字幕继续制作」按钮、精确已认可 vN 字幕、原上传音频唯一、无其他工作或偏好冲突且存在已启用免费视频素材源。
 * 任一前提缺失、冲突或发生插话均返回 null，交回完整 Pi 策略。
 */
export function resolveSubtitleShortcut(
  db: AgentDatabase,
  requestId: string,
  messageId: string,
): SubtitleShortcutResolution | null {
  const base = loadCommonShortcutBase(db, requestId, messageId);
  if (!base) return null;
  const { request, scope, message, refArtifacts, facts, uploads } = base;

  // 分支 1：纯上传生成字幕草稿
  if (uploads.length > 0 && message.review_context_json === null && message.review_confirmation_json === null) {
    return resolveUploadBranch(db, scope, request, message, refArtifacts, facts, uploads);
  }

  // 分支 2：已认可精确 vN 字幕 + 唯一原上传音频 + 明确「用这版字幕继续制作」或一步「认可并继续」按钮
  if (uploads.length === 0 && (message.review_context_json !== null || message.review_confirmation_json !== null)) {
    if (facts.cancelOrDefer || facts.explicitInstructionChange) return null;
    if ((hasExtendedInstructionFacts(facts) ? facts.renderWaitKind : classifyRenderWaitIntent(message.text).kind) !== "none") return null;

    const approved = resolveApprovedSubtitleContinueButton(db, scope, message);
    if (!approved) return null;
    const { work, state, group, item, confirmationId, subtitleSource, subArtifact, subRev, subContent } = approved;
    if (
      refArtifacts.some(
        ref => ref.artifactId !== subtitleSource.artifactId || ref.revisionId !== subtitleSource.revisionId,
      )
    ) {
      return null;
    }

    // 当前会话只存在这一件作品，无在途制作，且作品内只有这一组这一项已认可字幕。
    const works = listWorkRows(db, scope.conversationId, 2);
    if (works.length !== 1 || works[0]!.id !== work.id) return null;
    if (workInFlight(db, work.id)) return null;
    if (state.editJobId || state.groups.length !== 1 || group.items.length !== 1) return null;

    // 核对字幕指向唯一原始上传音频（非配音、非视频、未清理、时长在本地合成上限内）。
    const audioRef = subContent.source;
    const audioArtifact = getArtifactRow(db, scope.ownerId, audioRef.artifactId);
    const audioRev = audioArtifact && audioArtifact.conversation_id === scope.conversationId
      ? getRevisionRow(db, audioRef.artifactId, audioRef.revisionId)
      : undefined;
    if (
      !audioArtifact
      || !audioRev
      || (audioArtifact.work_id !== null && audioArtifact.work_id !== work.id)
      || audioArtifact.head_revision_id !== audioRev.id
      || revisionOriginKind(db, audioRev.id) !== "user_upload"
    ) {
      return null;
    }
    const audioContent = rowToArtifactRevision(audioRev).content;
    if (
      audioContent.format !== "media"
      || (audioContent.mimeType !== "audio/wav" && audioContent.mimeType !== "audio/mpeg")
      || audioContent.dub !== undefined
      || audioContent.durationMs === null
      || !Number.isFinite(audioContent.durationMs)
      || audioContent.durationMs <= 0
      || audioContent.durationMs > MAX_SUBTITLE_SHORTCUT_RENDER_MS
    ) {
      return null;
    }
    if (!blobActive(db, scope.ownerId, audioContent.blobId)) return null;

    // 确保会话内没有其他用户上传/作品库导入素材或独立脚本文稿，避免忽略用户自带画面/配乐/策划稿。
    const otherAssets = stmt(db, `
      SELECT 1 FROM artifacts a
      WHERE a.owner_id = ? AND a.conversation_id = ?
        AND a.id NOT IN (?, ?)
        AND (
          a.kind IN ('script', 'prompt', 'analysis', 'project', 'file')
          OR EXISTS (
            SELECT 1 FROM artifact_revisions r
            WHERE r.artifact_id = a.id AND r.origin_kind IN ('user_upload', 'library_import')
          )
        )
      LIMIT 1
    `).get(scope.ownerId, scope.conversationId, audioArtifact.id, subArtifact.id);
    if (otherAssets) return null;

    // 无未应用作品意见，无导演记忆里的偏好/镜头/约束冲突（仅允许自动派生的 latestSubtitle）。
    const feedback = relatedWorkFeedback(
      db,
      scope.conversationId,
      { workIds: [work.id], artifactIds: [subArtifact.id, audioArtifact.id] },
      1,
    );
    if (feedback.length > 0) return null;

    const memoryRow = readWorkDirectorMemoryRow(db, scope.ownerId, scope.conversationId, work.id);
    if (memoryRow && hasDirectorPreferenceConflict(memoryRow.memory)) return null;

    // 必须至少存在一个已启用且就绪的免费视频素材源，否则交回完整 Pi 处理。
    const stockClient = new StockClient(captureStockConfigs(db));
    const enabledVideoProviders = stockClient.enabledProvidersForKind("video");
    if (enabledVideoProviders.length === 0) return null;

    const safeWorkTitle = sanitizeDisplayText(work.title, 60) || "字幕配音视频";
    const safeAudioFileName = audioContent.upload?.fileName
      ? sanitizeDisplayText(audioContent.upload.fileName, 80)
      : sanitizeDisplayText(audioArtifact.title, 80) || null;
    const durationSec = (audioContent.durationMs / 1000).toFixed(1);
    const providerList = enabledVideoProviders.join("、");

    // 严禁将作品名、文件名、字幕正文、音频或截帧等不可信/受限内容拼入系统 hint；
    // 仅传递受控结构化元数据（ID/版本号/数值时长/条数/已启用枚举来源）并与指令隔离。
    const hint = [
      "系统快捷策略（仅受控元数据，不含作品名、文件名或字幕正文）：",
      `meta={kind:continue,workId:${work.id},subtitleArtifactId:${subArtifact.id},subtitleRevisionId:${subRev.id},subtitleVersion:v${subRev.revision_number},cueCount:${subContent.cues.length},audioDurationMs:${audioContent.durationMs},audioDurationSec:${durationSec},enabledVideoProviders:[${providerList}]}。`,
      `参考用户原始消息中的既有上下文，先调用 search_materials（kind="video"，workId="${work.id}"）检索合适的免费视频素材，`,
      `选择 1 到 ${MAX_COMPOSE_SUBTITLED_AUDIO_CANDIDATES} 个清晰且有效总时长不少于 ${durationSec}s 的本轮免费候选（正常 1x 匀速播放，不加速、不截断原声），`,
      "再调用 compose_subtitled_audio 仅传入 candidateIds 完成导入与本地混剪；",
      "不得请求回读字幕正文，若素材不足或不可用请重新检索或补充候选。",
    ].join("");

    return {
      kind: "continue",
      hint,
      ownerId: scope.ownerId,
      conversationId: scope.conversationId,
      requestId: request.id,
      messageId: message.id,
      workId: work.id,
      workTitle: safeWorkTitle,
      groupId: group.id,
      itemId: item.id,
      itemLabel: item.label,
      confirmationId,
      subtitleSource,
      subtitleRevisionNumber: subRev.revision_number,
      subtitleCueCount: subContent.cues.length,
      subtitleStylePreset: subContent.stylePreset,
      audioSource: {
        kind: "artifact_revision",
        artifactId: audioArtifact.id,
        revisionId: audioRev.id,
        digest: audioRev.digest,
      },
      audioBlobId: audioContent.blobId,
      audioMimeType: audioContent.mimeType,
      audioDurationMs: audioContent.durationMs,
      audioFileName: safeAudioFileName,
      enabledVideoProviders,
    };
  }

  return null;
}

/** 与前端 WorkStagePanel 字幕一步「认可并继续」按钮文案精确对齐，不引入自由文本分类器。 */
export function buildSubtitleApproveAndContinueButtonText(itemLabel: string, revisionNumber: number): string {
  return `认可「${itemLabel}」v${revisionNumber} 这版字幕并继续制作。`;
}

/**
 * 核对字幕继续按钮精确 vN 文本，不接受夹带额外偏好/条件的自由改写：
 * - 一步 approve_and_continue 仅匹配一步按钮文案；
 * - 显式 continue（含一步失败回合重试转成的继续消息）匹配原两步或一步精确按钮文案。
 */
export function matchesSubtitleContinueButtonText(
  message: Pick<MessageRow, "text" | "review_confirmation_json">,
  itemLabel: string,
  revisionNumber: number,
): boolean {
  const normalizedText = message.text.normalize("NFKC").trim();
  const expectedApproveContinueText = buildSubtitleApproveAndContinueButtonText(itemLabel, revisionNumber)
    .normalize("NFKC")
    .trim();
  if (message.review_confirmation_json !== null) {
    return normalizedText === expectedApproveContinueText;
  }
  const expectedContinueText = buildSubtitleContinueButtonText(itemLabel, revisionNumber)
    .normalize("NFKC")
    .trim();
  return normalizedText === expectedContinueText || normalizedText === expectedApproveContinueText;
}

/**
 * 共用的已认可单字幕稿继续按钮核验（resolveSubtitleShortcut 入口与 executor 渲染快收尾后备分支共享）：
 * 仅接受严格投影出的单项绑定 continue（含一步 approve_and_continue 及原两步 continue），
 * 核对当前作品、审阅组/事项、当前草稿与已认可版本一致、头修订摘要一致、真实认可记录与精确按钮文案。
 */
export function resolveApprovedSubtitleContinueButton(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  message: Pick<MessageRow, "text" | "review_context_json" | "review_confirmation_json">,
) {
  const reviewContext = projectBoundContinueContext(message);
  if (!reviewContext || !isSourceBoundContinueContext(reviewContext) || reviewContext.source.kind !== "artifact_revision") {
    return null;
  }

  let bound: ReturnType<typeof verifyBoundContinueSource>;
  try {
    bound = verifyBoundContinueSource(db, scope, reviewContext);
  } catch (error) {
    if (error instanceof AgentError) return null;
    throw error;
  }
  if (bound.source.kind !== "artifact_revision") return null;

  const work = getWorkRow(db, scope.ownerId, bound.workId);
  if (!work || work.conversation_id !== scope.conversationId) return null;
  const state = parseCreationState(work);
  const group = state.groups.find(entry => entry.id === bound.groupId);
  const item = group?.items.find(entry => entry.id === bound.itemId);
  if (
    !item
    || item.role !== "subtitle"
    || !item.draft
    || !item.approved
    || !item.confirmationId
    || !sameContentSource(item.draft, bound.source)
    || !sameContentSource(item.approved, bound.source)
  ) {
    return null;
  }

  const subArtifact = getArtifactRow(db, scope.ownerId, bound.source.artifactId);
  const subRev = subArtifact && subArtifact.conversation_id === scope.conversationId
    ? getRevisionRow(db, bound.source.artifactId, bound.source.revisionId)
    : undefined;
  if (
    !subArtifact
    || !subRev
    || subArtifact.work_id !== work.id
    || subArtifact.head_revision_id !== subRev.id
    || subRev.digest !== bound.source.digest
    || subRev.revision_number < 1
  ) {
    return null;
  }

  const subContent = rowToArtifactRevision(subRev).content;
  if (subContent.format !== "subtitles" || subContent.cues.length === 0) return null;

  // 精确核对真实 work_review_confirmations 认可记录。
  try {
    resolvedSubtitle(db, scope, work.id, {
      track: { artifactId: subArtifact.id, revisionId: subRev.id },
      mode: "burn_in",
    });
  } catch (error) {
    if (error instanceof AgentError) return null;
    throw error;
  }

  if (!matchesSubtitleContinueButtonText(message, item.label, subRev.revision_number)) return null;

  return {
    work,
    state,
    group: group!,
    item,
    confirmationId: item.confirmationId,
    subtitleSource: bound.source,
    subArtifact,
    subRev,
    subContent,
  };
}
