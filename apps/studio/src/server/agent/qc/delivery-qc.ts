import { spawn } from "node:child_process";
import type {
  OperationSpec,
  RenderParameters,
  SubtitleCue,
  SubtitleTrack,
  TimedDataCard,
} from "../../../shared/agent/generated/contracts.js";
import type { AgentDatabase } from "../db.js";
import { stmt } from "../db.js";
import { AgentToolError } from "../errors.js";
import {
  createAbortError,
  createExecutionSignal,
  LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
  LOCAL_AV_MEDIA_FORMATS,
  runInMediaLane,
} from "../local-media-scheduler.js";
import {
  parseBlackIntervals,
  parseSilenceIntervals,
  type SignalInterval,
  type VideoFileFacts,
} from "../media-probe.js";
import {
  aggregateExplicitCutConstraints,
  type ExplicitCutConstraints,
} from "../cut-point-constraints.js";
import { timeAnchorsSourceSpanMs } from "../finishing-transforms.js";
import { operationsFor, snapshotFor, type OperationRow, type RunRow } from "../production-store.js";
import {
  findFinalOutputOperationSpec,
  resolveCanonicalRenderOperation,
  type SnapshotOperation,
} from "../run-output-locator.js";
import { grayFrameMad } from "../director/cut-boundaries.js";
import {
  compareVisualFingerprints,
  DEFAULT_VISUAL_REPEAT_THRESHOLDS,
  extractVisualBandFingerprint,
  isTexturedVisualFingerprint,
  matchVisualFingerprintSequences,
  segmentVisualFingerprintsIntoSubShots,
  type VisualBandFingerprint,
  type VisualSubShotSegment,
} from "../director/visual-fingerprint.js";
import { resolveActiveDecisionByScope } from "../director/shot-evidence-scope.js";
import type { DirectorShotDecisionMemory } from "../director/work-memory.js";
import {
  resolveTurnEffectiveInstructionFacts,
  type ResolveTurnEffectiveInstructionFactsOptions,
} from "../director/turn-work-scope.js";
import { resolveRequestMediaOutboundPolicy } from "../media-outbound-gateway.js";
import {
  buildInstructionFacts,
  resolveEffectiveInstructionFacts,
  type EffectiveInstructionFacts,
  type InstructionFactScopeTarget,
} from "../instruction-facts.js";
import {
  evaluateLipSyncUserTexts,
  sanitizePersistedMouthRoi,
  type PersistedLipMouthRoi,
  type PersistedLipSyncAudit,
  type PersistedLipSyncSegmentAudit,
} from "../lip-contract.js";
import { canonicalizeSpeechForCalibration } from "../speech-subtitle-calibration.js";
import { frame } from "../cut-clock.js";
import { requestedEffects, verifiedCoverage, type EffectVerification } from "./effect-verification.js";
import { digestOf } from "../util.js";

// 交付前真实成片解码回看、缺陷定位、用户约束（保原声/手工锁点/禁外发）与同因无进展判定。
// 所有检测均基于真实解码字节、冻结时间线与已存字幕/文稿，绝不凭文件名或占位符猜测合格。

export type DeliveryQcDefectCode =
  | "decode_failed"
  | "corrupted_frame"
  | "black_frame"
  | "frozen_frame"
  | "jump_cut"
  | "flash_tail"
  | "repeated_visual"
  | "av_sync_drift"
  | "lip_sync_risk"
  | "effect_coverage"
  | "lip_sync_visual_review"
  | "subtitle_number_mismatch"
  | "subtitle_text_defect"
  | "subtitle_timing_defect"
  | "subtitle_burnin_missing"
  | "subtitle_out_of_bounds"
  | "data_card_number_mismatch"
  | "music_missing"
  | "music_clipping"
  | "music_drowning_voice"
  | "audio_all_silent"
  | "audio_silence_gap"
  | "original_audio_muted"
  | "subject_identity_review";

export interface DeliveryQcSpeechWord {
  startMs: number;
  endMs: number;
  text?: string;
}

export interface DeliveryQcLipSyncTarget {
  segmentIndex: number;
  startMs: number;
  endMs: number;
  status: PersistedLipSyncSegmentAudit["status"] | "uncovered" | "missing_receipt";
  mouthRoi?: PersistedLipMouthRoi;
  mouthRoiMissing?: boolean;
  voicedTimeMs: number | null;
  silentTimeMs: number | null;
  voicedWindows: TimeRangeMs[];
  silentWindows: TimeRangeMs[];
  requiresSilentFrame: boolean;
  blockedByFrameWindow?: boolean;
  localMouthVoicedVsSilentMad?: number | null;
  localMouthVoicedDynamicMad?: number | null;
  localMouthCorrupted?: boolean;
  localVoicedAudioRms?: number | null;
  localSilentAudioRms?: number | null;
}

export interface DeliveryQcLipSyncAudit {
  active: boolean;
  explicitlyRequested: boolean;
  receiptPresent: boolean;
  receiptAuthorized: boolean;
  status:
    | "ready_for_visual_review"
    | "local_only_no_visual_auth"
    | "missing_or_unenabled"
    | "mouth_roi_missing"
    | "fallback_or_partial"
    | "coverage_gap"
    | "technical_unverified"
    | "local_mouth_defect"
    | "blocked_by_frame_window";
  canVerifyWithFrames: boolean;
  totalSegments: number;
  appliedSegments: number;
  fallbackRanges: TimeRangeMs[];
  uncoveredRanges: TimeRangeMs[];
  targets: DeliveryQcLipSyncTarget[];
  disclosureNote: string;
}

export type DeliveryQcConfidence = "high" | "medium" | "low";

export type DeliveryQcFixability =
  | "free_patch"
  | "visual_review_needed"
  | "blocked_by_user_constraint"
  | "requires_user_confirmation";

export interface DeliveryQcDefect {
  code: DeliveryQcDefectCode;
  severity: "blocking" | "warning";
  confidence: DeliveryQcConfidence;
  fixability: DeliveryQcFixability;
  startMs: number;
  endMs: number;
  shotIndex?: number;
  segmentId?: string;
  message: string;
  evidence: string;
  suggestedAction?: string;
  blockedReason?: string;
}

export type DeliveryQcUnverifiedItem =
  | "subject_identity"
  | "lip_sync_visual"
  | "audio_phoneme_audit"
  | "subtitle_visual_ocr"
  | "visual_semantics";

export interface DeliveryQcUnverifiedCheck {
  item: DeliveryQcUnverifiedItem;
  reason: string;
}

export interface TimeRangeMs {
  startMs: number;
  endMs: number;
}

export interface DeliveryQcLockedRange {
  startMs: number;
  endMs: number;
  reason: string;
}

export interface DeliveryQcLockedSourceCut {
  shotIndex: number | null;
  sourceStartMs: number;
  sourceEndMs: number;
  /** 可选源素材内容摘要（来自 director_work_memory.shotDecisions.digest），存在时精确绑定同源素材与源窗。 */
  sourceBlobDigest?: string;
  reason: string;
}

export interface DeliveryQcLockedSourceDigest {
  digest: string;
  shotLabel?: string;
  reason: string;
}

export interface DeliveryQcLockConstraints {
  lockAllSegments?: boolean;
  lockedShotIndices: readonly number[];
  lockedRangesMs: readonly DeliveryQcLockedRange[];
  lockedSourceCuts?: readonly DeliveryQcLockedSourceCut[];
  /** 来自结构化锁源（显式锁点或 director_work_memory.shotDecisions[lockCut=true]）的整源素材锁。 */
  lockedSourceDigests?: readonly DeliveryQcLockedSourceDigest[];
  lockedSegmentIds: readonly string[];
}

export interface StructuredDeliveryQcLockInput {
  lockAllSegments?: boolean;
  lockedShotIndices?: readonly number[];
  lockedSegmentIds?: readonly string[];
  lockedRangesMs?: readonly DeliveryQcLockedRange[];
  lockedSourceCuts?: readonly DeliveryQcLockedSourceCut[];
  lockedSourceDigests?: readonly DeliveryQcLockedSourceDigest[];
}

export interface DeliveryQcConstraints {
  visualFramesAllowed: boolean;
  transcriptAllowed: boolean;
  outboundRestricted: boolean;
  explicitVisualReviewRequested: boolean;
  /** 冻结操作中明确请求口型的标记，独立于执行授权和生成结果。 */
  explicitLipSyncRequested?: boolean;
  /** 复用 lip-contract 返回的口型拒止说明（如有）。 */
  lipSyncBlockedReason?: string;
  ambiguousVisualTime: boolean;
  allowedFrameTimesMs: number[];
  allowedFrameRangesMs: TimeRangeMs[];
  forbidsLocalCheck: boolean;
  watchOnly: boolean;
  confirmFirst: boolean;
  preserveOriginalAudio: boolean;
  /** 消费自统一指令事实的禁字幕约束（含同轮前序收紧）。 */
  forbidsSubtitles?: boolean;
  /** 消费自统一指令事实的坏行/冲突熔断标记（为 true 时禁止外发、禁止局改且绝不标已验证）。 */
  factsCorrupt?: boolean;
  lockAllSegments?: boolean;
  lockedShotIndices: number[];
  lockedRangesMs: DeliveryQcLockedRange[];
  lockedSourceCuts?: DeliveryQcLockedSourceCut[];
  lockedSourceDigests?: DeliveryQcLockedSourceDigest[];
  lockedSegmentIds: string[];
  reason: string;
}

export interface DeliveryQcVerificationBoundary {
  decodedLocally: boolean;
  framesSentToModel: boolean;
  inspectedFrameTimesMs: number[];
  audioAuditedByModel: false;
  lipSyncCertified: false;
  canClaimFullyVerified: boolean;
  note: string;
}

export interface DeliveryQcIdentityReviewTarget {
  shotIndex?: number;
  segmentId?: string;
  startMs: number;
  endMs: number;
  representativeTimeMs: number;
  isLast?: boolean;
  blockedByFrameWindow?: boolean;
}

export interface DeliveryQcReport {
  version: 1;
  checkedAt: string;
  runId: string;
  durationMs: number;
  defects: DeliveryQcDefect[];
  actionableDefects: DeliveryQcDefect[];
  blockedDefects: DeliveryQcDefect[];
  defectSignature: string;
  unverifiedChecks: DeliveryQcUnverifiedCheck[];
  verificationBoundary: DeliveryQcVerificationBoundary;
  suggestedInspectTimesMs: number[];
  identityReviewTargets?: DeliveryQcIdentityReviewTarget[];
  lipSyncAudit?: DeliveryQcLipSyncAudit;
  summary: string;
}

export interface DeliveryQcTimelineSegment {
  shotIndex: number;
  segmentId: string;
  /** 历史无自定义 segmentIds 时的兼容标识（如旧版 seg-N）；仅在未显式指定 segmentIds 时填充。 */
  legacySegmentIds?: readonly string[];
  kind: "video" | "image";
  timelineStartMs: number;
  timelineEndMs: number;
  durationMs: number;
  inputSlot: number;
  sourceStartMs: number;
  sourceEndMs?: number;
  sourceBlobDigest?: string;
  originalGain: number;
  sourceHasAudio?: boolean;
}

export interface DeliveryQcExpectedTextSource {
  kind: "dub_text" | "approved_script" | "user_prompt";
  text: string;
}

export interface InspectDecodedFinalCutInput {
  filePath: string;
  runId: string;
  facts: VideoFileFacts;
  blackIntervals: readonly SignalInterval[];
  silenceIntervals: readonly SignalInterval[];
  allSilent: boolean;
  expectAudio: boolean;
  expectAudibleAudio?: boolean;
  audioDurationDriftMs?: number;
  timelineSegments?: readonly DeliveryQcTimelineSegment[];
  subtitles?: {
    mode: "soft" | "burn_in";
    cues: readonly SubtitleCue[];
    approvedOrManual?: boolean;
    layoutIssueMessages?: readonly string[];
  };
  dataCards?: readonly TimedDataCard[];
  music?: {
    gain: number;
    windows?: readonly { startMs: number; durationMs: number }[];
    duckingDb?: number;
  };
  narration?: {
    timelineStartMs: number;
    gain: number;
    durationMs?: number;
  };
  expectedTexts?: readonly DeliveryQcExpectedTextSource[];
  /** 来自 finishing_qc.lipSync 的实际口型执行回执（含实际像素 mouthRoi）。 */
  lipSync?: PersistedLipSyncAudit;
  effectParameters?: Extract<RenderParameters, { assembly: "mixed_concat" }>;
  effectVerification?: EffectVerification;
  /** 可用词界（优先来自配音 dub.boundaries 叠加 timelineStartMs，其次来自字幕轨 words）。 */
  speechWords?: readonly DeliveryQcSpeechWord[];
  constraints: DeliveryQcConstraints;
  hasReferenceVisuals?: boolean;
  ffmpegPath?: string;
  signal?: AbortSignal;
}

const QC_FFMPEG_TIMEOUT_MS = 90_000;
export const MAX_QC_INSPECT_FRAMES = 6;
const SAMPLE_W = 64;
const SAMPLE_H = 36;
const SAMPLE_FRAME_BYTES = SAMPLE_W * SAMPLE_H * 3;
const AUDIO_BUCKET_MS = 250;
const AUDIO_SAMPLE_RATE = 8000;
const AUDIO_BUCKET_SAMPLES = Math.round((AUDIO_SAMPLE_RATE * AUDIO_BUCKET_MS) / 1000);
// 立体声 s16le（2 声道 × 2 字节 = 4 字节/采样点），避免 -ac 1 混音衰减 0.707 掩盖真实 0dBFS 削波峰值。
const AUDIO_BUCKET_BYTES = AUDIO_BUCKET_SAMPLES * 4;

const GARBLED_SUBTITLE_RE =
  /(?:\?\?\?|undefined|NaN|\[TODO\]|\[PLACEHOLDER\]|占位字幕|测试字幕占位)/iu;

function resolveCanonicalSourceBlobDigest(
  db: AgentDatabase,
  decision: Pick<DirectorShotDecisionMemory, "digest" | "blobId" | "artifactId" | "revisionId">,
): string | null {
  if (typeof decision.blobId === "string" && decision.blobId.trim()) {
    const hasBlobs = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'production_blobs'").get(),
    );
    if (hasBlobs) {
      const row = stmt(db, "SELECT digest FROM production_blobs WHERE id = ?").get(decision.blobId.trim()) as { digest: string } | undefined;
      if (row?.digest) return row.digest;
    }
  }
  if (typeof decision.artifactId === "string" && decision.artifactId.trim() && typeof decision.revisionId === "string" && decision.revisionId.trim()) {
    const hasRevs = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'artifact_revisions'").get(),
    );
    if (hasRevs) {
      const rev = stmt(db, "SELECT content_json FROM artifact_revisions WHERE artifact_id = ? AND id = ?")
        .get(decision.artifactId.trim(), decision.revisionId.trim()) as { content_json: string } | undefined;
      if (rev) {
        try {
          const parsed = JSON.parse(rev.content_json) as { format?: unknown; blobId?: unknown };
          if (parsed.format === "media" && typeof parsed.blobId === "string" && parsed.blobId) {
            const blob = stmt(db, "SELECT digest FROM production_blobs WHERE id = ?").get(parsed.blobId) as { digest: string } | undefined;
            if (blob?.digest) return blob.digest;
          }
        } catch {
          // 修订内容解析失败时回退到 decision.digest 本身，绝不吞掉已落库锁点。
        }
      }
    }
  }
  return typeof decision.digest === "string" && decision.digest.trim() ? decision.digest.trim() : null;
}

/**
 * 直接从纯结构化锁源构建 DeliveryQcLockConstraints（零聊天文本正则）：
 * 1) 显式传入锁点（lockAllSegments / lockedShotIndices / lockedSegmentIds / lockedRangesMs / lockedSourceCuts / lockedSourceDigests）；
 * 2) director_work_memory 中 shotDecisions 标记 lockCut: true 的当前有效已落库镜头/源窗；
 * 3) edit_jobs / edit_decisions 中的工作台 UI 手工锁定段与 mustKeep 区间。
 * 持久表存在但 JSON 损坏时严格 fail-closed 抛错，绝不吞错放宽锁点保护。
 */
export function buildStructuredDeliveryQcLockConstraints(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string; workId: string },
  explicitLocks?: StructuredDeliveryQcLockInput,
): DeliveryQcLockConstraints {
  let lockAllSegments = Boolean(explicitLocks?.lockAllSegments);
  const lockedShotSet = new Set<number>();
  const lockedSegmentIdSet = new Set<string>();
  const lockedRangesMs: DeliveryQcLockedRange[] = [];
  const lockedSourceCuts: DeliveryQcLockedSourceCut[] = [];
  const lockedSourceDigests: DeliveryQcLockedSourceDigest[] = [];

  for (const idx of explicitLocks?.lockedShotIndices ?? []) {
    if (Number.isInteger(idx) && idx >= 1) lockedShotSet.add(idx);
  }
  for (const id of explicitLocks?.lockedSegmentIds ?? []) {
    if (typeof id === "string" && id.trim()) lockedSegmentIdSet.add(id.trim());
  }
  for (const r of explicitLocks?.lockedRangesMs ?? []) {
    if (Number.isFinite(r.startMs) && Number.isFinite(r.endMs) && r.startMs >= 0 && r.endMs > r.startMs) {
      lockedRangesMs.push({ startMs: r.startMs, endMs: r.endMs, reason: r.reason });
    }
  }
  for (const cut of explicitLocks?.lockedSourceCuts ?? []) {
    if (Number.isFinite(cut.sourceStartMs) && Number.isFinite(cut.sourceEndMs) && cut.sourceStartMs >= 0 && cut.sourceEndMs > cut.sourceStartMs) {
      lockedSourceCuts.push({
        shotIndex: cut.shotIndex,
        sourceStartMs: cut.sourceStartMs,
        sourceEndMs: cut.sourceEndMs,
        ...(cut.sourceBlobDigest ? { sourceBlobDigest: cut.sourceBlobDigest } : {}),
        reason: cut.reason,
      });
    }
  }
  for (const item of explicitLocks?.lockedSourceDigests ?? []) {
    if (typeof item.digest === "string" && item.digest.trim()) {
      lockedSourceDigests.push({
        digest: item.digest.trim(),
        ...(item.shotLabel ? { shotLabel: item.shotLabel } : {}),
        reason: item.reason,
      });
    }
  }

  // 读取同作品 director_work_memory.shotDecisions 中有效裁决且标记 lockCut: true 的持久镜头/源窗锁。
  const hasWorkMemoryTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'director_work_memory'").get(),
  );
  if (hasWorkMemoryTable) {
    const memRow = stmt(db, `
      SELECT memory_json FROM director_work_memory
      WHERE work_id = ? AND owner_id = ? AND conversation_id = ?
    `).get(scope.workId, scope.ownerId, scope.conversationId) as { memory_json: string } | undefined;
    if (memRow) {
      let parsedMem: unknown;
      try {
        parsedMem = JSON.parse(memRow.memory_json);
      } catch {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", "作品创作记忆（director_work_memory）JSON 损坏，无法核实持久锁点边界，已拒绝放宽锁定保护。");
      }
      if (!parsedMem || typeof parsedMem !== "object" || Array.isArray(parsedMem)) {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", "作品创作记忆（director_work_memory）格式无效，无法核实持久锁点边界，已拒绝放宽锁定保护。");
      }
      const rawDecisions = (parsedMem as { shotDecisions?: unknown }).shotDecisions;
      if (rawDecisions !== undefined && !Array.isArray(rawDecisions)) {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", "作品创作记忆（director_work_memory.shotDecisions）格式无效，无法核实持久锁点边界，已拒绝放宽锁定保护。");
      }
      if (Array.isArray(rawDecisions) && rawDecisions.length > 0) {
        const validDecisions = rawDecisions.filter(
          (item): item is DirectorShotDecisionMemory =>
            Boolean(item && typeof item === "object" && !Array.isArray(item) && typeof (item as { digest?: unknown }).digest === "string"),
        );
        const { activeByScope } = resolveActiveDecisionByScope(validDecisions);
        for (const entry of activeByScope.values()) {
          const decision = entry.decision;
          if (decision.verdict !== "selected" || decision.lockCut !== true) continue;
          const label = typeof decision.shotLabel === "string" && decision.shotLabel.trim()
            ? decision.shotLabel.trim()
            : "已锁镜头";
          const reason = `作品记忆持久锁（${label}）`;
          const canonicalDigest = resolveCanonicalSourceBlobDigest(db, decision);
          const hasWindow =
            typeof decision.startMs === "number"
            && typeof decision.endMs === "number"
            && Number.isFinite(decision.startMs)
            && Number.isFinite(decision.endMs)
            && decision.startMs >= 0
            && decision.endMs > decision.startMs;
          if (hasWindow) {
            lockedSourceCuts.push({
              shotIndex: null,
              sourceStartMs: decision.startMs!,
              sourceEndMs: decision.endMs!,
              ...(canonicalDigest ? { sourceBlobDigest: canonicalDigest } : {}),
              reason,
            });
          } else if (canonicalDigest) {
            lockedSourceDigests.push({
              digest: canonicalDigest,
              shotLabel: label,
              reason,
            });
          }
        }
      }
    }
  }

  // 继承同作品最近 edit_jobs / edit_decisions 中的工作台手工锁定段（locked / requiredRange）与 mustKeep 必留约束；
  // 仅在历史旧库尚未建表时跳过；表存在而存储 JSON 损坏时严格 fail-closed 抛错，绝不吞错放宽锁点保护。
  const hasEditJobsTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'edit_jobs'").get(),
  );
  if (hasEditJobsTable) {
    const jobRow = stmt(db, `
      SELECT id, job_json, constraints_json FROM edit_jobs
      WHERE owner_id = ? AND conversation_id = ? AND work_id = ?
        AND state NOT IN ('failed', 'cancelled')
      ORDER BY rowid DESC LIMIT 1
    `).get(scope.ownerId, scope.conversationId, scope.workId) as {
      id: string;
      job_json: string;
      constraints_json: string;
    } | undefined;
    if (jobRow) {
      let parsedJob: unknown;
      let parsedConstraints: unknown;
      try {
        parsedJob = JSON.parse(jobRow.job_json);
        parsedConstraints = JSON.parse(jobRow.constraints_json);
      } catch {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", "作品剪辑锁点记录（edit_jobs）JSON 损坏，无法核实手工锁点边界，已拒绝放宽锁定保护。");
      }
      if (!parsedJob || typeof parsedJob !== "object" || Array.isArray(parsedJob) || !Array.isArray(parsedConstraints)) {
        throw new AgentToolError("TARGET_SCOPE_MISMATCH", "作品剪辑锁点记录（edit_jobs）格式无效，无法核实手工锁点边界，已拒绝放宽锁定保护。");
      }
      const hasEditDecisionsTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'edit_decisions'").get(),
      );
      let decisionObj: {
        order?: unknown;
        items?: unknown;
      } | undefined;
      if (hasEditDecisionsTable) {
        const decRow = stmt(db, `
          SELECT decision_json FROM edit_decisions
          WHERE job_id = ?
          ORDER BY version DESC LIMIT 1
        `).get(jobRow.id) as { decision_json: string } | undefined;
        if (decRow) {
          let parsedDec: unknown;
          try {
            parsedDec = JSON.parse(decRow.decision_json);
          } catch {
            throw new AgentToolError("TARGET_SCOPE_MISMATCH", "作品选段锁点记录（edit_decisions）JSON 损坏，无法核实手工锁点边界，已拒绝放宽锁定保护。");
          }
          if (!parsedDec || typeof parsedDec !== "object" || Array.isArray(parsedDec)) {
            throw new AgentToolError("TARGET_SCOPE_MISMATCH", "作品选段锁点记录（edit_decisions）格式无效，无法核实手工锁点边界，已拒绝放宽锁定保护。");
          }
          decisionObj = parsedDec as { order?: unknown; items?: unknown };
        }
      }
      const jobDecision = (parsedJob as { decision?: { order?: unknown; items?: unknown } }).decision;
      const effectiveDecision = decisionObj ?? jobDecision;
      if (effectiveDecision) {
        if (!Array.isArray(effectiveDecision.items) || !Array.isArray(effectiveDecision.order)) {
          throw new AgentToolError("TARGET_SCOPE_MISMATCH", "作品选段决策结构缺失 items/order，无法核实手工锁点边界，已拒绝放宽锁定保护。");
        }
        const items = effectiveDecision.items as Array<{
          id: string;
          startMs: number;
          endMs: number;
          locked?: boolean;
          requiredRange?: boolean;
        }>;
        const order = effectiveDecision.order as string[];
        const byId = new Map(items.map(item => [item.id, item]));
        let cursorMs = 0;
        for (const id of order) {
          const item = byId.get(id);
          if (!item) continue;
          const dur = Math.max(0, item.endMs - item.startMs);
          if (item.locked || item.requiredRange) {
            lockedSegmentIdSet.add(item.id);
            lockedRangesMs.push({
              startMs: cursorMs,
              endMs: cursorMs + dur,
              reason: item.locked ? "工作台手工锁定片段" : "工作台必留片段",
            });
          }
          cursorMs += dur;
        }
      }
      // 同步纳入 edit_jobs.constraints_json（mustKeep 区间：同时绑定时间轴区间与具名 slot 对应源片区间）
      const jobSources = Array.isArray((parsedJob as { sources?: unknown }).sources)
        ? ((parsedJob as { sources: Array<{ blobId?: unknown; digest?: unknown; ref?: { artifactId?: unknown; revisionId?: unknown } }> }).sources)
        : [];
      for (const rawRange of parsedConstraints as Array<{ slot?: unknown; startMs?: unknown; endMs?: unknown }>) {
        if (
          rawRange
          && typeof rawRange === "object"
          && typeof rawRange.startMs === "number"
          && typeof rawRange.endMs === "number"
          && rawRange.endMs > rawRange.startMs
        ) {
          lockedRangesMs.push({
            startMs: rawRange.startMs,
            endMs: rawRange.endMs,
            reason: "工作台必留区间约束",
          });
          if (typeof rawRange.slot === "number" && Number.isInteger(rawRange.slot) && rawRange.slot >= 0) {
            const src = jobSources[rawRange.slot];
            let sourceDigest = typeof src?.digest === "string" && src.digest.trim() ? src.digest.trim() : undefined;
            if (!sourceDigest && typeof src?.blobId === "string" && src.blobId.trim()) {
              const bRow = stmt(db, "SELECT digest FROM production_blobs WHERE id = ?").get(src.blobId.trim()) as { digest: string } | undefined;
              sourceDigest = bRow?.digest;
            }
            if (sourceDigest) {
              lockedSourceCuts.push({
                shotIndex: null,
                sourceStartMs: rawRange.startMs,
                sourceEndMs: rawRange.endMs,
                sourceBlobDigest: sourceDigest,
                reason: "工作台必留源区间约束",
              });
            }
          }
        }
      }
    }
  }

  return {
    ...(lockAllSegments ? { lockAllSegments: true } : {}),
    lockedShotIndices: [...lockedShotSet].sort((a, b) => a - b),
    lockedRangesMs,
    ...(lockedSourceCuts.length > 0 ? { lockedSourceCuts } : {}),
    ...(lockedSourceDigests.length > 0 ? { lockedSourceDigests } : {}),
    lockedSegmentIds: [...lockedSegmentIdSet],
  };
}

