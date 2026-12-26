import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

/** 按 Frame 既有部署约定解析离线 Python 解释器（优先显式参数 -> FRAME_FACE_PYTHON -> FRAME_ASR_HOME -> /opt/frame-asr -> python3）。 */
export function resolveFaceProbePythonPath(
  explicit?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const trimmedExplicit = explicit?.trim();
  if (trimmedExplicit) return trimmedExplicit;
  const fromEnv = env.FRAME_FACE_PYTHON?.trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const asrHome = env.FRAME_ASR_HOME?.trim() || "/opt/frame-asr";
  const asrPy = path.join(asrHome, "bin", "python");
  if (existsSync(asrPy)) return asrPy;
  const asrPy3 = path.join(asrHome, "bin", "python3");
  if (existsSync(asrPy3)) return asrPy3;
  return "python3";
}

/** 定位随代码仓与主镜像发布的 scripts/frame-face-probe.py（支持源码与 dist 两种运行目录，失效环境变量安全回退）。 */
export function resolveFaceProbeScriptPath(
  explicit?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const trimmedExplicit = explicit?.trim();
  if (trimmedExplicit) return trimmedExplicit;
  const fromEnv = env.FRAME_FACE_SCRIPT?.trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const candidates = [
    path.resolve(THIS_DIR, "../../../../../scripts/frame-face-probe.py"),
    path.resolve(THIS_DIR, "../../../../../../scripts/frame-face-probe.py"),
    path.resolve(process.cwd(), "scripts/frame-face-probe.py"),
    "/app/scripts/frame-face-probe.py",
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0]!;
}
