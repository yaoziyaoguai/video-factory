import type { UploadAttachment } from "../../shared/agent/generated/contracts.js";

export function agentStorageKey(section: string, id: string, ownerId?: string): string {
  return ownerId === undefined ? "vf:agent-" + section + ":" + id
    : "vf:agent:" + encodeURIComponent(ownerId) + ":" + section + ":" + id;
}

export interface PendingUploadIntent {
  commandId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  rights: "owned_or_licensed";
  createdAt: number;
  digest?: string;
  expectedRevision?: number;
  uploadId?: string;
  /** 区分仍有未传分片（uploading）与已进入完成校验但结果不明（completing）；旧记录缺省按结果不明保守核对。 */
  uploadStage?: "uploading" | "completing";
  confirmedBytes?: number;
  confirmedChunks?: number;
  totalChunks?: number;
  error?: string;
}

export type HashedUploadIntent = PendingUploadIntent & { digest: string };

function isIntent(item: unknown): item is PendingUploadIntent {
  if (!item || typeof item !== "object") return false;
  const intent = item as Partial<PendingUploadIntent>;
  return typeof intent.commandId === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(intent.commandId)
    && typeof intent.fileName === "string" && intent.fileName.length > 0
    && typeof intent.mimeType === "string" && intent.mimeType.length > 0
    && typeof intent.sizeBytes === "number" && Number.isSafeInteger(intent.sizeBytes) && intent.sizeBytes >= 0
    && intent.rights === "owned_or_licensed" && typeof intent.createdAt === "number" && Number.isFinite(intent.createdAt)
    && (intent.digest === undefined ? intent.expectedRevision === undefined && intent.uploadId === undefined
      : typeof intent.digest === "string" && /^[a-f0-9]{64}$/.test(intent.digest))
    && (intent.expectedRevision === undefined || (Number.isSafeInteger(intent.expectedRevision) && intent.expectedRevision >= 0))
    && (intent.uploadId === undefined || (typeof intent.uploadId === "string" && /^[a-f0-9]{32}$/.test(intent.uploadId)))
    && (intent.uploadStage === undefined || intent.uploadStage === "uploading" || intent.uploadStage === "completing")
    && (intent.confirmedBytes === undefined || (Number.isSafeInteger(intent.confirmedBytes) && intent.confirmedBytes >= 0 && intent.confirmedBytes <= intent.sizeBytes))
    && (intent.confirmedChunks === undefined || (Number.isSafeInteger(intent.confirmedChunks) && intent.confirmedChunks >= 0))
    && (intent.totalChunks === undefined || (Number.isSafeInteger(intent.totalChunks) && intent.totalChunks > 0))
    && (intent.error === undefined || typeof intent.error === "string");
}

function isAttachment(item: unknown): item is UploadAttachment {
  if (!item || typeof item !== "object") return false;
  const attachment = item as Partial<UploadAttachment>;
  return typeof attachment.source?.artifactId === "string" && typeof attachment.source.revisionId === "string"
    && typeof attachment.blobId === "string" && typeof attachment.mimeType === "string"
    && typeof attachment.facts?.fileName === "string" && typeof attachment.facts.sizeBytes === "number"
    && attachment.facts.rights === "owned_or_licensed";
}

export function readLegacyAttachments(id: string, ownerId?: string) {
  const raw = localStorage.getItem(agentStorageKey("draft", id, ownerId));
  if (raw === null) return { pendingUploads: [], uploads: [] };
  const { pendingUploads, uploads } = JSON.parse(raw) as { pendingUploads?: unknown; uploads?: unknown };
  const pending: PendingUploadIntent[] = [];
  const seen = new Set<string>();
  if (Array.isArray(pendingUploads)) for (const value of pendingUploads) {
    const intent: unknown = value && typeof value === "object" && value.createdAt === undefined ? { ...value, createdAt: 0 } : value;
    if (!isIntent(intent) || seen.has(intent.commandId)) continue;
    seen.add(intent.commandId);
    pending.push(intent);
  }
  return { pendingUploads: pending, uploads: Array.isArray(uploads) ? uploads.filter(isAttachment) : [] };
}

type Seed = { order: string } & ({ intent: PendingUploadIntent } | { attachment: UploadAttachment });
type Batch = { draftId: string; entries: Seed[] };
type RecordInBatch = {
  key: string;
  batchKey: string;
  batch: Batch;
  seed: Seed;
  legacy: boolean;
  intent?: PendingUploadIntent;
  attachment?: UploadAttachment;
};

