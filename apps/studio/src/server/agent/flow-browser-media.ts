import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import type {
  ContentSourceInput,
  ExecutionInput,
  ExecutionObservation,
  ExternalMembershipQuote,
  FlowVideoDownloadOption,
  InputRef,
  MarkdownContent,
  ModelBinding,
  OperationRequest,
  OperationSpec,
  ProviderUsage,
  RecoveryQuery,
  VideoParameters,
} from "../../shared/agent/generated/contracts.js";
import { markdownFullText } from "../../shared/agent/markdown.js";
import type { MediaExecutionPort, SubmitPermit } from "../../shared/agent/ports.js";
import { getRevisionRow, type RenderFileProbe } from "./artifact-store.js";
import { requireConversation } from "./conversation-store.js";
import { resolveContentSource, sameContentSource } from "./creative-work.js";
import type { AgentDatabase } from "./db.js";
import { AgentError } from "./errors.js";
import { FLOW_VIDEO_BASE_URL, flowVideoHdMaxCredits, flowVideoProfile, flowVideoValidator, type FlowMusicProfile, type FlowVideoProfile } from "./media-config.js";
import {
  durationMismatch,
  audioModeMismatch,
  DEFAULT_DOWNLOAD_TIMEOUT_MS,
  DEFAULT_MAX_DOWNLOAD_BYTES,
  NonCompliantOutput,
  PortObservations,
  withAttemptFiles,
  withZeroCostBilling,
} from "./media-port-support.js";
import {
  copySilentVideo,
  InvalidAudioOutput,
  InvalidImageFile,
  InvalidVideoFile,
  probeAudioOutputFile,
  probeImageFile,
  probeVideoFile,
  type VideoFileFacts,
} from "./media-probe.js";
import type { ProductionBlobs } from "./production-blobs.js";
import { attemptOutput, attemptsFor, completedUsage, mergeAttemptUsage, operationsFor, recordAttemptOutput, runRow, specFor } from "./production-store.js";
import { consumeSubmitPermit } from "./submit-permit.js";
import { canonicalJson, digestOf, type AgentClock } from "./util.js";
import {
  FLOW_EDIT_DURATION_TOLERANCE_MS,
  FLOW_EXTEND_MAX_OUTPUT_MS,
  FLOW_MAX_IMAGE_RAW_BYTES,
  FLOW_MAX_SOURCE_VIDEO_MS,
  FLOW_MAX_UDS_BODY_BYTES,
  FLOW_MAX_UDS_METADATA_BYTES,
  flowSourceVideoSeconds,
  hasFlowSourceVideo,
  videoImageSlots,
} from "./video-image-inputs.js";

// Google Flow 云端浏览器 UDS 执行端口：
// - 仅通过本机受限 Unix Domain Socket 与北京隔离浏览器侧车通信（零公网/TCP 端口、零任意 URL/脚本接口）；
// - 准备提案时向真实网页调用 POST /quote 取得实时会员报价（flow_video_credits / flow_music_credits 严格独立）；
// - POST /tasks 已发出后遇断连/超时/5xx 绝不自动重试，转 unknown 后仅通过 GET /tasks/{attemptId} 核对原任务；
// - 成品流经 GET /tasks/{attemptId}/media 下载、校验全量 SHA-256、本地 ffprobe/ffmpeg 实解码后按运行归属入 ProductionBlobs。

export type FlowChannel = "flow_video" | "flow_music";
export type FlowCreditUnit = "flow_video_credits" | "flow_music_credits";
export type FlowSidecarTaskState = "queued" | "submitted" | "succeeded" | "failed" | "cancelled" | "unknown" | "auth_required";

// 与北京侧车共享的固定错误码表：Frame 绝不透传或持久化侧车/网页任意原文字符串，
// 只按固定 code + 阶段/HTTP 状态映射为本地中文说明，防止签名链接、登录参数或页面文本入库。
export const FLOW_CODE_MESSAGES = {
  AUTH_REQUIRED: "Flow 云端浏览器需要核查 Google 账号登录或会员资格",
  QUOTE_UNAVAILABLE: "官方页面当前缺少可核实的整次操作总价（不可用套餐约数折算）",
  PRICE_UNAVAILABLE: "官方页面当前缺少可核实的整次操作总价（不可用套餐约数折算）",
  PRICE_EXCEEDED: "实时网页积分高于已确认上限",
  QUOTE_MISMATCH: "实时网页报价与已确认输入或参数不一致",
  QUOTE_EXPIRED: "实时网页会员报价已过期，请重新核价",
  REGION_UNSUPPORTED: "当前地区或账号不支持该 Flow 渠道",
  CAPABILITY_UNAVAILABLE: "该 Flow 渠道或参数组合当前不可用",
  INSUFFICIENT_CREDITS: "对应渠道的 Flow 会员积分余额不足",
  INVALID_INPUT: "输入参数或参考图不符合官方页面要求",
  RATE_LIMITED: "官方页面触发频率限制或队列受限",
  POLICY_BLOCKED: "官方页面拒绝了本次内容或提示词",
  BROWSER_UNAVAILABLE: "云端浏览器实例尚未就绪或已断开",
  MEDIA_UNAVAILABLE: "任务已完成但成品文件暂不可取回",
  TASK_NOT_FOUND: "侧车账本未查到该任务记录",
  CONFLICT: "同账号任务正在执行或任务号状态冲突",
  CANCEL_UNSAFE: "任务已提交，无法证明安全取消且不承诺退款",
  GENERATION_FAILED: "官方页面生成失败，未产出可交付成品",
  PROVIDER_REJECTED: "官方页面拒绝了本次操作",
  INTERNAL_ERROR: "云端浏览器侧车发生内部异常",
} as const;

export type FlowSidecarCode = keyof typeof FLOW_CODE_MESSAGES;

export interface FlowQuoteRequest {
  channel: FlowChannel;
  modelId: string;
  prompt: string;
  parameters: Record<string, unknown>;
  outputCount: number;
}

export interface FlowQuoteBatchItem extends FlowQuoteRequest {
  itemId: string;
}

export type FlowTaskImageRole = "first_frame" | "last_frame" | "reference";

export interface FlowQuoteImageInput {
  role: FlowTaskImageRole;
  sha256: string;
}

export interface FlowTaskImageInput {
  role: FlowTaskImageRole;
  mimeType: string;
  dataBase64: string;
}

export interface FlowCreateTaskRequest {
  attemptId: string;
  channel: FlowChannel;
  modelId: string;
  prompt: string;
  parameters: Record<string, unknown>;
  outputCount: number;
  quoteId: string;
  maxCredits: number | null;
  unit: FlowCreditUnit;
  images?: FlowTaskImageInput[];
  /** 仅 TS 客户端内部用于流式读取并上传源视频 MP4 原始字节，绝不写入 JSON 元数据。 */
  sourceVideoPath?: string;
}

export type FlowVideoStage = "generating_bound" | "download_pending";

export interface FlowTaskMediaItem {
  /** 同批产出序号（1-based；主输出为 1，同批其余候选从 2 起）。 */
  ordinal: number;
  mediaSha256?: string;
  contentType?: string;
  /** 侧车媒体槽位索引（0-based，默认 ordinal - 1），用于 UDS `GET /tasks/{attemptId}/media?index={mediaIndex}`。 */
  mediaIndex?: number;
}

export interface AttemptAdditionalOutputRecord {
  blobId: string;
  digest: string;
  mimeType: string;
  durationMs: number | null;
  ordinal: number;
}

export interface FlowTaskReply {
  attemptId: string;
  taskId?: string;
  channel: FlowChannel;
  state: FlowSidecarTaskState;
  unit: FlowCreditUnit;
  creditsQuoted?: number;
  observedBalanceBefore?: number;
  downloadBalanceBefore?: number;
  observedBalanceAfter?: number;
  observedBalanceDelta?: number;
  balanceOverlap?: boolean;
  downloadOption?: FlowVideoDownloadOption;
  flowVideoStage?: FlowVideoStage;
  mediaSha256?: string;
  contentType?: string;
  /** 同批多输出（outputCount > 1）时侧车返回的其余候选媒体条目（ordinal >= 2）。 */
  additionalMedia?: FlowTaskMediaItem[];
  code?: FlowSidecarCode;
  notSubmitted?: boolean;
}

export interface FlowDownloadedMedia {
  finalFile: string;
  sha256: string;
  contentType: string;
  sizeBytes: number;
}

export interface FlowBrowserClient {
  quote(req: FlowQuoteRequest, clock?: AgentClock, mode?: "renew"): Promise<ExternalMembershipQuote>;
  quoteBatch?(items: readonly FlowQuoteBatchItem[], clock?: AgentClock): Promise<ReadonlyMap<string, ExternalMembershipQuote>>;
  createTask(req: FlowCreateTaskRequest): Promise<FlowTaskReply>;
  getTask(attemptId: string, channel?: FlowChannel): Promise<FlowTaskReply>;
  cancelTask(attemptId: string): Promise<FlowTaskReply>;
  downloadMedia(attemptId: string, attemptDir: string, expectedSha256?: string | null, mediaIndex?: number): Promise<FlowDownloadedMedia>;
}

const PRE_SUBMIT_GATE_CODES: ReadonlySet<FlowSidecarCode> = new Set([
  "AUTH_REQUIRED",
  "QUOTE_UNAVAILABLE",
  "PRICE_UNAVAILABLE",
  "PRICE_EXCEEDED",
  "QUOTE_MISMATCH",
  "QUOTE_EXPIRED",
  "REGION_UNSUPPORTED",
  "CAPABILITY_UNAVAILABLE",
  "INSUFFICIENT_CREDITS",
  "INVALID_INPUT",
  "POLICY_BLOCKED",
]);

const OPAQUE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ALLOWED_STATES: ReadonlySet<string> = new Set([
  "queued", "submitted", "succeeded", "failed", "cancelled", "unknown", "auth_required",
]);
const ALLOWED_QUOTE_STATES: ReadonlySet<string> = new Set([
  "auth_required", "quote_unavailable",
]);
const ALLOWED_VIDEO_DOWNLOAD_OPTIONS: ReadonlySet<FlowVideoDownloadOption> = new Set([
  "720p_original",
  "1080p_zero_credits",
  "1080p_free",
  "1080p_included",
  "1080p_credits",
]);
export type FlowCapabilityHint = "first_frame_slot_unavailable";
const ALLOWED_CAPABILITY_HINTS: ReadonlySet<FlowCapabilityHint> = new Set([
  "first_frame_slot_unavailable",
]);
const ALLOWED_FLOW_VIDEO_STAGES: ReadonlySet<FlowVideoStage> = new Set([
  "generating_bound",
  "download_pending",
]);
const SHA256_RE = /^[a-f0-9]{64}$/;
const ATTEMPT_ADDITIONAL_OUTPUT_MIMES = new Set([
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "audio/wav",
  "audio/mpeg",
  "image/png",
  "image/jpeg",
  "image/webp",
]);

function normalizeAdditionalOutputRecord(raw: unknown): AttemptAdditionalOutputRecord | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const blobId = typeof record.blobId === "string" ? record.blobId.trim() : "";
  const digest = typeof record.digest === "string" ? record.digest.trim().toLowerCase() : "";
  const mimeType = typeof record.mimeType === "string" ? record.mimeType.split(";", 1)[0]!.trim().toLowerCase() : "";
  const ordinal = typeof record.ordinal === "number" && Number.isInteger(record.ordinal) ? record.ordinal : -1;
  const durationMs = record.durationMs === null || record.durationMs === undefined
    ? null
    : typeof record.durationMs === "number" && Number.isFinite(record.durationMs) && record.durationMs >= 0
      ? Math.round(record.durationMs)
      : Number.NaN;
  if (
    !blobId
    || blobId.length > 128
    || !SHA256_RE.test(digest)
    || !ATTEMPT_ADDITIONAL_OUTPUT_MIMES.has(mimeType)
    || ordinal < 2
    || ordinal > 64
    || (durationMs !== null && !Number.isFinite(durationMs))
  ) {
    return null;
  }
  return { blobId, digest, mimeType, durationMs, ordinal };
}

function dedupeAdditionalOutputs(
  items: readonly AttemptAdditionalOutputRecord[],
): AttemptAdditionalOutputRecord[] {
  const byBlob = new Map<string, AttemptAdditionalOutputRecord>();
  for (const item of items) {
    const normalized = normalizeAdditionalOutputRecord(item);
    if (!normalized) continue;
    const prev = byBlob.get(normalized.blobId);
    if (!prev || normalized.ordinal < prev.ordinal) {
      byBlob.set(normalized.blobId, normalized);
    }
  }
  return [...byBlob.values()].sort((a, b) => a.ordinal - b.ordinal || a.blobId.localeCompare(b.blobId));
}

/** 从 production_attempt_outputs.detail JSON 安全解析同批额外候选输出（兼容旧纯文本或 QC 回执）。 */
export function parseAttemptAdditionalOutputs(detail: string | null | undefined): AttemptAdditionalOutputRecord[] {
  if (!detail || typeof detail !== "string") return [];
  try {
    const parsed = JSON.parse(detail) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
    const list = (parsed as Record<string, unknown>).additionalOutputs;
    if (!Array.isArray(list) || list.length === 0) return [];
    const out: AttemptAdditionalOutputRecord[] = [];
    for (const entry of list) {
      const normalized = normalizeAdditionalOutputRecord(entry);
      if (normalized) out.push(normalized);
    }
    return dedupeAdditionalOutputs(out);
  } catch {
    return [];
  }
}

/** 将同批额外候选合并写入 production_attempt_outputs.detail JSON，保留既有结构化字段且不改表结构。 */
export function mergeAttemptAdditionalOutputsDetail(
  existingDetail: string | null | undefined,
  additionalOutputs: readonly AttemptAdditionalOutputRecord[],
): string | undefined {
  const existingParsed = parseAttemptAdditionalOutputs(existingDetail);
  const merged = dedupeAdditionalOutputs([...existingParsed, ...additionalOutputs]);
  if (merged.length === 0) return existingDetail ?? undefined;
  if (existingDetail && typeof existingDetail === "string") {
    try {
      const parsed = JSON.parse(existingDetail) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return canonicalJson({ ...(parsed as Record<string, unknown>), additionalOutputs: merged });
      }
    } catch { /* 旧纯文本 detail 不阻断新结构化候选记录 */ }
  }
  return canonicalJson({ additionalOutputs: merged });
}

/** 校验清理后替换 detail 中的 additionalOutputs，保留既有其他 JSON 字段。 */
export function replaceAttemptAdditionalOutputsDetail(
  existingDetail: string | null | undefined,
  validOutputs: readonly AttemptAdditionalOutputRecord[],
): string | null {
  const deduped = dedupeAdditionalOutputs(validOutputs);
  if (existingDetail && typeof existingDetail === "string") {
    try {
      const parsed = JSON.parse(existingDetail) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const copy = { ...(parsed as Record<string, unknown>) };
        if (deduped.length > 0) {
          copy.additionalOutputs = deduped;
          return canonicalJson(copy);
        }
        delete copy.additionalOutputs;
        return Object.keys(copy).length > 0 ? canonicalJson(copy) : null;
      }
    } catch { /* ignore */ }
  }
  return deduped.length > 0 ? canonicalJson({ additionalOutputs: deduped }) : (existingDetail ?? null);
}

function parseFlowVideoStage(
  value: unknown,
  channel: FlowChannel,
  state: FlowSidecarTaskState,
  taskId: string | undefined,
  code: FlowSidecarCode | undefined,
): FlowVideoStage | undefined {
  if (
    channel !== "flow_video"
    || state !== "submitted"
    || !taskId
    || code !== undefined
    || typeof value !== "string"
  ) {
    return undefined;
  }
  const trimmed = value.trim() as FlowVideoStage;
  return ALLOWED_FLOW_VIDEO_STAGES.has(trimmed) ? trimmed : undefined;
}

function parseCapabilityHint(value: unknown): FlowCapabilityHint | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim() as FlowCapabilityHint;
  return ALLOWED_CAPABILITY_HINTS.has(trimmed) ? trimmed : undefined;
}

function parseDownloadOption(value: unknown, channel: FlowChannel): FlowVideoDownloadOption | undefined {
  if (channel !== "flow_video" || typeof value !== "string") return undefined;
  const trimmed = value.trim() as FlowVideoDownloadOption;
  return ALLOWED_VIDEO_DOWNLOAD_OPTIONS.has(trimmed) ? trimmed : undefined;
}

function capabilityUnavailableQuoteMessage(
  channel: FlowChannel,
  detail: string,
  capabilityHint?: FlowCapabilityHint,
): string {
  if (channel === "flow_video" && capabilityHint === "first_frame_slot_unavailable") {
    return `Flow 视频侧车当前页面暂未暴露首帧/首尾帧槽位（但参考图入口可用），已保留页面草稿，未创建提案，无任何扣费或提交（${detail}）。请改用 referenceImageSlots 作为参考图传入后重新核价。`;
  }
  if (channel === "flow_music") {
    return `Flow Music 侧车当前页面的创作入口未识别（可能停留在非 Flow Music / Producer 聊天或作曲视图，或存在未清空草稿）；已保留页面草稿，未创建提案，无任何扣费或提交（${detail}）。请在云端浏览器切回空白的 Flow Music Producer 聊天或作曲页后重试，或直接使用现有免费本地程序配乐 / 上传音频文件继续制作。`;
  }
  return `Flow 视频侧车当前页面的创作入口、目标型号或参数组合未识别（可能停留在非项目创作页、智能体面板或存在未清空草稿）；已保留页面草稿，未创建提案，无任何扣费或提交（${detail}）。`;
}

function parseSidecarCode(value: unknown): FlowSidecarCode | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toUpperCase();
  return Object.hasOwn(FLOW_CODE_MESSAGES, normalized) ? normalized as FlowSidecarCode : null;
}

