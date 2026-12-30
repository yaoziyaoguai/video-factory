import { createHash, randomBytes } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { revisionFileName } from "../../shared/agent/download-name.js";
import type {
  ContentSource,
  CreateSocialPublishDispatchInput,
  CreationBinding,
  DomesticVideoPlatform,
  ImageMime,
  ImageSetContent,
  ImageSetItem,
  MarkdownContent,
  MarkdownEmbeddedMediaItem,
  MediaContent,
  RevisionRef,
  SaveSocialPublishDraftInput,
  SocialPublishArticleRichPayload,
  SocialPublishArticleSanitizedCounts,
  SocialPublishArticleSegment,
  SocialPublishAsset,
  SocialPublishAudioReleaseConfig,
  SocialPublishChannel,
  SocialPublishDispatch,
  SocialPublishDispatchTarget,
  SocialPublishDispatchTargetStatus,
  SocialPublishDraft,
  SocialPublishModality,
  SocialPublishMode,
  SocialPublishMusicMetadata,
  SocialPublishPlatformCopy,
  SocialPublishTicketDispatchResponse,
  SocialPublishView,
  SubtitleCue,
  UpdateSocialPublishReceiptInput,
} from "../../shared/agent/generated/contracts.js";
import {
  ALL_DOMESTIC_PLATFORM_ORDER,
  ALLOWED_BILIBILI_TIDS,
  ARTICLE_DOMESTIC_PLATFORM_ORDER,
  DOMESTIC_PLATFORM_ORDER,
  DOMESTIC_PLATFORM_SPECS,
  IMAGE_SET_DOMESTIC_PLATFORM_ORDER,
  MUSIC_DOMESTIC_PLATFORM_ORDER,
  PODCAST_DOMESTIC_PLATFORM_ORDER,
  WEIXIN_CHANNELS_TITLE_PATTERN,
  countChars,
  getPlatformSpecForModality,
  isValidTopicTag,
  mergeSocialPublishPlatforms,
  normalizeWeixinChannelsShortTitle,
  platformsForModality,
  sanitizeTopicTag,
  sliceChars,
  validateScheduledPublishAt,
  validateSocialPublishPlatforms,
} from "../../shared/agent/social-publish-rules.js";
import {
  buildArticleDocx,
  compileRichTextArticlePackage,
  renderCleanArticleMarkdown,
  renderWechatInlineHtml,
  sniffImageDimensions,
  suggestArticleAlternateTitles,
  type CleanArticleMarkdownSlotMeta,
  type DocxSlotImageInput,
  type RichTextArticleSlotMeta,
  type WechatSlotImageRef,
} from "./article-export.js";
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
import {
  getPodcastShowRow,
  renderShownotesMarkdownToSafeHtml,
  resolveOwnerImageCoverBlob,
  unsealPodcastShowFeedUrl,
} from "./podcast-rss.js";
import type { BlobRow, ProductionBlobs } from "./production-blobs.js";
import { frozenSubtitleCues } from "./remix.js";
import { buildPodcastShownotes, subtitleText } from "./subtitle-track.js";
import { canonicalJson, digestOf, newAgentId, type AgentClock } from "./util.js";
import { validatorFor } from "./validate.js";
import {
  getWechatMpDefaultAuthor,
  hasWechatMpConnection,
  pushArticleToWechatDraftBox,
  pushImageSetToWechatDraftBox,
  WechatMpPushError,
  type WechatEmbeddedImageInput,
  type WechatImageSetCardInput,
} from "./wechat-mp-client.js";

export const DOMESTIC_CREATOR_ORIGINS = new Set<string>(
  ALL_DOMESTIC_PLATFORM_ORDER.flatMap(platform => DOMESTIC_PLATFORM_SPECS[platform].creatorOrigins),
);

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

/**
 * 票据回执写操作（POST /tickets/:ticket/receipts 及其预检）仅允许当前工作台 Origin 或浏览器扩展 Origin，
 * 拒绝无 Origin 请求与第三方创作者站点 Origin，防止创作者页面脚本利用已注入票据伪造投递回执。
 */
export function isAllowedSocialPublishTicketMutationOrigin(
  origin: string | undefined,
  uiOrigin: string,
): boolean {
  if (!origin) return false;
  if (origin === uiOrigin) return true;
  return BROWSER_EXTENSION_ORIGIN_PATTERN.test(origin);
}

interface InFlightDispatchEntry {
  readonly requestDigest: string;
  readonly promise: Promise<SocialPublishDispatch>;
}

const inFlightDispatchesByDb = new WeakMap<AgentDatabase, Map<string, InFlightDispatchEntry>>();

function getInFlightDispatchMap(db: AgentDatabase): Map<string, InFlightDispatchEntry> {
  let map = inFlightDispatchesByDb.get(db);
  if (!map) {
    map = new Map<string, InFlightDispatchEntry>();
    inFlightDispatchesByDb.set(db, map);
  }
  return map;
}

export interface SocialPublishContext {
  db: AgentDatabase;
  blobs: ProductionBlobs | undefined;
  clock: AgentClock;
  posterCache?: Map<string, Buffer>;
  wechatFetchImpl?: typeof fetch | undefined;
  egressIpHint?: string | null | undefined;
  publicOrigin?: string | undefined;
}

export type ArticleExportDocumentFormat = "docx" | "wechat_html" | "md";

export interface DownloadedArticleDocument {
  bytes: Buffer;
  mimeType: string;
  fileName: string;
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
const AUDIO_MIME_PATTERN = /^audio\/[a-z0-9.+-]+$/;
const MEDIA_EXT_STRIP_RE = /\.(mp4|mov|webm|mkv|avi|m4v|mp3|wav|m4a|flac|aac|ogg|png|jpe?g|webp)$/iu;
const DOCX_MIME_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const SEALED_VALUE_PREFIX = "enc:v1:";
const EXPIRED_TICKET_PLACEHOLDER = "expired";
const TICKET_URL_SCRUB_RE =
  /(\/api\/agent\/v1\/social-publish\/tickets\/)[^/]+(\/(?:video|poster|asset|dispatch|receipts))/g;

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
  active_modality?: string | null;
  podcast_draft_json?: string | null;
  music_draft_json?: string | null;
}

interface StoredAudioModalityDraft {
  mode: SocialPublishMode;
  scheduledPublishAt: string | null;
  platforms: SocialPublishPlatformCopy[];
  audioRelease?: SocialPublishAudioReleaseConfig;
  updatedAt: string;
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
  modality?: SocialPublishModality | null;
  dispatch_ticket?: string | null;
  assets_json?: string | null;
}

type SocialPublishTicketKind = "dispatch" | "video" | "poster" | "asset";

interface TicketRow {
  ticket: string;
  dispatch_id: string;
  owner_id: string;
  blob_id: string | null;
  kind: SocialPublishTicketKind;
  poster_at_ms: number | null;
  file_name: string;
  mime_type: string;
  expires_at: string;
  created_at: string;
  ordinal?: number;
  asset_key?: string;
}

interface ResolvedVideoRevision {
  modality: "video";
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

interface ResolvedEmbeddedArticleImage {
  item: MarkdownEmbeddedMediaItem;
  blob: BlobRow;
  mimeType: string;
}

interface ResolvedArticleRevision {
  modality: "article";
  artifact: ArtifactRow;
  revisionRow: ArtifactRevisionRow;
  content: MarkdownContent;
  creationBinding: CreationBinding | null;
  embeddedMedia: ResolvedEmbeddedArticleImage[];
  cleanMarkdown: string;
  articleCharCount: number;
  referencedSlots: string[];
  referencedImageCount: number;
  mimeType: "text/markdown";
  sizeBytes: number;
  finalized: boolean;
  workId: string | null;
  articleTitle: string;
}

interface ResolvedImageSetCard {
  item: ImageSetItem;
  blob: BlobRow;
  mimeType: ImageMime;
  defaultCaption: string;
}

interface ResolvedImageSetRevision {
  modality: "image_set";
  artifact: ArtifactRow;
  revisionRow: ArtifactRevisionRow;
  creationBinding: CreationBinding | null;
  cards: ResolvedImageSetCard[];
  imageItems: [ImageSetItem, ...ImageSetItem[]];
  mimeType: ImageMime;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  finalized: boolean;
  workId: string | null;
  deckTitle: string;
}

interface ResolvedAudioRevisionBase {
  artifact: ArtifactRow;
  revisionRow: ArtifactRevisionRow;
  content: MediaContent;
  creationBinding: CreationBinding | null;
  blob: BlobRow;
  mimeType: string;
  sizeBytes: number;
  durationMs: number | null;
  finalized: boolean;
  workId: string | null;
  audioTitle: string;
}

interface ResolvedPodcastRevision extends ResolvedAudioRevisionBase {
  modality: "podcast_episode";
}

interface ResolvedMusicRevision extends ResolvedAudioRevisionBase {
  modality: "music_release";
}

type ResolvedAudioRevision = ResolvedPodcastRevision | ResolvedMusicRevision;

type ResolvedPublishRevision =
  | ResolvedVideoRevision
  | ResolvedArticleRevision
  | ResolvedImageSetRevision
  | ResolvedPodcastRevision
  | ResolvedMusicRevision;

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
    modality: "video",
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

function articleRevisionFileName(
  title: string,
  revision: { revisionNumber: number; revisionId: string },
  ext: "docx" | "html" | "md" | "zip",
): string {
  return revisionFileName(title, revision, "video/mp4").replace(/\.mp4$/u, `.${ext}`);
}

const ALLOWED_IMAGE_MIMES = new Set<string>(["image/png", "image/jpeg", "image/webp"]);

function isAllowedImageMime(mimeType: string): mimeType is ImageMime {
  return ALLOWED_IMAGE_MIMES.has(mimeType);
}

function readBlobHeadBytes(filePath: string, maxBytes = 65536): Buffer {
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    closeSync(fd);
  }
}

function buildCompliantCardCaption(
  deckTitle: string,
  rawCaption: string | null | undefined,
  cardIndex: number,
  totalCards: number,
): string {
  const trimmed = typeof rawCaption === "string" ? sanitizeLine(rawCaption) : "";
  if (countChars(trimmed) >= 5) {
    return sliceChars(trimmed, 200);
  }
  const lead = sliceChars(deckTitle, 36);
  const pageTag =
    totalCards > 1
      ? `第 ${String(cardIndex + 1).padStart(2, "0")}/${String(totalCards).padStart(2, "0")} 页`
      : "精选图卡";
  const base = trimmed ? `${lead}｜${pageTag}：${trimmed}` : `${lead}｜${pageTag}核心要点与视觉卡片`;
  return sliceChars(base, 120);
}

/**
 * 当套图总张数超过某平台上限（如 12 张套图对应 9 图平台）时，为初始草稿计算推荐保留卡片下标：
 * 保留封面 0 + 前 maxImages - 2 张核心内容卡 + 尾页收束卡 totalCount - 1（严格升序不重复）。
 */
export function computeRecommendedImageIndices(totalCount: number, maxImages: number): [number, ...number[]] {
  if (totalCount <= 1 || maxImages <= 1) return [0];
  if (totalCount <= maxImages) {
    const all = Array.from({ length: totalCount }, (_, i) => i);
    return [all[0]!, ...all.slice(1)];
  }
  const indices: number[] = [];
  for (let i = 0; i < maxImages - 1; i++) {
    indices.push(i);
  }
  indices.push(totalCount - 1);
  return [indices[0]!, ...indices.slice(1)];
}

