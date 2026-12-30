import { statSync } from "node:fs";
import type {
  ArtifactRevision,
  LibraryAsset,
  LibraryAssetMediaKind,
  LibraryAssetMetadataItem,
  LibraryAssetMetadataVersion,
  LibraryAssetPage,
  LibraryAssetRef,
  LibraryAssetSearchResult,
  LibraryAssetSourceCategory,
  LibraryAssetVersion,
  MediaContent,
  MediaProvenance,
  RevisionRef,
  ToolListLibraryAssets,
} from "../../shared/agent/generated/contracts.js";
import { getArtifactRow, getRevisionRow } from "./artifact-store.js";
import type { AgentDatabase } from "./db.js";
import { EDGE_TTS_VOICES } from "./edge-speech.js";
import { AgentError } from "./errors.js";
import { parseAttemptAdditionalOutputs } from "./flow-browser-media.js";
import { blobSources } from "./material-store.js";
import { decodeLibraryAssetCursor, encodeLibraryAssetCursor } from "./paging.js";
import type { BlobRow, ProductionBlobs } from "./production-blobs.js";
import { budgetWindowUtc } from "./studio-accounts.js";
import { digestOf } from "./util.js";

const REUSABLE_MEDIA_MIMES = new Set<MediaContent["mimeType"]>([
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "image/png",
  "image/jpeg",
  "image/webp",
  "audio/mpeg",
  "audio/wav",
  "audio/mp4",
]);

