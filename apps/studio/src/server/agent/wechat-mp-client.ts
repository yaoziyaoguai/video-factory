import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import type {
  DeleteWechatMpConnectionInput,
  SaveWechatMpConnectionInput,
  WechatMpConnectionView,
} from "../../shared/agent/generated/contracts.js";
import { countChars } from "../../shared/agent/social-publish-rules.js";
import {
  renderWechatInlineHtml,
  type ArticleSectionInput,
  type WechatSlotImageRef,
} from "./article-export.js";
import { stmt, type AgentDatabase } from "./db.js";
import { AgentError } from "./errors.js";
import { canonicalJson, digestOf, type AgentClock } from "./util.js";
import { validatorFor } from "./validate.js";

const WECHAT_API_ORIGIN = "https://api.weixin.qq.com";
const SEALED_VALUE_PREFIX = "enc:v1:";
const TOKEN_REFRESH_SAFETY_MS = 5 * 60 * 1000;
const WECHAT_TITLE_MAX_CHARS = 32;
const WECHAT_DIGEST_MAX_CHARS = 120;
const WECHAT_CONTENT_MAX_CHARS = 20_000;
const WECHAT_CONTENT_MAX_BYTES = 1024 * 1024;
const WECHAT_NEWSPIC_MAX_IMAGES = 20;
const WECHAT_NEWSPIC_CONTENT_MAX_CHARS = 1000;

const WECHAT_QUERY_SECRET_RE = /([?&](?:secret|appsecret|access_token)=)[^&\s"'#]+/gi;
const WECHAT_IPV4_OR_V6_IN_ERR_RE = /invalid ip\s+([0-9a-fA-F.:]{3,64})/i;

interface CachedAccessToken {
  accessToken: string;
  expiresAtMs: number;
}

const tokenCacheByDb = new WeakMap<AgentDatabase, Map<string, CachedAccessToken>>();
const detectedEgressIpByDb = new WeakMap<AgentDatabase, string>();

function getTokenCache(db: AgentDatabase): Map<string, CachedAccessToken> {
  let cache = tokenCacheByDb.get(db);
  if (!cache) {
    cache = new Map();
    tokenCacheByDb.set(db, cache);
  }
  return cache;
}

export interface WechatMpClientContext {
  db: AgentDatabase;
  clock: AgentClock;
  fetchImpl?: typeof fetch | undefined;
  egressIpHint?: string | null | undefined;
}

export interface WechatEmbeddedImageInput {
  slotKey: string;
  blobDigest: string;
  mimeType: string;
  bytes: Buffer;
  caption?: string | null;
}

export interface PushArticleToWechatInput {
  title: string;
  digest: string;
  author?: string | null;
  markdown: string;
  sections?: readonly ArticleSectionInput[];
  embeddedImages: readonly WechatEmbeddedImageInput[];
}

export interface PushArticleToWechatResult {
  mediaId: string;
  strippedLinkCount: number;
  uploadedInlineCount: number;
  cachedInlineCount: number;
  usedFallbackThumb: boolean;
}

export interface WechatImageSetCardInput {
  blobDigest: string;
  mimeType: string;
  bytes: Buffer;
  fileName?: string;
  caption?: string | null;
}

export interface PushImageSetToWechatInput {
  title: string;
  content: string;
  tags?: readonly string[];
  images: readonly WechatImageSetCardInput[];
}

export interface PushImageSetToWechatResult {
  mediaId: string;
  uploadedMaterialCount: number;
  cachedMaterialCount: number;
}

export class WechatMpPushError extends AgentError {
  readonly wechatErrCode: number | null;
  readonly detectedEgressIp: string | null;

  constructor(
    message: string,
    options?: {
      wechatErrCode?: number | null;
      detectedEgressIp?: string | null;
    },
  ) {
    super("INVALID_INPUT", message);
    this.name = "WechatMpPushError";
    this.wechatErrCode = options?.wechatErrCode ?? null;
    this.detectedEgressIp = options?.detectedEgressIp ?? null;
  }
}

/**
 * 彻底抹除任何异常文本、URL 或响应片段中的微信 AppSecret 与 access_token，防止敏感凭据进入日志或回执说明。
 */
export function scrubWechatSecrets(
  rawText: string,
  secrets: readonly (string | null | undefined)[] = [],
): string {
  let scrubbed = rawText.replace(WECHAT_QUERY_SECRET_RE, "$1[REDACTED]");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 4) {
      scrubbed = scrubbed.split(secret).join("[REDACTED]");
    }
  }
  return scrubbed;
}

function nowFacts(clock: AgentClock): { nowIso: string; nowMs: number } {
  const nowIso = clock();
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) {
    throw new Error(`Invalid AgentClock timestamp: ${String(nowIso)}`);
  }
  return { nowIso, nowMs };
}

