import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { MediaContent, MediaOutboundPolicy, SpeechBoundary, SubtitleTrack } from "../../../shared/agent/generated/contracts.js";
import type { RequestContext } from "../../../shared/agent/ports.js";
import { getMessageRow, getRequestRow } from "../conversation-store.js";
import { getWorkRow, parseCreationState, requireWork } from "../creative-work.js";
import { stmt, type AgentDatabase } from "../db.js";
import { AgentError, AgentToolError } from "../errors.js";
import {
  createAbortError,
  createExecutionSignal,
  LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
  LOCAL_AV_MEDIA_FORMATS,
  runInMediaLane,
} from "../local-media-scheduler.js";
import {
  checkMediaOutboundAccess,
  resolveRequestMediaOutboundPolicy,
} from "../media-outbound-gateway.js";
import {
  InvalidAudioOutput,
  InvalidVideoFile,
  parseBlackIntervals,
  parseSilenceIntervals,
  probeAudioOutputFile,
  probeVideoFile,
  type SignalInterval,
  type VideoFileFacts,
} from "../media-probe.js";
import { isUnverifiedRecoveryQcReceipt, parseFinishingQcReceipt } from "../finishing-qc.js";
import { resolveRunFinalOutput, runRow } from "../production-store.js";
import type { EffectVerification } from "../qc/effect-verification.js";
import type { ProductionBlobs } from "../production-blobs.js";
import { ASR_CACHE_VERSION, scopedRevision, transcribeSource } from "../subtitle-service.js";
import type { SpeechTiming } from "../subtitle-track.js";
import {
  grayFrameMad,
  grayMeanLuma,
  SCAN_HEIGHT,
  SCAN_WIDTH,
  scanShotBoundaries,
  subsampleFramesByStep,
  type CutBoundaryConfidence,
  type CutBoundaryDetail,
  type RefinedPatchWindow,
  type ReusableBoundaryScan,
  type ShotBoundaryAnalysis,
} from "./cut-boundaries.js";
import {
  DEFAULT_VISUAL_REPEAT_THRESHOLDS,
  extractVisualBandFingerprint,
  matchVisualFingerprintSequences,
  serializeVisualBandFingerprint,
  type SerializedVisualBandFingerprint,
  type VisualBandFingerprint,
} from "./visual-fingerprint.js";
import { readRunContinuityDetail } from "./run-continuity.js";
import type { TimeRangeMs } from "./shot-evidence-scope.js";
import {
  resolveTurnEffectiveInstructionFacts,
  type ResolveTurnEffectiveInstructionFactsOptions,
  type TurnEffectiveInstructionFactsResult,
} from "./turn-work-scope.js";
import {
  inspectMessageWorkBindings,
  inspectStoredWorkBindingJson,
  inspectTargetObjectWorkBinding,
  mergeWorkBindingChecks,
} from "./work-binding.js";

export type { CutBoundaryConfidence, CutBoundaryDetail, RefinedPatchWindow, ShotBoundaryAnalysis };

export interface TurnMediaOutboundGate {
  ok: boolean;
  policy: MediaOutboundPolicy;
  localOnly: boolean;
  scopeCorrupt: boolean;
  factsCorrupt: boolean;
  stopOrCancel: boolean;
  /** 仅在范围/事实损坏或续剪源无效时为 true（fail-closed 直接阻断）。 */
  corruptBlocked: boolean;
  /** 视觉（关键帧/参考图/图片/备选锚点）受 local_only 策略或坏行/续剪停手阻断。 */
  visualOutboundRestricted: boolean;
  /** 转写/字幕/对白（ASR 与既有词界）受 local_only 策略或坏行/续剪停手阻断。 */
  transcriptOutboundRestricted: boolean;
  turnFacts: TurnEffectiveInstructionFactsResult;
}

/** 仅当 requests 行存在时返回其 requestId 供网关核对请求级策略与会话归属；合成单测无请求行时回退会话级策略。 */
function resolveGatewayRequestId(
  db: AgentDatabase,
  ownerId: string,
  requestId: string | null | undefined,
): string | undefined {
  if (!requestId) return undefined;
  const row = stmt(db, "SELECT 1 FROM requests WHERE id = ? AND owner_id = ? LIMIT 1").get(requestId, ownerId);
  return row ? requestId : undefined;
}

/**
 * 供 read_artifact / review_media / inspect_shot_candidates（含普通回合、续剪与 Delivery QC）共用的统一媒体外发门禁：
 * 确定性接入 media-outbound-gateway（resolveRequestMediaOutboundPolicy）并结合作品范围/请求停止态检查，彻底废除自然语言句法猜测正则。
 */
export function resolveTurnMediaOutboundGate(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  options: ResolveTurnEffectiveInstructionFactsOptions,
  _fallbackText?: string,
): TurnMediaOutboundGate {
  const turnFacts = resolveTurnEffectiveInstructionFacts(db, scope, options);
  const isContinuation = Boolean(options.activeContinuation);
  const candidateRequestId = options.activeContinuation
    ? resolveGatewayRequestId(db, scope.ownerId, options.activeContinuation.source_request_id)
    : (options.allowMissingInitialRow
      ? resolveGatewayRequestId(db, scope.ownerId, options.requestId)
      : (options.requestId ?? undefined));
  const policy = resolveRequestMediaOutboundPolicy(db, {
    ownerId: scope.ownerId,
    conversationId: scope.conversationId,
    ...(candidateRequestId ? { requestId: candidateRequestId } : {}),
  });
  const localOnly = policy === "local_only";
  const activeReqRow = candidateRequestId ? getRequestRow(db, scope.ownerId, candidateRequestId) : undefined;
  const requestStopped = Boolean(activeReqRow && activeReqRow.stop_requested !== 0);
  const scopeCorrupt = turnFacts.scopeCorrupt;
  const factsCorrupt = turnFacts.facts.factsCorrupt;
  const stopOrCancel =
    requestStopped
    || turnFacts.facts.explicitStopOrCancel
    || turnFacts.facts.newerTightenReason === "stop_or_cancel";
  const continuationInvalid = isContinuation && !turnFacts.ok;
  const continuationStopped = isContinuation && stopOrCancel;
  const corruptBlocked = scopeCorrupt || factsCorrupt || continuationInvalid;
  return {
    ok: turnFacts.ok,
    policy,
    localOnly,
    scopeCorrupt,
    factsCorrupt,
    stopOrCancel,
    corruptBlocked,
    visualOutboundRestricted: corruptBlocked || continuationStopped || localOnly,
    transcriptOutboundRestricted: corruptBlocked || continuationStopped || localOnly,
    turnFacts,
  };
}

const runExec = promisify(execFile);
export const ALLOWED_VIDEO_MIMES = new Set(["video/mp4", "video/webm", "video/quicktime"]);
export const ALLOWED_AUDIO_MIMES = new Set(["audio/mpeg", "audio/wav", "audio/mp4"]);
const SIGNAL_BOUNDARY_PAD_MS = 1000;
const AUDIO_BUCKET_MS = 250;
const AUDIO_BUCKET_SAMPLES = 2000; // 8 kHz × 250 ms
const AUDIO_BUCKET_BYTES = AUDIO_BUCKET_SAMPLES * 2;
const REVIEW_FFMPEG_TIMEOUT_MS = 120_000;

export interface ReviewMediaInput {
  artifactId: string;
  revisionId: string;
  workId?: string;
  rangeMs?: TimeRangeMs;
  /** 受控按需识音，默认 false；仅在本轮明确授权核对口播/字幕/对白/漏读/数字时才执行并输出比对结果。 */
  includeAsr?: boolean;
  /** 可选对照文稿；缺省时优先取同作品已认可脚本/配音原文。 */
  referenceText?: string;
}

export type ReviewIssueKind =
  | "black_frame"
  | "silence_gap"
  | "frozen_frame"
  | "repeated_visual"
  | "av_duration_drift"
  | "audio_on_frozen_visual"
  | "silent_active_motion"
  | "speech_omission"
  | "speech_repetition"
  | "speech_number_mismatch"
  | "speech_number_review"
  | "speech_low_confidence";

export interface ReviewDiagnosticIssue {
  kind: ReviewIssueKind;
  severity: "warning" | "info";
  startMs: number;
  endMs: number;
  message: string;
  relatedRangeMs?: TimeRangeMs;
}

export interface ReviewCandidateAnchor {
  kind: "editable_shot" | "clean_visual_window" | "existing_candidate";
  startMs?: number;
  endMs?: number;
  shotIndex?: number;
  segmentId?: string;
  runId?: string;
  artifactId?: string;
  revisionId?: string;
  mediaKind?: string;
  title?: string;
  durationMs?: number | null;
  note: string;
}

export interface ReviewSpeechSegment {
  startMs: number;
  endMs: number;
  text: string;
  wordCount: number;
}

export interface ReviewWordAnchor {
  text: string;
  startMs: number;
  endMs: number;
}

interface AudioEnvelope {
  startMs: number;
  bucketMs: number;
  mixRms: number[];
}

export interface ReviewMediaResult {
  artifactId: string;
  revisionId: string;
  revisionNumber: number;
  mediaKind: "video" | "audio";
  scopeRangeMs: TimeRangeMs;
  metadata: {
    durationMs: number;
    videoDurationMs: number | null;
    audioDurationMs: number | null;
    width: number | null;
    height: number | null;
    frameRate: number | null;
    hasAudio: boolean;
    videoCodec: string | null;
    audioCodec: string | null;
  };
  signals: {
    audioEnvelope?: AudioEnvelope;
    effectVerification?: EffectVerification;
    blackIntervals: SignalInterval[];
    silenceIntervals: SignalInterval[];
    freezeIntervals: SignalInterval[];
    repeatedVisualPairs: Array<{ first: TimeRangeMs; second: TimeRangeMs; similarityDiff: number }>;
    shotBoundariesMs: number[];
    shotBoundaryAnalysis?: ShotBoundaryAnalysis;
  };
  speech: {
    status: "skipped" | "not_authorized" | "no_audio" | "reused_boundaries" | "transcribed" | "busy" | "unavailable" | "failed";
    sourceKind: "none" | "tts_boundaries" | "subtitle_track" | "asr";
    note: string;
    wordCount: number;
    referenceCompared: boolean;
    comparisonMode: "none" | "full_script" | "partial_clip" | "partial_range";
    /** 仅在本轮明确授权查看对白/审稿时返回：按本轮范围裁剪并设上限的分句短摘要与起止时码。 */
    segments?: ReviewSpeechSegment[];
    segmentsTruncated?: boolean;
    /** 仅在本轮明确授权查看对白/审稿时返回：有上限的词界锚点（可供 TTS 词界与原片识音辅助计算 timeAnchors）。 */
    wordAnchors?: ReviewWordAnchor[];
    wordAnchorsTruncated?: boolean;
  };
  issues: ReviewDiagnosticIssue[];
  /** 由本机异常信号汇总出的疑点区间，供后续 read_artifact / 选镜疑点加密抽帧直接复用。 */
  suspectRangesMs?: TimeRangeMs[];
  editableDraft: {
    available: boolean;
    runId: string | null;
    reason?: string;
    baseRevisionId?: string;
    overlappingShots?: Array<{ shotIndex: number; segmentId: string; timelineStartMs: number; timelineEndMs: number; label: string }>;
  };
  candidateAnchors: ReviewCandidateAnchor[];
  summary: string;
  verificationBoundary: {
    framesSentToModel: false;
    audioAuditedByModel: false;
    lipSyncCertified: false;
    transcriptExposed: boolean;
    note: string;
  };
}

