import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { copyFile, link, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ExecutionInput } from "../../shared/agent/generated/contracts.js";
import type { RunRow } from "./production-store.js";
import type { PreparedTrackedOverlay } from "./region-tracker.js";
import { resolveLipPythonPath, resolveLipScriptPath, type LipSyncOverlayResult } from "./lip-sync.js";
import { digestOf } from "./util.js";

// 默认保留最近 4 个成功快照（覆盖 v1 -> v2 -> v3 -> v4 跨版复用与回退）；
// 受控磁盘模式单版上限 96 MiB（零堆大缓冲，跨版硬链接共享），内存回退模式单版上限 16 MiB。
export const DEFAULT_EFFECT_POOL_MAX_SNAPSHOTS = 4;
const DEFAULT_MEMORY_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_DISK_MAX_BYTES = 96 * 1024 * 1024;
const DEFAULT_EFFECT_POOL_TTL_MS = 30 * 60_000;

type Overlay = PreparedTrackedOverlay | LipSyncOverlayResult;

export interface SavedLayer {
  metadata: Buffer;
  size: number;
  contentId: string;
  mov?: Buffer;
  report?: Buffer;
  movFile?: string;
  movSha256?: string;
  reportFile?: string;
  reportSha256?: string;
}

export interface RenderEffectSnapshot {
  runId: string;
  scope: string | null;
  cacheDir?: string;
  layers: ReadonlyMap<string, SavedLayer>;
}

export interface RenderEffectsOptions {
  /** 受控磁盘缓存根目录（通常为 workRoot/.effects-cache）；省略时回退进程内存缓冲。 */
  cacheRoot?: string;
  maxBytes?: number;
}

export interface PrepareEffectOptions<T extends Overlay> {
  overlayFile?: string;
  reportFile?: string;
  /** 命中平移无关复用键时，把缓存元数据中的时间线帧号与段序号重定位到当前渲染。 */
  relocate?: (cached: T) => T;
}

type Scope = Pick<RunRow, "id" | "owner_id" | "conversation_id" | "work_id" | "remix_of_run_id">;

function stamp(file: string) {
  const st = statSync(file, { bigint: true, throwIfNoEntry: false });
  return st?.isFile()
    ? [file, String(st.dev), String(st.ino), String(st.mtimeNs), String(st.ctimeNs), String(st.size)]
    : null;
}

function binary(command: string) {
  if (command.includes(path.sep)) return stamp(command);
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const version = stamp(path.join(dir, command));
    if (version) return version;
  }
  return null;
}

function asrModelVersion() {
  const explicit = process.env.FRAME_ASR_MODEL_DIR?.trim();
  const model = explicit || path.join(process.env.FRAME_ASR_HOME?.trim() || "/opt/frame-asr", "model");
  const dirStat = statSync(model, { throwIfNoEntry: false });
  if (!dirStat?.isDirectory()) {
    // 未显式指定外部目录且默认目录不存在时，引擎会确定性走纯声学兜底。
    return explicit ? null : ["no_asr_model_dir", model];
  }
  const config = stamp(path.join(model, "config.json"));
  const weights = stamp(path.join(model, "model.bin"));
  const vocabTxt = stamp(path.join(model, "vocabulary.txt"));
  const vocabJson = stamp(path.join(model, "vocabulary.json"));
  // 兼容 Whisper v1/v2 (vocabulary.txt) 与 Whisper v3 (vocabulary.json)。
  if (!config || !weights || (!vocabTxt && !vocabJson)) return null;
  return [
    config,
    weights,
    stamp(path.join(model, "tokenizer.json")),
    vocabTxt,
    vocabJson,
    stamp(path.join(model, "preprocessor_config.json")),
  ];
}

