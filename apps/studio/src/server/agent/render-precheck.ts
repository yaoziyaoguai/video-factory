import type {
  ContentSourceInput,
  InputRef,
  ToolRenderProject,
} from "../../shared/agent/generated/contracts.js";
import {
  getArtifactRow,
  getRevisionRow,
  type RenderFileProbe,
} from "./artifact-store.js";
import { requireWork } from "./creative-work.js";
import type { AgentDatabase } from "./db.js";
import { AgentError, AgentToolError } from "./errors.js";
import type {
  AggregatedNarrationAudioDecision,
  AggregatedSubtitleDecision,
} from "./instruction-facts.js";
import {
  parseLipSyncConfig,
  resolveRealUserLipAuthorization,
  validateMixedConcatLipSyncContract,
  type LipSyncRequestConfig,
} from "./lip-contract.js";
import { validateOperationDag } from "./render-inputs.js";
import { findWorkSubtitleStatusForSourceBlob } from "./subtitle-service.js";

// 纯结构化本地渲染预检（零自然语言句法正则）：
// 1) 权限与物理媒体核验：一次性核实目标作品与全部 artifact_revision 引用的跨会话/跨作品边界，严格解析 content_json；
// 2) 音轨/口型物理冲突校验：直接尊重模型显式提交的 segments[].originalGain、narration、music、lipSync 参数，
//    仅对启用同人口型同步时的物理冲突（参考图归属不合法、与 copy_if_compatible 互斥、目标段 originalGain > 0 串音）硬拦截；
// 3) 待审字幕直出初剪草稿与已认可/手改保护：允许模型绑定同源新生成的待审字幕草稿（draft_pending_approval）直出初剪成片草稿
//    （绝不伪造 approved 记录）；但作品下已存在用户手改或已认可的同源字幕轨时，禁止丢弃或用未审草稿静默覆盖。

export type NarrationAudioPolicyIntent = AggregatedNarrationAudioDecision;

/** 过渡兼容导出：不再扫描聊天原文猜测原声策略，返回中性默认值。 */
export function analyzeNarrationAudioPolicy(_userTexts: readonly string[]): NarrationAudioPolicyIntent {
  return {
    mode: "unspecified",
    explicitFullReplace: false,
    hasAmbientOrMix: false,
    hasPartialNarration: false,
    hasPreserveOriginal: false,
    conflict: false,
    factsCorrupt: false,
  };
}

export interface VerifiedRenderMediaIndex {
  blobIdByRefKey: ReadonlyMap<string, string | null>;
}

function revKey(artifactId: string, revisionId: string): string {
  return `rev:${artifactId}:${revisionId}`;
}

function blobKey(blobId: string): string {
  return `blob:${blobId}`;
}

export interface VerifyRenderScopeOptions {
  deferNewWorkExistenceForWorkId?: string;
}

/**
 * 权限优先：一次性核实目标作品与全部 artifact_revision 引用的跨会话/跨作品边界，
 * 严格解析 content_json（损坏即 fail-closed，绝不静默吞 JSON 异常），并缓存每个唯一媒体引用的 blobId。
 */
