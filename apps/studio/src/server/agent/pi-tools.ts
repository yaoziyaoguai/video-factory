import { directEdit, patchEdit, patchSourceRevisionIds, recutEdit } from "./source-edit.js";
import {
  buildEditTimeline,
  computeDurationSummary,
  formatCandidateSource,
  formatSourceRangeText,
} from "../../shared/agent/edit-presentation.js";
import type { EditService } from "./edit-service.js";
import type { ToolEditVideo, EditJob, OperationSpec } from "../../shared/agent/generated/contracts.js";
import { captureVideoFrameSnapshot, type CaptureVideoFrameInput, type CaptureVideoFrameResult } from "./director/frame-snapshot.js";
import { planRangeRepresentativeFrames } from "./director/frame-sampling.js";
import { runLocalMediaReview, type ReviewMediaInput, type ReviewMediaResult } from "./director/media-review.js";
import {
  auditMixedCutSelection,
  checkUploadVisualAccess,
  hashVisualEvidenceKey,
  inspectShotCandidates as runInspectShotCandidates,
  isExplicitVisualReinspectText,
  presentLowResContinuationMedia,
  recordVisualReadReceipt,
  resolveAttachedUploadScope,
  resolveContinuationVisualAuth,
  validateShotDecisions,
  verifyShotSelectionBeforeRender,
  type InspectShotCandidatesInput,
  type PlanShotSelectionCitation,
  type SampledKeyframeReceiptEntry,
  type ShotSelectionAuditResult,
  type ShotSelectionInspectionResult,
  type ShotToolContentBlock,
} from "./director/shot-selection.js";
import {
  collectLiveContextVisualKeys,
  findCurrentTurnStartIndex,
  visualImageBlockDigest,
  type ToolVisualEvidenceTag,
} from "./pi-runtime.js";
import { createHash } from "node:crypto";
import {
  allowsPureTextNewVideoProposalDespitePreservedShotNoRedo,
  assessCandidateReviewIntent,
  assessMediaReadIntent,
  extractExplicitVersionNumbers,
  isPurelyQuotedOrReportedText,
  loadConversationVersionEvidenceIfNeeded,
  type TimeRangeMs,
} from "./director/review-intent.js";
import { readRunContinuityDetail, type RunContinuityDetail } from "./director/run-continuity.js";
import {
  collectRequestTurnUserMessages,
  resolveAuthoritativeTurnBoundWork,
  resolveContinuationCutConstraintTexts,
  verifyArtifactTargetWorkId,
} from "./director/turn-work-scope.js";
import {
  assertDelegatedSubtitleNotOmittedForDataCards,
  resolveRenderNarrationOriginalGain,
  verifyRenderScopeAndMediaRefs,
} from "./render-precheck.js";
import { prepareRenderProjectArguments } from "./render-project-args.js";
import { FLOW_MAX_SOURCE_VIDEO_MS, flowSourceVideoSeconds, hasFlowSourceVideo, videoImageSlots } from "./video-image-inputs.js";
import { projectMimeForExtension } from "../../shared/agent/project-files.js";
import { VIDEO_TOPIC_CHARTS } from "../../shared/agent/video-topics.js";
import { formatDimensionNote, type ExtensionToolContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { readModelImage, resizeImageForModel } from "./image-projection.js";
import { Type, type TSchema } from "@earendil-works/pi-ai";
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { contractsSchema } from "../../shared/agent/generated/contracts-schema.js";
import { registerSubtitle, createSubtitle, inspectSubtitleDeliveryStatus, reviewedNarration, transcribeSource, verifyApprovedSubtitlesForRenderWaitUnlock, type SubtitleDeliveryStatus } from "./subtitle-service.js";
import { speechCues } from "./subtitle-track.js";
import type { ToolCreateSubtitles, SubtitleReceipt, SubtitleStyle, RenderFitMode, MixedConcatSegments, MaterialProvider } from "../../shared/agent/generated/contracts.js";
import type {
  ArtifactRevision, ContentSource, ContentSourceInput, DeliveryReceipt, MaterialBatch, MaterialImportResult, MaterialSearchResult, MediaContent, OperationRequest,
  ProductionIntent, Proposal, Target, ToolConfirmReview, ToolDelivery, ToolImportMaterial, ToolPrepareProposal,
  ToolReadArtifact, ToolReadMaterialBatch, ToolReadProposal, ToolReadRun, ToolReadWork, ToolRecordWorkFeedback,
  ToolReadTrends, ToolSearchMaterials, ToolStartWork, ToolListProduction, ProductionIndexPage, Run, TrendReadResult,
  ToolListLibraryAssets, LibraryAssetSearchResult,
  TrendSnapshot, FeedbackReceipt, Work, ToolPublishProject, ToolRenderProject, LocalCreationReceipt,
  CreativeProjectContent, ProjectFile, FileContent,
  ToolDubFree, DubFreeResult, SpeechBoundary, DubbedSpeechMeta,
} from "../../shared/agent/generated/contracts.js";
import type { PiBusinessTools, RequestContext, ReviewConfirmationResult, WorkFeedbackView, WorkWithFeedback } from "../../shared/agent/ports.js";
import type { AgentDatabase } from "./db.js";
import { AgentError, AgentToolError } from "./errors.js";
import {
  bindReviewedVideoImages, applyDelivery, applyPrepareProposal, commitInvocationResult, deliveryDigest, getArtifactRow, getInvocation, getRevisionRow,
  insertRevision, registerInvocation, rowToArtifactHead, rowToArtifactRevision, rowToProposal, hasProductionLock, requirePaidProduction, lookupCatalogEntry,
  MIXED_CATALOG_KEY, NARRATED_CATALOG_KEY, RENDER_CATALOG_KEY, TIMED_NARRATED_CATALOG_KEY,
  type ArtifactRow, type ProposalRow, type QuoteCatalog, type RenderFileProbe,
} from "./artifact-store.js";
import { extractVideoFrames, InvalidAudioFile, InvalidAudioOutput, probeAudioFile, probeAudioOutputFile, probeRenderInputs, probeVideoFile } from "./media-probe.js";
import { quoteFlowOperations, type FlowBrowserClient } from "./flow-browser-media.js";
import { hasExplicitFlowEditInstruction } from "./flow-edit-intent.js";
import {
  aggregateTurnRenderInstructionFacts,
  type AggregatedTurnRenderInstructionFacts,
  type GenerationExclusionTrack,
} from "./instruction-facts.js";
import { collectTurnAuthorizationState, type TurnAuthorizationState } from "./turn-context.js";
import {
  aggregateExplicitCutConstraints,
  sanitizeInstructionForCutConstraints,
  validateExplicitCutConstraintsForRenderOp,
} from "./cut-point-constraints.js";
import { alignFlowOriginals, expandFlowVideo, flowOriginalPlan, matchFlowOriginals, type ExpandFlowVideoOptions } from "./flow-video-plan.js";
import {
  mixedCutPlanSignature,
  planMixedCut,
  refineMixedConcatForRender,
  type PlanMixedCutInput,
  type PlanMixedCutResult,
} from "./mixed-cut-planner.js";
import { captureEdgeTtsConfig, captureNewsNowConfig, captureStockConfigs, FREE_SERVICE_LABELS, readFreeServiceSettings } from "./free-service-settings.js";
import { insertEvent } from "./event-log.js";
import { importMaterial, persistSearchBatch, readMaterialBatch } from "./material-store.js";
import {
  assertBoundContinueReferences, createWork, parseCreationState, recordReviewConfirmation, relatedWorkFeedback,
  requireWork, sameContentSource, verifyMessageContinueBindings, withStandaloneApproval, workInFlight, workProjection, writeWorkState,
} from "./creative-work.js";
import { adoptPreview } from "./preview-adoption.js";
import type { CreativeRunner, CreativeWorkspace } from "./creative-runner.js";
import type { ProductionService } from "./production-service.js";
import { readMusicChart } from "./music-charts.js";
import { NewsNowClient } from "./newsnow-client.js";
import { StockClient, STOCK_PROVIDERS, type StockCandidateInput } from "./stock-providers.js";
import { StockKindUnsupportedError, StockUnavailableError } from "./stock-http.js";
import { getScopedProposal, getScopedRunRow, listProductionIndex } from "./production-index.js";
import { searchLibraryAssetMetadata } from "./library-assets.js";
import {
  importLibraryAssetLocally,
  isBlobFromFlowRawRun,
  type LocalLibraryReuseInput,
  type LocalLibraryReuseOptions,
  type LocalLibraryReuseResult,
} from "./library-reuse.js";
import {
  buildToolDeliveryFromPlan,
  DELIVER_TEXT_DRAFT_PARAMETERS,
  DELIVER_TEXT_DRAFT_TOOL_NAME,
  extractDeliveryRefsFromPlan,
  hasOmittedReviewGroupWorkId,
  normalizeTextDraftDeliveryPlan,
  resolveTextCreationDomain,
  type OmittedWorkIdBinding,
  type TextCreationResolution,
  type ToolDeliverTextDraft,
} from "./text-creation-domain.js";
import {
  buildPersistedOrderedCutPlan,
  compileOrderedCutRenderProject,
  EXECUTE_ORDERED_CUT_PLAN_PARAMETERS,
  EXECUTE_ORDERED_CUT_PLAN_TOOL_NAME,
  loadPersistedOrderedCutPlanById,
  ORDERED_CUT_EXEC_RECEIPT_OP,
  orderedCutSourceKey,
  resolveOrderedCutPlanDomain,
  SAVE_ORDERED_CUT_PLAN_PARAMETERS,
  SAVE_ORDERED_CUT_PLAN_TOOL_NAME,
  validatePersistedOrderedCutPlanForExecution,
  type InspectedOrderedCutSource,
  type PersistedOrderedCutPlan,
  type ToolExecuteOrderedCutPlan,
  type ToolSaveOrderedCutPlan,
} from "./ordered-cut-plan-domain.js";
import { operationsFor, specFor, toRun, runSegments, type RunRow } from "./production-store.js";
import { getMessageRow, getRequestRow, lookupCommandReceipt, nextSeq, saveAssistantMessage, storeCommandReceipt, type MessageRow, type RequestRow } from "./conversation-store.js";
import {
  armProposalContinuation,
  assertContinuationToolAllowed,
  continuationSubtitleCommandId,
  getContinuationForRequest,
  isDeliveryQcContinuation,
  isFlowRunAuthorizedByContinuation,
  recordContinuationDeliveryRun,
  recordContinuationQcPatchAttempt,
  resolveContinuationQcFrameAuth,
  type ActiveContinuationContext,
  type ContinuationDelegationPayload,
  type ContinuationRow,
} from "./director/continuation.js";
import {
  explicitCutConstraintsToLockConstraints,
  extractTimelineForRunRevision,
  validateEditMutationLocks,
  validateQcPatchRequest,
} from "./qc/delivery-qc.js";
import { inspectAuthorizedQcArtifactAndRecord, resolveAuthorizedQcCandidateVideo, type AuthorizedQcFrameResult } from "./qc/frame-inspection.js";
import {
  assertPostBindDirectorGuards,
  assertPreExpandDirectorGuards,
  readWorkDirectorMemoryRow,
  recordReferenceSampleProposal,
  upsertWorkDirectorMemory,
  type DirectorWorkMemoryPatch,
} from "./director/work-memory.js";
import { digestOf, newAgentId, type AgentClock } from "./util.js";
import {
  allocateUniformVideoSegments,
  COMPOSE_SUBTITLED_AUDIO_TOOL_NAME,
  MAX_COMPOSE_SUBTITLED_AUDIO_CANDIDATES,
  MAX_SUBTITLE_SHORTCUT_RENDER_MS,
  resolveSubtitleShortcut,
  resolveSubtitleUploadShortcut,
  SUBTITLE_FROM_UPLOAD_TOOL_NAME,
} from "./subtitle-shortcut.js";

export interface ToolSubtitleFromUpload {
  title?: string;
  stylePreset?: SubtitleStyle;
}

export interface ToolComposeSubtitledAudio {
  candidateIds: [string, ...string[]];
  title?: string;
  fitMode?: RenderFitMode;
  subtitleMode?: "burn_in" | "soft";
}

function selectRenderFps(frameRate: number | null | undefined): 24 | 25 | 30 | 60 {
  if (typeof frameRate !== "number" || !Number.isFinite(frameRate) || frameRate <= 0) return 24;
  const supported = [24, 25, 30, 60] as const;
  let best: 24 | 25 | 30 | 60 = 24;
  let bestDiff = Math.abs(frameRate - best);
  for (const candidate of supported) {
    const diff = Math.abs(frameRate - candidate);
    if (diff < bestDiff) {
      best = candidate;
      bestDiff = diff;
    }
  }
  return best;
}

// Pi 工具层：业务函数实现 ports.PiBusinessTools（可直接被测试重放），
// Pi SDK 按 ToolDefinition 的 canonical Schema 校验参数；包装器只注入当前请求上下文。
// 上下文不是权限证明：所有可变操作在事务内复核请求状态、epoch 与归属。

export type CrashPointHook = (point: string) => void;

/** 素材/资讯通道的工作事实；测试可注入替身 fetch，缺省走真实网络（NewsNow 一律真实 fetch 指向本地桩）。 */
export interface MaterialToolsOptions {
  workRoot: string;
  stockFetch?: typeof fetch;
  /** Pixabay 响应缓存目录（服务条款要求缓存 24h）；null 表示不缓存。 */
  cacheRoot?: string | null;
}

/** 隔离创作环境的宿主接线：读取工程文件与运行镜像都经同一 CreativeRunner。 */
export interface CreativeToolsOptions {
  runner: CreativeRunner;
  /** 当前明确作品的编辑工作区身份；与原生创作工具同一来源，不由模型自选。 */
  workspace: (conversationId: string, workId: string) => CreativeWorkspace;
}

const noopCrashPoint: CrashPointHook = () => {};

// 先把 Flow 目标时长展开为原片，再逐项按通道目录固定创建次数。
export function expandToolIntent(
  intent: import("../../shared/agent/generated/contracts.js").ToolProductionIntent,
  catalog: QuoteCatalog,
  options?: ExpandFlowVideoOptions,
): ProductionIntent {
  const planned = expandFlowVideo(intent, options);
  return {
    ...planned,
    operations: planned.operations.map((op): OperationRequest => {
      const attempts = lookupCatalogEntry(catalog, op)?.maxCreateAttempts ?? 1;
      if (op.kind === "render") return { ...op, maxCreateAttempts: 1 };
      if (op.kind === "video" && op.model.providerId === "flow-browser" && attempts !== 1) {
        throw new AgentToolError("CAPABILITY_UNAVAILABLE", "Flow 每镜只允许一次生成，请核对通道配置。");
      }
      if (attempts !== 1 && attempts !== 2 && attempts !== 3) throw new AgentToolError("CAPABILITY_UNAVAILABLE", "该通道的创建次数配置不可用，不能准备提案。");
      return { ...op, maxCreateAttempts: attempts };
    }) as [OperationRequest, ...OperationRequest[]],
  };
}

// Flow 源视频编辑/延伸在展开前按本地实测时长（ffprobe 视频轨时长）解析源片整数秒（1..15），
// 防止模型误报 15s 或把延伸预期时长填成源片时长导致报价与高清预算偏差。
function resolveFlowSourceSecondsMap(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  spec: import("../../shared/agent/generated/contracts.js").ToolProductionIntent,
  probes: ReadonlyMap<string, RenderFileProbe>,
): Map<string, number> {
  const result = new Map<string, number>();
  for (const op of spec.operations) {
    if (op.kind !== "video" || op.model.providerId !== "flow-browser" || !hasFlowSourceVideo(op.parameters)) continue;
    if (op.parameters.sourceVideoSlot !== 0 || (op.parameters.videoMode !== "edit" && op.parameters.videoMode !== "extend")) continue;
    const ref = op.inputs[0];
    if (!ref) continue;
    let blobId: string | undefined;
    if (ref.kind === "blob") {
      const row = db.prepare(`SELECT id FROM production_blobs
        WHERE id = ? AND digest = ? AND owner_id = ? AND conversation_id = ? AND purged_at IS NULL`)
        .get(ref.blobId, ref.digest, scope.ownerId, scope.conversationId) as { id: string } | undefined;
      blobId = row?.id;
    } else if (ref.kind === "artifact_revision") {
      const rev = db.prepare(`SELECT r.content_json, r.digest FROM artifact_revisions r JOIN artifacts a ON a.id = r.artifact_id
        WHERE r.artifact_id = ? AND r.id = ? AND a.owner_id = ? AND a.conversation_id = ?`)
        .get(ref.artifactId, ref.revisionId, scope.ownerId, scope.conversationId) as { content_json: string; digest: string } | undefined;
      if (rev && rev.digest === ref.digest) {
        const parsed = JSON.parse(rev.content_json) as { format?: string; blobId?: string };
        if (parsed.format === "media" && parsed.blobId) {
          const row = db.prepare(`SELECT b.id FROM production_blobs b
            WHERE b.id = ? AND b.owner_id = ? AND b.purged_at IS NULL
              AND (b.conversation_id = ? OR EXISTS (SELECT 1 FROM revision_blob_links l WHERE l.revision_id = ? AND l.blob_id = b.id))`)
            .get(parsed.blobId, scope.ownerId, scope.conversationId, ref.revisionId) as { id: string } | undefined;
          blobId = row?.id;
        }
      }
    }
    if (!blobId) continue;
    const probe = probes.get(blobId);
    if (!probe) continue;
    if (!probe.ok || probe.kind !== "video") {
      throw new AgentToolError("INVALID_INPUT", "源视频无法解码或不是有效的 MP4 文件。");
    }
    if (probe.mimeType && probe.mimeType !== "video/mp4") {
      throw new AgentToolError("CAPABILITY_UNAVAILABLE", "Flow 源视频编辑或延伸当前仅支持已存在的 MP4（video/mp4）视频，不支持该格式。");
    }
    if (Math.max(probe.videoDurationMs, probe.durationMs) > FLOW_MAX_SOURCE_VIDEO_MS) {
      throw new AgentToolError("CAPABILITY_UNAVAILABLE", "Flow 源视频编辑或延伸当前仅支持不超过 15.1 秒的单条 MP4 视频。");
    }
    result.set(op.operationId, flowSourceVideoSeconds(probe.videoDurationMs));
  }
  return result;
}

function requestContext(context: {
  actorId: string; conversationId: string; requestId: string; executionEpoch: number; target: Target | null;
  toolCallId: string; actionSourceMessageId: string;
}): RequestContext {
  // 品牌类型只约束编译期；持久事实的核对在各业务事务内进行。
  return context as unknown as RequestContext;
}

const SUBTITLE_QUOTE_PAIR = /「([^「」\r\n]+)」|“([^“”\r\n]+)”|"([^"\r\n]+)"/gu;
const SUBTITLE_PREFIX_AFFIRM =
  /(?:显示|加[上]?|配[上]?|带[上]?|生成|制作|打[上出]?|叠加|添加|附上|烧录|用|使用)?(?:中文|英文|双语|配音|底部|同步|软|硬|烧录){0,2}字幕(?:\s*(?:内容|文案|文字|原文)?\s*(?:为|是|用|显示为?|写成|[:：]))?\s*$/u;
const SUBTITLE_NEGATION =
  /(?:不要|不用|别|无需|无须|不必|不加|不显示|不生成|去掉|取消|删[掉去]?|移除|不是|并非)/u;
const SUBTITLE_GLOBAL_NO =
  /(?:不要|不用|别|无需|无须|不必|不加|不显示|不生成|去掉|取消|删[掉去]?)(?:任何|全部)?(?:中文|英文|双语|配音|软|硬|烧录)?字幕/u;
const SUBTITLE_AMBIGUOUS =
  /(?:比如|例如|譬如|示例|举例|参考|类似|像|之类|等等|大概|好像|可能|也许|或者|还是|不确定|听不清|[？?])/u;