function isArticleRevisionFinalized(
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
         AND json_extract(subject_json, '$.artifactId') = ?
         AND json_extract(subject_json, '$.revisionId') = ?
       UNION ALL
       SELECT 1 FROM work_stage_confirmations
       WHERE owner_id = ?
         AND json_extract(subject_json, '$.artifactId') = ?
         AND json_extract(subject_json, '$.revisionId') = ?
     ) LIMIT 1`,
  ).get(ownerId, artifactId, revisionId, ownerId, artifactId, revisionId);
  return Boolean(row);
}

function extractFirstHeadingFromMarkdown(content: MarkdownContent): string {
  const sources = [content.text, ...(content.sections ?? []).map(sec => sec.title)];
  for (const src of sources) {
    if (!src) continue;
    const headingMatch = /^\s*#{1,3}\s+([^\r\n]+)/mu.exec(src);
    if (headingMatch?.[1]) {
      const cleaned = sanitizeLine(stripMarkdownSyntax(headingMatch[1]));
      if (cleaned) return cleaned;
    }
  }
  if (content.sections?.[0]?.title) {
    const cleaned = sanitizeLine(content.sections[0].title);
    if (cleaned) return cleaned;
  }
  return "";
}

function resolveArticleTitle(
  db: AgentDatabase,
  ownerId: string,
  artifact: ArtifactRow,
  content: MarkdownContent,
): { workId: string | null; articleTitle: string } {
  const workId = artifact.work_id;
  const work = workId ? getWorkRow(db, ownerId, workId) : undefined;
  const candidates = [
    extractFirstHeadingFromMarkdown(content),
    artifact.title,
    work?.title ?? "",
  ];
  for (const raw of candidates) {
    const cleaned = sanitizeLine(raw);
    if (cleaned && cleaned !== "新的会话") {
      let clamped = sliceChars(cleaned, 120).trim();
      while (clamped.length > 200) clamped = sliceChars(clamped, countChars(clamped) - 1).trim();
      if (clamped) return { workId, articleTitle: clamped };
    }
  }
  return { workId, articleTitle: "深度图文专栏" };
}

function resolvePublishRevisionContext(
  ctx: SocialPublishContext,
  ownerId: string,
  artifactId: string,
  revisionId: string,
  options: { requirePhysicalVerify: boolean; requestedModality?: SocialPublishModality | undefined },
): ResolvedPublishRevision {
  const artifact = getArtifactRow(ctx.db, ownerId, artifactId);
  const revisionRow = artifact ? getRevisionRow(ctx.db, artifactId, revisionId) : undefined;
  if (!artifact || !revisionRow) {
    throw new AgentError("NOT_FOUND", "没有找到要分发的产物或修订。");
  }

  const revision = rowToArtifactRevision(revisionRow);
  if (revision.content.format === "media") {
    const rawMime = revision.content.mimeType.split(";", 1)[0]!.trim().toLowerCase();
    if (AUDIO_MIME_PATTERN.test(rawMime)) {
      if (
        options.requestedModality !== undefined
        && options.requestedModality !== "podcast_episode"
        && options.requestedModality !== "music_release"
      ) {
        throw new AgentError(
          "INVALID_INPUT",
          "音频修订仅支持播客单集（podcast_episode）或商业音乐发行（music_release）分发体裁。",
        );
      }
      let effectiveAudioModality: "podcast_episode" | "music_release" = "podcast_episode";
      if (options.requestedModality === "podcast_episode" || options.requestedModality === "music_release") {
        effectiveAudioModality = options.requestedModality;
      } else {
        const savedModalityRow = stmt(
          ctx.db,
          `SELECT active_modality FROM social_publish_drafts
            WHERE owner_id = ? AND artifact_id = ? AND revision_id = ?`,
        ).get(ownerId, artifactId, revisionId) as { active_modality?: string | null } | undefined;
        if (savedModalityRow?.active_modality === "music_release") {
          effectiveAudioModality = "music_release";
        }
      }
      const blob = resolveBlobForVideoRevision(
        ctx,
        ownerId,
        revision.content.blobId,
        options.requirePhysicalVerify || Boolean(ctx.blobs),
      );
      if (!Number.isSafeInteger(blob.size_bytes) || blob.size_bytes < 1) {
        throw new AgentError("CAPABILITY_UNAVAILABLE", "音频文件大小异常，无法用于外发投递。");
      }
      const durationMs = resolveVideoDurationMs(revision.content.durationMs, blob.duration_ms);
      const finalized = isArticleRevisionFinalized(ctx.db, ownerId, artifactId, revisionId);
      const { workId, videoTitle } = resolveVideoTitle(ctx.db, ownerId, artifact, revisionRow, revision.content);
      const audioTitle =
        videoTitle === "精彩视频成片"
          ? effectiveAudioModality === "music_release"
            ? "原创单曲作品"
            : "播客单集对谈"
          : videoTitle;
      return {
        modality: effectiveAudioModality,
        artifact,
        revisionRow,
        content: revision.content,
        creationBinding: revision.creationBinding ?? null,
        blob,
        mimeType: rawMime,
        sizeBytes: blob.size_bytes,
        durationMs,
        finalized,
        workId,
        audioTitle,
      };
    }
    if (isAllowedImageMime(rawMime)) {
      if (options.requestedModality !== undefined && options.requestedModality !== "image_set") {
        throw new AgentError("INVALID_INPUT", "图片修订仅支持多图（image_set）分发体裁。");
      }
      const blob = resolveBlobForVideoRevision(
        ctx,
        ownerId,
        revision.content.blobId,
        options.requirePhysicalVerify || Boolean(ctx.blobs),
      );
      if (!Number.isSafeInteger(blob.size_bytes) || blob.size_bytes < 1) {
        throw new AgentError("CAPABILITY_UNAVAILABLE", "图片文件大小异常，无法用于外发投递。");
      }
      let { width, height } = resolveVideoDimensions(ctx.db, ownerId, revisionRow, revision.content, blob.id);
      if ((width === null || height === null) && ctx.blobs) {
        try {
          const head = readBlobHeadBytes(ctx.blobs.filePath(blob.digest));
          const sniffed = sniffImageDimensions(head, rawMime);
          if (sniffed) {
            width = sniffed.width;
            height = sniffed.height;
          }
        } catch {
          // 保留未知宽高兜底值
        }
      }
      const { workId, videoTitle } = resolveVideoTitle(ctx.db, ownerId, artifact, revisionRow, revision.content);
      const deckTitle = videoTitle === "精彩视频成片" ? "精选图文笔记" : videoTitle;
      const defaultCaption = buildCompliantCardCaption(deckTitle, null, 0, 1);
      const singleItem: ImageSetItem = {
        itemId: "card_01",
        blobId: blob.id,
        mimeType: rawMime,
        width: Math.min(8192, Math.max(1, width ?? 1080)),
        height: Math.min(8192, Math.max(1, height ?? 1440)),
        caption: defaultCaption,
        sourceRevision: null,
      };
      const finalized = isArticleRevisionFinalized(ctx.db, ownerId, artifactId, revisionId);
      return {
        modality: "image_set",
        artifact,
        revisionRow,
        creationBinding: revision.creationBinding ?? null,
        cards: [
          {
            item: singleItem,
            blob,
            mimeType: rawMime,
            defaultCaption,
          },
        ],
        imageItems: [singleItem],
        mimeType: rawMime,
        sizeBytes: blob.size_bytes,
        width: singleItem.width,
        height: singleItem.height,
        finalized,
        workId,
        deckTitle,
      };
    }
    if (options.requestedModality !== undefined && options.requestedModality !== "video") {
      throw new AgentError("INVALID_INPUT", "视频修订仅支持视频（video）分发体裁。");
    }
    return resolveVideoRevisionContext(ctx, ownerId, artifactId, revisionId, options);
  }

  if (revision.content.format === "image_set") {
    if (options.requestedModality !== undefined && options.requestedModality !== "image_set") {
      throw new AgentError("INVALID_INPUT", "有序套图修订仅支持多图（image_set）分发体裁。");
    }
    const setVerdict = validatorFor("ImageSetContent")(revision.content);
    if (!setVerdict.ok) {
      throw new AgentError("INVALID_INPUT", `有序套图修订格式无效：${setVerdict.message}`);
    }
    const content = revision.content as ImageSetContent;
    let workId = artifact.work_id;
    if (!workId && revisionRow.run_id) {
      const runWork = stmt(ctx.db, "SELECT work_id FROM production_runs WHERE id = ? AND owner_id = ?").get(
        revisionRow.run_id,
        ownerId,
      ) as { work_id: string | null } | undefined;
      workId = runWork?.work_id ?? null;
    }
    const work = workId ? getWorkRow(ctx.db, ownerId, workId) : undefined;
    let deckTitle = "精选多图卡片";
    for (const rawTitle of [artifact.title, work?.title ?? ""]) {
      const cleaned = sanitizeLine(rawTitle);
      if (cleaned && cleaned !== "新的会话") {
        deckTitle = sliceChars(cleaned, 120).trim() || deckTitle;
        break;
      }
    }

    const cards: ResolvedImageSetCard[] = [];
    const imageItems: ImageSetItem[] = [];
    let totalSizeBytes = 0;

    for (let i = 0; i < content.items.length; i++) {
      const rawItem = content.items[i]!;
      const blob = resolveBlobForVideoRevision(
        ctx,
        ownerId,
        rawItem.blobId,
        options.requirePhysicalVerify || Boolean(ctx.blobs),
      );
      const blobMime = blob.mime_type.split(";", 1)[0]!.trim().toLowerCase();
      if (!isAllowedImageMime(blobMime)) {
        throw new AgentError("INVALID_INPUT", `套图第 ${i + 1} 张卡片绑定的媒体不是受支持的图片格式。`);
      }
      if (!Number.isSafeInteger(blob.size_bytes) || blob.size_bytes < 1) {
        throw new AgentError("CAPABILITY_UNAVAILABLE", `套图第 ${i + 1} 张图片文件大小异常。`);
      }
      totalSizeBytes += blob.size_bytes;
      const defaultCaption = buildCompliantCardCaption(deckTitle, rawItem.caption, i, content.items.length);
      const normalizedItem: ImageSetItem = {
        itemId: rawItem.itemId,
        blobId: blob.id,
        mimeType: blobMime,
        width: Math.min(8192, Math.max(1, rawItem.width)),
        height: Math.min(8192, Math.max(1, rawItem.height)),
        caption: rawItem.caption ?? defaultCaption,
        ...(rawItem.sourceRevision !== undefined ? { sourceRevision: rawItem.sourceRevision } : {}),
      };
      cards.push({
        item: normalizedItem,
        blob,
        mimeType: blobMime,
        defaultCaption,
      });
      imageItems.push(normalizedItem);
    }

    const firstCard = cards[0]!;
    const nonEmptyImageItems: [ImageSetItem, ...ImageSetItem[]] = [imageItems[0]!, ...imageItems.slice(1)];
    const finalized = isArticleRevisionFinalized(ctx.db, ownerId, artifactId, revisionId);
    return {
      modality: "image_set",
      artifact,
      revisionRow,
      creationBinding: revision.creationBinding ?? null,
      cards,
      imageItems: nonEmptyImageItems,
      mimeType: firstCard.mimeType,
      sizeBytes: Math.max(1, totalSizeBytes),
      width: firstCard.item.width,
      height: firstCard.item.height,
      finalized,
      workId,
      deckTitle,
    };
  }

  if (revision.content.format === "markdown") {
    if (options.requestedModality !== undefined && options.requestedModality !== "article") {
      throw new AgentError("INVALID_INPUT", "Markdown 文稿修订仅支持长文（article）分发体裁。");
    }
    const mdVerdict = validatorFor("MarkdownContent")(revision.content);
    if (!mdVerdict.ok) {
      throw new AgentError("INVALID_INPUT", "仅支持对合法的视频成片或 Markdown 文稿修订配置国内多平台分发。");
    }
    const content = revision.content;
    const embeddedMedia: ResolvedEmbeddedArticleImage[] = [];
    for (const item of content.embeddedMedia ?? []) {
      const blob = resolveBlobForVideoRevision(
        ctx,
        ownerId,
        item.blobId,
        options.requirePhysicalVerify || Boolean(ctx.blobs),
      );
      const blobMime = blob.mime_type.split(";", 1)[0]!.trim().toLowerCase();
      if (!blobMime.startsWith("image/")) {
        throw new AgentError("INVALID_INPUT", `文稿配图槽位 ${item.slotKey} 绑定的媒体不是有效图片。`);
      }
      embeddedMedia.push({
        item,
        blob,
        mimeType: blobMime,
      });
    }

    const { workId, articleTitle } = resolveArticleTitle(ctx.db, ownerId, artifact, content);
    const slotMeta = new Map<string, CleanArticleMarkdownSlotMeta>();
    const richSlotMeta = new Map<string, RichTextArticleSlotMeta>();
    for (const entry of embeddedMedia) {
      slotMeta.set(entry.item.slotKey, {
        ...(entry.item.caption !== undefined ? { caption: entry.item.caption } : {}),
      });
      richSlotMeta.set(entry.item.slotKey, {
        ...(entry.item.caption !== undefined ? { caption: entry.item.caption } : {}),
      });
    }
    const cleanMarkdown = renderCleanArticleMarkdown({
      title: articleTitle,
      markdown: content.text,
      ...(content.sections ? { sections: content.sections } : {}),
      imagesBySlot: slotMeta,
      mediaSlotMode: "placeholder",
      includeTitleHeading: true,
    });
    const baselineRich = compileRichTextArticlePackage({
      title: articleTitle,
      markdown: content.text,
      ...(content.sections ? { sections: content.sections } : {}),
      imagesBySlot: richSlotMeta,
      sanitizeExternalLinks: false,
      sanitizeLeadGen: false,
      prependGeoSummaryLead: false,
    });
    const inlineAppearances = baselineRich.segments.filter(seg => seg.kind === "image").length;
    const referencedImageCount = Math.max(baselineRich.referencedSlots.length, inlineAppearances);
    const sizeBytes = Math.max(1, Buffer.byteLength(cleanMarkdown, "utf8"));
    const finalized = isArticleRevisionFinalized(ctx.db, ownerId, artifactId, revisionId);

    return {
      modality: "article",
      artifact,
      revisionRow,
      content,
      creationBinding: revision.creationBinding ?? null,
      embeddedMedia,
      cleanMarkdown,
      articleCharCount: baselineRich.charCount,
      referencedSlots: baselineRich.referencedSlots,
      referencedImageCount,
      mimeType: "text/markdown",
      sizeBytes,
      finalized,
      workId,
      articleTitle,
    };
  }

  throw new AgentError("INVALID_INPUT", "仅支持对视频成片或 Markdown 文稿修订配置国内多平台分发。");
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
      text?: string;
      markdown?: string;
      dub?: { text?: string };
    };
    if (parsed.format === "markdown") {
      const mdText = typeof parsed.text === "string" ? parsed.text : typeof parsed.markdown === "string" ? parsed.markdown : "";
      if (mdText) return extractSentencesFromText(mdText, 5);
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
  { tid: 31, pattern: /(?:翻唱|\bcover\b|粤语翻唱|女声翻唱|男声翻唱)/iu },
  { tid: 59, pattern: /(?:演奏|钢琴|吉他|小提琴|鼓手|乐器|指弹|古筝|竹笛|二胡)/iu },
  { tid: 193, pattern: /(?:\bMV\b|音乐视频|官方MV|概念MV)/iu },
  { tid: 28, pattern: /(?:原创音乐|原创歌曲|单曲首发|独立音乐|作词|作曲)/iu },
  { tid: 130, pattern: /(?:音乐|编曲|纯音乐|乐评|音质|\bHi-Res\b)/iu },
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

function clampPlatformTitle(raw: string, maxChars: number, fallback = "精彩视频分享", maxUtf16Len = 120): string {
  const oneLine = sanitizeLine(raw);
  let out = sliceChars(oneLine, maxChars).trim();
  while (out.length > maxUtf16Len) {
    out = sliceChars(out, countChars(out) - 1).trim();
  }
  return out || fallback;
}

/** 生成同时满足平台最小与最大字数约束的合规单行标题（如百家号 8–30 字、企鹅号 6–30 字、大鱼号/生活号+ 5 字起）。 */
function clampPlatformTitleWithMin(
  raw: string,
  minChars: number,
  maxChars: number,
  padSuffix = "｜完整视频实录分享",
): string {
  let candidate = sanitizeLine(raw) || "精彩视频成片完整实录分享";
  if (countChars(candidate) < minChars) {
    candidate = `${candidate}${padSuffix}`;
  }
  if (countChars(candidate) < minChars) {
    candidate = `${candidate}精彩视频成片完整实录分享`;
  }
  const clamped = clampPlatformTitle(candidate, maxChars, "精彩视频成片完整实录分享");
  if (countChars(clamped) < minChars) {
    return clampPlatformTitle("精彩视频成片完整实录分享", maxChars);
  }
  return clamped;
}

function clampPlatformDescription(raw: string, maxChars: number): string {
  const cleaned = redactSensitiveSecrets(raw)
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const maxUtf16 = Math.min(10_000, Math.max(2_000, maxChars));
  let out = sliceChars(cleaned, maxChars).trim();
  while (out.length > maxUtf16) {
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

  // 5) 快手：标题 <= 50 字，描述 <= 500 字，标签 <= 4 个
  const kuaishouTitle = clampPlatformTitle(videoTitle, 30);
  const kuaishouDesc = clampPlatformDescription(
    summaryLead
      ? `${videoTitle}｜${summaryLead}`
      : `${videoTitle}，完整实录分享，双击关注不迷路！`,
    300,
  );

  // 6) 头条号（扩展层，默认不勾选）：标题 2..30 字，简介 <= 1000 字
  const toutiaoTitle = clampPlatformTitleWithMin(
    rawDouyinTitle,
    DOMESTIC_PLATFORM_SPECS.toutiao.titleMinChars,
    DOMESTIC_PLATFORM_SPECS.toutiao.titleMaxChars,
  );
  const toutiaoDesc = clampPlatformDescription(
    summaryLead
      ? `${videoTitle}：${summaryLead}。欢迎关注留言交流。`
      : `${videoTitle}，完整成片实录分享，欢迎留言讨论。`,
    600,
  );

  // 7) 西瓜视频（扩展层，默认不勾选）：标题 2..30 字，支持章节简介 <= 1000 字
  const ixiguaTitle = clampPlatformTitleWithMin(
    videoTitle,
    DOMESTIC_PLATFORM_SPECS.ixigua.titleMinChars,
    DOMESTIC_PLATFORM_SPECS.ixigua.titleMaxChars,
  );
  const ixiguaDesc = clampPlatformDescription(
    `${bilibiliSummaryBlock}${bilibiliTimelineBlock}`,
    800,
  );

  // 8) 百家号（扩展层，默认不勾选）：标题严格 8..30 字，简介 <= 1000 字
  const baijiahaoTitle = clampPlatformTitleWithMin(
    rawDouyinTitle,
    DOMESTIC_PLATFORM_SPECS.baijiahao.titleMinChars,
    DOMESTIC_PLATFORM_SPECS.baijiahao.titleMaxChars,
  );
  const baijiahaoDesc = clampPlatformDescription(
    summaryLead
      ? `${videoTitle}：${summaryLead}`
      : `${videoTitle}，核心看点与完整实录分享。`,
    600,
  );

  // 9) 企鹅号（扩展层，默认不勾选）：标题 6..30 字，简介 <= 1000 字
  const penguinTitle = clampPlatformTitleWithMin(
    rawDouyinTitle,
    DOMESTIC_PLATFORM_SPECS.penguin.titleMinChars,
    DOMESTIC_PLATFORM_SPECS.penguin.titleMaxChars,
  );
  const penguinDesc = clampPlatformDescription(
    summaryLead
      ? `${videoTitle}\n${summaryLead}`
      : `${videoTitle}，完整视频内容分享。`,
    600,
  );

  // 10) 大鱼号（扩展层，默认不勾选）：标题 5..50 字，简介 <= 200 字
  const dayuTitle = clampPlatformTitleWithMin(
    videoTitle,
    DOMESTIC_PLATFORM_SPECS.dayu.titleMinChars,
    DOMESTIC_PLATFORM_SPECS.dayu.titleMaxChars,
  );
  const dayuDesc = clampPlatformDescription(
    summaryLead
      ? `${videoTitle}：${summaryLead}`
      : `${videoTitle}，完整视频实录分享。`,
    DOMESTIC_PLATFORM_SPECS.dayu.descriptionMaxChars,
  );

  // 11) 淘宝光合（扩展层，默认不勾选）：标题 1..30 字，简介 <= 1000 字
  const guangheTitle = clampPlatformTitleWithMin(
    videoTitle,
    DOMESTIC_PLATFORM_SPECS.taobao_guanghe.titleMinChars,
    DOMESTIC_PLATFORM_SPECS.taobao_guanghe.titleMaxChars,
  );
  const guangheDesc = clampPlatformDescription(
    summaryLead
      ? `${videoTitle}｜${summaryLead}`
      : `${videoTitle}，实拍细节与完整体验分享。`,
    500,
  );

  // 12) 支付宝生活号+（扩展层，默认不勾选）：标题 5..30 字，简介 <= 300 字
  const alipayTitle = clampPlatformTitleWithMin(
    videoTitle,
    DOMESTIC_PLATFORM_SPECS.alipay_life.titleMinChars,
    DOMESTIC_PLATFORM_SPECS.alipay_life.titleMaxChars,
  );
  const alipayDesc = clampPlatformDescription(
    summaryLead
      ? `${videoTitle}：${summaryLead}`
      : `${videoTitle}，实用记录与完整内容分享。`,
    DOMESTIC_PLATFORM_SPECS.alipay_life.descriptionMaxChars,
  );

  // 13) 新浪微博视频（扩展层，默认不勾选）：可选标题 <= 40 字，博文 <= 2000 字
  const weiboVideoTitle = sliceChars(videoTitle, DOMESTIC_PLATFORM_SPECS.weibo.titleMaxChars);
  const weiboVideoDesc = clampPlatformDescription(
    summaryLead ? `${videoTitle}：${summaryLead}` : `${videoTitle}，完整视频实录分享。`,
    600,
  );

  type VideoOnlyPlatform =
    | "douyin"
    | "weixin_channels"
    | "xiaohongshu"
    | "bilibili"
    | "kuaishou"
    | "toutiao"
    | "ixigua"
    | "baijiahao"
    | "penguin"
    | "dayu"
    | "taobao_guanghe"
    | "alipay_life"
    | "weibo";
  const byPlatform: Record<VideoOnlyPlatform, SocialPublishPlatformCopy> = {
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
    toutiao: {
      platform: "toutiao",
      enabled: false,
      title: toutiaoTitle,
      description: toutiaoDesc,
      tags: tags.slice(0, 5),
      declareOriginal: true,
      bilibiliTid: null,
      posterAtMs: null,
    },
    ixigua: {
      platform: "ixigua",
      enabled: false,
      title: ixiguaTitle,
      description: ixiguaDesc,
      tags: tags.slice(0, 5),
      declareOriginal: true,
      bilibiliTid: null,
      posterAtMs: null,
    },
    baijiahao: {
      platform: "baijiahao",
      enabled: false,
      title: baijiahaoTitle,
      description: baijiahaoDesc,
      tags: tags.slice(0, 5),
      declareOriginal: true,
      bilibiliTid: null,
      posterAtMs: null,
    },
    penguin: {
      platform: "penguin",
      enabled: false,
      title: penguinTitle,
      description: penguinDesc,
      tags: tags.slice(0, 5),
      declareOriginal: true,
      bilibiliTid: null,
      posterAtMs: null,
    },
    dayu: {
      platform: "dayu",
      enabled: false,
      title: dayuTitle,
      description: dayuDesc,
      tags: tags.slice(0, 5),
      declareOriginal: true,
      bilibiliTid: null,
      posterAtMs: null,
    },
    taobao_guanghe: {
      platform: "taobao_guanghe",
      enabled: false,
      title: guangheTitle,
      description: guangheDesc,
      tags: tags.slice(0, 5),
      declareOriginal: true,
      bilibiliTid: null,
      posterAtMs: null,
    },
    alipay_life: {
      platform: "alipay_life",
      enabled: false,
      title: alipayTitle,
      description: alipayDesc,
      tags: tags.slice(0, 5),
      declareOriginal: true,
      bilibiliTid: null,
      posterAtMs: null,
    },
    weibo: {
      platform: "weibo",
      enabled: false,
      title: weiboVideoTitle,
      description: weiboVideoDesc,
      tags: tags.slice(0, 5),
      declareOriginal: true,
      bilibiliTid: null,
      posterAtMs: null,
    },
  };

  return DOMESTIC_PLATFORM_ORDER.map(platform => byPlatform[platform as VideoOnlyPlatform]) as SocialPublishDraft["platforms"];
}

function buildGeneratedArticlePlatforms(resolved: ResolvedArticleRevision): SocialPublishDraft["platforms"] {
  const { articleTitle, content } = resolved;
  const fullBody = [
    content.text,
    ...(content.sections ?? []).map(sec => `${sec.title}\n${sec.text}`),
  ]
    .filter(Boolean)
    .join("\n\n");
  const leadSentences = extractSentencesFromText(fullBody, 4);
  const summaryLead = leadSentences.slice(0, 2).join("；");
  const tags = extractTopicTags(articleTitle, [], leadSentences);

  return ARTICLE_DOMESTIC_PLATFORM_ORDER.map((platform): SocialPublishPlatformCopy => {
    const spec = getPlatformSpecForModality(platform, "article");
    const enabled = platform === "wechat_mp" || platform === "zhihu";
    const fallbackSuffix =
      platform === "wechat_mp"
        ? "｜深度图文"
        : spec.titleMinChars >= 5
          ? "｜深度图文解析"
          : "｜专栏";
    const title = clampPlatformTitleWithMin(
      articleTitle,
      spec.titleMinChars,
      spec.titleMaxChars,
      fallbackSuffix,
    );
    const rawDesc =
      platform === "zhihu"
        ? summaryLead
          ? `${articleTitle}：${summaryLead}`
          : `${articleTitle}完整图文专栏稿。`
        : platform === "baidu_wenku"
          ? summaryLead
            ? `${articleTitle}：${summaryLead}`
            : `${articleTitle}完整排版文档。`
          : platform === "wechat_mp"
            ? summaryLead || `${articleTitle}核心观点与完整图文解析。`
            : summaryLead || `${articleTitle}完整图文内容分享。`;
    const descCap = platform === "zhihu" ? Math.min(600, spec.descriptionMaxChars) : spec.descriptionMaxChars;
    const description = clampPlatformDescription(rawDesc, descCap);
    const platformTags = spec.maxTags > 0 ? tags.slice(0, Math.min(5, spec.maxTags)) : [];

    let alternateTitles: string[] | undefined;
    if (platform === "baijiahao" || platform === "toutiao") {
      const defaultMaxAlt = platform === "baijiahao" ? 1 : 2;
      const suggested = suggestArticleAlternateTitles({
        title,
        summary: summaryLead || description,
        markdown: content.text,
        ...(content.sections ? { sections: content.sections } : {}),
        maxCount: Math.min(defaultMaxAlt, spec.maxAlternateTitles ?? 0),
        minChars: spec.titleMinChars,
        maxChars: spec.titleMaxChars,
      });
      if (suggested.length > 0) {
        alternateTitles = suggested;
      }
    }

    return {
      platform,
      enabled,
      title,
      description,
      tags: platformTags,
      declareOriginal: true,
      bilibiliTid: null,
      posterAtMs: null,
      ...(alternateTitles ? { alternateTitles } : {}),
      ...(platform === "baijiahao" ? { geoSummaryLead: true } : {}),
    };
  }) as SocialPublishDraft["platforms"];
}

function buildGeneratedImageSetPlatforms(
  ctx: SocialPublishContext,
  ownerId: string,
  resolved: ResolvedImageSetRevision,
): SocialPublishDraft["platforms"] {
  const { deckTitle, cards, artifact, creationBinding, workId } = resolved;
  const totalCards = cards.length;
  const cardCaptionLines = cards
    .map(c => sanitizeLine(c.item.caption ?? c.defaultCaption))
    .filter(Boolean);

  const scriptLines: string[] = [];
  if (creationBinding) {
    for (const ri of creationBinding.reviewInputs ?? []) {
      scriptLines.push(...readTextFromContentSource(ctx.db, ownerId, artifact.conversation_id, ri.source));
      if (scriptLines.length >= 4) break;
    }
    for (const src of creationBinding.inputSources ?? []) {
      if (scriptLines.length >= 4) break;
      scriptLines.push(...readTextFromContentSource(ctx.db, ownerId, artifact.conversation_id, src));
    }
  }
  if (scriptLines.length < 2 && workId) {
    const work = getWorkRow(ctx.db, ownerId, workId);
    if (work && work.conversation_id === artifact.conversation_id) {
      const state = parseCreationState(work);
      for (const group of state.groups) {
        for (const item of group.items) {
          if (item.role !== "content" || !item.approved) continue;
          scriptLines.push(
            ...readTextFromContentSource(ctx.db, ownerId, artifact.conversation_id, item.approved, {
              onlyScriptArtifacts: true,
            }),
          );
          if (scriptLines.length >= 4) break;
        }
        if (scriptLines.length >= 4) break;
      }
    }
  }

  const bulletPoints = [...scriptLines, ...cardCaptionLines].slice(0, 4);
  const summaryLead = bulletPoints.slice(0, 2).join("；");
  const tags = extractTopicTags(deckTitle, [], bulletPoints);
  const defaultCaptions = cards.map(c => c.defaultCaption);

  const richBodyBase = summaryLead
    ? `${deckTitle}（共 ${totalCards} 张高清图卡）：${summaryLead}`
    : `${deckTitle}（共 ${totalCards} 张高清图卡），核心要点与完整视觉卡片整理分享。`;

  return IMAGE_SET_DOMESTIC_PLATFORM_ORDER.map((platform): SocialPublishPlatformCopy => {
    const spec = getPlatformSpecForModality(platform, "image_set");
    const maxImages = spec.maxImages ?? 35;
    const recommendedIndices =
      totalCards > maxImages ? computeRecommendedImageIndices(totalCards, maxImages) : undefined;

    let title: string;
    if (platform === "weixin_channels") {
      title = normalizeWeixinChannelsShortTitle(deckTitle, "精选图文卡片分享");
    } else if (spec.titleMinChars === 0) {
      title = spec.titleMaxChars > 0 ? sliceChars(deckTitle, spec.titleMaxChars) : "";
    } else {
      title = clampPlatformTitleWithMin(
        deckTitle,
        spec.titleMinChars,
        spec.titleMaxChars,
        "｜图文干货整理",
      );
    }

    let description = clampPlatformDescription(richBodyBase, Math.min(spec.descriptionMaxChars, 600));
    const minDesc = spec.descriptionMinChars ?? 0;
    if (minDesc > 0 && countChars(description) < minDesc) {
      description = clampPlatformDescription(
        `${description}｜完整图文要点与高清卡片实录分享。`,
        spec.descriptionMaxChars,
      );
    }

    const platformTags = spec.maxTags === 0 ? [] : tags.slice(0, Math.min(5, spec.maxTags));
    const includePerImageCaptions = Boolean(spec.requiresPerImageCaption || platform === "dayu");

    return {
      platform,
      enabled: spec.tier === "primary",
      title,
      description,
      tags: platformTags,
      declareOriginal: true,
      bilibiliTid: null,
      posterAtMs: null,
      ...(recommendedIndices ? { selectedImageIndices: recommendedIndices } : {}),
      ...(includePerImageCaptions ? { imageCaptions: [...defaultCaptions] } : {}),
    };
  }) as SocialPublishDraft["platforms"];
}

function extractAudioSubtitleCues(
  ctx: SocialPublishContext,
  ownerId: string,
  resolved: ResolvedAudioRevision,
): SubtitleCue[] {
  return extractSubtitleCues(ctx, ownerId, {
    modality: "video",
    artifact: resolved.artifact,
    revisionRow: resolved.revisionRow,
    content: resolved.content,
    creationBinding: resolved.creationBinding,
    blob: resolved.blob,
    mimeType: resolved.mimeType,
    sizeBytes: resolved.sizeBytes,
    durationMs: resolved.durationMs,
    width: null,
    height: null,
    finalized: resolved.finalized,
    workId: resolved.workId,
    videoTitle: resolved.audioTitle,
  });
}

function extractAudioScriptLines(
  ctx: SocialPublishContext,
  ownerId: string,
  resolved: ResolvedAudioRevision,
): string[] {
  return extractAssociatedScriptLines(ctx, ownerId, {
    modality: "video",
    artifact: resolved.artifact,
    revisionRow: resolved.revisionRow,
    content: resolved.content,
    creationBinding: resolved.creationBinding,
    blob: resolved.blob,
    mimeType: resolved.mimeType,
    sizeBytes: resolved.sizeBytes,
    durationMs: resolved.durationMs,
    width: null,
    height: null,
    finalized: resolved.finalized,
    workId: resolved.workId,
    videoTitle: resolved.audioTitle,
  });
}

function buildDefaultAudioReleaseConfig(
  ctx: SocialPublishContext,
  ownerId: string,
  resolved: ResolvedAudioRevision,
): SocialPublishAudioReleaseConfig {
  let lyricsArtifactId: string | null = null;
  let lyricsRevisionId: string | null = null;
  if (resolved.content.subtitles?.track) {
    lyricsArtifactId = resolved.content.subtitles.track.artifactId;
    lyricsRevisionId = resolved.content.subtitles.track.revisionId;
  } else {
    const linked = stmt(
      ctx.db,
      `SELECT a.id AS artifact_id, r.id AS revision_id
         FROM artifact_revisions r
         JOIN artifacts a ON a.id = r.artifact_id
        WHERE a.owner_id = ?
          AND a.conversation_id = ?
          AND json_extract(r.content_json, '$.format') = 'subtitles'
          AND json_extract(r.content_json, '$.source.artifactId') = ?
          AND json_extract(r.content_json, '$.source.revisionId') = ?
        ORDER BY r.created_at DESC, r.revision_number DESC
        LIMIT 1`,
    ).get(ownerId, resolved.artifact.conversation_id, resolved.artifact.id, resolved.revisionRow.id) as
      | { artifact_id: string; revision_id: string }
      | undefined;
    if (linked) {
      lyricsArtifactId = linked.artifact_id;
      lyricsRevisionId = linked.revision_id;
    }
  }
  return {
    coverArtifactId: null,
    coverRevisionId: null,
    instrumentalArtifactId: null,
    instrumentalRevisionId: null,
    lyricsArtifactId,
    lyricsRevisionId,
    lyricsText: null,
    lyricist: null,
    composer: null,
    arranger: null,
    singer: null,
    genre: null,
    isInstrumental: false,
    isAiGenerated: true,
  };
}

interface ValidatedAudioReleaseResources {
  config: SocialPublishAudioReleaseConfig;
  cover: {
    artifactId: string;
    revisionId: string;
    blob: BlobRow;
    mimeType: ImageMime;
  } | null;
  instrumental: {
    artifactId: string;
    revisionId: string;
    blob: BlobRow;
    mimeType: string;
  } | null;
  lyrics: {
    artifactId: string | null;
    revisionId: string | null;
    lrcContent: string | null;
  };
}

function normalizeOptionalString(value: string | null | undefined, maxChars: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return sliceChars(trimmed, maxChars);
}

function formatPlainTextAsLrc(
  rawLyricsText: string,
  metadata: { title?: string; artist?: string },
): string {
  const cleaned = rawLyricsText.replace(/\r\n/g, "\n").trim();
  if (!cleaned) return "";
  if (/^\[\d{1,3}:\d{2}(?:\.\d{1,3})?\]/mu.test(cleaned)) {
    return cleaned.endsWith("\n") ? cleaned : `${cleaned}\n`;
  }
  const lines: string[] = [];
  if (metadata.title) {
    const safeTitle = metadata.title.replace(/[\r\n\]]+/g, " ").trim();
    if (safeTitle) lines.push(`[ti:${safeTitle}]`);
  }
  if (metadata.artist) {
    const safeArtist = metadata.artist.replace(/[\r\n\]]+/g, " ").trim();
    if (safeArtist) lines.push(`[ar:${safeArtist}]`);
  }
  const textLines = cleaned
    .split("\n")
    .map(l => l.trim())
    .filter(Boolean);
  for (let i = 0; i < textLines.length; i++) {
    const offsetSec = i * 3;
    const mm = String(Math.floor(offsetSec / 60)).padStart(2, "0");
    const ss = String(offsetSec % 60).padStart(2, "0");
    lines.push(`[${mm}:${ss}.00]${textLines[i]!}`);
  }
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

function validateAndResolveAudioRelease(
  ctx: SocialPublishContext,
  ownerId: string,
  resolved: ResolvedAudioRevision,
  rawConfig: SocialPublishAudioReleaseConfig | undefined,
  options: { requirePhysicalVerify: boolean; songTitle?: string | undefined },
): ValidatedAudioReleaseResources {
  const base = rawConfig ?? buildDefaultAudioReleaseConfig(ctx, ownerId, resolved);
  const cover = resolveOwnerImageCoverBlob(
    ctx.db,
    ctx.blobs,
    ownerId,
    base.coverArtifactId,
    base.coverRevisionId,
    options.requirePhysicalVerify || Boolean(ctx.blobs),
  );

  const hasInstArtifact = typeof base.instrumentalArtifactId === "string" && base.instrumentalArtifactId.trim().length > 0;
  const hasInstRevision = typeof base.instrumentalRevisionId === "string" && base.instrumentalRevisionId.trim().length > 0;
  if (hasInstArtifact !== hasInstRevision) {
    throw new AgentError(
      "INVALID_INPUT",
      "指定伴奏音频时必须同时提供 instrumentalArtifactId 与 instrumentalRevisionId。",
    );
  }
  let instrumental: ValidatedAudioReleaseResources["instrumental"] = null;
  if (hasInstArtifact && hasInstRevision) {
    const instArtId = base.instrumentalArtifactId!.trim();
    const instRevId = base.instrumentalRevisionId!.trim();
    if (instArtId === resolved.artifact.id && instRevId === resolved.revisionRow.id) {
      throw new AgentError("INVALID_INPUT", "伴奏音轨不能与当前主母带选择完全相同的修订，请选择独立伴奏文件或留空。");
    }
    const instArt = getArtifactRow(ctx.db, ownerId, instArtId);
    const instRevRow = instArt ? getRevisionRow(ctx.db, instArtId, instRevId) : undefined;
    if (!instArt || !instRevRow) {
      throw new AgentError("NOT_FOUND", "没有找到指定的伴奏音频产物或修订，或当前账号无权访问。");
    }
    const instRev = rowToArtifactRevision(instRevRow);
    if (instRev.content.format !== "media") {
      throw new AgentError("INVALID_INPUT", "所选伴奏修订不是媒体音轨文件。");
    }
    const instMime = instRev.content.mimeType.split(";", 1)[0]!.trim().toLowerCase();
    if (!AUDIO_MIME_PATTERN.test(instMime)) {
      throw new AgentError("INVALID_INPUT", "所选伴奏修订必须是音频格式（WAV / MP3 / M4A）。");
    }
    const instBlob = resolveBlobForVideoRevision(
      ctx,
      ownerId,
      instRev.content.blobId,
      options.requirePhysicalVerify || Boolean(ctx.blobs),
    );
    instrumental = {
      artifactId: instArtId,
      revisionId: instRevId,
      blob: instBlob,
      mimeType: instMime,
    };
  }

  const hasLyricsArtifact = typeof base.lyricsArtifactId === "string" && base.lyricsArtifactId.trim().length > 0;
  const hasLyricsRevision = typeof base.lyricsRevisionId === "string" && base.lyricsRevisionId.trim().length > 0;
  if (hasLyricsArtifact !== hasLyricsRevision) {
    throw new AgentError(
      "INVALID_INPUT",
      "指定歌词/字幕轨道时必须同时提供 lyricsArtifactId 与 lyricsRevisionId。",
    );
  }
  const singer = normalizeOptionalString(base.singer, 80);
  const titleMeta = options.songTitle ?? resolved.audioTitle;
  const lrcMeta = {
    ...(titleMeta ? { title: titleMeta } : {}),
    ...(singer ? { artist: singer } : {}),
  };

  let lyricsLrcContent: string | null = null;
  let validatedLyricsArtId: string | null = null;
  let validatedLyricsRevId: string | null = null;

  if (hasLyricsArtifact && hasLyricsRevision) {
    const lyrArtId = base.lyricsArtifactId!.trim();
    const lyrRevId = base.lyricsRevisionId!.trim();
    const lyrArt = getArtifactRow(ctx.db, ownerId, lyrArtId);
    const lyrRevRow = lyrArt ? getRevisionRow(ctx.db, lyrArtId, lyrRevId) : undefined;
    if (!lyrArt || !lyrRevRow) {
      throw new AgentError("NOT_FOUND", "没有找到指定的歌词/字幕产物或修订，或当前账号无权访问。");
    }
    const lyrRev = rowToArtifactRevision(lyrRevRow);
    if (lyrRev.content.format === "subtitles") {
      // 若字幕源关联了媒体修订且其底层媒体已被归档清理（purged_at IS NOT NULL），一并拦截
      const srcArt = getArtifactRow(ctx.db, ownerId, lyrRev.content.source.artifactId);
      const srcRevRow = srcArt
        ? getRevisionRow(ctx.db, lyrRev.content.source.artifactId, lyrRev.content.source.revisionId)
        : undefined;
      if (srcRevRow) {
        const srcRev = rowToArtifactRevision(srcRevRow);
        if (srcRev.content.format === "media") {
          const srcBlob = stmt(
            ctx.db,
            "SELECT purged_at FROM production_blobs WHERE id = ? AND owner_id = ?",
          ).get(srcRev.content.blobId, ownerId) as { purged_at: string | null } | undefined;
          if (srcBlob && srcBlob.purged_at !== null) {
            throw new AgentError("MEDIA_ARCHIVED", "所选歌词字幕轨关联的源音频已归档清理，请重新选择可用字幕轨。");
          }
        }
      }
      const rendered = subtitleText(normalizeCues(lyrRev.content.cues), "lrc", lrcMeta);
      lyricsLrcContent = rendered || null;
    } else if (lyrRev.content.format === "markdown") {
      lyricsLrcContent = formatPlainTextAsLrc(lyrRev.content.text, lrcMeta) || null;
    } else if (lyrRev.content.format === "media" && lyrRev.content.subtitles) {
      resolveBlobForVideoRevision(ctx, ownerId, lyrRev.content.blobId, false);
      const trackCues = readSubtitleTrackCues(
        ctx.db,
        ownerId,
        lyrArt.conversation_id,
        lyrRev.content.subtitles.track,
      );
      const rendered = subtitleText(trackCues, "lrc", lrcMeta);
      lyricsLrcContent = rendered || null;
    } else {
      throw new AgentError("INVALID_INPUT", "所选歌词产物必须是字幕轨（subtitles）或 Markdown 歌词稿。");
    }
    validatedLyricsArtId = lyrArtId;
    validatedLyricsRevId = lyrRevId;
  }

  const normalizedLyricsText =
    typeof base.lyricsText === "string" && base.lyricsText.trim().length > 0
      ? sliceChars(base.lyricsText.replace(/\r\n/g, "\n").trim(), 20_000)
      : null;
  if (normalizedLyricsText) {
    lyricsLrcContent = formatPlainTextAsLrc(normalizedLyricsText, lrcMeta) || lyricsLrcContent;
  } else if (!lyricsLrcContent && base.isInstrumental !== true) {
    const autoCues = extractAudioSubtitleCues(ctx, ownerId, resolved);
    if (autoCues.length > 0) {
      lyricsLrcContent = subtitleText(autoCues, "lrc", lrcMeta) || null;
    }
  }

  const normalizedConfig: SocialPublishAudioReleaseConfig = {
    coverArtifactId: cover?.artifactId ?? null,
    coverRevisionId: cover?.revisionId ?? null,
    instrumentalArtifactId: instrumental?.artifactId ?? null,
    instrumentalRevisionId: instrumental?.revisionId ?? null,
    lyricsArtifactId: validatedLyricsArtId,
    lyricsRevisionId: validatedLyricsRevId,
    lyricsText: normalizedLyricsText,
    lyricist: normalizeOptionalString(base.lyricist, 80),
    composer: normalizeOptionalString(base.composer, 80),
    arranger: normalizeOptionalString(base.arranger, 80),
    singer,
    genre: normalizeOptionalString(base.genre, 40),
    isInstrumental: Boolean(base.isInstrumental),
    isAiGenerated: base.isAiGenerated ?? true,
  };

  return {
    config: normalizedConfig,
    cover,
    instrumental,
    lyrics: {
      artifactId: validatedLyricsArtId,
      revisionId: validatedLyricsRevId,
      lrcContent: base.isInstrumental === true ? null : lyricsLrcContent,
    },
  };
}

function buildGeneratedPodcastPlatforms(
  ctx: SocialPublishContext,
  ownerId: string,
  resolved: ResolvedAudioRevision,
): SocialPublishDraft["platforms"] {
  const { audioTitle } = resolved;
  const cues = extractAudioSubtitleCues(ctx, ownerId, resolved);
  const scriptLines = extractAudioScriptLines(ctx, ownerId, resolved);
  const leadLines = cues.length > 0 ? cues.slice(0, 4).map(c => c.text) : scriptLines.slice(0, 4);
  const summary =
    leadLines.length > 0
      ? `本期播客围绕「${audioTitle}」展开深度对谈：${leadLines.slice(0, 3).join("；")}。`
      : `本期播客节目分享「${audioTitle}」完整音频与核心观点。`;

  const chapters: Array<{ offsetMs: number; title: string; speaker?: string | null }> = [];
  if (cues.length > 0) {
    const maxChapters = Math.min(6, cues.length);
    for (let i = 0; i < maxChapters; i++) {
      const idx =
        maxChapters === 1 ? 0 : Math.min(cues.length - 1, Math.round((i * (cues.length - 1)) / (maxChapters - 1)));
      const cue = cues[idx]!;
      const cleanTitle = sliceChars(cue.text.replace(/[。！？!?，,；;：:]+$/u, "").trim() || cue.text, 36);
      if (chapters.length === 0 || chapters.at(-1)!.offsetMs !== cue.startMs) {
        chapters.push({
          offsetMs: i === 0 ? 0 : cue.startMs,
          title: cleanTitle,
          ...(cue.speaker ? { speaker: cue.speaker } : {}),
        });
      }
    }
  } else {
    chapters.push({ offsetMs: 0, title: `${sliceChars(audioTitle, 32)} · 核心导览` });
  }

  const shownotes = buildPodcastShownotes({
    summary,
    chapters,
    ...(scriptLines.length > 0 ? { highlights: scriptLines.slice(0, 4) } : {}),
  });
  const tags = extractTopicTags(audioTitle, cues, scriptLines);

  return PODCAST_DOMESTIC_PLATFORM_ORDER.map((platform): SocialPublishPlatformCopy => {
    const spec = getPlatformSpecForModality(platform, "podcast_episode");
    const title = clampPlatformTitleWithMin(
      audioTitle,
      Math.max(1, spec.titleMinChars),
      spec.titleMaxChars,
      "｜播客完整版",
    );
    const description = clampPlatformDescription(shownotes.markdown, spec.descriptionMaxChars);
    const platformTags = spec.maxTags === 0 ? [] : tags.slice(0, Math.min(5, spec.maxTags));
    return {
      platform,
      enabled: spec.tier === "primary",
      title,
      description,
      tags: platformTags,
      declareOriginal: true,
      bilibiliTid: null,
      posterAtMs: null,
    };
  }) as SocialPublishDraft["platforms"];
}

function buildGeneratedMusicPlatforms(
  ctx: SocialPublishContext,
  ownerId: string,
  resolved: ResolvedAudioRevision,
): SocialPublishDraft["platforms"] {
  const { audioTitle } = resolved;
  const cues = extractAudioSubtitleCues(ctx, ownerId, resolved);
  const scriptLines = extractAudioScriptLines(ctx, ownerId, resolved);
  const lyricSample = cues.slice(0, 3).map(c => c.text).join(" / ");
  const releaseNotes = lyricSample
    ? `单曲《${audioTitle}》正式发行。精选歌词：${lyricSample}。`
    : scriptLines.length > 0
      ? `单曲《${audioTitle}》正式发行：${scriptLines.slice(0, 2).join("；")}。`
      : `单曲《${audioTitle}》母带音频与发行资料预填草稿。`;
  const baseTags = extractTopicTags(audioTitle, cues, scriptLines);

  return MUSIC_DOMESTIC_PLATFORM_ORDER.map((platform): SocialPublishPlatformCopy => {
    const spec = getPlatformSpecForModality(platform, "music_release");
    const title = clampPlatformTitleWithMin(
      audioTitle,
      Math.max(1, spec.titleMinChars),
      spec.titleMaxChars,
      "（原创单曲）",
    );
    const description = clampPlatformDescription(releaseNotes, spec.descriptionMaxChars);
    return {
      platform,
      enabled: true,
      title,
      description,
      tags: baseTags.slice(0, Math.min(4, spec.maxTags)),
      declareOriginal: true,
      bilibiliTid: null,
      posterAtMs: null,
    };
  }) as SocialPublishDraft["platforms"];
}

function buildGeneratedPlatformsForResolved(
  ctx: SocialPublishContext,
  ownerId: string,
  resolved: ResolvedPublishRevision,
): SocialPublishDraft["platforms"] {
  if (resolved.modality === "article") {
    return buildGeneratedArticlePlatforms(resolved);
  }
  if (resolved.modality === "image_set") {
    return buildGeneratedImageSetPlatforms(ctx, ownerId, resolved);
  }
  if (resolved.modality === "podcast_episode") {
    return buildGeneratedPodcastPlatforms(ctx, ownerId, resolved);
  }
  if (resolved.modality === "music_release") {
    return buildGeneratedMusicPlatforms(ctx, ownerId, resolved);
  }
  return buildGeneratedPlatforms(extractVideoMaterial(ctx, ownerId, resolved));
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
    ...(item.selectedImageIndices !== undefined
      ? { selectedImageIndices: [...item.selectedImageIndices] }
      : {}),
    ...(item.imageCaptions !== undefined
      ? { imageCaptions: item.imageCaptions.map(cap => cap.trim()) }
      : {}),
    ...(item.alternateTitles !== undefined
      ? {
          alternateTitles: item.alternateTitles
            .map(alt => alt.replace(/[\r\n]+/g, " ").trim())
            .filter(Boolean),
        }
      : {}),
    ...(item.geoSummaryLead !== undefined ? { geoSummaryLead: Boolean(item.geoSummaryLead) } : {}),
  })) as SocialPublishDraft["platforms"];
}

function rowToDispatch(db: AgentDatabase, row: DispatchRow): SocialPublishDispatch {
  const videoTicket = openStoredSecret(db, row.video_ticket);
  const targetsJson = openStoredSecret(db, row.targets_json);
  const openedDispatchTicket =
    typeof row.dispatch_ticket === "string" && row.dispatch_ticket.length > 0
      ? openStoredSecret(db, row.dispatch_ticket)
      : null;
  const assets =
    typeof row.assets_json === "string" && row.assets_json.length > 0
      ? (JSON.parse(openStoredSecret(db, row.assets_json)) as SocialPublishAsset[])
      : undefined;
  const isNonVideoModality = row.modality !== undefined && row.modality !== null && row.modality !== "video";
  const videoUrl = isNonVideoModality || !videoTicket
    ? ""
    : `/api/agent/v1/social-publish/tickets/${videoTicket}/video`;
  return {
    dispatchId: row.dispatch_id,
    artifactId: row.artifact_id,
    revisionId: row.revision_id,
    mode: row.mode,
    scheduledPublishAt: row.scheduled_publish_at,
    videoUrl,
    videoFileName: row.video_file_name,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    ticketExpiresAt: row.ticket_expires_at,
    targets: JSON.parse(targetsJson) as SocialPublishDispatch["targets"],
    ...(row.modality ? { modality: row.modality } : {}),
    ...(openedDispatchTicket
      ? {
          dispatchTicketUrl: `/api/agent/v1/social-publish/tickets/${openedDispatchTicket}/dispatch`,
          receiptsTicketUrl: `/api/agent/v1/social-publish/tickets/${openedDispatchTicket}/receipts`,
        }
      : {}),
    ...(assets ? { assets } : {}),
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
    `SELECT dispatch_id, video_ticket, dispatch_ticket, targets_json, assets_json
     FROM social_publish_dispatches
     WHERE ticket_expires_at <= ?
       AND (
         video_ticket <> ?
         OR (dispatch_ticket IS NOT NULL AND dispatch_ticket <> ?)
       )`,
  ).all(nowIso, EXPIRED_TICKET_PLACEHOLDER, EXPIRED_TICKET_PLACEHOLDER) as Array<{
    dispatch_id: string;
    video_ticket: string;
    dispatch_ticket: string | null;
    targets_json: string;
    assets_json: string | null;
  }>;

  let scrubbedDispatches = 0;
  const updateScrubbed = stmt(
    db,
    "UPDATE social_publish_dispatches SET video_ticket = ?, dispatch_ticket = ?, targets_json = ?, assets_json = ? WHERE dispatch_id = ?",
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
        nextTargetsJson = sealStoredSecret(db, canonicalJson(scrubbedTargets));
      }
    } catch (error) {
      console.warn(
        `[social-publish] failed to scrub targets_json for expired dispatchId=${row.dispatch_id}:`,
        error instanceof Error ? error.message : String(error),
      );
    }

    let nextAssetsJson = row.assets_json;
    if (typeof row.assets_json === "string" && row.assets_json.length > 0) {
      try {
        const openedAssets = openStoredSecret(db, row.assets_json);
        const parsedAssets = JSON.parse(openedAssets) as SocialPublishAsset[];
        if (Array.isArray(parsedAssets)) {
          const scrubbedAssets = parsedAssets.map(asset => ({
            ...asset,
            url: typeof asset.url === "string" ? scrubTicketUrlInString(asset.url) : asset.url,
          }));
          nextAssetsJson = sealStoredSecret(db, canonicalJson(scrubbedAssets));
        }
      } catch (error) {
        console.warn(
          `[social-publish] failed to scrub assets_json for expired dispatchId=${row.dispatch_id}:`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    const nextDispatchTicket = row.dispatch_ticket !== null ? EXPIRED_TICKET_PLACEHOLDER : null;
    updateScrubbed.run(
      EXPIRED_TICKET_PLACEHOLDER,
      nextDispatchTicket,
      nextTargetsJson,
      nextAssetsJson,
      row.dispatch_id,
    );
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
  resolved: ResolvedPublishRevision,
  draftState: {
    mode: SocialPublishMode;
    scheduledPublishAt: string | null;
    platforms: SocialPublishDraft["platforms"];
    audioRelease?: SocialPublishAudioReleaseConfig | undefined;
    updatedAt: string;
  },
): SocialPublishDraft {
  if (resolved.modality === "podcast_episode" || resolved.modality === "music_release") {
    return {
      artifactId: resolved.artifact.id,
      revisionId: resolved.revisionRow.id,
      revisionNumber: resolved.revisionRow.revision_number,
      videoTitle: resolved.audioTitle,
      blobId: resolved.blob.id,
      mimeType: resolved.mimeType,
      sizeBytes: resolved.sizeBytes,
      durationMs: resolved.durationMs,
      width: null,
      height: null,
      finalized: resolved.finalized,
      mode: draftState.mode,
      scheduledPublishAt: draftState.scheduledPublishAt,
      platforms: draftState.platforms,
      modality: resolved.modality,
      ...(draftState.audioRelease ? { audioRelease: draftState.audioRelease } : {}),
      updatedAt: draftState.updatedAt,
    };
  }
  if (resolved.modality === "article") {
    return {
      artifactId: resolved.artifact.id,
      revisionId: resolved.revisionRow.id,
      revisionNumber: resolved.revisionRow.revision_number,
      videoTitle: resolved.articleTitle,
      blobId: null,
      mimeType: resolved.mimeType,
      sizeBytes: resolved.sizeBytes,
      durationMs: null,
      width: null,
      height: null,
      finalized: resolved.finalized,
      mode: draftState.mode,
      scheduledPublishAt: draftState.scheduledPublishAt,
      platforms: draftState.platforms,
      modality: "article",
      updatedAt: draftState.updatedAt,
    };
  }
  if (resolved.modality === "image_set") {
    return {
      artifactId: resolved.artifact.id,
      revisionId: resolved.revisionRow.id,
      revisionNumber: resolved.revisionRow.revision_number,
      videoTitle: resolved.deckTitle,
      blobId: resolved.cards[0]!.blob.id,
      mimeType: resolved.mimeType,
      sizeBytes: resolved.sizeBytes,
      durationMs: null,
      width: resolved.width,
      height: resolved.height,
      finalized: resolved.finalized,
      mode: draftState.mode,
      scheduledPublishAt: draftState.scheduledPublishAt,
      platforms: draftState.platforms,
      modality: "image_set",
      imageItems: resolved.imageItems,
      updatedAt: draftState.updatedAt,
    };
  }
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
    modality: "video",
    updatedAt: draftState.updatedAt,
  };
}

function hydrateSavedPlatformsToFullMatrix(
  ctx: SocialPublishContext,
  ownerId: string,
  resolved: ResolvedPublishRevision,
  savedPlatforms: readonly SocialPublishPlatformCopy[],
): SocialPublishDraft["platforms"] {
  const modalityOrder = platformsForModality(resolved.modality);
  const savedPlatformSet = new Set(savedPlatforms.map(item => item.platform));
  const hasAllPlatforms = modalityOrder.every(platform => savedPlatformSet.has(platform));
  if (hasAllPlatforms) {
    return mergeSocialPublishPlatforms(savedPlatforms, savedPlatforms, resolved.modality) as SocialPublishDraft["platforms"];
  }
  const generatedDefaults = buildGeneratedPlatformsForResolved(ctx, ownerId, resolved);
  return mergeSocialPublishPlatforms(savedPlatforms, generatedDefaults, resolved.modality) as SocialPublishDraft["platforms"];
}

function parseStoredAudioModalityDraft(raw: string | null | undefined): StoredAudioModalityDraft | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredAudioModalityDraft>;
    if (!parsed || !Array.isArray(parsed.platforms)) return null;
    return {
      mode: parsed.mode === "auto_submit" ? "auto_submit" : "prefill_review",
      scheduledPublishAt: typeof parsed.scheduledPublishAt === "string" ? parsed.scheduledPublishAt : null,
      platforms: parsed.platforms,
      ...(parsed.audioRelease ? { audioRelease: parsed.audioRelease } : {}),
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date(0).toISOString(),
    };
  } catch {
    return null;
  }
}

function readSavedDraftSliceForResolved(
  saved: DraftRow | undefined,
  resolved: ResolvedPublishRevision,
): {
  mode: SocialPublishMode;
  scheduledPublishAt: string | null;
  platforms: SocialPublishPlatformCopy[];
  audioRelease?: SocialPublishAudioReleaseConfig;
  updatedAt: string;
} | null {
  if (!saved) return null;
  if (resolved.modality === "podcast_episode") {
    const fromPodcastCol = parseStoredAudioModalityDraft(saved.podcast_draft_json);
    if (fromPodcastCol) return fromPodcastCol;
    if (!saved.active_modality || saved.active_modality === "podcast_episode") {
      return {
        mode: saved.mode,
        scheduledPublishAt: saved.scheduled_publish_at,
        platforms: JSON.parse(saved.platforms_json) as SocialPublishPlatformCopy[],
        updatedAt: saved.updated_at,
      };
    }
    return null;
  }
  if (resolved.modality === "music_release") {
    const fromMusicCol = parseStoredAudioModalityDraft(saved.music_draft_json);
    if (fromMusicCol) return fromMusicCol;
    if (saved.active_modality === "music_release") {
      return {
        mode: saved.mode,
        scheduledPublishAt: saved.scheduled_publish_at,
        platforms: JSON.parse(saved.platforms_json) as SocialPublishPlatformCopy[],
        updatedAt: saved.updated_at,
      };
    }
    return null;
  }
  return {
    mode: saved.mode,
    scheduledPublishAt: saved.scheduled_publish_at,
    platforms: JSON.parse(saved.platforms_json) as SocialPublishPlatformCopy[],
    updatedAt: saved.updated_at,
  };
}

function persistSocialPublishDraftRow(
  db: AgentDatabase,
  ownerId: string,
  artifactId: string,
  revisionId: string,
  resolved: ResolvedPublishRevision,
  payload: {
    mode: SocialPublishMode;
    scheduledPublishAt: string | null;
    platforms: SocialPublishDraft["platforms"];
    audioRelease?: SocialPublishAudioReleaseConfig | undefined;
    updatedAt: string;
  },
): void {
  if (resolved.modality === "podcast_episode" || resolved.modality === "music_release") {
    const existing = stmt(
      db,
      `SELECT podcast_draft_json, music_draft_json FROM social_publish_drafts
        WHERE owner_id = ? AND artifact_id = ? AND revision_id = ?`,
    ).get(ownerId, artifactId, revisionId) as
      | { podcast_draft_json: string | null; music_draft_json: string | null }
      | undefined;

    const sliceJson = canonicalJson({
      mode: payload.mode,
      scheduledPublishAt: payload.scheduledPublishAt,
      platforms: payload.platforms,
      ...(payload.audioRelease ? { audioRelease: payload.audioRelease } : {}),
      updatedAt: payload.updatedAt,
    });
    const podcastDraftJson =
      resolved.modality === "podcast_episode" ? sliceJson : (existing?.podcast_draft_json ?? null);
    const musicDraftJson =
      resolved.modality === "music_release" ? sliceJson : (existing?.music_draft_json ?? null);

    stmt(
      db,
      `INSERT INTO social_publish_drafts(
         owner_id, artifact_id, revision_id, mode, scheduled_publish_at, platforms_json, updated_at,
         active_modality, podcast_draft_json, music_draft_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner_id, artifact_id, revision_id) DO UPDATE SET
         mode = excluded.mode,
         scheduled_publish_at = excluded.scheduled_publish_at,
         platforms_json = excluded.platforms_json,
         updated_at = excluded.updated_at,
         active_modality = excluded.active_modality,
         podcast_draft_json = excluded.podcast_draft_json,
         music_draft_json = excluded.music_draft_json`,
    ).run(
      ownerId,
      artifactId,
      revisionId,
      payload.mode,
      payload.scheduledPublishAt,
      canonicalJson(payload.platforms),
      payload.updatedAt,
      resolved.modality,
      podcastDraftJson,
      musicDraftJson,
    );
    return;
  }

  stmt(
    db,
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
    payload.mode,
    payload.scheduledPublishAt,
    canonicalJson(payload.platforms),
    payload.updatedAt,
  );
}

function mergeIncomingPlatformsForDraftPersistence(
  ctx: SocialPublishContext,
  ownerId: string,
  artifactId: string,
  revisionId: string,
  resolved: ResolvedPublishRevision,
  incomingNormalized: readonly SocialPublishPlatformCopy[],
): SocialPublishDraft["platforms"] {
  const modalityOrder = platformsForModality(resolved.modality);
  const incomingSet = new Set(incomingNormalized.map(item => item.platform));
  const hasAllPlatforms = modalityOrder.every(platform => incomingSet.has(platform));
  if (hasAllPlatforms) {
    return mergeSocialPublishPlatforms(incomingNormalized, incomingNormalized, resolved.modality) as SocialPublishDraft["platforms"];
  }
  const existingDraft = stmt(
    ctx.db,
    `SELECT * FROM social_publish_drafts
     WHERE owner_id = ? AND artifact_id = ? AND revision_id = ?`,
  ).get(ownerId, artifactId, revisionId) as DraftRow | undefined;
  const savedSlice = readSavedDraftSliceForResolved(existingDraft, resolved);
  let baseline: readonly SocialPublishPlatformCopy[];
  if (savedSlice) {
    baseline = hydrateSavedPlatformsToFullMatrix(ctx, ownerId, resolved, savedSlice.platforms);
  } else {
    baseline = buildGeneratedPlatformsForResolved(ctx, ownerId, resolved);
  }
  return mergeSocialPublishPlatforms(incomingNormalized, baseline, resolved.modality) as SocialPublishDraft["platforms"];
}

export function getSocialPublishView(
  ctx: SocialPublishContext,
  ownerId: string,
  artifactId: string,
  revisionId: string,
  requestedModality?: SocialPublishModality,
): SocialPublishView {
  const resolved = resolvePublishRevisionContext(ctx, ownerId, artifactId, revisionId, {
    requirePhysicalVerify: false,
    requestedModality,
  });
  const saved = stmt(
    ctx.db,
    `SELECT * FROM social_publish_drafts
     WHERE owner_id = ? AND artifact_id = ? AND revision_id = ?`,
  ).get(ownerId, artifactId, revisionId) as DraftRow | undefined;
  const savedSlice = readSavedDraftSliceForResolved(saved, resolved);

  const { nowIso } = nowFacts(ctx.clock);
  const isAudioModality = resolved.modality === "podcast_episode" || resolved.modality === "music_release";
  let audioRelease: SocialPublishAudioReleaseConfig | undefined;
  if (isAudioModality) {
    const fallbackAudioRelease = buildDefaultAudioReleaseConfig(ctx, ownerId, resolved);
    if (savedSlice?.audioRelease) {
      try {
        audioRelease = validateAndResolveAudioRelease(ctx, ownerId, resolved, savedSlice.audioRelease, {
          requirePhysicalVerify: false,
        }).config;
      } catch {
        audioRelease = fallbackAudioRelease;
      }
    } else {
      audioRelease = fallbackAudioRelease;
    }
  }

  let draft: SocialPublishDraft;
  if (savedSlice) {
    const hydratedPlatforms = hydrateSavedPlatformsToFullMatrix(ctx, ownerId, resolved, savedSlice.platforms);
    draft = assembleDraftDto(resolved, {
      mode: savedSlice.mode,
      scheduledPublishAt: savedSlice.scheduledPublishAt,
      platforms: hydratedPlatforms,
      audioRelease,
      updatedAt: savedSlice.updatedAt,
    });
  } else {
    const platforms = buildGeneratedPlatformsForResolved(ctx, ownerId, resolved);
    const defaultUpdatedAt = validatorFor("Time")(resolved.revisionRow.created_at).ok
      ? resolved.revisionRow.created_at
      : nowIso;
    draft = assembleDraftDto(resolved, {
      mode: "prefill_review",
      scheduledPublishAt: null,
      platforms,
      audioRelease,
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

  const resolved = resolvePublishRevisionContext(ctx, ownerId, artifactId, revisionId, {
    requirePhysicalVerify: false,
    requestedModality: input.modality,
  });
  const { nowIso, nowMs } = nowFacts(ctx.clock);
  const isAudioModality = resolved.modality === "podcast_episode" || resolved.modality === "music_release";

  let modeToSave: SocialPublishMode;
  let scheduledToSave: string | null;
  let platformsToSave: SocialPublishDraft["platforms"];
  let audioReleaseToSave: SocialPublishAudioReleaseConfig | undefined;

  if (input.resetToGenerated === true) {
    modeToSave = "prefill_review";
    scheduledToSave = null;
    platformsToSave = buildGeneratedPlatformsForResolved(ctx, ownerId, resolved);
    if (isAudioModality) {
      audioReleaseToSave = buildDefaultAudioReleaseConfig(ctx, ownerId, resolved);
    }
  } else {
    const scheduleIssue = validateScheduledPublishAt(input.scheduledPublishAt, nowMs);
    if (scheduleIssue) {
      throw new AgentError("INVALID_INPUT", scheduleIssue.message);
    }
    const platformIssues = validateSocialPublishPlatforms(input.platforms, {
      requireAtLeastOneEnabled: false,
      modality: resolved.modality,
      durationMs:
        resolved.modality === "video"
        || resolved.modality === "podcast_episode"
        || resolved.modality === "music_release"
          ? resolved.durationMs
          : null,
      sizeBytes: resolved.sizeBytes,
      ...(resolved.modality === "image_set"
        ? {
            imageCount: resolved.cards.length,
            imageCaptions: resolved.cards.map(c => c.defaultCaption),
          }
        : {}),
      ...(resolved.modality === "article"
        ? {
            articleCharCount: resolved.articleCharCount,
            imageCount: resolved.referencedImageCount,
          }
        : {}),
    });
    if (platformIssues.length > 0) {
      throw new AgentError("INVALID_INPUT", platformIssues.map(issue => issue.message).join(" "));
    }
    if (isAudioModality) {
      const existingSaved = stmt(
        ctx.db,
        `SELECT * FROM social_publish_drafts WHERE owner_id = ? AND artifact_id = ? AND revision_id = ?`,
      ).get(ownerId, artifactId, revisionId) as DraftRow | undefined;
      const priorAudioSlice = readSavedDraftSliceForResolved(existingSaved, resolved);
      audioReleaseToSave = validateAndResolveAudioRelease(
        ctx,
        ownerId,
        resolved,
        input.audioRelease ?? priorAudioSlice?.audioRelease,
        { requirePhysicalVerify: false },
      ).config;
    } else if (input.audioRelease !== undefined) {
      throw new AgentError("INVALID_INPUT", "仅音频分发体裁支持配置 audioRelease 伴随资产。");
    }
    modeToSave = input.mode;
    scheduledToSave = input.scheduledPublishAt;
    const normalizedIncoming = normalizePlatformCopies(input.platforms);
    platformsToSave = mergeIncomingPlatformsForDraftPersistence(
      ctx,
      ownerId,
      artifactId,
      revisionId,
      resolved,
      normalizedIncoming,
    );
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

    persistSocialPublishDraftRow(ctx.db, ownerId, artifactId, revisionId, resolved, {
      mode: modeToSave,
      scheduledPublishAt: scheduledToSave,
      platforms: platformsToSave,
      audioRelease: audioReleaseToSave,
      updatedAt: nowIso,
    });

    const draft = assembleDraftDto(resolved, {
      mode: modeToSave,
      scheduledPublishAt: scheduledToSave,
      platforms: platformsToSave,
      audioRelease: audioReleaseToSave,
      updatedAt: nowIso,
    });
    const recentDispatches = listRecentDispatches(ctx.db, ownerId, artifactId, revisionId);
    const view = assertContractShape("SocialPublishView", { draft, recentDispatches });
    storeSocialCommandReceipt(ctx.db, nowIso, ownerId, scopeKey, input.commandId, requestDigest, view);
    return view;
  }).immediate();
}

export function downloadArticleDocument(
  ctx: SocialPublishContext,
  ownerId: string,
  artifactId: string,
  revisionId: string,
  rawFormat: unknown,
): DownloadedArticleDocument {
  if (rawFormat !== "docx" && rawFormat !== "wechat_html" && rawFormat !== "md") {
    throw new AgentError("INVALID_INPUT", "导出文档格式仅支持 docx、wechat_html 或 md。");
  }
  const format: ArticleExportDocumentFormat = rawFormat;
  const resolved = resolvePublishRevisionContext(ctx, ownerId, artifactId, revisionId, {
    requirePhysicalVerify: format === "docx",
  });
  if (resolved.modality !== "article") {
    throw new AgentError("INVALID_INPUT", "仅支持对 Markdown 文稿修订导出文档。");
  }
  const revRef = {
    revisionNumber: resolved.revisionRow.revision_number,
    revisionId: resolved.revisionRow.id,
  };

  if (format === "md") {
    return {
      bytes: Buffer.from(resolved.cleanMarkdown, "utf8"),
      mimeType: "text/markdown; charset=utf-8",
      fileName: articleRevisionFileName(resolved.articleTitle, revRef, "md"),
    };
  }

  if (format === "wechat_html") {
    const imagesBySlot = new Map<string, WechatSlotImageRef>();
    for (const entry of resolved.embeddedMedia) {
      let url = `/api/agent/v1/blobs/${encodeURIComponent(entry.blob.id)}/content`;
      if (ctx.blobs) {
        ctx.blobs.verify(entry.blob);
        const imgBytes = readFileSync(ctx.blobs.filePath(entry.blob.digest));
        url = `data:${entry.mimeType};base64,${imgBytes.toString("base64")}`;
      }
      imagesBySlot.set(entry.item.slotKey, {
        url,
        ...(entry.item.caption !== undefined ? { caption: entry.item.caption } : {}),
      });
    }
    const rendered = renderWechatInlineHtml({
      title: resolved.articleTitle,
      markdown: resolved.content.text,
      ...(resolved.content.sections ? { sections: resolved.content.sections } : {}),
      imagesBySlot,
      stripExternalLinks: true,
    });
    return {
      bytes: Buffer.from(rendered.html, "utf8"),
      mimeType: "text/html; charset=utf-8",
      fileName: articleRevisionFileName(resolved.articleTitle, revRef, "html"),
    };
  }

  const docxImagesBySlot = new Map<string, DocxSlotImageInput>();
  if (resolved.embeddedMedia.length > 0 && !ctx.blobs) {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "媒体存储未配置，无法读取文稿内嵌图片生成 Word 文档。");
  }
  for (const entry of resolved.embeddedMedia) {
    ctx.blobs!.verify(entry.blob);
    const bytes = readFileSync(ctx.blobs!.filePath(entry.blob.digest));
    docxImagesBySlot.set(entry.item.slotKey, {
      bytes,
      mimeType: entry.mimeType,
      ...(entry.item.width !== undefined ? { width: entry.item.width } : {}),
      ...(entry.item.height !== undefined ? { height: entry.item.height } : {}),
      ...(entry.item.caption !== undefined ? { caption: entry.item.caption } : {}),
    });
  }
  const defaultAuthor = getWechatMpDefaultAuthor(ctx.db, ownerId);
  const docxBytes = buildArticleDocx({
    title: resolved.articleTitle,
    author: defaultAuthor,
    markdown: resolved.content.text,
    ...(resolved.content.sections ? { sections: resolved.content.sections } : {}),
    imagesBySlot: docxImagesBySlot,
  });
  return {
    bytes: docxBytes,
    mimeType: DOCX_MIME_TYPE,
    fileName: articleRevisionFileName(resolved.articleTitle, revRef, "docx"),
  };
}

// —— 纯 Node 零依赖套图 ZIP 打包器（用于 GET /artifacts/:artifactId/revisions/:revisionId/images.zip） ——

const ZIP_CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function zipCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = ZIP_CRC32_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function imageExtForMime(mimeType: ImageMime): "png" | "jpg" | "webp" {
  if (mimeType === "image/jpeg") return "jpg";
  if (mimeType === "image/webp") return "webp";
  return "png";
}

function buildStoredZipArchive(entries: ReadonlyArray<{ name: string; data: Buffer }>): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let localOffset = 0;
  const dosTime = 0x0000;
  const dosDate = 0x599d; // 固定确定性时间戳（2026-12-29）

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const data = entry.data;
    const checksum = zipCrc32(data);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 文件名标志位
    localHeader.writeUInt16LE(0, 8); // STORE 无损零重压缩
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(data.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localChunks.push(localHeader, nameBytes, data);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(data.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(localOffset, 42);

    centralChunks.push(centralHeader, nameBytes);
    localOffset += 30 + nameBytes.length + data.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDir, eocd]);
}

export function downloadImageSetZip(
  ctx: SocialPublishContext,
  ownerId: string,
  artifactId: string,
  revisionId: string,
): DownloadedArticleDocument {
  const resolved = resolvePublishRevisionContext(ctx, ownerId, artifactId, revisionId, {
    requirePhysicalVerify: true,
  });
  if (resolved.modality !== "image_set") {
    throw new AgentError("INVALID_INPUT", "仅支持对有序套图或单张图片修订打包下载 ZIP 归档。");
  }
  if (!ctx.blobs) {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "媒体存储未配置，无法读取套图文件打包 ZIP。");
  }

  const padWidth = Math.max(2, String(resolved.cards.length).length);
  const zipEntries: Array<{ name: string; data: Buffer }> = [];
  const manifestItems: Array<{
    index: number;
    fileName: string;
    itemId: string;
    mimeType: ImageMime;
    width: number;
    height: number;
    caption: string;
  }> = [];
  const readmeLines: string[] = [
    `${resolved.deckTitle}（v${resolved.revisionRow.revision_number}，共 ${resolved.cards.length} 张）`,
    "",
  ];

  for (let i = 0; i < resolved.cards.length; i++) {
    const card = resolved.cards[i]!;
    ctx.blobs.verify(card.blob);
    const bytes = readFileSync(ctx.blobs.filePath(card.blob.digest));
    const ext = imageExtForMime(card.mimeType);
    const entryName = `${String(i + 1).padStart(padWidth, "0")}.${ext}`;
    const caption = (card.item.caption ?? card.defaultCaption).trim();
    zipEntries.push({ name: entryName, data: bytes });
    manifestItems.push({
      index: i + 1,
      fileName: entryName,
      itemId: card.item.itemId,
      mimeType: card.mimeType,
      width: card.item.width,
      height: card.item.height,
      caption,
    });
    readmeLines.push(`${entryName}: ${caption}`);
  }

  const captionsJson = JSON.stringify(
    {
      title: resolved.deckTitle,
      artifactId,
      revisionId,
      revisionNumber: resolved.revisionRow.revision_number,
      count: resolved.cards.length,
      items: manifestItems,
    },
    null,
    2,
  );
  zipEntries.push({ name: "captions.json", data: Buffer.from(`${captionsJson}\n`, "utf8") });
  zipEntries.push({ name: "README.txt", data: Buffer.from(`${readmeLines.join("\n")}\n`, "utf8") });

  const zipBytes = buildStoredZipArchive(zipEntries);
  const revRef = {
    revisionNumber: resolved.revisionRow.revision_number,
    revisionId: resolved.revisionRow.id,
  };
  return {
    bytes: zipBytes,
    mimeType: "application/zip",
    fileName: articleRevisionFileName(resolved.deckTitle, revRef, "zip"),
  };
}

async function createImageSetSocialPublishDispatch(
  ctx: SocialPublishContext,
  ownerId: string,
  artifactId: string,
  revisionId: string,
  input: CreateSocialPublishDispatchInput,
  scopeKey: string,
  requestDigest: string,
  resolved: ResolvedImageSetRevision,
): Promise<SocialPublishDispatch> {
  if (!ctx.blobs) {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "媒体存储未配置，无法创建外发套图资产票据。");
  }
  const { nowMs } = nowFacts(ctx.clock);
  const scheduleIssue = validateScheduledPublishAt(input.scheduledPublishAt, nowMs);
  if (scheduleIssue) {
    throw new AgentError("INVALID_INPUT", scheduleIssue.message);
  }
  const platformIssues = validateSocialPublishPlatforms(input.platforms, {
    requireAtLeastOneEnabled: true,
    modality: "image_set",
    sizeBytes: resolved.sizeBytes,
    imageCount: resolved.cards.length,
    imageCaptions: resolved.cards.map(c => c.defaultCaption),
  });
  if (platformIssues.length > 0) {
    throw new AgentError("INVALID_INPUT", platformIssues.map(issue => issue.message).join(" "));
  }

  const rateWindowStartIso = new Date(nowMs - DISPATCH_RATE_LIMIT_WINDOW_MS).toISOString();
  const precheckCount = Number(
    stmt(
      ctx.db,
      `SELECT COUNT(*) FROM social_publish_dispatches
       WHERE owner_id = ? AND created_at > ?`,
    )
      .pluck()
      .get(ownerId, rateWindowStartIso),
  );
  if (precheckCount >= DISPATCH_RATE_LIMIT_MAX) {
    throw new AgentError("QUEUE_FULL", "创建分发投递过于频繁，请稍后再试。", { retryAction: "wait" });
  }

  const normalizedIncoming = normalizePlatformCopies(input.platforms);
  const enabledPlatforms = normalizedIncoming.filter(item => item.enabled);
  const wechatTargetInput = enabledPlatforms.find(item => item.platform === "wechat_mp");
  if (wechatTargetInput && !hasWechatMpConnection(ctx.db, ownerId)) {
    throw new AgentError(
      "INVALID_INPUT",
      "尚未配置微信公众号连接（AppID 与 AppSecret），请先在公众号连接卡片完成配置后再推送小绿书。",
    );
  }

  for (const card of resolved.cards) {
    ctx.blobs.verify(card.blob);
  }

  const draftPlatformsToPersist = mergeIncomingPlatformsForDraftPersistence(
    ctx,
    ownerId,
    artifactId,
    revisionId,
    resolved,
    normalizedIncoming,
  );

  const allCardIndices = Array.from({ length: resolved.cards.length }, (_, idx) => idx);
  const penguinEnabled = enabledPlatforms.find(item => item.platform === "penguin");
  const dayuEnabled = enabledPlatforms.find(item => item.platform === "dayu");

  const resolveCaptionForCard = (cardIdx: number): string => {
    const pCap = penguinEnabled?.imageCaptions?.[cardIdx]?.trim();
    if (pCap) return pCap;
    const dCap = dayuEnabled?.imageCaptions?.[cardIdx]?.trim();
    if (dCap) return dCap;
    const rawCap = resolved.cards[cardIdx]?.item.caption?.trim();
    if (rawCap) return rawCap;
    return resolved.cards[cardIdx]?.defaultCaption ?? "";
  };

  let wechatOutcome: {
    status: SocialPublishDispatchTargetStatus;
    externalDraftId: string | null;
    note: string | null;
  } | null = null;

  // 严禁在 SQLite 写事务内等待外部微信 HTTPS 请求：发起前再次同步核对幂等回执与限流窗口，再在事务外推送小绿书 newspic 草稿箱
  if (wechatTargetInput) {
    const prePushFacts = nowFacts(ctx.clock);
    const prePushReplay = checkSocialCommandReceipt<SocialPublishDispatch>(
      ctx.db,
      ownerId,
      scopeKey,
      input.commandId,
      requestDigest,
    );
    if (prePushReplay) {
      const replayExpiresMs = Date.parse(prePushReplay.ticketExpiresAt);
      if (!Number.isFinite(replayExpiresMs) || replayExpiresMs <= prePushFacts.nowMs) {
        throw new AgentError("STALE_REVISION", "原分发投递票据已过期，请使用新的命令重新发起分发。");
      }
      return prePushReplay;
    }
    const prePushWindowIso = new Date(prePushFacts.nowMs - DISPATCH_RATE_LIMIT_WINDOW_MS).toISOString();
    const prePushDispatchCount = Number(
      stmt(ctx.db, "SELECT COUNT(*) FROM social_publish_dispatches WHERE owner_id = ? AND created_at > ?")
        .pluck()
        .get(ownerId, prePushWindowIso),
    );
    if (prePushDispatchCount >= DISPATCH_RATE_LIMIT_MAX) {
      throw new AgentError("QUEUE_FULL", "创建分发投递过于频繁，请稍后再试。", { retryAction: "wait" });
    }

    const wxIndices = wechatTargetInput.selectedImageIndices ?? allCardIndices;
    const padWidth = Math.max(2, String(resolved.cards.length).length);
    const wxImages: WechatImageSetCardInput[] = wxIndices.map(cardIdx => {
      const card = resolved.cards[cardIdx]!;
      const ext = imageExtForMime(card.mimeType);
      return {
        blobDigest: card.blob.digest,
        mimeType: card.mimeType,
        bytes: readFileSync(ctx.blobs!.filePath(card.blob.digest)),
        fileName: `card-${String(cardIdx + 1).padStart(padWidth, "0")}.${ext}`,
        caption: resolveCaptionForCard(cardIdx),
      };
    });

    try {
      const pushed = await pushImageSetToWechatDraftBox(
        {
          db: ctx.db,
          clock: ctx.clock,
          fetchImpl: ctx.wechatFetchImpl,
          egressIpHint: ctx.egressIpHint,
        },
        ownerId,
        {
          title: wechatTargetInput.title,
          content: wechatTargetInput.description,
          tags: wechatTargetInput.tags,
          images: wxImages,
        },
      );
      wechatOutcome = {
        status: "prefilled",
        externalDraftId: pushed.mediaId,
        note: sliceChars(
          `已直推 ${wxImages.length} 张图卡入微信公众号小绿书草稿箱（media_id=${pushed.mediaId}），请前往公众平台草稿箱核对发表。`,
          500,
        ),
      };
    } catch (error) {
      if (error instanceof WechatMpPushError) {
        wechatOutcome = {
          status: "failed",
          externalDraftId: null,
          note: sliceChars(error.message, 500),
        };
      } else {
        throw error;
      }
    }
  }

  const commitFacts = nowFacts(ctx.clock);
  const commitIso = commitFacts.nowIso;
  const commitMs = commitFacts.nowMs;
  const ticketExpiresAt = new Date(commitMs + resolveSocialPublishTicketTtlMs(resolved.sizeBytes)).toISOString();
  const commitRateWindowIso = new Date(commitMs - DISPATCH_RATE_LIMIT_WINDOW_MS).toISOString();

  const dispatchId = newAgentId("spd");
  const dispatchTicket = generateMediaTicket();
  const padWidth = Math.max(2, String(resolved.cards.length).length);

  const assetTicketsToInsert: Array<{
    ticket: string;
    blobId: string;
    ordinal: number;
    assetKey: string;
    fileName: string;
    mimeType: string;
  }> = [];
  const assets: SocialPublishAsset[] = [];

  for (let i = 0; i < resolved.cards.length; i++) {
    const card = resolved.cards[i]!;
    const assetTicket = generateMediaTicket();
    const assetKey = `image:${i}`;
    const ext = imageExtForMime(card.mimeType);
    const fileName = `card-${String(i + 1).padStart(padWidth, "0")}.${ext}`;
    assetTicketsToInsert.push({
      ticket: assetTicket,
      blobId: card.blob.id,
      ordinal: i,
      assetKey,
      fileName,
      mimeType: card.mimeType,
    });
    assets.push({
      assetKey,
      role: "image_item",
      ordinal: i,
      url: `/api/agent/v1/social-publish/tickets/${assetTicket}/asset`,
      fileName,
      mimeType: card.mimeType,
      sizeBytes: card.blob.size_bytes,
      caption: resolveCaptionForCard(i),
    });
  }

  const primaryFileName = assets[0]!.fileName;
  const targets = enabledPlatforms.map(item => {
    const spec = getPlatformSpecForModality(item.platform, "image_set");
    const isWechat = item.platform === "wechat_mp";
    const selectedIndices = item.selectedImageIndices ?? allCardIndices;
    const targetAssetKeys = isWechat ? undefined : selectedIndices.map(idx => `image:${idx}`);
    const target: SocialPublishDispatchTarget = {
      platform: item.platform,
      channel: spec.channel,
      creatorUploadUrl: spec.creatorUploadUrl,
      title: item.title,
      description: item.description,
      tags: item.tags,
      declareOriginal: item.declareOriginal,
      bilibiliTid: null,
      posterUrl: "",
      customPoster: false,
      ...(spec.doubleHashTag ? { doubleHashTag: true } : {}),
      ...(targetAssetKeys ? { targetAssetKeys } : {}),
      status: isWechat && wechatOutcome ? wechatOutcome.status : "pending",
      externalDraftId: isWechat && wechatOutcome ? wechatOutcome.externalDraftId : null,
      note: isWechat && wechatOutcome ? wechatOutcome.note : null,
      updatedAt: commitIso,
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
      if (!Number.isFinite(replayExpiresMs) || replayExpiresMs <= commitMs) {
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
        .get(ownerId, commitRateWindowIso),
    );
    if (!wechatOutcome && recentDispatchCount >= DISPATCH_RATE_LIMIT_MAX) {
      throw new AgentError("QUEUE_FULL", "创建分发投递过于频繁，请稍后再试。", { retryAction: "wait" });
    }

    sweepExpiredSocialPublishTickets(ctx.db, commitIso);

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
      canonicalJson(draftPlatformsToPersist),
      commitIso,
    );

    const sealedDispatchTicket = sealStoredSecret(ctx.db, dispatchTicket);
    const sealedTargetsJson = sealStoredSecret(ctx.db, canonicalJson(targets));
    const sealedAssetsJson = sealStoredSecret(ctx.db, canonicalJson(assets));
    stmt(
      ctx.db,
      `INSERT INTO social_publish_dispatches(
         dispatch_id, owner_id, artifact_id, revision_id, mode, scheduled_publish_at,
         video_file_name, mime_type, size_bytes, video_ticket, ticket_expires_at, targets_json, created_at,
         modality, dispatch_ticket, assets_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      dispatchId,
      ownerId,
      artifactId,
      revisionId,
      input.mode,
      input.scheduledPublishAt,
      primaryFileName,
      resolved.mimeType,
      resolved.sizeBytes,
      EXPIRED_TICKET_PLACEHOLDER,
      ticketExpiresAt,
      sealedTargetsJson,
      commitIso,
      "image_set",
      sealedDispatchTicket,
      sealedAssetsJson,
    );

    const insertTicket = stmt(
      ctx.db,
      `INSERT INTO social_publish_tickets(
         ticket, dispatch_id, owner_id, blob_id, kind, poster_at_ms, file_name, mime_type, expires_at, created_at, ordinal, asset_key
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertTicket.run(
      hashSocialPublishTicket(dispatchTicket),
      dispatchId,
      ownerId,
      null,
      "dispatch",
      null,
      "dispatch.json",
      "application/json",
      ticketExpiresAt,
      commitIso,
      0,
      "dispatch",
    );
    for (const assetTicket of assetTicketsToInsert) {
      insertTicket.run(
        hashSocialPublishTicket(assetTicket.ticket),
        dispatchId,
        ownerId,
        assetTicket.blobId,
        "asset",
        null,
        assetTicket.fileName,
        assetTicket.mimeType,
        ticketExpiresAt,
        commitIso,
        assetTicket.ordinal,
        assetTicket.assetKey,
      );
    }

    const dispatch: SocialPublishDispatch = assertContractShape("SocialPublishDispatch", {
      dispatchId,
      artifactId,
      revisionId,
      mode: input.mode,
      scheduledPublishAt: input.scheduledPublishAt,
      videoUrl: "",
      videoFileName: primaryFileName,
      mimeType: resolved.mimeType,
      sizeBytes: resolved.sizeBytes,
      ticketExpiresAt,
      targets,
      modality: "image_set",
      dispatchTicketUrl: `/api/agent/v1/social-publish/tickets/${dispatchTicket}/dispatch`,
      receiptsTicketUrl: `/api/agent/v1/social-publish/tickets/${dispatchTicket}/receipts`,
      assets,
      createdAt: commitIso,
    });
    storeSocialCommandReceipt(ctx.db, commitIso, ownerId, scopeKey, input.commandId, requestDigest, dispatch);
    return dispatch;
  }).immediate();
}

const ARTICLE_DISPATCH_NETDISK_OR_BARE_URL_RE = new RegExp(
  [
    String.raw`<?(?:https?:\/\/)?(?:www\.)?(?:pan\.baidu\.com|pan\.quark\.cn|aliyundrive\.com|alipan\.com|(?:[A-Za-z0-9-]+\.)?lanzou[A-Za-z0-9]*\.com|123pan\.com|drive\.uc\.cn|cloud\.189\.cn)\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+>?(?:[\s，,；;、/|（(【[]*(?:(?:网盘|分享)?(?:提取码|访问码|分享密码|密码))\s*[:：]?\s*[A-Za-z0-9]{4,8}[\s)）】\]]*)?`,
    String.raw`<?https?:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+>?(?:[\s，,；;（(]*(?:提取码|访问码)\s*[:：]?\s*[A-Za-z0-9]{4,8}[\s)）]*)?`,
    String.raw`(?<![A-Za-z0-9_@.-])www\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?:\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]*)?(?:[\s，,；;（(]*(?:提取码|访问码)\s*[:：]?\s*[A-Za-z0-9]{4,8}[\s)）]*)?`,
    String.raw`(?:百度|夸克|阿里|蓝奏)(?:网盘|云盘)?\s*提取码\s*[:：]?\s*[A-Za-z0-9]{4,8}(?![A-Za-z0-9])`,
    String.raw`提取码\s*[:：]\s*[A-Za-z0-9]{4,8}(?![A-Za-z0-9])`,
  ].join("|"),
  "gi",
);

const ARTICLE_DISPATCH_LEAD_GEN_PATTERNS: readonly RegExp[] = [
  /(?:加我?|添加|私信|联系|扫码加|备注)?(?:个人|客服|助理|老师|作者)?\s*微信号\s*[:：]?\s*[A-Za-z0-9_-]{5,28}/gi,
  /(?:加我?|添加|私信|联系|扫码加|备注)(?:个人|客服|助理|老师|作者)?\s*(?:微信|威信|V信|薇信|vx|VX|Vx)(?:号)?\s*[:：]?\s*[A-Za-z0-9_-]{4,28}/gi,
  /(?:加我?|添加|私信|联系|扫码加|备注)(?:个人|客服|助理|老师|作者)?\s*\+[Vv](?:号\s*[:：]?\s*|\s*[:：]\s*|\s+)[A-Za-z0-9_-]{4,28}/g,
  /(?<![A-Za-z0-9_])(?:威信|V信|薇信)(?:号)?\s*[:：]?\s*[A-Za-z0-9_-]{4,28}/gi,
  /(?<![A-Za-z0-9_+])\+[Vv](?:号\s*[:：]?\s*|\s*[:：]\s*|\s+)[A-Za-z0-9_-]{4,28}/g,
  /(?<![A-Za-z0-9_])(?:微信|vx|VX|Vx)\s*[:：]\s*[A-Za-z0-9_-]{4,28}/g,
  /(?<![A-Za-z0-9_])(?:vx|VX)\s+[A-Za-z][A-Za-z0-9_-]{3,27}/g,
  /(?:(?:加|进|入|联系|官方|交流|粉丝|读者)\s*)?(?<![A-Za-z0-9_])(?:QQ群|qq群|扣扣群|企鹅群)(?:号)?\s*[:：]?\s*[1-9]\d{4,11}(?!\d)/g,
  /(?:(?:加|联系)(?:我|客服|助理)?\s*)(?<![A-Za-z0-9_])(?:QQ|qq|扣扣)(?:号)?\s*[:：]?\s*[1-9]\d{4,11}(?!\d)/g,
  /(?<![A-Za-z0-9_])(?:QQ|qq|扣扣)(?:号)?\s*[:：]\s*[1-9]\d{4,11}(?!\d)/g,
  /(?:联系电话|咨询电话|客服电话|商务电话|合作电话|热线电话|联系手机|手机号|手机|电话)\s*[:：]?\s*(?:\+?86[-\s]?)?1[3-9]\d[-\s]?\d{4}[-\s]?\d{4}(?!\d)/g,
];

function splitDispatchUrlCoreAndTrailing(rawMatch: string): { core: string; trailing: string } {
  if (/(?:提取码|访问码|密码)\s*[:：]?\s*[A-Za-z0-9]{4,8}[\s)）】\]]*$/i.test(rawMatch)) {
    return { core: rawMatch, trailing: "" };
  }
  if (rawMatch.startsWith("<") && rawMatch.endsWith(">")) {
    return { core: rawMatch, trailing: "" };
  }
  const countToken = (s: string, ch: string): number => {
    let n = 0;
    for (let i = 0; i < s.length; i++) if (s[i] === ch) n += 1;
    return n;
  };
  let core = rawMatch;
  let trailing = "";
  while (core.length > 0) {
    const last = core.at(-1)!;
    if (/[.,;:!?'"`]/.test(last)) {
      trailing = last + trailing;
      core = core.slice(0, -1);
      continue;
    }
    if (last === ")" && countToken(core, ")") > countToken(core, "(")) {
      trailing = last + trailing;
      core = core.slice(0, -1);
      continue;
    }
    if (last === "]" && countToken(core, "]") > countToken(core, "[")) {
      trailing = last + trailing;
      core = core.slice(0, -1);
      continue;
    }
    break;
  }
  return { core, trailing };
}