export function verifyRenderScopeAndMediaRefs(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  project: ToolRenderProject,
  options?: VerifyRenderScopeOptions,
): VerifiedRenderMediaIndex {
  const deferringNewWork =
    options?.deferNewWorkExistenceForWorkId !== undefined
    && options.deferNewWorkExistenceForWorkId === project.workId;
  const targetWorkId = deferringNewWork
    ? project.workId
    : requireWork(db, scope.ownerId, scope.conversationId, project.workId).id;
  const checkedArtifacts = new Map<string, { id: string }>();
  const blobIdByRefKey = new Map<string, string | null>();

  const checkArtifactRef = (artifactId: string, revisionId: string): void => {
    const key = revKey(artifactId, revisionId);
    if (blobIdByRefKey.has(key)) return;
    let art = checkedArtifacts.get(artifactId);
    if (!art) {
      const row = getArtifactRow(db, scope.ownerId, artifactId);
      if (!row || row.conversation_id !== scope.conversationId) {
        throw new AgentToolError("NOT_FOUND", "引用的素材修订不存在或不属于当前会话。");
      }
      if (row.work_id !== null && row.work_id !== targetWorkId) {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", "不能把其他作品的专属产物直接混入当前作品渲染。");
      }
      art = { id: row.id };
      checkedArtifacts.set(artifactId, art);
    }
    const rev = getRevisionRow(db, art.id, revisionId);
    if (!rev) {
      throw new AgentToolError("NOT_FOUND", "引用的素材修订不存在或不属于当前会话。");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rev.content_json);
    } catch {
      throw new AgentToolError("INVALID_INPUT", "引用的素材修订内容记录损坏，无法核实媒体信息。");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new AgentToolError("INVALID_INPUT", "引用的素材修订内容格式无效，无法核实媒体信息。");
    }
    const content = parsed as { format?: unknown; blobId?: unknown };
    blobIdByRefKey.set(
      key,
      content.format === "media" && typeof content.blobId === "string" ? content.blobId : null,
    );
  };

  for (const src of project.inputSources as readonly ContentSourceInput[]) {
    if (src.kind === "artifact_revision") checkArtifactRef(src.artifactId, src.revisionId);
  }
  for (const op of project.operations) {
    for (const inp of op.inputs) {
      if (inp.kind === "artifact_revision") {
        checkArtifactRef(inp.artifactId, inp.revisionId);
      } else if (inp.kind === "blob") {
        const key = blobKey(inp.blobId);
        if (!blobIdByRefKey.has(key)) blobIdByRefKey.set(key, inp.blobId);
      }
    }
    if (
      (op.parameters.assembly === "mixed_concat" || op.parameters.assembly === "timed_narrated_concat")
      && op.parameters.subtitles
    ) {
      checkArtifactRef(op.parameters.subtitles.track.artifactId, op.parameters.subtitles.track.revisionId);
      for (const extra of op.parameters.subtitles.otherTracks ?? []) {
        checkArtifactRef(extra.artifactId, extra.revisionId);
      }
    }
  }
  return { blobIdByRefKey };
}

function resolveBlobIdForInput(
  mediaIndex: VerifiedRenderMediaIndex,
  input: InputRef | undefined,
): string | null {
  if (!input) return null;
  if (input.kind === "blob") return input.blobId;
  if (input.kind === "artifact_revision") {
    return mediaIndex.blobIdByRefKey.get(revKey(input.artifactId, input.revisionId)) ?? null;
  }
  return null;
}

export interface NarrationGainResolveOptions {
  ownerId: string;
  conversationId: string;
  requestId: string;
  audioDecision?: AggregatedNarrationAudioDecision;
  patchTargetSegmentIndices?: ReadonlySet<number>;
  /** 显式结构化口型同步参数（启用时强制校验同人参考图合法性与目标段 originalGain === 0 禁串音）。 */
  lipSync?: LipSyncRequestConfig | boolean | null;
}

/**
 * 纯结构化音轨与口型物理冲突预检：
 * - 不再扫描聊天原文猜测整片换音或静默改写模型提交的 originalGain；
 * - 仅在结构化启用同人口型同步时强制核验物理硬约束（同人参考归属、与 copy_if_compatible 互斥、目标段 originalGain 不可 >0 串音）。
 */
export function resolveRenderNarrationOriginalGain(
  db: AgentDatabase,
  project: ToolRenderProject,
  probes: ReadonlyMap<string, RenderFileProbe>,
  mediaIndex: VerifiedRenderMediaIndex,
  options: NarrationGainResolveOptions,
): ToolRenderProject {
  const { patchTargetSegmentIndices } = options;
  if (patchTargetSegmentIndices && patchTargetSegmentIndices.size === 0) return project;

  const explicitLipSync = options.lipSync !== undefined ? parseLipSyncConfig(options.lipSync) : null;
  const authLip = explicitLipSync
    ? resolveRealUserLipAuthorization(
        db,
        { owner_id: options.ownerId, conversation_id: options.conversationId, source_request_id: options.requestId },
        { lipSync: explicitLipSync },
      )
    : null;

  for (const op of project.operations) {
    if (op.parameters.assembly !== "mixed_concat") continue;
    const mixedParams = op.parameters;
    const opLipSync = parseLipSyncConfig((mixedParams as { lipSync?: unknown }).lipSync) ?? explicitLipSync;
    if (!opLipSync?.enabled) continue;
    if (authLip && !authLip.authorized) {
      throw new AgentToolError("INVALID_INPUT", authLip.blockedReason ?? "当前请求归属或状态不允许启用同人口型同步。");
    }

    const slotProbe = (slot: number): RenderFileProbe | undefined => {
      const blobId = resolveBlobIdForInput(mediaIndex, op.inputs[slot]);
      return blobId ? probes.get(blobId) : undefined;
    };
    const narProbe = mixedParams.narration ? slotProbe(mixedParams.narration.inputSlot) : undefined;
    const narDurationMs = narProbe && narProbe.ok && narProbe.kind === "audio" ? narProbe.durationMs : 0;

    validateMixedConcatLipSyncContract({
      db,
      scope: { ownerId: options.ownerId, conversationId: options.conversationId, workId: project.workId },
      parameters: mixedParams,
      lipSync: opLipSync,
      narrationDurationMs: narDurationMs,
      segmentHasAudio: idx => {
        const seg = mixedParams.segments[idx];
        if (!seg || seg.kind !== "video") return false;
        const p = slotProbe(seg.inputSlot);
        return !p || (p.ok && p.kind === "video" && p.hasAudio);
      },
    });
  }

  return project;
}