/** 从统一冻结指令事实、源用户动态权限与同作品结构化锁源（显式锁点 + director_work_memory + edit_jobs）提取交付前 QC 权限、原声保护与物理锁点。 */
export function resolveDeliveryQcConstraints(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string; workId: string },
  sourceMessageText: string,
  options?: {
    cutConstraintTexts?: readonly string[];
    effectiveFacts?: EffectiveInstructionFacts;
    activeContinuation?: ResolveTurnEffectiveInstructionFactsOptions["activeContinuation"];
    requestId?: string;
    actionSourceMessageId?: string;
    targetScope?: InstructionFactScopeTarget;
    explicitLocks?: StructuredDeliveryQcLockInput;
    forbidsLocalCheck?: boolean;
    explicitVisualReviewRequested?: boolean;
  },
): DeliveryQcConstraints {
  let effectiveFacts = options?.effectiveFacts;
  let usedTurnFactsCutConstraints = Boolean(options?.effectiveFacts);
  if (!effectiveFacts && (options?.activeContinuation || options?.requestId)) {
    const turnRes = resolveTurnEffectiveInstructionFacts(
      db,
      { ownerId: scope.ownerId, conversationId: scope.conversationId },
      {
        ...(options.activeContinuation !== undefined ? { activeContinuation: options.activeContinuation } : {}),
        ...(options.requestId !== undefined ? { requestId: options.requestId } : {}),
        ...(options.actionSourceMessageId !== undefined ? { actionSourceMessageId: options.actionSourceMessageId } : {}),
        targetScope: options.targetScope ?? { workId: scope.workId },
      },
    );
    if (turnRes.scopeCorrupt) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "同轮源请求或作品归属记录冲突或损坏，无法核实交付质检切点边界。");
    }
    effectiveFacts = turnRes.facts;
    usedTurnFactsCutConstraints = true;
  }
  if (!effectiveFacts) {
    // 无 DB 冻结上下文（纯文本调用）时仍走同一套 instruction-facts 解析口径，彻底消除下游平行正则。
    const built = buildInstructionFacts(sourceMessageText);
    effectiveFacts = resolveEffectiveInstructionFacts([
      { text: sourceMessageText, instruction_facts_json: JSON.stringify(built), workId: scope.workId },
    ]);
  }

  const convRow = stmt(db, "SELECT 1 FROM conversations WHERE id = ? AND owner_id = ?")
    .get(scope.conversationId, scope.ownerId);
  const convPolicy = convRow
    ? resolveRequestMediaOutboundPolicy(db, {
        ownerId: scope.ownerId,
        conversationId: scope.conversationId,
      })
    : "allow_bound_model";
  const reqPolicy = convRow && options?.requestId
    ? (() => {
        const reqRow = stmt(db, "SELECT 1 FROM requests WHERE id = ? AND owner_id = ? AND conversation_id = ?")
          .get(options.requestId, scope.ownerId, scope.conversationId);
        return reqRow
          ? resolveRequestMediaOutboundPolicy(db, {
              ownerId: scope.ownerId,
              conversationId: scope.conversationId,
              requestId: options.requestId,
            })
          : "allow_bound_model";
      })()
    : "allow_bound_model";
  const policyLocalOnly = convPolicy === "local_only" || reqPolicy === "local_only";
  const factsCorrupt = effectiveFacts.factsCorrupt;
  const factsOutboundRestricted = effectiveFacts.outboundRestricted;
  const factsTranscriptOutboundRestricted = effectiveFacts.transcriptOutboundRestricted;
  const outboundRestricted = policyLocalOnly || factsCorrupt || factsOutboundRestricted;
  // 彻底移除旧聊天文本词表耦合：直接消费结构化媒体出站策略与统一有效事实。
  const forbidsLocalCheck = factsCorrupt || Boolean(options?.forbidsLocalCheck);
  const ambiguousVisualTime = false;
  const allowedFrameTimesMs: number[] = [];
  const allowedFrameRangesMs: TimeRangeMs[] = [];
  const visualFramesAllowed = !outboundRestricted && !forbidsLocalCheck;
  const explicitVisualReviewRequested = visualFramesAllowed && Boolean(options?.explicitVisualReviewRequested);
  const transcriptAllowed = !policyLocalOnly
    && !factsCorrupt
    && !factsTranscriptOutboundRestricted
    && !forbidsLocalCheck;
  const preserveOriginalAudio = effectiveFacts.preserveOriginalAudio;
  const forbidsSubtitles = effectiveFacts.subtitleDecision.forbidsSubtitles;
  const watchOnly = effectiveFacts.watchOnly;
  const confirmFirst = factsCorrupt
    || effectiveFacts.renderWaitKind !== "none"
    || effectiveFacts.explicitStopOrCancel
    || effectiveFacts.rawClipsOnly;
  // 直接复用 lip-contract.evaluateLipSyncUserTexts 作为唯一口型授权口径，严禁复制词表或另造判定。
  const lipDecision = evaluateLipSyncUserTexts([sourceMessageText]);
  const explicitLipSyncRequested = !factsCorrupt && !forbidsLocalCheck && lipDecision.authorized;
  const lipSyncBlockedReason = lipDecision.blockedReason;

  // 合并统一事实切点约束与结构化持久锁源（显式锁点 + director_work_memory[lockCut=true] + edit_jobs）。
  const cutConstraints = usedTurnFactsCutConstraints
    ? effectiveFacts.cutConstraints
    : options?.cutConstraintTexts?.length
      ? aggregateExplicitCutConstraints(options.cutConstraintTexts)
      : effectiveFacts.cutConstraints;
  const baseLocks = explicitCutConstraintsToLockConstraints(cutConstraints);
  const structuredLocks = buildStructuredDeliveryQcLockConstraints(db, scope, options?.explicitLocks);
  const lockAllSegments = Boolean(baseLocks.lockAllSegments || structuredLocks.lockAllSegments);
  const lockedShotSet = new Set<number>([...baseLocks.lockedShotIndices, ...structuredLocks.lockedShotIndices]);
  const lockedRangesMs: DeliveryQcLockedRange[] = [...baseLocks.lockedRangesMs, ...structuredLocks.lockedRangesMs];
  const lockedSourceCuts: DeliveryQcLockedSourceCut[] = [
    ...(baseLocks.lockedSourceCuts ?? []),
    ...(structuredLocks.lockedSourceCuts ?? []),
  ];
  const lockedSourceDigests: DeliveryQcLockedSourceDigest[] = [...(structuredLocks.lockedSourceDigests ?? [])];
  const lockedSegmentIds = [...new Set([...baseLocks.lockedSegmentIds, ...structuredLocks.lockedSegmentIds])];

  const reason = outboundRestricted
    ? "用户已限制仅本地处理或禁止外发画面，交付前仅执行本机解码核验。"
    : forbidsLocalCheck
      ? "用户已明确禁止检查该视频，交付前不执行本地自动检查，也不外发任何画面或转写。"
      : ambiguousVisualTime
        ? "原委托中的画面查看时间表述模糊，按安全策略禁止自动外发视频帧，仅执行本机解码核验。"
        : visualFramesAllowed
          ? "原委托已明确允许查看/核查画面，交付前可在允许清单与允许时码范围内抽取疑点帧供模型复核。"
          : "原委托未显式授权向模型外发画面帧，交付前仅执行本机解码核验，并如实披露未核视觉项。";

  return {
    visualFramesAllowed,
    transcriptAllowed,
    outboundRestricted,
    explicitVisualReviewRequested,
    explicitLipSyncRequested,
    ...(lipSyncBlockedReason ? { lipSyncBlockedReason } : {}),
    ambiguousVisualTime,
    allowedFrameTimesMs,
    allowedFrameRangesMs,
    forbidsLocalCheck,
    watchOnly,
    confirmFirst,
    preserveOriginalAudio,
    forbidsSubtitles,
    factsCorrupt,
    ...(lockAllSegments ? { lockAllSegments: true } : {}),
    lockedShotIndices: [...lockedShotSet].sort((a, b) => a - b),
    lockedRangesMs,
    ...(lockedSourceCuts.length > 0 ? { lockedSourceCuts } : {}),
    ...(lockedSourceDigests.length > 0 ? { lockedSourceDigests } : {}),
    lockedSegmentIds,
    reason,
  };
}

/** 将剪辑显式切点约束映射为统一锁点结构，供交付前 QC 与普通局改/重剪共用同一校验入口。 */
export function explicitCutConstraintsToLockConstraints(
  cutConstraints: ExplicitCutConstraints,
): DeliveryQcLockConstraints {
  const lockedSourceCuts: DeliveryQcLockedSourceCut[] = [
    ...cutConstraints.shotLocks.map(lock => ({
      shotIndex: lock.shotIndex,
      sourceStartMs: lock.sourceStartMs,
      sourceEndMs: lock.sourceEndMs,
      reason: lock.reason,
    })),
    ...cutConstraints.unscopedSourceRangesMs.map(r => ({
      shotIndex: null,
      sourceStartMs: r.startMs,
      sourceEndMs: r.endMs,
      reason: r.reason,
    })),
  ];
  return {
    ...(cutConstraints.lockAllSegments ? { lockAllSegments: true } : {}),
    lockedShotIndices: [...cutConstraints.lockedShotIndices],
    lockedRangesMs: cutConstraints.timelineLockedRangesMs.map(r => ({
      startMs: r.startMs,
      endMs: r.endMs,
      reason: r.reason,
    })),
    ...(lockedSourceCuts.length > 0 ? { lockedSourceCuts } : {}),
    lockedSegmentIds: [],
  };
}

export interface ExtractedNumberToken {
  raw: string;
  canonical: string;
  numericValue: number;
  unit: string;
}

interface AnchoredNumberToken extends ExtractedNumberToken {
  leftAnchor: string;
  rightAnchor: string;
}

const QC_BARE_SINGLE_ZH_RE = /^[零〇一二两三四五六七八九十]$/u;
const QC_IDIOM_RE = /^(?:一个|一起|一般|一下|一定|一直|一样|一点|一些|一切|一半|二次)$/u;

function extractClauseAnchor(text: string, idx: number, dir: "left" | "right"): string {
  const slice = dir === "left" ? text.slice(Math.max(0, idx - 24), idx) : text.slice(idx, Math.min(text.length, idx + 24));
  const parts = slice.split(/[，。！？；：,.!?;:、\r\n]/u);
  const clause = (dir === "left" ? parts[parts.length - 1] : parts[0]) ?? "";
  const cleaned = clause.toLowerCase().replace(/[^\p{Script=Han}a-z]/gu, "");
  return dir === "left" ? cleaned.slice(-6) : cleaned.slice(0, 4);
}

/** 复用 speech-subtitle-calibration 同一套带原文区间的时刻/正负/小数/单位解析，仅保留 QC 对孤立无单位单字汉字数量的保守过滤。 */
function extractAnchoredNumbers(text: string): AnchoredNumberToken[] {
  const { numberOccurrences } = canonicalizeSpeechForCalibration(text);
  const out: AnchoredNumberToken[] = [];
  for (const occ of numberOccurrences) {
    const rawWithUnit = text.slice(occ.rawStart, occ.unitRawEnd).trim();
    const rawPlusNext = text.slice(occ.rawStart, Math.min(text.length, occ.rawEnd + 1)).trim();
    if (QC_IDIOM_RE.test(rawWithUnit) || QC_IDIOM_RE.test(rawPlusNext)) continue;
    if (occ.unit === "" && QC_BARE_SINGLE_ZH_RE.test(occ.rawText)) continue;

    let numericValue: number;
    let canonical: string;
    if (occ.unit === "time") {
      const [hStr, mStr] = occ.canonical.split(":");
      numericValue = Number(hStr) * 60 + Number(mStr);
      canonical = occ.canonical;
    } else if (occ.unit === "%") {
      numericValue = Number(occ.canonical.slice(0, -1));
      canonical = `${numericValue}%`;
    } else if (occ.unit === "倍") {
      numericValue = Number(occ.canonical.slice(0, -1));
      canonical = `${numericValue}倍`;
    } else {
      numericValue = Number(occ.canonical);
      canonical = `${numericValue}${occ.unit}`;
    }
    if (!Number.isFinite(numericValue)) continue;

    out.push({
      raw: rawWithUnit || occ.rawText,
      canonical,
      numericValue,
      unit: occ.unit,
      leftAnchor: extractClauseAnchor(text, occ.rawStart, "left"),
      rightAnchor: extractClauseAnchor(text, occ.unitRawEnd, "right"),
    });
  }
  return out;
}

/** 提取文本中的时刻、数字与归一化单位（兼容阿拉伯与中文数字、10x/十倍、八点半=08:30≠8.5元），用于核对字幕/字卡与旁白一致性。 */
export function extractCanonicalNumbers(text: string): ExtractedNumberToken[] {
  return extractAnchoredNumbers(text).map(({ raw, canonical, numericValue, unit }) => ({
    raw,
    canonical,
    numericValue,
    unit,
  }));
}

function isQcNumberCompatible(a: ExtractedNumberToken, b: ExtractedNumberToken): boolean {
  if (a.unit === b.unit) return a.canonical === b.canonical;
  // 时刻与百分比严禁与无单位或其他单位兜底互通；其余单位仅在至少一侧缺单位且数值相等时兼容。
  if (a.unit === "time" || b.unit === "time" || a.unit === "%" || b.unit === "%") return false;
  if (a.unit !== "" && b.unit !== "") return false;
  return a.numericValue === b.numericValue;
}

function candidateAnchorsOf(tok: AnchoredNumberToken, extraLabel?: string): string[] {
  const anchors: string[] = [];
  const addLeftSuffixes = (s: string) => {
    for (let len = Math.min(6, s.length); len >= 2; len--) {
      const sub = s.slice(s.length - len);
      if (!anchors.includes(`L:${sub}`)) anchors.push(`L:${sub}`);
    }
  };
  addLeftSuffixes(tok.leftAnchor);
  if (extraLabel) {
    const clean = extraLabel.normalize("NFKC").toLowerCase().replace(/[^\p{Script=Han}a-z]/gu, "");
    addLeftSuffixes(clean.slice(-6));
  }
  for (let len = Math.min(4, tok.rightAnchor.length); len >= 2; len--) {
    const sub = tok.rightAnchor.slice(0, len);
    if (!anchors.includes(`R:${sub}`)) anchors.push(`R:${sub}`);
  }
  return anchors;
}

function buildUniqueAnchorIndex(refs: readonly AnchoredNumberToken[]): Map<string, AnchoredNumberToken> {
  const distinctValues = new Set(refs.map(r => `${r.unit}:${r.canonical}`));
  if (distinctValues.size < 2) return new Map();
  const buckets = new Map<string, AnchoredNumberToken[]>();
  for (const r of refs) {
    for (const key of candidateAnchorsOf(r)) {
      const list = buckets.get(key) ?? [];
      list.push(r);
      buckets.set(key, list);
    }
  }
  const unique = new Map<string, AnchoredNumberToken>();
  for (const [key, list] of buckets.entries()) {
    const first = list[0]!;
    if (list.every(item => isQcNumberCompatible(first, item))) {
      unique.set(key, first);
    }
  }
  return unique;
}

function findMismatchedQcNumbers(
  candidates: readonly AnchoredNumberToken[],
  refs: readonly AnchoredNumberToken[],
  uniqueAnchors: ReadonlyMap<string, AnchoredNumberToken>,
  extraLabel?: string,
): AnchoredNumberToken[] {
  const mismatched: AnchoredNumberToken[] = [];
  for (const cand of candidates) {
    if (!refs.some(r => isQcNumberCompatible(cand, r))) {
      mismatched.push(cand);
      continue;
    }
    if (uniqueAnchors.size === 0) continue;
    const matchedBindings: AnchoredNumberToken[] = [];
    for (const key of candidateAnchorsOf(cand, extraLabel)) {
      const bound = uniqueAnchors.get(key);
      if (bound) matchedBindings.push(bound);
    }
    if (matchedBindings.length > 0 && !matchedBindings.some(b => isQcNumberCompatible(cand, b))) {
      mismatched.push(cand);
    }
  }
  return mismatched;
}

interface SampledFrameMetrics {
  timeMs: number;
  meanR: number;
  meanG: number;
  meanB: number;
  meanLuma: number;
  lumaStd: number;
  greenDominanceRatio: number;
  magentaDominanceRatio: number;
  gray: Buffer;
  fingerprint: VisualBandFingerprint;
}

interface DecodedScanResult {
  frames: SampledFrameMetrics[];
  audioBuckets: Array<{ startMs: number; endMs: number; rms: number; peak: number; clippedRatio: number }>;
  fineAudioBuckets: Array<{ startMs: number; endMs: number; rms: number }>;
  freezeIntervals: SignalInterval[];
  extraBlackIntervals: SignalInterval[];
}

function parseFreezeIntervals(stderr: string, durationMs: number): SignalInterval[] {
  const intervals: SignalInterval[] = [];
  let pendingStart: number | null = null;
  for (const line of stderr.split(/\r?\n/)) {
    const startMatch = line.match(/freeze_start:\s*([0-9.]+)/);
    if (startMatch) {
      pendingStart = Math.round(Number(startMatch[1]) * 1000);
      continue;
    }
    const endMatch = line.match(/freeze_end:\s*([0-9.]+)/);
    if (endMatch && pendingStart !== null) {
      const endMs = Math.min(durationMs, Math.round(Number(endMatch[1]) * 1000));
      if (endMs > pendingStart) {
        intervals.push({ startMs: pendingStart, endMs, durationMs: endMs - pendingStart });
      }
      pendingStart = null;
    }
  }
  if (pendingStart !== null && durationMs > pendingStart) {
    intervals.push({ startMs: pendingStart, endMs: durationMs, durationMs: durationMs - pendingStart });
  }
  return intervals;
}

async function scanDecodedRgbFrames(
  filePath: string,
  durationMs: number,
  sampleFps: number,
  ffmpegPath: string,
  signal?: AbortSignal,
): Promise<SampledFrameMetrics[]> {
  return runInMediaLane("ffmpeg", async () => {
    const execScope = createExecutionSignal(signal, QC_FFMPEG_TIMEOUT_MS);
    const child = spawn(ffmpegPath, [
      "-nostdin",
      "-v", "error",
      ...LOCAL_AV_MEDIA_FORMATS,
      ...LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
      "-i", filePath,
      "-an",
      "-vf", `fps=${sampleFps},scale=${SAMPLE_W}:${SAMPLE_H}:flags=fast_bilinear,format=rgb24`,
      "-f", "rawvideo",
      "-pix_fmt", "rgb24",
      "pipe:1",
    ], { signal: execScope.signal, stdio: ["ignore", "pipe", "ignore"] });

    const closed = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });

    const frames: SampledFrameMetrics[] = [];
    let pending = Buffer.alloc(0);
    const pixelCount = SAMPLE_W * SAMPLE_H;

    const consumeFrame = (buf: Buffer, offset: number, frameIdx: number) => {
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumY = 0;
      let sumY2 = 0;
      let greenDom = 0;
      let magentaDom = 0;
      const gray = Buffer.allocUnsafe(pixelCount);
      for (let i = 0; i < pixelCount; i++) {
        const p = offset + i * 3;
        const r = buf[p]!;
        const g = buf[p + 1]!;
        const b = buf[p + 2]!;
        sumR += r;
        sumG += g;
        sumB += b;
        const y = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
        gray[i] = y;
        sumY += y;
        sumY2 += y * y;
        if (g >= 180 && g - Math.max(r, b) >= 85) greenDom += 1;
        if (r >= 180 && b >= 180 && Math.min(r, b) - g >= 85) magentaDom += 1;
      }
      const meanY = sumY / pixelCount;
      const variance = Math.max(0, sumY2 / pixelCount - meanY * meanY);
      const timeMs = Math.min(durationMs, Math.round((frameIdx * 1000) / sampleFps));
      const fingerprint = extractVisualBandFingerprint(
        buf.subarray(offset, offset + SAMPLE_FRAME_BYTES),
        SAMPLE_W,
        SAMPLE_H,
      );
      frames.push({
        timeMs,
        meanR: sumR / pixelCount,
        meanG: sumG / pixelCount,
        meanB: sumB / pixelCount,
        meanLuma: meanY,
        lumaStd: Math.sqrt(variance),
        greenDominanceRatio: greenDom / pixelCount,
        magentaDominanceRatio: magentaDom / pixelCount,
        gray,
        fingerprint,
      });
    };

    const readStdout = async () => {
      for await (const chunk of child.stdout) {
        pending = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
        let offset = 0;
        while (offset + SAMPLE_FRAME_BYTES <= pending.length) {
          consumeFrame(pending, offset, frames.length);
          offset += SAMPLE_FRAME_BYTES;
        }
        if (offset > 0) pending = pending.subarray(offset);
      }
    };

    try {
      const [code] = await Promise.all([closed, readStdout()]);
      if (signal?.aborted) throw createAbortError(signal);
      if (code !== 0) return [];
      return frames;
    } finally {
      execScope.cleanup();
    }
  }, signal);
}

const FINE_AUDIO_BUCKET_MS = 50;
const FINE_AUDIO_BUCKET_SAMPLES = Math.round((AUDIO_SAMPLE_RATE * FINE_AUDIO_BUCKET_MS) / 1000);

async function scanDecodedAudioBuckets(
  filePath: string,
  ffmpegPath: string,
  signal?: AbortSignal,
): Promise<{
  buckets: Array<{ startMs: number; endMs: number; rms: number; peak: number; clippedRatio: number }>;
  fineBuckets: Array<{ startMs: number; endMs: number; rms: number }>;
}> {
  return runInMediaLane("ffmpeg", async () => {
    const execScope = createExecutionSignal(signal, QC_FFMPEG_TIMEOUT_MS);
    const child = spawn(ffmpegPath, [
      "-nostdin",
      "-v", "error",
      ...LOCAL_AV_MEDIA_FORMATS,
      ...LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
      "-i", filePath,
      "-vn",
      "-map", "0:a:0?",
      "-ac", "2",
      "-ar", String(AUDIO_SAMPLE_RATE),
      "-f", "s16le",
      "pipe:1",
    ], { signal: execScope.signal, stdio: ["ignore", "pipe", "ignore"] });

    const closed = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });

    const buckets: Array<{ startMs: number; endMs: number; rms: number; peak: number; clippedRatio: number }> = [];
    const fineBuckets: Array<{ startMs: number; endMs: number; rms: number }> = [];
    let pending = Buffer.alloc(0);

    const pushBucket = (buf: Buffer, offset: number, sampleCount: number) => {
      if (sampleCount <= 0) return;
      let sumSq = 0;
      let peak = 0;
      let clipped = 0;
      const idx = buckets.length;
      const baseStartMs = idx * AUDIO_BUCKET_MS;
      for (let subStart = 0; subStart < sampleCount; subStart += FINE_AUDIO_BUCKET_SAMPLES) {
        const subEnd = Math.min(sampleCount, subStart + FINE_AUDIO_BUCKET_SAMPLES);
        const subCount = subEnd - subStart;
        let subSumSq = 0;
        for (let i = subStart; i < subEnd; i++) {
          const l = buf.readInt16LE(offset + i * 4);
          const r = buf.readInt16LE(offset + i * 4 + 2);
          const normL = l / 32768;
          const normR = r / 32768;
          const sq = 0.5 * (normL * normL + normR * normR);
          sumSq += sq;
          subSumSq += sq;
          const m = Math.max(Math.abs(l), Math.abs(r));
          if (m > peak) peak = m;
          // 仅统计真正贴顶削波（>= 0.995 满幅），避免纯净满幅正弦波自然波峰误判。
          if (m >= 32600) clipped += 1;
        }
        if (subCount >= Math.floor(FINE_AUDIO_BUCKET_SAMPLES / 2)) {
          const fineStartMs = baseStartMs + Math.round((subStart * 1000) / AUDIO_SAMPLE_RATE);
          const fineEndMs = baseStartMs + Math.round((subEnd * 1000) / AUDIO_SAMPLE_RATE);
          fineBuckets.push({
            startMs: fineStartMs,
            endMs: fineEndMs,
            rms: Math.sqrt(subSumSq / subCount),
          });
        }
      }
      buckets.push({
        startMs: baseStartMs,
        endMs: (idx + 1) * AUDIO_BUCKET_MS,
        rms: Math.sqrt(sumSq / sampleCount),
        peak: peak / 32768,
        clippedRatio: clipped / sampleCount,
      });
    };

    const readStdout = async () => {
      for await (const chunk of child.stdout) {
        pending = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
        let offset = 0;
        while (offset + AUDIO_BUCKET_BYTES <= pending.length) {
          pushBucket(pending, offset, AUDIO_BUCKET_SAMPLES);
          offset += AUDIO_BUCKET_BYTES;
        }
        if (offset > 0) pending = pending.subarray(offset);
      }
      if (pending.length >= AUDIO_BUCKET_BYTES / 2) {
        pushBucket(pending, 0, Math.floor(pending.length / 4));
      }
    };

    try {
      const [code] = await Promise.all([closed, readStdout()]);
      if (signal?.aborted) throw createAbortError(signal);
      if (code !== 0) return { buckets: [], fineBuckets: [] };
      return { buckets, fineBuckets };
    } finally {
      execScope.cleanup();
    }
  }, signal);
}

const MOUTH_PROBE_W = 64;
const MOUTH_PROBE_H = 48;
const MOUTH_PROBE_BYTES = MOUTH_PROBE_W * MOUTH_PROBE_H * 3;

/**
 * 复用 lip-contract.sanitizePersistedMouthRoi 校验实际成片像素坐标，并拒绝退化极小/整帧占位框；
 * 严禁兜底或回退到画面中央固定框，缺框/越界/非整数一律返回 null。
 */
export function normalizeAuthorizedMouthRoi(
  raw: unknown,
  frameWidth: number,
  frameHeight: number,
): PersistedLipMouthRoi | null {
  if (!Number.isFinite(frameWidth) || !Number.isFinite(frameHeight) || frameWidth < 16 || frameHeight < 16) {
    return null;
  }
  const roi = sanitizePersistedMouthRoi(raw, Math.floor(frameWidth), Math.floor(frameHeight));
  if (!roi) return null;
  if (roi.width < 8 || roi.height < 8) return null;
  if (roi.width >= frameWidth * 0.95 && roi.height >= frameHeight * 0.95) return null;
  return roi;
}

interface DecodedMouthFrameSample {
  timeMs: number;
  mouthGray: Buffer;
  mouthLumaStd: number;
  mouthMeanLuma: number;
  mouthGreenDom: number;
  mouthMagentaDom: number;
  mouthMeanR: number;
  mouthMeanG: number;
  mouthMeanB: number;
}

/** 严格按已校验实际成片像素坐标 mouthRoi 裁切解码嘴部区域，严禁使用固定中央框冒充嘴部证据。 */
async function decodeSingleMouthProbeFrame(
  filePath: string,
  timeMs: number,
  mouthRoi: PersistedLipMouthRoi,
  ffmpegPath: string,
  signal?: AbortSignal,
): Promise<DecodedMouthFrameSample | null> {
  return runInMediaLane("ffmpeg", async () => {
    const execScope = createExecutionSignal(signal, 30_000);
    const child = spawn(ffmpegPath, [
      "-nostdin",
      "-v", "error",
      ...LOCAL_AV_MEDIA_FORMATS,
      ...LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
      "-ss", (Math.max(0, timeMs) / 1000).toFixed(3),
      "-i", filePath,
      "-an",
      "-frames:v", "1",
      "-vf", `crop=${mouthRoi.width}:${mouthRoi.height}:${mouthRoi.x}:${mouthRoi.y},scale=${MOUTH_PROBE_W}:${MOUTH_PROBE_H}:flags=fast_bilinear,format=rgb24`,
      "-f", "rawvideo",
      "-pix_fmt", "rgb24",
      "pipe:1",
    ], { signal: execScope.signal, stdio: ["ignore", "pipe", "ignore"] });

    const closed = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    const chunks: Buffer[] = [];
    const readStdout = async () => {
      for await (const chunk of child.stdout) chunks.push(Buffer.from(chunk));
    };
    try {
      const [code] = await Promise.all([closed, readStdout()]);
      if (signal?.aborted) throw createAbortError(signal);
      if (code !== 0) return null;
      const buf = Buffer.concat(chunks);
      if (buf.length < MOUTH_PROBE_BYTES) return null;

      const mouthCount = MOUTH_PROBE_W * MOUTH_PROBE_H;
      const mouthGray = Buffer.allocUnsafe(mouthCount);
      let mSumY = 0;
      let mSumY2 = 0;
      let mSumR = 0;
      let mSumG = 0;
      let mSumB = 0;
      let mGreen = 0;
      let mMagenta = 0;

      for (let i = 0; i < mouthCount; i++) {
        const p = i * 3;
        const r = buf[p]!;
        const g = buf[p + 1]!;
        const b = buf[p + 2]!;
        const luma = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
        mouthGray[i] = luma;
        mSumY += luma;
        mSumY2 += luma * luma;
        mSumR += r;
        mSumG += g;
        mSumB += b;
        if (g >= 180 && g - Math.max(r, b) >= 85) mGreen += 1;
        if (r >= 180 && b >= 180 && Math.min(r, b) - g >= 85) mMagenta += 1;
      }
      const mouthMeanY = mSumY / mouthCount;
      return {
        timeMs,
        mouthGray,
        mouthMeanLuma: mouthMeanY,
        mouthLumaStd: Math.sqrt(Math.max(0, mSumY2 / mouthCount - mouthMeanY * mouthMeanY)),
        mouthGreenDom: mGreen / mouthCount,
        mouthMagentaDom: mMagenta / mouthCount,
        mouthMeanR: mSumR / mouthCount,
        mouthMeanG: mSumG / mouthCount,
        mouthMeanB: mSumB / mouthCount,
      };
    } finally {
      execScope.cleanup();
    }
  }, signal);
}

function isMouthSampleCorrupted(sample: DecodedMouthFrameSample, frameHasRealTexture: boolean): boolean {
  const neonGreen = sample.mouthGreenDom >= 0.85
    && sample.mouthLumaStd < 5
    && sample.mouthMeanG >= 210
    && sample.mouthMeanR <= 30
    && sample.mouthMeanB <= 30;
  const neonMagenta = sample.mouthMagentaDom >= 0.85
    && sample.mouthLumaStd < 5
    && sample.mouthMeanR >= 200
    && sample.mouthMeanB >= 200
    && sample.mouthMeanG <= 30;
  const flatPatchInTexturedFrame = frameHasRealTexture
    && sample.mouthLumaStd < 1.2
    && sample.mouthMeanLuma > 25
    && sample.mouthMeanLuma < 235;
  return neonGreen || neonMagenta || flatPatchInTexturedFrame;
}

async function scanFreezeAndShortBlack(
  filePath: string,
  durationMs: number,
  ffmpegPath: string,
  signal?: AbortSignal,
): Promise<{ freezeIntervals: SignalInterval[]; shortBlackIntervals: SignalInterval[] }> {
  return runInMediaLane("ffmpeg", async () => {
    const execScope = createExecutionSignal(signal, QC_FFMPEG_TIMEOUT_MS);
    const child = spawn(ffmpegPath, [
      "-nostdin",
      "-hide_banner",
      "-v", "info",
      ...LOCAL_AV_MEDIA_FORMATS,
      ...LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
      "-i", filePath,
      "-an",
      "-vf", "blackdetect=d=0.15:pic_th=0.98:pix_th=0.05,freezedetect=n=-60dB:d=1.2",
      "-f", "null",
      "-",
    ], { signal: execScope.signal, stdio: ["ignore", "ignore", "pipe"] });

    let stderr = "";
    const closed = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    const readStderr = async () => {
      for await (const chunk of child.stderr) {
        if (stderr.length < 512 * 1024) stderr += chunk.toString("utf8");
      }
    };
    try {
      const [code] = await Promise.all([closed, readStderr()]);
      if (signal?.aborted) throw createAbortError(signal);
      if (code !== 0) return { freezeIntervals: [], shortBlackIntervals: [] };
      return {
        freezeIntervals: parseFreezeIntervals(stderr, durationMs),
        shortBlackIntervals: parseBlackIntervals(stderr, durationMs),
      };
    } finally {
      execScope.cleanup();
    }
  }, signal);
}

function overlaps(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd;
}

function locateSegment(
  segments: readonly DeliveryQcTimelineSegment[] | undefined,
  startMs: number,
  endMs: number,
): DeliveryQcTimelineSegment | undefined {
  if (!segments?.length) return undefined;
  const mid = Math.round((startMs + endMs) / 2);
  return segments.find(seg => mid >= seg.timelineStartMs && mid < seg.timelineEndMs)
    ?? segments.find(seg => overlaps(seg.timelineStartMs, seg.timelineEndMs, startMs, endMs));
}

function segmentMatchesId(segment: DeliveryQcTimelineSegment, id: string): boolean {
  return segment.segmentId === id || Boolean(segment.legacySegmentIds?.includes(id));
}

function isLockedByUserConstraint(
  constraints: DeliveryQcLockConstraints,
  startMs: number,
  endMs: number,
  segment?: DeliveryQcTimelineSegment,
): string | null {
  if (constraints.lockAllSegments) {
    return "用户明确要求严格保持切点，所有镜头切点均已锁定，不得自动改动。";
  }
  if (segment && constraints.lockedShotIndices.includes(segment.shotIndex)) {
    return `第 ${segment.shotIndex} 镜已被用户锁定，不得自动改动。`;
  }
  if (segment && constraints.lockedSegmentIds.some(id => segmentMatchesId(segment, id))) {
    return `片段 ${segment.segmentId} 为用户手工锁定片段，不得自动改动。`;
  }
  if (segment && segment.sourceBlobDigest && constraints.lockedSourceDigests?.length) {
    const hitDigest = constraints.lockedSourceDigests.find(item => item.digest === segment.sourceBlobDigest);
    if (hitDigest) {
      return `第 ${segment.shotIndex} 镜（${hitDigest.shotLabel ?? segment.segmentId}）命中${hitDigest.reason}，不得自动改动。`;
    }
  }
  if (segment && segment.kind === "video" && constraints.lockedSourceCuts?.length) {
    const segSourceEnd = segment.sourceEndMs ?? (segment.sourceStartMs + segment.durationMs);
    const hitSource = constraints.lockedSourceCuts.find(cut => {
      if (cut.shotIndex !== null && cut.shotIndex !== segment.shotIndex) return false;
      if (cut.sourceBlobDigest) {
        if (segment.sourceBlobDigest && segment.sourceBlobDigest !== cut.sourceBlobDigest) return false;
        return overlaps(segment.sourceStartMs, segSourceEnd, cut.sourceStartMs, cut.sourceEndMs);
      }
      return segment.sourceStartMs === cut.sourceStartMs && segSourceEnd === cut.sourceEndMs;
    });
    if (hitSource) {
      return `第 ${segment.shotIndex} 镜源入出点（${(hitSource.sourceStartMs / 1000).toFixed(2)}–${(hitSource.sourceEndMs / 1000).toFixed(2)}s）已被用户锁定（${hitSource.reason}），不得自动改动。`;
    }
  }
  const hitRange = constraints.lockedRangesMs.find(r => overlaps(r.startMs, r.endMs, startMs, endMs));
  if (hitRange) {
    return `${(hitRange.startMs / 1000).toFixed(1)}–${(hitRange.endMs / 1000).toFixed(1)}s ${hitRange.reason}，不得自动改动。`;
  }
  return null;
}

