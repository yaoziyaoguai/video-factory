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
import { getWorkRow, parseCreationState, requireWork } from "./creative-work.js";
import { cutClock } from "./cut-clock.js";
import type { AgentDatabase } from "./db.js";
import { stripQuoted } from "./director/delegation-intent.js";
import {
  extractAuthoritativeTurnInlineScript,
  stripEmbeddedScriptBlocksForInstruction,
} from "./director/inline-script.js";
import { removeReportedClauses } from "./director/review-intent.js";
import { AgentError, AgentToolError } from "./errors.js";
import {
  aggregateTurnRenderInstructionFacts,
  buildInstructionFacts,
  OLD_OR_SOURCE_SUBTITLE_CLEANUP_RE,
  type AggregatedNarrationAudioDecision,
} from "./instruction-facts.js";
import { resolveRealUserLipAuthorization } from "./lip-contract.js";
import { validateOperationDag } from "./render-inputs.js";
import { findWorkSubtitleStatusForSourceBlob } from "./subtitle-service.js";

// 本地渲染范围/已验证媒体引用索引与配音原声增益策略（从 pi-tools 抽离，不重复实现画幅/时间线/音乐校验）：
// 1) 权限优先：先核实目标作品与全部引用的跨会话/跨作品边界，严格解析 content_json（绝不静默吞 JSON 异常）；
// 2) 复用同一份已验证媒体索引与 probes（零逐段查库）；
// 3) 换新配音策略复用指令事实一次性聚合结果，与画面切点锁定及口型授权解耦：
//    - 明确整片换音时核验真实配音轨与重叠（不受口型 250ms 下限限制），允许少量首尾留白并自动置 originalGain:0；
//    - 覆盖不符、显式原声冲突、指令冲突或口型/混音冲突保守拦截，给 Pi 精简可执行回执，绝不静默全开、绝不以换音授嘴型；
//    - 首次、有授权续剪与 patch/QC 新替段走同一决策，冻结旧段绝不重新猜。

const MAX_EDGE_SILENCE_GAP_MS = 500;
const MAX_TOTAL_EDGE_GAP_MS = 800;
const MAX_EDGE_GAP_RATIO = 0.1;
const LIP_SYNC_MIN_OVERLAP_MS = 250;

export type NarrationAudioPolicyIntent = AggregatedNarrationAudioDecision;

/** 纯文本便捷入口：直接复用 instruction-facts 冻结分类与单次聚合，不再维护第二套正则。 */
export function analyzeNarrationAudioPolicy(userTexts: readonly string[]): NarrationAudioPolicyIntent {
  const rows = userTexts.map(text => ({
    text,
    instruction_facts_json: JSON.stringify(buildInstructionFacts(text)),
  }));
  return aggregateTurnRenderInstructionFacts(rows).audioDecision;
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
  /**
   * 仅限内部已验证计划（如 executeOrderedCutPlan）在 IMMEDIATE 事务建作品前延后核实新建作品存在性：
   * 必须与 project.workId 严格一致，模型字段与普通渲染调用绝不得跳过 requireWork；
   * 全部引用的 owner/会话归属、严禁混入其他作品专属产物与严格 JSON 校验仍全量执行。
   */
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
  audioDecision: AggregatedNarrationAudioDecision;
  /** 仅用于 edit_video(patch)/QC 局部替换：限定只审视本次新替段中未显式指定增益的段，冻结旧段绝不改写或重猜。 */
  patchTargetSegmentIndices?: ReadonlySet<number>;
}

/**
 * 首次、有授权续剪与 patch/QC 新替段统一复用的配音原声增益决策：
 * - 复用已验证媒体索引与 probes（零逐段查库），直接消费一次性聚合的冻结指令事实 audioDecision；
 * - 明确整片换音时检查实际配音轨与正重叠（不受 250ms 口型下限影响），允许少量首尾留白并自动置 originalGain:0；
 * - 覆盖不符、显式正值原声冲突、指令冲突或口型/混音冲突均提前报错并给 Pi 精简可执行回执，绝不静默全开、绝不授予嘴型。
 */
