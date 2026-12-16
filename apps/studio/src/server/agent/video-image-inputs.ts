import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import type {
  ExecutionInput,
  MarkdownContent,
  OperationRequest,
  VideoParameters,
} from "../../shared/agent/generated/contracts.js";
import { markdownFullText } from "../../shared/agent/markdown.js";
import type { CatalogValidationContext, TrustedOperationInput } from "./artifact-store.js";
import type { AgentDatabase } from "./db.js";
import { AgentError } from "./errors.js";
import { probeImageFile } from "./media-probe.js";
import type { ProductionBlobs } from "./production-blobs.js";
import { runRow } from "./production-store.js";

type VideoOp = Extract<OperationRequest, { kind: "video" }>;
type ImageRole = "first_frame" | "last_frame" | "reference_image";
type Slot = { slot: number; role: ImageRole };

export const FLOW_MAX_IMAGE_RAW_BYTES = 40 * 1024 * 1024;
export const FLOW_MAX_UDS_BODY_BYTES = 64 * 1024 * 1024;
export const FLOW_MAX_UDS_METADATA_BYTES = 256 * 1024;
export const FLOW_MAX_SOURCE_VIDEO_MS = 15_100;
export const FLOW_EDIT_DURATION_TOLERANCE_MS = 250;
export const FLOW_EXTEND_MAX_OUTPUT_MS = 30_250;

/**
 * Flow 源视频编辑/延伸的统一源片秒数换算：
 * 源片实测时长须在 (0, 15100ms] 内，按四舍五入并夹至整数 1..15 秒。
 */
export function flowSourceVideoSeconds(sourceDurationMs: number): number {
  if (!Number.isFinite(sourceDurationMs) || sourceDurationMs <= 0) {
    throw new AgentError("INVALID_INPUT", "无法核实源视频时长，请使用已探测的 MP4 视频。");
  }
  if (sourceDurationMs > FLOW_MAX_SOURCE_VIDEO_MS) {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 源视频编辑或延伸当前仅支持不超过 15.1 秒的单条 MP4 视频。");
  }
  return Math.min(15, Math.max(1, Math.round(sourceDurationMs / 1000)));
}

/** 读取已通过 validateFlowSourceVideo 校验的源片实测时长（优先本地 ffprobe 视频轨时长，退回数据库实测时长）。 */
export function resolvedFlowSourceDurationMs(
  op: VideoOp,
  facts?: TrustedOperationInput[],
  context?: CatalogValidationContext,
): number | null {
  if (!hasFlowSourceVideo(op.parameters) || !facts) return null;
  const videoFact = facts[0];
  const media =
    videoFact?.kind === "blob"
      ? videoFact
      : videoFact?.kind === "artifact_revision" && videoFact.content.format === "media"
        ? videoFact.content
        : undefined;
  if (!media) return null;
  const probe = context?.renderFileProbes?.get(media.blobId);
  if (probe?.ok && probe.kind === "video") return probe.videoDurationMs;
  return media.durationMs !== undefined && media.durationMs !== null ? media.durationMs : null;
}