function isRangeLockedByUserConstraint(
  constraints: DeliveryQcLockConstraints,
  startMs: number,
  endMs: number,
  segments?: readonly DeliveryQcTimelineSegment[],
  explicitSegment?: DeliveryQcTimelineSegment,
): string | null {
  if (explicitSegment) {
    return isLockedByUserConstraint(constraints, startMs, endMs, explicitSegment);
  }
  const overlapping = segments?.filter(seg => overlaps(seg.timelineStartMs, seg.timelineEndMs, startMs, endMs)) ?? [];
  if (overlapping.length > 0) {
    for (const seg of overlapping) {
      const hit = isLockedByUserConstraint(constraints, startMs, endMs, seg);
      if (hit) return hit;
    }
    return null;
  }
  return isLockedByUserConstraint(constraints, startMs, endMs, undefined);
}

function mergeContiguousRanges(ranges: readonly TimeRangeMs[], gapMs = 450): TimeRangeMs[] {
  if (ranges.length === 0) return [];
  const sorted = [...ranges].sort((a, b) => a.startMs - b.startMs);
  const merged: TimeRangeMs[] = [{ ...sorted[0]! }];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!;
    const last = merged[merged.length - 1]!;
    if (cur.startMs <= last.endMs + gapMs) {
      last.endMs = Math.max(last.endMs, cur.endMs);
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

const CROSS_SOURCE_SIM_W = 32;
const CROSS_SOURCE_SIM_H = 18;
const CROSS_SOURCE_SIM_BYTES = CROSS_SOURCE_SIM_W * CROSS_SOURCE_SIM_H * 3;
const MAX_CROSS_SOURCE_CUT_CHECKS = 24;

function isCrossSourceVisualSimilarityAdvisory(
  d: Pick<DeliveryQcDefect, "code" | "severity" | "evidence">,
): boolean {
  return d.code === "jump_cut"
    && d.severity === "warning"
    && d.evidence.startsWith("cross_source_visual_similarity:");
}

async function decodeLowResRgbSampleFrame(
  filePath: string,
  timeMs: number,
  ffmpegPath: string,
  signal?: AbortSignal,
): Promise<Buffer | null> {
  return runInMediaLane("ffmpeg", async () => {
    const execScope = createExecutionSignal(signal, 30_000);
    const child = spawn(ffmpegPath, [
      "-nostdin",
      "-v", "error",
      ...LOCAL_AV_MEDIA_FORMATS,
      ...LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
      "-ss", (Math.max(0, timeMs) / 1000).toFixed(3),
      "-i", filePath,
      "-an",
      "-frames:v", "1",
      "-vf", `scale=${CROSS_SOURCE_SIM_W}:${CROSS_SOURCE_SIM_H}:flags=fast_bilinear,format=rgb24`,
      "-f", "rawvideo",
      "-pix_fmt", "rgb24",
      "pipe:1",
    ], { signal: execScope.signal, stdio: ["ignore", "pipe", "ignore"] });

    const closed = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    const chunks: Buffer[] = [];
    const readStdout = async () => {
      for await (const chunk of child.stdout) chunks.push(Buffer.from(chunk));
    };
    try {
      const [code] = await Promise.all([closed, readStdout()]);
      if (signal?.aborted) throw createAbortError(signal);
      if (code !== 0) return null;
      const buf = Buffer.concat(chunks);
      return buf.length >= CROSS_SOURCE_SIM_BYTES ? buf.subarray(0, CROSS_SOURCE_SIM_BYTES) : null;
    } finally {
      execScope.cleanup();
    }
  }, signal);
}

/** 仅在纵向中间 60% 主画面带（剔除上下各 >=20% 字幕与黑边带）计算亮度 NCC 与平均绝对 RGB 像素差。 */
function computeMiddleBandSimilarity(
  aRgb: Buffer,
  bRgb: Buffer,
  width = CROSS_SOURCE_SIM_W,
  height = CROSS_SOURCE_SIM_H,
): { ncc: number; meanAbsDiff: number } {
  const marginY = Math.ceil(height * 0.2); // 18px -> 4px，上下各剔 22.2%，严格避开底部烧录字幕与黑边
  const yStart = marginY;
  const yEnd = Math.max(yStart + 1, height - marginY);
  const count = (yEnd - yStart) * width;
  const lumA = new Float64Array(count);
  const lumB = new Float64Array(count);
  let sumA = 0;
  let sumB = 0;
  let sumAbsRgb = 0;
  let idx = 0;
  for (let y = yStart; y < yEnd; y++) {
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 3;
      const rA = aRgb[p]!;
      const gA = aRgb[p + 1]!;
      const bA = aRgb[p + 2]!;
      const rB = bRgb[p]!;
      const gB = bRgb[p + 1]!;
      const bB = bRgb[p + 2]!;
      const yA = 0.299 * rA + 0.587 * gA + 0.114 * bA;
      const yB = 0.299 * rB + 0.587 * gB + 0.114 * bB;
      lumA[idx] = yA;
      lumB[idx] = yB;
      sumA += yA;
      sumB += yB;
      sumAbsRgb += (Math.abs(rA - rB) + Math.abs(gA - gB) + Math.abs(bA - bB)) / 3;
      idx += 1;
    }
  }
  const meanA = sumA / count;
  const meanB = sumB / count;
  let varA = 0;
  let varB = 0;
  let cov = 0;
  for (let i = 0; i < count; i++) {
    const da = lumA[i]! - meanA;
    const db = lumB[i]! - meanB;
    varA += da * da;
    varB += db * db;
    cov += da * db;
  }
  const meanAbsDiff = sumAbsRgb / count;
  const denom = Math.sqrt(varA * varB);
  // 零纹理纯色画面不按噪声算相关性；仅当具备真实亮度结构方差时计算标准皮尔逊 NCC
  const nccVal = denom > 1e-3 ? cov / denom : (meanAbsDiff <= 6.0 ? 1.0 : 0.0);
  return { ncc: nccVal, meanAbsDiff };
}

/**
 * 计算结构化缺陷指纹：用于判定连续局改是否有真实进展（同因无进展/振荡立即停止）。
 * 注意：subject_identity_review、lip_sync_visual_review 与跨源相似度复核提醒属于待核建议而非硬阻断客观缺陷，严禁计入同因指纹，
 * 避免修复错人或导演核实合理镜头后被误判同因无进展而提前中止。
 */
export function computeDeliveryQcDefectSignature(defects: readonly DeliveryQcDefect[]): string {
  const actionable = defects.filter(
    d => d.code !== "subject_identity_review"
      && d.code !== "lip_sync_visual_review"
      && !isCrossSourceVisualSimilarityAdvisory(d)
      && !(d.code === "repeated_visual" && d.severity !== "blocking")
      && (d.fixability === "free_patch" || d.fixability === "visual_review_needed"),
  );
  if (actionable.length === 0) return "";
  const canonical = actionable
    .map(d => ({
      code: d.code,
      shotIndex: d.shotIndex ?? null,
      segmentId: d.segmentId ?? null,
      // 按 1 秒桶聚合时码，避免重编码 1-2 帧微移被误判成“新进展”导致死循环。
      startBucket: Math.floor(d.startMs / 1000),
      endBucket: Math.ceil(d.endMs / 1000),
    }))
    .sort((a, b) =>
      a.code.localeCompare(b.code)
      || (a.startBucket - b.startBucket)
      || (a.endBucket - b.endBucket)
      || ((a.shotIndex ?? -1) - (b.shotIndex ?? -1)),
    );
  return digestOf(canonical);
}

/**
 * 交付前真实成片解码回看：
 * 1) 基于真实解码帧与 PCM 波形定位损坏画面/绿屏/黑闪、冻结、跳剪、闪尾、重复画面、音画错位/口型风险、音乐削波/缺失/盖人声；
 * 2) 核对字幕与数据字卡数字、乱码占位、时序边界及原声保护违背；
 * 3) 结合用户锁点/保原声/外发授权划分可自动免费局改项、需有权视觉复核项与受限项；
 * 4) 严格披露未核项目（绝不虚称已听音或已做唇音/错人认证）。
 */
export async function inspectDecodedFinalCut(input: InspectDecodedFinalCutInput): Promise<DeliveryQcReport> {
  const checkedAt = new Date().toISOString();
  const durationMs = Math.max(1, input.facts.videoDurationMs);
  const ffmpegPath = input.ffmpegPath ?? "ffmpeg";
  const defects: DeliveryQcDefect[] = [];
  const unverifiedChecks: DeliveryQcUnverifiedCheck[] = [];

  if (input.constraints.forbidsLocalCheck) {
    return {
      version: 1,
      checkedAt,
      runId: input.runId,
      durationMs,
      defects: [],
      actionableDefects: [],
      blockedDefects: [],
      defectSignature: "",
      unverifiedChecks: [
        { item: "visual_semantics", reason: "用户明确禁止检查该视频，未执行交付前自动回看。" },
        { item: "subject_identity", reason: "用户明确禁止检查该视频，未核对人物一致性。" },
        { item: "lip_sync_visual", reason: "用户明确禁止检查该视频，未核对音画口型。" },
        { item: "audio_phoneme_audit", reason: "模型未直接听审音频逐词发音。" },
      ],
      verificationBoundary: {
        decodedLocally: false,
        framesSentToModel: false,
        inspectedFrameTimesMs: [],
        audioAuditedByModel: false,
        lipSyncCertified: false,
        canClaimFullyVerified: false,
        note: "用户已禁止检查该媒体，未执行自动回看与局改。",
      },
      suggestedInspectTimesMs: [],
      summary: "用户已明确禁止检查该媒体，已跳过交付前自动回看与局改。",
    };
  }

  const pushDefect = (raw: Omit<DeliveryQcDefect, "shotIndex" | "segmentId" | "blockedReason"> & {
    shotIndex?: number;
    segmentId?: string;
    respectUserLocks?: boolean;
  }) => {
    const explicitSeg = raw.shotIndex !== undefined
      ? input.timelineSegments?.find(s => s.shotIndex === raw.shotIndex)
      : undefined;
    const seg = explicitSeg ?? locateSegment(input.timelineSegments, raw.startMs, raw.endMs);
    const lockReason = raw.respectUserLocks === false
      ? null
      : isRangeLockedByUserConstraint(input.constraints, raw.startMs, raw.endMs, input.timelineSegments, explicitSeg);
    const fixability: DeliveryQcFixability = lockReason ? "blocked_by_user_constraint" : raw.fixability;
    defects.push({
      code: raw.code,
      severity: raw.severity,
      confidence: raw.confidence,
      fixability,
      startMs: Math.max(0, Math.round(raw.startMs)),
      endMs: Math.min(durationMs, Math.max(Math.round(raw.startMs), Math.round(raw.endMs))),
      ...(seg ? { shotIndex: seg.shotIndex, segmentId: seg.segmentId } : (raw.shotIndex !== undefined ? { shotIndex: raw.shotIndex } : {})),
      message: raw.message,
      evidence: raw.evidence,
      ...(raw.suggestedAction ? { suggestedAction: raw.suggestedAction } : {}),
      ...(lockReason ? { blockedReason: lockReason } : {}),
    });
  };

  // —— 1) 真实解码采样（帧像素 + 音频波形 + 冻结/短黑帧） ——
  // 90s 内成片统一 4fps（250ms 步进），避免 2fps 下快速横移镜头因半秒采样相位差漏检跨文件重复。
  const sampleFps = durationMs <= 90_000 ? 4 : durationMs <= 180_000 ? 2 : 1;
  const [frames, audioScan, extraSignals] = await Promise.all([
    scanDecodedRgbFrames(input.filePath, durationMs, sampleFps, ffmpegPath, input.signal),
    input.facts.hasAudio
      ? scanDecodedAudioBuckets(input.filePath, ffmpegPath, input.signal)
      : Promise.resolve({ buckets: [], fineBuckets: [] }),
    scanFreezeAndShortBlack(input.filePath, durationMs, ffmpegPath, input.signal),
  ]);
  const scan: DecodedScanResult = {
    frames,
    audioBuckets: audioScan.buckets,
    fineAudioBuckets: audioScan.fineBuckets,
    freezeIntervals: extraSignals.freezeIntervals,
    extraBlackIntervals: extraSignals.shortBlackIntervals,
  };

  // 判断全片是否含真实纹理/动态（用于区分“真实画面中出现单色绿屏/损坏帧/冻结”与“全片纯色测试桩”）。
  const texturedFrameCount = scan.frames.filter(f => f.lumaStd >= 8).length;
  const hasRealTexture = texturedFrameCount >= Math.max(2, Math.floor(scan.frames.length * 0.15));
  let movingPairCount = 0;
  const frameDiffs: number[] = [];
  for (let i = 1; i < scan.frames.length; i++) {
    const mad = grayFrameMad(scan.frames[i - 1]!.gray, scan.frames[i]!.gray);
    frameDiffs.push(mad);
    if (mad >= 2.5) movingPairCount += 1;
  }
  const hasRealMotion = movingPairCount >= Math.max(2, Math.floor(frameDiffs.length * 0.12));

  // —— 2) 黑帧与短黑闪 ——
  const allBlack = mergeContiguousRanges([
    ...input.blackIntervals.map(b => ({ startMs: b.startMs, endMs: b.endMs })),
    ...scan.extraBlackIntervals.map(b => ({ startMs: b.startMs, endMs: b.endMs })),
  ], 150);
  for (const b of allBlack) {
    const dur = b.endMs - b.startMs;
    const isNearTail = b.endMs >= durationMs - 400;
    const isNearCut = Boolean(input.timelineSegments?.some(
      seg => Math.abs(b.startMs - seg.timelineStartMs) <= 250 || Math.abs(b.endMs - seg.timelineEndMs) <= 250,
    ));
    if (dur >= 300 || (dur >= 150 && (isNearTail || isNearCut))) {
      pushDefect({
        code: isNearTail && dur < 1000 ? "flash_tail" : "black_frame",
        severity: "blocking",
        confidence: "high",
        fixability: "free_patch",
        startMs: b.startMs,
        endMs: b.endMs,
        message: isNearTail && dur < 1000
          ? `片尾 ${(b.startMs / 1000).toFixed(2)}–${(b.endMs / 1000).toFixed(2)}s 出现黑屏闪尾（${dur}ms）。`
          : `画面 ${(b.startMs / 1000).toFixed(2)}–${(b.endMs / 1000).toFixed(2)}s 出现连续黑帧（${dur}ms）。`,
        evidence: `decoded_blackdetect:${b.startMs}-${b.endMs}ms`,
        suggestedAction: "仅对该问题时段通过 edit_video(patch) 替换有效画面或微调切点，保留其余镜头与原声。",
      });
    }
  }

  // —— 3) 损坏画面（绿屏/洋红解码花屏/真实成片中的纯色异常帧） ——
  if (scan.frames.length > 0) {
    const stepMs = Math.round(1000 / sampleFps);
    const corruptedRanges: Array<{ startMs: number; endMs: number; kind: string }> = [];
    for (const frame of scan.frames) {
      const seg = locateSegment(input.timelineSegments, frame.timeMs, frame.timeMs + stepMs);
      if (seg?.kind === "image") continue;
      // 极高饱和纯绿/纯洋红解码损坏（真实视频常见 YUV 零块/花屏表现）：
      // 当全片具备真实纹理，或当前帧为极纯霓虹绿/洋红（G>=220且R,B<=20 或 R,B>=220且G<=20）且并非全片唯一单色时检出。
      const neonGreen = frame.greenDominanceRatio >= 0.92 && frame.lumaStd < 4 && frame.meanG >= 220 && frame.meanR <= 25 && frame.meanB <= 25;
      const neonMagenta = frame.magentaDominanceRatio >= 0.92 && frame.lumaStd < 4 && frame.meanR >= 210 && frame.meanB >= 210 && frame.meanG <= 25;
      const flatAnomalyInTexturedVideo = hasRealTexture && frame.lumaStd < 3.0 && frame.meanLuma > 28;
      if ((hasRealTexture && (neonGreen || neonMagenta || flatAnomalyInTexturedVideo)) || (neonMagenta && scan.frames.some(other => other.magentaDominanceRatio < 0.2))) {
        corruptedRanges.push({
          startMs: frame.timeMs,
          endMs: Math.min(durationMs, frame.timeMs + stepMs),
          kind: neonGreen ? "纯绿异常帧" : neonMagenta ? "洋红花屏异常帧" : "无纹理纯色损坏帧",
        });
      }
    }
    const mergedCorrupted = mergeContiguousRanges(corruptedRanges, stepMs + 100);
    for (const rng of mergedCorrupted) {
      if (rng.endMs - rng.startMs < Math.min(250, stepMs)) continue;
      const matchedKind = corruptedRanges.find(c => overlaps(c.startMs, c.endMs, rng.startMs, rng.endMs))?.kind ?? "异常损坏帧";
      pushDefect({
        code: "corrupted_frame",
        severity: "blocking",
        confidence: "high",
        fixability: "free_patch",
        startMs: rng.startMs,
        endMs: rng.endMs,
        message: `画面 ${(rng.startMs / 1000).toFixed(2)}–${(rng.endMs / 1000).toFixed(2)}s 检测到${matchedKind}。`,
        evidence: `decoded_rgb_corruption:${rng.startMs}-${rng.endMs}ms`,
        suggestedAction: "仅对该异常时段通过 edit_video(patch) 替换为允许清单内的清晰画面，不改动正常段。",
      });
    }
  }

  // —— 4) 画面冻结（仅在含真实动态的视频里检出，排除图片镜与全片静态测试桩） ——
  if (hasRealMotion) {
    for (const f of scan.freezeIntervals) {
      const seg = locateSegment(input.timelineSegments, f.startMs, f.endMs);
      if (seg?.kind === "image") continue;
      if (f.durationMs < 1400) continue;
      // 如果已经命中黑帧或损坏帧，不重复报冻结
      if (defects.some(d => (d.code === "black_frame" || d.code === "corrupted_frame") && overlaps(d.startMs, d.endMs, f.startMs, f.endMs))) {
        continue;
      }
      pushDefect({
        code: "frozen_frame",
        severity: "warning",
        confidence: "medium",
        fixability: "free_patch",
        startMs: f.startMs,
        endMs: f.endMs,
        message: `视频段 ${(f.startMs / 1000).toFixed(2)}–${(f.endMs / 1000).toFixed(2)}s 出现长时间画面静止/卡顿（${f.durationMs}ms）。`,
        evidence: `decoded_freezedetect:${f.startMs}-${f.endMs}ms`,
        suggestedAction: "检查该冻结区间并用允许清单内有效动态片段局部换画或调整入点。",
      });
    }
  }

  // —— 5) 闪尾（<800ms 短尾镜）与同源跳剪 ——
  if (input.timelineSegments && input.timelineSegments.length > 0) {
    const lastSeg = input.timelineSegments[input.timelineSegments.length - 1]!;
    if (
      input.timelineSegments.length >= 2
      && lastSeg.kind === "video"
      && lastSeg.durationMs > 0
      && lastSeg.durationMs < 800
    ) {
      pushDefect({
        code: "flash_tail",
        severity: "blocking",
        confidence: "high",
        fixability: "free_patch",
        startMs: lastSeg.timelineStartMs,
        endMs: lastSeg.timelineEndMs,
        shotIndex: lastSeg.shotIndex,
        message: `片尾第 ${lastSeg.shotIndex} 镜仅 ${lastSeg.durationMs}ms（${(lastSeg.timelineStartMs / 1000).toFixed(2)}–${(lastSeg.timelineEndMs / 1000).toFixed(2)}s），存在明显短尾闪帧。`,
        evidence: `timeline_short_tail:shot=${lastSeg.shotIndex},dur=${lastSeg.durationMs}ms`,
        suggestedAction: "在保持音画总时长与锁点前提下，局部延长或替换为完整尾镜/延展前镜覆盖闪尾。",
      });
    }

    const crossSourceCutsToCheck: Array<{
      prev: DeliveryQcTimelineSegment;
      cur: DeliveryQcTimelineSegment;
      cutMs: number;
      beforeMs: number;
      afterMs: number;
    }> = [];

    const isUsableSceneFrame = (f: SampledFrameMetrics): boolean =>
      f.greenDominanceRatio < 0.45
      && f.magentaDominanceRatio < 0.45
      && isTexturedVisualFingerprint(f.fingerprint);

    const nearestFrameInSpan = (
      spanStartMs: number,
      spanEndMs: number,
      targetMs: number,
      inclusiveEnd = false,
    ): SampledFrameMetrics | undefined => {
      let best: SampledFrameMetrics | undefined;
      let bestDist = Infinity;
      for (const f of scan.frames) {
        if (f.timeMs < spanStartMs) continue;
        if (inclusiveEnd ? f.timeMs > spanEndMs : f.timeMs >= spanEndMs) continue;
        const d = Math.abs(f.timeMs - targetMs);
        if (d < bestDist) {
          bestDist = d;
          best = f;
        }
      }
      return best;
    };

    const timelineSegments = input.timelineSegments;
    const segmentVisualProfiles = timelineSegments.map((seg, segIdx) => {
      const isLast = segIdx === timelineSegments.length - 1;
      const segFrames = seg.kind === "video"
        ? scan.frames.filter(f =>
            f.timeMs >= seg.timelineStartMs
            && (isLast ? f.timeMs <= seg.timelineEndMs : f.timeMs < seg.timelineEndMs))
        : [];
      let intraMotion = 0;
      if (segFrames.length >= 2) {
        let sumMad = 0;
        for (let k = 1; k < segFrames.length; k++) {
          sumMad += grayFrameMad(segFrames[k - 1]!.gray, segFrames[k]!.gray);
        }
        intraMotion = sumMad / (segFrames.length - 1);
      }
      const usableFrames = seg.kind === "video" && seg.durationMs >= 800
        ? segFrames.filter(isUsableSceneFrame)
        : [];
      const subShots: VisualSubShotSegment[] = usableFrames.length >= 2
        ? segmentVisualFingerprintsIntoSubShots(usableFrames, seg.timelineStartMs, seg.timelineEndMs)
        : [];
      const fingerprints: VisualBandFingerprint[] = [];
      if (usableFrames.length > 0) {
        if (usableFrames.length <= 16) {
          for (const f of usableFrames) fingerprints.push(f.fingerprint);
        } else {
          // 兜底整段序列等步长均匀抽稀至 16 帧（保留首尾）。
          const maxCount = 16;
          const lastIdx = usableFrames.length - 1;
          for (let k = 0; k < maxCount; k++) {
            const idx = Math.round((k * lastIdx) / (maxCount - 1));
            fingerprints.push(usableFrames[idx]!.fingerprint);
          }
        }
      }
      return { seg, segFrames, intraMotion, fingerprints, subShots };
    });

    const repeatMinMatchesFor = (lenA: number, lenB: number): number => {
      const minLen = Math.min(lenA, lenB);
      // 4fps 下每帧仅 250ms，对 >=1.25s（>=5 帧）的较长子镜头要求至少 3 帧有序命中，防止两张偶然相似的孤立帧误报。
      return sampleFps >= 4 && minLen >= 5
        ? Math.max(DEFAULT_VISUAL_REPEAT_THRESHOLDS.minMatches, 3)
        : DEFAULT_VISUAL_REPEAT_THRESHOLDS.minMatches;
    };

    const activeLipSpeakerSegments = (input.lipSync?.authorized && Array.isArray(input.lipSync.segments))
      ? input.lipSync.segments.filter(s => s.status === "applied" || s.status === "partial_fallback")
      : [];
    const isLipSpeakerSegment = (seg: DeliveryQcTimelineSegment): boolean => {
      if (activeLipSpeakerSegments.length === 0) return false;
      const segIdx = seg.shotIndex - 1;
      return activeLipSpeakerSegments.some(ls => {
        if (ls.segmentIndex === segIdx) return true;
        const ov = Math.min(seg.timelineEndMs, ls.endMs) - Math.max(seg.timelineStartMs, ls.startMs);
        return ov > 0 && ov >= Math.min(seg.durationMs, Math.max(1, ls.endMs - ls.startMs)) * 0.5;
      });
    };
    const isLipSpeakerSubShot = (
      profile: (typeof segmentVisualProfiles)[number],
      subShot: VisualSubShotSegment | undefined,
    ): boolean => {
      if (activeLipSpeakerSegments.length === 0) return false;
      if (!subShot || profile.subShots.length <= 1) {
        return isLipSpeakerSegment(profile.seg);
      }
      // 当父切片跨越源内硬切拆出多个子镜头（subShots.length > 1）时细化至子镜头粒度：
      // 1) 仅当子镜头时间窗 [subShot.startMs, subShot.endMs] 与某活跃 lipSync 段重叠 >= 50% 才可能属于口型主讲人子镜头；
      // 2) 若该活跃 lipSync 段同时横跨父切片内多个视觉异景子镜头（即包含越过源内硬切带出的 B-roll），
      //    不再整段盲目豁免，防止越切 B-roll 子镜头漏检重复（普通单镜主讲人段仍保持豁免，不误杀多段主持人出镜）。
      return activeLipSpeakerSegments.some(ls => {
        const subDur = Math.max(1, subShot.endMs - subShot.startMs);
        const ov = Math.min(subShot.endMs, ls.endMs) - Math.max(subShot.startMs, ls.startMs);
        if (ov <= 0 || ov < subDur * 0.5) return false;
        let coveredSubCount = 0;
        for (const s of profile.subShots) {
          const sDur = Math.max(1, s.endMs - s.startMs);
          const sOv = Math.min(s.endMs, ls.endMs) - Math.max(s.startMs, ls.startMs);
          if (sOv > 0 && sOv >= sDur * 0.5) coveredSubCount += 1;
        }
        return coveredSubCount === 1;
      });
    };

    const blockingRepeatedAdjCutKeys = new Set<string>();
    const reportedAdjacentCurSubKeys = new Set<string>();

    for (let i = 1; i < input.timelineSegments.length; i++) {
      const prev = input.timelineSegments[i - 1]!;
      const cur = input.timelineSegments[i]!;
      const prevProfile = segmentVisualProfiles[i - 1]!;
      const curProfile = segmentVisualProfiles[i]!;
      if (prev.kind !== "video" || cur.kind !== "video") continue;
      const cutMs = cur.timelineStartMs;
      const sameSource = (prev.sourceBlobDigest && cur.sourceBlobDigest && prev.sourceBlobDigest === cur.sourceBlobDigest)
        || prev.inputSlot === cur.inputSlot;

      // 相邻段（j = i + 1）跨源/重叠背靠背多相位重播跳剪检测：
      // - 优先取切点两侧的原子子镜头（前段尾子镜头 vs 后段首子镜头），兼容切片内含源内硬切的情况；
      // - 要求两段各自具备真实中心带画面演进（区分真实动作重播与 testsrc2/纯静态同机位长镜连续切分）；
      // - 排除相邻双段同机位主讲人 lipSync 活跃口播（细化至子镜头粒度），以及同源正常前向跳剪（由下方 jump_cut 处理）。
      const hasCenterBandProgression = (fps: readonly VisualBandFingerprint[]): boolean => {
        if (fps.length < 2) return false;
        for (let a = 0; a < fps.length; a++) {
          for (let b = a + 1; b < fps.length; b++) {
            const diff = compareVisualFingerprints(fps[a]!, fps[b]!);
            if (diff.trimmedNcc < 0.97 || diff.meanAbsDiff >= 4.0) return true;
          }
        }
        return false;
      };
      const prevLastSub = prevProfile.subShots.at(-1);
      const curFirstSub = curProfile.subShots[0];
      const prevFps = prevLastSub?.fingerprints ?? prevProfile.fingerprints;
      const curFps = curFirstSub?.fingerprints ?? curProfile.fingerprints;
      const isSameSourceForwardJump = sameSource && cur.sourceStartMs >= prev.sourceStartMs + prev.durationMs;
      if (
        prev.durationMs >= 800
        && cur.durationMs >= 800
        && !isSameSourceForwardJump
        && !(isLipSpeakerSubShot(prevProfile, prevLastSub) && isLipSpeakerSubShot(curProfile, curFirstSub))
        && hasCenterBandProgression(prevFps)
        && hasCenterBandProgression(curFps)
      ) {
        const adjMulti = matchVisualFingerprintSequences(
          prevFps,
          curFps,
          {
            ...DEFAULT_VISUAL_REPEAT_THRESHOLDS,
            minMatches: repeatMinMatchesFor(prevFps.length, curFps.length),
          },
        );
        const boundaryCmp = compareVisualFingerprints(prevFps[prevFps.length - 1]!, curFps[0]!);
        let bestEarlierNcc = -1;
        let bestEarlierDiff = Infinity;
        for (let k = 0; k < prevFps.length - 1; k++) {
          const earlierCmp = compareVisualFingerprints(prevFps[k]!, curFps[0]!);
          if (earlierCmp.trimmedNcc > bestEarlierNcc) bestEarlierNcc = earlierCmp.trimmedNcc;
          if (earlierCmp.meanAbsDiff < bestEarlierDiff) bestEarlierDiff = earlierCmp.meanAbsDiff;
        }
        // 真实背靠背重播在切点处发生明显相位回跳（后段首帧与前段早期帧明显比与前段末帧更接近），以此与连续单镜头切分（如 testsrc2）区分。
        const hasReplayReset =
          boundaryCmp.trimmedNcc < bestEarlierNcc - 0.05
          && boundaryCmp.meanAbsDiff > bestEarlierDiff + 4.0;
        const isAdjacentReplay = adjMulti.matched && hasReplayReset;
        if (isAdjacentReplay) {
          blockingRepeatedAdjCutKeys.add(`${prev.shotIndex}:${cur.shotIndex}`);
          reportedAdjacentCurSubKeys.add(`${cur.shotIndex}:${curFirstSub?.subShotIndex ?? 1}`);
          const repNcc = adjMulti.meanMatchedNcc;
          const repHam = Math.round(adjMulti.meanMatchedHamming);
          const repChroma = adjMulti.meanMatchedChromaL1;
          pushDefect({
            code: "repeated_visual",
            severity: "blocking",
            confidence: "high",
            fixability: "free_patch",
            startMs: cur.timelineStartMs,
            endMs: cur.timelineEndMs,
            shotIndex: cur.shotIndex,
            message: `第 ${prev.shotIndex} 镜与相邻第 ${cur.shotIndex} 镜（切点 ${(cutMs / 1000).toFixed(2)}s）发生背靠背同画面重播跳剪（匹配点=${adjMulti.matchedCount}，trimmedNcc=${repNcc.toFixed(3)}，hamming=${repHam}），须局部替换重播段。`,
            evidence: `adjacent_repeated_visual:prevShot=${prev.shotIndex},curShot=${cur.shotIndex},matches=${adjMulti.matchedCount},ncc=${repNcc.toFixed(3)},hamming=${repHam},chroma=${repChroma.toFixed(1)}`,
            suggestedAction: "通过 edit_video(patch) 将重播段替换为允许清单内不同镜头的干净画面，避免相邻同镜重放。",
          });
        }
      }

      if (!sameSource) {
        if (
          !blockingRepeatedAdjCutKeys.has(`${prev.shotIndex}:${cur.shotIndex}`)
          && prev.durationMs >= 500
          && cur.durationMs >= 500
          && crossSourceCutsToCheck.length < MAX_CROSS_SOURCE_CUT_CHECKS
        ) {
          const beforeMs = Math.max(prev.timelineStartMs + 80, cutMs - 120);
          const afterMs = Math.min(cur.timelineEndMs - 80, cutMs + 120);
          if (beforeMs < cutMs && afterMs > cutMs && afterMs < durationMs) {
            crossSourceCutsToCheck.push({ prev, cur, cutMs, beforeMs, afterMs });
          }
        }
        continue;
      }
      const expectedContiguous = prev.sourceStartMs + prev.durationMs;
      const jumpGapMs = Math.abs(cur.sourceStartMs - expectedContiguous);
      if (jumpGapMs >= 250) {
        // 同文件异镜正常硬切防误报：切点前后均为有效实景且视觉差异显著（trimmedNcc < 0.55 && meanAbsDiff > 26.0）时不报 jump_cut。
        const beforeFrame = nearestFrameInSpan(
          prev.timelineStartMs,
          cutMs,
          Math.max(prev.timelineStartMs + 80, cutMs - 160),
        );
        const afterFrame = nearestFrameInSpan(
          cutMs,
          cur.timelineEndMs,
          Math.min(cur.timelineEndMs - 80, cutMs + 160),
          i === input.timelineSegments.length - 1,
        );
        let isDistinctSceneCut = false;
        if (beforeFrame && afterFrame && isUsableSceneFrame(beforeFrame) && isUsableSceneFrame(afterFrame)) {
          const cutCmp = compareVisualFingerprints(beforeFrame.fingerprint, afterFrame.fingerprint);
          if (cutCmp.trimmedNcc < 0.55 && cutCmp.meanAbsDiff > 26.0) {
            isDistinctSceneCut = true;
          }
        }
        if (!isDistinctSceneCut && !blockingRepeatedAdjCutKeys.has(`${prev.shotIndex}:${cur.shotIndex}`)) {
          pushDefect({
            code: "jump_cut",
            severity: "warning",
            confidence: "high",
            fixability: "free_patch",
            startMs: Math.max(0, cutMs - 250),
            endMs: Math.min(durationMs, cutMs + 250),
            shotIndex: cur.shotIndex,
            message: `第 ${prev.shotIndex} 镜与第 ${cur.shotIndex} 镜衔接处（${(cutMs / 1000).toFixed(2)}s）为同源非连续跳剪（源时间跳变 ${jumpGapMs}ms，缺少过渡空镜）。`,
            evidence: `timeline_same_source_jump:slot=${cur.inputSlot},gap=${jumpGapMs}ms`,
            suggestedAction: "可在该切点附近通过 edit_video(patch) 局部插入允许清单内授权空镜遮剪或微调入点。",
          });
        }
      }
    }

    // 全局原子子镜头非紧邻重复画面检测（globalSubIdxB >= globalSubIdxA + 2）：
    // - 将所有视频时间线切片的原子子镜头按时间顺序展平，天然同时覆盖 j >= i + 2、相邻复合切片 j === i + 1（如 [A, B] -> [A]）
    //   以及同一长切片内部跨越两处源内硬切的 A -> B -> A 重播；
    // - 按子镜头粒度排除活跃 lipSync 主讲人子镜头，既防误杀多段主持人出镜，又不放过越过源内硬切带出的 B-roll 重复。
    interface FlatAtomicSubShot {
      parentSeg: DeliveryQcTimelineSegment;
      subShot: VisualSubShotSegment;
      subShotIndex: number;
      totalParentSubShots: number;
      globalSubIdx: number;
      isSpeakerSubShot: boolean;
    }
    const flatSubShots: FlatAtomicSubShot[] = [];
    let globalSubCursor = 0;
    for (const profile of segmentVisualProfiles) {
      if (profile.seg.kind === "video" && profile.seg.durationMs >= 800 && profile.subShots.length > 0) {
        for (const subShot of profile.subShots) {
          flatSubShots.push({
            parentSeg: profile.seg,
            subShot,
            subShotIndex: subShot.subShotIndex,
            totalParentSubShots: profile.subShots.length,
            globalSubIdx: globalSubCursor++,
            isSpeakerSubShot: isLipSpeakerSubShot(profile, subShot),
          });
        }
      } else {
        // 静图或不足 800ms / 无有效纹理帧的切片仍占 1 个全局原子槽，保证被静图隔开的前后两段视频仍能命中隔镜重复。
        globalSubCursor += 1;
      }
    }

    const fmtSec = (ms: number) => (ms / 1000).toFixed(2);
    for (let b = 0; b < flatSubShots.length; b++) {
      const second = flatSubShots[b]!;
      if (second.isSpeakerSubShot) continue;
      if (reportedAdjacentCurSubKeys.has(`${second.parentSeg.shotIndex}:${second.subShotIndex}`)) continue;

      let bestHit: {
        first: FlatAtomicSubShot;
        match: ReturnType<typeof matchVisualFingerprintSequences>;
        overlapMs: number;
      } | null = null;
      for (let a = 0; a < b; a++) {
        const first = flatSubShots[a]!;
        if (second.globalSubIdx < first.globalSubIdx + 2) continue;
        if (first.isSpeakerSubShot) continue;
        if (blockingRepeatedAdjCutKeys.has(`${first.parentSeg.shotIndex}:${second.parentSeg.shotIndex}`)) continue;

        const match = matchVisualFingerprintSequences(
          first.subShot.fingerprints,
          second.subShot.fingerprints,
          {
            ...DEFAULT_VISUAL_REPEAT_THRESHOLDS,
            minMatches: repeatMinMatchesFor(first.subShot.fingerprints.length, second.subShot.fingerprints.length),
          },
        );
        if (!match.matched) continue;
        const stepFirst = first.subShot.durationMs / Math.max(1, first.subShot.fingerprints.length);
        const stepSecond = second.subShot.durationMs / Math.max(1, second.subShot.fingerprints.length);
        const overlapMs = Math.min(
          first.subShot.durationMs,
          second.subShot.durationMs,
          Math.round(match.matchedCount * Math.min(stepFirst, stepSecond)),
        );
        if (
          !bestHit
          || match.matchedCount > bestHit.match.matchedCount
          || (match.matchedCount === bestHit.match.matchedCount && match.meanMatchedNcc > bestHit.match.meanMatchedNcc)
        ) {
          bestHit = { first, match, overlapMs };
        }
      }
      if (!bestHit) continue;
      const { first, match, overlapMs } = bestHit;
      const firstSub = first.subShot;
      const secondSub = second.subShot;
      const firstSplit = first.totalParentSubShots > 1;
      const secondSplit = second.totalParentSubShots > 1;
      const sameParentShot = first.parentSeg.shotIndex === second.parentSeg.shotIndex;
      const isHighConfidenceReplay =
        match.meanMatchedNcc >= 0.92
        && match.meanMatchedHamming <= 9
        && overlapMs >= 1200;
      const firstDesc = firstSplit
        ? first.subShotIndex > 1
          ? `前文第 ${first.parentSeg.shotIndex} 镜子镜头 #${first.subShotIndex}（${fmtSec(firstSub.startMs)}–${fmtSec(firstSub.endMs)}s，越过源内硬切）`
          : `前文第 ${first.parentSeg.shotIndex} 镜子镜头 #${first.subShotIndex}（${fmtSec(firstSub.startMs)}–${fmtSec(firstSub.endMs)}s，切片内含源内硬切）`
        : `前文第 ${first.parentSeg.shotIndex} 镜（${fmtSec(firstSub.startMs)}–${fmtSec(firstSub.endMs)}s）`;
      const secondDesc = secondSplit
        ? `第 ${second.parentSeg.shotIndex} 镜子镜头 #${second.subShotIndex}（${fmtSec(secondSub.startMs)}–${fmtSec(secondSub.endMs)}s）`
        : `第 ${second.parentSeg.shotIndex} 镜（${fmtSec(secondSub.startMs)}–${fmtSec(secondSub.endMs)}s）`;
      const highConfPrefix = isHighConfidenceReplay && (firstSplit || secondSplit)
        ? `高置信跨段子镜头复播（重叠约 ${fmtSec(overlapMs)}s），`
        : "";
      const suggestedAction = sameParentShot
        ? `核对第 ${second.parentSeg.shotIndex} 镜内部是否包含循环重复剪辑，建议用 edit_video(patch) 截断第 ${second.parentSeg.shotIndex} 镜在 ${fmtSec(secondSub.startMs)}s 之后的重复子镜头或替换为未使用镜头。`
        : firstSplit && first.subShotIndex > 1
          ? `核对两段是否来自合集或重复源素材，建议用 edit_video(patch) 替换后段（${fmtSec(secondSub.startMs)}–${fmtSec(secondSub.endMs)}s）为未使用的允许镜头，或截断前段第 ${first.parentSeg.shotIndex} 镜在 ${fmtSec(firstSub.startMs)}s 源内硬切后的越切部分。`
          : firstSplit
            ? `核对两段是否来自合集或重复源素材，建议用 edit_video(patch) 替换后段（${fmtSec(secondSub.startMs)}–${fmtSec(secondSub.endMs)}s）为未使用的允许镜头，或调整前段第 ${first.parentSeg.shotIndex} 镜区间避免跨子镜头重播。`
            : "核对两段是否来自合集或重复源素材，建议用 edit_video(patch) 替换后段为未使用的允许镜头。";

      pushDefect({
        code: "repeated_visual",
        severity: "warning",
        confidence: "high",
        fixability: "free_patch",
        startMs: secondSub.startMs,
        endMs: secondSub.endMs,
        shotIndex: second.parentSeg.shotIndex,
        message: `${secondDesc}与${firstDesc}主画面高度重复（${highConfPrefix}匹配点=${match.matchedCount}，trimmedNcc=${match.meanMatchedNcc.toFixed(3)}，hamming=${Math.round(match.meanMatchedHamming)}）。`,
        evidence: `cross_segment_repeated_visual:firstShot=${first.parentSeg.shotIndex},firstSub=${firstSub.startMs}-${firstSub.endMs}ms,secondShot=${second.parentSeg.shotIndex},secondSub=${secondSub.startMs}-${secondSub.endMs}ms,matches=${match.matchedCount},ncc=${match.meanMatchedNcc.toFixed(3)},hamming=${Math.round(match.meanMatchedHamming)},chroma=${match.meanMatchedChromaL1.toFixed(1)},overlapMs=${overlapMs}${firstSplit || secondSplit ? ",subShotSplit=1" : ""}${isHighConfidenceReplay ? ",highConfidence=1" : ""}`,
        suggestedAction,
      });
    }

    // 跨源相邻视频切点视觉连续性复核提醒：仅取纵向中间 60% 主画面带（剔除上下字幕与黑边），高度近似时仅发 warning 提醒人工/导演复核。
    if (crossSourceCutsToCheck.length > 0 && input.filePath) {
      const uniqueTimes = [...new Set(crossSourceCutsToCheck.flatMap(item => [item.beforeMs, item.afterMs]))];
      const sampledByTime = new Map<number, Buffer | null>();
      await Promise.all(
        uniqueTimes.map(async tMs => {
          const rgb = await decodeLowResRgbSampleFrame(input.filePath, tMs, ffmpegPath, input.signal);
          sampledByTime.set(tMs, rgb);
        }),
      );
      for (const item of crossSourceCutsToCheck) {
        const beforeRgb = sampledByTime.get(item.beforeMs);
        const afterRgb = sampledByTime.get(item.afterMs);
        if (!beforeRgb || !afterRgb) continue;
        const { ncc: bandNcc, meanAbsDiff } = computeMiddleBandSimilarity(beforeRgb, afterRgb);
        if (bandNcc >= 0.86 && meanAbsDiff <= 18.0) {
          pushDefect({
            code: "jump_cut",
            severity: "warning",
            confidence: "medium",
            fixability: "free_patch",
            startMs: Math.max(0, item.cutMs - 250),
            endMs: Math.min(durationMs, item.cutMs + 250),
            shotIndex: item.cur.shotIndex,
            message: `第 ${item.prev.shotIndex} 镜与第 ${item.cur.shotIndex} 镜跨源切点（${(item.cutMs / 1000).toFixed(2)}s）前后主画面构图/景别高度近似（ncc=${bandNcc.toFixed(3)}, diff=${meanAbsDiff.toFixed(1)}），请核对是否为无意义同景别重复或近似轴向跳剪。`,
            evidence: `cross_source_visual_similarity:ncc=${bandNcc.toFixed(3)},diff=${meanAbsDiff.toFixed(1)}`,
            suggestedAction: "请结合该切点帧复核视觉衔接；若属无意义重复或轴向跳剪，可通过 edit_video(patch) 插入不同景别空镜或微调镜头切换；若属合理刻意衔接可保留。",
          });
        }
      }
    }

    // 保原声核查：若用户要求保原声，任何含源音频的视频段不得被静音（originalGain === 0）。
    if (input.constraints.preserveOriginalAudio) {
      for (const seg of input.timelineSegments) {
        if (seg.kind === "video" && seg.sourceHasAudio !== false && seg.originalGain <= 0) {
          pushDefect({
            code: "original_audio_muted",
            severity: "blocking",
            confidence: "high",
            fixability: "free_patch",
            startMs: seg.timelineStartMs,
            endMs: seg.timelineEndMs,
            shotIndex: seg.shotIndex,
            respectUserLocks: false,
            message: `用户要求保留原声，但第 ${seg.shotIndex} 镜（${(seg.timelineStartMs / 1000).toFixed(2)}–${(seg.timelineEndMs / 1000).toFixed(2)}s）原声增益为 0。`,
            evidence: `original_gain_zero:shot=${seg.shotIndex}`,
            suggestedAction: "通过 edit_video(patch) 恢复该段原声增益（originalGain / segmentGains），勿破坏画面与锁点。",
          });
        }
      }
    }
  }

  // —— 6) 音画时长偏差与声画/口型脱节风险 ——
  const avDriftMs = input.audioDurationDriftMs
    ?? (input.facts.hasAudio && input.facts.audioDurationMs !== undefined
      ? Math.abs(input.facts.audioDurationMs - input.facts.videoDurationMs)
      : 0);
  if (input.expectAudio && avDriftMs >= 150) {
    const minEnd = Math.min(input.facts.audioDurationMs ?? durationMs, durationMs);
    pushDefect({
      code: "av_sync_drift",
      severity: "blocking",
      confidence: "high",
      fixability: "free_patch",
      startMs: minEnd,
      endMs: durationMs,
      message: `音轨与画轨时长偏差达 ${avDriftMs}ms，存在声画错位风险。`,
      evidence: `av_duration_drift:${avDriftMs}ms`,
      suggestedAction: "核对音画对齐参数并重新封装对齐音轨与画面时长。",
    });
  }

  if (hasRealMotion && input.facts.hasAudio && scan.audioBuckets.length > 0 && scan.frames.length > 2) {
    // 检测“声音活跃但视频段长时间冻结”与“画面持续明显运动但预期有声时段全程静音”的局部脱节风险。
    for (const freeze of scan.freezeIntervals) {
      const seg = locateSegment(input.timelineSegments, freeze.startMs, freeze.endMs);
      if (seg?.kind === "image" || freeze.durationMs < 1400) continue;
      const activeAudio = scan.audioBuckets.filter(b => overlaps(b.startMs, b.endMs, freeze.startMs, freeze.endMs) && b.rms >= 0.025);
      if (activeAudio.length >= 4) {
        pushDefect({
          code: "lip_sync_risk",
          severity: "warning",
          confidence: "medium",
          fixability: input.constraints.visualFramesAllowed ? "visual_review_needed" : "free_patch",
          startMs: freeze.startMs,
          endMs: freeze.endMs,
          message: `${(freeze.startMs / 1000).toFixed(2)}–${(freeze.endMs / 1000).toFixed(2)}s 音轨持续有声但视频画面静止，存在口型/声画脱节风险（仅本机信号判断，非唇音认证）。`,
          evidence: `audio_active_on_frozen_video:activeBuckets=${activeAudio.length}`,
          suggestedAction: "核查该时段画面与音轨对齐情况，必要时局部换画或调整 timeAnchors。",
        });
      }
    }
  }

  // —— 7) 音乐与音频质量（全程静音 / 持续削波失真 / 预期配乐窗无声 / 配乐盖过人声） ——
  if (input.facts.hasAudio && input.expectAudibleAudio && input.allSilent) {
    pushDefect({
      code: "audio_all_silent",
      severity: "blocking",
      confidence: "high",
      fixability: "free_patch",
      startMs: 0,
      endMs: durationMs,
      message: "预期存在可听声音，但成片音轨全程接近静音。",
      evidence: "decoded_all_silent_audio",
      suggestedAction: "检查原声/旁白/音乐增益配置，通过 edit_video(patch) 恢复可听音轨。",
    });
  }

  if (scan.audioBuckets.length > 0) {
    // 持续削波失真检测：区分真正削顶失真（低波峰因数 peak/rms <= 1.25 且高响度，或贴顶 >= 0.995 比例 >= 25%）与纯净满幅正弦波（波峰因数 1.414、贴顶比例仅 6.3%）。
    const clippedRanges: TimeRangeMs[] = [];
    for (let i = 0; i < scan.audioBuckets.length; i++) {
      const b = scan.audioBuckets[i]!;
      const crest = b.rms > 0.01 ? b.peak / b.rms : 99;
      if (b.clippedRatio >= 0.25 || (b.rms >= 0.55 && crest <= 1.25)) {
        clippedRanges.push({ startMs: b.startMs, endMs: Math.min(durationMs, b.endMs) });
      }
    }
    for (const rng of mergeContiguousRanges(clippedRanges, AUDIO_BUCKET_MS)) {
      if (rng.endMs - rng.startMs >= 500) {
        pushDefect({
          code: "music_clipping",
          severity: "warning",
          confidence: "high",
          fixability: "free_patch",
          startMs: rng.startMs,
          endMs: rng.endMs,
          message: `音频 ${(rng.startMs / 1000).toFixed(2)}–${(rng.endMs / 1000).toFixed(2)}s 出现持续数字削波失真风险。`,
          evidence: `decoded_pcm_clipping:${rng.startMs}-${rng.endMs}ms`,
          suggestedAction: "通过 edit_video(patch) 降低配乐或混音增益并启用响度归一化。",
        });
      }
    }

    // 预期配乐窗缺失/全静音
    if (input.music && input.music.gain > 0) {
      const musicWindows = input.music.windows?.length
        ? input.music.windows.filter(w => w.durationMs > 0).map(w => ({ startMs: w.startMs, endMs: Math.min(durationMs, w.startMs + w.durationMs) }))
        : [{ startMs: 0, endMs: durationMs }];
      for (const win of musicWindows) {
        const winBuckets = scan.audioBuckets.filter(b => overlaps(b.startMs, b.endMs, win.startMs, win.endMs));
        if (winBuckets.length >= 4 && winBuckets.every(b => b.rms < 0.002)) {
          pushDefect({
            code: "music_missing",
            severity: "blocking",
            confidence: "high",
            fixability: "free_patch",
            startMs: win.startMs,
            endMs: win.endMs,
            message: `预期配乐区间 ${(win.startMs / 1000).toFixed(2)}–${(win.endMs / 1000).toFixed(2)}s 解码后无有效音频信号。`,
            evidence: `music_window_silent:${win.startMs}-${win.endMs}ms`,
            suggestedAction: "核对配乐输入槽位与增益配置，仅修复音频混音不改动已合格画面。",
          });
        }
      }

      // 配乐盖过人声风险：存在人声（旁白或可听原声）且 music.gain 偏高且未设避让或避让不足
      const hasVoice = Boolean(
        (input.narration && input.narration.gain > 0)
        || input.timelineSegments?.some(s => s.kind === "video" && s.originalGain > 0 && s.sourceHasAudio !== false),
      );
      const voiceGain = input.narration?.gain ?? 1;
      if (hasVoice && input.music.gain >= 0.75 * voiceGain && Math.abs(input.music.duckingDb ?? 0) < 3) {
        const startMs = input.narration?.timelineStartMs ?? 0;
        const endMs = input.narration?.durationMs ? Math.min(durationMs, startMs + input.narration.durationMs) : durationMs;
        pushDefect({
          code: "music_drowning_voice",
          severity: "warning",
          confidence: "medium",
          fixability: "free_patch",
          startMs,
          endMs,
          message: `配乐增益（${input.music.gain}）接近或超过人声增益且未设足够对白避让，存在背景音乐压过人声风险。`,
          evidence: `music_gain=${input.music.gain},voice_gain=${voiceGain},duckingDb=${input.music.duckingDb ?? 0}`,
          suggestedAction: "通过 edit_video(patch) 调低 music.gain 并配置 audioMix.musicDuckingDb（如 -8~-12dB），保持画面不变。",
        });
      }
    }
  }

  // —— 8) 字幕与数据字卡数字、乱码占位、时序边界校验 ——
  const referenceEntries: AnchoredNumberToken[] = [];
  for (const src of input.expectedTexts ?? []) {
    referenceEntries.push(...extractAnchoredNumbers(src.text));
  }
  const uniqueReferenceAnchors = buildUniqueAnchorIndex(referenceEntries);

  if (input.subtitles) {
    const subFixability: DeliveryQcFixability = input.subtitles.approvedOrManual
      ? "requires_user_confirmation"
      : "free_patch";
    for (const msg of input.subtitles.layoutIssueMessages ?? []) {
      pushDefect({
        code: "subtitle_out_of_bounds",
        severity: "blocking",
        confidence: "high",
        fixability: subFixability,
        startMs: 0,
        endMs: durationMs,
        message: `字幕布局存在越界/重叠问题：${msg}`,
        evidence: "subtitle_layout_issue",
        suggestedAction: input.subtitles.approvedOrManual
          ? "该字幕轨已认可或经手改，不擅自修改，请提示用户在工作台调整布局。"
          : "通过 edit_video(patch) 调整字幕安全区布局，不改动已认可文案。",
      });
    }

    let prevEnd = -1;
    for (const cue of input.subtitles.cues) {
      const cueText = cue.text.trim();
      if (!cueText || GARBLED_SUBTITLE_RE.test(cueText)) {
        pushDefect({
          code: "subtitle_text_defect",
          severity: "blocking",
          confidence: "high",
          fixability: subFixability,
          startMs: cue.startMs,
          endMs: cue.endMs,
          message: `字幕 ${(cue.startMs / 1000).toFixed(2)}–${(cue.endMs / 1000).toFixed(2)}s 含空内容或乱码/占位符。`,
          evidence: `subtitle_garbled_cue:${cue.startMs}-${cue.endMs}ms`,
          suggestedAction: input.subtitles.approvedOrManual
            ? "该字幕轨已认可/手改，禁止静默覆盖，请如实向用户报告问题时段。"
            : "修正或重对齐该问题字幕条目后再复校。",
        });
      }
      if (cue.endMs <= cue.startMs || cue.endMs > durationMs + 120 || cue.startMs < prevEnd - 20) {
        pushDefect({
          code: "subtitle_timing_defect",
          severity: "blocking",
          confidence: "high",
          fixability: subFixability,
          startMs: Math.max(0, cue.startMs),
          endMs: Math.min(durationMs, Math.max(cue.startMs, cue.endMs)),
          message: `字幕时码异常（${(cue.startMs / 1000).toFixed(2)}–${(cue.endMs / 1000).toFixed(2)}s 越界或与前条重叠）。`,
          evidence: `subtitle_timing_invalid:${cue.startMs}-${cue.endMs}ms,prevEnd=${prevEnd}ms`,
          suggestedAction: input.subtitles.approvedOrManual
            ? "该字幕轨已认可/手改，请向用户报告重叠或越界时码，不擅自覆盖。"
            : "调整字幕时间偏移或裁齐时码后复校。",
        });
      }
      prevEnd = Math.max(prevEnd, cue.endMs);

      // 与旁白/已认可文稿核对数字、单位与可靠锚点一致性（移除全局 numericValue 兜底放过单位错与互换）
      if (referenceEntries.length > 0) {
        const cueNums = extractAnchoredNumbers(cueText);
        const mismatched = findMismatchedQcNumbers(cueNums, referenceEntries, uniqueReferenceAnchors);
        if (mismatched.length > 0) {
          pushDefect({
            code: "subtitle_number_mismatch",
            severity: "blocking",
            confidence: "high",
            fixability: subFixability,
            startMs: cue.startMs,
            endMs: cue.endMs,
            message: `字幕 ${(cue.startMs / 1000).toFixed(2)}–${(cue.endMs / 1000).toFixed(2)}s 出现与旁白/原稿不一致的数字（共 ${mismatched.length} 处数值差异）。`,
            evidence: `subtitle_number_mismatch:${cue.startMs}-${cue.endMs}ms,values=${mismatched.map(m => m.canonical).join(",")}`,
            suggestedAction: input.subtitles.approvedOrManual
              ? "字幕轨已认可或经手改，不擅自改动原文；如实披露数字不一致的时段供用户核对。"
              : "核对原稿数字并修正字幕/数据字卡后复校成片。",
          });
        }
      }
    }
  }

  // 数据字卡数字与越界核对
  if (input.dataCards?.length) {
    for (const card of input.dataCards) {
      const cardText = [card.label, card.value, card.unit].filter(Boolean).join(" ");
      if (GARBLED_SUBTITLE_RE.test(cardText)) {
        pushDefect({
          code: "data_card_number_mismatch",
          severity: "blocking",
          confidence: "high",
          fixability: "free_patch",
          startMs: card.startMs,
          endMs: card.endMs,
          message: `数据字卡 ${(card.startMs / 1000).toFixed(2)}–${(card.endMs / 1000).toFixed(2)}s 含异常占位符/乱码。`,
          evidence: `data_card_garbled:${card.startMs}-${card.endMs}ms`,
          suggestedAction: "通过 edit_video(patch) 仅修正该数据字卡数值或移除占位字卡，不改动已合格画面。",
        });
      } else if (referenceEntries.length > 0) {
        const cardNums = extractAnchoredNumbers(cardText);
        const mismatched = findMismatchedQcNumbers(cardNums, referenceEntries, uniqueReferenceAnchors, card.label);
        if (mismatched.length > 0) {
          pushDefect({
            code: "data_card_number_mismatch",
            severity: "blocking",
            confidence: "high",
            fixability: "free_patch",
            startMs: card.startMs,
            endMs: card.endMs,
            message: `数据字卡 ${(card.startMs / 1000).toFixed(2)}–${(card.endMs / 1000).toFixed(2)}s 数值与旁白/原稿不一致（检测到 ${mismatched.map(m => m.canonical).join("、")}）。`,
            evidence: `data_card_number_mismatch:${card.startMs}-${card.endMs}ms,values=${mismatched.map(m => m.canonical).join(",")}`,
            suggestedAction: "通过 edit_video(patch) 局部修正该数据字卡数字并复校。",
          });
        }
      }
    }
  }

  const expected = input.effectParameters ? requestedEffects(input.effectParameters) : [];
  const evidence = input.effectVerification?.totalFrames === input.facts.frameCount ? input.effectVerification : undefined;
  const lipTargets = expected.filter(e => e.kind === "lip");
  for (const e of expected) {
    if (e.kind !== "patch" || verifiedCoverage(evidence, e)) continue;
    const fps = input.effectParameters!.fps;
    pushDefect({
      code: "effect_coverage", severity: "warning", confidence: "high", fixability: "visual_review_needed",
      startMs: e.requested[0] * 1000 / fps, endMs: e.requested[1] * 1000 / fps,
      message: `画面贴片 #${e.index + 1} 的持续合成、边界或成片覆盖证据不足，保留待核。`,
      evidence: `patch_coverage_unverified:index=${e.index}`,
    });
  }
  if (expected.some(e => e.kind === "patch")) {
    unverifiedChecks.push({ item: "visual_semantics", reason: "贴片技术检测无法确认目标身份、遮挡关系与跟踪是否贴合。" });
  }

  // —— 8.5) 真实授权口型回执、覆盖度、词界/发声停顿代表时点与本机嘴部真帧核验 ——
  // 仅当源指令明确委托真口型或 finishing_qc.lipSync 已记录授权口型执行时启用，绝不影响普通无口型任务。
  const clampTime = (ms: number) => Math.max(0, Math.min(Math.max(0, durationMs - 40), Math.round(ms)));
  const hasPointLimit = input.constraints.allowedFrameTimesMs.length > 0;
  const hasRangeLimit = input.constraints.allowedFrameRangesMs.length > 0;
  const inAllowedLimit = (ms: number): boolean => {
    if (!hasPointLimit && !hasRangeLimit) return true;
    if (input.constraints.allowedFrameTimesMs.includes(ms)) return true;
    return input.constraints.allowedFrameRangesMs.some(r => ms >= r.startMs && ms <= r.endMs);
  };

  let lipSyncAudit: DeliveryQcLipSyncAudit | undefined;
  const lipSyncCheckActive = lipTargets.length > 0 || Boolean(input.constraints.explicitLipSyncRequested) || Boolean(input.lipSync?.authorized);
  if (lipSyncCheckActive) {
    const fineBuckets = scan.fineAudioBuckets;
    const audioRmsAt = (ms: number): number | null => {
      if (fineBuckets.length === 0) return null;
      let best: { startMs: number; endMs: number; rms: number } | undefined;
      let bestDist = Infinity;
      for (const b of fineBuckets) {
        if (ms >= b.startMs && ms <= b.endMs) return b.rms;
        const mid = (b.startMs + b.endMs) / 2;
        const d = Math.abs(mid - ms);
        if (d < bestDist) {
          bestDist = d;
          best = b;
        }
      }
      return best && bestDist <= 150 ? best.rms : null;
    };

    // 构建发声与相邻停顿区间：优先词界 -> 字幕条 -> 本机 50ms PCM 能量与静音区间。
    const wordPunctOnlyRe = /^[\s\p{P}\p{S}]+$/u;
    const rawWordRanges: TimeRangeMs[] = (input.speechWords ?? [])
      .filter(w =>
        Number.isFinite(w.startMs)
        && Number.isFinite(w.endMs)
        && w.endMs > w.startMs
        && w.startMs < durationMs
        && (!w.text || !wordPunctOnlyRe.test(w.text)),
      )
      .map(w => ({ startMs: Math.max(0, Math.round(w.startMs)), endMs: Math.min(durationMs, Math.round(w.endMs)) }))
      .filter(w => w.endMs > w.startMs)
      .sort((a, b) => a.startMs - b.startMs);

    const rawCueRanges: TimeRangeMs[] = (input.subtitles?.cues ?? [])
      .filter(c => c.text.trim().length > 0 && c.endMs > c.startMs && c.startMs < durationMs)
      .map(c => ({ startMs: Math.max(0, Math.round(c.startMs)), endMs: Math.min(durationMs, Math.round(c.endMs)) }))
      .filter(c => c.endMs > c.startMs)
      .sort((a, b) => a.startMs - b.startMs);

    const sortedRms = fineBuckets.map(b => b.rms).filter(r => r > 0.005).sort((a, b) => a - b);
    const p80Rms = sortedRms.length > 0 ? sortedRms[Math.min(sortedRms.length - 1, Math.floor(sortedRms.length * 0.8))]! : 0;
    const voicedRmsThreshold = Math.max(0.02, p80Rms * 0.35);
    const silentRmsThreshold = Math.max(0.012, p80Rms * 0.22);

    const decodedVoicedRanges = mergeContiguousRanges(
      fineBuckets
        .filter(b => b.rms >= voicedRmsThreshold)
        .map(b => ({ startMs: b.startMs, endMs: Math.min(durationMs, b.endMs) })),
      120,
    );
    const decodedSilentRanges = mergeContiguousRanges([
      ...input.silenceIntervals.map(s => ({ startMs: s.startMs, endMs: Math.min(durationMs, s.endMs) })),
      ...fineBuckets
        .filter(b => b.rms <= silentRmsThreshold)
        .map(b => ({ startMs: b.startMs, endMs: Math.min(durationMs, b.endMs) })),
    ], 80).filter(r => r.endMs - r.startMs >= 120);

    const voicedAtomRanges: TimeRangeMs[] = rawWordRanges.length > 0
      ? rawWordRanges
      : rawCueRanges.length > 0
        ? rawCueRanges
        : decodedVoicedRanges;

    const pauseRangesFromBoundaries = (atoms: readonly TimeRangeMs[]): TimeRangeMs[] => {
      if (atoms.length === 0) return [];
      const gaps: TimeRangeMs[] = [];
      if (atoms[0]!.startMs >= 160) gaps.push({ startMs: 0, endMs: atoms[0]!.startMs });
      for (let i = 1; i < atoms.length; i++) {
        const prevEnd = atoms[i - 1]!.endMs;
        const curStart = atoms[i]!.startMs;
        if (curStart - prevEnd >= 160) {
          gaps.push({ startMs: prevEnd, endMs: curStart });
        }
      }
      const tailStart = atoms[atoms.length - 1]!.endMs;
      if (durationMs - tailStart >= 160) gaps.push({ startMs: tailStart, endMs: durationMs });
      return gaps;
    };

    const boundaryPauseRanges = rawWordRanges.length > 0
      ? pauseRangesFromBoundaries(rawWordRanges)
      : rawCueRanges.length > 0
        ? pauseRangesFromBoundaries(rawCueRanges)
        : [];
    const allPauseRanges = mergeContiguousRanges([...boundaryPauseRanges, ...decodedSilentRanges], 80)
      .filter(r => r.endMs - r.startMs >= 120);

    const receipt = input.lipSync ?? null;
    const receiptSegments: readonly PersistedLipSyncSegmentAudit[] = Array.isArray(receipt?.segments)
      ? receipt.segments
      : [];
    const receiptPresent = receipt !== null && Array.isArray(receipt.segments);
    const receiptAuthorized = Boolean(receiptPresent && receipt.authorized === true && receipt.identityConstraint !== "unverified_blocked" && !input.constraints.lipSyncBlockedReason);
    const frameW = input.facts.displayWidth ?? input.facts.width;
    const frameH = input.facts.displayHeight ?? input.facts.height;
    const fallbackRanges: TimeRangeMs[] = [];
    const uncoveredRanges: TimeRangeMs[] = [];
    let hasReceiptMissingDefect = false;
    let hasFallbackDefect = false;
    let hasCoverageDefect = false;
    let hasMouthRoiMissingDefect = false;
    let hasLocalMouthDefect = false;

    const formatSpan = (s: number, e: number) => `${(s / 1000).toFixed(2)}–${(e / 1000).toFixed(2)}s`;

    // 1) 回执缺失 / 未启用 / 空分段（明确委托真口型时严禁放行或假通过）
    if (!receiptPresent || !receiptAuthorized || receiptSegments.length === 0) {
      hasReceiptMissingDefect = true;
      const defaultSpan: TimeRangeMs = voicedAtomRanges.length > 0
        ? { startMs: voicedAtomRanges[0]!.startMs, endMs: voicedAtomRanges[voicedAtomRanges.length - 1]!.endMs }
        : { startMs: 0, endMs: durationMs };
      const reasonDesc = !receiptPresent
        ? "已明确委托真口型，但成片缺少 finishing_qc.lipSync 实际口型执行回执（未启用或未落盘证据）"
        : !receiptAuthorized
          ? input.constraints.lipSyncBlockedReason ?? "已明确委托真口型，但实际渲染口型授权或身份约束未放行"
          : "已明确委托真口型，但 finishing_qc.lipSync 未记录任何有效口型处理分段";
      pushDefect({
        code: "lip_sync_risk",
        severity: "blocking",
        confidence: "high",
        fixability: input.constraints.visualFramesAllowed ? "visual_review_needed" : "free_patch",
        startMs: defaultSpan.startMs,
        endMs: defaultSpan.endMs,
        message: `${formatSpan(defaultSpan.startMs, defaultSpan.endMs)} ${reasonDesc}，不得宣称口型已验证。`,
        evidence: !receiptPresent
          ? "lip_sync_receipt_missing"
          : !receiptAuthorized
            ? "lip_sync_receipt_unauthorized"
            : "lip_sync_receipt_empty_segments",
        suggestedAction: "如实披露口型未启用或回执缺失的时段，勿仅凭元数据或单帧宣称口型合格。",
      });
    }

    // 2) 分段回执逐段审计（applied / partial_fallback / fallback_original / skipped 及零生效帧/接缝/张合/mouthRoi 校验）
    // 隐式全片模式（未显式指定 lipSync.segmentIndices）下，无人空镜/非视频静图/旁白后尾镜在存在真实人物口播段时免报阻断；
    // 显式指定 segmentIndices 或全片 0 段人物生效时仍 100% 保持阻断。
    const rawLipSyncConfig = input.effectParameters?.lipSync;
    const hasExplicitLipSegmentIndices = Boolean(
      rawLipSyncConfig
      && typeof rawLipSyncConfig === "object"
      && Array.isArray(rawLipSyncConfig.segmentIndices)
      && rawLipSyncConfig.segmentIndices.length > 0,
    );
    const implicitExemptSkipReasons = new Set(["NON_SPEAKER_BROLL", "NON_VIDEO", "NO_NARRATION_OVERLAP"]);
    const isImplicitExemptLipSkipSeg = (seg: PersistedLipSyncSegmentAudit): boolean =>
      !hasExplicitLipSegmentIndices
      && seg.status === "skipped"
      && typeof seg.reasonCode === "string"
      && implicitExemptSkipReasons.has(seg.reasonCode);
    const brollSkippedSegments = receiptSegments.filter(isImplicitExemptLipSkipSeg);
    const activeSpeakerReceiptSegments = receiptSegments.filter(seg => !isImplicitExemptLipSkipSeg(seg));
    const hasAnySpeakerReceipt = activeSpeakerReceiptSegments.some(
      seg => seg.status === "applied" || seg.status === "partial_fallback" || seg.status === "fallback_original",
    );
    const brollSkippedIndexSet = new Set(brollSkippedSegments.map(seg => seg.segmentIndex));

    const appliedSegments: PersistedLipSyncSegmentAudit[] = [];
    const validMouthRoiBySeg = new Map<number, PersistedLipMouthRoi>();
    for (const seg of receiptSegments) {
      const sMs = Math.max(0, Math.min(durationMs, Math.round(seg.startMs)));
      const eMs = Math.max(sMs, Math.min(durationMs, Math.round(seg.endMs)));
      const reasonSuffix = seg.reasonCode ? `（原因码：${seg.reasonCode}）` : "";
      if (eMs <= sMs || seg.startMs >= durationMs) {
        hasCoverageDefect = true;
        uncoveredRanges.push({ startMs: sMs, endMs: Math.min(durationMs, Math.max(eMs, sMs + 1)) });
        pushDefect({
          code: "lip_sync_risk",
          severity: "blocking",
          confidence: "high",
          fixability: input.constraints.visualFramesAllowed ? "visual_review_needed" : "free_patch",
          startMs: sMs,
          endMs: Math.min(durationMs, Math.max(eMs, sMs + 1)),
          message: `口型分段 #${seg.segmentIndex} 时码范围无效或超出成片时长（${seg.startMs}-${seg.endMs}ms），缺少有效证据。`,
          evidence: `lip_sync_segment_invalid_range:seg=${seg.segmentIndex}`,
        });
        continue;
      }
      if (isImplicitExemptLipSkipSeg(seg)) {
        // 隐式全片豁免段（NON_SPEAKER_BROLL / NON_VIDEO / NO_NARRATION_OVERLAP）：存在真实人物口播回执时免阻断；全片全豁免由下方防漏底线拦截。
        continue;
      }
      if (seg.status === "fallback_original") {
        hasFallbackDefect = true;
        fallbackRanges.push({ startMs: sMs, endMs: eMs });
        pushDefect({
          code: "lip_sync_risk",
          severity: "blocking",
          confidence: "high",
          fixability: input.constraints.visualFramesAllowed ? "visual_review_needed" : "free_patch",
          startMs: sMs,
          endMs: eMs,
          message: `${formatSpan(sMs, eMs)}（口型段 #${seg.segmentIndex}）已整段回退原画面（fallback_original，activeFrames=${seg.activeFrames}，protectedFrames=${seg.protectedFrames}）${reasonSuffix}，未完成真口型同步。`,
          evidence: `lip_sync_receipt_fallback_original:seg=${seg.segmentIndex},active=${seg.activeFrames},protected=${seg.protectedFrames}${seg.reasonCode ? `,reason=${seg.reasonCode}` : ""}`,
          suggestedAction: "如实披露该回退时段及原因，勿宣称该段口型已通过；如允许清单内有清晰正面备选镜可局部替换。",
        });
        continue;
      }
      if (seg.status === "skipped") {
        hasFallbackDefect = true;
        fallbackRanges.push({ startMs: sMs, endMs: eMs });
        pushDefect({
          code: "lip_sync_risk",
          severity: "blocking",
          confidence: "high",
          fixability: input.constraints.visualFramesAllowed ? "visual_review_needed" : "free_patch",
          startMs: sMs,
          endMs: eMs,
          message: `${formatSpan(sMs, eMs)}（口型段 #${seg.segmentIndex}）被跳过未执行口型同步（skipped）${reasonSuffix}。`,
          evidence: `lip_sync_receipt_skipped:seg=${seg.segmentIndex}${seg.reasonCode ? `,reason=${seg.reasonCode}` : ""}`,
          suggestedAction: "如实披露跳过时段及原因，不得标为口型已核验。",
        });
        continue;
      }
      if (seg.status === "partial_fallback") {
        hasFallbackDefect = true;
        fallbackRanges.push({ startMs: sMs, endMs: eMs });
        const detailParts = [
          `activeFrames=${seg.activeFrames}`,
          `protectedFrames=${seg.protectedFrames}`,
          ...(seg.multiFaceFrames !== undefined && seg.multiFaceFrames > 0 ? [`multiFaceFrames=${seg.multiFaceFrames}`] : []),
          ...(seg.occludedFrames !== undefined && seg.occludedFrames > 0 ? [`occludedFrames=${seg.occludedFrames}`] : []),
        ];
        pushDefect({
          code: "lip_sync_risk",
          severity: "blocking",
          confidence: "high",
          fixability: input.constraints.visualFramesAllowed ? "visual_review_needed" : "free_patch",
          startMs: sMs,
          endMs: eMs,
          message: `${formatSpan(sMs, eMs)}（口型段 #${seg.segmentIndex}）仅部分帧生效并触发保护回退（partial_fallback，${detailParts.join("，")}）${reasonSuffix}，不得宣称全段合格。`,
          evidence: `lip_sync_receipt_partial_fallback:seg=${seg.segmentIndex},${detailParts.join(",")}${seg.reasonCode ? `,reason=${seg.reasonCode}` : ""}`,
          suggestedAction: "抽取该段代表帧核查回退衔接处，并如实向用户披露回退时段与受保护帧情况。",
        });
        continue;
      }
      if (seg.status !== "applied") {
        hasFallbackDefect = true;
        fallbackRanges.push({ startMs: sMs, endMs: eMs });
        pushDefect({
          code: "lip_sync_risk",
          severity: "blocking",
          confidence: "high",
          fixability: input.constraints.visualFramesAllowed ? "visual_review_needed" : "free_patch",
          startMs: sMs,
          endMs: eMs,
          message: `${formatSpan(sMs, eMs)}（口型段 #${seg.segmentIndex}）口型回执状态异常（${String(seg.status)}），无法确认已生效。`,
          evidence: `lip_sync_receipt_unexpected_status:seg=${seg.segmentIndex}`,
        });
        continue;
      }
      if (!Number.isFinite(seg.activeFrames) || seg.activeFrames <= 0) {
        hasFallbackDefect = true;
        fallbackRanges.push({ startMs: sMs, endMs: eMs });
        pushDefect({
          code: "lip_sync_risk",
          severity: "blocking",
          confidence: "high",
          fixability: input.constraints.visualFramesAllowed ? "visual_review_needed" : "free_patch",
          startMs: sMs,
          endMs: eMs,
          message: `${formatSpan(sMs, eMs)}（口型段 #${seg.segmentIndex}）虽标 applied 但有效改写帧数为 0（activeFrames=0），缺少实际口型改写证据。`,
          evidence: `lip_sync_receipt_zero_active_frames:seg=${seg.segmentIndex}`,
        });
        continue;
      }
      appliedSegments.push(seg);
      // 校验实际成片像素坐标 mouthRoi：缺框或非法越界框严禁回退中央框或假装看过嘴部。
      const validatedMouthRoi = normalizeAuthorizedMouthRoi(seg.mouthRoi, frameW, frameH);
      if (validatedMouthRoi) {
        validMouthRoiBySeg.set(seg.segmentIndex, validatedMouthRoi);
      } else {
        hasMouthRoiMissingDefect = true;
        const invalidProvided = seg.mouthRoi !== undefined && seg.mouthRoi !== null;
        pushDefect({
          code: "lip_sync_risk",
          severity: "blocking",
          confidence: "high",
          fixability: input.constraints.visualFramesAllowed ? "visual_review_needed" : "free_patch",
          startMs: sMs,
          endMs: eMs,
          message: invalidProvided
            ? `${formatSpan(sMs, eMs)}（口型段 #${seg.segmentIndex}）回执中的嘴部像素区域 mouthRoi 越界或格式非法（画幅 ${frameW}x${frameH}），无法定位嘴部真帧，严禁假装已核嘴部。`
            : `${formatSpan(sMs, eMs)}（口型段 #${seg.segmentIndex}）回执缺少实际成片嘴部像素区域 mouthRoi，无法定位嘴部真帧证据，严禁假装已核嘴部。`,
          evidence: invalidProvided
            ? `lip_sync_mouth_roi_invalid:seg=${seg.segmentIndex},frame=${frameW}x${frameH}`
            : `lip_sync_mouth_roi_missing:seg=${seg.segmentIndex}`,
          suggestedAction: "如实披露该段缺少合法 mouthRoi 嘴部区域证据，不得仅凭画面中央或元数据标为已验证。",
        });
      }
      if (seg.meanSeamL1 !== undefined && seg.meanSeamL1 >= 28) {
        hasLocalMouthDefect = true;
        pushDefect({
          code: "lip_sync_risk",
          severity: seg.meanSeamL1 >= 40 ? "blocking" : "warning",
          confidence: "high",
          fixability: input.constraints.visualFramesAllowed ? "visual_review_needed" : "free_patch",
          startMs: sMs,
          endMs: eMs,
          message: `${formatSpan(sMs, eMs)}（口型段 #${seg.segmentIndex}）嘴周接缝误差偏高（meanSeamL1=${seg.meanSeamL1.toFixed(1)}），存在明显贴片痕迹风险。`,
          evidence: `lip_sync_receipt_high_seam_l1:seg=${seg.segmentIndex},meanSeamL1=${seg.meanSeamL1.toFixed(2)}`,
          suggestedAction: "抽帧重点核查嘴周边缘贴合度；若存在明显接缝断层须如实披露或替换问题镜。",
        });
      }
      if (
        seg.meanOpenVoicedPx !== undefined
        && seg.meanOpenSilentPx !== undefined
        && seg.meanOpenVoicedPx <= seg.meanOpenSilentPx + 0.15
      ) {
        hasLocalMouthDefect = true;
        pushDefect({
          code: "lip_sync_risk",
          severity: "warning",
          confidence: "medium",
          fixability: input.constraints.visualFramesAllowed ? "visual_review_needed" : "free_patch",
          startMs: sMs,
          endMs: eMs,
          message: `${formatSpan(sMs, eMs)}（口型段 #${seg.segmentIndex}）回执显示发声期张口度（${seg.meanOpenVoicedPx.toFixed(2)}px）未高于停顿期（${seg.meanOpenSilentPx.toFixed(2)}px），存在开合不足或反相风险。`,
          evidence: `lip_sync_receipt_flat_mouth_opening:seg=${seg.segmentIndex},voiced=${seg.meanOpenVoicedPx.toFixed(2)},silent=${seg.meanOpenSilentPx.toFixed(2)}`,
          suggestedAction: "核对发声与停顿相邻真帧的嘴部开合对比，未解决前不得宣称口型已验证。",
        });
      }
    }

    // 防漏底线：若显式要求了口型同步（或存在有效口型回执）但全片所有段均落入 NON_SPEAKER_BROLL（0 段真实人物段），仍硬阻断。
    if (
      receiptPresent
      && receiptAuthorized
      && brollSkippedSegments.length > 0
      && !hasAnySpeakerReceipt
      && appliedSegments.length === 0
    ) {
      hasFallbackDefect = true;
      const brollStart = brollSkippedSegments.reduce((min, s) => Math.min(min, Math.max(0, Math.round(s.startMs))), durationMs);
      const brollEnd = brollSkippedSegments.reduce((max, s) => Math.max(max, Math.min(durationMs, Math.round(s.endMs))), 0);
      const spanStart = brollEnd > brollStart ? brollStart : 0;
      const spanEnd = brollEnd > brollStart ? brollEnd : durationMs;
      fallbackRanges.push({ startMs: spanStart, endMs: spanEnd });
      pushDefect({
        code: "lip_sync_risk",
        severity: "blocking",
        confidence: "high",
        fixability: input.constraints.visualFramesAllowed ? "visual_review_needed" : "free_patch",
        startMs: spanStart,
        endMs: spanEnd,
        message: `${formatSpan(spanStart, spanEnd)} 已要求真口型同步，但全片所有分段均落入无人空镜豁免（NON_SPEAKER_BROLL），无任何生效人物口播段，不得宣称口型已验证。`,
        evidence: "lip_sync_no_active_speaker_segments",
        suggestedAction: "核对人物出镜分段并显式指定 lipSync.segmentIndices 或更换含清晰正面人像的授权镜头。",
      });
    }

    // 3) 片段覆盖缺口审计：已明确委托真口型时，检查非锁定有声视频镜头/发声块是否被有效口型段覆盖。
    if (receiptPresent && receiptAuthorized && receiptSegments.length > 0 && voicedAtomRanges.length > 0) {
      const coveredSpanMs = (spanStart: number, spanEnd: number, segs: readonly PersistedLipSyncSegmentAudit[]): number => {
        const overlapsList: TimeRangeMs[] = [];
        for (const s of segs) {
          const lo = Math.max(spanStart, Math.round(s.startMs));
          const hi = Math.min(spanEnd, Math.round(s.endMs));
          if (hi > lo) overlapsList.push({ startMs: lo, endMs: hi });
        }
        return mergeContiguousRanges(overlapsList, 0).reduce((acc, r) => acc + (r.endMs - r.startMs), 0);
      };
      const voicedDurationIn = (spanStart: number, spanEnd: number): number => {
        const clipped: TimeRangeMs[] = [];
        for (const v of voicedAtomRanges) {
          const lo = Math.max(spanStart, v.startMs);
          const hi = Math.min(spanEnd, v.endMs);
          if (hi > lo) clipped.push({ startMs: lo, endMs: hi });
        }
        return mergeContiguousRanges(clipped, 0).reduce((acc, r) => acc + (r.endMs - r.startMs), 0);
      };

      const candidateSpans: Array<{ startMs: number; endMs: number; shotIndex?: number; segmentId?: string }> = [];
      if (input.timelineSegments && input.timelineSegments.length > 0) {
        for (const tSeg of input.timelineSegments) {
          if (tSeg.kind !== "video") continue;
          if (hasAnySpeakerReceipt && brollSkippedIndexSet.has(tSeg.shotIndex - 1)) continue;
          if (lipTargets.length && !lipTargets.some(t => t.index === tSeg.shotIndex - 1)) continue;
          if (isLockedByUserConstraint(input.constraints, tSeg.timelineStartMs, tSeg.timelineEndMs, tSeg)) continue;
          const voicedMs = voicedDurationIn(tSeg.timelineStartMs, tSeg.timelineEndMs);
          if (voicedMs >= 500) {
            candidateSpans.push({
              startMs: tSeg.timelineStartMs,
              endMs: tSeg.timelineEndMs,
              shotIndex: tSeg.shotIndex,
              segmentId: tSeg.segmentId,
            });
          }
        }
      } else {
        for (const block of mergeContiguousRanges(voicedAtomRanges, 700)) {
          if (block.endMs - block.startMs < 600) continue;
          if (isLockedByUserConstraint(input.constraints, block.startMs, block.endMs)) continue;
          candidateSpans.push({ startMs: block.startMs, endMs: block.endMs });
        }
      }

      for (const span of candidateSpans) {
        const spanLen = Math.max(1, span.endMs - span.startMs);
        // 若已被任一已报告的回退/跳过段覆盖，则避免重复报缺覆盖
        const coveredByAnyReceiptSeg = coveredSpanMs(span.startMs, span.endMs, receiptSegments);
        const coveredByApplied = coveredSpanMs(span.startMs, span.endMs, appliedSegments);
        if (coveredByAnyReceiptSeg < spanLen * 0.5 && coveredByApplied < spanLen * 0.5) {
          hasCoverageDefect = true;
          uncoveredRanges.push({ startMs: span.startMs, endMs: span.endMs });
          pushDefect({
            code: "lip_sync_risk",
            severity: "blocking",
            confidence: "high",
            fixability: input.constraints.visualFramesAllowed ? "visual_review_needed" : "free_patch",
            startMs: span.startMs,
            endMs: span.endMs,
            ...(span.shotIndex !== undefined ? { shotIndex: span.shotIndex } : {}),
            ...(span.segmentId !== undefined ? { segmentId: span.segmentId } : {}),
            message: `${formatSpan(span.startMs, span.endMs)}${span.shotIndex ? `（第 ${span.shotIndex} 镜）` : ""}存在持续发声但未被口型执行回执覆盖，存在片段缺漏。`,
            evidence: `lip_sync_segment_uncovered:${span.startMs}-${span.endMs}ms,coveredMs=${coveredByAnyReceiptSeg}`,
            suggestedAction: "如实披露未被口型处理覆盖的发声时段，不得标记全片口型已验证。",
          });
        }
      }
    }

    // 4) 按可用词界和发声时段选少量代表时点（每代表段 1 发声 + 1 相邻停顿，最多 3 代表段，不重复全片）
    const pickRepresentativeSegments = (
      segs: readonly PersistedLipSyncSegmentAudit[],
    ): PersistedLipSyncSegmentAudit[] => {
      if (segs.length <= 3) return [...segs];
      const out: PersistedLipSyncSegmentAudit[] = [];
      const add = (s: PersistedLipSyncSegmentAudit | undefined) => {
        if (s && !out.some(x => x.segmentIndex === s.segmentIndex)) out.push(s);
      };
      add(segs[0]);
      add(segs[Math.floor(segs.length / 2)]);
      add(segs[segs.length - 1]);
      return out.sort((a, b) => a.startMs - b.startMs);
    };

    const targetBasisSegments: Array<{
      segmentIndex: number;
      startMs: number;
      endMs: number;
      status: DeliveryQcLipSyncTarget["status"];
      mouthRoi?: PersistedLipMouthRoi;
    }> = appliedSegments.length > 0
      ? pickRepresentativeSegments(appliedSegments).map(s => {
          const roi = validMouthRoiBySeg.get(s.segmentIndex);
          return {
            segmentIndex: s.segmentIndex,
            startMs: Math.max(0, Math.min(durationMs, Math.round(s.startMs))),
            endMs: Math.max(0, Math.min(durationMs, Math.round(s.endMs))),
            status: s.status,
            ...(roi ? { mouthRoi: roi } : {}),
          };
        })
      : activeSpeakerReceiptSegments.length > 0
        ? pickRepresentativeSegments(activeSpeakerReceiptSegments).map(s => {
            const roi = normalizeAuthorizedMouthRoi(s.mouthRoi, frameW, frameH);
            return {
              segmentIndex: s.segmentIndex,
              startMs: Math.max(0, Math.min(durationMs, Math.round(s.startMs))),
              endMs: Math.max(0, Math.min(durationMs, Math.round(s.endMs))),
              status: s.status,
              ...(roi ? { mouthRoi: roi } : {}),
            };
          })
      : receiptSegments.length > 0
        ? pickRepresentativeSegments(receiptSegments).map(s => {
            const roi = normalizeAuthorizedMouthRoi(s.mouthRoi, frameW, frameH);
            return {
              segmentIndex: s.segmentIndex,
              startMs: Math.max(0, Math.min(durationMs, Math.round(s.startMs))),
              endMs: Math.max(0, Math.min(durationMs, Math.round(s.endMs))),
              status: s.status,
              ...(roi ? { mouthRoi: roi } : {}),
            };
          })
        : [{
            segmentIndex: 0,
            startMs: voicedAtomRanges[0]?.startMs ?? 0,
            endMs: voicedAtomRanges[voicedAtomRanges.length - 1]?.endMs ?? durationMs,
            status: "missing_receipt",
          }];

    const targets: DeliveryQcLipSyncTarget[] = [];
    for (const seg of targetBasisSegments) {
      if (seg.endMs <= seg.startMs) continue;
      const segVoiced = voicedAtomRanges
        .map(w => ({ startMs: Math.max(seg.startMs, w.startMs), endMs: Math.min(seg.endMs, w.endMs) }))
        .filter(w => w.endMs - w.startMs >= 80);

      // 优先选择能量较高且靠近段中部的词界中心作为发声代表时点（同时遵守外发时窗限制）
      const segMid = (seg.startMs + seg.endMs) / 2;
      const voicedCandidates: Array<{ ms: number; score: number }> = [];
      for (const w of segVoiced) {
        const mid = clampTime((w.startMs + w.endMs) / 2);
        const rms = audioRmsAt(mid) ?? 0.05;
        const distPenalty = Math.abs(mid - segMid) / Math.max(1, seg.endMs - seg.startMs);
        voicedCandidates.push({ ms: mid, score: rms * 2 - distPenalty * 0.25 + Math.min(0.4, (w.endMs - w.startMs) / 1000) });
      }
      if (voicedCandidates.length === 0) {
        // 无词界与字幕时，从段内最高音频能量点或中点取 1 点
        let bestMs = clampTime(segMid);
        let bestRms = -1;
        for (const b of fineBuckets) {
          if (b.endMs <= seg.startMs || b.startMs >= seg.endMs) continue;
          if (b.rms > bestRms) {
            bestRms = b.rms;
            bestMs = clampTime((b.startMs + b.endMs) / 2);
          }
        }
        voicedCandidates.push({ ms: bestMs, score: Math.max(0, bestRms) });
      }
      voicedCandidates.sort((a, b) => b.score - a.score);
      const bestUnconstrainedVoiced = voicedCandidates[0]?.ms ?? clampTime(segMid);
      const allowedVoicedCandidate = voicedCandidates.find(c => inAllowedLimit(c.ms))?.ms ?? null;

      // 在段内或紧邻段边界（±600ms）内查找相邻停顿/静音窗（要求与发声时点相隔 >= 120ms）
      const segSilent = allPauseRanges
        .map(p => ({
          startMs: Math.max(Math.max(0, seg.startMs - 600), p.startMs),
          endMs: Math.min(Math.min(durationMs, seg.endMs + 600), p.endMs),
        }))
        .filter(p => p.endMs - p.startMs >= 120);

      const refVoiced = allowedVoicedCandidate ?? bestUnconstrainedVoiced;
      const silentCandidates: Array<{ ms: number; dist: number; rms: number }> = [];
      for (const p of segSilent) {
        const mid = clampTime((p.startMs + p.endMs) / 2);
        const dist = Math.abs(mid - refVoiced);
        if (dist < 120) continue;
        silentCandidates.push({ ms: mid, dist, rms: audioRmsAt(mid) ?? 0 });
      }
      silentCandidates.sort((a, b) => (a.dist - b.dist) || (a.rms - b.rms));
      const bestUnconstrainedSilent = silentCandidates[0]?.ms ?? null;
      const allowedSilentCandidate = silentCandidates.find(c => inAllowedLimit(c.ms))?.ms ?? null;

      const requiresSilentFrame = bestUnconstrainedSilent !== null;
      const blockedByFrameWindow = input.constraints.visualFramesAllowed && (
        allowedVoicedCandidate === null || (requiresSilentFrame && allowedSilentCandidate === null)
      );

      targets.push({
        segmentIndex: seg.segmentIndex,
        startMs: seg.startMs,
        endMs: seg.endMs,
        status: seg.status,
        ...(seg.mouthRoi ? { mouthRoi: seg.mouthRoi } : { mouthRoiMissing: true }),
        voicedTimeMs: allowedVoicedCandidate ?? bestUnconstrainedVoiced,
        silentTimeMs: allowedSilentCandidate ?? bestUnconstrainedSilent,
        voicedWindows: segVoiced.length > 0 ? segVoiced.slice(0, 12) : [{ startMs: seg.startMs, endMs: seg.endMs }],
        silentWindows: segSilent.slice(0, 8),
        requiresSilentFrame,
        ...(blockedByFrameWindow ? { blockedByFrameWindow: true } : {}),
        localVoicedAudioRms: audioRmsAt(bestUnconstrainedVoiced),
        localSilentAudioRms: bestUnconstrainedSilent !== null ? audioRmsAt(bestUnconstrainedSilent) : null,
      });
    }

    // 5) 本机真实成片嘴部区域解码回看：严格仅按各段合法 mouthRoi 实际像素坐标裁切解码；
    //    缺框时严禁回退中央框或假装看过嘴部，只对具备合法 mouthRoi 的代表段解少量发声/停顿真帧。
    const nearestFullFrame = (ms: number): SampledFrameMetrics | undefined => {
      let best: SampledFrameMetrics | undefined;
      let bestDist = Infinity;
      for (const f of scan.frames) {
        const d = Math.abs(f.timeMs - ms);
        if (d < bestDist) {
          bestDist = d;
          best = f;
        }
      }
      return best && bestDist <= 600 ? best : undefined;
    };
    const isSameShot = (t1: number, t2: number): boolean => {
      if (input.timelineSegments && input.timelineSegments.length > 0) {
        const s1 = locateSegment(input.timelineSegments, t1, t1 + 1);
        const s2 = locateSegment(input.timelineSegments, t2, t2 + 1);
        if (s1 && s2) return s1.shotIndex === s2.shotIndex;
      }
      const f1 = nearestFullFrame(t1);
      const f2 = nearestFullFrame(t2);
      if (f1 && f2) return grayFrameMad(f1.gray, f2.gray) < 30;
      return true;
    };

    const probeJobs: Array<{ key: string; timeMs: number; mouthRoi: PersistedLipMouthRoi }> = [];
    const seenProbeKeys = new Set<string>();
    const altTimeByTarget = new Map<number, number | null>();
    const probeKey = (roi: PersistedLipMouthRoi, tMs: number) => `${roi.x},${roi.y},${roi.width},${roi.height}@${tMs}`;
    const enqueueProbe = (roi: PersistedLipMouthRoi, tMs: number) => {
      const k = probeKey(roi, tMs);
      if (seenProbeKeys.has(k) || probeJobs.length >= 9) return;
      seenProbeKeys.add(k);
      probeJobs.push({ key: k, timeMs: tMs, mouthRoi: roi });
    };

    for (const target of targets) {
      if (!target.mouthRoi) continue;
      if (target.voicedTimeMs !== null) {
        enqueueProbe(target.mouthRoi, target.voicedTimeMs);
        // 在同一发声窗内再取 +140ms（或 -140ms）以测真实发声期嘴部动态
        const altForward = clampTime(target.voicedTimeMs + 140);
        const altBackward = clampTime(target.voicedTimeMs - 140);
        const altMs = altForward <= target.endMs && Math.abs(altForward - target.voicedTimeMs) >= 80
          ? altForward
          : altBackward >= target.startMs && Math.abs(altBackward - target.voicedTimeMs) >= 80
            ? altBackward
            : null;
        altTimeByTarget.set(target.segmentIndex, altMs);
        if (altMs !== null) enqueueProbe(target.mouthRoi, altMs);
      }
      if (target.silentTimeMs !== null) {
        enqueueProbe(target.mouthRoi, target.silentTimeMs);
      }
    }

    const mouthSamples = new Map<string, DecodedMouthFrameSample>();
    for (const job of probeJobs) {
      const sample = await decodeSingleMouthProbeFrame(input.filePath, job.timeMs, job.mouthRoi, ffmpegPath, input.signal);
      if (sample) mouthSamples.set(job.key, sample);
    }

    for (const target of targets) {
      if (!target.mouthRoi) {
        target.localMouthVoicedVsSilentMad = null;
        target.localMouthVoicedDynamicMad = null;
        continue;
      }
      const vSample = target.voicedTimeMs !== null
        ? mouthSamples.get(probeKey(target.mouthRoi, target.voicedTimeMs))
        : undefined;
      const sSample = target.silentTimeMs !== null
        ? mouthSamples.get(probeKey(target.mouthRoi, target.silentTimeMs))
        : undefined;
      const altMs = altTimeByTarget.get(target.segmentIndex) ?? null;
      const altSample = altMs !== null
        ? mouthSamples.get(probeKey(target.mouthRoi, altMs))
        : undefined;

      const corrupted = Boolean(
        (vSample && isMouthSampleCorrupted(vSample, hasRealTexture))
        || (sSample && isMouthSampleCorrupted(sSample, hasRealTexture)),
      );
      target.localMouthCorrupted = corrupted;
      if (corrupted) {
        hasLocalMouthDefect = true;
        pushDefect({
          code: "lip_sync_risk",
          severity: "blocking",
          confidence: "high",
          fixability: input.constraints.visualFramesAllowed ? "visual_review_needed" : "free_patch",
          startMs: target.startMs,
          endMs: target.endMs,
          message: `${formatSpan(target.startMs, target.endMs)}（口型段 #${target.segmentIndex}）本机按 mouthRoi 解码真帧检测到嘴部区域异常色块/花屏损坏。`,
          evidence: `decoded_mouth_roi_corrupted:seg=${target.segmentIndex},voicedMs=${target.voicedTimeMs ?? -1}`,
          suggestedAction: "抽帧复查该段嘴部画质并局部修复或回退至可用版本。",
        });
        continue;
      }

      let voicedVsSilentMad: number | null = null;
      let sameShotSilent = false;
      if (vSample && sSample && target.voicedTimeMs !== null && target.silentTimeMs !== null) {
        voicedVsSilentMad = Number(grayFrameMad(vSample.mouthGray, sSample.mouthGray).toFixed(2));
        sameShotSilent = isSameShot(target.voicedTimeMs, target.silentTimeMs);
      }
      let voicedDynamicMad: number | null = null;
      let sameShotDynamic = false;
      if (vSample && altSample && target.voicedTimeMs !== null && altMs !== null) {
        voicedDynamicMad = Number(grayFrameMad(vSample.mouthGray, altSample.mouthGray).toFixed(2));
        sameShotDynamic = isSameShot(target.voicedTimeMs, altMs);
      }
      target.localMouthVoicedVsSilentMad = voicedVsSilentMad;
      target.localMouthVoicedDynamicMad = voicedDynamicMad;

      const voicedAudioRms = target.localVoicedAudioRms ?? 0;
      const hasMouthTexture = Boolean(vSample && (hasRealTexture || vSample.mouthLumaStd >= 4));
      const staticAcrossVoiced = sameShotDynamic && voicedDynamicMad !== null && voicedDynamicMad < 0.8;
      const staticAcrossPause = !sameShotSilent || (voicedVsSilentMad !== null && voicedVsSilentMad < 0.8);
      if (
        hasMouthTexture
        && voicedAudioRms >= 0.025
        && staticAcrossVoiced
        && staticAcrossPause
        && (sameShotDynamic || sameShotSilent)
      ) {
        hasLocalMouthDefect = true;
        pushDefect({
          code: "lip_sync_risk",
          severity: "blocking",
          confidence: "high",
          fixability: input.constraints.visualFramesAllowed ? "visual_review_needed" : "free_patch",
          startMs: target.startMs,
          endMs: target.endMs,
          message: `${formatSpan(target.startMs, target.endMs)}（口型段 #${target.segmentIndex}）音轨持续发声（RMS=${voicedAudioRms.toFixed(3)}），但本机按 mouthRoi 解码真帧显示嘴部区域在发声与相邻停顿帧间几乎静止（mouthMad=${voicedVsSilentMad ?? voicedDynamicMad ?? 0}），存在未真实对口型或静态嘴部风险。`,
          evidence: `decoded_mouth_static_during_speech:seg=${target.segmentIndex},voicedMs=${target.voicedTimeMs ?? -1},silentMs=${target.silentTimeMs ?? -1},voicedVsSilentMad=${voicedVsSilentMad ?? "na"},voicedDynamicMad=${voicedDynamicMad ?? "na"}`,
          suggestedAction: "不要轻信元数据自称 applied；核查该段 mouthRoi 嘴部真帧并如实披露未形成有效口型同步的时段。",
        });
      }
    }

    // 生成收据仅供选择抽帧位置。必须另有与本操作请求、成片帧数一致的逐帧证据。
    const fps = input.effectParameters?.fps ?? input.facts.frameRate;
    const confirmed = appliedSegments.filter(seg => receiptAuthorized && fps && seg.protectedFrames === 0
      && seg.activeFrames === frame(seg.endMs, fps) - frame(seg.startMs, fps) && verifiedCoverage(evidence, {
        kind: "lip", index: seg.segmentIndex, requested: [frame(seg.startMs, fps), frame(seg.endMs, fps)],
      }));
    const missingEvidence = mouthSamples.size !== probeJobs.length || fineBuckets.length === 0
      || confirmed.length !== appliedSegments.length
      || lipTargets.some(e =>
        !(hasAnySpeakerReceipt && brollSkippedIndexSet.has(e.index))
        && (!verifiedCoverage(evidence, e) || !confirmed.some(seg => seg.segmentIndex === e.index)));
    const anyBlockedByFrameWindow = targets.some(t => t.blockedByFrameWindow);
    const anyTargetMissingMouthRoi = hasMouthRoiMissingDefect || targets.some(t => !t.mouthRoi || t.mouthRoiMissing);
    const hasAnyLipDefect = hasReceiptMissingDefect
      || hasFallbackDefect
      || hasCoverageDefect
      || anyTargetMissingMouthRoi
      || hasLocalMouthDefect;

    let auditStatus: DeliveryQcLipSyncAudit["status"];
    let canVerifyWithFrames = false;
    let disclosureNote = "";

    if (hasReceiptMissingDefect) {
      auditStatus = "missing_or_unenabled";
      disclosureNote = "已明确委托真口型，但缺少有效口型执行回执或管线未启用，不得标记口型已验证。";
    } else if (hasFallbackDefect) {
      auditStatus = "fallback_or_partial";
      const spans = fallbackRanges.slice(0, 4).map(r => formatSpan(r.startMs, r.endMs)).join("、");
      disclosureNote = `口型分段在 ${spans} 发生回退或跳过，须如实披露时段，不得标记口型已验证。`;
    } else if (hasCoverageDefect) {
      auditStatus = "coverage_gap";
      const spans = uncoveredRanges.slice(0, 4).map(r => formatSpan(r.startMs, r.endMs)).join("、");
      disclosureNote = `发声时段 ${spans} 缺少有效口型分段覆盖，须如实披露，不得标记口型已验证。`;
    } else if (anyTargetMissingMouthRoi) {
      auditStatus = "mouth_roi_missing";
      const missingSpans = targets.filter(t => !t.mouthRoi || t.mouthRoiMissing).map(t => formatSpan(t.startMs, t.endMs)).join("、");
      disclosureNote = `口型分段${missingSpans ? `（${missingSpans}）` : ""}缺少合法实际像素区域 mouthRoi，未定位到嘴部真帧证据，严禁假装看过嘴部或标为已验证。`;
    } else if (hasLocalMouthDefect) {
      auditStatus = "local_mouth_defect";
      disclosureNote = "本机按 mouthRoi 解码嘴部真帧或回执指标检测到静态嘴部/损坏/接缝异常，未解决前不得标记已验证。";
    } else if (missingEvidence) {
      auditStatus = "technical_unverified";
      disclosureNote = "口型持续合成、成片解码或声音信号证据不足，相关时段待核，不能确认已完成同步。";
    } else if (!input.constraints.visualFramesAllowed || input.constraints.outboundRestricted) {
      auditStatus = "local_only_no_visual_auth";
      disclosureNote = input.constraints.outboundRestricted
        ? `已核本机口型回执（${appliedSegments.length}/${receiptSegments.length} 段已核合成）与 mouthRoi 解码嘴部动态；因用户禁外发未送审视频帧，未做视觉确认亦未做音素认证。`
        : `已核本机口型回执（${appliedSegments.length}/${receiptSegments.length} 段已核合成）与 mouthRoi 解码嘴部动态；因未获外发看帧授权未送审嘴部真帧，未做视觉确认亦未做音素认证。`;
    } else if (anyBlockedByFrameWindow) {
      auditStatus = "blocked_by_frame_window";
      const blockedSpans = targets.filter(t => t.blockedByFrameWindow).map(t => formatSpan(t.startMs, t.endMs)).join("、");
      disclosureNote = `口型代表时段（${blockedSpans}）落在用户允许看帧时码范围之外，已严守禁外发时窗不越界抽帧，不得宣称该段视觉已核验。`;
    } else {
      auditStatus = "ready_for_visual_review";
      canVerifyWithFrames = targets.length > 0 && !hasAnyLipDefect;
      disclosureNote = `本机已核口型回执（${appliedSegments.length}/${receiptSegments.length} 段已核合成）及 mouthRoi 嘴部解码动态，仍须经授权抽取各段发声与相邻停顿嘴部真帧复核（绝不承诺音素认证）。`;
      const firstTarget = targets[0];
      const lastTarget = targets[targets.length - 1];
      pushDefect({
        code: "lip_sync_visual_review",
        severity: "warning",
        confidence: "low",
        fixability: "visual_review_needed",
        startMs: firstTarget?.startMs ?? 0,
        endMs: lastTarget?.endMs ?? durationMs,
        respectUserLocks: false,
        message: `已获画面核查授权且存在实际口型回执与 mouthRoi（${appliedSegments.length} 段已核合成），须抽取各代表段发声与相邻停顿嘴部真帧复核后再决定交付结论（不承诺音素认证）。`,
        evidence: `authorized_lip_sync_visual_review:segments=${targets.map(t => t.segmentIndex).join(",")}`,
        suggestedAction: "调用 read_artifact(frameTimesMs=...) 查看建议的发声/停顿相邻真帧与 mouthRoi 嘴部特写，核对嘴部开合与接缝自然度；勿仅凭元数据宣称通过。",
      });
    }

    lipSyncAudit = {
      active: true,
      explicitlyRequested: Boolean(input.constraints.explicitLipSyncRequested),
      receiptPresent,
      receiptAuthorized,
      status: auditStatus,
      canVerifyWithFrames,
      totalSegments: receiptSegments.length,
      appliedSegments: confirmed.length,
      fallbackRanges,
      uncoveredRanges,
      targets,
      disclosureNote,
    };
  }

  // —— 9) 人物/视觉语义（错人/服装跨镜一致）与未核项诚实披露 ——
  let identityReviewTargets: DeliveryQcIdentityReviewTarget[] = [];
  if (input.constraints.explicitVisualReviewRequested) {
    if (input.constraints.visualFramesAllowed && !input.constraints.outboundRestricted) {
      identityReviewTargets = buildIdentityReviewTargets(
        input.timelineSegments,
        durationMs,
        input.constraints,
      );
      const blockedIdentityTargets = identityReviewTargets.filter(t => t.blockedByFrameWindow);
      const inspectWindow = input.timelineSegments?.[0];
      pushDefect({
        code: "subject_identity_review",
        severity: "warning",
        confidence: "low",
        fixability: "visual_review_needed",
        startMs: inspectWindow?.timelineStartMs ?? 0,
        endMs: inspectWindow?.timelineEndMs ?? Math.min(durationMs, 3000),
        respectUserLocks: false,
        message: input.hasReferenceVisuals
          ? "已获画面核查授权，需由模型抽取跨镜代表帧与参考图帧核对人物是否错人、服装一致及画面语义。"
          : "已获画面核查授权，需由模型抽取跨镜代表帧复核画面内容与主体一致性。",
        evidence: identityReviewTargets.length > 0
          ? `authorized_visual_identity_review_required:targets=${identityReviewTargets.map(t => (t.shotIndex !== undefined ? `shot${t.shotIndex}` : formatSpanMs(t.startMs, t.endMs))).join(",")}`
          : "authorized_visual_identity_review_required",
        suggestedAction: "调用 read_artifact(frameTimesMs=...) 查看跨镜代表帧及疑点帧，确认无错人/服装漂移或仅对错镜执行 edit_video(patch)。",
      });
      if (blockedIdentityTargets.length > 0) {
        const blockedSpans = blockedIdentityTargets
          .slice(0, 4)
          .map(t => formatSpanMs(t.startMs, t.endMs))
          .join("、");
        unverifiedChecks.push({
          item: "subject_identity",
          reason: `受用户限定看帧时窗约束，跨镜身份代表时段（${blockedSpans}）落在允许范围外，严禁越界抽帧，不得宣称整片人物/服装已核验。`,
        });
      }
    } else {
      unverifiedChecks.push({
        item: "subject_identity",
        reason: input.constraints.outboundRestricted
          ? "用户已禁止向模型外发画面（仅本地处理），未由模型视觉核对错人/主体外观。"
          : "未获得画面外发看帧授权，未由模型视觉核对错人/主体外观。",
      });
    }
  } else if (!input.constraints.visualFramesAllowed) {
    unverifiedChecks.push({
      item: "subject_identity",
      reason: input.constraints.outboundRestricted
        ? "用户限制仅本地处理，未向模型外发视频帧，未视觉核对错人或画面语义。"
        : "未获画面外发看帧授权，未视觉核对错人或画面语义。",
    });
  }

  unverifiedChecks.push({
    item: "audio_phoneme_audit",
    reason: "模型未直接听审音频波形，未核听多音字、逐音素对齐精度、口播停顿语感或背景音乐审美（不承诺音素认证）。",
  });
  unverifiedChecks.push({
    item: "lip_sync_visual",
    reason: lipSyncAudit
      ? lipSyncAudit.disclosureNote
      : input.constraints.visualFramesAllowed
        ? "本机仅完成音画时长与声画活跃度信号检测，尚未经模型视觉抽帧认证唇音同步。"
        : "未获外发看帧授权且未听音，仅完成本机音画时长与活跃度信号核对，未认证唇音同步。",
  });
  if (input.subtitles?.mode === "burn_in" && !input.constraints.visualFramesAllowed) {
    unverifiedChecks.push({
      item: "subtitle_visual_ocr",
      reason: "硬字幕已校验轨数据与布局安全区，因未获看帧授权未做画面逐帧视觉 OCR 核对。",
    });
  }

  // 复用统一视觉覆盖/允许窗口/缺口分析逻辑计算初始建议帧（<= MAX_QC_INSPECT_FRAMES，绝不越界）
  const suggestedInspectTimesMs = analyzeDeliveryQcVisualCoverage({
    durationMs,
    constraints: input.constraints,
    lipSyncAudit,
    identityTargets: identityReviewTargets,
    objectiveDefects: defects,
    timelineSegments: input.timelineSegments,
    fillRemainingSlots: true,
  }).recommendedTimesMs;

  const actionableDefects = defects.filter(
    d => d.fixability === "free_patch" || d.fixability === "visual_review_needed",
  );
  const blockedDefects = defects.filter(
    d => d.fixability === "blocked_by_user_constraint" || d.fixability === "requires_user_confirmation",
  );
  const defectSignature = computeDeliveryQcDefectSignature(defects);

  const canClaimFullyVerified = actionableDefects.length === 0
    && blockedDefects.length === 0
    && unverifiedChecks.length === 0;

  const summaryParts: string[] = [];
  if (actionableDefects.length > 0) {
    summaryParts.push(`发现 ${actionableDefects.length} 项待核查/可局改疑点：${actionableDefects.slice(0, 3).map(d => d.message).join("；")}`);
  } else {
    summaryParts.push("本机解码回看未检出可自动修复的阻断或剪辑缺陷。");
  }
  if (blockedDefects.length > 0) {
    summaryParts.push(`另有 ${blockedDefects.length} 项受用户锁点/已认可轨限制未自动改动。`);
  }
  if (unverifiedChecks.length > 0) {
    summaryParts.push(`未核项目：${unverifiedChecks.map(u => u.item).join("、")}。`);
  }

  return {
    version: 1,
    checkedAt,
    runId: input.runId,
    durationMs,
    defects,
    actionableDefects,
    blockedDefects,
    defectSignature,
    unverifiedChecks,
    verificationBoundary: {
      decodedLocally: true,
      framesSentToModel: false,
      inspectedFrameTimesMs: [],
      audioAuditedByModel: false,
      lipSyncCertified: false,
      canClaimFullyVerified,
      note: lipSyncAudit?.active
        ? (input.constraints.visualFramesAllowed
            ? "已完成本机真实解码与口型回执核查；须经有权抽取代表发声/停顿嘴部真帧复查后方可给出帧核验结论，且绝不承诺音素认证。"
            : "已完成本机真实解码与口型回执核查（未外发视频帧、未听审音频），必须如实披露未核视觉项与未做音素认证。")
        : input.constraints.visualFramesAllowed
          ? "已完成本机真实解码核查；若需视觉/错人核对，须先经有权抽帧复查后再给出结论。"
          : "已完成本机真实解码核查（未外发视频帧、未听审音频），仅能按本机已核证据结论，必须披露未核项目。",
    },
    suggestedInspectTimesMs,
    ...(identityReviewTargets.length > 0 ? { identityReviewTargets } : {}),
    ...(lipSyncAudit ? { lipSyncAudit } : {}),
    summary: summaryParts.join(""),
  };
}

/** 从 render OperationSpec / LocalRenderOperation（mixed_concat / timed_narrated_concat 等）提取结构化镜头时间线供解码 QC 定位段号与锁点。 */
export function extractTimelineSegmentsFromRenderOp(
  db: AgentDatabase,
  op: SnapshotOperation,
  options?: {
    allOperations?: readonly SnapshotOperation[];
    operationRows?: readonly OperationRow[];
  },
): {
  segments: DeliveryQcTimelineSegment[];
  subtitles?: {
    mode: "soft" | "burn_in";
    cues: SubtitleCue[];
    words?: DeliveryQcSpeechWord[];
    approvedOrManual: boolean;
  };
  dataCards?: TimedDataCard[];
  music?: {
    gain: number;
    windows?: Array<{ startMs: number; durationMs: number }>;
    duckingDb?: number;
  };
  narration?: {
    timelineStartMs: number;
    gain: number;
    durationMs?: number;
  };
  speechWords?: DeliveryQcSpeechWord[];
  expectedTexts: DeliveryQcExpectedTextSource[];
  ambiguityReason?: string;
} {
  if (op.kind !== "render") return { segments: [], expectedTexts: [] };

  const operationStatesById = options?.operationRows
    ? new Map(options.operationRows.map(r => [r.id, r.state] as const))
    : undefined;
  const operationRowsById = options?.operationRows
    ? new Map(options.operationRows.map(r => [r.id, r] as const))
    : undefined;

  const canonical = resolveCanonicalRenderOperation({
    targetOp: op,
    ...(options?.allOperations ? { allOperations: options.allOperations } : {}),
    ...(operationStatesById ? { operationStatesById } : {}),
    mode: "trace_source",
  });
  if (canonical.kind === "ambiguous" || canonical.kind === "not_flattenable") {
    return { segments: [], expectedTexts: [], ambiguityReason: canonical.reason };
  }

  const effectiveInputs = canonical.kind === "resolved" ? canonical.inputs : op.inputs;
  const slotDigest = new Map<number, string>();
  const slotHasAudio = new Map<number, boolean>();
  const slotDurationMs = new Map<number, number>();
  const slotDubBoundaries = new Map<number, Array<{ text?: string; offsetMs: number; durationMs: number }>>();
  const expectedTexts: DeliveryQcExpectedTextSource[] = [];

  const readMediaRevisionSlot = (slot: number, artifactId: string, revisionId: string) => {
    const row = stmt(db, "SELECT content_json FROM artifact_revisions WHERE artifact_id = ? AND id = ?")
      .get(artifactId, revisionId) as { content_json: string } | undefined;
    if (!row) return;
    const content = JSON.parse(row.content_json) as {
      format?: string;
      blobId?: string;
      hasAudio?: boolean;
      durationMs?: number | null;
      dub?: {
        text?: string;
        boundaries?: Array<{ text?: string; offsetMs?: number; durationMs?: number }>;
      };
    };
    if (content.format === "media" && content.blobId) {
      const blob = stmt(db, "SELECT digest FROM production_blobs WHERE id = ?").get(content.blobId) as { digest: string } | undefined;
      if (blob) slotDigest.set(slot, blob.digest);
      if (typeof content.hasAudio === "boolean") slotHasAudio.set(slot, content.hasAudio);
      if (typeof content.durationMs === "number" && Number.isFinite(content.durationMs) && content.durationMs > 0) {
        slotDurationMs.set(slot, content.durationMs);
      }
      if (content.dub?.text && content.dub.text.trim()) {
        expectedTexts.push({ kind: "dub_text", text: content.dub.text });
      }
      if (Array.isArray(content.dub?.boundaries)) {
        const validBoundaries = content.dub.boundaries
          .filter(b =>
            b
            && typeof b.offsetMs === "number"
            && Number.isFinite(b.offsetMs)
            && typeof b.durationMs === "number"
            && Number.isFinite(b.durationMs)
            && b.durationMs > 0,
          )
          .map(b => ({
            offsetMs: b.offsetMs!,
            durationMs: b.durationMs!,
            ...(typeof b.text === "string" ? { text: b.text } : {}),
          }));
        if (validBoundaries.length > 0) slotDubBoundaries.set(slot, validBoundaries);
      }
    }
  };

  for (const [slot, inp] of effectiveInputs.entries()) {
    if (inp.kind === "blob") {
      const row = stmt(db, "SELECT digest, duration_ms FROM production_blobs WHERE id = ?").get(inp.blobId) as {
        digest: string;
        duration_ms: number | null;
      } | undefined;
      if (row) {
        slotDigest.set(slot, row.digest);
        if (typeof row.duration_ms === "number" && row.duration_ms > 0) slotDurationMs.set(slot, row.duration_ms);
      }
    } else if (inp.kind === "artifact_revision") {
      readMediaRevisionSlot(slot, inp.artifactId, inp.revisionId);
    } else if (inp.kind === "operation_output" && operationRowsById) {
      const prodRow = operationRowsById.get(inp.producerOperationId);
      if (prodRow?.output_revision_id) {
        const revMeta = stmt(db, "SELECT artifact_id, id FROM artifact_revisions WHERE id = ?")
          .get(prodRow.output_revision_id) as { artifact_id: string; id: string } | undefined;
        if (revMeta) readMediaRevisionSlot(slot, revMeta.artifact_id, revMeta.id);
      } else if (prodRow?.output_blob_id) {
        const blob = stmt(db, "SELECT digest, duration_ms FROM production_blobs WHERE id = ?")
          .get(prodRow.output_blob_id) as { digest: string; duration_ms: number | null } | undefined;
        if (blob) {
          slotDigest.set(slot, blob.digest);
          if (typeof blob.duration_ms === "number" && blob.duration_ms > 0) slotDurationMs.set(slot, blob.duration_ms);
        }
      }
    }
  }

  const readSubtitles = (
    sub: { mode: "soft" | "burn_in"; track: { artifactId: string; revisionId: string } } | undefined,
  ) => {
    if (!sub) return undefined;
    const revRow = stmt(db, `
      SELECT r.content_json, r.request_id, r.base_revision_id,
        EXISTS(
          SELECT 1 FROM work_review_confirmations wrc
          WHERE wrc.action IN ('approve','approve_and_continue')
            AND json_extract(wrc.subject_json, '$.kind') = 'artifact_revision'
            AND json_extract(wrc.subject_json, '$.artifactId') = r.artifact_id
            AND json_extract(wrc.subject_json, '$.revisionId') = r.id
        ) AS approved
      FROM artifact_revisions r
      WHERE r.artifact_id = ? AND r.id = ?
    `).get(sub.track.artifactId, sub.track.revisionId) as {
      content_json: string;
      request_id: string | null;
      base_revision_id: string | null;
      approved: number;
    } | undefined;
    if (!revRow) return undefined;
    const track = JSON.parse(revRow.content_json) as Partial<SubtitleTrack>;
    if (track.format !== "subtitles" || !Array.isArray(track.cues)) return undefined;
    const manualEdit = revRow.base_revision_id !== null && revRow.request_id === null;
    const words: DeliveryQcSpeechWord[] | undefined = Array.isArray(track.words)
      ? track.words
          .filter(w =>
            w
            && typeof w.offsetMs === "number"
            && Number.isFinite(w.offsetMs)
            && typeof w.durationMs === "number"
            && Number.isFinite(w.durationMs)
            && w.durationMs > 0,
          )
          .map(w => ({
            startMs: w.offsetMs,
            endMs: w.offsetMs + w.durationMs,
            ...(typeof w.text === "string" ? { text: w.text } : {}),
          }))
      : undefined;
    return {
      mode: sub.mode,
      cues: track.cues,
      ...(words?.length ? { words } : {}),
      approvedOrManual: Boolean(revRow.approved) || manualEdit,
    };
  };

  const toShiftedWords = (slot: number | undefined, timelineStartMs: number): DeliveryQcSpeechWord[] => {
    if (slot === undefined) return [];
    const bounds = slotDubBoundaries.get(slot);
    if (!bounds?.length) return [];
    return bounds.map(b => ({
      startMs: Math.max(0, Math.round(timelineStartMs + b.offsetMs)),
      endMs: Math.max(0, Math.round(timelineStartMs + b.offsetMs + b.durationMs)),
      ...(b.text !== undefined ? { text: b.text } : {}),
    }));
  };

  if (canonical.kind === "resolved") {
    const params = canonical.parameters;
    const segments: DeliveryQcTimelineSegment[] = [];
    let cursorMs = 0;
    for (let i = 0; i < params.segments.length; i++) {
      const seg = params.segments[i]!;
      if (seg.durationMs <= 0) continue;
      const effectiveSlot = seg.kind === "video" && seg.pictureSource ? seg.pictureSource.inputSlot : seg.inputSlot;
      const effectiveStart = seg.kind === "video" && seg.pictureSource ? seg.pictureSource.startMs : (seg.kind === "video" ? seg.startMs : 0);
      const effectiveSourceSpanMs = seg.kind === "video" && seg.timeAnchors?.length
        ? timeAnchorsSourceSpanMs(seg.timeAnchors, seg.durationMs)
        : seg.durationMs;
      const legacyIds = canonical.legacySegmentIdsByIndex[i];
      segments.push({
        shotIndex: segments.length + 1,
        segmentId: params.segmentIds[i]!,
        ...(legacyIds && legacyIds.length > 0 ? { legacySegmentIds: legacyIds } : {}),
        kind: seg.kind,
        timelineStartMs: cursorMs,
        timelineEndMs: cursorMs + seg.durationMs,
        durationMs: seg.durationMs,
        inputSlot: effectiveSlot,
        sourceStartMs: effectiveStart,
        ...(seg.kind === "video" ? { sourceEndMs: effectiveStart + effectiveSourceSpanMs } : {}),
        ...(slotDigest.get(effectiveSlot) ? { sourceBlobDigest: slotDigest.get(effectiveSlot)! } : {}),
        originalGain: seg.kind === "video" ? (seg.originalGain ?? 1) : 0,
        ...(slotHasAudio.has(seg.inputSlot) ? { sourceHasAudio: slotHasAudio.get(seg.inputSlot)! } : {}),
      });
      cursorMs += seg.durationMs;
    }
    const subtitles = readSubtitles(params.subtitles);
    const music = params.music
      ? {
          gain: params.music.gain,
          ...(params.music.windows ? { windows: params.music.windows.map(w => ({ startMs: w.timelineStartMs, durationMs: w.durationMs })) } : {}),
          ...(params.audioMix?.duckDepthDb !== undefined ? { duckingDb: params.audioMix.duckDepthDb } : {}),
        }
      : undefined;
    const narrationStartMs = params.narration?.timelineStartMs ?? 0;
    const narrationDur = params.narration ? slotDurationMs.get(params.narration.inputSlot) : undefined;
    const narration = params.narration
      ? {
          timelineStartMs: narrationStartMs,
          gain: params.narration.gain,
          ...(narrationDur !== undefined ? { durationMs: narrationDur } : {}),
        }
      : undefined;
    const dubWords = params.narration ? toShiftedWords(params.narration.inputSlot, narrationStartMs) : [];
    const speechWords = dubWords.length > 0 ? dubWords : (subtitles?.words ?? []);
    return {
      segments,
      ...(subtitles ? { subtitles } : {}),
      ...(params.dataCards?.length ? { dataCards: params.dataCards } : {}),
      ...(music ? { music } : {}),
      ...(narration ? { narration } : {}),
      ...(speechWords.length > 0 ? { speechWords } : {}),
      expectedTexts,
    };
  }

  const firstDubSlot = [...slotDubBoundaries.keys()][0];
  const fallbackWords = firstDubSlot !== undefined ? toShiftedWords(firstDubSlot, 0) : [];
  return {
    segments: [],
    ...(fallbackWords.length > 0 ? { speechWords: fallbackWords } : {}),
    expectedTexts,
  };
}

/** 按精确 (runId, revisionId) 或冻结 finalOutput 提取基版渲染操作的真实时间轴；复用 operationsFor 与包装源镜追溯，不吞坏 JSON、不猜测多 render 基版。 */
export function extractTimelineForRunRevision(
  db: AgentDatabase,
  runId: string,
  revisionId?: string | null,
  scope?: { ownerId: string; conversationId: string },
): ReturnType<typeof extractTimelineSegmentsFromRenderOp> {
  const run = stmt(db, "SELECT * FROM production_runs WHERE id = ?").get(runId) as RunRow | undefined;
  if (scope) {
    if (!run || run.owner_id !== scope.ownerId || run.conversation_id !== scope.conversationId) {
      return { segments: [], expectedTexts: [] };
    }
  }
  const ops = operationsFor(db, runId);
  const parseOpSpec = (raw: string): SnapshotOperation => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "运行操作快照（production_operations.spec_json）JSON 损坏，无法核实基版时间轴边界，已拒绝放宽锁定保护。");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "运行操作快照（production_operations.spec_json）格式无效，无法核实基版时间轴边界，已拒绝放宽锁定保护。");
    }
    return parsed as SnapshotOperation;
  };

  const parsedOps = ops.map(op => ({ row: op, spec: parseOpSpec(op.spec_json) }));
  const allOperations = parsedOps.map(item => item.spec);

  if (revisionId) {
    const matched = parsedOps.filter(item => item.row.output_revision_id === revisionId);
    if (matched.length !== 1) return { segments: [], expectedTexts: [] };
    const target = matched[0]!;
    if (target.row.state !== "succeeded" || target.spec.kind !== "render") {
      return { segments: [], expectedTexts: [] };
    }
    return extractTimelineSegmentsFromRenderOp(db, target.spec, { allOperations, operationRows: ops });
  }

  // 缺 revisionId 时，优先按冻结 snapshot.finalOutput 精准定位唯一成功 render 操作；
  // 仅当旧单无 snapshot 行且全 run 仅有唯一 render 时兼容，绝不对多 render 猜测基版。
  if (run) {
    const hasSnapshot = stmt(db, "SELECT 1 FROM production_snapshots WHERE id = ?").get(run.snapshot_id);
    if (hasSnapshot) {
      const snap = snapshotFor(db, run);
      const finalSpec = findFinalOutputOperationSpec(snap.spec);
      if (!finalSpec || finalSpec.kind !== "render") return { segments: [], expectedTexts: [] };
      const matched = parsedOps.filter(item => item.row.id === finalSpec.operationId);
      if (matched.length !== 1 || matched[0]!.row.state !== "succeeded") {
        return { segments: [], expectedTexts: [] };
      }
      return extractTimelineSegmentsFromRenderOp(db, matched[0]!.spec, { allOperations, operationRows: ops });
    }
  }
  const renderOps = parsedOps.filter(item => item.spec.kind === "render");
  if (renderOps.length !== 1) return { segments: [], expectedTexts: [] };
  return extractTimelineSegmentsFromRenderOp(db, renderOps[0]!.spec, { allOperations, operationRows: ops });
}

