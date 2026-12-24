import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { timedOverlayInput } from "./finishing-transforms.js";
import { sanitizePersistedMouthRoi, type LipSyncDirective, type PersistedLipSyncSegmentAudit } from "./lip-contract.js";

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
  directive: LipSyncDirective;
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
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let aborted = false;
    let settled = false;

    const killChild = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // 进程已退出时忽略
      }
    };
    const onAbort = () => {
      aborted = true;
      killChild();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      aborted = true;
      killChild();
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
    const pyRes = await runSubprocess(pythonPath, pyArgs, input.signal, 240_000);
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