const profiles = {
  ark: {
    minSide: 300,
    maxSide: 6000,
    maxAspect: 2.5,
    maxBytes: 30_000_000 - 1,
    totalRawBytes: null as number | null,
    refs: 30,
    lastOnly: false,
    bodyLimit: 64_000_000,
  },
  minimax: {
    minSide: 256,
    maxSide: 5760,
    maxAspect: 2.5,
    maxBytes: 30_000_000,
    totalRawBytes: null as number | null,
    refs: 9,
    lastOnly: true,
    bodyLimit: 64_000_000,
  },
  wan: { minSide: 240, maxSide: 8000, maxAspect: 8, maxBytes: 20_000_000, totalRawBytes: null as number | null, refs: 10, lastOnly: false, bodyLimit: null },
  colab: { minSide: 256, maxSide: 6000, maxAspect: 2.5, maxBytes: 30_000_000, totalRawBytes: null as number | null, refs: 0, lastOnly: false, bodyLimit: null },
  flow: {
    minSide: 1,
    maxSide: 16384,
    maxAspect: 16,
    maxBytes: FLOW_MAX_IMAGE_RAW_BYTES,
    totalRawBytes: FLOW_MAX_IMAGE_RAW_BYTES,
    refs: 3,
    lastOnly: false,
    bodyLimit: FLOW_MAX_UDS_BODY_BYTES,
  },
} as const;
const supported = new Map<string, keyof typeof profiles>([
  ["doubao-seedance-2-5-260628", "ark"],
  ["MiniMax-H3", "minimax"],
  ["MiniMax-H3-Max", "minimax"],
  ["wan3.0-video", "wan"],
  ["wan3.0-video-prime", "wan"],
  ["Lightricks/LTX-2.5-distilled", "colab"],
  ["omni-flash-1.2", "flow"],
]);
export function videoImageFeatures(model: string): string[] {
  const provider = supported.get(model);
  if (!provider) return [];
  if (provider === "colab") return ["i2v"];
  return ["i2v", "first-last-frame", "subject-ref"];
}
export function videoImageSlots(p: VideoParameters): Slot[] {
  const slots: Slot[] = [];
  if (p.firstFrameSlot !== undefined) slots.push({ slot: p.firstFrameSlot, role: "first_frame" });
  if (p.lastFrameSlot !== undefined) slots.push({ slot: p.lastFrameSlot, role: "last_frame" });
  for (const slot of p.referenceImageSlots ?? []) slots.push({ slot, role: "reference_image" });
  return slots;
}
export function hasFlowSourceVideo(p: Pick<VideoParameters, "sourceVideoSlot" | "videoMode">): boolean {
  return p.sourceVideoSlot !== undefined || p.videoMode !== undefined;
}
export function videoSourceSlot(p: Pick<VideoParameters, "sourceVideoSlot">): number | null {
  return p.sourceVideoSlot !== undefined ? p.sourceVideoSlot : null;
}

/** 这类输入图片决定输出画幅（方舟首帧、MiniMax 首尾帧）：图片必须就是视频的冻结画幅。 */
const decidesOutputRatio = (key: keyof typeof profiles, role: ImageRole): boolean =>
  (key === "minimax" && role !== "reference_image") || (key === "ark" && role === "first_frame");

function verifyImage(
  model: string,
  p: VideoParameters,
  role: ImageRole,
  facts: { width: number; height: number; sizeBytes: number },
): void {
  const key = supported.get(model);
  if (!key) throw new AgentError("CAPABILITY_UNAVAILABLE", "该视频型号不支持参考图。");
  const profile = profiles[key],
    { width, height, sizeBytes } = facts;
  if (key === "flow") {
    if (sizeBytes > profile.maxBytes) {
      throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 参考图合计原始大小不能超过 40 MiB，请缩小图片。");
    }
    if (
      Math.min(width, height) < profile.minSide ||
      Math.max(width, height) > profile.maxSide ||
      Math.max(width / height, height / width) > profile.maxAspect
    ) {
      throw new AgentError(
        "CAPABILITY_UNAVAILABLE",
        `Flow 参考图尺寸超出限制（单边上限 ${profile.maxSide} 像素，长宽比上限 ${profile.maxAspect}）。`,
      );
    }
    return;
  }
  if (
    Math.min(width, height) < profile.minSide ||
    Math.max(width, height) > profile.maxSide ||
    Math.max(width / height, height / width) > profile.maxAspect ||
    sizeBytes > profile.maxBytes
  ) {
    throw new AgentError(
      "CAPABILITY_UNAVAILABLE",
      `该型号要求参考图每边在 ${profile.minSide}–${profile.maxSide} 像素内，长宽比最多 ${profile.maxAspect}，单图上限 ${Math.ceil(profile.maxBytes / 1000000)} MB。`,
    );
  }
  if (decidesOutputRatio(key, role)) {
    const [a, b] = p.aspectRatio.split(":").map(Number) as [number, number];
    if (Math.abs(width * b - height * a) > Math.max(a, b))
      throw new AgentError("CAPABILITY_UNAVAILABLE", "该型号按输入关键帧决定输出画幅，请将图片裁为冻结画幅。");
  }
}

