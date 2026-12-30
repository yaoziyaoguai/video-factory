import type { Multipart } from "@fastify/multipart";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ImageContent } from "@earendil-works/pi-ai";
import type {
  MediaContent,
  MediaProvenance,
  RevisionRef,
  UploadAttachment,
  UploadFacts,
  UploadForm,
  UploadMime,
  UploadReceipt,
  UploadSessionState,
} from "../../shared/agent/generated/contracts.js";
import { getArtifactRow, insertRevision } from "./artifact-store.js";
import {
  checkCommandReceipt, nameUntitledConversation,
  nextSeq,
  requireActiveConversation,
  rowToConversation,
  storeCommandReceipt,
} from "./conversation-store.js";
import type { AgentDatabase } from "./db.js";
import { AgentError } from "./errors.js";
import { insertEvent, type EventHub } from "./event-log.js";
import { readModelImage, resizeImageForModel } from "./image-projection.js";
import { recordBlobSources } from "./material-store.js";
import {
  decodeUploadedVideo,
  createVideoPreview,
  extractVideoFrames,
  InvalidAudioOutput,
  InvalidImageFile,
  InvalidVideoFile,
  probeAudioOutputFile,
  probeImageFile,
  probeVideoFile,
} from "./media-probe.js";
import type { PreparedFile, ProductionBlobs } from "./production-blobs.js";
import { newAgentId, type AgentClock } from "./util.js";
import { validatorFor } from "./validate.js";

const mimeByExt = new Map<string, UploadMime>([
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".png", "image/png"],
  [".webp", "image/webp"],
  [".webm", "video/webm"],
  [".mp4", "video/mp4"],
  [".mov", "video/quicktime"],
  [".mp3", "audio/mpeg"],
  [".wav", "audio/wav"],
  [".m4a", "audio/mp4"],
]);
const MiB = 1024 * 1024;
export const CHUNK_MIN_BYTES = 256 * 1024;
export const CHUNK_DEFAULT_BYTES = 4 * MiB;
export const CHUNK_MAX_BYTES = 8 * MiB;
const MAX_CONVERSATION_UPLOAD_SESSIONS = 24;
const MAX_GLOBAL_UPLOAD_SESSIONS = 128;
const UPLOAD_SESSION_ID_PATTERN = /^[a-f0-9]{32}$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;

export const uploadLimits = {
  files: 1,
  fields: 3,
  parts: 5,
  fileSize: 1024 * MiB + 1,
  fieldSize: 1024,
  fieldNameSize: 40,
};

export type { UploadSessionState } from "../../shared/agent/generated/contracts.js";

interface UploadSessionMeta {
  ownerId: string;
  conversationId: string;
  commandId: string;
  expectedRevision: number;
  rights: UploadForm["rights"];
  fileName: string;
  mimeType: UploadMime;
  sizeBytes: number;
  chunkSize: number;
  totalChunks: number;
  digest?: string;
  generation?: string;
  createdAt: string;
}

function sessionGeneration(meta: UploadSessionMeta): string {
  return meta.generation ?? `legacy:${meta.createdAt}`;
}

type SessionLifecycleState = "active" | "draining_for_complete" | "completing" | "cancelling" | "closed";

interface InFlightChunkWrite {
  id: string;
  chunkIndex: number;
  generation: string;
  controller: AbortController;
  done: Promise<void>;
  resolveDone: () => void;
}

interface SessionCoordinator {
  dir: string;
  generation: string;
  ownerId: string;
  conversationId: string;
  state: SessionLifecycleState;
  inFlight: Set<InFlightChunkWrite>;
  cancelController: AbortController;
}

const publishLocks = new Map<string, Promise<void>>();
const sessionCoordinators = new Map<string, SessionCoordinator>();

// 发布受控区短锁：仅保护状态切换、在途写入登记与原子 rename，绝不包住流式写盘或等待排空。
async function withPublishLock<T>(dir: string, action: () => Promise<T> | T): Promise<T> {
  const previous = publishLocks.get(dir);
  let release!: () => void;
  const next = new Promise<void>(resolve => { release = resolve; });
  publishLocks.set(dir, next);
  await previous;
  try {
    return await action();
  } finally {
    if (publishLocks.get(dir) === next) publishLocks.delete(dir);
    release();
  }
}

async function loadActiveCoordinator(
  dir: string,
  ownerId: string,
  conversationId: string,
): Promise<{ coordinator: SessionCoordinator; meta: UploadSessionMeta } | undefined> {
  const meta = await readUploadMeta(dir);
  if (!meta) {
    const stale = sessionCoordinators.get(dir);
    if (stale) {
      stale.state = "closed";
      sessionCoordinators.delete(dir);
    }
    return undefined;
  }
  if (meta.ownerId !== ownerId || meta.conversationId !== conversationId) return undefined;
  const generation = sessionGeneration(meta);
  let coordinator = sessionCoordinators.get(dir);
  if (!coordinator || coordinator.generation !== generation) {
    coordinator = {
      dir,
      generation,
      ownerId: meta.ownerId,
      conversationId: meta.conversationId,
      state: "active",
      inFlight: new Set(),
      cancelController: new AbortController(),
    };
    sessionCoordinators.set(dir, coordinator);
  }
  return { coordinator, meta };
}