export function resolveRenderNarrationOriginalGain(
  db: AgentDatabase,
  project: ToolRenderProject,
  probes: ReadonlyMap<string, RenderFileProbe>,
  mediaIndex: VerifiedRenderMediaIndex,
  options: NarrationGainResolveOptions,
): ToolRenderProject {
  const { audioDecision, patchTargetSegmentIndices } = options;
  if (patchTargetSegmentIndices && patchTargetSegmentIndices.size === 0) return project;

  const isTargetCandidateSegment = (
    seg: Extract<ToolRenderProject["operations"][number]["parameters"], { assembly: "mixed_concat" }>["segments"][number],
    idx: number,
  ): boolean => {
    if (seg.kind !== "video") return false;
    if (patchTargetSegmentIndices) return patchTargetSegmentIndices.has(idx);
    return seg.originalGain === undefined && seg.pictureSource === undefined;
  };

  const hasAnyCandidateOp = project.operations.some(op =>
    op.parameters.assembly === "mixed_concat"
    && op.parameters.audioProtection !== "copy_if_compatible"
    && op.parameters.narration !== undefined
    && op.parameters.narration.gain > 0
    && op.parameters.segments.some((seg, idx) => isTargetCandidateSegment(seg, idx)),
  );
  if (!hasAnyCandidateOp) return project;

  let cachedLipAuth: ReturnType<typeof resolveRealUserLipAuthorization> | undefined;
  const getLipAuth = () => {
    if (cachedLipAuth === undefined) {
      cachedLipAuth = resolveRealUserLipAuthorization(db, {
        owner_id: options.ownerId,
        conversation_id: options.conversationId,
        source_request_id: options.requestId,
      });
    }
    return cachedLipAuth;
  };

  const errors: string[] = [];
  let opsChanged = false;
  const nextOps: Array<ToolRenderProject["operations"][number]> = [];

  for (const op of project.operations) {
    let nextOp = op;
    if (
      op.parameters.assembly !== "mixed_concat"
      || op.parameters.audioProtection === "copy_if_compatible"
      || !op.parameters.narration
      || op.parameters.narration.gain <= 0
      || !op.parameters.segments.some((seg, idx) => isTargetCandidateSegment(seg, idx))
    ) {
      nextOps.push(nextOp);
      continue;
    }

    const mixedParams = op.parameters;
    const narration = mixedParams.narration!;
    const slotProbe = (slot: number): RenderFileProbe | undefined => {
      const blobId = resolveBlobIdForInput(mediaIndex, op.inputs[slot]);
      return blobId ? probes.get(blobId) : undefined;
    };

    const narProbe = slotProbe(narration.inputSlot);
    if (!narProbe || !narProbe.ok || narProbe.kind !== "audio" || narProbe.durationMs <= 0) {
      nextOps.push(nextOp);
      continue;
    }

    const fps = mixedParams.fps ?? 24;
    let clock: ReturnType<typeof cutClock>;
    try {
      clock = cutClock(mixedParams.segments, fps);
    } catch {
      nextOps.push(nextOp);
      continue;
    }

    const totalVisualMs = mixedParams.segments.reduce((sum, s) => sum + s.durationMs, 0);
    const totalFrames = clock.reduce((sum, entry) => sum + entry.frames, 0);
    const narStartMs = narration.timelineStartMs;
    const narEndMs = narStartMs + narProbe.durationMs;

    const voicedCandidateIndices: number[] = [];
    const positiveOverlapIndices: number[] = [];
    const lipOverlapIndices: number[] = [];
    let anyCandidateUnprobed = false;
    let hasExplicitPositiveOriginalGain = false;

    for (let i = 0; i < mixedParams.segments.length; i++) {
      const seg = mixedParams.segments[i]!;
      if (seg.kind !== "video") continue;

      const isCandidate = isTargetCandidateSegment(seg, i);
      if (!isCandidate) {
        if (seg.originalGain !== undefined && seg.originalGain > 0) {
          const vidProbe = slotProbe(seg.inputSlot);
          if (!vidProbe || !vidProbe.ok || vidProbe.kind !== "video" || vidProbe.hasAudio) {
            hasExplicitPositiveOriginalGain = true;
          }
        }
        continue;
      }

      const vidProbe = slotProbe(seg.inputSlot);
      if (!vidProbe || !vidProbe.ok || vidProbe.kind !== "video") {
        anyCandidateUnprobed = true;
        continue;
      }
      if (!vidProbe.hasAudio) continue;

      voicedCandidateIndices.push(i);
      const segStartMs = clock[i]!.start;
      const segEndMs = segStartMs + seg.durationMs;
      const overlapMs = Math.min(segEndMs, narEndMs) - Math.max(segStartMs, narStartMs);
      if (overlapMs > 0) {
        positiveOverlapIndices.push(i);
        if (overlapMs >= LIP_SYNC_MIN_OVERLAP_MS) {
          lipOverlapIndices.push(i);
        }
      }
    }

    if (voicedCandidateIndices.length === 0) {
      nextOps.push(nextOp);
      continue;
    }

    const headGapMs = Math.max(0, narStartMs);
    const tailGapMs = Math.max(0, totalVisualMs - narEndMs);
    const totalGapMs = headGapMs + tailGapMs;
    const fullTimelineCoveredWithEdgeTolerance =
      totalVisualMs > 0
      && totalFrames > 0
      && narStartMs >= 0
      && narEndMs <= totalVisualMs
      && headGapMs <= MAX_EDGE_SILENCE_GAP_MS
      && tailGapMs <= MAX_EDGE_SILENCE_GAP_MS
      && totalGapMs <= MAX_TOTAL_EDGE_GAP_MS
      && totalGapMs / totalVisualMs <= MAX_EDGE_GAP_RATIO;

    const formatSegLabels = (indices: readonly number[]) =>
      indices.map(idx => {
        const segId = mixedParams.segmentIds[idx];
        return segId ? `${idx + 1}（${segId}）` : `${idx + 1}`;
      }).join("、");
    const isPatchMode = Boolean(patchTargetSegmentIndices);
    const targetActionHint = isPatchMode
      ? "请为该替换项显式设置 replacementGain: 0（静音原声）或正值后直接重调 edit_video"
      : "请为需换新配音的段显式设置 originalGain: 0、需保留原声的段显式设置正值后直接重调 render_project";

    if (audioDecision.explicitFullReplace) {
      const hasEffectiveOverlap =
        positiveOverlapIndices.length > 0
        || (fullTimelineCoveredWithEdgeTolerance && voicedCandidateIndices.length > 0);

      if (
        fullTimelineCoveredWithEdgeTolerance
        && !anyCandidateUnprobed
        && !hasExplicitPositiveOriginalGain
        && hasEffectiveOverlap
      ) {
        const zeroIndices = new Set(voicedCandidateIndices);
        nextOp = {
          ...op,
          parameters: {
            ...mixedParams,
            segments: mixedParams.segments.map((seg, idx) =>
              zeroIndices.has(idx) && seg.kind === "video" ? { ...seg, originalGain: 0 } : seg,
            ) as typeof mixedParams.segments,
          },
        };
        opsChanged = true;
      } else if (positiveOverlapIndices.length > 0) {
        const labels = formatSegLabels(positiveOverlapIndices);
        if (hasExplicitPositiveOriginalGain) {
          errors.push(
            `本轮已明确整片换新配音，但操作「${op.operationId}」同时存在显式正值原声增益，且第 ${labels} 段省略了原声增益。为保留显式增益并避免串音，${targetActionHint}（无需再问用户）。`,
          );
        } else {
          errors.push(
            `本轮已明确整片换新配音，但实际配音覆盖（${narStartMs}–${narEndMs}ms）与画面总长（${totalVisualMs}ms）不符，且第 ${labels} 段省略了原声增益（不静默静音也不静默保留原声）。请对齐配音/画面时长，或按需为各段显式设置 originalGain: 0 / 正值后直接重调（${targetActionHint}，无需再问用户）。`,
          );
        }
      }
    } else if (audioDecision.conflict && positiveOverlapIndices.length > 0) {
      const labels = formatSegLabels(positiveOverlapIndices);
      errors.push(
        `本轮指令同时包含换新配音与保留/混音/局部原声冲突，操作「${op.operationId}」第 ${labels} 段省略了原声增益（不静默静音、不伪造分轨）。${targetActionHint}。`,
      );
    } else if (lipOverlapIndices.length > 0) {
      const lipAuth = getLipAuth();
      if (lipAuth.authorized && (lipAuth.mode === "turn" || lipAuth.mode === "continuation")) {
        const labels = formatSegLabels(lipOverlapIndices);
        if (audioDecision.hasAmbientOrMix) {
          errors.push(
            `本轮既要求本地口型同步又要求保留环境音/原声混音，源视频为混合原声（不能自动分轨），且操作「${op.operationId}」第 ${labels} 段省略了 originalGain。若保留环境音请显式设正值 originalGain（保护原口型不变）；若干净换音并执行口型请显式设 originalGain: 0 后直接重调（无需再问用户）。`,
          );
        } else {
          errors.push(
            `本轮已获有效本地口型授权并启用独立配音（gain=${narration.gain}），操作「${op.operationId}」第 ${labels} 段省略了 originalGain（默认 1 会串音并阻断口型）。请为换音/口型段显式设 originalGain: 0，为保留原声段设正值后直接重调（无需再问用户）。`,
          );
        }
      }
    }

    nextOps.push(nextOp);
  }

  if (errors.length === 1) {
    throw new AgentToolError("INVALID_INPUT", errors[0]!);
  }
  if (errors.length > 1) {
    throw new AgentToolError(
      "INVALID_INPUT",
      `配音原声增益预检发现 ${errors.length} 处冲突，请一次修正后重新提交：\n${errors.map((e, i) => `${i + 1}. ${e}`).join("\n")}`,
    );
  }

  return opsChanged ? { ...project, operations: nextOps as ToolRenderProject["operations"] } : project;
}

