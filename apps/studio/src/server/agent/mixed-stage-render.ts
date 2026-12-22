import { mkdir, rm, stat, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  FramingPreset,
  RenderFitMode,
  RenderParameters,
  StillMotion,
  VisualTimeAnchors,
} from "../../shared/agent/generated/contracts.js";
import { buildRetimedSourceFilter } from "./finishing-transforms.js";
import type { MixedRenderStrategyResult } from "./mixed-input-plan.js";
import { buildVisualNormalizeFilter } from "./visual-normalize.js";

export type MixedConcatParameters = Extract<RenderParameters, { assembly: "mixed_concat" }>;

export interface MixedVideoRunSpec {
  fileIndex: number;
  kind: "video" | "image";
  inputSlot: number;
  startMs: number;
  videoOffsetMs: number;
  durationMs: number;
  timelineStartMs: number;
  timelineEndMs: number;
  frames: number;
  sourceWidth?: number;
  sourceHeight?: number;
  fitMode?: RenderFitMode;
  kenBurns?: StillMotion;
  framing?: FramingPreset;
  flipHorizontal?: boolean;
  timeAnchors?: VisualTimeAnchors;
  subFrames?: number[];
}

export interface StatfsLike {
  bavail: number | bigint;
  bsize: number | bigint;
}

export type StatfsFn = (targetPath: string) => Promise<StatfsLike>;

export interface MixedStageDiskReservationOptions {
  workRoot: string;
  attemptId: string;
  dirToCheck: string;
  estimatedTempBytes: number;
  estimatedOutputBytes: number;
  maxConcurrentTempBytes?: number;
  minFreeMarginBytes?: number;
  signal?: AbortSignal;
  statfsImpl?: StatfsFn;
}

export interface MixedStageDiskReservation {
  updateProgress: (
    actualWrittenBytes: number,
    remainingEstimatedBytes: number,
  ) => Promise<{ ok: true } | { ok: false; reason: string }>;
  release: () => void;
}

export type MixedStageDiskReservationResult =
  | { ok: true; reservation: MixedStageDiskReservation }
  | { ok: false; reason: string };

const MIB = 1024 * 1024;
const DEFAULT_MIN_FREE_DISK_MARGIN_BYTES = 256 * MIB; // 256 MiB 系统安全余量

interface ActiveStageReservationEntry {
  token: symbol;
  /** 实际尚未写入磁盘的空间需求（剩余临时流 + 终稿输出），用于扣除 statfs 实时可用量且避免与已写盘字节双算。 */
  unwrittenBytes: number;
  /** 本单预计峰值总临时占用（已写盘临时流 + 剩余临时流），仅用于部署显式配置的 maxConcurrentTempBytes 保护。 */
  projectedTempBytes: number;
}

// 按规范化 workRoot 跟踪进程内所有在途分批渲染的未写入空间预留与预计总临时占用，防止并发任务叠加耗尽磁盘。
const activeStageReservations = new Map<string, Map<string, ActiveStageReservationEntry>>();

function parsePositiveBytesEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function parseOptionalPositiveBytesEnv(name: string): number | undefined {
  const raw = process.env[name]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function formatMiB(bytes: number): string {
  return `${Math.max(1, Math.ceil(bytes / MIB))} MiB`;
}

function sumOtherReservations(
  rootKey: string,
  excludeAttemptId: string,
): { unwrittenBytes: number; projectedTempBytes: number } {
  const entries = activeStageReservations.get(rootKey);
  if (!entries) return { unwrittenBytes: 0, projectedTempBytes: 0 };
  let unwrittenBytes = 0;
  let projectedTempBytes = 0;
  for (const [id, entry] of entries.entries()) {
    if (id === excludeAttemptId) continue;
    unwrittenBytes += entry.unwrittenBytes;
    projectedTempBytes += entry.projectedTempBytes;
  }
  return { unwrittenBytes, projectedTempBytes };
}

function setReservation(rootKey: string, attemptId: string, entry: ActiveStageReservationEntry): void {
  let entries = activeStageReservations.get(rootKey);
  if (!entries) {
    entries = new Map<string, ActiveStageReservationEntry>();
    activeStageReservations.set(rootKey, entries);
  }
  entries.set(attemptId, entry);
}

function clearReservation(rootKey: string, attemptId: string, token: symbol): void {
  const entries = activeStageReservations.get(rootKey);
  if (!entries) return;
  const current = entries.get(attemptId);
  if (!current || current.token !== token) return;
  entries.delete(attemptId);
  if (entries.size === 0) activeStageReservations.delete(rootKey);
}

async function readAvailableBytes(dirToCheck: string, statfsImpl: StatfsFn): Promise<number> {
  const fsStats = await statfsImpl(dirToCheck);
  return Number(fsStats.bavail) * Number(fsStats.bsize);
}

/**
 * 分批中间流磁盘预检与并发未写入空间预留：
 * 1) 默认按 statfs 实际可用空间与系统安全余量准入，不设阻塞正常创作的固定硬上限；
 *    若部署显式配置 maxConcurrentTempBytes 或 FRAME_MIXED_STAGE_MAX_TEMP_BYTES，则严格执行总临时空间上限保护；
 * 2) 在 await statfs 返回后同步复核其他在途未写入需求并立即登记，消除并发 TOCTOU 竞争且覆盖临时流 + 终稿输出；
 * 3) 每批落盘后仅保留实际未写入需求（剩余临时 + 输出），避免与 statfs 已扣除字节双算；释放/取消后绝不复活。
 */
export async function reserveMixedStageDiskSpace(
  options: MixedStageDiskReservationOptions,
): Promise<MixedStageDiskReservationResult> {
  if (options.signal?.aborted) {
    return { ok: false, reason: "本地渲染已停止。" };
  }
  const rootKey = path.resolve(options.workRoot);
  const estimatedTempBytes = Math.max(0, options.estimatedTempBytes);
  const estimatedOutputBytes = Math.max(0, options.estimatedOutputBytes);
  const explicitCap = options.maxConcurrentTempBytes !== undefined
    ? options.maxConcurrentTempBytes
    : parseOptionalPositiveBytesEnv("FRAME_MIXED_STAGE_MAX_TEMP_BYTES");
  const maxConcurrentTempBytes = explicitCap !== undefined && Number.isFinite(explicitCap) && explicitCap > 0
    ? explicitCap
    : undefined;
  const minFreeMarginBytes = Math.max(
    0,
    options.minFreeMarginBytes
      ?? parsePositiveBytesEnv("FRAME_MIXED_STAGE_MIN_FREE_BYTES", DEFAULT_MIN_FREE_DISK_MARGIN_BYTES),
  );
  const statfsImpl: StatfsFn = options.statfsImpl ?? (target => statfs(target));

  let availableBytes: number;
  try {
    availableBytes = await readAvailableBytes(options.dirToCheck, statfsImpl);
  } catch (error) {
    return {
      ok: false,
      reason: `无法检查渲染目录可用磁盘空间：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!Number.isFinite(availableBytes) || availableBytes < 0) {
    return { ok: false, reason: "无法检查渲染目录可用磁盘空间：返回值无效。" };
  }

  // statfs 返回后同步复核取消态、显式临时上限与扣除在途未写入需求后的有效可用量，并同步登记。
  if (options.signal?.aborted) {
    return { ok: false, reason: "本地渲染已停止。" };
  }
  const other = sumOtherReservations(rootKey, options.attemptId);
  if (maxConcurrentTempBytes !== undefined && other.projectedTempBytes + estimatedTempBytes > maxConcurrentTempBytes) {
    return {
      ok: false,
      reason: `分批渲染临时空间需求（约 ${formatMiB(estimatedTempBytes)}，在途并发占用 ${formatMiB(other.projectedTempBytes)}）超过单目录临时空间上限 ${formatMiB(maxConcurrentTempBytes)}，已停止渲染以保护磁盘。`,
    };
  }

  const initialUnwrittenBytes = estimatedTempBytes + estimatedOutputBytes;
  const requiredBytes = initialUnwrittenBytes + minFreeMarginBytes;
  const effectiveAvailable = Math.max(0, availableBytes - other.unwrittenBytes);
  if (effectiveAvailable < requiredBytes) {
    return {
      ok: false,
      reason: `可用磁盘空间不足：分批渲染需预留约 ${formatMiB(requiredBytes)}（含临时流、终稿输出与安全余量），当前有效可用约 ${formatMiB(effectiveAvailable)}，未启动分批中间流。`,
    };
  }

  const token = Symbol(options.attemptId);
  setReservation(rootKey, options.attemptId, {
    token,
    unwrittenBytes: initialUnwrittenBytes,
    projectedTempBytes: estimatedTempBytes,
  });
  let released = false;

  const onAbort = () => {
    release();
  };
  const release = () => {
    if (released) return;
    released = true;
    options.signal?.removeEventListener("abort", onAbort);
    clearReservation(rootKey, options.attemptId, token);
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  const updateProgress = async (
    actualWrittenBytes: number,
    remainingEstimatedBytes: number,
  ): Promise<{ ok: true } | { ok: false; reason: string }> => {
    if (released || options.signal?.aborted) {
      release();
      return { ok: false, reason: "分批渲染已停止或预留已释放。" };
    }
    const safeWritten = Math.max(0, actualWrittenBytes);
    const safeRemainingTemp = Math.max(0, remainingEstimatedBytes);
    const nextProjectedTemp = safeWritten + safeRemainingTemp;
    const nextUnwritten = safeRemainingTemp + estimatedOutputBytes;

    let liveAvailable: number;
    try {
      liveAvailable = await readAvailableBytes(options.dirToCheck, statfsImpl);
    } catch (error) {
      if (released || options.signal?.aborted) {
        release();
        return { ok: false, reason: "分批渲染已停止或预留已释放。" };
      }
      return {
        ok: false,
        reason: `分批渲染期间无法复核磁盘空间：${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (!Number.isFinite(liveAvailable) || liveAvailable < 0) {
      return { ok: false, reason: "分批渲染期间无法复核磁盘空间：返回值无效。" };
    }

    // await 结束后再次同步校验释放/取消态，确保已释放或已取消的预留绝不复活。
    if (released || options.signal?.aborted) {
      release();
      return { ok: false, reason: "分批渲染已停止或预留已释放。" };
    }

    const liveOther = sumOtherReservations(rootKey, options.attemptId);
    if (maxConcurrentTempBytes !== undefined && liveOther.projectedTempBytes + nextProjectedTemp > maxConcurrentTempBytes) {
      return {
        ok: false,
        reason: `分批中间流实际占用已达 ${formatMiB(safeWritten)}（预计总计 ${formatMiB(nextProjectedTemp)}，在途并发 ${formatMiB(liveOther.projectedTempBytes)}），超过临时空间上限 ${formatMiB(maxConcurrentTempBytes)}，已中止并清理临时文件。`,
      };
    }
    const remainingNeed = nextUnwritten + minFreeMarginBytes;
    const liveEffectiveAvailable = Math.max(0, liveAvailable - liveOther.unwrittenBytes);
    if (liveEffectiveAvailable < remainingNeed) {
      return {
        ok: false,
        reason: `分批渲染期间可用磁盘空间低于安全阈值（有效可用约 ${formatMiB(liveEffectiveAvailable)}，后续预计还需 ${formatMiB(remainingNeed)}），已中止并清理临时文件。`,
      };
    }

    setReservation(rootKey, options.attemptId, {
      token,
      unwrittenBytes: nextUnwritten,
      projectedTempBytes: nextProjectedTemp,
    });
    return { ok: true };
  };

  return { ok: true, reservation: { updateProgress, release } };
}

/**
 * 单条 videoRun 的统一滤镜构造函数：direct 直出路径与 staged 分批路径共用同一实现，
 * 保证重定时（timeAnchors）、精确帧预算（cutClock）、色彩矩阵、构图与水平镜像完全同源。
 */
export function buildMixedVideoRunFilter(
  videoRun: MixedVideoRunSpec,
  fileIndex: number,
  outputLabel: string,
  parameters: MixedConcatParameters,
): string {
  const visualStart = videoRun.kind === "video" ? videoRun.startMs + videoRun.videoOffsetMs : 0;
  if (videoRun.kind === "video" && videoRun.timeAnchors && videoRun.subFrames) {
    const retimedLabel = `${outputLabel}_rt`;
    return [
      buildRetimedSourceFilter(
        fileIndex,
        retimedLabel,
        visualStart,
        videoRun.timeAnchors,
        videoRun.subFrames,
        parameters.fps,
      ),
      buildVisualNormalizeFilter(retimedLabel, outputLabel, "", parameters, {
        ...(videoRun.fitMode ? { fitMode: videoRun.fitMode } : {}),
        ...(videoRun.framing ? { framing: videoRun.framing } : {}),
        ...(videoRun.flipHorizontal ? { flipHorizontal: true } : {}),
        frames: videoRun.frames,
        durationMs: videoRun.durationMs,
        preTimed: true,
      }),
    ].join(";");
  }
  const trim = `trim=start=${visualStart / 1000}:end=${(visualStart + videoRun.durationMs) / 1000},setpts=PTS-${visualStart}/1000/TB`;
  return buildVisualNormalizeFilter(`${fileIndex}:v:0`, outputLabel, trim, parameters, {
    ...(videoRun.fitMode ? { fitMode: videoRun.fitMode } : {}),
    ...(videoRun.kenBurns ? { kenBurns: videoRun.kenBurns } : {}),
    ...(videoRun.framing ? { framing: videoRun.framing } : {}),
    ...(videoRun.flipHorizontal ? { flipHorizontal: true } : {}),
    frames: videoRun.frames,
    durationMs: videoRun.durationMs,
  });
}

export interface RenderMixedStageChunksParams {
  workRoot: string;
  attemptId: string;
  attemptDir: string;
  parameters: MixedConcatParameters;
  videoRuns: readonly MixedVideoRunSpec[];
  slotPaths: ReadonlyMap<number, string>;
  strategy: MixedRenderStrategyResult;
  renderThreads: string;
  h264Level: string;
  signal?: AbortSignal;
  runFfmpeg: (
    args: string[],
    cwd: string,
  ) => Promise<{ kind: "completed" } | { kind: "failed" | "terminated"; detail?: string }>;
}

export type RenderMixedStageChunksResult =
  | {
      ok: true;
      concatListPath: string;
      stageDir: string;
      chunkCount: number;
      totalChunkBytes: number;
      cleanup: () => Promise<void>;
    }
  | {
      ok: false;
      kind: "failed" | "terminated";
      detail: string;
    };

/**
 * 顺序执行分批画面归一化并输出受控中间流与 ffconcat 清单：
 * - 每批均复用调用方受监控的 runFfmpeg，完整保留取消、超时与退出证据语义；
 * - 所有中间文件限定在 attemptDir/stage-chunks 内，失败/取消/完成均立即清理并释放并发磁盘预留。
 */
export async function renderMixedVideoStageChunks(
  params: RenderMixedStageChunksParams,
): Promise<RenderMixedStageChunksResult> {
  if (params.strategy.mode === "direct" || params.strategy.batches.length === 0) {
    throw new Error("renderMixedVideoStageChunks 仅用于 staged_copy 或 staged_lossless 策略。");
  }
  if (params.signal?.aborted) {
    return { ok: false, kind: "terminated", detail: "本地渲染已停止。" };
  }

  const stageDir = path.join(params.attemptDir, "stage-chunks");
  await mkdir(stageDir, { recursive: true, mode: 0o700 });

  let diskRes: MixedStageDiskReservationResult;
  try {
    diskRes = await reserveMixedStageDiskSpace({
      workRoot: params.workRoot,
      attemptId: params.attemptId,
      dirToCheck: stageDir,
      estimatedTempBytes: params.strategy.estimatedStageTempBytes,
      estimatedOutputBytes: params.strategy.estimatedOutputBytes,
      ...(params.signal ? { signal: params.signal } : {}),
    });
  } catch (error) {
    await rm(stageDir, { recursive: true, force: true });
    if (params.signal?.aborted) {
      return { ok: false, kind: "terminated", detail: "本地渲染已停止。" };
    }
    return {
      ok: false,
      kind: "failed",
      detail: `分批渲染磁盘预留失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!diskRes.ok) {
    await rm(stageDir, { recursive: true, force: true });
    return {
      ok: false,
      kind: params.signal?.aborted ? "terminated" : "failed",
      detail: params.signal?.aborted ? "本地渲染已停止。" : diskRes.reason,
    };
  }

  let cleanupPromise: Promise<void> | null = null;
  const cleanup = async () => {
    diskRes.reservation.release();
    if (!cleanupPromise) {
      cleanupPromise = rm(stageDir, { recursive: true, force: true });
    }
    await cleanupPromise;
  };

  const targetMs = Math.max(1, params.videoRuns.reduce((sum, r) => sum + r.durationMs, 0));
  const chunkNames: string[] = [];
  let actualWrittenBytes = 0;
  let remainingDurationMs = targetMs;

  try {
    for (let bIdx = 0; bIdx < params.strategy.batches.length; bIdx++) {
      if (params.signal?.aborted) {
        await cleanup();
        return { ok: false, kind: "terminated", detail: "本地渲染已停止。" };
      }

      const batch = params.strategy.batches[bIdx]!;
      const batchInputArgs: string[] = [];
      const batchFilters: string[] = [];

      for (let localIdx = 0; localIdx < batch.runIndices.length; localIdx++) {
        const run = params.videoRuns[batch.runIndices[localIdx]!]!;
        const filePath = params.slotPaths.get(run.inputSlot);
        if (!filePath) {
          await cleanup();
          return { ok: false, kind: "failed", detail: `分批渲染缺少画面槽位 ${run.inputSlot} 的输入文件。` };
        }
        if (run.kind === "image") {
          batchInputArgs.push("-threads", "1", "-loop", "1", "-framerate", String(params.parameters.fps), "-i", filePath);
        } else {
          batchInputArgs.push("-an", "-threads", "1", "-i", filePath);
        }
        batchFilters.push(buildMixedVideoRunFilter(run, localIdx, `bv${localIdx}`, params.parameters));
      }

      const fpsStr = String(params.parameters.fps);
      if (batch.runIndices.length === 1) {
        batchFilters.push(`[bv0]settb=1/${fpsStr},setpts=N,sidedata=mode=delete:type=DISPLAYMATRIX[vout]`);
      } else {
        const concatIn = batch.runIndices.map((_, localIdx) => `[bv${localIdx}]`).join("");
        batchFilters.push(`${concatIn}concat=n=${batch.runIndices.length}:v=1:a=0,settb=1/${fpsStr},setpts=N,sidedata=mode=delete:type=DISPLAYMATRIX[vout]`);
      }

      const chunkName = `chunk-${String(bIdx).padStart(3, "0")}.mp4`;
      const chunkPath = path.join(stageDir, chunkName);
      const encodeArgs = params.strategy.mode === "staged_lossless"
        ? [
            "-r:v", fpsStr,
            "-fps_mode:v", "cfr",
            "-c:v", "libx264",
            "-threads", params.renderThreads,
            "-preset", "ultrafast",
            "-qp", "0",
            "-pix_fmt", "yuv420p",
            "-colorspace", "bt709",
            "-color_primaries", "bt709",
            "-color_trc", "bt709",
            "-video_track_timescale", fpsStr,
            "-f", "mp4",
            chunkPath,
          ]
        : [
            "-r:v", fpsStr,
            "-fps_mode:v", "cfr",
            "-c:v", "libx264",
            "-threads", params.renderThreads,
            "-preset", "veryfast",
            "-crf", "18",
            "-profile:v", "high",
            "-level:v", params.h264Level,
            "-pix_fmt", "yuv420p",
            "-colorspace", "bt709",
            "-color_primaries", "bt709",
            "-color_trc", "bt709",
            "-video_track_timescale", String(params.parameters.fps * 1000),
            "-f", "mp4",
            chunkPath,
          ];

      const batchArgs = [
        "-y", "-hide_banner", "-loglevel", "error",
        "-filter_threads", params.renderThreads,
        "-filter_complex_threads", params.renderThreads,
        ...batchInputArgs,
        "-filter_complex", batchFilters.join(";"),
        "-map", "[vout]",
        "-an",
        ...encodeArgs,
      ];

      const outcome = await params.runFfmpeg(batchArgs, stageDir);
      if (outcome.kind !== "completed" || params.signal?.aborted) {
        await cleanup();
        return {
          ok: false,
          kind: params.signal?.aborted || outcome.kind === "terminated" ? "terminated" : "failed",
          detail: params.signal?.aborted
            ? "本地渲染已停止。"
            : ((outcome.kind !== "completed" ? outcome.detail : undefined)
              ?? `分批中间流渲染（第 ${bIdx + 1}/${params.strategy.batches.length} 批）未成功结束。`),
        };
      }

      const chunkStat = await stat(chunkPath);
      actualWrittenBytes += chunkStat.size;
      remainingDurationMs = Math.max(0, remainingDurationMs - batch.totalDurationMs);
      const remainingEstimatedBytes = bIdx === params.strategy.batches.length - 1
        ? 0
        : Math.ceil((remainingDurationMs / targetMs) * params.strategy.estimatedStageTempBytes);
      const progressCheck = await diskRes.reservation.updateProgress(actualWrittenBytes, remainingEstimatedBytes);
      if (!progressCheck.ok || params.signal?.aborted) {
        await cleanup();
        return {
          ok: false,
          kind: params.signal?.aborted ? "terminated" : "failed",
          detail: params.signal?.aborted ? "本地渲染已停止。" : (!progressCheck.ok ? progressCheck.reason : "本地渲染已停止。"),
        };
      }

      chunkNames.push(chunkName);
    }

    if (params.signal?.aborted) {
      await cleanup();
      return { ok: false, kind: "terminated", detail: "本地渲染已停止。" };
    }
    const concatListPath = path.join(stageDir, "chunks.ffconcat");
    const manifest = `ffconcat version 1.0\n${chunkNames.map(name => `file '${name}'`).join("\n")}\n`;
    await writeFile(concatListPath, manifest, "utf8");
    if (params.signal?.aborted) {
      await cleanup();
      return { ok: false, kind: "terminated", detail: "本地渲染已停止。" };
    }

    return {
      ok: true,
      concatListPath,
      stageDir,
      chunkCount: chunkNames.length,
      totalChunkBytes: actualWrittenBytes,
      cleanup,
    };
  } catch (error) {
    await cleanup();
    if (params.signal?.aborted) {
      return { ok: false, kind: "terminated", detail: "本地渲染已停止。" };
    }
    return {
      ok: false,
      kind: "failed",
      detail: `分批中间流渲染失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
