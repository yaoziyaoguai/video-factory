import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

export interface ProcMeminfoSample {
  memTotalBytes: number;
  memAvailableBytes: number;
}

export interface ProcMemoryPressureSample {
  fullAvg10: number;
  fullTotalUs: number;
}

export interface FfmpegMemorySample {
  memTotalBytes: number;
  memAvailableBytes: number;
  childRssBytes: number;
  psiFullAvg10: number;
  psiFullTotalUs: number;
  sampledAtMs: number;
}

export interface FfmpegMemoryGuardThresholds {
  /** 采样周期（毫秒）。 */
  sampleIntervalMs: number;
  /** 需连续命中危急条件的采样窗口数（防止单次瞬时毛刺误杀）。 */
  consecutiveCriticalSamples: number;
  /** 整机 MemAvailable 危急上限绝对值（字节），与比例阈值取较小值。 */
  criticalMemAvailableMaxBytes: number;
  /** 整机 MemAvailable 危急比例（相对 MemTotal）。 */
  criticalMemAvailableRatio: number;
  /** 本子进程 RSS 归因显著门槛下限（字节）。 */
  significantRssMinBytes: number;
  /** 本子进程 RSS 归因显著门槛上限（字节）。 */
  significantRssMaxBytes: number;
  /** 本子进程 RSS 占整机 MemTotal 比例门槛。 */
  significantRssRatio: number;
  /** 单采样窗口内 PSI memory full 累计停顿占比门槛（%）。 */
  criticalPsiFullIntervalPct: number;
  /** 触发止损时 PSI memory full avg10 最低确认值（%）。 */
  criticalPsiFullAvg10Pct: number;
  /** 发送 SIGTERM 后升级 SIGKILL 的宽限时间（毫秒）。 */
  graceKillMs: number;
}

export const DEFAULT_FFMPEG_MEMORY_GUARD_THRESHOLDS: Readonly<FfmpegMemoryGuardThresholds> = {
  sampleIntervalMs: 2_000,
  consecutiveCriticalSamples: 3,
  criticalMemAvailableMaxBytes: 512 * MiB,
  criticalMemAvailableRatio: 0.1,
  significantRssMinBytes: 256 * MiB,
  significantRssMaxBytes: 1024 * MiB,
  significantRssRatio: 0.15,
  criticalPsiFullIntervalPct: 25,
  criticalPsiFullAvg10Pct: 15,
  graceKillMs: 5_000,
};

export interface FfmpegMemoryCriticalEvent {
  pid: number;
  memTotalBytes: number;
  memAvailableBytes: number;
  memAvailableThresholdBytes: number;
  childRssBytes: number;
  childRssThresholdBytes: number;
  psiFullAvg10: number;
  psiFullIntervalPct: number;
  consecutiveCriticalSamples: number;
}

export type FfmpegMemorySampler = (pid: number) => Promise<FfmpegMemorySample | null>;

export interface FfmpegMemoryGuardConfig {
  /** 显式关闭保护；默认在 Linux 自动启用，非 Linux 自动跳过。 */
  enabled?: boolean;
  /** 平台覆盖（仅用于跨平台单测，默认 process.platform）。 */
  platform?: NodeJS.Platform;
  /** 注入自定义采样器（用于测试模拟 /proc 采样，默认读取 Linux /proc）。 */
  sampler?: FfmpegMemorySampler;
  /** 单调时钟注入（用于默认 /proc 采样时间戳，默认 performance.now）。 */
  nowMs?: () => number;
  thresholds?: Partial<FfmpegMemoryGuardThresholds>;
}

export interface FfmpegMemoryGuardHandle {
  stop(): void;
  readonly graceKillMs: number;
}

