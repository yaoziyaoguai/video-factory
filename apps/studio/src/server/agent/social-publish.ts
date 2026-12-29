import { createHash, randomBytes } from "node:crypto";
import { revisionFileName } from "../../shared/agent/download-name.js";
import type {
  ContentSource,
  CreateSocialPublishDispatchInput,
  CreationBinding,
  DomesticVideoPlatform,
  MediaContent,
  RevisionRef,
  SaveSocialPublishDraftInput,
  SocialPublishDispatch,
  SocialPublishDispatchTarget,
  SocialPublishDispatchTargetStatus,
  SocialPublishDraft,
  SocialPublishMode,
  SocialPublishPlatformCopy,
  SocialPublishTicketDispatchResponse,
  SocialPublishView,
  SubtitleCue,
  UpdateSocialPublishReceiptInput,
} from "../../shared/agent/generated/contracts.js";
import {
  ALLOWED_BILIBILI_TIDS,
  DOMESTIC_PLATFORM_ORDER,
  DOMESTIC_PLATFORM_SPECS,
  WEIXIN_CHANNELS_TITLE_PATTERN,
  countChars,
  isValidTopicTag,
  normalizeWeixinChannelsShortTitle,
  sanitizeTopicTag,
  sliceChars,
  validateScheduledPublishAt,
  validateSocialPublishPlatforms,
} from "../../shared/agent/social-publish-rules.js";
import {
  getArtifactRow,
  getRevisionRow,
  rowToArtifactRevision,
  type ArtifactRevisionRow,
  type ArtifactRow,
} from "./artifact-store.js";
import { getWorkRow, parseCreationState } from "./creative-work.js";
import { stmt, type AgentDatabase } from "./db.js";
import { AgentError } from "./errors.js";
import { extractVideoFrames, InvalidVideoFile } from "./media-probe.js";
import type { BlobRow, ProductionBlobs } from "./production-blobs.js";
import { frozenSubtitleCues } from "./remix.js";
import { canonicalJson, digestOf, newAgentId, type AgentClock } from "./util.js";
import { validatorFor } from "./validate.js";

export const DOMESTIC_CREATOR_ORIGINS = new Set([
  "https://creator.douyin.com",
  "https://channels.weixin.qq.com",
  "https://creator.xiaohongshu.com",
  "https://member.bilibili.com",
  "https://cp.kuaishou.com",
]);

const BROWSER_EXTENSION_ORIGIN_PATTERN = /^(?:chrome|moz)-extension:\/\/[a-z0-9-]+$/i;

/**
 * 判断短效签名媒体票据请求是否来自受信任的创作者后台、浏览器扩展或当前工作台。
 * 无 Origin 头（直接流读取或扩展后台特权读取）放行，未知第三方网页或含路径/非法字符的伪造扩展 Origin 拒绝。
 */
export function isAllowedSocialPublishTicketOrigin(
  origin: string | undefined,
  uiOrigin: string,
): boolean {
  if (!origin) return true;
  if (origin === uiOrigin) return true;
  if (BROWSER_EXTENSION_ORIGIN_PATTERN.test(origin)) return true;
  return DOMESTIC_CREATOR_ORIGINS.has(origin);
}

export interface SocialPublishContext {
  db: AgentDatabase;
  blobs: ProductionBlobs | undefined;
  clock: AgentClock;
  posterCache?: Map<string, Buffer>;
}

export interface ResolvedTicketVideo {
  blob: BlobRow & { path: string };
  fileName: string;
  mimeType: string;
}

export const SOCIAL_PUBLISH_TICKET_TTL_MS = 15 * 60 * 1000;
export const SOCIAL_PUBLISH_LARGE_TICKET_TTL_MS = 60 * 60 * 1000;
export const SOCIAL_PUBLISH_LARGE_VIDEO_THRESHOLD_BYTES = 128 * 1024 * 1024;
const COMMAND_RECEIPT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const DISPATCH_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const DISPATCH_RATE_LIMIT_MAX = 10;
const RECENT_DISPATCH_LIMIT = 10;
const TICKET_PATTERN = /^tkt_[A-Za-z0-9_-]{24,256}$/;
const VIDEO_MIME_PATTERN = /^video\/[a-z0-9.+-]+$/;
const MEDIA_EXT_STRIP_RE = /\.(mp4|mov|webm|mkv|avi|m4v)$/iu;
const SEALED_VALUE_PREFIX = "enc:v1:";
const EXPIRED_TICKET_PLACEHOLDER = "expired";
const TICKET_URL_SCRUB_RE = /(\/api\/agent\/v1\/social-publish\/tickets\/)[^/]+(\/(?:video|poster|dispatch|receipts))/g;

/** 128 MiB 以上的大视频按 60 分钟签发短效票据，避免多平台串行上传中途过期；常规视频保持 15 分钟。 */
export function resolveSocialPublishTicketTtlMs(sizeBytes: number): number {
  return sizeBytes > SOCIAL_PUBLISH_LARGE_VIDEO_THRESHOLD_BYTES
    ? SOCIAL_PUBLISH_LARGE_TICKET_TTL_MS
    : SOCIAL_PUBLISH_TICKET_TTL_MS;
}

// 显式 Bearer 形式凭据（兼容 "Bearer: eyJ..." / "Bearer=..." / "Bearer ..."）。
const SENSITIVE_BEARER_RE =
  /(?<![A-Za-z0-9_-])(?:authorization\s*[:=：]\s*)?Bearer\s*[:=：]?\s+[A-Za-z0-9._~+/-]{8,}=*/gi;

// 带引号的键值对凭据（整体脱敏引号内含空格的口令，如 token: "abc def"）。
const SENSITIVE_QUOTED_KV_RE =
  /(?:(?<![A-Za-z0-9_])(?:api[_-]?key|access[_-]?key|access[_-]?token|secret[_-]?key|secret|token|password|passwd)|(?:密钥|口令|密码))\s*[:=：]\s*(?:"[^"\r\n]+"|'[^'\r\n]+'|`[^`\r\n]+`)/gi;

