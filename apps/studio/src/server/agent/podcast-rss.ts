import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { statSync } from "node:fs";
import type {
  ImageMime,
  ImageSetContent,
  PodcastShowView,
  SavePodcastShowInput,
} from "../../shared/agent/generated/contracts.js";
import { getArtifactRow, getRevisionRow, rowToArtifactRevision } from "./artifact-store.js";
import { stmt, type AgentDatabase } from "./db.js";
import { AgentError } from "./errors.js";
import type { BlobRow, ProductionBlobs } from "./production-blobs.js";
import { canonicalJson, digestOf, newAgentId, type AgentClock } from "./util.js";
import { validatorFor } from "./validate.js";

const SEALED_VALUE_PREFIX = "enc:v1:";
const FEED_TOKEN_PATTERN = /^pfd_[A-Za-z0-9_-]{24,128}$/;
const ALLOWED_COVER_MIMES = new Set<string>(["image/png", "image/jpeg", "image/webp"]);
const DUMMY_TOKEN_HASH_BUF = createHash("sha256").update("frame-podcast-dummy-token").digest();

export interface PodcastRssContext {
  db: AgentDatabase;
  blobs: ProductionBlobs | undefined;
  clock: AgentClock;
  publicOrigin: string;
}

export interface PodcastShowRow {
  id: string;
  owner_id: string;
  feed_token_hash: string;
  feed_token_sealed: string;
  title: string;
  subtitle: string;
  description: string;
  author_name: string;
  owner_email: string;
  category: string;
  language: string;
  cover_artifact_id: string | null;
  cover_revision_id: string | null;
  cover_blob_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface PodcastEpisodeRow {
  id: string;
  show_id: string;
  owner_id: string;
  guid: string;
  artifact_id: string;
  revision_id: string;
  title: string;
  summary: string;
  shownotes_markdown: string;
  shownotes_html: string;
  audio_blob_id: string;
  audio_mime_type: string;
  audio_byte_length: number;
  duration_seconds: number;
  cover_blob_id: string | null;
  cover_mime_type: string | null;
  episode_number: number | null;
  published_at: string;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ResolvedPodcastMediaStream {
  blob: BlobRow & { path: string };
  fileName: string;
  mimeType: string;
}

export interface RenderedPodcastFeedXml {
  xml: string;
  byteLength: number;
  etag: string;
}

export function generatePodcastFeedToken(): string {
  return `pfd_${randomBytes(24).toString("base64url")}`;
}

export function hashPodcastFeedToken(feedToken: string): string {
  return createHash("sha256").update(feedToken).digest("hex");
}

function sealSecret(db: AgentDatabase, plain: string): string {
  return stmt(db, "SELECT frame_seal(?)").pluck().get(plain) as string;
}

function openSecret(db: AgentDatabase, stored: string): string {
  if (!stored.startsWith(SEALED_VALUE_PREFIX)) return stored;
  return stmt(db, "SELECT frame_open(?)").pluck().get(stored) as string;
}

function normalizePublicOrigin(rawOrigin: string): string {
  return rawOrigin.trim().replace(/\/+$/u, "");
}

export function buildPodcastFeedUrl(publicOrigin: string, feedToken: string): string {
  const base = normalizePublicOrigin(publicOrigin);
  return `${base}/api/agent/v1/podcasts/feeds/${encodeURIComponent(feedToken)}/rss.xml`;
}

function checkPodcastCommandReceipt<T>(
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
  ).get(ownerId, scopeKey, commandId) as { request_digest: string; response_json: string } | undefined;
  if (!row) return null;
  if (row.request_digest !== requestDigest) {
    throw new AgentError("IDEMPOTENCY_CONFLICT", "同一命令 ID 已绑定不同播客配置请求内容。");
  }
  return JSON.parse(openSecret(db, row.response_json)) as T;
}

function storePodcastCommandReceipt(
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
  ).run(ownerId, scopeKey, commandId, requestDigest, sealSecret(db, canonicalJson(response)), nowIso);
}

