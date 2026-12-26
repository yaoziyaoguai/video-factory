import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { resizeImage } from "@earendil-works/pi-coding-agent";
import type {
  InputRef,
  MediaContent,
  SpeechBoundary,
  ToolRenderProject,
} from "../../../shared/agent/generated/contracts.js";
import type { RequestContext } from "../../../shared/agent/ports.js";
import { getMessageRow } from "../conversation-store.js";
import { getWorkRow, parseCreationState, requireWork } from "../creative-work.js";
import { stmt, type AgentDatabase } from "../db.js";
import { AgentError, AgentToolError } from "../errors.js";
import { readModelImage } from "../image-projection.js";
import { createAbortError, runInMediaLane } from "../local-media-scheduler.js";
import { extractVideoFrames, InvalidVideoFile, probeVideoFile, type VideoFileFacts } from "../media-probe.js";
import {
  aggregateExplicitCutConstraints,
  isSegmentLockedByExplicitConstraints,
  type ExplicitCutConstraints,
} from "../cut-point-constraints.js";
import { timeAnchorsSourceSpanMs } from "../finishing-transforms.js";
import type { PlanMixedCutInput } from "../mixed-cut-planner.js";
import type { BlobRow, ProductionBlobs } from "../production-blobs.js";
import { asrCacheKey, scopedRevision, transcribeSource } from "../subtitle-service.js";
import type { SpeechTiming } from "../subtitle-track.js";
import { readContinuationAllowedAssets, type ContinuationRow } from "./continuation.js";
import { computeVisualDelta, SCAN_RGB_BYTES, type ReusableBoundaryScan } from "./cut-boundaries.js";
import {
  computePortraitFramingGeometry,
  DEFAULT_VISUAL_REPEAT_THRESHOLDS,
  deserializeVisualBandFingerprint,
  matchVisualFingerprintSequences,
  type PortraitFramingGeometry,
  type VisualBandFingerprint,
} from "./visual-fingerprint.js";
import { resolveFaceProbePythonPath, resolveFaceProbeScriptPath } from "../face-probe.js";
import { extractAuthoritativeTurnInlineScript } from "./inline-script.js";
import {
  resolveAuthoritativeTurnUserMessages,
} from "./turn-work-scope.js";
import { planShotSelectionFrames, type EdgeVisualSummary, type ShotSelectionFramePlan } from "./frame-sampling.js";
import {
  checkMediaOutboundAccess,
  resolveRequestMediaOutboundPolicy,
  type MediaOutboundAccessDecision,
} from "../media-outbound-gateway.js";
import {
  ALLOWED_VIDEO_MIMES,
  buildBoundedSpeechSummaries,
  charBigramOverlap,
  clearLocalSignalCache,
  extractSuspectRangesFromIssues,
  findExistingAlignedWords,
  intersectRanges,
  joinSpeechWords,
  normalizeSpeechChars,
  overlapsAnyRange,
  resolveTrustedReferenceText,
  resolveTurnMediaOutboundGate,
  scanLocalMediaSignalsCached,
  type ReviewDiagnosticIssue,
  type ReviewSpeechSegment,
  type TurnMediaOutboundGate,
} from "./media-review.js";
import {
  collectWorkReadySources,
  projectLatestWorkCut,
  readWorkConfirmations,
  type WorkReadySourceItem,
} from "./work-assets-projection.js";
import {
  buildDecisionScopeKey,
  decisionMatchesBaselineScope,
  decisionMatchesMediaTarget,
  hasVerifiablePersistedVisualEvidence,
  hasVerifiableTranscriptEvidenceForWindow,
  hasVerifiedInWindowVisualFrames,
  hasVisualIssueCodes,
  isFrameTimeWithinReceiptAuth,
  isNonNegInt,
  isReceiptEligibleForShotSelection,
  isTimeInDeclaredDecisionWindow,
  isTimeInVisualAuthBounds,
  isVisualRejectionDecision,
  normalizeDecisionWindow,
  normalizeEvidenceFrames,
  normalizeReferenceDigests,
  normalizeScriptDigest,
  normalizeShotTimeRange,
  normalizeShotTimeRanges,
  normalizeShotTimesMs,
  normalizeShotUsage,
  resolveActiveDecisionByScope,
  resolveDecisionUsageFromReceipt,
  resolveEffectiveVisualAuthMode,
  resolveUnresolvedReplenishments,
  sourceWindowsOverlap,
  validateDecisionWindow,
  VALID_SHOT_USAGE_PURPOSES,
  type DirectorShotEvidenceFrameEntry,
  type DirectorShotUsagePurpose,
  type DirectorShotVisualAuthMode,
  type TimeRangeMs,
} from "./shot-evidence-scope.js";
import {
  readWorkDirectorMemoryRow,
  syncShotEvidenceReceipt,
  type DirectorShotDecisionMemory,
  type DirectorShotEvidenceReceiptSummary,
  type DirectorShotIssueCode,
} from "./work-memory.js";

// 导演自主选镜与真实证据闭环：
// - 按用户授权作品与素材版本/digest 实测关键帧、对白、参考图与画面连续性，绝不依赖文件名或模型自称；
// - 只给 Pi 去重低分辨率关键帧（≤512px JPEG，疑点加密），并颁发不可伪造的服务端取帧收据；
// - 同时覆盖初剪与授权续剪，并在真实 render_project 前验证，守住未授权区间、锁点、原声与无关任务正常拼剪；
// - 按 blobDigest/版本两级本地缓存（内存 LRU + dataDir/director-shot-cache）并支持同轮去重与跨轮复用。

export type MediaInputRef = Extract<InputRef, { kind: "artifact_revision" | "blob" }>;

function asMediaInputRef(ref: InputRef | null | undefined): MediaInputRef | null {
  if (!ref) return null;
  return ref.kind === "artifact_revision" || ref.kind === "blob" ? ref : null;
}

export type ShotToolContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface SampledKeyframeReceiptEntry {
  timeMs: number;
  role: string;
  reason: string;
  frameDigest: string;
  width: number;
  height: number;
  bytes: number;
  /** 该代表帧所属子镜头编号（1-based，多镜复合素材防错位定位）。 */
  shotIndex?: number;
  /** 该代表帧所属子镜头的半开区间 [startMs, endMs)。 */
  shotWindowMs?: TimeRangeMs;
  /** 该帧真实向模型发送的 ISO 时间戳（仅真实发送过图像块时记录，严禁为旧摘要或未发送帧补造）。 */
  sentAt?: string;
  /** 该帧发送时所属的授权域标识（防跨授权复用）。 */
  authScope?: string;
  /** 同连续镜头内经本机 FFmpeg 实测像素一致且无硬切/突变而被本实发代表帧去重覆盖的授权时刻（仅用于源窗覆盖校验，严禁在 checkedTimesMs 中虚报）。 */
  dedupVerifiedTimesMs?: number[];
}

export interface ShotEvidenceReceipt {
  receiptId: string;
  workId: string;
  artifactId: string | null;
  revisionId: string | null;
  revisionNumber: number | null;
  blobId: string;
  blobDigest: string;
  mediaKind: "video" | "image";
  inspectedAt: string;
  visualSentToModel: boolean;
  transcriptExposed: boolean;
  /** 仅记录服务端实际向模型披露口播片段的半开区间（绝不存原文）；缺失代表历史未知范围。 */
  transcriptRangesMs?: TimeRangeMs[];
  visualAuthMode?: DirectorShotVisualAuthMode;
  authorizedRangesMs: TimeRangeMs[] | null;
  authorizedTimesMs?: number[] | null;
  authScope?: string;
  sourceWindowMs?: TimeRangeMs;
  usage?: DirectorShotUsagePurpose;
  /** 为 true 表示来自历史旧摘要（缺结构化 sentAt 或授权范围），绝不可假装真帧通过核验。 */
  legacySummaryOnly?: boolean;
  sampledFrames: SampledKeyframeReceiptEntry[];
  deduplicatedCount: number;
  suspectCount: number;
  referenceDigests: string[];
  scriptDigest: string | null;
  dialogueStatus: DirectorShotEvidenceReceiptSummary["dialogueStatus"];
  localSignals: {
    blackCount: number;
    freezeCount: number;
    repeatedCount: number;
    avRiskCount: number;
    shotBoundaryCount: number;
    hasAudio: boolean;
    durationMs: number | null;
  };
}

export interface WorkReferenceBaselineItem {
  referenceKey: string;
  characterName: string | null;
  wardrobe: string | null;
  appearance: string | null;
  artifactId: string;
  revisionId: string;
  revisionNumber: number;
  blobId: string;
  blobDigest: string;
  mimeType: string;
  staleRevision: boolean;
  isLibraryImport: boolean;
}

export interface WorkScriptBaseline {
  scriptDigest: string | null;
  sourceKind: "turn_script" | "approved_script" | "head_script" | "work_memory" | "explicit" | "none";
  currentText: string | null;
  currentClauses: string[];
  supersededTexts: string[];
  supersededOnlyClauses: string[];
  currentArtifactId: string | null;
  currentRevisionId: string | null;
}

export interface WorkSelectionBaseline {
  workId: string;
  script: WorkScriptBaseline;
  references: WorkReferenceBaselineItem[];
  staleReferences: Array<{ characterName: string; artifactId: string; revisionId: string; reason: string }>;
  referenceDigests: string[];
  readySources: WorkReadySourceItem[];
  baselineFingerprint: string;
}

export interface PlannedSelectionSegmentHint {
  slotLabel?: string;
  artifactId?: string;
  revisionId?: string;
  blobId?: string;
  startMs?: number;
  durationMs?: number;
  expectedDialogue?: string;
  expectedCharacter?: string;
  lockCut?: boolean;
}

export interface InspectShotCandidatesInput {
  workId: string;
  candidates?: InputRef[];
  /** 默认候选或显式候选的分批起始偏移（从 0 起），供 Pi 凭上一批返回的 candidatePagination.nextOffset 续取。 */
  candidateOffset?: number;
  /** 单批最多核验候选数（1..12，缺省 12，支持更小低清批次控制上下文体积）。 */
  candidateLimit?: number;
  referenceInputs?: InputRef[];
  /** 可选显式指定当前会话/作品内的参考人像图片 artifactId（用于单帧正脸与胸前服饰/工牌一致度探测）。 */
  referenceArtifactId?: string;
  plannedSegments?: PlannedSelectionSegmentHint[];
  scriptText?: string;
  includeVisualFrames?: boolean;
  includeDialogue?: boolean;
  maxFramesPerCandidate?: number;
  suspectTimesMsByCandidate?: Record<string, number[]>;
  forceRefresh?: boolean;
}

export interface CandidateBatchPagination {
  mode: "auto_work_sources" | "explicit_candidates";
  totalCandidates: number;
  offset: number;
  limit: number;
  batchCount: number;
  coveredThrough: number;
  remainingCount: number;
  hasMore: boolean;
  nextOffset: number | null;
}

export type CandidateSourceChannel =
  | "user_upload"
  | "library_import"
  | "free_stock"
  | "flow"
  | "video_model"
  | "unknown";

export interface CandidateDialogueEvidence {
  status: DirectorShotEvidenceReceiptSummary["dialogueStatus"];
  sourceKind: "none" | "tts_boundaries" | "subtitle_track" | "asr" | "cached_asr";
  currentScriptOverlap: number;
  staleScriptOverlap: number;
  matchedCurrentClauses: string[];
  matchedStaleClauses: string[];
  segments?: ReviewSpeechSegment[];
  usableWindowsMs?: TimeRangeMs[];
  note: string;
}

export type { PortraitFramingGeometry };
export { computePortraitFramingGeometry };

export type CandidateReferenceRiskLevel = "low" | "medium" | "high";

export interface CandidateReferenceMatch {
  faceStructNcc: number | null;
  chestNcc: number | null;
  chestChromaL1: number | null;
  badgeZoneNcc?: number | null;
  badgeZoneChromaL1?: number | null;
  badgeZoneVisibleRatio?: number | null;
  badgeZoneClipped?: boolean;
  identityDriftRisk: CandidateReferenceRiskLevel;
  chestBadgeMismatchRisk: CandidateReferenceRiskLevel;
}

export interface CandidateReferenceRankingHints {
  bestMatchedCandidateKey: string | null;
  rankedCandidateKeys: string[];
  summary: string;
}

export interface SingleFrontalFaceGeometryProbeResult {
  iod: number;
  mouthY: number;
  frameHeight: number;
  frameWidth?: number;
  eyeMidX?: number;
  eyeMidY?: number;
  chestBadgeBottomRatio?: number;
  refMatchChecked?: boolean;
  refUpperFaceNcc?: number;
  refUpperFaceChromaDist?: number;
  refChestNcc?: number;
  refChestChromaL1?: number;
  refBadgeZoneNcc?: number;
  refBadgeZoneChromaL1?: number;
  refBadgeZoneVisibleRatio?: number;
}

/** 胸前工牌/标识下沿归一化 y 坐标压字幕/近底边裁切预警阈值。 */
export const CHEST_SUBTITLE_OVERLAP_BOTTOM_RATIO = 0.80;
/** 胸前挂绳工牌区画幅内可见占比裁切预警阈值（低于该值表示胸牌区已近底边被裁切）。 */
export const CHEST_BADGE_ZONE_MIN_VISIBLE_RATIO = 0.55;
const CHEST_BADGE_LOW_RISK_MIN_NCC = 0.65;
const CHEST_BADGE_LOW_RISK_MAX_CHROMA_L1 = 22;
const CHEST_BADGE_HIGH_RISK_MAX_NCC = 0.45;
const CHEST_BADGE_HIGH_RISK_MIN_CHROMA_L1 = 38;

export interface CandidateShotVisualOverlap {
  candidateIndex: number;
  shotIndex: number;
  windowMs: TimeRangeMs;
}

export interface InspectedCandidateReport {
  candidateKey: string;
  ref: InputRef;
  mediaKind: "video" | "image";
  sourceChannel: CandidateSourceChannel;
  provider: string | null;
  receiptId: string;
  cacheHit: boolean;
  staleRevision: boolean;
  flowOriginalProtected: boolean;
  visualSent: boolean;
  transcriptExposed: boolean;
  technical: {
    durationMs: number | null;
    width: number | null;
    height: number | null;
    frameRate: number | null;
    hasAudio: boolean;
  };
  localSignals: {
    blackCount: number;
    freezeCount: number;
    repeatedCount: number;
    avRiskCount: number;
    shotBoundariesMs: number[];
    suspectRangesMs: TimeRangeMs[];
    cleanWindowsMs: TimeRangeMs[];
    detectedShots: Array<{
      shotIndex: number;
      startMs: number;
      endMs: number;
      durationMs: number;
      anchorTimeMs: number | null;
      visualOverlapWith?: CandidateShotVisualOverlap[];
    }>;
  };
  framingGeometry?: PortraitFramingGeometry;
  referenceMatch?: CandidateReferenceMatch;
  chestSubtitleOverlapRisk?: boolean;
  warnings?: string[];
  visualOverlapWith?: CandidateShotVisualOverlap[];
  dialogueEvidence: CandidateDialogueEvidence;
  sampledFrames: SampledKeyframeReceiptEntry[];
  deduplicatedFrameCount: number;
  suspectFrameCount: number;
  preliminaryFlags: string[];
}

export interface ContinuityBoundaryCheck {
  fromCandidateKey: string;
  toCandidateKey: string;
  edgeVisualDelta: number | null;
  lumaJump: number | null;
  aspectRatioMismatch: boolean;
  lockCut: boolean;
  risk: "ok" | "jump_risk" | "aspect_mismatch" | "unverified";
  note: string;
}

export interface ReplenishmentGuidance {
  needed: boolean;
  paidReplenishmentAllowed: boolean;
  action: "none" | "replace_from_verified_candidates" | "propose_missing_shot" | "search_free_stock" | "disclose_gap_only";
  recommendedTool: "prepare_production" | "search_materials" | null;
  missingReasons: string[];
  note: string;
}

export interface ShotSelectionInspectionResult {
  workId: string;
  evidenceBasis:
    | "visual_keyframes_and_media_signals_only"
    | "transcript_and_media_signals_only"
    | "media_signals_only";
  filenameNotEvidence: true;
  visualAuthorized: boolean;
  transcriptAuthorized: boolean;
  explicitCutPointsLocked: boolean;
  forbidsExtraPaid: boolean;
  scriptBaseline: {
    scriptDigest: string | null;
    sourceKind: WorkScriptBaseline["sourceKind"];
    clauseCount: number;
    hasSupersededDrafts: boolean;
    supersededDraftCount: number;
  };
  references: Array<{
    referenceKey: string;
    characterName: string | null;
    wardrobe: string | null;
    artifactId: string;
    revisionId: string;
    blobDigest: string;
    visualSent: boolean;
    staleRevision: boolean;
    receiptId: string;
  }>;
  staleReferences: WorkSelectionBaseline["staleReferences"];
  candidatePagination: CandidateBatchPagination;
  candidates: InspectedCandidateReport[];
  referenceRankingHints?: CandidateReferenceRankingHints;
  warnings?: string[];
  continuityChecks: ContinuityBoundaryCheck[];
  replenishmentGuidance: ReplenishmentGuidance;
  unverifiableGaps: string[];
  cacheStats: {
    signalCacheHits: number;
    keyframeCacheHits: number;
    asrCacheHits: number;
    turnImageDeduped: number;
    /** 内部非敏感统计与分阶段耗时（毫秒），仅保留在 result.cacheStats 中，绝不序列化进发给模型的 blocks[0]。 */
    probeCacheHits: number;
    probeMs: number;
    signalMs: number;
    asrMs: number;
    keyframeMs: number;
  };
  verificationBoundary: {
    audioAuditedByModel: false;
    lipSyncCertified: false;
    filenameTrusted: false;
    note: string;
  };
}

export interface PlanShotSelectionCitation {
  segmentIndex: number;
  receiptId?: string;
  checkedTimesMs?: number[];
  reason?: string;
  replacedFromRevisionId?: string;
  verifiedChecks?: Array<"character" | "wardrobe" | "motion" | "dialogue" | "framing" | "cut_point">;
}

export interface ShotSelectionAuditResult {
  workId: string;
  status: "verified" | "needs_review" | "blocked";
  visualAuthorized: boolean;
  transcriptAuthorized: boolean;
  explicitCutPointsLocked: boolean;
  verifiedSegmentIndices: number[];
  unverifiedSegmentIndices: number[];
  blockingIssues: Array<{
    segmentIndex: number;
    code:
      | "rejected_clip"
      | "stale_script_dialogue"
      | "unverified_visual"
      | "stale_receipt"
      | "stale_revision"
      | "missing_replenishment";
    message: string;
    suggestedReplacementRefs?: InputRef[];
    frameRead?: { artifactId: string; revisionId: string; frameTimesMs: number[] };
  }>;
  warnings: Array<{
    segmentIndex: number;
    code: string;
    message: string;
  }>;
  replenishmentGuidance: ReplenishmentGuidance;
  unverifiableGaps: string[];
}

export interface CandidateAuthResolver {
  (artifactId: string, revisionId: string): {
    isApprovedCandidate: boolean;
    visualAllowed: boolean;
    transcriptAllowed: boolean;
  };
}

interface CachedKeyframePayload {
  blobDigest: string;
  plan: ShotSelectionFramePlan;
  frames: Array<{
    timeMs: number;
    role: string;
    reason: string;
    shotIndex?: number;
    shotWindowMs?: TimeRangeMs;
    frameDigest: string;
    width: number;
    height: number;
    bytes: number;
    mimeType: string;
    dataBase64: string;
    dedupVerifiedTimesMs?: number[];
  }>;
}

interface CachedProbePayload {
  v: 1;
  blobDigest: string;
  facts: VideoFileFacts;
}

interface CachedLocalEdgePayload {
  v: 1;
  blobDigest: string;
  edgeVisuals: EdgeVisualSummary | null;
}

interface CachedAsrPayload {
  blobDigest: string;
  audioLeadMs: number;
  words: SpeechBoundary[];
  uncertainMs?: number[];
}

const LOW_RES_MAX_SIDE = 512;
const LOW_RES_MAX_BYTES = 96 * 1024;
const LOW_RES_JPEG_QUALITY = 82;
const REF_IMAGE_MAX_SIDE = 1024;
const REF_IMAGE_MAX_BYTES = 180 * 1024;
const REF_IMAGE_JPEG_QUALITY = 85;
const INSPECT_CANDIDATE_CONCURRENCY = 3;
const MAX_CANDIDATES_PER_INSPECT = 12;
const MAX_REFERENCES_PER_INSPECT = 6;
const MAX_MEM_PROBE_CACHE = 128;
const MAX_MEM_KEYFRAME_CACHE = 48;
const MAX_MEM_LOCAL_EDGE_CACHE = 64;
const MAX_MEM_ASR_CACHE = 64;
const MAX_MEM_RECEIPTS = 256;

const SHOT_SELECTION_INTENT_RE =
  /(?:选镜|挑镜头|选镜头|选最像|选对人|别选错|错人|错衣|换人|换衣|人物一致|角色一致|服装一致|衣着一致|造型一致|动作连续|旧台词|旧稿|看画面选|看帧选|对比候选|逐项比选|同人替换|补镜)/u;
const EXPLICIT_OLD_VERSION_RE =
  /(?<!(?:不|不要|不用|别|勿|未|没|禁止|不要再|别再|不再))(?:就用旧版|保留旧版|用旧稿|按旧台词|用旧台词|保留原镜|就用这条原片)/u;
const EXPLICIT_REINSPECT_RE =
  /(?:重新(?:查看|看|检查|核对|抽帧|比对|审看)|再(?:看一遍|查看一遍|看一次|核对一遍|抽帧|检查一遍)|重看(?:一下|一遍|画面|帧)?|刷新画面)/u;

export type VisualEvidenceResolutionTier = "low_512" | "standard_1280" | "qc_raw";

export interface VisualEvidenceDescriptor {
  actorId: string;
  conversationId: string;
  requestId: string;
  executionEpoch: number;
  sessionId?: string | null;
  actionSourceMessageId: string;
  authScope: string;
  artifactId?: string | null;
  revisionId?: string | null;
  blobId?: string | null;
  blobDigest: string;
  baselineFingerprint?: string | null;
  timeMs: number;
  resolutionTier: VisualEvidenceResolutionTier;
  cropKey?: string;
}

export interface VisualContextEvidenceTag {
  k: string;
  d: string;
}

/** 唯一画面证据多维哈希键构造器：绑定同请求+同会话+同授权+同版本/基线+同时间+同分辨率+同裁剪，单向不可逆。 */
export function hashVisualEvidenceKey(desc: VisualEvidenceDescriptor): string {
  return sha256Hex(JSON.stringify([
    "v1",
    desc.actorId,
    desc.conversationId,
    desc.requestId,
    desc.executionEpoch,
    desc.sessionId ?? "",
    desc.actionSourceMessageId,
    desc.authScope,
    desc.artifactId ?? "",
    desc.revisionId ?? "",
    desc.blobId ?? "",
    desc.blobDigest,
    desc.baselineFingerprint ?? "",
    desc.timeMs,
    desc.resolutionTier,
    desc.cropKey ?? "full",
  ])).slice(0, 24);
}

function shotImageBlockDigest(block: { data: string; mimeType: string }): string {
  return sha256Hex(`${block.mimeType}\0${block.data.length}\0${block.data}`).slice(0, 16);
}

export function isExplicitVisualReinspectText(text: string | undefined): boolean {
  if (!text?.trim()) return false;
  return EXPLICIT_REINSPECT_RE.test(text.normalize("NFKC"));
}

const memoryProbeCache = new Map<string, CachedProbePayload>();
const memoryKeyframeCache = new Map<string, CachedKeyframePayload>();
const memoryLocalEdgeCache = new Map<string, CachedLocalEdgePayload>();
const memoryAsrCache = new Map<string, CachedAsrPayload>();
const memoryReceiptCache = new Map<string, ShotEvidenceReceipt>();
let diskCacheTmpSeq = 0;

/** 仅清理进程内热缓存（不动磁盘缓存），用于测试验证跨重启/换供应商时的磁盘持久层复用。 */
export function clearShotSelectionMemoryCaches(): void {
  memoryProbeCache.clear();
  memoryKeyframeCache.clear();
  memoryLocalEdgeCache.clear();
  memoryAsrCache.clear();
  memoryReceiptCache.clear();
  clearLocalSignalCache();
}

function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