const SUBTITLE_OMISSION_NEGATION_RE =
  /(?:不要|不用|不加|不必|无需|无须|别|勿|不能|禁止|去掉|去除|删除|删掉|取消|关闭)[^，,。！？!?;；\n]{0,8}字幕|无字幕|纯画面无字|\b(?:no|without|skip|omit|remove|drop)\s+(?:any\s+)?(?:sync(?:hronized)?\s+)?subtitles?\b/iu;

const SUBTITLE_OMISSION_STAGE_OR_DEFERRED_RE =
  /(?:(?:只|仅|先)(?:出|交|做|给|剪|发)(?:一条|一个)?(?:阶段版|初剪版|粗剪版|无字幕(?:版|初剪|粗剪|草稿|成片)?)|(?:后续|后面|稍后|之后|下一步|回头|晚点|待会)[^，,。！？!?;；\n]{0,6}(?:再|才)(?:配|加|做|补|上|弄|生成|烧录)?[^，,。！？!?;；\n]{0,6}字幕|字幕[^，,。！？!?;；\n]{0,6}(?:后续|后面|稍后|之后|下一步|回头|晚点|待会|先不)[^，,。！？!?;；\n]{0,6}(?:再|先)?(?:配|加|做|补|上|说|处理|弄)?|\b(?:stage|draft)\s+only\b|\bsubtitles?\s+(?:later|afterward|in\s+the\s+next\s+step)\b)/iu;