function assertPodcastContractShape<T>(schemaName: string, value: T): T {
  const verdict = validatorFor(schemaName)(value);
  if (!verdict.ok) {
    throw new AgentError("TEMPORARILY_UNAVAILABLE", `播客契约响应校验失败（${schemaName}）：${verdict.message}`);
  }
  return value;
}

export function resolveOwnerImageCoverBlob(
  db: AgentDatabase,
  blobs: ProductionBlobs | undefined,
  ownerId: string,
  coverArtifactId: string | null | undefined,
  coverRevisionId: string | null | undefined,
  requirePhysicalVerify: boolean,
): {
  artifactId: string;
  revisionId: string;
  blob: BlobRow;
  mimeType: ImageMime;
} | null {
  const hasArtifact = typeof coverArtifactId === "string" && coverArtifactId.trim().length > 0;
  const hasRevision = typeof coverRevisionId === "string" && coverRevisionId.trim().length > 0;
  if (!hasArtifact && !hasRevision) return null;
  if (!hasArtifact || !hasRevision) {
    throw new AgentError("INVALID_INPUT", "指定封面图片时必须同时提供 coverArtifactId 与 coverRevisionId。");
  }
  const artifact = getArtifactRow(db, ownerId, coverArtifactId);
  const revisionRow = artifact ? getRevisionRow(db, coverArtifactId, coverRevisionId) : undefined;
  if (!artifact || !revisionRow) {
    throw new AgentError("NOT_FOUND", "没有找到指定的封面图片产物或修订，或当前账号无权访问。");
  }
  const revision = rowToArtifactRevision(revisionRow);
  let targetBlobId: string | null = null;
  if (revision.content.format === "media") {
    const rawMime = revision.content.mimeType.split(";", 1)[0]!.trim().toLowerCase();
    if (!ALLOWED_COVER_MIMES.has(rawMime)) {
      throw new AgentError("INVALID_INPUT", "封面修订必须是 PNG、JPEG 或 WebP 图片。");
    }
    targetBlobId = revision.content.blobId;
  } else if (revision.content.format === "image_set") {
    const setContent = revision.content as ImageSetContent;
    targetBlobId = setContent.items[0]?.blobId ?? null;
  }
  if (!targetBlobId) {
    throw new AgentError("INVALID_INPUT", "所选封面修订不包含可用的图片资产。");
  }

  let blob: BlobRow;
  if (blobs) {
    blob = blobs.get(ownerId, targetBlobId);
    if (requirePhysicalVerify) {
      blobs.verify(blob);
    }
  } else {
    if (requirePhysicalVerify) {
      throw new AgentError("CAPABILITY_UNAVAILABLE", "媒体存储未配置，无法校验封面图片文件。");
    }
    const row = stmt(db, "SELECT * FROM production_blobs WHERE id = ? AND owner_id = ?").get(
      targetBlobId,
      ownerId,
    ) as BlobRow | undefined;
    if (!row) throw new AgentError("NOT_FOUND", "没有找到封面图片对应的媒体文件。");
    if (row.purged_at) throw new AgentError("MEDIA_ARCHIVED", "所选封面图片媒体已归档清理，请重新选择可用封面。");
    blob = row;
  }

  const normalizedMime = blob.mime_type.split(";", 1)[0]!.trim().toLowerCase();
  if (!ALLOWED_COVER_MIMES.has(normalizedMime)) {
    throw new AgentError("INVALID_INPUT", "封面媒体格式不受支持（仅支持 PNG / JPEG / WebP）。");
  }
  return {
    artifactId: coverArtifactId,
    revisionId: coverRevisionId,
    blob,
    mimeType: normalizedMime as ImageMime,
  };
}

export function getPodcastShowRow(db: AgentDatabase, ownerId: string): PodcastShowRow | undefined {
  return stmt(db, "SELECT * FROM podcast_shows WHERE owner_id = ?").get(ownerId) as PodcastShowRow | undefined;
}