function parseOpaqueId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return OPAQUE_ID_RE.test(trimmed) ? trimmed : undefined;
}

function parseOutputCount(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 8 ? value : null;
}

function describeCodeOrStatus(code: FlowSidecarCode | null, status: number | null): string {
  const parts: string[] = [];
  if (code) parts.push(`${FLOW_CODE_MESSAGES[code]}（${code}）`);
  if (status !== null && status > 0) parts.push(`HTTP ${status}`);
  return parts.join(" · ");
}

export function expectedUnitForChannel(channel: FlowChannel): FlowCreditUnit {
  return channel === "flow_video" ? "flow_video_credits" : "flow_music_credits";
}

export function flowQuoteInputDigest(input: {
  channel: FlowChannel;
  modelId: string;
  prompt: string;
  parameters: Record<string, unknown>;
}): string {
  // outputCount 由官方页面返回并直接冻结在 op.parameters.outputCount 与 externalQuote.outputCount（随 Proposal.digest 绑定），
  // 摘要只绑定用户输入的提示词、渠道、型号与核心生成参数，便于兼容“请求 1 份、页面固定返回多份”的真实总价确认。
  const { outputCount: _ignored, ...coreParameters } = input.parameters;
  return digestOf({
    channel: input.channel,
    modelId: input.modelId,
    prompt: input.prompt,
    parameters: coreParameters,
  });
}

export class FlowSidecarHttpError extends Error {
  constructor(
    readonly stage: "quote" | "submit" | "query" | "cancel" | "media",
    readonly status: number,
    readonly code: FlowSidecarCode | null,
    readonly state: string | null,
    readonly notSubmitted: boolean | undefined,
    readonly capabilityHint?: FlowCapabilityHint,
  ) {
    super(describeCodeOrStatus(code, status) || `HTTP ${status}`);
  }
}

export interface FlowBrowserUdsClientOptions {
  socketPath: string;
  requestTimeoutMs?: number;
  downloadTimeoutMs?: number;
  maxDownloadBytes?: number;
  /** 单行脱敏耗时诊断出口（绝不输出 prompt/原文/凭据）；生产默认 console.info。 */
  diagnosticLog?: (line: string) => void;
}

const FLOW_DEFAULT_REQUEST_TIMEOUT_MS = 95_000;
// 实测单浏览器串行下旧任务查账排队与视频网页核价可达 106–111 秒，单独放宽视频 /quote 等待且显式 requestTimeoutMs 仍优先。
const FLOW_VIDEO_QUOTE_TIMEOUT_MS = 210_000;
const FLOW_VIDEO_QUERY_TIMEOUT_MS = 180_000;
// 真实 Flow 有图提交需逐张经系统文件框上传并挂槽复核（慢时单张上传可达 45 秒），按图数线性增加等待且封顶至 3 张。
const FLOW_VIDEO_CREATE_TIMEOUT_PER_IMAGE_MS = 60_000;
const FLOW_VIDEO_CREATE_MAX_TIMED_IMAGES = 3;
// 与老侧车 64 KiB 未知路由排空上限保持 8 KiB 安全余量，确保老侧车对 /quotes/batch 稳定返回 404 而非 413。
const FLOW_QUOTE_BATCH_MAX_WIRE_BYTES = 56 * 1024;
const FLOW_QUOTE_BATCH_MAX_ITEMS = 64;
const BATCH_SHARE_FORBIDDEN_PARAM_KEYS: ReadonlySet<string> = new Set([
  "imageInputs",
  "videoMode",
  "sourceVideoSha256",
  "hasFirstFrame",
  "hasLastFrame",
  "referenceImageCount",
  "firstFrameSlot",
  "lastFrameSlot",
  "referenceImageSlots",
  "sourceVideoSlot",
]);

function isUnsupportedQuoteBatchError(error: unknown): error is FlowSidecarHttpError {
  return (
    error instanceof FlowSidecarHttpError
    && error.stage === "quote"
    && (error.status === 404 || error.status === 405 || error.status === 501)
    && error.code !== "TASK_NOT_FOUND"
    && error.code !== "MEDIA_UNAVAILABLE"
  );
}

function stripOutputCount(params: Record<string, unknown>): Record<string, unknown> {
  const { outputCount: _ignored, ...rest } = params;
  return rest;
}

function pureTextFlowVideoBatchSpecKey(
  op: Extract<OperationRequest | OperationSpec, { kind: "video" | "music" }>,
  payload: FlowQuoteRequest,
): string | null {
  if (op.kind !== "video" || payload.channel !== "flow_video" || payload.outputCount !== 1) return null;
  if (payload.parameters.outputCount !== 1) return null;
  if (videoImageSlots(op.parameters).length > 0 || hasFlowSourceVideo(op.parameters)) return null;
  for (const key of BATCH_SHARE_FORBIDDEN_PARAM_KEYS) {
    if (key in payload.parameters) return null;
  }
  return canonicalJson({
    channel: payload.channel,
    modelId: payload.modelId,
    outputCount: payload.outputCount,
    parameters: payload.parameters,
  });
}