export interface ValidateEditMutationLocksParams {
  editInput: Record<string, unknown>;
  action?: "patch" | "recut";
  baseRunId?: string;
  baseRevisionId?: string | null;
  constraints: DeliveryQcLockConstraints;
  timelineSegments: readonly DeliveryQcTimelineSegment[];
  invalidCutSpecs?: readonly { reason: string }[];
  requireBaseLockedSourceCutsMatch?: boolean;
}

export type EditMutationLockVerdict =
  | { ok: true }
  | { ok: false; kind: "invalidCutSpecs" | "restore" | "baseMismatch" | "pictureReplacements" | "segmentTransforms" | "visualPatches" | "recut"; reason: string };

/**
 * 统一的局改/重剪用户锁点校验（交付前 QC 与普通非 QC edit_video 共用）：
 * - 基于修改前的真实基版时间轴统一校验 shotIndex / segmentId / startMs+endMs / 跨段 / recut / restoreRunId；
 * - 拆分未锁段时不按新下标误判后续未动锁段；
 * - 时间轴缺失、残缺或目标寻址不明确时按 fail-closed 拦截，绝不绕过用户锁；
 * - 无用户锁或纯音量/音频调整保持放行。
 */
export function validateEditMutationLocks(params: ValidateEditMutationLocksParams): EditMutationLockVerdict {
  if (params.invalidCutSpecs && params.invalidCutSpecs.length > 0) {
    return {
      ok: false,
      kind: "invalidCutSpecs",
      reason: `用户显式切点约束存在无效或冲突定义：${params.invalidCutSpecs[0]!.reason}`,
    };
  }
  const { editInput, constraints, timelineSegments } = params;
  const action = params.action ?? "patch";
  const hasSegmentLevelLock =
    Boolean(constraints.lockAllSegments)
    || constraints.lockedShotIndices.length > 0
    || constraints.lockedSegmentIds.length > 0
    || (constraints.lockedSourceCuts?.length ?? 0) > 0
    || (constraints.lockedSourceDigests?.length ?? 0) > 0;
  const hasRangeLevelLock = constraints.lockedRangesMs.length > 0;
  if (!hasSegmentLevelLock && !hasRangeLevelLock) {
    return { ok: true };
  }

  // 有用户锁点时禁止通过 restoreRunId/restoreRevisionId 跨版本回滚覆盖锁段（同版本无操作恢复除外）。
  if (editInput.restoreRunId !== undefined || editInput.restoreRevisionId !== undefined) {
    const restoreRunId = typeof editInput.restoreRunId === "string" ? editInput.restoreRunId : undefined;
    const restoreRevisionId = typeof editInput.restoreRevisionId === "string" ? editInput.restoreRevisionId : undefined;
    const isSameBase =
      Boolean(params.baseRunId && restoreRunId && restoreRunId === params.baseRunId)
      && Boolean(params.baseRevisionId && restoreRevisionId && restoreRevisionId === params.baseRevisionId);
    if (!isSameBase) {
      return {
        ok: false,
        kind: "restore",
        reason: "当前存在用户锁点，禁止通过 restoreRunId/restoreRevisionId 跨版本回滚覆盖已锁定片段。",
      };
    }
  }

  const hasInvalidTimeline =
    timelineSegments.some(
      s => !Number.isFinite(s.timelineStartMs)
        || !Number.isFinite(s.timelineEndMs)
        || s.timelineStartMs < 0
        || s.timelineEndMs <= s.timelineStartMs,
    )
    || new Set(timelineSegments.map(s => s.shotIndex)).size !== timelineSegments.length;
  const missingLockedShot = constraints.lockedShotIndices.some(
    lockedIdx => !timelineSegments.some(s => s.shotIndex === lockedIdx),
  );

  const checkTargetLock = (rawTarget: unknown, allowSegmentSelectors: boolean): string | null => {
    if (!rawTarget || typeof rawTarget !== "object" || Array.isArray(rawTarget)) {
      return "局改目标无效或不明确，无法核实是否命中用户锁点，已拒绝改动。";
    }
    const target = rawTarget as {
      shotIndex?: unknown;
      segmentId?: unknown;
      startMs?: unknown;
      endMs?: unknown;
    };
    const hasShot = allowSegmentSelectors && target.shotIndex !== undefined;
    const hasSegId = allowSegmentSelectors && target.segmentId !== undefined;
    const hasRange = target.startMs !== undefined || target.endMs !== undefined;
    const selectorCount = Number(hasShot) + Number(hasSegId) + Number(hasRange);
    if (selectorCount !== 1) {
      return allowSegmentSelectors
        ? "局改目标须且仅须明确指定 shotIndex、segmentId 或 startMs+endMs 之一，目标不明确不得绕过用户锁点。"
        : "视觉贴片目标须明确指定 startMs 与 endMs，目标不明确不得绕过用户锁点。";
    }
    if (constraints.lockAllSegments) {
      return "用户明确要求严格保持切点，所有镜头切点均已锁定，不得自动改动。";
    }

    if (hasShot) {
      const shotIndex = target.shotIndex;
      if (typeof shotIndex !== "number" || !Number.isInteger(shotIndex) || shotIndex < 1) {
        return "目标镜号（shotIndex）无效，无法核实是否命中用户锁点，已拒绝改动。";
      }
      if (constraints.lockedShotIndices.includes(shotIndex)) {
        return `第 ${shotIndex} 镜已被用户锁定，不得自动改动。`;
      }
      const directSourceCut = constraints.lockedSourceCuts?.find(cut => cut.shotIndex === shotIndex);
      if (directSourceCut) {
        return `第 ${shotIndex} 镜源入出点（${(directSourceCut.sourceStartMs / 1000).toFixed(2)}–${(directSourceCut.sourceEndMs / 1000).toFixed(2)}s）已被用户锁定，不得自动改动。`;
      }
      if (timelineSegments.length === 0 || hasInvalidTimeline || missingLockedShot) {
        return `当前时间轴缺失或不完整，无法核实第 ${shotIndex} 镜是否命中用户锁点，已拒绝改动。`;
      }
      const matched = timelineSegments.filter(s => s.shotIndex === shotIndex);
      if (matched.length !== 1) {
        return `当前时间轴无法唯一确定第 ${shotIndex} 镜位置，无法核实是否命中用户锁点，已拒绝改动。`;
      }
      const seg = matched[0]!;
      return isLockedByUserConstraint(constraints, seg.timelineStartMs, seg.timelineEndMs, seg)
        ?? isRangeLockedByUserConstraint(constraints, seg.timelineStartMs, seg.timelineEndMs, timelineSegments);
    }

    if (hasSegId) {
      const segId = target.segmentId;
      if (typeof segId !== "string" || !segId.trim()) {
        return "目标片段编号（segmentId）无效，无法核实是否命中用户锁点，已拒绝改动。";
      }
      if (constraints.lockedSegmentIds.includes(segId)) {
        return `片段 ${segId} 为用户手工锁定片段，不得自动改动。`;
      }
      if (timelineSegments.length === 0 || hasInvalidTimeline || missingLockedShot) {
        return `当前时间轴缺失或不完整，无法核实片段「${segId}」是否命中用户锁点，已拒绝改动。`;
      }
      const matched = timelineSegments.filter(s => segmentMatchesId(s, segId));
      if (matched.length !== 1) {
        return `当前时间轴无法唯一确定片段「${segId}」位置，无法核实是否命中用户锁点，已拒绝改动。`;
      }
      const seg = matched[0]!;
      return isLockedByUserConstraint(constraints, seg.timelineStartMs, seg.timelineEndMs, seg)
        ?? isRangeLockedByUserConstraint(constraints, seg.timelineStartMs, seg.timelineEndMs, timelineSegments);
    }

    const startMs = target.startMs;
    const endMs = target.endMs;
    if (
      typeof startMs !== "number"
      || typeof endMs !== "number"
      || !Number.isFinite(startMs)
      || !Number.isFinite(endMs)
      || startMs < 0
      || endMs <= startMs
    ) {
      return "目标时间区间（startMs/endMs）无效或不完整，无法核实是否命中用户锁点，已拒绝改动。";
    }
    const directRangeHit = isLockedByUserConstraint(constraints, startMs, endMs, undefined);
    if (directRangeHit) return directRangeHit;

    if (hasSegmentLevelLock) {
      if (timelineSegments.length === 0 || hasInvalidTimeline || missingLockedShot) {
        return `当前时间轴缺失或不完整，无法核实 ${formatSpanMs(startMs, endMs)} 是否命中用户锁点，已拒绝改动。`;
      }
      const overlapping = timelineSegments.filter(seg => overlaps(seg.timelineStartMs, seg.timelineEndMs, startMs, endMs));
      for (const seg of overlapping) {
        const hit = isLockedByUserConstraint(constraints, startMs, endMs, seg);
        if (hit) return hit;
      }
      let coveredUntil = startMs;
      const sortedOverlap = [...overlapping].sort((a, b) => a.timelineStartMs - b.timelineStartMs);
      for (const seg of sortedOverlap) {
        if (seg.timelineStartMs > coveredUntil) break;
        if (seg.timelineEndMs > coveredUntil) coveredUntil = seg.timelineEndMs;
        if (coveredUntil >= endMs) break;
      }
      if (coveredUntil < endMs) {
        return `目标区间 ${formatSpanMs(startMs, endMs)} 在当前时间轴上定位不明确，无法核实是否命中用户锁点，已拒绝改动。`;
      }
    }
    return null;
  };

  const verifyBaseLockedSourceCuts = (): EditMutationLockVerdict | null => {
    if (!params.requireBaseLockedSourceCutsMatch) return null;
    const shotSourceCuts = (constraints.lockedSourceCuts ?? []).filter(cut => cut.shotIndex !== null);
    if (shotSourceCuts.length === 0) return null;
    if (timelineSegments.length === 0 || hasInvalidTimeline) {
      return {
        ok: false,
        kind: "baseMismatch",
        reason: "当前基版缺少完整时间轴，无法核实用户显式指定的源入出点约束，已拒绝改动。",
      };
    }
    for (const cut of shotSourceCuts) {
      const matched = timelineSegments.filter(s => s.shotIndex === cut.shotIndex);
      if (matched.length !== 1) {
        return {
          ok: false,
          kind: "baseMismatch",
          reason: `当前基版未找到第 ${cut.shotIndex} 镜，无法满足用户显式源入出点（${formatSpanMs(cut.sourceStartMs, cut.sourceEndMs)}）约束。`,
        };
      }
      const seg = matched[0]!;
      const segSourceEnd = seg.sourceEndMs ?? (seg.sourceStartMs + seg.durationMs);
      const expectedDuration = cut.sourceEndMs - cut.sourceStartMs;
      if (
        seg.kind !== "video"
        || seg.sourceStartMs !== cut.sourceStartMs
        || segSourceEnd !== cut.sourceEndMs
        || seg.durationMs !== expectedDuration
      ) {
        return {
          ok: false,
          kind: "baseMismatch",
          reason: `当前基版第 ${cut.shotIndex} 镜源入出点（${formatSpanMs(seg.sourceStartMs, segSourceEnd)}）与用户显式锁定要求（${formatSpanMs(cut.sourceStartMs, cut.sourceEndMs)}）不符，请先修正基版再局改。`,
        };
      }
    }
    return null;
  };

  if (action === "recut") {
    const rawKeep = editInput.keep;
    if (!Array.isArray(rawKeep) || rawKeep.length === 0) {
      return { ok: false, kind: "recut", reason: "重剪缺少有效保留区间（keep），无法核实是否改动用户锁点，已拒绝改动。" };
    }
    if (hasSegmentLevelLock && (timelineSegments.length === 0 || hasInvalidTimeline || missingLockedShot)) {
      return { ok: false, kind: "recut", reason: "当前时间轴缺失或不完整，无法核实重剪是否改动用户锁点，已拒绝改动。" };
    }
    const baseCheck = verifyBaseLockedSourceCuts();
    if (baseCheck) return baseCheck;

    const keepRanges: Array<{ startMs: number; endMs: number }> = [];
    for (const entry of rawKeep) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return { ok: false, kind: "recut", reason: "重剪保留区间格式无效，无法核实是否改动用户锁点，已拒绝改动。" };
      }
      const { startMs, endMs } = entry as { startMs?: unknown; endMs?: unknown };
      if (
        typeof startMs !== "number"
        || typeof endMs !== "number"
        || !Number.isFinite(startMs)
        || !Number.isFinite(endMs)
        || startMs < 0
        || endMs <= startMs
      ) {
        return { ok: false, kind: "recut", reason: "重剪保留区间起止时间无效，无法核实是否改动用户锁点，已拒绝改动。" };
      }
      keepRanges.push({ startMs, endMs });
    }

    const mergedKeep: Array<{ startMs: number; endMs: number }> = [];
    for (const r of keepRanges) {
      const prev = mergedKeep.at(-1);
      if (prev && prev.endMs === r.startMs) {
        prev.endMs = r.endMs;
      } else {
        mergedKeep.push({ startMs: r.startMs, endMs: r.endMs });
      }
    }

    const assertLockedSpanIntact = (lockStart: number, lockEnd: number, lockReason: string, enforceOrder: boolean): string | null => {
      if (lockEnd <= lockStart) return null;
      const hitIndices: number[] = [];
      for (let i = 0; i < mergedKeep.length; i++) {
        const k = mergedKeep[i]!;
        if (overlaps(k.startMs, k.endMs, lockStart, lockEnd)) {
          hitIndices.push(i);
        }
      }
      if (hitIndices.length !== 1) {
        return `重剪（recut）删除、拆分或重复了已锁定区间（${formatSpanMs(lockStart, lockEnd)}）：${lockReason}`;
      }
      const hitIdx = hitIndices[0]!;
      const cover = mergedKeep[hitIdx]!;
      if (cover.startMs > lockStart || cover.endMs < lockEnd) {
        return `重剪（recut）裁切了已锁定区间（${formatSpanMs(lockStart, lockEnd)}）：${lockReason}`;
      }
      if (enforceOrder) {
        for (let i = 0; i < hitIdx; i++) {
          if (mergedKeep[i]!.endMs > lockStart) {
            return `重剪（recut）重排了已锁定区间顺序（${formatSpanMs(lockStart, lockEnd)}）：${lockReason}`;
          }
        }
        for (let i = hitIdx + 1; i < mergedKeep.length; i++) {
          if (mergedKeep[i]!.startMs < lockEnd) {
            return `重剪（recut）重排了已锁定区间顺序（${formatSpanMs(lockStart, lockEnd)}）：${lockReason}`;
          }
        }
      }
      return null;
    };

    for (const seg of timelineSegments) {
      const lockReason = isLockedByUserConstraint(constraints, seg.timelineStartMs, seg.timelineEndMs, seg);
      if (!lockReason) continue;
      const violated = assertLockedSpanIntact(seg.timelineStartMs, seg.timelineEndMs, lockReason, true);
      if (violated) return { ok: false, kind: "recut", reason: violated };
    }
    const totalEndMs = timelineSegments.reduce((max, s) => Math.max(max, s.timelineEndMs), 0);
    for (const r of constraints.lockedRangesMs) {
      const rStart = r.startMs;
      const rEnd = totalEndMs > 0 ? Math.min(r.endMs, totalEndMs) : r.endMs;
      if (rEnd <= rStart) continue;
      const violated = assertLockedSpanIntact(rStart, rEnd, `${formatSpanMs(r.startMs, r.endMs)} ${r.reason}`, false);
      if (violated) return { ok: false, kind: "recut", reason: violated };
    }

    if (editInput.restoreHeadMs !== undefined) {
      const headMs = editInput.restoreHeadMs;
      if (typeof headMs !== "number" || !Number.isFinite(headMs) || headMs < 0) {
        return { ok: false, kind: "recut", reason: "重剪 restoreHeadMs 参数无效，无法核实是否改写用户锁点，已拒绝改动。" };
      }
      if (headMs > 0) {
        const first = keepRanges[0]!;
        const probeEnd = Math.min(first.endMs, first.startMs + 1);
        const headLock = checkTargetLock({ startMs: first.startMs, endMs: probeEnd }, false);
        if (headLock) {
          return { ok: false, kind: "recut", reason: `重剪 restoreHeadMs 会向前回推已锁定片段入点：${headLock}` };
        }
      }
    }
    return { ok: true };
  }

  const picReps = Array.isArray(editInput.pictureReplacements) ? editInput.pictureReplacements : [];
  for (const rep of picReps) {
    const locked = checkTargetLock(rep, true);
    if (locked) return { ok: false, kind: "pictureReplacements", reason: locked };
  }
  const transforms = Array.isArray(editInput.segmentTransforms) ? editInput.segmentTransforms : [];
  for (const tr of transforms) {
    const locked = checkTargetLock(tr, true);
    if (locked) return { ok: false, kind: "segmentTransforms", reason: locked };
  }
  const visualPatches = Array.isArray(editInput.visualPatches) ? editInput.visualPatches : [];
  for (const vp of visualPatches) {
    const locked = checkTargetLock(vp, false);
    if (locked) return { ok: false, kind: "visualPatches", reason: locked };
  }

  if (picReps.length > 0 || transforms.length > 0 || visualPatches.length > 0) {
    const baseCheck = verifyBaseLockedSourceCuts();
    if (baseCheck) return baseCheck;
  }

  return { ok: true };
}