function tidySanitizedMarkdownFragment(raw: string): string {
  return raw
    .replace(/\[配图：\s*[,，;；、/|]*\s*\]/g, "[配图]")
    .replace(/（\s*[,，;；、/|]*\s*）|\(\s*[,，;；、/|]*\s*\)|【\s*[,，;；、/|]*\s*】/g, "")
    .replace(/([，,；;、])\s*[，,；;、]+/g, "$1")
    .replace(/([。！？!?])\s*[，,；;、]+/g, "$1")
    .replace(/[ \t]+([，。！？；：、）】》])/g, "$1")
    .replace(/([（【《])[ \t]+/g, "$1")
    .replace(/[ \t]{2,}/g, " ");
}

function unwrapExternalMarkdownLinksInNonCode(segment: string): string {
  let out = "";
  let i = 0;
  while (i < segment.length) {
    const isImage = segment[i] === "!" && segment[i + 1] === "[";
    const openBracket = isImage ? i + 1 : segment[i] === "[" ? i : -1;
    if (openBracket === -1) {
      out += segment[i]!;
      i += 1;
      continue;
    }
    let depth = 0;
    let closeBracket = -1;
    for (let j = openBracket; j < segment.length; j++) {
      if (segment[j] === "\\") {
        j += 1;
        continue;
      }
      if (segment[j] === "[") depth += 1;
      else if (segment[j] === "]") {
        depth -= 1;
        if (depth === 0) {
          closeBracket = j;
          break;
        }
      }
    }
    if (closeBracket === -1 || segment[closeBracket + 1] !== "(") {
      out += segment[i]!;
      i += 1;
      continue;
    }
    let parenDepth = 0;
    let closeParen = -1;
    for (let j = closeBracket + 1; j < segment.length; j++) {
      if (segment[j] === "\\") {
        j += 1;
        continue;
      }
      if (segment[j] === "(") parenDepth += 1;
      else if (segment[j] === ")") {
        parenDepth -= 1;
        if (parenDepth === 0) {
          closeParen = j;
          break;
        }
      }
    }
    if (closeParen === -1) {
      out += segment[i]!;
      i += 1;
      continue;
    }
    const label = segment.slice(openBracket + 1, closeBracket);
    const rawTarget = segment.slice(closeBracket + 2, closeParen).trim();
    if (isImage) {
      const cleanAlt = label.trim();
      out += cleanAlt ? `[配图：${cleanAlt}]` : "[配图]";
    } else if (rawTarget.startsWith("#")) {
      out += segment.slice(i, closeParen + 1);
    } else {
      out += unwrapExternalMarkdownLinksInNonCode(label);
    }
    i = closeParen + 1;
  }
  return out;
}