export function validateFlowSourceVideo(
  op: VideoOp,
  facts?: TrustedOperationInput[],
  context?: CatalogValidationContext,
): boolean {
  const p = op.parameters;
  if (!hasFlowSourceVideo(p)) return false;
  if (p.sourceVideoSlot === undefined || p.videoMode === undefined) {
    throw new AgentError("INVALID_INPUT", "源视频编辑或延伸必须同时提供 sourceVideoSlot 和 videoMode。");
  }
  if (p.videoMode !== "edit" && p.videoMode !== "extend") {
    throw new AgentError("INVALID_INPUT", "videoMode 仅支持 edit 或 extend。");
  }
  if (!Number.isInteger(p.sourceVideoSlot) || p.sourceVideoSlot !== 0) {
    throw new AgentError("INVALID_INPUT", "Flow 源视频输入必须固定在 0 号输入槽（sourceVideoSlot: 0）。");
  }
  if (videoImageSlots(p).length > 0) {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 源视频编辑或延伸不能与首尾帧或参考图混用。");
  }
  if (op.inputs.length !== 2) {
    throw new AgentError("INVALID_INPUT", "Flow 源视频编辑或延伸必须包含 0 号槽源视频和 1 号槽文字提示词。");
  }
  if (op.inputs[0]?.kind === "operation_output") {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 源视频编辑或延伸仅支持已存在的 MP4 视频，不支持尚未生成的上游输出。");
  }
  if (!facts) return true;
  const videoFact = facts[0];
  const promptFact = facts[1];
  const media =
    videoFact?.kind === "blob"
      ? videoFact
      : videoFact?.kind === "artifact_revision" && videoFact.content.format === "media"
        ? videoFact.content
        : undefined;
  if (!media) {
    throw new AgentError("INVALID_INPUT", "0 号槽必须是本会话中可用的 MP4 源视频。");
  }
  if (media.mimeType !== "video/mp4") {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 源视频编辑或延伸当前仅支持已存在的 MP4（video/mp4）视频，不支持该格式。");
  }
  if (!promptFact || !(promptFact.kind === "text" || (promptFact.kind === "artifact_revision" && promptFact.content.format === "markdown"))) {
    throw new AgentError("INVALID_INPUT", "1 号槽必须是源视频编辑或延伸的镜头提示词。");
  }
  const probe = context?.renderFileProbes?.get(media.blobId);
  if (probe) {
    if (!probe.ok || probe.kind !== "video") {
      throw new AgentError("INVALID_INPUT", "源视频无法解码或不是有效的 MP4 文件。");
    }
    if (probe.mimeType && probe.mimeType !== "video/mp4") {
      throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 源视频编辑或延伸当前仅支持 MP4 容器。");
    }
    if (Math.max(probe.videoDurationMs, probe.durationMs) > FLOW_MAX_SOURCE_VIDEO_MS) {
      throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 源视频编辑或延伸当前仅支持不超过 15.1 秒的单条 MP4 视频。");
    }
    if (probe.sizeBytes !== undefined && probe.sizeBytes >= FLOW_MAX_UDS_BODY_BYTES) {
      throw new AgentError("CAPABILITY_UNAVAILABLE", "源视频文件超过 64 MiB 传输上限。");
    }
  } else {
    if (media.durationMs === undefined || media.durationMs === null) {
      throw new AgentError("INVALID_INPUT", "无法核实源视频时长，请使用已探测的 MP4 视频。");
    }
    if (media.durationMs > FLOW_MAX_SOURCE_VIDEO_MS) {
      throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 源视频编辑或延伸当前仅支持不超过 15.1 秒的单条 MP4 视频。");
    }
    if (media.sizeBytes !== undefined && media.sizeBytes >= FLOW_MAX_UDS_BODY_BYTES) {
      throw new AgentError("CAPABILITY_UNAVAILABLE", "源视频文件超过 64 MiB 传输上限。");
    }
  }
  return true;
}