function openStoredSecret(db: AgentDatabase, value: string): string {
  if (!value.startsWith(SEALED_VALUE_PREFIX)) return value;
  return stmt(db, "SELECT frame_open(?)").pluck().get(value) as string;
}

function sealStoredSecret(db: AgentDatabase, value: string): string {
  return stmt(db, "SELECT frame_seal(?)").pluck().get(value) as string;
}

function checkWechatCommandReceipt<T>(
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
    throw new AgentError("IDEMPOTENCY_CONFLICT", "同一命令 ID 已绑定不同请求内容。");
  }
  return JSON.parse(openStoredSecret(db, row.response_json)) as T;
}

function storeWechatCommandReceipt(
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

function assertConnectionViewShape(view: WechatMpConnectionView): WechatMpConnectionView {
  const verdict = validatorFor("WechatMpConnectionView")(view);
  if (!verdict.ok) {
    throw new AgentError("TEMPORARILY_UNAVAILABLE", `微信公众号连接响应契约校验失败：${verdict.message}`);
  }
  return view;
}

function resolveEgressIpHint(ctx: WechatMpClientContext): string | null {
  if (typeof ctx.egressIpHint === "string" && ctx.egressIpHint.trim()) {
    return ctx.egressIpHint.trim();
  }
  const envHint = process.env.FRAME_PUBLIC_EGRESS_IP?.trim();
  if (envHint) return envHint;
  return detectedEgressIpByDb.get(ctx.db) ?? null;
}

export function getWechatMpConnectionView(
  ctx: WechatMpClientContext,
  ownerId: string,
): WechatMpConnectionView {
  const row = stmt(
    ctx.db,
    `SELECT app_id, default_author, updated_at
     FROM wechat_mp_connections
     WHERE owner_id = ?`,
  ).get(ownerId) as
    | { app_id: string; default_author: string | null; updated_at: string }
    | undefined;
  const egressIpHint = resolveEgressIpHint(ctx);
  if (!row) {
    return assertConnectionViewShape({
      configured: false,
      appId: null,
      defaultAuthor: null,
      egressIpHint,
      updatedAt: null,
    });
  }
  return assertConnectionViewShape({
    configured: true,
    appId: row.app_id,
    defaultAuthor: row.default_author,
    egressIpHint,
    updatedAt: row.updated_at,
  });
}

export function hasWechatMpConnection(db: AgentDatabase, ownerId: string): boolean {
  const row = stmt(db, "SELECT 1 FROM wechat_mp_connections WHERE owner_id = ?").get(ownerId);
  return Boolean(row);
}

export function getWechatMpDefaultAuthor(db: AgentDatabase, ownerId: string): string | null {
  const row = stmt(
    db,
    "SELECT default_author FROM wechat_mp_connections WHERE owner_id = ?",
  ).get(ownerId) as { default_author: string | null } | undefined;
  return row?.default_author ?? null;
}

export function saveWechatMpConnection(
  ctx: WechatMpClientContext,
  ownerId: string,
  rawBody: unknown,
): WechatMpConnectionView {
  const verdict = validatorFor("SaveWechatMpConnectionInput")(rawBody);
  if (!verdict.ok) {
    throw new AgentError("INVALID_INPUT", `保存微信公众号连接请求格式无效：${verdict.message}`);
  }
  const input = rawBody as SaveWechatMpConnectionInput;
  const scopeKey = "wechat_mp_conn:save";
  const requestDigest = digestOf(input);

  const prior = checkWechatCommandReceipt<WechatMpConnectionView>(
    ctx.db,
    ownerId,
    scopeKey,
    input.commandId,
    requestDigest,
  );
  if (prior) return prior;

  const { nowIso } = nowFacts(ctx.clock);
  const appId = input.appId.trim();
  const trimmedSecret = typeof input.appSecret === "string" ? input.appSecret.trim() : "";
  const defaultAuthor =
    typeof input.defaultAuthor === "string" && input.defaultAuthor.trim().length > 0
      ? input.defaultAuthor.trim()
      : null;

  return ctx.db.transaction(() => {
    const replay = checkWechatCommandReceipt<WechatMpConnectionView>(
      ctx.db,
      ownerId,
      scopeKey,
      input.commandId,
      requestDigest,
    );
    if (replay) return replay;

    const existing = stmt(
      ctx.db,
      `SELECT app_id, app_secret_sealed
       FROM wechat_mp_connections
       WHERE owner_id = ?`,
    ).get(ownerId) as { app_id: string; app_secret_sealed: string } | undefined;

    if (!existing && trimmedSecret.length < 8) {
      throw new AgentError("INVALID_INPUT", "首次配置微信公众号连接时必须提供有效的 AppSecret。");
    }
    if (existing && existing.app_id !== appId && trimmedSecret.length < 8) {
      throw new AgentError("INVALID_INPUT", "更换微信公众号 AppID 时必须同时填写新账号对应的 AppSecret。");
    }

    const nextSealedSecret =
      trimmedSecret.length >= 8 ? sealStoredSecret(ctx.db, trimmedSecret) : existing!.app_secret_sealed;

    stmt(
      ctx.db,
      `INSERT INTO wechat_mp_connections(owner_id, app_id, app_secret_sealed, default_author, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(owner_id) DO UPDATE SET
         app_id = excluded.app_id,
         app_secret_sealed = excluded.app_secret_sealed,
         default_author = excluded.default_author,
         updated_at = excluded.updated_at`,
    ).run(ownerId, appId, nextSealedSecret, defaultAuthor, nowIso);

    // 凭据更新后清理该账号的内存 access_token 缓存
    const cache = getTokenCache(ctx.db);
    for (const key of [...cache.keys()]) {
      if (key.startsWith(`${ownerId}\u0000`)) cache.delete(key);
    }

    const view = assertConnectionViewShape({
      configured: true,
      appId,
      defaultAuthor,
      egressIpHint: resolveEgressIpHint(ctx),
      updatedAt: nowIso,
    });
    storeWechatCommandReceipt(ctx.db, nowIso, ownerId, scopeKey, input.commandId, requestDigest, view);
    return view;
  }).immediate();
}

export function deleteWechatMpConnection(
  ctx: WechatMpClientContext,
  ownerId: string,
  rawBody: unknown,
): WechatMpConnectionView {
  const verdict = validatorFor("DeleteWechatMpConnectionInput")(rawBody);
  if (!verdict.ok) {
    throw new AgentError("INVALID_INPUT", `断开微信公众号连接请求格式无效：${verdict.message}`);
  }
  const input = rawBody as DeleteWechatMpConnectionInput;
  const scopeKey = "wechat_mp_conn:delete";
  const requestDigest = digestOf(input);

  const prior = checkWechatCommandReceipt<WechatMpConnectionView>(
    ctx.db,
    ownerId,
    scopeKey,
    input.commandId,
    requestDigest,
  );
  if (prior) return prior;

  const { nowIso } = nowFacts(ctx.clock);
  return ctx.db.transaction(() => {
    const replay = checkWechatCommandReceipt<WechatMpConnectionView>(
      ctx.db,
      ownerId,
      scopeKey,
      input.commandId,
      requestDigest,
    );
    if (replay) return replay;

    stmt(ctx.db, "DELETE FROM wechat_mp_connections WHERE owner_id = ?").run(ownerId);
    stmt(ctx.db, "DELETE FROM wechat_mp_media_cache WHERE owner_id = ?").run(ownerId);

    const cache = getTokenCache(ctx.db);
    for (const key of [...cache.keys()]) {
      if (key.startsWith(`${ownerId}\u0000`)) cache.delete(key);
    }

    const view = assertConnectionViewShape({
      configured: false,
      appId: null,
      defaultAuthor: null,
      egressIpHint: resolveEgressIpHint(ctx),
      updatedAt: null,
    });
    storeWechatCommandReceipt(ctx.db, nowIso, ownerId, scopeKey, input.commandId, requestDigest, view);
    return view;
  }).immediate();
}

// —— 纯 Node 零依赖 900×383 极简封面 PNG 生成器（用于无配图纯文字长文的微信草稿 thumb_media_id 兜底） ——

const CRC32_TABLE = (() => {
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

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBytes, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([lenBuf, body, crcBuf]);
}

let cachedFallbackCoverPng: { bytes: Buffer; digest: string } | null = null;

export function buildFallbackWechatThumbPng(): { bytes: Buffer; digest: string } {
  if (cachedFallbackCoverPng) return cachedFallbackCoverPng;
  const width = 900;
  const height = 383;
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 2; // RGB truecolor
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowStride = 1 + width * 3;
  const raw = Buffer.alloc(height * rowStride);
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowStride;
    raw[rowStart] = 0; // Filter: None
    const isFrameBorder = y === 24 || y === height - 25;
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 3;
      const onRect = isFrameBorder ? x >= 32 && x <= width - 33 : (x === 32 || x === width - 33) && y >= 24 && y <= height - 25;
      if (onRect) {
        raw[px] = 0x4a;
        raw[px + 1] = 0x50;
        raw[px + 2] = 0x5c;
      } else {
        raw[px] = 0x1d;
        raw[px + 1] = 0x20;
        raw[px + 2] = 0x26;
      }
    }
  }

  const idat = deflateSync(raw, { level: 6 });
  const bytes = Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  const digest = createHash("sha256").update(bytes).digest("hex");
  cachedFallbackCoverPng = { bytes, digest };
  return cachedFallbackCoverPng;
}