function sanitizeMarkdownNonCodeSegment(segment: string): string {
  const unwrapped = unwrapExternalMarkdownLinksInNonCode(segment);
  const parts = unwrapped.split(/(\*{1,3}|~~)/g);
  const leaves: Array<{ text: string }> = [];
  const leafIndices: number[] = [];
  for (let idx = 0; idx < parts.length; idx++) {
    const part = parts[idx]!;
    if (part === "*" || part === "**" || part === "***" || part === "~~") continue;
    leafIndices.push(idx);
    leaves.push({ text: part });
  }
  if (leaves.length === 0) return unwrapped;

  let combined = "";
  let owners: number[] = [];
  for (let li = 0; li < leaves.length; li++) {
    const chunk = leaves[li]!.text;
    combined += chunk;
    for (let k = 0; k < chunk.length; k++) owners.push(li);
  }
  if (!combined) return unwrapped;

  let mutated = false;
  const applyDeletes = (
    pattern: RegExp,
    resolveRange: (fullMatch: string, matchStart: number) => { start: number; end: number } | null,
  ) => {
    const re = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
    const ranges: Array<{ start: number; end: number }> = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(combined)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      const range = resolveRange(m[0], m.index);
      if (range && range.end > range.start) ranges.push(range);
    }
    if (ranges.length === 0) return;
    mutated = true;
    let nextStr = "";
    const nextOwners: number[] = [];
    let cursor = 0;
    for (const r of ranges) {
      if (r.start > cursor) {
        nextStr += combined.slice(cursor, r.start);
        for (let pos = cursor; pos < r.start; pos++) nextOwners.push(owners[pos]!);
      }
      cursor = Math.max(cursor, r.end);
    }
    if (cursor < combined.length) {
      nextStr += combined.slice(cursor);
      for (let pos = cursor; pos < combined.length; pos++) nextOwners.push(owners[pos]!);
    }
    combined = nextStr;
    owners = nextOwners;
  };

  applyDeletes(ARTICLE_DISPATCH_NETDISK_OR_BARE_URL_RE, (fullMatch, matchStart) => {
    const { core } = splitDispatchUrlCoreAndTrailing(fullMatch);
    if (!core) return null;
    return { start: matchStart, end: matchStart + core.length };
  });
  for (const pattern of ARTICLE_DISPATCH_LEAD_GEN_PATTERNS) {
    applyDeletes(pattern, (fullMatch, matchStart) => ({
      start: matchStart,
      end: matchStart + fullMatch.length,
    }));
  }

  if (!mutated) return unwrapped;

  const rebuilt = Array.from({ length: leaves.length }, () => "");
  for (let pos = 0; pos < combined.length; pos++) {
    rebuilt[owners[pos]!] += combined[pos]!;
  }
  for (let li = 0; li < leaves.length; li++) {
    parts[leafIndices[li]!] = rebuilt[li]!;
  }
  const joined = parts
    .join("")
    .replace(/\*{2,3}\s*\*{2,3}/g, "")
    .replace(/~~\s*~~/g, "");
  return tidySanitizedMarkdownFragment(joined);
}