function shotCacheDir(blobs: ProductionBlobs): string {
  const dir = path.join(path.dirname(blobs.transferRoot), "director-shot-cache");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function readDiskCacheJson<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

function writeDiskCacheJson(filePath: string, payload: unknown): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${++diskCacheTmpSeq}.tmp`;
  writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
  renameSync(tmp, filePath);
}

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function workReceiptFilePath(blobs: ProductionBlobs, scope: { ownerId: string; conversationId: string; workId: string }): string {
  const key = sha256Hex(`${scope.ownerId}\0${scope.conversationId}\0${scope.workId}`);
  return path.join(shotCacheDir(blobs), `receipts_${key}.json`);
}

function sanitizeDedupVerifiedTimesMs(
  raw: readonly unknown[] | undefined,
  frameTimeMs: number,
  isAllowed?: (t: number) => boolean,
): number[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const cleaned = [...new Set(
    raw.filter((t): t is number => isNonNegInt(t) && t !== frameTimeMs && (!isAllowed || isAllowed(t))),
  )].sort((a, b) => a - b);
  return cleaned.length > 0 ? cleaned : undefined;
}

function normalizeLoadedReceipt(item: ShotEvidenceReceipt): ShotEvidenceReceipt {
  const { transcriptRangesMs: rawTranscriptRanges, authorizedTimesMs: rawAuthorizedTimes, ...rest } = item;
  const normalizedRanges = normalizeShotTimeRanges(item.authorizedRangesMs);
  const normalizedTimes = normalizeShotTimesMs(rawAuthorizedTimes);
  const effectiveVisualAuthMode = item.visualAuthMode === undefined
    ? undefined
    : resolveEffectiveVisualAuthMode(item.visualSentToModel, {
        visualAuthMode: item.visualAuthMode,
        authorizedRangesMs: normalizedRanges ?? item.authorizedRangesMs,
        ...(normalizedTimes !== undefined ? { authorizedTimesMs: normalizedTimes } : rawAuthorizedTimes !== undefined ? { authorizedTimesMs: rawAuthorizedTimes } : {}),
      });
  const effectiveRanges = normalizedRanges !== undefined
    ? normalizedRanges
    : effectiveVisualAuthMode === "ranges"
      ? []
      : item.authorizedRangesMs;
  const authCheckView = {
    ...(effectiveVisualAuthMode !== undefined ? { visualAuthMode: effectiveVisualAuthMode } : {}),
    authorizedRangesMs: effectiveRanges,
    authorizedTimesMs: normalizedTimes ?? rawAuthorizedTimes ?? null,
  };
  const allowDedupOnReceipt = effectiveVisualAuthMode === "full" || effectiveVisualAuthMode === "ranges";
  const sanitizedFrames: SampledKeyframeReceiptEntry[] = Array.isArray(item.sampledFrames)
    ? item.sampledFrames.map(f => {
        const { dedupVerifiedTimesMs: rawDedup, shotIndex: rawShotIndex, shotWindowMs: rawShotWindowMs, ...frameRest } = f;
        const canKeepDedup = allowDedupOnReceipt
          && f.role !== "explicit"
          && Boolean(f.frameDigest?.trim())
          && Boolean(f.sentAt?.trim())
          && isFrameTimeWithinReceiptAuth(f.timeMs, authCheckView);
        const dedup = canKeepDedup
          ? sanitizeDedupVerifiedTimesMs(rawDedup, f.timeMs, dt => isFrameTimeWithinReceiptAuth(dt, authCheckView))
          : undefined;
        const validShotIndex = typeof rawShotIndex === "number" && Number.isInteger(rawShotIndex) && rawShotIndex > 0
          ? rawShotIndex
          : undefined;
        const validShotWindowMs = normalizeShotTimeRange(rawShotWindowMs);
        return {
          ...frameRest,
          ...(validShotIndex !== undefined ? { shotIndex: validShotIndex } : {}),
          ...(validShotWindowMs ? { shotWindowMs: validShotWindowMs } : {}),
          ...(dedup ? { dedupVerifiedTimesMs: dedup } : {}),
        };
      })
    : [];
  const hasRealVisual = hasVerifiablePersistedVisualEvidence({
    visualSentToModel: item.visualSentToModel,
    ...(effectiveVisualAuthMode !== undefined ? { visualAuthMode: effectiveVisualAuthMode } : {}),
    authorizedRangesMs: effectiveRanges,
    ...(normalizedTimes !== undefined ? { authorizedTimesMs: normalizedTimes } : {}),
    frames: sanitizedFrames,
  });
  const legacySummaryOnly = Boolean(item.legacySummaryOnly || (item.visualSentToModel && !hasRealVisual));
  const normalizedTranscriptRanges = item.transcriptExposed
    ? normalizeShotTimeRanges(rawTranscriptRanges)
    : undefined;
  return {
    ...rest,
    sampledFrames: sanitizedFrames,
    ...(effectiveVisualAuthMode !== undefined ? { visualAuthMode: effectiveVisualAuthMode } : {}),
    authorizedRangesMs: effectiveRanges,
    ...(normalizedTimes !== undefined ? { authorizedTimesMs: normalizedTimes } : {}),
    ...(normalizedTranscriptRanges !== undefined ? { transcriptRangesMs: normalizedTranscriptRanges } : {}),
    ...(legacySummaryOnly ? { legacySummaryOnly: true } : {}),
  };
}

function loadWorkReceipts(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  scope: { ownerId: string; conversationId: string; workId: string },
): Map<string, ShotEvidenceReceipt> {
  const out = new Map<string, ShotEvidenceReceipt>();
  // 1) 从磁盘版本化缓存读取完整收据（缓存可淘汰，仅作加速；旧格式缺 sentAt/授权时不伪装真帧）。
  const disk = readDiskCacheJson<ShotEvidenceReceipt[]>(workReceiptFilePath(blobs, scope));
  if (Array.isArray(disk)) {
    for (const item of disk) {
      if (item && typeof item.receiptId === "string" && item.workId === scope.workId) {
        out.set(item.receiptId, normalizeLoadedReceipt(item));
      }
    }
  }
  // 2) 合并进程内热缓存（严格校验 ownerId/conversationId/workId 前缀防止跨作用域泄露）。
  const memPrefix = `${scope.ownerId}\0${scope.conversationId}\0${scope.workId}\0`;
  for (const [memKey, item] of memoryReceiptCache.entries()) {
    if (memKey.startsWith(memPrefix) && item.workId === scope.workId) {
      out.set(item.receiptId, normalizeLoadedReceipt(item));
    }
  }
  // 3) 从 SQLite director_work_memory 恢复全部持久化收据事实（不设 32/64/256 上限；旧摘要绝不补造 sentAt 或放宽授权）。
  const row = readWorkDirectorMemoryRow(db, scope.ownerId, scope.conversationId, scope.workId);
  for (const summary of row?.memory.evidenceReceipts ?? []) {
    if (out.has(summary.receiptId)) continue;
    const verifiableVisual = hasVerifiablePersistedVisualEvidence(summary);
    const legacySummaryOnly = summary.visualSentToModel && !verifiableVisual;
    const sampledFrames: SampledKeyframeReceiptEntry[] = Array.isArray(summary.frames)
      ? summary.frames.map(f => ({
          timeMs: f.timeMs,
          role: f.role ?? "cached",
          reason: "SQLite 持久核验收据",
          frameDigest: f.frameDigest,
          width: 0,
          height: 0,
          bytes: 0,
          ...(f.sentAt ? { sentAt: f.sentAt } : {}),
          ...(f.authScope ? { authScope: f.authScope } : {}),
        }))
      : summary.sampledTimesMs.length === summary.frameDigests.length
        ? summary.sampledTimesMs.map((timeMs, idx) => ({
            timeMs,
            role: "legacy_summary",
            reason: "历史旧摘要（缺真实发送时间与授权记录）",
            frameDigest: summary.frameDigests[idx] ?? "",
            width: 0,
            height: 0,
            bytes: 0,
          }))
        : [];
    out.set(summary.receiptId, {
      receiptId: summary.receiptId,
      workId: scope.workId,
      artifactId: summary.artifactId,
      revisionId: summary.revisionId,
      revisionNumber: null,
      blobId: summary.blobId,
      blobDigest: summary.blobDigest,
      mediaKind: summary.mediaKind,
      inspectedAt: summary.inspectedAt,
      visualSentToModel: summary.visualSentToModel,
      transcriptExposed: summary.transcriptExposed,
      ...(summary.transcriptRangesMs !== undefined ? { transcriptRangesMs: summary.transcriptRangesMs } : {}),
      ...(summary.visualAuthMode !== undefined ? { visualAuthMode: summary.visualAuthMode } : {}),
      authorizedRangesMs: summary.authorizedRangesMs !== undefined
        ? summary.authorizedRangesMs
        : summary.visualAuthMode === "ranges"
          ? []
          : null,
      ...(summary.authorizedTimesMs !== undefined ? { authorizedTimesMs: summary.authorizedTimesMs } : {}),
      ...(summary.authScope ? { authScope: summary.authScope } : {}),
      ...(summary.sourceWindowMs ? { sourceWindowMs: summary.sourceWindowMs } : {}),
      ...(summary.usage ? { usage: summary.usage } : {}),
      ...(legacySummaryOnly ? { legacySummaryOnly: true } : {}),
      sampledFrames,
      deduplicatedCount: 0,
      suspectCount: 0,
      referenceDigests: summary.referenceDigests,
      scriptDigest: summary.scriptDigest,
      dialogueStatus: summary.dialogueStatus,
      localSignals: {
        blackCount: 0,
        freezeCount: 0,
        repeatedCount: 0,
        avRiskCount: 0,
        shotBoundaryCount: 0,
        hasAudio: false,
        durationMs: null,
      },
    });
  }
  return out;
}

// 工具调用只准备收据。Pi 确认完整图像批次后才写入内存、磁盘缓存和作品记忆。
export type ShotReadContext = RequestContext & { pendingShotReceipts?: ShotEvidenceReceipt[] };

export function confirmShotReceipts(
  db: AgentDatabase, blobs: ProductionBlobs, now: string, context: ShotReadContext,
): void {
  for (const receipt of context.pendingShotReceipts ?? []) {
    saveWorkReceipt(db, blobs, now, {
      ownerId: context.actorId, conversationId: context.conversationId, workId: receipt.workId,
    }, {
      ...receipt, inspectedAt: now,
      sampledFrames: receipt.sampledFrames.map(frame => frame.sentAt ? { ...frame, sentAt: now } : frame),
    });
  }
}

function saveWorkReceipt(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  now: string,
  scope: { ownerId: string; conversationId: string; workId: string },
  receipt: ShotEvidenceReceipt,
  pending?: ShotEvidenceReceipt[],
): void {
  if (pending && receipt.visualSentToModel) {
    pending.push(receipt);
    return;
  }
  // 严守逐帧实发：持久层绝不按整份 visualSentToModel 替缺 sentAt 的帧补造发送时间。
  const persistedFramesRaw: DirectorShotEvidenceFrameEntry[] = receipt.sampledFrames
    .filter(f => Boolean(f.frameDigest?.trim()))
    .map(f => ({
      timeMs: f.timeMs,
      frameDigest: f.frameDigest.trim(),
      ...(f.sentAt?.trim() ? { sentAt: f.sentAt.trim() } : {}),
      ...(f.role ? { role: f.role } : {}),
      ...(f.authScope ? { authScope: f.authScope } : receipt.authScope ? { authScope: receipt.authScope } : {}),
    }));
  const normalizedFrames = normalizeEvidenceFrames({ frames: persistedFramesRaw });
  const actualVisualSent = (normalizedFrames.frames ?? []).some(f => Boolean(f.sentAt?.trim()));
  const normalizedRanges = normalizeShotTimeRanges(receipt.authorizedRangesMs);
  const normalizedTimes = normalizeShotTimesMs(receipt.authorizedTimesMs);
  const normalizedWindow = normalizeShotTimeRange(receipt.sourceWindowMs);
  const effectiveVisualAuthMode = resolveEffectiveVisualAuthMode(actualVisualSent, {
    ...(receipt.visualAuthMode !== undefined ? { visualAuthMode: receipt.visualAuthMode } : {}),
    authorizedRangesMs: normalizedRanges ?? receipt.authorizedRangesMs,
    ...(normalizedTimes !== undefined ? { authorizedTimesMs: normalizedTimes } : receipt.authorizedTimesMs !== undefined ? { authorizedTimesMs: receipt.authorizedTimesMs } : {}),
  });
  const persistedRanges = effectiveVisualAuthMode === "none"
    ? undefined
    : normalizedRanges !== undefined
      ? normalizedRanges
      : effectiveVisualAuthMode === "ranges"
        ? []
        : undefined;
  const persistedTimes = effectiveVisualAuthMode === "none"
    ? undefined
    : normalizedTimes !== undefined
      ? normalizedTimes
      : effectiveVisualAuthMode === "points"
        ? []
        : undefined;
  const normalizedTranscriptRanges = receipt.transcriptExposed
    ? normalizeShotTimeRanges(receipt.transcriptRangesMs)
    : undefined;
  const actualTranscriptExposed = Boolean(
    receipt.transcriptExposed && normalizedTranscriptRanges && normalizedTranscriptRanges.length > 0,
  );

  const authCheckView = {
    visualAuthMode: effectiveVisualAuthMode,
    authorizedRangesMs: persistedRanges ?? null,
    authorizedTimesMs: persistedTimes ?? null,
  };
  const allowDedupOnReceipt = effectiveVisualAuthMode === "full" || effectiveVisualAuthMode === "ranges";
  const { transcriptRangesMs: _rawTranscriptRanges, authorizedTimesMs: _rawAuthTimes, ...restReceipt } = receipt;
  const normalizedReceipt: ShotEvidenceReceipt = {
    ...restReceipt,
    visualSentToModel: actualVisualSent,
    transcriptExposed: actualTranscriptExposed,
    ...(actualTranscriptExposed && normalizedTranscriptRanges ? { transcriptRangesMs: normalizedTranscriptRanges } : {}),
    visualAuthMode: effectiveVisualAuthMode,
    authorizedRangesMs: persistedRanges ?? null,
    ...(persistedTimes !== undefined ? { authorizedTimesMs: persistedTimes } : {}),
    ...(normalizedWindow ? { sourceWindowMs: normalizedWindow } : {}),
    sampledFrames: receipt.sampledFrames.map(f => {
      const { dedupVerifiedTimesMs: rawDedup, ...frameRest } = f;
      const sentAt = f.sentAt?.trim();
      const canKeepDedup = allowDedupOnReceipt
        && f.role !== "explicit"
        && Boolean(f.frameDigest?.trim())
        && Boolean(sentAt)
        && isFrameTimeWithinReceiptAuth(f.timeMs, authCheckView);
      const dedup = canKeepDedup
        ? sanitizeDedupVerifiedTimesMs(rawDedup, f.timeMs, dt => isFrameTimeWithinReceiptAuth(dt, authCheckView))
        : undefined;
      return {
        ...frameRest,
        ...(sentAt ? { sentAt } : {}),
        ...(f.authScope ? { authScope: f.authScope } : receipt.authScope ? { authScope: receipt.authScope } : {}),
        ...(dedup ? { dedupVerifiedTimesMs: dedup } : {}),
      };
    }),
  };

  const memKey = `${scope.ownerId}\0${scope.conversationId}\0${scope.workId}\0${normalizedReceipt.receiptId}`;
  lruSet(memoryReceiptCache, memKey, normalizedReceipt, MAX_MEM_RECEIPTS);

  const filePath = workReceiptFilePath(blobs, scope);
  const existing = readDiskCacheJson<ShotEvidenceReceipt[]>(filePath) ?? [];
  const next = existing.filter(item => item && item.receiptId !== normalizedReceipt.receiptId);
  next.push(normalizedReceipt);
  writeDiskCacheJson(filePath, next.slice(-64));

  syncShotEvidenceReceipt(db, now, scope, {
    receiptId: normalizedReceipt.receiptId,
    artifactId: normalizedReceipt.artifactId,
    revisionId: normalizedReceipt.revisionId,
    blobId: normalizedReceipt.blobId,
    blobDigest: normalizedReceipt.blobDigest,
    mediaKind: normalizedReceipt.mediaKind,
    sampledTimesMs: normalizedFrames.sampledTimesMs,
    frameDigests: normalizedFrames.frameDigests,
    frames: normalizedFrames.frames ?? [],
    visualAuthMode: effectiveVisualAuthMode,
    ...(persistedRanges !== undefined ? { authorizedRangesMs: persistedRanges } : {}),
    ...(persistedTimes !== undefined ? { authorizedTimesMs: persistedTimes } : {}),
    ...(normalizedReceipt.authScope ? { authScope: normalizedReceipt.authScope } : {}),
    ...(normalizedWindow ? { sourceWindowMs: normalizedWindow } : {}),
    ...(normalizedReceipt.usage ? { usage: normalizedReceipt.usage } : {}),
    visualSentToModel: normalizedReceipt.visualSentToModel,
    transcriptExposed: normalizedReceipt.transcriptExposed,
    ...(normalizedReceipt.transcriptRangesMs ? { transcriptRangesMs: normalizedReceipt.transcriptRangesMs } : {}),
    dialogueStatus: normalizedReceipt.dialogueStatus,
    referenceDigests: normalizedReceipt.referenceDigests,
    scriptDigest: normalizedReceipt.scriptDigest,
    inspectedAt: normalizedReceipt.inspectedAt,
  });
}

function mintReceiptId(params: {
  ownerId: string;
  conversationId: string;
  workId: string;
  blobDigest: string;
  revisionId: string | null;
  frameDigests: readonly string[];
  timesMs: readonly number[];
  visualSentToModel: boolean;
  scriptDigest: string | null;
  referenceDigests: readonly string[];
  visualAuthMode?: DirectorShotVisualAuthMode;
  authorizedRangesMs?: readonly TimeRangeMs[] | null;
  authorizedTimesMs?: readonly number[] | null;
  transcriptRangesMs?: readonly TimeRangeMs[] | null;
  usage?: DirectorShotUsagePurpose;
}): string {
  const payload = JSON.stringify([
    params.ownerId,
    params.conversationId,
    params.workId,
    params.blobDigest,
    params.revisionId ?? "",
    params.timesMs,
    params.frameDigests,
    params.visualSentToModel ? 1 : 0,
    params.scriptDigest ?? "",
    [...params.referenceDigests].sort(),
    params.visualAuthMode ?? "",
    params.authorizedRangesMs ?? null,
    params.authorizedTimesMs ?? null,
    params.transcriptRangesMs ?? null,
    params.usage ?? "",
  ]);
  return `rcpt_${sha256Hex(payload).slice(0, 20)}`;
}

function splitScriptClauses(text: string): string[] {
  return text
    .split(/[。！？!?\n；;，,]+/u)
    .map(c => c.trim())
    .filter(c => normalizeSpeechChars(c).length >= 4);
}

function computeTextVsClausesOverlap(recognizedNorm: string, clauses: readonly string[]): {
  score: number;
  matched: string[];
} {
  if (!recognizedNorm || clauses.length === 0) return { score: 0, matched: [] };
  const matched: string[] = [];
  let sum = 0;
  let maxScore = 0;
  for (const clause of clauses) {
    const normClause = normalizeSpeechChars(clause);
    if (!normClause) continue;
    const fwd = charBigramOverlap(normClause, recognizedNorm);
    const rev = charBigramOverlap(recognizedNorm, normClause);
    const best = Math.max(fwd, rev);
    if (best > maxScore) maxScore = best;
    sum += best;
    if (best >= 0.48) matched.push(clause.slice(0, 36));
  }
  const avg = sum / clauses.length;
  // 局部单镜片段只需命中对应分句即可判为高匹配，取「最佳分句命中」与「覆盖均分」的加权值。
  const score = matched.length > 0 ? Math.max(maxScore, avg) : avg;
  return { score: Number(score.toFixed(3)), matched: matched.slice(0, 6) };
}

function extractMarkdownScriptText(contentJson: string): string | null {
  try {
    const parsed = JSON.parse(contentJson) as { format?: string; text?: string; narrationText?: string };
    if (parsed.format !== "markdown") return null;
    const text = (parsed.narrationText ?? parsed.text ?? "").trim();
    return text || null;
  } catch {
    return null;
  }
}

/**
 * 汇总同作品本轮（含授权续办源消息）的权威真实用户原话列表：
 * 直接复用 director/turn-work-scope.ts 的统一请求历史与作品边界检查（避免与字幕服务重复维护）。
 */
function resolveAuthoritativeTurnUserTexts(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  workId: string,
  options: {
    userText?: string;
    context?: RequestContext;
    activeContinuation?: ContinuationRow | null;
  } = {},
): string[] {
  const turn = resolveAuthoritativeTurnUserMessages(db, scope, workId, {
    ...(options.context?.requestId ? { requestId: options.context.requestId } : {}),
    ...(options.context?.actionSourceMessageId ? { actionSourceMessageId: options.context.actionSourceMessageId } : {}),
    ...(options.context?.target !== undefined ? { target: options.context.target } : {}),
    ...(options.activeContinuation !== undefined ? { activeContinuation: options.activeContinuation } : {}),
    fallbackToRunningRequest: !options.context?.requestId,
  });
  if (!turn.ok) return [];
  if (turn.isContinuation) return turn.messages.map(m => m.text);
  if (turn.request) {
    const dbTexts = turn.messages.map(m => m.text);
    if (options.userText !== undefined) {
      const trimmedInput = options.userText.trim();
      if (!trimmedInput) return dbTexts;
      const joinedDb = dbTexts.filter(t => t.trim().length > 0).join("\n").trim();
      if (dbTexts.length > 0 && joinedDb === trimmedInput) {
        return dbTexts;
      }
      return [options.userText];
    }
    return dbTexts;
  }
  return options.userText?.trim() ? [options.userText] : [];
}

/**
 * 解析本作品当前权威脚本基线与被取代的旧稿分句（仅查同 owner + 同会话 + 同 workId）：
 * 权威优先级：本轮/续办源用户原文独立单一明确新稿 > 作品已认可脚本 > 作品最新脚本文档 > 作品记忆台词 > explicitScriptText 兜底。
 * 模型调用参数 scriptText（explicitScriptText）绝不得覆写已存在的权威稿，防止多批压缩稿/关键词破坏唯一真稿与提交一致。
 */
export function resolveWorkScriptBaseline(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  workId: string,
  explicitScriptText?: string,
  options: {
    userText?: string;
    context?: RequestContext;
    activeContinuation?: ContinuationRow | null;
  } = {},
): WorkScriptBaseline {
  const work = getWorkRow(db, scope.ownerId, workId);
  const turnUserTexts = resolveAuthoritativeTurnUserTexts(db, scope, workId, options);
  const turnInlineScript = extractAuthoritativeTurnInlineScript(turnUserTexts);

  let currentText: string | null = turnInlineScript;
  let sourceKind: WorkScriptBaseline["sourceKind"] = currentText ? "turn_script" : "none";
  let currentArtifactId: string | null = null;
  let currentRevisionId: string | null = null;
  const extraSupersededTexts: string[] = [];

  // 1) 从作品已认可审阅项（plan/content/voice）获取权威脚本（若已被本轮明确新稿取代，则记录为旧稿以便识别旧台词）。
  if (work && work.conversation_id === scope.conversationId) {
    try {
      const creationState = parseCreationState(work);
      for (const group of creationState.groups) {
        let foundApproved = false;
        for (const item of group.items) {
          if (!item.approved || !["plan", "content", "voice"].includes(item.role)) continue;
          if (item.approved.kind === "message_text" && item.approved.text.trim()) {
            const approvedText = item.approved.text.trim();
            if (!currentText) {
              currentText = approvedText;
              sourceKind = "approved_script";
            } else {
              extraSupersededTexts.push(approvedText);
            }
            foundApproved = true;
            break;
          }
          if (item.approved.kind === "artifact_revision") {
            const revRow = stmt(db, `
              SELECT r.id, r.artifact_id, r.content_json
              FROM artifact_revisions r
              JOIN artifacts a ON a.id = r.artifact_id
              WHERE r.id = ? AND a.id = ? AND a.owner_id = ? AND a.conversation_id = ?
            `).get(item.approved.revisionId, item.approved.artifactId, scope.ownerId, scope.conversationId) as {
              id: string;
              artifact_id: string;
              content_json: string;
            } | undefined;
            if (revRow) {
              const extracted = extractMarkdownScriptText(revRow.content_json);
              if (extracted) {
                if (!currentText) {
                  currentText = extracted;
                  sourceKind = "approved_script";
                  currentArtifactId = revRow.artifact_id;
                  currentRevisionId = revRow.id;
                } else {
                  extraSupersededTexts.push(extracted);
                }
                foundApproved = true;
                break;
              }
            }
          }
        }
        if (foundApproved) break;
      }
    } catch {
      // 损坏的 creation_state 留给上层 fail-closed，不静默捏造。
    }
  }

  // 2) 扫描本作品所有文本/脚本修订，收集最新主稿与历史旧稿（用于真实检测“旧台词”）。
  const scriptRevRows = stmt(db, `
    SELECT a.id AS artifact_id, a.head_revision_id, r.id AS revision_id, r.revision_number, r.content_json
    FROM artifacts a
    JOIN artifact_revisions r ON r.artifact_id = a.id
    WHERE a.owner_id = ? AND a.conversation_id = ? AND a.work_id = ?
      AND a.kind IN ('script', 'storyboard', 'document')
    ORDER BY a.updated_at DESC, r.revision_number DESC
    LIMIT 32
  `).all(scope.ownerId, scope.conversationId, workId) as Array<{
    artifact_id: string;
    head_revision_id: string | null;
    revision_id: string;
    revision_number: number;
    content_json: string;
  }>;

  if (!currentText) {
    const headRow = scriptRevRows.find(r => r.revision_id === r.head_revision_id) ?? scriptRevRows[0];
    if (headRow) {
      const extracted = extractMarkdownScriptText(headRow.content_json);
      if (extracted) {
        currentText = extracted;
        sourceKind = "head_script";
        currentArtifactId = headRow.artifact_id;
        currentRevisionId = headRow.revision_id;
      }
    }
  }

  // 3) 若仍无文本产物，回退读取本作品 director_work_memory.dialogues。
  const mem = readWorkDirectorMemoryRow(db, scope.ownerId, scope.conversationId, workId)?.memory;
  if (!currentText && mem?.dialogues.length) {
    currentText = mem.dialogues.map(d => d.line).join("。");
    sourceKind = "work_memory";
  }

  // 4) 仅当作品及本轮均无权威稿时，才允许以调用方传入 explicitScriptText 作为最低优先级兜底。
  if (!currentText && explicitScriptText?.trim()) {
    currentText = explicitScriptText.trim();
    sourceKind = "explicit";
  }

  const currentClauses = currentText ? splitScriptClauses(currentText) : [];
  const currentNorm = currentText ? normalizeSpeechChars(currentText) : "";
  const supersededTexts: string[] = [];
  const supersededSet = new Set<string>();
  const pushSuperseded = (text: string) => {
    const norm = normalizeSpeechChars(text);
    if (!norm || norm === currentNorm || supersededSet.has(norm)) return;
    supersededSet.add(norm);
    supersededTexts.push(text);
  };
  for (const text of extraSupersededTexts) pushSuperseded(text);
  for (const row of scriptRevRows) {
    if (currentRevisionId && row.revision_id === currentRevisionId) continue;
    const text = extractMarkdownScriptText(row.content_json);
    if (!text) continue;
    pushSuperseded(text);
  }

  // 仅保留在现行脚本中被修改或删除的旧分句，避免共用开场白误报旧稿。
  const supersededOnlyClauses: string[] = [];
  const seenSupClause = new Set<string>();
  for (const oldText of supersededTexts) {
    for (const clause of splitScriptClauses(oldText)) {
      const normClause = normalizeSpeechChars(clause);
      if (!normClause || seenSupClause.has(normClause)) continue;
      const overlapWithCurrent = currentNorm ? charBigramOverlap(normClause, currentNorm) : 0;
      if (overlapWithCurrent < 0.55) {
        seenSupClause.add(normClause);
        supersededOnlyClauses.push(clause);
      }
    }
  }

  const scriptDigest = currentText ? sha256Hex(normalizeSpeechChars(currentText)).slice(0, 16) : null;
  return {
    scriptDigest,
    sourceKind,
    currentText,
    currentClauses,
    supersededTexts,
    supersededOnlyClauses,
    currentArtifactId,
    currentRevisionId,
  };
}

function classifySourceChannel(
  originKind: string | null | undefined,
  provider: string | null | undefined,
  sourceKind?: WorkReadySourceItem["sourceKind"],
): CandidateSourceChannel {
  if (provider === "flow-browser") return "flow";
  if (originKind === "library_import" || sourceKind === "library_import") return "library_import";
  if (originKind === "material_import" || sourceKind === "free_stock") return "free_stock";
  if (originKind === "upload" || originKind === "user_upload" || sourceKind === "user_upload") return "user_upload";
  if (provider || sourceKind === "production_output") return "video_model";
  return "unknown";
}

function isFlowOriginalRevision(db: AgentDatabase, revisionId: string | null, blobId: string): boolean {
  if (revisionId) {
    const byRev = stmt(db, `
      SELECT 1 FROM production_operations o
      WHERE o.output_revision_id = ?
        AND json_extract(o.spec_json, '$.kind') = 'video'
        AND json_extract(o.spec_json, '$.model.providerId') = 'flow-browser'
      LIMIT 1
    `).get(revisionId);
    if (byRev) return true;
  }
  const byBlob = stmt(db, `
    SELECT 1 FROM production_operations o
    WHERE o.output_blob_id = ?
      AND json_extract(o.spec_json, '$.kind') = 'video'
      AND json_extract(o.spec_json, '$.model.providerId') = 'flow-browser'
    LIMIT 1
  `).get(blobId);
  return Boolean(byBlob);
}

/**
 * 汇总本作品已授权的参考图、权威脚本与就绪素材基线（严格隔离同 owner + 同会话 + 同作品）。
 */
export function resolveWorkSelectionBaseline(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  scope: { ownerId: string; conversationId: string },
  workId: string,
  options: {
    explicitScriptText?: string;
    explicitReferences?: readonly InputRef[];
    userText?: string;
    context?: RequestContext;
    activeContinuation?: ContinuationRow | null;
  } = {},
): WorkSelectionBaseline {
  requireWork(db, scope.ownerId, scope.conversationId, workId);
  const script = resolveWorkScriptBaseline(db, scope, workId, options.explicitScriptText, {
    ...(options.userText !== undefined ? { userText: options.userText } : {}),
    ...(options.context ? { context: options.context } : {}),
    ...(options.activeContinuation ? { activeContinuation: options.activeContinuation } : {}),
  });
  const mem = readWorkDirectorMemoryRow(db, scope.ownerId, scope.conversationId, workId)?.memory;
  const confirmations = readWorkConfirmations(db, scope.ownerId, scope.conversationId, workId);
  const cutProjection = projectLatestWorkCut(db, scope.ownerId, scope.conversationId, workId, confirmations);
  const collected = collectWorkReadySources(
    db,
    scope.ownerId,
    scope.conversationId,
    workId,
    cutProjection.usage,
    confirmations,
    cutProjection.latestCutRows,
  );

  let continuationAllowedRevs: Set<string> | null = null;
  let continuationAllowedBlobs: Set<string> | null = null;
  if (options.activeContinuation) {
    const allowed = readContinuationAllowedAssets(db, options.activeContinuation);
    continuationAllowedRevs = new Set(allowed.revisions.map(r => r.revisionId));
    continuationAllowedBlobs = new Set([
      ...allowed.blobs.map(b => b.blobId),
      ...allowed.revisions.map(r => r.blobId).filter((id): id is string => Boolean(id)),
    ]);
  }

  const references: WorkReferenceBaselineItem[] = [];
  const staleReferences: WorkSelectionBaseline["staleReferences"] = [];
  const seenRefKey = new Set<string>();

  const tryAddReferenceRevision = (
    artifactId: string,
    revisionId: string,
    meta: { characterName: string | null; wardrobe: string | null; appearance: string | null },
  ) => {
    if (continuationAllowedRevs && !continuationAllowedRevs.has(revisionId)) return;
    const row = stmt(db, `
      SELECT a.id AS artifact_id, a.work_id, a.head_revision_id, r.id AS revision_id,
             r.revision_number, r.digest AS revision_digest, r.origin_kind, r.content_json
      FROM artifacts a
      JOIN artifact_revisions r ON r.artifact_id = a.id
      WHERE a.id = ? AND r.id = ? AND a.owner_id = ? AND a.conversation_id = ?
    `).get(artifactId, revisionId, scope.ownerId, scope.conversationId) as {
      artifact_id: string;
      work_id: string | null;
      head_revision_id: string | null;
      revision_id: string;
      revision_number: number;
      revision_digest: string;
      origin_kind: string;
      content_json: string;
    } | undefined;
    if (!row) {
      if (meta.characterName) {
        staleReferences.push({ characterName: meta.characterName, artifactId, revisionId, reason: "参考图修订不存在或不可访问" });
      }
      return;
    }
    if (row.work_id !== null && row.work_id !== workId) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "参考图属于其他作品，不能跨作品用于选镜对比。");
    }
    let content: MediaContent;
    try {
      const parsed = JSON.parse(row.content_json) as MediaContent;
      if (parsed.format !== "media" || !parsed.mimeType.startsWith("image/")) return;
      content = parsed;
    } catch {
      return;
    }
    let blob: BlobRow;
    try {
      blob = blobs.get(scope.ownerId, content.blobId);
      blobs.verify(blob);
    } catch {
      if (meta.characterName) {
        staleReferences.push({ characterName: meta.characterName, artifactId, revisionId, reason: "参考图底层文件缺失或损坏" });
      }
      return;
    }
    const staleRevision = Boolean(row.head_revision_id && row.head_revision_id !== row.revision_id);
    if (staleRevision && meta.characterName) {
      staleReferences.push({ characterName: meta.characterName, artifactId, revisionId, reason: "角色参考图已更新为新版本，当前记录指向旧修订" });
    }
    const dedupeKey = `${row.artifact_id}\0${row.revision_id}`;
    if (seenRefKey.has(dedupeKey)) return;
    seenRefKey.add(dedupeKey);
    references.push({
      referenceKey: `R${references.length + 1}`,
      characterName: meta.characterName,
      wardrobe: meta.wardrobe,
      appearance: meta.appearance,
      artifactId: row.artifact_id,
      revisionId: row.revision_id,
      revisionNumber: row.revision_number,
      blobId: blob.id,
      blobDigest: blob.digest,
      mimeType: content.mimeType,
      staleRevision,
      isLibraryImport: row.origin_kind === "library_import",
    });
  };

  // 1) 显式传入的参考图（核对 revision/blob digest 与归属）。
  for (const ref of options.explicitReferences ?? []) {
    if (ref.kind === "artifact_revision") {
      const revDigestRow = stmt(db, `
        SELECT r.digest FROM artifact_revisions r
        JOIN artifacts a ON a.id = r.artifact_id
        WHERE a.id = ? AND r.id = ? AND a.owner_id = ? AND a.conversation_id = ?
      `).get(ref.artifactId, ref.revisionId, scope.ownerId, scope.conversationId) as { digest: string } | undefined;
      tryAddReferenceRevision(ref.artifactId, ref.revisionId, { characterName: null, wardrobe: null, appearance: null });
      const added = references.at(-1);
      if (added && added.artifactId === ref.artifactId && added.revisionId === ref.revisionId) {
        const matchesDigest = ref.digest === added.blobDigest || (revDigestRow && ref.digest === revDigestRow.digest);
        if (!matchesDigest) {
          throw new AgentToolError("INVALID_INPUT", "传入参考图的 digest 与当前存储版本不一致（素材可能已变更或过期）。");
        }
      }
    } else if (ref.kind === "blob") {
      if (continuationAllowedBlobs && !continuationAllowedBlobs.has(ref.blobId)) {
        throw new AgentToolError("AUTHORIZATION_REQUIRED", "自动接续禁止引用未冻结的参考图。");
      }
      const blob = blobs.get(scope.ownerId, ref.blobId);
      if (blob.conversation_id !== scope.conversationId) {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", "参考图不属于当前会话。");
      }
      blobs.verify(blob);
      if (blob.digest !== ref.digest) {
        throw new AgentToolError("INVALID_INPUT", "传入参考图的 digest 与当前存储版本不一致。");
      }
      if (!blob.mime_type.startsWith("image/")) continue;
      if (seenRefKey.has(`blob\0${blob.id}`)) continue;
      seenRefKey.add(`blob\0${blob.id}`);
      references.push({
        referenceKey: `R${references.length + 1}`,
        characterName: null,
        wardrobe: null,
        appearance: null,
        artifactId: "",
        revisionId: "",
        revisionNumber: 1,
        blobId: blob.id,
        blobDigest: blob.digest,
        mimeType: blob.mime_type,
        staleRevision: false,
        isLibraryImport: false,
      });
    }
  }

  // 2) 作品创作记忆中登记的角色参考图。
  for (const ch of mem?.characters ?? []) {
    if (ch.referenceArtifactId && ch.referenceRevisionId) {
      tryAddReferenceRevision(ch.referenceArtifactId, ch.referenceRevisionId, {
        characterName: ch.name,
        wardrobe: ch.wardrobe,
        appearance: ch.appearance ?? null,
      });
    } else if (ch.referenceArtifactId) {
      const head = stmt(db, `
        SELECT head_revision_id FROM artifacts
        WHERE id = ? AND owner_id = ? AND conversation_id = ? AND (work_id IS NULL OR work_id = ?)
      `).get(ch.referenceArtifactId, scope.ownerId, scope.conversationId, workId) as { head_revision_id: string | null } | undefined;
      if (head?.head_revision_id) {
        tryAddReferenceRevision(ch.referenceArtifactId, head.head_revision_id, {
          characterName: ch.name,
          wardrobe: ch.wardrobe,
          appearance: ch.appearance ?? null,
        });
      }
    }
  }

  // 3) 绑定到本作品的非作品库导入图片修订（作为补充参考图，优先最新修订，控制上限；
  //    普通 library_import 仅在显式 referenceInputs / 角色记忆 / 续剪允许清单中作为参考图，不自动升格污染参考基线）。
  const workImageRows = stmt(db, `
    SELECT a.id AS artifact_id, a.head_revision_id
    FROM artifacts a
    JOIN artifact_revisions r ON r.id = a.head_revision_id
    WHERE a.owner_id = ? AND a.conversation_id = ? AND a.work_id = ? AND a.kind = 'image'
      AND a.head_revision_id IS NOT NULL
      AND r.origin_kind <> 'library_import'
    ORDER BY a.updated_at DESC
    LIMIT 6
  `).all(scope.ownerId, scope.conversationId, workId) as Array<{ artifact_id: string; head_revision_id: string }>;
  for (const row of workImageRows) {
    if (references.length >= MAX_REFERENCES_PER_INSPECT) break;
    tryAddReferenceRevision(row.artifact_id, row.head_revision_id, {
      characterName: null,
      wardrobe: null,
      appearance: null,
    });
  }

  // 4) 自动续剪允许清单中冻结的会话级导入参考图/视频（含 work_id 为空的真实 library_import），确保选镜基线与替代建议不漏项。
  const extraContinuationReadySources: WorkReadySourceItem[] = [];
  if (options.activeContinuation && continuationAllowedRevs && continuationAllowedRevs.size > 0) {
    const allowedAssets = readContinuationAllowedAssets(db, options.activeContinuation);
    for (const item of allowedAssets.revisions) {
      if (item.kind === "image" && references.length < MAX_REFERENCES_PER_INSPECT) {
        tryAddReferenceRevision(item.artifactId, item.revisionId, {
          characterName: null,
          wardrobe: null,
          appearance: null,
        });
      }
      if (
        item.kind === "video"
        && item.blobId
        && !collected.readySources.some(src => src.revisionId === item.revisionId || src.blobId === item.blobId)
      ) {
        extraContinuationReadySources.push({
          sourceKind: "library_import",
          mediaKind: "video",
          provider: null,
          artifactId: item.artifactId,
          revisionId: item.revisionId,
          blobId: item.blobId,
          durationMs: item.durationMs ?? null,
          title: item.title,
          runId: null,
          assetRole: "library_import",
        });
      }
    }
  }

  const readySources = options.activeContinuation
    ? [
        ...collected.readySources.filter(item =>
          (item.revisionId && continuationAllowedRevs?.has(item.revisionId))
          || continuationAllowedBlobs?.has(item.blobId),
        ),
        ...extraContinuationReadySources,
      ]
    : collected.readySources;

  const referenceDigests = [...new Set(references.map(r => r.blobDigest))].sort();
  const baselineFingerprint = sha256Hex(JSON.stringify({
    scriptDigest: script.scriptDigest,
    referenceDigests,
  })).slice(0, 16);

  return {
    workId,
    script,
    references,
    staleReferences,
    referenceDigests,
    readySources,
    baselineFingerprint,
  };
}

async function compressLowResJpeg(bytes: Buffer, mimeType: string): Promise<{
  dataBase64: string;
  mimeType: string;
  width: number;
  height: number;
  bytes: number;
}> {
  const resized = await resizeImage(bytes, mimeType, {
    maxWidth: LOW_RES_MAX_SIDE,
    maxHeight: LOW_RES_MAX_SIDE,
    maxBytes: LOW_RES_MAX_BYTES,
    jpegQuality: LOW_RES_JPEG_QUALITY,
  });
  if (resized) {
    return {
      dataBase64: resized.data,
      mimeType: resized.mimeType,
      width: resized.width,
      height: resized.height,
      bytes: Math.floor((resized.data.length * 3) / 4),
    };
  }
  return {
    dataBase64: bytes.toString("base64"),
    mimeType,
    width: 0,
    height: 0,
    bytes: bytes.length,
  };
}

/** 专用于角色/画面参考图（baseline.references）的清晰压缩：保留胸牌/LOGO/字样细节（<=1024px），同时维持 low_512 上下文去重隔离层级。 */
async function compressReferenceImageJpeg(bytes: Buffer, mimeType: string): Promise<{
  dataBase64: string;
  mimeType: string;
  width: number;
  height: number;
  bytes: number;
}> {
  const resized = await resizeImage(bytes, mimeType, {
    maxWidth: REF_IMAGE_MAX_SIDE,
    maxHeight: REF_IMAGE_MAX_SIDE,
    maxBytes: REF_IMAGE_MAX_BYTES,
    jpegQuality: REF_IMAGE_JPEG_QUALITY,
  });
  if (resized) {
    return {
      dataBase64: resized.data,
      mimeType: resized.mimeType,
      width: resized.width,
      height: resized.height,
      bytes: Math.floor((resized.data.length * 3) / 4),
    };
  }
  return {
    dataBase64: bytes.toString("base64"),
    mimeType,
    width: 0,
    height: 0,
    bytes: bytes.length,
  };
}

function canonicalRangesForCacheKey(ranges: readonly TimeRangeMs[] | undefined): TimeRangeMs[] | null {
  if (!ranges?.length) return null;
  const sorted = [...ranges].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const out: TimeRangeMs[] = [];
  for (const r of sorted) {
    if (!out.some(e => e.startMs === r.startMs && e.endMs === r.endMs)) {
      out.push({ startMs: r.startMs, endMs: r.endMs });
    }
  }
  return out;
}

function canonicalTimesForCacheKey(times: readonly number[] | undefined): number[] | null {
  if (!times?.length) return null;
  return [...new Set(times)].sort((a, b) => a - b);
}

/** 按不可变 blobDigest 两级缓存视频技术探测事实（内存 LRU + 磁盘 director-shot-cache），零敏感内容。 */
async function probeVideoFileCached(
  blobs: ProductionBlobs,
  blobDigest: string,
  file: string,
  options: { forceRefresh?: boolean; signal?: AbortSignal } = {},
): Promise<{ facts: VideoFileFacts; cacheHit: boolean }> {
  const cacheKey = sha256Hex(JSON.stringify({ v: 1, blobDigest }));
  const diskPath = path.join(shotCacheDir(blobs), `probe_${cacheKey}.json`);
  const validPayload = (p: CachedProbePayload | null | undefined): p is CachedProbePayload =>
    Boolean(
      p
      && p.v === 1
      && p.blobDigest === blobDigest
      && p.facts
      && typeof p.facts.videoDurationMs === "number"
      && Number.isFinite(p.facts.videoDurationMs)
      && p.facts.videoDurationMs > 0
      && typeof p.facts.width === "number"
      && typeof p.facts.height === "number",
    );

  if (!options.forceRefresh) {
    const memHit = memoryProbeCache.get(cacheKey);
    if (validPayload(memHit)) {
      lruSet(memoryProbeCache, cacheKey, memHit, MAX_MEM_PROBE_CACHE);
      return { facts: structuredClone(memHit.facts), cacheHit: true };
    }
    const diskHit = readDiskCacheJson<CachedProbePayload>(diskPath);
    if (validPayload(diskHit)) {
      lruSet(memoryProbeCache, cacheKey, diskHit, MAX_MEM_PROBE_CACHE);
      return { facts: structuredClone(diskHit.facts), cacheHit: true };
    }
  }

  const facts = await probeVideoFile(file, undefined, options.signal);
  const payload: CachedProbePayload = { v: 1, blobDigest, facts };
  lruSet(memoryProbeCache, cacheKey, payload, MAX_MEM_PROBE_CACHE);
  writeDiskCacheJson(diskPath, payload);
  return { facts: structuredClone(facts), cacheHit: false };
}

/** 非视觉外发路径（!allowCandVisual）专用的本地首尾边缘摘要两级缓存：严格隔离外发帧，仅存 32×18 边缘连续性摘要。 */
async function extractLocalEdgeVisualsCached(
  blobs: ProductionBlobs,
  blobDigest: string,
  file: string,
  facts: Pick<VideoFileFacts, "videoDurationMs" | "frameRate">,
  options: {
    authorizedRanges?: readonly TimeRangeMs[];
    suspectRangesMs?: readonly TimeRangeMs[];
    forceRefresh?: boolean;
    reusableBoundaryScan?: ReusableBoundaryScan;
    signal?: AbortSignal;
  },
): Promise<{ edgeVisuals: EdgeVisualSummary | undefined; cacheHit: boolean }> {
  const cacheKey = sha256Hex(JSON.stringify({
    v: 1,
    blobDigest,
    ranges: canonicalRangesForCacheKey(options.authorizedRanges),
    suspectRanges: canonicalRangesForCacheKey(options.suspectRangesMs),
  }));
  const diskPath = path.join(shotCacheDir(blobs), `edge_${cacheKey}.json`);

  if (!options.forceRefresh) {
    const memHit = memoryLocalEdgeCache.get(cacheKey);
    if (memHit && memHit.v === 1 && memHit.blobDigest === blobDigest) {
      lruSet(memoryLocalEdgeCache, cacheKey, memHit, MAX_MEM_LOCAL_EDGE_CACHE);
      return { edgeVisuals: memHit.edgeVisuals ? structuredClone(memHit.edgeVisuals) : undefined, cacheHit: true };
    }
    const diskHit = readDiskCacheJson<CachedLocalEdgePayload>(diskPath);
    if (diskHit && diskHit.v === 1 && diskHit.blobDigest === blobDigest && ("edgeVisuals" in diskHit)) {
      lruSet(memoryLocalEdgeCache, cacheKey, diskHit, MAX_MEM_LOCAL_EDGE_CACHE);
      return { edgeVisuals: diskHit.edgeVisuals ? structuredClone(diskHit.edgeVisuals) : undefined, cacheHit: true };
    }
  }

  const localPlan = await planShotSelectionFrames(file, facts, {
    ...(options.authorizedRanges?.length ? { authorizedRanges: options.authorizedRanges } : {}),
    ...(options.suspectRangesMs?.length ? { suspectRangesMs: options.suspectRangesMs } : {}),
    ...(!options.forceRefresh && !options.authorizedRanges?.length && options.reusableBoundaryScan
      ? { reusableBoundaryScan: options.reusableBoundaryScan, blobDigest }
      : {}),
    maxFrames: 2,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const payload: CachedLocalEdgePayload = {
    v: 1,
    blobDigest,
    edgeVisuals: localPlan.edgeVisuals ?? null,
  };
  lruSet(memoryLocalEdgeCache, cacheKey, payload, MAX_MEM_LOCAL_EDGE_CACHE);
  writeDiskCacheJson(diskPath, payload);
  return { edgeVisuals: localPlan.edgeVisuals, cacheHit: false };
}

async function extractLowResKeyframesCached(
  blobs: ProductionBlobs,
  blobDigest: string,
  file: string,
  facts: Pick<VideoFileFacts, "videoDurationMs" | "frameRate">,
  options: {
    authorizedRanges?: readonly TimeRangeMs[];
    /** 仅允许抽取这些精确时刻（如“只看第10秒”），严禁自动采样任何其它时刻。 */
    explicitOnlyTimesMs?: readonly number[];
    /** 与 authorizedRanges 并存时的额外合法单点时刻。 */
    explicitTimesMs?: readonly number[];
    suspectRangesMs?: readonly TimeRangeMs[];
    suspectTimesMs?: readonly number[];
    preferredTimesMs?: readonly number[];
    maxFrames: number;
    forceRefresh?: boolean;
    /** 仅限同次单候选处理的瞬态边界扫描交接，绝不参与 cacheKey 或写入缓存。 */
    reusableBoundaryScan?: ReusableBoundaryScan;
    signal?: AbortSignal;
  },
): Promise<{ payload: CachedKeyframePayload; cacheHit: boolean }> {
  const preferredTimes = options.preferredTimesMs?.length
    ? canonicalTimesForCacheKey(options.preferredTimesMs)
    : undefined;
  const keyRaw = JSON.stringify({
    v: 4,
    blobDigest,
    ranges: canonicalRangesForCacheKey(options.authorizedRanges),
    explicitOnly: canonicalTimesForCacheKey(options.explicitOnlyTimesMs),
    explicit: canonicalTimesForCacheKey(options.explicitTimesMs),
    suspectRanges: canonicalRangesForCacheKey(options.suspectRangesMs),
    suspectTimes: canonicalTimesForCacheKey(options.suspectTimesMs),
    ...(preferredTimes?.length ? { preferredTimes } : {}),
    maxFrames: options.maxFrames,
  });
  const cacheKey = sha256Hex(keyRaw);
  const diskPath = path.join(shotCacheDir(blobs), `kf_${cacheKey}.json`);

  if (!options.forceRefresh) {
    const memHit = memoryKeyframeCache.get(cacheKey);
    if (memHit && memHit.blobDigest === blobDigest) {
      lruSet(memoryKeyframeCache, cacheKey, memHit, MAX_MEM_KEYFRAME_CACHE);
      return { payload: memHit, cacheHit: true };
    }
    const diskHit = readDiskCacheJson<CachedKeyframePayload>(diskPath);
    if (diskHit && diskHit.blobDigest === blobDigest && Array.isArray(diskHit.frames) && diskHit.frames.length > 0) {
      lruSet(memoryKeyframeCache, cacheKey, diskHit, MAX_MEM_KEYFRAME_CACHE);
      return { payload: diskHit, cacheHit: true };
    }
  }

  let plan: ShotSelectionFramePlan;
  if (options.explicitOnlyTimesMs?.length) {
    const lastFrameMs = facts.frameRate
      ? Math.max(0, Math.floor((Math.round((facts.videoDurationMs * facts.frameRate) / 1000) - 1) * 1000 / facts.frameRate))
      : Math.max(0, facts.videoDurationMs - 40);
    const validTimes: number[] = [];
    for (const rawT of options.explicitOnlyTimesMs) {
      if (rawT < 0 || rawT >= facts.videoDurationMs) {
        throw new AgentToolError("INVALID_INPUT", `指定时间点 ${rawT}ms 超出视频实际时长（${facts.videoDurationMs}ms），严禁改抽其它时刻。`);
      }
      const clamped = Math.min(rawT, lastFrameMs);
      if (!validTimes.includes(clamped)) validTimes.push(clamped);
    }
    validTimes.sort((a, b) => a - b);
    const bounded = validTimes.slice(0, Math.max(1, Math.min(8, options.maxFrames)));
    plan = {
      frames: bounded.map(t => ({
        timeMs: t,
        role: "explicit",
        reason: "本轮授权单点时刻",
        luma: 0,
      })),
      clampedRanges: bounded.map(t => ({ startMs: t, endMs: t })),
      detectedShotCount: 1,
      suspectCount: 0,
      deduplicatedCount: 0,
      scannedFrameCount: bounded.length,
    };
  } else {
    // 范围自动抽帧遵循查看授权区间 [startMs, endMs]（不超授权）；若同时存在范围外独立精确点，分离后校验时长再并入，
    // 并在调用 extractVideoFrames 前用 isTimeInVisualAuthBounds 统一门禁过滤。
    const inRangeExplicitTimes: number[] = [];
    const standaloneExplicitTimes: number[] = [];
    for (const pt of options.explicitTimesMs ?? []) {
      if (pt < 0 || pt >= facts.videoDurationMs) {
        throw new AgentToolError("INVALID_INPUT", `指定时间点 ${pt}ms 超出视频实际时长（${facts.videoDurationMs}ms），严禁改抽其它时刻。`);
      }
      if (!options.authorizedRanges?.length || options.authorizedRanges.some(r => pt >= r.startMs && pt <= r.endMs)) {
        inRangeExplicitTimes.push(pt);
      } else {
        standaloneExplicitTimes.push(pt);
      }
    }
    plan = await planShotSelectionFrames(file, facts, {
      ...(options.authorizedRanges?.length ? { authorizedRanges: options.authorizedRanges } : {}),
      ...(inRangeExplicitTimes.length ? { explicitTimesMs: inRangeExplicitTimes } : {}),
      ...(options.suspectRangesMs?.length ? { suspectRangesMs: options.suspectRangesMs } : {}),
      ...(options.suspectTimesMs?.length ? { suspectTimesMs: options.suspectTimesMs } : {}),
      ...(options.preferredTimesMs?.length ? { preferredTimesMs: options.preferredTimesMs } : {}),
      ...(!options.forceRefresh && !options.authorizedRanges?.length && !inRangeExplicitTimes.length && options.reusableBoundaryScan
        ? { reusableBoundaryScan: options.reusableBoundaryScan, blobDigest }
        : {}),
      maxFrames: options.maxFrames,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (standaloneExplicitTimes.length > 0) {
      const existingTimes = new Set(plan.frames.map(f => f.timeMs));
      const added = standaloneExplicitTimes
        .filter(t => !existingTimes.has(t))
        .map(t => ({ timeMs: t, role: "explicit" as const, reason: "本轮授权独立精确时刻", luma: 0 }));
      if (added.length > 0) {
        const merged = [...plan.frames, ...added].sort((a, b) => a.timeMs - b.timeMs);
        plan = { ...plan, frames: merged };
      }
    }
    if (options.authorizedRanges?.length || options.explicitTimesMs?.length) {
      const hasRanges = Boolean(options.authorizedRanges?.length);
      const gatedFrames = plan.frames
        .filter(f =>
          isTimeInVisualAuthBounds(f.timeMs, {
            authorizedRangesMs: options.authorizedRanges,
            authorizedTimesMs: options.explicitTimesMs,
          }),
        )
        .map(f => {
          if (!f.dedupVerifiedTimesMs?.length) return f;
          if (!hasRanges) {
            const { dedupVerifiedTimesMs: _drop, ...rest } = f;
            return rest;
          }
          const filteredDedup = f.dedupVerifiedTimesMs.filter(dt =>
            isTimeInVisualAuthBounds(dt, {
              authorizedRangesMs: options.authorizedRanges,
              authorizedTimesMs: options.explicitTimesMs,
            }),
          );
          if (filteredDedup.length === f.dedupVerifiedTimesMs.length) return f;
          const { dedupVerifiedTimesMs: _drop, ...rest } = f;
          return filteredDedup.length ? { ...rest, dedupVerifiedTimesMs: filteredDedup } : rest;
        });
      plan = { ...plan, frames: gatedFrames };
    }
  }

  const times = plan.frames.map(f => f.timeMs);
  const rawFrames = await extractVideoFrames(file, times, options.signal, "poster");
  const compressedFrames: CachedKeyframePayload["frames"] = [];
  for (let i = 0; i < rawFrames.length; i++) {
    if (options.signal?.aborted) throw createAbortError(options.signal);
    const meta = plan.frames[i]!;
    const raw = rawFrames[i]!;
    const compact = await compressLowResJpeg(raw, "image/jpeg");
    const dedupVerifiedTimesMs = sanitizeDedupVerifiedTimesMs(
      meta.dedupVerifiedTimesMs,
      meta.timeMs,
      dt => dt < facts.videoDurationMs,
    );
    compressedFrames.push({
      timeMs: meta.timeMs,
      role: meta.role,
      reason: meta.reason,
      ...(meta.shotIndex !== undefined ? { shotIndex: meta.shotIndex } : {}),
      ...(meta.shotWindowMs ? { shotWindowMs: { startMs: meta.shotWindowMs.startMs, endMs: meta.shotWindowMs.endMs } } : {}),
      frameDigest: sha256Hex(Buffer.from(compact.dataBase64, "base64")).slice(0, 16),
      width: compact.width,
      height: compact.height,
      bytes: compact.bytes,
      mimeType: compact.mimeType,
      dataBase64: compact.dataBase64,
      ...(dedupVerifiedTimesMs ? { dedupVerifiedTimesMs } : {}),
    });
  }

  const payload: CachedKeyframePayload = {
    blobDigest,
    plan,
    frames: compressedFrames,
  };
  lruSet(memoryKeyframeCache, cacheKey, payload, MAX_MEM_KEYFRAME_CACHE);
  writeDiskCacheJson(diskPath, payload);
  return { payload, cacheHit: false };
}

function readCachedAsrWords(blobs: ProductionBlobs, blobDigest: string, audioLeadMs: number): CachedAsrPayload | null {
  const key = asrCacheKey(blobDigest, audioLeadMs);
  const mem = memoryAsrCache.get(key);
  if (mem) return mem;
  const disk = readDiskCacheJson<CachedAsrPayload>(path.join(shotCacheDir(blobs), `asr_${key}.json`));
  if (disk && disk.blobDigest === blobDigest && Array.isArray(disk.words)) {
    lruSet(memoryAsrCache, key, disk, MAX_MEM_ASR_CACHE);
    return disk;
  }
  return null;
}

function writeCachedAsrWords(blobs: ProductionBlobs, payload: CachedAsrPayload): void {
  const key = asrCacheKey(payload.blobDigest, payload.audioLeadMs);
  lruSet(memoryAsrCache, key, payload, MAX_MEM_ASR_CACHE);
  writeDiskCacheJson(path.join(shotCacheDir(blobs), `asr_${key}.json`), payload);
}

interface ResolvedCandidateAsset {
  ref: InputRef;
  artifactId: string | null;
  revisionId: string | null;
  revisionNumber: number | null;
  headRevisionId: string | null;
  originKind: string | null;
  provider: string | null;
  sourceChannel: CandidateSourceChannel;
  mediaKind: "video" | "image";
  mimeType: string;
  blob: BlobRow;
  content: MediaContent | null;
  staleRevision: boolean;
  isLibraryImport: boolean;
  isMainTarget: boolean;
}

function resolveCandidateAsset(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  scope: { ownerId: string; conversationId: string },
  workId: string,
  ref: InputRef,
  options: {
    activeContinuation?: ContinuationRow | null;
    continuationAllowedRevs?: Set<string> | null;
    continuationAllowedBlobs?: Set<string> | null;
    boundTargetArtifactId?: string | null;
    candidateAuth?: CandidateAuthResolver;
  },
): ResolvedCandidateAsset {
  if (ref.kind === "artifact_revision") {
    if (options.continuationAllowedRevs && !options.continuationAllowedRevs.has(ref.revisionId)) {
      throw new AgentToolError("AUTHORIZATION_REQUIRED", "该候选修订不在本次自动接续的允许清单内，不能用于选镜或混剪。");
    }
    const row = stmt(db, `
      SELECT a.id AS artifact_id, a.work_id, a.head_revision_id, a.kind,
             r.id AS revision_id, r.revision_number, r.digest AS revision_digest, r.origin_kind, r.content_json, r.run_id
      FROM artifacts a
      JOIN artifact_revisions r ON r.artifact_id = a.id
      WHERE a.id = ? AND r.id = ? AND a.owner_id = ? AND a.conversation_id = ?
    `).get(ref.artifactId, ref.revisionId, scope.ownerId, scope.conversationId) as {
      artifact_id: string;
      work_id: string | null;
      head_revision_id: string | null;
      kind: string;
      revision_id: string;
      revision_number: number;
      revision_digest: string;
      origin_kind: string;
      content_json: string;
      run_id: string | null;
    } | undefined;
    if (!row) {
      throw new AgentToolError("NOT_FOUND", "候选素材修订不存在或不属于当前会话。");
    }
    const auth = options.candidateAuth?.(row.artifact_id, row.revision_id);
    const allowCandidateScope = Boolean(auth?.isApprovedCandidate && (auth.visualAllowed || auth.transcriptAllowed));
    if (row.work_id !== null && row.work_id !== workId && !allowCandidateScope) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "候选素材属于其他作品，不能跨作品用于当前选镜。");
    }
    let content: MediaContent;
    try {
      const parsed = JSON.parse(row.content_json) as MediaContent;
      if (parsed.format !== "media") {
        throw new AgentToolError("INVALID_INPUT", "选镜候选必须是视频或图片媒体修订。");
      }
      content = parsed;
    } catch (err) {
      if (err instanceof AgentToolError) throw err;
      throw new AgentToolError("TEMPORARILY_UNAVAILABLE", "候选素材内容记录损坏，无法核实选镜候选。");
    }
    const isVideo = ALLOWED_VIDEO_MIMES.has(content.mimeType);
    const isImage = content.mimeType.startsWith("image/");
    if (!isVideo && !isImage) {
      throw new AgentToolError("INVALID_INPUT", "选镜候选仅支持视频（MP4/WebM/MOV）或图片素材。");
    }
    const blob = blobs.get(scope.ownerId, content.blobId);
    if (blob.conversation_id !== scope.conversationId) {
      const linked = stmt(db, "SELECT 1 FROM revision_blob_links WHERE revision_id = ? AND blob_id = ? LIMIT 1")
        .get(row.revision_id, blob.id);
      if (!linked) throw new AgentToolError("NOT_FOUND", "候选媒体底层文件不属于当前会话。");
    }
    blobs.verify(blob);
    if (ref.digest && ref.digest !== row.revision_digest && ref.digest !== blob.digest) {
      throw new AgentToolError("INVALID_INPUT", "候选素材的 digest 与当前存储版本不一致（素材可能已变更或过期）。");
    }
    const opMeta = row.run_id
      ? stmt(db, `
          SELECT json_extract(spec_json, '$.model.providerId') AS provider_id
          FROM production_operations
          WHERE run_id = ? AND (output_revision_id = ? OR output_blob_id = ?)
          LIMIT 1
        `).get(row.run_id, row.revision_id, blob.id) as { provider_id: string | null } | undefined
      : undefined;
    const provider = opMeta?.provider_id ?? null;
    return {
      ref: { kind: "artifact_revision", artifactId: row.artifact_id, revisionId: row.revision_id, digest: row.revision_digest },
      artifactId: row.artifact_id,
      revisionId: row.revision_id,
      revisionNumber: row.revision_number,
      headRevisionId: row.head_revision_id,
      originKind: row.origin_kind,
      provider,
      sourceChannel: classifySourceChannel(row.origin_kind, provider),
      mediaKind: isVideo ? "video" : "image",
      mimeType: content.mimeType,
      blob,
      content,
      staleRevision: Boolean(row.head_revision_id && row.head_revision_id !== row.revision_id),
      isLibraryImport: row.origin_kind === "library_import",
      isMainTarget: Boolean(options.boundTargetArtifactId && options.boundTargetArtifactId === row.artifact_id),
    };
  }

  // Blob 引用（如免费素材导入或直传 blob）
  if (ref.kind !== "blob") {
    throw new AgentToolError("INVALID_INPUT", "选镜候选仅支持 artifact_revision 或 blob 媒体引用。");
  }
  if (options.continuationAllowedBlobs && !options.continuationAllowedBlobs.has(ref.blobId)) {
    throw new AgentToolError("AUTHORIZATION_REQUIRED", "该候选文件不在本次自动接续的允许清单内，不能用于选镜或混剪。");
  }
  const blob = blobs.get(scope.ownerId, ref.blobId);
  if (blob.conversation_id !== scope.conversationId) {
    throw new AgentToolError("TARGET_SCOPE_MISMATCH", "候选媒体不属于当前会话。");
  }
  blobs.verify(blob);
  if (ref.digest && blob.digest !== ref.digest) {
    throw new AgentToolError("INVALID_INPUT", "候选媒体的 digest 与当前存储版本不一致。");
  }
  const isVideo = ALLOWED_VIDEO_MIMES.has(blob.mime_type);
  const isImage = blob.mime_type.startsWith("image/");
  if (!isVideo && !isImage) {
    throw new AgentToolError("INVALID_INPUT", "选镜候选仅支持视频或图片素材。");
  }
  const matSource = stmt(
    db,
    "SELECT json_extract(sources_json, '$[0].provider') AS provider FROM material_blob_sources WHERE blob_id = ? LIMIT 1",
  ).get(blob.id) as { provider: string | null } | undefined;
  return {
    ref: { kind: "blob", blobId: blob.id, digest: blob.digest },
    artifactId: null,
    revisionId: null,
    revisionNumber: null,
    headRevisionId: null,
    originKind: matSource ? "material_import" : null,
    provider: matSource?.provider ?? null,
    sourceChannel: matSource ? "free_stock" : classifySourceChannel(null, null),
    mediaKind: isVideo ? "video" : "image",
    mimeType: blob.mime_type,
    blob,
    content: null,
    staleRevision: false,
    isLibraryImport: false,
    isMainTarget: false,
  };
}

function evaluateDialogueAgainstScript(
  words: readonly SpeechBoundary[],
  script: WorkScriptBaseline,
  speechRanges: readonly TimeRangeMs[],
  exposeTranscript: boolean,
  sourceKind: CandidateDialogueEvidence["sourceKind"],
): {
  evidence: CandidateDialogueEvidence;
  suspectRangesMs: TimeRangeMs[];
  transcriptExposed: boolean;
  transcriptRangesMs: TimeRangeMs[];
} {
  const inScope = speechRanges.length > 0
    ? words.filter(w => w.durationMs > 0 && overlapsAnyRange(w.offsetMs, w.offsetMs + w.durationMs, speechRanges))
    : [...words];
  if (inScope.length === 0) {
    return {
      evidence: {
        status: "no_speech",
        sourceKind,
        currentScriptOverlap: 0,
        staleScriptOverlap: 0,
        matchedCurrentClauses: [],
        matchedStaleClauses: [],
        note: "当前授权范围内未检测到有效对白词界。",
      },
      suspectRangesMs: [],
      transcriptExposed: false,
      transcriptRangesMs: [],
    };
  }

  const recognizedNorm = normalizeSpeechChars(joinSpeechWords(inScope));
  const curMatch = computeTextVsClausesOverlap(recognizedNorm, script.currentClauses);
  const staleMatch = computeTextVsClausesOverlap(recognizedNorm, script.supersededOnlyClauses);

  let status: DirectorShotEvidenceReceiptSummary["dialogueStatus"] = "verified_match";
  let note = "口播词界与现行脚本分句高度一致（模型未听音，仅核对文本与词界）。";
  const suspectRangesMs: TimeRangeMs[] = [];

  if (script.currentClauses.length === 0) {
    status = "skipped";
    note = "本作品暂无可对照的脚本文稿，仅返回已授权词界与分段供核对。";
  } else if (staleMatch.score >= 0.55 && staleMatch.score >= curMatch.score + 0.18) {
    status = "stale_script_match";
    note = "实测口播对白匹配本作品历史旧稿分句而非当前现行脚本（旧台词风险），应替换为现行台词镜头或补拍。";
    suspectRangesMs.push({
      startMs: inScope[0]!.offsetMs,
      endMs: inScope.at(-1)!.offsetMs + inScope.at(-1)!.durationMs,
    });
  } else if (curMatch.score < 0.42) {
    status = "mismatch";
    note = "实测口播对白与当前现行脚本匹配度偏低，请核对是否错段、错稿或应改作空镜/替换。";
    suspectRangesMs.push({
      startMs: inScope[0]!.offsetMs,
      endMs: inScope.at(-1)!.offsetMs + inScope.at(-1)!.durationMs,
    });
  }

  const bounded = exposeTranscript ? buildBoundedSpeechSummaries(inScope) : null;
  const usableWindowsMs: TimeRangeMs[] = bounded?.segments.length
    ? bounded.segments.map(s => ({ startMs: s.startMs, endMs: s.endMs }))
    : [{ startMs: inScope[0]!.offsetMs, endMs: inScope.at(-1)!.offsetMs + inScope.at(-1)!.durationMs }];
  // 仅按实际向模型披露的文本分段并受授权范围钳制后记录对白时段（不存原文、不扩大授权）。
  const rawExposedRanges = exposeTranscript && bounded?.segments.length
    ? bounded.segments.map(s => ({ startMs: s.startMs, endMs: s.endMs }))
    : [];
  const transcriptRangesMs = rawExposedRanges.length > 0
    ? (normalizeShotTimeRanges(
        speechRanges.length > 0
          ? rawExposedRanges.flatMap(r => intersectRanges(r, speechRanges))
          : rawExposedRanges,
      ) ?? [])
    : [];

  return {
    evidence: {
      status,
      sourceKind,
      currentScriptOverlap: curMatch.score,
      staleScriptOverlap: staleMatch.score,
      matchedCurrentClauses: exposeTranscript ? curMatch.matched : [],
      matchedStaleClauses: exposeTranscript ? staleMatch.matched : [],
      ...(bounded ? { segments: bounded.segments } : {}),
      usableWindowsMs,
      note,
    },
    suspectRangesMs,
    transcriptExposed: transcriptRangesMs.length > 0,
    transcriptRangesMs,
  };
}

/**
 * 在 read_artifact 真实向模型返回视频关键帧或参考图后，记录不可伪造的服务端取帧收据，
 * 使 read_artifact 与 inspect_shot_candidates 共享同一选镜验证闭环（初剪与授权续剪均生效）。
 */
export function recordVisualReadReceipt(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  now: string,
  context: ShotReadContext,
  params: {
    workId: string;
    artifactId: string;
    revisionId: string;
    revisionNumber: number;
    blobId: string;
    blobDigest: string;
    mediaKind: "video" | "image";
    sampledFrames: SampledKeyframeReceiptEntry[];
    authorizedRangesMs: TimeRangeMs[] | null;
    authorizedTimesMs?: number[] | null;
    visualAuthMode?: DirectorShotVisualAuthMode;
    authScope?: string;
    sourceWindowMs?: TimeRangeMs;
    usage?: DirectorShotUsagePurpose;
    /** 若为 false 表示仅记录取样未实际送达模型，绝不补造 sentAt。 */
    framesDeliveredToModel?: boolean;
    deduplicatedCount?: number;
    suspectCount?: number;
    durationMs: number | null;
    hasAudio?: boolean;
    activeContinuation?: ContinuationRow | null;
  },
): ShotEvidenceReceipt {
  if (params.usage !== undefined && !VALID_SHOT_USAGE_PURPOSES.has(params.usage)) {
    throw new AgentToolError("INVALID_INPUT", `recordVisualReadReceipt.usage 包含不支持的用途：${String(params.usage)}。`);
  }
  const scope = { ownerId: context.actorId, conversationId: context.conversationId };
  const baseline = resolveWorkSelectionBaseline(db, blobs, scope, params.workId, {
    context,
    ...(params.activeContinuation ? { activeContinuation: params.activeContinuation } : {}),
  });
  const hasExplicitPerFrameSentAt = params.sampledFrames.some(f => Boolean(f.sentAt?.trim()));
  const allowCompatWholeStamp = params.framesDeliveredToModel !== false && !hasExplicitPerFrameSentAt;
  const preStampedFrames: SampledKeyframeReceiptEntry[] = params.sampledFrames.map(f => {
    const sentAt = f.sentAt?.trim() || (allowCompatWholeStamp ? now : undefined);
    return {
      ...f,
      ...(sentAt ? { sentAt } : {}),
      ...(params.authScope && !f.authScope ? { authScope: params.authScope } : {}),
    };
  });
  const visualSent = preStampedFrames.some(f => Boolean(f.frameDigest?.trim()) && Boolean(f.sentAt?.trim()));
  const normalizedRanges = normalizeShotTimeRanges(params.authorizedRangesMs);
  const normalizedTimes = normalizeShotTimesMs(params.authorizedTimesMs);
  const visualAuthMode = resolveEffectiveVisualAuthMode(visualSent, {
    ...(params.visualAuthMode !== undefined ? { visualAuthMode: params.visualAuthMode } : {}),
    authorizedRangesMs: normalizedRanges ?? params.authorizedRangesMs,
    ...(normalizedTimes !== undefined ? { authorizedTimesMs: normalizedTimes } : params.authorizedTimesMs !== undefined ? { authorizedTimesMs: params.authorizedTimesMs } : {}),
  });
  const effectiveRangesMs = visualAuthMode === "none"
    ? null
    : normalizedRanges !== undefined
      ? normalizedRanges
      : visualAuthMode === "ranges"
        ? []
        : null;
  const effectiveTimesMs = visualAuthMode === "none"
    ? undefined
    : normalizedTimes !== undefined
      ? normalizedTimes
      : visualAuthMode === "points"
        ? []
        : undefined;
  // read_artifact 单点/显式抽帧（explicit 或 points 模式）绝不保留 dedupVerifiedTimesMs；仅范围/全片去重采样保留受授权校验的同镜去重时刻。
  const receiptAuthView = {
    visualAuthMode,
    authorizedRangesMs: effectiveRangesMs,
    authorizedTimesMs: effectiveTimesMs ?? null,
  };
  const allowDedupInReceipt = visualAuthMode === "full" || visualAuthMode === "ranges";
  const stampedFrames: SampledKeyframeReceiptEntry[] = preStampedFrames.map(f => {
    const { dedupVerifiedTimesMs: rawDedup, ...frameRest } = f;
    const canKeepDedup = allowDedupInReceipt
      && f.role !== "explicit"
      && Boolean(f.frameDigest?.trim())
      && Boolean(f.sentAt?.trim())
      && isFrameTimeWithinReceiptAuth(f.timeMs, receiptAuthView);
    const dedup = canKeepDedup
      ? sanitizeDedupVerifiedTimesMs(
          rawDedup,
          f.timeMs,
          dt => (params.durationMs === null || dt < params.durationMs) && isFrameTimeWithinReceiptAuth(dt, receiptAuthView),
        )
      : undefined;
    return {
      ...frameRest,
      ...(dedup ? { dedupVerifiedTimesMs: dedup } : {}),
    };
  });
  const timesMs = stampedFrames.map(f => f.timeMs);
  const frameDigests = stampedFrames.map(f => f.frameDigest);
  // 缺省走 visual_read（保留获准 read_artifact 真帧选镜兼容）；但若读取目标本身就是当前作品参考图，则按真实范围归为 reference 防止参考图收据越权当选镜。
  const isWorkReferenceImage = params.mediaKind === "image"
    && baseline.references.some(r =>
      r.blobDigest === params.blobDigest
      || (Boolean(params.revisionId) && r.revisionId === params.revisionId),
    );
  const usage: DirectorShotUsagePurpose = params.usage ?? (isWorkReferenceImage ? "reference" : "visual_read");
  const sourceWindowMs = normalizeShotTimeRange(params.sourceWindowMs);
  const receiptId = mintReceiptId({
    ownerId: scope.ownerId,
    conversationId: scope.conversationId,
    workId: params.workId,
    blobDigest: params.blobDigest,
    revisionId: params.revisionId,
    frameDigests,
    timesMs,
    visualSentToModel: visualSent,
    scriptDigest: baseline.script.scriptDigest,
    referenceDigests: baseline.referenceDigests,
    visualAuthMode,
    authorizedRangesMs: effectiveRangesMs,
    authorizedTimesMs: effectiveTimesMs ?? null,
    usage,
  });
  const receipt: ShotEvidenceReceipt = {
    receiptId,
    workId: params.workId,
    artifactId: params.artifactId,
    revisionId: params.revisionId,
    revisionNumber: params.revisionNumber,
    blobId: params.blobId,
    blobDigest: params.blobDigest,
    mediaKind: params.mediaKind,
    inspectedAt: now,
    visualSentToModel: visualSent,
    transcriptExposed: false,
    visualAuthMode,
    authorizedRangesMs: effectiveRangesMs,
    ...(effectiveTimesMs !== undefined ? { authorizedTimesMs: effectiveTimesMs } : {}),
    ...(params.authScope ? { authScope: params.authScope } : {}),
    ...(sourceWindowMs ? { sourceWindowMs } : {}),
    usage,
    sampledFrames: stampedFrames,
    deduplicatedCount: params.deduplicatedCount ?? 0,
    suspectCount: params.suspectCount ?? 0,
    referenceDigests: baseline.referenceDigests,
    scriptDigest: baseline.script.scriptDigest,
    dialogueStatus: "skipped",
    localSignals: {
      blackCount: 0,
      freezeCount: 0,
      repeatedCount: 0,
      avRiskCount: 0,
      shotBoundaryCount: 0,
      hasAudio: Boolean(params.hasAudio),
      durationMs: params.durationMs,
    },
  };
  saveWorkReceipt(db, blobs, now, { ...scope, workId: params.workId }, receipt, context.pendingShotReceipts);
  return receipt;
}

function resolveExistingGatewayRequestId(
  db: AgentDatabase,
  ownerId: string,
  requestId: string | null | undefined,
): string | undefined {
  if (!requestId) return undefined;
  const row = stmt(db, "SELECT 1 FROM requests WHERE id = ? AND owner_id = ? LIMIT 1").get(requestId, ownerId);
  return row ? requestId : undefined;
}

export interface UploadAttachmentScope {
  active: boolean;
  restrictVisualToUploads: boolean;
  subsetRestricted: boolean;
  hasExplicitNonUploadTarget: boolean;
  revisionIds: Set<string>;
  videoRevisionIds: Set<string>;
  rawUploadCount: number;
  rawVideoUploadCount: number;
  verificationIncomplete: boolean;
}

/**
 * 确定性校验当前消息挂载的 uploads_json 精确修订集合（零自然语言句法正则）：
 * - 损坏或结构非法的 uploads_json 一律 fail-closed 抛 TARGET_SCOPE_MISMATCH；
 * - 核对每个挂载项对应的 origin_kind='user_upload' 修订归属当前 owner/会话/作品。
 */
export function resolveAttachedUploadScope(
  db: AgentDatabase,
  context: RequestContext,
  workId: string | null,
  _userText: string,
): UploadAttachmentScope {
  const empty: UploadAttachmentScope = {
    active: false,
    restrictVisualToUploads: false,
    subsetRestricted: false,
    hasExplicitNonUploadTarget: false,
    revisionIds: new Set<string>(),
    videoRevisionIds: new Set<string>(),
    rawUploadCount: 0,
    rawVideoUploadCount: 0,
    verificationIncomplete: false,
  };
  const msg = getMessageRow(db, context.actorId, context.actionSourceMessageId);
  const validUserMsg = Boolean(msg && msg.conversation_id === context.conversationId && msg.role === "user");

  let parsed: unknown[] | null = null;
  if (validUserMsg && msg!.uploads_json) {
    let raw: unknown;
    try {
      raw = JSON.parse(msg!.uploads_json);
    } catch {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前消息的上传记录损坏，无法核实上传访问范围，已拒绝核验。");
    }
    if (!Array.isArray(raw)) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前消息的上传记录格式无效，无法核实上传访问范围，已拒绝核验。");
    }
    parsed = raw;
  }

  const rawUploadCount = parsed?.length ?? 0;
  if (!validUserMsg || rawUploadCount === 0) {
    return empty;
  }

  const revisionIds = new Set<string>();
  const videoRevisionIds = new Set<string>();
  let rawVideoUploadCount = 0;
  let verificationIncomplete = false;
  for (const item of parsed as Array<{ source?: { artifactId?: unknown; revisionId?: unknown }; mimeType?: unknown }>) {
    const artifactId = item?.source?.artifactId;
    const revisionId = item?.source?.revisionId;
    const declaredMime = typeof item?.mimeType === "string" ? item.mimeType : "";
    const declaredNonVideo = declaredMime.startsWith("image/") || declaredMime.startsWith("audio/");
    if (typeof artifactId !== "string" || !artifactId || typeof revisionId !== "string" || !revisionId) {
      verificationIncomplete = true;
      if (!declaredNonVideo) rawVideoUploadCount += 1;
      continue;
    }
    const verified = (workId !== null
      ? stmt(db, `
          SELECT a.kind AS artifact_kind
          FROM artifact_revisions r
          JOIN artifacts a ON a.id = r.artifact_id
          WHERE r.id = ? AND r.artifact_id = ? AND r.origin_kind = 'user_upload'
            AND a.owner_id = ? AND a.conversation_id = ?
            AND (a.work_id IS NULL OR a.work_id = ?)
          LIMIT 1
        `).get(revisionId, artifactId, context.actorId, context.conversationId, workId)
      : stmt(db, `
          SELECT a.kind AS artifact_kind
          FROM artifact_revisions r
          JOIN artifacts a ON a.id = r.artifact_id
          WHERE r.id = ? AND r.artifact_id = ? AND r.origin_kind = 'user_upload'
            AND a.owner_id = ? AND a.conversation_id = ?
          LIMIT 1
        `).get(revisionId, artifactId, context.actorId, context.conversationId)) as { artifact_kind: string } | undefined;
    if (verified) {
      revisionIds.add(revisionId);
      if (verified.artifact_kind === "video") {
        videoRevisionIds.add(revisionId);
        rawVideoUploadCount += 1;
      }
    } else {
      verificationIncomplete = true;
      if (!declaredNonVideo) rawVideoUploadCount += 1;
    }
  }

  return {
    active: revisionIds.size > 0 && !verificationIncomplete,
    restrictVisualToUploads: false,
    subsetRestricted: false,
    hasExplicitNonUploadTarget: false,
    revisionIds,
    videoRevisionIds,
    rawUploadCount,
    rawVideoUploadCount,
    verificationIncomplete,
  };
}

/** 供 read_artifact 与选镜共用的上传视觉准入判定，防止直接读取绕过精确修订、核验不全、多源子集与时间歧义护栏。 */
export function checkUploadVisualAccess(params: {
  uploadScope: UploadAttachmentScope;
  revisionId: string;
  isLibraryImport: boolean;
  selectedViaPicker: boolean;
  isBoundMainTarget: boolean;
  hasBoundOtherTarget: boolean;
  hasTimeConstraint: boolean;
}): { allowed: true } | { allowed: false; message: string } {
  const {
    uploadScope,
    revisionId,
    isLibraryImport,
    selectedViaPicker,
    isBoundMainTarget,
    hasBoundOtherTarget,
    hasTimeConstraint,
  } = params;
  const attachedViaUpload = !isLibraryImport
    && uploadScope.active
    && !uploadScope.verificationIncomplete
    && uploadScope.revisionIds.has(revisionId);

  if (uploadScope.restrictVisualToUploads) {
    if (uploadScope.verificationIncomplete) {
      return {
        allowed: false,
        message: "本轮仅授权查看上传片段关键帧，但上传来源核验失败或不完整，已保守拒绝外发画面。",
      };
    }
    if (!attachedViaUpload && !selectedViaPicker) {
      return {
        allowed: false,
        message: "本轮仅授权查看本次上传精确版本的视频关键帧，未授权外发其他历史视频、图片、同产物其他版本或跨库素材。",
      };
    }
    if (uploadScope.subsetRestricted && !isBoundMainTarget && (uploadScope.revisionIds.size > 1 || uploadScope.rawUploadCount > 1)) {
      return {
        allowed: false,
        message: "本轮仅授权查看上传素材中的特定子集，但缺少可信目标绑定，已保守拒绝外发视频关键帧。",
      };
    }
    if (uploadScope.subsetRestricted && hasBoundOtherTarget) {
      return {
        allowed: false,
        message: "本轮已绑定其他目标，不能越权读取该上传视频关键帧。",
      };
    }
  }

  if (hasTimeConstraint) {
    const hasMultiUploadAmbiguity = !isBoundMainTarget
      && (uploadScope.restrictVisualToUploads
        ? (uploadScope.revisionIds.size > 1 || uploadScope.rawUploadCount > 1)
        : (!uploadScope.hasExplicitNonUploadTarget
          && (uploadScope.videoRevisionIds.size > 1 || uploadScope.rawVideoUploadCount > 1)));
    if (hasMultiUploadAmbiguity || (uploadScope.restrictVisualToUploads && hasBoundOtherTarget)) {
      return {
        allowed: false,
        message: "本轮存在明确时刻或时间区间限制，但上传来源或目标不唯一，未默认放行该视频读取。",
      };
    }
  }

  return { allowed: true };
}

/**
 * 导演自主选镜核心工具实现（inspect_shot_candidates）：
 * - 按本作品已授权参考图、现行脚本/旧稿、候选原片（兼容上传/作品库/免费素材/Flow/视频模型及混合），
 *   返回版本缓存的去重低清关键帧（疑点加密）、对白比对证据、跨镜连续性检测与服务端取帧收据；
 * - 严守本轮视觉/转写外发授权、授权时间区间、版本号、Flow 原片边界与禁止追加付费约束；
 * - 无合格候选时优先指引走原提案门（prepare_production）补缺或披露无法核验的实际缺项。
 */
let framingProbeEnvUnavailable = false;
let framingProbeRefArgUnsupported = false;

interface FramingProbeJsonOutput {
  probe_framing?: boolean;
  has_single_frontal_face?: boolean;
  iod?: number | null;
  mouth_y?: number | null;
  frame_height?: number | null;
  frame_width?: number | null;
  eye_mid_x?: number | null;
  eye_mid_y?: number | null;
  chest_badge_bottom_ratio?: number | null;
  ref_match_checked?: boolean | null;
  ref_upper_face_ncc?: number | null;
  ref_upper_face_chroma_dist?: number | null;
  ref_chest_ncc?: number | null;
  ref_chest_chroma_l1?: number | null;
  ref_badge_zone_ncc?: number | null;
  ref_badge_zone_chroma_l1?: number | null;
  ref_badge_zone_visible_ratio?: number | null;
  reason_code?: string;
}

function roundProbeMetric(value: number, digits: number): number {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

/**
 * 依据真实单帧探针返回的人脸、上胸衣领与中下胸挂绳工牌区相似度指标，计算通用参考一致性风险评级（零特定项目/素材硬编码）。
 * - 优先结合 refBadgeZoneNcc / refBadgeZoneChromaL1 / refBadgeZoneVisibleRatio（若存在）与 refChestNcc / refChestChromaL1 取风险更高一侧；
 * - refBadgeZoneVisibleRatio < 0.55 时同步标出胸牌裁切风险，且工牌区未达到高相似或被裁切时绝不评为 "low"；
 * - 仅在 refMatchChecked === true 且至少存在一项有效实测指标时返回结果，绝不编造评分。
 */
export function classifyPortraitReferenceMatch(
  raw: SingleFrontalFaceGeometryProbeResult | null | undefined,
): CandidateReferenceMatch | null {
  if (!raw || raw.refMatchChecked !== true) return null;
  const faceStructNcc = typeof raw.refUpperFaceNcc === "number" && Number.isFinite(raw.refUpperFaceNcc)
    ? roundProbeMetric(raw.refUpperFaceNcc, 3)
    : null;
  const chestNcc = typeof raw.refChestNcc === "number" && Number.isFinite(raw.refChestNcc)
    ? roundProbeMetric(raw.refChestNcc, 3)
    : null;
  const chestChromaL1 = typeof raw.refChestChromaL1 === "number" && Number.isFinite(raw.refChestChromaL1)
    ? roundProbeMetric(raw.refChestChromaL1, 2)
    : null;
  const badgeZoneNcc = typeof raw.refBadgeZoneNcc === "number" && Number.isFinite(raw.refBadgeZoneNcc)
    ? roundProbeMetric(raw.refBadgeZoneNcc, 3)
    : undefined;
  const badgeZoneChromaL1 = typeof raw.refBadgeZoneChromaL1 === "number" && Number.isFinite(raw.refBadgeZoneChromaL1)
    ? roundProbeMetric(raw.refBadgeZoneChromaL1, 2)
    : undefined;
  const badgeZoneVisibleRatio = typeof raw.refBadgeZoneVisibleRatio === "number" && Number.isFinite(raw.refBadgeZoneVisibleRatio)
    ? roundProbeMetric(raw.refBadgeZoneVisibleRatio, 3)
    : undefined;
  if (
    faceStructNcc === null
    && chestNcc === null
    && chestChromaL1 === null
    && badgeZoneNcc === undefined
    && badgeZoneChromaL1 === undefined
    && badgeZoneVisibleRatio === undefined
  ) {
    return null;
  }

  const identityDriftRisk: CandidateReferenceRiskLevel =
    faceStructNcc === null
      ? "medium"
      : faceStructNcc < 0.55
        ? "high"
        : faceStructNcc < 0.72
          ? "medium"
          : "low";

  const badgeZoneClipped = badgeZoneVisibleRatio !== undefined
    && badgeZoneVisibleRatio < CHEST_BADGE_ZONE_MIN_VISIBLE_RATIO;
  const worstChestNcc =
    chestNcc !== null && badgeZoneNcc !== undefined
      ? Math.min(chestNcc, badgeZoneNcc)
      : badgeZoneNcc !== undefined
        ? badgeZoneNcc
        : chestNcc;
  const worstChestChromaL1 =
    chestChromaL1 !== null && badgeZoneChromaL1 !== undefined
      ? Math.max(chestChromaL1, badgeZoneChromaL1)
      : badgeZoneChromaL1 !== undefined
        ? badgeZoneChromaL1
        : chestChromaL1;

  let chestBadgeMismatchRisk: CandidateReferenceRiskLevel;
  if (worstChestNcc === null && worstChestChromaL1 === null) {
    chestBadgeMismatchRisk = "medium";
  } else if (
    (worstChestNcc !== null && worstChestNcc < CHEST_BADGE_HIGH_RISK_MAX_NCC)
    || (worstChestChromaL1 !== null && worstChestChromaL1 > CHEST_BADGE_HIGH_RISK_MIN_CHROMA_L1)
  ) {
    chestBadgeMismatchRisk = "high";
  } else if (
    badgeZoneClipped
    || (worstChestNcc !== null && worstChestNcc < CHEST_BADGE_LOW_RISK_MIN_NCC)
    || (worstChestChromaL1 !== null && worstChestChromaL1 > CHEST_BADGE_LOW_RISK_MAX_CHROMA_L1)
  ) {
    chestBadgeMismatchRisk = "medium";
  } else {
    chestBadgeMismatchRisk = "low";
  }

  return {
    faceStructNcc,
    chestNcc,
    chestChromaL1,
    ...(badgeZoneNcc !== undefined ? { badgeZoneNcc } : {}),
    ...(badgeZoneChromaL1 !== undefined ? { badgeZoneChromaL1 } : {}),
    ...(badgeZoneVisibleRatio !== undefined ? { badgeZoneVisibleRatio } : {}),
    ...(badgeZoneClipped ? { badgeZoneClipped: true } : {}),
    identityDriftRisk,
    chestBadgeMismatchRisk,
  };
}

function computeReferenceMatchCompositeScore(
  match: CandidateReferenceMatch,
  chestSubtitleOverlapRisk?: boolean,
): number {
  const faceScore = match.faceStructNcc ?? 0.5;
  const effectiveChestNcc =
    match.badgeZoneNcc !== undefined && match.badgeZoneNcc !== null
      ? (match.chestNcc !== null ? Math.min(match.chestNcc, match.badgeZoneNcc) : match.badgeZoneNcc)
      : match.chestNcc;
  const effectiveChestChromaL1 =
    match.badgeZoneChromaL1 !== undefined && match.badgeZoneChromaL1 !== null
      ? (match.chestChromaL1 !== null ? Math.max(match.chestChromaL1, match.badgeZoneChromaL1) : match.badgeZoneChromaL1)
      : match.chestChromaL1;
  const chestStructScore = effectiveChestNcc ?? 0.5;
  const chestColorScore = effectiveChestChromaL1 !== null
    ? Math.max(0, 1 - effectiveChestChromaL1 / 60)
    : 0.5;
  const overlapPenalty = chestSubtitleOverlapRisk ? 0.05 : 0;
  const clippedPenalty = match.badgeZoneClipped ? 0.05 : 0;
  return 0.55 * faceScore + 0.30 * chestStructScore + 0.15 * chestColorScore - overlapPenalty - clippedPenalty;
}

/**
 * 轻量单帧正脸几何与参考形象一致性探针：
 * - 统一复用 scripts/frame-face-probe.py --probe-framing-ms [--reference-image <refPath>]（内置 YUNET_SHA256 校验与 PyAV/onnxruntime，零 cv2 依赖）；
 * - 若旧版脚本不识别 --reference-image（报 unrecognized arguments），自动回退为不带该参数的调用，绝不报错阻塞；
 * - 不向子进程 stdin 写缓冲，杜绝 EPIPE；仅在缺环境（ENOENT / DETECTOR_UNAVAILABLE / 缺 onnxruntime|av）安全降级，绝不吞 AbortError。
 */
export async function probeSingleFrontalFaceGeometry(input: {
  filePath: string;
  timeMs: number;
  width: number;
  height: number;
  referenceImagePath?: string;
  signal?: AbortSignal;
  pythonPath?: string;
  scriptPath?: string;
}): Promise<SingleFrontalFaceGeometryProbeResult | null> {
  const usesDefaultRuntime = !input.pythonPath && !input.scriptPath;
  if (usesDefaultRuntime && framingProbeEnvUnavailable) return null;
  if (input.signal?.aborted) throw createAbortError(input.signal);

  const python = resolveFaceProbePythonPath(input.pythonPath);
  const script = resolveFaceProbeScriptPath(input.scriptPath);
  if (!existsSync(script)) {
    if (usesDefaultRuntime) framingProbeEnvUnavailable = true;
    return null;
  }

  const probeMs = String(Math.max(0, Math.round(input.timeMs)));
  const baseArgs = [script, "--probe-framing-ms", probeMs, "--target-video", input.filePath, "--threads", "2"];
  const refPath = input.referenceImagePath?.trim() ? input.referenceImagePath.trim() : undefined;
  const shouldTryRefArg = Boolean(refPath && (!usesDefaultRuntime || !framingProbeRefArgUnsupported));

  const runProbeOnce = (args: string[]): Promise<{
    result: SingleFrontalFaceGeometryProbeResult | null;
    unrecognizedRefArg: boolean;
  }> => new Promise((resolve, reject) => {
    execFile(
      python,
      args,
      { timeout: 10_000, maxBuffer: 256 * 1024, signal: input.signal },
      (err, stdout, stderr) => {
        if (input.signal?.aborted) {
          reject(createAbortError(input.signal));
          return;
        }
        if (err) {
          if (err.name === "AbortError") {
            reject(createAbortError(input.signal));
            return;
          }
          const stderrText = stderr ?? "";
          if (
            args.includes("--reference-image")
            && /(?:unrecognized arguments|unknown option|no such option|invalid option|error:)[^\n]*--reference-image/i.test(stderrText)
          ) {
            resolve({ result: null, unrecognizedRefArg: true });
            return;
          }
          if (
            usesDefaultRuntime
            && (
              (err as NodeJS.ErrnoException).code === "ENOENT"
              || /ModuleNotFoundError|No module named.*(?:onnxruntime|av)|DETECTOR_UNAVAILABLE/i.test(stderrText)
            )
          ) {
            framingProbeEnvUnavailable = true;
          }
          resolve({ result: null, unrecognizedRefArg: false });
          return;
        }
        const trimmed = stdout.trim();
        if (!trimmed) {
          resolve({ result: null, unrecognizedRefArg: false });
          return;
        }
        const lines = trimmed.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
        const lastLine = lines.at(-1);
        if (!lastLine) {
          resolve({ result: null, unrecognizedRefArg: false });
          return;
        }
        try {
          const parsed = JSON.parse(lastLine) as FramingProbeJsonOutput | null;
          if (parsed?.reason_code === "DETECTOR_UNAVAILABLE" && usesDefaultRuntime) {
            framingProbeEnvUnavailable = true;
            resolve({ result: null, unrecognizedRefArg: false });
            return;
          }
          if (
            parsed?.probe_framing === true
            && parsed.has_single_frontal_face === true
            && typeof parsed.iod === "number"
            && Number.isFinite(parsed.iod)
            && parsed.iod > 0
            && typeof parsed.mouth_y === "number"
            && Number.isFinite(parsed.mouth_y)
            && typeof parsed.frame_height === "number"
            && Number.isFinite(parsed.frame_height)
            && parsed.frame_height > 0
          ) {
            const out: SingleFrontalFaceGeometryProbeResult = {
              iod: parsed.iod,
              mouthY: parsed.mouth_y,
              frameHeight: parsed.frame_height,
            };
            if (typeof parsed.frame_width === "number" && Number.isFinite(parsed.frame_width) && parsed.frame_width > 0) {
              out.frameWidth = parsed.frame_width;
            }
            if (typeof parsed.eye_mid_x === "number" && Number.isFinite(parsed.eye_mid_x)) {
              out.eyeMidX = parsed.eye_mid_x;
            }
            if (typeof parsed.eye_mid_y === "number" && Number.isFinite(parsed.eye_mid_y)) {
              out.eyeMidY = parsed.eye_mid_y;
            }
            if (typeof parsed.chest_badge_bottom_ratio === "number" && Number.isFinite(parsed.chest_badge_bottom_ratio)) {
              out.chestBadgeBottomRatio = parsed.chest_badge_bottom_ratio;
            }
            if (typeof parsed.ref_match_checked === "boolean") {
              out.refMatchChecked = parsed.ref_match_checked;
            }
            if (typeof parsed.ref_upper_face_ncc === "number" && Number.isFinite(parsed.ref_upper_face_ncc)) {
              out.refUpperFaceNcc = parsed.ref_upper_face_ncc;
            }
            if (typeof parsed.ref_upper_face_chroma_dist === "number" && Number.isFinite(parsed.ref_upper_face_chroma_dist)) {
              out.refUpperFaceChromaDist = parsed.ref_upper_face_chroma_dist;
            }
            if (typeof parsed.ref_chest_ncc === "number" && Number.isFinite(parsed.ref_chest_ncc)) {
              out.refChestNcc = parsed.ref_chest_ncc;
            }
            if (typeof parsed.ref_chest_chroma_l1 === "number" && Number.isFinite(parsed.ref_chest_chroma_l1)) {
              out.refChestChromaL1 = parsed.ref_chest_chroma_l1;
            }
            if (typeof parsed.ref_badge_zone_ncc === "number" && Number.isFinite(parsed.ref_badge_zone_ncc)) {
              out.refBadgeZoneNcc = parsed.ref_badge_zone_ncc;
            }
            if (typeof parsed.ref_badge_zone_chroma_l1 === "number" && Number.isFinite(parsed.ref_badge_zone_chroma_l1)) {
              out.refBadgeZoneChromaL1 = parsed.ref_badge_zone_chroma_l1;
            }
            if (typeof parsed.ref_badge_zone_visible_ratio === "number" && Number.isFinite(parsed.ref_badge_zone_visible_ratio)) {
              out.refBadgeZoneVisibleRatio = parsed.ref_badge_zone_visible_ratio;
            }
            resolve({ result: out, unrecognizedRefArg: false });
            return;
          }
        } catch {
          // 非法输出按未检出单人正脸安全降级
        }
        resolve({ result: null, unrecognizedRefArg: false });
      },
    );
  });

  if (shouldTryRefArg && refPath) {
    const withRefArgs = [
      script, "--probe-framing-ms", probeMs,
      "--target-video", input.filePath,
      "--reference-image", refPath,
      "--threads", "2",
    ];
    const first = await runProbeOnce(withRefArgs);
    if (!first.unrecognizedRefArg) return first.result;
    if (usesDefaultRuntime) framingProbeRefArgUnsupported = true;
    if (input.signal?.aborted) throw createAbortError(input.signal);
    const fallback = await runProbeOnce(baseArgs);
    return fallback.result;
  }

  const single = await runProbeOnce(baseArgs);
  return single.result;
}

export async function inspectShotCandidates(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  now: string,
  context: ShotReadContext,
  input: InspectShotCandidatesInput,
  options: {
    userText: string;
    cutConstraints?: ExplicitCutConstraints;
    activeContinuation?: ContinuationRow | null;
    /** 仅限服务端内部复用同轮已解析的唯一媒体外发门禁，避免重复查库。 */
    turnMediaGate?: TurnMediaOutboundGate;
    boundTargetArtifactId?: string | null;
    candidateAuth?: CandidateAuthResolver;
    attachedPickerRevisionIds?: ReadonlySet<string>;
    attachedPickerMessageText?: string;
    flowAuthorizedIds?: ReadonlySet<string>;
    transcribe?: typeof transcribeSource;
    /** 可选单人正脸构图与参考形象一致性探测钩子（默认复用 scripts/frame-face-probe.py --probe-framing-ms，不可用时安全返回 null）。 */
    probePortraitGeometry?: (input: {
      filePath: string;
      timeMs: number;
      width: number;
      height: number;
      referenceImagePath?: string;
      signal?: AbortSignal;
    }) => Promise<SingleFrontalFaceGeometryProbeResult | null>;
    deliveredFrameKeys?: Set<string>;
    sessionId?: string | null;
    /** 仅当运行于真实 Pi 会话中时由当下 sessionManager.buildSessionProjection() 算出：仅此集合中真实存活的画面允许去重。 */
    liveContextVisualKeys?: ReadonlySet<string>;
    forceVisualRefresh?: boolean;
    signal?: AbortSignal;
  },
): Promise<{
  result: ShotSelectionInspectionResult;
  blocks: ShotToolContentBlock[];
  privateEditMedia: boolean;
  emittedVisualEvidence: VisualContextEvidenceTag[];
  forceRefreshApplied: boolean;
}> {
  if (options.signal?.aborted) throw createAbortError(options.signal);
  const scope = { ownerId: context.actorId, conversationId: context.conversationId };
  requireWork(db, scope.ownerId, scope.conversationId, input.workId);

  const turnGate = options.turnMediaGate ?? resolveTurnMediaOutboundGate(
    db,
    scope,
    {
      ...(options.activeContinuation
        ? { activeContinuation: options.activeContinuation }
        : {
            requestId: context.requestId,
            ...(context.actionSourceMessageId ? { actionSourceMessageId: context.actionSourceMessageId } : {}),
            allowMissingInitialRow: true,
          }),
      targetScope: { workId: input.workId },
    },
    options.userText,
  );
  if (turnGate.scopeCorrupt) {
    throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前回合的目标或作品范围记录损坏或存在跨作品冲突，无法核实选镜核验边界。");
  }
  if (turnGate.corruptBlocked) {
    throw new AgentToolError("AUTHORIZATION_REQUIRED", "本轮用户指令授权事实损坏或不可验证，已中止选镜核验，不外发画面或启动识音。");
  }

  const cutConstraints = options.cutConstraints ?? aggregateExplicitCutConstraints(options.userText ? [options.userText] : []);
  const explicitCutPointsLocked = cutConstraints.hasExplicitCutPoints;

  // 统一接入 media-outbound-gateway（零自然语言句法正则）：
  // - local_only 策略物理零外发（0 图像、0 ASR/转写）；
  // - allow_bound_model 下当轮上传、UI 勾选的 library_selections 与本作品非 library_import 媒体直接放行；
  // - 后台跨会话 import_library_asset 引入但未经当轮 UI 选择器勾选的 library_import 严禁外发帧与转写。
  const gatewayRequestId = options.activeContinuation
    ? (resolveExistingGatewayRequestId(db, scope.ownerId, options.activeContinuation.source_request_id)
      ?? resolveExistingGatewayRequestId(db, scope.ownerId, options.activeContinuation.continuation_request_id))
    : resolveExistingGatewayRequestId(db, scope.ownerId, context.requestId);
  const gatewayActionMsgId = options.activeContinuation
    ? options.activeContinuation.source_message_id
    : context.actionSourceMessageId;
  const requestPolicy = resolveRequestMediaOutboundPolicy(db, {
    ownerId: scope.ownerId,
    conversationId: scope.conversationId,
    ...(gatewayRequestId ? { requestId: gatewayRequestId } : {}),
  });
  const isLocalOnly = requestPolicy === "local_only" || turnGate.localOnly;
  const turnVisualBlocked = isLocalOnly || turnGate.visualOutboundRestricted;
  const turnTranscriptBlocked = isLocalOnly || turnGate.transcriptOutboundRestricted;

  const evaluateAssetOutboundAccess = (
    artifactId: string | null,
    revisionId: string | null,
  ): MediaOutboundAccessDecision => {
    if (turnVisualBlocked && turnTranscriptBlocked) {
      return {
        policy: requestPolicy,
        localOnly: isLocalOnly,
        visualAllowed: false,
        transcriptAllowed: false,
        reason: "local_only_policy",
      };
    }
    if (artifactId || revisionId) {
      return checkMediaOutboundAccess(db, {
        ownerId: scope.ownerId,
        conversationId: scope.conversationId,
        ...(gatewayRequestId ? { requestId: gatewayRequestId } : {}),
        ...(gatewayActionMsgId ? { actionSourceMessageId: gatewayActionMsgId } : {}),
        artifactId,
        revisionId,
        boundWorkId: input.workId,
      });
    }
    return {
      policy: requestPolicy,
      localOnly: isLocalOnly,
      visualAllowed: !turnVisualBlocked,
      transcriptAllowed: !turnTranscriptBlocked,
    };
  };

  // 若当前消息挂载了损坏的 uploads_json，仍做确定性 fail-closed 拦截。
  if (!options.activeContinuation) {
    resolveAttachedUploadScope(db, context, input.workId, options.userText);
  }

  const unverifiableGaps = new Set<string>();
  if (turnVisualBlocked) {
    unverifiableGaps.add(
      "visual_outbound_restricted（当前请求处于 local_only 本地模式或受门禁限制，未向模型发送关键帧与参考图，无法目视核验错人/错衣）",
    );
  }
  if (turnTranscriptBlocked) {
    unverifiableGaps.add("transcript_not_authorized（当前请求处于 local_only 本地模式或受门禁限制，未启动识音且未暴露语音转写文本）");
  }

  let explicitReferences: InputRef[] | undefined = input.referenceInputs?.length
    ? [...input.referenceInputs]
    : undefined;
  if (input.referenceArtifactId?.trim()) {
    const refArtId = input.referenceArtifactId.trim();
    const refArtRow = stmt(db, `
      SELECT a.id AS artifact_id, a.work_id, a.kind, a.head_revision_id, r.digest AS revision_digest
      FROM artifacts a
      LEFT JOIN artifact_revisions r ON r.id = a.head_revision_id
      WHERE a.id = ? AND a.owner_id = ? AND a.conversation_id = ?
    `).get(refArtId, scope.ownerId, scope.conversationId) as {
      artifact_id: string;
      work_id: string | null;
      kind: string;
      head_revision_id: string | null;
      revision_digest: string | null;
    } | undefined;
    if (!refArtRow) {
      throw new AgentToolError("INVALID_INPUT", "指定的参考人像图不存在或不属于当前会话。");
    }
    if (refArtRow.work_id !== null && refArtRow.work_id !== input.workId) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "指定的参考人像图属于其他作品，不能跨作品用于选镜比对。");
    }
    if (refArtRow.kind !== "image" || !refArtRow.head_revision_id || !refArtRow.revision_digest) {
      throw new AgentToolError("INVALID_INPUT", "指定的 referenceArtifactId 必须为有效的静态参考图片资产。");
    }
    if (options.activeContinuation) {
      const allowed = readContinuationAllowedAssets(db, options.activeContinuation);
      const allowedRevIds = new Set(allowed.revisions.map(r => r.revisionId));
      if (!allowedRevIds.has(refArtRow.head_revision_id)) {
        throw new AgentToolError("AUTHORIZATION_REQUIRED", "自动接续禁止引用未冻结的参考人像图。");
      }
    }
    const refFromId: InputRef = {
      kind: "artifact_revision",
      artifactId: refArtRow.artifact_id,
      revisionId: refArtRow.head_revision_id,
      digest: refArtRow.revision_digest,
    };
    explicitReferences = [
      refFromId,
      ...(explicitReferences ?? []).filter(
        r => !(r.kind === "artifact_revision" && r.artifactId === refFromId.artifactId && r.revisionId === refFromId.revisionId),
      ),
    ];
  }

  const baseline = resolveWorkSelectionBaseline(db, blobs, scope, input.workId, {
    ...(input.scriptText ? { explicitScriptText: input.scriptText } : {}),
    ...(explicitReferences?.length ? { explicitReferences } : {}),
    userText: options.userText,
    context,
    ...(options.activeContinuation ? { activeContinuation: options.activeContinuation } : {}),
  });
  if (baseline.references.length === 0) {
    unverifiableGaps.add("no_reference_image（本作品未登记参考图，无法按参考图核对固定人物外观/衣着）");
  }

  // 解析用于单帧参考形象一致度探针（--reference-image）的唯一/首选参考图路径：
  // 严格经 evaluateAssetOutboundAccess(artifactId, revisionId).visualAllowed 门禁校验，禁止将受限跨会话 library_import 参考图特征外泄至工具返回 JSON。
  // 优先级：显式 referenceArtifactId > referenceInputs / 作品角色记忆参考图 / 作品绑定图 > 当前会话唯一上传图片。
  let primaryReferenceImagePath: string | undefined;
  const isRefVisualAllowed = (artifactId: string | null, revisionId: string | null): boolean => {
    if (turnVisualBlocked) return false;
    return evaluateAssetOutboundAccess(artifactId, revisionId).visualAllowed === true;
  };
  const explicitRefArtId = input.referenceArtifactId?.trim() || null;
  if (explicitRefArtId) {
    const explicitRef = baseline.references.find(r => r.artifactId === explicitRefArtId);
    if (explicitRef && isRefVisualAllowed(explicitRef.artifactId || null, explicitRef.revisionId || null)) {
      const candidateRefPath = blobs.filePath(explicitRef.blobDigest);
      if (existsSync(candidateRefPath)) primaryReferenceImagePath = candidateRefPath;
    }
  } else if (baseline.references.length > 0) {
    const allowedBaselineRefs = baseline.references.filter(
      r => isRefVisualAllowed(r.artifactId || null, r.revisionId || null),
    );
    const preferredBaselineRef = allowedBaselineRefs.find(r => Boolean(r.characterName)) ?? allowedBaselineRefs[0];
    if (preferredBaselineRef) {
      const candidateRefPath = blobs.filePath(preferredBaselineRef.blobDigest);
      if (existsSync(candidateRefPath)) primaryReferenceImagePath = candidateRefPath;
    }
  } else if (!options.activeContinuation) {
    const uploadedImages = baseline.readySources.filter(
      s => s.mediaKind === "image" && s.sourceKind === "user_upload",
    );
    if (uploadedImages.length === 1) {
      const uploadedImg = uploadedImages[0]!;
      if (isRefVisualAllowed(uploadedImg.artifactId ?? null, uploadedImg.revisionId ?? null)) {
        try {
          const refBlob = blobs.get(scope.ownerId, uploadedImg.blobId);
          blobs.verify(refBlob);
          const candidateRefPath = blobs.filePath(refBlob.digest);
          if (existsSync(candidateRefPath)) primaryReferenceImagePath = candidateRefPath;
        } catch {
          // 参考图文件缺失或损坏时静默降级为无参考探针
        }
      }
    }
  }
  if (!baseline.script.currentText) {
    unverifiableGaps.add("no_script_baseline（本作品暂无现行脚本文稿，无法对照检测旧台词/漏句）");
  }

  let continuationAllowedRevs: Set<string> | null = null;
  let continuationAllowedBlobs: Set<string> | null = null;
  if (options.activeContinuation) {
    const allowed = readContinuationAllowedAssets(db, options.activeContinuation);
    continuationAllowedRevs = new Set(allowed.revisions.map(r => r.revisionId));
    continuationAllowedBlobs = new Set([
      ...allowed.blobs.map(b => b.blobId),
      ...allowed.revisions.map(r => r.blobId).filter((id): id is string => Boolean(id)),
    ]);
  }

  // 解析候选集合：显式传入优先，缺省自动从本作品就绪视频/图片素材汇总（免用户/模型重复抄 ID），并支持分批遍历与覆盖报告。
  const candidateOffset = Math.max(0, Math.floor(input.candidateOffset ?? 0));
  const candidateLimit = Math.max(1, Math.min(MAX_CANDIDATES_PER_INSPECT, Math.floor(input.candidateLimit ?? MAX_CANDIDATES_PER_INSPECT)));
  let paginationMode: CandidateBatchPagination["mode"];
  let allCandidateRefs: InputRef[];
  if (input.candidates?.length) {
    paginationMode = "explicit_candidates";
    allCandidateRefs = [...input.candidates];
  } else {
    paginationMode = "auto_work_sources";
    const autoRefs: InputRef[] = [];
    const seen = new Set<string>();
    for (const src of baseline.readySources) {
      if (src.mediaKind !== "video" && src.mediaKind !== "image") continue;
      if (src.assetRole === "rendered_cut") continue;
      if (src.artifactId && src.revisionId) {
        const revRow = stmt(db, "SELECT digest FROM artifact_revisions WHERE id = ?").get(src.revisionId) as { digest: string } | undefined;
        const key = `rev:${src.revisionId}`;
        if (seen.has(key) || !revRow) continue;
        seen.add(key);
        autoRefs.push({ kind: "artifact_revision", artifactId: src.artifactId, revisionId: src.revisionId, digest: revRow.digest });
      } else {
        const blob = blobs.get(scope.ownerId, src.blobId);
        const key = `blob:${src.blobId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        autoRefs.push({ kind: "blob", blobId: src.blobId, digest: blob.digest });
      }
    }
    allCandidateRefs = autoRefs;
  }

  const totalCandidates = allCandidateRefs.length;
  const candidateRefs = allCandidateRefs.slice(candidateOffset, candidateOffset + candidateLimit);
  const coveredThrough = Math.min(totalCandidates, candidateOffset + candidateRefs.length);
  const remainingCount = Math.max(0, totalCandidates - coveredThrough);
  const hasMore = remainingCount > 0;
  const nextOffset = hasMore ? candidateOffset + candidateRefs.length : null;
  const candidatePagination: CandidateBatchPagination = {
    mode: paginationMode,
    totalCandidates,
    offset: candidateOffset,
    limit: candidateLimit,
    batchCount: candidateRefs.length,
    coveredThrough,
    remainingCount,
    hasMore,
    nextOffset,
  };
  if (hasMore) {
    unverifiableGaps.add(
      `candidate_batch_incomplete（当前批次仅核验第 ${candidateOffset + 1}-${coveredThrough}/${totalCandidates} 条候选，尚余 ${remainingCount} 条未核验；请用 candidateOffset=${nextOffset} 续取下一批后再定稿或下补镜结论）`,
    );
  }

  const resolvedCandidates: ResolvedCandidateAsset[] = candidateRefs.map(ref =>
    resolveCandidateAsset(db, blobs, scope, input.workId, ref, {
      ...(options.activeContinuation ? { activeContinuation: options.activeContinuation } : {}),
      continuationAllowedRevs,
      continuationAllowedBlobs,
      boundTargetArtifactId: options.boundTargetArtifactId ?? null,
      ...(options.candidateAuth ? { candidateAuth: options.candidateAuth } : {}),
    }),
  );

  const explicitMaxFrames = input.maxFramesPerCandidate !== undefined
    ? Math.max(1, Math.min(8, input.maxFramesPerCandidate))
    : undefined;
  const deliveredFrameKeys = options.deliveredFrameKeys ?? new Set<string>();
  const forceRefreshApplied = Boolean(
    input.forceRefresh
    || options.forceVisualRefresh
    || isExplicitVisualReinspectText(options.userText),
  );
  const canDedupEvidenceKey = (evidenceKey: string): boolean => {
    if (forceRefreshApplied) return false;
    if (options.liveContextVisualKeys) {
      return options.liveContextVisualKeys.has(evidenceKey);
    }
    return deliveredFrameKeys.has(evidenceKey);
  };
  const emittedVisualEvidence: VisualContextEvidenceTag[] = [];
  const executionDomainTag = options.activeContinuation ? "continuation" : "normal";
  const cacheStats = {
    signalCacheHits: 0,
    keyframeCacheHits: 0,
    asrCacheHits: 0,
    turnImageDeduped: 0,
    probeCacheHits: 0,
    probeMs: 0,
    signalMs: 0,
    asrMs: 0,
    keyframeMs: 0,
  };
  let probeElapsedMs = 0;
  let signalElapsedMs = 0;
  let asrElapsedMs = 0;
  let keyframeElapsedMs = 0;
  const mediaBlocks: ShotToolContentBlock[] = [];
  let anyVisualSent = false;
  let anyTranscriptExposed = false;
  let anyAssetVisualAllowed = false;
  let anyAssetTranscriptAllowed = false;

  // 1) 参考图低清缩略图（统一经 media-outbound-gateway 核验；local_only 与未勾选跨会话 library_import 严禁外发）。
  const refReports: ShotSelectionInspectionResult["references"] = [];
  for (const ref of baseline.references.slice(0, MAX_REFERENCES_PER_INSPECT)) {
    const refFile = blobs.filePath(ref.blobDigest);
    const refAccess = evaluateAssetOutboundAccess(ref.artifactId || null, ref.revisionId || null);
    if (refAccess.visualAllowed) anyAssetVisualAllowed = true;
    if (!refAccess.visualAllowed && refAccess.reason === "cross_session_library_import_unconfirmed") {
      unverifiableGaps.add(
        `cross_session_library_import_unconfirmed:${ref.referenceKey}（该参考图为跨会话引入的 library_import 且未经当轮 UI 选择器勾选，严禁向模型外发参考图或参考比对特征）`,
      );
    }
    const allowRefVisual = (input.includeVisualFrames ?? true) && refAccess.visualAllowed;
    let visualSent = false;
    let frameDigest = ref.blobDigest.slice(0, 16);
    let width = 0;
    let height = 0;
    let bytes = 0;

    if (allowRefVisual) {
      const refEvidenceKey = hashVisualEvidenceKey({
        actorId: scope.ownerId,
        conversationId: scope.conversationId,
        requestId: context.requestId,
        executionEpoch: context.executionEpoch,
        sessionId: options.sessionId ?? null,
        actionSourceMessageId: context.actionSourceMessageId,
        authScope: `inspect:ref:${executionDomainTag}:${ref.isLibraryImport ? "lib" : "work"}`,
        artifactId: ref.artifactId || null,
        revisionId: ref.revisionId || null,
        blobId: ref.blobId,
        blobDigest: ref.blobDigest,
        baselineFingerprint: baseline.baselineFingerprint,
        timeMs: 0,
        resolutionTier: "low_512",
        cropKey: "full",
      });
      if (canDedupEvidenceKey(refEvidenceKey)) {
        cacheStats.turnImageDeduped += 1;
        mediaBlocks.push({
          type: "text",
          text: `[参考图 ${ref.referenceKey}${ref.characterName ? ` 角色:${ref.characterName}` : ""}${ref.wardrobe ? ` 服装:${ref.wardrobe}` : ""} digest=${ref.blobDigest.slice(0, 12)} 已在本轮当前上下文展示，直接复用]`,
        });
      } else {
        const refBlob = blobs.get(scope.ownerId, ref.blobId);
        const { bytes: rawImg, mimeType } = await readModelImage(refFile, ref.mimeType, refBlob.size_bytes, options.signal);
        const compact = await compressReferenceImageJpeg(rawImg, mimeType);
        frameDigest = sha256Hex(Buffer.from(compact.dataBase64, "base64")).slice(0, 16);
        width = compact.width;
        height = compact.height;
        bytes = compact.bytes;
        if (!options.liveContextVisualKeys) deliveredFrameKeys.add(refEvidenceKey);
        const imgBlock = { type: "image" as const, data: compact.dataBase64, mimeType: compact.mimeType };
        emittedVisualEvidence.push({
          k: refEvidenceKey,
          d: shotImageBlockDigest(imgBlock),
        });
        mediaBlocks.push({
          type: "text",
          text: `[参考图 ${ref.referenceKey}${ref.characterName ? ` 角色:${ref.characterName}` : ""}${ref.wardrobe ? ` 服装:${ref.wardrobe}` : ""} rev=${ref.revisionId || ref.blobId} digest=${ref.blobDigest.slice(0, 12)}]`,
        });
        mediaBlocks.push(imgBlock);
      }
      visualSent = true;
      anyVisualSent = true;
    }

    const refAuthMode: DirectorShotVisualAuthMode = visualSent ? "full" : "none";
    const refReceiptId = mintReceiptId({
      ownerId: scope.ownerId,
      conversationId: scope.conversationId,
      workId: input.workId,
      blobDigest: ref.blobDigest,
      revisionId: ref.revisionId || null,
      frameDigests: [frameDigest],
      timesMs: [0],
      visualSentToModel: visualSent,
      scriptDigest: baseline.script.scriptDigest,
      referenceDigests: baseline.referenceDigests,
      visualAuthMode: refAuthMode,
      usage: "reference",
    });
    saveWorkReceipt(db, blobs, now, { ...scope, workId: input.workId }, {
      receiptId: refReceiptId,
      workId: input.workId,
      artifactId: ref.artifactId || null,
      revisionId: ref.revisionId || null,
      revisionNumber: ref.revisionNumber,
      blobId: ref.blobId,
      blobDigest: ref.blobDigest,
      mediaKind: "image",
      inspectedAt: now,
      visualSentToModel: visualSent,
      transcriptExposed: false,
      visualAuthMode: refAuthMode,
      authorizedRangesMs: null,
      usage: "reference",
      sampledFrames: [{
        timeMs: 0,
        role: "reference",
        reason: "授权参考图",
        frameDigest,
        width,
        height,
        bytes,
        ...(visualSent ? { sentAt: now } : {}),
      }],
      deduplicatedCount: 0,
      suspectCount: 0,
      referenceDigests: baseline.referenceDigests,
      scriptDigest: baseline.script.scriptDigest,
      dialogueStatus: "skipped",
      localSignals: {
        blackCount: 0,
        freezeCount: 0,
        repeatedCount: 0,
        avRiskCount: 0,
        shotBoundaryCount: 0,
        hasAudio: false,
        durationMs: null,
      },
    }, context.pendingShotReceipts);
    refReports.push({
      referenceKey: ref.referenceKey,
      characterName: ref.characterName,
      wardrobe: ref.wardrobe,
      artifactId: ref.artifactId,
      revisionId: ref.revisionId,
      blobDigest: ref.blobDigest,
      visualSent,
      staleRevision: ref.staleRevision,
      receiptId: refReceiptId,
    });
  }

  // 2) 候选分析：先同步准备授权/元数据，对视频候选做有界并发只读预取（probe/signal/asr/keyframe），
  // 再严格按 resolvedCandidates 原始下标 0..N-1 串行完成上下文去重、返回块组装与收据落库，保证顺序与去重 100% 确定性一致。
  const candidateReports: InspectedCandidateReport[] = [];
  const edgeVisualsByKey = new Map<string, { edge?: EdgeVisualSummary; width: number | null; height: number | null }>();
  const candidateShotFingerprints = new Map<number, Map<number, VisualBandFingerprint[]>>();
  const keyById = new Map<string, string>();
  const allowBoundaryScanReuse = Boolean(!forceRefreshApplied && !input.forceRefresh);

  interface PreparedCandidateContext {
    idx: number;
    cand: (typeof resolvedCandidates)[number];
    candidateKey: string;
    file: string;
    candAccess: MediaOutboundAccessDecision;
    allowCandVisual: boolean;
    allowCandTranscript: boolean;
    flowOriginalProtected: boolean;
    preliminaryFlags: string[];
    embeddedWords: SpeechBoundary[] | null;
    subtitleWords: SpeechBoundary[] | null;
    extraSuspectTimes: number[];
  }

  interface PrefetchedVideoAnalysis {
    facts: VideoFileFacts;
    probeCacheHit: boolean;
    probeDurationMs: number;
    scanned: Awaited<ReturnType<typeof scanLocalMediaSignalsCached>>["signals"];
    sigHit: boolean;
    signalDurationMs: number;
    suspectRangesMs: TimeRangeMs[];
    extraFlags: string[];
    dialogueEvidence: CandidateDialogueEvidence;
    candTranscriptExposed: boolean;
    candTranscriptRangesMs: TimeRangeMs[];
    asrCacheHit: boolean;
    asrDurationMs: number;
    asrUnavailableGap: string | null;
    kfPayload?: CachedKeyframePayload;
    kfCacheHit: boolean;
    edgeVisuals?: EdgeVisualSummary;
    edgeCacheHit: boolean;
    keyframeDurationMs: number;
  }

  const preparedCandidates: PreparedCandidateContext[] = [];
  for (let idx = 0; idx < resolvedCandidates.length; idx++) {
    if (options.signal?.aborted) throw createAbortError(options.signal);
    const cand = resolvedCandidates[idx]!;
    const candidateKey = `C${candidateOffset + idx + 1}`;
    if (cand.revisionId) keyById.set(cand.revisionId, candidateKey);
    keyById.set(cand.blob.id, candidateKey);
    const file = blobs.filePath(cand.blob.digest);

    // 统一经 media-outbound-gateway 判定单个候选的外发权限：
    // - local_only：0 图、0 ASR/转写；
    // - allow_bound_model + 非 library_import / 当轮挂载上传 / 当轮 UI 勾选：直接放行关键帧与全轨对白；
    // - 后台跨会话 import_library_asset 引入且未经当轮 UI 选择器勾选的 library_import：严禁外发帧与转写。
    const candAccess = evaluateAssetOutboundAccess(cand.artifactId, cand.revisionId);
    if (candAccess.visualAllowed) anyAssetVisualAllowed = true;
    if (candAccess.transcriptAllowed) anyAssetTranscriptAllowed = true;
    const allowCandVisual = (input.includeVisualFrames ?? true) && candAccess.visualAllowed;
    const allowCandTranscript = (input.includeDialogue ?? true) && candAccess.transcriptAllowed;

    const flowOriginalProtected = !options.activeContinuation
      && isFlowOriginalRevision(db, cand.revisionId, cand.blob.id)
      && !(cand.revisionId && options.flowAuthorizedIds?.has(cand.revisionId))
      && !options.flowAuthorizedIds?.has(cand.blob.id);

    const preliminaryFlags: string[] = [];
    if (cand.staleRevision) preliminaryFlags.push("stale_revision");
    if (flowOriginalProtected) preliminaryFlags.push("flow_original_protected");

    const embeddedWords = cand.mediaKind === "video" && cand.content?.dub?.boundaries?.length
      ? cand.content.dub.boundaries
      : null;
    const subtitleWords = cand.mediaKind === "video" && !embeddedWords && cand.artifactId && cand.revisionId
      ? findExistingAlignedWords(db, scope, input.workId, cand.artifactId, cand.revisionId)
      : null;
    const extraSuspectTimes = cand.mediaKind === "video"
      ? [
          ...(cand.revisionId ? (input.suspectTimesMsByCandidate?.[cand.revisionId] ?? []) : []),
          ...(input.suspectTimesMsByCandidate?.[cand.blob.id] ?? []),
          ...(input.suspectTimesMsByCandidate?.[candidateKey] ?? []),
        ]
      : [];

    preparedCandidates.push({
      idx,
      cand,
      candidateKey,
      file,
      candAccess,
      allowCandVisual,
      allowCandTranscript,
      flowOriginalProtected,
      preliminaryFlags,
      embeddedWords,
      subtitleWords,
      extraSuspectTimes,
    });
  }

  const analyzeVideoCandidate = async (
    prep: PreparedCandidateContext,
    batchSignal: AbortSignal,
  ): Promise<PrefetchedVideoAnalysis> => {
    if (batchSignal.aborted) throw createAbortError(options.signal ?? batchSignal);
    const { cand, candidateKey, file, candAccess, allowCandVisual, allowCandTranscript, embeddedWords, subtitleWords, extraSuspectTimes } = prep;
    const extraFlags: string[] = [];

    let facts: VideoFileFacts;
    let probeCacheHit = false;
    const probeStartMs = performance.now();
    try {
      const probed = await probeVideoFileCached(blobs, cand.blob.digest, file, {
        ...(input.forceRefresh ? { forceRefresh: true } : {}),
        signal: batchSignal,
      });
      facts = probed.facts;
      probeCacheHit = probed.cacheHit;
    } catch (error) {
      if (error instanceof InvalidVideoFile) {
        throw new AgentToolError("INVALID_INPUT", `候选视频无法解码：${error.message}`);
      }
      throw error;
    }
    const probeDurationMs = performance.now() - probeStartMs;
    const durationMs = facts.videoDurationMs;
    const signalScope: TimeRangeMs = { startMs: 0, endMs: durationMs };

    const signalStartMs = performance.now();
    const { signals: scanned, cacheHit: sigHit, reusableBoundaryScan } = await scanLocalMediaSignalsCached(
      cand.blob.digest,
      file,
      durationMs,
      {
        isVideo: true,
        hasAudio: facts.hasAudio,
        scope: signalScope,
        isScoped: false,
        frameRate: facts.nominalFrameRate ?? facts.frameRate,
        diskCacheDir: shotCacheDir(blobs),
        ...(input.forceRefresh ? { forceRefresh: true } : {}),
        ...(allowBoundaryScanReuse ? { includeReusableBoundaryScan: true } : {}),
        signal: batchSignal,
      },
    );
    const signalDurationMs = performance.now() - signalStartMs;

    const localIssues: ReviewDiagnosticIssue[] = [
      ...scanned.blackIntervals.map(b => ({ kind: "black_frame" as const, severity: "warning" as const, startMs: b.startMs, endMs: b.endMs, message: "黑帧" })),
      ...scanned.freezeIntervals.map(f => ({ kind: "frozen_frame" as const, severity: "warning" as const, startMs: f.startMs, endMs: f.endMs, message: "冻结" })),
      ...scanned.repeatedPairs.map(p => ({ kind: "repeated_visual" as const, severity: "warning" as const, startMs: p.second.startMs, endMs: p.second.endMs, message: "重复画面" })),
      ...scanned.audioOnFrozen.map(r => ({ kind: "audio_on_frozen_visual" as const, severity: "warning" as const, startMs: r.startMs, endMs: r.endMs, message: "有声静画" })),
      ...scanned.silentActiveMotion.map(r => ({ kind: "silent_active_motion" as const, severity: "warning" as const, startMs: r.startMs, endMs: r.endMs, message: "静音动作" })),
    ];
    const suspectRangesMs = extractSuspectRangesFromIssues(localIssues);
    if (scanned.blackIntervals.length > 0 || scanned.freezeIntervals.length > 0 || scanned.repeatedPairs.length > 0) {
      extraFlags.push("visual_defect");
    }
    if (scanned.audioOnFrozen.length > 0 || scanned.silentActiveMotion.length > 0) {
      extraFlags.push("av_mismatch");
    }

    // 对白与旧稿核对（经 media-outbound-gateway 确定性放行全轨对白，local_only 与未勾选跨会话 library_import 零外发）。
    let dialogueEvidence: CandidateDialogueEvidence = {
      status: allowCandTranscript ? (facts.hasAudio ? "skipped" : "no_speech") : "not_authorized",
      sourceKind: "none",
      currentScriptOverlap: 0,
      staleScriptOverlap: 0,
      matchedCurrentClauses: [],
      matchedStaleClauses: [],
      note: allowCandTranscript
        ? (facts.hasAudio ? "未执行对白比对。" : "该候选视频不含音轨。")
        : candAccess.reason === "cross_session_library_import_unconfirmed"
          ? "该素材为跨会话引入的 library_import 且未经当轮 UI 选择器勾选，禁止启动识音或暴露语音文本。"
          : "当前请求处于 local_only 本地模式或受门禁限制，未启动识音且未暴露语音文本。",
    };
    let candTranscriptExposed = false;
    let candTranscriptRangesMs: TimeRangeMs[] = [];
    let asrCacheHit = false;
    let asrDurationMs = 0;
    let asrUnavailableGap: string | null = null;
    const speechRanges: TimeRangeMs[] = [signalScope];

    if (facts.hasAudio) {
      // 严守：未授权对白/转写时，绝不泄露转写片段或触发新 ASR；无外发前提下不向模型返回任何未许可语音文本。
      let words: SpeechBoundary[] | null = allowCandTranscript ? (embeddedWords ?? subtitleWords) : null;
      let speechSourceKind: CandidateDialogueEvidence["sourceKind"] = embeddedWords
        ? "tts_boundaries"
        : subtitleWords
          ? "subtitle_track"
          : "none";

      if (!words && allowCandTranscript) {
        const asrStartMs = performance.now();
        try {
          const leadMs = facts.audioLeadMs ?? 0;
          const cachedAsr = !input.forceRefresh ? readCachedAsrWords(blobs, cand.blob.digest, leadMs) : null;
          if (cachedAsr) {
            words = cachedAsr.words;
            speechSourceKind = "cached_asr";
            asrCacheHit = true;
          } else {
            const runAsr = options.transcribe ?? transcribeSource;
            try {
              const timing: SpeechTiming = await runInMediaLane(
                "asr",
                () => runAsr(file, batchSignal, undefined, leadMs),
                batchSignal,
              );
              words = timing.words;
              speechSourceKind = "asr";
              writeCachedAsrWords(blobs, {
                blobDigest: cand.blob.digest,
                audioLeadMs: leadMs,
                words: timing.words,
                ...(timing.uncertainMs?.length ? { uncertainMs: timing.uncertainMs } : {}),
              });
            } catch (error) {
              if (options.signal?.aborted || batchSignal.aborted) {
                throw createAbortError(options.signal ?? batchSignal);
              }
              dialogueEvidence = {
                status: "unavailable",
                sourceKind: "none",
                currentScriptOverlap: 0,
                staleScriptOverlap: 0,
                matchedCurrentClauses: [],
                matchedStaleClauses: [],
                note: error instanceof AgentError && error.code === "QUEUE_FULL"
                  ? "本机语音识别正忙，未能提取该候选对白。"
                  : "本机语音识别不可用或执行失败，无法核对音频口播内容。",
              };
              asrUnavailableGap = `asr_unavailable:${candidateKey}`;
            }
          }
        } finally {
          asrDurationMs = performance.now() - asrStartMs;
        }
      }

      if (words?.length) {
        const evalRes = evaluateDialogueAgainstScript(words, baseline.script, speechRanges, allowCandTranscript, speechSourceKind);
        dialogueEvidence = evalRes.evidence;
        candTranscriptExposed = evalRes.transcriptExposed;
        candTranscriptRangesMs = evalRes.transcriptRangesMs;
        if (evalRes.suspectRangesMs.length) suspectRangesMs.push(...evalRes.suspectRangesMs);
        if (evalRes.evidence.status === "stale_script_match") {
          extraFlags.push("stale_script_dialogue");
        } else if (evalRes.evidence.status === "mismatch") {
          extraFlags.push("dialogue_mismatch");
        }
      }
    }

    let kfPayload: CachedKeyframePayload | undefined;
    let kfCacheHit = false;
    let edgeVisuals: EdgeVisualSummary | undefined;
    let edgeCacheHit = false;
    let keyframeDurationMs = 0;

    if (allowCandVisual) {
      const plannedPreferredTimesMs: number[] = [];
      if (input.plannedSegments?.length) {
        const mediaDurationMs =
          typeof facts.videoDurationMs === "number" && Number.isFinite(facts.videoDurationMs)
            ? facts.videoDurationMs
            : 0;
        if (mediaDurationMs > 0) {
          const candArtifactId = "artifactId" in cand && typeof cand.artifactId === "string"
            ? cand.artifactId
            : "artifact" in cand && cand.artifact && typeof cand.artifact === "object" && "id" in cand.artifact && typeof cand.artifact.id === "string"
              ? cand.artifact.id
              : undefined;
          const candRevisionId = "revisionId" in cand && typeof cand.revisionId === "string"
            ? cand.revisionId
            : undefined;
          const candBlobId = cand.blob.id;
          const seen = new Set<number>();
          const pushMidpoint = (startMs: number, endMs: number) => {
            if (!(endMs > startMs)) return;
            const mid = Math.floor((startMs + endMs) / 2);
            if (!seen.has(mid)) {
              seen.add(mid);
              plannedPreferredTimesMs.push(mid);
            }
          };
          for (const seg of input.plannedSegments) {
            const segArtifactId = typeof seg.artifactId === "string" && seg.artifactId.trim() ? seg.artifactId.trim() : undefined;
            const segRevisionId = typeof seg.revisionId === "string" && seg.revisionId.trim() ? seg.revisionId.trim() : undefined;
            const segBlobId = typeof seg.blobId === "string" && seg.blobId.trim() ? seg.blobId.trim() : undefined;
            if (!segRevisionId && !segBlobId) continue;
            if (segArtifactId !== undefined && candArtifactId !== segArtifactId) continue;
            if (segRevisionId !== undefined && candRevisionId !== segRevisionId) continue;
            if (segBlobId !== undefined && candBlobId !== segBlobId) continue;
            if (
              typeof seg.startMs !== "number" ||
              !Number.isFinite(seg.startMs) ||
              seg.startMs < 0 ||
              typeof seg.durationMs !== "number" ||
              !Number.isFinite(seg.durationMs) ||
              seg.durationMs <= 0
            ) {
              continue;
            }
            const winStartMs = Math.max(0, seg.startMs);
            const winEndMs = Math.min(mediaDurationMs, seg.startMs + seg.durationMs);
            if (!(winEndMs > winStartMs)) continue;
            pushMidpoint(winStartMs, winEndMs);
          }
        }
      }
      const candidateMaxFrames = explicitMaxFrames !== undefined
        ? explicitMaxFrames
        : Math.min(8, Math.max(4, scanned.shotSegments.length));
      const kfStartMs = performance.now();
      try {
        const extracted = await extractLowResKeyframesCached(blobs, cand.blob.digest, file, facts, {
          ...(suspectRangesMs.length ? { suspectRangesMs } : {}),
          ...(extraSuspectTimes.length ? { suspectTimesMs: extraSuspectTimes } : {}),
          ...(plannedPreferredTimesMs.length ? { preferredTimesMs: plannedPreferredTimesMs } : {}),
          maxFrames: candidateMaxFrames,
          ...(input.forceRefresh ? { forceRefresh: true } : {}),
          ...(allowBoundaryScanReuse && reusableBoundaryScan ? { reusableBoundaryScan } : {}),
          signal: batchSignal,
        });
        kfPayload = extracted.payload;
        kfCacheHit = extracted.cacheHit;
        edgeVisuals = extracted.payload.plan.edgeVisuals;
      } finally {
        keyframeDurationMs = performance.now() - kfStartMs;
      }
    } else {
      extraFlags.push("unverified_visual");
      // 仅本地计算并按版本/范围缓存轻量首尾边缘摘要供连续性分析，绝不解码高清、不读取外发帧缓存、不外发任何帧。
      const edgeStartMs = performance.now();
      try {
        const edgeRes = await extractLocalEdgeVisualsCached(blobs, cand.blob.digest, file, facts, {
          ...(suspectRangesMs.length ? { suspectRangesMs } : {}),
          ...(input.forceRefresh ? { forceRefresh: true } : {}),
          ...(allowBoundaryScanReuse && reusableBoundaryScan ? { reusableBoundaryScan } : {}),
          signal: batchSignal,
        });
        edgeVisuals = edgeRes.edgeVisuals;
        edgeCacheHit = edgeRes.cacheHit;
      } finally {
        keyframeDurationMs = performance.now() - edgeStartMs;
      }
    }

    return {
      facts,
      probeCacheHit,
      probeDurationMs,
      scanned,
      sigHit,
      signalDurationMs,
      suspectRangesMs,
      extraFlags,
      dialogueEvidence,
      candTranscriptExposed,
      candTranscriptRangesMs,
      asrCacheHit,
      asrDurationMs,
      asrUnavailableGap,
      ...(kfPayload ? { kfPayload } : {}),
      kfCacheHit,
      ...(edgeVisuals ? { edgeVisuals } : {}),
      edgeCacheHit,
      keyframeDurationMs,
    };
  };

  // 有界并发预取全部视频候选（同批相同 blobDigest 自动串行排队以复用缓存且避免重复 ASR/FFmpeg）。
  const videoTasks = preparedCandidates.filter(p => p.cand.mediaKind === "video");
  const prefetchedVideos = new Map<number, PrefetchedVideoAnalysis>();
  if (videoTasks.length > 0) {
    const batchAbort = new AbortController();
    const onParentAbort = () => {
      if (!batchAbort.signal.aborted) {
        batchAbort.abort(options.signal?.reason);
      }
    };
    if (options.signal) {
      if (options.signal.aborted) throw createAbortError(options.signal);
      options.signal.addEventListener("abort", onParentAbort, { once: true });
    }
    const inflightByDigest = new Map<string, Promise<void>>();
    let nextTaskPos = 0;
    const fatalState: { entry: { idx: number; error: unknown } | null } = { entry: null };
    const recordFatal = (idx: number, error: unknown): void => {
      if (fatalState.entry === null || idx < fatalState.entry.idx) {
        fatalState.entry = { idx, error };
      }
    };
    const workerCount = Math.min(INSPECT_CANDIDATE_CONCURRENCY, videoTasks.length);
    const runWorker = async (): Promise<void> => {
      while (true) {
        if (options.signal?.aborted || batchAbort.signal.aborted || fatalState.entry !== null) return;
        const pos = nextTaskPos++;
        if (pos >= videoTasks.length) return;
        const prep = videoTasks[pos]!;
        const digestKey = prep.cand.blob.digest;
        const prevDigestTail = inflightByDigest.get(digestKey);
        let releaseDigest!: () => void;
        const curDigestPromise = new Promise<void>(resolve => { releaseDigest = resolve; });
        const chainedTail = prevDigestTail ? prevDigestTail.then(() => curDigestPromise) : curDigestPromise;
        inflightByDigest.set(digestKey, chainedTail);
        try {
          if (prevDigestTail) {
            await prevDigestTail;
          }
          if (options.signal?.aborted || batchAbort.signal.aborted || fatalState.entry !== null) return;
          const result = await analyzeVideoCandidate(prep, batchAbort.signal);
          prefetchedVideos.set(prep.idx, result);
        } catch (error) {
          // 1) 外部调用方主动中止：不参与 fatal 竞选，统一由 Promise.all 后按外部 signal 抛出标准 AbortError。
          if (options.signal?.aborted) {
            return;
          }
          // 2) 同伴率先失败触发内部 batchAbort 所连带抛出的普通 AbortError：绝不覆盖同伴真实业务根因异常。
          const isInternalCascadeAbort =
            batchAbort.signal.aborted
            && !(error instanceof AgentToolError)
            && !(error instanceof AgentError)
            && (error as { name?: unknown })?.name === "AbortError";
          if (isInternalCascadeAbort) {
            return;
          }
          // 3) 仅真实根因异常参与最小 idx 确定性竞选，并立即中止其余在途与未启动任务。
          recordFatal(prep.idx, error);
          if (!batchAbort.signal.aborted) {
            batchAbort.abort(error);
          }
          return;
        } finally {
          releaseDigest();
          if (inflightByDigest.get(digestKey) === chainedTail) {
            inflightByDigest.delete(digestKey);
          }
        }
      }
    };
    try {
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    } finally {
      options.signal?.removeEventListener("abort", onParentAbort);
    }
    if (options.signal?.aborted) throw createAbortError(options.signal);
    if (fatalState.entry !== null) throw fatalState.entry.error;
  }

  // 严格按 resolvedCandidates 原始下标 0..N-1 串行执行上下文去重、mediaBlocks 拼装、收据落库与统计汇总。
  for (const prep of preparedCandidates) {
    if (options.signal?.aborted) throw createAbortError(options.signal);
    const {
      idx,
      cand,
      candidateKey,
      file,
      candAccess,
      allowCandVisual,
      flowOriginalProtected,
      preliminaryFlags,
    } = prep;
    if (!allowCandVisual && candAccess.reason === "cross_session_library_import_unconfirmed") {
      unverifiableGaps.add(
        `cross_session_library_import_unconfirmed:${candidateKey}（该素材为跨会话引入的 library_import 且未经当轮 UI 选择器勾选，严禁向模型外发画面帧或转写）`,
      );
    }

    if (cand.mediaKind === "image") {
      let visualSent = false;
      let sampledFrames: SampledKeyframeReceiptEntry[] = [];
      if (allowCandVisual) {
        const stillEvidenceKey = hashVisualEvidenceKey({
          actorId: scope.ownerId,
          conversationId: scope.conversationId,
          requestId: context.requestId,
          executionEpoch: context.executionEpoch,
          sessionId: options.sessionId ?? null,
          actionSourceMessageId: context.actionSourceMessageId,
          authScope: `inspect:img:${executionDomainTag}:${cand.isLibraryImport ? "lib" : "work"}`,
          artifactId: cand.artifactId,
          revisionId: cand.revisionId,
          blobId: cand.blob.id,
          blobDigest: cand.blob.digest,
          baselineFingerprint: baseline.baselineFingerprint,
          timeMs: 0,
          resolutionTier: "low_512",
          cropKey: "full",
        });
        if (canDedupEvidenceKey(stillEvidenceKey)) {
          sampledFrames = [{
            timeMs: 0,
            role: "still",
            reason: "静态图候选",
            frameDigest: cand.blob.digest.slice(0, 16),
            width: 0,
            height: 0,
            bytes: 0,
          }];
          cacheStats.turnImageDeduped += 1;
          mediaBlocks.push({ type: "text", text: `[候选 ${candidateKey} 静态图 digest=${cand.blob.digest.slice(0, 12)} 已在本轮当前上下文展示，直接复用]` });
        } else {
          const { bytes: rawImg, mimeType } = await readModelImage(file, cand.mimeType, cand.blob.size_bytes, options.signal);
          const compact = await compressLowResJpeg(rawImg, mimeType);
          const frameDigest = sha256Hex(Buffer.from(compact.dataBase64, "base64")).slice(0, 16);
          sampledFrames = [{
            timeMs: 0,
            role: "still",
            reason: "静态图候选",
            frameDigest,
            width: compact.width,
            height: compact.height,
            bytes: compact.bytes,
          }];
          if (!options.liveContextVisualKeys) deliveredFrameKeys.add(stillEvidenceKey);
          const imgBlock = { type: "image" as const, data: compact.dataBase64, mimeType: compact.mimeType };
          emittedVisualEvidence.push({
            k: stillEvidenceKey,
            d: shotImageBlockDigest(imgBlock),
          });
          mediaBlocks.push({ type: "text", text: `[候选 ${candidateKey} 静态图 source=${cand.sourceChannel} digest=${cand.blob.digest.slice(0, 12)}]` });
          mediaBlocks.push(imgBlock);
        }
        visualSent = true;
        anyVisualSent = true;
      } else {
        preliminaryFlags.push("unverified_visual");
      }

      const imgAuthMode: DirectorShotVisualAuthMode = visualSent ? "full" : "none";
      const stampedImgFrames = sampledFrames.map(f => ({
        ...f,
        ...(visualSent ? { sentAt: now } : {}),
      }));
      const receiptId = mintReceiptId({
        ownerId: scope.ownerId,
        conversationId: scope.conversationId,
        workId: input.workId,
        blobDigest: cand.blob.digest,
        revisionId: cand.revisionId,
        frameDigests: stampedImgFrames.map(f => f.frameDigest),
        timesMs: stampedImgFrames.map(f => f.timeMs),
        visualSentToModel: visualSent,
        scriptDigest: baseline.script.scriptDigest,
        referenceDigests: baseline.referenceDigests,
        visualAuthMode: imgAuthMode,
        usage: "shot_selection",
      });
      saveWorkReceipt(db, blobs, now, { ...scope, workId: input.workId }, {
        receiptId,
        workId: input.workId,
        artifactId: cand.artifactId,
        revisionId: cand.revisionId,
        revisionNumber: cand.revisionNumber,
        blobId: cand.blob.id,
        blobDigest: cand.blob.digest,
        mediaKind: "image",
        inspectedAt: now,
        visualSentToModel: visualSent,
        transcriptExposed: false,
        visualAuthMode: imgAuthMode,
        authorizedRangesMs: null,
        usage: "shot_selection",
        sampledFrames: stampedImgFrames,
        deduplicatedCount: 0,
        suspectCount: 0,
        referenceDigests: baseline.referenceDigests,
        scriptDigest: baseline.script.scriptDigest,
        dialogueStatus: "no_speech",
        localSignals: {
          blackCount: 0,
          freezeCount: 0,
          repeatedCount: 0,
          avRiskCount: 0,
          shotBoundaryCount: 0,
          hasAudio: false,
          durationMs: null,
        },
      }, context.pendingShotReceipts);
      candidateReports.push({
        candidateKey,
        ref: cand.ref,
        mediaKind: "image",
        sourceChannel: cand.sourceChannel,
        provider: cand.provider,
        receiptId,
        cacheHit: false,
        staleRevision: cand.staleRevision,
        flowOriginalProtected,
        visualSent,
        transcriptExposed: false,
        technical: { durationMs: null, width: null, height: null, frameRate: null, hasAudio: false },
        localSignals: {
          blackCount: 0,
          freezeCount: 0,
          repeatedCount: 0,
          avRiskCount: 0,
          shotBoundariesMs: [],
          suspectRangesMs: [],
          cleanWindowsMs: [],
          detectedShots: [],
        },
        dialogueEvidence: {
          status: "no_speech",
          sourceKind: "none",
          currentScriptOverlap: 0,
          staleScriptOverlap: 0,
          matchedCurrentClauses: [],
          matchedStaleClauses: [],
          note: "静态图片不含音轨。",
        },
        sampledFrames,
        deduplicatedFrameCount: 0,
        suspectFrameCount: 0,
        preliminaryFlags,
      });
      continue;
    }

    const prefetched = prefetchedVideos.get(idx)!;
    const {
      facts,
      probeCacheHit,
      probeDurationMs,
      scanned,
      sigHit,
      signalDurationMs,
      suspectRangesMs,
      extraFlags,
      dialogueEvidence,
      candTranscriptExposed,
      candTranscriptRangesMs,
      asrCacheHit,
      asrDurationMs,
      asrUnavailableGap,
      kfPayload,
      kfCacheHit,
      edgeVisuals,
      edgeCacheHit,
      keyframeDurationMs,
    } = prefetched;
    const durationMs = facts.videoDurationMs;
    probeElapsedMs += probeDurationMs;
    signalElapsedMs += signalDurationMs;
    asrElapsedMs += asrDurationMs;
    keyframeElapsedMs += keyframeDurationMs;
    if (probeCacheHit) cacheStats.probeCacheHits += 1;
    if (sigHit) cacheStats.signalCacheHits += 1;
    if (asrCacheHit) cacheStats.asrCacheHits += 1;
    if (kfCacheHit) cacheStats.keyframeCacheHits += 1;
    if (asrUnavailableGap) unverifiableGaps.add(asrUnavailableGap);
    if (candTranscriptExposed) anyTranscriptExposed = true;
    preliminaryFlags.push(...extraFlags);

    let sampledFrames: SampledKeyframeReceiptEntry[] = [];
    let deduplicatedFrameCount = 0;
    let suspectFrameCount = 0;
    let visualSent = false;
    let candVisualAuthScope: string | undefined;
    const candVisualAuthMode: DirectorShotVisualAuthMode = allowCandVisual ? "full" : "none";

    if (allowCandVisual && kfPayload) {
      deduplicatedFrameCount = kfPayload.plan.deduplicatedCount;
      suspectFrameCount = kfPayload.plan.suspectCount;
      const candAuthScope = JSON.stringify([
        "inspect:video",
        executionDomainTag,
        cand.isLibraryImport ? "lib" : "work",
        "full",
      ]);
      candVisualAuthScope = candAuthScope;

      // 逐帧先完成真实放入返回块或同轮严格实发去重，再记账该帧 sentAt 与同镜去重覆盖时刻，绝不按整批帧数预置 visualSent。
      const pendingBlocks: ShotToolContentBlock[] = [];
      const deliveredFrames: SampledKeyframeReceiptEntry[] = [];
      for (const frame of kfPayload.frames) {
        const frameEvidenceKey = hashVisualEvidenceKey({
          actorId: scope.ownerId,
          conversationId: scope.conversationId,
          requestId: context.requestId,
          executionEpoch: context.executionEpoch,
          sessionId: options.sessionId ?? null,
          actionSourceMessageId: context.actionSourceMessageId,
          authScope: candAuthScope,
          artifactId: cand.artifactId,
          revisionId: cand.revisionId,
          blobId: cand.blob.id,
          blobDigest: cand.blob.digest,
          baselineFingerprint: baseline.baselineFingerprint,
          timeMs: frame.timeMs,
          resolutionTier: "low_512",
          cropKey: "full",
        });
        const dedupVerifiedTimesMs = sanitizeDedupVerifiedTimesMs(
          frame.dedupVerifiedTimesMs,
          frame.timeMs,
          dt => dt < durationMs,
        );
        const shotWindowMs = frame.shotWindowMs
          ? { startMs: frame.shotWindowMs.startMs, endMs: frame.shotWindowMs.endMs }
          : undefined;
        const shotTag = frame.shotIndex !== undefined && shotWindowMs
          ? ` shot=#${frame.shotIndex} window=${shotWindowMs.startMs}..${shotWindowMs.endMs}ms`
          : "";
        if (canDedupEvidenceKey(frameEvidenceKey)) {
          cacheStats.turnImageDeduped += 1;
          pendingBlocks.push({
            type: "text",
            text: `[${candidateKey} receipt=__RCPT__${shotTag} t=${frame.timeMs}ms role=${frame.role} 已在本轮当前上下文展示，直接复用]`,
          });
          deliveredFrames.push({
            timeMs: frame.timeMs,
            role: frame.role,
            reason: frame.reason,
            frameDigest: frame.frameDigest,
            width: frame.width,
            height: frame.height,
            bytes: frame.bytes,
            ...(frame.shotIndex !== undefined ? { shotIndex: frame.shotIndex } : {}),
            ...(shotWindowMs ? { shotWindowMs } : {}),
            sentAt: now,
            authScope: candAuthScope,
            ...(dedupVerifiedTimesMs ? { dedupVerifiedTimesMs } : {}),
          });
        } else {
          if (!options.liveContextVisualKeys) deliveredFrameKeys.add(frameEvidenceKey);
          const imgBlock = { type: "image" as const, data: frame.dataBase64, mimeType: frame.mimeType };
          emittedVisualEvidence.push({
            k: frameEvidenceKey,
            d: shotImageBlockDigest(imgBlock),
          });
          pendingBlocks.push({
            type: "text",
            text: `[${candidateKey} receipt=__RCPT__ source=${cand.sourceChannel}${shotTag} t=${frame.timeMs}ms role=${frame.role} ${frame.reason} ${frame.width}x${frame.height}]`,
          });
          pendingBlocks.push(imgBlock);
          deliveredFrames.push({
            timeMs: frame.timeMs,
            role: frame.role,
            reason: frame.reason,
            frameDigest: frame.frameDigest,
            width: frame.width,
            height: frame.height,
            bytes: frame.bytes,
            ...(frame.shotIndex !== undefined ? { shotIndex: frame.shotIndex } : {}),
            ...(shotWindowMs ? { shotWindowMs } : {}),
            sentAt: now,
            authScope: candAuthScope,
            ...(dedupVerifiedTimesMs ? { dedupVerifiedTimesMs } : {}),
          });
        }
      }
      sampledFrames = deliveredFrames;
      visualSent = sampledFrames.some(f => Boolean(f.sentAt));
      if (visualSent) anyVisualSent = true;
      const effectiveCandAuthMode: DirectorShotVisualAuthMode = visualSent ? candVisualAuthMode : "none";
      const tempReceiptId = mintReceiptId({
        ownerId: scope.ownerId,
        conversationId: scope.conversationId,
        workId: input.workId,
        blobDigest: cand.blob.digest,
        revisionId: cand.revisionId,
        frameDigests: sampledFrames.map(f => f.frameDigest),
        timesMs: sampledFrames.map(f => f.timeMs),
        visualSentToModel: visualSent,
        scriptDigest: baseline.script.scriptDigest,
        referenceDigests: baseline.referenceDigests,
        visualAuthMode: effectiveCandAuthMode,
        authorizedRangesMs: null,
        authorizedTimesMs: null,
        transcriptRangesMs: candTranscriptExposed ? candTranscriptRangesMs : null,
        usage: "shot_selection",
      });
      for (const blk of pendingBlocks) {
        mediaBlocks.push(blk.type === "text" ? { type: "text", text: blk.text.replace("__RCPT__", tempReceiptId) } : blk);
      }
    }

    const effectiveCandAuthMode: DirectorShotVisualAuthMode = visualSent ? candVisualAuthMode : "none";
    const receiptId = mintReceiptId({
      ownerId: scope.ownerId,
      conversationId: scope.conversationId,
      workId: input.workId,
      blobDigest: cand.blob.digest,
      revisionId: cand.revisionId,
      frameDigests: sampledFrames.map(f => f.frameDigest),
      timesMs: sampledFrames.map(f => f.timeMs),
      visualSentToModel: visualSent,
      scriptDigest: baseline.script.scriptDigest,
      referenceDigests: baseline.referenceDigests,
      visualAuthMode: effectiveCandAuthMode,
      authorizedRangesMs: null,
      authorizedTimesMs: null,
      transcriptRangesMs: candTranscriptExposed ? candTranscriptRangesMs : null,
      usage: "shot_selection",
    });

    const cleanWindowsMs: TimeRangeMs[] = scanned.shotSegments
      .filter(seg => seg.endMs - seg.startMs >= 500 && seg.midLuma >= 14)
      .filter(seg =>
        !scanned.blackIntervals.some(b => b.startMs < seg.endMs && b.endMs > seg.startMs)
        && !scanned.freezeIntervals.some(f => f.startMs < seg.endMs && f.endMs > seg.startMs),
      )
      .slice(0, 24)
      .map(seg => ({ startMs: seg.startMs, endMs: seg.endMs }));

    const rawDetectedShots = kfPayload?.plan.detectedShots?.length
      ? kfPayload.plan.detectedShots.map(s => ({
          shotIndex: s.shotIndex,
          startMs: s.startMs,
          endMs: s.endMs,
        }))
      : scanned.shotSegments.map((seg, segIdx) => ({
          shotIndex: segIdx + 1,
          startMs: seg.startMs,
          endMs: seg.endMs,
        }));
    const detectedShots = rawDetectedShots.map(s => {
      const matchedFrame = sampledFrames.find(f => f.shotIndex === s.shotIndex)
        ?? sampledFrames.find(f => f.timeMs >= s.startMs && f.timeMs < s.endMs);
      return {
        shotIndex: s.shotIndex,
        startMs: s.startMs,
        endMs: s.endMs,
        durationMs: Math.max(0, s.endMs - s.startMs),
        anchorTimeMs: matchedFrame ? matchedFrame.timeMs : null,
      };
    });

    saveWorkReceipt(db, blobs, now, { ...scope, workId: input.workId }, {
      receiptId,
      workId: input.workId,
      artifactId: cand.artifactId,
      revisionId: cand.revisionId,
      revisionNumber: cand.revisionNumber,
      blobId: cand.blob.id,
      blobDigest: cand.blob.digest,
      mediaKind: "video",
      inspectedAt: now,
      visualSentToModel: visualSent,
      transcriptExposed: candTranscriptExposed,
      ...(candTranscriptExposed && candTranscriptRangesMs.length > 0 ? { transcriptRangesMs: candTranscriptRangesMs } : {}),
      visualAuthMode: effectiveCandAuthMode,
      authorizedRangesMs: null,
      ...(candVisualAuthScope ? { authScope: candVisualAuthScope } : {}),
      usage: "shot_selection",
      sampledFrames,
      deduplicatedCount: deduplicatedFrameCount,
      suspectCount: suspectFrameCount,
      referenceDigests: baseline.referenceDigests,
      scriptDigest: baseline.script.scriptDigest,
      dialogueStatus: dialogueEvidence.status,
      localSignals: {
        blackCount: scanned.blackIntervals.length,
        freezeCount: scanned.freezeIntervals.length,
        repeatedCount: scanned.repeatedPairs.length,
        avRiskCount: scanned.audioOnFrozen.length + scanned.silentActiveMotion.length,
        shotBoundaryCount: scanned.shotSegments.length,
        hasAudio: facts.hasAudio,
        durationMs,
      },
    }, context.pendingShotReceipts);

    edgeVisualsByKey.set(candidateKey, {
      ...(edgeVisuals ? { edge: edgeVisuals } : {}),
      width: facts.displayWidth ?? facts.width,
      height: facts.displayHeight ?? facts.height,
    });

    const shotFpsByShotIndex = new Map<number, VisualBandFingerprint[]>();
    for (const shot of detectedShots) {
      const fpsList: VisualBandFingerprint[] = [];
      for (const seg of scanned.shotSegments) {
        if (!seg.fingerprints?.length) continue;
        const ov = Math.min(shot.endMs, seg.endMs) - Math.max(shot.startMs, seg.startMs);
        if (ov <= 0) continue;
        for (const rawFp of seg.fingerprints) {
          const parsed = deserializeVisualBandFingerprint(rawFp);
          if (parsed) fpsList.push(parsed);
        }
      }
      if (fpsList.length > 0) shotFpsByShotIndex.set(shot.shotIndex, fpsList);
    }
    candidateShotFingerprints.set(candidateReports.length, shotFpsByShotIndex);

    // 单人正脸纯几何构图 + 参考形象/工牌一致性探测（严格受 candAccess.visualAllowed 与 turnVisualBlocked 门禁控制，零特定物体硬编码）：
    // 对时长 >= 2500ms 的候选区间额外加探尾段代表时刻（约 85% 处），综合取 max(chestBadgeBottomRatio) 与 min(refBadgeZoneVisibleRatio)，
    // 捕获持续推近镜头在尾段压字幕或被底边裁切胸牌的风险。
    let framingGeometry: PortraitFramingGeometry | undefined;
    let referenceMatch: CandidateReferenceMatch | undefined;
    let chestSubtitleOverlapRisk: boolean | undefined;
    const candidateWarnings: string[] = [];
    const frameW = facts.displayWidth ?? facts.width;
    const frameH = facts.displayHeight ?? facts.height;
    const allowGeometryProbe = candAccess.visualAllowed
      && !turnVisualBlocked
      && (allowCandVisual || Boolean(options.probePortraitGeometry));
    if (frameW && frameH && allowGeometryProbe) {
      const matchedPlanned = input.plannedSegments?.find(
        seg => (cand.revisionId && seg.revisionId === cand.revisionId) || (seg.blobId && seg.blobId === cand.blob.id),
      );
      const maxValidMs = Math.max(0, durationMs - 1);
      const hasPlannedWindow = Boolean(
        matchedPlanned
        && typeof matchedPlanned.startMs === "number"
        && Number.isFinite(matchedPlanned.startMs)
        && typeof matchedPlanned.durationMs === "number"
        && Number.isFinite(matchedPlanned.durationMs)
        && matchedPlanned.durationMs > 0,
      );
      const clipStartMs = hasPlannedWindow
        ? Math.max(0, Math.min(maxValidMs, Math.round(matchedPlanned!.startMs!)))
        : 0;
      const clipEndMs = hasPlannedWindow
        ? Math.max(clipStartMs, Math.min(durationMs, Math.round(matchedPlanned!.startMs! + matchedPlanned!.durationMs!)))
        : durationMs;
      const clipDurationMs = Math.max(0, clipEndMs - clipStartMs);
      const plannedMidMs = hasPlannedWindow
        ? Math.max(0, Math.min(maxValidMs, Math.round(clipStartMs + clipDurationMs / 2)))
        : null;
      const primaryProbeTimeMs = Math.max(
        0,
        Math.min(
          maxValidMs,
          plannedMidMs
            ?? detectedShots[0]?.anchorTimeMs
            ?? sampledFrames[0]?.timeMs
            ?? Math.round(durationMs / 2),
        ),
      );
      const probeTimesMs: number[] = [primaryProbeTimeMs];
      if (clipDurationMs >= 2500) {
        const tailProbeTimeMs = Math.max(0, Math.min(maxValidMs, clipStartMs + Math.round(clipDurationMs * 0.85)));
        if (Math.abs(tailProbeTimeMs - primaryProbeTimeMs) >= 300) {
          probeTimesMs.push(tailProbeTimeMs);
        }
      }
      const geometryProbe = options.probePortraitGeometry ?? probeSingleFrontalFaceGeometry;
      try {
        const probeResults: SingleFrontalFaceGeometryProbeResult[] = [];
        for (const tMs of probeTimesMs) {
          if (options.signal?.aborted) throw createAbortError(options.signal);
          const raw = await geometryProbe({
            filePath: file,
            timeMs: tMs,
            width: frameW,
            height: frameH,
            ...(primaryReferenceImagePath ? { referenceImagePath: primaryReferenceImagePath } : {}),
            ...(options.signal ? { signal: options.signal } : {}),
          });
          if (raw) probeResults.push(raw);
        }
        if (probeResults.length > 0) {
          const scaleRank: Record<PortraitFramingGeometry["shotScale"], number> = { wide: 0, medium: 1, close: 2 };
          let mergedFraming: PortraitFramingGeometry | null = null;
          for (const item of probeResults) {
            const g = computePortraitFramingGeometry(item);
            if (!g) continue;
            if (!mergedFraming) {
              mergedFraming = { ...g };
            } else {
              mergedFraming = {
                shotScale: scaleRank[g.shotScale] > scaleRank[mergedFraming.shotScale] ? g.shotScale : mergedFraming.shotScale,
                chestClippedAtBottom: mergedFraming.chestClippedAtBottom || g.chestClippedAtBottom,
                overlapsBottomSubtitleSafeZone: mergedFraming.overlapsBottomSubtitleSafeZone || g.overlapsBottomSubtitleSafeZone,
              };
            }
          }
          if (mergedFraming) framingGeometry = mergedFraming;

          let maxChestBadgeBottomRatio: number | undefined;
          let minBadgeZoneVisibleRatio: number | undefined;
          for (const item of probeResults) {
            if (typeof item.chestBadgeBottomRatio === "number" && Number.isFinite(item.chestBadgeBottomRatio)) {
              maxChestBadgeBottomRatio = maxChestBadgeBottomRatio === undefined
                ? item.chestBadgeBottomRatio
                : Math.max(maxChestBadgeBottomRatio, item.chestBadgeBottomRatio);
            }
            if (typeof item.refBadgeZoneVisibleRatio === "number" && Number.isFinite(item.refBadgeZoneVisibleRatio)) {
              minBadgeZoneVisibleRatio = minBadgeZoneVisibleRatio === undefined
                ? item.refBadgeZoneVisibleRatio
                : Math.min(minBadgeZoneVisibleRatio, item.refBadgeZoneVisibleRatio);
            }
          }

          const refCheckedProbes = probeResults.filter(r => r.refMatchChecked === true);
          const baseRefProbe = refCheckedProbes[0];
          const fallbackBadgeZoneNcc = baseRefProbe?.refBadgeZoneNcc === undefined
            ? refCheckedProbes.find(r => typeof r.refBadgeZoneNcc === "number" && Number.isFinite(r.refBadgeZoneNcc))?.refBadgeZoneNcc
            : undefined;
          const fallbackBadgeZoneChromaL1 = baseRefProbe?.refBadgeZoneChromaL1 === undefined
            ? refCheckedProbes.find(r => typeof r.refBadgeZoneChromaL1 === "number" && Number.isFinite(r.refBadgeZoneChromaL1))?.refBadgeZoneChromaL1
            : undefined;
          const mergedRefProbe: SingleFrontalFaceGeometryProbeResult | null = baseRefProbe
            ? {
                ...baseRefProbe,
                ...(maxChestBadgeBottomRatio !== undefined ? { chestBadgeBottomRatio: maxChestBadgeBottomRatio } : {}),
                ...(minBadgeZoneVisibleRatio !== undefined ? { refBadgeZoneVisibleRatio: minBadgeZoneVisibleRatio } : {}),
                ...(fallbackBadgeZoneNcc !== undefined ? { refBadgeZoneNcc: fallbackBadgeZoneNcc } : {}),
                ...(fallbackBadgeZoneChromaL1 !== undefined ? { refBadgeZoneChromaL1: fallbackBadgeZoneChromaL1 } : {}),
              }
            : null;
          const matchedRef = classifyPortraitReferenceMatch(mergedRefProbe);
          if (matchedRef) {
            referenceMatch = matchedRef;
            if (matchedRef.identityDriftRisk === "high") {
              preliminaryFlags.push("identity_drift_high");
              candidateWarnings.push(
                `人脸刚性结构偏离参考图较高（faceStructNcc=${matchedRef.faceStructNcc?.toFixed(3) ?? "na"} < 0.55），存在明显跨人漂移风险，开场与核心口播段应回避。`,
              );
            }
            if (matchedRef.chestBadgeMismatchRisk === "high") {
              preliminaryFlags.push("chest_badge_mismatch_high");
              const metrics: string[] = [];
              if (matchedRef.chestNcc !== null) metrics.push(`chestNcc=${matchedRef.chestNcc.toFixed(3)}`);
              if (matchedRef.chestChromaL1 !== null) metrics.push(`chestChromaL1=${matchedRef.chestChromaL1.toFixed(1)}`);
              if (matchedRef.badgeZoneNcc !== undefined && matchedRef.badgeZoneNcc !== null) {
                metrics.push(`badgeZoneNcc=${matchedRef.badgeZoneNcc.toFixed(3)}`);
              }
              if (matchedRef.badgeZoneChromaL1 !== undefined && matchedRef.badgeZoneChromaL1 !== null) {
                metrics.push(`badgeZoneChromaL1=${matchedRef.badgeZoneChromaL1.toFixed(1)}`);
              }
              if (matchedRef.badgeZoneClipped && matchedRef.badgeZoneVisibleRatio !== undefined && matchedRef.badgeZoneVisibleRatio !== null) {
                metrics.push(`badgeZoneVisibleRatio=${matchedRef.badgeZoneVisibleRatio.toFixed(2)}`);
              }
              candidateWarnings.push(
                `胸前工牌/服饰区域与参考图差异明显（${metrics.join("，")}），选用前须结合 1280px 高清帧复核胸前标识与服饰一致性。`,
              );
            }
          }
          if (maxChestBadgeBottomRatio !== undefined || minBadgeZoneVisibleRatio !== undefined) {
            const bottomOverlap =
              maxChestBadgeBottomRatio !== undefined
              && maxChestBadgeBottomRatio >= CHEST_SUBTITLE_OVERLAP_BOTTOM_RATIO;
            const badgeZoneClipped =
              minBadgeZoneVisibleRatio !== undefined
              && minBadgeZoneVisibleRatio < CHEST_BADGE_ZONE_MIN_VISIBLE_RATIO;
            chestSubtitleOverlapRisk = bottomOverlap || badgeZoneClipped;
            if (chestSubtitleOverlapRisk) {
              preliminaryFlags.push("chest_subtitle_overlap_risk");
              const overlapMetrics: string[] = [];
              if (maxChestBadgeBottomRatio !== undefined) {
                overlapMetrics.push(
                  `chestBadgeBottomRatio=${maxChestBadgeBottomRatio.toFixed(2)}${bottomOverlap ? ` >= ${CHEST_SUBTITLE_OVERLAP_BOTTOM_RATIO.toFixed(2)}` : ""}`,
                );
              }
              if (badgeZoneClipped && minBadgeZoneVisibleRatio !== undefined) {
                overlapMetrics.push(
                  `refBadgeZoneVisibleRatio=${minBadgeZoneVisibleRatio.toFixed(2)} < ${CHEST_BADGE_ZONE_MIN_VISIBLE_RATIO.toFixed(2)}（胸牌区底边裁切风险）`,
                );
              }
              candidateWarnings.push(
                `近景胸前工牌/标识下沿偏低或存在裁切风险（${overlapMetrics.join("，")}），易与底部字幕重叠或被画面底边裁切，建议改选更稳中景或微调构图避让字幕。`,
              );
            }
          }
        }
      } catch (error) {
        if (options.signal?.aborted) throw createAbortError(options.signal);
      }
    }

    candidateReports.push({
      candidateKey,
      ref: cand.ref,
      mediaKind: "video",
      sourceChannel: cand.sourceChannel,
      provider: cand.provider,
      receiptId,
      cacheHit: sigHit || kfCacheHit || edgeCacheHit,
      staleRevision: cand.staleRevision,
      flowOriginalProtected,
      visualSent,
      transcriptExposed: candTranscriptExposed,
      technical: {
        durationMs,
        width: facts.displayWidth ?? facts.width,
        height: facts.displayHeight ?? facts.height,
        frameRate: facts.frameRate,
        hasAudio: facts.hasAudio,
      },
      localSignals: {
        blackCount: scanned.blackIntervals.length,
        freezeCount: scanned.freezeIntervals.length,
        repeatedCount: scanned.repeatedPairs.length,
        avRiskCount: scanned.audioOnFrozen.length + scanned.silentActiveMotion.length,
        shotBoundariesMs: scanned.shotSegments.map(s => s.startMs),
        suspectRangesMs,
        cleanWindowsMs,
        detectedShots,
      },
      ...(framingGeometry ? { framingGeometry } : {}),
      ...(referenceMatch ? { referenceMatch } : {}),
      ...(chestSubtitleOverlapRisk !== undefined ? { chestSubtitleOverlapRisk } : {}),
      ...(candidateWarnings.length > 0 ? { warnings: candidateWarnings } : {}),
      dialogueEvidence,
      sampledFrames,
      deduplicatedFrameCount,
      suspectFrameCount,
      preliminaryFlags,
    });
  }

  // 2.5) 多文件候选子镜头跨文件视觉指纹去重标注（visualOverlapWith）：辅助首轮选镜识别合集素材与单镜重叠。
  for (let i = 0; i < candidateReports.length; i++) {
    const repA = candidateReports[i]!;
    const shotsA = candidateShotFingerprints.get(i);
    if (repA.mediaKind !== "video" || !shotsA || shotsA.size === 0) continue;
    for (let j = i + 1; j < candidateReports.length; j++) {
      const repB = candidateReports[j]!;
      const shotsB = candidateShotFingerprints.get(j);
      if (repB.mediaKind !== "video" || !shotsB || shotsB.size === 0) continue;
      for (const shotA of repA.localSignals.detectedShots) {
        const fpsA = shotsA.get(shotA.shotIndex);
        if (!fpsA?.length) continue;
        for (const shotB of repB.localSignals.detectedShots) {
          const fpsB = shotsB.get(shotB.shotIndex);
          if (!fpsB?.length) continue;
          const match = matchVisualFingerprintSequences(fpsA, fpsB, {
            ...DEFAULT_VISUAL_REPEAT_THRESHOLDS,
            minMatches: 1,
          });
          if (!match.matched) continue;
          const appendOverlap = (
            target: { visualOverlapWith?: CandidateShotVisualOverlap[] },
            entry: CandidateShotVisualOverlap,
          ) => {
            const list = target.visualOverlapWith ?? [];
            if (
              list.length >= 6
              || list.some(o => o.candidateIndex === entry.candidateIndex && o.shotIndex === entry.shotIndex)
            ) {
              return;
            }
            list.push(entry);
            target.visualOverlapWith = list;
          };
          const overlapA: CandidateShotVisualOverlap = {
            candidateIndex: j,
            shotIndex: shotB.shotIndex,
            windowMs: { startMs: shotB.startMs, endMs: shotB.endMs },
          };
          const overlapB: CandidateShotVisualOverlap = {
            candidateIndex: i,
            shotIndex: shotA.shotIndex,
            windowMs: { startMs: shotA.startMs, endMs: shotA.endMs },
          };
          appendOverlap(shotA, overlapA);
          appendOverlap(repA, overlapA);
          appendOverlap(shotB, overlapB);
          appendOverlap(repB, overlapB);
        }
      }
    }
  }

  // 2.6) 同批次候选人像镜按参考形象/工牌一致性客观排序提示与风险汇总（仅在存在真实探针数据时输出，绝不编造）。
  const refScoredCandidates = candidateReports
    .filter((c): c is InspectedCandidateReport & { referenceMatch: CandidateReferenceMatch } => Boolean(c.referenceMatch))
    .map(c => ({
      cand: c,
      score: computeReferenceMatchCompositeScore(c.referenceMatch, c.chestSubtitleOverlapRisk),
    }))
    .sort((a, b) => (b.score - a.score) || a.cand.candidateKey.localeCompare(b.cand.candidateKey));

  const batchWarnings: string[] = [];
  for (const cand of candidateReports) {
    for (const w of cand.warnings ?? []) {
      batchWarnings.push(`${cand.candidateKey}: ${w}`);
    }
  }

  let referenceRankingHints: CandidateReferenceRankingHints | undefined;
  if (refScoredCandidates.length > 0) {
    const rankedCandidateKeys = refScoredCandidates.map(item => item.cand.candidateKey);
    const top = refScoredCandidates[0]!;
    const bestMatchedCandidateKey = top.cand.referenceMatch.identityDriftRisk !== "high"
      ? top.cand.candidateKey
      : null;
    const itemSummaries = refScoredCandidates.map((item, idx) => {
      const m = item.cand.referenceMatch;
      const parts: string[] = [];
      if (m.faceStructNcc !== null) parts.push(`faceStructNcc=${m.faceStructNcc.toFixed(3)}`);
      if (m.chestNcc !== null) parts.push(`chestNcc=${m.chestNcc.toFixed(3)}`);
      if (m.chestChromaL1 !== null) parts.push(`chestChromaL1=${m.chestChromaL1.toFixed(1)}`);
      if (m.badgeZoneNcc !== undefined && m.badgeZoneNcc !== null) parts.push(`badgeZoneNcc=${m.badgeZoneNcc.toFixed(3)}`);
      if (m.badgeZoneChromaL1 !== undefined && m.badgeZoneChromaL1 !== null) parts.push(`badgeZoneChromaL1=${m.badgeZoneChromaL1.toFixed(1)}`);
      if (m.badgeZoneVisibleRatio !== undefined && m.badgeZoneVisibleRatio !== null) {
        parts.push(`badgeZoneVisibleRatio=${m.badgeZoneVisibleRatio.toFixed(2)}`);
      }
      const tags: string[] = [];
      const badgeZoneOk =
        !m.badgeZoneClipped
        && (m.badgeZoneNcc === undefined || m.badgeZoneNcc === null || m.badgeZoneNcc >= CHEST_BADGE_LOW_RISK_MIN_NCC)
        && (m.badgeZoneChromaL1 === undefined || m.badgeZoneChromaL1 === null || m.badgeZoneChromaL1 <= CHEST_BADGE_LOW_RISK_MAX_CHROMA_L1);
      if (idx === 0 && bestMatchedCandidateKey === item.cand.candidateKey) {
        if (m.identityDriftRisk === "low" && m.chestBadgeMismatchRisk === "low" && badgeZoneOk) {
          tags.push("脸型与胸前标识/服饰较贴合");
        } else if (m.identityDriftRisk === "low") {
          tags.push("脸型较贴合，但胸前服饰/工牌存在差异（须用 1280px 高清帧复核）");
        } else if (m.chestBadgeMismatchRisk === "low" && badgeZoneOk) {
          tags.push("脸型中等接近，胸前服饰/工牌较贴合（须用 1280px 高清帧复核）");
        } else {
          tags.push("脸型与胸前服饰/工牌均存在差异（须用 1280px 高清帧复核）");
        }
      }
      if (m.identityDriftRisk === "high") tags.push("高跨人漂移风险");
      if (m.chestBadgeMismatchRisk === "high") tags.push("胸区/工牌差异明显");
      if (m.badgeZoneClipped) tags.push("胸牌区底边裁切风险");
      if (item.cand.chestSubtitleOverlapRisk) tags.push("近景工牌压字幕/裁边风险");
      return `${item.cand.candidateKey}（${[...parts, ...tags].join("，")}）`;
    });
    const topBadgeZoneOk =
      !top.cand.referenceMatch.badgeZoneClipped
      && (top.cand.referenceMatch.badgeZoneNcc === undefined || top.cand.referenceMatch.badgeZoneNcc === null || top.cand.referenceMatch.badgeZoneNcc >= CHEST_BADGE_LOW_RISK_MIN_NCC)
      && (top.cand.referenceMatch.badgeZoneChromaL1 === undefined || top.cand.referenceMatch.badgeZoneChromaL1 === null || top.cand.referenceMatch.badgeZoneChromaL1 <= CHEST_BADGE_LOW_RISK_MAX_CHROMA_L1);
    const topNeedsBadgeReview = top.cand.referenceMatch.chestBadgeMismatchRisk !== "low" || !topBadgeZoneOk;
    const topFaceLowDrift = top.cand.referenceMatch.identityDriftRisk === "low";
    referenceRankingHints = {
      bestMatchedCandidateKey,
      rankedCandidateKeys,
      summary: bestMatchedCandidateKey
        ? !topFaceLowDrift
          ? `参考形象一致度排序（由高到低）：${itemSummaries.join(" > ")}；当前批次头名 ${bestMatchedCandidateKey} 仍存在一定脸型或胸前服饰/工牌差异，选用前须用 1280px 高清帧复核并回避高跨人漂移候选。`
          : topNeedsBadgeReview
            ? `参考形象一致度排序（由高到低）：${itemSummaries.join(" > ")}；${bestMatchedCandidateKey} 脸型较贴合但胸前服饰/工牌存在差异，选用前须用 1280px 高清帧复核并回避高跨人漂移候选。`
            : `参考形象一致度排序（由高到低）：${itemSummaries.join(" > ")}；开场与核心口播段建议优先核选 ${bestMatchedCandidateKey} 并回避高跨人漂移候选。`
        : `参考形象一致度排序（由高到低）：${itemSummaries.join(" > ")}；当前批次人像候选均存在较高跨人漂移风险，请结合 1280px 高清帧复核或补选贴合参考图的候选。`,
    };
  }

  // 3) 跨镜切点动作/画面连续性本机比对（按 plannedSegments 或候选顺序相邻段实测首尾 32×18 RGB 视觉差）。
  const continuityChecks: ContinuityBoundaryCheck[] = [];
  const orderedKeys: Array<{ key: string; lockCut: boolean }> = input.plannedSegments?.length
    ? input.plannedSegments
        .map((seg, idx) => ({
          key: (seg.revisionId ? keyById.get(seg.revisionId) : undefined)
            ?? (seg.blobId ? keyById.get(seg.blobId) : undefined)
            ?? "",
          lockCut: Boolean(seg.lockCut || isSegmentLockedByExplicitConstraints(cutConstraints, idx)),
        }))
        .filter(item => Boolean(item.key))
    : candidateReports.filter(c => c.mediaKind === "video").map((c, idx) => ({
        key: c.candidateKey,
        lockCut: isSegmentLockedByExplicitConstraints(cutConstraints, idx),
      }));

  for (let i = 0; i + 1 < orderedKeys.length; i++) {
    const cur = orderedKeys[i]!;
    const nxt = orderedKeys[i + 1]!;
    const curVis = edgeVisualsByKey.get(cur.key);
    const nxtVis = edgeVisualsByKey.get(nxt.key);
    const curAr = curVis?.width && curVis.height ? curVis.width / curVis.height : null;
    const nxtAr = nxtVis?.width && nxtVis.height ? nxtVis.width / nxtVis.height : null;
    const aspectRatioMismatch = curAr !== null && nxtAr !== null && Math.abs(curAr - nxtAr) > 0.25;
    let edgeVisualDelta: number | null = null;
    let lumaJump: number | null = null;
    if (curVis?.edge && nxtVis?.edge) {
      const aRgb = Buffer.from(curVis.edge.lastRgbBase64, "base64");
      const bRgb = Buffer.from(nxtVis.edge.firstRgbBase64, "base64");
      if (aRgb.length === SCAN_RGB_BYTES && bRgb.length === SCAN_RGB_BYTES) {
        edgeVisualDelta = Number(computeVisualDelta(aRgb, bRgb).score.toFixed(2));
        lumaJump = Number(Math.abs(curVis.edge.lastLuma - nxtVis.edge.firstLuma).toFixed(1));
      }
    }
    const risk: ContinuityBoundaryCheck["risk"] = aspectRatioMismatch
      ? "aspect_mismatch"
      : edgeVisualDelta === null
        ? "unverified"
        : edgeVisualDelta >= 28 || (lumaJump !== null && lumaJump >= 55)
          ? "jump_risk"
          : "ok";
    const note = risk === "aspect_mismatch"
      ? `${cur.key}→${nxt.key} 存在显著画幅比例差异，拼接时需确认裁切或替换同画幅候选。`
      : risk === "jump_risk"
        ? `${cur.key} 尾帧与 ${nxt.key} 首帧视觉跳变较大（delta=${edgeVisualDelta}, Δluma=${lumaJump}），请核对动作/场景衔接${cur.lockCut ? "（已锁定切点，不擅改入出点）" : "或用授权空镜过渡"}。`
        : risk === "unverified"
          ? `${cur.key}→${nxt.key} 缺少首尾扫描帧，无法评估切点连续性。`
          : `${cur.key}→${nxt.key} 首尾亮度与构图过渡平稳（delta=${edgeVisualDelta}）。`;
    continuityChecks.push({
      fromCandidateKey: cur.key,
      toCandidateKey: nxt.key,
      edgeVisualDelta,
      lumaJump,
      aspectRatioMismatch,
      lockCut: cur.lockCut || nxt.lockCut,
      risk,
      note,
    });
  }

  // 4) 缺镜与补镜建议（不绕过原提案门；自动续剪阶段禁止追加付费）。
  const paidReplenishmentAllowed = !options.activeContinuation;
  const missingReasons: string[] = [];
  const qualifiedCandidates = candidateReports.filter(
    c => !c.staleRevision && c.dialogueEvidence.status !== "stale_script_match" && !c.flowOriginalProtected,
  );
  if (totalCandidates === 0) {
    missingReasons.push("当前作品下暂无可用视频/图片候选素材。");
  } else if (candidateReports.length > 0 && qualifiedCandidates.length === 0) {
    missingReasons.push("现有候选均存在旧稿台词、旧修订或受 Flow 原片保护，无直接合格候选。");
  }
  const hasStaleDialogueOnly = candidateReports.length > 0
    && candidateReports.every(c => c.dialogueEvidence.status === "stale_script_match");
  if (hasStaleDialogueOnly) {
    missingReasons.push("所有已测候选的口播对白均匹配历史旧稿，缺少现行脚本对应镜头。");
  }

  let replenishmentGuidance: ReplenishmentGuidance;
  if (missingReasons.length > 0 && hasMore) {
    replenishmentGuidance = {
      needed: false,
      paidReplenishmentAllowed,
      action: "none",
      recommendedTool: null,
      missingReasons: [],
      note: `当前批次（第 ${candidateOffset + 1}-${coveredThrough}/${totalCandidates} 条）尚无直接合格候选，但本作品仍有 ${remainingCount} 条未核验候选；请先传 candidateOffset=${nextOffset} 续取下一批核验，勿提前补镜或定稿。`,
    };
  } else if (missingReasons.length > 0) {
    if (paidReplenishmentAllowed) {
      replenishmentGuidance = {
        needed: true,
        paidReplenishmentAllowed: true,
        action: "propose_missing_shot",
        recommendedTool: "prepare_production",
        missingReasons,
        note: "当前无合格可用镜头：请先复用本作品记忆中的固定人物衣着与现行对白，通过原提案门 prepare_production 为缺失单镜提交补镜提案（通用空镜可优先 search_materials 免费素材），待用户确认后再续剪。",
      };
    } else {
      replenishmentGuidance = {
        needed: true,
        paidReplenishmentAllowed: false,
        action: "disclose_gap_only",
        recommendedTool: null,
        missingReasons,
        note: options.activeContinuation
          ? "自动续剪阶段禁止发起新付费生成；若允许清单内无合格替换镜头，请如实披露具体缺项并停等用户决策。"
          : "本轮用户明确禁止追加付费或重新生成素材，严禁提交付费提案；请如实披露当前缺失项或仅在免费素材/已有授权素材中替代。",
      };
    }
  } else if (candidateReports.some(c => c.preliminaryFlags.includes("stale_script_dialogue") || c.preliminaryFlags.includes("visual_defect"))) {
    const receiptDesc = anyVisualSent
      ? "服务端已自动记录取帧收据"
      : anyTranscriptExposed
        ? "服务端已记录对白转写与本地信号核验结果（未发送画面帧，不可描述为已看帧）"
        : "服务端已记录本地媒体信号核验结果（未发送画面帧或转写）";
    replenishmentGuidance = {
      needed: false,
      paidReplenishmentAllowed,
      action: "replace_from_verified_candidates",
      recommendedTool: null,
      missingReasons: [],
      note: hasMore
        ? `已检出本批部分候选存在旧台词或异常；${receiptDesc}。本作品共 ${totalCandidates} 条候选，当前已覆盖至第 ${coveredThrough} 条、尚余 ${remainingCount} 条，请按需传 candidateOffset=${nextOffset} 续取下一批后再择优替换；仅需跨轮留痕淘汰/补镜/改判时再用 update_work_memory(shotDecisions)。`
        : anyVisualSent
          ? "已检出部分候选存在旧台词或画面异常；服务端已自动记录取帧收据，请结合附带的低清关键帧与参考图自主判断并优先选用合格候选（勿把看过冒充选好）。普通授权直剪可直接调 render_project（按所选镜头和时窗执行，无需机械抄收据或先搬 plan_mixed_cut）；仅在做真实淘汰/补镜/改判需跨轮留痕时再调 update_work_memory(shotDecisions)。"
          : `已检出部分候选存在旧台词或本地信号异常；${receiptDesc}，请勿将仅转写或本地信号描述为已看画面，需目视核验人物/服装/口型时请先获视觉授权后再查看画面。`,
    };
  } else {
    const receiptDesc = anyVisualSent
      ? "服务端已自动记录取帧收据"
      : anyTranscriptExposed
        ? "已完成授权对白转写与本地信号核对（未发送画面帧，不可描述为已看帧）"
        : "已完成本地媒体信号扫描（未发送画面帧或转写）";
    replenishmentGuidance = {
      needed: false,
      paidReplenishmentAllowed,
      action: "none",
      recommendedTool: null,
      missingReasons: [],
      note: hasMore
        ? `本批候选基础实测完成，${receiptDesc}（覆盖第 ${candidateOffset + 1}-${coveredThrough}/${totalCandidates} 条，尚余 ${remainingCount} 条）；请传 candidateOffset=${nextOffset} 续取下一批，严禁凭文件名或自称选镜。`
        : anyVisualSent
          ? "候选基础实测完成，服务端已自动记录取帧收据；请依据真实关键帧与参考图自主判定角色、服装与动作连续性（严禁凭文件名或自称选镜，勿把看过冒充选好）。若已获授权出片且选定合格镜头，可直接调 render_project（无需机械抄收据或先搬 plan_mixed_cut）；用户要求先看方案或需显式 cutawayInputs 遮剪同源跳剪时再用 plan_mixed_cut，需留痕淘汰/补镜/改判时再用 update_work_memory(shotDecisions)。"
          : `候选基础实测完成，${receiptDesc}（严禁凭文件名、转写或本地信号冒充已看画面）。`,
    };
  }

  cacheStats.probeMs = Math.max(0, Math.round(probeElapsedMs));
  cacheStats.signalMs = Math.max(0, Math.round(signalElapsedMs));
  cacheStats.asrMs = Math.max(0, Math.round(asrElapsedMs));
  cacheStats.keyframeMs = Math.max(0, Math.round(keyframeElapsedMs));

  const evidenceBasis: ShotSelectionInspectionResult["evidenceBasis"] = anyVisualSent
    ? "visual_keyframes_and_media_signals_only"
    : anyTranscriptExposed
      ? "transcript_and_media_signals_only"
      : "media_signals_only";
  const verificationBoundaryNote = anyVisualSent
    ? "visualSent 仅标记本次附带或复用的低清帧。只对实际可见的画面作判断，FFmpeg 信号与词界不代表听审，须披露 unverifiableGaps。"
    : anyTranscriptExposed
      ? "本实测结果仅基于受控对白转写文本与本地 FFmpeg 信号，未抽取或向模型发送任何画面帧（绝不可描述为已看帧）；模型未听取实际音频读音，也未凭文件名或自称认定角色/画面一致。凡列在 unverifiableGaps 中的项须向用户如实披露。"
      : "本实测结果仅基于本地 FFmpeg 信号扫描，未发送任何画面帧，也未暴露对白转写；凡列在 unverifiableGaps 中的项须向用户如实披露。";

  const hasInspectedAssets = resolvedCandidates.length > 0 || baseline.references.length > 0;
  const visualAuthorized = !turnVisualBlocked && (!hasInspectedAssets || anyAssetVisualAllowed);
  const transcriptAuthorized = !turnTranscriptBlocked && (resolvedCandidates.length === 0 || anyAssetTranscriptAllowed);

  const result: ShotSelectionInspectionResult = {
    workId: input.workId,
    evidenceBasis,
    filenameNotEvidence: true,
    visualAuthorized,
    transcriptAuthorized,
    explicitCutPointsLocked,
    forbidsExtraPaid: Boolean(options.activeContinuation),
    scriptBaseline: {
      scriptDigest: baseline.script.scriptDigest,
      sourceKind: baseline.script.sourceKind,
      clauseCount: baseline.script.currentClauses.length,
      hasSupersededDrafts: baseline.script.supersededOnlyClauses.length > 0,
      supersededDraftCount: baseline.script.supersededTexts.length,
    },
    references: refReports,
    staleReferences: baseline.staleReferences,
    candidatePagination,
    candidates: candidateReports,
    ...(referenceRankingHints ? { referenceRankingHints } : {}),
    ...(batchWarnings.length > 0 ? { warnings: batchWarnings } : {}),
    continuityChecks,
    replenishmentGuidance,
    unverifiableGaps: [...unverifiableGaps],
    cacheStats,
    verificationBoundary: {
      audioAuditedByModel: false,
      lipSyncCertified: false,
      filenameTrusted: false,
      note: verificationBoundaryNote,
    },
  };

  // 发给模型的文本块不附加内部阶段耗时与探测缓存计数，避免额外 token 噪声。
  const modelResult = {
    ...result,
    cacheStats: {
      signalCacheHits: cacheStats.signalCacheHits,
      keyframeCacheHits: cacheStats.keyframeCacheHits,
      asrCacheHits: cacheStats.asrCacheHits,
      turnImageDeduped: cacheStats.turnImageDeduped,
    },
  };
  const blocks: ShotToolContentBlock[] = [
    { type: "text", text: JSON.stringify(modelResult, (key, value) => key === "sentAt" ? undefined : value) },
    ...mediaBlocks,
  ];
  return {
    result,
    blocks,
    privateEditMedia: anyVisualSent || anyTranscriptExposed,
    emittedVisualEvidence,
    forceRefreshApplied,
  };
}

