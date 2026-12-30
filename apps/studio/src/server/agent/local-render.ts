import { musicFilters } from "./music-timeline.js";
import {
  planMixedRenderInputs,
  planMixedRenderStrategy,
  planStagedAssemblyInputs,
} from "./mixed-input-plan.js";
import {
  buildMixedVideoRunFilter,
  cleanOrphanStageCacheRoot,
  disposeStageChunkSnapshot,
  renderMixedVideoStageChunks,
  StageChunkCachePool,
  type MixedVideoRunSpec,
  type StageChunkSnapshot,
} from "./mixed-stage-render.js";
import { inspectMixedMusicOutput } from "./music-qc.js";
import { attachEffectWitness, verifyRenderedEffects } from "./qc/effect-verification.js";
import { cutClock, frame } from "./cut-clock.js";
import { buildVisualNormalizeFilter } from "./visual-normalize.js";
import { isFramingPreset } from "../../shared/agent/edit-assembly.js";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import {
  buildPodcastShownotes,
  computeSubtitleSafeBox,
  inspectSubtitleLayout,
  type PodcastChapterInput,
  type PodcastShownotesOutput,
  subtitleAss,
  subtitleText,
  type CutParameters,
  type SubtitleSafeBox,
} from "./subtitle-track.js";
import { renderedCues } from "./subtitle-service.js";
import {
  buildDataCardOverlayFilters,
  renderDataCardImages,
  resolveDataCardLayout,
} from "./finishing-cards.js";
import { buildSidechainHoldControlFilters, resolveAudioMixConfig } from "./finishing-rhythm.js";
import {
  inspectFinalCut,
  parseFinishingQcReceipt,
  readVerifiedFinishingQcSidecar,
  serializeFinishingQcReceipt,
  serializeUnverifiedRecoveryQcReceipt,
  writeFinishingQcSidecar,
  type FinalCutExpectation,
  type FinishingAudioMode,
} from "./finishing-qc.js";
import {
  buildFrameWindowEnableExpr,
  buildVisualPatchOverlayFilters,
  clipCuesToWindows,
  collectVisualPatchSlots,
  MIN_PATCH_BOX_PX,
  type PrecomputedTrackedImageOverlay,
  validateSubtitleWindows,
  validateTimeAnchors,
  validateVisualPatches,
} from "./finishing-transforms.js";
import { appendFinishingQcWarnings } from "./finishing-qc.js";
import { prepareTrackedImagePatchOverlay, summarizePartialTrackLoss, type PreparedTrackedOverlay } from "./region-tracker.js";
import { cleanOrphanEffectCacheRoot, RenderEffectPool, RenderEffects } from "./local-render-effects.js";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { withAttemptFiles } from "./media-port-support.js";
import path from "node:path";
import type { MediaExecutionPort, SubmitPermit } from "../../shared/agent/ports.js";
import type { AudioPodcastParameters, CodeProjectParameters, CreativeProjectContent, EditRange, ExecutionInput, ExecutionObservation, FramingPreset, MediaContent, MixedConcatSegments, OperationSpec, RecoveryQuery, RenderFitMode, RenderParameters, StillMotion, SubtitleCue, SubtitleLayout, SubtitleStyle } from "../../shared/agent/generated/contracts.js";
import type { AgentDatabase } from "./db.js";
import { AgentError } from "./errors.js";
import type { ProductionBlobs } from "./production-blobs.js";
import type { CreativeRunner } from "./creative-runner.js";
import { assertCreativeFileFits, codeProjectInputPath } from "./creative-runner.js";
import {
  mergeAttemptAdditionalOutputsDetail,
  parseAttemptAdditionalOutputs,
  type AttemptAdditionalOutputRecord,
} from "./flow-browser-media.js";
import { consumeSubmitPermit } from "./submit-permit.js";
import { attemptOutput, operationsFor, recordAttemptOutput, runRow, snapshotFor } from "./production-store.js";
import { resolveCanonicalRenderOperation } from "./run-output-locator.js";
import {
  InvalidAudioOutput, InvalidImageFile, InvalidVideoFile, probeAudioOutputFile,
  probeImageFile, probeVideoFile, type AudioOutputFacts, type ImageFileFacts, type VideoFileFacts,
} from "./media-probe.js";
import { canonicalJson, digestOf, type AgentClock } from "./util.js";
import {
  formatFfmpegMemoryGuardFailure,
  formatFfmpegMemoryGuardUserMessage,
  parseFfmpegMemoryGuardReceipt,
  serializeFfmpegMemoryGuardReceipt,
  startFfmpegMemoryGuard,
  type FfmpegMemoryCriticalEvent,
  type FfmpegMemoryGuardConfig,
  type FfmpegMemoryGuardHandle,
} from "./ffmpeg-memory-guard.js";

export function isMatchingFrameRate(facts: Pick<VideoFileFacts, "nominalFrameRate" | "frameRate">, target: number): boolean {
  return facts.nominalFrameRate !== null && Math.abs(facts.nominalFrameRate - target) < 0.05
    && facts.frameRate !== null && Math.abs(facts.frameRate - target) <= 0.5;
}

function cutVisualRange(
  index: number,
  output: string,
  sourceMs: number,
  durationMs: number,
  parameters: CutParameters,
  style: { fitMode?: RenderFitMode; kenBurns?: StillMotion; framing?: FramingPreset; flipHorizontal?: boolean; frames: number },
) {
  const trim = `trim=start=${sourceMs / 1000}:end=${(sourceMs + durationMs) / 1000},setpts=PTS-${sourceMs}/1000/TB`;
  return buildVisualNormalizeFilter(`${index}:v:0`, output, trim, parameters, { ...style, durationMs });
}

function cutVisual(index: number, output: string, sourceMs: number, parameters: CutParameters, order: number, frames: number) {
  const segment = parameters.segments[order]!;
  return cutVisualRange(index, output, sourceMs, segment.durationMs, parameters, {
    ...(segment.fitMode ? { fitMode: segment.fitMode } : {}),
    ...(segment.kind === "image" && segment.kenBurns ? { kenBurns: segment.kenBurns } : {}),
    ...(segment.kind === "video" && "framing" in segment && segment.framing ? { framing: segment.framing } : {}),
    frames,
  });
}

// 真实本地 ordered_concat：受控 argv 调 FFmpeg，按输入原顺序机械归一为冻结输出规格。
// submit 在后台异步等待子进程退出（占用 worker 本地并发名额）；先原子落盘再写效果收据。
// 退出/成品收据缺失即视为没有退出证据：保持 unknown 并跨重启保留本地占用，不自动重新渲染。

const DEFAULT_RENDER_THREADS = 2;
const MAX_RENDER_THREADS = 16;

/**
 * 限定混剪 FFmpeg 滤镜与编码线程数（默认 2，贴合 2 CPU / 2 GiB 容器上限），
 * 防止多路 1080p 输入按宿主逻辑核默认并发开出大量解码/编码帧缓冲导致 OOM。
 */
export function resolveLocalRenderThreads(explicit?: number, env: Readonly<Record<string, string | undefined>> = process.env): number {
  if (typeof explicit === "number" && Number.isInteger(explicit) && explicit >= 1 && explicit <= MAX_RENDER_THREADS) {
    return explicit;
  }
  const raw = env.FRAME_FFMPEG_THREADS?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const parsed = Number.parseInt(raw, 10);
    if (parsed >= 1 && parsed <= MAX_RENDER_THREADS) return parsed;
  }
  return DEFAULT_RENDER_THREADS;
}

export interface LocalRenderOptions {
  /** 尝试工作目录（确定性位置：<workRoot>/<attemptId>/output.mp4）。 */
  workRoot: string;
  ffmpegPath?: string;
  ffprobePath?: string;
  /** 显式单次执行硬超时（毫秒）；省略时 Frame 本地 FFmpeg 仅在持续无真实进展时超时（默认 10 分钟），隔离代码工程仍沿用默认 10 分钟上限。 */
  timeoutMs?: number;
  /** 可选覆盖 FFmpeg 滤镜与编码线程数（1..16）；省略时读取 FRAME_FFMPEG_THREADS 或默认 2。 */
  ffmpegThreads?: number;
  /** 可选覆盖 Linux FFmpeg 内存危急守护配置（默认 Linux 自动启用、非 Linux 跳过）。 */
  memoryGuard?: FfmpegMemoryGuardConfig;
}

interface TrackedChild { child: ChildProcess; done: Promise<void>; markCancelled: () => void }

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const run = promisify(execFile);

interface VerifiedUpstreamCutVideo {
  fps: number;
  targetMs: number;
  totalFrames: number;
}

/** 核实视频流逐包时标严格恒定帧率且无缺帧，避免仅凭容器头放行 VFR。 */
async function hasConstantFrameRateVideoPackets(
  filePath: string,
  fps: number,
  expectedFrames: number,
  ffprobePath: string,
  signal?: AbortSignal,
): Promise<boolean> {
  let stdout: string;
  try {
    ({ stdout } = await run(
      ffprobePath,
      [
        "-v", "error",
        "-protocol_whitelist", "file,pipe",
        "-format_whitelist", "mov,matroska,webm",
        "-select_streams", "v:0",
        "-show_entries", "packet=pts_time,duration_time",
        "-of", "csv=p=0",
        filePath,
      ],
      { timeout: 30_000, maxBuffer: 4 * 1024 * 1024, ...(signal ? { signal } : {}) },
    ));
  } catch (error) {
    if (signal?.aborted) throw error;
    return false;
  }
  const lines = stdout.split(/\r?\n/).filter(line => line.length > 0);
  if (lines.length !== expectedFrames) return false;
  const expectedDur = 1 / fps;
  const ptsList: number[] = [];
  for (const line of lines) {
    const [ptsRaw, durRaw] = line.split(",");
    const pts = Number(ptsRaw);
    const dur = Number(durRaw);
    if (!Number.isFinite(pts) || !Number.isFinite(dur)) return false;
    if (Math.abs(dur - expectedDur) > 0.001) return false;
    ptsList.push(pts);
  }
  ptsList.sort((a, b) => a - b);
  for (let i = 0; i < expectedFrames; i++) {
    if (Math.abs(ptsList[i]! - i / fps) > 0.001) return false;
  }
  return true;
}

export interface FfmpegProgressSnapshot {
  bestFrame: number;
  bestOutTimeUs: number;
}

/** 解析 FFmpeg -progress 输出中的 out_time_us / out_time_ms / out_time（统一转为非负微秒）。 */
export function parseFfmpegOutTimeUs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "N/A") return null;
  if (/^\d+$/.test(trimmed)) {
    const us = Number(trimmed);
    return Number.isSafeInteger(us) ? us : null;
  }
  const hms = /^(\d+):([0-5]\d):([0-5]\d)(?:\.(\d+))?$/.exec(trimmed);
  if (!hms) return null;
  const hours = Number(hms[1]);
  const minutes = Number(hms[2]);
  const seconds = Number(hms[3]);
  const frac = (hms[4] ?? "").slice(0, 6).padEnd(6, "0");
  const us = (hours * 3600 + minutes * 60 + seconds) * 1_000_000 + Number(frac);
  return Number.isSafeInteger(us) ? us : null;
}

/**
 * 追踪 FFmpeg -progress pipe:1 的真实前向进展：
 * 仅当 frame 或 out_time 严格向前增长（且 > 0）时判定为有效进展；重复心跳、0 值、N/A 或 progress=continue 均不续命。
 */
export class FfmpegProgressTracker {
  private bestFrame = 0;
  private bestOutTimeUs = 0;
  private pending = "";

  feed(chunk: string): boolean {
    this.pending += chunk;
    if (this.pending.length > 8192 && !this.pending.includes("\n") && !this.pending.includes("\r")) {
      this.pending = this.pending.slice(-1024);
      return false;
    }
    const lines = this.pending.split(/\r?\n/);
    this.pending = lines.pop() ?? "";
    let advanced = false;
    for (const line of lines) {
      if (this.consumeLine(line)) advanced = true;
    }
    return advanced;
  }

  private consumeLine(line: string): boolean {
    const eq = line.indexOf("=");
    if (eq <= 0) return false;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key === "frame") {
      if (!/^\d+$/.test(value)) return false;
      const frame = Number(value);
      if (Number.isSafeInteger(frame) && frame > this.bestFrame) {
        this.bestFrame = frame;
        return true;
      }
      return false;
    }
    if (key === "out_time_us" || key === "out_time_ms" || key === "out_time") {
      const us = parseFfmpegOutTimeUs(value);
      if (us !== null && us > this.bestOutTimeUs) {
        this.bestOutTimeUs = us;
        return true;
      }
      return false;
    }
    return false;
  }

  snapshot(): FfmpegProgressSnapshot {
    return { bestFrame: this.bestFrame, bestOutTimeUs: this.bestOutTimeUs };
  }
}

export async function runMonitoredFfmpeg(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    signal?: AbortSignal;
    /** 显式总耗时上限（毫秒）；设置时保留硬总超时语义，不启用无限总时长。 */
    hardTimeoutMs?: number;
    /** 默认停滞超时门槛（毫秒）；仅在未设 hardTimeoutMs 时生效，有真实 frame/out_time 推进即重置。 */
    stallTimeoutMs?: number;
    /** 可选覆盖 Linux 内存危急守护配置（默认在 Linux 自动按 /proc 持续归因守护）。 */
    memoryGuard?: FfmpegMemoryGuardConfig;
    onSpawn?: (tracked: TrackedChild) => void;
  } = {},
): Promise<{ kind: "completed" } | { kind: "failed" | "terminated"; detail?: string; memoryGuardEvent?: FfmpegMemoryCriticalEvent }> {
  const argv = args.includes("-progress") ? args : ["-nostats", "-progress", "pipe:1", ...args];
  const child = spawn(command, argv, { cwd: options.cwd, stdio: ["ignore", "pipe", "pipe"] });
  let cancelledByCaller = false;
  let timedOutKind: "hard" | "stall" | null = null;
  let memoryGuardDetail: string | null = null;
  let memoryGuardEvent: FfmpegMemoryCriticalEvent | null = null;
  let stopKillTimer: NodeJS.Timeout | undefined;
  let guardKillTimer: NodeJS.Timeout | undefined;
  let watchdogTimer: NodeJS.Timeout | undefined;
  let memoryGuard: FfmpegMemoryGuardHandle | undefined;
  const tracker = new FfmpegProgressTracker();

  const clearWatchdog = () => {
    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      watchdogTimer = undefined;
    }
  };

  const stopMemoryGuard = () => {
    memoryGuard?.stop();
    if (guardKillTimer) {
      clearTimeout(guardKillTimer);
      guardKillTimer = undefined;
    }
  };

  const markCancelled = () => {
    cancelledByCaller = true;
    clearWatchdog();
    stopMemoryGuard();
  };

  const stop = () => {
    markCancelled();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    if (!stopKillTimer) {
      stopKillTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 5_000);
      stopKillTimer.unref();
    }
  };

  const hardTimeoutMs = options.hardTimeoutMs;
  const stallTimeoutMs = hardTimeoutMs === undefined ? (options.stallTimeoutMs ?? DEFAULT_TIMEOUT_MS) : undefined;

  const armWatchdog = (kind: "hard" | "stall", delayMs: number) => {
    clearWatchdog();
    if (cancelledByCaller || memoryGuardDetail !== null) return;
    // 检查真实退出态而非 child.killed（发送 SIGTERM 后 child.killed 即为 true，会导致超时 SIGKILL 失效）。
    watchdogTimer = setTimeout(() => {
      if (cancelledByCaller || memoryGuardDetail !== null) return;
      if (child.exitCode === null && child.signalCode === null) {
        timedOutKind = kind;
        stopMemoryGuard();
        child.kill("SIGKILL");
      }
    }, delayMs);
  };

  if (hardTimeoutMs !== undefined) {
    armWatchdog("hard", hardTimeoutMs);
  } else if (stallTimeoutMs !== undefined) {
    armWatchdog("stall", stallTimeoutMs);
  }

  if (typeof child.pid === "number") {
    memoryGuard = startFfmpegMemoryGuard(child.pid, event => {
      if (cancelledByCaller || timedOutKind !== null || memoryGuardDetail !== null) return;
      if (child.exitCode !== null || child.signalCode !== null) return;
      memoryGuardEvent = event;
      memoryGuardDetail = formatFfmpegMemoryGuardFailure(event);
      clearWatchdog();
      child.kill("SIGTERM");
      const graceMs = memoryGuard?.graceKillMs ?? 5_000;
      if (!guardKillTimer) {
        guardKillTimer = setTimeout(() => {
          guardKillTimer = undefined;
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }, graceMs);
        guardKillTimer.unref();
      }
    }, options.memoryGuard);
  }

  options.signal?.addEventListener("abort", stop, { once: true });
  let stderr = "";
  let spawnError: Error | null = null;
  child.stdout?.on("data", (chunk: Buffer) => {
    if (tracker.feed(chunk.toString("utf8")) && stallTimeoutMs !== undefined && !cancelledByCaller && !timedOutKind && memoryGuardDetail === null) {
      armWatchdog("stall", stallTimeoutMs);
    }
  });
  child.stderr?.on("data", (chunk: Buffer) => { if (stderr.length < 8192) stderr += chunk.toString("utf8"); });
  const done = new Promise<void>(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    child.once("exit", finish);
    child.once("error", error => {
      spawnError = error;
      finish();
    });
  });
  options.onSpawn?.({ child, done, markCancelled });
  if (options.signal?.aborted) stop();

  try {
    await done;
  } finally {
    clearWatchdog();
    stopMemoryGuard();
    if (stopKillTimer) clearTimeout(stopKillTimer);
    options.signal?.removeEventListener("abort", stop);
  }

  if (spawnError) {
    const err = spawnError as NodeJS.ErrnoException;
    return { kind: "failed", detail: `本地渲染进程启动失败（${err.code ?? "SPAWN_ERROR"}）：${err.message}` };
  }
  const exitCode = child.exitCode;
  const exitSignal = child.signalCode;
  if (exitCode === 0) return { kind: "completed" };
  // 用户主动取消（含 SIGTERM 或升级 SIGKILL）记 terminated；超时或内存危急守护终止归为 failed。
  const terminated = !timedOutKind && (cancelledByCaller || (!memoryGuardDetail && exitSignal === "SIGTERM"));
  if (!terminated && memoryGuardDetail) {
    return {
      kind: "failed",
      detail: memoryGuardDetail,
      ...(memoryGuardEvent ? { memoryGuardEvent } : {}),
    };
  }
  if (!terminated && timedOutKind === "stall") {
    const snap = tracker.snapshot();
    const waitLabel = stallTimeoutMs !== undefined && stallTimeoutMs >= 1000
      ? `${Math.round(stallTimeoutMs / 1000)} 秒`
      : `${stallTimeoutMs ?? DEFAULT_TIMEOUT_MS}ms`;
    return {
      kind: "failed",
      detail: `本地渲染持续 ${waitLabel}无真实进展（末次 frame=${snap.bestFrame}，out_time=${(snap.bestOutTimeUs / 1_000_000).toFixed(2)}s），已终止渲染进程。`,
    };
  }
  if (!terminated && timedOutKind === "hard") {
    const limitLabel = hardTimeoutMs !== undefined && hardTimeoutMs >= 1000
      ? `${Math.round(hardTimeoutMs / 1000)} 秒`
      : `${hardTimeoutMs ?? DEFAULT_TIMEOUT_MS}ms`;
    return {
      kind: "failed",
      detail: `本地渲染超过显式超时上限（${limitLabel}），已终止渲染进程。`,
    };
  }
  if (!terminated && stderr.includes("No such filter: 'ass'")) {
    return { kind: "failed", detail: "当前服务不支持烧录字幕。可改选软字幕后重新确认，或请管理员启用 FFmpeg 的 libass 支持。" };
  }
  const detail = `本地渲染进程退出异常（exit=${exitCode ?? "null"} signal=${exitSignal ?? "null"}）：${stderr.trim().slice(0, 400) || "无 stderr 输出"}。`;
  return { kind: terminated ? "terminated" : "failed", detail };
}