function chunkQuoteBatchItems<T extends FlowQuoteBatchItem>(items: readonly T[]): T[][] {
  const chunks: T[][] = [];
  let current: T[] = [];
  for (const item of items) {
    const candidate = [...current, item];
    const wireBytes = Buffer.byteLength(JSON.stringify({ items: candidate }), "utf8");
    if (current.length > 0 && (candidate.length > FLOW_QUOTE_BATCH_MAX_ITEMS || wireBytes > FLOW_QUOTE_BATCH_MAX_WIRE_BYTES)) {
      chunks.push(current);
      current = [item];
    } else {
      current = candidate;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** 仅连接本机受限 Unix Domain Socket 的 Flow 侧车 HTTP/JSON 客户端，零 TCP/公网回退。 */
export class FlowBrowserUdsClient implements FlowBrowserClient {
  private readonly socketPath: string;
  private readonly explicitRequestTimeout: boolean;
  private readonly requestTimeoutMs: number;
  private readonly videoQuoteTimeoutMs: number;
  private readonly videoQueryTimeoutMs: number;
  private readonly downloadTimeoutMs: number;
  private readonly maxDownloadBytes: number;
  readonly diagnosticLog: (line: string) => void;

  constructor(options: FlowBrowserUdsClientOptions) {
    if (!options.socketPath || !options.socketPath.startsWith("/") || options.socketPath.includes("\0")) {
      throw new Error("Flow 侧车 socketPath 必须是合法的绝对路径。");
    }
    this.socketPath = options.socketPath;
    this.explicitRequestTimeout = options.requestTimeoutMs !== undefined;
    this.requestTimeoutMs = options.requestTimeoutMs ?? FLOW_DEFAULT_REQUEST_TIMEOUT_MS;
    this.videoQuoteTimeoutMs = options.requestTimeoutMs ?? FLOW_VIDEO_QUOTE_TIMEOUT_MS;
    // 视频 GET 会同步核对编辑页、等待官方下载并校验媒体，先于单独的 /media 拉流。
    this.videoQueryTimeoutMs = options.requestTimeoutMs ?? FLOW_VIDEO_QUERY_TIMEOUT_MS;
    this.downloadTimeoutMs = options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
    this.maxDownloadBytes = options.maxDownloadBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
    this.diagnosticLog = options.diagnosticLog ?? (line => console.info(line));
  }

  private createTaskTimeoutMs(channel: FlowChannel, images: readonly FlowTaskImageInput[] | undefined): number {
    if (this.explicitRequestTimeout || channel !== "flow_video" || !images || images.length === 0) {
      return this.requestTimeoutMs;
    }
    const imageCount = Math.min(images.length, FLOW_VIDEO_CREATE_MAX_TIMED_IMAGES);
    return this.requestTimeoutMs + imageCount * FLOW_VIDEO_CREATE_TIMEOUT_PER_IMAGE_MS;
  }

  private attachJsonResponse(
    req: http.ClientRequest,
    stage: "quote" | "submit" | "query" | "cancel",
    res: http.IncomingMessage,
    resolve: (value: Record<string, unknown>) => void,
    reject: (reason?: unknown) => void,
  ): void {
    const chunks: Buffer[] = [];
    let total = 0;
    const MAX_JSON_BYTES = 1024 * 1024;
    res.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > MAX_JSON_BYTES) {
        req.destroy(new Error("Flow 侧车 JSON 响应超出上限。"));
        return;
      }
      chunks.push(chunk);
    });
    res.on("error", reject);
    res.on("end", () => {
      const status = res.statusCode ?? 0;
      const text = Buffer.concat(chunks).toString("utf8");
      let parsed: unknown = {};
      if (text.trim()) {
        try { parsed = JSON.parse(text); }
        catch {
          if (status < 200 || status >= 300) {
            reject(new FlowSidecarHttpError(stage, status, null, null, undefined));
            return;
          }
          reject(new Error("Flow 侧车返回了无法解析的 JSON。"));
          return;
        }
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        reject(new Error("Flow 侧车响应格式无效。"));
        return;
      }
      const record = parsed as Record<string, unknown>;
      if (status < 200 || status >= 300) {
        const code = parseSidecarCode(record.code);
        const rawState = typeof record.state === "string" ? record.state.trim() : "";
        // 有任务标识或无法识别的状态时，不能把提交错误当成建账前的无状态拒绝。
        const hasTaskContext = stage === "submit" && ("state" in record || "attemptId" in record || "taskId" in record);
        const state = ALLOWED_STATES.has(rawState) || ALLOWED_QUOTE_STATES.has(rawState) ? rawState
          : hasTaskContext ? "unknown" : null;
        const notSubmitted = typeof record.notSubmitted === "boolean" ? record.notSubmitted : undefined;
        const capabilityHint = code === "CAPABILITY_UNAVAILABLE" ? parseCapabilityHint(record.capabilityHint) : undefined;
        reject(new FlowSidecarHttpError(stage, status, code, state, notSubmitted, capabilityHint));
        return;
      }
      resolve(record);
    });
  }

  private requestJson(
    stage: "quote" | "submit" | "query" | "cancel",
    method: "GET" | "POST",
    routePath: string,
    body?: unknown,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<Record<string, unknown>> {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8");
    if (stage === "submit" && payload && payload.byteLength > FLOW_MAX_UDS_BODY_BYTES) {
      return Promise.reject(new AgentError("CAPABILITY_UNAVAILABLE", "Flow 任务请求封包超过 64 MiB 上限，请缩小参考图。"));
    }
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath: this.socketPath,
          agent: false,
          path: routePath,
          method,
          headers: {
            accept: "application/json",
            ...(payload ? { "content-type": "application/json", "content-length": String(payload.byteLength) } : {}),
          },
        },
        res => this.attachJsonResponse(req, stage, res, resolve, reject),
      );
      req.setTimeout(timeoutMs, () => {
        req.destroy(Object.assign(new Error("Flow 侧车 UDS 请求超时。"), { code: "ETIMEDOUT" }));
      });
      req.on("error", reject);
      if (payload) req.end(payload);
      else req.end();
    });
  }

  private async measureSourceVideoFile(filePath: string): Promise<{ sizeBytes: number; sha256: string }> {
    let handle;
    try {
      handle = await open(filePath, "r");
    } catch {
      throw new AgentError("INVALID_INPUT", "源视频文件缺失或不可读，未发起 Flow 任务。");
    }
    const hash = createHash("sha256");
    const block = Buffer.allocUnsafe(256 * 1024);
    let sizeBytes = 0;
    try {
      for (;;) {
        const { bytesRead } = await handle.read(block, 0, block.length, null);
        if (bytesRead === 0) break;
        sizeBytes += bytesRead;
        if (sizeBytes > FLOW_MAX_UDS_BODY_BYTES) {
          throw new AgentError("CAPABILITY_UNAVAILABLE", "源视频文件超过 64 MiB 传输上限，未发起 Flow 任务。");
        }
        hash.update(block.subarray(0, bytesRead));
      }
    } finally {
      await handle.close();
    }
    if (sizeBytes === 0) {
      throw new AgentError("INVALID_INPUT", "源视频文件为空（0 字节），未发起 Flow 任务。");
    }
    return { sizeBytes, sha256: hash.digest("hex") };
  }

  private async requestBinaryTask(
    metadata: Omit<FlowCreateTaskRequest, "sourceVideoPath" | "images">,
    sourceVideoPath: string,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<Record<string, unknown>> {
    const expectedSha = typeof metadata.parameters.sourceVideoSha256 === "string"
      ? metadata.parameters.sourceVideoSha256.trim().toLowerCase()
      : "";
    if (!SHA256_RE.test(expectedSha)) {
      throw new AgentError("INVALID_INPUT", "源视频提交缺少有效的 sourceVideoSha256 摘要，未发起 Flow 任务。");
    }
    if (metadata.parameters.videoMode !== "edit" && metadata.parameters.videoMode !== "extend") {
      throw new AgentError("INVALID_INPUT", "源视频提交缺少有效的 videoMode（edit/extend），未发起 Flow 任务。");
    }
    const metaBuf = Buffer.from(JSON.stringify(metadata), "utf8");
    if (metaBuf.byteLength > FLOW_MAX_UDS_METADATA_BYTES) {
      throw new AgentError("INVALID_INPUT", "Flow 源视频提交元数据超过 256 KiB 上限，未发起任务。");
    }
    const { sizeBytes, sha256 } = await this.measureSourceVideoFile(sourceVideoPath);
    if (sha256 !== expectedSha) {
      throw new AgentError("INVALID_INPUT", "源视频文件 SHA-256 与冻结报价摘要不一致，未发起 Flow 任务。");
    }
    if (metaBuf.byteLength + sizeBytes > FLOW_MAX_UDS_BODY_BYTES) {
      throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 源视频提交总大小超过 64 MiB 上限，未发起任务。");
    }
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath: this.socketPath,
          agent: false,
          path: "/tasks",
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/octet-stream",
            "content-length": String(metaBuf.byteLength + sizeBytes),
            "x-frame-metadata-length": String(metaBuf.byteLength),
          },
        },
        res => this.attachJsonResponse(req, "submit", res, resolve, reject),
      );
      req.setTimeout(timeoutMs, () => {
        req.destroy(Object.assign(new Error("Flow 侧车 UDS 源视频上传超时。"), { code: "ETIMEDOUT" }));
      });
      const fileStream = createReadStream(sourceVideoPath, { highWaterMark: 256 * 1024 });
      const streamHash = createHash("sha256");
      let streamedBytes = 0;
      const cleanupStream = () => {
        if (!fileStream.destroyed) fileStream.destroy();
      };
      req.on("error", err => {
        cleanupStream();
        reject(err);
      });
      req.on("close", cleanupStream);
      fileStream.on("error", err => {
        req.destroy(err);
      });
      fileStream.on("data", (chunk: string | Buffer) => {
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        streamedBytes += buf.byteLength;
        if (streamedBytes > sizeBytes) {
          fileStream.destroy();
          req.destroy(new Error("源视频在流式上传期间大小发生变化。"));
          return;
        }
        streamHash.update(buf);
        if (!req.write(buf)) {
          fileStream.pause();
        }
      });
      req.on("drain", () => {
        if (!fileStream.destroyed) fileStream.resume();
      });
      fileStream.on("end", () => {
        if (streamedBytes !== sizeBytes || streamHash.digest("hex") !== expectedSha) {
          req.destroy(new Error("源视频在流式上传期间 SHA-256 校验不一致。"));
          return;
        }
        req.end();
      });
      if (!req.write(metaBuf)) {
        fileStream.pause();
      }
    });
  }

  private mapQuoteRequestError(error: unknown, channel: FlowChannel): never {
    if (error instanceof FlowSidecarHttpError) {
      if (error.state === "auth_required" || error.code === "AUTH_REQUIRED" || error.status === 401 || error.status === 403) {
        throw new AgentError(
          "CAPABILITY_UNAVAILABLE",
          `Flow 云端浏览器需要核查 Google 账号登录或会员权益后才能核价与生成（${error.message}）；未创建提案，也未回退公开计费 API。`,
        );
      }
      if (error.state === "quote_unavailable" || error.code === "QUOTE_UNAVAILABLE" || error.code === "PRICE_UNAVAILABLE") {
        if (channel === "flow_music") {
          throw new AgentError(
            "CAPABILITY_UNAVAILABLE",
            `Flow Music 缺少可核实的整次操作总价，也未能核实单份会员生成条件（${error.message}）。请检查会员状态、余额和产出数量。`,
          );
        }
        throw new AgentError(
          "CAPABILITY_UNAVAILABLE",
          `Flow 官方页面当前缺少可核实的整次操作总价（${error.message}）；不以套餐约数折算，未创建提案。`,
        );
      }
      if (error.code === "INVALID_INPUT") {
        throw new AgentError(
          "INVALID_INPUT",
          `Flow 核价拒绝了本次输入参数（${error.message}）；未创建提案。`,
        );
      }
      if (error.code === "CAPABILITY_UNAVAILABLE") {
        throw new AgentError(
          "CAPABILITY_UNAVAILABLE",
          capabilityUnavailableQuoteMessage(channel, error.message, error.capabilityHint),
        );
      }
      if (error.code === "RATE_LIMITED" || error.code === "BROWSER_UNAVAILABLE") {
        throw new AgentError(
          "TEMPORARILY_UNAVAILABLE",
          `Flow 云端浏览器暂时不可用（${error.message}）；未创建提案，请稍后重试。`,
        );
      }
      throw new AgentError(
        "CAPABILITY_UNAVAILABLE",
        `Flow 网页未给出有效实时报价（${error.message}）；按规则无明确网页报价时不能生成，未创建提案。`,
      );
    }
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ECONNREFUSED" || code === "EACCES") {
      throw new AgentError("TEMPORARILY_UNAVAILABLE", "北京云端 Flow 浏览器侧车未就绪或 Unix Socket 不可连；无法获取真实网页报价，未回退公开计费 API。");
    }
    throw new AgentError("TEMPORARILY_UNAVAILABLE", "向 Flow 云端浏览器核价超时或连接中断；未创建提案，请稍后重试。");
  }

  private assertNoQuoteBodyError(raw: Record<string, unknown>, channel: FlowChannel): void {
    const bodyCode = parseSidecarCode(raw.code);
    if (raw.state === "auth_required" || bodyCode === "AUTH_REQUIRED") {
      throw new AgentError(
        "CAPABILITY_UNAVAILABLE",
        `${FLOW_CODE_MESSAGES.AUTH_REQUIRED}（AUTH_REQUIRED）；未创建提案，也未回退公开计费 API。`,
      );
    }
    if (raw.state === "quote_unavailable" || bodyCode === "QUOTE_UNAVAILABLE" || bodyCode === "PRICE_UNAVAILABLE") {
      if (channel === "flow_music") {
        throw new AgentError(
          "CAPABILITY_UNAVAILABLE",
          `Flow Music 无法核实单次报价或会员余额（${bodyCode ?? "QUOTE_UNAVAILABLE"}）。请检查会员登录状态后再试。`,
        );
      }
      throw new AgentError(
        "CAPABILITY_UNAVAILABLE",
        `${FLOW_CODE_MESSAGES.QUOTE_UNAVAILABLE}（${bodyCode ?? "QUOTE_UNAVAILABLE"}）；未创建提案，也未回退公开计费 API。`,
      );
    }
    if (bodyCode === "INVALID_INPUT") {
      throw new AgentError(
        "INVALID_INPUT",
        `${FLOW_CODE_MESSAGES.INVALID_INPUT}（INVALID_INPUT）；未创建提案。`,
      );
    }
    if (bodyCode === "CAPABILITY_UNAVAILABLE") {
      throw new AgentError(
        "CAPABILITY_UNAVAILABLE",
        capabilityUnavailableQuoteMessage(
          channel,
          `${FLOW_CODE_MESSAGES.CAPABILITY_UNAVAILABLE}（CAPABILITY_UNAVAILABLE）`,
          parseCapabilityHint(raw.capabilityHint),
        ),
      );
    }
    if (bodyCode === "RATE_LIMITED" || bodyCode === "BROWSER_UNAVAILABLE") {
      throw new AgentError(
        "TEMPORARILY_UNAVAILABLE",
        `${FLOW_CODE_MESSAGES[bodyCode]}（${bodyCode}）；未创建提案，请稍后重试。`,
      );
    }
  }

  private parseQuoteReply(
    raw: Record<string, unknown>,
    req: FlowQuoteRequest,
    clock?: AgentClock,
    mode?: "renew" | "batch",
  ): ExternalMembershipQuote {
    this.assertNoQuoteBodyError(raw, req.channel);
    const expectedUnit = expectedUnitForChannel(req.channel);
    const expectedDigest = flowQuoteInputDigest(req);
    const quoteId = parseOpaqueId(raw.quoteId);
    const credits = raw.credits;
    const unit = raw.unit;
    const rawParams = typeof raw.parameters === "object" && raw.parameters !== null && !Array.isArray(raw.parameters)
      ? raw.parameters as Record<string, unknown>
      : null;
    // 重核与批量核价不能用请求值补齐缺失回显，必须严格核对参数、摘要和无错误字段。
    if (mode === "renew" && (
      !rawParams || canonicalJson(rawParams) !== canonicalJson(req.parameters) || raw.outputCount !== req.outputCount
      || (raw.modelId !== undefined && raw.modelId !== req.modelId)
      || (raw.prompt !== undefined && raw.prompt !== req.prompt)
      || (raw.inputDigest !== undefined && raw.inputDigest !== expectedDigest)
      || raw.code !== undefined || raw.state !== undefined
    )) {
      throw new AgentError("CAPABILITY_UNAVAILABLE", FLOW_CODE_MESSAGES.QUOTE_MISMATCH);
    }
    const outputCount = mode === "batch"
      ? parseOutputCount(raw.outputCount)
      : raw.outputCount !== undefined
        ? parseOutputCount(raw.outputCount)
        : rawParams?.outputCount !== undefined
          ? parseOutputCount(rawParams.outputCount)
          : parseOutputCount(req.outputCount);
    if (mode === "batch") {
      if (
        !rawParams
        || outputCount === null
        || rawParams.outputCount !== outputCount
        || canonicalJson(stripOutputCount(rawParams)) !== canonicalJson(stripOutputCount(req.parameters))
        || (raw.modelId !== undefined && raw.modelId !== req.modelId)
        || (raw.prompt !== undefined && raw.prompt !== req.prompt)
        || typeof raw.inputDigest !== "string"
        || raw.inputDigest !== expectedDigest
        || raw.code !== undefined
        || raw.state !== undefined
      ) {
        throw new AgentError("CAPABILITY_UNAVAILABLE", FLOW_CODE_MESSAGES.QUOTE_MISMATCH);
      }
      if (
        raw.observedBalance !== undefined
        && (typeof raw.observedBalance !== "number" || !Number.isFinite(raw.observedBalance) || raw.observedBalance < 0)
      ) {
        throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 批量核价返回的余额字段无效；按规则不能生成，未创建提案。");
      }
      if (typeof raw.expiresAt !== "string" || !Number.isFinite(Date.parse(raw.expiresAt))) {
        throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 批量核价缺少有效报价有效期；按规则不能生成，未创建提案。");
      }
    }
    const unpricedMusic = credits === null && req.channel === "flow_music"
      && req.outputCount === 1 && raw.outputCount === 1
      && typeof raw.observedBalance === "number" && Number.isFinite(raw.observedBalance) && raw.observedBalance > 0
      && typeof raw.expiresAt === "string" && Number.isFinite(Date.parse(raw.expiresAt));
    if (
      raw.channel !== req.channel
      || !quoteId
      || (!unpricedMusic && (typeof credits !== "number" || !Number.isFinite(credits) || credits < 0))
      || unit !== expectedUnit
      || outputCount === null
    ) {
      throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 网页返回的实时报价缺少有效总积分、产出数量、单位或编号；按规则不能生成，未创建提案。");
    }
    const observedBalance = typeof raw.observedBalance === "number" && Number.isFinite(raw.observedBalance) && raw.observedBalance >= 0
      ? raw.observedBalance
      : undefined;
    const expiresAt = typeof raw.expiresAt === "string" && Number.isFinite(Date.parse(raw.expiresAt))
      ? raw.expiresAt
      : undefined;
    return {
      channel: req.channel,
      quoteId,
      credits,
      maxCredits: credits,
      unit: expectedUnit,
      outputCount,
      ...(observedBalance !== undefined ? { observedBalance } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      quotedAt: clock ? clock() : new Date().toISOString(),
      inputDigest: expectedDigest,
    };
  }

  async quote(req: FlowQuoteRequest, clock?: AgentClock, mode?: "renew"): Promise<ExternalMembershipQuote> {
    let raw: Record<string, unknown>;
    try {
      raw = await this.requestJson(
        "quote",
        "POST",
        "/quote",
        req,
        req.channel === "flow_video" ? this.videoQuoteTimeoutMs : this.requestTimeoutMs,
      );
    } catch (error) {
      this.mapQuoteRequestError(error, req.channel);
    }
    return this.parseQuoteReply(raw, req, clock, mode);
  }

  async quoteBatch(
    items: readonly FlowQuoteBatchItem[],
    clock?: AgentClock,
  ): Promise<ReadonlyMap<string, ExternalMembershipQuote>> {
    const quotes = new Map<string, ExternalMembershipQuote>();
    if (items.length === 0) return quotes;
    const seenItemIds = new Set<string>();
    for (const item of items) {
      const validId = parseOpaqueId(item.itemId);
      if (!validId || validId !== item.itemId || seenItemIds.has(validId)) {
        throw new AgentError("INVALID_INPUT", "Flow 批量核价请求缺少唯一且合法的项目标识；未创建提案。");
      }
      seenItemIds.add(validId);
    }
    const primaryChannel: FlowChannel = items.some(item => item.channel === "flow_video") ? "flow_video" : "flow_music";
    const timeoutMs = primaryChannel === "flow_video" ? this.videoQuoteTimeoutMs : this.requestTimeoutMs;
    const started = performance.now();
    let raw: Record<string, unknown>;
    try {
      raw = await this.requestJson("quote", "POST", "/quotes/batch", { items }, timeoutMs);
    } catch (error) {
      if (isUnsupportedQuoteBatchError(error)) {
        // 仅当老侧车明确不支持 batch 路由（404/405/501）时回退逐个 /quote；其余错误绝不吞错。
        const fallbackStarted = performance.now();
        const fallbackQuoteIds = new Set<string>();
        for (const item of items) {
          const { itemId: _ignoredItemId, ...singleReq } = item;
          const singleQuote = await this.quote(singleReq, clock);
          if (fallbackQuoteIds.has(singleQuote.quoteId)) {
            throw new AgentError("CAPABILITY_UNAVAILABLE", FLOW_CODE_MESSAGES.QUOTE_MISMATCH);
          }
          fallbackQuoteIds.add(singleQuote.quoteId);
          quotes.set(item.itemId, singleQuote);
        }
        const totalMs = Math.round(performance.now() - started);
        const fallbackMs = Math.round(performance.now() - fallbackStarted);
        this.diagnosticLog(
          `[flow-browser-quote] stage=quote_batch status=fallback reason=unsupported_status http_status=${error.status} items=${items.length} fallback_ms=${fallbackMs} duration_ms=${totalMs}`,
        );
        return quotes;
      }
      const durationMs = Math.round(performance.now() - started);
      const errCode = error instanceof FlowSidecarHttpError ? (error.code ?? `HTTP_${error.status}`) : ((error as NodeJS.ErrnoException).code ?? "TRANSPORT_ERROR");
      this.diagnosticLog(
        `[flow-browser-quote] stage=quote_batch status=error code=${errCode} items=${items.length} duration_ms=${durationMs}`,
      );
      this.mapQuoteRequestError(error, primaryChannel);
    }

    this.assertNoQuoteBodyError(raw, primaryChannel);
    if (raw.code !== undefined || raw.state !== undefined) {
      throw new AgentError("CAPABILITY_UNAVAILABLE", FLOW_CODE_MESSAGES.QUOTE_MISMATCH);
    }
    if (!Array.isArray(raw.quotes) || raw.quotes.length !== items.length) {
      throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 批量核价返回条目数量与请求不一致；按规则不能生成，未创建提案。");
    }

    const seenQuoteIds = new Set<string>();
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const entry = raw.quotes[i];
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 批量核价返回项格式无效；按规则不能生成，未创建提案。");
      }
      const record = entry as Record<string, unknown>;
      if (record.itemId !== item.itemId) {
        throw new AgentError("CAPABILITY_UNAVAILABLE", FLOW_CODE_MESSAGES.QUOTE_MISMATCH);
      }
      const { itemId: _ignoredItemId, ...singleReq } = item;
      const parsed = this.parseQuoteReply(record, singleReq, clock, "batch");
      if (seenQuoteIds.has(parsed.quoteId)) {
        throw new AgentError("CAPABILITY_UNAVAILABLE", FLOW_CODE_MESSAGES.QUOTE_MISMATCH);
      }
      seenQuoteIds.add(parsed.quoteId);
      quotes.set(item.itemId, parsed);
    }

    const diag = typeof raw.diagnostics === "object" && raw.diagnostics !== null && !Array.isArray(raw.diagnostics)
      ? raw.diagnostics as Record<string, unknown>
      : null;
    const driverCalls = typeof diag?.driverCalls === "number" && Number.isInteger(diag.driverCalls) ? diag.driverCalls : -1;
    const sharedHits = typeof diag?.sharedHits === "number" && Number.isInteger(diag.sharedHits) ? diag.sharedHits : -1;
    const durationMs = Math.round(performance.now() - started);
    this.diagnosticLog(
      `[flow-browser-quote] stage=quote_batch status=ok items=${items.length} driver_calls=${driverCalls} shared=${sharedHits} duration_ms=${durationMs}`,
    );
    return quotes;
  }

  private parseTaskReply(
    raw: Record<string, unknown>,
    fallbackAttemptId: string,
    allowVideoStage = true,
  ): FlowTaskReply {
    const attemptId = parseOpaqueId(raw.attemptId) ?? fallbackAttemptId;
    const channel = raw.channel === "flow_video" || raw.channel === "flow_music" ? raw.channel : null;
    const state = typeof raw.state === "string" && ALLOWED_STATES.has(raw.state) ? raw.state as FlowSidecarTaskState : null;
    const unit = raw.unit === "flow_video_credits" || raw.unit === "flow_music_credits" ? raw.unit : null;
    if (!channel || !state || !unit || unit !== expectedUnitForChannel(channel)) {
      throw new Error("Flow 侧车返回的任务状态或积分单位无效。");
    }
    const num = (v: unknown): number | undefined => typeof v === "number" && Number.isFinite(v) ? v : undefined;
    const nonNeg = (v: unknown): number | undefined => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
    const balanceOverlap = raw.balanceOverlap === true;
    // 旧侧车可能用报价或余额差填充 creditsSpent，任务回执没有逐单扣费来源。
    // 同积分池交叠（balanceOverlap=true）保留真实原始余额观测，但严禁透传或推导单笔 observedBalanceDelta。
    const creditsQuoted = nonNeg(raw.creditsQuoted);
    const observedBalanceBefore = nonNeg(raw.observedBalanceBefore);
    const downloadBalanceBefore = nonNeg(raw.downloadBalanceBefore);
    const observedBalanceAfter = nonNeg(raw.observedBalanceAfter);
    const observedBalanceDelta = balanceOverlap ? undefined : num(raw.observedBalanceDelta);
    const downloadOption = parseDownloadOption(raw.downloadOption, channel);
    const parseMediaType = (value: unknown): string | undefined => {
      const rawCt = typeof value === "string" ? value.split(";", 1)[0]!.trim().toLowerCase() : "";
      return ["video/mp4", "video/webm", "audio/wav", "audio/mpeg"].includes(rawCt) ? rawCt : undefined;
    };
    const parseSha = (value: unknown): string | undefined =>
      typeof value === "string" && SHA256_RE.test(value.trim().toLowerCase()) ? value.trim().toLowerCase() : undefined;

    let mediaSha256 = parseSha(raw.mediaSha256);
    let contentType = parseMediaType(raw.contentType);
    const additionalMedia: FlowTaskMediaItem[] = [];
    const seenIndices = new Set<number>();
    const pushAdditional = (entry: unknown, fallbackOrdinal: number, fallbackIndex: number): void => {
      if (additionalMedia.length >= 7) return;
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return;
      const rec = entry as Record<string, unknown>;
      const ordinal = typeof rec.ordinal === "number" && Number.isInteger(rec.ordinal) ? rec.ordinal : fallbackOrdinal;
      const mediaIndex = typeof rec.mediaIndex === "number" && Number.isInteger(rec.mediaIndex)
        ? rec.mediaIndex
        : typeof rec.index === "number" && Number.isInteger(rec.index)
          ? rec.index
          : fallbackIndex;
      if (ordinal < 2 || ordinal > 8 || mediaIndex < 1 || mediaIndex > 7 || seenIndices.has(mediaIndex)) return;
      const itemSha = parseSha(rec.mediaSha256) ?? parseSha(rec.sha256);
      const itemCt = parseMediaType(rec.contentType);
      seenIndices.add(mediaIndex);
      additionalMedia.push({
        ordinal,
        mediaIndex,
        ...(itemSha ? { mediaSha256: itemSha } : {}),
        ...(itemCt ? { contentType: itemCt } : {}),
      });
    };
    if (Array.isArray(raw.additionalMedia)) {
      raw.additionalMedia.forEach((entry, idx) => pushAdditional(entry, idx + 2, idx + 1));
    }
    const allItems = Array.isArray(raw.mediaItems) ? raw.mediaItems : Array.isArray(raw.outputs) ? raw.outputs : null;
    if (allItems && allItems.length > 0) {
      const first = allItems[0];
      if (typeof first === "object" && first !== null && !Array.isArray(first)) {
        const rec = first as Record<string, unknown>;
        if (!mediaSha256) mediaSha256 = parseSha(rec.mediaSha256) ?? parseSha(rec.sha256);
        if (!contentType) contentType = parseMediaType(rec.contentType);
      }
      for (let i = 1; i < allItems.length; i++) {
        pushAdditional(allItems[i], i + 1, i);
      }
    }
    additionalMedia.sort((a, b) => a.ordinal - b.ordinal || (a.mediaIndex ?? 0) - (b.mediaIndex ?? 0));
    // 官方作品/任务标识限定为不可泄密的不透明稳定标识，拒绝 URL、查询串或任意页面文本。
    const taskId = parseOpaqueId(raw.taskId);
    const code = parseSidecarCode(raw.code) ?? undefined;
    const notSubmitted = typeof raw.notSubmitted === "boolean" ? raw.notSubmitted : undefined;
    const flowVideoStage = allowVideoStage && notSubmitted !== true
      ? parseFlowVideoStage(raw.flowVideoStage, channel, state, taskId, code)
      : undefined;
    return {
      attemptId,
      ...(taskId ? { taskId } : {}),
      channel,
      state,
      unit,
      ...(creditsQuoted !== undefined ? { creditsQuoted } : {}),
      ...(observedBalanceBefore !== undefined ? { observedBalanceBefore } : {}),
      ...(downloadBalanceBefore !== undefined ? { downloadBalanceBefore } : {}),
      ...(observedBalanceAfter !== undefined ? { observedBalanceAfter } : {}),
      ...(observedBalanceDelta !== undefined ? { observedBalanceDelta } : {}),
      ...(balanceOverlap ? { balanceOverlap: true } : {}),
      ...(downloadOption !== undefined ? { downloadOption } : {}),
      ...(flowVideoStage !== undefined ? { flowVideoStage } : {}),
      ...(mediaSha256 ? { mediaSha256 } : {}),
      ...(contentType ? { contentType } : {}),
      ...(additionalMedia.length > 0 ? { additionalMedia } : {}),
      ...(code ? { code } : {}),
      ...(notSubmitted !== undefined ? { notSubmitted } : {}),
    };
  }

  async createTask(req: FlowCreateTaskRequest): Promise<FlowTaskReply> {
    const { sourceVideoPath, ...wireBody } = req;
    if (sourceVideoPath !== undefined) {
      if (wireBody.images !== undefined) {
        throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 源视频提交不能与图片输入混用，未发起任务。");
      }
      if (wireBody.channel !== "flow_video") {
        throw new AgentError("INVALID_INPUT", "仅 Flow 视频通道支持源视频二进制流提交。");
      }
      const { images: _ignoredImages, ...metadata } = wireBody;
      const raw = await this.requestBinaryTask(metadata, sourceVideoPath);
      return this.parseTaskReply(raw, req.attemptId, true);
    }
    const raw = await this.requestJson(
      "submit",
      "POST",
      "/tasks",
      wireBody,
      this.createTaskTimeoutMs(wireBody.channel, wireBody.images),
    );
    return this.parseTaskReply(raw, req.attemptId, true);
  }

  async getTask(attemptId: string, channel?: FlowChannel): Promise<FlowTaskReply> {
    const raw = await this.requestJson("query", "GET", `/tasks/${encodeURIComponent(attemptId)}`, undefined,
      channel === "flow_video" ? this.videoQueryTimeoutMs : this.requestTimeoutMs);
    return this.parseTaskReply(raw, attemptId, true);
  }

  async cancelTask(attemptId: string): Promise<FlowTaskReply> {
    const raw = await this.requestJson("cancel", "POST", `/tasks/${encodeURIComponent(attemptId)}/cancel`, {});
    return this.parseTaskReply(raw, attemptId, false);
  }

  async downloadMedia(
    attemptId: string,
    attemptDir: string,
    expectedSha256?: string | null,
    mediaIndex?: number,
  ): Promise<FlowDownloadedMedia> {
    const extraIndex = mediaIndex !== undefined && mediaIndex !== 0 ? mediaIndex : undefined;
    if (extraIndex !== undefined && (!Number.isInteger(extraIndex) || extraIndex < 1 || extraIndex > 7)) {
      throw new NonCompliantOutput(`侧车候选媒体索引无效：${String(mediaIndex)}`);
    }
    const fileStem = extraIndex !== undefined ? `download-cand-${extraIndex}` : "download";
    const mediaPath = extraIndex !== undefined
      ? `/tasks/${encodeURIComponent(attemptId)}/media?index=${extraIndex}`
      : `/tasks/${encodeURIComponent(attemptId)}/media`;
    await mkdir(attemptDir, { recursive: true, mode: 0o700 });
    const temporary = path.join(attemptDir, `${fileStem}.part`);
    try {
      const result = await new Promise<{ contentType: string; sha256: string; headerSha256: string | null; sizeBytes: number }>((resolve, reject) => {
        const req = http.request(
          {
            socketPath: this.socketPath,
            agent: false,
            path: mediaPath,
            method: "GET",
          },
          res => {
            const status = res.statusCode ?? 0;
            if (status !== 200) {
              // 非 200 响应解析受控 JSON 错码（如 500 MEDIA_UNAVAILABLE），保留阶段与固定错码，绝不透传原文。
              const errChunks: Buffer[] = [];
              let errBytes = 0;
              const MAX_ERR_BYTES = 64 * 1024;
              res.on("data", (chunk: Buffer) => {
                if (errBytes < MAX_ERR_BYTES) {
                  errChunks.push(chunk.subarray(0, MAX_ERR_BYTES - errBytes));
                  errBytes += chunk.byteLength;
                }
              });
              res.on("error", () => {
                reject(new FlowSidecarHttpError("media", status, status === 404 ? "MEDIA_UNAVAILABLE" : null, null, undefined));
              });
              res.on("end", () => {
                let code: FlowSidecarCode | null = null;
                let state: string | null = null;
                let notSubmitted: boolean | undefined;
                const text = Buffer.concat(errChunks).toString("utf8").trim();
                if (text) {
                  try {
                    const parsed = JSON.parse(text) as unknown;
                    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
                      const record = parsed as Record<string, unknown>;
                      code = parseSidecarCode(record.code);
                      const rawState = typeof record.state === "string" ? record.state.trim() : "";
                      if (ALLOWED_STATES.has(rawState) || ALLOWED_QUOTE_STATES.has(rawState)) state = rawState;
                      if (typeof record.notSubmitted === "boolean") notSubmitted = record.notSubmitted;
                    }
                  } catch { /* 非 JSON 错误体按 HTTP 状态处理 */ }
                }
                reject(new FlowSidecarHttpError("media", status, code ?? (status === 404 ? "MEDIA_UNAVAILABLE" : null), state, notSubmitted));
              });
              return;
            }
            const rawContentType = (res.headers["content-type"] ?? "").split(";", 1)[0]!.trim().toLowerCase();
            if (!["video/mp4", "video/webm", "audio/wav", "audio/mpeg"].includes(rawContentType)) {
              res.resume();
              reject(new NonCompliantOutput(`侧车返回了不受支持的媒体类型：${rawContentType || "缺失"}`));
              return;
            }
            const declaredLength = Number(res.headers["content-length"] ?? Number.NaN);
            if (Number.isSafeInteger(declaredLength) && declaredLength > this.maxDownloadBytes) {
              res.resume();
              reject(new NonCompliantOutput(`成品文件超过大小上限（${declaredLength} 字节）`));
              return;
            }
            const rawHeaderSha = typeof res.headers["x-media-sha256"] === "string"
              ? res.headers["x-media-sha256"].trim().toLowerCase()
              : null;
            if (rawHeaderSha !== null && !SHA256_RE.test(rawHeaderSha)) {
              res.resume();
              reject(new NonCompliantOutput("侧车返回的 X-Media-Sha256 摘要格式无效。"));
              return;
            }
            const hash = createHash("sha256");
            const maxDownloadBytes = this.maxDownloadBytes;
            let received = 0;
            const meter = new Transform({
              transform(chunk: Buffer, _enc, cb) {
                received += chunk.byteLength;
                if (received > maxDownloadBytes) {
                  cb(new NonCompliantOutput("成品文件超过下载大小上限。"));
                  return;
                }
                hash.update(chunk);
                cb(null, chunk);
              },
            });
            pipeline(res, meter, createWriteStream(temporary, { mode: 0o600, flush: true }))
              .then(() => {
                if (received === 0) {
                  reject(new NonCompliantOutput("成品媒体流为空（0 字节）。"));
                  return;
                }
                resolve({
                  contentType: rawContentType,
                  sha256: hash.digest("hex"),
                  headerSha256: rawHeaderSha,
                  sizeBytes: received,
                });
              })
              .catch(reject);
          },
        );
        req.setTimeout(this.downloadTimeoutMs, () => {
          req.destroy(Object.assign(new Error("Flow 侧车媒体下载超时。"), { code: "ETIMEDOUT" }));
        });
        req.on("error", reject);
        req.end();
      });

      if (result.headerSha256 && result.headerSha256 !== result.sha256) {
        throw new NonCompliantOutput(`媒体流全量 SHA-256 校验不匹配（头声明 ${result.headerSha256.slice(0, 12)}，实算 ${result.sha256.slice(0, 12)}）。`);
      }
      if (expectedSha256 && expectedSha256.toLowerCase() !== result.sha256) {
        throw new NonCompliantOutput(`媒体流全量 SHA-256 与任务回执不一致（回执 ${expectedSha256.slice(0, 12)}，实算 ${result.sha256.slice(0, 12)}）。`);
      }
      const ext = result.contentType === "audio/wav" ? ".wav"
        : result.contentType === "audio/mpeg" ? ".mp3"
        : result.contentType === "video/webm" ? ".webm" : ".mp4";
      const finalFile = path.join(attemptDir, `${fileStem}${ext}`);
      await rename(temporary, finalFile);
      return { finalFile, sha256: result.sha256, contentType: result.contentType, sizeBytes: result.sizeBytes };
    } finally {
      await rm(temporary, { force: true });
    }
  }
}

