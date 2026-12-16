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
import { readRunContinuityDetail, type RunContinuityDetail } from "./director/run-continuity.js";
import { FLOW_MAX_SOURCE_VIDEO_MS, flowSourceVideoSeconds, hasFlowSourceVideo, videoImageSlots } from "./video-image-inputs.js";
import { projectMimeForExtension } from "../../shared/agent/project-files.js";
import { VIDEO_TOPIC_CHARTS } from "../../shared/agent/video-topics.js";
import { formatDimensionNote, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { readModelImage, resizeImageForModel } from "./image-projection.js";
import { Type, type TSchema } from "@earendil-works/pi-ai";
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { contractsSchema } from "../../shared/agent/generated/contracts-schema.js";
import { registerSubtitle, createSubtitle, reviewedNarration } from "./subtitle-service.js";
import { speechCues } from "./subtitle-track.js";
import type { ToolCreateSubtitles, SubtitleReceipt } from "../../shared/agent/generated/contracts.js";
import type {
  ArtifactRevision, ContentSource, DeliveryReceipt, MaterialBatch, MaterialImportResult, MaterialSearchResult, MediaContent, OperationRequest,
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
import { extractVideoFrames, probeAudioFile, probeRenderInputs, probeVideoFile, InvalidAudioFile } from "./media-probe.js";
import { quoteFlowOperations, type FlowBrowserClient } from "./flow-browser-media.js";
import { hasExplicitFlowEditInstruction } from "./flow-edit-intent.js";
import { isRenderWaitingForConfirmation } from "./render-wait-intent.js";
import { alignFlowOriginals, expandFlowVideo, flowOriginalPlan, matchFlowOriginals, type ExpandFlowVideoOptions } from "./flow-video-plan.js";
import { captureEdgeTtsConfig, captureNewsNowConfig, captureStockConfigs, FREE_SERVICE_LABELS, readFreeServiceSettings } from "./free-service-settings.js";
import { insertEvent } from "./event-log.js";
import { importMaterial, persistSearchBatch, readMaterialBatch } from "./material-store.js";
import {
  createWork, parseCreationState, recordReviewConfirmation, relatedWorkFeedback,
  requireWork, withStandaloneApproval, workInFlight, workProjection, writeWorkState,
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
import { operationsFor, specFor, toRun, runSegments, type RunRow } from "./production-store.js";
import { getMessageRow, getRequestRow, nextSeq, saveAssistantMessage, type RequestRow } from "./conversation-store.js";
import {
  armProposalContinuation,
  assertContinuationToolAllowed,
  isFlowRunAuthorizedByContinuation,
  recordContinuationDeliveryRun,
  type ActiveContinuationContext,
} from "./director/continuation.js";
import {
  assertPostBindDirectorGuards,
  assertPreExpandDirectorGuards,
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

// 隐私/本地/禁读约束：分全局禁止外发/本地限定与按媒体类型禁读（如“只看字幕、不要看画面”）。
const GLOBAL_MEDIA_RESTRICTED =
  /(?:不(?:要|想|许|能|愿|希望)|(?:请)?勿|别|拒绝|禁止)[^。！？!?\n，,；;]{0,12}(?:外发|上传|发送|发[给到]?|传[给到]?|交[给到]?|提供给|云端|模型|出站)|(?:仅|只(?:要|在|能)?|留?在|请?在)本地|本地(?:粗剪|处理|查看|看看|剪辑)|不出站|禁止(?:读|看|抽帧)/u;
const VIDEO_MEDIA_RESTRICTED =
  /(?:不(?:要|想|许|能)|(?:请)?勿|别)[^。！？!?\n，,；;]{0,6}(?:(?:看|读)(?!\s*(?:字幕|文案|脚本|文字|台词))|抽帧)|(?:只|仅)(?:查看|看一下|看看|读取|读出|核对|检查|看|读)[^。！？!?\n，,；;]{0,8}(?:字幕|文案|脚本|文字|台词)/u;
const SUBTITLE_MEDIA_RESTRICTED =
  /(?:不(?:要|想|许|能)|(?:请)?勿|别)[^。！？!?\n，,；;]{0,6}(?:看|读)[^。！？!?\n，,；;]{0,6}字幕|(?:只|仅)(?:查看|看一下|看看|读取|核对|检查|看|读)[^。！？!?\n，,；;]{0,8}(?:画面|帧)/u;

const NUM_SRC = String.raw`\d+(?:\.\d+)?`;
const SEC_UNIT_SRC = String.raw`(?:毫秒|秒钟?|ms(?![A-Za-z0-9_])|s(?![A-Za-z0-9_]))`;
const TIME_UNIT_SRC = String.raw`(?:毫秒|秒钟?|分钟?|ms(?![A-Za-z0-9_])|s(?![A-Za-z0-9_]))`;
const TIMECODE_SRC = String.raw`\d{1,2}\s*[:：]\s*[0-5]\d(?:\s*[:：]\s*[0-5]\d)?(?:\.\d+)?`;
const LIST_SEP_SRC = String.raw`\s*(?:[、,，/]|和|与|及)\s*`;
const TIME_LIST_SRC = String.raw`(?:第\s*(${NUM_SRC}(?:${LIST_SEP_SRC}第?\s*${NUM_SRC})*)|(${NUM_SRC}(?:${LIST_SEP_SRC}${NUM_SRC})*))`;
const MEDIA_NOUN_SRC = String.raw`(?:短?视频|样片|成片|原片|短片|片子|片段|镜头|素材|video(?![A-Za-z0-9_])|clip(?![A-Za-z0-9_]))`;

// 标准画幅比例先剥离：1 位右值（16:9/4:3/1:1 等）与电影小数比不可能与 MM:SS 混淆；
// 2 位右值（9:16 等无前导零）仅在比例/媒体语境或非时刻语境按画幅处理，时刻语境仍按时间码保守约束。
const UNAMBIGUOUS_ASPECT_RATIO =
  /(?<![\d:：])(?:(?:2\.35|2\.39|2\.40?|1\.85)\s*[:：]\s*1|16\s*[:：]\s*9|4\s*[:：]\s*3|3\s*[:：]\s*4|1\s*[:：]\s*1|21\s*[:：]\s*9|3\s*[:：]\s*2|2\s*[:：]\s*3|4\s*[:：]\s*5|5\s*[:：]\s*4|18\s*[:：]\s*9)(?!\s*[:：]|\d)/gu;
const TWO_DIGIT_ASPECT_RATIO =
  /(?<![\d:：])(?:9\s*[:：]\s*(?:16|18|21)|16\s*[:：]\s*10|10\s*[:：]\s*16)(?!\s*[:：]|\d)/gu;
const RATIO_BEFORE_CONTEXT = /(?:比例|画幅|宽高比|横屏|竖屏|宽屏|尺寸|格式|aspect|ratio)\s*(?:为|是|[:：])?\s*$/iu;
const RATIO_AFTER_CONTEXT = new RegExp(
  String.raw`^\s*(?:的\s*)?(?:(?:${NUM_SRC}\s*${TIME_UNIT_SRC}\s*(?:长|左右)?\s*(?:的\s*)?)?(?:(?:横屏|竖屏|方屏|高清|无声|原声|完整|整条|测试|参考|粗剪|混剪|合成|新|旧)\s*)*(?:比例|画幅|宽高比|横屏|竖屏|宽屏|${MEDIA_NOUN_SRC}))`,
  "iu",
);
const TIME_BEFORE_CONTEXT = /(?:第|在|从|到|至|查看|看一下|看看|读取|核对|检查|帮我看|抽(?:一下)?帧?|t\s*=|@)\s*$/iu;
const TIME_AFTER_CONTEXT = /^\s*(?:处|时|那?一?帧|的?\s*(?:画面|帧)|[-–—~～]|到|至)/u;

// 明确时长描述先剥离并保留媒体名词，避免“90秒视频”“15秒样片”“时长90秒”误当采样时刻。
const EXPLICIT_DURATION_LABEL = new RegExp(
  String.raw`(?:总?时长|总长|片长|全长|视频长度|长度)\s*(?:为|是|约|大约|大概|[:：])?\s*(?:${TIMECODE_SRC}|\d+\s*分(?:钟)?\s*${NUM_SRC}\s*秒钟?|${NUM_SRC}\s*${TIME_UNIT_SRC})(?!\s*(?:处|时|那?一?帧|的?\s*(?:画面|帧)))`,
  "giu",
);
const MEDIA_DURATION_PREFIX = new RegExp(
  String.raw`(?<!\d)(?:\d+\s*分(?:钟)?\s*${NUM_SRC}\s*秒钟?|${NUM_SRC}\s*(?:分钟?|秒钟?|s(?![A-Za-z0-9_])))\s*(?:长|左右)?\s*(?:的\s*)?(?:(?:横屏|竖屏|方屏|高清|无声|原声|完整|整条|测试|参考|粗剪|混剪|合成|新|旧)\s*)*(${MEDIA_NOUN_SRC})`,
  "giu",
);
const NON_DURATION_BEFORE = /(?:第|在|从|到|至|前|后|最后|开头|结尾|开始|结束|每隔?|[-–—~～])\s*$/u;

// 区间、相对窗口、模糊时刻、中文数字/序数时刻与非秒帧号：保守标记歧义，绝不放开全片抽帧。
const AMBIGUOUS_TIME_EXPR = new RegExp(
  [
    String.raw`(?<!\d)${NUM_SRC}\s*${TIME_UNIT_SRC}?\s*(?:[-–—~～]|到|至)\s*第?\s*${NUM_SRC}\s*${TIME_UNIT_SRC}`,
    String.raw`(?<!\d)\d{1,2}\s*[:：]\s*\d{1,2}(?:\s*[:：]\s*\d{1,2})?(?:\.\d+)?\s*(?:[-–—~～]|到|至)\s*\d{1,2}\s*[:：]\s*\d{1,2}(?:\s*[:：]\s*\d{1,2})?(?:\.\d+)?`,
    String.raw`(?:前|后|最后|开头|结尾|末尾|每隔?|大约|大概|约)\s*第?\s*(?:${NUM_SRC}\s*${TIME_UNIT_SRC}|${TIMECODE_SRC})`,
    String.raw`(?<!\d)(?:${NUM_SRC}\s*${TIME_UNIT_SRC}|${TIMECODE_SRC})\s*(?:左右|前后|附近|以后|之后|之前|以前|以内|以上)`,
    String.raw`(?:第\s*)?[零〇一二两三四五六七八九十百千半几]+\s*(?:毫秒|秒钟?|分钟?)`,
    String.raw`第\s*(?:${NUM_SRC}|[零〇一二两三四五六七八九十百千]+)\s*帧`,
  ].join("|"),
  "iu",
);
const TIMECODE_MATCH = /(?<![\d:：])(\d{1,2})[:：]([0-5]\d)(?:[:：]([0-5]\d))?(?:\.(\d{1,3}))?(?![\d:：])/gu;
const MIN_SEC_MATCH = new RegExp(String.raw`(?<!\d)第?\s*(\d+)\s*分(?:钟)?\s*(${NUM_SRC})\s*秒钟?`, "gu");
const MIN_LIST_MATCH = new RegExp(String.raw`(?<!\d)${TIME_LIST_SRC}\s*分钟`, "gu");
const SEC_LIST_MATCH = new RegExp(String.raw`(?<!\d)${TIME_LIST_SRC}\s*(${SEC_UNIT_SRC})`, "giu");
const TRAILING_BARE_TIME_LIST = new RegExp(String.raw`__TIME__${LIST_SEP_SRC}第?\s*\d`, "u");
const INDEX_LABEL_BEFORE = /(?:镜头|分镜|片段|版本|场|景|幕|v)\s*$/iu;

export interface MediaReadGateAssessment {
  restricted: boolean;
  requested: boolean;
  allowedTimesMs: number[];
  ambiguousTime: boolean;
}

/** 评估本轮用户消息对视频帧/字幕读取的授权与精确采样时刻约束；时长与画幅比例不视作采样时刻，区间或歧义表达保守拒绝。 */
export function assessMediaReadGate(text: string, format: "video" | "subtitles"): MediaReadGateAssessment {
  const restricted = GLOBAL_MEDIA_RESTRICTED.test(text)
    || (format === "video" ? VIDEO_MEDIA_RESTRICTED.test(text) : SUBTITLE_MEDIA_RESTRICTED.test(text));
  let cleaned = text
    .replace(UNAMBIGUOUS_ASPECT_RATIO, " ")
    .replace(TWO_DIGIT_ASPECT_RATIO, (match, offset: number, full: string) => {
      const before = full.slice(Math.max(0, offset - 16), offset);
      const after = full.slice(offset + match.length, offset + match.length + 16);
      if (TIME_AFTER_CONTEXT.test(after)) return match;
      if (RATIO_BEFORE_CONTEXT.test(before) || RATIO_AFTER_CONTEXT.test(after)) return " ";
      if (TIME_BEFORE_CONTEXT.test(before)) return match;
      return " ";
    })
    .replace(EXPLICIT_DURATION_LABEL, " ")
    .replace(MEDIA_DURATION_PREFIX, (match, mediaNoun: string, offset: number, full: string) => {
      const before = full.slice(Math.max(0, offset - 12), offset);
      if (NON_DURATION_BEFORE.test(before)) return match;
      return ` ${mediaNoun}`;
    });

  const ambiguousRange = AMBIGUOUS_TIME_EXPR.test(cleaned);
  const times = new Set<number>();
  const addList = (list: string, scaleMs: number): void => {
    for (const part of list.matchAll(/\d+(?:\.\d+)?/gu)) {
      times.add(Math.round(Number(part[0]) * scaleMs));
    }
  };
  if (!ambiguousRange) {
    cleaned = cleaned.replace(TIMECODE_MATCH, (_m, a: string, b: string, c?: string, frac?: string) => {
      const sec = c !== undefined ? Number(a) * 3600 + Number(b) * 60 + Number(c) : Number(a) * 60 + Number(b);
      times.add(sec * 1000 + (frac ? Math.round(Number(`0.${frac}`) * 1000) : 0));
      return " __TIME__ ";
    });
  }
  const hasStrayColon = /\d\s*[:：]\s*\d/u.test(cleaned);
  let ambiguousList = false;
  if (!ambiguousRange && !hasStrayColon) {
    cleaned = cleaned
      .replace(MIN_SEC_MATCH, (_m, m: string, s: string) => {
        times.add(Math.round((Number(m) * 60 + Number(s)) * 1000));
        return " __TIME__ ";
      })
      .replace(MIN_LIST_MATCH, (match, ordList?: string, bareList?: string, offset?: number, full?: string) => {
        if (!ordList && bareList && offset !== undefined && full && INDEX_LABEL_BEFORE.test(full.slice(Math.max(0, offset - 8), offset))) {
          ambiguousList = true;
          return match;
        }
        addList((ordList ?? bareList)!, 60_000);
        return " __TIME__ ";
      })
      .replace(SEC_LIST_MATCH, (match, ordList: string | undefined, bareList: string | undefined, unit: string, offset: number, full: string) => {
        const scale = /^(?:ms|毫秒)$/iu.test(unit) ? 1 : 1000;
        if (!ordList && bareList && INDEX_LABEL_BEFORE.test(full.slice(Math.max(0, offset - 8), offset))) {
          ambiguousList = true;
          return match;
        }
        addList((ordList ?? bareList)!, scale);
        return " __TIME__ ";
      });
  }

  const hasTrailingBareList = TRAILING_BARE_TIME_LIST.test(cleaned);
  const ambiguousTime = ambiguousRange || hasStrayColon || hasTrailingBareList || ambiguousList;
  const explicitTimeClause = times.size > 0
    ? cleaned.match(/(?:查看|看一下|看看|读取|核对|检查|帮我看)[^。！？!?\n，,；;]{0,10}__TIME__[^。！？!?\n，,；;]*/u)?.[0]
    : undefined;
  const explicitTimeRequestsVideo = Boolean(
    explicitTimeClause && (
      /(?:画面|帧|短?视频|镜头|片段|样片|成片|原片)/u.test(explicitTimeClause)
      || !/(?:字幕|文案|脚本|台词|配音|音频|旁白|文字)/u.test(explicitTimeClause)
    ),
  );
  const requested = format === "subtitles"
    ? /(?:查看|读取|读出|看一下|看下|看看|核对|检查|读一下|帮我看|(?:只|仅)(?:看|读))[^。！？!?\n，,；;]{0,12}字幕/u.test(cleaned)
    : /^(?:请查看|读这个素材)[。！]?$/u.test(text.trim())
      || /抽(?:一下|几)?帧/u.test(text)
      || /(?:查看|看一下|看看|读取|核对|检查|帮我看)[^。！？!?\n，,；;]{0,18}(?:画面|帧|短?视频|镜头|片段|样片|成片|原片)(?!\s*的?\s*(?:字幕|文案|脚本|台词|配音|音频|旁白|文字))/u.test(cleaned)
      || explicitTimeRequestsVideo;

  return { restricted, requested, allowedTimesMs: [...times], ambiguousTime };
}

export class BusinessTools implements PiBusinessTools {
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
  ) {}

  async readArtifact(context: RequestContext, input: ToolReadArtifact): Promise<ArtifactRevision> {
    const load = this.db.transaction((): ArtifactRevision => {
      const activeContinuation = assertContinuationToolAllowed(this.db, context.requestId, "read_artifact", {
        artifactId: input.artifactId,
        revisionId: input.revisionId,
      });
      const artifact = this.db.prepare("SELECT id FROM artifacts WHERE id = ? AND conversation_id = ? AND owner_id = ?")
        .get(input.artifactId, context.conversationId, context.actorId);
      const revision = artifact ? getRevisionRow(this.db, input.artifactId, input.revisionId) : undefined;
      if (!artifact || !revision) throw new AgentError("NOT_FOUND", "没有找到这个产物修订。");
      const value = rowToArtifactRevision(revision);
      const { content } = value;
      if (activeContinuation && (content.format === "project" || content.format === "file")) {
        throw new AgentToolError("AUTHORIZATION_REQUIRED", "自动接续阶段禁止读取代码工程或作品库文件。");
      }
      if (content.format === "subtitles" || (content.format === "media" && content.mimeType.startsWith("video/"))) {
        const message = getMessageRow(this.db, context.actorId, context.actionSourceMessageId);
        const text = message?.text ?? "";
        const gate = assessMediaReadGate(text, content.format === "subtitles" ? "subtitles" : "video");
        const selected = message?.library_selections_json && /改编|只读/u.test(text)
          && (JSON.parse(message.references_json) as { artifacts: {artifactId:string;revisionId:string}[] }).artifacts.some(ref =>
            ref.artifactId === input.artifactId && ref.revisionId === input.revisionId);
        if (message?.conversation_id !== context.conversationId || message.role !== "user" || gate.restricted || (!gate.requested && !selected)) {
          throw new AgentError("INVALID_INPUT", "本轮未明确要求读取该视频画面或字幕，请留在本地剪辑。按目标精选需在建议卡确认范围。");
        }
        if (gate.ambiguousTime || (gate.allowedTimesMs.length > 0 && (content.format === "subtitles" || !input.frameTimesMs?.length ||
            input.frameTimesMs.some(time => !gate.allowedTimesMs.includes(time))))) {
          throw new AgentError("INVALID_INPUT", "请求超出本轮明确指定的画面时间，请按秒指定单帧。");
        }
      }
      return value;
    });
    return load();
  }

  isEditPlanRevision(revisionId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM edit_decisions WHERE revision_id=? LIMIT 1").get(revisionId));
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

  async captureVideoFrame(context: RequestContext, input: CaptureVideoFrameInput, signal?: AbortSignal): Promise<CaptureVideoFrameResult> {
    this.requireRunningRequest(context);
    assertContinuationToolAllowed(this.db, context.requestId, "capture_video_frame");
    if (!this.blobs) throw new AgentToolError("CAPABILITY_UNAVAILABLE", "本地媒体存储未装配，无法截取视频静态帧。");
    return captureVideoFrameSnapshot(this.db, this.blobs, this.clock, context, input, signal);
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
      this.requireRunningRequest(context);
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
      this.requireRunningRequest(context);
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

  async importMaterial(context: RequestContext, input: ToolImportMaterial, signal?: AbortSignal): Promise<MaterialImportResult> {
    const request = this.requireRunningRequest(context);
    assertContinuationToolAllowed(this.db, context.requestId, "import_material", { workId: input.workId ?? null });
    if (request.delivery_closed) throw new AgentToolError("DELIVERY_CLOSED", "本请求已完成正式交付，不能继续采用素材。");
    if (input.workId) requireWork(this.db, context.actorId, context.conversationId, input.workId);
    if (!this.materials || !this.blobs) throw new AgentToolError("CAPABILITY_UNAVAILABLE", "素材下载通道未装配。");
    return importMaterial(this.db, this.clock, this.blobs, this.materials.workRoot, this.stockClient(), {
      ownerId: context.actorId, conversationId: context.conversationId, requestId: context.requestId,
    }, { executionEpoch: context.executionEpoch }, input.candidateId, signal, input.usage);
  }

  async deliverArtifacts(context: RequestContext, input: ToolDelivery): Promise<DeliveryReceipt> {
    this.requireRequest(context);
    assertContinuationToolAllowed(this.db, context.requestId, "deliver_artifacts");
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
      this.requireRunningRequest(context);
      assertContinuationToolAllowed(this.db, context.requestId, "deliver_artifacts");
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

  async prepareProduction(context: RequestContext, input: ToolPrepareProposal): Promise<Proposal> {
    const request = this.requireRequest(context);
    assertContinuationToolAllowed(this.db, context.requestId, "prepare_production", { workId: input.spec.workId ?? null });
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
    const flowQuotes = await quoteFlowOperations(this.db, scope, intent, this.flowClient, this.clock, probes);

    const apply = this.db.transaction((): Proposal => {
      const request = this.requireRunningRequest(context);
      if (request.delivery_closed) {
        // A-18：交付关闭本请求的一切变更出口，提案也不例外。
        throw new AgentError("DELIVERY_CLOSED", "本请求已完成正式交付，不能在同一请求里再准备提案。");
      }
      const now = this.clock();
      const { proposal } = applyPrepareProposal(this.db, now, {
        ownerId: context.actorId, conversationId: context.conversationId,
      }, intent, catalog, { requestId: context.requestId, messageId: context.actionSourceMessageId }, probes, input.replacesProposal, request.skill_id, flowQuotes);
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
    assertContinuationToolAllowed(this.db, context.requestId, "publish_project", { workId: input.workId });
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
      this.requireFlowEditAuthorization(request, input.sources.map(source => source.revisionId));
      return summary(this.edits.suggest(scope, context.requestId, input));
    }
    if (input.action === "revise") return summary(await this.edits.command(scope, input.jobId, { action: "revise", commandId: newAgentId("cmd"),
      expectedRevision: input.expectedRevision, order: input.order, locked: input.locked }));
    const intent = input.action === "direct" ? directEdit(this.db, scope, input, project => {
      const originals = this.requireFlowEditAuthorization(request, input.clips.map(clip => clip.source.revisionId));
      const batch = originals.length === 1 ? originals[0] : undefined;
      return !!batch && !!matchFlowOriginals(project, activeContinuation ? "按原目标" : request.text, batch.plan, operationsFor(this.db, batch.run.id));
    }) : input.action === "patch" ? (() => {
      // patch 替换画面或独立源视频若引用 Flow 原片，同样先受 Flow 原片权限校验，不能借旧委托改原片。
      const flowCheckRevisions = [
        ...(input.sourceVideo ? [input.sourceVideo.revisionId] : []),
        ...(input.pictureReplacements ?? []).map(item => item.source.revisionId),
      ];
      if (flowCheckRevisions.length > 0) {
        this.requireFlowEditAuthorization(request, flowCheckRevisions);
      }
      return patchEdit(this.db, this.blobs!, scope, input);
    })() : recutEdit(this.db, this.blobs, scope, input);
    const parent = input.action === "recut" || (input.action === "patch" && input.runId) ? input.runId : undefined;
    const receipt = await this.renderProject(context, intent, parent);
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

  private hasRenderWaitInstruction(request: RequestRow, context: RequestContext): boolean {
    if (isRenderWaitingForConfirmation(request.text)) return true;
    // 无 steer 变更来源时不额外查库；仅在 Pi 实际消费后续同会话用户消息时，检查截至当前已消费来源的全部本轮有效用户消息。
    if (!context.actionSourceMessageId || context.actionSourceMessageId === request.message_id) return false;
    const source = getMessageRow(this.db, context.actorId, context.actionSourceMessageId);
    if (!source || source.conversation_id !== context.conversationId || source.request_id !== request.id || source.role !== "user") {
      return false;
    }
    if (isRenderWaitingForConfirmation(source.text)) return true;
    const priorSteers = this.db.prepare(
      `SELECT text FROM messages
       WHERE request_id = ? AND owner_id = ? AND conversation_id = ? AND role = 'user'
         AND id <> ? AND id <> ? AND created_seq <= ?
       ORDER BY created_seq ASC`,
    ).all(request.id, context.actorId, context.conversationId, request.message_id, source.id, source.created_seq) as { text: string }[];
    return priorSteers.some(row => isRenderWaitingForConfirmation(row.text));
  }

  // 建议分析和渲染都按实际输入追溯生成请求，重开会话后仍只认本轮用户原文。
  private requireFlowEditAuthorization(request: RequestRow, revisionIds: string[], blobIds: string[] = []) {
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
    if (originals.length > 0 && isFlowRunAuthorizedByContinuation(this.db, request, originals.map(item => item.run))) {
      return originals;
    }
    const sameTurn = originals.some(({ plan }) => plan.requestId === request.id);
    if (sameTurn) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "请先交付本次生成的 Flow 原片，等用户另发消息明确要求剪辑或合并。");
    }
    if (originals.length > 0 && !hasExplicitFlowEditInstruction(request.text)) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "当前已有 Flow 原片，但本轮尚未获得剪辑或合并授权；请等用户另发消息明确说明剪辑、合并或局部修改要求后再执行。");
    }
    return originals;
  }

  async renderProject(context: RequestContext, input: ToolRenderProject, parent?: string): Promise<LocalCreationReceipt> {
    const request = this.requireRunningRequest(context);
    if (request.delivery_closed) throw new AgentToolError("DELIVERY_CLOSED", "本请求已完成正式交付，不能再受理本地渲染。");
    if (!this.production || !this.blobs) throw new AgentToolError("CAPABILITY_UNAVAILABLE", "免费本地渲染通道未装配。");
    const opRefs = input.operations.flatMap(op => op.inputs);
    const opRevisionIds = opRefs.flatMap(ref => ref.kind === "artifact_revision" ? [ref.revisionId] : []);
    const opBlobIds = opRefs.flatMap(ref => ref.kind === "blob" ? [ref.blobId] : []);
    const allRefs = [...input.inputSources, ...opRefs];
    const subtitleRevisionIds = input.operations.flatMap(op => {
      const subtitles = op.parameters.assembly === "mixed_concat" ? op.parameters.subtitles : undefined;
      if (!subtitles) return [];
      return [subtitles.track.revisionId, ...(subtitles.otherTracks?.map(track => track.revisionId) ?? [])];
    });
    const musicCandidateIds = input.operations.flatMap(op => {
      const candidateId = op.parameters.assembly === "mixed_concat" ? op.parameters.music?.candidateId : undefined;
      return candidateId ? [candidateId] : [];
    });
    const continuationCheck = {
      workId: input.workId,
      isLocalRenderAdmission: true,
      renderPurpose: input.purpose,
      hasReviewInputs: input.reviewInputs.length > 0,
      hasCodeProject: input.operations.some(op => op.parameters.assembly === "code_project"),
      overwritesExistingDraft: input.operations.some(op => op.target.item.mode === "existing" || op.baseRevisionId !== undefined),
      hasParentRun: parent !== undefined,
      inputRevisionIds: [...new Set([
        ...allRefs.flatMap(ref => ref.kind === "artifact_revision" ? [ref.revisionId] : []),
        ...subtitleRevisionIds,
      ])],
      inputBlobIds: [...new Set(allRefs.flatMap(ref => ref.kind === "blob" ? [ref.blobId] : []))],
      musicCandidateIds,
    } as const;
    const activeContinuation = assertContinuationToolAllowed(this.db, context.requestId, "render_project", continuationCheck);
    const originals = this.requireFlowEditAuthorization(request, opRevisionIds, opBlobIds);
    if (!activeContinuation && this.hasRenderWaitInstruction(request, context)) {
      throw new AgentToolError(
        "AUTHORIZATION_REQUIRED",
        "本轮用户明确要求先确认方案或暂不出片，不能立即渲染或生成剪辑草稿。请按用户原参数直接在对话中先报切点、保留区间与音画设定，等待用户确认后再渲染；不要擅自改走 suggest 挑选（仅需代为取舍选段时才用 suggest）。",
      );
    }
    const probes = await probeRenderInputs(this.db, this.blobs, { ownerId: context.actorId, conversationId: context.conversationId }, input);
    const current = this.requireRunningRequest(context);
    if (current.delivery_closed) throw new AgentToolError("DELIVERY_CLOSED", "本请求已完成正式交付，不能再受理本地渲染。");
    if (activeContinuation) {
      assertContinuationToolAllowed(this.db, context.requestId, "render_project", continuationCheck);
    }
    const batch = originals.length === 1 && !parent ? originals[0] : undefined;
    const alignText = activeContinuation ? "按原目标" : request.text;
    const project = batch ? alignFlowOriginals(input, alignText, batch.plan, operationsFor(this.db, batch.run.id), probes) : input;
    const receipt = this.production.admitLocalRender(context.actorId, context.conversationId,
      { requestId: context.requestId, messageId: context.actionSourceMessageId }, project, probes, parent);
    if (activeContinuation) {
      recordContinuationDeliveryRun(this.db, this.clock(), activeContinuation.id, receipt.run.id);
    }
    return receipt;
  }

  // 免费配音（dub_free）：edge-tts 维护版客户端产 mp3 与词级边界；时长按真实解码结果落库，
  // 边界放在修订内部（RevisionRef 对齐天然成立，read_artifact 读修订即可见）。失败原样透传真实原因，
  // 不暗换付费 speech 型号、不换语音重试。
  async dubFree(context: RequestContext, input: ToolDubFree, signal?: AbortSignal): Promise<DubFreeResult> {
    const request = this.requireRunningRequest(context);
    assertContinuationToolAllowed(this.db, context.requestId, "dub_free", { workId: input.workId ?? null });
    if (request.delivery_closed) throw new AgentToolError("DELIVERY_CLOSED", "本请求已完成正式交付，不能再生成免费配音。");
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
        // 网络往返与解码之后：落库前复核请求仍在运行、交付未关闭。
        const current = this.requireRunningRequest(context);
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
          format:"subtitles",source,alignment:"tts_word",stylePreset:"clean_bottom",cues:speechCues({words:boundaries,starts:[],ends:[]},durationMs,reviewedNarration(this.db,work,input.text)),
        },context.requestId).artifact : undefined;
        return { ...source,durationMs,granularity,boundaryCount:boundaries.length,voice,rate,...(subtitle?{subtitle}:{}) };
      });
    });
  }

  async createSubtitles(context: RequestContext, input: ToolCreateSubtitles, signal?: AbortSignal): Promise<SubtitleReceipt> {
    const check = () => { if (this.requireRunningRequest(context).delivery_closed) throw new AgentError("DELIVERY_CLOSED", "这次请求已完成交付。"); };
    check();
    assertContinuationToolAllowed(this.db, context.requestId, "create_subtitles", { workId: input.workId });
    if (!this.blobs) throw new AgentError("CAPABILITY_UNAVAILABLE", "字幕素材存储未装配。");
    const work = requireWork(this.db, context.actorId, context.conversationId, input.workId);
    const subtitleReference = resolveTrustedSubtitleReference(this.db, context);
    const subtitleRequest = { id: context.requestId, check, ...(subtitleReference ? { subtitleReference } : {}) };
    return createSubtitle(this.db, this.blobs, this.clock, context.actorId, work.id, {
      commandId: digestOf([context.requestId, context.toolCallId]), expectedRevision: work.revision,
      source: input.source, stylePreset: input.stylePreset ?? "clean_bottom",
    }, subtitleRequest, signal);
  }

  async updateWorkMemory(context: RequestContext, input: DirectorWorkMemoryPatch) {
    const write = this.db.transaction(() => {
      const request = this.requireRunningRequest(context);
      if (request.delivery_closed) throw new AgentToolError("DELIVERY_CLOSED", "本请求已完成交付，不能再修改作品记忆。");
      assertContinuationToolAllowed(this.db, context.requestId, "update_work_memory", { workId: input.workId });
      return upsertWorkDirectorMemory(
        this.db,
        this.clock(),
        { ownerId: context.actorId, conversationId: context.conversationId },
        input,
        context.actionSourceMessageId,
      );
    });
    return write();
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

// read_artifact 的媒体呈现：图片返回真实图像块；仅本轮用户明确要求查看时读取视频帧或字幕，粗剪请直接用 edit_video。视频按 frameTimesMs 抽帧并带时间标注，
// 未给时间点时退回头/中/尾三个代表帧并写明已看范围；音频返回 null 由调用方回退事实文本——
// 没有独立听音能力，不假装听过。
async function presentMedia(
  blobs: import("./production-blobs.js").ProductionBlobs,
  ownerId: string,
  content: MediaContent,
  frameTimesMs: readonly number[] | undefined,
  signal?: AbortSignal,
): Promise<ToolContentBlock[] | null> {
  const blob = blobs.get(ownerId, content.blobId);
  const file = blobs.filePath(blob.digest);
  if (content.mimeType.startsWith("image/")) {
    const { bytes, mimeType } = await readModelImage(file, content.mimeType, blob.size_bytes, signal);
    return resizedImageBlocks(bytes, mimeType);
  }
  if (content.mimeType === "video/mp4" || content.mimeType === "video/webm" || content.mimeType === "video/quicktime") {
    const explicit = frameTimesMs?.length ? frameTimesMs : undefined;
    const duration = content.durationMs;
    const facts = await probeVideoFile(file, undefined, signal);
    // 先从视频轨时长恢复帧数，再向下取整末帧位置；逐帧间隔先取整会让 30fps 尾点越过末帧。
    const lastFrameMs = facts.frameRate
      ? Math.max(0, Math.floor((Math.round(facts.videoDurationMs * facts.frameRate / 1000) - 1) * 1000 / facts.frameRate))
      : null;
    const times = (explicit ?? [Math.round(facts.videoDurationMs * 0.1), Math.round(facts.videoDurationMs * 0.5),
      lastFrameMs ?? Math.round(facts.videoDurationMs * 0.9)])
      // 末帧展示期间仍应看到末帧；超出画面时长的请求不截断，继续按实际抽帧失败返回。
      .map(time => lastFrameMs !== null && time < facts.videoDurationMs ? Math.min(time, lastFrameMs) : time);
    const frames = await extractVideoFrames(file, times, signal);
    const blocks: ToolContentBlock[] = explicit ? [] : [{
      type: "text", text: `已看范围：头/中/尾 3 个代表帧（总时长 ${duration}ms）；要核对具体画面时用 frameTimesMs 指定毫秒时间点。`,
    }];
    for (const [index, frame] of frames.entries()) {
      blocks.push({ type: "text", text: `t=${times[index]}ms${explicit ? "" : "（代表帧）"}` });
      blocks.push(...await resizedImageBlocks(frame, "image/png", facts));
    }
    return blocks;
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

  // 同一批工具共享字段说明去重集：相同字段说明在首次出现的工具内完整保留，后续工具不重复抄写同一说明；
  // 各工具已有 ToolDefinition.description，注册参数 Schema 时不再重复抄写顶层根对象 description。
  const sharedDescriptions = new Set<string>();
  const schemaOf = (defName: string) => inlineSchema(defName, sharedDescriptions, { stripRootDescription: true });

  const readArtifact: ToolDefinition = {
    name: "read_artifact",
    label: "读取产物修订",
    description: "读取当前会话产物指定修订。文本/工程直读；图片返原图；视频按 frameTimesMs（最多8点）抽帧，未给则返头/中/尾3帧并标已看范围；音频仅返时长/采样率不冒称听过；作品库文件文本直读、二进制仅给事实。改前先读绑定基准。",
    parameters: schemaOf("ToolReadArtifact"),
    async execute(toolCallId, args, signal) {
      const context = requireContext(holder, toolCallId);
      const input = args as ToolReadArtifact;
      const revision = await tools.readArtifact(context, input);
      const content = revision.content;
      const isContinuation = Boolean(holder.current?.continuation);
      // 接续回合只允许读取允许清单内素材的结构化元数据/时长，绝不向模型外发图片像素、视频帧或作品库文件字节。
      const mediaPresentation = !isContinuation && media && content.format === "media" ? await presentMedia(media.blobs, context.actorId, content, input.frameTimesMs, signal) : null;
      if (mediaPresentation) return { content: mediaPresentation, details: { privateEditMedia: content.format === "media" && content.mimeType.startsWith("video/"), artifactId: revision.artifactId, revisionId: revision.revisionId } };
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
    description: "交付本轮草稿或修订到工作台（items 1-8 项；草稿不等于确认，完成后停下等用户）。revise 须先 read_artifact 并匹配 artifactId/baseRevisionId。视频事项用 reviewGroups 指明归属（已有传准确 id，新建用 create 带 key/title/label/role/required）；按需附 inputSources/reviewInputs；本地产出用 local_output；多段文稿用 sections；采用原文用 confirm_review 勿交副本。",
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
    description: "用户明确委托付费制作或新配音后创建待确认提案（含报价与有效期）。纯本地合成/混音/code_project 走 render_project。"
      + "模型取自 frame-current-state.mediaModels；点名通道传精确 binding 与 modelSource=\"user_named\"，未启用如实说明不暗换。render 为本地合成（model:null）。"
      + 'Flow 视频禁与 render 同批：支持纯文、1–3 张参考图、首帧/首尾帧（不与参考图混用）或单条 <=15.1s 源视频 edit/extend（sourceVideoSlot=0 + videoMode，不与图混用）。默认 outputCount=1；仅用户明确要求“单镜生成 2/3/4 个版本”时填 outputCount=2..4 拆为独立 x1 候选（不与长分镜混用）。最终为视频须带 workId 与 outputTarget；正式整片须带已认可 reviewInputs。详见 flow-video、video-generation 与 multi-source-director 技能。',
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
    description: "将工作区工程文件与 entrypoint 封存为 project 修订（files 1-512 相对路径，entrypoint/locks/timeline 须在清单内，不引用 /skills 路径；sourceRevisions 记实际修订）。仅封存不渲染/不认可；改版传 artifactId + baseRevisionId。",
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
    description: "剪辑现有素材（Flow 原片须另发明确剪辑/合并/后期修改指令，或处于明确完整成片委托的 activeContinuation 内执行 direct；用户要求先确认/暂不出片时禁调 direct/patch/recut）。先 read_run/read_proposal 核准修订与时长。"
      + "direct：按 clips 区间新建剪辑草稿，保留原片。"
      + "patch：已有混剪成片传 runId + baseRevisionId（按 1 基 shotIndex/segmentId/startMs+endMs 换画保原声，可调 music/音量/audioMix/subtitles/dataCards 或 restore）；独立上传 MP4（无工程底稿）传 workId + sourceVideo，仅按 startMs+endMs 换画保原声并保留原文件，绝不宣称找回底稿。"
      + "recut：在成片时间轴 keep 内裁切。suggest：需取舍时先给建议等确认。read/revise 维护选段版本。",
    parameters: schemaOf("ToolEditVideo"),
    async execute(toolCallId, args) {
      const result = await tools.editVideo(requireContext(holder, toolCallId), args as ToolEditVideo);
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
    },
  };
  const renderProject: ToolDefinition = {
    name: "render_project",
    label: "受理本地渲染",
    description: "将已有素材或冻结工程交给本地 worker 免费执行并立即返回 run（不建提案/不扣生成费）。支持 code_project、ordered_concat、narrated_concat、timed_narrated_concat、mixed_concat（后四种可省宽高按主画幅自动选 720p/1080p）。"
      + 'Flow 原片须另获明确剪辑/合并指令（或受控 activeContinuation）；用户本轮要求先确认/暂不出片时禁调本工具；普通合并用 purpose="draft" 新建剪辑组和草稿，勿覆盖原片。mixed_concat 需 segments+segmentIds，可配逐段 originalGain、已有 music（仅已采用候选带 candidateId，musicSource 由服务端解析）和完整 narration，不暗循环/不裁旁白。code_project 传 publish_project 修订且 outputPath 不与输入冲突；purpose="production" 仍受组审阅认可约束。',
    parameters: schemaOf("ToolRenderProject"),
    async execute(toolCallId, args) {
      const context = requireContext(holder, toolCallId);
      const receipt = await tools.renderProject(context, args as ToolRenderProject);
      return {
        content: [{ type: "text" as const, text: `本地渲染已受理：${JSON.stringify({ runId: receipt.run.id, state: receipt.run.state, reviewTargets: receipt.reviewTargets })}` }],
        details: { runId: receipt.run.id },
      };
    },
  };

  const readProposal: ToolDefinition = {
    name: "read_proposal",
    label: "读取制作提案",
    description: "读取当前会话指定提案的完整范围（操作、输入修订绑定、顺序、报价与有效期）。回答制作状态或费用前先用它核对事实。",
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

  const readRun: ToolDefinition = {
    name: "read_run",
    label: "读取制作运行",
    description: "读取当前会话指定制作运行的完整事实：状态、失败原因（issue）、输入/输出修订、分段与费用（finance），以及每项输出的实测分辨率/时长、可局部修改时间线（镜号/segmentId/时码/原素材/配音/音乐/字幕/字卡）与核验边界。汇报或接续修改前先读它。",
    parameters: schemaOf("ToolReadRun"),
    async execute(toolCallId, args) {
      const context = requireContext(holder, toolCallId);
      const run = await tools.readRun(context, args as ToolReadRun);
      const continuity = tools instanceof BusinessTools ? tools.readRunContinuity(context, run.id) : undefined;
      return {
        content: [{ type: "text" as const, text: JSON.stringify(continuity ? { ...run, continuity } : run) }],
        details: { runId: run.id },
      };
    },
  };

  const listProduction: ToolDefinition = {
    name: "list_production",
    label: "列出制作索引",
    description: "分页列出当前会话的制作对象（kind=proposals 或 runs，默认每页 10 条）。用 nextCursor 翻页发现更早对象，再用 read_proposal / read_run 读取详情。",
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
    description: "只读检索当前账号作品库「素材」媒体元数据（支持关键词、类型、来源与日期筛选，含未定稿或未采用的生成原片与上传素材）。只返回纯文本元数据，不含画面或文件字节，不授予外发权限也不自动加入本对话；确认复用后引导用户从「作品库 → 素材」选入发送。",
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

  const searchMaterials: ToolDefinition = {
    name: "search_materials",
    label: "搜索免费素材",
    description: "搜索已启用来源的图片/视频/音乐（kind=image|video|audio，limit 1-10）。省略 provider 时图/视默认 Pexels、音乐默认首个已启用曲源；指定来源不暗换。候选按批次存库，跨轮用 read_material_batch 读原批次；为正式视频找素材带 workId。不冒称已听过音频。",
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
    description: "按 batchId 读回当前会话某次搜索的完整候选（原查询、时间与原始顺序，空结果也可读）。用户说“第二个”时要先读原批次再选，不要取最近一次搜索的第二个。",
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
    description: "用户明确要做一条视频时建立创作事项（标题由内容概括）；同时采用已有独立脚本或原文时传 adoptContent 一步建事项并记认可。普通聊天、热点或单独写脚本不调用。",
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
    description: "读取视频创作的审阅组、当前稿/已认可对象（confirmationId 与 action）、关联运行与意见。默认只读；切换本回合原生工具服务的作品时传 activate: true。",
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
      return { content: [{ type: "text" as const, text: JSON.stringify(work) }], details: { workId: work.id, groups: work.reviewGroups.length, feedback: work.relatedFeedback.length } };
    },
  };

  const confirmReview: ToolDefinition = {
    name: "confirm_review",
    label: "记录审阅认可",
    description: "记录用户本轮明确表达的认可：普通组用 workId/groupId/items/action（approve 暂停、approve_and_continue 认可并继续、finalize_video 定稿）；独立脚本用 standalone_artifact；预览直定稿用 adopt_preview。结构化按钮仅执行原目标动作；不受理制作、不替用户假设。",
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
    description: "将用户本轮对某稿件/成片/片段（read_run 的 runId+segmentId）的具体修改意见关联到准确修订（内容为聊天原文时传 workId 且 artifactId/baseRevisionId 传 null），不改原稿，仅作下一版依据。",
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
    description: `找短视频选题时读已配置的 NewsNow 榜单：${Object.entries(VIDEO_TOPIC_CHARTS).map(([id, label]) => label + "=" + id).join("、")}。用户指定平台时传相应 sourceIds；省略时读全部已配置来源。保留榜单时间、标题与原链接。找热门配乐才用 musicChart：douyin-music 给曲名搜索页，tiktok-sounds 给 Kabo 公开前五与原声页；两榜分别读取，均不授予音频使用许可。limit 1–20。`,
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

  const importMaterial: ToolDefinition = {
    name: "import_material",
    label: "采用候选素材",
    description: "采用本会话原批次的准确 candidateId 并登记真实来源（重复采用复用原文件；为视频采用带 workId，不代表认可或授权）。FreeToUse 仅限个人 UGC（usage=personal_social_ugc），商业/未知用途先问清；下载失败如实报告。",
    parameters: schemaOf("ToolImportMaterial"),
    async execute(toolCallId, args, signal) {
      const context = requireContext(holder, toolCallId);
      const result = await tools.importMaterial(context, args as ToolImportMaterial, signal);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
        details: { blobId: result.blobId, provenance: result.provenance },
      };
    },
  };

  const createSubtitles: ToolDefinition = {
    name: "create_subtitles",
    label: "生成字幕",
    description: "从本作品的配音或原声视频生成带时间码的字幕稿，交给用户校对与认可（系统会自动读取本轮原用户消息明确指定的单句字幕原文，勿传自由文本）。生成后请引导用户按工作台真实按钮操作：可点「校对字幕」修改保存，再点「认可 vN」，认可后点「继续下一步」继续合成；界面不存在「确认并继续」按钮。",
    parameters: schemaOf("ToolCreateSubtitles"),
    async execute(toolCallId, args, signal) {
      const result = await tools.createSubtitles(requireContext(holder, toolCallId), args as ToolCreateSubtitles, signal);
      const nextStep = `请引导用户在工作台按需点「校对字幕」修改并保存，再点「认可 v${result.revisionNumber}」（校对保存后按新版本号点「认可 vN」），认可后点「继续下一步」继续合成；勿编造「确认并继续」按钮。`;
      return { content: [{ type: "text", text: JSON.stringify({ ...result, nextStep }) }], details: result };
    },
  };
  const dubFree: ToolDefinition = {
    name: "dub_free",
    label: "免费配音",
    description: "仅无统一确认池的离线环境直调 Edge 免费配音；常规创作请用 prepare_production 提交 kind=speech（含 edge-tts），由用户确认后生成 MP3、词级边界与字幕。",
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
    description: "按作品保存精简创作约束（目标时长、画幅、固定人物衣着、固定对白、镜头来源/缺口与小样状态），跨轮注入 directorContext；仅限当前 workId，默认 merge。",
    parameters: Type.Object({
      workId: Type.String({ minLength: 1, maxLength: 64 }),
      mode: Type.Optional(Type.Union([Type.Literal("merge"), Type.Literal("replace")])),
      goal: Type.Optional(Type.Object({
        targetDurationSeconds: Type.Optional(Type.Union([Type.Integer({ minimum: 1, maximum: 120 }), Type.Null()])),
        aspectRatio: Type.Optional(Type.Union([Type.Literal("16:9"), Type.Literal("9:16"), Type.Literal("1:1"), Type.Null()])),
        audioPreference: Type.Optional(Type.Union([Type.String({ maxLength: 120 }), Type.Null()])),
        notes: Type.Optional(Type.Union([Type.String({ maxLength: 300 }), Type.Null()])),
      })),
      characters: Type.Optional(Type.Array(Type.Object({
        name: Type.String({ minLength: 1, maxLength: 60 }),
        wardrobe: Type.String({ minLength: 1, maxLength: 200 }),
        appearance: Type.Optional(Type.String({ maxLength: 200 })),
        referenceArtifactId: Type.Optional(Type.String({ maxLength: 64 })),
        referenceRevisionId: Type.Optional(Type.String({ maxLength: 64 })),
      }), { maxItems: 12 })),
      dialogues: Type.Optional(Type.Array(Type.Object({
        shotLabel: Type.Optional(Type.String({ maxLength: 60 })),
        speaker: Type.Optional(Type.String({ maxLength: 60 })),
        line: Type.String({ minLength: 1, maxLength: 400 }),
      }), { maxItems: 24 })),
      shots: Type.Optional(Type.Array(Type.Object({
        label: Type.String({ minLength: 1, maxLength: 120 }),
        durationSeconds: Type.Integer({ minimum: 1, maximum: 120 }),
        sourceKind: Type.Union([Type.Literal("existing"), Type.Literal("free_stock"), Type.Literal("generated"), Type.Literal("gap")]),
        notes: Type.Optional(Type.String({ maxLength: 160 })),
      }), { maxItems: 24 })),
      constraints: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 160 }), { maxItems: 16 })),
      referenceSamples: Type.Optional(Type.Array(Type.Object({
        referenceKey: Type.String({ minLength: 1, maxLength: 120 }),
        riskNote: Type.String({ minLength: 1, maxLength: 200 }),
        sampleProposalId: Type.Optional(Type.Union([Type.String({ maxLength: 64 }), Type.Null()])),
        sampleRunId: Type.Optional(Type.Union([Type.String({ maxLength: 64 }), Type.Null()])),
        status: Type.Union([Type.Literal("pending_sample"), Type.Literal("sample_ready"), Type.Literal("approved")]),
      }), { maxItems: 12 })),
    }),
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
    description: "仅在用户明确要求截取本会话视频指定时刻（或首/尾帧）保存为图片素材时调用：本地 ffmpeg 截 PNG 存为可引用修订（不外发给模型），可供后续参考图或首尾帧使用。",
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

  return [readArtifact, deliverArtifacts, prepareProduction, publishProject, renderProject, editVideo, readProposal, readRun, listProduction, listLibraryAssets,
    searchMaterials, readMaterialBatch, readTrends, importMaterial, dubFree, createSubtitles, startWork, readWork, confirmReview, recordWorkFeedback, updateWorkMemory, captureVideoFrame,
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
  options: { stripRootDescription?: boolean } = {},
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
          if (isRoot && options.stripRootDescription) continue;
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
  return build(allowShare, descriptions).schema;
}