export function unsealPodcastShowFeedUrl(
  db: AgentDatabase,
  publicOrigin: string,
  showRow: PodcastShowRow,
): string {
  const token = openSecret(db, showRow.feed_token_sealed);
  return buildPodcastFeedUrl(publicOrigin, token);
}

function toPodcastShowView(ctx: PodcastRssContext, row: PodcastShowRow | undefined): PodcastShowView {
  if (!row) {
    return assertPodcastContractShape("PodcastShowView", {
      configured: false,
      showId: null,
      title: "",
      subtitle: "",
      description: "",
      authorName: "",
      ownerEmail: "",
      category: "Technology",
      language: "zh-cn",
      coverArtifactId: null,
      coverRevisionId: null,
      feedUrl: null,
      episodeCount: 0,
      updatedAt: null,
    });
  }
  const episodeCount = Number(
    stmt(
      ctx.db,
      "SELECT COUNT(*) FROM podcast_episodes WHERE show_id = ? AND owner_id = ? AND archived_at IS NULL",
    )
      .pluck()
      .get(row.id, row.owner_id),
  );
  const feedUrl = unsealPodcastShowFeedUrl(ctx.db, ctx.publicOrigin, row);
  return assertPodcastContractShape("PodcastShowView", {
    configured: true,
    showId: row.id,
    title: row.title,
    subtitle: row.subtitle,
    description: row.description,
    authorName: row.author_name,
    ownerEmail: row.owner_email,
    category: row.category,
    language: row.language,
    coverArtifactId: row.cover_artifact_id,
    coverRevisionId: row.cover_revision_id,
    feedUrl,
    episodeCount,
    updatedAt: row.updated_at,
  });
}

export function getPodcastShowView(ctx: PodcastRssContext, ownerId: string): PodcastShowView {
  const row = getPodcastShowRow(ctx.db, ownerId);
  return toPodcastShowView(ctx, row);
}