// —— 提案准备与换绑共用的实时核价解析 ——

interface ResolvedFlowMediaBlob {
  blobId: string;
  digest: string;
  mimeType: string;
  sizeBytes: number;
  durationMs: number | null;
}

function readOperationPrompt(
  db: AgentDatabase,
  inputs: readonly InputRef[],
  mediaSlots: ReadonlySet<number>,
  scope?: { ownerId: string; conversationId: string },
): string {
  const textRef = inputs.find((_, idx) => !mediaSlots.has(idx));
  if (!textRef) throw new AgentError("INVALID_INPUT", "缺少生成提示词文本。");
  if (textRef.kind === "text") return textRef.text;
  if (textRef.kind === "artifact_revision") {
    const rev = scope
      ? db.prepare(`SELECT r.content_json, r.digest FROM artifact_revisions r JOIN artifacts a ON a.id=r.artifact_id
        WHERE r.artifact_id=? AND r.id=? AND a.owner_id=? AND a.conversation_id=?`)
        .get(textRef.artifactId, textRef.revisionId, scope.ownerId, scope.conversationId) as { content_json: string; digest: string } | undefined
      : getRevisionRow(db, textRef.artifactId, textRef.revisionId);
    if (!rev || rev.digest !== textRef.digest) throw new AgentError("PROPOSAL_STALE", "提示词修订不存在或摘要已变化。");
    const content = JSON.parse(rev.content_json) as MarkdownContent;
    if (content.format !== "markdown") throw new AgentError("INVALID_INPUT", "提示词输入必须是文稿或文本。");
    return markdownFullText(content);
  }
  throw new AgentError("INVALID_INPUT", "提示词输入必须是文稿或文本。");
}

function resolveFlowMediaBlob(
  db: AgentDatabase,
  input: InputRef,
  scope?: { ownerId: string; conversationId: string },
): ResolvedFlowMediaBlob {
  if (input.kind === "operation_output") {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 仅支持已存在的图片或 MP4 视频，不支持尚未生成的上游输出。");
  }
  if (input.kind === "blob") {
    const row = (scope
      ? db.prepare(`SELECT id, digest, mime_type, size_bytes, duration_ms FROM production_blobs
        WHERE id=? AND digest=? AND owner_id=? AND conversation_id=? AND purged_at IS NULL`)
        .get(input.blobId, input.digest, scope.ownerId, scope.conversationId)
      : db.prepare(`SELECT id, digest, mime_type, size_bytes, duration_ms FROM production_blobs
        WHERE id=? AND digest=? AND purged_at IS NULL`)
        .get(input.blobId, input.digest)) as { id: string; digest: string; mime_type: string; size_bytes: number; duration_ms: number | null } | undefined;
    if (!row) throw new AgentError("INVALID_INPUT", "媒体输入不存在、已归档或不属于当前会话。");
    const digest = row.digest.trim().toLowerCase();
    if (!SHA256_RE.test(digest)) throw new AgentError("INVALID_INPUT", "媒体文件摘要格式无效。");
    return { blobId: row.id, digest, mimeType: row.mime_type, sizeBytes: row.size_bytes, durationMs: row.duration_ms };
  }
  if (input.kind === "artifact_revision") {
    const rev = scope
      ? db.prepare(`SELECT r.content_json, r.digest FROM artifact_revisions r JOIN artifacts a ON a.id=r.artifact_id
        WHERE r.artifact_id=? AND r.id=? AND a.owner_id=? AND a.conversation_id=?`)
        .get(input.artifactId, input.revisionId, scope.ownerId, scope.conversationId) as { content_json: string; digest: string } | undefined
      : getRevisionRow(db, input.artifactId, input.revisionId);
    if (!rev || rev.digest !== input.digest) {
      throw new AgentError("INVALID_INPUT", "引用的媒体修订不存在、摘要不匹配或不属于当前会话。");
    }
    const content = JSON.parse(rev.content_json) as { format?: string; blobId?: string; mimeType?: string };
    if (content.format !== "media" || !content.blobId) {
      throw new AgentError("INVALID_INPUT", "该输入槽必须是媒体修订。");
    }
    const row = (scope
      ? db.prepare(`SELECT b.id, b.digest, b.mime_type, b.size_bytes, b.duration_ms FROM production_blobs b
        WHERE b.id=? AND b.owner_id=? AND b.purged_at IS NULL
          AND (b.conversation_id=? OR EXISTS (SELECT 1 FROM revision_blob_links l WHERE l.revision_id=? AND l.blob_id=b.id))`)
        .get(content.blobId, scope.ownerId, scope.conversationId, input.revisionId)
      : db.prepare(`SELECT id, digest, mime_type, size_bytes, duration_ms FROM production_blobs
        WHERE id=? AND purged_at IS NULL`)
        .get(content.blobId)) as { id: string; digest: string; mime_type: string; size_bytes: number; duration_ms: number | null } | undefined;
    if (!row) throw new AgentError("INVALID_INPUT", "媒体修订关联的文件不存在、已归档或不属于当前用户。");
    if (content.mimeType && row.mime_type !== content.mimeType) {
      throw new AgentError("INVALID_INPUT", "媒体修订记录的格式与底层文件不一致。");
    }
    const digest = row.digest.trim().toLowerCase();
    if (!SHA256_RE.test(digest)) throw new AgentError("INVALID_INPUT", "媒体文件摘要格式无效。");
    return { blobId: row.id, digest, mimeType: row.mime_type, sizeBytes: row.size_bytes, durationMs: row.duration_ms };
  }
  throw new AgentError("INVALID_INPUT", "媒体槽位必须引用本会话可用的图片或 MP4 视频。");
}

function assertFlowVideoMediaInputs(
  db: AgentDatabase,
  op: Extract<OperationRequest | OperationSpec, { kind: "video" }>,
  scope?: { ownerId: string; conversationId: string },
  probes?: ReadonlyMap<string, RenderFileProbe>,
): {
  prompt: string;
  imageInputs?: FlowQuoteImageInput[];
  sourceVideo?: { mode: "edit" | "extend"; blob: ResolvedFlowMediaBlob };
} {
  const imageSlots = videoImageSlots(op.parameters);
  const withSourceVideo = hasFlowSourceVideo(op.parameters);
  if (imageSlots.length > 0 && withSourceVideo) {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 源视频编辑或延伸不能与首尾帧或参考图混用。");
  }
  if (imageSlots.length > 0) {
    const slotSet = new Set(imageSlots.map(item => item.slot));
    const prompt = readOperationPrompt(db, op.inputs, slotSet, scope);
    let totalRawBytes = 0;
    let estimatedBase64Bytes = 0;
    const imageInputs: FlowQuoteImageInput[] = [];
    for (const { slot, role } of imageSlots) {
      const ref = op.inputs[slot];
      if (!ref) throw new AgentError("INVALID_INPUT", "视频图片输入槽缺失。");
      const blob = resolveFlowMediaBlob(db, ref, scope);
      if (!["image/png", "image/jpeg", "image/webp"].includes(blob.mimeType)) {
        throw new AgentError("INVALID_INPUT", "Flow 参考图或首尾帧仅支持 PNG、JPEG、WebP 图片。");
      }
      totalRawBytes += blob.sizeBytes;
      estimatedBase64Bytes += 4 * Math.ceil(blob.sizeBytes / 3);
      imageInputs.push({
        role: role === "reference_image" ? "reference" : role,
        sha256: blob.digest,
      });
    }
    if (totalRawBytes > FLOW_MAX_IMAGE_RAW_BYTES) {
      throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 参考图合计原始大小不能超过 40 MiB，请缩小图片。");
    }
    if (estimatedBase64Bytes + Buffer.byteLength(prompt, "utf8") + 4096 > FLOW_MAX_UDS_BODY_BYTES) {
      throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 图片任务封包超过 64 MiB 上限，请缩小图片。");
    }
    return { prompt, imageInputs };
  }
  if (withSourceVideo) {
    if (op.parameters.sourceVideoSlot !== 0 || (op.parameters.videoMode !== "edit" && op.parameters.videoMode !== "extend")) {
      throw new AgentError("INVALID_INPUT", "Flow 源视频编辑或延伸必须同时提供 sourceVideoSlot: 0 和 videoMode（edit/extend）。");
    }
    if (op.inputs.length !== 2) {
      throw new AgentError("INVALID_INPUT", "Flow 源视频编辑或延伸必须包含 0 号槽源视频和 1 号槽文字提示词。");
    }
    const blob = resolveFlowMediaBlob(db, op.inputs[0]!, scope);
    if (blob.mimeType !== "video/mp4") {
      throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 源视频编辑或延伸当前仅支持已存在的 MP4（video/mp4）视频，不支持该格式。");
    }
    const probe = probes?.get(blob.blobId);
    if (probe) {
      if (!probe.ok || probe.kind !== "video") {
        throw new AgentError("INVALID_INPUT", "源视频无法解码或不是有效的 MP4 文件。");
      }
      if (probe.mimeType && probe.mimeType !== "video/mp4") {
        throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 源视频编辑或延伸当前仅支持已存在的 MP4（video/mp4）视频，不支持该格式。");
      }
      if (Math.max(probe.videoDurationMs, probe.durationMs) > FLOW_MAX_SOURCE_VIDEO_MS) {
        throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 源视频编辑或延伸当前仅支持不超过 15.1 秒的单条 MP4 视频。");
      }
      const expectedSeconds = flowSourceVideoSeconds(probe.videoDurationMs);
      if (op.parameters.durationSeconds !== expectedSeconds) {
        throw new AgentError(
          "INVALID_INPUT",
          `Flow 源视频编辑或延伸的冻结时长须与实际源片时长一致（当前源片实测约 ${expectedSeconds} 秒，请使用 durationSeconds=${expectedSeconds}）。`,
        );
      }
    } else if (blob.durationMs !== null) {
      if (blob.durationMs > FLOW_MAX_SOURCE_VIDEO_MS) {
        throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 源视频编辑或延伸当前仅支持不超过 15.1 秒的单条 MP4 视频。");
      }
      const expectedSeconds = flowSourceVideoSeconds(blob.durationMs);
      // 同步路径（如 acceptanceBlockerFor）无 ffprobe 探测缓存：容器与视频轨可能有毫秒级边界差，
      // 仅拦截明显偏离（差值 > 1 秒）；异步准备/换绑/提交全走真实 ffprobe 严格相等校验。
      if (Math.abs(op.parameters.durationSeconds - expectedSeconds) > 1) {
        throw new AgentError(
          "INVALID_INPUT",
          `Flow 源视频编辑或延伸的冻结时长须与实际源片时长一致（当前源片实测约 ${expectedSeconds} 秒）。`,
        );
      }
    }
    const prompt = readOperationPrompt(db, op.inputs, new Set([0]), scope);
    return { prompt, sourceVideo: { mode: op.parameters.videoMode, blob } };
  }
  // 纯文本路径：禁止未声明槽位的图片或视频偷渡进 Flow。
  for (const input of op.inputs) {
    if (input.kind === "blob" || input.kind === "operation_output") {
      throw new AgentError(
        "INVALID_INPUT",
        "Flow 视频传入图片或源视频时必须显式指定对应输入槽（firstFrameSlot/lastFrameSlot/referenceImageSlots 或 sourceVideoSlot + videoMode）。",
      );
    }
    if (input.kind === "artifact_revision") {
      const rev = scope
        ? db.prepare(`SELECT r.content_json FROM artifact_revisions r JOIN artifacts a ON a.id=r.artifact_id
          WHERE r.artifact_id=? AND r.id=? AND a.owner_id=? AND a.conversation_id=?`)
          .get(input.artifactId, input.revisionId, scope.ownerId, scope.conversationId) as { content_json: string } | undefined
        : getRevisionRow(db, input.artifactId, input.revisionId);
      if (rev) {
        const content = JSON.parse(rev.content_json) as { format?: string };
        if (content.format === "media") {
          throw new AgentError(
            "INVALID_INPUT",
            "Flow 视频传入图片或源视频时必须显式指定对应输入槽（firstFrameSlot/lastFrameSlot/referenceImageSlots 或 sourceVideoSlot + videoMode）。",
          );
        }
      }
    }
  }
  if (op.inputs.length !== 1) {
    throw new AgentError("INVALID_INPUT", "Flow 纯文本视频操作必须仅包含一份文本或文稿提示词输入。");
  }
  return { prompt: readOperationPrompt(db, op.inputs, new Set(), scope) };
}