/** 对交付前 QC 回合发起的 edit_video(patch) 做原声保护、手工锁点、目标版本与同因重复补丁强校验。 */
export function validateQcPatchRequest(params: {
  patchInput: Record<string, unknown>;
  currentRunId: string;
  currentRevisionId: string | null;
  constraints: DeliveryQcConstraints;
  timelineSegments: readonly DeliveryQcTimelineSegment[];
  attemptedPatchFingerprints: readonly string[];
  subtitlesApprovedOrManual?: boolean;
}): { ok: true; patchFingerprint: string } | { ok: false; code: "AUTHORIZATION_REQUIRED" | "TARGET_SCOPE_MISMATCH" | "INVALID_INPUT"; message: string } {
  const { patchInput, currentRunId, currentRevisionId, constraints, timelineSegments, attemptedPatchFingerprints } = params;
  if (constraints.factsCorrupt) {
    return { ok: false, code: "AUTHORIZATION_REQUIRED", message: "指令事实或约束记录校验失败，交付前 QC 禁止自动执行局部修改。" };
  }
  if (constraints.watchOnly || constraints.confirmFirst) {
    return { ok: false, code: "AUTHORIZATION_REQUIRED", message: "用户要求只看/先确认方案，交付前 QC 禁止自动执行局部修改。" };
  }
  const runId = typeof patchInput.runId === "string" ? patchInput.runId : undefined;
  const baseRevisionId = typeof patchInput.baseRevisionId === "string" ? patchInput.baseRevisionId : undefined;
  const sourceVideo = patchInput.sourceVideo as { artifactId?: string; revisionId?: string } | undefined;

  if (runId !== undefined) {
    if (runId !== currentRunId) {
      return { ok: false, code: "TARGET_SCOPE_MISMATCH", message: "交付前 QC 局改只能基于当前待复校成片运行，不能修改其他无关运行。" };
    }
    if (currentRevisionId && baseRevisionId && baseRevisionId !== currentRevisionId) {
      return { ok: false, code: "TARGET_SCOPE_MISMATCH", message: "交付前 QC 局改必须基于当前待复校修订版本续版，不能改写其他修订。" };
    }
  } else if (sourceVideo?.revisionId) {
    if (currentRevisionId && sourceVideo.revisionId !== currentRevisionId) {
      return { ok: false, code: "TARGET_SCOPE_MISMATCH", message: "交付前 QC 独立视频局改仅允许作用于当前待复校成片，禁止改写其他素材。" };
    }
  } else {
    return { ok: false, code: "INVALID_INPUT", message: "交付前 QC 局改必须明确指向当前待复校成片。" };
  }

  // 保原声校验（EditSegmentGain 真实字段为 gain，同时拦住 pictureReplacements.preserveOriginalAudio=false 整段换声）
  if (constraints.preserveOriginalAudio) {
    if (typeof patchInput.originalGain === "number" && patchInput.originalGain <= 0) {
      return { ok: false, code: "AUTHORIZATION_REQUIRED", message: "用户明确要求保留原声，交付前 QC 局改禁止将原声增益设为 0。" };
    }
    const segGains = Array.isArray(patchInput.segmentGains)
      ? patchInput.segmentGains as Array<{ gain?: unknown; originalGain?: unknown }>
      : [];
    if (segGains.some(g =>
      (typeof g?.gain === "number" && g.gain <= 0)
      || (typeof g?.originalGain === "number" && g.originalGain <= 0),
    )) {
      return { ok: false, code: "AUTHORIZATION_REQUIRED", message: "用户明确要求保留原声，交付前 QC 局改禁止静音任何原声片段。" };
    }
    const picReps = Array.isArray(patchInput.pictureReplacements)
      ? patchInput.pictureReplacements as Array<{ preserveOriginalAudio?: unknown }>
      : [];
    if (picReps.some(rep => rep?.preserveOriginalAudio === false)) {
      return { ok: false, code: "AUTHORIZATION_REQUIRED", message: "用户明确要求保留原声，交付前 QC 换画面禁止关闭 preserveOriginalAudio 替换原声。" };
    }
  }

  // 禁字幕保护：用户明确要求不要字幕（含同轮前序收紧）时，交付前 QC 局改禁止新增或绑回字幕轨。
  if (constraints.forbidsSubtitles && patchInput.subtitles !== undefined && patchInput.subtitles !== null) {
    return { ok: false, code: "AUTHORIZATION_REQUIRED", message: "用户明确要求不要字幕，交付前 QC 局改禁止新增或绑定字幕轨。" };
  }

  // 已认可/手改字幕保护
  if (params.subtitlesApprovedOrManual && patchInput.subtitles !== undefined) {
    return { ok: false, code: "AUTHORIZATION_REQUIRED", message: "当前字幕轨已经用户认可或手改，交付前 QC 禁止自动覆盖字幕配置。" };
  }

  // 手工锁点校验：复用统一目标校验，覆盖 shotIndex / segmentId / startMs+endMs / 跨段 / restoreRunId 与缺失时间轴 fail-closed。
  if (typeof patchInput.originalGain === "number" && patchInput.originalGain <= 0) {
    const lockedAudioSeg = timelineSegments.find(seg =>
      Boolean(isLockedByUserConstraint(constraints, seg.timelineStartMs, seg.timelineEndMs, seg)),
    );
    if (lockedAudioSeg) {
      return { ok: false, code: "AUTHORIZATION_REQUIRED", message: "交付前 QC 局改将全局原声增益设为 0 会静音已锁定片段原声，已拦截。" };
    }
  }
  const lockVerdict = validateEditMutationLocks({
    editInput: patchInput,
    action: "patch",
    baseRunId: currentRunId,
    baseRevisionId: currentRevisionId,
    constraints,
    timelineSegments,
  });
  if (!lockVerdict.ok) {
    const prefix =
      lockVerdict.kind === "segmentTransforms"
        ? "交付前 QC 画面变换命中用户锁点："
        : lockVerdict.kind === "visualPatches"
          ? "交付前 QC 视觉贴片命中用户锁点："
          : lockVerdict.kind === "restore"
            ? "交付前 QC 跨版本恢复命中用户锁点："
            : "交付前 QC 局改命中用户锁点：";
    return { ok: false, code: "AUTHORIZATION_REQUIRED", message: `${prefix}${lockVerdict.reason}` };
  }

  // 计算实质改动指纹（排除 runId / baseRevisionId），拦截重复提交同一无进展局改。
  const { runId: _r, baseRevisionId: _b, ...substantivePatch } = patchInput;
  const patchFingerprint = digestOf(substantivePatch);
  if (attemptedPatchFingerprints.includes(patchFingerprint)) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "该局部修改方案此前已尝试且未消除同因缺陷，已停止重复提交；请更换修复方式或如实向用户汇报保留版本与剩余疑点。",
    };
  }

  return { ok: true, patchFingerprint };
}

