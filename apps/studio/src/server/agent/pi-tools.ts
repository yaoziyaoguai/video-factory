import { directEdit, patchEdit, recutEdit } from "./source-edit.js";
import {
  buildEditTimeline,
  computeDurationSummary,
  formatCandidateSource,
  formatSourceRangeText,
} from "../../shared/agent/edit-presentation.js";
import type { EditService } from "./edit-service.js";
import type { ToolEditVideo, EditJob } from "../../shared/agent/generated/contracts.js";
import { captureVideoFrameSnapshot, type CaptureVideoFrameInput, type CaptureVideoFrameResult } from "./director/frame-snapshot.js";
import { planRangeRepresentativeFrames } from "./director/frame-sampling.js";
import {
  resolveTurnMediaOutboundGate,
  runLocalMediaReview,
  type ReviewMediaInput,
  type ReviewMediaResult,
  type TurnMediaOutboundGate,
} from "./director/media-review.js";
import { isTimeInVisualAuthBounds } from "./director/shot-evidence-scope.js";
import {
  auditMixedCutSelection,
  MissingShotFrames,
  confirmShotReceipts,
  type ShotReadContext,
  hashVisualEvidenceKey,
  inspectShotCandidates as runInspectShotCandidates,
  isExplicitVisualReinspectText,
  presentLowResContinuationMedia,
  recordVisualReadReceipt,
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
  receivedLiveVisualKeys,
  receivedVisualRevisionIds,
  onVisualDelivery,
  findCurrentTurnStartIndex,
  publicDeliveryField,
  visualImageBlockDigest,
  type ToolVisualEvidenceTag,
} from "./pi-runtime.js";
import { createHash } from "node:crypto";
import {
  checkMediaOutboundAccess,
  resolveRequestMediaOutboundPolicy,
} from "./media-outbound-gateway.js";
import { readRunContinuityDetail, type RunContinuityDetail } from "./director/run-continuity.js";
import {
  resolveAuthoritativeTurnBoundWork,
  resolveTurnEffectiveInstructionFacts,
  verifyArtifactTargetWorkId,
} from "./director/turn-work-scope.js";
import {
  assertDelegatedSubtitleNotOmittedForDataCards,
  resolveRenderNarrationOriginalGain,
  verifyRenderScopeAndMediaRefs,
} from "./render-precheck.js";
import {
  inspectOrStripLegacyLipSync,
  prepareEditVideoArguments,
  preparePlanMixedCutArguments,
  preparePrepareProductionArguments,
  prepareRenderProjectArguments,
} from "./render-project-args.js";
import { FLOW_MAX_SOURCE_VIDEO_MS, flowSourceVideoSeconds, hasFlowSourceVideo, videoImageSlots } from "./video-image-inputs.js";
import { projectMimeForExtension } from "../../shared/agent/project-files.js";
import { VIDEO_TOPIC_CHARTS } from "../../shared/agent/video-topics.js";
import { formatDimensionNote, type ExtensionToolContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { readModelImage, resizeImageForModel } from "./image-projection.js";
import { Type, type TSchema } from "typebox";
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { contractsSchema } from "../../shared/agent/generated/contracts-schema.js";
import { registerSubtitle, createSubtitle, inspectSubtitleDeliveryStatus, reviewedNarration, transcribeSource, type SubtitleDeliveryStatus } from "./subtitle-service.js";
import { speechCues } from "./subtitle-track.js";
import type { ToolCreateSubtitles, SubtitleReceipt, SubtitleStyle } from "../../shared/agent/generated/contracts.js";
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
  selectArtifactHeadRevision,
  AUDIO_PODCAST_CATALOG_KEY, MIXED_CATALOG_KEY, NARRATED_CATALOG_KEY, RENDER_CATALOG_KEY, TIMED_NARRATED_CATALOG_KEY,
  type ArtifactRow, type ProposalRow, type QuoteCatalog, type RenderFileProbe,
} from "./artifact-store.js";
import { extractVideoFrames, InvalidAudioFile, probeAudioFile, probeRenderInputs, probeVideoFile } from "./media-probe.js";
import { quoteFlowOperations, type FlowBrowserClient } from "./flow-browser-media.js";
import {
  type EffectiveInstructionFacts,
  type GenerationExclusionTrack,
  type InstructionFactScopeTarget,
} from "./instruction-facts.js";
import { collectTurnAuthorizationState, type TurnAuthorizationState } from "./turn-context.js";
import {
  validateExplicitCutConstraintsForRenderOp,
} from "./cut-point-constraints.js";
import { expandFlowVideo, type ExpandFlowVideoOptions } from "./flow-video-plan.js";
import {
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
  requireWork, verifyMessageContinueBindings, withStandaloneApproval, workInFlight, workProjection, writeWorkState,
} from "./creative-work.js";
import { adoptPreview } from "./preview-adoption.js";
import type { CreativeRunner, CreativeWorkspace } from "./creative-runner.js";
import type { ProductionService } from "./production-service.js";
import { readMusicChart } from "./music-charts.js";
import { NewsNowClient } from "./newsnow-client.js";
import { StockClient, type StockCandidateInput } from "./stock-providers.js";
import { StockKindUnsupportedError, StockUnavailableError } from "./stock-http.js";
import { getScopedProposal, getScopedRunRow, listProductionIndex } from "./production-index.js";
import { searchLibraryAssetMetadata } from "./library-assets.js";
import {
  importLibraryAssetLocally,
  type LocalLibraryReuseInput,
  type LocalLibraryReuseOptions,
  type LocalLibraryReuseResult,
} from "./library-reuse.js";
import { toRun, runSegments } from "./production-store.js";
import { getMessageRow, getRequestRow, nextSeq, saveAssistantMessage, type MessageRow, type RequestRow } from "./conversation-store.js";
import {
  armProposalContinuation,
  assertContinuationToolAllowed,
  assertContinuationWorkMemoryPatchAllowed,
  continuationSubtitleCommandId,
  evaluateContinuationBaseFreshness,
  getContinuationForRequest,
  isDeliveryQcContinuation,
  recordContinuationDeliveryRun,
  recordLocalDeliveryPatch,
  recordReceivedDeliveryFrames,
  recordContinuationQcPatchAttempt,
  resolveContinuationAllowSet,
  resolveContinuationQcFrameAuth,
  recordDeliveryDecision,
  type ActiveContinuationContext,
  type ContinuationDelegationPayload,
  type ContinuationRow,
} from "./director/continuation.js";
import { renderStoryboardContactSheets, type StoryboardShotItem } from "./director/storyboard-sheet.js";
import {
  buildStructuredDeliveryQcLockConstraints,
  explicitCutConstraintsToLockConstraints,
  extractTimelineForRunRevision,
  validateEditMutationLocks,
  validateQcPatchRequest,
  type TimeRangeMs,
} from "./qc/delivery-qc.js";
import { recordReceivedQcFrames, inspectAuthorizedQcArtifactAndRecord, resolveAuthorizedQcCandidateVideo, type AuthorizedQcFrameResult } from "./qc/frame-inspection.js";
import {
  assertPostBindDirectorGuards,
  assertPreExpandDirectorGuards,
  readWorkDirectorMemoryRow,
  recordReferenceSampleProposal,
  upsertWorkDirectorMemory,
  type DirectorWorkMemoryPatch,
} from "./director/work-memory.js";
import { digestOf, newAgentId, type AgentClock } from "./util.js";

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

interface RequestImportedCandidate {
  artifactId: string;
  revisionId: string;
  blobId: string;
  sourceConversationId: string;
  mediaKind: LocalLibraryReuseResult["mediaKind"];
}

function assertStoryboardScope(
  sequence: ToolReadArtifact["sequence"],
  ranges: readonly TimeRangeMs[],
  points: readonly number[],
  ambiguous?: boolean,
): void {
  if (!ambiguous && !points.length && (!ranges.length || (sequence &&
    ranges.some(range => sequence.startMs >= range.startMs && sequence.endMs <= range.endMs)))) return;
  throw new AgentToolError("AUTHORIZATION_REQUIRED", "不能生成全片故事板总览或越窗读取；请在授权区间内指定 sequence，点授权用 frameTimesMs。");
}

export class BusinessTools implements PiBusinessTools {
  /** 本请求经 import_library_asset 真实成功的跨会话 library_import 有限候选集（生命周期严格绑定 actor+conversation+request）。 */
  private readonly requestImportedCandidates = new Map<string, Map<string, RequestImportedCandidate>>();
  /** 同请求已准备的低清关键帧/参考图摘要集合，避免同轮重复传图浪费 token。 */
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

  /** 统一解析本回合（普通/续剪/Delivery QC）媒体外发门禁，供 read_artifact / review_media / inspect_shot_candidates 与备选核验共用。 */
  private resolveBusinessTurnMediaGate(
    context: RequestContext,
    options: { activeContinuation?: ContinuationRow | null; workId?: string | null } = {},
  ): TurnMediaOutboundGate {
    const gate = resolveTurnMediaOutboundGate(
      this.db,
      { ownerId: context.actorId, conversationId: context.conversationId },
      {
        ...(options.activeContinuation
          ? { activeContinuation: options.activeContinuation }
          : {
              requestId: context.requestId,
              ...(context.actionSourceMessageId ? { actionSourceMessageId: context.actionSourceMessageId } : {}),
              allowMissingInitialRow: true,
            }),
        ...(options.workId ? { targetScope: { workId: options.workId } } : {}),
      },
    );
    // 同步单向收紧复核当前会话及当前请求的实时 media_outbound_policy，防止延后期间切换 local_only 后仍外发帧/转写。
    if (!gate.localOnly) {
      const convPolicy = resolveRequestMediaOutboundPolicy(this.db, {
        ownerId: context.actorId,
        conversationId: context.conversationId,
      });
      const reqRow = getRequestRow(this.db, context.actorId, context.requestId);
      const reqPolicy = reqRow
        ? resolveRequestMediaOutboundPolicy(this.db, {
            ownerId: context.actorId,
            conversationId: context.conversationId,
            requestId: context.requestId,
          })
        : "allow_bound_model";
      if (convPolicy === "local_only" || reqPolicy === "local_only") {
        return {
          ...gate,
          policy: "local_only",
          localOnly: true,
          visualOutboundRestricted: true,
          transcriptOutboundRestricted: true,
        };
      }
    }
    return gate;
  }

