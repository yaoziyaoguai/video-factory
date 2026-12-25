import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { MixedConcatSegments } from "../../shared/agent/generated/contracts.js";
import { frame } from "./cut-clock.js";
import { mapTargetMsToSourceMs, timedOverlayInput } from "./finishing-transforms.js";
import {
  sanitizeNaturalRestRanges,
  sanitizePersistedMouthRoi,
  type LipSyncDirective,
  type PersistedLipSyncSegmentAudit,
} from "./lip-contract.js";

/** 当口型段尾边界距离所属切片尾端不超过该量化/收尾余量时，平滑延伸至该切片最后一帧，消除尾端 1–2 帧露齿跳变。 */
export const LIP_TAIL_SNAP_MARGIN_MS = 120;

/**
 * 将口型覆盖窗口尾边界对齐至所属视频切片末帧（严格受限于 <= segEndFrame，绝不越界串镜）：
 * - 当旁白因 MP3 帧长或句尾静音比所属切片尾端短 <= 120ms（如 59.856s vs 59.958s 差 2 帧）时，
 *   将 endFrame 延伸至 segEndFrame，并同步刷新 endMs / activeFrames / sourceDurationMs / narrationSliceDurationMs；
 * - 若旁白远早于切片结尾结束（剩余 > marginMs），保持原重叠窗口不变。
 */
