import { createHash } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { copyFile, link, mkdir, rm, stat, statfs, writeFile } from "node:fs/promises";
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
import { digestOf } from "./util.js";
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
export const DEFAULT_STAGE_CACHE_MAX_SNAPSHOTS_PER_SCOPE = 2;
export const DEFAULT_STAGE_CACHE_TTL_MS = 30 * 60_000;
const DEFAULT_STAGE_CACHE_MAX_SCOPES = 16;

export interface SavedStageChunk {
  key: string;
  filePath: string;
  size: number;
  sha256: string;
}

export interface StageChunkSnapshot {
  snapshotId: string;
  scope: string;
  cacheDir: string;
  chunks: ReadonlyMap<string, SavedStageChunk>;
}

function fileStamp(file: string) {
  const st = statSync(file, { bigint: true, throwIfNoEntry: false });
  return st?.isFile()
    ? [file, String(st.dev), String(st.ino), String(st.mtimeNs), String(st.ctimeNs), String(st.size)]
    : null;
}

async function linkOrCopy(
  src: string,
  dst: string,
  linkImpl: (existingPath: string, newPath: string) => Promise<void> = link,
): Promise<void> {
  try {
    await linkImpl(src, dst);
  } catch (err) {
    // 源已并发淘汰/消失时绝不误退回 copyFile，直接抛出让调用方回退至重编。
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") throw err;
    await copyFile(src, dst);
  }
}

/**
 * 落盘写入缓存池时的硬链接或受磁盘余量保护的拷贝回退：
 * - 硬链接（O(1) 零额外占盘）成功直接返回 true；
 * - 若因跨挂载点（EXDEV 等）退回 copyFile，先扣除当前 workRoot 在途未写入空间并校验剩余空间 >= requiredBytes + minFreeMarginBytes；
 *   空间不足时静默跳过缓存写入（返回 false），绝不影响本次成片交付。
 */
async function linkOrCopyToCacheWithDiskGuard(
  src: string,
  dst: string,
  options: {
    workRoot: string;
    dirToCheck: string;
    requiredBytes: number;
    minFreeMarginBytes: number;
    signal?: AbortSignal;
    statfsImpl?: StatfsFn;
    linkImpl?: (existingPath: string, newPath: string) => Promise<void>;
  },
): Promise<boolean> {
  options.signal?.throwIfAborted();
  const linkFn = options.linkImpl ?? link;
  try {
    await linkFn(src, dst);
    return true;
  } catch (linkError) {
    if (options.signal?.aborted) throw linkError;
    if ((linkError as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    let availableBytes: number;
    try {
      availableBytes = await readAvailableBytes(options.dirToCheck, options.statfsImpl ?? (target => statfs(target)));
    } catch {
      return false;
    }
    options.signal?.throwIfAborted();
    if (!Number.isFinite(availableBytes) || availableBytes < 0) return false;
    const reservedUnwritten = sumOtherReservations(path.resolve(options.workRoot), "").unwrittenBytes;
    const effectiveAvailable = Math.max(0, availableBytes - reservedUnwritten);
    if (effectiveAvailable < options.requiredBytes + options.minFreeMarginBytes) {
      return false;
    }
    try {
      await copyFile(src, dst);
      return true;
    } catch (copyError) {
      await rm(dst, { force: true }).catch(() => {});
      if (options.signal?.aborted) throw copyError;
      return false;
    }
  }
}

/** 流式计算大块中间流的 SHA-256，避免将数百 MiB 无损块一次性读入堆内存。 */
async function sha256File(filePath: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    let settled = false;
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      stream.destroy();
      const err = new Error("分批块校验已取消。");
      err.name = "AbortError";
      reject(err);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    stream.on("data", chunk => {
      hash.update(chunk);
    });
    stream.on("error", err => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    stream.on("end", () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(hash.digest("hex"));
    });
  });
}

async function verifySavedStageChunkFile(
  filePath: string,
  expectedSize: number,
  expectedSha256: string,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  let st;
  try {
    st = await stat(filePath);
  } catch {
    return false;
  }
  if (!st.isFile() || st.size !== expectedSize) return false;
  try {
    const actualSha = await sha256File(filePath, signal);
    return actualSha === expectedSha256;
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
    return false;
  }
}

export async function disposeStageChunkSnapshot(snapshot: StageChunkSnapshot | undefined): Promise<void> {
  if (!snapshot?.cacheDir) return;
  await rm(snapshot.cacheDir, { recursive: true, force: true }).catch(() => {});
}