export function parseProcMeminfo(raw: string): ProcMeminfoSample | null {
  const totalMatch = /^MemTotal:\s+(\d+)\s+kB$/m.exec(raw);
  const availMatch = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(raw);
  if (!totalMatch || !availMatch) return null;
  const totalKb = Number(totalMatch[1]);
  const availKb = Number(availMatch[1]);
  if (!Number.isSafeInteger(totalKb) || totalKb <= 0 || !Number.isSafeInteger(availKb) || availKb < 0) return null;
  const memTotalBytes = totalKb * 1024;
  const memAvailableBytes = availKb * 1024;
  if (!Number.isSafeInteger(memTotalBytes) || !Number.isSafeInteger(memAvailableBytes)) return null;
  return { memTotalBytes, memAvailableBytes };
}

export function parseProcStatusVmRss(raw: string): number | null {
  const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(raw);
  if (!match) return null;
  const rssKb = Number(match[1]);
  if (!Number.isSafeInteger(rssKb) || rssKb < 0) return null;
  const rssBytes = rssKb * 1024;
  return Number.isSafeInteger(rssBytes) ? rssBytes : null;
}

export function parseProcMemoryPressure(raw: string): ProcMemoryPressureSample | null {
  const fullLine = /^full\s+(.+)$/m.exec(raw);
  if (!fullLine) return null;
  const body = fullLine[1]!;
  const avg10Match = /\bavg10=(\d+(?:\.\d+)?)\b/.exec(body);
  const totalMatch = /\btotal=(\d+)\b/.exec(body);
  if (!avg10Match || !totalMatch) return null;
  const fullAvg10 = Number(avg10Match[1]);
  const fullTotalUs = Number(totalMatch[1]);
  if (!Number.isFinite(fullAvg10) || fullAvg10 < 0 || !Number.isSafeInteger(fullTotalUs) || fullTotalUs < 0) return null;
  return { fullAvg10, fullTotalUs };
}

/** 读取 Linux /proc 整机可用内存、当前子进程 RSS 与 PSI memory full；任一缺失或不可读返回 null，绝不臆测。 */
export async function readLinuxFfmpegMemorySample(
  pid: number,
  nowMs: () => number = () => performance.now(),
): Promise<FfmpegMemorySample | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  let meminfoRaw: string;
  let statusRaw: string;
  let psiRaw: string;
  try {
    [meminfoRaw, statusRaw, psiRaw] = await Promise.all([
      readFile("/proc/meminfo", "utf8"),
      readFile(`/proc/${pid}/status`, "utf8"),
      readFile("/proc/pressure/memory", "utf8"),
    ]);
  } catch {
    return null;
  }
  const meminfo = parseProcMeminfo(meminfoRaw);
  const childRssBytes = parseProcStatusVmRss(statusRaw);
  const psi = parseProcMemoryPressure(psiRaw);
  if (!meminfo || childRssBytes === null || !psi) return null;
  return {
    memTotalBytes: meminfo.memTotalBytes,
    memAvailableBytes: meminfo.memAvailableBytes,
    childRssBytes,
    psiFullAvg10: psi.fullAvg10,
    psiFullTotalUs: psi.fullTotalUs,
    sampledAtMs: nowMs(),
  };
}