export function alignLipDirectiveTailToSegmentBoundary(
  directive: LipSyncDirective,
  segment: MixedConcatSegments[number] | undefined,
  segmentClockEntry: { start: number; frames: number } | undefined,
  fps: number,
  marginMs: number = LIP_TAIL_SNAP_MARGIN_MS,
): LipSyncDirective {
  if (!segment || !segmentClockEntry || !Number.isFinite(fps) || fps <= 0) return directive;
  const segStartFrame = frame(segmentClockEntry.start, fps);
  const segEndFrame = segStartFrame + segmentClockEntry.frames;
  if (directive.startFrame >= segEndFrame || directive.endFrame >= segEndFrame) {
    return directive;
  }
  const tailGapFrames = segEndFrame - directive.endFrame;
  const tailGapMs = (tailGapFrames * 1000) / fps;
  if (tailGapFrames <= 0 || tailGapMs > marginMs + 1e-6) {
    return directive;
  }
  const nextEndFrame = segEndFrame;
  const nextActiveFrames = nextEndFrame - directive.startFrame;
  const nextEndMs = Math.round((nextEndFrame * 1000) / fps);
  const nextNarrationSliceDurationMs = (nextActiveFrames * 1000) / fps;
  let nextSourceDurationMs = directive.sourceDurationMs;
  if (segment.kind === "video") {
    const baseSourceStartMs = segment.pictureSource?.startMs ?? segment.startMs;
    const mappedEndOffsetMs = segment.timeAnchors
      ? Math.round(mapTargetMsToSourceMs(segment.timeAnchors, segment.durationMs))
      : Math.round(segment.durationMs);
    nextSourceDurationMs = Math.max(
      directive.sourceDurationMs,
      Math.max(1, baseSourceStartMs + mappedEndOffsetMs - directive.sourceStartMs),
    );
  }
  return {
    ...directive,
    endFrame: nextEndFrame,
    endMs: nextEndMs,
    activeFrames: nextActiveFrames,
    narrationSliceDurationMs: nextNarrationSliceDurationMs,
    sourceDurationMs: nextSourceDurationMs,
  };
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

export interface LipSyncOverlayResult {
  segmentIndex: number;
  startFrame: number;
  endFrame: number;
  activeFrames: number;
  /** 仅表示预处理产生叠层，成片生效范围由解码核验确定。 */
  applied: boolean;
  status: "applied" | "partial_fallback" | "fallback_original";
  overlayFile: string | null;
  roiX: number;
  roiY: number;
  roiW: number;
  roiH: number;
  reportFile: string;
  reasonCode?: string;
  reason?: string;
  warnings: string[];
  persistedAudit: PersistedLipSyncSegmentAudit;
  audit?: Record<string, unknown>;
}

export interface PrepareLipSyncOverlayInput {
  directive: Omit<LipSyncDirective, "explicitSegmentTargeted" | "sourceStartMs" | "sourceDurationMs">
    & Partial<Pick<LipSyncDirective, "explicitSegmentTargeted" | "sourceStartMs" | "sourceDurationMs">>;
  ffmpegPath: string;
  /** 与主渲染完全同源的局部视频子滤镜链（已含构图/镜像/归一化与 exact cutClock 帧裁剪，输出标签 [lip_src]）。 */
  videoInputArgs: readonly string[];
  videoFilterComplex: string;
  frameWidth: number;
  frameHeight: number;
  fps: number;
  attemptDir: string;
  threads: number;
  signal?: AbortSignal;
  /** 可选覆盖 Python 与脚本路径（供独立测试注入）。 */
  pythonPath?: string;
  scriptPath?: string;
  asrModelDir?: string;
  skipAsr?: boolean;
  onEngineStart?: () => void;
  session?: LipEngineSession;
}

export interface ProbeLipSyncSpeakerBrollInput {
  directive: LipSyncDirective;
  ffmpegPath: string;
  threads: number;
  signal?: AbortSignal;
  pythonPath?: string;
  scriptPath?: string;
  session?: LipEngineSession;
}

export interface LipSyncSpeakerBrollProbeResult {
  probeOnly: boolean;
  hasFace: boolean;
  faceFrames: number;
  sampledFrames: number;
  isNonSpeakerBroll: boolean;
  reasonCode?: string;
}

/** 按 Frame 既有部署约定解析离线 Python 解释器（优先环境变量 -> FRAME_ASR_HOME -> 线上 /opt/frame-asr）。 */
export function resolveLipPythonPath(explicit?: string, env: Readonly<Record<string, string | undefined>> = process.env): string {
  if (explicit) return explicit;
  const fromEnv = env.FRAME_LIP_PYTHON?.trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const asrHome = env.FRAME_ASR_HOME?.trim() || "/opt/frame-asr";
  const asrPy = path.join(asrHome, "bin", "python");
  if (existsSync(asrPy)) return asrPy;
  const asrPy3 = path.join(asrHome, "bin", "python3");
  if (existsSync(asrPy3)) return asrPy3;
  return "python3";
}

/** 定位随代码仓与主镜像发布的 scripts/frame-lip-sync.py（支持源码与 dist 两种运行目录）。 */
export function resolveLipScriptPath(explicit?: string, env: Readonly<Record<string, string | undefined>> = process.env): string {
  if (explicit) return explicit;
  const fromEnv = env.FRAME_LIP_SCRIPT?.trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const candidates = [
    path.resolve(THIS_DIR, "../../../../../scripts/frame-lip-sync.py"),
    path.resolve(THIS_DIR, "../../../../../../scripts/frame-lip-sync.py"),
    path.resolve(process.cwd(), "scripts/frame-lip-sync.py"),
    "/app/scripts/frame-lip-sync.py",
  ];
  for (const cand of candidates) {
    if (existsSync(cand)) return cand;
  }
  return candidates[0]!;
}

// 仅随仓脚本支持复用协议。取消/超时同时终止该段 Python 启动的 FFmpeg，等待退出再处理下一段。
function killEngine(child: ReturnType<typeof spawn>): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === "win32") child.kill("SIGKILL");
    else process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

function makeEngineError(message: string, name?: string): Error {
  const err = new Error(message);
  if (name) err.name = name;
  return err;
}