interface RawSignalScan {
  blackIntervals: SignalInterval[];
  silenceIntervals: SignalInterval[];
  freezeIntervals: SignalInterval[];
}

function clipIntervals(intervals: readonly SignalInterval[], scope: TimeRangeMs): SignalInterval[] {
  const out: SignalInterval[] = [];
  for (const item of intervals) {
    const startMs = Math.max(scope.startMs, item.startMs);
    const endMs = Math.min(scope.endMs, item.endMs);
    if (endMs > startMs) out.push({ startMs, endMs, durationMs: endMs - startMs });
  }
  return out;
}

function parseFreezeIntervals(stderr: string, durationMs: number): SignalInterval[] {
  const out: SignalInterval[] = [];
  let pendingStartMs: number | null = null;
  for (const line of stderr.split(/\r?\n/)) {
    const startMatch = /freeze_start:\s*(-?[\d.]+)/.exec(line);
    if (startMatch) {
      pendingStartMs = Math.max(0, Math.round(Number(startMatch[1]) * 1000));
      continue;
    }
    const endMatch = /freeze_end:\s*([\d.]+)/.exec(line);
    if (endMatch) {
      const endMs = Math.min(durationMs, Math.round(Number(endMatch[1]) * 1000));
      const startMs = pendingStartMs ?? endMs;
      pendingStartMs = null;
      if (endMs > startMs) out.push({ startMs, endMs, durationMs: endMs - startMs });
    }
  }
  if (pendingStartMs !== null && durationMs > pendingStartMs) {
    out.push({ startMs: pendingStartMs, endMs: durationMs, durationMs: durationMs - pendingStartMs });
  }
  return out;
}

/** 单遍 FFmpeg 信号检测：按作用域裁剪时域并降采样视频，同步采集黑帧、画面冻结与静音区间，避免小区间扫描整片。 */
async function scanBlackFreezeSilence(
  file: string,
  durationMs: number,
  options: { isVideo: boolean; hasAudio: boolean; scope: TimeRangeMs; isScoped: boolean; signal?: AbortSignal },
): Promise<RawSignalScan> {
  const scanStartMs = options.isScoped ? Math.max(0, options.scope.startMs - SIGNAL_BOUNDARY_PAD_MS) : 0;
  const scanEndMs = options.isScoped ? Math.min(durationMs, options.scope.endMs + SIGNAL_BOUNDARY_PAD_MS) : durationMs;
  const useScopedSeek = options.isScoped && (scanStartMs > 0 || scanEndMs < durationMs);
  const args = [
    "-nostdin",
    "-hide_banner",
    "-loglevel", "info",
    "-xerror",
    ...LOCAL_AV_MEDIA_FORMATS,
    ...LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
    ...(useScopedSeek ? ["-ss", (scanStartMs / 1000).toFixed(3)] : []),
    "-i", file,
    ...(useScopedSeek ? ["-copyts", "-start_at_zero", "-to", (scanEndMs / 1000).toFixed(3)] : []),
    ...(options.isVideo
      ? ["-map", "0:v:0", "-vf", "scale=min(iw\\,320):-2:flags=area,blackdetect=d=0.35:pic_th=0.98:pix_th=0.05,freezedetect=n=0.003:d=0.6"]
      : ["-vn"]),
    ...(options.hasAudio
      ? ["-map", "0:a:0", "-af", "silencedetect=noise=-45dB:d=0.6"]
      : ["-an"]),
    "-f", "null",
    "-",
  ];
  const { stderr } = await runInMediaLane(
    "ffmpeg",
    () => runExec("ffmpeg", args, {
      timeout: REVIEW_FFMPEG_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      ...(options.signal ? { signal: options.signal } : {}),
    }),
    options.signal,
  );
  const upperMs = useScopedSeek ? scanEndMs : durationMs;
  return {
    blackIntervals: options.isVideo ? parseBlackIntervals(stderr, upperMs) : [],
    freezeIntervals: options.isVideo ? parseFreezeIntervals(stderr, upperMs) : [],
    silenceIntervals: options.hasAudio ? parseSilenceIntervals(stderr, upperMs) : [],
  };
}

async function scanAudioRmsBuckets(
  file: string,
  scope: TimeRangeMs,
  signal?: AbortSignal,
): Promise<number[]> {
  const spanSec = (scope.endMs - scope.startMs) / 1000;
  return runInMediaLane("ffmpeg", async () => {
    const execScope = createExecutionSignal(signal, REVIEW_FFMPEG_TIMEOUT_MS);
    const child = spawn("ffmpeg", [
      "-nostdin",
      "-v", "error",
      ...LOCAL_AV_MEDIA_FORMATS,
      ...LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS,
      "-ss", (scope.startMs / 1000).toFixed(3),
      "-i", file,
      "-t", spanSec.toFixed(3),
      "-vn",
      "-map", "0:a:0?",
      "-ac", "1",
      "-ar", "8000",
      "-f", "s16le",
      "pipe:1",
    ], { signal: execScope.signal, stdio: ["ignore", "pipe", "ignore"] });
    const closed = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    const rmsList: number[] = [];
    let pending = Buffer.alloc(0);
    const pushBucket = (buf: Buffer, offset: number, sampleCount: number) => {
      if (sampleCount <= 0) return;
      let sq = 0;
      for (let i = 0; i < sampleCount; i++) {
        const s = buf.readInt16LE(offset + i * 2) / 32768;
        sq += s * s;
      }
      rmsList.push(Math.sqrt(sq / sampleCount));
    };
    const readAudio = async () => {
      for await (const chunk of child.stdout) {
        pending = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
        let offset = 0;
        while (offset + AUDIO_BUCKET_BYTES <= pending.length) {
          pushBucket(pending, offset, AUDIO_BUCKET_SAMPLES);
          offset += AUDIO_BUCKET_BYTES;
        }
        if (offset > 0) pending = pending.subarray(offset);
      }
      if (pending.length >= 2) pushBucket(pending, 0, Math.floor(pending.length / 2));
    };
    try {
      const [code] = await Promise.all([closed, readAudio()]);
      if (signal?.aborted) throw createAbortError(signal);
      if (execScope.timedOut()) throw execScope.signal.reason;
      return code === 0 ? rmsList : [];
    } catch (error) {
      if (signal?.aborted) throw createAbortError(signal);
      throw error;
    } finally {
      execScope.cleanup();
      if (child.exitCode === null && !child.killed) child.kill();
    }
  }, signal);
}

interface VisualMotionScan {
  audioEnvelope?: AudioEnvelope;
  shotSegments: Array<{
    startMs: number;
    endMs: number;
    meanMotion: number;
    midLuma: number;
    signature: Buffer;
    fingerprints: VisualBandFingerprint[];
  }>;
  repeatedPairs: Array<{ first: TimeRangeMs; second: TimeRangeMs; similarityDiff: number }>;
  audioOnFrozen: SignalInterval[];
  silentActiveMotion: SignalInterval[];
  shotBoundaryAnalysis?: ShotBoundaryAnalysis;
  /** 仅在调用方显式请求且为非限定完整 exact 扫描时临时返回，绝不写入全局缓存。 */
  reusableBoundaryScan?: ReusableBoundaryScan;
}