/**
 * 卡内视频换绑共用参数投影：事务外核价与事务内落盘必须产出完全一致的参数与摘要。
 * - 切出 flow-browser 时剥离 Flow 专属字段（outputCount、hdMaxCredits）；
 * - 原操作本就是 flow-browser 时保留原 hdMaxCredits，老冻结单不隐式新增授权；
 * - 从非 Flow 模型新切入 flow-browser 时，仅对已知型号与时长附带对应 hdMaxCredits。
 */
export function reboundFlowVideoParameters(
  previousProviderId: string,
  parameters: VideoParameters,
  nextModel: ModelBinding,
): VideoParameters {
  let resolution = parameters.resolution;
  // 720p 与 720P 为同一分辨率的供应商大小写差异（Seedance/Colab/Flow vs 万相），保持用户原分辨率意图对齐格式。
  if (resolution.toLowerCase() === "720p") {
    resolution = nextModel.providerId === "wan" ? "720P" : "720p";
  }
  if (nextModel.providerId !== "flow-browser") {
    const { outputCount: _outputCount, hdMaxCredits: _hdMaxCredits, ...videoParams } = parameters;
    return { ...videoParams, resolution };
  }
  if (previousProviderId === "flow-browser") {
    return { ...parameters, resolution };
  }
  const hdMaxCredits = flowVideoHdMaxCredits(nextModel.modelId, parameters.durationSeconds, {
    sourceVideo: hasFlowSourceVideo(parameters),
  });
  return {
    ...parameters,
    resolution,
    ...(hdMaxCredits !== null ? { hdMaxCredits } : {}),
  };
}

export function buildFlowQuotePayload(
  db: AgentDatabase,
  op: Extract<OperationRequest | OperationSpec, { kind: "video" | "music" }>,
  scope?: { ownerId: string; conversationId: string },
  probes?: ReadonlyMap<string, RenderFileProbe>,
): FlowQuoteRequest {
  const requestedCount = op.parameters.outputCount ?? 1;
  if (op.kind === "video") {
    const profile = flowVideoProfile(op.model.modelId, FLOW_VIDEO_BASE_URL);
    if (op.model.providerId !== "flow-browser" || !profile) {
      throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 视频型号未经核实，无法生成。");
    }
    flowVideoValidator(profile)(op);
    const resolved = assertFlowVideoMediaInputs(db, op, scope, probes);
    const parameters: Record<string, unknown> = {
      modelId: op.model.modelId,
      durationSeconds: op.parameters.durationSeconds,
      aspectRatio: op.parameters.aspectRatio,
      resolution: op.parameters.resolution.toLowerCase(),
      audioMode: op.parameters.audioMode,
      outputCount: requestedCount,
      // 仅当操作显式带有 hdMaxCredits 时写入并签入 inputDigest；旧请求缺省该字段时不写入、不新增高清扣点。
      ...(op.parameters.hdMaxCredits !== undefined ? { hdMaxCredits: op.parameters.hdMaxCredits } : {}),
      // 仅当有图片或源视频时才写入新增参数；纯文本请求字段集合与旧协议完全一致。
      ...(resolved.imageInputs ? { imageInputs: resolved.imageInputs } : {}),
      ...(resolved.sourceVideo ? { videoMode: resolved.sourceVideo.mode, sourceVideoSha256: resolved.sourceVideo.blob.digest } : {}),
    };
    const payload: FlowQuoteRequest = {
      channel: "flow_video",
      modelId: op.model.modelId,
      prompt: resolved.prompt,
      parameters,
      outputCount: requestedCount,
    };
    if (resolved.sourceVideo) {
      // 预估 POST /tasks 元数据前缀 JSON 大小（含 attemptId/quoteId/maxCredits/unit 等定长字段约 512 字节余量）。
      const estimatedMetaBytes = Buffer.byteLength(JSON.stringify(payload), "utf8") + 512;
      if (estimatedMetaBytes > FLOW_MAX_UDS_METADATA_BYTES) {
        throw new AgentError("INVALID_INPUT", "Flow 源视频提交元数据超过 256 KiB 上限，请精简提示词。");
      }
      if (estimatedMetaBytes + resolved.sourceVideo.blob.sizeBytes > FLOW_MAX_UDS_BODY_BYTES) {
        throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 源视频提交总大小超过 64 MiB 上限。");
      }
    }
    return payload;
  }
  if (op.inputs.length !== 1) {
    throw new AgentError("INVALID_INPUT", "Flow Music 操作必须仅包含一份文本或文稿提示词输入。");
  }
  const prompt = readOperationPrompt(db, op.inputs, new Set(), scope);
  const parameters: Record<string, unknown> = {
    modelId: op.model.modelId,
    format: op.parameters.format,
    ...(op.parameters.instrumental !== undefined ? { instrumental: op.parameters.instrumental } : {}),
    ...(op.parameters.durationSeconds !== undefined ? { durationSeconds: op.parameters.durationSeconds } : {}),
    outputCount: requestedCount,
  };
  return { channel: "flow_music", modelId: op.model.modelId, prompt, parameters, outputCount: requestedCount };
}

/**
 * 提案准备/换绑事务外调用：对所有绑定 flow-browser 的操作向北京 UDS 侧车获取真实网页实时会员报价。
 * 同一提案内同一规格的纯文本 `flow_video` x1（>=2 镜且无图、源视频、视频模式）优先经显式 batch 端点只做一次网页实测，
 * 仍为每镜冻结独立摘要、报价、有效期和不可复用的 quoteId；单镜、异规格、媒体/音乐和不支持 batch 的老侧车均自动走单镜 /quote。
 * 若操作不含 flow-browser，不触发任何 UDS 调用。
 */
export async function quoteFlowOperations(
  db: AgentDatabase,
  scope: { ownerId: string; conversationId: string },
  { inputSources, operations }: { inputSources: readonly ContentSourceInput[]; operations: readonly (OperationRequest | OperationSpec)[] },
  client: FlowBrowserClient | undefined,
  clock: AgentClock,
  probes?: ReadonlyMap<string, RenderFileProbe>,
  diagnosticLog?: (line: string) => void,
): Promise<Map<string, ExternalMembershipQuote>> {
  const quotes = new Map<string, ExternalMembershipQuote>();
  const flowOps = operations.filter(
    (op): op is Extract<OperationRequest | OperationSpec, { kind: "video" | "music" }> =>
      (op.kind === "video" || op.kind === "music") && op.model.providerId === "flow-browser",
  );
  if (flowOps.length === 0) return quotes;
  for (const op of flowOps) {
    if (op.kind === "video") {
      const profile = flowVideoProfile(op.model.modelId, FLOW_VIDEO_BASE_URL);
      if (!profile) throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 视频型号未经核实，无法生成。");
      flowVideoValidator(profile)(op);
    }
  }
  if (!client) {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "当前部署未接入北京云端 Flow 浏览器侧车，无法获取真实网页报价；未回退公开计费 API。");
  }
  requireConversation(db, scope.ownerId, scope.conversationId);
  const sources = inputSources.map(source => resolveContentSource(db, scope, source));
  // 整批引用先验完，避免第二项的坏引用让第一项正文提前出站。
  for (const op of operations) {
    for (const input of op.inputs) {
      if (input.kind === "artifact_revision" && !sources.some(source => sameContentSource(source, input))) {
        throw new AgentError("INVALID_INPUT", "操作引用必须在输入来源中且摘要一致。");
      }
    }
  }
  const requests = flowOps.map((op, index) => {
    const payload = buildFlowQuotePayload(db, op, scope, probes);
    return {
      id: op.operationId,
      itemId: `q-${index}`,
      payload,
      specKey: pureTextFlowVideoBatchSpecKey(op, payload),
    };
  });
  // Frame 的侧车在 Flow 项目网格按提示词分词区分成片卡片：同提案里多条 flow_video 描述相同会导致首条扣分后后续无法区分结果，在首次核价前拦截。
  const seenVideoPrompts = new Map<string, number>();
  let videoIndex = 0;
  for (const { payload } of requests) {
    if (payload.channel !== "flow_video") continue;
    videoIndex += 1;
    const normalizedPrompt = payload.prompt.trim().split(/\s+/u).join(" ");
    const priorIndex = seenVideoPrompts.get(normalizedPrompt);
    if (priorIndex !== undefined) {
      throw new AgentError(
        "INVALID_INPUT",
        `第 ${priorIndex} 镜和第 ${videoIndex} 镜的描述相同，Frame 在 Flow 里无法准确区分同名结果。请给每镜补上不同的动作或景别后再准备提案。`,
      );
    }
    seenVideoPrompts.set(normalizedPrompt, videoIndex);
  }

  const log = diagnosticLog ?? (client instanceof FlowBrowserUdsClient ? client.diagnosticLog : undefined);
  const started = performance.now();
  let batchItemCount = 0;
  let batchCallCount = 0;
  let singleCallCount = 0;
  let sharedGroupCount = 0;
  const quoteBatch = client.quoteBatch?.bind(client);

  try {
    if (!quoteBatch) {
      for (const { id, payload } of requests) {
        singleCallCount += 1;
        quotes.set(id, await client.quote(payload, clock));
      }
    } else {
      type RequestEntry = (typeof requests)[number];
      const groupsBySpec = new Map<string, RequestEntry[]>();
      const executionPlan: Array<{ kind: "single"; entry: RequestEntry } | { kind: "group"; specKey: string; entries: RequestEntry[] }> = [];
      for (const entry of requests) {
        if (entry.specKey === null) {
          executionPlan.push({ kind: "single", entry });
          continue;
        }
        const existingGroup = groupsBySpec.get(entry.specKey);
        if (existingGroup) {
          existingGroup.push(entry);
        } else {
          const groupEntries = [entry];
          groupsBySpec.set(entry.specKey, groupEntries);
          executionPlan.push({ kind: "group", specKey: entry.specKey, entries: groupEntries });
        }
      }

      const seenBatchQuoteIds = new Set<string>();
      for (const step of executionPlan) {
        if (step.kind === "single" || step.entries.length < 2) {
          const entry = step.kind === "single" ? step.entry : step.entries[0]!;
          singleCallCount += 1;
          const singleQuote = await client.quote(entry.payload, clock);
          if (seenBatchQuoteIds.has(singleQuote.quoteId)) {
            throw new AgentError("CAPABILITY_UNAVAILABLE", FLOW_CODE_MESSAGES.QUOTE_MISMATCH);
          }
          seenBatchQuoteIds.add(singleQuote.quoteId);
          quotes.set(entry.id, singleQuote);
          continue;
        }
        sharedGroupCount += 1;
        const batchItems = step.entries.map(entry => ({
          itemId: entry.itemId,
          ...entry.payload,
        }));
        const entryByItemId = new Map(step.entries.map(entry => [entry.itemId, entry]));
        for (const chunk of chunkQuoteBatchItems(batchItems)) {
          if (chunk.length < 2) {
            const only = entryByItemId.get(chunk[0]!.itemId)!;
            singleCallCount += 1;
            const singleQuote = await client.quote(only.payload, clock);
            if (seenBatchQuoteIds.has(singleQuote.quoteId)) {
              throw new AgentError("CAPABILITY_UNAVAILABLE", FLOW_CODE_MESSAGES.QUOTE_MISMATCH);
            }
            seenBatchQuoteIds.add(singleQuote.quoteId);
            quotes.set(only.id, singleQuote);
            continue;
          }
          batchCallCount += 1;
          batchItemCount += chunk.length;
          const batchQuotes = await quoteBatch(chunk, clock);
          if (batchQuotes.size !== chunk.length) {
            throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 批量核价返回条目数量与请求不一致；按规则不能生成，未创建提案。");
          }
          for (const item of chunk) {
            const entry = entryByItemId.get(item.itemId)!;
            const quote = batchQuotes.get(item.itemId);
            if (
              !quote
              || quote.channel !== entry.payload.channel
              || quote.unit !== expectedUnitForChannel(entry.payload.channel)
              || quote.inputDigest !== flowQuoteInputDigest(entry.payload)
              || !parseOpaqueId(quote.quoteId)
              || parseOutputCount(quote.outputCount) === null
              || quote.credits === null
              || !Number.isFinite(quote.credits)
              || quote.credits < 0
              || quote.maxCredits !== quote.credits
              || seenBatchQuoteIds.has(quote.quoteId)
            ) {
              throw new AgentError("CAPABILITY_UNAVAILABLE", FLOW_CODE_MESSAGES.QUOTE_MISMATCH);
            }
            seenBatchQuoteIds.add(quote.quoteId);
            quotes.set(entry.id, quote);
          }
        }
      }
    }

    if (quotes.size !== requests.length) {
      throw new AgentError("CAPABILITY_UNAVAILABLE", FLOW_CODE_MESSAGES.QUOTE_MISMATCH);
    }
    log?.(
      `[flow-browser-quote] stage=proposal status=ok total=${requests.length} batch_items=${batchItemCount} batch_calls=${batchCallCount} single_calls=${singleCallCount} shared_groups=${sharedGroupCount} duration_ms=${Math.round(performance.now() - started)}`,
    );
    return quotes;
  } catch (error) {
    const code = error instanceof AgentError ? error.code : "UNEXPECTED_ERROR";
    log?.(
      `[flow-browser-quote] stage=proposal status=error code=${code} total=${requests.length} batch_items=${batchItemCount} batch_calls=${batchCallCount} single_calls=${singleCallCount} shared_groups=${sharedGroupCount} duration_ms=${Math.round(performance.now() - started)}`,
    );
    throw error;
  }
}

// —— MediaExecutionPort 实现 ——

export type FlowVideoBindingResolver = (binding: ModelBinding) => { profile: FlowVideoProfile } | null;
export type FlowMusicBindingResolver = (binding: ModelBinding) => { profile: FlowMusicProfile } | null;

export interface FlowMediaPortOptions {
  client: FlowBrowserClient;
  resolveVideo: FlowVideoBindingResolver;
  resolveMusic: FlowMusicBindingResolver;
  workRoot: string;
}

type ProviderRecoveryQuery = Extract<RecoveryQuery, { kind: "provider" }>;