const SUBTITLE_OMISSION_HARDCODED_VETO_RE = /(?:不要|不用|别|勿|去掉|去除|删|避开|切掉|裁掉|遮掉|旧)/u;
const SUBTITLE_OMISSION_MANUAL_HARDCODED_RE =
  /(?:(?:手动|人工)(?:已|已经)?(?:有|加|做好|烧录|配好|带)?(?:硬字|硬字幕|烧录字幕)|(?:已有|已做好|已烧录|保留)(?:手动|人工)(?:硬字|硬字幕)|(?:画面|成片)(?:已|已经)?(?:手动|人工)(?:已有|做好|烧录|带)(?:硬字|硬字幕)|\b(?:already\s+has\s+manual\s+hardcoded\s+subtitles?|manual\s+burned[- ]in\s+subtitles?)\b)/iu;

export interface SubtitleOmissionPrecheckOptions {
  ownerId: string;
  conversationId: string;
  delegatedFullFilm: boolean;
  requiresSubtitles: boolean;
  userTexts: readonly string[];
  allowedSubtitleRevisionIds?: ReadonlySet<string>;
}

function hasSubtitleOmissionExemption(userTexts: readonly string[]): boolean {
  for (const raw of userTexts) {
    const cleaned = removeReportedClauses(stripQuoted(stripEmbeddedScriptBlocksForInstruction(raw)));
    if (!cleaned) continue;
    const clauses = cleaned.split(/[。！？!?\n；;，,]+/u).map(c => c.trim()).filter(Boolean);
    for (const clause of clauses) {
      OLD_OR_SOURCE_SUBTITLE_CLEANUP_RE.lastIndex = 0;
      const effectiveClause = clause.replace(OLD_OR_SOURCE_SUBTITLE_CLEANUP_RE, " ").trim();
      if (!effectiveClause) continue;
      if (SUBTITLE_OMISSION_STAGE_OR_DEFERRED_RE.test(effectiveClause)) return true;
      if (SUBTITLE_OMISSION_NEGATION_RE.test(effectiveClause)) return true;
      if (
        !SUBTITLE_OMISSION_HARDCODED_VETO_RE.test(effectiveClause)
        && SUBTITLE_OMISSION_MANUAL_HARDCODED_RE.test(effectiveClause)
      ) {
        return true;
      }
    }
  }
  return false;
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

/**
 * 沿已验证依赖图从最终实际成片向上游检查单步与“全长同速、原样保留音画”的单一上游链：
 * - 任一环节已有 subtitles 轨则返回 alreadyHasSubtitles（上游已有真实认可字幕绝不重复要求）；
 * - 若遇到无音轨延续（originalGain === 0）、截断/变速/换画或多路拼剪则停止追溯；
 * - 命中可听独立配音且整条链均无 subtitles 时返回配音所在操作与配音输入。
 */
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
    if (params.assembly !== "mixed_concat" && params.assembly !== "timed_narrated_concat") {
      return { kind: "none" };
    }
    if (params.subtitles) {
      return { kind: "already_has_subtitles" };
    }
    if (params.assembly === "timed_narrated_concat") {
      return {
        kind: "missing_subtitles",
        finalOp,
        narrationOp: cursor,
        narInput: cursor.inputs[params.narrationInputSlot],
      };
    }
    if (params.narration && params.narration.gain > 0) {
      return {
        kind: "missing_subtitles",
        finalOp,
        narrationOp: cursor,
        narInput: cursor.inputs[params.narration.inputSlot],
      };
    }
    // 无独立配音时，仅沿“单一 operation_output 上游 + 全长同速 + 原样保留音画”继续追溯。
    if (params.segments.length !== 1) return { kind: "none" };
    const seg = params.segments[0]!;
    if (
      seg.kind !== "video"
      || seg.startMs !== 0
      || seg.pictureSource !== undefined
      || seg.timeAnchors !== undefined
      || (seg.originalGain ?? 1) <= 0
    ) {
      return { kind: "none" };
    }
    const ref = cursor.inputs[seg.inputSlot];
    if (!ref || ref.kind !== "operation_output") return { kind: "none" };
    const producer = dag.byId.get(ref.producerOperationId);
    if (!producer || producer.outputSlot !== ref.outputSlot) return { kind: "none" };
    if (
      producer.parameters.assembly !== "mixed_concat"
      && producer.parameters.assembly !== "timed_narrated_concat"
    ) {
      return { kind: "none" };
    }
    const upstreamDurationMs = producer.parameters.segments.reduce((sum, s) => sum + s.durationMs, 0);
    const frameToleranceMs = Math.ceil(1000 / (params.fps ?? 24));
    if (upstreamDurationMs <= 0 || Math.abs(seg.durationMs - upstreamDurationMs) > frameToleranceMs) {
      return { kind: "none" };
    }
    cursor = producer;
  }
  return { kind: "none" };
}