function lipVersion() {
  // 非随仓脚本或外部替换 ONNX 模型的依赖不透明，照常执行，不在版本间复用。
  if (process.env.FRAME_LIP_SCRIPT?.trim() || process.env.FRAME_LIP_FACE_ONNX?.trim()) return null;
  const script = resolveLipScriptPath();
  const dir = path.dirname(script);
  const asr = asrModelVersion();
  const versions = [
    binary(resolveLipPythonPath()),
    stamp(script),
    stamp(path.join(dir, "frame-lip-vision.py")),
    stamp(path.join(dir, "frame-lip-phonetics.py")),
    stamp(path.join(dir, "frame-lip-models/face_detection_yunet_2023mar.onnx")),
  ];
  return asr && versions.every(Boolean) ? [versions, asr] : null;
}

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function readVerifiedFile(file: string, expectedSha256: string, signal?: AbortSignal): Promise<Buffer | null> {
  let buf: Buffer;
  try {
    buf = await readFile(file, { signal });
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
  return sha256(buf) === expectedSha256 ? buf : null;
}

async function linkOrCopy(src: string, dst: string): Promise<void> {
  try {
    await link(src, dst);
  } catch {
    await copyFile(src, dst);
  }
}

export async function disposeEffectSnapshot(snapshot: RenderEffectSnapshot | undefined): Promise<void> {
  if (!snapshot?.cacheDir) return;
  await rm(snapshot.cacheDir, { recursive: true, force: true }).catch(() => {});
}

/** 清理上次进程异常退出可能残留在受控缓存根目录下的孤儿快照目录（仅在端口冷启首次使用前调用）。 */
export async function cleanOrphanEffectCacheRoot(cacheRoot: string): Promise<void> {
  await rm(cacheRoot, { recursive: true, force: true }).catch(() => {});
}

/**
 * 跨版压缩叠层池：按 runId 保留最近至多 4 个成功快照（支持 v1..v4 跨版复用与回退），
 * 跨版硬链接共享零重复磁盘占用，并带 30 分钟 unref 过期与关闭清理。
 */
export class RenderEffectPool {
  private readonly entries = new Map<string, RenderEffectSnapshot>();
  private expireTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly maxSnapshots = DEFAULT_EFFECT_POOL_MAX_SNAPSHOTS,
    private readonly ttlMs = DEFAULT_EFFECT_POOL_TTL_MS,
  ) {}

  get snapshots(): ReadonlyMap<string, RenderEffectSnapshot> {
    return this.entries;
  }

  async commit(snapshot: RenderEffectSnapshot): Promise<void> {
    clearTimeout(this.expireTimer);
    this.expireTimer = undefined;
    if (snapshot.layers.size === 0) {
      await disposeEffectSnapshot(snapshot);
    } else {
      const existing = this.entries.get(snapshot.runId);
      if (existing && existing !== snapshot) {
        this.entries.delete(snapshot.runId);
        await disposeEffectSnapshot(existing);
      }
      this.entries.set(snapshot.runId, snapshot);
      while (this.entries.size > this.maxSnapshots) {
        const oldestKey = this.entries.keys().next().value;
        if (!oldestKey) break;
        const oldest = this.entries.get(oldestKey);
        this.entries.delete(oldestKey);
        await disposeEffectSnapshot(oldest);
      }
    }
    if (this.entries.size > 0 && this.ttlMs > 0) {
      this.expireTimer = setTimeout(() => {
        void this.clear();
      }, this.ttlMs).unref();
    }
  }

  async clear(): Promise<void> {
    clearTimeout(this.expireTimer);
    this.expireTimer = undefined;
    const all = [...this.entries.values()];
    this.entries.clear();
    await Promise.allSettled(all.map(snap => disposeEffectSnapshot(snap)));
  }
}

export class RenderEffects {
  private readonly layers = new Map<string, SavedLayer>();
  private bytes = 0;
  private readonly scope: string | null;
  private readonly parent: string | null;
  private readonly cacheDir: string | undefined;
  private readonly maxBytes: number;
  private cacheDirReady = false;
  readonly snapshot: RenderEffectSnapshot;