function startEngine(python: string, script: string) {
  const child = spawn(python, ["-I", script, "--session"], { detached: process.platform !== "win32" });
  let request = 0;
  let pending: ((result: string) => void) | undefined;
  let buffer = "";
  let stderr = "";
  let error: Error | undefined;
  let exited = false;
  const stop = () => killEngine(child);
  const done = new Promise<void>(resolve => {
    const finish = () => {
      if (exited) return;
      exited = true;
      const complete = pending;
      pending = undefined;
      complete?.("");
      resolve();
    };
    child.once("error", err => {
      error = err;
      finish();
    });
    child.stdin.on("error", err => {
      error = err;
      stop();
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-4096);
    });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      buffer += chunk;
      if (!pending || buffer.length > 1_048_576) return stop();
      let nl: number;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        if (!pending) return stop();
        if (!line.startsWith("{")) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (
          parsed
          && typeof parsed === "object"
          && !Array.isArray(parsed)
          && typeof (parsed as { request?: unknown }).request === "number"
          && "result" in parsed
        ) {
          const complete = pending;
          pending = undefined;
          complete(line);
          if (buffer.trim().length > 0) return stop();
          return;
        }
      }
    });
    child.once("close", finish);
  });
  return {
    python,
    script,
    async run(args: readonly string[], signal?: AbortSignal) {
      if (pending) throw new Error("真口型引擎仅支持串行调用。");
      if (exited || error || child.exitCode !== null || child.signalCode !== null) {
        throw error ?? new Error("真口型引擎已退出。");
      }
      if (signal?.aborted) throw makeEngineError("任务已取消。", "AbortError");
      stderr = "";
      let abortedOrTimedOut = false;
      const abortRun = () => {
        abortedOrTimedOut = true;
        stop();
      };
      signal?.addEventListener("abort", abortRun, { once: true });
      const timer = setTimeout(abortRun, 240_000);
      try {
        const line = await new Promise<string>(resolve => {
          pending = resolve;
          child.stdin.write(JSON.stringify(args) + "\n");
        });
        if (!line) {
          if (abortedOrTimedOut || signal?.aborted) {
            throw makeEngineError("真口型引擎已停止或取消。", "AbortError");
          }
          if (error) throw error;
          const tail = stderr.trim().slice(-240);
          throw new Error(`真口型引擎已停止或超时${tail ? `：${tail}` : "。"}`);
        }
        const reply = JSON.parse(line);
        if (reply?.request !== request++ || !reply.result) throw new Error("真口型引擎返回的段序不符。");
        return { code: 0, stdout: JSON.stringify(reply.result), stderr, aborted: false };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abortRun);
      }
    },
    async close(force = false) {
      if (!exited) {
        if (!force && !pending && !error && child.stdin.writable) {
          child.stdin.end();
          const grace = setTimeout(stop, 300);
          grace.unref();
          try {
            await done;
          } finally {
            clearTimeout(grace);
          }
          return;
        }
        stop();
      }
      await done;
    },
  };
}

export class LipEngineSession {
  private engine: ReturnType<typeof startEngine> | undefined;

  async run(python: string, script: string, args: readonly string[], signal?: AbortSignal) {
    if (this.engine && (this.engine.python !== python || this.engine.script !== script)) {
      await this.close();
    }
    this.engine ??= startEngine(python, script);
    try {
      return await this.engine.run(args, signal);
    } catch (error) {
      await this.close(true);
      throw error;
    }
  }

  async close(force = false) {
    const engine = this.engine;
    this.engine = undefined;
    await engine?.close(force);
  }
}

function runSubprocess(
  command: string,
  args: readonly string[],
  signal?: AbortSignal,
  timeoutMs = 180_000,
): Promise<{ code: number | null; stdout: string; stderr: string; aborted: boolean }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      resolve({ code: null, stdout: "", stderr: "aborted", aborted: true });
      return;
    }
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    let stdout = "";
    let stderr = "";
    let aborted = false;
    let settled = false;

    const onAbort = () => {
      aborted = true;
      killEngine(child);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      aborted = true;
      killEngine(child);
    }, timeoutMs);

    child.stdout?.on("data", chunk => {
      if (stdout.length < 1_048_576) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", chunk => {
      if (stderr.length < 262_144) stderr += chunk.toString("utf8");
    });
    child.on("error", err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
    child.on("close", code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ code, stdout, stderr, aborted });
    });
  });
}

/**
 * 在全段 lipSlice 切片与完整口型合成之前，对未显式指定 segmentIndices 的视频段执行极速说话人/B-roll 预筛：
 * - 仅当 !directive.explicitSegmentTargeted 且未使用自定义 FRAME_LIP_SCRIPT 时生效；
 * - 任何脚本不支持、非零退出、DETECTOR_UNAVAILABLE、超时或格式异常均返回 isNonSpeakerBroll=false，
 *   安全回退继续执行常规 prepareLipSyncOverlay，绝不静默误豁免。
 */