function renewedQuoteIssue(frozen: ExternalMembershipQuote, fresh: ExternalMembershipQuote, now: string): string | null {
  if (fresh.channel !== frozen.channel || fresh.unit !== frozen.unit || fresh.inputDigest !== frozen.inputDigest
    || fresh.outputCount !== frozen.outputCount || !parseOpaqueId(fresh.quoteId) || fresh.quoteId === frozen.quoteId) {
    return FLOW_CODE_MESSAGES.QUOTE_MISMATCH;
  }
  if (fresh.credits === null || !Number.isFinite(fresh.credits) || fresh.credits < 0
    || fresh.maxCredits === null || !Number.isFinite(fresh.maxCredits) || fresh.maxCredits < fresh.credits
    || frozen.maxCredits === null) {
    return FLOW_CODE_MESSAGES.QUOTE_UNAVAILABLE;
  }
  if (fresh.maxCredits > frozen.maxCredits) return FLOW_CODE_MESSAGES.PRICE_EXCEEDED;
  if (fresh.observedBalance === undefined || !Number.isFinite(fresh.observedBalance) || fresh.observedBalance < fresh.credits) {
    return "无法核实本镜的 Flow 视频积分余额充足";
  }
  if (!fresh.expiresAt || !(Date.parse(fresh.expiresAt) > Date.parse(now))) return FLOW_CODE_MESSAGES.QUOTE_EXPIRED;
  return null;
}

function isFlowCreditHdAuthorized(op: Extract<OperationSpec, { kind: "video" | "music" }>): boolean {
  return op.kind === "video"
    && op.model.providerId === "flow-browser"
    && op.parameters.hdMaxCredits !== undefined
    && op.parameters.hdMaxCredits > 0
    && flowVideoHdMaxCredits(op.model.modelId, op.parameters.durationSeconds, { sourceVideo: hasFlowSourceVideo(op.parameters) }) !== null;
}

function validateFlowVideoOutputDuration(
  facts: VideoFileFacts,
  op: Extract<OperationSpec, { kind: "video" }>,
  sourceVideoDurationMs: number | null,
): string | null {
  const { durationSeconds, videoMode } = op.parameters;
  if (!hasFlowSourceVideo(op.parameters)) {
    const issue = durationMismatch(facts, durationSeconds);
    if (issue) return issue;
    // AAC 封装可比画面略长（真实 8 秒原片常见 8.043–8.2 秒），视频轨已由 durationMismatch 严格核对。
    if (Math.abs(facts.durationMs - durationSeconds * 1000) > FLOW_EDIT_DURATION_TOLERANCE_MS) {
      return `容器时长 ${facts.durationMs} ms 与冻结时长 ${durationSeconds} 秒不符。`;
    }
    return null;
  }
  const baseMs = sourceVideoDurationMs ?? durationSeconds * 1000;
  if (videoMode === "edit") {
    if (Math.abs(facts.videoDurationMs - baseMs) > FLOW_EDIT_DURATION_TOLERANCE_MS) {
      return `编辑成片画面时长 ${(facts.videoDurationMs / 1000).toFixed(2)} 秒与源片实测时长 ${(baseMs / 1000).toFixed(2)} 秒不符（允许误差 ±${FLOW_EDIT_DURATION_TOLERANCE_MS} ms）。`;
    }
    if (Math.abs(facts.durationMs - baseMs) > FLOW_EDIT_DURATION_TOLERANCE_MS) {
      return `编辑成片容器时长 ${(facts.durationMs / 1000).toFixed(2)} 秒与源片实测时长 ${(baseMs / 1000).toFixed(2)} 秒不符（允许误差 ±${FLOW_EDIT_DURATION_TOLERANCE_MS} ms）。`;
    }
    return null;
  }
  if (videoMode === "extend") {
    if (facts.videoDurationMs <= baseMs + FLOW_EDIT_DURATION_TOLERANCE_MS) {
      return `延伸成片画面时长 ${(facts.videoDurationMs / 1000).toFixed(2)} 秒未明显长于源片实测时长 ${(baseMs / 1000).toFixed(2)} 秒（须严格长于源片并超出 ${FLOW_EDIT_DURATION_TOLERANCE_MS} ms 容差）。`;
    }
    if (facts.durationMs <= baseMs + FLOW_EDIT_DURATION_TOLERANCE_MS) {
      return `延伸成片容器时长 ${(facts.durationMs / 1000).toFixed(2)} 秒未明显长于源片实测时长 ${(baseMs / 1000).toFixed(2)} 秒。`;
    }
    if (facts.videoDurationMs > FLOW_EXTEND_MAX_OUTPUT_MS || facts.durationMs > FLOW_EXTEND_MAX_OUTPUT_MS) {
      return `延伸成片时长（画面 ${(facts.videoDurationMs / 1000).toFixed(2)} 秒 / 容器 ${(facts.durationMs / 1000).toFixed(2)} 秒）超过 ${(FLOW_EXTEND_MAX_OUTPUT_MS / 1000).toFixed(2)} 秒上限。`;
    }
    if (Math.abs(facts.durationMs - facts.videoDurationMs) > FLOW_EDIT_DURATION_TOLERANCE_MS) {
      return `延伸成片容器时长 ${(facts.durationMs / 1000).toFixed(2)} 秒与画面时长 ${(facts.videoDurationMs / 1000).toFixed(2)} 秒偏差过大。`;
    }
    return null;
  }
  return "Flow 源视频操作缺少有效的 videoMode（edit/extend）。";
}

function flowUsageFrom(
  channel: FlowChannel,
  quote: ExternalMembershipQuote,
  reply: FlowTaskReply,
  allowCreditHdDownload: boolean,
  mediaFacts?: { durationMs: number; width?: number; height?: number; resolution?: string },
): ProviderUsage {
  const creditsQuoted = quote.credits === null ? null : reply.creditsQuoted ?? quote.credits;
  // 1080p_credits 仅限已知型号、已知时长且已授权 hdMaxCredits 的 Flow 视频操作；老冻结单不隐式标为按积分授权高清。
  const downloadOption = reply.downloadOption === "1080p_credits" && !allowCreditHdDownload
    ? undefined
    : reply.downloadOption;
  // 同积分池交叠时保留真实原始余额观测、独立报价与下载选项，仅抑制单笔 observedBalanceDelta（绝不推算单镜扣费）。
  const isolateBalanceDelta = reply.balanceOverlap === true;
  return {
    externalUnit: expectedUnitForChannel(channel),
    ...(creditsQuoted !== null ? { estimatedExternalAmount: creditsQuoted } : {}),
    ...(!isolateBalanceDelta && reply.observedBalanceDelta !== undefined ? { observedBalanceDelta: reply.observedBalanceDelta } : {}),
    ...(mediaFacts ? {
      mediaDurationMs: mediaFacts.durationMs,
      ...(mediaFacts.width !== undefined ? { width: mediaFacts.width } : {}),
      ...(mediaFacts.height !== undefined ? { height: mediaFacts.height } : {}),
      ...(mediaFacts.resolution !== undefined ? { resolution: mediaFacts.resolution } : {}),
    } : {}),
    providerReceiptId: reply.taskId ?? reply.attemptId,
    flow: {
      channel,
      quoteId: quote.quoteId,
      creditsQuoted,
      outputCount: quote.outputCount,
      ...(downloadOption !== undefined ? { downloadOption } : {}),
      ...(reply.observedBalanceBefore !== undefined ? { observedBalanceBefore: reply.observedBalanceBefore } : {}),
      ...(reply.downloadBalanceBefore !== undefined ? { downloadBalanceBefore: reply.downloadBalanceBefore } : {}),
      ...(reply.observedBalanceAfter !== undefined ? { observedBalanceAfter: reply.observedBalanceAfter } : {}),
    },
  };
}

export class FlowMediaPort implements MediaExecutionPort {
  readonly reconcileTerminalBilling = false;
  // 关键防双扣设计：POST /tasks 以 attemptId 为幂等键；即使 POST 断线导致 provider_task_id 为空，
  // 后续轮询也必须通过 GET /tasks/{attemptId} 核对原任务，绝不重发 POST。
  readonly queryRequiresProviderTaskId = false;
  private readonly observations: PortObservations;

  constructor(
    private readonly db: AgentDatabase,
    private readonly blobs: ProductionBlobs,
    private readonly clock: AgentClock,
    private readonly options: FlowMediaPortOptions,
  ) {
    this.observations = new PortObservations(db, clock, "flow-browser");
  }

  private resolveBinding(binding: ModelBinding): { kind: "video"; profile: FlowVideoProfile } | { kind: "music"; profile: FlowMusicProfile } | null {
    const video = this.options.resolveVideo(binding);
    if (video && video.profile.modelId === binding.modelId) return { kind: "video", profile: video.profile };
    const music = this.options.resolveMusic(binding);
    if (music) return { kind: "music", profile: music.profile };
    return null;
  }

  private readOperationSpec(runId: string, operationId: string): Extract<OperationSpec, { kind: "video" | "music" }> {
    const row = this.db.prepare("SELECT spec_json FROM production_operations WHERE run_id=? AND id=?")
      .get(runId, operationId) as { spec_json: string } | undefined;
    if (!row) throw new Error("找不到冻结的 Flow 操作规格。");
    const op = JSON.parse(row.spec_json) as OperationSpec;
    if (op.kind !== "video" && op.kind !== "music") throw new Error("Flow 通道只接受 video 或 music 操作。");
    return op;
  }

  private async encodeVideoImages(
    scope: { ownerId: string; conversationId: string },
    op: Extract<OperationSpec, { kind: "video" }>,
    expectedInputs: readonly FlowQuoteImageInput[] | undefined,
  ): Promise<FlowTaskImageInput[] | undefined> {
    const slots = videoImageSlots(op.parameters);
    if (slots.length === 0) return undefined;
    if (!expectedInputs || expectedInputs.length !== slots.length) {
      throw new AgentError("INVALID_INPUT", "参考图清单与报价摘要不一致，未发起任务。");
    }
    const images: FlowTaskImageInput[] = [];
    let totalRawBytes = 0;
    for (const [idx, { slot, role }] of slots.entries()) {
      const ref = op.inputs[slot];
      if (!ref) throw new AgentError("INVALID_INPUT", "视频参考图输入槽缺失。");
      const resolved = resolveFlowMediaBlob(this.db, ref, scope);
      const blob = this.blobs.get(scope.ownerId, resolved.blobId);
      const file = this.blobs.filePath(blob.digest);
      const facts = await probeImageFile(file);
      if (facts.mimeType !== blob.mime_type) {
        throw new AgentError("INVALID_INPUT", "视频参考图实际解码格式与冻结版本不一致。");
      }
      const bytes = await readFile(file);
      totalRawBytes += bytes.byteLength;
      if (totalRawBytes > FLOW_MAX_IMAGE_RAW_BYTES) {
        throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 参考图合计原始大小超过 40 MiB 上限，未发起任务。");
      }
      const actualSha = createHash("sha256").update(bytes).digest("hex");
      const expected = expectedInputs[idx]!;
      const wireRole: FlowTaskImageRole = role === "reference_image" ? "reference" : role;
      if (actualSha !== blob.digest.toLowerCase() || actualSha !== expected.sha256 || wireRole !== expected.role) {
        throw new AgentError("INVALID_INPUT", "视频参考图文件内容或顺序与冻结报价摘要不一致，未发起任务。");
      }
      images.push({
        role: wireRole,
        mimeType: facts.mimeType,
        dataBase64: bytes.toString("base64"),
      });
    }
    return images;
  }

  private async prepareSourceVideo(
    scope: { ownerId: string; conversationId: string },
    op: Extract<OperationSpec, { kind: "video" }>,
    expectedSha256: string | undefined,
  ): Promise<string | undefined> {
    if (!hasFlowSourceVideo(op.parameters)) return undefined;
    if (!expectedSha256 || !SHA256_RE.test(expectedSha256)) {
      throw new AgentError("INVALID_INPUT", "冻结报价缺少有效的源视频摘要，未发起任务。");
    }
    const ref = op.inputs[0];
    if (!ref) throw new AgentError("INVALID_INPUT", "源视频 0 号输入槽缺失。");
    const resolved = resolveFlowMediaBlob(this.db, ref, scope);
    const blob = this.blobs.get(scope.ownerId, resolved.blobId);
    const file = this.blobs.filePath(blob.digest);
    const facts = await probeVideoFile(file);
    if (facts.mimeType !== "video/mp4") {
      throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 源视频编辑或延伸当前仅支持 MP4 容器，未发起任务。");
    }
    if (Math.max(facts.videoDurationMs, facts.durationMs) > FLOW_MAX_SOURCE_VIDEO_MS) {
      throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 源视频超过 15.1 秒上限，未发起任务。");
    }
    const expectedSeconds = flowSourceVideoSeconds(facts.videoDurationMs);
    if (op.parameters.durationSeconds !== expectedSeconds) {
      throw new AgentError(
        "INVALID_INPUT",
        `源视频实测时长（约 ${expectedSeconds} 秒）与冻结时长（${op.parameters.durationSeconds} 秒）不一致，未发起任务。`,
      );
    }
    const prepared = await this.blobs.prepareFile(file);
    if (prepared.sizeBytes <= 0 || prepared.sizeBytes >= FLOW_MAX_UDS_BODY_BYTES) {
      throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 源视频文件大小超出有效范围，未发起任务。");
    }
    if (prepared.digest !== blob.digest.toLowerCase() || prepared.digest !== expectedSha256) {
      throw new AgentError("INVALID_INPUT", "源视频文件 SHA-256 与冻结报价摘要不一致，未发起任务。");
    }
    return file;
  }

  private canRenewVideo(input: ExecutionInput, permit: SubmitPermit, expiresAt: string): boolean {
    const run = runRow(this.db, input.runId);
    if (!run.proposal_id || run.snapshot_id !== input.snapshotId || run.state !== "running"
      || run.execution_epoch !== permit.executionEpoch || !run.lease_until || run.lease_until <= this.clock()
      || !(Date.parse(run.created_at) < Date.parse(expiresAt))) return false;
    const frozen = specFor(this.db, run).operations;
    const index = frozen.findIndex(op => op.operationId === input.operationId);
    if (index <= 0 || canonicalJson(frozen[index]) !== canonicalJson(input.operation)) return false;
    const attempt = attemptsFor(this.db, run.id).find(a => a.id === input.attemptId);
    if (!attempt || attempt.operation_id !== input.operationId || attempt.request_identity !== input.requestIdentity
      || attempt.phase !== "submit_started" || attempt.ordinal !== 1 || attempt.provider_task_id || attempt.usage_json) return false;
    const prior = operationsFor(this.db, run.id);
    return frozen.slice(0, index).some(op => op.kind === "video" && op.model.providerId === "flow-browser"
      && prior.some(row => row.id === op.operationId && row.state === "succeeded" && row.output_blob_id));
  }

  private executionQuote(op: Extract<OperationSpec, { kind: "video" | "music" }>, attemptId: string) {
    const quote = op.externalQuote;
    if (!quote || op.kind !== "video") return quote;
    const used = completedUsage(this.db, attemptId).usage?.flow;
    return used && used.quoteId !== quote.quoteId
      ? { ...quote, quoteId: used.quoteId, credits: used.creditsQuoted } : quote;
  }

