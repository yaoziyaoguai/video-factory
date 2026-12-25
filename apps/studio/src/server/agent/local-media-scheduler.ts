// 本机媒体子进程（ffprobe / ffmpeg / review ASR）统一进程级有界调度器：
// - 按通道（probe / ffmpeg / asr）实施严格的进程级并发上限与 FIFO 可取消排队，杜绝并发工具调用同时拉起数十个 FFmpeg 导致容器 OOM；
// - 任务超时一律在拿到槽位后才开始计时，排队耗时不消耗执行超时；
// - 排队或运行中被 AbortSignal 取消时立即离队/终止并释放槽位，避免监听泄漏与死锁；
// - 仅做叶节点子进程调度，调用方绝不持锁重入同一通道。

export type MediaLane = "probe" | "ffmpeg" | "asr";

export interface MediaLaneStats {
  limit: number;
  active: number;
  queued: number;
  peakActive: number;
  totalRun: number;
  totalCancelledWhileQueued: number;
}

export type MediaSchedulerStats = Record<MediaLane, MediaLaneStats>;

/** FFmpeg 全局滤镜线程预算（多输入命令置于命令行前部，作用于整条滤镜图）。 */
export const LIGHTWEIGHT_FFMPEG_FILTER_THREAD_ARGS = [
  "-filter_threads", "1",
  "-filter_complex_threads", "1",
] as const;

/** FFmpeg 单输入解码线程预算（per-input 选项，多 `-i` 命令必须放在每个 `-i` 之前）。 */
export const LIGHTWEIGHT_FFMPEG_PER_INPUT_THREAD_ARGS = [
  "-threads", "1",
] as const;

/** 轻量级本机媒体抽帧、解码校验与审片扫描的统一 FFmpeg 线程与滤镜并发预算（单输入命令直接展开）。 */
export const LIGHTWEIGHT_FFMPEG_INPUT_THREAD_ARGS = [
  ...LIGHTWEIGHT_FFMPEG_PER_INPUT_THREAD_ARGS,
  ...LIGHTWEIGHT_FFMPEG_FILTER_THREAD_ARGS,
] as const;

export const LIGHTWEIGHT_FFMPEG_OUTPUT_THREAD_ARGS = [
  "-threads", "1",
] as const;

/** 本机音视频审片/切点扫描共用的安全封装白名单，禁止网络协议与任意解复用器。 */
export const LOCAL_AV_MEDIA_FORMATS = [
  "-protocol_whitelist", "file,pipe",
  "-format_whitelist", "mov,matroska,webm,mp3,wav",
] as const;

export const DEFAULT_MEDIA_LANE_LIMITS: Readonly<Record<MediaLane, number>> = {
  probe: 4,
  ffmpeg: 2,
  asr: 1,
};

function parseBoundedEnvConcurrency(name: string, fallback: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return fallback;
  return Math.min(max, parsed);
}

export function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  const error = new Error(
    typeof reason === "string" && reason.trim()
      ? reason
      : reason instanceof Error && reason.message
        ? reason.message
        : "The operation was aborted.",
  );
  error.name = "AbortError";
  return error;
}

export interface ExecutionSignalScope {
  signal: AbortSignal;
  timedOut: () => boolean;
  cleanup: () => void;
}

/**
 * 为拿到调度槽位后才启动的 spawn 子进程构造执行期信号：
 * - 超时严格从本函数调用（即真正开始执行）起算，不把排队等待算入超时；
 * - 透传上游 AbortSignal 取消事件，cleanup() 释放定时器与监听器。
 */
export function createExecutionSignal(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): ExecutionSignalScope {
  const controller = new AbortController();
  let didTimeout = false;
  const onParentAbort = () => {
    controller.abort(createAbortError(parentSignal));
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    if (controller.signal.aborted) return;
    didTimeout = true;
    const error = new Error(`本机媒体处理超时（超过 ${timeoutMs}ms）。`);
    error.name = "TimeoutError";
    controller.abort(error);
  }, Math.max(1, timeoutMs));

  return {
    signal: controller.signal,
    timedOut: () => didTimeout,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  };
}