function receiptStalenessReasons(
  receipt: ShotEvidenceReceipt,
  baseline: WorkSelectionBaseline,
  currentBlobDigest: string,
): string[] {
  const reasons: string[] = [];
  if (receipt.blobDigest !== currentBlobDigest) {
    reasons.push("素材版本或内容 digest 已变更");
  }
  if (normalizeScriptDigest(receipt.scriptDigest) !== normalizeScriptDigest(baseline.script.scriptDigest)) {
    reasons.push("作品脚本文稿已更新");
  }
  const curRefKey = normalizeReferenceDigests(baseline.referenceDigests).join(",");
  const recRefKey = normalizeReferenceDigests(receipt.referenceDigests).join(",");
  if (curRefKey !== recRefKey) {
    reasons.push("作品参考图已更新或变更");
  }
  return reasons;
}

/**
 * 严格验真 Pi 提交的选镜判定（update_work_memory.shotDecisions）：
 * - 每条必须引用服务端真实颁发的 receiptId，且 digest 与收据一致；
 * - checkedTimesMs 中的每个时刻必须真实存在于该收据的 sampledFrames 中；
 * - 宣称视觉问题（错人/错衣）或带时刻选定视觉候选时，收据必须真实发送过关键帧；
 * - 若脚本/参考图/素材版本已变更导致收据过期，拒绝落库。
 */