async function waitPendingOrAbort(pending: readonly Promise<void>[], signal: AbortSignal): Promise<void> {
  if (!pending.length) return;
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("已取消上传", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    void Promise.allSettled(pending).then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

type UploadDescriptor = Pick<UploadSessionMeta, "fileName" | "mimeType" | "sizeBytes" | "rights">;

function sameUpload(a: UploadDescriptor, b: UploadDescriptor): boolean {
  return a.fileName === b.fileName && a.mimeType === b.mimeType && a.sizeBytes === b.sizeBytes && a.rights === b.rights;
}

function parseUploadDigest(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !SHA256_HEX_PATTERN.test(value)) throw new AgentError("INVALID_INPUT", "文件摘要格式无效。");
  return value;
}

interface UploadTurn {
  previousDigest: string | undefined;
  verifiedDigest: string | undefined;
}

// 单进程 Studio 按目录排队。实测 SHA 只交给已排队的 complete，init、取消或队列清空即失效。
const uploadLocks = new Map<string, Promise<string | undefined>>();
async function withUploadLock<T>(dir: string, action: (turn: UploadTurn) => Promise<T>): Promise<T> {
  const previous = uploadLocks.get(dir);
  let release!: (digest?: string) => void;
  const next = new Promise<string | undefined>(resolve => { release = resolve; });
  uploadLocks.set(dir, next);
  const turn: UploadTurn = { previousDigest: await previous, verifiedDigest: undefined };
  try {
    return await action(turn);
  } finally {
    if (uploadLocks.get(dir) === next) uploadLocks.delete(dir);
    release(turn.verifiedDigest);
  }
}

function readCompletedUpload(
  db: AgentDatabase, ownerId: string, conversationId: string, commandId: string,
  digest: string | undefined, descriptor?: UploadDescriptor,
): UploadReceipt | undefined {
  // 旧回执的 blobId 同样指向登记时实测的 SHA。取证只读这条命令及其 blob，和当前会话版本无关。
  const row = db.prepare(`SELECT r.receipt_json, b.digest FROM command_receipts r
    LEFT JOIN production_blobs b ON b.id=json_extract(r.receipt_json,'$.attachment.blobId')
      AND b.owner_id=r.owner_id AND b.conversation_id=r.target_id
    WHERE r.owner_id=? AND r.operation='uploadConversationMedia' AND r.target_id=? AND r.command_id=?`)
    .get(ownerId, conversationId, commandId) as { receipt_json: string; digest: string | null } | undefined;
  if (!row) return undefined;
  const receipt = JSON.parse(row.receipt_json) as UploadReceipt;
  const { facts, mimeType } = receipt.attachment;
  if ((descriptor && !sameUpload(descriptor, { ...facts, mimeType })) || (digest !== undefined && row.digest !== digest)) {
    throw new AgentError("IDEMPOTENCY_CONFLICT", "同一上传命令已绑定不同文件。");
  }
  return digest === undefined ? undefined : receipt;
}

// 刷新恢复只按命令和摘要取回执，不比对文件名：跨标签改名后同内容仍可认领，异内容必须 409。
export function readUploadReceipt(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  commandId: string,
  input: unknown,
): UploadReceipt {
  requireActiveConversation(db, ownerId, conversationId);
  if (!validatorFor("Id")(commandId).ok) throw new AgentError("INVALID_INPUT", "上传命令 ID 无效。");
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new AgentError("INVALID_INPUT", "查询参数无效。");
  }
  const { digest } = input as { digest?: unknown };
  if (typeof digest !== "string" || !SHA256_HEX_PATTERN.test(digest)) {
    throw new AgentError("INVALID_INPUT", "文件摘要格式无效。");
  }
  const receipt = readCompletedUpload(db, ownerId, conversationId, commandId, digest);
  if (!receipt) throw new AgentError("NOT_FOUND", "上传结果尚未入库或不存在。");
  return receipt;
}

function sizeLimitForMime(mimeType: UploadMime): number {
  return (mimeType.startsWith("image/") ? 30 : mimeType.startsWith("audio/") ? 100 : 1024) * MiB;
}

function normalizeDeclaredMime(raw: string): string {
  if (raw === "audio/x-wav" || raw === "audio/wave") return "audio/wav";
  if (raw === "audio/x-m4a" || raw === "audio/m4a" || raw === "audio/mp4a-latm") return "audio/mp4";
  return raw;
}

function validateUploadDescriptor(fileName: string, declaredMime: string): UploadMime {
  const mimeType = mimeByExt.get(path.extname(fileName).toLowerCase());
  const declared = normalizeDeclaredMime(declaredMime);
  if (
    !mimeType ||
    (declared !== "" && declared !== "application/octet-stream" && declared !== mimeType) ||
    !fileName ||
    fileName.length > 240 ||
    /[\\/\u0000-\u001f]/u.test(fileName)
  ) {
    throw new AgentError(
      "INVALID_INPUT",
      "请上传单个 JPG、PNG、WebP、MP4、MOV、WebM、MP3、WAV 或 M4A 文件，并保留对应扩展名。",
    );
  }
  return mimeType;
}

function expectedChunkBytes(sizeBytes: number, chunkSize: number, totalChunks: number, chunkIndex: number): number {
  if (chunkIndex === totalChunks - 1) return sizeBytes - chunkIndex * chunkSize;
  return chunkSize;
}

function sessionIdFor(ownerId: string, conversationId: string, commandId: string): string {
  return createHash("sha256").update(JSON.stringify([ownerId, conversationId, commandId])).digest("hex").slice(0, 32);
}

function legacyCommandFor(db: AgentDatabase, ownerId: string, conversationId: string, uploadId: string): string | undefined {
  // 旧客户端只给 uploadId。逐个读取覆盖索引中的短 ID，命中后才加载那一条回执。
  const ids = db.prepare("SELECT command_id FROM command_receipts WHERE owner_id=? AND operation='uploadConversationMedia' AND target_id=?")
    .pluck().iterate(ownerId, conversationId) as Iterable<string>;
  for (const id of ids) {
    if (sessionIdFor(ownerId, conversationId, id) === uploadId) return id;
  }
  return undefined;
}

function sessionDirFor(blobs: ProductionBlobs, uploadId: string): string {
  if (!UPLOAD_SESSION_ID_PATTERN.test(uploadId)) throw new AgentError("NOT_FOUND", "上传会话不存在或已过期。");
  return path.join(blobs.stagingRoot, `chunk-${uploadId}`);
}

