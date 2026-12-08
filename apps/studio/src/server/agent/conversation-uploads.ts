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
} from "../../shared/agent/generated/contracts.js";
import { getArtifactRow, insertRevision } from "./artifact-store.js";
import {
  checkCommandReceipt,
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
  [".mp3", "audio/mpeg"],
  [".wav", "audio/wav"],
]);
const MiB = 1024 * 1024;
export const CHUNK_MIN_BYTES = 256 * 1024;
export const CHUNK_DEFAULT_BYTES = 4 * MiB;
export const CHUNK_MAX_BYTES = 8 * MiB;
const MAX_CONVERSATION_UPLOAD_SESSIONS = 24;
const MAX_GLOBAL_UPLOAD_SESSIONS = 128;
const UPLOAD_SESSION_ID_PATTERN = /^[a-f0-9]{32}$/;

export const uploadLimits = {
  files: 1,
  fields: 3,
  parts: 5,
  fileSize: 512 * MiB + 1,
  fieldSize: 1024,
  fieldNameSize: 40,
};

export interface UploadSessionState {
  uploadId: string;
  chunkSize: number;
  totalChunks: number;
  uploadedChunks: number[];
}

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
  createdAt: string;
}

function sizeLimitForMime(mimeType: UploadMime): number {
  return (mimeType.startsWith("image/") ? 30 : mimeType.startsWith("audio/") ? 100 : 512) * MiB;
}