export function validateVideoImages(
  modelId: string,
  op: VideoOp,
  facts?: TrustedOperationInput[],
  context?: CatalogValidationContext,
): boolean {
  const slots = videoImageSlots(op.parameters);
  if (!slots.length) return false;
  if (hasFlowSourceVideo(op.parameters)) {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "源视频编辑或延伸不能与首尾帧或参考图混用。");
  }
  const provider = supported.get(modelId);
  if (!provider) {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "当前视频型号只支持文字输入，请选择支持图生视频的型号。");
  }
  const p = op.parameters,
    profile = profiles[provider];
  const indexes = new Set(slots.map((x) => x.slot));
  if (
    indexes.size !== slots.length ||
    slots.some(({ slot }) => !Number.isInteger(slot) || slot < 0 || slot >= op.inputs.length) ||
    op.inputs.length !== slots.length + 1
  )
    throw new AgentError("INVALID_INPUT", "请为每张参考图指定独立输入槽，并保留一份镜头提示词。");
  if (p.referenceImageSlots && (p.firstFrameSlot !== undefined || p.lastFrameSlot !== undefined))
    throw new AgentError("CAPABILITY_UNAVAILABLE", "首尾帧和角色参考图须分别制作。");
  if (p.lastFrameSlot !== undefined && p.firstFrameSlot === undefined && !profile.lastOnly)
    throw new AgentError("CAPABILITY_UNAVAILABLE", "该型号的尾帧须和首帧一起使用。");
  if (provider === "colab" && p.lastFrameSlot !== undefined)
    throw new AgentError("CAPABILITY_UNAVAILABLE", "Colab LTX-2.5 当前只支持首帧图生视频，不支持尾帧。");
  if ((p.referenceImageSlots?.length ?? 0) > profile.refs)
    throw new AgentError("CAPABILITY_UNAVAILABLE", `该型号每次最多采用 ${profile.refs} 张参考图。`);
  if (provider === "flow" && slots.some(({ slot }) => op.inputs[slot]?.kind === "operation_output")) {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 仅支持已存在的图片作为首尾帧或参考图，不支持尚未生成的上游图片输出。");
  }
  if (!facts) return true;
  const text = facts.find((_, i) => !indexes.has(i));
  if (!text || !(text.kind === "text" || (text.kind === "artifact_revision" && text.content.format === "markdown")))
    throw new AgentError("INVALID_INPUT", "未指定为图片的槽必须是镜头提示词。");
  let rawBytes = 0;
  let encodedBytes = 0;
  for (const { slot, role } of slots) {
    const fact = facts[slot]!;
    if (fact.kind === "operation_output" && fact.producerKind === "image") {
      if (provider === "flow") {
        throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 仅支持已存在的图片作为首尾帧或参考图，不支持尚未生成的上游图片输出。");
      }
      // 上游图片尚未生成、没有像素可探：按它冻结的画幅预判，别等出图花了钱才发现首帧画幅不对。
      if (decidesOutputRatio(provider, role) && fact.producerAspectRatio !== p.aspectRatio) {
        throw new AgentError("CAPABILITY_UNAVAILABLE",
          `该型号按输入关键帧决定输出画幅：上游图片按 ${fact.producerAspectRatio} 生成，与视频冻结画幅 ${p.aspectRatio} 不一致。`);
      }
      continue;
    }
    const media =
      fact.kind === "blob"
        ? fact
        : fact.kind === "artifact_revision" && fact.content.format === "media"
          ? fact.content
          : undefined;
    if (!media || !["image/png", "image/jpeg", "image/webp"].includes(media.mimeType))
      throw new AgentError("INVALID_INPUT", "参考帧必须是本会话中可用的图片或上游图片输出。");
    const probe = context?.renderFileProbes?.get(media.blobId);
    if (probe && !(probe.ok && probe.kind === "image")) throw new AgentError("INVALID_INPUT", "参考图无法解码。");
    const sizeBytes = probe?.ok && probe.kind === "image" && probe.sizeBytes !== undefined ? probe.sizeBytes : media.sizeBytes;
    if (probe?.ok && probe.kind === "image" && sizeBytes !== undefined) {
      verifyImage(modelId, p, role, { ...probe, sizeBytes });
    } else if (sizeBytes !== undefined && sizeBytes > profile.maxBytes) {
      throw new AgentError(
        "CAPABILITY_UNAVAILABLE",
        provider === "flow"
          ? "Flow 参考图合计原始大小不能超过 40 MiB，请缩小图片。"
          : `单张参考图超过 ${Math.ceil(profile.maxBytes / 1000000)} MB 上限，请缩小图片。`,
      );
    }
    if (sizeBytes !== undefined) {
      rawBytes += sizeBytes;
      encodedBytes += 4 * Math.ceil(sizeBytes / 3);
    }
  }
  if (profile.totalRawBytes !== null && rawBytes > profile.totalRawBytes) {
    throw new AgentError("CAPABILITY_UNAVAILABLE", "Flow 参考图合计原始大小不能超过 40 MiB，请缩小图片。");
  }
  if (profile.bodyLimit !== null && encodedBytes >= profile.bodyLimit)
    throw new AgentError(
      "CAPABILITY_UNAVAILABLE",
      provider === "flow" ? "参考图合计超过 Flow 64 MiB 传输上限，请缩小图片。" : "参考图合计超过该供应商的 64 MB 请求上限，请缩小图片。",
    );
  return true;
}