function resolveThresholds(overrides?: Partial<FfmpegMemoryGuardThresholds>): FfmpegMemoryGuardThresholds {
  const base = DEFAULT_FFMPEG_MEMORY_GUARD_THRESHOLDS;
  const positiveInt = (value: number | undefined, fallback: number): number =>
    typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : fallback;
  const nonNegativeFinite = (value: number | undefined, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
  return {
    sampleIntervalMs: positiveInt(overrides?.sampleIntervalMs, base.sampleIntervalMs),
    consecutiveCriticalSamples: positiveInt(overrides?.consecutiveCriticalSamples, base.consecutiveCriticalSamples),
    criticalMemAvailableMaxBytes: positiveInt(overrides?.criticalMemAvailableMaxBytes, base.criticalMemAvailableMaxBytes),
    criticalMemAvailableRatio: nonNegativeFinite(overrides?.criticalMemAvailableRatio, base.criticalMemAvailableRatio),
    significantRssMinBytes: nonNegativeFinite(overrides?.significantRssMinBytes, base.significantRssMinBytes),
    significantRssMaxBytes: positiveInt(overrides?.significantRssMaxBytes, base.significantRssMaxBytes),
    significantRssRatio: nonNegativeFinite(overrides?.significantRssRatio, base.significantRssRatio),
    criticalPsiFullIntervalPct: nonNegativeFinite(overrides?.criticalPsiFullIntervalPct, base.criticalPsiFullIntervalPct),
    criticalPsiFullAvg10Pct: nonNegativeFinite(overrides?.criticalPsiFullAvg10Pct, base.criticalPsiFullAvg10Pct),
    graceKillMs: positiveInt(overrides?.graceKillMs, base.graceKillMs),
  };
}

function isValidSample(sample: FfmpegMemorySample): boolean {
  return Number.isFinite(sample.memTotalBytes) && sample.memTotalBytes > 0
    && Number.isFinite(sample.memAvailableBytes) && sample.memAvailableBytes >= 0
    && Number.isFinite(sample.childRssBytes) && sample.childRssBytes >= 0
    && Number.isFinite(sample.psiFullAvg10) && sample.psiFullAvg10 >= 0
    && Number.isSafeInteger(sample.psiFullTotalUs) && sample.psiFullTotalUs >= 0
    && Number.isFinite(sample.sampledAtMs);
}

/**
 * 持续内存危急与本进程归因判定器（纯状态机，无 I/O）：
 * 仅当整机 MemAvailable 持续危急 + 本子进程 RSS 显著 + PSI memory full 累计值连续增长达阈值时才返回触发事件；
 * 缺数据、正常主机、瞬时毛刺、旧尖峰回落或其它进程占内存均立即清零计数，绝不误杀。
 */
export class FfmpegMemoryGuardEvaluator {
  private readonly thresholds: FfmpegMemoryGuardThresholds;
  private prevPsi: { fullTotalUs: number; sampledAtMs: number } | null = null;
  private criticalStreak = 0;

  constructor(
    private readonly pid: number,
    thresholds?: Partial<FfmpegMemoryGuardThresholds>,
  ) {
    this.thresholds = resolveThresholds(thresholds);
  }

  get streak(): number {
    return this.criticalStreak;
  }

  reset(): void {
    this.prevPsi = null;
    this.criticalStreak = 0;
  }

  observe(sample: FfmpegMemorySample | null): FfmpegMemoryCriticalEvent | null {
    if (!sample || !isValidSample(sample)) {
      this.reset();
      return null;
    }
    const prev = this.prevPsi;
    this.prevPsi = { fullTotalUs: sample.psiFullTotalUs, sampledAtMs: sample.sampledAtMs };
    if (!prev) {
      this.criticalStreak = 0;
      return null;
    }
    const dtMs = sample.sampledAtMs - prev.sampledAtMs;
    const deltaUs = sample.psiFullTotalUs - prev.fullTotalUs;
    if (dtMs <= 0 || deltaUs <= 0) {
      this.criticalStreak = 0;
      return null;
    }
    const intervalFullPct = (deltaUs / (dtMs * 1_000)) * 100;
    const t = this.thresholds;
    const memAvailableThresholdBytes = Math.min(
      t.criticalMemAvailableMaxBytes,
      Math.floor(sample.memTotalBytes * t.criticalMemAvailableRatio),
    );
    const childRssThresholdBytes = Math.min(
      t.significantRssMaxBytes,
      Math.max(t.significantRssMinBytes, Math.floor(sample.memTotalBytes * t.significantRssRatio)),
    );
    const hostMemCritical = sample.memAvailableBytes <= memAvailableThresholdBytes;
    const childRssSignificant = sample.childRssBytes >= childRssThresholdBytes;
    const psiGrowingCritical = intervalFullPct >= t.criticalPsiFullIntervalPct;
    if (!hostMemCritical || !childRssSignificant || !psiGrowingCritical) {
      this.criticalStreak = 0;
      return null;
    }
    this.criticalStreak += 1;
    if (this.criticalStreak < t.consecutiveCriticalSamples || sample.psiFullAvg10 < t.criticalPsiFullAvg10Pct) {
      return null;
    }
    return {
      pid: this.pid,
      memTotalBytes: sample.memTotalBytes,
      memAvailableBytes: sample.memAvailableBytes,
      memAvailableThresholdBytes,
      childRssBytes: sample.childRssBytes,
      childRssThresholdBytes,
      psiFullAvg10: sample.psiFullAvg10,
      psiFullIntervalPct: intervalFullPct,
      consecutiveCriticalSamples: this.criticalStreak,
    };
  }
}

function formatMemSize(bytes: number): string {
  if (bytes >= GiB) return `${(bytes / GiB).toFixed(2)} GiB`;
  return `${Math.round(bytes / MiB)} MiB`;
}

export const FFMPEG_MEMORY_GUARD_RECEIPT_KIND = "ffmpeg_memory_guard" as const;

export interface FfmpegMemoryGuardReceipt {
  kind: typeof FFMPEG_MEMORY_GUARD_RECEIPT_KIND;
  platform: "linux";
  reason: "host_memory_critical";
  blockSameTurnResubmit: true;
  userMessage: string;
  diagnostic: string;
  metrics: FfmpegMemoryCriticalEvent;
}

export function formatFfmpegMemoryGuardFailure(event: FfmpegMemoryCriticalEvent): string {
  const avail = formatMemSize(event.memAvailableBytes);
  const rss = formatMemSize(event.childRssBytes);
  const psiPct = event.psiFullIntervalPct.toFixed(1);
  const avg10 = event.psiFullAvg10.toFixed(1);
  return `宿主内存持续危急（整机 MemAvailable=${avail}，当前渲染子进程 PID=${event.pid} RSS=${rss}，PSI memory full 连续 ${event.consecutiveCriticalSamples} 次增长，当前区间=${psiPct}% / avg10=${avg10}%），已终止当前渲染子进程以保护服务，尚未生成成片；已有原片已保留，禁止自动重试相同渲染规格，请待整机资源恢复后重新确认。`;
}

/** 面向用户的简洁说明：不暴露主机 PID、PSI、MemAvailable、RSS 等底层诊断。 */
export function formatFfmpegMemoryGuardUserMessage(): string {
  return "宿主内存持续危急，已停止本次本地渲染以保护服务，尚未生成成片；已有原片已保留，本轮禁止自动重试，请待宿主资源恢复后在新消息中重新发起。";
}

/** 同轮重复提交本地渲染的简洁拒绝说明（不含底层主机指标，引导等待用户新消息确认）。 */
export function formatFfmpegMemoryGuardResubmitBlockedMessage(): string {
  return "该作品本轮本地渲染已因内存持续危急停止（尚未生成成片，已有原片已保留），本轮禁止自动重新提交；请告知用户待宿主资源恢复后发送新消息确认再重新发起。";
}

/** 序列化结构化失败回执写入 production_attempt_outputs.detail（复用已有列，不改表结构）。 */
export function serializeFfmpegMemoryGuardReceipt(
  event: FfmpegMemoryCriticalEvent,
  options?: { diagnostic?: string; userMessage?: string },
): string {
  const receipt: FfmpegMemoryGuardReceipt = {
    kind: FFMPEG_MEMORY_GUARD_RECEIPT_KIND,
    platform: "linux",
    reason: "host_memory_critical",
    blockSameTurnResubmit: true,
    userMessage: options?.userMessage ?? formatFfmpegMemoryGuardUserMessage(),
    diagnostic: options?.diagnostic ?? formatFfmpegMemoryGuardFailure(event),
    metrics: event,
  };
  return JSON.stringify(receipt);
}

/** 严格解析 Linux 本地 ffmpeg 内存熔断结构化回执；普通文本报错或畸形 JSON 一律返回 null。 */
export function parseFfmpegMemoryGuardReceipt(
  detail: string | null | undefined,
): FfmpegMemoryGuardReceipt | null {
  if (!detail) return null;
  const trimmed = detail.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed as Partial<FfmpegMemoryGuardReceipt>;
  const metrics = rec.metrics as Partial<FfmpegMemoryCriticalEvent> | undefined;
  if (
    rec.kind !== FFMPEG_MEMORY_GUARD_RECEIPT_KIND
    || rec.platform !== "linux"
    || rec.reason !== "host_memory_critical"
    || rec.blockSameTurnResubmit !== true
    || typeof rec.userMessage !== "string"
    || !rec.userMessage.trim()
    || typeof rec.diagnostic !== "string"
    || !rec.diagnostic.trim()
    || !metrics
    || typeof metrics !== "object"
    || !Number.isInteger(metrics.pid)
    || (metrics.pid ?? 0) <= 0
    || typeof metrics.memTotalBytes !== "number"
    || !Number.isFinite(metrics.memTotalBytes)
    || metrics.memTotalBytes <= 0
    || typeof metrics.memAvailableBytes !== "number"
    || !Number.isFinite(metrics.memAvailableBytes)
    || metrics.memAvailableBytes < 0
    || typeof metrics.childRssBytes !== "number"
    || !Number.isFinite(metrics.childRssBytes)
    || metrics.childRssBytes < 0
    || typeof metrics.psiFullAvg10 !== "number"
    || !Number.isFinite(metrics.psiFullAvg10)
    || metrics.psiFullAvg10 < 0
    || typeof metrics.psiFullIntervalPct !== "number"
    || !Number.isFinite(metrics.psiFullIntervalPct)
    || metrics.psiFullIntervalPct < 0
    || !Number.isInteger(metrics.consecutiveCriticalSamples)
    || (metrics.consecutiveCriticalSamples ?? 0) < 1
  ) {
    return null;
  }
  return rec as FfmpegMemoryGuardReceipt;
}

/**
 * 为已启动的 FFmpeg 子进程开启 Linux 内存危急守护：
 * - 非 Linux 或显式关闭时零定时器、零 /proc 读取；
 * - 串行异步采样（不重叠），定时器一律 unref，不阻塞进程退出；
 * - 命中后先 stop 自身再单次回调 onCritical，由调用方终止当前仍存活的 spawned child 并等待实际退出。
 */
export function startFfmpegMemoryGuard(
  pid: number,
  onCritical: (event: FfmpegMemoryCriticalEvent) => void,
  config?: FfmpegMemoryGuardConfig,
): FfmpegMemoryGuardHandle {
  const thresholds = resolveThresholds(config?.thresholds);
  const platform = config?.platform ?? process.platform;
  if (config?.enabled === false || platform !== "linux" || !Number.isInteger(pid) || pid <= 0) {
    return { stop() {}, graceKillMs: thresholds.graceKillMs };
  }
  const sampler: FfmpegMemorySampler = config?.sampler ?? (targetPid => readLinuxFfmpegMemorySample(targetPid, config?.nowMs));
  const evaluator = new FfmpegMemoryGuardEvaluator(pid, thresholds);
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;

  const stop = () => {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const scheduleNext = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      void poll();
    }, thresholds.sampleIntervalMs);
    timer.unref();
  };

  const poll = async () => {
    if (stopped) return;
    let sample: FfmpegMemorySample | null = null;
    try {
      sample = await sampler(pid);
    } catch {
      sample = null;
    }
    if (stopped) return;
    const triggered = evaluator.observe(sample);
    if (triggered) {
      stop();
      onCritical(triggered);
      return;
    }
    scheduleNext();
  };

  void poll();
  return { stop, graceKillMs: thresholds.graceKillMs };
}