export interface DeliveryQcFrameVerificationResult {
  verified: boolean;
  reason?:
    | "missing_frame_receipt"
    | "missing_qc_report"
    | "outbound_or_visual_not_allowed"
    | "unresolved_defects"
    | "unresolved_blocked_defects"
    | "lip_sync_audit_missing"
    | "lip_sync_not_verifiable"
    | "lip_sync_frame_coverage_incomplete"
    | "patched_defect_blocked_by_frame_window"
    | "patched_defect_frame_coverage_incomplete"
    | "identity_blocked_by_frame_window"
    | "identity_frame_coverage_incomplete"
    | "frame_out_of_video_bounds"
    | "frame_outside_allowed_window";
  detail?: string;
  missingSegments?: number[];
  missingRanges?: TimeRangeMs[];
  missingIdentityShots?: number[];
  blockedRanges?: TimeRangeMs[];
  suggestedMissingTimesMs?: number[];
  validInspectedTimesMs?: number[];
}

export interface DeliveryQcInspectPlan {
  recommendedTimesMs: number[];
  uncoveredAfterBudget: boolean;
  blockedByWindowRanges: TimeRangeMs[];
  remainingGapSummary: string[];
}

function formatSpanMs(startMs: number, endMs: number): string {
  return `${(startMs / 1000).toFixed(2)}–${(endMs / 1000).toFixed(2)}s`;
}