/** 统一本地视觉扫描：复用单次解码帧流同时完成精确硬切定位、重复镜头检测与声画动作脱节风险排查。 */
async function scanVisualAndAvRisks(
  file: string,
  scope: TimeRangeMs,
  durationMs: number,
  hasAudio: boolean,
  freezeIntervals: readonly SignalInterval[],
  silenceIntervals: readonly SignalInterval[],
  options: { isScoped: boolean; frameRate: number | null; includeReusableBoundaryScan?: boolean; blobDigest?: string; signal?: AbortSignal },
): Promise<VisualMotionScan> {
  // 顺序执行镜头扫描与音频能量分桶，避免单次 review_media 内层 Promise.all 同时抢占双槽位；
  // 跨调用并发仍由进程级 ffmpeg 通道统一调度。
  const boundaryScan = await scanShotBoundaries(file, scope, durationMs, {
    isScoped: options.isScoped,
    frameRate: options.frameRate,
    padOutsideScope: options.isScoped,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const reusableBoundaryScan: ReusableBoundaryScan | undefined = (
    options.includeReusableBoundaryScan
    && !options.isScoped
    && boundaryScan.scanMeta
    && boundaryScan.scanMeta.completeUnclipped
    && boundaryScan.scanMeta.plan.kind === "exact"
    && !boundaryScan.scanMeta.isScoped
    && !boundaryScan.scanMeta.padOutsideScope
  )
    ? {
        file: boundaryScan.scanMeta.file,
        ...(options.blobDigest !== undefined ? { blobDigest: options.blobDigest } : {}),
        durationMs: boundaryScan.scanMeta.durationMs,
        scope: boundaryScan.scanMeta.scope,
        isScoped: boundaryScan.scanMeta.isScoped,
        padOutsideScope: boundaryScan.scanMeta.padOutsideScope,
        plan: boundaryScan.scanMeta.plan,
        completeUnclipped: boundaryScan.scanMeta.completeUnclipped,
        result: {
          frames: boundaryScan.frames,
          analysis: boundaryScan.analysis,
        },
      }
    : undefined;
  const rmsBuckets = hasAudio
    ? await scanAudioRmsBuckets(file, scope, options.signal)
    : [];

  // 复用同一遍解码，保留所查区间末尾最多 8 秒混音电平，不推断音源或听感。
  const first = Math.max(0, rmsBuckets.length - 32);
  const audioEnvelope = rmsBuckets.length ? {
    startMs: scope.startMs + first * AUDIO_BUCKET_MS,
    bucketMs: AUDIO_BUCKET_MS,
    mixRms: rmsBuckets.slice(first).map(v => Number(v.toPrecision(4))),
  } : undefined;
  const allFrames = boundaryScan.frames;
  const inScopeAll = allFrames.filter(f => f.timeMs >= scope.startMs && f.timeMs <= scope.endMs);
  const sampled = boundaryScan.analysis.precision === "exact_frame"
    ? subsampleFramesByStep(allFrames, scope, 240)
    : inScopeAll;
  const frames = sampled.length >= 2 ? sampled : inScopeAll;

  if (frames.length === 0) {
    return {
      shotSegments: [],
      repeatedPairs: [],
      audioOnFrozen: [],
      silentActiveMotion: [],
      shotBoundaryAnalysis: boundaryScan.analysis,
      ...(audioEnvelope ? { audioEnvelope } : {}),
    };
  }

  const diffs: number[] = [0];
  for (let i = 1; i < frames.length; i++) {
    diffs.push(grayFrameMad(frames[i - 1]!.luma, frames[i]!.luma));
  }

  // 1) 按区间内可靠硬切点切分镜头段（保留精确真实 PTS；无精确切点时仅作单段，不以低频错帧臆造切点）。
  const insideCutTimes = boundaryScan.analysis.cuts
    .filter(c => c.relation === "inside" && c.atMs > scope.startMs && c.atMs < scope.endMs)
    .map(c => c.atMs);
  const segBounds: number[] = [scope.startMs, ...insideCutTimes, scope.endMs];
  const shotSegments = segBounds.slice(0, -1).map((startMs, s) => {
    const endMs = segBounds[s + 1]!;
    const segPool = inScopeAll.filter(f => f.timeMs >= startMs && (s + 1 === segBounds.length - 1 ? f.timeMs <= endMs : f.timeMs < endMs));
    const sigSource = segPool.length ? segPool : frames.filter(f => f.timeMs >= startMs && f.timeMs <= endMs);
    const midFrame = sigSource.length ? sigSource[Math.floor(sigSource.length / 2)]! : frames[0]!;
    const segSampleIndices: number[] = [];
    for (let i = 0; i < frames.length; i++) {
      const t = frames[i]!.timeMs;
      if (t >= startMs && (s + 1 === segBounds.length - 1 ? t <= endMs : t < endMs)) {
        segSampleIndices.push(i);
      }
    }
    const segDiffs = segSampleIndices.slice(1).map(idx => diffs[idx]!);
    const meanMotion = segDiffs.length ? segDiffs.reduce((a, b) => a + b, 0) / segDiffs.length : 0;
    const sig = midFrame.luma;
    const segDur = Math.max(0, endMs - startMs);
    const fingerprints: VisualBandFingerprint[] = [];
    if (sigSource.length > 0) {
      const targetTimes = segDur >= 600
        ? [
            Math.min(endMs - 1, startMs + 160),
            startMs + Math.round(segDur * 0.2),
            startMs + Math.round(segDur * 0.5),
            startMs + Math.round(segDur * 0.8),
            Math.max(startMs, endMs - 160),
          ]
        : [startMs + Math.round(segDur * 0.5)];
      const picked = new Map<number, (typeof sigSource)[number]>();
      for (const target of targetTimes) {
        let best = sigSource[0]!;
        let bestDist = Math.abs(best.timeMs - target);
        for (const f of sigSource) {
          const d = Math.abs(f.timeMs - target);
          if (d < bestDist) {
            bestDist = d;
            best = f;
          }
        }
        picked.set(best.timeMs, best);
      }
      const ordered = [...picked.values()].sort((a, b) => a.timeMs - b.timeMs);
      for (const f of ordered) {
        fingerprints.push(extractVisualBandFingerprint(f.rgb, SCAN_WIDTH, SCAN_HEIGHT));
      }
    }
    return { startMs, endMs, meanMotion, midLuma: grayMeanLuma(sig), signature: sig, fingerprints };
  });

  // 2) 检测重复画面/重复镜头（中心安全带抗角标/抗字幕多相位视觉指纹 + 低纹理 MAD 兼容）：
  // - 非相邻镜头（j >= i + 2）：中间隔着其他画面，排除纯黑镜头；
  // - 相邻镜头（j === i + 1）：仅当两段本身均有明显动态（因末帧跳回首帧才触发切点）且中心带指纹高度一致，避免误报连续静态冻结。
  const repeatedPairs: Array<{ first: TimeRangeMs; second: TimeRangeMs; similarityDiff: number }> = [];
  for (let i = 0; i < shotSegments.length && repeatedPairs.length < 6; i++) {
    const a = shotSegments[i]!;
    if (a.endMs - a.startMs < 600 || a.midLuma < 14) continue;
    for (let j = i + 1; j < shotSegments.length && repeatedPairs.length < 6; j++) {
      const b = shotSegments[j]!;
      if (b.endMs - b.startMs < 600 || b.midLuma < 14) continue;
      if (j === i + 1 && (a.meanMotion < 1.5 || b.meanMotion < 1.5)) continue;
      const minMatches = Math.min(2, Math.max(1, Math.min(a.fingerprints.length, b.fingerprints.length)));
      const fpMatch = matchVisualFingerprintSequences(a.fingerprints, b.fingerprints, {
        ...DEFAULT_VISUAL_REPEAT_THRESHOLDS,
        minMatches,
      });
      const sim = grayFrameMad(a.signature, b.signature);
      const legacyMadHit = sim <= 4.5 && Math.abs(a.meanMotion - b.meanMotion) <= 2.5;
      if (fpMatch.matched || legacyMadHit) {
        const scoreDiff = fpMatch.matched
          ? Math.max(0, (1 - fpMatch.meanMatchedNcc) * 100)
          : sim;
        repeatedPairs.push({
          first: { startMs: a.startMs, endMs: a.endMs },
          second: { startMs: b.startMs, endMs: b.endMs },
          similarityDiff: Number(scoreDiff.toFixed(2)),
        });
      }
    }
  }

  // 3) 声画动作脱节风险：有明显持续声音但画面冻结/几乎静止，或长静音段内画面剧烈动作。
  const audioOnFrozen: SignalInterval[] = [];
  const silentActiveMotion: SignalInterval[] = [];
  if (hasAudio && rmsBuckets.length > 0) {
    const sortedRms = [...rmsBuckets].sort((a, b) => a - b);
    const p15 = sortedRms[Math.floor((sortedRms.length - 1) * 0.15)] ?? 0;
    const p90 = sortedRms[Math.floor((sortedRms.length - 1) * 0.9)] ?? 0;
    const activeThreshold = p90 > p15 * 1.8 ? Math.max(0.015, p15 * 1.5) : 0.015;
    const activeCount = rmsBuckets.filter(r => r >= activeThreshold).length;

    const bucketAudioActive = (ms: number): boolean => {
      const idx = Math.floor((ms - scope.startMs) / AUDIO_BUCKET_MS);
      return idx >= 0 && idx < rmsBuckets.length && rmsBuckets[idx]! >= activeThreshold;
    };
    const isFrozenAt = (ms: number, idx: number): boolean =>
      freezeIntervals.some(f => ms >= f.startMs && ms < f.endMs) || (idx > 0 && diffs[idx]! < 0.35);

    let runStart: number | null = null;
    for (let i = 0; i < frames.length; i++) {
      const ms = frames[i]!.timeMs;
      const hit = bucketAudioActive(ms) && isFrozenAt(ms, i);
      if (hit && runStart === null) runStart = ms;
      else if (!hit && runStart !== null) {
        if (ms - runStart >= 900) audioOnFrozen.push({ startMs: runStart, endMs: ms, durationMs: ms - runStart });
        runStart = null;
      }
    }
    if (runStart !== null && scope.endMs - runStart >= 900) {
      audioOnFrozen.push({ startMs: runStart, endMs: scope.endMs, durationMs: scope.endMs - runStart });
    }

    // 仅当音轨存在其他有效声音时，才标记长静音区间伴随明显画面动作的脱节风险（避免误伤纯无声素材）。
    if (activeCount > 0) {
      for (const sil of silenceIntervals) {
        if (sil.durationMs < 1000) continue;
        const innerDiffs = frames
          .map((f, idx) => (f.timeMs >= sil.startMs && f.timeMs <= sil.endMs && idx > 0 ? diffs[idx]! : -1))
          .filter(d => d >= 0);
        if (!innerDiffs.length) continue;
        const meanMotion = innerDiffs.reduce((a, b) => a + b, 0) / innerDiffs.length;
        if (meanMotion >= 3.0) {
          silentActiveMotion.push(sil);
        }
      }
    }
  }

  return {
    shotSegments,
    repeatedPairs,
    audioOnFrozen,
    silentActiveMotion,
    shotBoundaryAnalysis: boundaryScan.analysis,
    ...(audioEnvelope ? { audioEnvelope } : {}),
    ...(reusableBoundaryScan ? { reusableBoundaryScan } : {}),
  };
}

// —— 受控文稿/词界比对（仅在允许暴露转写时运行） ——

const NUMERIC_TOKEN_RE = /(?:[+\-\u2212]|负)\s*\d+(?:\.\d+)?%?|负\s*[零〇一二两三四五六七八九十百千万亿]+|\d+(?:\.\d+)?%?|[零〇一二两三四五六七八九十百千万亿]+/gu;
const ZH_PLAIN_DIGITS = "零一二三四五六七八九";

export function normalizeSpeechChars(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, "");
}

function canonicalizeNumericToken(raw: string): string {
  const compact = raw.replace(/\s+/g, "");
  let sign = "";
  let body = compact;
  if (body.startsWith("+")) { sign = "+"; body = body.slice(1); }
  else if (body.startsWith("-") || body.startsWith("\u2212") || body.startsWith("负")) { sign = "-"; body = body.slice(1); }
  const normalizedBody = /^[零〇一二两三四五六七八九]+$/u.test(body)
    ? Array.from(body.replace(/〇/g, "零").replace(/两/g, "二"), c => String(ZH_PLAIN_DIGITS.indexOf(c))).join("")
    : body;
  return `${sign}${normalizedBody}`;
}

function extractNumericTokens(text: string): string[] {
  const out: string[] = [];
  for (const m of text.normalize("NFKC").toLowerCase().matchAll(NUMERIC_TOKEN_RE)) {
    out.push(canonicalizeNumericToken(m[0]));
  }
  return out;
}

export function charBigramOverlap(needle: string, haystack: string): number {
  if (!needle || !haystack) return 0;
  if (haystack.includes(needle)) return 1;
  const nChars = Array.from(needle);
  if (nChars.length < 2) return haystack.includes(needle) ? 1 : 0;
  let matched = 0;
  const total = nChars.length - 1;
  for (let i = 0; i < total; i++) {
    if (haystack.includes(nChars[i]! + nChars[i + 1]!)) matched += 1;
  }
  return matched / total;
}

const MAX_SPEECH_SEGMENTS = 24;
const MAX_SEGMENT_TEXT_CHARS = 48;
const MAX_WORD_ANCHORS = 48;
const MAX_WORD_ANCHOR_CHARS = 16;

type ReferenceSourceKind = "explicit" | "work_script" | "dub_self";

function truncateChars(text: string, maxChars: number): string {
  const chars = Array.from(text.trim());
  if (chars.length <= maxChars) return chars.join("");
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("")}…`;
}

export function joinSpeechWords(words: readonly SpeechBoundary[]): string {
  let out = "";
  for (const w of words) {
    const piece = w.text.trim();
    if (!piece) continue;
    if (out && /[A-Za-z0-9]$/.test(out) && /^[A-Za-z0-9]/.test(piece)) out += " ";
    out += piece;
  }
  return out;
}

export function intersectRanges(base: TimeRangeMs, allowed: readonly TimeRangeMs[]): TimeRangeMs[] {
  const out: TimeRangeMs[] = [];
  for (const r of allowed) {
    const startMs = Math.max(base.startMs, r.startMs);
    const endMs = Math.min(base.endMs, r.endMs);
    if (endMs > startMs) out.push({ startMs, endMs });
  }
  return out;
}

export function overlapsAnyRange(startMs: number, endMs: number, ranges: readonly TimeRangeMs[]): boolean {
  return ranges.some(r => endMs > r.startMs && startMs < r.endMs);
}

export function buildBoundedSpeechSummaries(inScope: readonly SpeechBoundary[]): {
  segments: ReviewSpeechSegment[];
  segmentsTruncated: boolean;
  wordAnchors: ReviewWordAnchor[];
  wordAnchorsTruncated: boolean;
} {
  if (!inScope.length) {
    return { segments: [], segmentsTruncated: false, wordAnchors: [], wordAnchorsTruncated: false };
  }
  const grouped: { words: SpeechBoundary[]; firstIdx: number; lastIdx: number }[] = [];
  let bucket: SpeechBoundary[] = [];
  let bucketStartIdx = 0;

  const flush = (lastIdx: number) => {
    if (!bucket.length) return;
    grouped.push({ words: bucket, firstIdx: bucketStartIdx, lastIdx });
    bucket = [];
  };

  for (let i = 0; i < inScope.length; i++) {
    const w = inScope[i]!;
    if (!bucket.length) {
      bucket = [w];
      bucketStartIdx = i;
      continue;
    }
    const prev = bucket.at(-1)!;
    const prevEnd = prev.offsetMs + prev.durationMs;
    const gap = w.offsetMs - prevEnd;
    const span = (w.offsetMs + w.durationMs) - bucket[0]!.offsetMs;
    const prevEndsClause = /[。！？!?；;，,]\s*$/u.test(prev.text.trim());
    const curTextLen = Array.from(joinSpeechWords(bucket)).length;
    if (gap >= 450 || prevEndsClause || span >= 5000 || curTextLen >= 32) {
      flush(i - 1);
      bucket = [w];
      bucketStartIdx = i;
    } else {
      bucket.push(w);
    }
  }
  flush(inScope.length - 1);

  const segments: ReviewSpeechSegment[] = grouped.slice(0, MAX_SPEECH_SEGMENTS).map(group => {
    const first = group.words[0]!;
    const last = group.words.at(-1)!;
    return {
      startMs: first.offsetMs,
      endMs: last.offsetMs + last.durationMs,
      text: truncateChars(joinSpeechWords(group.words), MAX_SEGMENT_TEXT_CHARS),
      wordCount: group.words.length,
    };
  });
  const segmentsTruncated = grouped.length > MAX_SPEECH_SEGMENTS;

  let chosenIndices: number[];
  let wordAnchorsTruncated = false;
  if (inScope.length <= MAX_WORD_ANCHORS) {
    chosenIndices = inScope.map((_, i) => i);
  } else {
    wordAnchorsTruncated = true;
    const picked = new Set<number>();
    // 优先覆盖每个分句的首尾词界与含数字词，方便把原片识音与 TTS 词界对齐到 timeAnchors。
    for (const group of grouped.slice(0, MAX_SPEECH_SEGMENTS)) {
      if (picked.size < MAX_WORD_ANCHORS) picked.add(group.firstIdx);
      if (picked.size < MAX_WORD_ANCHORS) picked.add(group.lastIdx);
    }
    for (let i = 0; i < inScope.length && picked.size < MAX_WORD_ANCHORS; i++) {
      if (extractNumericTokens(inScope[i]!.text).length > 0) picked.add(i);
    }
    if (picked.size < MAX_WORD_ANCHORS) {
      const remaining = MAX_WORD_ANCHORS - picked.size;
      const step = Math.max(1, Math.floor(inScope.length / Math.max(1, remaining)));
      for (let i = 0; i < inScope.length && picked.size < MAX_WORD_ANCHORS; i += step) {
        picked.add(i);
      }
    }
    chosenIndices = [...picked].sort((a, b) => a - b).slice(0, MAX_WORD_ANCHORS);
  }

  const wordAnchors: ReviewWordAnchor[] = chosenIndices.map(idx => {
    const w = inScope[idx]!;
    return {
      text: truncateChars(w.text, MAX_WORD_ANCHOR_CHARS),
      startMs: w.offsetMs,
      endMs: w.offsetMs + w.durationMs,
    };
  });

  return { segments, segmentsTruncated, wordAnchors, wordAnchorsTruncated };
}

export function resolveTrustedReferenceText(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  workId: string | null,
  content: MediaContent,
  explicitReference?: string,
): { text: string; source: ReferenceSourceKind } | undefined {
  if (explicitReference?.trim()) return { text: explicitReference.trim(), source: "explicit" };
  // 音频/视频自带配音原文与本文件一一对应，优先于整部作品的大稿。
  if (content.dub?.text?.trim()) return { text: content.dub.text.trim(), source: "dub_self" };
  if (workId) {
    const work = getWorkRow(db, scope.ownerId, workId);
    if (work && work.conversation_id === scope.conversationId) {
      let creationState: ReturnType<typeof parseCreationState>;
      try {
        creationState = parseCreationState(work);
      } catch {
        throw new AgentToolError("TEMPORARILY_UNAVAILABLE", "读取作品审阅状态失败（记录损坏），无法核对可信参考文稿。");
      }
      for (const group of creationState.groups) {
        for (const item of group.items) {
          if (!item.approved || !["plan", "content", "voice"].includes(item.role)) continue;
          if (item.approved.kind === "message_text" && item.approved.text.trim()) {
            return { text: item.approved.text.trim(), source: "work_script" };
          }
          if (item.approved.kind === "artifact_revision") {
            try {
              const rev = scopedRevision(db, scope, item.approved);
              if (rev.content.format === "markdown") {
                const candidate = (rev.content.narrationText ?? rev.content.text).trim();
                if (candidate) return { text: candidate, source: "work_script" };
              }
            } catch (error) {
              // 仅忽略合理缺失/已删除修订；记录损坏或内部异常不得静默吞掉。
              if (error instanceof AgentError && error.code === "NOT_FOUND") continue;
              throw new AgentToolError("TEMPORARILY_UNAVAILABLE", "读取已认可作品参考文稿失败（记录损坏或内部异常），无法完成可信文稿比对。");
            }
          }
        }
      }
    }
  }
  return undefined;
}

export function findExistingAlignedWords(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  effectiveWorkId: string | null,
  artifactId: string,
  revisionId: string,
): SpeechBoundary[] | null {
  const rows = db.prepare(`
    SELECT r.content_json FROM artifact_revisions r
    JOIN artifacts a ON a.id = r.artifact_id
    WHERE a.owner_id = ? AND a.conversation_id = ? AND r.id = a.head_revision_id
      AND a.kind = 'script'
      AND (? IS NULL OR a.work_id IS NULL OR a.work_id = ?)
    ORDER BY r.rowid DESC
  `).all(scope.ownerId, scope.conversationId, effectiveWorkId, effectiveWorkId) as { content_json: string }[];
  if (!rows.length) return null;

  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.content_json);
    } catch {
      throw new AgentToolError("TEMPORARILY_UNAVAILABLE", "会话内字幕或文稿记录格式损坏，无法核对已有字幕时间边界。");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new AgentToolError("TEMPORARILY_UNAVAILABLE", "会话内字幕或文稿记录结构无效，无法核对已有字幕时间边界。");
    }
    const track = parsed as Partial<SubtitleTrack>;
    if (track.format !== "subtitles") continue;
    if (!track.source || typeof track.source !== "object" || !Array.isArray(track.cues)) {
      throw new AgentToolError("TEMPORARILY_UNAVAILABLE", "会话内字幕记录缺少必要字段，无法核对已有字幕时间边界。");
    }
    if (track.source.artifactId !== artifactId || track.source.revisionId !== revisionId) continue;

    if (track.words !== undefined) {
      if (!Array.isArray(track.words)) {
        throw new AgentToolError("TEMPORARILY_UNAVAILABLE", "同源字幕词级边界记录损坏，无法复用时间边界。");
      }
      if (track.words.length > 0) {
        for (const word of track.words) {
          if (
            !word
            || typeof word.text !== "string"
            || typeof word.offsetMs !== "number" || !Number.isFinite(word.offsetMs)
            || typeof word.durationMs !== "number" || !Number.isFinite(word.durationMs)
          ) {
            throw new AgentToolError("TEMPORARILY_UNAVAILABLE", "同源字幕词级边界字段损坏，无法复用时间边界。");
          }
        }
        return track.words;
      }
    }
    if (track.cues.length > 0) {
      return track.cues.map(cue => {
        if (
          !cue
          || typeof cue.text !== "string"
          || typeof cue.startMs !== "number" || !Number.isFinite(cue.startMs)
          || typeof cue.endMs !== "number" || !Number.isFinite(cue.endMs)
        ) {
          throw new AgentToolError("TEMPORARILY_UNAVAILABLE", "同源字幕条目时间码损坏，无法复用时间边界。");
        }
        return {
          text: cue.text,
          offsetMs: cue.startMs,
          durationMs: Math.max(1, cue.endMs - cue.startMs),
        };
      });
    }
    return null;
  }
  return null;
}

function analyzeSpeechDiagnostics(
  inScope: readonly SpeechBoundary[],
  uncertainMs: readonly number[] | undefined,
  speechRanges: readonly TimeRangeMs[],
  durationMs: number,
  reference: { text: string; source: ReferenceSourceKind } | undefined,
  isFullEditableCut: boolean,
  isVideo: boolean,
): { issues: ReviewDiagnosticIssue[]; comparisonMode: ReviewMediaResult["speech"]["comparisonMode"] } {
  const issues: ReviewDiagnosticIssue[] = [];
  if (!inScope.length) return { issues, comparisonMode: "none" };
  const rangeStart = speechRanges[0]?.startMs ?? 0;
  const rangeEnd = speechRanges.at(-1)?.endMs ?? durationMs;
  const coveredMs = speechRanges.reduce((sum, r) => sum + Math.max(0, r.endMs - r.startMs), 0);
  const isPartialRange = rangeStart > 500 || rangeEnd < durationMs - 500 || coveredMs < durationMs - 500;

  // 1) 相邻或 4 秒内的重复词/重读检测（如口播 NG 重复）
  for (let i = 0; i < inScope.length; i++) {
    const cur = inScope[i]!;
    const normCur = normalizeSpeechChars(cur.text);
    if (normCur.length >= 2) {
      for (let j = i + 1; j < inScope.length && inScope[j]!.offsetMs - (cur.offsetMs + cur.durationMs) <= 4000; j++) {
        const next = inScope[j]!;
        if (normalizeSpeechChars(next.text) === normCur) {
          issues.push({
            kind: "speech_repetition",
            severity: "warning",
            startMs: cur.offsetMs,
            endMs: next.offsetMs + next.durationMs,
            message: `检测到疑似重复口播「${cur.text.trim()}」（${(cur.offsetMs / 1000).toFixed(1)}–${((next.offsetMs + next.durationMs) / 1000).toFixed(1)}s），请回听确认是否需要裁剪。`,
          });
          i = j;
          break;
        }
      }
    }
    // 两词连读短语相邻重复（如“今天”“天气”紧接再读“今天”“天气”）
    if (i + 3 < inScope.length) {
      const pairA = normalizeSpeechChars(inScope[i]!.text + inScope[i + 1]!.text);
      const pairB = normalizeSpeechChars(inScope[i + 2]!.text + inScope[i + 3]!.text);
      if (pairA.length >= 2 && pairA === pairB && inScope[i + 2]!.offsetMs - (inScope[i + 1]!.offsetMs + inScope[i + 1]!.durationMs) <= 2500) {
        const startMs = inScope[i]!.offsetMs;
        const endMs = inScope[i + 3]!.offsetMs + inScope[i + 3]!.durationMs;
        issues.push({
          kind: "speech_repetition",
          severity: "warning",
          startMs,
          endMs,
          message: `检测到连续重复短语「${inScope[i]!.text.trim()}${inScope[i + 1]!.text.trim()}」（${(startMs / 1000).toFixed(1)}–${(endMs / 1000).toFixed(1)}s），请回听确认。`,
        });
        i += 3;
      }
    }
  }

  // 2) 低置信度 ASR 时刻
  for (const at of uncertainMs ?? []) {
    if (!overlapsAnyRange(at, at + 1, speechRanges)) continue;
    issues.push({
      kind: "speech_low_confidence",
      severity: "info",
      startMs: at,
      endMs: Math.min(rangeEnd, at + 500),
      message: `${(at / 1000).toFixed(1)}s 处本机识音置信度较低，请回听原音频核对。`,
    });
  }

  // 3) 数值读音核对提示 + 与可信文稿的数字/漏读比对（禁止用全稿对局部片段或局部区间报全稿漏读）
  const fullRecognized = joinSpeechWords(inScope);
  const normalizedRecognized = normalizeSpeechChars(fullRecognized);

  const recognizedNumbersWithTime: Array<{ token: string; raw: string; startMs: number; endMs: number }> = [];
  for (const w of inScope) {
    for (const token of extractNumericTokens(w.text)) {
      recognizedNumbersWithTime.push({
        token,
        raw: w.text.trim(),
        startMs: w.offsetMs,
        endMs: w.offsetMs + w.durationMs,
      });
    }
  }

  let comparisonMode: ReviewMediaResult["speech"]["comparisonMode"] = "none";
  if (reference) {
    const clauses = reference.text
      .split(/[。！？!?\n；;，,]+/u)
      .map(c => c.trim())
      .filter(c => normalizeSpeechChars(c).length >= 4);
    const clauseOverlaps = clauses.map(clause => charBigramOverlap(normalizeSpeechChars(clause), normalizedRecognized));
    const matchedIndices = clauseOverlaps
      .map((score, idx) => (score >= 0.45 ? idx : -1))
      .filter(idx => idx >= 0);

    const refChars = normalizeSpeechChars(reference.text).length;
    const asrChars = normalizedRecognized.length;
    const looksLikePartialWorkClip =
      (reference.source === "work_script" && (
        (isVideo && !isFullEditableCut && asrChars < refChars * 0.75)
        || (asrChars < refChars * 0.45 && matchedIndices.length < clauses.length * 0.5)
      ))
      || (reference.source === "explicit" && clauses.length >= 4 && refChars > Math.max(80, asrChars * 2.2) && matchedIndices.length < clauses.length * 0.45);

    comparisonMode = isPartialRange ? "partial_range" : looksLikePartialWorkClip ? "partial_clip" : "full_script";

    const numberCompareText = comparisonMode === "full_script"
      ? reference.text
      : matchedIndices.map(idx => clauses[idx]!).join(" ");

    if (numberCompareText) {
      const refNumbers = extractNumericTokens(numberCompareText);
      const refCounts = new Map<string, number>();
      for (const n of refNumbers) refCounts.set(n, (refCounts.get(n) ?? 0) + 1);
      const asrCounts = new Map<string, number>();
      for (const item of recognizedNumbersWithTime) asrCounts.set(item.token, (asrCounts.get(item.token) ?? 0) + 1);
      const missingRefNumbers: string[] = [];
      for (const [token, count] of refCounts) {
        const diff = count - (asrCounts.get(token) ?? 0);
        for (let k = 0; k < diff; k++) missingRefNumbers.push(token);
      }
      const extraSeen = new Map<string, number>();
      const extraAsrNumbers = recognizedNumbersWithTime.filter(item => {
        const used = (extraSeen.get(item.token) ?? 0) + 1;
        extraSeen.set(item.token, used);
        return used > (refCounts.get(item.token) ?? 0);
      });
      if (missingRefNumbers.length > 0 || extraAsrNumbers.length > 0) {
        const anchor = extraAsrNumbers[0] ?? recognizedNumbersWithTime[0];
        const startMs = anchor?.startMs ?? inScope[0]!.offsetMs;
        const endMs = anchor?.endMs ?? inScope.at(-1)!.offsetMs + inScope.at(-1)!.durationMs;
        const parts: string[] = [];
        if (missingRefNumbers.length > 0) parts.push(`文稿数字未在转写中命中：${missingRefNumbers.join("、")}`);
        if (extraAsrNumbers.length > 0) parts.push(`转写数字与文稿不符：${extraAsrNumbers.map(x => `${x.token}@${(x.startMs / 1000).toFixed(1)}s`).join("、")}`);
        issues.push({
          kind: "speech_number_mismatch",
          severity: "warning",
          startMs,
          endMs,
          message: `数字核对存在偏差（${parts.join("；")}）；模型未听取实际音频，请回听确认真实读音。`,
        });
      }
    }

    if (comparisonMode === "full_script") {
      for (const [idx, clause] of clauses.entries()) {
        if (clauseOverlaps[idx]! < 0.45) {
          const approxRatio = clauses.length > 1 ? idx / (clauses.length - 1) : 0;
          const approxMs = Math.round(rangeStart + (rangeEnd - rangeStart) * approxRatio);
          issues.push({
            kind: "speech_omission",
            severity: "warning",
            startMs: approxMs,
            endMs: Math.min(rangeEnd, approxMs + 1000),
            message: `文稿分句「${truncateChars(clause, 32)}」在转写中匹配度偏低（约 ${(approxMs / 1000).toFixed(1)}s 附近），疑似漏读或误识，请回听确认。`,
          });
        }
      }
    }
  }

  if (recognizedNumbersWithTime.length > 0 && !issues.some(item => item.kind === "speech_number_mismatch")) {
    const first = recognizedNumbersWithTime[0]!;
    const last = recognizedNumbersWithTime.at(-1)!;
    const summaryTokens = recognizedNumbersWithTime
      .slice(0, 5)
      .map(item => `${item.token}@${(item.startMs / 1000).toFixed(1)}s`)
      .join("、");
    issues.push({
      kind: "speech_number_review",
      severity: "info",
      startMs: first.startMs,
      endMs: last.endMs,
      message: `检测到口播数字（${summaryTokens}${recognizedNumbersWithTime.length > 5 ? "等" : ""}）；模型仅核对转写文本，未听取实际音频，请回听确认读音。`,
    });
  }

  return { issues, comparisonMode };
}

function listExistingCandidateAnchors(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  effectiveWorkId: string | null,
  excludeRevisionId: string,
  redactTitles: boolean,
): ReviewCandidateAnchor[] {
  const rows = db.prepare(`
    SELECT a.id AS artifact_id, r.id AS revision_id, a.kind, a.title, r.origin_kind, r.content_json
    FROM artifacts a
    JOIN artifact_revisions r ON r.id = a.head_revision_id
    WHERE a.owner_id = ? AND a.conversation_id = ?
      AND r.id <> ?
      AND a.kind IN ('video', 'image', 'audio')
      AND (? IS NULL OR a.work_id IS NULL OR a.work_id = ?)
    ORDER BY a.updated_at DESC, a.rowid DESC
    LIMIT 12
  `).all(scope.ownerId, scope.conversationId, excludeRevisionId, effectiveWorkId, effectiveWorkId) as Array<{
    artifact_id: string;
    revision_id: string;
    kind: string;
    title: string;
    origin_kind: string;
    content_json: string;
  }>;

  const anchors: ReviewCandidateAnchor[] = [];
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.content_json);
    } catch {
      throw new AgentToolError("TEMPORARILY_UNAVAILABLE", "会话内备选素材记录损坏，无法完整核查已有备选锚点。");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new AgentToolError("TEMPORARILY_UNAVAILABLE", "会话内备选素材记录结构无效，无法完整核查已有备选锚点。");
    }
    const content = parsed as { format?: unknown; durationMs?: unknown };
    if (content.format !== "media") continue;
    if (
      content.durationMs !== undefined
      && content.durationMs !== null
      && (typeof content.durationMs !== "number" || !Number.isFinite(content.durationMs) || content.durationMs < 0)
    ) {
      throw new AgentToolError("TEMPORARILY_UNAVAILABLE", "会话内备选素材时长元数据损坏，无法核查备选锚点。");
    }
    const durationMs = content.durationMs ?? null;
    anchors.push({
      kind: "existing_candidate",
      artifactId: row.artifact_id,
      revisionId: row.revision_id,
      mediaKind: row.kind,
      ...(redactTitles ? {} : { title: row.title }),
      durationMs,
      note: `同会话已有备选${row.kind === "video" ? "视频" : row.kind === "image" ? "图片" : "音频"}素材（${row.origin_kind}），局部替换或返修前请优先核查复用。`,
    });
  }
  return anchors;
}

export interface CachedLocalMediaSignals {
  audioEnvelope?: AudioEnvelope;
  blackIntervals: SignalInterval[];
  freezeIntervals: SignalInterval[];
  silenceIntervals: SignalInterval[];
  shotSegments: Array<{
    startMs: number;
    endMs: number;
    midLuma: number;
    fingerprints?: SerializedVisualBandFingerprint[];
  }>;
  repeatedPairs: Array<{ first: TimeRangeMs; second: TimeRangeMs; similarityDiff: number }>;
  audioOnFrozen: SignalInterval[];
  silentActiveMotion: SignalInterval[];
  shotBoundaryAnalysis?: ShotBoundaryAnalysis;
}

const SIGNAL_CACHE_VERSION = "v4";
const MAX_SIGNAL_CACHE_ENTRIES = 96;
const localSignalCache = new Map<string, CachedLocalMediaSignals>();
let signalDiskTmpSeq = 0;

const REVIEW_ASR_CACHE_VERSION = 1;
const MAX_REVIEW_ASR_CACHE_ENTRIES = 32;
const reviewAsrCache = new Map<string, { words: SpeechBoundary[]; uncertainMs?: number[] }>();
const transcriberIdentityIds = new WeakMap<Function, number>();
let nextTranscriberIdentityId = 1;

function buildSignalCacheKey(
  blobDigest: string,
  durationMs: number,
  options: {
    isVideo: boolean;
    hasAudio: boolean;
    scope: TimeRangeMs;
    isScoped: boolean;
    frameRate: number | null;
  },
): string {
  const fpsKey = options.frameRate !== null && Number.isFinite(options.frameRate) && options.frameRate > 0
    ? options.frameRate.toFixed(3)
    : "na";
  return `${SIGNAL_CACHE_VERSION}:${blobDigest}:${durationMs}:${fpsKey}:${options.isVideo ? 1 : 0}:${options.hasAudio ? 1 : 0}:${options.scope.startMs}-${options.scope.endMs}:${options.isScoped ? 1 : 0}`;
}

export function clearLocalSignalCache(): void {
  localSignalCache.clear();
  reviewAsrCache.clear();
}

export function clearReviewAsrCache(): void {
  reviewAsrCache.clear();
}

/** 仅供同进程故事板在已验证同一素材版本/时长/帧率时复用全片切点扫描，不绕过任何权限或版本检查。 */
export function getCachedFullVideoShotBoundaryAnalysis(
  blobDigest: string,
  durationMs: number,
  frameRate: number | null,
  hasAudio: boolean,
): ShotBoundaryAnalysis | null {
  const key = buildSignalCacheKey(blobDigest, durationMs, {
    isVideo: true,
    hasAudio,
    scope: { startMs: 0, endMs: durationMs },
    isScoped: false,
    frameRate,
  });
  const hit = localSignalCache.get(key);
  if (!hit?.shotBoundaryAnalysis) return null;
  localSignalCache.delete(key);
  localSignalCache.set(key, hit);
  return structuredClone(hit.shotBoundaryAnalysis);
}

interface DiskLocalSignalPayload {
  v: 1;
  blobDigest: string;
  key: string;
  signals: CachedLocalMediaSignals;
}

function signalDiskCachePath(diskCacheDir: string, key: string): string {
  const hash = createHash("sha256").update(JSON.stringify({ v: 1, key })).digest("hex");
  return path.join(diskCacheDir, `sig_${hash}.json`);
}

function readSignalDiskCache(filePath: string, blobDigest: string, key: string): CachedLocalMediaSignals | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<DiskLocalSignalPayload>;
    if (
      parsed.v !== 1
      || parsed.blobDigest !== blobDigest
      || parsed.key !== key
      || !parsed.signals
      || !Array.isArray(parsed.signals.shotSegments)
      || !Array.isArray(parsed.signals.blackIntervals)
      || !Array.isArray(parsed.signals.freezeIntervals)
      || !Array.isArray(parsed.signals.silenceIntervals)
    ) {
      return null;
    }
    return parsed.signals;
  } catch {
    return null;
  }
}

function writeSignalDiskCache(filePath: string, payload: DiskLocalSignalPayload): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${++signalDiskTmpSeq}.tmp`;
  writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
  renameSync(tmp, filePath);
}