  async submit(input: ExecutionInput, permit: SubmitPermit, signal?: AbortSignal): Promise<ExecutionObservation> {
    consumeSubmitPermit(permit, input.attemptId);
    if (input.operation.kind !== "video" && input.operation.kind !== "music") {
      throw new Error("Flow 云端浏览器通道只接受 video 或 music 操作。");
    }
    const resolved = this.resolveBinding(input.operation.model);
    if (!resolved || resolved.kind !== input.operation.kind) {
      return this.preRefusal(input.attemptId, "Flow 绑定配置已变化或不匹配；未提交任何请求。");
    }
    // 已有本地收据（崩溃恢复或重复调度）：直接转只读查询，绝不二次 POST。
    const prior = attemptOutput(this.db, input.attemptId);
    if (prior?.blob_id || prior?.exit_kind || prior?.provider_task_id
      || (input.operation.kind === "video" && completedUsage(this.db, input.attemptId).usage?.flow)) {
      return this.query({
        kind: "provider",
        runId: input.runId,
        operationId: input.operation.operationId,
        attemptId: input.attemptId,
        requestIdentity: input.requestIdentity,
        providerTaskId: prior?.provider_task_id ?? null,
        accountBinding: input.operation.model,
      });
    }

    const op = input.operation;
    const quote = op.externalQuote;
    const expectedChannel: FlowChannel = op.kind === "video" ? "flow_video" : "flow_music";
    const expectedUnit = expectedUnitForChannel(expectedChannel);
    if (
      !quote
      || quote.channel !== expectedChannel
      || quote.unit !== expectedUnit
      || !parseOpaqueId(quote.quoteId)
      || parseOutputCount(quote.outputCount) === null
      || (op.parameters.outputCount !== undefined && op.parameters.outputCount !== quote.outputCount)
      || (op.kind === "video" && (quote.credits === null || !Number.isFinite(quote.credits) || quote.credits < 0
        || quote.maxCredits === null || !Number.isFinite(quote.maxCredits) || quote.credits > quote.maxCredits))
    ) {
      return this.preRefusal(input.attemptId, "缺少已确认的 Flow 真实网页实时报价；未提交任何请求。");
    }
    const expiredMessage = "Flow 实时会员报价已过期；未提交任何请求，请重新核价。";
    if (op.kind === "music" && quote.expiresAt && quote.expiresAt <= this.clock()) {
      return this.preRefusal(input.attemptId, expiredMessage);
    }

    let quotePayload: FlowQuoteRequest;
    let images: FlowTaskImageInput[] | undefined;
    let sourceVideoPath: string | undefined;
    try {
      const run = runRow(this.db, input.runId);
      const scope = { ownerId: run.owner_id, conversationId: run.conversation_id };
      quotePayload = buildFlowQuotePayload(this.db, op, scope);
      if (flowQuoteInputDigest(quotePayload) !== quote.inputDigest) {
        return this.preRefusal(input.attemptId, "冻结输入与报价摘要不一致；未提交任何请求。");
      }
      if (op.kind === "video") {
        images = await this.encodeVideoImages(scope, op, quotePayload.parameters.imageInputs as FlowQuoteImageInput[] | undefined);
        sourceVideoPath = await this.prepareSourceVideo(scope, op, quotePayload.parameters.sourceVideoSha256 as string | undefined);
      }
    } catch (error) {
      if (error instanceof AgentError || error instanceof InvalidImageFile || error instanceof InvalidVideoFile) {
        return this.preRefusal(input.attemptId, error.message);
      }
      throw error;
    }

    const createTask = (quoteId: string) => this.options.client.createTask({
      attemptId: input.attemptId,
      channel: quotePayload.channel,
      modelId: quotePayload.modelId,
      prompt: quotePayload.prompt,
      parameters: { ...quotePayload.parameters, outputCount: quote.outputCount },
      outputCount: quote.outputCount,
      quoteId,
      maxCredits: quote.maxCredits,
      unit: quote.unit,
      ...(images ? { images } : {}),
      ...(sourceVideoPath ? { sourceVideoPath } : {}),
    });

    const expiresAt = op.kind === "video" ? quote.expiresAt : undefined;
    let effectiveQuote = quote;
    let reply: FlowTaskReply | "expired";
    if (expiresAt !== undefined && !(Date.parse(expiresAt) > Date.parse(this.clock()))) {
      reply = "expired";
    } else {
      try {
        reply = await createTask(quote.quoteId);
      } catch (error) {
        if (error instanceof AgentError) {
          return this.preRefusal(input.attemptId, error.message);
        }
        // 侧车等锁后验价过期会在建账前回滚。带任务状态的驱动拒绝已落账，不能换报价重发。
        const expiredBeforeClaim = error instanceof FlowSidecarHttpError && error.stage === "submit" && error.status === 422
          && error.code === "QUOTE_EXPIRED" && error.notSubmitted === true && error.state === null;
        if (!expiredBeforeClaim || expiresAt === undefined) return this.submitError(input.attemptId, error);
        reply = "expired";
      }
    }

    if (reply === "expired") {
      if (!expiresAt || signal?.aborted || quotePayload.outputCount !== quote.outputCount || !this.canRenewVideo(input, permit, expiresAt)) {
        return this.preRefusal(input.attemptId, expiredMessage);
      }
      let fresh: ExternalMembershipQuote;
      try {
        fresh = await this.options.client.quote(structuredClone(quotePayload), this.clock, "renew");
      } catch (error) {
        const reason = error instanceof AgentError ? error.message : "Flow 网页核价超时或连接中断";
        return this.preRefusal(input.attemptId, `后续镜头重核失败，未提交生成。${reason}`);
      }
      const issue = renewedQuoteIssue(quote, fresh, this.clock());
      if (issue || signal?.aborted || !this.canRenewVideo(input, permit, expiresAt)) {
        return this.preRefusal(input.attemptId, `${issue ?? "本次执行已停止"}，未提交后续镜头。`);
      }
      // 原提案与逐镜授权上限始终不变。先保存实际报价身份，回执丢失时只查原 attempt。
      mergeAttemptUsage(this.db, input.attemptId, { flow: {
        channel: fresh.channel, quoteId: fresh.quoteId, creditsQuoted: fresh.credits, outputCount: fresh.outputCount,
      } });
      effectiveQuote = { ...fresh, maxCredits: quote.maxCredits };
      try {
        reply = await createTask(fresh.quoteId);
      } catch (error) {
        if (error instanceof AgentError) {
          return this.preRefusal(input.attemptId, error.message);
        }
        return this.submitError(input.attemptId, error);
      }
    }

    return this.handleTaskReply(
      {
        kind: "provider",
        runId: input.runId,
        operationId: op.operationId,
        attemptId: input.attemptId,
        requestIdentity: input.requestIdentity,
        providerTaskId: null,
        accountBinding: op.model,
      },
      op,
      effectiveQuote,
      reply,
      "submit",
    );
  }

  private submitError(attemptId: string, error: unknown): ExecutionObservation {
    // 仅当侧车明确证明尚未点击生成（notSubmitted=true 或明确的 4xx 提交前门控且非 409 冲突）才结清 0 元拒绝。
    if (error instanceof FlowSidecarHttpError) {
      const isProvenPreSubmit = error.notSubmitted === true
        || (error.notSubmitted !== false
          && [400, 401, 403, 422].includes(error.status)
          && (error.state === "auth_required" || (error.code !== null && PRE_SUBMIT_GATE_CODES.has(error.code))));
      if (isProvenPreSubmit) {
        if (error.code === "CAPABILITY_UNAVAILABLE" && error.notSubmitted === true) {
          if (error.capabilityHint === "first_frame_slot_unavailable") {
            return this.preRefusal(
              attemptId,
              "当前页面只能把图片作为外观参考，不能固定第一帧。尚未生成。可在对话中说‘改用参考图’。",
            );
          }
          return this.preRefusal(attemptId,
            "Flow 网页暂时无法按这组设置制作，尚未发起生成。可以在对话里要求重新核价，确认新提案后再制作。");
        }
        return this.preRefusal(attemptId, `Flow 云端浏览器未发起生成：${error.message}`);
      }
      return this.observations.unstableUnknown(
        attemptId,
        null,
        `Flow 提交回执未确认（${error.message}）；已按原任务号保留，后续只读查询不重发提交。`,
      );
    }
    // 连接断开、超时、5xx 或半截响应：POST 可能已送达网页，绝不自动重试 POST！
    return this.observations.unstableUnknown(
      attemptId,
      null,
      "Flow 生成请求已发出但连接中断或超时，结果尚未核实；按防双扣策略绝不自动补发，后续仅通过原任务号查询恢复。",
    );
  }

  async query(query: RecoveryQuery): Promise<ExecutionObservation> {
    if (query.kind !== "provider") return this.observations.stableUnknown(query.attemptId, "查询类型与 Flow 通道不匹配。");
    const receipt = attemptOutput(this.db, query.attemptId);
    const effectiveTaskId = query.providerTaskId ?? receipt?.provider_task_id ?? null;
    if (receipt?.blob_id && receipt.digest) {
      try {
        const run = runRow(this.db, query.runId);
        const blob = this.blobs.get(run.owner_id, receipt.blob_id);
        if (blob.digest === receipt.digest) {
          this.blobs.verify(blob);
          return {
            ...this.observations.deterministicSucceeded(
              query.attemptId,
              effectiveTaskId,
              blob.id,
              blob.digest,
              blob.mime_type as "video/mp4" | "video/webm" | "audio/mpeg" | "audio/wav",
            ),
            ...completedUsage(this.db, query.attemptId),
          };
        }
      } catch (error) {
        // 成品已归档或物理文件缺失时回退到只读查询下载
        if (!(error instanceof AgentError)) throw error;
      }
    }
    if (receipt?.exit_kind === "failed") {
      return {
        ...this.observations.deterministic(query.attemptId, "failed", effectiveTaskId, receipt.detail ?? "已取得的输出不满足冻结参数。"),
        ...completedUsage(this.db, query.attemptId),
      };
    }

    const resolved = this.resolveBinding(query.accountBinding);
    if (!resolved) {
      return this.observations.stableUnknown(query.attemptId, "Flow 绑定配置已变化；保留原任务身份，不会重新提交。", effectiveTaskId);
    }
    const op = this.readOperationSpec(query.runId, query.operationId);
    const quote = this.executionQuote(op, query.attemptId);
    if (!quote) {
      return this.observations.stableUnknown(query.attemptId, "冻结操作缺少 Flow 报价元数据，无法继续核对；不会重新提交。", effectiveTaskId);
    }

    let reply: FlowTaskReply;
    try {
      reply = await this.options.client.getTask(query.attemptId, quote.channel);
    } catch (error) {
      if (error instanceof FlowSidecarHttpError) {
        if (error.status === 404) {
          const obs = this.observations.stableUnknown(
            query.attemptId,
            "Flow 云端浏览器侧车未查到该原任务记录，无法证明是否已提交；按防双扣策略保持未知，绝不自动重发。",
            effectiveTaskId,
          );
          return effectiveTaskId === null ? { ...obs, recoveryExhausted: true } : obs;
        }
        if (error.state === "auth_required" || error.status === 401 || error.status === 403) {
          return this.observations.stableUnknown(
            query.attemptId,
            `Flow 云端浏览器需要重新核查 Google 账号（${error.message}）；未补发生成，完成登录后可继续查询原任务。`,
            effectiveTaskId,
          );
        }
      }
      return this.observations.unstableUnknown(
        query.attemptId,
        effectiveTaskId,
        `查询 Flow 原任务暂时失败（${error instanceof FlowSidecarHttpError ? error.message : "UDS 连接或响应未完成"}）；保留原任务身份继续核对。`,
      );
    }

    return this.handleTaskReply({ ...query, providerTaskId: effectiveTaskId }, op, quote, reply, "query");
  }

  async cancel(query: RecoveryQuery): Promise<ExecutionObservation> {
    if (query.kind !== "provider") return this.observations.stableUnknown(query.attemptId, "取消类型与 Flow 通道不匹配。");
    const receipt = attemptOutput(this.db, query.attemptId);
    const effectiveTaskId = query.providerTaskId ?? receipt?.provider_task_id ?? null;
    if (receipt?.blob_id && receipt.digest) return this.query(query);

    const resolved = this.resolveBinding(query.accountBinding);
    if (!resolved) {
      return this.observations.stableUnknown(query.attemptId, "Flow 绑定配置已变化，无法安全取消；不会重新提交。", effectiveTaskId);
    }
    const op = this.readOperationSpec(query.runId, query.operationId);
    const quote = this.executionQuote(op, query.attemptId);
    if (!quote) {
      return this.observations.stableUnknown(query.attemptId, "冻结操作缺少 Flow 报价元数据，无法执行取消；不会重新提交。", effectiveTaskId);
    }

    let reply: FlowTaskReply;
    try {
      reply = await this.options.client.cancelTask(query.attemptId);
    } catch (error) {
      if (error instanceof FlowSidecarHttpError && error.status === 404) {
        const obs = this.observations.stableUnknown(
          query.attemptId,
          "Flow 侧车未查到该任务记录，无法确认是否已扣费或取消；按防双扣策略保持未知，不补发。",
          effectiveTaskId,
        );
        return effectiveTaskId === null ? { ...obs, recoveryExhausted: true } : obs;
      }
      return this.observations.unstableUnknown(
        query.attemptId,
        effectiveTaskId,
        `取消 Flow 任务暂时失败（${error instanceof FlowSidecarHttpError ? error.message : "UDS 连接中断"}）；已停止后续步骤，继续核对原任务。`,
      );
    }

    return this.handleTaskReply({ ...query, providerTaskId: effectiveTaskId }, op, quote, reply, "cancel");
  }

  private clearOverlappedAttemptBalance(attemptId: string): void {
    // json_patch 不会移除已有键；一旦确认同池交叠，仅清除遗留的单笔差额与推算花费，保留原始余额观测。
    this.db.prepare(
      `UPDATE production_attempts
       SET usage_json = json_remove(
         usage_json,
         '$.observedBalanceDelta',
         '$.creditsSpent',
         '$.flow.creditsSpent'
       )
       WHERE id = ? AND usage_json IS NOT NULL`,
    ).run(attemptId);
  }

  private async handleTaskReply(
    query: ProviderRecoveryQuery,
    op: Extract<OperationSpec, { kind: "video" | "music" }>,
    quote: ExternalMembershipQuote,
    reply: FlowTaskReply,
    source: "submit" | "query" | "cancel",
  ): Promise<ExecutionObservation> {
    const expectedChannel: FlowChannel = op.kind === "video" ? "flow_video" : "flow_music";
    const expectedUnit = expectedUnitForChannel(expectedChannel);
    if (reply.channel !== expectedChannel || reply.unit !== expectedUnit) {
      return this.observations.stableUnknown(
        query.attemptId,
        "Flow 侧车返回了与冻结渠道/积分单位不一致的任务响应；拒绝混淆结算，保持未知。",
        query.providerTaskId,
      );
    }
    const replyTaskId = parseOpaqueId(reply.taskId);
    const taskId = replyTaskId ?? query.providerTaskId ?? null;
    if (op.kind === "video" && query.providerTaskId && taskId !== query.providerTaskId) {
      return this.observations.stableUnknown(query.attemptId, "Flow 视频任务号与原回执不一致，保留原任务继续核对。", query.providerTaskId);
    }
    const balanceOverlap = reply.balanceOverlap === true;
    const partialUsage = flowUsageFrom(expectedChannel, quote, reply, isFlowCreditHdAuthorized(op));

    if (reply.state === "queued" || reply.state === "submitted") {
      if (taskId || balanceOverlap) {
        this.db.transaction(() => {
          if (taskId) {
            recordAttemptOutput(this.db, this.clock(), query.attemptId, { providerTaskId: taskId });
          }
          if (balanceOverlap) {
            this.clearOverlappedAttemptBalance(query.attemptId);
          }
        })();
      }
      // 仅本次新观测（非取消）、flow_video、submitted、真实同一 taskId 且无错误冲突时透传阶段信号；不入库、不沿用旧标记。
      const sameVerifiedTaskId = replyTaskId !== undefined
        && (query.providerTaskId === null || replyTaskId === query.providerTaskId);
      const flowVideoStage = source !== "cancel" && sameVerifiedTaskId && reply.notSubmitted !== true
        ? parseFlowVideoStage(reply.flowVideoStage, expectedChannel, reply.state, replyTaskId, reply.code)
        : undefined;
      return {
        observationId: `obs-${digestOf({ attemptId: query.attemptId, scope: `flow-${reply.state}`, taskId, at: this.clock() }).slice(0, 24)}`,
        attemptId: query.attemptId,
        state: "running",
        providerTaskId: taskId,
        blob: null,
        observedAt: this.clock(),
        message: flowVideoStage === "download_pending"
          ? "Flow 视频已生成，正在等待导出并下载成品。"
          : reply.state === "queued"
            ? "Flow 云端浏览器任务排队中。"
            : "Flow 云端浏览器正在生成。",
        billing: null,
        ...(flowVideoStage !== undefined ? { flowVideoStage } : {}),
      };
    }

    const codeDetail = reply.code ? `${FLOW_CODE_MESSAGES[reply.code]}（${reply.code}）` : null;

    if (reply.state === "auth_required") {
      if (balanceOverlap) this.clearOverlappedAttemptBalance(query.attemptId);
      const msg = `${codeDetail ?? FLOW_CODE_MESSAGES.AUTH_REQUIRED}；未自动重试，完成登录后可重新核价或查询原任务。`;
      if (reply.notSubmitted === true) return this.preRefusal(query.attemptId, msg);
      return this.observations.stableUnknown(query.attemptId, msg, taskId);
    }

    if (reply.state === "unknown") {
      if (balanceOverlap) this.clearOverlappedAttemptBalance(query.attemptId);
      return this.observations.unstableUnknown(
        query.attemptId,
        taskId,
        reply.code === "MEDIA_UNAVAILABLE" ? "Flow 暂时还取不到成品，正在查询原任务。可以继续聊天，无需重新生成。"
          : codeDetail ? `Flow 任务结果尚未核实（${codeDetail}）；保留原任务号继续查询，绝不重新提交。` : "Flow 任务结果尚未核实；保留原任务号继续查询，绝不重新提交。",
      );
    }

    if (reply.state === "cancelled") {
      this.db.transaction(() => {
        recordAttemptOutput(this.db, this.clock(), query.attemptId, {
          ...(taskId ? { providerTaskId: taskId } : {}),
          usage: partialUsage,
        });
        if (balanceOverlap) this.clearOverlappedAttemptBalance(query.attemptId);
      })();
      const obs = {
        ...this.observations.deterministic(query.attemptId, "cancelled", taskId, codeDetail ? `Flow 任务已停止（${codeDetail}）。` : "Flow 任务已安全取消。"),
        usage: partialUsage,
      };
      return reply.notSubmitted === true ? withZeroCostBilling(obs) : obs;
    }

    if (reply.state === "failed") {
      const detail = codeDetail ? `Flow 任务未完成：${codeDetail}。` : "Flow 任务失败，官方页面未返回可交付成品。";
      if (reply.notSubmitted === true) {
        if (balanceOverlap) this.clearOverlappedAttemptBalance(query.attemptId);
        return this.preRefusal(query.attemptId, detail);
      }
      this.db.transaction(() => {
        recordAttemptOutput(this.db, this.clock(), query.attemptId, {
          ...(taskId ? { providerTaskId: taskId } : {}),
          usage: partialUsage,
        });
        if (balanceOverlap) this.clearOverlappedAttemptBalance(query.attemptId);
      })();
      return {
        ...this.observations.deterministic(query.attemptId, "failed", taskId, detail),
        usage: partialUsage,
      };
    }

    // state === "succeeded": 从 UDS 流式取回媒体、全量 SHA-256 校验、本地实解码验收后再登记 ProductionBlobs。
    return this.settleMedia({ ...query, providerTaskId: taskId }, op, quote, reply);
  }