async function readUploadMeta(dir: string): Promise<UploadSessionMeta | undefined> {
  try {
    return JSON.parse(await readFile(path.join(dir, "meta.json"), "utf8")) as UploadSessionMeta;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function writeUploadMeta(dir: string, meta: UploadSessionMeta): Promise<void> {
  const temp = path.join(dir, `meta.${newAgentId("t")}.tmp`);
  try {
    await writeFile(temp, JSON.stringify(meta), { flag: "wx", mode: 0o600 });
    await rename(temp, path.join(dir, "meta.json"));
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

async function listValidChunks(dir: string, meta: UploadSessionMeta): Promise<number[]> {
  const entries = await readdir(dir);
  const uploaded: number[] = [];
  for (const name of entries) {
    const match = /^part-(\d+)\.bin$/.exec(name);
    if (!match) continue;
    const index = Number(match[1]);
    if (!Number.isInteger(index) || index < 0 || index >= meta.totalChunks) continue;
    try {
      const info = await stat(path.join(dir, name));
      if (info.isFile() && info.size === expectedChunkBytes(meta.sizeBytes, meta.chunkSize, meta.totalChunks, index)) {
        uploaded.push(index);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  uploaded.sort((a, b) => a - b);
  return uploaded;
}

async function receiveFile(parts: AsyncIterableIterator<Multipart>, file: string, signal: AbortSignal) {
  const fields = new Map<string, string>();
  let media: { fileName: string; mimeType: UploadMime } | undefined;
  for await (const part of parts) {
    if (part.type === "field") {
      if (
        !["commandId", "expectedRevision", "rights"].includes(part.fieldname) ||
        fields.has(part.fieldname) ||
        part.valueTruncated ||
        typeof part.value !== "string"
      )
        throw new AgentError("INVALID_INPUT", "上传字段不完整或重复。");
      fields.set(part.fieldname, part.value);
      continue;
    }
    const fileName = part.filename;
    let mimeType: UploadMime;
    try {
      if (media || part.fieldname !== "file") {
        throw new AgentError(
          "INVALID_INPUT",
          "请上传单个 JPG、PNG、WebP、MP4、MOV、WebM、MP3、WAV 或 M4A 文件，并保留对应扩展名。",
        );
      }
      mimeType = validateUploadDescriptor(fileName, part.mimetype);
    } catch (error) {
      part.file.resume();
      throw error;
    }
    const limit = sizeLimitForMime(mimeType);
    let size = 0;
    const measure = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.length;
        if (size > limit) done();
        else done(null, chunk);
      },
    });
    await pipeline(part.file, measure, createWriteStream(file, { flags: "wx", mode: 0o600 }), { signal });
    if (!size || size > limit || part.file.truncated)
      throw new AgentError("INVALID_INPUT", `文件为空或超过本类型 ${limit / MiB} MiB 上限。`);
    media = { fileName, mimeType };
  }
  if (!media) throw new AgentError("INVALID_INPUT", "请选择要上传的素材文件。");
  const revisionField = fields.get("expectedRevision");
  const form = {
    commandId: fields.get("commandId"),
    expectedRevision: revisionField && /^[1-9]\d*$/.test(revisionField) ? Number(revisionField) : null,
    rights: fields.get("rights"),
    file: media.fileName,
  };
  const verdict = validatorFor("UploadForm")(form);
  if (!verdict.ok) throw new AgentError("INVALID_INPUT", "请确认素材使用权，并携带有效的上传命令和会话版本。");
  return { ...media, form: form as UploadForm };
}

async function inspectUpload(file: string, mime: UploadMime, signal: AbortSignal) {
  try {
    if (mime.startsWith("image/")) {
      const { mimeType, width, height } = await probeImageFile(file, signal);
      return { kind: "image", mimeType, durationMs: null, facts: { width, height } } as const;
    }
    if (mime.startsWith("audio/")) {
      const { mimeType, durationMs, sampleRate, channels } = await probeAudioOutputFile(file, signal);
      return { kind: "audio", mimeType, durationMs, facts: { sampleRate, channels } } as const;
    }
    const video = await probeVideoFile(file, "ffprobe", signal);
    if (video.hdr) throw new InvalidVideoFile("暂不支持 HDR 手机视频。请从相册导出 SDR 版本，避免亮度和色彩失真。");
    await decodeUploadedVideo(file, video.mimeType, signal);
    return { kind: "video", mimeType: video.mimeType, durationMs: video.videoDurationMs, video,
      facts: { width: Math.round(video.displayWidth ?? video.width), height: video.displayHeight ?? video.height, hasAudio: video.hasAudio } } as const;
  } catch (error) {
    if (error instanceof InvalidAudioOutput || error instanceof InvalidVideoFile || error instanceof InvalidImageFile)
      throw new AgentError("INVALID_INPUT", error.message);
    throw error;
  }
}

async function finalizeUploadedMedia(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  clock: AgentClock,
  ownerId: string,
  conversationId: string,
  directory: string,
  file: string,
  fileName: string,
  mimeType: UploadMime,
  form: UploadForm,
  prepared: PreparedFile,
  signal: AbortSignal,
): Promise<UploadReceipt> {
  const key = { ownerId, operation: "uploadConversationMedia", targetId: conversationId, commandId: form.commandId };
  const body = { ...form, mimeType, sizeBytes: prepared.sizeBytes, digest: prepared.digest };
  const prior = checkCommandReceipt<UploadReceipt>(db, key, body);
  if (prior.kind === "replay") return prior.receipt;
  if (requireActiveConversation(db, ownerId, conversationId).revision !== form.expectedRevision)
    throw new AgentError("STALE_REVISION", "会话版本已更新，请重试上传。");
  const detected = await inspectUpload(file, mimeType, signal);
  if (
    detected.mimeType !== mimeType ||
    (detected.durationMs !== null && (detected.durationMs < 1 || detected.durationMs > 86400000))
  ) {
    throw new AgentError("INVALID_INPUT", "素材的实际格式与文件类型不符，或时长超过 24 小时。");
  }
  let preview: PreparedFile | undefined;
  let frame:
    { prepared: Awaited<ReturnType<ProductionBlobs["prepareFile"]>>; width: number; height: number } | undefined;
  if (detected.kind === "video") {
    const proxy = path.join(directory, "preview.mp4");
    if (await createVideoPreview(file, proxy, prepared.sizeBytes, detected.video, signal)) preview = await blobs.prepareFile(proxy);
    const jpeg = path.join(directory, "first.jpg");
    const [bytes] = await extractVideoFrames(file, [0], signal, "reference");
    await writeFile(jpeg, bytes!, { flag: "wx", mode: 0o600 });
    const { width, height } = await probeImageFile(jpeg, signal);
    frame = { prepared: await blobs.prepareFile(jpeg), width, height };
  }
  signal.throwIfAborted();
  return blobs.withRegistration(ownerId, conversationId, (register) => {
    const replay = checkCommandReceipt<UploadReceipt>(db, key, body);
    if (replay.kind === "replay") return replay.receipt;
    const current = requireActiveConversation(db, ownerId, conversationId);
    if (current.revision !== form.expectedRevision)
      throw new AgentError("STALE_REVISION", "会话版本已更新，请重试上传。");
    const now = clock();
    const blob = register(prepared, mimeType, detected.durationMs);
    const id = newAgentId("art");
    const source: MediaProvenance = {
      provider: "user_upload",
      assetId: prepared.digest,
      sourceUrl: `/api/agent/v1/blobs/${blob.id}/content`,
      creatorName: null,
      creatorUrl: null,
      licenseUrl: null,
      licenseName: "上传者声明有权使用",
      acquiredAt: now,
      title: fileName,
    };
    const facts: UploadFacts = { fileName, sizeBytes: prepared.sizeBytes, rights: form.rights, ...detected.facts };
    if (preview) {
      const proxy = register(preview, "video/mp4", detected.durationMs);
      facts.previewBlobId = proxy.id;
      recordBlobSources(db, proxy.id, [source]);
    }
    if (frame) {
      const still = register(frame.prepared, "image/jpeg", null);
      facts.firstFrame = { blobId: still.id, digest: still.digest, width: frame.width, height: frame.height };
      recordBlobSources(db, still.id, [source]);
    }
    const validFacts = validatorFor("UploadFacts")(facts);
    if (!validFacts.ok) throw new AgentError("INVALID_INPUT", "素材的尺寸、采样率或声道数超出可登记范围。");
    const sources = recordBlobSources(db, blob.id, [source]);
    db.prepare(
      `INSERT INTO artifacts(id,conversation_id,owner_id,title,kind,head_revision_id,head_revision_number,created_seq,created_at,updated_at)
      VALUES(?,?,?,?,?,NULL,0,?,?,?)`,
    ).run(
      id,
      conversationId,
      ownerId,
      fileName.slice(0, 120),
      detected.kind,
      nextSeq(db, "artifacts", conversationId),
      now,
      now,
    );
    const revision = insertRevision(
      db,
      now,
      getArtifactRow(db, ownerId, id)!,
      null,
      {
        title: fileName.slice(0, 120),
        kind: detected.kind,
        content: {
          format: "media",
          blobId: blob.id,
          mimeType,
          durationMs: detected.durationMs,
          sources,
          upload: facts,
        },
      },
      null,
      "user_upload",
    );
    nameUntitledConversation(db, ownerId, conversationId, fileName);
    db.prepare("UPDATE conversations SET revision=revision+1,updated_at=? WHERE id=?").run(now, conversationId);
    const conversation = rowToConversation(requireActiveConversation(db, ownerId, conversationId));
    insertEvent(db, now, {
      ownerId,
      conversationId,
      kind: "artifact.delivered",
      entityId: id,
      entityVersion: 1,
      notification: "quiet",
    });
    insertEvent(db, now, {
      ownerId,
      conversationId,
      kind: "conversation.changed",
      entityId: conversationId,
      entityVersion: conversation.revision,
    });
    const receipt: UploadReceipt = {
      conversation,
      attachment: {
        source: { artifactId: id, revisionId: revision.id },
        blobId: blob.id,
        mimeType,
        durationMs: detected.durationMs,
        facts,
      },
    };
    storeCommandReceipt(db, now, key, body, receipt);
    return receipt;
  });
}

export async function uploadConversationMedia(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  clock: AgentClock,
  hub: EventHub,
  ownerId: string,
  conversationId: string,
  parts: AsyncIterableIterator<Multipart>,
  signal: AbortSignal,
): Promise<UploadReceipt> {
  requireActiveConversation(db, ownerId, conversationId);
  const result = await blobs.withStagingDirectory(async (directory) => {
    const file = path.join(directory, "original");
    const { fileName, mimeType, form } = await receiveFile(parts, file, signal);
    const prepared = await blobs.prepareFile(file);
    return finalizeUploadedMedia(db, blobs, clock, ownerId, conversationId, directory, file, fileName, mimeType, form, prepared, signal);
  });
  hub.notifyCommitted(conversationId);
  return result;
}

export async function initUploadSession(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  clock: AgentClock,
  ownerId: string,
  conversationId: string,
  raw: unknown,
): Promise<UploadSessionState> {
  requireActiveConversation(db, ownerId, conversationId);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AgentError("INVALID_INPUT", "分片上传参数无效。");
  }
  const input = raw as Record<string, unknown>;
  const fileName = typeof input.fileName === "string" ? input.fileName : "";
  const declaredMime = typeof input.mimeType === "string" ? input.mimeType : "application/octet-stream";
  const mimeType = validateUploadDescriptor(fileName, declaredMime);
  const sizeBytes = typeof input.sizeBytes === "number" ? input.sizeBytes : Number.NaN;
  const limit = sizeLimitForMime(mimeType);
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0 || sizeBytes > limit) {
    throw new AgentError("INVALID_INPUT", `文件为空或超过本类型 ${limit / MiB} MiB 上限。`);
  }
  const requestedChunk = input.chunkSize === undefined ? CHUNK_DEFAULT_BYTES : input.chunkSize;
  if (
    typeof requestedChunk !== "number" ||
    !Number.isSafeInteger(requestedChunk) ||
    requestedChunk < CHUNK_MIN_BYTES ||
    requestedChunk > CHUNK_MAX_BYTES
  ) {
    throw new AgentError("INVALID_INPUT", "分片大小超出允许范围。");
  }
  const chunkSize = Math.min(requestedChunk, sizeBytes);
  const digest = parseUploadDigest(input.digest);
  const formCandidate = {
    commandId: input.commandId,
    expectedRevision: input.expectedRevision,
    rights: input.rights,
    file: fileName,
  };
  const verdict = validatorFor("UploadForm")(formCandidate);
  if (!verdict.ok) {
    throw new AgentError("INVALID_INPUT", "请确认素材使用权，并携带有效的上传命令和会话版本。");
  }
  const form = formCandidate as UploadForm;
  const uploadId = sessionIdFor(ownerId, conversationId, form.commandId);
  const totalChunks = Math.ceil(sizeBytes / chunkSize);

  const dir = sessionDirFor(blobs, uploadId);
  const descriptor = { fileName, mimeType, sizeBytes, rights: form.rights };
  return withUploadLock(dir, async () => {
    const completedReceipt = readCompletedUpload(db, ownerId, conversationId, form.commandId, digest, descriptor);
    if (completedReceipt) {
      return { uploadId, chunkSize, totalChunks, uploadedChunks: Array.from({ length: totalChunks }, (_, i) => i), completedReceipt };
    }
    const existingResult = await withPublishLock(dir, async () => {
      const current = sessionCoordinators.get(dir);
      if (current?.state === "cancelling") {
        return { kind: "cancelling" as const, drain: [...current.inFlight].map(entry => entry.done) };
      }
      const existing = await readUploadMeta(dir);
      if (!existing) return { kind: "missing" as const };
      if (existing.ownerId !== ownerId || existing.conversationId !== conversationId ||
          existing.commandId !== form.commandId || !sameUpload(existing, descriptor) ||
          (existing.digest !== undefined && digest !== undefined && existing.digest !== digest)) {
        throw new AgentError("IDEMPOTENCY_CONFLICT", "同一上传命令已绑定不同文件。");
      }
      let meta = existing;
      // 旧元数据可绑定一次 SHA，沿用原分片布局与会话代次。旧客户端继续上传时也须满足已绑定的 SHA。
      if (meta.digest === undefined && digest !== undefined) {
        meta = { ...meta, digest };
        await writeUploadMeta(dir, meta);
      }
      await loadActiveCoordinator(dir, ownerId, conversationId);
      return {
        kind: "active" as const,
        state: { uploadId, chunkSize: meta.chunkSize, totalChunks: meta.totalChunks, uploadedChunks: await listValidChunks(dir, meta) },
      };
    });
    if (existingResult.kind === "active") return existingResult.state;
    if (existingResult.kind === "cancelling") {
      if (existingResult.drain.length > 0) await Promise.allSettled(existingResult.drain);
      await withPublishLock(dir, async () => {
        const current = sessionCoordinators.get(dir);
        if (current?.state === "cancelling") {
          current.state = "closed";
          sessionCoordinators.delete(dir);
          await rm(dir, { recursive: true, force: true });
        }
      });
    }

    // 从计数到发布元数据共用根目录的锁，不同命令也只能占用一次最后的名额。
    await withUploadLock(blobs.stagingRoot, async () => {
      await mkdir(blobs.stagingRoot, { recursive: true, mode: 0o700 });
      const chunkDirs = (await readdir(blobs.stagingRoot)).filter(name => name.startsWith("chunk-"));
      if (chunkDirs.length >= MAX_GLOBAL_UPLOAD_SESSIONS) {
        throw new AgentError("TEMPORARILY_UNAVAILABLE", "当前并行上传任务过多，请稍后再试。");
      }
      let conversationCount = 0;
      for (const name of chunkDirs) {
        const meta = await readUploadMeta(path.join(blobs.stagingRoot, name));
        if (meta?.ownerId === ownerId && meta.conversationId === conversationId) conversationCount++;
      }
      if (conversationCount >= MAX_CONVERSATION_UPLOAD_SESSIONS) {
        throw new AgentError("INVALID_INPUT", "当前会话未完成的上传过多，请先取消或完成后再上传。");
      }
      const generation = newAgentId("gen");
      await withPublishLock(dir, async () => {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await writeUploadMeta(dir, {
          ownerId, conversationId, commandId: form.commandId, expectedRevision: form.expectedRevision,
          ...descriptor, chunkSize, totalChunks, ...(digest !== undefined ? { digest } : {}), generation, createdAt: clock(),
        });
        sessionCoordinators.set(dir, {
          dir,
          generation,
          ownerId,
          conversationId,
          state: "active",
          inFlight: new Set(),
          cancelController: new AbortController(),
        });
      });
    });
    return { uploadId, chunkSize, totalChunks, uploadedChunks: [] };
  });
}

export async function uploadSessionChunk(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  ownerId: string,
  conversationId: string,
  uploadId: string,
  rawChunkIndex: string,
  bodyStream: Readable,
  signal: AbortSignal,
): Promise<{ uploadId: string; chunkIndex: number; sizeBytes: number }> {
  requireActiveConversation(db, ownerId, conversationId);
  if (!/^\d+$/.test(rawChunkIndex)) throw new AgentError("INVALID_INPUT", "分片序号无效。");
  const chunkIndex = Number(rawChunkIndex);
  const dir = sessionDirFor(blobs, uploadId);
  signal.throwIfAborted();

  let write!: InFlightChunkWrite;
  let coordinator!: SessionCoordinator;
  let expectedBytes!: number;
  let writeId!: string;

  await withPublishLock(dir, async () => {
    const loaded = await loadActiveCoordinator(dir, ownerId, conversationId);
    if (!loaded) {
      throw new AgentError("NOT_FOUND", "上传会话不存在或已过期。");
    }
    const { coordinator: current, meta } = loaded;
    if (current.state === "cancelling" || current.state === "closed") {
      throw new AgentError("NOT_FOUND", "上传会话已取消或已失效。");
    }
    if (current.state === "draining_for_complete" || current.state === "completing") {
      throw new AgentError("RUN_BUSY", "上传会话正在合并检查，暂不接受新分片。");
    }
    if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= meta.totalChunks) {
      throw new AgentError("INVALID_INPUT", "分片序号超出范围。");
    }
    expectedBytes = expectedChunkBytes(meta.sizeBytes, meta.chunkSize, meta.totalChunks, chunkIndex);
    writeId = newAgentId("t");
    let resolveDone!: () => void;
    const done = new Promise<void>(resolve => { resolveDone = resolve; });
    write = {
      id: writeId,
      chunkIndex,
      generation: current.generation,
      controller: new AbortController(),
      done,
      resolveDone,
    };
    coordinator = current;
    current.inFlight.add(write);
  });

  const tempPart = path.join(dir, `part-${chunkIndex}.${writeId}.tmp`);
  const finalPart = path.join(dir, `part-${chunkIndex}.bin`);
  const combinedSignal = AbortSignal.any([signal, write.controller.signal]);
  let size = 0;
  let overflow = false;
  let published = false;
  const measure = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      if (size > expectedBytes) {
        overflow = true;
        done(new AgentError("INVALID_INPUT", "分片大小超出声明长度。"));
        return;
      }
      done(null, chunk);
    },
  });
  try {
    if (write.controller.signal.aborted) {
      throw new AgentError("NOT_FOUND", "上传会话已取消或已失效。");
    }
    signal.throwIfAborted();
    await pipeline(bodyStream, measure, createWriteStream(tempPart, { flags: "wx", mode: 0o600 }), { signal: combinedSignal });
    if (overflow || size !== expectedBytes) {
      throw new AgentError("INVALID_INPUT", `分片 ${chunkIndex} 长度不匹配（期望 ${expectedBytes} 字节，收到 ${size} 字节）。`);
    }
    // 临时写完成后回到受控区重新校验归属、代次、序号、长度与状态，再原子发布。
    await withPublishLock(dir, async () => {
      if (write.controller.signal.aborted) {
        throw new AgentError("NOT_FOUND", "上传会话已取消或已失效。");
      }
      signal.throwIfAborted();
      const current = sessionCoordinators.get(dir);
      if (
        !current ||
        current !== coordinator ||
        current.generation !== write.generation ||
        (current.state !== "active" && current.state !== "draining_for_complete")
      ) {
        throw new AgentError("NOT_FOUND", "上传会话已取消或已失效。");
      }
      const latestMeta = await readUploadMeta(dir);
      if (
        !latestMeta ||
        latestMeta.ownerId !== ownerId ||
        latestMeta.conversationId !== conversationId ||
        sessionGeneration(latestMeta) !== write.generation ||
        chunkIndex < 0 ||
        chunkIndex >= latestMeta.totalChunks ||
        expectedChunkBytes(latestMeta.sizeBytes, latestMeta.chunkSize, latestMeta.totalChunks, chunkIndex) !== expectedBytes
      ) {
        throw new AgentError("NOT_FOUND", "上传会话已取消或已失效。");
      }
      await rename(tempPart, finalPart);
      published = true;
    });
    return { uploadId, chunkIndex, sizeBytes: size };
  } catch (error) {
    // 仅在确认因会话取消触发中止时返回可识别错误，不吞真实磁盘故障。
    if (write.controller.signal.aborted && !(error instanceof AgentError)) {
      throw new AgentError("NOT_FOUND", "上传会话已取消或已失效。");
    }
    throw error;
  } finally {
    if (!published) {
      await rm(tempPart, { force: true }).catch(() => undefined);
    }
    coordinator.inFlight.delete(write);
    write.resolveDone();
  }
}