  constructor(
    run: Scope,
    private readonly input: Pick<ExecutionInput, "operation" | "resolvedInputs">,
    private readonly attemptDir: string,
    ffmpeg: string,
    options?: RenderEffectsOptions,
  ) {
    const target = "target" in input.operation ? input.operation.target : null;
    this.parent = ("restoreSource" in input.operation && input.operation.restoreSource?.runId) || run.remix_of_run_id;
    const engine = target && binary(ffmpeg);
    this.scope = target && engine
      ? digestOf([run.owner_id, run.conversation_id, run.work_id, target.groupId, target.itemId, engine])
      : null;
    this.cacheDir = options?.cacheRoot ? path.join(options.cacheRoot, run.id) : undefined;
    this.maxBytes = options?.maxBytes ?? (this.cacheDir ? DEFAULT_DISK_MAX_BYTES : DEFAULT_MEMORY_MAX_BYTES);
    this.snapshot = {
      runId: run.id,
      scope: this.scope,
      ...(this.cacheDir ? { cacheDir: this.cacheDir } : {}),
      layers: this.layers,
    };
  }

  // 调用方每次先完成当前输入探测、请求授权、说话人归属校验和切片规划。这里只比较精确依赖，不接受外部缓存键。
  key(kind: "lip" | "track", slots: number[], paths: string[], params: unknown): string | null {
    if (!this.scope) return null;
    const sources = slots.map(slot => {
      const ref = this.input.operation.inputs[slot];
      const blob = this.input.resolvedInputs.find(item => item.slot === slot);
      return blob && ref && (ref.kind === "artifact_revision" || ref.kind === "blob") ? [ref, blob] : null;
    });
    const files = paths.map(stamp);
    const engine = kind === "lip" ? lipVersion() : "track";
    if (!engine || sources.includes(null) || files.includes(null)) return null;
    return digestOf({ scope: this.scope, kind, sources, files, engine, params });
  }

  private lookupPrevious(
    previous: RenderEffectSnapshot | ReadonlyMap<string, RenderEffectSnapshot> | undefined,
    key: string,
  ): SavedLayer | undefined {
    const local = this.layers.get(key);
    if (local) return local;
    if (!previous || !this.scope) return undefined;
    if ("layers" in previous) {
      if (previous.scope !== this.scope) return undefined;
      if (this.parent && previous.runId !== this.parent) return undefined;
      return previous.layers.get(key);
    }
    // 1) 优先命中显式父运行快照
    if (this.parent) {
      const parentSnap = previous.get(this.parent);
      if (parentSnap && parentSnap.scope === this.scope) {
        const hit = parentSnap.layers.get(key);
        if (hit) return hit;
      }
    }
    // 2) 同 owner + conversation + work + reviewTarget + engine 的跨版/回滚快照逆序查找（最新优先）
    const snaps = [...previous.values()];
    for (let i = snaps.length - 1; i >= 0; i--) {
      const snap = snaps[i]!;
      if (snap.scope !== this.scope) continue;
      const hit = snap.layers.get(key);
      if (hit) return hit;
    }
    return undefined;
  }

  hasPrevious(
    previous: RenderEffectSnapshot | ReadonlyMap<string, RenderEffectSnapshot> | undefined,
    key: string | null,
  ): boolean {
    return Boolean(key && this.lookupPrevious(previous, key));
  }

  async prepare<T extends Overlay>(
    previous: RenderEffectSnapshot | ReadonlyMap<string, RenderEffectSnapshot> | undefined,
    key: string | null,
    prepare: () => Promise<T>,
    onHit: () => void,
    signal?: AbortSignal,
    options?: PrepareEffectOptions<T>,
  ): Promise<T> {
    signal?.throwIfAborted();
    if (!key) return prepare();
    const layer = this.lookupPrevious(previous, key);
    if (layer) {
      const movBytes = layer.mov
        ? layer.mov
        : (layer.movFile && layer.movSha256 ? await readVerifiedFile(layer.movFile, layer.movSha256, signal) : null);
      const needsReport = Boolean(layer.report || layer.reportFile);
      const reportBytes = layer.report
        ? layer.report
        : (layer.reportFile && layer.reportSha256 ? await readVerifiedFile(layer.reportFile, layer.reportSha256, signal) : null);
      if (movBytes && (!needsReport || reportBytes)) {
        onHit();
        const parsed = JSON.parse(layer.metadata.toString()) as T;
        const result = options?.relocate ? options.relocate(parsed) : parsed;
        result.overlayFile = options?.overlayFile ?? path.join(this.attemptDir, path.basename(result.overlayFile!));
        await writeFile(result.overlayFile, movBytes, { signal, flag: "wx" });
        if ("reportFile" in result && reportBytes) {
          result.reportFile = options?.reportFile ?? path.join(this.attemptDir, path.basename(result.reportFile));
          const report = JSON.parse(reportBytes.toString()) as Record<string, unknown>;
          report.overlay_file = result.overlayFile;
          if (result.audit) result.audit.overlay_file = result.overlayFile;
          await writeFile(result.reportFile, JSON.stringify(report), { signal, flag: "wx" });
        }
        if (!this.layers.has(key)) {
          await this.carryForward(key, layer, movBytes, reportBytes ?? undefined, signal);
        }
        return result;
      }
    }

    const result = await prepare();
    if (!result.overlayFile || signal?.aborted) return result;
    const metadata = Buffer.from(JSON.stringify(result));
    let size = metadata.length + (await stat(result.overlayFile)).size;
    const hasReport = "reportFile" in result && Boolean(result.reportFile);
    if (hasReport) size += (await stat((result as LipSyncOverlayResult).reportFile)).size;
    if (this.bytes + size <= this.maxBytes) {
      const mov = await readFile(result.overlayFile, { signal });
      const report = hasReport ? await readFile((result as LipSyncOverlayResult).reportFile, { signal }) : undefined;
      await this.store(key, metadata, size, mov, report, signal);
    }
    return result;
  }