export function savePodcastShow(
  ctx: PodcastRssContext,
  ownerId: string,
  rawBody: unknown,
): PodcastShowView {
  const verdict = validatorFor("SavePodcastShowInput")(rawBody);
  if (!verdict.ok) {
    throw new AgentError("INVALID_INPUT", `保存播客专辑配置请求格式无效：${verdict.message}`);
  }
  const input = rawBody as SavePodcastShowInput;
  const title = input.title.trim();
  const description = input.description.trim();
  const authorName = input.authorName.trim();
  if (!title) throw new AgentError("INVALID_INPUT", "播客专辑名称不能为空。");
  if (!description) throw new AgentError("INVALID_INPUT", "播客专辑简介不能为空。");
  if (!authorName) throw new AgentError("INVALID_INPUT", "播客作者/主播名称不能为空。");

  const subtitle = (input.subtitle ?? "").trim();
  const ownerEmail = (input.ownerEmail ?? "").trim();
  const category = (input.category ?? "Technology").trim() || "Technology";
  const language = (input.language ?? "zh-cn").trim() || "zh-cn";

  const scopeKey = "podcast_show";
  const requestDigest = digestOf(input);
  const prior = checkPodcastCommandReceipt<PodcastShowView>(
    ctx.db,
    ownerId,
    scopeKey,
    input.commandId,
    requestDigest,
  );
  if (prior) return prior;

  const explicitClearCover = input.coverArtifactId === null || input.coverRevisionId === null;
  const resolvedCover = explicitClearCover
    ? null
    : resolveOwnerImageCoverBlob(
        ctx.db,
        ctx.blobs,
        ownerId,
        input.coverArtifactId,
        input.coverRevisionId,
        Boolean(ctx.blobs),
      );
  const nowIso = ctx.clock();

  return ctx.db.transaction(() => {
    const replay = checkPodcastCommandReceipt<PodcastShowView>(
      ctx.db,
      ownerId,
      scopeKey,
      input.commandId,
      requestDigest,
    );
    if (replay) return replay;

    const existing = getPodcastShowRow(ctx.db, ownerId);
    let showId: string;
    let feedTokenHash: string;
    let feedTokenSealed: string;
    let createdAt: string;

    if (!existing) {
      showId = newAgentId("psh");
      const freshToken = generatePodcastFeedToken();
      feedTokenHash = hashPodcastFeedToken(freshToken);
      feedTokenSealed = sealSecret(ctx.db, freshToken);
      createdAt = nowIso;
    } else {
      showId = existing.id;
      createdAt = existing.created_at;
      if (input.rotateFeedToken === true) {
        const rotatedToken = generatePodcastFeedToken();
        feedTokenHash = hashPodcastFeedToken(rotatedToken);
        feedTokenSealed = sealSecret(ctx.db, rotatedToken);
      } else {
        feedTokenHash = existing.feed_token_hash;
        feedTokenSealed = existing.feed_token_sealed;
      }
    }

    const preserveExistingCover =
      !explicitClearCover && input.coverArtifactId === undefined && input.coverRevisionId === undefined;
    const coverArtifactId = explicitClearCover
      ? null
      : preserveExistingCover
        ? (existing?.cover_artifact_id ?? null)
        : (resolvedCover?.artifactId ?? null);
    const coverRevisionId = explicitClearCover
      ? null
      : preserveExistingCover
        ? (existing?.cover_revision_id ?? null)
        : (resolvedCover?.revisionId ?? null);
    const coverBlobId = explicitClearCover
      ? null
      : preserveExistingCover
        ? (existing?.cover_blob_id ?? null)
        : (resolvedCover?.blob.id ?? null);

    stmt(
      ctx.db,
      `INSERT INTO podcast_shows(
         id, owner_id, feed_token_hash, feed_token_sealed,
         title, subtitle, description, author_name, owner_email, category, language,
         cover_artifact_id, cover_revision_id, cover_blob_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner_id) DO UPDATE SET
         feed_token_hash = excluded.feed_token_hash,
         feed_token_sealed = excluded.feed_token_sealed,
         title = excluded.title,
         subtitle = excluded.subtitle,
         description = excluded.description,
         author_name = excluded.author_name,
         owner_email = excluded.owner_email,
         category = excluded.category,
         language = excluded.language,
         cover_artifact_id = excluded.cover_artifact_id,
         cover_revision_id = excluded.cover_revision_id,
         cover_blob_id = excluded.cover_blob_id,
         updated_at = excluded.updated_at`,
    ).run(
      showId,
      ownerId,
      feedTokenHash,
      feedTokenSealed,
      title,
      subtitle,
      description,
      authorName,
      ownerEmail,
      category,
      language,
      coverArtifactId,
      coverRevisionId,
      coverBlobId,
      createdAt,
      nowIso,
    );

    const savedRow = getPodcastShowRow(ctx.db, ownerId);
    const view = toPodcastShowView(ctx, savedRow);
    storePodcastCommandReceipt(ctx.db, nowIso, ownerId, scopeKey, input.commandId, requestDigest, view);
    return view;
  }).immediate();
}

function stripIllegalXmlChars(raw: string): string {
  // XML 1.0 禁止除 \t \n \r 以外的 C0 控制字符
  return raw.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/gu, "");
}