/** 端口冷启首次使用前清理上次进程异常退出可能残留在 workRoot/.stage-cache 下的孤儿目录。 */
export async function cleanOrphanStageCacheRoot(cacheRoot: string): Promise<void> {
  await rm(cacheRoot, { recursive: true, force: true }).catch(() => {});
}

/**
 * 分批中间块受控缓存池（位于 workRoot/.stage-cache）：
 * - 按密码学绑定的 scope 物理隔离，单 scope 最多保留最近 2 份成功快照（硬链接共享未变块零重复占盘）；
 * - 带 30 分钟 unref 过期自动回收，端口关闭时彻底清空。
 */
export class StageChunkCachePool {
  private readonly byScope = new Map<string, StageChunkSnapshot[]>();
  private expireTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly maxSnapshotsPerScope = DEFAULT_STAGE_CACHE_MAX_SNAPSHOTS_PER_SCOPE,
    private readonly ttlMs = DEFAULT_STAGE_CACHE_TTL_MS,
    private readonly maxScopes = DEFAULT_STAGE_CACHE_MAX_SCOPES,
  ) {}

  snapshotsFor(scope: string): readonly StageChunkSnapshot[] {
    return this.byScope.get(scope) ?? [];
  }

  get scopeCount(): number {
    return this.byScope.size;
  }

  lookup(scope: string, key: string): SavedStageChunk | undefined {
    const list = this.byScope.get(scope);
    if (!list?.length) return undefined;
    for (let i = list.length - 1; i >= 0; i--) {
      const hit = list[i]!.chunks.get(key);
      if (hit) return hit;
    }
    return undefined;
  }

  async commit(snapshot: StageChunkSnapshot): Promise<void> {
    clearTimeout(this.expireTimer);
    this.expireTimer = undefined;
    if (snapshot.chunks.size === 0) {
      await disposeStageChunkSnapshot(snapshot);
    } else {
      const existingList = this.byScope.get(snapshot.scope) ?? [];
      this.byScope.delete(snapshot.scope);
      const retained: StageChunkSnapshot[] = [];
      for (const prev of existingList) {
        if (prev.snapshotId === snapshot.snapshotId && prev !== snapshot) {
          await disposeStageChunkSnapshot(prev);
        } else {
          retained.push(prev);
        }
      }
      retained.push(snapshot);
      while (retained.length > this.maxSnapshotsPerScope) {
        const oldest = retained.shift();
        await disposeStageChunkSnapshot(oldest);
      }
      this.byScope.set(snapshot.scope, retained);
      while (this.byScope.size > this.maxScopes) {
        const oldestScope = this.byScope.keys().next().value;
        if (!oldestScope) break;
        const evicted = this.byScope.get(oldestScope) ?? [];
        this.byScope.delete(oldestScope);
        await Promise.allSettled(evicted.map(item => disposeStageChunkSnapshot(item)));
      }
    }
    if (this.byScope.size > 0 && this.ttlMs > 0) {
      this.expireTimer = setTimeout(() => {
        void this.clear();
      }, this.ttlMs).unref();
    }
  }

  async clear(): Promise<void> {
    clearTimeout(this.expireTimer);
    this.expireTimer = undefined;
    const all: StageChunkSnapshot[] = [];
    for (const list of this.byScope.values()) all.push(...list);
    this.byScope.clear();
    await Promise.allSettled(all.map(snap => disposeStageChunkSnapshot(snap)));
  }
}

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
  /** 可选同 scope 分批中间块受控缓存（仅在提供 scope 与 pool 时启用，严格校验大小与 SHA-256）。 */
  stageCache?: {
    pool: StageChunkCachePool;
    scope: string;
    cacheRoot: string;
    /** 可选覆盖回退 copyFile 落盘缓存时的最小磁盘余量与 statfs/link 实现（默认沿用系统设置）。 */
    minFreeMarginBytes?: number;
    statfsImpl?: StatfsFn;
    linkImpl?: (existingPath: string, newPath: string) => Promise<void>;
  };
  /** 供调用方区分编码与复用阶段耗时（如 mixed_render_timing 中的 stageChunks / stageChunkReuse）。 */
  onStage?: (stage: "stageChunks" | "stageChunkReuse") => void;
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
      reusedChunkCount: number;
      encodedChunkCount: number;
      totalChunkBytes: number;
      cacheSnapshot?: StageChunkSnapshot;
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
  let reusedChunkCount = 0;
  let encodedChunkCount = 0;

  const stageCache = params.stageCache;
  const stageCacheMinFreeBytes = Math.max(
    0,
    stageCache?.minFreeMarginBytes
      ?? parsePositiveBytesEnv("FRAME_MIXED_STAGE_MIN_FREE_BYTES", DEFAULT_MIN_FREE_DISK_MARGIN_BYTES),
  );
  const pendingCacheDir = stageCache ? path.join(stageCache.cacheRoot, params.attemptId) : undefined;
  let pendingCacheDirReady = false;
  const pendingChunks = new Map<string, SavedStageChunk>();
  const ensurePendingCacheDir = async (): Promise<string> => {
    if (!pendingCacheDirReady) {
      await mkdir(pendingCacheDir!, { recursive: true, mode: 0o700 });
      pendingCacheDirReady = true;
    }
    return pendingCacheDir!;
  };
  const discardPendingCache = async (): Promise<void> => {
    pendingChunks.clear();
    if (pendingCacheDir) {
      await rm(pendingCacheDir, { recursive: true, force: true }).catch(() => {});
    }
  };

  try {
    for (let bIdx = 0; bIdx < params.strategy.batches.length; bIdx++) {
      if (params.signal?.aborted) {
        await discardPendingCache();
        await cleanup();
        return { ok: false, kind: "terminated", detail: "本地渲染已停止。" };
      }

      const batch = params.strategy.batches[bIdx]!;
      const batchInputArgs: string[] = [];
      const batchFilters: string[] = [];
      const sourceFileStamps: Array<ReturnType<typeof fileStamp>> = [];

      for (let localIdx = 0; localIdx < batch.runIndices.length; localIdx++) {
        const run = params.videoRuns[batch.runIndices[localIdx]!]!;
        const filePath = params.slotPaths.get(run.inputSlot);
        if (!filePath) {
          await discardPendingCache();
          await cleanup();
          return { ok: false, kind: "failed", detail: `分批渲染缺少画面槽位 ${run.inputSlot} 的输入文件。` };
        }
        sourceFileStamps.push(fileStamp(filePath));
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
      const batchFilterComplex = batchFilters.join(";");
      const batchKey = stageCache && sourceFileStamps.every(Boolean)
        ? digestOf({
            scope: stageCache.scope,
            mode: params.strategy.mode,
            fps: params.parameters.fps,
            width: params.parameters.width,
            height: params.parameters.height,
            h264Level: params.h264Level,
            batchFilterArgs: {
              inputArgs: batchInputArgs,
              filterComplex: batchFilterComplex,
            },
            sourceFileStamps,
          })
        : null;

      let reused = false;
      if (stageCache && batchKey) {
        const cached = stageCache.pool.lookup(stageCache.scope, batchKey);
        if (cached) {
          params.onStage?.("stageChunkReuse");
          // 先落地到当前尝试目录（chunkPath）再校验大小与 SHA-256，彻底消除校验与硬链接之间的并发淘汰 TOCTOU 竞态；
          // 若因并发淘汰/过期抛出 ENOENT 等 I/O 异常或校验失败，清理残留并无缝回退至 FFmpeg 重编。
          try {
            await linkOrCopy(cached.filePath, chunkPath, stageCache.linkImpl);
            const valid = await verifySavedStageChunkFile(chunkPath, cached.size, cached.sha256, params.signal);
            if (valid) {
              if (!pendingChunks.has(batchKey)) {
                const cacheDir = await ensurePendingCacheDir();
                const cachedCopyPath = path.join(cacheDir, `${batchKey.slice(0, 32)}.mp4`);
                const stored = await linkOrCopyToCacheWithDiskGuard(chunkPath, cachedCopyPath, {
                  workRoot: params.workRoot,
                  dirToCheck: cacheDir,
                  requiredBytes: cached.size,
                  minFreeMarginBytes: stageCacheMinFreeBytes,
                  ...(params.signal ? { signal: params.signal } : {}),
                  ...(stageCache.statfsImpl ? { statfsImpl: stageCache.statfsImpl } : {}),
                  ...(stageCache.linkImpl ? { linkImpl: stageCache.linkImpl } : {}),
                });
                if (stored) {
                  pendingChunks.set(batchKey, {
                    key: batchKey,
                    filePath: cachedCopyPath,
                    size: cached.size,
                    sha256: cached.sha256,
                  });
                }
              }
              reused = true;
              reusedChunkCount += 1;
            } else {
              await rm(chunkPath, { force: true }).catch(() => {});
            }
          } catch (error) {
            if (params.signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
              throw error;
            }
            await rm(chunkPath, { force: true }).catch(() => {});
          }
        }
      }

      if (!reused) {
        params.onStage?.("stageChunks");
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
          "-filter_complex", batchFilterComplex,
          "-map", "[vout]",
          "-an",
          ...encodeArgs,
        ];

        const outcome = await params.runFfmpeg(batchArgs, stageDir);
        if (outcome.kind !== "completed" || params.signal?.aborted) {
          await discardPendingCache();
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
        encodedChunkCount += 1;
      }

      const chunkStat = await stat(chunkPath);
      actualWrittenBytes += chunkStat.size;
      remainingDurationMs = Math.max(0, remainingDurationMs - batch.totalDurationMs);
      const remainingEstimatedBytes = bIdx === params.strategy.batches.length - 1
        ? 0
        : Math.ceil((remainingDurationMs / targetMs) * params.strategy.estimatedStageTempBytes);
      const progressCheck = await diskRes.reservation.updateProgress(actualWrittenBytes, remainingEstimatedBytes);
      if (!progressCheck.ok || params.signal?.aborted) {
        await discardPendingCache();
        await cleanup();
        return {
          ok: false,
          kind: params.signal?.aborted ? "terminated" : "failed",
          detail: params.signal?.aborted ? "本地渲染已停止。" : (!progressCheck.ok ? progressCheck.reason : "本地渲染已停止。"),
        };
      }

      if (!reused && stageCache && batchKey && !pendingChunks.has(batchKey)) {
        const digest = await sha256File(chunkPath, params.signal);
        const cacheDir = await ensurePendingCacheDir();
        const cachedPath = path.join(cacheDir, `${batchKey.slice(0, 32)}.mp4`);
        const stored = await linkOrCopyToCacheWithDiskGuard(chunkPath, cachedPath, {
          workRoot: params.workRoot,
          dirToCheck: cacheDir,
          requiredBytes: chunkStat.size,
          minFreeMarginBytes: stageCacheMinFreeBytes,
          ...(params.signal ? { signal: params.signal } : {}),
          ...(stageCache.statfsImpl ? { statfsImpl: stageCache.statfsImpl } : {}),
          ...(stageCache.linkImpl ? { linkImpl: stageCache.linkImpl } : {}),
        });
        if (stored) {
          pendingChunks.set(batchKey, {
            key: batchKey,
            filePath: cachedPath,
            size: chunkStat.size,
            sha256: digest,
          });
        }
      }

      chunkNames.push(chunkName);
    }

    if (params.signal?.aborted) {
      await discardPendingCache();
      await cleanup();
      return { ok: false, kind: "terminated", detail: "本地渲染已停止。" };
    }
    const concatListPath = path.join(stageDir, "chunks.ffconcat");
    const manifest = `ffconcat version 1.0\n${chunkNames.map(name => `file '${name}'`).join("\n")}\n`;
    await writeFile(concatListPath, manifest, "utf8");
    if (params.signal?.aborted) {
      await discardPendingCache();
      await cleanup();
      return { ok: false, kind: "terminated", detail: "本地渲染已停止。" };
    }

    if (pendingChunks.size === 0) {
      await discardPendingCache();
    }
    const cacheSnapshot: StageChunkSnapshot | undefined =
      stageCache && pendingCacheDir && pendingChunks.size > 0
        ? {
            snapshotId: params.attemptId,
            scope: stageCache.scope,
            cacheDir: pendingCacheDir,
            chunks: pendingChunks,
          }
        : undefined;

    return {
      ok: true,
      concatListPath,
      stageDir,
      chunkCount: chunkNames.length,
      reusedChunkCount,
      encodedChunkCount,
      totalChunkBytes: actualWrittenBytes,
      ...(cacheSnapshot ? { cacheSnapshot } : {}),
      cleanup,
    };
  } catch (error) {
    await discardPendingCache();
    await cleanup();
    if (params.signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
      return { ok: false, kind: "terminated", detail: "本地渲染已停止。" };
    }
    return {
      ok: false,
      kind: "failed",
      detail: `分批中间流渲染失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
