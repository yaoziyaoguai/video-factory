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
import { extractAuthoritativeTurnInlineScript } from "./inline-script.js";
import { resolveAuthoritativeTurnUserMessages } from "./turn-work-scope.js";
import { planShotSelectionFrames, type EdgeVisualSummary, type ShotSelectionFramePlan } from "./frame-sampling.js";
import {
  ALLOWED_VIDEO_MIMES,
  buildBoundedSpeechSummaries,
  charBigramOverlap,
  clearLocalSignalCache,
  extractSuspectRangesFromIssues,
  findExistingAlignedWords,
  HARD_FORBID_LOCAL_CHECK_RE,
  intersectRanges,
  joinSpeechWords,
  normalizeSpeechChars,
  overlapsAnyRange,
  resolveTrustedReferenceText,
  scanLocalMediaSignalsCached,
  type ReviewDiagnosticIssue,
  type ReviewSpeechSegment,
} from "./media-review.js";
import {
  assessCandidateReviewIntent,
  assessMediaReadIntent,
  extractExplicitVersionNumbers,
  isTranscriptInspectionAuthorized,
  loadConversationVersionEvidenceIfNeeded,
  type TimeRangeMs,
} from "./review-intent.js";
import {
  collectWorkReadySources,
  projectLatestWorkCut,
  readWorkConfirmations,
  type WorkReadySourceItem,
} from "./work-assets-projection.js";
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
  authorizedRangesMs: TimeRangeMs[] | null;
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
  };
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
  evidenceBasis: "visual_keyframes_and_media_signals_only";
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
    frameDigest: string;
    width: number;
    height: number;
    bytes: number;
    mimeType: string;
    dataBase64: string;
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
const LOW_RES_MAX_BYTES = 48 * 1024;
const LOW_RES_JPEG_QUALITY = 65;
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