async function assembleChunksAndHash(
  chunkDir: string,
  meta: UploadSessionMeta,
  targetFile: string,
  signal: AbortSignal,
): Promise<PreparedFile> {
  const out = await open(targetFile, "wx", 0o600);
  const hash = createHash("sha256");
  const block = Buffer.allocUnsafe(256 * 1024);
  let totalWritten = 0;
  try {
    for (let index = 0; index < meta.totalChunks; index++) {
      signal.throwIfAborted();
      const expected = expectedChunkBytes(meta.sizeBytes, meta.chunkSize, meta.totalChunks, index);
      const partPath = path.join(chunkDir, `part-${index}.bin`);
      let partHandle;
      try {
        partHandle = await open(partPath, "r");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          throw new AgentError("INVALID_INPUT", `缺少第 ${index + 1}/${meta.totalChunks} 个上传分片，请重试上传。`);
        }
        throw error;
      }
      let chunkRead = 0;
      try {
        for (;;) {
          const { bytesRead } = await partHandle.read(block, 0, block.length, null);
          if (bytesRead === 0) break;
          const slice = block.subarray(0, bytesRead);
          await out.writeFile(slice);
          hash.update(slice);
          chunkRead += bytesRead;
          totalWritten += bytesRead;
        }
      } finally {
        await partHandle.close();
      }
      if (chunkRead !== expected) {
        throw new AgentError("INVALID_INPUT", `第 ${index + 1}/${meta.totalChunks} 个上传分片不完整，请重试上传。`);
      }
    }
    if (totalWritten !== meta.sizeBytes) {
      throw new AgentError("INVALID_INPUT", "合并后的文件大小与声明不符，请重试上传。");
    }
    await out.sync();
    return { file: targetFile, digest: hash.digest("hex"), sizeBytes: totalWritten };
  } finally {
    await out.close();
  }
}