function normalizeDeclaredMime(raw: string): string {
  return raw === "audio/x-wav" || raw === "audio/wave" ? "audio/wav" : raw;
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
      "请上传单个 JPG、PNG、WebP、MP4、WebM、MP3 或 WAV 文件，并保留对应扩展名。",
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

function sessionDirFor(blobs: ProductionBlobs, uploadId: string): string {
  if (!UPLOAD_SESSION_ID_PATTERN.test(uploadId)) throw new AgentError("NOT_FOUND", "上传会话不存在或已过期。");
  return path.join(blobs.stagingRoot, `chunk-${uploadId}`);
}

async function readSessionMeta(blobs: ProductionBlobs, ownerId: string, conversationId: string, uploadId: string): Promise<{ dir: string; meta: UploadSessionMeta }> {
  const dir = sessionDirFor(blobs, uploadId);
  let raw: string;
  try {
    raw = await readFile(path.join(dir, "meta.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new AgentError("NOT_FOUND", "上传会话不存在或已过期。");
    throw error;
  }
  const meta = JSON.parse(raw) as UploadSessionMeta;
  if (meta.ownerId !== ownerId || meta.conversationId !== conversationId) {
    throw new AgentError("NOT_FOUND", "上传会话不存在或已过期。");
  }
  return { dir, meta };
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
          "请上传单个 JPG、PNG、WebP、MP4、WebM、MP3 或 WAV 文件，并保留对应扩展名。",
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
    const { mimeType, durationMs, width, height, hasAudio } = await probeVideoFile(file, "ffprobe", signal);
    await decodeUploadedVideo(file, mimeType, signal);
    return { kind: "video", mimeType, durationMs, facts: { width, height, hasAudio } } as const;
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
  let frame:
    { prepared: Awaited<ReturnType<ProductionBlobs["prepareFile"]>>; width: number; height: number } | undefined;
  if (detected.kind === "video") {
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
  await mkdir(blobs.stagingRoot, { recursive: true, mode: 0o700 });
  const dir = sessionDirFor(blobs, uploadId);
  const metaPath = path.join(dir, "meta.json");
  try {
    const existing = JSON.parse(await readFile(metaPath, "utf8")) as UploadSessionMeta;
    if (
      existing.ownerId !== ownerId ||
      existing.conversationId !== conversationId ||
      existing.commandId !== form.commandId ||
      existing.fileName !== fileName ||
      existing.mimeType !== mimeType ||
      existing.sizeBytes !== sizeBytes ||
      existing.rights !== form.rights
    ) {
      throw new AgentError("IDEMPOTENCY_CONFLICT", "同一上传命令已绑定不同文件。");
    }
    const uploadedChunks = await listValidChunks(dir, existing);
    return { uploadId, chunkSize: existing.chunkSize, totalChunks: existing.totalChunks, uploadedChunks };
  } catch (error) {
    if (error instanceof AgentError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  // 限制单会话与全局活跃分片目录数量，避免遗弃上传持续挤占磁盘。
  const entries = await readdir(blobs.stagingRoot);
  const chunkDirs = entries.filter(name => name.startsWith("chunk-"));
  if (chunkDirs.length >= MAX_GLOBAL_UPLOAD_SESSIONS) {
    throw new AgentError("TEMPORARILY_UNAVAILABLE", "当前并行上传任务过多，请稍后再试。");
  }
  let conversationCount = 0;
  for (const name of chunkDirs) {
    try {
      const m = JSON.parse(await readFile(path.join(blobs.stagingRoot, name, "meta.json"), "utf8")) as UploadSessionMeta;
      if (m.ownerId === ownerId && m.conversationId === conversationId) conversationCount += 1;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  if (conversationCount >= MAX_CONVERSATION_UPLOAD_SESSIONS) {
    throw new AgentError("INVALID_INPUT", "当前会话未完成的上传过多，请先取消或完成后再上传。");
  }

  const totalChunks = Math.ceil(sizeBytes / chunkSize);
  const meta: UploadSessionMeta = {
    ownerId,
    conversationId,
    commandId: form.commandId,
    expectedRevision: form.expectedRevision,
    rights: form.rights,
    fileName,
    mimeType,
    sizeBytes,
    chunkSize,
    totalChunks,
    createdAt: clock(),
  };
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tempMeta = path.join(dir, `meta.${newAgentId("t")}.tmp`);
  try {
    await writeFile(tempMeta, JSON.stringify(meta), { flag: "wx", mode: 0o600 });
    await rename(tempMeta, metaPath);
  } catch (error) {
    await rm(tempMeta, { force: true });
    throw error;
  }
  return { uploadId, chunkSize, totalChunks, uploadedChunks: [] };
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
  const { dir, meta } = await readSessionMeta(blobs, ownerId, conversationId, uploadId);
  if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= meta.totalChunks) {
    throw new AgentError("INVALID_INPUT", "分片序号超出范围。");
  }
  const expectedBytes = expectedChunkBytes(meta.sizeBytes, meta.chunkSize, meta.totalChunks, chunkIndex);
  const tempPart = path.join(dir, `part-${chunkIndex}.${newAgentId("t")}.tmp`);
  const finalPart = path.join(dir, `part-${chunkIndex}.bin`);
  let size = 0;
  let overflow = false;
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
    await pipeline(bodyStream, measure, createWriteStream(tempPart, { flags: "wx", mode: 0o600 }), { signal });
    if (overflow || size !== expectedBytes) {
      throw new AgentError("INVALID_INPUT", `分片 ${chunkIndex} 长度不匹配（期望 ${expectedBytes} 字节，收到 ${size} 字节）。`);
    }
    await rename(tempPart, finalPart);
    return { uploadId, chunkIndex, sizeBytes: size };
  } catch (error) {
    await rm(tempPart, { force: true });
    throw error;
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
          hash.update(slice);
          await out.write(slice, 0, bytesRead);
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
  const { dir, meta } = await readSessionMeta(blobs, ownerId, conversationId, uploadId);
  let expectedRevision = meta.expectedRevision;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const override = (raw as Record<string, unknown>).expectedRevision;
    if (override !== undefined) {
      if (typeof override !== "number" || !Number.isSafeInteger(override) || override <= 0) {
        throw new AgentError("INVALID_INPUT", "会话版本号无效。");
      }
      expectedRevision = override;
    }
  }
  const form: UploadForm = {
    commandId: meta.commandId,
    expectedRevision,
    rights: meta.rights,
    file: meta.fileName,
  };
  let removeSession = false;
  try {
    const result = await blobs.withStagingDirectory(async (directory) => {
      const file = path.join(directory, "original");
      const prepared = await assembleChunksAndHash(dir, meta, file, signal);
      return finalizeUploadedMedia(
        db, blobs, clock, ownerId, conversationId, directory, file, meta.fileName, meta.mimeType, form, prepared, signal,
      );
    });
    removeSession = true;
    hub.notifyCommitted(conversationId);
    return result;
  } catch (error) {
    // 非法/损坏文件内容无法通过重试修复，直接清理分片；STALE_REVISION/网络取消则保留分片以支持秒级续传。
    if (error instanceof AgentError && error.code === "INVALID_INPUT" && !error.message.includes("分片")) {
      removeSession = true;
    }
    throw error;
  } finally {
    if (removeSession) await rm(dir, { recursive: true, force: true });
  }
}

export async function cancelUploadSession(
  blobs: ProductionBlobs,
  ownerId: string,
  conversationId: string,
  uploadId: string,
): Promise<void> {
  let dir: string;
  try {
    ({ dir } = await readSessionMeta(blobs, ownerId, conversationId, uploadId));
  } catch (error) {
    if (error instanceof AgentError && error.code === "NOT_FOUND") return;
    throw error;
  }
  await rm(dir, { recursive: true, force: true });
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

export async function imagesForUploads(
  blobs: ProductionBlobs,
  ownerId: string,
  uploads: readonly UploadAttachment[],
): Promise<ImageContent[]> {
  const images: ImageContent[] = [];
  for (const upload of uploads) {
    if (!upload.mimeType.startsWith("image/")) continue;
    const blob = blobs.get(ownerId, upload.blobId);
    const file = blobs.filePath(blob.digest);
    const { bytes, mimeType } = await readModelImage(file, upload.mimeType, blob.size_bytes);
    const resized = await resizeImageForModel(bytes, mimeType);
    images.push({ type: "image", data: resized.data, mimeType: resized.mimeType });
  }
  return images;
}