  /** 统一解析当前用户消息附带的 UI 选材引用（损坏或结构非法一律 fail-closed，供 read_artifact 与 inspect_shot_candidates 共用）。 */
  private readPickerSelectedArtifactRefs(
    message: Pick<MessageRow, "library_selections_json" | "references_json"> | undefined,
    actionLabel: string,
  ): { active: boolean; refs: Array<{ artifactId: string; revisionId: string }> } {
    if (!message?.library_selections_json) return { active: false, refs: [] };
    let parsedSelections: unknown;
    try {
      parsedSelections = JSON.parse(message.library_selections_json);
    } catch {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", `当前消息的选材记录损坏，无法核实选材访问范围，已拒绝${actionLabel}。`);
    }
    if (!Array.isArray(parsedSelections)) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", `当前消息的选材记录格式无效，无法核实选材访问范围，已拒绝${actionLabel}。`);
    }
    if (parsedSelections.length === 0) return { active: false, refs: [] };
    if (!message.references_json) return { active: true, refs: [] };
    let parsedRefs: unknown;
    try {
      parsedRefs = JSON.parse(message.references_json);
    } catch {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", `当前消息的引用记录损坏，无法核实选材访问范围，已拒绝${actionLabel}。`);
    }
    if (!parsedRefs || typeof parsedRefs !== "object" || Array.isArray(parsedRefs)) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", `当前消息的引用记录格式无效，无法核实选材访问范围，已拒绝${actionLabel}。`);
    }
    const artifacts = (parsedRefs as { artifacts?: unknown }).artifacts;
    if (artifacts !== undefined && !Array.isArray(artifacts)) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", `当前消息的引用记录格式无效，无法核实选材访问范围，已拒绝${actionLabel}。`);
    }
    const refs: Array<{ artifactId: string; revisionId: string }> = [];
    for (const ref of (artifacts ?? []) as Array<{ artifactId?: unknown; revisionId?: unknown }>) {
      if (typeof ref?.artifactId === "string" && typeof ref?.revisionId === "string") {
        refs.push({ artifactId: ref.artifactId, revisionId: ref.revisionId });
      }
    }
    return { active: true, refs };
  }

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
      if (input.viewMode === "storyboard" && (content.format !== "media" || !content.mimeType.startsWith("video/"))) {
        throw new AgentToolError("INVALID_INPUT", "viewMode=\"storyboard\" 仅支持视频修订。");
      }
      const prelimWorkId = context.target?.workId ?? (context as { activatedWorkId?: string }).activatedWorkId ?? null;
      const prelimGate = !activeContinuation && content.format === "media" && this.isApprovedRequestCandidate(context, input.artifactId, input.revisionId)
        ? this.resolveBusinessTurnMediaGate(context, { workId: prelimWorkId })
        : undefined;
      const candidateAuth = !activeContinuation && content.format === "media"
        ? this.resolveTurnCandidateReviewAuth(context, input.artifactId, input.revisionId, prelimGate)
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
        : { boundWorkId: null, boundTargetArtifactId: null, effectiveArtifactWorkId: artifact.work_id };
      if (activeContinuation && content.format === "subtitles") {
        const policy = resolveRequestMediaOutboundPolicy(this.db, {
          ownerId: context.actorId,
          conversationId: context.conversationId,
          requestId: context.requestId,
        });
        if (policy === "local_only") {
          throw new AgentToolError("AUTHORIZATION_REQUIRED", "当前处于仅本地隐私模式（local_only），禁止向云端模型外发字幕正文。");
        }
        const contAuth = resolveContinuationVisualAuth(this.db, context, activeContinuation);
        if (!contAuth.transcriptAuthorized) {
          throw new AgentError("INVALID_INPUT", "本次授权续剪/质检未授权读取或外发字幕对白，已拒绝读取字幕内容。");
        }
        return value;
      }
      if (activeContinuation && content.format === "media" && content.mimeType.startsWith("video/")) {
        const policy = resolveRequestMediaOutboundPolicy(this.db, {
          ownerId: context.actorId,
          conversationId: context.conversationId,
          requestId: context.requestId,
        });
        if (policy === "local_only") {
          throw new AgentToolError("AUTHORIZATION_REQUIRED", "当前处于仅本地隐私模式（local_only），禁止向云端模型外发视频画面。");
        }
        // 交付前 QC 阶段的媒体读取由 qc/frame-inspection.ts 单一入口严格收口（仅当前确切成片修订/允许清单内参考图），绝不借普通续剪放宽。
        if (isDeliveryQcContinuation(activeContinuation)) {
          return value;
        }
        const contAuth = resolveContinuationVisualAuth(this.db, context, activeContinuation);
        const hasPointConstraint = contAuth.allowedTimesMs.length > 0;
        const hasRangeConstraint = contAuth.allowedRangesMs.length > 0;
        if (input.viewMode === "storyboard") {
          if (contAuth.visualAuthorized) {
            assertStoryboardScope(input.sequence, contAuth.allowedRangesMs, contAuth.allowedTimesMs, contAuth.ambiguousTime);
          }
          return value;
        }
        if (input.frameTimesMs?.length) {
          if (!contAuth.visualAuthorized) {
            throw new AgentError("INVALID_INPUT", "本次授权续剪的源委托未授权查看视频关键帧，不能抽取视频画面。");
          }
          if (hasPointConstraint || hasRangeConstraint) {
            if (
              input.frameTimesMs.some(t => !isTimeInVisualAuthBounds(t, {
                authorizedTimesMs: contAuth.allowedTimesMs,
                authorizedRangesMs: contAuth.allowedRangesMs,
              }))
            ) {
              throw new AgentError("INVALID_INPUT", "请求超出源委托明确授权的视频时间点或区间，请只读取允许范围内的帧。");
            }
          }
        } else if (contAuth.visualAuthorized && hasPointConstraint && !hasRangeConstraint) {
          throw new AgentError("INVALID_INPUT", "源委托仅授权查看指定时间点，请通过 frameTimesMs 精确指定允许时刻，严禁自动全片抽帧。");
        }
        return value;
      }
      if (activeContinuation && content.format === "media" && content.mimeType.startsWith("image/")) {
        const policy = resolveRequestMediaOutboundPolicy(this.db, {
          ownerId: context.actorId,
          conversationId: context.conversationId,
          requestId: context.requestId,
        });
        if (policy === "local_only") {
          throw new AgentToolError("AUTHORIZATION_REQUIRED", "当前处于仅本地隐私模式（local_only），禁止向云端模型外发图片。");
        }
        return value;
      }
      if (
        !activeContinuation
        && (
          content.format === "subtitles"
          || (content.format === "media" && (content.mimeType.startsWith("video/") || content.mimeType.startsWith("image/")))
        )
      ) {
        const access = checkMediaOutboundAccess(this.db, {
          ownerId: context.actorId,
          conversationId: context.conversationId,
          requestId: context.requestId,
          artifactId: input.artifactId,
          revisionId: input.revisionId,
          boundWorkId: targetScope.boundWorkId,
          actionSourceMessageId: context.actionSourceMessageId,
        });
        if (access.localOnly) {
          const label = content.format === "subtitles"
            ? "字幕正文"
            : content.mimeType.startsWith("image/")
              ? "图片"
              : "视频画面";
          throw new AgentToolError("AUTHORIZATION_REQUIRED", `当前处于仅本地隐私模式（local_only），禁止通过 read_artifact 向云端模型外发${label}。`);
        }
        const allowed = content.format === "subtitles" ? access.transcriptAllowed : access.visualAllowed;
        if (!allowed) {
          throw new AgentToolError(
            "AUTHORIZATION_REQUIRED",
            access.reason === "cross_session_library_import_unconfirmed"
              ? "该媒体来自跨会话作品库本地引入且未经本轮界面选材（library_selections）显式勾选，禁止向云端模型外发画面或字幕正文。"
              : "当前媒体未通过外发隐私策略核验，禁止向云端模型外发画面或字幕正文。",
          );
        }
      }
      return value;
    });
    return load();
  }

  /** 普通回合视频抽帧不再从聊天文本正则抠取时刻/区间约束，统一由显式 frameTimesMs 或默认代表帧采样处理。 */
  resolveVideoVisualAuthBounds(
    _context: RequestContext,
    _artifactId?: string,
    _revisionId?: string,
  ): { ranges: TimeRangeMs[]; timesMs: number[]; allowComparisonContext: boolean } | undefined {
    return undefined;
  }

  /** 为 read_artifact 视频自动按范围抽帧解析本轮用户授权的时间区间与对照上下文权限；本请求核准比对的跨会话候选按自身时长采样，不套用主片时码区间。 */
  resolveVideoRangePlan(
    context: RequestContext,
    artifactId?: string,
    revisionId?: string,
  ): { ranges: TimeRangeMs[]; allowComparisonContext: boolean } | undefined {
    const bounds = this.resolveVideoVisualAuthBounds(context, artifactId, revisionId);
    if (!bounds || bounds.ranges.length === 0) return undefined;
    return {
      ranges: bounds.ranges,
      allowComparisonContext: bounds.allowComparisonContext,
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

  /** 初读、等待后重读和事件比对共用同一份出站视图，不改落库决定和工作台回执。 */
  readRunText(context: RequestContext, run: Run, continuity: RunContinuityDetail): string {
    const timeline = continuity.editableTimeline;
    const snapshot = { ...run, continuity, ...(timeline.available ? {
      patchTarget: { action: "patch", runId: timeline.runId, baseRevisionId: timeline.baseRevision.revisionId },
    } : {}) };
    if (continuity.deliveryReview?.decision) {
      const gate = this.resolveBusinessTurnMediaGate(context, {
        activeContinuation: getContinuationForRequest(this.db, context.requestId) ?? null,
        workId: run.workId,
      });
      if (gate.transcriptOutboundRestricted || gate.visualOutboundRestricted || gate.stopOrCancel) {
        return JSON.stringify(snapshot, publicDeliveryField);
      }
    }
    return JSON.stringify(snapshot);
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
    return this.readRunText(context, run, continuity);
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
      const effectiveWorkId = input.workId ?? activeContinuation.work_id;
      const turnGate = this.resolveBusinessTurnMediaGate(context, {
        activeContinuation,
        workId: effectiveWorkId,
      });
      const reviewCtx: RequestContext = {
        ...context,
        actionSourceMessageId: activeContinuation.source_message_id,
      };
      return this.reviewRunner(
        this.db,
        this.blobs,
        reviewCtx,
        { ...input, workId: effectiveWorkId },
        {
          ...(signal ? { signal } : {}),
          transcribe: this.transcribe,
          activeContinuation,
          turnMediaGate: turnGate,
        },
      );
    }
    const targetRow = this.db.prepare(
      `SELECT a.id, a.work_id, r.run_id
       FROM artifacts a
       JOIN artifact_revisions r ON r.artifact_id = a.id
       WHERE a.id = ? AND r.id = ? AND a.conversation_id = ? AND a.owner_id = ?`,
    ).get(input.artifactId, input.revisionId, context.conversationId, context.actorId) as { id: string; work_id: string | null; run_id: string | null } | undefined;
    const prelimWorkId = input.workId ?? context.target?.workId ?? (context as { activatedWorkId?: string }).activatedWorkId ?? null;
    const prelimGate = this.isApprovedRequestCandidate(context, input.artifactId, input.revisionId)
      ? this.resolveBusinessTurnMediaGate(context, { workId: prelimWorkId })
      : undefined;
    const candidateAuth = this.resolveTurnCandidateReviewAuth(context, input.artifactId, input.revisionId, prelimGate);
    const allowCandidateScope = candidateAuth.isApprovedCandidate && (candidateAuth.visualAllowed || candidateAuth.transcriptAllowed);
    let effectiveInput = input;
    let effectiveWorkId: string | null = input.workId ?? null;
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
      effectiveWorkId = bound.boundWorkId ?? (!candidateAuth.isApprovedCandidate ? bound.effectiveArtifactWorkId : null);
    }
    const turnGate = prelimGate && effectiveWorkId === prelimWorkId
      ? prelimGate
      : this.resolveBusinessTurnMediaGate(context, { workId: effectiveWorkId });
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
      turnMediaGate: turnGate,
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
    precomputedGate?: TurnMediaOutboundGate,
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
    const turnGate = precomputedGate ?? this.resolveBusinessTurnMediaGate(context, {
      workId: context.target?.workId ?? (context as { activatedWorkId?: string }).activatedWorkId ?? null,
    });
    if (turnGate.corruptBlocked) {
      return { isApprovedCandidate: true, visualAllowed: false, transcriptAllowed: false };
    }
    let access;
    try {
      access = checkMediaOutboundAccess(this.db, {
        ownerId: context.actorId,
        conversationId: context.conversationId,
        requestId: context.requestId,
        artifactId,
        revisionId,
        boundWorkId: context.target?.workId ?? (context as { activatedWorkId?: string }).activatedWorkId ?? null,
        actionSourceMessageId: context.actionSourceMessageId,
      });
    } catch {
      return { isApprovedCandidate: true, visualAllowed: false, transcriptAllowed: false };
    }
    return {
      isApprovedCandidate: true,
      visualAllowed: !turnGate.visualOutboundRestricted && access.visualAllowed,
      transcriptAllowed: !turnGate.transcriptOutboundRestricted && access.transcriptAllowed,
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
  ): { boundWorkId: string | null; boundTargetArtifactId: string | null; effectiveArtifactWorkId: string | null } {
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
    return { boundWorkId, boundTargetArtifactId, effectiveArtifactWorkId };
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

  prepareDeliverArtifactsArguments(context: ActiveRequestContext | null, rawArgs: unknown): unknown {
    if (!context || !rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return rawArgs;
    const record = rawArgs as Record<string, unknown>;
    if (!Array.isArray(record.items)) return rawArgs;
    const allowedEmbeddedKeys = new Set(["slotKey", "artifactId", "revisionId", "blobId", "mimeType", "width", "height", "caption"]);
    const allowedImageMimes = new Set(["image/png", "image/jpeg", "image/webp"]);
    let itemsChanged = false;
    const nextItems = record.items.map(rawItem => {
      if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) return rawItem;
      const itemObj = rawItem as Record<string, unknown>;
      const contentObj = itemObj.content;
      if (!contentObj || typeof contentObj !== "object" || Array.isArray(contentObj)) return rawItem;
      const contentRec = contentObj as Record<string, unknown>;
      if (contentRec.format !== "markdown" || !Array.isArray(contentRec.embeddedMedia)) return rawItem;
      let mediaChanged = false;
      const nextEmbedded = contentRec.embeddedMedia.map(rawEntry => {
        if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) return rawEntry;
        const entry = rawEntry as Record<string, unknown>;
        if (entry.blobId !== undefined && entry.mimeType !== undefined) return rawEntry;
        if (
          typeof entry.slotKey !== "string"
          || typeof entry.artifactId !== "string"
          || typeof entry.revisionId !== "string"
          || !Object.keys(entry).every(k => allowedEmbeddedKeys.has(k))
        ) {
          return rawEntry;
        }
        const art = getArtifactRow(this.db, context.actorId, entry.artifactId);
        const rev = art && art.conversation_id === context.conversationId
          ? getRevisionRow(this.db, art.id, entry.revisionId)
          : undefined;
        if (!rev) return rawEntry;
        let parsed: ArtifactRevision["content"];
        try {
          parsed = JSON.parse(rev.content_json) as ArtifactRevision["content"];
        } catch {
          return rawEntry;
        }
        if (parsed.format !== "media" || !allowedImageMimes.has(parsed.mimeType)) return rawEntry;
        mediaChanged = true;
        return {
          ...entry,
          ...(entry.blobId === undefined ? { blobId: parsed.blobId } : {}),
          ...(entry.mimeType === undefined ? { mimeType: parsed.mimeType } : {}),
        };
      });
      if (!mediaChanged) return rawItem;
      itemsChanged = true;
      return {
        ...itemObj,
        content: {
          ...contentRec,
          embeddedMedia: nextEmbedded,
        },
      };
    });
    return itemsChanged ? { ...record, items: nextItems } : rawArgs;
  }

  async deliverArtifacts(context: RequestContext, input: ToolDelivery): Promise<DeliveryReceipt> {
    const reqBefore = this.requireRequest(context);
    const collectImageSetSourceRefs = (source: import("../../shared/agent/generated/contracts.js").ImageSetItemSource): { artifactId: string; revisionId: string }[] => {
      if ("format" in source) {
        if (source.format === "local_output" && source.source.kind === "artifact_revision") {
          return [{ artifactId: source.source.artifactId, revisionId: source.source.revisionId }];
        }
        return [];
      }
      if ("kind" in source) {
        if (source.kind === "artifact_revision") {
          return [{ artifactId: source.artifactId, revisionId: source.revisionId }];
        }
        return [];
      }
      return [{ artifactId: source.artifactId, revisionId: source.revisionId }];
    };
    const deliveryRefs = {
      revisions: input.items.flatMap(item => {
        const refs: { artifactId: string; revisionId: string }[] = [];
        if (item.mode === "revise") refs.push({ artifactId: item.artifactId, revisionId: item.baseRevisionId });
        if (item.content.format === "local_output" && item.content.source.kind === "artifact_revision") {
          refs.push({ artifactId: item.content.source.artifactId, revisionId: item.content.source.revisionId });
        }
        if (item.content.format === "markdown" && item.content.embeddedMedia) {
          for (const em of item.content.embeddedMedia) {
            refs.push({ artifactId: em.artifactId, revisionId: em.revisionId });
          }
        }
        if (item.content.format === "image_set") {
          const entries = "replaceItems" in item.content ? item.content.replaceItems : item.content.items;
          for (const entry of entries) {
            refs.push(...collectImageSetSourceRefs(entry.source));
          }
        }
        return refs;
      }),
      sources: (input.reviewGroups ?? []).flatMap(group => group.items.flatMap(entry => entry.inputSources ?? [])),
      reviewInputs: (input.reviewGroups ?? []).flatMap(group => group.items.flatMap(entry => entry.reviewInputs ?? [])),
    };
    this.assertBoundContinueSourceActive(reqBefore, context, deliveryRefs);
    const activeContinuation = assertContinuationToolAllowed(this.db, context.requestId, "deliver_artifacts");
    // 同 toolCallId 已提交过：先校验工具名与参数摘要一致再回放原回执，同键异参当场抛出冲突错误（F7 幂等窗口先于停手校验）。
    const inputArgsDigest = digestOf(input);
    const existingInvocation = getInvocation(this.db, context.actorId, context.requestId, context.toolCallId);
    if (existingInvocation) {
      if (existingInvocation.tool_name !== "deliver_artifacts" || existingInvocation.args_digest !== inputArgsDigest) {
        throw new AgentError("IDEMPOTENCY_CONFLICT", "同一工具调用 ID 已绑定不同参数。");
      }
      if (existingInvocation.state === "committed") {
        return { ...JSON.parse(existingInvocation.result_json!) as DeliveryReceipt, replayed: true };
      }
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
      const { receipt } = applyDelivery(
        this.db,
        this.clock(),
        { request, epoch: context.executionEpoch },
        input,
        this.blobs ? { blobs: this.blobs } : undefined,
      );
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

  async prepareProduction(context: RequestContext, input: ToolPrepareProposal): Promise<Proposal> {
    input = inspectOrStripLegacyLipSync(input, { throwAs: "tool" }).value as ToolPrepareProposal;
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
    if (!probes && (intent.operations.some(op =>
      (op.kind === "video" && (videoImageSlots(op.parameters).length > 0 || hasFlowSourceVideo(op.parameters)))
      || (op.kind === "render" && op.parameters.assembly === "audio_podcast"))
      || catalog[RENDER_CATALOG_KEY]?.probeRenderInputs
      || catalog[NARRATED_CATALOG_KEY]?.probeRenderInputs
      || catalog[TIMED_NARRATED_CATALOG_KEY]?.probeRenderInputs
      || catalog[MIXED_CATALOG_KEY]?.probeRenderInputs
      || catalog[AUDIO_PODCAST_CATALOG_KEY]?.probeRenderInputs)) {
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
        spec: proposalSpec,
        replacesProposalId: input.replacesProposal?.proposalId ?? null,
        allowArm: proposalSpec.afterRun === "auto_edit_draft" && !request.stop_requested,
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

  preparePatchTarget(context: ActiveRequestContext, args: unknown): unknown {
    if (!args || typeof args !== "object") return args;
    const patch = args as Record<string, unknown>;
    if (patch.action !== "patch" || "sourceVideo" in patch || typeof patch.workId !== "string"
      || typeof patch.runId !== "string" || typeof patch.baseRevisionId !== "string") return args;
    // 只有已核实属于该作品的运行才可消去冗余 workId。冲突、双来源和不完整输入仍由原合同拒绝。
    const run = getScopedRunRow(this.db, context.actorId, context.conversationId, patch.runId);
    if (run?.work_id !== patch.workId) return args;
    const { workId, ...target } = patch;
    return target;
  }

  async editVideo(context: RequestContext, input: ToolEditVideo, receivedRevisionIds: readonly string[] = []) {
    input = inspectOrStripLegacyLipSync(input, { throwAs: "tool" }).value as ToolEditVideo;
    const request = this.requireRunningRequest(context);
    if (request.delivery_closed) throw new AgentToolError("DELIVERY_CLOSED", "本次请求已经交付。");
    const activeContinuation = assertContinuationToolAllowed(this.db, context.requestId, "edit_video", {
      ...("workId" in input ? { workId: input.workId } : {}),
      ...(input.action === "patch" && "runId" in input && input.runId ? { patchRunId: input.runId } : {}),
      ...(input.action === "patch" && "baseRevisionId" in input && input.baseRevisionId ? { patchBaseRevisionId: input.baseRevisionId } : {}),
      ...(input.action === "select_revision" ? { selectArtifactId: input.artifactId, selectRevisionId: input.revisionId } : {}),
      editAction: input.action,
    });
    const scope = { ownerId: context.actorId, conversationId: context.conversationId };
    if (input.action === "select_revision") {
      if (!this.blobs) throw new AgentToolError("CAPABILITY_UNAVAILABLE", "尚未接入媒体存储，无法核验并切换选定修订。");
      if (!activeContinuation) {
        this.assertBoundContinueSourceActive(request, context, {
          revisions: [{ artifactId: input.artifactId, revisionId: input.revisionId }],
        });
        this.assertTurnAllowsLocalEdit(
          request,
          context,
          "本轮用户明确要求只看、仅诊断或先别修改，不能切换当前选定成片版本。请先汇报本机诊断与审片结论，等待用户明确授权后再修改。",
          "切换当前选定成片版本",
        );
        const targetWorkId = input.workId ?? getArtifactRow(this.db, context.actorId, input.artifactId)?.work_id ?? null;
        if (targetWorkId) {
          this.assertPlanWorkTargetScope(context, targetWorkId, "切换当前选定成片版本");
        }
      }
      const applySelection = this.db.transaction(() => {
        const now = this.clock();
        // 主请求与复查共用一次事务。切换失败必须连同推荐一起回滚，均不推荐时不动头指针。
        const decision = recordDeliveryDecision(this.db, now, context.requestId, input, receivedRevisionIds);
        if (!decision && (input.verdict || input.comparedRevisionId || input.unresolved)) {
          throw new AgentToolError("INVALID_INPUT", "当前没有可记录交付决定的复查，未切换版本。");
        }
        if (decision?.verdict === "reject") {
          return { action: "select_revision" as const, artifactId: input.artifactId, runId: null, decision };
        }
        const selected = selectArtifactHeadRevision(this.db, this.blobs!, now, scope, {
          artifactId: input.artifactId,
          revisionId: input.revisionId,
          ...(input.workId ? { workId: input.workId } : {}),
          ...(input.reason ? { reason: input.reason } : {}),
        });
        return {
          action: "select_revision" as const,
          ...selected,
          ...(decision ? { decision } : {}),
          ...(input.reason ? { reason: input.reason } : {}),
        };
      });
      return applySelection.immediate();
    }
    if (!this.edits || !this.blobs) throw new AgentToolError("CAPABILITY_UNAVAILABLE", "尚未接入素材剪辑。");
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
        if (activeContinuation && latest.workId !== activeContinuation.work_id) {
          throw new AgentToolError("TARGET_SCOPE_MISMATCH", "交付前质检仅允许读取当前绑定作品的剪辑任务。");
        }
        if (input.revision !== undefined) {
          const target = this.edits.read(scope, input.jobId, input.revision);
          return summary(target, latest);
        }
        return summary(latest);
      }
      const items = this.edits.list(scope).items;
      const scopedItems = activeContinuation ? items.filter(item => item.workId === activeContinuation.work_id) : items;
      return scopedItems.map(item => summary(item));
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
        if ("sourceVideo" in input && input.sourceVideo) editRefs.push(input.sourceVideo);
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
      const cutLockConstraints = explicitCutConstraintsToLockConstraints(instCtx.cutConstraints);
      const baseRunId = "runId" in editInput ? editInput.runId : undefined;
      const baseRevisionId = "baseRevisionId" in editInput ? editInput.baseRevisionId : undefined;
      const explicitWorkId = editInput.action === "patch" && "workId" in editInput ? editInput.workId : null;
      const runWorkId = !explicitWorkId && baseRunId
        ? (getScopedRunRow(this.db, context.actorId, context.conversationId, baseRunId)?.work_id ?? null)
        : null;
      const targetWorkId = explicitWorkId ?? runWorkId ?? this.resolveBoundTargetWorkId(context, "局部修改");
      const lockConstraints = targetWorkId
        ? buildStructuredDeliveryQcLockConstraints(
            this.db,
            { ownerId: context.actorId, conversationId: context.conversationId, workId: targetWorkId },
            cutLockConstraints,
          )
        : cutLockConstraints;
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
    const patchImplicitGainSegmentIndices = new Set<number>();
    const intent = input.action === "direct" ? directEdit(this.db, scope, input) : input.action === "patch" ? (() => {
      if (activeContinuation && isDeliveryQcContinuation(activeContinuation)) {
        const assertQcPatch = (cont: ContinuationRow): string => {
          const freshness = evaluateContinuationBaseFreshness(this.db, cont);
          if (!freshness.fresh) {
            throw new AgentToolError(freshness.code, freshness.message);
          }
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
        assertNonQcEditCutLocks(request, input);
        assertEditLocksBeforeAdmit = () => assertNonQcEditCutLocks(this.requireRunningRequest(context), input);
      }
      return patchEdit(
        this.db,
        this.blobs!,
        scope,
        input,
        patchReplacedSegmentIndices,
        patchImplicitGainSegmentIndices,
      );
    })() : (() => {
      assertNonQcEditCutLocks(request, input);
      assertEditLocksBeforeAdmit = () => assertNonQcEditCutLocks(this.requireRunningRequest(context), input);
      return recutEdit(this.db, this.blobs, scope, input);
    })();
    const parent = input.action === "recut"
      ? input.runId
      : input.action === "patch" && "runId" in input && input.runId
        ? input.runId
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
            patchImplicitGainSegmentIndices,
            ...(activeContinuation && isDeliveryQcContinuation(activeContinuation) ? { viaQcEditPatch: true } : {}),
          }
        : undefined,
    );
    if (validatedQcPatchFingerprint && activeContinuation) {
      const freshCont = getContinuationForRequest(this.db, context.requestId);
      if (freshCont) {
        recordContinuationQcPatchAttempt(this.db, this.clock(), freshCont, validatedQcPatchFingerprint);
      }
    }
    if (input.action === "patch" && "sourceVideo" in input && input.sourceVideo) {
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

  /**
   * renderProject 异步准备段：完成受理前门禁、probeRenderInputs、选镜核验与混剪优化，
   * 不持有 SQLite 事务、不写入数据库。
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
      viaQcEditPatch?: boolean;
    },
  ) {
    const request = this.requireRunningRequest(context);
    if (request.delivery_closed) throw new AgentToolError("DELIVERY_CLOSED", "本请求已完成正式交付，不能再受理本地渲染。");
    if (!this.production || !this.blobs) throw new AgentToolError("CAPABILITY_UNAVAILABLE", "免费本地渲染通道未装配。");
    const opRefs = input.operations.flatMap(op => op.inputs);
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
        ...(options?.viaQcEditPatch ? { viaQcEditPatch: true } : {}),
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
    const renderInstCtx = this.resolveRenderInstructionContext(request, context, activeContinuation, { workId: input.workId });
    const refineUserText = renderInstCtx.userTexts.length ? renderInstCtx.userTexts.join("\n") : undefined;
    // 首次渲染、有授权续剪与 patch/QC 新替段统一走同一换音决策；纯 recut 冻结旧段不重新猜。
    const prechecked = !parent || options?.patchOnlyReplacedSegments
      ? resolveRenderNarrationOriginalGain(
          this.db,
          input,
          probes,
          verifiedMediaIndex,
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
      : input;
    let allowedContinuationSubRevs: Set<string> | undefined;
    if (activeContinuation) {
      allowedContinuationSubRevs = resolveContinuationAllowSet(
        this.db,
        activeContinuation,
        isDeliveryQcContinuation(activeContinuation),
      ).allowedRevisions;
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
              requestId: context.requestId,
              continuationTriggerRunId: activeContinuation?.run_id ?? null,
              subtitleDecision: renderInstCtx.subtitleDecision,
              cutConstraints: renderInstCtx.cutConstraints,
              ...(parent ? { parent } : {}),
              mediaIndex: verifiedMediaIndex,
              ...(allowedContinuationSubRevs ? { allowedSubtitleRevisionIds: allowedContinuationSubRevs } : {}),
              ...(signal ? { signal } : {}),
            },
          );
    // 核验最终入片窗、淘汰与锁点，不能凭规划建议跳过核验。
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
        verifiedMediaIndex,
        {
          ownerId: context.actorId,
          conversationId: context.conversationId,
          requestId: context.requestId,
          continuationTriggerRunId: activeContinuation?.run_id ?? null,
          delegatedFullFilm: renderInstCtx.delegatedFullFilm,
          requiresSubtitles: renderInstCtx.requiresSubtitles,
          subtitleDecision: renderInstCtx.subtitleDecision,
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
      // 落库前最终复核显式源入出点（覆盖探测期间新到未消费插话收窄及两步叠层真正源步校验）。
      const admitInstCtx = this.resolveRenderInstructionContext(current, context, activeContinuation, { workId: project.workId });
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
    } else if (parent) {
      recordLocalDeliveryPatch(this.db, this.clock(), context.requestId, parent, receipt.run.id);
    }
    return receipt;
  }

  async renderProject(
    context: RequestContext,
    input: ToolRenderProject,
    parent?: string,
    beforeAdmit?: () => void,
    signal?: AbortSignal,
    options?: { patchOnlyReplacedSegments?: boolean; patchReplacedSegmentIndices?: ReadonlySet<number>; patchImplicitGainSegmentIndices?: ReadonlySet<number>; viaQcEditPatch?: boolean },
  ): Promise<LocalCreationReceipt> {
    input = inspectOrStripLegacyLipSync(input, { throwAs: "tool" }).value as ToolRenderProject;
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
    const refArtifactRefs: NonNullable<InspectShotCandidatesInput["referenceInputs"]> = [];
    if (input.referenceArtifactId?.trim()) {
      const refRow = this.db.prepare(`
        SELECT a.id AS artifact_id, a.head_revision_id, r.digest
        FROM artifacts a
        LEFT JOIN artifact_revisions r ON r.id = a.head_revision_id
        WHERE a.id = ? AND a.owner_id = ? AND a.conversation_id = ?
      `).get(input.referenceArtifactId.trim(), context.actorId, context.conversationId) as {
        artifact_id: string;
        head_revision_id: string | null;
        digest: string | null;
      } | undefined;
      if (refRow?.head_revision_id && refRow.digest) {
        refArtifactRefs.push({
          kind: "artifact_revision",
          artifactId: refRow.artifact_id,
          revisionId: refRow.head_revision_id,
          digest: refRow.digest,
        });
      }
    }
    const inspectRefs = [...(input.candidates ?? []), ...(input.referenceInputs ?? []), ...refArtifactRefs];
    const activeContinuation = assertContinuationToolAllowed(this.db, context.requestId, "inspect_shot_candidates", {
      workId: input.workId,
      inputRevisionIds: [...new Set(inspectRefs.flatMap(ref => (ref.kind === "artifact_revision" ? [ref.revisionId] : [])))],
      inputBlobIds: [...new Set(inspectRefs.flatMap(ref => (ref.kind === "blob" ? [ref.blobId] : [])))],
    });
    if (!this.blobs) {
      throw new AgentToolError("CAPABILITY_UNAVAILABLE", "选镜核验所需的本地媒体存储未装配。");
    }
    if (!activeContinuation) {
      this.assertPlanWorkTargetScope(context, input.workId);
      const refs = [...(input.candidates ?? []), ...(input.referenceInputs ?? []), ...refArtifactRefs];
      const revisions = refs.flatMap(ref =>
        ref.kind === "artifact_revision" ? [{ artifactId: ref.artifactId, revisionId: ref.revisionId }] : [],
      );
      this.assertBoundContinueSourceActive(request, context, revisions.length ? { revisions } : undefined);
    }
    const turnGate = this.resolveBusinessTurnMediaGate(context, {
      activeContinuation,
      workId: input.workId,
    });
    if (turnGate.scopeCorrupt) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前回合的目标或作品范围记录损坏或存在跨作品冲突，无法核实选镜核验边界。");
    }
    if (turnGate.corruptBlocked) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "本轮用户指令授权事实损坏或不可验证，已中止选镜核验，不外发画面或启动识音。");
    }
    const userText = turnGate.turnFacts.consumedTexts.join("\n");
    const flowAuthorizedIds = new Set<string>();
    for (const ref of input.candidates ?? []) {
      if (ref.kind === "artifact_revision") flowAuthorizedIds.add(ref.revisionId);
      else if (ref.kind === "blob") flowAuthorizedIds.add(ref.blobId);
    }
    return runInspectShotCandidates(
      this.db,
      this.blobs,
      this.clock(),
      context,
      input,
      {
        userText,
        cutConstraints: turnGate.turnFacts.facts.cutConstraints,
        turnMediaGate: turnGate,
        ...(activeContinuation ? { activeContinuation } : {}),
        ...this.resolveSelectionScope(context, Boolean(activeContinuation), input.workId, turnGate),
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
    turnGate?: TurnMediaOutboundGate,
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
    if (!inContinuation) {
      const picker = this.readPickerSelectedArtifactRefs(msg, "核验");
      if (picker.active && msg?.conversation_id === context.conversationId && msg.role === "user") {
        for (const ref of picker.refs) {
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
        this.resolveTurnCandidateReviewAuth(context, artifactId, revisionId, turnGate),
      attachedPickerRevisionIds,
      ...(attachedPickerMessageText !== undefined ? { attachedPickerMessageText } : {}),
    };
  }

  /** 读取当前受理消息原文用于识别用户显式重看意图（只读不改授权）。 */
  readActionSourceMessageText(context: RequestContext): string {
    const msg = getMessageRow(this.db, context.actorId, context.actionSourceMessageId);
    return msg && msg.conversation_id === context.conversationId && msg.role === "user" ? msg.text : "";
  }

  confirmVisualRead(context: ShotReadContext, frames: readonly { revisionId: string; timeMs?: number | null }[], qc: boolean) {
    if (!this.blobs) return;
    const request = this.requireRequest(context);
    if (request.state !== "running" || request.execution_epoch !== context.executionEpoch
      || request.stop_requested || request.delivery_closed) return;
    const now = this.clock();
    const exact = frames.flatMap(({ revisionId, timeMs }) => revisionId && timeMs != null ? [{ revisionId, timeMs }] : []);
    if (exact.length) {
      if (qc) recordReceivedQcFrames(this.db, now, context.requestId, exact);
      else recordReceivedDeliveryFrames(this.db, now, context.requestId, exact[0]!.revisionId, exact.map(frame => frame.timeMs));
    }
    confirmShotReceipts(this.db, this.blobs, now, context);
  }

  /** 只为本次真实抽取的帧准备收据。上下文复用沿用原始收据，不生成替代摘要。 */
  recordReadArtifactVisualReceipt(
    context: RequestContext,
    revision: ArtifactRevision,
    blocks: readonly ToolContentBlock[],
    timesMs: readonly number[],
    visualAuth?: { ranges: TimeRangeMs[]; timesMs?: number[]; allowComparisonContext: boolean },
    authScope?: string,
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
    for (const block of blocks) {
      if (block.type === "image") {
        const raw = Buffer.from(block.data, "base64");
        sampled.push({
          timeMs: isImage ? 0 : timesMs[sampled.length]!,
          role: isImage ? "reference" : "read_artifact",
          reason: isImage ? "read_artifact 看图" : "read_artifact 取帧",
          frameDigest: createHash("sha256").update(raw).digest("hex").slice(0, 16),
          width: 0,
          height: 0,
          bytes: raw.length,
        });
      }
    }
    if (sampled.length === 0) return null;
    const authorizedRangesMs = visualAuth && visualAuth.ranges.length > 0 ? visualAuth.ranges : null;
    const authorizedTimesMs = visualAuth?.timesMs && visualAuth.timesMs.length > 0 ? visualAuth.timesMs : null;
    const receipt = recordVisualReadReceipt(this.db, this.blobs, this.clock(), context, {
      workId,
      artifactId: revision.artifactId,
      revisionId: revision.revisionId,
      revisionNumber: revision.revisionNumber,
      blobId: blob.id,
      blobDigest: blob.digest,
      mediaKind: isImage ? "image" : "video",
      sampledFrames: sampled,
      authorizedRangesMs,
      ...(authorizedTimesMs ? { authorizedTimesMs } : {}),
      ...(authScope ? { authScope } : {}),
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
      ...(input.viewMode ? { viewMode: input.viewMode } : {}),
      ...(input.sequence ? { sequence: input.sequence } : {}),
      ...(signal ? { signal } : {}),
    } as Parameters<typeof inspectAuthorizedQcArtifactAndRecord>[0]);
  }

  /**
   * 普通回合与获完整看画授权的自动续剪视频故事板总览（viewMode="storyboard"）：
   * - 仅支持 video/* 且严守 local_only 与窄时间窗隔离；
   * - 使用独立去重层级 resolutionTier="storyboard_grid"（与 standard_1280 物理隔离）；
   * - 绝不调用 recordReadArtifactVisualReceipt 伪造 1280px 微距核验收据。
   */
  async presentStoryboardArtifactMedia(
    context: RequestContext,
    revision: ArtifactRevision,
    options: {
      isContinuation: boolean;
      sequence?: ToolReadArtifact["sequence"];
      visualAuthBounds?: { ranges: TimeRangeMs[]; timesMs?: number[]; allowComparisonContext: boolean; ambiguousVisualTime?: boolean };
      sessionId?: string | null;
      liveContextVisualKeys?: ReadonlySet<string> | null;
      forceRefresh?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<{
    blocks: ToolContentBlock[];
    emittedVisualEvidence: ToolVisualEvidenceTag[];
    sentImages: boolean;
  }> {
    if (!this.blobs) {
      throw new AgentToolError("CAPABILITY_UNAVAILABLE", "媒体存储未装配，无法生成视频故事板总览。");
    }
    const content = revision.content;
    if (content.format !== "media" || !content.mimeType.startsWith("video/")) {
      throw new AgentToolError("INVALID_INPUT", "viewMode=\"storyboard\" 仅支持视频修订。");
    }

    const policy = resolveRequestMediaOutboundPolicy(this.db, {
      ownerId: context.actorId,
      conversationId: context.conversationId,
      requestId: context.requestId,
    });
    if (policy === "local_only") {
      return {
        blocks: [{ type: "text", text: JSON.stringify(revision) }],
        emittedVisualEvidence: [],
        sentImages: false,
      };
    }

    if (options.isContinuation) {
      const cont = getContinuationForRequest(this.db, context.requestId);
      if (!cont || isDeliveryQcContinuation(cont)) {
        return {
          blocks: [{ type: "text", text: JSON.stringify(revision) }],
          emittedVisualEvidence: [],
          sentImages: false,
        };
      }
      const contAuth = resolveContinuationVisualAuth(this.db, context, cont);
      if (!contAuth.visualAuthorized) {
        return {
          blocks: [{ type: "text", text: JSON.stringify(revision) }],
          emittedVisualEvidence: [],
          sentImages: false,
        };
      }
      assertStoryboardScope(options.sequence, contAuth.allowedRangesMs, contAuth.allowedTimesMs, contAuth.ambiguousTime);
    } else if (options.visualAuthBounds) {
      const bounds = options.visualAuthBounds;
      assertStoryboardScope(options.sequence, bounds.ranges, bounds.timesMs ?? [], bounds.ambiguousVisualTime);
    }

    const blob = this.blobs.get(context.actorId, content.blobId);
    const file = this.blobs.filePath(blob.digest);
    const durationMs = typeof content.durationMs === "number" && content.durationMs > 0
      ? content.durationMs
      : (await probeVideoFile(file, undefined, options.signal)).videoDurationMs;

    let shots: StoryboardShotItem[] | undefined;
    if (!options.sequence && revision.runId) {
      try {
        const timeline = extractTimelineForRunRevision(this.db, revision.runId, revision.revisionId, {
          ownerId: context.actorId,
          conversationId: context.conversationId,
        });
        const mapped = timeline.segments
          .filter(seg => seg.kind === "video" || seg.kind === "image")
          .map(seg => ({
            shotIndex: seg.shotIndex,
            outputStartMs: seg.timelineStartMs,
            outputEndMs: seg.timelineEndMs,
            sampleTimeMs: Math.round((seg.timelineStartMs + seg.timelineEndMs) / 2),
            slotLabel: `S${seg.inputSlot + 1}`,
          }));
        if (mapped.length > 0) shots = mapped;
      } catch {
        // 无可编辑时间线时退回自动硬切扫描
      }
    }

    const sheetOptions = {
      revisionId: revision.revisionId,
      blobDigest: blob.digest,
      ...(options.sequence ? { sequence: options.sequence } : {}),
      videoPath: file,
      videoDurationMs: durationMs,
      ...(shots ? { shots } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    };
    const sheet = await renderStoryboardContactSheets(sheetOptions);

    const authScope = JSON.stringify(["read_artifact:storyboard", options.isContinuation ? "continuation" : "normal"]);
    const blocks: ToolContentBlock[] = [{
      type: "text",
      text: options.sequence ? sheet.summaryText : `${sheet.summaryText}（故事板网格总览仅供通览镜头构图与字幕对齐，不替代 1280px 微距细部核查。）`,
    }];
    const emittedVisualEvidence: ToolVisualEvidenceTag[] = [];
    let sentImages = false;

    for (const page of sheet.pages) {
      const key = hashVisualEvidenceKey({
        actorId: context.actorId,
        conversationId: context.conversationId,
        requestId: context.requestId,
        executionEpoch: context.executionEpoch,
        sessionId: options.sessionId ?? null,
        actionSourceMessageId: context.actionSourceMessageId,
        authScope,
        artifactId: revision.artifactId,
        revisionId: revision.revisionId,
        blobId: blob.id,
        blobDigest: blob.digest,
        baselineFingerprint: null,
        timeMs: page.pageIndex,
        resolutionTier: "storyboard_grid" as Parameters<typeof hashVisualEvidenceKey>[0]["resolutionTier"],
        cropKey: options.sequence ? JSON.stringify(options.sequence) : "storyboard_3x3",
      });
      if (!options.forceRefresh && options.liveContextVisualKeys?.has(key)) {
        blocks.push({
          type: "text",
          text: `故事板第 ${page.pageIndex}/${page.totalPages} 页（共 ${page.coveredShots.length} 镜）已在本请求当前上下文展示，直接复用。`,
        });
        continue;
      }
      const imgBlock: ToolContentBlock = {
        type: "image",
        data: page.bytes.toString("base64"),
        mimeType: page.mimeType,
      };
      blocks.push({
        type: "text",
        text: `故事板第 ${page.pageIndex}/${page.totalPages} 页（${page.width}x${page.height}，覆盖 ${page.coveredShots.length} 镜）`,
      });
      blocks.push(imgBlock);
      emittedVisualEvidence.push({ k: key, d: visualImageBlockDigest(imgBlock) });
      sentImages = true;
    }

    return { blocks, emittedVisualEvidence, sentImages };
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
   * 统一复用 resolveTurnEffectiveInstructionFacts 聚合本回合（或有授权续剪源用户消息）的已冻结渲染指令事实与真实用户正文：
   * - 供换音预检、选镜/混剪优化与字幕防漏预检共用，按目标作品/修订范围隔离，绝不重解历史原文扩大旧授权。
   */
  private resolveRenderInstructionContext(
    request: RequestRow,
    context: RequestContext,
    activeContinuation?: ContinuationRow | null,
    targetScope?: InstructionFactScopeTarget,
  ): EffectiveInstructionFacts & { userTexts: string[]; newerUserTexts: string[] } {
    const resolved = resolveTurnEffectiveInstructionFacts(
      this.db,
      { ownerId: context.actorId, conversationId: context.conversationId },
      {
        requestId: request.id,
        ...(context.actionSourceMessageId ? { actionSourceMessageId: context.actionSourceMessageId } : {}),
        ...(activeContinuation ? { activeContinuation } : {}),
        ...(targetScope ? { targetScope } : {}),
        allowMissingInitialRow: true,
      },
    );
    if (activeContinuation && resolved.scopeCorrupt) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "同轮源请求或作品归属记录冲突或损坏，无法核实续剪切点边界。");
    }
    return {
      ...resolved.facts,
      userTexts: resolved.consumedTexts,
      newerUserTexts: resolved.newerUnconsumedTexts,
    };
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
   * 先解析当前回合绑定作品 -> 核实只看/停手与跨作品边界 -> 核实失效继续来源。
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
    _probes?: ReadonlyMap<string, RenderFileProbe>,
  ): void {
    const boundWorkId = this.resolveBoundTargetWorkId(context, "本地渲染");
    this.assertTurnAllowsLocalEdit(
      request,
      context,
      "本轮用户明确要求只看、仅诊断或先别修改，不能受理本地渲染或生成剪辑草稿。请先汇报审片结论并等待用户明确授权。",
      "本次本地渲染",
    );
    if (boundWorkId && boundWorkId !== project.workId) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前回合已绑定其他作品，不能跨作品执行本地渲染。");
    }
    this.assertBoundContinueSourceActive(request, context, renderContinueRefs);
  }

  async planMixedCut(
    context: RequestContext,
    input: PlanMixedCutInput & { shotSelections?: PlanShotSelectionCitation[] },
    signal?: AbortSignal,
  ): Promise<PlanMixedCutResult & { shotSelectionAudit: ShotSelectionAuditResult }> {
    input = inspectOrStripLegacyLipSync(input, { throwAs: "tool" }).value as PlanMixedCutInput & { shotSelections?: PlanShotSelectionCitation[] };
    const request = this.requireRunningRequest(context);
    if (request.delivery_closed) {
      throw new AgentToolError("DELIVERY_CLOSED", "本请求已完成正式交付，不能继续规划混剪。");
    }
    const activeContinuation = assertContinuationToolAllowed(this.db, context.requestId, "plan_mixed_cut", { workId: input.workId });
    if (!this.blobs) throw new AgentToolError("CAPABILITY_UNAVAILABLE", "混剪规划所需的本地媒体存储未装配。");

    const allRefs = [...input.inputs, ...(input.cutawayInputs ?? [])];
    const planRevisions = [
      ...allRefs.flatMap(ref => ref.kind === "artifact_revision" ? [{ artifactId: ref.artifactId, revisionId: ref.revisionId }] : []),
      ...(input.subtitles ? [input.subtitles.track, ...(input.subtitles.otherTracks ?? [])] : []),
    ];

    if (!activeContinuation) {
      this.assertPlanWorkTargetScope(context, input.workId);
      this.assertBoundContinueSourceActive(request, context, planRevisions.length ? { revisions: planRevisions } : undefined);
      this.assertTurnNotExplicitlyStopped(request, context, "本地混剪规划");
    }

    const scope = { ownerId: context.actorId, conversationId: context.conversationId };
    const { shotSelections, ...plannerInput } = input;
    const renderInstCtx = this.resolveRenderInstructionContext(request, context, activeContinuation, { workId: plannerInput.workId });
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
        subtitleDecision: renderInstCtx.subtitleDecision,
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

  inspectSubtitleDeliveryStatus(context: RequestContext, receipt: SubtitleReceipt): SubtitleDeliveryStatus {
    return inspectSubtitleDeliveryStatus(
      this.db,
      { ownerId: context.actorId, conversationId: context.conversationId },
      receipt,
    );
  }

  async updateWorkMemory(context: RequestContext, input: DirectorWorkMemoryPatch) {
    const write = this.db.transaction(() => {
      const request = this.requireRunningRequest(context);
      if (request.delivery_closed) throw new AgentToolError("DELIVERY_CLOSED", "本请求已完成交付，不能再修改作品记忆。");
      const activeContinuation = assertContinuationToolAllowed(this.db, context.requestId, "update_work_memory", { workId: input.workId });
      if (!activeContinuation) {
        this.assertBoundContinueSourceActive(request, context);
      } else {
        assertContinuationWorkMemoryPatchAllowed(this.db, activeContinuation, input);
      }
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
        if (activeContinuation) {
          assertContinuationWorkMemoryPatchAllowed(this.db, activeContinuation, effectiveInput);
        }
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
  timesMs: number[];
  blocks: ToolContentBlock[];
  emittedVisualEvidence: ToolVisualEvidenceTag[];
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
  const timesMs: number[] = [];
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
  const trackEmitted = (blocks: readonly ToolContentBlock[], key: string | null, timeMs?: number): void => {
    if (!key) return;
    for (const block of blocks) {
      if (block.type === "image") {
        if (timeMs !== undefined) timesMs.push(timeMs);
        emittedVisualEvidence.push({ k: key, d: visualImageBlockDigest(block) });
      }
    }
  };

  if (content.mimeType.startsWith("image/")) {
    const key = evidenceKeyFor(0);
    if (canDedup(key)) {
      return {
        blocks: [{ type: "text", text: `图片（rev=${dedup!.revisionId} digest=${blob.digest.slice(0, 12)}）已在本请求当前上下文展示（同版本同分辨率），直接复用。` }],
        emittedVisualEvidence,
        timesMs,
      };
    }
    const { bytes, mimeType } = await readModelImage(file, content.mimeType, blob.size_bytes, signal);
    const blocks = await resizedImageBlocks(bytes, mimeType);
    trackEmitted(blocks, key);
    return { blocks, emittedVisualEvidence, timesMs };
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
        text: `采样范围：授权区间 ${rangeSummary} 自动抽取 ${times.length} 个代表帧（区间内覆盖 ${planned.detectedShotCount} 个镜头${comparisonCount > 0 ? `，含 ${comparisonCount} 帧受限相邻对照上下文` : ""}；总时长 ${duration}ms）。`,
      }];
      for (let index = 0; index < times.length; index++) {
        const meta = planned.frames[index]!;
        const tag = meta.role === "comparison_context" ? "（对照上下文帧）" : "（区间代表帧）";
        const frame = frameByIndex.get(index);
        if (!frame) {
          blocks.push({ type: "text", text: `t=${times[index]}ms${tag}（已在本请求当前上下文展示同版本同分辨率画面，直接复用）` });
          continue;
        }
        blocks.push({ type: "text", text: `t=${times[index]}ms${tag}` });
        const imgBlocks = await resizedImageBlocks(frame, "image/png", facts);
        trackEmitted(imgBlocks, keys[index]!, times[index]!);
        blocks.push(...imgBlocks);
      }
      return { blocks, emittedVisualEvidence, timesMs };
    }

    const times = (explicit ?? [Math.round(facts.videoDurationMs * 0.1), Math.round(facts.videoDurationMs * 0.5),
      lastFrameMs ?? Math.round(facts.videoDurationMs * 0.9)])
      // 末帧展示期间仍应看到末帧；超出画面时长的请求不截断，继续按实际抽帧失败返回。
      .map(clampToLastFrame);
    const { keys, frameByIndex } = await extractMissingFrames(times);
    const blocks: ToolContentBlock[] = explicit ? [] : [{
      type: "text", text: `采样范围：头/中/尾 3 个代表帧（总时长 ${duration}ms）；要核对具体画面时用 frameTimesMs 指定毫秒时间点。`,
    }];
    for (let index = 0; index < times.length; index++) {
      const frame = frameByIndex.get(index);
      if (!frame) {
        blocks.push({ type: "text", text: `t=${times[index]}ms${explicit ? "" : "（代表帧）"}（已在本请求当前上下文展示同版本同分辨率画面，直接复用）` });
        continue;
      }
      blocks.push({ type: "text", text: `t=${times[index]}ms${explicit ? "" : "（代表帧）"}` });
      const imgBlocks = await resizedImageBlocks(frame, "image/png", facts);
      trackEmitted(imgBlocks, keys[index]!, times[index]!);
      blocks.push(...imgBlocks);
    }
    return { blocks, emittedVisualEvidence, timesMs };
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

export type ReadRunWaitInfo = {
  wokeBy: "changed" | "steer" | "stopped" | "lease_lost" | "timeout" | "ineligible";
  waitedMs: number;
};

export function formatUnchangedIncompleteReadRun(
  run: Run,
  pollCount: number,
  waitInfo?: ReadRunWaitInfo,
): string {
  const doneOps = run.operations.filter(op => op.state === "succeeded").length;
  const opStates = run.operations.map(op => `${op.operationId}:${op.state}`).join(", ");
  const note = waitInfo?.wokeBy === "steer"
    ? "同轮收到新的用户插话，已立即结束等待；该运行仍未完成且状态无变化。未完成前严禁宣称已完成或已交付，请先响应用户插话并如实说明后台仍在处理中。"
    : waitInfo?.wokeBy === "lease_lost"
      ? "后台执行租约已释放或过期，该运行状态尚未终结且无新增进展；无可保证的续办确认前严禁宣称已完成或已交付，请如实向用户说明当前状态。"
      : waitInfo?.wokeBy === "timeout"
        ? `已事件等待 ${Math.max(1, Math.round(waitInfo.waitedMs / 1000))}s，本轮本地渲染仍在后台编码中且未完成；未完成前严禁宣称已完成或已交付，也严禁调用 bash sleep 空等；若本轮委托要求出片后当轮复查可再调 read_run 继续受控事件等待，否则请直接如实告知用户后台正在处理中。`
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
        description: "只读已安装技能目录内文件（相对或 SDK 绝对路径，禁越界）。",
        parameters: Type.Object({
          path: Type.String({ minLength: 1, maxLength: 512 }),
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

  // 对大体积复合工具启用无损局部 $defs 去重与短名重命名（ToolDelivery 保持 MarkdownContent 内联），
  // 保持 Ajv 与 Gemini 净化语义一致，为 64k 上下文预算留出余量。
  const COMPACT_REF_DEFS = new Set([
    "ToolReadArtifact", "ToolPrepareProposal", "ToolRenderProject", "ToolEditVideo",
    "ToolDelivery", "ToolPublishProject", "ToolConfirmReview", "ToolRecordWorkFeedback", "ToolStartWork",
  ]);
  const sharedDescriptions = new Set<string>();
  const schemaOf = (defName: string) => inlineSchema(defName, sharedDescriptions, {
    stripRootDescription: true,
    stripDescriptions: true,
    compactRefs: COMPACT_REF_DEFS.has(defName),
  });
  // 同型非空字符串枚举已精确限定标量类型，省略冗余 type:"string"（与 inlineSchema 对齐，Gemini 净化按 enum 元素自动推导 "string"）。
  const stringEnum = <T extends string>(values: readonly T[]) => Type.Unsafe<T>({ enum: [...values] });
  const nullableStringEnum = <T extends string>(values: readonly T[]) => Type.Unsafe<T | null>({ anyOf: [{ enum: [...values] }, { type: "null" }] });

  const resolveLivePiSessionVisuals = (extCtx?: ExtensionToolContext): {
    sessionId: string | null;
    liveContextVisualKeys: Set<string> | null;
  } => {
    const sm = extCtx?.sessionManager;
    if (!sm) return { sessionId: null, liveContextVisualKeys: null };
    return {
      sessionId: sm.getSessionId(),
      liveContextVisualKeys: receivedLiveVisualKeys(sm, sm.buildSessionProjection().messages),
    };
  };

  const visualContext = (toolCallId: string, extCtx?: ExtensionToolContext): ShotReadContext => {
    const context: ShotReadContext = { ...requireContext(holder, toolCallId), pendingShotReceipts: [] };
    const qc = isDeliveryQcContinuation(holder.current?.continuation);
    if (tools instanceof BusinessTools) {
      onVisualDelivery(extCtx?.sessionManager, context.requestId, toolCallId,
        frames => tools.confirmVisualRead(context, frames, qc));
    }
    return context;
  };

  const executeReadArtifact = async (
    toolCallId: string,
    args: unknown,
    signal: AbortSignal | undefined,
    extCtx: ExtensionToolContext,
    sharedContext?: ShotReadContext,
  ) => {
      const context = sharedContext ?? visualContext(toolCallId, extCtx);
      const input = args as ToolReadArtifact;
      if (input.sequence && (input.viewMode !== "storyboard" || input.frameTimesMs || input.sequence.endMs <= input.sequence.startMs)) {
        throw new AgentToolError("INVALID_INPUT", "连续帧需 viewMode=storyboard 和非空 sequence 半开区间，不与 frameTimesMs 混用。");
      }
      const isContinuation = Boolean(holder.current?.continuation);
      const isDeliveryQc = isDeliveryQcContinuation(holder.current?.continuation);
      // 交付前 QC 阶段：先严格筛选获双授权且显式给源时刻的备选原片视频（viewMode="storyboard" 时直走成片故事板路径）；
      // 其余仍严格走 qc/frame-inspection.ts 单一入口（仅当前/同构件获批成片修订或允许清单内参考图，禁外发非当前成片仍拒绝），绝不走普通续剪放宽。
      if (isDeliveryQc && media && tools instanceof BusinessTools) {
        const qcLivePi = resolveLivePiSessionVisuals(extCtx);
        const qcCandidate = input.viewMode === "storyboard"
          ? null
          : await tools.presentDeliveryQcCandidateMedia(context, input, signal, {
              sessionId: qcLivePi.sessionId,
              ...(qcLivePi.liveContextVisualKeys ? { liveContextVisualKeys: qcLivePi.liveContextVisualKeys } : {}),
            });
        if (qcCandidate) {
          return {
            content: qcCandidate.blocks,
            details: {
              visualRequestId: context.requestId,
              privateEditMedia: true,
              artifactId: qcCandidate.artifactId,
              revisionId: qcCandidate.revisionId,
              receiptId: qcCandidate.receiptId,
              ...(qcCandidate.emittedVisualEvidence.length ? { visualEvidence: qcCandidate.emittedVisualEvidence } : {}),
              ...(qcCandidate.forceRefreshApplied ? { visualForceRefresh: true } : {}),
            },
          };
        }
        const viewTier = input.viewMode === "storyboard" ? "storyboard_grid" : "standard_1280";
        const authScope = JSON.stringify([
          "read_artifact:delivery_qc",
          input.viewMode ?? "frames",
          input.sequence ?? null,
        ]);
        const qcEvidenceKeyFor = (artifactId: string, revisionId: string, timeMs: number, cropKey: string): string =>
          hashVisualEvidenceKey({
            actorId: context.actorId,
            conversationId: context.conversationId,
            requestId: context.requestId,
            executionEpoch: context.executionEpoch,
            sessionId: qcLivePi.sessionId,
            actionSourceMessageId: context.actionSourceMessageId,
            authScope,
            artifactId,
            revisionId,
            blobId: revisionId,
            blobDigest: revisionId,
            baselineFingerprint: null,
            timeMs: Math.round(timeMs),
            resolutionTier: viewTier as Parameters<typeof hashVisualEvidenceKey>[0]["resolutionTier"],
            cropKey,
          });
        const qcForceRefresh = isExplicitVisualReinspectText(tools.readActionSourceMessageText(context));
        const liveQcKeys = !qcForceRefresh ? qcLivePi.liveContextVisualKeys : null;
        let effectiveQcInput: ToolReadArtifact = input;
        const reusedLiveTimesMs: number[] = [];
        if (
          input.viewMode !== "storyboard"
          && Array.isArray(input.frameTimesMs)
          && input.frameTimesMs.length > 0
          && liveQcKeys
          && liveQcKeys.size > 0
        ) {
          const missingTimesMs: number[] = [];
          for (const t of input.frameTimesMs) {
            if (!Number.isFinite(t) || t < 0) {
              missingTimesMs.push(t);
              continue;
            }
            const key = qcEvidenceKeyFor(input.artifactId, input.revisionId, t, "full");
            if (liveQcKeys.has(key)) reusedLiveTimesMs.push(Math.round(t));
            else missingTimesMs.push(t);
          }
          if (reusedLiveTimesMs.length > 0 && missingTimesMs.length === 0) {
            return {
              content: [{
                type: "text" as const,
                text: `交付前 QC 抽帧（artifactId=${input.artifactId}, revisionId=${input.revisionId}, t=${reusedLiveTimesMs.map(t => `${t}ms`).join(",")}）已在本请求当前上下文中，直接复用。`,
              }],
              details: {
                visualRequestId: context.requestId,
                privateEditMedia: false,
                artifactId: input.artifactId,
                revisionId: input.revisionId,
                inspectedTimesMs: [],
                preparedFrameTimesMs: [],
              },
            };
          }
          if (reusedLiveTimesMs.length > 0 && missingTimesMs.length > 0) {
            effectiveQcInput = { ...input, frameTimesMs: missingTimesMs as [number, ...number[]] };
          }
        }
        const qcFrame = await tools.inspectDeliveryQcArtifactMedia(context, effectiveQcInput, signal);
        if (qcFrame) {
          const emittedVisualEvidence: ToolVisualEvidenceTag[] = [];
          let imgOrdinal = 0;
          let lastFullTimeMs: number | null = null;
          let lastText = "";
          for (const block of qcFrame.content) {
            if (block.type === "text" && typeof block.text === "string") {
              lastText = block.text;
              continue;
            }
            if (block.type !== "image" || !block.data || !block.mimeType) continue;
            const preparedTime = qcFrame.preparedFrameTimesMs?.[imgOrdinal] ?? null;
            const isMouthCrop = preparedTime === null && /mouthRoi\(/u.test(lastText);
            const effectiveTimeMs = preparedTime ?? lastFullTimeMs ?? imgOrdinal;
            if (preparedTime !== null) lastFullTimeMs = preparedTime;
            const digest = visualImageBlockDigest(block);
            const cropKey = input.viewMode === "storyboard"
              ? `page:${imgOrdinal}`
              : isMouthCrop
                ? `mouth_roi:${effectiveTimeMs}`
                : "full";
            const key = qcEvidenceKeyFor(qcFrame.artifactId, qcFrame.revisionId, effectiveTimeMs, cropKey);
            emittedVisualEvidence.push({ k: key, d: digest });
            imgOrdinal += 1;
            lastText = "";
          }
          const finalContent = reusedLiveTimesMs.length > 0
            ? [
                {
                  type: "text" as const,
                  text: `以下时刻已在本请求当前上下文中，跳过重复抽帧直接复用：${reusedLiveTimesMs.map(t => `t=${t}ms`).join("、")}。`,
                },
                ...qcFrame.content,
              ]
            : qcFrame.content;
          return {
            content: finalContent,
            details: {
              visualRequestId: context.requestId,
              privateEditMedia: qcFrame.privateEditMedia,
              artifactId: qcFrame.artifactId,
              revisionId: qcFrame.revisionId,
              inspectedTimesMs: qcFrame.inspectedTimesMs,
              preparedFrameTimesMs: qcFrame.preparedFrameTimesMs,
              ...(emittedVisualEvidence.length ? { visualEvidence: emittedVisualEvidence } : {}),
              ...(qcForceRefresh ? { visualForceRefresh: true } : {}),
            },
          };
        }
      }
      const revision = await tools.readArtifact(context, input);
      const content = revision.content;
      const livePi = resolveLivePiSessionVisuals(extCtx);
      // 视频故事板总览（viewMode="storyboard"）：独立 resolutionTier="storyboard_grid" 去重，绝不登记 1280px 微距核验收据。
      if (input.viewMode === "storyboard" && !isDeliveryQc && media && tools instanceof BusinessTools) {
        const visualAuthBounds = !isContinuation && content.format === "media" && content.mimeType.startsWith("video/")
          ? tools.resolveVideoVisualAuthBounds(context, input.artifactId, input.revisionId)
          : undefined;
        const forceReinspect = isExplicitVisualReinspectText(tools.readActionSourceMessageText(context));
        const sb = await tools.presentStoryboardArtifactMedia(context, revision, {
          ...(input.sequence ? { sequence: input.sequence } : {}),
          isContinuation,
          ...(visualAuthBounds ? { visualAuthBounds } : {}),
          sessionId: livePi.sessionId,
          liveContextVisualKeys: livePi.liveContextVisualKeys,
          forceRefresh: forceReinspect,
          ...(signal ? { signal } : {}),
        });
        return {
          content: sb.blocks,
          details: {
            visualRequestId: context.requestId,
            privateEditMedia: sb.sentImages,
            artifactId: revision.artifactId,
            revisionId: revision.revisionId,
            ...(sb.emittedVisualEvidence.length ? { visualEvidence: sb.emittedVisualEvidence } : {}),
            ...(forceReinspect ? { visualForceRefresh: true } : {}),
          },
        };
      }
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
              visualRequestId: context.requestId,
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
      const visualAuthBounds = !isContinuation && content.format === "media" && content.mimeType.startsWith("video/") && tools instanceof BusinessTools
        ? tools.resolveVideoVisualAuthBounds(context, input.artifactId, input.revisionId)
        : undefined;
      const rangePlan = !input.frameTimesMs?.length && visualAuthBounds && visualAuthBounds.ranges.length > 0
        ? { ranges: visualAuthBounds.ranges, allowComparisonContext: visualAuthBounds.allowComparisonContext }
        : undefined;
      const isLibraryImport = tools instanceof BusinessTools && tools.isLibraryImportRevision(revision.revisionId);
      const forceReinspect = tools instanceof BusinessTools
        ? isExplicitVisualReinspectText(tools.readActionSourceMessageText(context))
        : false;
      const readAuthScope = JSON.stringify([
        "read_artifact:normal",
        isLibraryImport ? "lib" : "work",
        input.frameTimesMs?.length ? "explicit" : rangePlan ? "range" : "default",
        visualAuthBounds ?? null,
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
          ? tools.recordReadArtifactVisualReceipt(
              context,
              revision,
              mediaPresentation.blocks,
              mediaPresentation.timesMs,
              visualAuthBounds,
              readAuthScope,
            )
          : null;
        return {
          content: mediaPresentation.blocks,
          details: {
            visualRequestId: context.requestId,
            privateEditMedia: isPrivateMedia,
            ...(revision.runId ? { preparedFrameTimesMs: mediaPresentation.timesMs } : {}),
            artifactId: revision.artifactId,
            revisionId: revision.revisionId,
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
  };

  const readArtifact: ToolDefinition = {
    name: "read_artifact",
    label: "读取产物修订",
    description: "读授权修订（文本/图/音频事实）。视频按 frameTimesMs 抽帧（≤8），storyboard 通览或配 sequence 读≤9连续帧（crop 用显示像素）。",
    parameters: schemaOf("ToolReadArtifact"),
    execute(toolCallId, args, signal, _onUpdate, extCtx) {
      return executeReadArtifact(toolCallId, args, signal, extCtx);
    },
  };

  const deliverArtifacts: ToolDefinition = {
    name: "deliver_artifacts",
    label: "交付本轮草稿",
    description: "交付草稿或修订（revise 先读 read_artifact），视频用 reviewGroups 绑定；采用原文走 confirm_review，勿用本工具替代校对字幕。",
    parameters: schemaOf("ToolDelivery"),
    prepareArguments: rawArgs =>
      tools instanceof BusinessTools ? tools.prepareDeliverArtifactsArguments(holder.current, rawArgs) : rawArgs,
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
    description: "提交提案。outputSlot 为字符串槽 ID（如 \"video\"/\"audio\"，非数字）。最终视频带 workId/outputTarget 与已认可 reviewInputs，Flow 禁附 render。",
    parameters: schemaOf("ToolPrepareProposal"),
    prepareArguments: preparePrepareProductionArguments,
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
    description: "封存工作区工程与 entrypoint（1-512 相对路径，禁 /skills）；改版传 artifactId+baseRevisionId。",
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

  const readMissingFrames = async (
    error: unknown, toolCallId: string, signal: AbortSignal | undefined, extCtx: ExtensionToolContext,
  ) => {
    // 任何后台接续回合（普通自动续剪及交付 QC）均不得走自动代抽补帧，原样抛错要求显式 read_artifact。
    if (!(error instanceof MissingShotFrames) || !media || !(tools instanceof BusinessTools)
      || !extCtx?.model?.input?.includes("image") || Boolean(holder.current?.continuation)) throw error;
    // 在单轮 ≤8 帧预算内按修订分组跨素材合并补读，共享同一确认上下文，全部经 read_artifact 授权、版本和送达核验。
    const grouped = new Map<string, { artifactId: string; revisionId: string; frameTimesMs: number[] }>();
    let budget = 8;
    for (const gap of error.gaps) {
      if (budget <= 0) break;
      const fr = gap.frameRead!;
      const key = `${fr.artifactId}\0${fr.revisionId}`;
      let entry = grouped.get(key);
      if (!entry) {
        entry = { artifactId: fr.artifactId, revisionId: fr.revisionId, frameTimesMs: [] };
        grouped.set(key, entry);
      }
      for (const t of fr.frameTimesMs) {
        if (budget <= 0) break;
        if (!entry.frameTimesMs.includes(t)) {
          entry.frameTimesMs.push(t);
          budget -= 1;
        }
      }
    }
    const groups = [...grouped.values()].filter(g => g.frameTimesMs.length > 0);
    if (groups.length === 0) throw error;

    const sharedContext = visualContext(toolCallId, extCtx);
    const mergedContent: ToolContentBlock[] = [];
    const mergedEvidence: ToolVisualEvidenceTag[] = [];
    const mergedPreparedTimes: (number | null)[] = [];
    const selectionPreviewItems: Array<{ revisionId: string; requestId: string; evidenceKey?: string }> = [];
    let mergedPrivateEditMedia = false;
    let mergedImageCount = 0;

    for (const group of groups) {
      const read = await executeReadArtifact(toolCallId, group, signal, extCtx, sharedContext);
      const imgCount = read.content.filter(block => block.type === "image").length;
      if (imgCount === 0) continue;
      if (groups.length > 1) {
        mergedContent.push({ type: "text", text: `[revisionId=${group.revisionId}]` });
      }
      mergedContent.push(...(read.content as ToolContentBlock[]));
      const det = (read.details ?? {}) as {
        visualRequestId?: string;
        privateEditMedia?: boolean;
        revisionId?: string;
        visualEvidence?: ToolVisualEvidenceTag[];
        preparedFrameTimesMs?: (number | null)[];
      };
      if (det.privateEditMedia) mergedPrivateEditMedia = true;
      const itemRevId = det.revisionId ?? group.revisionId;
      const itemReqId = det.visualRequestId ?? sharedContext.requestId;
      for (let i = 0; i < imgCount; i++) {
        const ev = det.visualEvidence?.length === imgCount ? det.visualEvidence[i] : undefined;
        if (ev) mergedEvidence.push(ev);
        const pt = det.preparedFrameTimesMs?.length === imgCount ? det.preparedFrameTimesMs[i] ?? null : null;
        mergedPreparedTimes.push(pt);
        selectionPreviewItems.push({
          revisionId: itemRevId,
          requestId: itemReqId,
          ...(ev?.k ? { evidenceKey: ev.k } : {}),
        });
      }
      mergedImageCount += imgCount;
    }

    if (mergedImageCount === 0) throw error;
    const gaps = error.gaps.map(gap => ({ segmentIndex: gap.segmentIndex, read: gap.frameRead }));
    const readRevisions = groups.map(group => group.revisionId).join("、");
    return {
      content: [{ type: "text" as const, text: `尚未受理渲染。选镜缺帧 ${JSON.stringify(gaps)}。本次补读 ${readRevisions}，请判断画面是否适用，核齐后保留或调整原参数再提交。` }, ...mergedContent],
      details: {
        visualRequestId: sharedContext.requestId,
        privateEditMedia: mergedPrivateEditMedia,
        selectionPreview: true,
        selectionPreviewItems,
        ...(groups.length === 1 ? { artifactId: groups[0]!.artifactId, revisionId: groups[0]!.revisionId } : {}),
        ...(mergedEvidence.length === mergedImageCount ? { visualEvidence: mergedEvidence } : {}),
        ...(mergedPreparedTimes.length === mergedImageCount ? { preparedFrameTimesMs: mergedPreparedTimes } : {}),
      },
    };
  };

  const editVideo: ToolDefinition = {
    name: "edit_video", label: "剪辑现有素材",
    description: "剪辑素材勿改锁点，Flow 须另获许可。本地 direct/patch/recut 支持最长 30 分钟（1800 秒）成片。局改 patch(runId+baseRevisionId) 照抄 read_run.patchTarget，独立视频用 workId+sourceVideo 按区间换画或加 visualPatches（去角落/固定或移动水印优先用 delogo_mask 无痕边缘插值，避免 blur_mask 大块模糊）。select_revision 填 reason/unresolved/comparedRevisionId，recommend 选优、reject 拒全版，保历史与认可版。区间左闭右开（endMs 取 nextShotFirstFrameMs 勿取 targetLastFrameMs）；timeAnchors 用段内相对毫秒，有字勿 flipHorizontal；audioProtection 护音频直拷贝，视频全画面转码。",
    parameters: schemaOf("ToolEditVideo"),
    prepareArguments(raw) {
      const args = prepareEditVideoArguments(raw);
      return holder.current && tools instanceof BusinessTools ? tools.preparePatchTarget(holder.current, args) : args;
    },
    async execute(toolCallId, args, signal, _onUpdate, extCtx) {
      const context = requireContext(holder, toolCallId);
      let result;
      try {
        result = tools instanceof BusinessTools
          ? await tools.editVideo(context, args as ToolEditVideo, receivedVisualRevisionIds(extCtx?.sessionManager, context.requestId))
          : await tools.editVideo(context, args as ToolEditVideo);
      } catch (error) {
        return readMissingFrames(error, toolCallId, signal, extCtx);
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result) }], details: result,
        ...((args as ToolEditVideo).action === "select_revision" && result && typeof result === "object"
          && "decision" in result && result.decision ? { terminate: true } : {}),
      };
    },
  };
  const renderProject: ToolDefinition = {
    name: "render_project",
    label: "受理本地渲染",
    description: "免费本地渲染，draft 勿覆原片；mixed_concat 支持最长 30 分钟（1800 秒）成片，去水印/角标可在 visualPatches 中选用 delogo_mask（边缘插值无痕去除）。purpose 仅限 draft|preview|production（无 final）：无已确认 reviewInputs 一律 draft（可省），有认可 reviewInputs 才用 production。普通授权混剪可见真实画面后可直接调用本工具。outputSlot 为字符串槽 ID（如 \"video\"，非数字）。单操作 mixed_concat 写 operations[0].target，可省 inputSources。换配音设 originalGain:0（不做本地改口型；口播换词需先定台词再云端重生成），保留/混音设正值；可加 dataCards；直出字幕绑同源待审头版字幕草稿，禁止覆盖已有已认可/手改字幕。",
    parameters: schemaOf("ToolRenderProject"),
    prepareArguments: prepareRenderProjectArguments,
    async execute(toolCallId, args, signal, _onUpdate, extCtx) {
      const context = requireContext(holder, toolCallId);
      let receipt;
      try {
        receipt = tools instanceof BusinessTools
          ? await tools.renderProject(context, args as ToolRenderProject, undefined, undefined, signal)
          : await tools.renderProject(context, args as ToolRenderProject);
      } catch (error) {
        return readMissingFrames(error, toolCallId, signal, extCtx);
      }
      return {
        content: [{ type: "text" as const, text: `本地渲染已受理：${JSON.stringify({ runId: receipt.run.id, state: receipt.run.state, reviewTargets: receipt.reviewTargets })}` }],
        details: { runId: receipt.run.id },
      };
    },
  };

  const readProposal: ToolDefinition = {
    name: "read_proposal",
    label: "读取制作提案",
    description: "读提案范围、输入与报价。",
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

  const readRun: ToolDefinition = {
    name: "read_run",
    label: "读取制作运行",
    description: "查运行状态、issue、输入输出、费用、尺寸时长与 continuity。",
    parameters: schemaOf("ToolReadRun"),
    async execute(toolCallId, args, signal, _onUpdate, extCtx) {
      // 每次依法执行请求、续剪与会话范围校验，不在鉴权前短路。
      const context = requireContext(holder, toolCallId);
      const run = await tools.readRun(context, args as ToolReadRun);
      const continuity = tools instanceof BusinessTools ? tools.readRunContinuity(context, run.id) : undefined;
      const fullText = tools instanceof BusinessTools && continuity
        ? tools.readRunText(context, run, continuity) : JSON.stringify(run);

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

      const wasFirstRead = !isRepeatUnchanged;
      const waiter = isOwnLocalIncomplete ? holder.current?.waitForLocalRenderRunChange : undefined;

      // 非本轮自身未完成本地渲染（如远端/提案/跨请求运行）首读始终 0ms 立即返回完整快照。
      if (wasFirstRead && !(waiter && tools instanceof BusinessTools)) {
        return {
          content: [{ type: "text" as const, text: fullText }],
          details: { runId: run.id },
        };
      }

      // 本轮自身未完成本地渲染：无论首读还是复查，均直接接入既有 EventHub 受控事件等待，单次调用直出终态。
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

        // 任何唤醒原因（进展/终态/暂停/steer/lease丢失/预算超时）后均重新校验请求、epoch、续剪与会话授权。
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
        const latestFullText = tools.readRunText(postContext, latestRun, latestContinuity);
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

        // 独审 P6-MUST-FIX-1：首读被提前唤醒（如 steer/lease_lost/timeout）且运行尚未变化时，
        // 模型尚未拿到该运行的基础完整快照，必须返回完整 JSON 并写入基准缓存，绝不返回缺字段压缩短文本。
        if (wasFirstRead) {
          if (!live.available) {
            turnReadRunCache.set(cacheKey, { fullText: latestFullText, polls: 1 });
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
    description: "分页列 proposals/runs（nextCursor 翻页）。",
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
    description: "查作品库元数据，不引入或外发。",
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
    description: "幂等引入 library_import（不授外发/付费权，禁接续/跨作品/歧义）。",
    parameters: compactSchemaDefs(Type.Unsafe<LocalLibraryReuseInput>({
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
        mediaKind: { enum: ["video", "audio", "image"] },
        sourceCategory: { enum: ["flow", "colab", "generated", "upload", "stock"] },
        dateRange: { enum: ["all", "today", "yesterday", "last_7_days", "last_30_days"] },
        versionLabel: { type: "string", minLength: 1, maxLength: 32 },
        workId: { anyOf: [{ $ref: "#/$defs/Id" }, { type: "null" }] },
      },
    }), false),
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
    description: "搜免费图/视/音乐（limit 1-10，按批次存库，视频带 workId）。",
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
    description: "按 batchId 读原批次候选。",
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
    description: "建视频事项。adoptContent 可采用独立脚本，message_text 仅逐字采用一整条消息，勿取夹带任务要求的局部脚本。",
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
    description: "读作品审阅组、认可与意见；切作品传 activate:true。",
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
    description: "记录用户明确认可，不代决定。",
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
    description: "关联意见到修订（原文传 null），不改原稿；segmentId 仅取 read_run 的 run.segments，勿用时间线猜，无匹配省略。",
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
    description: `查选题榜（${Object.entries(VIDEO_TOPIC_CHARTS).map(([id, label]) => `${label}=${id}`).join("/")}）或配乐榜（musicChart=douyin-music|tiktok-sounds，无许可），limit 1-20。`,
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
      const baseNextStep = extraFacts.length > 0 ? `${stateText}；${extraFacts.join("，")}。` : `${stateText}。`;
      nextStep = liveStatus.reviewState === "pending_review"
        ? `${baseNextStep}若当前为明确委托直出带字幕初剪草稿且无已认可/手改同源字幕冲突，可直接绑定 { artifactId: "${result.artifact.artifactId}", revisionId: "${liveStatus.currentRevisionId}" } 到 render_project parameters.subtitles（保留待审态）。`
        : baseNextStep;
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
    description: "采用原批次 candidateId 并登记来源（视频带 workId；FreeToUse 仅 UGC 传 personal_social_ugc）。",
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
    description: "配音或原声生成时间码字幕，自动读原消息单句原文，勿用 deliver_artifacts 替代校对字幕。仅做或先审时停等，以工作台当前审阅状态为准，点「校对字幕」修改并「认可 vN」，不要点名旧版或催促重复认可。处理中无需重复提交，空闲可点「用这版字幕继续制作」或对话中明确要求出片，勿编造「确认并继续」。明确委托整片剪辑渲染并要求加同步字幕且无需先审时直绑 parameters.subtitles，禁调 confirm_review 代认。",
    parameters: schemaOf("ToolCreateSubtitles"),
    async execute(toolCallId, args, signal) {
      const context = requireContext(holder, toolCallId);
      const result = await tools.createSubtitles(context, args as ToolCreateSubtitles, signal);
      return formatSubtitleToolResult(context, result);
    },
  };

  const dubFree: ToolDefinition = {
    name: "dub_free",
    label: "免费配音",
    description: "离线直调 Edge 配音；常规走 prepare_production kind=speech。",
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
    description: "合并作品约束、角色对白与小样状态；shotDecisions 记淘汰/缺口/改判/锁点，无需为抄收据机械调用。",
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
    description: "按指定时刻本地截 PNG 存参考帧（不外发）。",
    parameters: compactSchemaDefs(Type.Object({
      artifactId: Type.String({ minLength: 1, maxLength: 64 }),
      revisionId: Type.String({ minLength: 1, maxLength: 64 }),
      timeMs: Type.Integer({ minimum: 0, maximum: 86_400_000 }),
      title: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
      workId: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 64 }), Type.Null()])),
    }), false),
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
    description: "本机诊画面/声音/收据/底稿/备选；获对白授权可开 includeAsr，不外发帧。",
    parameters: compactSchemaDefs(Type.Object({
      artifactId: Type.String({ minLength: 1, maxLength: 64 }),
      revisionId: Type.String({ minLength: 1, maxLength: 64 }),
      workId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      rangeMs: Type.Optional(Type.Object({
        startMs: Type.Integer({ minimum: 0, maximum: 86_400_000 }),
        endMs: Type.Integer({ minimum: 1, maximum: 86_400_000 }),
      })),
      includeAsr: Type.Optional(Type.Boolean()),
      referenceText: Type.Optional(Type.String({ minLength: 1, maxLength: 8000 })),
    }), false),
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
      label: "规划混剪节奏与防跳剪",
      description: "只读建议对白/配乐/遮剪/字幕偏移。普通授权混剪可见真实画面后可直接调 render_project。",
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
          { minItems: 1, maxItems: 36 },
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
              inputSlot: Type.Integer({ minimum: 0, maximum: 35 }),
              startMs: Type.Integer({ minimum: 0, maximum: 86_400_000 }),
              durationMs: Type.Integer({ minimum: 1, maximum: 1_800_000 }),
              originalGain: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
              fitMode: Type.Optional(stringEnum(["cover_crop", "contain_pad", "blur_backdrop"])),
              pictureSource: Type.Optional(Type.Object({
                inputSlot: Type.Integer({ minimum: 0, maximum: 35 }),
                startMs: Type.Integer({ minimum: 0, maximum: 86_400_000 }),
              }, { additionalProperties: false })),
              framing: Type.Optional(stringEnum(["tight_upper", "tight_center", "tight_left", "tight_right"])),
              timeAnchors: Type.Optional(Type.Array(Type.Object({
                sourceMs: Type.Integer({ minimum: 0, maximum: 1_800_000 }),
                targetMs: Type.Integer({ minimum: 0, maximum: 1_800_000 }),
              }, { additionalProperties: false }), { minItems: 2, maxItems: 16 })),
              flipHorizontal: Type.Optional(Type.Boolean()),
              lockCut: Type.Optional(Type.Boolean()),
            }, { additionalProperties: false }),
            Type.Object({
              kind: stringEnum(["image"]),
              inputSlot: Type.Integer({ minimum: 0, maximum: 35 }),
              durationMs: Type.Integer({ minimum: 1, maximum: 1_800_000 }),
              fitMode: Type.Optional(stringEnum(["cover_crop", "contain_pad", "blur_backdrop"])),
              kenBurns: Type.Optional(stringEnum(["none", "zoom_in", "zoom_out", "pan"])),
              flipHorizontal: Type.Optional(Type.Boolean()),
              lockCut: Type.Optional(Type.Boolean()),
            }, { additionalProperties: false }),
          ]),
          { minItems: 1, maxItems: 36 },
        ),
        segmentIds: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { minItems: 1, maxItems: 36 })),
        music: Type.Optional(schemaOf("MixedConcatMusic")),
        audioMix: Type.Optional(schemaOf("MixedConcatAudioMix")),
        narration: Type.Optional(Type.Object({
          inputSlot: Type.Integer({ minimum: 0, maximum: 35 }),
          timelineStartMs: Type.Integer({ minimum: 0, maximum: 1_800_000 }),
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
          segmentIndex: Type.Integer({ minimum: 0, maximum: 35 }),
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
        }, { additionalProperties: false }), { minItems: 1, maxItems: 36 })),
      }, { additionalProperties: false }), false),
      prepareArguments: preparePlanMixedCutArguments,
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
      description: "核对候选低清帧与对白并记收据（candidatePagination 分批，同上下文去重，forceRefresh 重看）。",
      parameters: compactSchemaDefs(Type.Object({
        workId: Type.String({ minLength: 1, maxLength: 64 }),
        candidates: Type.Optional(Type.Array(shotSelectionInputRefSchema(), { minItems: 1, maxItems: 12 })),
        candidateOffset: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000 })),
        candidateLimit: Type.Optional(Type.Integer({ minimum: 1, maximum: 12 })),
        referenceInputs: Type.Optional(Type.Array(shotSelectionInputRefSchema(), { minItems: 1, maxItems: 6 })),
        referenceArtifactId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        plannedSegments: Type.Optional(Type.Array(Type.Object({
          slotLabel: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
          artifactId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
          revisionId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
          blobId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
          startMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 86_400_000 })),
          durationMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 1_800_000 })),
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
        const context = visualContext(toolCallId, extCtx);
        const livePi = resolveLivePiSessionVisuals(extCtx);
        const input = args as InspectShotCandidatesInput;
        const { result, blocks, privateEditMedia, emittedVisualEvidence, forceRefreshApplied } = await tools.inspectShotCandidates(
          context,
          extCtx?.model && !extCtx.model.input?.includes("image") ? { ...input, includeVisualFrames: false } : input,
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
            visualRequestId: context.requestId,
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
    ...(readSkillFile ? [readSkillFile] : [])];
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
        // JSON Schema 长度/数量下限默认为 0。
        if ((key === "minLength" || key === "minItems") && value === 0) continue;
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
  // ToolDelivery 保持 root.properties.items 原样内联，确保 Ajv coerceTypes 与 beforeToolCall 严格类型拦截路径不变，
  // 仅对其余字段（reviewGroups 及 $defs）做无损结构去重。
  let syntheticSeq = 0;
  const preserveRootItems = keepMarkdownInline && root.properties && typeof root.properties === "object"
    && !Array.isArray(root.properties) && "items" in (root.properties as Record<string, unknown>);
  for (let round = 0; round < 6; round++) {
    const freq = new Map<string, { count: number; sample: Record<string, unknown> }>();
    const countNode = (sub: Record<string, unknown>): Record<string, unknown> => {
      if (isMarkdownBranch(sub)) return sub;
      mapSchemaChildren(sub, countNode);
      if (typeof sub.$ref !== "string") {
        const serialized = JSON.stringify(sub);
        if (serialized.length >= 22) {
          const entry = freq.get(serialized);
          if (entry) entry.count += 1;
          else freq.set(serialized, { count: 1, sample: sub });
        }
      }
      return sub;
    };
    const visitRoot = (visitor: (sub: Record<string, unknown>) => Record<string, unknown>): Record<string, unknown> => {
      if (!preserveRootItems) return mapSchemaChildren(root, visitor) as Record<string, unknown>;
      const props = root.properties as Record<string, unknown>;
      const nextProps: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(props)) {
        nextProps[k] = k === "items" || !v || typeof v !== "object" || Array.isArray(v)
          ? v
          : visitor(v as Record<string, unknown>);
      }
      return { ...root, properties: nextProps };
    };
    visitRoot(countNode);
    for (const defVal of Object.values(defs)) {
      if (defVal && typeof defVal === "object" && !Array.isArray(defVal)) {
        mapSchemaChildren(defVal, countNode);
      }
    }
    // 选择不互相包含且按真实净省字节降序的一批重复子 Schema 抽入 $defs。
    const netSavings = (serialized: string, count: number): number =>
      (count - 1) * serialized.length - count * 20 - 5;
    const candidates = [...freq.entries()]
      .filter(([s, info]) => info.count >= 2 && netSavings(s, info.count) > 0)
      .sort((a, b) =>
        netSavings(b[0], b[1].count) - netSavings(a[0], a[1].count)
        || b[0].length - a[0].length
        || a[0].localeCompare(b[0]),
      );
    if (candidates.length === 0) break;

    const extracted = new Map<string, string>();
    const addedThisRound = new Set<string>();
    for (const [serialized, info] of candidates) {
      let overlapsPicked = false;
      for (const picked of extracted.keys()) {
        if (picked.includes(serialized) || serialized.includes(picked)) { overlapsPicked = true; break; }
      }
      if (overlapsPicked) continue;
      const name = `_s${syntheticSeq++}`;
      defs[name] = structuredClone(info.sample);
      extracted.set(serialized, name);
      addedThisRound.add(name);
    }
    if (extracted.size === 0) break;

    const replaceNode = (sub: Record<string, unknown>): Record<string, unknown> => {
      if (typeof sub.$ref === "string" || isMarkdownBranch(sub)) return sub;
      const hit = extracted.get(JSON.stringify(sub));
      if (hit) return { $ref: `#/$defs/${hit}` };
      return mapSchemaChildren(sub, replaceNode) as Record<string, unknown>;
    };
    const nextRoot = visitRoot(replaceNode);
    for (const key of Object.keys(root)) delete root[key];
    Object.assign(root, nextRoot);
    for (const [defName, defVal] of Object.entries(defs)) {
      if (addedThisRound.has(defName)) continue;
      if (defVal && typeof defVal === "object" && !Array.isArray(defVal)) {
        defs[defName] = mapSchemaChildren(defVal, replaceNode);
      }
    }
  }

  // 统计实际可达 $ref 频次，按频次降序重命名为单字符局部键 a..z / A..Z / 0..9（超 62 个回退 d62..），并剔除孤立未用 $defs。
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
  const SHORT_DEF_KEYS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const renameMap = new Map<string, string>();
  const ordered = [...refCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  ordered.forEach(([oldName], idx) =>
    renameMap.set(oldName, idx < SHORT_DEF_KEYS.length ? SHORT_DEF_KEYS[idx]! : `d${idx}`),
  );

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