export async function completeUploadSession(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  clock: AgentClock,
  hub: EventHub,
  ownerId: string,
  conversationId: string,
  uploadId: string,
  raw: unknown,
  signal: AbortSignal,
): Promise<UploadReceipt> {
  requireActiveConversation(db, ownerId, conversationId);
  const dir = sessionDirFor(blobs, uploadId);
  let commandId: string | undefined;
  let overrideRevision: number | undefined;
  let declaredDigest: string | undefined;
  if (raw !== undefined && raw !== null) {
    if (typeof raw !== "object" || Array.isArray(raw)) {
      throw new AgentError("INVALID_INPUT", "完成上传参数无效。");
    }
    const input = raw as Record<string, unknown>;
    if (input.commandId !== undefined) {
      if (typeof input.commandId !== "string" || !validatorFor("Id")(input.commandId).ok) {
        throw new AgentError("INVALID_INPUT", "上传命令 ID 无效。");
      }
      commandId = input.commandId;
      if (sessionIdFor(ownerId, conversationId, commandId) !== uploadId) {
        throw new AgentError("NOT_FOUND", "上传会话不存在或已过期。");
      }
    }
    if (input.expectedRevision !== undefined) {
      if (
        typeof input.expectedRevision !== "number" ||
        !Number.isSafeInteger(input.expectedRevision) ||
        input.expectedRevision <= 0
      ) {
        throw new AgentError("INVALID_INPUT", "会话版本号无效。");
      }
      overrideRevision = input.expectedRevision;
    }
    declaredDigest = parseUploadDigest(input.digest);
  }

  return withUploadLock(dir, async turn => {
    turn.verifiedDigest = turn.previousDigest;
    signal.throwIfAborted();
    const meta = await readUploadMeta(dir);
    if (meta && (meta.ownerId !== ownerId || meta.conversationId !== conversationId ||
        (commandId !== undefined && commandId !== meta.commandId))) {
      throw new AgentError("NOT_FOUND", "上传会话不存在或已过期。");
    }
    const replayDigest = declaredDigest ?? turn.previousDigest;
    if (replayDigest !== undefined) {
      const id = commandId ?? meta?.commandId ?? legacyCommandFor(db, ownerId, conversationId, uploadId);
      if (id !== undefined) {
        const receipt = readCompletedUpload(db, ownerId, conversationId, id, replayDigest, meta);
        if (receipt) return receipt;
      }
    }
    if (!meta) throw new AgentError("NOT_FOUND", "上传会话不存在或已过期。");
    if (meta.digest !== undefined && declaredDigest !== undefined && declaredDigest !== meta.digest) {
      throw new AgentError("IDEMPOTENCY_CONFLICT", "同一上传命令已绑定不同文件。");
    }
    const expectedRevision = overrideRevision !== undefined ? overrideRevision : meta.expectedRevision;
    const expectedDigest = meta.digest !== undefined ? meta.digest : declaredDigest;
    const form: UploadForm = {
      commandId: meta.commandId,
      expectedRevision,
      rights: meta.rights,
      file: meta.fileName,
    };
    let removeSession = false;
    let coordinator: SessionCoordinator | undefined;
    let pendingWrites: Promise<void>[] = [];
    let sessionSignal = signal;
    await withPublishLock(dir, async () => {
      const loaded = await loadActiveCoordinator(dir, ownerId, conversationId);
      if (!loaded || loaded.coordinator.state === "cancelling" || loaded.coordinator.state === "closed") {
        throw new AgentError("NOT_FOUND", "上传会话已取消或已失效。");
      }
      loaded.coordinator.state = "draining_for_complete";
      coordinator = loaded.coordinator;
      pendingWrites = [...loaded.coordinator.inFlight].map(entry => entry.done);
      sessionSignal = AbortSignal.any([signal, loaded.coordinator.cancelController.signal]);
    });
    try {
      // 在发布短锁之外排空已登记的在途分片，避免与分片原子 rename 死锁，同时不让新分片混入组装。
      if (pendingWrites.length > 0) {
        await waitPendingOrAbort(pendingWrites, sessionSignal);
      }
      await withPublishLock(dir, async () => {
        if (!coordinator || sessionCoordinators.get(dir) !== coordinator || coordinator.state !== "draining_for_complete") {
          throw new AgentError("NOT_FOUND", "上传会话已取消或已失效。");
        }
        coordinator.state = "completing";
      });
      const result = await blobs.withStagingDirectory(async (directory) => {
        const file = path.join(directory, "original");
        const prepared = await assembleChunksAndHash(dir, meta, file, sessionSignal);
        if (expectedDigest !== undefined && prepared.digest !== expectedDigest) {
          removeSession = true;
          throw new AgentError("INVALID_INPUT", "合并后的文件摘要与声明不符，请重新上传。");
        }
        const replay = readCompletedUpload(db, ownerId, conversationId, meta.commandId, prepared.digest, meta);
        const receipt = replay ?? await finalizeUploadedMedia(
          db, blobs, clock, ownerId, conversationId, directory, file, meta.fileName, meta.mimeType, form, prepared, sessionSignal,
        );
        return { digest: prepared.digest, receipt };
      });
      removeSession = true;
      hub.notifyCommitted(conversationId);
      turn.verifiedDigest = result.digest;
      return result.receipt;
    } catch (error) {
      if (coordinator?.cancelController.signal.aborted && !(error instanceof AgentError)) {
        throw new AgentError("NOT_FOUND", "上传会话已取消或已失效。");
      }
      // 非法/损坏文件内容无法通过重试修复，直接清理分片；STALE_REVISION/网络取消则保留分片以支持秒级续传。
      if (error instanceof AgentError && error.code === "INVALID_INPUT" && !error.message.includes("分片")) {
        removeSession = true;
      }
      throw error;
    } finally {
      if (removeSession) {
        await withPublishLock(dir, async () => {
          if (coordinator && sessionCoordinators.get(dir) === coordinator) {
            coordinator.state = "closed";
            sessionCoordinators.delete(dir);
          }
          await rm(dir, { recursive: true, force: true });
        });
      } else if (coordinator) {
        await withPublishLock(dir, () => {
          if (
            coordinator &&
            sessionCoordinators.get(dir) === coordinator &&
            (coordinator.state === "draining_for_complete" || coordinator.state === "completing")
          ) {
            coordinator.state = "active";
          }
        });
      }
    }
  });
}