/** 仅提取用户消息中唯一肯定要求显示字幕且被「」/“”/"..."包裹的单句文本；存在否定、示例、多句多引号或歧义时返回 undefined。 */
export function extractExplicitSubtitleReference(text: string): string | undefined {
  const matches = [...text.matchAll(SUBTITLE_QUOTE_PAIR)];
  if (matches.length !== 1) return undefined;
  const match = matches[0]!;
  const start = match.index!;
  const end = start + match[0].length;
  const outer = `${text.slice(0, start)} ${text.slice(end)}`;
  if (/[「」“”"『』]/u.test(outer) || SUBTITLE_GLOBAL_NO.test(outer)) return undefined;

  const candidate = (match[1] ?? match[2] ?? match[3] ?? "").trim();
  if (!candidate || /[「」“”"『』]/u.test(candidate) || [...candidate].length > 80 || [...candidate.replace(/[\p{P}\p{S}\s]+/gu, "")].length < 2) return undefined;
  const body = candidate.replace(/[。！？；!?;….\s]+$/u, "");
  if (!body || /[。！？；!?;\/|｜]/u.test(body) || /(?<!\d)\.(?!\d)/u.test(body)) return undefined;

  const prefix = text.slice(0, start).split(/[。！？!?\n]/u).at(-1) ?? "";
  const clause = prefix.split(/[，,；;]/u).at(-1) ?? "";
  const suffix = text.slice(end).split(/[。！？!?\n]/u)[0] ?? "";
  const afterClause = suffix.split(/[，,；;]/u)[0] ?? "";
  const hasExplicitAction = /(?:显示|加|配|带|生成|制作|打|叠加|添加|附上|烧录|为|是|用|写成|[:：])/u.test(clause);

  if (!hasExplicitAction || !SUBTITLE_PREFIX_AFFIRM.test(clause)) return undefined;
  if (SUBTITLE_NEGATION.test(clause) || /(?:刚才|之前|原字幕|旧字幕|看到|发现)/u.test(clause)) return undefined;
  if (SUBTITLE_AMBIGUOUS.test(prefix) || SUBTITLE_AMBIGUOUS.test(afterClause)) return undefined;
  if (/^\s*(?:等(?:等|字幕|字样)?(?:$|[，,。！？!?\s])|(?:有错|错了|不对|太长|太短)|(?:但|不过|先)?(?:不|别)(?:要|用)?(?:显示|加|照抄|用这句|按这句))/u.test(suffix)) return undefined;
  if (/[？?]/u.test(text.slice(end, end + suffix.length + 1))) return undefined;
  return candidate;
}

/** 仅从同会话、本轮可信用户 chat 消息提取明确指定的单句字幕文本，不接受模型自由文本或跨轮/非用户消息。 */
export function resolveTrustedSubtitleReference(db: AgentDatabase, context: RequestContext): string | undefined {
  if (!context.actionSourceMessageId) return undefined;
  const source = getMessageRow(db, context.actorId, context.actionSourceMessageId);
  if (
    !source
    || source.conversation_id !== context.conversationId
    || source.request_id !== context.requestId
    || source.role !== "user"
    || source.kind !== "chat"
  ) {
    return undefined;
  }
  return extractExplicitSubtitleReference(source.text);
}

export interface MediaReadGateAssessment {
  restricted: boolean;
  requested: boolean;
  allowedTimesMs: number[];
  ambiguousTime: boolean;
  allowedRangesMs?: TimeRangeMs[];
  allowComparisonContext?: boolean;
  mentionedVersions?: number[];
  watchOnly?: boolean;
  confirmFirst?: boolean;
}

/** 评估本轮用户消息对视频帧/字幕读取的授权与精确时刻/区间约束；兼容既有非区间断言形状。 */
export function assessMediaReadGate(text: string, format: "video" | "subtitles"): MediaReadGateAssessment {
  const intent = assessMediaReadIntent(text, format);
  return {
    restricted: intent.restricted,
    requested: intent.requested,
    allowedTimesMs: intent.allowedTimesMs,
    ambiguousTime: intent.ambiguousTime,
    ...(intent.allowedRangesMs.length > 0 ? { allowedRangesMs: intent.allowedRangesMs } : {}),
    ...(intent.allowComparisonContext ? { allowComparisonContext: true } : {}),
    ...(intent.mentionedVersions.length > 0 ? { mentionedVersions: intent.mentionedVersions } : {}),
    ...(intent.watchOnly ? { watchOnly: true } : {}),
    ...(intent.confirmFirst ? { confirmFirst: true } : {}),
  };
}

interface RequestImportedCandidate {
  artifactId: string;
  revisionId: string;
  blobId: string;
  sourceConversationId: string;
  mediaKind: LocalLibraryReuseResult["mediaKind"];
}

const HARD_FORBID_LOCAL_PLAN_RE =
  /(?:禁止(?:读|看|检查|审片|诊断)|(?:不要|别|请勿|勿)(?:动|检查|审片|诊断)[^。！？!?\n，,；;]{0,8}(?:这个|这条|该)?(?:视频|素材|成片|原片))/u;
const MAX_PLANNED_MIXED_CUT_KEYS = 128;

export class BusinessTools implements PiBusinessTools {
  /** 本请求经 import_library_asset 真实成功的跨会话 library_import 有限候选集（生命周期严格绑定 actor+conversation+request）。 */
  private readonly requestImportedCandidates = new Map<string, Map<string, RequestImportedCandidate>>();
  /** 本进程近期由 plan_mixed_cut 产出的推荐时间线签名，确保送入 render_project 时不重复修剪。 */
  private readonly plannedMixedCutKeys = new Set<string>();
  /** 同请求已向模型发送过的低清关键帧/参考图摘要集合，避免同轮重复传图浪费 token。 */
  private readonly turnDeliveredFrames = new Map<string, Set<string>>();

  constructor(
    private readonly db: AgentDatabase,
    private readonly clock: AgentClock,
    private readonly catalog: () => QuoteCatalog,
    private readonly crashPoint: CrashPointHook = noopCrashPoint,
    /** 仅用于付费前的渲染输入文件探测；无 render 能力时可为空。 */
    private readonly blobs?: import("./production-blobs.js").ProductionBlobs,
    /** 素材/资讯工具的下载目录与替身 fetch；缺省时采用类工具不可用。 */
    private readonly materials?: MaterialToolsOptions,
    /** 免费本地渲染受理；缺省时 render_project 不可用。 */
    private readonly production?: ProductionService,
    /** 工程封存（publish_project）；缺省时该工具不可用。 */
    private readonly creative?: CreativeToolsOptions,
    /** 生产装配开启：新生成配音（含免费配音）须走 prepare_production 用户确认门。 */
    private readonly requireSpeechConfirmation = false,
    /** 可选北京云端 Flow 浏览器 UDS 实时核价客户端。 */
    private readonly flowClient?: FlowBrowserClient,
    private readonly edits?: EditService,
    /** 可选识音函数覆盖（缺省直接复用 subtitle-service 同源进程级单并发 transcribeSource）。 */
    private readonly transcribe: typeof transcribeSource = transcribeSource,
    /** 可选审片执行器覆写（仅用于单测观察内部 options.candidateReview 透传，缺省直接调用 runLocalMediaReview）。 */
    private readonly reviewRunner: (
      db: AgentDatabase,
      blobs: import("./production-blobs.js").ProductionBlobs,
      context: RequestContext,
      input: ReviewMediaInput,
      options?: NonNullable<Parameters<typeof runLocalMediaReview>[4]> & { candidateReview?: boolean },
    ) => Promise<{ result: ReviewMediaResult; privateEditMedia: boolean }> = runLocalMediaReview,
  ) {}

  async readArtifact(context: RequestContext, input: ToolReadArtifact): Promise<ArtifactRevision> {
    const load = this.db.transaction((): ArtifactRevision => {
      const activeContinuation = assertContinuationToolAllowed(this.db, context.requestId, "read_artifact", {
        artifactId: input.artifactId,
        revisionId: input.revisionId,
      });
      const artifact = this.db.prepare("SELECT id, work_id FROM artifacts WHERE id = ? AND conversation_id = ? AND owner_id = ?")
        .get(input.artifactId, context.conversationId, context.actorId) as { id: string; work_id: string | null } | undefined;
      const revision = artifact ? getRevisionRow(this.db, input.artifactId, input.revisionId) : undefined;
      if (!artifact || !revision) throw new AgentError("NOT_FOUND", "没有找到这个产物修订。");
      const value = rowToArtifactRevision(revision);
      const { content } = value;
      if (activeContinuation && (content.format === "project" || content.format === "file")) {
        throw new AgentToolError("AUTHORIZATION_REQUIRED", "自动接续阶段禁止读取代码工程或作品库文件。");
      }
      const candidateAuth = !activeContinuation && content.format === "media"
        ? this.resolveTurnCandidateReviewAuth(context, input.artifactId, input.revisionId)
        : { isApprovedCandidate: false, visualAllowed: false, transcriptAllowed: false };
      const targetScope = !activeContinuation && (content.format === "subtitles" || content.format === "media")
        ? this.assertMediaTargetScope(context, {
            artifactId: input.artifactId,
            revisionId: input.revisionId,
            artifactWorkId: artifact.work_id,
            artifactRunId: revision.run_id,
            subtitleSourceArtifactId: content.format === "subtitles" ? content.source.artifactId : null,
            allowApprovedCandidate: content.format === "media" && candidateAuth.visualAllowed,
          })
        : { boundWorkId: null, boundTargetArtifactId: null };
      if (activeContinuation && content.format === "media" && content.mimeType.startsWith("video/")) {
        // 交付前 QC 阶段的媒体读取由 qc/frame-inspection.ts 单一入口严格收口（仅当前确切成片修订/允许清单内参考图），绝不借普通续剪放宽。
        if (isDeliveryQcContinuation(activeContinuation)) {
          return value;
        }
        const contAuth = resolveContinuationVisualAuth(this.db, context, activeContinuation);
        const hasPointConstraint = contAuth.allowedTimesMs.length > 0;
        const hasRangeConstraint = contAuth.allowedRangesMs.length > 0;
        if (contAuth.mentionedVersions.length > 0 && !contAuth.mentionedVersions.includes(revision.revision_number)) {
          throw new AgentError("INVALID_INPUT", `源委托明确指定版本 v${contAuth.mentionedVersions.join("/v")}，当前读取目标为 v${revision.revision_number}，请先核对准确版本。`);
        }
        if (input.frameTimesMs?.length) {
          if (!contAuth.visualAuthorized) {
            throw new AgentError("INVALID_INPUT", "本次授权续剪的源委托未授权查看视频关键帧，不能抽取视频画面。");
          }
          if (hasPointConstraint || hasRangeConstraint) {
            const timeAllowed = (t: number) =>
              contAuth.allowedTimesMs.includes(t)
              || contAuth.allowedRangesMs.some(r => t >= r.startMs && t <= r.endMs);
            if (input.frameTimesMs.some(t => !timeAllowed(t))) {
              throw new AgentError("INVALID_INPUT", "请求超出源委托明确授权的视频时间点或区间，请只读取允许范围内的帧。");
            }
          }
        } else if (contAuth.visualAuthorized && hasPointConstraint && !hasRangeConstraint) {
          throw new AgentError("INVALID_INPUT", "源委托仅授权查看指定时间点，请通过 frameTimesMs 精确指定允许时刻，严禁自动全片抽帧。");
        }
        return value;
      }
      if (!activeContinuation && (content.format === "subtitles" || (content.format === "media" && content.mimeType.startsWith("video/")))) {
        const message = getMessageRow(this.db, context.actorId, context.actionSourceMessageId);
        const text = message?.text ?? "";
        const versionEvidence = loadConversationVersionEvidenceIfNeeded(
          this.db,
          {
            ownerId: context.actorId,
            conversationId: context.conversationId,
            workId: targetScope.boundWorkId ?? artifact.work_id,
          },
          text,
        );
        const gate = assessMediaReadIntent(
          text,
          content.format === "subtitles" ? "subtitles" : "video",
          versionEvidence,
        );
        const parseSelectedRefs = (): Array<{ artifactId: string; revisionId: string }> => {
          if (!message?.library_selections_json) return [];
          if (!message.references_json) return [];
          let parsed: unknown;
          try { parsed = JSON.parse(message.references_json); } catch {
            throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前消息的引用记录损坏，无法核实选材访问范围，已拒绝读取。");
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前消息的引用记录格式无效，无法核实选材访问范围，已拒绝读取。");
          }
          const artifacts = (parsed as { artifacts?: unknown }).artifacts;
          if (artifacts !== undefined && !Array.isArray(artifacts)) {
            throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前消息的引用记录格式无效，无法核实选材访问范围，已拒绝读取。");
          }
          return (artifacts ?? []) as Array<{ artifactId: string; revisionId: string }>;
        };
        const selected = Boolean(message?.library_selections_json) && /改编|只读/u.test(text)
          && parseSelectedRefs().some(ref =>
            ref.artifactId === input.artifactId && ref.revisionId === input.revisionId);
        if (content.format === "media" && candidateAuth.isApprovedCandidate) {
          if (message?.conversation_id !== context.conversationId || message.role !== "user" || gate.restricted || (!candidateAuth.visualAllowed && !selected)) {
            throw new AgentError("INVALID_INPUT", "该视频仅通过作品库本地复用引入，本轮未明确授权向模型外发查看该备选画面；请先获得用户明确授权。");
          }
          // 本请求经 import_library_asset 核准的跨会话候选在获明确备选看画授权后按自身时长采样（≤8 帧），不套用主片时码区间/单点或主片版本号。
        } else {
          if (message?.conversation_id !== context.conversationId || message.role !== "user" || gate.restricted || (!gate.requested && !selected)) {
            throw new AgentError("INVALID_INPUT", "本轮未明确要求读取该视频画面或字幕，请留在本地剪辑。按目标精选需在建议卡确认范围。");
          }
          const hasPointConstraint = gate.allowedTimesMs.length > 0;
          const hasRangeConstraint = gate.allowedRangesMs.length > 0;
          if (content.format === "media") {
            const uploadScope = resolveAttachedUploadScope(this.db, context, targetScope.boundWorkId, text);
            const uploadCheck = checkUploadVisualAccess({
              uploadScope,
              revisionId: input.revisionId,
              isLibraryImport: this.isLibraryImportRevision(revision.id),
              selectedViaPicker: selected,
              isBoundMainTarget: Boolean(targetScope.boundTargetArtifactId && targetScope.boundTargetArtifactId === input.artifactId),
              hasBoundOtherTarget: Boolean(targetScope.boundTargetArtifactId && targetScope.boundTargetArtifactId !== input.artifactId),
              hasTimeConstraint: hasPointConstraint || hasRangeConstraint,
            });
            if (!uploadCheck.allowed) {
              throw new AgentError("INVALID_INPUT", uploadCheck.message);
            }
          }
          if (gate.mentionedVersions.length > 0 && !gate.mentionedVersions.includes(revision.revision_number)) {
            throw new AgentError("INVALID_INPUT", `本轮用户明确指定版本 v${gate.mentionedVersions.join("/v")}，当前读取目标为 v${revision.revision_number}，请先核对准确版本。`);
          }
          if (gate.ambiguousTime) {
            throw new AgentError("INVALID_INPUT", "请求超出本轮明确指定的画面时间，请按秒指定单帧或明确时间区间。");
          }
          if (content.format === "subtitles") {
            if (hasPointConstraint || hasRangeConstraint) {
              throw new AgentError("INVALID_INPUT", "指定时刻或区间读取字幕请改用 review_media 按范围核对，暂不直接整份外发字幕。");
            }
          } else if (hasPointConstraint || hasRangeConstraint) {
            const timeAllowed = (time: number): boolean =>
              gate.allowedTimesMs.includes(time)
              || gate.allowedRangesMs.some(range => time >= range.startMs && time <= range.endMs);
            if (input.frameTimesMs?.length) {
              if (input.frameTimesMs.some(time => !timeAllowed(time))) {
                throw new AgentError("INVALID_INPUT", "请求超出本轮明确指定的画面时间或区间，请只读取允许范围内的帧。");
              }
            } else if (!hasRangeConstraint) {
              // 仅指定离散单点时刻（无区间）时仍必须显式传入允许的 frameTimesMs，防止省略后退回全片头/中/尾抽帧。
              throw new AgentError("INVALID_INPUT", "请求超出本轮明确指定的画面时间，请按秒指定单帧。");
            }
          }
        }
      } else if (!activeContinuation && content.format === "media" && content.mimeType.startsWith("image/")) {
        const message = getMessageRow(this.db, context.actorId, context.actionSourceMessageId);
        const text = message?.text ?? "";
        const gate = assessMediaReadIntent(text, "video");
        if (gate.restricted) {
          throw new AgentError("INVALID_INPUT", "本轮用户明确要求留在本地或禁止外发画面，不能通过 read_artifact 向模型发送图片。");
        }
        let attachedViaPicker = false;
        if (message?.library_selections_json && message.references_json) {
          let parsed: unknown;
          try { parsed = JSON.parse(message.references_json); } catch {
            throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前消息的引用记录损坏，无法核实选材访问范围，已拒绝读取。");
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前消息的引用记录格式无效，无法核实选材访问范围，已拒绝读取。");
          }
          const artifacts = (parsed as { artifacts?: unknown }).artifacts;
          if (artifacts !== undefined && !Array.isArray(artifacts)) {
            throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前消息的引用记录格式无效，无法核实选材访问范围，已拒绝读取。");
          }
          attachedViaPicker = ((artifacts ?? []) as Array<{ artifactId?: string; revisionId?: string }>).some(ref =>
            ref.artifactId === input.artifactId && ref.revisionId === input.revisionId);
        }
        const isLibraryImportImage = this.isLibraryImportRevision(revision.id);
        const uploadScope = resolveAttachedUploadScope(this.db, context, targetScope.boundWorkId, text);
        if (uploadScope.restrictVisualToUploads) {
          const uploadCheck = checkUploadVisualAccess({
            uploadScope,
            revisionId: input.revisionId,
            isLibraryImport: isLibraryImportImage,
            selectedViaPicker: attachedViaPicker,
            isBoundMainTarget: Boolean(targetScope.boundTargetArtifactId && targetScope.boundTargetArtifactId === input.artifactId),
            hasBoundOtherTarget: Boolean(targetScope.boundTargetArtifactId && targetScope.boundTargetArtifactId !== input.artifactId),
            hasTimeConstraint: false,
          });
          if (!uploadCheck.allowed) {
            throw new AgentError("INVALID_INPUT", uploadCheck.message);
          }
        }
        // 经 import_library_asset 本地复用的图片（非本条消息经 UI 选材显式附上）不因导入而获得外发看图授权。
        if (isLibraryImportImage) {
          const allowedImportedImage = candidateAuth.isApprovedCandidate
            ? (candidateAuth.visualAllowed || attachedViaPicker)
            : (gate.requested || attachedViaPicker);
          if (message?.conversation_id !== context.conversationId || message.role !== "user" || !allowedImportedImage) {
            throw new AgentError("INVALID_INPUT", "该图片仅通过作品库本地复用引入，本轮未明确授权向模型外发查看；如需对照画面请先获得用户明确授权。");
          }
        }
      }
      return value;
    });
    return load();
  }

  /** 为 read_artifact 视频自动按范围抽帧解析本轮用户授权的时间区间与对照上下文权限；本请求核准比对的跨会话候选按自身时长采样，不套用主片时码区间。 */
  resolveVideoRangePlan(
    context: RequestContext,
    artifactId?: string,
    revisionId?: string,
  ): { ranges: TimeRangeMs[]; allowComparisonContext: boolean } | undefined {
    if (artifactId && revisionId) {
      const candidateAuth = this.resolveTurnCandidateReviewAuth(context, artifactId, revisionId);
      if (candidateAuth.isApprovedCandidate && candidateAuth.visualAllowed) {
        return undefined;
      }
    }
    const message = getMessageRow(this.db, context.actorId, context.actionSourceMessageId);
    if (!message || message.conversation_id !== context.conversationId || message.role !== "user") return undefined;
    const gate = assessMediaReadIntent(message.text, "video");
    if (gate.restricted || gate.ambiguousTime || gate.allowedRangesMs.length === 0) return undefined;
    return {
      ranges: gate.allowedRangesMs,
      allowComparisonContext: gate.allowComparisonContext,
    };
  }

  isEditPlanRevision(revisionId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM edit_decisions WHERE revision_id=? LIMIT 1").get(revisionId));
  }

  isLibraryImportRevision(revisionId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM artifact_revisions WHERE id=? AND origin_kind='library_import' LIMIT 1").get(revisionId));
  }

  async readProposal(context: RequestContext, input: ToolReadProposal): Promise<Proposal> {
    this.requireRunningRequest(context);
    assertContinuationToolAllowed(this.db, context.requestId, "read_proposal", { proposalId: input.proposalId });
    const proposal = getScopedProposal(this.db, context.actorId, context.conversationId, input.proposalId, this.catalog());
    if (!proposal) throw new AgentError("NOT_FOUND", "当前会话中没有这个提案。");
    return proposal;
  }

  async readRun(context: RequestContext, input: ToolReadRun): Promise<Run> {
    this.requireRunningRequest(context);
    assertContinuationToolAllowed(this.db, context.requestId, "read_run", { runId: input.runId });
    const row = getScopedRunRow(this.db, context.actorId, context.conversationId, input.runId);
    if (!row) throw new AgentError("NOT_FOUND", "当前会话中没有这个制作运行。");
    return toRun(this.db, row);
  }

  readRunContinuity(context: RequestContext, runId: string): RunContinuityDetail {
    return readRunContinuityDetail(this.db, this.blobs, context.actorId, runId);
  }

  /** 判断指定运行是否属于当前请求本轮自己受理的免费本地渲染（proposal_id IS NULL 且 source_request_id 匹配）。 */
  isOwnInTurnLocalRenderRun(context: RequestContext, runId: string): boolean {
    const row = getScopedRunRow(this.db, context.actorId, context.conversationId, runId);
    return Boolean(row && row.proposal_id === null && row.source_request_id === context.requestId);
  }

  /** 仅供事件唤醒回调同步复查运行快照是否发生实质变化，不替代唤醒后的正式鉴权读取。 */
  readRunFullTextForEventCheck(context: RequestContext, runId: string): string | null {
    const row = getScopedRunRow(this.db, context.actorId, context.conversationId, runId);
    if (!row) return null;
    const run = toRun(this.db, row);
    const continuity = readRunContinuityDetail(this.db, this.blobs, context.actorId, run.id);
    return JSON.stringify({ ...run, continuity });
  }

  async captureVideoFrame(context: RequestContext, input: CaptureVideoFrameInput, signal?: AbortSignal): Promise<CaptureVideoFrameResult> {
    this.requireRunningRequest(context);
    assertContinuationToolAllowed(this.db, context.requestId, "capture_video_frame");
    if (!this.blobs) throw new AgentToolError("CAPABILITY_UNAVAILABLE", "本地媒体存储未装配，无法截取视频静态帧。");
    const targetRow = this.db.prepare(
      `SELECT a.id, a.work_id, r.run_id
       FROM artifacts a
       JOIN artifact_revisions r ON r.artifact_id = a.id
       WHERE a.id = ? AND r.id = ? AND a.conversation_id = ? AND a.owner_id = ?`,
    ).get(input.artifactId, input.revisionId, context.conversationId, context.actorId) as { id: string; work_id: string | null; run_id: string | null } | undefined;
    if (targetRow) {
      this.assertMediaTargetScope(context, {
        artifactId: targetRow.id,
        artifactWorkId: targetRow.work_id,
        artifactRunId: targetRow.run_id,
        explicitInputWorkId: input.workId ?? null,
      });
    }
    return captureVideoFrameSnapshot(this.db, this.blobs, this.clock, context, input, signal);
  }

  async reviewMedia(
    context: RequestContext,
    input: ReviewMediaInput,
    signal?: AbortSignal,
  ): Promise<{ result: ReviewMediaResult; privateEditMedia: boolean }> {
    this.requireRunningRequest(context);
    const activeContinuation = assertContinuationToolAllowed(this.db, context.requestId, "review_media", {
      workId: input.workId ?? null,
      targetArtifactId: input.artifactId,
      targetRevisionId: input.revisionId,
    });
    if (!this.blobs) throw new AgentToolError("CAPABILITY_UNAVAILABLE", "本地媒体存储未装配，无法执行本机审片诊断。");
    if (activeContinuation && isDeliveryQcContinuation(activeContinuation)) {
      const reviewCtx: RequestContext = {
        ...context,
        actionSourceMessageId: activeContinuation.source_message_id,
      };
      return this.reviewRunner(
        this.db,
        this.blobs,
        reviewCtx,
        { ...input, workId: input.workId ?? activeContinuation.work_id },
        { ...(signal ? { signal } : {}), transcribe: this.transcribe },
      );
    }
    const targetRow = this.db.prepare(
      `SELECT a.id, a.work_id, r.run_id
       FROM artifacts a
       JOIN artifact_revisions r ON r.artifact_id = a.id
       WHERE a.id = ? AND r.id = ? AND a.conversation_id = ? AND a.owner_id = ?`,
    ).get(input.artifactId, input.revisionId, context.conversationId, context.actorId) as { id: string; work_id: string | null; run_id: string | null } | undefined;
    const candidateAuth = this.resolveTurnCandidateReviewAuth(context, input.artifactId, input.revisionId);
    const allowCandidateScope = candidateAuth.isApprovedCandidate && (candidateAuth.visualAllowed || candidateAuth.transcriptAllowed);
    let effectiveInput = input;
    if (targetRow) {
      const bound = this.assertMediaTargetScope(context, {
        artifactId: targetRow.id,
        revisionId: input.revisionId,
        artifactWorkId: targetRow.work_id,
        artifactRunId: targetRow.run_id,
        explicitInputWorkId: input.workId ?? null,
        allowApprovedCandidate: allowCandidateScope,
      });
      if (!input.workId && bound.boundWorkId) {
        effectiveInput = { ...input, workId: bound.boundWorkId };
      }
    }
    // 仅对本请求经 import_library_asset 核准的跨会话候选在获本轮比对授权时传内部 candidateReview 标志（禁止模型参数传入）。
    // 若用户未明确授权核对备选对白，即使本轮允许核对主片对白，也绝不对备选启动 ASR 或暴露备选转写。
    const blockCandidateAsr = Boolean(candidateAuth.isApprovedCandidate && effectiveInput.includeAsr && !candidateAuth.transcriptAllowed);
    const candidateReview = Boolean(
      candidateAuth.isApprovedCandidate
      && (effectiveInput.includeAsr ? candidateAuth.transcriptAllowed : allowCandidateScope),
    );
    const reviewOptions: NonNullable<Parameters<typeof runLocalMediaReview>[4]> & { candidateReview?: boolean } = {
      ...(signal ? { signal } : {}),
      transcribe: this.transcribe,
      ...(candidateReview ? { candidateReview: true } : {}),
    };
    const reviewed = await this.reviewRunner(
      this.db,
      this.blobs,
      context,
      blockCandidateAsr ? { ...effectiveInput, includeAsr: false } : effectiveInput,
      reviewOptions,
    );
    if (blockCandidateAsr) {
      return {
        result: {
          ...reviewed.result,
          speech: {
            status: "not_authorized",
            sourceKind: "none",
            note: "本轮未明确授权核对备选素材的对白或语音转写，不执行备选识音。",
            wordCount: 0,
            referenceCompared: false,
            comparisonMode: "none",
          },
          summary: reviewed.result.summary.replace("识音状态：skipped", "识音状态：not_authorized"),
        },
        privateEditMedia: false,
      };
    }
    return reviewed;
  }

  private requestCandidateScopeKey(context: RequestContext): string {
    return `${context.actorId}\0${context.conversationId}\0${context.requestId}`;
  }

  private recordApprovedRequestCandidate(context: RequestContext, result: LocalLibraryReuseResult): void {
    const key = this.requestCandidateScopeKey(context);
    let entries = this.requestImportedCandidates.get(key);
    if (!entries) {
      if (this.requestImportedCandidates.size >= 64) {
        const oldest = this.requestImportedCandidates.keys().next().value;
        if (oldest !== undefined) this.requestImportedCandidates.delete(oldest);
      }
      entries = new Map();
      this.requestImportedCandidates.set(key, entries);
    }
    entries.set(`${result.artifactId}\0${result.revisionId}`, {
      artifactId: result.artifactId,
      revisionId: result.revisionId,
      blobId: result.blobId,
      sourceConversationId: result.sourceConversationId,
      mediaKind: result.mediaKind,
    });
  }

  private isApprovedRequestCandidate(context: RequestContext, artifactId: string, revisionId: string): boolean {
    const key = this.requestCandidateScopeKey(context);
    const entries = this.requestImportedCandidates.get(key);
    if (!entries || !entries.has(`${artifactId}\0${revisionId}`)) return false;
    const req = getRequestRow(this.db, context.actorId, context.requestId);
    if (
      !req
      || req.conversation_id !== context.conversationId
      || req.state !== "running"
      || req.execution_epoch !== context.executionEpoch
      || req.stop_requested
    ) {
      this.requestImportedCandidates.delete(key);
      return false;
    }
    const verified = this.db.prepare(
      `SELECT 1 FROM artifact_revisions r
       JOIN artifacts a ON a.id = r.artifact_id
       WHERE r.id = ? AND r.artifact_id = ? AND r.origin_kind = 'library_import'
         AND a.owner_id = ? AND a.conversation_id = ?
       LIMIT 1`,
    ).get(revisionId, artifactId, context.actorId, context.conversationId);
    return Boolean(verified);
  }

  private resolveTurnCandidateReviewAuth(
    context: RequestContext,
    artifactId: string,
    revisionId: string,
  ): { isApprovedCandidate: boolean; visualAllowed: boolean; transcriptAllowed: boolean } {
    if (!this.isApprovedRequestCandidate(context, artifactId, revisionId)) {
      return { isApprovedCandidate: false, visualAllowed: false, transcriptAllowed: false };
    }
    const request = getRequestRow(this.db, context.actorId, context.requestId);
    const msg = getMessageRow(this.db, context.actorId, context.actionSourceMessageId);
    if (!request || request.conversation_id !== context.conversationId || !msg || msg.conversation_id !== context.conversationId || msg.role !== "user") {
      return { isApprovedCandidate: false, visualAllowed: false, transcriptAllowed: false };
    }
    // 若当前消息绑定的主目标产物就是本产物，则归属主片而非外部候选；坏 target_json 留给 assertMediaTargetScope 失败关闭。
    let boundTargetId: string | null = context.target?.artifactId ?? null;
    if (!boundTargetId && msg.target_json) {
      try {
        const parsed = JSON.parse(msg.target_json) as { artifactId?: unknown };
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.artifactId === "string") {
          boundTargetId = parsed.artifactId;
        }
      } catch {
        return { isApprovedCandidate: false, visualAllowed: false, transcriptAllowed: false };
      }
    }
    if (boundTargetId && boundTargetId === artifactId) {
      return { isApprovedCandidate: false, visualAllowed: false, transcriptAllowed: false };
    }
    const turnTexts = this.collectTurnUserTexts(request, context);
    if (turnTexts.some(text => assessCandidateReviewIntent(text).restricted)) {
      return { isApprovedCandidate: true, visualAllowed: false, transcriptAllowed: false };
    }
    const current = assessCandidateReviewIntent(msg.text);
    return {
      isApprovedCandidate: true,
      visualAllowed: current.visualAllowed,
      transcriptAllowed: current.transcriptAllowed,
    };
  }

  /**
   * 绑定了特定 work 或 target 的看画/审片/截帧必须严格隔离到该范围，
   * 绝不误发或诊断另一件无关作品或无关独立产物的帧、字幕与对白。
   */
  private assertMediaTargetScope(
    context: RequestContext,
    targetInfo: {
      artifactId: string;
      revisionId?: string | null;
      artifactWorkId: string | null;
      artifactRunId: string | null;
      subtitleSourceArtifactId?: string | null;
      explicitInputWorkId?: string | null;
      allowApprovedCandidate?: boolean;
    },
  ): { boundWorkId: string | null; boundTargetArtifactId: string | null } {
    // 已存非空范围元数据（target/feedback/reviewContext/reviewConfirmation/references/uploads）若为坏 JSON 或非预期结构，
    // 必须失败关闭（TARGET_SCOPE_MISMATCH），绝不可 catch return null 把无法核实当作“没有限制”。
    const parseStoredObject = <T,>(raw: string | null | undefined): T | null => {
      if (raw === null || raw === undefined || raw === "") return null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前回合的目标或作品范围记录损坏，无法核实访问边界，已拒绝读取。");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前回合的目标或作品范围记录格式无效，无法核实访问边界，已拒绝读取。");
      }
      return parsed as T;
    };
    const parseStoredArray = <T,>(raw: string | null | undefined): T[] | null => {
      if (raw === null || raw === undefined || raw === "") return null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前回合的附件或引用记录损坏，无法核实访问边界，已拒绝读取。");
      }
      if (!Array.isArray(parsed)) {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前回合的附件或引用记录格式无效，无法核实访问边界，已拒绝读取。");
      }
      return parsed as T[];
    };
    const msg = getMessageRow(this.db, context.actorId, context.actionSourceMessageId);
    const req = getRequestRow(this.db, context.actorId, context.requestId);
    const msgTarget = parseStoredObject<Target>(msg?.target_json);
    const reqTarget = req && msg && msg.id === req.message_id ? parseStoredObject<Target>(req.target_json) : null;
    const boundTarget = msgTarget ?? context.target ?? reqTarget;
    const feedbackWorkId = parseStoredObject<{ workId?: string | null }>(msg?.feedback_json)?.workId ?? null;
    const reviewContextWorkId = parseStoredObject<{ workId?: string | null }>(msg?.review_context_json)?.workId ?? null;
    const reviewConfWorkId = parseStoredObject<{ workId?: string | null }>(msg?.review_confirmation_json)?.workId ?? null;
    const activeWorkId = (context as { activatedWorkId?: string }).activatedWorkId ?? null;

    let targetArtifactWorkId: string | null = null;
    let targetArtifactRunId: string | null = null;
    if (boundTarget?.artifactId) {
      const row = this.db.prepare(
        `SELECT a.work_id, r.run_id
         FROM artifacts a
         LEFT JOIN artifact_revisions r ON r.id = COALESCE(?, a.head_revision_id)
         WHERE a.id = ? AND a.owner_id = ? AND a.conversation_id = ?`,
      ).get(boundTarget.revisionId ?? null, boundTarget.artifactId, context.actorId, context.conversationId) as {
        work_id: string | null;
        run_id: string | null;
      } | undefined;
      targetArtifactWorkId = row?.work_id ?? null;
      targetArtifactRunId = row?.run_id ?? null;
    }

    const boundWorkId = boundTarget?.workId
      ?? targetArtifactWorkId
      ?? feedbackWorkId
      ?? reviewContextWorkId
      ?? reviewConfWorkId
      ?? activeWorkId
      ?? null;
    const boundTargetArtifactId = boundTarget?.artifactId ?? null;

    let effectiveArtifactWorkId = targetInfo.artifactWorkId;
    if (effectiveArtifactWorkId === null && targetInfo.artifactRunId) {
      const runRow = this.db.prepare("SELECT work_id FROM production_runs WHERE id = ? AND owner_id = ?")
        .get(targetInfo.artifactRunId, context.actorId) as { work_id: string | null } | undefined;
      effectiveArtifactWorkId = runRow?.work_id ?? null;
    }
    if (effectiveArtifactWorkId === null && targetInfo.subtitleSourceArtifactId) {
      const subSource = this.db.prepare("SELECT work_id FROM artifacts WHERE id = ? AND owner_id = ?")
        .get(targetInfo.subtitleSourceArtifactId, context.actorId) as { work_id: string | null } | undefined;
      effectiveArtifactWorkId = subSource?.work_id ?? null;
    }

    if (boundWorkId && targetInfo.explicitInputWorkId && targetInfo.explicitInputWorkId !== boundWorkId) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前回合已绑定其他作品，不能跨作品审片或读取素材。");
    }
    if (boundWorkId && effectiveArtifactWorkId !== null && effectiveArtifactWorkId !== boundWorkId) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前回合已绑定其他作品，禁止读取或外发无关作品的画面、字幕或对白。");
    }
    if (!boundWorkId && boundTargetArtifactId && targetInfo.artifactId !== boundTargetArtifactId) {
      const isSubtitleOfTarget = Boolean(targetInfo.subtitleSourceArtifactId && targetInfo.subtitleSourceArtifactId === boundTargetArtifactId);
      const isSameRun = Boolean(targetArtifactRunId && targetInfo.artifactRunId && targetArtifactRunId === targetInfo.artifactRunId);
      const refs = parseStoredObject<{ artifacts?: Array<{ artifactId?: string }> }>(msg?.references_json);
      if (refs?.artifacts !== undefined && !Array.isArray(refs.artifacts)) {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前回合的引用记录格式无效，无法核实访问边界，已拒绝读取。");
      }
      const uploads = parseStoredArray<{ source?: { artifactId?: string } }>(msg?.uploads_json);
      const isReferenced = Boolean(
        refs?.artifacts?.some(item => item.artifactId === targetInfo.artifactId)
        || uploads?.some(item => item.source?.artifactId === targetInfo.artifactId),
      );
      const isApprovedCandidate = Boolean(
        targetInfo.allowApprovedCandidate
        && targetInfo.revisionId
        && this.isApprovedRequestCandidate(context, targetInfo.artifactId, targetInfo.revisionId),
      );
      if (!isSubtitleOfTarget && !isSameRun && !isReferenced && !isApprovedCandidate) {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前消息明确指向另一份产物，禁止读取或外发无关产物的画面、字幕或对白。");
      }
    }
    return { boundWorkId, boundTargetArtifactId };
  }

  async listProduction(context: RequestContext, input: ToolListProduction): Promise<ProductionIndexPage> {
    this.requireRunningRequest(context);
    assertContinuationToolAllowed(this.db, context.requestId, "list_production");
    return listProductionIndex(this.db, context.conversationId, input);
  }

  async listLibraryAssets(context: RequestContext, input: ToolListLibraryAssets): Promise<LibraryAssetSearchResult> {
    this.requireRunningRequest(context);
    assertContinuationToolAllowed(this.db, context.requestId, "list_library_assets");
    return searchLibraryAssetMetadata(
      this.db,
      this.blobs,
      context.actorId,
      context.conversationId,
      this.clock(),
      input,
    );
  }

  async importLibraryAsset(
    context: RequestContext,
    input: LocalLibraryReuseInput,
    options?: LocalLibraryReuseOptions,
  ): Promise<LocalLibraryReuseResult> {
    const request = this.requireRunningRequest(context);
    if (request.delivery_closed) {
      throw new AgentToolError("DELIVERY_CLOSED", "本请求已完成正式交付，不能继续引入作品库素材。");
    }
    assertContinuationToolAllowed(this.db, context.requestId, "import_library_asset", { workId: input.workId ?? null });
    const result = importLibraryAssetLocally(this.db, this.blobs, this.clock, context, input, options);
    // 仅登记本请求真实成功的跨会话 library_import 修订（含幂等复用），生命周期绑定本请求，绝不放开同作品其他未核准素材。
    if (
      !result.inOriginalConversation
      && result.sourceConversationId !== context.conversationId
      && this.isLibraryImportRevision(result.revisionId)
    ) {
      this.recordApprovedRequestCandidate(context, result);
    }
    return result;
  }

  async searchMaterials(context: RequestContext, input: ToolSearchMaterials, signal?: AbortSignal): Promise<MaterialSearchResult> {
    this.requireRunningRequest(context);
    assertContinuationToolAllowed(this.db, context.requestId, "search_materials", { workId: input.workId ?? null });
    // 关联正式事项时核对归属；新组模型不再有固定阶段门槛，素材选择本身也不构成认可依据。
    const workId = input.workId ?? null;
    if (workId) requireWork(this.db, context.actorId, context.conversationId, workId);
    // 省略 provider 时优先已启用可用的同类来源（不改写用户指定来源、不广播查询）；调用开始时捕获配置，本次请求内不受后续设置修改影响。
    const client = this.stockClient();
    const resolved = client.resolveSearchProvider(input.provider, input.kind);
    if (!resolved.ok) throw new AgentToolError("CAPABILITY_UNAVAILABLE", resolved.reason);
    const { provider } = resolved;
    let found: StockCandidateInput[];
    try {
      found = await client.search(provider, {
        query: input.query, kind: input.kind, limit: input.limit, newCandidateId: () => newAgentId("cand"),
      }, signal);
    } catch (error) {
      if (error instanceof StockKindUnsupportedError) throw new AgentToolError("INVALID_INPUT", error.message);
      if (error instanceof StockUnavailableError) {
        throw new AgentToolError(client.ready(provider) ? "TEMPORARILY_UNAVAILABLE" : "CAPABILITY_UNAVAILABLE", error.message);
      }
      throw error;
    }
    // 网络返回后的事实复核：保存候选前确认同一请求仍在运行、同 epoch。
    const persist = this.db.transaction((): MaterialSearchResult => {
      this.requireRunningRequest(context);
      if (workId) requireWork(this.db, context.actorId, context.conversationId, workId);
      const { batch, results } = persistSearchBatch(this.db, this.clock, {
        ownerId: context.actorId, conversationId: context.conversationId, requestId: context.requestId,
      }, { query: { provider, kind: input.kind, query: input.query, limit: input.limit }, toolCallId: context.toolCallId, workId }, found);
      return { batchId: batch.batchId, results, retrievedAt: batch.retrievedAt };
    });
    return persist();
  }

  /** 免费素材客户端：构造时捕获全部来源配置，本请求内不受后续设置修改影响。 */
  private stockClient(): StockClient {
    return new StockClient(captureStockConfigs(this.db), this.materials?.stockFetch, this.materials?.cacheRoot ?? null);
  }

  async readMaterialBatch(context: RequestContext, input: ToolReadMaterialBatch): Promise<MaterialBatch> {
    this.requireRunningRequest(context);
    assertContinuationToolAllowed(this.db, context.requestId, "read_material_batch");
    const batch = readMaterialBatch(this.db, context.actorId, input.batchId);
    if (!batch) throw new AgentError("NOT_FOUND", "没有找到这个素材批次。");
    const owned = this.db.prepare("SELECT conversation_id FROM material_search_batches WHERE id=?").get(input.batchId) as { conversation_id: string };
    if (owned.conversation_id !== context.conversationId) throw new AgentError("NOT_FOUND", "没有找到这个素材批次。");
    return batch;
  }

  async startWork(context: RequestContext, input: ToolStartWork): Promise<Work> {
    const title = input.title.trim();
    if (!title) throw new AgentToolError("INVALID_INPUT", "视频标题不能为空。");
    const write = this.db.transaction(() => {
      const request = this.requireRunningRequest(context);
      this.assertBoundContinueSourceActive(request, context, input.adoptContent ? { sources: [input.adoptContent] } : undefined);
      assertContinuationToolAllowed(this.db, context.requestId, "start_work");
      const scope = { ownerId: context.actorId, conversationId: context.conversationId }, now = this.clock();
      if (input.adoptContent?.kind === "artifact_revision") {
        const artifact = getArtifactRow(this.db, context.actorId, input.adoptContent.artifactId);
        if (!artifact || artifact.conversation_id !== context.conversationId) throw new AgentError("NOT_FOUND", "没有找到本会话可采用的独立脚本。");
        if (artifact.kind !== "script") throw new AgentError("INVALID_INPUT", "开始视频时只能直接采用已有脚本或真实消息原文。");
        if (artifact.work_id !== null) throw new AgentError("INVALID_INPUT", "这份脚本属于其他视频，不能作为独立稿直接采用。");
      }
      const row = createWork(this.db, now, scope, title);
      if (!input.adoptContent) return workProjection(this.db, row);
      const groupId = newAgentId("grp"), itemId = newAgentId("item");
      writeWorkState(this.db, now, row, { groups: [{ id: groupId, title: "脚本与内容", revision: 1, nextIntent: null,
        items: [{ id: itemId, label: "内容", role: "content", required: true, draft: null, approved: null, confirmationId: null, approvedAt: null }],
      }] });
      // 明确开始并采用是本次真实认可；沿共同内核核对来源/交付时序，失败连同新作品一起回滚。
      const { work } = recordReviewConfirmation(this.db, now, scope, {
        workId: row.id, groupId, items: [{ itemId, source: input.adoptContent }], action: "approve",
      }, { kind: "user_message", messageId: context.actionSourceMessageId });
      return workProjection(this.db, work);
    });
    return write();
  }

  async readWork(context: RequestContext, input: ToolReadWork): Promise<WorkWithFeedback> {
    this.requireRunningRequest(context);
    assertContinuationToolAllowed(this.db, context.requestId, "read_work", {
      workId: input.workId,
      activate: input.activate === true,
    });
    const work = requireWork(this.db, context.actorId, context.conversationId, input.workId);
    const projection = workProjection(this.db, work);
    // 与 executor 上下文共用同一只读查询：无 UI target 时模型仍能读到该视频的相关意见。
    const artifactIds = projection.reviewGroups
      .flatMap(group => group.items)
      .flatMap(item => [item.draft, item.approved])
      .flatMap(source => source?.kind === "artifact_revision" ? [source.artifactId] : []);
    return { ...projection, relatedFeedback: relatedWorkFeedback(this.db, context.conversationId, { workIds: [work.id], artifactIds }) };
  }

  // 普通认可只记录用户已经表达的事实；不推进未要求的下一组工作，也不能在这里受理制作。
  async confirmReview(context: RequestContext, input: ToolConfirmReview): Promise<ReviewConfirmationResult> {
    const write = this.db.transaction((): ReviewConfirmationResult => {
      const request = this.requireRunningRequest(context);
      this.assertBoundContinueSourceActive(request, context);
      assertContinuationToolAllowed(this.db, context.requestId, "confirm_review");
      const scope = { ownerId: context.actorId, conversationId: context.conversationId };
      const origin = { kind: "user_message" as const, messageId: context.actionSourceMessageId };
      const now = this.clock();
      if ("kind" in input) {
        if (input.kind === "adopt_preview") return workProjection(this.db, adoptPreview(this.db, now, scope, input, origin));
        const recorded = recordReviewConfirmation(this.db, now, scope, input, origin);
        const artifact = withStandaloneApproval(this.db, rowToArtifactHead(getArtifactRow(this.db, context.actorId, input.artifactId)!));
        return { kind: "standalone_artifact", artifact, confirmationId: recorded.confirmationId };
      }
      const { work } = recordReviewConfirmation(this.db, now, scope, input, origin);
      return workProjection(this.db, work);
    });
    return write();
  }

  // 复用既有消息反馈关联：宿主取当前真实用户消息，补 target/references/feedback 并升版；
  // 不改原文、不插入重复用户发言、不改正在执行的请求状态。
  // 意见对象二选一：显式稿件修订；或两个坐标均为 null 时该事项当前内容稿——内容为聊天原文时按
  // work + 有限内容来源关联，不复制稿件、不伪造 artifact ID。
  async recordWorkFeedback(context: RequestContext, input: ToolRecordWorkFeedback): Promise<FeedbackReceipt> {
    const write = this.db.transaction((): FeedbackReceipt => {
      this.requireRunningRequest(context);
      assertContinuationToolAllowed(this.db, context.requestId, "record_work_feedback", { workId: input.workId });
      const work = requireWork(this.db, context.actorId, context.conversationId, input.workId);
      const message = getMessageRow(this.db, context.actorId, context.actionSourceMessageId);
      if (!message || message.conversation_id !== context.conversationId) throw new AgentError("NOT_FOUND", "没有找到本次用户消息。");
      const state = parseCreationState(work);
      const items = state.groups.flatMap(group => group.items);
      // 内容主稿：最近的内容角色事项当前稿（与视频产出归属的解析方向一致）。
      const contentDraft = [...items].reverse().find(item => item.role === "content")?.draft ?? null;
      let target: Target | null = null;
      let contentSource: ContentSource | null = null;
      // 制作在途时，对该事项的意见都属于下一版；不在途时再看具体稿件是否被锁。
      let nextVersion = workInFlight(this.db, work.id);
      if (input.artifactId !== null) {
        const artifact = this.db.prepare("SELECT id, head_revision_id FROM artifacts WHERE id=? AND owner_id=? AND conversation_id=?")
          .get(input.artifactId, context.actorId, context.conversationId) as { id: string; head_revision_id: string | null } | undefined;
        if (!artifact || artifact.head_revision_id !== input.baseRevisionId) {
          throw new AgentError("STALE_REVISION", "这份稿件已更新，请基于当前版本提出意见。");
        }
        // 意见只能指向本事项的真实主稿，不能把 A 的意见挂到 B。
        const bound = this.db.prepare("SELECT creation_binding_json FROM artifact_revisions WHERE artifact_id=? AND id=?")
          .get(input.artifactId, input.baseRevisionId) as { creation_binding_json: string | null } | undefined;
        const binding = bound?.creation_binding_json ? JSON.parse(bound.creation_binding_json) as { workId: string } : null;
        if (binding && binding.workId !== work.id) throw new AgentError("INVALID_INPUT", "这份稿件属于其他视频创作。");
        if (!binding && !items.some(item =>
          [item.draft, item.approved].some(source => source?.kind === "artifact_revision" && source.artifactId === input.artifactId))) {
          throw new AgentError("INVALID_INPUT", "这份稿件不属于该视频的主稿。");
        }
        target = { artifactId: input.artifactId, revisionId: input.baseRevisionId!, workId: work.id };
        nextVersion = nextVersion || hasProductionLock(this.db, input.artifactId);
      } else if (contentDraft?.kind === "artifact_revision") {
        target = { artifactId: contentDraft.artifactId, revisionId: contentDraft.revisionId, workId: work.id };
        nextVersion = nextVersion || hasProductionLock(this.db, contentDraft.artifactId);
      } else if (contentDraft?.kind === "message_text") {
        contentSource = contentDraft;
      } else {
        throw new AgentError("INVALID_INPUT", "这条视频还没有内容主稿，没有可挂意见的对象。");
      }
      // 指向片段的意见（B1）：入口核对运行归属、事项一致与片段真实存在，随后并入 target 持久化。
      if (input.segment) {
        const run = getScopedRunRow(this.db, context.actorId, context.conversationId, input.segment.runId);
        if (!run) throw new AgentError("NOT_FOUND", "意见指向的片段所属运行不存在。");
        if (run.work_id !== work.id) throw new AgentError("INVALID_INPUT", "意见指向的片段属于其他视频事项。");
        if (!runSegments(this.db, run).some(segment => segment.segmentId === input.segment!.segmentId)) {
          throw new AgentError("INVALID_INPUT", "意见指向的片段不在这份运行的片段列表里；不能引用不存在的片段。");
        }
        if (!target) throw new AgentError("INVALID_INPUT", "指向片段的意见需要落在具体主稿上；内容为聊天原文时先让用户采用为稿件，或就整体提出意见。");
        target.segment = { runId: input.segment.runId, segmentId: input.segment.segmentId };
      }
      const note = {
        applied: false as const,
        disposition: nextVersion ? "next_version" as const : "noted" as const,
        workId: contentSource ? work.id : null,
        contentSource,
      };
      const references = JSON.parse(message.references_json) as { artifacts?: unknown[]; proposalIds?: string[]; runIds?: string[]; materialBatchIds?: string[] };
      const revision = message.revision + 1;
      this.db.prepare("UPDATE messages SET target_json=?, references_json=?, feedback_json=?, revision=?, updated_at=? WHERE id=?")
        .run(target ? JSON.stringify(target) : null, JSON.stringify({
          artifacts: target ? [{ artifactId: target.artifactId, revisionId: target.revisionId }] : [],
          proposalIds: references.proposalIds ?? [], runIds: references.runIds ?? [],
          materialBatchIds: references.materialBatchIds ?? [],
        }), JSON.stringify(note), revision, this.clock(), message.id);
      insertEvent(this.db, this.clock(), {
        conversationId: context.conversationId, ownerId: context.actorId,
        kind: "message.changed", entityId: message.id, entityVersion: revision,
      });
      return {
        target, workId: note.workId, contentSource,
        applied: note.applied, disposition: note.disposition,
        replayed: false, messageId: message.id, messageRevision: revision,
      };
    });
    return write();
  }

  async readTrends(context: RequestContext, input: ToolReadTrends, signal?: AbortSignal): Promise<TrendReadResult> {
    this.requireRunningRequest(context);
    assertContinuationToolAllowed(this.db, context.requestId, "read_trends");
    if (input.musicChart) {
      if (input.sourceIds) throw new AgentToolError("INVALID_INPUT", "平台热歌榜和 NewsNow 来源请分开读取。");
      if (!readFreeServiceSettings(this.db, input.musicChart).enabled) {
        throw new AgentToolError("CAPABILITY_UNAVAILABLE", `${FREE_SERVICE_LABELS[input.musicChart]}未启用，可在「免费服务 → 音乐素材」中打开。`);
      }
      const chart = await readMusicChart(input.musicChart, input.limit, this.materials?.stockFetch, signal);
      return { sources: [chart], retrievedAt: this.clock(), topics: [] };
    }
    const config = captureNewsNowConfig(this.db);
    if (!config) throw new AgentToolError("CAPABILITY_UNAVAILABLE", "国内平台榜单未启用，可在「免费服务 → 视频选题」里配置。");
    // 提供的 sourceIds 只能是当前配置集合的非空子集；结果顺序沿选定集合。
    const selected = input.sourceIds ? config.sourceIds.filter(id => input.sourceIds!.includes(id)) : config.sourceIds;
    if (input.sourceIds && (selected.length !== input.sourceIds.length || selected.length === 0)) {
      throw new AgentToolError("INVALID_INPUT", "sourceIds 只能使用已配置来源中的非空子集。");
    }
    const client = new NewsNowClient(config);
    const sources = await client.readSources(selected, input.limit, signal);
    // selected 至少一个来源且每个来源都有快照（失败也是 unavailable 快照），元组非空成立。
    return { sources: sources as [TrendSnapshot, ...TrendSnapshot[]], retrievedAt: this.clock(), topics: config.topics };
  }

  async importMaterial(
    context: RequestContext,
    input: ToolImportMaterial,
    signal?: AbortSignal,
    onProgress?: (receivedBytes: number, totalBytes?: number) => void,
  ): Promise<MaterialImportResult> {
    const request = this.requireRunningRequest(context);
    this.assertBoundContinueSourceActive(request, context);
    assertContinuationToolAllowed(this.db, context.requestId, "import_material", { workId: input.workId ?? null });
    if (request.delivery_closed) throw new AgentToolError("DELIVERY_CLOSED", "本请求已完成正式交付，不能继续采用素材。");
    if (input.workId) requireWork(this.db, context.actorId, context.conversationId, input.workId);
    if (!this.materials || !this.blobs) throw new AgentToolError("CAPABILITY_UNAVAILABLE", "素材下载通道未装配。");
    return importMaterial(this.db, this.clock, this.blobs, this.materials.workRoot, this.stockClient(), {
      ownerId: context.actorId, conversationId: context.conversationId, requestId: context.requestId,
    }, { executionEpoch: context.executionEpoch }, input.candidateId, signal, input.usage, onProgress);
  }

  async deliverArtifacts(context: RequestContext, input: ToolDelivery): Promise<DeliveryReceipt> {
    const reqBefore = this.requireRequest(context);
    const deliveryRefs = {
      revisions: input.items.flatMap(item => {
        const refs: { artifactId: string; revisionId: string }[] = [];
        if (item.mode === "revise") refs.push({ artifactId: item.artifactId, revisionId: item.baseRevisionId });
        if (item.content.format === "local_output" && item.content.source.kind === "artifact_revision") {
          refs.push({ artifactId: item.content.source.artifactId, revisionId: item.content.source.revisionId });
        }
        return refs;
      }),
      sources: (input.reviewGroups ?? []).flatMap(group => group.items.flatMap(entry => entry.inputSources ?? [])),
      reviewInputs: (input.reviewGroups ?? []).flatMap(group => group.items.flatMap(entry => entry.reviewInputs ?? [])),
    };
    this.assertBoundContinueSourceActive(reqBefore, context, deliveryRefs);
    const activeContinuation = assertContinuationToolAllowed(this.db, context.requestId, "deliver_artifacts");
    // 同 toolCallId 已提交过：直接回放原回执，不第二次交付（F7 幂等窗口先于停手校验）。
    const existingInvocation = getInvocation(this.db, context.actorId, context.requestId, context.toolCallId);
    if (existingInvocation?.state === "committed") {
      return { ...JSON.parse(existingInvocation.result_json!) as DeliveryReceipt, replayed: true };
    }
    if (!activeContinuation) {
      this.assertTurnNotExplicitlyStopped(reqBefore, context, "正式交付产物");
    }
    // 第一段短事务：调用登记（F7 回执窗口的起点）。
    const register = this.db.transaction(() =>
      registerInvocation(this.db, this.clock(), {
        ownerId: context.actorId, requestId: context.requestId, toolCallId: context.toolCallId,
        toolName: "deliver_artifacts", args: input,
      }));
    register();

    // 同 toolCallId 已提交过：直接回放原回执，不第二次交付。
    const prior = getInvocation(this.db, context.actorId, context.requestId, context.toolCallId);
    if (prior?.state === "committed") {
      return { ...JSON.parse(prior.result_json!) as DeliveryReceipt, replayed: true };
    }

    const apply = this.db.transaction((): DeliveryReceipt => {
      const request = this.requireRequest(context);
      const delivered = this.db.prepare("SELECT batch_digest, receipt_json FROM request_deliveries WHERE request_id=?").get(request.id) as { batch_digest: string; receipt_json: string } | undefined;
      if (delivered) {
        // 完整参数摘要（items 与 reviewGroups）由交付事务与这里共用；仅改关联也必须拒绝。
        if (delivered.batch_digest !== deliveryDigest(input)) throw new AgentError("DELIVERY_CLOSED", "本请求已交付其他内容，请发起新请求。");
        const receipt = { ...JSON.parse(delivered.receipt_json) as DeliveryReceipt, replayed: true };
        commitInvocationResult(this.db, this.clock(), { ownerId: context.actorId, requestId: context.requestId, toolCallId: context.toolCallId }, receipt);
        return receipt;
      }
      const running = this.requireRunningRequest(context);
      this.assertBoundContinueSourceActive(running, context, deliveryRefs);
      const runningCont = assertContinuationToolAllowed(this.db, context.requestId, "deliver_artifacts");
      if (!runningCont) {
        this.assertTurnNotExplicitlyStopped(running, context, "正式交付产物");
      }
      const { receipt } = applyDelivery(this.db, this.clock(), { request, epoch: context.executionEpoch }, input);
      commitInvocationResult(this.db, this.clock(), {
        ownerId: context.actorId, requestId: context.requestId, toolCallId: context.toolCallId,
      }, receipt);
      saveAssistantMessage(this.db, this.clock(), request, "", "running");
      return receipt;
    });
    const receipt = apply();
    // 业务事实已提交、Pi 会话历史尚未写入工具结果——F7 崩溃窗口。
    this.crashPoint("after-deliver-commit");
    return receipt;
  }

  /**
   * 窄 Pi 纯文字草稿正式交付适配：在同一 SQLite 事务内可选内联建作品并复用 applyDelivery 绑定审阅组与修订；
   * 绝不修改公开 ToolDelivery 契约，杜绝空建作品与同请求双交付。
   */
  async deliverTextDraft(
    context: RequestContext,
    input: ToolDeliverTextDraft,
    options?: { textCreation?: TextCreationResolution | null },
  ): Promise<DeliveryReceipt> {
    const reqBefore = this.requireRequest(context);
    const activeContinuation = assertContinuationToolAllowed(this.db, context.requestId, "deliver_artifacts");
    // 同 toolCallId 已提交过：直接回放原回执，不建第二件作品也不二次交付（F7 幂等窗口先于停手校验）。
    const existingInvocation = getInvocation(this.db, context.actorId, context.requestId, context.toolCallId);
    if (existingInvocation?.state === "committed") {
      return { ...JSON.parse(existingInvocation.result_json!) as DeliveryReceipt, replayed: true };
    }
    if (!activeContinuation) {
      this.assertTurnNotExplicitlyStopped(reqBefore, context, "正式交付产物");
    }
    // 复用 resolveTextCreationDomain 的 text_continue 唯一绑定核验；仅确实省略 workId 时才触发。
    const resolveOmittedWorkIdBinding = (
      request: RequestRow,
      allowDeliveryClosed: boolean,
    ): OmittedWorkIdBinding | null => {
      const active = options?.textCreation;
      if (
        !active
        || active.domain !== "text_continue"
        || !active.approvedBinding
        || active.requestId !== request.id
        || active.messageId !== request.message_id
        || context.actionSourceMessageId !== request.message_id
      ) {
        return null;
      }
      const live = resolveTextCreationDomain(this.db, request.id, request.message_id, { allowDeliveryClosed });
      if (
        !live
        || live.domain !== "text_continue"
        || !live.approvedBinding
        || live.approvedBinding.workId !== active.approvedBinding.workId
        || live.approvedBinding.groupId !== active.approvedBinding.groupId
        || live.approvedBinding.itemId !== active.approvedBinding.itemId
        || live.approvedBinding.confirmationId !== active.approvedBinding.confirmationId
        || !sameContentSource(live.approvedBinding.source, active.approvedBinding.source)
      ) {
        return null;
      }
      return { source: "text_continue_unique_approved_binding", binding: live.approvedBinding };
    };
    const omittedWorkId = !activeContinuation && hasOmittedReviewGroupWorkId(input);
    if (omittedWorkId) {
      // 若数据库绑定本身已漂移，优先透传原生 STALE_REVISION。
      this.assertBoundContinueSourceActive(reqBefore, context);
    }
    const omittedBinding = omittedWorkId ? resolveOmittedWorkIdBinding(reqBefore, true) : null;
    const plan = normalizeTextDraftDeliveryPlan(input, omittedBinding);
    const deliveryRefs = extractDeliveryRefsFromPlan(plan);
    this.assertBoundContinueSourceActive(reqBefore, context, deliveryRefs);

    this.db.transaction(() =>
      registerInvocation(this.db, this.clock(), {
        ownerId: context.actorId,
        requestId: context.requestId,
        toolCallId: context.toolCallId,
        toolName: DELIVER_TEXT_DRAFT_TOOL_NAME,
        args: input,
      }),
    )();

    const prior = getInvocation(this.db, context.actorId, context.requestId, context.toolCallId);
    if (prior?.state === "committed") {
      return { ...JSON.parse(prior.result_json!) as DeliveryReceipt, replayed: true };
    }

    const apply = this.db.transaction((): DeliveryReceipt => {
      const request = this.requireRequest(context);
      const delivered = this.db.prepare("SELECT batch_digest, receipt_json FROM request_deliveries WHERE request_id = ?")
        .get(request.id) as { batch_digest: string; receipt_json: string } | undefined;
      if (delivered) {
        // 已完成交付的请求绝不新建作品；内联建作品走不同 toolCallId 时直接拒绝，既有目标按完整批次摘要核对重放。
        if (plan.newWorkTitle !== null) {
          throw new AgentError("DELIVERY_CLOSED", "本请求已完成正式交付，修改请发起新的明确修改请求。");
        }
        const existingDelivery = buildToolDeliveryFromPlan(plan, null);
        if (delivered.batch_digest !== deliveryDigest(existingDelivery)) {
          throw new AgentError("DELIVERY_CLOSED", "本请求已交付其他内容，请发起新请求。");
        }
        const receipt = { ...JSON.parse(delivered.receipt_json) as DeliveryReceipt, replayed: true };
        commitInvocationResult(this.db, this.clock(), {
          ownerId: context.actorId,
          requestId: context.requestId,
          toolCallId: context.toolCallId,
        }, receipt);
        return receipt;
      }
      const running = this.requireRunningRequest(context);
      this.assertBoundContinueSourceActive(running, context, deliveryRefs);
      const runningCont = assertContinuationToolAllowed(this.db, context.requestId, "deliver_artifacts");
      if (!runningCont) {
        this.assertTurnNotExplicitlyStopped(running, context, "正式交付产物");
      }
      if (omittedWorkId && (runningCont || !omittedBinding || !resolveOmittedWorkIdBinding(running, false))) {
        throw new AgentToolError("STALE_REVISION", "本轮唯一认可绑定状态已变化或已出现插话，不能省略 reviewGroups.workId 继续交付。");
      }
      const scope = { ownerId: context.actorId, conversationId: context.conversationId };
      if (plan.newWorkTitle !== null && context.actionSourceMessageId === running.message_id) {
        const initial = getMessageRow(this.db, context.actorId, running.message_id);
        if (verifyMessageContinueBindings(this.db, scope, initial).length > 0) {
          throw new AgentToolError("INVALID_INPUT", "本轮是按既有作品的已认可稿继续，请绑定原作品 workId，不能另建新作品。");
        }
      }
      const now = this.clock();
      const createdWorkId = plan.newWorkTitle !== null
        ? createWork(this.db, now, scope, plan.newWorkTitle).id
        : null;
      const toolDelivery = buildToolDeliveryFromPlan(plan, createdWorkId);
      const { receipt } = applyDelivery(this.db, now, { request: running, epoch: context.executionEpoch }, toolDelivery);
      commitInvocationResult(this.db, now, {
        ownerId: context.actorId,
        requestId: context.requestId,
        toolCallId: context.toolCallId,
      }, receipt);
      saveAssistantMessage(this.db, now, running, "", "running");
      return receipt;
    });
    const receipt = apply();
    this.crashPoint("after-deliver-commit");
    return receipt;
  }

  async prepareProduction(context: RequestContext, input: ToolPrepareProposal): Promise<Proposal> {
    const request = this.requireRequest(context);
    const proposalRefs = {
      revisions: [
        ...input.spec.operations.flatMap(op => op.inputs.flatMap(ref => ref.kind === "artifact_revision" ? [{ artifactId: ref.artifactId, revisionId: ref.revisionId }] : [])),
        ...input.spec.operations.flatMap(op => {
          if (op.kind !== "render") return [];
          const subs = op.parameters.assembly === "mixed_concat" || op.parameters.assembly === "timed_narrated_concat" ? op.parameters.subtitles : undefined;
          return subs ? [subs.track, ...(subs.otherTracks ?? [])] : [];
        }),
      ],
      sources: input.spec.inputSources,
      reviewInputs: input.spec.reviewInputs,
    };
    const activeContinuation = assertContinuationToolAllowed(this.db, context.requestId, "prepare_production", { workId: input.spec.workId ?? null });
    if (!activeContinuation) {
      this.assertBoundContinueSourceActive(request, context, proposalRefs);
    }
    if (!activeContinuation) {
      const entryAuth = this.collectTurnAuth(request, context, true);
      if (this.isBlockedByWatchOnlyForProposal(request, context, input.spec, entryAuth)) {
        if (entryAuth.factsCorrupt) {
          throw new AgentToolError(
            "AUTHORIZATION_REQUIRED",
            "本轮用户指令授权事实损坏或不可验证，已保守取消准备制作提案。请重新发送清晰指令。",
          );
        }
        if (entryAuth.newerTightenReason === "stop_or_cancel") {
          throw new AgentToolError(
            "AUTHORIZATION_REQUIRED",
            "本轮用户刚刚补充要求停止、取消或暂缓操作，已取消准备制作提案。",
          );
        }
        if (entryAuth.explicitStopOrCancel) {
          throw new AgentToolError(
            "AUTHORIZATION_REQUIRED",
            "本轮用户明确要求停止、取消或暂缓当前操作，已取消准备制作提案。",
          );
        }
        throw new AgentToolError(
          "AUTHORIZATION_REQUIRED",
          "本轮用户明确要求只看、仅诊断或先别修改，不能准备制作提案。请先汇报审片结论并等待用户明确授权。",
        );
      }
    }
    requirePaidProduction(input.spec);
    if (
      request.skill_id === "colab-ltx-video" &&
      input.spec.operations.some(op => op.kind === "video" && op.model.providerId !== "colab")
    ) {
      throw new AgentToolError(
        "INVALID_INPUT",
        "本轮已指定 colab-ltx-video 技能，video 操作必须绑定 Google Colab（providerId=\"colab\"）；当前若未启用 Colab，请如实指引用户前往「模型配置 → 连接配置」开启或由用户改选其他模型，不能提交其他视频厂商提案。",
      );
    }
    if (
      request.skill_id === "flow-video" &&
      input.spec.operations.some(op => op.kind === "video" && op.model.providerId !== "flow-browser")
    ) {
      throw new AgentToolError(
        "INVALID_INPUT",
        "本轮已指定 flow-video 技能，video 操作必须绑定 Google Flow 云端浏览器（providerId=\"flow-browser\"）；不可降级或替换为其他外部 API 厂商。",
      );
    }
    if (
      request.skill_id === "flow-music" &&
      (input.spec.operations.some(op => op.kind === "music" && op.model.providerId !== "flow-browser")
        || input.spec.operations.some(op => op.kind === "speech"))
    ) {
      throw new AgentToolError(
        "INVALID_INPUT",
        "本轮已指定 flow-music 技能，音乐生成必须使用 kind=\"music\" 并绑定 Google Flow 云端浏览器（providerId=\"flow-browser\"），不能改走 speech 配音或外部计费 API。",
      );
    }
    const register = this.db.transaction(() =>
      registerInvocation(this.db, this.clock(), {
        ownerId: context.actorId, requestId: context.requestId, toolCallId: context.toolCallId,
        toolName: "prepare_production", args: input,
      }));
    register();

    const prior = getInvocation(this.db, context.actorId, context.requestId, context.toolCallId);
    if (prior?.state === "committed" && prior.proposal_id) {
      const row = this.db.prepare("SELECT * FROM proposals WHERE id = ?").get(prior.proposal_id) as ProposalRow | undefined;
      if (row) return rowToProposal(row, this.db, this.catalog());
    }
    // 仅宿主已确认的本次原生恢复可回放同规范化参数；正常请求仍可重新准备。
    const digestReplay = context.nativeRecovery ? this.db.prepare(
      "SELECT proposal_id FROM tool_invocations WHERE owner_id = ? AND request_id = ? AND tool_name = 'prepare_production' AND args_digest = ? AND state = 'committed' AND proposal_id IS NOT NULL ORDER BY rowid DESC LIMIT 1",
    ).get(context.actorId, context.requestId, digestOf(input)) as { proposal_id: string } | undefined : undefined;
    if (digestReplay) {
      const row = this.db.prepare("SELECT * FROM proposals WHERE id = ?").get(digestReplay.proposal_id) as ProposalRow | undefined;
      if (row) {
        this.db.transaction(() => commitInvocationResult(this.db, this.clock(), {
          ownerId: context.actorId, requestId: context.requestId, toolCallId: context.toolCallId,
        }, { proposalId: row.id, digest: row.digest, state: row.state, expiresAt: row.expires_at }, row.id))();
        return rowToProposal(row, this.db, this.catalog());
      }
    }

    // 付费前探测：真实 render 目录（任一 assembly 分支）要求已有输入文件可读（事务外执行，结果随校验上下文进入事务）。
    const catalog = this.catalog();
    const scope = { ownerId: context.actorId, conversationId: context.conversationId };
    assertPreExpandDirectorGuards(this.db, scope, context.actionSourceMessageId, input.spec, catalog);
    const hasFlowSourceOp = input.spec.operations.some(
      op => op.kind === "video" && op.model.providerId === "flow-browser" && hasFlowSourceVideo(op.parameters),
    );
    let probes: Map<string, RenderFileProbe> | undefined;
    let sourceVideoSecondsByOpId: Map<string, number> | undefined;
    if (hasFlowSourceOp) {
      if (!this.blobs) throw new AgentToolError("CAPABILITY_UNAVAILABLE", "本地渲染能力未正确装配，不能准备这份提案。");
      probes = await probeRenderInputs(this.db, this.blobs, scope, input.spec);
      sourceVideoSecondsByOpId = resolveFlowSourceSecondsMap(this.db, scope, input.spec, probes);
    }
    const intent = bindReviewedVideoImages(
      this.db,
      scope,
      expandToolIntent(input.spec, catalog, sourceVideoSecondsByOpId ? { sourceVideoSecondsByOpId } : undefined),
    );
    const enabledFreeKinds = [...new Set(this.stockClient().enabledServices().flatMap(service => service.kinds))];
    const directorGuard = assertPostBindDirectorGuards(this.db, scope, context.actionSourceMessageId, intent, enabledFreeKinds);
    if (!probes && (intent.operations.some(op => op.kind === "video" && (videoImageSlots(op.parameters).length > 0 || hasFlowSourceVideo(op.parameters))) || catalog[RENDER_CATALOG_KEY]?.probeRenderInputs || catalog[NARRATED_CATALOG_KEY]?.probeRenderInputs
      || catalog[TIMED_NARRATED_CATALOG_KEY]?.probeRenderInputs || catalog[MIXED_CATALOG_KEY]?.probeRenderInputs)) {
      if (!this.blobs) throw new AgentToolError("CAPABILITY_UNAVAILABLE", "本地渲染能力未正确装配，不能准备这份提案。");
      probes = await probeRenderInputs(this.db, this.blobs, scope, intent);
    }
    const authBeforeQuote = !activeContinuation ? this.collectTurnAuth(request, context, true) : null;
    if (authBeforeQuote) {
      this.assertGenerationProhibitionsCleared(authBeforeQuote, input.spec, "pre_quote");
    }
    const flowQuotes = await quoteFlowOperations(this.db, scope, intent, this.flowClient, this.clock, probes);

    const apply = this.db.transaction((): Proposal => {
      const request = this.requireRunningRequest(context);
      const authInTx = !activeContinuation ? this.collectTurnAuth(request, context, true) : null;
      if (!activeContinuation) {
        this.assertBoundContinueSourceActive(request, context, proposalRefs);
        if (this.isBlockedByWatchOnlyForProposal(request, context, input.spec, authInTx ?? undefined)) {
          if (authInTx?.factsCorrupt) {
            throw new AgentToolError(
              "AUTHORIZATION_REQUIRED",
              "本轮用户指令授权事实损坏或不可验证，已保守取消准备制作提案。请重新发送清晰指令。",
            );
          }
          if (authInTx?.newerTightenReason === "stop_or_cancel") {
            throw new AgentToolError(
              "AUTHORIZATION_REQUIRED",
              "本轮用户刚刚补充要求停止、取消或暂缓操作，已取消准备制作提案。",
            );
          }
          if (authInTx?.explicitStopOrCancel) {
            throw new AgentToolError(
              "AUTHORIZATION_REQUIRED",
              "本轮用户明确要求停止、取消或暂缓当前操作，已取消准备制作提案。",
            );
          }
          throw new AgentToolError(
            "AUTHORIZATION_REQUIRED",
            "本轮用户明确要求只看、仅诊断、停止或禁止配音，已取消准备制作提案。请先汇报情况并等待用户明确授权。",
          );
        }
      }
      if (request.delivery_closed) {
        // A-18：交付关闭本请求的一切变更出口，提案也不例外。
        throw new AgentError("DELIVERY_CLOSED", "本请求已完成正式交付，不能在同一请求里再准备提案。");
      }
      const now = this.clock();
      const { proposal } = applyPrepareProposal(this.db, now, {
        ownerId: context.actorId, conversationId: context.conversationId,
      }, intent, catalog, { requestId: context.requestId, messageId: context.actionSourceMessageId }, probes, input.replacesProposal, request.skill_id, flowQuotes);
      const proposalSpec = JSON.parse(proposal.spec_json) as import("../../shared/agent/generated/contracts.js").ProductionSpec;
      if (authInTx) {
        this.assertGenerationProhibitionsCleared(authInTx, proposalSpec, "post_quote");
      }
      if (directorGuard.isSmallSample && intent.workId) {
        recordReferenceSampleProposal(
          this.db,
          now,
          { ownerId: context.actorId, conversationId: context.conversationId, workId: intent.workId },
          directorGuard.trackedRiskKeys,
          proposal.id,
          context.actionSourceMessageId,
        );
      }
      const armed = armProposalContinuation(this.db, now, {
        ownerId: context.actorId,
        conversationId: context.conversationId,
        requestId: context.requestId,
        actionSourceMessageId: context.actionSourceMessageId,
        proposalId: proposal.id,
        proposalState: proposal.state,
        priceDisclosure: proposal.price_disclosure,
        spec: JSON.parse(proposal.spec_json) as import("../../shared/agent/generated/contracts.js").ProductionSpec,
        replacesProposalId: input.replacesProposal?.proposalId ?? null,
        allowArm: !authInTx || (authInTx.guidance.delegatedFullFilm && !authInTx.rawClipsOnly && !authInTx.explicitStopOrCancel),
      });
      const projectedRow = armed.updatedDisclosure && armed.updatedDisclosure !== proposal.price_disclosure
        ? { ...proposal, price_disclosure: armed.updatedDisclosure }
        : proposal;
      const result = { proposalId: proposal.id, digest: proposal.digest, state: proposal.state, expiresAt: proposal.expires_at };
      commitInvocationResult(this.db, now, {
        ownerId: context.actorId, requestId: context.requestId, toolCallId: context.toolCallId,
      }, result, proposal.id);
      saveAssistantMessage(this.db, now, request, "", "running");
      return rowToProposal(projectedRow, this.db, this.catalog(), now);
    });
    const proposal = apply();
    this.crashPoint("after-prepare-commit");
    return proposal;
  }

  // 工程封存（publish_project）：把当前工程选定文件与入口冻结为 project 修订。
  // 只封存，不认可、不受理制作、不自动交付；在途制作也不阻塞保存后继工程（§4.2.1）。
  async publishProject(context: RequestContext, input: ToolPublishProject): Promise<ArtifactRevision> {
    const request = this.requireRunningRequest(context);
    const activeContinuation = assertContinuationToolAllowed(this.db, context.requestId, "publish_project", { workId: input.workId });
    if (!activeContinuation) {
      this.assertTurnAllowsLocalEdit(
        request,
        context,
        "本轮用户明确要求只看、仅诊断或先别修改，不能封存代码工程。",
        "封存代码工程",
      );
    }
    if (!this.creative || !this.blobs) throw new AgentToolError("CAPABILITY_UNAVAILABLE", "工程封存通道未装配。");
    const manifest = new Set(input.files);
    if (manifest.size !== input.files.length) throw new AgentToolError("INVALID_INPUT", "工程文件清单里有重复路径。");
    // entrypoint 至少引用一个清单内文件；依赖锁与时间线必须是清单成员。路径边界由 runner 的工程路径校验兜底。
    if (!input.entrypoint.argv.some(token => manifest.has(token))) {
      throw new AgentToolError("INVALID_INPUT", "entrypoint 必须执行清单内的文件。");
    }
    for (const member of [...input.dependencyLocks, ...input.timelineFiles]) {
      if (!manifest.has(member)) throw new AgentToolError("INVALID_INPUT", "依赖锁与时间线文件必须属于工程清单。");
    }
    // Skill 模板/字体/脚本只在编辑会话的只读挂载里，不随冻结工程进入执行环境；
    // 真正用到的资源必须先进工程清单，entrypoint 不能留下 /skills/ 临时路径。
    if (input.entrypoint.argv.some(token => token === "/skills" || token.startsWith("/skills/"))) {
      throw new AgentToolError("INVALID_INPUT", "entrypoint 不能引用 /skills/ 临时资源；请把用到的 Skill 模板/字体/脚本复制进工程清单并以相对路径引用。");
    }

    const checkInputs = (): ArtifactRow | undefined => {
      const request = this.requireRunningRequest(context);
      if (!activeContinuation) {
        this.assertBoundContinueSourceActive(request, context, { revisions: input.sourceRevisions });
      }
      if (request.delivery_closed) throw new AgentError("DELIVERY_CLOSED", "本请求已完成正式交付，不能再封存工程。");
      requireWork(this.db, context.actorId, context.conversationId, input.workId);
      for (const ref of input.sourceRevisions) {
        const hit = this.db.prepare(
          "SELECT r.id FROM artifact_revisions r JOIN artifacts a ON a.id = r.artifact_id WHERE r.artifact_id=? AND r.id=? AND a.conversation_id=? AND a.owner_id=?",
        ).get(ref.artifactId, ref.revisionId, context.conversationId, context.actorId);
        if (!hit) throw new AgentError("INVALID_INPUT", "来源修订不在当前会话，不能封存进工程。");
      }
      if (input.artifactId !== undefined) {
        const row = getArtifactRow(this.db, context.actorId, input.artifactId);
        if (!row || row.conversation_id !== context.conversationId || row.kind !== "project") {
          throw new AgentError("TARGET_SCOPE_MISMATCH", "要修改的工程不存在或不属于当前会话。");
        }
        // 工程修订只在归属的视频创作内续版（F04）：不能把 A 创作的工程以 baseRevisionId 续到 B 名下；
        // B 需要同源工程时另行封存新工程。
        if (row.work_id !== input.workId) {
          throw new AgentError("TARGET_SCOPE_MISMATCH", "这份工程属于其他视频创作，不能在该创作下续版。");
        }
        if (row.head_revision_id !== input.baseRevisionId) {
          throw new AgentError("STALE_REVISION", "工程已更新，请基于当前最新版本重新封存。", { currentRevisionId: row.head_revision_id });
        }
        return row;
      }
      return undefined;
    };
    checkInputs();
    // 事务外读取工程文件与宿主镜像标识；读取结果进入事务前不再变化（容器内文件由本轮原生工具写定）。
    const runner = this.creative.runner;
    const workspace = this.creative.workspace(context.conversationId, input.workId);
    const runtimeImage = await runner.imageId(workspace);
    const blobs = this.blobs;
    return blobs.withStagingDirectory(async directory => {
      const prepared: import("./production-blobs.js").PreparedFile[] = [];
      for (const [index, file] of input.files.entries()) {
        const local = join(directory, String(index));
        await runner.transferFile(workspace, "export_file", file, local, blobs.transferRoot);
        prepared.push(await blobs.prepareFile(local));
      }
      return blobs.withRegistration(context.actorId, context.conversationId, (register): ArtifactRevision => {
        let artifact = checkInputs();
        const now = this.clock();
        if (!artifact) {
          const artifactId = newAgentId("art");
          this.db.prepare(
            `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'project', ?, NULL, 0, ?, ?, ?)`,
          ).run(artifactId, context.conversationId, context.actorId, input.title, input.workId,
            nextSeq(this.db, "artifacts", context.conversationId), now, now);
          artifact = getArtifactRow(this.db, context.actorId, artifactId)!;
        }
        const files = input.files.map((file, index): ProjectFile => {
          const blob = register(prepared[index]!, projectMimeForExtension(extname(file)), null);
          return { relativePath: file, blobId: blob.id, digest: blob.digest, purpose: "source", mimeType: blob.mime_type, sizeBytes: blob.size_bytes };
        }) as [ProjectFile, ...ProjectFile[]];
        const content: CreativeProjectContent = {
          format: "project", files, entrypoint: input.entrypoint, runtimeImage,
          dependencyLocks: input.dependencyLocks, timelineFiles: input.timelineFiles, sourceRevisions: input.sourceRevisions,
        };
        const revision = insertRevision(this.db, now, artifact, input.baseRevisionId ?? null,
          { title: input.title, kind: "project", content }, context.requestId, "tool_auxiliary");
        return rowToArtifactRevision(revision);
      });
    });
  }

  async editVideo(context: RequestContext, input: ToolEditVideo) {
    const request = this.requireRunningRequest(context);
    if (request.delivery_closed) throw new AgentToolError("DELIVERY_CLOSED", "本次请求已经交付。");
    const activeContinuation = assertContinuationToolAllowed(this.db, context.requestId, "edit_video", {
      ...("workId" in input ? { workId: input.workId } : {}),
      ...(input.action === "patch" && input.runId ? { patchRunId: input.runId } : {}),
      ...(input.action === "patch" && input.baseRevisionId ? { patchBaseRevisionId: input.baseRevisionId } : {}),
      editAction: input.action,
    });
    if (!this.edits || !this.blobs) throw new AgentToolError("CAPABILITY_UNAVAILABLE", "尚未接入素材剪辑。");
    const scope = { ownerId: context.actorId, conversationId: context.conversationId };
    const summary = (job: EditJob, latestJob?: EditJob) => {
      const decision = job.decision;
      const items = decision?.items ?? [];
      const order = decision?.order ?? [];
      const chosen = new Set(order);
      const byId = new Map(items.map(item => [item.id, item]));
      const kept = order.map(id => byId.get(id)).filter((c): c is NonNullable<typeof c> => Boolean(c));
      const removed = items.filter(item => !chosen.has(item.id));
      const timeline = decision ? buildEditTimeline(job.sources, items, order) : null;
      const durationStats = decision ? computeDurationSummary(job.sources, kept) : null;
      const latestDecision = latestJob?.decision;
      const diffFromCurrent = decision && latestDecision && decision.revision !== latestDecision.revision
        ? (() => {
            const currentSet = new Set(latestDecision.order);
            return {
              fromRevision: latestDecision.revision,
              toRevision: decision.revision,
              fromDurationMs: latestDecision.durationMs,
              toDurationMs: decision.durationMs,
              durationDeltaMs: decision.durationMs - latestDecision.durationMs,
              addedIds: decision.order.filter(id => !currentSet.has(id)),
              removedIds: latestDecision.order.filter(id => !chosen.has(id)),
              orderChanged: decision.order.join(",") !== latestDecision.order.join(","),
            };
          })()
        : undefined;
      return {
        jobId: job.id,
        workId: job.workId,
        state: job.state,
        stage: job.stage,
        expectedRevision: job.revision,
        ...(job.runId ? { runId: job.runId } : {}),
        ...(decision ? { decisionRevision: decision.revision } : {}),
        ...(job.derivedFrom ? {
          derivedFrom: {
            jobId: job.derivedFrom.jobId,
            decisionRevision: job.derivedFrom.decisionRevision,
            baseVideo: job.derivedFrom.baseVideo,
          },
        } : {}),
        order: decision?.order,
        durationMs: decision?.durationMs,
        locked: decision ? items.filter(c => c.locked).map(c => c.id) : undefined,
        requiredIds: decision ? items.filter(c => c.requiredRange).map(c => c.id) : undefined,
        // 仅暴露可公开元数据（不含文件名、字幕原文、人物信息或模型理由），供区分素材序号/成片镜头/已删片段。
        sources: job.sources.map((src, slot) => {
          const slotStats = durationStats?.bySlot[slot];
          const slotItems = items.filter(c => c.slot === slot);
          return {
            sourceIndex: slot + 1,
            durationMs: src.durationMs,
            hasAudio: src.hasAudio,
            keptDurationMs: slotStats?.usedMs ?? 0,
            unusedDurationMs: slotStats?.unusedMs ?? src.durationMs,
            candidateIds: slotItems.map(c => c.id),
            droppedCandidateIds: slotItems.filter(c => !chosen.has(c.id)).map(c => c.id),
          };
        }),
        shots: timeline?.groups.map(group => ({
          shotIndex: group.groupIndex + 1,
          sourceIndex: group.sourceIndex,
          outputStartMs: group.outputStartMs,
          outputEndMs: group.outputEndMs,
          sourceStartMs: group.sourceStartMs,
          sourceEndMs: group.sourceEndMs,
          durationMs: group.durationMs,
          candidateIds: group.subSegments.map(sub => sub.candidate.id),
          locked: group.hasLocked,
        })),
        removed: decision ? removed.map((c, idx) => ({
          removedIndex: idx + 1,
          id: c.id,
          slot: c.slot,
          sourceIndex: c.slot + 1,
          sourceRange: formatSourceRangeText(c.startMs, c.endMs),
          sourceLabel: formatCandidateSource(c),
          startMs: c.startMs,
          endMs: c.endMs,
          kind: c.kind,
        })) : undefined,
        items: decision?.items.map(({ id, slot, startMs, endMs, kind, locked, requiredRange }) => ({
          id,
          slot,
          sourceIndex: slot + 1,
          sourceRange: formatSourceRangeText(startMs, endMs),
          sourceLabel: formatCandidateSource({ slot, startMs, endMs }),
          startMs,
          endMs,
          kind,
          locked,
          ...(requiredRange ? { requiredRange: true } : {}),
        })),
        ...(diffFromCurrent ? { diffFromCurrent } : {}),
      };
    };
    if (input.action === "read") {
      if (input.jobId) {
        const latest = this.edits.read(scope, input.jobId);
        if (input.revision !== undefined) {
          const target = this.edits.read(scope, input.jobId, input.revision);
          return summary(target, latest);
        }
        return summary(latest);
      }
      return this.edits.list(scope).items.map(item => summary(item));
    }
    if (input.action === "suggest") {
      if (!activeContinuation) {
        this.assertBoundContinueSourceActive(request, context, { revisions: input.sources });
      }
      if (!activeContinuation) {
        this.assertTurnAllowsLocalEdit(
          request,
          context,
          "本轮用户明确要求只看、仅诊断或先别修改，不能发起剪辑选段任务。请先汇报本机诊断与审片结论。",
          "发起剪辑选段任务",
        );
      }
      this.requireFlowEditAuthorization(request, input.sources.map(source => source.revisionId), [], undefined, context);
      return summary(this.edits.suggest(scope, context.requestId, input));
    }
    if (input.action === "revise") {
      if (!activeContinuation) {
        this.assertBoundContinueSourceActive(request, context);
      }
      if (!activeContinuation) {
        this.assertTurnAllowsLocalEdit(
          request,
          context,
          "本轮用户明确要求只看、仅诊断或先别修改，不能修改剪辑选段版本。",
          "修改剪辑选段版本",
        );
      }
      return summary(await this.edits.command(scope, input.jobId, { action: "revise", commandId: newAgentId("cmd"),
        expectedRevision: input.expectedRevision, order: input.order, locked: input.locked }));
    }
    if (!activeContinuation) {
      const editRefs: { artifactId: string; revisionId: string }[] = [];
      if (input.action === "direct") {
        for (const clip of input.clips) editRefs.push(clip.source);
      } else if (input.action === "patch") {
        if (input.sourceVideo) editRefs.push(input.sourceVideo);
        if (input.music?.source) editRefs.push(input.music.source);
        for (const rep of input.pictureReplacements ?? []) editRefs.push(rep.source);
        for (const patch of input.visualPatches ?? []) {
          if (patch.kind === "image_patch" && patch.source) editRefs.push(patch.source);
        }
      }
      this.assertBoundContinueSourceActive(request, context, editRefs.length ? { revisions: editRefs } : undefined);
    }
    if (!activeContinuation) {
      this.assertTurnAllowsLocalEdit(
        request,
        context,
        "本轮用户明确要求只看、仅诊断或先别修改，不能创建剪辑草稿或执行局部替换。请先汇报本机诊断与审片结论，等待用户明确授权后再修改。",
        "创建剪辑草稿或执行局部替换",
      );
    }
    let validatedQcPatchFingerprint: string | null = null;
    let assertEditLocksBeforeAdmit: (() => void) | undefined;
    const assertNonQcEditCutLocks = (
      latestRequest: RequestRow,
      editInput: Extract<ToolEditVideo, { action: "patch" | "recut" }>,
    ) => {
      const instCtx = this.resolveRenderInstructionContext(latestRequest, context, activeContinuation);
      const lockConstraints = explicitCutConstraintsToLockConstraints(instCtx.cutConstraints);
      const baseRunId = editInput.runId;
      const baseRevisionId = editInput.baseRevisionId;
      const baseTimeline = baseRunId
        ? extractTimelineForRunRevision(this.db, baseRunId, baseRevisionId, scope).segments
        : [];
      const verdict = validateEditMutationLocks({
        editInput: editInput as unknown as Record<string, unknown>,
        action: editInput.action,
        ...(baseRunId ? { baseRunId } : {}),
        ...(baseRevisionId ? { baseRevisionId } : {}),
        constraints: lockConstraints,
        timelineSegments: baseTimeline,
        invalidCutSpecs: instCtx.cutConstraints.invalidCutSpecs,
        requireBaseLockedSourceCutsMatch: true,
      });
      if (!verdict.ok) {
        throw new AgentToolError("INVALID_INPUT", `局部修改命中用户锁点或切点约束：${verdict.reason}`);
      }
    };
    const patchReplacedSegmentIndices = new Set<number>();
    const intent = input.action === "direct" ? directEdit(this.db, scope, input, project => {
      const directRevIds = new Set<string>([
        ...input.clips.map(clip => clip.source.revisionId),
        ...project.operations.flatMap(op => op.inputs.flatMap(ref => ref.kind === "artifact_revision" ? [ref.revisionId] : [])),
      ]);
      const directBlobIds = [...new Set(
        project.operations.flatMap(op => op.inputs.flatMap(ref => ref.kind === "blob" ? [ref.blobId] : [])),
      )];
      const originals = this.requireFlowEditAuthorization(request, [...directRevIds], directBlobIds, activeContinuation, context);
      const batch = originals.length === 1 ? originals[0] : undefined;
      if (!batch) return false;
      const renderInstCtx = this.resolveRenderInstructionContext(request, context, activeContinuation);
      const alignText = this.resolveFlowOriginalAlignText(renderInstCtx, activeContinuation);
      return alignText !== null && !!matchFlowOriginals(project, alignText, batch.plan, operationsFor(this.db, batch.run.id));
    }) : input.action === "patch" ? (() => {
      if (activeContinuation && isDeliveryQcContinuation(activeContinuation)) {
        const assertQcPatch = (cont: ContinuationRow): string => {
          const delegation = JSON.parse(cont.delegation_json) as ContinuationDelegationPayload;
          const qc = delegation.deliveryQc;
          if (!qc) {
            throw new AgentToolError("AUTHORIZATION_REQUIRED", "当前接续缺少交付前 QC 状态，禁止局部修改。");
          }
          const frameAuth = resolveContinuationQcFrameAuth(this.db, cont);
          const timeline = extractTimelineForRunRevision(this.db, qc.currentRunId, qc.currentRevisionId, scope);
          const verdict = validateQcPatchRequest({
            patchInput: input as unknown as Record<string, unknown>,
            currentRunId: qc.currentRunId,
            currentRevisionId: qc.currentRevisionId,
            constraints: frameAuth.constraints,
            timelineSegments: timeline.segments,
            attemptedPatchFingerprints: qc.attemptedPatchFingerprints ?? [],
            ...(timeline.subtitles ? { subtitlesApprovedOrManual: timeline.subtitles.approvedOrManual } : {}),
          });
          if (!verdict.ok) {
            throw new AgentToolError(verdict.code, verdict.message);
          }
          return verdict.patchFingerprint;
        };
        validatedQcPatchFingerprint = assertQcPatch(activeContinuation);
        assertEditLocksBeforeAdmit = () => {
          const freshCont = getContinuationForRequest(this.db, context.requestId);
          if (!freshCont || !isDeliveryQcContinuation(freshCont)) {
            throw new AgentToolError("AUTHORIZATION_REQUIRED", "当前接续缺少交付前 QC 状态，禁止局部修改。");
          }
          assertQcPatch(freshCont);
        };
      } else {
        this.assertEditTargetVersionMatches(request, context, input);
        assertNonQcEditCutLocks(request, input);
        assertEditLocksBeforeAdmit = () => assertNonQcEditCutLocks(this.requireRunningRequest(context), input);
      }
      // patch 替换画面、独立源视频、配乐或图像补丁若引用 Flow 原片，统一经 patchSourceRevisionIds 走 Flow 权限门。
      const flowCheckRevisions = patchSourceRevisionIds(input);
      if (flowCheckRevisions.length > 0) {
        this.requireFlowEditAuthorization(request, flowCheckRevisions, [], activeContinuation, context);
      }
      return patchEdit(this.db, this.blobs!, scope, input, patchReplacedSegmentIndices);
    })() : (() => {
      this.assertEditTargetVersionMatches(request, context, input);
      assertNonQcEditCutLocks(request, input);
      assertEditLocksBeforeAdmit = () => assertNonQcEditCutLocks(this.requireRunningRequest(context), input);
      return recutEdit(this.db, this.blobs, scope, input);
    })();
    const parent = input.action === "recut" || (input.action === "patch" && input.runId) ? input.runId : undefined;
    const patchImplicitGainSegmentIndices = input.action === "patch"
      ? this.collectPatchImplicitGainSegmentIndices(input, intent)
      : undefined;
    const receipt = await this.renderProject(
      context,
      intent,
      parent,
      assertEditLocksBeforeAdmit,
      undefined,
      input.action === "patch"
        ? {
            patchOnlyReplacedSegments: true,
            patchReplacedSegmentIndices,
            ...(patchImplicitGainSegmentIndices ? { patchImplicitGainSegmentIndices } : {}),
          }
        : undefined,
    );
    if (validatedQcPatchFingerprint && activeContinuation) {
      const freshCont = getContinuationForRequest(this.db, context.requestId);
      if (freshCont) {
        recordContinuationQcPatchAttempt(this.db, this.clock(), freshCont, validatedQcPatchFingerprint);
      }
    }
    if (input.action === "patch" && input.sourceVideo) {
      return {
        runId: receipt.run.id,
        state: receipt.run.state,
        standaloneSource: true,
        hasEditableProject: false,
        note: "该视频为独立视频文件（无原始分镜工程与底稿），已保留原文件与来源并在选定时间段替换画面；未宣称找回原始分镜底稿。",
      };
    }
    return { runId: receipt.run.id, state: receipt.run.state };
  }

  private explicitWorkIdOfMessage(
    message: Pick<MessageRow, "target_json" | "feedback_json" | "review_context_json" | "review_confirmation_json"> | undefined,
    fallbackTargetJson: string | null,
    scope: { ownerId: string; conversationId: string },
  ): string | null {
    const parseJson = <T,>(raw: string | null | undefined): T | null => {
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw) as unknown;
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as T : null;
      } catch {
        return null;
      }
    };
    const target = parseJson<Target>(message?.target_json) ?? parseJson<Target>(fallbackTargetJson);
    if (target?.workId) return target.workId;
    if (target?.artifactId) {
      const art = getArtifactRow(this.db, scope.ownerId, target.artifactId);
      if (art && art.conversation_id === scope.conversationId && art.work_id) return art.work_id;
    }
    return parseJson<{ workId?: string | null }>(message?.feedback_json)?.workId
      ?? parseJson<{ workId?: string | null }>(message?.review_context_json)?.workId
      ?? parseJson<{ workId?: string | null }>(message?.review_confirmation_json)?.workId
      ?? null;
  }

  private collectTurnAuth(
    request: RequestRow,
    context: RequestContext,
    includeNewerUnconsumed = true,
  ): TurnAuthorizationState {
    return collectTurnAuthorizationState(this.db, request, context.actionSourceMessageId, {
      includeNewerUnconsumed,
    });
  }

  private collectTurnUserTexts(request: RequestRow, context: RequestContext): string[] {
    return this.collectTurnAuth(request, context, false).consumedTexts;
  }

  private assertGenerationProhibitionsCleared(
    auth: TurnAuthorizationState,
    spec: ToolPrepareProposal["spec"] | import("../../shared/agent/generated/contracts.js").ProductionSpec,
    stage: "pre_quote" | "post_quote",
  ): void {
    if (auth.factsCorrupt) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        "本轮用户指令授权事实损坏或不可验证，已保守取消准备制作提案。请重新发送清晰指令。",
      );
    }
    if (auth.newerTightenReason === "stop_or_cancel") {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        "本轮用户刚刚补充要求停止、取消或暂缓操作，已取消准备制作提案。",
      );
    }
    if (auth.explicitStopOrCancel) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        "本轮用户明确要求停止、取消或暂缓当前操作，已取消准备制作提案。",
      );
    }
    // 1) 单轨排除：仅拦截被明确排除的轨道，绝不扩大拦截其他已授权轨道。
    if (auth.excludedGenerationTracks.length > 0) {
      const trackLabels: Record<GenerationExclusionTrack, string> = {
        video: "视频",
        image: "图片",
        speech: "配音",
        music: "配乐",
      };
      const blockedOp = spec.operations.find(
        op => op.kind !== "render" && auth.excludedGenerationTracks.includes(op.kind),
      );
      if (blockedOp && blockedOp.kind !== "render") {
        throw new AgentToolError(
          "AUTHORIZATION_REQUIRED",
          `本轮用户明确排除生成${trackLabels[blockedOp.kind]}，不能提交包含该轨道的制作提案。`,
        );
      }
    }
    // 2) 全局禁止新生成或仅剪旧片：拦截一切新生成操作（含付费/Flow/新生成音视频）。
    if (auth.forbidNewGeneration) {
      const hasGenerationOp = spec.operations.some(op => op.kind !== "render");
      if (hasGenerationOp) {
        throw new AgentToolError(
          "AUTHORIZATION_REQUIRED",
          "本轮用户明确要求仅剪旧片或禁止追加付费或消耗额外积分重新生成素材，不能提交新的生成制作提案。请优先复用已有原片、作品库/免费素材或本地免费混剪。",
        );
      }
    }
    // 3) 明确禁止追加付费或消耗积分：保留 0 元免费配音提案放行，仅拦截真实费用或积分消耗。
    if (auth.forbidPaid) {
      if (stage === "pre_quote") {
        if (spec.operations.some(op => op.kind !== "render" && op.model?.providerId === "flow-browser")) {
          throw new AgentToolError(
            "AUTHORIZATION_REQUIRED",
            "本轮用户明确禁止追加付费或消耗额外积分，不能提交新的付费或积分制作提案。请优先复用已有原片、作品库/免费素材或本地免费混剪。",
          );
        }
        return;
      }
      const quotedSpec = spec as import("../../shared/agent/generated/contracts.js").ProductionSpec;
      const hasMoneyCharge = quotedSpec.maxSpend.amountMinor > 0
        || quotedSpec.operations.some(op => (op.quotePerAttempt.amountMinor ?? 0) > 0);
      const hasFlowCharge = quotedSpec.operations.some(op =>
        (op.kind !== "render" && op.model.providerId === "flow-browser")
        || ("externalQuote" in op && Boolean(op.externalQuote) && (
          op.externalQuote!.credits === null
          || op.externalQuote!.credits > 0
          || op.externalQuote!.maxCredits === null
          || op.externalQuote!.maxCredits > 0
        ))
        || (op.kind === "video" && (op.parameters.hdMaxCredits ?? 0) > 0),
      );
      if (hasMoneyCharge || hasFlowCharge) {
        throw new AgentToolError(
          "AUTHORIZATION_REQUIRED",
          "本轮用户明确禁止追加付费或消耗额外积分，不能提交新的付费制作提案。请优先复用已有原片、作品库/免费素材或本地免费混剪。",
        );
      }
    }
  }

  private assertRenderWaitCleared(
    request: RequestRow,
    context: RequestContext,
    input: ToolRenderProject,
    probes?: ReadonlyMap<string, RenderFileProbe>,
    boundWorkId: string | null = null,
  ): void {
    const auth = this.collectTurnAuth(request, context, true);
    if (auth.factsCorrupt) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        "本轮用户指令授权事实损坏或不可验证，已保守取消本次本地渲染。请重新发送清晰指令。",
      );
    }
    // 新到未消费补充消息按时序复核，只收紧不放宽（未消费补充绝不用于解锁）。
    if (auth.newerTightenReason === "watch_only") {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        "本轮用户刚刚补充要求只看、仅诊断或先别修改，已取消本次本地渲染。请先汇报审片结论并等待用户明确授权。",
      );
    }
    if (auth.newerTightenReason === "wait_general") {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        "本轮用户明确要求先确认方案或暂不出片，不能立即渲染或生成剪辑草稿。请按用户原参数直接在对话中先报切点、保留区间与音画设定，等待用户确认后再渲染；不要擅自改走 suggest 挑选（仅需代为取舍选段时才用 suggest）。",
      );
    }
    if (auth.newerTightenReason === "wait_subtitle") {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        "本轮用户刚刚补充要求先确认字幕，请先向用户展示最新字幕并等待重新确认后再渲染。",
      );
    }
    if (auth.newerTightenReason === "stop_or_cancel") {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        "本轮用户刚刚补充要求停止、取消或暂缓制作，已取消本次本地渲染。",
      );
    }
    if (auth.explicitStopOrCancel) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        "本轮用户明确要求停止、取消或暂缓当前操作，已取消本次本地渲染。",
      );
    }
    if (auth.newerTightenReason === "raw_clips_only") {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        "本轮用户刚刚补充要求只出原片、不做自动剪辑成片，已取消本次本地渲染。",
      );
    }
    if (auth.rawClipsOnly) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        "本轮用户明确要求只出原片、不做自动剪辑成片，已取消本次本地渲染。请仅准备或交付原片后等待后续剪辑指令。",
      );
    }

    const decision = auth.renderWaitDecision;
    if (decision.kind === "none") return;
    if (decision.kind === "general") {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        "本轮用户明确要求先确认方案或暂不出片，不能立即渲染或生成剪辑草稿。请按用户原参数直接在对话中先报切点、保留区间与音画设定，等待用户确认后再渲染；不要擅自改走 suggest 挑选（仅需代为取舍选段时才用 suggest）。",
      );
    }

    // 本轮发送记录或回合目标显式绑定了作品时，先于任何目标作品字幕查询阻断跨作品渲染，既不触碰异作私有数据也不跳过等待门。
    const mismatchedWork = (boundWorkId !== null && boundWorkId !== input.workId)
      || auth.consumedExplicitWorkIds.some(
        workId => workId !== null && workId !== input.workId,
      );
    if (mismatchedWork) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        "本轮仍在等待字幕确认，暂不能渲染出片：本轮发送记录绑定的作品与本次渲染目标作品不一致，不能跨作品沿用字幕认可。",
      );
    }

    const subtitleCheck = verifyApprovedSubtitlesForRenderWaitUnlock(
      this.db,
      { ownerId: context.actorId, conversationId: context.conversationId },
      input.workId,
      input,
      decision.waitMessageSeq,
      probes,
    );
    if (!decision.renderContinuationAuthorized) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        subtitleCheck.ok
          ? "本轮请告知字幕已认可，等待用户明确要求出片；普通认可不新增渲染授权，请勿重复提交渲染。"
          : `本轮需先确认字幕，请暂停渲染并将当前待审字幕稿展示给用户等待确认，不要重试相同渲染提交（原因：${subtitleCheck.reason}）。`,
      );
    }
    if (!subtitleCheck.ok) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        `本轮仍在等待字幕确认，请暂停渲染并将当前待审字幕稿展示给用户等待确认，不要重试相同渲染提交（原因：${subtitleCheck.reason}）。`,
      );
    }
  }

  private assertTurnNotExplicitlyStopped(
    request: RequestRow,
    context: RequestContext,
    actionLabel: string,
    options?: { allowCorruptFactsWithoutStop?: boolean },
  ): void {
    const auth = this.collectTurnAuth(request, context, true);
    if (auth.newerTightenReason === "stop_or_cancel") {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        `本轮用户刚刚补充要求停止、取消或暂缓制作，已取消${actionLabel}。`,
      );
    }
    if (auth.explicitStopOrCancel) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        `本轮用户明确要求停止、取消或暂缓当前操作，不能执行${actionLabel}。`,
      );
    }
    if (auth.factsCorrupt && !options?.allowCorruptFactsWithoutStop) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        `本轮用户指令授权事实损坏或不可验证，已保守取消${actionLabel}。请重新发送清晰指令。`,
      );
    }
  }

  private assertTurnAllowsLocalEdit(
    request: RequestRow,
    context: RequestContext,
    watchOnlyMessage: string,
    actionLabel: string,
  ): void {
    const auth = this.collectTurnAuth(request, context, true);
    if (auth.factsCorrupt) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        `本轮用户指令授权事实损坏或不可验证，已保守取消${actionLabel}。请重新发送清晰指令。`,
      );
    }
    if (auth.newerTightenReason === "stop_or_cancel") {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        `本轮用户刚刚补充要求停止、取消或暂缓制作，已取消${actionLabel}。`,
      );
    }
    if (auth.explicitStopOrCancel) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        `本轮用户明确要求停止、取消或暂缓当前操作，不能执行${actionLabel}。`,
      );
    }
    if (auth.watchOnly || auth.newerTightenReason === "watch_only") {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", watchOnlyMessage);
    }
    if (auth.newerTightenReason === "raw_clips_only") {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        `本轮用户刚刚补充要求只出原片、不做自动剪辑成片，已取消${actionLabel}。`,
      );
    }
    if (auth.rawClipsOnly) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        `本轮用户明确要求只出原片、不做自动剪辑成片，不能执行${actionLabel}。请仅准备或交付原片后等待后续剪辑指令。`,
      );
    }
  }

  // 仅当本轮因“先不渲染/暂不剪辑”触发 watchOnly、提案为纯 speech 且本轮（含后到未消费用户消息）无只看/禁配音/停止指令时放行提案准备（确认门仍保留）。
  private isBlockedByWatchOnlyForProposal(
    request: RequestRow,
    context: RequestContext,
    spec: ToolPrepareProposal["spec"],
    precomputed?: TurnAuthorizationState,
  ): boolean {
    const auth = precomputed ?? this.collectTurnAuth(request, context, true);
    if (auth.factsCorrupt || auth.explicitStopOrCancel || auth.newerTightenReason === "stop_or_cancel") return true;
    // 本轮全部内容均为引文或他人转述（无主动指令）时，不得借引文内容准备制作提案。
    if (auth.consumedTexts.length > 0 && auth.consumedTexts.every(isPurelyQuotedOrReportedText)) return true;
    if (!auth.watchOnly) return false;
    const isPureSpeechProposal = spec.operations.length > 0 && spec.operations.every(op => op.kind === "speech");
    if (isPureSpeechProposal) {
      return !auth.allowPureSpeechProposal;
    }
    const hasOldVideoOrImageInputSource = spec.inputSources.some(src => {
      if (src.kind !== "artifact_revision") return false;
      const row = this.db.prepare(
        "SELECT kind FROM artifacts WHERE id = ? AND owner_id = ? AND conversation_id = ?",
      ).get(src.artifactId, context.actorId, context.conversationId) as { kind: string } | undefined;
      return !row || row.kind === "video" || row.kind === "image";
    });
    // 仅限新建独立交付项（outputTarget.item.mode=create）且无任何旧视频/图片输入的纯文生视频草稿；
    // 若输出指向已有旧镜修订或携带旧媒体输入，禁止通过此局部例外。
    const isPureTextNewVideoDraftProposal =
      spec.purpose === "draft"
      && spec.outputTarget?.item.mode === "create"
      && !hasOldVideoOrImageInputSource
      && spec.operations.length > 0
      && spec.operations.every(op =>
        op.kind === "video"
        && videoImageSlots(op.parameters).length === 0
        && !hasFlowSourceVideo(op.parameters)
        && op.inputs.length === 1
        && op.inputs[0]!.kind === "text",
      );
    if (isPureTextNewVideoDraftProposal) {
      return !allowsPureTextNewVideoProposalDespitePreservedShotNoRedo(auth.consumedTexts, auth.newerUnconsumedTexts);
    }
    return true;
  }

  private assertEditTargetVersionMatches(
    request: RequestRow,
    context: RequestContext,
    input: Extract<ToolEditVideo, { action: "patch" | "recut" }>,
  ): void {
    const targetRevisionId = input.action === "patch"
      ? (input.sourceVideo?.revisionId ?? input.baseRevisionId)
      : input.baseRevisionId;
    if (!targetRevisionId) return;
    const row = this.db.prepare(`
      SELECT r.revision_number, a.work_id
      FROM artifact_revisions r
      JOIN artifacts a ON a.id = r.artifact_id
      WHERE r.id = ? AND a.owner_id = ? AND a.conversation_id = ?
    `).get(targetRevisionId, context.actorId, context.conversationId) as { revision_number: number; work_id: string | null } | undefined;
    if (!row) return;
    const turnTexts = this.collectTurnUserTexts(request, context);
    const versionEvidence = loadConversationVersionEvidenceIfNeeded(
      this.db,
      { ownerId: context.actorId, conversationId: context.conversationId, workId: row.work_id },
      turnTexts,
    );
    const mentionedVersions = [
      ...new Set(turnTexts.flatMap(text => extractExplicitVersionNumbers(text, versionEvidence))),
    ];
    if (mentionedVersions.length === 0) return;
    if (!mentionedVersions.includes(row.revision_number)) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `本轮用户明确指定版本 v${mentionedVersions.join("/v")}，当前修改目标为 v${row.revision_number}，请先核对准确版本。`,
      );
    }
  }

  // 建议分析和渲染都按实际输入追溯生成请求（含跨会话 library_import 引入的历史 Flow 原片），重开会话后仍只认本轮已冻结授权事实。
  private requireFlowEditAuthorization(
    request: RequestRow,
    revisionIds: string[],
    blobIds: string[] = [],
    activeContinuation?: ContinuationRow | null,
    context?: RequestContext,
  ) {
    const sources = this.db.prepare(`SELECT DISTINCT r.* FROM production_runs r
      JOIN production_operations o ON o.run_id = r.id
      WHERE r.owner_id=? AND r.conversation_id=? AND r.proposal_id IS NOT NULL AND o.output_blob_id IS NOT NULL
        AND (o.output_revision_id IN (SELECT value FROM json_each(?)) OR o.output_blob_id IN (SELECT value FROM json_each(?)))
        AND json_extract(o.spec_json,'$.kind')='video' AND json_extract(o.spec_json,'$.model.providerId')='flow-browser'`)
      .all(request.owner_id, request.conversation_id, JSON.stringify(revisionIds), JSON.stringify(blobIds)) as RunRow[];
    const originals = sources.flatMap(run => {
      const plan = flowOriginalPlan(specFor(this.db, run));
      return plan ? [{ run, plan }] : [];
    });

    // 解析所有引用修订对应的真实 blobId，调用 isBlobFromFlowRawRun 守住跨会话 library_import / 未入选尝试的 Flow 原片权限边界。
    const resolvedBlobIds = new Set<string>(blobIds);
    const revToBlob = new Map<string, string>();
    if (revisionIds.length > 0) {
      const revRows = this.db.prepare(`
        SELECT r.id AS revision_id, json_extract(r.content_json, '$.blobId') AS blob_id
        FROM artifact_revisions r
        JOIN artifacts a ON a.id = r.artifact_id
        WHERE a.owner_id = ? AND a.conversation_id = ?
          AND r.id IN (SELECT value FROM json_each(?))
          AND json_extract(r.content_json, '$.format') = 'media'
          AND json_extract(r.content_json, '$.blobId') IS NOT NULL
      `).all(request.owner_id, request.conversation_id, JSON.stringify(revisionIds)) as Array<{ revision_id: string; blob_id: string }>;
      for (const row of revRows) {
        resolvedBlobIds.add(row.blob_id);
        revToBlob.set(row.revision_id, row.blob_id);
      }
    }
    const allSameConvFlowRunIds = new Set(sources.map(run => run.id));
    const crossFlowBlobs: string[] = [];
    for (const blobId of resolvedBlobIds) {
      const check = isBlobFromFlowRawRun(this.db, request.owner_id, blobId);
      if (!check.fromFlow) continue;
      if (check.sourceRunIds.length > 0 && check.sourceRunIds.every(runId => allSameConvFlowRunIds.has(runId))) continue;
      crossFlowBlobs.push(blobId);
    }

    const continuationAuthorizedForCrossFlow = (): boolean => {
      if (crossFlowBlobs.length === 0) return true;
      if (!activeContinuation || activeContinuation.state !== "running") return false;
      const delegation = JSON.parse(activeContinuation.delegation_json) as ContinuationDelegationPayload;
      const frozenRevs = new Set(delegation.allowedRevisionIds ?? []);
      const frozenBlobs = new Set(delegation.allowedBlobIds ?? []);
      return crossFlowBlobs.every(blobId => {
        if (frozenBlobs.has(blobId)) return true;
        for (const [revId, mappedBlob] of revToBlob) {
          if (mappedBlob === blobId && frozenRevs.has(revId)) return true;
        }
        return false;
      });
    };

    if (originals.length > 0 && isFlowRunAuthorizedByContinuation(this.db, request, originals.map(item => item.run)) && continuationAuthorizedForCrossFlow()) {
      return originals;
    }
    // 混合来源接续：当触发 run 为配音/其他渠道，而本委托已冻结同作品获认可的 Flow 原片（含冻结的跨会话 library_import Flow 原片）时，
    // 核实所引用的全部 Flow 原片均归属绑定作品且落入冻结白名单后允许本地混剪，绝不越作品或放开未冻结草稿。
    if ((originals.length > 0 || crossFlowBlobs.length > 0) && activeContinuation && activeContinuation.state === "running") {
      const delegation = JSON.parse(activeContinuation.delegation_json) as ContinuationDelegationPayload;
      const frozenRevs = new Set(delegation.allowedRevisionIds ?? []);
      const frozenBlobs = new Set(delegation.allowedBlobIds ?? []);
      const allSameConvAuthorized = originals.every(({ run }) => {
        if (run.work_id !== activeContinuation.work_id) return false;
        if (run.id === activeContinuation.run_id) return true;
        const matchedOps = this.db.prepare(`
          SELECT output_revision_id, output_blob_id
          FROM production_operations
          WHERE run_id = ?
            AND (output_revision_id IN (SELECT value FROM json_each(?)) OR output_blob_id IN (SELECT value FROM json_each(?)))
        `).all(run.id, JSON.stringify(revisionIds), JSON.stringify(blobIds)) as Array<{
          output_revision_id: string | null;
          output_blob_id: string | null;
        }>;
        return matchedOps.length > 0 && matchedOps.every(op =>
          (op.output_revision_id !== null && frozenRevs.has(op.output_revision_id))
          || (op.output_blob_id !== null && frozenBlobs.has(op.output_blob_id)),
        );
      });
      if (allSameConvAuthorized && continuationAuthorizedForCrossFlow()) return originals;
    }
    const sameTurn = originals.some(({ plan }) => plan.requestId === request.id);
    if (sameTurn) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "请先交付本次生成的 Flow 原片，等用户另发消息明确要求剪辑或合并。");
    }
    if (originals.length > 0 || crossFlowBlobs.length > 0) {
      const auth = collectTurnAuthorizationState(this.db, request, context?.actionSourceMessageId ?? request.message_id, {
        includeNewerUnconsumed: true,
      });
      if (auth.factsCorrupt) {
        throw new AgentToolError("AUTHORIZATION_REQUIRED", "本轮用户指令授权事实损坏或不可验证，已保守拒绝剪辑或合并 Flow 原片。");
      }
      if (!auth.explicitFlowEdit) {
        throw new AgentToolError("AUTHORIZATION_REQUIRED", "当前已有 Flow 原片，但本轮尚未获得剪辑或合并授权；请等用户另发消息明确说明剪辑、合并或局部修改要求后再执行。");
      }
    }
    return originals;
  }

  /**
   * renderProject 异步准备段：完成受理前门禁、probeRenderInputs、选镜核验与混剪优化，
   * 不持有 SQLite 事务、不写入数据库，供 renderProject 与 executeOrderedCutPlan 共用。
   */
  private async prepareLocalRender(
    context: RequestContext,
    input: ToolRenderProject,
    parent?: string,
    signal?: AbortSignal,
    options?: {
      patchOnlyReplacedSegments?: boolean;
      patchReplacedSegmentIndices?: ReadonlySet<number>;
      patchImplicitGainSegmentIndices?: ReadonlySet<number>;
      deferNewWorkExistenceForWorkId?: string;
    },
  ) {
    const request = this.requireRunningRequest(context);
    if (request.delivery_closed) throw new AgentToolError("DELIVERY_CLOSED", "本请求已完成正式交付，不能再受理本地渲染。");
    if (!this.production || !this.blobs) throw new AgentToolError("CAPABILITY_UNAVAILABLE", "免费本地渲染通道未装配。");
    const opRefs = input.operations.flatMap(op => op.inputs);
    const opRevisionIds = opRefs.flatMap(ref => ref.kind === "artifact_revision" ? [ref.revisionId] : []);
    const opBlobIds = opRefs.flatMap(ref => ref.kind === "blob" ? [ref.blobId] : []);
    const buildContinuationCheck = (proj: ToolRenderProject) => {
      const projOpRefs = proj.operations.flatMap(op => op.inputs);
      const projAllRefs = [...proj.inputSources, ...projOpRefs];
      const projSubtitleRevisionIds = proj.operations.flatMap(op => {
        const subtitles = op.parameters.assembly === "mixed_concat" ? op.parameters.subtitles : undefined;
        if (!subtitles) return [];
        return [subtitles.track.revisionId, ...(subtitles.otherTracks?.map(track => track.revisionId) ?? [])];
      });
      const projMusicCandidateIds = proj.operations.flatMap(op => {
        const candidateId = op.parameters.assembly === "mixed_concat" ? op.parameters.music?.candidateId : undefined;
        return candidateId ? [candidateId] : [];
      });
      return {
        workId: proj.workId,
        isLocalRenderAdmission: true,
        renderPurpose: proj.purpose,
        hasReviewInputs: proj.reviewInputs.length > 0,
        hasCodeProject: proj.operations.some(op => op.parameters.assembly === "code_project"),
        overwritesExistingDraft: proj.operations.some(op => op.target.item.mode === "existing" || op.baseRevisionId !== undefined),
        hasParentRun: parent !== undefined,
        inputRevisionIds: [...new Set([
          ...projAllRefs.flatMap(ref => ref.kind === "artifact_revision" ? [ref.revisionId] : []),
          ...projSubtitleRevisionIds,
        ])],
        inputBlobIds: [...new Set(projAllRefs.flatMap(ref => ref.kind === "blob" ? [ref.blobId] : []))],
        musicCandidateIds: projMusicCandidateIds,
      } as const;
    };
    const continuationCheck = buildContinuationCheck(input);
    const activeContinuation = assertContinuationToolAllowed(this.db, context.requestId, "render_project", continuationCheck);
    const originals = this.requireFlowEditAuthorization(request, opRevisionIds, opBlobIds, activeContinuation, context);
    const renderContinueRefs = {
      revisions: [
        ...opRefs.flatMap(ref => ref.kind === "artifact_revision" ? [{ artifactId: ref.artifactId, revisionId: ref.revisionId }] : []),
        ...input.operations.flatMap(op => {
          const subs = op.parameters.assembly === "mixed_concat" || op.parameters.assembly === "timed_narrated_concat" ? op.parameters.subtitles : undefined;
          return subs ? [subs.track, ...(subs.otherTracks ?? [])] : [];
        }),
      ],
      sources: input.inputSources,
      reviewInputs: input.reviewInputs,
    };
    if (!activeContinuation) {
      this.assertLocalRenderTurnGates(request, context, input, renderContinueRefs);
    }
    // 权限优先：在探针与时间线预检之前先核实作品归属与跨会话/跨作品引用，并一次性缓存已验证媒体引用（不吞损坏 JSON）。
    const deferNewWorkId =
      options?.deferNewWorkExistenceForWorkId !== undefined
      && options.deferNewWorkExistenceForWorkId === input.workId
        ? options.deferNewWorkExistenceForWorkId
        : null;
    const scopeCheckOptions = deferNewWorkId ? { deferNewWorkExistenceForWorkId: deferNewWorkId } : undefined;
    const verifiedMediaIndex = verifyRenderScopeAndMediaRefs(
      this.db,
      { ownerId: context.actorId, conversationId: context.conversationId },
      input,
      scopeCheckOptions,
    );
    const probes = await probeRenderInputs(this.db, this.blobs, { ownerId: context.actorId, conversationId: context.conversationId }, input);
    const batch = originals.length === 1 && !parent ? originals[0] : undefined;
    const renderInstCtx = this.resolveRenderInstructionContext(request, context, activeContinuation);
    const alignText = this.resolveFlowOriginalAlignText(renderInstCtx, activeContinuation);
    const flowAligned = batch && alignText !== null
      ? alignFlowOriginals(input, alignText, batch.plan, operationsFor(this.db, batch.run.id), probes)
      : input;
    const refineUserText = renderInstCtx.userTexts.length ? renderInstCtx.userTexts.join("\n") : undefined;
    const activeMediaIndex = flowAligned === input
      ? verifiedMediaIndex
      : verifyRenderScopeAndMediaRefs(
          this.db,
          { ownerId: context.actorId, conversationId: context.conversationId },
          flowAligned,
          scopeCheckOptions,
        );
    // 首次渲染、有授权续剪与 patch/QC 新替段统一走同一换音决策；纯 recut 冻结旧段不重新猜。
    const prechecked = !parent || options?.patchOnlyReplacedSegments
      ? resolveRenderNarrationOriginalGain(
          this.db,
          flowAligned,
          probes,
          activeMediaIndex,
          {
            ownerId: context.actorId,
            conversationId: context.conversationId,
            requestId: context.requestId,
            audioDecision: renderInstCtx.audioDecision,
            ...(options?.patchOnlyReplacedSegments
              ? { patchTargetSegmentIndices: options.patchImplicitGainSegmentIndices ?? new Set<number>() }
              : {}),
          },
        )
      : flowAligned;
    let allowedContinuationSubRevs: Set<string> | undefined;
    if (activeContinuation) {
      const delegation = JSON.parse(activeContinuation.delegation_json) as ContinuationDelegationPayload;
      allowedContinuationSubRevs = new Set(delegation.allowedRevisionIds ?? []);
    }
    // 带 patchReplacedSegmentIndices 的独立局改走与 parent 一致的快路径，直接使用 prechecked，避免 refine 合并改写段序导致已替换段索引错位。
    const project =
      !parent && options?.patchReplacedSegmentIndices
        ? prechecked
        : await refineMixedConcatForRender(
            this.db,
            this.blobs,
            { ownerId: context.actorId, conversationId: context.conversationId },
            prechecked,
            probes,
            {
              ...(refineUserText !== undefined ? { requestText: refineUserText } : {}),
              cutConstraints: renderInstCtx.cutConstraints,
              ...(parent ? { parent } : {}),
              mediaIndex: activeMediaIndex,
              alreadyPlannedKeys: this.plannedMixedCutKeys,
              ...(allowedContinuationSubRevs ? { allowedSubtitleRevisionIds: allowedContinuationSubRevs } : {}),
              ...(signal ? { signal } : {}),
            },
          );
    // 选镜核验统一在 refine 之后对最终交付 project 无条件执行，避免误拦会被吸收/改写的毛坯段，同时不放宽真实入片窗内实发帧及淘汰/锁点校验。
    verifyShotSelectionBeforeRender(this.db, this.blobs, context, project, {
      ...(refineUserText !== undefined ? { userText: refineUserText } : {}),
      cutConstraints: renderInstCtx.cutConstraints,
      ...(parent ? { parent } : {}),
      ...(activeContinuation ? { activeContinuation } : {}),
      ...this.resolveSelectionScope(context, Boolean(activeContinuation), project.workId),
      ...(options?.patchOnlyReplacedSegments ? { patchOnlyReplacedSegments: true } : {}),
      ...(options?.patchReplacedSegmentIndices ? { patchReplacedSegmentIndices: options.patchReplacedSegmentIndices } : {}),
    });
    // 整片委托同步字幕防漏预检（仅在 refine 后最终交付只做 dataCards 却无字幕轨时按事实给 Pi 一次精准指引，复用单次聚合事实）。
    if (!parent) {
      assertDelegatedSubtitleNotOmittedForDataCards(
        this.db,
        project,
        probes,
        activeMediaIndex,
        {
          ownerId: context.actorId,
          conversationId: context.conversationId,
          delegatedFullFilm: renderInstCtx.delegatedFullFilm,
          requiresSubtitles: renderInstCtx.requiresSubtitles,
          userTexts: renderInstCtx.userTexts,
          ...(allowedContinuationSubRevs ? { allowedSubtitleRevisionIds: allowedContinuationSubRevs } : {}),
        },
      );
    }
    return { project, probes, activeContinuation, renderContinueRefs, buildContinuationCheck, deferredNewWorkId: deferNewWorkId };
  }

  /**
   * renderProject 同步终检与受理写库段（必须在调用方的 SQLite 事务内执行，不含任何 await）。
   */
  private admitPreparedLocalRenderInTransaction(
    context: RequestContext,
    prepared: Awaited<ReturnType<BusinessTools["prepareLocalRender"]>>,
    parent?: string,
    beforeAdmit?: () => void,
  ): LocalCreationReceipt {
    if (!this.production) throw new AgentToolError("CAPABILITY_UNAVAILABLE", "免费本地渲染通道未装配。");
    const { project, probes, activeContinuation, renderContinueRefs, buildContinuationCheck, deferredNewWorkId } = prepared;
    const current = this.requireRunningRequest(context);
    if (current.delivery_closed) throw new AgentToolError("DELIVERY_CLOSED", "本请求已完成正式交付，不能再受理本地渲染。");
    if (deferredNewWorkId !== null) {
      if (project.workId !== deferredNewWorkId) {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", "延后建库的目标作品标识与渲染工程不一致。");
      }
      requireWork(this.db, context.actorId, context.conversationId, project.workId);
    }
    if (activeContinuation) {
      // 最终优化后的 project 须再次核验精确允许清单与冻结边界，杜绝任何未冻结修订/字幕越权混入。
      assertContinuationToolAllowed(this.db, context.requestId, "render_project", buildContinuationCheck(project));
    } else {
      // 探测期间可能发生字幕改版、新增待审字幕、绑定的继续来源变化或新补充指令，落单前按与准备期一致的顺序再核实一次防止竞态绕过。
      this.assertLocalRenderTurnGates(current, context, project, renderContinueRefs, probes);
    }
    if (!parent) {
      // 落库前最终复核显式源入出点（覆盖 plannedMixedCutKeys 去重命中、探测期间新到未消费插话收窄及两步叠层真正源步校验）。
      const admitInstCtx = this.resolveRenderInstructionContext(current, context, activeContinuation);
      for (const op of project.operations) {
        validateExplicitCutConstraintsForRenderOp(admitInstCtx.cutConstraints, op, project.operations);
      }
    }
    beforeAdmit?.();
    const receipt = this.production.admitLocalRenderInTransaction(
      context.actorId,
      context.conversationId,
      { requestId: context.requestId, messageId: context.actionSourceMessageId },
      project,
      probes,
      parent,
    );
    if (activeContinuation) {
      recordContinuationDeliveryRun(this.db, this.clock(), activeContinuation.id, receipt.run.id);
    }
    return receipt;
  }

  async renderProject(
    context: RequestContext,
    input: ToolRenderProject,
    parent?: string,
    beforeAdmit?: () => void,
    signal?: AbortSignal,
    options?: { patchOnlyReplacedSegments?: boolean; patchReplacedSegmentIndices?: ReadonlySet<number>; patchImplicitGainSegmentIndices?: ReadonlySet<number> },
  ): Promise<LocalCreationReceipt> {
    const prepared = await this.prepareLocalRender(context, input, parent, signal, options);
    const receipt = this.db.transaction(() =>
      this.admitPreparedLocalRenderInTransaction(context, prepared, parent, beforeAdmit),
    ).immediate();
    this.production!.notifyLocalRenderCommitted(context.conversationId);
    return receipt;
  }

  canUseMixedCutPlanner(): boolean {
    return Boolean(this.blobs && this.production);
  }

  canUseShotSelection(): boolean {
    return Boolean(this.blobs && this.production);
  }

  private getTurnDeliveredFrames(context: RequestContext): Set<string> {
    const key = this.requestCandidateScopeKey(context);
    let set = this.turnDeliveredFrames.get(key);
    if (!set) {
      if (this.turnDeliveredFrames.size >= 64) {
        const oldest = this.turnDeliveredFrames.keys().next().value;
        if (oldest !== undefined) this.turnDeliveredFrames.delete(oldest);
      }
      set = new Set<string>();
      this.turnDeliveredFrames.set(key, set);
    }
    return set;
  }

  async inspectShotCandidates(
    context: RequestContext,
    input: InspectShotCandidatesInput,
    signal?: AbortSignal,
    sessionContext?: { sessionId?: string | null; liveContextVisualKeys?: ReadonlySet<string> },
  ): Promise<{
    result: ShotSelectionInspectionResult;
    blocks: ShotToolContentBlock[];
    privateEditMedia: boolean;
    emittedVisualEvidence: ToolVisualEvidenceTag[];
    forceRefreshApplied: boolean;
  }> {
    const request = this.requireRunningRequest(context);
    if (request.delivery_closed) {
      throw new AgentToolError("DELIVERY_CLOSED", "本请求已完成正式交付，不能继续执行选镜核验。");
    }
    const activeContinuation = assertContinuationToolAllowed(this.db, context.requestId, "inspect_shot_candidates", {
      workId: input.workId,
    });
    if (!this.blobs) {
      throw new AgentToolError("CAPABILITY_UNAVAILABLE", "选镜核验所需的本地媒体存储未装配。");
    }
    if (!activeContinuation) {
      this.assertPlanWorkTargetScope(context, input.workId);
      const refs = [...(input.candidates ?? []), ...(input.referenceInputs ?? [])];
      const revisions = refs.flatMap(ref =>
        ref.kind === "artifact_revision" ? [{ artifactId: ref.artifactId, revisionId: ref.revisionId }] : [],
      );
      this.assertBoundContinueSourceActive(request, context, revisions.length ? { revisions } : undefined);
    }
    const renderInstCtx = this.resolveRenderInstructionContext(request, context, activeContinuation);
    const userText = renderInstCtx.userTexts.join("\n");
    const flowAuthorizedIds = new Set<string>();
    const explicitFlowAllowed = Boolean(activeContinuation)
      || (userText ? hasExplicitFlowEditInstruction(userText) : false);
    if (explicitFlowAllowed) {
      for (const ref of input.candidates ?? []) {
        if (ref.kind === "artifact_revision") flowAuthorizedIds.add(ref.revisionId);
        else if (ref.kind === "blob") flowAuthorizedIds.add(ref.blobId);
      }
    }
    return runInspectShotCandidates(
      this.db,
      this.blobs,
      this.clock(),
      context,
      input,
      {
        userText,
        cutConstraints: renderInstCtx.cutConstraints,
        ...(activeContinuation ? { activeContinuation } : {}),
        ...this.resolveSelectionScope(context, Boolean(activeContinuation), input.workId),
        flowAuthorizedIds,
        transcribe: this.transcribe,
        deliveredFrameKeys: this.getTurnDeliveredFrames(context),
        ...(sessionContext?.sessionId !== undefined ? { sessionId: sessionContext.sessionId } : {}),
        ...(sessionContext?.liveContextVisualKeys ? { liveContextVisualKeys: sessionContext.liveContextVisualKeys } : {}),
        ...(signal ? { signal } : {}),
      },
    );
  }

  private resolveSelectionScope(
    context: RequestContext,
    inContinuation: boolean,
    workId: string,
  ) {
    const msg = getMessageRow(this.db, context.actorId, context.actionSourceMessageId);
    let boundTargetArtifactId: string | null = context.target?.artifactId ?? null;
    if (!boundTargetArtifactId && msg?.target_json) {
      try {
        const parsed = JSON.parse(msg.target_json) as { artifactId?: unknown };
        if (parsed && typeof parsed === "object" && typeof parsed.artifactId === "string") {
          boundTargetArtifactId = parsed.artifactId;
        }
      } catch {
        // 已由 assertPlanWorkTargetScope 在非续剪分支完成 fail-closed 校验。
      }
    }
    const attachedPickerRevisionIds = new Set<string>();
    let attachedPickerMessageText: string | undefined;
    if (!inContinuation && msg?.library_selections_json && msg.references_json) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(msg.references_json);
      } catch {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前消息的引用记录损坏，无法核实选材访问范围，已拒绝核验。");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前消息的引用记录格式无效，无法核实选材访问范围，已拒绝核验。");
      }
      const artifacts = (parsed as { artifacts?: unknown }).artifacts;
      if (artifacts !== undefined && !Array.isArray(artifacts)) {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前消息的引用记录格式无效，无法核实选材访问范围，已拒绝核验。");
      }
      if (msg.conversation_id === context.conversationId && msg.role === "user") {
        for (const ref of (artifacts ?? []) as Array<{ artifactId?: unknown; revisionId?: unknown }>) {
          if (typeof ref?.artifactId !== "string" || typeof ref?.revisionId !== "string") continue;
          // 仅认本条受理消息精确附带且归属当前账号/会话（work_id 为空或当前作品）的真实 library_import 修订。
          const verified = this.db.prepare(`
            SELECT 1
            FROM artifact_revisions r
            JOIN artifacts a ON a.id = r.artifact_id
            WHERE r.id = ? AND r.artifact_id = ? AND r.origin_kind = 'library_import'
              AND a.owner_id = ? AND a.conversation_id = ?
              AND (a.work_id IS NULL OR a.work_id = ?)
            LIMIT 1
          `).get(ref.revisionId, ref.artifactId, context.actorId, context.conversationId, workId);
          if (verified) attachedPickerRevisionIds.add(ref.revisionId);
        }
        if (attachedPickerRevisionIds.size > 0) {
          attachedPickerMessageText = msg.text;
        }
      }
    }
    return {
      boundTargetArtifactId,
      candidateAuth: (artifactId: string, revisionId: string) =>
        this.resolveTurnCandidateReviewAuth(context, artifactId, revisionId),
      attachedPickerRevisionIds,
      ...(attachedPickerMessageText !== undefined ? { attachedPickerMessageText } : {}),
    };
  }

  /** 读取当前受理消息原文用于识别用户显式重看意图（只读不改授权）。 */
  readActionSourceMessageText(context: RequestContext): string {
    const msg = getMessageRow(this.db, context.actorId, context.actionSourceMessageId);
    return msg && msg.conversation_id === context.conversationId && msg.role === "user" ? msg.text : "";
  }

  /** 将 read_artifact 真实返回（或经当前 Pi 上下文核实复用的）视频关键帧或参考图登记为版本化取帧收据，供选镜与渲染前校验复用。 */
  recordReadArtifactVisualReceipt(
    context: RequestContext,
    revision: ArtifactRevision,
    blocks: readonly ToolContentBlock[],
    rangePlan?: { ranges: TimeRangeMs[]; allowComparisonContext: boolean },
    reusedFrames?: readonly SampledKeyframeReceiptEntry[],
  ): string | null {
    if (!this.blobs || revision.content.format !== "media") return null;
    const isVideo = revision.content.mimeType.startsWith("video/");
    const isImage = revision.content.mimeType.startsWith("image/");
    if (!isVideo && !isImage) return null;

    const artRow = this.db.prepare(
      "SELECT work_id FROM artifacts WHERE id = ? AND owner_id = ? AND conversation_id = ?",
    ).get(revision.artifactId, context.actorId, context.conversationId) as { work_id: string | null } | undefined;
    const scope = { ownerId: context.actorId, conversationId: context.conversationId };
    const msg = getMessageRow(this.db, context.actorId, context.actionSourceMessageId);
    const req = getRequestRow(this.db, context.actorId, context.requestId);
    let workId = artRow?.work_id
      ?? context.target?.workId
      ?? (context as { activatedWorkId?: string }).activatedWorkId
      ?? this.explicitWorkIdOfMessage(msg, req?.target_json ?? null, scope)
      ?? null;
    if (!workId) {
      // 同会话仅存在唯一作品时，将跨会话 library_import / 孤立上传产物的真实 read_artifact 收据归集到该唯一作品（多作品绝不猜）。
      const works = this.db.prepare(
        "SELECT id FROM works WHERE owner_id = ? AND conversation_id = ? ORDER BY rowid DESC LIMIT 2",
      ).all(context.actorId, context.conversationId) as Array<{ id: string }>;
      if (works.length === 1) workId = works[0]!.id;
    }
    if (!workId) return null;

    const blob = this.blobs.get(context.actorId, revision.content.blobId);
    const sampled: SampledKeyframeReceiptEntry[] = [];
    let pendingTimeMs = 0;
    for (const block of blocks) {
      if (block.type === "text") {
        const match = /^t=(\d+)ms/.exec(block.text);
        if (match) pendingTimeMs = Number(match[1]!);
      } else if (block.type === "image") {
        const raw = Buffer.from(block.data, "base64");
        sampled.push({
          timeMs: isImage ? 0 : pendingTimeMs,
          role: isImage ? "reference" : "read_artifact",
          reason: isImage ? "read_artifact 看图" : "read_artifact 取帧",
          frameDigest: createHash("sha256").update(raw).digest("hex").slice(0, 16),
          width: 0,
          height: 0,
          bytes: raw.length,
        });
      }
    }
    if (reusedFrames?.length) {
      for (const reused of reusedFrames) {
        if (!sampled.some(item => item.timeMs === reused.timeMs)) {
          sampled.push(reused);
        }
      }
      sampled.sort((a, b) => a.timeMs - b.timeMs);
    }
    if (sampled.length === 0) return null;
    const receipt = recordVisualReadReceipt(this.db, this.blobs, this.clock(), context, {
      workId,
      artifactId: revision.artifactId,
      revisionId: revision.revisionId,
      revisionNumber: revision.revisionNumber,
      blobId: blob.id,
      blobDigest: blob.digest,
      mediaKind: isImage ? "image" : "video",
      sampledFrames: sampled,
      authorizedRangesMs: rangePlan?.ranges ?? null,
      durationMs: revision.content.durationMs ?? null,
    });
    return receipt.receiptId;
  }

  async inspectDeliveryQcArtifactMedia(
    context: RequestContext,
    input: ToolReadArtifact,
    signal?: AbortSignal,
  ): Promise<AuthorizedQcFrameResult | null> {
    if (!this.blobs) return null;
    return inspectAuthorizedQcArtifactAndRecord({
      db: this.db,
      blobs: this.blobs,
      clock: this.clock,
      requestId: context.requestId,
      artifactId: input.artifactId,
      revisionId: input.revisionId,
      ...(input.frameTimesMs ? { frameTimesMs: input.frameTimesMs } : {}),
      ...(signal ? { signal } : {}),
    });
  }

  async presentDeliveryQcCandidateMedia(
    context: RequestContext,
    input: ToolReadArtifact,
    signal?: AbortSignal,
    dedup?: { sessionId?: string | null; liveContextVisualKeys?: ReadonlySet<string>; forceVisualRefresh?: boolean },
  ): Promise<{
    artifactId: string;
    revisionId: string;
    blocks: ToolContentBlock[];
    receiptId: string;
    emittedVisualEvidence: ToolVisualEvidenceTag[];
    forceRefreshApplied: boolean;
  } | null> {
    if (!this.blobs) return null;
    const candidate = resolveAuthorizedQcCandidateVideo({
      db: this.db,
      requestId: context.requestId,
      artifactId: input.artifactId,
      revisionId: input.revisionId,
      ...(input.frameTimesMs ? { frameTimesMs: input.frameTimesMs } : {}),
    });
    if (!candidate) return null;
    if (
      candidate.continuation.owner_id !== context.actorId
      || candidate.continuation.conversation_id !== context.conversationId
    ) {
      return null;
    }
    const visualAuth = resolveContinuationVisualAuth(this.db, context, candidate.continuation);
    if (!visualAuth.visualAuthorized || visualAuth.restricted || visualAuth.ambiguousTime) {
      return null;
    }
    const presented = await presentLowResContinuationMedia(
      this.db,
      this.blobs,
      this.clock(),
      context,
      candidate.continuation,
      candidate.revision,
      candidate.frameTimesMs,
      signal,
      dedup,
    );
    if (!presented) return null;
    return {
      artifactId: candidate.revision.artifactId,
      revisionId: candidate.revision.revisionId,
      blocks: presented.blocks,
      receiptId: presented.receipt.receiptId,
      emittedVisualEvidence: presented.emittedVisualEvidence,
      forceRefreshApplied: presented.forceRefreshApplied,
    };
  }

  async presentContinuationArtifactMedia(
    context: RequestContext,
    revision: ArtifactRevision,
    frameTimesMs: readonly number[] | undefined,
    signal?: AbortSignal,
    dedup?: { sessionId?: string | null; liveContextVisualKeys?: ReadonlySet<string>; forceVisualRefresh?: boolean },
  ): Promise<{
    blocks: ToolContentBlock[];
    receiptId: string;
    emittedVisualEvidence: ToolVisualEvidenceTag[];
    forceRefreshApplied: boolean;
  } | null> {
    if (!this.blobs || revision.content.format !== "media") return null;
    const cont = assertContinuationToolAllowed(this.db, context.requestId, "read_artifact", {
      artifactId: revision.artifactId,
      revisionId: revision.revisionId,
    });
    if (!cont || isDeliveryQcContinuation(cont)) return null;
    const presented = await presentLowResContinuationMedia(
      this.db,
      this.blobs,
      this.clock(),
      context,
      cont,
      {
        artifactId: revision.artifactId,
        revisionId: revision.revisionId,
        revisionNumber: revision.revisionNumber,
        content: revision.content,
      },
      frameTimesMs,
      signal,
      dedup,
    );
    if (!presented) return null;
    return {
      blocks: presented.blocks,
      receiptId: presented.receipt.receiptId,
      emittedVisualEvidence: presented.emittedVisualEvidence,
      forceRefreshApplied: presented.forceRefreshApplied,
    };
  }

  /**
   * 仅针对 edit_video(patch) 精准识别本次替换产生且未显式指定增益的新替段索引（冻结旧段绝不纳入）：
   * - 显式传入整片 originalGain 或无 preserveOriginalAudio=false 的替换项时返回空集合；
   * - 仅纳入 preserveOriginalAudio=false 且省略 replacementGain、且未被 segmentGains 覆盖的新替段。
   */
  private collectPatchImplicitGainSegmentIndices(
    input: Extract<ToolEditVideo, { action: "patch" }>,
    intent: ToolRenderProject,
  ): ReadonlySet<number> {
    const out = new Set<number>();
    if (input.originalGain !== undefined || !input.pictureReplacements?.length) return out;
    const implicitReps = input.pictureReplacements.filter(
      rep => rep.preserveOriginalAudio === false && rep.replacementGain === undefined,
    );
    if (implicitReps.length === 0) return out;

    const op = intent.operations[0];
    if (!op || op.parameters.assembly !== "mixed_concat") return out;

    let origBounds: Array<{ startMs: number; endMs: number; segmentId: string }> | null = null;
    const loadOrigBounds = () => {
      if (origBounds !== null) return origBounds;
      origBounds = [];
      if (!input.runId) return origBounds;
      const ops = operationsFor(this.db, input.runId);
      const renderOp = ops.find(o => {
        const spec = JSON.parse(o.spec_json) as OperationSpec;
        return spec.kind === "render" && spec.parameters.assembly === "mixed_concat";
      });
      if (!renderOp) return origBounds;
      const spec = JSON.parse(renderOp.spec_json) as Extract<OperationSpec, { kind: "render" }>;
      if (spec.parameters.assembly !== "mixed_concat") return origBounds;
      let cursor = 0;
      for (let i = 0; i < spec.parameters.segments.length; i++) {
        const dur = spec.parameters.segments[i]!.durationMs;
        origBounds.push({ startMs: cursor, endMs: cursor + dur, segmentId: spec.parameters.segmentIds[i] ?? "" });
        cursor += dur;
      }
      return origBounds;
    };

    const resolveRange = (item: {
      startMs?: number | undefined;
      endMs?: number | undefined;
      shotIndex?: number | undefined;
      segmentId?: string | undefined;
    }) => {
      if (item.startMs !== undefined && item.endMs !== undefined) {
        return { startMs: item.startMs, endMs: item.endMs };
      }
      const bounds = loadOrigBounds();
      if (item.shotIndex !== undefined) {
        const b = bounds[item.shotIndex - 1];
        return b ? { startMs: b.startMs, endMs: b.endMs } : null;
      }
      if (item.segmentId !== undefined) {
        const b = bounds.find(entry => entry.segmentId === item.segmentId);
        return b ? { startMs: b.startMs, endMs: b.endMs } : null;
      }
      return null;
    };

    const targetRanges = implicitReps
      .map(resolveRange)
      .filter((r): r is { startMs: number; endMs: number } => r !== null);
    if (targetRanges.length === 0) return out;

    const explicitGainRanges = (input.segmentGains ?? [])
      .map(resolveRange)
      .filter((r): r is { startMs: number; endMs: number } => r !== null);

    let cursor = 0;
    for (let i = 0; i < op.parameters.segments.length; i++) {
      const seg = op.parameters.segments[i]!;
      const segStart = cursor;
      const segEnd = cursor + seg.durationMs;
      cursor = segEnd;
      if (seg.kind !== "video") continue;
      const coveredByImplicitRep = targetRanges.some(r => segStart >= r.startMs && segEnd <= r.endMs);
      if (!coveredByImplicitRep) continue;
      const coveredByExplicitGain = explicitGainRanges.some(r => segStart >= r.startMs && segEnd <= r.endMs);
      if (!coveredByExplicitGain) out.add(i);
    }
    return out;
  }

  /**
   * 一次性聚合本回合（或有授权续剪源用户消息）的已冻结渲染指令事实与真实用户正文：
   * - 供换音预检、选镜/混剪优化与字幕防漏预检共用，聚合只做一次，绝不重解历史原文扩大旧授权。
   */
  private resolveRenderInstructionContext(
    request: RequestRow,
    context: RequestContext,
    activeContinuation?: ContinuationRow | null,
  ): AggregatedTurnRenderInstructionFacts & { userTexts: string[]; newerUserTexts: string[] } {
    if (activeContinuation) {
      if (
        activeContinuation.owner_id !== context.actorId
        || activeContinuation.conversation_id !== context.conversationId
      ) {
        return { ...aggregateTurnRenderInstructionFacts([], []), userTexts: [], newerUserTexts: [] };
      }
      const source = getMessageRow(this.db, activeContinuation.owner_id, activeContinuation.source_message_id);
      if (
        !source
        || source.owner_id !== context.actorId
        || source.conversation_id !== context.conversationId
        || source.role !== "user"
        || source.state === "queued"
      ) {
        return { ...aggregateTurnRenderInstructionFacts([], []), userTexts: [], newerUserTexts: [] };
      }
      const cutResolution = resolveContinuationCutConstraintTexts(this.db, activeContinuation);
      if (cutResolution.status === "corrupt") {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", "同轮源请求或作品归属记录冲突或损坏，无法核实续剪切点边界。");
      }
      if (cutResolution.status !== "ok") {
        return { ...aggregateTurnRenderInstructionFacts([], []), userTexts: [], newerUserTexts: [] };
      }
      const baseFacts = aggregateTurnRenderInstructionFacts([source], []);
      return {
        ...baseFacts,
        // 同轮前序仅向续剪传递切点/禁自动调窗限制，绝不把前序正文混入授权事实或 userTexts。
        cutConstraints: aggregateExplicitCutConstraints(cutResolution.texts),
        userTexts: [source.text],
        newerUserTexts: [],
      };
    }

    const collected = collectRequestTurnUserMessages(
      this.db,
      { ownerId: request.owner_id, conversationId: request.conversation_id },
      request,
      context.actionSourceMessageId,
      { allowMissingInitialRow: true },
    );
    if (!collected.ok) {
      const narrowed = aggregateTurnRenderInstructionFacts([], collected.newerUnconsumed);
      return {
        ...narrowed,
        factsCorrupt: true,
        audioDecision: { ...narrowed.audioDecision, explicitFullReplace: false, factsCorrupt: true },
        delegatedFullFilm: false,
        requiresSubtitles: false,
        userTexts: [],
        newerUserTexts: collected.newerUnconsumed.map(row => row.text).filter(t => t.trim().length > 0),
      };
    }

    const consumedRows: Array<{ text: string; instruction_facts_json: string | null }> = collected.missingInitialRow
      ? [{ text: request.text, instruction_facts_json: null }, ...collected.consumed]
      : collected.consumed;

    return {
      ...aggregateTurnRenderInstructionFacts(consumedRows, collected.newerUnconsumed),
      userTexts: consumedRows.map(row => row.text).filter(t => t.trim().length > 0),
      newerUserTexts: collected.newerUnconsumed.map(row => row.text).filter(t => t.trim().length > 0),
    };
  }

  /**
   * 仅对合法整批按原目标 Flow 合并开放 1 帧封装余量对齐；显式锁点、禁止自动调窗、事实损坏或指定分镜时长时严禁覆盖。
   */
  private resolveFlowOriginalAlignText(
    renderInstCtx: ReturnType<BusinessTools["resolveRenderInstructionContext"]>,
    activeContinuation?: ContinuationRow | null,
  ): string | null {
    if (renderInstCtx.factsCorrupt) return null;
    if (renderInstCtx.cutConstraints.hasExplicitCutPoints || renderInstCtx.cutConstraints.forbidsAutoWindow) {
      return null;
    }
    const hasPerShotOrStrictSpec = (text: string) =>
      /严格|精确|起止|区间|剪点|切点|第\s*(?:\d+|[一二三四五六七八九十]+)\s*[镜段条]/u.test(text);
    const sanitizedConsumed = renderInstCtx.userTexts
      .map(sanitizeInstructionForCutConstraints)
      .filter(Boolean)
      .join("\n");
    if (activeContinuation) {
      if (!renderInstCtx.delegatedFullFilm || !sanitizedConsumed) return null;
      if (hasPerShotOrStrictSpec(sanitizedConsumed)) return null;
      return "按原目标";
    }
    if (!sanitizedConsumed) return null;
    if (renderInstCtx.newerUserTexts.some(t => hasPerShotOrStrictSpec(sanitizeInstructionForCutConstraints(t)))) {
      return null;
    }
    return sanitizedConsumed;
  }

  /** 复用 turn-work-scope 统一解析本回合权威绑定作品（损坏、跨作冲突或异作均 fail-closed，绝不读取目标参数指向的异作私有数据）。 */
  private resolveBoundTargetWorkId(context: RequestContext, actionLabel = "混剪规划"): string | null {
    const bound = resolveAuthoritativeTurnBoundWork(
      this.db,
      { ownerId: context.actorId, conversationId: context.conversationId },
      {
        requestId: context.requestId,
        ...(context.actionSourceMessageId ? { actionSourceMessageId: context.actionSourceMessageId } : {}),
        target: context.target,
        activatedWorkId: (context as { activatedWorkId?: string }).activatedWorkId ?? null,
      },
    );
    if (bound.status === "corrupt_or_conflict") {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", `当前回合的目标或作品范围记录损坏或存在跨作品冲突，无法核实${actionLabel}边界。`);
    }
    return bound.status === "bound" ? bound.workId : null;
  }

  /** 按与 assertMediaTargetScope 一致的失败关闭语义，核实当前回合绑定目标未指向其他作品。 */
  private assertPlanWorkTargetScope(context: RequestContext, workId: string, actionLabel = "混剪规划"): void {
    const boundWorkId = this.resolveBoundTargetWorkId(context, actionLabel);
    if (boundWorkId && boundWorkId !== workId) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", `当前回合已绑定其他作品，不能跨作品执行${actionLabel}。`);
    }
  }

  /**
   * 非续剪本地渲染的统一回合门禁（准备期与入库事务共用，避免漂移）：
   * 先解析当前回合绑定作品 -> 再核只看/停手与等待确认门（含等字幕确认跨作品前置拦截，零异作私有查询）->
   * 最后拦截普通错作品绑定与失效继续来源。
   */
  private assertLocalRenderTurnGates(
    request: RequestRow,
    context: RequestContext,
    project: ToolRenderProject,
    renderContinueRefs: {
      revisions: Array<{ artifactId: string; revisionId: string }>;
      sources: ContentSourceInput[];
      reviewInputs: ToolRenderProject["reviewInputs"];
    },
    probes?: ReadonlyMap<string, RenderFileProbe>,
  ): void {
    const boundWorkId = this.resolveBoundTargetWorkId(context, "本地渲染");
    this.assertTurnAllowsLocalEdit(
      request,
      context,
      "本轮用户明确要求只看、仅诊断或先别修改，不能受理本地渲染或生成剪辑草稿。请先汇报审片结论并等待用户明确授权。",
      "本次本地渲染",
    );
    this.assertRenderWaitCleared(request, context, project, probes, boundWorkId);
    if (boundWorkId && boundWorkId !== project.workId) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前回合已绑定其他作品，不能跨作品执行本地渲染。");
    }
    this.assertBoundContinueSourceActive(request, context, renderContinueRefs);
  }

  private rememberPlannedMixedCut(scope: { ownerId: string; conversationId: string }, workId: string, result: PlanMixedCutResult): void {
    const sig = mixedCutPlanSignature(result.recommendedInputs, {
      fps: result.recommendedParameters.fps ?? 24,
      segments: result.recommendedParameters.segments,
      narration: result.recommendedParameters.narration,
    });
    const key = `${scope.ownerId}:${scope.conversationId}:${workId}:${sig}`;
    this.plannedMixedCutKeys.delete(key);
    this.plannedMixedCutKeys.add(key);
    while (this.plannedMixedCutKeys.size > MAX_PLANNED_MIXED_CUT_KEYS) {
      const oldest = this.plannedMixedCutKeys.values().next().value;
      if (!oldest) break;
      this.plannedMixedCutKeys.delete(oldest);
    }
  }

  async planMixedCut(
    context: RequestContext,
    input: PlanMixedCutInput & { shotSelections?: PlanShotSelectionCitation[] },
    signal?: AbortSignal,
  ): Promise<PlanMixedCutResult & { shotSelectionAudit: ShotSelectionAuditResult }> {
    const request = this.requireRunningRequest(context);
    if (request.delivery_closed) {
      throw new AgentToolError("DELIVERY_CLOSED", "本请求已完成正式交付，不能继续规划混剪。");
    }
    const activeContinuation = assertContinuationToolAllowed(this.db, context.requestId, "plan_mixed_cut", { workId: input.workId });
    if (!this.blobs) throw new AgentToolError("CAPABILITY_UNAVAILABLE", "混剪规划所需的本地媒体存储未装配。");

    const allRefs = [...input.inputs, ...(input.cutawayInputs ?? [])];
    const planRevisionIds = allRefs.flatMap(ref => ref.kind === "artifact_revision" ? [ref.revisionId] : []);
    const planBlobIds = allRefs.flatMap(ref => ref.kind === "blob" ? [ref.blobId] : []);
    const planRevisions = [
      ...allRefs.flatMap(ref => ref.kind === "artifact_revision" ? [{ artifactId: ref.artifactId, revisionId: ref.revisionId }] : []),
      ...(input.subtitles ? [input.subtitles.track, ...(input.subtitles.otherTracks ?? [])] : []),
    ];

    if (!activeContinuation) {
      this.assertPlanWorkTargetScope(context, input.workId);
      this.assertBoundContinueSourceActive(request, context, planRevisions.length ? { revisions: planRevisions } : undefined);
      this.assertTurnNotExplicitlyStopped(request, context, "本地混剪规划");
      if (this.collectTurnUserTexts(request, context).some(text => HARD_FORBID_LOCAL_PLAN_RE.test(text))) {
        throw new AgentToolError("AUTHORIZATION_REQUIRED", "本轮用户明确禁止检查或改动该媒体素材，不能执行本地混剪规划。");
      }
    }
    this.requireFlowEditAuthorization(request, planRevisionIds, planBlobIds, activeContinuation, context);

    const scope = { ownerId: context.actorId, conversationId: context.conversationId };
    const { shotSelections, ...plannerInput } = input;
    const renderInstCtx = this.resolveRenderInstructionContext(request, context, activeContinuation);
    const effectiveUserText = renderInstCtx.userTexts.length ? renderInstCtx.userTexts.join("\n") : undefined;
    const auditOptions = {
      ...(effectiveUserText !== undefined ? { userText: effectiveUserText } : {}),
      cutConstraints: renderInstCtx.cutConstraints,
      ...(activeContinuation ? { activeContinuation } : {}),
      ...this.resolveSelectionScope(context, Boolean(activeContinuation), plannerInput.workId),
    };
    if (shotSelections?.length) {
      // 显式 shotSelections 引用绑定的是原始输入段，先校验防伪；最终核验结果仍以规划后的推荐时间线为准。
      auditMixedCutSelection(
        this.db,
        this.blobs,
        context,
        plannerInput,
        {
          ...auditOptions,
          shotSelections,
        },
      );
    }
    const result = await planMixedCut(
      this.db,
      this.blobs,
      scope,
      plannerInput,
      {
        ...(effectiveUserText !== undefined ? { requestText: effectiveUserText } : {}),
        cutConstraints: renderInstCtx.cutConstraints,
        ...(signal ? { signal } : {}),
      },
    );
    // 规划可能移窗或插画，统一按最终推荐 inputs/segments 核验实际画面源窗。
    const shotSelectionAudit = auditMixedCutSelection(
      this.db,
      this.blobs,
      context,
      {
        workId: plannerInput.workId,
        inputs: result.recommendedInputs,
        segments: result.recommendedParameters.segments,
      },
      auditOptions,
    );

    const live = this.requireRunningRequest(context);
    if (live.delivery_closed) {
      throw new AgentToolError("DELIVERY_CLOSED", "本请求已完成正式交付，不能继续规划混剪。");
    }
    this.rememberPlannedMixedCut(scope, input.workId, result);
    return { ...result, shotSelectionAudit };
  }

  // 免费配音（dub_free）：edge-tts 维护版客户端产 mp3 与词级边界；时长按真实解码结果落库，
  // 边界放在修订内部（RevisionRef 对齐天然成立，read_artifact 读修订即可见）。失败原样透传真实原因，
  // 不暗换付费 speech 型号、不换语音重试。
  async dubFree(context: RequestContext, input: ToolDubFree, signal?: AbortSignal): Promise<DubFreeResult> {
    const request = this.requireRunningRequest(context);
    this.assertBoundContinueSourceActive(request, context);
    assertContinuationToolAllowed(this.db, context.requestId, "dub_free", { workId: input.workId ?? null });
    if (request.delivery_closed) throw new AgentToolError("DELIVERY_CLOSED", "本请求已完成正式交付，不能再生成免费配音。");
    const auth = this.collectTurnAuth(request, context, true);
    if (
      auth.factsCorrupt
      || auth.explicitStopOrCancel
      || auth.newerTightenReason === "stop_or_cancel"
      || auth.forbidNewGeneration
      || auth.excludedGenerationTracks.includes("speech")
      || (auth.watchOnly && !auth.allowPureSpeechProposal)
    ) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "本轮用户明确要求只看、停止、仅剪旧片或排除配音生成，不能生成免费配音。");
    }
    if (this.requireSpeechConfirmation) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        "新生成配音（含 Edge 免费配音）须经提案确认门由用户核对默认/所选模型与音色后再执行：请改用 prepare_production 提交 kind=\"speech\" 操作（从 frame-current-state.mediaModels 选择 providerId=\"edge-tts\" 免费配音或其他已启用配音模型绑定），确认后系统会自动产出 MP3、词级边界与字幕。",
      );
    }
    if (input.workId) requireWork(this.db,context.actorId,context.conversationId,input.workId);
    const config = captureEdgeTtsConfig(this.db);
    if (!config) throw new AgentToolError("CAPABILITY_UNAVAILABLE", "免费配音未启用，可在「免费服务 → 配音」中选择语音并打开。");
    if (!this.blobs) throw new AgentToolError("CAPABILITY_UNAVAILABLE", "配音存储通道未装配。");
    const voice = input.voice ?? config.voice;
    const rate = input.rate ?? "+0%";
    const blobs = this.blobs;
    return blobs.withStagingDirectory(async directory => {
      const file = join(directory, "dub.mp3");
      let stdout: string;
      try {
        const pending = runDubPython(config.pythonCommand, ["-I", "-c", DUB_DRIVER_PYTHON, file], {
          timeout: 180_000, maxBuffer: 64 * 1024 * 1024, signal,
        });
        // 异步 execFile 不支持 input 选项（仅同步变体支持），必须经 .child 手动写入并结束 stdin。
        // 解释器启动失败时该流会 EPIPE，真实原因由下方 catch 承载，这里只防未处理的流错误事件。
        pending.child.stdin?.on("error", () => {});
        pending.child.stdin?.end(JSON.stringify({ text: input.text, voice, rate }));
        ({ stdout } = await pending);
      } catch (error) {
        if ((error as Error).name === "AbortError" || signal?.aborted) throw error;
        // 驱动 traceback 的末尾就是真实异常；退出被杀/spawn 失败时 stderr 是空串而非 undefined，需显式回退 message。
        const stderr = ((error as { stderr?: string | Buffer }).stderr ?? "").toString().trim();
        const detail = stderr || (error as Error).message;
        throw new AgentToolError("TEMPORARILY_UNAVAILABLE", `免费配音调用失败：${detail.slice(-400)}`);
      }
      // 外部进程输出只在这里校验一次；之后的 boundaries 是已验证的内部数据。
      const parsed = JSON.parse(stdout) as { boundaries?: unknown };
      const boundaries = (Array.isArray(parsed.boundaries) ? parsed.boundaries : []).map((item): SpeechBoundary => {
        const boundary = item as { text?: unknown; offsetMs?: unknown; durationMs?: unknown };
        if (typeof boundary.text !== "string" || !boundary.text
          || !Number.isInteger(boundary.offsetMs) || !Number.isInteger(boundary.durationMs)) {
          throw new AgentToolError("TEMPORARILY_UNAVAILABLE", "免费配音返回的边界数据形状不正确。");
        }
        // Number.isInteger 不做类型收窄；形状在此边界校验一次后，内部按 number 使用。
        return { text: boundary.text, offsetMs: boundary.offsetMs as number, durationMs: boundary.durationMs as number };
      });
      if (!(await stat(file)).size) throw new AgentToolError("TEMPORARILY_UNAVAILABLE", "免费配音没有返回音频数据。");
      let durationMs: number;
      try { durationMs = (await probeAudioFile(file, signal)).durationMs; }
      catch (error) {
        if (error instanceof InvalidAudioFile) throw new AgentToolError("TEMPORARILY_UNAVAILABLE", "免费配音返回的音频无法解码为有效的 MP3。");
        throw error;
      }
      const prepared = await blobs.prepareFile(file);
      // 本次没有返回任何边界事件时如实标 none，不编造词级/句级。
      const granularity: DubbedSpeechMeta["granularity"] = boundaries.length ? "word" : "none";
      const title = input.text.replace(/\s+/g, " ").trim().slice(0, 40) || "免费配音";
      return blobs.withRegistration(context.actorId, context.conversationId, (register): DubFreeResult => {
        // 网络往返与解码之后：落库前复核请求仍在运行、交付未关闭、绑定继续来源未变化。
        const current = this.requireRunningRequest(context);
        this.assertBoundContinueSourceActive(current, context);
        if (current.delivery_closed) throw new AgentError("DELIVERY_CLOSED", "本请求已完成正式交付，不能再生成免费配音。");
        const now = this.clock();
        const blob = register(prepared, "audio/mpeg", durationMs);
        const content: MediaContent = {
          format: "media", blobId: blob.id, mimeType: "audio/mpeg", durationMs,
          dub: { text: input.text, voice, rate, granularity, boundaries },
        };
        const artifactId = newAgentId("art");
        this.db.prepare(
          `INSERT INTO artifacts(id, conversation_id, owner_id, title, kind, work_id, head_revision_id, head_revision_number, created_seq, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'audio', NULL, NULL, 0, ?, ?, ?)`,
        ).run(artifactId, context.conversationId, context.actorId, title,
          nextSeq(this.db, "artifacts", context.conversationId), now, now);
        const artifact = getArtifactRow(this.db, context.actorId, artifactId)!;
        const revision = insertRevision(this.db, now, artifact, null, { title, kind: "audio", content }, context.requestId, "tool_auxiliary");
        insertEvent(this.db, now, { ownerId: context.actorId, conversationId: context.conversationId, kind: "artifact.delivered",
          entityId: artifactId, entityVersion: revision.revision_number, notification: "new_output" });
        const source={artifactId,revisionId:revision.id};
        const work=input.workId ? requireWork(this.db,context.actorId,context.conversationId,input.workId) : null;
        const subtitle=boundaries.length ? registerSubtitle(this.db,now,{ownerId:context.actorId,conversationId:context.conversationId},work,source,{
          format:"subtitles",source,alignment:"tts_word",stylePreset:"clean_bottom",words:boundaries,cues:speechCues({words:boundaries,starts:[],ends:[]},durationMs,reviewedNarration(this.db,work,input.text)),
        },context.requestId).artifact : undefined;
        return { ...source,durationMs,granularity,boundaryCount:boundaries.length,voice,rate,...(subtitle?{subtitle}:{}) };
      });
    });
  }

  async createSubtitles(context: RequestContext, input: ToolCreateSubtitles, signal?: AbortSignal): Promise<SubtitleReceipt> {
    const cont = assertContinuationToolAllowed(this.db, context.requestId, "create_subtitles", {
      workId: input.workId,
      subtitleSource: input.source,
    });
    const check = () => {
      const running = this.requireRunningRequest(context);
      if (running.delivery_closed) throw new AgentError("DELIVERY_CLOSED", "这次请求已完成交付。");
      if (!cont) {
        this.assertPlanWorkTargetScope(context, input.workId, "生成字幕");
        const sourceScope = verifyArtifactTargetWorkId(
          this.db,
          { ownerId: context.actorId, conversationId: context.conversationId },
          input.source.artifactId,
          input.source.revisionId,
        );
        if (sourceScope.status === "bound" && sourceScope.workId !== input.workId) {
          throw new AgentToolError("TARGET_SCOPE_MISMATCH", "这条音视频属于其他作品，不能跨作品生成字幕。");
        }
      }
      this.assertBoundContinueSourceActive(running, context, { revisions: [input.source] });
      if (!cont) {
        // 普通本地字幕草稿在事实损坏/旧记录时仍按原流程创建（快捷收尾、渲染、外发、付费与续剪由各自门禁保守拦截），
        // 但明确停手（含同轮另有坏事实）必须拦截。
        this.assertTurnNotExplicitlyStopped(running, context, "生成字幕", { allowCorruptFactsWithoutStop: true });
      }
    };
    check();
    if (!this.blobs) throw new AgentError("CAPABILITY_UNAVAILABLE", "字幕素材存储未装配。");
    const work = requireWork(this.db, context.actorId, context.conversationId, input.workId);
    const subtitleReference = cont ? undefined : resolveTrustedSubtitleReference(this.db, context);
    const commandId = cont
      ? continuationSubtitleCommandId(cont.id, cont.run_id!, input.source)
      : digestOf([context.requestId, context.toolCallId]);
    const subtitleRequest = {
      id: context.requestId,
      check,
      ...(!cont && context.actionSourceMessageId ? { actionSourceMessageId: context.actionSourceMessageId } : {}),
      ...(subtitleReference ? { subtitleReference } : {}),
    };
    return createSubtitle(this.db, this.blobs, this.clock, context.actorId, work.id, {
      commandId, expectedRevision: work.revision,
      source: input.source, stylePreset: input.stylePreset ?? "clean_bottom",
    }, subtitleRequest, signal);
  }

  canUseSubtitleFromUpload(): boolean {
    return Boolean(this.blobs);
  }

  canUseComposeSubtitledAudio(): boolean {
    return Boolean(this.materials && this.blobs && this.production);
  }

  async subtitleFromUpload(
    context: RequestContext,
    input: ToolSubtitleFromUpload = {},
    signal?: AbortSignal,
  ): Promise<SubtitleReceipt> {
    if (!this.blobs) throw new AgentToolError("CAPABILITY_UNAVAILABLE", "字幕素材存储未装配。");
    const request = this.requireRunningRequest(context);
    if (request.delivery_closed) throw new AgentToolError("DELIVERY_CLOSED", "本请求已完成正式交付，不能继续生成字幕。");
    assertContinuationToolAllowed(this.db, context.requestId, "create_subtitles");
    if (context.actionSourceMessageId !== request.message_id) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "本回合已收到新消息，不再满足单上传纯字幕快捷条件。");
    }
    // 同请求已成功落库时直接幂等回放，防止重复建作品。
    const existing = lookupCommandReceipt<SubtitleReceipt>(this.db, {
      ownerId: context.actorId,
      operation: "subtitleFromUpload",
      targetId: context.requestId,
      commandId: context.requestId,
    });
    if (existing.kind === "accepted") {
      const stored = existing.receipt;
      const status = this.inspectSubtitleDeliveryStatus(context, stored);
      return status.cueCount !== null && stored.cueCount === undefined ? { ...stored, cueCount: status.cueCount } : stored;
    }

    // 若本请求先前已建好唯一正常作品但识音失败，同请求重试直接复用该作品，不删作品/事件也不重复堆空作品。
    const priorWorkReceipt = lookupCommandReceipt<{ workId: string }>(this.db, {
      ownerId: context.actorId,
      operation: "subtitleFromUploadWork",
      targetId: context.requestId,
      commandId: context.requestId,
    });
    const reusableWorkId = priorWorkReceipt.kind === "accepted" ? priorWorkReceipt.receipt.workId : undefined;
    const shortcut = resolveSubtitleUploadShortcut(
      this.db,
      context.requestId,
      context.actionSourceMessageId,
      reusableWorkId ? { reusableWorkId } : undefined,
    );
    if (!shortcut) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "当前回合不再满足单上传纯字幕快捷条件，请回退常规流程处理。");
    }

    const title = input.title?.trim() || shortcut.defaultTitle;
    const stylePreset: SubtitleStyle = input.stylePreset ?? "clean_bottom";
    let workId = reusableWorkId;
    if (!workId) {
      const work = await this.startWork(context, { title });
      workId = work.id;
      this.db.transaction(() => {
        storeCommandReceipt(this.db, this.clock(), {
          ownerId: context.actorId,
          operation: "subtitleFromUploadWork",
          targetId: context.requestId,
          commandId: context.requestId,
        }, { source: shortcut.source }, { workId });
      })();
    }

    const receipt = await this.createSubtitles(context, {
      workId,
      source: shortcut.source,
      stylePreset,
    }, signal);
    this.db.transaction(() => {
      storeCommandReceipt(this.db, this.clock(), {
        ownerId: context.actorId,
        operation: "subtitleFromUpload",
        targetId: context.requestId,
        commandId: context.requestId,
      }, { source: shortcut.source, stylePreset }, receipt);
    })();
    return receipt;
  }

  async composeSubtitledAudio(
    context: RequestContext,
    input: ToolComposeSubtitledAudio,
    signal?: AbortSignal,
    onProgress?: (receivedBytes: number, totalBytes?: number) => void,
  ): Promise<LocalCreationReceipt> {
    if (!this.materials || !this.blobs || !this.production) {
      throw new AgentToolError("CAPABILITY_UNAVAILABLE", "本地素材导入或渲染通道未装配。");
    }
    const request = this.requireRunningRequest(context);
    if (request.delivery_closed) throw new AgentToolError("DELIVERY_CLOSED", "本请求已完成正式交付，不能继续合成视频。");
    assertContinuationToolAllowed(this.db, context.requestId, "render_project");
    if (context.actionSourceMessageId !== request.message_id) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "本回合已收到新消息，不再满足字幕继续制作快捷条件。");
    }
    const shortcut = resolveSubtitleShortcut(this.db, context.requestId, context.actionSourceMessageId);
    if (!shortcut || shortcut.kind !== "continue") {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "当前回合不再满足字幕继续制作快捷条件（版本已变化、存在其他任务或授权失效），请刷新并回退常规流程。");
    }
    this.assertBoundContinueSourceActive(request, context, {
      revisions: [{ artifactId: shortcut.subtitleSource.artifactId, revisionId: shortcut.subtitleSource.revisionId }],
      sources: [shortcut.subtitleSource, shortcut.audioSource],
      reviewInputs: [{ groupId: shortcut.groupId, itemId: shortcut.itemId, source: shortcut.subtitleSource }],
    });

    const reverifyContinueShortcut = (stageNote: string): void => {
      const liveRequest = this.requireRunningRequest(context);
      if (liveRequest.delivery_closed) {
        throw new AgentToolError("DELIVERY_CLOSED", "本请求已完成正式交付，不能继续合成视频。");
      }
      if (context.actionSourceMessageId !== liveRequest.message_id) {
        throw new AgentToolError("AUTHORIZATION_REQUIRED", `${stageNote}收到新插话，已阻止本次自动合成，请按最新指令处理。`);
      }
      const rechecked = resolveSubtitleShortcut(this.db, context.requestId, context.actionSourceMessageId);
      if (
        !rechecked
        || rechecked.kind !== "continue"
        || rechecked.workId !== shortcut.workId
        || rechecked.groupId !== shortcut.groupId
        || rechecked.itemId !== shortcut.itemId
        || rechecked.subtitleSource.artifactId !== shortcut.subtitleSource.artifactId
        || rechecked.subtitleSource.revisionId !== shortcut.subtitleSource.revisionId
        || rechecked.subtitleSource.digest !== shortcut.subtitleSource.digest
        || rechecked.audioBlobId !== shortcut.audioBlobId
      ) {
        throw new AgentToolError("AUTHORIZATION_REQUIRED", `${stageNote}会话出现新插话、字幕换稿或状态变化，已阻止继续合成，请刷新核对最新状态。`);
      }
      this.assertBoundContinueSourceActive(liveRequest, context, {
        revisions: [{ artifactId: shortcut.subtitleSource.artifactId, revisionId: shortcut.subtitleSource.revisionId }],
        sources: [shortcut.subtitleSource, shortcut.audioSource],
        reviewInputs: [{ groupId: shortcut.groupId, itemId: shortcut.itemId, source: shortcut.subtitleSource }],
      });
    };

    const candidateIds = Array.isArray(input.candidateIds) ? input.candidateIds : [];
    if (candidateIds.length < 1 || candidateIds.length > MAX_COMPOSE_SUBTITLED_AUDIO_CANDIDATES) {
      throw new AgentToolError("INVALID_INPUT", `请选择 1 到 ${MAX_COMPOSE_SUBTITLED_AUDIO_CANDIDATES} 个本轮搜索返回的免费视频候选 candidateId。`);
    }
    if (new Set(candidateIds).size !== candidateIds.length) {
      throw new AgentToolError("INVALID_INPUT", "candidateIds 不能重复传入同一候选，请选择足够时长或不同的免费视频素材。");
    }

    // 严格核对每个 candidateId 均来自本回合 search_materials 的免费视频候选，阻断跨轮/跨作品/非视频/任意地址注入。
    const candidateQuery = this.db.prepare(`
      SELECT c.id, c.kind, c.request_id, c.metadata_json, b.work_id
      FROM material_candidates c
      LEFT JOIN material_search_batches b ON b.id = c.batch_id
      WHERE c.id = ? AND c.owner_id = ? AND c.conversation_id = ?
    `);
    for (const candidateId of candidateIds) {
      const row = candidateQuery.get(candidateId, context.actorId, context.conversationId) as {
        id: string;
        kind: string;
        request_id: string;
        metadata_json: string;
        work_id: string | null;
      } | undefined;
      if (!row || row.request_id !== context.requestId) {
        throw new AgentToolError("INVALID_INPUT", `候选 ${candidateId} 不是本回合免费素材搜索的结果，请先调用 search_materials 再选择本轮 candidateId。`);
      }
      if (row.kind !== "video") {
        throw new AgentToolError("INVALID_INPUT", `候选 ${candidateId} 不是视频素材，请从免费视频搜索结果中选择。`);
      }
      if (row.work_id !== null && row.work_id !== shortcut.workId) {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", `候选 ${candidateId} 归属其他作品批次，不能用于当前作品合成。`);
      }
      const metadata = JSON.parse(row.metadata_json) as { provider?: MaterialProvider };
      const provider = metadata.provider ?? "pexels";
      const adapter = STOCK_PROVIDERS[provider];
      if (!adapter || !adapter.kinds.includes("video")) {
        throw new AgentToolError("INVALID_INPUT", `候选 ${candidateId} 来源不支持免费视频采用。`);
      }
    }

    // 复用标准 importMaterial（含域名白名单、体积上限、ffprobe 与来源登记），单候选直传 (received, total)，多候选累加已下载字节。
    const importedClips: Array<{
      candidateId: string;
      blobId: string;
      digest: string;
      videoDurationMs: number;
      frameRate: number | null;
      displayWidth: number;
      displayHeight: number;
    }> = [];
    let completedBytes = 0;
    const singleCandidate = candidateIds.length === 1;
    for (const [index, candidateId] of candidateIds.entries()) {
      // 多片导入之间复核停手、插话或字幕换稿，命中即刻中止，不再发起后续片段下载。
      if (index > 0) reverifyContinueShortcut("多段素材下载期间");
      const imported = await this.importMaterial(
        context,
        { candidateId, workId: shortcut.workId },
        signal,
        onProgress
          ? (receivedBytes, totalBytes) => {
            if (singleCandidate) onProgress(receivedBytes, totalBytes);
            else onProgress(completedBytes + receivedBytes, undefined);
          }
          : undefined,
      );
      const blob = this.blobs.get(context.actorId, imported.blobId);
      this.blobs.verify(blob);
      completedBytes += blob.size_bytes;
      const videoProbe = await probeVideoFile(this.blobs.filePath(blob.digest), "ffprobe", signal);
      const displayWidth = videoProbe.displayWidth ?? videoProbe.width;
      const displayHeight = videoProbe.displayHeight ?? videoProbe.height;
      if (videoProbe.videoDurationMs <= 0 || Math.min(displayWidth, displayHeight) < 360) {
        throw new AgentToolError("INVALID_INPUT", `候选 ${candidateId} 的视频有效时长或分辨率（${displayWidth}×${displayHeight}）不满足成片要求，请重新选择清晰的免费视频候选。`);
      }
      importedClips.push({
        candidateId,
        blobId: imported.blobId,
        digest: imported.digest,
        videoDurationMs: videoProbe.videoDurationMs,
        frameRate: videoProbe.frameRate ?? null,
        displayWidth,
        displayHeight,
      });
    }

    // 音频探测前先做一次复核，避免已停手/换稿/插话仍继续解码音频。
    reverifyContinueShortcut("素材下载期间");
    const audioBlob = this.blobs.get(context.actorId, shortcut.audioBlobId);
    this.blobs.verify(audioBlob);
    let audioDurationProbedMs: number;
    try {
      audioDurationProbedMs = (await probeAudioOutputFile(this.blobs.filePath(audioBlob.digest), signal)).durationMs;
    } catch (error) {
      if (error instanceof InvalidAudioOutput) {
        throw new AgentToolError("INVALID_INPUT", `原上传音频无法作为合成旁白解码：${error.message}`);
      }
      throw error;
    }
    // 最后一次异步探测 await 返回后、提交渲染前同步复核，消除探测等待期间的新插话/停手/换稿时间窗。
    reverifyContinueShortcut("音频探测期间");
    const targetDurationMs = Math.max(audioDurationProbedMs, shortcut.audioDurationMs);
    if (targetDurationMs <= 0 || targetDurationMs > MAX_SUBTITLE_SHORTCUT_RENDER_MS) {
      throw new AgentToolError("INVALID_INPUT", `原上传音频时长 ${(targetDurationMs / 1000).toFixed(1)}s 超出本地混剪 120s 上限。`);
    }

    const allocation = allocateUniformVideoSegments(
      importedClips.map((clip, index) => ({ inputSlot: index, videoDurationMs: clip.videoDurationMs })),
      targetDurationMs,
    );
    if (!allocation.ok) {
      if (allocation.reason === "too_many_clips") {
        throw new AgentToolError(
          "INVALID_INPUT",
          `所选免费视频段数过多（${importedClips.length} 段），按原上传音频总长 ${(allocation.targetDurationMs / 1000).toFixed(1)}s 均分后单段过短，请减少 candidateIds 数量后重试。`,
        );
      }
      const deficitSec = ((allocation.targetDurationMs - allocation.totalAvailableMs) / 1000).toFixed(1);
      throw new AgentToolError(
        "INVALID_INPUT",
        `所选免费视频素材总可用时长为 ${(allocation.totalAvailableMs / 1000).toFixed(1)}s，短于原上传音频时长 ${(allocation.targetDurationMs / 1000).toFixed(1)}s，无法按正常 1x 匀速完整覆盖全段（本工具不加速、不循环拉伸、不截断原声）。请重新搜索更长的免费视频，或一次传入多段本轮 candidateIds 补足至少 ${deficitSec}s 后重试。`,
      );
    }

    // 省略 width/height 由 resolveRenderCanvas 按素材原始画幅与最高 720p/1080p 档位自动决定，绝不静默降清晰度。
    const fps = selectRenderFps(importedClips[0]?.frameRate);
    const narrationSlot = importedClips.length;
    const segments = allocation.segments.map(seg => ({
      kind: "video" as const,
      inputSlot: seg.inputSlot,
      startMs: seg.startMs,
      durationMs: seg.durationMs,
      originalGain: 0,
    })) as MixedConcatSegments;
    const segmentIds = allocation.segments.map((_, index) => `seg_${index + 1}`) as [string, ...string[]];
    const renderTitle = (input.title?.trim() || `${shortcut.workTitle} · 字幕成片`).slice(0, 80);

    const project: ToolRenderProject = {
      workId: shortcut.workId,
      title: renderTitle,
      scope: `使用已认可字幕 v${shortcut.subtitleRevisionNumber}、原上传音频与本轮免费视频素材本地混剪成片`,
      purpose: "production",
      inputSources: [shortcut.audioSource, shortcut.subtitleSource],
      reviewInputs: [{
        groupId: shortcut.groupId,
        itemId: shortcut.itemId,
        source: shortcut.subtitleSource,
        confirmationId: shortcut.confirmationId,
      }],
      operations: [{
        operationId: "compose_subtitled_video",
        outputSlot: "final_video",
        inputs: [
          ...importedClips.map(clip => ({ kind: "blob" as const, blobId: clip.blobId, digest: clip.digest })),
          shortcut.audioSource,
        ],
        parameters: {
          format: "mp4",
          assembly: "mixed_concat",
          fps,
          fitMode: input.fitMode ?? "cover_crop",
          segments,
          segmentIds,
          narration: {
            inputSlot: narrationSlot,
            timelineStartMs: 0,
            gain: 1,
          },
          subtitles: {
            track: {
              artifactId: shortcut.subtitleSource.artifactId,
              revisionId: shortcut.subtitleSource.revisionId,
            },
            mode: input.subtitleMode ?? "burn_in",
          },
        },
        target: {
          group: {
            mode: "create",
            key: "final_video_group",
            title: "成片视频",
            nextIntent: null,
          },
          item: {
            mode: "create",
            key: "final_video_item",
            label: "字幕成片",
            role: "video",
            required: true,
          },
        },
      }],
    };
    // 在 renderProject 完成全部异步 probeRenderInputs 之后、admitLocalRender 事务提交前同步复核，彻底关闭最后一段异步等待窗口。
    return this.renderProject(context, project, undefined, () => reverifyContinueShortcut("渲染准备期间"));
  }

  inspectSubtitleDeliveryStatus(context: RequestContext, receipt: SubtitleReceipt): SubtitleDeliveryStatus {
    return inspectSubtitleDeliveryStatus(
      this.db,
      { ownerId: context.actorId, conversationId: context.conversationId },
      receipt,
    );
  }

  canUseOrderedCutPlan(): boolean {
    return Boolean(this.blobs && this.production);
  }

  /**
   * 首轮顺序硬切方案持久化：仅允许在当前回合通过 read_artifact 真实看完全部上传视频关键帧后保存，
   * 复用 tool_invocations.result_json 持久化 {tag, 描述} 与精确修订/digest，本轮绝不建作品或渲染。
   */
  async saveOrderedCutPlan(
    context: RequestContext,
    input: ToolSaveOrderedCutPlan,
    inspectedSources: ReadonlyMap<string, InspectedOrderedCutSource>,
  ): Promise<PersistedOrderedCutPlan> {
    const reqBefore = this.requireRunningRequest(context);
    if (reqBefore.delivery_closed) {
      throw new AgentToolError("DELIVERY_CLOSED", "本请求已完成正式交付，不能再保存剪辑方案。");
    }
    assertContinuationToolAllowed(this.db, context.requestId, "read_artifact");
    if (context.actionSourceMessageId !== reqBefore.message_id) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "本回合已收到新消息，请按最新指令重新处理。");
    }
    const existingInvocation = getInvocation(this.db, context.actorId, context.requestId, context.toolCallId);
    if (existingInvocation?.state === "committed" && existingInvocation.result_json) {
      return JSON.parse(existingInvocation.result_json) as PersistedOrderedCutPlan;
    }
    this.assertTurnNotExplicitlyStopped(reqBefore, context, "保存剪辑方案");

    const resolution = resolveOrderedCutPlanDomain(this.db, context.requestId, context.actionSourceMessageId);
    if (!resolution) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "当前回合不满足多段上传原速无声硬切方案保存条件。");
    }

    const msg = getMessageRow(this.db, context.actorId, context.actionSourceMessageId);
    if (!msg || msg.conversation_id !== context.conversationId) {
      throw new AgentToolError("NOT_FOUND", "当前请求来源消息不存在。");
    }

    const priorCommitted = this.db.prepare(
      `SELECT tool_call_id FROM tool_invocations
       WHERE owner_id = ? AND request_id = ? AND tool_name = ? AND state = 'committed'
       LIMIT 1`,
    ).get(context.actorId, context.requestId, SAVE_ORDERED_CUT_PLAN_TOOL_NAME) as { tool_call_id: string } | undefined;
    if (priorCommitted && priorCommitted.tool_call_id !== context.toolCallId) {
      throw new AgentToolError("INVALID_INPUT", "本回合已保存剪辑方案，无需重复提交。");
    }

    const maxArtifactSeqAtPlan = Number(
      this.db.prepare("SELECT COALESCE(MAX(created_seq), 0) FROM artifacts WHERE conversation_id = ?")
        .pluck().get(context.conversationId) ?? 0,
    );
    const maxRunSeqAtPlan = Number(
      this.db.prepare("SELECT COALESCE(MAX(created_seq), 0) FROM production_runs WHERE conversation_id = ?")
        .pluck().get(context.conversationId) ?? 0,
    );

    const plan = buildPersistedOrderedCutPlan({
      ownerId: context.actorId,
      conversationId: context.conversationId,
      sourceRequestId: context.requestId,
      sourceMessageId: msg.id,
      sourceMessageSeq: msg.created_seq,
      sourceMessageText: msg.text,
      maxArtifactSeqAtPlan,
      maxRunSeqAtPlan,
      uploads: resolution.uploads,
      inspectedSources,
      input,
      nowIso: this.clock(),
    });

    this.db.transaction(() => {
      registerInvocation(this.db, this.clock(), {
        ownerId: context.actorId,
        requestId: context.requestId,
        toolCallId: context.toolCallId,
        toolName: SAVE_ORDERED_CUT_PLAN_TOOL_NAME,
        args: input,
      });
      commitInvocationResult(this.db, this.clock(), {
        ownerId: context.actorId,
        requestId: context.requestId,
        toolCallId: context.toolCallId,
      }, plan);
    }).immediate();

    return plan;
  }

  /**
   * 次轮已确认顺序硬切直剪：重新核验持久化方案、来源修订/digest/blob 与本轮确认无冲突，
   * 由服务端编译为既有本地无声 ordered_concat（purpose="draft"，不冒充 production 正式认可）并直接提交渲染。
   */
  async executeOrderedCutPlan(
    context: RequestContext,
    input: ToolExecuteOrderedCutPlan,
    signal?: AbortSignal,
  ): Promise<{
    planId: string;
    workId: string;
    runId: string;
    orderedTags: string[];
    receipt: LocalCreationReceipt;
    replayed: boolean;
  }> {
    if (!this.blobs || !this.production) {
      throw new AgentToolError("CAPABILITY_UNAVAILABLE", "本地渲染或媒体存储未装配，无法执行顺序硬切。");
    }
    const reqBefore = this.requireRunningRequest(context);
    if (reqBefore.delivery_closed) {
      throw new AgentToolError("DELIVERY_CLOSED", "本请求已完成正式交付，不能再提交本地渲染。");
    }
    assertContinuationToolAllowed(this.db, context.requestId, "render_project");
    if (context.actionSourceMessageId !== reqBefore.message_id) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "本回合已收到新消息，不再按原方案直接执行。");
    }
    const expectedArgsDigest = digestOf(input);
    const readCommittedReplay = () => {
      const existingInvocation = getInvocation(this.db, context.actorId, context.requestId, context.toolCallId);
      if (!existingInvocation) return null;
      if (
        existingInvocation.args_digest !== expectedArgsDigest
        || existingInvocation.tool_name !== EXECUTE_ORDERED_CUT_PLAN_TOOL_NAME
      ) {
        throw new AgentError("IDEMPOTENCY_CONFLICT", "同一工具调用 ID 已绑定不同参数。");
      }
      if (existingInvocation.state === "committed" && existingInvocation.result_json) {
        const stored = JSON.parse(existingInvocation.result_json) as {
          planId: string;
          workId: string;
          runId: string;
          orderedTags: string[];
          receipt: LocalCreationReceipt;
        };
        return { ...stored, replayed: true as const };
      }
      return null;
    };
    const earlyReplay = readCommittedReplay();
    if (earlyReplay) return earlyReplay;
    this.assertTurnNotExplicitlyStopped(reqBefore, context, "按方案执行本地硬切");
    this.assertTurnAllowsLocalEdit(
      reqBefore,
      context,
      "本轮用户明确要求只看、仅诊断或先别修改，不能执行本地渲染。",
      "本次本地顺序硬切",
    );

    const scope = { ownerId: context.actorId, conversationId: context.conversationId };
    const msg = getMessageRow(this.db, context.actorId, context.actionSourceMessageId);
    if (!msg || msg.conversation_id !== context.conversationId || msg.role !== "user") {
      throw new AgentToolError("NOT_FOUND", "当前确认消息不存在。");
    }
    const plan = loadPersistedOrderedCutPlanById(this.db, scope, input.planId);
    if (!plan) {
      throw new AgentToolError("NOT_FOUND", "当前会话中没有找到对应的已保存顺序硬切方案。");
    }

    const reverify = () => {
      const liveReq = this.requireRunningRequest(context);
      if (liveReq.delivery_closed || context.actionSourceMessageId !== liveReq.message_id) {
        throw new AgentToolError("AUTHORIZATION_REQUIRED", "当前请求状态已变化，无法按原方案直接渲染。");
      }
      this.assertTurnNotExplicitlyStopped(liveReq, context, "按方案执行本地硬切");
      this.assertTurnAllowsLocalEdit(
        liveReq,
        context,
        "本轮用户明确要求只看、仅诊断或先别修改，不能执行本地渲染。",
        "本次本地顺序硬切",
      );
      const check = validatePersistedOrderedCutPlanForExecution(this.db, scope, plan, msg, context.requestId);
      if (!check.ok) {
        throw new AgentToolError(
          check.code === "NOT_FOUND" ? "NOT_FOUND" : "AUTHORIZATION_REQUIRED",
          check.message,
        );
      }
    };
    reverify();

    let firstFrameRate: number | null | undefined;
    for (const clip of plan.clips) {
      const blob = this.blobs.get(context.actorId, clip.blobId);
      this.blobs.verify(blob);
      const probed = await probeVideoFile(this.blobs.filePath(blob.digest), "ffprobe", signal);
      if (probed.videoDurationMs <= 0) {
        throw new AgentToolError("INVALID_INPUT", `素材 ${clip.tag} 的视频文件不可解码，无法按方案拼接。`);
      }
      if (firstFrameRate === undefined) firstFrameRate = probed.frameRate ?? null;
    }

    // 异步探测返回后再次复核，关闭探测期间的新插话/停手/重复执行窗口。
    reverify();

    const workId = newAgentId("work");
    const project = compileOrderedCutRenderProject({
      workId,
      plan,
      fps: selectRenderFps(firstFrameRate),
    });

    // 全部异步探测与 renderProject 受理前检查在事务外完成，绝不跨 await 持事务，也不提前落库作品或占位回执；
    // 仅对本方法内部已验证计划的新建 workId 延后作品存在性检查到后续 IMMEDIATE 事务内复验。
    const prepared = await this.prepareLocalRender(context, project, undefined, signal, {
      deferNewWorkExistenceForWorkId: workId,
    });

    const outcome = this.db.transaction(() => {
      const replayed = readCommittedReplay();
      if (replayed) return { committed: false as const, result: replayed };

      // 单一 IMMEDIATE 事务原子提交：复核 -> 建作品 -> 本地渲染受理 -> 写含真实 runId 的执行回执 -> 工具幂等提交；
      // 任意一步异常均整体回滚，不留空作品、不留 runId:null 幽灵回执，且事务提交前不触发 work/SSE 通知。
      reverify();
      const now = this.clock();
      createWork(this.db, now, scope, plan.title, workId);
      const receipt = this.admitPreparedLocalRenderInTransaction(context, prepared);
      const runId = receipt.run.id;
      const inserted = this.db.prepare(
        `INSERT OR IGNORE INTO command_receipts(owner_id, operation, target_id, command_id, body_digest, receipt_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        context.actorId,
        ORDERED_CUT_EXEC_RECEIPT_OP,
        plan.planId,
        plan.planId,
        plan.planDigest,
        JSON.stringify({ planId: plan.planId, planDigest: plan.planDigest, workId, runId }),
        now,
      );
      if (inserted.changes !== 1) {
        throw new AgentToolError("AUTHORIZATION_REQUIRED", "该剪辑方案已完成执行交付，不能重复提交渲染。");
      }
      const resultPayload = {
        planId: plan.planId,
        workId,
        runId,
        orderedTags: plan.clips.map(c => c.tag),
        receipt,
      };
      registerInvocation(this.db, now, {
        ownerId: context.actorId,
        requestId: context.requestId,
        toolCallId: context.toolCallId,
        toolName: EXECUTE_ORDERED_CUT_PLAN_TOOL_NAME,
        args: input,
      });
      commitInvocationResult(this.db, now, {
        ownerId: context.actorId,
        requestId: context.requestId,
        toolCallId: context.toolCallId,
      }, resultPayload);
      return { committed: true as const, result: { ...resultPayload, replayed: false as const } };
    }).immediate();

    if (outcome.committed) {
      this.production.notifyLocalRenderCommitted(context.conversationId);
    }
    return outcome.result;
  }

  async updateWorkMemory(context: RequestContext, input: DirectorWorkMemoryPatch) {
    const write = this.db.transaction(() => {
      const request = this.requireRunningRequest(context);
      this.assertBoundContinueSourceActive(request, context);
      if (request.delivery_closed) throw new AgentToolError("DELIVERY_CLOSED", "本请求已完成交付，不能再修改作品记忆。");
      assertContinuationToolAllowed(this.db, context.requestId, "update_work_memory", { workId: input.workId });
      let effectiveInput = input;
      if (input.shotDecisions?.length) {
        if (!this.blobs) {
          throw new AgentToolError("CAPABILITY_UNAVAILABLE", "当前工具层未装配媒体存储，无法核验选镜取帧收据。");
        }
        const verifiedDecisions = validateShotDecisions(
          this.db,
          this.blobs,
          this.clock(),
          { ownerId: context.actorId, conversationId: context.conversationId },
          input.workId,
          input.shotDecisions,
        );
        effectiveInput = { ...input, shotDecisions: verifiedDecisions };
      }
      return upsertWorkDirectorMemory(
        this.db,
        this.clock(),
        { ownerId: context.actorId, conversationId: context.conversationId },
        effectiveInput,
        context.actionSourceMessageId,
      );
    });
    return write();
  }

  readWorkDirectorMemory(context: RequestContext, workId: string) {
    return readWorkDirectorMemoryRow(this.db, context.actorId, context.conversationId, workId);
  }

  private assertBoundContinueSourceActive(
    request: RequestRow,
    context: RequestContext,
    refs?: {
      revisions?: readonly { artifactId: string; revisionId: string }[];
      sources?: readonly ContentSourceInput[];
      reviewInputs?: readonly { groupId: string; itemId: string; source: ContentSourceInput }[];
    },
  ): void {
    // 仅当本回合仍由原始继续消息驱动（未被后续 steer 改写指令）时，在产生副作用前复核绑定来源仍为当前已认可稿且未被串用。
    if (context.actionSourceMessageId && context.actionSourceMessageId !== request.message_id) return;
    const initial = getMessageRow(this.db, context.actorId, request.message_id);
    try {
      const bindings = verifyMessageContinueBindings(
        this.db,
        { ownerId: context.actorId, conversationId: context.conversationId },
        initial,
      );
      if (bindings.length > 0 && refs) {
        assertBoundContinueReferences(bindings, refs);
      }
    } catch (error) {
      if (error instanceof AgentError) {
        throw new AgentToolError(error.code, error.message, error.currentRevisionId);
      }
      throw error;
    }
  }

  private requireRequest(context: RequestContext): RequestRow {
    const request = getRequestRow(this.db, context.actorId, context.requestId);
    if (!request || request.conversation_id !== context.conversationId) {
      throw new AgentError("REQUEST_NOT_RUNNING", "请求不存在或不属于当前会话。");
    }
    return request;
  }
  private requireRunningRequest(context: RequestContext): RequestRow {
    const request = this.requireRequest(context);
    if (request.state !== "running" || request.execution_epoch !== context.executionEpoch || request.stop_requested) {
      throw new AgentError("REQUEST_NOT_RUNNING", "请求已结束或被停止，本回合的工具调用不再生效。");
    }
    return request;
  }
}

// —— 免费配音驱动 ——
// 不手写服务协议：经同一包（edge-tts 维护版）已验证的 Python API 取音频与词级边界，驱动只做
// stdin JSON → stdout JSON 的薄封装。offset/duration 原始单位 100ns，这里换算为毫秒；
// boundary="WordBoundary" 请求逐词事件；服务一条事件都没给时 boundaries 为空，由调用方如实标 none。
const DUB_DRIVER_PYTHON = `
import asyncio, json, os, sys
from urllib.parse import urlsplit
from urllib.request import proxy_bypass_environment
import edge_tts
from edge_tts.constants import WSS_URL

async def main():
    request = json.loads(sys.stdin.read())
    proxy = next((os.environ[name] for name in ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy") if name in os.environ), None)
    no_proxy = os.environ.get("NO_PROXY", os.environ.get("no_proxy", ""))
    if proxy_bypass_environment(urlsplit(WSS_URL).hostname, {"no": no_proxy}):
        proxy = None
    communicate = edge_tts.Communicate(request["text"], request["voice"], rate=request["rate"], boundary="WordBoundary", proxy=proxy or None)
    boundaries = []
    with open(sys.argv[1], "xb") as audio:
        async for chunk in communicate.stream():
            if chunk["type"] == "audio":
                audio.write(chunk["data"])
            elif chunk["type"] == "WordBoundary":
                boundaries.append({
                    "text": chunk["text"],
                    "offsetMs": round(chunk["offset"] / 1e4),
                    "durationMs": round(chunk["duration"] / 1e4),
                })
    sys.stdout.write(json.dumps({"boundaries": boundaries}))

asyncio.run(main())
`;

const runDubPython = promisify(execFile);

// Pi 工具输出的内容块：文本或内嵌图像（SDK 层按模型能力决定是否投喂图像）。
type ToolContentBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

// 视频帧带原始画布尺寸：FFmpeg 先限尺寸、SDK 可能再压，任一缩放发生时用一条说明把
// 模型坐标映射回视频原始分辨率；帧未被缩放时不需要说明。
async function resizedImageBlocks(bytes: Buffer, mimeType: string, video?: { width: number; height: number }): Promise<ToolContentBlock[]> {
  const resized = await resizeImageForModel(bytes, mimeType);
  const note = video && (resized.width < video.width || resized.height < video.height)
    ? `[Image: original ${video.width}x${video.height}, displayed at ${resized.width}x${resized.height}. Multiply coordinates by ${(video.width / resized.width).toFixed(2)} to map to original image.]`
    : formatDimensionNote(resized);
  return [
    ...(note ? [{ type: "text" as const, text: note }] : []),
    { type: "image", data: resized.data, mimeType: resized.mimeType },
  ];
}

interface PresentMediaDedupContext {
  context: RequestContext;
  artifactId: string;
  revisionId: string;
  sessionId: string | null;
  authScope: string;
  liveContextVisualKeys: ReadonlySet<string> | null;
  forceRefresh: boolean;
}

interface PresentMediaResult {
  blocks: ToolContentBlock[];
  emittedVisualEvidence: ToolVisualEvidenceTag[];
  reusedFrames: SampledKeyframeReceiptEntry[];
}

// read_artifact 的媒体呈现：图片返回真实图像块；仅本轮用户明确要求查看时读取视频帧或字幕，粗剪请直接用 edit_video。视频按 frameTimesMs 抽帧并带时间标注，
// 未给时间点时若本轮授权了明确区间则自动在区间内选最多 8 个代表帧（优先覆盖不同镜头，明确对照上下文时附受限相邻对照帧），否则退回头/中/尾三个代表帧；
// 同请求内若同版本、同授权、同时间、同分辨率（standard_1280）画面真实仍在当前 Pi 上下文中且非主动重看，跳过重复解码与重传；
// 音频返回 null 由调用方回退事实文本——没有独立听音能力，不假装听过。
async function presentMedia(
  blobs: import("./production-blobs.js").ProductionBlobs,
  ownerId: string,
  content: MediaContent,
  frameTimesMs: readonly number[] | undefined,
  signal?: AbortSignal,
  rangePlan?: { ranges: TimeRangeMs[]; allowComparisonContext: boolean },
  dedup?: PresentMediaDedupContext,
): Promise<PresentMediaResult | null> {
  const blob = blobs.get(ownerId, content.blobId);
  const file = blobs.filePath(blob.digest);
  const emittedVisualEvidence: ToolVisualEvidenceTag[] = [];
  const reusedFrames: SampledKeyframeReceiptEntry[] = [];
  const evidenceKeyFor = (timeMs: number): string | null => {
    if (!dedup) return null;
    return hashVisualEvidenceKey({
      actorId: dedup.context.actorId,
      conversationId: dedup.context.conversationId,
      requestId: dedup.context.requestId,
      executionEpoch: dedup.context.executionEpoch,
      sessionId: dedup.sessionId,
      actionSourceMessageId: dedup.context.actionSourceMessageId,
      authScope: dedup.authScope,
      artifactId: dedup.artifactId,
      revisionId: dedup.revisionId,
      blobId: blob.id,
      blobDigest: blob.digest,
      baselineFingerprint: null,
      timeMs,
      resolutionTier: "standard_1280",
      cropKey: "full",
    });
  };
  const canDedup = (key: string | null): boolean =>
    Boolean(key && dedup && !dedup.forceRefresh && dedup.liveContextVisualKeys?.has(key));
  const trackEmitted = (blocks: readonly ToolContentBlock[], key: string | null): void => {
    if (!key) return;
    for (const block of blocks) {
      if (block.type === "image") {
        emittedVisualEvidence.push({ k: key, d: visualImageBlockDigest(block) });
      }
    }
  };

  if (content.mimeType.startsWith("image/")) {
    const key = evidenceKeyFor(0);
    if (canDedup(key)) {
      reusedFrames.push({
        timeMs: 0,
        role: "reference",
        reason: "read_artifact 复用当前上下文图片",
        frameDigest: blob.digest.slice(0, 16),
        width: 0,
        height: 0,
        bytes: 0,
      });
      return {
        blocks: [{ type: "text", text: `图片（rev=${dedup!.revisionId} digest=${blob.digest.slice(0, 12)}）已在本请求当前上下文展示（同版本同分辨率），直接复用。` }],
        emittedVisualEvidence,
        reusedFrames,
      };
    }
    const { bytes, mimeType } = await readModelImage(file, content.mimeType, blob.size_bytes, signal);
    const blocks = await resizedImageBlocks(bytes, mimeType);
    trackEmitted(blocks, key);
    return { blocks, emittedVisualEvidence, reusedFrames };
  }
  if (content.mimeType === "video/mp4" || content.mimeType === "video/webm" || content.mimeType === "video/quicktime") {
    const explicit = frameTimesMs?.length ? frameTimesMs : undefined;
    const duration = content.durationMs;
    const facts = await probeVideoFile(file, undefined, signal);
    // 先从视频轨时长恢复帧数，再向下取整末帧位置；逐帧间隔先取整会让 30fps 尾点越过末帧。
    const lastFrameMs = facts.frameRate
      ? Math.max(0, Math.floor((Math.round(facts.videoDurationMs * facts.frameRate / 1000) - 1) * 1000 / facts.frameRate))
      : null;
    const clampToLastFrame = (time: number) =>
      lastFrameMs !== null && time < facts.videoDurationMs ? Math.min(time, lastFrameMs) : time;

    const extractMissingFrames = async (times: readonly number[]): Promise<{
      keys: Array<string | null>;
      frameByIndex: Map<number, Buffer>;
    }> => {
      const keys = times.map(t => evidenceKeyFor(t));
      const missingIndices: number[] = [];
      const missingTimes: number[] = [];
      for (let i = 0; i < times.length; i++) {
        if (!canDedup(keys[i]!)) {
          missingIndices.push(i);
          missingTimes.push(times[i]!);
        }
      }
      const extracted = missingTimes.length > 0 ? await extractVideoFrames(file, missingTimes, signal) : [];
      const frameByIndex = new Map<number, Buffer>();
      for (let i = 0; i < missingIndices.length; i++) {
        frameByIndex.set(missingIndices[i]!, extracted[i]!);
      }
      return { keys, frameByIndex };
    };

    if (!explicit && rangePlan && rangePlan.ranges.length > 0) {
      const planned = await planRangeRepresentativeFrames(file, facts, rangePlan.ranges, {
        maxFrames: 8,
        allowComparisonContext: rangePlan.allowComparisonContext,
        ...(signal ? { signal } : {}),
      });
      const times = planned.frames.map(frame => clampToLastFrame(frame.timeMs));
      const { keys, frameByIndex } = await extractMissingFrames(times);
      const rangeSummary = planned.clampedRanges
        .map(r => `${(r.startMs / 1000).toFixed(1)}–${(r.endMs / 1000).toFixed(1)}s`)
        .join("、");
      const comparisonCount = planned.frames.filter(f => f.role === "comparison_context").length;
      const blocks: ToolContentBlock[] = [{
        type: "text",
        text: `已看范围：授权区间 ${rangeSummary} 自动抽取 ${times.length} 个代表帧（区间内覆盖 ${planned.detectedShotCount} 个镜头${comparisonCount > 0 ? `，含 ${comparisonCount} 帧受限相邻对照上下文` : ""}；总时长 ${duration}ms）。`,
      }];
      for (let index = 0; index < times.length; index++) {
        const meta = planned.frames[index]!;
        const tag = meta.role === "comparison_context" ? "（对照上下文帧）" : "（区间代表帧）";
        const frame = frameByIndex.get(index);
        if (!frame) {
          reusedFrames.push({
            timeMs: times[index]!,
            role: "read_artifact",
            reason: "read_artifact 复用当前上下文帧",
            frameDigest: createHash("sha256").update(`${blob.digest}:${times[index]}`).digest("hex").slice(0, 16),
            width: 0,
            height: 0,
            bytes: 0,
          });
          blocks.push({ type: "text", text: `t=${times[index]}ms${tag}（已在本请求当前上下文展示同版本同分辨率画面，直接复用）` });
          continue;
        }
        blocks.push({ type: "text", text: `t=${times[index]}ms${tag}` });
        const imgBlocks = await resizedImageBlocks(frame, "image/png", facts);
        trackEmitted(imgBlocks, keys[index]!);
        blocks.push(...imgBlocks);
      }
      return { blocks, emittedVisualEvidence, reusedFrames };
    }

    const times = (explicit ?? [Math.round(facts.videoDurationMs * 0.1), Math.round(facts.videoDurationMs * 0.5),
      lastFrameMs ?? Math.round(facts.videoDurationMs * 0.9)])
      // 末帧展示期间仍应看到末帧；超出画面时长的请求不截断，继续按实际抽帧失败返回。
      .map(clampToLastFrame);
    const { keys, frameByIndex } = await extractMissingFrames(times);
    const blocks: ToolContentBlock[] = explicit ? [] : [{
      type: "text", text: `已看范围：头/中/尾 3 个代表帧（总时长 ${duration}ms）；要核对具体画面时用 frameTimesMs 指定毫秒时间点。`,
    }];
    for (let index = 0; index < times.length; index++) {
      const frame = frameByIndex.get(index);
      if (!frame) {
        reusedFrames.push({
          timeMs: times[index]!,
          role: "read_artifact",
          reason: "read_artifact 复用当前上下文帧",
          frameDigest: createHash("sha256").update(`${blob.digest}:${times[index]}`).digest("hex").slice(0, 16),
          width: 0,
          height: 0,
          bytes: 0,
        });
        blocks.push({ type: "text", text: `t=${times[index]}ms${explicit ? "" : "（代表帧）"}（已在本请求当前上下文展示同版本同分辨率画面，直接复用）` });
        continue;
      }
      blocks.push({ type: "text", text: `t=${times[index]}ms${explicit ? "" : "（代表帧）"}` });
      const imgBlocks = await resizedImageBlocks(frame, "image/png", facts);
      trackEmitted(imgBlocks, keys[index]!);
      blocks.push(...imgBlocks);
    }
    return { blocks, emittedVisualEvidence, reusedFrames };
  }
  return null;
}

// read_artifact 的作品库文件卡呈现（§11.7 来源5/6）：文本类 MIME 读回原文（超长截断并注明）；
// 二进制只给可证实事实，不把读不出的字节冒称已理解，需要内容时由原生工具在输入位置处理。
async function presentFile(
  blobs: import("./production-blobs.js").ProductionBlobs,
  ownerId: string,
  content: FileContent,
): Promise<ToolContentBlock[]> {
  const blob = blobs.get(ownerId, content.blobId);
  if (content.mimeType.startsWith("text/") || content.mimeType === "application/json") {
    const bytes = await readFile(blobs.filePath(blob.digest));
    const truncated = bytes.length > 262_144;
    const text = (truncated ? bytes.subarray(0, 262_144) : bytes).toString("utf8");
    return [{ type: "text", text: `${content.path}（${content.mimeType}${truncated ? `，已截断前 256 KiB／共 ${blob.size_bytes} 字节` : ""}）：\n${text}` }];
  }
  return [{ type: "text", text: `二进制文件 ${content.path}（${content.mimeType}，${blob.size_bytes} 字节）：字节不能当作文本读取；已准备到作品输入位置的文件见上下文 libraryInputs（inputs/library/ 下，用原生工具处理），未准备时先明确目标作品（read_work activate 或 start_work）。` }];
}

// —— 模型侧工具声明 ——

export interface ActiveRequestContext {
  actorId: string;
  conversationId: string;
  requestId: string;
  executionEpoch: number;
  target: Target | null;
  /** 宿主注入的当前真实用户消息；steering 只在 Pi 原生接收后更新。 */
  actionSourceMessageId: string;
  /** 本回合明确激活的创作（start_work 成功或 read_work activate）；新请求自动清空。 */
  activatedWorkId?: string;
  /** 宿主在获授权生产完成后唤醒的受控主动接续上下文（仅限绑定作品免费本地混剪与交付）。 */
  continuation?: ActiveContinuationContext;
  /** 本回合顺序硬切方案域分配的稳定来源标签（artifactId:revisionId -> tag/digest），仅本回合有效。 */
  orderedCutPlanSourceTags?: ReadonlyMap<string, { tag: string; artifactId: string; revisionId: string; digest: string }>;
  /** 本回合经 read_artifact 真实返回关键帧的来源记录，供 save_ordered_cut_plan 校验防猜单。 */
  orderedCutInspectedSources?: Map<string, InspectedOrderedCutSource>;
  /**
   * 仅对本轮自己已受理且仍未完成的本地渲染，在重复未变 read_run 时提供有界事件短等：
   * 复用既有 EventHub 广播、暂停/steer/stop/lease 变动唤醒，绝不引入新轮询器。
   */
  waitForLocalRenderRunChange?: (options: {
    runId: string;
    hasChanged: () => boolean;
    signal?: AbortSignal;
    maxWaitMs?: number;
  }) => Promise<{ wokeBy: "changed" | "steer" | "stopped" | "lease_lost" | "timeout" | "ineligible"; waitedMs: number }>;
  nativeRecovery?: boolean;
}

export function buildAgentTools(
  holder: { current: ActiveRequestContext | null },
  tools: PiBusinessTools,
  /** 媒体呈现：读取 blob 字节与视频抽帧；缺省时图像/视频只返回事实文本。 */
  media?: { blobs: import("./production-blobs.js").ProductionBlobs },
  /** 间接读取 Skill 参考文件（离线装配）；隔离创作环境用原生 read，不传本参数。 */
  skills?: { root: string; directories?: () => string[] },
  /** 作品库选材输入准备（§11.7 来源6/7）：作品明确（start_work / read_work activate）后触发。 */
  libraryInputs?: { ensure: (actorId: string, conversationId: string, workId: string) => Promise<void> },
): ToolDefinition[] {
  // 旧装配的间接读取：Skill 目录内只读，路径解析不能越出已发现的技能目录。
  const readSkillFile: ToolDefinition | null = skills
    ? (() => {
      const skillRootReal = realpathSync(skills.root);
      const tool: ToolDefinition = {
        name: "read_skill_file",
        label: "读取技能参考文件",
        description: "读取已安装技能目录内的说明或参考文件。可使用技能相对路径或 SDK 给出的已安装技能绝对路径，不能越出技能目录。",
        parameters: Type.Object({
          path: Type.String({ minLength: 1, maxLength: 512, description: "技能目录内的相对路径，例如 video-script/SKILL.md" }),
        }),
        async execute(toolCallId, args) {
          requireContext(holder, toolCallId);
          if (holder.current?.continuation) {
            throw new AgentToolError("AUTHORIZATION_REQUIRED", "自动接续阶段禁止读取技能文件。");
          }
          const relativePath = String((args as { path?: unknown }).path ?? "");
          let resolved: string;
          try { resolved = realpathSync(isAbsolute(relativePath) ? relativePath : join(skillRootReal, relativePath)); }
          catch { throw new AgentToolError("NOT_FOUND", "技能文件不存在，请使用已安装技能目录中提供的路径。"); }
          const allowed = (skills.directories?.() ?? [skillRootReal]).map(root => realpathSync(root));
          const root = allowed.find(directory => resolved === directory || resolved.startsWith(directory + sep));
          if (!root) throw new AgentToolError("FORBIDDEN", "路径超出已发现的技能目录。");
          const rel = relative(root, resolved);
          const stat = statSync(resolved);
          if (!stat.isFile() || stat.size > 262_144) throw new AgentToolError("INVALID_INPUT", "技能参考文件必须是小于 256 KiB 的文件。");
          const text = readFileSync(resolved, "utf8");
          return { content: [{ type: "text" as const, text }], details: { path: rel } };
        },
      };
      return tool;
    })()
    : null;

  // 对大体积复合工具启用无损局部 $defs 去重与短名重命名（ToolDelivery 保持 MarkdownContent 内联与原分支，仅重命名局部 $defs），
  // 保持 Ajv 与 Gemini 净化语义一致，为 64k 上下文预算留出余量。
  const COMPACT_REF_DEFS = new Set(["ToolPrepareProposal", "ToolRenderProject", "ToolEditVideo", "ToolDelivery", "ToolPublishProject"]);
  const sharedDescriptions = new Set<string>();
  const schemaOf = (defName: string) => inlineSchema(defName, sharedDescriptions, {
    stripRootDescription: true,
    stripDescriptions: true,
    compactRefs: COMPACT_REF_DEFS.has(defName),
  });
  const stringEnum = <T extends string>(values: readonly T[]) => Type.Unsafe<T>({ type: "string", enum: [...values] });
  const nullableStringEnum = <T extends string>(values: readonly T[]) => Type.Unsafe<T | null>({ anyOf: [{ type: "string", enum: [...values] }, { type: "null" }] });

  const resolveLivePiSessionVisuals = (extCtx?: ExtensionToolContext): {
    sessionId: string | null;
    liveContextVisualKeys: Set<string> | null;
  } => {
    const sm = extCtx?.sessionManager;
    if (!sm) return { sessionId: null, liveContextVisualKeys: null };
    try {
      const projection = sm.buildSessionProjection();
      return {
        sessionId: sm.getSessionId(),
        liveContextVisualKeys: collectLiveContextVisualKeys(projection.messages),
      };
    } catch {
      return { sessionId: sm.getSessionId(), liveContextVisualKeys: null };
    }
  };

  const readArtifact: ToolDefinition = {
    name: "read_artifact",
    label: "读取产物修订",
    description: "读取当前会话指定修订：文本/工程直读，图片返原图，视频按本轮授权范围或 frameTimesMs（≤8帧）抽高清/标准帧（自动登记取帧收据；同请求当前上下文已有同版本同授权同时间同分辨率画面时自动去重复用，高清补采与主动重看始终重发），音频只返事实。改前先读基准；严守本轮绑定作品/目标与外发授权。",
    parameters: schemaOf("ToolReadArtifact"),
    async execute(toolCallId, args, signal, _onUpdate, extCtx) {
      const context = requireContext(holder, toolCallId);
      const input = args as ToolReadArtifact;
      const isContinuation = Boolean(holder.current?.continuation);
      const isDeliveryQc = isDeliveryQcContinuation(holder.current?.continuation);
      // 交付前 QC 阶段：先严格筛选获双授权且显式给源时刻的备选原片视频（复用低清去重收据路径，不登记成片 inspectedTimesMs）；
      // 其余仍严格走 qc/frame-inspection.ts 单一入口（仅当前确切成片修订/允许清单内参考图，禁外发非当前成片仍拒绝），绝不走普通续剪放宽。
      if (isDeliveryQc && media && tools instanceof BusinessTools) {
        const qcLivePi = resolveLivePiSessionVisuals(extCtx);
        const qcCandidate = await tools.presentDeliveryQcCandidateMedia(context, input, signal, {
          sessionId: qcLivePi.sessionId,
          ...(qcLivePi.liveContextVisualKeys ? { liveContextVisualKeys: qcLivePi.liveContextVisualKeys } : {}),
        });
        if (qcCandidate) {
          return {
            content: qcCandidate.blocks,
            details: {
              privateEditMedia: true,
              artifactId: qcCandidate.artifactId,
              revisionId: qcCandidate.revisionId,
              receiptId: qcCandidate.receiptId,
              ...(qcCandidate.emittedVisualEvidence.length ? { visualEvidence: qcCandidate.emittedVisualEvidence } : {}),
              ...(qcCandidate.forceRefreshApplied ? { visualForceRefresh: true } : {}),
            },
          };
        }
        const qcFrame = await tools.inspectDeliveryQcArtifactMedia(context, input, signal);
        if (qcFrame) {
          return {
            content: qcFrame.content,
            details: {
              privateEditMedia: qcFrame.privateEditMedia,
              artifactId: qcFrame.artifactId,
              revisionId: qcFrame.revisionId,
              inspectedTimesMs: qcFrame.inspectedTimesMs,
            },
          };
        }
      }
      const revision = await tools.readArtifact(context, input);
      const content = revision.content;
      const livePi = resolveLivePiSessionVisuals(extCtx);
      // 普通授权续剪回合：仅当源用户消息明确授权看画且修订在允许清单内时返回去重低清关键帧与实测收据；否则仅返回结构化元数据。
      if (isContinuation && !isDeliveryQc && media && content.format === "media" && tools instanceof BusinessTools) {
        const contMedia = await tools.presentContinuationArtifactMedia(context, revision, input.frameTimesMs, signal, {
          sessionId: livePi.sessionId,
          ...(livePi.liveContextVisualKeys ? { liveContextVisualKeys: livePi.liveContextVisualKeys } : {}),
        });
        if (contMedia) {
          return {
            content: contMedia.blocks,
            details: {
              privateEditMedia: true,
              artifactId: revision.artifactId,
              revisionId: revision.revisionId,
              receiptId: contMedia.receiptId,
              ...(contMedia.emittedVisualEvidence.length ? { visualEvidence: contMedia.emittedVisualEvidence } : {}),
              ...(contMedia.forceRefreshApplied ? { visualForceRefresh: true } : {}),
            },
          };
        }
      }
      const rangePlan = !isContinuation && content.format === "media" && content.mimeType.startsWith("video/") && !input.frameTimesMs?.length && tools instanceof BusinessTools
        ? tools.resolveVideoRangePlan(context, input.artifactId, input.revisionId)
        : undefined;
      const isLibraryImport = tools instanceof BusinessTools && tools.isLibraryImportRevision(revision.revisionId);
      const forceReinspect = tools instanceof BusinessTools
        ? isExplicitVisualReinspectText(tools.readActionSourceMessageText(context))
        : false;
      const readAuthScope = JSON.stringify([
        "read_artifact:normal",
        isLibraryImport ? "lib" : "work",
        input.frameTimesMs?.length ? "explicit" : rangePlan ? "range" : "default",
        rangePlan ?? null,
      ]);
      const mediaPresentation = !isContinuation && media && content.format === "media"
        ? await presentMedia(media.blobs, context.actorId, content, input.frameTimesMs, signal, rangePlan, {
            context,
            artifactId: revision.artifactId,
            revisionId: revision.revisionId,
            sessionId: livePi.sessionId,
            authScope: readAuthScope,
            liveContextVisualKeys: livePi.liveContextVisualKeys,
            forceRefresh: forceReinspect,
          })
        : null;
      if (mediaPresentation) {
        const isPrivateMedia = content.format === "media" && (
          content.mimeType.startsWith("video/")
          || (content.mimeType.startsWith("image/") && isLibraryImport)
        );
        const receiptId = tools instanceof BusinessTools
          ? tools.recordReadArtifactVisualReceipt(context, revision, mediaPresentation.blocks, rangePlan, mediaPresentation.reusedFrames)
          : null;
        let blocks = mediaPresentation.blocks;
        let sourceTag: string | undefined;
        if (content.format === "media" && content.mimeType.startsWith("video/") && holder.current?.orderedCutPlanSourceTags) {
          const sourceKey = orderedCutSourceKey(revision.artifactId, revision.revisionId);
          const boundTag = holder.current.orderedCutPlanSourceTags.get(sourceKey);
          if (boundTag && boundTag.digest === revision.digest) {
            const imageBlockCount = mediaPresentation.blocks.filter(b => b.type === "image").length;
            const frameCount = imageBlockCount + mediaPresentation.reusedFrames.length;
            if (frameCount > 0) {
              sourceTag = boundTag.tag;
              const prev = holder.current.orderedCutInspectedSources?.get(sourceKey);
              holder.current.orderedCutInspectedSources?.set(sourceKey, {
                tag: boundTag.tag,
                artifactId: revision.artifactId,
                revisionId: revision.revisionId,
                digest: revision.digest,
                frameCount: Math.max(prev?.frameCount ?? 0, frameCount),
              });
              blocks = [
                {
                  type: "text",
                  text: `[sourceTag=${boundTag.tag} artifactId=${revision.artifactId} revisionId=${revision.revisionId} digest=${revision.digest.slice(0, 12)}]`,
                },
                ...mediaPresentation.blocks,
              ];
            }
          }
        }
        return {
          content: blocks,
          details: {
            privateEditMedia: isPrivateMedia,
            artifactId: revision.artifactId,
            revisionId: revision.revisionId,
            ...(sourceTag ? { sourceTag } : {}),
            ...(receiptId ? { receiptId } : {}),
            ...(mediaPresentation.emittedVisualEvidence.length ? { visualEvidence: mediaPresentation.emittedVisualEvidence } : {}),
            ...(forceReinspect ? { visualForceRefresh: true } : {}),
          },
        };
      }
      const filePresentation = !isContinuation && media && content.format === "file" ? await presentFile(media.blobs, context.actorId, content) : null;
      if (filePresentation) return { content: filePresentation, details: { artifactId: revision.artifactId, revisionId: revision.revisionId } };
      const note = content.format === "media" && (content.mimeType === "video/mp4" || content.mimeType === "video/webm" || content.mimeType === "video/quicktime") && !input.frameTimesMs
        ? "（视频修订：给出 frameTimesMs 时间点后可抽取对应画面）" : "";
      const isPrivateEditPlan = content.format === "markdown" && (
        tools instanceof BusinessTools
          ? tools.isEditPlanRevision(revision.revisionId)
          : /选段第 \d+ 版，共 \d+ 段/.test(content.text)
      );
      return {
        content: [{ type: "text" as const, text: JSON.stringify(revision) + note }],
        details: { privateEditMedia: content.format === "subtitles" || isPrivateEditPlan, artifactId: revision.artifactId, revisionId: revision.revisionId },
      };
    },
  };

  const deliverArtifacts: ToolDefinition = {
    name: "deliver_artifacts",
    label: "交付本轮草稿",
    description: "交付 1-8 项草稿/修订到工作台（不等于确认，完成后停等）。revise 须先 read_artifact；视频用 reviewGroups 绑定事项与组，按需附 inputSources/reviewInputs/sections/local_output；采用原文用 confirm_review；勿用本工具替代校对字幕，先做配音请直走 prepare_production(kind=speech)。",
    parameters: schemaOf("ToolDelivery"),
    async execute(toolCallId, args) {
      const context = requireContext(holder, toolCallId);
      const receipt = await tools.deliverArtifacts(context, args as ToolDelivery);
      return {
        content: [{ type: "text" as const, text: `交付完成：${JSON.stringify(receipt)}` }],
        details: receipt,
      };
    },
  };

  const prepareProduction: ToolDefinition = {
    name: "prepare_production",
    label: "准备制作提案",
    description: "创建待确认制作提案（付费生成或新配音；纯本地合成走 render_project）。outputSlot 为字符串槽 ID（如 \"video\"/\"audio\"，非数字）。先做配音和同步字幕、先不渲染时直提 kind=speech；模型取自 mediaModels，点名传 user_named；Flow 禁附 render；最终视频带 workId/outputTarget 与已认可 reviewInputs。",
    parameters: schemaOf("ToolPrepareProposal"),
    async execute(toolCallId, args) {
      const context = requireContext(holder, toolCallId);
      const proposal = await tools.prepareProduction(context, args as ToolPrepareProposal);
      return {
        content: [{ type: "text" as const, text: `提案已准备：${JSON.stringify({ proposalId: proposal.id, digest: proposal.digest, state: proposal.state, expiresAt: proposal.expiresAt })}` }],
        details: { proposalId: proposal.id },
      };
    },
  };

  const publishProject: ToolDefinition = {
    name: "publish_project",
    label: "封存代码工程",
    description: "封存工作区工程文件与 entrypoint 为 project 修订（1-512 相对路径，禁引用 /skills，不渲染/不认可）；改版传 artifactId+baseRevisionId。",
    parameters: schemaOf("ToolPublishProject"),
    async execute(toolCallId, args) {
      const context = requireContext(holder, toolCallId);
      const revision = await tools.publishProject(context, args as ToolPublishProject);
      return {
        content: [{ type: "text" as const, text: `工程已封存：${JSON.stringify({ artifactId: revision.artifactId, revisionId: revision.revisionId, digest: revision.digest })}` }],
        details: { artifactId: revision.artifactId, revisionId: revision.revisionId },
      };
    },
  };

  const editVideo: ToolDefinition = {
    name: "edit_video", label: "剪辑现有素材",
    description: "剪辑已有素材（先 read_run 核准修订与参数；Flow 原片须用户另发消息或有效授权续剪许可，参考图/锁点切点勿擅改）：返修已有剪辑稿优先 patch(runId+baseRevisionId)，孤立 MP4 才传 workId+sourceVideo；硬切 endMs 左闭右开取 nextShotFirstFrameMs（勿用 targetLastFrameMs）；timeAnchors 用段内相对毫秒（0 起）；有可见文字/商标勿直接 flipHorizontal；audioProtection 仅护兼容音频直拷贝（视频仍全画面转码）；direct 直剪；recut 裁切；suggest/read/revise 选段。",
    parameters: schemaOf("ToolEditVideo"),
    async execute(toolCallId, args) {
      const result = await tools.editVideo(requireContext(holder, toolCallId), args as ToolEditVideo);
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
    },
  };
  const renderProject: ToolDefinition = {
    name: "render_project",
    label: "受理本地渲染",
    description: "提交已有素材或冻结工程做免费本地渲染（不建提案/不扣费；支持 code_project 与四种原生拼接）。outputSlot 为字符串槽 ID（如 \"video\"，非数字）。新建单操作 draft mixed_concat 时，target 写在 operations[0].target（group/item 均为 mode:\"create\"），operations[0].inputs 提供完整 artifactId/revisionId/digest，外层 inputSources 直接传 [] 由服务端自动派生（勿重复复制内层修订；仅附 message_text/已认可稿时才填入，其余场景须完整声明）。配音替换原对白或需口型段设 originalGain:0，明示保留或混音原声设正值。普通授权混剪可见真实画面后可直接调用本工具（服务端自动精修时间线/配乐/已认可字幕，draft 勿覆原片）。",
    parameters: schemaOf("ToolRenderProject"),
    prepareArguments: prepareRenderProjectArguments,
    async execute(toolCallId, args, signal) {
      const context = requireContext(holder, toolCallId);
      const receipt = tools instanceof BusinessTools
        ? await tools.renderProject(context, args as ToolRenderProject, undefined, undefined, signal)
        : await tools.renderProject(context, args as ToolRenderProject);
      return {
        content: [{ type: "text" as const, text: `本地渲染已受理：${JSON.stringify({ runId: receipt.run.id, state: receipt.run.state, reviewTargets: receipt.reviewTargets })}` }],
        details: { runId: receipt.run.id },
      };
    },
  };

  const readProposal: ToolDefinition = {
    name: "read_proposal",
    label: "读取制作提案",
    description: "读取当前会话提案的完整范围、输入绑定与报价有效期。",
    parameters: schemaOf("ToolReadProposal"),
    async execute(toolCallId, args) {
      const context = requireContext(holder, toolCallId);
      const proposal = await tools.readProposal(context, args as ToolReadProposal);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(proposal) }],
        details: { proposalId: proposal.id },
      };
    },
  };

  const INCOMPLETE_READ_RUN_STATES = new Set<string>(["queued", "running"]);
  const READ_RUN_SHORT_MARKER = '"unchangedInTurn":true';
  const turnReadRunCache = new Map<string, { fullText: string; polls: number }>();

  const isDedupEligibleIncompleteRun = (run: Run, continuity?: RunContinuityDetail): boolean => {
    if (!INCOMPLETE_READ_RUN_STATES.has(run.state)) return false;
    if (run.issue !== null || run.outputRevisions.length > 0 || run.operations.length === 0) return false;
    if (run.operations.some(op => !INCOMPLETE_READ_RUN_STATES.has(op.state) || op.media !== null)) return false;
    if (continuity) {
      if (
        continuity.preservedOutputs.length > 0
        || continuity.qualityWarnings.length > 0
        || continuity.editableTimeline.available
        || continuity.replaceableGaps.some(gap => Boolean(gap.issueCode || gap.issueMessage))
      ) {
        return false;
      }
      if (continuity.operationOutputs.some(op =>
        !INCOMPLETE_READ_RUN_STATES.has(op.state)
        || op.artifactId !== null
        || op.revisionId !== null
        || op.blobId !== null
        || Boolean(op.issueCode)
        || Boolean(op.issueMessage)
        || Boolean(op.qcWarnings?.length),
      )) {
        return false;
      }
    }
    return true;
  };

  const inspectLiveTurnReadRun = (
    extCtx: ExtensionToolContext | undefined,
    runId: string,
  ): { available: true; lastFullText: string | null; pollsSinceFull: number } | { available: false } => {
    const sm = extCtx?.sessionManager;
    if (!sm) return { available: false };
    try {
      const projection = sm.buildSessionProjection();
      const messages = projection.messages as ReadonlyArray<{
        role?: string;
        customType?: string;
        isError?: boolean;
        toolName?: string;
        details?: unknown;
        content?: unknown;
      }>;
      const start = findCurrentTurnStartIndex(messages);
      if (start < 0) return { available: true, lastFullText: null, pollsSinceFull: 0 };
      let lastFullText: string | null = null;
      let pollsSinceFull = 0;
      for (let i = start; i < messages.length; i++) {
        const msg = messages[i];
        if (!msg || msg.role !== "toolResult" || msg.isError || msg.toolName !== "read_run" || !Array.isArray(msg.content)) {
          continue;
        }
        const detailRunId = msg.details && typeof msg.details === "object" && !Array.isArray(msg.details)
          ? (msg.details as { runId?: unknown }).runId
          : undefined;
        if (detailRunId !== runId) continue;
        const textBlock = msg.content.find(
          (b): b is { type: "text"; text: string } =>
            Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string"),
        );
        if (!textBlock) continue;
        if (textBlock.text.includes(READ_RUN_SHORT_MARKER)) {
          if (lastFullText !== null) pollsSinceFull += 1;
        } else {
          lastFullText = textBlock.text;
          pollsSinceFull = 1;
        }
      }
      return { available: true, lastFullText, pollsSinceFull };
    } catch {
      return { available: false };
    }
  };

  const formatUnchangedIncompleteReadRun = (
    run: Run,
    pollCount: number,
    waitInfo?: { wokeBy: "changed" | "steer" | "stopped" | "lease_lost" | "timeout" | "ineligible"; waitedMs: number },
  ): string => {
    const doneOps = run.operations.filter(op => op.state === "succeeded").length;
    const opStates = run.operations.map(op => `${op.operationId}:${op.state}`).join(", ");
    const note = waitInfo?.wokeBy === "steer"
      ? "同轮收到新的用户插话，已立即结束等待；该运行仍未完成且状态无变化。未完成前严禁宣称已完成或已交付，请先响应用户插话并如实说明后台仍在处理中。"
      : waitInfo?.wokeBy === "lease_lost"
        ? "后台执行租约已释放或过期，该运行状态尚未终结且无新增进展；无可保证的续办确认前严禁宣称已完成或已交付，请如实向用户说明当前状态。"
        : "同轮重复查询，运行状态与完整详情无变化且仍未完成；本轮无需再查 read_run。后台仍在处理中，未完成前严禁宣称已完成或已交付，请直接告知用户正在后台处理并等待完成。";
    return JSON.stringify({
      unchangedInTurn: true,
      runId: run.id,
      title: run.title,
      state: run.state,
      revision: run.revision,
      progress: `${doneOps}/${run.operations.length} 完成（${opStates}）`,
      pollCount,
      ...(waitInfo && waitInfo.wokeBy !== "ineligible" ? { wakeReason: waitInfo.wokeBy, waitedMs: waitInfo.waitedMs } : {}),
      note,
    });
  };

  const readRun: ToolDefinition = {
    name: "read_run",
    label: "读取制作运行",
    description: "读取制作运行的状态、issue、输入输出、费用、实测宽高时长与可编辑时间线（continuity）。汇报或续改前先读；未完成运行同轮无需重复轮询。",
    parameters: schemaOf("ToolReadRun"),
    async execute(toolCallId, args, signal, _onUpdate, extCtx) {
      // 每次依法执行请求、续剪与会话范围校验，不在鉴权前短路。
      const context = requireContext(holder, toolCallId);
      const run = await tools.readRun(context, args as ToolReadRun);
      const continuity = tools instanceof BusinessTools ? tools.readRunContinuity(context, run.id) : undefined;
      const fullText = JSON.stringify(continuity ? { ...run, continuity } : run);

      const inDeliveryQc = isDeliveryQcContinuation(holder.current?.continuation);
      const isOwnLocalIncomplete =
        !inDeliveryQc
        && INCOMPLETE_READ_RUN_STATES.has(run.state)
        && run.issue === null
        && tools instanceof BusinessTools
        && tools.isOwnInTurnLocalRenderRun(context, run.id);
      const eligible = !inDeliveryQc && (isDedupEligibleIncompleteRun(run, continuity) || isOwnLocalIncomplete);
      const cacheKey = `${context.requestId}\0${context.actionSourceMessageId}\0${run.id}`;

      if (!eligible) {
        turnReadRunCache.delete(cacheKey);
        return {
          content: [{ type: "text" as const, text: fullText }],
          details: { runId: run.id },
        };
      }

      const live = inspectLiveTurnReadRun(extCtx, run.id);
      let isRepeatUnchanged = false;
      let nextPollCount = 1;
      if (live.available) {
        if (live.lastFullText === fullText) {
          isRepeatUnchanged = true;
          nextPollCount = live.pollsSinceFull + 1;
        }
      } else {
        const prev = turnReadRunCache.get(cacheKey);
        if (prev && prev.fullText === fullText) {
          isRepeatUnchanged = true;
          prev.polls += 1;
          nextPollCount = prev.polls;
        } else {
          if (turnReadRunCache.size >= 64) {
            const oldest = turnReadRunCache.keys().next().value;
            if (oldest !== undefined) turnReadRunCache.delete(oldest);
          }
          turnReadRunCache.set(cacheKey, { fullText, polls: 1 });
        }
      }

      // 首读始终立即返回完整快照；仅本轮自己已受理且仍未完成的本地渲染在重复未变时接入既有事件有界短等。
      if (!isRepeatUnchanged) {
        return {
          content: [{ type: "text" as const, text: fullText }],
          details: { runId: run.id },
        };
      }

      const waiter = isOwnLocalIncomplete ? holder.current?.waitForLocalRenderRunChange : undefined;
      if (waiter && tools instanceof BusinessTools) {
        const waited = await waiter({
          runId: run.id,
          hasChanged: () => {
            try {
              const latestFull = tools.readRunFullTextForEventCheck(context, run.id);
              return latestFull === null || latestFull !== fullText;
            } catch {
              return true;
            }
          },
          ...(signal ? { signal } : {}),
        });

        // 任何唤醒原因（进展/终态/暂停/steer/lease丢失/短等超时）后均重新校验请求、epoch、续剪与会话授权。
        const postContext = requireContext(holder, toolCallId);
        if (
          postContext.requestId !== context.requestId
          || postContext.executionEpoch !== context.executionEpoch
          || postContext.actorId !== context.actorId
          || postContext.conversationId !== context.conversationId
        ) {
          throw new AgentToolError("REQUEST_NOT_RUNNING", "请求已结束或执行租约已变更，工具调用不再生效。");
        }
        const latestRun = await tools.readRun(postContext, args as ToolReadRun);
        const latestContinuity = tools.readRunContinuity(postContext, latestRun.id);
        const latestFullText = JSON.stringify({ ...latestRun, continuity: latestContinuity });
        if (latestFullText !== fullText) {
          if (!live.available) {
            if (!INCOMPLETE_READ_RUN_STATES.has(latestRun.state) || latestRun.issue !== null) {
              turnReadRunCache.delete(cacheKey);
            } else {
              turnReadRunCache.set(cacheKey, { fullText: latestFullText, polls: 1 });
            }
          }
          return {
            content: [{ type: "text" as const, text: latestFullText }],
            details: { runId: latestRun.id },
          };
        }

        return {
          content: [{ type: "text" as const, text: formatUnchangedIncompleteReadRun(latestRun, nextPollCount, waited) }],
          details: { runId: latestRun.id },
        };
      }

      return {
        content: [{ type: "text" as const, text: formatUnchangedIncompleteReadRun(run, nextPollCount) }],
        details: { runId: run.id },
      };
    },
  };

  const listProduction: ToolDefinition = {
    name: "list_production",
    label: "列出制作索引",
    description: "分页列出当前会话 proposals/runs（默认 10 条，可用 nextCursor 翻页）。",
    parameters: schemaOf("ToolListProduction"),
    async execute(toolCallId, args) {
      const context = requireContext(holder, toolCallId);
      const page = await tools.listProduction(context, args as ToolListProduction);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(page) }],
        details: { kind: page.kind, count: page.items.length, nextCursor: page.nextCursor },
      };
    },
  };

  const listLibraryAssets: ToolDefinition = {
    name: "list_library_assets",
    label: "查找作品库素材",
    description: "只读检索当前账号作品库素材元数据（无像素字节，不入会话不授外发/付费权）；明确复用且唯一命中改用 import_library_asset。",
    parameters: schemaOf("ToolListLibraryAssets"),
    async execute(toolCallId, args) {
      const context = requireContext(holder, toolCallId);
      const result = await tools.listLibraryAssets(context, (args ?? {}) as ToolListLibraryAssets);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
        details: { count: result.items.length, totalMatched: result.totalMatched },
      };
    },
  };

  const importLibraryAsset: ToolDefinition = {
    name: "import_library_asset",
    label: "本地复用作品库素材",
    description: "本轮明确复用唯一素材或授权比对同源有限备选时，本地以 library_import 引入（免抄 ID，可幂等，不授外发/付费权，保留 Flow 边界；接续禁用；真歧义/跨作品拒绝）。",
    parameters: Type.Unsafe<LocalLibraryReuseInput>({
      type: "object",
      additionalProperties: false,
      $defs: { Id: { type: "string", minLength: 1, maxLength: 64 } },
      properties: {
        ref: {
          anyOf: [
            { type: "object", additionalProperties: false, required: ["kind", "artifactId", "revisionId"], properties: { kind: { const: "artifact_revision" }, artifactId: { $ref: "#/$defs/Id" }, revisionId: { $ref: "#/$defs/Id" } } },
            { type: "object", additionalProperties: false, required: ["kind", "runId", "operationId", "attemptId", "blobId"], properties: { kind: { const: "attempt_output" }, runId: { $ref: "#/$defs/Id" }, operationId: { $ref: "#/$defs/Id" }, attemptId: { $ref: "#/$defs/Id" }, blobId: { $ref: "#/$defs/Id" } } },
            { type: "object", additionalProperties: false, required: ["kind", "runId", "operationId", "blobId"], properties: { kind: { const: "operation_output" }, runId: { $ref: "#/$defs/Id" }, operationId: { $ref: "#/$defs/Id" }, blobId: { $ref: "#/$defs/Id" } } },
          ],
        },
        query: { type: "string", minLength: 1, maxLength: 120 },
        mediaKind: { type: "string", enum: ["video", "audio", "image"] },
        sourceCategory: { type: "string", enum: ["flow", "colab", "generated", "upload", "stock"] },
        dateRange: { type: "string", enum: ["all", "today", "yesterday", "last_7_days", "last_30_days"] },
        versionLabel: { type: "string", minLength: 1, maxLength: 32 },
        workId: { anyOf: [{ $ref: "#/$defs/Id" }, { type: "null" }] },
      },
    }),
    async execute(toolCallId, args) {
      const context = requireContext(holder, toolCallId);
      if (!(tools instanceof BusinessTools)) {
        throw new AgentToolError("CAPABILITY_UNAVAILABLE", "当前工具层未启用作品库本地复用。");
      }
      const result = await tools.importLibraryAsset(context, (args ?? {}) as LocalLibraryReuseInput, {
        activeWorkId: holder.current?.activatedWorkId ?? null,
      });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
        details: {
          imported: result.imported,
          reusedExisting: result.reusedExisting,
          artifactId: result.artifactId,
          revisionId: result.revisionId,
          blobId: result.blobId,
          flowRawOrigin: result.permissions.flowRawOrigin,
        },
      };
    },
  };

  const searchMaterials: ToolDefinition = {
    name: "search_materials",
    label: "搜索免费素材",
    description: "搜索已启用免费图/视/音乐（limit 1-10，指定来源不暗换，按批次存库；为视频找素材带 workId）。",
    parameters: schemaOf("ToolSearchMaterials"),
    async execute(toolCallId, args, signal) {
      const context = requireContext(holder, toolCallId);
      const input = args as ToolSearchMaterials;
      const result = await tools.searchMaterials(context, input, signal);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
        details: { kind: input.kind, count: result.results.length, batchId: result.batchId },
      };
    },
  };

  const readMaterialBatch: ToolDefinition = {
    name: "read_material_batch",
    label: "读取素材批次",
    description: "按 batchId 读回原搜索批次候选顺序，不按最近搜索猜。",
    parameters: schemaOf("ToolReadMaterialBatch"),
    async execute(toolCallId, args) {
      const context = requireContext(holder, toolCallId);
      const batch = await tools.readMaterialBatch(context, args as ToolReadMaterialBatch);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(batch) }],
        details: { batchId: batch.batchId, count: batch.results.length },
      };
    },
  };

  const startWork: ToolDefinition = {
    name: "start_work",
    label: "开始视频创作",
    description: "明确要做视频时建事项（可附 adoptContent 采用独立脚本或消息原文；adoptContent.kind=\"message_text\" 只可逐字采用一整条消息原文，含任务要求的局部脚本勿采用）。",
    parameters: schemaOf("ToolStartWork"),
    async execute(toolCallId, args) {
      const context = requireContext(holder, toolCallId);
      const work = await tools.startWork(context, args as ToolStartWork);
      if (holder.current) holder.current.activatedWorkId = work.id;
      // §11.7 来源6/7：作品明确后立即把已发送选材原字节准备到其输入位置（含“先发送选材、本消息才 start_work”）。
      if (libraryInputs) await libraryInputs.ensure(context.actorId, context.conversationId, work.id);
      return { content: [{ type: "text" as const, text: JSON.stringify(work) }], details: { workId: work.id } };
    },
  };

  const readWork: ToolDefinition = {
    name: "read_work",
    label: "读取视频创作状态",
    description: "读取作品审阅组、主稿/认可与意见；切换当前作品传 activate: true。",
    parameters: schemaOf("ToolReadWork"),
    async execute(toolCallId, args) {
      const context = requireContext(holder, toolCallId);
      const input = args as ToolReadWork;
      const work = await tools.readWork(context, input);
      if (input.activate && holder.current && !holder.current.continuation) {
        holder.current.activatedWorkId = work.id;
        // §11.7 来源7：显式切换作品后按新目标准备输入；默认只读 read_work 不写入。
        if (libraryInputs) await libraryInputs.ensure(context.actorId, context.conversationId, work.id);
      }
      // 仅在该作品存在创作记忆时附带完整持久化记忆，供主动注入明示省略后取回全文。
      const directorMemory = tools instanceof BusinessTools ? tools.readWorkDirectorMemory(context, work.id) : null;
      return {
        content: [{ type: "text" as const, text: JSON.stringify(directorMemory ? { ...work, directorMemory } : work) }],
        details: { workId: work.id, groups: work.reviewGroups.length, feedback: work.relatedFeedback.length },
      };
    },
  };

  const confirmReview: ToolDefinition = {
    name: "confirm_review",
    label: "记录审阅认可",
    description: "记录用户本轮明确认可（approve/approve_and_continue/finalize_video/standalone_artifact/adopt_preview），不受理制作不代决定。",
    parameters: schemaOf("ToolConfirmReview"),
    async execute(toolCallId, args) {
      const context = requireContext(holder, toolCallId);
      const result = await tools.confirmReview(context, args as ToolConfirmReview);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }], details: "kind" in result
        ? { artifactId: result.artifact.id, confirmationId: result.confirmationId }
        : { workId: result.id } };
    },
  };

  const recordWorkFeedback: ToolDefinition = {
    name: "record_work_feedback",
    label: "记录稿件意见",
    description: "将用户对稿件/成片/片段的修改意见关联到准确修订（聊天原文传 null），不改原稿。传 segment 时 segmentId 仅能取自 read_run 实际 run.segments，严禁用时间线 segmentId 猜测，无匹配则省略 segment。",
    parameters: schemaOf("ToolRecordWorkFeedback"),
    async execute(toolCallId, args) {
      const context = requireContext(holder, toolCallId);
      const receipt = await tools.recordWorkFeedback(context, args as ToolRecordWorkFeedback);
      return { content: [{ type: "text" as const, text: JSON.stringify(receipt) }], details: { messageId: receipt.messageId } };
    },
  };

  const readTrends: ToolDefinition = {
    name: "read_trends",
    label: "查看平台榜单",
    description: `查 NewsNow 选题榜（${Object.entries(VIDEO_TOPIC_CHARTS).map(([id, label]) => `${label}=${id}`).join("、")}）或热门配乐榜（musicChart=douyin-music|tiktok-sounds，无使用许可），limit 1–20。`,
    parameters: schemaOf("ToolReadTrends"),
    async execute(toolCallId, args, signal) {
      const context = requireContext(holder, toolCallId);
      const result = await tools.readTrends(context, args as ToolReadTrends, signal);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
        details: { sources: result.sources.length, topics: result.topics.length },
      };
    },
  };

  const emitDownloadProgress = (
    onUpdate: ((partialResult: { content: []; details: { downloadProgress: { receivedBytes: number; totalBytes?: number } } }) => void) | undefined,
    receivedBytes: number,
    totalBytes?: number,
  ): void => {
    if (!onUpdate) return;
    const received = Math.max(0, Math.floor(receivedBytes));
    const hasTotal = typeof totalBytes === "number" && Number.isFinite(totalBytes) && totalBytes > 0;
    onUpdate({
      content: [],
      details: {
        downloadProgress: hasTotal
          ? { receivedBytes: received, totalBytes: Math.floor(totalBytes) }
          : { receivedBytes: received },
      },
    });
  };

  const formatSubtitleToolResult = (context: RequestContext, result: SubtitleReceipt) => {
    const liveStatus = tools.inspectSubtitleDeliveryStatus?.(context, result) ?? null;
    const committedCueCount = result.cueCount ?? liveStatus?.cueCount ?? null;
    const hasCalibrationWarning = Boolean(liveStatus?.reviewNotice);
    const versionFact = (revNo: number, count: number | null) =>
      count !== null ? `v${revNo}（共 ${count} 条）` : `v${revNo} `;

    let nextStep: string;
    let currentCueCountForPayload: number | null = null;
    if (!liveStatus) {
      // 无实时审阅状态时仅陈述回执已知事实，不猜数也不重复工作台操作文案。
      nextStep = `字幕 ${versionFact(result.revisionNumber, committedCueCount)}已提交。`;
    } else {
      // 已有新版草稿时严禁把旧版条数回填到新版；仅使用新版自身核实条数。
      currentCueCountForPayload = liveStatus.supersededByNewerDraft
        ? liveStatus.currentCueCount
        : (liveStatus.currentCueCount ?? committedCueCount);
      const currentLabel = versionFact(liveStatus.currentRevisionNumber, currentCueCountForPayload);
      const stateText = liveStatus.reviewState === "superseded_approved"
        ? `工作台当前字幕已更新并认可为 ${currentLabel.trimEnd()}，原 v${liveStatus.revisionNumber} 已被替代`
        : liveStatus.reviewState === "superseded_pending"
          ? `工作台当前已有更新版字幕草稿 ${currentLabel}待审，原 v${liveStatus.revisionNumber} 已被替代`
          : liveStatus.reviewState === "approved"
            ? `字幕 ${currentLabel}已在工作台认可`
            : liveStatus.reviewState === "standalone"
              ? `字幕 ${currentLabel}已生成`
              : liveStatus.manualPreserved
                ? `已保留用户校对字幕草稿 ${currentLabel.trimEnd()}，当前待审`
                : `字幕 ${currentLabel}已生成，当前待审`;
      const extraFacts: string[] = [];
      if (liveStatus.otherPendingCount > 0) {
        extraFacts.push(`同作品另有 ${liveStatus.otherPendingCount} 项待审`);
      }
      if (hasCalibrationWarning) {
        extraFacts.push("附带配音字幕校对提示");
      }
      nextStep = extraFacts.length > 0 ? `${stateText}；${extraFacts.join("，")}。` : `${stateText}。`;
    }

    const payload = {
      ...result,
      ...(committedCueCount !== null && result.cueCount === undefined ? { cueCount: committedCueCount } : {}),
      ...(liveStatus ? {
        reviewStatus: {
          reviewState: liveStatus.reviewState,
          currentRevisionId: liveStatus.currentRevisionId,
          currentRevisionNumber: liveStatus.currentRevisionNumber,
          currentCueCount: currentCueCountForPayload,
          supersededByNewerDraft: liveStatus.supersededByNewerDraft,
          approvedRevisionNumber: liveStatus.approvedRevisionNumber,
          manualPreserved: liveStatus.manualPreserved,
          alignment: liveStatus.alignment,
          // 仅传布尔风险标记，严禁将可能包含原声数字/转写摘录的 reviewNotice 原文泄漏给模型。
          hasCalibrationWarning,
          otherPendingCount: liveStatus.otherPendingCount,
        },
      } : {}),
      nextStep,
    };
    return { content: [{ type: "text" as const, text: JSON.stringify(payload) }], details: result };
  };

  const importMaterial: ToolDefinition = {
    name: "import_material",
    label: "采用候选素材",
    description: "采用本会话原批次 candidateId 并登记来源（重复复用原文件；为视频采用带 workId；FreeToUse 仅个人 UGC 传 personal_social_ugc）。",
    parameters: schemaOf("ToolImportMaterial"),
    async execute(toolCallId, args, signal, onUpdate) {
      const context = requireContext(holder, toolCallId);
      const result = await tools.importMaterial(context, args as ToolImportMaterial, signal, (receivedBytes, totalBytes) => {
        emitDownloadProgress(onUpdate, receivedBytes, totalBytes);
      });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
        details: { blobId: result.blobId, provenance: result.provenance },
      };
    },
  };

  const createSubtitles: ToolDefinition = {
    name: "create_subtitles",
    label: "生成字幕",
    description: "从本作品的配音或原声视频生成带时间码的字幕稿，交给用户校对与认可（自动读取本轮原用户消息明确指定的单句字幕原文，勿传自由文本；勿用 deliver_artifacts 替代校对字幕）。引导用户以工作台当前审阅状态为准：按需点「校对字幕」修改保存并点「认可 vN」，不要点名旧版或催促重复认可；其他待审项优先，处理中无需重复提交，空闲且确需继续时可点「用这版字幕继续制作」或在对话中明确要求出片（不保证总有按钮，勿编造「确认并继续」）。",
    parameters: schemaOf("ToolCreateSubtitles"),
    async execute(toolCallId, args, signal) {
      const context = requireContext(holder, toolCallId);
      const result = await tools.createSubtitles(context, args as ToolCreateSubtitles, signal);
      return formatSubtitleToolResult(context, result);
    },
  };

  // 按真实装配条件注册两个收窄快捷内部工具（默认非活跃，仅在对应快捷轮由 executor 激活）。
  const subtitleFromUpload: ToolDefinition | null = tools instanceof BusinessTools && tools.canUseSubtitleFromUpload()
    ? {
      name: SUBTITLE_FROM_UPLOAD_TOOL_NAME,
      label: "单上传生成字幕",
      description: "基于本轮已验证的唯一上传音频或有声视频创建新作品并生成带时间码字幕草稿交给用户校对（来源由服务端绑定，不接受任意 workId 或资源引用）。",
      defaultActive: false,
      parameters: Type.Object({
        title: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
        stylePreset: Type.Optional(stringEnum(["clean_bottom", "social_pop_center", "cinema_bilingual"])),
      }, { additionalProperties: false }),
      async execute(toolCallId, args, signal) {
        const context = requireContext(holder, toolCallId);
        const result = await tools.subtitleFromUpload(context, (args ?? {}) as ToolSubtitleFromUpload, signal);
        if (holder.current && result.workId) holder.current.activatedWorkId = result.workId;
        if (libraryInputs && result.workId) await libraryInputs.ensure(context.actorId, context.conversationId, result.workId);
        return formatSubtitleToolResult(context, result);
      },
    }
    : null;

  const composeSubtitledAudio: ToolDefinition | null = tools instanceof BusinessTools && tools.canUseComposeSubtitledAudio()
    ? {
      name: COMPOSE_SUBTITLED_AUDIO_TOOL_NAME,
      label: "导入免费素材并合成字幕成片",
      description: `导入本轮 search_materials 返回的 1–${MAX_COMPOSE_SUBTITLED_AUDIO_CANDIDATES} 个免费视频 candidateIds，并与当前已认可精确版本字幕及原上传音频按 1x 匀速本地混剪成片（受原渲染 24 输入槽限制，原声音轨占 1 槽；来源与修订由服务端实时核验，不接受任意 workId/修订/URL；时长不足时明确报错供重选）。`,
      defaultActive: false,
      parameters: Type.Object({
        candidateIds: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
          minItems: 1,
          maxItems: MAX_COMPOSE_SUBTITLED_AUDIO_CANDIDATES,
        }),
        title: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
        fitMode: Type.Optional(stringEnum(["cover_crop", "contain_pad", "blur_backdrop"])),
        subtitleMode: Type.Optional(stringEnum(["burn_in", "soft"])),
      }, { additionalProperties: false }),
      async execute(toolCallId, args, signal, onUpdate) {
        const context = requireContext(holder, toolCallId);
        const receipt = await tools.composeSubtitledAudio(
          context,
          args as ToolComposeSubtitledAudio,
          signal,
          (receivedBytes, totalBytes) => emitDownloadProgress(onUpdate, receivedBytes, totalBytes),
        );
        return {
          content: [{ type: "text" as const, text: `本地渲染已受理：${JSON.stringify({ runId: receipt.run.id, state: receipt.run.state, reviewTargets: receipt.reviewTargets })}` }],
          details: { runId: receipt.run.id },
        };
      },
    }
    : null;
  const dubFree: ToolDefinition = {
    name: "dub_free",
    label: "免费配音",
    description: "仅离线无确认池直调 Edge 配音；常规请走 prepare_production kind=speech。",
    parameters: schemaOf("ToolDubFree"),
    async execute(toolCallId, args, signal) {
      const context = requireContext(holder, toolCallId);
      const result = await tools.dubFree(context, args as ToolDubFree, signal);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
        details: { artifactId: result.artifactId, revisionId: result.revisionId },
      };
    },
  };

  const updateWorkMemory: ToolDefinition = {
    name: "update_work_memory",
    label: "更新作品创作记忆",
    description: "按 workId 维护创作约束/衣着/对白/镜头来源与小样状态，以及需跨轮留痕的真实淘汰/补镜缺口/改判/锁点（shotDecisions，默认 merge，禁跨作品）；普通授权直剪服务端已自动记录取帧收据，无需为抄收据机械调用。",
    parameters: compactSchemaDefs(Type.Object({
      workId: Type.String({ minLength: 1, maxLength: 64 }),
      mode: Type.Optional(stringEnum(["merge", "replace"])),
      goal: Type.Optional(Type.Object({
        targetDurationSeconds: Type.Optional(Type.Union([Type.Number({ exclusiveMinimum: 0 }), Type.Null()])),
        aspectRatio: Type.Optional(nullableStringEnum(["16:9", "9:16", "1:1"])),
        audioPreference: Type.Optional(Type.Union([Type.String(), Type.Null()])),
        notes: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      })),
      characters: Type.Optional(Type.Array(Type.Object({
        name: Type.String({ minLength: 1 }),
        wardrobe: Type.String({ minLength: 1 }),
        appearance: Type.Optional(Type.String()),
        referenceArtifactId: Type.Optional(Type.String({ maxLength: 64 })),
        referenceRevisionId: Type.Optional(Type.String({ maxLength: 64 })),
      }))),
      dialogues: Type.Optional(Type.Array(Type.Object({
        shotLabel: Type.Optional(Type.String()),
        speaker: Type.Optional(Type.String()),
        line: Type.String({ minLength: 1 }),
      }))),
      shots: Type.Optional(Type.Array(Type.Object({
        label: Type.String({ minLength: 1 }),
        durationSeconds: Type.Number({ exclusiveMinimum: 0 }),
        sourceKind: stringEnum(["existing", "free_stock", "generated", "gap"]),
        notes: Type.Optional(Type.String()),
      }))),
      constraints: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
      referenceSamples: Type.Optional(Type.Array(Type.Object({
        referenceKey: Type.String({ minLength: 1, maxLength: 120 }),
        riskNote: Type.String({ minLength: 1 }),
        sampleProposalId: Type.Optional(Type.Union([Type.String({ maxLength: 64 }), Type.Null()])),
        sampleRunId: Type.Optional(Type.Union([Type.String({ maxLength: 64 }), Type.Null()])),
        status: stringEnum(["pending_sample", "sample_ready", "approved"]),
      }))),
      shotDecisions: Type.Optional(Type.Array(Type.Object({
        shotLabel: Type.String({ minLength: 1, maxLength: 80 }),
        receiptId: Type.String({ minLength: 1, maxLength: 96 }),
        artifactId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        revisionId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        blobId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        digest: Type.String({ minLength: 1, maxLength: 128 }),
        checkedTimesMs: Type.Array(Type.Integer({ minimum: 0, maximum: 86_400_000 }), { maxItems: 16 }),
        verdict: stringEnum(["selected", "rejected", "needs_replenishment", "unverifiable"]),
        issues: Type.Optional(Type.Array(stringEnum([
          "wrong_person",
          "wrong_wardrobe",
          "motion_discontinuity",
          "stale_dialogue",
          "missing_shot",
          "visual_defect",
          "unverifiable",
        ]), { maxItems: 7 })),
        rationale: Type.String({ minLength: 1, maxLength: 400 }),
        replacedFromRevisionId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        startMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 86_400_000 })),
        endMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 86_400_000 })),
        lockCut: Type.Optional(Type.Boolean()),
      }))),
    }), false),
    async execute(toolCallId, args) {
      const context = requireContext(holder, toolCallId);
      if (!(tools instanceof BusinessTools)) {
        throw new AgentToolError("CAPABILITY_UNAVAILABLE", "当前工具层未启用作品创作记忆。");
      }
      const saved = await tools.updateWorkMemory(context, args as DirectorWorkMemoryPatch);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(saved) }],
        details: { workId: saved.workId, revision: saved.revision },
      };
    },
  };

  const captureVideoFrame: ToolDefinition = {
    name: "capture_video_frame",
    label: "截取视频静态帧",
    description: "按用户明确指定的时刻本地截 PNG 存作参考/首尾帧素材（不外发）。",
    parameters: Type.Object({
      artifactId: Type.String({ minLength: 1, maxLength: 64 }),
      revisionId: Type.String({ minLength: 1, maxLength: 64 }),
      timeMs: Type.Integer({ minimum: 0, maximum: 86_400_000 }),
      title: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
      workId: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 64 }), Type.Null()])),
    }),
    async execute(toolCallId, args, signal) {
      const context = requireContext(holder, toolCallId);
      if (!(tools instanceof BusinessTools)) {
        throw new AgentToolError("CAPABILITY_UNAVAILABLE", "当前工具层未启用本地视频截帧。");
      }
      const snapshot = await tools.captureVideoFrame(context, args as CaptureVideoFrameInput, signal);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(snapshot) }],
        details: { artifactId: snapshot.artifactId, revisionId: snapshot.revisionId, blobId: snapshot.blobId, outboundSent: false },
      };
    },
  };

  const reviewMedia: ToolDefinition = {
    name: "review_media",
    label: "本机审片诊断",
    description: "本机 FFmpeg 诊断黑帧/冻结/静音/重复画面/声画动作风险并列底稿与备选；仅本轮授权核对对白/字幕时开 includeAsr 返分句与词界锚点（不外发帧、不冒称听音/认证唇音）。",
    parameters: Type.Object({
      artifactId: Type.String({ minLength: 1, maxLength: 64 }),
      revisionId: Type.String({ minLength: 1, maxLength: 64 }),
      workId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      rangeMs: Type.Optional(Type.Object({
        startMs: Type.Integer({ minimum: 0, maximum: 86_400_000 }),
        endMs: Type.Integer({ minimum: 1, maximum: 86_400_000 }),
      })),
      includeAsr: Type.Optional(Type.Boolean()),
      referenceText: Type.Optional(Type.String({ minLength: 1, maxLength: 8000 })),
    }),
    async execute(toolCallId, args, signal) {
      const context = requireContext(holder, toolCallId);
      if (!(tools instanceof BusinessTools)) {
        throw new AgentToolError("CAPABILITY_UNAVAILABLE", "当前工具层未启用本机审片诊断。");
      }
      const { result, privateEditMedia } = await tools.reviewMedia(context, args as ReviewMediaInput, signal);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
        details: {
          artifactId: result.artifactId,
          revisionId: result.revisionId,
          privateEditMedia,
          issueCount: result.issues.length,
          speechStatus: result.speech.status,
        },
      };
    },
  };

  const planMixedCutTool: ToolDefinition | null = tools instanceof BusinessTools && tools.canUseMixedCutPlanner()
    ? {
      name: "plan_mixed_cut",
      label: "规划混剪口型与节奏",
      description: "只读测算源音/配音对齐、cutawayInputs 遮剪同源跳剪、短尾与空镜有效窗及已认可字幕偏移（不造片、不改字幕轨）。普通授权混剪可见真实画面后可直接调 render_project；仅需先看方案、显式 cutawayInputs 遮剪或预检替代方案时调用。",
      parameters: compactSchemaDefs(Type.Object({
        workId: Type.String({ minLength: 1, maxLength: 64 }),
        inputs: Type.Array(
          Type.Union([
            Type.Object({
              kind: stringEnum(["artifact_revision"]),
              artifactId: Type.String({ minLength: 1, maxLength: 64 }),
              revisionId: Type.String({ minLength: 1, maxLength: 64 }),
              digest: Type.String({ minLength: 1, maxLength: 64 }),
            }, { additionalProperties: false }),
            Type.Object({
              kind: stringEnum(["blob"]),
              blobId: Type.String({ minLength: 1, maxLength: 64 }),
              digest: Type.String({ minLength: 1, maxLength: 64 }),
            }, { additionalProperties: false }),
          ]),
          { minItems: 1, maxItems: 24 },
        ),
        cutawayInputs: Type.Optional(Type.Array(
          Type.Union([
            Type.Object({
              kind: stringEnum(["artifact_revision"]),
              artifactId: Type.String({ minLength: 1, maxLength: 64 }),
              revisionId: Type.String({ minLength: 1, maxLength: 64 }),
              digest: Type.String({ minLength: 1, maxLength: 64 }),
            }, { additionalProperties: false }),
            Type.Object({
              kind: stringEnum(["blob"]),
              blobId: Type.String({ minLength: 1, maxLength: 64 }),
              digest: Type.String({ minLength: 1, maxLength: 64 }),
            }, { additionalProperties: false }),
          ]),
          { minItems: 1, maxItems: 12 },
        )),
        segments: Type.Array(
          Type.Union([
            Type.Object({
              kind: stringEnum(["video"]),
              inputSlot: Type.Integer({ minimum: 0, maximum: 23 }),
              startMs: Type.Integer({ minimum: 0, maximum: 86_400_000 }),
              durationMs: Type.Integer({ minimum: 1, maximum: 120_000 }),
              originalGain: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
              fitMode: Type.Optional(stringEnum(["cover_crop", "contain_pad", "blur_backdrop"])),
              pictureSource: Type.Optional(Type.Object({
                inputSlot: Type.Integer({ minimum: 0, maximum: 23 }),
                startMs: Type.Integer({ minimum: 0, maximum: 86_400_000 }),
              }, { additionalProperties: false })),
              framing: Type.Optional(stringEnum(["tight_upper", "tight_center", "tight_left", "tight_right"])),
              timeAnchors: Type.Optional(Type.Array(Type.Object({
                sourceMs: Type.Integer({ minimum: 0, maximum: 120_000 }),
                targetMs: Type.Integer({ minimum: 0, maximum: 120_000 }),
              }, { additionalProperties: false }), { minItems: 2, maxItems: 16 })),
              flipHorizontal: Type.Optional(Type.Boolean()),
              lockCut: Type.Optional(Type.Boolean()),
            }, { additionalProperties: false }),
            Type.Object({
              kind: stringEnum(["image"]),
              inputSlot: Type.Integer({ minimum: 0, maximum: 23 }),
              durationMs: Type.Integer({ minimum: 1, maximum: 120_000 }),
              fitMode: Type.Optional(stringEnum(["cover_crop", "contain_pad", "blur_backdrop"])),
              kenBurns: Type.Optional(stringEnum(["none", "zoom_in", "zoom_out", "pan"])),
              flipHorizontal: Type.Optional(Type.Boolean()),
              lockCut: Type.Optional(Type.Boolean()),
            }, { additionalProperties: false }),
          ]),
          { minItems: 1, maxItems: 24 },
        ),
        segmentIds: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { minItems: 1, maxItems: 24 })),
        narration: Type.Optional(Type.Object({
          inputSlot: Type.Integer({ minimum: 0, maximum: 23 }),
          timelineStartMs: Type.Integer({ minimum: 0, maximum: 120_000 }),
          gain: Type.Number({ minimum: 0, maximum: 1 }),
        }, { additionalProperties: false })),
        subtitles: Type.Optional(Type.Object({
          track: Type.Object({
            artifactId: Type.String({ minLength: 1, maxLength: 64 }),
            revisionId: Type.String({ minLength: 1, maxLength: 64 }),
          }, { additionalProperties: false }),
          mode: stringEnum(["burn_in", "soft"]),
        }, { additionalProperties: false })),
        fps: Type.Optional(Type.Integer({ minimum: 1, maximum: 60 })),
        width: Type.Optional(Type.Integer({ minimum: 64, maximum: 3840 })),
        height: Type.Optional(Type.Integer({ minimum: 64, maximum: 3840 })),
        fitMode: Type.Optional(stringEnum(["cover_crop", "contain_pad", "blur_backdrop"])),
        shotSelections: Type.Optional(Type.Array(Type.Object({
          segmentIndex: Type.Integer({ minimum: 0, maximum: 23 }),
          receiptId: Type.Optional(Type.String({ minLength: 1, maxLength: 96 })),
          checkedTimesMs: Type.Optional(Type.Array(Type.Integer({ minimum: 0, maximum: 86_400_000 }), { maxItems: 16 })),
          reason: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })),
          replacedFromRevisionId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
          verifiedChecks: Type.Optional(Type.Array(stringEnum([
            "character",
            "wardrobe",
            "motion",
            "dialogue",
            "framing",
            "cut_point",
          ]), { maxItems: 6 })),
        }, { additionalProperties: false }), { minItems: 1, maxItems: 24 })),
      }, { additionalProperties: false }), false),
      async execute(toolCallId, args, signal) {
        const context = requireContext(holder, toolCallId);
        const result = await tools.planMixedCut(
          context,
          args as PlanMixedCutInput & { shotSelections?: PlanShotSelectionCitation[] },
          signal,
        );
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
          details: {
            workId: result.workId,
            alignedTalkingSegments: result.evidenceSummary.alignedTalkingSegments,
            jumpCutsRepaired: result.evidenceSummary.jumpCutsRepaired,
            shortTailRepaired: result.evidenceSummary.shortTailRepaired,
            subtitleStatus: result.subtitlePlan.status,
            shotSelectionStatus: result.shotSelectionAudit.status,
          },
        };
      },
    }
    : null;

  const shotSelectionInputRefSchema = () => Type.Union([
    Type.Object({
      kind: stringEnum(["artifact_revision"]),
      artifactId: Type.String({ minLength: 1, maxLength: 64 }),
      revisionId: Type.String({ minLength: 1, maxLength: 64 }),
      digest: Type.String({ minLength: 1, maxLength: 64 }),
    }, { additionalProperties: false }),
    Type.Object({
      kind: stringEnum(["blob"]),
      blobId: Type.String({ minLength: 1, maxLength: 64 }),
      digest: Type.String({ minLength: 1, maxLength: 64 }),
    }, { additionalProperties: false }),
  ]);

  const inspectShotCandidatesTool: ToolDefinition | null = tools instanceof BusinessTools && tools.canUseShotSelection()
    ? {
      name: "inspect_shot_candidates",
      label: "导演选镜实测取帧",
      description: "按参考图、脚本与候选素材实测去重低清关键帧与对白连续性并自动登记取帧收据（分批返回 candidatePagination，同上下文同帧自动去重，forceRefresh:true 强制重看）。普通授权混剪看清后可直接调 render_project，禁凭文件名或把看过冒充选好。",
      parameters: compactSchemaDefs(Type.Object({
        workId: Type.String({ minLength: 1, maxLength: 64 }),
        candidates: Type.Optional(Type.Array(shotSelectionInputRefSchema(), { minItems: 1, maxItems: 12 })),
        candidateOffset: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000 })),
        candidateLimit: Type.Optional(Type.Integer({ minimum: 1, maximum: 12 })),
        referenceInputs: Type.Optional(Type.Array(shotSelectionInputRefSchema(), { minItems: 1, maxItems: 6 })),
        plannedSegments: Type.Optional(Type.Array(Type.Object({
          slotLabel: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
          artifactId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
          revisionId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
          blobId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
          startMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 86_400_000 })),
          durationMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 120_000 })),
          expectedDialogue: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })),
          expectedCharacter: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
          lockCut: Type.Optional(Type.Boolean()),
        }, { additionalProperties: false }), { minItems: 1, maxItems: 24 })),
        scriptText: Type.Optional(Type.String({ minLength: 1, maxLength: 8000 })),
        includeVisualFrames: Type.Optional(Type.Boolean()),
        includeDialogue: Type.Optional(Type.Boolean()),
        maxFramesPerCandidate: Type.Optional(Type.Integer({ minimum: 1, maximum: 8 })),
        forceRefresh: Type.Optional(Type.Boolean()),
      }, { additionalProperties: false }), false),
      async execute(toolCallId, args, signal, _onUpdate, extCtx) {
        const context = requireContext(holder, toolCallId);
        const livePi = resolveLivePiSessionVisuals(extCtx);
        const { result, blocks, privateEditMedia, emittedVisualEvidence, forceRefreshApplied } = await tools.inspectShotCandidates(
          context,
          args as InspectShotCandidatesInput,
          signal,
          {
            sessionId: livePi.sessionId,
            ...(livePi.liveContextVisualKeys ? { liveContextVisualKeys: livePi.liveContextVisualKeys } : {}),
          },
        );
        return {
          content: blocks,
          details: {
            workId: result.workId,
            privateEditMedia,
            candidateCount: result.candidates.length,
            totalCandidates: result.candidatePagination.totalCandidates,
            remainingCandidates: result.candidatePagination.remainingCount,
            nextOffset: result.candidatePagination.nextOffset,
            visualAuthorized: result.visualAuthorized,
            transcriptAuthorized: result.transcriptAuthorized,
            receiptIds: result.candidates.map(c => c.receiptId),
            cacheStats: {
              signalCacheHits: result.cacheStats.signalCacheHits,
              keyframeCacheHits: result.cacheStats.keyframeCacheHits,
              asrCacheHits: result.cacheStats.asrCacheHits,
              turnImageDeduped: result.cacheStats.turnImageDeduped,
              probeCacheHits: result.cacheStats.probeCacheHits,
              probeMs: result.cacheStats.probeMs,
              signalMs: result.cacheStats.signalMs,
              asrMs: result.cacheStats.asrMs,
              keyframeMs: result.cacheStats.keyframeMs,
            },
            ...(emittedVisualEvidence.length ? { visualEvidence: emittedVisualEvidence } : {}),
            ...(forceRefreshApplied ? { visualForceRefresh: true } : {}),
          },
        };
      },
    }
    : null;

  return [readArtifact, deliverArtifacts, prepareProduction, publishProject, renderProject, editVideo, readProposal, readRun, listProduction, listLibraryAssets, importLibraryAsset,
    searchMaterials, readMaterialBatch, readTrends, importMaterial, dubFree, createSubtitles, startWork, readWork, confirmReview, recordWorkFeedback, updateWorkMemory, captureVideoFrame, reviewMedia,
    ...(inspectShotCandidatesTool ? [inspectShotCandidatesTool] : []),
    ...(planMixedCutTool ? [planMixedCutTool] : []),
    ...(subtitleFromUpload ? [subtitleFromUpload] : []),
    ...(composeSubtitledAudio ? [composeSubtitledAudio] : []),
    ...(readSkillFile ? [readSkillFile] : [])];
}

/**
 * 独立内部纯文字交付工具定义：不进入 buildAgentTools 普通白名单，仅在 Pi 会话注册处追加，
 * 默认非活跃（defaultActive: false），仅在受控纯文字受限域激活并复用正式交付事务。
 */
export function buildTextDraftDeliveryTool(
  holder: { current: ActiveRequestContext | null },
  db: AgentDatabase,
  clock: AgentClock,
  crashPoint?: CrashPointHook,
  getActiveTextCreation?: () => TextCreationResolution | null,
): ToolDefinition {
  const deliveryTools = new BusinessTools(db, clock, () => ({}), crashPoint);
  return {
    name: DELIVER_TEXT_DRAFT_TOOL_NAME,
    label: "交付文字草稿",
    description: "纯文字正式交付（1-8 项，不等于认可，完成后停等）：新建作品传 newWorkTitle 配 reviewGroups（禁空建）；续作在 reviewGroups[].workId 传既有 workId 并附 inputSources 与 reviewInputs.confirmationId；新建组/项省 groupId/itemId（禁自编）；普通/短分镜只交 text，纯口播只交 narrationText 省 text，结构化/原分段修订才用 sections；改稿先 read_artifact 再 mode=\"revise\"。",
    defaultActive: false,
    parameters: DELIVER_TEXT_DRAFT_PARAMETERS,
    async execute(toolCallId, args) {
      const context = requireContext(holder, toolCallId);
      const receipt = await deliveryTools.deliverTextDraft(context, args as ToolDeliverTextDraft, {
        textCreation: getActiveTextCreation?.() ?? null,
      });
      const boundWorkId = receipt.reviewTargets[0]?.workId;
      if (holder.current && boundWorkId) holder.current.activatedWorkId = boundWorkId;
      return {
        content: [{ type: "text" as const, text: `交付完成：${JSON.stringify(receipt)}` }],
        details: receipt,
      };
    },
  };
}

/**
 * 窄 Pi 多段原速无声硬切内部工具对（默认非活跃，不进 buildAgentTools 普通白名单，仅在受限域激活）：
 * - save_ordered_cut_plan：绑定本轮真实看帧后的 {tag, description} 序列并持久化；
 * - execute_ordered_cut_plan：下轮确认后按 planId 复核来源并由服务端直接编译为本地无声 ordered_concat。
 */
export function buildOrderedCutDomainTools(
  holder: { current: ActiveRequestContext | null },
  tools: BusinessTools,
): ToolDefinition[] {
  const saveOrderedCutPlan: ToolDefinition = {
    name: SAVE_ORDERED_CUT_PLAN_TOOL_NAME,
    label: "保存顺序硬切方案",
    description: "在通过 read_artifact 看完全部本轮上传视频关键帧后，按目标顺序持久化每段的 {tag, description} 与精确来源修订/digest；仅保存方案不启动渲染，用户看到的建议将按同一序列生成。",
    defaultActive: false,
    parameters: SAVE_ORDERED_CUT_PLAN_PARAMETERS,
    async execute(toolCallId, args) {
      const context = requireContext(holder, toolCallId);
      const inspected = holder.current?.orderedCutInspectedSources ?? new Map<string, InspectedOrderedCutSource>();
      const plan = await tools.saveOrderedCutPlan(context, args as ToolSaveOrderedCutPlan, inspected);
      return {
        content: [{
          type: "text" as const,
          text: `顺序硬切方案已持久化：${JSON.stringify({
            planId: plan.planId,
            planDigest: plan.planDigest,
            order: plan.clips.map(c => ({ orderIndex: c.orderIndex, tag: c.tag, description: c.description })),
          })}`,
        }],
        details: {
          planId: plan.planId,
          planDigest: plan.planDigest,
          requestId: context.requestId,
        },
      };
    },
  };

  const executeOrderedCutPlan: ToolDefinition = {
    name: EXECUTE_ORDERED_CUT_PLAN_TOOL_NAME,
    label: "按确认方案本地硬切交付",
    description: "仅在用户明确确认按已保存顺序方案交付无声 MP4 且无改序、无新增要求、无歧义时调用一次；仅传 planId，由服务端复核精确修订与 digest 并直接编译为本地无声 ordered_concat 渲染交付。",
    defaultActive: false,
    parameters: EXECUTE_ORDERED_CUT_PLAN_PARAMETERS,
    async execute(toolCallId, args, signal) {
      const context = requireContext(holder, toolCallId);
      const result = await tools.executeOrderedCutPlan(context, args as ToolExecuteOrderedCutPlan, signal);
      if (holder.current && result.workId) holder.current.activatedWorkId = result.workId;
      return {
        content: [{
          type: "text" as const,
          text: `已按确认方案受理本地无声硬切：${JSON.stringify({
            planId: result.planId,
            workId: result.workId,
            runId: result.runId,
            orderedTags: result.orderedTags,
            state: result.receipt.run.state,
          })}`,
        }],
        details: {
          planId: result.planId,
          workId: result.workId,
          runId: result.runId,
          orderedTags: result.orderedTags,
        },
      };
    },
  };

  return [saveOrderedCutPlan, executeOrderedCutPlan];
}

function requireContext(holder: { current: ActiveRequestContext | null }, toolCallId: string): RequestContext {
  const active = holder.current;
  if (!active) throw new AgentToolError("REQUEST_NOT_RUNNING", "没有正在执行的请求。");
  return requestContext({ ...active, toolCallId });
}

// 把契约 $defs 内联为独立 JSON Schema（供 TypeBox 参数声明），避免第二份 DTO。
// 只解析契约内部的 #/$defs/... 引用；出现外部引用或循环直接报错。
export function inlineSchema(
  defName: string,
  descriptions: Set<string> = new Set<string>(),
  options: { stripRootDescription?: boolean; stripDescriptions?: boolean; compactRefs?: boolean } = {},
): TSchema {
  const defs = (contractsSchema as { $defs: Record<string, unknown> }).$defs;
  if (!defs[defName]) throw new Error(`契约中没有 ${defName}`);
  // 发现本工具可达的全部契约原生命名 $ref，按实际输出体积做不动点裁剪：
  // 只有抽取到工具局部 $defs 后严格节省序列化字符（含 ToolDelivery 等多分支大工具）才保留 $ref，
  // 避免单次传递引用或短定义被误抽反增上下文体积；校验语义与 Ajv/Gemini 净化 100% 等价。
  const referenced = new Set<string>();
  const discoverRefs = (node: unknown, stack: readonly string[]): void => {
    if (node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) discoverRefs(item, stack);
      return;
    }
    const ref = (node as Record<string, unknown>).$ref;
    if (typeof ref === "string") {
      const match = /^#\/\$defs\/([A-Za-z0-9_]+)$/.exec(ref);
      if (!match) throw new Error(`契约中出现不支持的引用：${ref}`);
      const name = match[1]!;
      if (stack.includes(name)) throw new Error(`契约定义循环引用：${name}`);
      const target = defs[name];
      if (!target) throw new Error(`契约缺少定义：${name}`);
      referenced.add(name);
      discoverRefs(target, [...stack, name]);
      return;
    }
    for (const value of Object.values(node as Record<string, unknown>)) discoverRefs(value, stack);
  };
  discoverRefs(defs[defName], [defName]);

  const build = (allowShare: ReadonlySet<string>, seenDescriptions: Set<string>) => {
    const shared = new Map<string, unknown>();
    const refUses = new Map<string, number>();
    const resolve = (node: unknown, stack: readonly string[], field = defName, isRoot = false): unknown => {
      if (typeof node === "string") return node;
      if (Array.isArray(node)) return node.map(item => resolve(item, stack, field, false));
      if (node === null || typeof node !== "object") return node;
      const record = node as Record<string, unknown>;
      const ref = record.$ref;
      if (typeof ref === "string") {
        const match = /^#\/\$defs\/([A-Za-z0-9_]+)$/.exec(ref);
        if (!match) throw new Error(`契约中出现不支持的引用：${ref}`);
        const name = match[1];
        if (!name || stack.includes(name)) throw new Error(`契约定义循环引用：${name}`);
        const target = defs[name] as Record<string, unknown> | undefined;
        if (!target) throw new Error(`契约缺少定义：${name}`);
        if (allowShare.has(name)) {
          refUses.set(name, (refUses.get(name) ?? 0) + 1);
          if (!shared.has(name)) {
            shared.set(name, resolve(target, [...stack, name], field, false));
          }
          return { $ref: ref };
        }
        return resolve(target, [...stack, name], field, false);
      }
      const result: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(record)) {
        // const 和同型枚举已经精确限定标量类型，联合内联无需再付一份 type 的提示词成本。
        if (key==="type" && typeof value==="string" && (typeof record.const===value || (Array.isArray(record.enum) && record.enum.length>0 && record.enum.every(v=>typeof v===value)))) continue;
        if (key === "description" && typeof value === "string") {
          if (options.stripDescriptions || (isRoot && options.stripRootDescription)) continue;
          const identity = JSON.stringify([field, value]);
          if (seenDescriptions.has(identity)) continue;
          seenDescriptions.add(identity);
        }
        result[key] = resolve(value, stack, key, false);
      }
      return result;
    };
    const rootSchema = resolve(defs[defName], [defName], defName, true) as TSchema;
    const schema = shared.size ? { ...rootSchema, $defs: Object.fromEntries(shared) } as TSchema : rootSchema;
    return { schema, shared, refUses };
  };

  const allowShare = new Set<string>(referenced);
  // ToolDelivery 的 MarkdownContent 留在 oneOf 分支内联，保持 Ajv coerceTypes 路径与 beforeToolCall 严格拦截一致。
  if (defName === "ToolDelivery") allowShare.delete("MarkdownContent");
  while (allowShare.size > 0) {
    const { shared, refUses } = build(allowShare, new Set(descriptions));
    let pruned = false;
    for (const [name, value] of shared.entries()) {
      const uses = refUses.get(name) ?? 0;
      const defLen = JSON.stringify(value).length;
      const refLen = 19 + name.length;
      const sharedCost = (name.length + 4 + defLen) + uses * refLen;
      if (sharedCost >= uses * defLen) {
        allowShare.delete(name);
        pruned = true;
      }
    }
    if (!pruned) break;
  }
  const built = build(allowShare, descriptions).schema;
  if (!options.compactRefs) return built;
  return compactSchemaDefs(built, defName === "ToolDelivery");
}

/**
 * 在单个工具 Schema 内部执行局部 $defs 结构去重与短名重命名（保持 JSON Schema 结构语义与 Ajv/Gemini 净化兼容）：
 * 1) 仅在合法 Schema 位置（根/items/properties 子值/anyOf/oneOf/allOf/if/then/else/not）提取重复 ≥2 次且净省字节的子 Schema；
 * 2) ToolDelivery 的 MarkdownContent 保持内联，确保 Ajv coerceTypes 与 beforeToolCall 拦截路径不变；
 * 3) 将局部 $defs 键按引用频次重命名为短标识 d0/d1/...，消除长类型名在 $ref 中的重复占位。
 */
function compactSchemaDefs(rootSchema: TSchema, keepMarkdownInline: boolean): TSchema {
  const root = structuredClone(rootSchema) as Record<string, unknown>;
  const defs: Record<string, unknown> =
    root.$defs && typeof root.$defs === "object" && !Array.isArray(root.$defs)
      ? { ...(root.$defs as Record<string, unknown>) }
      : {};
  delete root.$defs;

  const isMarkdownBranch = (obj: Record<string, unknown>): boolean => {
    if (!keepMarkdownInline) return false;
    const props = obj.properties as Record<string, unknown> | undefined;
    const fmt = props?.format as Record<string, unknown> | undefined;
    return fmt?.const === "markdown";
  };

  const mapSchemaChildren = (
    node: unknown,
    visitSchema: (sub: Record<string, unknown>) => Record<string, unknown>,
  ): unknown => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return node;
    const rec = node as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(rec)) {
      if (key === "properties" && val && typeof val === "object" && !Array.isArray(val)) {
        const props: Record<string, unknown> = {};
        for (const [propName, propSchema] of Object.entries(val as Record<string, unknown>)) {
          props[propName] = propSchema && typeof propSchema === "object" && !Array.isArray(propSchema)
            ? visitSchema(propSchema as Record<string, unknown>)
            : propSchema;
        }
        out.properties = props;
      } else if ((key === "anyOf" || key === "oneOf" || key === "allOf") && Array.isArray(val)) {
        out[key] = val.map(item =>
          item && typeof item === "object" && !Array.isArray(item)
            ? visitSchema(item as Record<string, unknown>)
            : item,
        );
      } else if (
        (key === "items" || key === "if" || key === "then" || key === "else" || key === "not" || key === "additionalProperties")
        && val && typeof val === "object" && !Array.isArray(val)
      ) {
        out[key] = visitSchema(val as Record<string, unknown>);
      } else {
        out[key] = val;
      }
    }
    return out;
  };

  // 多轮自底向上结构提取：支持抽取重复中/小标量与复合对象（含跨轮内层去重，保持严格无环 DAG）；
  // ToolDelivery 保留原始分支结构（仅做局部 $defs 短名重命名），确保 Ajv coerceTypes 与 beforeToolCall 严格类型拦截路径不变。
  let syntheticSeq = 0;
  for (let round = 0; !keepMarkdownInline && round < 3; round++) {
    const freq = new Map<string, { count: number; sample: Record<string, unknown> }>();
    const countNode = (sub: Record<string, unknown>): Record<string, unknown> => {
      mapSchemaChildren(sub, countNode);
      if (typeof sub.$ref !== "string" && !isMarkdownBranch(sub)) {
        const serialized = JSON.stringify(sub);
        if (serialized.length >= 32) {
          const entry = freq.get(serialized);
          if (entry) entry.count += 1;
          else freq.set(serialized, { count: 1, sample: sub });
        }
      }
      return sub;
    };
    mapSchemaChildren(root, countNode);
    for (const defVal of Object.values(defs)) {
      if (defVal && typeof defVal === "object" && !Array.isArray(defVal)) {
        mapSchemaChildren(defVal, countNode);
      }
    }
    // 选择不互相包含且净省字符最多的一批重复子 Schema 抽入 $defs。
    const candidates = [...freq.entries()]
      .filter(([s, info]) => info.count >= 2 && info.count * s.length > (s.length + 10) + info.count * 22)
      .sort((a, b) => b[0].length - a[0].length);
    if (candidates.length === 0) break;

    const extracted = new Map<string, string>();
    const addedThisRound = new Set<string>();
    for (const [serialized, info] of candidates) {
      let alreadyCovered = false;
      for (const picked of extracted.keys()) {
        if (picked.includes(serialized)) { alreadyCovered = true; break; }
      }
      if (alreadyCovered) continue;
      const name = `_s${syntheticSeq++}`;
      defs[name] = structuredClone(info.sample);
      extracted.set(serialized, name);
      addedThisRound.add(name);
    }
    if (extracted.size === 0) break;

    const replaceNode = (sub: Record<string, unknown>): Record<string, unknown> => {
      if (typeof sub.$ref === "string") return sub;
      const hit = extracted.get(JSON.stringify(sub));
      if (hit) return { $ref: `#/$defs/${hit}` };
      return mapSchemaChildren(sub, replaceNode) as Record<string, unknown>;
    };
    const nextRoot = mapSchemaChildren(root, replaceNode) as Record<string, unknown>;
    for (const key of Object.keys(root)) delete root[key];
    Object.assign(root, nextRoot);
    for (const [defName, defVal] of Object.entries(defs)) {
      if (addedThisRound.has(defName)) continue;
      if (defVal && typeof defVal === "object" && !Array.isArray(defVal)) {
        defs[defName] = mapSchemaChildren(defVal, replaceNode);
      }
    }
  }

  // 统计实际可达 $ref 频次，按频次降序重命名为短局部键 d0, d1, ...，并剔除孤立未用 $defs。
  const refCounts = new Map<string, number>();
  const collectRefs = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach(collectRefs); return; }
    const rec = node as Record<string, unknown>;
    if (typeof rec.$ref === "string") {
      const m = /^#\/\$defs\/([A-Za-z0-9_]+)$/.exec(rec.$ref);
      if (m) {
        const name = m[1]!;
        const firstVisit = !refCounts.has(name);
        refCounts.set(name, (refCounts.get(name) ?? 0) + 1);
        if (firstVisit && defs[name]) collectRefs(defs[name]);
      }
      return;
    }
    for (const val of Object.values(rec)) collectRefs(val);
  };
  collectRefs(root);

  if (refCounts.size === 0) return root as TSchema;
  const renameMap = new Map<string, string>();
  const ordered = [...refCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  ordered.forEach(([oldName], idx) => renameMap.set(oldName, `d${idx}`));

  const rewriteRefs = (node: unknown): unknown => {
    if (!node || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map(rewriteRefs);
    const rec = node as Record<string, unknown>;
    if (typeof rec.$ref === "string") {
      const m = /^#\/\$defs\/([A-Za-z0-9_]+)$/.exec(rec.$ref);
      const renamed = m ? renameMap.get(m[1]!) : undefined;
      return renamed ? { $ref: `#/$defs/${renamed}` } : rec;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) out[k] = rewriteRefs(v);
    return out;
  };

  const compactDefs: Record<string, unknown> = {};
  for (const [oldName, newName] of renameMap.entries()) {
    compactDefs[newName] = rewriteRefs(defs[oldName]);
  }
  return { ...(rewriteRefs(root) as Record<string, unknown>), $defs: compactDefs } as TSchema;
}