export async function probeLipSyncSpeakerBroll(
  input: ProbeLipSyncSpeakerBrollInput,
): Promise<LipSyncSpeakerBrollProbeResult> {
  const { directive } = input;
  const conservative = (reasonCode: string): LipSyncSpeakerBrollProbeResult => ({
    probeOnly: false,
    hasFace: false,
    faceFrames: 0,
    sampledFrames: 0,
    isNonSpeakerBroll: false,
    reasonCode,
  });

  if (directive.explicitSegmentTargeted) {
    return conservative("EXPLICIT_SEGMENT_TARGETED");
  }
  if (!input.scriptPath && process.env.FRAME_LIP_SCRIPT?.trim()) {
    return conservative("CUSTOM_SCRIPT_SKIPPED");
  }
  if (input.signal?.aborted) {
    return conservative("ABORTED");
  }

  const scriptPath = resolveLipScriptPath(input.scriptPath);
  if (!existsSync(scriptPath)) {
    return conservative("SCRIPT_MISSING");
  }

  const probeThreads = String(Math.max(1, Math.min(4, input.threads)));
  const probeArgs = [
    "--probe-speaker-only",
    "--target-video", directive.corpusFilePath,
    "--source-start-ms", String(Math.max(0, Math.round(directive.sourceStartMs))),
    "--source-duration-ms", String(Math.max(1, Math.round(directive.sourceDurationMs))),
    "--threads", probeThreads,
    "--ffmpeg", input.ffmpegPath,
  ];
  const pythonPath = resolveLipPythonPath(input.pythonPath);

  let pyRes: { code: number | null; stdout: string; stderr: string; aborted: boolean };
  if (input.session) {
    try {
      pyRes = await input.session.run(pythonPath, scriptPath, probeArgs, input.signal);
    } catch (error) {
      if (input.signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
        return conservative("ABORTED");
      }
      if (error instanceof Error && /unrecognized arguments:.*--probe-speaker-only/i.test(error.message)) {
        return conservative("PROBE_UNSUPPORTED");
      }
      return conservative("PROBE_ENGINE_ERROR");
    }
  } else {
    try {
      pyRes = await runSubprocess(pythonPath, ["-I", scriptPath, ...probeArgs], input.signal, 30_000);
    } catch {
      return conservative("PROBE_EXEC_EXCEPTION");
    }
  }

  if (pyRes.aborted) {
    return conservative("ABORTED");
  }
  if (pyRes.code !== 0) {
    if (/unrecognized arguments:.*--probe-speaker-only/i.test(pyRes.stderr)) {
      return conservative("PROBE_UNSUPPORTED");
    }
    return conservative("PROBE_NONZERO_EXIT");
  }

  const lines = pyRes.stdout.trim().split(/\r?\n/).filter(Boolean);
  const lastLine = lines.at(-1);
  if (!lastLine) {
    return conservative("EMPTY_PROBE_REPORT");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(lastLine);
  } catch {
    return conservative("INVALID_PROBE_JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return conservative("INVALID_PROBE_REPORT");
  }
  const rec = parsed as {
    probe_only?: unknown;
    has_face?: unknown;
    face_frames?: unknown;
    sampled_frames?: unknown;
    is_non_speaker_broll?: unknown;
    reason_code?: unknown;
  };
  if (
    rec.probe_only !== true
    || typeof rec.has_face !== "boolean"
    || typeof rec.face_frames !== "number"
    || !Number.isFinite(rec.face_frames)
    || typeof rec.sampled_frames !== "number"
    || !Number.isFinite(rec.sampled_frames)
    || typeof rec.is_non_speaker_broll !== "boolean"
  ) {
    return conservative("INVALID_PROBE_REPORT");
  }

  const reasonCode = typeof rec.reason_code === "string" && rec.reason_code ? rec.reason_code : undefined;
  if (reasonCode === "DETECTOR_UNAVAILABLE") {
    return {
      probeOnly: true,
      hasFace: rec.has_face,
      faceFrames: rec.face_frames,
      sampledFrames: rec.sampled_frames,
      isNonSpeakerBroll: false,
      reasonCode: "DETECTOR_UNAVAILABLE",
    };
  }

  return {
    probeOnly: true,
    hasFace: rec.has_face,
    faceFrames: rec.face_frames,
    sampledFrames: rec.sampled_frames,
    isNonSpeakerBroll: rec.is_non_speaker_broll,
    ...(reasonCode ? { reasonCode } : {}),
  };
}

/**
 * 为单个已获授权的静音说话人片段按最终 cutClock 准备无损 RGBA ROI 叠层与可审查 QC 报告。
 * 任何缺证据、多人、遮挡、引擎异常或质量不达标均保守回退原画面（overlayFile=null）并产出清晰中文告警，绝不伪造或阻断原片交付。
 */
export async function prepareLipSyncOverlay(input: PrepareLipSyncOverlayInput): Promise<LipSyncOverlayResult> {
  const { directive } = input;
  const tag = `lip-seg-${directive.segmentIndex}`;
  const targetSliceFile = path.join(input.attemptDir, `${tag}-target.mp4`);
  const overlayFile = path.join(input.attemptDir, `${tag}-overlay.mov`);
  const reportFile = path.join(input.attemptDir, `${tag}-report.json`);

  const fallback = (reasonCode: string, reason: string): LipSyncOverlayResult => ({
    segmentIndex: directive.segmentIndex,
    startFrame: directive.startFrame,
    endFrame: directive.endFrame,
    activeFrames: directive.activeFrames,
    applied: false,
    status: "fallback_original",
    overlayFile: null,
    roiX: 0,
    roiY: 0,
    roiW: 0,
    roiH: 0,
    reportFile,
    reasonCode,
    reason,
    warnings: [`第 ${directive.segmentIndex + 1} 段真口型未启用，已保守保留原画面：${reason}`],
    persistedAudit: {
      segmentIndex: directive.segmentIndex,
      status: "fallback_original",
      startMs: directive.startMs,
      endMs: directive.endMs,
      activeFrames: 0,
      protectedFrames: directive.activeFrames,
      reasonCode,
    },
  });

  if (input.signal?.aborted) {
    return fallback("ABORTED", "任务已取消。");
  }

  const scriptPath = resolveLipScriptPath(input.scriptPath);
  if (!existsSync(scriptPath)) {
    return fallback("SCRIPT_MISSING", "本地真口型脚本缺失。");
  }

  // 1) 提取与主渲染完全同源的最终时钟目标画面切片（保证构图、缩放、镜像与 cutClock 零偏移）
  const sliceThreads = String(Math.max(1, Math.min(4, input.threads)));
  const ffArgs = [
    "-y", "-hide_banner", "-loglevel", "error",
    "-filter_threads", sliceThreads, "-filter_complex_threads", sliceThreads,
    ...input.videoInputArgs,
    "-filter_complex", input.videoFilterComplex,
    "-map", "[lip_src]",
    "-an",
    "-r:v", String(input.fps), "-fps_mode:v", "cfr",
    "-c:v", "libx264", "-threads", sliceThreads, "-preset", "ultrafast", "-crf", "14", "-pix_fmt", "yuv420p",
    targetSliceFile,
  ];
  try {
    const ffRes = await runSubprocess(input.ffmpegPath, ffArgs, input.signal, 120_000);
    if (ffRes.aborted || ffRes.code !== 0) {
      return fallback("SLICE_EXTRACT_FAILED", `目标区间画面切片失败（exit=${ffRes.code}）。`);
    }

    // 2) 调用本地离线 CPU 真口型引擎（仅使用原始单人说话视频自身作为同人口形库 + 最终时钟配音切片）
    const pythonPath = resolveLipPythonPath(input.pythonPath);
    const pyArgs = [
      "-I",
      scriptPath,
      "--target-video", targetSliceFile,
      "--corpus-video", directive.corpusFilePath,
      "--target-audio", directive.narrationFilePath,
      "--audio-start-ms", directive.narrationSliceStartMs.toFixed(2),
      "--audio-duration-ms", directive.narrationSliceDurationMs.toFixed(2),
      "--overlay-out", overlayFile,
      "--report-json", reportFile,
      "--ffmpeg", input.ffmpegPath,
      "--threads", sliceThreads,
      "--corpus-center-ms", String(directive.corpusCenterMs),
    ];
    if (directive.identityReferencePath) {
      pyArgs.push("--identity-reference", directive.identityReferencePath);
    }
    if (input.asrModelDir) {
      pyArgs.push("--asr-model-dir", input.asrModelDir);
    }
    if (input.skipAsr) {
      pyArgs.push("--skip-asr");
    }

    input.onEngineStart?.();
    let pyRes: { code: number | null; stdout: string; stderr: string; aborted: boolean };
    if (input.session && !input.scriptPath && !process.env.FRAME_LIP_SCRIPT?.trim()) {
      try {
        pyRes = await input.session.run(pythonPath, scriptPath, pyArgs.slice(2), input.signal);
      } catch (error) {
        if (input.signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
          return fallback("ABORTED", "真口型计算已取消或超时。");
        }
        return fallback("ENGINE_ERROR", error instanceof Error ? error.message : String(error));
      }
    } else {
      pyRes = await runSubprocess(pythonPath, pyArgs, input.signal, 240_000);
    }
    if (pyRes.aborted) {
      return fallback("ABORTED", "真口型计算已取消或超时。");
    }
    if (pyRes.code !== 0) {
      const errTail = pyRes.stderr.trim().slice(-240);
      return fallback("ENGINE_ERROR", `真口型本地引擎退出异常（exit=${pyRes.code}${errTail ? `: ${errTail}` : ""}）。`);
    }

    const lines = pyRes.stdout.trim().split(/\r?\n/).filter(Boolean);
    const lastLine = lines.at(-1);
    if (!lastLine) {
      return fallback("EMPTY_REPORT", "真口型引擎未返回结构化结果。");
    }
    const parsed = JSON.parse(lastLine) as {
      applied?: boolean;
      status?: "applied" | "partial_fallback" | "fallback_original";
      reason_code?: string;
      reason?: string;
      roi?: { x: number; y: number; width: number; height: number };
      warnings?: string[];
      frame_stats?: {
        total?: number;
        active?: number;
        fallback?: number;
        multi_face?: number;
        occluded?: number;
      };
      qc?: {
        mean_seam_l1?: number;
        mean_open_voiced_px?: number;
        mean_open_silent_px?: number;
      };
      natural_rest_ranges?: unknown;
    };

    const totalF = typeof parsed.frame_stats?.total === "number" ? parsed.frame_stats.total : directive.activeFrames;
    const activeF = typeof parsed.frame_stats?.active === "number" ? parsed.frame_stats.active : 0;
    const protectedF = Math.max(0, totalF - activeF);
    const multiF = typeof parsed.frame_stats?.multi_face === "number" ? parsed.frame_stats.multi_face : 0;
    const occF = typeof parsed.frame_stats?.occluded === "number" ? parsed.frame_stats.occluded : 0;

    if (parsed.applied !== true || !parsed.roi || !existsSync(overlayFile)) {
      const reasonCode = parsed.reason_code ?? "FALLBACK_ORIGINAL";
      return {
        segmentIndex: directive.segmentIndex,
        startFrame: directive.startFrame,
        endFrame: directive.endFrame,
        activeFrames: directive.activeFrames,
        applied: false,
        status: "fallback_original",
        overlayFile: null,
        roiX: 0,
        roiY: 0,
        roiW: 0,
        roiH: 0,
        reportFile,
        reasonCode,
        ...(parsed.reason ? { reason: parsed.reason } : {}),
        warnings: [
          `第 ${directive.segmentIndex + 1} 段真口型已保守保留原画面：${parsed.reason ?? "证据或质量未达到合成门禁。"}`,
        ],
        persistedAudit: {
          segmentIndex: directive.segmentIndex,
          status: "fallback_original",
          startMs: directive.startMs,
          endMs: directive.endMs,
          activeFrames: 0,
          protectedFrames: directive.activeFrames,
          ...(multiF > 0 ? { multiFaceFrames: multiF } : {}),
          ...(occF > 0 ? { occludedFrames: occF } : {}),
          reasonCode,
        },
        audit: parsed as unknown as Record<string, unknown>,
      };
    }

    const mouthRoi = sanitizePersistedMouthRoi(parsed.roi, input.frameWidth, input.frameHeight);
    if (!mouthRoi || parsed.frame_stats?.total !== directive.endFrame - directive.startFrame
      || !Number.isSafeInteger(activeF) || activeF <= 0 || activeF > totalF
      || (parsed.status !== "applied" && parsed.status !== "partial_fallback")) {
      return fallback("INVALID_OVERLAY_REPORT", "引擎返回的区域、状态或有效帧数与目标区间不符。");
    }
    const naturalRestRanges = sanitizeNaturalRestRanges(parsed.natural_rest_ranges, totalF);
    const warnings = (parsed.warnings ?? []).map(w => `第 ${directive.segmentIndex + 1} 段真口型：${w}`);
    const status = protectedF > 0 ? "partial_fallback" : parsed.status;
    return {
      segmentIndex: directive.segmentIndex,
      startFrame: directive.startFrame,
      endFrame: directive.endFrame,
      activeFrames: directive.activeFrames,
      applied: true,
      status,
      overlayFile,
      roiX: mouthRoi.x,
      roiY: mouthRoi.y,
      roiW: mouthRoi.width,
      roiH: mouthRoi.height,
      reportFile,
      warnings,
      persistedAudit: {
        segmentIndex: directive.segmentIndex,
        status,
        startMs: directive.startMs,
        endMs: directive.endMs,
        activeFrames: activeF,
        protectedFrames: protectedF,
        ...(multiF > 0 ? { multiFaceFrames: multiF } : {}),
        ...(occF > 0 ? { occludedFrames: occF } : {}),
        ...(typeof parsed.qc?.mean_seam_l1 === "number" ? { meanSeamL1: parsed.qc.mean_seam_l1 } : {}),
        ...(typeof parsed.qc?.mean_open_voiced_px === "number" ? { meanOpenVoicedPx: parsed.qc.mean_open_voiced_px } : {}),
        ...(typeof parsed.qc?.mean_open_silent_px === "number" ? { meanOpenSilentPx: parsed.qc.mean_open_silent_px } : {}),
        mouthRoi,
        ...(naturalRestRanges ? { naturalRestRanges } : {}),
      },
      audit: parsed as unknown as Record<string, unknown>,
    };
  } catch (error) {
    return fallback("EXEC_EXCEPTION", error instanceof Error ? error.message : String(error));
  } finally {
    await rm(targetSliceFile, { force: true }).catch(() => {});
  }
}

/**
 * 构建在 concat 之后、visualPatches/dataCards/subtitles 之前叠加的真口型局部 RGBA ROI 滤镜链。
 * 口外像素保持原视频流零重采样，严格按 cutClock 帧范围合成。
 */
export function buildLipSyncOverlayFilters(
  baseLabel: string,
  overlays: ReadonlyArray<{
    inputIndex: number;
    startFrame: number;
    endFrame: number;
    roiX: number;
    roiY: number;
  }>,
  outputLabel: string,
  fps: number,
): string[] {
  if (overlays.length === 0) return [];
  const filters: string[] = [];
  let current = baseLabel;
  for (let i = 0; i < overlays.length; i++) {
    const ov = overlays[i]!;
    const isLast = i === overlays.length - 1;
    const next = isLast ? outputLabel : `vlip_${i}`;
    const streamLbl = `lip_ov_${i}`;
    filters.push(`[${ov.inputIndex}:v]${timedOverlayInput(ov.startFrame, ov.endFrame, fps)}[${streamLbl}]`);
    filters.push(
      `[${current}][${streamLbl}]overlay=x=${ov.roiX}:y=${ov.roiY}:eval=init:eof_action=pass[${next}]`,
    );
    current = next;
  }
  return filters;
}