/** 通用首/中/尾代表下标（任意镜头/分段数共用，不手写 1/2/3 镜分支）。 */
function pickRepresentativeIndices(count: number): number[] {
  if (count <= 0) return [];
  return [...new Set([0, Math.floor(count / 2), count - 1])].sort((a, b) => a - b);
}

/** 严格按原契约精确匹配用户允许时点/区间；严禁 ±50ms 放宽或把超片长授权映射到片尾。 */
function isFrameTimeAllowedByConstraints(
  timeMs: number,
  durationMs: number,
  constraints: DeliveryQcConstraints,
): boolean {
  const rounded = Math.round(timeMs);
  if (!Number.isFinite(rounded) || rounded < 0) return false;
  const hasPoints = constraints.allowedFrameTimesMs.length > 0;
  const hasRanges = constraints.allowedFrameRangesMs.length > 0;
  if (!hasPoints && !hasRanges) return rounded <= durationMs + 50;
  if (rounded > durationMs) return false;
  if (constraints.allowedFrameTimesMs.some(pt => Math.round(pt) === rounded)) return true;
  return constraints.allowedFrameRangesMs.some(r => rounded >= r.startMs && rounded <= r.endMs);
}

/** 严格互不重叠区间匹配：非尾段半开 [start, end)、尾段闭区间 [start, end]，不把 <40ms 尾镜前移到上一镜末帧。 */
function isTimeInInterval(
  timeMs: number,
  range: TimeRangeMs,
  durationMs: number,
  isLast: boolean,
): boolean {
  if (range.endMs <= range.startMs) {
    return Math.round(timeMs) === Math.round(range.startMs);
  }
  return isLast || range.endMs >= durationMs
    ? timeMs >= range.startMs && timeMs <= range.endMs
    : timeMs >= range.startMs && timeMs < range.endMs;
}