export function validateShotDecisions(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  now: string,
  scope: { ownerId: string; conversationId: string },
  workId: string,
  decisions: readonly DirectorShotDecisionMemory[],
  options: { activeContinuation?: ContinuationRow | null } = {},
): DirectorShotDecisionMemory[] {
  if (decisions.length === 0) return [];
  const baseline = resolveWorkSelectionBaseline(db, blobs, scope, workId, options);
  const receipts = loadWorkReceipts(db, blobs, { ...scope, workId });
  const existingMem = readWorkDirectorMemoryRow(db, scope.ownerId, scope.conversationId, workId)?.memory;
  const runningDecisions: DirectorShotDecisionMemory[] = [...(existingMem?.shotDecisions ?? [])];
  const baselineScope = {
    scriptDigest: baseline.script.scriptDigest,
    referenceDigests: baseline.referenceDigests,
  };

  return decisions.map(decision => {
    const receipt = receipts.get(decision.receiptId);
    if (!receipt) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `选镜判定「${decision.shotLabel}」引用的取帧收据 ${decision.receiptId} 不存在或不属于当前作品；请先通过 inspect_shot_candidates 或 read_artifact 实测取帧。`,
      );
    }
    const usageCheck = resolveDecisionUsageFromReceipt(decision.usage, receipt.usage);
    if (!usageCheck.ok) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `选镜判定「${decision.shotLabel}」${usageCheck.error}`,
      );
    }
    const resolvedUsage = usageCheck.usage;
    let revisionDigest: string | null = null;
    if (receipt.revisionId) {
      const rRow = stmt(db, "SELECT digest FROM artifact_revisions WHERE id = ?").get(receipt.revisionId) as { digest: string } | undefined;
      revisionDigest = rRow?.digest ?? null;
    }
    const digestMatches = decision.digest === receipt.blobDigest || (revisionDigest !== null && decision.digest === revisionDigest);
    if (!digestMatches) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `选镜判定「${decision.shotLabel}」的素材 digest 与服务端取帧收据不匹配（收据过期或素材已换版）。`,
      );
    }
    const reqArtifactId = decision.artifactId?.trim();
    const reqRevisionId = decision.revisionId?.trim();
    const reqBlobId = decision.blobId?.trim();
    if (reqBlobId && reqBlobId !== receipt.blobId) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `选镜判定「${decision.shotLabel}」的 blobId 与服务端收据不一致。`,
      );
    }
    if (reqArtifactId && reqArtifactId !== (receipt.artifactId ?? "")) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `选镜判定「${decision.shotLabel}」的 artifactId 与服务端收据不一致。`,
      );
    }
    if (reqRevisionId && reqRevisionId !== (receipt.revisionId ?? "")) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `选镜判定「${decision.shotLabel}」的 revisionId 与服务端收据不一致。`,
      );
    }
    const winCheck = validateDecisionWindow(decision);
    if (!winCheck.ok) {
      throw new AgentToolError("INVALID_INPUT", `选镜判定「${decision.shotLabel}」的 ${winCheck.error}`);
    }
    const normWin = winCheck.window;
    const staleReasons = receiptStalenessReasons(receipt, baseline, receipt.blobDigest);
    if (staleReasons.length > 0) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `选镜判定「${decision.shotLabel}」引用的取帧收据已过期（${staleReasons.join("、")}），请重新取帧核验后再记录判定。`,
      );
    }
    const hasRealVisualFrames = !receipt.legacySummaryOnly
      && receipt.visualSentToModel
      && receipt.visualAuthMode !== undefined
      && receipt.visualAuthMode !== "none";
    const validTimes = new Set(
      hasRealVisualFrames
        ? receipt.sampledFrames
            .filter(f => Boolean(f.frameDigest?.trim()) && Boolean(f.sentAt?.trim()) && isFrameTimeWithinReceiptAuth(f.timeMs, receipt))
            .map(f => f.timeMs)
        : [],
    );
    if (receipt.legacySummaryOnly && (decision.checkedTimesMs.length > 0 || decision.verdict === "selected")) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `选镜判定「${decision.shotLabel}」引用的历史收据 ${receipt.receiptId} 仅为缺真实发送时间或授权记录的旧摘要，不能假装真帧；请重新取帧核验或标为 unverifiable。`,
      );
    }
    for (const t of decision.checkedTimesMs) {
      if (!validTimes.has(t)) {
        throw new AgentToolError(
          "INVALID_INPUT",
          `选镜判定「${decision.shotLabel}」声明核对过 t=${t}ms，但服务端收据 ${receipt.receiptId} 实际授权并发送的时刻为 [${[...validTimes].join(", ")}]ms，严禁虚报未看时刻或跨授权时刻。`,
        );
      }
      if (!isTimeInDeclaredDecisionWindow(t, normWin)) {
        throw new AgentToolError(
          "INVALID_INPUT",
          `选镜判定「${decision.shotLabel}」声明源窗 [${normWin.startMs ?? 0}ms, ${normWin.endMs ?? "end"}ms)，但核对时刻 t=${t}ms 不在该声明源窗内。`,
        );
      }
    }
    const claimsVisualDefect = hasVisualIssueCodes(decision.issues);
    if (claimsVisualDefect && !hasRealVisualFrames) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `选镜判定「${decision.shotLabel}」声称目视确认了画面/人物/服装/动作问题，但收据 ${receipt.receiptId} 并未向模型发送可核视觉帧；请先在获授权后实际取帧核验或标为 unverifiable。`,
      );
    }
    if (decision.verdict === "selected" && decision.checkedTimesMs.length > 0 && !hasRealVisualFrames) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `选镜判定「${decision.shotLabel}」引用了看帧时刻但收据未发送可核画面帧，请如实核验。`,
      );
    }
    const resolvedArtifactId = receipt.artifactId ?? undefined;
    const resolvedRevisionId = receipt.revisionId ?? undefined;
    const resolvedBlobId = receipt.blobId;
    const visualVerified = hasRealVisualFrames && decision.checkedTimesMs.length > 0;
    const visualEvidenceBound = hasVerifiedInWindowVisualFrames({
      ...normWin,
      checkedTimesMs: decision.checkedTimesMs,
      visualVerified,
    });
    if (claimsVisualDefect && !visualEvidenceBound) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `选镜判定「${decision.shotLabel}」声称目视确认了画面/人物/服装/动作问题，但未绑定声明源窗 [${normWin.startMs ?? 0}ms, ${normWin.endMs ?? "end"}ms) 内的真实核对时刻（checkedTimesMs 不能为空且须落在声明源窗内）；请先对目标区间实际取帧核验或标为 unverifiable。`,
      );
    }

    if (decision.verdict === "rejected" && !visualEvidenceBound) {
      if (!hasVerifiableTranscriptEvidenceForWindow(receipt, normWin)) {
        throw new AgentToolError(
          "INVALID_INPUT",
          `选镜判定「${decision.shotLabel}」为无画面帧的纯对白淘汰，但收据 ${receipt.receiptId} 未在声明源窗 [${normWin.startMs ?? 0}ms, ${normWin.endMs ?? "end"}ms) 内真实披露有交集的对白时段；请先核对该区间对白或画面帧，或标为 unverifiable。`,
        );
      }
    }

    if (decision.verdict === "selected" && !visualEvidenceBound) {
      const hasValidTranscriptMatch = Boolean(
        receipt.dialogueStatus === "verified_match"
        && hasVerifiableTranscriptEvidenceForWindow(receipt, normWin),
      );
      if (hasRealVisualFrames || !hasValidTranscriptMatch) {
        throw new AgentToolError(
          "INVALID_INPUT",
          `选镜判定「${decision.shotLabel}」为 selected 但未提供有效的核对时刻（checkedTimesMs 不能为空且须落在声明源窗内），或收据未覆盖该源窗的真实对白匹配证据。`,
        );
      }
      const { activeByScope: currentActiveByScope } = resolveActiveDecisionByScope(runningDecisions);
      const targetScopeKey = buildDecisionScopeKey({
        ...(resolvedRevisionId !== undefined ? { revisionId: resolvedRevisionId } : {}),
        blobId: resolvedBlobId,
        digest: receipt.blobDigest,
        ...(normWin.startMs !== undefined ? { startMs: normWin.startMs } : {}),
        ...(normWin.endMs !== undefined ? { endMs: normWin.endMs } : {}),
        usage: resolvedUsage,
        scriptDigest: baseline.script.scriptDigest,
        referenceDigests: baseline.referenceDigests,
      });
      const existingActive = currentActiveByScope.get(targetScopeKey)?.decision;
      if (existingActive && isVisualRejectionDecision(existingActive)) {
        throw new AgentToolError(
          "INVALID_INPUT",
          `选镜判定「${decision.shotLabel}」在同范围已有视觉否决，不能以空时刻或仅文字转写判断抹掉已有视觉否决；请先核对真实画面帧。`,
        );
      }
      const unresolvedGaps = resolveUnresolvedReplenishments(runningDecisions, baselineScope);
      const hasSameLabelGap = unresolvedGaps.some(d =>
        d.shotLabel === decision.shotLabel
        && normalizeShotUsage(d.usage) === resolvedUsage,
      );
      if (hasSameLabelGap) {
        throw new AgentToolError(
          "INVALID_INPUT",
          `选镜判定「${decision.shotLabel}」存在未解决补镜缺口，不能以空时刻或仅文字转写判断消除补镜缺口；请核对真实画面帧。`,
        );
      }
    }

    const { startMs: _rawStartMs, endMs: _rawEndMs, usage: _rawUsage, ...restDecision } = decision;
    const normalizedDecision: DirectorShotDecisionMemory = {
      ...restDecision,
      digest: receipt.blobDigest,
      ...(resolvedArtifactId !== undefined ? { artifactId: resolvedArtifactId } : {}),
      ...(resolvedRevisionId !== undefined ? { revisionId: resolvedRevisionId } : {}),
      blobId: resolvedBlobId,
      ...(normWin.startMs !== undefined ? { startMs: normWin.startMs } : {}),
      ...(normWin.endMs !== undefined ? { endMs: normWin.endMs } : {}),
      usage: resolvedUsage,
      visualVerified,
      scriptDigest: baseline.script.scriptDigest,
      referenceDigests: baseline.referenceDigests,
      decidedAt: now,
    };
    runningDecisions.push(normalizedDecision);
    return normalizedDecision;
  });
}