  private async settleMedia(
    query: ProviderRecoveryQuery,
    op: Extract<OperationSpec, { kind: "video" | "music" }>,
    quote: ExternalMembershipQuote,
    reply: FlowTaskReply,
  ): Promise<ExecutionObservation> {
    const attemptDir = path.join(this.options.workRoot, query.attemptId);
    const expectedChannel: FlowChannel = op.kind === "video" ? "flow_video" : "flow_music";
    const balanceOverlap = reply.balanceOverlap === true;
    const partialUsage = flowUsageFrom(expectedChannel, quote, reply, isFlowCreditHdAuthorized(op));
    const failNonCompliant = (reason: string): ExecutionObservation =>
      this.db.transaction(() => {
        const obs = this.observations.nonCompliant(query.attemptId, query.providerTaskId, reason);
        recordAttemptOutput(this.db, this.clock(), query.attemptId, {
          ...(query.providerTaskId ? { providerTaskId: query.providerTaskId } : {}),
          usage: partialUsage,
        });
        if (balanceOverlap) this.clearOverlappedAttemptBalance(query.attemptId);
        return { ...obs, usage: partialUsage };
      }).immediate();
    return withAttemptFiles(this.db, this.options.workRoot, query.attemptId, async () => {
      // 崩溃恢复或探测重试时优先复用 attemptDir 下 SHA-256 与回执一致的完整下载文件，避免重复拉流。
      let downloaded: FlowDownloadedMedia | null = null;
      if (reply.mediaSha256) {
        const expectedSha = reply.mediaSha256.toLowerCase();
        const candidates: readonly { ext: string; contentType: string }[] = op.kind === "video"
          ? [{ ext: ".mp4", contentType: "video/mp4" }, { ext: ".webm", contentType: "video/webm" }]
          : [{ ext: ".wav", contentType: "audio/wav" }, { ext: ".mp3", contentType: "audio/mpeg" }];
        for (const candidate of candidates) {
          const filePath = path.join(attemptDir, `download${candidate.ext}`);
          if (!existsSync(filePath)) continue;
          const prepared = await this.blobs.prepareFile(filePath);
          if (prepared.sizeBytes > 0 && prepared.digest === expectedSha) {
            downloaded = {
              finalFile: filePath,
              sha256: prepared.digest,
              contentType: reply.contentType ?? candidate.contentType,
              sizeBytes: prepared.sizeBytes,
            };
            break;
          }
        }
      }
      if (!downloaded) {
        try {
          downloaded = await this.options.client.downloadMedia(query.attemptId, attemptDir, reply.mediaSha256 ?? null);
        } catch (error) {
          if (error instanceof NonCompliantOutput) {
            return failNonCompliant(error.message);
          }
          if (error instanceof FlowSidecarHttpError && error.status === 500 && error.code === "MEDIA_UNAVAILABLE") {
            return this.observations.stableUnknown(
              query.attemptId,
              `Flow 任务已完成，但侧车成品媒体不可取回（${error.message}）；已停止高频重试并保留原任务身份待核查，绝不重新生成。`,
              query.providerTaskId,
            );
          }
          return this.observations.unstableUnknown(
            query.attemptId,
            query.providerTaskId,
            `Flow 任务已完成，但媒体流取回暂时失败（${error instanceof FlowSidecarHttpError ? error.message : "UDS 传输中断"}）；保留原任务身份继续核对，不重新生成。`,
          );
        }
      }

      if (!existsSync(downloaded.finalFile)) {
        return this.observations.unstableUnknown(query.attemptId, query.providerTaskId, "已下载的 Flow 媒体文件缺失，稍后重试取回。");
      }

      let mimeType: "video/mp4" | "video/webm" | "audio/mpeg" | "audio/wav";
      let durationMs: number;
      let stripSound = false;
      let sourceVideoDurationMs: number | null = null;
      let usageMediaFacts: { durationMs: number; width?: number; height?: number; resolution?: string };

      try {
        if (op.kind === "video") {
          if (hasFlowSourceVideo(op.parameters)) {
            sourceVideoDurationMs = await this.resolveSourceVideoDurationMs(query.runId, op);
          }
          const facts = await probeVideoFile(downloaded.finalFile);
          const { aspectRatio, resolution } = op.parameters;
          // 生成规格仍为原生 720p。仅 Omni 原任务可交付官方高清文件，编码尺寸和显示方向须同时匹配。
          const [landscapeWidth, landscapeHeight] = aspectRatio === "9:16" ? [facts.height, facts.width] : [facts.width, facts.height];
          const native = landscapeWidth === 1280 && landscapeHeight === 720;
          const hd = landscapeWidth === 1920 && landscapeHeight === 1080
            && op.model.providerId === "flow-browser" && op.model.modelId === "omni-flash-1.2"
            && canonicalJson(query.accountBinding) === canonicalJson(op.model) && reply.attemptId === query.attemptId;
          if (!(native || hd) || resolution.toLowerCase() !== "720p" || (aspectRatio !== "16:9" && aspectRatio !== "9:16")
            || (facts.displayWidth ?? facts.width) !== facts.width || (facts.displayHeight ?? facts.height) !== facts.height) {
            return failNonCompliant(
              `输出尺寸或显示方向与冻结规格 ${resolution} ${aspectRatio} 不符（编码尺寸 ${facts.width}×${facts.height}）。`);
          }
          const durationIssue = validateFlowVideoOutputDuration(facts, op, sourceVideoDurationMs);
          if (durationIssue) return failNonCompliant(durationIssue);
          stripSound = op.parameters.audioMode === "none" && facts.hasAudio;
          if (op.parameters.audioMode === "native") {
            const audioIssue = audioModeMismatch(facts, "native");
            if (audioIssue) return failNonCompliant(audioIssue);
          }
          if (facts.mimeType === "video/quicktime") return failNonCompliant("Flow 返回了非约定的 MOV 容器。");
          mimeType = facts.mimeType;
          durationMs = facts.durationMs;
          usageMediaFacts = {
            durationMs: facts.durationMs,
            width: facts.width,
            height: facts.height,
            resolution: hd ? "1080p" : "720p",
          };
        } else {
          const facts = await probeAudioOutputFile(downloaded.finalFile);
          const expectedMime = op.parameters.format === "wav" ? "audio/wav" : "audio/mpeg";
          if (facts.mimeType !== expectedMime) {
            return failNonCompliant(
              `冻结音乐格式为 ${op.parameters.format.toUpperCase()}，但实际音频为 ${facts.mimeType}。`,
            );
          }
          mimeType = facts.mimeType;
          durationMs = facts.durationMs;
          usageMediaFacts = { durationMs: facts.durationMs };
        }
      } catch (error) {
        if (error instanceof InvalidVideoFile || error instanceof InvalidAudioOutput) {
          return failNonCompliant(error.message);
        }
        return this.observations.unstableUnknown(query.attemptId, query.providerTaskId, "本地媒体探测暂时失败，保留已取回文件继续核对。");
      }

      const prepared = await this.blobs.prepareFile(downloaded.finalFile);
      if (prepared.digest !== downloaded.sha256) {
        return failNonCompliant("落盘文件全量 SHA-256 复验不一致。");
      }

      const usage = flowUsageFrom(expectedChannel, quote, reply, isFlowCreditHdAuthorized(op), usageMediaFacts);
      type SettledExtraCandidate = {
        ordinal: number;
        prepared: typeof prepared;
        mimeType: "video/mp4" | "video/webm" | "audio/mpeg" | "audio/wav";
        durationMs: number;
      };
      const settleExtras = async (stagingDir?: string): Promise<SettledExtraCandidate[]> => {
        const items = reply.additionalMedia ?? [];
        if (items.length === 0) return [];
        const settled: SettledExtraCandidate[] = [];
        const seenOrdinals = new Set<number>();
        for (const item of items) {
          if (!Number.isInteger(item.ordinal) || item.ordinal < 2 || item.ordinal > 8 || seenOrdinals.has(item.ordinal)) {
            continue;
          }
          const mediaIndex = item.mediaIndex ?? (item.ordinal - 1);
          if (!Number.isInteger(mediaIndex) || mediaIndex < 1 || mediaIndex > 7) continue;
          seenOrdinals.add(item.ordinal);
          try {
            let candDownloaded: FlowDownloadedMedia | null = null;
            if (item.mediaSha256) {
              const expectedSha = item.mediaSha256.toLowerCase();
              const exts: readonly { ext: string; contentType: string }[] = op.kind === "video"
                ? [{ ext: ".mp4", contentType: "video/mp4" }, { ext: ".webm", contentType: "video/webm" }]
                : [{ ext: ".wav", contentType: "audio/wav" }, { ext: ".mp3", contentType: "audio/mpeg" }];
              for (const candidate of exts) {
                const filePath = path.join(attemptDir, `download-cand-${mediaIndex}${candidate.ext}`);
                if (!existsSync(filePath)) continue;
                const cached = await this.blobs.prepareFile(filePath);
                if (cached.sizeBytes > 0 && cached.digest === expectedSha) {
                  candDownloaded = {
                    finalFile: filePath,
                    sha256: cached.digest,
                    contentType: item.contentType ?? candidate.contentType,
                    sizeBytes: cached.sizeBytes,
                  };
                  break;
                }
              }
            }
            if (!candDownloaded) {
              candDownloaded = await this.options.client.downloadMedia(
                query.attemptId,
                attemptDir,
                item.mediaSha256 ?? null,
                mediaIndex,
              );
            }
            if (!existsSync(candDownloaded.finalFile)) continue;
            let candMime: "video/mp4" | "video/webm" | "audio/mpeg" | "audio/wav";
            let candDurationMs: number;
            let candNeedStrip = false;
            let candWidth: number | undefined;
            let candHeight: number | undefined;
            if (op.kind === "video") {
              const facts = await probeVideoFile(candDownloaded.finalFile);
              const { aspectRatio, resolution } = op.parameters;
              const [landscapeWidth, landscapeHeight] = aspectRatio === "9:16" ? [facts.height, facts.width] : [facts.width, facts.height];
              const native = landscapeWidth === 1280 && landscapeHeight === 720;
              const hd = landscapeWidth === 1920 && landscapeHeight === 1080
                && op.model.providerId === "flow-browser" && op.model.modelId === "omni-flash-1.2"
                && canonicalJson(query.accountBinding) === canonicalJson(op.model) && reply.attemptId === query.attemptId;
              if (
                !(native || hd)
                || resolution.toLowerCase() !== "720p"
                || (aspectRatio !== "16:9" && aspectRatio !== "9:16")
                || (facts.displayWidth ?? facts.width) !== facts.width
                || (facts.displayHeight ?? facts.height) !== facts.height
                || facts.mimeType === "video/quicktime"
              ) {
                continue;
              }
              if (validateFlowVideoOutputDuration(facts, op, sourceVideoDurationMs)) continue;
              if (op.parameters.audioMode === "native" && audioModeMismatch(facts, "native")) continue;
              candNeedStrip = op.parameters.audioMode === "none" && facts.hasAudio;
              candMime = facts.mimeType;
              candDurationMs = facts.durationMs;
              candWidth = facts.width;
              candHeight = facts.height;
            } else {
              const facts = await probeAudioOutputFile(candDownloaded.finalFile);
              const expectedMime = op.parameters.format === "wav" ? "audio/wav" : "audio/mpeg";
              if (facts.mimeType !== expectedMime) continue;
              candMime = facts.mimeType;
              candDurationMs = facts.durationMs;
            }
            const candPrepared = await this.blobs.prepareFile(candDownloaded.finalFile);
            if (candPrepared.digest !== candDownloaded.sha256) continue;
            if (candNeedStrip && op.kind === "video" && stagingDir) {
              const target = path.join(stagingDir, `silent-cand-${mediaIndex}${candMime === "video/webm" ? ".webm" : ".mp4"}`);
              const silent = await copySilentVideo(candPrepared.file, target);
              if (
                audioModeMismatch(silent, "none")
                || validateFlowVideoOutputDuration(silent, op, sourceVideoDurationMs)
                || silent.mimeType !== candMime
                || silent.width !== candWidth
                || silent.height !== candHeight
                || (silent.displayWidth ?? silent.width) !== silent.width
                || (silent.displayHeight ?? silent.height) !== silent.height
              ) {
                continue;
              }
              settled.push({
                ordinal: item.ordinal,
                prepared: await this.blobs.prepareFile(target),
                mimeType: candMime,
                durationMs: silent.durationMs,
              });
            } else {
              settled.push({
                ordinal: item.ordinal,
                prepared: candPrepared,
                mimeType: candMime,
                durationMs: candDurationMs,
              });
            }
          } catch (error) {
            process.emitWarning(
              `flow-browser 同批额外候选 #${item.ordinal}（attempt ${query.attemptId}）验收或入库跳过: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        return settled;
      };

      const commitOutput = (
        file: typeof prepared,
        outputDuration: number,
        settledExtras: readonly SettledExtraCandidate[],
      ): ExecutionObservation => {
        const run = runRow(this.db, query.runId);
        const now = this.clock();
        const blob = this.blobs.withRegistration(run.owner_id, run.conversation_id, register => {
          const stored = register(file, mimeType, outputDuration);
          const additionalRecords: AttemptAdditionalOutputRecord[] = [];
          const seenBlobIds = new Set<string>([stored.id]);
          for (const extra of settledExtras) {
            const extraStored = register(extra.prepared, extra.mimeType, extra.durationMs);
            if (seenBlobIds.has(extraStored.id)) continue;
            seenBlobIds.add(extraStored.id);
            additionalRecords.push({
              blobId: extraStored.id,
              digest: extraStored.digest,
              mimeType: extraStored.mime_type,
              durationMs: extraStored.duration_ms,
              ordinal: extra.ordinal,
            });
          }
          const existingDetail = attemptOutput(this.db, query.attemptId)?.detail ?? null;
          const mergedDetail = additionalRecords.length > 0
            ? mergeAttemptAdditionalOutputsDetail(existingDetail, additionalRecords)
            : undefined;
          recordAttemptOutput(this.db, now, query.attemptId, {
            ...(query.providerTaskId ? { providerTaskId: query.providerTaskId } : {}),
            blobId: stored.id,
            digest: stored.digest,
            usage,
            ...(mergedDetail !== undefined ? { detail: mergedDetail } : {}),
          });
          if (existingDetail !== null && mergedDetail !== undefined && mergedDetail !== existingDetail) {
            this.db.prepare("UPDATE production_attempt_outputs SET detail = ?, updated_at = ? WHERE attempt_id = ?")
              .run(mergedDetail, now, query.attemptId);
          }
          if (balanceOverlap) this.clearOverlappedAttemptBalance(query.attemptId);
          return stored;
        });
        return {
          ...this.observations.deterministicSucceeded(
            query.attemptId,
            query.providerTaskId,
            blob.id,
            blob.digest,
            mimeType,
            op.kind === "music" ? "Flow Music 音乐已全量校验并解码入库。" : "Flow 视频已全量校验并探测入库。",
          ),
          usage,
        };
      };
      const hasExtras = Boolean(reply.additionalMedia?.length);
      if ((!stripSound || op.kind !== "video") && !(hasExtras && op.kind === "video" && op.parameters.audioMode === "none")) {
        const settledExtras = hasExtras ? await settleExtras() : [];
        return commitOutput(prepared, durationMs, settledExtras);
      }

      // 会员网页可能始终返回带声音的文件。原始回执与用量不变，主输出与同批额外候选均按冻结要求单独验收、登记。
      return this.blobs.withStagingDirectory(async directory => {
        let primaryFile = prepared;
        let primaryDuration = durationMs;
        if (stripSound && op.kind === "video") {
          const target = path.join(directory, mimeType === "video/webm" ? "silent.webm" : "silent.mp4");
          let silent;
          try {
            silent = await copySilentVideo(prepared.file, target);
          } catch (error) {
            if (error instanceof InvalidVideoFile) return failNonCompliant(error.message);
            return this.observations.unstableUnknown(query.attemptId, query.providerTaskId,
              "本地无声封装暂未完成，将用已下载文件继续处理，不重复生成。");
          }
          const audioIssue = audioModeMismatch(silent, "none");
          if (audioIssue) return failNonCompliant(audioIssue);
          const durationIssue = validateFlowVideoOutputDuration(silent, op, sourceVideoDurationMs);
          if (durationIssue) return failNonCompliant(durationIssue);
          if (silent.mimeType !== mimeType || silent.width !== usageMediaFacts.width || silent.height !== usageMediaFacts.height
              || (silent.displayWidth ?? silent.width) !== silent.width || (silent.displayHeight ?? silent.height) !== silent.height)
            return failNonCompliant("无声封装后的画面规格与原片不符。");
          primaryFile = await this.blobs.prepareFile(target);
          primaryDuration = silent.durationMs;
        }
        const settledExtras = hasExtras ? await settleExtras(directory) : [];
        return commitOutput(primaryFile, primaryDuration, settledExtras);
      });
    });
  }

  private async resolveSourceVideoDurationMs(
    runId: string,
    op: Extract<OperationSpec, { kind: "video" }>,
  ): Promise<number> {
    const run = runRow(this.db, runId);
    const scope = { ownerId: run.owner_id, conversationId: run.conversation_id };
    const ref = op.inputs[0];
    if (!ref) throw new InvalidVideoFile("冻结的源视频输入槽缺失，无法核对成片时长。");
    const resolved = resolveFlowMediaBlob(this.db, ref, scope);
    try {
      const blob = this.blobs.get(scope.ownerId, resolved.blobId);
      const facts = await probeVideoFile(this.blobs.filePath(blob.digest));
      if (Math.max(facts.videoDurationMs, facts.durationMs) > FLOW_MAX_SOURCE_VIDEO_MS) {
        throw new InvalidVideoFile("冻结的源视频超过 15.1 秒上限，无法核对成片时长。");
      }
      return facts.videoDurationMs;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const missingFile = error instanceof AgentError || code === "ENOENT";
      if (
        missingFile
        && resolved.durationMs !== null
        && Number.isFinite(resolved.durationMs)
        && resolved.durationMs > 0
        && resolved.durationMs <= FLOW_MAX_SOURCE_VIDEO_MS
      ) {
        return resolved.durationMs;
      }
      if (error instanceof InvalidVideoFile) throw error;
      if (missingFile) throw new InvalidVideoFile("无法核实源视频实际时长，不能验收编辑或延伸成品。");
      throw error;
    }
  }

  private preRefusal(attemptId: string, message: string): ExecutionObservation {
    return withZeroCostBilling(this.observations.deterministic(attemptId, "failed", null, message));
  }
}