function sanitizeMarkdownLinePreservingInlineCode(line: string): string {
  const leadingMatch = /^(\s*(?:>\s*)*(?:#{1,6}\s+|(?:[-*+]|\d+\.)\s+)?)/.exec(line);
  const prefix = leadingMatch?.[1] ?? "";
  const body = line.slice(prefix.length);
  if (!body) return line;

  let outBody = "";
  let idx = 0;
  while (idx < body.length) {
    const tickStart = body.indexOf("`", idx);
    if (tickStart === -1) {
      outBody += sanitizeMarkdownNonCodeSegment(body.slice(idx));
      break;
    }
    outBody += sanitizeMarkdownNonCodeSegment(body.slice(idx, tickStart));
    let ticks = 1;
    while (tickStart + ticks < body.length && body[tickStart + ticks] === "`") ticks += 1;
    const fence = "`".repeat(ticks);
    const tickEnd = body.indexOf(fence, tickStart + ticks);
    if (tickEnd === -1) {
      outBody += sanitizeMarkdownNonCodeSegment(body.slice(tickStart));
      break;
    }
    outBody += body.slice(tickStart, tickEnd + ticks);
    idx = tickEnd + ticks;
  }

  const meaningfulRemainder = outBody.replace(/[\s，,。；;：:、！？!?（）()【】[\]—\-·*~]+/g, "");
  if (!meaningfulRemainder && body.trim().length > 0 && !/^\s*[-*_]{3,}\s*$/.test(line)) {
    return "";
  }
  return `${prefix}${outBody.trimStart()}`.replace(/[ \t]+$/g, "");
}

function sanitizeArticleMarkdownForPlatform(rawMarkdown: string): string {
  const lines = rawMarkdown.replace(/\r\n?/g, "\n").split("\n");
  const outLines: string[] = [];
  let activeFence: { char: "`" | "~"; length: number } | null = null;
  let blankRun = 0;

  for (const line of lines) {
    if (activeFence) {
      if (new RegExp(`^\\s*${activeFence.char}{${activeFence.length},}\\s*$`).test(line)) {
        activeFence = null;
      }
      outLines.push(line);
      continue;
    }
    const fenceOpen = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceOpen?.[1]) {
      activeFence = {
        char: fenceOpen[1][0] as "`" | "~",
        length: fenceOpen[1].length,
      };
      blankRun = 0;
      outLines.push(line);
      continue;
    }
    if (line.trim().length === 0) {
      blankRun += 1;
      if (blankRun <= 1) outLines.push("");
      continue;
    }
    const sanitized = sanitizeMarkdownLinePreservingInlineCode(line);
    if (sanitized.trim().length === 0) {
      continue;
    }
    blankRun = 0;
    outLines.push(sanitized);
  }

  const trimmed = outLines.join("\n").trim();
  return trimmed ? `${trimmed}\n` : "";
}

function sanitizeArticleDescriptionForPlatform(rawDescription: string, maxChars: number): string {
  const lines = rawDescription.replace(/\r\n?/g, "\n").split("\n");
  const cleanedLines: string[] = [];
  let activeFence: { char: "`" | "~"; length: number } | null = null;
  for (const line of lines) {
    if (activeFence) {
      if (new RegExp(`^\\s*${activeFence.char}{${activeFence.length},}\\s*$`).test(line)) {
        activeFence = null;
      }
      cleanedLines.push(line);
      continue;
    }
    const fenceOpen = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceOpen?.[1]) {
      activeFence = {
        char: fenceOpen[1][0] as "`" | "~",
        length: fenceOpen[1].length,
      };
      cleanedLines.push(line);
      continue;
    }
    if (!line.trim()) {
      cleanedLines.push("");
      continue;
    }
    const sanitized = sanitizeMarkdownLinePreservingInlineCode(line);
    if (sanitized.trim()) cleanedLines.push(sanitized.trim());
  }
  return clampPlatformDescription(cleanedLines.join("\n"), maxChars);
}