function resolveSegmentInputRef(inputs: readonly InputRef[], inputSlot: number): MediaInputRef | null {
  return asMediaInputRef(inputs[inputSlot]);
}

function resolveRefBlobDigest(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  scope: { ownerId: string; conversationId: string },
  ref: MediaInputRef,
): string {
  if (ref.kind === "blob") return ref.digest;
  try {
    const rev = scopedRevision(db, scope, { artifactId: ref.artifactId, revisionId: ref.revisionId });
    if (rev.content.format === "media") {
      return blobs.get(scope.ownerId, rev.content.blobId).digest;
    }
  } catch {
    // 若无法解析则回退原 digest，由上层探测与校验处理。
  }
  return ref.digest;
}

interface VisualFrameAuthConstraint {
  allowedTimesMs?: readonly number[];
  allowedRangesMs?: readonly TimeRangeMs[];
}

function isTimeInHalfOpenRange(timeMs: number, range: TimeRangeMs): boolean {
  return timeMs >= range.startMs && timeMs < range.endMs;
}

function resolveSegmentVisualSourceWindow(
  seg: PlanMixedCutInput["segments"][number],
): TimeRangeMs {
  if (seg.kind === "video") {
    const startMs = seg.pictureSource?.startMs ?? seg.startMs;
    return {
      startMs,
      endMs: startMs + timeAnchorsSourceSpanMs(seg.timeAnchors, seg.durationMs),
    };
  }
  const durationMs = "durationMs" in seg && typeof seg.durationMs === "number" ? seg.durationMs : 0;
  return { startMs: 0, endMs: Math.max(0, durationMs) };
}