function loadWorkReceipts(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  scope: { ownerId: string; conversationId: string; workId: string },
): Map<string, ShotEvidenceReceipt> {
  const out = new Map<string, ShotEvidenceReceipt>();
  // 1) 从磁盘版本化缓存读取完整收据（含每帧摘要与授权区间）。
  const disk = readDiskCacheJson<ShotEvidenceReceipt[]>(workReceiptFilePath(blobs, scope));
  if (Array.isArray(disk)) {
    for (const item of disk) {
      if (item && typeof item.receiptId === "string" && item.workId === scope.workId) {
        out.set(item.receiptId, item);
      }
    }
  }
  // 2) 合并内存热缓存。
  for (const item of memoryReceiptCache.values()) {
    if (item.workId === scope.workId) {
      out.set(item.receiptId, item);
    }
  }
  // 3) 若磁盘缓存被清理，从 SQLite director_work_memory 恢复服务端收据摘要。
  const row = readWorkDirectorMemoryRow(db, scope.ownerId, scope.conversationId, scope.workId);
  for (const summary of row?.memory.evidenceReceipts ?? []) {
    if (out.has(summary.receiptId)) continue;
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
      authorizedRangesMs: null,
      sampledFrames: summary.sampledTimesMs.map((timeMs, idx) => ({
        timeMs,
        role: "cached",
        reason: "工作记忆缓存收据",
        frameDigest: summary.frameDigests[idx] ?? "",
        width: 0,
        height: 0,
        bytes: 0,
      })),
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

function saveWorkReceipt(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  now: string,
  scope: { ownerId: string; conversationId: string; workId: string },
  receipt: ShotEvidenceReceipt,
): void {
  const memKey = `${scope.ownerId}\0${scope.conversationId}\0${scope.workId}\0${receipt.receiptId}`;
  lruSet(memoryReceiptCache, memKey, receipt, MAX_MEM_RECEIPTS);

  const filePath = workReceiptFilePath(blobs, scope);
  const existing = readDiskCacheJson<ShotEvidenceReceipt[]>(filePath) ?? [];
  const next = existing.filter(item => item && item.receiptId !== receipt.receiptId);
  next.push(receipt);
  writeDiskCacheJson(filePath, next.slice(-64));

  syncShotEvidenceReceipt(db, now, scope, {
    receiptId: receipt.receiptId,
    artifactId: receipt.artifactId,
    revisionId: receipt.revisionId,
    blobId: receipt.blobId,
    blobDigest: receipt.blobDigest,
    mediaKind: receipt.mediaKind,
    sampledTimesMs: receipt.sampledFrames.map(f => f.timeMs),
    frameDigests: receipt.sampledFrames.map(f => f.frameDigest).filter(Boolean),
    visualSentToModel: receipt.visualSentToModel,
    transcriptExposed: receipt.transcriptExposed,
    dialogueStatus: receipt.dialogueStatus,
    referenceDigests: receipt.referenceDigests,
    scriptDigest: receipt.scriptDigest,
    inspectedAt: receipt.inspectedAt,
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

  // 3) 绑定到本作品的图片修订（作为补充参考图，优先最新修订，控制上限）。
  const workImageRows = stmt(db, `
    SELECT a.id AS artifact_id, a.head_revision_id
    FROM artifacts a
    WHERE a.owner_id = ? AND a.conversation_id = ? AND a.work_id = ? AND a.kind = 'image'
      AND a.head_revision_id IS NOT NULL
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
    v: 2,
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
    plan = await planShotSelectionFrames(file, facts, {
      ...(options.authorizedRanges?.length ? { authorizedRanges: options.authorizedRanges } : {}),
      ...(options.explicitTimesMs?.length ? { explicitTimesMs: options.explicitTimesMs } : {}),
      ...(options.suspectRangesMs?.length ? { suspectRangesMs: options.suspectRangesMs } : {}),
      ...(options.suspectTimesMs?.length ? { suspectTimesMs: options.suspectTimesMs } : {}),
      ...(options.preferredTimesMs?.length ? { preferredTimesMs: options.preferredTimesMs } : {}),
      ...(!options.forceRefresh && !options.authorizedRanges?.length && !options.explicitTimesMs?.length && options.reusableBoundaryScan
        ? { reusableBoundaryScan: options.reusableBoundaryScan, blobDigest }
        : {}),
      maxFrames: options.maxFrames,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  const times = plan.frames.map(f => f.timeMs);
  const rawFrames = await extractVideoFrames(file, times, options.signal, "poster");
  const compressedFrames: CachedKeyframePayload["frames"] = [];
  for (let i = 0; i < rawFrames.length; i++) {
    if (options.signal?.aborted) throw createAbortError(options.signal);
    const meta = plan.frames[i]!;
    const raw = rawFrames[i]!;
    const compact = await compressLowResJpeg(raw, "image/jpeg");
    compressedFrames.push({
      timeMs: meta.timeMs,
      role: meta.role,
      reason: meta.reason,
      frameDigest: sha256Hex(Buffer.from(compact.dataBase64, "base64")).slice(0, 16),
      width: compact.width,
      height: compact.height,
      bytes: compact.bytes,
      mimeType: compact.mimeType,
      dataBase64: compact.dataBase64,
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
  const matSource = stmt(db, "SELECT provider FROM material_blob_sources WHERE blob_id = ? LIMIT 1")
    .get(blob.id) as { provider: string | null } | undefined;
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
    transcriptExposed: Boolean(exposeTranscript && bounded && bounded.segments.length > 0),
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
  context: RequestContext,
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
    deduplicatedCount?: number;
    suspectCount?: number;
    durationMs: number | null;
    hasAudio?: boolean;
    activeContinuation?: ContinuationRow | null;
  },
): ShotEvidenceReceipt {
  const scope = { ownerId: context.actorId, conversationId: context.conversationId };
  const baseline = resolveWorkSelectionBaseline(db, blobs, scope, params.workId, {
    context,
    ...(params.activeContinuation ? { activeContinuation: params.activeContinuation } : {}),
  });
  const timesMs = params.sampledFrames.map(f => f.timeMs);
  const frameDigests = params.sampledFrames.map(f => f.frameDigest);
  const receiptId = mintReceiptId({
    ownerId: scope.ownerId,
    conversationId: scope.conversationId,
    workId: params.workId,
    blobDigest: params.blobDigest,
    revisionId: params.revisionId,
    frameDigests,
    timesMs,
    visualSentToModel: params.sampledFrames.length > 0,
    scriptDigest: baseline.script.scriptDigest,
    referenceDigests: baseline.referenceDigests,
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
    visualSentToModel: params.sampledFrames.length > 0,
    transcriptExposed: false,
    authorizedRangesMs: params.authorizedRangesMs,
    sampledFrames: params.sampledFrames,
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
  saveWorkReceipt(db, blobs, now, { ...scope, workId: params.workId }, receipt);
  return receipt;
}

const PICKER_QUOTED_SPAN_RE = /“[^“”\r\n]+”|‘[^‘’\r\n]+’|「[^「」\r\n]+」|『[^『』\r\n]+』|《[^《》\r\n]+》|"[^"\r\n]+"|`[^`\r\n]+`/gu;
const PICKER_ATTACHMENT_ZH_NOUN_RE =
  /(?:(?:(?:这|那)(?:些|几[条段个份支]|[一两三四五六七八九\d]+[条段个份支]))?(?:已|刚|刚才|刚刚|本条|这条|当前|消息里|上面|下面)?(?<![不别勿未没禁否])(?:选入|选用|选中|所选|附带|附上|挂上|挑进来|导进来|拉进来)的?(?:(?:这|那)?(?:些|[一两三四五六七八九几多\d]+[条段个份支]))?(?:素材|视频|片段|镜头|原片|空镜|口播|附件|文件)?|(?<!(?:主片|成片|原片|旧片|本片|当前|主目标|主视频)(?:里|中)?的?)(?:这|那)(?:些|几[条段个份支]|[两三四五六七八九2-9][条段个份支])(?:素材|视频|片段|镜头|原片|空镜|口播|附件))/gu;
const PICKER_ATTACHMENT_EN_NOUN_RE =
  /\b(?:(?:the\s+)?(?:selected|picked|attached|chosen)\s+(?:clips?|videos?|assets?|footage|files?|media)|these\s+(?:clips?|videos?|assets?|footage))\b/giu;
const PICKER_PLURAL_ANAPHORA_RE = /(?:它们|两者|每条|各个|各自|\bthem\b)/giu;
const NON_PICKER_TARGET_NOUN_RE =
  /(?:主片|主视频|主目标|成片|当前(?:视频|成片|片段|原片)|旧片|原片|原有(?:素材|视频|片段|镜头|原片)|全部(?:素材|视频|片段|镜头|原片|候选)|所有(?:素材|视频|片段|镜头|原片|候选)|各(?:段|镜|候选)|其他(?:素材|视频|片段|镜头|原片)|其它(?:素材|视频|片段|镜头|原片)|别的(?:素材|视频|片段|镜头|原片)|全片|整片|\b(?:main\s+(?:video|clip|cut)|current\s+(?:video|cut)|all\s+(?:clips?|candidates?|shots?|footage)|other\s+(?:clips?|assets?|shots?))\b)/iu;
const PICKER_ONLY_VIEW_SAME_CLAUSE_RE =
  /(?<![不别勿未没禁否])(?:只|仅)(?:需|需要|要)?看(?=[^。！？!?\n，,；;]{0,18}备选素材[^。！？!?\n，,；;]{0,14}(?:画面|缩略图|帧|角色|人物|造型|服装|衣着|口型|嘴型|表情|视频|镜头|片段|像不像|更像|哪条|哪个|是否一致))/gu;
const PICKER_TIME_TOKEN_STRIP_RE =
  /(?:(?:第\s*)?\d+(?:\.\d+)?\s*(?:毫秒|秒钟?|分钟?|ms(?![A-Za-z0-9_])|s(?![A-Za-z0-9_]))?\s*(?:[-~～—–到至]\s*(?:第\s*)?\d+(?:\.\d+)?\s*(?:毫秒|秒钟?|分钟?|ms(?![A-Za-z0-9_])|s(?![A-Za-z0-9_])))|(?:第\s*)?\d+(?:\.\d+)?\s*(?:毫秒|秒钟?|分钟?|ms(?![A-Za-z0-9_])|s(?![A-Za-z0-9_]))|\d{1,2}\s*[:：]\s*[0-5]\d(?:\s*[:：]\s*[0-5]\d)?(?:\.\d+)?(?:\s*[-~～—–到至]\s*\d{1,2}\s*[:：]\s*[0-5]\d(?:\s*[:：]\s*[0-5]\d)?(?:\.\d+)?)?)/giu;

interface PickerAttachmentScope {
  active: boolean;
  restricted: boolean;
  visualAllowed: boolean;
  transcriptAllowed: boolean;
  hasNonPickerVisualGrant: boolean;
  hasGenericUntargetedVisualGrant: boolean;
  hasNonPickerTranscriptGrant: boolean;
  visualTimesMs: number[];
  visualRangesMs: TimeRangeMs[];
  hasOwnVisualTime: boolean;
  hasUntimedVisualClause: boolean;
  transcriptRangesMs: TimeRangeMs[];
  transcriptPointOnly: boolean;
  hasOwnTranscriptTime: boolean;
  hasUntimedTranscriptClause: boolean;
  nonPickerVisualTimesMs: number[];
  nonPickerVisualRangesMs: TimeRangeMs[];
  nonPickerTranscriptRangesMs: TimeRangeMs[];
}

function splitPreservingQuotes(text: string, sepRe: RegExp): string[] {
  const normalized = text.normalize("NFKC");
  const quotes: string[] = [];
  const masked = normalized.replace(PICKER_QUOTED_SPAN_RE, m => {
    const idx = quotes.push(m) - 1;
    return `\uE000Q${idx}\uE001`;
  });
  return masked
    .split(sepRe)
    .map(part => part.replace(/\uE000Q(\d+)\uE001/g, (_, n) => quotes[Number(n)] ?? "").trim())
    .filter(Boolean);
}

function transformOutsideQuotes(text: string, fn: (segment: string) => string): string {
  const normalized = text.normalize("NFKC");
  let out = "";
  let lastIndex = 0;
  for (const match of normalized.matchAll(PICKER_QUOTED_SPAN_RE)) {
    const start = match.index ?? 0;
    out += fn(normalized.slice(lastIndex, start));
    out += match[0];
    lastIndex = start + match[0].length;
  }
  out += fn(normalized.slice(lastIndex));
  return out;
}

function normalizePickerAttachmentNounsOutsideQuotes(text: string, allowPluralAnaphora = false): string {
  return transformOutsideQuotes(text, seg => {
    let out = seg
      .replace(PICKER_ATTACHMENT_ZH_NOUN_RE, " 备选素材 ")
      .replace(PICKER_ATTACHMENT_EN_NOUN_RE, " library clips ");
    if (allowPluralAnaphora) out = out.replace(PICKER_PLURAL_ANAPHORA_RE, " 备选素材 ");
    return out;
  });
}

function clauseTargetsForPicker(clause: string, allowPluralAnaphora: boolean): {
  mentionsPicker: boolean;
  mentionsMainOrOther: boolean;
} {
  let mentionsPicker = false;
  const withoutPicker = transformOutsideQuotes(clause, seg => {
    PICKER_ATTACHMENT_ZH_NOUN_RE.lastIndex = 0;
    PICKER_ATTACHMENT_EN_NOUN_RE.lastIndex = 0;
    PICKER_PLURAL_ANAPHORA_RE.lastIndex = 0;
    if (
      PICKER_ATTACHMENT_ZH_NOUN_RE.test(seg)
      || PICKER_ATTACHMENT_EN_NOUN_RE.test(seg)
      || (allowPluralAnaphora && PICKER_PLURAL_ANAPHORA_RE.test(seg))
    ) {
      mentionsPicker = true;
    }
    let stripped = seg
      .replace(PICKER_ATTACHMENT_ZH_NOUN_RE, " ")
      .replace(PICKER_ATTACHMENT_EN_NOUN_RE, " ");
    if (allowPluralAnaphora) stripped = stripped.replace(PICKER_PLURAL_ANAPHORA_RE, " ");
    return stripped;
  });
  const withoutQuotes = withoutPicker.replace(PICKER_QUOTED_SPAN_RE, " ");
  return {
    mentionsPicker,
    mentionsMainOrOther: NON_PICKER_TARGET_NOUN_RE.test(withoutQuotes),
  };
}

function mergeRangesUnique(target: TimeRangeMs[], incoming: readonly TimeRangeMs[]): void {
  for (const r of incoming) {
    if (!target.some(t => t.startMs === r.startMs && t.endMs === r.endMs)) target.push(r);
  }
}

function mergeTimesUnique(target: number[], incoming: readonly number[]): void {
  for (const t of incoming) {
    if (!target.includes(t)) target.push(t);
  }
}

/**
 * 仅在当前受理消息确有 UI librarySelections 附带修订时启用：
 * 按分句划清“本消息选入附件”与“主片/其他原片”的授权归属与各自时段，直接复用现有 assessMediaReadIntent /
 * isTranscriptInspectionAuthorized / assessCandidateReviewIntent 护栏：
 * - 仅面向选入附件的授权绝不横向放开同作品其他非 library_import 原片；
 * - 选入附件分句自带的时间点/区间无论 boundTargetArtifactId 是否存在均强制生效，仅主片分句时码不误套到独立无时码附件分句；
 * - 无时间表达式的附件同句“只看”按精确附件窄放行，含任何时间表达式的“只看”绝不提升（杜绝字距分裂），且不误伤“只查看选入素材第1-2秒”。
 */
function analyzePickerAttachmentScope(
  sourceMessageText: string,
  allTurnText: string,
): PickerAttachmentScope {
  const result: PickerAttachmentScope = {
    active: true,
    restricted: false,
    visualAllowed: false,
    transcriptAllowed: false,
    hasNonPickerVisualGrant: false,
    hasGenericUntargetedVisualGrant: false,
    hasNonPickerTranscriptGrant: false,
    visualTimesMs: [],
    visualRangesMs: [],
    hasOwnVisualTime: false,
    hasUntimedVisualClause: false,
    transcriptRangesMs: [],
    transcriptPointOnly: false,
    hasOwnTranscriptTime: false,
    hasUntimedTranscriptClause: false,
    nonPickerVisualTimesMs: [],
    nonPickerVisualRangesMs: [],
    nonPickerTranscriptRangesMs: [],
  };

  // 1) 回合级全文本约束检查（含 steer）：非附件分句完整复用 assessCandidateReviewIntent；附件分句剥离自身时码后检查显式禁看/禁外发，
  //    避免“只查看选入素材第1-2秒”误撞防“只看主片时段”的 CANDIDATE_HARD_RESTRICTED_RE。
  const checkRestrictionsAndNonPickerGrants = (text: string, collectGrants: boolean) => {
    let seenPickerEarlierSentence = false;
    for (const sentence of splitPreservingQuotes(text, /[。！？!?\n；;]+/u)) {
      const sentVideoGate = assessMediaReadIntent(sentence, "video");
      const sentSubAuth = isTranscriptInspectionAuthorized(sentence);
      const sentSubGate = assessMediaReadIntent(sentence, "subtitles");
      const sentCandIntent = assessCandidateReviewIntent(sentence);
      const sentAllowsVisual = !sentVideoGate.restricted && !sentVideoGate.ambiguousTime
        && (sentVideoGate.requested || sentCandIntent.visualAllowed);
      const sentAllowsTranscript = !sentSubGate.restricted && sentSubAuth.allowed;
      let seenPickerInSentence = seenPickerEarlierSentence;
      for (const clause of splitPreservingQuotes(sentence, /[，,]+/u)) {
        const { mentionsPicker, mentionsMainOrOther } = clauseTargetsForPicker(clause, seenPickerInSentence);
        if (mentionsPicker) {
          seenPickerInSentence = true;
          seenPickerEarlierSentence = true;
        }
        if (!mentionsPicker) {
          if (assessCandidateReviewIntent(clause).restricted) {
            result.restricted = true;
          }
        } else {
          const normalizedClause = normalizePickerAttachmentNounsOutsideQuotes(clause, true);
          const restrictionProbe = !mentionsMainOrOther
            ? transformOutsideQuotes(normalizedClause, seg => seg.replace(PICKER_TIME_TOKEN_STRIP_RE, " "))
            : normalizedClause;
          if (assessCandidateReviewIntent(restrictionProbe).restricted) {
            result.restricted = true;
          }
        }

        if (!collectGrants) continue;
        if (!mentionsPicker || mentionsMainOrOther) {
          const clauseVideo = assessMediaReadIntent(clause, "video");
          const clauseCand = assessCandidateReviewIntent(clause);
          const clauseSub = assessMediaReadIntent(clause, "subtitles");
          const clauseTrans = isTranscriptInspectionAuthorized(clause);
          const clauseHasUnambiguousTime = !clauseVideo.ambiguousTime
            && (clauseVideo.allowedTimesMs.length > 0 || clauseVideo.allowedRangesMs.length > 0);
          // 全句已授权视觉、主片分句明确且时段无歧义时，兼容组合句口语“看主片第 2-4 秒画面”（复用现有 assessMediaReadIntent，不放宽否定/转述/其他原片）。
          const mainTimedVisualClause = !mentionsPicker
            && mentionsMainOrOther
            && clauseHasUnambiguousTime
            && assessMediaReadIntent(
              transformOutsideQuotes(clause, seg => seg.replace(/(?<![不别勿未没禁否])看(?=主片|当前成片|成片)/u, "查看")),
              "video",
            ).requested;
          if (
            sentAllowsVisual
            && !clauseVideo.restricted
            && !clauseVideo.ambiguousTime
            && (clauseVideo.requested || clauseCand.visualAllowed || mainTimedVisualClause)
          ) {
            result.hasNonPickerVisualGrant = true;
            if (!mentionsPicker && !mentionsMainOrOther && !clauseHasUnambiguousTime) {
              result.hasGenericUntargetedVisualGrant = true;
            }
            mergeTimesUnique(result.nonPickerVisualTimesMs, clauseVideo.allowedTimesMs);
            mergeRangesUnique(result.nonPickerVisualRangesMs, clauseVideo.allowedRangesMs);
          }
          if (sentAllowsTranscript && !clauseSub.restricted && clauseTrans.allowed) {
            result.hasNonPickerTranscriptGrant = true;
            mergeRangesUnique(result.nonPickerTranscriptRangesMs, clauseSub.allowedRangesMs);
          }
        }
      }
    }
  };

  checkRestrictionsAndNonPickerGrants(allTurnText, true);
  if (sourceMessageText !== allTurnText) {
    checkRestrictionsAndNonPickerGrants(sourceMessageText, false);
  }
  if (result.restricted) {
    return result;
  }

  // 2) 仅从精确附带 librarySelections 的受理消息 sourceMessageText 解析选入附件自身授权与时段。
  let seenPickerEarlier = false;
  for (const sentence of splitPreservingQuotes(sourceMessageText, /[。！？!?\n；;]+/u)) {
    const sentNormalized = normalizePickerAttachmentNounsOutsideQuotes(sentence, seenPickerEarlier);
    const sentNormalizedNoTime = transformOutsideQuotes(sentNormalized, seg => seg.replace(PICKER_TIME_TOKEN_STRIP_RE, " "));
    const sentVideoGate = assessMediaReadIntent(sentence, "video");
    const sentSubGate = assessMediaReadIntent(sentence, "subtitles");
    const sentSubAuth = isTranscriptInspectionAuthorized(sentence);
    const sentCandBase = assessCandidateReviewIntent(sentNormalizedNoTime);
    // 整句含转述时，assessCandidateReviewIntent / assessMediaReadIntent 会自动剥离转述句；逐分句结果不得越过整句转述护栏。
    const sentOnlyViewProbe = assessCandidateReviewIntent(
      transformOutsideQuotes(sentNormalizedNoTime, seg => seg.replace(PICKER_ONLY_VIEW_SAME_CLAUSE_RE, "只查看")),
    );
    const sentPickerVisualPossible = !sentVideoGate.restricted && !sentVideoGate.ambiguousTime
      && (sentVideoGate.requested || sentCandBase.visualAllowed || sentOnlyViewProbe.visualAllowed);
    const sentPickerTranscriptPossible = !sentSubGate.restricted && sentSubAuth.allowed && sentCandBase.transcriptAllowed;

    let seenPickerInSentence = seenPickerEarlier;
    for (const clause of splitPreservingQuotes(sentence, /[，,]+/u)) {
      const { mentionsPicker, mentionsMainOrOther } = clauseTargetsForPicker(clause, seenPickerInSentence);
      if (mentionsPicker) {
        seenPickerInSentence = true;
        seenPickerEarlier = true;
      }
      if (!mentionsPicker) continue;

      const clauseVideoGate = assessMediaReadIntent(clause, "video");
      const clauseSubGate = assessMediaReadIntent(clause, "subtitles");
      const clauseNormalized = normalizePickerAttachmentNounsOutsideQuotes(clause, true);
      const clauseHasVideoTime = clauseVideoGate.allowedTimesMs.length > 0
        || clauseVideoGate.allowedRangesMs.length > 0
        || clauseVideoGate.ambiguousTime;
      const clauseNormalizedForCheck = !mentionsMainOrOther
        ? transformOutsideQuotes(clauseNormalized, seg => seg.replace(PICKER_TIME_TOKEN_STRIP_RE, " "))
        : clauseNormalized;
      const clauseCandBase = assessCandidateReviewIntent(clauseNormalizedForCheck);
      // 仅当分句不含任何时间表达式时才允许将附件同句“只看”映射为“只查看”，杜绝与字距窗口耦合导致的同义句分裂。
      const clauseCandOnlyView = !clauseHasVideoTime
        ? assessCandidateReviewIntent(
            transformOutsideQuotes(clauseNormalizedForCheck, seg => seg.replace(PICKER_ONLY_VIEW_SAME_CLAUSE_RE, "只查看")),
          )
        : clauseCandBase;

      if (sentPickerVisualPossible && !clauseVideoGate.restricted && !clauseVideoGate.ambiguousTime) {
        const clauseGrantsVisual = clauseCandBase.visualAllowed
          || (!clauseHasVideoTime && clauseCandOnlyView.visualAllowed)
          || (!mentionsMainOrOther && clauseVideoGate.requested);
        if (clauseGrantsVisual) {
          result.visualAllowed = true;
          if (clauseHasVideoTime) {
            result.hasOwnVisualTime = true;
            mergeTimesUnique(result.visualTimesMs, clauseVideoGate.allowedTimesMs);
            mergeRangesUnique(result.visualRangesMs, clauseVideoGate.allowedRangesMs);
          } else {
            result.hasUntimedVisualClause = true;
          }
        }
      }

      if (sentPickerTranscriptPossible && !clauseSubGate.restricted) {
        const clauseGrantsTranscript = clauseCandBase.transcriptAllowed
          || (!mentionsMainOrOther && isTranscriptInspectionAuthorized(clause).allowed);
        if (clauseGrantsTranscript) {
          const clausePointOnly = clauseSubGate.allowedTimesMs.length > 0 && clauseSubGate.allowedRangesMs.length === 0;
          const clauseHasSubRange = clauseSubGate.allowedRangesMs.length > 0
            && !/(?:全片|整片|整条|整段|全程|完整|全部|各段|所有镜头|所有片段|各候选)/u.test(clause);
          if (clausePointOnly) {
            result.hasOwnTranscriptTime = true;
            result.transcriptPointOnly = true;
          } else {
            result.transcriptAllowed = true;
            if (clauseHasSubRange) {
              result.hasOwnTranscriptTime = true;
              mergeRangesUnique(result.transcriptRangesMs, clauseSubGate.allowedRangesMs);
            } else {
              result.hasUntimedTranscriptClause = true;
            }
          }
        }
      }
    }
  }

  return result;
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

const UPLOAD_EXPLICIT_NOUN_RE =
  /(?:(?<![不别勿未没禁否])上传(?!到)|\b(?:just\s+|newly\s+)?uploaded\b)/iu;
const UPLOAD_ANAPHORA_RE =
  /(?:(?:这|那)(?:[两三四几2-9][条段个份支]|些)|它们|两者|每段|每条|各自|\bthese\s+(?:two|three|four|\d+|clips?|videos?|files?|assets?|media)\b|\bthem\b)/iu;
const NON_UPLOAD_OTHER_TARGET_RE =
  /(?:主片|主视频|主目标|成片|当前(?:视频|成片)|旧片|原有(?:素材|视频|片段|镜头|原片)|全部(?:素材|视频|片段|镜头|原片|候选)|所有(?:素材|视频|片段|镜头|原片|候选)|其他(?:素材|视频|片段|镜头|原片)|其它(?:素材|视频|片段|镜头|原片)|别的(?:素材|视频|片段|镜头|原片)|作品库|备选|候选|第三[段条镜]|第3[段条镜]|\b(?:main\s+(?:video|clip|cut)|all\s+(?:clips?|candidates?|shots?|footage)|other\s+(?:clips?|assets?|shots?)|library\s+(?:clips?|assets?|videos?)|candidates?|alternatives?)\b)/iu;
const NEGATED_NON_UPLOAD_SPAN_RE =
  /(?:(?:不(?:用|要|加|含|看|读|取|选|需要|再(?:用|看|读))|别(?:用|看|读|加)|无(?:需|须)|勿(?:用|看)|排除|禁(?:用|止))[^，,。！？!?\n；;]{0,14}|\b(?:do\s+not|don'?t|never|without|no|exclude|skip)\s+(?:use|using|include|including|inspect|view|watch|read|other|library|candidate)[^,.!?\n;]{0,20})/giu;
const UPLOAD_SUBSET_TARGET_RE =
  /(?:第[一二三四五六七八九十\d]+[段条个份支镜]|(?:首|尾|前|后|上一|下一|最后一?)[一1]?[段条个份支镜]|其中(?:[一二三四\d]+)?[段条个份支镜]?|某(?:[一1])?[段条个份支镜]|单(?:独|一)[段条个份支镜]?|(?:这|那)[一1]?[段条个份支镜](?![两三四几2-9])|仅[一1][段条个份支镜]|只(?:看|读|查|审|核|发|给|准|允许|让)[^，,。！？!?\n；;]{0,16}(?:(?:这|那)?[一1][段条个份支镜])|\b[\w.-]+\.(?:mp4|mov|webm|mkv|avi|m4v)\b|\b(?:(?:the\s+)?(?:first|second|third|fourth|last|1st|2nd|3rd|4th)\s+(?:uploaded\s+)?(?:clip|video|file|asset|shot|one)|one\s+of\s+(?:the|these|those)\s+(?:uploaded\s+)?(?:clips?|videos?|files?|assets?)|only\s+(?:one|the\s+(?:first|second|third|last|1st|2nd|3rd)))\b)/iu;

function analyzeUploadVisualIntent(
  text: string,
  hasRawUploadEntries: boolean,
): {
  hasUploadVisualGrant: boolean;
  hasNonUploadVisualGrant: boolean;
  hasExplicitNonUploadTarget: boolean;
  subsetRestricted: boolean;
} {
  let seenUploadMention = false;
  let hasUploadVisualGrant = false;
  let hasNonUploadVisualGrant = false;
  let hasExplicitNonUploadTarget = false;
  let subsetRestricted = false;
  for (const sentence of splitPreservingQuotes(text, /[。！？!?\n；;]+/u)) {
    const strippedSentence = sentence.replace(PICKER_QUOTED_SPAN_RE, " ");
    if (UPLOAD_EXPLICIT_NOUN_RE.test(strippedSentence)) seenUploadMention = true;

    const sentVideo = assessMediaReadIntent(sentence, "video");
    if (sentVideo.restricted || sentVideo.ambiguousTime || !sentVideo.requested) continue;

    // 仅在真正表达视觉授权的分句上判定目标与子集归属，防止“不用其他素材”“第一段放前面”等剪辑约束误解绑或误判。
    const rawClauses = splitPreservingQuotes(sentence, /[，,]+/u);
    const matchedClauses = rawClauses.filter(clause => {
      const g = assessMediaReadIntent(clause, "video");
      return !g.restricted && !g.ambiguousTime && g.requested;
    });
    const grantClauses = matchedClauses.length > 0 ? matchedClauses : [sentence];
    const positiveSentence = strippedSentence.replace(NEGATED_NON_UPLOAD_SPAN_RE, " ");
    for (const clause of grantClauses) {
      const strippedClause = clause.replace(PICKER_QUOTED_SPAN_RE, " ");
      const positiveClause = strippedClause.replace(NEGATED_NON_UPLOAD_SPAN_RE, " ");
      const mentionsUpload = UPLOAD_EXPLICIT_NOUN_RE.test(positiveClause);
      const mentionsAnaphora = (seenUploadMention || hasRawUploadEntries) && UPLOAD_ANAPHORA_RE.test(positiveClause);
      const mentionsOtherTarget = NON_UPLOAD_OTHER_TARGET_RE.test(positiveClause);
      if (mentionsOtherTarget) hasExplicitNonUploadTarget = true;
      // 前文已明确指明上传且当前视觉授权分句未指向非上传目标时，即使无 uploads_json 且省略代词，也归属上传视觉授权，确保缺记录时 fail-closed。
      if ((mentionsUpload || mentionsAnaphora || seenUploadMention) && !mentionsOtherTarget) {
        hasUploadVisualGrant = true;
        if (
          UPLOAD_SUBSET_TARGET_RE.test(positiveClause)
          || (!UPLOAD_ANAPHORA_RE.test(positiveClause) && UPLOAD_SUBSET_TARGET_RE.test(positiveSentence))
        ) {
          subsetRestricted = true;
        }
      } else {
        hasNonUploadVisualGrant = true;
      }
    }
  }
  return { hasUploadVisualGrant, hasNonUploadVisualGrant, hasExplicitNonUploadTarget, subsetRestricted };
}

/**
 * 仅在非续剪回合识别“仅授权看本轮上传片段关键帧”的局部范围：
 * - 严格按 uploads_json 经库内核验通过的精确 revisionId 放行，绝不允许同 artifactId 的其它修订搭车；
 * - 凡仅看上传但来源记录缺失、损坏或核验不完整，一律 fail-closed 拦截，绝不 return empty 回退为全开；
 * - 绝不横向放开同作品无关第三段，也不放宽跨库 library_import 备选保护；
 * - 供 inspect_shot_candidates 与 BusinessTools.readArtifact 共享，确保两入口授权口径严格同源。
 */
export function resolveAttachedUploadScope(
  db: AgentDatabase,
  context: RequestContext,
  workId: string | null,
  userText: string,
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
  const failClosed = (
    rawUploadCount = 0,
    rawVideoUploadCount = 0,
    subsetRestricted = false,
    hasExplicitNonUploadTarget = false,
  ): UploadAttachmentScope => ({
    active: true,
    restrictVisualToUploads: true,
    subsetRestricted,
    hasExplicitNonUploadTarget,
    revisionIds: new Set<string>(),
    videoRevisionIds: new Set<string>(),
    rawUploadCount,
    rawVideoUploadCount,
    verificationIncomplete: true,
  });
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
  const hasRawUploadEntries = rawUploadCount > 0;
  const sourceText = validUserMsg ? msg!.text : userText;
  const sourceIntent = analyzeUploadVisualIntent(sourceText, hasRawUploadEntries);
  const turnIntent = userText !== sourceText
    ? analyzeUploadVisualIntent(userText, hasRawUploadEntries)
    : sourceIntent;
  const uploadOnlyVisualIntent =
    (sourceIntent.hasUploadVisualGrant || turnIntent.hasUploadVisualGrant)
    && !sourceIntent.hasNonUploadVisualGrant
    && !turnIntent.hasNonUploadVisualGrant;
  const subsetRestricted = sourceIntent.subsetRestricted || turnIntent.subsetRestricted;
  const hasExplicitNonUploadTarget = sourceIntent.hasExplicitNonUploadTarget || turnIntent.hasExplicitNonUploadTarget;

  if (!validUserMsg || !hasRawUploadEntries) {
    return uploadOnlyVisualIntent
      ? failClosed(rawUploadCount, 0, subsetRestricted, hasExplicitNonUploadTarget)
      : { ...empty, hasExplicitNonUploadTarget };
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

  if (verificationIncomplete || revisionIds.size === 0) {
    return uploadOnlyVisualIntent
      ? failClosed(rawUploadCount, rawVideoUploadCount, subsetRestricted, hasExplicitNonUploadTarget)
      : {
          active: false,
          restrictVisualToUploads: false,
          subsetRestricted,
          hasExplicitNonUploadTarget,
          revisionIds: new Set<string>(),
          videoRevisionIds: new Set<string>(),
          rawUploadCount,
          rawVideoUploadCount,
          verificationIncomplete: true,
        };
  }

  return {
    active: true,
    restrictVisualToUploads: uploadOnlyVisualIntent,
    subsetRestricted,
    hasExplicitNonUploadTarget,
    revisionIds,
    videoRevisionIds,
    rawUploadCount,
    rawVideoUploadCount,
    verificationIncomplete: false,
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
export async function inspectShotCandidates(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  now: string,
  context: RequestContext,
  input: InspectShotCandidatesInput,
  options: {
    userText: string;
    cutConstraints?: ExplicitCutConstraints;
    activeContinuation?: ContinuationRow | null;
    boundTargetArtifactId?: string | null;
    candidateAuth?: CandidateAuthResolver;
    attachedPickerRevisionIds?: ReadonlySet<string>;
    attachedPickerMessageText?: string;
    flowAuthorizedIds?: ReadonlySet<string>;
    transcribe?: typeof transcribeSource;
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

  if (HARD_FORBID_LOCAL_CHECK_RE.test(options.userText)) {
    throw new AgentToolError("AUTHORIZATION_REQUIRED", "本轮用户明确禁止检查或读取该媒体，已中止选镜核验。");
  }

  const videoGate = assessMediaReadIntent(options.userText, "video");
  const subtitleGate = assessMediaReadIntent(options.userText, "subtitles");
  const transcriptAuth = isTranscriptInspectionAuthorized(options.userText);
  const candidateIntent = assessCandidateReviewIntent(options.userText);
  const uploadScope: UploadAttachmentScope = !options.activeContinuation
    ? resolveAttachedUploadScope(db, context, input.workId, options.userText)
    : {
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
  const pickerScope: PickerAttachmentScope = !options.activeContinuation && options.attachedPickerRevisionIds?.size
    ? analyzePickerAttachmentScope(
        options.attachedPickerMessageText ?? options.userText,
        options.userText,
      )
    : {
        active: false,
        restricted: false,
        visualAllowed: false,
        transcriptAllowed: false,
        hasNonPickerVisualGrant: true,
        hasGenericUntargetedVisualGrant: false,
        hasNonPickerTranscriptGrant: true,
        visualTimesMs: [],
        visualRangesMs: [],
        hasOwnVisualTime: false,
        hasUntimedVisualClause: false,
        transcriptRangesMs: [],
        transcriptPointOnly: false,
        hasOwnTranscriptTime: false,
        hasUntimedTranscriptClause: false,
        nonPickerVisualTimesMs: [],
        nonPickerVisualRangesMs: [],
        nonPickerTranscriptRangesMs: [],
      };
  const cutConstraints = options.cutConstraints ?? aggregateExplicitCutConstraints(options.userText ? [options.userText] : []);
  const explicitCutPointsLocked = cutConstraints.hasExplicitCutPoints;
  const versionEvidence = loadConversationVersionEvidenceIfNeeded(
    db,
    { ownerId: scope.ownerId, conversationId: scope.conversationId, workId: input.workId },
    options.userText,
  );
  const mentionedVersions = extractExplicitVersionNumbers(options.userText, versionEvidence);

  const hasPointConstraint = videoGate.allowedTimesMs.length > 0;
  const hasRangeConstraint = videoGate.allowedRangesMs.length > 0;
  const hasTimeConstraint = hasPointConstraint || hasRangeConstraint;
  const hasSubtitlePointOnlyConstraint = subtitleGate.allowedTimesMs.length > 0 && subtitleGate.allowedRangesMs.length === 0;
  const hasSubtitleRangeConstraint = subtitleGate.allowedRangesMs.length > 0
    && !/(?:全片|整片|整条|整段|全程|完整|全部|各段|所有镜头|所有片段|各候选)/u.test(options.userText);

  // 自动续剪回合与 read_artifact 严格同源（resolveContinuationVisualAuth），避免工具收窄或授权口径不一致导致死锁或越权放宽。
  const visualAuthorized = options.activeContinuation
    ? resolveContinuationVisualAuth(db, context, options.activeContinuation).visualAuthorized
    : !videoGate.restricted && !videoGate.ambiguousTime && (videoGate.requested || candidateIntent.visualAllowed);
  // 仅当本条消息精确附带 UI librarySelections 且分句明确授权看附件画面时，仅对本次精确附件放行视觉，绝不泛化到其余候选。
  const pickerVisualOnlyAuthorized = pickerScope.active
    && !videoGate.restricted
    && !videoGate.ambiguousTime
    && !pickerScope.restricted
    && pickerScope.visualAllowed;
  const transcriptAuthorized = !subtitleGate.restricted && !hasSubtitlePointOnlyConstraint && transcriptAuth.allowed;
  const wantVisual = (input.includeVisualFrames ?? true) && visualAuthorized;
  const wantPickerVisual = (input.includeVisualFrames ?? true)
    && !videoGate.restricted
    && !videoGate.ambiguousTime
    && !pickerScope.restricted
    && (pickerScope.visualAllowed
      || (!options.boundTargetArtifactId && !hasTimeConstraint && visualAuthorized && !candidateIntent.restricted && pickerScope.hasGenericUntargetedVisualGrant));
  const wantDialogue = (input.includeDialogue ?? true) && transcriptAuthorized;

  const unverifiableGaps = new Set<string>();
  if (!visualAuthorized && !pickerVisualOnlyAuthorized) {
    unverifiableGaps.add(
      videoGate.restricted
        ? "visual_outbound_restricted（本轮禁止外发或仅限本地，未向模型发送关键帧与参考图，无法目视核验错人/错衣）"
        : videoGate.ambiguousTime
          ? "visual_ambiguous_time（本轮画面时间表述存在歧义，未抽取关键帧）"
          : "visual_not_authorized（本轮未明确授权查看视频关键帧，无法目视确认人物/服装/画面连续性）",
    );
  }
  if (!transcriptAuthorized) {
    unverifiableGaps.add("transcript_not_authorized（本轮未授权核对口播转写/对白，未暴露语音文本）");
  }

  const baseline = resolveWorkSelectionBaseline(db, blobs, scope, input.workId, {
    ...(input.scriptText ? { explicitScriptText: input.scriptText } : {}),
    ...(input.referenceInputs?.length ? { explicitReferences: input.referenceInputs } : {}),
    userText: options.userText,
    context,
    ...(options.activeContinuation ? { activeContinuation: options.activeContinuation } : {}),
  });
  if (baseline.references.length === 0) {
    unverifiableGaps.add("no_reference_image（本作品未登记参考图，无法按参考图核对固定人物外观/衣着）");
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

  // 校验主片显式版本号约束（若用户明确限定 vN，主目标版本不符必须拒认）。
  if (mentionedVersions.length > 0) {
    for (const cand of resolvedCandidates) {
      if (cand.isMainTarget && cand.revisionNumber !== null && !mentionedVersions.includes(cand.revisionNumber)) {
        throw new AgentToolError(
          "INVALID_INPUT",
          `本轮用户明确指向版本 v${mentionedVersions.join("/v")}，当前核验主目标为 v${cand.revisionNumber}，请先核对准确版本。`,
        );
      }
    }
  }

  const maxFrames = Math.max(1, Math.min(8, input.maxFramesPerCandidate ?? 4));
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

  // 1) 参考图低清缩略图（仅在获视觉授权且允许外发该参考图时附加；library_import 严禁自动扩权）。
  const refReports: ShotSelectionInspectionResult["references"] = [];
  for (const ref of baseline.references.slice(0, MAX_REFERENCES_PER_INSPECT)) {
    const refFile = blobs.filePath(ref.blobDigest);
    const refCandidateAuth = ref.artifactId && ref.revisionId && options.candidateAuth
      ? options.candidateAuth(ref.artifactId, ref.revisionId)
      : { isApprovedCandidate: false, visualAllowed: false, transcriptAllowed: false };
    const refAttachedViaPicker = Boolean(
      ref.revisionId
      && options.attachedPickerRevisionIds?.has(ref.revisionId)
      && !pickerScope.restricted,
    );
    const refAttachedViaUpload = Boolean(
      uploadScope.active
      && !uploadScope.verificationIncomplete
      && ref.revisionId
      && uploadScope.revisionIds.has(ref.revisionId),
    );
    const allowRefVisual = !ref.isLibraryImport
      ? (wantVisual
        && (!hasTimeConstraint || videoGate.requested || refAttachedViaPicker)
        && (!uploadScope.restrictVisualToUploads || refAttachedViaUpload))
      : ((wantPickerVisual && refAttachedViaPicker)
        || (wantVisual && refCandidateAuth.isApprovedCandidate && refCandidateAuth.visualAllowed));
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
        authScope: `inspect:ref:${executionDomainTag}:${ref.isLibraryImport ? "lib" : "work"}:${refAttachedViaPicker ? "picker" : "std"}`,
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
        const compact = await compressLowResJpeg(rawImg, mimeType);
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
      authorizedRangesMs: null,
      sampledFrames: [{ timeMs: 0, role: "reference", reason: "授权参考图", frameDigest, width, height, bytes }],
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
    });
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

  // 2) 逐候选实测本地信号、对白/旧稿、去重低清关键帧（疑点加密）与取帧收据。
  const candidateReports: InspectedCandidateReport[] = [];
  const edgeVisualsByKey = new Map<string, { edge?: EdgeVisualSummary; width: number | null; height: number | null }>();
  const keyById = new Map<string, string>();

  // 若本轮存在单点或区间限制（如“只看第10秒”），仅对全集唯一主目标放行受限时刻/区间；多候选分批尾页（仅剩1条）绝不误判为无歧义单目标。
  const unambiguousSingleTarget = totalCandidates === 1 && resolvedCandidates.length === 1;
  const hasExplicitMainTarget = resolvedCandidates.some(c => c.isMainTarget);

  for (let idx = 0; idx < resolvedCandidates.length; idx++) {
    if (options.signal?.aborted) throw createAbortError(options.signal);
    const cand = resolvedCandidates[idx]!;
    const candidateKey = `C${candidateOffset + idx + 1}`;
    if (cand.revisionId) keyById.set(cand.revisionId, candidateKey);
    keyById.set(cand.blob.id, candidateKey);
    const file = blobs.filePath(cand.blob.digest);
    const candAuth = cand.artifactId && cand.revisionId && options.candidateAuth
      ? options.candidateAuth(cand.artifactId, cand.revisionId)
      : { isApprovedCandidate: false, visualAllowed: false, transcriptAllowed: false };
    const attachedViaPicker = Boolean(cand.revisionId && options.attachedPickerRevisionIds?.has(cand.revisionId));
    const attachedViaUpload = Boolean(
      !cand.isLibraryImport
      && uploadScope.active
      && !uploadScope.verificationIncomplete
      && cand.revisionId
      && uploadScope.revisionIds.has(cand.revisionId),
    );
    const isApprovedVisualCandidate = candAuth.isApprovedCandidate && candAuth.visualAllowed;
    const isApprovedTranscriptCandidate = candAuth.isApprovedCandidate && candAuth.transcriptAllowed;

    // 整条消息若附带多个上传资产且未显式绑定主目标，即使本次工具调用仅挑出 1 条候选子集，也不得自动认作唯一时间目标。
    const hasMultiUploadAmbiguity = !options.boundTargetArtifactId
      && !hasExplicitMainTarget
      && (uploadScope.restrictVisualToUploads
        ? (uploadScope.revisionIds.size > 1 || uploadScope.rawUploadCount > 1)
        : (!uploadScope.hasExplicitNonUploadTarget
          && (uploadScope.videoRevisionIds.size > 1 || uploadScope.rawVideoUploadCount > 1)));
    const hasUnverifiedUploadAmbiguity = uploadScope.restrictVisualToUploads && uploadScope.verificationIncomplete;

    // 单目标时间约束仅在目标唯一时放行；多源上传即使分单次调用也不得在时间受限时默认视作唯一目标，且绝不借看帧扩权文字。
    const isSingleVerifiedUploadVisualTarget = uploadScope.restrictVisualToUploads
      && !uploadScope.verificationIncomplete
      && uploadScope.revisionIds.size === 1
      && uploadScope.rawUploadCount === 1
      && attachedViaUpload
      && !options.boundTargetArtifactId
      && !hasExplicitMainTarget;
    const isUnambiguousTimeTarget = cand.isMainTarget
      || (!options.boundTargetArtifactId
        && !hasExplicitMainTarget
        && unambiguousSingleTarget
        && !hasMultiUploadAmbiguity
        && !hasUnverifiedUploadAmbiguity);
    // 仅视觉链路统一准入与时段/时刻约束，绝不扩散到对白转写（allowCandTranscript 仍仅认 isUnambiguousTimeTarget）。
    const isUnambiguousVisualTimeTarget = isUnambiguousTimeTarget || isSingleVerifiedUploadVisualTarget;
    const isPickerVisualAuthorized = attachedViaPicker
      && pickerScope.active
      && !pickerScope.restricted
      && (pickerScope.visualAllowed
        || (!options.boundTargetArtifactId && !hasTimeConstraint && !candidateIntent.restricted && pickerScope.hasGenericUntargetedVisualGrant));
    const isPickerTranscriptAuthorized = attachedViaPicker
      && pickerScope.active
      && !pickerScope.restricted
      && pickerScope.transcriptAllowed;
    const hasVisualScopeRestriction = hasTimeConstraint
      || Boolean(options.boundTargetArtifactId)
      || (uploadScope.restrictVisualToUploads && uploadScope.subsetRestricted);
    const hasTranscriptScopeRestriction = hasTimeConstraint || hasSubtitleRangeConstraint || Boolean(options.boundTargetArtifactId);
    // 严格沿用旧 read_artifact 授权语义与分句归属：
    // - library_import 绝不因 !isApprovedCandidate 自动获得看画/转写权，必须本轮明确备选授权或同条消息 UI 选材精确附带且获对应授权；
    // - 本条消息若仅授权查看本次上传的片段关键帧，仅按精确 revisionId 放行；来源核验失败/不完整时 fail-closed；时间受限时不得默认允许多源看帧；
    // - 本条消息若仅授权核对/查看选入附件（无面向非附件原片的独立授权分句），同作品其它非 library_import 原片绝不可横向放开；
    // - 有主目标或时刻/区间限制时，非主目标的其他候选若无独立明确的备选授权，拒绝自动采样或转写。
    let allowCandVisual: boolean;
    if (cand.isLibraryImport) {
      allowCandVisual = (wantVisual && isApprovedVisualCandidate) || (wantPickerVisual && isPickerVisualAuthorized);
    } else if (!wantVisual || (pickerScope.active && !pickerScope.hasNonPickerVisualGrant)) {
      allowCandVisual = false;
    } else if (uploadScope.restrictVisualToUploads) {
      if (!attachedViaUpload) {
        allowCandVisual = false;
        unverifiableGaps.add(
          uploadScope.verificationIncomplete
            ? `visual_upload_scope_unverified:${candidateKey}（本轮仅授权查看上传片段关键帧，但上传来源核验失败或不完整，已保守拒绝外发）`
            : `visual_scope_restricted:${candidateKey}（本轮仅授权查看本次上传精确版本的关键帧，未授权查看其他原片或同产物其他版本）`,
        );
      } else if (hasVisualScopeRestriction) {
        if (isUnambiguousVisualTimeTarget) {
          allowCandVisual = videoGate.requested;
        } else {
          allowCandVisual = false;
          unverifiableGaps.add(`visual_scope_restricted:${candidateKey}（本轮存在时刻/区间或目标范围限制且上传多源目标不唯一，未默认允许多源抽帧）`);
        }
      } else {
        allowCandVisual = videoGate.requested;
      }
    } else if (hasVisualScopeRestriction) {
      if (isUnambiguousTimeTarget) {
        allowCandVisual = videoGate.requested;
      } else if (candidateIntent.visualAllowed) {
        allowCandVisual = true;
      } else {
        allowCandVisual = false;
        unverifiableGaps.add(`visual_scope_restricted:${candidateKey}（本轮限定主目标或具体时刻/区间且未明确授权扩展查看其他候选，已拒绝自动采样）`);
      }
    } else {
      allowCandVisual = videoGate.requested || candidateIntent.visualAllowed;
    }

    let allowCandTranscript: boolean;
    if (!wantDialogue) {
      allowCandTranscript = false;
    } else if (cand.isLibraryImport) {
      allowCandTranscript = isApprovedTranscriptCandidate || isPickerTranscriptAuthorized;
    } else if (pickerScope.active && !pickerScope.hasNonPickerTranscriptGrant) {
      allowCandTranscript = false;
    } else if (hasTranscriptScopeRestriction && !isUnambiguousTimeTarget && !candidateIntent.transcriptAllowed) {
      allowCandTranscript = false;
      unverifiableGaps.add(`transcript_scope_restricted:${candidateKey}（本轮未明确授权查看该其他候选的对白转写）`);
    } else {
      allowCandTranscript = true;
    }

    const flowOriginalProtected = !options.activeContinuation
      && isFlowOriginalRevision(db, cand.revisionId, cand.blob.id)
      && !(cand.revisionId && options.flowAuthorizedIds?.has(cand.revisionId))
      && !options.flowAuthorizedIds?.has(cand.blob.id);

    const preliminaryFlags: string[] = [];
    if (cand.staleRevision) preliminaryFlags.push("stale_revision");
    if (flowOriginalProtected) preliminaryFlags.push("flow_original_protected");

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
          authScope: `inspect:img:${executionDomainTag}:${cand.isLibraryImport ? "lib" : "work"}:${isPickerVisualAuthorized ? "picker" : isApprovedVisualCandidate ? "cand" : "std"}`,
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
        authorizedRangesMs: null,
        sampledFrames,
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
      });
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

    // 视频候选：探测（缓存）、本地信号（缓存）、对白核对（严格鉴权）、去重低清关键帧（疑点加密 + 缓存）。
    let facts: VideoFileFacts;
    const probeStartMs = performance.now();
    try {
      const probed = await probeVideoFileCached(blobs, cand.blob.digest, file, {
        ...(input.forceRefresh ? { forceRefresh: true } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      facts = probed.facts;
      if (probed.cacheHit) cacheStats.probeCacheHits += 1;
    } catch (error) {
      if (error instanceof InvalidVideoFile) {
        throw new AgentToolError("INVALID_INPUT", `候选视频无法解码：${error.message}`);
      }
      throw error;
    } finally {
      probeElapsedMs += performance.now() - probeStartMs;
    }
    const durationMs = facts.videoDurationMs;
    // 按分句归属解析本候选自身的时间约束：
    // - 选入附件分句自身带时间点/区间时，无论是否存在 boundTargetArtifactId，均强制生效；仅当时间词只修饰主片且存在独立无时码附件分句时豁免；
    // - 非附件主目标若有独立非附件分句时段，优先按该时段裁剪，不混入附件分句时码。
    let effectiveVisualTimesMs: readonly number[] = videoGate.allowedTimesMs;
    let effectiveVisualRangesMs: readonly TimeRangeMs[] = videoGate.allowedRangesMs;
    let applyMainTimeConstraint: boolean;
    if (isPickerVisualAuthorized) {
      if (pickerScope.hasOwnVisualTime && !pickerScope.hasUntimedVisualClause) {
        applyMainTimeConstraint = true;
        effectiveVisualTimesMs = pickerScope.visualTimesMs;
        effectiveVisualRangesMs = pickerScope.visualRangesMs;
      } else {
        applyMainTimeConstraint = false;
      }
    } else {
      applyMainTimeConstraint = hasTimeConstraint && !isApprovedVisualCandidate && isUnambiguousVisualTimeTarget;
      if (
        applyMainTimeConstraint
        && pickerScope.active
        && (pickerScope.nonPickerVisualTimesMs.length > 0 || pickerScope.nonPickerVisualRangesMs.length > 0)
      ) {
        effectiveVisualTimesMs = pickerScope.nonPickerVisualTimesMs;
        effectiveVisualRangesMs = pickerScope.nonPickerVisualRangesMs;
      }
    }
    const effectiveHasPoint = effectiveVisualTimesMs.length > 0;
    const effectiveHasRange = effectiveVisualRangesMs.length > 0;
    const applyPointOnly = applyMainTimeConstraint && effectiveHasPoint && !effectiveHasRange;
    const authorizedRanges: TimeRangeMs[] | undefined = applyMainTimeConstraint && effectiveHasRange
      ? intersectRanges({ startMs: 0, endMs: durationMs }, effectiveVisualRangesMs)
      : undefined;
    if (applyMainTimeConstraint && effectiveHasRange && (!authorizedRanges || authorizedRanges.length === 0)) {
      throw new AgentToolError("INVALID_INPUT", `请求核验的候选视频超出本轮授权查看时间区间（视频时长 ${durationMs}ms）。`);
    }
    if (applyMainTimeConstraint && effectiveHasPoint) {
      const badPoint = effectiveVisualTimesMs.find(t => t < 0 || t >= durationMs);
      if (badPoint !== undefined) {
        throw new AgentToolError("INVALID_INPUT", `指定时间点 ${badPoint}ms 超出视频实际时长（${durationMs}ms），严禁改抽其它时刻。`);
      }
    }
    const signalScope: TimeRangeMs = authorizedRanges?.length
      ? { startMs: authorizedRanges[0]!.startMs, endMs: authorizedRanges.at(-1)!.endMs }
      : { startMs: 0, endMs: durationMs };

    // 仅在非强刷、无时间区间/窄时点约束的全片单候选处理中请求瞬态精确边界扫描交接。
    const allowBoundaryScanReuse = Boolean(
      !forceRefreshApplied
      && !input.forceRefresh
      && !authorizedRanges?.length
      && !applyPointOnly
      && !(applyMainTimeConstraint && (effectiveHasPoint || effectiveHasRange)),
    );

    const signalStartMs = performance.now();
    const { signals: scanned, cacheHit: sigHit, reusableBoundaryScan } = await (async () => {
      try {
        return await scanLocalMediaSignalsCached(cand.blob.digest, file, durationMs, {
          isVideo: true,
          hasAudio: facts.hasAudio,
          scope: signalScope,
          isScoped: Boolean(authorizedRanges?.length),
          frameRate: facts.nominalFrameRate ?? facts.frameRate,
          diskCacheDir: shotCacheDir(blobs),
          ...(input.forceRefresh ? { forceRefresh: true } : {}),
          ...(allowBoundaryScanReuse ? { includeReusableBoundaryScan: true } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
      } finally {
        signalElapsedMs += performance.now() - signalStartMs;
      }
    })();
    if (sigHit) cacheStats.signalCacheHits += 1;

    const localIssues: ReviewDiagnosticIssue[] = [
      ...scanned.blackIntervals.map(b => ({ kind: "black_frame" as const, severity: "warning" as const, startMs: b.startMs, endMs: b.endMs, message: "黑帧" })),
      ...scanned.freezeIntervals.map(f => ({ kind: "frozen_frame" as const, severity: "warning" as const, startMs: f.startMs, endMs: f.endMs, message: "冻结" })),
      ...scanned.repeatedPairs.map(p => ({ kind: "repeated_visual" as const, severity: "warning" as const, startMs: p.second.startMs, endMs: p.second.endMs, message: "重复画面" })),
      ...scanned.audioOnFrozen.map(r => ({ kind: "audio_on_frozen_visual" as const, severity: "warning" as const, startMs: r.startMs, endMs: r.endMs, message: "有声静画" })),
      ...scanned.silentActiveMotion.map(r => ({ kind: "silent_active_motion" as const, severity: "warning" as const, startMs: r.startMs, endMs: r.endMs, message: "静音动作" })),
    ];
    const suspectRangesMs = extractSuspectRangesFromIssues(localIssues);
    if (scanned.blackIntervals.length > 0 || scanned.freezeIntervals.length > 0 || scanned.repeatedPairs.length > 0) {
      preliminaryFlags.push("visual_defect");
    }
    if (scanned.audioOnFrozen.length > 0 || scanned.silentActiveMotion.length > 0) {
      preliminaryFlags.push("av_mismatch");
    }

    // 对白与旧稿核对（严格按授权执行，未授权不暴露任何转写文本）。
    let dialogueEvidence: CandidateDialogueEvidence = {
      status: allowCandTranscript ? (facts.hasAudio ? "skipped" : "no_speech") : "not_authorized",
      sourceKind: "none",
      currentScriptOverlap: 0,
      staleScriptOverlap: 0,
      matchedCurrentClauses: [],
      matchedStaleClauses: [],
      note: allowCandTranscript
        ? (facts.hasAudio ? "未执行对白比对。" : "该候选视频不含音轨。")
        : "本轮未授权核对候选对白或转写，未暴露语音文本。",
    };
    let candTranscriptExposed = false;

    let effectiveSubtitleRangesMs: readonly TimeRangeMs[] = subtitleGate.allowedRangesMs;
    let applyScopedSpeechLimit: boolean;
    if (isPickerTranscriptAuthorized) {
      if (pickerScope.hasOwnTranscriptTime && !pickerScope.hasUntimedTranscriptClause) {
        applyScopedSpeechLimit = pickerScope.transcriptRangesMs.length > 0;
        effectiveSubtitleRangesMs = pickerScope.transcriptRangesMs;
      } else {
        applyScopedSpeechLimit = false;
      }
    } else {
      applyScopedSpeechLimit = !isApprovedTranscriptCandidate && hasSubtitleRangeConstraint;
      if (applyScopedSpeechLimit && pickerScope.active && pickerScope.nonPickerTranscriptRangesMs.length > 0) {
        effectiveSubtitleRangesMs = pickerScope.nonPickerTranscriptRangesMs;
      }
    }
    const speechRanges = applyScopedSpeechLimit
      ? intersectRanges(signalScope, effectiveSubtitleRangesMs)
      : authorizedRanges?.length
        ? authorizedRanges
        : [signalScope];
    const speechOutOfScope = applyScopedSpeechLimit && speechRanges.length === 0;
    if (speechOutOfScope) {
      allowCandTranscript = false;
      dialogueEvidence = {
        status: "not_authorized",
        sourceKind: "none",
        currentScriptOverlap: 0,
        staleScriptOverlap: 0,
        matchedCurrentClauses: [],
        matchedStaleClauses: [],
        note: "请求核验的时间区间超出本轮用户授权查看对白的范围，不执行语音识别或暴露区间外转写。",
      };
    }
    const embeddedWords = cand.content?.dub?.boundaries?.length ? cand.content.dub.boundaries : null;
    const subtitleWords = !embeddedWords && cand.artifactId && cand.revisionId
      ? findExistingAlignedWords(db, scope, input.workId, cand.artifactId, cand.revisionId)
      : null;

    if (facts.hasAudio && !speechOutOfScope) {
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
            cacheStats.asrCacheHits += 1;
          } else {
            const runAsr = options.transcribe ?? transcribeSource;
            try {
              const timing: SpeechTiming = await runInMediaLane(
                "asr",
                () => runAsr(file, options.signal, undefined, leadMs),
                options.signal,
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
              if (options.signal?.aborted) throw createAbortError(options.signal);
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
              unverifiableGaps.add(`asr_unavailable:${candidateKey}`);
            }
          }
        } finally {
          asrElapsedMs += performance.now() - asrStartMs;
        }
      }

      if (words?.length) {
        const evalRes = evaluateDialogueAgainstScript(words, baseline.script, speechRanges, allowCandTranscript, speechSourceKind);
        dialogueEvidence = evalRes.evidence;
        candTranscriptExposed = evalRes.transcriptExposed;
        if (candTranscriptExposed) anyTranscriptExposed = true;
        if (evalRes.suspectRangesMs.length) suspectRangesMs.push(...evalRes.suspectRangesMs);
        if (evalRes.evidence.status === "stale_script_match") {
          preliminaryFlags.push("stale_script_dialogue");
        } else if (evalRes.evidence.status === "mismatch") {
          preliminaryFlags.push("dialogue_mismatch");
        }
      }
    }

    // 关键帧提取与去重（仅在获视觉授权时向 Pi 发送低清关键帧，未授权时零图像块外发）。
    const extraSuspectTimes = [
      ...(cand.revisionId ? (input.suspectTimesMsByCandidate?.[cand.revisionId] ?? []) : []),
      ...(input.suspectTimesMsByCandidate?.[cand.blob.id] ?? []),
      ...(input.suspectTimesMsByCandidate?.[candidateKey] ?? []),
    ];

    let sampledFrames: SampledKeyframeReceiptEntry[] = [];
    let deduplicatedFrameCount = 0;
    let suspectFrameCount = 0;
    let kfCacheHit = false;
    let edgeCacheHit = false;
    let visualSent = false;
    let edgeVisuals: EdgeVisualSummary | undefined;

    if (allowCandVisual) {
      const plannedPreferredTimesMs: number[] = [];
      if (!applyPointOnly && input.plannedSegments?.length) {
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
            if (authorizedRanges?.length) {
              for (const range of authorizedRanges) {
                pushMidpoint(Math.max(winStartMs, range.startMs), Math.min(winEndMs, range.endMs));
              }
            } else {
              pushMidpoint(winStartMs, winEndMs);
            }
          }
        }
      }
      const kfStartMs = performance.now();
      const { payload: kfPayload, cacheHit } = await (async () => {
        try {
          return await extractLowResKeyframesCached(blobs, cand.blob.digest, file, facts, {
            ...(applyPointOnly
              ? { explicitOnlyTimesMs: [...effectiveVisualTimesMs] }
              : {
                  ...(authorizedRanges?.length ? { authorizedRanges } : {}),
                  ...(applyMainTimeConstraint && effectiveHasPoint ? { explicitTimesMs: [...effectiveVisualTimesMs] } : {}),
                  ...(suspectRangesMs.length ? { suspectRangesMs } : {}),
                  ...(extraSuspectTimes.length ? { suspectTimesMs: extraSuspectTimes } : {}),
                  ...(plannedPreferredTimesMs.length ? { preferredTimesMs: plannedPreferredTimesMs } : {}),
                }),
            maxFrames,
            ...(input.forceRefresh ? { forceRefresh: true } : {}),
            ...(allowBoundaryScanReuse && reusableBoundaryScan ? { reusableBoundaryScan } : {}),
            ...(options.signal ? { signal: options.signal } : {}),
          });
        } finally {
          keyframeElapsedMs += performance.now() - kfStartMs;
        }
      })();
      kfCacheHit = cacheHit;
      if (cacheHit) cacheStats.keyframeCacheHits += 1;
      deduplicatedFrameCount = kfPayload.plan.deduplicatedCount;
      suspectFrameCount = kfPayload.plan.suspectCount;
      edgeVisuals = kfPayload.plan.edgeVisuals;
      sampledFrames = kfPayload.frames.map(f => ({
        timeMs: f.timeMs,
        role: f.role,
        reason: f.reason,
        frameDigest: f.frameDigest,
        width: f.width,
        height: f.height,
        bytes: f.bytes,
      }));
      visualSent = kfPayload.frames.length > 0;
      if (visualSent) anyVisualSent = true;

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
      });

      const candAuthScope = JSON.stringify([
        "inspect:video",
        executionDomainTag,
        cand.isLibraryImport ? "lib" : "work",
        isPickerVisualAuthorized ? "picker" : isApprovedVisualCandidate ? "cand" : "std",
        applyPointOnly ? "point" : authorizedRanges?.length ? "range" : "full",
        authorizedRanges ?? null,
        applyMainTimeConstraint ? effectiveVisualTimesMs : [],
      ]);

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
        if (canDedupEvidenceKey(frameEvidenceKey)) {
          cacheStats.turnImageDeduped += 1;
          mediaBlocks.push({
            type: "text",
            text: `[${candidateKey} receipt=${tempReceiptId} t=${frame.timeMs}ms role=${frame.role} 已在本轮当前上下文展示，直接复用]`,
          });
        } else {
          if (!options.liveContextVisualKeys) deliveredFrameKeys.add(frameEvidenceKey);
          const imgBlock = { type: "image" as const, data: frame.dataBase64, mimeType: frame.mimeType };
          emittedVisualEvidence.push({
            k: frameEvidenceKey,
            d: shotImageBlockDigest(imgBlock),
          });
          mediaBlocks.push({
            type: "text",
            text: `[${candidateKey} receipt=${tempReceiptId} source=${cand.sourceChannel} t=${frame.timeMs}ms role=${frame.role} ${frame.reason} ${frame.width}x${frame.height}]`,
          });
          mediaBlocks.push(imgBlock);
        }
      }
    } else {
      preliminaryFlags.push("unverified_visual");
      // 仅本地计算并按版本/范围缓存轻量首尾边缘摘要供连续性分析，绝不解码高清、不读取外发帧缓存、不外发任何帧。
      const edgeStartMs = performance.now();
      try {
        const edgeRes = await extractLocalEdgeVisualsCached(blobs, cand.blob.digest, file, facts, {
          ...(authorizedRanges?.length ? { authorizedRanges } : {}),
          ...(suspectRangesMs.length ? { suspectRangesMs } : {}),
          ...(input.forceRefresh ? { forceRefresh: true } : {}),
          ...(allowBoundaryScanReuse && reusableBoundaryScan ? { reusableBoundaryScan } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
        edgeVisuals = edgeRes.edgeVisuals;
        edgeCacheHit = edgeRes.cacheHit;
      } finally {
        keyframeElapsedMs += performance.now() - edgeStartMs;
      }
    }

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
    });

    const cleanWindowsMs: TimeRangeMs[] = scanned.shotSegments
      .filter(seg => seg.endMs - seg.startMs >= 500 && seg.midLuma >= 14)
      .filter(seg =>
        !scanned.blackIntervals.some(b => b.startMs < seg.endMs && b.endMs > seg.startMs)
        && !scanned.freezeIntervals.some(f => f.startMs < seg.endMs && f.endMs > seg.startMs),
      )
      .slice(0, 4)
      .map(seg => ({ startMs: seg.startMs, endMs: seg.endMs }));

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
      authorizedRangesMs: authorizedRanges ?? null,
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
    });

    edgeVisualsByKey.set(candidateKey, {
      ...(edgeVisuals ? { edge: edgeVisuals } : {}),
      width: facts.displayWidth ?? facts.width,
      height: facts.displayHeight ?? facts.height,
    });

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
      },
      dialogueEvidence,
      sampledFrames,
      deduplicatedFrameCount,
      suspectFrameCount,
      preliminaryFlags,
    });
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

  // 4) 缺镜与补镜建议（不绕过原提案门，且尊重禁止追加付费约束）。
  const paidReplenishmentAllowed = !videoGate.forbidsExtraPaid && !options.activeContinuation;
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
    replenishmentGuidance = {
      needed: false,
      paidReplenishmentAllowed,
      action: "replace_from_verified_candidates",
      recommendedTool: null,
      missingReasons: [],
      note: hasMore
        ? `已检出本批部分候选存在旧台词或画面异常；服务端已自动记录取帧收据。本作品共 ${totalCandidates} 条候选，当前已覆盖至第 ${coveredThrough} 条、尚余 ${remainingCount} 条，请按需传 candidateOffset=${nextOffset} 续取下一批后再择优替换；仅需跨轮留痕淘汰/补镜/改判或锁点时再用 update_work_memory(shotDecisions)。`
        : "已检出部分候选存在旧台词或画面异常；服务端已自动记录取帧收据，请结合附带的低清关键帧与参考图自主判断并优先选用合格候选（勿把看过冒充选好）。普通授权直剪可直接调 render_project（服务端自动复核收据并完成受控混剪优化，无需机械抄收据或先搬 plan_mixed_cut）；仅在做真实淘汰/补镜/改判或锁点需跨轮留痕时再调 update_work_memory(shotDecisions)。",
    };
  } else {
    replenishmentGuidance = {
      needed: false,
      paidReplenishmentAllowed,
      action: "none",
      recommendedTool: null,
      missingReasons: [],
      note: hasMore
        ? `本批候选基础实测完成并已自动记录取帧收据（覆盖第 ${candidateOffset + 1}-${coveredThrough}/${totalCandidates} 条，尚余 ${remainingCount} 条）；请传 candidateOffset=${nextOffset} 续取下一批（同上下文已看图自动去重不重发），严禁凭文件名或自称选镜。`
        : "候选基础实测完成，服务端已自动记录取帧收据；请依据真实关键帧与参考图自主判定角色、服装与动作连续性（严禁凭文件名或自称选镜，勿把看过冒充选好）。若已获授权出片且选定合格镜头，可直接调 render_project（无需机械抄收据或先搬 plan_mixed_cut）；用户要求先看方案或需显式 cutawayInputs 遮剪同源跳剪时再用 plan_mixed_cut，需留痕淘汰/补镜/改判或锁点时再用 update_work_memory(shotDecisions)。",
    };
  }

  cacheStats.probeMs = Math.max(0, Math.round(probeElapsedMs));
  cacheStats.signalMs = Math.max(0, Math.round(signalElapsedMs));
  cacheStats.asrMs = Math.max(0, Math.round(asrElapsedMs));
  cacheStats.keyframeMs = Math.max(0, Math.round(keyframeElapsedMs));

  const result: ShotSelectionInspectionResult = {
    workId: input.workId,
    evidenceBasis: "visual_keyframes_and_media_signals_only",
    filenameNotEvidence: true,
    visualAuthorized,
    transcriptAuthorized,
    explicitCutPointsLocked,
    forbidsExtraPaid: videoGate.forbidsExtraPaid,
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
    continuityChecks,
    replenishmentGuidance,
    unverifiableGaps: [...unverifiableGaps],
    cacheStats,
    verificationBoundary: {
      audioAuditedByModel: false,
      lipSyncCertified: false,
      filenameTrusted: false,
      note: "本实测结果仅基于真实解码低清关键帧（去重与疑点加密）、本地 FFmpeg 信号与受控词界文本比对；模型未听取实际音频读音，也未凭文件名或模型自称认定角色/台词一致。凡列在 unverifiableGaps 中的项须向用户如实披露。",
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
    { type: "text", text: JSON.stringify(modelResult) },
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
  if (baseline.script.scriptDigest && receipt.scriptDigest !== baseline.script.scriptDigest) {
    reasons.push("作品脚本文稿已更新");
  }
  const curRefKey = baseline.referenceDigests.join(",");
  const recRefKey = [...receipt.referenceDigests].sort().join(",");
  if (baseline.referenceDigests.length > 0 && curRefKey !== recRefKey) {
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

  return decisions.map(decision => {
    const receipt = receipts.get(decision.receiptId);
    if (!receipt) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `选镜判定「${decision.shotLabel}」引用的取帧收据 ${decision.receiptId} 不存在或不属于当前作品；请先通过 inspect_shot_candidates 或 read_artifact 实测取帧。`,
      );
    }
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
    if (decision.revisionId && receipt.revisionId && decision.revisionId !== receipt.revisionId) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `选镜判定「${decision.shotLabel}」的 revisionId 与服务端取帧收据不一致。`,
      );
    }
    const staleReasons = receiptStalenessReasons(receipt, baseline, receipt.blobDigest);
    if (staleReasons.length > 0) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `选镜判定「${decision.shotLabel}」引用的取帧收据已过期（${staleReasons.join("、")}），请重新取帧核验后再记录判定。`,
      );
    }
    const validTimes = new Set(receipt.sampledFrames.map(f => f.timeMs));
    for (const t of decision.checkedTimesMs) {
      if (!validTimes.has(t)) {
        throw new AgentToolError(
          "INVALID_INPUT",
          `选镜判定「${decision.shotLabel}」声明核对过 t=${t}ms，但服务端收据 ${receipt.receiptId} 实际抽取时刻为 [${[...validTimes].join(", ")}]ms，严禁虚报未看时刻。`,
        );
      }
    }
    const claimsVisualDefect = (decision.issues ?? []).some(
      i => i === "wrong_person" || i === "wrong_wardrobe" || i === "motion_discontinuity",
    );
    if (claimsVisualDefect && !receipt.visualSentToModel) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `选镜判定「${decision.shotLabel}」声称目视确认了人物/服装/动作问题，但收据 ${receipt.receiptId} 并未向模型发送任何关键帧；请先在获授权后实际取帧核验或标为 unverifiable。`,
      );
    }
    if (decision.verdict === "selected" && decision.checkedTimesMs.length > 0 && !receipt.visualSentToModel) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `选镜判定「${decision.shotLabel}」引用了看帧时刻但收据未发送画面帧，请如实核验。`,
      );
    }
    const resolvedArtifactId = decision.artifactId ?? receipt.artifactId ?? undefined;
    const resolvedRevisionId = decision.revisionId ?? receipt.revisionId ?? undefined;
    const resolvedBlobId = decision.blobId ?? receipt.blobId;
    return {
      ...decision,
      digest: receipt.blobDigest,
      ...(resolvedArtifactId !== undefined ? { artifactId: resolvedArtifactId } : {}),
      ...(resolvedRevisionId !== undefined ? { revisionId: resolvedRevisionId } : {}),
      blobId: resolvedBlobId,
      visualVerified: receipt.visualSentToModel && decision.checkedTimesMs.length > 0,
      scriptDigest: baseline.script.scriptDigest,
      referenceDigests: baseline.referenceDigests,
      decidedAt: now,
    };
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

/** 收集收据在半开画面源窗及收据/当前授权点区间内实际发送给模型的帧时刻。 */
function collectAuthorizedReceiptFrameTimesInWindow(
  receipt: ShotEvidenceReceipt,
  sourceWindow: TimeRangeMs,
  authConstraint?: VisualFrameAuthConstraint,
): Set<number> {
  const validTimes = new Set<number>();
  if (!receipt.visualSentToModel) return validTimes;
  if (!(sourceWindow.endMs > sourceWindow.startMs)) return validTimes;
  const receiptRanges = receipt.authorizedRangesMs;
  if (receiptRanges !== null && receiptRanges.length === 0) return validTimes;
  const allowedTimes = authConstraint?.allowedTimesMs ?? [];
  const allowedRanges = authConstraint?.allowedRangesMs ?? [];
  const hasCurrentConstraint = allowedTimes.length > 0 || allowedRanges.length > 0;
  for (const frame of receipt.sampledFrames) {
    const t = frame.timeMs;
    if (!isTimeInHalfOpenRange(t, sourceWindow)) continue;
    if (receiptRanges !== null && !receiptRanges.some((range) => isTimeInHalfOpenRange(t, range))) {
      continue;
    }
    if (
      hasCurrentConstraint
      && !allowedTimes.includes(t)
      && !allowedRanges.some((range) => isTimeInHalfOpenRange(t, range))
    ) {
      continue;
    }
    validTimes.add(t);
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
    const refMatches = ref.kind === "artifact_revision"
      ? (r.revisionId === ref.revisionId || r.blobDigest === resolvedBlobDigest)
      : (r.blobId === ref.blobId || r.blobDigest === resolvedBlobDigest);
    if (!refMatches) continue;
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
): { isStaleScript: boolean; staleOverlap: number; currentOverlap: number } {
  if (!baseline.script.currentText || baseline.script.supersededOnlyClauses.length === 0) {
    return { isStaleScript: false, staleOverlap: 0, currentOverlap: 0 };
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
      return { isStaleScript: false, staleOverlap: 0, currentOverlap: 0 };
    }
  }
  if (!words?.length && resolvedBlobDigest) {
    const cached = readCachedAsrWords(blobs, resolvedBlobDigest, 0);
    if (cached?.words.length) words = cached.words;
  }
  if (!words?.length) return { isStaleScript: false, staleOverlap: 0, currentOverlap: 0 };
  const inScope = segmentWindow
    ? words.filter(w => w.durationMs > 0 && w.offsetMs + w.durationMs > segmentWindow.startMs && w.offsetMs < segmentWindow.endMs)
    : words;
  const effectiveWords = inScope.length > 0 ? inScope : words;
  const recognizedNorm = normalizeSpeechChars(joinSpeechWords(effectiveWords));
  const curMatch = computeTextVsClausesOverlap(recognizedNorm, baseline.script.currentClauses);
  const staleMatch = computeTextVsClausesOverlap(recognizedNorm, baseline.script.supersededOnlyClauses);
  const isStaleScript = staleMatch.score >= 0.55 && staleMatch.score >= curMatch.score + 0.18;
  return { isStaleScript, staleOverlap: staleMatch.score, currentOverlap: curMatch.score };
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
  const videoGate = assessMediaReadIntent(userText, "video");
  const subtitleGate = assessMediaReadIntent(userText, "subtitles");
  const candidateIntent = assessCandidateReviewIntent(userText);
  const transcriptAuth = isTranscriptInspectionAuthorized(userText);
  const cutConstraints = options.cutConstraints ?? aggregateExplicitCutConstraints(userText ? [userText] : []);
  const explicitCutPointsLocked = cutConstraints.hasExplicitCutPoints;
  const allowOldVersion = EXPLICIT_OLD_VERSION_RE.test(userText);

  // 自动续剪回合与 read_artifact 严格同源（resolveContinuationVisualAuth），避免工具收窄或授权口径不一致导致死锁或越权放宽。
  const continuationVisualAuth = options.activeContinuation
    ? resolveContinuationVisualAuth(db, context, options.activeContinuation)
    : null;
  const visualAuthorized = continuationVisualAuth
    ? continuationVisualAuth.visualAuthorized
    : !videoGate.restricted && !videoGate.ambiguousTime && (videoGate.requested || candidateIntent.visualAllowed);
  const currentVisualAuthConstraint: VisualFrameAuthConstraint | undefined = visualAuthorized
    ? {
        allowedTimesMs: continuationVisualAuth ? continuationVisualAuth.allowedTimesMs : videoGate.allowedTimesMs,
        allowedRangesMs: continuationVisualAuth ? continuationVisualAuth.allowedRangesMs : videoGate.allowedRangesMs,
      }
    : undefined;
  const pickerScope = options.attachedPickerRevisionIds?.size
    ? analyzePickerAttachmentScope(options.attachedPickerMessageText ?? userText, userText)
    : undefined;
  const boundTargetArtifactId =
    (options.boundTargetArtifactId ?? context.target?.artifactId)?.trim() || undefined;
  const resolveVisualAuthConstraintForRef = (
    ref: MediaInputRef | null | undefined,
  ): VisualFrameAuthConstraint | undefined => {
    if (!visualAuthorized || !currentVisualAuthConstraint || options.activeContinuation || continuationVisualAuth || !ref) {
      return currentVisualAuthConstraint;
    }
    const refKind: string = "kind" in ref && typeof ref.kind === "string" ? ref.kind : "";
    if (refKind === "blob") {
      return currentVisualAuthConstraint;
    }
    const artifactId = "artifactId" in ref && typeof ref.artifactId === "string" ? ref.artifactId.trim() : "";
    const revisionId = "revisionId" in ref && typeof ref.revisionId === "string" ? ref.revisionId.trim() : "";
    if (!artifactId || !revisionId) {
      return currentVisualAuthConstraint;
    }
    const isAttachedPickerRevision = Boolean(options.attachedPickerRevisionIds?.has(revisionId));
    if (isAttachedPickerRevision) {
      if (pickerScope?.visualAllowed && !videoGate.restricted) {
        if (pickerScope.hasOwnVisualTime && !pickerScope.hasUntimedVisualClause) {
          return {
            allowedTimesMs: [...pickerScope.visualTimesMs],
            allowedRangesMs: [...pickerScope.visualRangesMs],
          };
        }
        return {
          allowedTimesMs: [],
          allowedRangesMs: [],
        };
      }
      return currentVisualAuthConstraint;
    }
    const isBoundMainTarget = Boolean(boundTargetArtifactId && artifactId === boundTargetArtifactId);
    const hasOtherBoundMainTarget = Boolean(boundTargetArtifactId && !isBoundMainTarget);
    const candidateAuth =
      !isBoundMainTarget && !(hasOtherBoundMainTarget && candidateIntent.visualAllowed)
        ? options.candidateAuth?.(artifactId, revisionId)
        : undefined;
    const isApprovedVisualCandidate =
      !isBoundMainTarget &&
      ((hasOtherBoundMainTarget && candidateIntent.visualAllowed) ||
        Boolean(candidateAuth?.isApprovedCandidate && candidateAuth.visualAllowed));
    if (isApprovedVisualCandidate) {
      return {
        allowedTimesMs: [],
        allowedRangesMs: [],
      };
    }
    const hasMainTimeConstraint =
      (currentVisualAuthConstraint.allowedTimesMs?.length ?? 0) > 0 ||
      (currentVisualAuthConstraint.allowedRangesMs?.length ?? 0) > 0;
    if (
      hasMainTimeConstraint &&
      pickerScope?.active &&
      (pickerScope.nonPickerVisualTimesMs.length > 0 || pickerScope.nonPickerVisualRangesMs.length > 0)
    ) {
      return {
        allowedTimesMs: [...pickerScope.nonPickerVisualTimesMs],
        allowedRangesMs: [...pickerScope.nonPickerVisualRangesMs],
      };
    }
    return currentVisualAuthConstraint;
  };
  const transcriptAuthorized = !subtitleGate.restricted && transcriptAuth.allowed;

  const baseline = resolveWorkSelectionBaseline(db, blobs, scope, input.workId, {
    ...(options.userText !== undefined ? { userText: options.userText } : {}),
    context,
    ...(options.activeContinuation ? { activeContinuation: options.activeContinuation } : {}),
  });
  const receipts = loadWorkReceipts(db, blobs, { ...scope, workId: input.workId });
  const mem = readWorkDirectorMemoryRow(db, scope.ownerId, scope.conversationId, input.workId)?.memory;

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
    const seg = input.segments[cite.segmentIndex]!;
    const slot = seg.kind === "video" && seg.pictureSource ? seg.pictureSource.inputSlot : seg.inputSlot;
    const segRef = resolveSegmentInputRef(input.inputs, slot);
    const segBlobDigest = segRef ? resolveRefBlobDigest(db, blobs, scope, segRef) : null;
    if (!segRef || segBlobDigest !== receipt.blobDigest) {
      throw new AgentToolError("INVALID_INPUT", `shotSelections[#${cite.segmentIndex}] 的取帧收据与该片段素材 digest 不一致。`);
    }
    const stale = receiptStalenessReasons(receipt, baseline, segBlobDigest);
    if (stale.length > 0) {
      throw new AgentToolError("INVALID_INPUT", `shotSelections[#${cite.segmentIndex}] 的取帧收据已过期（${stale.join("、")}），请重新取帧核验。`);
    }
    const sourceWindow = resolveSegmentVisualSourceWindow(seg);
    const validTimes = collectAuthorizedReceiptFrameTimesInWindow(
      receipt,
      sourceWindow,
      resolveVisualAuthConstraintForRef(segRef),
    );
    if (validTimes.size === 0) {
      throw new AgentToolError(
        "INVALID_INPUT",
        `shotSelections[#${cite.segmentIndex}] 引用的取帧收据 ${receipt.receiptId} 在实际源区间 [${sourceWindow.startMs}ms, ${sourceWindow.endMs}ms) 内没有符合当前授权的实发帧。`,
      );
    }
    if (cite.checkedTimesMs?.length) {
      for (const t of cite.checkedTimesMs) {
        if (!validTimes.has(t)) {
          throw new AgentToolError(
            "INVALID_INPUT",
            `shotSelections[#${cite.segmentIndex}] 声明核对过 t=${t}ms，不在收据 ${receipt.receiptId} 于实际源区间 [${sourceWindow.startMs}ms, ${sourceWindow.endMs}ms) 内的授权实发帧时刻中。`,
          );
        }
      }
    }
  }

  // 汇总当前有效（非过期）的 rejected 决策与改判状态：按时序以该 digest 最新有效判定为准，
  // 既支持模型真实改判（先 rejected 后显式 selected，或先 selected 后显式 rejected），又绝不把仅看过（evidenceReceipts）冒充为 selected。
  const liveRejectedByDigest = new Map<string, DirectorShotDecisionMemory>();
  const rejectedDigests = new Set<string>();
  const liveSelectedDigests = new Set<string>();
  const orderedLiveDecisions = (mem?.shotDecisions ?? [])
    .map((decision, idx) => ({ decision, idx }))
    .filter(({ decision }) => {
      const staleScript = Boolean(baseline.script.scriptDigest && decision.scriptDigest && decision.scriptDigest !== baseline.script.scriptDigest);
      const staleRefs = Boolean(
        baseline.referenceDigests.length > 0
        && decision.referenceDigests?.length
        && decision.referenceDigests.join(",") !== baseline.referenceDigests.join(","),
      );
      return !staleScript && !staleRefs;
    })
    .sort((a, b) => {
      const ta = a.decision.decidedAt ?? "";
      const tb = b.decision.decidedAt ?? "";
      if (ta !== tb) return ta.localeCompare(tb);
      return a.idx - b.idx;
    });
  for (const { decision: d } of orderedLiveDecisions) {
    if (d.verdict === "rejected") {
      liveSelectedDigests.delete(d.digest);
      liveRejectedByDigest.set(d.digest, d);
      rejectedDigests.add(d.digest);
    } else if (d.verdict === "selected") {
      liveRejectedByDigest.delete(d.digest);
      rejectedDigests.delete(d.digest);
      liveSelectedDigests.add(d.digest);
    }
  }
  const unresolvedReplenishments = (mem?.shotDecisions ?? []).filter(d => {
    if (d.verdict !== "needs_replenishment") return false;
    const staleScript = Boolean(baseline.script.scriptDigest && d.scriptDigest && d.scriptDigest !== baseline.script.scriptDigest);
    if (staleScript) return false;
    return !(mem?.shotDecisions ?? []).some(other => other.shotLabel === d.shotLabel && other.verdict === "selected");
  });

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
      videoGate.restricted
        ? "本轮禁止外发或仅限本地，未执行视觉帧核验"
        : "本轮未授权查看视频关键帧，无法目视确认人物/服装/动作",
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

    // 1) 已实测判定为 rejected（错人/错衣/旧台词/动作不连续）且未锁定且未改判为 selected -> 拦截！
    const rejected = liveRejectedByDigest.get(pictureBlobDigest);
    if (rejected && !liveSelectedDigests.has(pictureBlobDigest) && !segLocked) {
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

    // 2) 旧稿/旧台词检测（严格本机零外发，不触发未授权 ASR）。
    if (!segLocked && !allowOldVersion && audioRef && audioBlobDigest) {
      const staleSpeech = checkLocalSegmentStaleScript(
        db,
        blobs,
        scope,
        input.workId,
        audioRef,
        audioBlobDigest,
        baseline,
        { startMs: seg.startMs, endMs: seg.startMs + seg.durationMs },
      );
      if (staleSpeech.isStaleScript) {
        const alts = findAlternativeCandidateRefs(db, blobs, scope.ownerId, baseline, new Set([audioBlobDigest]), rejectedDigests);
        blockingIssues.push({
          segmentIndex: i,
          code: "stale_script_dialogue",
          message: `第 ${i + 1} 段原片口播内容匹配历史旧稿（旧稿重合 ${(staleSpeech.staleOverlap * 100).toFixed(0)}% vs 现行脚本 ${(staleSpeech.currentOverlap * 100).toFixed(0)}%），请替换为符合最新脚本的候选或补拍。`,
          ...(alts.length ? { suggestedReplacementRefs: alts } : {}),
        });
        unverifiedSegmentIndices.push(i);
        continue;
      }
    }

    // 3) 视觉核验收据校验：仅当本轮已授权视觉核验 + 存在参考图/多候选/选镜诉求 + 未锁定切点时要求有效非过期收据。
    const sourceWindow = resolveSegmentVisualSourceWindow(seg);
    const pictureVisualAuthConstraint = resolveVisualAuthConstraintForRef(pictureRef);
    const { live, stale } = findMatchingLiveReceipt(
      receipts,
      baseline,
      pictureRef,
      pictureBlobDigest,
      sourceWindow,
      pictureVisualAuthConstraint,
    );
    if (live) {
      verifiedSegmentIndices.push(i);
      if (live.dialogueStatus === "stale_script_match" && !segLocked && !allowOldVersion) {
        const alts = findAlternativeCandidateRefs(db, blobs, scope.ownerId, baseline, new Set([pictureBlobDigest]), rejectedDigests);
        blockingIssues.push({
          segmentIndex: i,
          code: "stale_script_dialogue",
          message: `第 ${i + 1} 段取帧核验收据（${live.receiptId}）显示该素材口播为历史旧台词，请替换为现行台词镜头或补镜。`,
          ...(alts.length ? { suggestedReplacementRefs: alts } : {}),
        });
      }
    } else if (visualAuthorized && hasSelectionCriteria && !segLocked) {
      unverifiedSegmentIndices.push(i);
      const alts = findAlternativeCandidateRefs(db, blobs, scope.ownerId, baseline, new Set([pictureBlobDigest]), rejectedDigests);
      const targetLabel = formatMediaRefTarget(pictureRef);
      const windowLabel = `[${sourceWindow.startMs}ms, ${sourceWindow.endMs}ms)`;
      const suggestedTimeMs = suggestWindowSampleTimeMs(sourceWindow, pictureVisualAuthConstraint);
      const pictureBlobId = "blobId" in pictureRef && typeof pictureRef.blobId === "string" && pictureRef.blobId.trim()
        ? pictureRef.blobId.trim()
        : undefined;
      const pictureRevisionId = "revisionId" in pictureRef && typeof pictureRef.revisionId === "string" && pictureRef.revisionId.trim()
        ? pictureRef.revisionId.trim()
        : undefined;
      const pictureArtifactId = "artifactId" in pictureRef && typeof pictureRef.artifactId === "string" && pictureRef.artifactId.trim()
        ? pictureRef.artifactId.trim()
        : undefined;
      const isPlainBlob = Boolean(pictureBlobId) && !pictureRevisionId && !pictureArtifactId;
      const inspectHint = suggestedTimeMs !== null
        ? isPlainBlob && pictureBlobId
          ? `调用 inspect_shot_candidates（plannedSegments: [{ blobId: ${JSON.stringify(pictureBlobId)}, startMs: ${sourceWindow.startMs}, durationMs: ${sourceWindow.endMs - sourceWindow.startMs} }]，疑点时刻 ${suggestedTimeMs}ms）核验`
          : `调用 read_artifact（frameTimesMs: [${suggestedTimeMs}]，疑点时刻 ${suggestedTimeMs}ms）核验`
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

  const paidReplenishmentAllowed = !videoGate.forbidsExtraPaid && !options.activeContinuation;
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
      throw new AgentToolError("INVALID_INPUT", `渲染前选镜核验未通过：${detail}。${nextStep}`);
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
): {
  visualAuthorized: boolean;
  restricted: boolean;
  ambiguousTime: boolean;
  allowedTimesMs: number[];
  allowedRangesMs: TimeRangeMs[];
  mentionedVersions: number[];
  sourceUserText: string;
} {
  const source = getMessageRow(db, activeContinuation.owner_id, activeContinuation.source_message_id);
  if (
    !source
    || source.owner_id !== context.actorId
    || source.conversation_id !== context.conversationId
    || source.role !== "user"
  ) {
    return {
      visualAuthorized: false,
      restricted: true,
      ambiguousTime: false,
      allowedTimesMs: [],
      allowedRangesMs: [],
      mentionedVersions: [],
      sourceUserText: "",
    };
  }
  const versionEvidence = loadConversationVersionEvidenceIfNeeded(
    db,
    {
      ownerId: activeContinuation.owner_id,
      conversationId: activeContinuation.conversation_id,
      workId: activeContinuation.work_id,
    },
    source.text,
  );
  const gate = assessMediaReadIntent(source.text, "video", versionEvidence);
  const candGate = assessCandidateReviewIntent(source.text);
  const restricted = gate.restricted || candGate.restricted;
  // 续剪严格沿用旧 read 语义：仅认源用户消息中明确且无歧义的查看授权，绝不借普通续剪或候选词放宽。
  const visualAuthorized = !restricted && !gate.ambiguousTime && gate.requested;
  return {
    visualAuthorized,
    restricted,
    ambiguousTime: gate.ambiguousTime,
    allowedTimesMs: gate.allowedTimesMs,
    allowedRangesMs: gate.allowedRangesMs,
    mentionedVersions: gate.mentionedVersions,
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
  if (auth.mentionedVersions.length > 0 && !auth.mentionedVersions.includes(revision.revisionNumber)) {
    throw new AgentToolError(
      "INVALID_INPUT",
      `源委托明确限定版本 v${auth.mentionedVersions.join("/v")}，当前读取目标为 v${revision.revisionNumber}，已拒绝外发画面。`,
    );
  }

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
    const { facts } = await probeVideoFileCached(blobs, blob.digest, file, {
      ...(forceRefreshApplied ? { forceRefresh: true } : {}),
      ...(signal ? { signal } : {}),
    });
    const hasPointConstraint = auth.allowedTimesMs.length > 0;
    const hasRangeConstraint = auth.allowedRangesMs.length > 0;
    const timeAllowed = (t: number): boolean =>
      auth.allowedTimesMs.includes(t)
      || auth.allowedRangesMs.some(r => t >= r.startMs && t <= r.endMs);

    if (hasPointConstraint && !hasRangeConstraint && !frameTimesMs?.length) {
      throw new AgentToolError("INVALID_INPUT", "源委托仅授权查看指定时间点，请通过 frameTimesMs 精确指定允许时刻，严禁自动全片抽帧。");
    }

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
      if ((hasPointConstraint || hasRangeConstraint) && frameTimesMs.some(t => !timeAllowed(t))) {
        throw new AgentToolError("INVALID_INPUT", "请求的 frameTimesMs 超出源委托明确授权的时间点或区间。");
      }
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
          sampled.push({
            timeMs: t,
            role: "explicit",
            reason: "授权续剪指定时刻（复用当前上下文）",
            frameDigest: sha256Hex(`${blob.digest}:${t}`).slice(0, 16),
            width: 0,
            height: 0,
            bytes: 0,
          });
          blocks.push({ type: "text", text: `t=${t}ms（已在本轮当前上下文展示，直接复用）` });
          continue;
        }
        const compact = await compressLowResJpeg(raw, "image/jpeg");
        const frameDigest = sha256Hex(Buffer.from(compact.dataBase64, "base64")).slice(0, 16);
        sampled.push({
          timeMs: t,
          role: "explicit",
          reason: "授权续剪指定时刻",
          frameDigest,
          width: compact.width,
          height: compact.height,
          bytes: compact.bytes,
        });
        const imgBlock = { type: "image" as const, data: compact.dataBase64, mimeType: compact.mimeType };
        emittedVisualEvidence.push({
          k: key,
          d: shotImageBlockDigest(imgBlock),
        });
        blocks.push({ type: "text", text: `t=${t}ms` });
        blocks.push(imgBlock);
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
    const sampled: SampledKeyframeReceiptEntry[] = payload.frames.map(f => ({
      timeMs: f.timeMs,
      role: f.role,
      reason: f.reason,
      frameDigest: f.frameDigest,
      width: f.width,
      height: f.height,
      bytes: f.bytes,
    }));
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
      deduplicatedCount: payload.plan.deduplicatedCount,
      suspectCount: payload.plan.suspectCount,
      durationMs: facts.videoDurationMs,
      hasAudio: facts.hasAudio,
      activeContinuation,
    });
    const blocks: ShotToolContentBlock[] = [{
      type: "text",
      text: `[授权续剪去重低清关键帧 receipt=${receipt.receiptId} rev=${revision.revisionId} digest=${blob.digest.slice(0, 12)} sampled=${sampled.map(f => f.timeMs).join(",")}ms dedup=${payload.plan.deduplicatedCount}]`,
    }];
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
      if (canDedupKey(key)) {
        blocks.push({ type: "text", text: `t=${frame.timeMs}ms（${frame.role}：已在本轮当前上下文展示，直接复用）` });
      } else {
        const imgBlock = { type: "image" as const, data: frame.dataBase64, mimeType: frame.mimeType };
        emittedVisualEvidence.push({
          k: key,
          d: shotImageBlockDigest(imgBlock),
        });
        blocks.push({ type: "text", text: `t=${frame.timeMs}ms（${frame.role}：${frame.reason}）` });
        blocks.push(imgBlock);
      }
    }
    return { receipt, blocks, emittedVisualEvidence, forceRefreshApplied };
  }

  return null;
}