function buildMultipartMediaPayload(
  fileBytes: Buffer,
  fileName: string,
  mimeType: string,
): { body: Buffer; contentType: string } {
  const boundary = `----FrameWechatMedia${createHash("sha256").update(fileBytes).digest("hex").slice(0, 24)}`;
  const safeName = fileName.replace(/["\\\r\n]/g, "_");
  const head = Buffer.from(
    `--${boundary}\r\n`
      + `Content-Disposition: form-data; name="media"; filename="${safeName}"\r\n`
      + `Content-Type: ${mimeType}\r\n\r\n`,
    "utf8",
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return {
    body: Buffer.concat([head, fileBytes, tail]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function extForImageMime(mimeType: string): string {
  const normalized = mimeType.toLowerCase();
  if (normalized === "image/jpeg" || normalized === "image/jpg") return "jpg";
  if (normalized === "image/webp") return "webp";
  return "png";
}

function mapWechatApiFailure(
  db: AgentDatabase,
  errcode: number,
  errmsg: string,
  secrets: readonly (string | null | undefined)[],
): WechatMpPushError {
  const cleanMsg = scrubWechatSecrets(errmsg || "未知微信接口错误", secrets);
  if (errcode === 40164) {
    const ipMatch = WECHAT_IPV4_OR_V6_IN_ERR_RE.exec(cleanMsg);
    const detectedIp = ipMatch?.[1] ?? null;
    if (detectedIp) {
      detectedEgressIpByDb.set(db, detectedIp);
    }
    const ipDisplay = detectedIp ? `（检测到当前出口 IP：${detectedIp}）` : "";
    return new WechatMpPushError(
      `微信公众号 IP 白名单未放行当前服务器${ipDisplay}：请登录微信公众平台「设置与开发 -> 基本配置 -> IP 白名单」添加${detectedIp ? ` ${detectedIp}` : "当前出口 IP"} 后重试。`,
      { wechatErrCode: errcode, detectedEgressIp: detectedIp },
    );
  }
  if (errcode === 40001 || errcode === 40125) {
    return new WechatMpPushError(
      `微信公众号 AppSecret 校验失败（错误码 ${errcode}），请在公众号连接卡片重新填写最新的开发者密码（AppSecret）。`,
      { wechatErrCode: errcode },
    );
  }
  if (errcode === 40013) {
    return new WechatMpPushError(
      "微信公众号 AppID 无效（错误码 40013），请核对公众平台「设置与开发 -> 基本配置」中的开发者 ID。",
      { wechatErrCode: errcode },
    );
  }
  if (errcode === 48001) {
    return new WechatMpPushError(
      "当前微信公众号无草稿箱或素材上传接口权限（错误码 48001），请在微信公众平台「设置与开发 -> 接口权限」核对草稿箱能力。",
      { wechatErrCode: errcode },
    );
  }
  if (errcode === 45009) {
    return new WechatMpPushError(
      "微信公众号接口今日调用频次已达上限（错误码 45009），请稍后再试或在公众平台执行接口清零。",
      { wechatErrCode: errcode },
    );
  }
  if (errcode === 45002 || errcode === 45066) {
    return new WechatMpPushError(
      `微信公众号草稿正文或摘要超出官方长度限制（错误码 ${errcode}）：${cleanMsg}`,
      { wechatErrCode: errcode },
    );
  }
  return new WechatMpPushError(
    `微信公众号接口调用失败（错误码 ${errcode}）：${cleanMsg}`,
    { wechatErrCode: errcode },
  );
}

async function safeWechatJsonRequest(
  fetchImpl: typeof fetch,
  db: AgentDatabase,
  url: string,
  init: RequestInit | undefined,
  secrets: readonly (string | null | undefined)[],
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetchImpl(url, init);
  } catch (error) {
    const rawReason = error instanceof Error ? error.message : String(error);
    throw new WechatMpPushError(
      `连接微信公众平台接口失败：${scrubWechatSecrets(rawReason, secrets)}`,
    );
  }

  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    const rawReason = error instanceof Error ? error.message : String(error);
    throw new WechatMpPushError(
      `读取微信公众平台响应失败：${scrubWechatSecrets(rawReason, secrets)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    throw new WechatMpPushError(
      `微信公众平台返回了非 JSON 响应（HTTP ${response.status}）：${scrubWechatSecrets(text.slice(0, 180), secrets)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new WechatMpPushError(`微信公众平台响应结构异常（HTTP ${response.status}）。`);
  }
  const obj = parsed as Record<string, unknown>;
  const errcode = typeof obj.errcode === "number" ? obj.errcode : 0;
  if (errcode !== 0) {
    const errmsg = typeof obj.errmsg === "string" ? obj.errmsg : "";
    throw mapWechatApiFailure(db, errcode, errmsg, secrets);
  }
  if (!response.ok) {
    throw new WechatMpPushError(
      `微信公众平台返回 HTTP ${response.status}：${scrubWechatSecrets(text.slice(0, 180), secrets)}`,
    );
  }
  return obj;
}

async function resolveAccessToken(
  ctx: WechatMpClientContext,
  fetchImpl: typeof fetch,
  ownerId: string,
  appId: string,
  appSecret: string,
): Promise<{ accessToken: string; cacheKey: string }> {
  const { nowMs } = nowFacts(ctx.clock);
  const secretDigest = createHash("sha256").update(appSecret).digest("hex");
  const cacheKey = `${ownerId}\u0000${appId}\u0000${secretDigest}`;
  const cache = getTokenCache(ctx.db);
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAtMs > nowMs) {
    return { accessToken: cached.accessToken, cacheKey };
  }

  const tokenUrl =
    `${WECHAT_API_ORIGIN}/cgi-bin/token?grant_type=client_credential`
    + `&appid=${encodeURIComponent(appId)}&secret=${encodeURIComponent(appSecret)}`;
  const data = await safeWechatJsonRequest(fetchImpl, ctx.db, tokenUrl, { method: "GET" }, [appSecret]);
  const accessToken = typeof data.access_token === "string" ? data.access_token.trim() : "";
  if (!accessToken) {
    throw new WechatMpPushError("微信公众平台未返回有效的 access_token。");
  }
  const expiresInSec = typeof data.expires_in === "number" && Number.isFinite(data.expires_in) ? data.expires_in : 7200;
  const ttlMs = Math.max(60_000, expiresInSec * 1000 - TOKEN_REFRESH_SAFETY_MS);
  cache.set(cacheKey, {
    accessToken,
    expiresAtMs: nowMs + ttlMs,
  });
  return { accessToken, cacheKey };
}

export async function pushArticleToWechatDraftBox(
  ctx: WechatMpClientContext,
  ownerId: string,
  input: PushArticleToWechatInput,
): Promise<PushArticleToWechatResult> {
  const fetchImpl = ctx.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new WechatMpPushError("当前运行环境未提供可用的 HTTPS fetch 实现。");
  }

  const connRow = stmt(
    ctx.db,
    `SELECT app_id, app_secret_sealed, default_author
     FROM wechat_mp_connections
     WHERE owner_id = ?`,
  ).get(ownerId) as
    | { app_id: string; app_secret_sealed: string; default_author: string | null }
    | undefined;
  if (!connRow) {
    throw new WechatMpPushError("尚未配置微信公众号连接，请先填写公众号 AppID 与 AppSecret。");
  }

  const title = input.title.trim();
  const digest = input.digest.trim();
  const titleLen = countChars(title);
  const digestLen = countChars(digest);
  if (titleLen < 1 || titleLen > WECHAT_TITLE_MAX_CHARS) {
    throw new WechatMpPushError(
      `微信公众号草稿标题需为 1–${WECHAT_TITLE_MAX_CHARS} 个字（当前 ${titleLen} 字）。`,
    );
  }
  if (digestLen > WECHAT_DIGEST_MAX_CHARS) {
    throw new WechatMpPushError(
      `微信公众号草稿摘要不能超过 ${WECHAT_DIGEST_MAX_CHARS} 个字（当前 ${digestLen} 字）。`,
    );
  }

  // 先做零网络预排版，提取实际命中的图片槽位并前置校验 20,000 字上限
  const placeholderMap = new Map<string, WechatSlotImageRef>();
  const embeddedBySlot = new Map<string, WechatEmbeddedImageInput>();
  for (const img of input.embeddedImages) {
    embeddedBySlot.set(img.slotKey, img);
    placeholderMap.set(img.slotKey, {
      url: `https://mmbiz.qpic.cn/placeholder/${encodeURIComponent(img.slotKey)}`,
      ...(img.caption !== undefined ? { caption: img.caption } : {}),
    });
  }
  const dryRun = renderWechatInlineHtml({
    title,
    markdown: input.markdown,
    ...(input.sections ? { sections: input.sections } : {}),
    imagesBySlot: placeholderMap,
    stripExternalLinks: true,
  });
  if (dryRun.charCount >= WECHAT_CONTENT_MAX_CHARS) {
    throw new WechatMpPushError(
      `微信公众号单篇草稿正文需小于 ${WECHAT_CONTENT_MAX_CHARS} 字（当前 ${dryRun.charCount} 字）。`,
    );
  }

  const appId = connRow.app_id;
  const appSecret = openStoredSecret(ctx.db, connRow.app_secret_sealed);
  const author = (input.author ?? connRow.default_author ?? "").trim().slice(0, 16);

  const { accessToken, cacheKey } = await resolveAccessToken(ctx, fetchImpl, ownerId, appId, appSecret);
  const secrets = [appSecret, accessToken];

  const runWithTokenInvalidation = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof WechatMpPushError && (error.wechatErrCode === 40001 || error.wechatErrCode === 42001)) {
        getTokenCache(ctx.db).delete(cacheKey);
      }
      throw error;
    }
  };

  // 1) 上传或复用正文实际引用的内嵌配图（media/uploadimg -> mmbiz.qpic.cn URL）
  const selectCache = stmt(
    ctx.db,
    `SELECT wechat_url, wechat_media_id
     FROM wechat_mp_media_cache
     WHERE owner_id = ? AND app_id = ? AND blob_digest = ? AND usage_kind = ?`,
  );
  const upsertCache = stmt(
    ctx.db,
    `INSERT INTO wechat_mp_media_cache(
       owner_id, app_id, blob_digest, usage_kind, wechat_url, wechat_media_id, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(owner_id, app_id, blob_digest, usage_kind) DO UPDATE SET
       wechat_url = excluded.wechat_url,
       wechat_media_id = excluded.wechat_media_id,
       created_at = excluded.created_at`,
  );

  const resolvedSlotMap = new Map<string, WechatSlotImageRef>();
  let uploadedInlineCount = 0;
  let cachedInlineCount = 0;

  for (const slotKey of dryRun.referencedSlots) {
    const img = embeddedBySlot.get(slotKey);
    if (!img) continue;
    const cached = selectCache.get(ownerId, appId, img.blobDigest, "inline_img") as
      | { wechat_url: string | null; wechat_media_id: string | null }
      | undefined;
    let wechatUrl = cached?.wechat_url ?? null;
    if (wechatUrl) {
      cachedInlineCount += 1;
    } else {
      const ext = extForImageMime(img.mimeType);
      const multipart = buildMultipartMediaPayload(img.bytes, `${slotKey}.${ext}`, img.mimeType);
      const uploadUrl = `${WECHAT_API_ORIGIN}/cgi-bin/media/uploadimg?access_token=${encodeURIComponent(accessToken)}`;
      const uploaded = await runWithTokenInvalidation(() =>
        safeWechatJsonRequest(
          fetchImpl,
          ctx.db,
          uploadUrl,
          {
            method: "POST",
            headers: { "content-type": multipart.contentType },
            body: new Uint8Array(multipart.body),
          },
          secrets,
        ),
      );
      wechatUrl = typeof uploaded.url === "string" ? uploaded.url.trim() : "";
      if (!wechatUrl) {
        throw new WechatMpPushError(`微信公众号正文配图（${slotKey}）上传未返回有效图片 URL。`);
      }
      upsertCache.run(ownerId, appId, img.blobDigest, "inline_img", wechatUrl, null, nowFacts(ctx.clock).nowIso);
      uploadedInlineCount += 1;
    }
    resolvedSlotMap.set(slotKey, {
      url: wechatUrl,
      ...(img.caption !== undefined ? { caption: img.caption } : {}),
    });
  }

  // 2) 上传或复用封面永久素材 thumb_media_id（优先首张引用配图或首张绑定配图，无图则生成 900×383 极简纯色封面）
  const firstReferencedImg = dryRun.referencedSlots
    .map(slot => embeddedBySlot.get(slot))
    .find((item): item is WechatEmbeddedImageInput => item !== undefined);
  const coverSource = firstReferencedImg ?? input.embeddedImages[0] ?? null;
  let thumbBlobDigest: string;
  let thumbBytes: Buffer;
  let thumbMimeType: string;
  let usedFallbackThumb = false;

  if (coverSource) {
    thumbBlobDigest = coverSource.blobDigest;
    thumbBytes = coverSource.bytes;
    thumbMimeType = coverSource.mimeType;
  } else {
    const fallback = buildFallbackWechatThumbPng();
    thumbBlobDigest = fallback.digest;
    thumbBytes = fallback.bytes;
    thumbMimeType = "image/png";
    usedFallbackThumb = true;
  }

  const cachedThumb = selectCache.get(ownerId, appId, thumbBlobDigest, "thumb") as
    | { wechat_url: string | null; wechat_media_id: string | null }
    | undefined;
  let thumbMediaId = cachedThumb?.wechat_media_id ?? null;
  if (!thumbMediaId) {
    const ext = extForImageMime(thumbMimeType);
    const multipart = buildMultipartMediaPayload(thumbBytes, `thumb-cover.${ext}`, thumbMimeType);
    const materialUrl =
      `${WECHAT_API_ORIGIN}/cgi-bin/material/add_material?access_token=${encodeURIComponent(accessToken)}&type=image`;
    const uploadedThumb = await runWithTokenInvalidation(() =>
      safeWechatJsonRequest(
        fetchImpl,
        ctx.db,
        materialUrl,
        {
          method: "POST",
          headers: { "content-type": multipart.contentType },
          body: new Uint8Array(multipart.body),
        },
        secrets,
      ),
    );
    thumbMediaId = typeof uploadedThumb.media_id === "string" ? uploadedThumb.media_id.trim() : "";
    if (!thumbMediaId) {
      throw new WechatMpPushError("微信公众号封面素材上传未返回有效的 media_id。");
    }
    const thumbUrl = typeof uploadedThumb.url === "string" ? uploadedThumb.url.trim() : null;
    upsertCache.run(ownerId, appId, thumbBlobDigest, "thumb", thumbUrl, thumbMediaId, nowFacts(ctx.clock).nowIso);
  }

  // 3) 生成最终白名单内联样式 HTML 并校验 < 1 MiB 载荷限制
  const finalRendered = renderWechatInlineHtml({
    title,
    markdown: input.markdown,
    ...(input.sections ? { sections: input.sections } : {}),
    imagesBySlot: resolvedSlotMap,
    stripExternalLinks: true,
  });
  if (finalRendered.byteLength >= WECHAT_CONTENT_MAX_BYTES) {
    throw new WechatMpPushError(
      `微信公众号单篇草稿 HTML 体积需小于 1 MiB（当前 ${(finalRendered.byteLength / 1024).toFixed(1)} KiB）。`,
    );
  }

  // 4) 推送至微信公众号官方草稿箱 cgi-bin/draft/add
  const draftAddUrl = `${WECHAT_API_ORIGIN}/cgi-bin/draft/add?access_token=${encodeURIComponent(accessToken)}`;
  const draftPayload = {
    articles: [
      {
        article_type: "news",
        title,
        ...(author ? { author } : {}),
        digest,
        content: finalRendered.html,
        thumb_media_id: thumbMediaId,
        need_open_comment: 0,
        only_fans_can_comment: 0,
      },
    ],
  };
  const draftRes = await runWithTokenInvalidation(() =>
    safeWechatJsonRequest(
      fetchImpl,
      ctx.db,
      draftAddUrl,
      {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify(draftPayload),
      },
      secrets,
    ),
  );
  const mediaId = typeof draftRes.media_id === "string" ? draftRes.media_id.trim() : "";
  if (!mediaId) {
    throw new WechatMpPushError("微信公众号草稿箱接口未返回有效的草稿 media_id。");
  }

  return {
    mediaId,
    strippedLinkCount: finalRendered.strippedLinkCount,
    uploadedInlineCount,
    cachedInlineCount,
    usedFallbackThumb,
  };
}

/**
 * 将 1..20 张有序套图作为微信公众号“小绿书”图片消息（article_type = "newspic"）直推官方草稿箱。
 * 逐张优先查询 wechat_mp_media_cache(usage_kind = 'thumb') 复用永久图片 media_id，避免重推耗尽每日永久素材配额。
 */
export async function pushImageSetToWechatDraftBox(
  ctx: WechatMpClientContext,
  ownerId: string,
  input: PushImageSetToWechatInput,
): Promise<PushImageSetToWechatResult> {
  const fetchImpl = ctx.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new WechatMpPushError("当前运行环境未提供可用的 HTTPS fetch 实现。");
  }

  const connRow = stmt(
    ctx.db,
    `SELECT app_id, app_secret_sealed
     FROM wechat_mp_connections
     WHERE owner_id = ?`,
  ).get(ownerId) as { app_id: string; app_secret_sealed: string } | undefined;
  if (!connRow) {
    throw new WechatMpPushError("尚未配置微信公众号连接，请先填写公众号 AppID 与 AppSecret。");
  }

  if (!Array.isArray(input.images) || input.images.length < 1 || input.images.length > WECHAT_NEWSPIC_MAX_IMAGES) {
    throw new WechatMpPushError(
      `微信公众号小绿书图片消息需包含 1–${WECHAT_NEWSPIC_MAX_IMAGES} 张图片（当前 ${input.images?.length ?? 0} 张）。`,
    );
  }

  const title = input.title.trim();
  const titleLen = countChars(title);
  if (titleLen < 1 || titleLen > WECHAT_TITLE_MAX_CHARS) {
    throw new WechatMpPushError(
      `微信公众号小绿书标题需为 1–${WECHAT_TITLE_MAX_CHARS} 个字（当前 ${titleLen} 字）。`,
    );
  }

  const cleanTags = (input.tags ?? [])
    .map(tag => tag.replace(/^[#\s]+|\s+$/g, ""))
    .filter(Boolean)
    .map(tag => `#${tag}`);
  const baseBody = input.content.trim();
  const combinedBody = [baseBody, cleanTags.join(" ")].filter(Boolean).join("\n\n") || title;
  const contentLen = countChars(combinedBody);
  if (contentLen > WECHAT_NEWSPIC_CONTENT_MAX_CHARS) {
    throw new WechatMpPushError(
      `微信公众号小绿书正文描述不能超过 ${WECHAT_NEWSPIC_CONTENT_MAX_CHARS} 个字（当前 ${contentLen} 字）。`,
    );
  }

  const appId = connRow.app_id;
  const appSecret = openStoredSecret(ctx.db, connRow.app_secret_sealed);
  const { accessToken, cacheKey } = await resolveAccessToken(ctx, fetchImpl, ownerId, appId, appSecret);
  const secrets = [appSecret, accessToken];

  const runWithTokenInvalidation = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof WechatMpPushError && (error.wechatErrCode === 40001 || error.wechatErrCode === 42001)) {
        getTokenCache(ctx.db).delete(cacheKey);
      }
      throw error;
    }
  };

  const selectCache = stmt(
    ctx.db,
    `SELECT wechat_url, wechat_media_id
     FROM wechat_mp_media_cache
     WHERE owner_id = ? AND app_id = ? AND blob_digest = ? AND usage_kind = ?`,
  );
  const upsertCache = stmt(
    ctx.db,
    `INSERT INTO wechat_mp_media_cache(
       owner_id, app_id, blob_digest, usage_kind, wechat_url, wechat_media_id, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(owner_id, app_id, blob_digest, usage_kind) DO UPDATE SET
       wechat_url = excluded.wechat_url,
       wechat_media_id = excluded.wechat_media_id,
       created_at = excluded.created_at`,
  );

  const imageList: Array<{ image_media_id: string }> = [];
  let uploadedMaterialCount = 0;
  let cachedMaterialCount = 0;

  for (let i = 0; i < input.images.length; i++) {
    const img = input.images[i]!;
    const cached = selectCache.get(ownerId, appId, img.blobDigest, "thumb") as
      | { wechat_url: string | null; wechat_media_id: string | null }
      | undefined;
    let mediaId = cached?.wechat_media_id ?? null;
    if (mediaId) {
      cachedMaterialCount += 1;
    } else {
      const ext = extForImageMime(img.mimeType);
      const fileName = img.fileName || `newspic-${String(i + 1).padStart(2, "0")}.${ext}`;
      const multipart = buildMultipartMediaPayload(img.bytes, fileName, img.mimeType);
      const materialUrl =
        `${WECHAT_API_ORIGIN}/cgi-bin/material/add_material?access_token=${encodeURIComponent(accessToken)}&type=image`;
      const uploaded = await runWithTokenInvalidation(() =>
        safeWechatJsonRequest(
          fetchImpl,
          ctx.db,
          materialUrl,
          {
            method: "POST",
            headers: { "content-type": multipart.contentType },
            body: new Uint8Array(multipart.body),
          },
          secrets,
        ),
      );
      mediaId = typeof uploaded.media_id === "string" ? uploaded.media_id.trim() : "";
      if (!mediaId) {
        throw new WechatMpPushError(`微信公众号小绿书第 ${i + 1} 张图片上传未返回有效的永久素材 media_id。`);
      }
      const wechatUrl = typeof uploaded.url === "string" ? uploaded.url.trim() : null;
      upsertCache.run(ownerId, appId, img.blobDigest, "thumb", wechatUrl, mediaId, nowFacts(ctx.clock).nowIso);
      uploadedMaterialCount += 1;
    }
    imageList.push({ image_media_id: mediaId });
  }

  const draftAddUrl = `${WECHAT_API_ORIGIN}/cgi-bin/draft/add?access_token=${encodeURIComponent(accessToken)}`;
  const draftPayload = {
    articles: [
      {
        article_type: "newspic",
        title,
        content: combinedBody,
        need_open_comment: 0,
        only_fans_can_comment: 0,
        image_info: {
          image_list: imageList,
        },
      },
    ],
  };

  const draftRes = await runWithTokenInvalidation(() =>
    safeWechatJsonRequest(
      fetchImpl,
      ctx.db,
      draftAddUrl,
      {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify(draftPayload),
      },
      secrets,
    ),
  );
  const draftMediaId = typeof draftRes.media_id === "string" ? draftRes.media_id.trim() : "";
  if (!draftMediaId) {
    throw new WechatMpPushError("微信公众号小绿书草稿箱接口未返回有效的草稿 media_id。");
  }

  return {
    mediaId: draftMediaId,
    uploadedMaterialCount,
    cachedMaterialCount,
  };
}