export interface AudioPodcastSegmentTiming {
  index: number;
  inputSlot: number;
  sourceStartMs: number;
  durationMs: number;
  pauseAfterMs: number;
  timelineStartMs: number;
  timelineEndMs: number;
  speaker?: string;
  chapterTitle?: string;
}

export interface AudioPodcastReceipt {
  targetLufs: number;
  sampleRate: 44100 | 48000;
  format: "mp3" | "wav";
  totalDurationMs: number;
  chapters: PodcastChapterInput[];
  segments: AudioPodcastSegmentTiming[];
  shownotes: PodcastShownotesOutput;
}

export function parseAudioPodcastReceipt(detail: string | null | undefined): AudioPodcastReceipt | null {
  if (!detail || typeof detail !== "string") return null;
  try {
    const parsed = JSON.parse(detail) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const candidate = (parsed as Record<string, unknown>).audioPodcast;
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
    const rec = candidate as Partial<AudioPodcastReceipt>;
    if (
      typeof rec.targetLufs !== "number"
      || (rec.sampleRate !== 44100 && rec.sampleRate !== 48000)
      || (rec.format !== "mp3" && rec.format !== "wav")
      || typeof rec.totalDurationMs !== "number"
      || !Array.isArray(rec.chapters)
      || !Array.isArray(rec.segments)
      || !rec.shownotes
      || typeof rec.shownotes.markdown !== "string"
      || typeof rec.shownotes.html !== "string"
    ) {
      return null;
    }
    return rec as AudioPodcastReceipt;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

export interface ImageSetAttemptCardRecord {
  ordinal: number;
  blobId: string;
  digest: string;
  mimeType: "image/png" | "image/jpeg";
}

/**
 * 按 1-based ordinal 封存套图每一张逻辑卡片输出，允许内容相同的两张卡片合法共享同一 blobId 而不被按 blobId 去重丢卡。
 */
export function serializeImageSetAttemptReceipt(
  persisted: ReadonlyArray<{ id: string; digest: string }>,
  mimeType: "image/png" | "image/jpeg",
): string {
  const imageSetOutputs: ImageSetAttemptCardRecord[] = persisted.map((item, idx) => ({
    ordinal: idx + 1,
    blobId: item.id,
    digest: item.digest,
    mimeType,
  }));
  const baseJson = canonicalJson({ imageSetOutputs });
  const additionalRecords: AttemptAdditionalOutputRecord[] = persisted.slice(1).map((item, idx) => ({
    blobId: item.id,
    digest: item.digest,
    mimeType,
    durationMs: null,
    ordinal: idx + 2,
  }));
  return additionalRecords.length > 0
    ? (mergeAttemptAdditionalOutputsDetail(baseJson, additionalRecords) ?? baseJson)
    : baseJson;
}

export function parseImageSetAttemptReceipt(detail: string | null | undefined): ImageSetAttemptCardRecord[] | null {
  if (!detail || typeof detail !== "string") return null;
  try {
    const parsed = JSON.parse(detail) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rawList = (parsed as Record<string, unknown>).imageSetOutputs;
    if (!Array.isArray(rawList) || rawList.length === 0) return null;
    const normalized: ImageSetAttemptCardRecord[] = [];
    const seenOrdinals = new Set<number>();
    for (const raw of rawList) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const entry = raw as Record<string, unknown>;
      const ordinal = entry.ordinal;
      const blobId = typeof entry.blobId === "string" ? entry.blobId.trim() : "";
      const digest = typeof entry.digest === "string" ? entry.digest.trim() : "";
      const mimeType = entry.mimeType;
      if (
        typeof ordinal !== "number"
        || !Number.isInteger(ordinal)
        || ordinal < 1
        || ordinal > 64
        || seenOrdinals.has(ordinal)
        || !blobId
        || !digest
        || (mimeType !== "image/png" && mimeType !== "image/jpeg")
      ) {
        return null;
      }
      seenOrdinals.add(ordinal);
      normalized.push({ ordinal, blobId, digest, mimeType });
    }
    normalized.sort((a, b) => a.ordinal - b.ordinal);
    for (let idx = 0; idx < normalized.length; idx++) {
      if (normalized[idx]!.ordinal !== idx + 1) return null;
    }
    return normalized;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

type SingleOutputCodeProjectParameters = Exclude<CodeProjectParameters, { expectedMediaKind: "image_set" }>;
type ImageSetCodeProjectParameters = Extract<CodeProjectParameters, { expectedMediaKind: "image_set" }>;

// code_project 成品的确定性文件名；执行、恢复与收据补齐共用同一映射。
function codeProjectOutputFile(parameters: SingleOutputCodeProjectParameters): string {
  if (parameters.expectedMediaKind === "image") return parameters.format === "png" ? "output.png" : "output.jpg";
  if (parameters.expectedMediaKind === "audio") return parameters.format === "wav" ? "output.wav" : "output.mp3";
  return "output.mp4";
}

function codeProjectImageSetFiles(parameters: ImageSetCodeProjectParameters): string[] {
  const ext = parameters.format === "png" ? "png" : "jpg";
  return parameters.outputPaths.map((_, index) => `card-${String(index + 1).padStart(2, "0")}.${ext}`);
}

// 装配时核实本地渲染能力：ffmpeg/ffprobe 可执行且 ffmpeg 带 libx264（ordered_concat）；
// AAC 编码器只影响 T6 narrated_concat 有声分支，缺失不阻断无声拼接。
export async function localRenderAvailability(
  ffmpegPath = "ffmpeg",
  ffprobePath = "ffprobe",
): Promise<{ available: boolean; probeAvailable: boolean; aacAvailable: boolean; reason: string }> {
  try {
    await run(ffprobePath, ["-version"], { timeout: 10_000, maxBuffer: 64 * 1024 });
  } catch {
    return { available: false, probeAvailable: false, aacAvailable: false, reason: `未找到可执行的 ffprobe（${ffprobePath}），本地拼接未启用。` };
  }
  try {
    const { stdout } = await run(ffmpegPath, ["-hide_banner", "-encoders"], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
    if (!/(^|\s)libx264(?=\s|$)/m.test(stdout)) return { available: false, probeAvailable: true, aacAvailable: false, reason: "ffmpeg 缺少 libx264 编码器，本地拼接未启用。" };
    if (!/(^|\s)aac(?=\s|$)/m.test(stdout)) return { available: true, probeAvailable: true, aacAvailable: false, reason: "ffmpeg 缺少 AAC 编码器，有声拼接未启用。" };
  } catch {
    return { available: false, probeAvailable: true, aacAvailable: false, reason: `未找到可执行的 ffmpeg（${ffmpegPath}），本地拼接未启用。` };
  }
  return { available: true, probeAvailable: true, aacAvailable: true, reason: "ffmpeg/ffprobe/libx264 已核实。" };
}

export class LocalRenderPort implements MediaExecutionPort {
  private readonly effectPool = new RenderEffectPool();
  private effectCacheInitialized?: Promise<void>;
  private readonly stageChunkCache = new StageChunkCachePool();
  private stageCacheInitialized?: Promise<void>;
  private readonly tracked = new Map<string, TrackedChild>();

  constructor(private readonly db: AgentDatabase, private readonly blobs: ProductionBlobs,
    private readonly clock: AgentClock, private readonly options: LocalRenderOptions,
    /** code_project 执行所需的隔离创作环境；缺省时该类操作如实失败。 */
    private readonly creative?: CreativeRunner) {}

  submit(input: ExecutionInput, permit: SubmitPermit, signal?: AbortSignal): Promise<ExecutionObservation> {
    return withAttemptFiles(this.db, this.options.workRoot, input.attemptId, () => this.render(input, permit, signal));
  }

  private async render(input: ExecutionInput, permit: SubmitPermit, signal?: AbortSignal): Promise<ExecutionObservation> {
    consumeSubmitPermit(permit, input.attemptId);
    const run = runRow(this.db, input.runId);
    if (input.operation.kind !== "render") throw new Error("本地端口只接受 render 操作。");
    const parameters = input.operation.parameters;
    if (parameters.assembly === "narrated_concat") return this.submitNarrated(input, run, parameters, signal);
    if (parameters.assembly === "timed_narrated_concat") return this.submitTimed(input, run, parameters, signal);
    if (parameters.assembly === "mixed_concat") {
      // 单调时钟按顺序切分，不把父步骤和子步骤重复累计；仅记录阶段和序号，不含路径与素材内容。
      const elapsedMs: Record<string, number> = {};
      let stage = "inputs";
      let since = performance.now();
      const begin = (next: string) => {
        const now = performance.now();
        elapsedMs[stage] = (elapsedMs[stage] ?? 0) + Math.round(now - since);
        since = now;
        stage = next;
      };
      try {
        return await this.submitMixed(input, run, parameters, begin, signal);
      } finally {
        begin("end");
        console.info(JSON.stringify({ event: "mixed_render_timing", attemptId: input.attemptId, elapsedMs }));
      }
    }
    if (parameters.assembly === "code_project") return this.submitCodeProject(input, run, parameters, signal);
    if (parameters.assembly === "audio_podcast") return this.submitAudioPodcast(input, run, parameters, signal);
    const filesBySlot = new Map<number, { path: string; facts: VideoFileFacts }>();
    const filesByDigest = new Map<string, { path: string; facts: VideoFileFacts }>();
    for (const resolved of input.resolvedInputs) {
      let file = filesByDigest.get(resolved.digest);
      if (!file) {
        const filePath = this.blobs.filePath(resolved.digest);
        let facts: VideoFileFacts;
        try { facts = await probeVideoFile(filePath, this.options.ffprobePath); }
        catch (error) {
          return this.terminal(input.attemptId, "failed", `渲染输入文件不可读：${error instanceof Error ? error.message : String(error)}`);
        }
        file = { path: filePath, facts };
        filesByDigest.set(resolved.digest, file);
      }
      filesBySlot.set(resolved.slot, file);
    }
    // 输入按 OperationSpec.inputs 的数组顺序进入 ffmpeg；不排序、不去重，[A,B,A] 保留三段。
    const ordered: { path: string; facts: VideoFileFacts }[] = [];
    for (let slot = 0; slot < input.operation.inputs.length; slot += 1) {
      const file = filesBySlot.get(slot);
      if (!file) return this.terminal(input.attemptId, "failed", `渲染输入槽位 ${slot} 缺失，未生成成片。`);
      ordered.push(file);
    }
    // 省略 audioMode 保持历史行为：输出无声（有声输入整条去原声）；preserve 按画面时段保留原声、无声段补等长静音。
    const preserveAudio = (parameters.audioMode ?? "none") === "preserve";
    const attemptDir = path.join(this.options.workRoot, input.attemptId);
    const temporary = path.join(attemptDir, "output.part");
    const finalFile = path.join(attemptDir, "output.mp4");
    const filter = ordered
      .map((_, index) => buildVisualNormalizeFilter(`${index}:v`, `v${index}`, "setpts=PTS-STARTPTS", parameters,
        parameters.visualStyles?.find(style => style.inputSlot === index)))
      .concat([`${ordered.map((_, index) => `[v${index}]`).join("")}concat=n=${ordered.length}:v=1:a=0[out]`]);
    if (preserveAudio) {
      // 每段声音对齐自己的画面：短音轨补静音、长音轨裁齐；不能独立 concat 后让下一镜声音提前。
      ordered.forEach((file, index) => {
        const seconds = (file.facts.videoDurationMs / 1000).toFixed(3);
        filter.push(file.facts.hasAudio
          ? `[${index}:a]asetpts=PTS-STARTPTS,aresample=32000,aformat=sample_fmts=fltp:channel_layouts=mono,apad=whole_dur=${seconds},atrim=duration=${seconds}[a${index}]`
          : `anullsrc=r=32000:cl=mono:d=${seconds},aformat=sample_fmts=fltp:channel_layouts=mono[a${index}]`);
      });
      filter.push(`${ordered.map((_, index) => `[a${index}]`).join("")}concat=n=${ordered.length}:v=0:a=1[aout]`);
    }
    const args = ["-y", "-hide_banner", "-loglevel", "error",
      ...ordered.map(file => ["-i", file.path]).flat(),
      "-filter_complex", filter.join(";"), "-map", "[out]",
      ...(preserveAudio ? ["-map", "[aout]", "-c:a", "aac", "-ar", "32000", "-ac", "1"] : ["-an"]),
      "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-movflags", "+faststart", "-f", "mp4", temporary];
    await mkdir(attemptDir, { recursive: true, mode: 0o700 });
    if (signal?.aborted) return this.terminal(input.attemptId, "cancelled", "本地渲染已停止。");
    const outcome = await this.runFfmpeg(input.attemptId, args, signal);
    if (outcome.kind !== "completed") {
      return this.terminal(input.attemptId, outcome.kind === "terminated" ? "cancelled" : "failed", outcome.detail ?? "本地渲染进程未成功结束。");
    }
    const expectedMs = ordered.reduce((sum, file) => sum + file.facts.videoDurationMs, 0);
    // 帧间隔容差；preserve 再加音频帧容差（与 narrated 分支同口径）。
    const toleranceMs = Math.ceil(((ordered.length + 1) * 1000) / parameters.fps) + (preserveAudio ? 40 : 0);
    const qc = await inspectFinalCut(temporary, {
      width: parameters.width,
      height: parameters.height,
      fps: parameters.fps,
      expectedDurationMs: expectedMs,
      durationToleranceMs: toleranceMs,
      expectAudio: preserveAudio,
      expectAudibleAudio: preserveAudio && ordered.some(file => file.facts.hasAudio),
      ...(preserveAudio ? { expectedAudioSampleRate: 32000, expectedAudioChannels: 1 } : {}),
    }, {
      ...(this.options.ffmpegPath ? { ffmpegPath: this.options.ffmpegPath } : {}),
      ...(this.options.ffprobePath ? { ffprobePath: this.options.ffprobePath } : {}),
      ...(signal ? { signal } : {}),
    });
    if (!qc.ok || !qc.facts) {
      return this.terminal(input.attemptId, "failed", `拼接输出终剪检查未通过：${qc.blockingIssues.map(issue => issue.message).join(" ")}`);
    }
    const outputFacts = qc.facts;
    await rename(temporary, finalFile);
    const blob = await this.blobs.persistFromFileAsync(run.owner_id, run.conversation_id, finalFile, "video/mp4", outputFacts.durationMs);
    this.db.transaction(() => recordAttemptOutput(this.db, this.clock(), input.attemptId,
      { blobId: blob.id, digest: blob.digest, exitKind: "completed", detail: serializeFinishingQcReceipt(qc) }))();
    return this.succeeded(input.attemptId, blob.id, blob.digest, "video/mp4", qc.warnings.map(item => item.message));
  }

  // §10 narrated_concat：画面按冻结顺序连接（按冻结画幅适配，原声一律丢弃），
  // 旁白从 0 播到尾不变速；成片=max(画面总时长,旁白时长)——画面短则停留尾帧，旁白短则补静音。
  private async submitNarrated(input: ExecutionInput, run: ReturnType<typeof runRow>,
    parameters: Extract<RenderParameters, { assembly: "narrated_concat" }>, signal?: AbortSignal): Promise<ExecutionObservation> {
    const byDigest = new Map<string, { path: string; facts: VideoFileFacts }>();
    const videosBySlot = new Map<number, { path: string; facts: VideoFileFacts }>();
    let narration: { path: string; durationMs: number } | null = null;
    for (const resolved of input.resolvedInputs) {
      if (resolved.slot === parameters.narrationInputSlot) {
        const filePath = this.blobs.filePath(resolved.digest);
        try { narration = { path: filePath, durationMs: (await probeAudioOutputFile(filePath)).durationMs }; }
        catch (error) {
          return this.terminal(input.attemptId, "failed", `旁白输入不可读：${error instanceof Error ? error.message : String(error)}`);
        }
        continue;
      }
      let file = byDigest.get(resolved.digest);
      if (!file) {
        const filePath = this.blobs.filePath(resolved.digest);
        try { file = { path: filePath, facts: await probeVideoFile(filePath, this.options.ffprobePath) }; }
        catch (error) {
          return this.terminal(input.attemptId, "failed", `视频画面输入不可读：${error instanceof Error ? error.message : String(error)}`);
        }
        byDigest.set(resolved.digest, file);
      }
      videosBySlot.set(resolved.slot, file);
    }
    if (!narration) return this.terminal(input.attemptId, "failed", "缺少旁白输入，未生成有声成片。");
    const ordered: { path: string; facts: VideoFileFacts }[] = [];
    for (const slot of parameters.videoInputSlots) {
      const file = videosBySlot.get(slot);
      if (!file) return this.terminal(input.attemptId, "failed", `缺少视频画面槽位 ${slot}，未生成有声成片。`);
      ordered.push(file);
    }
    const videoTotalMs = ordered.reduce((sum, file) => sum + file.facts.videoDurationMs, 0);
    const targetMs = Math.max(videoTotalMs, narration.durationMs);
    // 上游生成结果现在才有真实时长；prepare 的冻结能力上界不能代替这次文件事实。
    if (targetMs > 120_000) {
      return this.terminal(input.attemptId, "failed", "实际画面或旁白超过本配置 120s 上限；未裁剪，也未生成有声成片。");
    }
    const targetSeconds = targetMs / 1000;
    const videoPadSeconds = Math.max(0, (targetMs - videoTotalMs) / 1000);
    // 画面：保比例缩放并 pad（不拉伸竖画面），连接后按需停留尾帧；旁白：统一 32kHz 单声道并按需补静音。
    const filter = ordered
      .map((_, index) => buildVisualNormalizeFilter(`${index}:v`, `v${index}`, "setpts=PTS-STARTPTS", parameters,
        parameters.visualStyles?.find(style => style.inputSlot === parameters.videoInputSlots[index])))
      .concat([
        `${ordered.map((_, index) => `[v${index}]`).join("")}concat=n=${ordered.length}:v=1:a=0[vcat]`,
        `[vcat]tpad=stop_mode=clone:stop_duration=${videoPadSeconds}[vout]`,
        `[${ordered.length}:a]aresample=32000,aformat=sample_fmts=fltp:channel_layouts=mono,apad=whole_dur=${targetSeconds}[aout]`,
      ]).join(";");
    const attemptDir = path.join(this.options.workRoot, input.attemptId);
    const temporary = path.join(attemptDir, "output.part");
    const finalFile = path.join(attemptDir, "output.mp4");
    const args = ["-y", "-hide_banner", "-loglevel", "error",
      ...ordered.map(file => ["-i", file.path]).flat(), "-i", narration!.path,
      "-filter_complex", filter, "-map", "[vout]", "-map", "[aout]",
      "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-c:a", "aac", "-ar", "32000", "-ac", "1",
      "-movflags", "+faststart", "-t", String(targetSeconds), "-f", "mp4", temporary];
    await mkdir(attemptDir, { recursive: true, mode: 0o700 });
    if (signal?.aborted) return this.terminal(input.attemptId, "cancelled", "本地渲染已停止。");
    const outcome = await this.runFfmpeg(input.attemptId, args, signal);
    if (outcome.kind !== "completed") {
      return this.terminal(input.attemptId, outcome.kind === "terminated" ? "cancelled" : "failed", outcome.detail ?? "本地渲染进程未成功结束。");
    }
    const toleranceMs = Math.ceil(((ordered.length + 1) * 1000) / parameters.fps) + 40;
    const qc = await inspectFinalCut(temporary, {
      width: parameters.width,
      height: parameters.height,
      fps: parameters.fps,
      expectedDurationMs: targetMs,
      durationToleranceMs: toleranceMs,
      expectAudio: true,
      expectAudibleAudio: true,
      expectedAudioSampleRate: 32000,
      expectedAudioChannels: 1,
    }, {
      ...(this.options.ffmpegPath ? { ffmpegPath: this.options.ffmpegPath } : {}),
      ...(this.options.ffprobePath ? { ffprobePath: this.options.ffprobePath } : {}),
      ...(signal ? { signal } : {}),
    });
    if (!qc.ok || !qc.facts) {
      return this.terminal(input.attemptId, "failed", `有声拼接输出终剪检查未通过：${qc.blockingIssues.map(issue => issue.message).join(" ")}`);
    }
    const outputFacts = qc.facts;
    await rename(temporary, finalFile);
    const blob = await this.blobs.persistFromFileAsync(run.owner_id, run.conversation_id, finalFile, "video/mp4", outputFacts.durationMs);
    this.db.transaction(() => recordAttemptOutput(this.db, this.clock(), input.attemptId,
      { blobId: blob.id, digest: blob.digest, exitKind: "completed", detail: serializeFinishingQcReceipt(qc) }))();
    return this.succeeded(input.attemptId, blob.id, blob.digest, "video/mp4", qc.warnings.map(item => item.message));
  }
  // S3-04 timed_narrated_concat：按冻结 segments 顺序裁切视频/停留图片，统一为冻结规格后连接；
  // 原声一律丢弃，旁白从 0 播放并按需补静音；成片时长取 segments.durationMs 之和。
  // 旁白实际长过画面总长时如实失败，不加速、不剪词、不延长画面。
  private resolveCaptions(
    input: ExecutionInput,
    run: ReturnType<typeof runRow>,
    parameters: CutParameters,
  ): { mode: "soft" | "burn_in"; style: SubtitleStyle; layout?: SubtitleLayout; cues: SubtitleCue[]; windows?: readonly EditRange[] } | null {
    if (!parameters.subtitles) return null;
    const slots = new Map(input.resolvedInputs.map(f => [f.slot, f.blobId]));
    const { style, layout, cues: rawCues } = renderedCues(
      this.db,
      { ownerId: run.owner_id, conversationId: run.conversation_id },
      run.work_id,
      parameters,
      slots,
      { allowUnapprovedHeadDraft: true },
    );
    const targetMs = parameters.segments.reduce((sum, segment) => sum + segment.durationMs, 0);
    const windows = parameters.subtitles.windows;
    if (windows) validateSubtitleWindows(windows, targetMs, parameters.fps);
    const cues = windows ? clipCuesToWindows(rawCues, windows) : rawCues;
    return {
      mode: parameters.subtitles.mode,
      style,
      ...(layout ? { layout } : {}),
      cues,
      ...(windows ? { windows } : {}),
    };
  }

  /**
   * 仅当当前操作未指定自有字幕、经共用定位函数严格证明为唯一全长同速等长包装且上游明确携带 soft 软字幕，
   * 同时实际输入容器存在零偏移物理字幕流时，返回该输入文件路径用于无损透传字幕流；
   * 变速、裁切、偏移、多段、用户删字幕、下游指定新字幕轨或无物理字幕流时均返回 null，绝不默加。
   */
  private resolvePassthroughSoftSubtitlePath(
    input: ExecutionInput,
    run: ReturnType<typeof runRow>,
    parameters: CutParameters,
    files: ReadonlyMap<number, { path: string; isImage?: boolean; facts?: VideoFileFacts }>,
  ): string | null {
    if (parameters.subtitles || parameters.segments.length !== 1) return null;
    const snap = snapshotFor(this.db, run);
    const opRows = operationsFor(this.db, run.id);
    const canonical = resolveCanonicalRenderOperation({
      targetOp: input.operation,
      allOperations: snap.spec.operations,
      operationStatesById: new Map(opRows.map(row => [row.id, row.state] as const)),
      mode: "trace_source",
    });
    if (
      canonical.kind !== "resolved"
      || canonical.unwrappedFromOperationIds.length === 0
      || canonical.parameters.subtitles?.mode !== "soft"
    ) {
      return null;
    }
    const wrapFile = files.get(parameters.segments[0]!.inputSlot);
    if (
      !wrapFile
      || wrapFile.isImage
      || !wrapFile.facts
      || (wrapFile.facts.subtitleStreamCount ?? 0) < 1
      || (wrapFile.facts.videoOffsetMs ?? 0) !== 0
    ) {
      return null;
    }
    return wrapFile.path;
  }

  private attachPassthroughSoftSubtitle(args: string[], inputCount: number, sourcePath: string): void {
    const filterIdx = args.indexOf("-filter_complex");
    const insertInputAt = filterIdx >= 0 ? filterIdx : args.indexOf("-map");
    args.splice(insertInputAt, 0, "-i", sourcePath);
    args.splice(args.indexOf("-c:v"), 0, "-map", `${inputCount}:s:0`, "-c:s", "copy");
  }

  private async writeCaptions(
    resolved: { mode: "soft" | "burn_in"; style: SubtitleStyle; layout?: SubtitleLayout; cues: SubtitleCue[]; windows?: readonly EditRange[] } | null,
    parameters: CutParameters,
    args: string[],
    inputCount: number,
    dir: string,
    targetMs: number,
  ) {
    if (!resolved) return;
    const layoutReport = inspectSubtitleLayout(
      resolved.cues,
      resolved.style,
      resolved.layout,
      parameters.width,
      parameters.height,
      targetMs,
    );
    if (!layoutReport.ok) {
      throw new Error(layoutReport.issues.map(issue => issue.message).join(" "));
    }
    const filter = args.indexOf("-filter_complex");
    if (resolved.mode === "burn_in") {
      await writeFile(
        path.join(dir, "track.ass"),
        subtitleAss(resolved.cues, resolved.style, parameters.width, parameters.height, resolved.layout),
        "utf8",
      );
      if (resolved.windows?.length) {
        // 仅替换区间烧录同源字幕时按 cutClock 精确帧序号门控，消除 ASS 厘秒边界错帧且绝不污染未换画区。
        const enableExpr = buildFrameWindowEnableExpr(resolved.windows, parameters.fps);
        args[filter + 1] += `;[vout]split=2[vsub_orig][vsub_raw];[vsub_raw]ass=filename=track.ass[vsub_burn];[vsub_orig][vsub_burn]overlay=0:0:enable='${enableExpr}'[vsub]`;
      } else {
        args[filter + 1] += ";[vout]ass=filename=track.ass[vsub]";
      }
      args[args.indexOf("[vout]", filter + 2)] = "[vsub]";
    } else {
      if (!resolved.cues.length) throw new Error("剪辑范围内没有可封装的字幕。");
      await writeFile(path.join(dir, "track.srt"), subtitleText(resolved.cues, "srt"), "utf8");
      args.splice(filter, 0, "-f", "srt", "-i", "track.srt");
      args.splice(args.indexOf("-c:v"), 0, "-map", String(inputCount) + ":s:0", "-c:s", "mov_text", "-metadata:s:s:0", "title=Frame");
    }
  }

  private async submitTimed(input: ExecutionInput, run: ReturnType<typeof runRow>,
    parameters: Extract<RenderParameters, { assembly: "timed_narrated_concat" }>, signal?: AbortSignal): Promise<ExecutionObservation> {
    const files = new Map<number, { index: number; path: string; kind: "video" | "image"; facts?: VideoFileFacts }>();
    let narration: { index: number; path: string; durationMs: number } | null = null;
    const inputArgs: string[][] = [];
    for (const resolved of input.resolvedInputs) {
      if (resolved.slot === parameters.narrationInputSlot) {
        if (narration) continue;
        const filePath = this.blobs.filePath(resolved.digest);
        let durationMs: number;
        try { durationMs = (await probeAudioOutputFile(filePath)).durationMs; }
        catch (error) {
          return this.terminal(input.attemptId, "failed", `旁白输入不可读：${error instanceof Error ? error.message : String(error)}`);
        }
        narration = { index: inputArgs.length, path: filePath, durationMs };
        inputArgs.push(["-i", filePath]);
        continue;
      }
      if (files.has(resolved.slot)) continue;
      const filePath = this.blobs.filePath(resolved.digest);
      const segment = parameters.segments.find(item => item.inputSlot === resolved.slot);
      if (!segment) continue;
      const index = inputArgs.length;
      if (segment.kind === "image") {
        try { await probeImageFile(filePath); }
        catch (error) {
          return this.terminal(input.attemptId, "failed", `图片片段不可读：${error instanceof Error ? error.message : String(error)}`);
        }
        // 静帧按片段时长循环，来源原声不存在，无需额外丢弃。
        files.set(resolved.slot, { index, path: filePath, kind: "image" });
        inputArgs.push(["-loop", "1", "-framerate", String(parameters.fps), "-i", filePath]);
      } else {
        let facts: VideoFileFacts;
        try { facts = await probeVideoFile(filePath, this.options.ffprobePath); }
        catch (error) {
          return this.terminal(input.attemptId, "failed", `视频片段不可读：${error instanceof Error ? error.message : String(error)}`);
        }
        files.set(resolved.slot, { index, path: filePath, kind: "video", facts });
        inputArgs.push(["-i", filePath]);
      }
    }
    const clock = cutClock(parameters.segments, parameters.fps);
    const targetMs = parameters.segments.reduce((sum, segment) => sum + segment.durationMs, 0);
    if (!narration) return this.terminal(input.attemptId, "failed", "缺少旁白输入，未生成成片。");
    // 已付费配音的真实长度只有产出后才能知道；超长时保留音频与费用事实，不自动再生成。
    if (narration.durationMs > targetMs) {
      return this.terminal(input.attemptId, "failed",
        `旁白约 ${(narration.durationMs / 1000).toFixed(1)}s，超过画面总长 ${(targetMs / 1000).toFixed(1)}s；本策略不加速、不剪词、不延长画面，请修改方案后重新准备。`);
    }
    const segmentFilters: string[] = [];
    for (const [order, segment] of parameters.segments.entries()) {
      const file = files.get(segment.inputSlot);
      if (!file) return this.terminal(input.attemptId, "failed", "片段输入缺失。");
      if (segment.kind === "video" && file.facts && file.facts.videoDurationMs < segment.startMs + segment.durationMs) {
        return this.terminal(input.attemptId, "failed", "片段裁切范围超出源视频时长。");
      }
      const start = segment.kind === "video" ? segment.startMs + (file.facts!.videoOffsetMs ?? 0) : 0;
      segmentFilters.push(cutVisual(file.index, `s${order}`, start, parameters, order, clock[order]!.frames));
    }
    const targetSeconds = targetMs / 1000;
    const filter = segmentFilters.concat([
      `${parameters.segments.map((_, order) => `[s${order}]`).join("")}concat=n=${parameters.segments.length}:v=1:a=0,settb=1/${parameters.fps},setpts=N[vout]`,
      `[${narration.index}:a]aresample=32000,aformat=sample_fmts=fltp:channel_layouts=mono,apad=whole_dur=${targetSeconds}[aout]`,
    ]).join(";");
    const attemptDir = path.join(this.options.workRoot, input.attemptId);
    const temporary = path.join(attemptDir, "output.part");
    const finalFile = path.join(attemptDir, "output.mp4");
    const args = ["-y", "-hide_banner", "-loglevel", "error",
      ...inputArgs.flat(),
      "-filter_complex", filter, "-map", "[vout]", "-map", "[aout]",
      "-r:v", String(parameters.fps), "-fps_mode:v", "cfr", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-c:a", "aac", "-ar", "32000", "-ac", "1",
      "-movflags", "+faststart", "-f", "mp4", temporary];
    await mkdir(attemptDir, { recursive: true, mode: 0o700 });
    if (signal?.aborted) return this.terminal(input.attemptId, "cancelled", "本地渲染已停止。");
    let captions: ReturnType<LocalRenderPort["resolveCaptions"]> = null;
    let passthroughSoftSubtitlePath: string | null = null;
    try {
      captions = this.resolveCaptions(input, run, parameters);
      if (captions) {
        await this.writeCaptions(captions, parameters, args, inputArgs.length, attemptDir, targetMs);
      } else {
        passthroughSoftSubtitlePath = this.resolvePassthroughSoftSubtitlePath(input, run, parameters, files);
        if (passthroughSoftSubtitlePath) {
          this.attachPassthroughSoftSubtitle(args, inputArgs.length, passthroughSoftSubtitlePath);
        }
      }
    } catch (error) {
      // 启动 ffmpeg 前的字幕封装失败必须落明确 failed 收据以释放本地唯一并发槽位，不可上抛变成无收据 unknown 死锁。
      return this.terminal(input.attemptId, "failed", error instanceof Error ? error.message : String(error));
    }
    const outcome = await this.runFfmpeg(input.attemptId, args, signal, attemptDir);
    if (outcome.kind !== "completed") {
      return this.terminal(input.attemptId, outcome.kind === "terminated" ? "cancelled" : "failed", outcome.detail ?? "本地渲染进程未成功结束。");
    }
    const qc = await inspectFinalCut(temporary, {
      width: parameters.width,
      height: parameters.height,
      fps: parameters.fps,
      expectedDurationMs: targetMs,
      exactCutClock: true,
      expectAudio: true,
      expectAudibleAudio: true,
      expectedAudioSampleRate: 32000,
      expectedAudioChannels: 1,
      ...(captions ? { subtitles: captions } : {}),
    }, {
      ...(this.options.ffmpegPath ? { ffmpegPath: this.options.ffmpegPath } : {}),
      ...(this.options.ffprobePath ? { ffprobePath: this.options.ffprobePath } : {}),
      ...(signal ? { signal } : {}),
    });
    if (!qc.ok || !qc.facts) {
      return this.terminal(input.attemptId, "failed", `剪辑输出终剪检查未通过：${qc.blockingIssues.map(issue => issue.message).join(" ")}`);
    }
    if (passthroughSoftSubtitlePath && (qc.facts.subtitleStreamCount ?? 0) < 1) {
      return this.terminal(input.attemptId, "failed", "全长等长包装透传上游软字幕后未检测到输出字幕流。");
    }
    const outputFacts = qc.facts;
    await rename(temporary, finalFile);
    const blob = await this.blobs.persistFromFileAsync(run.owner_id, run.conversation_id, finalFile, "video/mp4", outputFacts.durationMs);
    this.db.transaction(() => recordAttemptOutput(this.db, this.clock(), input.attemptId,
      { blobId: blob.id, digest: blob.digest, exitKind: "completed", detail: serializeFinishingQcReceipt(qc) }))();
    return this.succeeded(input.attemptId, blob.id, blob.digest, "video/mp4", qc.warnings.map(item => item.message));
  }

  // M2：视觉时序、逐段原声、音乐选区与完整独立配音共同冻结；只让独立配音控制音乐避让。
  private async submitMixed(input: ExecutionInput, run: ReturnType<typeof runRow>,
    parameters: Extract<RenderParameters, { assembly: "mixed_concat" }>, begin: (stage: string) => void, signal?: AbortSignal): Promise<ExecutionObservation> {
    if (signal?.aborted) return this.terminal(input.attemptId, "cancelled", "本地渲染已停止。");
    // 先按唯一输入槽完成单次探测与校验（同 digest 同角色复用探测结果，消除多槽同源重复 ffprobe），
    // 再基于合并后的 videoRuns/audioRuns 分配独立 -i，消除同源跨段复用时 FFmpeg 隐式 split 导致的未消费解码帧滞留。
    const files = new Map<number, { path: string; isImage?: boolean; imageFacts?: ImageFileFacts; facts?: VideoFileFacts }>();
    const videoByDigest = new Map<string, VideoFileFacts>();
    const imageByDigest = new Map<string, ImageFileFacts>();
    const audioByDigest = new Map<string, number>();
    const patchImageSlots = collectVisualPatchSlots(parameters.visualPatches);
    let music: { durationMs: number; path: string } | null = null;
    let narration: { durationMs: number; path: string } | null = null;
    for (const resolved of input.resolvedInputs) {
      const filePath = this.blobs.filePath(resolved.digest);
      let role = "画面";
      try {
        if (resolved.slot === parameters.music?.inputSlot || resolved.slot === parameters.narration?.inputSlot) {
          if (patchImageSlots.has(resolved.slot)) {
            return this.terminal(input.attemptId, "failed", "图片贴片槽位不能引用音频输入，未生成成片。");
          }
          role = resolved.slot === parameters.music?.inputSlot ? "音乐" : "旁白";
          // 音乐/旁白输入来自已登记本地音频（素材 MP3 或程序生成 WAV），同一解码核验；
          // 不在此处区分来源，也不要求外部 candidateId。
          let durationMs = audioByDigest.get(resolved.digest);
          if (durationMs === undefined) {
            durationMs = (await probeAudioOutputFile(filePath, signal)).durationMs;
            audioByDigest.set(resolved.digest, durationMs);
          }
          const file = { durationMs, path: filePath };
          if (resolved.slot === parameters.music?.inputSlot) music = file;
          else narration = file;
        } else {
          const segment = parameters.segments.find(item => item.inputSlot === resolved.slot);
          const asPicture = parameters.segments.some(item => item.kind === "video" && item.pictureSource?.inputSlot === resolved.slot);
          const asPatchImage = patchImageSlots.has(resolved.slot);
          if ((!segment && !asPicture && !asPatchImage) || files.has(resolved.slot)) continue;
          if (segment?.kind === "image" || (!segment && !asPicture && asPatchImage)) {
            if (asPicture) return this.terminal(input.attemptId, "failed", "覆盖画面槽位只能引用视频输入，未生成成片。");
            role = segment?.kind === "image" ? "图片片段" : "图片贴片";
            let imageFacts = imageByDigest.get(resolved.digest);
            if (!imageFacts) {
              imageFacts = await probeImageFile(filePath, signal);
              imageByDigest.set(resolved.digest, imageFacts);
            }
            files.set(resolved.slot, { path: filePath, isImage: true, imageFacts });
          } else {
            if (asPatchImage) return this.terminal(input.attemptId, "failed", "图片贴片槽位只能引用图片输入，未生成成片。");
            role = "视频片段";
            let facts = videoByDigest.get(resolved.digest);
            if (!facts) {
              facts = await probeVideoFile(filePath, this.options.ffprobePath, signal);
              videoByDigest.set(resolved.digest, facts);
            }
            files.set(resolved.slot, { path: filePath, isImage: false, facts });
          }
        }
      } catch (error) {
        if (signal?.aborted) return this.terminal(input.attemptId, "cancelled", "本地渲染已停止。");
        return this.terminal(input.attemptId, "failed", `${role}输入不可读：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const clock = cutClock(parameters.segments, parameters.fps);
    const targetMs = parameters.segments.reduce((sum, segment) => sum + segment.durationMs, 0);
    const totalFrames = clock.reduce((sum, entry) => sum + entry.frames, 0);
    if (parameters.music && !music) return this.terminal(input.attemptId, "failed", "缺少指定音乐输入，未生成成片。");
    if (parameters.narration && !narration) return this.terminal(input.attemptId, "failed", "缺少指定旁白输入，未生成成片。");
    if (narration && parameters.narration && parameters.narration.timelineStartMs + narration.durationMs > targetMs) {
      return this.terminal(input.attemptId, "failed",
        `旁白约 ${(narration.durationMs / 1000).toFixed(1)}s，加起播位置后超过画面总长 ${(targetMs / 1000).toFixed(1)}s；本策略不加速、不剪词、不延长画面，已成功的配音保留供修改方案后复用。`);
    }
    if (music && parameters.music && parameters.music.sourceStartMs + parameters.music.sourceDurationMs > music.durationMs) {
      return this.terminal(input.attemptId, "failed", "音乐选区超出实际音频时长，未循环或补造音乐。");
    }
    const targetSeconds = targetMs / 1000;
    const filter: string[] = [];
    const resolvedBySlot = new Map(input.resolvedInputs.map(r => [r.slot, r]));
    const upstreamVideoCache = new Map<number, VerifiedUpstreamCutVideo | null>();
    // 仅在同工程已验证上游 cutClock 视频槽出现末端向下量化舍入差时启用，不放宽普通源片、上传、VFR、变速或真实越界。
    const resolveVerifiedUpstreamCutVideo = async (
      slot: number,
      file: { path: string; isImage?: boolean; facts?: VideoFileFacts },
    ): Promise<VerifiedUpstreamCutVideo | null> => {
      if (upstreamVideoCache.has(slot)) return upstreamVideoCache.get(slot)!;
      const cacheAndReturn = (value: VerifiedUpstreamCutVideo | null) => {
        upstreamVideoCache.set(slot, value);
        return value;
      };
      const inputRef = input.operation.inputs[slot];
      const resolved = resolvedBySlot.get(slot);
      if (!inputRef || inputRef.kind !== "operation_output" || !resolved || file.isImage || !file.facts) {
        return cacheAndReturn(null);
      }
      const producerRow = this.db
        .prepare("SELECT spec_json, state, output_blob_id FROM production_operations WHERE run_id = ? AND id = ?")
        .get(input.runId, inputRef.producerOperationId) as
        | { spec_json: string; state: string; output_blob_id: string | null }
        | undefined;
      if (!producerRow || producerRow.state !== "succeeded" || producerRow.output_blob_id !== resolved.blobId) {
        return cacheAndReturn(null);
      }
      let producerSpec: OperationSpec;
      try {
        producerSpec = JSON.parse(producerRow.spec_json) as OperationSpec;
      } catch {
        return cacheAndReturn(null);
      }
      if (
        producerSpec.operationId !== inputRef.producerOperationId
        || producerSpec.outputSlot !== inputRef.outputSlot
        || producerSpec.kind !== "render"
        || (producerSpec.parameters.assembly !== "mixed_concat" && producerSpec.parameters.assembly !== "timed_narrated_concat")
        || producerSpec.parameters.fps !== parameters.fps
      ) {
        return cacheAndReturn(null);
      }
      const upstreamClock = cutClock(producerSpec.parameters.segments, producerSpec.parameters.fps);
      const upstreamTargetMs = producerSpec.parameters.segments.reduce((sum, seg) => sum + seg.durationMs, 0);
      const upstreamTotalFrames = upstreamClock.reduce((sum, entry) => sum + entry.frames, 0);
      const facts = file.facts;
      const expectedVideoDurationMs = Math.round((upstreamTotalFrames * 1000) / parameters.fps);
      if (
        facts.nominalFrameRate === null
        || facts.frameRate === null
        || Math.abs(facts.nominalFrameRate - parameters.fps) >= 0.05
        || Math.abs(facts.frameRate - parameters.fps) >= 0.05
        || Math.abs(facts.nominalFrameRate - facts.frameRate) >= 0.05
        || facts.frameCount !== upstreamTotalFrames
        || (facts.videoOffsetMs ?? 0) !== 0
        || Math.abs(facts.videoDurationMs - expectedVideoDurationMs) > 1
        || facts.videoDurationMs >= upstreamTargetMs
        || upstreamTargetMs - facts.videoDurationMs > Math.ceil(500 / parameters.fps)
      ) {
        return cacheAndReturn(null);
      }
      const cfr = await hasConstantFrameRateVideoPackets(
        file.path,
        parameters.fps,
        upstreamTotalFrames,
        this.options.ffprobePath ?? "ffprobe",
        signal,
      );
      if (!cfr) return cacheAndReturn(null);
      return cacheAndReturn({ fps: parameters.fps, targetMs: upstreamTargetMs, totalFrames: upstreamTotalFrames });
    };
    const fitsUpstreamCutClockBoundary = async (check: {
      slot: number;
      file: { path: string; isImage?: boolean; facts?: VideoFileFacts };
      startMs: number;
      durationMs: number;
      requiredFrames?: number;
      requireAudio: boolean;
    }): Promise<boolean> => {
      const facts = check.file.facts;
      if (!facts) return false;
      const upstream = await resolveVerifiedUpstreamCutVideo(check.slot, check.file);
      if (!upstream) return false;
      const endMs = check.startMs + check.durationMs;
      if (endMs > upstream.targetMs || frame(endMs, parameters.fps) !== upstream.totalFrames) {
        return false;
      }
      if (check.requireAudio) {
        const audioLeadMs = facts.audioLeadMs ?? 0;
        if (Math.abs(audioLeadMs) > 25 || facts.audioDurationMs === undefined) return false;
        const availableAudioEndMs = facts.audioDurationMs - Math.max(0, audioLeadMs);
        if (endMs > availableAudioEndMs) return false;
      }
      if (check.requiredFrames !== undefined) {
        const firstFrameIndex = Math.floor((check.startMs * parameters.fps + 999) / 1000);
        if (upstream.totalFrames - firstFrameIndex < check.requiredFrames) return false;
      }
      return true;
    };
    type AudioRun = {
      fileIndex: number;
      hasAudio: boolean;
      inputSlot: number;
      startMs: number;
      videoOffsetMs: number;
      durationMs: number;
      timelineStartMs: number;
      timelineEndMs: number;
      samples: number;
      originalGain: number;
    };
    const videoRuns: MixedVideoRunSpec[] = [];
    const videoRunFromPictureSource: boolean[] = [];
    const audioRuns: AudioRun[] = [];
    try {
      for (const [order, segment] of parameters.segments.entries()) {
        const audioFile = files.get(segment.inputSlot);
        if (!audioFile) return this.terminal(input.attemptId, "failed", "缺少画面片段输入，未生成成片。");
        const clockEntry = clock[order]!;
        const { frames, samples } = clockEntry;
        let validatedSubFrames: number[] | undefined;
        if (segment.kind === "image") {
          if (
            ("pictureSource" in segment && segment.pictureSource !== undefined)
            || ("framing" in segment && segment.framing !== undefined)
            || ("timeAnchors" in segment && segment.timeAnchors !== undefined)
          ) {
            return this.terminal(input.attemptId, "failed", "图片片段不支持分段重定时、覆盖画面或视频构图预设。");
          }
        } else {
          if (!audioFile.facts) {
            return this.terminal(input.attemptId, "failed", "片段输入不是有效视频，未生成成片。");
          }
          const usesAudibleBaseAudio = audioFile.facts.hasAudio && (segment.originalGain ?? 1) > 0;
          const usesBaseAudio = usesAudibleBaseAudio || segment.pictureSource !== undefined || !segment.timeAnchors;
          if (usesBaseAudio && segment.startMs + segment.durationMs > audioFile.facts.videoDurationMs) {
            const allowedByUpstreamClock = !segment.timeAnchors && await fitsUpstreamCutClockBoundary({
              slot: segment.inputSlot,
              file: audioFile,
              startMs: segment.startMs,
              durationMs: segment.durationMs,
              ...(segment.pictureSource !== undefined && !usesAudibleBaseAudio ? { requiredFrames: frames } : {}),
              requireAudio: usesAudibleBaseAudio,
            });
            if (!allowedByUpstreamClock) {
              return this.terminal(input.attemptId, "failed", "片段裁切范围超出实际源视频时长。");
            }
          }
          if (segment.framing !== undefined && !isFramingPreset(segment.framing)) {
            return this.terminal(input.attemptId, "failed", "视频构图预设不受支持，未生成成片。");
          }
        }
        const picSlot = segment.kind === "video" && segment.pictureSource ? segment.pictureSource.inputSlot : segment.inputSlot;
        const picStartMs = segment.kind === "video" && segment.pictureSource ? segment.pictureSource.startMs : segment.kind === "video" ? segment.startMs : 0;
        const pictureFile = picSlot === segment.inputSlot ? audioFile : files.get(picSlot);
        if (segment.kind === "video") {
          if (!pictureFile || !pictureFile.facts) {
            return this.terminal(input.attemptId, "failed", "缺少覆盖画面输入或覆盖画面不是视频，未生成成片。");
          }
          if (segment.timeAnchors) {
            try {
              const validated = validateTimeAnchors(segment.timeAnchors, segment.durationMs, parameters.fps, {
                sourceAvailableMs: Math.max(0, pictureFile.facts.videoDurationMs - picStartMs),
                sourceFps: pictureFile.facts.frameRate ?? pictureFile.facts.nominalFrameRate,
                segmentStartMs: clockEntry.start,
                expectedFrames: frames,
                label: `第 ${order + 1} 段`,
              });
              validatedSubFrames = validated.subFrames;
            } catch (error) {
              return this.terminal(input.attemptId, "failed", error instanceof Error ? error.message : String(error));
            }
          } else if (segment.pictureSource && picStartMs + segment.durationMs > pictureFile.facts.videoDurationMs) {
            const allowedByUpstreamClock = await fitsUpstreamCutClockBoundary({
              slot: picSlot,
              file: pictureFile,
              startMs: picStartMs,
              durationMs: segment.durationMs,
              requireAudio: false,
            });
            if (!allowedByUpstreamClock) {
              return this.terminal(input.attemptId, "failed", "覆盖画面裁切范围超出实际源视频时长。");
            }
          }
        }
        if (!pictureFile) return this.terminal(input.attemptId, "failed", "缺少画面片段输入，未生成成片。");
        // 同源连续且同画幅/构图/镜像且无分段重定时的相邻画面合并为单条视频流（L-cut 桥接不断画），同源连续原声合并为单条音流。
        const prevV = videoRuns.at(-1);
        if (
          segment.kind === "video"
          && !segment.timeAnchors
          && prevV?.kind === "video"
          && !prevV.timeAnchors
          && prevV.inputSlot === picSlot
          && prevV.startMs + prevV.durationMs === picStartMs
          && (prevV.fitMode ?? parameters.fitMode) === (segment.fitMode ?? parameters.fitMode)
          && prevV.framing === segment.framing
          && Boolean(prevV.flipHorizontal) === Boolean(segment.flipHorizontal)
        ) {
          prevV.durationMs += segment.durationMs;
          prevV.timelineEndMs += segment.durationMs;
          prevV.frames += frames;
        } else {
          const sourceWidth = segment.kind === "video"
            ? (pictureFile.facts!.displayWidth ?? pictureFile.facts!.width)
            : pictureFile.imageFacts?.width;
          const sourceHeight = segment.kind === "video"
            ? (pictureFile.facts!.displayHeight ?? pictureFile.facts!.height)
            : pictureFile.imageFacts?.height;
          videoRuns.push({
            fileIndex: -1,
            kind: segment.kind,
            inputSlot: picSlot,
            startMs: picStartMs,
            videoOffsetMs: segment.kind === "video" ? (pictureFile.facts!.videoOffsetMs ?? 0) : 0,
            durationMs: segment.durationMs,
            timelineStartMs: clockEntry.start,
            timelineEndMs: clockEntry.start + segment.durationMs,
            frames,
            ...(sourceWidth !== undefined ? { sourceWidth } : {}),
            ...(sourceHeight !== undefined ? { sourceHeight } : {}),
            ...(segment.fitMode ? { fitMode: segment.fitMode } : {}),
            ...(segment.kind === "image" && segment.kenBurns ? { kenBurns: segment.kenBurns } : {}),
            ...(segment.kind === "video" && segment.framing ? { framing: segment.framing } : {}),
            ...(segment.flipHorizontal ? { flipHorizontal: true } : {}),
            ...(segment.kind === "video" && segment.timeAnchors && validatedSubFrames
              ? { timeAnchors: segment.timeAnchors, subFrames: validatedSubFrames }
              : {}),
          });
          videoRunFromPictureSource.push(Boolean(segment.kind === "video" && segment.pictureSource));
        }
        const hasAudio = segment.kind === "video" && audioFile.facts!.hasAudio;
        const gain = segment.kind === "video" ? (segment.originalGain ?? 1) : 0;
        const prevA = audioRuns.at(-1);
        if (
          hasAudio
          && prevA?.hasAudio
          && prevA.inputSlot === segment.inputSlot
          && prevA.startMs + prevA.durationMs === segment.startMs
          && prevA.originalGain === gain
        ) {
          prevA.durationMs += segment.durationMs;
          prevA.timelineEndMs += segment.durationMs;
          prevA.samples += samples;
        } else {
          audioRuns.push({
            fileIndex: -1,
            hasAudio,
            inputSlot: segment.inputSlot,
            startMs: segment.kind === "video" ? segment.startMs : 0,
            videoOffsetMs: segment.kind === "video" ? (audioFile.facts!.videoOffsetMs ?? 0) : 0,
            durationMs: segment.durationMs,
            timelineStartMs: clockEntry.start,
            timelineEndMs: clockEntry.start + segment.durationMs,
            samples,
            originalGain: gain,
          });
        }
      }
      // 按最终实际送入 FFmpeg trim 的连续视频段核实真实可用帧数，拦截非整帧切点导致的尾帧补帧/不足帧。
      for (let i = 0; i < videoRuns.length; i++) {
        const vr = videoRuns[i]!;
        if (vr.kind !== "video" || vr.timeAnchors) continue;
        const vrFile = files.get(vr.inputSlot);
        if (!vrFile?.facts || vr.startMs + vr.durationMs <= vrFile.facts.videoDurationMs) continue;
        const enoughRealFrames = await fitsUpstreamCutClockBoundary({
          slot: vr.inputSlot,
          file: vrFile,
          startMs: vr.startMs,
          durationMs: vr.durationMs,
          requiredFrames: vr.frames,
          requireAudio: false,
        });
        if (!enoughRealFrames) {
          return this.terminal(
            input.attemptId,
            "failed",
            videoRunFromPictureSource[i] ? "覆盖画面裁切范围超出实际源视频时长。" : "片段裁切范围超出实际源视频时长。",
          );
        }
      }
    } catch (error) {
      if (signal?.aborted) return this.terminal(input.attemptId, "cancelled", "本地渲染已停止。");
      return this.terminal(input.attemptId, "failed", error instanceof Error ? error.message : String(error));
    }
    const mixConfig = resolveAudioMixConfig(parameters.audioMix);
    const requestedAudioCodec = parameters.audioMix?.audioCodec;
    const requestedAudioBitrateKbps = parameters.audioMix?.audioBitrateKbps;
    const hasAudibleOriginal = audioRuns.some(r => r.hasAudio && r.originalGain > 0);
    const hasAudibleNarration = Boolean(narration && parameters.narration && parameters.narration.gain > 0);
    const hasAudibleMusic = Boolean(music && parameters.music && parameters.music.gain > 0);

    // 评估音轨无损码流复制资格：仅在显式请求 copy_if_compatible 且单条完整原声完全兼容时走 -c:a copy；否则回退既有重编码并显式披露。
    type AudioCopyDecision =
      | { mode: "reencoded" }
      | { mode: "stream_copy"; fileIndex: number; sampleRate: number; channels: number }
      | { mode: "reencoded_fallback"; reason: string };
    const audioDecision: AudioCopyDecision = (() => {
      if (parameters.audioProtection !== "copy_if_compatible") return { mode: "reencoded" };
      if (requestedAudioCodec === "alac") return { mode: "reencoded_fallback", reason: "已显式指定无损 ALAC 音轨编码" };
      if (requestedAudioBitrateKbps !== undefined) {
        return { mode: "reencoded_fallback", reason: `已显式指定 ${requestedAudioBitrateKbps}kbps 音频码率` };
      }
      if (music && parameters.music) return { mode: "reencoded_fallback", reason: "当前成片包含配乐混音轨" };
      if (narration && parameters.narration) return { mode: "reencoded_fallback", reason: "当前成片包含独立旁白轨" };
      if (mixConfig.dialogueEnhance) return { mode: "reencoded_fallback", reason: "已启用对白清晰化处理" };
      if (mixConfig.targetLufs !== null) return { mode: "reencoded_fallback", reason: "已启用响度归一处理" };
      if (audioRuns.length !== 1) return { mode: "reencoded_fallback", reason: "包含多段或不连续原声片段需拼接" };
      const run0 = audioRuns[0]!;
      if (!run0.hasAudio) return { mode: "reencoded_fallback", reason: "源视频不含可复制的音轨" };
      if (run0.originalGain !== 1) return { mode: "reencoded_fallback", reason: `原声增益已调整为 ${run0.originalGain}` };
      if (run0.startMs !== 0 || Math.abs(run0.videoOffsetMs) > 25) {
        return { mode: "reencoded_fallback", reason: "原声起点非 0ms 需裁切" };
      }
      const srcFacts = files.get(run0.inputSlot)?.facts;
      if (!srcFacts || !srcFacts.aacPreview) {
        return { mode: "reencoded_fallback", reason: `源音轨编码（${srcFacts?.audioCodec ?? "未知"}）非移动兼容 AAC` };
      }
      if (!srcFacts.audioSampleRate || !srcFacts.audioChannels) {
        return { mode: "reencoded_fallback", reason: "源音轨采样率或声道数不可读" };
      }
      if (Math.abs(srcFacts.audioLeadMs ?? 0) > 25) {
        return { mode: "reencoded_fallback", reason: `源容器存在音画前置偏移（${srcFacts.audioLeadMs}ms）` };
      }
      if (srcFacts.audioDurationMs === undefined || Math.abs(srcFacts.audioDurationMs - targetMs) > 45) {
        return { mode: "reencoded_fallback", reason: `源音轨时长（${srcFacts.audioDurationMs ?? "未知"}ms）与成片目标时长（${targetMs}ms）不一致` };
      }
      return {
        mode: "stream_copy",
        fileIndex: -1,
        sampleRate: srcFacts.audioSampleRate,
        channels: srcFacts.audioChannels,
      };
    })();

    const slotPaths = new Map<number, string>();
    for (const [slot, entry] of files.entries()) slotPaths.set(slot, entry.path);

    const attemptDir = path.join(this.options.workRoot, input.attemptId);
    const temporary = path.join(attemptDir, "output.part");
    const finalFile = path.join(attemptDir, "output.mp4");
    await mkdir(attemptDir, { recursive: true, mode: 0o700 });
    if (signal?.aborted) return this.terminal(input.attemptId, "cancelled", "本地渲染已停止。");

    let captions: ReturnType<LocalRenderPort["resolveCaptions"]> = null;
    let subtitleBox: SubtitleSafeBox | undefined;
    let patchFilters: string[] = [];
    let cardFilters: string[] = [];
    const trackedWarnings: string[] = [];
    const hasPatches = Boolean(parameters.visualPatches?.length);
    const hasCards = Boolean(parameters.dataCards?.length);
    const effectCacheRoot = path.join(this.options.workRoot, ".effects-cache");
    const stageCacheRoot = path.join(this.options.workRoot, ".stage-cache");
    // 端口冷启首次启用磁盘缓存前，一次性清理上次进程异常退出残留的孤儿快照目录。
    this.effectCacheInitialized ??= cleanOrphanEffectCacheRoot(effectCacheRoot);
    this.stageCacheInitialized ??= cleanOrphanStageCacheRoot(stageCacheRoot);
    await Promise.all([this.effectCacheInitialized, this.stageCacheInitialized]);
    const effects = new RenderEffects(run, input, attemptDir, this.options.ffmpegPath ?? "ffmpeg", {
      cacheRoot: effectCacheRoot,
    });
    let committedEffects = false;
    let stageSnapshot: StageChunkSnapshot | undefined;
    let committedStageCache = false;
    try {
    const preparedTrackedOverlays = new Map<number, PreparedTrackedOverlay | null>();
    let renderedCards: Awaited<ReturnType<typeof renderDataCardImages>> = [];
    try {
      const runFrameBounds: Array<{ startFrame: number; endFrame: number }> = [];
      let accFrames = 0;
      for (const vr of videoRuns) {
        runFrameBounds.push({ startFrame: accFrames, endFrame: accFrames + vr.frames });
        accFrames += vr.frames;
      }

      begin("patchPlan");
      if (hasPatches && parameters.visualPatches) {
        const availableImageSlots = new Set<number>();
        for (const [slot, entry] of files.entries()) {
          if (entry.isImage) availableImageSlots.add(slot);
        }
        validateVisualPatches(parameters.visualPatches, parameters.width, parameters.height, targetMs, {
          availableImageSlots,
          fps: parameters.fps,
        });
        // 核验 sourceCrop 在绑定参考图上的真实像素尺寸，并为 trackRegion=true 的图片贴片预计算局部跟踪羽化叠层。
        for (const [patchIdx, patch] of parameters.visualPatches.entries()) {
          if (patch.kind !== "image_patch") continue;
          const refEntry = files.get(patch.inputSlot!);
          if (!refEntry || !refEntry.isImage || !refEntry.imageFacts) {
            throw new AgentError("INVALID_INPUT", `图片贴片槽位 ${patch.inputSlot} 不可用。`);
          }
          if (patch.sourceCrop) {
            const cw = Math.round(patch.sourceCrop.width * refEntry.imageFacts.width);
            const ch = Math.round(patch.sourceCrop.height * refEntry.imageFacts.height);
            if (cw < MIN_PATCH_BOX_PX || ch < MIN_PATCH_BOX_PX) {
              throw new AgentError(
                "INVALID_INPUT",
                `画面贴片 #${patchIdx + 1} 的参考图裁切区域（${cw}x${ch}px）过小，至少需 ${MIN_PATCH_BOX_PX}x${MIN_PATCH_BOX_PX}px。`,
              );
            }
          }
          if (!patch.trackRegion) continue;
          if (signal?.aborted) return this.terminal(input.attemptId, "cancelled", "本地渲染已停止。");

          const patchStartFrame = frame(patch.startMs, parameters.fps);
          const patchEndFrame = frame(patch.endMs, parameters.fps);
          const activeFrames = patchEndFrame - patchStartFrame;
          const firstKf = patch.keyframes[0]!;
          const anchorOffset = Math.max(0, Math.min(activeFrames - 1, frame(firstKf.timeMs, parameters.fps) - patchStartFrame));

          const anchorFrame = patchStartFrame + anchorOffset;
          const runIndex = runFrameBounds.findIndex(b => b.startFrame <= anchorFrame && anchorFrame < b.endFrame);
          const anchorRun = runFrameBounds[runIndex];
          const vr = videoRuns[runIndex];
          if (!anchorRun || !vr) throw new AgentError("INVALID_INPUT", `画面贴片 #${patchIdx + 1} 缺少锚点对应的原画。`);
          const srcEntry = files.get(vr.inputSlot);
          if (!srcEntry) throw new AgentError("INVALID_INPUT", "局部跟踪缺少对应的源画面输入。");

          // 仅解码锚点所在的连续原画，复用主链构图、镜像与重定时，跨切点帧由跟踪器补透明。
          const localInputArgs = vr.kind === "image"
            ? ["-threads", "1", "-loop", "1", "-framerate", String(parameters.fps), "-i", srcEntry.path]
            : ["-an", "-threads", "1", "-i", srcEntry.path];
          const trimStart = Math.max(0, patchStartFrame - anchorRun.startFrame);
          const trimEnd = Math.min(vr.frames, patchEndFrame - anchorRun.startFrame);
          const source = buildMixedVideoRunFilter(vr, 0, "tv", parameters);
          begin(`track.${patchIdx}`);
          const track = {
            ffmpegPath: this.options.ffmpegPath ?? "ffmpeg",
            videoInputArgs: localInputArgs,
            videoFilterComplex: `${source};[tv]trim=start_frame=${trimStart}:end_frame=${trimEnd},settb=1/${parameters.fps},setpts=N[track_src]`,
            frameWidth: parameters.width,
            frameHeight: parameters.height,
            fps: parameters.fps,
            startFrame: patchStartFrame,
            activeFrames,
            anchorFrameOffset: anchorOffset,
            anchorRun,
            referenceImagePath: refEntry.path,
            referenceImageWidth: refEntry.imageFacts.width,
            referenceImageHeight: refEntry.imageFacts.height,
            ...(patch.sourceCrop ? { sourceCrop: patch.sourceCrop } : {}),
            initialBox: {
              cx: (firstKf.x + firstKf.width / 2) * parameters.width,
              cy: (firstKf.y + firstKf.height / 2) * parameters.height,
              width: firstKf.width * parameters.width,
              height: firstKf.height * parameters.height,
              rotationDeg: firstKf.rotationDeg ?? 0,
            },
            feather: patch.feather ?? 0.14,
            opacity: patch.opacity ?? 1,
            patchIndex: patchIdx,
          };
          const startOffset = Math.max(0, anchorRun.startFrame - patchStartFrame);
          const endOffset = Math.min(activeFrames, anchorRun.endFrame - patchStartFrame);
          const key = effects.key("track", [vr.inputSlot, patch.inputSlot!], [srcEntry.path, refEntry.path], {
            videoInputArgs: track.videoInputArgs,
            videoFilterComplex: track.videoFilterComplex,
            frameWidth: track.frameWidth,
            frameHeight: track.frameHeight,
            fps: track.fps,
            activeFrames: track.activeFrames,
            anchorFrameOffset: track.anchorFrameOffset,
            startOffset,
            endOffset,
            referenceImageWidth: track.referenceImageWidth,
            referenceImageHeight: track.referenceImageHeight,
            sourceCrop: patch.sourceCrop ?? null,
            initialBox: track.initialBox,
            feather: track.feather,
            opacity: track.opacity,
          });
          const prepared = await effects.prepare(this.effectPool.snapshots, key, () => prepareTrackedImagePatchOverlay({
            ...track, attemptDir,
            onStage: stage => begin(`track.${patchIdx}.${stage}`),
            ...(signal ? { signal } : {}),
          }), () => begin(`trackReuse.${patchIdx}`), signal, {
            overlayFile: path.join(attemptDir, `vpatch-tracked-${patchIdx}.mov`),
            relocate: cached => ({
              ...cached,
              trackResult: {
                ...cached.trackResult,
                frames: cached.trackResult.frames.map(st => ({
                  ...st,
                  timelineFrame: patchStartFrame + st.frameOffset,
                })),
              },
            }),
          });

          if (prepared.overlayFile) {
            preparedTrackedOverlays.set(patchIdx, prepared);
            const partialLoss = summarizePartialTrackLoss(prepared.trackResult, parameters.fps, patchIdx + 1);
            if (partialLoss.warning) {
              trackedWarnings.push(partialLoss.warning);
            }
          } else {
            preparedTrackedOverlays.set(patchIdx, null);
            trackedWarnings.push(
              `画面贴片 #${patchIdx + 1} 局部跟踪未达到还原置信门槛，已保守保留原画面：${prepared.trackResult.suppressedReason ?? "无有效跟踪帧。"}`,
            );
          }
        }
      }
      begin("captionsAndCards");
      captions = this.resolveCaptions(input, run, parameters);
      if (captions) {
        subtitleBox = computeSubtitleSafeBox(captions.style, captions.layout, parameters.width, parameters.height);
      }
      if (hasCards && parameters.dataCards) {
        const placedCards = resolveDataCardLayout(
          parameters.dataCards,
          parameters.width,
          parameters.height,
          targetMs,
          parameters.fps,
          subtitleBox,
        );
        renderedCards = await renderDataCardImages(placedCards, attemptDir, signal);
      }
    } catch (error) {
      if (signal?.aborted) return this.terminal(input.attemptId, "cancelled", "本地渲染已停止。");
      return this.terminal(input.attemptId, "failed", error instanceof Error ? error.message : String(error));
    }

    const h264Level = parameters.fps > 30 ? "4.2" : "4.1";
    const renderThreads = String(resolveLocalRenderThreads(this.options.ffmpegThreads));
    const duckByNarration = Boolean(music && parameters.music?.duckUnderNarration && hasAudibleNarration);
    const duckByOriginal = Boolean(music && mixConfig.duckMusicUnderOriginal && hasAudibleOriginal);
    const usesLoudnorm = mixConfig.targetLufs !== null && (hasAudibleOriginal || hasAudibleNarration || hasAudibleMusic);
    const audibleAudioRunCount = audioRuns.filter(r => r.hasAudio && r.originalGain > 0).length;

    begin("assembly");
    const strategy = planMixedRenderStrategy({
      width: parameters.width,
      height: parameters.height,
      fps: parameters.fps,
      targetMs,
      videoRuns: videoRuns.map(vr => ({
        kind: vr.kind,
        inputSlot: vr.inputSlot,
        startMs: vr.startMs,
        durationMs: vr.durationMs,
        timelineStartMs: vr.timelineStartMs,
        timelineEndMs: vr.timelineEndMs,
        hasTimeAnchors: Boolean(vr.timeAnchors && vr.subFrames),
        frames: vr.frames,
        ...(vr.sourceWidth !== undefined ? { sourceWidth: vr.sourceWidth } : {}),
        ...(vr.sourceHeight !== undefined ? { sourceHeight: vr.sourceHeight } : {}),
        ...(vr.fitMode ? { fitMode: vr.fitMode } : {}),
        ...(vr.kenBurns ? { kenBurns: vr.kenBurns } : {}),
      })),
      audioStreamCopy: audioDecision.mode === "stream_copy",
      audibleAudioRunCount,
      hasMusic: Boolean(music && parameters.music),
      hasNarration: Boolean(narration && parameters.narration),
      hasLoudnorm: usesLoudnorm,
      hasSidechain: duckByNarration || duckByOriginal,
      visualPatchCount: parameters.visualPatches?.length ?? 0,
      dataCardCount: renderedCards.length,
      burnInSubtitles: captions?.mode === "burn_in",
      hasSubtitleWindows: Boolean(captions?.windows?.length),
    });

    let stageCleanup: (() => Promise<void>) | undefined;
    let outcome: { kind: "completed" } | { kind: "failed" | "terminated"; detail?: string };
    const passthroughSoftSubtitlePath = captions
      ? null
      : this.resolvePassthroughSoftSubtitlePath(input, run, parameters, files);
    try {
      let inputArgs: string[][];
      let musicInputIndex: number | null;
      let narrationInputIndex: number | null;
      const plannedAudioRuns = audioRuns.map(ar => ({
        hasAudio: ar.hasAudio,
        inputSlot: ar.inputSlot,
        startMs: ar.startMs,
        durationMs: ar.durationMs,
        timelineStartMs: ar.timelineStartMs,
        timelineEndMs: ar.timelineEndMs,
        originalGain: ar.originalGain,
      }));

      if (strategy.mode === "direct") {
        const inputPlan = planMixedRenderInputs({
          fps: parameters.fps,
          targetMs,
          videoRuns: videoRuns.map(vr => ({
            kind: vr.kind,
            inputSlot: vr.inputSlot,
            startMs: vr.startMs,
            durationMs: vr.durationMs,
            timelineStartMs: vr.timelineStartMs,
            timelineEndMs: vr.timelineEndMs,
            hasTimeAnchors: Boolean(vr.timeAnchors && vr.subFrames),
          })),
          audioRuns: plannedAudioRuns,
          slotPaths,
          audioStreamCopy: audioDecision.mode === "stream_copy",
          musicPath: music && parameters.music ? music.path : null,
          narrationPath: narration && parameters.narration ? narration.path : null,
        });
        inputArgs = inputPlan.inputArgs;
        for (let i = 0; i < videoRuns.length; i++) videoRuns[i]!.fileIndex = inputPlan.videoFileIndices[i]!;
        for (let i = 0; i < audioRuns.length; i++) audioRuns[i]!.fileIndex = inputPlan.audioFileIndices[i]!;
        if (audioDecision.mode === "stream_copy") {
          audioDecision.fileIndex = inputPlan.streamCopyAudioFileIndex!;
        }
        musicInputIndex = inputPlan.musicFileIndex;
        narrationInputIndex = inputPlan.narrationFileIndex;
        for (const [index, videoRun] of videoRuns.entries()) {
          filter.push(buildMixedVideoRunFilter(videoRun, videoRun.fileIndex, `v${index}`, parameters));
        }
      } else {
        begin("stageChunks");
        const stageRes = await renderMixedVideoStageChunks({
          workRoot: this.options.workRoot,
          attemptId: input.attemptId,
          attemptDir,
          parameters,
          videoRuns,
          slotPaths,
          strategy,
          renderThreads,
          h264Level,
          ...(strategy.mode === "staged_lossless" && effects.snapshot.scope
            ? {
                stageCache: {
                  pool: this.stageChunkCache,
                  scope: effects.snapshot.scope,
                  cacheRoot: stageCacheRoot,
                },
              }
            : {}),
          onStage: begin,
          ...(signal ? { signal } : {}),
          runFfmpeg: (batchArgs, cwd) => this.runFfmpeg(input.attemptId, batchArgs, signal, cwd),
        });
        if (!stageRes.ok) {
          return this.terminal(
            input.attemptId,
            stageRes.kind === "terminated" ? "cancelled" : "failed",
            stageRes.detail,
          );
        }
        stageCleanup = stageRes.cleanup;
        stageSnapshot = stageRes.cacheSnapshot;
        const stagedPlan = planStagedAssemblyInputs({
          mode: strategy.mode,
          concatListPath: stageRes.concatListPath,
          audioRuns: plannedAudioRuns,
          slotPaths,
          audioStreamCopy: audioDecision.mode === "stream_copy",
          musicPath: music && parameters.music ? music.path : null,
          narrationPath: narration && parameters.narration ? narration.path : null,
        });
        inputArgs = stagedPlan.inputArgs;
        for (let i = 0; i < audioRuns.length; i++) audioRuns[i]!.fileIndex = stagedPlan.audioFileIndices[i]!;
        if (audioDecision.mode === "stream_copy") {
          audioDecision.fileIndex = stagedPlan.streamCopyAudioFileIndex!;
        }
        musicInputIndex = stagedPlan.musicFileIndex;
        narrationInputIndex = stagedPlan.narrationFileIndex;
      }

      begin("filters");
      try {
        if (hasPatches && parameters.visualPatches) {
          const trackedImageOverlays = new Map<number, PrecomputedTrackedImageOverlay | null>();
          for (const [patchIdx, prepared] of preparedTrackedOverlays.entries()) {
            if (prepared?.overlayFile) {
              const overlayInputIdx = inputArgs.length;
              inputArgs.push(["-threads", "1", "-i", prepared.overlayFile]);
              trackedImageOverlays.set(patchIdx, {
                inputIndex: overlayInputIdx,
                roiX: prepared.roiX,
                roiY: prepared.roiY,
                roiW: prepared.roiW,
                roiH: prepared.roiH,
              });
            } else {
              trackedImageOverlays.set(patchIdx, null);
            }
          }
          patchFilters = await buildVisualPatchOverlayFilters(
            "vconcat",
            parameters.visualPatches,
            hasCards ? "vbase" : "vout",
            {
              width: parameters.width,
              height: parameters.height,
              fps: parameters.fps,
              totalDurationMs: targetMs,
              totalFrames,
              attemptDir,
              addImageInput: (filePath) => {
                const idx = inputArgs.length;
                inputArgs.push(["-threads", "1", "-i", filePath]);
                return idx;
              },
              imageSlotToInputIndex: (slot) => {
                const entry = files.get(slot);
                if (!entry || !entry.isImage) {
                  throw new AgentError("INVALID_INPUT", `图片贴片槽位 ${slot} 不可用。`);
                }
                const idx = inputArgs.length;
                inputArgs.push(["-threads", "1", "-i", entry.path]);
                return idx;
              },
              ...(trackedImageOverlays.size > 0 ? { trackedImageOverlays } : {}),
            },
          );
        }

        if (renderedCards.length > 0) {
          const cardInputs = renderedCards.map(item => {
            const inputIndex = inputArgs.length;
            inputArgs.push(["-threads", "1", "-i", item.file]);
            return { placed: item.placed, inputIndex };
          });
          cardFilters = buildDataCardOverlayFilters("vbase", cardInputs, "vout");
        }
      } catch (error) {
        if (signal?.aborted) return this.terminal(input.attemptId, "cancelled", "本地渲染已停止。");
        return this.terminal(input.attemptId, "failed", error instanceof Error ? error.message : String(error));
      }

      // 合成顺序严格固定：段内重定时/归一化/镜像 -> concat -> 画面贴片 -> 数据字卡 -> 字幕（最后压）。
      // 输入旋转已经应用到像素，部分 FFmpeg 版本的 concat 会把首段显示矩阵带回整片。
      const concatVideoLabel = patchFilters.length ? "vconcat" : cardFilters.length ? "vbase" : "vout";
      if (strategy.mode === "direct") {
        filter.push(`${videoRuns.map((_, index) => `[v${index}]`).join("")}concat=n=${videoRuns.length}:v=1:a=0,settb=1/${parameters.fps},setpts=N,sidedata=mode=delete:type=DISPLAYMATRIX[${concatVideoLabel}]`);
      } else if (strategy.mode === "staged_lossless") {
        filter.push(`[0:v:0]settb=1/${parameters.fps},setpts=N,sidedata=mode=delete:type=DISPLAYMATRIX[${concatVideoLabel}]`);
      }
      if (patchFilters.length) filter.push(...patchFilters);
      if (cardFilters.length) filter.push(...cardFilters);

      if (audioDecision.mode !== "stream_copy") {
        for (const [index, audioRun] of audioRuns.entries()) {
          const audioStart = audioRun.startMs + audioRun.videoOffsetMs;
          // 以音频源画面入点为零时刻，保留晚到的音轨起始空白；短声轨只补尾，静音段直接走静音源避免无效解码。
          const sound = audioRun.hasAudio && audioRun.originalGain > 0
            ? `[${audioRun.fileIndex}:a:0]atrim=start=${audioStart / 1000}:end=${(audioStart + audioRun.durationMs) / 1000},asetpts=PTS-${audioStart}/1000/TB,aresample=48000:async=1:first_pts=0,volume=${audioRun.originalGain}`
            : "anullsrc=r=48000:cl=stereo";
          const fades: string[] = [];
          // 仅在相邻切点且该段含可听原声时施加去爆音微淡入淡出，保持总样本数不变。
          if (mixConfig.cutCrossfadeMs > 0 && audioRuns.length > 1 && audioRun.hasAudio && audioRun.originalGain > 0) {
            const edgeMs = Math.min(mixConfig.cutCrossfadeMs, Math.floor(audioRun.durationMs / 4));
            if (edgeMs >= 2) {
              if (index > 0) fades.push(`afade=t=in:st=0:d=${(edgeMs / 1000).toFixed(4)}`);
              if (index < audioRuns.length - 1) fades.push(`afade=t=out:st=${((audioRun.durationMs - edgeMs) / 1000).toFixed(4)}:d=${(edgeMs / 1000).toFixed(4)}`);
            }
          }
          const fadeSuffix = fades.length ? `,${fades.join(",")}` : "";
          filter.push(`${sound},aformat=sample_fmts=fltp:channel_layouts=stereo,apad=whole_len=${audioRun.samples},atrim=end_sample=${audioRun.samples},asetpts=N/SR/TB${fadeSuffix}[a${index}]`);
        }

        const totalSamples = targetMs * 48;
        // 显式锁定 48kHz + fltp 位于 apad/atrim 之前：避免下游 loudnorm(192kHz) 经 acompressor 反向协商把上游抬到 192kHz 导致 end_sample 误裁成 1/4 时长；
        // 侧链控制轨在成片尾后追加 1 秒静音保护，避免 FFmpeg 多路调度时控制端先达 EOF 导致 sidechaincompress 丢弃尾部音乐样本。
        const lock48k = "aformat=sample_rates=48000:sample_fmts=fltp:channel_layouts=stereo";
        const sidechainControlPad = `${lock48k},apad=whole_len=${totalSamples + 48_000},atrim=end_sample=${totalSamples + 48_000},asetpts=N/SR/TB,asetnsamples=n=1024:p=0`;
        const exactTrackTail = `${lock48k},apad=whole_len=${totalSamples},atrim=end_sample=${totalSamples},asetpts=N/SR/TB,asetnsamples=n=1024:p=0`;
        const enhanceFilter = mixConfig.dialogueEnhance
          ? ",highpass=f=85,acompressor=threshold=-20dB:ratio=2.5:attack=12:release=140:makeup=1.5"
          : "";
        filter.push(`${audioRuns.map((_, index) => `[a${index}]`).join("")}concat=n=${audioRuns.length}:v=0:a=1,asetpts=N/SR/TB${hasAudibleOriginal ? enhanceFilter : ""},${exactTrackTail}[original]`);

        if (music && parameters.music && musicInputIndex !== null) {
          filter.push(...musicFilters(parameters.music, musicInputIndex, targetSeconds));
        }
        if (narration && parameters.narration && narrationInputIndex !== null) {
          const plan = parameters.narration;
          // 配音仅重采样、增益、起播与精确补尾（可选对白清晰化）；不能 atrim、变速或循环完整配音。
          filter.push(`[${narrationInputIndex}:a]asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo${hasAudibleNarration ? enhanceFilter : ""},volume=${plan.gain},adelay=delays=${plan.timelineStartMs}:all=1,asetpts=N/SR/TB,${exactTrackTail}[narration]`);
        }

        const sidechainMix = mixConfig.duckMix < 1 ? `:mix=${mixConfig.duckMix}` : "";
        const sidechain = `sidechaincompress=threshold=${mixConfig.duckThreshold}:ratio=${mixConfig.duckRatio}:attack=${mixConfig.duckAttackMs}:release=${mixConfig.duckReleaseMs}:makeup=1${sidechainMix}`;
        // 仅对侧链控制支路施加人声带通与 Hold 保持包络，原声与旁白主轨保持原貌。
        const mix: string[] = [];
        if (duckByNarration && duckByOriginal) {
          filter.push("[original]asplit=2[originalMix][originalControl]");
          filter.push("[narration]asplit=2[narrationMix][narrationControl]");
          filter.push("[originalControl][narrationControl]amix=inputs=2:duration=first:normalize=0[voiceControlRaw]");
          filter.push(...buildSidechainHoldControlFilters("voiceControlRaw", "voiceControl", mixConfig.duckHoldMs, sidechainControlPad));
          filter.push(`[music][voiceControl]${sidechain},${exactTrackTail}[duckedMusic]`);
          mix.push("[originalMix]", "[duckedMusic]", "[narrationMix]");
        } else if (duckByNarration) {
          filter.push("[narration]asplit=2[narrationMix][narrationControlRaw]");
          filter.push(...buildSidechainHoldControlFilters("narrationControlRaw", "narrationControl", mixConfig.duckHoldMs, sidechainControlPad));
          filter.push(`[music][narrationControl]${sidechain},${exactTrackTail}[duckedMusic]`);
          mix.push("[original]", "[duckedMusic]", "[narrationMix]");
        } else if (duckByOriginal) {
          filter.push("[original]asplit=2[originalMix][originalControlRaw]");
          filter.push(...buildSidechainHoldControlFilters("originalControlRaw", "originalControl", mixConfig.duckHoldMs, sidechainControlPad));
          filter.push(`[music][originalControl]${sidechain},${exactTrackTail}[duckedMusic]`);
          mix.push("[originalMix]", "[duckedMusic]");
          if (narration && parameters.narration) mix.push("[narration]");
        } else {
          mix.push("[original]");
          if (music && parameters.music) mix.push("[music]");
          if (narration && parameters.narration) mix.push("[narration]");
        }

        // 不按轨数归一；可选响度归一后严格按样本裁齐，再由 limiter 禁用自动增益并补偿 lookahead。
        const loudnormStage = usesLoudnorm
          ? `,loudnorm=I=${mixConfig.targetLufs}:TP=-1.5:LRA=11,aresample=48000,${lock48k},apad=whole_len=${totalSamples},atrim=end_sample=${totalSamples},asetpts=N/SR/TB`
          : "";
        filter.push(`${mix.join("")}amix=inputs=${mix.length}:duration=first:normalize=0${loudnormStage},alimiter=limit=0.95:level=false:latency=true[aout]`);
      }

      const audioMapArgs = audioDecision.mode === "stream_copy"
        ? ["-map", `${audioDecision.fileIndex}:a:0`]
        : ["-map", "[aout]"];
      const audioEncodeArgs = audioDecision.mode === "stream_copy"
        ? ["-c:a", "copy"]
        : requestedAudioCodec === "alac"
          ? ["-c:a", "alac", "-ar", "48000", "-ac", "2"]
          : ["-c:a", "aac", "-b:a", `${requestedAudioBitrateKbps ?? 192}k`, "-ar", "48000", "-ac", "2"];

      let args: string[];
      if (strategy.mode === "staged_copy") {
        const hasAudioFilter = filter.length > 0;
        args = [
          "-y", "-hide_banner", "-loglevel", "error",
          ...(hasAudioFilter ? ["-filter_threads", renderThreads, "-filter_complex_threads", renderThreads] : []),
          ...inputArgs.flat(),
          ...(hasAudioFilter ? ["-filter_complex", filter.join(";")] : []),
          "-map", "0:v:0",
          ...audioMapArgs,
          "-c:v", "copy",
          "-video_track_timescale", String(parameters.fps * 1000),
          ...audioEncodeArgs,
          "-movflags", "+faststart",
          "-f", "mp4",
          temporary,
        ];
        if (captions) {
          try {
            const layoutReport = inspectSubtitleLayout(
              captions.cues,
              captions.style,
              captions.layout,
              parameters.width,
              parameters.height,
              targetMs,
            );
            if (!layoutReport.ok) {
              throw new Error(layoutReport.issues.map(issue => issue.message).join(" "));
            }
            if (!captions.cues.length) throw new Error("剪辑范围内没有可封装的字幕。");
            await writeFile(path.join(attemptDir, "track.srt"), subtitleText(captions.cues, "srt"), "utf8");
            const insertInputAt = hasAudioFilter ? args.indexOf("-filter_complex") : args.indexOf("-map");
            args.splice(insertInputAt, 0, "-f", "srt", "-i", "track.srt");
            args.splice(args.indexOf("-c:v"), 0, "-map", `${inputArgs.length}:s:0`, "-c:s", "mov_text", "-metadata:s:s:0", "title=Frame");
          } catch (error) {
            return this.terminal(input.attemptId, "failed", error instanceof Error ? error.message : String(error));
          }
        } else if (passthroughSoftSubtitlePath) {
          this.attachPassthroughSoftSubtitle(args, inputArgs.length, passthroughSoftSubtitlePath);
        }
      } else {
        // 提高 mixed_concat 成片画质并优先保证 1080p 移动/全平台兼容性：H.264 High@L4.1（60fps 升 L4.2）+ veryfast CRF 18 + yuv420p + faststart；
        // 同时按有界线程数限定滤镜与编码器，避免 2 CPU / 2 GiB 环境下多路 1080p 混剪触发内存峰值过高。
        args = ["-y", "-hide_banner", "-loglevel", "error", "-filter_threads", renderThreads, "-filter_complex_threads", renderThreads, ...inputArgs.flat(),
          "-filter_complex", filter.join(";"), "-map", "[vout]", ...audioMapArgs,
          "-r:v", String(parameters.fps), "-fps_mode:v", "cfr", "-c:v", "libx264", "-threads", renderThreads, "-preset", "veryfast", "-crf", "18", "-profile:v", "high", "-level:v", h264Level, "-pix_fmt", "yuv420p", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", ...audioEncodeArgs,
          "-movflags", "+faststart", "-f", "mp4", temporary];
        try {
          if (captions) {
            await this.writeCaptions(captions, parameters, args, inputArgs.length, attemptDir, targetMs);
          } else if (passthroughSoftSubtitlePath) {
            this.attachPassthroughSoftSubtitle(args, inputArgs.length, passthroughSoftSubtitlePath);
          }
          if (patchFilters.length) {
            attachEffectWitness(args, {
              parameters, totalFrames, attemptDir,
              beforeLabel: concatVideoLabel,
              afterLabel: hasCards ? "vbase" : "vout",
            });
          }
        } catch (error) {
          // 启动 ffmpeg 前的参数装配失败必须落明确 failed 收据以释放本地唯一并发槽位，不可上抛变成无收据 unknown 死锁。
          return this.terminal(input.attemptId, "failed", error instanceof Error ? error.message : String(error));
        }
      }
      begin("ffmpeg");
      outcome = await this.runFfmpeg(input.attemptId, args, signal, attemptDir);
    } finally {
      await stageCleanup?.();
    }
    if (outcome.kind !== "completed") {
      return this.terminal(input.attemptId, outcome.kind === "terminated" ? "cancelled" : "failed", outcome.detail ?? "本地渲染进程未成功结束。");
    }
    const audioMode: FinishingAudioMode = audioDecision.mode;
    const qcExpectation: FinalCutExpectation = {
      width: parameters.width,
      height: parameters.height,
      fps: parameters.fps,
      expectedDurationMs: targetMs,
      exactCutClock: true,
      expectAudio: true,
      expectAudibleAudio: hasAudibleOriginal || hasAudibleNarration || hasAudibleMusic,
      expectedAudioSampleRate: audioDecision.mode === "stream_copy" ? audioDecision.sampleRate : 48000,
      expectedAudioChannels: audioDecision.mode === "stream_copy" ? audioDecision.channels : 2,
      ...(requestedAudioCodec === "alac" ? { allowedAudioCodecs: ["alac"] as const } : {}),
      ...(audioDecision.mode === "stream_copy" ? { audioStreamCopied: true } : {}),
      audioMode,
      ...(audioDecision.mode === "reencoded_fallback" ? { audioFallbackReason: audioDecision.reason } : {}),
      ...(captions ? { subtitles: captions } : {}),
      ...(parameters.dataCards ? { dataCards: parameters.dataCards } : {}),
    };
    begin("finalCutQc");
    const qc = await inspectFinalCut(temporary, qcExpectation, {
      ...(this.options.ffmpegPath ? { ffmpegPath: this.options.ffmpegPath } : {}),
      ...(this.options.ffprobePath ? { ffprobePath: this.options.ffprobePath } : {}),
      ...(signal ? { signal } : {}),
    });
    if (!qc.ok || !qc.facts) {
      return this.terminal(input.attemptId, "failed", `混音输出终剪检查未通过：${qc.blockingIssues.map(issue => issue.message).join(" ")}`);
    }
    if (passthroughSoftSubtitlePath && (qc.facts.subtitleStreamCount ?? 0) < 1) {
      return this.terminal(input.attemptId, "failed", "全长等长包装透传上游软字幕后未检测到输出字幕流。");
    }
    if (hasAudibleMusic && parameters.music) {
      begin("musicQc");
      const musicQc = await inspectMixedMusicOutput(
        temporary,
        {
          music: parameters.music,
          musicGain: parameters.music.gain,
          hasDialogue: hasAudibleOriginal || hasAudibleNarration,
          targetLufs: mixConfig.targetLufs,
          expectedDurationMs: targetMs,
        },
        {
          ...(this.options.ffmpegPath ? { ffmpegPath: this.options.ffmpegPath } : {}),
          ...(signal ? { signal } : {}),
        },
      );
      trackedWarnings.push(...musicQc.warnings);
    }
    const outputFacts = qc.facts;
    const detail = appendFinishingQcWarnings(
      serializeFinishingQcReceipt(qc),
      trackedWarnings,
    );
    begin("effectVerification");
    let persistedDetail: string;
    try {
      persistedDetail = await verifyRenderedEffects({
        detail, file: temporary, parameters, totalFrames, attemptDir,
        trackedOverlays: preparedTrackedOverlays,
        ...(this.options.ffmpegPath ? { ffmpegPath: this.options.ffmpegPath } : {}),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (signal?.aborted) return this.terminal(input.attemptId, "cancelled", "本地渲染已停止。");
      return this.terminal(input.attemptId, "failed", error instanceof Error ? error.message : String(error));
    }
    if (signal?.aborted) return this.terminal(input.attemptId, "cancelled", "本地渲染已停止。");
    const persistedReceipt = parseFinishingQcReceipt(persistedDetail);
    if (!persistedReceipt || !persistedReceipt.ok) {
      throw new Error("终剪质检回执序列化校验失败，未落盘成片。");
    }
    // 先证据后成片：先计算临时成片内容摘要并原子落盘旁路收据，再把成片改名到确定性路径，避免 rename 后 persist 前中断丢失口型与配乐细节。
    begin("persist");
    const preparedOutput = await this.blobs.prepareFile(temporary);
    if (signal?.aborted) return this.terminal(input.attemptId, "cancelled", "本地渲染已停止。");
    await writeFinishingQcSidecar(attemptDir, {
      attemptId: input.attemptId,
      outputDigest: preparedOutput.digest,
      detail: persistedDetail,
    });
    if (signal?.aborted) return this.terminal(input.attemptId, "cancelled", "本地渲染已停止。");
    await rename(temporary, finalFile);
    const blob = await this.blobs.persistFromFileAsync(run.owner_id, run.conversation_id, finalFile, "video/mp4", outputFacts.durationMs);
    if (blob.digest !== preparedOutput.digest) {
      throw new Error("成片落库摘要与终剪质检收据绑定摘要不一致。");
    }
    this.db.transaction(() => recordAttemptOutput(this.db, this.clock(), input.attemptId,
      { blobId: blob.id, digest: blob.digest, exitKind: "completed", detail: persistedDetail }))();
    committedEffects = true;
    await this.effectPool.commit(effects.snapshot);
    committedStageCache = true;
    if (stageSnapshot) await this.stageChunkCache.commit(stageSnapshot);
    return this.succeeded(input.attemptId, blob.id, blob.digest, "video/mp4", persistedReceipt.warnings);
    } finally {
      if (!committedEffects) await effects.discard();
      if (!committedStageCache) await disposeStageChunkSnapshot(stageSnapshot);
    }
  }

  // code_project：冻结工程逐文件恢复到本次 run+operation 的独立工作区执行；媒体输入按槽位落成
  // inputs/<slot>.<扩展名>，输出按声明的媒体类型探测验收。执行身份固定为冻结 run 的
  // 单个操作（同 run 不同操作互不共享目录，旧操作的残留不能冒充本操作产物）；
  // 不复用编辑工作区；入口退出码非 0 或输出不可读即失败，本地 render 不重试。
  private async submitCodeProject(input: ExecutionInput, run: ReturnType<typeof runRow>,
    parameters: CodeProjectParameters, signal?: AbortSignal): Promise<ExecutionObservation> {
    if (!this.creative) return this.terminal(input.attemptId, "failed", "隔离创作环境未装配，无法执行代码工程。");
    const revision = this.db.prepare("SELECT content_json FROM artifact_revisions WHERE artifact_id=? AND id=?")
      .get(parameters.projectRevision.artifactId, parameters.projectRevision.revisionId) as { content_json: string } | undefined;
    if (!revision) return this.terminal(input.attemptId, "failed", "冻结工程修订不存在，无法执行。");
    const content = JSON.parse(revision.content_json) as CreativeProjectContent;
    const workspace = { conversationId: run.conversation_id, workId: run.work_id, executionId: `${run.id}:${input.operationId}`, scope: "execution" as const };
    const attemptDir = path.join(this.options.workRoot, input.attemptId);
    await mkdir(attemptDir, { recursive: true, mode: 0o700 });
    if (signal?.aborted) return this.terminal(input.attemptId, "cancelled", "本地渲染已停止。");
    // 执行边界核对封存镜像身份：工程冻结时的 runtimeImage 必须与宿主当前固定镜像一致，
    // 不默认 tag 不变、不自动换镜像；不匹配即如实失败。
    const image = await this.creative.imageId(workspace);
    if (image !== content.runtimeImage) {
      return this.terminal(input.attemptId, "failed",
        `工程封存于执行镜像 ${content.runtimeImage}，当前宿主是 ${image}；环境不匹配，本工程不能在此宿主执行。`);
    }
    if (parameters.expectedMediaKind === "image_set") {
      return this.submitCodeProjectImageSet(input, run, parameters, content, workspace, attemptDir, signal);
    }
    const temporary = path.join(attemptDir, "output.part");
    const finalFile = path.join(attemptDir, codeProjectOutputFile(parameters));
    let executionTail = Buffer.alloc(0);
    let stage = "恢复工程";
    try {
      for (const file of content.files) {
        stage = `恢复文件 ${file.relativePath}`;
        const blob = this.blobs.get(run.owner_id, file.blobId);
        assertCreativeFileFits(file.relativePath, blob.size_bytes, `操作「${input.operationId}」冻结文件「${file.relativePath}」`);
        await this.creative.transferFile(workspace, "import_file", file.relativePath, this.blobs.filePath(blob.digest), this.blobs.transferRoot);
      }
      const inputs = input.resolvedInputs.map(resolved => {
        stage = `输入落位（slot=${resolved.slot}）`;
        const blob = this.blobs.get(run.owner_id, resolved.blobId);
        const file = codeProjectInputPath(resolved.slot, blob.mime_type as MediaContent["mimeType"]);
        assertCreativeFileFits(file, blob.size_bytes, `操作「${input.operationId}」输入槽位 ${resolved.slot}：`);
        this.blobs.verify(blob);
        return { alias: path.basename(file), file: this.blobs.filePath(blob.digest) };
      });
      if (inputs.length) await this.creative.prepareInputs(workspace, inputs, this.blobs.transferRoot);
      // 冻结工程的 entrypoint 是执行权威：argv 逐项直传进程，不经 shell 重新解释。
      stage = "执行入口";
      const execution = await this.creative.executeArgv(workspace, content.entrypoint.argv,
        { timeout: Math.ceil((this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000), inputAliases: inputs.map(input => input.alias), ...(signal ? { signal } : {}),
          // 宿主已合流 stdout/stderr；只留本次执行尾部供 read_run 展开，不新增日志协议。
          onData: chunk => { executionTail = Buffer.concat([executionTail, chunk]).subarray(-8192); } });
      if (execution.exitCode !== 0) {
        return this.terminal(input.attemptId, "failed", `工程入口命令未成功结束（exit=${execution.exitCode ?? "null"}），未生成成品。${executionTail.length ? `\n执行输出（末尾）：\n${executionTail.toString("utf8").trim()}` : ""}`);
      }
      stage = `读取声明输出 ${parameters.outputPath}`;
      await this.creative.transferFile(workspace, "export_file", parameters.outputPath, temporary, this.blobs.transferRoot);
    } catch (error) {
      if (signal?.aborted) return this.terminal(input.attemptId, "cancelled", "本地渲染已停止。");
      return this.terminal(input.attemptId, "failed", `代码工程${stage}失败：${error instanceof Error ? error.message : String(error)}；当前无法确认输出，尚未交付。${executionTail.length ? `\n执行输出（末尾）：\n${executionTail.toString("utf8").trim()}` : ""}`);
    } finally { await this.creative.destroyWorkspace(workspace, this.blobs.transferRoot); }
    // 导出完成后已可归还执行卷。最终文件保留到成品收据写入。
    let verified: { mimeType: MediaContent["mimeType"]; durationMs: number | null };
    try { verified = await this.verifyCodeProjectOutput(parameters, temporary); }
    catch (error) {
      return this.terminal(input.attemptId, "failed", `代码工程输出不可用：${error instanceof Error ? error.message : String(error)}`);
    }
    await rename(temporary, finalFile);
    const blob = await this.blobs.persistFromFileAsync(run.owner_id, run.conversation_id, finalFile, verified.mimeType, verified.durationMs);
    this.db.transaction(() => recordAttemptOutput(this.db, this.clock(), input.attemptId,
      { blobId: blob.id, digest: blob.digest, exitKind: "completed" }))();
    return this.succeeded(input.attemptId, blob.id, blob.digest, verified.mimeType);
  }

  private async submitCodeProjectImageSet(
    input: ExecutionInput,
    run: ReturnType<typeof runRow>,
    parameters: ImageSetCodeProjectParameters,
    content: CreativeProjectContent,
    workspace: { conversationId: string; workId: string; executionId: string; scope: "execution" },
    attemptDir: string,
    signal?: AbortSignal,
  ): Promise<ExecutionObservation> {
    if (!this.creative) return this.terminal(input.attemptId, "failed", "隔离创作环境未装配，无法执行代码工程。");
    const finalNames = codeProjectImageSetFiles(parameters);
    const tempFiles = finalNames.map((_, index) => path.join(attemptDir, `card-${String(index + 1).padStart(2, "0")}.part`));
    const finalFiles = finalNames.map(name => path.join(attemptDir, name));
    let executionTail = Buffer.alloc(0);
    let stage = "恢复工程";
    try {
      for (const file of content.files) {
        stage = `恢复文件 ${file.relativePath}`;
        const blob = this.blobs.get(run.owner_id, file.blobId);
        assertCreativeFileFits(file.relativePath, blob.size_bytes, `操作「${input.operationId}」冻结文件「${file.relativePath}」`);
        await this.creative.transferFile(workspace, "import_file", file.relativePath, this.blobs.filePath(blob.digest), this.blobs.transferRoot);
      }
      const inputs = input.resolvedInputs.map(resolved => {
        stage = `输入落位（slot=${resolved.slot}）`;
        const blob = this.blobs.get(run.owner_id, resolved.blobId);
        const file = codeProjectInputPath(resolved.slot, blob.mime_type as MediaContent["mimeType"]);
        assertCreativeFileFits(file, blob.size_bytes, `操作「${input.operationId}」输入槽位 ${resolved.slot}：`);
        this.blobs.verify(blob);
        return { alias: path.basename(file), file: this.blobs.filePath(blob.digest) };
      });
      if (inputs.length) await this.creative.prepareInputs(workspace, inputs, this.blobs.transferRoot);
      stage = "执行入口";
      const execution = await this.creative.executeArgv(workspace, content.entrypoint.argv, {
        timeout: Math.ceil((this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000),
        inputAliases: inputs.map(item => item.alias),
        ...(signal ? { signal } : {}),
        onData: chunk => { executionTail = Buffer.concat([executionTail, chunk]).subarray(-8192); },
      });
      if (execution.exitCode !== 0) {
        return this.terminal(
          input.attemptId,
          "failed",
          `工程入口命令未成功结束（exit=${execution.exitCode ?? "null"}），未生成套图成品。${executionTail.length ? `\n执行输出（末尾）：\n${executionTail.toString("utf8").trim()}` : ""}`,
        );
      }
      for (let index = 0; index < parameters.outputPaths.length; index++) {
        const outPath = parameters.outputPaths[index]!;
        stage = `读取套图输出 (${index + 1}/${parameters.outputPaths.length}) ${outPath}`;
        await this.creative.transferFile(workspace, "export_file", outPath, tempFiles[index]!, this.blobs.transferRoot);
      }
    } catch (error) {
      if (signal?.aborted) return this.terminal(input.attemptId, "cancelled", "本地渲染已停止。");
      return this.terminal(
        input.attemptId,
        "failed",
        `代码工程${stage}失败：${error instanceof Error ? error.message : String(error)}；当前无法确认套图输出，尚未交付。${executionTail.length ? `\n执行输出（末尾）：\n${executionTail.toString("utf8").trim()}` : ""}`,
      );
    } finally {
      await this.creative.destroyWorkspace(workspace, this.blobs.transferRoot);
    }

    const expectedMime: "image/png" | "image/jpeg" = parameters.format === "png" ? "image/png" : "image/jpeg";
    try {
      for (let index = 0; index < tempFiles.length; index++) {
        const facts = await probeImageFile(tempFiles[index]!);
        if (facts.mimeType !== expectedMime) {
          throw new Error(`第 ${index + 1} 张输出封装 ${facts.mimeType} 与声明格式 ${expectedMime} 不符。`);
        }
        if (facts.width !== parameters.width || facts.height !== parameters.height) {
          throw new Error(`第 ${index + 1} 张输出尺寸 ${facts.width}x${facts.height} 与声明 ${parameters.width}x${parameters.height} 不符。`);
        }
      }
    } catch (error) {
      return this.terminal(input.attemptId, "failed", `代码工程套图输出不可用：${error instanceof Error ? error.message : String(error)}`);
    }

    const persisted: Array<{ id: string; digest: string }> = [];
    for (let index = 0; index < tempFiles.length; index++) {
      await rename(tempFiles[index]!, finalFiles[index]!);
      const blob = await this.blobs.persistFromFileAsync(run.owner_id, run.conversation_id, finalFiles[index]!, expectedMime, null);
      persisted.push({ id: blob.id, digest: blob.digest });
    }
    const detail = serializeImageSetAttemptReceipt(persisted, expectedMime);
    const primary = persisted[0]!;
    this.db.transaction(() =>
      recordAttemptOutput(this.db, this.clock(), input.attemptId, {
        blobId: primary.id,
        digest: primary.digest,
        exitKind: "completed",
        detail,
      }),
    )();
    return this.imageSetSucceeded(input.attemptId, persisted, expectedMime, parameters);
  }

  private imageSetSucceeded(
    attemptId: string,
    persisted: ReadonlyArray<{ id: string; digest: string }>,
    mimeType: "image/png" | "image/jpeg",
    parameters: ImageSetCodeProjectParameters,
  ): ExecutionObservation {
    const primary = persisted[0]!;
    const blobs = persisted.map((item, index) => {
      const caption = parameters.captions?.[index];
      return {
        id: item.id,
        digest: item.digest,
        mimeType,
        width: parameters.width,
        height: parameters.height,
        ...(typeof caption === "string" ? { caption } : {}),
      };
    }) as NonNullable<ExecutionObservation["blobs"]>;
    return {
      observationId: this.deterministicId(attemptId, "succeeded"),
      attemptId,
      state: "succeeded",
      providerTaskId: null,
      blob: { id: primary.id, digest: primary.digest, mimeType },
      blobs,
      observedAt: this.stableTime(attemptId),
      message: `本地代码工程渲染完成（共 ${persisted.length} 张套图）。`,
      billing: null,
    };
  }

  // 按声明媒体类型探测并核对成品；探测失败抛 Invalid*，封装/规格不符抛普通 Error。
  private async verifyCodeProjectOutput(parameters: SingleOutputCodeProjectParameters, file: string): Promise<{ mimeType: MediaContent["mimeType"]; durationMs: number | null }> {
    if (parameters.expectedMediaKind === "image") {
      const facts = await probeImageFile(file);
      if (facts.mimeType !== (parameters.format === "png" ? "image/png" : "image/jpeg")) throw new Error("输出封装与声明格式不符。");
      if (facts.width !== parameters.width || facts.height !== parameters.height) {
        throw new Error(`输出尺寸 ${facts.width}x${facts.height} 与声明 ${parameters.width}x${parameters.height} 不符。`);
      }
      return { mimeType: facts.mimeType, durationMs: null };
    }
    if (parameters.expectedMediaKind === "audio") {
      const facts = await probeAudioOutputFile(file);
      if (facts.mimeType !== (parameters.format === "wav" ? "audio/wav" : "audio/mpeg")) throw new Error("输出封装与声明格式不符。");
      if (facts.sampleRate !== parameters.sampleRate || facts.channels !== parameters.channels) {
        throw new Error(`输出采样规格 ${facts.sampleRate}Hz/${facts.channels} 声道与声明 ${parameters.sampleRate}Hz/${parameters.channels} 声道不符。`);
      }
      return { mimeType: facts.mimeType, durationMs: facts.durationMs };
    }
    const facts = await probeVideoFile(file, this.options.ffprobePath);
    if (facts.mimeType !== "video/mp4") throw new Error("输出不是 MP4 视频。");
    if (facts.width !== parameters.width || facts.height !== parameters.height || !isMatchingFrameRate(facts, parameters.fps)) {
      throw new Error(`输出规格 ${facts.width}x${facts.height}@${facts.frameRate ?? "?"}fps 与声明 ${parameters.width}x${parameters.height}@${parameters.fps}fps 不符。`);
    }
    return { mimeType: "video/mp4", durationMs: facts.durationMs };
  }

  private renderParametersOf(runId: string, operationId: string): RenderParameters | null {
    const row = this.db.prepare("SELECT spec_json FROM production_operations WHERE run_id=? AND id=?").get(runId, operationId) as { spec_json: string } | undefined;
    if (!row) return null;
    const spec = JSON.parse(row.spec_json) as { kind?: string; parameters?: RenderParameters };
    return spec.kind === "render" && spec.parameters ? spec.parameters : null;
  }

  query(query: RecoveryQuery): Promise<ExecutionObservation> {
    return withAttemptFiles(this.db, this.options.workRoot, query.attemptId, () => this.recover(query));
  }

  private async recover(query: RecoveryQuery): Promise<ExecutionObservation> {
    const run = runRow(this.db, query.runId);
    const renderParameters = this.renderParametersOf(query.runId, query.operationId);
    const receipt = attemptOutput(this.db, query.attemptId);
    if (receipt?.blob_id && receipt.digest) {
      try {
        const blob = this.blobs.get(run.owner_id, receipt.blob_id);
        if (blob.digest === receipt.digest) {
          this.blobs.verify(blob);
          if (renderParameters?.assembly === "code_project" && renderParameters.expectedMediaKind === "image_set") {
            const expectedMime: "image/png" | "image/jpeg" = renderParameters.format === "png" ? "image/png" : "image/jpeg";
            const ordinalCards = parseImageSetAttemptReceipt(receipt.detail);
            if (ordinalCards && ordinalCards.length === renderParameters.outputPaths.length) {
              const allPersisted: Array<{ id: string; digest: string }> = [];
              let allValid = ordinalCards[0]?.blobId === blob.id && ordinalCards[0]?.digest === blob.digest && blob.mime_type === expectedMime;
              for (let idx = 0; idx < ordinalCards.length && allValid; idx++) {
                const card = ordinalCards[idx]!;
                if (card.ordinal !== idx + 1 || card.mimeType !== expectedMime) { allValid = false; break; }
                const cardBlob = this.blobs.get(run.owner_id, card.blobId);
                if (cardBlob.digest !== card.digest || cardBlob.mime_type !== expectedMime) { allValid = false; break; }
                this.blobs.verify(cardBlob);
                allPersisted.push({ id: cardBlob.id, digest: cardBlob.digest });
              }
              if (allValid) {
                return this.imageSetSucceeded(query.attemptId, allPersisted, expectedMime, renderParameters);
              }
            } else {
              const extras = parseAttemptAdditionalOutputs(receipt.detail);
              if (1 + extras.length === renderParameters.outputPaths.length) {
                const allPersisted: Array<{ id: string; digest: string }> = [{ id: blob.id, digest: blob.digest }];
                let allValid = blob.mime_type === expectedMime;
                for (let idx = 0; idx < extras.length && allValid; idx++) {
                  const extra = extras[idx]!;
                  if (extra.ordinal !== idx + 2) { allValid = false; break; }
                  const extraBlob = this.blobs.get(run.owner_id, extra.blobId);
                  if (extraBlob.digest !== extra.digest || extraBlob.mime_type !== expectedMime) { allValid = false; break; }
                  this.blobs.verify(extraBlob);
                  allPersisted.push({ id: extraBlob.id, digest: extraBlob.digest });
                }
                if (allValid) {
                  return this.imageSetSucceeded(query.attemptId, allPersisted, expectedMime, renderParameters);
                }
              }
            }
          } else {
            const qcWarnings = parseFinishingQcReceipt(receipt.detail)?.warnings ?? [];
            return this.succeeded(query.attemptId, blob.id, blob.digest, blob.mime_type, qcWarnings);
          }
        }
      } catch (error) {
        // 成品已归档或物理文件缺失：如实继续恢复/返回未知，等待人工核对。
        if (!(error instanceof AgentError)) throw error;
      }
    }
    if (receipt?.exit_kind === "failed") {
      const guardReceipt = parseFfmpegMemoryGuardReceipt(receipt.detail);
      return this.terminal(query.attemptId, "failed", guardReceipt?.userMessage ?? receipt.detail ?? "本地渲染未成功。");
    }
    if (receipt?.exit_kind === "terminated") return this.terminal(query.attemptId, "cancelled", receipt.detail ?? "本地渲染已停止。");
    // 收据缺失但确定性位置已有完整成品：重新探测并补齐收据（文件完成而业务未提交的窗口）。
    if (renderParameters?.assembly === "code_project") return this.adoptCodeProjectFile(query.attemptId, run, renderParameters);
    if (renderParameters?.assembly === "audio_podcast") return this.adoptAudioPodcastFile(query.attemptId, run, renderParameters);
    const attemptDir = path.join(this.options.workRoot, query.attemptId);
    const finalFile = path.join(attemptDir, "output.mp4");
    let facts: VideoFileFacts;
    try { facts = await probeVideoFile(finalFile, this.options.ffprobePath); }
    catch (error) {
      if (!(error instanceof InvalidVideoFile)) throw error;
      // 成品尚不可读：稳定 unknown，保留本地占用，不自动重新渲染。
      return this.stableUnknown(query.attemptId, "本地执行没有退出证据；保留本地执行占用，不会重新渲染或重新提交。");
    }
    const blob = await this.blobs.persistFromFileAsync(run.owner_id, run.conversation_id, finalFile, "video/mp4", facts.durationMs);
    if (renderParameters?.assembly === "mixed_concat") {
      const sidecar = await readVerifiedFinishingQcSidecar(attemptDir, {
        attemptId: query.attemptId,
        outputDigest: blob.digest,
      });
      const detail = sidecar.status === "verified"
        ? sidecar.detail
        : serializeUnverifiedRecoveryQcReceipt(facts, this.clock(), sidecar.reason);
      const warnings = sidecar.status === "verified"
        ? sidecar.receipt.warnings
        : [sidecar.reason];
      this.db.transaction(() => recordAttemptOutput(this.db, this.clock(), query.attemptId,
        { blobId: blob.id, digest: blob.digest, exitKind: "completed", detail }))();
      return this.succeeded(query.attemptId, blob.id, blob.digest, "video/mp4", warnings);
    }
    this.db.transaction(() => recordAttemptOutput(this.db, this.clock(), query.attemptId,
      { blobId: blob.id, digest: blob.digest, exitKind: "completed" }))();
    return this.succeeded(query.attemptId, blob.id, blob.digest);
  }

  private async submitAudioPodcast(
    input: ExecutionInput,
    run: ReturnType<typeof runRow>,
    parameters: AudioPodcastParameters,
    signal?: AbortSignal,
  ): Promise<ExecutionObservation> {
    const sampleRate: 44100 | 48000 = parameters.sampleRate ?? 44100;
    const targetLufs = parameters.targetLufs ?? -16;
    const outFormat: "mp3" | "wav" = parameters.format ?? "mp3";
    const bitrateKbps: 128 | 192 | 256 = parameters.bitrateKbps ?? 192;
    const outMime: "audio/mpeg" | "audio/wav" = outFormat === "wav" ? "audio/wav" : "audio/mpeg";

    const filesBySlot = new Map<number, { path: string; facts: AudioOutputFacts }>();
    const filesByDigest = new Map<string, { path: string; facts: AudioOutputFacts }>();
    for (const resolved of input.resolvedInputs) {
      let file = filesByDigest.get(resolved.digest);
      if (!file) {
        const filePath = this.blobs.filePath(resolved.digest);
        let facts: AudioOutputFacts;
        try {
          facts = await probeAudioOutputFile(filePath, signal);
        } catch (error) {
          return this.terminal(
            input.attemptId,
            "failed",
            `播客音频输入不可读：${error instanceof Error ? error.message : String(error)}`,
          );
        }
        file = { path: filePath, facts };
        filesByDigest.set(resolved.digest, file);
      }
      filesBySlot.set(resolved.slot, file);
    }

    const inputArgs: string[] = [];
    const filterParts: string[] = [];
    const segOutLabels: string[] = [];
    const segmentTimings: AudioPodcastSegmentTiming[] = [];
    const chapters: PodcastChapterInput[] = [];
    let cursorSamples = 0;

    for (let segIdx = 0; segIdx < parameters.segments.length; segIdx++) {
      const seg = parameters.segments[segIdx]!;
      const file = filesBySlot.get(seg.inputSlot);
      if (!file) {
        return this.terminal(input.attemptId, "failed", `播客音频输入槽位 ${seg.inputSlot} 缺失，未生成整集音频。`);
      }
      const startMs = seg.startMs ?? 0;
      if (startMs >= file.facts.durationMs) {
        return this.terminal(
          input.attemptId,
          "failed",
          `第 ${segIdx + 1} 段播客音频起点 ${(startMs / 1000).toFixed(2)}s 超出源文件时长 ${(file.facts.durationMs / 1000).toFixed(2)}s。`,
        );
      }
      const remainingMs = file.facts.durationMs - startMs;
      if (seg.durationMs !== undefined && seg.durationMs > remainingMs + 25) {
        return this.terminal(
          input.attemptId,
          "failed",
          `第 ${segIdx + 1} 段播客音频截取 ${(seg.durationMs / 1000).toFixed(2)}s 超出源文件剩余可用时长 ${(remainingMs / 1000).toFixed(2)}s。`,
        );
      }
      const effectiveDurMs = seg.durationMs !== undefined ? Math.min(seg.durationMs, remainingMs) : remainingMs;
      const pauseAfterMs = seg.pauseAfterMs ?? 0;

      const startSamples = Math.max(0, Math.round((startMs / 1000) * sampleRate));
      const durSamples = Math.max(1, Math.round((effectiveDurMs / 1000) * sampleRate));
      const pauseSamples = Math.max(0, Math.round((pauseAfterMs / 1000) * sampleRate));

      const timelineStartMs = Math.round((cursorSamples / sampleRate) * 1000);
      const timelineEndMs = Math.round(((cursorSamples + durSamples) / sampleRate) * 1000);

      const cleanSpeaker = seg.speaker?.trim();
      const cleanChapter = seg.chapterTitle?.trim();
      if (cleanChapter) {
        chapters.push({
          offsetMs: timelineStartMs,
          title: cleanChapter,
          ...(cleanSpeaker ? { speaker: cleanSpeaker } : {}),
        });
      }
      segmentTimings.push({
        index: segIdx,
        inputSlot: seg.inputSlot,
        sourceStartMs: startMs,
        durationMs: Math.round((durSamples / sampleRate) * 1000),
        pauseAfterMs: Math.round((pauseSamples / sampleRate) * 1000),
        timelineStartMs,
        timelineEndMs,
        ...(cleanSpeaker ? { speaker: cleanSpeaker } : {}),
        ...(cleanChapter ? { chapterTitle: cleanChapter } : {}),
      });

      const ffmpegInputIdx = segIdx;
      inputArgs.push("-i", file.path);
      const label = `pseg${segIdx}`;
      segOutLabels.push(`[${label}]`);
      filterParts.push(
        `[${ffmpegInputIdx}:a]aresample=${sampleRate},aformat=sample_fmts=fltp:channel_layouts=stereo,`
        + `atrim=start_sample=${startSamples}:end_sample=${startSamples + durSamples},asetpts=PTS-STARTPTS`
        + (pauseSamples > 0 ? `,apad=pad_len=${pauseSamples}` : "")
        + `[${label}]`,
      );
      cursorSamples += durSamples + pauseSamples;
    }

    const totalSpeechSamples = Math.max(1, cursorSamples);
    const totalDurationSec = totalSpeechSamples / sampleRate;
    filterParts.push(`${segOutLabels.join("")}concat=n=${segOutLabels.length}:v=0:a=1[speech_bus]`);

    let preLoudLabel = "speech_bus";
    const musicCfg = parameters.music;
    const musicGain = musicCfg ? (musicCfg.gain ?? 0.18) : 0;
    if (musicCfg && musicGain > 0) {
      const musicFile = filesBySlot.get(musicCfg.inputSlot);
      if (!musicFile) {
        return this.terminal(input.attemptId, "failed", `播客背景音乐输入槽位 ${musicCfg.inputSlot} 缺失。`);
      }
      const musicInputIdx = parameters.segments.length;
      inputArgs.push("-stream_loop", "-1", "-i", musicFile.path);
      const fadeChains: string[] = [];
      const fadeInMs = musicCfg.fadeInMs ?? 0;
      const fadeOutMs = musicCfg.fadeOutMs ?? 0;
      if (fadeInMs > 0) {
        fadeChains.push(`afade=t=in:st=0:d=${Math.min(totalDurationSec, fadeInMs / 1000).toFixed(3)}`);
      }
      if (fadeOutMs > 0) {
        const dSec = Math.min(totalDurationSec, fadeOutMs / 1000);
        const stSec = Math.max(0, totalDurationSec - dSec);
        fadeChains.push(`afade=t=out:st=${stSec.toFixed(3)}:d=${dSec.toFixed(3)}`);
      }
      filterParts.push(
        `[${musicInputIdx}:a]aresample=${sampleRate},aformat=sample_fmts=fltp:channel_layouts=stereo,`
        + `atrim=end_sample=${totalSpeechSamples},asetpts=PTS-STARTPTS,`
        + `volume=${musicGain.toFixed(4)}`
        + (fadeChains.length > 0 ? `,${fadeChains.join(",")}` : "")
        + `[bgm_bus]`,
      );
      if (musicCfg.duckUnderSpeech !== false) {
        filterParts.push(`[speech_bus]asplit=2[speech_main][speech_sc]`);
        filterParts.push(
          `[bgm_bus][speech_sc]sidechaincompress=threshold=0.02:ratio=6:attack=25:release=380:makeup=1[bgm_ducked]`,
        );
        // amix=inputs=2 默认各 0.5 权重，乘以 volume=2 无损还原 1:1 求和且跨全版本 FFmpeg 兼容
        filterParts.push(
          `[speech_main][bgm_ducked]amix=inputs=2:duration=first:dropout_transition=0,volume=2[mixed_bus]`,
        );
      } else {
        filterParts.push(
          `[speech_bus][bgm_bus]amix=inputs=2:duration=first:dropout_transition=0,volume=2[mixed_bus]`,
        );
      }
      preLoudLabel = "mixed_bus";
    }

    const outSampleFmt = outFormat === "wav" ? "s16" : "fltp";
    filterParts.push(
      `[${preLoudLabel}]loudnorm=I=${targetLufs}:TP=-1.5:LRA=11,`
      + `aresample=${sampleRate},aformat=sample_fmts=${outSampleFmt}:channel_layouts=stereo[aout]`,
    );

    const attemptDir = path.join(this.options.workRoot, input.attemptId);
    await mkdir(attemptDir, { recursive: true, mode: 0o700 });
    if (signal?.aborted) return this.terminal(input.attemptId, "cancelled", "本地渲染已停止。");

    const temporary = path.join(attemptDir, "output.part");
    const finalFile = path.join(attemptDir, outFormat === "wav" ? "output.wav" : "output.mp3");
    const codecArgs = outFormat === "wav"
      ? ["-c:a", "pcm_s16le", "-ar", String(sampleRate), "-ac", "2", "-f", "wav"]
      : ["-c:a", "libmp3lame", "-b:a", `${bitrateKbps}k`, "-ar", String(sampleRate), "-ac", "2", "-f", "mp3"];

    const args = [
      "-y",
      "-hide_banner",
      "-loglevel", "error",
      ...inputArgs,
      "-filter_complex", filterParts.join(";"),
      "-map", "[aout]",
      "-vn",
      ...codecArgs,
      temporary,
    ];

    const outcome = await this.runFfmpeg(input.attemptId, args, signal);
    if (outcome.kind !== "completed") {
      return this.terminal(
        input.attemptId,
        outcome.kind === "terminated" ? "cancelled" : "failed",
        outcome.detail ?? "本地播客音频渲染进程未成功结束。",
      );
    }

    let verified: AudioOutputFacts;
    try {
      verified = await probeAudioOutputFile(temporary, signal);
      if (verified.mimeType !== outMime) {
        throw new Error(`播客输出封装 ${verified.mimeType} 与声明 ${outMime} 不符。`);
      }
      if (verified.sampleRate !== sampleRate) {
        throw new Error(`播客输出采样率 ${verified.sampleRate}Hz 与声明 ${sampleRate}Hz 不符。`);
      }
    } catch (error) {
      return this.terminal(
        input.attemptId,
        "failed",
        `播客音频输出校验未通过：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    await rename(temporary, finalFile);
    const blob = await this.blobs.persistFromFileAsync(
      run.owner_id,
      run.conversation_id,
      finalFile,
      outMime,
      verified.durationMs,
    );

    const shownotes = buildPodcastShownotes({
      summary: run.title,
      chapters,
    });
    const podcastReceipt: AudioPodcastReceipt = {
      targetLufs,
      sampleRate,
      format: outFormat,
      totalDurationMs: verified.durationMs,
      chapters,
      segments: segmentTimings,
      shownotes,
    };
    const detail = canonicalJson({ audioPodcast: podcastReceipt });
    this.db.transaction(() =>
      recordAttemptOutput(this.db, this.clock(), input.attemptId, {
        blobId: blob.id,
        digest: blob.digest,
        exitKind: "completed",
        detail,
      }),
    )();
    return this.succeeded(input.attemptId, blob.id, blob.digest, outMime);
  }

  private async adoptAudioPodcastFile(
    attemptId: string,
    run: ReturnType<typeof runRow>,
    parameters: AudioPodcastParameters,
  ): Promise<ExecutionObservation> {
    const outFormat: "mp3" | "wav" = parameters.format ?? "mp3";
    const outMime: "audio/mpeg" | "audio/wav" = outFormat === "wav" ? "audio/wav" : "audio/mpeg";
    const sampleRate: 44100 | 48000 = parameters.sampleRate ?? 44100;
    const finalFile = path.join(this.options.workRoot, attemptId, outFormat === "wav" ? "output.wav" : "output.mp3");
    let verified: AudioOutputFacts;
    try {
      verified = await probeAudioOutputFile(finalFile);
    } catch (error) {
      if (error instanceof InvalidAudioOutput) {
        return this.stableUnknown(attemptId, "本地执行没有退出证据；保留本地执行占用，不会重新渲染或重新提交。");
      }
      throw error;
    }
    if (verified.mimeType !== outMime || verified.sampleRate !== sampleRate) {
      return this.terminal(attemptId, "failed", "恢复的播客输出规格与冻结声明不符。");
    }
    const blob = await this.blobs.persistFromFileAsync(run.owner_id, run.conversation_id, finalFile, outMime, verified.durationMs);
    this.db.transaction(() =>
      recordAttemptOutput(this.db, this.clock(), attemptId, {
        blobId: blob.id,
        digest: blob.digest,
        exitKind: "completed",
      }),
    )();
    return this.succeeded(attemptId, blob.id, blob.digest, outMime);
  }

  // code_project 成品窗口恢复：确定性位置按声明重新验收并补齐收据；不可读沿用稳定 unknown。
  private async adoptCodeProjectFile(attemptId: string, run: ReturnType<typeof runRow>, parameters: CodeProjectParameters): Promise<ExecutionObservation> {
    if (parameters.expectedMediaKind === "image_set") {
      const expectedMime: "image/png" | "image/jpeg" = parameters.format === "png" ? "image/png" : "image/jpeg";
      const finalFiles = codeProjectImageSetFiles(parameters).map(name => path.join(this.options.workRoot, attemptId, name));
      try {
        for (let index = 0; index < finalFiles.length; index++) {
          const facts = await probeImageFile(finalFiles[index]!);
          if (facts.mimeType !== expectedMime || facts.width !== parameters.width || facts.height !== parameters.height) {
            throw new Error(`第 ${index + 1} 张套图输出规格与冻结声明不符。`);
          }
        }
      } catch (error) {
        if (error instanceof InvalidImageFile) {
          return this.stableUnknown(attemptId, "本地执行没有退出证据；保留本地执行占用，不会重新渲染或重新提交。");
        }
        throw error;
      }
      const persisted: Array<{ id: string; digest: string }> = [];
      for (const file of finalFiles) {
        const blob = await this.blobs.persistFromFileAsync(run.owner_id, run.conversation_id, file, expectedMime, null);
        persisted.push({ id: blob.id, digest: blob.digest });
      }
      const detail = serializeImageSetAttemptReceipt(persisted, expectedMime);
      const primary = persisted[0]!;
      this.db.transaction(() =>
        recordAttemptOutput(this.db, this.clock(), attemptId, {
          blobId: primary.id,
          digest: primary.digest,
          exitKind: "completed",
          detail,
        }),
      )();
      return this.imageSetSucceeded(attemptId, persisted, expectedMime, parameters);
    }
    const finalFile = path.join(this.options.workRoot, attemptId, codeProjectOutputFile(parameters));
    let verified: { mimeType: MediaContent["mimeType"]; durationMs: number | null };
    try { verified = await this.verifyCodeProjectOutput(parameters, finalFile); }
    catch (error) {
      if (error instanceof InvalidImageFile || error instanceof InvalidAudioOutput || error instanceof InvalidVideoFile) {
        return this.stableUnknown(attemptId, "本地执行没有退出证据；保留本地执行占用，不会重新渲染或重新提交。");
      }
      throw error;
    }
    const blob = await this.blobs.persistFromFileAsync(run.owner_id, run.conversation_id, finalFile, verified.mimeType, verified.durationMs);
    this.db.transaction(() => recordAttemptOutput(this.db, this.clock(), attemptId,
      { blobId: blob.id, digest: blob.digest, exitKind: "completed" }))();
    return this.succeeded(attemptId, blob.id, blob.digest, verified.mimeType);
  }

  async cancel(query: RecoveryQuery): Promise<ExecutionObservation> {
    const tracked = this.tracked.get(query.attemptId);
    if (!tracked) return this.stableUnknown(query.attemptId, "没有仍在运行的本地渲染进程，尚未确认取消。");
    tracked.markCancelled();
    tracked.child.kill("SIGTERM");
    // SIGTERM 未响应时 5 秒后升级 SIGKILL，防止僵死 ffmpeg 永久占住唯一本地槽位。
    const forceKill = setTimeout(() => {
      if (tracked.child.exitCode === null && tracked.child.signalCode === null) {
        tracked.child.kill("SIGKILL");
      }
    }, 5_000);
    forceKill.unref();
    try {
      await tracked.done;
    } finally {
      clearTimeout(forceKill);
    }
    const receipt = attemptOutput(this.db, query.attemptId);
    if (receipt?.exit_kind === "terminated") return this.terminal(query.attemptId, "cancelled", "本地渲染进程已停止。");
    if (receipt?.exit_kind === "completed" && receipt.blob_id && receipt.digest) {
      try {
        const blob = this.blobs.get(runRow(this.db, query.runId).owner_id, receipt.blob_id);
        const qcWarnings = parseFinishingQcReceipt(receipt.detail)?.warnings ?? [];
        return this.succeeded(query.attemptId, receipt.blob_id, receipt.digest, blob.mime_type, qcWarnings);
      } catch (error) {
        if (!(error instanceof AgentError)) throw error;
      }
    }
    return this.stableUnknown(query.attemptId, "本地渲染已发出停止信号，结果尚未核实。");
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.tracked.values()].map(tracked => tracked.done));
    await Promise.allSettled([this.effectPool.clear(), this.stageChunkCache.clear()]);
  }

  // —— 内部 ——

  private async runFfmpeg(attemptId: string, args: string[], signal?: AbortSignal, cwd?: string): Promise<{ kind: "completed" } | { kind: "failed" | "terminated"; detail?: string }> {
    try {
      const outcome = await runMonitoredFfmpeg(this.options.ffmpegPath ?? "ffmpeg", args, {
        ...(cwd !== undefined ? { cwd } : {}),
        ...(signal ? { signal } : {}),
        ...(this.options.timeoutMs !== undefined
          ? { hardTimeoutMs: this.options.timeoutMs }
          : { stallTimeoutMs: DEFAULT_TIMEOUT_MS }),
        ...(this.options.memoryGuard ? { memoryGuard: this.options.memoryGuard } : {}),
        onSpawn: tracked => {
          this.tracked.set(attemptId, tracked);
        },
      });
      if (outcome.kind === "failed" && outcome.memoryGuardEvent) {
        // 先将结构化内存熔断回执（含内部诊断与标志）落库，再向调用方返回简洁用户态文案；
        // 后续 this.terminal 的 COALESCE(detail, excluded.detail) 会完整保留该结构化回执而不触碰各具体渲染分支。
        const userMessage = formatFfmpegMemoryGuardUserMessage();
        const receiptDetail = serializeFfmpegMemoryGuardReceipt(outcome.memoryGuardEvent, {
          ...(outcome.detail ? { diagnostic: outcome.detail } : {}),
          userMessage,
        });
        this.db.transaction(() => recordAttemptOutput(this.db, this.clock(), attemptId, {
          exitKind: "failed",
          detail: receiptDetail,
        }))();
        return { kind: "failed", detail: userMessage };
      }
      return outcome;
    } finally {
      this.tracked.delete(attemptId);
    }
  }

  // 失败/取消的确定性观测：同一 attempt 反复查询得到同一条观测（observedAt 取运行创建时间）。
  private terminal(attemptId: string, state: "failed" | "cancelled", message: string): ExecutionObservation {
    this.db.transaction(() => recordAttemptOutput(this.db, this.clock(), attemptId, { exitKind: state === "cancelled" ? "terminated" : "failed", detail: message }))();
    return {
      observationId: this.deterministicId(attemptId, state), attemptId, state,
      providerTaskId: null, blob: null, observedAt: this.stableTime(attemptId),
      message, billing: null,
    };
  }

  private succeeded(
    attemptId: string,
    blobId: string,
    digest: string,
    mimeType: string = "video/mp4",
    qcWarnings: readonly string[] = [],
  ): ExecutionObservation {
    // 行内 mime 由本端口的媒体路径写入（已验证枚举），恢复为契约枚举后返回观测。
    const message = qcWarnings.length
      ? `本地拼接完成（质检提示：${qcWarnings.join("；")}）。`
      : "本地拼接完成。";
    return {
      observationId: this.deterministicId(attemptId, "succeeded"), attemptId, state: "succeeded",
      providerTaskId: null, blob: { id: blobId, digest, mimeType: mimeType as MediaContent["mimeType"] },
      observedAt: this.stableTime(attemptId), message, billing: null,
    };
  }

  private stableUnknown(attemptId: string, message: string): ExecutionObservation {
    return {
      observationId: this.deterministicId(attemptId, "unknown"), attemptId, state: "unknown",
      providerTaskId: null, blob: null, observedAt: this.stableTime(attemptId),
      message, billing: null,
    };
  }

  private deterministicId(attemptId: string, state: string): string {
    return `obs-${digestOf({ attemptId, scope: "local-render", state }).slice(0, 24)}`;
  }

  private stableTime(attemptId: string): string {
    const row = this.db.prepare("SELECT r.created_at AS at FROM production_runs r JOIN production_attempts a ON a.run_id=r.id WHERE a.id=?").get(attemptId) as { at: string } | undefined;
    return row?.at ?? this.clock();
  }
}