function pickAllowedTimeInRange(
  range: TimeRangeMs,
  durationMs: number,
  constraints: DeliveryQcConstraints,
  preferredMs?: number,
  isLast = false,
): number | null {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return null;
  const maxMs = Math.max(0, durationMs - 40);
  const tail = isLast || range.endMs >= durationMs;
  const isPoint = range.endMs <= range.startMs;
  const lo = isPoint ? Math.round(range.startMs) : Math.max(0, Math.ceil(range.startMs));
  const hi = isPoint
    ? Math.round(range.startMs)
    : Math.min(maxMs, tail ? Math.floor(range.endMs) : Math.ceil(range.endMs) - 1);
  // 若目标段起于可抽帧上限 maxMs 之后（如最后镜头短于 40ms）或无合法可抽帧点，直接返回 null 如实报缺。
  if (lo < 0 || hi > maxMs || hi < lo) return null;

  const pref = Math.max(lo, Math.min(hi, Math.round(preferredMs ?? ((range.startMs + range.endMs) / 2))));
  const hasPoints = constraints.allowedFrameTimesMs.length > 0;
  const hasRanges = constraints.allowedFrameRangesMs.length > 0;
  if (!hasPoints && !hasRanges) {
    return isTimeInInterval(pref, range, durationMs, isLast) ? pref : null;
  }

  const candidates: number[] = [];
  for (const ar of constraints.allowedFrameRangesMs) {
    if (!isPoint && Math.min(range.endMs, ar.endMs) <= Math.max(range.startMs, ar.startMs)) continue;
    const iLo = Math.max(lo, Math.ceil(ar.startMs));
    const iHi = Math.min(hi, Math.floor(ar.endMs));
    if (iHi >= iLo) {
      const picked = pref >= iLo && pref <= iHi ? pref : Math.floor((iLo + iHi) / 2);
      if (isFrameTimeAllowedByConstraints(picked, durationMs, constraints) && isTimeInInterval(picked, range, durationMs, isLast)) {
        candidates.push(picked);
      }
    }
  }
  for (const rawPt of constraints.allowedFrameTimesMs) {
    const pt = Math.round(rawPt);
    if (pt >= lo && pt <= hi && isFrameTimeAllowedByConstraints(pt, durationMs, constraints) && isTimeInInterval(pt, range, durationMs, isLast)) {
      candidates.push(pt);
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => Math.abs(a - pref) - Math.abs(b - pref));
  return candidates[0]!;
}

function buildIdentityReviewTargets(
  timelineSegments: readonly DeliveryQcTimelineSegment[] | undefined,
  durationMs: number,
  constraints: DeliveryQcConstraints,
): DeliveryQcIdentityReviewTarget[] {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return [];
  const segs = timelineSegments ?? [];
  const zoneCount = durationMs <= 2500 ? 1 : 3;
  const spans: Array<{ shotIndex?: number; segmentId?: string; startMs: number; endMs: number; isLast: boolean }> =
    segs.length > 0
      ? pickRepresentativeIndices(segs.length).map((idx, pos, arr) => {
          const s = segs[idx]!;
          return { shotIndex: s.shotIndex, segmentId: s.segmentId, startMs: s.timelineStartMs, endMs: s.timelineEndMs, isLast: pos === arr.length - 1 };
        })
      : Array.from({ length: zoneCount }, (_, i) => ({
          startMs: Math.floor((durationMs * i) / zoneCount),
          endMs: i === zoneCount - 1 ? durationMs : Math.floor((durationMs * (i + 1)) / zoneCount),
          isLast: i === zoneCount - 1,
        }));
  return spans.map(s => {
    const preferred = Math.round((s.startMs + s.endMs) / 2);
    const allowed = pickAllowedTimeInRange(s, durationMs, constraints, preferred, s.isLast);
    return {
      ...(s.shotIndex !== undefined ? { shotIndex: s.shotIndex } : {}),
      ...(s.segmentId !== undefined ? { segmentId: s.segmentId } : {}),
      startMs: s.startMs,
      endMs: s.endMs,
      representativeTimeMs: allowed ?? preferred,
      ...(s.isLast ? { isLast: true } : {}),
      ...(allowed === null ? { blockedByFrameWindow: true } : {}),
    };
  });
}

/** 兼容新旧记录：新版复用持久化 identityReviewTargets；旧报告无该字段时按 suggestedInspectTimesMs 中点切分互不重叠区间，不编造镜头号。 */
function resolveEffectiveIdentityTargets(
  report: DeliveryQcReport,
  constraints: DeliveryQcConstraints,
): DeliveryQcIdentityReviewTarget[] {
  if (!Number.isFinite(report.durationMs) || report.durationMs <= 0) return [];
  if (report.identityReviewTargets && report.identityReviewTargets.length > 0) {
    return report.identityReviewTargets.map((t, idx, arr) => {
      const isLast = Boolean(t.isLast) || idx === arr.length - 1;
      const allowed = pickAllowedTimeInRange(
        { startMs: t.startMs, endMs: t.endMs },
        report.durationMs,
        constraints,
        t.representativeTimeMs,
        isLast,
      );
      return {
        ...t,
        isLast,
        representativeTimeMs: allowed ?? t.representativeTimeMs,
        blockedByFrameWindow: Boolean(t.blockedByFrameWindow) || allowed === null,
      };
    });
  }
  const pts = [...new Set(
    (report.suggestedInspectTimesMs ?? [])
      .filter(t => typeof t === "number" && Number.isFinite(t) && t >= 0 && t <= report.durationMs)
      .map(t => Math.round(t)),
  )].sort((a, b) => a - b);
  if (pts.length === 0) return buildIdentityReviewTargets(undefined, report.durationMs, constraints);
  const picked = pickRepresentativeIndices(pts.length).map(i => pts[i]!);
  return picked.map((pt, i, arr) => {
    const startMs = i === 0 ? 0 : Math.floor((arr[i - 1]! + pt) / 2);
    const endMs = i === arr.length - 1 ? report.durationMs : Math.floor((pt + arr[i + 1]!) / 2);
    const isLast = i === arr.length - 1;
    const allowed = pickAllowedTimeInRange({ startMs, endMs }, report.durationMs, constraints, pt, isLast);
    return {
      startMs,
      endMs,
      representativeTimeMs: allowed ?? pt,
      ...(isLast ? { isLast: true } : {}),
      ...(allowed === null ? { blockedByFrameWindow: true } : {}),
    };
  });
}

function isLipTargetVoicedCovered(
  target: DeliveryQcLipSyncTarget,
  frames: readonly number[],
  durationMs: number,
  isLast: boolean,
): number[] {
  return frames.filter(t => {
    if (!isTimeInInterval(t, target, durationMs, isLast)) return false;
    if (target.voicedWindows.some(w => t >= w.startMs - 100 && t <= w.endMs + 100)) return true;
    if (target.voicedTimeMs !== null && Math.abs(t - target.voicedTimeMs) <= 150) return true;
    return target.voicedWindows.length === 0 && target.voicedTimeMs === null;
  });
}

function isLipTargetSilentCovered(
  target: DeliveryQcLipSyncTarget,
  frames: readonly number[],
  voicedHits: readonly number[],
  durationMs: number,
  isLast: boolean,
): boolean {
  if (!target.requiresSilentFrame) return true;
  const silentHits = frames.filter(t => {
    const inOwnSeg = isTimeInInterval(t, target, durationMs, isLast);
    const exactSuggested = target.silentTimeMs !== null && Math.abs(t - target.silentTimeMs) <= 100;
    if (!inOwnSeg && !exactSuggested) return false;
    return target.silentWindows.some(w => t >= w.startMs - 100 && t <= w.endMs + 100) || exactSuggested;
  });
  return voicedHits.some(tv => silentHits.some(ts => Math.abs(ts - tv) >= 100));
}

function requiresIdentityReviewGate(report: DeliveryQcReport, constraints: DeliveryQcConstraints): boolean {
  return Boolean(constraints.explicitVisualReviewRequested)
    || report.actionableDefects.some(d => d.code === "subject_identity_review")
    || Boolean(report.identityReviewTargets?.length);
}

interface VisualCoverageAnalysis {
  validFrames: number[];
  recommendedTimesMs: number[];
  uncoveredAfterBudget: boolean;
  missingLipSegments: number[];
  missingLipRanges: TimeRangeMs[];
  blockedLipRanges: TimeRangeMs[];
  missingPatchedRanges: TimeRangeMs[];
  blockedPatchedRanges: TimeRangeMs[];
  missingIdentityShots: number[];
  missingIdentityRanges: TimeRangeMs[];
  blockedIdentityRanges: TimeRangeMs[];
  blockedByWindowRanges: TimeRangeMs[];
  remainingGapSummary: string[];
}

/**
 * 视觉抽帧代表区间、允许窗口与缺口统一核验核心：
 * inspectDecodedFinalCut、planDeliveryQcInspectTimes、evaluateDeliveryQcFrameVerification 三处严格同源复用。
 */
function analyzeDeliveryQcVisualCoverage(params: {
  durationMs: number;
  constraints: DeliveryQcConstraints;
  lipSyncAudit?: DeliveryQcLipSyncAudit | undefined;
  priorPatchedDefectRanges?: readonly TimeRangeMs[] | undefined;
  identityTargets?: readonly DeliveryQcIdentityReviewTarget[] | undefined;
  objectiveDefects?: readonly DeliveryQcDefect[] | undefined;
  timelineSegments?: readonly DeliveryQcTimelineSegment[] | undefined;
  fallbackSuggestedTimesMs?: readonly number[] | undefined;
  alreadyInspectedTimesMs?: readonly number[] | undefined;
  maxFrames?: number | undefined;
  fillRemainingSlots?: boolean | undefined;
}): VisualCoverageAnalysis {
  const {
    durationMs,
    constraints,
    lipSyncAudit,
    priorPatchedDefectRanges,
    identityTargets,
    objectiveDefects,
    timelineSegments,
    fallbackSuggestedTimesMs,
    alreadyInspectedTimesMs,
    fillRemainingSlots = false,
  } = params;
  const cap = Math.max(1, Math.min(MAX_QC_INSPECT_FRAMES, params.maxFrames ?? MAX_QC_INSPECT_FRAMES));
  const validFrames = [...new Set(
    (alreadyInspectedTimesMs ?? [])
      .filter(t => typeof t === "number" && Number.isFinite(t) && t >= 0 && t <= durationMs + 50)
      .filter(t => isFrameTimeAllowedByConstraints(t, durationMs, constraints)),
  )].sort((a, b) => a - b);

  const out: VisualCoverageAnalysis = {
    validFrames,
    recommendedTimesMs: [],
    uncoveredAfterBudget: false,
    missingLipSegments: [],
    missingLipRanges: [],
    blockedLipRanges: [],
    missingPatchedRanges: [],
    blockedPatchedRanges: [],
    missingIdentityShots: [],
    missingIdentityRanges: [],
    blockedIdentityRanges: [],
    blockedByWindowRanges: [],
    remainingGapSummary: [],
  };
  if (durationMs <= 0) return out;

  const selected = out.recommendedTimesMs;
  const maxMs = Math.max(0, durationMs - 40);
  const planned = (): number[] => [...validFrames, ...selected];
  const pushRec = (rawMs: number): boolean => {
    const t = Math.round(rawMs);
    if (!Number.isFinite(t) || t < 0 || t > maxMs) return false;
    if (!isFrameTimeAllowedByConstraints(t, durationMs, constraints)) return false;
    if (validFrames.includes(t) || selected.includes(t)) return true;
    if (selected.length >= cap) {
      out.uncoveredAfterBudget = true;
      return false;
    }
    selected.push(t);
    return true;
  };
  const pushBlocked = (r: TimeRangeMs, bucket: TimeRangeMs[]) => {
    const copy = { startMs: r.startMs, endMs: r.endMs };
    bucket.push(copy);
    if (!out.blockedByWindowRanges.some(b => b.startMs === copy.startMs && b.endMs === copy.endMs)) {
      out.blockedByWindowRanges.push(copy);
    }
  };

  const hasPoints = constraints.allowedFrameTimesMs.length > 0;
  const hasRanges = constraints.allowedFrameRangesMs.length > 0;
  if (fillRemainingSlots && hasPoints && !hasRanges) {
    for (const pt of constraints.allowedFrameTimesMs) pushRec(pt);
    selected.sort((a, b) => a - b);
    return out;
  }

  // 1) 口型代表段发声/停顿对
  if (lipSyncAudit?.active && (lipSyncAudit.canVerifyWithFrames || fillRemainingSlots)) {
    const targets = lipSyncAudit.targets;
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i]!;
      const isLast = i === targets.length - 1;
      if (!fillRemainingSlots && (!target.mouthRoi || target.mouthRoiMissing)) continue;
      if (target.blockedByFrameWindow) {
        out.missingLipSegments.push(target.segmentIndex);
        out.missingLipRanges.push({ startMs: target.startMs, endMs: target.endMs });
        pushBlocked(target, out.blockedLipRanges);
        continue;
      }
      const voicedHits = isLipTargetVoicedCovered(target, validFrames, durationMs, isLast);
      if (voicedHits.length > 0 && isLipTargetSilentCovered(target, validFrames, voicedHits, durationMs, isLast)) continue;
      out.missingLipSegments.push(target.segmentIndex);
      out.missingLipRanges.push({ startMs: target.startMs, endMs: target.endMs });
      out.remainingGapSummary.push(`口型段 #${target.segmentIndex}（${formatSpanMs(target.startMs, target.endMs)}）发声/停顿真帧`);
      let curVoiced = isLipTargetVoicedCovered(target, planned(), durationMs, isLast);
      if (curVoiced.length === 0) {
        const vt = target.voicedTimeMs !== null ? Math.round(target.voicedTimeMs) : pickAllowedTimeInRange(target, durationMs, constraints, undefined, isLast);
        if (vt !== null && pushRec(vt)) {
          curVoiced = isLipTargetVoicedCovered(target, planned(), durationMs, isLast);
        } else if (vt === null || !isFrameTimeAllowedByConstraints(vt, durationMs, constraints) || vt > maxMs) {
          pushBlocked(target, out.blockedLipRanges);
          continue;
        }
      }
      if (target.requiresSilentFrame && !isLipTargetSilentCovered(target, planned(), curVoiced, durationMs, isLast)) {
        const st = target.silentTimeMs !== null ? Math.round(target.silentTimeMs) : null;
        if (st !== null && st >= 0 && st <= maxMs && isFrameTimeAllowedByConstraints(st, durationMs, constraints)) {
          pushRec(st);
        } else {
          pushBlocked(target, out.blockedLipRanges);
        }
      }
    }
  }

  // 2) 上次返修/局改缺陷时段（严格区间覆盖，不静默跳过窗外返修区）
  for (const r of priorPatchedDefectRanges ?? []) {
    const allowedPt = pickAllowedTimeInRange(r, durationMs, constraints, undefined, false);
    if (allowedPt === null) {
      pushBlocked(r, out.blockedPatchedRanges);
      continue;
    }
    if (!validFrames.some(t => isTimeInInterval(t, r, durationMs, false))) {
      out.missingPatchedRanges.push({ startMs: r.startMs, endMs: r.endMs });
      out.remainingGapSummary.push(`上次返修区（${formatSpanMs(r.startMs, r.endMs)}）`);
      if (!planned().some(t => isTimeInInterval(t, r, durationMs, false))) pushRec(allowedPt);
    }
  }

  // 3) 客观疑点中点（供初检与 fix_defects 定位缺陷；不含纯复查占位项与跨源相似度复核提醒）
  const realDefects = (objectiveDefects ?? [])
    .filter(
      d => d.code !== "subject_identity_review"
        && d.code !== "lip_sync_visual_review"
        && !isCrossSourceVisualSimilarityAdvisory(d),
    )
    .sort((a, b) => (a.severity === b.severity ? a.startMs - b.startMs : a.severity === "blocking" ? -1 : 1));
  for (const d of realDefects) {
    if (planned().some(t => isTimeInInterval(t, d, durationMs, false))) continue;
    const picked = pickAllowedTimeInRange(d, durationMs, constraints, undefined, false);
    if (picked !== null) {
      pushRec(picked);
      if (!fillRemainingSlots) out.remainingGapSummary.push(`缺陷疑点 ${d.code}（${formatSpanMs(d.startMs, d.endMs)}）`);
    }
  }

  // 4) 跨镜身份代表点（含稀疏尾镜，兼容旧记录）
  for (const target of identityTargets ?? []) {
    const isLast = Boolean(target.isLast);
    if (target.blockedByFrameWindow) {
      pushBlocked(target, out.blockedIdentityRanges);
      continue;
    }
    if (!validFrames.some(t => isTimeInInterval(t, target, durationMs, isLast))) {
      if (target.shotIndex !== undefined) out.missingIdentityShots.push(target.shotIndex);
      out.missingIdentityRanges.push({ startMs: target.startMs, endMs: target.endMs });
      const label = target.shotIndex !== undefined
        ? `第 ${target.shotIndex} 镜 ${formatSpanMs(target.startMs, target.endMs)}`
        : `时段 ${formatSpanMs(target.startMs, target.endMs)}`;
      out.remainingGapSummary.push(`身份跨镜代表点（${label}）`);
      if (!planned().some(t => isTimeInInterval(t, target, durationMs, isLast))) pushRec(target.representativeTimeMs);
    }
  }

  // 4.5) 跨源切点视觉相似度复核提醒：在保留硬缺陷与跨镜身份首/中/尾配额前提下，将 cutMs 纳入 suggestedInspectTimesMs
  const crossSourceSimilarityDefects = (objectiveDefects ?? [])
    .filter(d => isCrossSourceVisualSimilarityAdvisory(d))
    .sort((a, b) => a.startMs - b.startMs);
  for (const d of crossSourceSimilarityDefects) {
    const cutMs = Math.round((d.startMs + d.endMs) / 2);
    const candidateMs = isFrameTimeAllowedByConstraints(cutMs, durationMs, constraints)
      ? cutMs
      : pickAllowedTimeInRange(d, durationMs, constraints, undefined, false);
    if (candidateMs !== null && !planned().includes(candidateMs)) {
      pushRec(candidateMs);
    }
  }

  // 5) 初检剩余配额覆盖允许范围内的全片镜头分布；受限窗口无主目标时仅在已限窗建议帧内采样
  if (fillRemainingSlots && selected.length < cap) {
    const segs = timelineSegments ?? [];
    if (segs.length > 0) {
      const lastSeg = segs[segs.length - 1];
      const pool = hasRanges
        ? segs.filter(s => pickAllowedTimeInRange({ startMs: s.timelineStartMs, endMs: s.timelineEndMs }, durationMs, constraints, undefined, s === lastSeg) !== null)
        : segs;
      const list = pool.length > 0 ? pool : segs;
      const idxs = pickRepresentativeIndices(list.length);
      for (let k = 1; idxs.length < Math.min(list.length, cap) && k <= list.length; k++) {
        const nextIdx = Math.round((k * (list.length - 1)) / Math.min(list.length, cap));
        if (!idxs.includes(nextIdx)) idxs.push(nextIdx);
      }
      for (const idx of idxs) {
        const s = list[idx]!;
        const picked = pickAllowedTimeInRange({ startMs: s.timelineStartMs, endMs: s.timelineEndMs }, durationMs, constraints, (s.timelineStartMs + s.timelineEndMs) / 2, s === lastSeg);
        if (picked !== null) pushRec(picked);
      }
    } else if (hasRanges) {
      for (const r of constraints.allowedFrameRangesMs) {
        const lo = Math.max(0, Math.ceil(r.startMs));
        const hi = Math.min(maxMs, Math.floor(r.endMs));
        if (hi < lo) continue;
        pushRec(lo + Math.min(200, (hi - lo) * 0.15));
        pushRec((lo + hi) / 2);
        pushRec(hi - Math.min(200, (hi - lo) * 0.15));
      }
    } else {
      pushRec(Math.min(500, maxMs * 0.1));
      if (durationMs > 1500) pushRec(maxMs * 0.5);
      if (durationMs > 2500) pushRec(Math.max(0, maxMs - Math.min(500, maxMs * 0.1)));
    }
  } else if (!fillRemainingSlots && validFrames.length === 0 && selected.length === 0 && fallbackSuggestedTimesMs?.length) {
    for (const t of fallbackSuggestedTimesMs) pushRec(t);
  }

  selected.sort((a, b) => a - b);
  return out;
}

/** 为 Pi 规划覆盖真实视觉核验缺口的最小抽帧建议（同源复用 analyzeDeliveryQcVisualCoverage，不盲加总上限）。 */
export function planDeliveryQcInspectTimes(params: {
  report: DeliveryQcReport;
  constraints: DeliveryQcConstraints;
  priorPatchedDefectRanges?: readonly TimeRangeMs[];
  alreadyInspectedTimesMs?: readonly number[];
  maxFrames?: number;
}): DeliveryQcInspectPlan {
  const { report, constraints, priorPatchedDefectRanges, alreadyInspectedTimesMs, maxFrames } = params;
  if (
    constraints.factsCorrupt
    || constraints.outboundRestricted
    || !constraints.visualFramesAllowed
    || constraints.ambiguousVisualTime
    || constraints.forbidsLocalCheck
  ) {
    return { recommendedTimesMs: [], uncoveredAfterBudget: false, blockedByWindowRanges: [], remainingGapSummary: [] };
  }
  const analysis = analyzeDeliveryQcVisualCoverage({
    durationMs: report.durationMs,
    constraints,
    lipSyncAudit: report.lipSyncAudit,
    priorPatchedDefectRanges,
    identityTargets: requiresIdentityReviewGate(report, constraints)
      ? resolveEffectiveIdentityTargets(report, constraints)
      : undefined,
    objectiveDefects: report.actionableDefects,
    fallbackSuggestedTimesMs: report.suggestedInspectTimesMs,
    alreadyInspectedTimesMs,
    maxFrames,
  });
  return {
    recommendedTimesMs: analysis.recommendedTimesMs,
    uncoveredAfterBudget: analysis.uncoveredAfterBudget,
    blockedByWindowRanges: analysis.blockedByWindowRanges,
    remainingGapSummary: analysis.remainingGapSummary,
  };
}

/**
 * 严格联合核验交付前 QC 回合是否具备标注 verified_with_frames 的真实帧与缺陷清零证据：
 * - 不同版帧、越界帧、允许看帧时窗外的越权帧一律不计入回执；
 * - 口型发声/停顿对、上次返修区、跨镜身份代表点（含稀疏尾镜、兼容旧记录）同源联合核验，严禁口型通过提前 return 绕过其他维度。
 */
export function evaluateDeliveryQcFrameVerification(params: {
  report: DeliveryQcReport | null | undefined;
  currentRunId: string;
  visualInspectedRunIds: readonly string[] | undefined;
  inspectedFrameTimesMs: readonly number[] | undefined;
  constraints: DeliveryQcConstraints;
  priorPatchedDefectRanges?: readonly TimeRangeMs[];
}): DeliveryQcFrameVerificationResult {
  const { report, currentRunId, visualInspectedRunIds, inspectedFrameTimesMs, constraints, priorPatchedDefectRanges } = params;
  const inspected = (inspectedFrameTimesMs ?? []).filter(t => typeof t === "number" && Number.isFinite(t));
  if (!currentRunId || !(visualInspectedRunIds ?? []).includes(currentRunId) || inspected.length === 0) {
    return { verified: false, reason: "missing_frame_receipt", detail: "当前修订版本缺少真实抽帧回执。" };
  }
  if (
    constraints.factsCorrupt
    || constraints.outboundRestricted
    || !constraints.visualFramesAllowed
    || constraints.ambiguousVisualTime
    || constraints.forbidsLocalCheck
  ) {
    return {
      verified: false,
      reason: "outbound_or_visual_not_allowed",
      detail: "当前约束禁止外发或未授权看帧，不得标为 verified_with_frames。",
    };
  }
  if (!report || report.runId !== currentRunId) {
    return { verified: false, reason: "missing_qc_report", detail: "缺少当前修订版本的真实解码 QC 报告。" };
  }
  if (report.blockedDefects.length > 0) {
    return {
      verified: false,
      reason: "unresolved_blocked_defects",
      detail: `仍有 ${report.blockedDefects.length} 项受用户锁点/已认可约束未解决的问题。`,
    };
  }
  const unresolvedObjective = report.actionableDefects.filter(
    d => d.code !== "subject_identity_review"
      && d.code !== "lip_sync_visual_review"
      && !isCrossSourceVisualSimilarityAdvisory(d),
  );
  if (unresolvedObjective.length > 0) {
    return {
      verified: false,
      reason: "unresolved_defects",
      detail: `仍有 ${unresolvedObjective.length} 项未解决缺陷（${unresolvedObjective.slice(0, 3).map(d => d.code).join("、")}），不得标为已验证。`,
    };
  }
  const inBounds = inspected.filter(t => t >= 0 && t <= report.durationMs + 50);
  if (inBounds.length === 0) {
    return { verified: false, reason: "frame_out_of_video_bounds", detail: "抽取帧时码均超出当前成片时长范围。" };
  }
  const validFrames = inBounds.filter(t => isFrameTimeAllowedByConstraints(t, report.durationMs, constraints));
  if (validFrames.length === 0) {
    return {
      verified: false,
      reason: "frame_outside_allowed_window",
      detail: "抽取帧时码均落在用户允许看帧时码/区间之外，越权帧不计入有效核验回执。",
    };
  }

  const requiresLipSyncGate = Boolean(constraints.explicitLipSyncRequested) || Boolean(report.lipSyncAudit?.active);
  if (requiresLipSyncGate) {
    const audit = report.lipSyncAudit;
    if (!audit || !audit.active) {
      return {
        verified: false,
        reason: "lip_sync_audit_missing",
        detail: "源委托明确要求真口型，但当前报告缺少实际口型回执与嘴部核验记录。",
      };
    }
    if (!audit.canVerifyWithFrames || audit.targets.length === 0) {
      return {
        verified: false,
        reason: "lip_sync_not_verifiable",
        detail: audit.disclosureNote || "口型存在回退、未启用、缺覆盖或嘴部解码异常，不得标为已验证。",
      };
    }
    const missingRoiTarget = audit.targets.find(t => !t.mouthRoi || t.mouthRoiMissing);
    if (missingRoiTarget) {
      return {
        verified: false,
        reason: "lip_sync_not_verifiable",
        detail: `口型段 #${missingRoiTarget.segmentIndex} 缺少合法嘴部像素区域 mouthRoi，不得冒充已核嘴部。`,
        missingSegments: [missingRoiTarget.segmentIndex],
        missingRanges: [{ startMs: missingRoiTarget.startMs, endMs: missingRoiTarget.endMs }],
      };
    }
  }

  const analysis = analyzeDeliveryQcVisualCoverage({
    durationMs: report.durationMs,
    constraints,
    lipSyncAudit: requiresLipSyncGate ? report.lipSyncAudit : undefined,
    priorPatchedDefectRanges,
    identityTargets: requiresIdentityReviewGate(report, constraints)
      ? resolveEffectiveIdentityTargets(report, constraints)
      : undefined,
    alreadyInspectedTimesMs: validFrames,
  });

  const allMissingRanges = [
    ...analysis.missingLipRanges,
    ...analysis.missingPatchedRanges,
    ...analysis.missingIdentityRanges,
  ];
  const allBlockedRanges = [
    ...analysis.blockedLipRanges,
    ...analysis.blockedPatchedRanges,
    ...analysis.blockedIdentityRanges,
  ];
  if (allMissingRanges.length > 0 || allBlockedRanges.length > 0) {
    const detailParts: string[] = [];
    if (analysis.missingLipSegments.length > 0) {
      detailParts.push(`口型代表段缺少完整发声及相邻停顿真帧证据（分段：${analysis.missingLipSegments.join("、")}）`);
    }
    if (analysis.blockedPatchedRanges.length > 0) {
      detailParts.push(`上次返修时段超出允许看帧时窗未作视觉核验（${analysis.blockedPatchedRanges.map(r => formatSpanMs(r.startMs, r.endMs)).join("、")}）`);
    }
    if (analysis.missingPatchedRanges.length > 0) {
      detailParts.push(`局改复查未覆盖此前返修时段（${analysis.missingPatchedRanges.map(r => formatSpanMs(r.startMs, r.endMs)).join("、")}）`);
    }
    if (analysis.blockedIdentityRanges.length > 0) {
      detailParts.push(`跨镜身份代表时段受允许看帧时窗或可抽帧上限约束未作视觉核验（${analysis.blockedIdentityRanges.map(r => formatSpanMs(r.startMs, r.endMs)).join("、")}）`);
    }
    if (analysis.missingIdentityRanges.length > 0) {
      const label = analysis.missingIdentityShots.length > 0
        ? `第 ${analysis.missingIdentityShots.join("、")} 镜`
        : analysis.missingIdentityRanges.map(r => formatSpanMs(r.startMs, r.endMs)).join("、");
      detailParts.push(`跨镜身份/服装复查缺少代表真帧覆盖（${label}）`);
    }
    const reason: DeliveryQcFrameVerificationResult["reason"] =
      analysis.missingLipSegments.length > 0
        ? "lip_sync_frame_coverage_incomplete"
        : analysis.blockedPatchedRanges.length > 0
          ? "patched_defect_blocked_by_frame_window"
          : analysis.missingPatchedRanges.length > 0
            ? "patched_defect_frame_coverage_incomplete"
            : analysis.blockedIdentityRanges.length > 0
              ? "identity_blocked_by_frame_window"
              : "identity_frame_coverage_incomplete";

    return {
      verified: false,
      reason,
      detail: `${detailParts.join("；")}。`,
      validInspectedTimesMs: analysis.validFrames,
      ...(analysis.missingLipSegments.length > 0 ? { missingSegments: analysis.missingLipSegments } : {}),
      ...(allMissingRanges.length > 0 ? { missingRanges: allMissingRanges } : {}),
      ...(analysis.missingIdentityShots.length > 0 ? { missingIdentityShots: analysis.missingIdentityShots } : {}),
      ...(allBlockedRanges.length > 0 ? { blockedRanges: allBlockedRanges } : {}),
      ...(analysis.recommendedTimesMs.length > 0 ? { suggestedMissingTimesMs: analysis.recommendedTimesMs } : {}),
    };
  }

  return { verified: true, validInspectedTimesMs: analysis.validFrames };
}