const prefixFor = (ownerId?: string) => agentStorageKey("upload-batch", "", ownerId);
const legacyKeyFor = (id: string, ownerId?: string) => `${prefixFor(ownerId)}legacy:${id}`;
const slotOf = (seed: Seed) => "intent" in seed ? seed.intent.commandId : `revision:${seed.attachment.source.revisionId}`;
const orderOf = (intent: PendingUploadIntent, index: number) => `1:${String(intent.createdAt).padStart(16, "0")}:${String(index).padStart(3, "0")}`;

// 批次是唯一能建选择的记录，一次同步写入且不被异步进度改写。撤销、已收回执和进度各自占键，
// 读取时撤销优先，其次是完成；读写之间另一标签即使撤销，迟到写入也不可能恢复该选择。
export function draftUploads(id: string, ownerId?: string): RecordInBatch[] {
  const prefix = prefixFor(ownerId);
  const legacyBatchKey = legacyKeyFor(id, ownerId);
  const batches: Array<[string, Batch, boolean]> = [];
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(prefix) || key.includes("/")) continue;
    const raw = localStorage.getItem(key);
    if (raw === null) continue;
    const batch = JSON.parse(raw) as Batch;
    if (!batch || typeof batch.draftId !== "string" || !Array.isArray(batch.entries)) throw new Error("上传草稿的批次记录无效。");
    if ((localStorage.getItem(`${key}/moved`) ?? batch.draftId) === id) {
      batches.push([key, batch, key.startsWith(`${prefix}legacy:`)]);
    }
  }
  if (localStorage.getItem(legacyBatchKey) === null) {
    const { uploads, pendingUploads } = readLegacyAttachments(id, ownerId);
    const entries: Seed[] = [
      ...uploads.map((attachment, index) => ({ attachment, order: '0:' + String(index).padStart(3, "0") })),
      ...pendingUploads.map((intent, index) => ({ intent, order: orderOf(intent, index) })),
    ];
    if (entries.length) batches.push([legacyBatchKey, { draftId: id, entries }, true]);
  }
  const records = batches.flatMap(([batchKey, batch, legacy]) => batch.entries.flatMap<RecordInBatch>(seed => {
    const key = `${batchKey}/${slotOf(seed)}`;
    if (localStorage.getItem(`${key}/removed`) !== null || (!legacy && localStorage.getItem(batchKey) === null)) return [];
    if ("attachment" in seed) return [{ key, batchKey, batch, seed, legacy, attachment: seed.attachment }];
    const pending = localStorage.getItem(`${key}/intent`);
    const intent: unknown = pending === null ? seed.intent : JSON.parse(pending);
    if (!isIntent(intent)) throw new Error("上传草稿的文件元数据无效。");
    const receipt = localStorage.getItem(`${key}/receipt`);
    if (receipt === null) return [{ key, batchKey, batch, seed, legacy, intent }];
    const attachment: unknown = JSON.parse(receipt);
    if (!isAttachment(attachment)) throw new Error("上传草稿的回执无效。");
    return [{ key, batchKey, batch, seed, legacy, attachment }];
  }));
  return records.sort((left, right) => left.seed.order.localeCompare(right.seed.order));
}

// 旧页会把 pending 命令改写成没有命令标识的 ready 修订。新版保留首次认领的成员关系；
// 以后旧页写回的表示不能新建成员，已认领的 pending 只能用原命令查询服务端回执来推进。
function sealLegacyBatch(key: string, batch: Batch): boolean {
  if (localStorage.getItem(key) !== null) return false;
  localStorage.setItem(key, JSON.stringify(batch));
  return true;
}

export function sealObservedLegacyUploads(records: readonly RecordInBatch[]): boolean {
  const record = records.find(record => record.legacy);
  return record ? sealLegacyBatch(record.batchKey, record.batch) : false;
}

export function hasUnclaimedLegacyUploads(id: string, ownerId?: string): boolean {
  const raw = localStorage.getItem(legacyKeyFor(id, ownerId));
  if (raw === null) return false;
  const { entries } = JSON.parse(raw) as Batch;
  const slots = new Set(entries.map(slotOf));
  const { uploads, pendingUploads } = readLegacyAttachments(id, ownerId);
  return pendingUploads.some(intent => !slots.has(intent.commandId)) || uploads.some(attachment => !slots.has(`revision:${attachment.source.revisionId}`));
}