class ImageFile {
  constructor(
    readonly file: string,
    readonly mime: string,
    readonly size: number,
  ) {}
}
type Json = null | boolean | number | string | ImageFile | Json[] | { [key: string]: Json };

function* jsonParts(value: Json): Generator<string | ImageFile> {
  if (value instanceof ImageFile) {
    yield value;
    return;
  }
  if (value === null || typeof value !== "object") {
    yield JSON.stringify(value);
    return;
  }
  const array = Array.isArray(value);
  yield array ? "[" : "{";
  let comma = false;
  for (const [key, child] of Object.entries(value)) {
    if (comma) yield ",";
    comma = true;
    if (!array) yield JSON.stringify(key) + ":";
    yield* jsonParts(child);
  }
  yield array ? "]" : "}";
}

// Node 的 base64 字符串解码器会保留跨块的余数。流只持有一块图片数据。
export class StreamedVideoJson {
  constructor(private readonly parts: (string | ImageFile)[]) {}
  stream(): ReadableStream<Uint8Array> {
    const parts = this.parts;
    async function* chunks() {
      for (const part of parts) {
        if (typeof part === "string") {
          yield Buffer.from(part);
          continue;
        }
        yield Buffer.from(`"data:${part.mime};base64,`);
        for await (const data of createReadStream(part.file, { encoding: "base64", highWaterMark: 48 * 1024 }))
          yield Buffer.from(data);
        yield Buffer.from('"');
      }
    }
    return Readable.toWeb(Readable.from(chunks())) as ReadableStream<Uint8Array>;
  }
}

export async function videoWireBody(
  db: AgentDatabase,
  blobs: ProductionBlobs,
  input: ExecutionInput,
  model: string,
  encode: (prompt: string, images: { role: ImageRole; url: ImageFile }[]) => Json,
): Promise<Json | StreamedVideoJson> {
  const op = input.operation;
  if (op.kind !== "video") throw new Error("冻结操作并非视频。");
  const slots = videoImageSlots(op.parameters);
  const designated = new Set(slots.map((x) => x.slot));
  const ref = op.inputs.find((_, slot) => !designated.has(slot));
  if (!ref || (ref.kind !== "text" && ref.kind !== "artifact_revision"))
    throw new AgentError("INVALID_INPUT", "冻结镜头缺少提示词。");
  const prompt =
    ref.kind === "text"
      ? ref.text
      : markdownFullText(
          JSON.parse(
            (
              db
                .prepare("SELECT content_json FROM artifact_revisions WHERE id=? AND artifact_id=?")
                .get(ref.revisionId, ref.artifactId) as { content_json: string }
            ).content_json,
          ) as MarkdownContent,
        );
  if (!slots.length) return encode(prompt, []);
  const owner = runRow(db, input.runId).owner_id;
  const images: { role: ImageRole; url: ImageFile }[] = [];
  for (const { slot, role } of slots) {
    const resolved = input.resolvedInputs.find((x) => x.slot === slot);
    if (!resolved) throw new AgentError("INVALID_INPUT", "参考图还没有可用的文件。");
    const blob = blobs.get(owner, resolved.blobId),
      file = blobs.filePath(blob.digest);
    const facts = await probeImageFile(file);
    if (blob.digest !== resolved.digest || facts.mimeType !== blob.mime_type)
      throw new AgentError("INVALID_INPUT", "参考图与冻结版本不一致。");
    verifyImage(model, op.parameters, role, { ...facts, sizeBytes: blob.size_bytes });
    images.push({ role, url: new ImageFile(file, facts.mimeType, blob.size_bytes) });
  }
  const parts = [...jsonParts(encode(prompt, images))];
  const length = parts.reduce(
    (n, p) =>
      n +
      (typeof p === "string"
        ? Buffer.byteLength(p)
        : Buffer.byteLength(`"data:${p.mime};base64,"`) + Math.ceil(p.size / 3) * 4),
    0,
  );
  const limit = profiles[supported.get(model)!].bodyLimit;
  if (limit !== null && length > limit)
    throw new AgentError("CAPABILITY_UNAVAILABLE", "参考图合计超过该供应商的 64 MB 请求上限，请缩小图片。");
  return new StreamedVideoJson(parts);
}