const MEDIA_EXT_BY_MIME: Readonly<Record<string, string>> = {
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/mp4": "m4a",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

const KNOWN_MEDIA_EXT_RE = /\.(mp4|mov|webm|wav|mp3|m4a|jpg|jpeg|png|webp)$/iu;

function rfc5987Encode(value: string): string {
  return encodeURIComponent(value).replace(/['()*]/gu, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** 严格脱敏下载文件名基名：去除密钥、控制字符、路径穿越与响应头非法字符，避免二次拼接重复扩展名。 */
export function sanitizeDownloadBaseName(raw: string): string {
  const withoutSecrets = stripSensitivePatterns(raw);
  const cleaned = withoutSecrets
    .normalize("NFC")
    .replace(/\.\.+/gu, " ")
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\\/:*?"<>|;]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^\.+|\.+$/gu, "")
    .replace(KNOWN_MEDIA_EXT_RE, "")
    .trim();
  return [...cleaned].slice(0, 48).join("").trim();
}

export function buildReadableMediaFileName(params: {
  title: string;
  versionTag?: string | null | undefined;
  mimeType: string;
  extension?: string | null | undefined;
}): string {
  const mime = params.mimeType.split(";", 1)[0]!.trim().toLowerCase();
  const ext = params.extension?.replace(/[^a-z0-9]/giu, "").toLowerCase() || MEDIA_EXT_BY_MIME[mime] || "bin";
  const base = sanitizeDownloadBaseName(params.title) || "frame";
  const tag = params.versionTag ? sanitizeDownloadBaseName(params.versionTag) : "";
  const stem = tag && !base.endsWith(`-${tag}`) && base !== tag ? `${base}-${tag}` : base;
  return `${stem}.${ext}`;
}

export function formatAttachmentContentDisposition(fileName: string, asciiFallbackName: string): string {
  const safeAscii = asciiFallbackName
    .replace(/[^A-Za-z0-9._-]/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^[.-]+|[.-]+$/gu, "")
    .slice(0, 64) || "frame.bin";
  const asciiHeaderName = /^[A-Za-z0-9._ -]+$/u.test(fileName) && !fileName.startsWith(".")
    ? fileName.slice(0, 80)
    : safeAscii;
  return `attachment; filename="${asciiHeaderName}"; filename*=UTF-8''${rfc5987Encode(fileName)}`;
}

/**
 * 为 `GET /blobs/:blobId/content?download=1` 解析当前账号下可读、安全且含候选/版本标识的下载头：
 * - 支持显式安全 `requestedFilename`（强制脱敏并锁定真实扩展名）；
 * - 否则按 ownerId 自动回查同批额外候选（`候选N`）、正式修订（`vN` / `候选1`）、尝试产出、旧操作或导入素材标题；
 * - 若为无业务元数据关联的裸 blob 或非受控媒体扩展名，保持 `"attachment"` 以兼容既有行为。
 */
export function resolveOwnerBlobDownloadDisposition(
  db: AgentDatabase,
  ownerId: string,
  blob: { id: string; digest: string; mime_type: string },
  options: { requestedFilename?: string | undefined; extension?: string | undefined } = {},
): string {
  const mime = blob.mime_type.split(";", 1)[0]!.trim().toLowerCase();
  const ext = options.extension ?? MEDIA_EXT_BY_MIME[mime];
  if (!ext) return "attachment";

  const shortId = blob.id.replace(/[^A-Za-z0-9_-]/gu, "").slice(-8) || "media";
  if (options.requestedFilename !== undefined) {
    const cleanRequested = sanitizeDownloadBaseName(options.requestedFilename);
    if (cleanRequested) {
      const fileName = `${cleanRequested}.${ext}`;
      return formatAttachmentContentDisposition(fileName, `frame-${shortId}.${ext}`);
    }
  }

  // 1) 同批多候选额外输出（outputCount > 1 -> additionalOutputs）：生成如「茶室特写-候选2.mp4」。
  const extraRows = db.prepare(`
    SELECT ao.detail, r.title AS run_title, a.title AS artifact_title
    FROM production_attempt_outputs ao
    JOIN production_attempts att ON att.id = ao.attempt_id
    JOIN production_operations o ON o.run_id = att.run_id AND o.id = att.operation_id
    JOIN production_runs r ON r.id = att.run_id
    LEFT JOIN artifact_revisions rev ON rev.id = o.output_revision_id
    LEFT JOIN artifacts a ON a.id = rev.artifact_id AND a.owner_id = r.owner_id
    WHERE r.owner_id = ?
      AND ao.detail IS NOT NULL
      AND instr(ao.detail, ?) > 0
    ORDER BY ao.created_at DESC
    LIMIT 8
  `).all(ownerId, blob.id) as Array<{ detail: string; run_title: string | null; artifact_title: string | null }>;
  for (const row of extraRows) {
    const matched = parseAttemptAdditionalOutputs(row.detail).find(
      item => item.blobId === blob.id && item.digest === blob.digest,
    );
    if (matched) {
      const title = row.artifact_title || row.run_title || "原片素材";
      const fileName = buildReadableMediaFileName({
        title,
        versionTag: `候选${matched.ordinal}`,
        mimeType: mime,
        extension: ext,
      });
      return formatAttachmentContentDisposition(fileName, `frame-cand${matched.ordinal}-${shortId}.${ext}`);
    }
  }

  // 2) 归属当前 owner 的媒体修订（优先原件而非 library_import / tool_auxiliary）：如「片头口播-v1.mp3」或同批多候选主输出「茶室特写-候选1.mp4」。
  const revRow = db.prepare(`
    SELECT
      r.id AS revision_id,
      r.revision_number,
      r.content_json,
      r.run_id,
      a.title AS artifact_title,
      run.title AS run_title,
      (SELECT ao.detail
         FROM production_operations o
         JOIN production_attempts att ON att.run_id = o.run_id AND att.operation_id = o.id
         JOIN production_attempt_outputs ao ON ao.attempt_id = att.id
        WHERE o.run_id = r.run_id AND (o.output_revision_id = r.id OR o.output_blob_id = ?)
          AND ao.blob_id = ? AND ao.detail IS NOT NULL
        ORDER BY att.ordinal DESC LIMIT 1) AS attempt_detail
    FROM artifact_revisions r
    JOIN artifacts a ON a.id = r.artifact_id
    LEFT JOIN production_runs run ON run.id = r.run_id AND run.owner_id = a.owner_id
    WHERE a.owner_id = ?
      AND json_extract(r.content_json, '$.format') = 'media'
      AND json_extract(r.content_json, '$.blobId') = ?
    ORDER BY
      CASE WHEN r.origin_kind = 'library_import' THEN 2 WHEN r.origin_kind = 'tool_auxiliary' THEN 1 ELSE 0 END ASC,
      r.created_at DESC,
      r.revision_number DESC
    LIMIT 1
  `).get(blob.id, blob.id, ownerId, blob.id) as {
    revision_id: string;
    revision_number: number;
    content_json: string;
    run_id: string | null;
    artifact_title: string | null;
    run_title: string | null;
    attempt_detail: string | null;
  } | undefined;
  if (revRow) {
    const content = safeParseJson<MediaContent>(revRow.content_json);
    const hasExtraCandidates = parseAttemptAdditionalOutputs(revRow.attempt_detail).length > 0;
    const title = revRow.artifact_title || content?.upload?.fileName || revRow.run_title || "未命名素材";
    const versionTag = hasExtraCandidates ? "候选1" : `v${revRow.revision_number}`;
    const asciiTag = hasExtraCandidates ? "cand1" : `v${revRow.revision_number}`;
    const fileName = buildReadableMediaFileName({ title, versionTag, mimeType: mime, extension: ext });
    return formatAttachmentContentDisposition(fileName, `frame-${asciiTag}-${shortId}.${ext}`);
  }

  // 3) 无独立 artifact 的尝试主输出。
  const primaryAttempt = db.prepare(`
    SELECT att.ordinal, ao.detail, r.title AS run_title
    FROM production_attempt_outputs ao
    JOIN production_attempts att ON att.id = ao.attempt_id
    JOIN production_runs r ON r.id = att.run_id
    WHERE r.owner_id = ? AND ao.blob_id = ?
    ORDER BY ao.created_at DESC
    LIMIT 1
  `).get(ownerId, blob.id) as { ordinal: number; detail: string | null; run_title: string | null } | undefined;
  if (primaryAttempt) {
    const hasExtraCandidates = parseAttemptAdditionalOutputs(primaryAttempt.detail).length > 0;
    const versionTag = hasExtraCandidates ? "候选1" : `尝试${primaryAttempt.ordinal}`;
    const asciiTag = hasExtraCandidates ? "cand1" : `try${primaryAttempt.ordinal}`;
    const fileName = buildReadableMediaFileName({
      title: primaryAttempt.run_title || "原片素材",
      versionTag,
      mimeType: mime,
      extension: ext,
    });
    return formatAttachmentContentDisposition(fileName, `frame-${asciiTag}-${shortId}.${ext}`);
  }

  // 4) 旧记录 operation_output。
  const opRow = db.prepare(`
    SELECT o.id AS op_id, r.title AS run_title
    FROM production_operations o
    JOIN production_runs r ON r.id = o.run_id
    WHERE r.owner_id = ? AND o.output_blob_id = ?
    ORDER BY r.created_at DESC
    LIMIT 1
  `).get(ownerId, blob.id) as { op_id: string; run_title: string | null } | undefined;
  if (opRow) {
    const fileName = buildReadableMediaFileName({
      title: opRow.run_title || "原片素材",
      versionTag: opRow.op_id,
      mimeType: mime,
      extension: ext,
    });
    return formatAttachmentContentDisposition(fileName, `frame-${shortId}.${ext}`);
  }

  // 5) 免费素材导入候选项。
  const stockRow = db.prepare(`
    SELECT json_extract(metadata_json, '$.title') AS title
    FROM material_candidates
    WHERE owner_id = ? AND imported_blob_id = ?
    ORDER BY created_at DESC LIMIT 1
  `).get(ownerId, blob.id) as { title: string | null } | undefined;
  if (stockRow?.title) {
    const fileName = buildReadableMediaFileName({
      title: stockRow.title,
      mimeType: mime,
      extension: ext,
    });
    return formatAttachmentContentDisposition(fileName, `frame-${shortId}.${ext}`);
  }

  return "attachment";
}

const EXTERNAL_OP_KINDS = new Set(["video", "image", "speech", "music"]);

const PROVIDER_DISPLAY_LABELS: Record<string, string> = {
  "flow-browser": "Google Flow",
  colab: "Colab 视频",
  "colab-ltx": "Colab 视频",
  ark: "火山方舟",
  openai: "OpenAI",
  minimax: "MiniMax",
  wan: "通义万相",
  "edge-tts": "Edge 免费配音",
  faux: "模拟生成",
};

const STOCK_PROVIDER_LABELS: Record<string, string> = {
  pexels: "Pexels",
  pixabay: "Pixabay",
  unsplash: "Unsplash",
  coverr: "Coverr",
  wikimedia: "Wikimedia",
  nasa: "NASA",
  met: "Met Museum",
  cleveland: "Cleveland Museum",
  archive: "Internet Archive",
  freetouse: "FreeToUse",
  incompetech: "Incompetech",
};

const MEDIA_KIND_ALIASES: Record<LibraryAssetMediaKind, string> = {
  video: "video 视频 原片 镜头 片段 成片",
  audio: "audio 音频 音乐 配乐 配音 旁白 声音",
  image: "image 图片 静帧 人物 场景 分镜 封面",
};

const SOURCE_CATEGORY_ALIASES: Record<LibraryAssetSourceCategory, string> = {
  flow: "flow google flow flow-browser flow video flow music 原片 积分",
  colab: "colab ltx colab-ltx ltx-2.5 视频 原片",
  generated: "generated 生成 ai 配音 音乐 渲染 原片",
  upload: "upload 上传 本地上传 用户上传",
  stock: "stock 免费素材 pexels pixabay unsplash coverr freetouse incompetech",
};

const PI_REUSE_NOTE =
  "以上仅为只读有限元数据（不含敏感原文，不授予外发画面/音频或付费生成权限）。检索不会自动将跨会话素材加入当前对话；仅当用户本轮明确要求复用且唯一命中时才可在本地按 library_import 引用，否则请先向用户确认具体条目标题与版本，或引导用户通过输入框旁的「作品库 → 素材」选入。";

// 凭据/密钥特征脱敏：既防止敏感凭据进入公开元数据，也防止通过关键词检索侧信道探测密钥片段。
const SENSITIVE_SECRET_PATTERN = /(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{12,}|xox[a-z]-[A-Za-z0-9-]{10,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,}|(?:api[_-]?key|access[_-]?token|secret[_-]?key|password|authorization)\s*[:=]\s*[^\s,;'"`]{6,}|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/gi;

function stripSensitivePatterns(text: string): string {
  return text.replace(SENSITIVE_SECRET_PATTERN, " ");
}

function sanitizePublicTitle(text: string, fallback: string, maxLen = 200): string {
  const cleaned = stripSensitivePatterns(text).replace(/\s+/gu, " ").trim();
  return (cleaned || fallback).slice(0, maxLen);
}

function compactSearchText(text: string): string {
  return text
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[\s,，、；;·•・|/+()（）【】[\]「」『』《》"'`\-—_:.。!！?？]+/gu, "");
}

/** 仅用于受控同源标题重对：归一化空白与分隔符（使“视频片段1”与“视频片段 1”全等），绝不做前缀截断匹配。 */
export function normalizeLibraryTitleKey(title: string): string {
  return compactSearchText(title);
}

/** 统一 UTF-16 码位降序比较：排序与游标过滤共用同一偏序，避免大小写/下划线 ID 在同时间戳下漏项或重复。 */
function compareCodepointDesc(left: string, right: string): number {
  if (left === right) return 0;
  return left > right ? -1 : 1;
}

function compareAssetKeyDesc(
  left: { createdAt: string; id: string },
  right: { createdAt: string; id: string },
): number {
  return compareCodepointDesc(left.createdAt, right.createdAt)
    || compareCodepointDesc(left.id, right.id);
}

function localDateKey(iso: string, timeZone = process.env.FRAME_BUDGET_TZ ?? "Asia/Shanghai"): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso.slice(0, 10);
  try {
    const parts = new Intl.DateTimeFormat("en", {
      timeZone,
      calendar: "iso8601",
      numberingSystem: "latn",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(ms);
    const map = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${map.year}-${map.month}-${map.day}`;
  } catch {
    return iso.slice(0, 10);
  }
}

function isTimestampInWindow(iso: string, window: { from: string; to: string }): boolean {
  const valueMs = Date.parse(iso);
  const fromMs = Date.parse(window.from);
  const toMs = Date.parse(window.to);
  if (!Number.isNaN(valueMs) && !Number.isNaN(fromMs) && !Number.isNaN(toMs)) {
    return valueMs >= fromMs && valueMs <= toMs;
  }
  return iso >= window.from && iso <= window.to;
}

export interface LibraryAssetQueryOptions {
  q?: string | undefined;
  kind?: LibraryAssetMediaKind | undefined;
  source?: LibraryAssetSourceCategory | undefined;
  includeLocalDrafts?: boolean | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
  dateWindow?: { from: string; to: string } | null | undefined;
}

interface ParsedOpMeta {
  kind: string | null;
  assembly: string | null;
  projectRevision: RevisionRef | null;
  providerId: string | null;
  modelId: string | null;
  durationSeconds: number | null;
  resolution: string | null;
  promptSearchText: string;
}

const EDGE_VOICE_LABEL_BY_ID = new Map(EDGE_TTS_VOICES.map(item => [item.id, item.label]));

interface InternalVersion extends LibraryAssetVersion {
  groupId: string;
  title: string;
  mediaKind: LibraryAssetMediaKind;
  sourceCategory: LibraryAssetSourceCategory;
  sourceLabel: string;
  sourceDetail: string;
  isLocalTransitionDraft: boolean;
  conversationId: string;
  conversationTitle: string | null;
  workId: string | null;
  workTitle: string | null;
  runTitle: string | null;
  provenance: MediaProvenance[];
  searchableExtras: string;
  dubVoice: string | null;
  /** 同批多输出候选序号（用于同时间戳版本确定性排序：主版本在前，候选 #2/#3 依次在后）。 */
  candidateOrdinal?: number;
}

function isReusableMediaMime(mime: string): mime is MediaContent["mimeType"] {
  return REUSABLE_MEDIA_MIMES.has(mime as MediaContent["mimeType"]);
}

function mediaKindForMime(mime: string): LibraryAssetMediaKind | null {
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("image/")) return "image";
  return null;
}

function isBlobAvailableOnDisk(blobs: ProductionBlobs | undefined, digest: string, sizeBytes: number): boolean {
  if (!blobs) return true;
  try {
    return statSync(blobs.filePath(digest)).size === sizeBytes;
  } catch {
    return false;
  }
}

function liveSubBlobId(
  db: AgentDatabase,
  blobs: ProductionBlobs | undefined,
  ownerId: string,
  blobId: string | null | undefined,
): string | null {
  if (!blobId) return null;
  const row = db.prepare("SELECT digest, size_bytes, purged_at FROM production_blobs WHERE id=? AND owner_id=?")
    .get(blobId, ownerId) as { digest: string; size_bytes: number; purged_at: string | null } | undefined;
  if (!row || row.purged_at !== null) return null;
  return isBlobAvailableOnDisk(blobs, row.digest, row.size_bytes) ? blobId : null;
}

function safeParseJson<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

interface RawOpSpec {
  kind?: string;
  model?: { providerId?: string; modelId?: string } | null;
  parameters?: {
    durationSeconds?: number;
    resolution?: string;
    prompt?: string;
    assembly?: string;
    projectRevision?: { artifactId?: string; revisionId?: string };
  };
  inputs?: Array<{ kind?: string; text?: string }>;
}

function parseRevisionRef(raw: unknown): RevisionRef | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as { artifactId?: unknown; revisionId?: unknown };
  if (typeof rec.artifactId === "string" && rec.artifactId.trim() && typeof rec.revisionId === "string" && rec.revisionId.trim()) {
    return { artifactId: rec.artifactId.trim(), revisionId: rec.revisionId.trim() };
  }
  return null;
}

function extractOpPromptSearchText(opObj: RawOpSpec | null, snapshotSpecRaw: string | null | undefined): string {
  const parts: string[] = [];
  if (Array.isArray(opObj?.inputs)) {
    for (const inp of opObj.inputs) {
      if (inp?.kind === "text" && typeof inp.text === "string" && inp.text.trim()) {
        parts.push(inp.text.trim().slice(0, 1500));
      }
    }
  }
  if (typeof opObj?.parameters?.prompt === "string" && opObj.parameters.prompt.trim()) {
    parts.push(opObj.parameters.prompt.trim().slice(0, 1500));
  }
  if (snapshotSpecRaw) {
    const snap = safeParseJson<{ title?: string; scope?: string }>(snapshotSpecRaw);
    if (typeof snap?.title === "string" && snap.title.trim()) parts.push(snap.title.trim().slice(0, 240));
    if (typeof snap?.scope === "string" && snap.scope.trim()) parts.push(snap.scope.trim().slice(0, 400));
  }
  return stripSensitivePatterns(parts.join(" "));
}

function parseOpMeta(opSpecRaw: string | null | undefined, snapshotSpecRaw: string | null | undefined, operationId: string | null | undefined): ParsedOpMeta {
  const fromOp = safeParseJson<RawOpSpec>(opSpecRaw);
  let opObj: RawOpSpec | null = fromOp;
  if ((!opObj?.kind || !opObj?.model || !opObj?.inputs?.length || !opObj?.parameters?.assembly) && snapshotSpecRaw && operationId) {
    const snap = safeParseJson<{ operations?: Array<Record<string, unknown>> }>(snapshotSpecRaw);
    const matched = snap?.operations?.find(entry => entry.operationId === operationId);
    if (matched) {
      const matchedKind = typeof matched.kind === "string" ? matched.kind : undefined;
      const matchedModel = matched.model && typeof matched.model === "object"
        ? matched.model as { providerId?: string; modelId?: string }
        : null;
      const matchedParams = matched.parameters && typeof matched.parameters === "object"
        ? matched.parameters as RawOpSpec["parameters"]
        : undefined;
      const matchedInputs = Array.isArray(matched.inputs)
        ? matched.inputs as Array<{ kind?: string; text?: string }>
        : undefined;
      const mergedParams = matchedParams || opObj?.parameters
        ? { ...(matchedParams ?? {}), ...(opObj?.parameters ?? {}) }
        : undefined;
      opObj = {
        ...(opObj ?? {}),
        ...(opObj?.kind !== undefined ? { kind: opObj.kind } : matchedKind !== undefined ? { kind: matchedKind } : {}),
        ...(opObj?.model !== undefined ? { model: opObj.model } : matchedModel !== null ? { model: matchedModel } : {}),
        ...(mergedParams !== undefined ? { parameters: mergedParams } : {}),
        ...(opObj?.inputs?.length ? { inputs: opObj.inputs } : matchedInputs?.length ? { inputs: matchedInputs } : {}),
      };
    }
  }
  const kind = typeof opObj?.kind === "string" ? opObj.kind : null;
  const assembly = typeof opObj?.parameters?.assembly === "string" ? opObj.parameters.assembly : null;
  const projectRevision = parseRevisionRef(opObj?.parameters?.projectRevision);
  const providerId = opObj?.model && typeof opObj.model.providerId === "string" ? opObj.model.providerId : null;
  const modelId = opObj?.model && typeof opObj.model.modelId === "string" ? opObj.model.modelId : null;
  const durationSeconds = typeof opObj?.parameters?.durationSeconds === "number" ? opObj.parameters.durationSeconds : null;
  const resolution = typeof opObj?.parameters?.resolution === "string" ? opObj.parameters.resolution : null;
  const promptSearchText = extractOpPromptSearchText(opObj, snapshotSpecRaw);
  return { kind, assembly, projectRevision, providerId, modelId, durationSeconds, resolution, promptSearchText };
}

function parseFlowDownloadResolution(usageRaw: string | null | undefined): string | null {
  const usage = safeParseJson<{ resolution?: string; flow?: { downloadOption?: string } }>(usageRaw);
  if (!usage) return null;
  if (typeof usage.resolution === "string" && usage.resolution.trim()) return usage.resolution.trim();
  const opt = usage.flow?.downloadOption;
  if (opt === "1080p_zero_credits" || opt === "1080p_free" || opt === "1080p_included" || opt === "1080p_credits") return "1080p";
  if (opt === "720p_original" || opt === "720p_native") return "720p";
  return null;
}

function formatDurationShort(durationMs: number | null): string | null {
  if (durationMs === null || !Number.isFinite(durationMs) || durationMs <= 0) return null;
  const sec = Math.round(durationMs / 100) / 10;
  return `${sec}秒`;
}

function classifySource(params: {
  originKind?: string | null;
  opMeta: ParsedOpMeta | null;
  content?: MediaContent | null;
  provenance: readonly MediaProvenance[];
  usageResolution?: string | null;
  durationMs: number | null;
  finalized: boolean;
  adopted: boolean;
  unreferencedAttempt: boolean;
  candidateOrdinal?: number;
}): {
  sourceCategory: LibraryAssetSourceCategory;
  sourceLabel: string;
  sourceNote: string;
  sourceDetail: string;
  isLocalTransitionDraft: boolean;
} {
  const { opMeta, content, provenance, usageResolution, durationMs, finalized, adopted, unreferencedAttempt, candidateOrdinal } = params;
  const providerId = opMeta?.providerId ?? null;
  const modelId = opMeta?.modelId ?? null;
  const dur = formatDurationShort(durationMs) ?? (opMeta?.durationSeconds ? `${opMeta.durationSeconds}秒` : null);
  const res = usageResolution ?? opMeta?.resolution ?? null;
  const statusTag = candidateOrdinal !== undefined
    ? `同批候选 #${candidateOrdinal}（备选未采用）`
    : unreferencedAttempt
      ? "尝试产出（未单独发布草稿）"
      : finalized
        ? "已定稿"
        : adopted
          ? "已认可"
          : null;

  if (providerId === "flow-browser") {
    const isMusic = opMeta?.kind === "music" || content?.mimeType.startsWith("audio/");
    const label = isMusic ? "Google Flow 音乐" : "Google Flow";
    const parts = [label, modelId, dur, res, statusTag ?? "未定稿原片"].filter(Boolean);
    return {
      sourceCategory: "flow",
      sourceLabel: label,
      sourceNote: parts.join(" · ").slice(0, 240),
      sourceDetail: parts.join(" · ").slice(0, 320),
      isLocalTransitionDraft: false,
    };
  }
  if (providerId === "colab" || providerId === "colab-ltx" || (modelId && /ltx/i.test(modelId) && /colab/i.test(providerId ?? ""))) {
    const parts = ["Colab 视频", modelId, dur, res, statusTag ?? "未定稿原片"].filter(Boolean);
    return {
      sourceCategory: "colab",
      sourceLabel: "Colab 视频",
      sourceNote: parts.join(" · ").slice(0, 240),
      sourceDetail: parts.join(" · ").slice(0, 320),
      isLocalTransitionDraft: false,
    };
  }
  // 截帧参考图（capture_video_frame -> origin_kind='tool_auxiliary' + 本地视频截帧署名）：归属 L1 核心参考资产，不混同本地剪辑草稿。
  const capturedFrameProv = params.originKind === "tool_auxiliary"
    ? provenance.find(item => item.assetId.startsWith("frame-") || (item.licenseName?.startsWith("本地视频截帧") ?? false))
    : undefined;
  if (capturedFrameProv && !content?.upload) {
    const parts = ["截帧参考图", capturedFrameProv.licenseName, statusTag].filter(Boolean);
    return {
      sourceCategory: "generated",
      sourceLabel: "截帧参考图",
      sourceNote: parts.join(" · ").slice(0, 240),
      sourceDetail: parts.join(" · ").slice(0, 320),
      isLocalTransitionDraft: false,
    };
  }
  const uploadProv = provenance.find(item => item.provider === "user_upload");
  if (params.originKind === "user_upload" || content?.upload || uploadProv) {
    const fileName = content?.upload?.fileName ?? uploadProv?.title ?? null;
    const parts = ["本地上传", fileName, dur].filter(Boolean);
    return {
      sourceCategory: "upload",
      sourceLabel: "本地上传",
      sourceNote: parts.join(" · ").slice(0, 240),
      sourceDetail: parts.join(" · ").slice(0, 320),
      isLocalTransitionDraft: false,
    };
  }
  const stockProv = provenance.find(item => item.provider !== "user_upload");
  if (stockProv && !providerId) {
    const stockName = STOCK_PROVIDER_LABELS[stockProv.provider] ?? stockProv.provider;
    const parts = ["免费素材", stockName, stockProv.creatorName, dur].filter(Boolean);
    return {
      sourceCategory: "stock",
      sourceLabel: `免费素材 · ${stockName}`,
      sourceNote: parts.join(" · ").slice(0, 240),
      sourceDetail: parts.join(" · ").slice(0, 320),
      isLocalTransitionDraft: false,
    };
  }
  if (content?.dub) {
    const parts = ["配音", content.dub.voice, dur, statusTag].filter(Boolean);
    return {
      sourceCategory: "generated",
      sourceLabel: "AI 配音",
      sourceNote: parts.join(" · ").slice(0, 240),
      sourceDetail: parts.join(" · ").slice(0, 320),
      isLocalTransitionDraft: false,
    };
  }
  if (opMeta?.kind === "render" && opMeta.assembly === "code_project") {
    const parts = ["代码动画", dur, statusTag ?? "未定稿产物"].filter(Boolean);
    return {
      sourceCategory: "generated",
      sourceLabel: "代码动画",
      sourceNote: parts.join(" · ").slice(0, 240),
      sourceDetail: parts.join(" · ").slice(0, 320),
      isLocalTransitionDraft: false,
    };
  }
  if (opMeta?.kind === "render") {
    const parts = ["本地剪辑草稿", dur, statusTag].filter(Boolean);
    return {
      sourceCategory: "generated",
      sourceLabel: "本地剪辑草稿",
      sourceNote: parts.join(" · ").slice(0, 240),
      sourceDetail: parts.join(" · ").slice(0, 320),
      isLocalTransitionDraft: true,
    };
  }
  const providerName = providerId ? (PROVIDER_DISPLAY_LABELS[providerId] ?? providerId) : "AI 生成";
  const parts = [providerName, modelId, dur, res, statusTag].filter(Boolean);
  return {
    sourceCategory: "generated",
    sourceLabel: providerName,
    sourceNote: (parts.length ? parts.join(" · ") : "已保存媒体").slice(0, 240),
    sourceDetail: (parts.length ? parts.join(" · ") : "已保存媒体").slice(0, 320),
    isLocalTransitionDraft: false,
  };
}

function collectConfirmationRevisionSets(db: AgentDatabase, ownerId: string): { finalized: Set<string>; adopted: Set<string> } {
  const finalized = new Set<string>();
  const adopted = new Set<string>();
  const rows = db.prepare(`
    SELECT action, json_extract(subject_json, '$.revisionId') AS rev_id
    FROM work_review_confirmations
    WHERE owner_id = ? AND json_extract(subject_json, '$.revisionId') IS NOT NULL
    UNION ALL
    SELECT action, json_extract(subject_json, '$.revisionId') AS rev_id
    FROM work_stage_confirmations
    WHERE owner_id = ? AND json_extract(subject_json, '$.revisionId') IS NOT NULL
  `).all(ownerId, ownerId) as { action: string; rev_id: string | null }[];
  for (const row of rows) {
    if (!row.rev_id) continue;
    adopted.add(row.rev_id);
    if (row.action === "finalize_video") finalized.add(row.rev_id);
  }
  return { finalized, adopted };
}

function collectSubtitleSearchByRevision(db: AgentDatabase, ownerId: string): {
  bySourceRev: Map<string, string>;
  bySubtitleRev: Map<string, string>;
  latestSubtitleRefBySourceRev: Map<string, RevisionRef>;
} {
  const bySourceRev = new Map<string, string>();
  const bySubtitleRev = new Map<string, string>();
  const latestSubtitleRefBySourceRev = new Map<string, RevisionRef>();
  const rows = db.prepare(`
    SELECT a.id AS subtitle_art_id, r.id AS subtitle_rev_id, json_extract(r.content_json, '$.source.revisionId') AS source_rev_id, r.content_json
    FROM artifact_revisions r
    JOIN artifacts a ON a.id = r.artifact_id
    WHERE a.owner_id = ?
      AND json_extract(r.content_json, '$.format') = 'subtitles'
    ORDER BY r.created_at DESC, r.revision_number DESC
    LIMIT 256
  `).all(ownerId) as Array<{ subtitle_art_id: string; subtitle_rev_id: string; source_rev_id: string | null; content_json: string }>;
  for (const row of rows) {
    if (row.source_rev_id && !latestSubtitleRefBySourceRev.has(row.source_rev_id)) {
      latestSubtitleRefBySourceRev.set(row.source_rev_id, {
        artifactId: row.subtitle_art_id,
        revisionId: row.subtitle_rev_id,
      });
    }
    const parsed = safeParseJson<{ cues?: Array<{ text?: string }> }>(row.content_json);
    const cueText = (parsed?.cues ?? [])
      .map(cue => (typeof cue.text === "string" ? cue.text.trim() : ""))
      .filter(Boolean)
      .join(" ")
      .slice(0, 1500);
    if (!cueText) continue;
    const clean = stripSensitivePatterns(cueText);
    if (!bySubtitleRev.has(row.subtitle_rev_id)) bySubtitleRev.set(row.subtitle_rev_id, clean);
    if (row.source_rev_id && !bySourceRev.has(row.source_rev_id)) bySourceRev.set(row.source_rev_id, clean);
  }
  return { bySourceRev, bySubtitleRev, latestSubtitleRefBySourceRev };
}

function resolveVerifiedOwnerProjectRevision(
  db: AgentDatabase,
  ownerId: string,
  ref: RevisionRef | null | undefined,
): RevisionRef | null {
  if (!ref) return null;
  const row = db.prepare(`
    SELECT 1
    FROM artifact_revisions r
    JOIN artifacts a ON a.id = r.artifact_id
    WHERE a.owner_id = ? AND a.id = ? AND r.id = ?
      AND json_extract(r.content_json, '$.format') = 'project'
    LIMIT 1
  `).get(ownerId, ref.artifactId, ref.revisionId);
  return row ? ref : null;
}

type CollectedOwnerAsset = LibraryAsset & {
  _search: string;
  _searchCompact: string;
  _subjectSearch: string;
  _subjectCompact: string;
  _sourceScopeSearch: string;
  _sourceScopeCompact: string;
  _titleKey: string;
  _workId: string | null;
  _workTitle: string | null;
  _localDate: string;
  _versionLocalDates: string[];
  _dubVoiceByRevisionId: Record<string, string>;
};

function collectOwnerAssets(db: AgentDatabase, blobs: ProductionBlobs | undefined, ownerId: string): CollectedOwnerAsset[] {
  const { finalized, adopted } = collectConfirmationRevisionSets(db, ownerId);
  const subtitleSearch = collectSubtitleSearchByRevision(db, ownerId);
  const groups = new Map<string, InternalVersion[]>();
  const coveredRunBlobs = new Set<string>();
  const coveredRunOpBlobs = new Set<string>();
  const revisionIdToArtifactId = new Map<string, string>();
  const revisionIdToTitle = new Map<string, string>();
  const nonAuxConversationBlobs = new Set<string>();

  const pushVersion = (item: InternalVersion) => {
    const list = groups.get(item.groupId);
    if (list) list.push(item);
    else groups.set(item.groupId, [item]);
  };

  // 1) 所有归属当前 owner 的媒体 artifact_revisions（排除 library_import 避免复用循环倍增，支持旧记录与上传/生成/免费素材）。
  const revRows = db.prepare(`
    SELECT
      r.id AS revision_id,
      r.artifact_id,
      r.revision_number,
      r.content_json,
      r.creation_binding_json,
      r.run_id,
      r.origin_kind,
      r.created_at AS rev_created_at,
      a.title AS artifact_title,
      a.work_id AS artifact_work_id,
      a.conversation_id,
      c.title AS conversation_title,
      b.id AS blob_id,
      b.digest,
      b.mime_type,
      b.size_bytes,
      b.duration_ms,
      b.created_at AS blob_created_at,
      run.title AS run_title,
      run.work_id AS run_work_id,
      w.title AS work_title,
      snap.spec_json AS snapshot_spec_json
    FROM artifact_revisions r
    JOIN artifacts a ON a.id = r.artifact_id
    LEFT JOIN conversations c ON c.id = a.conversation_id
    JOIN production_blobs b
      ON b.id = json_extract(r.content_json, '$.blobId')
     AND b.owner_id = a.owner_id
     AND b.purged_at IS NULL
    LEFT JOIN production_runs run ON run.id = r.run_id AND run.owner_id = a.owner_id
    LEFT JOIN works w ON w.id = COALESCE(a.work_id, run.work_id) AND w.owner_id = a.owner_id
    LEFT JOIN production_snapshots snap ON snap.id = run.snapshot_id
    WHERE a.owner_id = ?
      AND r.origin_kind <> 'library_import'
      AND json_extract(r.content_json, '$.format') = 'media'
      AND (b.mime_type LIKE 'video/%' OR b.mime_type LIKE 'image/%' OR b.mime_type LIKE 'audio/%')
    ORDER BY r.created_at DESC, r.revision_number DESC, r.id DESC
  `).all(ownerId) as Array<{
    revision_id: string;
    artifact_id: string;
    revision_number: number;
    content_json: string;
    creation_binding_json: string | null;
    run_id: string | null;
    origin_kind: string;
    rev_created_at: string;
    artifact_title: string;
    artifact_work_id: string | null;
    conversation_id: string;
    conversation_title: string | null;
    blob_id: string;
    digest: string;
    mime_type: string;
    size_bytes: number;
    duration_ms: number | null;
    blob_created_at: string;
    run_title: string | null;
    run_work_id: string | null;
    work_title: string | null;
    snapshot_spec_json: string | null;
  }>;

  // 先标记非 tool_auxiliary 的 (conversationId, blobId)，避免 dub_free 的 tool_auxiliary 与正式交付版本重复出现。
  for (const row of revRows) {
    if (row.origin_kind !== "tool_auxiliary") {
      nonAuxConversationBlobs.add(`${row.conversation_id}:${row.blob_id}`);
    }
  }

  // 预取本 owner 的运行操作与用量（用于精确标记 Flow / Colab / 模型与 1080p 分辨率，兼顾旧记录无 output_revision_id）。
  const opByRevision = new Map<string, { opId: string; specJson: string; usageJson: string | null }>();
  const opByRunBlob = new Map<string, { opId: string; specJson: string; usageJson: string | null }>();
  const opRows = db.prepare(`
    SELECT o.run_id, o.id AS op_id, o.spec_json, o.output_blob_id, o.output_revision_id,
      (SELECT a.usage_json FROM production_attempts a
        WHERE a.run_id = o.run_id AND a.operation_id = o.id AND a.usage_json IS NOT NULL
        ORDER BY a.ordinal DESC LIMIT 1) AS usage_json
    FROM production_operations o
    JOIN production_runs r ON r.id = o.run_id
    WHERE r.owner_id = ?
  `).all(ownerId) as Array<{
    run_id: string;
    op_id: string;
    spec_json: string;
    output_blob_id: string | null;
    output_revision_id: string | null;
    usage_json: string | null;
  }>;
  for (const op of opRows) {
    const info = { opId: op.op_id, specJson: op.spec_json, usageJson: op.usage_json };
    if (op.output_revision_id) opByRevision.set(op.output_revision_id, info);
    if (op.output_blob_id) opByRunBlob.set(`${op.run_id}:${op.output_blob_id}`, info);
  }

  for (const row of revRows) {
    if (row.origin_kind === "tool_auxiliary" && nonAuxConversationBlobs.has(`${row.conversation_id}:${row.blob_id}`)) {
      continue;
    }
    if (!isReusableMediaMime(row.mime_type)) continue;
    const mediaKind = mediaKindForMime(row.mime_type);
    if (!mediaKind) continue;
    if (!isBlobAvailableOnDisk(blobs, row.digest, row.size_bytes)) continue;

    const content = safeParseJson<MediaContent>(row.content_json);
    if (!content || content.format !== "media") continue;
    const provenance = content.sources?.length ? content.sources : blobSources(db, row.blob_id);
    const opRow = opByRevision.get(row.revision_id)
      ?? (row.run_id ? opByRunBlob.get(`${row.run_id}:${row.blob_id}`) : undefined);
    const opMeta = opRow
      ? parseOpMeta(opRow.specJson, row.snapshot_spec_json, opRow.opId)
      : row.run_id && row.snapshot_spec_json
        ? inferSingleSnapshotOpMeta(row.snapshot_spec_json, mediaKind)
        : null;
    const usageResolution = parseFlowDownloadResolution(opRow?.usageJson);
    const durationMs = content.durationMs ?? row.duration_ms ?? null;
    const isFinalized = finalized.has(row.revision_id);
    const isAdopted = adopted.has(row.revision_id);
    const source = classifySource({
      originKind: row.origin_kind,
      opMeta,
      content,
      provenance,
      usageResolution,
      durationMs,
      finalized: isFinalized,
      adopted: isAdopted,
      unreferencedAttempt: false,
    });

    revisionIdToArtifactId.set(row.revision_id, row.artifact_id);
    if (row.run_id) {
      coveredRunBlobs.add(`${row.run_id}:${row.blob_id}`);
      if (opRow) coveredRunOpBlobs.add(`${row.run_id}:${opRow.opId}:${row.blob_id}`);
    }

    const title = sanitizePublicTitle(row.artifact_title || content.upload?.fileName || row.run_title || "未命名素材", "未命名素材");
    revisionIdToTitle.set(row.revision_id, title);
    const binding = safeParseJson<{ projectRevision?: unknown }>(row.creation_binding_json);
    const projectRevision = resolveVerifiedOwnerProjectRevision(
      db,
      ownerId,
      opMeta?.projectRevision ?? parseRevisionRef(binding?.projectRevision),
    );
    const subtitleRevision: RevisionRef | null = content.subtitles?.track && row.run_id
      ? { artifactId: row.artifact_id, revisionId: row.revision_id }
      : (subtitleSearch.latestSubtitleRefBySourceRev.get(row.revision_id) ?? null);
    const linkedSubtitleSearch = subtitleSearch.bySourceRev.get(row.revision_id) ?? "";
    const embeddedSubtitleSearch = content.subtitles
      ? [content.subtitles.track, ...(content.subtitles.otherTracks ?? [])]
          .map(ref => subtitleSearch.bySubtitleRev.get(ref.revisionId) ?? "")
          .filter(Boolean)
          .join(" ")
      : "";
    const provenanceSearch = provenance
      .flatMap(item => [item.title ?? "", item.creatorName ?? "", item.provider ?? ""])
      .filter(Boolean)
      .join(" ");
    pushVersion({
      groupId: `art:${row.artifact_id}`,
      title,
      mediaKind,
      sourceCategory: source.sourceCategory,
      sourceLabel: source.sourceLabel,
      sourceDetail: source.sourceDetail,
      isLocalTransitionDraft: source.isLocalTransitionDraft,
      conversationId: row.conversation_id,
      conversationTitle: row.conversation_title?.trim() ? sanitizePublicTitle(row.conversation_title, "", 200) || null : null,
      workId: row.artifact_work_id ?? row.run_work_id ?? null,
      workTitle: row.work_title?.trim() ? sanitizePublicTitle(row.work_title, "", 200) || null : null,
      runTitle: row.run_title?.trim() ? sanitizePublicTitle(row.run_title, "", 200) || null : null,
      provenance,
      // 仅用于服务端检索（标题、作品名、提示词、已留存配音/字幕文本与署名），绝不把原始提示词或敏感原文返回给模型。
      searchableExtras: stripSensitivePatterns([
        content.upload?.fileName ?? "",
        content.dub?.text ?? "",
        linkedSubtitleSearch,
        embeddedSubtitleSearch,
        opMeta?.promptSearchText ?? "",
        row.work_title ?? "",
        row.run_title ?? "",
        provenanceSearch,
        opMeta?.providerId ?? "",
        opMeta?.modelId ?? "",
      ].filter(Boolean).join(" ")),
      dubVoice: typeof content.dub?.voice === "string" && content.dub.voice.trim() ? content.dub.voice.trim() : null,
      ref: { kind: "artifact_revision", artifactId: row.artifact_id, revisionId: row.revision_id },
      versionLabel: `v${row.revision_number}`,
      revisionNumber: row.revision_number,
      blobId: row.blob_id,
      mimeType: row.mime_type,
      sizeBytes: row.size_bytes,
      durationMs,
      createdAt: row.rev_created_at || row.blob_created_at,
      previewBlobId: liveSubBlobId(db, blobs, ownerId, content.upload?.previewBlobId),
      firstFrameBlobId: liveSubBlobId(db, blobs, ownerId, content.upload?.firstFrame?.blobId),
      sourceNote: source.sourceNote,
      providerId: opMeta?.providerId ?? null,
      modelId: opMeta?.modelId ?? null,
      finalized: isFinalized,
      adopted: isAdopted,
      unreferencedAttempt: false,
      downloadFileName: buildReadableMediaFileName({ title, versionTag: `v${row.revision_number}`, mimeType: row.mime_type }),
      projectRevision,
      subtitleRevision,
    });
  }

  // 2) 已成功但无独立可见 artifact（或同操作有未选中的额外候选 blob / 同批 additionalOutputs）的 production_attempt_outputs。
  const attemptRows = db.prepare(`
    SELECT
      ao.attempt_id,
      ao.blob_id,
      ao.digest AS output_digest,
      ao.detail AS output_detail,
      ao.created_at AS output_created_at,
      a.run_id,
      a.operation_id,
      a.ordinal,
      a.usage_json,
      o.spec_json AS op_spec_json,
      o.output_revision_id,
      r.conversation_id,
      r.work_id,
      r.title AS run_title,
      w.title AS work_title,
      snap.spec_json AS snapshot_spec_json,
      c.title AS conversation_title,
      b.digest,
      b.mime_type,
      b.size_bytes,
      b.duration_ms,
      b.created_at AS blob_created_at
    FROM production_attempt_outputs ao
    JOIN production_attempts a ON a.id = ao.attempt_id
    JOIN production_operations o ON o.run_id = a.run_id AND o.id = a.operation_id
    JOIN production_runs r ON r.id = a.run_id
    LEFT JOIN works w ON w.id = r.work_id AND w.owner_id = r.owner_id
    LEFT JOIN production_snapshots snap ON snap.id = r.snapshot_id
    LEFT JOIN conversations c ON c.id = r.conversation_id
    LEFT JOIN production_blobs b
      ON b.id = ao.blob_id
     AND b.owner_id = r.owner_id
     AND b.purged_at IS NULL
    WHERE r.owner_id = ?
      AND (ao.blob_id IS NOT NULL OR ao.detail IS NOT NULL)
      AND (ao.exit_kind IS NULL OR ao.exit_kind = 'completed')
      AND a.state NOT IN ('failed', 'cancelled')
    ORDER BY ao.created_at DESC, a.ordinal DESC, ao.attempt_id DESC
  `).all(ownerId) as Array<{
    attempt_id: string;
    blob_id: string | null;
    output_digest: string | null;
    output_detail: string | null;
    output_created_at: string;
    run_id: string;
    operation_id: string;
    ordinal: number;
    usage_json: string | null;
    op_spec_json: string;
    output_revision_id: string | null;
    conversation_id: string;
    work_id: string | null;
    run_title: string;
    work_title: string | null;
    snapshot_spec_json: string | null;
    conversation_title: string | null;
    digest: string | null;
    mime_type: string | null;
    size_bytes: number | null;
    duration_ms: number | null;
    blob_created_at: string | null;
  }>;

  const lookupExtraBlob = db.prepare(
    `SELECT id, digest, mime_type, size_bytes, duration_ms, created_at
       FROM production_blobs
      WHERE id = ? AND owner_id = ? AND purged_at IS NULL`,
  );

  for (const row of attemptRows) {
    const opMeta = parseOpMeta(row.op_spec_json, row.snapshot_spec_json, row.operation_id);
    if (!opMeta.kind || !EXTERNAL_OP_KINDS.has(opMeta.kind)) continue;

    const linkedArtifactId = row.output_revision_id ? revisionIdToArtifactId.get(row.output_revision_id) : undefined;
    const linkedTitle = row.output_revision_id ? revisionIdToTitle.get(row.output_revision_id) : undefined;
    const groupId = linkedArtifactId ? `art:${linkedArtifactId}` : `op:${row.run_id}:${row.operation_id}`;
    const baseTitle = sanitizePublicTitle(row.run_title || "未发布原片", "未发布原片");
    const title = baseTitle.includes(row.operation_id) ? baseTitle : `${baseTitle} · ${row.operation_id}`;
    const downloadBaseTitle = linkedTitle || baseTitle;
    const usageResolution = parseFlowDownloadResolution(row.usage_json);
    const convTitle = row.conversation_title?.trim() ? sanitizePublicTitle(row.conversation_title, "", 200) || null : null;
    const workTitle = row.work_title?.trim() ? sanitizePublicTitle(row.work_title, "", 200) || null : null;
    const runTitle = row.run_title?.trim() ? sanitizePublicTitle(row.run_title, "", 200) || null : null;
    const additionalOutputs = parseAttemptAdditionalOutputs(row.output_detail);
    if (additionalOutputs.length > 0 && linkedArtifactId && row.output_revision_id) {
      // 同批多候选主输出同步升级下载文件名为「标题-候选1.ext」，与 /blobs/:blobId/content?download=1 保持一致。
      const primaryGroup = groups.get(groupId);
      const primaryEntry = primaryGroup?.find(
        item => item.ref.kind === "artifact_revision" && item.ref.revisionId === row.output_revision_id,
      );
      if (primaryEntry) {
        primaryEntry.downloadFileName = buildReadableMediaFileName({
          title: downloadBaseTitle,
          versionTag: "候选1",
          mimeType: primaryEntry.mimeType,
        });
      }
    }

    if (
      row.blob_id
      && row.digest
      && row.mime_type
      && row.size_bytes !== null
      && (row.output_digest === null || row.output_digest === row.digest)
      && !coveredRunBlobs.has(`${row.run_id}:${row.blob_id}`)
      && !coveredRunOpBlobs.has(`${row.run_id}:${row.operation_id}:${row.blob_id}`)
      && isReusableMediaMime(row.mime_type)
      && isBlobAvailableOnDisk(blobs, row.digest, row.size_bytes)
    ) {
      const mediaKind = mediaKindForMime(row.mime_type);
      if (mediaKind) {
        coveredRunBlobs.add(`${row.run_id}:${row.blob_id}`);
        coveredRunOpBlobs.add(`${row.run_id}:${row.operation_id}:${row.blob_id}`);

        const provenance = blobSources(db, row.blob_id);
        const source = classifySource({
          opMeta,
          provenance,
          usageResolution,
          durationMs: row.duration_ms,
          finalized: false,
          adopted: false,
          unreferencedAttempt: true,
        });

        pushVersion({
          groupId,
          title: title.slice(0, 200),
          mediaKind,
          sourceCategory: source.sourceCategory,
          sourceLabel: source.sourceLabel,
          sourceDetail: source.sourceDetail,
          isLocalTransitionDraft: false,
          conversationId: row.conversation_id,
          conversationTitle: convTitle,
          workId: row.work_id ?? null,
          workTitle,
          runTitle,
          provenance,
          searchableExtras: stripSensitivePatterns([
            row.run_title,
            row.work_title ?? "",
            row.operation_id,
            opMeta.promptSearchText,
            opMeta.providerId ?? "",
            opMeta.modelId ?? "",
          ].filter(Boolean).join(" ")),
          dubVoice: null,
          ref: {
            kind: "attempt_output",
            runId: row.run_id,
            operationId: row.operation_id,
            attemptId: row.attempt_id,
            blobId: row.blob_id,
          },
          versionLabel: `尝试 #${row.ordinal}`,
          candidateOrdinal: 1,
          revisionNumber: null,
          blobId: row.blob_id,
          mimeType: row.mime_type,
          sizeBytes: row.size_bytes,
          durationMs: row.duration_ms,
          createdAt: row.output_created_at || row.blob_created_at || "",
          previewBlobId: null,
          firstFrameBlobId: null,
          sourceNote: source.sourceNote,
          providerId: opMeta.providerId,
          modelId: opMeta.modelId,
          finalized: false,
          adopted: false,
          unreferencedAttempt: true,
          downloadFileName: buildReadableMediaFileName({
            title: downloadBaseTitle,
            versionTag: additionalOutputs.length > 0 ? "候选1" : `尝试${row.ordinal}`,
            mimeType: row.mime_type,
          }),
          projectRevision: null,
          subtitleRevision: null,
        });
      }
    }

    // 2b) 展开单操作多输出（outputCount > 1）同批其余候选，挂入同一资产组作为独立备选版本。
    for (const extra of additionalOutputs) {
      if (coveredRunBlobs.has(`${row.run_id}:${extra.blobId}`)) continue;
      if (coveredRunOpBlobs.has(`${row.run_id}:${row.operation_id}:${extra.blobId}`)) continue;
      const extraBlob = lookupExtraBlob.get(extra.blobId, ownerId) as {
        id: string;
        digest: string;
        mime_type: string;
        size_bytes: number;
        duration_ms: number | null;
        created_at: string;
      } | undefined;
      if (!extraBlob || extraBlob.digest !== extra.digest) continue;
      if (!isReusableMediaMime(extraBlob.mime_type)) continue;
      const extraMediaKind = mediaKindForMime(extraBlob.mime_type);
      if (!extraMediaKind) continue;
      if (!isBlobAvailableOnDisk(blobs, extraBlob.digest, extraBlob.size_bytes)) continue;

      coveredRunBlobs.add(`${row.run_id}:${extraBlob.id}`);
      coveredRunOpBlobs.add(`${row.run_id}:${row.operation_id}:${extraBlob.id}`);

      const extraDurationMs = extra.durationMs ?? extraBlob.duration_ms;
      const provenance = blobSources(db, extraBlob.id);
      const source = classifySource({
        opMeta,
        provenance,
        usageResolution,
        durationMs: extraDurationMs,
        finalized: false,
        adopted: false,
        unreferencedAttempt: true,
        candidateOrdinal: extra.ordinal,
      });

      pushVersion({
        groupId,
        title: title.slice(0, 200),
        mediaKind: extraMediaKind,
        sourceCategory: source.sourceCategory,
        sourceLabel: source.sourceLabel,
        sourceDetail: source.sourceDetail,
        isLocalTransitionDraft: false,
        conversationId: row.conversation_id,
        conversationTitle: convTitle,
        workId: row.work_id ?? null,
        workTitle,
        runTitle,
        provenance,
        searchableExtras: stripSensitivePatterns([
          row.run_title,
          row.work_title ?? "",
          row.operation_id,
          `候选 #${extra.ordinal} 备选未采用`,
          opMeta.promptSearchText,
          opMeta.providerId ?? "",
          opMeta.modelId ?? "",
        ].filter(Boolean).join(" ")),
        dubVoice: null,
        ref: {
          kind: "attempt_output",
          runId: row.run_id,
          operationId: row.operation_id,
          attemptId: row.attempt_id,
          blobId: extraBlob.id,
        },
        versionLabel: `候选 #${extra.ordinal} · 备选未采用`,
        candidateOrdinal: extra.ordinal,
        revisionNumber: null,
        blobId: extraBlob.id,
        mimeType: extraBlob.mime_type,
        sizeBytes: extraBlob.size_bytes,
        durationMs: extraDurationMs,
        createdAt: row.output_created_at || extraBlob.created_at,
        previewBlobId: null,
        firstFrameBlobId: null,
        sourceNote: source.sourceNote,
        providerId: opMeta.providerId,
        modelId: opMeta.modelId,
        finalized: false,
        adopted: false,
        unreferencedAttempt: true,
        downloadFileName: buildReadableMediaFileName({
          title: downloadBaseTitle,
          versionTag: `候选${extra.ordinal}`,
          mimeType: extraBlob.mime_type,
        }),
        projectRevision: null,
        subtitleRevision: null,
      });
    }
  }

  // 3) 旧记录/直写 operation_output：已成功且 output_blob_id 可用，但既无 artifact_revision 也无 attempt_output。
  const directOpRows = db.prepare(`
    SELECT
      o.run_id,
      o.id AS operation_id,
      o.spec_json AS op_spec_json,
      o.output_blob_id AS blob_id,
      r.conversation_id,
      r.work_id,
      r.title AS run_title,
      w.title AS work_title,
      r.updated_at AS run_updated_at,
      snap.spec_json AS snapshot_spec_json,
      c.title AS conversation_title,
      b.digest,
      b.mime_type,
      b.size_bytes,
      b.duration_ms,
      b.created_at AS blob_created_at,
      (SELECT a.usage_json FROM production_attempts a
        WHERE a.run_id = o.run_id AND a.operation_id = o.id AND a.usage_json IS NOT NULL
        ORDER BY a.ordinal DESC LIMIT 1) AS usage_json
    FROM production_operations o
    JOIN production_runs r ON r.id = o.run_id
    LEFT JOIN works w ON w.id = r.work_id AND w.owner_id = r.owner_id
    LEFT JOIN production_snapshots snap ON snap.id = r.snapshot_id
    LEFT JOIN conversations c ON c.id = r.conversation_id
    JOIN production_blobs b
      ON b.id = o.output_blob_id
     AND b.owner_id = r.owner_id
     AND b.purged_at IS NULL
    WHERE r.owner_id = ?
      AND o.state = 'succeeded'
      AND o.output_blob_id IS NOT NULL
      AND (b.mime_type LIKE 'video/%' OR b.mime_type LIKE 'image/%' OR b.mime_type LIKE 'audio/%')
    ORDER BY b.created_at DESC, o.run_id DESC, o.id DESC
  `).all(ownerId) as Array<{
    run_id: string;
    operation_id: string;
    op_spec_json: string;
    blob_id: string;
    conversation_id: string;
    work_id: string | null;
    run_title: string;
    work_title: string | null;
    run_updated_at: string;
    snapshot_spec_json: string | null;
    conversation_title: string | null;
    digest: string;
    mime_type: string;
    size_bytes: number;
    duration_ms: number | null;
    blob_created_at: string;
    usage_json: string | null;
  }>;

  for (const row of directOpRows) {
    if (coveredRunBlobs.has(`${row.run_id}:${row.blob_id}`)) continue;
    if (coveredRunOpBlobs.has(`${row.run_id}:${row.operation_id}:${row.blob_id}`)) continue;
    if (!isReusableMediaMime(row.mime_type)) continue;
    const mediaKind = mediaKindForMime(row.mime_type);
    if (!mediaKind) continue;
    const opMeta = parseOpMeta(row.op_spec_json, row.snapshot_spec_json, row.operation_id);
    if (!opMeta.kind || !EXTERNAL_OP_KINDS.has(opMeta.kind)) continue;
    if (!isBlobAvailableOnDisk(blobs, row.digest, row.size_bytes)) continue;

    coveredRunBlobs.add(`${row.run_id}:${row.blob_id}`);
    coveredRunOpBlobs.add(`${row.run_id}:${row.operation_id}:${row.blob_id}`);

    const provenance = blobSources(db, row.blob_id);
    const source = classifySource({
      opMeta,
      provenance,
      usageResolution: parseFlowDownloadResolution(row.usage_json),
      durationMs: row.duration_ms,
      finalized: false,
      adopted: false,
      unreferencedAttempt: true,
    });
    const baseTitle = sanitizePublicTitle(row.run_title || "未发布原片", "未发布原片");
    const title = baseTitle.includes(row.operation_id) ? baseTitle : `${baseTitle} · ${row.operation_id}`;

    pushVersion({
      groupId: `op:${row.run_id}:${row.operation_id}`,
      title: title.slice(0, 200),
      mediaKind,
      sourceCategory: source.sourceCategory,
      sourceLabel: source.sourceLabel,
      sourceDetail: source.sourceDetail,
      isLocalTransitionDraft: false,
      conversationId: row.conversation_id,
      conversationTitle: row.conversation_title?.trim() ? sanitizePublicTitle(row.conversation_title, "", 200) || null : null,
      workId: row.work_id ?? null,
      workTitle: row.work_title?.trim() ? sanitizePublicTitle(row.work_title, "", 200) || null : null,
      runTitle: row.run_title?.trim() ? sanitizePublicTitle(row.run_title, "", 200) || null : null,
      provenance,
      searchableExtras: stripSensitivePatterns([
        row.run_title,
        row.work_title ?? "",
        row.operation_id,
        opMeta.promptSearchText,
        opMeta.providerId ?? "",
        opMeta.modelId ?? "",
      ].filter(Boolean).join(" ")),
      dubVoice: null,
      ref: {
        kind: "operation_output",
        runId: row.run_id,
        operationId: row.operation_id,
        blobId: row.blob_id,
      },
      versionLabel: "原片产出",
      revisionNumber: null,
      blobId: row.blob_id,
      mimeType: row.mime_type,
      sizeBytes: row.size_bytes,
      durationMs: row.duration_ms,
      createdAt: row.blob_created_at || row.run_updated_at,
      previewBlobId: null,
      firstFrameBlobId: null,
      sourceNote: source.sourceNote,
      providerId: opMeta.providerId,
      modelId: opMeta.modelId,
      finalized: false,
      adopted: false,
      unreferencedAttempt: true,
      downloadFileName: buildReadableMediaFileName({
        title: baseTitle,
        versionTag: row.operation_id,
        mimeType: row.mime_type,
      }),
      projectRevision: null,
      subtitleRevision: null,
    });
  }

  const assets: CollectedOwnerAsset[] = [];
  for (const [groupId, list] of groups) {
    list.sort((left, right) =>
      compareCodepointDesc(left.createdAt, right.createdAt)
      || (right.revisionNumber ?? -1) - (left.revisionNumber ?? -1)
      || (left.candidateOrdinal ?? Number.MAX_SAFE_INTEGER) - (right.candidateOrdinal ?? Number.MAX_SAFE_INTEGER)
      || compareCodepointDesc(left.blobId, right.blobId),
    );
    const limited = list.slice(0, 64);
    const latest = limited[0]!;
    const versions = limited.map((item): LibraryAssetVersion => ({
      ref: item.ref,
      versionLabel: item.versionLabel,
      revisionNumber: item.revisionNumber,
      blobId: item.blobId,
      mimeType: item.mimeType,
      sizeBytes: item.sizeBytes,
      durationMs: item.durationMs,
      createdAt: item.createdAt,
      previewBlobId: item.previewBlobId ?? null,
      firstFrameBlobId: item.firstFrameBlobId ?? null,
      sourceNote: item.sourceNote,
      providerId: item.providerId ?? null,
      modelId: item.modelId ?? null,
      finalized: item.finalized,
      adopted: item.adopted,
      unreferencedAttempt: item.unreferencedAttempt,
      isLocalTransitionDraft: item.isLocalTransitionDraft,
      ...(item.downloadFileName ? { downloadFileName: item.downloadFileName } : {}),
      ...(item.projectRevision !== undefined ? { projectRevision: item.projectRevision } : {}),
      ...(item.subtitleRevision !== undefined ? { subtitleRevision: item.subtitleRevision } : {}),
    }));
    const groupIsLocalTransitionDraft = limited.every(item => item.isLocalTransitionDraft);
    const nonEmptyVersions: [LibraryAssetVersion, ...LibraryAssetVersion[]] = [versions[0]!, ...versions.slice(1)];
    // 主题检索语料不含通用类型/渠道英文别名，避免单字母或短词误命中 "generated" / "video" 等泛词。
    const subjectBlob = [
      latest.title,
      latest.workTitle ?? "",
      latest.conversationTitle ?? "",
      ...limited.map(v => `${v.workTitle ?? ""} ${v.searchableExtras}`),
    ].join(" ").normalize("NFKC").toLocaleLowerCase();
    const searchBlob = [
      latest.title,
      latest.workTitle ?? "",
      latest.sourceLabel,
      latest.sourceDetail,
      latest.conversationTitle ?? "",
      latest.createdAt.slice(0, 10),
      localDateKey(latest.createdAt),
      MEDIA_KIND_ALIASES[latest.mediaKind],
      SOURCE_CATEGORY_ALIASES[latest.sourceCategory],
      ...limited.map(v => {
        const voiceLabel = v.dubVoice ? (EDGE_VOICE_LABEL_BY_ID.get(v.dubVoice) ?? "") : "";
        return `${v.versionLabel} ${v.workTitle ?? ""} ${v.sourceNote} ${voiceLabel} ${v.searchableExtras} ${v.createdAt.slice(0, 10)} ${localDateKey(v.createdAt)}`;
      }),
    ].join(" ").normalize("NFKC").toLocaleLowerCase();
    // 来源作品身份语料仅保留作品名、会话名、运行标题与素材标题，排除提示词/字幕全文，避免锁源时被无关作品正文误命中。
    const sourceScopeBlob = [
      latest.workTitle ?? "",
      latest.conversationTitle ?? "",
      latest.title,
      ...limited.flatMap(v => [v.workTitle ?? "", v.runTitle ?? ""]),
    ].join(" ").normalize("NFKC").toLocaleLowerCase();
    const versionLocalDates = [...new Set(limited.flatMap(v => [v.createdAt.slice(0, 10), localDateKey(v.createdAt)]))];
    const dubVoiceByRevisionId: Record<string, string> = {};
    for (const v of limited) {
      if (v.ref.kind === "artifact_revision" && v.dubVoice) {
        dubVoiceByRevisionId[v.ref.revisionId] = v.dubVoice;
      }
    }

    assets.push({
      id: groupId,
      title: latest.title,
      mediaKind: latest.mediaKind,
      sourceCategory: latest.sourceCategory,
      sourceLabel: latest.sourceLabel,
      sourceDetail: latest.sourceDetail,
      conversationId: latest.conversationId,
      conversationTitle: latest.conversationTitle,
      createdAt: latest.createdAt,
      isLocalTransitionDraft: groupIsLocalTransitionDraft,
      latestVersion: nonEmptyVersions[0],
      versions: nonEmptyVersions,
      provenance: latest.provenance.slice(0, 32),
      _search: searchBlob,
      _searchCompact: compactSearchText(searchBlob),
      _subjectSearch: subjectBlob,
      _subjectCompact: compactSearchText(subjectBlob),
      _sourceScopeSearch: sourceScopeBlob,
      _sourceScopeCompact: compactSearchText(sourceScopeBlob),
      _titleKey: normalizeLibraryTitleKey(latest.title),
      _workId: latest.workId,
      _workTitle: latest.workTitle,
      _localDate: localDateKey(latest.createdAt),
      _versionLocalDates: versionLocalDates,
      _dubVoiceByRevisionId: dubVoiceByRevisionId,
    });
  }

  assets.sort(compareAssetKeyDesc);
  return assets;
}

function inferSingleSnapshotOpMeta(snapshotSpecRaw: string, mediaKind: LibraryAssetMediaKind): ParsedOpMeta | null {
  const snap = safeParseJson<{ operations?: Array<Record<string, unknown>> }>(snapshotSpecRaw);
  const ops = snap?.operations;
  if (!Array.isArray(ops) || ops.length === 0) return null;
  const matched = ops.filter(op => {
    const kind = op.kind;
    if (mediaKind === "video") return kind === "video" || kind === "render";
    if (mediaKind === "image") return kind === "image" || kind === "render";
    return kind === "speech" || kind === "music" || kind === "render";
  });
  if (matched.length !== 1) return null;
  const op = matched[0]!;
  const model = op.model && typeof op.model === "object" ? op.model as { providerId?: string; modelId?: string } : null;
  const params = op.parameters && typeof op.parameters === "object"
    ? op.parameters as RawOpSpec["parameters"]
    : null;
  const inputs = Array.isArray(op.inputs) ? op.inputs as Array<{ kind?: string; text?: string }> : undefined;
  return {
    kind: typeof op.kind === "string" ? op.kind : null,
    assembly: typeof params?.assembly === "string" ? params.assembly : null,
    projectRevision: parseRevisionRef(params?.projectRevision),
    providerId: typeof model?.providerId === "string" ? model.providerId : null,
    modelId: typeof model?.modelId === "string" ? model.modelId : null,
    durationSeconds: typeof params?.durationSeconds === "number" ? params.durationSeconds : null,
    resolution: typeof params?.resolution === "string" ? params.resolution : null,
    promptSearchText: extractOpPromptSearchText({ ...(params ? { parameters: params } : {}), ...(inputs ? { inputs } : {}) }, snapshotSpecRaw),
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const HAN_CHAR_GLOBAL = /\p{Script=Han}/gu;
const ASCII_ALNUM_CHAR = /^[a-z0-9]$/;
const MAX_CJK_INSERTION_GAP = 6;

/**
 * 受控中文复合词有序分块匹配：
 * 当真实作品标题比用户点名项目词多了额外地名/题材修饰（例如中间插入 2~6 字）时，
 * 仅对含至少 4 个汉字的复合词尝试 2~3 段无缝有序覆盖（每段 >= 2 字符，绝不拆断连续 ASCII/数字词，块间插入间隔 <= 6 字），
 * 严禁对短词、纯英文、版本号、ID 或密钥放宽匹配。
 */
function matchesCjkSegmentedToken(compactHaystack: string, compactToken: string): boolean {
  const len = compactToken.length;
  if (len < 4 || len > 40) return false;
  const hanCount = compactToken.match(HAN_CHAR_GLOBAL)?.length ?? 0;
  if (hanCount < 4) return false;

  const isSafeCut = (cut: number): boolean =>
    !(ASCII_ALNUM_CHAR.test(compactToken[cut - 1]!) && ASCII_ALNUM_CHAR.test(compactToken[cut]!));

  // 2 段有序切分：100% 覆盖原词，允许两段间插入最多 6 字额外修饰。
  for (let cut = 2; cut <= len - 2; cut++) {
    if (!isSafeCut(cut)) continue;
    const first = compactToken.slice(0, cut);
    const second = compactToken.slice(cut);
    let idx1 = compactHaystack.indexOf(first);
    while (idx1 !== -1) {
      const from2 = idx1 + first.length;
      const hit2 = compactHaystack.indexOf(second, from2);
      if (hit2 !== -1 && hit2 <= from2 + MAX_CJK_INSERTION_GAP) return true;
      idx1 = compactHaystack.indexOf(first, idx1 + 1);
    }
  }

  if (len < 6) return false;
  // 3 段有序切分：允许最多两处、每处不超过 6 字的修饰插入。
  for (let cut1 = 2; cut1 <= len - 4; cut1++) {
    if (!isSafeCut(cut1)) continue;
    const first = compactToken.slice(0, cut1);
    let idx1 = compactHaystack.indexOf(first);
    if (idx1 === -1) continue;
    while (idx1 !== -1) {
      const from2 = idx1 + first.length;
      for (let cut2 = cut1 + 2; cut2 <= len - 2; cut2++) {
        if (!isSafeCut(cut2)) continue;
        const second = compactToken.slice(cut1, cut2);
        const third = compactToken.slice(cut2);
        let idx2 = compactHaystack.indexOf(second, from2);
        while (idx2 !== -1 && idx2 <= from2 + MAX_CJK_INSERTION_GAP) {
          const from3 = idx2 + second.length;
          const hit3 = compactHaystack.indexOf(third, from3);
          if (hit3 !== -1 && hit3 <= from3 + MAX_CJK_INSERTION_GAP) return true;
          idx2 = compactHaystack.indexOf(second, idx2 + 1);
        }
      }
      idx1 = compactHaystack.indexOf(first, idx1 + 1);
    }
  }
  return false;
}

function matchesToken(haystack: string, compactHaystack: string, token: string, strictShortAscii: boolean): boolean {
  if (strictShortAscii && /^[a-z0-9]{1,2}$/.test(token)) {
    const pattern = new RegExp(`(?<![a-z0-9])${escapeRegExp(token)}(?![a-z0-9])`);
    return pattern.test(haystack);
  }
  if (haystack.includes(token)) return true;
  const compactToken = compactSearchText(token);
  if (!compactToken) return false;
  if (strictShortAscii && /^[a-z0-9]{1,2}$/.test(compactToken)) {
    const pattern = new RegExp(`(?<![a-z0-9])${escapeRegExp(compactToken)}(?![a-z0-9])`);
    return pattern.test(haystack);
  }
  if (compactHaystack.includes(compactToken)) return true;
  return matchesCjkSegmentedToken(compactHaystack, compactToken);
}

const QUERY_SPLIT_PATTERN = /[\s,，、；;·•・|/+()（）【】[\]「」『』《》"']+/;

function matchesSearchQuery(haystack: string, compactHaystack: string, rawQuery: string | undefined): boolean {
  const trimmed = rawQuery?.trim();
  if (!trimmed) return true;
  const tokens = trimmed
    .normalize("NFKC")
    .toLocaleLowerCase()
    .split(QUERY_SPLIT_PATTERN)
    .filter(Boolean);
  if (tokens.length === 0) return true;
  return tokens.every(token => matchesToken(haystack, compactHaystack, token, false));
}

/** 仅供同进程受控本地复用做用户主题线索匹配（对 1-2 位 ASCII 短词加边界，避免单字母误命中无关英文单词）。 */
export function matchesLibrarySubjectQuery(
  subjectHaystack: string,
  subjectCompact: string,
  rawQuery: string | undefined,
): boolean {
  const trimmed = rawQuery?.trim();
  if (!trimmed) return true;
  const tokens = trimmed
    .normalize("NFKC")
    .toLocaleLowerCase()
    .split(QUERY_SPLIT_PATTERN)
    .filter(Boolean);
  if (tokens.length === 0) return true;
  return tokens.every(token => matchesToken(subjectHaystack, subjectCompact, token, true));
}

/** 仅供同进程受控本地复用锁定来源作品（仅比对作品/会话/运行/素材标题语料，排除正文噪声）。 */
export function matchesLibraryProjectScopeQuery(
  sourceScopeHaystack: string,
  sourceScopeCompact: string,
  rawQuery: string | undefined,
): boolean {
  return matchesLibrarySubjectQuery(sourceScopeHaystack, sourceScopeCompact, rawQuery);
}

export function resolveLibraryDateRange(
  nowIso: string,
  dateRange: ToolListLibraryAssets["dateRange"],
  timeZone = process.env.FRAME_BUDGET_TZ ?? "Asia/Shanghai",
): { from: string; to: string } | null {
  if (!dateRange || dateRange === "all") return null;
  const parsed = Date.parse(nowIso);
  if (Number.isNaN(parsed)) return null;
  // 与工作空间预算窗口共用同一本地自然日时区口径（默认 Asia/Shanghai，可由 FRAME_BUDGET_TZ 配置）。
  const todayWindow = budgetWindowUtc(nowIso, timeZone);
  const todayStartMs = Date.parse(todayWindow.dayStart);
  const todayEndMs = Date.parse(todayWindow.dayEnd);
  if (dateRange === "today") {
    return {
      from: todayWindow.dayStart,
      to: new Date(todayEndMs - 1).toISOString(),
    };
  }
  if (dateRange === "yesterday") {
    const yesterdayWindow = budgetWindowUtc(new Date(todayStartMs - 1).toISOString(), timeZone);
    return {
      from: yesterdayWindow.dayStart,
      to: new Date(Date.parse(yesterdayWindow.dayEnd) - 1).toISOString(),
    };
  }
  // last_7_days / last_30_days 按包含今天的连续本地自然日向前回溯（处理 23/25h 夏令时跳变）。
  const backDays = dateRange === "last_7_days" ? 6 : 29;
  let cursorStartMs = todayStartMs;
  for (let i = 0; i < backDays; i++) {
    cursorStartMs = Date.parse(budgetWindowUtc(new Date(cursorStartMs - 1).toISOString(), timeZone).dayStart);
  }
  return {
    from: new Date(cursorStartMs).toISOString(),
    to: new Date(todayEndMs - 1).toISOString(),
  };
}

export function isTimestampInLibraryWindow(iso: string, window: { from: string; to: string }): boolean {
  return isTimestampInWindow(iso, window);
}

export interface OwnerLibraryIndexedAsset {
  asset: LibraryAsset;
  workId: string | null;
  workTitle: string | null;
  localDate: string;
  versionLocalDates: string[];
  searchText: string;
  searchCompact: string;
  subjectSearch: string;
  subjectCompact: string;
  sourceScopeSearch: string;
  sourceScopeCompact: string;
  titleKey: string;
  /** 仅记录本资产各 artifact_revision 的真实 content.dub.voice（精确到修订本人，用于核实声线）。 */
  dubVoiceByRevisionId: Readonly<Record<string, string>>;
}

/** 仅供同进程受控复用使用：返回当前账号全量可用作品库索引（无分页截断，避免仅用前 6 条充当去重全集）。 */
export function collectOwnerLibraryIndex(
  db: AgentDatabase,
  blobs: ProductionBlobs | undefined,
  ownerId: string,
): OwnerLibraryIndexedAsset[] {
  return collectOwnerAssets(db, blobs, ownerId).map(entry => {
    const {
      _search,
      _searchCompact,
      _subjectSearch,
      _subjectCompact,
      _sourceScopeSearch,
      _sourceScopeCompact,
      _titleKey,
      _workId,
      _workTitle,
      _localDate,
      _versionLocalDates,
      _dubVoiceByRevisionId,
      ...asset
    } = entry;
    return {
      asset,
      workId: _workId,
      workTitle: _workTitle,
      localDate: _localDate,
      versionLocalDates: _versionLocalDates,
      searchText: _search,
      searchCompact: _searchCompact,
      subjectSearch: _subjectSearch,
      subjectCompact: _subjectCompact,
      sourceScopeSearch: _sourceScopeSearch,
      sourceScopeCompact: _sourceScopeCompact,
      titleKey: _titleKey,
      dubVoiceByRevisionId: _dubVoiceByRevisionId,
    };
  });
}

export function listLibraryAssets(
  db: AgentDatabase,
  blobs: ProductionBlobs | undefined,
  ownerId: string,
  options: LibraryAssetQueryOptions = {},
): LibraryAssetPage {
  const pageSize = options.limit === undefined ? 50 : options.limit;
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 50) {
    throw new AgentError("INVALID_INPUT", "limit 必须在 1..50 之间。");
  }
  const normalizedQuery = options.q?.trim() || undefined;
  if (normalizedQuery && normalizedQuery.length > 120) {
    throw new AgentError("INVALID_INPUT", "检索关键词不能超过 120 个字符。");
  }
  const includeLocalDrafts = Boolean(options.includeLocalDrafts);
  const filterDigest = digestOf({
    q: normalizedQuery ?? null,
    kind: options.kind ?? null,
    source: options.source ?? null,
    includeLocalDrafts,
  }).slice(0, 16);
  const decodedCursor = options.cursor === undefined
    ? null
    : decodeLibraryAssetCursor(options.cursor, ownerId, filterDigest);

  const all = collectOwnerAssets(db, blobs, ownerId);
  const matchedBase = all.filter(asset => {
    if (options.kind && asset.mediaKind !== options.kind) return false;
    if (options.source && asset.sourceCategory !== options.source) return false;
    if (options.dateWindow) {
      const inWindow = asset.versions.some(v => isTimestampInWindow(v.createdAt, options.dateWindow!));
      if (!inWindow) return false;
    }
    return matchesSearchQuery(asset._search, asset._searchCompact, normalizedQuery);
  });
  const localDraftCount = matchedBase.filter(asset => asset.isLocalTransitionDraft === true).length;
  // 默认聚焦 L1 核心源素材，折叠纯本地 FFmpeg 合成过渡草稿（L2）；开启 includeLocalDrafts 后完整展开。
  const filtered = includeLocalDrafts
    ? matchedBase
    : matchedBase.filter(asset => asset.isLocalTransitionDraft !== true);

  const afterCursor = decodedCursor
    ? filtered.filter(item => compareAssetKeyDesc(item, decodedCursor) > 0)
    : filtered;

  const visible = afterCursor.slice(0, pageSize).map(({
    _search: _s,
    _searchCompact: _sc,
    _subjectSearch: _ss,
    _subjectCompact: _ssc,
    _sourceScopeSearch: _sss,
    _sourceScopeCompact: _sssc,
    _titleKey: _tk,
    _workId: _w,
    _workTitle: _wt,
    _localDate: _ld,
    _versionLocalDates: _vld,
    _dubVoiceByRevisionId: _dv,
    ...asset
  }) => asset);
  const last = visible.at(-1);
  return {
    items: visible,
    localDraftCount,
    nextCursor: afterCursor.length > pageSize && last
      ? encodeLibraryAssetCursor(ownerId, filterDigest, last.createdAt, last.id)
      : null,
  };
}

export function searchLibraryAssetMetadata(
  db: AgentDatabase,
  blobs: ProductionBlobs | undefined,
  ownerId: string,
  currentConversationId: string,
  nowIso: string,
  input: ToolListLibraryAssets,
): LibraryAssetSearchResult {
  const limit = input.limit ?? 10;
  const dateWindow = resolveLibraryDateRange(nowIso, input.dateRange);
  const normalizedQuery = input.query?.trim() || undefined;
  const all = collectOwnerAssets(db, blobs, ownerId);
  const matched = all.filter(asset => {
    if (input.mediaKind && asset.mediaKind !== input.mediaKind) return false;
    if (input.sourceCategory && asset.sourceCategory !== input.sourceCategory) return false;
    if (dateWindow) {
      const inWindow = asset.versions.some(v => isTimestampInWindow(v.createdAt, dateWindow));
      if (!inWindow) return false;
    }
    return matchesSearchQuery(asset._search, asset._searchCompact, normalizedQuery);
  });

  const items: LibraryAssetMetadataItem[] = matched.slice(0, limit).map(asset => {
    const versions = asset.versions.slice(0, 20).map((v): LibraryAssetMetadataVersion => ({
      ref: v.ref,
      versionLabel: v.versionLabel,
      createdAt: v.createdAt,
      durationMs: v.durationMs,
      mimeType: v.mimeType,
      sourceNote: v.sourceNote,
      finalized: v.finalized,
      adopted: v.adopted,
      unreferencedAttempt: v.unreferencedAttempt,
    }));
    const nonEmptyVersions: [LibraryAssetMetadataVersion, ...LibraryAssetMetadataVersion[]] = [versions[0]!, ...versions.slice(1)];
    return {
      id: asset.id,
      title: asset.title,
      mediaKind: asset.mediaKind,
      sourceCategory: asset.sourceCategory,
      sourceLabel: asset.sourceLabel,
      sourceDetail: asset.sourceDetail,
      conversationId: asset.conversationId,
      conversationTitle: asset.conversationTitle,
      inCurrentConversation: asset.conversationId === currentConversationId,
      createdAt: asset.createdAt,
      versionCount: asset.versions.length,
      latestVersion: nonEmptyVersions[0],
      versions: nonEmptyVersions,
    };
  });

  return {
    items,
    totalMatched: matched.length,
    appliedDateWindow: dateWindow,
    reuseNote: PI_REUSE_NOTE,
  };
}

/** 仅供同进程受控本地复用模块复核指定 ref 的来源会话与来源分类（与 list_library_assets 共用同一所有权与可用性索引）。 */
export function inspectOwnerLibraryAssetByRef(
  db: AgentDatabase,
  blobs: ProductionBlobs | undefined,
  ownerId: string,
  ref: LibraryAssetRef,
): { asset: LibraryAsset; version: LibraryAssetVersion } | null {
  const all = collectOwnerLibraryIndex(db, blobs, ownerId);
  for (const entry of all) {
    const matchedVersion = entry.asset.versions.find(v => {
      if (v.ref.kind !== ref.kind) return false;
      if (v.ref.kind === "artifact_revision" && ref.kind === "artifact_revision") {
        return v.ref.artifactId === ref.artifactId && v.ref.revisionId === ref.revisionId;
      }
      if (v.ref.kind === "attempt_output" && ref.kind === "attempt_output") {
        return v.ref.runId === ref.runId && v.ref.operationId === ref.operationId
          && v.ref.attemptId === ref.attemptId && v.ref.blobId === ref.blobId;
      }
      if (v.ref.kind === "operation_output" && ref.kind === "operation_output") {
        return v.ref.runId === ref.runId && v.ref.operationId === ref.operationId && v.ref.blobId === ref.blobId;
      }
      return false;
    });
    if (matchedVersion) return { asset: entry.asset, version: matchedVersion };
  }
  return null;
}

function requireVerifiedMediaBlob(
  db: AgentDatabase,
  blobs: ProductionBlobs | undefined,
  ownerId: string,
  blobId: string,
  expectedDigest?: string | null,
): BlobRow & { mime_type: MediaContent["mimeType"] } {
  const row = db.prepare("SELECT * FROM production_blobs WHERE id=? AND owner_id=?")
    .get(blobId, ownerId) as BlobRow | undefined;
  if (!row) throw new AgentError("NOT_FOUND", "没有找到这件作品库素材。");
  if (row.purged_at) throw new AgentError("INVALID_INPUT", "所选素材已被清理或归档，当前不可用。");
  if (expectedDigest && row.digest !== expectedDigest) {
    throw new AgentError("INVALID_INPUT", "所选素材内容摘要与记录不一致，无法引用。");
  }
  if (!isReusableMediaMime(row.mime_type)) {
    throw new AgentError("INVALID_INPUT", "所选素材不是可复用的音视频或图片文件。");
  }
  if (blobs) {
    try {
      blobs.verify(row);
    } catch {
      throw new AgentError("INVALID_INPUT", "所选素材文件已缺失或不可读，当前不可用。");
    }
  }
  return row as BlobRow & { mime_type: MediaContent["mimeType"] };
}

/**
 * 服务端入口严格重核作品库「素材」引用：校验 owner 归属、来源真实性、版本/尝试存在、未清理且物理文件完整，
 * 并返回可物化进目标会话的只读媒体内容；绝不放宽既有定稿成片（sourceVideo）引用校验。
 */
export function verifyLibraryAssetSelection(
  db: AgentDatabase,
  blobs: ProductionBlobs | undefined,
  ownerId: string,
  ref: LibraryAssetRef,
): { kind: LibraryAssetMediaKind; title: string; content: ArtifactRevision["content"] } {
  if (ref.kind === "artifact_revision") {
    const artifact = getArtifactRow(db, ownerId, ref.artifactId);
    if (!artifact) throw new AgentError("NOT_FOUND", "没有找到这件作品库素材。");
    const revision = getRevisionRow(db, ref.artifactId, ref.revisionId);
    if (!revision) throw new AgentError("NOT_FOUND", "没有找到所选素材版本。");
    const originKind = db.prepare("SELECT origin_kind FROM artifact_revisions WHERE id=?").pluck().get(ref.revisionId) as string | undefined;
    if (originKind === "library_import") {
      throw new AgentError("INVALID_INPUT", "请从素材的原始版本选择引用，不能嵌套引用二次导入副本。");
    }
    const content = safeParseJson<ArtifactRevision["content"]>(revision.content_json);
    if (!content || content.format !== "media") {
      throw new AgentError("INVALID_INPUT", "所选版本不是可复用的媒体素材。");
    }
    const blob = requireVerifiedMediaBlob(db, blobs, ownerId, content.blobId);
    if (blob.mime_type !== content.mimeType) {
      throw new AgentError("INVALID_INPUT", "所选素材版本与底层媒体文件类型不一致。");
    }
    const mediaKind = mediaKindForMime(blob.mime_type);
    if (!mediaKind) throw new AgentError("INVALID_INPUT", "所选素材不是可复用的媒体类型。");
    const sources = content.sources?.length ? content.sources : blobSources(db, blob.id);
    const safeUpload = content.upload
      ? (() => {
          const { previewBlobId, firstFrame, ...rest } = content.upload;
          const livePreview = liveSubBlobId(db, blobs, ownerId, previewBlobId);
          const liveFirstFrame = firstFrame && liveSubBlobId(db, blobs, ownerId, firstFrame.blobId)
            ? firstFrame
            : undefined;
          return {
            ...rest,
            ...(livePreview ? { previewBlobId: livePreview } : {}),
            ...(liveFirstFrame ? { firstFrame: liveFirstFrame } : {}),
          };
        })()
      : undefined;
    return {
      kind: mediaKind,
      title: `${artifact.title}（素材 v${revision.revision_number}）`.slice(0, 200),
      content: {
        format: "media",
        blobId: blob.id,
        mimeType: blob.mime_type,
        durationMs: content.durationMs ?? blob.duration_ms,
        ...(sources.length ? { sources } : {}),
        ...(content.dub ? { dub: content.dub } : {}),
        ...(safeUpload ? { upload: safeUpload } : {}),
      },
    };
  }

  if (ref.kind === "attempt_output") {
    const row = db.prepare(`
      SELECT
        ao.blob_id,
        ao.digest AS output_digest,
        ao.detail AS output_detail,
        ao.exit_kind,
        a.state AS attempt_state,
        a.ordinal,
        o.spec_json AS op_spec_json,
        r.owner_id,
        r.title AS run_title,
        snap.spec_json AS snapshot_spec_json
      FROM production_attempt_outputs ao
      JOIN production_attempts a ON a.id = ao.attempt_id
      JOIN production_operations o ON o.run_id = a.run_id AND o.id = a.operation_id
      JOIN production_runs r ON r.id = a.run_id
      LEFT JOIN production_snapshots snap ON snap.id = r.snapshot_id
      WHERE ao.attempt_id = ? AND a.run_id = ? AND a.operation_id = ?
    `).get(ref.attemptId, ref.runId, ref.operationId) as {
      blob_id: string | null;
      output_digest: string | null;
      output_detail: string | null;
      exit_kind: string | null;
      attempt_state: string;
      ordinal: number;
      op_spec_json: string;
      run_title: string;
      owner_id: string;
      snapshot_spec_json: string | null;
    } | undefined;
    if (!row || row.owner_id !== ownerId) {
      throw new AgentError("NOT_FOUND", "没有找到这件原片尝试产出。");
    }
    const matchedPrimary = row.blob_id === ref.blobId;
    const matchedAdditional = matchedPrimary
      ? null
      : (parseAttemptAdditionalOutputs(row.output_detail).find(item => item.blobId === ref.blobId) ?? null);
    if (!matchedPrimary && !matchedAdditional) {
      throw new AgentError("NOT_FOUND", "没有找到这件原片尝试产出。");
    }
    if ((row.exit_kind && row.exit_kind !== "completed") || row.attempt_state === "failed" || row.attempt_state === "cancelled") {
      throw new AgentError("INVALID_INPUT", "该尝试产出未成功完成，不能作为素材引用。");
    }
    const opMeta = parseOpMeta(row.op_spec_json, row.snapshot_spec_json, ref.operationId);
    if (!opMeta.kind || !EXTERNAL_OP_KINDS.has(opMeta.kind)) {
      throw new AgentError("INVALID_INPUT", "该操作产出不属于可复用的原始生成媒体。");
    }
    const blob = requireVerifiedMediaBlob(
      db,
      blobs,
      ownerId,
      ref.blobId,
      matchedAdditional ? matchedAdditional.digest : row.output_digest,
    );
    const mediaKind = mediaKindForMime(blob.mime_type);
    if (!mediaKind) throw new AgentError("INVALID_INPUT", "所选尝试产出不是可复用的媒体类型。");
    const sources = blobSources(db, blob.id);
    const baseTitle = row.run_title?.trim() || "原片产出";
    return {
      kind: mediaKind,
      title: matchedAdditional
        ? `${baseTitle} · 候选 #${matchedAdditional.ordinal}（素材引用）`.slice(0, 200)
        : `${baseTitle} · 尝试 #${row.ordinal}（素材引用）`.slice(0, 200),
      content: {
        format: "media",
        blobId: blob.id,
        mimeType: blob.mime_type,
        durationMs: matchedAdditional?.durationMs ?? blob.duration_ms,
        ...(sources.length ? { sources } : {}),
      },
    };
  }

  // ref.kind === "operation_output"
  const opRow = db.prepare(`
    SELECT
      o.state,
      o.spec_json AS op_spec_json,
      o.output_blob_id,
      r.owner_id,
      r.title AS run_title,
      snap.spec_json AS snapshot_spec_json
    FROM production_operations o
    JOIN production_runs r ON r.id = o.run_id
    LEFT JOIN production_snapshots snap ON snap.id = r.snapshot_id
    WHERE o.run_id = ? AND o.id = ? AND o.output_blob_id = ?
  `).get(ref.runId, ref.operationId, ref.blobId) as {
    state: string;
    op_spec_json: string;
    output_blob_id: string | null;
    owner_id: string;
    run_title: string;
    snapshot_spec_json: string | null;
  } | undefined;
  if (!opRow || opRow.owner_id !== ownerId || !opRow.output_blob_id) {
    throw new AgentError("NOT_FOUND", "没有找到这件原片产出。");
  }
  if (opRow.state !== "succeeded") {
    throw new AgentError("INVALID_INPUT", "该操作产出尚未成功完成，不能作为素材引用。");
  }
  const opMeta = parseOpMeta(opRow.op_spec_json, opRow.snapshot_spec_json, ref.operationId);
  if (!opMeta.kind || !EXTERNAL_OP_KINDS.has(opMeta.kind)) {
    throw new AgentError("INVALID_INPUT", "该操作产出不属于可复用的原始生成媒体。");
  }
  const blob = requireVerifiedMediaBlob(db, blobs, ownerId, opRow.output_blob_id);
  const mediaKind = mediaKindForMime(blob.mime_type);
  if (!mediaKind) throw new AgentError("INVALID_INPUT", "所选操作产出不是可复用的媒体类型。");
  const sources = blobSources(db, blob.id);
  const baseTitle = opRow.run_title?.trim() || "原片产出";
  return {
    kind: mediaKind,
    title: `${baseTitle} · ${ref.operationId}（素材引用）`.slice(0, 200),
    content: {
      format: "media",
      blobId: blob.id,
      mimeType: blob.mime_type,
      durationMs: blob.duration_ms,
      ...(sources.length ? { sources } : {}),
    },
  };
}