/** 严格收集收据在半开画面源窗及授权边界内「直接向模型发送过真帧图像」的时刻（不含同镜去重时刻，用于 checkedTimesMs 反伪造核验）。 */
function collectDirectlySentReceiptFrameTimesInWindow(
  receipt: ShotEvidenceReceipt,
  sourceWindow: TimeRangeMs,
  authConstraint?: VisualFrameAuthConstraint,
): Set<number> {
  const validTimes = new Set<number>();
  if (receipt.legacySummaryOnly || !receipt.visualSentToModel) return validTimes;
  if (receipt.visualAuthMode === undefined || receipt.visualAuthMode === "none") return validTimes;
  if (!(sourceWindow.endMs > sourceWindow.startMs)) return validTimes;
  const receiptRanges = receipt.authorizedRangesMs;
  if (receipt.visualAuthMode === "ranges" && (!receiptRanges || receiptRanges.length === 0)) return validTimes;
  if (receipt.visualAuthMode === "points" && (!receipt.authorizedTimesMs || receipt.authorizedTimesMs.length === 0)) return validTimes;
  const allowedTimes = authConstraint?.allowedTimesMs ?? [];
  const allowedRanges = authConstraint?.allowedRangesMs ?? [];
  const hasCurrentConstraint = allowedTimes.length > 0 || allowedRanges.length > 0;
  for (const frame of receipt.sampledFrames) {
    const t = frame.timeMs;
    if (!frame.frameDigest?.trim() || !frame.sentAt?.trim()) continue;
    if (!isTimeInDeclaredDecisionWindow(t, sourceWindow)) continue;
    if (!isFrameTimeWithinReceiptAuth(t, receipt)) continue;
    if (
      hasCurrentConstraint
      && !isTimeInVisualAuthBounds(t, { authorizedTimesMs: allowedTimes, authorizedRangesMs: allowedRanges })
    ) {
      continue;
    }
    validTimes.add(t);
  }
  return validTimes;
}