function escapeXmlText(raw: string): string {
  return stripIllegalXmlChars(raw)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeXmlAttr(raw: string): string {
  return escapeXmlText(raw)
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/** 安全包裹 XML CDATA，将正文中的 `]]>` 拆分为 `]]]]><![CDATA[>` 防止闭合逃逸与结构破坏。 */
export function wrapXmlCdata(raw: string): string {
  const safe = stripIllegalXmlChars(raw).replaceAll("]]>", "]]]]><![CDATA[>");
  return `<![CDATA[${safe}]]>`;
}

export function renderShownotesMarkdownToSafeHtml(markdown: string): string {
  const normalized = stripIllegalXmlChars(markdown).replace(/\r\n/g, "\n").trim();
  if (!normalized) return "";
  const blocks = normalized.split(/\n{2,}/);
  const htmlBlocks: string[] = [];
  for (const block of blocks) {
    const rawLines = block
      .split("\n")
      .map(line => line.trim())
      .filter(Boolean);
    if (rawLines.length === 0) continue;
    let lines = rawLines;
    const headingMatch = /^#{1,4}\s+(.+)$/u.exec(lines[0]!);
    if (headingMatch?.[1]) {
      htmlBlocks.push(`<h3>${escapeXmlText(headingMatch[1].trim())}</h3>`);
      lines = lines.slice(1);
      if (lines.length === 0) continue;
    }
    const isTimestampList =
      lines.length >= 1 && lines.every(line => /^(?:[-*•・]\s*)?(?:\d{1,2}:)?\d{2}:\d{2}\s+\S+/u.test(line));
    const isBulletList = lines.length >= 1 && lines.every(line => /^[-*•・]\s+\S+/u.test(line));
    if (isTimestampList || isBulletList) {
      const items = lines
        .map(line => line.replace(/^[-*•・]\s+/u, "").trim())
        .map(line => `<li>${escapeXmlText(line)}</li>`)
        .join("");
      htmlBlocks.push(`<ul>${items}</ul>`);
    } else {
      const joined = lines.map(line => escapeXmlText(line)).join("<br />");
      htmlBlocks.push(`<p>${joined}</p>`);
    }
  }
  return htmlBlocks.join("\n");
}

function normalizeEnclosureAudioMime(rawMime: string): string {
  const base = rawMime.split(";", 1)[0]!.trim().toLowerCase();
  if (base === "audio/mp3" || base === "audio/x-mp3") return "audio/mpeg";
  if (base === "audio/x-m4a" || base === "audio/m4a") return "audio/mp4";
  if (base === "audio/x-wav" || base === "audio/wave") return "audio/wav";
  return base || "audio/mpeg";
}

function audioExtensionForMime(mime: string): string {
  const normalized = normalizeEnclosureAudioMime(mime);
  if (normalized === "audio/mp4") return "m4a";
  if (normalized === "audio/wav") return "wav";
  return "mp3";
}

function imageExtensionForMime(mime: string): string {
  const base = mime.split(";", 1)[0]!.trim().toLowerCase();
  if (base === "image/jpeg") return "jpg";
  if (base === "image/webp") return "webp";
  return "png";
}

function toRfc2822Date(iso: string, fallbackIso: string): string {
  const parsed = Date.parse(iso);
  if (Number.isFinite(parsed)) {
    return new Date(parsed).toUTCString();
  }
  const fallback = Date.parse(fallbackIso);
  return new Date(Number.isFinite(fallback) ? fallback : 0).toUTCString();
}

function requireActiveShowByFeedToken(db: AgentDatabase, feedToken: string): PodcastShowRow {
  const candidateHashBuf = createHash("sha256").update(feedToken || "").digest();
  if (!FEED_TOKEN_PATTERN.test(feedToken)) {
    timingSafeEqual(candidateHashBuf, DUMMY_TOKEN_HASH_BUF);
    throw new AgentError("NOT_FOUND", "没有找到该播客订阅源。");
  }
  const candidateHashHex = candidateHashBuf.toString("hex");
  const row = stmt(db, "SELECT * FROM podcast_shows WHERE feed_token_hash = ?").get(candidateHashHex) as
    | PodcastShowRow
    | undefined;
  if (!row) {
    timingSafeEqual(candidateHashBuf, DUMMY_TOKEN_HASH_BUF);
    throw new AgentError("NOT_FOUND", "没有找到该播客订阅源。");
  }
  const storedBuf = Buffer.from(row.feed_token_hash, "hex");
  if (storedBuf.length !== candidateHashBuf.length || !timingSafeEqual(storedBuf, candidateHashBuf)) {
    throw new AgentError("NOT_FOUND", "没有找到该播客订阅源。");
  }
  const user = stmt(db, "SELECT disabled_at FROM studio_users WHERE id = ?").get(row.owner_id) as
    | { disabled_at: string | null }
    | undefined;
  if (user && user.disabled_at !== null) {
    throw new AgentError("NOT_FOUND", "没有找到该播客订阅源。");
  }
  return row;
}

function resolveVerifiedBlobForFeed(
  ctx: PodcastRssContext,
  ownerId: string,
  blobId: string,
): BlobRow & { path: string } {
  if (!ctx.blobs) {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "媒体存储未配置。");
  }
  const blob = ctx.blobs.get(ownerId, blobId);
  ctx.blobs.verify(blob);
  const filePath = ctx.blobs.filePath(blob.digest);
  let actualSize: number;
  try {
    actualSize = statSync(filePath).size;
  } catch {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "播客媒体文件缺失或校验失败。");
  }
  if (actualSize !== blob.size_bytes) {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "播客媒体文件大小与摘要不匹配。");
  }
  return { ...blob, path: filePath };
}