interface LaneWaiter {
  settled: boolean;
  grant: () => void;
}

class BoundedMediaLane {
  private active = 0;
  private peakActive = 0;
  private totalRun = 0;
  private totalCancelledWhileQueued = 0;
  private readonly waiters: LaneWaiter[] = [];

  constructor(private limit: number) {}

  getLimit(): number {
    return this.limit;
  }

  setLimit(nextLimit: number): void {
    this.limit = Math.max(1, Math.floor(nextLimit));
    this.drain();
  }

  stats(): MediaLaneStats {
    return {
      limit: this.limit,
      active: this.active,
      queued: this.waiters.length,
      peakActive: this.peakActive,
      totalRun: this.totalRun,
      totalCancelledWhileQueued: this.totalCancelledWhileQueued,
    };
  }

  resetPeakStats(): void {
    this.peakActive = this.active;
    this.totalRun = 0;
    this.totalCancelledWhileQueued = 0;
  }

  private acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal));
    }
    if (this.active < this.limit) {
      this.active += 1;
      if (this.active > this.peakActive) this.peakActive = this.active;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        this.totalCancelledWhileQueued += 1;
        reject(createAbortError(signal));
      };
      const waiter: LaneWaiter = {
        settled: false,
        grant: () => {
          if (waiter.settled) return;
          waiter.settled = true;
          signal?.removeEventListener("abort", onAbort);
          this.active += 1;
          if (this.active > this.peakActive) this.peakActive = this.active;
          resolve();
        },
      };
      this.waiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private release(): void {
    if (this.active > 0) this.active -= 1;
    this.drain();
  }

  private drain(): void {
    while (this.active < this.limit && this.waiters.length > 0) {
      const next = this.waiters.shift()!;
      if (next.settled) continue;
      next.grant();
    }
  }

  async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.acquire(signal);
    this.totalRun += 1;
    try {
      if (signal?.aborted) throw createAbortError(signal);
      return await task();
    } finally {
      this.release();
    }
  }
}

const lanes: Record<MediaLane, BoundedMediaLane> = {
  probe: new BoundedMediaLane(parseBoundedEnvConcurrency("FRAME_MEDIA_PROBE_CONCURRENCY", DEFAULT_MEDIA_LANE_LIMITS.probe, 8)),
  ffmpeg: new BoundedMediaLane(parseBoundedEnvConcurrency("FRAME_MEDIA_FFMPEG_CONCURRENCY", DEFAULT_MEDIA_LANE_LIMITS.ffmpeg, 6)),
  asr: new BoundedMediaLane(DEFAULT_MEDIA_LANE_LIMITS.asr),
};

export function runInMediaLane<T>(
  lane: MediaLane,
  task: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return lanes[lane].run(task, signal);
}

export function getMediaSchedulerStats(): MediaSchedulerStats {
  return {
    probe: lanes.probe.stats(),
    ffmpeg: lanes.ffmpeg.stats(),
    asr: lanes.asr.stats(),
  };
}

export function resetMediaSchedulerStats(): void {
  lanes.probe.resetPeakStats();
  lanes.ffmpeg.resetPeakStats();
  lanes.asr.resetPeakStats();
}

/** 仅用于测试按需调整并发上限并在退出时恢复原值。 */
export async function withMediaLaneLimits<T>(
  overrides: Partial<Record<MediaLane, number>>,
  fn: () => Promise<T>,
): Promise<T> {
  const prev: Record<MediaLane, number> = {
    probe: lanes.probe.getLimit(),
    ffmpeg: lanes.ffmpeg.getLimit(),
    asr: lanes.asr.getLimit(),
  };
  for (const lane of ["probe", "ffmpeg", "asr"] as const) {
    const next = overrides[lane];
    if (typeof next === "number" && Number.isFinite(next) && next >= 1) {
      lanes[lane].setLimit(next);
    }
  }
  try {
    return await fn();
  } finally {
    lanes.probe.setLimit(prev.probe);
    lanes.ffmpeg.setLimit(prev.ffmpeg);
    lanes.asr.setLimit(prev.asr);
  }
}