/**
 * 收集收据在半开画面源窗及收据持久授权/当前授权边界内覆盖的可核视觉时刻：
 * - 包含直接实发真帧时刻 `frame.timeMs`；
 * - 当某已通过收据授权校验的实发帧附带同连续镜头无硬切/无突变 FFmpeg 实测去重时刻 `dedupVerifiedTimesMs` 时，
 *   其中满足 `sourceWindow`、收据持久授权与 `authConstraint` 边界的时刻亦可证明该连续镜头子窗已被该实发代表帧覆盖。
 */
function collectAuthorizedReceiptFrameTimesInWindow(
  receipt: ShotEvidenceReceipt,
  sourceWindow: TimeRangeMs,
  authConstraint?: VisualFrameAuthConstraint,
): Set<number> {
  const validTimes = collectDirectlySentReceiptFrameTimesInWindow(receipt, sourceWindow, authConstraint);
  if (receipt.legacySummaryOnly || !receipt.visualSentToModel) return validTimes;
  if (receipt.visualAuthMode !== "full" && receipt.visualAuthMode !== "ranges") return validTimes;
  if (!(sourceWindow.endMs > sourceWindow.startMs)) return validTimes;
  const receiptRanges = receipt.authorizedRangesMs;
  if (receipt.visualAuthMode === "ranges" && (!receiptRanges || receiptRanges.length === 0)) return validTimes;
  const allowedTimes = authConstraint?.allowedTimesMs ?? [];
  const allowedRanges = authConstraint?.allowedRangesMs ?? [];
  const hasCurrentConstraint = allowedTimes.length > 0 || allowedRanges.length > 0;
  for (const frame of receipt.sampledFrames) {
    if (!frame.dedupVerifiedTimesMs?.length || frame.role === "explicit") continue;
    if (!frame.frameDigest?.trim() || !frame.sentAt?.trim()) continue;
    if (!isFrameTimeWithinReceiptAuth(frame.timeMs, receipt)) continue;
    for (const dt of frame.dedupVerifiedTimesMs) {
      if (!isNonNegInt(dt)) continue;
      if (!isTimeInDeclaredDecisionWindow(dt, sourceWindow)) continue;
      if (!isFrameTimeWithinReceiptAuth(dt, receipt)) continue;
      if (
        hasCurrentConstraint
        && !isTimeInVisualAuthBounds(dt, { authorizedTimesMs: allowedTimes, authorizedRangesMs: allowedRanges })
      ) {
        continue;
      }
      validTimes.add(dt);
    }
  }
  return validTimes;
}

function receiptHasAuthorizedVisualFrameInWindow(
  receipt: ShotEvidenceReceipt,
  sourceWindow: TimeRangeMs,
  authConstraint?: VisualFrameAuthConstraint,
): boolean {
  return collectAuthorizedReceiptFrameTimesInWindow(receipt, sourceWindow, authConstraint).size > 0;
}

function suggestWindowSampleTimeMs(
  sourceWindow: TimeRangeMs,
  authConstraint?: VisualFrameAuthConstraint,
): number | null {
  if (!(sourceWindow.endMs > sourceWindow.startMs)) return null;
  const allowedTimes = authConstraint?.allowedTimesMs ?? [];
  const allowedRanges = authConstraint?.allowedRangesMs ?? [];
  if (allowedTimes.length > 0 || allowedRanges.length > 0) {
    const matchingTime = allowedTimes.find((t) => isTimeInHalfOpenRange(t, sourceWindow));
    if (matchingTime !== undefined) return matchingTime;
    for (const range of allowedRanges) {
      const startMs = Math.max(sourceWindow.startMs, range.startMs);
      const endMs = Math.min(sourceWindow.endMs, range.endMs);
      if (endMs > startMs) return Math.floor((startMs + endMs) / 2);
    }
    return null;
  }
  return Math.floor((sourceWindow.startMs + sourceWindow.endMs) / 2);
}

function formatMediaRefTarget(ref: MediaInputRef): string {
  return ref.kind === "artifact_revision"
    ? `revisionId=${ref.revisionId}`
    : `blobId=${ref.blobId}`;
}

function matchesReceiptSource(receipt: ShotEvidenceReceipt, ref: MediaInputRef): boolean {
  return ref.kind === "artifact_revision"
    ? receipt.artifactId === ref.artifactId && receipt.revisionId === ref.revisionId
    : receipt.blobId === ref.blobId && !receipt.revisionId;
}

function findMatchingLiveReceipt(
  receipts: Map<string, ShotEvidenceReceipt>,
  baseline: WorkSelectionBaseline,
  ref: MediaInputRef,
  resolvedBlobDigest: string,
  sourceWindow: TimeRangeMs,
  authConstraint?: VisualFrameAuthConstraint,
): { live: ShotEvidenceReceipt | null; stale: { receipt: ShotEvidenceReceipt; reasons: string[] } | null } {
  const candidates: ShotEvidenceReceipt[] = [];
  for (const r of receipts.values()) {
    if (!isReceiptEligibleForShotSelection(r.usage)) continue;
    // 调用前已对目标修订完成实时出站权限校验，且 receipts 严限于同账号/同会话/同作品；允许匹配同内容 blobDigest 有效真帧收据。
    if (!matchesReceiptSource(r, ref) && r.blobDigest !== resolvedBlobDigest) continue;
    if (!receiptHasAuthorizedVisualFrameInWindow(r, sourceWindow, authConstraint)) continue;
    candidates.push(r);
  }
  candidates.sort((a, b) => b.inspectedAt.localeCompare(a.inspectedAt));
  let newestStale: { receipt: ShotEvidenceReceipt; reasons: string[] } | null = null;
  for (const r of candidates) {
    const reasons = receiptStalenessReasons(r, baseline, resolvedBlobDigest);
    if (reasons.length === 0) {
      return { live: r, stale: null };
    }
    if (!newestStale) newestStale = { receipt: r, reasons };
  }
  return { live: null, stale: newestStale };
}

function checkLocalSegmentStaleScript(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  scope: { ownerId: string; conversationId: string },
  workId: string,
  ref: MediaInputRef,
  resolvedBlobDigest: string,
  baseline: WorkSelectionBaseline,
  segmentWindow?: TimeRangeMs,
): { isStaleScript: boolean; staleOverlap: number; currentOverlap: number; hasWordTiming: boolean; inWindowWordCount: number } {
  if (!baseline.script.currentText || baseline.script.supersededOnlyClauses.length === 0) {
    return { isStaleScript: false, staleOverlap: 0, currentOverlap: 0, hasWordTiming: false, inWindowWordCount: 0 };
  }
  let words: SpeechBoundary[] | null = null;
  if (ref.kind === "artifact_revision") {
    try {
      const rev = scopedRevision(db, scope, { artifactId: ref.artifactId, revisionId: ref.revisionId });
      if (rev.content.format === "media") {
        if (rev.content.dub?.boundaries?.length) words = rev.content.dub.boundaries;
        else words = findExistingAlignedWords(db, scope, workId, ref.artifactId, ref.revisionId);
      }
    } catch {
      return { isStaleScript: false, staleOverlap: 0, currentOverlap: 0, hasWordTiming: false, inWindowWordCount: 0 };
    }
  }
  if (!words?.length && resolvedBlobDigest) {
    const cached = readCachedAsrWords(blobs, resolvedBlobDigest, 0);
    if (cached?.words.length) words = cached.words;
  }
  if (!words?.length) {
    return { isStaleScript: false, staleOverlap: 0, currentOverlap: 0, hasWordTiming: false, inWindowWordCount: 0 };
  }
  const inScope = segmentWindow
    ? words.filter(w => w.durationMs > 0 && w.offsetMs + w.durationMs > segmentWindow.startMs && w.offsetMs < segmentWindow.endMs)
    : words;
  // 严守无交集不退整轨对白：当存在词界但与选窗无时间交集时，视作该窗无语音而非回退整轨。
  if (segmentWindow && inScope.length === 0) {
    return { isStaleScript: false, staleOverlap: 0, currentOverlap: 0, hasWordTiming: true, inWindowWordCount: 0 };
  }
  const recognizedNorm = normalizeSpeechChars(joinSpeechWords(inScope));
  const curMatch = computeTextVsClausesOverlap(recognizedNorm, baseline.script.currentClauses);
  const staleMatch = computeTextVsClausesOverlap(recognizedNorm, baseline.script.supersededOnlyClauses);
  const isStaleScript = staleMatch.score >= 0.55 && staleMatch.score >= curMatch.score + 0.18;
  return {
    isStaleScript,
    staleOverlap: staleMatch.score,
    currentOverlap: curMatch.score,
    hasWordTiming: true,
    inWindowWordCount: inScope.length,
  };
}

function findAlternativeCandidateRefs(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  ownerId: string,
  baseline: WorkSelectionBaseline,
  excludeDigests: ReadonlySet<string>,
  rejectedDigests: ReadonlySet<string>,
): InputRef[] {
  const out: InputRef[] = [];
  const seen = new Set<string>();
  for (const src of baseline.readySources) {
    if (src.mediaKind !== "video" || src.assetRole === "rendered_cut") continue;
    let blob: BlobRow;
    try {
      blob = blobs.get(ownerId, src.blobId);
    } catch {
      continue;
    }
    if (excludeDigests.has(blob.digest) || rejectedDigests.has(blob.digest) || seen.has(blob.digest)) continue;
    seen.add(blob.digest);
    if (src.artifactId && src.revisionId) {
      const revRow = stmt(db, "SELECT digest FROM artifact_revisions WHERE id = ?").get(src.revisionId) as { digest: string } | undefined;
      if (!revRow) continue;
      out.push({ kind: "artifact_revision", artifactId: src.artifactId, revisionId: src.revisionId, digest: revRow.digest });
    } else {
      out.push({ kind: "blob", blobId: src.blobId, digest: blob.digest });
    }
    if (out.length >= 3) break;
  }
  return out;
}

/**
 * 混剪规划阶段选镜审计（供 plan_mixed_cut 附加 shotSelectionAudit，并校验可选 shotSelections 引用）。
 */
export interface ShotSelectionScope {
  boundTargetArtifactId?: string | null;
  candidateAuth?: CandidateAuthResolver;
  attachedPickerRevisionIds?: ReadonlySet<string>;
  attachedPickerMessageText?: string;
}