  async discard(): Promise<void> {
    this.layers.clear();
    this.bytes = 0;
    await disposeEffectSnapshot(this.snapshot);
  }

  private async ensureCacheDir(): Promise<string> {
    if (!this.cacheDirReady) {
      await mkdir(this.cacheDir!, { recursive: true, mode: 0o700 });
      this.cacheDirReady = true;
    }
    return this.cacheDir!;
  }

  private async store(
    key: string,
    metadata: Buffer,
    size: number,
    mov: Buffer,
    report: Buffer | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.bytes + size > this.maxBytes) return;
    const movSha256 = sha256(mov);
    const reportSha256 = report ? sha256(report) : undefined;
    const contentId = `${movSha256}:${reportSha256 ?? ""}`;
    if (this.cacheDir) {
      const dir = await this.ensureCacheDir();
      const base = path.join(dir, key.slice(0, 32));
      const movFile = `${base}.mov`;
      await writeFile(movFile, mov, { signal });
      let reportFile: string | undefined;
      if (report) {
        reportFile = `${base}.json`;
        await writeFile(reportFile, report, { signal });
      }
      this.layers.set(key, {
        metadata,
        size,
        contentId,
        movFile,
        movSha256,
        ...(reportFile && reportSha256 ? { reportFile, reportSha256 } : {}),
      });
      this.bytes += size;
      return;
    }
    this.layers.set(key, { metadata, mov, size, contentId, ...(report ? { report } : {}) });
    this.bytes += size;
  }

  private async carryForward(
    key: string,
    source: SavedLayer,
    movBytes: Buffer,
    reportBytes: Buffer | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.bytes + source.size > this.maxBytes) return;
    if (this.cacheDir) {
      const dir = await this.ensureCacheDir();
      const base = path.join(dir, key.slice(0, 32));
      const movFile = `${base}.mov`;
      if (source.movFile) {
        await linkOrCopy(source.movFile, movFile);
      } else {
        await writeFile(movFile, movBytes, { signal });
      }
      const movSha256 = source.movSha256 ?? sha256(movBytes);
      let reportFile: string | undefined;
      let reportSha256: string | undefined;
      if (reportBytes) {
        reportFile = `${base}.json`;
        if (source.reportFile) {
          await linkOrCopy(source.reportFile, reportFile);
        } else {
          await writeFile(reportFile, reportBytes, { signal });
        }
        reportSha256 = source.reportSha256 ?? sha256(reportBytes);
      }
      this.layers.set(key, {
        metadata: source.metadata,
        size: source.size,
        contentId: source.contentId,
        movFile,
        movSha256,
        ...(reportFile && reportSha256 ? { reportFile, reportSha256 } : {}),
      });
      this.bytes += source.size;
      return;
    }
    // 内存模式直接复用父版同一 SavedLayer 引用，池级按唯一引用计费绝不双算。
    this.layers.set(key, source);
    this.bytes += source.size;
  }
}