export interface SubtitleOmissionPrecheckOptions {
  ownerId: string;
  conversationId: string;
  requestId?: string;
  continuationTriggerRunId?: string | null;
  delegatedFullFilm: boolean;
  requiresSubtitles: boolean;
  subtitleDecision?: AggregatedSubtitleDecision;
  userTexts: readonly string[];
  allowedSubtitleRevisionIds?: ReadonlySet<string>;
}

type RenderOpNode = ToolRenderProject["operations"][number];

function resolveFinalRenderOp(
  operations: readonly RenderOpNode[],
  dag: ReturnType<typeof validateOperationDag<RenderOpNode>>,
): RenderOpNode | undefined {
  const consumedIds = new Set<string>();
  for (const op of operations) {
    for (const inp of op.inputs) {
      if (inp.kind === "operation_output") consumedIds.add(inp.producerOperationId);
    }
  }
  const last = operations[operations.length - 1];
  if (last && !consumedIds.has(last.operationId)) return last;
  const sinks = dag.topoOrder.filter(op => !consumedIds.has(op.operationId));
  return sinks.length === 1 ? sinks[0] : last;
}

function resolveSubtitleTrackSourceBlobId(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  trackRef: { artifactId: string; revisionId: string },
): string | null {
  const art = getArtifactRow(db, scope.ownerId, trackRef.artifactId);
  if (!art || art.conversation_id !== scope.conversationId) return null;
  const rev = getRevisionRow(db, art.id, trackRef.revisionId);
  if (!rev) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rev.content_json);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const content = parsed as { format?: unknown; source?: { artifactId?: unknown; revisionId?: unknown; blobId?: unknown } };
  if (content.format !== "subtitles" || !content.source) return null;
  if (typeof content.source.blobId === "string") return content.source.blobId;
  if (typeof content.source.artifactId === "string" && typeof content.source.revisionId === "string") {
    const srcRev = getRevisionRow(db, content.source.artifactId, content.source.revisionId);
    if (!srcRev) return null;
    try {
      const srcParsed = JSON.parse(srcRev.content_json) as { format?: unknown; blobId?: unknown };
      return srcParsed.format === "media" && typeof srcParsed.blobId === "string" ? srcParsed.blobId : null;
    } catch {
      return null;
    }
  }
  return null;
}

function traceFinalOutputNarrationChain(
  project: ToolRenderProject,
):
  | { kind: "none" }
  | { kind: "already_has_subtitles" }
  | { kind: "missing_subtitles"; finalOp: RenderOpNode; narrationOp: RenderOpNode; narInput: InputRef | undefined } {
  let dag: ReturnType<typeof validateOperationDag<RenderOpNode>>;
  try {
    dag = validateOperationDag(project.operations);
  } catch (error) {
    if (error instanceof AgentError) return { kind: "none" };
    throw error;
  }
  const finalOp = resolveFinalRenderOp(project.operations, dag);
  if (!finalOp) return { kind: "none" };

  const visited = new Set<string>();
  let cursor: RenderOpNode | undefined = finalOp;
  while (cursor && !visited.has(cursor.operationId)) {
    visited.add(cursor.operationId);
    const params = cursor.parameters;
    if (params.assembly !== "mixed_concat" && params.assembly !== "timed_narrated_concat") return { kind: "none" };
    if (params.subtitles) return { kind: "already_has_subtitles" };
    if (params.assembly === "timed_narrated_concat") {
      return { kind: "missing_subtitles", finalOp, narrationOp: cursor, narInput: cursor.inputs[params.narrationInputSlot] };
    }
    if (params.narration && params.narration.gain > 0) {
      return { kind: "missing_subtitles", finalOp, narrationOp: cursor, narInput: cursor.inputs[params.narration.inputSlot] };
    }
    if (params.segments.length !== 1) return { kind: "none" };
    const seg = params.segments[0]!;
    if (seg.kind !== "video" || seg.startMs !== 0 || seg.pictureSource !== undefined || seg.timeAnchors !== undefined || (seg.originalGain ?? 1) <= 0) {
      return { kind: "none" };
    }
    const ref = cursor.inputs[seg.inputSlot];
    if (!ref || ref.kind !== "operation_output") return { kind: "none" };
    const producer = dag.byId.get(ref.producerOperationId);
    if (!producer || producer.outputSlot !== ref.outputSlot) return { kind: "none" };
    if (producer.parameters.assembly !== "mixed_concat" && producer.parameters.assembly !== "timed_narrated_concat") {
      return { kind: "none" };
    }
    const upstreamDurationMs = producer.parameters.segments.reduce((sum, s) => sum + s.durationMs, 0);
    const frameToleranceMs = Math.ceil(1000 / (params.fps ?? 24));
    if (upstreamDurationMs <= 0 || Math.abs(seg.durationMs - upstreamDurationMs) > frameToleranceMs) return { kind: "none" };
    cursor = producer;
  }
  return { kind: "none" };
}

