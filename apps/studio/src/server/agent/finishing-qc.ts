import { constants as fsConstants } from "node:fs";
import { lstat, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import type {
  RenderFrameRate,
  SubtitleCue,
  SubtitleLayout,
  SubtitleStyle,
  TimedDataCard,
} from "../../shared/agent/generated/contracts.js";
import { frame } from "./cut-clock.js";
import {
  InvalidVideoFile,
  inspectMediaSignals,
  inspectMp4Faststart,
  probeVideoFile,
  type Mp4FaststartFacts,
  type SignalInterval,
  type VideoFileFacts,
} from "./media-probe.js";
import { resolveDataCardLayout, type PlacedDataCard } from "./finishing-cards.js";
import {
  computeSubtitleSafeBox,
  inspectSubtitleLayout,
  type SubtitleLayoutReport,
  type SubtitleSafeBox,
} from "./subtitle-track.js";
import { validEffectVerification, type EffectVerification } from "./qc/effect-verification.js";
import { extractCanonicalNumbers, type DeliveryQcReport } from "./qc/delivery-qc.js";

/** 仅用于只读宽容解析生产历史已落盘回执中的旧 lipSync 审计字段（新渲染不再产生）。 */
export interface LegacyPersistedLipSyncAudit {
  authorized?: boolean;
  segments?: unknown[];
  [key: string]: unknown;
}

export type FinalCutQcIssueCode =
  | "DECODE_FAILED"
  | "FASTSTART_MISSING"
  | "RESOLUTION_MISMATCH"
  | "CODEC_MOBILE_INCOMPATIBLE"
  | "FPS_MISMATCH"
  | "DURATION_MISMATCH"
  | "AV_SYNC_DRIFT"
  | "EXPECTED_AUDIO_MISSING"
  | "UNEXPECTED_AUDIO_STREAM"
  | "AUDIO_SPEC_MISMATCH"
  | "SUBTITLE_OUT_OF_BOUNDS"
  | "SUBTITLE_STREAM_MISSING"
  | "DATA_CARD_INVALID"
  | "BLACK_FRAMES"
  | "ALL_SILENT_AUDIO"
  | "LONG_SILENCE_GAP"
  | "AUDIO_STREAM_COPY_FALLBACK"
  | "SUBTITLE_NUMBER_MISMATCH"
  | "LOSSLESS_ALAC_AUDIO";

export type FinishingAudioMode = "reencoded" | "stream_copy" | "reencoded_fallback";

export interface FinalCutQcIssue {
  code: FinalCutQcIssueCode;
  severity: "blocking" | "warning";
  message: string;
}

export interface FinalCutExpectation {
  width: number;
  height: number;
  fps: RenderFrameRate;
  expectedDurationMs: number;
  /** true 时使用 cutClock 精确帧数+音频1ms容差（mixed_concat/timed_narrated_concat）；false 使用 durationToleranceMs。 */
  exactCutClock?: boolean;
  durationToleranceMs?: number;
  expectAudio: boolean;
  /** 是否预期存在非静音可听信号（原声/配乐/旁白任一增益>0 且源有声）；用于静音诊断，不误杀刻意静音素材。 */
  expectAudibleAudio?: boolean;
  expectedAudioSampleRate?: number;
  expectedAudioChannels?: number;
  /** 显式允许的音轨编码集合（默认仅放行移动通用 AAC；显式包含 "alac" 时豁免无损 ALAC 音轨的移动编码阻断）。 */
  allowedAudioCodecs?: readonly ("aac" | "alac")[];
  /** true 时表示本轮采用原音轨码流复制（-c:a copy），音频时长允许容器 AAC 帧级容差。 */
  audioStreamCopied?: boolean;
  /** 本次渲染实际采用的音轨模式及回退披露。 */
  audioMode?: FinishingAudioMode;
  audioFallbackReason?: string;
  /** 软字幕时验证容器确实封装了 mov_text 字幕流；硬字幕/软字幕同时核对字幕时间与布局边界。 */
  subtitles?: {
    mode: "soft" | "burn_in";
    style: SubtitleStyle;
    layout?: SubtitleLayout;
    cues: SubtitleCue[];
    /** 可选对照原稿/配音原文；提供时核对字幕数字一致性并定位偏差时段。 */
    referenceText?: string;
  };
  dataCards?: readonly TimedDataCard[];
}

export interface FinalCutQcOptions {
  ffmpegPath?: string;
  ffprobePath?: string;
  signal?: AbortSignal;
  /** 默认 false（黑帧记为 warning，避免误杀刻意暗场或纯黑素材）；显式开启时黑帧升级为 blocking。 */
  failOnBlack?: boolean;
  /** 默认 false（全程静音记为 warning，避免误杀静音实拍素材）；显式开启时升级为 blocking。 */
  failOnAllSilent?: boolean;
  /** 黑帧提示阈值（毫秒，默认 500）。 */
  blackWarnMs?: number;
  /** 单段长静音提示阈值（毫秒，默认 3500）。 */
  longSilenceWarnMs?: number;
}

export interface FinalCutQcReport {
  ok: boolean;
  checkedAt: string;
  facts: VideoFileFacts | null;
  faststart: Mp4FaststartFacts | null;
  blackIntervals: SignalInterval[];
  silenceIntervals: SignalInterval[];
  silentRatio: number;
  allSilent: boolean;
  subtitleReport: SubtitleLayoutReport | null;
  placedDataCards: PlacedDataCard[];
  blockingIssues: FinalCutQcIssue[];
  warnings: FinalCutQcIssue[];
  audioMode?: FinishingAudioMode;
  audioFallbackReason?: string;
}

export type FinishingQcUnverifiedEvidenceKind = "finishing_qc" | "lip_sync" | "music";

export interface FinishingQcRecoveryEvidenceState {
  status: "unverified_missing_sidecar";
  reason: string;
  /** 缺失原终剪旁路收据后，已通过真实媒体探测补测 faststart/黑帧/静音等基础物理信号，仍不代表原收据/口型/配乐已证。 */
  basicSignalsRemeasured?: boolean;
  /** 缺失原收据时结构化记录仍待核的证据类别（绝不靠解析中文警告推断）。 */
  unverifiedEvidence?: FinishingQcUnverifiedEvidenceKind[];
}

export interface FinishingQcReceipt {
  kind: "finishing_qc";
  ok: boolean;
  checkedAt: string;
  width: number | null;
  height: number | null;
  fps: number | null;
  frameCount?: number | null;
  durationMs: number | null;
  hasAudio: boolean;
  faststart: boolean;
  blackCount: number;
  silentRatio: number;
  audioMode?: FinishingAudioMode;
  audioFallbackReason?: string;
  warningCodes: FinalCutQcIssueCode[];
  blockingCodes: FinalCutQcIssueCode[];
  warnings: string[];
  /** 崩溃恢复时未取得可信原终剪旁路收据（缺失/损坏/错配）的结构化待核标记。 */
  recoveryEvidence?: FinishingQcRecoveryEvidenceState;
  /** 历史版本已落盘的口型分段审查摘要（仅只读宽容解析保留，新渲染不再写入）。 */
  lipSync?: LegacyPersistedLipSyncAudit;
  effectVerification?: EffectVerification;
  /** 交付前真实解码回看的结构化结论（含缺陷时段、指纹与未核项披露），向后兼容旧回执。 */
  deliveryQc?: DeliveryQcReport;
  /** 无付费提案的纯本地自动剪片交付 QC 接续状态（与 director_continuations 共享同套状态机，不改表结构）。 */
  localQcContinuation?: Record<string, unknown>;
}

/** 结构化判定该回执是否为“恢复时缺失/损坏/错配原终剪旁路收据”的待核回执（绝不解析中文警告文本）。 */
export function isUnverifiedRecoveryQcReceipt(
  receipt: FinishingQcReceipt | null | undefined,
): boolean {
  return receipt?.recoveryEvidence?.status === "unverified_missing_sidecar";
}

function isMatchingFps(facts: Pick<VideoFileFacts, "nominalFrameRate" | "frameRate">, target: number): boolean {
  return facts.nominalFrameRate !== null && Math.abs(facts.nominalFrameRate - target) < 0.05
    && facts.frameRate !== null && Math.abs(facts.frameRate - target) <= 0.5;
}

function totalIntervalMs(intervals: readonly SignalInterval[]): number {
  return intervals.reduce((sum, item) => sum + item.durationMs, 0);
}

/**
 * 终剪技术检查（复用本机 FFmpeg/ffprobe）：
 * 1) 完整解码检查（-xerror，不把文件头当可用）；
 * 2) 手机播放与 faststart（H.264 yuv420p + AAC + moov 位于 mdat 之前）；
 * 3) 真实分辨率/无残留旋转、帧率、时长与音画同步、预期声轨；
 * 4) 黑帧/长静音异常采集（默认分级为 warning 避免误杀暗场/静音原片，可按需开启严格阻断）；
 * 5) 字幕时间/安全区越界、软字幕流存在性及数据字卡不挡字幕校验。
 */
export async function inspectFinalCut(
  filePath: string,
  expectation: FinalCutExpectation,
  options: FinalCutQcOptions = {},
): Promise<FinalCutQcReport> {
  const checkedAt = new Date().toISOString();
  const blockingIssues: FinalCutQcIssue[] = [];
  const warnings: FinalCutQcIssue[] = [];
  const pushIssue = (code: FinalCutQcIssueCode, severity: "blocking" | "warning", message: string) => {
    const issue: FinalCutQcIssue = { code, severity, message };
    if (severity === "blocking") blockingIssues.push(issue);
    else warnings.push(issue);
  };

  let facts: VideoFileFacts | null = null;
  try {
    facts = await probeVideoFile(filePath, options.ffprobePath, options.signal);
  } catch (error) {
    if (options.signal?.aborted) throw error;
    const message = error instanceof Error ? error.message : String(error);
    pushIssue("DECODE_FAILED", "blocking", `成片探测失败：${message}`);
    return {
      ok: false,
      checkedAt,
      facts: null,
      faststart: null,
      blackIntervals: [],
      silenceIntervals: [],
      silentRatio: 0,
      allSilent: false,
      subtitleReport: null,
      placedDataCards: [],
      blockingIssues,
      warnings,
    };
  }

  // 1) 移动端 MP4 faststart 盒序检查（moov 必须在 mdat 之前）。
  let faststart: Mp4FaststartFacts | null = null;
  try {
    faststart = await inspectMp4Faststart(filePath);
    if (!faststart.validMp4 || !faststart.faststart) {
      pushIssue(
        "FASTSTART_MISSING",
        "blocking",
        `成片未满足移动端 faststart 封装要求（moov=${faststart.moovOffset ?? "缺失"}，mdat=${faststart.mdatOffset ?? "缺失"}）。`,
      );
    }
  } catch (error) {
    pushIssue("FASTSTART_MISSING", "blocking", `无法检查 MP4 faststart 结构：${error instanceof Error ? error.message : String(error)}`);
  }

  // 2) 真实分辨率、旋转与手机编解码兼容性检查。
  const displayW = facts.displayWidth ?? facts.width;
  const displayH = facts.displayHeight ?? facts.height;
  if (displayW !== expectation.width || displayH !== expectation.height || facts.width !== expectation.width || facts.height !== expectation.height) {
    pushIssue(
      "RESOLUTION_MISMATCH",
      "blocking",
      `成片真实分辨率 ${displayW}×${displayH}（存储 ${facts.width}×${facts.height}）与要求 ${expectation.width}×${expectation.height} 不符。`,
    );
  }
  if (!isMatchingFps(facts, expectation.fps)) {
    pushIssue(
      "FPS_MISMATCH",
      "blocking",
      `成片帧率 ${facts.frameRate?.toFixed(2) ?? "未知"} fps 与要求 ${expectation.fps} fps 不符。`,
    );
  }
  const allowedAudioCodecs = expectation.allowedAudioCodecs ?? ["aac"];
  const audioCodecAllowed = !facts.hasAudio
    || (allowedAudioCodecs.includes("aac") && Boolean(facts.aacPreview))
    || (allowedAudioCodecs.includes("alac") && facts.audioCodec === "alac");
  if (facts.mimeType !== "video/mp4" || !facts.h264Preview || !audioCodecAllowed) {
    pushIssue(
      "CODEC_MOBILE_INCOMPATIBLE",
      "blocking",
      `成片编解码不满足手机通用播放要求（容器=${facts.mimeType}，视频=${facts.videoCodec ?? "未知"}，yuv420p=${Boolean(facts.h264Preview)}，音频=${facts.audioCodec ?? "无"}）。`,
    );
  } else if (facts.hasAudio && facts.audioCodec === "alac" && allowedAudioCodecs.includes("alac")) {
    pushIssue(
      "LOSSLESS_ALAC_AUDIO",
      "warning",
      "成片采用 48kHz 无损 ALAC（Hi-Res）音轨，适合 B站音乐区投稿与桌面高保真播放；如需全移动端浏览器通用直播可改用 320k AAC。",
    );
  }

  // 3) 预期声轨、采样规格、时长与音画同步检查。
  if (expectation.expectAudio && !facts.hasAudio) {
    pushIssue("EXPECTED_AUDIO_MISSING", "blocking", "成片缺少预期的声音轨道。");
  } else if (!expectation.expectAudio && facts.hasAudio) {
    pushIssue("UNEXPECTED_AUDIO_STREAM", "blocking", "无声合成成片中出现了多余的声音轨道。");
  }
  if (facts.hasAudio && expectation.expectAudio) {
    if (expectation.expectedAudioSampleRate !== undefined && facts.audioSampleRate !== expectation.expectedAudioSampleRate) {
      pushIssue(
        "AUDIO_SPEC_MISMATCH",
        "blocking",
        `音频采样率 ${facts.audioSampleRate ?? "未知"} Hz 与预期 ${expectation.expectedAudioSampleRate} Hz 不符。`,
      );
    }
    if (expectation.expectedAudioChannels !== undefined && facts.audioChannels !== expectation.expectedAudioChannels) {
      pushIssue(
        "AUDIO_SPEC_MISMATCH",
        "blocking",
        `音频声道数 ${facts.audioChannels ?? "未知"} 与预期 ${expectation.expectedAudioChannels} 不符。`,
      );
    }
  }

  const targetMs = expectation.expectedDurationMs;
  if (expectation.exactCutClock) {
    const expectedFrames = frame(targetMs, expectation.fps);
    const frameToleranceMs = Math.ceil(500 / expectation.fps);
    if (facts.frameCount !== expectedFrames || Math.abs(facts.videoDurationMs - targetMs) > frameToleranceMs) {
      pushIssue(
        "DURATION_MISMATCH",
        "blocking",
        `画面 ${facts.frameCount ?? "?"} 帧（${facts.videoDurationMs} ms）与目标 ${expectedFrames} 帧（${targetMs} ms）不符。`,
      );
    }
    const audioToleranceMs = expectation.audioStreamCopied ? 80 : 1;
    if (expectation.expectAudio && (facts.audioDurationMs === undefined || Math.abs(facts.audioDurationMs - targetMs) > audioToleranceMs)) {
      pushIssue(
        "AV_SYNC_DRIFT",
        "blocking",
        `音轨时长 ${facts.audioDurationMs ?? "未知"} ms 与目标 ${targetMs} ms 存在音画偏差。`,
      );
    }
  } else {
    const toleranceMs = expectation.durationToleranceMs ?? (Math.ceil(1000 / expectation.fps) + (expectation.expectAudio ? 40 : 0));
    if (Math.abs(facts.durationMs - targetMs) > toleranceMs) {
      pushIssue(
        "DURATION_MISMATCH",
        "blocking",
        `成片时长 ${facts.durationMs} ms 与预期 ${targetMs} ms 偏差超过容差 ${toleranceMs} ms。`,
      );
    }
    if (expectation.expectAudio && facts.audioDurationMs !== undefined) {
      const avDriftMs = Math.abs(facts.audioDurationMs - facts.videoDurationMs);
      if (avDriftMs > Math.max(80, toleranceMs)) {
        pushIssue(
          "AV_SYNC_DRIFT",
          "blocking",
          `音轨（${facts.audioDurationMs} ms）与画轨（${facts.videoDurationMs} ms）时长偏差达 ${avDriftMs} ms。`,
        );
      }
    }
  }

  // 4) 单遍 FFmpeg 全量解码校验（-xerror）并同步采集黑帧与静音信号。
  let blackIntervals: SignalInterval[] = [];
  let silenceIntervals: SignalInterval[] = [];
  try {
    const signals = await inspectMediaSignals(filePath, facts.videoDurationMs, {
      ...(options.ffmpegPath ? { ffmpegPath: options.ffmpegPath } : {}),
      hasAudio: facts.hasAudio,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    blackIntervals = signals.blackIntervals;
    silenceIntervals = signals.silenceIntervals;
  } catch (error) {
    if (options.signal?.aborted) throw error;
    const message = error instanceof InvalidVideoFile ? error.message : (error instanceof Error ? error.message : String(error));
    pushIssue("DECODE_FAILED", "blocking", `成片完整解码校验失败：${message}`);
  }

  // 黑帧诊断：仅对达到阈值的连续黑帧告警，默认不阻断刻意暗场/纯黑素材，显式 failOnBlack 时阻断。
  const blackWarnMs = options.blackWarnMs ?? 500;
  const notableBlack = blackIntervals.filter(b => b.durationMs >= blackWarnMs);
  if (notableBlack.length > 0) {
    const spans = notableBlack.slice(0, 3).map(b => `${(b.startMs / 1000).toFixed(1)}–${(b.endMs / 1000).toFixed(1)}s`).join("、");
    pushIssue(
      "BLACK_FRAMES",
      options.failOnBlack ? "blocking" : "warning",
      `检测到 ${notableBlack.length} 段连续黑帧（${spans}${notableBlack.length > 3 ? "等" : ""}），请核对画面衔接。`,
    );
  }

  // 静音诊断：只在预期存在可听声音时分析静音比例，避免无声/静音方案触发假告警。
  const silentMs = totalIntervalMs(silenceIntervals);
  const audioTotalMs = Math.max(1, facts.audioDurationMs ?? facts.videoDurationMs);
  const silentRatio = facts.hasAudio ? Math.min(1, Number((silentMs / audioTotalMs).toFixed(3))) : 1;
  const allSilent = facts.hasAudio && silentRatio >= 0.98;
  if (facts.hasAudio && expectation.expectAudibleAudio) {
    if (allSilent) {
      pushIssue(
        "ALL_SILENT_AUDIO",
        options.failOnAllSilent ? "blocking" : "warning",
        "成片包含声音轨但全程接近静音，请核对原素材声轨或混音音量。",
      );
    } else {
      const longSilenceWarnMs = options.longSilenceWarnMs ?? 3500;
      const longGaps = silenceIntervals.filter(s => s.durationMs >= longSilenceWarnMs);
      if (longGaps.length > 0) {
        const spans = longGaps.slice(0, 2).map(s => `${(s.startMs / 1000).toFixed(1)}–${(s.endMs / 1000).toFixed(1)}s`).join("、");
        pushIssue("LONG_SILENCE_GAP", "warning", `检测到较长静音空档（${spans}），建议确认是否为刻意留白。`);
      }
    }
  }

  // 5) 字幕越界、安全区布局与软字幕轨核实。
  let subtitleReport: SubtitleLayoutReport | null = null;
  let subtitleBox: SubtitleSafeBox | undefined;
  if (expectation.subtitles) {
    const { mode, style, layout, cues } = expectation.subtitles;
    subtitleReport = inspectSubtitleLayout(cues, style, layout, expectation.width, expectation.height, targetMs);
    subtitleBox = subtitleReport.safeBox;
    for (const issue of subtitleReport.issues) {
      pushIssue("SUBTITLE_OUT_OF_BOUNDS", "blocking", issue.message);
    }
    if (mode === "soft" && (facts.subtitleStreamCount ?? 0) < 1) {
      pushIssue("SUBTITLE_STREAM_MISSING", "blocking", "已选择软字幕封装，但成片 MP4 中未检测到字幕轨道。");
    }
    if (expectation.subtitles.referenceText) {
      const refTokens = extractCanonicalNumbers(expectation.subtitles.referenceText);
      if (refTokens.length > 0) {
        const refSet = new Set(refTokens.map(t => t.canonical));
        const refVals = new Set(refTokens.map(t => t.numericValue));
        for (const cue of cues) {
          const cueNums = extractCanonicalNumbers(cue.text);
          const mismatched = cueNums.filter(n => !refSet.has(n.canonical) && !refVals.has(n.numericValue));
          if (mismatched.length > 0) {
            pushIssue(
              "SUBTITLE_NUMBER_MISMATCH",
              "warning",
              `字幕 ${(cue.startMs / 1000).toFixed(1)}–${(cue.endMs / 1000).toFixed(1)}s 出现与原稿不一致的数字（${mismatched.map(m => m.canonical).join("、")}）。`,
            );
          }
        }
      }
    }
  }

  // 6) 数据字卡边界及与字幕安全区不重叠校验。
  let placedDataCards: PlacedDataCard[] = [];
  if (expectation.dataCards?.length) {
    try {
      const effectiveSubBox = subtitleBox ?? (
        expectation.subtitles
          ? computeSubtitleSafeBox(expectation.subtitles.style, expectation.subtitles.layout, expectation.width, expectation.height)
          : undefined
      );
      placedDataCards = resolveDataCardLayout(
        expectation.dataCards,
        expectation.width,
        expectation.height,
        targetMs,
        expectation.fps,
        effectiveSubBox,
      );
    } catch (error) {
      pushIssue("DATA_CARD_INVALID", "blocking", error instanceof Error ? error.message : String(error));
    }
  }

  // 7) 音轨码流复制回退时必须显式记录非阻断披露，禁止静默忽略 audioProtection。
  if (expectation.audioMode === "reencoded_fallback" && expectation.audioFallbackReason) {
    pushIssue(
      "AUDIO_STREAM_COPY_FALLBACK",
      "warning",
      `已请求保护原音轨码流，但${expectation.audioFallbackReason}，已回退为 48kHz 立体声重编码。`,
    );
  }

  return {
    ok: blockingIssues.length === 0,
    checkedAt,
    facts,
    faststart,
    blackIntervals,
    silenceIntervals,
    silentRatio,
    allSilent,
    subtitleReport,
    placedDataCards,
    blockingIssues,
    warnings,
    ...(expectation.audioMode ? { audioMode: expectation.audioMode } : {}),
    ...(expectation.audioFallbackReason ? { audioFallbackReason: expectation.audioFallbackReason } : {}),
  };
}

/** 序列化紧凑质检回执供写入 production_attempt_outputs.detail，与 edge-speech 复用同列不改表。 */
export function serializeFinishingQcReceipt(report: FinalCutQcReport): string {
  const receipt: FinishingQcReceipt = {
    kind: "finishing_qc",
    ok: report.ok,
    checkedAt: report.checkedAt,
    width: report.facts ? (report.facts.displayWidth ?? report.facts.width) : null,
    height: report.facts ? (report.facts.displayHeight ?? report.facts.height) : null,
    fps: report.facts?.frameRate ?? null,
    ...(report.facts?.frameCount !== undefined ? { frameCount: report.facts.frameCount } : {}),
    durationMs: report.facts?.videoDurationMs ?? null,
    hasAudio: Boolean(report.facts?.hasAudio),
    faststart: Boolean(report.faststart?.faststart),
    blackCount: report.blackIntervals.length,
    silentRatio: report.silentRatio,
    ...(report.audioMode ? { audioMode: report.audioMode } : {}),
    ...(report.audioFallbackReason ? { audioFallbackReason: report.audioFallbackReason } : {}),
    warningCodes: report.warnings.map(item => item.code),
    blockingCodes: report.blockingIssues.map(item => item.code),
    warnings: report.warnings.map(item => item.message),
  };
  return JSON.stringify(receipt);
}

/** 将运行期产生的附加告警去重追加进终剪回执 JSON。 */
export function appendFinishingQcWarnings(
  receiptJson: string,
  extraWarnings: readonly string[],
): string {
  if (extraWarnings.length === 0) return receiptJson;
  try {
    const parsed = JSON.parse(receiptJson) as FinishingQcReceipt;
    const existing = Array.isArray(parsed.warnings) ? parsed.warnings : [];
    const seen = new Set(existing);
    const next = [...existing];
    for (const w of extraWarnings) {
      if (w && !seen.has(w)) {
        seen.add(w);
        next.push(w);
      }
    }
    parsed.warnings = next;
    return JSON.stringify(parsed);
  } catch {
    return receiptJson;
  }
}

/** 供 production-worker 从 attemptOutput(db, attemptId).detail 读取终剪质检回执。 */
export function parseFinishingQcReceipt(detail: string | null | undefined): FinishingQcReceipt | null {
  if (!detail) return null;
  try {
    const parsed = JSON.parse(detail) as Partial<FinishingQcReceipt>;
    if (parsed.kind !== "finishing_qc" || typeof parsed.ok !== "boolean") return null;
    if (parsed.effectVerification !== undefined && !validEffectVerification(parsed.effectVerification, parsed.frameCount)) return null;
    return parsed as FinishingQcReceipt;
  } catch {
    return null;
  }
}

/** 将真实解码交付质检报告合并进既有 FinishingQcReceipt（保留真实实测字段，绝不伪造 faststart/silentRatio；新阻断项必同步降级 ok=false；恢复缺失原证据时允许补测可补物理项但绝不洗白 ok 或原证据缺失）。 */
export function mergeDeliveryQcIntoReceipt(
  base: FinishingQcReceipt | null,
  deliveryQc: DeliveryQcReport,
  measuredFallback?: {
    width: number | null;
    height: number | null;
    fps: number | null;
    frameCount?: number | null;
    durationMs: number | null;
    hasAudio: boolean;
    faststart: boolean;
    silentRatio: number;
    blackCount?: number;
    warningCodes?: FinalCutQcIssueCode[];
    blockingCodes?: FinalCutQcIssueCode[];
    warnings?: string[];
    unverifiedEvidence?: FinishingQcUnverifiedEvidenceKind[];
  },
): string {
  const existingWarnings = base?.warnings ?? [];
  const warningSet = new Set(existingWarnings);
  const mergedWarnings = [...existingWarnings];
  const pushWarning = (text: string) => {
    if (!text || warningSet.has(text)) return;
    warningSet.add(text);
    mergedWarnings.push(text);
  };
  for (const text of measuredFallback?.warnings ?? []) pushWarning(text);
  for (const defect of deliveryQc.defects) pushWarning(defect.message);

  const mergeCodes = (
    existing: readonly FinalCutQcIssueCode[] | undefined,
    added: readonly FinalCutQcIssueCode[] | undefined,
  ): FinalCutQcIssueCode[] => [...new Set([...(existing ?? []), ...(added ?? [])])];

  const unverifiedRecovery = isUnverifiedRecoveryQcReceipt(base);
  const hasNewBlocking = deliveryQc.actionableDefects.some(d => d.severity === "blocking")
    || (measuredFallback?.blockingCodes?.length ?? 0) > 0;
  const baseOk = unverifiedRecovery
    ? false
    : (base ? base.ok : Boolean(measuredFallback?.faststart));
  const effectiveOk = baseOk && !hasNewBlocking;

  let receipt: FinishingQcReceipt;
  if (base && unverifiedRecovery) {
    const prevRecovery = base.recoveryEvidence!;
    receipt = {
      ...base,
      ok: false,
      checkedAt: deliveryQc.checkedAt,
      width: measuredFallback ? measuredFallback.width : base.width,
      height: measuredFallback ? measuredFallback.height : base.height,
      fps: measuredFallback ? measuredFallback.fps : base.fps,
      ...(measuredFallback?.frameCount !== undefined ? { frameCount: measuredFallback.frameCount } : {}),
      durationMs: measuredFallback ? measuredFallback.durationMs : base.durationMs,
      hasAudio: measuredFallback ? measuredFallback.hasAudio : base.hasAudio,
      faststart: measuredFallback ? measuredFallback.faststart : base.faststart,
      blackCount: measuredFallback?.blackCount ?? base.blackCount,
      silentRatio: measuredFallback ? measuredFallback.silentRatio : base.silentRatio,
      warningCodes: mergeCodes(base.warningCodes, measuredFallback?.warningCodes),
      blockingCodes: mergeCodes(base.blockingCodes, measuredFallback?.blockingCodes),
      warnings: mergedWarnings,
      recoveryEvidence: {
        ...prevRecovery,
        basicSignalsRemeasured: Boolean(measuredFallback) || Boolean(prevRecovery.basicSignalsRemeasured),
        ...(measuredFallback?.unverifiedEvidence
          ? { unverifiedEvidence: [...new Set(measuredFallback.unverifiedEvidence)] }
          : {}),
      },
      deliveryQc,
    };
  } else if (base) {
    receipt = {
      ...base,
      ok: effectiveOk,
      warnings: mergedWarnings,
      deliveryQc,
    };
  } else {
    receipt = {
      kind: "finishing_qc",
      ok: effectiveOk,
      checkedAt: deliveryQc.checkedAt,
      width: measuredFallback?.width ?? null,
      height: measuredFallback?.height ?? null,
      fps: measuredFallback?.fps ?? null,
      ...(measuredFallback?.frameCount !== undefined ? { frameCount: measuredFallback.frameCount } : {}),
      durationMs: measuredFallback?.durationMs ?? deliveryQc.durationMs,
      hasAudio: measuredFallback?.hasAudio ?? false,
      // 无基础回执且未实测时绝不伪造 faststart=true 或 silentRatio=0；缺失按保守未证实落库。
      faststart: measuredFallback ? measuredFallback.faststart : false,
      blackCount: measuredFallback?.blackCount ?? deliveryQc.defects.filter(d => d.code === "black_frame").length,
      silentRatio: measuredFallback ? measuredFallback.silentRatio : 1,
      warningCodes: mergeCodes(undefined, measuredFallback?.warningCodes),
      blockingCodes: mergeCodes(undefined, measuredFallback?.blockingCodes),
      warnings: mergedWarnings,
      deliveryQc,
    };
  }
  return JSON.stringify(receipt);
}

export const FINISHING_QC_SIDECAR_KIND = "finishing_qc_sidecar" as const;
export const FINISHING_QC_SIDECAR_FILE = "finishing-qc.json" as const;
const FINISHING_QC_SIDECAR_PART_FILE = "finishing-qc.json.part" as const;
const MAX_FINISHING_QC_SIDECAR_BYTES = 512 * 1024;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

export interface FinishingQcSidecarReceipt {
  kind: typeof FINISHING_QC_SIDECAR_KIND;
  attemptId: string;
  outputDigest: string;
  detail: string;
}

export type VerifiedFinishingQcSidecarResult =
  | { status: "verified"; detail: string; receipt: FinishingQcReceipt }
  | { status: "missing" | "invalid" | "mismatch"; reason: string };

const SIDECAR_MISSING_REASON =
  "恢复混剪成片时未找到终剪质检收据（可能来自历史版本或落盘前中断），配乐与终剪检查细节待核。";
const SIDECAR_INVALID_REASON =
  "恢复混剪成片时终剪质检收据已损坏或校验未通过，未采信原收据，配乐与终剪检查细节待核。";
const SIDECAR_ATTEMPT_MISMATCH_REASON =
  "恢复混剪成片时终剪质检收据归属尝试不匹配，未采信错配收据，配乐与终剪检查细节待核。";
const SIDECAR_DIGEST_MISMATCH_REASON =
  "恢复混剪成片时终剪质检收据与成片内容摘要不匹配，未采信错配收据，配乐与终剪检查细节待核。";

function isValidTrustedFinishingQcReceipt(receipt: FinishingQcReceipt): boolean {
  if (receipt.ok !== true) return false;
  if (receipt.recoveryEvidence !== undefined) return false;
  if (typeof receipt.checkedAt !== "string" || !receipt.checkedAt.trim()) return false;
  if (typeof receipt.hasAudio !== "boolean" || typeof receipt.faststart !== "boolean") return false;
  if (typeof receipt.blackCount !== "number" || !Number.isFinite(receipt.blackCount) || receipt.blackCount < 0) return false;
  if (typeof receipt.silentRatio !== "number" || !Number.isFinite(receipt.silentRatio) || receipt.silentRatio < 0 || receipt.silentRatio > 1) return false;
  if (!Array.isArray(receipt.warnings) || !receipt.warnings.every(item => typeof item === "string")) return false;
  if (!Array.isArray(receipt.warningCodes) || !receipt.warningCodes.every(item => typeof item === "string")) return false;
  if (!Array.isArray(receipt.blockingCodes) || !receipt.blockingCodes.every(item => typeof item === "string")) return false;
  if (receipt.lipSync !== undefined) {
    const lip = receipt.lipSync as unknown;
    if (lip !== null && (typeof lip !== "object" || Array.isArray(lip))) {
      return false;
    }
  }
  return true;
}

/** 构造保守的“待核”恢复回执（复用 FinishingQcReceipt 契约并显式标记结构化 recoveryEvidence，绝不伪造 ok/faststart/silentRatio）。 */
export function serializeUnverifiedRecoveryQcReceipt(
  facts: VideoFileFacts,
  checkedAt: string,
  reason: string,
): string {
  const receipt: FinishingQcReceipt = {
    kind: "finishing_qc",
    ok: false,
    checkedAt,
    width: facts.displayWidth ?? facts.width,
    height: facts.displayHeight ?? facts.height,
    fps: facts.frameRate,
    ...(facts.frameCount !== undefined ? { frameCount: facts.frameCount } : {}),
    durationMs: facts.videoDurationMs,
    hasAudio: facts.hasAudio,
    faststart: false,
    blackCount: 0,
    silentRatio: 1,
    warningCodes: [],
    blockingCodes: [],
    warnings: [reason],
    recoveryEvidence: {
      status: "unverified_missing_sidecar",
      reason,
      basicSignalsRemeasured: false,
      unverifiedEvidence: ["finishing_qc", "music"],
    },
  };
  return JSON.stringify(receipt);
}

/** 序列化与成片（attemptId + SHA-256 内容摘要）绑定的最小旁路终剪收据；detail 必须通过既有 parse 校验。 */
export function serializeFinishingQcSidecar(input: {
  attemptId: string;
  outputDigest: string;
  detail: string;
}): string {
  if (!input.attemptId.trim()) throw new Error("终剪质检旁路收据缺少 attemptId。");
  if (!SHA256_HEX_RE.test(input.outputDigest)) throw new Error("终剪质检旁路收据缺少合法 SHA-256 成片摘要。");
  const parsedDetail = parseFinishingQcReceipt(input.detail);
  if (!parsedDetail || !isValidTrustedFinishingQcReceipt(parsedDetail)) {
    throw new Error("终剪质检旁路收据 detail 未通过校验，拒绝落盘。");
  }
  const envelope: FinishingQcSidecarReceipt = {
    kind: FINISHING_QC_SIDECAR_KIND,
    attemptId: input.attemptId,
    outputDigest: input.outputDigest,
    detail: input.detail,
  };
  return JSON.stringify(envelope);
}

/** 严格解析并核验旁路终剪收据与目标成片（同 attempt + 同内容摘要）的绑定关系。 */
export function parseVerifiedFinishingQcSidecar(
  raw: string,
  expected: { attemptId: string; outputDigest: string },
): VerifiedFinishingQcSidecarResult {
  if (!expected.attemptId.trim() || !SHA256_HEX_RE.test(expected.outputDigest)) {
    return { status: "invalid", reason: SIDECAR_INVALID_REASON };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "invalid", reason: SIDECAR_INVALID_REASON };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "invalid", reason: SIDECAR_INVALID_REASON };
  }
  const rec = parsed as Partial<FinishingQcSidecarReceipt>;
  if (
    rec.kind !== FINISHING_QC_SIDECAR_KIND
    || typeof rec.attemptId !== "string"
    || !rec.attemptId.trim()
    || typeof rec.outputDigest !== "string"
    || !SHA256_HEX_RE.test(rec.outputDigest)
    || typeof rec.detail !== "string"
    || !rec.detail.trim()
  ) {
    return { status: "invalid", reason: SIDECAR_INVALID_REASON };
  }
  if (rec.attemptId !== expected.attemptId) {
    return { status: "mismatch", reason: SIDECAR_ATTEMPT_MISMATCH_REASON };
  }
  if (rec.outputDigest !== expected.outputDigest) {
    return { status: "mismatch", reason: SIDECAR_DIGEST_MISMATCH_REASON };
  }
  const receipt = parseFinishingQcReceipt(rec.detail);
  if (!receipt || !isValidTrustedFinishingQcReceipt(receipt)) {
    return { status: "invalid", reason: SIDECAR_INVALID_REASON };
  }
  return { status: "verified", detail: rec.detail, receipt };
}

/** 在受信任 attempt 目录内先写 .part 并 fsync，再原子 rename 为 finishing-qc.json 并同步目录；异常一律原样上抛。 */
export async function writeFinishingQcSidecar(
  attemptDir: string,
  input: { attemptId: string; outputDigest: string; detail: string },
): Promise<string> {
  const payload = serializeFinishingQcSidecar(input);
  const resolvedDir = path.resolve(attemptDir);
  const dirInfo = await lstat(resolvedDir);
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    throw new Error("终剪质检旁路收据目标目录不是受信任目录。");
  }
  const partPath = path.join(resolvedDir, FINISHING_QC_SIDECAR_PART_FILE);
  const finalPath = path.join(resolvedDir, FINISHING_QC_SIDECAR_FILE);
  const openFlags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0);
  await rm(partPath, { force: true });
  try {
    const handle = await open(partPath, openFlags, 0o600);
    try {
      await handle.writeFile(payload, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(partPath, finalPath);
    const dirHandle = await open(resolvedDir, fsConstants.O_RDONLY);
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
    return finalPath;
  } catch (error) {
    await rm(partPath, { force: true }).catch(() => {});
    throw error;
  }
}

/** 从受信任 attempt 目录读取并校验绑定当前成片的旁路收据；仅缺失/损坏/错配返回待核结果，其余 I/O 异常原样上抛。 */
export async function readVerifiedFinishingQcSidecar(
  attemptDir: string,
  expected: { attemptId: string; outputDigest: string },
): Promise<VerifiedFinishingQcSidecarResult> {
  const resolvedDir = path.resolve(attemptDir);
  const sidecarPath = path.join(resolvedDir, FINISHING_QC_SIDECAR_FILE);
  let info;
  try {
    info = await lstat(sidecarPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: "missing", reason: SIDECAR_MISSING_REASON };
    }
    throw error;
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    return { status: "invalid", reason: SIDECAR_INVALID_REASON };
  }
  if (info.size <= 0 || info.size > MAX_FINISHING_QC_SIDECAR_BYTES) {
    return { status: "invalid", reason: SIDECAR_INVALID_REASON };
  }
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle;
  try {
    handle = await open(sidecarPath, openFlags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { status: "missing", reason: SIDECAR_MISSING_REASON };
    if (code === "ELOOP" || code === "EISDIR") return { status: "invalid", reason: SIDECAR_INVALID_REASON };
    throw error;
  }
  try {
    const fdInfo = await handle.stat();
    if (!fdInfo.isFile() || fdInfo.size <= 0 || fdInfo.size > MAX_FINISHING_QC_SIDECAR_BYTES) {
      return { status: "invalid", reason: SIDECAR_INVALID_REASON };
    }
    const raw = await handle.readFile("utf8");
    return parseVerifiedFinishingQcSidecar(raw, expected);
  } finally {
    await handle.close();
  }
}