/**
 * 按不可变 blobDigest + 区间缓存本机 FFmpeg 信号扫描（黑帧/冻结/静音/重复/切点/声画动作风险），
 * 让 review_media 与选镜模块复用同一轮实测信号（内存 LRU + 可选磁盘持久层），避免重复解码同一素材版本；
 * 绝不缓存原始解码帧句柄、像素缓冲、未授权转写或鉴权结果。
 */
export async function scanLocalMediaSignalsCached(
  blobDigest: string,
  file: string,
  durationMs: number,
  options: {
    isVideo: boolean;
    hasAudio: boolean;
    scope: TimeRangeMs;
    isScoped: boolean;
    frameRate: number | null;
    forceRefresh?: boolean;
    /** 可选磁盘缓存目录（如 director-shot-cache），跨进程/重启/失败恢复复用已验证非敏感信号。 */
    diskCacheDir?: string;
    /** 仅限同次单候选处理请求瞬态复用句柄；命中缓存或 forceRefresh 时一律不返回，且绝不写入全局缓存。 */
    includeReusableBoundaryScan?: boolean;
    signal?: AbortSignal;
  },
): Promise<{ signals: CachedLocalMediaSignals; cacheHit: boolean; reusableBoundaryScan?: ReusableBoundaryScan }> {
  if (options.signal?.aborted) throw createAbortError(options.signal);
  const key = buildSignalCacheKey(blobDigest, durationMs, options);
  const diskPath = options.diskCacheDir ? signalDiskCachePath(options.diskCacheDir, key) : null;
  if (!options.forceRefresh) {
    const hit = localSignalCache.get(key);
    if (hit) {
      localSignalCache.delete(key);
      localSignalCache.set(key, hit);
      return { signals: structuredClone(hit), cacheHit: true };
    }
    if (diskPath) {
      const diskHit = readSignalDiskCache(diskPath, blobDigest, key);
      if (diskHit) {
        localSignalCache.set(key, diskHit);
        while (localSignalCache.size > MAX_SIGNAL_CACHE_ENTRIES) {
          const oldest = localSignalCache.keys().next().value;
          if (!oldest) break;
          localSignalCache.delete(oldest);
        }
        return { signals: structuredClone(diskHit), cacheHit: true };
      }
    }
  }
  const rawSignals = await scanBlackFreezeSilence(file, durationMs, {
    isVideo: options.isVideo,
    hasAudio: options.hasAudio,
    scope: options.scope,
    isScoped: options.isScoped,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const blackIntervals = clipIntervals(rawSignals.blackIntervals, options.scope);
  const freezeIntervals = clipIntervals(rawSignals.freezeIntervals, options.scope);
  const silenceIntervals = clipIntervals(rawSignals.silenceIntervals, options.scope);
  const wantReusableScan = Boolean(options.includeReusableBoundaryScan && !options.forceRefresh && !options.isScoped);
  const visualScan = options.isVideo
    ? await scanVisualAndAvRisks(file, options.scope, durationMs, options.hasAudio, freezeIntervals, silenceIntervals, {
        isScoped: options.isScoped,
        frameRate: options.frameRate,
        ...(wantReusableScan ? { includeReusableBoundaryScan: true, blobDigest } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      })
    : { shotSegments: [], repeatedPairs: [], audioOnFrozen: [], silentActiveMotion: [] };
  const entry: CachedLocalMediaSignals = {
    blackIntervals,
    freezeIntervals,
    silenceIntervals,
    ...(visualScan.audioEnvelope ? { audioEnvelope: visualScan.audioEnvelope } : {}),
    shotSegments: visualScan.shotSegments.map(seg => {
      const compactFps = seg.fingerprints.length <= 3
        ? seg.fingerprints
        : [
            seg.fingerprints[0]!,
            seg.fingerprints[Math.floor(seg.fingerprints.length / 2)]!,
            seg.fingerprints[seg.fingerprints.length - 1]!,
          ];
      return {
        startMs: seg.startMs,
        endMs: seg.endMs,
        midLuma: seg.midLuma,
        ...(compactFps.length ? { fingerprints: compactFps.map(serializeVisualBandFingerprint) } : {}),
      };
    }),
    repeatedPairs: visualScan.repeatedPairs,
    audioOnFrozen: visualScan.audioOnFrozen,
    silentActiveMotion: visualScan.silentActiveMotion,
    ...(visualScan.shotBoundaryAnalysis ? { shotBoundaryAnalysis: visualScan.shotBoundaryAnalysis } : {}),
  };
  localSignalCache.set(key, entry);
  while (localSignalCache.size > MAX_SIGNAL_CACHE_ENTRIES) {
    const oldest = localSignalCache.keys().next().value;
    if (!oldest) break;
    localSignalCache.delete(oldest);
  }
  if (diskPath) {
    writeSignalDiskCache(diskPath, { v: 1, blobDigest, key, signals: entry });
  }
  return {
    signals: structuredClone(entry),
    cacheHit: false,
    ...(wantReusableScan && visualScan.reusableBoundaryScan ? { reusableBoundaryScan: visualScan.reusableBoundaryScan } : {}),
  };
}

/** 从本机诊断问题中归并出疑点区间（黑帧/冻结/重复/声画脱节/口播重复或偏差），供关键帧疑点加密采样使用。 */
export function extractSuspectRangesFromIssues(issues: readonly ReviewDiagnosticIssue[]): TimeRangeMs[] {
  const raw = issues
    .filter(issue => issue.kind !== "silence_gap" && issue.kind !== "speech_number_review" && issue.endMs > issue.startMs)
    .map(issue => ({ startMs: issue.startMs, endMs: issue.endMs }))
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const merged: TimeRangeMs[] = [];
  for (const item of raw) {
    const last = merged.at(-1);
    if (last && item.startMs <= last.endMs + 250) {
      last.endMs = Math.max(last.endMs, item.endMs);
    } else {
      merged.push({ ...item });
    }
  }
  return merged;
}

/**
 * 执行受控本机审片诊断：
 * - 使用本机 FFmpeg 检测黑帧、静音、画面冻结、重复画面与声画动作脱节风险，并输出带时码问题与备选替换锚点；
 * - 仅在获得本轮明确口播/字幕核查授权且 includeAsr=true 时，通过 subtitle-service 同源 transcribeSource（共享进程级单并发保护）按需识音比对；
 * - 未授权绝不输出任何帧、字幕、对白或转写文本，也绝不声称模型已听音或已认证唇音同步。
 */
export async function runLocalMediaReview(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  context: RequestContext,
  input: ReviewMediaInput,
  options: {
    signal?: AbortSignal;
    transcribe?: typeof transcribeSource;
    /** 仅限服务端内部（pi-tools）受控传入，禁止暴露为工具或模型参数；true 仅跳过非该候选的主片时码范围限制，不绕过本轮真实授权与工具限额。 */
    candidateReview?: boolean | undefined;
    /** 仅限服务端内部传入（如 Delivery QC 续剪回合），禁止暴露为工具或模型参数。 */
    activeContinuation?: ResolveTurnEffectiveInstructionFactsOptions["activeContinuation"];
    /** 仅限服务端内部复用同轮已解析的唯一媒体外发门禁，避免重复查库。 */
    turnMediaGate?: TurnMediaOutboundGate;
  } = {},
): Promise<{ result: ReviewMediaResult; privateEditMedia: boolean }> {
  if (options.signal?.aborted) throw createAbortError(options.signal);
  const scope = { ownerId: context.actorId, conversationId: context.conversationId };
  const sourceMessageId = options.activeContinuation
    ? options.activeContinuation.source_message_id
    : context.actionSourceMessageId;
  const message = getMessageRow(db, scope.ownerId, sourceMessageId);
  const userText = message && message.conversation_id === scope.conversationId && message.role === "user"
    ? message.text
    : "";

  const { artifact, row: sourceRow, content } = scopedRevision(db, scope, {
    artifactId: input.artifactId,
    revisionId: input.revisionId,
  });
  if (content.format !== "media" || (!ALLOWED_VIDEO_MIMES.has(content.mimeType) && !ALLOWED_AUDIO_MIMES.has(content.mimeType))) {
    throw new AgentError("INVALID_INPUT", "本机审片诊断仅支持本会话已有的视频（MP4/WebM/MOV）或音频（MP3/WAV）修订。");
  }

  const effectiveWorkId = input.workId ?? artifact.work_id;
  if (input.workId) {
    requireWork(db, scope.ownerId, scope.conversationId, input.workId);
    if (artifact.work_id && artifact.work_id !== input.workId) {
      throw new AgentToolError("TARGET_SCOPE_MISMATCH", "审片目标属于其他作品，不能跨作品诊断。");
    }
  }

  const gatewayRequestId = options.activeContinuation
    ? resolveGatewayRequestId(db, scope.ownerId, options.activeContinuation.source_request_id)
    : resolveGatewayRequestId(db, scope.ownerId, context.requestId);
  const activeReqRow = gatewayRequestId ? getRequestRow(db, scope.ownerId, gatewayRequestId) : undefined;
  const boundCheck = mergeWorkBindingChecks([
    inspectStoredWorkBindingJson(db, scope, activeReqRow?.target_json),
    inspectTargetObjectWorkBinding(db, scope, context.target),
    ...inspectMessageWorkBindings(db, scope, message),
  ]);
  if (boundCheck.status === "corrupt_or_conflict") {
    throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前回合的目标或作品范围记录损坏或存在跨作品冲突，已中止本机审片诊断。");
  }
  if (boundCheck.status === "bound" && effectiveWorkId && effectiveWorkId !== boundCheck.workId) {
    throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前回合已绑定其他作品，不能跨作品诊断。");
  }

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
      ...(effectiveWorkId ? { targetScope: { workId: effectiveWorkId } } : {}),
    },
    userText,
  );
  if (turnGate.scopeCorrupt) {
    throw new AgentToolError("TARGET_SCOPE_MISMATCH", "当前回合的目标或作品范围记录损坏或存在跨作品冲突，已中止本机审片诊断。");
  }
  if (turnGate.corruptBlocked) {
    throw new AgentToolError("AUTHORIZATION_REQUIRED", "本轮用户指令授权事实损坏或不可验证，已中止本机审片诊断，不启动识音或暴露备选信息。");
  }

  const outboundAccess = checkMediaOutboundAccess(db, {
    ownerId: scope.ownerId,
    conversationId: scope.conversationId,
    ...(gatewayRequestId ? { requestId: gatewayRequestId } : {}),
    ...(sourceMessageId ? { actionSourceMessageId: sourceMessageId } : {}),
    artifactId: artifact.id,
    revisionId: sourceRow.id,
    boundWorkId: boundCheck.status === "bound" ? boundCheck.workId : effectiveWorkId,
  });

  const blob = blobs.get(scope.ownerId, content.blobId);
  if (blob.conversation_id !== scope.conversationId) {
    const linked = db.prepare("SELECT 1 FROM revision_blob_links WHERE revision_id=? AND blob_id=? LIMIT 1")
      .get(sourceRow.id, blob.id);
    if (!linked) throw new AgentError("NOT_FOUND", "媒体文件不属于当前会话。");
  }
  blobs.verify(blob);
  const file = blobs.filePath(blob.digest);

  const isVideo = ALLOWED_VIDEO_MIMES.has(content.mimeType);
  let videoFacts: VideoFileFacts | null = null;
  let durationMs: number;
  let hasAudio: boolean;
  let audioCodec: string | null = null;

  if (isVideo) {
    try {
      videoFacts = await probeVideoFile(file, undefined, options.signal);
    } catch (error) {
      if (error instanceof InvalidVideoFile) throw new AgentError("INVALID_INPUT", `视频无法解码：${error.message}`);
      throw error;
    }
    durationMs = videoFacts.videoDurationMs;
    hasAudio = videoFacts.hasAudio;
    audioCodec = videoFacts.audioCodec ?? null;
  } else {
    try {
      const audioFacts = await probeAudioOutputFile(file, options.signal);
      durationMs = audioFacts.durationMs;
      hasAudio = true;
      audioCodec = audioFacts.mimeType;
    } catch (error) {
      if (error instanceof InvalidAudioOutput) throw new AgentError("INVALID_INPUT", `音频无法解码：${error.message}`);
      throw error;
    }
  }

  const scopeRangeMs: TimeRangeMs = input.rangeMs
    ? (() => {
        if (!Number.isInteger(input.rangeMs.startMs) || !Number.isInteger(input.rangeMs.endMs)
          || input.rangeMs.startMs < 0 || input.rangeMs.endMs <= input.rangeMs.startMs
          || input.rangeMs.startMs >= durationMs) {
          throw new AgentError("INVALID_INPUT", `审片区间无效或超出媒体时长（${durationMs}ms）。`);
        }
        return { startMs: input.rangeMs.startMs, endMs: Math.min(durationMs, input.rangeMs.endMs) };
      })()
    : { startMs: 0, endMs: durationMs };

  const isScoped = Boolean(input.rangeMs);
  const { signals: scanned } = await scanLocalMediaSignalsCached(blob.digest, file, durationMs, {
    isVideo,
    hasAudio,
    scope: scopeRangeMs,
    isScoped,
    frameRate: videoFacts ? (videoFacts.nominalFrameRate ?? videoFacts.frameRate) : null,
    diskCacheDir: path.join(path.dirname(blobs.transferRoot), "director-shot-cache"),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const blackIntervals = scanned.blackIntervals;
  const freezeIntervals = scanned.freezeIntervals;
  const silenceIntervals = scanned.silenceIntervals;
  const visualScan = {
    shotSegments: scanned.shotSegments,
    repeatedPairs: scanned.repeatedPairs,
    audioOnFrozen: scanned.audioOnFrozen,
    silentActiveMotion: scanned.silentActiveMotion,
    shotBoundaryAnalysis: scanned.shotBoundaryAnalysis,
  };

  const issues: ReviewDiagnosticIssue[] = [];

  if (videoFacts && videoFacts.hasAudio && videoFacts.audioDurationMs !== undefined) {
    const drift = Math.abs(videoFacts.audioDurationMs - videoFacts.videoDurationMs);
    if (drift >= 150) {
      issues.push({
        kind: "av_duration_drift",
        severity: "warning",
        startMs: Math.min(videoFacts.audioDurationMs, videoFacts.videoDurationMs),
        endMs: Math.max(videoFacts.audioDurationMs, videoFacts.videoDurationMs),
        message: `音轨（${videoFacts.audioDurationMs}ms）与画轨（${videoFacts.videoDurationMs}ms）时长偏差 ${drift}ms，存在声画尾段错位风险。`,
      });
    }
  }

  for (const b of blackIntervals) {
    issues.push({
      kind: "black_frame",
      severity: "warning",
      startMs: b.startMs,
      endMs: b.endMs,
      message: `检测到黑帧区间 ${(b.startMs / 1000).toFixed(1)}–${(b.endMs / 1000).toFixed(1)}s（持续 ${b.durationMs}ms）。`,
    });
  }
  for (const f of freezeIntervals) {
    issues.push({
      kind: "frozen_frame",
      severity: "warning",
      startMs: f.startMs,
      endMs: f.endMs,
      message: `检测到画面冻结/几乎静止区间 ${(f.startMs / 1000).toFixed(1)}–${(f.endMs / 1000).toFixed(1)}s（持续 ${f.durationMs}ms）。`,
    });
  }
  for (const s of silenceIntervals) {
    issues.push({
      kind: "silence_gap",
      severity: "info",
      startMs: s.startMs,
      endMs: s.endMs,
      message: `检测到静音区间 ${(s.startMs / 1000).toFixed(1)}–${(s.endMs / 1000).toFixed(1)}s（持续 ${s.durationMs}ms）。`,
    });
  }
  for (const pair of visualScan.repeatedPairs) {
    issues.push({
      kind: "repeated_visual",
      severity: "warning",
      startMs: pair.second.startMs,
      endMs: pair.second.endMs,
      relatedRangeMs: pair.first,
      message: `检测到疑似重复画面：${(pair.second.startMs / 1000).toFixed(1)}–${(pair.second.endMs / 1000).toFixed(1)}s 与 ${(pair.first.startMs / 1000).toFixed(1)}–${(pair.first.endMs / 1000).toFixed(1)}s 画面高度相似（像素均差 ${pair.similarityDiff}）。`,
    });
  }
  for (const risk of visualScan.audioOnFrozen) {
    issues.push({
      kind: "audio_on_frozen_visual",
      severity: "warning",
      startMs: risk.startMs,
      endMs: risk.endMs,
      message: `${(risk.startMs / 1000).toFixed(1)}–${(risk.endMs / 1000).toFixed(1)}s 音轨活跃但画面几乎静止，存在声画或口型动作脱节风险（仅本地信号判断，非唇音认证）。`,
    });
  }
  for (const risk of visualScan.silentActiveMotion) {
    issues.push({
      kind: "silent_active_motion",
      severity: "warning",
      startMs: risk.startMs,
      endMs: risk.endMs,
      message: `${(risk.startMs / 1000).toFixed(1)}–${(risk.endMs / 1000).toFixed(1)}s 画面持续动作但音轨静音，请核对是否缺声或音画错位。`,
    });
  }

  // —— 可编辑底稿与备选锚点（先解析是否具备原混剪工程底稿，便于后续区分局部素材与完整成片） ——
  let editableDraft: ReviewMediaResult["editableDraft"] = {
    available: false,
    runId: sourceRow.run_id ?? null,
    reason: sourceRow.run_id
      ? "关联运行不含多轨混剪时间线，如需保留原声局部换画请使用 edit_video(action=\"patch\", workId, sourceVideo, pictureReplacements)。"
      : "该媒体为独立文件（无 Frame 原始分镜底稿），无法还原底稿；如需区间换画保原声请使用 edit_video(action=\"patch\", workId, sourceVideo, pictureReplacements)。",
  };
  const candidateAnchors: ReviewCandidateAnchor[] = [];
  let effectVerification: EffectVerification | undefined;

  if (sourceRow.run_id) {
    let continuity: ReturnType<typeof readRunContinuityDetail> | null = null;
    try {
      continuity = readRunContinuityDetail(db, blobs, scope.ownerId, sourceRow.run_id);
    } catch (error) {
      // 仅对明确不存在/无权访问的关联 run 归类为已知不可用；坏 JSON 或内部异常绝不静默伪装成“无底稿”，统一脱敏抛错。
      if (error instanceof AgentError && error.code === "NOT_FOUND") {
        editableDraft = {
          available: false,
          runId: sourceRow.run_id,
          reason: "关联制作运行记录不存在或不可访问，无法加载原工程时间线。",
        };
      } else {
        throw new AgentToolError("TEMPORARILY_UNAVAILABLE", "读取关联制作运行时间线失败（记录损坏或内部异常），无法确认是否存在可编辑底稿。");
      }
    }
    if (continuity) {
      if (isVideo && !isScoped && !turnGate.visualOutboundRestricted && !outboundAccess.localOnly && outboundAccess.visualAllowed) {
        const run = runRow(db, sourceRow.run_id);
        const final = resolveRunFinalOutput(db, run);
        if (run.state === "succeeded" && run.conversation_id === scope.conversationId
          && final.ok && final.succeeded && final.opSpec?.kind === "render" && final.receiptVerified
          && final.outputRevision?.revisionId === sourceRow.id && final.outputBlobDigest === blob.digest
          && final.attemptOutput?.detail) {
          const qc = parseFinishingQcReceipt(final.attemptOutput.detail);
          if (qc?.ok && !isUnverifiedRecoveryQcReceipt(qc) && qc.effectVerification
            && qc.effectVerification.totalFrames === videoFacts?.frameCount) {
            effectVerification = qc.effectVerification;
          }
        }
      }
      if (continuity.editableTimeline.available) {
        const overlapping = continuity.editableTimeline.shots.filter(
          shot => shot.timelineEndMs > scopeRangeMs.startMs && shot.timelineStartMs < scopeRangeMs.endMs,
        );
        editableDraft = {
          available: true,
          runId: continuity.editableTimeline.runId,
          baseRevisionId: continuity.editableTimeline.baseRevision.revisionId,
          overlappingShots: overlapping.map(shot => ({
            shotIndex: shot.shotIndex,
            segmentId: shot.segmentId,
            timelineStartMs: shot.timelineStartMs,
            timelineEndMs: shot.timelineEndMs,
            label: shot.label,
          })),
        };
        for (const shot of overlapping) {
          candidateAnchors.push({
            kind: "editable_shot",
            runId: continuity.editableTimeline.runId,
            shotIndex: shot.shotIndex,
            segmentId: shot.segmentId,
            startMs: shot.timelineStartMs,
            endMs: shot.timelineEndMs,
            note: `局改用 editableDraft 的 runId、baseRevisionId，换此镜仅传 segmentId 定位。`,
          });
        }
      } else {
        editableDraft = { available: false, runId: sourceRow.run_id, reason: continuity.editableTimeline.reason };
      }
    }
  }

  // —— 受控按需识音与文稿比对：统一接入 media-outbound-gateway（local_only / 未经 UI 勾选的 library_import 零外发；allow_bound_model 全轨畅通） ——
  const turnTranscriptBlocked =
    turnGate.transcriptOutboundRestricted
    || outboundAccess.localOnly
    || !outboundAccess.transcriptAllowed;
  let speechStatus: ReviewMediaResult["speech"]["status"] = "skipped";
  let speechSourceKind: ReviewMediaResult["speech"]["sourceKind"] = "none";
  let speechNote = "本轮未请求口播识音（includeAsr 未开启）。";
  let wordCount = 0;
  let referenceCompared = false;
  let comparisonMode: ReviewMediaResult["speech"]["comparisonMode"] = "none";
  let speechSegments: ReviewSpeechSegment[] | undefined;
  let segmentsTruncated: boolean | undefined;
  let wordAnchors: ReviewWordAnchor[] | undefined;
  let wordAnchorsTruncated: boolean | undefined;
  let transcriptExposed = false;

  if (input.includeAsr) {
    const speechRanges: TimeRangeMs[] = [scopeRangeMs];
    if (turnTranscriptBlocked) {
      speechStatus = "not_authorized";
      speechNote = outboundAccess.reason === "cross_session_library_import_unconfirmed"
        ? "该素材为跨会话引入的 library_import 且未经当轮 UI 选择器勾选，禁止启动识音或外发对白转写。"
        : "当前请求处于 local_only 本地模式或受门禁限制，不执行语音识别且不暴露词界或转写文本。";
    } else if (!hasAudio) {
      speechStatus = "no_audio";
      speechNote = "该媒体不含音轨，无法执行语音识别。";
    } else {
      let words: SpeechBoundary[] | null = content.dub?.boundaries?.length ? content.dub.boundaries : null;
      let uncertainMs: number[] | undefined;
      if (words) {
        speechStatus = "reused_boundaries";
        speechSourceKind = "tts_boundaries";
        speechNote = "复用修订自带词级边界进行文本比对与时码锚点提取（未重新启动识音进程）。";
      } else {
        const existingWords = findExistingAlignedWords(db, scope, effectiveWorkId, artifact.id, sourceRow.id);
        if (existingWords?.length) {
          words = existingWords;
          speechStatus = "reused_boundaries";
          speechSourceKind = "subtitle_track";
          speechNote = "复用同源已有字幕时间边界进行比对与时码锚点提取（未重新启动识音进程）。";
        } else {
          const runAsr = options.transcribe ?? transcribeSource;
          let engineKey = "default";
          if (options.transcribe) {
            let id = transcriberIdentityIds.get(options.transcribe);
            if (id === undefined) {
              id = nextTranscriberIdentityId++;
              transcriberIdentityIds.set(options.transcribe, id);
            }
            engineKey = `custom:${id}`;
          }
          if (options.signal?.aborted) throw createAbortError(options.signal);
          const asrCacheKey = JSON.stringify({
            v: REVIEW_ASR_CACHE_VERSION,
            asrCacheVersion: ASR_CACHE_VERSION,
            root: blobs.transferRoot,
            blobDigest: blob.digest,
            durationMs,
            audioLeadMs: videoFacts?.audioLeadMs ?? 0,
            engine: engineKey,
            asrHome: process.env.FRAME_ASR_HOME ?? "/opt/frame-asr",
            asrModelId: process.env.FRAME_ASR_MODEL_ID ?? "Systran/faster-whisper-base",
            asrModelRevision: process.env.FRAME_ASR_MODEL_REVISION ?? "default",
            asrLanguage: process.env.FRAME_ASR_LANGUAGE ?? "auto",
            ...(process.env.FRAME_TEST_ASR_STUB_MODE !== undefined ? { stubMode: process.env.FRAME_TEST_ASR_STUB_MODE } : {}),
            ...(process.env.FRAME_TEST_ASR_STUB_DIR !== undefined ? { stubDir: process.env.FRAME_TEST_ASR_STUB_DIR } : {}),
          });
          const cachedAsr = reviewAsrCache.get(asrCacheKey);
          if (cachedAsr) {
            reviewAsrCache.delete(asrCacheKey);
            reviewAsrCache.set(asrCacheKey, cachedAsr);
            words = structuredClone(cachedAsr.words);
            uncertainMs = cachedAsr.uncertainMs ? [...cachedAsr.uncertainMs] : undefined;
            speechStatus = "transcribed";
            speechSourceKind = "asr";
            speechNote = "已复用同版本同轨本机识音结果并按当前授权范围完成比对（已重新核验权限）。";
          } else {
            try {
              // 并发 review_media(includeAsr=true) 通过进程级 asr 通道有序排队，避免互相撞上 QUEUE_FULL 静默漏掉台词；
              // 若外部独立字幕任务已占用 subtitle-service 单并发锁，仍会如实返回 busy 而不启动第二进程。
              const timing: SpeechTiming = await runInMediaLane(
                "asr",
                () => runAsr(file, options.signal, undefined, videoFacts?.audioLeadMs ?? 0),
                options.signal,
              );
              words = timing.words;
              uncertainMs = timing.uncertainMs;
              reviewAsrCache.set(asrCacheKey, {
                words: structuredClone(timing.words),
                ...(timing.uncertainMs?.length ? { uncertainMs: [...timing.uncertainMs] } : {}),
              });
              while (reviewAsrCache.size > MAX_REVIEW_ASR_CACHE_ENTRIES) {
                const oldest = reviewAsrCache.keys().next().value;
                if (!oldest) break;
                reviewAsrCache.delete(oldest);
              }
              speechStatus = "transcribed";
              speechSourceKind = "asr";
              speechNote = "已通过本机受控单并发识音服务提取词边界并完成范围比对。";
            } catch (error) {
              if (options.signal?.aborted) throw createAbortError(options.signal);
              // ASR 错误严禁透传宿主路径、命令行或未解析转写原文，统一映射为受控固定说明。
              if (error instanceof AgentError && error.code === "QUEUE_FULL") {
                speechStatus = "busy";
                speechNote = "当前已有本机语音识别任务正在进行，请稍后再试。";
              } else if (error instanceof AgentError && error.code === "CAPABILITY_UNAVAILABLE") {
                speechStatus = "unavailable";
                speechNote = "本机语音识别服务未启用或模型未安装，无法执行按需识音。";
              } else {
                speechStatus = "failed";
                speechNote = "本机语音识别执行失败，未返回可用词边界。";
              }
            }
          }
        }
      }

      if (words?.length) {
        // 按本轮授权范围裁剪暴露词界：若用户仅指定了明确区间且未要求全片核对，不越界暴露区间外对白。
        const inScopeWords = speechRanges.length > 0
          ? words.filter(w => w.durationMs > 0 && overlapsAnyRange(w.offsetMs, w.offsetMs + w.durationMs, speechRanges))
          : [];
        wordCount = inScopeWords.length;
        const bounded = buildBoundedSpeechSummaries(inScopeWords);
        speechSegments = bounded.segments;
        segmentsTruncated = bounded.segmentsTruncated;
        wordAnchors = bounded.wordAnchors;
        wordAnchorsTruncated = bounded.wordAnchorsTruncated;
        const ref = resolveTrustedReferenceText(db, scope, effectiveWorkId, content, input.referenceText);
        referenceCompared = Boolean(ref);
        const speechDiag = analyzeSpeechDiagnostics(inScopeWords, uncertainMs, speechRanges, durationMs, ref, editableDraft.available, isVideo);
        comparisonMode = speechDiag.comparisonMode;
        if (speechDiag.issues.length > 0) issues.push(...speechDiag.issues);
        if (bounded.segments.length > 0 || bounded.wordAnchors.length > 0 || speechDiag.issues.length > 0) {
          transcriptExposed = true;
        }
      }
    }
  }

  // 干净视觉段作为安全替换/裁切锚点
  for (const seg of visualScan.shotSegments) {
    if (seg.endMs - seg.startMs < 500 || seg.midLuma < 14) continue;
    const hasProblem = blackIntervals.some(b => b.startMs < seg.endMs && b.endMs > seg.startMs)
      || freezeIntervals.some(f => f.startMs < seg.endMs && f.endMs > seg.startMs)
      || visualScan.repeatedPairs.some(p => p.second.startMs === seg.startMs && p.second.endMs === seg.endMs);
    if (!hasProblem && candidateAnchors.filter(a => a.kind === "clean_visual_window").length < 4) {
      candidateAnchors.push({
        kind: "clean_visual_window",
        startMs: seg.startMs,
        endMs: seg.endMs,
        note: "区间内无黑帧/冻结/重复标记的连续画面段，可作保留或替换边界参考。",
      });
    }
  }

  if (!turnGate.visualOutboundRestricted && !outboundAccess.localOnly && outboundAccess.visualAllowed) {
    candidateAnchors.push(...listExistingCandidateAnchors(db, scope, effectiveWorkId, sourceRow.id, false));
  }

  issues.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const suspectRangesMs = extractSuspectRangesFromIssues(issues);

  // 摘要只汇总计数与时间跨度，绝不夹带未许可转写文本或私密内容。
  const boundarySummary = visualScan.shotBoundaryAnalysis
    ? visualScan.shotBoundaryAnalysis.refinedPatchWindow
      ? `精准硬切边界 ${visualScan.shotBoundaryAnalysis.refinedPatchWindow.startMs}–${visualScan.shotBoundaryAnalysis.refinedPatchWindow.endMs}ms（可信度 ${visualScan.shotBoundaryAnalysis.refinedPatchWindow.startConfidence}/${visualScan.shotBoundaryAnalysis.refinedPatchWindow.endConfidence}）`
      : visualScan.shotBoundaryAnalysis.precision === "exact_frame"
        ? `逐帧切点检测命中 ${visualScan.shotBoundaryAnalysis.cuts.length} 处可靠硬切`
        : `长片低频粗扫切点 ${visualScan.shotBoundaryAnalysis.cuts.length} 处（需帧级换镜边界请按小区间重查）`
    : null;
  const summaryParts = [
    `本机审片诊断完成（v${sourceRow.revision_number}，范围 ${(scopeRangeMs.startMs / 1000).toFixed(1)}–${(scopeRangeMs.endMs / 1000).toFixed(1)}s）`,
    `黑帧 ${blackIntervals.length} 处、冻结 ${freezeIntervals.length} 处、静音 ${silenceIntervals.length} 处、重复画面 ${visualScan.repeatedPairs.length} 组`,
    ...(boundarySummary ? [boundarySummary] : []),
    `声画动作风险 ${visualScan.audioOnFrozen.length + visualScan.silentActiveMotion.length} 处`,
    `识音状态：${speechStatus}`,
    editableDraft.available
      ? "存在可局部修改的原工程底稿"
      : sourceRow.run_id
        ? "关联运行暂无可局部修改的混剪时间线"
        : "独立媒体文件（无原始混剪工程底稿）",
  ];

  return {
    result: {
      artifactId: artifact.id,
      revisionId: sourceRow.id,
      revisionNumber: sourceRow.revision_number,
      mediaKind: isVideo ? "video" : "audio",
      scopeRangeMs,
      metadata: {
        durationMs,
        videoDurationMs: videoFacts?.videoDurationMs ?? null,
        audioDurationMs: videoFacts?.audioDurationMs ?? (isVideo ? null : durationMs),
        width: videoFacts ? (videoFacts.displayWidth ?? videoFacts.width) : null,
        height: videoFacts ? (videoFacts.displayHeight ?? videoFacts.height) : null,
        frameRate: videoFacts?.frameRate ?? null,
        hasAudio,
        videoCodec: videoFacts?.videoCodec ?? null,
        audioCodec,
      },
      signals: {
        ...(effectVerification ? { effectVerification } : {}),
        ...(scanned.audioEnvelope && !turnGate.transcriptOutboundRestricted && outboundAccess.transcriptAllowed && !videoFacts?.audioLeadMs && !videoFacts?.videoOffsetMs
          ? { audioEnvelope: scanned.audioEnvelope } : {}),
        blackIntervals,
        silenceIntervals,
        freezeIntervals,
        repeatedVisualPairs: visualScan.repeatedPairs,
        shotBoundariesMs: visualScan.shotSegments.map(s => s.startMs),
        ...(visualScan.shotBoundaryAnalysis ? { shotBoundaryAnalysis: visualScan.shotBoundaryAnalysis } : {}),
      },
      speech: {
        status: speechStatus,
        sourceKind: speechSourceKind,
        note: speechNote,
        wordCount,
        referenceCompared,
        comparisonMode,
        ...(speechSegments !== undefined ? { segments: speechSegments, segmentsTruncated: Boolean(segmentsTruncated) } : {}),
        ...(wordAnchors !== undefined ? { wordAnchors, wordAnchorsTruncated: Boolean(wordAnchorsTruncated) } : {}),
      },
      issues,
      ...(suspectRangesMs.length ? { suspectRangesMs } : {}),
      editableDraft,
      candidateAnchors,
      summary: `${summaryParts.join("；")}。`,
      verificationBoundary: {
        framesSentToModel: false,
        audioAuditedByModel: false,
        lipSyncCertified: false,
        transcriptExposed,
        note: "技术覆盖为半开帧区间，缺证据即未核。结合授权实帧和字幕或词界判断身份、动作、构图、遮挡与旁白匹配。mixRms 仅为区间末段混音电平，可结合静音与词尾检查收尾，不能区分人声与配乐。模型未直接听取实际音频读音，也未认证口型与发音精确同步。",
      },
    },
    privateEditMedia: transcriptExposed,
  };
}