// 显式无引号键值形式凭据与中英文口令（停在常见中英文标点与空白前）。
const SENSITIVE_KV_SECRET_RE =
  /(?:(?<![A-Za-z0-9_])(?:api[_-]?key|access[_-]?key|access[_-]?token|secret[_-]?key|secret|password|passwd)|(?:密钥|口令|密码))\s*[:=：]\s*[^\s,;'"`，。！？；）】》]+/gi;

// 无引号 token 键值：单独处理，避免误伤 "Token: 128k上下文长度" 等大模型用量描述。
const SENSITIVE_UNQUOTED_TOKEN_KV_RE =
  /(?<![A-Za-z0-9_])token\s*[:=：]\s*([^\s,;'"`，。！？；）】》]+)/gi;

// 区分 LLM 上下文/计费语境中的 Token 数量说明（如 "128k上下文长度"、"4096个"、"500字"、"2M"）与真实令牌。
const BENIGN_TOKEN_COUNT_RE = /^\d+(?:\.\d+)?(?:[kKmMbB]|[万亿千百])?(?:[\p{Script=Han}]+|tokens?)?$/u;
const PURE_NUMBER_MAX_LEN = 7;

function isBenignTokenCount(value: string): boolean {
  if (/[\p{Script=Han}]/u.test(value)) {
    return /^\d+(?:\.\d+)?(?:[kKmMbB]|[万亿千百])?[\p{Script=Han}]/u.test(value);
  }
  if (/^\d+$/.test(value)) {
    return value.length <= PURE_NUMBER_MAX_LEN;
  }
  return BENIGN_TOKEN_COUNT_RE.test(value) && /^(?:\d+(?:\.\d+)?)(?:[kKmMbB]|tokens?)$/u.test(value);
}

// 词边界分隔的高熵凭据令牌（区分大小写，避免误伤 desk-organizer、risk-management、Task-Scheduler教程 等正常连字符词组）。
const SENSITIVE_TOKEN_SECRET_RE =
  /(?<![A-Za-z0-9_-])(?:sk-[A-Za-z0-9_-]{16,}|[pr]k_[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])|AKIA[0-9A-Z]{16}(?![A-Za-z0-9_]))/g;

export function redactSensitiveSecrets(raw: string): string {
  return raw
    .replace(SENSITIVE_BEARER_RE, " ")
    .replace(SENSITIVE_QUOTED_KV_RE, " ")
    .replace(SENSITIVE_KV_SECRET_RE, " ")
    .replace(SENSITIVE_UNQUOTED_TOKEN_KV_RE, (full, value: string) =>
      isBenignTokenCount(value) ? full : " ",
    )
    .replace(SENSITIVE_TOKEN_SECRET_RE, " ");
}

export function hashSocialPublishTicket(rawTicket: string): string {
  return createHash("sha256").update(rawTicket).digest("hex");
}

const MAX_POSTER_CACHE_ENTRIES = 64;
const MAX_CONCURRENT_POSTER_EXTRACTIONS = 2;

interface PosterExtractionCoordinator {
  pending: Map<string, Promise<Buffer>>;
  active: number;
  waiters: Array<() => void>;
}

const posterCoordinators = new WeakMap<Map<string, Buffer>, PosterExtractionCoordinator>();

function getPosterCoordinator(cache: Map<string, Buffer>): PosterExtractionCoordinator {
  let coord = posterCoordinators.get(cache);
  if (!coord) {
    coord = { pending: new Map(), active: 0, waiters: [] };
    posterCoordinators.set(cache, coord);
  }
  return coord;
}

async function withPosterSemaphore<T>(coord: PosterExtractionCoordinator, task: () => Promise<T>): Promise<T> {
  if (coord.active >= MAX_CONCURRENT_POSTER_EXTRACTIONS) {
    await new Promise<void>(resolve => {
      coord.waiters.push(resolve);
    });
  }
  coord.active += 1;
  try {
    return await task();
  } finally {
    coord.active -= 1;
    const next = coord.waiters.shift();
    if (next) next();
  }
}

const PROGRESS_STATUS_RANK: Record<Exclude<SocialPublishDispatchTargetStatus, "failed">, number> = {
  pending: 0,
  opened: 1,
  uploading: 2,
  prefilled: 3,
  submitted: 4,
};

/**
 * 回执状态机单调保护：
 * - 一旦平台已 `submitted`，迟到的任何旧状态或 `failed` 均不得将其覆盖回退；
 * - `failed` 可从除 `submitted` 外的任意未提交态转入；
 * - 其余正向阶段按 `pending(0) -> opened(1) -> uploading(2) -> prefilled(3) -> submitted(4)` 单调前进，拒绝乱序倒退。
 */
function canTransitionReceiptStatus(
  current: SocialPublishDispatchTargetStatus,
  incoming: SocialPublishDispatchTargetStatus,
): boolean {
  if (current === "submitted") return false;
  if (incoming === "failed") return true;
  if (current === "failed") return incoming !== "pending";
  return PROGRESS_STATUS_RANK[incoming] >= PROGRESS_STATUS_RANK[current];
}

interface DraftRow {
  owner_id: string;
  artifact_id: string;
  revision_id: string;
  mode: SocialPublishMode;
  scheduled_publish_at: string | null;
  platforms_json: string;
  updated_at: string;
}

interface DispatchRow {
  dispatch_id: string;
  owner_id: string;
  artifact_id: string;
  revision_id: string;
  mode: SocialPublishMode;
  scheduled_publish_at: string | null;
  video_file_name: string;
  mime_type: string;
  size_bytes: number;
  video_ticket: string;
  ticket_expires_at: string;
  targets_json: string;
  created_at: string;
}

interface TicketRow {
  ticket: string;
  dispatch_id: string;
  owner_id: string;
  blob_id: string;
  kind: "video" | "poster";
  poster_at_ms: number | null;
  file_name: string;
  mime_type: string;
  expires_at: string;
  created_at: string;
}

interface ResolvedVideoRevision {
  artifact: ArtifactRow;
  revisionRow: ArtifactRevisionRow;
  content: MediaContent;
  creationBinding: CreationBinding | null;
  blob: BlobRow;
  mimeType: string;
  sizeBytes: number;
  durationMs: number | null;
  width: number | null;
  height: number | null;
  finalized: boolean;
  workId: string | null;
  videoTitle: string;
}

interface ExtractedVideoMaterial {
  videoTitle: string;
  cues: SubtitleCue[];
  scriptLines: string[];
  timelineLines: string[];
  tags: string[];
  bilibiliTid: number;
}

function nowFacts(clock: AgentClock): { nowIso: string; nowMs: number } {
  const nowIso = clock();
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) {
    throw new Error(`Invalid AgentClock timestamp: ${String(nowIso)}`);
  }
  return { nowIso, nowMs };
}

function generateMediaTicket(): string {
  return `tkt_${randomBytes(24).toString("base64url")}`;
}

function openStoredSecret(db: AgentDatabase, value: string): string {
  if (!value.startsWith(SEALED_VALUE_PREFIX)) return value;
  return stmt(db, "SELECT frame_open(?)").pluck().get(value) as string;
}

function sealStoredSecret(db: AgentDatabase, value: string): string {
  return stmt(db, "SELECT frame_seal(?)").pluck().get(value) as string;
}

function scrubTicketUrlInString(url: string): string {
  return url.replace(TICKET_URL_SCRUB_RE, `$1${EXPIRED_TICKET_PLACEHOLDER}$2`);
}

export function resolveVideoDurationMs(revisionDurationMs: unknown, blobDurationMs: unknown): number | null {
  const rawDuration = revisionDurationMs ?? blobDurationMs ?? null;
  return typeof rawDuration === "number"
    && Number.isSafeInteger(rawDuration)
    && rawDuration >= 0
    && rawDuration <= 86_400_000
    ? rawDuration
    : null;
}

function checkSocialCommandReceipt<T>(
  db: AgentDatabase,
  ownerId: string,
  scopeKey: string,
  commandId: string,
  requestDigest: string,
): T | null {
  const row = stmt(
    db,
    `SELECT request_digest, response_json
     FROM social_publish_command_receipts
     WHERE owner_id = ? AND scope_key = ? AND command_id = ?`,
  ).get(ownerId, scopeKey, commandId) as
    | { request_digest: string; response_json: string }
    | undefined;
  if (!row) return null;
  if (row.request_digest !== requestDigest) {
    throw new AgentError("IDEMPOTENCY_CONFLICT", "同一命令 ID 已绑定不同请求内容。");
  }
  return JSON.parse(openStoredSecret(db, row.response_json)) as T;
}

function storeSocialCommandReceipt(
  db: AgentDatabase,
  nowIso: string,
  ownerId: string,
  scopeKey: string,
  commandId: string,
  requestDigest: string,
  response: unknown,
): void {
  stmt(
    db,
    `INSERT INTO social_publish_command_receipts(
       owner_id, scope_key, command_id, request_digest, response_json, created_at
     ) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(ownerId, scopeKey, commandId, requestDigest, sealStoredSecret(db, canonicalJson(response)), nowIso);
}

function assertContractShape<T>(schemaName: string, value: T): T {
  const verdict = validatorFor(schemaName)(value);
  if (!verdict.ok) {
    throw new AgentError("TEMPORARILY_UNAVAILABLE", `国内分发响应契约校验失败（${schemaName}）：${verdict.message}`);
  }
  return value;
}

function sanitizeLine(raw: string): string {
  return redactSensitiveSecrets(raw)
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function validDimensionPair(width: unknown, height: unknown): { width: number; height: number } | null {
  if (
    typeof width === "number"
    && typeof height === "number"
    && Number.isSafeInteger(width)
    && Number.isSafeInteger(height)
    && width >= 1
    && width <= 16384
    && height >= 1
    && height <= 16384
  ) {
    return { width, height };
  }
  return null;
}

function resolveVideoDimensions(
  db: AgentDatabase,
  ownerId: string,
  revisionRow: ArtifactRevisionRow,
  content: MediaContent,
  blobId: string,
): { width: number | null; height: number | null } {
  const fromUpload =
    validDimensionPair(content.upload?.width, content.upload?.height)
    ?? validDimensionPair(content.upload?.firstFrame?.width, content.upload?.firstFrame?.height);
  if (fromUpload) return fromUpload;

  if (revisionRow.run_id) {
    const opRow = stmt(
      db,
      `SELECT o.spec_json
       FROM production_operations o
       JOIN production_runs r ON r.id = o.run_id
       WHERE r.id = ? AND r.owner_id = ?
         AND (o.output_revision_id = ? OR o.output_blob_id = ?)
       LIMIT 1`,
    ).get(revisionRow.run_id, ownerId, revisionRow.id, blobId) as { spec_json: string } | undefined;
    if (opRow?.spec_json) {
      try {
        const spec = JSON.parse(opRow.spec_json) as {
          parameters?: { width?: unknown; height?: unknown; resolution?: unknown };
        };
        const fromRender = validDimensionPair(spec.parameters?.width, spec.parameters?.height);
        if (fromRender) return fromRender;
        if (typeof spec.parameters?.resolution === "string") {
          const match = /^(\d{2,5})x(\d{2,5})$/i.exec(spec.parameters.resolution.trim());
          if (match) {
            const parsed = validDimensionPair(Number(match[1]), Number(match[2]));
            if (parsed) return parsed;
          }
        }
      } catch {
        // 忽略损坏的历史运行参数快照，保持无猜测返回 null。
      }
    }
  }

  const candidateRow = stmt(
    db,
    `SELECT metadata_json FROM material_candidates
     WHERE owner_id = ? AND imported_blob_id = ?
     ORDER BY created_at DESC LIMIT 1`,
  ).get(ownerId, blobId) as { metadata_json: string } | undefined;
  if (candidateRow?.metadata_json) {
    try {
      const meta = JSON.parse(candidateRow.metadata_json) as { width?: unknown; height?: unknown };
      const fromStock = validDimensionPair(meta.width, meta.height);
      if (fromStock) return fromStock;
    } catch {
      // 忽略无法解析的候选元数据。
    }
  }

  return { width: null, height: null };
}

function isVideoRevisionFinalized(
  db: AgentDatabase,
  ownerId: string,
  artifactId: string,
  revisionId: string,
): boolean {
  const row = stmt(
    db,
    `SELECT 1 FROM (
       SELECT 1 FROM work_review_confirmations
       WHERE owner_id = ?
         AND action = 'finalize_video'
         AND json_extract(subject_json, '$.artifactId') = ?
         AND json_extract(subject_json, '$.revisionId') = ?
       UNION ALL
       SELECT 1 FROM work_stage_confirmations
       WHERE owner_id = ?
         AND action = 'finalize_video'
         AND json_extract(subject_json, '$.artifactId') = ?
         AND json_extract(subject_json, '$.revisionId') = ?
     ) LIMIT 1`,
  ).get(ownerId, artifactId, revisionId, ownerId, artifactId, revisionId);
  return Boolean(row);
}

function resolveBlobForVideoRevision(
  ctx: SocialPublishContext,
  ownerId: string,
  blobId: string,
  requirePhysicalVerify: boolean,
): BlobRow {
  if (ctx.blobs) {
    const blob = ctx.blobs.get(ownerId, blobId);
    if (requirePhysicalVerify) {
      ctx.blobs.verify(blob);
    }
    return blob;
  }
  if (requirePhysicalVerify) {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "媒体存储未配置，无法校验或读取视频文件。");
  }
  const row = stmt(ctx.db, "SELECT * FROM production_blobs WHERE id = ? AND owner_id = ?").get(blobId, ownerId) as
    | BlobRow
    | undefined;
  if (!row) throw new AgentError("NOT_FOUND", "没有找到这个媒体对象。");
  if (row.purged_at) throw new AgentError("MEDIA_ARCHIVED", "这份历史草稿的媒体已归档。");
  return row;
}

function resolveVideoTitle(
  db: AgentDatabase,
  ownerId: string,
  artifact: ArtifactRow,
  revisionRow: ArtifactRevisionRow,
  content: MediaContent,
): { workId: string | null; videoTitle: string } {
  let workId = artifact.work_id;
  if (!workId && revisionRow.run_id) {
    const runWork = stmt(db, "SELECT work_id FROM production_runs WHERE id = ? AND owner_id = ?").get(
      revisionRow.run_id,
      ownerId,
    ) as { work_id: string | null } | undefined;
    workId = runWork?.work_id ?? null;
  }

  const work = workId ? getWorkRow(db, ownerId, workId) : undefined;
  const candidates = [
    work?.title ?? "",
    artifact.title,
    content.upload?.fileName ? content.upload.fileName.replace(MEDIA_EXT_STRIP_RE, "") : "",
  ];
  for (const raw of candidates) {
    const cleaned = sanitizeLine(raw);
    if (cleaned && cleaned !== "新的会话") {
      let clamped = sliceChars(cleaned, 120).trim();
      while (clamped.length > 200) clamped = sliceChars(clamped, countChars(clamped) - 1).trim();
      if (clamped) return { workId, videoTitle: clamped };
    }
  }
  return { workId, videoTitle: "精彩视频成片" };
}

function resolveVideoRevisionContext(
  ctx: SocialPublishContext,
  ownerId: string,
  artifactId: string,
  revisionId: string,
  options: { requirePhysicalVerify: boolean },
): ResolvedVideoRevision {
  const artifact = getArtifactRow(ctx.db, ownerId, artifactId);
  const revisionRow = artifact ? getRevisionRow(ctx.db, artifactId, revisionId) : undefined;
  if (!artifact || !revisionRow) {
    throw new AgentError("NOT_FOUND", "没有找到要分发的视频产物或修订。");
  }

  const revision = rowToArtifactRevision(revisionRow);
  if (revision.content.format !== "media") {
    throw new AgentError("INVALID_INPUT", "仅支持对视频媒体修订配置国内多平台分发。");
  }
  const mimeType = revision.content.mimeType.split(";", 1)[0]!.trim().toLowerCase();
  if (!mimeType.startsWith("video/") || !VIDEO_MIME_PATTERN.test(mimeType)) {
    throw new AgentError("INVALID_INPUT", "仅支持对视频媒体修订配置国内多平台分发。");
  }

  const blob = resolveBlobForVideoRevision(
    ctx,
    ownerId,
    revision.content.blobId,
    options.requirePhysicalVerify || Boolean(ctx.blobs),
  );
  if (!Number.isSafeInteger(blob.size_bytes) || blob.size_bytes < 1) {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "视频文件大小异常，无法用于外发投递。");
  }

  const durationMs = resolveVideoDurationMs(revision.content.durationMs, blob.duration_ms);
  const { width, height } = resolveVideoDimensions(ctx.db, ownerId, revisionRow, revision.content, blob.id);
  const finalized = isVideoRevisionFinalized(ctx.db, ownerId, artifactId, revisionId);
  const { workId, videoTitle } = resolveVideoTitle(ctx.db, ownerId, artifact, revisionRow, revision.content);

  return {
    artifact,
    revisionRow,
    content: revision.content,
    creationBinding: revision.creationBinding ?? null,
    blob,
    mimeType,
    sizeBytes: blob.size_bytes,
    durationMs,
    width,
    height,
    finalized,
    workId,
    videoTitle,
  };
}

// —— 本地 0 费用确定性素材提炼与五平台差异化文案合成 ——

function normalizeCues(rawCues: readonly SubtitleCue[]): SubtitleCue[] {
  const valid: SubtitleCue[] = [];
  for (const cue of rawCues) {
    if (!cue || typeof cue.text !== "string") continue;
    const text = sanitizeLine(cue.text);
    if (!text) continue;
    const startMs = typeof cue.startMs === "number" && Number.isFinite(cue.startMs) ? Math.max(0, Math.round(cue.startMs)) : 0;
    const endMs =
      typeof cue.endMs === "number" && Number.isFinite(cue.endMs)
        ? Math.max(startMs, Math.round(cue.endMs))
        : startMs;
    valid.push({ id: cue.id || `cue-${valid.length + 1}`, startMs, endMs, text });
  }
  return valid.sort((a, b) => a.startMs - b.startMs);
}

function readSubtitleTrackCues(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  ref: RevisionRef,
): SubtitleCue[] {
  const row = stmt(
    db,
    `SELECT r.content_json
     FROM artifact_revisions r
     JOIN artifacts a ON a.id = r.artifact_id
     WHERE a.owner_id = ? AND a.conversation_id = ? AND a.id = ? AND r.id = ?`,
  ).get(ownerId, conversationId, ref.artifactId, ref.revisionId) as { content_json: string } | undefined;
  if (!row) return [];
  try {
    const parsed = JSON.parse(row.content_json) as { format?: string; cues?: SubtitleCue[] };
    if (parsed.format === "subtitles" && Array.isArray(parsed.cues)) {
      return normalizeCues(parsed.cues);
    }
  } catch {
    // 忽略损坏 JSON。
  }
  return [];
}

function extractSubtitleCues(ctx: SocialPublishContext, ownerId: string, resolved: ResolvedVideoRevision): SubtitleCue[] {
  const { artifact, revisionRow, content } = resolved;

  if (content.subtitles && revisionRow.run_id && ctx.blobs) {
    try {
      const projected = frozenSubtitleCues(ctx.db, ctx.blobs, ownerId, revisionRow.run_id, revisionRow.id);
      const normalized = normalizeCues(projected);
      if (normalized.length > 0) return normalized;
    } catch {
      // 无完整渲染运行快照时回退直读关联字幕修订。
    }
  }

  if (content.subtitles) {
    const refs = [content.subtitles.track, ...(content.subtitles.otherTracks ?? [])];
    const direct = normalizeCues(
      refs.flatMap(ref => readSubtitleTrackCues(ctx.db, ownerId, artifact.conversation_id, ref)),
    );
    if (direct.length > 0) return direct;
  }

  // 仅读取显式指向当前视频产物与修订的字幕轨，禁止跨修订回退拉取其他版本的字幕。
  const linkedBySource = stmt(
    ctx.db,
    `SELECT r.content_json
     FROM artifact_revisions r
     JOIN artifacts a ON a.id = r.artifact_id
     WHERE a.owner_id = ?
       AND a.conversation_id = ?
       AND json_extract(r.content_json, '$.format') = 'subtitles'
       AND json_extract(r.content_json, '$.source.artifactId') = ?
       AND json_extract(r.content_json, '$.source.revisionId') = ?
     ORDER BY r.created_at DESC, r.revision_number DESC
     LIMIT 1`,
  ).get(ownerId, artifact.conversation_id, artifact.id, revisionRow.id) as { content_json: string } | undefined;
  if (linkedBySource) {
    try {
      const parsed = JSON.parse(linkedBySource.content_json) as { cues?: SubtitleCue[] };
      const cues = normalizeCues(parsed.cues ?? []);
      if (cues.length > 0) return cues;
    } catch {
      // 忽略异常字幕行。
    }
  }

  return [];
}

function stripMarkdownSyntax(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}|>|-|\*|\+|\d+\.)\s+/gm, "")
    .replace(/[*_~|]+/g, " ");
}

function extractSentencesFromText(raw: string, maxItems = 6): string[] {
  // 先脱敏再剥离 Markdown（防止下划线被替换为空格导致 api_key / sk_ 等键名漏匹配），剥离后再复检一次。
  const plain = redactSensitiveSecrets(stripMarkdownSyntax(redactSensitiveSecrets(raw)));
  const pieces = plain
    .split(/[\r\n。！？!?；;]+/u)
    .map(line => sanitizeLine(line))
    .filter(line => countChars(line) >= 4);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const piece of pieces) {
    const key = piece.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(sliceChars(piece, 60));
    if (out.length >= maxItems) break;
  }
  return out;
}

function readTextFromContentSource(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  source: ContentSource | null | undefined,
  options?: { onlyScriptArtifacts?: boolean },
): string[] {
  if (!source) return [];
  if (source.kind === "message_text") {
    return options?.onlyScriptArtifacts ? [] : extractSentencesFromText(source.text, 4);
  }
  const row = stmt(
    db,
    options?.onlyScriptArtifacts
      ? `SELECT r.content_json
         FROM artifact_revisions r
         JOIN artifacts a ON a.id = r.artifact_id
         WHERE a.owner_id = ? AND a.conversation_id = ? AND a.id = ? AND r.id = ? AND a.kind = 'script'`
      : `SELECT r.content_json
         FROM artifact_revisions r
         JOIN artifacts a ON a.id = r.artifact_id
         WHERE a.owner_id = ? AND a.conversation_id = ? AND a.id = ? AND r.id = ?`,
  ).get(ownerId, conversationId, source.artifactId, source.revisionId) as { content_json: string } | undefined;
  if (!row) return [];
  try {
    const parsed = JSON.parse(row.content_json) as {
      format?: string;
      markdown?: string;
      dub?: { text?: string };
    };
    if (parsed.format === "markdown" && typeof parsed.markdown === "string") {
      return extractSentencesFromText(parsed.markdown, 5);
    }
    if (parsed.format === "media" && typeof parsed.dub?.text === "string") {
      return extractSentencesFromText(parsed.dub.text, 5);
    }
  } catch {
    // 忽略异常文稿。
  }
  return [];
}

function extractAssociatedScriptLines(
  ctx: SocialPublishContext,
  ownerId: string,
  resolved: ResolvedVideoRevision,
): string[] {
  const { artifact, content, creationBinding, workId } = resolved;
  const collected: string[] = [];
  const seen = new Set<string>();
  const pushLines = (lines: readonly string[]) => {
    for (const line of lines) {
      const clean = sanitizeLine(line);
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      collected.push(clean);
    }
  };

  if (typeof content.dub?.text === "string" && content.dub.text.trim()) {
    pushLines(extractSentencesFromText(content.dub.text, 4));
  }

  if (creationBinding) {
    for (const ri of creationBinding.reviewInputs ?? []) {
      pushLines(readTextFromContentSource(ctx.db, ownerId, artifact.conversation_id, ri.source));
      if (collected.length >= 6) break;
    }
    for (const src of creationBinding.inputSources ?? []) {
      if (collected.length >= 6) break;
      pushLines(readTextFromContentSource(ctx.db, ownerId, artifact.conversation_id, src));
    }
  }

  // 仅从同一作品下已明确认可（approved）的 script 修订补充要点，禁止拉取未认可草稿或 prompt 产物。
  if (collected.length < 4 && workId) {
    const work = getWorkRow(ctx.db, ownerId, workId);
    if (work && work.conversation_id === artifact.conversation_id) {
      const state = parseCreationState(work);
      for (const group of state.groups) {
        for (const item of group.items) {
          if (item.role !== "content" || !item.approved) continue;
          pushLines(
            readTextFromContentSource(ctx.db, ownerId, artifact.conversation_id, item.approved, {
              onlyScriptArtifacts: true,
            }),
          );
          if (collected.length >= 6) break;
        }
        if (collected.length >= 6) break;
      }
    }
  }

  return collected.slice(0, 6);
}

function formatTimestampMmSs(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function buildTimelineLines(cues: readonly SubtitleCue[]): string[] {
  if (cues.length === 0) return [];
  const maxChapters = 5;
  const chosen: SubtitleCue[] = [];
  if (cues.length <= maxChapters) {
    chosen.push(...cues);
  } else {
    for (let i = 0; i < maxChapters; i++) {
      const index = Math.min(cues.length - 1, Math.round((i * (cues.length - 1)) / (maxChapters - 1)));
      const candidate = cues[index]!;
      if (chosen.at(-1) !== candidate) chosen.push(candidate);
    }
  }

  const lines: string[] = [];
  const seenStampText = new Set<string>();
  for (const cue of chosen) {
    const stamp = formatTimestampMmSs(cue.startMs);
    const snippet = sliceChars(cue.text.replace(/[。！？!?，,；;：:]+$/u, "").trim() || cue.text, 26);
    const line = `${stamp} ${snippet}`;
    if (seenStampText.has(line)) continue;
    seenStampText.add(line);
    lines.push(line);
  }
  return lines;
}

const BILIBILI_KEYWORD_RULES: ReadonlyArray<{ tid: number; pattern: RegExp }> = [
  { tid: 230, pattern: /(?:人工智能|\bAI\b|\bAgent\b|大模型|代码|编程|软件|开发|开源|自动化|工作流|算法)/iu },
  { tid: 95, pattern: /(?:数码|芯片|手机|相机|镜头|电脑|显卡|硬件|开箱|评测)/iu },
  { tid: 201, pattern: /(?:科普|科学|原理|物理|天文|宇宙|实验|生物学|化学|为什么)/iu },
  { tid: 208, pattern: /(?:教程|校园|学习|考研|课程|备考|教学|入门指南)/iu },
  { tid: 228, pattern: /(?:人文|历史|古迹|博物馆|非遗|传统文化|朝代)/iu },
  { tid: 207, pattern: /(?:财经|商业|经济|创业|投资|金融|市场分析)/iu },
  { tid: 215, pattern: /(?:美食|咖啡|探店|食谱|烹饪|烘焙|料理|下午茶|茶饮)/iu },
  { tid: 250, pattern: /(?:旅行|旅游|缆车|风景|出行|徒步|自驾|航拍|漫步|山海|\bvlog\b)/iu },
  { tid: 183, pattern: /(?:影视剪辑|混剪|高燃剪辑|名场面)/iu },
  { tid: 182, pattern: /(?:影评|电影解说|影视杂谈|剧情解析)/iu },
  { tid: 130, pattern: /(?:音乐|\bMV\b|演奏|翻唱|编曲|纯音乐)/iu },
  { tid: 138, pattern: /(?:搞笑|段子|沙雕|整活|喜剧)/iu },
  { tid: 17, pattern: /(?:游戏|单机|实况|通关|攻略)/iu },
];

function inferBilibiliTid(corpus: string): number {
  for (const rule of BILIBILI_KEYWORD_RULES) {
    if (rule.pattern.test(corpus) && ALLOWED_BILIBILI_TIDS.has(rule.tid)) {
      return rule.tid;
    }
  }
  return 21;
}

const DOMAIN_TOPIC_SUGGESTIONS: ReadonlyArray<{ pattern: RegExp; tags: readonly string[] }> = [
  { pattern: /(?:人工智能|\bAI\b|大模型|\bAgent\b|代码|编程|软件)/iu, tags: ["AI创作", "效率工具", "科技数码"] },
  { pattern: /(?:科普|科学|原理|实验|为什么)/iu, tags: ["科学科普", "涨知识", "硬核科普"] },
  { pattern: /(?:美食|咖啡|探店|烹饪|烘焙|料理|茶)/iu, tags: ["美食记录", "日常美食", "探店分享"] },
  { pattern: /(?:旅行|旅游|缆车|风景|出行|航拍|徒步|自驾)/iu, tags: ["旅行风景", "出行记录", "治愈画面"] },
  { pattern: /(?:音乐|\bMV\b|演奏|翻唱)/iu, tags: ["音乐分享", "视听享受"] },
  { pattern: /(?:数码|手机|相机|评测|硬件)/iu, tags: ["数码科技", "好物体验"] },
];

const STOP_TAG_WORDS = new Set([
  "视频",
  "成片",
  "版本",
  "初稿",
  "修订",
  "草稿",
  "测试",
  "一下",
  "一个",
  "这个",
  "我们",
  "你们",
  "他们",
  "如何",
  "什么",
  "以及",
]);

function normalizeCandidateTag(raw: string): string | null {
  const stripped = raw
    .replace(/[#\r\n\t]+/g, "")
    .replace(/^[^\p{Script=Han}A-Za-z0-9]+|[^\p{Script=Han}A-Za-z0-9]+$/gu, "")
    .replace(/[^\p{Script=Han}A-Za-z0-9·\- ]+/gu, "")
    .replace(/\s+/g, "");
  const clean = sanitizeTopicTag(stripped, 14);
  const len = countChars(clean);
  if (len < 2 || len > 14 || !isValidTopicTag(clean, 14)) return null;
  if (/^\d+$/.test(clean)) return null;
  if (STOP_TAG_WORDS.has(clean)) return null;
  return clean;
}

function extractTopicTags(videoTitle: string, cues: readonly SubtitleCue[], scriptLines: readonly string[]): string[] {
  const tags: string[] = [];
  const seen = new Set<string>();
  const addTag = (raw: string) => {
    const clean = normalizeCandidateTag(raw);
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    tags.push(clean);
  };

  const fullCorpus = [
    videoTitle,
    ...cues.slice(0, 8).map(c => c.text),
    ...scriptLines.slice(0, 5),
  ].join(" ");

  for (const match of fullCorpus.matchAll(/#([\p{Script=Han}A-Za-z0-9]{2,14})/gu)) {
    if (match[1]) addTag(match[1]);
  }
  for (const match of videoTitle.matchAll(/[《【「『]([\p{Script=Han}A-Za-z0-9]{2,12})[》】」』]/gu)) {
    if (match[1]) addTag(match[1]);
  }

  const titleParts = videoTitle
    .split(/[\s，,。.!！?？;；:：、|｜/\\\-—_·()（）【】[\]《》"“”'‘’]+/u)
    .map(part => part.trim())
    .filter(Boolean);
  for (const part of titleParts) {
    const partLen = countChars(part);
    if (partLen >= 2 && partLen <= 10) {
      addTag(part);
    } else if (partLen > 10) {
      addTag(sliceChars(part, 8));
    }
  }

  for (const group of DOMAIN_TOPIC_SUGGESTIONS) {
    if (group.pattern.test(fullCorpus)) {
      for (const item of group.tags) addTag(item);
    }
  }

  const compactTitle = normalizeCandidateTag(sliceChars(videoTitle.replace(/\s+/g, ""), 8));
  if (compactTitle) addTag(compactTitle);

  for (const fallback of ["原创视频", "视频创作", "精彩分享", "生活记录"]) {
    if (tags.length >= 5) break;
    addTag(fallback);
  }

  return tags.slice(0, 5);
}

function clampPlatformTitle(raw: string, maxChars: number, fallback = "精彩视频分享"): string {
  const oneLine = sanitizeLine(raw);
  let out = sliceChars(oneLine, maxChars).trim();
  while (out.length > 80) {
    out = sliceChars(out, countChars(out) - 1).trim();
  }
  return out || fallback;
}

function clampPlatformDescription(raw: string, maxChars: number): string {
  const cleaned = redactSensitiveSecrets(raw)
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  let out = sliceChars(cleaned, maxChars).trim();
  while (out.length > 2000) {
    out = sliceChars(out, countChars(out) - 1).trim();
  }
  return out;
}

function extractVideoMaterial(
  ctx: SocialPublishContext,
  ownerId: string,
  resolved: ResolvedVideoRevision,
): ExtractedVideoMaterial {
  const cues = extractSubtitleCues(ctx, ownerId, resolved);
  const scriptLines = extractAssociatedScriptLines(ctx, ownerId, resolved);
  const timelineLines = buildTimelineLines(cues);
  const tags = extractTopicTags(resolved.videoTitle, cues, scriptLines);
  const corpus = [
    resolved.videoTitle,
    ...cues.slice(0, 10).map(c => c.text),
    ...scriptLines,
    ...tags,
  ].join(" ");
  const bilibiliTid = inferBilibiliTid(corpus);
  return {
    videoTitle: resolved.videoTitle,
    cues,
    scriptLines,
    timelineLines,
    tags,
    bilibiliTid,
  };
}

function buildGeneratedPlatforms(material: ExtractedVideoMaterial): SocialPublishDraft["platforms"] {
  const { videoTitle, cues, scriptLines, timelineLines, tags, bilibiliTid } = material;
  const leadLines = cues.length > 0
    ? cues.slice(0, 3).map(c => c.text)
    : scriptLines.slice(0, 3);
  const summaryLead = leadLines.join("，");

  // 1) 抖音：1..30 字钩子化标题，<= 3 个标签
  const rawDouyinTitle =
    countChars(videoTitle) <= 22 && !/[？?！!｜|：:]/.test(videoTitle)
      ? `${videoTitle}｜核心看点一次看懂`
      : videoTitle;
  const douyinTitle = clampPlatformTitle(rawDouyinTitle, DOMESTIC_PLATFORM_SPECS.douyin.titleMaxChars);
  const douyinDesc = clampPlatformDescription(
    summaryLead
      ? `${videoTitle}：${summaryLead}。看完欢迎留言讨论！`
      : `${videoTitle}，干货与亮点都在这支成片里，欢迎点赞收藏。`,
    300,
  );

  // 2) 微信视频号：经 normalizeWeixinChannelsShortTitle 严格生成 6..16 字合规短标题，<= 3 个标签
  let weixinTitle = normalizeWeixinChannelsShortTitle(videoTitle);
  if (
    countChars(weixinTitle) < 6
    || countChars(weixinTitle) > 16
    || weixinTitle.length > 80
    || !WEIXIN_CHANNELS_TITLE_PATTERN.test(weixinTitle)
  ) {
    weixinTitle = "精彩视频成片分享";
  }
  const weixinDesc = clampPlatformDescription(
    summaryLead
      ? `${videoTitle}\n${summaryLead}`
      : `${videoTitle}，真实记录分享，欢迎转发给身边的朋友。`,
    300,
  );

  // 3) 小红书：1..20 字标题，分段清晰，<= 5 个标签
  const xhsTitle = clampPlatformTitle(videoTitle, DOMESTIC_PLATFORM_SPECS.xiaohongshu.titleMaxChars);
  const xhsBullets = (leadLines.length > 0 ? leadLines : [`围绕「${videoTitle}」整理的核心画面与实录细节`])
    .slice(0, 3)
    .map(line => `・${sliceChars(line, 48)}`)
    .join("\n");
  const xhsDesc = clampPlatformDescription(
    `${videoTitle}\n\n本期重点：\n${xhsBullets}\n\n看完有启发欢迎点赞收藏，评论区聊聊你的想法～`,
    600,
  );

  // 4) B站：1..80 字标题，简介含要点与字幕时间轴章节，智能匹配 tid，至少 2 个合规标签
  const bilibiliTitle = clampPlatformTitle(videoTitle, DOMESTIC_PLATFORM_SPECS.bilibili.titleMaxChars);
  const bilibiliSummaryBlock = summaryLead
    ? `本期看点：${summaryLead}`
    : `本期视频分享「${videoTitle}」完整成片。`;
  const bilibiliTimelineBlock =
    timelineLines.length > 0
      ? `\n\n时间轴章节：\n${timelineLines.join("\n")}`
      : scriptLines.length > 0
        ? `\n\n内容要点：\n${scriptLines.slice(0, 4).map(line => `- ${sliceChars(line, 56)}`).join("\n")}`
        : "";
  const bilibiliDesc = clampPlatformDescription(
    `${bilibiliSummaryBlock}${bilibiliTimelineBlock}\n\n欢迎一键三连与弹幕交流！`,
    1500,
  );
  const bilibiliTags = tags.slice(0, Math.max(2, Math.min(5, tags.length)));

  // 5) 快手：标题 <= 30 字，描述 <= 300 字，标签 <= 4 个
  const kuaishouTitle = clampPlatformTitle(videoTitle, 30);
  const kuaishouDesc = clampPlatformDescription(
    summaryLead
      ? `${videoTitle}｜${summaryLead}`
      : `${videoTitle}，完整实录分享，双击关注不迷路！`,
    300,
  );

  const byPlatform: Record<DomesticVideoPlatform, SocialPublishPlatformCopy> = {
    douyin: {
      platform: "douyin",
      enabled: true,
      title: douyinTitle,
      description: douyinDesc,
      tags: tags.slice(0, 3),
      declareOriginal: true,
      bilibiliTid: null,
      posterAtMs: null,
    },
    weixin_channels: {
      platform: "weixin_channels",
      enabled: true,
      title: weixinTitle,
      description: weixinDesc,
      tags: tags.slice(0, 3),
      declareOriginal: true,
      bilibiliTid: null,
      posterAtMs: null,
    },
    xiaohongshu: {
      platform: "xiaohongshu",
      enabled: true,
      title: xhsTitle,
      description: xhsDesc,
      tags: tags.slice(0, 5),
      declareOriginal: true,
      bilibiliTid: null,
      posterAtMs: null,
    },
    bilibili: {
      platform: "bilibili",
      enabled: true,
      title: bilibiliTitle,
      description: bilibiliDesc,
      tags: bilibiliTags,
      declareOriginal: true,
      bilibiliTid,
      posterAtMs: null,
    },
    kuaishou: {
      platform: "kuaishou",
      enabled: true,
      title: kuaishouTitle,
      description: kuaishouDesc,
      tags: tags.slice(0, 4),
      declareOriginal: true,
      bilibiliTid: null,
      posterAtMs: null,
    },
  };

  return DOMESTIC_PLATFORM_ORDER.map(platform => byPlatform[platform]) as SocialPublishDraft["platforms"];
}

function normalizePlatformCopies(
  platforms: readonly SocialPublishPlatformCopy[],
): SocialPublishDraft["platforms"] {
  return platforms.map(item => ({
    platform: item.platform,
    enabled: item.enabled,
    title: item.title.trim(),
    description: item.description.trim(),
    tags: item.tags.map(tag => tag.trim()),
    declareOriginal: item.declareOriginal,
    bilibiliTid: item.bilibiliTid,
    posterAtMs: item.posterAtMs,
  })) as SocialPublishDraft["platforms"];
}

function rowToDispatch(db: AgentDatabase, row: DispatchRow): SocialPublishDispatch {
  const videoTicket = openStoredSecret(db, row.video_ticket);
  const targetsJson = openStoredSecret(db, row.targets_json);
  return {
    dispatchId: row.dispatch_id,
    artifactId: row.artifact_id,
    revisionId: row.revision_id,
    mode: row.mode,
    scheduledPublishAt: row.scheduled_publish_at,
    videoUrl: `/api/agent/v1/social-publish/tickets/${videoTicket}/video`,
    videoFileName: row.video_file_name,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    ticketExpiresAt: row.ticket_expires_at,
    targets: JSON.parse(targetsJson) as SocialPublishDispatch["targets"],
    createdAt: row.created_at,
  };
}

function listRecentDispatches(
  db: AgentDatabase,
  ownerId: string,
  artifactId: string,
  revisionId: string,
): SocialPublishDispatch[] {
  const rows = stmt(
    db,
    `SELECT * FROM social_publish_dispatches
     WHERE owner_id = ? AND artifact_id = ? AND revision_id = ?
     ORDER BY created_at DESC, rowid DESC
     LIMIT ?`,
  ).all(ownerId, artifactId, revisionId, RECENT_DISPATCH_LIMIT) as DispatchRow[];
  const dispatches: SocialPublishDispatch[] = [];
  for (const row of rows) {
    try {
      const dispatch = rowToDispatch(db, row);
      const verdict = validatorFor("SocialPublishDispatch")(dispatch);
      if (!verdict.ok) {
        console.warn(
          `[social-publish] skipping invalid dispatch row dispatchId=${row.dispatch_id}: ${verdict.message}`,
        );
        continue;
      }
      dispatches.push(dispatch);
    } catch (error) {
      console.warn(
        `[social-publish] skipping corrupt dispatch row dispatchId=${row.dispatch_id}:`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  return dispatches;
}

/**
 * 周期清扫过期媒体票据、脱敏已过期投递单中的能力 URL，并回收超过 30 天的陈旧回执与终态历史投递单。
 */
export function sweepExpiredSocialPublishTickets(
  db: AgentDatabase,
  nowIso: string,
): {
  expiredTickets: number;
  scrubbedDispatches: number;
  prunedDispatches: number;
  prunedReceipts: number;
} {
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) {
    throw new Error(`Invalid timestamp for social publish sweep: ${String(nowIso)}`);
  }
  const retentionCutoffIso = new Date(nowMs - COMMAND_RECEIPT_RETENTION_MS).toISOString();

  const expiredTickets = stmt(
    db,
    "DELETE FROM social_publish_tickets WHERE expires_at <= ?",
  ).run(nowIso).changes;

  const expiredDispatches = stmt(
    db,
    `SELECT dispatch_id, video_ticket, targets_json
     FROM social_publish_dispatches
     WHERE ticket_expires_at <= ? AND video_ticket <> ?`,
  ).all(nowIso, EXPIRED_TICKET_PLACEHOLDER) as Array<{
    dispatch_id: string;
    video_ticket: string;
    targets_json: string;
  }>;

  let scrubbedDispatches = 0;
  const updateScrubbed = stmt(
    db,
    "UPDATE social_publish_dispatches SET video_ticket = ?, targets_json = ? WHERE dispatch_id = ?",
  );
  for (const row of expiredDispatches) {
    let nextTargetsJson = row.targets_json;
    try {
      const openedTargets = openStoredSecret(db, row.targets_json);
      const parsed = JSON.parse(openedTargets) as SocialPublishDispatchTarget[];
      if (Array.isArray(parsed)) {
        const scrubbedTargets = parsed.map(target => ({
          ...target,
          posterUrl:
            typeof target.posterUrl === "string"
              ? scrubTicketUrlInString(target.posterUrl)
              : target.posterUrl,
        }));
        nextTargetsJson = canonicalJson(scrubbedTargets);
      }
    } catch (error) {
      console.warn(
        `[social-publish] failed to scrub targets_json for expired dispatchId=${row.dispatch_id}:`,
        error instanceof Error ? error.message : String(error),
      );
    }
    updateScrubbed.run(EXPIRED_TICKET_PLACEHOLDER, nextTargetsJson, row.dispatch_id);
    scrubbedDispatches += 1;
  }

  const prunedReceipts = stmt(
    db,
    "DELETE FROM social_publish_command_receipts WHERE created_at <= ?",
  ).run(retentionCutoffIso).changes;

  // 票据仅 15 分钟有效；超过 30 天的历史投递单无论终态或停留在预填/打开状态一律回收。
  const prunedDispatches = stmt(
    db,
    `DELETE FROM social_publish_dispatches
     WHERE created_at <= ?
       AND ticket_expires_at <= ?
       AND NOT EXISTS (
         SELECT 1 FROM social_publish_tickets t WHERE t.dispatch_id = social_publish_dispatches.dispatch_id
       )`,
  ).run(retentionCutoffIso, nowIso).changes;

  return { expiredTickets, scrubbedDispatches, prunedDispatches, prunedReceipts };
}

function assembleDraftDto(
  resolved: ResolvedVideoRevision,
  draftState: {
    mode: SocialPublishMode;
    scheduledPublishAt: string | null;
    platforms: SocialPublishDraft["platforms"];
    updatedAt: string;
  },
): SocialPublishDraft {
  return {
    artifactId: resolved.artifact.id,
    revisionId: resolved.revisionRow.id,
    revisionNumber: resolved.revisionRow.revision_number,
    videoTitle: resolved.videoTitle,
    blobId: resolved.blob.id,
    mimeType: resolved.mimeType,
    sizeBytes: resolved.sizeBytes,
    durationMs: resolved.durationMs,
    width: resolved.width,
    height: resolved.height,
    finalized: resolved.finalized,
    mode: draftState.mode,
    scheduledPublishAt: draftState.scheduledPublishAt,
    platforms: draftState.platforms,
    updatedAt: draftState.updatedAt,
  };
}

export function getSocialPublishView(
  ctx: SocialPublishContext,
  ownerId: string,
  artifactId: string,
  revisionId: string,
): SocialPublishView {
  const resolved = resolveVideoRevisionContext(ctx, ownerId, artifactId, revisionId, {
    requirePhysicalVerify: false,
  });
  const saved = stmt(
    ctx.db,
    `SELECT * FROM social_publish_drafts
     WHERE owner_id = ? AND artifact_id = ? AND revision_id = ?`,
  ).get(ownerId, artifactId, revisionId) as DraftRow | undefined;

  const { nowIso } = nowFacts(ctx.clock);
  let draft: SocialPublishDraft;
  if (saved) {
    draft = assembleDraftDto(resolved, {
      mode: saved.mode,
      scheduledPublishAt: saved.scheduled_publish_at,
      platforms: JSON.parse(saved.platforms_json) as SocialPublishDraft["platforms"],
      updatedAt: saved.updated_at,
    });
  } else {
    const material = extractVideoMaterial(ctx, ownerId, resolved);
    const platforms = buildGeneratedPlatforms(material);
    const defaultUpdatedAt = validatorFor("Time")(resolved.revisionRow.created_at).ok
      ? resolved.revisionRow.created_at
      : nowIso;
    draft = assembleDraftDto(resolved, {
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms,
      updatedAt: defaultUpdatedAt,
    });
  }

  const recentDispatches = listRecentDispatches(ctx.db, ownerId, artifactId, revisionId);
  return assertContractShape("SocialPublishView", { draft, recentDispatches });
}

export function saveSocialPublishDraft(
  ctx: SocialPublishContext,
  ownerId: string,
  artifactId: string,
  revisionId: string,
  rawBody: unknown,
): SocialPublishView {
  const verdict = validatorFor("SaveSocialPublishDraftInput")(rawBody);
  if (!verdict.ok) {
    throw new AgentError("INVALID_INPUT", `保存国内分发草稿请求格式无效：${verdict.message}`);
  }
  const input = rawBody as SaveSocialPublishDraftInput;
  const scopeKey = `draft:${artifactId}:${revisionId}`;
  const requestDigest = digestOf(input);

  const prior = checkSocialCommandReceipt<SocialPublishView>(ctx.db, ownerId, scopeKey, input.commandId, requestDigest);
  if (prior) return prior;

  const resolved = resolveVideoRevisionContext(ctx, ownerId, artifactId, revisionId, {
    requirePhysicalVerify: false,
  });
  const { nowIso, nowMs } = nowFacts(ctx.clock);

  let modeToSave: SocialPublishMode;
  let scheduledToSave: string | null;
  let platformsToSave: SocialPublishDraft["platforms"];

  if (input.resetToGenerated === true) {
    const material = extractVideoMaterial(ctx, ownerId, resolved);
    modeToSave = "prefill_review";
    scheduledToSave = null;
    platformsToSave = buildGeneratedPlatforms(material);
  } else {
    const scheduleIssue = validateScheduledPublishAt(input.scheduledPublishAt, nowMs);
    if (scheduleIssue) {
      throw new AgentError("INVALID_INPUT", scheduleIssue.message);
    }
    const platformIssues = validateSocialPublishPlatforms(input.platforms, {
      requireAtLeastOneEnabled: false,
      durationMs: resolved.durationMs,
    });
    if (platformIssues.length > 0) {
      throw new AgentError("INVALID_INPUT", platformIssues.map(issue => issue.message).join(" "));
    }
    modeToSave = input.mode;
    scheduledToSave = input.scheduledPublishAt;
    platformsToSave = normalizePlatformCopies(input.platforms);
  }

  return ctx.db.transaction(() => {
    const replay = checkSocialCommandReceipt<SocialPublishView>(
      ctx.db,
      ownerId,
      scopeKey,
      input.commandId,
      requestDigest,
    );
    if (replay) return replay;

    stmt(
      ctx.db,
      `INSERT INTO social_publish_drafts(owner_id, artifact_id, revision_id, mode, scheduled_publish_at, platforms_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner_id, artifact_id, revision_id) DO UPDATE SET
         mode = excluded.mode,
         scheduled_publish_at = excluded.scheduled_publish_at,
         platforms_json = excluded.platforms_json,
         updated_at = excluded.updated_at`,
    ).run(
      ownerId,
      artifactId,
      revisionId,
      modeToSave,
      scheduledToSave,
      canonicalJson(platformsToSave),
      nowIso,
    );

    const draft = assembleDraftDto(resolved, {
      mode: modeToSave,
      scheduledPublishAt: scheduledToSave,
      platforms: platformsToSave,
      updatedAt: nowIso,
    });
    const recentDispatches = listRecentDispatches(ctx.db, ownerId, artifactId, revisionId);
    const view = assertContractShape("SocialPublishView", { draft, recentDispatches });
    storeSocialCommandReceipt(ctx.db, nowIso, ownerId, scopeKey, input.commandId, requestDigest, view);
    return view;
  }).immediate();
}

export function createSocialPublishDispatch(
  ctx: SocialPublishContext,
  ownerId: string,
  artifactId: string,
  revisionId: string,
  rawBody: unknown,
): SocialPublishDispatch {
  if (
    rawBody !== null
    && typeof rawBody === "object"
    && (rawBody as { confirmExternalPublish?: unknown }).confirmExternalPublish !== true
  ) {
    throw new AgentError("INVALID_INPUT", "创建外发投递前必须显式确认 confirmExternalPublish: true。");
  }
  const verdict = validatorFor("CreateSocialPublishDispatchInput")(rawBody);
  if (!verdict.ok) {
    throw new AgentError("INVALID_INPUT", `创建国内分发投递请求格式无效：${verdict.message}`);
  }
  const input = rawBody as CreateSocialPublishDispatchInput;
  const scopeKey = `dispatch:${artifactId}:${revisionId}`;
  const requestDigest = digestOf(input);
  const { nowIso, nowMs } = nowFacts(ctx.clock);

  const prior = checkSocialCommandReceipt<SocialPublishDispatch>(
    ctx.db,
    ownerId,
    scopeKey,
    input.commandId,
    requestDigest,
  );
  if (prior) {
    const priorExpiresMs = Date.parse(prior.ticketExpiresAt);
    if (!Number.isFinite(priorExpiresMs) || priorExpiresMs <= nowMs) {
      throw new AgentError("STALE_REVISION", "原分发投递票据已过期，请使用新的命令重新发起分发。");
    }
    return prior;
  }

  const resolved = resolveVideoRevisionContext(ctx, ownerId, artifactId, revisionId, {
    requirePhysicalVerify: true,
  });
  if (!ctx.blobs) {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "媒体存储未配置，无法创建外发媒体票据。");
  }
  ctx.blobs.verify(resolved.blob);

  const scheduleIssue = validateScheduledPublishAt(input.scheduledPublishAt, nowMs);
  if (scheduleIssue) {
    throw new AgentError("INVALID_INPUT", scheduleIssue.message);
  }
  const platformIssues = validateSocialPublishPlatforms(input.platforms, {
    requireAtLeastOneEnabled: true,
    durationMs: resolved.durationMs,
  });
  if (platformIssues.length > 0) {
    throw new AgentError("INVALID_INPUT", platformIssues.map(issue => issue.message).join(" "));
  }

  const normalizedPlatforms = normalizePlatformCopies(input.platforms);
  const enabledPlatforms = normalizedPlatforms.filter(item => item.enabled);
  const dispatchId = newAgentId("spd");
  const ticketExpiresAt = new Date(nowMs + resolveSocialPublishTicketTtlMs(resolved.sizeBytes)).toISOString();
  const rateWindowStartIso = new Date(nowMs - DISPATCH_RATE_LIMIT_WINDOW_MS).toISOString();
  const videoTicket = generateMediaTicket();
  const videoFileName = revisionFileName(
    resolved.videoTitle,
    { revisionNumber: resolved.revisionRow.revision_number, revisionId },
    resolved.mimeType,
  );

  const posterTickets: Array<{
    ticket: string;
    posterAtMs: number | null;
    fileName: string;
  }> = [];
  const targets = enabledPlatforms.map(item => {
    const posterTicket = generateMediaTicket();
    const posterFileName = revisionFileName(
      `${resolved.videoTitle}-${item.platform}`,
      { revisionNumber: resolved.revisionRow.revision_number, revisionId },
      "image/jpeg",
    );
    posterTickets.push({
      ticket: posterTicket,
      posterAtMs: item.posterAtMs,
      fileName: posterFileName,
    });
    const target: SocialPublishDispatchTarget = {
      platform: item.platform,
      creatorUploadUrl: DOMESTIC_PLATFORM_SPECS[item.platform].creatorUploadUrl,
      title: item.title,
      description: item.description,
      tags: item.tags,
      declareOriginal: item.declareOriginal,
      bilibiliTid: item.platform === "bilibili" ? item.bilibiliTid : null,
      posterUrl: `/api/agent/v1/social-publish/tickets/${posterTicket}/poster`,
      customPoster: item.posterAtMs !== null,
      status: "pending",
      note: null,
      updatedAt: nowIso,
    };
    return target;
  }) as SocialPublishDispatch["targets"];

  return ctx.db.transaction(() => {
    const replay = checkSocialCommandReceipt<SocialPublishDispatch>(
      ctx.db,
      ownerId,
      scopeKey,
      input.commandId,
      requestDigest,
    );
    if (replay) {
      const replayExpiresMs = Date.parse(replay.ticketExpiresAt);
      if (!Number.isFinite(replayExpiresMs) || replayExpiresMs <= nowMs) {
        throw new AgentError("STALE_REVISION", "原分发投递票据已过期，请使用新的命令重新发起分发。");
      }
      return replay;
    }

    const recentDispatchCount = Number(
      stmt(
        ctx.db,
        `SELECT COUNT(*) FROM social_publish_dispatches
         WHERE owner_id = ? AND created_at > ?`,
      )
        .pluck()
        .get(ownerId, rateWindowStartIso),
    );
    if (recentDispatchCount >= DISPATCH_RATE_LIMIT_MAX) {
      throw new AgentError("QUEUE_FULL", "创建分发投递过于频繁，请稍后再试。", { retryAction: "wait" });
    }

    // 顺带执行有界清理：清扫过期票据、脱敏已过期投递单并回收陈旧终态记录。
    sweepExpiredSocialPublishTickets(ctx.db, nowIso);

    stmt(
      ctx.db,
      `INSERT INTO social_publish_drafts(owner_id, artifact_id, revision_id, mode, scheduled_publish_at, platforms_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner_id, artifact_id, revision_id) DO UPDATE SET
         mode = excluded.mode,
         scheduled_publish_at = excluded.scheduled_publish_at,
         platforms_json = excluded.platforms_json,
         updated_at = excluded.updated_at`,
    ).run(
      ownerId,
      artifactId,
      revisionId,
      input.mode,
      input.scheduledPublishAt,
      canonicalJson(normalizedPlatforms),
      nowIso,
    );

    const sealedVideoTicket = sealStoredSecret(ctx.db, videoTicket);
    const sealedTargetsJson = sealStoredSecret(ctx.db, canonicalJson(targets));
    stmt(
      ctx.db,
      `INSERT INTO social_publish_dispatches(
         dispatch_id, owner_id, artifact_id, revision_id, mode, scheduled_publish_at,
         video_file_name, mime_type, size_bytes, video_ticket, ticket_expires_at, targets_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      dispatchId,
      ownerId,
      artifactId,
      revisionId,
      input.mode,
      input.scheduledPublishAt,
      videoFileName,
      resolved.mimeType,
      resolved.sizeBytes,
      sealedVideoTicket,
      ticketExpiresAt,
      sealedTargetsJson,
      nowIso,
    );

    const insertTicket = stmt(
      ctx.db,
      `INSERT INTO social_publish_tickets(
         ticket, dispatch_id, owner_id, blob_id, kind, poster_at_ms, file_name, mime_type, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertTicket.run(
      hashSocialPublishTicket(videoTicket),
      dispatchId,
      ownerId,
      resolved.blob.id,
      "video",
      null,
      videoFileName,
      resolved.mimeType,
      ticketExpiresAt,
      nowIso,
    );
    for (const poster of posterTickets) {
      insertTicket.run(
        hashSocialPublishTicket(poster.ticket),
        dispatchId,
        ownerId,
        resolved.blob.id,
        "poster",
        poster.posterAtMs,
        poster.fileName,
        "image/jpeg",
        ticketExpiresAt,
        nowIso,
      );
    }

    const dispatch: SocialPublishDispatch = assertContractShape("SocialPublishDispatch", {
      dispatchId,
      artifactId,
      revisionId,
      mode: input.mode,
      scheduledPublishAt: input.scheduledPublishAt,
      videoUrl: `/api/agent/v1/social-publish/tickets/${videoTicket}/video`,
      videoFileName,
      mimeType: resolved.mimeType,
      sizeBytes: resolved.sizeBytes,
      ticketExpiresAt,
      targets,
      createdAt: nowIso,
    });
    storeSocialCommandReceipt(ctx.db, nowIso, ownerId, scopeKey, input.commandId, requestDigest, dispatch);
    return dispatch;
  }).immediate();
}

export function recordSocialPublishReceipt(
  ctx: SocialPublishContext,
  ownerId: string,
  dispatchId: string,
  rawBody: unknown,
): SocialPublishDispatch {
  const verdict = validatorFor("UpdateSocialPublishReceiptInput")(rawBody);
  if (!verdict.ok) {
    throw new AgentError("INVALID_INPUT", `更新国内分发回执请求格式无效：${verdict.message}`);
  }
  const input = rawBody as UpdateSocialPublishReceiptInput;
  const scopeKey = `receipt:${dispatchId}`;
  const requestDigest = digestOf(input);

  const prior = checkSocialCommandReceipt<SocialPublishDispatch>(
    ctx.db,
    ownerId,
    scopeKey,
    input.commandId,
    requestDigest,
  );
  if (prior) return prior;

  const { nowIso } = nowFacts(ctx.clock);

  return ctx.db.transaction(() => {
    const replay = checkSocialCommandReceipt<SocialPublishDispatch>(
      ctx.db,
      ownerId,
      scopeKey,
      input.commandId,
      requestDigest,
    );
    if (replay) return replay;

    const row = stmt(
      ctx.db,
      "SELECT * FROM social_publish_dispatches WHERE dispatch_id = ? AND owner_id = ?",
    ).get(dispatchId, ownerId) as DispatchRow | undefined;
    if (!row) {
      throw new AgentError("NOT_FOUND", "没有找到这条国内分发投递记录。");
    }

    const openedTargetsJson = openStoredSecret(ctx.db, row.targets_json);
    const targets = JSON.parse(openedTargetsJson) as SocialPublishDispatchTarget[];
    const idx = targets.findIndex(item => item.platform === input.platform);
    if (idx < 0) {
      throw new AgentError("INVALID_INPUT", `本次分发投递未包含目标平台 ${input.platform}。`);
    }

    const currentTarget = targets[idx]!;
    let nextTargetsPlainJson = openedTargetsJson;
    if (canTransitionReceiptStatus(currentTarget.status, input.status)) {
      const nextTargets = targets.map((item, i) =>
        i === idx
          ? {
              ...item,
              status: input.status,
              note: input.note,
              updatedAt: nowIso,
            }
          : item,
      ) as SocialPublishDispatch["targets"];
      nextTargetsPlainJson = canonicalJson(nextTargets);
      const isDispatchStillActive = Date.parse(row.ticket_expires_at) > Date.parse(nowIso);
      const storedTargetsJson = isDispatchStillActive
        ? sealStoredSecret(ctx.db, nextTargetsPlainJson)
        : nextTargetsPlainJson;
      stmt(
        ctx.db,
        "UPDATE social_publish_dispatches SET targets_json = ? WHERE dispatch_id = ? AND owner_id = ?",
      ).run(storedTargetsJson, dispatchId, ownerId);
    } else {
      console.warn(
        `[social-publish] ignored receipt status transition: dispatchId=${dispatchId} platform=${input.platform} current=${currentTarget.status} incoming=${input.status}`,
      );
    }

    const updatedDispatch = assertContractShape(
      "SocialPublishDispatch",
      rowToDispatch(ctx.db, {
        ...row,
        targets_json: nextTargetsPlainJson,
      }),
    );
    storeSocialCommandReceipt(ctx.db, nowIso, ownerId, scopeKey, input.commandId, requestDigest, updatedDispatch);
    return updatedDispatch;
  }).immediate();
}

function assertTicketOwnerNotDisabled(db: AgentDatabase, ownerId: string): void {
  const user = stmt(db, "SELECT disabled_at FROM studio_users WHERE id = ?").get(ownerId) as
    | { disabled_at: string | null }
    | undefined;
  if (user && user.disabled_at !== null) {
    throw new AgentError("FORBIDDEN", "该账号已停用，分发票据已失效。");
  }
}

function requireValidActiveTicket(
  ctx: SocialPublishContext,
  ticket: string,
  expectedKind: "video" | "poster",
  notFoundMessage: string,
): TicketRow {
  if (!TICKET_PATTERN.test(ticket)) {
    throw new AgentError("NOT_FOUND", notFoundMessage);
  }
  const ticketHash = hashSocialPublishTicket(ticket);
  const row = stmt(ctx.db, "SELECT * FROM social_publish_tickets WHERE ticket = ?").get(ticketHash) as
    | TicketRow
    | undefined;
  if (!row || row.kind !== expectedKind) {
    throw new AgentError("NOT_FOUND", notFoundMessage);
  }
  assertTicketOwnerNotDisabled(ctx.db, row.owner_id);
  const { nowMs } = nowFacts(ctx.clock);
  const expiresMs = Date.parse(row.expires_at);
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
    throw new AgentError("CURSOR_EXPIRED", "分发媒体票据已过期，请重新发起分发。");
  }
  return row;
}

export function recordSocialPublishTicketReceipt(
  ctx: SocialPublishContext,
  ticket: string,
  rawBody: unknown,
): SocialPublishDispatch {
  const row = requireValidActiveTicket(ctx, ticket, "video", "分发投递票据不存在或已过期。");
  return recordSocialPublishReceipt(ctx, row.owner_id, row.dispatch_id, rawBody);
}

export function readSocialPublishTicketDispatch(
  ctx: SocialPublishContext,
  ticket: string,
): SocialPublishTicketDispatchResponse {
  const row = requireValidActiveTicket(ctx, ticket, "video", "分发投递票据不存在或已过期。");
  const dispatchRow = stmt(
    ctx.db,
    "SELECT * FROM social_publish_dispatches WHERE dispatch_id = ? AND owner_id = ?",
  ).get(row.dispatch_id, row.owner_id) as DispatchRow | undefined;
  if (!dispatchRow) {
    throw new AgentError("NOT_FOUND", "没有找到这条国内分发投递记录。");
  }
  const dispatch: SocialPublishDispatch = {
    ...rowToDispatch(ctx.db, dispatchRow),
    videoUrl: `/api/agent/v1/social-publish/tickets/${ticket}/video`,
  };
  return assertContractShape("SocialPublishTicketDispatchResponse", { dispatch });
}

export function resolveSocialPublishTicketVideo(
  ctx: SocialPublishContext,
  ticket: string,
): ResolvedTicketVideo {
  const row = requireValidActiveTicket(ctx, ticket, "video", "分发媒体票据不存在或已过期。");
  if (!ctx.blobs) {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "媒体存储未配置。");
  }
  const blobRow = ctx.blobs.get(row.owner_id, row.blob_id);
  ctx.blobs.verify(blobRow);
  return {
    blob: { ...blobRow, path: ctx.blobs.filePath(blobRow.digest) },
    fileName: row.file_name,
    mimeType: row.mime_type,
  };
}

function resolveTicketRevisionDurationMs(db: AgentDatabase, ownerId: string, dispatchId: string): number | null {
  const ref = stmt(
    db,
    "SELECT artifact_id, revision_id FROM social_publish_dispatches WHERE dispatch_id = ? AND owner_id = ?",
  ).get(dispatchId, ownerId) as { artifact_id: string; revision_id: string } | undefined;
  if (!ref) return null;
  const rev = getRevisionRow(db, ref.artifact_id, ref.revision_id);
  if (!rev) return null;
  try {
    const parsed = JSON.parse(rev.content_json) as { format?: string; durationMs?: unknown };
    if (parsed.format === "media" && typeof parsed.durationMs === "number") {
      return parsed.durationMs;
    }
  } catch {
    // 忽略异常修订内容，回退使用 blob.duration_ms。
  }
  return null;
}

export async function readSocialPublishTicketPoster(
  ctx: SocialPublishContext,
  ticket: string,
): Promise<{ bytes: Buffer; etag: string }> {
  const row = requireValidActiveTicket(ctx, ticket, "poster", "分发封面票据不存在或已过期。");
  if (!ctx.blobs) {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "媒体存储未配置。");
  }
  const blobRow = ctx.blobs.get(row.owner_id, row.blob_id);
  if (!blobRow.mime_type.startsWith("video/")) {
    throw new AgentError("NOT_FOUND", "这份媒体没有视频封面。");
  }
  ctx.blobs.verify(blobRow);

  const filePath = ctx.blobs.filePath(blobRow.digest);
  const point = row.poster_at_ms;
  const revisionDurationMs = resolveTicketRevisionDurationMs(ctx.db, row.owner_id, row.dispatch_id);
  const durationMs = resolveVideoDurationMs(revisionDurationMs, blobRow.duration_ms);

  if (point !== null) {
    if (!Number.isSafeInteger(point) || point < 0) {
      throw new AgentError("INVALID_INPUT", "关键帧时刻超出视频范围。");
    }
    const allowZeroFirstFrame = point === 0 && (durationMs === null || durationMs === 0);
    if (!allowZeroFirstFrame && (durationMs === null || durationMs <= 0 || point >= durationMs)) {
      throw new AgentError("INVALID_INPUT", "关键帧时刻超出视频范围。");
    }
  }

  const key = point === null ? `hd:${blobRow.digest}` : `hd:${blobRow.digest}-${point}`;
  const etag = `"poster-2-${key}"`;
  const cache = ctx.posterCache ?? new Map<string, Buffer>();

  const cached = cache.get(key);
  if (cached) {
    cache.delete(key);
    cache.set(key, cached);
    return { bytes: cached, etag };
  }

  const coord = getPosterCoordinator(cache);
  let pending = coord.pending.get(key);
  if (!pending) {
    pending = withPosterSemaphore(coord, async () => {
      const recheck = cache.get(key);
      if (recheck) return recheck;
      const time =
        point === null
          ? durationMs === null || durationMs <= 0
            ? 0
            : Math.min(1000, Math.floor(durationMs / 4))
          : point;
      let frames: Buffer[];
      try {
        frames = await extractVideoFrames(filePath, [time], undefined, "social_poster");
      } catch (error) {
        if (!(error instanceof InvalidVideoFile)) throw error;
        if (point !== null || !time) throw new AgentError("INVALID_INPUT", error.message);
        frames = await extractVideoFrames(filePath, [0], undefined, "social_poster");
      }
      const image = frames[0]!;
      if (cache.size >= MAX_POSTER_CACHE_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(key, image);
      return image;
    }).finally(() => coord.pending.delete(key));
    coord.pending.set(key, pending);
  }

  const bytes = await pending;
  return { bytes, etag };
}