export async function cancelUploadSession(
  blobs: ProductionBlobs,
  ownerId: string,
  conversationId: string,
  uploadId: string,
): Promise<void> {
  if (!UPLOAD_SESSION_ID_PATTERN.test(uploadId)) return;
  const dir = sessionDirFor(blobs, uploadId);
  let cancelledGeneration: string | undefined;
  let immediateDrain: Promise<void>[] = [];
  // 先在发布短锁内阻止新发布并中止在途分片与组装，不阻塞在可能正排空的控制锁外。
  await withPublishLock(dir, async () => {
    const loaded = await loadActiveCoordinator(dir, ownerId, conversationId);
    if (!loaded) return;
    cancelledGeneration = loaded.coordinator.generation;
    loaded.coordinator.state = "cancelling";
    loaded.coordinator.cancelController.abort();
    for (const entry of loaded.coordinator.inFlight) entry.controller.abort();
    immediateDrain = [...loaded.coordinator.inFlight].map(entry => entry.done);
  });
  if (immediateDrain.length > 0) await Promise.allSettled(immediateDrain);

  await withUploadLock(dir, async () => {
    let remainingDrain: Promise<void>[] = [];
    let shouldRemove = false;
    await withPublishLock(dir, async () => {
      const meta = await readUploadMeta(dir);
      if (!meta || meta.ownerId !== ownerId || meta.conversationId !== conversationId) return;
      const currentGeneration = sessionGeneration(meta);
      if (cancelledGeneration !== undefined && currentGeneration !== cancelledGeneration) return;
      const current = sessionCoordinators.get(dir);
      if (current && current.generation === currentGeneration) {
        current.state = "cancelling";
        current.cancelController.abort();
        for (const entry of current.inFlight) entry.controller.abort();
        remainingDrain = [...current.inFlight].map(entry => entry.done);
      }
      shouldRemove = true;
    });
    if (!shouldRemove) return;
    if (remainingDrain.length > 0) await Promise.allSettled(remainingDrain);
    await withPublishLock(dir, async () => {
      const meta = await readUploadMeta(dir);
      if (!meta || meta.ownerId !== ownerId || meta.conversationId !== conversationId) return;
      const currentGeneration = sessionGeneration(meta);
      if (cancelledGeneration !== undefined && currentGeneration !== cancelledGeneration) return;
      const current = sessionCoordinators.get(dir);
      if (current && current.generation === currentGeneration) {
        current.state = "closed";
        sessionCoordinators.delete(dir);
      }
      await rm(dir, { recursive: true, force: true });
    });
  });
}

