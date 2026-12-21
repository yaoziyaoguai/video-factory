import { readFile } from "node:fs/promises";
import { extractVideoFrames } from "./media-probe.js";
import { createHash } from "node:crypto";
import { resizeImage } from "@earendil-works/pi-coding-agent";
import { AgentToolError } from "./errors.js";

export async function readModelImage(file: string, mimeType: string, sizeBytes: number, signal?: AbortSignal) {
  if (sizeBytes <= 1024 * 1024) return { bytes: await readFile(file, { signal }), mimeType };
  const [still] = await extractVideoFrames(file, [0], signal, "reference");
  return { bytes: still!, mimeType: "image/jpeg" };
}

const MAX_MODEL_IMAGE_BASE64_BYTES = 256 * 1024;
const MAX_VERIFIED_PROJECTED_DIGESTS = 256;
// 仅记录已由 resizeImageForModel 核验输出的 (mimeType + 精确 UTF-8 字节长 + sha256(utf8)) -> 尺寸元数据：
// 绝不缓存原图或图片字节；调用方必须持有逐字符一致且未超限的已缩放载荷才会命中，避免 Pi 首轮 context 钩子重复解码缩放。
const verifiedProjectedDimensions = new Map<string, { width: number; height: number; byteLength: number }>();

function exactBlockKey(data: string, mimeType: string, byteLength: number): string {
  return `${mimeType}:${byteLength}:${createHash("sha256").update(data, "utf8").digest("hex")}`;
}

export function isVerifiedProjectedImage(block: { data: string; mimeType: string }): boolean {
  const byteLength = Buffer.byteLength(block.data, "utf8");
  if (byteLength === 0 || byteLength >= MAX_MODEL_IMAGE_BASE64_BYTES) return false;
  const verified = verifiedProjectedDimensions.get(exactBlockKey(block.data, block.mimeType, byteLength));
  return verified !== undefined && verified.byteLength === byteLength;
}

function recordVerifiedProjectedDimensions(projected: { data: string; mimeType: string; width: number; height: number }): void {
  const byteLength = Buffer.byteLength(projected.data, "utf8");
  if (byteLength === 0 || byteLength >= MAX_MODEL_IMAGE_BASE64_BYTES) return;
  const key = exactBlockKey(projected.data, projected.mimeType, byteLength);
  verifiedProjectedDimensions.delete(key);
  verifiedProjectedDimensions.set(key, { width: projected.width, height: projected.height, byteLength });
  while (verifiedProjectedDimensions.size > MAX_VERIFIED_PROJECTED_DIGESTS) {
    const oldest = verifiedProjectedDimensions.keys().next().value;
    if (oldest === undefined) break;
    verifiedProjectedDimensions.delete(oldest);
  }
}

// read_artifact 与发送时的历史投影共用；Pi 的 maxBytes 约束的是 base64 长度。
export async function resizeImageForModel(bytes: Uint8Array, mimeType: string) {
  const resized = await resizeImage(bytes, mimeType, {
    maxWidth: 1280, maxHeight: 1280, maxBytes: MAX_MODEL_IMAGE_BASE64_BYTES, jpegQuality: 75,
  });
  if (!resized) throw new AgentToolError("CAPABILITY_UNAVAILABLE", "图像无法缩放到模型可接受的大小。");
  recordVerifiedProjectedDimensions(resized);
  return resized;
}

type ProjectedImage = Awaited<ReturnType<typeof resizeImageForModel>>;

export class HistoryImageCache {
  private readonly items = new Map<string, ProjectedImage>();
  private readonly pending = new Map<string, Promise<ProjectedImage>>();
  private bytes = 0;

  constructor(private readonly project = resizeImageForModel) {}

  async read(block: { data: string; mimeType: string }): Promise<ProjectedImage> {
    const byteLength = Buffer.byteLength(block.data, "utf8");
    const key = exactBlockKey(block.data, block.mimeType, byteLength);
    const hit = this.items.get(key);
    if (hit) { this.items.delete(key); this.items.set(key, hit); return hit; }
    if (this.project === resizeImageForModel && byteLength > 0 && byteLength < MAX_MODEL_IMAGE_BASE64_BYTES) {
      const verified = verifiedProjectedDimensions.get(key);
      if (verified && verified.byteLength === byteLength) {
        verifiedProjectedDimensions.delete(key);
        verifiedProjectedDimensions.set(key, verified);
        return {
          data: block.data,
          mimeType: block.mimeType,
          originalWidth: verified.width,
          originalHeight: verified.height,
          width: verified.width,
          height: verified.height,
          wasResized: false,
        };
      }
    }
    const pending = this.pending.get(key);
    if (pending) return pending;
    const loading = this.project(Buffer.from(block.data, "base64"), block.mimeType);
    this.pending.set(key, loading);
    try {
      const output = await loading;
      if (output.data.length <= 32 * 1024 * 1024) {
        this.items.set(key, output);
        this.bytes += output.data.length;
        while (this.items.size > 64 || this.bytes > 32 * 1024 * 1024) {
          const oldest = this.items.entries().next().value!;
          this.items.delete(oldest[0]);
          this.bytes -= oldest[1].data.length;
        }
      }
      return output;
    } finally { this.pending.delete(key); }
  }
}