/**
 * 整片委托同步字幕防漏预检（须在 refineMixedConcatForRender 之后执行）：
 * - 依据“明确完整委托 + 有稿 + 有新配音 + 要求同步字幕”而非 dataCards 开关；
 * - 复用已验证依赖图覆盖单步（有无字卡）及两步/多步全长同速、原样保留音画单一上游链；
 * - 上游已有真实认可字幕则绝不重复要求；保留明确只出阶段版、不需字幕、延后配字幕、手动已有人工硬字与无音轨延续边界；
 * - 严禁把“原片自带旧硬字幕 / 不要旧硬字幕”当成免除新同步字幕的豁免。
 */
export function assertDelegatedSubtitleNotOmittedForDataCards(
  db: AgentDatabase,
  project: ToolRenderProject,
  probes: ReadonlyMap<string, RenderFileProbe>,
  mediaIndex: VerifiedRenderMediaIndex,
  options: SubtitleOmissionPrecheckOptions,
): void {
  if (!options.delegatedFullFilm || !options.requiresSubtitles) return;
  if (hasSubtitleOmissionExemption(options.userTexts)) return;

  const traced = traceFinalOutputNarrationChain(project);
  if (traced.kind !== "missing_subtitles") return;

  const { finalOp, narrationOp, narInput } = traced;
  const narBlobId = resolveBlobIdForInput(mediaIndex, narInput);
  if (!narBlobId) return;
  const narProbe = probes.get(narBlobId);
  if (!narProbe || !narProbe.ok || narProbe.kind !== "audio" || narProbe.durationMs <= 0) return;

  const hasInlineNewScript = extractAuthoritativeTurnInlineScript(options.userTexts) !== null;
  let hasWorkScript = hasInlineNewScript;
  if (!hasWorkScript) {
    const work = getWorkRow(db, options.ownerId, project.workId);
    if (work && work.conversation_id === options.conversationId) {
      hasWorkScript = parseCreationState(work).groups.some(group =>
        group.items.some(item => item.role === "content" && Boolean(item.approved ?? item.draft)),
      );
    }
  }
  if (!hasWorkScript) return;

  const status = findWorkSubtitleStatusForSourceBlob(
    db,
    { ownerId: options.ownerId, conversationId: options.conversationId },
    project.workId,
    narBlobId,
  );
  const viaUpstream = narrationOp.operationId !== finalOp.operationId;
  const hasDataCards =
    finalOp.parameters.assembly === "mixed_concat"
    && Array.isArray(finalOp.parameters.dataCards)
    && finalOp.parameters.dataCards.length > 0;
  const targetDesc = viaUpstream
    ? `最终操作「${finalOp.operationId}」原样延续上游「${narrationOp.operationId}」的独立配音`
    : `最终操作「${finalOp.operationId}」`;
  const cardsNote = hasDataCards ? "（dataCards 仅作重点卡片，不能替代全片同步字幕）" : "";
  const bindHint = viaUpstream
    ? `上游配音操作「${narrationOp.operationId}」的 parameters.subtitles`
    : "parameters.subtitles";

  if (status.status === "approved") {
    const allowedByFreeze =
      !options.allowedSubtitleRevisionIds || options.allowedSubtitleRevisionIds.has(status.trackRef.revisionId);
    if (!allowedByFreeze) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `本轮明确委托整片含同步字幕，${targetDesc}但整条成片链均未绑定字幕轨${cardsNote}；当前自动续剪冻结清单未包含已认可字幕修订（${status.trackRef.revisionId}），不能越权自动绑定。`,
      );
    }
    throw new AgentToolError(
      "INVALID_INPUT",
      `本轮明确委托整片含同步字幕，${targetDesc}但未绑定字幕轨${cardsNote}。本作品已有该配音的已认可字幕轨 v${status.revisionNumber}（${status.cueCount} 条），请直接在 ${bindHint} 绑定 { track: { artifactId: "${status.trackRef.artifactId}", revisionId: "${status.trackRef.revisionId}" }, mode: "burn_in" } 后重新调用 render_project（无需重调 create_subtitles 或再次向用户确认）。`,
    );
  }

  if (status.status === "draft_pending_approval") {
    throw new AgentToolError(
      "INVALID_INPUT",
      `本轮明确委托整片含同步字幕，${targetDesc}但未绑定字幕轨${cardsNote}。本作品已有该配音的待审字幕草稿 v${status.revisionNumber}（artifactId="${status.trackRef.artifactId}", revisionId="${status.trackRef.revisionId}", ${status.cueCount} 条${status.manualEdited ? "，含用户手改" : ""}），请直接引导用户在工作台确认现有待审稿后再绑定 ${bindHint} 渲染（绝勿伪造审批，也勿盲目重调 create_subtitles 覆盖现有草稿）。`,
    );
  }

  const narRefHint = narInput?.kind === "artifact_revision"
    ? `（artifactId="${narInput.artifactId}", revisionId="${narInput.revisionId}"）`
    : "";
  throw new AgentToolError(
    "INVALID_INPUT",
    `本轮明确委托整片含同步字幕且本作已有独立配音与新稿，但${targetDesc}未绑定同步字幕轨${cardsNote}。请先对当前配音修订${narRefHint}调用 create_subtitles 生成同步字幕轨，待字幕轨认可后再绑定 ${bindHint} 重新调用 render_project（勿伪造审批）。`,
  );
}