export function auditMixedCutSelection(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  context: RequestContext,
  input: Pick<PlanMixedCutInput, "workId" | "inputs" | "segments">,
  options: ShotSelectionScope & {
    userText?: string;
    cutConstraints?: ExplicitCutConstraints;
    shotSelections?: readonly PlanShotSelectionCitation[];
    activeContinuation?: ContinuationRow | null;
    /** 旧局部换画兼容开关（仅在未传 patchReplacedSegmentIndices 时生效）：跳过无 pictureSource 的视频段并计入 verifiedSegmentIndices，仅核验带 pictureSource 的段。 */
    patchOnlyReplacedSegments?: boolean;
    /** 精确替镜片段索引集合（传入时优先于 patchOnlyReplacedSegments）：跳过集合外全部视频段且不计入 verifiedSegmentIndices，集合内视频段无论是否带 pictureSource 均执行核验。 */
    patchReplacedSegmentIndices?: ReadonlySet<number>;
  } = {},
): ShotSelectionAuditResult {
  const scope = { ownerId: context.actorId, conversationId: context.conversationId };
  const userText = options.userText ?? "";
  const cutConstraints = options.cutConstraints ?? aggregateExplicitCutConstraints(userText ? [userText] : []);
  const explicitCutPointsLocked = cutConstraints.hasExplicitCutPoints;
  const allowOldVersion = EXPLICIT_OLD_VERSION_RE.test(userText);

  // 普通与续剪回合均统一接入 media-outbound-gateway（resolveRequestMediaOutboundPolicy / resolveTurnMediaOutboundGate）。
  const continuationVisualAuth = options.activeContinuation
    ? resolveContinuationVisualAuth(db, context, options.activeContinuation)
    : null;
  const normalTurnGate = !options.activeContinuation && context.requestId
    ? resolveTurnMediaOutboundGate(db, scope, {
        requestId: context.requestId,
        ...(context.actionSourceMessageId ? { actionSourceMessageId: context.actionSourceMessageId } : {}),
        targetScope: { workId: input.workId },
        allowMissingInitialRow: true,
      })
    : null;
  const requestId = options.activeContinuation
    ? resolveExistingGatewayRequestId(db, scope.ownerId, options.activeContinuation.source_request_id)
      ?? resolveExistingGatewayRequestId(db, scope.ownerId, options.activeContinuation.continuation_request_id)
    : resolveExistingGatewayRequestId(db, scope.ownerId, context.requestId);
  const gateway = { ...scope, requestId: requestId ?? null, actionSourceMessageId: options.activeContinuation?.source_message_id ?? context.actionSourceMessageId };
  const auditPolicy = resolveRequestMediaOutboundPolicy(db, gateway);
  const isLocalOnly = auditPolicy === "local_only" || Boolean(normalTurnGate?.localOnly);
  const visualAuthorized = !isLocalOnly && (
    continuationVisualAuth
      ? continuationVisualAuth.visualAuthorized
      : !(normalTurnGate?.visualOutboundRestricted)
  );
  const currentBounds = continuationVisualAuth ?? undefined;
  const transcriptAuthorized = !isLocalOnly && (
    continuationVisualAuth
      ? continuationVisualAuth.transcriptAuthorized
      : !(normalTurnGate?.transcriptOutboundRestricted)
  );

  const baseline = resolveWorkSelectionBaseline(db, blobs, scope, input.workId, {
    ...(options.userText !== undefined ? { userText: options.userText } : {}),
    context,
    ...(options.activeContinuation ? { activeContinuation: options.activeContinuation } : {}),
  });
  const receipts = loadWorkReceipts(db, blobs, { ...scope, workId: input.workId });
  const mem = readWorkDirectorMemoryRow(db, scope.ownerId, scope.conversationId, input.workId)?.memory;
  const checkVisualReuseAccess = (
    ref: MediaInputRef,
    resolvedBlobDigest?: string | null,
  ): { visualAllowed: boolean; directVisualAllowed: boolean } => {
    if (!visualAuthorized) return { visualAllowed: false, directVisualAllowed: false };
    if (ref.kind === "blob") return { visualAllowed: true, directVisualAllowed: true };
    const access = checkMediaOutboundAccess(db, {
      ...gateway,
      artifactId: ref.artifactId,
      revisionId: ref.revisionId,
      boundWorkId: input.workId,
    });
    if (access.visualAllowed) return { visualAllowed: true, directVisualAllowed: true };
    // 跨会话 library_import 未直接挂载在本请求消息时，仅当数据库可核实同会话/同作品内同 blobDigest
    // 已实发真帧收据对应的源修订确已在当前请求获用户显式选中（librarySelections/uploads），才允许复用该视觉收据。
    if (access.reason !== "cross_session_library_import_unconfirmed" || !resolvedBlobDigest) {
      return { visualAllowed: false, directVisualAllowed: false };
    }
    for (const r of receipts.values()) {
      if (!isReceiptEligibleForShotSelection(r.usage)) continue;
      if (!r.visualSentToModel || r.legacySummaryOnly || !r.sampledFrames.some(f => Boolean(f.sentAt))) continue;
      if (r.blobDigest !== resolvedBlobDigest || !r.artifactId || !r.revisionId) continue;
      if (r.artifactId === ref.artifactId && r.revisionId === ref.revisionId) continue;
      try {
        const sourceRev = scopedRevision(db, scope, { artifactId: r.artifactId, revisionId: r.revisionId });
        if (sourceRev.content.format !== "media") continue;
        if (blobs.get(scope.ownerId, sourceRev.content.blobId).digest !== resolvedBlobDigest) continue;
        if (
          checkMediaOutboundAccess(db, {
            ...gateway,
            artifactId: r.artifactId,
            revisionId: r.revisionId,
            boundWorkId: input.workId,
          }).visualAllowed
        ) {
          return { visualAllowed: true, directVisualAllowed: false };
        }
      } catch {
        continue;
      }
    }
    return { visualAllowed: false, directVisualAllowed: false };
  };
  const canReuseVisual = (ref: MediaInputRef, resolvedBlobDigest?: string | null): boolean =>
    checkVisualReuseAccess(ref, resolvedBlobDigest).visualAllowed;

  // 若调用方显式引用了 shotSelections（receiptId / checkedTimesMs），逐项严格核验真伪、时效与源窗授权实发帧；不靠空引用记 verified。
  for (const cite of options.shotSelections ?? []) {
    if (!Number.isInteger(cite.segmentIndex) || cite.segmentIndex < 0 || cite.segmentIndex >= input.segments.length) {
      throw new AgentToolError("INVALID_INPUT", `shotSelections.segmentIndex=${cite.segmentIndex} 超出当前片段数量。`);
    }
    const receiptId = cite.receiptId?.trim();
    if (cite.receiptId !== undefined && !receiptId) {
      throw new AgentToolError("INVALID_INPUT", `shotSelections[#${cite.segmentIndex}] 的 receiptId 不能为空。`);
    }
    if (!receiptId) {
      if (cite.checkedTimesMs?.length) {
        throw new AgentToolError("INVALID_INPUT", `shotSelections[#${cite.segmentIndex}] 声明了 checkedTimesMs，但缺少有效的取帧收据 receiptId。`);
      }
      continue;
    }
    const receipt = receipts.get(receiptId);
    if (!receipt) {
      throw new AgentToolError("INVALID_INPUT", `shotSelections[#${cite.segmentIndex}] 引用的取帧收据 ${receiptId} 不存在或不属于当前作品。`);
    }
    if (!isReceiptEligibleForShotSelection(receipt.usage)) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `shotSelections[#${cite.segmentIndex}] 引用的收据 ${receipt.receiptId} 用途为 ${receipt.usage}，不可冒充选镜（shot_selection）视觉核验收据。`,
      );
    }
    const seg = input.segments[cite.segmentIndex]!;
    const slot = seg.kind === "video" && seg.pictureSource ? seg.pictureSource.inputSlot : seg.inputSlot;
    const segRef = resolveSegmentInputRef(input.inputs, slot);
    const segBlobDigest = segRef ? resolveRefBlobDigest(db, blobs, scope, segRef) : null;
    if (!segRef || segBlobDigest !== receipt.blobDigest || !matchesReceiptSource(receipt, segRef)) {
      throw new AgentToolError("INVALID_INPUT", `shotSelections[#${cite.segmentIndex}] 的取帧收据与该片段素材 digest 不一致。`);
    }
    const stale = receiptStalenessReasons(receipt, baseline, segBlobDigest);
    if (stale.length > 0) {
      throw new AgentToolError("INVALID_INPUT", `shotSelections[#${cite.segmentIndex}] 的取帧收据已过期（${stale.join("、")}），请重新取帧核验。`);
    }
    const sourceWindow = resolveSegmentVisualSourceWindow(seg);
    if (!canReuseVisual(segRef, segBlobDigest)) throw new AgentToolError("AUTHORIZATION_REQUIRED", "当前授权不允许引用该画面收据。");
    const segAuthConstraint = currentBounds;
    const coveredTimes = collectAuthorizedReceiptFrameTimesInWindow(
      receipt,
      sourceWindow,
      segAuthConstraint,
    );
    if (coveredTimes.size === 0) {
      const reason = !receipt.visualSentToModel
        ? "仅含转写或本地信号、未向模型发送可核视觉帧，不可冒充看帧证据"
        : receipt.legacySummaryOnly
          ? "为缺真实发送时间或授权记录的历史旧摘要，不可冒充真帧"
          : `在实际源区间 [${sourceWindow.startMs}ms, ${sourceWindow.endMs}ms) 内没有符合当前授权的实发帧`;
      throw new AgentToolError(
        "INVALID_INPUT",
        `shotSelections[#${cite.segmentIndex}] 引用的收据 ${receipt.receiptId} ${reason}。`,
      );
    }
    if (cite.checkedTimesMs?.length) {
      // 显式声明 checkedTimesMs 必须严格核对模型直接收到的真帧时刻（严禁虚报被去重未实发的时刻）。
      const directlySentTimes = collectDirectlySentReceiptFrameTimesInWindow(
        receipt,
        sourceWindow,
        segAuthConstraint,
      );
      for (const t of cite.checkedTimesMs) {
        if (!directlySentTimes.has(t)) {
          throw new AgentToolError(
            "INVALID_INPUT",
            `shotSelections[#${cite.segmentIndex}] 声明核对过 t=${t}ms，不在收据 ${receipt.receiptId} 于实际源区间 [${sourceWindow.startMs}ms, ${sourceWindow.endMs}ms) 内的直接实发真帧时刻中。`,
          );
        }
      }
    }
  }

  // 共用五要素规范作用域（素材版本、实际源窗、用途、脚本、参考范围）按时序汇总最新有效决定：
  // - 仅相同范围的明确新决定能改变该范围的淘汰（保留同证据跨标签改判，异窗/异用途/单纯重看不覆写）；
  // - 补镜缺口仅可由同一基线与用途下时序更晚且未被推翻的同标签 selected 消警，同标签绝不替异版消警。
  const baselineScope = {
    scriptDigest: baseline.script.scriptDigest,
    referenceDigests: baseline.referenceDigests,
  };
  const { activeByScope: latestDecisionByScope } = resolveActiveDecisionByScope(
    mem?.shotDecisions ?? [],
  );
  const activeRejectedDecisions: DirectorShotDecisionMemory[] = [];
  const rejectedDigests = new Set<string>();
  for (const { decision: d } of latestDecisionByScope.values()) {
    if (d.verdict !== "rejected") continue;
    if (!decisionMatchesBaselineScope(d, baselineScope, "reject")) continue;
    activeRejectedDecisions.push(d);
    // 仅全片淘汰的素材排除在替代推荐池之外（局部淘汰窗仍可能存在其他合格窗）。
    const normWin = normalizeDecisionWindow(d);
    if (normWin.startMs === undefined && normWin.endMs === undefined && normalizeShotUsage(d.usage) === "shot_selection") {
      rejectedDigests.add(d.digest);
    }
  }
  const unresolvedReplenishments = resolveUnresolvedReplenishments(
    mem?.shotDecisions ?? [],
    baselineScope,
  );

  const videoReadyCount = baseline.readySources.filter(s => s.mediaKind === "video" && s.assetRole !== "rendered_cut").length;
  const selectedDistinctVideoDigests = new Set<string>();
  for (const seg of input.segments) {
    if (seg.kind !== "video") continue;
    const slot = seg.pictureSource ? seg.pictureSource.inputSlot : seg.inputSlot;
    const ref = resolveSegmentInputRef(input.inputs, slot);
    if (ref) selectedDistinctVideoDigests.add(resolveRefBlobDigest(db, blobs, scope, ref));
  }
  const hasSelectionCriteria =
    baseline.references.length > 0
    || videoReadyCount > selectedDistinctVideoDigests.size
    || SHOT_SELECTION_INTENT_RE.test(userText);

  const verifiedSegmentIndices: number[] = [];
  const unverifiedSegmentIndices: number[] = [];
  const blockingIssues: ShotSelectionAuditResult["blockingIssues"] = [];
  const warnings: ShotSelectionAuditResult["warnings"] = [];
  const unverifiableGaps: string[] = [];

  if (!visualAuthorized) {
    unverifiableGaps.push(
      isLocalOnly
        ? "当前请求处于 local_only 本地模式，未执行视觉帧核验"
        : "本轮受门禁限制未执行视觉帧核验，无法目视确认人物/服装/动作",
    );
  }
  if (!transcriptAuthorized) {
    unverifiableGaps.push("本轮未授权暴露口播转写，仅做本地无外发边界检查");
  }

  for (let i = 0; i < input.segments.length; i++) {
    const seg = input.segments[i]!;
    if (seg.kind !== "video") {
      verifiedSegmentIndices.push(i);
      continue;
    }
    if (options.patchReplacedSegmentIndices !== undefined) {
      // 传入精确替镜索引集合时：跳过集合外全部视频段且不放入 verifiedSegmentIndices；集合内视频段无论是否带 pictureSource 均核验。
      if (!options.patchReplacedSegmentIndices.has(i)) {
        continue;
      }
    } else if (options.patchOnlyReplacedSegments && !seg.pictureSource) {
      // 未传精确替镜索引集合时沿用旧兼容行为：跳过无 pictureSource 的外围原片视频段并计入 verifiedSegmentIndices。
      verifiedSegmentIndices.push(i);
      continue;
    }
    const pictureSlot = seg.pictureSource ? seg.pictureSource.inputSlot : seg.inputSlot;
    const pictureRef = resolveSegmentInputRef(input.inputs, pictureSlot);
    const audioRef = resolveSegmentInputRef(input.inputs, seg.inputSlot);
    if (!pictureRef) continue;
    const pictureBlobDigest = resolveRefBlobDigest(db, blobs, scope, pictureRef);
    const audioBlobDigest = audioRef ? resolveRefBlobDigest(db, blobs, scope, audioRef) : null;
    const segLocked = Boolean(seg.lockCut || isSegmentLockedByExplicitConstraints(cutConstraints, i));
    const sourceWindow = resolveSegmentVisualSourceWindow(seg);
    const audioWindow: TimeRangeMs = { startMs: seg.startMs, endMs: seg.startMs + seg.durationMs };
    const audioAudible = (seg.originalGain ?? 1) > 0;
    const pictureTarget = {
      revisionId: pictureRef.kind === "artifact_revision" ? pictureRef.revisionId : null,
      blobId: pictureRef.kind === "blob" ? pictureRef.blobId : null,
      blobDigest: pictureBlobDigest,
    };

    // 1) 按五要素作用域核查淘汰：仅当素材版本、用途(shot_selection)、当前基线匹配且淘汰源窗与当前画面源窗重叠时拦截。
    const rejected = activeRejectedDecisions.find(d =>
      normalizeShotUsage(d.usage) === "shot_selection"
      && decisionMatchesMediaTarget(d, pictureTarget)
      && sourceWindowsOverlap(d, sourceWindow),
    );
    if (rejected && !segLocked) {
      const alts = findAlternativeCandidateRefs(db, blobs, scope.ownerId, baseline, new Set([pictureBlobDigest]), rejectedDigests);
      blockingIssues.push({
        segmentIndex: i,
        code: "rejected_clip",
        message: `第 ${i + 1} 段使用的素材已依据收据 ${rejected.receiptId} 判定淘汰（${(rejected.issues ?? []).join("/") || "不合格"}：${rejected.rationale}），不能直接混剪出片；请替换为合格候选或按原提案门补镜。`,
        ...(alts.length ? { suggestedReplacementRefs: alts } : {}),
      });
      unverifiedSegmentIndices.push(i);
      continue;
    }

    // 2) 旧稿/旧台词检测（严格本机零外发，无交集不退整轨，静音的旧声与可见口型分开）。
    let audioStaleCheck: ReturnType<typeof checkLocalSegmentStaleScript> | null = null;
    if (!segLocked && !allowOldVersion && audioAudible && audioRef && audioBlobDigest) {
      audioStaleCheck = checkLocalSegmentStaleScript(
        db,
        blobs,
        scope,
        input.workId,
        audioRef,
        audioBlobDigest,
        baseline,
        audioWindow,
      );
      if (audioStaleCheck.isStaleScript) {
        const alts = findAlternativeCandidateRefs(db, blobs, scope.ownerId, baseline, new Set([audioBlobDigest]), rejectedDigests);
        blockingIssues.push({
          segmentIndex: i,
          code: "stale_script_dialogue",
          message: `第 ${i + 1} 段原片口播内容匹配历史旧稿（旧稿重合 ${(audioStaleCheck.staleOverlap * 100).toFixed(0)}% vs 现行脚本 ${(audioStaleCheck.currentOverlap * 100).toFixed(0)}%），请替换为符合最新脚本的候选或补拍。`,
          ...(alts.length ? { suggestedReplacementRefs: alts } : {}),
        });
        unverifiedSegmentIndices.push(i);
        continue;
      }
    }

    // 静音或画音分离（pictureSource）时：不按画面源未播出的旧声阻断，但若该画面源窗原带旧台词口播，单独提示可见口型风险。
    const pictureAudioMutedOrReplaced = !audioAudible || Boolean(seg.pictureSource);
    let pictureLipCheckStale = false;
    if (!segLocked && !allowOldVersion && pictureAudioMutedOrReplaced) {
      const picSpeech = checkLocalSegmentStaleScript(
        db,
        blobs,
        scope,
        input.workId,
        pictureRef,
        pictureBlobDigest,
        baseline,
        sourceWindow,
      );
      pictureLipCheckStale = picSpeech.isStaleScript;
    }

    // 3) 视觉核验收据校验：仅当本轮已授权视觉核验 + 存在参考图/多候选/选镜诉求 + 未锁定切点时要求有效非过期收据。
    const pictureVisualAuthConstraint = currentBounds;
    const pictureAccess = checkVisualReuseAccess(pictureRef, pictureBlobDigest);
    const { live, stale } = pictureAccess.visualAllowed ? findMatchingLiveReceipt(
      receipts,
      baseline,
      pictureRef,
      pictureBlobDigest,
      sourceWindow,
      pictureVisualAuthConstraint,
    ) : { live: null, stale: null };
    if (live) {
      verifiedSegmentIndices.push(i);
      const audioWindowConfirmedDisjoint = Boolean(audioStaleCheck?.hasWordTiming && audioStaleCheck.inWindowWordCount === 0);
      if (live.dialogueStatus === "stale_script_match" && !segLocked && !allowOldVersion) {
        if (!pictureAudioMutedOrReplaced && !audioWindowConfirmedDisjoint) {
          const alts = findAlternativeCandidateRefs(db, blobs, scope.ownerId, baseline, new Set([pictureBlobDigest]), rejectedDigests);
          blockingIssues.push({
            segmentIndex: i,
            code: "stale_script_dialogue",
            message: `第 ${i + 1} 段取帧核验收据（${live.receiptId}）显示该素材口播为历史旧台词，请替换为现行台词镜头或补镜。`,
            ...(alts.length ? { suggestedReplacementRefs: alts } : {}),
          });
        } else if (pictureAudioMutedOrReplaced && !pictureLipCheckStale) {
          // 若无本地词界细分窗口，且收据显示原片带旧台词，同样提醒核对可见口型而不按旧声阻断。
          const picWordCheck = checkLocalSegmentStaleScript(db, blobs, scope, input.workId, pictureRef, pictureBlobDigest, baseline, sourceWindow);
          if (!picWordCheck.hasWordTiming) {
            pictureLipCheckStale = true;
          }
        }
      }
      if (pictureLipCheckStale) {
        warnings.push({
          segmentIndex: i,
          code: "muted_source_lip_check",
          message: `第 ${i + 1} 段原声已静音或已换声，不按旧声对白拦截；但该画面源窗原带旧台词口播，请以画面帧核实是否存在可见口型冲突。`,
        });
      }
    } else if (visualAuthorized && hasSelectionCriteria && !segLocked) {
      unverifiedSegmentIndices.push(i);
      const alts = findAlternativeCandidateRefs(db, blobs, scope.ownerId, baseline, new Set([pictureBlobDigest]), rejectedDigests);
      const targetLabel = formatMediaRefTarget(pictureRef);
      const windowLabel = `[${sourceWindow.startMs}ms, ${sourceWindow.endMs}ms)`;
      const suggestedTimeMs = pictureAccess.directVisualAllowed
        ? suggestWindowSampleTimeMs(sourceWindow, pictureVisualAuthConstraint)
        : null;
      const frameRead = pictureRef.kind === "artifact_revision" && suggestedTimeMs !== null
        ? { artifactId: pictureRef.artifactId, revisionId: pictureRef.revisionId, frameTimesMs: [suggestedTimeMs] }
        : undefined;
      const inspectHint = frameRead
        ? `调用 read_artifact（frameTimesMs: [${suggestedTimeMs}]，疑点时刻 ${suggestedTimeMs}ms）核验`
        : pictureRef.kind === "blob" && suggestedTimeMs !== null
          ? `调用 inspect_shot_candidates（plannedSegments: [{ blobId: ${JSON.stringify(pictureRef.blobId)}, startMs: ${sourceWindow.startMs}, durationMs: ${sourceWindow.endMs - sourceWindow.startMs} }]，疑点时刻 ${suggestedTimeMs}ms）核验`
          : null;
      const unauthRangeFallback = "当前授权范围无法核验该段，请改用已获准的替代镜头";
      if (stale) {
        blockingIssues.push({
          segmentIndex: i,
          code: "stale_receipt",
          message: `第 ${i + 1} 段（素材 ${targetLabel}，实际源区间 ${windowLabel}）旧取帧收据（${stale.receipt.receiptId}）已过期（${stale.reasons.join("、")}），${inspectHint ? `请重新${inspectHint}` : unauthRangeFallback}。`,
          ...(alts.length ? { suggestedReplacementRefs: alts } : {}),
        });
      } else {
        blockingIssues.push({
          segmentIndex: i,
          code: "unverified_visual",
          ...(frameRead ? { frameRead } : {}),
          message: `第 ${i + 1} 段（素材 ${targetLabel}，实际源区间 ${windowLabel}）尚无有效取帧核验收据，${inspectHint ? `请先${inspectHint}` : unauthRangeFallback}。`,
          ...(alts.length ? { suggestedReplacementRefs: alts } : {}),
        });
      }
    } else {
      // 未授权看帧或普通无关拼剪/锁定切点：放行但诚实记录未视觉核验状态。
      unverifiedSegmentIndices.push(i);
      if (stale) {
        warnings.push({
          segmentIndex: i,
          code: "stale_cached_receipt",
          message: `第 ${i + 1} 段历史缓存收据已过期（${stale.reasons.join("、")}）。`,
        });
      }
    }
  }

  // 4) 若有已记录的缺失镜头仍未补齐且当前无替换，提示走原提案门（或披露缺项）。
  if (unresolvedReplenishments.length > 0 && blockingIssues.length === 0) {
    for (const gap of unresolvedReplenishments) {
      warnings.push({
        segmentIndex: 0,
        code: "unresolved_replenishment_gap",
        message: `镜位「${gap.shotLabel}」此前已标记需要补镜（${gap.rationale}），如仍缺合格镜头请通过原提案门 prepare_production 补齐或向用户披露缺项。`,
      });
    }
  }

  const paidReplenishmentAllowed = !options.activeContinuation;
  const hasReplacements = blockingIssues.some(b => (b.suggestedReplacementRefs?.length ?? 0) > 0);
  const replenishmentGuidance: ReplenishmentGuidance = blockingIssues.length > 0
    ? hasReplacements
      ? {
          needed: false,
          paidReplenishmentAllowed,
          action: "replace_from_verified_candidates",
          recommendedTool: null,
          missingReasons: blockingIssues.map(b => b.message),
          note: "存在同作品可用替换候选，请先核验并替换为合格镜头。",
        }
      : paidReplenishmentAllowed
        ? {
            needed: true,
            paidReplenishmentAllowed: true,
            action: "propose_missing_shot",
            recommendedTool: "prepare_production",
            missingReasons: blockingIssues.map(b => b.message),
            note: "当前无可用替换候选，请通过原提案门 prepare_production 为缺失镜头提交补镜提案（通用空镜可先查 search_materials）。",
          }
        : {
            needed: true,
            paidReplenishmentAllowed: false,
            action: "disclose_gap_only",
            recommendedTool: null,
            missingReasons: blockingIssues.map(b => b.message),
            note: "当前禁止额外付费生成且无合格替换镜头，请如实披露具体缺项。",
          }
    : {
        needed: false,
        paidReplenishmentAllowed,
        action: "none",
        recommendedTool: null,
        missingReasons: [],
        note: unverifiedSegmentIndices.length > 0
          ? "当前放行，但存在未视觉核验片段，尚未完成视觉核验。"
          : "当前片段选镜核验通过。",
      };

  const status: ShotSelectionAuditResult["status"] = blockingIssues.length > 0
    ? "blocked"
    : warnings.length > 0 || unverifiedSegmentIndices.length > 0
      ? "needs_review"
      : "verified";

  return {
    workId: input.workId,
    status,
    visualAuthorized,
    transcriptAuthorized,
    explicitCutPointsLocked,
    verifiedSegmentIndices,
    unverifiedSegmentIndices,
    blockingIssues,
    warnings,
    replenishmentGuidance,
    unverifiableGaps,
  };
}

// 业务层仍拒绝受理。仅当缺实帧是唯一阻断时，Pi 可以按现有读权限把缺帧带回下一次判断。
export class MissingShotFrames extends AgentToolError {
  constructor(message: string, readonly gaps: ShotSelectionAuditResult["blockingIssues"]) {
    super("INVALID_INPUT", message);
  }
}

/**
 * 真实 render_project 受理前的导演选镜强制门禁（初剪与授权续剪统一生效）：
 * - 守住无关任务、非 mixed_concat、未指定精确替镜索引时的局部 patch/recut（有 parent）、用户显式锁定切点（lockCut / hasUserExplicitCutPoints）、
 *   原声保留及未授权视觉查看时的正常本地拼剪；
 * - 拦住：已判定淘汰的错人/错衣素材混入、旧稿旧台词素材混入、以及在已授权看帧且存在参考图/多候选时未取帧或收据过期盲选。
 */
export function verifyShotSelectionBeforeRender(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  context: RequestContext,
  project: ToolRenderProject,
  options: ShotSelectionScope & {
    userText?: string;
    cutConstraints?: ExplicitCutConstraints;
    parent?: string;
    activeContinuation?: ContinuationRow | null;
    patchOnlyReplacedSegments?: boolean;
    patchReplacedSegmentIndices?: ReadonlySet<number>;
  } = {},
): void {
  // 未传入精确替镜索引集合时，局部返修/继承改剪（parent 存在）不误拦；仅核验正式/草稿 mixed_concat 主拼剪操作。
  if (options.parent && options.patchReplacedSegmentIndices === undefined) return;

  for (const op of project.operations) {
    if (op.parameters.assembly !== "mixed_concat") continue;
    const audit = auditMixedCutSelection(
      db,
      blobs,
      context,
      {
        workId: project.workId,
        inputs: op.inputs,
        segments: op.parameters.segments,
      },
      options,
    );
    if (audit.blockingIssues.length > 0) {
      const detail = audit.blockingIssues.map(item => item.message).join("；");
      const nextStep = audit.replenishmentGuidance.note;
      const message = `渲染前选镜核验未通过：${detail}。${nextStep}`;
      // 任何后台接续回合（含普通自动续剪与交付 QC）均不走自动补帧预览，必须显式 read_artifact。
      if (!options.activeContinuation && audit.blockingIssues.every(issue => issue.frameRead)) {
        throw new MissingShotFrames(message, audit.blockingIssues);
      }
      throw new AgentToolError("INVALID_INPUT", message);
    }
  }
}

/**
 * 判断自动接续回合（activeContinuation）是否经源用户消息真实授权向模型展示允许清单内视频/图片低清关键帧。
 * 绝不读取系统唤醒文案，只核验同 owner、同会话、role='user' 的源消息。
 */
export function resolveContinuationVisualAuth(
  db: AgentDatabase,
  context: RequestContext,
  activeContinuation: ContinuationRow,
  precomputedGate?: TurnMediaOutboundGate,
): {
  visualAuthorized: boolean;
  transcriptAuthorized: boolean;
  restricted: boolean;
  ambiguousTime: boolean;
  allowedTimesMs: number[];
  allowedRangesMs: TimeRangeMs[];
  mentionedVersions: number[];
  sourceUserText: string;
} {
  const deny = (sourceUserText = "") => ({
    visualAuthorized: false,
    transcriptAuthorized: false,
    restricted: true,
    ambiguousTime: false,
    allowedTimesMs: [] as number[],
    allowedRangesMs: [] as TimeRangeMs[],
    mentionedVersions: [] as number[],
    sourceUserText,
  });
  const source = getMessageRow(db, activeContinuation.owner_id, activeContinuation.source_message_id);
  if (
    !source
    || source.owner_id !== context.actorId
    || source.conversation_id !== context.conversationId
    || source.role !== "user"
  ) {
    return deny();
  }
  const turnGate = precomputedGate ?? resolveTurnMediaOutboundGate(
    db,
    { ownerId: context.actorId, conversationId: context.conversationId },
    {
      activeContinuation,
      targetScope: { workId: activeContinuation.work_id },
    },
  );
  if (turnGate.corruptBlocked || turnGate.stopOrCancel || turnGate.visualOutboundRestricted) {
    return deny(source.text);
  }
  return {
    visualAuthorized: !turnGate.visualOutboundRestricted,
    transcriptAuthorized: !turnGate.transcriptOutboundRestricted,
    restricted: false,
    ambiguousTime: false,
    allowedTimesMs: [],
    allowedRangesMs: [],
    mentionedVersions: [],
    sourceUserText: source.text,
  };
}

/** 供受控续剪 read_artifact 按版本/digest 缓存抽取去重低清关键帧并返回实测收据（严禁越权、越界或绕过单点时刻限制）。 */
export async function presentLowResContinuationMedia(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  now: string,
  context: RequestContext,
  activeContinuation: ContinuationRow,
  revision: {
    artifactId: string;
    revisionId: string;
    revisionNumber: number;
    content: MediaContent;
  },
  frameTimesMs: readonly number[] | undefined,
  signal?: AbortSignal,
  dedup?: {
    sessionId?: string | null;
    liveContextVisualKeys?: ReadonlySet<string>;
    forceVisualRefresh?: boolean;
  },
): Promise<{
  blocks: ShotToolContentBlock[];
  receipt: ShotEvidenceReceipt;
  emittedVisualEvidence: VisualContextEvidenceTag[];
  forceRefreshApplied: boolean;
} | null> {
  const auth = resolveContinuationVisualAuth(db, context, activeContinuation);
  if (!auth.visualAuthorized) return null;
  const contGatewayReqId = resolveExistingGatewayRequestId(db, context.actorId, activeContinuation.source_request_id)
    ?? resolveExistingGatewayRequestId(db, context.actorId, activeContinuation.continuation_request_id);
  const contAccess = checkMediaOutboundAccess(db, {
    ownerId: context.actorId,
    conversationId: context.conversationId,
    ...(contGatewayReqId ? { requestId: contGatewayReqId } : {}),
    actionSourceMessageId: activeContinuation.source_message_id,
    artifactId: revision.artifactId,
    revisionId: revision.revisionId,
    boundWorkId: activeContinuation.work_id,
  });
  if (!contAccess.visualAllowed) return null;

  const blob = blobs.get(context.actorId, revision.content.blobId);
  blobs.verify(blob);
  const file = blobs.filePath(blob.digest);
  const forceRefreshApplied = Boolean(
    dedup?.forceVisualRefresh || isExplicitVisualReinspectText(auth.sourceUserText),
  );
  const baseline = resolveWorkSelectionBaseline(
    db,
    blobs,
    { ownerId: context.actorId, conversationId: context.conversationId },
    activeContinuation.work_id,
    { context, activeContinuation },
  );
  const emittedVisualEvidence: VisualContextEvidenceTag[] = [];
  const canDedupKey = (evidenceKey: string): boolean =>
    !forceRefreshApplied && Boolean(dedup?.liveContextVisualKeys?.has(evidenceKey));

  if (revision.content.mimeType.startsWith("image/")) {
    const imgEvidenceKey = hashVisualEvidenceKey({
      actorId: context.actorId,
      conversationId: context.conversationId,
      requestId: context.requestId,
      executionEpoch: context.executionEpoch,
      sessionId: dedup?.sessionId ?? null,
      actionSourceMessageId: context.actionSourceMessageId,
      authScope: `cont:img:${activeContinuation.id}:${activeContinuation.source_message_id}`,
      artifactId: revision.artifactId,
      revisionId: revision.revisionId,
      blobId: blob.id,
      blobDigest: blob.digest,
      baselineFingerprint: baseline.baselineFingerprint,
      timeMs: 0,
      resolutionTier: "low_512",
      cropKey: "full",
    });
    if (canDedupKey(imgEvidenceKey)) {
      const sampled: SampledKeyframeReceiptEntry[] = [{
        timeMs: 0,
        role: "reference",
        reason: "授权续剪参考图",
        frameDigest: blob.digest.slice(0, 16),
        width: 0,
        height: 0,
        bytes: 0,
      }];
      const receipt = recordVisualReadReceipt(db, blobs, now, context, {
        workId: activeContinuation.work_id,
        artifactId: revision.artifactId,
        revisionId: revision.revisionId,
        revisionNumber: revision.revisionNumber,
        blobId: blob.id,
        blobDigest: blob.digest,
        mediaKind: "image",
        sampledFrames: sampled,
        authorizedRangesMs: null,
        durationMs: null,
        activeContinuation,
      });
      return {
        receipt,
        emittedVisualEvidence,
        forceRefreshApplied,
        blocks: [
          { type: "text", text: `[授权续剪参考图 receipt=${receipt.receiptId} rev=${revision.revisionId} digest=${blob.digest.slice(0, 12)} 已在本轮当前上下文展示，直接复用]` },
        ],
      };
    }
    const { bytes: rawImg, mimeType } = await readModelImage(file, revision.content.mimeType, blob.size_bytes, signal);
    const compact = await compressLowResJpeg(rawImg, mimeType);
    const frameDigest = sha256Hex(Buffer.from(compact.dataBase64, "base64")).slice(0, 16);
    const sampled: SampledKeyframeReceiptEntry[] = [{
      timeMs: 0,
      role: "reference",
      reason: "授权续剪参考图",
      frameDigest,
      width: compact.width,
      height: compact.height,
      bytes: compact.bytes,
    }];
    const receipt = recordVisualReadReceipt(db, blobs, now, context, {
      workId: activeContinuation.work_id,
      artifactId: revision.artifactId,
      revisionId: revision.revisionId,
      revisionNumber: revision.revisionNumber,
      blobId: blob.id,
      blobDigest: blob.digest,
      mediaKind: "image",
      sampledFrames: sampled,
      authorizedRangesMs: null,
      durationMs: null,
      activeContinuation,
    });
    const imgBlock = { type: "image" as const, data: compact.dataBase64, mimeType: compact.mimeType };
    emittedVisualEvidence.push({
      k: imgEvidenceKey,
      d: shotImageBlockDigest(imgBlock),
    });
    return {
      receipt,
      emittedVisualEvidence,
      forceRefreshApplied,
      blocks: [
        { type: "text", text: `[授权续剪参考图 receipt=${receipt.receiptId} rev=${revision.revisionId} digest=${blob.digest.slice(0, 12)}]` },
        imgBlock,
      ],
    };
  }

  if (ALLOWED_VIDEO_MIMES.has(revision.content.mimeType)) {
    // 门禁严格发生在任何视频探测与解码读取之前：范围统一半开 [startMs, endMs)，独立精确点通过 allowedTimesMs 精确放行。
    const hasPointConstraint = auth.allowedTimesMs.length > 0;
    const hasRangeConstraint = auth.allowedRangesMs.length > 0;
    if (hasPointConstraint && !hasRangeConstraint && !frameTimesMs?.length) {
      throw new AgentToolError("INVALID_INPUT", "源委托仅授权查看指定时间点，请通过 frameTimesMs 精确指定允许时刻，严禁自动全片抽帧。");
    }
    if (frameTimesMs?.length) {
      if (frameTimesMs.some(t => !isNonNegInt(t))) {
        throw new AgentToolError("INVALID_INPUT", "请求的 frameTimesMs 必须是非负整数毫秒数组。");
      }
      if (
        (hasPointConstraint || hasRangeConstraint)
        && frameTimesMs.some(
          t => !isTimeInVisualAuthBounds(t, { authorizedRangesMs: auth.allowedRangesMs, authorizedTimesMs: auth.allowedTimesMs }),
        )
      ) {
        throw new AgentToolError("INVALID_INPUT", "请求的 frameTimesMs 超出源委托明确授权的时间点或区间。");
      }
    }

    const { facts } = await probeVideoFileCached(blobs, blob.digest, file, {
      ...(forceRefreshApplied ? { forceRefresh: true } : {}),
      ...(signal ? { signal } : {}),
    });

    const authorizedRanges = hasRangeConstraint
      ? intersectRanges({ startMs: 0, endMs: facts.videoDurationMs }, auth.allowedRangesMs)
      : undefined;
    if (hasRangeConstraint && (!authorizedRanges || authorizedRanges.length === 0)) {
      throw new AgentToolError("INVALID_INPUT", "请求查看的视频超出源委托授权的时间区间。");
    }
    const videoAuthScope = JSON.stringify([
      "cont:video",
      activeContinuation.id,
      activeContinuation.source_message_id,
      authorizedRanges ?? null,
      auth.allowedTimesMs,
    ]);
    if (frameTimesMs?.length) {
      if (frameTimesMs.some(t => t < 0 || t >= facts.videoDurationMs)) {
        throw new AgentToolError("INVALID_INPUT", `请求的 frameTimesMs 超出视频实际时长（${facts.videoDurationMs}ms）。`);
      }
      const keyByTime = new Map<number, string>();
      const missingTimes: number[] = [];
      for (const t of frameTimesMs) {
        const key = hashVisualEvidenceKey({
          actorId: context.actorId,
          conversationId: context.conversationId,
          requestId: context.requestId,
          executionEpoch: context.executionEpoch,
          sessionId: dedup?.sessionId ?? null,
          actionSourceMessageId: context.actionSourceMessageId,
          authScope: videoAuthScope,
          artifactId: revision.artifactId,
          revisionId: revision.revisionId,
          blobId: blob.id,
          blobDigest: blob.digest,
          baselineFingerprint: baseline.baselineFingerprint,
          timeMs: t,
          resolutionTier: "low_512",
          cropKey: "full",
        });
        keyByTime.set(t, key);
        if (!canDedupKey(key)) missingTimes.push(t);
      }
      const rawFrames = missingTimes.length > 0 ? await extractVideoFrames(file, missingTimes, signal, "poster") : [];
      const rawByTime = new Map<number, Buffer>();
      for (let i = 0; i < missingTimes.length; i++) rawByTime.set(missingTimes[i]!, rawFrames[i]!);

      const sampled: SampledKeyframeReceiptEntry[] = [];
      const blocks: ShotToolContentBlock[] = [];
      for (const t of frameTimesMs) {
        const key = keyByTime.get(t)!;
        const raw = rawByTime.get(t);
        if (!raw) {
          if (canDedupKey(key)) {
            blocks.push({ type: "text", text: `t=${t}ms（已在本轮当前上下文展示，直接复用）` });
            sampled.push({
              timeMs: t,
              role: "explicit",
              reason: "授权续剪指定时刻（复用当前上下文）",
              frameDigest: sha256Hex(`${blob.digest}:${t}`).slice(0, 16),
              width: 0,
              height: 0,
              bytes: 0,
              sentAt: now,
              authScope: videoAuthScope,
            });
          }
          continue;
        }
        const compact = await compressLowResJpeg(raw, "image/jpeg");
        const frameDigest = sha256Hex(Buffer.from(compact.dataBase64, "base64")).slice(0, 16);
        const imgBlock = { type: "image" as const, data: compact.dataBase64, mimeType: compact.mimeType };
        emittedVisualEvidence.push({
          k: key,
          d: shotImageBlockDigest(imgBlock),
        });
        blocks.push({ type: "text", text: `t=${t}ms` });
        blocks.push(imgBlock);
        sampled.push({
          timeMs: t,
          role: "explicit",
          reason: "授权续剪指定时刻",
          frameDigest,
          width: compact.width,
          height: compact.height,
          bytes: compact.bytes,
          sentAt: now,
          authScope: videoAuthScope,
        });
      }
      const receipt = recordVisualReadReceipt(db, blobs, now, context, {
        workId: activeContinuation.work_id,
        artifactId: revision.artifactId,
        revisionId: revision.revisionId,
        revisionNumber: revision.revisionNumber,
        blobId: blob.id,
        blobDigest: blob.digest,
        mediaKind: "video",
        sampledFrames: sampled,
        authorizedRangesMs: authorizedRanges ?? null,
        ...(hasPointConstraint ? { authorizedTimesMs: [...auth.allowedTimesMs] } : {}),
        authScope: videoAuthScope,
        framesDeliveredToModel: sampled.some(f => Boolean(f.sentAt)),
        durationMs: facts.videoDurationMs,
        hasAudio: facts.hasAudio,
        activeContinuation,
      });
      blocks.unshift({
        type: "text",
        text: `[授权续剪取帧收据 receipt=${receipt.receiptId} rev=${revision.revisionId} digest=${blob.digest.slice(0, 12)} sampledTimesMs=${frameTimesMs.join(",")}]`,
      });
      return { receipt, blocks, emittedVisualEvidence, forceRefreshApplied };
    }

    const { payload } = await extractLowResKeyframesCached(blobs, blob.digest, file, facts, {
      ...(authorizedRanges?.length ? { authorizedRanges } : {}),
      ...(hasPointConstraint ? { explicitTimesMs: auth.allowedTimesMs } : {}),
      maxFrames: 4,
      ...(forceRefreshApplied ? { forceRefresh: true } : {}),
      ...(signal ? { signal } : {}),
    });
    const sampled: SampledKeyframeReceiptEntry[] = [];
    const blocks: ShotToolContentBlock[] = [];
    for (const frame of payload.frames) {
      const key = hashVisualEvidenceKey({
        actorId: context.actorId,
        conversationId: context.conversationId,
        requestId: context.requestId,
        executionEpoch: context.executionEpoch,
        sessionId: dedup?.sessionId ?? null,
        actionSourceMessageId: context.actionSourceMessageId,
        authScope: videoAuthScope,
        artifactId: revision.artifactId,
        revisionId: revision.revisionId,
        blobId: blob.id,
        blobDigest: blob.digest,
        baselineFingerprint: baseline.baselineFingerprint,
        timeMs: frame.timeMs,
        resolutionTier: "low_512",
        cropKey: "full",
      });
      const contShotWindowMs = frame.shotWindowMs
        ? { startMs: frame.shotWindowMs.startMs, endMs: frame.shotWindowMs.endMs }
        : undefined;
      const contShotTag = frame.shotIndex !== undefined && contShotWindowMs
        ? `shot=#${frame.shotIndex} window=${contShotWindowMs.startMs}..${contShotWindowMs.endMs}ms `
        : "";
      if (canDedupKey(key)) {
        blocks.push({ type: "text", text: `${contShotTag}t=${frame.timeMs}ms（${frame.role}：已在本轮当前上下文展示，直接复用）` });
      } else {
        const imgBlock = { type: "image" as const, data: frame.dataBase64, mimeType: frame.mimeType };
        emittedVisualEvidence.push({
          k: key,
          d: shotImageBlockDigest(imgBlock),
        });
        blocks.push({ type: "text", text: `${contShotTag}t=${frame.timeMs}ms（${frame.role}：${frame.reason}）` });
        blocks.push(imgBlock);
      }
      const dedupVerifiedTimesMs = (!hasPointConstraint || Boolean(authorizedRanges?.length))
        ? sanitizeDedupVerifiedTimesMs(
            frame.dedupVerifiedTimesMs,
            frame.timeMs,
            dt =>
              dt < facts.videoDurationMs
              && (
                !authorizedRanges?.length && !hasPointConstraint
                  ? true
                  : isTimeInVisualAuthBounds(dt, {
                      authorizedRangesMs: authorizedRanges,
                      authorizedTimesMs: hasPointConstraint ? auth.allowedTimesMs : undefined,
                    })
              ),
          )
        : undefined;
      sampled.push({
        timeMs: frame.timeMs,
        role: frame.role,
        reason: frame.reason,
        frameDigest: frame.frameDigest,
        width: frame.width,
        height: frame.height,
        bytes: frame.bytes,
        ...(frame.shotIndex !== undefined ? { shotIndex: frame.shotIndex } : {}),
        ...(contShotWindowMs ? { shotWindowMs: contShotWindowMs } : {}),
        sentAt: now,
        authScope: videoAuthScope,
        ...(dedupVerifiedTimesMs ? { dedupVerifiedTimesMs } : {}),
      });
    }
    const receipt = recordVisualReadReceipt(db, blobs, now, context, {
      workId: activeContinuation.work_id,
      artifactId: revision.artifactId,
      revisionId: revision.revisionId,
      revisionNumber: revision.revisionNumber,
      blobId: blob.id,
      blobDigest: blob.digest,
      mediaKind: "video",
      sampledFrames: sampled,
      authorizedRangesMs: authorizedRanges ?? null,
      ...(hasPointConstraint ? { authorizedTimesMs: [...auth.allowedTimesMs] } : {}),
      authScope: videoAuthScope,
      framesDeliveredToModel: sampled.some(f => Boolean(f.sentAt)),
      deduplicatedCount: payload.plan.deduplicatedCount,
      suspectCount: payload.plan.suspectCount,
      durationMs: facts.videoDurationMs,
      hasAudio: facts.hasAudio,
      activeContinuation,
    });
    blocks.unshift({
      type: "text",
      text: `[授权续剪去重低清关键帧 receipt=${receipt.receiptId} rev=${revision.revisionId} digest=${blob.digest.slice(0, 12)} sampled=${sampled.map(f => f.timeMs).join(",")}ms dedup=${payload.plan.deduplicatedCount}]`,
    });
    return { receipt, blocks, emittedVisualEvidence, forceRefreshApplied };
  }

  return null;
}