function formatArticleSanitizedInitialNote(counts: SocialPublishArticleSanitizedCounts): string | null {
  const parts: string[] = [];
  if (counts.externalLinks > 0) parts.push(`${counts.externalLinks} 处外部链接`);
  if (counts.bareUrls > 0) parts.push(`${counts.bareUrls} 处裸网址/网盘链接`);
  if (counts.leadGenPhrases > 0) parts.push(`${counts.leadGenPhrases} 处私域导流词`);
  if (parts.length === 0) return null;
  return sliceChars(`已自动净化合规风险项（${parts.join("、")}），等待扩展打开后台预填。`, 500);
}

async function createArticleSocialPublishDispatch(
  ctx: SocialPublishContext,
  ownerId: string,
  artifactId: string,
  revisionId: string,
  input: CreateSocialPublishDispatchInput,
  scopeKey: string,
  requestDigest: string,
  resolved: ResolvedArticleRevision,
): Promise<SocialPublishDispatch> {
  if (!ctx.blobs) {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "媒体存储未配置，无法创建外发文稿资产票据。");
  }
  const { nowMs } = nowFacts(ctx.clock);
  const scheduleIssue = validateScheduledPublishAt(input.scheduledPublishAt, nowMs);
  if (scheduleIssue) {
    throw new AgentError("INVALID_INPUT", scheduleIssue.message);
  }
  const platformIssues = validateSocialPublishPlatforms(input.platforms, {
    requireAtLeastOneEnabled: true,
    modality: "article",
    sizeBytes: resolved.sizeBytes,
    articleCharCount: resolved.articleCharCount,
    imageCount: resolved.referencedImageCount,
  });
  if (platformIssues.length > 0) {
    throw new AgentError("INVALID_INPUT", platformIssues.map(issue => issue.message).join(" "));
  }

  const rateWindowStartIso = new Date(nowMs - DISPATCH_RATE_LIMIT_WINDOW_MS).toISOString();
  const precheckCount = Number(
    stmt(
      ctx.db,
      `SELECT COUNT(*) FROM social_publish_dispatches
       WHERE owner_id = ? AND created_at > ?`,
    )
      .pluck()
      .get(ownerId, rateWindowStartIso),
  );
  if (precheckCount >= DISPATCH_RATE_LIMIT_MAX) {
    throw new AgentError("QUEUE_FULL", "创建分发投递过于频繁，请稍后再试。", { retryAction: "wait" });
  }

  const normalizedIncoming = normalizePlatformCopies(input.platforms);
  const enabledPlatforms = normalizedIncoming.filter(item => item.enabled);
  const wechatTargetInput = enabledPlatforms.find(item => item.platform === "wechat_mp");
  if (wechatTargetInput && !hasWechatMpConnection(ctx.db, ownerId)) {
    throw new AgentError(
      "INVALID_INPUT",
      "尚未配置微信公众号连接（AppID 与 AppSecret），请先在公众号连接卡片完成配置后再推送。",
    );
  }

  const draftPlatformsToPersist = mergeIncomingPlatformsForDraftPersistence(
    ctx,
    ownerId,
    artifactId,
    revisionId,
    resolved,
    normalizedIncoming,
  );

  // 在任何外部微信推送或 SQLite 写事务之前，先校验内嵌图片、对启用平台编译富文本并复核含 GEO 导语后的字数上限（R2-07 / R2-21 / R2-24）
  const embeddedImagesForWechat: WechatEmbeddedImageInput[] = [];
  const docxImagesBySlot = new Map<string, DocxSlotImageInput>();
  const embeddedBySlot = new Map<string, ResolvedEmbeddedArticleImage>();
  const richSlotMeta = new Map<string, RichTextArticleSlotMeta>();
  for (const entry of resolved.embeddedMedia) {
    ctx.blobs.verify(entry.blob);
    const bytes = readFileSync(ctx.blobs.filePath(entry.blob.digest));
    embeddedBySlot.set(entry.item.slotKey, entry);
    richSlotMeta.set(entry.item.slotKey, {
      ...(entry.item.caption !== undefined ? { caption: entry.item.caption } : {}),
    });
    embeddedImagesForWechat.push({
      slotKey: entry.item.slotKey,
      blobDigest: entry.blob.digest,
      mimeType: entry.mimeType,
      bytes,
      ...(entry.item.caption !== undefined ? { caption: entry.item.caption } : {}),
    });
    docxImagesBySlot.set(entry.item.slotKey, {
      bytes,
      mimeType: entry.mimeType,
      ...(entry.item.width !== undefined ? { width: entry.item.width } : {}),
      ...(entry.item.height !== undefined ? { height: entry.item.height } : {}),
      ...(entry.item.caption !== undefined ? { caption: entry.item.caption } : {}),
    });
  }

  const sanitizedTargetDescriptions = new Map<DomesticVideoPlatform, string>();
  const precompiledRichByPlatform = new Map<
    DomesticVideoPlatform,
    ReturnType<typeof compileRichTextArticlePackage>
  >();
  for (const item of enabledPlatforms) {
    const spec = getPlatformSpecForModality(item.platform, "article");
    const shouldSanitize = Boolean(spec.sanitizeExternalLinks);
    if (shouldSanitize) {
      sanitizedTargetDescriptions.set(
        item.platform,
        sanitizeArticleDescriptionForPlatform(item.description, spec.descriptionMaxChars),
      );
    }
    if (spec.articleDeliveryMode === "rich_text") {
      let compiled: ReturnType<typeof compileRichTextArticlePackage>;
      try {
        compiled = compileRichTextArticlePackage({
          title: item.title,
          summary: item.description || null,
          markdown: resolved.content.text,
          ...(resolved.content.sections ? { sections: resolved.content.sections } : {}),
          imagesBySlot: richSlotMeta,
          sanitizeExternalLinks: shouldSanitize,
          sanitizeLeadGen: shouldSanitize,
          prependGeoSummaryLead: Boolean(item.geoSummaryLead),
        });
      } catch (error) {
        if (error instanceof AgentError) throw error;
        throw new AgentError(
          "INVALID_INPUT",
          error instanceof Error ? error.message : `${spec.label}富文本正文编译超出长度或分段限制。`,
        );
      }
      if (spec.maxBodyChars !== undefined && compiled.charCount > spec.maxBodyChars) {
        throw new AgentError(
          "INVALID_INPUT",
          `${spec.label}富文本正文（含前置 GEO 核心摘要导语）共 ${compiled.charCount} 字，超出平台上限 ${spec.maxBodyChars} 字。`,
        );
      }
      precompiledRichByPlatform.set(item.platform, compiled);
    }
  }

  const sanitizedCleanMarkdown = sanitizeArticleMarkdownForPlatform(resolved.cleanMarkdown);

  const revRef = {
    revisionNumber: resolved.revisionRow.revision_number,
    revisionId,
  };
  const docxFileName = articleRevisionFileName(resolved.articleTitle, revRef, "docx");
  const mdFileName = articleRevisionFileName(resolved.articleTitle, revRef, "md");
  const defaultAuthor = getWechatMpDefaultAuthor(ctx.db, ownerId);
  const primarySummary = enabledPlatforms[0]?.description ?? null;
  const docxBytes = buildArticleDocx({
    title: resolved.articleTitle,
    author: defaultAuthor,
    summary: primarySummary,
    markdown: resolved.content.text,
    ...(resolved.content.sections ? { sections: resolved.content.sections } : {}),
    imagesBySlot: docxImagesBySlot,
  });
  const mdBytes = Buffer.from(sanitizedCleanMarkdown, "utf8");

  const docxBlob = ctx.blobs.persist(ownerId, resolved.artifact.conversation_id, docxBytes, DOCX_MIME_TYPE, null);
  const mdBlob = ctx.blobs.persist(ownerId, resolved.artifact.conversation_id, mdBytes, "text/markdown", null);

  const commitArticleDispatch = (
    wechatOutcome: {
      status: SocialPublishDispatchTargetStatus;
      externalDraftId: string | null;
      note: string | null;
    } | null,
  ): SocialPublishDispatch => {
    const commitFacts = nowFacts(ctx.clock);
    const commitIso = commitFacts.nowIso;
    const commitMs = commitFacts.nowMs;
    const inlineSlotsToIssue = resolved.referencedSlots.slice(0, 64);
    let inlineTotalBytes = 0;
    for (const slotKey of inlineSlotsToIssue) {
      inlineTotalBytes += embeddedBySlot.get(slotKey)?.blob.size_bytes ?? 0;
    }
    const ticketExpiresAt = new Date(
      commitMs + resolveSocialPublishTicketTtlMs(docxBytes.length + inlineTotalBytes),
    ).toISOString();
    const commitRateWindowIso = new Date(commitMs - DISPATCH_RATE_LIMIT_WINDOW_MS).toISOString();

    const dispatchId = newAgentId("spd");
    const dispatchTicket = generateMediaTicket();
    const docxAssetTicket = generateMediaTicket();
    const mdAssetTicket = generateMediaTicket();

    const assetTicketsToInsert: Array<{
      ticket: string;
      blobId: string;
      ordinal: number;
      assetKey: string;
      fileName: string;
      mimeType: string;
    }> = [
      {
        ticket: docxAssetTicket,
        blobId: docxBlob.id,
        ordinal: 0,
        assetKey: "doc:docx",
        fileName: docxFileName,
        mimeType: DOCX_MIME_TYPE,
      },
      {
        ticket: mdAssetTicket,
        blobId: mdBlob.id,
        ordinal: 1,
        assetKey: "doc:md",
        fileName: mdFileName,
        mimeType: "text/markdown",
      },
    ];

    const assets: SocialPublishAsset[] = [
      {
        assetKey: "doc:docx",
        role: "doc_file",
        ordinal: 0,
        url: `/api/agent/v1/social-publish/tickets/${docxAssetTicket}/asset`,
        fileName: docxFileName,
        mimeType: DOCX_MIME_TYPE,
        sizeBytes: docxBytes.length,
        caption: null,
      },
      {
        assetKey: "doc:md",
        role: "doc_file",
        ordinal: 1,
        url: `/api/agent/v1/social-publish/tickets/${mdAssetTicket}/asset`,
        fileName: mdFileName,
        mimeType: "text/markdown",
        sizeBytes: mdBytes.length,
        caption: null,
      },
    ];

    const firstImage = resolved.embeddedMedia[0];
    const hasPoster = Boolean(firstImage);
    if (firstImage) {
      const coverTicket = generateMediaTicket();
      const coverExt = firstImage.mimeType === "image/jpeg" ? "jpg" : firstImage.mimeType === "image/webp" ? "webp" : "png";
      const coverFileName = `cover.${coverExt}`;
      assetTicketsToInsert.push({
        ticket: coverTicket,
        blobId: firstImage.blob.id,
        ordinal: 2,
        assetKey: "poster",
        fileName: coverFileName,
        mimeType: firstImage.mimeType,
      });
      assets.push({
        assetKey: "poster",
        role: "poster",
        ordinal: 2,
        url: `/api/agent/v1/social-publish/tickets/${coverTicket}/asset`,
        fileName: coverFileName,
        mimeType: firstImage.mimeType,
        sizeBytes: firstImage.blob.size_bytes,
        caption: firstImage.item.caption ?? null,
      });
    }

    const referencedInlineKeys: string[] = [];
    for (let idx = 0; idx < inlineSlotsToIssue.length; idx++) {
      const slotKey = inlineSlotsToIssue[idx]!;
      const entry = embeddedBySlot.get(slotKey);
      if (!entry) continue;
      const inlineTicket = generateMediaTicket();
      const inlineExt =
        entry.mimeType === "image/jpeg" ? "jpg" : entry.mimeType === "image/webp" ? "webp" : "png";
      const safeSlot = slotKey.slice(0, 48);
      const inlineFileName = `inline-${String(idx + 1).padStart(2, "0")}-${safeSlot}.${inlineExt}`;
      const assetKey = `inline:${idx}`;
      const ordinal = 10 + idx;
      assetTicketsToInsert.push({
        ticket: inlineTicket,
        blobId: entry.blob.id,
        ordinal,
        assetKey,
        fileName: inlineFileName,
        mimeType: entry.mimeType,
      });
      assets.push({
        assetKey,
        role: "inline_image",
        ordinal,
        url: `/api/agent/v1/social-publish/tickets/${inlineTicket}/asset`,
        fileName: inlineFileName,
        mimeType: entry.mimeType,
        sizeBytes: entry.blob.size_bytes,
        caption: entry.item.caption ?? null,
      });
      referencedInlineKeys.push(assetKey);
    }

    const targets = enabledPlatforms.map(item => {
      const spec = getPlatformSpecForModality(item.platform, "article");
      const isWechat = item.platform === "wechat_mp";
      const deliveryMode = spec.articleDeliveryMode;
      const activeAltTitles =
        (spec.maxAlternateTitles ?? 0) > 0 && item.alternateTitles && item.alternateTitles.length > 0
          ? item.alternateTitles.slice(0, spec.maxAlternateTitles)
          : undefined;

      let targetAssetKeys: string[] | undefined;
      let articleRich: SocialPublishArticleRichPayload | undefined;
      let richSanitizedNote: string | null = null;

      if (deliveryMode === "docx_import") {
        targetAssetKeys = ["doc:docx", ...(hasPoster ? ["poster"] : [])];
      } else if (deliveryMode === "rich_text") {
        targetAssetKeys = [...(hasPoster ? ["poster"] : []), ...referencedInlineKeys];
        const compiled = precompiledRichByPlatform.get(item.platform)!;
        const nonEmptySegments: [SocialPublishArticleSegment, ...SocialPublishArticleSegment[]] = [
          compiled.segments[0]!,
          ...compiled.segments.slice(1),
        ];
        articleRich = {
          fullHtml: compiled.fullHtml,
          plainText: compiled.plainText,
          summaryLead: compiled.summaryLead,
          segments: nonEmptySegments,
          sanitizedCounts: compiled.sanitizedCounts,
        };
        richSanitizedNote = formatArticleSanitizedInitialNote(compiled.sanitizedCounts);
      }

      const effectiveTargetDescription = sanitizedTargetDescriptions.get(item.platform) ?? item.description;
      const target: SocialPublishDispatchTarget = {
        platform: item.platform,
        channel: spec.channel,
        creatorUploadUrl: spec.creatorUploadUrl,
        title: item.title,
        ...(activeAltTitles ? { alternateTitles: activeAltTitles } : {}),
        description: effectiveTargetDescription,
        tags: item.tags,
        declareOriginal: item.declareOriginal,
        bilibiliTid: null,
        posterUrl: "",
        customPoster: false,
        status: isWechat && wechatOutcome ? wechatOutcome.status : "pending",
        externalDraftId: isWechat && wechatOutcome ? wechatOutcome.externalDraftId : null,
        ...(item.platform === "penguin" ? { articleMarkdown: sanitizedCleanMarkdown } : {}),
        ...(articleRich ? { articleRich } : {}),
        ...(targetAssetKeys ? { targetAssetKeys } : {}),
        note: isWechat && wechatOutcome ? wechatOutcome.note : richSanitizedNote,
        updatedAt: commitIso,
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
        if (!Number.isFinite(replayExpiresMs) || replayExpiresMs <= commitMs) {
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
          .get(ownerId, commitRateWindowIso),
      );
      if (!wechatOutcome && recentDispatchCount >= DISPATCH_RATE_LIMIT_MAX) {
        throw new AgentError("QUEUE_FULL", "创建分发投递过于频繁，请稍后再试。", { retryAction: "wait" });
      }

      sweepExpiredSocialPublishTickets(ctx.db, commitIso);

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
        canonicalJson(draftPlatformsToPersist),
        commitIso,
      );

      const sealedDispatchTicket = sealStoredSecret(ctx.db, dispatchTicket);
      const sealedTargetsJson = sealStoredSecret(ctx.db, canonicalJson(targets));
      const sealedAssetsJson = sealStoredSecret(ctx.db, canonicalJson(assets));
      stmt(
        ctx.db,
        `INSERT INTO social_publish_dispatches(
           dispatch_id, owner_id, artifact_id, revision_id, mode, scheduled_publish_at,
           video_file_name, mime_type, size_bytes, video_ticket, ticket_expires_at, targets_json, created_at,
           modality, dispatch_ticket, assets_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        dispatchId,
        ownerId,
        artifactId,
        revisionId,
        input.mode,
        input.scheduledPublishAt,
        docxFileName,
        DOCX_MIME_TYPE,
        docxBytes.length,
        EXPIRED_TICKET_PLACEHOLDER,
        ticketExpiresAt,
        sealedTargetsJson,
        commitIso,
        "article",
        sealedDispatchTicket,
        sealedAssetsJson,
      );

      const insertTicket = stmt(
        ctx.db,
        `INSERT INTO social_publish_tickets(
           ticket, dispatch_id, owner_id, blob_id, kind, poster_at_ms, file_name, mime_type, expires_at, created_at, ordinal, asset_key
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertTicket.run(
        hashSocialPublishTicket(dispatchTicket),
        dispatchId,
        ownerId,
        null,
        "dispatch",
        null,
        "dispatch.json",
        "application/json",
        ticketExpiresAt,
        commitIso,
        0,
        "dispatch",
      );
      for (const assetTicket of assetTicketsToInsert) {
        insertTicket.run(
          hashSocialPublishTicket(assetTicket.ticket),
          dispatchId,
          ownerId,
          assetTicket.blobId,
          "asset",
          null,
          assetTicket.fileName,
          assetTicket.mimeType,
          ticketExpiresAt,
          commitIso,
          assetTicket.ordinal,
          assetTicket.assetKey,
        );
      }

      const dispatch: SocialPublishDispatch = assertContractShape("SocialPublishDispatch", {
        dispatchId,
        artifactId,
        revisionId,
        mode: input.mode,
        scheduledPublishAt: input.scheduledPublishAt,
        videoUrl: "",
        videoFileName: docxFileName,
        mimeType: DOCX_MIME_TYPE,
        sizeBytes: docxBytes.length,
        ticketExpiresAt,
        targets,
        modality: "article",
        dispatchTicketUrl: `/api/agent/v1/social-publish/tickets/${dispatchTicket}/dispatch`,
        receiptsTicketUrl: `/api/agent/v1/social-publish/tickets/${dispatchTicket}/receipts`,
        assets,
        createdAt: commitIso,
      });
      storeSocialCommandReceipt(ctx.db, commitIso, ownerId, scopeKey, input.commandId, requestDigest, dispatch);
      return dispatch;
    }).immediate();
  };

  if (!wechatTargetInput) {
    return commitArticleDispatch(null);
  }

  const prePushFacts = nowFacts(ctx.clock);
  const prePushReplay = checkSocialCommandReceipt<SocialPublishDispatch>(
    ctx.db,
    ownerId,
    scopeKey,
    input.commandId,
    requestDigest,
  );
  if (prePushReplay) {
    const replayExpiresMs = Date.parse(prePushReplay.ticketExpiresAt);
    if (!Number.isFinite(replayExpiresMs) || replayExpiresMs <= prePushFacts.nowMs) {
      throw new AgentError("STALE_REVISION", "原分发投递票据已过期，请使用新的命令重新发起分发。");
    }
    return prePushReplay;
  }
  const prePushWindowIso = new Date(prePushFacts.nowMs - DISPATCH_RATE_LIMIT_WINDOW_MS).toISOString();
  const prePushDispatchCount = Number(
    stmt(ctx.db, "SELECT COUNT(*) FROM social_publish_dispatches WHERE owner_id = ? AND created_at > ?")
      .pluck()
      .get(ownerId, prePushWindowIso),
  );
  if (prePushDispatchCount >= DISPATCH_RATE_LIMIT_MAX) {
    throw new AgentError("QUEUE_FULL", "创建分发投递过于频繁，请稍后再试。", { retryAction: "wait" });
  }

  // 严禁在 SQLite 写事务内等待外部微信 HTTPS 请求：先在事务外完成草稿箱推送，再进写事务原子落盘
  let wechatOutcome: {
    status: SocialPublishDispatchTargetStatus;
    externalDraftId: string | null;
    note: string | null;
  };
  try {
    const pushed = await pushArticleToWechatDraftBox(
      {
        db: ctx.db,
        clock: ctx.clock,
        fetchImpl: ctx.wechatFetchImpl,
        egressIpHint: ctx.egressIpHint,
      },
      ownerId,
      {
        title: wechatTargetInput.title,
        digest: wechatTargetInput.description,
        markdown: resolved.content.text,
        ...(resolved.content.sections ? { sections: resolved.content.sections } : {}),
        embeddedImages: embeddedImagesForWechat,
      },
    );
    const strippedNote = pushed.strippedLinkCount > 0 ? `，已净化 ${pushed.strippedLinkCount} 处非微信外链` : "";
    wechatOutcome = {
      status: "prefilled",
      externalDraftId: pushed.mediaId,
      note: sliceChars(
        `已直推入微信公众号官方草稿箱（media_id=${pushed.mediaId}${strippedNote}），请前往公众平台草稿箱核对发表。`,
        500,
      ),
    };
  } catch (error) {
    if (error instanceof WechatMpPushError) {
      wechatOutcome = {
        status: "failed",
        externalDraftId: null,
        note: sliceChars(error.message, 500),
      };
    } else {
      throw error;
    }
  }
  return commitArticleDispatch(wechatOutcome);
}

function createAudioSocialPublishDispatch(
  ctx: SocialPublishContext,
  ownerId: string,
  artifactId: string,
  revisionId: string,
  input: CreateSocialPublishDispatchInput,
  scopeKey: string,
  requestDigest: string,
  resolved: ResolvedAudioRevision,
): SocialPublishDispatch {
  if (!ctx.blobs) {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "媒体存储未配置，无法创建外发音频资产票据。");
  }
  ctx.blobs.verify(resolved.blob);
  const { nowIso, nowMs } = nowFacts(ctx.clock);
  const scheduleIssue = validateScheduledPublishAt(input.scheduledPublishAt, nowMs);
  if (scheduleIssue) {
    throw new AgentError("INVALID_INPUT", scheduleIssue.message);
  }
  const platformIssues = validateSocialPublishPlatforms(input.platforms, {
    requireAtLeastOneEnabled: true,
    modality: resolved.modality,
    durationMs: resolved.durationMs,
    sizeBytes: resolved.sizeBytes,
  });
  if (platformIssues.length > 0) {
    throw new AgentError("INVALID_INPUT", platformIssues.map(issue => issue.message).join(" "));
  }

  const rateWindowStartIso = new Date(nowMs - DISPATCH_RATE_LIMIT_WINDOW_MS).toISOString();
  const precheckCount = Number(
    stmt(
      ctx.db,
      `SELECT COUNT(*) FROM social_publish_dispatches
       WHERE owner_id = ? AND created_at > ?`,
    )
      .pluck()
      .get(ownerId, rateWindowStartIso),
  );
  if (precheckCount >= DISPATCH_RATE_LIMIT_MAX) {
    throw new AgentError("QUEUE_FULL", "创建分发投递过于频繁，请稍后再试。", { retryAction: "wait" });
  }

  const normalizedIncoming = normalizePlatformCopies(input.platforms);
  const enabledPlatforms = normalizedIncoming.filter(item => item.enabled);
  const primarySongTitle = enabledPlatforms[0]?.title || resolved.audioTitle;

  const existingSaved = stmt(
    ctx.db,
    `SELECT * FROM social_publish_drafts WHERE owner_id = ? AND artifact_id = ? AND revision_id = ?`,
  ).get(ownerId, artifactId, revisionId) as DraftRow | undefined;
  const priorAudioSlice = readSavedDraftSliceForResolved(existingSaved, resolved);
  const validatedRelease = validateAndResolveAudioRelease(
    ctx,
    ownerId,
    resolved,
    input.audioRelease ?? priorAudioSlice?.audioRelease,
    { requirePhysicalVerify: true, songTitle: primarySongTitle },
  );

  const rssEnabledPlatforms =
    resolved.modality === "podcast_episode"
      ? enabledPlatforms.filter(
          item => getPlatformSpecForModality(item.platform, "podcast_episode").channel === "podcast_rss",
        )
      : [];
  const podcastShow =
    rssEnabledPlatforms.length > 0 ? getPodcastShowRow(ctx.db, ownerId) : getPodcastShowRow(ctx.db, ownerId);
  if (rssEnabledPlatforms.length > 0 && !podcastShow) {
    throw new AgentError(
      "INVALID_INPUT",
      "尚未配置自托管 Podcast RSS 播客专辑，请先在「自托管 Podcast RSS 专辑配置」卡片保存专辑名称、作者与简介后再同步 RSS 平台。",
    );
  }

  // 若单集未单独选封面但播客专辑已配置封面，自动为闭环扩展台与单集复用专辑封面 blob
  let effectiveCover: { blob: BlobRow; mimeType: ImageMime } | null = validatedRelease.cover
    ? { blob: validatedRelease.cover.blob, mimeType: validatedRelease.cover.mimeType }
    : null;
  if (!effectiveCover && resolved.modality === "podcast_episode" && podcastShow?.cover_blob_id) {
    try {
      const showCoverBlob = resolveBlobForVideoRevision(ctx, ownerId, podcastShow.cover_blob_id, true);
      const showCoverMime = showCoverBlob.mime_type.split(";", 1)[0]!.trim().toLowerCase();
      if (isAllowedImageMime(showCoverMime)) {
        effectiveCover = { blob: showCoverBlob, mimeType: showCoverMime };
      }
    } catch {
      effectiveCover = null;
    }
  }

  // 若为商业音乐发行且有可用 LRC 歌词文本，先在写事务外将 .lrc 文本落盘为受控 blob
  let lrcPersisted: { blob: BlobRow; fileName: string; byteLength: number } | null = null;
  if (resolved.modality === "music_release" && validatedRelease.lyrics.lrcContent) {
    const lrcBytes = Buffer.from(validatedRelease.lyrics.lrcContent, "utf8");
    const lrcBlob = ctx.blobs.persist(ownerId, resolved.artifact.conversation_id, lrcBytes, "text/plain", null);
    const lrcFileName = revisionFileName(
      primarySongTitle,
      { revisionNumber: resolved.revisionRow.revision_number, revisionId },
      "srt",
    ).replace(/\.srt$/u, ".lrc");
    lrcPersisted = { blob: lrcBlob, fileName: lrcFileName, byteLength: lrcBytes.length };
  }

  const draftPlatformsToPersist = mergeIncomingPlatformsForDraftPersistence(
    ctx,
    ownerId,
    artifactId,
    revisionId,
    resolved,
    normalizedIncoming,
  );

  const totalDispatchBytes =
    resolved.sizeBytes
    + (validatedRelease.instrumental?.blob.size_bytes ?? 0)
    + (effectiveCover?.blob.size_bytes ?? 0)
    + (lrcPersisted?.byteLength ?? 0);
  const ticketExpiresAt = new Date(nowMs + resolveSocialPublishTicketTtlMs(totalDispatchBytes)).toISOString();
  const dispatchId = newAgentId("spd");
  const dispatchTicket = generateMediaTicket();

  const revRef = { revisionNumber: resolved.revisionRow.revision_number, revisionId };
  const masterFileName = revisionFileName(resolved.audioTitle, revRef, resolved.mimeType);
  const masterTicket = generateMediaTicket();

  const assetTicketsToInsert: Array<{
    ticket: string;
    blobId: string;
    ordinal: number;
    assetKey: string;
    fileName: string;
    mimeType: string;
  }> = [
    {
      ticket: masterTicket,
      blobId: resolved.blob.id,
      ordinal: 0,
      assetKey: "audio_master",
      fileName: masterFileName,
      mimeType: resolved.mimeType,
    },
  ];
  const assets: SocialPublishAsset[] = [
    {
      assetKey: "audio_master",
      role: "audio_master",
      ordinal: 0,
      url: `/api/agent/v1/social-publish/tickets/${masterTicket}/asset`,
      fileName: masterFileName,
      mimeType: resolved.mimeType,
      sizeBytes: resolved.sizeBytes,
      caption: null,
    },
  ];

  if (resolved.modality === "music_release" && validatedRelease.instrumental) {
    const instTicket = generateMediaTicket();
    const instFileName = revisionFileName(
      `${primarySongTitle}-伴奏`,
      revRef,
      validatedRelease.instrumental.mimeType,
    );
    const ordinal = assets.length;
    assetTicketsToInsert.push({
      ticket: instTicket,
      blobId: validatedRelease.instrumental.blob.id,
      ordinal,
      assetKey: "audio_instrumental",
      fileName: instFileName,
      mimeType: validatedRelease.instrumental.mimeType,
    });
    assets.push({
      assetKey: "audio_instrumental",
      role: "audio_inst",
      ordinal,
      url: `/api/agent/v1/social-publish/tickets/${instTicket}/asset`,
      fileName: instFileName,
      mimeType: validatedRelease.instrumental.mimeType,
      sizeBytes: validatedRelease.instrumental.blob.size_bytes,
      caption: null,
    });
  }

  let coverAssetUrl = "";
  if (effectiveCover) {
    const coverTicket = generateMediaTicket();
    const coverExt = imageExtForMime(effectiveCover.mimeType);
    const coverFileName = `cover.${coverExt}`;
    const ordinal = assets.length;
    coverAssetUrl = `/api/agent/v1/social-publish/tickets/${coverTicket}/asset`;
    assetTicketsToInsert.push({
      ticket: coverTicket,
      blobId: effectiveCover.blob.id,
      ordinal,
      assetKey: "cover_image",
      fileName: coverFileName,
      mimeType: effectiveCover.mimeType,
    });
    assets.push({
      assetKey: "cover_image",
      role: "poster",
      ordinal,
      url: coverAssetUrl,
      fileName: coverFileName,
      mimeType: effectiveCover.mimeType,
      sizeBytes: effectiveCover.blob.size_bytes,
      caption: null,
    });
  }

  if (lrcPersisted) {
    const lrcTicket = generateMediaTicket();
    const ordinal = assets.length;
    assetTicketsToInsert.push({
      ticket: lrcTicket,
      blobId: lrcPersisted.blob.id,
      ordinal,
      assetKey: "lyrics_lrc",
      fileName: lrcPersisted.fileName,
      mimeType: "text/plain",
    });
    assets.push({
      assetKey: "lyrics_lrc",
      role: "lyrics_lrc",
      ordinal,
      url: `/api/agent/v1/social-publish/tickets/${lrcTicket}/asset`,
      fileName: lrcPersisted.fileName,
      mimeType: "text/plain",
      sizeBytes: lrcPersisted.byteLength,
      caption: null,
    });
  }

  const publicOrigin = ctx.publicOrigin ?? "http://127.0.0.1:4173";
  const rssFeedUrl =
    rssEnabledPlatforms.length > 0 && podcastShow
      ? unsealPodcastShowFeedUrl(ctx.db, publicOrigin, podcastShow)
      : null;

  const rawInlineLyrics =
    validatedRelease.config.isInstrumental
      ? null
      : (validatedRelease.config.lyricsText ?? validatedRelease.lyrics.lrcContent ?? null);
  const safeInlineLyrics =
    rawInlineLyrics !== null && countChars(rawInlineLyrics) <= 20_000
      ? rawInlineLyrics
      : null;

  const musicMetadata: SocialPublishMusicMetadata | undefined =
    resolved.modality === "music_release"
      ? {
          lyricist: validatedRelease.config.lyricist ?? null,
          composer: validatedRelease.config.composer ?? null,
          arranger: validatedRelease.config.arranger ?? null,
          singer: validatedRelease.config.singer ?? null,
          genre: validatedRelease.config.genre ?? null,
          isInstrumental: Boolean(validatedRelease.config.isInstrumental),
          isAiGenerated: validatedRelease.config.isAiGenerated ?? true,
          lyricsText: safeInlineLyrics,
        }
      : undefined;

  const allAssetKeys = assets.map(a => a.assetKey);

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

    let syncedEpisodeId: string | null = null;
    let syncedRssTitle: string | null = null;
    let syncedRssDescription: string | null = null;
    if (rssEnabledPlatforms.length > 0) {
      const freshShow = getPodcastShowRow(ctx.db, ownerId);
      if (!freshShow) {
        throw new AgentError(
          "INVALID_INPUT",
          "尚未配置自托管 Podcast RSS 播客专辑，请先保存专辑配置后再同步 RSS 平台。",
        );
      }
      const preferredRssCopy =
        rssEnabledPlatforms.find(item => item.platform === "xiaoyuzhou") ?? rssEnabledPlatforms[0]!;
      const epTitle = preferredRssCopy.title;
      const shownotesMd = preferredRssCopy.description;
      syncedRssTitle = epTitle;
      syncedRssDescription = shownotesMd;
      const shownotesHtml = renderShownotesMarkdownToSafeHtml(shownotesMd);
      const summaryLine = sliceChars(
        shownotesMd
          .split("\n")
          .map(l => l.trim())
          .find(Boolean) ?? epTitle,
        400,
      );
      const durationSec = resolved.durationMs !== null ? Math.max(1, Math.round(resolved.durationMs / 1000)) : 1;
      const effectivePublishedAt = input.scheduledPublishAt
        ? new Date(input.scheduledPublishAt).toISOString()
        : new Date(nowMs).toISOString();

      const existingEpisode = stmt(
        ctx.db,
        `SELECT id, guid, episode_number, published_at, created_at
           FROM podcast_episodes
          WHERE show_id = ? AND artifact_id = ? AND revision_id = ?`,
      ).get(freshShow.id, artifactId, revisionId) as
        | {
            id: string;
            guid: string;
            episode_number: number | null;
            published_at: string;
            created_at: string;
          }
        | undefined;

      if (existingEpisode) {
        syncedEpisodeId = existingEpisode.id;
        stmt(
          ctx.db,
          `UPDATE podcast_episodes SET
             title = ?,
             summary = ?,
             shownotes_markdown = ?,
             shownotes_html = ?,
             audio_blob_id = ?,
             audio_mime_type = ?,
             audio_byte_length = ?,
             duration_seconds = ?,
             cover_blob_id = ?,
             cover_mime_type = ?,
             published_at = ?,
             archived_at = NULL,
             updated_at = ?
           WHERE id = ? AND show_id = ?`,
        ).run(
          epTitle,
          summaryLine,
          shownotesMd,
          shownotesHtml,
          resolved.blob.id,
          resolved.mimeType,
          resolved.sizeBytes,
          durationSec,
          effectiveCover?.blob.id ?? null,
          effectiveCover?.mimeType ?? null,
          effectivePublishedAt,
          nowIso,
          existingEpisode.id,
          freshShow.id,
        );
      } else {
        syncedEpisodeId = newAgentId("pep");
        const nextEpNum =
          Number(
            stmt(ctx.db, "SELECT COALESCE(MAX(episode_number), 0) FROM podcast_episodes WHERE show_id = ?")
              .pluck()
              .get(freshShow.id),
          ) + 1;
        const guid = `frame-podcast:${freshShow.id}:${artifactId}:${revisionId}`;
        stmt(
          ctx.db,
          `INSERT INTO podcast_episodes(
             id, show_id, owner_id, guid, artifact_id, revision_id,
             title, summary, shownotes_markdown, shownotes_html,
             audio_blob_id, audio_mime_type, audio_byte_length, duration_seconds,
             cover_blob_id, cover_mime_type, episode_number,
             published_at, archived_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        ).run(
          syncedEpisodeId,
          freshShow.id,
          ownerId,
          guid,
          artifactId,
          revisionId,
          epTitle,
          summaryLine,
          shownotesMd,
          shownotesHtml,
          resolved.blob.id,
          resolved.mimeType,
          resolved.sizeBytes,
          durationSec,
          effectiveCover?.blob.id ?? null,
          effectiveCover?.mimeType ?? null,
          nextEpNum,
          effectivePublishedAt,
          nowIso,
          nowIso,
        );
      }
      stmt(ctx.db, "UPDATE podcast_shows SET updated_at = ? WHERE id = ?").run(nowIso, freshShow.id);
    }

    const targets = enabledPlatforms.map(item => {
      const spec = getPlatformSpecForModality(item.platform, resolved.modality);
      const isRssTarget = spec.channel === "podcast_rss";
      const target: SocialPublishDispatchTarget = {
        platform: item.platform,
        channel: spec.channel,
        creatorUploadUrl: spec.creatorUploadUrl,
        title: isRssTarget && syncedRssTitle !== null ? syncedRssTitle : item.title,
        description: isRssTarget && syncedRssDescription !== null ? syncedRssDescription : item.description,
        tags: item.tags,
        declareOriginal: item.declareOriginal,
        bilibiliTid: null,
        posterUrl: isRssTarget ? "" : coverAssetUrl,
        customPoster: !isRssTarget && Boolean(coverAssetUrl),
        ...(spec.doubleHashTag ? { doubleHashTag: true } : {}),
        ...(isRssTarget
          ? {
              rssFeedUrl,
              externalDraftId: syncedEpisodeId,
            }
          : {
              targetAssetKeys: allAssetKeys,
            }),
        ...(musicMetadata ? { musicMetadata } : {}),
        status: isRssTarget ? "submitted" : "pending",
        note: isRssTarget
          ? sliceChars(
              `已写入自托管 Podcast RSS 2.0 订阅源（单集 ${syncedEpisodeId ?? ""}），已绑定 RSS 的${spec.label}后台将自动轮询抓取更新。`,
              500,
            )
          : null,
        updatedAt: nowIso,
      };
      return target;
    }) as SocialPublishDispatch["targets"];

    sweepExpiredSocialPublishTickets(ctx.db, nowIso);

    persistSocialPublishDraftRow(ctx.db, ownerId, artifactId, revisionId, resolved, {
      mode: input.mode,
      scheduledPublishAt: input.scheduledPublishAt,
      platforms: draftPlatformsToPersist,
      audioRelease: validatedRelease.config,
      updatedAt: nowIso,
    });

    const sealedDispatchTicket = sealStoredSecret(ctx.db, dispatchTicket);
    const sealedTargetsJson = sealStoredSecret(ctx.db, canonicalJson(targets));
    const sealedAssetsJson = sealStoredSecret(ctx.db, canonicalJson(assets));
    stmt(
      ctx.db,
      `INSERT INTO social_publish_dispatches(
         dispatch_id, owner_id, artifact_id, revision_id, mode, scheduled_publish_at,
         video_file_name, mime_type, size_bytes, video_ticket, ticket_expires_at, targets_json, created_at,
         modality, dispatch_ticket, assets_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      dispatchId,
      ownerId,
      artifactId,
      revisionId,
      input.mode,
      input.scheduledPublishAt,
      masterFileName,
      resolved.mimeType,
      resolved.sizeBytes,
      EXPIRED_TICKET_PLACEHOLDER,
      ticketExpiresAt,
      sealedTargetsJson,
      nowIso,
      resolved.modality,
      sealedDispatchTicket,
      sealedAssetsJson,
    );

    const insertTicket = stmt(
      ctx.db,
      `INSERT INTO social_publish_tickets(
         ticket, dispatch_id, owner_id, blob_id, kind, poster_at_ms, file_name, mime_type, expires_at, created_at, ordinal, asset_key
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertTicket.run(
      hashSocialPublishTicket(dispatchTicket),
      dispatchId,
      ownerId,
      null,
      "dispatch",
      null,
      "dispatch.json",
      "application/json",
      ticketExpiresAt,
      nowIso,
      0,
      "dispatch",
    );
    for (const assetTicket of assetTicketsToInsert) {
      insertTicket.run(
        hashSocialPublishTicket(assetTicket.ticket),
        dispatchId,
        ownerId,
        assetTicket.blobId,
        "asset",
        null,
        assetTicket.fileName,
        assetTicket.mimeType,
        ticketExpiresAt,
        nowIso,
        assetTicket.ordinal,
        assetTicket.assetKey,
      );
    }

    const dispatch: SocialPublishDispatch = assertContractShape("SocialPublishDispatch", {
      dispatchId,
      artifactId,
      revisionId,
      mode: input.mode,
      scheduledPublishAt: input.scheduledPublishAt,
      videoUrl: "",
      videoFileName: masterFileName,
      mimeType: resolved.mimeType,
      sizeBytes: resolved.sizeBytes,
      ticketExpiresAt,
      targets,
      modality: resolved.modality,
      dispatchTicketUrl: `/api/agent/v1/social-publish/tickets/${dispatchTicket}/dispatch`,
      receiptsTicketUrl: `/api/agent/v1/social-publish/tickets/${dispatchTicket}/receipts`,
      assets,
      createdAt: nowIso,
    });
    storeSocialCommandReceipt(ctx.db, nowIso, ownerId, scopeKey, input.commandId, requestDigest, dispatch);
    return dispatch;
  }).immediate();
}

export async function createSocialPublishDispatch(
  ctx: SocialPublishContext,
  ownerId: string,
  artifactId: string,
  revisionId: string,
  rawBody: unknown,
): Promise<SocialPublishDispatch> {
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

  const inflightMap = getInFlightDispatchMap(ctx.db);
  const inflightKey = `${ownerId}\0${scopeKey}\0${input.commandId}`;
  const existingInFlight = inflightMap.get(inflightKey);
  if (existingInFlight) {
    if (existingInFlight.requestDigest !== requestDigest) {
      throw new AgentError("IDEMPOTENCY_CONFLICT", "同一命令 ID 已绑定不同请求内容。");
    }
    return existingInFlight.promise;
  }

  const executePromise = executeCreateSocialPublishDispatch(
    ctx,
    ownerId,
    artifactId,
    revisionId,
    input,
    scopeKey,
    requestDigest,
    nowIso,
    nowMs,
  );
  inflightMap.set(inflightKey, { requestDigest, promise: executePromise });
  try {
    return await executePromise;
  } finally {
    if (inflightMap.get(inflightKey)?.promise === executePromise) {
      inflightMap.delete(inflightKey);
    }
  }
}

async function executeCreateSocialPublishDispatch(
  ctx: SocialPublishContext,
  ownerId: string,
  artifactId: string,
  revisionId: string,
  input: CreateSocialPublishDispatchInput,
  scopeKey: string,
  requestDigest: string,
  nowIso: string,
  nowMs: number,
): Promise<SocialPublishDispatch> {
  const resolved = resolvePublishRevisionContext(ctx, ownerId, artifactId, revisionId, {
    requirePhysicalVerify: true,
    requestedModality: input.modality,
  });
  if (resolved.modality === "podcast_episode" || resolved.modality === "music_release") {
    return createAudioSocialPublishDispatch(
      ctx,
      ownerId,
      artifactId,
      revisionId,
      input,
      scopeKey,
      requestDigest,
      resolved,
    );
  }
  if (input.audioRelease !== undefined) {
    throw new AgentError("INVALID_INPUT", "仅音频分发体裁支持传入 audioRelease 伴随资产。");
  }
  if (resolved.modality === "article") {
    return createArticleSocialPublishDispatch(
      ctx,
      ownerId,
      artifactId,
      revisionId,
      input,
      scopeKey,
      requestDigest,
      resolved,
    );
  }
  if (resolved.modality === "image_set") {
    return createImageSetSocialPublishDispatch(
      ctx,
      ownerId,
      artifactId,
      revisionId,
      input,
      scopeKey,
      requestDigest,
      resolved,
    );
  }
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
    sizeBytes: resolved.sizeBytes,
  });
  if (platformIssues.length > 0) {
    throw new AgentError("INVALID_INPUT", platformIssues.map(issue => issue.message).join(" "));
  }

  const normalizedIncoming = normalizePlatformCopies(input.platforms);
  const enabledPlatforms = normalizedIncoming.filter(item => item.enabled);
  const draftPlatformsToPersist = mergeIncomingPlatformsForDraftPersistence(
    ctx,
    ownerId,
    artifactId,
    revisionId,
    resolved,
    normalizedIncoming,
  );
  const dispatchId = newAgentId("spd");
  const ticketExpiresAt = new Date(nowMs + resolveSocialPublishTicketTtlMs(resolved.sizeBytes)).toISOString();
  const rateWindowStartIso = new Date(nowMs - DISPATCH_RATE_LIMIT_WINDOW_MS).toISOString();
  const dispatchTicket = generateMediaTicket();
  const videoTicket = generateMediaTicket();
  const videoAssetTicket = generateMediaTicket();
  const videoFileName = revisionFileName(
    resolved.videoTitle,
    { revisionNumber: resolved.revisionRow.revision_number, revisionId },
    resolved.mimeType,
  );
  const assets: SocialPublishAsset[] = [
    {
      assetKey: "video:0",
      role: "video",
      ordinal: 0,
      url: `/api/agent/v1/social-publish/tickets/${videoAssetTicket}/asset`,
      fileName: videoFileName,
      mimeType: resolved.mimeType,
      sizeBytes: resolved.sizeBytes,
      caption: null,
    },
  ];

  const posterTickets: Array<{
    ticket: string;
    platform: DomesticVideoPlatform;
    ordinal: number;
    posterAtMs: number | null;
    fileName: string;
  }> = [];
  const targets = enabledPlatforms.map((item, targetIndex) => {
    const posterTicket = generateMediaTicket();
    const posterFileName = revisionFileName(
      `${resolved.videoTitle}-${item.platform}`,
      { revisionNumber: resolved.revisionRow.revision_number, revisionId },
      "image/jpeg",
    );
    posterTickets.push({
      ticket: posterTicket,
      platform: item.platform,
      ordinal: targetIndex,
      posterAtMs: item.posterAtMs,
      fileName: posterFileName,
    });
    const spec = getPlatformSpecForModality(item.platform, "video");
    const target: SocialPublishDispatchTarget = {
      platform: item.platform,
      channel: spec.channel,
      creatorUploadUrl: spec.creatorUploadUrl,
      title: item.title,
      description: item.description,
      tags: item.tags,
      declareOriginal: item.declareOriginal,
      bilibiliTid: item.platform === "bilibili" ? item.bilibiliTid : null,
      posterUrl: `/api/agent/v1/social-publish/tickets/${posterTicket}/poster`,
      customPoster: item.posterAtMs !== null,
      ...(spec.doubleHashTag ? { doubleHashTag: true } : {}),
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
      canonicalJson(draftPlatformsToPersist),
      nowIso,
    );

    const sealedDispatchTicket = sealStoredSecret(ctx.db, dispatchTicket);
    const sealedVideoTicket = sealStoredSecret(ctx.db, videoTicket);
    const sealedTargetsJson = sealStoredSecret(ctx.db, canonicalJson(targets));
    const sealedAssetsJson = sealStoredSecret(ctx.db, canonicalJson(assets));
    stmt(
      ctx.db,
      `INSERT INTO social_publish_dispatches(
         dispatch_id, owner_id, artifact_id, revision_id, mode, scheduled_publish_at,
         video_file_name, mime_type, size_bytes, video_ticket, ticket_expires_at, targets_json, created_at,
         modality, dispatch_ticket, assets_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      "video",
      sealedDispatchTicket,
      sealedAssetsJson,
    );

    const insertTicket = stmt(
      ctx.db,
      `INSERT INTO social_publish_tickets(
         ticket, dispatch_id, owner_id, blob_id, kind, poster_at_ms, file_name, mime_type, expires_at, created_at, ordinal, asset_key
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertTicket.run(
      hashSocialPublishTicket(dispatchTicket),
      dispatchId,
      ownerId,
      null,
      "dispatch",
      null,
      "dispatch.json",
      "application/json",
      ticketExpiresAt,
      nowIso,
      0,
      "dispatch",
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
      0,
      "video:0",
    );
    insertTicket.run(
      hashSocialPublishTicket(videoAssetTicket),
      dispatchId,
      ownerId,
      resolved.blob.id,
      "asset",
      null,
      videoFileName,
      resolved.mimeType,
      ticketExpiresAt,
      nowIso,
      0,
      "video:0",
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
        poster.ordinal,
        `poster:${poster.platform}`,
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
      modality: "video",
      dispatchTicketUrl: `/api/agent/v1/social-publish/tickets/${dispatchTicket}/dispatch`,
      receiptsTicketUrl: `/api/agent/v1/social-publish/tickets/${dispatchTicket}/receipts`,
      assets,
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
    const effectiveModality: SocialPublishModality = row.modality ?? "video";
    const effectiveChannel: SocialPublishChannel =
      currentTarget.channel ?? getPlatformSpecForModality(currentTarget.platform, effectiveModality).channel;
    if (effectiveChannel !== "browser_extension") {
      throw new AgentError(
        "INVALID_INPUT",
        `目标平台 ${currentTarget.platform} 采用 ${effectiveChannel} 通道，不支持通过浏览器扩展回执改写状态。`,
      );
    }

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
      const storedTargetsJson = sealStoredSecret(ctx.db, nextTargetsPlainJson);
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

function requireValidActiveTicketKinds(
  ctx: SocialPublishContext,
  ticket: string,
  allowedKinds: readonly SocialPublishTicketKind[],
  notFoundMessage: string,
): TicketRow {
  if (!TICKET_PATTERN.test(ticket)) {
    throw new AgentError("NOT_FOUND", notFoundMessage);
  }
  const ticketHash = hashSocialPublishTicket(ticket);
  const row = stmt(ctx.db, "SELECT * FROM social_publish_tickets WHERE ticket = ?").get(ticketHash) as
    | TicketRow
    | undefined;
  if (!row || !allowedKinds.includes(row.kind)) {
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
  const row = requireValidActiveTicketKinds(
    ctx,
    ticket,
    ["dispatch", "video"],
    "分发投递票据不存在或已过期。",
  );
  return recordSocialPublishReceipt(ctx, row.owner_id, row.dispatch_id, rawBody);
}

export function readSocialPublishTicketDispatch(
  ctx: SocialPublishContext,
  ticket: string,
): SocialPublishTicketDispatchResponse {
  const row = requireValidActiveTicketKinds(
    ctx,
    ticket,
    ["dispatch", "video"],
    "分发投递票据不存在或已过期。",
  );
  const dispatchRow = stmt(
    ctx.db,
    "SELECT * FROM social_publish_dispatches WHERE dispatch_id = ? AND owner_id = ?",
  ).get(row.dispatch_id, row.owner_id) as DispatchRow | undefined;
  if (!dispatchRow) {
    throw new AgentError("NOT_FOUND", "没有找到这条国内分发投递记录。");
  }
  const baseDispatch = rowToDispatch(ctx.db, dispatchRow);
  const dispatch: SocialPublishDispatch =
    row.kind === "video"
      ? {
          ...baseDispatch,
          videoUrl: `/api/agent/v1/social-publish/tickets/${ticket}/video`,
        }
      : baseDispatch;
  return assertContractShape("SocialPublishTicketDispatchResponse", { dispatch });
}

export function resolveSocialPublishTicketVideo(
  ctx: SocialPublishContext,
  ticket: string,
): ResolvedTicketVideo {
  const row = requireValidActiveTicketKinds(ctx, ticket, ["video"], "分发媒体票据不存在或已过期。");
  if (!ctx.blobs) {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "媒体存储未配置。");
  }
  if (!row.blob_id) {
    throw new AgentError("NOT_FOUND", "分发媒体票据不存在或已过期。");
  }
  const blobRow = ctx.blobs.get(row.owner_id, row.blob_id);
  ctx.blobs.verify(blobRow);
  return {
    blob: { ...blobRow, path: ctx.blobs.filePath(blobRow.digest) },
    fileName: row.file_name,
    mimeType: row.mime_type,
  };
}

export function resolveSocialPublishTicketAsset(
  ctx: SocialPublishContext,
  ticket: string,
): ResolvedTicketVideo {
  const row = requireValidActiveTicketKinds(
    ctx,
    ticket,
    ["asset", "video"],
    "分发素材票据不存在或已过期。",
  );
  if (!ctx.blobs) {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "媒体存储未配置。");
  }
  if (!row.blob_id) {
    throw new AgentError("NOT_FOUND", "分发素材票据不存在或已过期。");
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
  const row = requireValidActiveTicketKinds(ctx, ticket, ["poster"], "分发封面票据不存在或已过期。");
  if (!ctx.blobs) {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "媒体存储未配置。");
  }
  if (!row.blob_id) {
    throw new AgentError("NOT_FOUND", "分发封面票据不存在或已过期。");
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