function parseEpisodePublishedAtMs(raw: string): number {
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
}

function parseClockNowMs(nowIso: string): number {
  const ms = Date.parse(nowIso);
  return Number.isFinite(ms) ? ms : 0;
}

function isEpisodePublishedByNow(publishedAt: string, nowMs: number): boolean {
  return parseEpisodePublishedAtMs(publishedAt) <= nowMs;
}

export function renderPublicPodcastFeedXml(
  ctx: PodcastRssContext,
  feedToken: string,
): RenderedPodcastFeedXml {
  const show = requireActiveShowByFeedToken(ctx.db, feedToken);
  const nowMs = parseClockNowMs(ctx.clock());
  const rawEpisodes = stmt(
    ctx.db,
    `SELECT *, rowid AS _rowid FROM podcast_episodes
      WHERE show_id = ? AND owner_id = ? AND archived_at IS NULL`,
  ).all(show.id, show.owner_id) as Array<PodcastEpisodeRow & { _rowid: number }>;
  const episodes: PodcastEpisodeRow[] = rawEpisodes
    .filter(ep => isEpisodePublishedByNow(ep.published_at, nowMs))
    .sort(
      (a, b) =>
        parseEpisodePublishedAtMs(b.published_at) - parseEpisodePublishedAtMs(a.published_at)
        || (Date.parse(b.created_at) || 0) - (Date.parse(a.created_at) || 0)
        || b._rowid - a._rowid,
    );

  const baseOrigin = normalizePublicOrigin(ctx.publicOrigin);
  const encodedToken = encodeURIComponent(feedToken);
  const selfFeedUrl = `${baseOrigin}/api/agent/v1/podcasts/feeds/${encodedToken}/rss.xml`;
  const latestEpisodeCoverId = episodes.find(ep => ep.cover_blob_id !== null)?.cover_blob_id ?? null;
  const hasShowCover = Boolean(show.cover_blob_id || latestEpisodeCoverId);
  const showCoverUrl = hasShowCover
    ? `${baseOrigin}/api/agent/v1/podcasts/feeds/${encodedToken}/cover`
    : null;

  const latestBuildIso = episodes[0]?.updated_at ?? show.updated_at;
  const lastBuildDate = toRfc2822Date(latestBuildIso, show.updated_at);

  const itemBlocks: string[] = [];
  for (const ep of episodes) {
    let exactAudioBytes = ep.audio_byte_length;
    if (ctx.blobs) {
      const blobRow = stmt(
        ctx.db,
        "SELECT size_bytes, purged_at FROM production_blobs WHERE id = ? AND owner_id = ?",
      ).get(ep.audio_blob_id, show.owner_id) as { size_bytes: number; purged_at: string | null } | undefined;
      if (!blobRow || blobRow.purged_at !== null) continue;
      exactAudioBytes = blobRow.size_bytes;
    }
    const audioUrl = `${baseOrigin}/api/agent/v1/podcasts/feeds/${encodedToken}/episodes/${encodeURIComponent(ep.id)}/audio`;
    const epCoverUrl = ep.cover_blob_id
      ? `${baseOrigin}/api/agent/v1/podcasts/feeds/${encodedToken}/episodes/${encodeURIComponent(ep.id)}/cover`
      : showCoverUrl;
    const enclosureType = normalizeEnclosureAudioMime(ep.audio_mime_type);
    const plainDescription = ep.summary || ep.shownotes_markdown || ep.title;
    const htmlContent =
      ep.shownotes_html || renderShownotesMarkdownToSafeHtml(ep.shownotes_markdown || plainDescription);
    const durationSeconds = Math.max(1, Math.round(ep.duration_seconds || 1));

    const itemLines = [
      "    <item>",
      `      <title>${escapeXmlText(ep.title)}</title>`,
      `      <guid isPermaLink="false">${escapeXmlText(ep.guid)}</guid>`,
      `      <pubDate>${toRfc2822Date(ep.published_at, ep.created_at)}</pubDate>`,
      `      <description>${escapeXmlText(plainDescription)}</description>`,
      `      <content:encoded>${wrapXmlCdata(htmlContent)}</content:encoded>`,
      `      <enclosure url="${escapeXmlAttr(audioUrl)}" length="${exactAudioBytes}" type="${escapeXmlAttr(enclosureType)}" />`,
      `      <itunes:author>${escapeXmlText(show.author_name)}</itunes:author>`,
      `      <itunes:duration>${durationSeconds}</itunes:duration>`,
      "      <itunes:explicit>false</itunes:explicit>",
      ...(ep.episode_number !== null ? [`      <itunes:episode>${ep.episode_number}</itunes:episode>`] : []),
      ...(epCoverUrl ? [`      <itunes:image href="${escapeXmlAttr(epCoverUrl)}" />`] : []),
      "    </item>",
    ];
    itemBlocks.push(itemLines.join("\n"));
  }

  const channelLines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:atom="http://www.w3.org/2005/Atom">',
    "  <channel>",
    `    <title>${escapeXmlText(show.title)}</title>`,
    `    <link>${escapeXmlText(baseOrigin)}</link>`,
    `    <description>${escapeXmlText(show.description)}</description>`,
    `    <language>${escapeXmlText(show.language)}</language>`,
    `    <lastBuildDate>${lastBuildDate}</lastBuildDate>`,
    `    <atom:link href="${escapeXmlAttr(selfFeedUrl)}" rel="self" type="application/rss+xml" />`,
    `    <itunes:author>${escapeXmlText(show.author_name)}</itunes:author>`,
    ...(show.subtitle ? [`    <itunes:subtitle>${escapeXmlText(show.subtitle)}</itunes:subtitle>`] : []),
    `    <itunes:summary>${escapeXmlText(show.description)}</itunes:summary>`,
    "    <itunes:type>episodic</itunes:type>",
    "    <itunes:explicit>false</itunes:explicit>",
    `    <itunes:category text="${escapeXmlAttr(show.category)}" />`,
    "    <itunes:owner>",
    `      <itunes:name>${escapeXmlText(show.author_name)}</itunes:name>`,
    ...(show.owner_email ? [`      <itunes:email>${escapeXmlText(show.owner_email)}</itunes:email>`] : []),
    "    </itunes:owner>",
    ...(showCoverUrl
      ? [
          `    <itunes:image href="${escapeXmlAttr(showCoverUrl)}" />`,
          "    <image>",
          `      <url>${escapeXmlText(showCoverUrl)}</url>`,
          `      <title>${escapeXmlText(show.title)}</title>`,
          `      <link>${escapeXmlText(baseOrigin)}</link>`,
          "    </image>",
        ]
      : []),
    ...itemBlocks,
    "  </channel>",
    "</rss>",
    "",
  ];

  const xml = channelLines.join("\n");
  const byteLength = Buffer.byteLength(xml, "utf8");
  const etag = `"rss-${createHash("sha256").update(xml, "utf8").digest("hex").slice(0, 32)}"`;
  return { xml, byteLength, etag };
}