export function resolveUploads(
  db: AgentDatabase,
  ownerId: string,
  conversationId: string,
  refs: readonly RevisionRef[],
): UploadAttachment[] {
  const select = db.prepare(`SELECT r.content_json FROM artifact_revisions r JOIN artifacts a ON a.id=r.artifact_id
    WHERE r.id=? AND a.id=? AND a.owner_id=? AND a.conversation_id=? AND r.origin_kind='user_upload'`);
  return refs.map((source) => {
    const row = select.get(source.revisionId, source.artifactId, ownerId, conversationId) as
      { content_json: string } | undefined;
    if (!row) throw new AgentError("NOT_FOUND", "未找到当前会话中的这份上传素材。");
    const content = JSON.parse(row.content_json) as MediaContent;
    if (!content.upload) throw new Error("上传修订缺少探测事实。");
    return {
      source,
      blobId: content.blobId,
      mimeType: content.mimeType,
      durationMs: content.durationMs,
      facts: content.upload,
    };
  });
}

const IMAGE_UPLOAD_PREPARE_CONCURRENCY = 4;

export async function imagesForUploads(
  blobs: ProductionBlobs,
  ownerId: string,
  uploads: readonly UploadAttachment[],
  deps?: {
    readImage?: typeof readModelImage;
    projectImage?: typeof resizeImageForModel;
  },
): Promise<ImageContent[]> {
  // 先逐项完成当前用户归属校验（不跳过授权、不跨用户复用），再按本轮 (digest, mimeType) 去重并有界并发缩放。
  const authorized: Array<{ key: string; file: string; mimeType: string; sizeBytes: number }> = [];
  for (const upload of uploads) {
    if (!upload.mimeType.startsWith("image/")) continue;
    const blob = blobs.get(ownerId, upload.blobId);
    authorized.push({
      key: `${blob.digest}:${upload.mimeType}`,
      file: blobs.filePath(blob.digest),
      mimeType: upload.mimeType,
      sizeBytes: blob.size_bytes,
    });
  }
  if (authorized.length === 0) return [];

  const readImage = deps?.readImage ?? readModelImage;
  const projectImage = deps?.projectImage ?? resizeImageForModel;
  const uniqueTasks: Array<{ key: string; file: string; mimeType: string; sizeBytes: number }> = [];
  const seenKeys = new Set<string>();
  for (const entry of authorized) {
    if (seenKeys.has(entry.key)) continue;
    seenKeys.add(entry.key);
    uniqueTasks.push(entry);
  }

  const projectedByKey = new Map<string, { data: string; mimeType: string }>();
  let cursor = 0;
  const workerCount = Math.min(IMAGE_UPLOAD_PREPARE_CONCURRENCY, uniqueTasks.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (cursor < uniqueTasks.length) {
      const item = uniqueTasks[cursor++]!;
      const { bytes, mimeType } = await readImage(item.file, item.mimeType, item.sizeBytes);
      const resized = await projectImage(bytes, mimeType);
      projectedByKey.set(item.key, { data: resized.data, mimeType: resized.mimeType });
    }
  }));

  return authorized.map(entry => {
    const projected = projectedByKey.get(entry.key)!;
    return { type: "image" as const, data: projected.data, mimeType: projected.mimeType };
  });
}