export function writeUploadBatch(id: string, intents: readonly PendingUploadIntent[], ownerId?: string, replacing?: string): boolean {
  const records = draftUploads(id, ownerId);
  const prior = replacing === undefined ? undefined : records.find(record => record.intent?.commandId === replacing);
  if (replacing !== undefined && (!prior?.intent || prior.intent.digest !== undefined)) return false;
  const used = new Set(records.flatMap(record => "intent" in record.seed ? [record.seed.intent.commandId] : []));
  const added = intents.filter(intent => !used.has(intent.commandId));
  if (added.length) {
    const legacyKey = legacyKeyFor(id, ownerId);
    sealLegacyBatch(legacyKey, records.find(record => record.batchKey === legacyKey)?.batch ?? { draftId: id, entries: [] });
    const entries = added.map((intent, index) => ({ intent, order: prior ? prior.seed.order : orderOf(intent, index) }));
    localStorage.setItem(`${prefixFor(ownerId)}batch:${id}:${added[0]!.commandId}`, JSON.stringify({ draftId: id, entries } satisfies Batch));
  }
  if (prior) retireUploadRecords([prior]);
  return true;
}

export function updateUploadIntent(id: string, intent: PendingUploadIntent, ownerId?: string): boolean {
  const record = draftUploads(id, ownerId).find(record => record.intent?.commandId === intent.commandId);
  if (!record?.intent || (record.intent.digest !== undefined && record.intent.digest !== intent.digest)) return false;
  writeUploadRecord(record, "intent", intent);
  return true;
}

export function storeUploadReceipt(id: string, intent: HashedUploadIntent, attachment: UploadAttachment, ownerId?: string): boolean {
  const record = draftUploads(id, ownerId).find(record => record.intent?.commandId === intent.commandId && record.intent.digest === intent.digest);
  if (!record) return false;
  writeUploadRecord(record, "receipt", attachment);
  return true;
}

function writeUploadRecord(record: RecordInBatch, field: "intent" | "receipt", value: PendingUploadIntent | UploadAttachment) {
  if (record.legacy) sealLegacyBatch(record.batchKey, record.batch);
  const key = `${record.key}/${field}`;
  localStorage.setItem(key, JSON.stringify(value));
  // 最后一项被移除时可退役全批。丢弃已退出集合的写入，避免它成为孤立缓存。
  if ((!record.legacy && localStorage.getItem(record.batchKey) === null) || localStorage.getItem(`${record.key}/removed`) !== null) {
    localStorage.removeItem(key);
  }
}

export function retireUploadRecords(records: readonly RecordInBatch[]): void {
  for (const record of records) {
    if (record.legacy) sealLegacyBatch(record.batchKey, record.batch);
    localStorage.setItem(`${record.key}/removed`, "1");
    localStorage.removeItem(`${record.key}/intent`);
    localStorage.removeItem(`${record.key}/receipt`);
  }
  for (const [batchKey, batch] of new Map(records.filter(record => !record.legacy).map(record => [record.batchKey, record.batch]))) {
    const slots = batch.entries.map(seed => `${batchKey}/${slotOf(seed)}`);
    if (!slots.every(key => localStorage.getItem(`${key}/removed`) !== null)) continue;
    localStorage.removeItem(batchKey);
    localStorage.removeItem(`${batchKey}/moved`);
    for (const key of slots) localStorage.removeItem(`${key}/removed`);
  }
}

export function moveDraftUploads(from: string, to: string, ownerId?: string): void {
  const records = draftUploads(from, ownerId);
  for (const { batchKey, batch, legacy } of new Map(records.map(record => [record.batchKey, record])).values()) {
    if (legacy && localStorage.getItem(batchKey) === null) localStorage.setItem(batchKey, JSON.stringify(batch));
    localStorage.setItem(`${batchKey}/moved`, to);
  }
}

// 提取可向服务端回执或会话接口核实的已摘要上传意图（401 清缓存前抓拍），
// 绝不带回无摘要/无命令标识的不可核实附件，重登后一律走既有回执对账恢复且不重传。
export function readRecoverableUploadIntents(id: string, ownerId?: string): HashedUploadIntent[] {
  const intents: HashedUploadIntent[] = [];
  for (const record of draftUploads(id, ownerId)) {
    if (!("intent" in record.seed)) continue;
    let candidate: PendingUploadIntent | undefined = record.intent;
    if (!candidate) {
      const raw = localStorage.getItem(`${record.key}/intent`);
      const parsed: unknown = raw === null ? record.seed.intent : JSON.parse(raw);
      if (isIntent(parsed)) candidate = parsed;
    }
    if (!candidate || candidate.digest === undefined) continue;
    if (record.attachment) {
      const { error: _error, ...rest } = candidate;
      intents.push({ ...rest, digest: candidate.digest, uploadStage: "completing", confirmedBytes: candidate.sizeBytes });
    } else {
      intents.push({ ...candidate, digest: candidate.digest });
    }
  }
  return intents;
}

export const isDraftUploadStorageEvent = (key: string | null, ownerId?: string) =>
  key === null || key.startsWith(prefixFor(ownerId)) || key.startsWith(agentStorageKey("draft", "", ownerId));