export function resolvePublicPodcastShowCover(
  ctx: PodcastRssContext,
  feedToken: string,
): ResolvedPodcastMediaStream {
  const show = requireActiveShowByFeedToken(ctx.db, feedToken);
  const nowMs = parseClockNowMs(ctx.clock());
  let coverBlobId = show.cover_blob_id;
  if (!coverBlobId) {
    const fallbackRows = stmt(
      ctx.db,
      `SELECT cover_blob_id, published_at, rowid AS _rowid FROM podcast_episodes
        WHERE show_id = ? AND owner_id = ? AND archived_at IS NULL AND cover_blob_id IS NOT NULL`,
    ).all(show.id, show.owner_id) as Array<{ cover_blob_id: string; published_at: string; _rowid: number }>;
    const latestPublished = fallbackRows
      .filter(row => isEpisodePublishedByNow(row.published_at, nowMs))
      .sort(
        (a, b) =>
          parseEpisodePublishedAtMs(b.published_at) - parseEpisodePublishedAtMs(a.published_at)
          || b._rowid - a._rowid,
      )[0];
    coverBlobId = latestPublished?.cover_blob_id ?? null;
  }
  if (!coverBlobId) {
    throw new AgentError("NOT_FOUND", "该播客专辑尚未配置封面图片。");
  }
  const blob = resolveVerifiedBlobForFeed(ctx, show.owner_id, coverBlobId);
  const ext = imageExtensionForMime(blob.mime_type);
  return {
    blob,
    fileName: `podcast-show-${show.id}.${ext}`,
    mimeType: blob.mime_type.split(";", 1)[0]!.trim().toLowerCase(),
  };
}