/**
 * 纯结构化字幕绑定与已认可/用户手改保护预检：
 * - 允许模型绑定同源新生成的待审字幕草稿（draft_pending_approval）直出初剪成片草稿，绝不伪造 approved 记录；
 * - 若作品下已存在同源已认可（approved）或用户手改（manualEdited）字幕轨，禁止模型用未审草稿/旧版静默覆盖；
 * - 若明确要求同步字幕但成片链漏绑已存在的已认可/用户手改同源字幕轨，明确拦回保护。
 */
export function assertDelegatedSubtitleNotOmittedForDataCards(
  db: AgentDatabase,
  project: ToolRenderProject,
  probes: ReadonlyMap<string, RenderFileProbe>,
  mediaIndex: VerifiedRenderMediaIndex,
  options: SubtitleOmissionPrecheckOptions,
): void {
  const scope = { ownerId: options.ownerId, conversationId: options.conversationId };

  // 1) 显式绑定了字幕轨时：放行同源新待审草稿直出初剪草稿，但严防静默覆盖作品内已认可或用户手改的同源字幕轨。
  for (const op of project.operations) {
    if (op.parameters.assembly !== "mixed_concat" && op.parameters.assembly !== "timed_narrated_concat") continue;
    const bound = op.parameters.subtitles;
    if (!bound) continue;
    const tracks = [bound.track, ...(bound.otherTracks ?? [])];
    for (const trackRef of tracks) {
      const sourceBlobId = resolveSubtitleTrackSourceBlobId(db, scope, trackRef);
      if (!sourceBlobId) continue;
      const workStatus = findWorkSubtitleStatusForSourceBlob(db, scope, project.workId, sourceBlobId);
      const isProtected =
        workStatus.status === "approved"
        || (workStatus.status === "draft_pending_approval" && workStatus.manualEdited);
      if (isProtected && workStatus.trackRef.revisionId !== trackRef.revisionId) {
        const label = workStatus.status === "approved" ? "已认可字幕轨" : "用户手改字幕草稿";
        throw new AgentToolError(
          "INVALID_INPUT",
          `操作「${op.operationId}」试图绑定未审或旧版字幕修订（${trackRef.revisionId}），但本作品同音源已存在${label} v${workStatus.revisionNumber}（artifactId="${workStatus.trackRef.artifactId}", revisionId="${workStatus.trackRef.revisionId}"）；为保护用户校对成果，禁止静默覆盖，请绑定该受保护字幕修订。`,
        );
      }
    }
  }

  // 2) 未绑定字幕轨时：检查最终成片链上的独立配音，保护已认可或用户手改同源字幕不被静默丢弃；
  //    对尚未手改的新生成待审草稿（draft_pending_approval）不再强制卡死等待工作台认可。
  const forbidsSubs = Boolean(options.subtitleDecision?.forbidsSubtitles);
  if (forbidsSubs) return;

  const traced = traceFinalOutputNarrationChain(project);
  if (traced.kind !== "missing_subtitles") return;

  const { finalOp, narrationOp, narInput } = traced;
  const narBlobId = resolveBlobIdForInput(mediaIndex, narInput);
  if (!narBlobId) return;
  const narProbe = probes.get(narBlobId);
  if (!narProbe || !narProbe.ok || narProbe.kind !== "audio" || narProbe.durationMs <= 0) return;

  const status = findWorkSubtitleStatusForSourceBlob(db, scope, project.workId, narBlobId);
  const viaUpstream = narrationOp.operationId !== finalOp.operationId;
  const targetDesc = viaUpstream
    ? `最终操作「${finalOp.operationId}」原样延续上游「${narrationOp.operationId}」的独立配音`
    : `最终操作「${finalOp.operationId}」`;
  const bindHint = viaUpstream
    ? `上游配音操作「${narrationOp.operationId}」的 parameters.subtitles`
    : "parameters.subtitles";

  if (status.status === "approved") {
    const allowedByFreeze =
      !options.allowedSubtitleRevisionIds || options.allowedSubtitleRevisionIds.has(status.trackRef.revisionId);
    if (!allowedByFreeze) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `${targetDesc}未绑定字幕轨，且当前冻结清单未包含该作品已认可字幕修订（${status.trackRef.revisionId}），不能越权绕过。`,
      );
    }
    throw new AgentToolError(
      "INVALID_INPUT",
      `本作品已有该配音的已认可字幕轨 v${status.revisionNumber}（${status.cueCount} 条），为避免静默丢弃用户已认可字幕，请在 ${bindHint} 绑定 { track: { artifactId: "${status.trackRef.artifactId}", revisionId: "${status.trackRef.revisionId}" }, mode: "burn_in" } 后重新调用 render_project。`,
    );
  }

  if (status.status === "draft_pending_approval" && status.manualEdited) {
    throw new AgentToolError(
      "INVALID_INPUT",
      `本作品已有该配音的用户手改字幕草稿 v${status.revisionNumber}（${status.cueCount} 条），为避免静默丢弃用户手改字幕，请在 ${bindHint} 绑定 { track: { artifactId: "${status.trackRef.artifactId}", revisionId: "${status.trackRef.revisionId}" }, mode: "burn_in" } 直接渲染初剪草稿（保留草稿态，绝不伪造审批）。`,
    );
  }

  if (project.purpose === "draft") {
    if (
      status.status === "draft_pending_approval"
      && (!options.allowedSubtitleRevisionIds || options.allowedSubtitleRevisionIds.has(status.trackRef.revisionId))
    ) {
      // 纯结构化因果归属核验（零正则）：仅当该待审头版字幕由本轮请求刚刚生成、由触发本次续剪的配音运行产出，或显式委托标记生效时拦回漏绑。
      const subtitleRev = getRevisionRow(db, status.trackRef.artifactId, status.trackRef.revisionId);
      const createdInCurrentRequest =
        typeof options.requestId === "string"
        && options.requestId.length > 0
        && subtitleRev?.request_id === options.requestId;
      const createdByContinuationRun =
        typeof options.continuationTriggerRunId === "string"
        && options.continuationTriggerRunId.length > 0
        && subtitleRev?.run_id === options.continuationTriggerRunId;
      const explicitlyDelegatedWithSubtitles = Boolean(options.delegatedFullFilm && options.requiresSubtitles);
      if (createdInCurrentRequest || createdByContinuationRun || explicitlyDelegatedWithSubtitles) {
        const causalReason = createdInCurrentRequest
          ? "本轮已为该配音生成待审头版字幕草稿"
          : createdByContinuationRun
            ? "触发本次自动续剪的配音运行已产出该配音的待审头版字幕草稿"
            : "本作品已有该配音的待审头版字幕草稿";
        throw new AgentToolError(
          "INVALID_INPUT",
          `${causalReason} v${status.revisionNumber}（${status.cueCount} 条），为避免漏绑同步字幕，请在 ${bindHint} 绑定 { track: { artifactId: "${status.trackRef.artifactId}", revisionId: "${status.trackRef.revisionId}" }, mode: "burn_in" } 后重新调用 render_project 一次产出带同步字幕的初剪草稿（保留待审草稿态，绝不伪造审批）。`,
        );
      }
    }
    if (
      Boolean(options.delegatedFullFilm && options.requiresSubtitles)
      && status.status === "none"
      && !options.allowedSubtitleRevisionIds
      && options.userTexts.length > 0
    ) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `本轮用户已明确委托整片渲染并要求同步字幕，请先对该独立配音调用 create_subtitles 生成时间码字幕草稿，再在 ${bindHint} 绑定 { track, mode: "burn_in" } 调用 render_project 一次产出带字幕初剪草稿。`,
      );
    }
  }
}