export function resolvePublicPodcastEpisodeAudio(
  ctx: PodcastRssContext,
  feedToken: string,
  episodeId: string,
): ResolvedPodcastMediaStream {
  const show = requireActiveShowByFeedToken(ctx.db, feedToken);
  const nowMs = parseClockNowMs(ctx.clock());
  const episode = stmt(
    ctx.db,
    "SELECT * FROM podcast_episodes WHERE id = ? AND show_id = ? AND owner_id = ? AND archived_at IS NULL",
  ).get(episodeId, show.id, show.owner_id) as PodcastEpisodeRow | undefined;
  if (!episode || !isEpisodePublishedByNow(episode.published_at, nowMs)) {
    throw new AgentError("NOT_FOUND", "没有找到该播客单集音频。");
  }
  const blob = resolveVerifiedBlobForFeed(ctx, show.owner_id, episode.audio_blob_id);
  const mimeType = normalizeEnclosureAudioMime(episode.audio_mime_type || blob.mime_type);
  const ext = audioExtensionForMime(mimeType);
  return {
    blob,
    fileName: `episode-${episode.id}.${ext}`,
    mimeType,
  };
}

export function resolvePublicPodcastEpisodeCover(
  ctx: PodcastRssContext,
  feedToken: string,
  episodeId: string,
): ResolvedPodcastMediaStream {
  const show = requireActiveShowByFeedToken(ctx.db, feedToken);
  const nowMs = parseClockNowMs(ctx.clock());
  const episode = stmt(
    ctx.db,
    "SELECT * FROM podcast_episodes WHERE id = ? AND show_id = ? AND owner_id = ? AND archived_at IS NULL",
  ).get(episodeId, show.id, show.owner_id) as PodcastEpisodeRow | undefined;
  if (!episode || !isEpisodePublishedByNow(episode.published_at, nowMs)) {
    throw new AgentError("NOT_FOUND", "没有找到该播客单集。");
  }
  const coverBlobId = episode.cover_blob_id ?? show.cover_blob_id;
  if (!coverBlobId) {
    throw new AgentError("NOT_FOUND", "该播客单集未配置封面图片。");
  }
  const blob = resolveVerifiedBlobForFeed(ctx, show.owner_id, coverBlobId);
  const ext = imageExtensionForMime(blob.mime_type);
  return {
    blob,
    fileName: `episode-${episode.id}-cover.${ext}`,
    mimeType: blob.mime_type.split(";", 1)[0]!.trim().toLowerCase(),
  };
}
